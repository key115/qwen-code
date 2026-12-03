// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useSessionScheduledTasks.ts のテスト。このフックは、現在の会話（セッション）に
// 結び付いた「スケジュールタスク」を 2 種類まとめて一覧化し、操作（一時停止/再開・削除・取り消し・手動実行）を提供する
// （呼び出し元は client/App.tsx）。
// - durable（永続）タスク: ワークスペースに保存され daemon が cron で発火するタスク。listScheduledTasks で取得する。
// - session（セッション内）タスク: そのセッションのメモリ上だけにある cron / wakeup（ループ）タスク。
//   自前では取得せず、useBackgroundTasks から syncSessionTasks() で共有スナップショットを受け取る。
// テストの主眼は、セッション切替・SDK 所有者（owner）の交代・古い読み取り応答・削除/取り消しの確定といった
// 非同期の競合状態で、一覧や操作が「古い情報で上書き/復活しない」「二重実行しない」「必要なエラーは隠さない」こと。
// 手動実行の詳細な手順（事前の再読み取り → プロンプト投入 → 実行記録）は utils/scheduledTaskManualRun.ts にある。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionScheduledTaskStatus } from '@qwen-code/sdk/daemon';
import type { DaemonScheduledTask } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import {
  useSessionScheduledTasks,
  type SessionDurableScheduledTask,
  type SessionScheduledTasksResult,
  type SessionScopedScheduledTask,
} from './useSessionScheduledTasks';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】モックの共有状態（vi.hoisted() で vi.mock より先に初期化）。
// - ownerVersion: SDK のセッション所有者の世代。増やすと「同じセッションでも SDK クライアントが作り直された」状態になる。
// - runtimeClient: useWorkspace().client の値。新しいオブジェクトに差し替えると「接続先ランタイムが変わった」ことを表す。
// - availability: daemon が利用可能か。
// - sessionActions: セッション単位の API（cancelTask はセッション内タスクの取り消し）。
// - workspaceActions: ワークスペース単位の永続タスク API（一覧・更新・手動実行の記録・所有者確認・削除）。

const sdkMock = vi.hoisted(() => ({
  ownerVersion: 0,
  runtimeClient: {},
  availability: 'available',
  ownerGuard: { capture: vi.fn() },
  sessionActions: {
    getTasks: vi.fn(),
    cancelTask: vi.fn(),
  },
  workspaceActions: {
    listScheduledTasks: vi.fn(),
    updateScheduledTask: vi.fn(),
    runScheduledTask: vi.fn(),
    assertScheduledTaskOwnerSelection: vi.fn().mockResolvedValue(undefined),
    deleteScheduledTask: vi.fn(),
  },
}));

// 【補足】onRunPrompt: 手動実行時に、紐づくセッションへプロンプトを実際に投入（admission）するコールバック。
// onError: 操作失敗をユーザーへ知らせるコールバック。どちらも呼ばれ方を検証するためのモック。
const onRunPrompt = vi.fn();
const onError = vi.fn();

// 【補足】daemon の可用性コンテキストを差し替える。controller は undefined にして可用性チェックを省く。
vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailability: () => sdkMock.availability,
  useDaemonAvailabilityController: () => undefined,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdkMock.sessionActions,
  useWorkspace: () => ({ client: sdkMock.runtimeClient }),
  useWorkspaceActions: () => sdkMock.workspaceActions,
  useDaemonSessionOwnerGuard: () => sdkMock.ownerGuard,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let latest: SessionScheduledTasksResult | null = null;

// 【補足】Harness に渡すテスト用の props。省略時は connected=true、durableEnabled=true、activityKey=''
// （スケジュール利用の痕跡なし）、refreshTrigger=0 になる。
interface HarnessProps {
  sessionId?: string;
  workspaceId?: string;
  workspaceCwd?: string;
  connected?: boolean;
  durableEnabled?: boolean;
  activityKey?: string;
  durableSeeded?: boolean;
  refreshTrigger?: number;
  shouldRefuseManualRun?: (task: DaemonScheduledTask) => boolean;
  onOverloadRefused?: () => void;
}

function Harness(props: HarnessProps) {
  latest = useSessionScheduledTasks({
    sessionId: props.sessionId,
    workspaceId: props.workspaceId,
    workspaceCwd: props.workspaceCwd,
    connected: props.connected ?? true,
    durableEnabled: props.durableEnabled ?? true,
    activityKey: props.activityKey ?? '',
    durableSeeded: props.durableSeeded,
    onRunPrompt,
    shouldRefuseManualRun: props.shouldRefuseManualRun,
    onOverloadRefused: props.onOverloadRefused,
    onError,
    refreshTrigger: props.refreshTrigger ?? 0,
  });
  return null;
}

// 【補足】初回だけ React ルートを作り、以後は同じルートへ再描画する（フック内の ref 状態を引き継ぐため）。
// 英語の I18nProvider で包むので、エラーメッセージは英語の文言で検証できる。
function renderHarness(props: HarnessProps) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <Harness {...props} />
      </I18nProvider>,
    );
  });
}

// 【補足】永続タスクのテストデータ。既定は session-1 に紐づく、毎日 9 時（'0 9 * * *'）の有効な繰り返しタスク。
// sessionMode: 'persistent' は「紐づいたセッションへプロンプトを投入する」方式（'per_run' は実行ごとに新しい子セッション）。
function durableTask(
  overrides: Partial<DaemonScheduledTask> = {},
): DaemonScheduledTask {
  return {
    id: 'durable-1',
    name: 'Daily standup',
    cron: '0 9 * * *',
    prompt: 'Summarize recent commits',
    recurring: true,
    enabled: true,
    createdAt: 1_000,
    lastFiredAt: null,
    nextRunAt: 50_000,
    sessionId: 'session-1',
    sessionMode: 'persistent',
    ...overrides,
  } as DaemonScheduledTask;
}

// 【補足】セッション内タスク（cron/wakeup）のテストデータ。既定は 5 分おきの cron タスク。
function sessionCronTask(
  overrides: Partial<DaemonSessionScheduledTaskStatus> = {},
): DaemonSessionScheduledTaskStatus {
  return {
    id: 'cron-1',
    source: 'cron',
    cronExpr: '*/5 * * * *',
    prompt: 'Check build status',
    recurring: true,
    createdAt: 2_000,
    expiresAt: 900_000,
    lastFiredAt: null,
    nextRunAt: 30_000,
    ...overrides,
  };
}

// 【補足】activityKey に渡す「この会話でスケジュール機能が使われた痕跡」の例。空文字だとフックは永続タスクの
// 取得 HTTP リクエストを送らない（普通の会話を開くたびに無駄な問い合わせをしないため）。
const ACTIVE_KEY = 'cron-create:completed';

