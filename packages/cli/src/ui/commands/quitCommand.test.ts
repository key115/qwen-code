/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/quit` スラッシュコマンド（quitCommand.ts）の単体テスト。
// コマンドが CLI を終了させるための `type: 'quit'` アクションを返し、その中に
// 「ユーザーが入力した /quit の履歴行」と「セッション継続時間を表示する終了メッセージ」が
// 含まれることを確認する。返り値は UI 側（slashCommandProcessor）で解釈されて終了処理に使われる。
// createMockCommandContext() は packages/cli/src/test-utils/mockCommandContext.ts の
// テスト用ヘルパーで、CommandContext（コマンドに渡される services/ui/session 等の束）を
// 部分的な上書きだけ指定して組み立てられる。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { quitCommand } from './quitCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { formatDuration } from '../utils/formatters.js';

// 【補足】formatters モジュール全体を自動モック化する。formatDuration の戻り値を
// 固定値にして、時間の整形ロジックではなく「正しい経過ミリ秒で呼ばれたか」だけを検証するため。
vi.mock('../utils/formatters.js');

describe('quitCommand', () => {
  // 【補足】偽タイマー（fake timers）で「現在時刻」を 2025-01-01T01:00:00Z に固定する。
  // セッション開始時刻を 00:00 にすれば経過時間がちょうど 1 時間になり、結果が決定的になる。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T01:00:00Z'));
    vi.mocked(formatDuration).mockReturnValue('1h 0m 0s');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // 【補足】quit アクションの返り値の形を検証する。messages の 1 件目は履歴に残す
  // ユーザー入力（/quit）、2 件目は「セッション時間: 1h 0m 0s」のような終了表示。
  // id は Date.now() 等で動的に振られるため expect.any(Number) で型だけ確認している。
  it('returns a QuitActionReturn object with the correct messages', () => {
    const mockContext = createMockCommandContext({
      session: {
        stats: {
          sessionStartTime: new Date('2025-01-01T00:00:00Z'),
        },
      },
    });

    if (!quitCommand.action) throw new Error('Action is not defined');
    const result = quitCommand.action(mockContext, 'quit');

    expect(formatDuration).toHaveBeenCalledWith(3600000); // 1 hour in ms （1 時間をミリ秒で表した値）
    expect(result).toEqual({
      type: 'quit',
      messages: [
        {
          type: 'user',
          text: '/quit',
          id: expect.any(Number),
        },
        {
          type: 'quit',
          duration: '1h 0m 0s',
          id: expect.any(Number),
        },
      ],
    });
  });
});
