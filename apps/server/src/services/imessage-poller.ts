import { iMessageCheckpoint, matchesIMessage, type IMessageCheckpoint, type IMessageTrigger } from "@openteam/contracts";
import type { PrismaClient } from "@openteam/db";
import { parseIMessageEvent, type RoutineService } from "@openteam/messaging";
import type { MachineService } from "./machine-service";

type Watch = { routineId: string; listenerId: string; filter: IMessageTrigger; since: number };
const watchKey = ({ routineId, listenerId, since }: Watch) => `${routineId}:${listenerId}:${since}`;

/** Share a Mac read only among listeners that have acknowledged the same rows. */
export class IMessagePoller {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private lastWarning = 0;

  constructor(
    private readonly db: PrismaClient,
    private readonly machines: Pick<MachineService, "callCapability" | "list">,
    private readonly routines: Pick<RoutineService, "watchedIMessages" | "dispatchIMessageEvent">
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pollDue(), 5000);
    this.timer.unref?.();
    void this.pollDue();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  private warn(message = "Incoming iMessage poll failed. Will retry from the last successful delivery.") {
    if (Date.now() - this.lastWarning < 60_000) return;
    this.lastWarning = Date.now();
    console.warn(message);
  }

  pollDue() {
    return this.running ??= this.pollAll().catch(() => this.warn()).finally(() => {
      this.running = undefined;
    });
  }

  private async pollAll() {
    const watches = await this.routines.watchedIMessages();
    if (!watches.size) return;
    const roster = await this.machines.list();
    await Promise.all(roster.map(async ({ machineId, connected, messages, transport, supportsIncomingIMessages }) => {
      const filters = watches.get(machineId);
      if (!filters || !connected || messages !== "ready" || transport !== "relay" || !supportsIncomingIMessages) return;
      try {
        await this.pollMac(machineId, filters);
      } catch {
        this.warn();
      }
    }));
  }

  private async pollMac(machineId: string, filters: Watch[]) {
    const mac = await this.db.hostMachine.findUniqueOrThrow({
      where: { machineId }, select: { imessageCursors: true, credentialHash: true },
    });
    const previous = mac.imessageCursors as Record<string, IMessageCheckpoint | number>;
    const next: Record<string, IMessageCheckpoint> = {};
    const groups = new Map<string, { checkpoint: IMessageCheckpoint; watches: Watch[] }>();
    let changed = false;
    // Checkpoints belong to a listener activation, even when its routine has other triggers.
    for (const watch of filters) {
      const key = watchKey(watch);
      let checkpoint: IMessageCheckpoint;
      try {
        checkpoint = iMessageCheckpoint(previous[key] ?? 0);
      } catch {
        // Rescan from activation for just this routine. Durable GUIDs suppress replays.
        checkpoint = { cursor: 0 };
        changed = true;
        this.warn();
      }
      next[key] = checkpoint;
      const cursor = JSON.stringify(checkpoint);
      const group = groups.get(cursor);
      if (group) group.watches.push(watch);
      else groups.set(cursor, { checkpoint, watches: [watch] });
    }
    const authorized = {
      machineId, enabled: true, transport: "relay", messagesEnabled: true, supportsIncomingIMessages: true,
      credentialHash: mac.credentialHash, messagesPermissions: { path: ["fullDiskAccess"], equals: true },
    };
    changed ||= Object.keys(previous).length !== Object.keys(next).length;
    for (const [encoded, { checkpoint, watches: group }] of groups) {
      try {
        const result = await this.machines.callCapability(machineId, {
          tool: "PollIncomingIMessages", botId: "routines",
          arguments: { ...checkpoint, watches: group.map(({ filter, since }) => ({ filter, since })) },
        }, AbortSignal.timeout(15_000));
        const acknowledged = iMessageCheckpoint(result);
        if (!Array.isArray(result.events) || result.events.length > 20 * group.length)
          throw new Error("Invalid iMessage batch");
        // A response may arrive after the user disabled Messages or revoked the machine.
        if (result.events.length && !await this.db.hostMachine.findFirst({
          where: authorized, select: { machineId: true },
        })) return;
        const events = result.events.flatMap((event: unknown) => {
          try {
            return [parseIMessageEvent(machineId, event)];
          } catch {
            this.warn("Skipping a malformed incoming iMessage event.");
            return [];
          }
        });
        const byRoutine = new Map<string, Watch[]>();
        for (const watch of group) {
          const listeners = byRoutine.get(watch.routineId) ?? [];
          listeners.push(watch);
          byRoutine.set(watch.routineId, listeners);
        }
        for (const [routineId, listeners] of byRoutine) {
          try {
            for (const event of events) {
              if (listeners.some(w => Date.parse(event.occurredAt!) >= w.since && matchesIMessage(w.filter, event)))
                await this.routines.dispatchIMessageEvent(machineId, event, routineId, mac.credentialHash);
            }
            for (const listener of listeners) {
              const key = watchKey(listener);
              next[key] = acknowledged;
              if (encoded !== JSON.stringify(acknowledged) || previous[key] === undefined) changed = true;
            }
          } catch {
            // Retry only this routine. Previously queued events have durable deduplication keys.
            this.warn();
          }
        }
      } catch {
        this.warn();
      }
    }
    if (changed) {
      await this.db.hostMachine.updateMany({
        where: { ...authorized, imessageCursors: { equals: previous } },
        data: { imessageCursors: next },
      });
    }
  }
}
