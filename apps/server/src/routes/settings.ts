import { ApiError } from "@openteam/contracts";
import { json } from "../http";
import { systemActivity } from "../system-activity";
import { type RouteContext, run } from "./context";
import { dispatchRoutes, effectRoute } from "./dispatch";

export async function settingsRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, path } = context;
  if (path === "/api/system/activity" && request.method === "GET") {
    return json(await systemActivity());
  }
  if (path === "/api/server-settings/tasks") {
    if (request.method === "GET") return json(await run(app.taskSettings()));
    if (request.method === "PATCH") return json(await run(app.updateTaskSettings(await request.json().catch(() => null))));
  }
  if (path === "/api/machines/enroll" && request.method === "POST") {
    return json(await app.machines.enroll(await request.json(), context.authenticatedSessionId));
  }
  if(path === "/api/server-settings/computer-display") {
    if(request.method==="GET")return json(await app.machines.display());
    if(request.method==="PATCH")return json(await app.machines.saveDisplay(await request.json()));
  }
  if (path === "/api/server-settings/computer-browser") {
    if (request.method === "GET") return json(await app.machines.browser());
    if (request.method === "PATCH") return json(await app.machines.saveBrowser(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/computer-memory") {
    if (request.method === "GET") return json(await app.machines.memory());
    if (request.method === "PATCH") return json(await app.machines.saveMemory(await request.json().catch(() => null)));
  }
  if(path === "/api/server-settings/machines") {
    if(request.method === "GET")return json(await app.machines.list(true));
    if(request.method === "POST")return json(await app.machines.save(await request.json()));
  }
  const machine=path.match(/^\/api\/server-settings\/machines\/([^/]+)$/);
  if (machine?.[1] && request.method === "PATCH") {
    const input = await request.json() as { enabled?: unknown };
    if (typeof input.enabled !== "boolean") throw new ApiError(400, "machine_enabled_invalid", "enabled must be a boolean");
    return json(await app.machines.setEnabled(decodeURIComponent(machine[1]), input.enabled));
  }
  if(machine?.[1] && request.method === "DELETE")return json(await app.machines.remove(decodeURIComponent(machine[1])));
  const messages=path.match(/^\/api\/server-settings\/machines\/([^/]+)\/messages$/);
  if(messages?.[1] && request.method === "GET")return json(await app.machines.messagesSettings(decodeURIComponent(messages[1])));
  if(messages?.[1] && request.method === "PATCH")return json(await app.machines.updateMessagesSettings(decodeURIComponent(messages[1]), await request.json()));
  if (path === "/api/server-settings/routine-webhook-address") {
    if (request.method === "GET") return json(await app.routineWebhooks.address());
    if (request.method === "PATCH")
      return json(await app.routineWebhooks.setAddress(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/web-providers") {
    if (request.method === "GET") return json(await app.webProviders.view());
    if (request.method === "PATCH")
      return json(await app.webProviders.save(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/web-providers/check" && request.method === "POST")
    return json(await app.webProviders.check(await request.json().catch(() => null)));

  if (request.method === "POST" && path === "/api/server-settings/inference/test") {
    // An empty body tests the saved model; a body tests a choice before it is applied.
    return json(await run(app.testInference(await request.json().catch(() => null))));
  }
  if (request.method === "PATCH" && path === "/api/server-settings/inference") {
    return json(await run(app.updateInferenceSettings(await request.json().catch(() => null))));
  }
  const inferenceProviderAuthStartMatch = path.match(
    /^\/api\/inference-providers\/([^/]+)\/auth-sessions$/
  );
  if (request.method === "POST" && inferenceProviderAuthStartMatch?.[1]) {
    const input = (await request.json().catch(() => null)) as { authType?: unknown } | null;
    if (input?.authType !== "api_key" && input?.authType !== "oauth") {
      throw new ApiError(400, "invalid_provider_auth_type", "authType must be api_key or oauth");
    }
    return json(
      await run(
        app.startInferenceProviderAuth(
          decodeURIComponent(inferenceProviderAuthStartMatch[1]),
          input.authType
        )
      ),
      201
    );
  }

  const inferenceAuthResponseMatch = path.match(
    /^\/api\/inference-provider-auth-sessions\/([^/]+)\/respond$/
  );
  if (request.method === "POST" && inferenceAuthResponseMatch?.[1]) {
    const input = (await request.json().catch(() => null)) as {
      promptId?: unknown;
      value?: unknown;
    } | null;
    if (
      typeof input?.promptId !== "string" ||
      typeof input.value !== "string" ||
      input.value.length === 0 ||
      input.value.length > 20_000
    ) {
      throw new ApiError(
        400,
        "invalid_provider_auth_response",
        "promptId and a bounded value are required"
      );
    }
    return json(
      await run(
        app.respondToInferenceProviderAuth(
          decodeURIComponent(inferenceAuthResponseMatch[1]),
          input.promptId,
          input.value
        )
      )
    );
  }

  if (request.method === "PATCH" && path === "/api/settings/sidebar") {
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ApiError(
        400,
        "invalid_sidebar_preferences",
        "Sidebar preferences must be an object"
      );
    }
    return json(await run(app.updateSidebarPreferences(input)));
  }
  if (request.method === "GET" && path === "/api/active-agent") {
    return json({ activeAgentId: await run(app.activeAgent()) });
  }
  if (request.method === "PATCH" && path === "/api/active-agent") {
    const input = (await request.json().catch(() => null)) as {
      activeAgentId?: unknown;
    } | null;
    if (!input || typeof input.activeAgentId !== "string") {
      throw new ApiError(400, "invalid_active_agent", "activeAgentId must be a string");
    }
    return json(await run(app.setActiveAgent(input.activeAgentId)));
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  effectRoute("GET", "/api/settings", ({ app }) => app.rootSettings()),
  effectRoute("GET", "/api/server-settings", ({ app, url }, id) =>
    app.serverSettings(url.searchParams.get("provider") ?? undefined)
  ),
  effectRoute("DELETE", /^\/api\/inference-providers\/([^/]+)$/, ({ app }, id) =>
    app.disconnectInferenceProvider(decodeURIComponent(id))
  ),
  effectRoute("GET", /^\/api\/inference-provider-auth-sessions\/([^/]+)$/, ({ app }, id) =>
    app.inferenceProviderAuthSession(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/inference-provider-auth-sessions\/([^/]+)$/, ({ app }, id) =>
    app.cancelInferenceProviderAuth(decodeURIComponent(id))
  ),
];
