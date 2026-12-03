/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getSessionTranscriptPath } from '../services/transcript-paths.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { ENV_ENABLE_AGENT_SESSIONS } from '../config/brand.js';
import {
  getSubagentTranscriptPath,
  readSubagentTranscript,
} from '../services/subagent-transcript.js';
import { registerAgentTask } from './agent-task-runtime.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { runLocalAgentInvocation } from './local-agent-runner.js';
import { resolveAgentModel, runAgent } from './run-agent.js';
import { AgentTerminateMode, type LocalAgentDefinition } from './types.js';

// 【補足】このファイルの役割: local-agent-runner.ts の runLocalAgentInvocation()（サブエージェントを
// ローカルで 1 回起動する入口）のテスト。subagent-tool.ts や teams/agent-message-delivery.ts から呼ばれる。
// 主に次を検証する:
//   - 中断したサブエージェントを再開（resumeFromTranscript）するとき、保存済み履歴（トランスクリプト）の
//     読み込み先パスが正しいこと、履歴が無ければ再開用メッセージ無しで起動すること
//   - git worktree 内で動いていても、セッションの成果物は元のプロジェクト側に保存・復元されること
//   - タスクレジストリ（バックグラウンドタスク一覧）への登録の有無と、出力ファイルパスの登録
// 実際の LLM 呼び出し（runAgent）やファイル I/O はすべて vi.mock で差し替え、呼ばれ方だけを確認する。

// 【補足】以下の vi.mock はモジュール単位の差し替え（Java の Mockito で static を丸ごと置き換えるイメージ）。
// vitest が import より前に巻き上げて（hoist）実行するので、上の import には差し替え後のモジュールが入る。
// ExecutionLifecycleService: 実行（プロセス相当）の作成・出力追記・完了を記録するサービス。副作用を消すためのダミー。
vi.mock('../services/executionLifecycleService.js', () => ({
  ExecutionLifecycleService: {
    createExecution: vi.fn(() => ({ pid: 'execution-1' })),
    appendOutput: vi.fn(),
    completeExecution: vi.fn(),
  },
}));

// 【補足】サブエージェントのトランスクリプト（会話履歴 JSONL）関連。importOriginal で本物の実装を
// 取り込みつつ、パス計算と読み込みだけを差し替える（部分モック）。既定では「履歴なし（null）」を返す。
vi.mock('../services/subagent-transcript.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/subagent-transcript.js')
  >()),
  getSubagentTranscriptPath: vi.fn(() => '/tmp/subagents/agent-agent-1.jsonl'),
  readSubagentTranscript: vi.fn(async () => null),
}));

// 【補足】タスク出力のディスク書き出し。実ファイルを作らず、出力パス '/tmp/task-output' を返すだけにする。
vi.mock('../utils/task/diskOutput.js', () => ({
  initTaskOutputAsSymlink: vi.fn(async () => '/tmp/task-output'),
  flushTaskOutput: vi.fn(async () => undefined),
}));

// 【補足】エージェントセッションのタスク登録。呼ばれた引数（保存先パスなど）だけを後で検証する。
vi.mock('./agent-task-runtime.js', () => ({
  registerAgentTask: vi.fn(async () => undefined),
}));

// 【補足】エージェント本体の実行。LLM を呼ばずに即「目的達成（GOAL）」で終わった結果を返す。
// resolveAgentModel は常に 'auto' を返し、toAgentResumeState は履歴があれば再開用の状態に変換する。
vi.mock('./run-agent.js', () => ({
  resolveAgentModel: vi.fn(() => 'auto'),
  runAgent: vi.fn(async () => ({
    taskId: 'task-1',
    agentId: 'agent-1',
    finalResult: 'done',
    terminateReason: 'GOAL',
    toolResult: { llmContent: 'done' },
  })),
  toAgentResumeState: vi.fn((transcript) =>
    transcript
      ? {
          messages: transcript.messages,
          transcriptLeafUuid: transcript.leafUuid,
        }
      : undefined,
  ),
}));

