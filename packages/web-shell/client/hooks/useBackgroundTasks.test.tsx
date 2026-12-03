// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionTasksStatus,
  DaemonSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonSessionWorkflowTasksStatus,
} from '@qwen-code/sdk/daemon';
import { TASKS_STATUS_ACTIVE_EVENT } from '../components/messages/TasksStatusMessage';
import { useBackgroundTasks } from './useBackgroundTasks';

// 【補足】このファイルの役割: hooks/useBackgroundTasks.ts（セッションのバックグラウンドタスクと
// スケジュール済みタスク cron/loop/wakeup を daemon からポーリング取得するフック）の単体テスト。
// テストの仕組み:
// - フェイクタイマー（vi.useFakeTimers）で setTimeout を手動で進め、3 秒/30 秒間隔のポーリング回数を数える。
// - Harness コンポーネントがモジュール変数（sessionId, connected など）を引数としてフックに渡すので、
//   変数を書き換えて rerenderHarness() すれば「props が変わった」状況を再現できる。
// - daemon SDK（useActions / owner guard）と daemon 利用可否コンテキストを vi.mock で差し替える。
// 主な検証観点: 停止/再開条件、タスクパネル表示中の一時停止、セッション・接続（attachment）切替時に
// 古い応答を捨てること、スケジュール済みタスクの扱いとポーリング間隔。
// IS_REACT_ACT_ENVIRONMENT=true は React に「act() でラップされたテスト環境」であることを伝える設定。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

// 【補足】モックの共有状態。vi.hoisted() で定義すると vi.mock() のファクトリ（ファイル先頭へ巻き上げられて
// import より先に実行される）からも参照できる。
// - ownerVersion: セッション所有者（接続 attachment）の世代番号。テストで +1 すると「再接続・切替」を表す。
// - ownerGuard.capture: 呼ばれた時点の世代を覚え、isCurrent() で世代が変わっていないかを返す（beforeEach で実装）。
// - availability: useDaemonAvailability() が返す daemon の利用可否。
// - actions.getTasks / getWorkflowTasks: daemon へのタスク取得 API（旧エンドポイント / ワークフロー付き）。
const sdkMock = vi.hoisted(() => ({
  ownerVersion: 0,
  availability: 'available',
  ownerGuard: { capture: vi.fn() },
  actions: {
    getTasks: vi.fn(),
    getWorkflowTasks: vi.fn(),
  },
}));

vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailability: () => sdkMock.availability,
  useDaemonAvailabilityController: () => undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdkMock.actions,
  useDaemonSessionOwnerGuard: () => sdkMock.ownerGuard,
}));

// 【補足】Harness がフックへ渡す引数。各テストで書き換えてから render/rerender する（初期値は beforeEach で再設定）。
// latestTasks にはフックの最新の戻り値が入る。
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let sessionId: string | undefined = 'session-a';
let connected = true;
let taskActivityKey = 'monitor:running';
/** The activity fact the transcript walk would report for the key above. （上のキーに対して、トランスクリプト走査が報告するはずの「実行中かどうか」の事実） */
let taskActivityActive = false;
let refreshTrigger = 0;
let workflowsEnabled = false;
let scheduledTaskActivityKey = '';
const scheduledTasksHandler = vi.fn();
let latestTasks: DaemonSessionTaskWithWorkflowStatus[] = [];

// 【補足】外から resolve できる Promise を作るヘルパー。応答の到着タイミングをテスト側で制御し、
// 「古いリクエストの応答が遅れて届く」状況を再現するのに使う。
function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  if (!resolve) throw new Error('deferred promise did not initialize');
  return { promise, resolve };
}

// 【補足】getTasks / getWorkflowTasks の応答（スナップショット）と monitor タスクを作るテスト用ファクトリ。
function snapshot(
  id: string,
  tasks: DaemonSessionTaskStatus[] = [],
): DaemonSessionTasksStatus {
  return {
    v: 1,
    sessionId: id,
    now: Date.now(),
    tasks,
  };
}

