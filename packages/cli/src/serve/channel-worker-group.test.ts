/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-worker-group.ts の createChannelWorkerGroup() の単体テスト。
// ChannelWorkerGroup は「ワークスペース（作業ディレクトリ）ごとに 1 つのチャネルワーカー子プロセス」を
// ChannelWorkerSupervisor 経由で束ねる層で、ここでは次を検証する:
//   - 同時に管理できるワークスペース数の上限（25）の判定（起動時・reconcile 時・ロールバック失敗時）
//   - TLS 証明書パスや環境変数オーバーレイ（workerBaseEnv）を各 supervisor に正しく渡すこと
//   - 配信（deliverChannelMessage）・Webhook 投入をチャネルを所有するワークスペースのワーカーへ振り分けること
//   - drain（退避）・removeWorkspace・restoreWorkspace のライフサイクル
//   - reconcile（構成差し替え）の差分適用・同時実行の合流・失敗時のロールバック
//   - 古い世代（generation）のワーカーからのコールバックを無視すること
// 実際の子プロセスは起動せず、createSupervisor に vi.fn() で作った偽 supervisor を注入して呼び出しを記録する。
// 本番では run-qwen-serve.ts → channel-worker-manager.ts 経由でこのグループが生成される。
import { describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_LOOP_MCP_SERVER_NAME,
  type ChannelWebhookTask,
} from '@qwen-code/channel-base';
import { createChannelWorkerGroup } from './channel-worker-group.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import type {
  ChannelWorkerSnapshot,
  ChannelWorkerSupervisor,
  CreateChannelWorkerSupervisorOptions,
} from './channel-worker-supervisor.js';
import {
  ChannelWorkerStartupError,
  ChannelWorkerStopError,
} from './channel-worker-supervisor.js';
import type { ChannelWorkspaceGroup } from './channel-workspace-grouping.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from './workspace-registry.js';
import type { ChannelDeliveryRequest } from '../runtime/channel-delivery-ipc.js';

// 【補足】テストで使う 2 つのワークスペースのパス。PRIMARY はデーモン起動時のメイン（primary）ワークスペース、
// SECONDARY は後から追加された非 primary のワークスペースを表す。
const PRIMARY = '/ws/primary';
const SECONDARY = '/ws/secondary';

// 【補足】WorkspaceRuntime（ワークスペース 1 つ分の実行環境）の偽物を作るヘルパー。
// effectiveEnv を渡すと「runtime-overlay」モード（ワークスペース固有の環境変数を上書き適用）、
// 渡さなければ「parent-process」モード（デーモン自身の環境変数をそのまま使う）になる。
// `as unknown as WorkspaceRuntime` は、テストに必要なフィールドだけを持つオブジェクトを
// 型チェックを通して本物の型として扱うための二段キャスト（Java の強制キャストに近いが実行時検査はない）。
function fakeRuntime(
  cwd: string,
  primary: boolean,
  effectiveEnv?: Record<string, string | undefined>,
): WorkspaceRuntime {
  return {
    workspaceId: `id:${cwd}`,
    workspaceCwd: cwd,
    primary,
    trusted: true,
    env: effectiveEnv
      ? {
          mode: 'runtime-overlay',
          overlayKeys: Object.keys(effectiveEnv),
          effectiveEnv,
        }
      : { mode: 'parent-process', overlayKeys: [] },
  } as unknown as WorkspaceRuntime;
}

// 【補足】WorkspaceRegistry（登録済みワークスペースの一覧・検索・drain 管理）の偽物。
// 渡された runtimes 配列を参照するだけなので、テスト中に配列を書き換える（splice）と
// 「ワークスペースが再登録されて環境が変わった」状況を再現できる。drain 系は vi.fn() で常に成功扱い。
function fakeRegistry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return {
    primary: runtimes.find((runtime) => runtime.primary)!,
    list: () => runtimes,
    listManaged: () => runtimes,
    add: vi.fn(),
    getByWorkspaceCwd: (cwd: string) =>
      runtimes.find((runtime) => runtime.workspaceCwd === cwd),
    getByWorkspaceId: (id: string) =>
      runtimes.find((runtime) => runtime.workspaceId === id),
    getManagedByWorkspaceCwd: (cwd: string) =>
      runtimes.find((runtime) => runtime.workspaceCwd === cwd),
    getManagedByWorkspaceId: (id: string) =>
      runtimes.find((runtime) => runtime.workspaceId === id),
    resolveWorkspaceCwd: (cwd: string | undefined) =>
      cwd === undefined
        ? runtimes.find((runtime) => runtime.primary)
        : runtimes.find((runtime) => runtime.workspaceCwd === cwd),
    resolveLiveSessionOwner: () => ({ kind: 'not_found' }),
    beginDrain: vi.fn(() => true),
    cancelDrain: vi.fn(),
    completeDrain: vi.fn(),
  } as unknown as WorkspaceRegistry;
}

// 【補足】ChannelWorkerSnapshot（ワーカーの状態）を既定値「有効・running・チャネルなし」で作り、
// overrides で一部だけ上書きするヘルパー。Partial<T> は「T の全プロパティを省略可能にした型」。
function snapshot(
  overrides: Partial<ChannelWorkerSnapshot>,
): ChannelWorkerSnapshot {
  return {
    enabled: true,
    state: 'running',
    channels: [],
    ...overrides,
  };
}

// 【補足】偽 supervisor 1 つ分の記録。opts は createSupervisor に渡されたオプション（どのワークスペース・
// どのチャネル選択で作られたか）、supervisor は各メソッドが vi.fn() になった偽物で、呼び出し回数を検証できる。
interface RecordedSupervisor {
  opts: CreateChannelWorkerSupervisorOptions;
  supervisor: ChannelWorkerSupervisor & {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    restart: ReturnType<typeof vi.fn>;
    killAllSync: ReturnType<typeof vi.fn>;
    deliverChannelMessage: ReturnType<typeof vi.fn>;
    enqueueWebhookTask: ReturnType<typeof vi.fn>;
  };
}

// 【補足】偽 supervisor のファクトリーを作る。グループが supervisor を作るたびに recorded へ追記するので、
// recorded[0], recorded[1], ... が「作成された順の supervisor」になる（reconcile で差し替えると末尾に増える）。
// 既定では start/stop は即成功、配信・Webhook は 'unused' で失敗する（呼ばれるはずのないテストで誤って
// 呼ばれたら気付けるように）。個々のテストで mockResolvedValueOnce 等により挙動を上書きする。
function makeCreateSupervisor(
  snapshotFor: (workspace: string) => ChannelWorkerSnapshot,
) {
  const recorded: RecordedSupervisor[] = [];
  const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
    const supervisor = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      restart: vi.fn(async () => snapshotFor(opts.workspace)),
      killAllSync: vi.fn(),
      snapshot: () => snapshotFor(opts.workspace),
      deliverChannelMessage: vi.fn().mockRejectedValue(new Error('unused')),
      enqueueWebhookTask: vi.fn().mockRejectedValue(new Error('unused')),
    };
    recorded.push({ opts, supervisor });
    return supervisor;
  };
  return { createSupervisor, recorded };
}

