/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';
import {
  AcpChildCapacityExceededError,
  WorkspaceDrainingError,
  type AcpSessionBridge,
  type BridgeWorkspaceRuntimeLifecycleSnapshot,
} from './acp-session-bridge.js';
import type { WorkspaceRuntime } from './workspace-registry.js';
import {
  ENSURE_KEEP_ALIVE_MS,
  getWorkspaceRuntimeCoordinator,
  getWorkspaceRuntimeCoordinatorIfSupported,
  WorkspaceRuntimeCoordinator,
  WorkspaceRuntimeInitializationError,
  WorkspaceRuntimeStillStartingError,
} from './workspace-runtime-coordinator.js';

// 【補足】このファイルの役割: workspace-runtime-coordinator.ts（ワークスペースランタイム＝ACP エージェント子プロセスの
// 起動確認 ensure() と、Skills・MCP の準備状態を revision / runtimeEpoch で世代管理する調整役）の単体テスト。
// - 実プロセスは起動せず、ブリッジ（AcpSessionBridge）と workspaceService をモックに差し替える。
// - 主な検証観点:
//   1. ensure(): preheat（子プロセスの事前起動）とキープアライブ、Skills/MCP 準備の待ち合わせ、タイムアウト、失敗時の例外の種類。
//   2. reconcileSkillsConfiguration / reconcileMcpConfiguration: 設定変更の反映。停止中は 'deferred'（保留）、
//      稼働中は 'reconciling'。古い revision の処理結果で新しい状態を上書きしないこと。
//   3. runMcpRuntimeMutation: MCP サーバー構成変更の直列実行と、その後の準備のやり直し。
//   4. beginDrain / cancelDrain / beginStop: 削除・停止中の受付拒否と、取り消し後の保留作業の再実行。
// - 本番の呼び出し元: serve/routes/workspace-runtime*.ts、routes/workspace-skills.ts、routes/workspace-mcp-config.ts など。
// - vi.waitFor(fn) は fn が例外を投げなくなるまで再試行する vitest のヘルパー（非同期キューの完了待ちに使う）。

// 【補足】テスト用のハーネス（ランタイム・ブリッジ・各モック関数のセット）を作る。
// - snapshot: ブリッジが返すライフサイクル状態（初期は cold＝子プロセス未起動、runtimeEpoch=0）。setSnapshot で書き換え可能。
// - preheat: 未起動なら idle・runtimeLive=true にして runtimeEpoch を 1 進める（子プロセス起動の模擬）。
// - invokeWorkspaceCommand: Skills リフレッシュ（'qwen/control/workspace/skills/refresh'）の結果。既定は設定 1 件成功。
// - getWorkspaceSkillsRuntimeStatus / getWorkspaceMcpStatus: 現在の epoch で「準備完了」を返す。
// - initializeWorkspaceMcp / reloadWorkspaceMcp: MCP 初期化・再読み込みの要求（既定は accepted）。
function makeRuntime() {
  let snapshot: BridgeWorkspaceRuntimeLifecycleSnapshot = {
    state: 'cold',
    runtimeLive: false,
    runtimeEpoch: 0,
    activeWork: false,
  };
  const preheat = vi.fn(async () => {
    if (snapshot.runtimeLive) return;
    snapshot = {
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: snapshot.runtimeEpoch + 1,
      activeWork: false,
    };
  });
  const invokeWorkspaceCommand = vi.fn(async () => ({
    sessionsRefreshed: 0,
    sessionsFailed: 0,
    configsRefreshed: 1,
    configsFailed: 0,
  }));
  const initializeWorkspaceMcp = vi.fn(async () => ({ accepted: true }));
  const reloadWorkspaceMcp = vi.fn(async () => ({ accepted: true }));
  const getWorkspaceSkillsRuntimeStatus = vi.fn(
    async (): Promise<ServeWorkspaceSkillsStatus> => ({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      runtimeEpoch: snapshot.runtimeEpoch,
      skills: [],
    }),
  );
  const getWorkspaceMcpStatus = vi.fn(
    async (): Promise<{
      v: 1;
      workspaceCwd: string;
      initialized: boolean;
      runtimeEpoch: number;
      source: 'live' | 'cache';
      discoveryState: 'not_started' | 'in_progress' | 'completed';
      servers: [];
    }> => ({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      runtimeEpoch: snapshot.runtimeEpoch,
      source: 'live',
      discoveryState: 'completed',
      servers: [],
    }),
  );
  const invalidateWorkspaceSkillsStatus = vi.fn();
  const bridge = {
    sessionCount: 0,
    preheat,
    invokeWorkspaceCommand,
    initializeWorkspaceMcp,
    reloadWorkspaceMcp,
    getWorkspaceRuntimeLifecycleSnapshot: () => snapshot,
  } as unknown as AcpSessionBridge;
  const runtime = {
    workspaceCwd: '/workspace',
    bridge,
    workspaceService: {
      getWorkspaceSkillsRuntimeStatus,
      invalidateWorkspaceSkillsStatus,
      getWorkspaceMcpStatus,
    },
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    bridge,
    preheat,
    invokeWorkspaceCommand,
    getWorkspaceSkillsRuntimeStatus,
    invalidateWorkspaceSkillsStatus,
    getWorkspaceMcpStatus,
    initializeWorkspaceMcp,
    reloadWorkspaceMcp,
    setSnapshot(
      update: Partial<BridgeWorkspaceRuntimeLifecycleSnapshot>,
    ): void {
      snapshot = { ...snapshot, ...update };
    },
  };
}

