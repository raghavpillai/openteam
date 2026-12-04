import {
  assessOpenTeamAuthSession,
  createAuthSnapshotStore,
  createOpenTeamAuthClient,
  normalizeBaseUrl,
  type OpenTeamAuthSnapshot,
  type OpenTeamAuthUser,
  OpenTeamClientError,
  parseAuthUser,
} from "@openteam/client-core";
import { authErrorMessage } from "@openteam/product-core/auth-feedback";
import { resolveConfiguredApiBase } from "./runtime-url";
import { readNativeAuthWithDeadline } from "./native-auth-deadline";

export type {
  OpenTeamAuthConnection,
  OpenTeamAuthMode,
  OpenTeamAuthSnapshot,
  OpenTeamAuthStatus,
  OpenTeamAuthUser,
} from "@openteam/client-core";
export { parseAuthUser } from "@openteam/client-core";

const API_BASE = resolveConfiguredApiBase(
  window.location.href,
  localStorage,
  import.meta.env.VITE_OPENTEAM_API_URL
);
const USER_KEY = "openteam:auth-user";
export const AUTH_REQUIRED_EVENT = "openteam:auth-required";

const readCachedUser = (): OpenTeamAuthUser | null => {
  try {
    return parseAuthUser(JSON.parse(localStorage.getItem(USER_KEY) ?? "null"));
  } catch {
    return null;
  }
};

const cacheUser = (user: OpenTeamAuthUser | null): void => {
  if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  else localStorage.removeItem(USER_KEY);
};

const authStore = createAuthSnapshotStore({
  status: "checking",
  mode: "required",
  connection: "unknown",
  error: null,
  user: readCachedUser(),
});

export const getAuthSnapshot = authStore.getSnapshot;
export const subscribeAuthSnapshot = authStore.subscribe;

let token: string | null = null;
let desktopMachineId: string | undefined;
export const getDesktopMachineId = () => desktopMachineId;
let credentialGeneration = 0;
export const getAuthCredentialGeneration = () => credentialGeneration;
/** Nonsecret ownership for transient ScreenBot work, never an account id or credential. */
export const AUTH_CREDENTIALS_CHANGED_EVENT = "openteam:auth-credentials-changed";
let screenBotAccountScope: string | null = null;
let screenBotIdentity: string | null = null;
export const getScreenBotAccountScope = () => screenBotAccountScope;
const invalidateScreenBotAccount = () => {
  screenBotAccountScope = null;
  screenBotIdentity = null;
  // Invalidate main before any credential storage/network await or workspace effect cleanup.
  window.openteam?.screenbot?.publishRoster({ accountScope: null, bots: [], dictation: false });
  window.dispatchEvent(new Event(AUTH_CREDENTIALS_CHANGED_EVENT));
};
authStore.subscribe(() => {
  const auth = authStore.getSnapshot();
  if (auth.status === "checking") return;
  if (auth.status !== "authenticated") {
    invalidateScreenBotAccount();
    return;
  }
  const identity = JSON.stringify([credentialGeneration, auth.mode, auth.user?.id]);
  if (identity === screenBotIdentity) return;
  invalidateScreenBotAccount();
  screenBotIdentity = identity;
  screenBotAccountScope = crypto.randomUUID();
});

let tokenReadRequest: Promise<string | null> | null = null;
let refreshRequest: Promise<OpenTeamAuthSnapshot> | null = null;

const authClient = (baseUrl = API_BASE) => createOpenTeamAuthClient({ baseUrl });
const authBridge = () => window.openteam?.auth;

const requestSignIn = (baseUrl: string, username: string, password: string) => {
  const bridge = authBridge();
  return bridge
    ? bridge.signIn(baseUrl, username, password)
    : authClient(baseUrl).signIn(username, password);
};

const loadAuthToken = (): Promise<string | null> => {
  if (token) return Promise.resolve(token);
  if (tokenReadRequest) return tokenReadRequest;
  const generation = credentialGeneration;
  tokenReadRequest = (async () => {
    let stored: string | null = null;
    const bridge = authBridge();
    if (bridge) stored = (await readNativeAuthWithDeadline(bridge.readToken())).token;
    if (generation !== credentialGeneration) return token;
    token = stored;
    return token;
  })().finally(() => {
    tokenReadRequest = null;
  });
  return tokenReadRequest;
};

// Set when the server turned this device's sign-in down (it expired or was revoked), so the
// sign-in screens open on the account step for the same server and say why.
let serverSignOut: { username: string } | null = null;
export const SERVER_SIGN_OUT_NOTE = "You were signed out. Sign in again to continue.";
/** Whether the server signed this device out, and the account it was signed in as. */
export const getServerSignOut = () => serverSignOut;

const persistAuthToken = async (next: string | null): Promise<void> => {
  if (next) serverSignOut = null;
  if (!next) desktopMachineId = undefined;
  const generation = ++credentialGeneration;
  invalidateScreenBotAccount();
  const bridge = authBridge();
  if (!next) token = null;
  if (bridge) {
    if (next) await bridge.writeToken(next);
    else await bridge.clearToken().catch(() => undefined);
  }
  if (generation !== credentialGeneration) throw new Error("Sign-in was cancelled. Please try again.");
  token = next;
};

const removeAuthCredentials = async (): Promise<void> => {
  await persistAuthToken(null);
  cacheUser(null);
};

