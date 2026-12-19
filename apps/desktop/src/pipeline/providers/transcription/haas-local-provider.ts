import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type {
  FullAudioTranscribeParams,
  TranscribeParams,
  TranscriptionProvider,
} from "../../core/pipeline-types";
import { AppError, ErrorCodes } from "../../../types/error";
import {
  validateHaasConfig,
  type HaasConfig,
} from "../../../services/haas-config";

function failure(message: string) {
  return new AppError(
    "Haas: " + message,
    ErrorCodes.LOCAL_TRANSCRIPTION_FAILED,
  );
}

function start(config: HaasConfig, wav?: string) {
  const { binaryPath, modelPath, mode } = validateHaasConfig(config);
  const child = spawn(binaryPath, [
    "-m",
    modelPath,
    "--mode",
    mode,
    "--backend",
    "metal",
    ...(wav ? ["-f", wav] : ["--stream-stdin"]),
  ]);
  let ready = !!wav,
    finishing = !!wav,
    closed = false;
  let frames = 0,
    lines = 0,
    samples = 0,
    last = "",
    stderr = "";
  const queue: Buffer[] = [];
  let resolve!: (value: string | AppError) => void;
  const result = new Promise<string | AppError>((done) => {
    resolve = done;
  });
  let error: AppError | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  function fail(reason: string) {
    if (error || closed) return;
    error = failure(reason + " " + stderr.trim());
    clearTimeout(timer);
    resolve(error);
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (!closed) child.kill("SIGKILL");
    }, 500);
  }
  if (!wav) timer = setTimeout(() => fail("READY timeout"), 10000);
  child.stderr.setEncoding("utf8").on("data", (data) => {
    stderr = (stderr + data).slice(-512);
  });
  child.on("error", (err) => fail(err.message));
  child.stdin.on("error", (err) => fail(err.message));
  function write(frame: Buffer) {
    if (ready) child.stdin.write(frame);
    else queue.push(frame);
  }
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (error) return;
    if (!ready) {
      if (line !== "READY") return;
      ready = true;
      clearTimeout(timer);
      for (const frame of queue) child.stdin.write(frame);
      queue.length = 0;
      if (finishing) deadline();
      return;
    }
    lines++;
    last = line;
  });
  child.on("close", (code, signal) => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(killTimer);
    if (code !== 0 || !ready || !finishing || lines < frames + 1) {
      error ??= failure(
        `Unexpected exit or missing final result (${signal ?? code}) ${stderr.trim()}`,
      );
    }
    resolve(error ?? last);
  });
  function deadline() {
    timer = setTimeout(
      () => fail("final result timeout"),
      30000 + samples / 16,
    );
  }
  return {
    cancel: () => fail("cancelled"),
    push(audio: Float32Array) {
      if (error) throw error;
      if (finishing) throw failure("already flushing");
      samples += audio.length;
      for (let i = 0; i < audio.length; i += 960000) {
        const chunk = audio.subarray(i, i + 960000);
        const frame = Buffer.allocUnsafe(4 + chunk.byteLength);
        frame.writeUInt32LE(chunk.length);
        for (let j = 0; j < chunk.length; j++)
          frame.writeFloatLE(chunk[j], 4 + j * 4);
        frames++;
        write(frame);
      }
    },
    async finish(length = 0) {
      if (error) throw error;
      finishing = true;
      if (!wav) write(Buffer.alloc(4));
      else samples = length;
      if (ready) deadline();
      const value = await result;
      if (value instanceof AppError) throw value;
      return { text: value, detectedLanguage: "ja" };
    },
  };
}

export class HaasLocalProvider implements TranscriptionProvider {
  readonly name = "haas-local";
  private active?: Promise<ReturnType<typeof start>>;
  constructor(private readonly config: () => Promise<HaasConfig>) {}
  private open(wav?: string) {
    if (!this.active) {
      const job = this.config().then((config) => {
        if (job !== this.active) throw failure("cancelled");
        return start(config, wav);
      });
      this.active = job;
    }
    return this.active;
  }
  async warmup() {
    await this.open();
  }
  async transcribe({ audioData }: TranscribeParams) {
    (await this.open()).push(audioData);
    return { text: "", detectedLanguage: "ja" };
  }
  async flush() {
    const job = this.open();
    try {
      return await (await job).finish();
    } finally {
      if (this.active === job) this.active = undefined;
    }
  }
  async transcribeFullAudio({
    audioFilePath,
    audioData,
    signal,
  }: FullAudioTranscribeParams) {
    if (!audioFilePath || signal?.aborted)
      throw failure("WAV unavailable or cancelled");
    this.reset();
    const job = this.open(audioFilePath);
    const abort = () => {
      if (this.active === job) this.reset();
    };
    signal?.addEventListener("abort", abort);
    try {
      return await (await job).finish(audioData.length);
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.active === job) this.active = undefined;
    }
  }
  reset() {
    const job = this.active;
    this.active = undefined;
    void job?.then(
      (process) => process.cancel(),
      () => undefined,
    );
  }
  async dispose() {
    this.reset();
  }
}
