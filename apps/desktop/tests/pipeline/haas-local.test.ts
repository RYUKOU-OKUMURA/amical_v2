import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { HaasLocalProvider } from "../../src/pipeline/providers/transcription/haas-local-provider";
import { AppError } from "../../src/types/error";
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
function fake() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as never);
  const provider = new HaasLocalProvider(async () => ({
    binaryPath: process.execPath,
    modelPath: process.execPath,
  }));
  return { child, provider };
}
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
it("buffers LE frames until READY and returns only the final line", async () => {
  const { child, provider } = fake();
  await provider.warmup();
  expect(vi.mocked(spawn).mock.calls[0][1]?.slice(6)).toEqual([
    "--live-stdin",
    "--method",
    "draft",
    "--pause",
    "2.0",
    "--max-phrase",
    "30",
  ]);
  await provider.transcribe({ audioData: Float32Array.of(1), context: {} });
  expect(child.stdin.read()).toBeNull();
  child.stdout.write("READY\n確定\t下書き\n");
  const preview = await provider.transcribe({
    audioData: Float32Array.of(-0.5),
    context: {},
  });
  expect(preview.previewText).toBe("確定下書き");
  const result = provider.flush();
  await Promise.resolve();
  const chunks: Buffer[] = [];
  for (
    let chunk = child.stdin.read();
    chunk !== null;
    chunk = child.stdin.read()
  )
    chunks.push(chunk);
  expect(Buffer.concat(chunks).toString("hex")).toBe(
    "010000000000803f01000000000000bf00000000",
  );
  child.stdout.write("確定\t更新\n最終文\n");
  child.emit("close", 0);
  expect(await result).toEqual({ text: "最終文", detectedLanguage: "ja" });
  expect(spawn).toHaveBeenCalledTimes(1);
});
it.each(["reset", "dispose"] as const)(
  "terminates even before READY on %s",
  async (method) => {
    vi.useFakeTimers();
    const { child, provider } = fake();
    await provider.warmup();
    await provider[method]();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    vi.advanceTimersByTime(500);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  },
);
it("times out before READY", async () => {
  vi.useFakeTimers();
  const { provider } = fake();
  await provider.warmup();
  vi.advanceTimersByTime(10000);
  await expect(provider.flush()).rejects.toThrow("READY timeout");
});
it.each([0, 1])("rejects partial output on exit %i", async (code) => {
  const { child, provider } = fake();
  await provider.transcribe({ audioData: Float32Array.of(1), context: {} });
  child.stdout.write("READY\npartial\n");
  child.stderr.write("diagnostic");
  const result = provider.flush();
  await Promise.resolve();
  child.emit("close", code);
  await expect(result).rejects.toThrow("diagnostic");
});
it("rejects missing executable without spawning", async () => {
  const provider = new HaasLocalProvider(async () => ({
    binaryPath: process.execPath + "/missing",
  }));
  await expect(provider.warmup()).rejects.toBeInstanceOf(AppError);
  expect(spawn).not.toHaveBeenCalled();
});

it("times out when flush receives only partial output", async () => {
  vi.useFakeTimers();
  const { provider, child } = fake();
  await provider.transcribe({ audioData: Float32Array.of(1), context: {} });
  child.stdout.write("READY\npartial\n");
  const result = provider.flush();
  await Promise.resolve();
  vi.advanceTimersByTime(31000);
  await expect(result).rejects.toThrow("final result timeout");
});

it.each([
  [1, "final\n"],
  [0, "final\nextra\n"],
] as const)("rejects invalid completion %i %s", async (code, output) => {
  const { provider, child } = fake();
  await provider.transcribe({ audioData: Float32Array.of(1), context: {} });
  child.stdout.write("READY\npartial\n");
  const result = provider.flush();
  await Promise.resolve();
  child.stdout.write(output);
  child.emit("close", code);
  await expect(result).rejects.toBeInstanceOf(AppError);
});
it("keeps retry and recording independent", async () => {
  const { provider, child } = fake();
  await provider.transcribe({
    audioData: Float32Array.of(1),
    context: { sessionId: "A" },
  });
  const retry = fake().child;
  const result = provider.transcribeFullAudio({
    audioFilePath: "record.wav",
    audioData: Float32Array.of(1),
    context: {},
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(child.kill).not.toHaveBeenCalled();
  provider.reset();
  await Promise.resolve();
  expect(retry.kill).not.toHaveBeenCalled();
  retry.stdout.write("retry\n");
  retry.emit("close", 0);
  expect((await result).text).toBe("retry");
});
