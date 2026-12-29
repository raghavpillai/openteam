import { ApiError } from "@openteam/contracts";
import { boundedWebhookBody, webhookSignatureMatches } from "../../src/webhook-request";

const secret = "openteam-webhook-ingress-fixture-signing-key";
const routineHook = /^\/api\/v0\/automation-hooks\/rt_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(_[\w-]{43})?$/;
const probeBody = { sensitiveFixtureData: "This body must stay inside Docker." };

Bun.serve({
  hostname: "0.0.0.0",
  port: 8787,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/v0/health") return Response.json(probeBody);
    const webhook = routineHook.exec(path);
    if (!webhook) {
      return new Response("Reached upstream unexpectedly", {
        headers: { "x-fixture-upstream": "yes" },
      });
    }
    try {
      const body = await boundedWebhookBody(request, 32_000);
      if (!webhook[1] && !webhookSignatureMatches(request, body, secret))
        return new Response(null, { status: 401 });
      return Response.json({ accepted: true, status: "queued" }, {
        status: 202, headers: { "x-fixture-routine-webhook": "forwarded" },
      });
    } catch (error) {
      if (error instanceof ApiError) return new Response(error.message, { status: error.status });
      throw error;
    }
  },
});
