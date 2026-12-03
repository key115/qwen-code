/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 把本会话的 hook 事件转成会话出站通知（`hookStarted` / `hookProgress` / `hookResponse`）。
 *
 * 只产语义事件、不构造帧：subtype、`uuid`、`session_id` 与蛇形字段名都归宿主。
 * 必须用带 sessionId 的会话级订阅：hookEvents 是进程级单例，不过滤会转发别的会话的 hook。
 *
 * 日本語
 * このセッションのフック（hook）イベントを、セッションの送信用通知
 * （`hookStarted` / `hookProgress` / `hookResponse`）に変換する。
 *
 * 意味的なイベントを生成するだけで、フレームは組み立てない: subtype、`uuid`、`session_id`、
 * スネークケースのフィールド名はすべてホスト側の責務。
 * sessionId 付きのセッション単位の購読を必ず使うこと: hookEvents はプロセス全体のシングルトンなので、
 * フィルタしないと他のセッションのフックまで転送してしまう。
 */
// 【補足】このファイルの役割: core の hookEvents（ユーザー設定のフック実行の開始・進捗・応答）を
// ThreadNotice（contract/hostContext.ts）としてホストへ流す購読処理。
// 呼び出し元は thread-session/threadSession.ts（stream-json 系の初期化時に attachSessionHookEvents()）。

import { hookEvents } from '@qwen-code/core';
import type { ThreadNotice } from '../contract/hostContext.js';

export interface SessionHookEventsParams {
  readonly sessionId: string;
  readonly emitNotice: (notice: ThreadNotice) => void;
}

/** 挂上本会话的 hook 事件订阅，返回退订函数。 （このセッションのフックイベントの購読を登録し、購読解除関数を返す。） */
export function attachSessionHookEvents(
  params: SessionHookEventsParams,
): () => void {
  const { emitNotice, sessionId } = params;

  // 必须会话级订阅：不过滤的 on* 会把别的会话的 hook 转发出去；
  // 过滤在 HookEventEmitter 内部完成，不手写 payload.sessionId 比对。
  // セッション単位の購読が必須: フィルタしない on* は他のセッションのフックまで転送してしまう。
  // フィルタは HookEventEmitter の内部で行うので、payload.sessionId の比較を自前で書かない。
  const unsubscribeStarted = hookEvents.onSessionStarted(sessionId, (p) => {
    emitNotice({ kind: 'hookStarted', payload: p });
  });

  const unsubscribeProgress = hookEvents.onSessionProgress(sessionId, (p) => {
    emitNotice({ kind: 'hookProgress', payload: p });
  });

  const unsubscribeResponse = hookEvents.onSessionResponse(sessionId, (p) => {
    emitNotice({ kind: 'hookResponse', payload: p });
  });

  // 【補足】戻り値は 3 つの購読をまとめて解除するクロージャ。呼び出し側はセッション終了時に呼ぶ。
  return () => {
    unsubscribeStarted();
    unsubscribeProgress();
    unsubscribeResponse();
  };
}
