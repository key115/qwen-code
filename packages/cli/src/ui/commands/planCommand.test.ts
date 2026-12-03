/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { planCommand } from './planCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `/plan` スラッシュコマンド（planCommand.ts）の単体テスト。
// plan モード（ツールを実行せず分析・計画だけを行う承認モード ApprovalMode.PLAN）への
// 出入りと、引数付きで呼んだときにプロンプト送信（submit_prompt）になることを検証する。
// Config は本物を使わず、承認モード関連の 3 メソッドだけを持つモックに差し替えている。
describe('planCommand', () => {
  let mockContext: CommandContext;

  // 【補足】各テストの前に、承認モード関連だけを持つ Config モックを作る。
  // - getApprovalMode: 現在のモード（既定は DEFAULT = plan モードではない状態）
  // - getPrePlanMode: plan モードに入る前のモード（`/plan exit` で戻す先）
  // - setApprovalMode: モード変更が呼ばれたか・どの値で呼ばれたかを検証するためのスパイ
  // `as unknown as Config` は、必要なメソッドだけの部分オブジェクトを Config 型として扱うための二段キャスト
  // （TypeScript は無関係な型への直接キャストを拒否するため、一度 unknown を経由する）。
  beforeEach(() => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
          getPrePlanMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
          setApprovalMode: vi.fn(),
        } as unknown as import('@qwen-code/qwen-code-core').Config,
      },
    });
  });

  // 【補足】plan モード外で引数なしの `/plan` → PLAN に切り替え、案内メッセージ（info）を返すこと。
  // 冒頭の `if (!planCommand.action) throw` は、action がオプショナルなプロパティのため
  // 型の上で undefined を除外する（型の絞り込み）ためのガード。以降のテストも同じ。
  it('should switch to plan mode if not in plan mode', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    const result = await planCommand.action(mockContext, '');

    expect(mockContext.services.config?.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.PLAN,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Enabled plan mode. The agent will analyze and plan without executing tools.',
    });
  });

  // 【補足】`/plan refactor the code` のように引数があれば、PLAN に切り替えたうえで
  // その文字列を submit_prompt としてモデルへ送ること（メッセージ表示ではなく送信になる）。
  it('should return submit prompt if arguments are provided when switching to plan mode', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    const result = await planCommand.action(mockContext, 'refactor the code');

    expect(mockContext.services.config?.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.PLAN,
    );
    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: 'refactor the code' }],
    });
  });

  // 【補足】すでに plan モードなら setApprovalMode を呼ばず、「既に plan モード」の案内を返すこと。
  // mockReturnValue で getApprovalMode の戻り値を PLAN に上書きして状態を作っている。
  it('should return already in plan mode if mode is already plan', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    (mockContext.services.config?.getApprovalMode as Mock).mockReturnValue(
      ApprovalMode.PLAN,
    );

    const result = await planCommand.action(mockContext, '');

    expect(mockContext.services.config?.setApprovalMode).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Already in plan mode. Use "/plan exit" to exit plan mode.',
    });
  });

  // 【補足】plan モード中に引数付きで呼ばれた場合は、モードは触らずにプロンプト送信だけ行うこと。
  it('should return submit prompt if arguments are provided and already in plan mode', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    (mockContext.services.config?.getApprovalMode as Mock).mockReturnValue(
      ApprovalMode.PLAN,
    );

    const result = await planCommand.action(mockContext, 'keep planning');

    expect(mockContext.services.config?.setApprovalMode).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: 'keep planning' }],
    });
  });

  // 【補足】`/plan exit` で plan モードを抜け、getPrePlanMode() の値（ここでは既定の DEFAULT）に戻すこと。
  it('should exit plan mode when exit argument is passed', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    (mockContext.services.config?.getApprovalMode as Mock).mockReturnValue(
      ApprovalMode.PLAN,
    );

    const result = await planCommand.action(mockContext, 'exit');

    expect(mockContext.services.config?.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.DEFAULT,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Exited plan mode. Previous approval mode restored.',
    });
  });

  // 【補足】plan モードに入る前が AUTO_EDIT だった場合、exit で DEFAULT ではなく AUTO_EDIT に戻ること。
  // 「元のモードに戻す」仕様の確認で、これがないと exit のたびにユーザー設定のモードが失われる。
  it('should restore pre-plan mode when executing from plan mode', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    (mockContext.services.config?.getApprovalMode as Mock).mockReturnValue(
      ApprovalMode.PLAN,
    );
    (mockContext.services.config?.getPrePlanMode as Mock).mockReturnValue(
      ApprovalMode.AUTO_EDIT,
    );

    const result = await planCommand.action(mockContext, 'exit');

    expect(mockContext.services.config?.setApprovalMode).toHaveBeenCalledWith(
      ApprovalMode.AUTO_EDIT,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Exited plan mode. Previous approval mode restored.',
    });
  });

  // 【補足】plan モードでないのに `/plan exit` を呼んだらモード変更せずエラーメッセージを返すこと。
  it('should return error when execute is used but not in plan mode', async () => {
    if (!planCommand.action) {
      throw new Error('The plan command must have an action.');
    }

    // Default mock returns ApprovalMode.DEFAULT (not PLAN)
    // 既定のモックは ApprovalMode.DEFAULT（PLAN ではない）を返す。
    const result = await planCommand.action(mockContext, 'exit');

    expect(mockContext.services.config?.setApprovalMode).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Not in plan mode. Use "/plan" to enter plan mode first.',
    });
  });
});
