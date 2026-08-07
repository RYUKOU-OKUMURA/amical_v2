# イベントタップのハングと外部ユーティリティ連携の不具合 調査レポート

調査日: 2026-08-07
対象: `packages/native-helpers/swift-helper`（macOS ネイティブヘルパー）
調査時のアプリ: `/Applications/Amical remake.app`（インストール版）

---

## 0. 3行サマリ

1. **Amical の Swift ヘルパーのイベントタップが間欠的にハングし、macOS 全体のキーイベント経路を詰まらせている。**（最大 63 秒コールバックから戻らない。実測済み）
2. その結果、ELECOM Mouse Assistant がマウスボタンに割り当てたキー送出が届かなくなっていた。**Mouse Assistant 側は正常。**
3. 別件として、Amical は**修飾キーの keyDown を破棄する**設計のため、そもそも外部ユーティリティからのショートカット起動ができない。

---

## 1. きっかけとなった症状

ユーザーは HHKB + ELECOM トラックボール（HUGE PLUS / M-HT1MR）を使用。
ELECOM Mouse Assistant 6 でマウスボタンにショートカットキーを割り当てても、Amical の音声入力が起動しない、という相談から調査を開始した。

調査中に症状が拡大し、最終的に以下の状態になった。

- マウスのスクロール・ポインタ移動は正常
- **マウスボタンに割り当てたキー送出（マクロ）が一切効かない**（ブラウザでタブ切り替えすら起きない）
- 物理キーボードからの入力は概ね正常（ここが判断を難しくした）

---

## 2. 確定した事実（実測）

### 2.1 イベントタップの状態

`CGGetEventTapList()` でシステム上のアクティブなイベントタップを直接列挙した（後述の診断ツール参照）。

**計測1（Amical 稼働中、pid 66440）— 8秒間隔で2回**

| 回 | プロセス | 位置 | min | avg | max |
|---|---|---|---|---|---|
| 1 | SwiftHelperRemake | SESSION | 49,039,764 µs | 113,994,512 µs | 114,016,776 µs |
| 2 | SwiftHelperRemake | SESSION | 113,994,512 µs | 123,187,776 µs | 123,293,600 µs |
| 1 | MouseAssistant | HID | 67 µs | 2,745 µs | 1,733,801 µs |
| 2 | MouseAssistant | HID | 100 µs | 1,308 µs | 3,607,910 µs |

8 秒の実時間経過に対してレイテンシが約 9.3 秒増加している。
→ **コールバックに入ったまま戻っていない（ハング）**ことを示す。

**計測2（Amical 終了後）**

| プロセス | 位置 | min | avg | max |
|---|---|---|---|---|
| MouseAssistant | HID | 65 µs | 504,398 µs | 530,924 µs |

Amical のタップは消滅。

**計測3（Amical 再起動後、pid 51091）**

| プロセス | 位置 | min | avg | max |
|---|---|---|---|---|
| SwiftHelperRemake | SESSION | 81 µs | 16,703,589 µs | 63,216,576 µs |
| MouseAssistant | HID | 55 µs | 2,056,604 µs | 19,166,410 µs |

min が 81 µs であることから、**常時ハングではなく間欠的**。
また Amical 復帰後に MouseAssistant 側のレイテンシも平均 1.3 ms → 2 秒へ悪化している。

### 2.2 ELECOM Mouse Assistant 側の仕様（バイナリ解析で確認）

`/Applications/MouseAssistant.app/Contents/MacOS/MouseAssistant` を `nm` / `otool` で確認（x86_64・arm64 両スライス）。

