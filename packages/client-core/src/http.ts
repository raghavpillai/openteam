import { type CachedView, decodeView, ViewCache } from "./view-delta";

/** Minimal cross-platform fetch surface; avoids Bun/browser-specific static properties. */
export type OpenTeamFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OpenTeamTransportOptions {
  baseUrl: string;
  fetch?: OpenTeamFetch;
  getAuthToken?: () => string | null | Promise<string | null>;
  onUnauthorized?: (authToken: string | null) => void;
}

export class OpenTeamClientError extends Error {
  constructor(
    message: string,
    readonly code = "request_failed",
    readonly status = 0
  ) {
    super(message);
    this.name = "OpenTeamClientError";
  }
}

export const normalizeBaseUrl = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("OpenTeam server URL is required");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid OpenTeam server URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("The OpenTeam server URL must use HTTP or HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Enter the server endpoint without a username or password.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Enter the server endpoint without a query or fragment.");
  }
  return trimmed.replace(/\/+$/, "");
};

/**
 * Adds the scheme people leave off when copying a server address. Setup prints HTTPS
 * addresses without a port, and plain-HTTP addresses (home network, VPN, or a public
 * IP) with one, so an explicit port other than 443 means HTTP. Without a port, local
 * names (IPs, localhost, .local, single words) mean HTTP and domain names mean HTTPS.
 */
export const withDefaultScheme = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  const authority = trimmed.split(/[/?#]/, 1)[0] ?? "";
  const bracket = authority.startsWith("[") ? authority.indexOf("]") : -1;
  const host = (
    bracket >= 0 ? authority.slice(0, bracket + 1) : (authority.split(":", 1)[0] ?? "")
  ).toLowerCase();
  const port = (bracket >= 0 ? authority.slice(bracket + 1) : authority.slice(host.length)).replace(
    /^:/,
    ""
  );
  const local =
    host.startsWith("[") ||
    host === "localhost" ||
    host.endsWith(".local") ||
    !host.includes(".") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  return `${local || (port && port !== "443") ? "http" : "https"}://${trimmed}`;
};

export const createJsonTransport = ({
  baseUrl,
  fetch: fetchOverride,
  getAuthToken,
  onUnauthorized,
}: OpenTeamTransportOptions) => {
  const origin = normalizeBaseUrl(baseUrl);
  const fetchImpl = fetchOverride ?? globalThis.fetch;
  if (!fetchImpl) throw new Error("This platform does not provide fetch");

  const cache = new ViewCache();
  let viewAuthToken: string | null = null;
  let viewGeneration = 0;
  const open = async (
    path: string,
    init?: RequestInit,
    projection?: () => string
  ): Promise<Response> => {
    let response: Response;
    let requestAuthToken: string | null = null;
    try {
      const headers = new Headers(init?.headers);
      const explicitAuthorization = headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      const token = explicitAuthorization ? null : await getAuthToken?.();
      requestAuthToken = explicitAuthorization?.trim() || token?.trim() || null;
      if (viewAuthToken !== requestAuthToken) {
        viewAuthToken = requestAuthToken;
        viewGeneration++;
        cache.clear();
      }
      if (projection) headers.set("accept", `application/json; openteam-view=${projection()}`);
      if (requestAuthToken && !explicitAuthorization) {
        headers.set("authorization", `Bearer ${requestAuthToken}`);
      }
      if (init?.body != null && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      response = await fetchImpl(`${origin}${path}`, { ...init, headers });
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      throw new OpenTeamClientError(
        error instanceof Error ? error.message : "OpenTeam server is unreachable",
        "offline"
      );
    }
    if (response.status === 401) onUnauthorized?.(requestAuthToken);
    return response;
  };

  const parse = async <T>(response: Response): Promise<T> => {
    const text = await response.text();
    let body: {
      error?: { code?: string; message?: string };
    } & T;
    try {
      body = (text ? JSON.parse(text) : {}) as typeof body;
    } catch {
      if (!response.ok) {
        throw new OpenTeamClientError(
          `Request failed (${response.status})`,
          undefined,
          response.status
        );
      }
      throw new OpenTeamClientError("OpenTeam returned an invalid response", "invalid_response");
    }
    if (!response.ok) {
      throw new OpenTeamClientError(
        body.error?.message ?? `Request failed (${response.status})`,
        body.error?.code,
        response.status
      );
    }
    return body;
  };

  const request = async <T>(path: string, init?: RequestInit): Promise<T> =>
    parse(await open(path, init));

  const project = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const key = path.split("?", 1)[0]!;
    let generation = viewGeneration;
    let base: CachedView | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await open(path, init, () => {
        generation = viewGeneration;
        base = attempt === 0 ? cache.get(key) : undefined;
        return base?.tag ?? "1";
      });
      const body = await parse<T>(response);
      if (generation !== viewGeneration) {
        throw new OpenTeamClientError("The account changed during this request.", "auth_changed");
      }
      if (!body || typeof body !== "object" || !("_openteamView" in body)) return body;
      const decoded = decodeView(body, base);
      if (!decoded) continue;
      cache.set(key, { tag: decoded.tag, json: JSON.stringify(decoded.value) });
      return decoded.value as T;
    }
    throw new OpenTeamClientError("OpenTeam returned an invalid response", "invalid_response");
  };

  return { baseUrl: origin, open, request, project };
};