// 【補足】ID 生成を固定値にして、結果を予測可能にする。
vi.mock('../utils/agentId.js', () => ({
  createAgentId: vi.fn(() => 'task-1'),
}));

// 【補足】テスト用の最小のエージェント定義（名前 Explore、モデル test-model、最大 1 分）。
function definition(): LocalAgentDefinition {
  return {
    kind: 'local',
    name: 'Explore',
    description: 'Inspect the repository',
    inputConfig: {
      inputSchema: { type: 'object', properties: {} },
    },
    modelConfig: { model: 'test-model', generateContentConfig: {} },
    runConfig: { maxTimeMinutes: 1 },
    promptConfig: { systemPrompt: 'Inspect the repository.' },
  };
}

// 【補足】通常のプロジェクト（/workspace/project）で動いている想定の AgentLoopContext を作る。
// 必要なメソッドだけを持つオブジェクトを `as unknown as AgentLoopContext` で型だけ合わせている。
// getActiveSessionTranscriptPath は通常の function にして `this` で同じオブジェクトの他メソッドを参照する
// （アロー関数だと `this` がこのオブジェクトを指さないため）。
function context(
  taskRegistry?: AgentLoopContext['taskRegistry'],
): AgentLoopContext {
  return {
    config: {
      getSessionPersistence: () => true,
      getProjectRoot: () => '/workspace/project',
      getSessionArtifactProjectRoot: () => '/workspace/project',
      getActiveSessionTranscriptPath(): string {
        return getSessionTranscriptPath(
          this.getSessionArtifactProjectRoot(),
          this.getSessionId(),
        );
      },
      getSessionId: () => 'session-1',
      getTargetDir: () => '/workspace/project',
    },
    toolRegistry: {
      getTool: vi.fn(() => undefined),
    },
    taskRegistry,
  } as unknown as AgentLoopContext;
}

// 【補足】git worktree（.qwen/worktrees/session-1/apps）内で動いている想定のコンテキスト。
// 作業ディレクトリ（getProjectRoot / getTargetDir）は worktree 側だが、セッション成果物の保存先
// （getSessionArtifactProjectRoot）は元のプロジェクト /workspace/apps を指す。
// worktree は作業後に削除され得るので、履歴を元プロジェクト側に置かないと再開できなくなる。
function worktreeContext(): AgentLoopContext {
  return {
    config: {
      getSessionPersistence: () => true,
      getProjectRoot: () => '/workspace/.qwen/worktrees/session-1/apps',
      getSessionArtifactProjectRoot: () => '/workspace/apps',
      getActiveSessionTranscriptPath(): string {
        return getSessionTranscriptPath(
          this.getSessionArtifactProjectRoot(),
          this.getSessionId(),
        );
      },
      getSessionId: () => 'session-1',
      getTargetDir: () => '/workspace/.qwen/worktrees/session-1/apps',
    },
    toolRegistry: {
      getTool: vi.fn(() => undefined),
    },
  } as unknown as AgentLoopContext;
}

