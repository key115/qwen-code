/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./workspace-runtime-stop.ts の registerWorkspaceRuntimeStopRoutes() が登録する
// 「ワークスペースランタイム（ACP 子プロセス群）の明示停止」API のテスト。
// - GET  /workspaces/runtime-stop-options（停止プレビュー一覧）
// - POST /workspaces/:workspace/runtime/stop（プレビューの確認値を送り返して停止）
// 停止を妨げる独立した作業（ACP 接続・メモリ処理・チャネル・音声・スケジュールタスク等）があれば止めないこと、
// 未知・未信頼のセレクターでプライマリへフォールバックしないこと、停止失敗時にガード（coordinator の
// draining 状態や keep-alive 停止）をクリーンアップ完了まで保持することを検証する。
// ブリッジ・レジストリは本物を使わず、setup() 内の偽オブジェクトで状態を自由に操作する。
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  registerWorkspaceRuntimeStopRoutes,
  type WorkspaceRuntimeStopDeps,
} from './workspace-runtime-stop.js';
import { sendBridgeError } from '../server/error-response.js';
import { readWorkspaceActivity } from '../workspace-activity.js';
import type {
  WorkspaceRuntime,
  WorkspaceRegistry,
} from '../workspace-registry.js';
import type { BridgeRuntimeStopResult } from '@qwen-code/acp-bridge/bridgeTypes';
import { getWorkspaceRuntimeCoordinator } from '../workspace-runtime-coordinator.js';
// 【補足】スケジュールタスク（cron）ファイルの読み込み readCronTasks だけを差し替え、他の export は本物を残す。
// importOriginal() で元モジュールを取り込み、スプレッド構文で上書きする vitest の部分モックの定型。
// 既定では「タスクなし」を返し、各テストで mockResolvedValue / mockRejectedValue により挙動を変える。
vi.mock(
  '@qwen-code/qwen-code-core/services/cronTasksFile.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/cronTasksFile.js')
    >()),
    readCronTasks: vi.fn(async () => []),
  }),
);
beforeEach(() => {
  vi.mocked(readCronTasks).mockResolvedValue([]);
});
// 【補足】停止要求の本文。プレビューで得られる値（チャネル ID・runtimeEpoch・stopToken・影響セッション）を
// そのまま送り返す想定で、setup() のスナップショットと一致させてある。1 つでも食い違うと停止されない。
const confirmation = {
  confirmInterruptions: true,
  expectedChannelId: 'child',
  expectedRuntimeEpoch: 2,
  expectedStopToken: 'token',
  expectedSessionIds: ['s1'],
};
// 【補足】テストごとに独立したハーネスを作る。
// - snapshot: ブリッジの停止プレビュー用スナップショット（実行中プロンプトを持つセッション s1 が 1 つ）
// - stop: stopWorkspaceRuntime の偽実装。呼ばれると「停止完了（stopped/released）」の Promise を返し、
//   同じ Promise を completion（クリーンアップ完了通知）としても公開する
// - runtime / entry / registry: 'selected' という ID だけを解決できる最小限のレジストリ
// - deps: 停止機能が利用可能・ブリッジを所有・アクティビティは実際の readWorkspaceActivity() で算出、
//   keep-alive の停止/再開は vi.fn() で呼び出しを記録する
// 戻り値のオブジェクトを各テストで書き換え、ブロック理由や失敗パターンを作り出す。
function setup() {
  const snapshot = {
    channelId: 'child',
    runtimeEpoch: 2,
    stopToken: 'token',
    sessions: [
      {
        sessionId: 's1',
        hasActivePrompt: true,
        queuedPrompts: 0,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ],
    blockedReasons: [] as string[],
    lastStop: undefined as BridgeRuntimeStopResult | undefined,
  };
  let completion: Promise<BridgeRuntimeStopResult> | undefined;
  const stop = vi.fn((): Promise<BridgeRuntimeStopResult> => {
    completion = Promise.resolve({
      channelId: 'child',
      runtimeEpoch: 2,
      channels: [{ channelId: 'child', runtimeEpoch: 2 }],
      stopToken: 'token',
      state: 'stopped',
      stopped: true,
      released: true,
      affectedSessionIds: ['s1'],
      closedSessionIds: ['s1'],
      interruptedSessionIds: ['s1'],
      remainingSessionIds: [],
    });
    return completion;
  });
  const runtime = {
    workspaceId: 'selected',
    workspaceCwd: '/selected',
    sessionRuntimeBaseDir: '/runtime',
    trusted: true,
    primary: false,
    bridge: {
      sessionCount: 1,
      activePromptCount: 1,
      getRuntimeStopSnapshot: () => snapshot,
      getRuntimeStopCompletion: () => completion,
      stopWorkspaceRuntime: stop,
      getWorkspaceRuntimeLifecycleSnapshot: () => ({
        state: 'busy',
        runtimeLive: true,
        runtimeEpoch: 2,
        activeWork: true,
      }),
    },
  } as unknown as WorkspaceRuntime;
  const entry = {
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    state: 'active',
    current: { runtime, guard: { closed: false } },
  };
  const registry = {
    getEntryByWorkspaceId: (id: string) =>
      id === 'selected' ? entry : undefined,
    listManaged: () => [runtime],
  } as unknown as WorkspaceRegistry;
  const deps: WorkspaceRuntimeStopDeps = {
    workspaceRegistry: registry,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) => req.body as Record<string, unknown>,
    sendBridgeError,
    available: () => true,
    ownsBridge: () => true,
    getCapacity: () => ({ committedAcpChildren: 1, maxConcurrentChildren: 1 }),
    getActivity: () => readWorkspaceActivity(runtime),
    scheduledWorkActive: () => false,
    stopKeepalive: vi.fn(),
    startKeepalive: vi.fn(),
  };
  const app = express();
  app.use(express.json());
  registerWorkspaceRuntimeStopRoutes(app, deps);
  return { app, deps, runtime, entry, snapshot, stop };
}
describe('workspace runtime stop routes', () => {
  // 【補足】プレビュー一覧（GET）は読み取り専用で、通常のロード済みセッションはブロック理由にならず
  // canStop: true になること、また一覧取得だけで停止や keep-alive 停止が起きないことを検証する。
  it('lists ordinary loaded sessions without starting or stopping the runtime', async () => {
    const h = setup();
    const response = await request(h.app).get(
      '/workspaces/runtime-stop-options',
    );
    expect(response.status).toBe(200);
    expect(response.body.workspaces[0].blockedReasons).toEqual([]);
    expect(response.body.workspaces[0]).toMatchObject({
      workspaceId: 'selected',
      canStop: true,
      sessions: [{ sessionId: 's1', hasActivePrompt: true }],
    });
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.deps.stopKeepalive).not.toHaveBeenCalled();
  });
  // 【補足】確認値が欠けた（空の）本文は 400 で拒否され、停止処理に入らないことを検証する。
  it('requires explicit complete confirmation', async () => {
    const h = setup();
    expect(
      (await request(h.app).post('/workspaces/selected/runtime/stop').send({}))
        .status,
    ).toBe(400);
    expect(h.stop).not.toHaveBeenCalled();
  });
  // 【補足】正常系。選択ランタイムの stopWorkspaceRuntime が確認値どおりに 1 回だけ呼ばれ、
  // そのランタイムの keep-alive を停止→（クリーンアップ完了後に、まだ現行ランタイムなので）再開することを検証する。
  // 他ワークスペースの keep-alive には触れない（引数が h.runtime であること）。
  it('stops only the selected runtime and restores only its own scheduler gate', async () => {
    const h = setup();
    const response = await request(h.app)
      .post('/workspaces/selected/runtime/stop')
      .send(confirmation);
    expect(response.status).toBe(200);
    expect(response.body.released).toBe(true);
    expect(h.stop).toHaveBeenCalledExactlyOnceWith(confirmation);
    expect(h.deps.stopKeepalive).toHaveBeenCalledExactlyOnceWith(h.runtime);
    expect(h.deps.startKeepalive).toHaveBeenCalledExactlyOnceWith(h.runtime);
  });
  // 【補足】it.each でアクティビティ種別ごとに同じテストを回す。セッション以外の独立した作業
  // （ACP 接続・メモリ処理・チャネルワーカー・音声セッション・開始待ちセッション）が 1 件でもあれば
  // 409 で停止をブロックし、プレビューの blockedReasons にその種別名が入ることを検証する。
  // `as const` で配列要素をリテラル型にし、`[field]: 1` の計算プロパティ名を型安全にしている。
  it.each([
    'acpConnections',
    'memoryTasks',
    'channelWorkers',
    'voiceSessions',
    'pendingSessionStarts',
  ] as const)(
    'blocks independent %s without closing sessions',
    async (field) => {
      const h = setup();
      h.deps.getActivity = () => ({
        ...readWorkspaceActivity(h.runtime),
        [field]: 1,
      });
      const response = await request(h.app)
        .post('/workspaces/selected/runtime/stop')
        .send(confirmation);
      expect(response.status).toBe(409);
      expect(response.body.preview.blockedReasons).toContain(field);
      expect(h.stop).not.toHaveBeenCalled();
    },
  );
  // 【補足】スケジュールタスクファイルが読めない場合は「タスクがあるかもしれない」として
  // 'scheduled_tasks_unknown' でブロックする（fail closed: 不明なときは安全側に倒す）ことを検証する。
  it('fails closed when scheduled tasks cannot be read', async () => {
    const h = setup();
    vi.mocked(readCronTasks).mockRejectedValue(new Error('unreadable'));
    const response = await request(h.app)
      .post('/workspaces/selected/runtime/stop')
      .send(confirmation);
    expect(response.body.preview.blockedReasons).toContain(
      'scheduled_tasks_unknown',
    );
    expect(h.stop).not.toHaveBeenCalled();
  });
  // 【補足】未知のワークスペースセレクターは 400 で拒否し、プライマリを停止しないことを検証する。
  it('never falls back to primary for an unknown selector', async () => {
    const h = setup();
    const response = await request(h.app)
      .post('/workspaces/missing/runtime/stop')
      .send(confirmation);
    expect(response.status).toBe(400);
    expect(h.stop).not.toHaveBeenCalled();
  });
  // 【補足】非同期のタスク読み込み（await）の最中にワークスペースが削除（state='removed'）された場合、
  // 読み込み後に世代を再確認して 409 を返し、古い世代のランタイムを停止しないことを検証する（競合状態対策）。
  it('rechecks a removed generation after async task inspection', async () => {
    const h = setup();
    vi.mocked(readCronTasks).mockImplementation(async () => {
      h.entry.state = 'removed';
      return [];
    });
    expect(
      (
        await request(h.app)
          .post('/workspaces/selected/runtime/stop')
          .send(confirmation)
      ).status,
    ).toBe(409);
    expect(h.stop).not.toHaveBeenCalled();
  });
  // 【補足】未信頼（trusted=false）のランタイムは 403 で拒否されることを検証する。
  // Object.defineProperty で読み取り専用扱いのプロパティを強制的に上書きしている。
  it('rejects untrusted selected runtimes', async () => {
    const h = setup();
    Object.defineProperty(h.runtime, 'trusted', { value: false });
    expect(
      (
        await request(h.app)
          .post('/workspaces/selected/runtime/stop')
          .send(confirmation)
      ).status,
    ).toBe(403);
    expect(h.stop).not.toHaveBeenCalled();
  });
  // 【補足】冪等性の検証。同じ確認値による停止結果（lastStop）が既にあれば、その結果を 200 で返すだけで
  // 停止や keep-alive 停止を繰り返さないこと（クライアントの再送・リトライで二重停止しない）。
  it('observes the previous receipt without repeating a stop', async () => {
    const h = setup();
    h.snapshot.lastStop = await h.stop();
    h.stop.mockClear();
    const response = await request(h.app)
      .post('/workspaces/selected/runtime/stop')
      .send(confirmation);
    expect(response.status).toBe(200);
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.deps.stopKeepalive).not.toHaveBeenCalled();
  });
  // 【補足】クリーンアップ完了通知（getRuntimeStopCompletion）を持たない古いブリッジは、一覧で 'unsupported'
  // として表示され、停止要求は 501（未対応）で拒否されることを検証する。
  // 完了を確認できないとガードをいつ解除してよいか判断できないため。
  it('does not accept a bridge without separate cleanup completion', async () => {
    const h = setup();
    delete h.runtime.bridge.getRuntimeStopCompletion;
    const listed = await request(h.app).get('/workspaces/runtime-stop-options');
    expect(listed.body.workspaces[0].blockedReasons).toContain('unsupported');
    const response = await request(h.app)
      .post('/workspaces/selected/runtime/stop')
      .send(confirmation);
    expect(response.status).toBe(501);
    expect(h.stop).not.toHaveBeenCalled();
  });
  // 【補足】停止要求は受理されたが結果が failed（未解放）で、クリーンアップ完了の証拠（completion）も無い場合、
  // 503 を返し、keep-alive を再開せず、coordinator も draining のまま（ensure() が workspace_draining で失敗）
  // になることを検証する。状態が不確かなまま新しい作業を始めさせないための安全策。
  it('keeps guards when an accepted stop has no cleanup completion proof', async () => {
    const h = setup();
    const failed: BridgeRuntimeStopResult = {
      ...(await h.stop()),
      state: 'failed',
      stopped: false,
      released: false,
    };
    h.stop.mockClear();
    h.stop.mockResolvedValue(failed);
    h.runtime.bridge.getRuntimeStopCompletion = () => undefined;
    const coordinator = getWorkspaceRuntimeCoordinator(h.runtime);
    const response = await request(h.app)
      .post('/workspaces/selected/runtime/stop')
      .send(confirmation);
    expect(response.status).toBe(503);
    expect(h.deps.startKeepalive).not.toHaveBeenCalled();
    await expect(coordinator.ensure()).rejects.toMatchObject({
      code: 'workspace_draining',
    });
  });
  // 【補足】停止が failed で返っても、クリーンアップ完了（completion）が後から届くまではガードを保持し、
  // 完了後の扱いがワークスペースの状態によって変わることを検証する。手順:
  // 1. stop は failed を返し、completion は手動で resolve するまで保留（release を後で呼ぶ）
  // 2. 応答は 503 workspace_runtime_stop_failed。この時点では keep-alive 再開なし・coordinator は draining
  // 3. state に応じてワークスペースを removed / untrusted / draining に変えてから completion を resolve
  // 4. 'active' のときだけ keep-alive を再開し coordinator.ensure() も成功する。それ以外は再開しない
  // `let release!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it.each(['active', 'removed', 'untrusted', 'draining'])(
    'retains coordinator and keepalive guards after failure until cleanup (%s)',
    async (state) => {
      const h = setup();
      const failed: BridgeRuntimeStopResult = {
        ...(await h.stop()),
        state: 'failed',
        stopped: false,
        released: false,
      };
      h.stop.mockClear();
      h.stop.mockResolvedValue(failed);
      h.runtime.bridge.preheat = vi.fn(async () => {});
      let release!: (value: BridgeRuntimeStopResult) => void;
      const completion = new Promise<BridgeRuntimeStopResult>((resolve) => {
        release = resolve;
      });
      h.runtime.bridge.getRuntimeStopCompletion = () => completion;
      const coordinator = getWorkspaceRuntimeCoordinator(h.runtime);
      const response = await request(h.app)
        .post('/workspaces/selected/runtime/stop')
        .send(confirmation);
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({
        code: 'workspace_runtime_stop_failed',
        released: false,
        committedAcpChildren: 1,
      });
      expect(h.deps.startKeepalive).not.toHaveBeenCalled();
      await expect(coordinator.ensure()).rejects.toMatchObject({
        code: 'workspace_draining',
      });
      if (state === 'removed') h.entry.state = 'removed';
      if (state === 'untrusted')
        Object.defineProperty(h.runtime, 'trusted', { value: false });
      if (state === 'draining') coordinator.beginDrain();
      release({ ...failed, state: 'stopped', stopped: true, released: true });
      await completion;
      if (state === 'active') {
        expect(h.deps.startKeepalive).toHaveBeenCalledExactlyOnceWith(
          h.runtime,
        );
        await expect(coordinator.ensure()).resolves.toMatchObject({
          runtimeLive: true,
        });
      } else {
        expect(h.deps.startKeepalive).not.toHaveBeenCalled();
      }
      if (state === 'draining')
        await expect(coordinator.ensure()).rejects.toMatchObject({
          code: 'workspace_draining',
        });
      expect(h.stop).toHaveBeenCalledOnce();
    },
  );
});

// 【補足】旧形式の条件付き cron タスク（condition: 'files_changed'）は実行されないため、
// 有効タスク数に数えず（enabledTaskCount=0）、停止もブロックしないことを検証する。
// describe の外に置かれているが、ファイル先頭の beforeEach と vi.mock は同様に適用される。
it('legacy conditional cron cannot run or block explicit stop', async () => {
  vi.mocked(readCronTasks).mockResolvedValue([
    {
      id: 'legacy',
      cron: '* * * * *',
      prompt: 'old',
      recurring: true,
      createdAt: 1,
      lastFiredAt: null,
      enabled: true,
      condition: 'files_changed',
    } as unknown as Awaited<ReturnType<typeof readCronTasks>>[number],
  ]);
  const h = setup();
  const listed = await request(h.app).get('/workspaces/runtime-stop-options');
  const stopped = await request(h.app)
    .post('/workspaces/selected/runtime/stop')
    .send(confirmation);
  expect(listed.body.workspaces[0].enabledTaskCount).toBe(0);
  expect(listed.body.workspaces[0].canStop).toBe(true);
  expect(stopped.status).toBe(200);
});
