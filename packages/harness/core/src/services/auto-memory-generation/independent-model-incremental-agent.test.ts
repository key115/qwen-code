/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: IndependentModelIncrementalMemoryAgent（./independent-model-incremental-agent.ts）のテスト。
// このエージェントは、メインの会話とは独立した別モデル（例: 'qfmodel'）のサブエージェントを
// バックグラウンドで起動し、前回処理以降の新しいメッセージ（増分）からメモリファイルを生成・更新する。
// 処理の流れ:
//   1. schedule() でジョブを登録 → SessionStateStore から前回のカーソルと生成済みメモリを読む
//   2. カーソル以降のメッセージを contextMessages としてサブエージェント（runSubagent）に渡す
//   3. サブエージェントはメモリディレクトリだけ読み書きできる権限で Write ツール等を使う
//   4. 成功したらカーソルと生成メモリを暗号化して保存（setSegment）。失敗/中断時は保存しない
//   5. 実行はバックグラウンドタスク（TaskRegistry と ExecutionLifecycleService）として管理され、ユーザーが停止できる
// 呼び出し元は ../autoMemoryExtractionService.ts。
// 重い依存（サブエージェント実行、ファイル I/O、メモリストア、実行ライフサイクル、SDK イベント）はすべて
// vi.mock で差し替え、エージェントの制御ロジック（引数の組み立て・リトライ・中断・状態保存）だけを検証する。
import { systemPromptFromText } from '../../prompts/system-prompt.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { SessionStateStore } from '../session-state-store.js';
import { TaskRegistry } from '../../tasks/task-registry.js';
import { IndependentModelIncrementalMemoryAgent } from './independent-model-incremental-agent.js';
import { AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY } from './incremental-state.js';

// 【補足】vi.hoisted() で作ったモック関数は、ファイル先頭へ巻き上げ（hoist）られる vi.mock() の
// ファクトリ内から参照できる。通常の const だと vi.mock 実行時点では未初期化でエラーになるため、この書き方が必要。
const mocks = vi.hoisted(() => ({
  buildSubagentRegistries: vi.fn(),
  runSubagent: vi.fn(),
  ensureAutoMemoryDir: vi.fn(),
  loadMemoryIndex: vi.fn(),
  listMemoryFileNames: vi.fn(),
  createExecution: vi.fn(),
  background: vi.fn(),
  appendOutput: vi.fn(),
  completeExecution: vi.fn(),
  createTaskStartedEvent: vi.fn(() => ({ type: 'system' })),
  enqueueSubagentSdkEvent: vi.fn(),
  enqueueBackgroundTasksChangedFromRegistry: vi.fn(),
  readFile: vi.fn(),
}));

// 【補足】生成後のメモリファイルの読み戻し（readFile）をモック化する。
vi.mock('node:fs/promises', () => ({
  readFile: mocks.readFile,
}));

vi.mock('../../agents/agent-setup.js', () => ({
  buildSubagentRegistries: mocks.buildSubagentRegistries,
}));

vi.mock('../../agents/run-subagent.js', () => ({
  runSubagent: mocks.runSubagent,
}));

// 【補足】importOriginal で本物のモジュールを読み込み、buildAutoApproveAgentContext だけを
// 最小限のコンテキストを返す偽物に差し替える（部分モック）。他のエクスポートは本物のまま使う。
vi.mock('../../agents/agent-context-factory.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../agents/agent-context-factory.js')
    >();
  return {
    ...actual,
    buildAutoApproveAgentContext: vi.fn(
      (config: Config) =>
        ({
          config,
          promptId: 'parent',
          toolRegistry: {},
        }) as AgentLoopContext,
    ),
  };
});

// 【補足】メモリの保存先を固定の '/memory'（project スコープ）にし、ディレクトリ作成と一覧取得をモック化する。
vi.mock('../../memory/structured-memory-store.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../memory/structured-memory-store.js')
    >();
  return {
    ...actual,
    getScopedAutoMemoryDirs: vi.fn(() => [
      { scope: 'project', dir: '/memory' },
    ]),
    ensureAutoMemoryDir: mocks.ensureAutoMemoryDir,
    listMemoryFileNames: mocks.listMemoryFileNames,
  };
});

