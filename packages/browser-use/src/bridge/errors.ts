/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use ランタイム共通のエラー型。ブリッジ（transport）や
// Playwright 層（src/playwright/*.ts）が投げ、SDK 利用者（Node REPL 上のモデルのコード）は
// `error.code` で原因を判別できる。src/core/errors.ts からも再利用される。
//
// 【補足】エラーコードの一覧（文字列リテラルのユニオン型）。例:
//   BROWSER_DISCONNECTED=拡張/Host との接続が無い、EXTENSION_VERSION_MISMATCH=三者の版不一致、
//   TAB_OWNERSHIP_CONFLICT=他クライアントが所有中のタブ、TAB_DEBUGGER_CONFLICT=タブに別のデバッガーが接続中、
//   OPERATION_TIMEOUT=期限切れ、TRANSPORT_UNAVAILABLE=ソケット接続自体が不可能。
export type RuntimeErrorCode =
  | 'BROWSER_DISCONNECTED'
  | 'DIALOG_OPEN'
  | 'EXTENSION_VERSION_MISMATCH'
  | 'INVALID_ARGUMENT'
  | 'INVALID_LOCATOR'
  | 'INPUT_BLOCKED'
  | 'LOCATOR_NOT_UNIQUE'
  | 'NOT_FOUND'
  | 'NOT_RUNNING'
  | 'OPERATION_FAILED'
  | 'OPERATION_TIMEOUT'
  | 'PERMISSION_REQUIRED'
  | 'STALE_TAB'
  | 'STALE_BROWSER_SESSION'
  | 'TAB_OWNERSHIP_CONFLICT'
  | 'TAB_DEBUGGER_CONFLICT'
  | 'TAB_NOT_GRANTED'
  | 'TRANSPORT_UNAVAILABLE'
  | 'UNKNOWN_METHOD'
  | 'UNSUPPORTED_TAB';

// 【補足】code と任意の details を持つ Error サブクラス。toJSON() を定義しているので
// JSON.stringify したときに name/code/message（と details）が出力される（標準の Error は
// message がシリアライズされない）。Node REPL の結果としてモデルに返すときに役立つ。
export class BrowserRuntimeError extends Error {
  readonly code: RuntimeErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: RuntimeErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'BrowserRuntimeError';
    this.code = code;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}
