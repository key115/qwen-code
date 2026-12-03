/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type {
  Config,
  WorkflowApproval,
  WorkflowTask,
} from '@qwen-code/qwen-code-core';
import { useBackgroundTaskView, entryId } from './useBackgroundTaskView.js';

// 【補足】このファイルの役割: useBackgroundTaskView フック（./useBackgroundTaskView.ts）の単体テスト。
// このフックは contexts/BackgroundTaskViewContext.tsx から使われ、バックグラウンドで動いている
// 各種タスク（サブエージェント agent / バックグラウンドシェル shell / ログ監視 monitor /
// ワークフロー workflow / メモリ整理 dream）を各レジストリから集めて 1 つの一覧（entries）に
// マージし、ダイアログやフッターのピル表示に渡す。
// 検証の柱:
//   1. 並び順（実行中グループが上、終了済みグループが下、各グループ内は新しい順）
//   2. レジストリのコールバック購読と、アンマウント時の購読解除（リーク防止）
//   3. 承認待ち（pendingApprovals）の反映
//   4. dream タスクの絞り込み（pending/skipped 除外、終了済みは最新 3 件まで、別プロジェクト除外）
//   5. 不要な再描画を避けるための重複排除（dedup）
// 【補足】本物の Config は重いので、必要なメソッドだけを持つ偽物（fake）を makeConfig で組み立てる。

// 【補足】各タスクレジストリの偽物。本物のレジストリは「状態が変わったら呼ぶコールバック」を
// 1 つだけ登録できる（set〜Callback）。偽物は登録されたコールバックを覚えておき、
// fire* ヘルパーでテストから任意のタイミングで呼び出せるようにする。

interface FakeRegistry {
  setStatusChangeCallback: ReturnType<typeof vi.fn>;
  setApprovalChangeCallback: ReturnType<typeof vi.fn>;
  setApprovalRequestCallback: ReturnType<typeof vi.fn>;
  /** Test helper — invokes the currently-set status callback. （テスト用: 現在登録されている状態変更コールバックを呼ぶ） */
  fire: () => void;
  /** Test helper — invokes the currently-set approval callback. （テスト用: 現在登録されている承認状態変更コールバックを呼ぶ） */
  fireApproval: () => void;
  /** Test helper — invokes the currently-set approval-request callback. （テスト用: 現在登録されている承認リクエスト用コールバックを呼ぶ） */
  fireApprovalRequest: () => void;
}

function makeFakeRegistry(): FakeRegistry {
  let cb: (() => void) | undefined;
  let approvalCb: (() => void) | undefined;
  let approvalRequestCb: (() => void) | undefined;
  return {
    setStatusChangeCallback: vi.fn((next: (() => void) | undefined) => {
      cb = next;
    }),
    setApprovalChangeCallback: vi.fn((next: (() => void) | undefined) => {
      approvalCb = next;
    }),
    setApprovalRequestCallback: vi.fn(
      (next: ((...args: unknown[]) => void) | undefined) => {
        approvalRequestCb = next as (() => void) | undefined;
      },
    ),
    fire: () => cb?.(),
    fireApproval: () => approvalCb?.(),
    fireApprovalRequest: () => approvalRequestCb?.(),
  };
}

interface FakeMemoryManager {
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  /** Captured opts from the most recent subscribe() call (the hook
   * passes `{ taskType: 'dream' }` to skip per-extract notifies).
   *
   * 日本語
   * 直近の subscribe() 呼び出しで渡されたオプション（フックは extract タスクごとの
   * 通知を受けないよう `{ taskType: 'dream' }` を渡す）。 */
  lastSubscribeOpts: { taskType?: 'extract' | 'dream' } | undefined;
  /** Test helper — invokes the currently-subscribed listener. （テスト用: 現在購読中のリスナーを呼ぶ） */
  fire: () => void;
}

// 【補足】MemoryManager の偽物。こちらはレジストリと違い subscribe() が購読解除関数を返す
// 方式（Observer パターンで解除用ハンドルを返す形）。lastSubscribeOpts は getter で公開し、
// 常に最新の値が読めるようにしている。
function makeFakeMemoryManager(): FakeMemoryManager {
  let listener: (() => void) | undefined;
  const ref: { lastSubscribeOpts: FakeMemoryManager['lastSubscribeOpts'] } = {
    lastSubscribeOpts: undefined,
  };
  const unsubscribe = vi.fn(() => {
    listener = undefined;
  });
  const subscribe = vi.fn(
    (next: () => void, opts?: { taskType?: 'extract' | 'dream' }) => {
      listener = next;
      ref.lastSubscribeOpts = opts;
      return unsubscribe;
    },
  );
  return {
    subscribe,
    unsubscribe,
    get lastSubscribeOpts() {
      return ref.lastSubscribeOpts;
    },
    fire: () => listener?.(),
  };
}

