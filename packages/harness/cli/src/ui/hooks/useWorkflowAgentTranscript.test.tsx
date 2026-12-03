/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useWorkflowAgentTranscript フック（useWorkflowAgentTranscript.ts）の単体テスト。
// ワークフロー（複数のサブエージェントをスクリプトで動かす機能）のパネル（components/WorkflowPanel.tsx）で、
// 選択したエージェントの会話記録（トランスクリプト: JSONL ファイル）を読み込んで表示するためのフック。
// 読み込み元は次の優先順で決まり、結果の source に記録される:
//   1. 'transcriptPath': エージェント自身に記録ファイルのパスがあればそれを読む。
//   2. 'agentId': パスが無い古い形式のエージェントは、親セッションのトランスクリプトから agentId で探す。
//   3. 'manifest': agentId も無ければ、ワークフローの manifest.json で index → agentId を引いてから探す。
//   4. 'none': どれも無い（まだ manifest が書かれていない等）か、読み込みに失敗した。
// ほかに「キーが変わらなければ再読込しない」「切り替え中に前の記録を見せない」「失敗時はエラー状態」を検証する。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeFakeConfig,
  getSessionTranscriptPath,
  readSubagentTranscript,
  TranscriptRepository,
  type Message,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import { renderHookWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { useWorkflowAgentTranscript } from './useWorkflowAgentTranscript.js';
import type { WorkflowAgentView } from '../workflows/workflowPanelSelectors.js';

// 【補足】記録ファイルの実読み込みを避けるため、親トランスクリプトからの検索（readSubagentTranscript）と
// ファイル指定の読み込みクラス（TranscriptRepository）をモックにする。他の core の機能は本物を使う。
vi.mock('@qwen-code/core', async () => {
  const actual = await vi.importActual<typeof import('@qwen-code/core')>(
    '@qwen-code/core',
  );
  return {
    ...actual,
    readSubagentTranscript: vi.fn(),
    TranscriptRepository: vi.fn(),
  };
});

const mockReadSubagentTranscript = vi.mocked(readSubagentTranscript);
const mockTranscriptRepository = vi.mocked(TranscriptRepository);

// 【補足】トランスクリプト内の 1 メッセージ（ユーザー発言）のテスト用データを作る。
function createMessage(text: string): Message {
  return {
    type: 'user',
    uuid: `user-${text}`,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      role: 'user',
      content: text,
    },
  };
}

// 【補足】完了済みワークフロータスクのテスト用データを作る。transcriptDir は manifest.json を置く場所でもある。
function createTask(projectRoot: string): WorkflowUnifiedTask {
  return {
    id: 'wf-task',
    type: 'local_workflow',
    status: 'completed',
    description: 'Workflow task',
    startTime: 1,
    endTime: 2,
    notified: true,
    executionId: 1,
    completionBehavior: 'notify',
    workflowRunId: 'wf_test',
    workflowName: 'audit',
    scriptPath: path.join(projectRoot, 'workflow.js'),
    transcriptDir: path.join(projectRoot, '.qwen', 'workflows', 'wf_test'),
    progress: [],
    logs: [],
    agentCount: 1,
    totalTokens: 0,
    totalToolCalls: 0,
    abortController: new AbortController(),
    agentControllers: {},
  };
}

// 【補足】パネル上のエージェント表示用データ（WorkflowAgentView）を作る。overrides で agentId や transcriptPath を足す。
function createAgent(
  overrides: Partial<WorkflowAgentView> = {},
): WorkflowAgentView {
  return {
    id: '1',
    index: 1,
    label: 'Reader',
    state: 'done',
    status: 'done',
    ...overrides,
  };
}

// 【補足】TranscriptRepository を new すると、resolveSession() が指定メッセージを返す偽物が得られるように設定する。
function mockTranscriptMessages(messages: Message[]): void {
  mockTranscriptRepository.mockImplementation(
    () =>
      ({
        resolveSession: vi.fn(async () => ({ messages })),
      }) as unknown as TranscriptRepository,
  );
}

