/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BASH_OUTPUT_TRUNCATION_BUFFER,
  MAX_BASH_OUTPUT_SIZE,
  TaskRegistry,
} from './task-registry.js';
import type { SubagentProgress } from '../agents/types.js';
import type { Message } from '../protocol/transcript/message.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { isAgentTask } from './unified-task.js';
import type {
  AgentUnifiedTask,
  BashUnifiedTask,
  InternalAgentUnifiedTask,
  WorkflowUnifiedTask,
} from './unified-task.js';

// 【補足】このファイルの役割: TaskRegistry（バックグラウンドタスクのメモリ上の台帳）のテスト。
// TaskRegistry は種類の異なるタスクを「UnifiedTask」という共通の形で管理する:
//   - local_bash: バックグラウンドで実行中のシェルコマンド（ID は 'b-...'）
//   - local_agent / in_process_teammate: サブエージェントやチームメイトのエージェント（ID は 'a-...'）
//   - local_workflow: 複数エージェントを束ねるワークフロー実行（ID は 'wf-...'）
//   - internal_agent: メモリ抽出など内部用のバックグラウンドサービス
// 主な検証観点: 出力サイズの上限、エージェント同時実行数（スロット）の制御、進捗更新の間引き（throttle）、
// 会話ログ（liveMessages）の保持量、終了済みタスクの退避（evict）、ワークフローの一時停止・停止。
// TUI のタスク一覧表示や SDK のイベント、セッション終了判定の土台になるクラス。

// 【補足】以下 create* 関数は各種タスクの最小限のフィクスチャを作るファクトリ。テストごとに新しいオブジェクトを返す。
function createBashTask(output = ''): BashUnifiedTask {
  return {
    id: 'b-1',
    type: 'local_bash',
    status: 'running',
    description: 'background command',
    startTime: Date.now(),
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    command: 'long command',
    isBackgrounded: true,
    output,
  };
}

// 【補足】hasUnfinishedBackgroundTasks(sessionId, businessId) の判定を検証する（describe の外に置かれたトップレベルのテスト）。
//   1. 同じセッション・業務の実行中バックグラウンド bash があれば true。別セッションなら false。
//      isBackgrounded: false のエージェント（前面で実行中）は数えない。
//   2. update で businessId を 'wrong' に変えようとしても、帰属は登録時の値で固定され変わらない。
//      また 'paused'（一時停止）は終了状態ではないので、まだ「未完了」として true のまま。
//   3. completed（終了状態）にすると false になる。
// BackgroundContinuationRegistry と合わせて「元の会話をまだ閉じてはいけないか」を決めるのに使われる。
it(
  'isolates unfinished background work by original session and business',
  () => {
    const registry = new TaskRegistry();
    registry.register({ ...createBashTask(), sessionId: 's', businessId: 'b' });
    registry.register({
      ...createAgentTask(),
      sessionId: 's',
      businessId: 'b',
      isBackgrounded: false,
    });
    expect(registry.hasUnfinishedBackgroundTasks(
      's',
      'b'
    )).toBe(true);
    expect(registry.hasUnfinishedBackgroundTasks(
      'other',
      'b'
    )).toBe(false);
    registry.update(
      'b-1',
      { businessId: 'wrong', status: 'paused' }
    );
    expect(registry.hasUnfinishedBackgroundTasks(
      's',
      'b'
    )).toBe(true);
    registry.update(
      'b-1',
      { status: 'completed' }
    );
    expect(registry.hasUnfinishedBackgroundTasks(
      's',
      'b'
    )).toBe(false);
  }
);

function createAgentTask(): AgentUnifiedTask {
  return {
    id: 'a-agent-1',
    type: 'local_agent',
    status: 'running',
    description: 'agent task',
    startTime: Date.now(),
    notified: false,
    executionId: 2,
    completionBehavior: 'notify',
    agentId: 'agent-1',
    agentName: 'Explore',
    agentType: 'Explore',
    prompt: 'Inspect files',
    isBackgrounded: true,
    taskId: 'agent-1',
  };
}

function createWorkflowTask(): WorkflowUnifiedTask {
  return {
    id: 'wf-1',
    type: 'local_workflow',
    status: 'running',
    description: 'workflow task',
    startTime: Date.now(),
    notified: false,
    executionId: 3,
    completionBehavior: 'notify',
    workflowRunId: 'wf_abc123',
    workflowName: 'audit',
    scriptPath: '/tmp/workflow.js',
    transcriptDir: '/tmp/wf',
    progress: [],
    logs: [],
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    abortController: new AbortController(),
    agentControllers: {},
  };
}