function workflowSnapshot(
  id: string,
  tasks: DaemonSessionTaskWithWorkflowStatus[] = [],
): DaemonSessionWorkflowTasksStatus {
  return {
    v: 1,
    sessionId: id,
    now: Date.now(),
    tasks,
  };
}

function monitor(
  id: string,
  status: 'running' | 'completed',
): DaemonSessionTaskStatus {
  return {
    kind: 'monitor',
    id,
    label: id,
    description: id,
    status,
    startTime: Date.now(),
    runtimeMs: 1,
    command: `echo ${id}`,
    eventCount: 0,
    droppedLines: 0,
    lastEventTime: 0,
  };
}

// 【補足】フックを呼ぶだけで何も描画しないテスト用コンポーネント。
function Harness() {
  latestTasks = useBackgroundTasks(
    sessionId,
    taskActivityKey,
    taskActivityActive,
    connected,
    refreshTrigger,
    workflowsEnabled,
    scheduledTasksHandler,
    scheduledTaskActivityKey,
  );
  return null;
}

async function renderHarness() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Harness />);
  });
}

async function rerenderHarness() {
  await act(async () => {
    root?.render(<Harness />);
  });
}

// 【補足】毎テスト前に引数とモックを初期状態に戻す。capture() は呼ばれた時点の ownerVersion を閉じ込め、
// 後で ownerVersion が増えると isCurrent() が false になる（実際の owner guard の挙動を模倣）。
beforeEach(() => {
  vi.useFakeTimers();
  sessionId = 'session-a';
  connected = true;
  sdkMock.availability = 'available';
  taskActivityKey = 'monitor:running';
  taskActivityActive = false;
  refreshTrigger = 0;
  workflowsEnabled = false;
  scheduledTaskActivityKey = '';
  scheduledTasksHandler.mockReset();
  latestTasks = [];
  sdkMock.actions.getTasks.mockReset();
  sdkMock.actions.getWorkflowTasks.mockReset();
  sdkMock.ownerVersion = 0;
  sdkMock.ownerGuard.capture.mockImplementation(() => {
    const version = sdkMock.ownerVersion;
    return { isCurrent: () => sdkMock.ownerVersion === version };
  });
});

// 【補足】daemon が利用不可かつセッション切断中は、60 秒進めてもポーリングせず、表示中の一覧（m1）は残す。
// daemon が利用可能に戻っただけではまだ取得せず、セッション接続（connected=true）が揃った時点で
// 1 回再取得して最新（m2）に置き換わることを検証する。切断中に一覧が消えたり無駄な要求が飛ぶのを防ぐため。
it('keeps task rows while paused and reloads after the daemon and session reconnect', async () => {
  sdkMock.actions.getTasks.mockResolvedValue(
    snapshot('session-a', [monitor('m1', 'running')]),
  );
  await renderHarness();
  expect(latestTasks.map((task) => task.id)).toEqual(['m1']);
  sdkMock.availability = 'unavailable';
  connected = false;
  await rerenderHarness();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
  expect(latestTasks.map((task) => task.id)).toEqual(['m1']);
  sdkMock.actions.getTasks.mockResolvedValue(
    snapshot('session-a', [monitor('m2', 'running')]),
  );
  sdkMock.availability = 'available';
  await rerenderHarness();
  expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
  expect(latestTasks.map((task) => task.id)).toEqual(['m1']);
  connected = true;
  await rerenderHarness();
  expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  expect(latestTasks.map((task) => task.id)).toEqual(['m2']);
});

// 【補足】scheduledTasks フィールドが無い（旧 daemon で非対応）応答ではコールバックを呼ばず、
// フィールドがあって空配列（対応済みだが予定なし）のときは [] でコールバックを呼ぶ、という区別を検証する。
it('distinguishes an unsupported legacy snapshot from a supported empty one', async () => {
  sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));
  await renderHarness();
  expect(scheduledTasksHandler).not.toHaveBeenCalled();

  sdkMock.actions.getTasks.mockResolvedValue({
    ...snapshot('session-a'),
    scheduledTasks: [],
  });
  await act(async () => vi.advanceTimersByTimeAsync(3_000));
  expect(scheduledTasksHandler).toHaveBeenCalledExactlyOnceWith([]);
});

