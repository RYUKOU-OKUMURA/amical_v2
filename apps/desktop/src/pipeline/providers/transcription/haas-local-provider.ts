import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type {
  FullAudioTranscribeParams,
  TranscribeContext,
  TranscribeParams,
  TranscriptionOutput,
  TranscriptionProvider,
} from "../../core/pipeline-types";
import { AppError, ErrorCodes } from "../../../types/error";
import {
  validateHaasConfig,
  type HaasConfig,
} from "../../../services/haas-config";

function failure(message: string) {
  return new AppError("Haas: " + message, ErrorCodes.HAAS_TRANSCRIPTION_FAILED);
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
    ...(wav
      ? ["-f", wav]
      : [
          "--live-stdin",
          "--method",
          "draft",
          "--pause",
          "2.0",
          "--max-phrase",
          "30",
        ]),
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
    last = wav ? line : line.replace("\t", "");
  });
  child.on("close", (code, signal) => {
    closed = true;
    clearTimeout(timer);
    clearTimeout(killTimer);
    if (
      code !== 0 ||
      !ready ||
      !finishing ||
      (wav ? lines < 1 : lines !== frames + 1)
    ) {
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
      return last;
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

type Job = ReturnType<typeof start>;

export class HaasLocalProvider implements TranscriptionProvider {
  readonly name = "haas-local";
  private streams = new Map<string, Promise<Job>>();
  private retries = new Set<Job>();
  private stopped = false;
  constructor(private readonly config: () => Promise<HaasConfig>) {}

  private open(id = "") {
    const active = this.streams.get(id);
    if (active) return active;
    const pending = this.config().then((config) => {
      if (this.stopped || this.streams.get(id) !== pending)
        throw failure("cancelled");
      const job = start(config);
      this.running.set(id, job);
      return job;
    });
    this.streams.set(id, pending);
    return pending;
  }
  // Synchronous cancellation is needed during Electron shutdown.
  private running = new Map<string, Job>();
  async warmup(sessionId?: string) {
    await this.open(sessionId);
  }
  async transcribe({
    audioData,
    context,
  }: TranscribeParams): Promise<TranscriptionOutput> {
    const previewText = (await this.open(context.sessionId)).push(audioData);
    return { text: "", previewText, detectedLanguage: "ja" };
  }
  async flush({ sessionId: id = "" }: TranscribeContext = {}) {
    const pending = this.streams.get(id);
    if (!pending) throw failure("missing recording");
    try {
      return await (await pending).finish();
    } finally {
      if (this.streams.get(id) === pending) {
        this.streams.delete(id);
        this.running.delete(id);
      }
    }
  }
  async transcribeFullAudio({
    audioFilePath,
    audioData,
    signal,
  }: FullAudioTranscribeParams) {
    const config = await this.config();
    if (this.stopped || !audioFilePath || signal?.aborted)
      throw failure("WAV unavailable or cancelled");
    const job = start(config, audioFilePath);
    this.retries.add(job);
    signal?.addEventListener("abort", job.cancel);
    try {
      return await job.finish(audioData.length);
    } finally {
      signal?.removeEventListener("abort", job.cancel);
      this.retries.delete(job);
    }
  }
  reset(id?: string) {
    if (id === undefined) {
      for (const key of this.streams.keys()) this.reset(key);
      return;
    }
    this.streams.delete(id);
    this.running.get(id)?.cancel();
    this.running.delete(id);
  }
  dispose() {
    this.stopped = true;
    this.reset();
    for (const job of this.retries) job.cancel();
  }
}
