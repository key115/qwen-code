/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permission-diagnostics.ts の logPermissionRequested() /
// logPermissionResolved() が、権限確認の発生・決着を診断イベント
// （utils/diagnosticInterceptors.ts の emitPermissionRequested / emitPermissionResolved）として
// 正しい項目で送出するかを検証する。診断イベントは権限まわりの動作を後から追跡・分析するためのもの。
// emit 関数は vi.mock で差し替え、「何を引数に呼ばれたか」だけを確認する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionDecision } from './manager/decision/index.js';
import {
  emitPermissionRequested,
  emitPermissionResolved,
} from '../utils/diagnosticInterceptors.js';
import {
  logPermissionRequested,
  logPermissionResolved,
} from './permission-diagnostics.js';
import type { ToolPermissionReason } from '../tools/tool-checkers/checker-reasons.js';

// 【補足】診断イベントの送出先をモック関数に置き換える。実際の送出（ログ・テレメトリ）を
// 起こさずに、呼び出し引数だけを検査するため。vi.mock はファイル先頭に巻き上げ（hoist）られる。
vi.mock('../utils/diagnosticInterceptors.js', () => ({
  emitPermissionRequested: vi.fn(),
  emitPermissionResolved: vi.fn(),
  emitPermissionFailed: vi.fn(),
}));

// 【補足】診断イベントに載せるセッション/ターン/ツール呼び出しの識別情報。promptId は
// イベント上では turnId として出力される（下のテストで確認）。
const context = {
  sessionId: 's-1',
  promptId: 'p-1',
  toolCallId: 'call-1',
  toolName: 'Bash',
  input: { command: 'ls' },
};

// 【補足】テスト用の PermissionDecision（権限判定結果）を作るヘルパー。既定は「toolCheck 段階で
// allow」。over（Partial<...>＝全プロパティ省略可能版の型）で一部を上書きでき、
// stages は最終的な kind に合わせて作り直す。
function decision(
  over: Partial<PermissionDecision<ToolPermissionReason>>,
): PermissionDecision<ToolPermissionReason> {
  const base: PermissionDecision<ToolPermissionReason> = {
    kind: 'allow',
    decidedBy: 'toolCheck',
    toolName: 'Bash',
    input: { command: 'ls' },
    toolCheck: { kind: 'allow' },
    history: [],
    stages: [],
    toolUseId: 'call-1',
    ...over,
  };
  base.stages = [{ stage: 'toolCheck', verdict: base.kind }];
  return base;
}

describe('permission session diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ユーザーに許可を尋ねる時点のイベントに、確認文言と提案数（suggestionCount）が載ること。
  it('emits permission.requested with the prompt facts', () => {
    logPermissionRequested(context, 'Allow this?', 2);

    expect(emitPermissionRequested).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's-1',
        turnId: 'p-1',
        toolCallId: 'call-1',
        toolName: 'Bash',
        askMessage: 'Allow this?',
        suggestionCount: 2,
      }),
    );
  });

  // 【補足】ルール（policy）で自動決着した場合、allowed / decisionBehavior / 所要時間が載ること。
  it('emits permission.resolved from a policy decision', () => {
    logPermissionResolved({
      context,
      source: 'policy',
      decision: decision({}),
      durationMs: 12,
    });

    expect(emitPermissionResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'policy',
        allowed: true,
        decisionBehavior: 'allow',
        durationMs: 12,
      }),
    );
  });

  // 【補足】ユーザーが拒否した場合に、判定理由のメッセージ（reason.message）が
  // resolved イベントの reason に引き継がれることを確認する。
  it('carries the ask wording and attribution into resolved', () => {
    const reason: ToolPermissionReason = {
      message: 'Dangerous command',
      attribution: { type: 'other', reason: 'no rule' },
      decisionPoint: 'shell.no_match.ask',
    };
    logPermissionResolved({
      context,
      source: 'user',
      decision: decision({ kind: 'deny', decidedBy: 'ask', reason }),
      outcome: 'user',
    });

    expect(emitPermissionResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'user',
        allowed: false,
        outcome: 'user',
        reason: 'Dangerous command',
        decisionBehavior: 'deny',
      }),
    );
  });

  // 【補足】context が無い（セッション外の呼び出しなど）ときは何も送出しないこと。
  // permission-diagnostics.ts の `if (!context) return` の早期リターンに対応する。
  it('stays silent without a context', () => {
    logPermissionRequested(undefined, 'x', 0);
    logPermissionResolved({
      context: undefined,
      source: 'policy',
      decision: decision({}),
    });
    expect(emitPermissionRequested).not.toHaveBeenCalled();
    expect(emitPermissionResolved).not.toHaveBeenCalled();
  });
});
