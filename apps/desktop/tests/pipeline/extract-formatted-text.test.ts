import { describe, expect, it } from "vitest";
import { extractFormattedText } from "../../src/pipeline/providers/formatting/extract-formatted-text";

describe("extractFormattedText", () => {
  it("removes structural line breaks around formatted text", () => {
    expect(
      extractFormattedText(
        "<formatted_text>\nこれはテストです。\n</formatted_text>",
        "これはテストです",
      ),
    ).toEqual({
      text: "これはテストです。",
      usedFallback: false,
    });
  });

  it("removes CRLF structural line breaks and trailing tag indentation", () => {
    expect(
      extractFormattedText(
        "<formatted_text>\r\nこれはテストです。\r\n  </formatted_text>",
        "これはテストです",
      ).text,
    ).toBe("これはテストです。");
  });

  it("preserves intentional leading spacing for context insertion", () => {
    expect(
      extractFormattedText(
        "<formatted_text>\n 続きの文章です。\n</formatted_text>",
        "続きの文章です",
      ).text,
    ).toBe(" 続きの文章です。");
  });

  it("keeps internal paragraph breaks", () => {
    expect(
      extractFormattedText(
        "<formatted_text>\n見出し\n\n本文です。\n</formatted_text>",
        "見出し 本文です",
      ).text,
    ).toBe("見出し\n\n本文です。");
  });

  it("falls back when formatted text is only whitespace", () => {
    expect(
      extractFormattedText("<formatted_text>\n\n</formatted_text>", "元の文章"),
    ).toEqual({
      text: "元の文章",
      usedFallback: true,
      reason: "whitespace_only",
    });
  });

  it.each([
    [
      "お願いしますそれと資料は僕が用意するね",
      "お願いします、資料は僕が用意するね。",
    ],
    ["まだ迷ってるんだよね", "まだ迷っています。"],
    ["今やる？", "今やる。"],
    ["1.5秒でNew Yorkに送る", "15秒でNewYorkに送る。"],
    ["アミカルそれと資料を確認する", "Amical資料を確認する。"],
    ["アミカルアプリの設定を確認する", "Amicalの設定を確認する。"],
  ])("rejects a dialogue rewrite of %s", (original, formatted) => {
    expect(
      extractFormattedText(
        `<formatted_text>${formatted}</formatted_text>`,
        original,
        {
          appType: "default",
          style: "dialogue",
          vocabulary: ["Amical"],
        },
      ),
    ).toEqual({
      text: original,
      usedFallback: true,
      reason: "content_changed",
    });
  });

  it("allows punctuation without changing registered words", () => {
    const result = extractFormattedText(
      "<formatted_text>Amicalの設定なんだけど、このままでいいのかな？</formatted_text>",
      "Amicalの設定なんだけどこのままでいいのかな",
      { appType: "default", style: "dialogue", vocabulary: ["Amical"] },
    );
    expect(result.usedFallback).toBe(false);
    expect(result.text).toBe("Amicalの設定なんだけど、このままでいいのかな？");
  });

  it("does not apply the dialogue gate to an explicit organize style", () => {
    expect(
      extractFormattedText(
        "<formatted_text>## 今日の予定\n会議</formatted_text>",
        "今日の予定は会議",
        {
          appType: "notes",
          style: "organize",
        },
      ).usedFallback,
    ).toBe(false);
  });

  it.each([
    ["今日はいいね明日も続けよう", "今日はいいね。明日も続けよう。"],
    ["今日はいいね明日も続けよう.", "今日はいいね。明日も続けよう。"],
    ["今日はいいね明日も続けよう。.", "今日はいいね。明日も続けよう。"],
    [
      "お願いしますそれと資料は僕が用意するね",
      "お願いします。 それと資料は僕が用意するね。",
    ],
  ])(
    "accepts verified punctuation without requiring XML: %s",
    (original, formatted) => {
      const context = { appType: "default" as const, style: "dialogue" };
      for (const response of [
        formatted,
        `<formatted_text>${formatted}</formatted_text>`,
      ]) {
        expect(extractFormattedText(response, original, context)).toEqual({
          text: formatted,
          usedFallback: false,
        });
      }
    },
  );

  it.each([
    [
      "お願いしますそれと資料は僕が用意するね",
      "お願いします。資料は僕が用意するね。",
    ],
    ["今日はいいね", "今日はいいですね。"],
    [
      "設定は1.5でversion 1.5.2をexample.comに送る",
      "設定は15でversion 152をexamplecomに送る。",
    ],
    ["設定はNew Yorkに送る", "設定はNewYorkに送る。"],
    ["保存先は設定.txt", "保存先は設定txt。"],
    ["このままかな...", "このままかな。"],
    ["このままでいい？", "このままでいい。"],
    ["今日はいいね", "整形結果:今日はいいね。"],
  ])("still rejects changed content without XML: %s", (original, response) => {
    expect(
      extractFormattedText(response, original, {
        appType: "default",
        style: "dialogue",
      }),
    ).toMatchObject({ text: original, usedFallback: true });
  });

  it("keeps unverified and incomplete wrappers on the fallback path", () => {
    for (const response of [
      "今日はいいね。</formatted_text>",
      "<formatted_text>今日はいいね。",
    ])
      expect(
        extractFormattedText(response, "今日はいいね", {
          appType: "default",
          style: "dialogue",
        }).usedFallback,
      ).toBe(true);
    expect(
      extractFormattedText("Hello.", "Hello", {
        appType: "default",
        style: "dialogue",
      }).usedFallback,
    ).toBe(true);
  });

  it.each(["", "<formatted_text>", "<formatted_text> </formatted_text>"])(
    "preserves insertion spacing when formatting fails: %s",
    (response) => {
      expect(
        extractFormattedText(response, "ill check tomorrow", {
          appType: "default",
          style: "dialogue",
          beforeText: "Hello team,",
        }).text,
      ).toBe(" ill check tomorrow");
    },
  );

  it("preserves insertion spacing at a trusted English punctuation boundary", () => {
    const result = extractFormattedText(
      "<formatted_text>I'll check tomorrow.</formatted_text>",
      "ill check tomorrow",
      {
        appType: "default",
        style: "dialogue",
        beforeText: "Hello team,",
      },
    );
    expect(`Hello team,${result.text}`).toBe(
      "Hello team, I'll check tomorrow.",
    );
  });
});
