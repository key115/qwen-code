/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: レイアウト値が整数でない場合に警告ログを出す開発支援用の関数。
// 端末は整数セル単位でしか描画できないため、margin や padding に小数が渡されるとずれの原因になる。
// 呼び出し元: packages/harness/cli/src/ink/components/Box.tsx（margin / padding 等の各プロパティを検査）。
// ログは stubs/debug.ts の logForDebugging() 経由で、warn レベルとして常にログファイルに記録される。
import { logForDebugging } from './stubs/debug.js';

// 【補足】undefined（未指定）は検査対象外。name は警告メッセージに含めるプロパティ名。
export function ifNotInteger(value: number | undefined, name: string): void {
  if (value === undefined) return;
  if (Number.isInteger(value)) return;
  logForDebugging(`${name} should be an integer, got ${value}`, {
    level: 'warn',
  });
}
