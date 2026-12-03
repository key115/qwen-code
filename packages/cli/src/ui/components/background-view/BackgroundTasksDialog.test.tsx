/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { act } from '@testing-library/react';
import { cleanup, render } from 'ink-testing-library';
import type {
  Config,
  WorkflowApproval,
  WorkflowTask,
} from '@qwen-code/qwen-code-core';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core';
import { BackgroundTasksDialog } from './BackgroundTasksDialog.js';
import {
  BackgroundTaskViewProvider,
  useBackgroundTaskViewActions,
  useBackgroundTaskViewState,
} from '../../contexts/BackgroundTaskViewContext.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../../config/settings.js';
import {
  type AgentDialogEntry,
  type DreamDialogEntry,
  useBackgroundTaskView,
  type DialogEntry,
} from '../../hooks/useBackgroundTaskView.js';
import { useKeypress } from '../../hooks/useKeypress.js';

// 【補足】このファイルの役割:
// - ./BackgroundTasksDialog.tsx（バックグラウンドタスク一覧ダイアログ。サブエージェント・シェル・モニター・
//   dream・ワークフローを一覧/詳細の 2 モードで表示し、キーで停止・一時停止・再開・承認応答を行う）の総合テスト。
// - 状態管理は ../../contexts/BackgroundTaskViewContext.tsx の BackgroundTaskViewProvider が担い、
//   ダイアログはそこから state（dialogMode / selectedIndex など）と actions を受け取る。
// - テストの組み立て（setup() が返す Harness）:
//   1. useBackgroundTaskView（一覧データを供給するフック）をモック化し、テストから entries を直接与える。
//   2. useKeypress をモック化し、登録されたキーハンドラを配列に溜めて pressKey() で直接呼ぶ。
//   3. Config はレジストリ類（BackgroundTaskRegistry / MonitorRegistry / MemoryManager /
//      WorkflowRunRegistry）の必要メソッドだけを vi.fn() で持つスタブにし、「どの API が呼ばれたか」を検証する。
//   4. Probe コンポーネントで Context の state / actions をテスト側へ持ち出し、モード遷移を直接確認する。
// - 主な検証観点: 詳細表示中のエントリが終了/消失/並び替えされた時の一覧への自動復帰、フォアグラウンド
//   キャンセルの 2 回押し確認、種別ごとのキャンセル経路、ANSI 無害化、承認ダイアログへのキー委譲、
//   ワークフローの一時停止/再開、自動オープン時の誤操作防止、ネスト表示、活動履歴の表示。

vi.mock('../../hooks/useBackgroundTaskView.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../hooks/useBackgroundTaskView.js')
    >();
  // Only the hook itself is stubbed (the Harness feeds entries directly);
  // the module's pure helpers (entryId, compareActiveThenTerminal) keep
  // their real implementations so renderer behavior can't silently drift
  // from production — a hand-inlined copy here previously risked exactly
  // that.
  //
  // 日本語
  // スタブ化するのはフック本体だけ（エントリは Harness が直接与える）。モジュールの純粋ヘルパー
  // （entryId、compareActiveThenTerminal）は本物の実装のままにして、描画の振る舞いが本番と黙ってずれない
  // ようにする。以前ここに手作業でコピーした実装を置いていたときは、まさにそのずれの危険があった。
  return { ...actual, useBackgroundTaskView: vi.fn() };
});

