/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/workflows` コマンド（workflowsCommand.ts）のテスト。
// ワークフローとは、スクリプトで複数のサブエージェントをフェーズ（段階）ごとに起動・集約する仕組み。
// /workflows は次の機能を持つ:
//   - 引数なし: 実行（run）一覧を Active（実行中・一時停止中）と Recent（終了済み）に分けて表示
//   - `<runId>`: 1 件の詳細（状態・フェーズ・エージェント数・トークン消費・結果・失敗）を表示
//   - `p <runId>`: バックグラウンド実行の協調的（cooperative）一時停止/再開を切り替え
//   - `mode [status|on|off]`: ワークフローモードの確認・切り替え
// メモリ上のレジストリ（WorkflowRunRegistry）はモックし、再起動後も残るディスク上のスナップショット
// （JSON ファイル）は一時ディレクトリに実ファイルを書いて、本物の読み込み処理を通して検証する。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflowsCommand, snapshotToTask } from './workflowsCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type {
  WorkflowDispatchTrace,
  WorkflowTask,
  WorkflowSnapshot,
} from '@qwen-code/qwen-code-core';
import { buildWorkflowResultPreview } from '@qwen-code/qwen-code-core/agents/workflow-result-preview.js';

// 【補足】以下は WorkflowTask（実行中/保持中のワークフロー 1 件）と WorkflowDispatchTrace
// （サブエージェント 1 回の起動記録）のテストデータを作るファクトリ。overrides で必要な項目だけ変える。
function entry(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: 'wf_aaaaaaaa',
    kind: 'workflow',
    runId: 'wf_aaaaaaaa',
    description: 'demo',
    meta: null,
    status: 'running',
    startTime: 1_700_000_000_000,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    isBackgrounded: true,
    abortController: new AbortController(),
    currentPhase: null,
    currentPhaseVisitId: null,
    phases: [],
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    recentLogs: [],
    events: [],
    tokensSpent: 0,
    tokenBudgetTotal: null,
    perPhaseTokens: new Map<string | null, number>(),
    pendingApprovals: [],
    script: '',
    ...overrides,
  };
}

function dispatch(
  id: string,
  status: WorkflowDispatchTrace['status'],
  error?: string,
): WorkflowDispatchTrace {
  return {
    id,
    phaseVisitId: null,
    label: id,
    prompt: 'p',
    status,
    dependsOn: [],
    queuedAt: 1,
    ...(error ? { error } : {}),
  };
}

// 【補足】コマンドを実行し、結果がメッセージであることを確かめてから返すヘルパー（型の絞り込みも兼ねる）。
async function content(
  ctx: CommandContext,
  args: string,
): Promise<{ messageType: string; content: string }> {
  const result = await workflowsCommand.action!(ctx, args);
  if (!result || result.type !== 'message') throw new Error('no result');
  return result;
}

describe('workflowsCommand', () => {
  let context: CommandContext;
  let listMock: ReturnType<typeof vi.fn>;
  let getMock: ReturnType<typeof vi.fn>;
  let pauseMock: ReturnType<typeof vi.fn>;
  let resumeMock: ReturnType<typeof vi.fn>;

  // 【補足】レジストリの list/get/pause/resume をモックにした対話モードのコンテキストを毎回作り直す。
  // pause/resume は既定で true（操作受付成功）を返す。
  beforeEach(() => {
    listMock = vi.fn().mockReturnValue([] as WorkflowTask[]);
    getMock = vi.fn().mockReturnValue(undefined);
    pauseMock = vi.fn().mockReturnValue(true);
    resumeMock = vi.fn().mockReturnValue(true);
    context = createMockCommandContext({
      services: {
        config: {
          isWorkflowsEnabled: () => true,
          getWorkflowRunRegistry: () => ({
            list: listMock,
            get: getMock,
            pause: pauseMock,
            resume: resumeMock,
          }),
        },
      },
      executionMode: 'interactive',
    } as unknown as Parameters<typeof createMockCommandContext>[0]);
  });

  it('returns info message when there are no runs', async () => {
    const result = await workflowsCommand.action!(context, '');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: 'No workflow runs recorded yet.',
    });
  });

  // 【補足】ワークフローツールが無効（isWorkflowsEnabled: false）でも、`mode` サブコマンドで状態確認と
  // off への切り替えはできること。また LLM のストリーミング中に実行できるのは `mode` サブコマンドだけで、
  // 親コマンド（一覧表示）はできない。無効時の一覧表示はエラーになり、レジストリに触れない。
  it('keeps status/off available with tools disabled and only the child runs while streaming', async () => {
    const state = {
      requested: true,
      available: false,
      effective: false,
      reason: 'workflow_unavailable',
    };
    const setWorkflowMode = vi.fn(async (enabled: boolean) => ({
      ...state,
      requested: enabled,
    }));
    Object.assign(context.services.config!, {
      isWorkflowsEnabled: () => false,
      isWorkflowModeSupported: () => true,
      getWorkflowMode: () => state,
      setWorkflowMode,
    });
    const mode = workflowsCommand.subCommands!.find(
      (command) => command.name === 'mode',
    )!;
    expect(workflowsCommand.canRunDuringStreaming).not.toBe(true);
    expect(mode.canRunDuringStreaming).toBe(true);
    expect(await mode.action!(context, '')).toMatchObject({
      content: expect.stringContaining('on (unavailable)'),
    });
    expect(await mode.action!(context, 'off')).toMatchObject({
      content: expect.stringContaining('Workflow mode: off'),
    });
    expect(setWorkflowMode).toHaveBeenCalledExactlyOnceWith(false);
    expect(await workflowsCommand.action!(context, '')).toMatchObject({
      messageType: 'error',
    });
    expect(listMock).not.toHaveBeenCalled();
  });

  // 【補足】モードの保存（setWorkflowMode）が失敗したら成功と報告しないこと、余分な引数は使い方エラーになること。
  it('does not report success when a mode write fails', async () => {
    Object.assign(context.services.config!, {
      isWorkflowModeSupported: () => true,
      setWorkflowMode: vi.fn().mockRejectedValue(new Error('disk unavailable')),
    });
    const mode = workflowsCommand.subCommands!.find(
      (command) => command.name === 'mode',
    )!;
    expect(await mode.action!(context, 'on')).toMatchObject({
      messageType: 'error',
      content: 'disk unavailable',
    });
    expect(await mode.action!(context, 'on extra')).toMatchObject({
      messageType: 'error',
      content: 'Usage: /workflows mode [status|on|off]',
    });
  });

  // 【補足】一覧表示で Active 区分が Recent 区分より先に表示され、現在のフェーズや「完了/起動済み」
  // エージェント数が出ることを確認する。
  it('lists active + recent buckets with active runs first', async () => {
    listMock.mockReturnValue([
      entry({
        runId: 'wf_done',
        status: 'completed',
        endTime: 1_700_000_010_000,
      }),
      entry({
        runId: 'wf_running',
        meta: { name: 'capitals', description: 'd' },
        status: 'running',
        currentPhase: 'Plan',
        phases: ['Plan'],
        agentsDispatched: 2,
        agentsCompleted: 1,
      }),
    ]);
    const result = await workflowsCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('Workflow runs (2 total · 1 active)');
    const activeIdx = result.content.indexOf('Active');
    const recentIdx = result.content.indexOf('Recent');
    // Active section comes before Recent in the output.
    // 出力では Active 区分が Recent 区分より前に来る。
    expect(activeIdx).toBeGreaterThan(-1);
    expect(recentIdx).toBeGreaterThan(activeIdx);
    expect(result.content).toContain('wf_running');
    expect(result.content).toContain('Plan');
    expect(result.content).toContain('1/2 agents');
    expect(result.content).toContain('wf_done');
    expect(result.content).toContain('capitals');
  });

  // 【補足】pausing（一時停止処理中）と paused（一時停止済み）も Active として扱い、
  // 一時停止は協調的（エージェントが区切りのよいところで止まる）であることを案内文で説明する。
  it('treats pausing and paused workflows as active and explains cooperative controls', async () => {
    listMock.mockReturnValue([
      entry({ runId: 'wf_pausing', status: 'pausing', startTime: 2 }),
      entry({ runId: 'wf_paused', status: 'paused', startTime: 1 }),
      entry({
        runId: 'wf_done',
        status: 'completed',
        startTime: 3,
        endTime: 4,
      }),
    ]);

    const result = await workflowsCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');

    expect(result.content).toContain('Workflow runs (3 total · 2 active)');
    expect(result.content.indexOf('wf_pausing')).toBeLessThan(
      result.content.indexOf('Recent'),
    );
    expect(result.content.indexOf('wf_paused')).toBeLessThan(
      result.content.indexOf('Recent'),
    );
    // Oldest startTime first inside the Active bucket — the entries
    // above are registered in exactly the inverse order, so a dropped
    // or flipped sort would still keep both rows before 'Recent'.
    // 日本語
    // Active 区分の中では startTime の古い順。上のエントリはちょうど逆順で登録しているので、
    // ソートが抜けたり逆になったりしても両方の行が 'Recent' より前に来るだけで見逃してしまう。
    // そのため 2 行の相対順序もここで確認する。
    expect(result.content.indexOf('wf_paused')).toBeLessThan(
      result.content.indexOf('wf_pausing'),
    );
    expect(result.content).toContain('Background tasks');
    expect(result.content).toContain('Background tasks + p');
    expect(result.content).toContain('cooperative');
  });

  // 【補足】Active な実行が 0 件のときは Active の見出し自体を出さない。
  it('omits the Active section header when there are zero active runs', async () => {
    listMock.mockReturnValue([
      entry({
        runId: 'wf_done',
        status: 'completed',
        endTime: 1_700_000_010_000,
      }),
    ]);

    const result = await workflowsCommand.action!(context, '');

    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('Workflow runs (1 total · 0 active)');
    expect(result.content).not.toContain('Active');
    expect(result.content).toContain('Recent');
  });

  // 【補足】対話 UI 向けの操作ヒント（Tip:）は非対話モードでは出さない。
  it('omits the interactive tip in non_interactive / acp modes', async () => {
    const ctx = createMockCommandContext({
      services: {
        config: {
          isWorkflowsEnabled: () => true,
          getWorkflowRunRegistry: () => ({ list: listMock, get: getMock }),
        },
      },
      executionMode: 'non_interactive',
    } as unknown as Parameters<typeof createMockCommandContext>[0]);
    listMock.mockReturnValue([entry()]);
    const result = await workflowsCommand.action!(ctx, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).not.toMatch(/Tip:/);
  });

  // 【補足】`p <runId>` は状態に応じて動作が変わる: running なら pause、paused なら resume を要求する。
  it('pauses a live running workflow with p <runId>', async () => {
    getMock.mockReturnValue(entry({ runId: 'wf_running', status: 'running' }));

    const result = await workflowsCommand.action!(context, 'p wf_running');

    expect(pauseMock).toHaveBeenCalledWith('wf_running');
    expect(resumeMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('Cooperative pause requested');
  });

  it('reports the terminal status for a retained terminal foreground run', async () => {
    // The terminal gate runs before the foreground gate: a completed
    // foreground run gets the same wording as a snapshot-only hit,
    // never the foreground wording (which implies backgrounding would
    // help — impossible once settled).
    // 日本語
    // 「終了済みか」の判定は「フォアグラウンドか」の判定より先に行われる。完了したフォアグラウンド実行には、
    // スナップショットのみで見つかった場合と同じ文言を返し、フォアグラウンド向けの文言
    // （バックグラウンドにすれば操作できると示唆するもの。終了後はもう不可能）は決して返さない。
    getMock.mockReturnValue(
      entry({
        runId: 'wf_fore_done',
        status: 'completed',
        isBackgrounded: false,
        endTime: 1_700_000_010_000,
      }),
    );

    const result = await workflowsCommand.action!(context, 'p wf_fore_done');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content:
        'Workflow wf_fore_done is completed and cannot be paused or resumed.',
    });
    expect(pauseMock).not.toHaveBeenCalled();
    expect(resumeMock).not.toHaveBeenCalled();
  });

  // 【補足】フォアグラウンド実行（ユーザーの会話をブロックして実行中のもの）は一時停止できない。
  it('explains that foreground workflows cannot be paused', async () => {
    getMock.mockReturnValue(
      entry({
        runId: 'wf_foreground',
        status: 'running',
        isBackgrounded: false,
      }),
    );

    const result = await workflowsCommand.action!(context, 'p wf_foreground');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content:
        'Foreground workflow runs cannot be paused or resumed; only background runs support cooperative pause.',
    });
    expect(pauseMock).not.toHaveBeenCalled();
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('resumes a live paused workflow with p <runId>', async () => {
    getMock.mockReturnValue(entry({ runId: 'wf_paused', status: 'paused' }));

    const result = await workflowsCommand.action!(context, 'p wf_paused');

    expect(resumeMock).toHaveBeenCalledWith('wf_paused');
    expect(pauseMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('Resume requested');
  });

  // 【補足】状態を確認してから pause/resume を呼ぶまでの間に状態が変わった（レジストリが false を返した）
  // 競合ケースでは、「状態が変わったため操作できなかった」とエラーを返す。
  it.each([
    ['running', 'paused', 'pause'],
    ['paused', 'resumed', 'resume'],
  ] as const)(
    'reports a state race when a %s workflow cannot be %s',
    async (status, operation, registryOperation) => {
      const operationMock =
        registryOperation === 'pause' ? pauseMock : resumeMock;
      operationMock.mockReturnValue(false);
      getMock.mockReturnValue(
        entry({ runId: 'wf_racing', status, isBackgrounded: true }),
      );

      const result = await workflowsCommand.action!(context, 'p wf_racing');

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: `Workflow wf_racing could not be ${operation} because its state changed.`,
      });
    },
  );

  // 【補足】pausing 中は警告（まだ停止処理中）、終了済みはエラー（操作不可）で、どちらもレジストリを呼ばない。
  it.each([
    ['pausing', 'still pausing', 'warning'],
    ['completed', 'cannot be paused or resumed', 'error'],
  ] as const)(
    'rejects p for a %s workflow',
    async (status, message, messageType) => {
      getMock.mockReturnValue(entry({ runId: 'wf_target', status }));

      const result = await workflowsCommand.action!(context, 'p wf_target');

      expect(pauseMock).not.toHaveBeenCalled();
      expect(resumeMock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ type: 'message', messageType });
      if (!result || result.type !== 'message') throw new Error('no result');
      expect(result.content).toContain(message);
    },
  );

  // 【補足】存在しない runId や、引数の数が不正な `p` コマンドを拒否する。
  it('rejects p for targets unknown to both registry and snapshots', async () => {
    const unknown = await workflowsCommand.action!(context, 'p wf_missing');
    const malformed = await workflowsCommand.action!(context, 'p');
    // The >2-token shape must hit the same usage guard — a loosened
    // `!== 2` check would silently act on the first runId and ignore
    // the trailing argument.
    // 日本語
    // 3 トークン以上の形も同じ使い方チェックに引っかからなければならない。チェックを `!== 2` から
    // 緩めてしまうと、最初の runId に対して黙って操作し、後ろの余分な引数を無視してしまうため。
    const trailing = await workflowsCommand.action!(context, 'p wf_x extra');

    expect(unknown).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: 'Unknown live workflow runId: wf_missing',
    });
    expect(malformed).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: 'Usage: /workflows p <runId>',
    });
    expect(trailing).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: 'Usage: /workflows p <runId>',
    });
    expect(pauseMock).not.toHaveBeenCalled();
    expect(resumeMock).not.toHaveBeenCalled();
  });

  // 【補足】正しい形式なら使い方チェックを通過し、実際に pause が呼ばれることの確認（チェックが厳しすぎないこと）。
  it('proceeds past the usage guard for a well-formed p <runId> command', async () => {
    getMock.mockReturnValue(entry({ runId: 'wf_guard', status: 'running' }));

    const result = await workflowsCommand.action!(context, 'p wf_guard');

    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).not.toContain('Usage:');
    expect(pauseMock).toHaveBeenCalledWith('wf_guard');
  });

  // 【補足】一時停止操作は対話 TUI 専用。非対話/ACP モードではエラーにする。
  it.each(['non_interactive', 'acp'] as const)(
    'does not expose pause control in %s mode',
    async (executionMode) => {
      const ctx = createMockCommandContext({
        services: {
          config: {
            isWorkflowsEnabled: () => true,
            getWorkflowRunRegistry: () => ({
              list: listMock,
              get: getMock,
              pause: pauseMock,
              resume: resumeMock,
            }),
          },
        },
        executionMode,
      } as unknown as Parameters<typeof createMockCommandContext>[0]);
      getMock.mockReturnValue(
        entry({ runId: 'wf_running', status: 'running' }),
      );

      const result = await workflowsCommand.action!(ctx, 'p wf_running');

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content:
          'Workflow pause controls are available only in the interactive TUI.',
      });
      expect(pauseMock).not.toHaveBeenCalled();
      expect(resumeMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】詳細表示: 既知の runId に対して名前・用途・エージェント数・フェーズ・ログを項目ごとに表示する。
  it('detail view: known runId returns full per-field dump', async () => {
    const detail = entry({
      runId: 'wf_target',
      meta: {
        name: 'demo',
        description: 'd',
        whenToUse: 'when stuff',
      },
      status: 'completed',
      phases: ['A', 'B'],
      agentsDispatched: 3,
      agentsCompleted: 3,
      recentLogs: ['log1', 'log2'],
      endTime: 1_700_000_010_000,
    });
    getMock.mockImplementation((id) =>
      id === 'wf_target' ? detail : undefined,
    );
    const result = await workflowsCommand.action!(context, 'wf_target');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.messageType).toBe('info');
    expect(result.content).toContain('Workflow wf_target');
    expect(result.content).toContain('name        : demo');
    expect(result.content).toContain('whenToUse   : when stuff');
    expect(result.content).toContain('agents      : 3/3');
    expect(result.content).toContain('· A');
    expect(result.content).toContain('· B');
    expect(result.content).toContain('log1');
    expect(result.content).toContain('log2');
  });

  it('detail view: unknown runId returns clear error', async () => {
    getMock.mockReturnValue(undefined);
    const result = await workflowsCommand.action!(context, 'wf_missing');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: 'Unknown workflow runId: wf_missing',
    });
  });

  // 【補足】詳細表示のうち「結果（result）」と「失敗」の見せ方をまとめて検証するグループ。
  // live() は指定した内容の実行をレジストリから取得できるように getMock を設定するヘルパー。
  describe('detail view: results and failures', () => {
    function live(overrides: Partial<WorkflowTask>) {
      const target = entry({ runId: 'wf_live', ...overrides });
      getMock.mockImplementation((id) =>
        id === 'wf_live' ? target : undefined,
      );
      return target;
    }

    // 【補足】完了した実行の結果、失敗したエージェント（dispatch が failed のもの）、スクリプトが報告した
    // 失敗（result.failed / result.errors）を別々の見出しで表示する。キャンセルされたエージェントは失敗に含めない。
    // 表示処理が元の task オブジェクトを書き換えていないことも確認する。
    it('shows a completed result, failed agents, and reported failures apart', async () => {
      const target = live({
        status: 'completed',
        result: {
          marker: 'RESULT_MARKER',
          failed: ['REPORTED'],
          errors: [new Error('SCRIPT_ERR')],
        },
        dispatches: [
          dispatch('ok', 'completed'),
          dispatch('hit', 'cached'),
          dispatch('stopped', 'cancelled', 'cancelled error'),
          dispatch('lost-1', 'failed', 'HTTP 400'),
          dispatch('lost-2', 'failed'),
        ],
      });
      const result = await content(context, 'wf_live');

      // A completed run that reports failures is still a completed run, and
      // asking about it is a successful query.
      // 日本語
      // 失敗を報告した完了済みの実行も完了は完了であり、それを問い合わせること自体は成功したクエリ
      // （つまり messageType は error ではなく info）。
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('status      : completed');
      expect(result.content).toContain(
        [
          '  Failed agents (2)',
          '    [lost-1] HTTP 400',
          '    [lost-2] dispatch failed',
          '',
          '  Reported failures',
          '    Reported failed: ["REPORTED"]',
          '    Reported errors: ["Error: SCRIPT_ERR"]',
          '',
          '  Result',
          '    {',
          '      "marker": "RESULT_MARKER",',
        ].join('\n'),
      );
      expect(result.content).not.toContain('cancelled error');
      expect(result.content).not.toContain('snapshotFile');
      expect(target.result).toEqual(
        expect.objectContaining({ marker: 'RESULT_MARKER' }),
      );
      expect(target.status).toBe('completed');
    });

    // 【補足】失敗エージェントは最大 10 件まで表示し、超えた分は「… and N more failures omitted」とまとめる。
    it('names how many failed agents were left out past the cap', async () => {
      live({
        status: 'completed',
        dispatches: Array.from({ length: 12 }, (_, i) =>
          dispatch(`lost-${i}`, 'failed', `E${i}`),
        ),
      });
      const result = await content(context, 'wf_live');
      expect(result.content).toContain('  Failed agents (12)');
      expect(result.content).toContain('    [lost-9] E9');
      expect(result.content).not.toContain('[lost-10]');
      expect(result.content).toContain('    … and 2 more failures omitted');
    });

    // 【補足】undefined / null / false / 0 / 空文字はどれも「偽っぽい値」だが、表示上は区別できること。
    it.each([
      [undefined, '(workflow returned no value)'],
      [null, 'null'],
      [false, 'false'],
      [0, '0'],
      ['', '""'],
    ])('keeps a %j result distinct', async (value, text) => {
      live({ status: 'completed', result: value });
      const result = await content(context, 'wf_live');
      expect(result.content.endsWith(`  Result\n    ${text}`)).toBe(true);
    });

    // 【補足】まだ終了していない実行では、途中の result を表示しない。
    it.each(['running', 'pausing', 'paused'] as const)(
      'shows no result while the run is %s',
      async (status) => {
        live({ status, result: 'not yet' });
        const result = await content(context, 'wf_live');
        expect(result.content).not.toContain('Result');
        expect(result.content).not.toContain('not yet');
      },
    );

    // 【補足】失敗・キャンセルされた実行も、問い合わせとしては成功（info）でエラー文を表示する。
    it.each(['failed', 'cancelled'] as const)(
      'keeps a %s run without a result, as a successful query',
      async (status) => {
        live({ status, error: 'RUN_ERR' });
        const result = await content(context, 'wf_live');
        expect(result.messageType).toBe('info');
        expect(result.content).toContain(`status      : ${status}`);
        expect(result.content).toContain('error       : RUN_ERR');
        expect(result.content).not.toContain('Result');
      },
    );

    // 【補足】実行エラー文から ANSI エスケープや Unicode の双方向制御文字（‮ など。文字の表示順を
    // 入れ替えて偽装に使われる）を取り除き、改行はインデントを付けて整形し、長すぎる場合は切り詰める。
    it('cleans and bounds the run error', async () => {
      live({
        status: 'failed',
        error: `\x1b[31mRED\x1b[0m\u202e\tline1\nline2${'e'.repeat(5000)}`,
      });
      const result = await content(context, 'wf_live');
      const error = result.content.slice(result.content.indexOf('error'));
      expect(error).toContain('error       : RED  line1\n    line2');
      expect(error).not.toContain('\x1b');
      expect(error).not.toContain('\u202e');
      expect(error).toContain('… (truncated)');
      expect(error.length).toBeLessThan(4_200);
    });

    // 【補足】失敗エージェントのラベルからも双方向（bidi）制御文字を除去する。
    it('strips bidi controls from failed agent labels', async () => {
      live({
        status: 'failed',
        dispatches: [dispatch('build\u202ekcab\u2066', 'failed', 'HTTP 400')],
      });
      const result = await content(context, 'wf_live');
      expect(result.content).toContain('    [buildkcab] HTTP 400');
      expect(result.content).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
    });

    // 【補足】長い結果は 25000 文字でプレビューを切り詰め、その旨を表示する。
    it('bounds a long result and says the preview was truncated', async () => {
      live({ status: 'completed', result: 'x'.repeat(30_000) });
      const result = await content(context, 'wf_live');
      expect(result.content).toContain('x… (truncated)');
      expect(result.content).toContain(
        '    (preview truncated to 25000 characters)',
      );
    });

    // 【補足】詳細表示は実行モード（対話/非対話/ACP）に関係なく同じ内容になる。
    it('renders the same detail in every execution mode', async () => {
      live({
        status: 'completed',
        result: { failed: ['F'] },
        dispatches: [dispatch('lost', 'failed', 'E')],
        endTime: 1_700_000_005_000,
      });
      const outputs = [];
      for (const executionMode of [
        'interactive',
        'non_interactive',
        'acp',
      ] as const) {
        outputs.push(await content({ ...context, executionMode }, 'wf_live'));
      }
      expect(outputs[1]).toEqual(outputs[0]);
      expect(outputs[2]).toEqual(outputs[0]);
    });
  });

  // 【補足】runId 引数の前後の空白は除去してから検索する。
  it('argument is trimmed before lookup', async () => {
    const target = entry({ runId: 'wf_t' });
    getMock.mockImplementation((id) => (id === 'wf_t' ? target : undefined));
    const result = await workflowsCommand.action!(context, '  wf_t  ');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('Workflow wf_t');
  });

  // ── P5: budget surfacing in list + detail ──────────────────────────────
  // ── P5: 一覧と詳細でのトークン予算（budget）表示 ──
  // 【補足】ワークフローは消費トークン数（tokensSpent）と上限（tokenBudgetTotal、null なら上限なし）を持つ。

  it('P5: list row chips tokens/cap when capped (R1 #7: uses formatTokenCount)', async () => {
    listMock.mockReturnValue([
      entry({
        runId: 'wf_capped',
        status: 'running',
        tokensSpent: 1500,
        tokenBudgetTotal: 10_000,
      }),
    ]);
    const result = await workflowsCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    // R1 #7: `formatTokenCount` renders 1500 as `1.5k` and 10000 as `10k`.
    // R1 #7: `formatTokenCount` は 1500 を `1.5k`、10000 を `10k` と表示する。
    expect(result.content).toContain('1.5k/10kt');
  });

  it('P5: list row chips plain spent when uncapped', async () => {
    listMock.mockReturnValue([
      entry({
        runId: 'wf_uncapped',
        status: 'running',
        tokensSpent: 500,
        tokenBudgetTotal: null,
      }),
    ]);
    const result = await workflowsCommand.action!(context, '');
    if (!result || result.type !== 'message') throw new Error('no result');
    // < 1000 renders as the raw integer.
    // 1000 未満はそのままの整数で表示する。
    expect(result.content).toContain('500t');
    // No slash → no cap rendered.
    // スラッシュなし → 上限は表示されない。
    expect(result.content).not.toMatch(/500\/\d+t/);
  });

  it('P5: detail view renders tokens, cap, and per-phase chips (R1 #7: formatTokenCount)', async () => {
    const perPhase = new Map<string | null, number>([
      ['Find', 300],
      ['Verify', 150],
    ]);
    const detail = entry({
      runId: 'wf_detail',
      status: 'completed',
      phases: ['Find', 'Verify'],
      tokensSpent: 450,
      tokenBudgetTotal: 1000,
      perPhaseTokens: perPhase,
      endTime: 1_700_000_010_000,
    });
    getMock.mockImplementation((id) =>
      id === 'wf_detail' ? detail : undefined,
    );
    const result = await workflowsCommand.action!(context, 'wf_detail');
    if (!result || result.type !== 'message') throw new Error('no result');
    // R1 #7: per-phase counts render via `formatTokenCount` (< 1000 = raw).
    // R1 #7: フェーズごとの件数も `formatTokenCount` で表示する（1000 未満はそのまま）。
    expect(result.content).toContain('tokens      : 450');
    expect(result.content).toContain('cap         : 1.0k');
    expect(result.content).toContain('· Find · 300t');
    expect(result.content).toContain('· Verify · 150t');
  });

  // 【補足】Map のキー null は「どのフェーズにも属さない（フェーズ開始前の）消費」を表す番兵値（sentinel）。
  it('P5 R1 #6: detail view surfaces null-sentinel as "(no phase)" row', async () => {
    const perPhase = new Map<string | null, number>([
      [null, 75], // pre-phase spend （フェーズ開始前の消費）
      ['Plan', 200],
    ]);
    const detail = entry({
      runId: 'wf_pre',
      status: 'completed',
      phases: ['Plan'],
      tokensSpent: 275,
      tokenBudgetTotal: null,
      perPhaseTokens: perPhase,
      endTime: 1_700_000_010_000,
    });
    getMock.mockImplementation((id) => (id === 'wf_pre' ? detail : undefined));
    const result = await workflowsCommand.action!(context, 'wf_pre');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('· Plan · 200t');
    // R1 #6 fix: the null-sentinel attribution is no longer hidden.
    // R1 #6 の修正: null 番兵値に帰属する消費をもう隠さない。
    expect(result.content).toContain('· (no phase) · 75t');
  });

  it('P5: detail view renders "(no cap)" when uncapped', async () => {
    const detail = entry({
      runId: 'wf_uncapped',
      status: 'completed',
      tokensSpent: 0,
      tokenBudgetTotal: null,
    });
    getMock.mockImplementation((id) =>
      id === 'wf_uncapped' ? detail : undefined,
    );
    const result = await workflowsCommand.action!(context, 'wf_uncapped');
    if (!result || result.type !== 'message') throw new Error('no result');
    expect(result.content).toContain('tokens      : 0');
    expect(result.content).toContain('cap         : (no cap)');
  });

  // ── P7b: persisted snapshots merged into the listing + detail view ─────
  // ── P7b: ディスクに保存したスナップショットを一覧と詳細表示に統合する ──
  // 【補足】メモリ上のレジストリはプロセス終了で消えるため、終了した実行は JSON スナップショットとして保存され、
  // CLI 再起動後も /workflows で参照できる。ここではその統合ロジックを検証する。
  describe('P7b: persisted snapshots', () => {
    const tmpDirs: string[] = [];

    function snapshot(
      overrides: Partial<WorkflowSnapshot> = {},
    ): WorkflowSnapshot {
      return {
        runId: 'wf_snap',
        meta: null,
        status: 'completed',
        script: '',
        phases: [],
        agentsDispatched: 0,
        agentsCompleted: 0,
        tokensSpent: 0,
        tokenBudgetTotal: null,
        perPhaseTokens: [],
        recentLogs: [],
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_005_000,
        ...overrides,
      };
    }

    // Write snapshot JSON files into a fresh temp dir and return a context
    // whose `config.storage.getWorkflowRunsDir()` points at it. This drives
    // the real `listWorkflowSnapshots` (no module mocking).
    // 日本語
    // スナップショットの JSON ファイルを新しい一時ディレクトリに書き、`config.storage.getWorkflowRunsDir()`
    // がそこを指すコンテキストを返す。これにより本物の `listWorkflowSnapshots` が動く（モジュールのモック不要）。
    async function ctxWithSnapshots(
      snaps: Array<Partial<WorkflowSnapshot>>,
      mode: 'interactive' | 'non_interactive' = 'interactive',
    ): Promise<CommandContext> {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-snap-'));
      tmpDirs.push(dir);
      for (const s of snaps) {
        const snap = snapshot(s);
        await fs.writeFile(
          path.join(dir, `${snap.runId}.json`),
          JSON.stringify(snap),
          'utf8',
        );
      }
      return createMockCommandContext({
        services: {
          config: {
            isWorkflowsEnabled: () => true,
            getWorkflowRunRegistry: () => ({ list: listMock, get: getMock }),
            storage: {
              getWorkflowRunsDir: () => dir,
              getWorkflowRunSnapshotPath: (runId: string) =>
                path.join(dir, `${runId}.json`),
            },
          },
        },
        executionMode: mode,
      } as unknown as Parameters<typeof createMockCommandContext>[0]);
    }

    // 【補足】各テストで作った一時ディレクトリをまとめて削除する。splice(0) は配列を空にしつつ中身を取り出す。
    afterEach(async () => {
      await Promise.all(
        tmpDirs
          .splice(0)
          .map((d) =>
            fs.rm(d, { recursive: true, force: true }).catch(() => {}),
          ),
      );
    });

    // 【補足】メモリ上に実行がなくても、ディスクのスナップショットが Recent に表示される（再起動後の想定）。
    it('surfaces a persisted run in Recent when the live registry is empty', async () => {
      listMock.mockReturnValue([]);
      const ctx = await ctxWithSnapshots([
        { runId: 'wf_persisted', meta: { name: 'oldrun', description: 'd' } },
      ]);
      const result = await workflowsCommand.action!(ctx, '');
      if (!result || result.type !== 'message') throw new Error('no result');
      expect(result.content).toContain('Workflow runs (1 total · 0 active)');
      expect(result.content).toContain('Recent');
      expect(result.content).toContain('wf_persisted');
      expect(result.content).toContain('oldrun');
    });

    // 【補足】同じ runId がメモリとディスクの両方にある場合はメモリ側（最新）を優先し、二重表示しない。
    it('live registry entry shadows a same-runId snapshot (no duplicate row)', async () => {
      listMock.mockReturnValue([
        entry({
          runId: 'wf_dup',
          meta: { name: 'live-name', description: 'd' },
          status: 'completed',
          endTime: 1_700_000_010_000,
        }),
      ]);
      const ctx = await ctxWithSnapshots([
        { runId: 'wf_dup', meta: { name: 'disk-name', description: 'd' } },
      ]);
      const result = await workflowsCommand.action!(ctx, '');
      if (!result || result.type !== 'message') throw new Error('no result');
      // Exactly one entry total; the live entry's meta wins, disk is dropped.
      // 合計はちょうど 1 件。メモリ上のエントリの meta が優先され、ディスク側は捨てられる。
      expect(result.content).toContain('Workflow runs (1 total · 0 active)');
      expect(result.content).toContain('live-name');
      expect(result.content).not.toContain('disk-name');
      expect(result.content.match(/wf_dup/g)?.length).toBe(1);
    });

    // 【補足】詳細表示でレジストリに見つからなければスナップショットを探す。perPhaseTokens はディスク上では
    // Map ではなく [キー, 値] の配列として保存されている（JSON は Map を表現できないため）。
    it('detail view falls back to a persisted snapshot on registry miss', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_old',
          meta: { name: 'demo', description: 'd' },
          phases: ['A', 'B'],
          agentsDispatched: 2,
          agentsCompleted: 2,
          recentLogs: ['log-from-disk'],
          perPhaseTokens: [['A', 300]],
          tokensSpent: 300,
        },
      ]);
      const result = await workflowsCommand.action!(ctx, 'wf_old');
      if (!result || result.type !== 'message') throw new Error('no result');
      expect(result.messageType).toBe('info');
      expect(result.content).toContain('Workflow wf_old');
      expect(result.content).toContain('· A · 300t');
      expect(result.content).toContain('· B');
      expect(result.content).toContain('log-from-disk');
    });

    // 【補足】どちらにもない runId はエラー。
    it('detail view errors when neither registry nor snapshots have the runId', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([{ runId: 'wf_other' }]);
      const result = await workflowsCommand.action!(ctx, 'wf_ghost');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: 'Unknown workflow runId: wf_ghost',
      });
    });

    it('p falls back to a persisted snapshot and reports the terminal status', async () => {
      // The listing merges snapshots into Recent and the detail view
      // resolves them, so /workflows p for a snapshot-only runId must
      // give the same terminal wording a still-retained run gets —
      // 日本語
      // 一覧はスナップショットを Recent に統合し、詳細表示もスナップショットを解決する。したがって
      // スナップショットのみの runId に対する /workflows p も、まだメモリに保持されている実行と同じ
      // 「終了済み」の文言を返すべきであり、「Unknown live workflow runId」と一覧表示に矛盾してはいけない。
      // not contradict the listing with "Unknown live workflow runId".
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        { runId: 'wf_old', status: 'completed' },
      ]);
      const result = await workflowsCommand.action!(ctx, 'p wf_old');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content:
          'Workflow wf_old is completed and cannot be paused or resumed.',
      });
    });

    // 【補足】結果の Error オブジェクトは素の JSON 化では `{}` になって情報が失われる。そこで保存時に作った
    // 表示用プレビュー（resultPreview）を使い、再起動後も「Error: KEPT」のように表示できることを確認する。
    // 実在が確認できたスナップショットファイルのパス（snapshotFile）も表示する。
    it('shows the stored preview and the confirmed snapshot file after a restart', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_0a',
          // What plain JSON kept of the result; the preview kept more.
          // 素の JSON が結果から残せた内容。プレビューの方がより多くを残している。
          result: { errors: [{}] },
          resultPreview: buildWorkflowResultPreview({
            errors: [new Error('KEPT')],
          }),
          dispatches: [dispatch('lost', 'failed', 'HTTP 400')],
        },
      ]);
      const result = await content(ctx, 'wf_0a');
      expect(result.content).toMatch(/snapshotFile: .*wf_0a\.json/);
      expect(result.content).toContain('    [lost] HTTP 400');
      expect(result.content).toContain('    Reported errors: ["Error: KEPT"]');
      expect(result.content).toContain('"Error: KEPT"');
      expect(result.content).not.toContain('older snapshot');
    });

    // 【補足】「結果が undefined だった」と「古い形式のスナップショットで結果を記録していなかった」を区別して表示する。
    it('tells an undefined result from one an older snapshot never recorded', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_0b',
          resultPreview: buildWorkflowResultPreview(undefined),
        },
        { runId: 'wf_0c' },
      ]);
      expect((await content(ctx, 'wf_0b')).content).toContain(
        '  Result\n    (workflow returned no value)',
      );
      const legacy = (await content(ctx, 'wf_0c')).content;
      expect(legacy).toContain(
        '  Result\n    (this snapshot did not record a result)',
      );
      expect(legacy).toContain('older snapshot');
      expect(legacy).not.toContain('returned no value');
    });

    // 【補足】プレビューのない古いスナップショットでは、残っている JSON をそのまま表示し、Error/Map/Set などの
    // 情報が欠けている可能性があると注記する。
    it('renders what an older snapshot kept, and says it may be incomplete', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        { runId: 'wf_0d', result: { err: {}, failed: ['F'] } },
      ]);
      const result = (await content(ctx, 'wf_0d')).content;
      expect(result).toContain('    Reported failed: ["F"]');
      expect(result).toContain('"err": {}');
      expect(result).toContain(
        '(older snapshot: result details such as Error, Map, and Set values may be incomplete)',
      );
      // No dispatch record is not the same as no failures.
      // dispatch の記録がないことは「失敗がない」こととは違う（記録されていないと表示する）。
      expect(result).toContain(
        '  Failed agents: not recorded in this snapshot',
      );
    });

    // 【補足】古いスナップショットで JSON 化により空オブジェクト `{}` になってしまった報告済み失敗は、意味がないので表示しない。
    it('leaves out reported failures plain JSON emptied in an older snapshot', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_12',
          // Stored from { errors: [Error], failed: [Map, Set] }; a literal
          // '{}' string is data and stays.
          // 日本語
          // 元は { errors: [Error], failed: [Map, Set] } から保存されたもの。文字列リテラルの '{}' は
          // データそのものなので残す。
          result: { errors: [{}], failed: [{}, {}], error: '{}' },
        },
      ]);
      const result = (await content(ctx, 'wf_12')).content;
      expect(result).not.toContain('Reported errors');
      expect(result).not.toContain('Reported failed');
      expect(result).toContain('  Reported failures\n    Reported error: {}');
      expect(result).toContain('older snapshot');
    });

    // 【補足】文字列や数値は JSON で失われる情報がないので、「古いスナップショットで不完全かも」と注記しない。
    it.each([
      ['a string', 'verbatim', '    verbatim'],
      ['a number', 42, '    42'],
    ])(
      'does not call %s an older snapshot kept incomplete',
      async (_kind, stored, shown) => {
        getMock.mockReturnValue(undefined);
        const ctx = await ctxWithSnapshots([
          { runId: 'wf_13', result: stored },
        ]);
        const result = (await content(ctx, 'wf_13')).content;
        expect(result).toContain(`  Result\n${shown}`);
        expect(result).not.toContain('older snapshot');
      },
    );

    // 【補足】JSON 化できない値（bigint など）の代わりに保存されたプレースホルダー文字列には注記を付ける。
    it('still notes the placeholder an older snapshot stored for an unserializable result', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        { runId: 'wf_14', result: '(non-JSON-serializable bigint)' },
      ]);
      expect((await content(ctx, 'wf_14')).content).toContain('older snapshot');
    });

    // 【補足】スナップショットのファイルは手で編集されうるので、プレビューも表示前に制御文字を除去する。
    it('cleans a hand-edited preview before showing it', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_0e',
          resultPreview: {
            text: '\x1b[31mRED\x1b[0m\u202e\nnext',
            truncated: false,
            reportedFailures: ['Reported failed: \x1b[2Jboom'],
          },
        },
      ]);
      const result = (await content(ctx, 'wf_0e')).content;
      expect(result).toContain('    RED\n    next');
      expect(result).toContain('    Reported failed: boom');
      expect(result).not.toContain('\x1b');
      expect(result).not.toContain('\u202e');
      // Removing controls shortened the text; nothing was truncated.
      // 制御文字の除去で文字列が短くなっただけで、切り詰めは発生していない。
      expect(result).not.toContain('preview truncated');
    });

    // 【補足】保存済みプレビューが記録した「切り詰め済み」フラグは表示に引き継ぐ。
    it('keeps the truncation notice a stored preview recorded', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_11',
          resultPreview: {
            text: 'short\u2026 (truncated)',
            truncated: true,
            reportedFailures: [],
          },
        },
      ]);
      expect((await content(ctx, 'wf_11')).content).toContain(
        '    (preview truncated to 25000 characters)',
      );
    });

    // 【補足】クリーニング（タブ文字の展開など）で逆に長くなったプレビューも上限で切り詰め、その旨を表示する。
    it('bounds a stored preview that cleaning widened, and says so', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_15',
          resultPreview: {
            text: '\t'.repeat(25_000),
            truncated: false,
            reportedFailures: [],
          },
        },
      ]);
      const result = (await content(ctx, 'wf_15')).content;
      expect(result).toContain(' … (truncated)');
      expect(result).toContain('    (preview truncated to 25000 characters)');
    });

    // 【補足】詳細表示でも同じ runId ならメモリ上のエントリを優先し、古いスナップショットの結果は出さない。
    it('prefers the live entry over a same-runId snapshot', async () => {
      getMock.mockImplementation((id) =>
        id === 'wf_0f'
          ? entry({ runId: 'wf_0f', status: 'running' })
          : undefined,
      );
      const ctx = await ctxWithSnapshots([
        {
          runId: 'wf_0f',
          result: 'OLD',
          resultPreview: buildWorkflowResultPreview('OLD'),
        },
      ]);
      const result = (await content(ctx, 'wf_0f')).content;
      expect(result).toContain('status      : running');
      expect(result).not.toContain('OLD');
      expect(result).not.toContain('snapshotFile');
    });

    // 【補足】ファイル名と中身の runId が一致しないなど、そのファイルが本当にその実行のスナップショットだと
    // 確認できない場合は snapshotFile を表示しない（誤ったパスを案内しないため）。
    it('omits the snapshot file when it cannot be confirmed', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([{ runId: 'not_a_run' }]);
      const dir = tmpDirs.at(-1)!;
      // Listed under another file name than the run's own.
      // 実行自身のファイル名とは別のファイル名で保存されている状態を作る。
      await fs.writeFile(
        path.join(dir, 'copy.json'),
        JSON.stringify(snapshot({ runId: 'wf_10' })),
      );
      expect((await content(ctx, 'not_a_run')).content).not.toContain(
        'snapshotFile',
      );
      expect((await content(ctx, 'wf_10')).content).not.toContain(
        'snapshotFile',
      );
    });

    // 【補足】`p` でもレジストリにもスナップショットにもない runId は「Unknown live workflow runId」。
    it('p still reports unknown for a runId absent from registry and snapshots', async () => {
      getMock.mockReturnValue(undefined);
      const ctx = await ctxWithSnapshots([{ runId: 'wf_other' }]);
      const result = await workflowsCommand.action!(ctx, 'p wf_ghost');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: 'Unknown live workflow runId: wf_ghost',
      });
    });
  });
});

// 【補足】snapshotToTask はディスクのスナップショットを WorkflowTask 形式に変換する関数。
// 再起動をまたいでも、親セッション ID・元の runId・開始モード（retry など）という「系譜（lineage）」情報が
// 失われないことを確認する。
describe('snapshotToTask', () => {
  it('preserves persisted lineage fields across the restart boundary', () => {
    const task = snapshotToTask({
      runId: 'wf_lineage',
      parentSessionId: 'original-chat',
      sourceRunId: 'wf_origin',
      startMode: 'retry',
      meta: null,
      status: 'completed',
      script: '',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_005_000,
    });

    expect(task.parentSessionId).toBe('original-chat');
    expect(task.sourceRunId).toBe('wf_origin');
    expect(task.startMode).toBe('retry');
  });
});
