import {
  PipelineContext,
  StreamingPipelineContext,
  StreamingSession,
  TranscriptionProvider,
  FormattingProvider,
  DictationProfile,
} from "../pipeline/core/pipeline-types";
import { createDefaultContext } from "../pipeline/core/context";
import { WhisperProvider } from "../pipeline/providers/transcription/whisper-provider";
import { AmicalCloudProvider } from "../pipeline/providers/transcription/amical-cloud-provider";
import { GroqProvider } from "../pipeline/providers/transcription/groq-provider";
import { HaasLocalProvider } from "../pipeline/providers/transcription/haas-local-provider";
import { AquaProvider } from "../pipeline/providers/transcription/aqua-provider";
import { createRemoteFormattingProvider } from "../pipeline/providers/formatting/remote-formatting-provider-registry";
import type { RemoteFormattingProviderType } from "../pipeline/providers/formatting/remote-formatting-provider-registry";
import { ModelService } from "../services/model-service";
import { SettingsService } from "../services/settings-service";
import { TelemetryService } from "../services/telemetry-service";
import type { NativeBridge } from "./platform/native-bridge-service";
import type { OnboardingService } from "./onboarding-service";
import {
  createTranscription,
  getTranscriptionById,
  updateTranscription,
} from "../db/transcriptions";
import { incrementDailyStats } from "../db/daily-stats";
import { getVocabulary } from "../db/vocabulary";
import { logger } from "../main/logger";
import { v4 as uuid } from "uuid";
import { VADService } from "./vad-service";
import { Mutex } from "async-mutex";
import { dialog } from "electron";
import { AVAILABLE_MODELS } from "../constants/models";
import { AppError, ErrorCodes } from "../types/error";
import { applyTextReplacements } from "../utils/text-replacement";
import * as fs from "node:fs";
import { PROVIDER_TYPES } from "../constants/provider-types";
import {
  findModelBySelectionValue,
  getModelSelectionKey,
  getSpeechModelSelectionKey,
  isAmicalCloudSelectionValue,
} from "../utils/model-selection";
import { countWords } from "../utils/dictation-stats";
import {
  applyTranscriptionCleanupIfEnabled,
  applyLongFormTranscriptionCleanup,
  applyLongFormPromptCleanup,
  shouldPreservePunctuatedTranscript,
} from "../pipeline/utils/transcription-cleanup";
import {
  DeadlineTimeoutError,
  FORMATTER_TIMEOUT_MS,
  GROQ_LONG_FORM_FINAL_PASS_MIN_DURATION_MS,
  GROQ_LONG_FORM_FINAL_PASS_MIN_RAW_LENGTH,
  GROQ_LONG_FORM_FINAL_PASS_TIMEOUT_MS,
  GROQ_LOW_LATENCY_FINAL_PASS_MIN_RAW_LENGTH,
  GROQ_LOW_LATENCY_FINAL_PASS_TIMEOUT_MS,
  RETRY_FULL_AUDIO_TIMEOUT_MS,
  runWithDeadline,
  shouldRunGroqLowLatencyFinalPass as shouldRunGroqLowLatencyFinalPassByPolicy,
  shouldRunGroqLongFormFinalPass as shouldRunGroqLongFormFinalPassByPolicy,
} from "../pipeline/utils/latency-limits";

interface CompletedTranscriptionPersistenceJob {
  sessionId: string;
  completeTranscription: string;
  requestedLanguage: string;
  detectedLanguage?: string;
  audioFilePath?: string;
  usedCloudProvider: boolean;
  selectedSpeechModelId?: string | null;
  formattingModel?: string;
  formattingUsed: boolean;
  formattingDuration?: number;
  transcriptionWordCount: number;
  recordingStartedAt?: number;
  recordingStoppedAt?: number;
  finalTextReadyAt: number;
  audioDurationSeconds?: number;
  source?: string;
  vocabularySize: number;
  formattingStyle?: string;
}

const AUDIO_FRAME_SIZE = 512;

interface SpeechSelection {
  selectedSpeechModelId: string | null;
  provider: TranscriptionProvider;
}
const AUDIO_SAMPLE_RATE = 16000;
const MIN_ACCEPTABLE_FINAL_PASS_LENGTH_RATIO = 0.45;
const MIN_ACCEPTABLE_LOW_LATENCY_FINAL_PASS_LENGTH_RATIO = 0.55;
const MIN_FINAL_PASS_SHORT_CLEANUP_RAW_LENGTH = 40;
const MIN_FINAL_PASS_INFORMATION_LENGTH = 8;

/**
 * Service for audio transcription and optional formatting
 */
export class TranscriptionService {
  private whisperProvider: WhisperProvider;
  private cloudProvider: AmicalCloudProvider;
  private groqProvider: GroqProvider;
  private haasProvider: HaasLocalProvider;
  // Invalidate work already awaiting VAD or settings when a recording ends.
  private recordingId?: string | null;
  private endedSessions = new Set<string>();
  private endRecording(id: string) {
    this.endedSessions.add(id);
    if (this.recordingId === id) {
      this.recordingId = null;
      this.recordingSelection = undefined;
    }
  }

  private aquaProvider: AquaProvider;
  private streamingSessions = new Map<
    string,
    StreamingSession & SpeechSelection
  >();
  private vadService: VADService | null;
  private settingsService: SettingsService;
  private vadMutex: Mutex;
  private transcriptionMutex: Mutex;
  private modelLoadMutex: Mutex;
  private telemetryService: TelemetryService;
  private modelService: ModelService;
  private modelWasPreloaded: boolean = false;
  private loggedVadFallback = false;
  private recordingSelection?: Promise<SpeechSelection>;

  constructor(
    modelService: ModelService,
    vadService: VADService,
    settingsService: SettingsService,
    telemetryService: TelemetryService,
    private nativeBridge: NativeBridge | null,
    private onboardingService: OnboardingService | null,
  ) {
    this.whisperProvider = new WhisperProvider(modelService);
    this.cloudProvider = new AmicalCloudProvider();
    this.groqProvider = new GroqProvider(settingsService);
    this.haasProvider = new HaasLocalProvider(() =>
      settingsService.getHaasLocalConfig(),
    );
    this.aquaProvider = new AquaProvider(settingsService);
    this.vadService = vadService;
    this.settingsService = settingsService;
    this.vadMutex = new Mutex();
    this.transcriptionMutex = new Mutex();
    this.modelLoadMutex = new Mutex();
    this.telemetryService = telemetryService;
    this.modelService = modelService;
  }

  /**
   * Warm the active provider in advance of a session so first-chunk latency
   * doesn't include model load (whisper) or token refresh (cloud).
   * Idempotent and cheap when already warm. Safe to fire-and-forget.
   */
  async warmupActiveProvider(sessionId?: string): Promise<void> {
    this.endedSessions.clear();
    if (this.recordingId !== sessionId || !this.recordingSelection) {
      this.recordingId = sessionId;
      // Publish the promise before yielding so early audio shares the same selection.
      this.recordingSelection = this.captureSpeechSelection();
    }
    const { provider, selectedSpeechModelId } = await this.recordingSelection;
    if (this.recordingId !== sessionId) return;
    if (provider === this.haasProvider)
      await this.haasProvider.warmup(sessionId);
    else if (provider === this.whisperProvider)
      await this.whisperProvider.initializeWhisper(selectedSpeechModelId);
    else await provider.warmup?.();
  }

  /**
   * Select the appropriate transcription provider based on the selected model
   */
  private async captureSpeechSelection(): Promise<SpeechSelection> {
    const selectedSpeechModelId = await this.modelService.getSelectedModel();
    return {
      selectedSpeechModelId,
      provider: await this.selectProvider(selectedSpeechModelId),
    };
  }

