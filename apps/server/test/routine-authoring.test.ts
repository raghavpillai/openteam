import { expect, test } from "bun:test";
import type { RouteContext } from "../src/routes/context";
import { routineRoutes } from "../src/routes/routine";

test.each([
  ["POST", "/api/bots/bot-id/routines"],
  ["POST", "/api/channels/group-id/routines"],
  ["PATCH", "/api/routines/routine-id"],
])("direct authoring through %s %s redirects setup to chat", async (method, path) => {
  const request = new Request(`https://example.test${path}`, {
    method,
    body: JSON.stringify({ name: "Check mail", schedule: "0 9 * * 1-5" }),
  });
  await expect(routineRoutes({ request, path } as RouteContext)).rejects.toMatchObject({
    status: 405,
    code: "routine_requires_agent",
  });
});
