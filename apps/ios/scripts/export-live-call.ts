import { resolve } from "node:path";
import { rm, writeFile } from "node:fs/promises";

// The Live call engine: the desktop's call controller (packages/live), bundled as one script for the app to run in
// JavaScriptCore. It reaches nothing by itself: server requests, the connection and the sound all go through native.
const root = resolve(import.meta.dir, "../../..");
const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "live-call.ts")],
  target: "browser",
  format: "iife",
  minify: true,
});
if (!result.success) throw new Error(String(result.logs));
const source = await result.outputs[0]!.text();
const output = resolve(root, "apps/ios/Sources/App/Resources/LiveCall.js");
if (process.argv.includes("--check")) {
  if ((await Bun.file(output).text().catch(() => "")) !== source) throw new Error("LiveCall.js is stale: run bun scripts/export-live-call.ts");
  console.log("LiveCall.js is current.");
} else {
  await writeFile(output, source);
  // The engine used to ship as a page for a hidden web view.
  await rm(resolve(root, "apps/ios/Sources/App/Resources/LiveCall.html"), { force: true });
  console.log(`Generated the Live call engine (${Buffer.byteLength(source)} bytes).`);
}