describe('runLocalAgentInvocation transcript recovery', () => {
  // 【補足】各テストの前にモックの呼び出し記録をクリアし、後に vi.stubEnv で変えた環境変数を戻す。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】再開指定（resumeFromTranscript: true）でも保存済み履歴が無い（null）場合、
  // エラーにせず resumeState: undefined（新規扱い）で runAgent を起動することを確認する。
  // あわせて、履歴の読み込み先がセッションのトランスクリプトパスから正しく計算されていること、
  // モデル解決（resolveAgentModel）に上書きモデル 'auto' と親モデル 'ultimate' が渡ることも確認する。
  it('starts the agent without resume messages when persisted history is unavailable', async () => {
    vi.mocked(readSubagentTranscript).mockResolvedValueOnce(null);

    await expect(
      runLocalAgentInvocation({
        definition: definition(),
        context: context(),
        agentArgs: { query: 'continue inspection' },
        signal: new AbortController().signal,
        description: 'Continue repository inspection',
        modelOverride: 'auto',
        parentModel: 'ultimate',
        agentId: 'agent-1',
        resumeFromTranscript: true,
        registerTask: false,
      }),
    ).resolves.toMatchObject({ terminateReason: AgentTerminateMode.GOAL });

    expect(readSubagentTranscript).toHaveBeenCalledWith(
      {
        sessionTranscriptPath: getSessionTranscriptPath(
          '/workspace/project',
          'session-1',
        ),
      },
      'session-1',
      'agent-1',
    );
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        modelOverride: 'auto',
        parentModel: 'ultimate',
        resolvedModel: 'auto',
        resumeState: undefined,
      }),
    );
    expect(resolveAgentModel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: 'Explore' }),
      'auto',
      'ultimate',
    );
  });

  // 【補足】worktree 内で動いていても、サブエージェント履歴のパス計算・読み込み・タスク登録のすべてで
  // 元プロジェクト（/workspace/apps）側のトランスクリプトパスが使われることを確認する。
  it('stores and restores session artifacts from the source project in a worktree', async () => {
    vi.mocked(readSubagentTranscript).mockResolvedValueOnce(null);

    await runLocalAgentInvocation({
      definition: definition(),
      context: worktreeContext(),
      agentArgs: { query: 'continue inspection' },
      signal: new AbortController().signal,
      description: 'Continue repository inspection',
      agentId: 'agent-1',
      resumeFromTranscript: true,
      registerTask: false,
    });

    expect(getSubagentTranscriptPath).toHaveBeenCalledWith(
      {
        sessionTranscriptPath: getSessionTranscriptPath(
          '/workspace/apps',
          'session-1',
        ),
      },
      'session-1',
      'agent-1',
    );
    expect(readSubagentTranscript).toHaveBeenCalledWith(
      {
        sessionTranscriptPath: getSessionTranscriptPath(
          '/workspace/apps',
          'session-1',
        ),
      },
      'session-1',
      'agent-1',
    );
    expect(registerAgentTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectRoot: {
          sessionTranscriptPath: getSessionTranscriptPath(
            '/workspace/apps',
            'session-1',
          ),
        },
        sessionId: 'session-1',
        agentId: 'agent-1',
      }),
    );
  });

  // 【補足】環境変数でエージェントセッション機能を無効（'0'）にした場合、registerTask: true でも
  // タスクレジストリに登録しないことを確認する。機能フラグが正しく効いているかのテスト。
  it('does not register an Agent session task when sessions are disabled', async () => {
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, '0');
    const taskRegistry = {
      register: vi.fn(),
      updateProgress: vi.fn(),
      update: vi.fn(),
    };
    const loopContext = context(
      taskRegistry as unknown as AgentLoopContext['taskRegistry'],
    );

    await runLocalAgentInvocation({
      definition: definition(),
      context: loopContext,
      agentArgs: { query: 'inspect repository' },
      signal: new AbortController().signal,
      description: 'Inspect repository',
      agentId: 'agent-1',
      registerTask: true,
    });

    expect(taskRegistry.register).not.toHaveBeenCalled();
  });

  // 【補足】本物の TaskRegistry を使い、登録されたタスク（ID は 'a-' + agentId）に出力ファイルのパスが
  // 記録されることを確認する。出力をディスクに逃がしておけば、メモリ上の表示用履歴を一定量に抑えられる。
  it('registers the persisted output path so live history can stay bounded', async () => {
    const taskRegistry = new TaskRegistry();
    const testContext = context(taskRegistry);

    await runLocalAgentInvocation({
      definition: definition(),
      context: testContext,
      agentArgs: { query: 'inspect repository' },
      signal: new AbortController().signal,
      description: 'Inspect repository',
      agentId: 'agent-1',
      registerTask: true,
    });

    expect(taskRegistry.get('a-agent-1')).toMatchObject({
      outputPath: '/tmp/task-output',
    });
  });
});
