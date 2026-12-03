/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core 側が発行する「ユーザーへのフィードバック」イベント
// （coreEvents の CoreEvent.UserFeedback）を購読し、TUI の履歴にエラー/警告/情報メッセージとして表示するフック。
// core はUIを知らないため、表示したいメッセージをイベントとして投げ、CLI 側がこのフックで受け取る（疎結合）。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useFeedbackEvents({ addItem })。

import { useEffect } from 'react';
import {
  CoreEvent,
  coreEvents,
  runLogger,
  type UserFeedbackPayload,
} from '@qwen-code/core';
import { type HistoryItemInfo, MessageType } from '../types.js';

// 【補足】addItem は履歴に 1 件追加する関数（useHistoryManager の addItem）。
export interface UseFeedbackEventsParams {
  addItem: (
    item: { type: MessageType; text: string } | HistoryItemInfo,
    timestamp: number,
  ) => void;
}

/**
 * Routes UserFeedback core events into the history manager. Each event becomes
 * a single history item with the appropriate severity. Errors with an attached
 * `error` object are also dropped into the debug log.
 *
 * Hook lifecycle feedback (start/end/system-message) is now surfaced via the
 * attachment pipeline in useLocalTuiSessionOrchestrator.
 *
 * `coreEvents.drainBacklogs()` flushes any events that fired before this
 * component mounted (e.g. during startup).
 */
// コアの UserFeedback イベントを履歴マネージャーに渡す。
// 各イベントは重大度に応じた履歴項目 1 件になり、error オブジェクトを伴うエラーはデバッグログにも記録する。
// フックの開始、終了、システムメッセージの通知は現在、useLocalTuiSessionOrchestrator の添付データ処理を経由して表示する。
// coreEvents.drainBacklogs() は起動中など、このコンポーネントのマウント前に発生したイベントを送り出す。
export function useFeedbackEvents({ addItem }: UseFeedbackEventsParams): void {
  // 【補足】useEffect はマウント時に購読を登録し、return した関数でアンマウント時（または addItem 変更時）に解除する。
  // 解除しないとリスナーが残り、同じメッセージが二重に表示される・メモリリークになる。
  useEffect(() => {
    const handleUserFeedback = (payload: UserFeedbackPayload) => {
      let type: MessageType;
      switch (payload.severity) {
        case 'error':
          type = MessageType.ERROR;
          break;
        case 'warning':
          type = MessageType.WARNING;
          break;
        case 'info':
          type = MessageType.INFO;
          break;
        // 【補足】想定外の severity はプログラムの不具合なので、黙って無視せず例外にして気づけるようにしている。
        default:
          throw new Error(
            `Unexpected severity for user feedback: ${payload.severity}`,
          );
      }

      addItem(
        {
          type,
          text: payload.message,
          // 【補足】条件付きでプロパティを足すスプレッド構文。omitFromTranscript が真なら
          // 画面には出すが会話記録（transcript）には残さない指定を付ける。
          ...(payload.omitFromTranscript
            ? { omitFromTranscript: true }
            : {}),
        },
        Date.now(),
      );

      if (payload.error) {
        runLogger.warn(
          `[Feedback Details for "${payload.message}"]`,
          payload.error,
        );
      }
    };

    coreEvents.on(CoreEvent.UserFeedback, handleUserFeedback);

    // Flush any messages that happened during startup before this component
    // mounted.
    // このコンポーネントのマウント前に起動処理で発生したメッセージを送り出す。
    coreEvents.drainBacklogs();

    return () => {
      coreEvents.off(CoreEvent.UserFeedback, handleUserFeedback);
    };
  }, [addItem]);
}
