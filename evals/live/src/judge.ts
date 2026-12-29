/**
 * Rubric judge for qualities regexes can't see (grounding, register, whether a correction was honored in spirit).
 * Uses Claude through, in order: the Anthropic SDK when credentials resolve (ANTHROPIC_API_KEY or an `ant auth login`
 * profile); OpenRouter when OPENROUTER_API_KEY is set; the local `claude` CLI in print mode with a JSON schema.
 * EVAL_JUDGE=sdk|openrouter|cli pins one path. If none works, judge checks come back ungraded (pass: null) instead of
 * failing the run.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

const Verdict = z.object({
  pass: z.boolean(),
  reason: z
    .string()
    .describe("One or two sentences citing the transcript timestamps that decided it."),
});
type Verdict = z.infer<typeof Verdict>;

const SYSTEM = `You grade transcripts of live voice calls between a caller and a voice assistant that can delegate work to a text agent.
The transcript is time-ordered. "ASSISTANT" lines are what the caller actually heard; a line marked "cut off by caller" was interrupted, and only its text was heard.
"TOOL CALL", "RESULT PUSHED TO VOICE" and "CHAT POST" lines are ground truth about what really happened, whatever the assistant said.
Grade only the rubric you are given. Be strict: if the rubric's condition is not clearly met, fail it.`;

const MODEL = process.env.EVAL_JUDGE_MODEL ?? "claude-opus-5-5";
let client: Anthropic | null = null;
let sdkUnavailable = false;

function prompt(rubric: string, transcript: string) {
  return `<rubric>\n${rubric}\n</rubric>\n\n<transcript>\n${transcript}\n</transcript>`;
}

async function viaSdk(rubric: string, transcript: string): Promise<Verdict> {
  client ??= new Anthropic();
  // Server-side fallback: if the judge model declines, the API re-runs the request on a routed fallback model.
  const response = await client.beta.messages.parse({
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: "medium", format: betaZodOutputFormat(Verdict) },
    system: SYSTEM,
    messages: [{ role: "user", content: prompt(rubric, transcript) }],
  });
  if (response.stop_reason === "refusal") throw new Error("judge declined to grade");
  if (!response.parsed_output)
    throw new Error(`judge returned no verdict (stop_reason ${response.stop_reason})`);
  return response.parsed_output;
}

const SCHEMA = JSON.stringify({
  type: "object",
  properties: { pass: { type: "boolean" }, reason: { type: "string" } },
  required: ["pass", "reason"],
  additionalProperties: false,
});

async function viaCli(rubric: string, transcript: string): Promise<Verdict> {
  const bin = process.env.EVAL_CLAUDE_BIN ?? "claude";
  const proc = Bun.spawn(
    [
      bin,
      "-p",
      "--model",
      MODEL,
      "--output-format",
      "json",
      "--tools",
      "",
      "--no-session-persistence",
      "--append-system-prompt",
      SYSTEM,
      "--json-schema",
      SCHEMA,
    ],
    {
      stdin: new Blob([
        `${prompt(rubric, transcript)}\n\nReturn {"pass", "reason"}; reason is one or two sentences citing the timestamps that decided it.`,
      ]),
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const timer = setTimeout(() => proc.kill(), 180_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`claude CLI exited ${code}: ${(err || out).slice(0, 300)}`);
  const env = JSON.parse(out);
  if (env.is_error) throw new Error(`claude CLI error: ${String(env.result).slice(0, 300)}`);
  return Verdict.parse(env.structured_output ?? JSON.parse(env.result));
}

const OPENROUTER_MODEL = process.env.EVAL_JUDGE_OPENROUTER_MODEL ?? "anthropic/claude-opus-5.5";

async function viaOpenRouter(rubric: string, transcript: string): Promise<Verdict> {
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      max_tokens: 4000,
      reasoning: { effort: "medium" },
      response_format: {
        type: "json_schema",
        json_schema: { name: "verdict", strict: true, schema: JSON.parse(SCHEMA) },
      },
      messages: [
        { role: "system", content: SYSTEM },
        {
          role: "user",
          content: `${prompt(rubric, transcript)}\n\nReturn JSON {"pass", "reason"}.`,
        },
      ],
    }),
  });
  const body = (await response.json().catch(() => null)) as {
    error?: { message?: string };
    choices?: { message?: { content?: string }; finish_reason?: string }[];
  } | null;
  if (!response.ok || body?.error)
    throw new Error(`OpenRouter ${response.status}: ${body?.error?.message ?? "no body"}`);
  const text = body?.choices?.[0]?.message?.content ?? "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json)
    throw new Error(
      `judge returned no verdict (finish_reason ${body?.choices?.[0]?.finish_reason})`
    );
  return Verdict.parse(JSON.parse(json));
}

function isAuthError(e: unknown) {
  const m = String((e as Error)?.message ?? e);
  return /api.?key|auth|credential|401|403/i.test(m) || e instanceof Anthropic.AuthenticationError;
}

export async function judge(rubric: string, transcript: string): Promise<Verdict> {
  const pinned = process.env.EVAL_JUDGE;
  if (pinned === "openrouter") return viaOpenRouter(rubric, transcript);
  if (pinned === "cli") return viaCli(rubric, transcript);
  const hasAnthropic = Boolean(
    process.env.ANTHROPIC_API_KEY ||
      process.env.ANTHROPIC_AUTH_TOKEN ||
      process.env.ANTHROPIC_PROFILE
  );
  if (process.env.OPENROUTER_API_KEY && !hasAnthropic && pinned !== "sdk")
    return viaOpenRouter(rubric, transcript);
  if (!sdkUnavailable) {
    try {
      return await viaSdk(rubric, transcript);
    } catch (e) {
      if (!isAuthError(e)) throw e;
      sdkUnavailable = true;
    }
  }
  if (process.env.OPENROUTER_API_KEY) return viaOpenRouter(rubric, transcript);
  return viaCli(rubric, transcript);
}