  private async selectProvider(
    selection?: string | null,
  ): Promise<TranscriptionProvider> {
    const selectedModelId =
      selection === undefined
        ? await this.modelService.getSelectedModel()
        : selection;

    if (selectedModelId === "haas-ja-v1.5") {
      return this.haasProvider;
    }
    if (!selectedModelId) {
      // Default to whisper if no model selected
      return this.whisperProvider;
    }

    // Find the model in AVAILABLE_MODELS
    const model = AVAILABLE_MODELS.find((m) => m.id === selectedModelId);

    // Use cloud provider for Amical Cloud models
    if (model?.provider === "Amical Cloud") {
      return this.cloudProvider;
    }

    if (model?.provider === "Groq") {
      return this.groqProvider;
    }

    if (model?.provider === "Aqua") {
      return this.aquaProvider;
    }

    // Default to whisper for all other models
    return this.whisperProvider;
  }

  async initialize(): Promise<void> {
    // Check if the selected model is a cloud model
    const selectedModelId = await this.modelService.getSelectedModel();
    const model = selectedModelId
      ? AVAILABLE_MODELS.find((m) => m.id === selectedModelId)
      : null;
    if (model?.provider === "Haas Local") return;
    const isRemoteSpeechModel =
      model?.provider === "Amical Cloud" ||
      model?.provider === "Groq" ||
      model?.provider === "Aqua";

    // Only preload for local models
    if (!isRemoteSpeechModel) {
      // Check if we should preload Whisper model
      const transcriptionSettings =
        await this.settingsService.getTranscriptionSettings();
      const shouldPreload =
        transcriptionSettings?.preloadWhisperModel !== false; // Default to true

      if (shouldPreload) {
        // Check if models are available for preloading
        const hasModels = await this.isModelAvailable();
        if (hasModels) {
          logger.transcription.info("Preloading Whisper model...");
          await this.preloadWhisperModel();
          this.modelWasPreloaded = true;
          logger.transcription.info("Whisper model preloaded successfully");
        } else {
          logger.transcription.info(
            "Whisper model preloading skipped - no models available",
          );
          setTimeout(async () => {
            const onboardingCheck =
              await this.onboardingService?.checkNeedsOnboarding();
            if (!onboardingCheck?.needed) {
              dialog.showMessageBox({
                type: "warning",
                title: "No Transcription Models",
                message: "No transcription models are available.",
                detail:
                  "To use voice transcription, please download a model from Speech Models or use a cloud model.",
                buttons: ["OK"],
              });
            }
          }, 2000); // Delay to ensure windows are ready
        }
      } else {
        logger.transcription.info("Whisper model preloading disabled");
      }
    } else if (model?.provider === "Amical Cloud") {
      // Cloud model selected: warm auth so the first dictation's first chunk
      // doesn't block on a token-refresh roundtrip.
      try {
        await this.cloudProvider.warmup?.();
        logger.transcription.info("Cloud auth warmed up");
      } catch (error) {
        logger.transcription.warn("Cloud auth warmup failed (non-fatal)", {
          error,
        });
      }
    } else {
      logger.transcription.info("API speech model selected; skipping preload", {
        provider: model?.provider,
      });
    }

    logger.transcription.info("Transcription service initialized");
  }

  /**
   * Preload Whisper model into memory
   */
  async preloadWhisperModel(): Promise<void> {
    try {
      // This will trigger the model initialization in WhisperProvider
      await this.whisperProvider.preloadModel();
      logger.transcription.info("Whisper model preloaded successfully");
    } catch (error) {
      logger.transcription.error("Failed to preload Whisper model:", error);
      throw error;
    }
  }

  /**
   * Check if transcription models are available (real-time check)
   */
  public async isModelAvailable(): Promise<boolean> {
    try {
      // Check if selected model is a cloud model (doesn't need download)
      const selectedModelId = await this.modelService.getSelectedModel();
      if (selectedModelId) {
        const model = AVAILABLE_MODELS.find((m) => m.id === selectedModelId);
        if (model?.provider === "Haas Local")
          return await this.settingsService.isHaasAvailable();
        if (model?.provider === "Amical Cloud") {
          return true;
        }
        if (model?.provider === "Groq") {
          const groqConfig = await this.settingsService.getGroqConfig();
          return Boolean(groqConfig?.apiKey);
        }
        if (model?.provider === "Aqua") {
          const aquaConfig = await this.settingsService.getAquaConfig();
          return Boolean(aquaConfig?.apiKey);
        }
      }

      // For local models, check if any are downloaded
      const modelService = this.whisperProvider["modelService"];
      const availableModels = await modelService.getValidDownloadedModels();
      return Object.keys(availableModels).length > 0;
    } catch (error) {
      logger.transcription.error("Failed to check model availability:", error);
      return false;
    }
  }

  /**
   * Handle model change - load new model if preloading is enabled
   * Uses mutex to serialize concurrent model loads
   */
  async handleModelChange(): Promise<void> {
    this.modelLoadMutex.runExclusive(async () => {
      try {
        this.modelWasPreloaded = false;
        if (this.recordingSelection || this.streamingSessions.size) return;

        // Check if preloading is enabled and models are available
        if (this.settingsService) {
          const transcriptionSettings =
            await this.settingsService.getTranscriptionSettings();
          const shouldPreload =
            transcriptionSettings?.preloadWhisperModel !== false;

          if (shouldPreload) {
            const selectedModelId = await this.modelService.getSelectedModel();
            const selectedModel = selectedModelId
              ? AVAILABLE_MODELS.find((model) => model.id === selectedModelId)
              : null;
            if (
              selectedModel?.provider === "Amical Cloud" ||
              selectedModel?.provider === "Groq" ||
              selectedModel?.provider === "Haas Local" ||
              selectedModel?.provider === "Aqua"
            ) {
              logger.transcription.info(
                "Skipping preload for non-Whisper model",
                { provider: selectedModel.provider },
              );
              return;
            }

            const hasModels = await this.isModelAvailable();
            if (hasModels) {
              logger.transcription.info(
                "Loading Whisper model after model change...",
              );
              await this.whisperProvider.preloadModel();
              this.modelWasPreloaded = true;
              logger.transcription.info("Whisper model loaded successfully");
            } else {
              logger.transcription.info("No models available to preload");
            }
          }
        }
      } catch (error) {
        logger.transcription.error("Failed to handle model change:", error);
        // Don't throw - model will be loaded on first use
      }
    });
  }

