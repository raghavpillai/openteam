# Releasing OpenTeam

Push a new stable version tag from the tested release commit. The tag must match
all package versions. The release workflow builds both architectures in GHCR,
pins the Compose manifest by digest and signs Compose, the five raw CLI binaries
and the Linux AppImage with GitHub Actions OIDC and Sigstore. It verifies every
bundle before uploading the signed-release workflow artifact. It does not promote
the GitHub release. Keep the workflow at `.github/workflows/release.yml` because
installed clients check the exact workflow path and tag.

Combine the workflow artifact with the separately notarized Mac builds in a draft,
generate DESKTOP_SHA256SUMS, then test the previous client against these assets.
Verify anonymous image pulls and both installer paths before marking Latest.

## Preparation checks

Before every iOS upload, query App Store Connect builds **and build uploads**
read-only, including unfinished uploads, and choose an unused build number. Recheck
immediately before uploading because source metadata does not reserve it on Apple.
Update `apps/ios/release.json`, then regenerate the checked-in Xcode project with
`python3 apps/ios/scripts/generate-project.py`. Keep signing credentials outside Git
and logs. For a public iOS update notice, verify the exact version/build is valid,
unexpired, approved and available in the public TestFlight group before updating
`apps/landing/public/ios-update.json` and deploying the site.

Record the tested SHA, worktree, tool versions and focused metadata, generated
configuration, documentation rendering/link checks and tests. Keep these results
separate from the full repository gate, desktop interaction QA, native device QA,
and installed-artifact verification. Review those broader checks before promotion.
Siri AI preview reasoning and app-skill selection require supported physical hardware,
preview access, and a development-signed or internal TestFlight build; simulator
checks and external public TestFlight do not establish that behavior. See the
[iOS build and preview requirements](../apps/ios/README.md#siri-ai-preview-and-app-skills).

A version bump and passing source checks do not establish installer quality,
device behavior, or TestFlight availability. Candidate preparation does not publish
a tag, GitHub release, installer, container, or TestFlight build. Keep public update
feeds at verified releases until new artifacts are available and verified.

## Website, documentation, and blog

Deploy the complete `apps/landing` site from the exact final release source revision,
including its documentation and all existing merged blog content. Use the pinned
Bun version and frozen lockfile, run `bun --filter @openteam/landing typecheck`,
`bun --filter @openteam/landing test`, and `bun --filter @openteam/landing build`,
and record the deployed source SHA. The site's content generator builds both docs
and blog; do not deploy an older site bundle or treat docs generation alone as a
site deployment. Preserve development documentation and existing blog posts when
preparing release documentation; a release does not require a new blog post.

After deployment, verify the landing page, download page, docs navigation and search,
Markdown/LLM indexes, existing blog routes and images, and the public iOS update feed.
Only advertise the exact native build whose public TestFlight availability was
verified; preparing the next candidate's metadata is not evidence of publication.

## macOS desktop

Build the requested source revision in an isolated checkout so unrelated working-tree
changes cannot enter an installer. For an existing release, use its exact tag commit;
do not move the tag just to add a missing installer. Use the Bun version pinned in
root `package.json`, install with `bun install --frozen-lockfile`, and generate the
database client with `bun run db:generate`.

From `apps/desktop`, run `bun run typecheck` and `bun run package:mac-release`.
The signed release script requires a Developer ID Application identity selected by
`CSC_NAME` and notarization credentials. `CSC_LINK` and `CSC_KEY_PASSWORD` can import
a protected P12 into a temporary Keychain. Supply notarization through one complete
credential mode:

- `APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`.
- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`.
- `APPLE_KEYCHAIN_PROFILE` (and the existing corresponding Keychain credentials).

Keep credentials outside the repository, pass them through the process environment,
and never put their values in logs. Keep the signing identity consistent across
releases. The release command enables hardened runtime, notarizes the app, checks
package budgets, and verifies Developer ID signatures, entitlements, Gatekeeper,
and the stapled notarization ticket. Verify DMG integrity with `hdiutil verify`; mount it read-only and verify the enclosed
app with `codesign --verify --deep --strict`, `spctl --assess --type execute`, and
`xcrun stapler validate` before distributing it. The notarization ticket is stapled
to the app, not necessarily to the DMG container.

`package:mac-local` makes an ad-hoc build for testing; use `package:mac-release`
for public installers. The maintainer's reusable local release skill lives in a
private, gitignored `.agents/skills/openteam-macos-release/` folder.

## Linux desktop

Build on an x86_64 Linux machine from an isolated checkout prepared the same way.
From `apps/desktop`, run `bun run typecheck` and `bun run package`. electron-builder
builds for the current platform, so this writes `OpenTeam-<version>-linux-x86_64.AppImage`
and `latest-linux.yml` to `apps/desktop/release/`, then checks package budgets. For a local fallback, sign the
AppImage with `apps/cli/scripts/sign-release.ts` (it takes any file paths) so it ships with
its `.sigstore.json` bundle, as published releases do.

## Publish artifacts

Upload the verified macOS DMG, ZIP, blockmaps, and `latest-mac.yml`, and the Linux
AppImage and `latest-linux.yml`, from `apps/desktop/release/` to the intended release
using `gh release upload <tag> <files>`. Do not replace existing assets unless that
replacement is intended. Preserve other platforms' entries in `DESKTOP_SHA256SUMS`,
add the hashes of the uploaded files, and upload the merged checksum file. Download
each published installer and verify its hash.

The download page selects `OpenTeam-<version>-mac-arm64.dmg` from the latest published
GitHub release and caches lookups for five minutes. Verify the download page resolves
the installer after publication. A local build alone does not make a public download.

## Core artifacts and trust

Use workflow signatures for public releases so older clients can update. The
retired October 2026 local key is trusted only for historical versions through
0.0.22. The replacement local key is for clients that include its public key
starting in 0.1.0. Keep its private PEM outside Git, owner-readable only, with a
protected backup. For local signing, set OPENTEAM_RELEASE_SIGNING_KEY_PATH and
run `bun apps/cli/scripts/sign-release.ts <files>`. The helper verifies the public
key, records signatures in Rekor, and checks each bundle before writing it.
Never substitute a local signature for the workflow signature during migration.

The tag version must match the CLI, server, worker, computer, desktop, and iOS package
versions and `apps/ios/release.json`. Before cutting a new core release, run the full
repository checks and verify anonymous image pulls and a fresh installation.
