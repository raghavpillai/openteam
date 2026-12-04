import { afterAll, describe, expect, test } from "bun:test";

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

const values = new Map<string, string>();
const storage: Storage = {
  clear: () => values.clear(),
  getItem: (key) => values.get(key) ?? null,
  key: (index) => [...values.keys()][index] ?? null,
  get length() {
    return values.size;
  },
  removeItem: (key) => values.delete(key),
  setItem: (key, value) => values.set(key, value),
};
let secureToken: string | null = null;
let failTokenRead = false;
let failTokenWrite = false;
let signOutWork = async () => {};
const screenBotRosters: unknown[] = [];

Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    dispatchEvent: () => true,
    location: { href: "http://127.0.0.1:8787" },
    openteam: {
      screenbot: { publishRoster: (roster: unknown) => screenBotRosters.push(roster) },
      auth: {
        signIn: async (serverUrl: string, username: string, password: string) => {
          nativeCalls.push({ method: "signIn", serverUrl, username, password });
          return { token: "test-session-token", user };
        },
        signOut: async (serverUrl: string, token: string) => {
          nativeCalls.push({ method: "signOut", serverUrl, token });
          await signOutWork();
        },
        readToken: async () => {
          if (failTokenRead) throw new Error("Keychain unavailable: native diagnostic");
          return { token: secureToken, persistence: "disk", backend: "test" };
        },
        writeToken: async (token: string) => {
          if (failTokenWrite) throw new Error("Secure sign-in storage did not respond");
          secureToken = token;
          return { token, persistence: "disk", backend: "test" };
        },
        clearToken: async () => {
          secureToken = null;
          return { token: null, persistence: "disk", backend: "test" };
        },
      },
    },
  },
});

const calls: Array<{ method: string; url: string }> = [];
const nativeCalls: Array<Record<string, string>> = [];
const user = {
  email: "owner@openteam.invalid",
  id: "owner-1",
  image: null,
  name: "owner",
  username: "owner",
};

const openTeamFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  calls.push({ method, url });
  if (url.endsWith("/api/auth/login")) {
    return Response.json({ user }, { headers: { "set-auth-token": "test-session-token" } });
  }
  if (url.endsWith("/api/auth/config")) return Response.json({ mode: "required" });
  if (url.endsWith("/api/auth/get-session")) {
    return Response.json({ session: { id: "session-1" }, user });
  }
  if (url.endsWith("/api/auth/sign-out")) return new Response(null, { status: 204 });
  return new Response(null, { status: 404 });
}) as typeof fetch;
globalThis.fetch = openTeamFetch;