- キー送出は `CGEventCreateKeyboardEvent` + `CGEventSetFlags` + **`CGEventPost(kCGSessionEventTap)`**（arm64 で `mov w0, #0x1` を全呼び出し箇所で確認）
- `CGEventSetType` はマウス種別（1/3/5）にしか使用しておらず、**`flagsChanged`(12) イベントを一切送出しない**
- `eventSourceUserData` に `0x4d416576656e54`（"MAevenT"）を設定（Amical の `SELF_GENERATED_EVENT_TAG` = `0x414D4943414C5048` とは別値なので、Amical の自己生成除外には引っかからない）
- イベントタップは **HID 位置**（Amical は SESSION 位置）
- 割り当て可能キー一覧に **Fn は存在しない**（`KB_F1`〜`KB_F24`、`KB_LCtrl`、`KB_LGUI` 等はある）
- TCC 権限は正常（`kTCCServiceAccessibility` / `kTCCServicePostEvent` / `kTCCServiceListenEvent` すべて `authValue=2`＝許可）

### 2.3 因果関係

Mouse Assistant は合成キーを `kCGSessionEventTap` に投入する。
Amical のタップは同じセッションタップ地点に `.headInsertEventTap` で登録されている（[main.swift:45-52](../packages/native-helpers/swift-helper/Sources/SwiftHelper/main.swift#L45-L52)）。

→ **投入されたイベントは必ずハングした Amical のタップを最初に通る。**
→ ヘルパーのランループがコールバック内で停止しているため、イベントが処理されず消える。

物理キーボードが生き残るのは、macOS がタイムアウトしたタップを実イベントの流れから迂回させるため。一方「タップ地点へ直接投入される」合成イベントは迂回対象にならない。スクロールはキー送出を経由しないため無傷。

---

## 3. 推定原因（コード読みによる。スタック採取での確証は未取得）

### 3.1 本命: イベントタップコールバック内からの WindowServer 同期呼び出し

[ShortcutManager.swift:125-127](../packages/native-helpers/swift-helper/Sources/SwiftHelper/ShortcutManager.swift#L125-L127) と [ShortcutManager.swift:135](../packages/native-helpers/swift-helper/Sources/SwiftHelper/ShortcutManager.swift#L135):

```swift
private func isKeyActuallyPressed(_ keyCode: CGKeyCode) -> Bool {
    return CGEventSource.keyState(.hidSystemState, key: keyCode)
}
// ...
let flags = CGEventSource.flagsState(.combinedSessionState)
```

これらは `validateAndResyncKeyState()` 経由で、**イベントタップのコールバック内から**呼ばれている
（[EventTapHandler.swift:49](../packages/native-helpers/swift-helper/Sources/SwiftHelper/EventTapHandler.swift#L49) と [EventTapHandler.swift:95](../packages/native-helpers/swift-helper/Sources/SwiftHelper/EventTapHandler.swift#L95)）。

`CGEventSource.keyState` / `flagsState` は WindowServer への同期問い合わせである。WindowServer 側はそのコールバックが戻るのを待っている最中なので、相互待ちが成立し得る。

**この経路が走る条件**: `ShortcutManager.isShortcutKey(keyCode)` が真のとき。
現在のユーザー設定では Fn(63) / 右Shift(60) / 左Shift(56) / 左Ctrl(59) / V(9) / 左Cmd(55) / A(0) が該当し、日常的に踏み続ける。

### 3.2 問題を隠している要因

[EventTapHandler.swift:113-118](../packages/native-helpers/swift-helper/Sources/SwiftHelper/EventTapHandler.swift#L113-L118) がタイムアウト時に無条件でタップを再有効化している。

```swift
private func handleTapDisabledEvent(_ helper: SwiftHelper) {
    if let tap = helper.eventTap {
        CGEvent.tapEnable(tap: tap, enable: true)
    }
}
```

ログも出さずに再有効化するため、「直ったように見えてまた壊れる」形で問題が表面化しない。実際、アプリログ（`~/Library/Logs/Amical remake/amical.log`）にはタップ無効化の記録が一切残っていなかった。

### 3.3 除外した仮説

- **stdout 書き込みのブロック** → [StdoutWriter.swift:10](../packages/native-helpers/swift-helper/Sources/SwiftHelper/StdoutWriter.swift#L10) が `queue.async` なので、コールバックはブロックしない。除外。
- **TCC 権限の失効** → tccd ログで全許可を確認済み。除外。
- **Mouse Assistant の設定破損** → 設定 JSON（`~/Library/Application Support/jp.co.ELECOM/MouseAssistant/`）を精査し、マクロ 6 件・サブモードボタン 12 件・CPI 設定すべて健在を確認。除外。
- **タップ位置の不一致** → 双方ともセッションタップ地点を経由するため問題なし。除外。

---

## 4. 修正方針

### 修正① イベントタップのハング【最優先・単独で価値あり】

これはマウス連携に限らず、**Amical 起動中は常に他アプリのキー入力を巻き込むリスク**がある。

- `CGEventSource.keyState` / `flagsState` の呼び出しをコールバック内から排除する。
  - TS 側は既に 10 秒周期で `recheckPressedKeys` RPC を投げて同じ照合を行っている
    （[shortcut-manager.ts:99-144](../apps/desktop/src/main/managers/shortcut-manager.ts#L99-L144)、[shortcut-manager.ts:206-214](../apps/desktop/src/main/managers/shortcut-manager.ts#L206-L214)）。
    コールバック内の同期チェックは削除できる可能性が高い。
  - 残す場合も、コールバックからは外し非同期に実行して結果を後から反映する形にする。
- `handleTapDisabledEvent` を、無条件再有効化ではなく「ログ出力 + 追跡中のキー状態リセット + 再有効化」に変更する。タイムアウトが起きた事実がログに残るようにする。
- 回帰確認は診断ツール（§6）でレイテンシを見る。`max` が数十ミリ秒を超えないこと。

**注意**: ハングした瞬間のスタックは未採取。着手前に再現させて `sample <pid>` を取り、3.1 を確証してから直すのが望ましい。プロセスが終了するとタップ情報も消えるので、ハング中に採取すること。

### 修正② 修飾キーの keyDown を受け付ける【外部ユーティリティ連携の本体】

現状 [EventTapHandler.swift:36-38](../packages/native-helpers/swift-helper/Sources/SwiftHelper/EventTapHandler.swift#L36-L38) で、修飾キーのキーコードが keyDown/keyUp で来たら無条件に破棄している。

```swift
if isModifierKeyCode(Int(keyCode)) {
    return false
}
```

修飾キーの押下状態は `handleFlagsChangedEvent` 経由でしか `ShortcutManager` に入らない。
一方 Mouse Assistant は「Down KB_LCtrl」を **keyDown(keycode 59)** として送るため（§2.2）、Amical に届く前に捨てられる。結果として、修飾キーを含む組み合わせは何を設定しても外部ユーティリティから起動できない。

- **実ハードの修飾キーは必ず `flagsChanged` で来る**ため、`keyDown` で届く修飾キーは合成イベントと断定できる。
- したがって、修飾キーの keyDown/keyUp を「押下/解放」として `ShortcutManager.setModifierKey()` に反映しても、既存の Fn 誤検知対策（[ShortcutManager.swift:21-29](../packages/native-helpers/swift-helper/Sources/SwiftHelper/ShortcutManager.swift#L21-L29) のコメント参照）は壊れない。
- 左右の区別に注意。ELECOM は `KB_LCtrl` / `KB_RCtrl` を区別して送るので、キーコードをそのまま使えばよい。

### 修正③ Fn 依存のデフォルト設定【要検討・今回は対応不要かもしれない】

デフォルトの録音ショートカットが Fn 前提になっている（[app-settings.ts:39-50](../apps/desktop/src/db/app-settings.ts#L39-L50)）。

```
pushToTalk: [MAC_KEYCODES.FN]                        // Fn 単体
toggleRecording: [MAC_KEYCODES.FN, MAC_KEYCODES.SPACE]
```

macOS の `maskSecondaryFn` は実質的に合成不可能で、外部ユーティリティのキーリストにも Fn は存在しない。
**Fn を含むショートカットは、いかなる外部デバイス・ユーティリティからも起動できない**という制約がある。
複数のショートカット候補を持てるようにする案（`number[]` → `number[][]`）も検討されたが、DB マイグレーション・検証ロジック・設定 UI・ネイティブ同期まで波及するため、今回は見送り。

### 修正外（ユーザー側の設定作業）

Mouse Assistant のボタン 6/7 に割り当てられた「左/右の操作スペースに移動」は、**Ctrl+Tab / Shift+Ctrl+Tab** を送っている（設定 JSON のマクロ定義で確認）。
一方 macOS がスペース移動に使うのは **Ctrl+← / Ctrl+→**（`com.apple.symbolichotkeys` の 79/81 番、keycode 123/124 + Control、いずれも有効）。
修正①でキーが届くようになってもスペース移動にはならない。ユーザー側で「同時押し: Control+←」「同時押し: Control+→」に設定し直す必要がある。Amical のコード変更とは無関係。

---

## 5. 現在の状態（2026-08-07 時点）

- コードは未修正。`git status` はクリーン。
- Amical（インストール版）は稼働中で、**ハングは継続して発生している**。
- Mouse Assistant のマウスボタンからのキー送出は届いていない。
- ユーザー環境の Amical のショートカット設定:
  - pushToTalk: `[63]`（Fn）
  - toggleRecording: `[63, 60]`（Fn + 右Shift）
  - pasteLastTranscript: `[56, 59, 9]`（左Shift + 左Ctrl + V）
  - newNote: `[59, 55, 0]`（左Ctrl + 左Cmd + A）

---

## 6. 診断ツール

イベントタップのレイテンシを見れば、ハングしているかを数秒で判定できる。TCC 権限は不要。

```c
// taplist.c  —  clang -o taplist taplist.c -framework ApplicationServices
#include <ApplicationServices/ApplicationServices.h>
#include <libproc.h>
#include <stdio.h>
int main(void) {
    uint32_t count = 0; CGEventTapInformation taps[128];
    if (CGGetEventTapList(128, taps, &count) != kCGErrorSuccess) return 1;
    for (uint32_t i = 0; i < count; i++) {
        char name[PROC_PIDPATHINFO_MAXSIZE] = "?";
        proc_name(taps[i].tappingProcess, name, sizeof(name));
        if (taps[i].tapPoint == 2 || taps[i].options != 0) continue;  // active taps only
        printf("%-6d %-22s %-8s enabled=%-4s min=%.0f avg=%.0f max=%.0f us\n",
               taps[i].tappingProcess, name,
               taps[i].tapPoint == 0 ? "HID" : "SESSION",
               taps[i].enabled ? "YES" : "NO",
               taps[i].minUsecLatency, taps[i].avgUsecLatency, taps[i].maxUsecLatency);
    }
    return 0;
}
```

判定基準:

- 正常なら `SwiftHelperRemake` の `max` は数ミリ秒以内に収まるはず。
- 秒単位の値が出ていればハングしている。
- 8 秒ほど間隔をあけて 2 回実行し、値が実時間と同じペースで増えていれば「今まさにコールバックから戻っていない」状態。
- ハング中に `sample <pid>` を実行すればスタックが取れる（プロセスが死ぬと採取不能）。

---

## 7. 次のアクション

1. ハングを再現させ、`sample` でスタックを採取して §3.1 を確証する
2. 修正①（コールバック内の同期呼び出し排除 + タイムアウト時のログ/状態リセット）
3. 診断ツールでレイテンシが正常域に戻ることを確認
4. 修正②（修飾キー keyDown の受け入れ）
5. Mouse Assistant からマクロを送って実機で起動確認（テストや単体検証だけで完了としないこと）
