vi.mock("../../src/services/auth-service", () => ({
  AuthService: { getInstance: () => ({}) },
}));
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HaasLocalProvider } from "../../src/pipeline/providers/transcription/haas-local-provider";
import { TranscriptionService } from "../../src/services/transcription-service";
import { SettingsService } from "../../src/services/settings-service";
vi.mock("../../src/db/transcriptions", () => ({
  createTranscription: vi.fn(),
}));
vi.mock("../../src/db/daily-stats", () => ({ incrementDailyStats: vi.fn() }));
vi.mock("../../src/db/vocabulary", () => ({ getVocabulary: async () => [] }));
const {
  HAAS_GGUF_BIN: binaryPath,
  HAAS_GGUF_MODEL: modelPath,
  HAAS_EVAL_DATA: data,
} = process.env;
let selected = "haas-ja-v1.5";
function service() {
  vi.stubGlobal("__BUNDLED_API_ENDPOINT", "http://localhost:3000");
  const settings = new SettingsService();
  settings.getHaasLocalConfig = async () => ({ binaryPath, modelPath });
  return new TranscriptionService(
    { getSelectedModel: async () => selected } as never,
    null as never,
    settings,
    {
      trackTranscriptionCompleted: vi.fn(),
      captureException: vi.fn(),
    } as never,
    null,
    null,
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function cer(actual: string, expected: string) {
  const normalize = (s: string) =>
    s.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
  const a = normalize(actual),
    b = normalize(expected);
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++)
      next.push(
        Math.min(row[j] + Number(a[i] !== b[j]), next[j] + 1, row[j + 1] + 1),
      );
    row = next;
  }
  return row[b.length] / b.length;
}
it.skipIf(!binaryPath || !modelPath || !data)(
  "recognizes Japanese locally across reset, switch and restart",
  async () => {
    const refs = JSON.parse(
      readFileSync(join(data!, "../results/ref.json"), "utf8"),
    );
    let svc = service();
    const shortRates: number[] = [];
    for (const name of ["S00", "S01", "S02", "L0"]) {
      if (name === "S01") {
        selected = "groq-whisper-large-v3";
        expect((await svc["selectProvider"]()).name).toBe("groq");
        selected = "haas-ja-v1.5";
      }
      if (name === "S02") {
        await svc.dispose();
        svc = service();
      }
      const provider = await svc["selectProvider"]();
      expect(provider.name).toBe("haas-local");
      const audioFilePath = join(data!, name + ".wav");
      const bytes = readFileSync(audioFilePath);
      const pcm = Float32Array.from(
        new Int16Array(
          bytes.buffer,
          bytes.byteOffset + 44,
          (bytes.length - 44) / 2,
        ),
        (v) => v / 32768,
      );
      await svc.warmupActiveProvider();
      const context = { language: "en" };
      for (let i = 0; i < pcm.length; i += 512)
        await provider.transcribe({
          audioData: pcm.subarray(i, i + 512),
          context,
        });
      const start = performance.now();
      const result = await provider.flush(context);
      const elapsed = performance.now() - start;
      const reference = refs["data/" + name + ".wav"][0];
      const rate = cer(result.text, reference);
      console.info(name, elapsed.toFixed(1), "ms", rate);
      expect(result.text).toBeTruthy();
      expect(rate).toBeLessThan(0.15);
      if (name !== "L0") shortRates.push(rate);
      if (name === "S00") {
        const retry = await provider.transcribeFullAudio!({
          audioFilePath,
          audioData: pcm,
          context,
        });
        expect(cer(retry.text, reference)).toBeLessThan(0.1);
        await provider.transcribe({ audioData: pcm, context });
        provider.reset();
      }
    }
    await svc.dispose();
    const mean =
      shortRates.reduce((sum, rate) => sum + rate, 0) / shortRates.length;
    expect(mean).toBeLessThan(0.1);
  },
  120000,
);

it("keeps unconfigured Haas unavailable and skips Groq final pass", async () => {
  const svc = service();
  const settings = svc["settingsService"];
  settings.getHaasLocalConfig = async () => ({});
  settings.getDictationSettings = async () => ({
    autoDetectEnabled: false,
    selectedLanguage: "en",
  });
  settings.getFormatterConfig = async () => null;
  settings.getTranscriptionSettings = async () => ({});
  expect(await svc.isModelAvailable()).toBe(false);
  const provider = await svc["selectProvider"]();
  expect(provider).toBeInstanceOf(HaasLocalProvider);
  vi.spyOn(provider, "transcribe").mockResolvedValue({
    text: "",
    detectedLanguage: "ja",
  });
  vi.spyOn(provider, "flush").mockResolvedValue({
    text: "日本語です。",
    detectedLanguage: "ja",
  });
  svc["runGroqFinalPass"] = vi.fn();
  await svc.processStreamingChunk({
    sessionId: "test",
    audioChunk: new Float32Array(512),
  });
  selected = "groq-whisper-large-v3";
  try {
    await svc.finalizeSession({ sessionId: "test" });
    expect(provider.flush).toHaveBeenCalledWith(
      expect.objectContaining({ language: "ja" }),
    );
  } finally {
    selected = "haas-ja-v1.5";
  }
  expect(svc["runGroqFinalPass"]).not.toHaveBeenCalled();
});
