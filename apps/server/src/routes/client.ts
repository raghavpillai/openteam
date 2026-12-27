import {
  ApiError,
  MarkChannelReadInput,
  RegisterPushDeviceInput,
  UpdateNotificationPresenceInput,
  UpdateNotificationPreferencesInput,
  UpdateUserTimeZoneInput,
  type SearchCategory,
  UploadAssetInput,
} from "@openteam/contracts";
import { VOICE_NOTE_UPLOAD_HEADER } from "@openteam/contracts/transcription";
import type { AssetUploadResult } from "@openteam/messaging";
import { chatJson, corsHeaders, json, parseBody } from "../http";
import { chatViewJson } from "../chat-view-delta";
import {
  assetUploadByteLimit,
  decodeFileNameHeader,
  isAssetUploadEnvelope,
  requireAssetBody,
} from "../services/asset-service";
import { type RouteContext, run } from "./context";
import { bodyRoute, dispatchRoutes, effectRoute } from "./dispatch";
import { searchCategories } from "./input";

export async function clientRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, url, path, authMode, authenticatedSessionId } = context;

  if (request.method === "POST" && path === "/api/notification-devices") {
    if (authMode === "required" && !authenticatedSessionId) {
      return json(
        { error: { code: "unauthorized", message: "Sign in to OpenTeam to continue" } },
        401
      );
    }
    return json(
      await run(
        app.registerPushDevice(
          await parseBody(request, RegisterPushDeviceInput),
          authMode === "required"
            ? { mode: "required", sessionId: authenticatedSessionId as string }
            : { mode: "disabled" }
        )
      ),
      201
    );
  }
  if (path === "/api/notification-presence" && request.method === "POST") {
    if (authMode === "required" && !authenticatedSessionId) return json({ error: { code: "unauthorized", message: "Sign in to OpenTeam to continue" } }, 401);
    return json(await run(app.notifications.updatePresence(
      await parseBody(request, UpdateNotificationPresenceInput),
      authMode === "required" ? { mode: "required", sessionId: authenticatedSessionId! } : { mode: "disabled" }
    )), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/notification-preferences" && request.method === "GET") {
    return json(await run(app.notifications.routing()), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/notification-preferences" && request.method === "PATCH") {
    const input = await parseBody(request, UpdateNotificationPreferencesInput);
    return json(await run(app.notifications.updatePreferences(input.smartEnabled)));
  }
  if (path === "/api/location" && request.method === "DELETE") {
    return json(await app.clearUserLocation());
  }
  if (path === "/api/time-zone" && request.method === "GET") {
    return json(await app.userTimeZone(), 200, { "cache-control": "no-store" });
  }
  if (path === "/api/time-zone" && request.method === "PATCH") {
    return json(await app.updateUserTimeZone(await parseBody(request, UpdateUserTimeZoneInput)));
  }
  if (request.method === "GET" && path === "/api/notification-state") {
    return chatJson(request, await run(app.notifications.snapshot()));
  }

  if (request.method === "GET" && path === "/api/client-bootstrap") {
    const startedAt = performance.now();
    const bootstrap = await run(app.clientBootstrap());
    return chatViewJson(context, bootstrap, {
      "server-timing": `bootstrap;dur=${(performance.now() - startedAt).toFixed(2)}`,
    });
  }

  if (request.method === "POST" && path === "/api/assets") {
    const encodedFileName = request.headers.get("x-file-name");
    const contentType = request.headers.get("content-type") ?? "application/octet-stream";
    if (isAssetUploadEnvelope(contentType, encodedFileName)) {
      return json(await run(app.uploadAsset(await parseBody(request, UploadAssetInput))), 201);
    }
    const fileName = decodeFileNameHeader(encodedFileName);
    const byteLimit = assetUploadByteLimit(contentType, fileName);
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > byteLimit) {
      throw new ApiError(413, "asset_too_large", `Attachment exceeds ${byteLimit} bytes`);
    }
    const stream = requireAssetBody(request.body);
    const asset = await run(app.uploadBinaryAsset(stream, contentType, fileName, request.signal));
    if (request.headers.get(VOICE_NOTE_UPLOAD_HEADER) === "1") app.prefetchVoiceNote(asset);
    return json(asset, 201);
  }
  const upload = path.match(/^\/api\/asset-uploads\/([^/]+)$/);
  if (upload?.[1]) {
    const id = decodeURIComponent(upload[1]);
    const reply = (result: AssetUploadResult) => {
      if (result.status === "mismatch") {
        return json(
          {
            error: { code: "upload_offset_mismatch", message: "Continue this upload from its offset" },
            offset: result.offset,
          },
          409
        );
      }
      if (result.status === "partial") return json({ offset: result.offset });
      return json({ offset: result.offset, asset: result.asset }, 201);
    };
    const voiceNote = request.headers.get(VOICE_NOTE_UPLOAD_HEADER) === "1";
    if (request.method === "GET") {
      const result = await app.assetUploads.status(id);
      // The file can finish here, when the reply to its last piece was lost.
      if (result.status === "complete" && voiceNote) app.prefetchVoiceNote(result.asset);
      return reply(result);
    }
    if (request.method === "DELETE") {
      await app.assetUploads.discard(id);
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method === "POST") {
      const whole = (name: string) => {
        const value = url.searchParams.get(name);
        return value !== null && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
      };
      const result = await app.assetUploads.append({
        id,
        offset: whole("offset"),
        length: whole("length"),
        fileName: decodeFileNameHeader(request.headers.get("x-file-name")) ?? "attachment",
        mimeType: request.headers.get("content-type") ?? "application/octet-stream",
        sha256: url.searchParams.get("sha256") ?? undefined,
        body: request.body,
        signal: request.signal,
      });
      if (result.status === "complete" && voiceNote) app.prefetchVoiceNote(result.asset);
      return reply(result);
    }
  }
  if (request.method === "GET" && path === "/api/search") {
    const startedAt = performance.now();
    const categoryValue = url.searchParams.get("category") ?? "all";
    if (!searchCategories.has(categoryValue as SearchCategory)) {
      throw new ApiError(400, "invalid_search_category", "Unknown search category");
    }
    const results = await run(
      app.search(url.searchParams.get("q") ?? "", categoryValue as SearchCategory)
    );
    return json(results, 200, {
      "server-timing": `search;dur=${(performance.now() - startedAt).toFixed(2)}`,
    });
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  effectRoute("GET", /^\/api\/bots\/([^/]+)\/memories$/, ({ app }, id) =>
    app.listBotMemories(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/bots\/([^/]+)\/memories$/, ({ app }, id) =>
    app.deleteBotMemories(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/bots\/([^/]+)\/memories\/([^/]+)$/, ({ app }, id, memoryId) =>
    app.deleteBotMemories(decodeURIComponent(id), decodeURIComponent(memoryId))
  ),
  effectRoute("DELETE", /^\/api\/notification-devices\/([^/]+)$/, ({ app }, id) =>
    app.unregisterPushDevice(decodeURIComponent(id))
  ),
  bodyRoute(
    "POST",
    /^\/api\/channels\/([^/]+)\/read$/,
    MarkChannelReadInput,
    ({ app }, id, input) =>
      app.markChannelRead(
        decodeURIComponent(id),
        input.throughSequence,
        input.throughNotificationSequence
      )
  ),
  effectRoute("GET", "/api/client-runtime", ({ app }) => app.clientRuntime()),
  effectRoute("GET", "/api/bots", ({ app, url }, id) =>
    app.listBots(url.searchParams.get("includeHidden") === "1")
  ),
];
