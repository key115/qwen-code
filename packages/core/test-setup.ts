/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core の vitest 共通セットアップファイル。
// packages/core/vitest.config.ts の setupFiles に指定され、各テストファイルの実行前に読み込まれる。
// 開発者のシェルや CI に設定された環境変数がテストの結果を左右しないよう削除・固定し、
// 擬似 429 エラーを無効化し、Node に足りないグローバル（File）を補う。
// packages/cli/test-setup.ts にも同趣旨の処理があり、こちらは core 向けの最小版。
// 【補足】ESM の import 文は途中に書いても先に評価される（巻き上げ / hoist）。

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
// ローカルと CI でテーマ（配色）の挙動を揃えるため、NO_COLOR 環境変数を未設定にする。
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

// QWEN_RUNTIME_DIR is the OPERATOR's runtime root, and it outranks
// Storage.setRuntimeBaseDir (config/storage.ts:169). Exported on a developer
// run, any test relying on that static override alone reads and writes the
// ambient runtime root instead of its own temp dir. Deleting rather than
// pinning: tests that want the variable set it in-body.
//
// 日本語
// QWEN_RUNTIME_DIR は運用者（OPERATOR）のランタイムルートであり、Storage.setRuntimeBaseDir
// （config/storage.ts:169）による指定より優先される。開発者の環境で export されていると、
// その静的な上書きだけに頼るテストは、自分の一時ディレクトリではなく実環境のランタイムルートを
// 読み書きしてしまう。固定値にせず削除する理由: 値が必要なテストは本体内で自分で設定するため。
delete process.env['QWEN_RUNTIME_DIR'];

import { EXTRACT_NOOP_SKIP_TURNS_ENV } from './src/memory/extract-cadence.js';
import { setSimulate429 } from './src/utils/testUtils.js';

// The extraction-cadence experiment is default-off and its gate reads
// process.env on every call, so an ambient export would switch it on for every
// suite that schedules an extraction — the default-behaviour assertions then
// fail wholesale rather than the experiment's own cases measuring it. Deleting
// rather than pinning: tests that exercise the experiment stub the variable
// in-body.
//
// 日本語
// 抽出頻度（extraction-cadence）の実験機能はデフォルト無効で、そのゲートは呼ばれるたびに
// process.env を読む。そのため環境に export されていると、抽出をスケジュールするすべてのスイートで
// 有効になってしまい、実験自身のテストがそれを測るのではなく、デフォルト動作のアサーションが
// 軒並み失敗する。固定せず削除する理由: 実験を検証するテストは本体内で変数をスタブするため。
// 【補足】「抽出」は会話からメモリ（記憶）を抽出する処理（src/memory/）のこと。
delete process.env[EXTRACT_NOOP_SKIP_TURNS_ENV];

// Avoid writing per-session debug log files during tests.
// Unit tests can opt-in by overriding this env var.
//
// 日本語
// テスト中にセッションごとのデバッグログファイルを書き出さないようにする。
// ユニットテストは、この環境変数を上書きすれば有効にできる。
if (process.env['QWEN_DEBUG_LOG_FILE'] === undefined) {
  process.env['QWEN_DEBUG_LOG_FILE'] = '0';
}

// Disable 429 simulation globally for all tests
// すべてのテストで、429（レート制限）エラーの擬似発生を一括で無効にする。
// 【補足】src/utils/testUtils.ts のモジュール内状態を初期化する。擬似 429 を使いたいテストは
// 自分で setSimulate429(true, ...) を呼ぶ。
setSimulate429(false);

// Model limits and modalities come from the regex tables unless a test opts
// into the models.dev catalog.
// モデルのトークン上限や対応モダリティは、テストが models.dev カタログを明示的に有効化しない限り、
// 組み込みの正規表現テーブルから決める。
// 【補足】外部カタログの内容で結果が変わらないよう 'off' に固定し、テストを決定的にする。
process.env['QWEN_CODE_MODELS_DEV'] = 'off';

// Keep managed auto-memory test fixtures under per-test temp project roots.
// 自動メモリ（auto-memory）のテスト用データを、テストごとの一時プロジェクトルート配下に置くようにする。
// 【補足】未設定時だけ '1' にする。これでメモリがユーザーのホームではなくプロジェクト側に保存され、
// テスト間・実環境との混入を防ぐ【推測】。
if (process.env['QWEN_CODE_MEMORY_LOCAL'] === undefined) {
  process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
}

// Some dependencies (e.g., undici) expect a global File constructor in Node.
// Provide a minimal shim for test environment if missing.
//
// 日本語
// 一部の依存ライブラリ（undici など）は Node にグローバルな File コンストラクタがあることを前提とする。
// テスト環境に無ければ最小限の代替実装（shim）を用意する。
// 【補足】`as unknown as {...}` は型を一度 unknown に落としてから別の型と見なす二段キャスト。
// globalThis の型定義に File が無いため、型チェックを通す目的で使っている（実行時の変換はない）。
if (typeof (globalThis as unknown as { File?: unknown }).File === 'undefined') {
  (globalThis as unknown as { File: unknown }).File = class {} as unknown;
}
