import { describe, expect, test } from "bun:test";
import { versionNotice } from "../src/renderer/lib/version-notice";

type Input = Parameters<typeof versionNotice>[0];
const server: NonNullable<Input["server"]> = {
  status: "ready", currentVersion: "0.1.0", updaterAvailable: true, safeToCloseDesktop: false,
};
const outdatedApp: Input = {
  clientVersion: "0.0.22", compatibility: "client-update-required",
  desktop: { status: "available", latestVersion: "0.1.0" }, failure: null, openedInBrowser: false, server,
};
const outdatedServer: Input = {
  ...outdatedApp, clientVersion: "0.1.0", compatibility: "server-update-required",
  server: { ...server, currentVersion: "0.0.22" },
};

describe("version notice", () => {
  test("says nothing unless the versions can't work together", () => {
    for (const compatibility of ["compatible", "update-recommended", "unknown", null] as const)
      expect(versionNotice({ ...outdatedApp, compatibility })).toBeNull();
    expect(versionNotice({ ...outdatedApp, server: null })).toBeNull();
  });

  test("offers the step the desktop update is on", () => {
    const at = (status: OpenTeamUpdateStatus["status"]) =>
      versionNotice({ ...outdatedApp, desktop: { status, latestVersion: "0.1.0" } });
    for (const status of ["idle", "checking", "up-to-date", "available", "error"] as const)
      expect(at(status)?.action?.label).toBe("Update");
    expect(at("downloading")).toMatchObject({ stage: "downloading", action: null });
    expect(at("downloaded")?.action).toMatchObject({ kind: "restart", label: "Restart" });
    expect(at("installing")).toMatchObject({ stage: "restarting", action: null });
  });

  test("an old failure doesn't hide a download that is under way or done", () => {
    const failed = { ...outdatedApp, failure: "No connection." };
    expect(versionNotice(failed)).toMatchObject({ stage: "failed", description: "No connection." });
    for (const status of ["downloading", "downloaded"] as const)
      expect(versionNotice({ ...failed, desktop: { status, latestVersion: null } })?.stage).not.toBe("failed");
  });

  test("never compares a version with itself", () => {
    // A newer API protocol can part two builds that report the same version.
    for (const input of [outdatedApp, outdatedServer]) {
      const same = versionNotice({ ...input, server: { ...server, currentVersion: input.clientVersion } });
      expect(same?.description).not.toContain(input.clientVersion);
    }
  });

  test("updates the server when it can, and hands over the command when it can't", () => {
    expect(versionNotice(outdatedServer)?.action?.kind).toBe("update-server");
    const manual = versionNotice({ ...outdatedServer, server: { ...outdatedServer.server!, updaterAvailable: false } });
    expect(manual?.action?.kind).toBe("copy-command");
    expect(manual?.description).toContain("Run the update command on it.");
  });

  test("only promises the server update survives closing the app when it does", () => {
    const updating = (safeToCloseDesktop: boolean) =>
      versionNotice({ ...outdatedServer, server: { ...outdatedServer.server!, status: "updating", safeToCloseDesktop } });
    expect(updating(true)?.description).toContain("keeps going");
    expect(updating(false)?.description).not.toContain("keeps going");
  });
});
