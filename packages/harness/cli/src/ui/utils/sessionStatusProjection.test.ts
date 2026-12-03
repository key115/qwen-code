/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sessionStatusProjection.ts の単体テスト。
// セッションの生の状態（承認待ち件数・受信中テキスト・ワーカー状態・送信中フラグ）から、
// UI 用の StreamingState（Idle / Responding / WaitingForConfirmation）を導く優先順位と、
// 未確定履歴からモデルキュー情報を取り出す処理を検証する。
// StreamingState は入力欄の有効/無効やスピナー表示に影響するため、判定ミスは操作不能や誤表示につながる。

import { describe, expect, it } from 'vitest';
import {
  MessageType,
  StreamingState,
  type HistoryItemWithoutId,
} from '../types.js';
import {
  getActiveModelQueue,
  getSessionStreamingState,
} from './sessionStatusProjection.js';

describe('session status projection', () => {
  // 【補足】全条件が同時に立っていても、承認待ち（ツール実行の許可待ち）が最優先されること。
  it('prioritizes approval over running, pending text and submission', () => {
    expect(
      getSessionStreamingState({
        pendingApprovalCount: 1,
        pendingAssistantText: 'pending',
        workerStatus: 'running',
        isSubmitting: true,
      }),
    ).toBe(StreamingState.WaitingForConfirmation);
  });

  // 【補足】it.each は同じテストを複数の入力で繰り返す（JUnit の @ParameterizedTest 相当）。
  // 4 条件（テキスト有り・空白だけのテキスト・ワーカー実行中・送信中）のいずれか 1 つで Responding になること。
  // 空白 ' ' も truthy な文字列なので Responding 扱いになる点も固定している。%j は入力を JSON で名前に埋め込む。
  it.each([
    { pendingAssistantText: 'text', workerStatus: 'idle', isSubmitting: false },
    { pendingAssistantText: ' ', workerStatus: 'idle', isSubmitting: false },
    { pendingAssistantText: '', workerStatus: 'running', isSubmitting: false },
    { pendingAssistantText: '', workerStatus: 'idle', isSubmitting: true },
  ])('shows responding for %j', (state) => {
    expect(
      getSessionStreamingState({ pendingApprovalCount: 0, ...state }),
    ).toBe(StreamingState.Responding);
  });

  // 【補足】ワーカー状態が requires_action でも、実際の承認待ち件数が 0 なら承認待ち扱いにしない（Idle）。
  // 件数を唯一の根拠にしないと、承認ダイアログが無いのに入力がブロックされてしまう。
  it('does not invent a pending approval from the worker status alone', () => {
    expect(
      getSessionStreamingState({
        pendingApprovalCount: 0,
        pendingAssistantText: '',
        workerStatus: 'requires_action',
        isSubmitting: false,
      }),
    ).toBe(StreamingState.Idle);
  });

  // 【補足】getActiveModelQueue: 通常の応答アイテムを飛ばし、最初の MODEL_QUEUE アイテムの modelQueue を
  // 同一オブジェクトのまま（toBe＝参照一致）返すこと。null 入力やキューが無い場合は null。
  it('returns the first queue unchanged and ignores ordinary pending items', () => {
    const first = { status: 'queued' as const, progress: 10 };
    const second = { status: 'ready' as const, progress: 100 };
    const items: HistoryItemWithoutId[] = [
      { type: MessageType.GEMINI, text: 'pending' },
      { type: MessageType.MODEL_QUEUE, modelQueue: first },
      { type: MessageType.MODEL_QUEUE, modelQueue: second },
    ];
    expect(getActiveModelQueue(items)).toBe(first);
    expect(getActiveModelQueue(null)).toBeNull();
    expect(getActiveModelQueue(items.slice(0, 1))).toBeNull();
  });
});
