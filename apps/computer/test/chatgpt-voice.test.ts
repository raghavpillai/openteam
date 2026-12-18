import { expect, test } from "bun:test";
import {
  CHATGPT_VOICE_CALLS_URL,
  chatgptAccountId,
  parseChatgptVoiceCall,
  startChatgptVoiceCall,
} from "../src/chatgpt-voice";

const jwt = (claims: unknown) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
const offer = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n";

test("the account comes from the sign-in token's claim", () => {
  expect(chatgptAccountId(token)).toBe("acct-1");
  expect(chatgptAccountId(jwt({}))).toBeNull();
  expect(chatgptAccountId("not-a-jwt")).toBeNull();
});

test("only an offer and the instructions are forwarded", () => {
  expect(
    parseChatgptVoiceCall({
      sdp: offer,
      session: { instructions: "Be brief.", delegation: { type: "responses" }, model: "x", tools: [] },
    })
  ).toEqual({ sdp: offer, session: { instructions: "Be brief.", delegation: { type: "client" } } });
  expect(() => parseChatgptVoiceCall({ sdp: "hello", session: { instructions: "x" } })).toThrow("WebRTC offer");
  expect(() => parseChatgptVoiceCall({ sdp: offer })).toThrow("instructions");
});

test("starts the call the way Codex does and returns the answer", async () => {
  let sent: { url: string; headers: Headers; body: unknown } | null = null;
  const answer = await startChatgptVoiceCall(
    { sdp: offer, session: { instructions: "Be brief.", delegation: { type: "client" } } },
    token,
    (async (url: string, init: RequestInit) => {
      sent = { url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
      return new Response("v=0\r\nanswer", { status: 201 });
    }) as unknown as typeof fetch
  );
  expect(answer).toBe("v=0\r\nanswer");
  expect(sent!.url).toBe(CHATGPT_VOICE_CALLS_URL);
  expect(sent!.headers.get("authorization")).toBe(`Bearer ${token}`);
  expect(sent!.headers.get("chatgpt-account-id")).toBe("acct-1");
  expect(sent!.headers.get("openai-alpha")).toBe("quicksilver=v2");
  expect(sent!.body).toEqual({ sdp: offer, session: { instructions: "Be brief.", delegation: { type: "client" } } });
});

test("a refused sign-in asks to sign in again; other failures don't echo ChatGPT's body", async () => {
  const call = { sdp: offer, session: { instructions: "x", delegation: { type: "client" as const } } };
  const failing = (status: number) =>
    (async () => new Response(`secret detail ${token}`, { status })) as unknown as typeof fetch;
  await expect(startChatgptVoiceCall(call, token, failing(401))).rejects.toMatchObject({ status: 409 });
  await expect(startChatgptVoiceCall(call, token, failing(429))).rejects.toMatchObject({ status: 429 });
  const error = (await startChatgptVoiceCall(call, token, failing(500)).catch((e: unknown) => e)) as Error;
  expect(error.message).toBe("ChatGPT didn't start the voice call (500)");
  await expect(startChatgptVoiceCall(call, jwt({}), failing(200))).rejects.toMatchObject({ status: 409 });
});
