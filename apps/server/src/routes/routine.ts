import { ApiError } from "@openteam/contracts";
import { json } from "../http";
import { type RouteContext, run } from "./context";
import { dispatchRoutes, effectRoute } from "./dispatch";
import { routineBody } from "./input";

export async function routineRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, path } = context;

  const creating = request.method === "POST" && /^\/api\/(bots|channels)\/[^/]+\/routines$/.test(path);
  const editing = request.method === "PATCH" && /^\/api\/routines\/[^/]+$/.test(path);
  if (creating || editing)
    throw new ApiError(405, "routine_requires_agent", "Ask the bot in chat to create or edit this routine.");

  const webhook = path.match(/^\/api\/routines\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/webhook$/i);
  if (webhook?.[1] && request.method === "GET") return json(await app.routineWebhooks.view(webhook[1]));
  if (webhook?.[1] && request.method === "POST") {
    const input = await request.json().catch(() => null);
    return json(await app.routineWebhooks.rotate(webhook[1], input?.mode));
  }

  const routineActionMatch = path.match(/^\/api\/routines\/([^/]+)\/(pause|resume|test)$/);
  if (request.method === "POST" && routineActionMatch?.[1] && routineActionMatch[2]) {
    const input = await routineBody(request);
    if (routineActionMatch[2] === "test") {
      return json(await run(app.runRoutineNow(routineActionMatch[1], input.clientId)), 202);
    }
    const lifecycleAction = routineActionMatch[2] === "pause" ? "pause" : "resume";
    return json(
      await run(
        app.routineLifecycle(
          routineActionMatch[1],
          input.clientId,
          lifecycleAction,
          input.expectedRevision
        )
      )
    );
  }
  const routineMatch = path.match(/^\/api\/routines\/([^/]+)$/);

  if (request.method === "DELETE" && routineMatch?.[1]) {
    const input = await routineBody(request);
    return json(
      await run(
        app.routineLifecycle(routineMatch[1], input.clientId, "delete", input.expectedRevision)
      )
    );
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  effectRoute("GET", /^\/api\/bots\/([^/]+)\/routines$/, ({ app }, id) => app.listRoutines(id)),
  effectRoute("GET", /^\/api\/channels\/([^/]+)\/routines$/, ({ app }, id) =>
    app.listGroupRoutines(id)
  ),
  effectRoute("GET", /^\/api\/routines\/([^/]+)\/executions$/, ({ app, url }, id) =>
    app.routineExecutions(id, Number(url.searchParams.get("limit") ?? 20))
  ),
  effectRoute("GET", /^\/api\/routines\/([^/]+)$/, ({ app }, id) => app.routineDetail(id)),
];