export const getAuthToken = (): string | null => token;

export const clearAuthToken = (expectedToken?: string | null): void => {
  if (expectedToken !== undefined && expectedToken !== token) return;
  credentialGeneration += 1;
  invalidateScreenBotAccount();
  token = null;
  desktopMachineId = undefined;
  refreshRequest = null;
  cacheUser(null);
  void authBridge()
    ?.clearToken()
    .catch(() => undefined);
  authStore.publish({
    status: "signed-out",
    mode: "required",
    connection: "online",
    error: null,
    user: null,
  });
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
};

export const forceLogOut = (): void => {
  serverSignOut = null;
  clearAuthToken();
};

const rememberServerSignOut = () => {
  const user = readCachedUser();
  serverSignOut = { username: user?.username ?? "" };
};

/** A request was refused as signed out: sign in again, to the same server and account. */
export const expireAuthToken = (expectedToken: string | null): void => {
  if (expectedToken !== token) return;
  rememberServerSignOut();
  clearAuthToken(expectedToken);
};

export const authHeaders = (): HeadersInit => {
  const currentToken = getAuthToken();
  return currentToken ? { authorization: `Bearer ${currentToken}` } : {};
};

export const refreshAuthSession = (): Promise<OpenTeamAuthSnapshot> => {
  if (refreshRequest) return refreshRequest;
  const generation = credentialGeneration;
  authStore.publish({ ...authStore.getSnapshot(), status: "checking", error: null });
  const request = (async () => {
    const assessment = await assessOpenTeamAuthSession({
      client: authClient(),
      loadToken: loadAuthToken,
    });
    // Verification begun under old credentials cannot reauthorize transient account work.
    if (generation !== credentialGeneration) return authStore.getSnapshot();
    if (assessment.clearCredentials) {
      // A saved sign-in the server no longer accepts, as opposed to auth being turned off.
      if (assessment.status === "signed-out") rememberServerSignOut();
      await removeAuthCredentials();
      if (generation + 1 !== credentialGeneration) return authStore.getSnapshot();
    }
    if (assessment.user) cacheUser(assessment.user);
    if (assessment.status === "authenticated") void authBridge()?.connectMachine?.(API_BASE).then(result => { desktopMachineId = result.machineId; }).catch(() => undefined);
    return authStore.publish({
      status: assessment.status,
      mode: assessment.mode,
      connection: assessment.connection,
      error: null,
      user:
        assessment.user ??
        (assessment.status === "authenticated" && assessment.mode === "required"
          ? readCachedUser()
          : null),
    });
  })()
    .catch((cause) =>
      generation !== credentialGeneration ? authStore.getSnapshot() : authStore.publish({
        status: "signed-out",
        mode: "required",
        connection: "unknown",
        error: authErrorMessage(cause, "Could not restore your sign-in. Please sign in again."),
        user: null,
      })
    )
    .finally(() => {
      if (refreshRequest === request) refreshRequest = null;
    });
  refreshRequest = request;
  return request;
};

export const signIn = async (username: string, password: string): Promise<OpenTeamAuthSnapshot> => {
  const generation = credentialGeneration;
  const result = await requestSignIn(API_BASE, username, password);
  if (generation !== credentialGeneration) throw new Error("Sign-in was cancelled. Please try again.");
  await persistAuthToken(result.token);
  cacheUser(result.user);
  const session = await refreshAuthSession();
  if (session.status !== "authenticated") {
    throw new Error(session.error ?? "The server could not verify your sign-in. Please try again.");
  }
  return session;
};

export interface OpenTeamServerConnection {
  baseUrl: string;
  mode: "required" | "disabled";
}

export const testServerConnection = async (
  serverUrl: string
): Promise<OpenTeamServerConnection> => {
  const baseUrl = normalizeBaseUrl(serverUrl);
  try {
    return { baseUrl, mode: await authClient(baseUrl).validateServer() };
  } catch (cause) {
    if (cause instanceof OpenTeamClientError && cause.code === "offline" && cause.status === 0) {
      throw new Error(
        "Could not reach this OpenTeam server. Check the endpoint and your connection."
      );
    }
    throw cause;
  }
};

export const clearAuthCredentialsForServerChange = async (): Promise<void> => {
  await removeAuthCredentials();
  authStore.publish({
    status: "signed-out",
    mode: "required",
    connection: "online",
    error: null,
    user: null,
  });
};

export const signInToServer = async (
  serverUrl: string,
  username: string,
  password: string
): Promise<void> => {
  const generation = credentialGeneration;
  const result = await requestSignIn(normalizeBaseUrl(serverUrl), username, password);
  if (generation !== credentialGeneration) throw new Error("Sign-in was cancelled. Please try again.");
  await persistAuthToken(result.token);
  cacheUser(result.user);
};

export const signOut = async (): Promise<void> => {
  const currentToken = token ?? (await loadAuthToken());
  // Local ownership ends before waiting for remote revocation (which may be offline).
  clearAuthToken(currentToken);
  try {
    if (currentToken) {
      const bridge = authBridge();
      if (bridge) await bridge.signOut(API_BASE, currentToken);
      else await authClient().signOut(currentToken);
    }
  } catch {
    // Local sign-out must still succeed if the server is unavailable.
  }
};

export const hasValidSession = async (): Promise<boolean> =>
  (await refreshAuthSession()).status === "authenticated";