// 【補足】各テスト前に所有者世代・可用性・全モックを初期化する。capture() は捕捉時の ownerVersion と現在値を比べる
// isCurrent() を返す実装にしておく。
beforeEach(() => {
  sdkMock.ownerVersion = 0;
  sdkMock.availability = 'available';
  sdkMock.ownerGuard.capture.mockImplementation(() => {
    const version = sdkMock.ownerVersion;
    return { isCurrent: () => sdkMock.ownerVersion === version };
  });
  sdkMock.sessionActions.getTasks.mockReset();
  sdkMock.sessionActions.cancelTask.mockReset();
  sdkMock.workspaceActions.listScheduledTasks.mockReset();
  sdkMock.workspaceActions.updateScheduledTask.mockReset();
  sdkMock.workspaceActions.runScheduledTask.mockReset();
  sdkMock.workspaceActions.deleteScheduledTask.mockReset();
  onRunPrompt.mockReset();
  onError.mockReset();
  latest = null;
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('useSessionScheduledTasks', () => {
  // 【補足】一覧の統合と並び順: 別セッション（session-2）の永続タスクは除外し、セッション内タスクと永続タスクを
  // 「有効なものが先 → nextRunAt の早い順 → 作成日時順」で並べる。activeCount（有効数）、activeSessionCount
  // （セッション内の有効数）、nextRunAt（最も早い次回実行）、taskStatusById も検証する。
  // セッション内タスクのキーは '["session","wakeup","wakeup-1"]' のような JSON 文字列（scheduledTaskRuntimeKey）。
  // 取得先のワークスペースとして workspaceId（'ws-secondary'）がそのまま API に渡ることも確認する。
  it('merges session-bound durable tasks and in-memory session cron/wakeup tasks sorted by active + nextRunAt', async () => {
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([
      durableTask({ id: 'durable-other', sessionId: 'session-2' }),
      durableTask({
        id: 'durable-paused',
        name: 'Paused check',
        enabled: false,
        nextRunAt: 15_000,
      }),
      durableTask({
        id: 'durable-active',
        name: 'Active check',
        enabled: true,
        nextRunAt: 40_000,
      }),
    ]);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-secondary',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      latest?.syncSessionTasks([
        sessionCronTask({
          id: 'wakeup-1',
          source: 'wakeup',
          cronExpr: '@wakeup',
          recurring: false,
          nextRunAt: 20_000,
        }),
      ]);
    });

    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      'ws-secondary',
    );
    expect(latest?.tasks.map((task) => task.id)).toEqual([
      'wakeup-1',
      'durable-active',
      'durable-paused',
    ]);
    expect(latest?.activeCount).toBe(2);
    expect(latest?.activeSessionCount).toBe(1);
    expect(latest?.nextRunAt).toBe(20_000);
    expect(latest?.taskStatusById.get('durable-active')).toBe('active');
    expect(latest?.taskStatusById.get('durable-paused')).toBe('paused');
    expect(latest?.taskStatusById.get('["session","wakeup","wakeup-1"]')).toBe(
      'active',
    );
  });

  // 【補足】durableEnabled=false（永続タスクの読み取りが無効）なら、利用の痕跡があっても、明示的な refresh() でも
  // 一覧取得 API を呼ばないこと。
  it('keeps durable discovery and explicit refresh silent when durable reads are disabled', async () => {
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([]);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
      durableSeeded: true,
      durableEnabled: false,
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      latest!.refresh();
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    expect(latest?.hasLiveDurableSnapshot).toBe(false);
  });

  // 【補足】取得中に durableEnabled を false → true と切り替えた場合、最初の取得（古い読み取り）の応答が
  // 後から届いても採用しないこと（durableRevision による無効化）。再有効化後の新しい取得結果（空）だけが反映される。
  it('revokes an in-flight durable discovery across disable and re-enable', async () => {
    let resolveStaleRead: ((tasks: DaemonScheduledTask[]) => void) | undefined;
    sdkMock.workspaceActions.listScheduledTasks
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStaleRead = resolve;
        }),
      )
      .mockResolvedValue([]);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
      durableSeeded: true,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledOnce();
    expect(resolveStaleRead).toBeDefined();

    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
      durableSeeded: true,
      durableEnabled: false,
    });
    expect(latest?.tasks).toEqual([]);
    expect(latest?.hasLiveDurableSnapshot).toBe(false);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
      durableSeeded: true,
      durableEnabled: true,
    });
    await act(async () => {
      resolveStaleRead?.([durableTask()]);
      await Promise.resolve();
    });

    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
      2,
    );
    expect(latest?.tasks).toEqual([]);
    expect(latest?.hasLiveDurableSnapshot).toBe(true);
  });

  // 【補足】refresh() を呼んだ時点で、それ以前に開始した取得は無効になる。古い応答（stale value）は表示されず、
  // refresh 後の新しい取得（fresh value）だけが反映されること。
  // Promise.withResolvers() は { promise, resolve, reject } を一度に作る標準 API（Deferred と同じ用途）。
  it('does not apply a list response captured before an explicit refresh', async () => {
    const oldRead = Promise.withResolvers<DaemonScheduledTask[]>();
    const freshRead = Promise.withResolvers<DaemonScheduledTask[]>();
    sdkMock.workspaceActions.listScheduledTasks
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(freshRead.promise);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledOnce();

    await act(async () => {
      latest!.refresh();
      oldRead.resolve([durableTask({ prompt: 'stale value' })]);
      await oldRead.promise;
      expect(latest?.tasks).toEqual([]);
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(
          sdkMock.workspaceActions.listScheduledTasks,
        ).toHaveBeenCalledTimes(2),
      );
      freshRead.resolve([durableTask({ prompt: 'fresh value' })]);
      await freshRead.promise;
    });
    expect(latest?.tasks).toHaveLength(1);
    expect(latest?.tasks[0]?.prompt).toBe('fresh value');
  });

  // 【補足】基本操作の正常系:
  // 1. 永続タスクの一時停止（enabled を反転して updateScheduledTask、引数はタスク ID・ワークスペース・セッション）
  // 2. セッション内タスクの取り消し（cancelTask(id, 'cron', source)）→ 取り消し確定集合に登録され一覧から消える
  // 3. 永続タスクの削除（deleteScheduledTask）→ 一覧が空になる
  // `(item): item is X => ...` は型ガード関数。find の結果を X 型に絞り込める（Java の instanceof + キャスト相当）。
  it('toggles and deletes durable tasks and cancels session-scoped tasks', async () => {
    const durable = durableTask({ id: 'd-1', enabled: true });
    const sessionTask = sessionCronTask({ id: 'c-1' });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([durable]);
    sdkMock.workspaceActions.updateScheduledTask.mockResolvedValue({
      ...durable,
      enabled: false,
    });
    sdkMock.workspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    sdkMock.sessionActions.cancelTask.mockResolvedValue({ cancelled: true });

    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      latest?.syncSessionTasks([sessionTask]);
    });

    const durableEntry = latest?.tasks.find(
      (item): item is SessionDurableScheduledTask => item.scope === 'durable',
    );
    const sessionEntry = latest?.tasks.find(
      (item): item is SessionScopedScheduledTask => item.scope === 'session',
    );
    expect(durableEntry).toBeDefined();
    expect(sessionEntry).toBeDefined();

    await act(async () => {
      await latest!.toggleDurableTask(durableEntry!);
    });
    expect(sdkMock.workspaceActions.updateScheduledTask).toHaveBeenCalledWith(
      'd-1',
      { enabled: false },
      'ws-1',
      'session-1',
    );
    expect(latest?.taskStatusById.get('d-1')).toBe('paused');

    await act(async () => {
      await latest!.cancelSessionTask(sessionEntry!);
    });
    expect(sdkMock.sessionActions.cancelTask).toHaveBeenCalledWith(
      'c-1',
      'cron',
      'cron',
    );
    expect(latest?.activeSessionCount).toBe(0);
    expect(
      latest?.confirmedCancelledSessionTaskIds.has('["session","cron","c-1"]'),
    ).toBe(true);

    await act(async () => {
      await latest!.deleteDurableTask(durableEntry!);
    });
    expect(sdkMock.workspaceActions.deleteScheduledTask).toHaveBeenCalledWith(
      'd-1',
      'ws-1',
      'session-1',
    );
    expect(latest?.tasks).toHaveLength(0);
  });

  // 【補足】セッションを切り替えたら、前のセッションの一覧（永続 + セッション内）を即座に消すこと。
  it('clears state when switching sessions', async () => {
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([
      durableTask({ id: 'd-1', sessionId: 'session-1' }),
    ]);

    renderHarness({ sessionId: 'session-1', activityKey: ACTIVE_KEY });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      latest?.syncSessionTasks([sessionCronTask()]);
    });
    expect(latest?.tasks).toHaveLength(2);

    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([]);
    renderHarness({ sessionId: 'session-2', activityKey: ACTIVE_KEY });
    expect(latest?.tasks).toHaveLength(0);
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest?.tasks).toHaveLength(0);
  });

  // 【補足】スケジュール利用の痕跡（activityKey）が無ければ永続タスクの取得をせず、セッション内タスクも独自に
  // getTasks で問い合わせない（syncSessionTasks で共有スナップショットを受け取るだけ）。痕跡が付いたら永続タスクを
  // 1 回だけ取得する。会話を開くたびに余計な HTTP リクエストを発生させないための仕様。
  it('stays silent without scheduling evidence, sharing task snapshots without independent getTasks probes', async () => {
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([]);
    renderHarness({ sessionId: 'session-1', workspaceId: 'ws-1' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).not.toHaveBeenCalled();
    expect(sdkMock.sessionActions.getTasks).not.toHaveBeenCalled();

    act(() => {
      latest?.syncSessionTasks([sessionCronTask({ id: 'shared-snapshot' })]);
    });
    expect(latest?.tasks.map((task) => task.id)).toEqual(['shared-snapshot']);
    expect(sdkMock.sessionActions.getTasks).not.toHaveBeenCalled();

    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledOnce();
    expect(sdkMock.sessionActions.getTasks).not.toHaveBeenCalled();
  });

  // 【補足】繰り返しタスクの手動実行:
  // 1. まずセッションへプロンプトを投入（onRunPrompt）し、それが受理されてから実行記録（runScheduledTask）を行う
  //    （投入に失敗したのに「実行済み」と記録されるのを防ぐため。呼び出し順で確認）
  // 2. 投入待ちの間は manualRunActive=true で、素早い 2 回目のクリックは何もしない（単一実行: single-flight）
  // 3. workspaceCwd はタスク自身が持つ値（'/workspace/cron-example'）が使われる
  it('enqueues a recurring bound-session prompt before recording its manual run', async () => {
    const durable = Object.assign(
      durableTask({
        id: 'd-run',
        sessionId: 'session-1',
        workspaceId: 'ws-1',
        recurring: true,
      }),
      { workspaceCwd: '/workspace/cron-example' },
    );
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([durable]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(undefined);
    let admitPrompt = (): void => {};
    onRunPrompt.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          admitPrompt = resolve;
        }),
    );
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });
    const entry = latest?.tasks.find(
      (item): item is SessionDurableScheduledTask => item.id === 'd-run',
    );
    expect(entry).toBeDefined();

    let firstRun: Promise<void> | undefined;
    await act(async () => {
      firstRun = latest!.runDurableTask(entry!);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.manualRunActive).toBe(true);
    await act(async () => {
      // A rapid second click must not queue another bound-session prompt or
      // record a concurrent run while the first admission is pending.
      // （日本語）最初の投入が保留中の間に素早く 2 回目をクリックしても、紐づくセッションへ別のプロンプトを積んだり、
      // 同時実行を記録したりしてはならない。
      await latest!.runDurableTask(entry!);
    });
    expect(onRunPrompt).toHaveBeenCalledTimes(1);
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
    await act(async () => {
      admitPrompt();
      await firstRun;
    });
    expect(latest?.manualRunActive).toBe(false);

    expect(onRunPrompt).toHaveBeenCalledWith(
      durable.prompt,
      'session-1',
      '/workspace/cron-example',
      expect.any(Function),
      expect.any(Function),
    );
    expect(sdkMock.workspaceActions.runScheduledTask).toHaveBeenCalledWith(
      'd-run',
      'ws-1',
      'session-1',
    );
    expect(onRunPrompt.mock.invocationCallOrder[0]).toBeLessThan(
      sdkMock.workspaceActions.runScheduledTask.mock.invocationCallOrder[0],
    );
  });

  // 【補足】操作が失敗した場合は onError で通知し、処理中（busy）状態を必ず解除すること:
  // (1) 一時停止の失敗、(2) 取り消しの例外、(3) 取り消し API が cancelled: false を返した場合（これも失敗扱い）。
  // 失敗した取り消しではタスクは一覧に残る（activeSessionCount=1 のまま）。
  it('reports failed mutations and always clears the busy state', async () => {
    const durable = durableTask({ id: 'd-reject', enabled: true });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([durable]);
    sdkMock.workspaceActions.updateScheduledTask.mockRejectedValue(
      new Error('network down'),
    );
    sdkMock.sessionActions.cancelTask.mockRejectedValue(
      new Error('connection lost'),
    );
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });

    const entry = latest?.tasks[0] as SessionDurableScheduledTask;
    await act(async () => {
      await latest!.toggleDurableTask(entry);
    });
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'Failed to update task',
    );
    expect(latest?.busyIds.size).toBe(0);

    const sessionTask = sessionCronTask({ id: 'wakeup-reject' });
    await act(async () => latest!.syncSessionTasks([sessionTask]));
    const sessionEntry = latest!.tasks.find(
      (task): task is SessionScopedScheduledTask => task.id === 'wakeup-reject',
    )!;
    let cancelled = true;
    await act(async () => {
      cancelled = await latest!.cancelSessionTask(sessionEntry);
    });
    expect(cancelled).toBe(false);
    expect(onError).toHaveBeenLastCalledWith(
      expect.any(Error),
      'Failed to stop the scheduled task',
    );
    expect(latest?.busyIds.size).toBe(0);
    expect(latest?.activeSessionCount).toBe(1);

    sdkMock.sessionActions.cancelTask.mockResolvedValueOnce({
      cancelled: false,
    });
    await act(async () => {
      cancelled = await latest!.cancelSessionTask(sessionEntry);
    });
    expect(cancelled).toBe(false);
    expect(onError).toHaveBeenCalledTimes(3);
    expect(latest?.busyIds.size).toBe(0);
    expect(latest?.activeSessionCount).toBe(1);
  });

  // 【補足】一覧の応答に workspaceId が無いタスクでも、フックに渡されたワークスペース（'ws-secondary'）を使って
  // 手動実行前の再読み取りと実行記録の両方を行うこと（誤ってプライマリ側に向けない）。
  it('uses the resolved secondary workspace for both the fresh read and manual run', async () => {
    const durable = durableTask({
      id: 'durable-secondary',
      sessionId: 'session-1',
    });
    // A plain list response may omit the workspace id, so the explicit
    // caller's registration must reach both downstream operations.
    // （日本語）素の一覧応答には workspace id が含まれないことがあるので、呼び出し側が明示した登録先が
    // 後続の両方の操作に届かなければならない。
    delete durable.workspaceId;
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([durable]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(undefined);
    onRunPrompt.mockResolvedValue(undefined);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-secondary',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      await Promise.resolve();
    });
    const entry = latest?.tasks.find(
      (item): item is SessionDurableScheduledTask =>
        item.id === 'durable-secondary',
    );
    await act(async () => {
      await latest!.runDurableTask(entry!);
    });
    expect(
      sdkMock.workspaceActions.listScheduledTasks.mock.calls.every(
        ([workspaceId]) => workspaceId === 'ws-secondary',
      ),
    ).toBe(true);
    expect(sdkMock.workspaceActions.runScheduledTask).toHaveBeenCalledWith(
      'durable-secondary',
      'ws-secondary',
      'session-1',
    );
  });

  // 【補足】session-1 で行った明示的な refresh の効果が、session-2 へ切り替えた後に持ち越されない（勝手に取得しない）こと。
  // session-2 で改めて refresh したときだけ、そのワークスペース（'ws-2'）で取得する。
  it('does not carry an explicit refresh into a different session', async () => {
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([]);
    renderHarness({ sessionId: 'session-1', workspaceId: 'ws-1' });
    act(() => {
      latest!.refresh();
    });
    await act(async () => {
      await Promise.resolve();
    });
    sdkMock.workspaceActions.listScheduledTasks.mockClear();

    renderHarness({ sessionId: 'session-2', workspaceId: 'ws-2' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).not.toHaveBeenCalled();

    act(() => {
      latest!.refresh();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledWith(
      'ws-2',
    );
  });

  // 【補足】enabled: false のセッション内タスク（停止したループ）は 'paused' 扱いで、有効数に数えないこと。
  it('keeps disabled in-memory schedules paused, not active', () => {
    renderHarness({ sessionId: 'session-1' });
    act(() => {
      latest!.syncSessionTasks([
        sessionCronTask({
          id: 'stopped-loop',
          source: 'wakeup',
          recurring: false,
          enabled: false,
        }),
      ]);
    });
    expect(latest?.activeSessionCount).toBe(0);
    expect(
      latest?.taskStatusById.get('["session","wakeup","stopped-loop"]'),
    ).toBe('paused');
    expect(latest?.tasks[0]?.enabled).toBe(false);
  });

  // 【補足】タイトルはプロンプト先頭行を 80 文字（コードポイント単位）で切り詰める。JavaScript の文字列は UTF-16 の
  // コードユニット単位なので、絵文字（サロゲートペア = 2 ユニット）を途中で切ると壊れた文字（\uFFFD）になる。
  // Array.from(text) でコードポイント単位に分割しているため、絵文字が丸ごと残ることを確認する。
  it('truncates a task title by Unicode code points, not raw code units', () => {
    renderHarness({ sessionId: 'session-1' });
    const title = 'a'.repeat(76) + '😀' + 'b'.repeat(20);
    act(() => {
      latest!.syncSessionTasks([sessionCronTask({ prompt: title })]);
    });
    expect(latest?.tasks[0]?.title).toBe('a'.repeat(76) + '😀' + '…');
    expect(latest?.tasks[0]?.title).not.toContain('\uFFFD');
  });

  // 【補足】手動実行の投入待ち（永遠に解決しない Promise）中に、同じセッションのまま SDK 所有者が交代しても、
  // 実行中フラグ（manualRunActive）は維持され、2 回目の実行要求は無視されること。
  it('keeps a same-scope manual run single-flight across SDK owner replacement', async () => {
    const task = durableTask({ id: 'held-run', sessionId: 'session-1' });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(undefined);
    const admission = new Promise<void>(() => {});
    onRunPrompt.mockReturnValue(admission);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;

    await act(async () => {
      void latest!.runDurableTask(entry);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRunPrompt).toHaveBeenCalledOnce();
    expect(latest?.manualRunActive).toBe(true);
    sdkMock.ownerVersion += 1;
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });

    expect(latest?.manualRunActive).toBe(true);
    await act(async () => {
      await latest!.runDurableTask(entry);
    });
    expect(onRunPrompt).toHaveBeenCalledOnce();
  });

  // 【補足】繰り返しタスクの事前確認（preflight: 実行前の再読み取り）中に所有者が交代しても、繰り返しタスクは
  // 所有者に依存しないので処理を続け、投入と記録がそれぞれ 1 回行われること。
  it('continues recurring preflight before an SDK owner re-render', async () => {
    const task = durableTask({ id: 'owner-before-render' });
    let releaseRead!: (tasks: DaemonScheduledTask[]) => void;
    const firstRead = new Promise<DaemonScheduledTask[]>((resolve) => {
      releaseRead = resolve;
    });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(task);
    onRunPrompt.mockResolvedValue(undefined);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    sdkMock.workspaceActions.listScheduledTasks
      .mockReturnValueOnce(firstRead)
      .mockResolvedValue([task]);
    let run!: Promise<void>;
    await act(async () => {
      run = latest!.runDurableTask(entry);
      await Promise.resolve();
    });
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();

    sdkMock.ownerVersion += 1;
    await act(async () => {
      releaseRead([task]);
      await run;
    });
    expect(onRunPrompt).toHaveBeenCalledOnce();
    expect(sdkMock.workspaceActions.runScheduledTask).toHaveBeenCalledOnce();
    expect(latest?.manualRunActive).toBe(false);
  });

  // 【補足】事前確認中に接続先クライアント（runtimeClient）が変わったら、黙って中止すること
  // （投入も記録もエラー通知もしない）。別ランタイムに対して実行してしまうのを防ぐ。
  // 【推測】ここでの sessionMode は 'per-run'（ハイフン）で、実装が判定する 'per_run' とは一致しないため、
  // 実際には繰り返しタスクの経路を通る。どちらの経路でも事前確認の中止条件は同じなので結果は変わらない。
  it('cancels a per-run when its client changes during preflight', async () => {
    const task = durableTask({
      id: 'different-runtime',
      sessionMode: 'per-run',
    });
    let releaseRead!: (tasks: DaemonScheduledTask[]) => void;
    const firstRead = new Promise<DaemonScheduledTask[]>((resolve) => {
      releaseRead = resolve;
    });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(task);
    onRunPrompt.mockResolvedValue(undefined);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    sdkMock.workspaceActions.listScheduledTasks
      .mockReturnValueOnce(firstRead)
      .mockResolvedValue([task]);
    let run!: Promise<void>;
    await act(async () => {
      run = latest!.runDurableTask(entry);
      await Promise.resolve();
    });

    sdkMock.runtimeClient = {};
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      releaseRead([task]);
      await run;
    });

    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(latest?.manualRunActive).toBe(false);
  });

  // 【補足】同じセッションで所有者が交代した後にプロンプト投入が失敗しても、そのエラーは
  // 'Failed to record the run' として 1 回通知し、実行記録は行わないこと（失敗を握りつぶさない）。
  it('reports admission failure after a same-scope owner replacement', async () => {
    const task = durableTask({ id: 'admission-error', sessionId: 'session-1' });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    const admissionError = new Error('admission failed');
    let rejectAdmission!: (error: Error) => void;
    const admission = new Promise<void>((_, reject) => {
      rejectAdmission = reject;
    });
    onRunPrompt.mockReturnValue(admission);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    let run!: Promise<void>;
    await act(async () => {
      run = latest!.runDurableTask(entry);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRunPrompt).toHaveBeenCalledOnce();

    sdkMock.ownerVersion += 1;
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      rejectAdmission(admissionError);
      await run;
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      admissionError,
      'Failed to record the run',
    );
    expect(latest?.manualRunActive).toBe(false);
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
  });

  // 【補足】所有者交代の再描画より前に手動実行が完了した場合、実行中ロック（manualRunActive）を残さず、
  // 次の手動実行が普通に行えること。
  it('settles a manual run before the owner re-render without retaining its lock', async () => {
    const task = durableTask({ id: 'early-settle', sessionId: 'session-1' });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(undefined);
    let admit!: () => void;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    onRunPrompt.mockReturnValue(admission);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    let run!: Promise<void>;
    await act(async () => {
      run = latest!.runDurableTask(entry);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRunPrompt).toHaveBeenCalledOnce();

    sdkMock.ownerVersion += 1;
    await act(async () => {
      admit();
      await run;
    });
    expect(latest?.manualRunActive).toBe(false);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    onRunPrompt.mockResolvedValue(undefined);
    await act(async () => {
      await latest!.runDurableTask(entry);
    });
    expect(onRunPrompt).toHaveBeenCalledTimes(2);
    expect(latest?.manualRunActive).toBe(false);
  });

  // 【補足】一時停止・削除・取り消しの各操作で、処理中に SDK 所有者が交代しても、応答が返れば busy 状態が解除されること
  // （busy のまま固まらない）。`as const` は配列要素をリテラル型（'toggle' | 'delete' | 'cancel'）として扱う指定。
  it.each(['toggle', 'delete', 'cancel'] as const)(
    'settles %s busy state after an SDK owner replacement',
    async (operation) => {
      const task = durableTask({ id: 'busy-operation' });
      const cronTask = sessionCronTask({ id: 'session-busy-operation' });
      let release!: (value?: { cancelled: boolean }) => void;
      const response = new Promise<void | { cancelled: boolean }>((resolve) => {
        release = resolve;
      });
      sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
      sdkMock.workspaceActions.updateScheduledTask.mockReturnValue(
        operation === 'toggle' ? response : Promise.resolve(task),
      );
      sdkMock.workspaceActions.deleteScheduledTask.mockReturnValue(
        operation === 'delete' ? response : Promise.resolve(),
      );
      sdkMock.sessionActions.cancelTask.mockReturnValue(
        operation === 'cancel'
          ? response
          : Promise.resolve({ cancelled: false }),
      );
      renderHarness({
        sessionId: 'session-1',
        workspaceId: 'ws-a',
        activityKey: ACTIVE_KEY,
      });
      await act(async () => Promise.resolve());
      act(() => {
        latest!.syncSessionTasks([cronTask]);
      });
      const durableEntry = latest!.tasks.find(
        (item) => item.scope === 'durable',
      ) as SessionDurableScheduledTask;
      const sessionEntry = latest!.tasks.find(
        (item) => item.scope === 'session',
      ) as SessionScopedScheduledTask;

      let settling!: Promise<unknown>;
      await act(async () => {
        if (operation === 'toggle') {
          settling = latest!.toggleDurableTask(durableEntry);
        } else if (operation === 'delete') {
          settling = latest!.deleteDurableTask(durableEntry);
        } else {
          settling = latest!.cancelSessionTask(sessionEntry);
        }
        await Promise.resolve();
      });
      expect(latest?.busyIds.size).toBe(1);
      sdkMock.ownerVersion += 1;
      renderHarness({
        sessionId: 'session-1',
        workspaceId: 'ws-a',
        activityKey: ACTIVE_KEY,
      });
      expect(latest?.busyIds.size).toBe(1);

      await act(async () => {
        release();
        await settling;
      });
      expect(latest?.busyIds.size).toBe(0);
    },
  );

  // 【補足】プロンプト投入の直前確認（beforeDispatch: 第 5 引数のコールバック）で再読み取りしている間に
  // durableEnabled が false になったら、投入を中止し、記録もせず、エラーも出さず、状態をきれいに戻すこと。
  it('blocks queued admission after durable reads are revoked', async () => {
    const task = durableTask({ id: 'revoked-queued-run' });
    let releaseRevalidation!: () => void;
    const revalidation = new Promise<void>((resolve) => {
      releaseRevalidation = resolve;
    });
    sdkMock.workspaceActions.listScheduledTasks
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([task])
      .mockImplementationOnce(async () => {
        await revalidation;
        return [task];
      });
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(undefined);
    let admitted = 0;
    onRunPrompt.mockImplementation(async (...args: unknown[]) => {
      const beforeDispatch = args[4] as
        | (() => void | Promise<void>)
        | undefined;
      await beforeDispatch?.();
      admitted += 1;
    });
    const harness = {
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    };
    renderHarness(harness);
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    let running!: Promise<void>;
    await act(async () => {
      running = latest!.runDurableTask(entry);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onRunPrompt).toHaveBeenCalledOnce());

    renderHarness({ ...harness, durableEnabled: false });
    await act(async () => {
      releaseRevalidation();
      await running;
    });

    expect(admitted).toBe(0);
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
    expect(latest?.manualRunActive).toBe(false);
    expect(latest?.busyIds.size).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】session-1 の手動実行が事前確認で止まっている間に session-2 へ切り替えて別の手動実行を始めた場合:
  // - 後から再開した古い session-1 の実行は投入も記録もしない
  // - 古い実行の終了処理で、新しい session-2 の実行中ロックを解除してしまわない（manualRunActive=true のまま）
  // - session-2 の実行は投入 → 記録まで正常に完了する
  it('does not resume an older session manual run or clear a newer run lock', async () => {
    const taskA = durableTask({ id: 'a-run', sessionId: 'session-1' });
    const taskB = durableTask({ id: 'b-run', sessionId: 'session-2' });
    let deferFreshA = false;
    let releaseFreshA!: () => void;
    const freshA = new Promise<void>((resolve) => {
      releaseFreshA = resolve;
    });
    sdkMock.workspaceActions.listScheduledTasks.mockImplementation(
      (workspaceId?: string) => {
        if (workspaceId === 'ws-a' && deferFreshA) return freshA;
        return Promise.resolve(workspaceId === 'ws-a' ? [taskA] : [taskB]);
      },
    );
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(undefined);
    let admitB!: () => void;
    const admissionB = new Promise<void>((resolve) => {
      admitB = resolve;
    });
    onRunPrompt.mockImplementation(
      (_prompt: string, targetSessionId: string | null) =>
        targetSessionId === 'session-2' ? admissionB : Promise.resolve(),
    );
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entryA = latest!.tasks[0] as SessionDurableScheduledTask;
    deferFreshA = true;
    let oldRun!: Promise<void>;
    await act(async () => {
      oldRun = latest!.runDurableTask(entryA);
      await Promise.resolve();
    });

    renderHarness({
      sessionId: 'session-2',
      workspaceId: 'ws-b',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entryB = latest!.tasks[0] as SessionDurableScheduledTask;
    let newRun!: Promise<void>;
    await act(async () => {
      newRun = latest!.runDurableTask(entryB);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRunPrompt).toHaveBeenCalledWith(
      taskB.prompt,
      'session-2',
      undefined,
      expect.any(Function),
      expect.any(Function),
    );

    await act(async () => {
      releaseFreshA();
      await oldRun;
    });
    expect(onRunPrompt).toHaveBeenCalledTimes(1);
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
    expect(latest?.manualRunActive).toBe(true);

    await act(async () => {
      admitB();
      await newRun;
    });
    expect(
      sdkMock.workspaceActions.runScheduledTask,
    ).toHaveBeenCalledExactlyOnceWith('b-run', 'ws-b', 'session-2');
    expect(latest?.manualRunActive).toBe(false);
  });

  // 【補足】refresh で始めた読み取りが、その後に成功した一時停止/削除より「後」に届いても、操作結果を上書きしないこと
  // （削除したタスクが復活したり、停止したタスクが有効に戻ったりしない）。
  it.each(['toggle', 'delete'] as const)(
    'does not let an older read overwrite a successful %s',
    async (mutation) => {
      const task = durableTask({ id: 'd-stale', enabled: true });
      sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
      sdkMock.workspaceActions.updateScheduledTask.mockResolvedValue({
        ...task,
        enabled: false,
      });
      sdkMock.workspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
      renderHarness({
        sessionId: 'session-1',
        workspaceId: 'ws-1',
        activityKey: ACTIVE_KEY,
      });
      await act(async () => Promise.resolve());
      const entry = latest!.tasks[0] as SessionDurableScheduledTask;
      let releaseRead!: (tasks: DaemonScheduledTask[]) => void;
      const staleRead = new Promise<DaemonScheduledTask[]>((resolve) => {
        releaseRead = resolve;
      });
      sdkMock.workspaceActions.listScheduledTasks.mockImplementationOnce(
        () => staleRead,
      );
      await act(async () => {
        latest!.refresh();
        await Promise.resolve();
      });
      await act(async () => {
        if (mutation === 'toggle') await latest!.toggleDurableTask(entry);
        else await latest!.deleteDurableTask(entry);
      });

      await act(async () => {
        releaseRead([task]);
        await staleRead;
        await Promise.resolve();
      });
      if (mutation === 'delete') expect(latest?.tasks).toEqual([]);
      else expect(latest?.taskStatusById.get('d-stale')).toBe('paused');
    },
  );

  // 【補足】cron と wakeup が同じ ID を持つ場合でも、選んだ方（wakeup）だけを取り消すこと。キーは source を含むため
  // 区別できる。さらに取り消し前の古いスナップショットが届いても、取り消した wakeup は復活しない。
  it('cancels only the selected source when cron and wakeup share an id', async () => {
    const cron = sessionCronTask({ id: 'shared-source' });
    const wakeup = sessionCronTask({
      id: 'shared-source',
      source: 'wakeup',
      cronExpr: '@wakeup',
      prompt: 'target loop',
    });
    sdkMock.sessionActions.cancelTask.mockResolvedValue({ cancelled: true });
    renderHarness({ sessionId: 'session-1' });
    await act(async () => latest!.syncSessionTasks([cron, wakeup]));
    const entry = latest!.tasks.find(
      (task) => task.scope === 'session' && task.source === 'wakeup',
    ) as SessionScopedScheduledTask;
    const staleSnapshot = latest!.syncSessionTasks;

    await act(async () => {
      expect(await latest!.cancelSessionTask(entry)).toBe(true);
    });
    expect(sdkMock.sessionActions.cancelTask).toHaveBeenCalledExactlyOnceWith(
      'shared-source',
      'cron',
      'wakeup',
    );
    expect(latest?.tasks.map((task) => task.source).sort()).toEqual(['cron']);
    await act(async () => staleSnapshot([cron, wakeup]));
    expect(latest?.tasks.map((task) => task.source).sort()).toEqual(['cron']);
  });

  // 【補足】取り消しが確定したタスクは、その後に古いスナップショット（取り消し前の一覧）が届いても一覧に戻らないこと。
  it('keeps a confirmed cancellation when an older snapshot arrives', async () => {
    const sessionTask = sessionCronTask({ id: 'cron-cancelled' });
    sdkMock.sessionActions.cancelTask.mockResolvedValue({ cancelled: true });
    renderHarness({ sessionId: 'session-1' });
    await act(async () => latest!.syncSessionTasks([sessionTask]));
    const entry = latest!.tasks[0] as SessionScopedScheduledTask;
    await act(async () => {
      expect(await latest!.cancelSessionTask(entry)).toBe(true);
    });
    expect(latest?.activeSessionCount).toBe(0);

    await act(async () => latest!.syncSessionTasks([sessionTask]));
    expect(latest?.activeSessionCount).toBe(0);
    expect(latest?.tasks).toEqual([]);
  });

  // 【補足】1 回限り（one-shot）のタスクは、手動実行時に先に実行記録（runScheduledTask）で「消費」され、その後プロンプトを
  // 投入する。消費後・投入前にセッションが切り替わった場合、投入はせず、「タスクは消費されたがプロンプトを届けられなかった」
  // ことを必ず通知すること（タスクが黙って消えるのを防ぐ）。
  it('reports a consumed one-shot when its owner changes before prompt admission', async () => {
    const oneShot = durableTask({
      id: 'one-shot-owner',
      sessionId: 'session-1',
      recurring: false,
    });
    const other = durableTask({ id: 'other-session', sessionId: 'session-2' });
    sdkMock.workspaceActions.listScheduledTasks.mockImplementation(
      (workspaceId?: string) =>
        Promise.resolve(workspaceId === 'ws-a' ? [oneShot] : [other]),
    );
    let releaseConsumption!: () => void;
    const consumed = new Promise<void>((resolve) => {
      releaseConsumption = resolve;
    });
    sdkMock.workspaceActions.runScheduledTask.mockImplementationOnce(
      () => consumed,
    );
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-a',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    let run!: Promise<void>;
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    await act(async () => {
      run = latest!.runDurableTask(entry);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(sdkMock.workspaceActions.runScheduledTask).toHaveBeenCalledWith(
        'one-shot-owner',
        'ws-a',
        'session-1',
      );
    });

    renderHarness({
      sessionId: 'session-2',
      workspaceId: 'ws-b',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    await act(async () => {
      releaseConsumption();
      await run;
    });
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      'The task was deleted but the prompt could not be delivered — it never ran. Recreate it to try again.',
    );
    expect(latest?.manualRunActive).toBe(false);
  });

  // 【補足】refreshTrigger（外部からの再取得要求カウンター）の扱い:
  // - 初期値 0 では取得しない（痕跡なし）。1 に増えたら取得する。
  // - セッションを切り替えたときの値はその時点の「基準値」として扱い、それだけでは取得しない。
  // - 切替後にさらに増えたら（2）、新しいセッションで取得する。
  it('loads a newly bound durable task only on an explicit refresh in this session', async () => {
    const first = durableTask({ id: 'first-bound', sessionId: 'session-1' });
    const second = durableTask({ id: 'second-bound', sessionId: 'session-2' });
    sdkMock.workspaceActions.listScheduledTasks.mockImplementation(
      (workspaceId?: string) =>
        Promise.resolve(workspaceId === 'ws-1' ? [first] : [second]),
    );
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: '',
      refreshTrigger: 0,
    });
    await act(async () => Promise.resolve());
    expect(sdkMock.workspaceActions.listScheduledTasks).not.toHaveBeenCalled();

    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: '',
      refreshTrigger: 1,
    });
    await act(async () => Promise.resolve());
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
      1,
    );
    expect(latest?.tasks[0]?.id).toBe('first-bound');

    renderHarness({
      sessionId: 'session-2',
      workspaceId: 'ws-2',
      activityKey: '',
      refreshTrigger: 1,
    });
    await act(async () => Promise.resolve());
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
      1,
    );
    expect(latest?.tasks).toEqual([]);

    renderHarness({
      sessionId: 'session-2',
      workspaceId: 'ws-2',
      activityKey: '',
      refreshTrigger: 2,
    });
    await act(async () => Promise.resolve());
    expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
      2,
    );
    expect(latest?.tasks[0]?.id).toBe('second-bound');
  });

  // 【補足】偽のタイマー（vi.useFakeTimers）で時間を進め、次回実行時刻（nextRunAt）を過ぎたら一覧を再取得すること。
  // 待ち時間は max(次回実行までの時間, 30 秒) なので、29,999ms では取得せず、30,000ms ちょうどで 2 回目の取得が起きる。
  it('refreshes a per-run task after its next fire time has passed', async () => {
    vi.useFakeTimers();
    try {
      const anchor = Date.parse('2026-06-01T08:00:00Z');
      vi.setSystemTime(anchor);
      const dueAt = anchor + 10_000;
      let reads = 0;
      sdkMock.workspaceActions.listScheduledTasks.mockImplementation(() => {
        reads += 1;
        return Promise.resolve([
          durableTask({
            id: 'per-run-next',
            sessionId: 'session-1',
            sessionMode: 'per_run',
            nextRunAt: reads === 1 ? dueAt : dueAt + 60_000,
          }),
        ]);
      });
      renderHarness({
        sessionId: 'session-1',
        workspaceId: 'ws-1',
        activityKey: ACTIVE_KEY,
      });
      await act(async () => Promise.resolve());
      expect(latest?.nextRunAt).toBe(dueAt);

      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
        1,
      );
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
        2,
      );
      expect(latest?.nextRunAt).toBe(dueAt + 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】期限切れ（past-due）の再取得が一時的に失敗した場合や、応答が変わらない（nextRunAt が過去のまま）場合でも、
  // 30 秒ごとの再取得が止まらずに続くこと。
  it.each(['transient failure', 'unchanged snapshot'] as const)(
    'continues past-due refreshes after %s',
    async (mode) => {
      vi.useFakeTimers();
      try {
        const anchor = Date.parse('2026-06-01T08:00:00Z');
        vi.setSystemTime(anchor);
        const dueAt = anchor + 10_000;
        const task = durableTask({
          id:
            mode === 'transient failure' ? 'past-due-failure' : 'past-due-same',
          sessionId: 'session-1',
          sessionMode: 'per_run',
          nextRunAt: dueAt,
        });
        sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
        renderHarness({
          sessionId: 'session-1',
          workspaceId: 'ws-1',
          activityKey: ACTIVE_KEY,
        });
        await act(async () => Promise.resolve());
        expect(latest?.nextRunAt).toBe(dueAt);
        if (mode === 'transient failure') {
          sdkMock.workspaceActions.listScheduledTasks.mockRejectedValueOnce(
            new Error('temporary offline state'),
          );
        }

        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(
          sdkMock.workspaceActions.listScheduledTasks,
        ).toHaveBeenCalledTimes(2);
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(
          sdkMock.workspaceActions.listScheduledTasks,
        ).toHaveBeenCalledTimes(3);
        expect(latest?.nextRunAt).toBe(dueAt);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】手動実行の事前確認（再読み取り）中に削除が確定（confirmDurableDeletion）したら、再読み取りの結果に
  // タスクが残っていても、投入も記録もしないこと。削除済みタスクのプロンプトが実行されるのを防ぐ。
  it('does not enqueue a fresh-read response after a confirmed delete', async () => {
    const task = durableTask({
      id: 'pending-run-delete',
      sessionId: 'session-1',
      recurring: true,
      enabled: true,
      workspaceId: 'ws-1',
    });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValueOnce([task]);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await vi.waitFor(() => expect(latest?.tasks).toHaveLength(1));
    let releaseRead!: (tasks: DaemonScheduledTask[]) => void;
    const pendingRead = new Promise<DaemonScheduledTask[]>((resolve) => {
      releaseRead = resolve;
    });
    sdkMock.workspaceActions.listScheduledTasks.mockImplementationOnce(
      () => pendingRead,
    );
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    const running = latest!.runDurableTask(entry);
    await vi.waitFor(() =>
      expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
        2,
      ),
    );

    await act(async () => {
      latest?.confirmDurableDeletion({
        id: task.id,
        sessionId: 'session-1',
        workspaceId: 'ws-1',
      });
      releaseRead([task]);
      await running;
    });

    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
    expect(latest?.tasks).toEqual([]);
    expect(latest?.manualRunActive).toBe(false);
  });

  // 【補足】同じ ID で別セッション（session-b）に属するタスクがある場合、一時停止の応答が別セッションのタスクだったら
  // エラーとして扱い、自分のセッションのタスク表示（有効・プロンプト）を変えないこと。
  it('rejects a foreign same-id toggle response without changing the owner projection', async () => {
    const owned = durableTask({ id: 'shared-id', sessionId: 'session-1' });
    const foreign = {
      ...owned,
      sessionId: 'session-b',
      prompt: 'PROMPT_B',
      enabled: false,
    };
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([
      foreign,
      owned,
    ]);
    sdkMock.workspaceActions.updateScheduledTask.mockResolvedValue(foreign);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;

    await act(async () => latest!.toggleDurableTask(entry));

    expect(onError).toHaveBeenCalled();
    expect(latest?.tasks).toHaveLength(1);
    expect(latest?.tasks[0]?.enabled).toBe(true);
    expect(latest?.tasks[0]?.task.prompt).toBe(owned.prompt);
    expect(latest?.taskStatusById.get('shared-id')).toBe('active');
  });

  // 【補足】自分のタスクの削除が確定した後は、同じ ID の別セッションのタスクを含む一覧が届いても、
  // 削除済みタスクを復活させないこと。
  it('keeps a confirmed owner deletion retired across later list responses', async () => {
    const owned = durableTask({ id: 'shared-id', sessionId: 'session-1' });
    const foreign = {
      ...owned,
      sessionId: 'session-b',
      prompt: 'PROMPT_B',
    };
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([
      foreign,
      owned,
    ]);
    sdkMock.workspaceActions.deleteScheduledTask.mockResolvedValue(undefined);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    await act(async () => latest!.deleteDurableTask(entry));
    expect(latest?.tasks).toEqual([]);

    let releaseRead!: (tasks: DaemonScheduledTask[]) => void;
    const pendingRead = new Promise<DaemonScheduledTask[]>((resolve) => {
      releaseRead = resolve;
    });
    const readCount =
      sdkMock.workspaceActions.listScheduledTasks.mock.calls.length;
    sdkMock.workspaceActions.listScheduledTasks.mockImplementationOnce(
      () => pendingRead,
    );
    await act(async () => latest!.refresh());
    await vi.waitFor(() =>
      expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
        readCount + 1,
      ),
    );
    await act(async () => {
      releaseRead([foreign, owned]);
      await pendingRead;
      await Promise.resolve();
    });
    expect(latest?.tasks).toEqual([]);
  });

  // 【補足】一時停止/削除の「処理中」に始まった読み取りが、操作完了後に届いても結果を上書きしないこと
  // （操作完了時にも読み取りの世代番号を進めているため）。
  it.each(['toggle', 'delete'] as const)(
    'does not let a read started during a %s overwrite its mutation result',
    async (mutation) => {
      const task = durableTask({ id: 'd-mutation-read', enabled: true });
      sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
      let releaseMutation!: () => void;
      const pendingMutation = new Promise<void>((resolve) => {
        releaseMutation = resolve;
      });
      sdkMock.workspaceActions.updateScheduledTask.mockImplementation(
        async () => {
          await pendingMutation;
          return { ...task, enabled: false };
        },
      );
      sdkMock.workspaceActions.deleteScheduledTask.mockImplementation(
        () => pendingMutation,
      );
      renderHarness({
        sessionId: 'session-1',
        workspaceId: 'ws-1',
        activityKey: ACTIVE_KEY,
      });
      await act(async () => Promise.resolve());
      const entry = latest!.tasks[0] as SessionDurableScheduledTask;
      let operation!: Promise<void>;
      await act(async () => {
        operation =
          mutation === 'toggle'
            ? latest!.toggleDurableTask(entry)
            : latest!.deleteDurableTask(entry);
        await Promise.resolve();
      });

      let releaseRead!: (tasks: DaemonScheduledTask[]) => void;
      const staleRead = new Promise<DaemonScheduledTask[]>((resolve) => {
        releaseRead = resolve;
      });
      sdkMock.workspaceActions.listScheduledTasks.mockImplementationOnce(
        () => staleRead,
      );
      await act(async () => {
        latest!.refresh();
        await Promise.resolve();
      });
      await act(async () => {
        releaseMutation();
        await operation;
      });

      await act(async () => {
        releaseRead([task]);
        await staleRead;
        await Promise.resolve();
      });
      if (mutation === 'delete') expect(latest?.tasks).toEqual([]);
      else expect(latest?.taskStatusById.get('d-mutation-read')).toBe('paused');
    },
  );

  // 【補足】プロンプト投入が受理された後の実行記録の失敗（例: disk full）は、その間に画面のセッションが切り替わっていても
  // 通知すること。実行自体は既に起きているので、記録の失敗を隠すとユーザーが誤解するため。
  it('surfaces post-admission recording failures even after the UI scope changes', async () => {
    const task = durableTask({ id: 'record-fail-after-switch' });
    let rejectRecord!: (error: Error) => void;
    const pendingRecord = new Promise<void>((_resolve, reject) => {
      rejectRecord = reject;
    });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    sdkMock.workspaceActions.runScheduledTask.mockReturnValueOnce(
      pendingRecord,
    );
    onRunPrompt.mockResolvedValue(undefined);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      workspaceCwd: '/work/secondary',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const entry = latest!.tasks[0] as SessionDurableScheduledTask;

    let running!: Promise<void>;
    await act(async () => {
      running = latest!.runDurableTask(entry);
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(sdkMock.workspaceActions.runScheduledTask).toHaveBeenCalledOnce(),
    );
    expect(onRunPrompt).toHaveBeenCalledWith(
      task.prompt,
      task.sessionId,
      '/work/secondary',
      expect.any(Function),
      expect.any(Function),
    );

    renderHarness({
      sessionId: 'session-2',
      workspaceId: 'ws-1',
      workspaceCwd: '/work/secondary',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => {
      rejectRecord(new Error('disk full'));
      await running;
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'disk full' }),
      'Failed to record the run',
    );
  });

  // 【補足】workspaceId が undefined（プライマリ）の削除確定は、セカンダリワークスペース（'ws-secondary'）のタスクと
  // 一致させないこと。削除済みキーは [workspaceId, taskId] の組で、ワークスペースの違いを区別する。
  it('does not treat a primary undefined workspaceId deletion as matching a secondary workspace', async () => {
    const task = durableTask({ id: 'shared-id', sessionId: 'session-1' });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([task]);
    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-secondary',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());

    await act(async () => {
      latest?.confirmDurableDeletion({
        id: 'shared-id',
        sessionId: 'session-1',
        workspaceId: undefined,
      });
    });

    expect(latest?.tasks).toHaveLength(1);
    expect(
      latest?.isDurableTaskDeletionConfirmed({
        id: 'shared-id',
        sessionId: 'session-1',
        workspaceId: undefined,
      }),
    ).toBe(false);
    expect(
      latest?.isDurableTaskDeletionConfirmed({
        id: 'shared-id',
        sessionId: 'session-1',
        workspaceId: 'ws-secondary',
      }),
    ).toBe(false);
  });

  // 【補足】session-a の時点で取得した refresh 関数（古いクロージャ）を session-b への切替後に呼んでも何もせず、
  // session-b の取得結果だけが表示されること。
  it('ignores a stale refresh closure after switching sessions', async () => {
    const taskA = durableTask({ id: 'task-a', sessionId: 'session-a' });
    const taskB = durableTask({ id: 'task-b', sessionId: 'session-b' });
    let releaseReadB!: (tasks: DaemonScheduledTask[]) => void;
    const readB = new Promise<DaemonScheduledTask[]>((resolve) => {
      releaseReadB = resolve;
    });
    sdkMock.workspaceActions.listScheduledTasks
      .mockResolvedValueOnce([taskA])
      .mockReturnValueOnce(readB);

    renderHarness({
      sessionId: 'session-a',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());
    const staleRefresh = latest!.refresh;

    sdkMock.ownerVersion += 1;
    renderHarness({
      sessionId: 'session-b',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await vi.waitFor(() =>
      expect(sdkMock.workspaceActions.listScheduledTasks).toHaveBeenCalledTimes(
        2,
      ),
    );

    await act(async () => {
      staleRefresh();
      releaseReadB([taskB]);
      await readB;
      await Promise.resolve();
    });

    expect(latest?.tasks.map((item) => item.id)).toEqual(['task-b']);
  });

  // 【補足】実際の App はプロンプト投入時にセッションを新しい SDK クライアントで読み込み直す（所有者が交代する）。
  // その想定内の交代があっても、(1) 1 回限りタスクの投入はエラーなく完了し、(2) 繰り返しタスクは
  // 事前読み取り + 投入直前の再確認 + 実行後の再取得まで行われること。
  it('completes bound one-shot admission and recurring post-run refresh across same-session SDK reload', async () => {
    const oneShot = durableTask({
      id: 'oneshot-reload',
      recurring: false,
      sessionId: 'session-1',
    });
    const recurring = durableTask({
      id: 'recurring-reload',
      recurring: true,
      sessionId: 'session-1',
    });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([
      oneShot,
      recurring,
    ]);
    sdkMock.workspaceActions.runScheduledTask.mockResolvedValue(recurring);
    onRunPrompt.mockImplementation(
      async (
        _prompt: string,
        _sessionId: string | null,
        _workspaceCwd?: string,
        taskIsStale?: () => boolean,
        beforeDispatch?: () => void | Promise<void>,
      ) => {
        // Real App.runTaskManually reloads the session into a new SDK client.
        // （日本語）実際の App.runTaskManually は、セッションを新しい SDK クライアントへ読み込み直す。
        sdkMock.ownerVersion += 1;
        expect(taskIsStale?.()).toBe(false);
        await beforeDispatch?.();
      },
    );

    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
    });
    await act(async () => Promise.resolve());

    const oneShotEntry = latest!.tasks.find(
      (item) => item.id === oneShot.id,
    ) as SessionDurableScheduledTask;
    await act(async () => {
      await latest!.runDurableTask(oneShotEntry);
    });
    expect(onRunPrompt).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    const readsBeforeRecurring =
      sdkMock.workspaceActions.listScheduledTasks.mock.calls.length;
    const recurringEntry = latest!.tasks.find(
      (item) => item.id === recurring.id,
    ) as SessionDurableScheduledTask;
    await act(async () => {
      await latest!.runDurableTask(recurringEntry);
    });
    await vi.waitFor(() => {
      // Fresh read + beforeDispatch revalidation + post-run refresh.
      // （日本語）事前の再読み取り + beforeDispatch での再検証 + 実行後の再取得。
      expect(
        sdkMock.workspaceActions.listScheduledTasks.mock.calls.length,
      ).toBeGreaterThanOrEqual(readsBeforeRecurring + 3);
    });
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】過負荷などで手動実行を断る判定（shouldRefuseManualRun）が true なら、タスクの状態を変える前に
  // onOverloadRefused を呼んで中止すること（実行記録・投入・エラー通知はしない）。
  it('forwards shouldRefuseManualRun and onOverloadRefused before mutating a durable task', async () => {
    const perRun = durableTask({
      id: 'per-run-overloaded',
      recurring: false,
      sessionMode: 'per_run',
    });
    sdkMock.workspaceActions.listScheduledTasks.mockResolvedValue([perRun]);
    const onOverloadRefused = vi.fn();

    renderHarness({
      sessionId: 'session-1',
      workspaceId: 'ws-1',
      activityKey: ACTIVE_KEY,
      shouldRefuseManualRun: (fresh) => fresh.sessionMode === 'per_run',
      onOverloadRefused,
    });
    await act(async () => Promise.resolve());

    const entry = latest!.tasks[0] as SessionDurableScheduledTask;
    await act(async () => {
      await latest!.runDurableTask(entry);
    });

    expect(onOverloadRefused).toHaveBeenCalledOnce();
    expect(sdkMock.workspaceActions.runScheduledTask).not.toHaveBeenCalled();
    expect(onRunPrompt).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
