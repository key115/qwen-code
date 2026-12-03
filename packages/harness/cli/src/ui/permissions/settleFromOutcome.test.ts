/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { ToolConfirmationOutcome } from '@qwen-code/core';
import type { PermissionUpdate } from '@qwen-code/core';
import { settlePromptFromOutcome } from './settleFromOutcome.js';
import type { QueuedPermissionPrompt } from './permissionQueueStore.js';

// 【補足】このファイルの役割: settleFromOutcome.ts の settlePromptFromOutcome() を検証する。
// 確認ダイアログで押されたボタン（ToolConfirmationOutcome）を、キュー項目の approve / reject 呼び出しへ
// 正しく変換できるかを、approve/reject をスパイ（vi.fn）にして引数で確認する。
//   ProceedOnce → approve({})、ProceedSession → approve({ scope: 'session' })、
//   ProceedPersist → approve({ scope: 'persist' })、Cancel → reject(理由)

// 【補足】キュー項目に付く「許可ルールの提案」。ここでは承認時にルール自体を渡すのではなく、
// スコープ（session/persist）だけを渡し、提案の適用はストア側（permissionQueueStore.ts）に任せる設計を確認する。
const SUGGESTIONS: PermissionUpdate[] = [
  {
    type: 'addRules',
    destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: 'ls' }],
    behavior: 'allow',
  },
  // The mode change a write-tool prompt appends at the end of the list. The
  // settlement must remember it together with the rule, which is why the
  // scope — not a single pre-mapped update — travels to the store.
  // 書き込みツールのプロンプトが一覧の末尾に追加するモード変更。
  // 応答の確定時にこの変更をルールとともに記憶する必要があるため、単一の変換済み更新ではなく、対象範囲をストアに渡す。
  {
    type: 'setMode',
    destination: 'session',
    mode: 'acceptEdits',
  },
];

// 【補足】既定値入りのキュー項目を作り、overrides で一部を差し替えるヘルパー。
function makeQueuedPrompt(
  overrides: Partial<QueuedPermissionPrompt> = {},
): QueuedPermissionPrompt {
  return {
    toolUseId: 'call-1',
    toolName: 'Bash',
    input: { command: 'ls' },
    reason: {
      message: 'Confirm',
      attribution: { type: 'other', reason: 'test' },
    } as QueuedPermissionPrompt['reason'],
    suggestions: SUGGESTIONS,
    skippable: true,
    approve: vi.fn(),
    reject: vi.fn(),
    abort: vi.fn(),
    ...overrides,
  };
}

describe('settlePromptFromOutcome', () => {
  // 【補足】「このセッション中は許可」→ session スコープで承認。提案（suggestions）は引数に含めない。
  it('ProceedSession approves with the session scope, leaving the suggestions to the store', () => {
    const prompt = makeQueuedPrompt();

    settlePromptFromOutcome(prompt, ToolConfirmationOutcome.ProceedSession);

    expect(prompt.approve).toHaveBeenCalledWith({ scope: 'session' });
    expect(prompt.reject).not.toHaveBeenCalled();
  });

  // 【補足】「常に許可（設定に保存）」→ persist スコープで承認。
  it('ProceedPersist approves with the persist scope', () => {
    const prompt = makeQueuedPrompt();

    settlePromptFromOutcome(prompt, ToolConfirmationOutcome.ProceedPersist);

    expect(prompt.approve).toHaveBeenCalledWith({ scope: 'persist' });
  });

  // 【補足】「今回だけ許可」→ スコープなし（何も記憶しない）。
  it('ProceedOnce approves without a scope, remembering nothing', () => {
    const prompt = makeQueuedPrompt();

    settlePromptFromOutcome(prompt, ToolConfirmationOutcome.ProceedOnce);

    expect(prompt.approve).toHaveBeenCalledWith({});
  });

  // 【補足】拒否時にユーザーが入力したフィードバックは拒否理由として reject に渡り、モデルに伝わる。
  it('Cancel refuses, carrying the typed feedback as the refusal reason', () => {
    const prompt = makeQueuedPrompt();

    settlePromptFromOutcome(prompt, ToolConfirmationOutcome.Cancel, {
      cancelFeedback: 'use the scoped variant instead',
    });

    expect(prompt.reject).toHaveBeenCalledWith(
      'use the scoped variant instead',
    );
    expect(prompt.approve).not.toHaveBeenCalled();
  });

  // 【補足】フィードバックなしの拒否は reject(undefined)。
  it('Cancel without feedback refuses bare', () => {
    const prompt = makeQueuedPrompt();

    settlePromptFromOutcome(prompt, ToolConfirmationOutcome.Cancel);

    expect(prompt.reject).toHaveBeenCalledWith(undefined);
  });

  // 【補足】AskUserQuestion ツール（モデルがユーザーに質問するツール）では、ユーザーの回答を
  // 元の入力に answers として追加した input で承認する。これによりツールが回答を受け取れる。
  it('an answered question amends the call input on approval', () => {
    const prompt = makeQueuedPrompt({
      toolName: 'AskUserQuestion',
      input: { questions: [] },
    });

    settlePromptFromOutcome(prompt, ToolConfirmationOutcome.ProceedOnce, {
      answers: { Q: 'A' },
    });

    expect(prompt.approve).toHaveBeenCalledWith({
      input: { questions: [], answers: { Q: 'A' } },
    });
  });
});
