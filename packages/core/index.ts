/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パッケージ @qwen-code/qwen-code-core のルートのエントリーポイント。
// ビルド後は dist/index.js となり、package.json の "main" / "exports" の "." がここを指す。
// 中身は src/index.js の公開 API をすべて再エクスポート（re-export）するだけ。
// 【補足】`export * from` は「別モジュールの export を丸ごと自分の export として公開する」ESM 構文
// （Java でいうと、ファサードパッケージが内部クラスをまとめて公開するイメージ）。
// packages/cli などは `@qwen-code/qwen-code-core` と書いてここ経由で core を使う。ただし AGENTS.md の
// 規約により、cli の本番コードは値の import を定義元モジュール（例: .../utils/debugLogger.js）から行う
// （ルート経由だと core 全体が評価され、テストが重くなるため）。
export * from './src/index.js';
