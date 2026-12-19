import { PROVIDER_TYPES } from "../constants/provider-types";
import {
  findModelBySelectionValue,
  isAmicalCloudSelectionValue,
} from "./model-selection";

interface LanguageModel {
  id: string;
  type: string;
  provider: string;
  providerType: string;
  providerInstanceId: string;
}

/** Host of a non-local URL, or null for loopback / missing / invalid URLs. */
function externalHost(url: string | undefined) {
  try {
    const host = new URL(url ?? "").hostname.replace(/^\[|\]$/g, "");
    const local =
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      /^127(\.\d+){3}$/.test(host);
    return local ? null : host;
  } catch {
    return null;
  }
}

/**
 * Where formatting sends transcribed text (provider name or host), or null when
 * formatting is off or stays on this Mac. Mirrors TranscriptionService formatting.
 */
export function getExternalFormattingDestination(options: {
  formatterConfig?: { enabled: boolean; modelId?: string } | null;
  defaultLanguageModel?: string | null;
  languageModels: LanguageModel[];
  providersConfig?: {
    ollama?: { url: string };
    openAICompatible?: { baseURL: string };
  } | null;
}): string | null {
  const { formatterConfig, providersConfig } = options;
  if (!formatterConfig?.enabled) return null;
  const modelId = formatterConfig.modelId || options.defaultLanguageModel;
  // Amical Cloud formatting only runs with Amical Cloud transcription.
  if (!modelId || isAmicalCloudSelectionValue(modelId)) return null;
  const model = findModelBySelectionValue(
    options.languageModels.filter((m) => m.type === "language"),
    modelId,
  );
  if (!model) return null;
  switch (model.providerType) {
    case PROVIDER_TYPES.localWhisper:
      return null;
    case PROVIDER_TYPES.ollama:
      return externalHost(providersConfig?.ollama?.url);
    case PROVIDER_TYPES.openAICompatible:
      return externalHost(providersConfig?.openAICompatible?.baseURL);
    default:
      return model.provider;
  }
}
