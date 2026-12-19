import { TRIAL_APP_NAME } from "../constants/app-name";
import { validateHaasConfig, type HaasConfig } from "./haas-config";
import { app } from "electron";
import { EventEmitter } from "events";
import { FormatterConfig } from "../types/formatter";
import {
  getSettingsSection,
  updateSettingsSection,
  getAppSettings,
  updateAppSettings,
} from "../db/app-settings";
import type { AppSettingsData } from "../db/schema";
import {
  normalizeOllamaUrl,
  normalizeOpenAICompatibleBaseURL,
} from "../utils/provider-utils";
import { DEFAULT_HISTORY_RETENTION_PERIOD } from "../constants/history-retention";

/**
 * Database-backed settings service with typed configuration
 */
export interface ShortcutsConfig {
  pushToTalk: number[];
  toggleRecording: number[];
  pasteLastTranscript: number[];
  newNote: number[];
}

export interface AppPreferences {
  launchAtLogin: boolean;
  minimizeToTray: boolean;
  showWidgetWhileInactive: boolean;
  showInDock: boolean;
  muteSystemAudio: boolean;
  muteDictationSounds: boolean;
  autoDictateOnNewNote: boolean;
  preserveClipboard: boolean;
}

export interface HistorySettings {
  retentionPeriod: NonNullable<AppSettingsData["history"]>["retentionPeriod"];
}

export class SettingsService extends EventEmitter {
  private preferencesCache: AppPreferences | null = null;

  constructor() {
    super();
  }

  private normalizePreferences(
    preferences: AppSettingsData["preferences"] | undefined,
  ): AppPreferences {
    return {
      launchAtLogin:
        app.getName() !== TRIAL_APP_NAME &&
        (preferences?.launchAtLogin ?? true),
      minimizeToTray: preferences?.minimizeToTray ?? true,
      showWidgetWhileInactive: preferences?.showWidgetWhileInactive ?? true,
      showInDock: preferences?.showInDock ?? true,
      muteSystemAudio: preferences?.muteSystemAudio ?? true,
      muteDictationSounds: preferences?.muteDictationSounds ?? false,
      autoDictateOnNewNote: preferences?.autoDictateOnNewNote ?? false,
      preserveClipboard: preferences?.preserveClipboard ?? true,
    };
  }

  /**
   * Get formatter configuration
   */
  async getFormatterConfig(): Promise<FormatterConfig | null> {
    const formatterConfig = await getSettingsSection("formatterConfig");
    return formatterConfig || null;
  }

  /**
   * Set formatter configuration
   */
  async setFormatterConfig(config: FormatterConfig): Promise<void> {
    await updateSettingsSection("formatterConfig", config);
  }

  /**
   * Get all app settings
   */
  async getAllSettings(): Promise<AppSettingsData> {
    return await getAppSettings();
  }

  /**
   * Update multiple settings at once
   */
  async updateSettings(
    settings: Partial<AppSettingsData>,
  ): Promise<AppSettingsData> {
    const updatedSettings = await updateAppSettings(settings);
    if (settings.preferences) {
      this.preferencesCache = this.normalizePreferences(
        updatedSettings.preferences,
      );
    }
    return updatedSettings;
  }

  /**
   * Get UI settings
   */
  async getUISettings(): Promise<NonNullable<AppSettingsData["ui"]>> {
    return (
      (await getSettingsSection("ui")) ?? {
        theme: "system",
      }
    );
  }

  /**
   * Update UI settings
   */
  async setUISettings(
    uiSettings: NonNullable<AppSettingsData["ui"]>,
  ): Promise<void> {
    await updateSettingsSection("ui", uiSettings);

    // AppManager handles window updates when the theme changes.
    this.emit("theme-changed", { theme: uiSettings.theme });
  }

  /**
   * Get transcription settings
   */
  async getTranscriptionSettings(): Promise<AppSettingsData["transcription"]> {
    return await getSettingsSection("transcription");
  }

  /**
   * Update transcription settings
   */
  async setTranscriptionSettings(
    transcriptionSettings: AppSettingsData["transcription"],
  ): Promise<void> {
    await updateSettingsSection("transcription", transcriptionSettings);
  }

