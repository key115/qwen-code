/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { checkExhaustive } from '@qwen-code/core';
import type {
  SessionChange,
  SessionEvent,
  SessionMessageState,
  SessionPort,
  SessionRestoreState,
} from './sessionPort.js';

// 【補足】このファイルの役割: SessionPort.observe() の仕組みを同一プロセス内で実装する
// 「メッセージチャネル」を作る。実行（LLM 呼び出し）側から届く SessionEvent を applyEvent() で
// 受け取り、表示用のメッセージ状態（SessionMessageState: ストリーミング途中のテキスト、
// 送信中フラグ、アクティビティ状態など）を更新して、購読者へ順番どおりに配信する。
// 呼び出し元: packages/harness/cli/src/ui/session/localTuiSessionAdapter.ts（LocalTuiSessionAdapter の messages フィールド）。

/** In-process message facts and ordered observations; no transport or execution. */
// 同一プロセス内のメッセージ状態と順序付きの観測結果。通信や実行は行わない。
export interface SessionMessageChannel {
  applyEvent: (event: SessionEvent) => void;
  restore: (state: SessionRestoreState) => void;
  observe: SessionPort['observe'];
}

// 【補足】クロージャ（関数内の変数 state・listeners を内側の関数が保持する仕組み）で
// 状態を隠蔽したオブジェクトを返すファクトリ関数。Java ならフィールドを private にした
// クラスに相当する。
export function createSessionMessageChannel(
  initialState: SessionRestoreState,
): SessionMessageChannel {
  let state: SessionMessageState = {
    ...initialState,
    pendingThinkingText: '',
    isSending: false,
  };
  const listeners = new Set<(change: SessionChange) => void>();
  // Only serializes observation delivery; it is not an execution/input queue.
  // 順番に処理するのは観測結果の配信だけ。実行や入力のキューとしては使わない。
  const notifications: Array<{
    change: SessionChange;
    recipients: Array<(change: SessionChange) => void>;
  }> = [];
  let publishing = false;

  // 【補足】配信は再入（リスナーの中から applyEvent が呼ばれる）しても順序が崩れないよう、
  // キューに積んでから publishing フラグで 1 つのループだけが取り出して配る。
  // 受信者は積んだ時点のリスナー一覧に固定し、その後に解除されたリスナーには送らない。
  // `notifications.shift()!` の `!` は「null/undefined ではない」と型チェッカーに伝える非 null アサーション。
  const broadcast = (change: SessionChange) => {
    notifications.push({ change, recipients: [...listeners] });
    if (publishing) return;
    publishing = true;
    try {
      while (notifications.length > 0) {
        const notification = notifications.shift()!;
        for (const recipient of notification.recipients) {
          if (listeners.has(recipient)) recipient(notification.change);
        }
      }
    } finally {
      publishing = false;
    }
  };

  // 【補足】イベントの種類ごとに状態を更新してから配信する。状態はイミュータブルに扱い
  // （`{ ...state, ... }` で新オブジェクトを作る）、既存の状態オブジェクトを書き換えない。
  //   - send_started: 送信中にして思考テキストをクリア
  //   - assistant_stream: 差分（delta）をストリーミング中のテキスト／思考テキストに追記
  //   - assistant_message / status(idle) / interrupted / error: 途中テキストをクリア
  // default の checkExhaustive() は、SessionEvent に新しい type が追加されたのに
  // ここで処理し忘れるとコンパイルエラーにする網羅性チェック（exhaustive check）。
  const applyEvent = (change: SessionEvent) => {
    switch (change.type) {
      case 'input_prepared':
      case 'send_failed':
        break;
      case 'send_started':
        state = {
          ...state,
          isSending: true,
          activityStatus: 'running',
          pendingThinkingText: '',
        };
        break;
      case 'send_finished':
        state = { ...state, isSending: false };
        break;
      case 'user_message':
        state = { ...state, pendingAssistantText: '', pendingThinkingText: '' };
        break;
      case 'assistant_message':
        state = {
          ...state,
          pendingAssistantText: '',
          pendingThinkingText: '',
          ...(change.endsTurn ? { activityStatus: 'idle' } : {}),
        };
        break;
      case 'assistant_stream':
        state = { ...state, activityStatus: 'running' };
        if (change.delta?.type === 'text_delta') {
          state = {
            ...state,
            pendingAssistantText:
              state.pendingAssistantText + change.delta.text,
            pendingThinkingText: '',
          };
        } else if (change.delta?.type === 'thinking_delta') {
          state = {
            ...state,
            pendingThinkingText: state.pendingThinkingText + change.delta.text,
          };
        }
        break;
      case 'status':
        state = { ...state, activityStatus: change.activityStatus };
        if (change.transition && change.activityStatus === 'idle') {
          state = {
            ...state,
            pendingAssistantText: '',
            pendingThinkingText: '',
          };
        }
        break;
      case 'interrupted':
        if (change.scope !== 'permission') {
          state = {
            ...state,
            activityStatus: 'idle',
            pendingAssistantText: '',
            pendingThinkingText: '',
          };
        }
        break;
      case 'error':
        state = {
          ...state,
          activityStatus: 'idle',
          pendingAssistantText: '',
          pendingThinkingText: '',
        };
        break;
      case 'connection_closed':
        state = { ...state, pendingAssistantText: '' };
        break;
      default:
        checkExhaustive(change);
    }
    broadcast(change);
  };

  return {
    applyEvent,
    restore: (restored) => {
      // Like the old restore effect, keep the current send flag.
      // 従来の復元用エフェクトと同様、現在の送信フラグを維持する。
      state = { ...state, ...restored, pendingThinkingText: '' };
      broadcast({ type: 'snapshot', state, reason: 'restore' });
    },
    // 【補足】購読開始。まず現在状態の 'snapshot' を同期的に渡し、その最中に届いた変更は
    // pending に溜めて後から順に渡すことで、取りこぼしも順序の逆転も起きないようにする。
    // 戻り値は購読解除関数。初回配信中にリスナーが例外を投げたら登録を取り消して再スローする。
    observe: (listener) => {
      let initializing = true;
      let active = true;
      const pending: SessionChange[] = [];
      const receive = (change: SessionChange) => {
        if (!active) return;
        if (initializing) pending.push(change);
        else listener(change);
      };
      listeners.add(receive);
      try {
        listener({ type: 'snapshot', state, reason: 'observe' });
        while (pending.length > 0) listener(pending.shift()!);
        initializing = false;
      } catch (error) {
        listeners.delete(receive);
        throw error;
      }
      return () => {
        active = false;
        pending.length = 0;
        listeners.delete(receive);
      };
    },
  };
}
