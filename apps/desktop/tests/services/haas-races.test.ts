import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { createTranscription } from "../../src/db/transcriptions";
import { TranscriptionService } from "../../src/services/transcription-service";
import { ModelService } from "../../src/services/model-service";
import { getSpeechModelSelectionKey } from "../../src/utils/model-selection";
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
vi.mock("../../src/db/models", () => ({ modelExists: async () => false }));
vi.mock("../../src/db/vocabulary", () => ({ getVocabulary: async () => [] }));
vi.mock("../../src/db/transcriptions", () => ({
  createTranscription: vi.fn(),
  getTranscriptionById: async () => ({
    audioFile: process.execPath,
    text: "旧",
  }),
  updateTranscription: vi.fn(),
}));
vi.mock("../../src/db/daily-stats", () => ({ incrementDailyStats: vi.fn() }));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function setup() {
  vi.stubGlobal("__BUNDLED_API_ENDPOINT", "http://localhost:3000");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as never);
  const model = { getSelectedModel: vi.fn(async () => "haas-ja-v1.5") };
  const vad = {
    reset: vi.fn(),
    processAudioFrame: vi.fn(async () => ({
      probability: 1,
      isSpeaking: true,
    })),
  };
  const svc = new TranscriptionService(
    model as never,
    vad as never,
    {
      getDefaultSpeechModel: () => model.getSelectedModel(),
      getGroqConfig: async () => ({ apiKey: "mock" }),
      getAquaConfig: async () => ({ apiKey: "mock" }),
      getHaasLocalConfig: async () => ({
        binaryPath: process.execPath,
        modelPath: process.execPath,
      }),
      getDictationSettings: async () => ({ selectedLanguage: "ja" }),
      getFormatterConfig: async () => null,
      getTranscriptionSettings: async () => ({}),
    } as never,
    { trackTranscriptionCompleted: vi.fn() } as never,
    null,
    null,
  );
  return { child, model, vad, svc };
}
it("previews the latest Haas snapshot without committing it to prompts or history", async () => {
  const { svc, child } = setup();
  const haas = svc["haasProvider"];
  const transcribe = vi.spyOn(haas, "transcribe");
  const flush = vi.spyOn(haas, "flush");
  svc["persistCompletedTranscriptionInBackground"] = vi.fn();
  const frame = { sessionId: "A", audioChunk: Float32Array.of(1) };
  expect(await svc.processStreamingChunk(frame)).toBe("");
  child.stdout.write("READY\n途中\n");
  expect(await svc.processStreamingChunk(frame)).toBe("途中");
  expect(await svc.processStreamingChunk(frame)).toBe("途中");
  child.stdout.write("途中の文\n修正した文\n");
  expect(await svc.processStreamingChunk(frame)).toBe("修正した文");
  const result = svc.finalizeSession({ sessionId: "A" });
  await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
  child.stdout.write("最後の途中文\n確定です。\n");
  child.emit("close", 0);
  expect(await result).toBe("確定です。");
  for (const context of [
    ...transcribe.mock.calls.map(([params]) => params.context),
    flush.mock.calls[0][0],
  ]) {
    expect(context?.previousChunk).toBeUndefined();
    expect(context?.aggregatedTranscription).toBeUndefined();
  }
  expect(svc["persistCompletedTranscriptionInBackground"]).toHaveBeenCalledWith(
    expect.objectContaining({ completeTranscription: "確定です。" }),
  );
});

it.each([
  ["  ", "再認識です。", 1],
  ["確定です。", "確定です。", 0],
] as const)(
  "retries the WAV only for an empty Haas result (%j)",
  async (text, expected, calls) => {
    const { svc } = setup();
    const haas = svc["haasProvider"];
    svc["persistCompletedTranscriptionInBackground"] = vi.fn();
    svc["readWavAsFloat32"] = vi.fn(async () => Float32Array.of(1));
    vi.spyOn(haas, "transcribe").mockResolvedValue({
      text: "",
      detectedLanguage: "ja",
    });
    vi.spyOn(haas, "flush").mockResolvedValue({ text, detectedLanguage: "ja" });
    const retry = vi.spyOn(haas, "transcribeFullAudio").mockResolvedValue({
      text: "再認識です。",
      detectedLanguage: "ja",
    });
    await svc.processStreamingChunk({
      sessionId: "A",
      audioChunk: Float32Array.of(1),
    });
    expect(
      await svc.finalizeSession({
        sessionId: "A",
        audioFilePath: "record.wav",
      }),
    ).toBe(expected);
    expect(retry).toHaveBeenCalledTimes(calls);
  },
);

