import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_DISABLED_FEATURES } from "../src/screen-broker";
import { RESTORE_TABS_MARKER } from "../src/browser/profile-authority";
import { managedBrowserNetworkArguments } from "../src/browser-network";
import { TAB_UNLOAD_FEATURE } from "../src/screen/tab-unload";

const launcher = readFileSync(join(import.meta.dir, "../../../docker/openteam-screen-launch"), "utf8");

test("the desktop's browser launcher turns off the same Chromium features as bot browsers", () => {
  const features = launcher.match(/--disable-features=([\w,]+)/)?.[1]?.split(",");
  expect(features).toEqual(BROWSER_DISABLED_FEATURES);
  expect(BROWSER_DISABLED_FEATURES).toContain("BackForwardCache");
  // A tab unloaded for memory keeps its identity only with this on, however the browser was opened.
  expect(launcher.match(/--enable-features=([\w,]+)/)?.[1]).toBe(TAB_UNLOAD_FEATURE);
});

test("the desktop's browser launcher loads the same extensions and reopens tabs after an idle close", () => {
  expect(launcher).toContain('--load-extension="$OPENTEAM_BROWSER_EXTENSIONS"');
  expect(launcher).toContain(`restore_marker="$browser_profile/${RESTORE_TABS_MARKER}"`);
  expect(launcher).toContain("--restore-last-session");
});

test("the proxy network mode keeps the ad blocker while turning other extensions off", () => {
  const previous = process.env.OPENTEAM_COMPUTER_NETWORK;
  try {
    delete process.env.OPENTEAM_COMPUTER_NETWORK;
    expect(managedBrowserNetworkArguments(["/p-extensions/ubol"])).toContain("--disable-extensions-except=/p-extensions/ubol");
    expect(managedBrowserNetworkArguments()).toContain("--disable-extensions");
    process.env.OPENTEAM_COMPUTER_NETWORK = "1";
    expect(managedBrowserNetworkArguments(["/p-extensions/ubol"]).some((flag) => flag.includes("extensions"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.OPENTEAM_COMPUTER_NETWORK;
    else process.env.OPENTEAM_COMPUTER_NETWORK = previous;
  }
});

test.skipIf(!existsSync("/usr/bin/python3"))("the desktop's launcher reopens the recorded pages when Chromium saved no session", async () => {
  const root = await mkdtemp(join(tmpdir(), "screen-launch-"));
  try {
    const tools = join(root, "tools");
    const profile = join(root, "profile");
    await mkdir(tools, { recursive: true });
    await mkdir(join(profile, "Default"), { recursive: true });
    await writeFile(join(tools, "google-chrome"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const launch = (...args: string[]) => spawnSync("sh", [join(import.meta.dir, "../../../docker/openteam-screen-launch"), "chromium", ...args], {
      env: { ...process.env, OPENTEAM_BROWSER_PROFILE: profile, OPENTEAM_TOOLS_DIR: tools, OPENTEAM_BROWSER_DEBUG_PORT: "1", OPENTEAM_BROWSER_EXTENSIONS: "" },
      encoding: "utf8",
    }).stdout.trim().split("\n");
    const marker = (tabs: unknown[]) => writeFile(join(profile, RESTORE_TABS_MARKER), JSON.stringify({ botId: "bot", tabs }));
    // Only web pages, one argument each, never globbed.
    await marker(["https://a.test/x?y=1&z=*", "javascript:alert(1)", "https://b.test/ c", "https://b.test/"]);
    expect(launch().slice(-3)).toEqual(["--new-window", "https://a.test/x?y=1&z=*", "https://b.test/"]);
    expect(existsSync(join(profile, RESTORE_TABS_MARKER))).toBe(false);
    // A page the panel asked for wins over the recorded ones.
    await marker(["https://a.test/"]);
    expect(launch("https://asked.test/").slice(-2)).toEqual(["--new-window", "https://asked.test/"]);
    expect(launch().slice(-2)).toEqual(["--new-window", "about:blank"]);
    // With a saved session, Chromium reopens it.
    await mkdir(join(profile, "Default", "Sessions"), { recursive: true });
    await writeFile(join(profile, "Default", "Sessions", "Session_1"), "");
    await marker(["https://a.test/"]);
    expect(launch()).toContain("--restore-last-session");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