// 【補足】テスト用 Config を組み立てる。各レジストリの getAll/list は引数の関数を呼ぶので、
// テスト側で配列を書き換えてから fire すれば「レジストリの中身が変わった」状況を再現できる。
// 偽レジストリも一緒に返し、コールバック登録の検証や fire に使う。
function makeConfig(opts: {
  agents: () => unknown[];
  shells: () => unknown[];
  monitors: () => unknown[];
  dreams?: () => unknown[];
  workflows?: () => unknown[];
}) {
  const agentReg = makeFakeRegistry();
  const shellReg = makeFakeRegistry();
  const monitorReg = makeFakeRegistry();
  const workflowReg = makeFakeRegistry();
  const memoryMgr = makeFakeMemoryManager();
  const dreams = opts.dreams ?? (() => []);

  const config = {
    getBackgroundTaskRegistry: () => ({
      ...agentReg,
      getAll: opts.agents,
    }),
    getBackgroundShellRegistry: () => ({
      ...shellReg,
      getAll: opts.shells,
    }),
    getMonitorRegistry: () => ({
      ...monitorReg,
      getAll: opts.monitors,
    }),
    getWorkflowRunRegistry: () => ({
      ...workflowReg,
      list: () => opts.workflows?.() ?? [],
    }),
    getMemoryManager: () => ({
      subscribe: memoryMgr.subscribe,
      // Hook only ever requests dream-typed records; ignore the type arg
      // and return whatever the test provided.
      // （フックは dream 種別のレコードしか要求しないので、type 引数は無視して
      // テストが用意したものをそのまま返す）
      listTasksByType: (_type: string, _projectRoot?: string) => dreams(),
    }),
    getProjectRoot: () => '/test/project',
  } as unknown as Config;

  return {
    config,
    agentReg,
    shellReg,
    monitorReg,
    workflowReg,
    memoryMgr,
  };
}

type StatusOverride = {
  status?:
    | 'running'
    | 'pausing'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled';
  endTime?: number;
};

// 【補足】以下 agent / shell / monitor は、各レジストリが返すタスクオブジェクトの
// テスト用ファクトリ。id と開始時刻 startTime を指定し、status/endTime は上書き可能。
// `'agent' as const` で kind をリテラル型にし、判別可能ユニオン（discriminated union）の
// 判別子として扱えるようにしている。
const agent = (
  id: string,
  startTime: number,
  overrides: StatusOverride = {},
) => ({
  id,
  kind: 'agent' as const,
  agentId: id,
  description: 'desc',
  isBackgrounded: true,
  status: overrides.status ?? ('running' as const),
  startTime,
  endTime: overrides.endTime,
  abortController: new AbortController(),
  outputFile: '/tmp/agent.jsonl',
  outputOffset: 0,
  notified: false,
});

const shell = (
  id: string,
  startTime: number,
  overrides: Omit<StatusOverride, 'status'> & {
    status?: 'running' | 'completed' | 'failed' | 'cancelled';
  } = {},
) => ({
  id,
  kind: 'shell' as const,
  shellId: id,
  command: 'sleep 60',
  description: 'sleep 60',
  cwd: '/tmp',
  status: overrides.status ?? ('running' as const),
  startTime,
  endTime: overrides.endTime,
  outputPath: '/tmp/x.out',
  outputFile: '/tmp/x.out',
  outputOffset: 0,
  notified: false,
  abortController: new AbortController(),
});

const monitor = (
  id: string,
  startTime: number,
  overrides: Omit<StatusOverride, 'status'> & {
    status?: 'running' | 'completed' | 'failed' | 'cancelled';
  } = {},
) => ({
  id,
  kind: 'monitor' as const,
  monitorId: id,
  command: 'tail -f log',
  description: 'watch logs',
  status: overrides.status ?? ('running' as const),
  startTime,
  endTime: overrides.endTime,
  abortController: new AbortController(),
  eventCount: 0,
  lastEventTime: 0,
  maxEvents: 1000,
  idleTimeoutMs: 300_000,
  droppedLines: 0,
  outputFile: '/tmp/monitor.log',
  outputOffset: 0,
  notified: false,
});

