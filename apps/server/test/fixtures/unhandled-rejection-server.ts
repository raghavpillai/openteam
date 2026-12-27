import { handleUnhandledRejections, noteClientDisconnects } from "../../src/unhandled-rejections";

// The mechanism behind a server crash: a promise that rejects when the client goes away, with no
// handler. `?fault=bug` leaves an ordinary error unhandled instead.
if (process.env.HANDLE_REJECTIONS === "1") handleUnhandledRejections();

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    noteClientDisconnects(request, url.pathname);
    if (url.searchParams.get("fault") === "bug") void Promise.reject(new Error("a real fault"));
    if (request.method === "POST") {
      new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason)));
      await Bun.sleep(400);
    }
    return new Response("served");
  },
});
console.log(`port ${server.port}`);
