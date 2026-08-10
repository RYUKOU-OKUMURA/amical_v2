---
date: 2026-08-10
topic: 現在のGitツリーをmainへ統合しMac mini版を更新
---

## ユーザーの意図

- 現在のGitツリーにある変更を `main` へ統合する。
- その内容でこのMac miniのデスクトップアプリを最新版に更新する。
- 既存のユーザーデータは保持する。`~/Library/Application Support/Amical remake` と `~/Library/Logs/Amical remake` は削除しない。

## 実行時の条件

- ローカル再インストールは `docs/local-macos-desktop-install.md` の手順に従う。
- 正式なインストール先は `/Applications/Amical remake.app` とする。

## 状態

- `fix/event-tap-hang` の変更をローカル `main` へ fast-forward 統合した。
- Swift helper の release build とデスクトップアプリの arm64 package build、コード署名検証に成功した。
- `/Applications/Amical remake.app` を検証済みビルドへ入れ替え、ビルド出力を削除した。
- `Amical remake` と `SwiftHelperRemake` が正式なインストール先から起動することを確認した。
- ad-hoc 署名更新に伴い Accessibility の許可をリセットし、正式版への再付与後に event tap、PTT 録音、Accessibility context 取得の成功をログで確認した。
- `main` のリモート push は依頼範囲外として行っていない。
