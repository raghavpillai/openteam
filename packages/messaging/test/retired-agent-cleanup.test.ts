import { expect, test } from "bun:test";
import { cleanupRetiredAgent } from "../src/retired-agent-cleanup";

test("retiring a sender retries its active peer session without deleting unrelated sessions", async () => {
  const retired = { id: "sender", cleanupPending: true, cleanupRunIds: [] };
  let contexts = [
    { id: "owned", botId: "sender", scope: "home", scopeId: "conversation" },
    { id: "inbound", botId: "recipient", scope: "peer", scopeId: "sender" },
    { id: "unrelated", botId: "recipient", scope: "peer", scopeId: "other" },
    { id: "automation", botId: "recipient", scope: "automation", scopeId: "sender" },
  ];
  type Filter = Partial<Pick<typeof contexts[number], "botId" | "scope" | "scopeId">>;
  let starting = true;
  const prisma: any = {
    inboxEvent: { findFirst: async () => starting ? { id: "delivery" } : null },
    retiredAgent: { findUnique: async () => retired, update: async ({ data }: any) => Object.assign(retired, data) },
    contextSession: {
      findMany: async ({ where }: { where: { OR: Filter[] } }) => contexts
        .filter((row) => where.OR.some((filter) =>
          Object.entries(filter).every(([key, value]) => row[key as keyof Filter] === value)))
        .map((row) => ({ ...row, runtimeSessionPath: `/${row.id}.jsonl` })),
      deleteMany: async ({ where }: { where: { id: string } }) => {
        contexts = contexts.filter(({ id }) => id !== where.id);
      },
    },
  };
  let active = true;
  const attempts: string[] = [];
  const computerFetch = async (path: string, init: RequestInit) => {
    if (path.startsWith("/v1/context-sessions/")) {
      attempts.push(JSON.parse(String(init.body)).sessionPath);
      if (active && path.endsWith("/inbound")) return new Response("Cannot delete an active context session", { status: 400 });
    }
    return Response.json({ ok: true });
  };
  expect(await cleanupRetiredAgent(prisma, computerFetch, undefined, retired.id)).toHaveLength(1);
  expect(attempts).toEqual(["/owned.jsonl"]);
  expect(retired.cleanupPending).toBe(true);
  starting = false;
  expect(await cleanupRetiredAgent(prisma, computerFetch, undefined, retired.id)).toHaveLength(1);
  expect(retired.cleanupPending).toBe(true);
  expect(contexts.map(({ id }) => id)).toEqual(["inbound", "unrelated", "automation"]);
  active = false;
  expect(await cleanupRetiredAgent(prisma, computerFetch, undefined, retired.id)).toEqual([]);
  expect(retired.cleanupPending).toBe(false);
  expect(contexts.map(({ id }) => id)).toEqual(["unrelated", "automation"]);
  expect(attempts).toEqual(["/owned.jsonl", "/inbound.jsonl", "/inbound.jsonl"]);
});

// One retry case per kind of step: a computer call, the database, and local files.
for (const failure of ["turn", "context", "store", "files"] as const) {
  test(`retired cleanup retries ${failure} after the directory is already gone`, async () => {
    const retired = { id: "bot", cleanupPending: true, cleanupRunIds: ["run"] };
    let contextExists = true;
    let offline = true;
    const calls: string[] = [];
    const prisma: any = {
      retiredAgent: { findUnique: async () => retired, update: async ({ data }: any) => Object.assign(retired, data) },
      contextSession: { findMany: async () => contextExists ? [{ id: "context", runtimeSessionPath: null }] : [], deleteMany: async () => { contextExists = false; } },
    };
    const computerFetch = async (path: string) => {
      calls.push(path);
      const fails = (failure === "turn" && path.endsWith("/cancel")) ||
        (failure === "context" && path.includes("context-sessions")) ||
        (failure === "store" && path.includes("agent-stores"));
      if (offline && fails) return new Response("offline", { status: 503 });
      // Cancellation is idempotent even after the computer has already stopped the turn.
      if (path.endsWith("/cancel")) return new Response("Run is not actively executing", { status: 400 });
      return Response.json({ ok: true, removed: false });
    };
    const files = {
      deleteAgentFiles: async () => { if (offline && failure === "files") throw new Error("disk unavailable"); },
      repairActiveAgentAfterDeletion: async () => null,
    };
    expect(await cleanupRetiredAgent(prisma, computerFetch, files, "bot")).toHaveLength(1);
    expect(retired.cleanupPending).toBe(true);
    expect(contextExists).toBe(failure === "context");
    offline = false;
    expect(await cleanupRetiredAgent(prisma, computerFetch, files, "bot")).toEqual([]);
    expect(retired.cleanupPending).toBe(false);
    expect(contextExists).toBe(false);
    const completedCalls = calls.length;
    await cleanupRetiredAgent(prisma, computerFetch, files, "bot");
    expect(calls).toHaveLength(completedCalls);
  });
}
