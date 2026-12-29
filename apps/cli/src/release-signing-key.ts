import { createHash } from "node:crypto";
import { normalizeRepository, normalizeVersion } from "./config";

/** Public trust anchor for locally built OpenTeam releases. Private material stays outside Git. */
const LEGACY_KEY_ID = "openteam-local-release-2026-10-03";
const LEGACY_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEP7SK+uMfd3oYi3ccEoQo2ZeJ7DdW
Zxh3lDGxyQkeKdNqLI+PX135J4Em2uXpYu5saZuq/MoeQf2HQ1sR7WaWng==
-----END PUBLIC KEY-----
`;

export const LOCAL_RELEASE_KEY_ID = "openteam-local-release-2026-12-29";
export const LOCAL_RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEN1MerVpRV+fkvl+8H2gGDHjgHhU3
31Ws5S5/7Yp7GiizHo1Ghc0b5yU5FMRXruDbsj1gTo/rpuG8Z1IvEYi0Dg==
-----END PUBLIC KEY-----
`;

// Preserve historical downloads without authorizing the retired key for new releases.
export function localReleasePublicKey(hint: string, version: string): string | undefined {
  if (hint === LOCAL_RELEASE_KEY_ID) return LOCAL_RELEASE_PUBLIC_KEY;
  if (hint === LEGACY_KEY_ID && /^0\.0\.([0-9]|1[0-9]|2[0-2])$/.test(normalizeVersion(version)))
    return LEGACY_PUBLIC_KEY;
  return undefined;
}

/** Bind a signature to the release identity and content, preventing cross-version replay. */
export const localReleaseSigningPayload = (repository: string, version: string, artifact: Uint8Array): Buffer =>
  Buffer.from(`OpenTeam release signature v1\nrepository:${normalizeRepository(repository)}\nversion:${normalizeVersion(version)}\nsha256:${createHash("sha256").update(artifact).digest("hex")}\n`);
