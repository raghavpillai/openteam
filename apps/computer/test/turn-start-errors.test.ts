import { expect, test } from "bun:test";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { assertGraphicalModel, requireInferenceModel } from "../src/inference-models";
import { TurnConflictError, TurnRefusedError, turnStartStatus } from "../src/turn-start-errors";

test("only a named refusal is final; the computer's own trouble can be offered again", () => {
  expect(turnStartStatus(new TurnRefusedError("no model"))).toBe(400);
  expect(turnStartStatus(new TurnConflictError("still ending"))).toBe(409);
  expect(turnStartStatus(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }))).toBe(500);
  expect(turnStartStatus(new SyntaxError("Unexpected end of JSON input"))).toBe(500);
  expect(turnStartStatus("lost")).toBe(500);
});

test("a model that cannot run the turn is a refusal", () => {
  const none = { getModel: () => undefined } as unknown as ModelRuntime;
  expect(() => requireInferenceModel(none, { providerId: "fixture", modelId: "missing" })).toThrow(TurnRefusedError);
  expect(() => requireInferenceModel(none, { providerId: "openai-codex", modelId: "gpt-5.4" })).toThrow(TurnRefusedError);
  const textOnly = { provider: "fixture", id: "text-only", input: ["text"] } as Parameters<typeof assertGraphicalModel>[0];
  expect(() => assertGraphicalModel(textOnly, "computerUse")).toThrow(TurnRefusedError);
  expect(() => assertGraphicalModel(textOnly, null)).not.toThrow();
});