// Mirror the MemoryTaskRecord shape that MemoryManager.listTasksByType
// returns. Status defaults to 'running'; tests override to exercise the
// filter (`pending` / `skipped` records must be excluded; `cancelled`
// flows through the same terminal-cap path as `completed` / `failed`
// once the task_stop / dialog cancel keystroke lands one).
//
// 日本語
// MemoryManager.listTasksByType が返す MemoryTaskRecord の形を模したもの。status の既定は
// 'running'。テストでは上書きしてフィルタを検証する（`pending` / `skipped` は除外されるべき。
// `cancelled` は task_stop やダイアログのキャンセル操作で発生し、`completed` / `failed` と
// 同じ「終了済みの件数上限（terminal cap）」の経路を通る）。
const dream = (
  id: string,
  startTimeMs: number,
  overrides: Partial<{
    status:
      | 'pending'
      | 'running'
      | 'completed'
      | 'failed'
      | 'cancelled'
      | 'skipped';
    progressText: string;
    error: string;
    projectRoot: string;
    metadata: Record<string, unknown>;
  }> = {},
) => ({
  id,
  taskType: 'dream' as const,
  projectRoot: overrides.projectRoot ?? '/test/project',
  status: overrides.status ?? ('running' as const),
  createdAt: new Date(startTimeMs).toISOString(),
  updatedAt: new Date(startTimeMs).toISOString(),
  progressText: overrides.progressText,
  error: overrides.error,
  metadata: overrides.metadata,
});

