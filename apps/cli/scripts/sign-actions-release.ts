import { sign } from "sigstore";
import { verifyArtifactSignature } from "../src/release";

const repository = "raghavpillai/openteam";
const version: string = (await Bun.file(new URL("../package.json", import.meta.url)).json()).version;
const ref = `refs/tags/v${version}`;
if (
  process.env.GITHUB_WORKFLOW_REF !== `${repository}/.github/workflows/release.yml@${ref}` ||
  process.env.GITHUB_REF !== ref ||
  process.env.GITHUB_EVENT_NAME !== "push" ||
  !process.env.ACTIONS_ID_TOKEN_REQUEST_URL
) throw new Error("Expected the OpenTeam release workflow on the exact version tag");

const files = process.argv.slice(2);
if (!files.length) throw new Error("Missing release artifacts");
for (const file of files) {
  const artifact = Buffer.from(await Bun.file(file).arrayBuffer());
  const bundle = await sign(artifact, { tlogUpload: true, timeout: 30_000, retry: 2 });
  const serializedBundle = JSON.stringify(bundle);
  await verifyArtifactSignature({ repository, version, artifact, serializedBundle });
  await Bun.write(`${file}.sigstore.json`, serializedBundle + "\n");
  console.log(`Signed and verified ${file}`);
}
