---
date: 2026-08-07
topic: イベントタップハング修正①のレビューと修正
session: 5c3c5606-c5d8-4290-800f-07c8799cba16
---

## 何をしたか

`docs/fix-event-tap-hang-instructions.md` の調査結果に基づく修正①（コールバック内 WindowServer 同期呼び出しの排除）をレビューし、レビューで見つかった重大な回帰（stuck key 回復経路の消失）を修正してコミットした。ブランチ `fix/event-tap-hang`、コミット `b251632`。

## 話の流れ

- ユーザーが修正①（`validateAndResyncKeyState` 呼び出しをコールバックから削除し、スタックキー回復を TS 側 `recheckPressedKeys` に委ねる設計）を実装済みとして提示し、レビューを依頼。
- Claude がコードを読み、**「TS 側 `recheckPressedKeys` に委ねる」という前提が成立していない**ことを指摘。この RPC は TS の `activeKeys` しか直さず、Swift 側の `pressedModifierKeys`/`pressedRegularKeys` には触れないため、`shouldConsumeKey` の判定がスタックキーを抱えたまま壊れ続ける。「ショートカットは発火するがキーが前面アプリにも素通りする」という、元の症状より気づきにくい不具合が残ると警告。
- 他に3点指摘：
  - tap 無効時の全キークリアが PTT 録音中の Fn 押しっぱなしを誤って中断させる（過去に直した不具合の再発パターン）
  - `CGEvent.tapEnable` の再有効化順序（ログ・クリアより先に置くべき）
  - dead code（`isShortcutKey` / `shortcutKeysSet`）の消し忘れ
- 良かった点（ログ出力の復旧、ロック再入なし等）も確認済みとして明示。
- 検証面でも、調査レポート§7が要求する `sample` によるスタック採取（原因仮説の実証）が飛ばされていることを指摘し、未確証のまま進めるリスクを明記。
- ユーザーが「必要な修正を実行して問題がなければコミットして」と全指摘の対応を一任。
- Claude が対応:
  1. `getStalePressedKeyCodes` と `clearAllPressedKeys` を `reconcile(extraKeyCodes:)` に統合。照合対象を「TSが申告したキー」ではなく「helper自身の pressed 状態との和集合」に変更し、Swift側 state を自己修復するようにした。
  2. tap無効時の全クリアをやめ、専用の `tapRecoveryQueue` に async で `reconcilePressedKeys()` を投げる方式に変更（OSが「離れている」と答えたキーだけ keyUp、PTT録音は継続）。
  3. `CGEvent.tapEnable` をログ・照合より前に移動。
  4. dead code削除、`emitResyncKeyEvents` を `emitSyntheticKeyUps` に置き換え。
  5. `pnpm run build:native` (release) 完了、`fix/event-tap-hang` ブランチで commit。main が default branch のため直接コミットせずブランチを切った。

## 決めたこと

- Swift側のstuck key回復は「TS側RPCに委ねて削除」ではなく、RPCハンドラ内で helper 自身の state も一緒に修復する形に変更する: TS の `recheckPressedKeys` は TS 側 `activeKeys` しか直さず、Swift側 `shouldConsumeKey` の判定材料には無関係だったため。
- tap無効時の回復処理はバックグラウンドキュー（`tapRecoveryQueue`）に async 化し、OSが実際に離れたと判定したキーだけ keyUp する: コールバック内で全クリアするとPTT録音中のFn押しっぱなしを誤って中断させる既知の不具合パターンを再発させるため。
- 修正はmainに直接コミットせず `fix/event-tap-hang` ブランチを切る: mainがdefault branchのため。

## 却下したこと

- 「TS側 recheckPressedKeys に委ねてSwift側の回復コードを削除する」という当初の実装方針: RPCが直すのはTS側のactiveKeysのみで、ショートカット消費判定に使われるSwift側stateには効かず、根本原因を治さないため却下（レビューで発覚し修正）。
- tap無効時の即時全キークリア: PTT録音中断のリスクがあるため却下し、バックグラウンドでの選択的reconcileに変更。

## 未解決 / 次にやること

- 実機確認が未実施。インストール版へ反映し、§6の診断ツールで `SwiftHelperRemake` の tap max が数十msに収まるか確認する必要がある。
- 原因仮説（イベントタップハングの真因）はコード読みベースの推測のみで、`sample <pid>` によるスタック採取での実証（調査レポート§7手順1）がまだ行われていない。秒単位のハングが解消しない場合、`AccessibilityService.swift:650` の `restorePasteboard` と `main.swift:74-83` の `AXIsProcessTrustedWithOptions`（tccd同期IPC）がmain run loopをブロックする候補として残っている。
- 修正②（修飾キーkeyDownの受け入れ、ELECOM Mouse Assistant等の外部ユーティリティ連携の本体）は未着手。①の実機効果を確認してから着手する方針。