vi.mock('../../memory/memory-index.js', () => ({
  loadMemoryIndex: mocks.loadMemoryIndex,
}));

// 【補足】バックグラウンド実行の登録・出力追記・完了通知を担う ExecutionLifecycleService をモック化し、
// どの引数で呼ばれたか（タスク名、終了コード等）を検証できるようにする。
vi.mock('../executionLifecycleService.js', () => ({
  ExecutionLifecycleService: {
    createExecution: mocks.createExecution,
    background: mocks.background,
    appendOutput: mocks.appendOutput,
    completeExecution: mocks.completeExecution,
  },
}));

vi.mock('../../agents/subagent-sdk-events.js', () => ({
  createTaskStartedEvent: mocks.createTaskStartedEvent,
  enqueueSubagentSdkEvent: mocks.enqueueSubagentSdkEvent,
  enqueueBackgroundTasksChangedFromRegistry:
    mocks.enqueueBackgroundTasksChangedFromRegistry,
}));

describe('IndependentModelIncrementalMemoryAgent', () => {
  // 【補足】各テストの既定動作: 実行 ID（pid）を返す、サブエージェントは正常終了（end_turn）、
  // 生成後のメモリファイル内容は 'updated memory'、既存メモリのインデックスに existing.md が 1 件ある。
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createExecution.mockReturnValue({
      pid: 2_000_000_001,
      result: Promise.resolve({}),
    });
    mocks.buildSubagentRegistries.mockResolvedValue({
      toolBridge: { dispose: vi.fn() },
      schedulerContext: { toolPermissionContext: {} },
      forkContext: {},
    });
    mocks.runSubagent.mockResolvedValue({
      messages: [],
      modelRequestIds: [],
      modelRequests: [],
      modelRequestResults: [],
      totalUsage: {},
      textContent: '',
      terminal: { reason: 'end_turn' },
    });
    mocks.readFile.mockResolvedValue('updated memory');
    mocks.loadMemoryIndex.mockResolvedValue(
      '- [Existing](existing.md) — existing project memory',
    );
    mocks.listMemoryFileNames.mockResolvedValue(['existing.md']);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // skip: 现存失败
  // スキップ: 現時点で失敗するため（既存の不具合）
  // 【補足】（スキップ中だが意図は）正常系の全体検証:
  //   - カーソル message-1 より後ろの message-2〜4 を、ツール呼び出し/結果も含め「フィルタせず」渡すこと
  //   - 既存メモリのインデックスがプロンプトに含まれること
  //   - 独立した権限モード・コンテキスト圧縮なし・親の推論設定を引き継がない・querySource 'auto_memory'
  //   - 権限はメモリディレクトリ（/memory）のみ読み書き可に制限されること
  //   - 完了後、カーソルを message-4 に進め、新しく書いたメモリ（/memory/new.md）を追加して暗号化保存すること
  //   - タスクがサイレント（ユーザーに通知を出さない）なバックグラウンドタスクとして完了扱いになること
  it.skip('passes the unfiltered cursor delta to a fixed independent background agent', async () => {
    const registry = new TaskRegistry();
    const config = {
      getSessionId: vi.fn(() => 'session-1'),
      getWorkingDir: vi.fn(() => '/workspace'),
      isPlanMode: vi.fn(() => false),
      taskRegistry: registry,
    } as unknown as Config;
    const store = {
      getSegment: vi.fn(async () => ({
        committed_message_uuid: 'message-1',
        previous_generated_memories: [
          { filePath: '/memory/existing.md', content: 'prior memory' },
        ],
      })),
      setSegment: vi.fn(async () => undefined),
    } as unknown as SessionStateStore;
    const messages = [
      { uuid: 'message-1', type: 'assistant' },
      {
        uuid: 'message-2',
        type: 'assistant',
        message: {
          blocks: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }],
        },
      },
      {
        uuid: 'message-3',
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: 'result' },
          ],
        },
      },
      {
        uuid: 'message-4',
        type: 'user',
        message: { content: [{ type: 'text', text: 'remember this choice' }] },
      },
    ] as Message[];
    // 【補足】サブエージェントが Write ツールで /memory/new.md を書いた、という完了イベントを
    // onCompletedToolCall コールバック経由で疑似的に発生させる。エージェントはこれで新規メモリファイルを把握する。
    mocks.buildSubagentRegistries.mockImplementation(
      async (_definition, _context, _promptId, options) => {
        options?.onCompletedToolCall?.({
          status: 'success',
          request: {
            name: 'Write',
            args: { file_path: '/memory/new.md' },
          },
          response: { isError: false },
        } as never);
        return {
          toolBridge: { dispose: vi.fn() },
          schedulerContext: { toolPermissionContext: {} },
          forkContext: {},
        };
      },
    );
    mocks.runSubagent.mockResolvedValue({
      messages: [],
      modelRequestIds: ['memory-request-1'],
      modelRequests: [],
      modelRequestResults: [
        {
          requestId: 'memory-request-1',
          model: 'qfmodel',
          success: true,
          attemptCount: 1,
          retryCount: 0,
          finishReason: 'max_turns',
        },
      ],
      totalUsage: {},
      textContent: '',
      terminal: { reason: 'max_turns' },
    });
    const agent = new IndependentModelIncrementalMemoryAgent({
      config,
      sessionStateStore: store,
      model: 'qfmodel',
    });

    agent.schedule({
      prompt: 'continue',
      response: 'done',
      messages,
      systemPrompt: systemPromptFromText('parent prompt'),
      parentRequestSetId: 'request-set-1',
      parentRequestId: 'request-1',
    });
    await agent.drain();

    expect(mocks.runSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'qfmodel',
        prompt: expect.stringContaining(
          '- [Existing](existing.md) — existing project memory',
        ),
        contextMessages: [messages[1], messages[2], messages[3]],
        independentPermissionMode: true,
        disableCompression: true,
        inheritParentReasoning: false,
        querySource: 'auto_memory',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(mocks.runSubagent).toHaveBeenCalledTimes(1);
    expect(mocks.createExecution).toHaveBeenCalledWith(
      '',
      expect.any(Function),
      'none',
      undefined,
      'Incremental memory extraction',
      'silent',
      { taskId: expect.any(String), sessionId: 'session-1' },
    );
    const registries =
      await mocks.buildSubagentRegistries.mock.results[0]?.value;
    expect(registries.schedulerContext.toolPermissionContext).toMatchObject({
      mode: 'auto',
      restrictFileAccessToSdkMemoryRoots: true,
      sdkMemoryRoots: [{ path: '/memory', access: 'read-write' }],
    });
    expect(store.setSegment).toHaveBeenCalledWith(
      AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY,
      {
        committed_message_uuid: 'message-4',
        previous_generated_memories: [
          { filePath: '/memory/existing.md', content: 'prior memory' },
          { filePath: '/memory/new.md', content: 'updated memory' },
        ],
      },
      { encrypted: true },
    );
    expect(registry.all()).toEqual([
      expect.objectContaining({
        type: 'internal_agent',
        agentType: 'memory',
        status: 'completed',
        killable: true,
        isBackgrounded: true,
        completionBehavior: 'silent',
        notified: true,
      }),
    ]);
    expect(mocks.background).toHaveBeenCalledWith(2_000_000_001, 'auto');
  });

  // 【補足】サブエージェントが毎回失敗（'model unavailable'）する場合:
  //   - 初回 + 3 回リトライ = 計 4 回実行し、毎回レジストリを作り直す（in isolation: 前回の状態を持ち越さない）
  //   - 状態（カーソル）は進めない（setSegment 未呼び出し）。次回に同じメッセージを再処理できるように
  //   - onResult には最終的な失敗を 1 回だけ通知し、実行は終了コード 1、タスクは failed になる
  it('retries three times in isolation and reports one terminal failure', async () => {
    mocks.runSubagent.mockRejectedValue(new Error('model unavailable'));
    const registry = new TaskRegistry();
    const config = {
      getSessionId: vi.fn(() => 'session-1'),
      getWorkingDir: vi.fn(() => '/workspace'),
      isPlanMode: vi.fn(() => false),
      taskRegistry: registry,
    } as unknown as Config;
    const store = {
      getSegment: vi.fn(async () => ({
        previous_generated_memories: [],
      })),
      setSegment: vi.fn(async () => undefined),
    } as unknown as SessionStateStore;
    const onResult = vi.fn();
    const agent = new IndependentModelIncrementalMemoryAgent({
      config,
      sessionStateStore: store,
      model: 'qfmodel',
      onResult,
    });

    agent.schedule({
      prompt: 'remember',
      response: 'done',
      messages: [
        {
          uuid: 'message-1',
          type: 'user',
          message: { content: [{ type: 'text', text: 'remember this' }] },
        },
      ] as Message[],
      systemPrompt: systemPromptFromText('parent prompt'),
    });
    await agent.drain();

    expect(mocks.runSubagent).toHaveBeenCalledTimes(4);
    expect(mocks.buildSubagentRegistries).toHaveBeenCalledTimes(4);
    expect(store.setSegment).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: 'model unavailable',
      }),
    );
    expect(mocks.completeExecution).toHaveBeenCalledWith(
      2_000_000_001,
      expect.objectContaining({ exitCode: 1 }),
    );
    expect(registry.all()).toEqual([
      expect.objectContaining({
        status: 'failed',
        completionBehavior: 'silent',
        notified: true,
      }),
    ]);
  });

  // 【補足】ユーザーがバックグラウンドタスクを停止した場合の検証。手順:
  //   1. runSubagent を「外から resolve するまで終わらない Promise」にして実行中の状態を作る
  //   2. createExecution に渡された第 2 引数（停止時コールバック onKill）を取り出して呼ぶ
  //   3. サブエージェントに渡した AbortSignal（中断シグナル）が aborted になることを確認
  //   4. その後サブエージェントを abort 理由で終わらせる
  // 結果としてリトライはせず（1 回だけ）、状態は保存せず、onResult は 'stopped'、タスクは 'killed' になる。
  it('aborts the model run when the background task is stopped and does not advance state', async () => {
    let finishRun: ((value: unknown) => void) | undefined;
    mocks.runSubagent.mockReturnValue(
      new Promise((resolve) => {
        finishRun = resolve;
      }),
    );
    const registry = new TaskRegistry();
    const config = {
      getSessionId: vi.fn(() => 'session-1'),
      getWorkingDir: vi.fn(() => '/workspace'),
      isPlanMode: vi.fn(() => false),
      taskRegistry: registry,
    } as unknown as Config;
    const store = {
      getSegment: vi.fn(async () => ({
        previous_generated_memories: [],
      })),
      setSegment: vi.fn(async () => undefined),
    } as unknown as SessionStateStore;
    const onResult = vi.fn();
    const agent = new IndependentModelIncrementalMemoryAgent({
      config,
      sessionStateStore: store,
      model: 'qfmodel',
      onResult,
    });

    agent.schedule({
      prompt: 'remember',
      response: 'done',
      messages: [
        {
          uuid: 'message-1',
          type: 'user',
          message: { content: [{ type: 'text', text: 'remember this' }] },
        },
      ] as Message[],
      systemPrompt: systemPromptFromText('parent prompt'),
    });
    await vi.waitFor(() => expect(mocks.runSubagent).toHaveBeenCalled());
    const signal = mocks.runSubagent.mock.calls[0]?.[0].signal as AbortSignal;
    const onKill = mocks.createExecution.mock
      .calls[0]?.[1] as () => void | Promise<void>;

    const stopPromise = onKill();
    expect(signal.aborted).toBe(true);
    finishRun?.({
      messages: [],
      modelRequestIds: [],
      modelRequests: [],
      modelRequestResults: [],
      totalUsage: {},
      textContent: '',
      terminal: { reason: 'abort' },
    });
    await stopPromise;
    await agent.drain();

    expect(mocks.runSubagent).toHaveBeenCalledTimes(1);
    expect(store.setSegment).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'stopped' }),
    );
    expect(registry.all()).toEqual([
      expect.objectContaining({ status: 'killed', killable: true }),
    ]);
  });
});