// 【補足】内部エージェント（例: 会話からメモリを抽出する処理）。killable: false でユーザーが止められないことを表す。
function createInternalAgentTask(): InternalAgentUnifiedTask {
  return {
    id: 'internal-memory',
    type: 'internal_agent',
    status: 'running',
    description: 'Extracting memories',
    startTime: Date.now(),
    notified: false,
    executionId: -1,
    completionBehavior: 'silent',
    agentName: 'Memory',
    agentType: 'memory',
    prompt: 'Extract memories',
    phase: 'extracting',
    isBackgrounded: true,
    killable: false,
  };
}

// 【補足】サブエージェントの進捗（直近の活動 1 件）と、会話ログの 1 メッセージを作るヘルパー。
// メッセージは uuid で同一性を判定するので、内容にも uuid を入れて見分けやすくしている。
function createProgress(content: string): SubagentProgress {
  return {
    isSubagentProgress: true,
    agentName: 'Explore',
    recentActivity: [
      {
        id: content,
        type: 'thought',
        content,
        status: 'running',
      },
    ],
    state: 'running',
  };
}

function createMessage(uuid: string): Message {
  return {
    type: 'user',
    uuid,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: uuid },
  };
}

describe('TaskRegistry', () => {
  // 【補足】セッション復元で登録された「待機中（idle）のチームメイト」が、完了・削除・全消去のいずれで
  // 台帳から外れても、そのエージェントが起動したシェルを 1 回だけ停止すること（2 回目の clear では呼ばれない）。
  // 登録しただけでは停止しない。stopShellsForAgent はモックし、実際のプロセス操作は行わない。
  it.each(['complete', 'remove', 'clear'] as const)(
    'stops a restored idle teammate’s shells on %s',
    (action) => {
      const stop = vi
        .spyOn(ExecutionLifecycleService, 'stopShellsForAgent')
        .mockResolvedValue(true);
      try {
        const registry = new TaskRegistry();
        const task = {
          ...createAgentTask(),
          type: 'in_process_teammate' as const,
          sessionId: 'team-session',
          isIdle: true,
        };
        registry.register(task);
        expect(stop).not.toHaveBeenCalled();
        if (action === 'complete')
          registry.update(task.id, { status: 'completed' });
        if (action === 'remove') registry.remove(task.id);
        if (action === 'clear') registry.clear();
        expect(stop).toHaveBeenCalledExactlyOnceWith(
          'team-session',
          task.agentId,
        );
        registry.clear();
        expect(stop).toHaveBeenCalledTimes(1);
      } finally {
        stop.mockRestore();
      }
    },
  );

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】bash 出力をスナップショットで置き換える場合も、保持するのは末尾 MAX_BASH_OUTPUT_SIZE 文字までであること。
  // 長時間動くコマンドの出力でメモリを使い果たさないための上限。上限+余裕（TRUNCATION_BUFFER）を超えたら切り詰める。
  it('bounds bash output when replacing snapshots', () => {
    const registry = new TaskRegistry();
    registry.register(createBashTask());

    const oversized = 'a'.repeat(
      MAX_BASH_OUTPUT_SIZE + BASH_OUTPUT_TRUNCATION_BUFFER + 1,
    );
    registry.updateBashOutput('b-1', oversized, false);

    const task = registry.get('b-1');
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toHaveLength(MAX_BASH_OUTPUT_SIZE);
    expect(task.output).toBe(oversized.slice(-MAX_BASH_OUTPUT_SIZE));
  });

  // 【補足】エージェントの同時実行数を制限する「スロット」（セマフォに相当）の検証:
  //   - 上限 2 なら 2 つまで取得でき、3 つ目は undefined（取得失敗）。
  //   - 取得時に返る解放関数は、2 回呼んでも 1 つしか解放しない（冪等 / idempotent）。
  //   - 解放すればまた取得できる。
  it('atomically bounds concurrent Agent slots and releases them idempotently', () => {
    const registry = new TaskRegistry();
    const releaseFirst = registry.tryAcquireAgentSlot(2);
    const releaseSecond = registry.tryAcquireAgentSlot(2);

    expect(releaseFirst).toBeTypeOf('function');
    expect(releaseSecond).toBeTypeOf('function');
    expect(registry.getConcurrentAgentSlotCount()).toBe(2);
    expect(registry.tryAcquireAgentSlot(2)).toBeUndefined();

    releaseFirst?.();
    releaseFirst?.();
    expect(registry.getConcurrentAgentSlotCount()).toBe(1);

    const releaseReplacement = registry.tryAcquireAgentSlot(2);
    expect(releaseReplacement).toBeTypeOf('function');
    expect(registry.getConcurrentAgentSlotCount()).toBe(2);

    releaseSecond?.();
    releaseReplacement?.();
    expect(registry.getConcurrentAgentSlotCount()).toBe(0);
  });

  // 【補足】clear() で台帳を空にすると、確保中のスロットも解放されること。
  it('clears Agent concurrency reservations with the registry', () => {
    const registry = new TaskRegistry();
    expect(registry.tryAcquireAgentSlot(1)).toBeTypeOf('function');

    registry.clear();

    expect(registry.getConcurrentAgentSlotCount()).toBe(0);
    expect(registry.tryAcquireAgentSlot(1)).toBeTypeOf('function');
  });

  // 【補足】acquireAgentSlot()（非同期版）は空きが無ければ待ち、空いたらスロットを取得して解決すること。
  // 待機中も、引き継ぎ後も、使用数が上限 1 を超えないこと。
  it('waits for an Agent slot and preserves the configured limit', async () => {
    const registry = new TaskRegistry();
    const releaseFirst = registry.tryAcquireAgentSlot(1);
    const waiting = registry.acquireAgentSlot(1);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(registry.getConcurrentAgentSlotCount()).toBe(1);

    releaseFirst?.();
    const releaseSecond = await waiting;
    expect(registry.getConcurrentAgentSlotCount()).toBe(1);
    releaseSecond();
    expect(registry.getConcurrentAgentSlotCount()).toBe(0);
  });

  // 【補足】待機中に中断（abort）された待ち手は AbortError で reject され、その後に空いたスロットを
  // こっそり消費しない（使用数 0 のまま、次の取得が成功する）こと。スロットのリーク防止。
  it('cancels a pending Agent slot waiter without consuming a later slot', async () => {
    const registry = new TaskRegistry();
    const release = registry.tryAcquireAgentSlot(1);
    const controller = new AbortController();
    const waiting = registry.acquireAgentSlot(1, controller.signal);

    controller.abort(new DOMException('cancelled', 'AbortError'));
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    release?.();

    expect(registry.getConcurrentAgentSlotCount()).toBe(0);
    expect(registry.tryAcquireAgentSlot(1)).toBeTypeOf('function');
  });

  // 【補足】clear()（セッション終了時など）で、待機中の取得要求も AbortError で打ち切られること（永遠に待たせない）。
  it('rejects pending Agent slot waiters when the registry is cleared', async () => {
    const registry = new TaskRegistry();
    registry.tryAcquireAgentSlot(1);
    const waiting = registry.acquireAgentSlot(1);

    registry.clear();

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(registry.getConcurrentAgentSlotCount()).toBe(0);
  });

  // 【補足】差分の追記でも上限が効き、既存の出力（'prefix'）と結合したうえで末尾を残すこと。
  it('bounds bash output when appending deltas', () => {
    const registry = new TaskRegistry();
    registry.register(createBashTask('prefix'));

    const oversized = 'b'.repeat(
      MAX_BASH_OUTPUT_SIZE + BASH_OUTPUT_TRUNCATION_BUFFER + 1,
    );
    registry.appendBashOutput('b-1', oversized, false);

    const task = registry.get('b-1');
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toHaveLength(MAX_BASH_OUTPUT_SIZE);
    expect(task.output).toBe(('prefix' + oversized).slice(-MAX_BASH_OUTPUT_SIZE));
  });

  // 【補足】専用メソッドでなく汎用の update() で output を渡した場合も、上限の切り詰めを迂回できないこと。
  it('bounds bash output when generic updates include output', () => {
    const registry = new TaskRegistry();
    registry.register(createBashTask());

    const oversized = 'c'.repeat(
      MAX_BASH_OUTPUT_SIZE + BASH_OUTPUT_TRUNCATION_BUFFER + 1,
    );
    registry.update('b-1', { output: oversized });

    const task = registry.get('b-1');
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toHaveLength(MAX_BASH_OUTPUT_SIZE);
  });

  // 【補足】エージェント進捗の更新通知は 100ms 間隔に間引かれる（throttle）こと:
  //   1. 最初の更新は即座に通知される。
  //   2. 50ms 後の更新はすぐには通知されない（間隔が短すぎる）。
  //   3. 残り 50ms 経つと、保留していた「最新の」進捗（'last'）がまとめて通知される（最後の更新は捨てない）。
  // UI の再描画が過剰にならないようにしつつ、最終状態は必ず届けるための仕組み。
  it('flushes the latest throttled agent progress update', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    const registry = new TaskRegistry();
    registry.register(createAgentTask());
    const updates: AgentUnifiedTask[] = [];
    registry.on('task_updated', (_taskId, task) => {
      if (task.type === 'local_agent') updates.push(task);
    });

    registry.updateProgress('a-agent-1', createProgress('first'));
    expect(updates).toHaveLength(1);
    expect(updates.at(-1)?.progress?.recentActivity[0]?.content).toBe('first');

    vi.setSystemTime(1_050);
    registry.updateProgress('a-agent-1', createProgress('last'));
    expect(updates).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);

    expect(updates).toHaveLength(2);
    expect(updates.at(-1)?.progress?.recentActivity[0]?.content).toBe('last');
  });

  // 【補足】保留中の進捗があるうちにタスクが完了した場合、完了通知に最新の進捗を含めて 1 回で届け、
  // その後に保留タイマーから古い通知が遅れて飛んでこないこと（通知は合計 2 回、最後は completed）。
  it('clears pending agent progress flushes when a task reaches terminal status', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);

    const registry = new TaskRegistry();
    registry.register(createAgentTask());
    const updates: AgentUnifiedTask[] = [];
    registry.on('task_updated', (_taskId, task) => {
      if (task.type === 'local_agent') updates.push(task);
    });

    registry.updateProgress('a-agent-1', createProgress('first'));
    vi.setSystemTime(2_050);
    registry.updateProgress('a-agent-1', createProgress('last'));
    registry.update('a-agent-1', { status: 'completed' });

    await vi.advanceTimersByTimeAsync(100);

    expect(updates).toHaveLength(2);
    expect(updates.at(-1)?.status).toBe('completed');
    expect(updates.at(-1)?.progress?.recentActivity[0]?.content).toBe('last');
  });

  // 【補足】会話ログがディスク（outputPath の JSONL）に保存されるエージェントでは、メモリ上の liveMessages は
  // 「ディスクにまだ書かれていないかもしれない最新の 1 件」（race message: 書き込みとの競合に備えた分）だけを保持すること。
  // 全履歴はディスクから読めるので、メモリを節約する。inProgressToolUseIds（実行中のツール呼び出し ID）も最新値に置き換わる。
  it('keeps only the latest race message for an active persisted agent', () => {
    const registry = new TaskRegistry();
    registry.register({
      ...createAgentTask(),
      outputPath: '/tmp/agent-1.jsonl',
    });

    registry.appendMessage('a-agent-1', createMessage('first'), ['tool-1']);
    registry.appendMessage('a-agent-1', createMessage('last'), []);

    const task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['last']);
    expect(task && isAgentTask(task) ? task.inProgressToolUseIds : undefined)
      .toEqual([]);
  });

  // 【補足】エージェントの詳細画面（retainReason: 'agent-session-view'）を開いている間は、
  // 開いた後に届いたメッセージを全部ためて表示できるようにし、閉じたら最新 1 件に縮めること。
  it('keeps a viewed suffix and collapses it when the detail view closes', () => {
    const registry = new TaskRegistry();
    registry.register({
      ...createAgentTask(),
      outputPath: '/tmp/agent-1.jsonl',
    });
    registry.appendMessage('a-agent-1', createMessage('before-open'), []);
    registry.update('a-agent-1', { retainReason: 'agent-session-view' });
    registry.appendMessage('a-agent-1', createMessage('while-open-1'), []);
    registry.appendMessage('a-agent-1', createMessage('while-open-2'), []);

    let task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['before-open', 'while-open-1', 'while-open-2']);

    registry.update('a-agent-1', { retainReason: undefined });
    task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['while-open-2']);
  });

  // 【補足】詳細画面を開いていない状態では、新しいメッセージが来るたびに 1 件を丸ごと置き換え、
  // 過去に来た uuid（'first'）が再送されても重複してためないこと。
  it('replaces the race message without retaining duplicate persisted events', () => {
    const registry = new TaskRegistry();
    registry.register({
      ...createAgentTask(),
      outputPath: '/tmp/agent-1.jsonl',
    });

    registry.appendMessage('a-agent-1', createMessage('first'), []);
    registry.appendMessage('a-agent-1', createMessage('second'), []);
    registry.appendMessage('a-agent-1', createMessage('first'), []);

    const task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['first']);
  });

  // 【補足】会話ログのインライン表示部品（transcript viewer）がマウントされている間も同様にメッセージをため、
  // 解放関数を呼ぶと最新 1 件に縮むこと。解放関数は 2 回呼んでも安全（冪等）。
  it('retains a live suffix only while an inline transcript viewer is mounted', () => {
    const registry = new TaskRegistry();
    registry.register({
      ...createAgentTask(),
      outputPath: '/tmp/agent-1.jsonl',
    });

    registry.appendMessage('a-agent-1', createMessage('before-open'), []);
    const release = registry.acquireTranscriptViewer('a-agent-1');
    registry.appendMessage('a-agent-1', createMessage('while-open-1'), []);
    registry.appendMessage('a-agent-1', createMessage('while-open-2'), []);

    let task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['before-open', 'while-open-1', 'while-open-2']);

    release();
    release();
    task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['while-open-2']);
  });

  // 【補足】表示部品の数はタスクごとに参照カウントで管理されること。
  // agent-1 は 2 つ表示中なので 1 つ解放してもまだためたまま（2 件）、agent-2 は唯一の表示を解放したので 1 件に縮む。
  // agent-1 も最後の 1 つを解放すると 1 件に縮む。
  it('counts transcript viewers independently by agent task id', () => {
    const registry = new TaskRegistry();
    registry.register({
      ...createAgentTask(),
      outputPath: '/tmp/agent-1.jsonl',
    });
    registry.register({
      ...createAgentTask(),
      id: 'a-agent-2',
      agentId: 'agent-2',
      taskId: 'agent-2',
      outputPath: '/tmp/agent-2.jsonl',
    });

    const releaseFirstA = registry.acquireTranscriptViewer('a-agent-1');
    const releaseSecondA = registry.acquireTranscriptViewer('a-agent-1');
    const releaseB = registry.acquireTranscriptViewer('a-agent-2');
    registry.appendMessage('a-agent-1', createMessage('a-1'), []);
    registry.appendMessage('a-agent-1', createMessage('a-2'), []);
    registry.appendMessage('a-agent-2', createMessage('b-1'), []);
    registry.appendMessage('a-agent-2', createMessage('b-2'), []);

    releaseFirstA();
    releaseB();

    let first = registry.get('a-agent-1');
    let second = registry.get('a-agent-2');
    expect(first && isAgentTask(first) ? first.liveMessages : undefined)
      .toHaveLength(2);
    expect(second && isAgentTask(second) ? second.liveMessages : undefined)
      .toHaveLength(1);

    releaseSecondA();
    first = registry.get('a-agent-1');
    second = registry.get('a-agent-2');
    expect(first && isAgentTask(first) ? first.liveMessages : undefined)
      .toHaveLength(1);
    expect(second && isAgentTask(second) ? second.liveMessages : undefined)
      .toHaveLength(1);
  });

  // 【補足】終了済みで猶予期間（30 秒）を過ぎたタスクは台帳から退避（evict）されるが、
  // 会話ログを表示中なら退避しない（false）こと。表示を閉じれば退避できる（true）。
  // 時刻は 3,000ms → 34,000ms と 31 秒進めて猶予期間を超えさせている。
  it('does not evict a terminal agent while an inline transcript viewer is mounted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000);
    const registry = new TaskRegistry();
    registry.register({
      ...createAgentTask(),
      outputPath: '/tmp/agent-1.jsonl',
    });
    const release = registry.acquireTranscriptViewer('a-agent-1');
    registry.update('a-agent-1', {
      status: 'completed',
      notified: true,
    });

    vi.setSystemTime(34_000);
    expect(registry.evictTerminal('a-agent-1')).toBe(false);

    release();
    expect(registry.evictTerminal('a-agent-1')).toBe(true);
  });

  // 【補足】ディスクに会話ログを保存しない（outputPath が無い）エージェントは、メモリが唯一の記録なので全履歴を保持すること。
  it('keeps in-memory history when no persisted transcript is available', () => {
    const registry = new TaskRegistry();
    registry.register(createAgentTask());

    registry.appendMessage('a-agent-1', createMessage('first'), []);
    registry.appendMessage('a-agent-1', createMessage('second'), []);

    const task = registry.get('a-agent-1');
    expect(
      task && isAgentTask(task)
        ? task.liveMessages?.map((message) => message.uuid)
        : undefined,
    ).toEqual(['first', 'second']);
  });

  // 【補足】タスク詳細画面で表示中（retainReason: 'task-detail-view'）のタスクは、猶予期間を過ぎても
  // 一括退避（evictAllTerminal）の対象外になること。表示をやめると退避される。
  it('keeps terminal tasks while they are retained by a detail view', () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000);

    const registry = new TaskRegistry();
    registry.register(createBashTask());
    registry.register(createAgentTask());
    registry.update('b-1', {
      status: 'completed',
      notified: true,
      retainReason: 'task-detail-view',
    });
    registry.update('a-agent-1', {
      status: 'completed',
      notified: true,
      retainReason: 'task-detail-view',
    });

    vi.setSystemTime(34_000);
    registry.evictAllTerminal();

    expect(registry.get('b-1')).toBeDefined();
    expect(registry.get('a-agent-1')).toBeDefined();

    registry.update('b-1', { retainReason: undefined });
    registry.update('a-agent-1', { retainReason: undefined });
    registry.evictAllTerminal();

    expect(registry.get('b-1')).toBeUndefined();
    expect(registry.get('a-agent-1')).toBeUndefined();
  });

  // 【補足】ワークフローも、終了かつ通知済み（notified: true）なら猶予期間後に退避されること。
  it('evicts notified terminal workflows after the grace period', () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000);

    const registry = new TaskRegistry();
    registry.register(createWorkflowTask());
    registry.update('wf-1', {
      status: 'completed',
      notified: true,
    });

    vi.setSystemTime(34_000);
    registry.evictAllTerminal();

    expect(registry.get('wf-1')).toBeUndefined();
  });

  // 【補足】単体の退避（evictTerminal）でも、詳細表示中のワークフローは残り、表示をやめると退避されること。
  it('keeps an expired terminal workflow while its detail is viewed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000);

    const registry = new TaskRegistry();
    registry.register(createWorkflowTask());
    registry.update('wf-1', {
      status: 'completed',
      notified: true,
      retainReason: 'task-detail-view',
    });

    vi.setSystemTime(34_000);
    expect(registry.evictTerminal('wf-1')).toBe(false);
    expect(registry.get('wf-1')).toBeDefined();

    registry.update('wf-1', { retainReason: undefined });

    expect(registry.evictTerminal('wf-1')).toBe(true);
    expect(registry.get('wf-1')).toBeUndefined();
  });

  // 【補足】ワークフロー進捗イベントの統合ルールを検証する:
  //   - workflow_phase / workflow_agent / workflow_log が progress に積まれる（同じ index のエージェントは 1 件に統合）。
  //   - 後から来たエージェント情報は既存項目にマージされ、undefined の項目は既存値を消さない
  //     （promptPreview や resultPreview は最初の値が残る）。
  //   - tokens / toolCalls は最新値で上書き（加算ではない）。集計値 totalTokens = 18、totalToolCalls = 3、agentCount = 1。
  //   - workflow_log のメッセージは logs 配列にも文字列で記録される。
  // progress の長さが 4 なのは phase 1 件 + agent 1 件 + log 2 件のため。
  it('merges workflow progress and trims logs', () => {
    const registry = new TaskRegistry();
    registry.register(createWorkflowTask());

    registry.updateWorkflowProgress('wf-1', [
      { type: 'workflow_phase', index: 1, title: 'Read' },
      {
        type: 'workflow_agent',
        index: 1,
        label: 'Reader',
        state: 'start',
        promptPreview: 'Read the repository',
      },
      { type: 'workflow_log', message: 'first', timestamp: 1 },
    ]);
    registry.updateWorkflowProgress('wf-1', [
      {
        type: 'workflow_agent',
        index: 1,
        label: 'Reader',
        state: 'done',
        resultPreview: 'ok',
        tokens: 12,
        toolCalls: 2,
      },
      { type: 'workflow_log', message: 'second', timestamp: 2 },
    ]);
    registry.updateWorkflowProgress('wf-1', [
      {
        type: 'workflow_agent',
        index: 1,
        label: 'Reader',
        state: 'done',
        resultPreview: 'ok',
        tokens: 15,
        toolCalls: 3,
      },
    ]);
    registry.updateWorkflowProgress('wf-1', [
      {
        type: 'workflow_agent',
        index: 1,
        label: 'Reader',
        state: 'done',
        promptPreview: undefined,
        resultPreview: undefined,
        tokens: 18,
      },
    ]);

    const task = registry.get('wf-1');
    expect(task?.type).toBe('local_workflow');
    if (task?.type !== 'local_workflow') return;
    expect(task.progress).toHaveLength(4);
    expect(task.logs).toEqual(['first', 'second']);
    expect(
      task.progress.find(
        (item) => item.type === 'workflow_agent' && item.index === 1,
      ),
    ).toMatchObject({
      state: 'done',
      promptPreview: 'Read the repository',
      resultPreview: 'ok',
      tokens: 18,
      toolCalls: 3,
    });
    expect(task.agentCount).toBe(1);
    expect(task.totalTokens).toBe(18);
    expect(task.totalToolCalls).toBe(3);
  });

  // 【補足】ワークフロー内の各エージェントの AbortController（個別に中断するための制御オブジェクト）を
  // エージェント番号ごとに登録・解除できること。undefined を渡すとその番号の登録が消える。
  it('tracks workflow agent controllers independently', () => {
    const registry = new TaskRegistry();
    registry.register(createWorkflowTask());
    const first = new AbortController();
    const second = new AbortController();

    registry.setWorkflowAgentController('wf-1', '1', first);
    registry.setWorkflowAgentController('wf-1', '2', second);
    registry.setWorkflowAgentController('wf-1', '1', undefined);

    const task = registry.get('wf-1');
    expect(task?.type).toBe('local_workflow');
    if (task?.type !== 'local_workflow') return;
    expect(task.agentControllers).toEqual({ '2': second });
  });

  // 【補足】ユーザーが個別エージェントを「スキップ」「リトライ」した場合、該当コントローラーを
  // 'user-skip' / 'user-retry' という理由付きで中断すること。ワークフロー側は理由を見て次の動作を決める。
  // 存在しない番号の指定は false を返す。
  it('aborts workflow agent controllers with skip and retry reasons', () => {
    const registry = new TaskRegistry();
    registry.register(createWorkflowTask());
    const skipController = new AbortController();
    const retryController = new AbortController();

    registry.setWorkflowAgentController('wf-1', '1', skipController);
    registry.setWorkflowAgentController('wf-1', '2', retryController);

    expect(registry.skipWorkflowAgent('wf-1', '1')).toBe(true);
    expect(registry.retryWorkflowAgent('wf-1', '2')).toBe(true);
    expect(skipController.signal.aborted).toBe(true);
    expect(skipController.signal.reason).toBe('user-skip');
    expect(retryController.signal.aborted).toBe(true);
    expect(retryController.signal.reason).toBe('user-retry');
    expect(registry.skipWorkflowAgent('wf-1', 'missing')).toBe(false);
  });

  // 【補足】ワークフローを kill するときは、コントローラーを中断する「前に」状態を killed にしておくこと（claim = 先に確定させる）。
  // abort イベントのリスナー（中断を受けて状態を読む側の処理）から見て、既に killed かつコントローラーが外されている必要がある。
  // そうしないと、中断を受けた側が「失敗」などの別の状態で上書きしてしまう恐れがある。
  // 2 回目の kill（session_shutdown）は無視され、理由は最初の 'user_stop' のまま、更新通知も 1 回だけ。
  // notified: false は「まだ利用者に終了を通知していない」ことを示す。
  it('claims a workflow killed before aborting its controllers', () => {
    const registry = new TaskRegistry();
    const workflow = createWorkflowTask();
    const topController = workflow.abortController;
    const agentController = new AbortController();
    workflow.agentControllers = { '1': agentController };
    registry.register(workflow);
    const updates = vi.fn();
    registry.on('task_updated', updates);

    let taskObservedDuringAbort: WorkflowUnifiedTask | undefined;
    topController?.signal.addEventListener('abort', () => {
      const current = registry.get('wf-1');
      if (current?.type === 'local_workflow') {
        taskObservedDuringAbort = current;
      }
    });

    registry.kill('wf-1', 'user_stop');
    registry.kill('wf-1', 'session_shutdown');

    expect(taskObservedDuringAbort).toMatchObject({
      status: 'killed',
      abortController: undefined,
      agentControllers: undefined,
    });
    expect(topController?.signal.reason).toBe('user_stop');
    expect(agentController.signal.reason).toBe('user_stop');
    expect(registry.get('wf-1')).toMatchObject({
      status: 'killed',
      endTime: expect.any(Number),
      notified: false,
      abortController: undefined,
      agentControllers: undefined,
    });
    expect(updates).toHaveBeenCalledTimes(1);
  });

  // 【補足】実行中のワークフローの一時停止（pause）: 'workflow-pause' 理由で中断し、状態を paused、
  // 通知済み、終了時刻あり、コントローラーなしにすること。実行中の数（runningCount）からも外れる。
  // 一時停止後に届いた遅延進捗は無視され、リトライや二重の一時停止もできない（false）。
  it('pauses a live workflow by aborting it and transitioning task state', () => {
    const registry = new TaskRegistry();
    const workflow = createWorkflowTask();
    const abortController = workflow.abortController;
    registry.register(workflow);

    expect(registry.pauseWorkflow('wf-1')).toBe(true);
    const task = registry.get('wf-1');
    expect(task?.type).toBe('local_workflow');
    if (task?.type !== 'local_workflow') return;
    expect(abortController?.signal.aborted).toBe(true);
    expect(abortController?.signal.reason).toBe('workflow-pause');
    expect(task).toMatchObject({
      status: 'paused',
      notified: true,
    });
    expect(task.endTime).toEqual(expect.any(Number));
    expect(task.abortController).toBeUndefined();
    expect(task.agentControllers).toBeUndefined();
    expect(registry.runningCount()).toBe(0);
    registry.updateWorkflowProgress('wf-1', [
      { type: 'workflow_log', message: 'late progress', timestamp: Date.now() },
    ]);
    expect(task.logs).toEqual([]);
    expect(registry.retryWorkflowAgent('wf-1', '1')).toBe(false);
    expect(registry.pauseWorkflow('wf-1')).toBe(false);
  });

  // 【補足】中断手段（abortController）が無いワークフローは実際には止められないので、
  // 一時停止の成功を偽って報告せず false を返し、状態も running のままにすること。
  it('does not report pause success without an abort controller', () => {
    const registry = new TaskRegistry();
    const workflow = createWorkflowTask();
    workflow.abortController = undefined;
    registry.register(workflow);

    expect(registry.pauseWorkflow('wf-1')).toBe(false);

    const task = registry.get('wf-1');
    expect(task?.type).toBe('local_workflow');
    if (task?.type !== 'local_workflow') return;
    expect(task.status).toBe('running');
  });

  // 【補足】終了済みのワークフロー、ワークフロー以外のタスク、存在しない ID は一時停止できない（false）こと。
  it('does not pause terminal or non-workflow tasks', () => {
    const registry = new TaskRegistry();
    registry.register(createWorkflowTask());
    registry.register(createAgentTask());
    registry.update('wf-1', { status: 'completed' });

    expect(registry.pauseWorkflow('wf-1')).toBe(false);
    expect(registry.pauseWorkflow('a-agent-1')).toBe(false);
    expect(registry.pauseWorkflow('missing')).toBe(false);
  });

  // 【補足】内部エージェント（メモリ抽出など）は実行中として数えるが、kill しても止まらない（running のまま）こと。
  // ユーザーの停止操作でシステムの内部処理が中途半端に壊れないようにするため。
  it('tracks internal agents but does not kill background services', () => {
    const registry = new TaskRegistry();
    registry.register(createInternalAgentTask());

    expect(registry.runningCount()).toBe(1);

    registry.kill('internal-memory');

    const task = registry.get('internal-memory');
    expect(task?.status).toBe('running');
  });
});
