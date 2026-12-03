/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Wires `coreEvents` Output / ConsoleLog / UserFeedback channels to
 * `writeToStdout` / `writeToStderr` when there are no upstream listeners.
 * Extracted so headless entry paths (non-interactive, stream-json,
 * remote-control) can all install the same drain without importing back
 * through the TUI entry module (which would be a circular import for modules that
 * the entry module itself imports).
 */
// `coreEvents` の Output / ConsoleLog / UserFeedback に
// 既存のリスナーがなければ、`writeToStdout` / `writeToStderr` につなぐ。
// ヘッドレスの各入口（非対話、stream-json、
// リモート制御）が同じ出力処理を設定できるよう切り出す。
// TUI のエントリーモジュールを経由すると、そこから読み込まれるモジュールとの間で
// 循環インポートが生じるため。
// 【補足】背景: core パッケージは画面に直接書かず、coreEvents（イベントバス）に Output / ConsoleLog /
// UserFeedback を発行する。TUI モードでは Ink の画面がこれを購読して表示するが、ヘッドレスでは購読者が
// いないため、ここで stdout/stderr に直接書くリスナーを付ける。
// 主な呼び出し元: src/qwen.tsx、headless/headlessSession.ts、commands/skills/index.ts、app-plugins/commands.ts。

import {
  coreEvents,
  CoreEvent,
  writeToStderr,
  writeToStdout,
  type ConsoleLogPayload,
  type OutputPayload,
  type UserFeedbackPayload,
} from '@qwen-code/core';

// 【補足】処理の流れ:
//  1. 各チャネルにリスナーが 1 つも無い場合だけ、stdout/stderr へ書くリスナーを登録する
//     （既に TUI 等が購読していれば二重出力を避けるため何もしない）。
//     エラー・警告は stderr、それ以外は stdout に振り分ける。
//  2. skipUserFeedback が true ならユーザー向け通知は出さない（--list-models のように出力を汚したくない場合）。
//  3. drainBacklogs(): リスナー登録前に発行されて溜まっていたイベント（起動中の警告など）をまとめて流す。
export function initializeOutputListenersAndFlush(opts?: {
  skipUserFeedback?: boolean;
}): void {
  if (coreEvents.listenerCount(CoreEvent.Output) === 0) {
    coreEvents.on(CoreEvent.Output, (payload: OutputPayload) => {
      if (payload.isStderr) {
        writeToStderr(payload.chunk, payload.encoding);
      } else {
        writeToStdout(payload.chunk, payload.encoding);
      }
    });
  }

  if (coreEvents.listenerCount(CoreEvent.ConsoleLog) === 0) {
    coreEvents.on(CoreEvent.ConsoleLog, (payload: ConsoleLogPayload) => {
      if (payload.type === 'error' || payload.type === 'warn') {
        writeToStderr(payload.content);
      } else {
        writeToStdout(payload.content);
      }
    });
  }

  if (!opts?.skipUserFeedback) {
    if (coreEvents.listenerCount(CoreEvent.UserFeedback) === 0) {
      const ensureNewline = (message: string) =>
        message.endsWith('\n') ? message : `${message}\n`;
      coreEvents.on(CoreEvent.UserFeedback, (payload: UserFeedbackPayload) => {
        if (payload.severity === 'error' || payload.severity === 'warning') {
          writeToStderr(ensureNewline(payload.message));
        } else {
          writeToStdout(ensureNewline(payload.message));
        }
      });
    }
  }

  coreEvents.drainBacklogs();
}