// 【補足】全 supervisor に共通で渡す設定（CLI 本体のパス、子プロセスが接続するデーモンの URL とトークン）。
const shared = {
  cliEntryPath: '/cli.js',
  daemonUrl: 'http://127.0.0.1:1234',
  daemonToken: 'tok',
};

// 【補足】チャネル 'b' 宛ての Webhook タスク（例: GitHub CI 失敗通知）。チャネル名でどのワーカーに渡すかが決まる。
const webhookTask: ChannelWebhookTask = {
  channelName: 'b',
  source: 'github-ci',
  eventType: 'check_failed',
  targetRef: 'default',
  title: 'CI failed',
  payload: { runId: 123 },
};

// 【補足】チャネル 'b' のチャット 'group-1' へテキストを送る配信リクエスト。
const deliveryRequest: ChannelDeliveryRequest = {
  deliveryId: 'delivery-1',
  channelName: 'b',
  target: { type: 'chat', id: 'group-1' },
  text: 'inspection result',
};

describe('createChannelWorkerGroup', () => {
  // 【補足】初期構成で 26 ワークスペースを渡すと、上限（25）超過として生成自体が例外になり、
  // supervisor（＝子プロセス）を 1 つも作らないことを確認する。途中まで作ってから失敗すると
  // 子プロセスが取り残されるため、作成前に判定することが重要。
  it('rejects 26 initial owners before constructing a supervisor', () => {
    const groups = Array.from({ length: 26 }, (_, index) => ({
      workspaceCwd: `/ws/${index}`,
      selection: { mode: 'names' as const, names: [`bot-${index}`] },
    }));
    const createSupervisor = vi.fn();
    expect(() =>
      createChannelWorkerGroup({
        groups,
        registry: fakeRegistry(
          groups.map((group, index) =>
            fakeRuntime(group.workspaceCwd, index === 0),
          ),
        ),
        createSupervisor,
        shared,
      }),
    ).toThrow(/at most 25/);
    expect(createSupervisor).not.toHaveBeenCalled();
  });

  // 【補足】上限ちょうど（25）で動いている状態で、1 つ外して 1 つ足す構成（/ws/1..25）へ一度に reconcile すると、
  // 「既存 25 + 新規 1 = 26」と数えられて拒否され、既存ワーカーは 1 つも止められないことを確認する。
  // 先に /ws/0 を外す reconcile（/ws/1..24）をしてから /ws/25 を足せば成功する。
  // 一時的にでも 26 個のワーカーが並存しうる差し替えを許さない、という保守的な数え方の検証。
  it('requires releasing an old owner before replacing it at capacity', async () => {
    const groups = Array.from({ length: 26 }, (_, index) => ({
      workspaceCwd: `/ws/${index}`,
      selection: { mode: 'names' as const, names: [`bot-${index}`] },
    }));
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: groups.slice(0, 25),
      registry: fakeRegistry(
        groups.map((entry, index) =>
          fakeRuntime(entry.workspaceCwd, index === 0),
        ),
      ),
      createSupervisor,
      shared,
    });
    await group.start();
    await expect(group.reconcile(groups.slice(1))).rejects.toMatchObject({
      code: 'channel_control_workspace_limit_reached',
    });
    expect(recorded).toHaveLength(25);
    expect(
      recorded.every((entry) => entry.supervisor.stop.mock.calls.length === 0),
    ).toBe(true);
    await group.reconcile(groups.slice(1, 25));
    await group.reconcile(groups.slice(1));
    expect(recorded).toHaveLength(26);
    expect(group.snapshots()).toHaveLength(25);
    await group.stop();
  });

  // 【補足】/ws/24 を追加する reconcile で、新ワーカーの起動も停止も失敗するように仕込む。
  // 停止できなかったワーカーはプロセスが残っている可能性があるため entries に残され（rolledBack: false）、
  // スナップショットは 25 件になる。その状態で別の /ws/25 を足そうとすると、残った /ws/24 も数に含めて
  // 上限超過になることを確認する（停止未確認のワーカーを数え漏らすと上限を超えて子プロセスが増えるため）。
  // 最後は killAllSync で同期的に後始末する。
  it('counts an owner retained after failed candidate rollback', async () => {
    const groups = Array.from({ length: 26 }, (_, index) => ({
      workspaceCwd: `/ws/${index}`,
      selection: { mode: 'names' as const, names: [`bot-${index}`] },
    }));
    const factory = makeCreateSupervisor(() => snapshot({}));
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      const supervisor = factory.createSupervisor(opts);
      if (opts.workspace === '/ws/24') {
        supervisor.start.mockRejectedValue(new Error('candidate failed'));
        supervisor.stop.mockRejectedValue(new Error('still alive'));
      }
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: groups.slice(0, 24),
      registry: fakeRegistry(
        groups.map((entry, index) =>
          fakeRuntime(entry.workspaceCwd, index === 0),
        ),
      ),
      createSupervisor,
      shared,
    });
    await group.start();
    await expect(group.reconcile(groups.slice(0, 25))).rejects.toMatchObject({
      rolledBack: false,
    });
    expect(group.snapshots()).toHaveLength(25);
    await expect(
      group.reconcile([...groups.slice(0, 24), groups[25]!]),
    ).rejects.toMatchObject({
      code: 'channel_control_workspace_limit_reached',
    });
    expect(factory.recorded).toHaveLength(25);
    group.killAllSync();
  });

  // 【補足】removeWorkspace('/ws/0')（permanent なし＝一時的な除去）の後も、/ws/0 は「後で復元される予定の所有者」として
  // 上限の計算に含まれることを確認する（/ws/1..25 への reconcile は 26 件扱いで拒否）。
  // また restore 後に forceWorkspaceCwd: '/ws/1' で reconcile すると、対象は /ws/1 だけに絞られ（他の 25 件の
  // 目標は無視される）、上限に引っかからずに成功することも確認する。
  it('counts recovery owners after temporary removal and filters partial reload targets', async () => {
    const groups = Array.from({ length: 26 }, (_, index) => ({
      workspaceCwd: `/ws/${index}`,
      selection: { mode: 'names' as const, names: [`bot-${index}`] },
    }));
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: groups.slice(0, 25),
      registry: fakeRegistry(
        groups.map((entry, index) =>
          fakeRuntime(entry.workspaceCwd, index === 0),
        ),
      ),
      createSupervisor,
      shared,
    });
    await group.start();
    await group.removeWorkspace('/ws/0');
    await expect(group.reconcile(groups.slice(1))).rejects.toMatchObject({
      code: 'channel_control_workspace_limit_reached',
    });
    expect(recorded).toHaveLength(25);
    await group.restoreWorkspace('/ws/0');
    await group.reconcile(groups, { forceWorkspaceCwd: '/ws/1' });
    expect(group.snapshots()).toHaveLength(25);
    await group.stop();
  });

  // 【補足】デーモンが TLS（HTTPS）で待ち受けている場合、子プロセスがデーモンの自己署名証明書を信頼できるよう
  // CA 証明書のパスを supervisor の tlsCaCertPath に引き渡すことを確認する。
  it('passes workerTlsCaCertPath through to every supervisor', () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared: { ...shared, workerTlsCaCertPath: '/certs/daemon.pem' },
    });

    expect(recorded[0]!.opts.tlsCaCertPath).toBe('/certs/daemon.pem');
  });

  // 【補足】TLS でないデーモンでは tlsCaCertPath を設定しない（undefined）ことを確認する。
  it('omits tlsCaCertPath when the daemon does not serve TLS', () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    expect(recorded[0]!.opts.tlsCaCertPath).toBeUndefined();
  });

  // 【補足】チャネルワーカーは「channel loop」用の MCP サーバーを、エージェントのセッションへ動的に追加する。
  // このテストでは次を確認する:
  //   1. registerChannelLoopMcp が、ワーカーの属するワークスペース（SECONDARY）の bridge に対して
  //      addSessionRuntimeMcpServer を正しいセッション ID・サーバー名・所有者 ID（worker-old）で呼ぶこと。
  //      設定 `{ type: 'sdk', __clientMcpOverWs: true }` は、MCP の通信を WebSocket 経由でクライアント側
  //      （ここではワーカー）へ転送する方式を意味する。
  //   2. ClientMcpSenderRegistry に送信関数が登録され、MCP リクエスト（tools/list）がワーカーの送信関数へ届くこと。
  //   3. 後から別の所有者（worker-new）が同じセッションに登録し直した後で、古い所有者（worker-old）の
  //      unregister が来ても、新しい所有者の登録を消さないこと（owner-safe cleanup）。
  //      ワーカー再起動の前後で古い側の後始末が遅れて届く競合を想定している。
  it('wires loop MCP to the exact workspace session with owner-safe cleanup', async () => {
    const addSessionRuntimeMcpServer = vi.fn(async () => ({ toolCount: 3 }));
    const removeSessionRuntimeMcpServer = vi.fn(async () => ({}));
    const clientMcpSenderRegistry = new ClientMcpSenderRegistry();
    const secondary = {
      ...fakeRuntime(SECONDARY, false),
      bridge: {
        addSessionRuntimeMcpServer,
        removeSessionRuntimeMcpServer,
      },
      clientMcpSenderRegistry,
    } as unknown as WorkspaceRuntime;
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true), secondary]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    createChannelWorkerGroup({
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['b'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });
    const oldSender = vi.fn(async (payload: unknown) => payload);

    await recorded[0]!.opts.registerChannelLoopMcp?.({
      sessionId: 'session-1',
      ownerId: 'worker-old',
      sendMessage: oldSender,
    });

    expect(addSessionRuntimeMcpServer).toHaveBeenCalledWith(
      'session-1',
      CHANNEL_LOOP_MCP_SERVER_NAME,
      {
        type: 'sdk',
        __clientMcpOverWs: true,
      },
      'worker-old',
    );
    const reverseSender = clientMcpSenderRegistry.lookup(
      CHANNEL_LOOP_MCP_SERVER_NAME,
    );
    await expect(
      reverseSender?.(
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { sessionId: 'session-1' },
      ),
    ).resolves.toMatchObject({ method: 'tools/list' });
    expect(oldSender).toHaveBeenCalledOnce();

    const newSender = vi.fn(async () => ({ owner: 'new' }));
    clientMcpSenderRegistry.setSession(
      CHANNEL_LOOP_MCP_SERVER_NAME,
      'session-1',
      newSender,
      'worker-new',
    );
    await recorded[0]!.opts.unregisterChannelLoopMcp?.(
      'session-1',
      'worker-old',
    );

    expect(removeSessionRuntimeMcpServer).not.toHaveBeenCalled();
    await expect(
      clientMcpSenderRegistry.lookup(CHANNEL_LOOP_MCP_SERVER_NAME)?.(
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { sessionId: 'session-1' },
      ),
    ).resolves.toEqual({ owner: 'new' });
  });

  // 【補足】両方のワークスペースが同名チャネル 'b' を持つとき、配信先ワークスペースを SECONDARY と指定すれば
  // SECONDARY のワーカー（recorded[1]）だけに届き、PRIMARY 側には送られないことを確認する。
  it('routes delivery to the exact workspace owner', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['b'] } },
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['b'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[1]!.supervisor.deliverChannelMessage.mockResolvedValueOnce({
      delivered: true,
    });

    await expect(
      group.deliverChannelMessage(deliveryRequest, SECONDARY),
    ).resolves.toEqual({ delivered: true });
    expect(
      recorded[0]!.supervisor.deliverChannelMessage,
    ).not.toHaveBeenCalled();
    expect(recorded[1]!.supervisor.deliverChannelMessage).toHaveBeenCalledWith(
      deliveryRequest,
    );
  });

  // 【補足】指定ワークスペース（SECONDARY）がチャネル 'b' を持たない場合、'b' を持つ別ワークスペース（PRIMARY）へ
  // 勝手にフォールバックせず channel_worker_unavailable エラーにすることを確認する（別ワークスペースへ誤配信しないため）。
  // エラーメッセージにワークスペースのパスを含めない（内部のパス情報を漏らさない）ことも確認している。
  it('does not fall back when the selected workspace lacks the channel', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['b'] } },
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['a'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });

    const error = await group
      .deliverChannelMessage(deliveryRequest, SECONDARY)
      .catch((value: unknown) => value);
    expect(error).toMatchObject({
      code: 'channel_worker_unavailable',
      message: 'No channel worker for the selected workspace owns channel "b".',
    });
    expect((error as Error).message).not.toContain(SECONDARY);
    expect(
      recorded[0]!.supervisor.deliverChannelMessage,
    ).not.toHaveBeenCalled();
    expect(
      recorded[1]!.supervisor.deliverChannelMessage,
    ).not.toHaveBeenCalled();
  });

  // 【補足】drain（ワークスペースを閉じる前の退避処理）中のワークスペースには新規配信を受け付けないことを確認する。
  it('rejects delivery while the owning workspace is draining', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['b'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });
    group.beginWorkspaceDrain(SECONDARY);

    await expect(
      group.deliverChannelMessage(deliveryRequest, SECONDARY),
    ).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
      message:
        'Channel worker for channel "b" is unavailable while its workspace is draining.',
    });
    expect(
      recorded[1]!.supervisor.deliverChannelMessage,
    ).not.toHaveBeenCalled();
  });

  // 【補足】Webhook タスクはワークスペース指定なしで、チャネル名 'b' を持つワーカー（SECONDARY）へ振り分けられる。
  it('routes webhook tasks to the supervisor that owns the channel', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[1]!.supervisor.enqueueWebhookTask.mockResolvedValueOnce({
      accepted: true,
    });

    await expect(group.enqueueWebhookTask(webhookTask)).resolves.toEqual({
      accepted: true,
    });
    expect(recorded[0]!.supervisor.enqueueWebhookTask).not.toHaveBeenCalled();
    expect(recorded[1]!.supervisor.enqueueWebhookTask).toHaveBeenCalledWith(
      webhookTask,
    );
  });

  // 【補足】drain → 取り消し → 再 drain → 除去 の一連の流れを検証する:
  //   1. drain 中は Webhook を拒否し、構成変更（reconcile）も拒否し、ワーカーの停止・起動は行わない。
  //   2. cancelWorkspaceDrain で取り消すと再び Webhook を受け付ける。
  //   3. removeWorkspace を 2 回同時に呼んでも同じ Promise が返り（重複停止しない）、SECONDARY のワーカーだけ止まる。
  //   4. 除去後は活動数 0・スナップショットから消え、チャネル 'b' の所有者なしエラーになる。
  //   5. グループ停止時に、除去済みワーカーを二重に停止しない（stop は各 1 回）。
  it('drains and removes only the target workspace worker', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const groups: ChannelWorkspaceGroup[] = [
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
    ];
    const group = createChannelWorkerGroup({
      groups,
      registry,
      createSupervisor,
      shared,
    });

    expect(group.workspaceActivity(SECONDARY)).toBe(1);
    group.beginWorkspaceDrain(SECONDARY);
    await expect(group.enqueueWebhookTask(webhookTask)).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
      message:
        'Channel worker for channel "b" is unavailable while its workspace is draining.',
    });
    await expect(group.reconcile(groups, { force: true })).rejects.toThrow(
      'cannot change while a workspace is draining',
    );
    expect(recorded).toHaveLength(2);
    expect(recorded[1]!.supervisor.stop).not.toHaveBeenCalled();
    expect(recorded[1]!.supervisor.start).not.toHaveBeenCalled();

    group.cancelWorkspaceDrain(SECONDARY);
    recorded[1]!.supervisor.enqueueWebhookTask.mockResolvedValueOnce({
      accepted: true,
    });
    await expect(group.enqueueWebhookTask(webhookTask)).resolves.toEqual({
      accepted: true,
    });

    group.beginWorkspaceDrain(SECONDARY);
    const firstRemoval = group.removeWorkspace(SECONDARY);
    const secondRemoval = group.removeWorkspace(SECONDARY);
    expect(firstRemoval).toBe(secondRemoval);
    await firstRemoval;

    expect(recorded[1]!.supervisor.stop).toHaveBeenCalledOnce();
    expect(recorded[0]!.supervisor.stop).not.toHaveBeenCalled();
    expect(group.workspaceActivity(SECONDARY)).toBe(0);
    expect(group.snapshots()).toEqual([
      expect.objectContaining({ workspaceCwd: PRIMARY }),
    ]);
    await expect(group.enqueueWebhookTask(webhookTask)).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
      message: 'No channel worker owns channel "b".',
    });

    await group.stop();
    expect(recorded[0]!.supervisor.stop).toHaveBeenCalledOnce();
    expect(recorded[1]!.supervisor.stop).toHaveBeenCalledOnce();
  });

  // 【補足】ワーカーが failed でも再起動予定（nextRestartAt）があれば「活動中」と数える。
  // workspaceActivity はワークスペースを閉じてよいかの判断に使われるため、再起動待ちを 0 と数えると
  // 再起動直前にワークスペースが閉じられてしまう。
  it('counts a scheduled restart as workspace activity', () => {
    const registry = fakeRegistry([fakeRuntime(SECONDARY, false)]);
    const { createSupervisor } = makeCreateSupervisor(() =>
      snapshot({
        state: 'failed',
        nextRestartAt: new Date(Date.now() + 1_000).toISOString(),
      }),
    );
    const group = createChannelWorkerGroup({
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });

    expect(group.workspaceActivity(SECONDARY)).toBe(1);
  });

  // 【補足】removeWorkspace で通常の停止（stop）が失敗しても、killAllSync で強制終了して除去を完了させ、
  // 呼び出し元にはエラーを返さないことを確認する（子プロセスを残さないことを優先）。
  it('falls back to synchronous kill when target worker stop fails', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[1]!.supervisor.stop.mockRejectedValueOnce(
      new Error('stop failed'),
    );

    await expect(group.removeWorkspace(SECONDARY)).resolves.toBeUndefined();

    expect(recorded[1]!.supervisor.killAllSync).toHaveBeenCalledOnce();
    expect(group.snapshots()).toEqual([
      expect.objectContaining({ workspaceCwd: PRIMARY }),
    ]);
  });

  // 【補足】`--channel all`（selection.mode: 'all'＝全チャネル）の primary ワーカーは、名前で列挙されていない
  // チャネル 'b' の Webhook も受け持つことを確認する。
  it('routes --channel all webhook tasks to the primary supervisor', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [{ workspaceCwd: PRIMARY, selection: { mode: 'all' } }],
      registry,
      createSupervisor,
      shared,
    });
    recorded[0]!.supervisor.enqueueWebhookTask.mockResolvedValueOnce({
      accepted: true,
    });

    await expect(group.enqueueWebhookTask(webhookTask)).resolves.toEqual({
      accepted: true,
    });
    expect(recorded[0]!.supervisor.enqueueWebhookTask).toHaveBeenCalledWith(
      webhookTask,
    );
  });

  // 【補足】どのワーカーもチャネル 'b' を持たなければ channel_worker_unavailable で拒否し、無関係なワーカーへは送らない。
  it('rejects webhook tasks that have no owning worker', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    await expect(group.enqueueWebhookTask(webhookTask)).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
    });
    expect(recorded[0]!.supervisor.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】グループ（ワークスペース）ごとに supervisor を 1 つ作り、それぞれのワークスペース固有の環境変数
  // （runtime-overlay の effectiveEnv）を workerBaseEnv として子プロセスに渡すことを確認する。
  it('builds one supervisor per group with the runtime env overlay', () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true, { A: 'primary' }),
      fakeRuntime(SECONDARY, false, { A: 'secondary' }),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );

    createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.opts.workspace).toBe(PRIMARY);
    expect(recorded[0]!.opts.workerBaseEnv).toEqual({ A: 'primary' });
    expect(recorded[1]!.opts.workspace).toBe(SECONDARY);
    expect(recorded[1]!.opts.workerBaseEnv).toEqual({ A: 'secondary' });
  });

  // 【補足】parent-process モードでは workerBaseEnv を渡さない（子プロセスはデーモンの環境変数を継承する）。
  it('omits workerBaseEnv for a parent-process runtime', () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );

    createChannelWorkerGroup({
      groups: [{ workspaceCwd: PRIMARY, selection: { mode: 'all' } }],
      registry,
      createSupervisor,
      shared,
    });

    expect(recorded[0]!.opts.workerBaseEnv).toBeUndefined();
  });

  // 【補足】レジストリに登録されていないワークスペースを指定したら生成時に例外にする。
  it('throws when a group references an unregistered workspace', () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor } = makeCreateSupervisor(() => snapshot({}));

    expect(() =>
      createChannelWorkerGroup({
        groups: [
          {
            workspaceCwd: SECONDARY,
            selection: { mode: 'names', names: ['b'] },
          },
        ],
        registry,
        createSupervisor,
        shared,
      }),
    ).toThrow(/unregistered workspace/);
  });

  // 【補足】信頼（trusted）されていないワークスペースではワーカーを起動しない。チャネル経由で外部から
  // 届いたメッセージでエージェントが動くため、未信頼のフォルダでコードを実行させないためのセキュリティ上の制約。
  it('throws when a planned workspace is no longer trusted', () => {
    const runtime = { ...fakeRuntime(PRIMARY, true), trusted: false };
    const registry = fakeRegistry([runtime]);
    const { createSupervisor } = makeCreateSupervisor(() => snapshot({}));

    expect(() =>
      createChannelWorkerGroup({
        groups: [{ workspaceCwd: PRIMARY, selection: { mode: 'all' } }],
        registry,
        createSupervisor,
        shared,
      }),
    ).toThrow(/not trusted/);
  });

  // 【補足】グループの start/stop/killAllSync がすべての supervisor に 1 回ずつ伝播することを確認する。
  // onStateChange は start と stop の完了時に 1 回ずつ（計 2 回）呼ばれる。
  it('fans out start / stop / killAllSync to every supervisor', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const onStateChange = vi.fn();

    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
      onStateChange,
    });

    await group.start();
    await group.stop();
    group.killAllSync();

    for (const entry of recorded) {
      expect(entry.supervisor.start).toHaveBeenCalledTimes(1);
      expect(entry.supervisor.stop).toHaveBeenCalledTimes(1);
      expect(entry.supervisor.killAllSync).toHaveBeenCalledTimes(1);
    }
    expect(onStateChange).toHaveBeenCalledTimes(2);
  });

  // 【補足】stop → start → stop と繰り返しても、2 回目の stop で再びワーカーが止められることを確認する
  // （内部の「停止済み」フラグが残って 2 回目の stop が素通りする不具合の防止）。
  it('stops supervisors again after the group is restarted', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [{ workspaceCwd: PRIMARY, selection: { mode: 'all' } }],
      registry,
      createSupervisor,
      shared,
    });

    await group.start();
    await group.stop();
    await group.start();
    await group.stop();

    expect(recorded[0]!.supervisor.start).toHaveBeenCalledTimes(2);
    expect(recorded[0]!.supervisor.stop).toHaveBeenCalledTimes(2);
  });

  // 【補足】一時的に除去したワークスペースを restoreWorkspace で復元すると、古い supervisor を再利用せず
  // 新しい supervisor（recorded[2]）を作り直し、その時点のレジストリの環境変数（VERSION: 'new'）を使うことを確認する。
  // 復元後は Webhook のルーティングも新しいワーカーに戻る。
  it('creates a fresh worker and restores webhook routing after re-add', async () => {
    const runtimes = [
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false, { VERSION: 'old' }),
    ];
    const registry = fakeRegistry(runtimes);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();
    await group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
    ]);
    await group.removeWorkspace(SECONDARY);
    runtimes.splice(1, 1, fakeRuntime(SECONDARY, false, { VERSION: 'new' }));

    await group.restoreWorkspace(SECONDARY);
    recorded[2]!.supervisor.enqueueWebhookTask.mockResolvedValueOnce({
      accepted: true,
    });

    expect(recorded).toHaveLength(3);
    expect(recorded[2]!.opts.workerBaseEnv).toEqual({ VERSION: 'new' });
    expect(recorded[2]!.supervisor.start).toHaveBeenCalledOnce();
    await expect(group.enqueueWebhookTask(webhookTask)).resolves.toEqual({
      accepted: true,
    });
    await group.removeWorkspace(SECONDARY);
    expect(recorded[2]!.supervisor.stop).toHaveBeenCalledOnce();
  });

  // 【補足】permanent: true で除去したワークスペースは「あるべき構成」からも消えるため、
  // restoreWorkspace を呼んでも何も起動しないことを確認する。
  it('forgets a permanently removed workspace instead of restoring it', async () => {
    const runtimes = [
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false, { VERSION: 'old' }),
    ];
    const registry = fakeRegistry(runtimes);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    await group.removeWorkspace(SECONDARY, { permanent: true });
    runtimes.splice(1, 1, fakeRuntime(SECONDARY, false, { VERSION: 'new' }));
    await group.restoreWorkspace(SECONDARY);

    expect(recorded).toHaveLength(2);
    expect(group.snapshots()).toEqual([
      expect.objectContaining({ workspaceCwd: PRIMARY }),
    ]);
  });

  // 【補足】復元時の起動に失敗したワーカーは、活動数・ルーティングに残さない（失敗したワーカーに配信しない）。
  // その後もう一度 restoreWorkspace すれば新しい supervisor（4 個目）で再挑戦できることも確認する。
  it('removes a restored worker from routing when startup fails', async () => {
    const runtimes = [
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ];
    const registry = fakeRegistry(runtimes);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const createSupervisorWithRestoreFailure = (
      opts: CreateChannelWorkerSupervisorOptions,
    ) => {
      const supervisor = createSupervisor(opts);
      if (recorded.length === 3) {
        supervisor.start.mockRejectedValueOnce(new Error('restore failed'));
      }
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor: createSupervisorWithRestoreFailure,
      shared,
    });
    await group.start();
    await group.removeWorkspace(SECONDARY);

    await expect(group.restoreWorkspace(SECONDARY)).rejects.toThrow(
      'restore failed',
    );

    expect(group.workspaceActivity(SECONDARY)).toBe(0);
    await expect(group.enqueueWebhookTask(webhookTask)).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
    });

    await group.restoreWorkspace(SECONDARY);
    expect(recorded).toHaveLength(4);
    expect(recorded[3]!.supervisor.start).toHaveBeenCalledOnce();
  });

  // 【補足】競合状態のテスト: 復元中のワーカーの start が終わる前にグループの stop が呼ばれた場合、
  // start 完了後にそのワーカーを止めて（stop が計 2 回: グループ停止時 + 復元処理の後始末）、
  // ルーティングにも残さないことを確認する。releaseStart で start の完了タイミングを手動制御している。
  it('stops a restored worker whose start finishes after the group stops', async () => {
    const runtimes = [
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ];
    const registry = fakeRegistry(runtimes);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    let releaseStart!: () => void;
    const createSupervisorWithPendingRestore = (
      opts: CreateChannelWorkerSupervisorOptions,
    ) => {
      const supervisor = createSupervisor(opts);
      if (recorded.length === 3) {
        supervisor.start.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseStart = resolve;
            }),
        );
      }
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor: createSupervisorWithPendingRestore,
      shared,
    });
    await group.start();
    await group.removeWorkspace(SECONDARY);

    const restoring = group.restoreWorkspace(SECONDARY);
    await vi.waitFor(() => {
      expect(recorded[2]!.supervisor.start).toHaveBeenCalledOnce();
    });
    await group.stop();
    releaseStart();
    await restoring;

    expect(recorded[2]!.supervisor.stop).toHaveBeenCalledTimes(2);
    expect(group.workspaceActivity(SECONDARY)).toBe(0);
    expect(group.snapshots()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workspaceCwd: SECONDARY }),
      ]),
    );
  });

  // 【補足】グループの start は supervisor を順番に起動し、最初の起動が失敗したら後続を起動しない。
  it('does not start later supervisors when the first start fails', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[0]!.supervisor.start.mockRejectedValueOnce(
      new Error('primary failed'),
    );

    await expect(group.start()).rejects.toThrow('primary failed');

    expect(recorded[1]!.supervisor.start).not.toHaveBeenCalled();
  });

  // 【補足】1 つ目の起動中にグループの stop が呼ばれたら、2 つ目以降を起動せず
  // 「stopped during startup」エラーで start を失敗させることを確認する。
  it('does not start later supervisors when stopped during startup', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    let releaseStart!: () => void;
    recorded[0]!.supervisor.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        }),
    );

    const startPromise = group.start();
    await vi.waitFor(() => {
      expect(recorded[0]!.supervisor.start).toHaveBeenCalledTimes(1);
    });
    await group.stop();
    releaseStart();
    await expect(startPromise).rejects.toThrow(
      'Channel worker group stopped during startup.',
    );

    expect(recorded[1]!.supervisor.start).not.toHaveBeenCalled();
  });

  // 【補足】2 つ目の起動が失敗したら、起動済みの 1 つ目を停止して「一部だけ動いている」状態を残さない。
  it('rolls back already-started supervisors when a later start fails', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[1]!.supervisor.start.mockRejectedValueOnce(
      new Error('secondary failed'),
    );

    await expect(group.start()).rejects.toThrow('secondary failed');

    expect(recorded[0]!.supervisor.stop).toHaveBeenCalledTimes(1);
  });

  // 【補足】停止は 1 つ失敗しても残りすべてを停止し試みてから、最初のエラーを報告する（子プロセスの取り残し防止）。
  it('attempts to stop every supervisor before reporting a stop failure', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[0]!.supervisor.stop.mockRejectedValueOnce(
      new Error('primary stop failed'),
    );

    await expect(group.stop()).rejects.toThrow('primary stop failed');

    for (const entry of recorded) {
      expect(entry.supervisor.stop).toHaveBeenCalledTimes(1);
    }
  });

  // 【補足】非 primary ワークスペースだけでワーカーが動く構成では、snapshots() にはそのワーカーが出るが、
  // 旧来の単一ワーカー向け API である primarySnapshot() は「無効（disabled）」を返すことを確認する
  // （後方互換の状態表示が非 primary のワーカーを primary と誤表示しないため）。
  it('reports a non-primary-only group while keeping the legacy primary disabled', () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor } = makeCreateSupervisor(() => snapshot({}));
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    expect(group.snapshots()).toEqual([
      expect.objectContaining({
        enabled: true,
        workspaceCwd: SECONDARY,
        primary: false,
      }),
    ]);
    expect(group.primarySnapshot()).toEqual({
      enabled: false,
      state: 'disabled',
      channels: [],
    });
  });

  // 【補足】snapshots() の各要素に workspaceId / workspaceCwd / primary が付与され、
  // primarySnapshot() が primary ワークスペースのワーカー状態を返すことを確認する。
  it('annotates snapshots with workspace metadata and exposes the primary', () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor } = makeCreateSupervisor((workspace) =>
      snapshot({
        channels: workspace === PRIMARY ? ['a'] : ['b'],
        pid: workspace === PRIMARY ? 10 : 20,
      }),
    );

    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    const snapshots = group.snapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      workspaceId: `id:${PRIMARY}`,
      workspaceCwd: PRIMARY,
      primary: true,
      channels: ['a'],
      pid: 10,
    });
    expect(group.primarySnapshot()).toMatchObject({ pid: 10, channels: ['a'] });
  });

  // 【補足】primary ワークスペースのグループがなければ primarySnapshot() は disabled を返す。
  it('returns a disabled primary snapshot when no primary group exists', () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor } = makeCreateSupervisor(() => snapshot({}));

    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    expect(group.primarySnapshot()).toEqual({
      enabled: false,
      state: 'disabled',
      channels: [],
    });
  });

  // 【補足】supervisor から来る onReady/onExit/onLog 通知に、グループがワークスペース情報（workspaceCwd 等）を
  // 付け加えて上位のコールバックへ転送することを確認する。どのワークスペースのワーカーのログかを区別するため。
  it('forwards ready/exit/log callbacks with workspace metadata', () => {
    const registry = fakeRegistry([fakeRuntime(SECONDARY, false)]);
    const onReady = vi.fn();
    const onExit = vi.fn();
    const onLog = vi.fn();
    const recorded: CreateChannelWorkerSupervisorOptions[] = [];
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      recorded.push(opts);
      return {
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        restart: vi.fn(async () => snapshot({})),
        killAllSync: vi.fn(),
        snapshot: () => snapshot({}),
        deliverChannelMessage: vi.fn().mockRejectedValue(new Error('unused')),
        enqueueWebhookTask: vi.fn().mockRejectedValue(new Error('unused')),
      };
    };

    createChannelWorkerGroup({
      groups: [
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
      onReady,
      onExit,
      onLog,
    });

    const opts = recorded[0]!;
    opts.onReady?.(snapshot({ pid: 7 }));
    opts.onExit?.(snapshot({ state: 'exited' }));
    opts.onLog?.({ stream: 'stderr', line: 'boom' });

    expect(onReady).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: SECONDARY,
        primary: false,
        pid: 7,
      }),
    );
    expect(onExit).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: SECONDARY, state: 'exited' }),
    );
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'boom',
      workspaceCwd: SECONDARY,
    });
  });

  // 【補足】reconcile は差分適用: チャネル選択が変わった PRIMARY（a → c）だけ停止・新規作成し、
  // 変わらない SECONDARY のワーカーは止めも再起動もしないことを確認する。
  it('restarts only the workspace whose ordered selection changed', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });

    await group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
      { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
    ]);

    expect(recorded).toHaveLength(3);
    expect(recorded[0]!.supervisor.stop).toHaveBeenCalledTimes(1);
    expect(recorded[1]!.supervisor.stop).not.toHaveBeenCalled();
    expect(recorded[1]!.supervisor.start).not.toHaveBeenCalled();
    expect(recorded[2]!.opts.workspace).toBe(PRIMARY);
    expect(recorded[2]!.supervisor.start).toHaveBeenCalledTimes(1);
  });

  // 【補足】isHealthy() は全ワーカーが running のとき true、1 つでも failed なら false、
  // ワーカーが 0 個（空構成）のときも false（健全とはみなさない）であることを確認する。
  it('reports health for running, mixed, and empty worker groups', async () => {
    const states = new Map([
      [PRIMARY, 'running'],
      [SECONDARY, 'running'],
    ]);
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const { createSupervisor } = makeCreateSupervisor((workspace) =>
      snapshot({ state: states.get(workspace) as 'running' | 'failed' }),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['b'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });

    expect(group.isHealthy()).toBe(true);
    states.set(SECONDARY, 'failed');
    expect(group.isHealthy()).toBe(false);
    await group.reconcile([]);
    expect(group.isHealthy()).toBe(false);
  });

  // 【補足】force: true なら、選択が同じで健全なワーカーでも停止して作り直す（changed: true）。
  // 設定ファイルの資格情報を更新した後の再読み込みなどで使われる。
  it('force-reconciles an unchanged healthy selection', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const groups = [
      {
        workspaceCwd: PRIMARY,
        selection: { mode: 'names' as const, names: ['a'] },
      },
    ];
    const group = createChannelWorkerGroup({
      groups,
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    await expect(
      group.reconcile(groups, { force: true }),
    ).resolves.toMatchObject({
      changed: true,
    });
    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.supervisor.stop).toHaveBeenCalledTimes(1);
    expect(recorded[1]!.supervisor.start).toHaveBeenCalledTimes(1);
  });

  // 【補足】forceWorkspaceCwd を指定すると、その 1 ワークスペース（PRIMARY）だけを作り直し、
  // 目標構成に含まれる他ワークスペースの変更（SECONDARY の選択変更・third の新規追加）は適用しないことを確認する。
  // third は「あるべき構成」にも入らないため、restoreWorkspace(third) を呼んでも起動されない。
  it('force-reconciles only the targeted workspace', async () => {
    const third = '/ws/third';
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
      fakeRuntime(third, false),
    ]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const groups: ChannelWorkspaceGroup[] = [
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
    ];
    const group = createChannelWorkerGroup({
      groups,
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    await group.reconcile(
      [
        groups[0]!,
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['changed-elsewhere'] },
        },
        {
          workspaceCwd: third,
          selection: { mode: 'names', names: ['new-elsewhere'] },
        },
      ],
      { forceWorkspaceCwd: PRIMARY },
    );

    expect(recorded).toHaveLength(3);
    expect(recorded[0]!.supervisor.stop).toHaveBeenCalledOnce();
    expect(recorded[1]!.supervisor.stop).not.toHaveBeenCalled();
    expect(recorded[2]!.opts.workspace).toBe(PRIMARY);
    expect(recorded[2]!.supervisor.start).toHaveBeenCalledOnce();

    await group.restoreWorkspace(third);
    expect(recorded).toHaveLength(3);
    expect(group.snapshots()).toHaveLength(2);
  });

  // 【補足】reconcile の同時実行は 1 つに合流する: 実行中（c への差し替えで start を保留中）に 2 つ目の reconcile
  // （d への差し替え）を呼ぶと、新しい処理は始めず実行中の Promise を返すことを確認する。
  // 結果として作られる supervisor は c 用の 1 つだけ（recorded は 2 件）。
  it('coalesces concurrent reconciles onto the in-flight operation', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    let releaseReplacement!: () => void;
    const test = makeCreateSupervisor(() => snapshot({}));
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      const supervisor = test.createSupervisor(opts);
      if (
        opts.selection.mode === 'names' &&
        opts.selection.names.includes('c')
      ) {
        supervisor.start.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseReplacement = resolve;
            }),
        );
      }
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    const first = group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
    ]);
    await vi.waitFor(() => expect(releaseReplacement).toBeTypeOf('function'));
    const second = group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['d'] } },
    ]);
    releaseReplacement();

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(test.recorded).toHaveLength(2);
    expect(test.recorded[1]!.opts.selection).toEqual({
      mode: 'names',
      names: ['c'],
    });
  });

  // 【補足】reconcile で SECONDARY のワーカーを起動している最中に、そのワークスペースの drain が始まった場合、
  // 起動完了後にそのワーカーを止め、構成として確定（commit）しないことを確認する。
  // 閉じようとしているワークスペースで新しいワーカーが動き続けるのを防ぐため。
  it('does not commit a worker drained while reconcile is starting it', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    let releaseStart!: () => void;
    const test = makeCreateSupervisor(() => snapshot({}));
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      const supervisor = test.createSupervisor(opts);
      if (opts.workspace === SECONDARY) {
        supervisor.start.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseStart = resolve;
            }),
        );
      }
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    const reconciling = group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      { workspaceCwd: SECONDARY, selection: { mode: 'names', names: ['b'] } },
    ]);
    await vi.waitFor(() => expect(releaseStart).toBeTypeOf('function'));
    group.beginWorkspaceDrain(SECONDARY);
    releaseStart();
    await expect(reconciling).rejects.toThrow(
      'Workspace drained during channel worker reconcile.',
    );

    expect(test.recorded[1]!.supervisor.stop).toHaveBeenCalledOnce();
    expect(group.workspaceActivity(SECONDARY)).toBe(0);
    await expect(group.enqueueWebhookTask(webhookTask)).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
    });
  });

  // 【補足】reconcile のロールバック（正常系）: 新ワーカー（c）の起動が失敗したら、新ワーカーを停止し、
  // 先に止めた旧ワーカー（a）を再起動して（start が計 2 回）元の構成に戻す（rolledBack: true）。
  it('stops failed new workers and restores stopped old workers', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const recorded: RecordedSupervisor[] = [];
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      const supervisor = {
        start: vi.fn(async () => {
          if (
            opts.selection.mode === 'names' &&
            opts.selection.names.includes('c')
          ) {
            throw new Error('bad c');
          }
        }),
        stop: vi.fn(async () => {}),
        restart: vi.fn(async () => snapshot({})),
        killAllSync: vi.fn(),
        snapshot: () => snapshot({}),
        deliverChannelMessage: vi.fn().mockRejectedValue(new Error('unused')),
        enqueueWebhookTask: vi.fn().mockRejectedValue(new Error('unused')),
      };
      recorded.push({ opts, supervisor });
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    await expect(
      group.reconcile([
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
      ]),
    ).rejects.toMatchObject({ rolledBack: true, stopFailed: false });
    expect(recorded[1]!.supervisor.stop).toHaveBeenCalledTimes(1);
    expect(recorded[0]!.supervisor.start).toHaveBeenCalledTimes(2);
    expect(group.snapshots()[0]!.workspaceCwd).toBe(PRIMARY);
  });

  // 【補足】新ワーカーが接続失敗（ChannelWorkerStartupError）し、さらにロールバックで旧ワーカーの再起動も失敗した場合、
  // エラーに rolledBack: false・rollbackError と、新ワーカーの起動失敗の詳細（startupFailures、workspaceCwd 付き）が
  // 両方残ることを確認する。ロールバック失敗の情報で元の原因が上書きされると、利用者が原因を調べられなくなる。
  it('preserves attempted startup failures when rollback restoration also fails', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const createSupervisorWithFailure = (
      opts: CreateChannelWorkerSupervisorOptions,
    ) => {
      const supervisor = createSupervisor(opts);
      if (
        opts.selection.mode === 'names' &&
        opts.selection.names.includes('replacement')
      ) {
        supervisor.start.mockRejectedValueOnce(
          new ChannelWorkerStartupError('replacement failed', {
            workspaceCwd: opts.workspace,
            startupFailures: [
              {
                channel: 'replacement',
                phase: 'connect',
                code: 'ECONNREFUSED',
                message: 'connection refused',
              },
            ],
          }),
        );
      }
      return supervisor;
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor: createSupervisorWithFailure,
      shared,
    });
    await group.start();
    recorded[0]!.supervisor.start.mockRejectedValueOnce(
      new Error('old worker restore failed'),
    );

    const error = await group
      .reconcile([
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['replacement'] },
        },
      ])
      .catch((value: unknown) => value);

    expect(error).toMatchObject({
      rolledBack: false,
      rollbackError: 'old worker restore failed',
      startupFailures: [
        {
          workspaceCwd: PRIMARY,
          channel: 'replacement',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message: 'connection refused',
        },
      ],
    });
  });

  // 【補足】ロールバックで旧ワーカー 1 つ目（PRIMARY）の再起動に失敗しても、2 つ目（SECONDARY）の再起動は試みる
  // （両方とも start が 2 回）。1 つの失敗で残りの復旧を諦めないことの検証。
  it('attempts to restore every stopped worker after a rollback failure', async () => {
    const registry = fakeRegistry([
      fakeRuntime(PRIMARY, true),
      fakeRuntime(SECONDARY, false),
    ]);
    const test = makeCreateSupervisor(() => snapshot({}));
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      const supervisor = test.createSupervisor(opts);
      if (
        opts.selection.mode === 'names' &&
        opts.selection.names.includes('c')
      ) {
        supervisor.start.mockRejectedValueOnce(new Error('replacement failed'));
      }
      return supervisor;
    };
    const { recorded } = test;
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['b'] },
        },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();
    recorded[0]!.supervisor.start.mockRejectedValueOnce(
      new Error('primary restore failed'),
    );
    await expect(
      group.reconcile([
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['d'] },
        },
      ]),
    ).rejects.toMatchObject({
      rolledBack: false,
      rollbackError: 'primary restore failed',
    });
    expect(recorded[0]!.supervisor.start).toHaveBeenCalledTimes(2);
    expect(recorded[1]!.supervisor.start).toHaveBeenCalledTimes(2);
  });

  // 【補足】旧ワーカーの停止が確認できない（ChannelWorkerStopError: まだ生きている）場合、新ワーカーを起動しない。
  // 旧ワーカーが同じチャネル（例: 同じ Bot トークン）で動き続けている可能性があり、二重接続を避けるため。
  // 停止済みの旧ワーカーはないので、元に戻す必要もなく rolledBack: true になる。
  it('does not start replacements after an unconfirmed old-worker stop', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    recorded[0]!.supervisor.stop.mockRejectedValueOnce(
      new ChannelWorkerStopError('still alive'),
    );

    await expect(
      group.reconcile([
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
      ]),
    ).rejects.toMatchObject({
      stopFailed: true,
      rolledBack: true,
    });
    expect(recorded[1]!.supervisor.start).not.toHaveBeenCalled();
  });

  // 【補足】killAllSync（プロセス終了時の同期的な強制終了）は、確定済みのワーカーだけでなく
  // 起動途中（pending）の新ワーカーにも及ぶことを確認する。その後の reconcile は rolledBack: false で失敗する。
  it('force-kills a replacement that is still starting', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    await group.start();

    const replacement = group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
    ]);
    let releaseStart!: () => void;
    recorded[1]!.supervisor.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        }),
    );
    await vi.waitFor(() =>
      expect(recorded[1]!.supervisor.start).toHaveBeenCalledTimes(1),
    );

    group.killAllSync();
    expect(recorded[0]!.supervisor.killAllSync).toHaveBeenCalledTimes(1);
    expect(recorded[1]!.supervisor.killAllSync).toHaveBeenCalledTimes(1);
    releaseStart();
    await expect(replacement).rejects.toMatchObject({ rolledBack: false });
  });

  // 【補足】起動失敗した新ワーカーの停止にも失敗した場合、そのワーカーを entries に残しておき、
  // 後でグループの stop が呼ばれたときに停止を再試行できる（stop が計 2 回）ことを確認する。
  // 残さないと、生きているかもしれない子プロセスを誰も止められなくなる。
  it('retains an unconfirmed replacement so a later stop can retry it', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const { createSupervisor, recorded } = makeCreateSupervisor(() =>
      snapshot({}),
    );
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
    });
    const replacement = group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
    ]);
    recorded[1]!.supervisor.start.mockRejectedValueOnce(
      new Error('replacement failed'),
    );
    recorded[1]!.supervisor.stop.mockRejectedValueOnce(
      new ChannelWorkerStopError('still alive'),
    );

    await expect(replacement).rejects.toMatchObject({
      stopFailed: false,
      rolledBack: false,
      rollbackError: 'still alive',
    });
    recorded[1]!.supervisor.stop.mockResolvedValueOnce(undefined);
    await group.stop();
    expect(recorded[1]!.supervisor.stop).toHaveBeenCalledTimes(2);
  });

  // 【補足】世代（generation）管理の検証。差し替え後、古いワーカー（recorded[0]）から遅れて届いた ready/exit 通知は
  // 上位へ転送せず、「stale（古い）」と書いたログだけを残す。新ワーカーが start 中に出した ready/exit も、
  // まだ確定前なので上位へは転送されない（onReady/onExit は一度も呼ばれない）。
  // 古い通知を転送すると、動いている新ワーカーの状態表示が「終了」に上書きされてしまう。
  it('suppresses stale lifecycle callbacks after committing a replacement', async () => {
    const registry = fakeRegistry([fakeRuntime(PRIMARY, true)]);
    const onReady = vi.fn();
    const onExit = vi.fn();
    const onLog = vi.fn();
    const recorded: CreateChannelWorkerSupervisorOptions[] = [];
    const createSupervisor = (opts: CreateChannelWorkerSupervisorOptions) => {
      recorded.push(opts);
      return {
        start: vi.fn(async () => {
          opts.onReady?.(snapshot({ state: 'running' }));
          opts.onExit?.(snapshot({ state: 'exited' }));
        }),
        stop: vi.fn(async () => {}),
        restart: vi.fn(async () => snapshot({})),
        killAllSync: vi.fn(),
        snapshot: () => snapshot({}),
        deliverChannelMessage: vi.fn().mockRejectedValue(new Error('unused')),
        enqueueWebhookTask: vi.fn().mockRejectedValue(new Error('unused')),
      };
    };
    const group = createChannelWorkerGroup({
      groups: [
        { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['a'] } },
      ],
      registry,
      createSupervisor,
      shared,
      onReady,
      onExit,
      onLog,
    });

    await group.reconcile([
      { workspaceCwd: PRIMARY, selection: { mode: 'names', names: ['c'] } },
    ]);
    expect(onLog).not.toHaveBeenCalled();
    recorded[0]!.onReady?.(snapshot({ state: 'running' }));
    recorded[0]!.onExit?.(snapshot({ state: 'exited' }));

    expect(onReady).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
    expect(onLog).toHaveBeenCalledTimes(2);
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: PRIMARY,
        line: expect.stringContaining('stale'),
      }),
    );
  });
});