  /**
   * Process a single audio chunk in streaming mode
   * For finalization, use finalizeSession() instead
   */
  async processStreamingChunk(options: {
    sessionId: string;
    audioChunk: Float32Array;
    recordingStartedAt?: number;
    dictationProfile?: DictationProfile;
  }): Promise<string> {
    const {
      sessionId,
      audioChunk,
      recordingStartedAt,
      dictationProfile = "low-latency",
    } = options;

    const ended = () =>
      this.endedSessions.has(sessionId) ||
      (this.recordingId !== undefined && this.recordingId !== sessionId);
    if (ended()) return "";
    // Run VAD on the audio chunk
    let speechProbability = this.vadService ? 0 : 1;
    let isSpeaking = !this.vadService && audioChunk.length > 0;

    if (audioChunk.length > 0 && !this.vadService && !this.loggedVadFallback) {
      logger.transcription.warn(
        "VAD unavailable; defaulting speechProbability to 1.0 for streaming chunks",
      );
      this.loggedVadFallback = true;
    }

    if (audioChunk.length > 0 && this.vadService) {
      // Acquire VAD mutex
      await this.vadMutex.acquire();
      try {
        // Pass Float32Array directly to VAD
        const vadResult = await this.vadService.processAudioFrame(audioChunk);

        speechProbability = vadResult.probability;
        isSpeaking = vadResult.isSpeaking;
      } finally {
        // Release VAD mutex - always release even on error
        this.vadMutex.release();
      }

      logger.transcription.debug("VAD result", {
        probability: speechProbability.toFixed(3),
        isSpeaking,
      });
    }

    // Acquire transcription mutex
    await this.transcriptionMutex.acquire();

    // Auto-create session if it doesn't exist
    let session = this.streamingSessions.get(sessionId);

    try {
      if (ended()) return "";
      if (!session) {
        const selection = await (this.recordingSelection ??
          this.captureSpeechSelection());
        const context = await this.buildContext();
        const streamingContext: StreamingPipelineContext = {
          ...context,
          sessionId,
          isPartial: true,
          isFinal: false,
          accumulatedTranscription: [],
        };
        const formatterConfig = await this.settingsService.getFormatterConfig();
        streamingContext.metadata.set(
          "cloudFormattingEnabled",
          !!(
            formatterConfig?.enabled &&
            isAmicalCloudSelectionValue(formatterConfig.modelId)
          ),
        );

        // Get accessibility context from NativeBridge
        streamingContext.sharedData.accessibilityContext =
          this.nativeBridge?.getAccessibilityContext() ?? null;

        session = {
          ...selection,
          context: streamingContext,
          transcriptionResults: [],
          firstChunkReceivedAt: performance.now(),
          recordingStartedAt: recordingStartedAt,
          dictationProfile,
        };

        if (ended()) return "";
        this.streamingSessions.set(sessionId, session);

        logger.transcription.info("Started streaming session", {
          sessionId,
          dictationProfile,
        });
      }

      const activeProfile = this.updateSessionDictationProfile(
        session,
        dictationProfile,
      );

      // Accumulate per-frame VAD probabilities so the final pass can reuse
      // them instead of recomputing VAD over the whole recording.
      if (audioChunk.length > 0) {
        (session.speechProbabilities ??= []).push(speechProbability);
      }

      // Direct frame to Whisper - it will handle aggregation and VAD internally
      const previousChunk = this.preparePromptContext(
        session.transcriptionResults.length > 0
          ? session.transcriptionResults[
              session.transcriptionResults.length - 1
            ]
          : undefined,
        activeProfile,
      );
      const aggregatedTranscription = this.preparePromptContext(
        session.transcriptionResults.join(""),
        activeProfile,
      );

      // Select the appropriate provider
      const { provider } = session;
      if (ended()) return "";
      if (provider === this.haasProvider)
        session.context.sharedData.userPreferences.language = "ja";

      // Transcribe chunk (flush is done separately in finalizeSession)
      const chunkResult = await provider.transcribe({
        audioData: audioChunk,
        speechProbability: speechProbability,
        context: {
          sessionId,
          speechModelId: session.selectedSpeechModelId,
          vocabulary: session.context.sharedData.vocabulary,
          accessibilityContext: session.context.sharedData.accessibilityContext,
          previousChunk,
          aggregatedTranscription,
          language: this.resolveSessionLanguage(session),
          formattingEnabled:
            session.context.metadata.get("cloudFormattingEnabled") === true,
          dictationProfile: activeProfile,
        },
      });
      session.detectedLanguage = this.mergeDetectedLanguage(
        session.detectedLanguage,
        chunkResult.detectedLanguage,
      );

      // Accumulate the result only if Whisper returned something
      // (it returns empty string while buffering)
      this.accumulateTranscriptionResult(
        session.transcriptionResults,
        chunkResult.text,
        provider.name === "amical-cloud",
      );
      if (chunkResult.text.trim()) {
        logger.transcription.info("Whisper returned transcription", {
          sessionId,
          transcriptionLength: chunkResult.text.length,
          totalResults: session.transcriptionResults.length,
        });
      }

      logger.transcription.debug("Processed frame", {
        sessionId,
        frameSize: audioChunk.length,
        hadTranscription: chunkResult.text.length > 0,
      });
      if (chunkResult.previewText !== undefined) {
        return ended() ? "" : chunkResult.previewText;
      }
    } finally {
      // Release transcription mutex - always release even on error
      this.transcriptionMutex.release();
    }

    const raw = session?.transcriptionResults.join("") ?? "";
    if (!session) {
      return raw;
    }

    const transcriptionSettings =
      await this.settingsService.getTranscriptionSettings();
    return applyTranscriptionCleanupIfEnabled(raw, {
      enablePunctuation: transcriptionSettings?.enablePunctuation !== false,
      skipLightweightCleanup:
        session.context.metadata.get("cloudFormattingEnabled") === true,
      language:
        session.detectedLanguage ??
        session.context.sharedData.userPreferences?.language,
      dictationProfile: session.dictationProfile ?? "low-latency",
    });
  }

  /**
   * Cancel a streaming session without processing
   * Used when recording is cancelled (e.g., quick tap, accidental activation)
   */
  async cancelStreamingSession(sessionId: string): Promise<void> {
    this.endRecording(sessionId);
    this.haasProvider.reset(sessionId);
    if (this.streamingSessions.has(sessionId)) {
      // Acquire mutex to prevent race with processStreamingChunk
      await this.transcriptionMutex.acquire();
      try {
        // Clear provider buffers to prevent audio bleed into next session
        const provider = this.streamingSessions.get(sessionId)?.provider;
        if (provider !== this.haasProvider) provider?.reset();

        this.streamingSessions.delete(sessionId);
        logger.transcription.info("Streaming session cancelled", { sessionId });
      } finally {
        this.transcriptionMutex.release();
      }
    }
  }

