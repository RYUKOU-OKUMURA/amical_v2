import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleFormatter } from "../../src/pipeline/providers/formatting/openai-compatible-formatter";

afterEach(() => vi.unstubAllGlobals());

describe("OpenAI-compatible formatting requests", () => {
  it.each([
    ["https://api.groq.com/openai/v1", "openai/gpt-oss-20b", "low"],
    ["https://api.groq.com/openai/v1", "openai/gpt-oss-120b", "low"],
    ["https://api.groq.com/openai/v1", "llama-3.3-70b-versatile", undefined],
    ["https://example.com/v1", "openai/gpt-oss-20b", undefined],
  ])(
    "sets only supported reasoning options for %s %s",
    async (baseURL, model, effort) => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "test",
            object: "chat.completion",
            created: 0,
            model,
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content:
                    "<formatted_text>そのままでいいんじゃないかな。</formatted_text>",
                },
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 30,
              total_tokens: 130,
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      );
      vi.stubGlobal("fetch", fetchMock);
      const provider = new OpenAICompatibleFormatter(
        "test-key",
        baseURL,
        model,
      );
      const controller = new AbortController();

      await expect(
        provider.format({
          text: "そのままでいいんじゃないかな",
          context: { style: "dialogue" },
          signal: controller.signal,
        }),
      ).resolves.toBe("そのままでいいんじゃないかな。");

      const request = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(request.reasoning_effort).toBe(effort);
      expect(request.max_completion_tokens ?? request.max_tokens).toBe(
        effort === "low" ? 896 : 384,
      );
      if (effort === "low") {
        expect(request.temperature).toBe(0.1);
        expect(request.messages[0].role).toBe("system");
      }
      expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([429, 500])(
    "does not retry failed Groq formatting (%s)",
    async (status) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response("failure", { status }));
      vi.stubGlobal("fetch", fetchMock);
      const provider = new OpenAICompatibleFormatter(
        "test-key",
        "https://api.groq.com/openai/v1",
        "openai/gpt-oss-20b",
      );
      await expect(
        provider.format({ text: "そのままでいいよ", context: {} }),
      ).rejects.toThrow(`(${status})`);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});
