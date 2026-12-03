/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /history コマンド（historyCommand.ts）の単体テスト。
// /history には次の 3 つのサブコマンドがある:
// - collapse-on-resume / expand-on-resume: セッション再開（resume）時に過去の履歴を折りたたむかどうかの
//   ユーザー設定（ui.history.collapseOnResume）を保存する
// - expand-now: 今のセッションで折りたたまれている履歴をその場で展開する
// UI（history / loadHistory / refreshStatic）と設定（settings.setValue）はモックで置き換えている。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { historyCommand } from './historyCommand.js';
import { MessageType, type HistoryItem } from '../types.js';
import type { CommandContext } from './types.js';

describe('historyCommand', () => {
  let mockHistory: HistoryItem[];
  let mockLoadHistory: ReturnType<typeof vi.fn>;
  let mockRefreshStatic: ReturnType<typeof vi.fn>;
  let mockSettings: { setValue: ReturnType<typeof vi.fn> };
  let mockContext: CommandContext;

  beforeEach(() => {
    mockHistory = [
      { id: 1, type: 'user', text: 'hello' } as HistoryItem,
      { id: 2, type: 'gemini', text: 'hi' } as HistoryItem,
    ];
    // 【補足】loadHistory が呼ばれたら、渡された新しい履歴でモックの履歴を差し替える（実際の UI の状態更新を模す）。
    mockLoadHistory = vi.fn((newHistory) => {
      mockHistory = newHistory;
    });
    mockRefreshStatic = vi.fn();
    mockSettings = {
      setValue: vi.fn(),
    };

    mockContext = {
      ui: {
        history: mockHistory,
        loadHistory: mockLoadHistory,
        refreshStatic: mockRefreshStatic,
      },
      services: {
        settings: mockSettings,
      },
    } as unknown as CommandContext;
  });

  // collapse-on-resume がユーザースコープ（'User'）の設定に true を保存し、案内メッセージを返すこと。
  it('collapse-on-resume sets the user preference', async () => {
    const collapseCommand = historyCommand.subCommands!.find(
      (c) => c.name === 'collapse-on-resume',
    )!;
    const result = await collapseCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('History will be collapsed by default'),
    });
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      'User',
      'ui.history.collapseOnResume',
      true,
    );
  });

  // expand-on-resume が同じ設定に false を保存すること。
  it('expand-on-resume sets the user preference', async () => {
    const expandCommand = historyCommand.subCommands!.find(
      (c) => c.name === 'expand-on-resume',
    )!;
    const result = await expandCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('History will be expanded by default'),
    });
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      'User',
      'ui.history.collapseOnResume',
      false,
    );
  });

  // 【補足】折りたたみ状態の履歴（suppressOnRestore: true の項目 + 「折りたたみ要約」項目）に対して expand-now を実行すると、
  // 1. 各項目の display（非表示フラグ）を取り除き
  // 2. 要約項目（kind: 'collapse-summary'）を削除して
  // 3. loadHistory(..., 'expand') で履歴を入れ替え、refreshStatic() で画面（Ink の Static 領域）を再描画する
  // ことを確認する。
  it('expand-now removes suppressOnRestore and drops summary', async () => {
    const expandNowCommand = historyCommand.subCommands!.find(
      (c) => c.name === 'expand-now',
    )!;
    // Setup collapsed state
    // 折りたたまれた状態を用意する
    mockHistory = [
      {
        id: 1,
        type: 'user',
        text: 'hello',
        display: { suppressOnRestore: true },
      } as HistoryItem,
      {
        id: 2,
        type: 'gemini',
        text: 'hi',
        display: { suppressOnRestore: true },
      } as HistoryItem,
      {
        id: 3,
        type: MessageType.INFO,
        text: 'History collapsed: 2 messages hidden.',
        display: { kind: 'collapse-summary' },
      } as HistoryItem,
    ];
    mockContext.ui.history = mockHistory;

    const result = await expandNowCommand.action!(mockContext, '');

    expect(result).toBeUndefined();
    expect(mockLoadHistory).toHaveBeenCalledWith(
      [
        expect.objectContaining({ id: 1, display: undefined }),
        expect.objectContaining({ id: 2, display: undefined }),
      ],
      'expand',
    );
    expect(mockRefreshStatic).toHaveBeenCalled();
  });

  // 折りたたまれていないセッションで expand-now を実行した場合は「既に展開済み」と伝え、履歴も画面も変更しないこと。
  it('expand-now returns already expanded when expanding an uncollapsed session', async () => {
    const expandNowCommand = historyCommand.subCommands!.find(
      (c) => c.name === 'expand-now',
    )!;
    const result = await expandNowCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'History is already expanded in this session.',
    });
    expect(mockLoadHistory).not.toHaveBeenCalled();
    expect(mockRefreshStatic).not.toHaveBeenCalled();
  });

  // 未知のサブコマンドには使い方（Usage）を返すこと。
  it('returns usage error for unknown subcommand', async () => {
    const result = await historyCommand.action!(mockContext, 'unknown');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Usage: /history collapse-on-resume|expand-on-resume|expand-now',
    });
  });
});