  /**
   * Get recording settings
   */
  async getRecordingSettings(): Promise<AppSettingsData["recording"]> {
    return await getSettingsSection("recording");
  }

  /**
   * Update recording settings
   */
  async setRecordingSettings(
    recordingSettings: AppSettingsData["recording"],
  ): Promise<void> {
    await updateSettingsSection("recording", recordingSettings);
  }

  /**
   * Get dictation settings
   */
  async getDictationSettings(): Promise<
    NonNullable<AppSettingsData["dictation"]>
  > {
    const dictationSettings = await getSettingsSection("dictation");
    if (!dictationSettings) {
      throw new Error("Dictation settings are missing");
    }
    return dictationSettings;
  }

  /**
   * Update dictation settings
   */
  async setDictationSettings(
    dictationSettings: AppSettingsData["dictation"],
  ): Promise<void> {
    await updateSettingsSection("dictation", dictationSettings);
  }

  /**
   * Get shortcuts configuration
   * Defaults are handled by app-settings.ts during initialization/migration
   */
  async getShortcuts(): Promise<ShortcutsConfig> {
    const shortcuts = await getSettingsSection("shortcuts");
    return {
      pushToTalk: shortcuts?.pushToTalk ?? [],
      toggleRecording: shortcuts?.toggleRecording ?? [],
      pasteLastTranscript: shortcuts?.pasteLastTranscript ?? [],
      newNote: shortcuts?.newNote ?? [],
    };
  }

  /**
   * Update shortcuts configuration
   */
  async setShortcuts(shortcuts: ShortcutsConfig): Promise<void> {
    // Store empty arrays as undefined to clear shortcuts
    const dataToStore = {
      pushToTalk: shortcuts.pushToTalk?.length
        ? shortcuts.pushToTalk
        : undefined,
      toggleRecording: shortcuts.toggleRecording?.length
        ? shortcuts.toggleRecording
        : undefined,
      pasteLastTranscript: shortcuts.pasteLastTranscript?.length
        ? shortcuts.pasteLastTranscript
        : undefined,
      newNote: shortcuts.newNote?.length ? shortcuts.newNote : undefined,
    };
    await updateSettingsSection("shortcuts", dataToStore);
  }

  async getHaasLocalConfig(): Promise<HaasConfig> {
    return {
      mode: "verbatim",
      ...(await this.getModelProvidersConfig())?.haasLocal,
    };
  }

  async setHaasLocalConfig(config: HaasConfig) {
    const haasLocal = validateHaasConfig(config);
    await this.setModelProvidersConfig({
      ...(await this.getModelProvidersConfig()),
      haasLocal,
    });
  }

  async isHaasAvailable() {
    try {
      validateHaasConfig(await this.getHaasLocalConfig());
      return true;
    } catch {
      return false;
    }
  }

  async getModelProvidersConfig(): Promise<
    AppSettingsData["modelProvidersConfig"]
  > {
    return await getSettingsSection("modelProvidersConfig");
  }

  /**
   * Update model providers configuration
   */
  async setModelProvidersConfig(
    config: AppSettingsData["modelProvidersConfig"],
  ): Promise<void> {
    await updateSettingsSection("modelProvidersConfig", config);
  }

  /**
   * Get OpenRouter configuration
   */
  async getOpenRouterConfig(): Promise<{ apiKey: string } | undefined> {
    const config = await this.getModelProvidersConfig();
    return config?.openRouter;
  }

