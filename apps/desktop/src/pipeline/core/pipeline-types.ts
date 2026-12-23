/**
 * Core pipeline types - Simple interfaces without over-engineering
 */

// Re-export context types from dedicated file
import type { FormattingStyle, PipelineContext } from "./context";
import { GetAccessibilityContextResult } from "@amical/types";
export { PipelineContext, SharedPipelineData } from "./context";

export type DictationProfile = "low-latency" | "long-form";
export type PromptMode = "default" | "none";
export type SpeechExtractionMode = "vad-trim" | "raw";

// Context for transcription operations (shared between transcribe and flush)
export interface TranscribeContext {
  sessionId?: string;
  speechModelId?: string | null;
  vocabulary?: string[];
  accessibilityContext?: GetAccessibilityContextResult | null;
  previousChunk?: string;
  aggregatedTranscription?: string;
  language?: string;
  formattingEnabled?: boolean;
  dictationProfile?: DictationProfile;
  promptMode?: PromptMode;
  speechExtractionMode?: SpeechExtractionMode;
}

// Transcription input parameters
export interface TranscribeParams {
  audioData: Float32Array;
  speechProbability?: number; // Speech probability from frontend VAD (0-1)
  context: TranscribeContext;
}

export interface FullAudioTranscribeParams {
  audioFilePath?: string;
  audioData: Float32Array;
  speechProbabilities?: number[];
  signal?: AbortSignal;
  context: TranscribeContext;
}

export interface TranscriptionOutput {
  text: string;
  /** Replace the live preview only. Never append this snapshot to text. */
  previewText?: string;
  detectedLanguage?: string;
}

// Formatting input parameters
export interface FormatParams {
  text: string;
  signal?: AbortSignal;
  context: {
    style?: FormattingStyle | string;
    vocabulary?: string[];
    accessibilityContext?: GetAccessibilityContextResult | null;
    previousChunk?: string;
    aggregatedTranscription?: string;
  };
}

// Transcription provider interface
export interface TranscriptionProvider {
  readonly name: string;
  transcribe(params: TranscribeParams): Promise<TranscriptionOutput>;
  flush(context: TranscribeContext): Promise<TranscriptionOutput>;
  transcribeFullAudio?(
    params: FullAudioTranscribeParams,
  ): Promise<TranscriptionOutput>;
  reset(): void; // Clear internal buffers without transcribing
  /**
   * Prepare the provider for upcoming work. Called at app boot and on each
   * recording start. Must be idempotent and cheap when already warm.
   *
   * Local providers: load model weights into memory if not already loaded.
   * Cloud providers: refresh auth tokens if expiring (do NOT open transport
   * connections — those should stay lazy on first chunk so cancelled-before-
   * first-chunk sessions don't waste a connection).
   */
  warmup?(): Promise<void>;
}

// Formatting provider interface
export interface FormattingProvider {
  readonly name: string;
  format(params: FormatParams): Promise<string>;
}

// Pipeline execution result
export interface PipelineResult {
  transcription: string;
  sessionId: string;
  metadata: {
    duration?: number;
    provider: string;
    formatted: boolean;
  };
}

// Streaming context for pipeline processing
export interface StreamingPipelineContext extends PipelineContext {
  sessionId: string;
  isPartial: boolean;
  isFinal: boolean;
  accumulatedTranscription?: string[]; // Store all partial results
}

// Session data for streaming transcription
export interface StreamingSession {
  context: StreamingPipelineContext;
  transcriptionResults: string[]; // Accumulate all transcription chunks
  detectedLanguage?: string;
  firstChunkReceivedAt?: number; // When first audio chunk arrived at transcription service
  recordingStartedAt?: number; // When user pressed record button (from RecordingManager)
  recordingStoppedAt?: number; // When user released record button (from RecordingManager)
  finalizationStartedAt?: number; // When finalizeSession() was called
  dictationProfile?: DictationProfile;
  /** Per-frame Silero VAD probabilities accumulated during streaming, reused
   * by the full-audio final pass to avoid recomputing VAD under a deadline. */
  speechProbabilities?: number[];
}

// Simple pipeline configuration
export interface PipelineConfig {
  transcriptionProvider: TranscriptionProvider;
  formattingProvider?: FormattingProvider;
  saveToDatabase: boolean;
}
