/* eslint-disable turbo/no-undeclared-env-vars -- Opt-in script runs outside Turbo. */
// Opt-in live comparison. Fixed examples only; never reads app history or keys.
// GROQ_API_KEY=... pnpm exec tsx scripts/evaluate-dictation-formatting.ts
// Optional baseline: AMICAL_BASELINE_PROMPT=/absolute/path/to/old-formatter-prompt.ts
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, type CoreMessage } from "ai";
import { buildFormattingPrompt } from "../src/pipeline/providers/formatting/formatter-prompt";
import { extractFormattedText } from "../src/pipeline/providers/formatting/extract-formatted-text";
import { calculateFormattingMaxTokens } from "../src/pipeline/utils/latency-limits";
import { requestGroqFormatting } from "../src/pipeline/providers/formatting/groq-formatting-request";

const samples: {
  text: string;
  expected?: string;
  vocabulary?: string[];
  beforeText?: string;
}[] = [
  "精度は上げたいんだけど速さも大事だからそこのバランスを取りたいな",
  "それは違うと思うんだけどまだ決めたわけじゃないから一旦そのままにしておいて",
  "明日の会議は午後3時でお願いしますそれと資料は僕が用意するね",
  "この設定だと動かないんだよねだから前の設定に戻してからもう一度試そう",
  "今日は雨だけど明日は晴れると思うから予定はそのままでいいんじゃないかな",
  "音声入力で入力されたテキストが勝手に敬語になったりして前後の文脈が切れてしまったりとか単語が抜け落ちたりする現象がちらほらあるのでそのあたりを改善したいなと思ってます",
  "来週じゃなくて再来週の火曜日ね予算は15万円までで20万円には増やさないで",
  "このまま進めていいのかなまだ承認してないから公開はしないでほしいんだけど",
  "田中さんは確認しますって言ってたけど僕はまだ見てないんだよね",
  "ではその案でお願いしますあとで僕も見ておくねよろしくお願いします",
  "Please keep the current settings. I'll check the logs tomorrow.",
  "Can we keep version 1.5.2 and try again at 3:30?",
].map((text) => ({ text }));
samples.push(
  {
    text: "アミカルの設定はそのままにしておいて",
    // Japanese dialogue defers word correction to explicit replacement rules.
    expected: "アミカルの設定はそのままにしておいて",
    vocabulary: ["Amical"],
  },
  {
    text: "ill check tomorrow",
    expected: "I'll check tomorrow",
    beforeText: "Hello team,",
  },
);

// Long dialogue must be readable without rewriting words; also cover the
// ASCII terminal period that Whisper sometimes returns for Japanese speech.
const longDialogue =
  "こういう要望もあるからオープンクロー等の連携じゃなくてもAIとLINEを連携させるっていう需要は結構ありそうだねしかもAIモデルをローカルLLMにできればランニングコストもかからないし情報が外部に出ないみたいなことを気にする人もある程度納得してもらいやすくなるんじゃないかなAIとのLINE連携は結構ビジネスチャンスありそうだね";
for (const ending of ["", ".", "。."]) {
  samples.push({ text: longDialogue + ending });
}

async function main() {
  if (!process.env.GROQ_API_KEY)
    throw new Error("Set GROQ_API_KEY explicitly.");
  const provider = createOpenAI({
    apiKey: process.env.GROQ_API_KEY,
    baseURL: "https://api.groq.com/openai/v1",
    compatibility: "compatible",
  });
  const baselinePath = process.env.AMICAL_BASELINE_PROMPT;
  const baseline = baselinePath
    ? (await import(pathToFileURL(baselinePath).href)).buildFormattingPrompt
    : undefined;
  const results: Record<string, unknown>[] = [];
  const output =
    process.env.AMICAL_EVAL_OUTPUT ?? "/tmp/amical-formatting-eval.json";
  // Lexical match ignores sentence punctuation/spacing, but preserves decimal
  // and version separators. Questions are checked separately; inspect outputs
  // too, since these checks cannot measure naturalness or ASR accuracy.
  const content = (s: string) =>
    s.replace(/’/gu, "'").replace(/(?<!\d)\.|\.(?!\d)|[\s、。！？!?,]/gu, "");
  const save = () =>
    writeFileSync(
      output,
      JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          model: "openai/gpt-oss-20b",
          results,
        },
        null,
        2,
      ),
    );

  try {
    for (const [index, sample] of samples.entries()) {
      const { text, vocabulary, beforeText } = sample;
      // Alternate order to reduce warm-cache/order bias. Pace requests on the
      // same provider used by the app instead of consuming its rate limit in a burst.
      const variants = baseline
        ? index % 2 === 0
          ? ["baseline", "current"]
          : ["current", "baseline"]
        : ["current"];
      for (const variant of variants) {
        await new Promise((resolve) =>
          setTimeout(resolve, baseline ? 15_000 : 8_000),
        );
        const prompt = (
          variant === "baseline" ? baseline : buildFormattingPrompt
        )({
          appType: "default",
          style: "dialogue",
          vocabulary,
          beforeText,
        });
        const started = performance.now();
        const messages: CoreMessage[] = [
          { role: "system", content: prompt.systemPrompt },
          { role: "user", content: prompt.userPrompt(text) },
        ];
        const maxTokens = calculateFormattingMaxTokens(text.length);
        const signal = AbortSignal.timeout(2_000);
        const result =
          variant === "current"
            ? await requestGroqFormatting({
                apiKey: process.env.GROQ_API_KEY!,
                baseURL: "https://api.groq.com/openai/v1",
                model: "openai/gpt-oss-20b",
                messages,
                maxTokens,
                signal,
              })
            : await generateText({
                model: provider("openai/gpt-oss-20b"),
                messages,
                temperature: 0.1,
                maxTokens,
                maxRetries: 0,
                abortSignal: signal,
              });
        const elapsedMs = Math.round(performance.now() - started);
        const extracted = extractFormattedText(
          result.text,
          text,
          variant === "current"
            ? { appType: "default", style: "dialogue", vocabulary, beforeText }
            : undefined,
        );
        const row = {
          index,
          variant,
          input: text,
          output: extracted.text,
          rawResponse: result.text,
          elapsedMs,
          finishReason: result.finishReason,
          usage: result.usage,
          usedFallback: extracted.usedFallback,
          fallbackReason: extracted.reason,
          lexicalMatch:
            content(extracted.text) === content(sample.expected ?? text),
          questionMarksPreserved:
            (text.match(/[?？]/gu) ?? []).length <=
            (extracted.text.match(/[?？]/gu) ?? []).length,
          insertionBoundaryPreserved:
            !beforeText ||
            /\s$/u.test(beforeText) ||
            /^\s/u.test(extracted.text),
          commas: (extracted.text.match(/[、,]/gu) ?? []).length,
          periods: (extracted.text.match(/。/gu) ?? []).length,
        };
        results.push(row);
        save();
        console.log(
          JSON.stringify({
            index,
            variant,
            elapsedMs,
            usedFallback: row.usedFallback,
            lexicalMatch: row.lexicalMatch,
          }),
        );
      }
    }
  } finally {
    save();
  }
}

main().catch((error) => {
  // Provider errors may include organization IDs; do not echo response bodies.
  console.error(
    `Evaluation stopped: ${error.name}. Partial results were saved.`,
  );
  process.exitCode = 1;
});
