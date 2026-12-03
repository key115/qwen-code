/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出力スタイル関連の型を集約する。本体の型は @qwen-code/resource
// パッケージで定義されており、ここでは再エクスポート（`export type { ... } from`）して
// core 内の他のファイルが `./types.js` から読めるようにしている。
import type { OutputStyleConfig } from '@qwen-code/resource';
export type {
  OutputStyleConfig,
  OutputStyleSource,
} from '@qwen-code/resource';

/**
 * Subset of `OutputStyleConfig` carried through the session after
 * style resolution. Used by `Config` and the assembler — avoids
 * repeating `{ name, prompt, keepCodingInstructions? }` inline.
 *
 * 日本語
 * スタイル解決後にセッション中持ち回る `OutputStyleConfig` の一部分。`Config` とアセンブラで使い、
 * `{ name, prompt, keepCodingInstructions? }` を毎回インラインで書かずに済むようにする。
 * 【補足】`Pick<T, 'a' | 'b'>` は型 T から指定したプロパティだけを取り出した新しい型を作る
 * ユーティリティ型（Java にはない、型レベルの射影）。
 */
export type ResolvedOutputStyle = Pick<
  OutputStyleConfig,
  'name' | 'prompt' | 'keepCodingInstructions'
>;