describe('WorkspaceRuntimeCoordinator', () => {
  // 【補足】停止中（cold）にユーザー設定込みの Skills 再調整を要求すると 'deferred'（保留）になり、次の ensure() で
  // 起動した後に includeUserSettings: true 付きでリフレッシュされ、revision 1 で ready になることを確認する。
  // 停止中に変わったユーザー設定（~/.qwen 側）を、起動時に確実に読み直すための検証。
  it('re-reads User settings when a cold runtime next starts', async () => {
    const h = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(h.runtime);
    expect(
      coordinator.reconcileSkillsConfiguration({ userSettings: true }),
    ).toBe('deferred');
    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: { skills: { state: 'ready', revision: 1 } },
    });
    expect(h.invokeWorkspaceCommand).toHaveBeenCalledWith(
      'qwen/control/workspace/skills/refresh',
      { cwd: '/workspace', reason: 'all', includeUserSettings: true },
    );
  });

  // 【補足】競合シナリオ:
  // 1. 1 回目のユーザー設定リフレッシュを未完了のまま止める。
  // 2. 2 回目のユーザー設定リフレッシュを要求（こちらはセッション反映失敗 sessionsFailed=1 で終わるよう設定）。
  // 3. 1 回目を成功で完了させる。
  // 古い 1 回目の成功が、新しい 2 回目の「ユーザー設定の反映が必要」という要求を消してはならない。
  // 結果、状態は error になり、次の ensure() で includeUserSettings 付きで再試行して revision 2 で ready になる。
  // その後の通常の再調整（userSettings 指定なし）では includeUserSettings が付かないことも確認する。
  it('does not let an older successful refresh clear a newer failed User request', async () => {
    const h = makeRuntime();
    h.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    const coordinator = getWorkspaceRuntimeCoordinator(h.runtime);
    let finishFirst!: (
      result: Awaited<ReturnType<typeof h.invokeWorkspaceCommand>>,
    ) => void;
    const first = new Promise<
      Awaited<ReturnType<typeof h.invokeWorkspaceCommand>>
    >((resolve) => {
      finishFirst = resolve;
    });
    h.invokeWorkspaceCommand.mockImplementationOnce(() => first);
    coordinator.reconcileSkillsConfiguration({ userSettings: true });
    await vi.waitFor(() =>
      expect(h.invokeWorkspaceCommand).toHaveBeenCalledOnce(),
    );
    coordinator.reconcileSkillsConfiguration({ userSettings: true });
    h.invokeWorkspaceCommand.mockResolvedValueOnce({
      configsRefreshed: 1,
      configsFailed: 0,
      sessionsRefreshed: 1,
      sessionsFailed: 1,
    });
    finishFirst({
      configsRefreshed: 1,
      configsFailed: 0,
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    });
    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills?.state).toBe('error'),
    );
    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: { skills: { state: 'ready', revision: 2 } },
    });
    expect(h.invokeWorkspaceCommand).toHaveBeenCalledTimes(3);
    for (const call of h.invokeWorkspaceCommand.mock.calls) {
      expect(call).toEqual([
        'qwen/control/workspace/skills/refresh',
        {
          cwd: '/workspace',
          reason: 'all',
          includeUserSettings: true,
        },
      ]);
    }
    coordinator.reconcileSkillsConfiguration();
    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills?.revision).toBe(3),
    );
    await vi.waitFor(() =>
      expect(h.invokeWorkspaceCommand).toHaveBeenCalledTimes(4),
    );
    expect(h.invokeWorkspaceCommand).toHaveBeenLastCalledWith(
      'qwen/control/workspace/skills/refresh',
      { cwd: '/workspace', reason: 'all' },
    );
  });

  // 【補足】ユーザー設定リフレッシュが設定読み込み失敗（config）またはセッション反映失敗（session）で終わった場合:
  // - 同じ epoch では ensure() を 2 回呼んでも再試行は 1 回だけ（計 2 回。無限リトライしない＝bounded retries）。
  // - ランタイムが再起動（cold → ensure で epoch 2）すると、ユーザー設定の反映要求は保持されたまま再試行され ready になる。
  it.each(['config', 'session'] as const)(
    'retains User refresh after %s failure with bounded retries',
    async (failure) => {
      const h = makeRuntime();
      h.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
      h.invokeWorkspaceCommand.mockResolvedValue({
        configsRefreshed: 0,
        configsFailed: failure === 'config' ? 1 : 0,
        sessionsRefreshed: 0,
        sessionsFailed: failure === 'session' ? 1 : 0,
      });
      const coordinator = getWorkspaceRuntimeCoordinator(h.runtime);
      coordinator.reconcileSkillsConfiguration({ userSettings: true });
      await vi.waitFor(() =>
        expect(coordinator.status().capabilities?.skills?.state).toBe('error'),
      );
      await coordinator.ensure();
      await coordinator.ensure();
      expect(h.invokeWorkspaceCommand).toHaveBeenCalledTimes(2);
      h.setSnapshot({ state: 'cold', runtimeLive: false });
      h.invokeWorkspaceCommand.mockResolvedValue({
        configsRefreshed: 1,
        configsFailed: 0,
        sessionsRefreshed: 1,
        sessionsFailed: 0,
      });
      await expect(coordinator.ensure()).resolves.toMatchObject({
        capabilities: {
          skills: { state: 'ready', revision: 1, runtimeEpoch: 2 },
        },
      });
      expect(h.invokeWorkspaceCommand).toHaveBeenLastCalledWith(
        'qwen/control/workspace/skills/refresh',
        { cwd: '/workspace', reason: 'all', includeUserSettings: true },
      );
    },
  );

  // 【補足】ensure() の基本動作: コンストラクタで直接生成したコーディネーターで、preheat（keepAliveMs=10 分）により
  // ランタイムを 1 つ起動し、Skills/MCP とも ready（revision 0, epoch 1）になること、セッションは作らないこと、
  // Skills 状態のキャッシュ無効化（invalidateWorkspaceSkillsStatus）が 1 回行われることを確認する。
  it('starts one workspace runtime without creating a session', async () => {
    const harness = makeRuntime();
    const coordinator = new WorkspaceRuntimeCoordinator(
      harness.runtime,
      harness.bridge as AcpSessionBridge & {
        getWorkspaceRuntimeLifecycleSnapshot(): BridgeWorkspaceRuntimeLifecycleSnapshot;
      },
    );

    const result = await coordinator.ensure();

    expect(result).toMatchObject({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
      capabilities: {
        skills: { state: 'ready', revision: 0, runtimeEpoch: 1 },
        mcp: { state: 'ready', revision: 0, runtimeEpoch: 1 },
      },
    });
    expect(harness.preheat).toHaveBeenCalledWith({
      keepAliveMs: 600_000,
    });
    expect(harness.bridge.sessionCount).toBe(0);
    expect(harness.invalidateWorkspaceSkillsStatus).toHaveBeenCalledOnce();
  });

  // 【補足】稼働中のランタイムで Skills 再調整を要求すると 'reconciling' を返し、バックグラウンドでリフレッシュ後に
  // revision 1・現在の epoch（3）で ready になることを確認する。
  it('reconciles a live Skills runtime in revision order', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 3 });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    expect(coordinator.reconcileSkillsConfiguration()).toBe('reconciling');

    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills).toEqual({
        state: 'ready',
        revision: 1,
        runtimeEpoch: 3,
      }),
    );
    expect(harness.invokeWorkspaceCommand).toHaveBeenCalledWith(
      'qwen/control/workspace/skills/refresh',
      { cwd: '/workspace', reason: 'all' },
    );
  });

  // 【補足】通常の（ユーザー設定を含まない）リフレッシュでは、セッション側の反映失敗だけなら Skills 自体は ready のままにする。
  // （設定の読み込み自体は成功しているため。ユーザー設定込みの場合はセッション失敗もエラー扱い。）
  it('keeps the Skills capability ready when only a session refresh fails', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 3 });
    harness.invokeWorkspaceCommand.mockResolvedValueOnce({
      sessionsRefreshed: 1,
      sessionsFailed: 1,
      configsRefreshed: 1,
      configsFailed: 0,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.reconcileSkillsConfiguration();

    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills).toEqual({
        state: 'ready',
        revision: 1,
        runtimeEpoch: 3,
      }),
    );
  });

  // 【補足】連続した再調整要求は合流（coalesce）される: 2 回要求しても、1 回目はキュー実行時点で revision が
  // 古くなっているので飛ばされ、リフレッシュは 1 回だけ、最終状態は revision 2 になる。
  it('coalesces a superseded Skills reconciliation before refreshing', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 3 });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.reconcileSkillsConfiguration();
    coordinator.reconcileSkillsConfiguration();

    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills).toEqual({
        state: 'ready',
        revision: 2,
        runtimeEpoch: 3,
      }),
    );
    expect(harness.invokeWorkspaceCommand).toHaveBeenCalledOnce();
  });

  // 【補足】進行中の再調整と ensure() が重なったとき、ensure は同じ Skills キュー上の処理を待つだけで、
  // Skills 状態の確認（getWorkspaceSkillsRuntimeStatus）を重複して行わないことを確認する。
  it('shares an in-flight reconciliation with ensure', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 3 });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.reconcileSkillsConfiguration();

    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: { skills: { state: 'ready', revision: 1 } },
    });
    expect(harness.getWorkspaceSkillsRuntimeStatus).toHaveBeenCalledOnce();
  });

  // 【補足】停止中（cold）に保留された（ユーザー設定を含まない）再調整は、次の ensure() で明示的なリフレッシュコマンドを
  // 送らずに revision 1 で ready になる。【推測】新しく起動する子プロセスは最初から最新設定を読むため、リフレッシュ不要という設計。
  it('prepares a deferred Skills revision when the runtime is next ensured', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    expect(coordinator.reconcileSkillsConfiguration()).toBe('deferred');
    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: {
        skills: { state: 'ready', revision: 1, runtimeEpoch: 1 },
      },
    });
    expect(harness.invokeWorkspaceCommand).not.toHaveBeenCalled();
  });

  // 【補足】Skills 状態に errors（例: 不正なマニフェスト）が含まれる場合、ensure() 自体は成功させつつ、
  // capabilities.skills を error 状態にしてエラーメッセージをクライアントに見せることを確認する。
  it('surfaces a live Skills preparation error', async () => {
    const harness = makeRuntime();
    harness.getWorkspaceSkillsRuntimeStatus.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: false,
      runtimeEpoch: 1,
      skills: [],
      errors: [{ kind: 'skills', status: 'error', error: 'invalid manifest' }],
    });

    await expect(
      getWorkspaceRuntimeCoordinator(harness.runtime).ensure(),
    ).resolves.toMatchObject({
      capabilities: {
        skills: {
          state: 'error',
          error: { message: 'invalid manifest' },
        },
      },
    });
  });

  // 【補足】バックグラウンドのリフレッシュが失敗 → ensure() 内の再試行も例外で失敗、という場合でも ensure() は
  // reject せず runtimeLive: true と Skills の error を返す。さらに次の ensure() では同じ revision を再試行しない
  // （リフレッシュ呼び出しは計 2 回のまま）ことを確認する。
  it('reports a hard retry failure without failing runtime ensure', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    harness.invokeWorkspaceCommand.mockResolvedValueOnce({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 1,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    coordinator.reconcileSkillsConfiguration();
    await vi.waitFor(() => {
      expect(coordinator.status().capabilities?.skills?.state).toBe('error');
    });
    harness.invokeWorkspaceCommand.mockRejectedValueOnce(
      new Error('refresh failed'),
    );

    await expect(coordinator.ensure()).resolves.toMatchObject({
      runtimeLive: true,
      capabilities: {
        skills: {
          state: 'error',
          error: { message: 'refresh failed' },
        },
      },
    });
    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: { skills: { state: 'error' } },
    });
    expect(harness.invokeWorkspaceCommand).toHaveBeenCalledTimes(2);
  });

  // 【補足】起動中（starting）に要求された再調整は保留されるが、次の ensure() で明示的にリフレッシュを 1 回送ってから
  // ready にすることを確認する（cold の場合との違い。実装では skillsRefreshRetryRevision に記録される）。
  // 【推測】起動途中の子プロセスは変更前の設定を読み込み済みの可能性があるため。
  it('applies a Skills mutation deferred while the runtime is starting', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'starting', runtimeLive: false });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    expect(coordinator.reconcileSkillsConfiguration()).toBe('deferred');
    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: { skills: { state: 'ready', revision: 1 } },
    });
    expect(harness.invokeWorkspaceCommand).toHaveBeenCalledOnce();
  });

  // 【補足】バックグラウンドのリフレッシュが失敗（configsFailed=1）して error になった revision は、次の ensure() で
  // リフレッシュを再試行し、成功して初めて ready（＝その revision の反映を保証）とすることを確認する。
  it('retries a failed Skills refresh before certifying its revision', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    harness.invokeWorkspaceCommand.mockResolvedValueOnce({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 1,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.reconcileSkillsConfiguration();
    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills?.state).toBe('error'),
    );

    await expect(coordinator.ensure()).resolves.toMatchObject({
      capabilities: { skills: { state: 'ready', revision: 1 } },
    });
    expect(harness.invokeWorkspaceCommand).toHaveBeenCalledTimes(2);
  });

  // 【補足】ensure() の準備がキューで待っている間に新しい再調整（revision 2）が入った場合、ensure() は
  // 古い準備の完了をもって revision 2 を ready と偽らず、starting のまま返すことを確認する。
  // その後 2 回目のリフレッシュが完了すると ready になる。
  it('does not certify a revision that changed while preparation was queued', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    harness.invokeWorkspaceCommand
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                sessionsRefreshed: 0,
                sessionsFailed: 0,
                configsRefreshed: 1,
                configsFailed: 0,
              });
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSecond = () =>
              resolve({
                sessionsRefreshed: 0,
                sessionsFailed: 0,
                configsRefreshed: 1,
                configsFailed: 0,
              });
          }),
      );
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.reconcileSkillsConfiguration();
    await vi.waitFor(() =>
      expect(harness.invokeWorkspaceCommand).toHaveBeenCalledOnce(),
    );
    const ensure = coordinator.ensure();
    await new Promise((resolve) => setTimeout(resolve, 0));
    coordinator.reconcileSkillsConfiguration();
    releaseFirst();

    await expect(ensure).resolves.toMatchObject({
      capabilities: { skills: { state: 'starting', revision: 2 } },
    });
    releaseSecond();
    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills?.state).toBe('ready'),
    );
  });

  // 【補足】ここから MCP 関連のテスト。
  // ランタイムが停止（cold）した場合、epoch が変わっていなくても MCP の状態は ready ではなく stale（古い）と報告されることを確認する。
  it('marks MCP stale when its runtime stops without changing epoch', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();

    harness.setSnapshot({ state: 'cold', runtimeLive: false });

    expect(coordinator.status()).toMatchObject({
      state: 'cold',
      runtimeLive: false,
      runtimeEpoch: 1,
      capabilities: {
        mcp: { state: 'stale', revision: 0, runtimeEpoch: 1 },
      },
    });
  });

  // 【補足】MCP の準備（状態取得）が進行中でも、ランタイム全体の state はブリッジの値（idle）のままで、
  // 準備中であることは capabilities.mcp.state=starting でのみ表現する（ライフサイクル状態に混ぜない）ことを確認する。
  it('does not project queued MCP work into the runtime lifecycle', async () => {
    const harness = makeRuntime();
    let resolveStatus!: (value: {
      v: 1;
      workspaceCwd: string;
      initialized: boolean;
      runtimeEpoch: number;
      source: 'live';
      discoveryState: 'completed';
      servers: [];
    }) => void;
    harness.getWorkspaceMcpStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    const ensure = coordinator.ensure();
    await vi.waitFor(() => {
      expect(harness.getWorkspaceMcpStatus).toHaveBeenCalledOnce();
    });

    expect(coordinator.status()).toMatchObject({
      state: 'idle',
      capabilities: { mcp: { state: 'starting' } },
    });

    resolveStatus({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      runtimeEpoch: 1,
      source: 'live',
      discoveryState: 'completed',
      servers: [],
    });
    await ensure;
  });

  // 【補足】停止中の MCP 設定変更は 'deferred' になり、状態は not_started、MCP 再読み込みは呼ばれない
  // （子プロセスを起こさない。次回起動時に新設定で初期化される）。
  it('defers MCP configuration reconciliation while cold', () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    expect(coordinator.reconcileMcpConfiguration()).toBe('deferred');
    expect(coordinator.status().capabilities?.mcp?.state).toBe('not_started');
    expect(harness.reloadWorkspaceMcp).not.toHaveBeenCalled();
  });

  // 【補足】稼働中の MCP 設定変更は 'reconciling' となり、reloadWorkspaceMcp を 1 回呼んだ後、
  // 探索完了を確認して revision 1 で ready になることを確認する。
  it('reconciles MCP configuration on the live workspace runtime', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();

    expect(coordinator.reconcileMcpConfiguration()).toBe('reconciling');
    await vi.waitFor(() => {
      expect(harness.reloadWorkspaceMcp).toHaveBeenCalledOnce();
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'ready',
        revision: 1,
        runtimeEpoch: 1,
      });
    });
  });

  // 【補足】reloadWorkspaceMcp が accepted: false（既に別の再読み込みが進行中）を返しても失敗扱いにせず、
  // 進行中の再読み込みの完了を状態ポーリングで観測して ready になることを確認する。
  it('observes an MCP reload already in progress', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();
    harness.reloadWorkspaceMcp.mockResolvedValueOnce({ accepted: false });

    expect(coordinator.reconcileMcpConfiguration()).toBe('reconciling');

    await vi.waitFor(() => {
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'ready',
        revision: 1,
      });
    });
  });

  // 【補足】MCP 設定変更が連続した場合、キューで待っていた古い再読み込みは飛ばされ（configRevision 不一致）、
  // 再読み込みは 1 回だけ、最終状態は revision 2 になることを確認する。
  it('skips superseded queued MCP reloads', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();

    coordinator.reconcileMcpConfiguration();
    coordinator.reconcileMcpConfiguration();

    await vi.waitFor(() => {
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'ready',
        revision: 2,
      });
    });
    expect(harness.reloadWorkspaceMcp).toHaveBeenCalledOnce();
  });

  // 【補足】mcpRevision（準備の世代）と mcpConfigRevision（設定変更の世代）を分けている理由の検証。
  // 手順: 1) 1 つ目の MCP 変更操作を実行中のまま止める 2) 設定変更を要求 3) 2 つ目の変更操作を投入 4) 1 つ目を完了。
  // 2 つ目の変更操作は mcpRevision を進めるが設定変更ではないので、待機中の設定再読み込みは捨てられずに 1 回実行され、
  // 最終的に revision 3 で ready になる。
  it('keeps a queued config reload when a runtime mutation bumps the revision', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    const firstMutation = coordinator.runMcpRuntimeMutation(async () => {
      await mutationGate;
      return { accepted: true };
    });
    await vi.waitFor(() => expect(coordinator.hasActiveWork()).toBe(true));

    coordinator.reconcileMcpConfiguration();
    const secondMutation = coordinator.runMcpRuntimeMutation(async () => ({
      accepted: true,
    }));
    releaseMutation();

    await Promise.all([firstMutation, secondMutation]);
    expect(harness.reloadWorkspaceMcp).toHaveBeenCalledOnce();
    expect(coordinator.status().capabilities?.mcp).toMatchObject({
      state: 'ready',
      revision: 3,
    });
  });

  // 【補足】バックグラウンドの MCP 再読み込みが失敗した場合、呼び出し元には例外を返せないので、
  // capabilities.mcp を error（メッセージ付き）として記録することを確認する。
  it('records a background MCP reconciliation failure', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();
    harness.reloadWorkspaceMcp.mockRejectedValueOnce(
      new Error('reload failed'),
    );

    expect(coordinator.reconcileMcpConfiguration()).toBe('reconciling');

    await vi.waitFor(() => {
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'error',
        revision: 1,
        error: { message: 'reload failed' },
      });
    });
  });

  // 【補足】停止中に MCP 変更操作（サーバー追加など）を実行すると、操作本体より先に preheat で子プロセスを起動し、
  // 操作後に MCP 準備を行って ready になることを確認する（mutation 内で preheat 済みであることを assert している）。
  it('preheats a cold runtime before an MCP mutation', async () => {
    const harness = makeRuntime();
    const mutation = vi.fn(async () => {
      expect(harness.preheat).toHaveBeenCalledOnce();
      return { accepted: true };
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await expect(coordinator.runMcpRuntimeMutation(mutation)).resolves.toEqual({
      accepted: true,
    });

    expect(harness.preheat).toHaveBeenCalledOnce();
    expect(mutation).toHaveBeenCalledOnce();
    expect(coordinator.status().capabilities?.mcp).toMatchObject({
      state: 'ready',
      revision: 1,
      runtimeEpoch: 1,
    });
  });

  // 【補足】MCP 変更操作のための preheat が失敗した場合、WorkspaceRuntimeInitializationError に包んで返すことを確認する。
  it('wraps a failed MCP mutation preheat as an initialization failure', async () => {
    const harness = makeRuntime();
    harness.preheat.mockRejectedValueOnce(new Error('child failed'));

    await expect(
      getWorkspaceRuntimeCoordinator(harness.runtime).runMcpRuntimeMutation(
        async () => ({ accepted: true }),
      ),
    ).rejects.toBeInstanceOf(WorkspaceRuntimeInitializationError);
  });

  // 【補足】ただし子プロセス数の上限超過（AcpChildCapacityExceededError）は包まずに同じエラーオブジェクトのまま返す。
  // 上位のエラー応答で「初期化失敗」ではなく「容量不足」として区別できるようにするため。
  it('preserves capacity rejection when MCP needs a cold runtime', async () => {
    const harness = makeRuntime();
    const error = new AcpChildCapacityExceededError(1, 1);
    harness.preheat.mockRejectedValueOnce(error);
    await expect(
      getWorkspaceRuntimeCoordinator(harness.runtime).runMcpRuntimeMutation(
        async () => ({ accepted: true }),
      ),
    ).rejects.toBe(error);
  });

  // 【補足】MCP 変更操作自体が例外を投げた場合、その例外はそのまま呼び出し元へ返しつつ、MCP 状態は改めて確認し直して
  // （実際の状態に合わせて）ready に戻すことを確認する。失敗した変更で状態が starting のまま放置されないようにするため。
  it('rechecks MCP readiness after a rejected runtime mutation', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    const error = new Error('restart failed');

    await expect(
      coordinator.runMcpRuntimeMutation(async () => {
        throw error;
      }),
    ).rejects.toBe(error);

    await vi.waitFor(() => {
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'ready',
        revision: 1,
        runtimeEpoch: 1,
      });
    });
    expect(harness.getWorkspaceMcpStatus).toHaveBeenCalledOnce();
  });

  // 【補足】MCP 状態がキャッシュ由来（source='cache'）または古い epoch（0）の場合、それを「完了」と見なさず、
  // 現在の epoch のライブ状態が得られるまでポーリングを続ける（状態取得が 2 回になる）ことを確認する。
  // $source / $runtimeEpoch はテスト名にオブジェクトのプロパティ値を埋め込む it.each の書式。
  it.each([
    { runtimeEpoch: 1, source: 'cache' as const },
    { runtimeEpoch: 0, source: 'live' as const },
  ])(
    'waits for live MCP status after $source epoch $runtimeEpoch',
    async (stale) => {
      const harness = makeRuntime();
      harness.getWorkspaceMcpStatus.mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        ...stale,
        discoveryState: 'completed',
        servers: [],
      });

      const result = await getWorkspaceRuntimeCoordinator(
        harness.runtime,
      ).ensure();

      expect(harness.getWorkspaceMcpStatus).toHaveBeenCalledTimes(2);
      expect(result.capabilities?.mcp).toMatchObject({
        state: 'ready',
        runtimeEpoch: 1,
      });
    },
  );

  // 【補足】1 回目の ensure() の MCP 準備中に設定変更が入った場合、その後の ensure() は古い準備の完了ではなく
  // 最新の revision（1）の準備完了を待ってから返すことを確認する。
  it('waits for the latest MCP revision when ensure overlaps a config change', async () => {
    const harness = makeRuntime();
    let releaseFirstStatus: (() => void) | undefined;
    const firstStatus = new Promise<void>((resolve) => {
      releaseFirstStatus = resolve;
    });
    harness.getWorkspaceMcpStatus.mockImplementationOnce(async () => {
      await firstStatus;
      return {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        runtimeEpoch: 1,
        source: 'live',
        discoveryState: 'completed',
        servers: [],
      };
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    const firstEnsure = coordinator.ensure();
    await vi.waitFor(() => {
      expect(harness.getWorkspaceMcpStatus).toHaveBeenCalledOnce();
    });
    harness.preheat.mockImplementation(async () => {});

    expect(coordinator.reconcileMcpConfiguration()).toBe('reconciling');
    const latestEnsure = coordinator.ensure();
    releaseFirstStatus?.();

    await firstEnsure;
    await expect(latestEnsure).resolves.toMatchObject({
      capabilities: { mcp: { state: 'ready', revision: 1 } },
    });
  });

  // 【補足】探索が未完了（in_progress）でポーリング中の古い準備は、設定変更で revision が進んだ時点で打ち切られ、
  // 次の revision の再読み込みと準備が実行されて ready になることを確認する（古い準備が最大 2 分キューを塞がない）。
  it('abandons stale MCP preparation before running the next revision', async () => {
    const harness = makeRuntime();
    let releaseFirstStatus: (() => void) | undefined;
    const firstStatus = new Promise<void>((resolve) => {
      releaseFirstStatus = resolve;
    });
    harness.getWorkspaceMcpStatus.mockImplementationOnce(async () => {
      await firstStatus;
      return {
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        runtimeEpoch: 1,
        source: 'live',
        discoveryState: 'in_progress',
        servers: [],
      };
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    const firstEnsure = coordinator.ensure();
    await vi.waitFor(() => {
      expect(harness.getWorkspaceMcpStatus).toHaveBeenCalledOnce();
    });

    expect(coordinator.reconcileMcpConfiguration()).toBe('reconciling');
    releaseFirstStatus?.();

    await firstEnsure;
    await vi.waitFor(() => {
      expect(harness.reloadWorkspaceMcp).toHaveBeenCalledOnce();
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'ready',
        revision: 1,
      });
    });
  });

  // 【補足】ドレイン中に要求された MCP 設定変更は 'deferred' で保留され、cancelDrain（削除の取り消し）時に
  // 自動で再実行されて ready になることを確認する（設定変更が失われない）。
  it('replays a live MCP reconciliation after drain rollback', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();
    coordinator.beginDrain();

    expect(coordinator.reconcileMcpConfiguration()).toBe('deferred');
    coordinator.cancelDrain();

    await vi.waitFor(() => {
      expect(harness.reloadWorkspaceMcp).toHaveBeenCalledOnce();
      expect(coordinator.status().capabilities?.mcp).toMatchObject({
        state: 'ready',
        revision: 1,
      });
    });
  });

  // 【補足】ドレインとの競合: 1 つ目の MCP 変更操作の実行中に 2 つ目をキューに積み、その後ドレインを開始すると、
  // 2 つ目は WorkspaceDrainingError で拒否され MCP 状態は stale になる。cancelDrain 後は保留分の再調整が走り、
  // 再読み込み 1 回で ready に修復されることを確認する。
  // `await Promise.resolve()` を数回挟むのは、マイクロタスク（Promise のコールバック）を進めてキュー処理を前進させるため。
  it('repairs a queued MCP mutation rejected by a drain race', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    const mutationStarted = vi.fn();
    const first = coordinator.runMcpRuntimeMutation(async () => {
      mutationStarted();
      await mutationGate;
      return { accepted: true };
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(mutationStarted).toHaveBeenCalledOnce();
    const queued = coordinator.runMcpRuntimeMutation(async () => ({
      accepted: true,
    }));
    let queuedError: unknown;
    const queuedHandled = queued.catch((error: unknown) => {
      queuedError = error;
    });

    coordinator.beginDrain();
    releaseMutation();
    await queuedHandled;
    expect(queuedError).toBeInstanceOf(WorkspaceDrainingError);
    expect(coordinator.status().capabilities?.mcp?.state).toBe('stale');
    coordinator.cancelDrain();
    await first;

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.reloadWorkspaceMcp).toHaveBeenCalledOnce();
    expect(coordinator.status().capabilities?.mcp?.state).toBe('ready');
  });

  // 【補足】MCP 再調整のポーリング中（探索 in_progress）にドレインが始まると、その準備は stale で中断される。
  // cancelDrain 後に再調整がやり直され（再読み込みが計 2 回）、ready になることを確認する。
  it('replays MCP reconciliation interrupted while draining', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();
    harness.getWorkspaceMcpStatus.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: true,
      runtimeEpoch: 1,
      source: 'live',
      discoveryState: 'in_progress',
      servers: [],
    });

    coordinator.reconcileMcpConfiguration();
    await vi.waitFor(() => {
      expect(harness.getWorkspaceMcpStatus).toHaveBeenCalledTimes(2);
    });
    coordinator.beginDrain();
    await vi.waitFor(() => {
      expect(coordinator.status().capabilities?.mcp?.state).toBe('stale');
    });
    coordinator.cancelDrain();

    await vi.waitFor(() => {
      expect(harness.reloadWorkspaceMcp).toHaveBeenCalledTimes(2);
      expect(coordinator.status().capabilities?.mcp?.state).toBe('ready');
    });
  });

  // 【補足】ensure(0)（待ち時間 0 で即座に返る）の後に、キュー上の MCP 準備がドレインによって reject されても、
  // 未処理の Promise 拒否（unhandledRejection）が発生しないことを確認する。
  // Node.js では未処理の拒否がプロセス終了につながりうるため、process.on で一時的に監視している。
  it('handles a queued MCP preparation rejection after ensure returns', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    await coordinator.ensure();
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    const mutation = coordinator.runMcpRuntimeMutation(async () => {
      await mutationGate;
      return { accepted: true };
    });
    await vi.waitFor(() => expect(coordinator.hasActiveWork()).toBe(true));

    await coordinator.ensure(0);
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);
    try {
      coordinator.beginDrain();
      releaseMutation();
      await mutation;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // 【補足】ここからキープアライブ（preheat）の挙動。
  // 数値形式の ensure()（引数なし）は、稼働中でも毎回 preheat を呼んでキープアライブ期間（10 分）を延長することを確認する。
  // 2 回目は Skills が既に ready なので状態確認は 1 回だけ。
  it('renews the warm window on every ensure call', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await coordinator.ensure();
    await coordinator.ensure();

    expect(harness.preheat).toHaveBeenCalledTimes(2);
    expect(harness.preheat).toHaveBeenNthCalledWith(1, {
      keepAliveMs: 600_000,
    });
    expect(harness.preheat).toHaveBeenNthCalledWith(2, {
      keepAliveMs: 600_000,
    });
    expect(harness.getWorkspaceSkillsRuntimeStatus).toHaveBeenCalledOnce();
  });

  // 【補足】オブジェクト形式の ensure({}) は、稼働中なら preheat を省略する（skipKeepAlivePreheat の既定が true）。
  // その場合でも MCP 探索が未開始（not_started）なら initializeWorkspaceMcp を 1 回呼んで準備を進めることを確認する。
  it('skips keep-alive preheat when preparing an already-live runtime', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    harness.getWorkspaceMcpStatus
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        runtimeEpoch: 1,
        source: 'live',
        discoveryState: 'not_started',
        servers: [],
      })
      .mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace',
        initialized: true,
        runtimeEpoch: 1,
        source: 'live',
        discoveryState: 'completed',
        servers: [],
      });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await coordinator.ensure({});

    expect(harness.preheat).not.toHaveBeenCalled();
    expect(harness.initializeWorkspaceMcp).toHaveBeenCalledOnce();
  });

  // 【補足】skipKeepAlivePreheat: true を明示した場合も、稼働中なら preheat しないことを確認する。
  it('skips keep-alive preheat when skipKeepAlivePreheat is true', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await coordinator.ensure({ skipKeepAlivePreheat: true });

    expect(harness.preheat).not.toHaveBeenCalled();
  });

  // 【補足】skipKeepAlivePreheat: false を明示すれば、オブジェクト形式でも稼働中のランタイムに preheat
  // （keepAliveMs=ENSURE_KEEP_ALIVE_MS）を行うことを確認する。
  it('keep-alive preheats a live runtime when skipKeepAlivePreheat is false', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await coordinator.ensure({ skipKeepAlivePreheat: false });

    expect(harness.preheat).toHaveBeenCalledOnce();
    expect(harness.preheat).toHaveBeenCalledWith({
      keepAliveMs: ENSURE_KEEP_ALIVE_MS,
    });
  });

  // 【補足】省略が許されるのは「稼働中」のときだけ。停止中なら ensure({}) でも preheat して起動することを確認する。
  it('keep-alive preheats a cold runtime for object-form ensure({})', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({
      state: 'cold',
      runtimeLive: false,
      runtimeEpoch: 0,
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await coordinator.ensure({});

    expect(harness.preheat).toHaveBeenCalledOnce();
    expect(harness.preheat).toHaveBeenCalledWith({
      keepAliveMs: ENSURE_KEEP_ALIVE_MS,
    });
  });

  // 【補足】EnsureOptions.skipKeepAlivePreheat の JSDoc にある注意点の再現テスト。
  // 既定の channelIdleTimeoutMs=0 では、キープアライブ保持がないと最初の状態取得の時点で子プロセスが回収（reap）される。
  // - skipped: ensure({}) は preheat を省略 → MCP 初期化前に子プロセスが消え、WorkspaceRuntimeInitializationError になる。
  // - held: ensure({ keepAliveMs }) は preheat でキープアライブを張る → 回収されず initializeWorkspaceMcp まで到達する。
  // デーモン起動時に keepAliveMs を渡さなければならない理由を示している。
  it('reaps a live child before MCP init unless ensure arms a keep-alive hold', async () => {
    const makeReapingHarness = () => {
      const harness = makeRuntime();
      harness.setSnapshot({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
      });
      let keepAliveHold = false;
      harness.preheat.mockImplementation(
        async (options?: { keepAliveMs?: number }) => {
          if ((options?.keepAliveMs ?? 0) > 0) {
            keepAliveHold = true;
          }
        },
      );
      harness.getWorkspaceMcpStatus.mockImplementation(async () => {
        // Default channelIdleTimeoutMs=0 reaps on the first workspace-control
        // status read unless a keep-alive hold is armed.
        // 既定の channelIdleTimeoutMs=0 では、キープアライブ保持が設定されていない限り、
        // ワークスペース制御の最初の状態読み取り時に子プロセスが回収される。
        if (!keepAliveHold) {
          harness.setSnapshot({
            state: 'cold',
            runtimeLive: false,
            runtimeEpoch: 1,
          });
        }
        return {
          v: 1,
          workspaceCwd: '/workspace',
          initialized: true,
          runtimeEpoch: 1,
          source: 'live' as const,
          discoveryState:
            keepAliveHold &&
            harness.initializeWorkspaceMcp.mock.calls.length > 0
              ? ('completed' as const)
              : ('not_started' as const),
          servers: [],
        };
      });
      return harness;
    };

    const skipped = makeReapingHarness();
    await expect(
      getWorkspaceRuntimeCoordinator(skipped.runtime).ensure({}),
    ).rejects.toMatchObject({
      name: 'WorkspaceRuntimeInitializationError',
    });
    expect(skipped.preheat).not.toHaveBeenCalled();
    expect(skipped.initializeWorkspaceMcp).not.toHaveBeenCalled();

    const held = makeReapingHarness();
    await getWorkspaceRuntimeCoordinator(held.runtime).ensure({
      keepAliveMs: ENSURE_KEEP_ALIVE_MS,
    });
    expect(held.preheat).toHaveBeenCalledWith({
      keepAliveMs: ENSURE_KEEP_ALIVE_MS,
    });
    expect(held.initializeWorkspaceMcp).toHaveBeenCalledOnce();
  });

  // 【補足】preheat を省略した経路で、判定直後にランタイムが死んだ場合（スナップショットが 1 回目だけ live）、
  // エラーの原因メッセージが「ACP preheat completed …」ではなく「Runtime is not live after skipping keep-alive preheat」になる
  // ことを確認する。実際には preheat していないのに「preheat 完了」と誤解させるエラーを出さないため。
  it('does not claim ACP preheat completed when skip-path runtime dies', async () => {
    const harness = makeRuntime();
    let snapshotCalls = 0;
    Object.assign(harness.bridge, {
      getWorkspaceRuntimeLifecycleSnapshot: () => {
        snapshotCalls += 1;
        return {
          state: 'idle' as const,
          runtimeLive: snapshotCalls === 1,
          runtimeEpoch: 1,
          activeWork: false,
        };
      },
    });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    await expect(
      coordinator.ensure({ skipKeepAlivePreheat: true }),
    ).rejects.toMatchObject({
      name: 'WorkspaceRuntimeInitializationError',
      cause: {
        message: 'Runtime is not live after skipping keep-alive preheat',
      },
    });
    expect(harness.preheat).not.toHaveBeenCalled();
  });

  // 【補足】status() はブリッジのライフサイクル状態（stopping など）をそのまま報告し、独自に状態を作らないこと、
  // hasActiveWork() がブリッジ側の activeWork を反映することを確認する。
  it('reports the bridge lifecycle snapshot without synthesizing state', () => {
    const harness = makeRuntime();
    harness.setSnapshot({
      state: 'stopping',
      runtimeLive: false,
      runtimeEpoch: 4,
      activeWork: true,
    });

    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    expect(coordinator.status()).toMatchObject({
      state: 'stopping',
      runtimeLive: false,
      runtimeEpoch: 4,
    });
    expect(coordinator.hasActiveWork()).toBe(true);
  });

  // 【補足】別の実行エンジン（セッション用）だけが稼働中で、ワークスペース制御チャネル（MCP・Skills・ワークスペースコマンド用）
  // は停止中というケース。ブリッジのスナップショットは runtimeLive: true だが workspaceControl: 'cold' であり、
  // コーディネーターの lifecycle() はこれを「cold・runtimeLive=false」として扱う。
  // otherEngineLive(): その状態のハーネスを作る。preheat するとワークスペース制御が live になり epoch が 2 に進む。
  describe('while only another execution engine is live', () => {
    function otherEngineLive() {
      const harness = makeRuntime();
      harness.setSnapshot({
        state: 'active',
        runtimeLive: true,
        runtimeEpoch: 1,
        activeWork: true,
        workspaceControl: 'cold',
      });
      harness.preheat.mockImplementation(async () => {
        harness.setSnapshot({ runtimeEpoch: 2, workspaceControl: 'live' });
      });
      return harness;
    }

    // 【補足】status() はワークスペース制御側の状態（cold・runtimeLive=false）を報告するが、
    // hasActiveWork() は全エンジン合算のアクティビティ（activeWork=true）を反映することを確認する。
    it('reports the workspace-control runtime with aggregate activity', () => {
      const harness = otherEngineLive();
      const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

      expect(coordinator.status()).toMatchObject({
        state: 'cold',
        runtimeLive: false,
        runtimeEpoch: 1,
      });
      expect(coordinator.hasActiveWork()).toBe(true);
    });

    // 【補足】ワークスペース制御が cold / starting のときのユーザー設定リフレッシュ:
    // 1. ドレイン中は 'deferred'（コマンドは送らない）。
    // 2. cancelDrain で再開すると、稼働中の別エンジン上のセッションへ includeUserSettings 付きリフレッシュを送る
    //    （ただし preheat はしない）。ワークスペース制御は停止中なので Skills は stale のまま、反映要求も保持される。
    // 3. 次の ensure() で preheat（epoch 2）した後、ユーザー設定込みのリフレッシュを再度送り ready になる（計 2 回）。
    it.each(['cold', 'starting'] as const)(
      'refreshes live Managed sessions while control is %s and retains User work',
      async (workspaceControl) => {
        const h = otherEngineLive();
        h.setSnapshot({ workspaceControl });
        const coordinator = getWorkspaceRuntimeCoordinator(h.runtime);
        coordinator.beginDrain();
        expect(
          coordinator.reconcileSkillsConfiguration({ userSettings: true }),
        ).toBe('deferred');
        expect(h.invokeWorkspaceCommand).not.toHaveBeenCalled();
        coordinator.cancelDrain();
        await vi.waitFor(() =>
          expect(h.invokeWorkspaceCommand).toHaveBeenCalledOnce(),
        );
        await vi.waitFor(() =>
          expect(coordinator.status().capabilities?.skills?.state).toBe(
            'stale',
          ),
        );
        expect(h.preheat).not.toHaveBeenCalled();
        expect(h.invokeWorkspaceCommand).toHaveBeenCalledWith(
          'qwen/control/workspace/skills/refresh',
          { cwd: '/workspace', reason: 'all', includeUserSettings: true },
        );
        await expect(coordinator.ensure()).resolves.toMatchObject({
          capabilities: {
            skills: { state: 'ready', revision: 1, runtimeEpoch: 2 },
          },
        });
        expect(h.invokeWorkspaceCommand).toHaveBeenCalledTimes(2);
        expect(h.invokeWorkspaceCommand).toHaveBeenLastCalledWith(
          'qwen/control/workspace/skills/refresh',
          { cwd: '/workspace', reason: 'all', includeUserSettings: true },
        );
      },
    );

    // 【補足】ユーザー設定を含まない再調整は、ワークスペース制御が cold の間は保留され、ensure({}) で preheat
    // （ワークスペース制御は停止中なので省略されない）してから準備し、リフレッシュコマンドなしで ready になることを確認する。
    it('defers Skills reconciliation and preheats before preparing it', async () => {
      const harness = otherEngineLive();
      const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

      expect(coordinator.reconcileSkillsConfiguration()).toBe('deferred');
      await expect(coordinator.ensure({})).resolves.toMatchObject({
        runtimeLive: true,
        runtimeEpoch: 2,
        capabilities: {
          skills: { state: 'ready', revision: 1, runtimeEpoch: 2 },
        },
      });
      expect(harness.preheat).toHaveBeenCalledOnce();
      expect(harness.invokeWorkspaceCommand).not.toHaveBeenCalled();
    });

    // 【補足】ワークスペース制御が starting のときの再調整は保留されつつ再試行対象として記録され、
    // 次の ensure() でリフレッシュを 1 回送って ready になることを確認する。
    it('retries a Skills refresh requested while workspace control starts', async () => {
      const harness = otherEngineLive();
      harness.setSnapshot({ workspaceControl: 'starting' });
      const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

      expect(coordinator.reconcileSkillsConfiguration()).toBe('deferred');
      await expect(coordinator.ensure()).resolves.toMatchObject({
        capabilities: { skills: { state: 'ready', revision: 1 } },
      });
      expect(harness.invokeWorkspaceCommand).toHaveBeenCalledOnce();
    });
  });

  // 【補足】Skills のリフレッシュ実行中も、ランタイムの state はブリッジの値（idle）のまま変えず、
  // 作業中であることは hasActiveWork() = true で表す（serve/workspace-activity.ts の活動判定に使われる）ことを確認する。
  it('does not project queued Skills work into runtime lifecycle', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    let release!: () => void;
    harness.invokeWorkspaceCommand.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              sessionsRefreshed: 0,
              sessionsFailed: 0,
              configsRefreshed: 1,
              configsFailed: 0,
            });
        }),
    );
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.reconcileSkillsConfiguration();
    await vi.waitFor(() =>
      expect(harness.invokeWorkspaceCommand).toHaveBeenCalledOnce(),
    );
    expect(coordinator.status().state).toBe('idle');
    expect(coordinator.hasActiveWork()).toBe(true);

    release();
    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills?.state).toBe('ready'),
    );
  });

  // 【補足】リフレッシュ中にランタイムが停止し、その後の再起動 preheat が永遠に終わらない場合でも、
  // Skills キューの作業が preheat のタイムアウト（60 秒）で解放され（hasActiveWork() = false）、状態が stale になることを確認する。
  // vi.useFakeTimers() で時間を偽装し、advanceTimersByTimeAsync(60_000) で 60 秒を一気に進めている。
  // finally の useRealTimers() で他テストへの影響を戻す。
  it('releases queued Skills work when runtime restart preheat hangs', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeRuntime();
      harness.setSnapshot({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
      });
      harness.invokeWorkspaceCommand.mockImplementationOnce(async () => {
        harness.setSnapshot({ state: 'cold', runtimeLive: false });
        return {
          sessionsRefreshed: 0,
          sessionsFailed: 0,
          configsRefreshed: 1,
          configsFailed: 0,
        };
      });
      harness.preheat.mockImplementationOnce(() => new Promise(() => {}));
      const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

      coordinator.reconcileSkillsConfiguration();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(coordinator.hasActiveWork()).toBe(false);
      expect(coordinator.status().capabilities?.skills?.state).toBe('stale');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ここからドレイン・停止・起動失敗まわり。
  // ドレイン中の ensure() は code=workspace_draining（WorkspaceDrainingError）で拒否され、cancelDrain 後は通常どおり起動できる。
  it('rejects new work while draining and resumes after rollback', async () => {
    const harness = makeRuntime();
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.beginDrain();
    await expect(coordinator.ensure()).rejects.toMatchObject({
      code: 'workspace_draining',
      workspaceCwd: '/workspace',
    });

    coordinator.cancelDrain();
    await expect(coordinator.ensure()).resolves.toMatchObject({
      runtimeLive: true,
    });
  });

  // 【補足】ドレイン中に保留された Skills 再調整が、cancelDrain 時に自動で再実行され ready になることを確認する（MCP 版と対になる）。
  it('replays a deferred reconciliation after drain rollback', async () => {
    const harness = makeRuntime();
    harness.setSnapshot({ state: 'idle', runtimeLive: true, runtimeEpoch: 1 });
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    coordinator.beginDrain();
    expect(coordinator.reconcileSkillsConfiguration()).toBe('deferred');
    coordinator.cancelDrain();

    await vi.waitFor(() =>
      expect(coordinator.status().capabilities?.skills?.state).toBe('ready'),
    );
    expect(harness.invokeWorkspaceCommand).toHaveBeenCalledOnce();
  });

  // 【補足】ensure(10)（待ち時間 10ms）で Skills 準備が間に合わない場合、ensure は失敗せず、runtimeLive: true と
  // skills.state=starting を返す（ランタイム自体は使える）。準備はバックグラウンドで続き、完了後の ensure() では ready になる。
  // 偽タイマーで 10ms 経過を再現している。
  it('returns a live runtime when Skills preparation outlasts ensure', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeRuntime();
      let release!: () => void;
      harness.getWorkspaceSkillsRuntimeStatus.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({
                v: 1,
                workspaceCwd: '/workspace',
                initialized: true,
                runtimeEpoch: 1,
                skills: [],
              });
          }),
      );
      const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

      const ensure = coordinator.ensure(10);
      await vi.advanceTimersByTimeAsync(10);

      await expect(ensure).resolves.toMatchObject({
        runtimeLive: true,
        capabilities: { skills: { state: 'starting' } },
      });
      release();
      await vi.runAllTimersAsync();
      await expect(coordinator.ensure()).resolves.toMatchObject({
        capabilities: { skills: { state: 'ready' } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】Skills 準備中にランタイムが停止した場合は、停止したランタイムを「使える」と返さず
  // WorkspaceRuntimeInitializationError で拒否することを確認する。
  it('rejects ensure when the runtime stops during Skills preparation', async () => {
    const harness = makeRuntime();
    let release!: () => void;
    harness.getWorkspaceSkillsRuntimeStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              v: 1,
              workspaceCwd: '/workspace',
              initialized: true,
              runtimeEpoch: 1,
              skills: [],
            });
        }),
    );
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

    const ensure = coordinator.ensure();
    await vi.waitFor(() =>
      expect(harness.getWorkspaceSkillsRuntimeStatus).toHaveBeenCalledOnce(),
    );
    harness.setSnapshot({ state: 'cold', runtimeLive: false });
    release();

    await expect(ensure).rejects.toBeInstanceOf(
      WorkspaceRuntimeInitializationError,
    );
  });

  // 【補足】ensure() のタイムアウトは「その呼び出し元の待ちを打ち切る」だけで、共有されている実際の起動処理
  // （physicalStart）は中断しないことを確認する。1 回目は 10ms で WorkspaceRuntimeStillStartingError になるが、
  // 2 回目の ensure() は同じ起動処理の完了を受けて成功する（epoch は 1 のまま＝起動し直していない）。
  // `void first.catch(...)` は、後で expect する前に未処理の拒否として報告されるのを防ぐため。
  it('times out one observer without cancelling the shared physical start', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeRuntime();
      let release!: () => void;
      const physicalStart = new Promise<void>((resolve) => {
        release = () => {
          harness.setSnapshot({
            state: 'idle',
            runtimeLive: true,
            runtimeEpoch: 1,
          });
          resolve();
        };
      });
      harness.preheat.mockImplementation(() => physicalStart);
      const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);

      const first = coordinator.ensure(10);
      void first.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      await expect(first).rejects.toBeInstanceOf(
        WorkspaceRuntimeStillStartingError,
      );

      const second = coordinator.ensure(10);
      expect(harness.preheat).toHaveBeenCalledTimes(2);
      release();
      await expect(second).resolves.toMatchObject({
        runtimeLive: true,
        runtimeEpoch: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】preheat（子プロセス起動）の失敗は WorkspaceRuntimeInitializationError に包まれることを確認する。
  it('wraps a failed physical start as an initialization failure', async () => {
    const harness = makeRuntime();
    harness.preheat.mockRejectedValue(new Error('child failed'));

    await expect(
      getWorkspaceRuntimeCoordinator(harness.runtime).ensure(),
    ).rejects.toBeInstanceOf(WorkspaceRuntimeInitializationError);
  });

  // 【補足】preheat 待ちの間にドレインが始まり、その後 preheat が失敗した場合、応答はドレインを優先して
  // workspace_draining になるが、元の失敗は cause として保持される（原因調査の情報を失わない）ことを確認する。
  it('preserves a preheat failure when draining wins the response race', async () => {
    const harness = makeRuntime();
    let rejectPreheat!: (error: Error) => void;
    harness.preheat.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPreheat = reject;
        }),
    );
    const coordinator = getWorkspaceRuntimeCoordinator(harness.runtime);
    const failure = new Error('preheat failed');

    const ensure = coordinator.ensure();
    await vi.waitFor(() => expect(harness.preheat).toHaveBeenCalledOnce());
    coordinator.beginDrain();
    rejectPreheat(failure);

    await expect(ensure).rejects.toMatchObject({
      code: 'workspace_draining',
      cause: failure,
    });
  });

  // 【補足】preheat が成功を返したのにランタイムが稼働していない場合も、成功扱いにせず初期化失敗とすることを確認する。
  it('rejects when preheat resolves without a live runtime', async () => {
    const harness = makeRuntime();
    harness.preheat.mockResolvedValue(undefined);

    await expect(
      getWorkspaceRuntimeCoordinator(harness.runtime).ensure(),
    ).rejects.toBeInstanceOf(WorkspaceRuntimeInitializationError);
  });

  // 【補足】getWorkspaceRuntimeCoordinator は同じランタイムに対して常に同じインスタンスを返す（ランタイムにキャッシュされる）。
  // ランタイムごとに状態（revision やキュー）を 1 つに保つために必要。
  it('stores one coordinator per supported runtime', () => {
    const harness = makeRuntime();

    expect(getWorkspaceRuntimeCoordinator(harness.runtime)).toBe(
      getWorkspaceRuntimeCoordinator(harness.runtime),
    );
  });

  // 【補足】getWorkspaceRuntimeLifecycleSnapshot を持たない古いブリッジ（テスト等で注入されるもの）に対しては、
  // getWorkspaceRuntimeCoordinatorIfSupported が undefined を返してコーディネーターを作らないことを確認する。
  it('does not create a coordinator for an older injected bridge', () => {
    const harness = makeRuntime();
    delete (harness.bridge as Partial<AcpSessionBridge>)
      .getWorkspaceRuntimeLifecycleSnapshot;

    expect(getWorkspaceRuntimeCoordinatorIfSupported(harness.runtime)).toBe(
      undefined,
    );
  });
});

// 【補足】ランタイム停止（beginStop）とワークスペース削除（beginDrain）が重なったときの検証（describe の外にある単独テスト）。
// beginStop が返す完了関数 finish() を呼んでも、並行して始まった削除ドレインを解除してはならない（false を返し受付停止のまま）。
// cancelDrain でドレインを取り消すと ensure() は成功する。停止トークンは既に無効なので、その後の finish() も false。
it('runtime-stop completion cannot clear a concurrent removal drain', async () => {
  const { runtime } = makeRuntime();
  const coordinator = getWorkspaceRuntimeCoordinator(runtime);
  const finish = coordinator.beginStop();
  await expect(coordinator.ensure()).rejects.toBeInstanceOf(
    WorkspaceDrainingError,
  );
  coordinator.beginDrain();
  expect(finish()).toBe(false);
  await expect(coordinator.ensure()).rejects.toBeInstanceOf(
    WorkspaceDrainingError,
  );
  coordinator.cancelDrain();
  await expect(coordinator.ensure()).resolves.toMatchObject({
    runtimeLive: true,
  });
  expect(finish()).toBe(false);
});
