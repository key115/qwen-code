/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フックランナー（functionHookRunner.ts / httpHookRunner.ts / promptHookRunner.ts）が
// 「タイムアウト」と「中断（キャンセル）」を instanceof で区別するための専用エラークラスを定義する。
// 区別が必要なのは、ユーザーへの案内（timeout 設定を増やすべきか、単に取り消されたのか）が異なるため。

/**
 * A hook ran past its own configured timeout. Never used for a caller abort:
 * a runner that sees this error reports the `timeout` outcome, which tells the
 * user to raise `timeout`, not that someone cancelled the hook.
 *
 * 日本語
 * フックが自身に設定されたタイムアウトを超えて実行された。呼び出し側による中断には決して使わない:
 * このエラーを受け取ったランナーは `timeout` という結果を報告し、それはユーザーに「誰かがフックを
 * キャンセルした」ではなく「`timeout` 設定を増やすべき」と伝える意味を持つため。
 * 【補足】name を設定しているのは、ログやスタックトレースでクラス名が分かるようにするため。
 */
export class HookTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HookTimeoutError';
  }
}

/** The caller's AbortSignal fired while the hook was running. （フックの実行中に、呼び出し側の中断シグナル（AbortSignal）が発火した） */
export class HookAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HookAbortError';
  }
}