it("rejects a failed Haas flush without returning or saving the preview", async () => {
  const { svc, child } = setup();
  const frame = { sessionId: "A", audioChunk: Float32Array.of(1) };
  await svc.processStreamingChunk(frame);
  child.stdout.write("READY\n途中\n");
  expect(await svc.processStreamingChunk(frame)).toBe("途中");
  child.emit("close", 1);
  await expect(svc.finalizeSession({ sessionId: "A" })).rejects.toThrow(
    "Unexpected exit",
  );
  expect(createTranscription).toHaveBeenCalledWith(
    expect.objectContaining({ text: "" }),
  );
});

it("discards a Haas preview cancelled during transcribe", async () => {
  const { svc } = setup();
  const haas = svc["haasProvider"];
  let cancel!: Promise<void>;
  vi.spyOn(haas, "transcribe").mockImplementationOnce(async () => {
    cancel = svc.cancelStreamingSession("A");
    return { text: "", previewText: "途中" };
  });
  const audioChunk = Float32Array.of(1);
  expect(await svc.processStreamingChunk({ sessionId: "A", audioChunk })).toBe(
    "",
  );
  await cancel;
  expect(await svc.processStreamingChunk({ sessionId: "B", audioChunk })).toBe(
    "",
  );
  await svc.cancelStreamingSession("B");
});

it("drops cancelled audio still awaiting VAD", async () => {
  const { svc, vad, child } = setup();
  let release!: () => void;
  vad.processAudioFrame.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ probability: 1, isSpeaking: true });
      }),
  );
  const pending = svc.processStreamingChunk({
    sessionId: "A",
    audioChunk: Float32Array.of(1),
  });
  await vi.waitFor(() => expect(release).toBeDefined());
  await svc.cancelStreamingSession("A");
  release();
  await pending;
  expect(spawn).not.toHaveBeenCalled();
  await svc.processStreamingChunk({
    sessionId: "B",
    audioChunk: Float32Array.of(2),
  });
  child.stdout.write("READY\n");
  expect(child.stdin.read().toString("hex")).toBe("0100000000000040");
  await svc.cancelStreamingSession("A");
  expect(child.kill).not.toHaveBeenCalled();
  await svc.cancelStreamingSession("B");
});
it("selecting Groq does not terminate a recording", async () => {
  const { svc, model, child } = setup();
  await svc.processStreamingChunk({
    sessionId: "A",
    audioChunk: Float32Array.of(1),
  });
  model.getSelectedModel.mockResolvedValue("groq-whisper-large-v3");
  await svc["selectProvider"]();
  const calls = child.kill.mock.calls.length;
  await svc.cancelStreamingSession("A");
  expect(calls).toBe(0);
});
it("retains Haas when no Whisper model exists", async () => {
  const settingsService = {
    getDefaultSpeechModel: async () =>
      getSpeechModelSelectionKey("haas-ja-v1.5"),
    setDefaultSpeechModel: vi.fn(),
    getDefaultLanguageModel: async () => undefined,
    getDefaultEmbeddingModel: async () => undefined,
  };
  await ModelService.prototype.validateAndClearInvalidDefaults.call({
    settingsService,
  } as never);
  expect(settingsService.setDefaultSpeechModel).not.toHaveBeenCalled();
});

