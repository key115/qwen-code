/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { approvalModeCommand } from './approvalModeCommand.js';
import {
  type CommandContext,
  CommandKind,
  type OpenDialogActionReturn,
  type MessageActionReturn,
} from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
// 【補足】このファイルの役割: `/approval-mode [mode]` スラッシュコマンド（approvalModeCommand.ts）のテスト。
// 承認モード（approval mode）とは、ツール実行（ファイル編集・シェル実行など）の前にユーザー確認を
// 求めるかどうかの設定。plan（計画のみ）/ default（毎回確認）/ auto-edit（編集は自動承認）/
// auto / yolo（すべて自動承認）がある。引数なしならダイアログを開き、引数があれば
// このセッション限りでモードを切り替えることを検証する。

describe('approvalModeCommand', () => {
  let mockContext: CommandContext;
  // 【補足】config.setApprovalMode の呼び出しを記録・検証するためのモック関数。
  let mockSetApprovalMode: ReturnType<typeof vi.fn>;

  // 【補足】現在モードは常に 'default' を返す Config モックを毎回作り直す。
  beforeEach(() => {
    mockSetApprovalMode = vi.fn();
    mockContext = createMockCommandContext({
      services: {
        config: {
          getApprovalMode: () => 'default',
          setApprovalMode: mockSetApprovalMode,
        },
      },
    });
  });

  // 【補足】コマンド名・説明・種別（組み込み）が正しいこと。
  it('should have correct metadata', () => {
    expect(approvalModeCommand.name).toBe('approval-mode');
    expect(approvalModeCommand.description).toBe(
      'View or change the approval mode for tool usage',
    );
    expect(approvalModeCommand.kind).toBe(CommandKind.BUILT_IN);
  });

  // 【補足】引数なしなら承認モード選択ダイアログを開くアクションを返す。
  // `action?.(...)` はオプショナルチェーン付きの呼び出しで、action が undefined なら呼ばずに undefined になる。
  it('should open approval mode dialog when invoked without arguments', async () => {
    const result = (await approvalModeCommand.action?.(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result.type).toBe('dialog');
    expect(result.dialog).toBe('approval-mode');
  });

  // 【補足】空白だけの引数も「引数なし」として扱うこと。
  it('should open approval mode dialog when invoked with whitespace only', async () => {
    const result = (await approvalModeCommand.action?.(
      mockContext,
      '   ',
    )) as OpenDialogActionReturn;

    expect(result.type).toBe('dialog');
    expect(result.dialog).toBe('approval-mode');
  });

  // 【補足】モード名を引数で渡すと、ダイアログを開かずにそのセッションだけ直接切り替える。
  describe('direct mode setting (session-only)', () => {
    it('should set approval mode to "plan" when argument is "plan"', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'plan',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('plan');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('plan');
    });

    it('should set approval mode to "yolo" when argument is "yolo"', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'yolo',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('YOLO');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('yolo');
    });

    // 【補足】auto モードに入るときは、切り替え結果とは別に入場時の案内（info 項目）を履歴に追加すること。
    it('should emit the entry notice when switching to auto mode', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'auto',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('auto');
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'info' }),
        expect.any(Number),
      );
    });

    it('should set approval mode to "auto-edit" when argument is "auto-edit"', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'auto-edit',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('auto-accept edits');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('auto-edit');
    });

    it('should set approval mode to "default" when argument is "default"', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'default',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      // "default" is displayed using its formatted name, not the raw enum value.
      // "default" は内部の列挙値そのままではなく、整形された表示名（"Ask permissions"）で表示される。
      expect(result.content).toContain('Ask permissions');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('default');
    });

    // 【補足】モード名の大文字小文字は区別しない（'YOLO' → 'yolo'）。
    it('should be case-insensitive for mode argument', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'YOLO',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('yolo');
    });

    // 【補足】前後の空白はトリムされること。
    it('should handle argument with leading/trailing whitespace', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        '  plan  ',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('info');
      expect(mockSetApprovalMode).toHaveBeenCalledWith('plan');
    });
  });

  // 【補足】不正なモード名はエラーになり、有効なモード一覧を案内し、設定は変更しないこと。
  describe('invalid mode argument', () => {
    it('should return error for invalid mode', async () => {
      const result = (await approvalModeCommand.action?.(
        mockContext,
        'invalid-mode',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('error');
      expect(result.content).toContain('invalid-mode');
      expect(result.content).toContain('plan');
      expect(result.content).toContain('yolo');
      expect(mockSetApprovalMode).not.toHaveBeenCalled();
    });
  });

  // 【補足】信頼されていないフォルダ（untrusted folder）では yolo などの強い権限のモードを有効にできず、
  // setApprovalMode が例外を投げる。その例外メッセージをそのままエラーとして返すことを確認する。
  describe('untrusted folder handling', () => {
    it('should return error when setApprovalMode throws (e.g., untrusted folder)', async () => {
      const errorMessage =
        'Cannot enable privileged approval modes in an untrusted folder.';
      mockSetApprovalMode.mockImplementation(() => {
        throw new Error(errorMessage);
      });

      const result = (await approvalModeCommand.action?.(
        mockContext,
        'yolo',
      )) as MessageActionReturn;

      expect(result.type).toBe('message');
      expect(result.messageType).toBe('error');
      expect(result.content).toBe(errorMessage);
    });
  });

  // 【補足】サブコマンドや補完（入力候補）関数は持たないこと。
  it('should not have subcommands', () => {
    expect(approvalModeCommand.subCommands).toBeUndefined();
  });

  it('should not have completion function', () => {
    expect(approvalModeCommand.completion).toBeUndefined();
  });
});
