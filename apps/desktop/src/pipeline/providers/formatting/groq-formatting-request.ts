import type { CoreMessage } from "ai";

/** The OpenAI SDK mistakes the `openai/` prefix for an o-series model and
 * removes temperature. Groq GPT-OSS supports it; send its documented request
 * directly while retaining the SDK for other providers/models. */
export async function requestGroqFormatting(options: {
  apiKey: string;
  baseURL: string;
  model: string;
  messages: CoreMessage[];
  maxTokens: number;
  signal?: AbortSignal;
  userAgent?: string;
}) {
  const response = await fetch(
    `${options.baseURL.replace(/\/+$/, "")}/chat/completions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        ...(options.userAgent ? { "User-Agent": options.userAgent } : {}),
      },
      signal: options.signal,
      body: JSON.stringify({
        model: options.model,
        messages: options.messages,
        temperature: 0.1,
        reasoning_effort: "low",
        // GPT-OSS counts reasoning in the output limit. Leave room for it
        // without extending the caller's 2-second deadline or retrying.
        max_completion_tokens: options.maxTokens + 512,
      }),
    },
  );
  if (!response.ok)
    throw new Error(`Groq formatting failed (${response.status})`);
  const data = await response.json();
  const choice = data.choices?.[0];
  if (typeof choice?.message?.content !== "string") {
    throw new Error("Groq formatting returned no text response");
  }
  return {
    text: choice.message.content as string,
    finishReason: choice.finish_reason as string | undefined,
    usage: {
      promptTokens: data.usage?.prompt_tokens as number | undefined,
      completionTokens: data.usage?.completion_tokens as number | undefined,
    },
  };
}