describe('useBackgroundTaskView', () => {
  it('returns empty entries when config is null', () => {
    const { result } = renderHook(() => useBackgroundTaskView(null));
    expect(result.current.entries).toEqual([]);
  });

  // 【補足】マウント直後に agent/shell/monitor の 3 レジストリの内容がマージされること。
  it('merges entries from all three registries on mount', () => {
    const { config } = makeConfig({
      agents: () => [agent('a1', 100)],
      shells: () => [shell('s1', 50)],
      monitors: () => [monitor('m1', 200)],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries).toHaveLength(3);
    // Sort order is by startTime descending — newest first: monitor
    // (200) → agent (100) → shell (50). The dialog opens with the
    // cursor on row 0, so the most recently launched task is the one
    // immediately selected.
    //
    // 日本語
    // 並び順は startTime の降順（新しいものが先頭）: monitor (200) → agent (100) → shell (50)。
    // ダイアログはカーソルが 0 行目にある状態で開くので、最後に起動したタスクがすぐ選択される。
    expect(result.current.entries.map(entryId)).toEqual(['m1', 'a1', 's1']);
  });

  it('orders entries newest-first across all kinds', () => {
    // Pin the descending sort so a future refactor that flips the
    // comparator silently re-introduces the "new task buried at the
    // bottom of a long list" UX. Mix all four kinds at varying
    // startTimes to exercise the merge path end-to-end.
    //
    // 日本語
    // 降順ソートを固定する。将来のリファクタリングで比較関数が逆になると、「新しいタスクが
    // 長い一覧の一番下に埋もれる」使い勝手の問題が気付かれずに再発するため。4 種類すべてを
    // 異なる startTime で混ぜ、マージ処理を端から端まで通す。
    const { config } = makeConfig({
      agents: () => [agent('a-old', 10), agent('a-new', 400)],
      shells: () => [shell('s-mid', 200)],
      monitors: () => [monitor('m-second-newest', 300)],
      dreams: () => [dream('d-oldest', 5)],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries.map(entryId)).toEqual([
      'a-new',
      'm-second-newest',
      's-mid',
      'a-old',
      'd-oldest',
    ]);
  });

  it('puts active entries above terminal entries even when terminals are newer', () => {
    // The literal phrasing of the issue is "new OR running tasks
    // should appear at the top". A pure startTime DESC sort handles
    // the "new" half but lets a long-running entry get buried under a
    // batch of newer terminals (a quick agent that started AND
    // finished after the long one). Pin the bucket order so the user
    // opening the dialog to check on running work doesn't have to
    // scroll past stale completed rows to find it.
    //
    // 日本語
    // Issue の文言は「新しいタスク、または実行中のタスクが上に来るべき」。単純な startTime 降順
    // だと「新しい」側は満たせるが、長時間実行中のタスクが、後から始まってすぐ終わった
    // 終了済みタスクの束の下に埋もれてしまう。そこでグループ（bucket）順を固定し、実行中の
    // 作業を確認したくてダイアログを開いたユーザーが、古い完了行をスクロールしなくて済むようにする。
    const { config } = makeConfig({
      agents: () => [
        // Old running agent — must NOT be pushed below newer terminals.
        // （古いが実行中の agent。より新しい終了済みタスクの下に押し下げられてはならない）
        agent('a-running-old', 100),
        // Recently-completed agent — newer startTime than the running
        // one, but should still sort below it because it's terminal.
        // （最近完了した agent。実行中のものより startTime は新しいが、終了済みなので下に並ぶべき）
        agent('a-done-fresh', 500, { status: 'completed', endTime: 600 }),
        // Paused agent — same bucket as running (user can resume /
        // abandon), ranks by startTime DESC inside the bucket.
        // （一時停止中の agent。再開／破棄できるので実行中と同じグループ。グループ内は startTime 降順）
        agent('a-paused', 300, { status: 'paused' }),
      ],
      shells: () => [
        // Failed shell launched in between the two active agents —
        // belongs in the terminal bucket regardless of startTime.
        // （2 つの有効な agent の間に起動して失敗した shell。startTime に関係なく終了済みグループに入る）
        shell('s-failed', 400, { status: 'failed', endTime: 450 }),
      ],
      monitors: () => [],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries.map(entryId)).toEqual([
      // Active bucket (startTime DESC): paused (300), running (100).
      // （有効グループ（startTime 降順）: paused (300)、running (100)）
      'a-paused',
      'a-running-old',
      // Terminal bucket (endTime DESC): a-done-fresh (600), s-failed (450).
      // （終了済みグループ（endTime 降順）: a-done-fresh (600)、s-failed (450)）
      'a-done-fresh',
      's-failed',
    ]);
  });

  // 【補足】一時停止処理中（pausing）のワークフローも、まだ終わっていないので有効グループに入ること。
  it('keeps a pausing workflow in the active bucket', () => {
    const pausing = {
      id: 'wf-pausing',
      kind: 'workflow' as const,
      runId: 'wf-pausing',
      status: 'pausing' as const,
      startTime: 100,
    } as WorkflowTask;
    const done = agent('a-done', 500, {
      status: 'completed',
      endTime: 600,
    });
    const { config } = makeConfig({
      agents: () => [done],
      shells: () => [],
      monitors: () => [],
      workflows: () => [pausing],
    });

    const { result } = renderHook(() => useBackgroundTaskView(config));

    expect(result.current.entries.map(entryId)).toEqual([
      'wf-pausing',
      'a-done',
    ]);
  });

  it('orders the terminal bucket by endTime DESC (not startTime)', () => {
    // A long-running task that just settled is more "interesting" to
    // a returning user than an old quick task that finished hours
    // ago, even if the latter has a higher startTime.
    //
    // 日本語
    // 戻ってきたユーザーにとっては、何時間も前に終わった短いタスクより、たった今終わった
    // 長時間タスクのほうが「気になる」情報である。たとえ前者のほうが startTime が新しくても。
    const { config } = makeConfig({
      agents: () => [
        // Started early, just finished — most recent terminal event.
        // （早く始まり、たった今終了。最も新しい終了イベント）
        agent('a-just-finished', 100, {
          status: 'completed',
          endTime: 1_000,
        }),
        // Started later, finished early — older terminal event.
        // （遅く始まり、早く終了。より古い終了イベント）
        agent('a-quick-and-old', 500, {
          status: 'completed',
          endTime: 600,
        }),
      ],
      shells: () => [],
      monitors: () => [],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries.map(entryId)).toEqual([
      'a-just-finished',
      'a-quick-and-old',
    ]);
  });

  // 【補足】マージ後の各エントリに正しい kind（判別子）が付いていること。UI 側は kind で
  // 表示や操作を切り替えるため、ここが崩れると誤った種類として描画される。
  it('tags each merged entry with the right `kind` discriminator', () => {
    const { config } = makeConfig({
      agents: () => [agent('a1', 0)],
      shells: () => [shell('s1', 0)],
      monitors: () => [monitor('m1', 0)],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    const kinds = result.current.entries.map((e) => e.kind).sort();
    expect(kinds).toEqual(['agent', 'monitor', 'shell']);
  });

  // 【補足】マウント時に全レジストリへ状態変更／承認変更のコールバックを登録すること。
  it('subscribes to all registries on mount', () => {
    const { config, agentReg, shellReg, monitorReg, workflowReg } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
    });
    renderHook(() => useBackgroundTaskView(config));
    expect(agentReg.setStatusChangeCallback).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(shellReg.setStatusChangeCallback).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(monitorReg.setStatusChangeCallback).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(agentReg.setApprovalChangeCallback).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(workflowReg.setApprovalChangeCallback).toHaveBeenCalledWith(
      expect.any(Function),
    );
  });

  it('refreshes entries when any registry fires statusChange', () => {
    const agents: Array<ReturnType<typeof agent>> = [];
    const monitors: Array<ReturnType<typeof monitor>> = [];
    const { config, agentReg, monitorReg } = makeConfig({
      agents: () => agents,
      shells: () => [],
      monitors: () => monitors,
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries).toEqual([]);

    // Simulate registry mutation + statusChange fire from each registry.
    // （レジストリの中身を変更し、各レジストリから statusChange を発火させる状況を再現する）
    agents.push(agent('a1', 100));
    act(() => agentReg.fire());
    expect(result.current.entries.map(entryId)).toEqual(['a1']);

    monitors.push(monitor('m1', 50));
    act(() => monitorReg.fire());
    // Sort is descending by startTime: agent (100) sits above monitor
    // (50) because the user wants the newest entry on top.
    // （startTime 降順: ユーザーは最新のエントリを上に見たいので、agent (100) が monitor (50) の上に来る）
    expect(result.current.entries.map(entryId)).toEqual(['a1', 'm1']);
  });

  // 【補足】ツール実行の承認待ち（pendingApprovals）が増えただけで status は変わらない場合でも、
  // 承認変更コールバック経由で一覧が更新されること（「承認が必要」表示のため）。
  // 次のテストはワークフロー版の同じ検証。
  it('refreshes agent entries when approval state changes without a status change', () => {
    const agents = [agent('a1', 100)];
    const { config, agentReg } = makeConfig({
      agents: () => agents,
      shells: () => [],
      monitors: () => [],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries).toHaveLength(1);
    expect(result.current.entries[0]).not.toHaveProperty('pendingApprovals');

    agents[0] = {
      ...agents[0],
      pendingApprovals: [
        {
          callId: 'c1',
          name: 'Shell',
          description: 'run',
          args: {},
          confirmationDetails: { type: 'exec' },
          respond: vi.fn(),
          timestamp: Date.now(),
        },
      ],
    } as (typeof agents)[number];

    act(() => agentReg.fireApproval());

    expect(result.current.entries[0]).toMatchObject({
      kind: 'agent',
      pendingApprovals: [expect.objectContaining({ callId: 'c1' })],
    });
  });

  it('refreshes workflow entries when approval state changes without a status change', () => {
    let workflows = [
      {
        id: 'wf-1',
        kind: 'workflow' as const,
        runId: 'wf-1',
        description: 'demo',
        meta: null,
        status: 'running' as const,
        startTime: 100,
        pendingApprovals: [],
      },
    ] as unknown as WorkflowTask[];
    const { config, workflowReg } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      workflows: () => workflows,
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));

    workflows = [
      {
        ...workflows[0],
        pendingApprovals: [
          {
            approvalId: 'wfap-1',
            subagentId: 'sub-1',
            callId: 'call-1',
            name: 'Shell',
            description: 'run',
            confirmationDetails: {
              type: 'exec',
              title: 'Confirm command',
              command: 'echo workflow',
              rootCommand: 'echo',
            },
            at: Date.now(),
          },
        ],
      },
    ];

    act(() => workflowReg.fireApproval());

    expect(result.current.entries[0]).toMatchObject({
      kind: 'workflow',
      pendingApprovals: [expect.objectContaining({ approvalId: 'wfap-1' })],
    });
  });

  it('registers a workflow approval-request responder that re-reads the snapshot', () => {
    // `setApprovalChangeCallback` only repaints the "needs approval" badge;
    // the registry fails closed unless a host also registers a responder for
    // the request itself. Without this registration a parked workflow
    // approval never becomes an entry the dialog can render or settle.
    //
    // 日本語
    // `setApprovalChangeCallback` は「承認が必要」バッジを再描画するだけ。レジストリは
    // フェイルクローズ（fail closed: 応答者がいなければ拒否扱い）なので、ホスト側が承認
    // リクエストそのものへの応答者（responder）も登録しないといけない。この登録が無いと、
    // 保留されたワークフローの承認はダイアログで表示も処理もできるエントリにならない。
    const pending: WorkflowApproval = {
      approvalId: 'wfap-req',
      subagentId: 'sub-1',
      callId: 'call-req',
      name: 'Shell',
      description: 'run',
      confirmationDetails: { type: 'exec' },
      at: 1_700_000_000_000,
    } as WorkflowApproval;
    let workflows = [
      {
        id: 'wf-req',
        kind: 'workflow' as const,
        runId: 'wf-req',
        description: 'demo',
        meta: null,
        status: 'running' as const,
        startTime: 100,
        pendingApprovals: [],
      },
    ] as unknown as WorkflowTask[];
    let reads = 0;
    const { config, workflowReg } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      workflows: () => {
        reads += 1;
        return workflows;
      },
    });
    const { result, unmount } = renderHook(() => useBackgroundTaskView(config));

    // 1. mount registers a responder (not just the badge callback).
    // （1. マウント時に、バッジ用コールバックだけでなく応答者も登録される）
    expect(workflowReg.setApprovalRequestCallback).toHaveBeenCalledWith(
      expect.any(Function),
    );

    // 3. behaviour, not just call count: the registry parks an approval and
    // fires the request; the hook must re-read the registry so the parked
    // approval shows up in `entries`.
    //
    // 日本語
    // 3. 呼び出し回数だけでなく振る舞いも検証する: レジストリが承認を保留してリクエストを
    // 発火したら、フックはレジストリを読み直し、保留中の承認が `entries` に現れなければならない。
    // 【補足】番号が 1 → 3 → 2 の順なのは、2（後片付け）を最後に unmount で確認するため。
    const readsBefore = reads;
    workflows = [
      {
        ...workflows[0],
        pendingApprovals: [pending],
      } as unknown as WorkflowTask,
    ];
    act(() => workflowReg.fireApprovalRequest());
    expect(reads).toBeGreaterThan(readsBefore);
    expect(result.current.entries[0]).toMatchObject({
      kind: 'workflow',
      pendingApprovals: [expect.objectContaining({ approvalId: 'wfap-req' })],
    });

    // 2. cleanup releases the single-slot responder.
    // （2. 後片付けで、1 つしか登録できない応答者の枠を解放する（undefined を設定））
    unmount();
    expect(workflowReg.setApprovalRequestCallback).toHaveBeenLastCalledWith(
      undefined,
    );
  });

  it('clears all registry subscriptions on unmount', () => {
    const { config, agentReg, shellReg, monitorReg, workflowReg, memoryMgr } =
      makeConfig({
        agents: () => [],
        shells: () => [],
        monitors: () => [],
      });
    const { unmount } = renderHook(() => useBackgroundTaskView(config));
    unmount();
    // Each setStatusChangeCallback should have been called twice — once
    // with the refresh function on mount, once with `undefined` on
    // cleanup. Failing this check would mean stale subscribers can fire
    // into an unmounted component (warning + state-update on unmounted
    // tree, sometimes crashes the next render).
    //
    // 日本語
    // 各 setStatusChangeCallback はちょうど 2 回呼ばれているはず。マウント時に更新関数で 1 回、
    // 後片付け時に `undefined` で 1 回。これが崩れると、古い購読者がアンマウント済みの
    // コンポーネントに対して発火しうる（警告や、アンマウント済みツリーへの state 更新が起き、
    // 次の描画でクラッシュすることもある）。
    expect(agentReg.setStatusChangeCallback.mock.calls).toEqual([
      [expect.any(Function)],
      [undefined],
    ]);
    expect(agentReg.setApprovalChangeCallback.mock.calls).toEqual([
      [expect.any(Function)],
      [undefined],
    ]);
    expect(shellReg.setStatusChangeCallback.mock.calls).toEqual([
      [expect.any(Function)],
      [undefined],
    ]);
    expect(monitorReg.setStatusChangeCallback.mock.calls).toEqual([
      [expect.any(Function)],
      [undefined],
    ]);
    expect(workflowReg.setApprovalChangeCallback.mock.calls).toEqual([
      [expect.any(Function)],
      [undefined],
    ]);
    expect(workflowReg.setStatusChangeCallback.mock.calls).toEqual([
      [expect.any(Function)],
      [undefined],
    ]);
    // MemoryManager uses subscribe()/unsubscribe rather than the
    // setCallback pattern; the unsubscribe returned from subscribe must
    // run on cleanup or stale dream listeners leak across remounts.
    //
    // 日本語
    // MemoryManager は setCallback 方式ではなく subscribe()/unsubscribe 方式。subscribe が返した
    // unsubscribe を後片付けで必ず実行しないと、古い dream リスナーが再マウントをまたいで残る（リーク）。
    expect(memoryMgr.subscribe).toHaveBeenCalledTimes(1);
    expect(memoryMgr.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('surfaces dream tasks with kind=dream and skips pending/skipped records', () => {
    const { config } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      // Three dream records covering: a pre-fire pending record (must
      // not surface — would flood the dialog with one row per
      // UserQuery), a running fire (must surface), and a skipped
      // gate-miss (must not surface — same flood concern).
      //
      // 日本語
      // 3 種類の dream レコード: 実行前の pending（表示してはならない。UserQuery ごとに 1 行ずつ
      // 増えてダイアログが溢れる）、実行中（表示する）、条件未達でスキップされた skipped
      // （表示してはならない。同じく溢れる懸念）。
      // 【補足】dream はメモリの整理・統合をバックグラウンドで行うタスク。
      dreams: () => [
        dream('d-pending', 100, { status: 'pending' }),
        dream('d-running', 200),
        dream('d-skipped', 300, { status: 'skipped' }),
      ],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries).toHaveLength(1);
    const [only] = result.current.entries;
    expect(only.kind).toBe('dream');
    expect(only.status).toBe('running');
    expect(entryId(only)).toBe('d-running');
  });

  it('caps retained terminal dream entries at 3 most-recent (by updatedAt) plus all running', () => {
    // MemoryManager has no eviction; without the cap, accumulating
    // completed dreams across a long session would blow up the dialog.
    // The cap keeps the dialog glanceable while still surfacing the
    // most recent outcomes (mirrors MonitorRegistry's terminal cap).
    //
    // 日本語
    // MemoryManager には古い記録を捨てる仕組み（eviction）が無い。上限が無いと、長いセッションで
    // 完了済み dream が溜まり続けてダイアログが膨れ上がる。上限を設けることで、ダイアログを
    // ひと目で見渡せる状態に保ちつつ、直近の結果は表示し続ける（MonitorRegistry の終了済み上限と同じ考え方）。
    const baseMs = Date.parse('2026-05-04T12:00:00.000Z');
    const completed = (id: string, mtime: number) => ({
      id,
      taskType: 'dream' as const,
      projectRoot: '/test/project',
      status: 'completed' as const,
      createdAt: new Date(baseMs + mtime - 1000).toISOString(),
      updatedAt: new Date(baseMs + mtime).toISOString(),
    });
    const { config } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      dreams: () => [
        completed('d-old-1', 1_000),
        completed('d-old-2', 2_000),
        completed('d-mid', 3_000),
        completed('d-recent', 4_000),
        completed('d-newest', 5_000),
        // Plus a running entry that must always survive the cap (caps
        // only trim terminals; running dreams are uncapped).
        // （加えて実行中のエントリ。これは必ず上限を生き残る。上限は終了済みだけを削り、実行中は無制限）
        dream('d-running-now', baseMs + 6_000, { status: 'running' }),
      ],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    const ids = result.current.entries.map(entryId).sort();
    // Surviving terminal entries: d-newest, d-recent, d-mid (top 3 by
    // updatedAt desc). The two oldest (d-old-1, d-old-2) get dropped.
    // The running dream survives unconditionally.
    //
    // 日本語
    // 残る終了済みエントリ: updatedAt 降順の上位 3 件 d-newest, d-recent, d-mid。
    // 最も古い 2 件（d-old-1, d-old-2）は捨てられる。実行中の dream は無条件に残る。
    expect(ids).toEqual(
      ['d-mid', 'd-newest', 'd-recent', 'd-running-now'].sort(),
    );
  });

  it('surfaces a cancelled dream with kind=dream so the dialog can render the terminal status', () => {
    // `'cancelled'` arrives via the dialog `x stop` / `task_stop` path
    // which routes through `MemoryManager.cancelTask`. The view-model
    // must accept it the same way it accepts `'completed'` / `'failed'`,
    // because the dialog's terminal-cap window depends on showing the
    // user the outcome of the abort they just triggered.
    //
    // 日本語
    // `'cancelled'` はダイアログの `x stop` や `task_stop` から `MemoryManager.cancelTask` を経由して
    // 届く。表示用モデル（view-model）は `'completed'` / `'failed'` と同じように受け入れなければ
    // ならない。ユーザーが今行った中断の結果を見せることが、終了済み表示枠の目的だから。
    const { config } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      dreams: () => [dream('d-stopped', 100, { status: 'cancelled' })],
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries).toHaveLength(1);
    const [only] = result.current.entries;
    expect(only.kind).toBe('dream');
    expect(only.status).toBe('cancelled');
  });

  // 【補足】dream は「現在のプロジェクトのもの」と「ユーザー全体（scope: 'user'）のもの」だけを
  // 表示し、別プロジェクトの dream は除外されることを確認する。
  it('shows the current project Dream and global User Dream only', () => {
    const { config } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      dreams: () => [
        dream('project-dream', 100),
        dream('other-project-dream', 200, {
          projectRoot: '/other/project',
        }),
        dream('user-dream', 300, {
          projectRoot: '/global/user-memory',
          metadata: { scope: 'user' },
        }),
      ],
    });

    const { result } = renderHook(() => useBackgroundTaskView(config));

    expect(result.current.entries.map(entryId)).toEqual([
      'user-dream',
      'project-dream',
    ]);
  });

  it('subscribes to MemoryManager with a dream taskType filter so extract notifies are skipped at the source', () => {
    // The taskType filter on MemoryManager.subscribe() is the
    // primary perf guard — it prevents the per-UserQuery extract
    // notify from waking the bg-tasks UI listener at all (avoids the
    // O(n) dream-snapshot fetch + signature compare that would
    // otherwise run on every extract transition). Pin the filter so
    // a future refactor that drops the opts arg fails the test
    // rather than silently re-introducing the wakeups.
    //
    // 日本語
    // MemoryManager.subscribe() の taskType フィルタは最も重要な性能対策。UserQuery ごとに
    // 発生する extract（記憶抽出）の通知で、バックグラウンドタスク UI のリスナーがそもそも
    // 起こされないようにする（起こされると、extract の状態遷移のたびに O(n) の dream スナップショット
    // 取得とシグネチャ比較が走る）。フィルタを固定し、将来 opts 引数が消えたら、起床が黙って
    // 復活するのではなくテストが失敗するようにする。
    const { config, memoryMgr } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
    });
    renderHook(() => useBackgroundTaskView(config));
    expect(memoryMgr.subscribe).toHaveBeenCalledTimes(1);
    expect(memoryMgr.lastSubscribeOpts).toEqual({ taskType: 'dream' });
  });

  it('skips setEntries when the memory listener fires with unchanged dream content', () => {
    // MemoryManager.subscribe() fires for ALL task transitions, including
    // extract task records that have no dialog surface. Without the
    // dream-signature dedup, every extract notify would trigger a full
    // re-merge + a fresh array reference into setEntries — re-rendering
    // the dialog and pill on entries that are byte-identical to the
    // previous snapshot. This test pins the dedup by firing the memory
    // listener while the dream snapshot stays unchanged and asserting
    // that the entries reference is preserved.
    //
    // 日本語
    // MemoryManager.subscribe() は全タスクの遷移で発火し、ダイアログに表示しない extract タスクの
    // レコードも含む。dream シグネチャによる重複排除（dedup）が無いと、extract の通知のたびに
    // 全体の再マージと新しい配列参照の setEntries が起き、前回とバイト単位で同一のエントリなのに
    // ダイアログとピルが再描画される。このテストでは dream のスナップショットを変えずにメモリの
    // リスナーを発火し、entries の参照が保たれることを確認して重複排除を固定する。
    const dreams: Array<ReturnType<typeof dream>> = [dream('d-only', 100)];
    const { config, memoryMgr } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      dreams: () => dreams,
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    const before = result.current.entries;
    expect(before.map(entryId)).toEqual(['d-only']);

    // Fire the memory listener without mutating `dreams`. With the
    // signature-dedup in place, this must NOT call setEntries; React
    // will then preserve the existing array reference.
    //
    // 日本語
    // `dreams` を変更せずにメモリのリスナーを発火する。シグネチャによる重複排除があれば
    // setEntries は呼ばれず、React は既存の配列参照をそのまま保つ。
    act(() => memoryMgr.fire());
    expect(result.current.entries).toBe(before);

    // Sanity check the inverse path: when dreams DO change, the
    // listener must propagate. A flipped status should change the
    // signature and force a fresh setEntries.
    //
    // 日本語
    // 逆方向の確認: dream が本当に変わったときは、リスナーが変更を伝えなければならない。
    // status が変わればシグネチャも変わり、新しい setEntries が強制される。
    dreams.splice(0, 1, dream('d-only', 100, { status: 'completed' }));
    act(() => memoryMgr.fire());
    expect(result.current.entries).not.toBe(before);
    expect(result.current.entries[0]?.status).toBe('completed');
  });

  // 【補足】MemoryManager の購読リスナー発火で dream の追加・状態変化が一覧に反映されること。
  it('refreshes entries when the memory manager fires its subscribe listener', () => {
    const dreams: Array<ReturnType<typeof dream>> = [];
    const { config, memoryMgr } = makeConfig({
      agents: () => [],
      shells: () => [],
      monitors: () => [],
      dreams: () => dreams,
    });
    const { result } = renderHook(() => useBackgroundTaskView(config));
    expect(result.current.entries).toEqual([]);

    dreams.push(dream('d-1', 100));
    act(() => memoryMgr.fire());
    expect(result.current.entries.map(entryId)).toEqual(['d-1']);

    // A subsequent terminal state update must propagate the new status
    // (running → completed) and survive the filter (only pending /
    // skipped get dropped).
    //
    // 日本語
    // その後の終了状態への更新（running → completed）は新しい status として伝わり、
    // フィルタも通過しなければならない（除外されるのは pending / skipped だけ）。
    dreams.splice(0, dreams.length, dream('d-1', 100, { status: 'completed' }));
    act(() => memoryMgr.fire());
    const [only] = result.current.entries;
    expect(only.kind).toBe('dream');
    expect(only.status).toBe('completed');
  });
});