const auth = await import("../../src/renderer/client/auth");
const { API_BASE } = await import("../../src/renderer/client/http");
// Renderer modules can be cached by an earlier fixture. Keep this fake page on
// its transport's origin, just as one real renderer remains on its selected host.
window.location.href = API_BASE;
const { captureServerUpdateConsent } = await import("../../src/renderer/lib/update-ownership");

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("desktop authenticated session", () => {
  test("server update consent survives same-account verification but not a later login", async () => {
    await auth.signIn("owner", "synthetic");
    const assertConsent = captureServerUpdateConsent();
    await auth.refreshAuthSession();
    expect(assertConsent).not.toThrow();
    let release!: () => void;
    const preflight = new Promise<void>((resolve) => { release = resolve; });
    let mutations = 0;
    const updating = preflight.then(() => { assertConsent(); mutations++; });
    await auth.signOut();
    await auth.signIn("owner", "synthetic");
    release();
    await expect(updating).rejects.toThrow("Review the update again");
    expect(mutations).toBe(0);
    expect(captureServerUpdateConsent()).not.toThrow();
  });

  test("server update consent rejects a replaced account even without token rotation", async () => {
    await auth.signIn("owner", "synthetic");
    const assertConsent = captureServerUpdateConsent();
    const originalId = user.id;
    try {
      user.id = "replacement-owner";
      await auth.refreshAuthSession();
      expect(assertConsent).toThrow("Review the update again");
    } finally { user.id = originalId; await auth.signOut(); }
  });

  test("server update consent rejects a newly selected host before the window reloads", async () => {
    await auth.signIn("owner", "synthetic");
    const assertConsent = captureServerUpdateConsent();
    try {
      localStorage.setItem("openteam:server-url", "https://other-server.example");
      expect(assertConsent).toThrow("Review the update again");
    } finally { localStorage.removeItem("openteam:server-url"); await auth.signOut(); }
  });

  test("failed secure persistence cannot publish a signed-in session", async () => {
    await auth.clearAuthCredentialsForServerChange();
    failTokenWrite = true;
    try {
      await expect(auth.signIn("owner", "secret")).rejects.toThrow("Secure sign-in storage did not respond");
      expect(auth.getAuthToken()).toBeNull();
      expect(secureToken).toBeNull();
      expect(auth.getAuthSnapshot().status).toBe("signed-out");
      expect(localStorage.getItem("openteam:auth-user")).toBeNull();
    } finally {
      failTokenWrite = false;
    }
  });
  test("publishes the logged-in owner and clears it on sign-out", async () => {
    const connection = await auth.testServerConnection("https://bots.example.test/");
    expect(connection).toEqual({ baseUrl: "https://bots.example.test", mode: "required" });
    expect(calls.at(-1)?.url).toBe("https://bots.example.test/api/auth/config");

    const signedIn = await auth.signIn("owner", "secret");

    expect(signedIn).toEqual({
      mode: "required",
      status: "authenticated",
      connection: "online",
      error: null,
      user,
    });
    expect(auth.getAuthToken()).toBe("test-session-token");
    expect(secureToken).toBe("test-session-token");
    expect(localStorage.getItem("openteam:auth-token")).toBeNull();
    expect(nativeCalls.at(-1)).toMatchObject({
      method: "signIn",
      username: "owner",
      password: "secret",
    });

    await auth.signOut();

    expect(nativeCalls.at(-1)).toMatchObject({ method: "signOut", token: "test-session-token" });
    expect(calls.some(({ method }) => method === "POST")).toBe(false);
    expect(auth.getAuthToken()).toBeNull();
    expect(auth.getAuthSnapshot()).toEqual({
      mode: "required",
      status: "signed-out",
      connection: "online",
      error: null,
      user: null,
    });
  });

  test("uses native login for a newly selected remote server", async () => {
    await auth.signInToServer("http://100.94.42.50:8787/", "owner", "secret");
    expect(nativeCalls.at(-1)).toEqual({
      method: "signIn",
      serverUrl: "http://100.94.42.50:8787",
      username: "owner",
      password: "secret",
    });
    expect(secureToken).toBe("test-session-token");
    await auth.clearAuthCredentialsForServerChange();
  });

  test("rejects a reachable website that is not an OpenTeam server", async () => {
    globalThis.fetch = (async () => new Response("Not found", { status: 404 })) as typeof fetch;
    try {
      await expect(auth.testServerConnection("https://google.example.test")).rejects.toThrow(
        "not a compatible OpenTeam server"
      );
    } finally {
      globalThis.fetch = openTeamFetch;
    }
  });

  test("leaves startup checking with a readable error when secure storage fails, then retries", async () => {
    await auth.clearAuthCredentialsForServerChange();
    failTokenRead = true;
    try {
      const snapshot = await auth.refreshAuthSession();
      expect(snapshot.status).toBe("signed-out");
      expect(snapshot.user).toBeNull();
      expect(snapshot.error).toBe(
        "OpenTeam could not access your saved sign-in. Restart the app and try again."
      );
    } finally {
      failTokenRead = false;
    }
    expect((await auth.refreshAuthSession()).error).toBeNull();
    expect((await auth.signIn("owner", "secret")).status).toBe("authenticated");
    await auth.signOut();
  });

  test("reports rejected session verification instead of silently returning to the form", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/api/auth/get-session")
        ? new Response(null, { status: 401 })
        : openTeamFetch(input, init)) as typeof fetch;
    try {
      await expect(auth.signIn("owner", "secret")).rejects.toThrow(
        "The server could not verify your sign-in. Please try again."
      );
      expect(auth.getAuthToken()).toBeNull();
      expect(auth.getAuthSnapshot().status).toBe("signed-out");
    } finally {
      globalThis.fetch = openTeamFetch;
    }
  });
  test("ScreenBot scopes survive same-account verification and rotate at sign-out/relogin", async () => {
    await auth.signIn("owner", "synthetic");
    const scope = auth.getScreenBotAccountScope();
    expect(typeof scope).toBe("string");
    expect(scope).not.toContain("owner");
    expect(scope).not.toContain("test-session-token");
    await auth.refreshAuthSession();
    expect(auth.getScreenBotAccountScope()).toBe(scope);
    auth.clearAuthToken();
    expect(auth.getScreenBotAccountScope()).toBeNull();
    expect(screenBotRosters.at(-1)).toEqual({ accountScope: null, bots: [], dictation: false });
    await auth.signIn("owner", "synthetic");
    expect(auth.getScreenBotAccountScope()).not.toBe(scope);
    await auth.signOut();
  });

  test("credential replacement invalidates ScreenBot before native storage finishes", async () => {
    await auth.signIn("owner", "synthetic");
    const scope = auth.getScreenBotAccountScope();
    const replacement = auth.signInToServer("https://owned.example.test", "owner", "synthetic");
    // Native sign-in resolves, then persist invalidates before awaiting writeToken.
    await Promise.resolve();
    expect(auth.getScreenBotAccountScope()).toBeNull();
    await replacement;
    expect(auth.getScreenBotAccountScope()).toBeNull();
    expect(scope).toBeTruthy();
    await auth.clearAuthCredentialsForServerChange();
  });

  test("force logout clears the local session while server verification is pending", async () => {
    await auth.signIn("owner", "synthetic");
    let resolve!: (response: Response) => void;
    let entered!: () => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    const started = new Promise<void>((done) => { entered = done; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/auth/get-session")) { entered(); return pending; }
      return openTeamFetch(input, init);
    }) as typeof fetch;
    try {
      const refresh = auth.refreshAuthSession(); await started;
      const callsBeforeLogout = nativeCalls.length;
      auth.forceLogOut();
      expect(auth.getAuthSnapshot().status).toBe("signed-out");
      expect(auth.getAuthToken()).toBeNull();
      expect(secureToken).toBeNull();
      expect(nativeCalls.slice(callsBeforeLogout).some(({ method }) => method === "signOut")).toBe(false);
      resolve(Response.json({ session: { id: "old-session" }, user }));
      await refresh;
      expect(auth.getScreenBotAccountScope()).toBeNull();
      expect(auth.getAuthSnapshot().status).toBe("signed-out");
    } finally { globalThis.fetch = openTeamFetch; }
  });

  test("verified account replacement rotates scope even when credentials and bot ids are unchanged", async () => {
    await auth.signIn("owner", "synthetic");
    const scope = auth.getScreenBotAccountScope();
    const originalId = user.id;
    try {
      user.id = "replacement-owner";
      await auth.refreshAuthSession();
      expect(auth.getScreenBotAccountScope()).not.toBe(scope);
      expect(auth.getScreenBotAccountScope()).not.toContain("replacement-owner");
    } finally { user.id = originalId; await auth.signOut(); }
  });

  test("local ScreenBot ownership ends before remote sign-out finishes", async () => {
    await auth.signIn("owner", "synthetic");
    let finish!: () => void;
    signOutWork = () => new Promise<void>((resolve) => { finish = resolve; });
    try {
      const signingOut = auth.signOut();
      expect(auth.getScreenBotAccountScope()).toBeNull();
      expect(auth.getAuthSnapshot().status).toBe("signed-out");
      finish(); await signingOut;
    } finally { signOutWork = async () => {}; }
  });

});
