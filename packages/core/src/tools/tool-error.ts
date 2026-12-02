/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行の確認段階（getConfirmationDetails()）から
// 「構造化されたエラー種別（ToolErrorType）」付きで例外を投げるための専用エラークラスを定義する。
// - ToolErrorType 自体は ../utils/tool-error-type.ts で定義され、ここで再 export している。
// - priorReadEnforcement.ts が StructuredToolError を再 export しており、shell.ts や
//   goals/goal-tools.ts はそちら経由で import して throw / instanceof 判定に使う。
// - 受け取る側は packages/core/src/core/coreToolScheduler.ts で、例外の errorType
//   フィールドを読んでツール応答のエラーコードに反映する。

import { ToolErrorType } from '../utils/tool-error-type.js';

export { ToolErrorType };

/**
 * Error thrown by `getConfirmationDetails()` when it needs to surface
 * a structured `ToolErrorType` to the scheduler instead of letting
 * the throw collapse into a generic `UNHANDLED_EXCEPTION`. Originally
 * introduced for prior-read enforcement
 * but now also carries other content-derived `calculateEdit` errors
 * — `EDIT_NO_OCCURRENCE_FOUND`, `EDIT_EXPECTED_OCCURRENCE_MISMATCH`,
 * `EDIT_NO_CHANGE`, `ATTEMPT_TO_CREATE_EXISTING_FILE` — through the
 * confirmation path so they keep their proper error code instead of
 * being reported as "unhandled exception".
 *
 * Caught by `coreToolScheduler` via the `errorType` instance field.
 *
 * Naming note: kept generic (`StructuredToolError`) rather than
 * `PriorReadEnforcementError` so the name matches the broader set of
 * `ToolErrorType` values it actually carries — an oncall engineer
 * seeing this in a log paired with `edit_no_occurrence_found` should
 * not have to wonder what prior-read has to do with it.
 *
 * 日本語
 * `getConfirmationDetails()` が、例外を汎用の `UNHANDLED_EXCEPTION` に潰させずに
 * 構造化された `ToolErrorType` をスケジューラーへ伝えたいときに投げるエラー。
 * もともとは「事前読み取りの強制（prior-read enforcement: ファイルを読まずに編集させない仕組み）」
 * のために導入されたが、現在は内容に由来する他の `calculateEdit` のエラー
 * — `EDIT_NO_OCCURRENCE_FOUND`、`EDIT_EXPECTED_OCCURRENCE_MISMATCH`、
 * `EDIT_NO_CHANGE`、`ATTEMPT_TO_CREATE_EXISTING_FILE` — も確認経路に乗せて運び、
 * 「unhandled exception」と報告されずに正しいエラーコードを保てるようにしている。
 *
 * `coreToolScheduler` がインスタンスフィールド `errorType` を見て捕捉する。
 *
 * 命名について: `PriorReadEnforcementError` ではなく汎用的な名前（`StructuredToolError`）に
 * しているのは、実際に運ぶ `ToolErrorType` の値の広い範囲に名前を合わせるため。
 * ログで `edit_no_occurrence_found` と並んでこれを見たオンコール担当者が、
 * prior-read と何の関係があるのかと悩まずに済むようにしている。
 *
 * 【補足】`readonly errorType: ToolErrorType` はコンストラクター引数に修飾子を付けた
 * 「パラメータプロパティ」という TypeScript 構文で、宣言とフィールド代入を同時に行う
 * （Java でフィールド宣言 + this.errorType = errorType を書くのと同等）。
 * `override readonly name` は Error.name を上書きし、ログ上でクラス名を判別できるようにする。
 */
export class StructuredToolError extends Error {
  override readonly name = 'StructuredToolError';
  constructor(
    message: string,
    readonly errorType: ToolErrorType,
  ) {
    super(message);
  }
}