describe('useWorkflowAgentTranscript', () => {
  beforeEach(() => {
    mockReadSubagentTranscript.mockReset();
    mockTranscriptRepository.mockReset();
  });

  // 【補足】transcriptPath と agentId の両方がある場合、transcriptPath が優先され、agentId での検索は行われないことを確認する。
  it('loads transcriptPath before falling back to agent id', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    try {
      const message = createMessage('from transcript path');
      mockTranscriptMessages([message]);
      const task = createTask(projectRoot);
      const agent = createAgent({
        agentId: 'agent-1',
        transcriptPath: path.join(projectRoot, 'agent.jsonl'),
      });

      const { result, unmount } = await renderHookWithProviders(
        () => useWorkflowAgentTranscript({ task, agent }),
        {
          config: makeFakeConfig({
            targetDir: projectRoot,
            cwd: projectRoot,
            sessionId: 'session-1',
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.source).toBe('transcriptPath');
      });
      expect(result.current.messages).toEqual([message]);
      expect(mockReadSubagentTranscript).not.toHaveBeenCalled();
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】transcriptPath が無い古い形式のエージェントは agentId で親トランスクリプトから探す。
  // その際、worktree 設定やランタイムバインディング（registerSessionRuntimeBinding）で差し替えられた
  // 「現在有効なセッションのトランスクリプト」（getActiveSessionTranscriptPath()）を使うことを確認する。
  it('loads a legacy agent from the selected parent transcript when its own path is missing', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    const worktreeCwd = path.join(projectRoot, 'worktree');
    try {
      mkdirSync(worktreeCwd);
      const message = createMessage('from agent id');
      mockReadSubagentTranscript.mockResolvedValue({
        agentId: 'agent-1',
        messages: [message],
        leafUuid: message.uuid,
        metadata: null,
      });
      const task = createTask(projectRoot);
      const agent = createAgent({ agentId: 'agent-1' });

      const config = makeFakeConfig({
        targetDir: worktreeCwd,
        cwd: worktreeCwd,
        sessionId: 'session-1',
      });
      config.setWorktreeSettings({
        name: 'workflow-test',
        path: worktreeCwd,
        worktreeCwd,
        baseSha: 'base-sha',
        originalCwd: projectRoot,
        lifecycle: 'attached',
      });
      config.registerSessionRuntimeBinding({
        refreshRuntimeContext: async () => undefined,
        getTranscriptPath: () =>
          path.join(projectRoot, 'legacy-bucket', 'session-1.jsonl'),
      });

      const { result, unmount } = await renderHookWithProviders(
        () => useWorkflowAgentTranscript({ task, agent }),
        {
          config,
        },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.source).toBe('agentId');
      });
      expect(result.current.messages).toEqual([message]);
      expect(mockReadSubagentTranscript).toHaveBeenCalledWith(
        { sessionTranscriptPath: config.getActiveSessionTranscriptPath() },
        'session-1',
        'agent-1',
      );
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】transcriptPath も agentId も無い場合は、transcriptDir の manifest.json から
  // エージェントの index（1）に対応する agentId（'manifest-agent'）を引いて読み込むことを確認する。
  it('falls back to the terminal manifest agent index', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    try {
      const message = createMessage('from manifest agent id');
      mockReadSubagentTranscript.mockResolvedValue({
        agentId: 'manifest-agent',
        messages: [message],
        leafUuid: message.uuid,
        metadata: null,
      });
      const task = createTask(projectRoot);
      mkdirSync(task.transcriptDir, { recursive: true });
      writeFileSync(
        path.join(task.transcriptDir, 'manifest.json'),
        JSON.stringify({
          agents: [{ index: 1, agentId: 'manifest-agent' }],
        }),
      );
      const agent = createAgent();

      const { result, unmount } = await renderHookWithProviders(
        () => useWorkflowAgentTranscript({ task, agent }),
        {
          config: makeFakeConfig({
            targetDir: projectRoot,
            cwd: projectRoot,
            sessionId: 'session-1',
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.source).toBe('manifest');
      });
      expect(result.current.messages).toEqual([message]);
      expect(mockReadSubagentTranscript).toHaveBeenCalledWith(
        { sessionTranscriptPath: getSessionTranscriptPath(projectRoot, 'session-1') },
        'session-1',
        'manifest-agent',
      );
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】手がかりが何も無い（manifest もまだ無い）場合は、エラーではなく空の 'none' 状態を返すことを確認する。
  // ワークフロー実行直後は manifest が未作成なのが普通なので、これをエラー表示にしないため。
  it('returns an empty none state when no manifest exists yet', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    try {
      const task = createTask(projectRoot);
      const agent = createAgent();

      const { result, unmount } = await renderHookWithProviders(
        () => useWorkflowAgentTranscript({ task, agent }),
        {
          config: makeFakeConfig({
            targetDir: projectRoot,
            cwd: projectRoot,
            sessionId: 'session-1',
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.source).toBe('none');
      });
      expect(result.current.messages).toEqual([]);
      expect(result.current.error).toBeUndefined();
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】進捗更新などで task / agent が新しいオブジェクトになっても、読み込み先（キー）が同じなら
  // 再読込しない（TranscriptRepository の生成が 1 回のまま）ことを確認する。
  // ワークフロー実行中は頻繁にオブジェクトが作り直されるため、毎回読み直すとファイル I/O が無駄に増える。
  it('does not reload when task and agent identities change without transcript keys changing', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    try {
      const message = createMessage('stable transcript');
      mockTranscriptMessages([message]);
      const task = createTask(projectRoot);
      const agent = createAgent({
        transcriptPath: path.join(projectRoot, 'agent.jsonl'),
      });

      const { result, rerender, unmount } = await renderHookWithProviders(
        ({ nextTask, nextAgent }) =>
          useWorkflowAgentTranscript({ task: nextTask, agent: nextAgent }),
        {
          initialProps: { nextTask: task, nextAgent: agent },
          config: makeFakeConfig({
            targetDir: projectRoot,
            cwd: projectRoot,
            sessionId: 'session-1',
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.messages).toEqual([message]);
      });
      expect(mockTranscriptRepository).toHaveBeenCalledTimes(1);

      rerender({
        nextTask: { ...task, progress: [...task.progress] },
        nextAgent: { ...agent, label: 'Reader updated' },
      });

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });
      expect(result.current.messages).toEqual([message]);
      expect(mockTranscriptRepository).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】別のエージェントに切り替えた直後は、新しい記録の読み込みが終わるまで前のエージェントの記録を見せず、
  // 空のメッセージ＋ loading=true にすることを確認する（別人の会話を一瞬表示する誤表示を防ぐ）。
  // 2 回目の読み込みは resolveSecond を呼ぶまで完了しない Promise にして、「読み込み中」の瞬間を観測している。
  it('does not expose the previous transcript while a new source loads', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    try {
      const firstMessage = createMessage('first transcript');
      const secondMessage = createMessage('second transcript');
      let resolveSecond:
        | ((value: { messages: Message[] }) => void)
        | undefined;
      mockTranscriptRepository
        .mockImplementationOnce(
          () =>
            ({
              resolveSession: vi.fn(async () => ({ messages: [firstMessage] })),
            }) as unknown as TranscriptRepository,
        )
        .mockImplementationOnce(
          () =>
            ({
              resolveSession: vi.fn(
                () =>
                  new Promise<{ messages: Message[] }>((resolve) => {
                    resolveSecond = resolve;
                  }),
              ),
            }) as unknown as TranscriptRepository,
        );
      const task = createTask(projectRoot);
      const firstAgent = createAgent({
        transcriptPath: path.join(projectRoot, 'first.jsonl'),
      });

      const { result, rerender, unmount } = await renderHookWithProviders(
        ({ agent }) => useWorkflowAgentTranscript({ task, agent }),
        {
          initialProps: { agent: firstAgent },
          config: makeFakeConfig({
            targetDir: projectRoot,
            cwd: projectRoot,
            sessionId: 'session-1',
          }),
        },
      );
      await waitFor(() =>
        expect(result.current.messages).toEqual([firstMessage]),
      );

      rerender({
        agent: createAgent({
          id: '2',
          index: 2,
          transcriptPath: path.join(projectRoot, 'second.jsonl'),
        }),
      });

      expect(result.current.messages).toEqual([]);
      expect(result.current.loading).toBe(true);

      resolveSecond?.({ messages: [secondMessage] });
      await waitFor(() =>
        expect(result.current.messages).toEqual([secondMessage]),
      );
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  // 【補足】記録ファイルの読み込みで例外が出たら、error にメッセージを入れ、messages は空、source は 'none' になることを確認する。
  it('returns an error state when transcriptPath loading fails', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'workflow-hook-'));
    try {
      mockTranscriptRepository.mockImplementation(
        () =>
          ({
            resolveSession: vi.fn(async () => {
              throw new Error('bad transcript');
            }),
          }) as unknown as TranscriptRepository,
      );
      const task = createTask(projectRoot);
      const agent = createAgent({
        transcriptPath: path.join(projectRoot, 'broken.jsonl'),
      });

      const { result, unmount } = await renderHookWithProviders(
        () => useWorkflowAgentTranscript({ task, agent }),
        {
          config: makeFakeConfig({
            targetDir: projectRoot,
            cwd: projectRoot,
            sessionId: 'session-1',
          }),
        },
      );

      await waitFor(() => {
        expect(result.current.loading).toBe(false);
        expect(result.current.error).toContain('bad transcript');
      });
      expect(result.current.messages).toEqual([]);
      expect(result.current.source).toBe('none');
      unmount();
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
