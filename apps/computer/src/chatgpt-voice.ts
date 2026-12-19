/**
 * Live calls on ChatGPT's voice: starts a full-duplex voice session with the user's ChatGPT sign-in (the openai-codex
 * provider), the way Codex starts its realtime voice. The browser's WebRTC offer goes in, ChatGPT's answer comes out;
 * the sign-in token never leaves the computer.
 */

export const CHATGPT_VOICE_CALLS_URL =
  "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const MAX_SDP_LENGTH = 20_000;

export class ChatgptVoiceError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** The ChatGPT account a sign-in token belongs to (its JWT claim), or null. */
export function chatgptAccountId(token: string): string | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const id = claims?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

export type ChatgptVoiceCallInput = { sdp: string; session: { instructions: string; delegation: { type: "client" } } };

export function parseChatgptVoiceCall(input: unknown): ChatgptVoiceCallInput {
  const value = (input ?? {}) as { sdp?: unknown; session?: { instructions?: unknown; delegation?: unknown } };
  if (typeof value.sdp !== "string" || !value.sdp.startsWith("v=") || value.sdp.length > MAX_SDP_LENGTH)
    throw new ChatgptVoiceError(400, "A WebRTC offer is required");
  const instructions = value.session?.instructions;
  if (typeof instructions !== "string" || instructions.length > 200_000)
    throw new ChatgptVoiceError(400, "Session instructions are required");
  // Only what the voice needs is forwarded, whatever the caller sent.
  return { sdp: value.sdp, session: { instructions, delegation: { type: "client" } } };
}

/** Starts the call and returns ChatGPT's SDP answer. `token` is a current ChatGPT sign-in access token. */
export async function startChatgptVoiceCall(
  input: ChatgptVoiceCallInput,
  token: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const accountId = chatgptAccountId(token);
  if (!accountId) throw new ChatgptVoiceError(409, "The ChatGPT sign-in has no account; sign in again");
  const response = await fetchImpl(CHATGPT_VOICE_CALLS_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "chatgpt-account-id": accountId,
      // The protocol version this client speaks (v1 is retired).
      "openai-alpha": "quicksilver=v2",
      originator: "pi",
      "content-type": "application/json",
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.text();
  if (response.ok && body.startsWith("v=")) return body;
  // ChatGPT's error bodies can echo request details; report the status only.
  if (response.status === 401 || response.status === 403)
    throw new ChatgptVoiceError(409, "ChatGPT didn't accept the sign-in for voice; sign in again");
  if (response.status === 429) throw new ChatgptVoiceError(429, "ChatGPT's voice limit was reached; try again later");
  throw new ChatgptVoiceError(502, `ChatGPT didn't start the voice call (${response.status})`);
}