  /**
   * Finalize a streaming session - flush provider, format, save to DB
   * Call this instead of processStreamingChunk with isFinal=true
   */
  async finalizeSession(options: {
    sessionId: string;
    audioFilePath?: string;
    recordingStartedAt?: number;
    recordingStoppedAt?: number;
    dictationProfile?: DictationProfile;
  }): Promise<string> {
    const {
      sessionId,
      audioFilePath,
      recordingStartedAt,
      recordingStoppedAt,
      dictationProfile = "low-latency",
    } = options;

    this.endRecording(sessionId);
    const session = this.streamingSessions.get(sessionId);
    if (!session) {
      this.haasProvider.reset(sessionId);
      logger.transcription.warn("No session found to finalize", { sessionId });
      return "";
    }

    try {
      // Update session timestamps
      session.finalizationStartedAt = performance.now();
      session.recordingStoppedAt = recordingStoppedAt;
      if (recordingStartedAt && !session.recordingStartedAt) {
        session.recordingStartedAt = recordingStartedAt;
      }
      const activeProfile = this.updateSessionDictationProfile(
        session,
        dictationProfile,
      );

      const formatterConfig = await this.settingsService.getFormatterConfig();
      const shouldUseCloudFormatting =
        formatterConfig?.enabled &&
        isAmicalCloudSelectionValue(formatterConfig.modelId);
      let usedCloudProvider = false;
      let providerForFinalPass: TranscriptionProvider | null = null;

      // Flush provider to get any remaining buffered audio
      await this.transcriptionMutex.acquire();
      try {
        const previousChunk = this.preparePromptContext(
          session.transcriptionResults.length > 0
            ? session.transcriptionResults[
                session.transcriptionResults.length - 1
              ]
            : undefined,
          activeProfile,
        );
        const aggregatedTranscription = this.preparePromptContext(
          session.transcriptionResults.join(""),
          activeProfile,
        );

        const { provider } = session;
        if (provider !== this.haasProvider) this.haasProvider.reset(sessionId);
        providerForFinalPass = provider;
        usedCloudProvider = provider.name === "amical-cloud";
        try {
          const finalResult = await provider.flush({
            sessionId,
            speechModelId: session.selectedSpeechModelId,
            vocabulary: session.context.sharedData.vocabulary,
            accessibilityContext:
              session.context.sharedData.accessibilityContext,
            previousChunk,
            aggregatedTranscription,
            language: this.resolveSessionLanguage(session),
            formattingEnabled: shouldUseCloudFormatting && usedCloudProvider,
            dictationProfile: activeProfile,
          });
          session.detectedLanguage = this.mergeDetectedLanguage(
            session.detectedLanguage,
            finalResult.detectedLanguage,
          );

          this.accumulateTranscriptionResult(
            session.transcriptionResults,
            finalResult.text,
            usedCloudProvider,
          );
          if (finalResult.text.trim()) {
            logger.transcription.info("Whisper returned final transcription", {
              sessionId,
              transcriptionLength: finalResult.text.length,
              totalResults: session.transcriptionResults.length,
            });
          }
        } catch (error) {
          const errorCode =
            error instanceof AppError ? error.errorCode : ErrorCodes.UNKNOWN;
          const statusCode =
            error instanceof AppError ? error.statusCode : undefined;
          const errorName = error instanceof Error ? error.name : typeof error;
          const errorMessage =
            error instanceof Error ? error.message : String(error);

          logger.transcription.error(
            "Provider flush failed during finalization",
            {
              sessionId,
              provider: provider.name,
              errorCode,
              statusCode,
              errorName,
              error: errorMessage,
            },
          );

          if (
            provider === this.haasProvider ||
            session.transcriptionResults.length === 0
          ) {
            throw error;
          }

          logger.transcription.warn(
            "flush failed, pasting partial transcript",
            {
              sessionId,
              provider: provider.name,
              chunkCount: session.transcriptionResults.length,
              errorCode,
              statusCode,
            },
          );
        }
      } finally {
        this.transcriptionMutex.release();
      }

      let transcript = session.transcriptionResults.join("");
      if (
        session.provider === this.haasProvider &&
        !transcript.trim() &&
        audioFilePath
      ) {
        // Haas live segmentation can discard quiet speech as background noise.
        try {
          const audioData = await this.readWavAsFloat32(audioFilePath);
          const retry = await this.haasProvider.transcribeFullAudio({
            audioFilePath,
            audioData,
            context: { sessionId, language: "ja" },
          });
          if (retry.text.trim()) {
            transcript = retry.text;
          } else {
            logger.transcription.info("Haas WAV retry returned no speech", {
              sessionId,
            });
          }
        } catch (error) {
          logger.transcription.warn("Haas WAV retry failed", {
            sessionId,
            error,
          });
        }
      }

      let rawTranscription = this.cleanupForDictationProfile(
        transcript,
        activeProfile,
      );
      const groqFinalPassText =
        providerForFinalPass?.name !== "groq"
          ? null
          : await this.runGroqFinalPass({
              provider: providerForFinalPass,
              session,
              audioFilePath,
              rawTranscription,
            });
      if (groqFinalPassText) {
        rawTranscription = this.cleanupForDictationProfile(
          groqFinalPassText,
          activeProfile,
        );
      }

      // Apply simple pre-formatting for local models (handles Whisper leading space artifact)
      if (!usedCloudProvider) {
        const preSelectionText =
          session.context.sharedData.accessibilityContext?.context
            ?.textSelection?.preSelectionText;
        rawTranscription = this.preFormatLocalTranscription(
          rawTranscription,
          preSelectionText,
        );
      }

      logger.transcription.info("Finalizing streaming session", {
        sessionId,
        rawTranscriptionLength: rawTranscription.length,
        chunkCount: session.transcriptionResults.length,
      });

      const requestedLanguage =
        session.context.sharedData.userPreferences?.language || "auto";
      const detectedLanguage = this.sanitizeDetectedLanguage(
        session.detectedLanguage,
      );

      const formatResult = await this.applyFormattingAndReplacements({
        text: rawTranscription,
        usedCloudProvider,
        vocabulary: session.context.sharedData.vocabulary,
        accessibilityContext: session.context.sharedData.accessibilityContext,
        replacements: session.context.sharedData.replacements,
        requestedLanguage,
        formattingStyle:
          session.context.sharedData.userPreferences?.formattingStyle,
        dictationProfile: activeProfile,
      });
      const completeTranscription = formatResult.text;
      const transcriptionWordCount = countWords(
        formatResult.textBeforeReplacements,
        detectedLanguage ?? requestedLanguage,
      );
      const formattingUsed = formatResult.formattingUsed;
      const formattingModel = formatResult.formattingModel;
      const formattingDuration = formatResult.formattingDuration;

      const finalTextReadyAt = performance.now();
      this.persistCompletedTranscriptionInBackground({
        sessionId,
        completeTranscription,
        requestedLanguage,
        detectedLanguage,
        audioFilePath,
        usedCloudProvider,
        selectedSpeechModelId: session.selectedSpeechModelId,
        formattingModel,
        formattingUsed,
        formattingDuration,
        transcriptionWordCount,
        recordingStartedAt: session.recordingStartedAt,
        recordingStoppedAt: session.recordingStoppedAt,
        finalTextReadyAt,
        audioDurationSeconds:
          session.context.sharedData.audioMetadata?.duration,
        source: session.context.sharedData.audioMetadata?.source,
        vocabularySize: session.context.sharedData.vocabulary?.length || 0,
        formattingStyle:
          session.context.sharedData.userPreferences?.formattingStyle,
      });
      this.streamingSessions.delete(sessionId);

      logger.transcription.info("Streaming session finalized for paste", {
        sessionId,
        textLength: completeTranscription.length,
      });
      return completeTranscription;
    } catch (error) {
      this.haasProvider.reset(sessionId);
      // Save failed transcription record
      const errorCode =
        error instanceof AppError ? error.errorCode : ErrorCodes.UNKNOWN;
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      await createTranscription({
        text: "",
        audioFile: audioFilePath || undefined,
        language:
          session.context.sharedData.userPreferences?.language || "auto",
        detectedLanguage: this.sanitizeDetectedLanguage(
          session.detectedLanguage,
        ),
        meta: {
          sessionId,
          status: "failed",
          failureReason: errorCode,
          errorMessage,
        },
      });
      logger.transcription.info("Saved failed transcription record", {
        sessionId,
        errorCode,
        audioFilePath,
      });

      try {
        // Failed rows still appear in History, so they intentionally contribute
        // to totalTranscriptions even though they add zero dictated words.
        await incrementDailyStats(0);
      } catch (statsError) {
        logger.transcription.error(
          "Failed to increment failed dictation stats",
          {
            sessionId,
            error: statsError,
          },
        );
      }

      // Clean up session
      this.streamingSessions.delete(sessionId);

      // Re-throw for RecordingManager to handle notifications
      throw error;
    }
  }

  private shouldRunGroqLongFormFinalPass(options: {
    provider: TranscriptionProvider | null;
    audioFilePath?: string;
    session: StreamingSession;
    rawTranscription: string;
  }): boolean {
    const { provider, audioFilePath, session, rawTranscription } = options;

    if (session.dictationProfile !== "long-form") {
      return false;
    }

    const recordingDurationMs =
      typeof session.recordingStartedAt === "number" &&
      typeof session.recordingStoppedAt === "number"
        ? session.recordingStoppedAt - session.recordingStartedAt
        : undefined;

    return shouldRunGroqLongFormFinalPassByPolicy({
      providerName: provider?.name,
      hasTranscribeFullAudio:
        typeof provider?.transcribeFullAudio === "function",
      hasAudioFile: Boolean(audioFilePath),
      rawTranscriptionLength: rawTranscription.trim().length,
      recordingDurationMs,
    });
  }

