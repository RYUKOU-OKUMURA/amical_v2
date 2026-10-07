import type { FormattingContext } from "./formatter-prompt";

type ExtractionFailureReason =
  | "malformed_tags"
  | "no_tags"
  | "empty_content"
  | "whitespace_only"
  | "content_changed";

function preservesJapaneseDialogue(
  original: string,
  formatted: string,
): boolean {
  // Keep ASCII punctuation/word spaces and numeric separators. Existing
  // question/exclamation marks must survive, but the formatter may add them.
  for (const mark of [/[?？]/gu, /[!！]/gu]) {
    if (
      (original.match(mark)?.length ?? 0) > (formatted.match(mark)?.length ?? 0)
    )
      return false;
  }
  // ponytail: Japanese dialogue permits punctuation edits only. Use the existing
  // explicit replacement dictionary for word corrections, not guessed matches.
  const normalize = (text: string) => text.trim().replace(/[、。！？!?]/gu, "");
  return normalize(original) === normalize(formatted);
}

function withInsertionSpacing(
  text: string,
  context?: FormattingContext,
): string {
  // The context builder excludes unreliable accessibility sources.
  return context?.beforeText &&
    /[a-z][,.;:!?]$/iu.test(context.beforeText) &&
    /^[a-z]/iu.test(text)
    ? ` ${text}`
    : text;
}

export type ExtractionResult = {
  text: string;
  usedFallback: boolean;
  reason?: ExtractionFailureReason;
};

function stripStructuralTagLineBreaks(text: string): string {
  return text
    .replace(/^(?:[ \t]*[\r\n]+)+/, "")
    .replace(/(?:[\r\n]+[ \t]*)+$/, "");
}

/**
 * Extract formatted text from LLM response with safety fallback.
 * If extraction fails (malformed tags, empty content, etc.), returns original text.
 */
export function extractFormattedText(
  response: string,
  originalText: string,
  context?: FormattingContext,
): ExtractionResult {
  const fallback = (reason: ExtractionFailureReason): ExtractionResult => ({
    text: withInsertionSpacing(originalText, context),
    usedFallback: true,
    reason,
  });
  const hasOpenTag = response.includes("<formatted_text>");
  const hasCloseTag = response.includes("</formatted_text>");

  if (hasOpenTag && !hasCloseTag) {
    return fallback("malformed_tags");
  }

  const match = response.match(/<formatted_text>([\s\S]*?)<\/formatted_text>/);
  if (!match) {
    return fallback("no_tags");
  }

  const extracted = match[1] ?? "";
  if (extracted.trim() === "") {
    return fallback(extracted === "" ? "empty_content" : "whitespace_only");
  }

  const text = stripStructuralTagLineBreaks(extracted);
  if (
    context?.style === "dialogue" &&
    /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(
      originalText,
    ) &&
    !preservesJapaneseDialogue(originalText, text)
  ) {
    return fallback("content_changed");
  }

  return { text: withInsertionSpacing(text, context), usedFallback: false };
}
