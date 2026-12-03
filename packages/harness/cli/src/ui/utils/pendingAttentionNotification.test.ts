/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pendingAttentionNotification.ts の getPendingAttentionNotification() のテスト。
// エージェントがユーザーの操作（ツール実行の承認、質問への回答、コマンドや認証の確認）を待っているとき、
// デスクトップ通知やベルとして送るイベントを組み立てる処理を検証する（hooks/useRunEventNotifications.ts から呼ばれる）。
// 別ウィンドウで作業しているユーザーに「待っている」ことを気づかせるための機能。
// 引数は順に、保留中の履歴項目、コマンド確認の要求、認証の同意の要求、拡張機能アップデートの確認待ちがあるかの真偽値。
// key は同じ待ち状態で通知を何度も送らないための識別子で、呼び出し側が前回の key と比較する。
import { describe, expect, it } from 'vitest';
import { CoreToolCallStatus } from '@qwen-code/core';
import { getPendingAttentionNotification } from './pendingAttentionNotification.js';

describe('getPendingAttentionNotification', () => {
  // 【補足】ツールが承認待ち（AwaitingApproval）なら、ツールの callId を含む key と attention 型のイベントを返す。
  // `as never` はテストを簡潔にするため、履歴項目の厳密な型チェックを回避するキャスト。
  it('returns tool confirmation notification for awaiting tool approvals', () => {
    const notification = getPendingAttentionNotification(
      [
        {
          type: 'tool_group',
          tools: [
            {
              callId: 'tool-1',
              status: CoreToolCallStatus.AwaitingApproval,
              description: 'Run command',
              confirmationDetails: {
                type: 'exec',
                title: 'Run shell command',
                command: 'ls',
                rootCommand: 'ls',
                rootCommands: ['ls'],
              },
            },
          ],
        } as never,
      ],
      null,
      null,
      false,
    );

    expect(notification?.key).toBe('tool_confirmation:tool-1');
    expect(notification?.event.type).toBe('attention');
  });

  // 【補足】ask_user（エージェントがユーザーに質問するツール）の場合は、見出し "Answer requested by agent" と、
  // 詳細として最初の質問の header を表示する通知になる。
  it('returns ask-user notification for ask_user confirmations', () => {
    const notification = getPendingAttentionNotification(
      [
        {
          type: 'tool_group',
          tools: [
            {
              callId: 'ask-user-1',
              status: CoreToolCallStatus.AwaitingApproval,
              description: 'Ask user',
              confirmationDetails: {
                type: 'AskUserQuestion',
                questions: [
                  {
                    header: 'Need approval?',
                    question: 'Proceed?',
                    options: [],
                    id: 'q1',
                  },
                ],
              },
            },
          ],
        } as never,
      ],
      null,
      null,
      false,
    );

    expect(notification?.key).toBe('ask_user:ask-user-1');
    expect(notification?.event).toEqual({
      type: 'attention',
      heading: 'Answer requested by agent',
      detail: 'Need approval?',
    });
  });

  // 【補足】コマンドの確認や認証の同意の要求では、key にプロンプトの内容を含める。
  // 内容が異なる要求が続いた場合に、別の待ち状態として改めて通知できるようにするため。
  it('uses request content in command/auth keys', () => {
    const commandNotification = getPendingAttentionNotification(
      [],
      {
        prompt: 'Approve command?',
        onConfirm: () => {},
      },
      null,
      false,
    );

    const authNotification = getPendingAttentionNotification(
      [],
      null,
      {
        prompt: 'Authorize sign-in?',
        onConfirm: () => {},
      },
      false,
    );

    expect(commandNotification?.key).toContain('command_confirmation:');
    expect(commandNotification?.key).toContain('Approve command?');
    expect(authNotification?.key).toContain('auth_consent:');
    expect(authNotification?.key).toContain('Authorize sign-in?');
  });
});
