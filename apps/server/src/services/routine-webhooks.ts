import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ApiError, routineWebhookTriggers, type RoutineWebhookAddress, type RoutineWebhookDelivery,
  type RoutineWebhookFailure, type RoutineWebhookMode, type RoutineWebhookProvider, type RoutineWebhookReceipt,
  type RoutineWebhookStatus, type RoutineWebhookView } from "@openteam/contracts";
import { funnelPorts, isWebhookHostname } from "@openteam/contracts/tailscale";
import type { PrismaClient } from "@openteam/db";
import { appendWebhookReceipt, type AutomationEvent, type RoutineService, type StoredWebhookReceipt } from "@openteam/messaging";
import { boundedWebhookBody, webhookSignatureMatches } from "../webhook-request";

// Both URL credentials and signed requests use a single path segment.
const endpoint = /^rt_([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?:_([\w-]{43}))?$/;
const prefix = "/api/v0/automation-hooks/rt_";
const settingsId = "global";
const notFound = () => new ApiError(404, "webhook_not_found", "Webhook URL is unavailable");
const unavailable = () => new ApiError(503, "routine_webhook_delivery_failed", "Webhook delivery is temporarily unavailable. Retry with the same event ID.");
type Delivery = RoutineWebhookDelivery["status"];
const providerOf = (value: unknown): value is RoutineWebhookProvider =>
  value === "funnel" || value === "cloudflare";
const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() && value.length <= max && !value.includes("\0") ? value : undefined;

async function webhookAddress(db: PrismaClient): Promise<RoutineWebhookAddress | null> {
  const row = await db.routineWebhookSettings.findUnique({ where: { id: settingsId } });
  return row && providerOf(row.provider) ? { origin: row.origin, provider: row.provider } : null;
}

async function deliveryHistory(db: PrismaClient, routine: {
  id: string; webhookKeyVersion: string | null; webhookDeliveries: unknown;
}): Promise<Pick<RoutineWebhookStatus, "lastDelivery" | "recentDeliveries">> {
  const receipts = Array.isArray(routine.webhookDeliveries) ? routine.webhookDeliveries as StoredWebhookReceipt[] : [];
  const executionIds = [...new Set(receipts.flatMap((receipt) => receipt.executionId ? [receipt.executionId] : []))];
  const executions = executionIds.length ? await db.routineExecution.findMany({
    where: { id: { in: executionIds }, routineId: routine.id }, select: { id: true, status: true },
  }) : [];
  const runStatuses = new Map(executions.map(({ id, status }) => [id, status]));
  const recentDeliveries: RoutineWebhookReceipt[] = receipts.map(({ id, at, status, version, executionId, failure, filterReason }) => ({
    id, at, status, previousCredentials: version !== routine.webhookKeyVersion,
    runStatus: executionId ? runStatuses.get(executionId) ?? null : null,
    ...(executionId && runStatuses.has(executionId) ? { executionId } : {}),
    ...(failure ? { failure } : {}),
    ...(filterReason ? { filterReason } : {}),
  }));
  const lastDelivery = recentDeliveries.find((receipt) => !receipt.previousCredentials) ?? null;
  return { lastDelivery, recentDeliveries };
}

/** Called after the routine owner has been checked. Does not mint or read credentials. */
export async function readRoutineWebhookStatus(db: PrismaClient, id: string): Promise<RoutineWebhookStatus | null> {
  const [routine, address] = await Promise.all([
    db.routine.findFirst({ where: { id, deletedAt: null }, select: {
      id: true, trigger: true, webhookSigned: true, webhookKeyVersion: true, webhookDeliveries: true,
    } }),
    webhookAddress(db),
  ]);
  if (!routine || !routineWebhookTriggers(routine.trigger).length) return null;
  return { provider: address?.provider ?? null, mode: routine.webhookSigned ? "signed" : "url",
    ...await deliveryHistory(db, routine) };
}

function deliveryFailure(error: unknown): RoutineWebhookFailure {
  if (!(error instanceof ApiError)) return "retry_delivery";
  switch (error.code) {
    case "invalid_webhook_body": return "invalid_json";
    case "webhook_payload_too_large": return "body_too_large";
    case "routine_channel_unavailable":
    case "routine_revision_unavailable":
    case "invalid_routine_definition": return "routine_unavailable";
    default: return "retry_delivery";
  }
}

function describeFilters(trigger: unknown): string[] {
  const listeners = routineWebhookTriggers(trigger);
  if (listeners.some(({ where }) => where === undefined)) return [];
  return listeners.flatMap(({ where }) => {
    const filter = where as { path?: unknown; equals?: unknown } | null;
    if (!Array.isArray(filter?.path) || !filter.path.length || filter.equals === undefined) return [];
    const path = filter.path.map((field) => JSON.stringify(field)).join(" → ");
    return [`${path} equals ${JSON.stringify(filter.equals)}`];
  });
}

export class RoutineWebhooksService {
  constructor(
    private readonly db: PrismaClient,
    private readonly dispatch: RoutineService["dispatchRoutineWebhook"],
    private readonly secret: string
  ) {}

  async address(): Promise<RoutineWebhookAddress | null> {
    return webhookAddress(this.db);
  }

  async setAddress(input: unknown) {
    const { origin, provider } = (input ?? {}) as { origin?: unknown; provider?: unknown };
    if (!providerOf(provider)) throw new ApiError(400, "invalid_webhook_provider", "Choose Tailscale Funnel or Cloudflare Tunnel");
    if (origin === null) {
      await this.db.routineWebhookSettings.deleteMany({ where: { id: settingsId, provider } });
      return this.address();
    }
    const url = typeof origin === "string" ? URL.parse(origin) : null;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
        url.search || url.hash || !isWebhookHostname(url.hostname))
      throw new ApiError(400, "invalid_webhook_url", "The tunnel did not provide a valid HTTPS address");
    if (provider === "funnel" &&
        (!url.hostname.endsWith(".ts.net") || !funnelPorts.some((port) => port === (url.port || "443"))))
      throw new ApiError(400, "invalid_webhook_url", "The tunnel did not provide a valid Tailscale Funnel address");
    if (provider === "cloudflare" && url.port)
      throw new ApiError(400, "invalid_webhook_url", "Cloudflare Tunnel needs a published HTTPS hostname on port 443");
    const data = { origin: url.origin, provider };
    await this.db.routineWebhookSettings.upsert({
      where: { id: settingsId }, create: { id: settingsId, ...data }, update: data,
    });
    return data;
  }

  private key(id: string, version: string, mode: RoutineWebhookMode) {
    if (this.secret.length < 32) throw new ApiError(503, "webhook_key_unavailable", "Webhook credentials unavailable");
    return createHmac("sha256", this.secret).update(`routine-webhook:${mode}:${id}:${version}`).digest("base64url");
  }

  async view(id: string): Promise<RoutineWebhookView | null> {
    const routine = await this.db.routine.findFirst({ where: { id, deletedAt: null } });
    if (!routine || !routineWebhookTriggers(routine.trigger).length) return null;
    // Routines saved before credential minting get their first key when opened.
    if (!routine.webhookKeyVersion) {
      await this.db.routine.updateMany({
        where: { id, deletedAt: null, webhookKeyVersion: null, trigger: { equals: routine.trigger ?? {} } },
        data: { webhookKeyVersion: randomUUID() },
      });
      const current = await this.db.routine.findFirst({ where: { id, deletedAt: null }, select: { webhookKeyVersion: true } });
      if (!current?.webhookKeyVersion) return null;
      return this.view(id);
    }
    const mode = routine.webhookSigned ? "signed" : "url";
    const [address, history] = await Promise.all([this.address(), deliveryHistory(this.db, routine)]);
    const path = prefix + id;
    const key = this.key(id, routine.webhookKeyVersion, mode);
    return {
      url: address ? address.origin + path + (mode === "url" ? `_${key}` : "") : null,
      mode,
      signingKey: address && mode === "signed" ? key : null,
      filterDescriptions: describeFilters(routine.trigger),
      ...history,
    };
  }

  async rotate(id: string, mode: unknown) {
    if (mode !== "url" && mode !== "signed")
      throw new ApiError(400, "invalid_webhook_mode", "Choose private URL or signed requests");
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine:${id}`}))`;
      const routine = await tx.routine.findFirst({ where: { id, deletedAt: null }, select: { trigger: true } });
      if (!routine || !routineWebhookTriggers(routine.trigger).length) throw notFound();
      await tx.routine.update({ where: { id }, data: {
        webhookKeyVersion: randomUUID(), webhookSigned: mode === "signed",
      } });
    });
    return this.view(id);
  }

  async receive(segment: string, request: Request): Promise<Response | null> {
    const match = endpoint.exec(segment);
    if (!match) return null;
    const receivedAt = new Date();
    const receiptId = randomUUID();
    const id = match[1]!;
    const supplied = match[2];
    const routine = await this.db.routine.findFirst({ where: { id, deletedAt: null },
      select: { webhookKeyVersion: true, webhookSigned: true, trigger: true },
    }).catch(() => {
      console.warn("Could not read routine webhook", { routineId: id });
      throw unavailable();
    });
    if (!routine?.webhookKeyVersion || !routineWebhookTriggers(routine.trigger).length) throw notFound();
    const version = routine.webhookKeyVersion;
    const key = this.key(id, version, routine.webhookSigned ? "signed" : "url");
    if (routine.webhookSigned ? supplied : !supplied || !timingSafeEqual(Buffer.from(key), Buffer.from(supplied)))
      throw notFound();
    let authenticated = !routine.webhookSigned;
    const record = (status: Delivery, details?: Pick<StoredWebhookReceipt, "failure" | "filterReason">) =>
      appendWebhookReceipt(this.db, id, { id: receiptId, version, at: receivedAt.toISOString(), status, ...details })
        .catch(() => {
          console.warn("Could not save routine webhook receipt", { routineId: id });
          throw unavailable();
        });
    try {
      const raw = await boundedWebhookBody(request, 32_000);
      if (!authenticated) {
        if (!webhookSignatureMatches(request, raw, key))
          throw new ApiError(401, "invalid_webhook_signature", "Invalid webhook signature. Use the current signing key and sign the exact request body.");
        authenticated = true;
      }
      let body: unknown;
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw);
        body = decoded.trim() ? JSON.parse(decoded) : null;
        // Check JSONB compatibility before touching the queue.
        JSON.stringify(body, (key, value) => {
          if (key.includes("\0") || (typeof value === "string" && value.includes("\0")) ||
              (typeof value === "number" && !Number.isFinite(value))) throw new Error("invalid payload");
          return value;
        });
      } catch {
        throw new ApiError(400, "invalid_webhook_body", "Send a valid JSON body or leave it empty");
      }
      const { kind, type, text: description } = (body ?? {}) as Record<string, unknown>;
      const deliveryId = ["idempotency-key", "webhook-id", "x-github-delivery"]
        .map((header) => text(request.headers.get(header), 256)).find(Boolean) ?? randomUUID();
      const event: AutomationEvent = {
        id: deliveryId, source: "webhook", kind: text(kind, 80) ?? text(type, 80) ?? "received",
        text: text(description, 4000) ?? "", body,
      };
      await this.dispatch(id, version, event, receivedAt, receiptId);
      return Response.json({ accepted: true, status: "queued" }, { status: 202 });
    } catch (error) {
      if (!authenticated || (error instanceof ApiError && error.status === 404)) throw error;
      if (error instanceof ApiError && error.code === "webhook_filtered") {
        const filterReason = error.details === "field_missing" || error.details === "value_mismatch"
          ? error.details : "no_match";
        await record("filtered", { filterReason });
        return Response.json({ accepted: true, status: "filtered", reason: filterReason });
      }
      if (error instanceof ApiError && error.code === "routine_event_inactive") {
        await record("paused");
        return Response.json({ accepted: false, status: "paused" }, { status: 409 });
      }
      await record("failed", { failure: deliveryFailure(error) });
      if (error instanceof ApiError) throw error;
      console.warn("Routine webhook delivery failed", { routineId: id });
      throw unavailable();
    }
  }
}