  private shouldRunGroqLowLatencyFinalPass(options: {
    provider: TranscriptionProvider | null;
    audioFilePath?: string;
    session: StreamingSession;
    rawTranscription: string;
  }): boolean {
    const { provider, audioFilePath, session, rawTranscription } = options;

    if (session.dictationProfile === "long-form") {
      return false;
    }

    const recordingDurationMs =
      typeof session.recordingStartedAt === "number" &&
      typeof session.recordingStoppedAt === "number"
        ? session.recordingStoppedAt - session.recordingStartedAt
        : undefined;

    return shouldRunGroqLowLatencyFinalPassByPolicy({
      providerName: provider?.name,
      hasTranscribeFullAudio:
        typeof provider?.transcribeFullAudio === "function",
      hasAudioFile: Boolean(audioFilePath),
      rawTranscriptionLength: rawTranscription.trim().length,
      recordingDurationMs,
    });
  }

  private async runGroqLongFormFinalPass(options: {
    provider: TranscriptionProvider | null;
    session: StreamingSession & SpeechSelection;
    audioFilePath?: string;
    rawTranscription: string;
  }): Promise<string | null> {
    return this.runGroqFinalPass(options);
  }

  private async runGroqFinalPass(options: {
    provider: TranscriptionProvider | null;
    session: StreamingSession & SpeechSelection;
    audioFilePath?: string;
    rawTranscription: string;
  }): Promise<string | null> {
    const { provider, session, audioFilePath, rawTranscription } = options;
    const dictationProfile = session.dictationProfile ?? "low-latency";
    const shouldRunFinalPass =
      dictationProfile === "long-form"
        ? this.shouldRunGroqLongFormFinalPass({
            provider,
            audioFilePath,
            session,
            rawTranscription,
          })
        : this.shouldRunGroqLowLatencyFinalPass({
            provider,
            audioFilePath,
            session,
            rawTranscription,
          });

    if (
      !shouldRunFinalPass ||
      !provider?.transcribeFullAudio ||
      !audioFilePath
    ) {
      return null;
    }

    try {
      const audioData = await this.readWavAsFloat32(audioFilePath);
      const audioDurationMs = (audioData.length / AUDIO_SAMPLE_RATE) * 1000;
      if (
        dictationProfile === "long-form" &&
        rawTranscription.trim().length <
          GROQ_LONG_FORM_FINAL_PASS_MIN_RAW_LENGTH &&
        audioDurationMs < GROQ_LONG_FORM_FINAL_PASS_MIN_DURATION_MS
      ) {
        return null;
      }

      // Reuse the VAD probabilities accumulated during streaming. Only
      // recompute (outside the deadline) when they are missing, so the
      // deadline budgets the Groq roundtrip alone.
      const speechProbabilities =
        session.speechProbabilities && session.speechProbabilities.length > 0
          ? session.speechProbabilities
          : await this.computeVadProbabilitiesForAudio(audioData);

      const result = await runWithDeadline({
        label:
          dictationProfile === "long-form"
            ? "Groq long-form final pass"
            : "Groq low-latency final pass",
        timeoutMs:
          dictationProfile === "long-form"
            ? GROQ_LONG_FORM_FINAL_PASS_TIMEOUT_MS
            : GROQ_LOW_LATENCY_FINAL_PASS_TIMEOUT_MS,
        operation: (signal) =>
          provider.transcribeFullAudio!({
            audioData,
            speechProbabilities,
            signal,
            context: {
              sessionId: session.context.sessionId,
              speechModelId: session.selectedSpeechModelId,
              vocabulary: session.context.sharedData.vocabulary,
              accessibilityContext:
                session.context.sharedData.accessibilityContext,
              language: this.resolveSessionLanguage(session),
              formattingEnabled: false,
              dictationProfile,
              promptMode: "none",
              speechExtractionMode: "raw",
            },
          }),
      });

      const finalPassText = this.cleanupForDictationProfile(
        result.text.trim(),
        dictationProfile,
      );
      if (!finalPassText) {
        logger.transcription.info(
          "Groq final pass returned empty text; keeping chunk transcript",
          { sessionId: session.context.sessionId, dictationProfile },
        );
        return null;
      }

      const rawLength = rawTranscription.trim().length;
      if (
        rawLength >= MIN_FINAL_PASS_SHORT_CLEANUP_RAW_LENGTH &&
        finalPassText.length <= MIN_FINAL_PASS_INFORMATION_LENGTH
      ) {
        logger.transcription.info(
          "Groq final pass became too short after cleanup; keeping chunk transcript",
          {
            sessionId: session.context.sessionId,
            dictationProfile,
            rawLength,
            finalPassLength: finalPassText.length,
          },
        );
        return null;
      }

      if (
        rawLength >=
          (dictationProfile === "long-form"
            ? 80
            : GROQ_LOW_LATENCY_FINAL_PASS_MIN_RAW_LENGTH) &&
        finalPassText.length <
          rawLength *
            (dictationProfile === "long-form"
              ? MIN_ACCEPTABLE_FINAL_PASS_LENGTH_RATIO
              : MIN_ACCEPTABLE_LOW_LATENCY_FINAL_PASS_LENGTH_RATIO)
      ) {
        logger.transcription.info(
          "Groq final pass was much shorter than chunk transcript; keeping chunk transcript",
          {
            sessionId: session.context.sessionId,
            dictationProfile,
            rawLength,
            finalPassLength: finalPassText.length,
            minFinalPassLength: Math.ceil(
              rawLength *
                (dictationProfile === "long-form"
                  ? MIN_ACCEPTABLE_FINAL_PASS_LENGTH_RATIO
                  : MIN_ACCEPTABLE_LOW_LATENCY_FINAL_PASS_LENGTH_RATIO),
            ),
          },
        );
        return null;
      }

      if (shouldPreservePunctuatedTranscript(rawTranscription, finalPassText)) {
        logger.transcription.info(
          "Groq final pass lost punctuation; keeping chunk transcript",
          {
            sessionId: session.context.sessionId,
            dictationProfile,
            originalLength: rawLength,
            finalPassLength: finalPassText.length,
          },
        );
        return null;
      }

      logger.transcription.info("Applied Groq final pass", {
        sessionId: session.context.sessionId,
        dictationProfile,
        audioDurationMs,
        chunkCount: session.transcriptionResults.length,
        originalLength: rawLength,
        finalPassLength: finalPassText.length,
      });
      return finalPassText;
    } catch (error) {
      logger.transcription.warn(
        "Groq final pass failed; keeping chunk transcript",
        {
          sessionId: session.context.sessionId,
          dictationProfile,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return null;
    }
  }

  private persistCompletedTranscriptionInBackground(
    job: CompletedTranscriptionPersistenceJob,
  ): void {
    void this.persistCompletedTranscription(job).catch((error) => {
      logger.transcription.error(
        "Unexpected failure in completed transcription persistence",
        {
          sessionId: job.sessionId,
          error,
        },
      );
      this.telemetryService.captureException(error, {
        source: "transcription_service",
        stage: "persist_completed_transcription",
        session_id: job.sessionId,
      });
    });
  }

  private async persistCompletedTranscription(
    job: CompletedTranscriptionPersistenceJob,
  ): Promise<void> {
    logger.transcription.info("Persisting completed transcription", {
      sessionId: job.sessionId,
      audioFilePath: job.audioFilePath,
      hasAudioFile: !!job.audioFilePath,
    });

    const speechModelId = job.usedCloudProvider
      ? "amical-cloud"
      : job.selectedSpeechModelId || "whisper-local";

    let savedToHistory = false;
    try {
      await createTranscription({
        text: job.completeTranscription,
        language: job.requestedLanguage,
        detectedLanguage: job.detectedLanguage,
        duration: job.audioDurationSeconds,
        speechModel: speechModelId,
        formattingModel: job.formattingModel,
        audioFile: job.audioFilePath,
        meta: {
          sessionId: job.sessionId,
          source: job.source,
          vocabularySize: job.vocabularySize,
          formattingStyle: job.formattingStyle,
        },
      });
      savedToHistory = true;
    } catch (error) {
      logger.transcription.error("Failed to save completed transcription", {
        sessionId: job.sessionId,
        error,
      });
      this.telemetryService.captureException(error, {
        source: "transcription_service",
        stage: "save_completed_transcription",
        session_id: job.sessionId,
      });
    }

    if (savedToHistory) {
      try {
        await incrementDailyStats(job.transcriptionWordCount);
      } catch (error) {
        logger.transcription.error("Failed to increment dictation stats", {
          sessionId: job.sessionId,
          error,
        });
        this.telemetryService.captureException(error, {
          source: "transcription_service",
          stage: "increment_dictation_stats",
          session_id: job.sessionId,
        });
      }
    }

    const recordingDuration =
      job.recordingStartedAt && job.recordingStoppedAt
        ? job.recordingStoppedAt - job.recordingStartedAt
        : undefined;
    const processingDuration = job.recordingStoppedAt
      ? job.finalTextReadyAt - job.recordingStoppedAt
      : undefined;
    const totalDuration = job.recordingStartedAt
      ? job.finalTextReadyAt - job.recordingStartedAt
      : undefined;

    let whisperNativeBinding: string | undefined;
    if (this.whisperProvider && "getBindingInfo" in this.whisperProvider) {
      try {
        const bindingInfo = await this.whisperProvider.getBindingInfo();
        whisperNativeBinding = bindingInfo?.type;
        logger.transcription.info(
          "whisper native binding used",
          whisperNativeBinding,
        );
      } catch (error) {
        logger.transcription.warn("Failed to get whisper binding info", {
          sessionId: job.sessionId,
          error,
        });
      }
    }

    this.telemetryService.trackTranscriptionCompleted({
      session_id: job.sessionId,
      model_id: speechModelId,
      model_preloaded: this.modelWasPreloaded,
      whisper_native_binding: whisperNativeBinding,
      total_duration_ms: totalDuration || 0,
      recording_duration_ms: recordingDuration,
      processing_duration_ms: processingDuration,
      audio_duration_seconds: job.audioDurationSeconds,
      realtime_factor:
        job.audioDurationSeconds && totalDuration
          ? job.audioDurationSeconds / (totalDuration / 1000)
          : undefined,
      text_length: job.completeTranscription.length,
      word_count: job.transcriptionWordCount,
      formatting_enabled: job.formattingUsed,
      formatting_model: job.formattingModel,
      formatting_duration_ms: job.formattingDuration,
      vad_enabled: !!this.vadService,
      language: job.requestedLanguage,
      vocabulary_size: job.vocabularySize,
    });

    logger.transcription.info("Completed transcription persistence finished", {
      sessionId: job.sessionId,
      savedToHistory,
    });
  }

  private async buildContext(): Promise<PipelineContext> {
    // Create default context
    const context = createDefaultContext(uuid());

    // Load dictation settings to get language preference
    const dictationSettings = await this.settingsService.getDictationSettings();
    context.sharedData.userPreferences.language =
      dictationSettings.autoDetectEnabled
        ? undefined
        : dictationSettings.selectedLanguage;

    // Load vocabulary and replacements
    const vocabEntries = await getVocabulary({ limit: 50 });
    for (const entry of vocabEntries) {
      if (entry.isReplacement) {
        context.sharedData.replacements.set(
          entry.word,
          entry.replacementWord || "",
        );
      } else {
        context.sharedData.vocabulary.push(entry.word);
      }
    }

    // TODO: Load formatter config from settings

    return context;
  }

  /**
   * Simple pre-formatter for local Transcription models.
   * Handles leading space based on insertion context to avoid double spaces or unwanted leading whitespace.
   * Runs before LLM formatter (if configured) to ensure clean input.
   */
  private preFormatLocalTranscription(
    transcription: string,
    preSelectionText: string | null | undefined,
  ): string {
    if (!transcription.startsWith(" ")) {
      return transcription;
    }

    // Strip leading space only if previous text exists and ends with ASCII whitespace.
    // When there's no previous text (null/undefined/""), keep the leading space.
    const shouldStripLeadingSpace =
      preSelectionText !== undefined &&
      preSelectionText !== null &&
      (preSelectionText.length === 0 || /[ \t\r\n]$/.test(preSelectionText));

    return shouldStripLeadingSpace ? transcription.slice(1) : transcription;
  }

  private async formatWithProvider(
    provider: FormattingProvider,
    text: string,
    context: {
      style?: string;
      vocabulary?: string[];
      accessibilityContext?: StreamingSession["context"]["sharedData"]["accessibilityContext"];
    },
  ): Promise<{ text: string; duration: number } | null> {
    const startTime = performance.now();

    try {
      const formattedText = await runWithDeadline({
        label: "Formatting",
        timeoutMs: FORMATTER_TIMEOUT_MS,
        operation: (signal) =>
          provider.format({
            text,
            signal,
            context: {
              style: context.style,
              vocabulary: context.vocabulary,
              accessibilityContext: context.accessibilityContext,
              aggregatedTranscription: text,
            },
          }),
      });

      const duration = performance.now() - startTime;

      logger.transcription.info("Formatting completed", {
        originalLength: text.length,
        formattedLength: formattedText.length,
        formattingDuration: duration,
      });

      return { text: formattedText, duration };
    } catch (error) {
      const logPayload = {
        error,
        timeoutMs:
          error instanceof DeadlineTimeoutError ? error.timeoutMs : undefined,
      };

      if (error instanceof DeadlineTimeoutError) {
        logger.transcription.warn(
          "Formatting timed out, using unformatted text",
          logPayload,
        );
      } else {
        logger.transcription.error(
          "Formatting failed, using unformatted text",
          {
            error,
          },
        );
      }
      return null;
    }
  }

  /**
   * Shared formatting and vocabulary replacement logic used by both
   * finalizeSession and retryTranscription.
   */
  private async applyFormattingAndReplacements(options: {
    text: string;
    usedCloudProvider: boolean;
    vocabulary?: string[];
    accessibilityContext?: StreamingSession["context"]["sharedData"]["accessibilityContext"];
    replacements: Map<string, string>;
    requestedLanguage?: string;
    formattingStyle?: string;
    dictationProfile?: DictationProfile;
  }): Promise<{
    text: string;
    textBeforeReplacements: string;
    formattingUsed: boolean;
    formattingModel?: string;
    formattingDuration?: number;
  }> {
    let text = options.text;
    let formattingUsed = false;
    let formattingModel: string | undefined;
    let formattingDuration: number | undefined;

    const formatterConfig = await this.settingsService.getFormatterConfig();

    if (!formatterConfig || !formatterConfig.enabled) {
      logger.transcription.debug("Formatting skipped: disabled in config");
    } else if (!text.trim().length) {
      logger.transcription.debug("Formatting skipped: empty transcription");
    } else if (isAmicalCloudSelectionValue(formatterConfig.modelId)) {
      if (!options.usedCloudProvider) {
        logger.transcription.warn(
          "Formatting skipped: Amical Cloud formatting requires cloud transcription",
        );
      } else {
        formattingUsed = true;
        formattingModel = getSpeechModelSelectionKey("amical-cloud");
      }
    } else {
      const modelId =
        formatterConfig.modelId ||
        (await this.settingsService.getDefaultLanguageModel());
      if (!modelId) {
        logger.transcription.debug(
          "Formatting skipped: no default language model",
        );
      } else {
        const allModels = await this.modelService.getSyncedProviderModels();
        const model = findModelBySelectionValue(
          allModels.filter((entry) => entry.type === "language"),
          modelId,
        );

        if (!model) {
          logger.transcription.warn("Formatting skipped: model not found", {
            modelId,
          });
        } else if (model.providerType !== PROVIDER_TYPES.localWhisper) {
          const provider = await createRemoteFormattingProvider(
            this.settingsService,
            model.providerType as RemoteFormattingProviderType,
            model.id,
          );

          if (!provider) {
            logger.transcription.warn(
              "Formatting skipped: provider config missing",
              {
                provider: model.provider,
              },
            );
          } else {
            logger.transcription.info("Starting formatting", {
              provider: model.provider,
              model: model.id,
            });
            const result = await this.formatWithProvider(provider, text, {
              style: options.formattingStyle,
              vocabulary: options.vocabulary,
              accessibilityContext: options.accessibilityContext,
            });
            if (result) {
              text = result.text;
              formattingDuration = result.duration;
              formattingUsed = true;
              formattingModel = getModelSelectionKey(
                model.providerInstanceId,
                model.type,
                model.id,
              );
            }
          }
        } else {
          logger.transcription.warn(
            "Formatting skipped: unsupported provider",
            { provider: model.provider },
          );
        }
      }
    }

    const transcriptionSettings =
      await this.settingsService.getTranscriptionSettings();
    const cleanedText = applyTranscriptionCleanupIfEnabled(text, {
      enablePunctuation: transcriptionSettings?.enablePunctuation !== false,
      skipLightweightCleanup: formattingUsed,
      language: options.requestedLanguage,
      dictationProfile: options.dictationProfile,
    });
    if (cleanedText !== text) {
      logger.transcription.info("Applied lightweight transcription cleanup", {
        originalLength: text.length,
        newLength: cleanedText.length,
      });
      text = cleanedText;
    }

    const textBeforeReplacements = text;

    // Apply vocabulary replacements (final post-processing step)
    if (options.replacements.size > 0) {
      const beforeReplacements = text;
      text = applyTextReplacements(text, options.replacements);
      if (beforeReplacements !== text) {
        logger.transcription.info("Applied vocabulary replacements", {
          replacementCount: options.replacements.size,
          originalLength: beforeReplacements.length,
          newLength: text.length,
        });
      }
    }

    return {
      text,
      textBeforeReplacements,
      formattingUsed,
      formattingModel,
      formattingDuration,
    };
  }

  /**
   * Read a WAV file from disk and return Float32Array of PCM samples.
   * Assumes standard 44-byte WAV header with Int16 PCM data (our app's format).
   */
  private async readWavAsFloat32(filePath: string): Promise<Float32Array> {
    const fileBuffer = await fs.promises.readFile(filePath);
    const WAV_HEADER_SIZE = 44;
    const pcmData = fileBuffer.subarray(WAV_HEADER_SIZE);
    const int16Array = new Int16Array(
      pcmData.buffer,
      pcmData.byteOffset,
      pcmData.byteLength / 2,
    );
    const float32Array = new Float32Array(int16Array.length);
    for (let i = 0; i < int16Array.length; i++) {
      float32Array[i] = int16Array[i] / 32768;
    }
    return float32Array;
  }

  private splitAudioFrames(audioData: Float32Array): Float32Array[] {
    const frames: Float32Array[] = [];
    for (
      let offset = 0;
      offset < audioData.length;
      offset += AUDIO_FRAME_SIZE
    ) {
      frames.push(
        audioData.subarray(
          offset,
          Math.min(offset + AUDIO_FRAME_SIZE, audioData.length),
        ),
      );
    }
    return frames;
  }

  private async computeVadProbabilitiesForAudio(
    audioData: Float32Array,
  ): Promise<number[]> {
    return this.computeVadProbabilities(this.splitAudioFrames(audioData));
  }

  private async computeVadProbabilities(
    frames: Float32Array[],
  ): Promise<number[]> {
    if (!this.vadService) {
      return new Array(frames.length).fill(1);
    }

    const vadProbs: number[] = [];
    await this.vadMutex.runExclusive(async () => {
      this.vadService!.reset();
      for (const frame of frames) {
        const result = await this.vadService!.processAudioFrame(frame);
        vadProbs.push(result.probability);
      }
    });
    return vadProbs;
  }

  /**
   * Retry transcription for an existing record using current model and settings.
   * Bypasses RecordingManager entirely — works directly with providers.
   */
  async retryTranscription(transcriptionId: number): Promise<string> {
    const retryStartedAt = performance.now();

    // Guard: reject if a recording session is active
    if (this.streamingSessions.size > 0) {
      throw new Error("Cannot retry while recording is in progress");
    }

    // Fetch the existing transcription record
    const record = await getTranscriptionById(transcriptionId);
    if (!record) {
      throw new Error("Transcription not found");
    }

    if (!record.audioFile) {
      throw new Error("No audio file associated with this transcription");
    }

    // Verify the audio file exists on disk
    await fs.promises.access(record.audioFile);

    // Read WAV file into Float32Array
    const audioData = await this.readWavAsFloat32(record.audioFile);

    // Build fresh context for vocabulary, language, and replacements
    const context = await this.buildContext();
    const retrySessionId = context.sessionId;
    const vocabulary = context.sharedData.vocabulary;
    // Determine formatting config before acquiring mutex
    const selectedModelId = await this.modelService.getSelectedModel();
    const language =
      selectedModelId === "haas-ja-v1.5"
        ? "ja"
        : context.sharedData.userPreferences?.language;
    const formatterConfig = await this.settingsService.getFormatterConfig();
    const shouldUseCloudFormatting =
      formatterConfig?.enabled &&
      isAmicalCloudSelectionValue(formatterConfig.modelId);

    // Haas reads the original WAV in an independent process, without streaming VAD or buffers.
    const independentRetry = selectedModelId === "haas-ja-v1.5";
    const frames = independentRetry ? [] : this.splitAudioFrames(audioData);
    const vadProbs = independentRetry
      ? []
      : await this.computeVadProbabilities(frames);

    logger.transcription.info("Starting transcription retry", {
      transcriptionId,
      sessionId: retrySessionId,
      audioFile: record.audioFile,
      audioSamples: audioData.length,
      totalFrames: frames.length,
    });

    // Transcribe using current provider settings
    const transcriptionResults: string[] = [];
    let detectedLanguage = this.sanitizeDetectedLanguage(
      record.detectedLanguage,
    );
    let usedCloudProvider = false;

    if (!independentRetry) await this.transcriptionMutex.acquire();
    try {
      const provider = await this.selectProvider(selectedModelId);
      usedCloudProvider = provider.name === "amical-cloud";
      if (provider !== this.haasProvider) provider.reset();

      // User's explicit language wins; for auto-detect, reuse the language
      // detected when the recording was first transcribed.
      const retryLanguage =
        language && language !== "auto" ? language : detectedLanguage;

      if (typeof provider.transcribeFullAudio === "function") {
        // Retry has no latency pressure: one whole-audio pass avoids the
        // chunk-boundary errors of the streaming path.
        const result = await runWithDeadline({
          label: "Retry full-audio transcription",
          timeoutMs:
            RETRY_FULL_AUDIO_TIMEOUT_MS +
            (provider === this.haasProvider ? audioData.length / 16 : 0),
          operation: (signal) =>
            provider.transcribeFullAudio!({
              audioData,
              audioFilePath: record.audioFile ?? undefined,
              speechProbabilities: vadProbs,
              signal,
              context: {
                sessionId: retrySessionId,
                speechModelId: selectedModelId,
                vocabulary,
                language: retryLanguage,
                formattingEnabled: false,
                promptMode: "default",
                speechExtractionMode: "raw",
              },
            }),
        });
        detectedLanguage = this.mergeDetectedLanguage(
          detectedLanguage,
          result.detectedLanguage,
        );
        this.accumulateTranscriptionResult(
          transcriptionResults,
          result.text,
          usedCloudProvider,
        );
      } else {
        // Feed each frame with its computed VAD probability
        for (let i = 0; i < frames.length; i++) {
          const previousChunk =
            transcriptionResults.length > 0
              ? transcriptionResults[transcriptionResults.length - 1]
              : undefined;
          const aggregatedTranscription = transcriptionResults.join("");

          const chunkResult = await provider.transcribe({
            audioData: frames[i],
            speechProbability: vadProbs[i],
            context: {
              sessionId: retrySessionId,
              speechModelId: selectedModelId,
              vocabulary,
              language: retryLanguage,
              previousChunk,
              aggregatedTranscription: aggregatedTranscription || undefined,
              formattingEnabled: shouldUseCloudFormatting && usedCloudProvider,
            },
          });
          detectedLanguage = this.mergeDetectedLanguage(
            detectedLanguage,
            chunkResult.detectedLanguage,
          );

          this.accumulateTranscriptionResult(
            transcriptionResults,
            chunkResult.text,
            usedCloudProvider,
          );
        }

        // Flush to get remaining buffered audio
        const aggregatedTranscription = transcriptionResults.join("");
        const finalResult = await provider.flush({
          sessionId: retrySessionId,
          speechModelId: selectedModelId,
          vocabulary,
          language: retryLanguage,
          aggregatedTranscription: aggregatedTranscription || undefined,
          formattingEnabled: shouldUseCloudFormatting && usedCloudProvider,
        });
        detectedLanguage = this.mergeDetectedLanguage(
          detectedLanguage,
          finalResult.detectedLanguage,
        );

        this.accumulateTranscriptionResult(
          transcriptionResults,
          finalResult.text,
          usedCloudProvider,
        );
      }
    } finally {
      if (!independentRetry) this.transcriptionMutex.release();
    }

    let rawTranscription = transcriptionResults.join("");

    if (!usedCloudProvider) {
      rawTranscription = this.preFormatLocalTranscription(
        rawTranscription,
        null,
      );
    }

    // Apply formatting and vocabulary replacements
    const formatResult = await this.applyFormattingAndReplacements({
      text: rawTranscription,
      usedCloudProvider,
      vocabulary,
      replacements: context.sharedData.replacements,
      requestedLanguage: language,
      formattingStyle: context.sharedData.userPreferences?.formattingStyle,
    });

    const speechModelId = usedCloudProvider
      ? "amical-cloud"
      : selectedModelId || "whisper-local";
    const previousWordCount = countWords(
      record.text,
      record.detectedLanguage ?? record.language,
    );
    const nextWordCount = countWords(
      formatResult.textBeforeReplacements,
      detectedLanguage ?? language,
    );

    // Update the existing record in-place
    await updateTranscription(transcriptionId, {
      text: formatResult.text,
      detectedLanguage: this.sanitizeDetectedLanguage(detectedLanguage),
      speechModel: speechModelId,
      formattingModel: formatResult.formattingModel,
      meta: {
        ...(typeof record.meta === "object" && record.meta !== null
          ? record.meta
          : {}),
        retried: true,
        retriedAt: new Date().toISOString(),
      },
    });

    // Retries only upgrade a previously empty history row into its first
    // successful counted transcription. We intentionally do not rebalance
    // lifetime stats for already-counted rows when a retry changes the text.
    if (previousWordCount === 0 && nextWordCount > 0) {
      try {
        await incrementDailyStats(nextWordCount, new Date(), 0);
      } catch (error) {
        logger.transcription.error(
          "Failed to increment retry dictation stats",
          {
            transcriptionId,
            error,
          },
        );
      }
    }

    const processingDuration = performance.now() - retryStartedAt;
    const audioDurationSeconds = audioData.length / 16000;

    this.telemetryService.trackTranscriptionCompleted({
      session_id: retrySessionId,
      model_id: speechModelId,
      model_preloaded: this.modelWasPreloaded,
      total_duration_ms: processingDuration,
      processing_duration_ms: processingDuration,
      audio_duration_seconds: audioDurationSeconds,
      realtime_factor:
        audioDurationSeconds && processingDuration
          ? audioDurationSeconds / (processingDuration / 1000)
          : undefined,
      text_length: formatResult.text.length,
      word_count: nextWordCount,
      formatting_enabled: formatResult.formattingUsed,
      formatting_model: formatResult.formattingModel,
      formatting_duration_ms: formatResult.formattingDuration,
      vad_enabled: !!this.vadService,
      is_retry: true,
      language: language || "auto",
      vocabulary_size: vocabulary.length,
    });

    logger.transcription.info("Transcription retry completed", {
      transcriptionId,
      sessionId: retrySessionId,
      textLength: formatResult.text.length,
      formattingUsed: formatResult.formattingUsed,
    });

    return formatResult.text;
  }

  /**
   * Accumulate a transcription result into the results array.
   * Cloud provider returns cumulative text, so we replace; local provider appends.
   */
  private accumulateTranscriptionResult(
    results: string[],
    newText: string,
    isCloudProvider: boolean,
  ): void {
    if (!newText.trim()) return;
    if (isCloudProvider && results.length > 0) {
      results.length = 0;
    }
    results.push(newText);
  }

  private cleanupForDictationProfile(
    text: string,
    dictationProfile: DictationProfile,
  ): string {
    return dictationProfile === "long-form"
      ? applyLongFormTranscriptionCleanup(text)
      : text;
  }

  private updateSessionDictationProfile(
    session: StreamingSession,
    dictationProfile: DictationProfile,
  ): DictationProfile {
    if (dictationProfile === "long-form") {
      session.dictationProfile = "long-form";
    } else {
      session.dictationProfile ??= dictationProfile;
    }

    return session.dictationProfile ?? "low-latency";
  }

  private preparePromptContext(
    text: string | undefined,
    dictationProfile: DictationProfile,
  ): string | undefined {
    if (!text) {
      return undefined;
    }

    const cleaned =
      dictationProfile === "long-form"
        ? applyLongFormPromptCleanup(text)
        : this.cleanupForDictationProfile(text, dictationProfile);
    return cleaned.trim() || undefined;
  }

  /**
   * Language hint for decoding: the user's explicit choice wins; otherwise
   * carry the latest detected language so later chunks of an auto-detect
   * session don't re-detect (short chunks are easily misdetected).
   */
  private resolveSessionLanguage(
    session: StreamingSession,
  ): string | undefined {
    const preferred = session.context.sharedData.userPreferences?.language;
    if (preferred && preferred !== "auto") {
      return preferred;
    }
    return this.sanitizeDetectedLanguage(session.detectedLanguage);
  }

  private sanitizeDetectedLanguage(
    detectedLanguage?: string | null,
  ): string | undefined {
    const trimmed = detectedLanguage?.trim();
    return trimmed ? trimmed : undefined;
  }

  private mergeDetectedLanguage(
    currentLanguage?: string,
    nextLanguage?: string,
  ): string | undefined {
    return (
      this.sanitizeDetectedLanguage(nextLanguage) ??
      this.sanitizeDetectedLanguage(currentLanguage)
    );
  }

  /**
   * Reset VAD state behind vadMutex so it cannot interleave with retry VAD computation.
   */
  async resetVadForNewSession(): Promise<void> {
    await this.vadMutex.runExclusive(() => {
      this.vadService?.reset();
    });
  }

  /**
   * Cleanup method
   */
  stopHaasProcesses() {
    this.recordingId = null;
    this.recordingSelection = undefined;
    this.endedSessions.clear();
    this.haasProvider.dispose();
  }
  async dispose(): Promise<void> {
    this.stopHaasProcesses();
    await this.whisperProvider.dispose();
    await this.cloudProvider.dispose();
    // VAD service is managed by ServiceManager
    logger.transcription.info("Transcription service disposed");
  }
}
