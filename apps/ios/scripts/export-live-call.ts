import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";

// The Live call engine: the desktop's call controller (packages/live), bundled for the app's hidden WKWebView.
const root = resolve(import.meta.dir, "../../..");
const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "live-call.ts")],
  target: "browser",
  format: "esm",
  minify: true,
});
if (!result.success) throw new Error(String(result.logs));
const source = (await result.outputs[0]!.text()).replace(/<\/script/gi, "<\\/script");
// The document loads with an https base URL (a secure context, which WebRTC and the microphone need); it reaches the
// network only through WebRTC media to the voice. Server requests go through native.
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; media-src blob: mediastream:; connect-src 'none'; form-action 'none'; base-uri 'none'"></head><body><script type="module">${source}</script></body></html>`;
const output = resolve(root, "apps/ios/Sources/App/Resources/LiveCall.html");
if (process.argv.includes("--check")) {
  if ((await Bun.file(output).text().catch(() => "")) !== html) throw new Error("LiveCall.html is stale: run bun scripts/export-live-call.ts");
  console.log("LiveCall.html is current.");
} else {
  await writeFile(output, html);
  console.log(`Generated the Live call engine (${Buffer.byteLength(html)} bytes).`);
}
