// The server's upload routes over a folder, as their own process, for tests that kill it or
// reach it from another runtime. Prints its port on the first line (PORT asks for one).
// See asset-uploads-chaos.test.ts and apps/ios/Tests/CoreTests/UploadLiveChaosTests.swift.
//   GET /__qa/content/<assetId>   a stored file's bytes
//   GET /__qa/faults              every 5xx this process answered with
import { join } from "node:path";
import { AssetStore, AssetUploadSessions } from "@openteam/messaging";
import { errorResponse } from "../../src/http";
import { clientRoutes } from "../../src/routes/client";
import type { RouteContext } from "../../src/routes/context";

const root = process.env.ASSET_UPLOAD_ROOT;
if (!root) throw new Error("ASSET_UPLOAD_ROOT is required");
const assets = new AssetStore({ root: join(root, "assets"), allowedFileRoots: [root] });
const app = { assetUploads: new AssetUploadSessions(assets), prefetchVoiceNote() {} };
const faults: string[] = [];
const server = Bun.serve({
  port: Number(process.env.PORT ?? 0),
  hostname: "127.0.0.1",
  idleTimeout: 30,
  maxRequestBodySize: Number.MAX_SAFE_INTEGER,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
    if (path === "/__qa/faults") return Response.json(faults);
    if (path.startsWith("/__qa/content/")) {
      const file = Bun.file(assets.contentPath(path.slice("/__qa/content/".length)));
      return (await file.exists()) ? new Response(file) : new Response("Not stored", { status: 404 });
    }
    try {
      return (
        (await clientRoutes({ app, request, url, path, authMode: "disabled", authenticatedSessionId: null } as unknown as RouteContext))
        ?? new Response("Not found", { status: 404 })
      );
    } catch (error) {
      const response = errorResponse(error);
      if (response.status >= 500) faults.push(`${request.method} ${url.pathname}${url.search} → ${String(error)}`);
      return response;
    }
  },
});
console.log(server.port);