  /**
   * Update OpenRouter configuration
   */
  async setOpenRouterConfig(config: { apiKey: string }): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      openRouter: config,
    });
  }

  /**
   * Get Groq configuration
   */
  async getGroqConfig(): Promise<
    { apiKey: string; baseURL?: string } | undefined
  > {
    const config = await this.getModelProvidersConfig();
    return config?.groq;
  }

  /**
   * Update Groq configuration
   */
  async setGroqConfig(config: {
    apiKey: string;
    baseURL?: string;
  }): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      groq: {
        apiKey: config.apiKey.trim(),
        baseURL: config.baseURL?.trim() || "https://api.groq.com/openai/v1",
      },
    });
  }

  /**
   * Remove Groq configuration
   */
  async removeGroqConfig(): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    const updatedConfig = { ...currentConfig };
    delete updatedConfig.groq;
    await this.setModelProvidersConfig(updatedConfig);
  }

  /**
   * Get Aqua/Avalon configuration
   */
  async getAquaConfig(): Promise<
    { apiKey: string; baseURL?: string } | undefined
  > {
    const config = await this.getModelProvidersConfig();
    if (!config?.aqua) {
      return undefined;
    }

    return {
      ...config.aqua,
      baseURL:
        !config.aqua.baseURL || config.aqua.baseURL === "https://api.aqua.sh/v1"
          ? "https://api.aquavoice.com/api/v1"
          : config.aqua.baseURL,
    };
  }

  /**
   * Update Aqua/Avalon configuration
   */
  async setAquaConfig(config: {
    apiKey: string;
    baseURL?: string;
  }): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      aqua: {
        apiKey: config.apiKey.trim(),
        baseURL: config.baseURL?.trim() || "https://api.aquavoice.com/api/v1",
      },
    });
  }

  /**
   * Remove Aqua/Avalon configuration
   */
  async removeAquaConfig(): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    const updatedConfig = { ...currentConfig };
    delete updatedConfig.aqua;
    await this.setModelProvidersConfig(updatedConfig);
  }

  /**
   * Get Ollama configuration
   */
  async getOllamaConfig(): Promise<{ url: string } | undefined> {
    const config = await this.getModelProvidersConfig();
    return config?.ollama;
  }

  /**
   * Update Ollama configuration
   */
  async setOllamaConfig(config: { url: string }): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    const normalizedUrl = normalizeOllamaUrl(config.url);

    // If URL is empty, remove the ollama config entirely
    if (normalizedUrl === "") {
      const updatedConfig = { ...currentConfig };
      delete updatedConfig.ollama;
      await this.setModelProvidersConfig(updatedConfig);
    } else {
      await this.setModelProvidersConfig({
        ...currentConfig,
        ollama: { url: normalizedUrl },
      });
    }
  }

  /**
   * Get OpenAI-compatible configuration
   */
  async getOpenAICompatibleConfig(): Promise<
    { apiKey: string; baseURL: string } | undefined
  > {
    const config = await this.getModelProvidersConfig();
    return config?.openAICompatible;
  }

  /**
   * Update OpenAI-compatible configuration
   */
  async setOpenAICompatibleConfig(config: {
    apiKey: string;
    baseURL: string;
  }): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      openAICompatible: {
        apiKey: config.apiKey.trim(),
        baseURL: normalizeOpenAICompatibleBaseURL(config.baseURL),
      },
    });
  }

  /**
   * Get default speech model (Whisper)
   */
  async getDefaultSpeechModel(): Promise<string | undefined> {
    const config = await this.getModelProvidersConfig();
    return config?.defaultSpeechModel;
  }

  /**
   * Set default speech model (Whisper)
   */
  async setDefaultSpeechModel(modelId: string | undefined): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      defaultSpeechModel: modelId,
    });
  }

  /**
   * Get default language model
   */
  async getDefaultLanguageModel(): Promise<string | undefined> {
    const config = await this.getModelProvidersConfig();
    return config?.defaultLanguageModel;
  }

  /**
   * Set default language model
   */
  async setDefaultLanguageModel(modelId: string | undefined): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      defaultLanguageModel: modelId,
    });
  }

  /**
   * Get default embedding model
   */
  async getDefaultEmbeddingModel(): Promise<string | undefined> {
    const config = await this.getModelProvidersConfig();
    return config?.defaultEmbeddingModel;
  }

  /**
   * Set default embedding model
   */
  async setDefaultEmbeddingModel(modelId: string | undefined): Promise<void> {
    const currentConfig = await this.getModelProvidersConfig();
    await this.setModelProvidersConfig({
      ...currentConfig,
      defaultEmbeddingModel: modelId,
    });
  }

  /**
   * Get app preferences (launch at login, minimize to tray, etc.)
   */
  async getPreferences(): Promise<AppPreferences> {
    if (this.preferencesCache) {
      return this.preferencesCache;
    }

    const preferences = await getSettingsSection("preferences");
    this.preferencesCache = this.normalizePreferences(preferences);
    return this.preferencesCache;
  }

  /**
   * Set app preferences and handle side effects
   */
  async setPreferences(preferences: Partial<AppPreferences>): Promise<void> {
    const currentPreferences = await this.getPreferences();
    const newPreferences = { ...currentPreferences, ...preferences };

    // Save to database
    await updateSettingsSection("preferences", newPreferences);
    this.preferencesCache = this.normalizePreferences(newPreferences);

    // Handle launch at login change
    if (
      preferences.launchAtLogin !== undefined &&
      preferences.launchAtLogin !== currentPreferences.launchAtLogin
    ) {
      this.syncAutoLaunch();
    }

    // Emit event for listeners (AppManager will handle window updates)
    this.emit("preferences-changed", {
      changes: preferences,
      showWidgetWhileInactiveChanged:
        preferences.showWidgetWhileInactive !== undefined,
      showInDockChanged: preferences.showInDock !== undefined,
      muteSystemAudioChanged: preferences.muteSystemAudio !== undefined,
    });
  }

  /**
   * Get history settings
   */
  async getHistorySettings(): Promise<HistorySettings> {
    const history = await getSettingsSection("history");
    return {
      retentionPeriod:
        history?.retentionPeriod ?? DEFAULT_HISTORY_RETENTION_PERIOD,
    };
  }

  /**
   * Update history settings
   */
  async setHistorySettings(historySettings: HistorySettings): Promise<void> {
    const previousSettings = await this.getHistorySettings();
    await updateSettingsSection("history", historySettings);

    this.emit("history-settings-changed", {
      previous: previousSettings,
      current: historySettings,
    });
  }

  /**
   * Sync the auto-launch setting with the OS
   * This ensures the OS setting matches our stored preference
   */
  syncAutoLaunch(): void {
    // Get the current preference asynchronously and apply it
    this.getPreferences().then((preferences) => {
      app.setLoginItemSettings({
        openAtLogin: preferences.launchAtLogin,
        openAsHidden: false,
      });
    });
  }

  /**
   * Sync the dock visibility setting with macOS
   * This ensures the dock visibility matches our stored preference
   */
  syncDockVisibility(): void {
    // Only applicable on macOS where app.dock exists
    if (!app.dock) {
      return;
    }

    // Get the current preference asynchronously and apply it
    this.getPreferences().then((preferences) => {
      if (preferences.showInDock) {
        app.dock?.show();
      } else {
        app.dock?.hide();
      }
    });
  }

  /**
   * Get update channel
   */
  async getUpdateChannel(): Promise<"stable" | "beta"> {
    const settings = await getAppSettings();
    return settings.updateChannel ?? "stable";
  }

  /**
   * Set update channel
   */
  async setUpdateChannel(channel: "stable" | "beta"): Promise<void> {
    await updateAppSettings({ updateChannel: channel });
    this.emit("update-channel-changed", channel);
  }

  /**
   * Get telemetry settings
   */
  async getTelemetrySettings(): Promise<
    NonNullable<AppSettingsData["telemetry"]>
  > {
    const telemetry = await getSettingsSection("telemetry");
    return telemetry ?? { enabled: true }; // Default to enabled
  }

  /**
   * Update telemetry settings
   */
  async setTelemetrySettings(
    telemetrySettings: AppSettingsData["telemetry"],
  ): Promise<void> {
    await updateSettingsSection("telemetry", telemetrySettings);
  }

  /**
   * Get feature flags cache
   */
  async getFeatureFlags(): Promise<AppSettingsData["featureFlags"]> {
    return await getSettingsSection("featureFlags");
  }

  /**
   * Update feature flags cache
   */
  async setFeatureFlags(
    featureFlags: AppSettingsData["featureFlags"],
  ): Promise<void> {
    await updateSettingsSection("featureFlags", featureFlags);
  }
}
