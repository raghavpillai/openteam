import { describe, expect, test } from "bun:test";
import { appendVoiceTranscript } from "@openteam/contracts/transcription";
import { isVoiceNoteTranscriptOf } from "@openteam/product-core/durable-delivery";
import { messageDisplayProjection } from "@openteam/product-core/messages";
import { voiceNoteFileName } from "../src/renderer/lib/voice-insertion";

describe("desktop voice notes", () => {
  test("names the recording so the server files it as audio", () => {
    expect(voiceNoteFileName("audio/webm;codecs=opus")).toBe("voice-note.weba");
    expect(voiceNoteFileName("audio/webm")).toBe("voice-note.weba");
    expect(voiceNoteFileName("audio/mp4")).toBe("voice-note.m4a");
    expect(voiceNoteFileName("audio/ogg;codecs=opus")).toBe("voice-note.ogg");
    expect(voiceNoteFileName("")).toBe("voice-note.weba");
  });

  test("recognizes the server's message for any typed text", () => {
    for (const typed of ["", "  ", "Note:", "Note:  ", "  indented", "line one\nline two\n"]) {
      expect(isVoiceNoteTranscriptOf(typed, appendVoiceTranscript(typed, " pick up milk "))).toBe(true);
    }
    expect(isVoiceNoteTranscriptOf("Note:", "Note:pick up milk")).toBe(false);
  });

  test("a pending voice note renders as a pill until the transcript arrives", () => {
    const base = {
      id: "m", sequence: "1", channelId: "c", sender: "user" as const, senderBotId: null,
      sourceRunId: null, content: "", createdAt: new Date(0).toISOString(),
    };
    expect(messageDisplayProjection({ ...base, metadata: { clientVoiceNote: { durationMs: 4_200 } } }).voiceNote)
      .toEqual({ durationMs: 4_200 });
    expect(messageDisplayProjection({ ...base, metadata: { clientVoiceNote: { durationMs: "x" } } }).voiceNote).toBeNull();
    expect(messageDisplayProjection({ ...base, content: "hi", metadata: {} }).voiceNote).toBeNull();
  });
});
