/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import { newCommand } from './newCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { createPermissionModuleStub } from '../../test-utils/permissionPrompt.js';
import {
  SessionEndReason,
  SessionStartSource,
  refreshSessionRegistryEntry,
  sessionStatsService,
} from '@qwen-code/core';

// Shared shell cwd mocks — /new must reset the Bash tool's persistent cwd
// back to the original launch directory, same as /clear.
// シェルの作業ディレクトリの共通モック。
// /new は /clear と同様、Bash ツールの作業ディレクトリを起動時の場所に戻す。
const shellCwdMocks = {
  setCwdAndNotify: vi.fn(),
  getOriginalCwd: vi.fn(() => '/original/launch-root'),
};

vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual('@qwen-code/core');
  return {
    ...actual,
    setCwdAndNotify: (newPath: string, relativeTo?: string) =>
      shellCwdMocks.setCwdAndNotify(newPath, relativeTo),
    getOriginalCwd: () => shellCwdMocks.getOriginalCwd(),
    sessionStatsService: {
      setLastPromptTokenCount: vi.fn(),
      clear: vi.fn(),
    },
    refreshSessionRegistryEntry: vi.fn(),
    // `resetSessionScopedRules` is deliberately NOT stubbed: it is the real
    // behaviour under test here, and it operates on the permission module the
    // config carries rather than returning a rebuilt context.
    // 検証対象の resetSessionScopedRules には実装本体を使う。
    // コンテキストを作り直して返すのではなく、Config が持つ権限モジュールを操作する。
  };
});

