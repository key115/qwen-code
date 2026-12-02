/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Runtime entry: import after the host has initialized its configuration home.
// UI components remain in the explicit UI entry and load lazily for commands.
// 日本語訳:
// 実行時エントリー: ホストが設定ホームディレクトリを初期化した後に import すること。
// UI コンポーネントは明示的な UI エントリー側に置き、コマンド用に遅延読み込みする。
// 【補足】このファイルの役割: package.json の exports "./release-notes" の実体。
// 変更履歴（CHANGELOG）の取得・キャッシュ・パースと、/release-notes スラッシュコマンドの生成関数を公開する。
// 取得結果は設定ホーム配下にキャッシュされるため、その場所が確定する前に読み込むと誤った場所を参照する【推測】。
// `_resetChangelogSnapshotForTest` はテスト用のリセット関数（先頭の _ は内部用の慣習）。
export {
  fetchChangelog,
  fetchChangelogForLocale,
  refreshChangelog,
  getChangelogSnapshot,
  subscribeChangelog,
  loadCachedVersionEntries,
  _resetChangelogSnapshotForTest,
  findChangelogEntryForCliVersion,
  parseChangelog,
  type ChangelogSnapshot,
  type VersionEntry,
} from './src/changelog/changelogFetch.js';
export { startChangelogRefresh } from './src/changelog/changelogRefresh.js';
export {
  createReleaseNotesCommand,
  type ReleaseNotesCommandOptions,
} from './src/ui/commands/releaseNotesCommand.js';
