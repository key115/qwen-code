/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: toolConfirmationUtils.ts の単体テスト。
// ツール実行前の承認（confirmation）UI の振り分けに使う小さな判定関数を検証する。
// - isOwnUITool: AskUserQuestion（ユーザーへの質問）と ExitPlanMode（プラン承認）は、一般的な
//   「許可しますか？」ダイアログではなく専用 UI を持つツールかどうか
//   （呼び出し元: components/PendingToolConfirmationQueue.tsx、permissions/PermissionQueue.tsx など）
// - getConfirmationTitle: 承認ダイアログの見出し文言
// - isCompletedAskUserTool: AskUserQuestion ツールが完了状態（成功・失敗・キャンセル）か

import { describe, it, expect } from 'vitest';
import {
  isOwnUITool,
  getConfirmationTitle,
  isCompletedAskUserTool,
} from './toolConfirmationUtils.js';
import {
  ASK_USER_TOOL_NAME,
  ASK_USER_DISPLAY_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';

describe('isOwnUITool', () => {
  it('returns true for AskUserQuestion', () => {
    expect(isOwnUITool(ASK_USER_TOOL_NAME)).toBe(true);
  });

  it('returns true for ExitPlanMode', () => {
    expect(isOwnUITool(EXIT_PLAN_MODE_TOOL_NAME)).toBe(true);
  });

  it('returns false for other types', () => {
    expect(isOwnUITool('exec')).toBe(false);
    expect(isOwnUITool('edit')).toBe(false);
  });
});

// 【補足】`{ type: ... } as SerializableConfirmationDetails` は、テストに不要な他のフィールドを省略するための型アサーション。
describe('getConfirmationTitle', () => {
  it('returns "Answer Questions" for AskUser', () => {
    expect(
      getConfirmationTitle({
        type: ASK_USER_TOOL_NAME,
      } as SerializableConfirmationDetails),
    ).toBe('Answer Questions');
  });

  it('returns plan mode title for ExitPlanMode', () => {
    expect(
      getConfirmationTitle({
        type: EXIT_PLAN_MODE_TOOL_NAME,
      } as SerializableConfirmationDetails),
    ).toBe('Ready to start implementation?');
  });

  it('returns "Permission Required" for other types', () => {
    expect(
      getConfirmationTitle({ type: 'exec' } as SerializableConfirmationDetails),
    ).toBe('Permission Required');
  });

  // 【補足】詳細情報が無い（undefined）場合も、汎用の見出しにフォールバックすること。
  it('returns "Permission Required" for undefined', () => {
    expect(getConfirmationTitle(undefined)).toBe('Permission Required');
  });
});

// 【補足】第 1 引数はツールの表示名（ASK_USER_DISPLAY_NAME）、第 2 引数は状態文字列。
// 終了状態（Success/Error/Canceled）だけを完了とみなし、実行中・待機中は未完了とする。
describe('isCompletedAskUserTool', () => {
  it('returns false for non-AskUser tools', () => {
    expect(isCompletedAskUserTool('other-tool', 'Success')).toBe(false);
  });

  it('returns true for Success status', () => {
    expect(isCompletedAskUserTool(ASK_USER_DISPLAY_NAME, 'Success')).toBe(true);
  });

  it('returns true for Error status', () => {
    expect(isCompletedAskUserTool(ASK_USER_DISPLAY_NAME, 'Error')).toBe(true);
  });

  it('returns true for Canceled status', () => {
    expect(isCompletedAskUserTool(ASK_USER_DISPLAY_NAME, 'Canceled')).toBe(
      true,
    );
  });

  it('returns false for in-progress statuses', () => {
    expect(isCompletedAskUserTool(ASK_USER_DISPLAY_NAME, 'Executing')).toBe(
      false,
    );
    expect(isCompletedAskUserTool(ASK_USER_DISPLAY_NAME, 'Pending')).toBe(
      false,
    );
  });
});