describe('newCommand', () => {
  let mockContext: CommandContext;
  let mockSetMessages: ReturnType<typeof vi.fn>;
  let mockHintClear: ReturnType<typeof vi.fn>;
  let mockTopicReset: ReturnType<typeof vi.fn>;
  let permission: ReturnType<typeof createPermissionModuleStub>;

  beforeEach(() => {
    mockSetMessages = vi.fn();
    mockHintClear = vi.fn();
    mockTopicReset = vi.fn();
    vi.clearAllMocks();

    // A session-scoped rule in every behaviour bucket, alongside rules from
    // sources that outlive the session. /new must take exactly the first kind.
    // すべての動作分類に、セッション限定の規則とセッション終了後も残る取得元の規則を用意する。
    // /new が除去するのは前者だけ。
    permission = createPermissionModuleStub({
      rules: {
        allow: { session: ['Bash(git status)'], userSettings: ['Edit'] },
        deny: { session: ['WebSearch'], projectSettings: ['Bash(rm:*)'] },
        ask: { session: ['WebFetch'], command: ['Agent'] },
      },
      directories: ['/tmp/session', '/tmp/shared'],
    });

    mockContext = createMockCommandContext({
      services: {
        agentContext: {
          config: {
            getEnableHooks: vi.fn().mockReturnValue(false),
            getSessionId: vi.fn().mockReturnValue('old-session'),
            setSessionId: vi.fn(),
            resetOutputStyleForNewSession: vi.fn().mockResolvedValue(undefined),
            getGoalManager: vi.fn().mockReturnValue({ clearGoal: vi.fn() }),
            getModel: vi.fn().mockReturnValue('test-model'),
            permission,
            resetPermissionSession: vi.fn(() =>
              permission.resetSessionScopedRules(),
            ),
            getHookSystem: vi.fn().mockReturnValue({
              fireSessionEndEvent: vi.fn().mockResolvedValue(undefined),
              fireSessionStartEvent: vi.fn().mockResolvedValue(undefined),
            }),
            injectionService: {
              clear: mockHintClear,
            },
            topicState: {
              reset: mockTopicReset,
            },
          },
        },
      },
    });
    mockContext.setMessages = mockSetMessages;
  });

  it('should expose /new as an independent built-in command', () => {
    expect(newCommand.name).toBe('new');
    expect(newCommand.altNames).toBeUndefined();
    expect(newCommand.omitInputFromTranscript).toBe(true);
  });

  it('should reset the session and fire new-specific hook triggers', async () => {
    if (!newCommand.action) {
      throw new Error('newCommand must have an action.');
    }

    await newCommand.action(mockContext, '');

    const config = mockContext.services.agentContext!.config;
    expect(config.resetOutputStyleForNewSession).toHaveBeenCalledOnce();
    expect(
      vi.mocked(config.resetOutputStyleForNewSession).mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(config.getHookSystem()!.fireSessionStartEvent).mock
        .invocationCallOrder[0],
    );

    expect(mockContext.ui.setDebugMessage).toHaveBeenCalledWith(
      'Clearing terminal and resetting chat.',
    );
    expect(mockSetMessages).toHaveBeenCalledTimes(1);
    expect(mockHintClear).toHaveBeenCalledTimes(1);
    // The whole of what /new does to permissions: drop the rules the session
    // itself wrote, keep everything that came from settings or the command line.
    // /new による権限の変更は、セッション自身が追加した規則の削除だけ。
    // 設定やコマンドライン由来の規則はすべて残す。
    expect(permission.setRules).toHaveBeenCalledTimes(1);
    expect(permission.getRules()).toEqual({
      allow: { userSettings: ['Edit'] },
      deny: { projectSettings: ['Bash(rm:*)'] },
      ask: { command: ['Agent'] },
    });
    // Session-trusted directories survive: the module's directory list is a bare
    // string[] with no source attribution, so there is nothing to select on.
    // セッションで信頼したディレクトリは残る。
    // ディレクトリの一覧は取得元を記録しない単純な string[] であり、削除対象を識別できないため。
    expect(permission.getAdditionalDirectories()).toEqual([
      '/tmp/session',
      '/tmp/shared',
    ]);
    expect(sessionStatsService.clear).toHaveBeenCalledTimes(1);
    expect(mockContext.ui.clear).toHaveBeenCalledTimes(1);
    expect(
      mockContext.services.agentContext?.config?.getHookSystem()
        ?.fireSessionEndEvent,
    ).toHaveBeenCalledWith(SessionEndReason.Clear);
    expect(
      mockContext.services.agentContext?.config?.getHookSystem()
        ?.fireSessionStartEvent,
    ).toHaveBeenCalledWith(SessionStartSource.New, 'test-model');

    const setDebugMessageOrder = (mockContext.ui.setDebugMessage as Mock).mock
      .invocationCallOrder[0];
    const setMessagesOrder = mockSetMessages.mock.invocationCallOrder[0];
    const resetUsageOrder = (sessionStatsService.clear as Mock).mock
      .invocationCallOrder[0];
    const clearOrder = (mockContext.ui.clear as Mock).mock
      .invocationCallOrder[0];

    expect(setDebugMessageOrder).toBeLessThan(setMessagesOrder);
    expect(setMessagesOrder).toBeLessThan(resetUsageOrder);
    expect(resetUsageOrder).toBeLessThan(clearOrder);
  });

  // Regression: the topic title/intent is session-scoped state. A /new
  // session must not inherit the previous session's topic, otherwise
  // session-identity consumers keep reporting the old session's title.
  // トピックのタイトルと意図はセッションごとの状態。
  // /new の後に以前のトピックを引き継ぎ、セッション情報を使う側が古いタイトルを報告し続ける不具合を防ぐ。
  it('should reset and republish the session identity so the previous title does not leak', async () => {
    if (!newCommand.action) {
      throw new Error('newCommand must have an action.');
    }

    await newCommand.action(mockContext, '');

    expect(mockTopicReset).toHaveBeenCalledTimes(1);
    const newSessionId = (
      mockContext.services.agentContext?.config?.setSessionId as Mock
    ).mock.calls[0][0] as string;
    expect(refreshSessionRegistryEntry).toHaveBeenCalledWith({
      sessionId: newSessionId,
      name: undefined,
    });
  });

  // Regression: the Bash tool's persistent cwd is module-level state in core's
  // Shell.ts. A `cd` in the previous session must not leak into the fresh
  // session created by /new — it has to match a full CLI restart.
  // Bash ツールの作業ディレクトリはコアの Shell.ts がモジュール単位で保持している。
  // /new の後に以前の cd の結果を引き継がず、CLI を再起動した場合と同じになることを確認する。
  it('should reset the shell persistent cwd back to the original launch directory', async () => {
    if (!newCommand.action) {
      throw new Error('newCommand must have an action.');
    }

    await newCommand.action(mockContext, '');

    expect(shellCwdMocks.setCwdAndNotify).toHaveBeenCalledTimes(1);
    expect(shellCwdMocks.setCwdAndNotify).toHaveBeenCalledWith(
      '/original/launch-root',
      undefined,
    );
  });
});