vi.mock('../../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

const mockedUseBackgroundTaskView = vi.mocked(useBackgroundTaskView);
const mockedUseKeypress = vi.mocked(useKeypress);

// 【補足】以下の entry / dreamEntry / monitorEntry は一覧項目（DialogEntry）を作るテスト用ファクトリ。
// entry はサブエージェント（kind: 'agent'）で、既定はバックグラウンド実行（isBackgrounded: true）の実行中。
// ワークフロー用の workflowEntry はファイル後半で定義されている（function 宣言は巻き上げられるので前方参照できる）。

function entry(overrides: Partial<AgentDialogEntry> = {}): AgentDialogEntry {
  return {
    id: 'a',
    kind: 'agent',
    agentId: 'a',
    description: 'desc',
    isBackgrounded: true,
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    outputFile: '/tmp/agent.jsonl',
    outputOffset: 0,
    notified: false,
    ...overrides,
  } as AgentDialogEntry;
}

function dreamEntry(
  overrides: Partial<DreamDialogEntry> = {},
): DreamDialogEntry {
  return {
    kind: 'dream',
    dreamId: 'd-1',
    status: 'running',
    startTime: 0,
    sessionCount: 7,
    progressText: 'Scheduled managed auto-memory dream.',
    ...overrides,
  };
}

function monitorEntry(overrides: Partial<DialogEntry> = {}): DialogEntry {
  return {
    kind: 'monitor',
    monitorId: 'mon-1',
    command: 'tail -f app.log',
    description: 'watch app logs',
    status: 'running',
    startTime: 0,
    abortController: new AbortController(),
    eventCount: 0,
    lastEventTime: 0,
    maxEvents: 1000,
    idleTimeoutMs: 300_000,
    droppedLines: 0,
    ...overrides,
  } as DialogEntry;
}

interface ProbeHandle {
  actions: ReturnType<typeof useBackgroundTaskViewActions>;
  state: ReturnType<typeof useBackgroundTaskViewState>;
  setEntries: (next: readonly DialogEntry[]) => void;
}

interface Harness {
  cancel: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  abandon: ReturnType<typeof vi.fn>;
  monitorCancel: ReturnType<typeof vi.fn>;
  dreamCancelTask: ReturnType<typeof vi.fn>;
  backgroundResolvePendingApproval: ReturnType<typeof vi.fn>;
  workflowResolvePendingApproval: ReturnType<typeof vi.fn>;
  workflowPause: ReturnType<typeof vi.fn>;
  workflowResume: ReturnType<typeof vi.fn>;
  workflowCancel: ReturnType<typeof vi.fn>;
  setEntries: (next: readonly DialogEntry[]) => void;
  pressKey: (key: { name?: string; sequence?: string; ctrl?: boolean }) => void;
  pressKeyBroadcast: (key: {
    name?: string;
    sequence?: string;
    ctrl?: boolean;
  }) => void;
  call: (fn: () => void) => void;
  lastFrame: () => string | undefined;
  probe: { current: ProbeHandle | null };
}

// Ink renders stay mounted unless explicitly unmounted. An old tree's 1s
// activity interval then re-renders it into the next test's mocked keypress
// handlers, letting a stale dialog steal the key before the current one sees
// it (#16432 auto-open tests flaked exactly this way).
//
// 日本語
// Ink の描画は明示的にアンマウントしない限りマウントされたまま残る。すると古いツリーの 1 秒間隔の活動タイマーが
// 次のテストのモック化されたキーハンドラに向けて再描画を起こし、古いダイアログが現在のダイアログより先に
// キーを奪ってしまう（#16432 の自動オープンのテストはまさにこれで不安定になった）。
// 【補足】そのため setup() の冒頭で、前回までに描画したツリーを全部アンマウントしている。
const mountedRenders: Array<() => void> = [];

function setup(
  initial: readonly DialogEntry[],
  availableTerminalHeight = 30,
): Harness {
  for (const unmount of mountedRenders.splice(0)) unmount();
  const handlers: Array<(key: { name?: string; sequence?: string }) => void> =
    [];
  mockedUseKeypress.mockImplementation((cb, opts) => {
    if (opts?.isActive !== false) handlers.push(cb as never);
  });

  const cancel = vi.fn();
  const resume = vi.fn();
  const abandon = vi.fn();
  const monitorCancel = vi.fn();
  const dreamCancelTask = vi.fn();
  const backgroundResolvePendingApproval = vi.fn();
  const workflowResolvePendingApproval = vi.fn();
  const workflowPause = vi.fn();
  const workflowResume = vi.fn();
  const workflowCancel = vi.fn();
  // Stub registry that resolves `.get(agentId)` against the current entries
  // snapshot — the dialog now re-reads agent entries via `.get()` to pick up
  // live activity/stats mutations the snapshot misses.
  //
  // 日本語
  // `.get(agentId)` を現在のエントリのスナップショットから解決するスタブのレジストリ。ダイアログは、
  // スナップショットが取りこぼすライブの活動・統計の変化を拾うため、エージェントのエントリを `.get()` で読み直す。
  let currentEntries: readonly DialogEntry[] = initial;
  const config = {
    getBackgroundTaskRegistry: () => ({
      cancel,
      resolvePendingApproval: backgroundResolvePendingApproval,
      setActivityChangeCallback: vi.fn(),
      get: (id: string) => {
        const match = currentEntries.find(
          (e) => e.kind === 'agent' && e.agentId === id,
        );
        return match;
      },
      // The detail view lists an agent's children via `.getAll()`
      // (Sub-agents section of the nested-agent tree display).
      // 詳細ビューは `.getAll()` でエージェントの子を一覧する（ネストしたエージェントのツリー表示の Sub-agents 欄）。
      getAll: () => currentEntries.filter((e) => e.kind === 'agent'),
    }),
    getMaxSubagentDepth: () => 5,
    getMonitorRegistry: () => ({
      cancel: monitorCancel,
      // Resolve `.get(monitorId)` against the snapshot so the dialog's
      // `selectedEntry` re-resolution path works for monitor kind too.
      // `.get(monitorId)` をスナップショットから解決し、ダイアログの `selectedEntry` 再解決の経路がモニター種別でも動くようにする。
      get: (id: string) => {
        const match = currentEntries.find(
          (e) => e.kind === 'monitor' && e.monitorId === id,
        );
        return match;
      },
    }),
    getMemoryManager: () => ({
      cancelTask: dreamCancelTask,
    }),
    getWorkflowRunRegistry: () => ({
      resolvePendingApproval: workflowResolvePendingApproval,
      pause: workflowPause,
      resume: workflowResume,
      cancel: workflowCancel,
    }),
    getIdeMode: () => false,
    isTrustedFolder: () => true,
    resumeBackgroundAgent: resume,
    abandonBackgroundAgent: abandon,
  } as unknown as Config;

  const handle: { current: ProbeHandle | null } = { current: null };

  // Wrapper holds the entries in React state so updates propagate normally.
  // The hook mock is bound to this wrapper via the closure below.
  // ラッパーはエントリを React の state に持つので、更新は通常どおり伝播する。
  // フックのモックは下のクロージャを通じてこのラッパーに結び付けられる。
  // 【補足】描画のたびに mockImplementation を差し替え、ダイアログ内の useBackgroundTaskView() が
  // 最新の entries を返すようにしている。
  function Harness() {
    const [entries, setEntries] = useState(initial);
    mockedUseBackgroundTaskView.mockImplementation(() => ({ entries }));
    return (
      <ConfigContext.Provider value={config}>
        <BackgroundTaskViewProvider config={config}>
          <Probe entriesSetter={setEntries} />
          <BackgroundTasksDialog
            availableTerminalHeight={availableTerminalHeight}
            terminalWidth={80}
          />
        </BackgroundTaskViewProvider>
      </ConfigContext.Provider>
    );
  }

  function Probe({
    entriesSetter,
  }: {
    entriesSetter: (e: readonly DialogEntry[]) => void;
  }) {
    handle.current = {
      actions: useBackgroundTaskViewActions(),
      state: useBackgroundTaskViewState(),
      setEntries: entriesSetter,
    };
    return null;
  }

  const { lastFrame, unmount } = render(
    <SettingsContext.Provider
      value={{ merged: { general: {} } } as LoadedSettings}
    >
      <Harness />
    </SettingsContext.Provider>,
  );
  mountedRenders.push(unmount);

  return {
    cancel,
    resume,
    abandon,
    monitorCancel,
    dreamCancelTask,
    backgroundResolvePendingApproval,
    workflowResolvePendingApproval,
    workflowPause,
    workflowResume,
    workflowCancel,
    setEntries(next) {
      handlers.length = 0;
      currentEntries = next;
      act(() => handle.current!.setEntries(next));
    },
    pressKey(key) {
      // Real `useKeypress` unbinds the previous callback on rerender, so
      // only the most recently registered closure should run. Calling all
      // accumulated handlers misses state updates that happened between
      // renders (the older closures see stale state) — the symptom looks
      // like a re-render race in production code that doesn't exist.
      //
      // 日本語
      // 本物の `useKeypress` は再描画時に以前のコールバックの登録を解除するので、実行されるべきは最後に登録された
      // クロージャだけ。溜まったハンドラを全部呼ぶと、描画の間に起きた state 更新を取りこぼす（古いクロージャは
      // 古い state を見ている）。その症状は、本番コードに存在しない再描画の競合（race）のように見えてしまう。
      // 【補足】pressKeyBroadcast() はあえて全ハンドラに送る版で、複数のハンドラが反応しないことを確かめる用途。
      // setEntries() / call() は handlers を空にしてから state を更新し、古いクロージャが残らないようにしている。
      act(() => {
        const latest = handlers[handlers.length - 1];
        if (latest) latest(key);
      });
    },
    pressKeyBroadcast(key) {
      act(() => {
        for (const handler of [...handlers]) {
          handler(key);
        }
      });
    },
    call(fn) {
      handlers.length = 0;
      act(() => fn());
    },
    lastFrame,
    probe: handle,
  };
}

describe('BackgroundTasksDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    // ink-testing-library does not auto-register cleanup, so every setup()
    // leaks a render root. A leaked root that re-renders during a later test
    // calls that test's useKeypress mock and pushes its own closure onto its
    // handlers, so pressKey drives a foreign provider and the state under
    // assertion never settles at any budget (#16609). Unmount before the
    // mocks are restored, while the root can still render safely.
    //
    // 日本語
    // ink-testing-library は後片付け（cleanup）を自動登録しないので、setup() のたびに描画ルートが漏れる。
    // 漏れたルートが後のテスト中に再描画すると、そのテストの useKeypress モックを呼んで自分のクロージャを
    // handlers に積んでしまい、pressKey が別の Provider を操作して、検証対象の state がいつまでも
    // 落ち着かなくなる（#16609）。モックを元に戻す前、まだ安全に描画できるうちにアンマウントする。
    cleanup();
    vi.restoreAllMocks();
  });

  // 【補足】ここから数件は「詳細表示（detail）中のエントリが終了したら一覧（list）へ自動で戻る」振る舞いの確認。
  // 終了したタスクの詳細に留まると、停止などの操作キーが意味を失った画面に取り残されるため。
  // 手順は共通: openDialog → enterDetail で詳細を開き、setEntries で状態変化を流し込み、dialogMode を確認する。
  it('exits to list mode when the running entry being viewed flips to a terminal status', () => {
    const running = entry({ agentId: 'a', status: 'running' });
    const h = setup([running]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.setEntries([{ ...running, status: 'completed' }]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
  });

  // 【補足】選択中のワークフローが完了して一覧の後ろへ移動し、別のワークフローが同じインデックスに来た場合も
  // 一覧へ戻る。別の run の詳細を誤って表示し続けたり、一時停止/再開/キャンセルを誤爆したりしないことも確認する。
  it('exits detail when active workflows reorder after the selected run completes', () => {
    const first = workflowEntry({
      runId: 'wf_first',
      id: 'wf_first',
      status: 'running',
    });
    const second = workflowEntry({
      runId: 'wf_second',
      id: 'wf_second',
      status: 'running',
    });
    const h = setup([first, second]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.setEntries([
      second,
      { ...first, status: 'completed', endTime: Date.now() },
    ]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
    expect(h.workflowPause).not.toHaveBeenCalled();
    expect(h.workflowResume).not.toHaveBeenCalled();
    expect(h.workflowCancel).not.toHaveBeenCalled();
  });

  // 【補足】選択インデックスに別種（エージェント）のエントリが来た場合も一覧へ戻り、誤ってキャンセルしない。
  it('exits detail when a non-workflow entry replaces the selected index', () => {
    const workflow = workflowEntry({
      runId: 'wf_selected',
      id: 'wf_selected',
      status: 'running',
    });
    const agent = entry({ agentId: 'agent-next', id: 'agent-next' });
    const h = setup([workflow, agent]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    h.setEntries([
      agent,
      { ...workflow, status: 'completed', endTime: Date.now() },
    ]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('keeps detail selection on the viewed entry when the roster reorders', () => {
    // The provider follows the viewed entry by identity when the roster
    // reorders, so the dialog stays in detail mode at its new index.
    // Provider は一覧が並び替わっても表示中のエントリを同一性（identity）で追跡するので、ダイアログは新しいインデックスで詳細モードのままになる。
    const newerAgent = entry({ agentId: 'agent-new', startTime: 10 });
    const workflow = workflowEntry({
      runId: 'wf_viewed',
      id: 'wf_viewed',
      status: 'running',
      endTime: undefined,
    });
    const h = setup([newerAgent, workflow]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.moveSelectionDown());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    // The newer agent completes and drops below the still-active
    // workflow; the workflow stays alive but no longer sits at the
    // pinned index.
    // 新しい方のエージェントが完了し、まだアクティブなワークフローより下に下がる。ワークフローは
    // 生きたままだが、固定していたインデックスにはもういない。
    h.setEntries([
      workflow,
      { ...newerAgent, status: 'completed', endTime: Date.now() },
    ]);

    expect(h.probe.current!.state.dialogMode).toBe('detail');
    expect(h.probe.current!.state.selectedIndex).toBe(0);
  });

  it('exits to list mode after cancelling the running entry being viewed in detail', () => {
    const running = entry({ agentId: 'a', status: 'running' });
    const h = setup([running]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.pressKey({ sequence: 'x' });
    expect(h.cancel).toHaveBeenCalledWith('a');

    // Registry would push the cancelled status; simulate that update.
    // 本来はレジストリが cancelled 状態を通知してくるので、その更新を模擬する。
    h.setEntries([{ ...running, status: 'cancelled' }]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
  });

  it('exits to list mode when a paused workflow entry being viewed settles', () => {
    // Pins the `seen.status === 'paused'` branch of the active → terminal
    // detail-exit: opening detail on an already-paused run and stopping it
    // must return to the list exactly like the running case.
    // アクティブ → 終了による詳細終了の `seen.status === 'paused'` 分岐を固定する。既に一時停止中の実行で
    // 詳細を開いて停止した場合も、実行中の場合とまったく同じく一覧に戻らなければならない。
    const paused = workflowEntry({
      runId: 'wf_paused',
      id: 'wf_paused',
      status: 'paused',
      endTime: undefined,
    });
    const h = setup([paused]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.setEntries([{ ...paused, status: 'cancelled', endTime: Date.now() }]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
  });

  // 【補足】一時停止処理中（pausing）のワークフローが終了した場合も同様に一覧へ戻る。
  it('exits to list mode when a pausing workflow entry being viewed settles', () => {
    const pausing = workflowEntry({
      runId: 'wf_pausing',
      id: 'wf_pausing',
      status: 'pausing',
      endTime: undefined,
    });
    const h = setup([pausing]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.setEntries([{ ...pausing, status: 'cancelled', endTime: Date.now() }]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
  });

  it('exits to list mode when a running workflow entry being viewed fails', () => {
    // R11-12: pins the `selectedStatus === 'failed'` arm of
    // selectedIsTerminal — the cancelled/completed arms have their own
    // tests, but a run failing while watched must also fall back.
    // R11-12: selectedIsTerminal の `selectedStatus === 'failed'` 分岐を固定する。cancelled/completed の分岐には
    // 個別のテストがあるが、見ている最中に実行が失敗した場合も一覧へ戻らなければならない。
    const running = workflowEntry({
      runId: 'wf_running',
      id: 'wf_running',
      status: 'running',
      endTime: undefined,
    });
    const h = setup([running]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.setEntries([
      { ...running, status: 'failed', error: 'boom', endTime: Date.now() },
    ]);

    expect(h.probe.current!.state.dialogMode).toBe('list');
  });

  // 【補足】一時停止中のワークフロー詳細は 1 秒タイマーで再描画される（経過時間が進む）一方、終了済みの
  // エントリではタイマー（間隔 1000ms の setInterval）を一切起動しないことを確認する。偽タイマーは finally で必ず戻す。
  it('re-renders a paused workflow detail on the 1s tick and runs no tick for terminal entries', () => {
    vi.useFakeTimers();
    try {
      const paused = workflowEntry({
        runId: 'wf_paused',
        id: 'wf_paused',
        status: 'paused',
        startTime: Date.now() - 5_000,
        endTime: undefined,
      });
      const h = setup([paused]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      expect(h.probe.current!.state.dialogMode).toBe('detail');
      // Copy states the real guarantee: no new dispatches start, but script
      // code between agent calls keeps running (a paused run can still settle).
      // 表示文言は本当の保証内容を述べている: 新しいディスパッチ（エージェント起動）は始まらないが、エージェント呼び出しの
      // 間にあるスクリプトのコードは動き続ける（一時停止中の実行でも終了することがある）。
      expect(h.lastFrame()).toContain('no new agents will start');

      const before = h.lastFrame();
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      // The 1s interval re-renders the detail body, advancing the
      // wall-clock elapsed subtitle even though no status change fired.
      // 1 秒間隔のタイマーが詳細本文を再描画し、状態変化が起きていなくても壁時計の経過時間の副題を進める。
      expect(h.lastFrame()).not.toBe(before);

      // Terminal entries must not start the interval at all.
      // 終了済みのエントリでは、タイマー自体を開始してはならない。
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      const done = workflowEntry({
        runId: 'wf_done',
        id: 'wf_done',
        status: 'completed',
        startTime: 0,
        endTime: 5_000,
      });
      const h2 = setup([done]);
      h2.call(() => h2.probe.current!.actions.openDialog());
      h2.call(() => h2.probe.current!.actions.enterDetail());
      expect(h2.probe.current!.state.dialogMode).toBe('detail');
      expect(
        setIntervalSpy.mock.calls.filter((call) => call[1] === 1000),
      ).toHaveLength(0);
      setIntervalSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-renders a running workflow detail on the 1s tick', () => {
    // R11-24: workflow entries receive no activity callbacks, so the 1s
    // interval is the only re-render driver between registry emissions
    // — narrowing the tick gate to 'paused' would freeze the elapsed
    // display for the whole time the user watches a live run.
    //
    // 日本語
    // R11-24: ワークフローのエントリは活動のコールバックを受け取らないので、レジストリの通知の合間に再描画を起こすのは
    // 1 秒間隔のタイマーだけ。tick の条件を 'paused' に絞ってしまうと、ユーザーが実行中の run を見ている間ずっと
    // 経過時間の表示が止まってしまう。
    vi.useFakeTimers();
    try {
      const running = workflowEntry({
        runId: 'wf_running',
        id: 'wf_running',
        status: 'running',
        startTime: Date.now() - 5_000,
        endTime: undefined,
      });
      const h = setup([running]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      expect(h.probe.current!.state.dialogMode).toBe('detail');

      const before = h.lastFrame();
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(h.lastFrame()).not.toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes monitor cancel via monitorRegistry.cancel(monitorId)', () => {
    // Pin the monitor-cancel branch in `cancelSelected` — flipping it to
    // anything else (e.g. shell's `requestCancel`) would silently break,
    // since neither task_stop nor the dialog-test mocks fail loudly on
    // the wrong method name.
    //
    // 日本語
    // `cancelSelected` のモニター用キャンセル分岐を固定する。これが別のもの（例: シェル用の `requestCancel`）に
    // 変わると黙って壊れる。task_stop もダイアログのテストのモックも、メソッド名を間違えても大きな失敗にならないため。
    const mon = monitorEntry({ monitorId: 'mon-zzz', status: 'running' });
    const h = setup([mon]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    h.pressKey({ sequence: 'x' });
    expect(h.monitorCancel).toHaveBeenCalledWith('mon-zzz');
    // Agent registry's cancel must NOT be called for a monitor entry —
    // belt-and-braces guard against the kind switch falling through.
    // モニターのエントリでエージェントレジストリの cancel が呼ばれてはならない。種別の switch がフォールスルーしないことの念押しの確認。
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('keeps detail mode when an already-terminal entry is opened (no spurious fallback)', () => {
    const done = entry({ agentId: 'a', status: 'completed' });
    const h = setup([done]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    // The auto-fallback ref must only trigger on a running → terminal
    // transition. Re-rendering with a fresh terminal entry must not evict
    // the user from detail.
    // 自動で一覧へ戻す処理（auto-fallback）の ref は、実行中 → 終了 の遷移でのみ発動しなければならない。
    // 新しく作り直した終了済みエントリで再描画しても、ユーザーを詳細から追い出してはならない。
    h.setEntries([{ ...done }]);
    expect(h.probe.current!.state.dialogMode).toBe('detail');
  });

  it('keeps detail mode when the same entry re-renders with a non-terminal status change', () => {
    const running = entry({ agentId: 'a', status: 'running' });
    const h = setup([running]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());
    expect(h.probe.current!.state.dialogMode).toBe('detail');

    // Same entryId, status changed but still active — detail must be retained.
    // entryId は同じで、状態は変わったがまだアクティブ — 詳細表示を維持しなければならない。
    h.setEntries([{ ...running, status: 'paused' }]);
    expect(h.probe.current!.state.dialogMode).toBe('detail');
  });

  it('foreground cancel requires two `x` presses to confirm (one-press is a no-op)', () => {
    // Foreground entries block the parent's tool-call: cancelling one ends
    // the current turn with a partial result for that subagent. The dialog
    // gates the destructive action behind a confirm step so the user can't
    // wipe out their turn with a stray keypress.
    //
    // 日本語
    // フォアグラウンドのエントリは親のツール呼び出しをブロックしている。それをキャンセルすると、そのサブエージェントの
    // 途中結果で現在のターンが終わってしまう。ダイアログはこの破壊的な操作の前に確認ステップを挟み、
    // うっかりのキー入力でユーザーのターンが消えないようにしている。
    const fg = entry({
      agentId: 'fg-1',
      status: 'running',
      isBackgrounded: false,
    });
    const h = setup([fg]);

    h.call(() => h.probe.current!.actions.openDialog());

    h.pressKey({ sequence: 'x' });
    expect(h.cancel).not.toHaveBeenCalled();

    h.pressKey({ sequence: 'x' });
    expect(h.cancel).toHaveBeenCalledWith('fg-1');
  });

  it('background cancel still fires on the first `x` press (no confirm)', () => {
    // Backwards compatibility: the existing background-only cancel UX
    // stays one-shot. Adding a confirm there would regress every workflow
    // that relies on quickly cancelling a long-running async agent.
    //
    // 日本語
    // 後方互換性: 既存のバックグラウンド専用のキャンセル操作は 1 回押しのまま。ここに確認を追加すると、
    // 長時間動く非同期エージェントを素早くキャンセルすることに頼っているすべての使い方が後退してしまう。
    const bg = entry({
      agentId: 'bg-1',
      status: 'running',
      isBackgrounded: true,
    });
    const h = setup([bg]);

    h.call(() => h.probe.current!.actions.openDialog());

    h.pressKey({ sequence: 'x' });
    expect(h.cancel).toHaveBeenCalledWith('bg-1');
  });

  it('foreground child of a background parent cancels on the first `x` (chain-aware confirm)', () => {
    // The two-step confirm exists to protect the USER's turn. A nested
    // foreground child awaited by a background parent blocks that parent,
    // not the user — same chain verdict as the [blocking] row prefix —
    // so it cancels one-shot like any background entry.
    //
    // 日本語
    // 2 段階の確認はユーザーのターンを守るためにある。バックグラウンドの親に待たれているネストしたフォアグラウンドの子は、
    // ユーザーではなくその親をブロックしている（[blocking] の行接頭辞と同じチェーン判定）。そのため、
    // 他のバックグラウンドのエントリと同じく 1 回押しでキャンセルされる。
    const bgParent = entry({
      id: 'p',
      agentId: 'p',
      description: 'bg parent work',
      isBackgrounded: true,
    });
    const fgChild = entry({
      id: 'c',
      agentId: 'c',
      description: 'awaited child work',
      status: 'running',
      isBackgrounded: false,
      parentAgentId: 'p',
      depth: 1,
    });
    const h = setup([bgParent, fgChild]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.moveSelectionDown());

    h.pressKey({ sequence: 'x' });
    expect(h.cancel).toHaveBeenCalledWith('c');
  });

  it('ignores `x` on a terminal foreground entry (no arm, no cancel call)', () => {
    // A foreground entry briefly stays visible after settling but before
    // the tool-call's finally path unregisters it. The dialog's hint
    // footer drops "x stop" once status leaves 'running', but without
    // gating handleCancelKey itself, the first `x` would still arm a
    // confirm step on the (now-terminal) entry — surfacing a misleading
    // "x again to confirm stop" line that does nothing.
    //
    // 日本語
    // フォアグラウンドのエントリは、終了してからツール呼び出しの finally 処理で登録解除されるまでの短い間、表示され続ける。
    // ダイアログのヒント行は status が 'running' でなくなると「x stop」を消すが、handleCancelKey 自体を制限しないと、
    // 最初の `x` が（既に終了した）エントリに対して確認ステップを準備（arm）してしまい、何もしない
    // 「x again to confirm stop」という誤解を招く行が表示されてしまう。
    const completed = entry({
      agentId: 'fg-done',
      status: 'completed',
      isBackgrounded: false,
    });
    const h = setup([completed]);

    h.call(() => h.probe.current!.actions.openDialog());

    h.pressKey({ sequence: 'x' });
    expect(h.lastFrame()).not.toContain('x again to confirm stop');

    h.pressKey({ sequence: 'x' });
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('sanitizes ANSI/control sequences in an entry label (terminal-injection guard)', () => {
    // A /fork directive is user-controlled and flows verbatim into the entry
    // description; a raw escape sequence must not reach the terminal when the
    // dialog renders the row.
    // /fork 指示はユーザーが制御する値で、そのままエントリの説明文に流れ込む。ダイアログが行を描画するとき、
    // 生のエスケープシーケンスが端末に届いてはならない（端末インジェクション対策）。
    const ESC = '';
    const malicious = entry({
      agentId: 'fork-evil',
      subagentType: 'fork',
      description: `r${ESC}[2Jx`,
      prompt: `prompt ${ESC}[31mred`,
      recentActivities: [
        {
          at: 1,
          name: 'Shell',
          description: `activity ${ESC}[?25lhide`,
        },
      ],
    });
    const h = setup([malicious]);
    h.call(() => h.probe.current!.actions.openDialog());

    const frame = h.lastFrame() ?? '';
    // The raw clear-screen escape (ESC + "[2J") never reaches the frame...
    // 生の画面消去エスケープ（ESC ＋ "[2J"）は描画結果に決して現れない…
    expect(frame).not.toContain(`${ESC}[2J`);
    // ...it survives only as inert, escaped text.
    // …無害なエスケープ済みテキストとしてのみ残る。
    expect(frame).toContain('[2J');

    h.call(() => h.probe.current!.actions.enterDetail());
    const detailFrame = h.lastFrame() ?? '';
    expect(detailFrame).not.toContain(`${ESC}[2J`);
    expect(detailFrame).not.toContain(`${ESC}[31m`);
    expect(detailFrame).not.toContain(`${ESC}[?25l`);
    expect(detailFrame).toContain('[31m');
    expect(detailFrame).toContain('[?25l');
  });

  it('detail-mode left clears any armed foreground cancel before exiting', () => {
    // Detail-mode `x` arms the foreground confirm step on the focused
    // entry. If the user presses `left` to back out without confirming,
    // the armed state must NOT carry into list mode — otherwise the
    // hint bar still shows "x again to confirm stop" and the next `x`
    // unintentionally cancels the run.
    //
    // 日本語
    // 詳細モードの `x` は、表示中のエントリに対してフォアグラウンドの確認ステップを準備（arm）する。ユーザーが確認せずに
    // `left`（←）で戻った場合、その準備状態を一覧モードへ持ち越してはならない。持ち越すとヒント行に
    // 「x again to confirm stop」が出たままになり、次の `x` で意図せず実行をキャンセルしてしまう。
    const fg = entry({
      agentId: 'fg-1',
      status: 'running',
      isBackgrounded: false,
    });
    const h = setup([fg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    h.pressKey({ sequence: 'x' });
    h.pressKey({ name: 'left' });
    expect(h.probe.current!.state.dialogMode).toBe('list');

    // Back in list mode, the next `x` arms again rather than confirming
    // a stale armed state inherited from detail mode.
    // 一覧モードに戻った後の次の `x` は、詳細モードから引き継いだ古い準備状態を確定するのではなく、改めて準備をする。
    h.pressKey({ sequence: 'x' });
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('clears the armed cancel confirm when auto-fallback exits detail on settlement', () => {
    // A user-blocking agent armed for the two-step `x` confirm can
    // complete naturally while viewed in detail. The auto-fallback exit
    // to list mode must clear the armed state like every key-handler
    // exit does — otherwise the footer keeps showing "x again to confirm
    // stop" over the terminal row and the first Esc is swallowed by the
    // confirm-backout branch instead of closing the dialog.
    //
    // 日本語
    // 2 段階の `x` 確認が準備された、ユーザーをブロックしているエージェントが、詳細で見ている最中に自然に完了することがある。
    // 一覧モードへの自動復帰は、キー操作による他のすべての退出と同様に準備状態をクリアしなければならない。そうしないと、
    // 終了済みの行の上でフッターが「x again to confirm stop」を表示し続け、最初の Esc がダイアログを閉じる代わりに
    // 確認取り消し（confirm-backout）の分岐に吸い込まれてしまう。
    const fg = entry({
      agentId: 'fg-1',
      status: 'running',
      isBackgrounded: false,
    });
    const h = setup([fg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    h.pressKey({ sequence: 'x' }); // arm the confirm step （確認ステップを準備）
    expect(h.lastFrame()).toContain('x again to confirm stop');

    h.setEntries([{ ...fg, status: 'completed' }]);
    expect(h.probe.current!.state.dialogMode).toBe('list');

    expect(h.lastFrame()).not.toContain('x again to confirm stop');
    // Esc closes the dialog outright — a stale arm would swallow it.
    // Esc でダイアログがそのまま閉じる — 古い準備状態が残っていると Esc が吸い込まれる。
    h.pressKey({ name: 'escape' });
    expect(h.probe.current!.state.dialogMode).toBe('closed');
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('clears the armed cancel confirm when auto-fallback exits detail because the entry disappeared', () => {
    // R11-5: a session switch (/clear, /branch, resume) empties the
    // entries while the dialog is open — the !selectedEntryId exit
    // must clear the armed state like every other exit, or the first
    // Esc back in list mode is swallowed by the confirm-backout
    // branch.
    //
    // 日本語
    // R11-5: セッションの切り替え（/clear、/branch、resume）はダイアログが開いている間にエントリを空にする。
    // !selectedEntryId による退出も他の退出と同様に準備状態をクリアしなければならない。そうしないと、一覧モードに
    // 戻った最初の Esc が確認取り消しの分岐に吸い込まれてしまう。
    const fg = entry({
      agentId: 'fg-1',
      status: 'running',
      isBackgrounded: false,
    });
    const h = setup([fg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    h.pressKey({ sequence: 'x' }); // arm the confirm step （確認ステップを準備）
    expect(h.lastFrame()).toContain('x again to confirm stop');

    h.setEntries([]);
    expect(h.probe.current!.state.dialogMode).toBe('list');

    expect(h.lastFrame()).not.toContain('x again to confirm stop');
    // A single Esc closes the dialog — a stale arm would swallow it.
    // Esc 1 回でダイアログが閉じる — 古い準備状態が残っていると吸い込まれる。
    h.pressKey({ name: 'escape' });
    expect(h.probe.current!.state.dialogMode).toBe('closed');
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('clears the armed cancel confirm when auto-fallback exits detail on roster drift', () => {
    // R11-5: the drift exit (viewed entry gone, a different entry moved
    // into the pinned index) must clear the armed state too.
    // R11-5: ずれ（drift）による退出（表示中のエントリが消え、別のエントリが固定インデックスに来た）でも準備状態をクリアしなければならない。
    const fg = entry({
      agentId: 'fg-1',
      status: 'running',
      isBackgrounded: false,
    });
    const other = entry({ agentId: 'other', id: 'other', status: 'running' });
    const h = setup([fg, other]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    h.pressKey({ sequence: 'x' }); // arm the confirm step （確認ステップを準備）
    expect(h.lastFrame()).toContain('x again to confirm stop');

    // fg disappears; other moves into the pinned index 0.
    // fg が消え、other が固定インデックス 0 に移る。
    h.setEntries([other]);
    expect(h.probe.current!.state.dialogMode).toBe('list');

    expect(h.lastFrame()).not.toContain('x again to confirm stop');
    h.pressKey({ name: 'escape' });
    expect(h.probe.current!.state.dialogMode).toBe('closed');
    expect(h.cancel).not.toHaveBeenCalled();
  });

  // 【補足】詳細モードで ask_user_question（エージェントがユーザーに選択肢で質問するツール）の承認待ちが表示されて
  // いるときは、その質問 UI がキー入力をすべて受け持つ。x（停止）・←（戻る）・Space を全ハンドラへ送っても、
  // ダイアログ側のキャンセルや画面遷移が起きないことを確認する（質問への回答操作と衝突させないため）。
  // `NonNullable<AgentDialogEntry['pendingApprovals']>[number]` は「pendingApprovals 配列の要素型」を取り出す型演算。
  it('lets ask-user-question approvals own all keyboard input in detail mode', () => {
    const questionApproval: NonNullable<
      AgentDialogEntry['pendingApprovals']
    >[number] = {
      callId: 'ask-1',
      name: 'ask_user_question',
      description: 'choose',
      confirmationDetails: {
        type: 'ask_user_question',
        title: 'Need input',
        questions: [
          {
            question: 'Pick one',
            header: 'Choice',
            options: [
              {
                label: 'Alpha',
                description: 'Use alpha.',
              },
              {
                label: 'Beta',
                description: 'Use beta.',
              },
            ],
          },
        ],
      } as NonNullable<
        AgentDialogEntry['pendingApprovals']
      >[number]['confirmationDetails'],
      respond: vi.fn(),
      at: Date.now(),
    };
    const bg = entry({
      agentId: 'bg-question',
      pendingApprovals: [questionApproval],
    });
    const h = setup([bg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    expect(h.probe.current!.state.dialogMode).toBe('detail');
    expect(h.probe.current!.state.dialogOpen).toBe(true);

    h.pressKeyBroadcast({ sequence: 'x' });
    h.pressKeyBroadcast({ name: 'left' });
    h.pressKeyBroadcast({ name: 'space' });

    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.probe.current!.state.dialogMode).toBe('detail');
    expect(h.probe.current!.state.dialogOpen).toBe(true);
  });

  it('names the nested agent a bridged approval came from', () => {
    // Approvals bridged from a NESTED agent onto a backgrounded ancestor's
    // entry are stamped with the nested runtime id (subagentId); the detail
    // view must name it so the user can tell which descendant is blocked.
    // ネストした（NESTED）エージェントから、バックグラウンドの祖先のエントリへ橋渡し（bridge）された承認には、
    // ネストしたランタイムの ID（subagentId）が刻まれている。詳細ビューはその名前を表示し、どの子孫が
    // ブロックされているかユーザーに分かるようにしなければならない。
    const bridgedApproval: NonNullable<
      AgentDialogEntry['pendingApprovals']
    >[number] = {
      callId: 'nested-1',
      name: 'Shell',
      description: 'run nested-1',
      confirmationDetails: {
        type: 'exec',
        title: 'Allow execution',
        command: 'echo nested',
        rootCommand: 'echo',
      } as NonNullable<
        AgentDialogEntry['pendingApprovals']
      >[number]['confirmationDetails'],
      respond: vi.fn(),
      at: Date.now(),
      subagentId: 'review-agent-abc123',
    };
    const bg = entry({
      agentId: 'bg-bridged',
      pendingApprovals: [bridgedApproval],
    });
    const h = setup([bg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    expect(h.probe.current!.state.dialogMode).toBe('detail');
    expect(h.lastFrame()).toContain('from nested agent: review-agent-abc123');
  });

  it('omits the nested-agent line for an unstamped approval', () => {
    // The entry's OWN parked approvals carry no subagentId — the line must
    // not render for them.
    // エントリ「自身」の保留中の承認には subagentId がないので、その行を描画してはならない。
    const ownApproval: NonNullable<
      AgentDialogEntry['pendingApprovals']
    >[number] = {
      callId: 'own-1',
      name: 'Shell',
      description: 'run own-1',
      confirmationDetails: {
        type: 'exec',
        title: 'Allow execution',
        command: 'echo own',
        rootCommand: 'echo',
      } as NonNullable<
        AgentDialogEntry['pendingApprovals']
      >[number]['confirmationDetails'],
      respond: vi.fn(),
      at: Date.now(),
    };
    const bg = entry({
      agentId: 'bg-own',
      pendingApprovals: [ownApproval],
    });
    const h = setup([bg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    expect(h.probe.current!.state.dialogMode).toBe('detail');
    expect(h.lastFrame()).toContain('Background agent needs approval');
    expect(h.lastFrame()).not.toContain('from nested agent');
  });

  it('routes an agent approval response with the nested subagentId key part', () => {
    // Parked-approval identity is (subagentId, callId): approvals bridged
    // from nested runtimes can share a generated callId (`call_qwen_N`
    // restarts per conversation), so the resolve must carry the nested
    // runtime's id — otherwise one answer could resolve another runtime's
    // parked prompt.
    //
    // 日本語
    // 保留中の承認の識別子は (subagentId, callId) の組。ネストしたランタイムから橋渡しされた承認は、生成された callId を
    // 共有することがある（`call_qwen_N` は会話ごとに採番し直される）。そのため応答にはネストしたランタイムの ID を
    // 含めなければならない。そうしないと、ある回答が別のランタイムの保留中の確認を解決してしまう恐れがある。
    // 【補足】ここでは Esc（承認ダイアログでの「キャンセル」）を送り、resolvePendingApproval が
    // (agentId, callId, Cancel, payload なし, subagentId) の 5 引数で 1 回だけ呼ばれることを確認する。
    const bridgedApproval: NonNullable<
      AgentDialogEntry['pendingApprovals']
    >[number] = {
      callId: 'call_qwen_1',
      name: 'Shell',
      description: 'run call_qwen_1',
      confirmationDetails: {
        type: 'exec',
        title: 'Allow execution',
        command: 'echo nested',
        rootCommand: 'echo',
      } as NonNullable<
        AgentDialogEntry['pendingApprovals']
      >[number]['confirmationDetails'],
      respond: vi.fn(),
      at: Date.now(),
      subagentId: 'search-agent-aaa111',
    };
    const bg = entry({
      agentId: 'bg-route-nested',
      pendingApprovals: [bridgedApproval],
    });
    const h = setup([bg]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    h.pressKeyBroadcast({ name: 'escape' });

    expect(h.backgroundResolvePendingApproval).toHaveBeenCalledTimes(1);
    expect(h.backgroundResolvePendingApproval).toHaveBeenCalledWith(
      'bg-route-nested',
      'call_qwen_1',
      ToolConfirmationOutcome.Cancel,
      undefined,
      'search-agent-aaa111',
    );
  });

  it('Esc backs out of an armed foreground cancel without closing the dialog', () => {
    const fg = entry({
      agentId: 'fg-1',
      status: 'running',
      isBackgrounded: false,
    });
    const h = setup([fg]);

    h.call(() => h.probe.current!.actions.openDialog());

    h.pressKey({ sequence: 'x' });
    h.pressKey({ name: 'escape' });
    // Dialog still open — Esc on the armed cancel resets the confirm
    // state instead of nuking the dialog.
    // ダイアログはまだ開いている — 準備されたキャンセル中の Esc は、ダイアログを閉じるのではなく確認状態をリセットする。
    expect(h.probe.current!.state.dialogOpen).toBe(true);

    // After the Esc reset, the next `x` arms again rather than confirming.
    // Esc でリセットした後の次の `x` は、確定ではなく改めて準備をする。
    h.pressKey({ sequence: 'x' });
    expect(h.cancel).not.toHaveBeenCalled();
  });

  // 【補足】エントリ数が減ったとき、選択インデックスが範囲外にならないよう末尾に丸められる（clamp）ことを確認。
  it('clamps selectedIndex when entries shrink', () => {
    const a = entry({ agentId: 'a' });
    const b = entry({ agentId: 'b' });
    const c = entry({ agentId: 'c' });
    const h = setup([a, b, c]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.moveSelectionDown());
    h.call(() => h.probe.current!.actions.moveSelectionDown());
    expect(h.probe.current!.state.selectedIndex).toBe(2);

    h.setEntries([a]);
    expect(h.probe.current!.state.selectedIndex).toBe(0);

    h.setEntries([]);
    expect(h.probe.current!.state.selectedIndex).toBe(0);
  });

  // 【補足】Ctrl+N / Ctrl+P（readline / Emacs 風の「次」「前」）でも一覧の選択を移動できる。
  // '\u000E' と '\u0010' はそれぞれ Ctrl+N・Ctrl+P が端末から送る制御文字。
  it('moves list selection with Ctrl+N/P readline aliases', () => {
    const h = setup([
      entry({ agentId: 'a' }),
      entry({ agentId: 'b' }),
      entry({ agentId: 'c' }),
    ]);

    h.call(() => h.probe.current!.actions.openDialog());
    expect(h.probe.current!.state.selectedIndex).toBe(0);

    h.pressKey({ name: 'n', sequence: '\u000E', ctrl: true });
    expect(h.probe.current!.state.selectedIndex).toBe(1);

    h.pressKey({ name: 'p', sequence: '\u0010', ctrl: true });
    expect(h.probe.current!.state.selectedIndex).toBe(0);
  });

  // 【補足】ワークフローの一時停止/再開のキー割り当て:
  //   1. 修飾なしの p で実行中ワークフローを一時停止（WorkflowRunRegistry.pause）。
  //   2. 一時停止中なら p で再開（resume）。
  //   3. Ctrl+P は従来どおり「前へ移動」で、pause/resume は呼ばない（呼び出し回数が増えないことで確認）。
  // 'wf_test1234' は workflowEntry() の既定 runId。
  it('uses bare p to pause and resume workflows while Ctrl+P stays navigation', () => {
    const running = workflowEntry({ status: 'running' });
    const h = setup([running, entry({ agentId: 'a' })]);

    h.call(() => h.probe.current!.actions.openDialog());
    // Positive footer-hint coverage: the cooperative pause affordance is
    // the only discoverability path in the list view, so its rendering
    // must be asserted directly (not just via negation elsewhere).
    // フッターのヒントが「出ること」の確認: 協調的（cooperative）な一時停止の操作は一覧ビューで唯一の発見手段なので、
    // 他所での「出ないこと」の確認だけでなく、表示されることを直接検証しなければならない。
    expect(h.lastFrame()).toContain('p pause (cooperative)');
    h.pressKey({ sequence: 'p' });
    expect(h.workflowPause).toHaveBeenCalledWith('wf_test1234');
    expect(h.workflowResume).not.toHaveBeenCalled();

    h.setEntries([
      workflowEntry({ status: 'paused' }),
      entry({ agentId: 'a' }),
    ]);
    expect(h.lastFrame()).toContain('p resume (cooperative)');
    h.pressKey({ sequence: 'p' });
    expect(h.workflowResume).toHaveBeenCalledWith('wf_test1234');

    h.call(() => h.probe.current!.actions.moveSelectionDown());
    h.pressKey({ name: 'p', sequence: '\u0010', ctrl: true });
    expect(h.probe.current!.state.selectedIndex).toBe(0);
    expect(h.workflowPause).toHaveBeenCalledTimes(1);
    expect(h.workflowResume).toHaveBeenCalledTimes(1);
  });

  it('flashes the registry refusal when p is pressed on a pausing workflow', () => {
    const h = setup([workflowEntry({ status: 'pausing' })]);

    h.call(() => h.probe.current!.actions.openDialog());
    // 'pausing' is a status, not a keybinding, so it gets no footer hint;
    // the detail body's Pausing explainer carries the signal instead.
    // 'pausing' は状態でありキー操作ではないので、フッターのヒントは出さない。
    // 代わりに詳細本文の Pausing の説明がその情報を伝える。
    expect(h.lastFrame()).not.toContain('p pause');
    expect(h.lastFrame()).not.toContain('p resume');
    // The real registry refuses a pause request while still pausing.
    // 本物のレジストリは、一時停止処理中に来た一時停止要求を拒否する。
    h.workflowPause.mockReturnValue(false);
    h.pressKey({ sequence: 'p' });

    expect(h.workflowPause).toHaveBeenCalledWith('wf_test1234');
    expect(h.workflowResume).not.toHaveBeenCalled();
    // R12 (doudouOUC): pausing can last a full subagent dispatch, so a
    // silent keypress reads as a stuck UI. The request goes to the
    // registry and its refusal lights the existing flash. R10-4's
    // no-flash rule still covers genuinely not-applicable keypresses
    // (non-workflow rows, foreground runs) — those keep the null verdict.
    //
    // 日本語
    // R12（doudouOUC）: 一時停止処理はサブエージェントのディスパッチ 1 回分まるごと続くことがあるので、キーを押しても
    // 何も起きないと UI が固まったように見える。要求はレジストリへ送られ、その拒否で既存のフラッシュ表示が点く。
    // R10-4 の「フラッシュしない」規則は、本当に適用対象外のキー入力（ワークフロー以外の行、フォアグラウンドの run）
    // には引き続き適用される — それらは null の判定のまま。
    expect(h.lastFrame()).toContain('Pause/resume was rejected');
  });

  // 【補足】レジストリが pause を拒否（false を返す）したら、フッターに約 3 秒間の通知を出し、その後自動で消す。
  it('flashes a footer note when the registry rejects a pause/resume', () => {
    vi.useFakeTimers();
    try {
      const h = setup([workflowEntry({ status: 'running' })]);
      h.call(() => h.probe.current!.actions.openDialog());
      // Registry loses the race and refuses the transition.
      // レジストリが競合に負けて状態遷移を拒否する。
      h.workflowPause.mockReturnValue(false);

      h.pressKey({ sequence: 'p' });

      expect(h.workflowPause).toHaveBeenCalledWith('wf_test1234');
      // The verdict is surfaced instead of being swallowed (parity with
      // the explicit error /workflows p reports).
      // 判定結果は握りつぶさず表示する（/workflows p が報告する明示的なエラーと揃える）。
      expect(h.lastFrame()).toContain('Pause/resume was rejected');

      // The note clears itself after a few seconds.
      // 通知は数秒後に自動で消える。
      act(() => {
        vi.advanceTimersByTime(3100);
      });
      expect(h.lastFrame()).not.toContain('Pause/resume was rejected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the rejection flash once a retry is accepted', () => {
    // R10-2: the note tells the user to try again; once the retry
    // succeeds the stale failure text must not keep hiding the hints.
    // R10-2: 通知はユーザーに再試行を促す。再試行が成功したら、古い失敗メッセージが
    // ヒント表示を隠し続けてはならない。
    vi.useFakeTimers();
    try {
      const h = setup([workflowEntry({ status: 'running' })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.workflowPause.mockReturnValue(false);
      h.pressKey({ sequence: 'p' });
      expect(h.lastFrame()).toContain('Pause/resume was rejected');

      // The run settles to paused; the user follows the note's advice.
      // run が paused に落ち着き、ユーザーは通知の助言どおり再試行する。
      h.setEntries([workflowEntry({ status: 'paused' })]);
      h.workflowResume.mockReturnValue(true);
      h.pressKey({ sequence: 'p' });

      expect(h.workflowResume).toHaveBeenCalledWith('wf_test1234');
      expect(h.lastFrame()).not.toContain('Pause/resume was rejected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms the rejection window on a second rejection', () => {
    // R10-8: each rejection gets a full window — a same-value boolean
    // state would measure the window from the FIRST rejection only.
    // R10-8: 拒否のたびに表示期間を丸ごと与える。同じ値の boolean の state だと、
    // 表示期間が「最初の」拒否からしか計測されなくなってしまう。
    vi.useFakeTimers();
    try {
      const h = setup([workflowEntry({ status: 'running' })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.workflowPause.mockReturnValue(false);

      h.pressKey({ sequence: 'p' }); // first rejection at t=0 （1 回目の拒否、t=0）
      expect(h.lastFrame()).toContain('Pause/resume was rejected');

      act(() => {
        vi.advanceTimersByTime(2000);
      });
      h.pressKey({ sequence: 'p' }); // second rejection at t=2s （2 回目の拒否、t=2 秒）

      act(() => {
        vi.advanceTimersByTime(1100); // t=3.1s （3.1 秒時点）
      });
      // The first window (t=0 + 3s) has expired; the note must still be
      // visible because the second rejection re-armed it to t=5s.
      // 最初の表示期間（t=0 ＋ 3 秒）は切れたが、2 回目の拒否で t=5 秒まで延長されたので、
      // 通知はまだ表示されていなければならない。
      expect(h.lastFrame()).toContain('Pause/resume was rejected');

      act(() => {
        vi.advanceTimersByTime(2000); // t=5.1s （5.1 秒時点）
      });
      expect(h.lastFrame()).not.toContain('Pause/resume was rejected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the rejection flash only on the entry that produced it', () => {
    // R10-13: the flash must not bleed onto an unrelated entry's footer
    // once the selection moves.
    // R10-13: 選択が移動したら、フラッシュが無関係なエントリのフッターに漏れてはならない。
    const running = workflowEntry({ status: 'running' });
    const agentRow = entry({ agentId: 'a', id: 'a' });
    const h = setup([running, agentRow]);
    h.call(() => h.probe.current!.actions.openDialog());
    h.workflowPause.mockReturnValue(false);
    h.pressKey({ sequence: 'p' });
    expect(h.lastFrame()).toContain('Pause/resume was rejected');

    h.call(() => h.probe.current!.actions.moveSelectionDown());
    expect(h.lastFrame()).not.toContain('Pause/resume was rejected');
    // The unrelated entry's own hints are visible again.
    // 無関係なエントリ自身のヒントが再び見えている。
    expect(h.lastFrame()).toContain('x stop');
  });

  // 【補足】フォアグラウンドのワークフローは一時停止の対象外。ヒントも出さず、p を押しても何も呼ばない。
  it('does not offer or trigger pause for a foreground workflow', () => {
    const h = setup([
      workflowEntry({ status: 'running', isBackgrounded: false }),
    ]);

    h.call(() => h.probe.current!.actions.openDialog());
    expect(h.lastFrame()).not.toContain('p pause');
    h.pressKey({ sequence: 'p' });

    expect(h.workflowPause).not.toHaveBeenCalled();
    expect(h.workflowResume).not.toHaveBeenCalled();
    expect(h.lastFrame()).not.toContain('Pause/resume was rejected');
  });

  it('does not flash a rejection when p does not apply to the selection', () => {
    // R10-4: a non-workflow row — the toggle's null verdict must be
    // distinguishable from a registry refusal (false), which flashes.
    // R10-4: ワークフロー以外の行。切り替え処理の null の判定（適用対象外）は、
    // フラッシュするレジストリの拒否（false）と区別できなければならない。
    const h = setup([entry({ agentId: 'a', status: 'running' })]);
    h.call(() => h.probe.current!.actions.openDialog());
    h.pressKey({ sequence: 'p' });

    expect(h.workflowPause).not.toHaveBeenCalled();
    expect(h.workflowResume).not.toHaveBeenCalled();
    expect(h.lastFrame()).not.toContain('Pause/resume was rejected');
  });

  it.each([
    ['running', 'pause'],
    ['paused', 'resume'],
  ] as const)(
    'uses bare p to %s a workflow from detail mode',
    (status, action) => {
      const h = setup([workflowEntry({ status })]);

      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      // Positive footer-hint coverage for the detail branch too (the
      // body's own "cooperative" text must not be the only signal).
      // 詳細側でもフッターのヒントが出ることを確認する（本文の "cooperative" の文言だけが手掛かりであってはならない）。
      expect(h.lastFrame()).toContain(
        action === 'pause' ? 'p pause (cooperative)' : 'p resume (cooperative)',
      );
      h.pressKey({ sequence: 'p' });

      const expected = action === 'pause' ? h.workflowPause : h.workflowResume;
      expect(expected).toHaveBeenCalledWith('wf_test1234');
    },
  );

  // 【補足】ここから 4 件は一時停止中（paused）のサブエージェントの操作: r で再開（Config.resumeBackgroundAgent）、
  // x で破棄（abandonBackgroundAgent）。再開できない理由（resumeBlockedReason）がある場合は r を無効にし理由を表示する。
  it('resumes a paused task with the r key', () => {
    const paused = entry({ agentId: 'a', status: 'paused' });
    const h = setup([paused]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.pressKey({ sequence: 'r' });

    expect(h.resume).toHaveBeenCalledWith('a');
  });

  it('abandons a paused task with the x key', () => {
    const paused = entry({ agentId: 'a', status: 'paused' });
    const h = setup([paused]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.pressKey({ sequence: 'x' });

    expect(h.abandon).toHaveBeenCalledWith('a');
  });

  it('does not resume blocked paused tasks and surfaces the blocked reason', () => {
    const blocked = entry({
      agentId: 'a',
      status: 'paused',
      resumeBlockedReason: 'Legacy fork bootstrap transcript is missing.',
    });
    const h = setup([blocked]);

    h.call(() => h.probe.current!.actions.openDialog());
    expect(h.lastFrame()).not.toContain('r resume');
    expect(h.lastFrame()).toContain('x abandon');

    h.pressKey({ sequence: 'r' });
    expect(h.resume).not.toHaveBeenCalled();

    h.call(() => h.probe.current!.actions.enterDetail());
    const detailFrame = h.lastFrame();
    expect(detailFrame).toContain('Resume blocked');
    expect(detailFrame).toContain(
      'Legacy fork bootstrap transcript is missing.',
    );
    expect(detailFrame).not.toContain('r resume');
  });

  // 【補足】error が残っているだけ（再開がブロックされていない）なら、エラーを表示しつつ r で再開できる。
  it('still allows resume for paused tasks that only have a stale error', () => {
    const paused = entry({
      agentId: 'a',
      status: 'paused',
      error: 'Temporary resume setup failed.',
    });
    const h = setup([paused]);

    h.call(() => h.probe.current!.actions.openDialog());
    expect(h.lastFrame()).toContain('r resume');

    h.pressKey({ sequence: 'r' });
    expect(h.resume).toHaveBeenCalledWith('a');

    h.call(() => h.probe.current!.actions.enterDetail());
    const detailFrame = h.lastFrame();
    expect(detailFrame).toContain('Error');
    expect(detailFrame).toContain('Temporary resume setup failed.');
    expect(detailFrame).toContain('r resume');
  });

  // 【補足】モニター（コマンドの出力を監視してイベントとして通知する機能）の詳細本文の表示分岐テスト。
  // openMonitorDetail() はモニターのエントリ 1 件で詳細を開き、その時点の描画フレームを返すヘルパー。
  describe('MonitorDetailBody render branches', () => {
    function openMonitorDetail(monitorOverrides: Partial<DialogEntry> = {}) {
      const mon = monitorEntry({
        monitorId: 'mon-z',
        description: 'watch app logs',
        command: 'tail -f app.log',
        ...monitorOverrides,
      });
      const h = setup([mon]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      return h.lastFrame() ?? '';
    }

    it('renders title from description and shows Command block', () => {
      const f = openMonitorDetail();
      expect(f).toContain('Monitor');
      expect(f).toContain('watch app logs');
      expect(f).toContain('Command');
      expect(f).toContain('tail -f app.log');
    });

    it('renders pid when defined, omits when undefined', () => {
      expect(
        openMonitorDetail({ pid: 4242 } as Partial<DialogEntry>),
      ).toContain('pid 4242');
      expect(openMonitorDetail()).not.toContain('pid ');
    });

    it('uses singular "1 event" / plural "N events"', () => {
      const f1 = openMonitorDetail({ eventCount: 1 } as Partial<DialogEntry>);
      expect(f1).toContain('1 event');
      // Guard against false positive — substring "1 event" also matches "1 events".
      // 誤検知の防止 — 部分文字列 "1 event" は "1 events" にも一致してしまうため、否定側も確認する。
      expect(f1).not.toContain('1 events');

      const f5 = openMonitorDetail({ eventCount: 5 } as Partial<DialogEntry>);
      expect(f5).toContain('5 events');
    });

    it('renders droppedLines only when > 0', () => {
      expect(
        openMonitorDetail({ droppedLines: 0 } as Partial<DialogEntry>),
      ).not.toContain('dropped');
      expect(
        openMonitorDetail({ droppedLines: 3 } as Partial<DialogEntry>),
      ).toContain('3 dropped');
    });

    it('renders exitCode in subtitle when defined', () => {
      expect(
        openMonitorDetail({
          status: 'completed',
          exitCode: 0,
        } as Partial<DialogEntry>),
      ).toContain('exit 0');
      expect(
        openMonitorDetail({
          status: 'completed',
          exitCode: 1,
        } as Partial<DialogEntry>),
      ).toContain('exit 1');
    });

    it('renders Error block for failed status', () => {
      const f = openMonitorDetail({
        status: 'failed',
        error: 'spawn ENOENT',
      } as Partial<DialogEntry>);
      expect(f).toContain('Error');
      expect(f).toContain('spawn ENOENT');
      // The auto-stop label must not appear on a `failed` entry — the
      // two error-block branches share a render slot, so a regression
      // collapsing them would silently swap the user-facing wording.
      // 自動停止のラベルは `failed` のエントリに出てはならない。2 つのエラーブロックの分岐は同じ描画位置を共有しているので、
      // それらを 1 つにまとめてしまう退行が起きると、ユーザーに見える文言が黙って入れ替わってしまう。
      expect(f).not.toContain('Stopped because');
    });

    it('renders "Stopped because" block for completed with auto-stop reason', () => {
      const f = openMonitorDetail({
        status: 'completed',
        error: 'Max events reached',
      } as Partial<DialogEntry>);
      expect(f).toContain('Stopped because');
      expect(f).toContain('Max events reached');
    });

    it('omits the error block entirely when error is undefined', () => {
      const f = openMonitorDetail({ status: 'completed' });
      expect(f).not.toContain('Error');
      expect(f).not.toContain('Stopped because');
    });
  });

  describe('dream entries', () => {
    // Coverage for the dream task kind in the unified pill / dialog
    // plumbing — list rendering, detail body, hint visibility, and
    // cancellation routing. Mirrors the agent / shell / monitor
    // coverage profile so each kind has parity in this test file.
    //
    // 日本語
    // pill / ダイアログの共通の仕組みにおける dream タスク種別の網羅テスト — 一覧の描画、詳細本文、ヒントの表示、
    // キャンセルの経路。agent / shell / monitor と同じ網羅の形にそろえ、このテストファイル内で各種別を同等に扱う。
    // 【補足】dream = 過去のセッションを振り返ってメモリ（記憶）ファイルへ統合するバックグラウンド処理（MemoryManager が担当）。
    // 【補足】一覧モードで [dream] の行と「reviewing 7 sessions」（対象セッション数）が出ることを確認。
    it('renders the [dream] row with session count in list mode', () => {
      const h = setup([dreamEntry({ sessionCount: 7 })]);
      h.call(() => h.probe.current!.actions.openDialog());

      const f = h.lastFrame() ?? '';
      expect(f).toContain('[dream]');
      expect(f).toContain('memory consolidation');
      expect(f).toContain('reviewing 7 sessions');
    });

    // 【補足】詳細では対象セッション数・進捗文言・触れたトピック（メモリファイル）一覧を表示する。
    it('renders DreamDetailBody with sessions / progress / topics on detail view', () => {
      const h = setup([
        dreamEntry({
          status: 'completed',
          sessionCount: 5,
          progressText: 'Managed auto-memory dream completed.',
          touchedTopics: ['user', 'project', 'feedback'],
        }),
      ]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());

      const f = h.lastFrame() ?? '';
      expect(f).toContain('Dream');
      expect(f).toContain('Sessions reviewing');
      expect(f).toContain('5');
      expect(f).toContain('Progress');
      expect(f).toContain('Managed auto-memory dream completed.');
      expect(f).toContain('Topics touched (3)');
      expect(f).toContain('user');
      expect(f).toContain('project');
      expect(f).toContain('feedback');
    });

    it('shows the "x stop" hint for a running dream entry', () => {
      const h = setup([dreamEntry({ status: 'running' })]);
      h.call(() => h.probe.current!.actions.openDialog());
      const f = h.lastFrame() ?? '';
      expect(f).toContain('x stop');
    });

    it("routes 'x' on a running dream to MemoryManager.cancelTask(dreamId)", () => {
      // Pin the dream-cancel branch in `cancelSelected` — flipping it
      // to anything else (e.g. shell's `requestCancel`) would silently
      // break the only path the user has to stop a runaway dream
      // consolidation, since the hint already advertises the action.
      //
      // 日本語
      // `cancelSelected` の dream 用キャンセル分岐を固定する。これが別のもの（例: シェル用の `requestCancel`）に変わると、
      // 暴走した dream の統合処理をユーザーが止める唯一の手段が黙って壊れる。ヒントでは既にこの操作を案内しているので問題が大きい。
      const h = setup([dreamEntry({ dreamId: 'd-zzz', status: 'running' })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.pressKey({ sequence: 'x' });
      expect(h.dreamCancelTask).toHaveBeenCalledWith('d-zzz');
      // Belt-and-braces — the registry-side cancel paths must not fire
      // for a dream entry, otherwise the wrong AbortController gets
      // signalled.
      // 念押しの確認 — dream のエントリに対してレジストリ側のキャンセル経路が発火してはならない。
      // 発火すると、間違った AbortController に中断シグナルが送られてしまう。
      expect(h.cancel).not.toHaveBeenCalled();
      expect(h.monitorCancel).not.toHaveBeenCalled();
    });

    it('omits the topics block entirely while the dream is still running', () => {
      // Topics only get populated via metadata.touchedTopics on
      // completion; mid-run the body should hide the section instead of
      // rendering an empty header.
      // トピックは完了時に metadata.touchedTopics を通じてのみ設定される。実行中は、空の見出しを描くのではなく
      // その欄ごと隠すべき。
      const h = setup([dreamEntry({ status: 'running', touchedTopics: [] })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const f = h.lastFrame() ?? '';
      expect(f).not.toContain('Topics touched');
    });

    it('renders the Error block on failed status with a "+ Stopped because" verb', () => {
      // Dream failures need to surface — they are the user's only signal
      // that consolidation didn't happen as expected (success path
      // already produces a memory_saved toast in useLlmStream).
      // dream の失敗は表に出す必要がある — 統合が期待どおりに行われなかったことをユーザーが知る唯一の手掛かりだから
      // （成功時は useLlmStream が既に memory_saved のトースト通知を出している）。
      const h = setup([
        dreamEntry({
          status: 'failed',
          error: 'Dream agent failed: model timeout',
        }),
      ]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const f = h.lastFrame() ?? '';
      expect(f).toContain('Failed');
      expect(f).toContain('Error');
      expect(f).toContain('Dream agent failed: model timeout');
    });

    it('caps visible topics at 8 and renders a "+N more" tail for overflow', () => {
      // Real consolidations can touch many memory files; the body must
      // not push the hint footer off-screen. Cap mirrors MAX_TOPICS in
      // DreamDetailBody.
      // 実際の統合処理は多くのメモリファイルに触れることがある。本文がヒント行を画面外に押し出してはならない。
      // 上限は DreamDetailBody の MAX_TOPICS と同じ。
      const manyTopics = Array.from({ length: 12 }, (_, i) => `topic-${i + 1}`);
      const h = setup([
        dreamEntry({ status: 'completed', touchedTopics: manyTopics }),
      ]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const f = h.lastFrame() ?? '';
      // First 8 visible.
      // 最初の 8 件は表示される。
      expect(f).toContain('topic-1');
      expect(f).toContain('topic-8');
      // Past the cap — must NOT be inlined.
      // 上限を超えた分 — 並べて表示してはならない。
      expect(f).not.toContain('topic-9');
      expect(f).not.toContain('topic-12');
      // Tail summary.
      // 末尾の要約（残り件数）。
      expect(f).toContain('+4 more');
      // Header still reflects the full count, not the capped slice.
      // 見出しは上限で切った件数ではなく、全件数を示したまま。
      expect(f).toContain('Topics touched (12)');
    });
  });

  // ── R2 #15: WorkflowDetailBody budget chip rendering ────────────────
  // （R2 #15: WorkflowDetailBody のトークン予算表示チップの描画）
  // 【補足】workflowEntry はワークフロー（スクリプトで複数のサブエージェントを順に起動する仕組み）の一覧項目を作る
  // ファクトリ。この describe ブロックの関数スコープ内で宣言されており、function 宣言は巻き上げ（hoist）られるので、
  // 上のテストからも呼べる。既定は完了済み（completed）・バックグラウンド・runId 'wf_test1234'。

  function workflowEntry(overrides: Partial<WorkflowTask> = {}): DialogEntry {
    const base = {
      id: 'wf_test1234',
      kind: 'workflow' as const,
      runId: 'wf_test1234',
      description: 'demo',
      meta: null,
      status: 'completed' as const,
      startTime: 0,
      endTime: 5_000,
      outputFile: '',
      outputOffset: 0,
      notified: false,
      abortController: new AbortController(),
      currentPhase: null,
      phases: ['Plan'] as string[],
      agentsDispatched: 0,
      agentsCompleted: 0,
      recentLogs: [] as string[],
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: new Map<string | null, number>(),
      pendingApprovals: [] as WorkflowApproval[],
      script: '',
      isBackgrounded: true,
    };
    return { ...base, ...overrides } as unknown as DialogEntry;
  }

  // 【補足】ワークフロー詳細のトークン表示: 「使用量/上限 tokens」のチップと、フェーズ（phase）ごとの使用量。
  // openWorkflowDetail() は与えたエントリでダイアログを開いて詳細へ入り、Harness を返すヘルパー。
  describe('WorkflowDetailBody budget chip (R2 #15)', () => {
    function openWorkflowDetail(entries: readonly DialogEntry[]) {
      const h = setup(entries);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      return h;
    }

    it('renders the M/N token chip and capped per-phase totals', () => {
      const perPhase = new Map<string | null, number>([['Plan', 3_500]]);
      const wf = workflowEntry({
        tokensSpent: 3_500,
        tokenBudgetTotal: 10_000,
        perPhaseTokens: perPhase,
      });
      const h = openWorkflowDetail([wf]);
      const f = h.lastFrame() ?? '';
      // R1 #7: formatTokenCount renders 3500 as `3.5k`, 10000 as `10k`.
      // R1 #7: formatTokenCount は 3500 を `3.5k`、10000 を `10k` と表示する。
      expect(f).toContain('3.5k/10k tokens');
      expect(f).toContain('Plan');
      expect(f).toContain('3.5kt');
    });

    // 【補足】sizeWarning（エージェント数やトークン見込みが上限を超えた警告）付きの実行中ワークフローでは、
    // 詳細に「Large workflow:」の説明を出す。折り返しで空白が入るので /\s+/g を 1 つの空白に正規化して比較する。
    it('explains the large-workflow flag in the detail view', () => {
      const wf = workflowEntry({
        status: 'running',
        sizeWarning: {
          axis: 'agents' as const,
          scheduledAgents: 40,
          totalTokens: 0,
          projectedTokens: 2_800_000,
          agentCap: 15,
          tokenCap: 1_500_000,
          capFromGuideline: true,
          at: 0,
        },
      });
      const h = openWorkflowDetail([wf]);
      const f = (h.lastFrame() ?? '').replace(/\s+/g, ' ');
      expect(f).toContain('Large workflow:');
      expect(f).toContain('40 agents scheduled');
    });

    it('renders plain spent (no cap) when uncapped and zero per-phase chips suppressed', () => {
      const wf = workflowEntry({
        tokensSpent: 850,
        tokenBudgetTotal: null,
        perPhaseTokens: new Map<string | null, number>([['Plan', 0]]),
      });
      const h = openWorkflowDetail([wf]);
      const f = h.lastFrame() ?? '';
      expect(f).toContain('850 tokens');
      // Uncapped: no slash form on the budget chip.
      // 上限なし: 予算チップに「使用量/上限」のスラッシュ形式は出ない。
      expect(f).not.toMatch(/\d+\/\d+ tokens/);
      // Zero per-phase tally: no `· 0t` chip noise on the Plan row.
      // フェーズ別の集計が 0: Plan の行に `· 0t` という雑音のチップを出さない。
      expect(f).not.toMatch(/Plan.*0t/);
    });

    it('hides the token chip entirely when both spend and cap are zero/null', () => {
      const wf = workflowEntry({
        tokensSpent: 0,
        tokenBudgetTotal: null,
        perPhaseTokens: new Map<string | null, number>(),
      });
      const h = openWorkflowDetail([wf]);
      const f = h.lastFrame() ?? '';
      // Subtitle has elapsed + phase count, but no `tokens` chip.
      // 副題には経過時間とフェーズ数が出るが、`tokens` のチップは出ない。
      expect(f).not.toMatch(/tokens/);
    });

    it('R1 #6 + R2 #15: surfaces null-sentinel per-phase tokens as `(no phase)` row', () => {
      const perPhase = new Map<string | null, number>([
        [null, 420], // pre-phase spend （フェーズ開始前の消費分）
        ['Plan', 1_100],
      ]);
      const wf = workflowEntry({
        tokensSpent: 1_520,
        tokenBudgetTotal: 5_000,
        perPhaseTokens: perPhase,
      });
      const h = openWorkflowDetail([wf]);
      const f = h.lastFrame() ?? '';
      // formatTokenCount: 1520 → "1.5k", 5000 → "5.0k" (< 10000 keeps one decimal).
      // formatTokenCount: 1520 → "1.5k"、5000 → "5.0k"（10000 未満は小数 1 桁を残す）。
      expect(f).toContain('1.5k/5.0k tokens');
      expect(f).toContain('(no phase)');
      expect(f).toContain('420t');
    });
  });

  // 【補足】ワークフローが一時停止処理中/一時停止中になっても詳細は開いたまま（自動で一覧に戻らない）。
  // まだ終了していないので保存（s save）は出さず、協調的一時停止の説明文を表示する。
  it.each(['pausing', 'paused'] as const)(
    'keeps workflow detail open without save while %s',
    (status) => {
      const running = workflowEntry({
        status: 'running',
        script: 'await run();',
      });
      const h = setup([running]);

      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      h.setEntries([
        workflowEntry({ status, script: 'await run();', endTime: undefined }),
      ]);

      expect(h.probe.current!.state.dialogMode).toBe('detail');
      expect(h.lastFrame()).not.toContain('s save');
      expect(h.lastFrame()).toContain('cooperative');
      // R11-24: pin the status line itself — without the statusPresentation
      // branch the pausing run is visually indistinguishable from running.
      // R11-24: 状態の行そのものを固定する — statusPresentation の分岐がないと、
      // 一時停止処理中の run は見た目上実行中と区別できない。
      expect(h.lastFrame()).toContain(
        status === 'pausing' ? 'Pausing' : 'Paused',
      );
      if (status === 'pausing') {
        // Pin the pausing explainer itself: bare 'cooperative' is also
        // satisfied by the footer hint. A single-line fragment is used
        // because the full string wraps inside the bordered box.
        // 一時停止処理中の説明文そのものを固定する: 単なる 'cooperative' はフッターのヒントでも満たされてしまうため。
        // 文全体は枠付きの箱の中で折り返されるので、1 行に収まる断片で検証する。
        expect(h.lastFrame()).toContain('in-flight work may finish before');
        // R15 (yiliang114 P2): pin the approval-park budget warning too.
        // R15（yiliang114 P2）: 承認待ちの間も時間予算を消費する、という警告も固定する。
        expect(h.lastFrame()).toContain('counts against the active-time');
      } else {
        // R15 (yiliang114 P2): pin the session-teardown warning on the
        // paused explainer.
        // R15（yiliang114 P2）: 一時停止中の説明にある、セッションを切り替えるとキャンセルされるという警告を固定する。
        expect(h.lastFrame()).toContain('switching sessions cancel');
      }
    },
  );

  // 【補足】一時停止中でも、現在のフェーズ（Build）に ▸ 印が付くことを確認する。
  it.each(['pausing', 'paused'] as const)(
    'marks the current phase of a %s workflow in detail view',
    (status) => {
      const h = setup([
        workflowEntry({
          status,
          phases: ['Plan', 'Build'],
          currentPhase: 'Build',
          endTime: undefined,
        }),
      ]);

      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());

      const f = h.lastFrame() ?? '';
      expect(f).toContain('▸ Build');
      expect(f).not.toContain('▸ Plan');
    },
  );

  // 【補足】一時停止処理中/一時停止中のワークフローも x で停止（キャンセル）できる。
  // cancel の第 2 引数は Date.now()（キャンセル要求時刻。BackgroundTaskViewContext.tsx 参照）なので expect.any(Number) で受ける。
  it.each(['pausing', 'paused'] as const)(
    'allows an active %s workflow to be stopped',
    (status) => {
      const h = setup([workflowEntry({ status })]);

      h.call(() => h.probe.current!.actions.openDialog());
      // R11-24: pin the footer hint gate for pausing/paused workflows —
      // a simplification back to status === 'running' would hide the
      // only discoverability path while the key handler still works.
      // R11-24: pausing/paused のワークフローでフッターのヒントを出す条件を固定する — status === 'running' だけに
      // 単純化し直すと、キー操作自体は動くのに、唯一の発見手段（ヒント表示）が隠れてしまう。
      expect(h.lastFrame()).toContain('x stop');
      h.pressKey({ sequence: 'x' });

      expect(h.workflowCancel).toHaveBeenCalledWith(
        'wf_test1234',
        expect.any(Number),
      );
    },
  );

  // 【補足】承認待ちを抱えるワークフローの行には「⚠ needs approval」の印が付く。
  it('marks a workflow row when it needs approval', () => {
    const wf = workflowEntry({
      status: 'running',
      pendingApprovals: [
        {
          approvalId: 'wfap-1',
          subagentId: 'sub-1',
          callId: 'call-1',
          name: 'Shell',
          description: 'run',
          confirmationDetails: {
            type: 'exec',
          } as WorkflowApproval['confirmationDetails'],
          at: Date.now(),
        },
      ],
    });
    const h = setup([wf]);

    h.call(() => h.probe.current!.actions.openDialog());

    expect(h.lastFrame()).toContain('[workflow] wf_test1234 ⚠ needs approval');
  });

  // 【補足】ワークフローの承認への応答は approvalId で識別する（callId はサブエージェント間で重複し得るため）。
  // 詳細で Esc（キャンセル）を送ると resolvePendingApproval(runId, approvalId, Cancel, undefined) が 1 回だけ呼ばれる。
  it('routes a workflow approval response by approvalId from detail mode', () => {
    const wf = workflowEntry({
      status: 'running',
      pendingApprovals: [
        {
          approvalId: 'wfap-42',
          subagentId: 'sub-1',
          callId: 'shared-call-id',
          name: 'Shell',
          description: 'run',
          confirmationDetails: {
            type: 'exec',
            title: 'Confirm workflow command',
            command: 'echo workflow',
            rootCommand: 'echo',
          } as WorkflowApproval['confirmationDetails'],
          at: Date.now(),
        },
      ],
    });
    const h = setup([wf]);

    h.call(() => h.probe.current!.actions.openDialog());
    h.call(() => h.probe.current!.actions.enterDetail());

    expect(h.lastFrame()).toContain('[workflow] needs approval');
    expect(h.lastFrame()).toContain('echo workflow');

    h.pressKeyBroadcast({ name: 'escape' });

    expect(h.workflowResolvePendingApproval).toHaveBeenCalledTimes(1);
    expect(h.workflowResolvePendingApproval).toHaveBeenCalledWith(
      'wf_test1234',
      'wfap-42',
      ToolConfirmationOutcome.Cancel,
      undefined,
    );
  });

  describe('auto-opened dialog disarm (#16432 Critical 1)', () => {
    // The auto-open lands mid-keystroke and keypress dispatch is a
    // broadcast: a letter still aimed at the unmounted composer must not
    // cancel/pause the run, and a stray Enter must not arm the approval.
    // The first explicit navigation key acknowledges the auto-open.
    //
    // 日本語
    // 自動オープンはキー入力の途中で起こり得て、キー入力の配信はブロードキャスト（全員に送る）である。まだ
    // （アンマウント済みの）入力欄に向けて打っていた文字が run をキャンセル/一時停止してはならず、うっかりの Enter が
    // 承認を準備してもいけない。最初の明示的な移動キー（↑ など）が、自動オープンを「確認した」合図になる。
    // 【補足】自動オープン = 承認待ちが発生したとき Provider がダイアログを自動で開く機能（state.autoOpened が true）。
    // parkedApproval() は保留中のワークフロー承認を作り、autoSurfacedWorkflow() は承認待ちのワークフローで
    // 自動オープンが起きるまで待ってから Harness を返すヘルパー。
    function parkedApproval(approvalId: string): WorkflowApproval {
      return {
        approvalId,
        subagentId: 'sub-1',
        callId: `call-${approvalId}`,
        name: 'Shell',
        description: 'run',
        confirmationDetails: {
          type: 'exec',
        } as WorkflowApproval['confirmationDetails'],
        at: Date.now(),
      };
    }

    async function autoSurfacedWorkflow() {
      const wf = workflowEntry({
        status: 'running',
        pendingApprovals: [parkedApproval('wfap-1')],
      });
      const h = setup([wf]);
      // ink flushes mount effects on its own scheduler, outside act —
      // wait for the provider's auto-open instead of asserting on the
      // pre-effect frame.
      // ink はマウント時の effect を自前のスケジューラで（act の外で）確定させるので、
      // effect 前のフレームで検証せず、Provider の自動オープンを待つ。
      // 【補足】vi.waitFor は中のアサーションが通るまで繰り返し再試行する（タイムアウトまで）。
      await vi.waitFor(() => {
        expect(h.probe.current!.state.dialogMode).toBe('list');
      });
      // The provider auto-opens in list mode — no explicit openDialog.
      // Provider は一覧モードで自動的に開く — 明示的な openDialog は呼んでいない。
      expect(h.probe.current!.state.autoOpened).toBe(true);
      return h;
    }

    // 【補足】自動オープン直後の x は無視され、↑ で確認した後の x で初めてキャンセルが呼ばれる。
    it('ignores bare x until a navigation key, then cancels', async () => {
      const h = await autoSurfacedWorkflow();

      h.pressKey({ sequence: 'x' });
      expect(h.workflowCancel).not.toHaveBeenCalled();

      h.pressKey({ name: 'up' });
      // The acknowledge re-registers the keypress closure in a passive
      // effect; wait for it to flush so the next key sees autoOpened=false.
      // 確認（acknowledge）は passive effect（useEffect）の中でキー入力のクロージャを登録し直す。
      // 次のキーが autoOpened=false を見られるよう、その確定を待つ。
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      h.pressKey({ sequence: 'x' });
      expect(h.workflowCancel).toHaveBeenCalledWith(
        'wf_test1234',
        expect.any(Number),
      );
    });

    it('ignores bare p until a navigation key, then pauses', async () => {
      const h = await autoSurfacedWorkflow();

      h.pressKey({ sequence: 'p' });
      expect(h.workflowPause).not.toHaveBeenCalled();

      h.pressKey({ name: 'up' });
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      h.pressKey({ sequence: 'p' });
      expect(h.workflowPause).toHaveBeenCalledWith('wf_test1234');
    });

    it('ignores bare r until a navigation key, then resumes the selection', async () => {
      // R4-2: bare k/j still move the selection (the R2-1 rule above), so
      // prose typed at the unmounted composer can park the selection on a
      // paused run. `r` was outside the deny-list, so the next `r` of the
      // same sentence resumed a run the user deliberately paused.
      //
      // 日本語
      // R4-2: 修飾なしの k/j は今も選択を移動する（上の R2-1 の規則）ので、アンマウント済みの入力欄に打っていた文章で
      // 選択が一時停止中の run の上に止まることがある。`r` は拒否リストに入っていなかったので、同じ文中の次の `r` が、
      // ユーザーが意図的に一時停止した run を再開させてしまっていた。
      const paused = entry({ id: 'a', agentId: 'a', status: 'paused' });
      const wf = workflowEntry({
        status: 'running',
        pendingApprovals: [parkedApproval('wfap-1')],
      });
      const h = setup([paused, wf]);
      await vi.waitFor(() => {
        expect(h.probe.current!.state.dialogMode).toBe('list');
      });
      expect(h.probe.current!.state.autoOpened).toBe(true);

      h.pressKey({ name: 'k' });
      expect(h.probe.current!.state.selectedIndex).toBe(0);
      h.pressKey({ sequence: 'r' });
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.probe.current!.state.autoOpened).toBe(true);

      h.pressKey({ name: 'up' });
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      h.pressKey({ sequence: 'r' });
      expect(h.resume).toHaveBeenCalledWith('a');
    });

    // 【補足】自動オープン直後の Enter（詳細へ入る/承認の準備）も、確認されるまで無視される。
    it('ignores Enter until a navigation key, then enters detail', async () => {
      const h = await autoSurfacedWorkflow();

      h.pressKey({ name: 'return' });
      expect(h.probe.current!.state.dialogMode).toBe('list');

      h.pressKey({ name: 'up' });
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      h.pressKey({ name: 'return' });
      expect(h.probe.current!.state.dialogMode).toBe('detail');
    });

    it('keeps immediate x behavior for a user-initiated open', async () => {
      const h = await autoSurfacedWorkflow();
      // Close the auto-open, then reopen deliberately: the disarm tag
      // must not survive into a user-initiated open.
      // 自動オープンを閉じてから意図的に開き直す: 誤操作防止（disarm）の印は、
      // ユーザー自身が開いたダイアログに持ち越してはならない。
      h.call(() => h.probe.current!.actions.acknowledgeAutoOpen());
      h.call(() => h.probe.current!.actions.closeDialog());
      h.call(() => h.probe.current!.actions.openDialog());
      expect(h.probe.current!.state.autoOpened).toBe(false);

      h.pressKey({ sequence: 'x' });
      expect(h.workflowCancel).toHaveBeenCalledWith(
        'wf_test1234',
        expect.any(Number),
      );
    });

    it('does not treat a typed k or j as the acknowledgment', async () => {
      // The selection matchers also carry bare k/j, and prose typed at the
      // composer the dialog just unmounted satisfies them. Acknowledging on
      // those let the next `x`/`p` of the same sentence reach the run
      // (#16432 R2-1).
      //
      // 日本語
      // 選択移動のキー判定には修飾なしの k/j も含まれ、ダイアログが直前にアンマウントした入力欄に打っていた文章が
      // これに当てはまってしまう。それを確認（acknowledge）扱いにすると、同じ文中の次の `x`/`p` が run に届いてしまっていた
      // （#16432 R2-1）。
      const h = await autoSurfacedWorkflow();

      h.pressKey({ sequence: 'k' });
      h.pressKey({ sequence: 'j' });
      expect(h.probe.current!.state.autoOpened).toBe(true);

      h.pressKey({ sequence: 'x' });
      expect(h.workflowCancel).not.toHaveBeenCalled();

      h.pressKey({ name: 'up' });
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      h.pressKey({ sequence: 'x' });
      expect(h.workflowCancel).toHaveBeenCalledWith(
        'wf_test1234',
        expect.any(Number),
      );
    });

    it('swallows Escape until the auto-open is acknowledged', async () => {
      // A dismissal before the acknowledgment would burn the approval latch
      // with the prompt never seen — the badge-only hang this PR removes
      // (#16432 R3-1).
      //
      // 日本語
      // 確認前に閉じてしまうと、確認画面を一度も見ないまま承認のラッチ（一度だけの自動オープン）を使い切ってしまう —
      // この PR が取り除いた「バッジだけ出て止まる」状態になる（#16432 R3-1）。
      const h = await autoSurfacedWorkflow();

      h.pressKey({ name: 'escape' });
      expect(h.probe.current!.state.dialogMode).toBe('list');
      expect(h.probe.current!.state.autoOpened).toBe(true);

      h.pressKey({ name: 'down' });
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      h.pressKey({ name: 'escape' });
      expect(h.probe.current!.state.dialogMode).toBe('closed');
    });

    // 【補足】自動オープン中は「activate」の案内だけを出し、Enter view や x stop などの操作ヒントは確認後に表示する。
    it('advertises only the activation hint while auto-opened', async () => {
      const h = await autoSurfacedWorkflow();

      expect(h.lastFrame()).not.toContain('Enter view');
      expect(h.lastFrame()).not.toContain('x stop');
      expect(h.lastFrame()).toContain('activate');

      h.pressKey({ name: 'up' });
      await vi.waitFor(() => {
        expect(h.probe.current!.state.autoOpened).toBe(false);
      });
      expect(h.lastFrame()).toContain('Enter view');
    });
  });

  describe('nested sub-agent display', () => {
    // Entries are passed pre-grouped (parent before child) — in production
    // useBackgroundTaskView applies reorderChildrenUnderParents before the
    // snapshot reaches the dialog; this suite mocks the hook, so grouping
    // is the fixture's job and the dialog only owns indent/labels.
    //
    // 日本語
    // エントリは事前にグループ化した状態（親が子より前）で渡している — 本番では useBackgroundTaskView がスナップショットを
    // ダイアログに渡す前に reorderChildrenUnderParents を適用する。このテスト群はそのフックをモック化しているので、
    // グループ化はテストデータ側の責任で、ダイアログが受け持つのはインデントとラベルだけ。
    it('indents a nested child row with ↳ in the list', () => {
      const parent = entry({
        id: 'p',
        agentId: 'p',
        description: 'parent work',
      });
      const child = entry({
        id: 'c',
        agentId: 'c',
        description: 'child work',
        parentAgentId: 'p',
        depth: 1,
      });
      const h = setup([parent, child]);
      h.call(() => h.probe.current!.actions.openDialog());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('↳');
      expect(frame.indexOf('parent work')).toBeLessThan(
        frame.indexOf('child work'),
      );
    });

    it('tags [blocking] only when the whole chain is foreground', () => {
      const bgParent = entry({
        id: 'p',
        agentId: 'p',
        description: 'bg parent work',
        isBackgrounded: true,
      });
      const fgChild = entry({
        id: 'c',
        agentId: 'c',
        description: 'awaited child work',
        isBackgrounded: false,
        parentAgentId: 'p',
        depth: 1,
      });
      const fgTop = entry({
        id: 't',
        agentId: 't',
        description: 'top-level fg work',
        isBackgrounded: false,
      });
      const h = setup([bgParent, fgChild, fgTop]);
      h.call(() => h.probe.current!.actions.openDialog());
      const lines = (h.lastFrame() ?? '').split('\n');
      const childLine = lines.find((l) => l.includes('awaited child')) ?? '';
      const topLine = lines.find((l) => l.includes('top-level fg')) ?? '';
      // The child blocks its background parent, not the user's turn.
      // 子がブロックしているのはバックグラウンドの親であり、ユーザーのターンではない。
      expect(childLine).not.toContain('[blocking]');
      // Regression guard: a plain foreground top-level agent keeps the tag.
      // 退行防止: 普通のフォアグラウンドのトップレベルエージェントにはタグが付いたまま。
      expect(topLine).toContain('[blocking]');
    });

    // 【補足】ネストした子の詳細には「level 2 of 5」（深さ/上限。上限は getMaxSubagentDepth() = 5）と、
    // 親へのパンくず（main › researcher — parent work）を表示する。
    it('shows the level badge and Parent breadcrumb in a nested child detail', () => {
      const parent = entry({
        id: 'p',
        agentId: 'p',
        description: 'parent work',
        subagentType: 'researcher',
      });
      const child = entry({
        id: 'c',
        agentId: 'c',
        description: 'child work',
        parentAgentId: 'p',
        depth: 1,
      });
      const h = setup([parent, child]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.moveSelectionDown());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('level 2 of 5');
      expect(frame).toContain('Parent');
      expect(frame).toContain('main › researcher — parent work');
    });

    // 【補足】親の詳細には Sub-agents 欄で子の一覧を出す（レジストリの getAll() から取得）。
    it('lists live children in the parent detail Sub-agents section', () => {
      const parent = entry({
        id: 'p',
        agentId: 'p',
        description: 'parent work',
      });
      const child = entry({
        id: 'c',
        agentId: 'c',
        description: 'child work',
        parentAgentId: 'p',
        depth: 1,
        subagentType: 'explore',
      });
      const h = setup([parent, child]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('Sub-agents');
      expect(frame).toContain('○\uFE0E explore — child work');
      // The parent itself is top-level: no Parent section, no badge.
      // 親自身はトップレベル: Parent 欄も階層バッジも出ない。
      expect(frame).not.toContain('level 1 of');
    });

    it('sorts the Sub-agents roster active-first so the cap cannot hide running children', () => {
      // getAll() is insertion-ordered (oldest spawn first). With more than
      // five children, the raw order would fill the capped roster with the
      // oldest completed children and hide the newest still-running one —
      // the row the user most wants to see. Same two-bucket ordering as
      // the main list (compareActiveThenTerminal).
      //
      // 日本語
      // getAll() は挿入順（最も古く起動したものが先頭）。子が 5 つを超えると、そのままの順序では上限付きの一覧が
      // 最も古い完了済みの子で埋まり、まだ実行中の最新の子 — ユーザーが最も見たい行 — が隠れてしまう。
      // メインの一覧と同じ 2 グループ（実行中 → 終了済み）の並び順（compareActiveThenTerminal）を使う。
      const parent = entry({
        id: 'p',
        agentId: 'p',
        description: 'parent work',
      });
      const doneChildren = [1, 2, 3, 4, 5].map((n) =>
        entry({
          id: `done-${n}`,
          agentId: `done-${n}`,
          description: `done-${n} work`,
          status: 'completed',
          startTime: n,
          endTime: 100 + n,
          parentAgentId: 'p',
          depth: 1,
        }),
      );
      const runningChild = entry({
        id: 'live-6',
        agentId: 'live-6',
        description: 'live-6 work',
        status: 'running',
        startTime: 6,
        parentAgentId: 'p',
        depth: 1,
      });
      const h = setup([parent, ...doneChildren, runningChild]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('Sub-agents');
      // The running child is visible despite being the 6th by insertion…
      // 実行中の子は挿入順では 6 番目だが表示される…
      expect(frame).toContain('live-6 work');
      // …and the oldest-finished child is the one that fell past the cap.
      // …そして上限からあふれたのは最も古く終了した子。
      expect(frame).not.toContain('done-1 work');
      expect(frame).toContain('1 more');
    });

    // 【補足】親が一覧から消えていても、起動時に記録した親の名前（parentName）で「no longer running」と表示する。
    it('falls back to the launch-time parent name when the parent is gone', () => {
      const orphan = entry({
        id: 'c',
        agentId: 'c',
        description: 'child work',
        parentAgentId: 'gone',
        parentName: 'researcher',
        depth: 1,
      });
      const h = setup([orphan]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('researcher');
      expect(frame).toContain('no longer running');
    });
  });

  // 【補足】Issue #6569: サブエージェントが何をしているかを詳細ビューで追えるようにする改善のテスト群。
  // 最新の活動は折り返して全文表示、古い活動は 1 行に切り詰め、活動は最大 10 行、Transcript 欄に
  // JSONL 形式の実行記録ファイルのパスを出す、低い端末では古い行から削って最新行を残す、などを確認する。
  // setup() の第 2 引数は availableTerminalHeight（利用可能な端末の高さ）で、20 にすると低い端末を再現できる。
  describe('subagent observability (issue #6569)', () => {
    it('renders the newest activity in full across wrapped lines instead of truncating', () => {
      // A command far wider than the 80-col harness terminal. The tail
      // marker can only appear in the frame if the live row wraps instead
      // of truncating to one line.
      // 80 桁のテスト用端末よりはるかに長いコマンド。末尾の目印が描画結果に現れるのは、
      // 実行中（最新）の行が 1 行に切り詰められず折り返された場合だけ。
      // 【補足】改行＋インデントを空白 1 つに置換してから比較し、折り返し位置に依存しないようにしている。
      const longCommand = `git log --format='%H %s' --since='2 weeks ago' -- packages/core/src/agents packages/cli/src/ui/components/background-view END_OF_COMMAND`;
      const running = entry({
        recentActivities: [
          { name: 'read_file', description: 'old-read.ts', at: 1 },
          { name: 'run_shell_command', description: longCommand, at: 2 },
        ],
      });
      const h = setup([running]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = (h.lastFrame() ?? '').replace(/\n\s*/g, ' ');
      expect(frame).toContain('END_OF_COMMAND');
    });

    it('still truncates non-live activity rows to one line', () => {
      const longOldCommand = `find . -name '*.ts' -not -path './node_modules/*' -exec grep -l 'subagent' {} + OLD_COMMAND_TAIL`;
      const running = entry({
        recentActivities: [
          { name: 'run_shell_command', description: longOldCommand, at: 1 },
          { name: 'read_file', description: 'src/index.ts', at: 2 },
        ],
      });
      const h = setup([running]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = (h.lastFrame() ?? '').replace(/\n\s*/g, ' ');
      expect(frame).not.toContain('OLD_COMMAND_TAIL');
      expect(frame).toContain('src/index.ts');
    });

    it('shows the Transcript section with the JSONL trace path', () => {
      const running = entry({ outputFile: '/tmp/subagents/agent-abc.jsonl' });
      const h = setup([running]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('Transcript');
      expect(frame).toContain('/tmp/subagents/agent-abc.jsonl');
    });

    it('renders up to 10 progress rows in the detail view', () => {
      const activities = Array.from({ length: 12 }, (_, i) => ({
        name: 'read_file',
        description: `file-${i}.ts`,
        at: i,
      }));
      const h = setup([entry({ recentActivities: activities })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).not.toContain('file-1.ts');
      expect(frame).toContain('file-2.ts');
      expect(frame).toContain('file-11.ts');
    });

    it('shows all rows when the buffer holds exactly 10 activities', () => {
      const activities = Array.from({ length: 10 }, (_, i) => ({
        name: 'read_file',
        description: `file-${i}.ts`,
        at: i,
      }));
      const h = setup([entry({ recentActivities: activities })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).toContain('file-0.ts');
      expect(frame).toContain('file-9.ts');
    });

    it('drops only the oldest row at 11 activities', () => {
      const activities = Array.from({ length: 11 }, (_, i) => ({
        name: 'read_file',
        description: `file-${i}.ts`,
        at: i,
      }));
      const h = setup([entry({ recentActivities: activities })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).not.toContain('file-0.ts');
      expect(frame).toContain('file-1.ts');
      expect(frame).toContain('file-10.ts');
    });

    it('omits the Progress section entirely when there are no activities', () => {
      const h = setup([entry({ recentActivities: [] })]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = h.lastFrame() ?? '';
      expect(frame).not.toContain('Progress');
    });

    it('keeps the live command visible in a short terminal by dropping older rows', () => {
      // Regression: `MaxSizedBox` clips from the bottom, so a full 10-row
      // history used to push the live command (and Transcript) off a short
      // terminal — the opposite of what this view is for. The oldest rows
      // must yield to the live row instead.
      //
      // 日本語
      // 退行テスト: `MaxSizedBox` は下側から切り取るので、以前は 10 行分の履歴が実行中のコマンド（と Transcript）を
      // 低い端末の画面外へ押し出していた — このビューの目的とは正反対。代わりに古い行が実行中の行に場所を譲らなければならない。
      const activities = [
        ...Array.from({ length: 9 }, (_, i) => ({
          name: 'read_file',
          description: `history-${i}.ts`,
          at: i,
        })),
        {
          name: 'run_shell_command',
          description: 'git log --oneline LIVE_COMMAND_MARKER',
          at: 9,
        },
      ];
      const h = setup([entry({ recentActivities: activities })], 20);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = (h.lastFrame() ?? '').replace(/\n\s*/g, ' ');
      // The live row survives...
      // 実行中の行は残る…
      expect(frame).toContain('LIVE_COMMAND_MARKER');
      // ...at the cost of the oldest history row.
      // …その代わりに最も古い履歴の行が消える。
      expect(frame).not.toContain('history-0.ts');
    });

    it('keeps the live row visible with a full 10-row history and no transcript (short terminal)', () => {
      // The [Critical] reviewer scenario: maxHeight=14 (availableTerminalHeight
      // 20 - 6 chrome), 10 activities, no outputFile/parent/children. The
      // Progress spacer+header are budgeted, so the live row must still render.
      //
      // 日本語
      // レビューで [Critical] と指摘されたシナリオ: maxHeight=14（availableTerminalHeight 20 − 枠などの 6）、活動 10 件、
      // outputFile/親/子なし。Progress 欄の余白と見出しも高さの予算に含めて計算しているので、実行中の行は必ず描画されるはず。
      const activities = [
        ...Array.from({ length: 9 }, (_, i) => ({
          name: 'read_file',
          description: `hist-${i}.ts`,
          at: i,
        })),
        {
          name: 'run_shell_command',
          description: 'git log ONLY_LIVE_ROW_MARKER',
          at: 9,
        },
      ];
      const h = setup(
        [entry({ outputFile: '', recentActivities: activities })],
        20,
      );
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = (h.lastFrame() ?? '').replace(/\n\s*/g, ' ');
      expect(frame).toContain('ONLY_LIVE_ROW_MARKER');
    });

    it('renders the full transcript path (wraps instead of truncating)', () => {
      const longPath =
        '/home/runner/.qwen/projects/some-workspace-slug/subagents/2f9c1a7b-1234-4a5b-8c9d-abcdef012345/agent-general-purpose-call-9.jsonl';
      const running = entry({ outputFile: longPath });
      const h = setup([running]);
      h.call(() => h.probe.current!.actions.openDialog());
      h.call(() => h.probe.current!.actions.enterDetail());
      const frame = (h.lastFrame() ?? '').replace(/\n\s*/g, '');
      // The whole path is present (the tail is not clipped off).
      // パス全体が表示されている（末尾が切り取られていない）。
      expect(frame).toContain('agent-general-purpose-call-9.jsonl');
    });
  });
});
