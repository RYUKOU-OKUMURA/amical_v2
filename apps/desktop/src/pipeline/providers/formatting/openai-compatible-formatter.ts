import { createOpenAI } from "@ai-sdk/openai";
import { CoreMessage, generateText } from "ai";
import { FormattingProvider, FormatParams } from "../../core/pipeline-types";
import { logger } from "../../../main/logger";
import { getUserAgent } from "../../../utils/http-client";
import { extractFormattedText } from "./extract-formatted-text";
import { constructFormatterPrompt } from "./formatter-prompt";
import { calculateFormattingMaxTokens } from "../../utils/latency-limits";
import { requestGroqFormatting } from "./groq-formatting-request";

export class OpenAICompatibleFormatter implements FormattingProvider {
  readonly name = "openai-compatible";

  private provider: ReturnType<typeof createOpenAI>;
  private baseURL: string;

  constructor(
    private apiKey: string,
    baseURL: string,
    private model: string,
  ) {
    this.baseURL = baseURL;
    this.provider = createOpenAI({
      apiKey,
      baseURL,
      compatibility: "compatible",
      name: "openai-compatible",
      headers: {
        "User-Agent": getUserAgent(),
      },
    });
  }

  async format(params: FormatParams): Promise<string> {
    try {
      const { text, context } = params;
      const { systemPrompt, userPrompt, formattingContext } =
        constructFormatterPrompt(context);
      const userPromptContent = userPrompt(text);
      const messages: CoreMessage[] = [
        {
          role: "system",
          content: systemPrompt,
        },
        {
          role: "user",
          content: userPromptContent,
        },
      ];
      const requestPayload = {
        provider: this.name,
        endpoint: `${this.baseURL}/chat/completions`,
        model: this.model,
        temperature: 0.1,
        maxTokens: calculateFormattingMaxTokens(text.length),
        messages,
      };

      logger.pipeline.debug("Formatting LLM request payload", requestPayload);

      // Groq GPT-OSS defaults to medium reasoning, which can exhaust the
      // short dictation output budget before producing any formatted text.
      const useLowReasoning =
        new URL(this.baseURL).hostname === "api.groq.com" &&
        ["openai/gpt-oss-20b", "openai/gpt-oss-120b"].includes(this.model);
      const {
        text: aiResponse,
        finishReason,
        usage,
      } = useLowReasoning
        ? await requestGroqFormatting({
            apiKey: this.apiKey,
            baseURL: this.baseURL,
            model: this.model,
            messages,
            maxTokens: requestPayload.maxTokens,
            signal: params.signal,
            userAgent: getUserAgent(),
          })
        : await generateText({
            model: this.provider(this.model),
            messages: requestPayload.messages,
            temperature: requestPayload.temperature,
            maxTokens: requestPayload.maxTokens,
            maxRetries: 0,
            abortSignal: params.signal,
          });

      logger.pipeline.debug("Formatting LLM raw response", {
        provider: this.name,
        model: this.model,
        rawResponse: aiResponse,
      });

      const extraction = extractFormattedText(
        aiResponse,
        text,
        formattingContext,
      );

      logger.pipeline.info("Formatting response received", {
        model: this.model,
        finishReason,
        usedFallback: extraction.usedFallback,
        inputLength: text.length,
        outputLength: extraction.text.length,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
      });

      if (extraction.usedFallback) {
        logger.pipeline.warn(
          {
            model: this.model,
            reason: extraction.reason,
            rawResponseLength: aiResponse.length,
            finishReason,
          },
          "Formatting XML extraction failed, returning original text",
        );
      }

      logger.pipeline.debug("Formatting LLM parsed response", {
        provider: this.name,
        original: text,
        formatted: extraction.text,
        usedFallback: extraction.usedFallback,
        fallbackReason: extraction.reason,
      });

      return extraction.text;
    } catch (error) {
      logger.pipeline.error("Formatting failed:", error);
      throw error;
    }
  }
}
