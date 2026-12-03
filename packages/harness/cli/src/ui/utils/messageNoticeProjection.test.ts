/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: messageNoticeProjection.ts のテスト。モデルとのやり取りがエラーや中断（キャンセル）で終わったとき、
// UI に通知を出し、応答中の状態（ストリーミング中のテキスト、思考の表示、承認待ち、保留中の履歴など）を片付ける処理を検証する。
// 本番では ui/session/cliSessionBridge.ts から呼ばれる。片付け忘れがあると、終わったはずの応答や承認ダイアログが画面に残る。
import { describe, expect, it } from 'vitest';
import { MessageType } from '../types.js';
import {
  appendMessageError,
  applyMessageError,
  applyMessageInterruption,
} from './messageNoticeProjection.js';

// 【補足】反映先の偽実装。各操作が呼ばれた順に calls へ記録し、「通知を追加してから片付ける」といった順序まで検証できるようにする。
// `Parameters<typeof f>[1]` は関数 f の 2 番目の引数の型を取り出す TypeScript の組み込み型。
function createTarget() {
  const calls: unknown[] = [];
  const target: Parameters<typeof applyMessageInterruption>[1] = {
    addHistoryItem: (item) => {
      calls.push(['history', item]);
    },
    setIdle: () => {
      calls.push('idle');
    },
    clearAssistantText: () => {
      calls.push('text');
    },
    clearThinkingText: () => {
      calls.push('thinking');
    },
    clearThought: () => {
      calls.push('thought');
    },
    clearApprovals: () => {
      calls.push('approvals');
    },
    clearPendingHistory: () => {
      calls.push('pending');
    },
  };
  return { target, calls };
}

describe('message notice projection', () => {
  // 【補足】エラー時: エラー通知を履歴に追加し、待機状態（idle）に戻し、応答テキスト・思考テキスト・思考の要約を消す。
  // ただし承認待ちと保留中の履歴は消さない（エラー後もユーザーが確認すべき内容が残っている可能性があるため【推測】）。
  it('adds an error then clears active message state without clearing approvals or pending history', () => {
    const { target, calls } = createTarget();
    applyMessageError('failed', target);
    expect(calls).toEqual([
      ['history', { type: MessageType.ERROR, text: 'failed' }],
      'idle',
      'text',
      'thinking',
      'thought',
    ]);
  });

  // 【補足】中断時（permissionOnly: false）: 通常の片付けに加えて保留中の履歴も消す。
  // 通知（INFO）を履歴に追加するのは「表示用の履歴がまだない（historyAvailable: false）」かつ「メッセージが空でない」場合だけ。
  // 表示用の履歴がある場合は、そちらに中断の表示が含まれるため二重に出さない。
  it.each([
    { historyAvailable: false, message: 'cancelled' },
    { historyAvailable: true, message: 'cancelled' },
    { historyAvailable: false, message: '' },
  ])('retains interruption display priority and cleanup for %j', (options) => {
    const { target, calls } = createTarget();
    applyMessageInterruption({ ...options, permissionOnly: false }, target);
    const notice =
      !options.historyAvailable && options.message
        ? [['history', { type: MessageType.INFO, text: options.message }]]
        : [];
    expect(calls).toEqual([
      ...notice,
      'idle',
      'text',
      'thinking',
      'thought',
      'pending',
    ]);
  });

  // 【補足】権限（ツール実行の承認）の確認だけが中断された場合は、通知を出して承認待ちだけを消す。
  // 応答自体は続いているので、テキストや思考などは消さない。
  it('only clears approvals for a permission interruption', () => {
    const { target, calls } = createTarget();
    applyMessageInterruption(
      {
        historyAvailable: false,
        message: 'permission cancelled',
        permissionOnly: true,
      },
      target,
    );
    expect(calls).toEqual([
      ['history', { type: MessageType.INFO, text: 'permission cancelled' }],
      'approvals',
    ]);
  });

  // 【補足】リクエストの送信失敗は、エラー通知を追加するだけで片付けは行わない。メッセージの前後の空白もそのまま保つ。
  it('adds request failures without introducing message cleanup', () => {
    const { target, calls } = createTarget();
    appendMessageError('  send failed  ', target.addHistoryItem);
    expect(calls).toEqual([
      ['history', { type: MessageType.ERROR, text: '  send failed  ' }],
    ]);
  });

  // 【補足】通知の追加自体が失敗（例外）したら、片付けも行わない。エラーが表示されないまま状態だけが消えるのを防ぐ。
  it('does not clear state when adding the notice fails', () => {
    const { target, calls } = createTarget();
    target.addHistoryItem = () => {
      throw new Error('display failed');
    };
    expect(() => applyMessageError('failed', target)).toThrow('display failed');
    expect(calls).toEqual([]);
  });
});
