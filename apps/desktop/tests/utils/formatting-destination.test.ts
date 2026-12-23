import { describe, expect, it } from "vitest";
import { getExternalFormattingDestination } from "../../src/utils/formatting-destination";

const model = (providerType: string, provider: string) => ({
  id: "m",
  type: "language",
  provider,
  providerType,
  providerInstanceId: `system-${providerType}`,
});
const key = (providerType: string) => `system-${providerType}::language::m`;

const destination = (
  providerType: string,
  provider: string,
  extra: Partial<Parameters<typeof getExternalFormattingDestination>[0]> = {},
) =>
  getExternalFormattingDestination({
    formatterConfig: { enabled: true, modelId: key(providerType) },
    languageModels: [model(providerType, provider)],
    ...extra,
  });

describe("getExternalFormattingDestination", () => {
  it("is null when formatting is off", () => {
    expect(
      destination("openrouter", "OpenRouter", {
        formatterConfig: { enabled: false, modelId: key("openrouter") },
      }),
    ).toBeNull();
  });

  it("names cloud providers", () => {
    expect(destination("openrouter", "OpenRouter")).toBe("OpenRouter");
  });

  it("names the host of an external OpenAI-compatible URL", () => {
    expect(
      destination("openai-compatible", "OpenAI Compatible", {
        providersConfig: {
          openAICompatible: { baseURL: "https://api.groq.com/openai/v1" },
        },
      }),
    ).toBe("api.groq.com");
  });

  it("treats loopback URLs and default Ollama as local", () => {
    for (const baseURL of ["http://127.0.0.1:8080/v1", "http://[::1]:1/v1"]) {
      expect(
        destination("openai-compatible", "OpenAI Compatible", {
          providersConfig: { openAICompatible: { baseURL } },
        }),
      ).toBeNull();
    }
    expect(
      destination("ollama", "Ollama", {
        providersConfig: { ollama: { url: "http://localhost:11434" } },
      }),
    ).toBeNull();
  });

  it("uses the default language model when none is chosen", () => {
    expect(
      destination("openrouter", "OpenRouter", {
        formatterConfig: { enabled: true },
        defaultLanguageModel: key("openrouter"),
      }),
    ).toBe("OpenRouter");
  });

  it("ignores Amical Cloud formatting", () => {
    expect(
      destination("openrouter", "OpenRouter", {
        formatterConfig: { enabled: true, modelId: "amical-cloud" },
      }),
    ).toBeNull();
  });
});

it("treats a hostname starting with 127 as external", () => {
  expect(
    destination("openai-compatible", "OpenAI Compatible", {
      providersConfig: {
        openAICompatible: { baseURL: "https://127.example.com/v1" },
      },
    }),
  ).toBe("127.example.com");
});