it("does not reopen a cancelled or finalized session for a late chunk", async () => {
  const { svc } = setup();
  await svc.cancelStreamingSession("A");
  await svc.processStreamingChunk({
    sessionId: "A",
    audioChunk: Float32Array.of(1),
  });
  expect(spawn).not.toHaveBeenCalled();
  await svc.warmupActiveProvider("B");
  await svc.finalizeSession({ sessionId: "B" });
  await svc.processStreamingChunk({
    sessionId: "B",
    audioChunk: Float32Array.of(2),
  });
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("pins Haas before the first frame and persists its model after a switch", async () => {
  const { svc, model } = setup();
  const haas = svc["haasProvider"];
  vi.spyOn(haas, "warmup").mockResolvedValue();
  const local = vi
    .spyOn(haas, "transcribe")
    .mockResolvedValue({ text: "", detectedLanguage: "ja" });
  const flush = vi
    .spyOn(haas, "flush")
    .mockResolvedValue({ text: "録音", detectedLanguage: "ja" });
  const remote = vi
    .spyOn(svc["groqProvider"], "transcribe")
    .mockResolvedValue({ text: "" });
  svc["persistCompletedTranscriptionInBackground"] = vi.fn();
  const warmup = svc.warmupActiveProvider("A");
  model.getSelectedModel.mockResolvedValue("groq-whisper-large-v3");
  await warmup;
  await svc.processStreamingChunk({
    sessionId: "A",
    audioChunk: Float32Array.of(1),
  });
  expect(remote).not.toHaveBeenCalled();
  expect(local).toHaveBeenCalledOnce();
  await svc["selectProvider"]();
  await svc.finalizeSession({ sessionId: "A" });
  expect(flush).toHaveBeenCalledOnce();
  expect(svc["persistCompletedTranscriptionInBackground"]).toHaveBeenCalledWith(
    expect.objectContaining({ selectedSpeechModelId: "haas-ja-v1.5" }),
  );
});
it("transcribes a complete recording while a Haas WAV retry is pending", async () => {
  const { svc, vad } = setup();
  svc["readWavAsFloat32"] = vi.fn(async () => Float32Array.of(0));
  svc["persistCompletedTranscriptionInBackground"] = vi.fn();
  const haas = svc["haasProvider"];
  let release!: () => void;
  vi.spyOn(haas, "transcribeFullAudio").mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ text: "履歴", detectedLanguage: "ja" });
      }),
  );
  vi.spyOn(haas, "warmup").mockResolvedValue();
  const frames: number[] = [];
  vi.spyOn(haas, "transcribe").mockImplementation(async ({ audioData }) => {
    frames.push(...audioData);
    return { text: "", detectedLanguage: "ja" };
  });
  vi.spyOn(haas, "flush").mockResolvedValue({
    text: "録音",
    detectedLanguage: "ja",
  });
  const retry = svc.retryTranscription(1);
  await vi.waitFor(() => expect(release).toBeDefined());
  try {
    await svc.warmupActiveProvider("B");
    const recording = (async () => {
      for (const n of [1, 2, 3])
        await svc.processStreamingChunk({
          sessionId: "B",
          audioChunk: Float32Array.of(n),
        });
      return svc.finalizeSession({ sessionId: "B" });
    })();
    await vi.waitFor(() => expect(frames).toEqual([1, 2, 3]), { timeout: 500 });
    expect(await recording).toContain("録音");
    expect(vad.reset).not.toHaveBeenCalled();
    expect(vad.processAudioFrame).toHaveBeenCalledTimes(3);
  } finally {
    release();
    await retry;
  }
});

it.each([
  ["groq-whisper-large-v3", "whisper-large-v3"],
  ["aqua-avalon-v1.5", "avalon-v1.5"],
])(
  "pins %s for requests and flush after switching to Haas",
  async (id, expected) => {
    const { svc, model } = setup();
    const requests: FormDataEntryValue[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      requests.push((init.body as FormData).get("model")!);
      return Response.json({ text: "こんにちは" });
    });
    svc["persistCompletedTranscriptionInBackground"] = vi.fn();
    model.getSelectedModel.mockResolvedValue(id);
    await svc.warmupActiveProvider("A");
    model.getSelectedModel.mockResolvedValue("haas-ja-v1.5");
    for (let i = 0; i < 510; i++) {
      await svc.processStreamingChunk({
        sessionId: "A",
        audioChunk: new Float32Array(512).fill(0.1),
      });
    }
    const beforeFlush = requests.length;
    await svc.finalizeSession({ sessionId: "A" });
    expect(beforeFlush).toBeGreaterThan(0);
    expect(requests).toEqual(Array(beforeFlush + 1).fill(expected));
  },
);

it("keeps Whisper initialization pinned through flush", async () => {
  const { svc, model } = setup();
  const whisper = svc["whisperProvider"];
  const initialize = vi.spyOn(whisper, "initializeWhisper").mockResolvedValue();
  vi.spyOn(
    whisper as unknown as { doTranscription(): Promise<{ text: string }> },
    "doTranscription",
  ).mockResolvedValue({ text: "こんにちは" });
  svc["persistCompletedTranscriptionInBackground"] = vi.fn();
  model.getSelectedModel.mockResolvedValue("whisper-small");
  await svc.warmupActiveProvider("A");
  model.getSelectedModel.mockResolvedValue("haas-ja-v1.5");
  await svc.processStreamingChunk({
    sessionId: "A",
    audioChunk: Float32Array.of(1),
  });
  await svc.finalizeSession({ sessionId: "A" });
  expect(initialize.mock.calls).toEqual(Array(3).fill(["whisper-small"]));
});