// 【補足】workflowsEnabled=true ならワークフロー情報付きの getWorkflowTasks（silent: true）を使い、
// 旧エンドポイント getTasks は呼ばないことを検証する。
it('uses the opt-in task snapshot when workflows are enabled', async () => {
  const workflow: DaemonSessionWorkflowTaskStatus = {
    kind: 'workflow',
    id: 'workflow-1',
    label: 'review-and-fix',
    description: 'Review and fix',
    status: 'running',
    startTime: Date.now(),
    runtimeMs: 1,
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
  };
  workflowsEnabled = true;
  sdkMock.actions.getWorkflowTasks.mockResolvedValue({
    v: 1,
    sessionId: 'session-a',
    now: Date.now(),
    tasks: [workflow],
  });

  await renderHarness();

  expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledWith({
    silent: true,
  });
  expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();
  expect(latestTasks).toEqual([workflow]);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('useBackgroundTasks', () => {
  // 【補足】ワークフロー呼び出しが実行中（taskActivityActive=true）なのに、daemon 側ではまだタスクが
  // 登録されておらず空応答が続くケース。空応答 2 回で止まらず（active の間は空カウントしない）、
  // 3 回目で登録されたワークフローを取得できることを検証する。
  it('keeps polling while an active workflow is waiting to register', async () => {
    taskActivityKey = 'workflow-call:in_progress';
    taskActivityActive = true;
    workflowsEnabled = true;
    const runningWorkflow = {
      kind: 'workflow' as const,
      id: 'wf-live',
      label: 'Live workflow',
      description: 'Live workflow',
      status: 'running' as const,
      startTime: Date.now(),
      runtimeMs: 1,
      isBackgrounded: false,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    };
    sdkMock.actions.getWorkflowTasks
      .mockResolvedValueOnce(workflowSnapshot('session-a'))
      .mockResolvedValueOnce(workflowSnapshot('session-a'))
      .mockResolvedValue(workflowSnapshot('session-a', [runningWorkflow]));

    await renderHarness();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledTimes(3);
    expect(latestTasks).toEqual([runningWorkflow]);
  });

  // 【補足】スナップショットに終了済み（completed）のワークフローしか無くても、呼び出しが実行中なら
  // 「全部終わった」とみなして止めず、新しく走り出したワークフロー（wf-new）を拾えることを検証する。
  it('keeps polling past a terminal snapshot while workflow activity is live', async () => {
    taskActivityKey = 'workflow-call:in_progress';
    taskActivityActive = true;
    workflowsEnabled = true;
    const terminalWorkflow = {
      kind: 'workflow' as const,
      id: 'wf-old',
      label: 'Old workflow',
      description: 'Old workflow',
      status: 'completed' as const,
      startTime: Date.now() - 100,
      endTime: Date.now(),
      runtimeMs: 100,
      isBackgrounded: false,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    };
    const runningWorkflow = {
      ...terminalWorkflow,
      id: 'wf-new',
      status: 'running' as const,
      endTime: undefined,
      runtimeMs: 1,
    };
    sdkMock.actions.getWorkflowTasks
      .mockResolvedValueOnce(workflowSnapshot('session-a', [terminalWorkflow]))
      .mockResolvedValueOnce(workflowSnapshot('session-a', [terminalWorkflow]))
      .mockResolvedValue(
        workflowSnapshot('session-a', [terminalWorkflow, runningWorkflow]),
      );

    await renderHarness();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledTimes(3);
    expect(latestTasks).toContainEqual(runningWorkflow);
  });

  // 【補足】タスクパネル表示イベント（TASKS_STATUS_ACTIVE_EVENT）は sessionId で絞り込まれる。
  // 別セッション（session-b）のパネルが開いても止まらず（2 回目の取得あり）、
  // 同じセッション（session-a）のパネルが開いたらポーリングが一時停止する（回数が増えない）。
  it('only pauses polling for a task panel in the same session', async () => {
    const runningMonitor = monitor('monitor-a', 'running');
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [runningMonitor]),
    );
    await renderHarness();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-b' },
        }),
      );
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('stops polling when a workflow call is unobservable through the legacy endpoint', async () => {
    // Flag off: the hook polls getTasks(), which never carries workflow
    // tasks. Holding activity open on a live workflow call made the
    // empty-snapshot branch return before the counter and the terminal
    // branch require !active — neither could fire, so the 3s poll ran for
    // the rest of the run. The caller now reports the workflow call as
    // unobservable, and the empty-poll budget ends it.
    //
    // 日本語
    // フラグ off: フックは getTasks() をポーリングするが、この応答にはワークフロータスクが決して含まれない。
    // 以前は実行中のワークフロー呼び出しで activity を「進行中」のままにしていたため、空スナップショットの分岐が
    // カウンタ加算より前に return し、終了判定の分岐も !active を要求していた。どちらも発火できず、
    // 3 秒ポーリングが実行の最後まで続いていた。現在は呼び出し側がそのワークフロー呼び出しを
    // 「観測不能」（taskActivityActive=false）として報告し、空応答の上限回数でポーリングが終わる。
    taskActivityKey = 'workflow-call:in_progress';
    taskActivityActive = false;
    workflowsEnabled = false;
    sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));

    await renderHarness();
    // One tick per act: React flushes the stop between them, where a single
    // long advance would run every interval before re-rendering once.
    // 1 回の act につき 1 ティック進める: 間で React が停止（setPollingActive(false)）を反映できる。
    // 1 回で長く進めると、再レンダー前にすべてのタイマーが実行されてしまい停止を検証できない。
    for (let tick = 0; tick < 8; tick += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
    }

    // The mount call plus one more before the empty-poll budget ends it.
    // マウント時の 1 回 + もう 1 回で、空応答の上限（MAX_EMPTY_TASK_POLLS=2）に達して止まる。
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(sdkMock.actions.getWorkflowTasks).not.toHaveBeenCalled();
  });

  // 【補足】空応答 2 回で一度止まったポーリングが、taskActivityActive が true に変わった再レンダーで
  // 再始動（rearm）すること。開始用 effect の依存配列に taskActivityActive が入っていることの回帰テスト。
  it('rearms polling when task activity becomes active', async () => {
    taskActivityKey = 'workflow-call:stable';
    taskActivityActive = false;
    sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));
    await renderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    taskActivityActive = true;
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
  });

  // 【補足】旧エンドポイントで止まった後に workflowsEnabled が true になると、ワークフロー用エンドポイントで
  // 直ちに再取得し、その結果が一覧に反映されることを検証する。
  it('rearms polling on the workflow endpoint when workflows become enabled', async () => {
    taskActivityKey = 'workflow-call:stable';
    sdkMock.actions.getTasks.mockResolvedValue(snapshot('session-a'));
    sdkMock.actions.getWorkflowTasks.mockResolvedValue(
      workflowSnapshot('session-a', [
        {
          kind: 'workflow',
          id: 'wf-rearmed',
          label: 'Rearmed workflow',
          description: 'Rearmed workflow',
          status: 'running',
          startTime: Date.now(),
          runtimeMs: 1,
          isBackgrounded: false,
          currentPhase: null,
          phaseVisits: [],
          dispatches: [],
          agentsDispatched: 0,
          agentsCompleted: 0,
          tokensSpent: 0,
          tokenBudgetTotal: null,
          recentLogs: [],
          pendingApprovalCount: 0,
        },
      ]),
    );
    await renderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);

    workflowsEnabled = true;
    await rerenderHarness();

    expect(sdkMock.actions.getWorkflowTasks).toHaveBeenCalledOnce();
    expect(latestTasks.map((task) => task.id)).toEqual(['wf-rearmed']);
  });

  it('resumes polling for a new session after a panel left open in the old one', async () => {
    // Split view keeps the previous session's pane mounted, so switching
    // primary fires no `active: false`, and when that pane's panel finally
    // closes its event carries the OLD sessionId and is filtered out. With
    // the latch never reset, the new session's polling stays blocked for
    // good — the guard outranks every refreshTrigger bump.
    //
    // 日本語
    // 分割表示（split view）では前のセッションのペインがマウントされたままなので、メイン（primary）を切り替えても
    // `active: false` は発火しない。そのペインのパネルが後で閉じたときのイベントは古い sessionId を持つため
    // フィルタで捨てられる。ラッチ（tasksPanelActive）がリセットされないままだと、新しいセッションのポーリングは
    // 永久にブロックされる — このガードは refreshTrigger をいくら増やしても優先されてしまうため。
    // 【補足】フック側では sessionId が変わったときに tasksPanelActive を false に戻すことでこれを防いでいる。
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [monitor('monitor-a', 'running')]),
    );
    await renderHarness();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });

    sdkMock.actions.getTasks.mockClear();
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-b', [monitor('monitor-b', 'running')]),
    );
    sessionId = 'session-b';
    await rerenderHarness();

    // The stale pane's panel closes only now, naming the session it was
    // opened in.
    // 古いペインのパネルがここで初めて閉じる。イベントには開いたときのセッション（session-a）が入っている。
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: false, sessionId: 'session-a' },
        }),
      );
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(sdkMock.actions.getTasks.mock.calls.length).toBeGreaterThan(0);
    // `monitor()` stamps startTime from the clock, so compare identity.
    // `monitor()` は startTime を現在時刻で埋めるので、オブジェクト全体ではなく id で比較する。
    expect(latestTasks.map((task) => task.id)).toEqual(['monitor-b']);
  });

  // 【補足】同じセッションのまま接続（attachment = owner 世代）だけが変わっても、パネル表示による
  // 一時停止は維持される（ラッチはセッション単位で、再接続では解除しない）ことを検証する。
  it('keeps same-session polling paused across an attachment change', async () => {
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [monitor('monitor-a', 'running')]),
    );
    await renderHarness();
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TASKS_STATUS_ACTIVE_EVENT, {
          detail: { active: true, sessionId: 'session-a' },
        }),
      );
    });
    sdkMock.actions.getTasks.mockClear();

    sdkMock.ownerVersion += 1;
    await rerenderHarness();
    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();
  });

  // 【補足】一時的な取得失敗（一般的な Error）は警告ログだけ出して次回ポーリングで再試行する。
  // console.warn はテスト出力を汚さないよう spyOn で黙らせている。
  it('keeps polling after a transient task refresh failure', async () => {
    const runningMonitor = monitor('monitor-a', 'running');
    sdkMock.actions.getTasks
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue(snapshot('session-a', [runningMonitor]));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([runningMonitor]);
    warn.mockRestore();
  });

  // 【補足】「Daemon session is not connected」のようなセッション切断エラーなら再試行せずポーリングを止める
  // （utils/sessionErrors.ts の isSessionDisconnectedError で判定）。6 秒進めても呼び出しは 1 回のまま。
  it('stops polling when the session is disconnected', async () => {
    sdkMock.actions.getTasks.mockRejectedValue(
      new Error('Get tasks failed: Daemon session is not connected'),
    );

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
  });

  // 【補足】ツール呼び出し由来の活動キーが無くても、外部から refreshTrigger が増えれば（例: フォークした
  // エージェントのようにトランスクリプト外で始まったタスク）ポーリングを始め、実行中なら 3 秒後も続ける。
  it('starts polling when an out-of-band task triggers a refresh', async () => {
    taskActivityKey = '';
    taskActivityActive = false;
    const runningFork = {
      kind: 'agent' as const,
      id: 'fork-agent-1',
      label: 'Review current changes',
      description: 'Review current changes',
      status: 'running' as const,
      startTime: Date.now(),
      runtimeMs: 1,
      isBackgrounded: true,
    };
    sdkMock.actions.getTasks.mockResolvedValue(
      snapshot('session-a', [runningFork]),
    );

    await renderHarness();
    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();

    refreshTrigger = 1;
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(latestTasks).toEqual([runningFork]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  // 【補足】セッション A の要求が未完了のままセッション B に切り替わるケース。
  // 1. 切替直後、A の応答を待たずに B 用の要求をすぐ出す（in-flight マーカーは owner 単位なので重複扱いされない）。
  // 2. 遅れて届いた A の応答は owner/sessionId 不一致で捨てられ、一覧は空のまま。
  // 3. B の応答は反映され、その後も 3 秒間隔でポーリングが続く。
  it('ignores an old response and starts polling the new session immediately', async () => {
    const sessionA = deferred<DaemonSessionTasksStatus>();
    const sessionB = deferred<DaemonSessionTasksStatus>();
    const runningMonitor = monitor('monitor-b', 'running');
    sdkMock.actions.getTasks
      .mockReturnValueOnce(sessionA.promise)
      .mockReturnValueOnce(sessionB.promise)
      .mockResolvedValue(snapshot('session-b', [runningMonitor]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    expect(sdkMock.actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
    });

    sessionId = 'session-b';
    sdkMock.ownerVersion += 1;
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(sdkMock.actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
    });

    await act(async () => {
      sessionA.resolve(
        snapshot('session-a', [monitor('monitor-a', 'completed')]),
      );
      await sessionA.promise;
    });
    expect(latestTasks).toEqual([]);

    await act(async () => {
      sessionB.resolve(snapshot('session-b', [runningMonitor]));
      await sessionB.promise;
    });

    expect(latestTasks).toEqual([runningMonitor]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
    expect(sdkMock.actions.getTasks).toHaveBeenLastCalledWith({
      silent: true,
    });
  });

  // 【補足】sessionId は同じでも接続（owner 世代）が変わった後に届いた古い応答は反映しない。
  // sessionId の比較だけでは防げないケースを owner.isCurrent() で防いでいることの検証。
  it('ignores an old attachment response when the session id is unchanged', async () => {
    const request = deferred<DaemonSessionTasksStatus>();
    sdkMock.actions.getTasks.mockReturnValueOnce(request.promise);
    await renderHarness();

    sdkMock.ownerVersion += 1;
    await act(async () => {
      request.resolve(
        snapshot('session-a', [monitor('stale-monitor', 'running')]),
      );
      await request.promise;
    });

    expect(latestTasks).toEqual([]);
  });

  // 【補足】古い接続の要求が応答せず止まっている（hang）間でも、新しい接続ではすぐ取得を始める。
  // その後古い応答が届いても、新しい一覧（replacement-monitor）を上書きしない。
  it('starts polling a replacement attachment while the old request hangs', async () => {
    const oldRequest = deferred<DaemonSessionTasksStatus>();
    const runningMonitor = monitor('replacement-monitor', 'running');
    sdkMock.actions.getTasks
      .mockReturnValueOnce(oldRequest.promise)
      .mockResolvedValueOnce(snapshot('session-a', [runningMonitor]));

    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    sdkMock.ownerVersion += 1;
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(latestTasks).toEqual([runningMonitor]);

    await act(async () => {
      oldRequest.resolve(
        snapshot('session-a', [monitor('stale-monitor', 'completed')]),
      );
      await oldRequest.promise;
    });
    expect(latestTasks).toEqual([runningMonitor]);
  });

  // 【補足】タスク活動キーが空でも scheduledTaskActivityKey が変われば、同じ getTasks スナップショット経路で
  // 1 回だけ取得し、予定（wakeup）をコールバックに渡す。予定専用の別リクエストは作らない設計の確認。
  it('opens the shared snapshot channel for scheduled-task activity without a second request path', async () => {
    taskActivityKey = '';
    sdkMock.actions.getTasks.mockResolvedValue({
      ...snapshot('session-a'),
      scheduledTasks: [
        {
          id: 'session-wakeup-1',
          source: 'wakeup',
          cronExpr: '@wakeup',
          prompt: 'continue checking',
          recurring: false,
          createdAt: 100,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: 10_000,
        },
      ],
    });
    await renderHarness();
    expect(sdkMock.actions.getTasks).not.toHaveBeenCalled();

    scheduledTaskActivityKey = 'wakeup:create:completed';
    await rerenderHarness();

    expect(sdkMock.actions.getTasks).toHaveBeenCalledExactlyOnceWith({
      silent: true,
    });
    expect(scheduledTasksHandler).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: 'session-wakeup-1', source: 'wakeup' }),
    ]);
  });

  // 【補足】実行中タスクと有効な予定の両方があるときは、30 秒ではなく 3 秒間隔を維持することを
  // 2,999ms / 1ms の境界で厳密に確認する（予定があるからといって実行中タスクの更新を遅らせない）。
  it('keeps the background-task cadence when schedules are also pending', async () => {
    vi.useFakeTimers();
    sdkMock.actions.getTasks.mockResolvedValue({
      ...snapshot('session-a', [monitor('monitor-live', 'running')]),
      scheduledTasks: [
        {
          id: 'pending-cron',
          source: 'cron',
          cronExpr: '*/5 * * * *',
          prompt: 'keep polling',
          recurring: true,
          createdAt: 100,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: 90_000,
          enabled: true,
        },
      ],
    });
    taskActivityActive = true;
    scheduledTaskActivityKey = 'create-cron';
    await renderHarness();

    await act(() => vi.advanceTimersByTimeAsync(2_999));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(3);
  });

  // 【補足】実行中タスクは無く（completed のみ）、有効な予定だけがある場合は 30 秒間隔になる
  // （29 秒時点ではまだ 1 回）。30 秒目の取得で予定が外部で止められて空になっていれば、
  // コールバックに [] を渡してポーリングを終了し、以後は呼ばれないことを検証する。
  it('uses a bounded 30-second cadence for pending schedules and settles after an external stop', async () => {
    vi.useFakeTimers();
    let pending = true;
    sdkMock.actions.getTasks.mockImplementation(() => {
      const result = snapshot('session-a', [
        monitor('settled-background', 'completed'),
      ]);
      result.scheduledTasks = pending
        ? [
            {
              id: 'pending-wakeup',
              source: 'wakeup',
              cronExpr: '@wakeup',
              prompt: 'continue checking',
              recurring: false,
              createdAt: 100,
              expiresAt: null,
              lastFiredAt: null,
              nextRunAt: 90_000,
              enabled: true,
            },
          ]
        : [];
      return Promise.resolve(result);
    });
    taskActivityKey = 'scheduled-activity';
    scheduledTaskActivityKey = 'create-wakeup';
    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    pending = false;
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
    expect(scheduledTasksHandler).toHaveBeenLastCalledWith([]);

    // Even with a retained terminal task row, the external stop is observed
    // before polling settles; no later read may resurrect it.
    // 終了済みのタスク行が残っていても、外部からの停止はポーリングが落ち着く前に観測される。
    // その後の読み込みで停止した予定が復活してはならない（以降の取得は発生しない）。
    await act(() => vi.advanceTimersByTimeAsync(9_000));
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });

  it('re-syncs immediately when scheduledTaskActivityKey changes while polling at 30s cadence', async () => {
    vi.useFakeTimers();
    sdkMock.actions.getTasks.mockImplementation(() => {
      const result = snapshot('session-a', []);
      result.scheduledTasks = [
        {
          id: 'active-cron',
          source: 'cron',
          cronExpr: '*/5 * * * *',
          prompt: 'watch',
          recurring: true,
          createdAt: 100,
          expiresAt: null,
          lastFiredAt: null,
          nextRunAt: 90_000,
          enabled: true,
        },
      ];
      return Promise.resolve(result);
    });
    scheduledTaskActivityKey = 'create-1';
    await renderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(1);

    // Settled at the 30s cadence; a new cron_delete/cron_create bumps
    // scheduledTaskActivityKey and must trigger an immediate refresh without
    // waiting for the 30s timer.
    // 30 秒間隔で落ち着いている状態でも、新しい cron_delete / cron_create により
    // scheduledTaskActivityKey が変わったら、30 秒タイマーを待たずに即座に再取得しなければならない。
    scheduledTaskActivityKey = 'create-1|delete-1';
    await rerenderHarness();
    expect(sdkMock.actions.getTasks).toHaveBeenCalledTimes(2);
  });
});
