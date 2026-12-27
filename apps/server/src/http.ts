import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { ApiError } from "@openteam/contracts";
import { Cause, Option, Runtime, Schema } from "effect";

export const corsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "authorization,content-type,idempotency-key,last-event-id,x-file-name,x-openteam-voice-note",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-expose-headers":
    "content-length,etag,server-timing,set-auth-token,x-openteam-view",
  "cache-control": "no-store",
};

export const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(value, { status, headers: { ...corsHeaders, ...headers } });

const gzipAsync = promisify(gzip);

function acceptsGzip(header: string | null): boolean {
  let gzipQuality: number | undefined;
  let wildcardQuality = 0;
  for (const entry of header?.split(",") ?? []) {
    const [coding, ...parameters] = entry.trim().toLowerCase().split(";");
    const weight = parameters.find((parameter) => /^\s*q\s*=/.test(parameter));
    const quality = weight === undefined ? 1 : Number(weight.split("=")[1]);
    const validQuality = quality > 0 && quality <= 1 ? quality : 0;
    if (coding?.trim() === "gzip") gzipQuality = validQuality;
    if (coding?.trim() === "*") wildcardQuality = validQuality;
  }
  return (gzipQuality ?? wildcardQuality) > 0;
}

/** Only used by bounded chat reads. Streaming and authentication use their own responses. */
export async function chatJson(request: Request, value: unknown, headers?: Record<string, string>) {
  const responseHeaders = {
    ...corsHeaders,
    vary: "Accept-Encoding",
    ...headers,
    "content-type": "application/json",
  };
  if (!acceptsGzip(request.headers.get("accept-encoding")))
    return Response.json(value, { headers: responseHeaders });

  const body = Buffer.from(JSON.stringify(value));
  if (body.length >= 1024) {
    const compressed = await gzipAsync(body, { level: 3 });
    if (compressed.length < body.length) {
      return new Response(new Uint8Array(compressed), {
        headers: { ...responseHeaders, "content-encoding": "gzip" },
      });
    }
  }
  return new Response(body, { headers: responseHeaders });
}

export const withCors = (response: Response): Response => {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders)) {
    if (name === "access-control-expose-headers" && headers.has(name)) {
      const exposed = new Set(
        `${headers.get(name)},${value}`
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      );
      headers.set(name, [...exposed].join(","));
    } else {
      headers.set(name, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

export const errorResponse = (error: unknown): Response => {
  // Effect.runPromise wraps expected failures in FiberFailure. Preserve typed
  // service errors across nested service calls; defects remain internal errors.
  for (let depth = 0; depth < 8 && Runtime.isFiberFailure(error); depth++) {
    const failure = Cause.failureOption(error[Runtime.FiberFailureCauseId]);
    if (Option.isNone(failure)) break;
    error = failure.value;
  }
  if (error instanceof ApiError) {
    return json(
      { error: { code: error.code, message: error.message, details: error.details } },
      error.status
    );
  }
  const message = error instanceof Error ? error.message : "Unexpected server error";
  console.error(error);
  return json({ error: { code: "internal_error", message } }, 500);
};

export const parseBody = async <A, I>(request: Request, schema: Schema.Schema<A, I>) => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
  }
  try {
    return Schema.decodeUnknownSync(schema)(body);
  } catch (error) {
    throw new ApiError(400, "invalid_request", "Request body failed validation", String(error));
  }
};
