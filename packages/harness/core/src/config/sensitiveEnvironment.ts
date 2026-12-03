/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Variable names a product never lets reach child shells. Core strips them from
 * hook subprocesses unconditionally, so a product cannot lose the guarantee by
 * leaving a setting unset.
 *
 * 日本語
 * 製品（product）が子シェルに決して渡さない環境変数名の一覧。core はフック（hook）の
 * サブプロセスからこれらを無条件に取り除くため、製品側が設定を書き忘れても
 * この保証が失われることはない。
 *
 * 【補足】このファイルの役割: API キーなど秘密情報を含む環境変数が、ユーザー定義フックの
 * シェルコマンドに漏れるのを防ぐためのレジストリ（モジュール単位のグローバル状態）。
 * - 登録: 製品側が core の公開 API（packages/harness/core/src/index.ts で export）経由で
 *   registerSensitiveEnvironmentVariables() を呼ぶ
 * - 参照: packages/harness/core/src/hooks/hookRunner.ts が子プロセスの env を組み立てる際に
 *   getSensitiveEnvironmentVariables() を呼び、大文字化して照合・除外する
 * `let` で宣言したモジュール変数は Java の static フィールドに近い（モジュールはプロセス内で 1 回だけ評価される）。
 */
let productSensitiveEnvironmentVariableNames: readonly string[] = [];

/** Registers the product's sensitive names; replaces any previous list. （製品の機密変数名を登録する。以前のリストは置き換える） */
// 【補足】`[...names]` でコピーを保持するので、呼び出し元が後で配列を変更しても影響しない（防御的コピー）。
export function registerSensitiveEnvironmentVariables(
  names: readonly string[],
): void {
  productSensitiveEnvironmentVariableNames = [...names];
}

export function getSensitiveEnvironmentVariables(): readonly string[] {
  return productSensitiveEnvironmentVariableNames;
}
