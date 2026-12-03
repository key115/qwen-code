/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-worker-manager.ts の createChannelWorkerManager() の単体テスト。
// ChannelWorkerManager はデーモン全体の「どのチャネル（Telegram・Discord 等の Bot）を動かすか」を管理する上位層で、
// 下位の ChannelWorkerGroup（ワークスペースごとのワーカー群）を生成・差し替えする。ここでは次を検証する:
//   - 選択の確定（commit）・冪等性・部分成功（partial）、チャネル単位の有効化/無効化/追加
//   - すべての変更操作がレーン（キュー）で直列化され、FIFO 順に処理されること
//   - lease（チャネルサービス用 pidfile の予約）の取得・解放のタイミング（解放失敗時の再試行を含む）
//   - 失敗時のエラー分類（ChannelWorkerControlError の code / rolledBack / startupFailures）と状態の復元
//   - ワークスペースの drain・一時除去・恒久除去、reload / reloadWorkspace、shutdown / killAllSync
// ChannelWorkerGroup はすべて vi.fn() の偽物（fakeGroup）に差し替え、マネージャー自身のロジックだけを検証する。
// 本番では run-qwen-serve.ts で生成され、routes/workspace-channel-control.ts の HTTP API などから操作される。
import { describe, expect, it, vi } from 'vitest';
import type {
  ChannelWorkerGroup,
  ChannelWorkerGroupSnapshot,
} from './channel-worker-group.js';
import { ChannelWorkerReconcileError } from './channel-worker-group.js';
import {
  ChannelWorkerControlError,
  createChannelWorkerManager,
} from './channel-worker-manager.js';
import { ChannelControlWorkspaceLimitError } from './channel-control-capacity.js';
import { ChannelWorkerStartupError } from './channel-worker-supervisor.js';
import type { ChannelWorkspaceGroup } from './channel-workspace-grouping.js';
import type { ServeChannelSelection } from './types.js';

// 【補足】primary（デーモン起動時のメイン）と secondary（追加された）ワークスペースのパス。
const PRIMARY = '/ws/primary';
const SECONDARY = '/ws/secondary';

// 【補足】resolveGroups の既定の偽実装: どんな選択もすべて PRIMARY ワークスペース 1 つに割り当てる。
function workspaceGroups(
  selection: ServeChannelSelection,
): ChannelWorkspaceGroup[] {
  return [{ workspaceCwd: PRIMARY, selection }];
}

// 【補足】複数ワークスペースを模擬する resolveGroups の偽実装。名前が 'secondary-' で始まるチャネルは
// SECONDARY、それ以外は PRIMARY に割り当てる（'all' なら両方に全チャネル）。チャネルが 0 個になった
// ワークスペースはグループ自体を作らない（`...(cond ? [x] : [])` は条件付きで配列要素を展開する定番の書き方）。
function splitWorkspaceGroups(
  selection: ServeChannelSelection,
): ChannelWorkspaceGroup[] {
  if (selection.mode === 'all') {
    return [
      { workspaceCwd: PRIMARY, selection },
      { workspaceCwd: SECONDARY, selection },
    ];
  }
  const primary = selection.names.filter(
    (name) => !name.startsWith('secondary-'),
  );
  const secondary = selection.names.filter((name) =>
    name.startsWith('secondary-'),
  );
  return [
    ...(primary.length > 0
      ? [
          {
            workspaceCwd: PRIMARY,
            selection: { mode: 'names' as const, names: primary },
          },
        ]
      : []),
    ...(secondary.length > 0
      ? [
          {
            workspaceCwd: SECONDARY,
            selection: { mode: 'names' as const, names: secondary },
          },
        ]
      : []),
  ];
}

// 【補足】ワーカー 1 つ分のスナップショットを既定値（primary・running・telegram が接続済み）で作るヘルパー。
// channels は実際に接続できたチャネル、requestedChannels は要求されたチャネル。両者が異なると「部分成功」になる。
function workerSnapshot(
  overrides: Partial<ChannelWorkerGroupSnapshot> = {},
): ChannelWorkerGroupSnapshot {
  return {
    enabled: true,
    state: 'running',
    channels: ['telegram'],
    requestedChannels: ['telegram'],
    workspaceId: 'primary',
    workspaceCwd: PRIMARY,
    primary: true,
    ...overrides,
  };
}

// 【補足】ChannelWorkerGroup の偽物。各メソッドは vi.fn() で、既定では成功を返す。
// overrides で個別のメソッドを差し替えられる（例: start を保留中の Promise にして競合を再現する）。
// isHealthy は snapshots の全ワーカーが running かどうかで判定する。
function fakeGroup(
  overrides: Partial<ChannelWorkerGroup> = {},
): ChannelWorkerGroup {
  const snapshots = [workerSnapshot()];
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    reconcile: vi.fn(async () => ({ changed: true, workers: snapshots })),
    isHealthy: vi.fn(() =>
      snapshots.every((worker) => worker.state === 'running'),
    ),
    killAllSync: vi.fn(),
    snapshots: vi.fn(() => snapshots),
    primarySnapshot: vi.fn(() => snapshots[0]!),
    beginWorkspaceDrain: vi.fn(),
    cancelWorkspaceDrain: vi.fn(),
    workspaceActivity: vi.fn(() => 0),
    removeWorkspace: vi.fn(async () => {}),
    restoreWorkspace: vi.fn(async () => {}),
    deliverChannelMessage: vi.fn(async () => ({ delivered: true as const })),
    enqueueWebhookTask: vi.fn(async () => ({ accepted: true as const })),
    ...overrides,
  };
}

// 【補足】テスト対象のマネージャーと、注入した依存（すべて vi.fn()）をまとめて返すヘルパー。
//   resolveGroups … チャネル選択をワークスペースごとのグループに解決する（既定: すべて PRIMARY）
//   createGroup   … 常に同じ偽グループを返す
//   reserveLease / releaseLease … pidfile の予約・解放。呼ばれた回数で lease の扱いを検証する
//   onCommittedSelection / onStateChange … 確定通知・状態変化通知
function setup(group = fakeGroup()) {
  const reserveLease = vi.fn();
  const releaseLease = vi.fn();
  const onCommittedSelection = vi.fn();
  const onStateChange = vi.fn();
  const resolveGroups = vi.fn(async (selection: ServeChannelSelection) =>
    workspaceGroups(selection),
  );
  const createGroup = vi.fn(() => group);
  const manager = createChannelWorkerManager({
    resolveGroups,
    createGroup,
    reserveLease,
    releaseLease,
    onCommittedSelection,
    onStateChange,
  });
  return {
    manager,
    group,
    reserveLease,
    releaseLease,
    resolveGroups,
    createGroup,
    onCommittedSelection,
    onStateChange,
  };
}

describe('createChannelWorkerManager', () => {
  // 【補足】選択を解決した結果のワークスペース数が上限（25）を超える場合、lease の予約やグループ作成の前に
  // channel_control_workspace_limit_reached で拒否し、確定済みの選択も変えないことを確認する。
  it('rejects 26 resolved owners before reserving a lease', async () => {
    const test = setup();
    test.resolveGroups.mockResolvedValue(
      Array.from({ length: 26 }, (_, index) => ({
        workspaceCwd: `/ws/${index}`,
        selection: { mode: 'names', names: [`bot-${index}`] },
      })),
    );
    await expect(
      test.manager.setSelection({ mode: 'names', names: ['many'] }),
    ).rejects.toMatchObject({
      code: 'channel_control_workspace_limit_reached',
    });
    expect(test.reserveLease).not.toHaveBeenCalled();
    expect(test.createGroup).not.toHaveBeenCalled();
    expect(test.manager.committedChannelNames()).toEqual([]);
  });

  // 【補足】下位グループの reconcile が上限エラー（ChannelControlWorkspaceLimitError）を投げた場合、
  // 汎用の起動失敗エラーに包み直さずそのまま伝え、確定済みの選択（existing）を維持し、グループも停止しない。
  it('preserves capacity errors from reconciliation and retains committed selection', async () => {
    const test = setup();
    await test.manager.setSelection({ mode: 'names', names: ['existing'] });
    vi.mocked(test.group.reconcile).mockRejectedValue(
      new ChannelControlWorkspaceLimitError(),
    );
    await expect(
      test.manager.setSelection({ mode: 'names', names: ['candidate'] }),
    ).rejects.toMatchObject({
      code: 'channel_control_workspace_limit_reached',
    });
    expect(test.manager.committedChannelNames()).toEqual(['existing']);
    expect(test.group.stop).not.toHaveBeenCalled();
  });

  // 【補足】telegram を無効化すると残りは other だけになるが、その解決（resolveGroups）が失敗した場合、
  // 何も変更しない（確定済み選択はそのまま、グループの停止・reconcile・lease 解放なし）ことを確認する。
  // 1 つのチャネルを止めようとしただけで、無関係なチャネルまで止まってしまう事態を防ぐ。
  it('preserves committed workers when disabling cannot resolve a remaining channel', async () => {
    const group = fakeGroup({
      snapshots: () => [
        workerSnapshot({
          channels: ['telegram', 'other'],
          requestedChannels: ['telegram', 'other'],
        }),
      ],
    });
    const test = setup(group);
    await test.manager.startInitial({
      mode: 'names',
      names: ['telegram', 'other'],
    });
    test.resolveGroups.mockRejectedValueOnce(
      new Error('remaining channel config is missing'),
    );

    await expect(
      test.manager.setChannelEnabled(
        { name: 'telegram', workspaceCwd: PRIMARY },
        false,
      ),
    ).rejects.toThrow('remaining channel config is missing');

    expect(test.resolveGroups).toHaveBeenLastCalledWith(
      { mode: 'names', names: ['other'] },
      'set',
    );
    expect(test.manager.committedChannelNames()).toEqual(['telegram', 'other']);
    expect(group.stop).not.toHaveBeenCalled();
    expect(group.reconcile).not.toHaveBeenCalled();
    expect(test.releaseLease).not.toHaveBeenCalled();
  });

  // 【補足】committedChannelNames() は選択した順序で名前を返し、かつ毎回コピーを返すこと
  // （戻り値を reverse() で書き換えても内部状態が変わらない）を確認する。
  it('exposes committed channel names in selection order', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram', 'feishu'],
    };

    expect(test.manager.committedChannelNames()).toEqual([]);
    await test.manager.setSelection(selection);

    const names = test.manager.committedChannelNames();
    expect(names).toEqual(['telegram', 'feishu']);
    names.reverse();
    expect(test.manager.committedChannelNames()).toEqual([
      'telegram',
      'feishu',
    ]);
  });

  // 【補足】別々のワークスペースのチャネルを同時に有効化しても、操作が直列化されるため、
  // 2 つ目が 1 つ目の結果を踏まえて選択を組み立て、両方とも確定に残る（後勝ちで片方が消えない）ことを確認する。
  it('serializes concurrent owner-scoped channel starts', async () => {
    const test = setup();
    const manager = test.manager;
    test.resolveGroups.mockImplementation(async (selection) =>
      splitWorkspaceGroups(selection),
    );
    await manager.setSelection({ mode: 'names', names: ['telegram'] });

    await Promise.all([
      manager.setChannelEnabled(
        { name: 'primary-bot', workspaceCwd: PRIMARY },
        true,
      ),
      manager.setChannelEnabled(
        { name: 'secondary-bot', workspaceCwd: SECONDARY },
        true,
      ),
    ]);

    expect(manager.committedChannelNames()).toEqual([
      'telegram',
      'primary-bot',
      'secondary-bot',
    ]);
  });

  // 【補足】あるチャネルの有効化と別チャネルの無効化を同時に行っても、直列化により両方の結果が反映される。
  it('serializes an owner-scoped start with a concurrent stop', async () => {
    const test = setup();
    const manager = test.manager;
    test.resolveGroups.mockImplementation(async (selection) =>
      splitWorkspaceGroups(selection),
    );
    await manager.setSelection({ mode: 'names', names: ['telegram'] });

    await Promise.all([
      manager.setChannelEnabled(
        { name: 'secondary-bot', workspaceCwd: SECONDARY },
        true,
      ),
      manager.setChannelEnabled(
        { name: 'telegram', workspaceCwd: PRIMARY },
        false,
      ),
    ]);

    expect(manager.committedChannelNames()).toEqual(['secondary-bot']);
  });

  // 【補足】addChannels（既存の選択を保ったままチャネルを追加する。channel-management-service.ts から設定保存後に
  // 使われる）の振る舞いをまとめたグループ。
  describe('addChannels', () => {
    // 【補足】選択が空の状態で addChannels すると、チャネルが確定し、有効化され、lease を 1 回予約する。
    it('adds names to an empty selection and enables hosting', async () => {
      const test = setup();

      await test.manager.addChannels(['telegram']);

      expect(test.manager.committedChannelNames()).toEqual(['telegram']);
      expect(test.manager.state().enabled).toBe(true);
      expect(test.reserveLease).toHaveBeenCalledOnce();
    });

    // 【補足】既存の名前の後ろに追加し、すでに含まれる名前（telegram）は重複追加しない。
    it('appends after the committed names and skips names already committed', async () => {
      const test = setup();
      await test.manager.setSelection({ mode: 'names', names: ['telegram'] });

      await test.manager.addChannels(['feishu', 'telegram']);

      expect(test.manager.committedChannelNames()).toEqual([
        'telegram',
        'feishu',
      ]);
    });

    // 【補足】追加する名前がすべて確定済みなら changed: false で、解決処理（resolveGroups）も呼ばない。
    it('changes nothing when every name is already committed', async () => {
      const test = setup();
      await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
      const resolutions = test.resolveGroups.mock.calls.length;

      const result = await test.manager.addChannels(['telegram']);

      expect(result.changed).toBe(false);
      expect(test.resolveGroups).toHaveBeenCalledTimes(resolutions);
    });

    // 【補足】'all'（全チャネル）選択中は個別の追加は意味がないので、何も変えない。
    it('leaves a committed all selection alone', async () => {
      const test = setup();
      await test.manager.setSelection({ mode: 'all' });

      const result = await test.manager.addChannels(['feishu']);

      expect(result.changed).toBe(false);
      expect(test.manager.state().selection).toEqual({ mode: 'all' });
    });

    // 【補足】キューに並んだ addChannels は、実行時点で前の操作が確定した選択を基に追加する（キュー投入時点の
    // 選択を基にすると、後の操作が前の操作の結果を上書きして消してしまう）。
    it('builds on every change queued before it', async () => {
      const test = setup();

      // Neither has committed when the second is queued; each must see what
      // the one before it committed, because a commit replaces the selection.
      // 日本語
      // 2 つ目をキューに入れた時点ではどちらもまだ確定していない。確定は選択全体を置き換えるので、
      // それぞれが直前の操作の確定結果を見て動く必要がある。
      await Promise.all([
        test.manager.addChannels(['telegram']),
        test.manager.addChannels(['feishu']),
      ]);

      expect(test.manager.committedChannelNames()).toEqual([
        'telegram',
        'feishu',
      ]);
    });

    // 【補足】addChannels の precondition（実行条件）はキュー投入時ではなく、順番が回ってきた時点で評価される。
    // gate（手動で解決する Promise）で 1 つ目の setSelection を待たせ、その間に条件を false に変えると、
    // 2 つ目の追加は何も変更しない（changed: false）ことを確認する。待っている間に状況が変わるケースへの備え。
    it('evaluates its precondition when its turn comes, not when it is queued', async () => {
      const test = setup();
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      test.resolveGroups.mockImplementationOnce(async (selection) => {
        await gate;
        return workspaceGroups(selection);
      });
      const first = test.manager.setSelection({
        mode: 'names',
        names: ['telegram'],
      });
      let allowed = true;
      const second = test.manager.addChannels(['feishu'], {
        precondition: () => allowed,
      });
      // Something turns hosting off while the addition waits in the lane.
      // 追加がレーンで待っている間に、何かがホスティング（チャネルの実行）を無効にする。
      allowed = false;
      release?.();
      await first;

      const result = await second;

      expect(result.changed).toBe(false);
      expect(test.manager.committedChannelNames()).toEqual(['telegram']);
    });

    // 【補足】shutdown 後の追加は daemon_draining エラーで拒否する。
    it('refuses once the manager is shutting down', async () => {
      const test = setup();
      await test.manager.shutdown();

      await expect(
        test.manager.addChannels(['telegram']),
      ).rejects.toMatchObject({ code: 'daemon_draining' });
    });
  });

  // 【補足】ワークスペースを恒久的に削除（permanent: true）すると、そのワークスペースのチャネル（secondary-bot）は
  // 確定済み選択から取り除かれる。取り除かないと、次に別のチャネル（new-bot）を有効化するとき、存在しない
  // secondary-bot の解決に失敗して有効化できなくなる（resolveGroups の偽実装はそのエラーを再現している）。
  it('prunes a permanently removed workspace before starting another channel', async () => {
    const test = setup();
    let secondaryRemoved = false;
    test.resolveGroups.mockImplementation(async (selection) => {
      if (
        secondaryRemoved &&
        selection.mode === 'names' &&
        selection.names.includes('secondary-bot')
      ) {
        throw new Error(
          'Channel "secondary-bot" is not configured in any registered workspace, or its "cwd" points outside them.',
        );
      }
      return splitWorkspaceGroups(selection);
    });
    await test.manager.setSelection({
      mode: 'names',
      names: ['primary-bot', 'secondary-bot'],
    });
    secondaryRemoved = true;

    await test.manager.removeWorkspace(SECONDARY, { permanent: true });

    expect(test.manager.committedChannelNames()).toEqual(['primary-bot']);
    await expect(
      test.manager.setChannelEnabled(
        { name: 'new-bot', workspaceCwd: PRIMARY },
        true,
      ),
    ).resolves.toMatchObject({ changed: true });
    expect(test.resolveGroups).toHaveBeenLastCalledWith(
      { mode: 'names', names: ['primary-bot', 'new-bot'] },
      'set',
    );
  });

  // 【補足】一時的な除去（permanent なし）では確定済みのチャネル名を残し、グループの removeWorkspace /
  // restoreWorkspace にそのまま委譲することを確認する（復元時に同じチャネルで再開できるように）。
  it('preserves committed channels for a temporary workspace removal', async () => {
    const test = setup();
    test.resolveGroups.mockImplementation(async (selection) =>
      splitWorkspaceGroups(selection),
    );
    await test.manager.setSelection({
      mode: 'names',
      names: ['primary-bot', 'secondary-bot'],
    });

    await test.manager.removeWorkspace(SECONDARY);
    await test.manager.restoreWorkspace(SECONDARY);

    expect(test.manager.committedChannelNames()).toEqual([
      'primary-bot',
      'secondary-bot',
    ]);
    expect(test.group.removeWorkspace).toHaveBeenCalledOnce();
    expect(vi.mocked(test.group.removeWorkspace).mock.calls[0]![0]).toBe(
      SECONDARY,
    );
    expect(test.group.restoreWorkspace).toHaveBeenCalledWith(SECONDARY);
  });

  // 【補足】恒久削除で最後のチャネルがなくなったら、マネージャーは無効状態になり lease を解放する。
  it('releases the lease when permanent removal clears the final channel', async () => {
    const test = setup();
    test.resolveGroups.mockImplementation(async (selection) =>
      splitWorkspaceGroups(selection),
    );
    await test.manager.setSelection({
      mode: 'names',
      names: ['secondary-bot'],
    });

    await test.manager.removeWorkspace(SECONDARY, { permanent: true });

    expect(test.manager.state()).toMatchObject({
      enabled: false,
      selection: null,
      workers: [],
    });
    expect(test.releaseLease).toHaveBeenCalledOnce();
  });

  // 【補足】最後のチャネルを恒久削除する際、グループの removeWorkspace が失敗してもエラーは返しつつ、
  // グループを停止して lease を解放し、無効状態にする（チャネルがない状態で lease を握り続けないため）。
  it('releases the lease when final channel removal reports a failure', async () => {
    const group = fakeGroup({
      removeWorkspace: vi.fn(async () => {
        throw new Error('worker cleanup failed');
      }),
    });
    const test = setup(group);
    test.resolveGroups.mockImplementation(async (selection) =>
      splitWorkspaceGroups(selection),
    );
    await test.manager.setSelection({
      mode: 'names',
      names: ['secondary-bot'],
    });

    await expect(
      test.manager.removeWorkspace(SECONDARY, { permanent: true }),
    ).rejects.toThrow('worker cleanup failed');

    expect(test.manager.state()).toMatchObject({
      enabled: false,
      selection: null,
      workers: [],
    });
    expect(group.stop).toHaveBeenCalledOnce();
    expect(test.releaseLease).toHaveBeenCalledOnce();
  });

  // 【補足】ワーカー除去が失敗しても、恒久削除されたワークスペースのチャネルは確定済み選択から取り除き、
  // onCommittedSelection（設定の永続化などに使われる）にも更新後の選択を通知することを確認する。
  it('prunes permanent state even when worker removal reports a failure', async () => {
    const group = fakeGroup({
      removeWorkspace: vi.fn(async () => {
        throw new Error('worker cleanup failed');
      }),
    });
    const test = setup(group);
    test.resolveGroups.mockImplementation(async (selection) =>
      splitWorkspaceGroups(selection),
    );
    await test.manager.setSelection({
      mode: 'names',
      names: ['primary-bot', 'secondary-bot'],
    });

    await expect(
      test.manager.removeWorkspace(SECONDARY, { permanent: true }),
    ).rejects.toThrow('worker cleanup failed');

    expect(test.manager.committedChannelNames()).toEqual(['primary-bot']);
    expect(test.onCommittedSelection).toHaveBeenLastCalledWith(
      { mode: 'names', names: ['primary-bot'] },
      [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['primary-bot'] },
        },
      ],
    );
  });

  // 【補足】無効状態からの setSelection はグループを作成・起動して created: true を返し、
  // 同じ選択で再度呼ぶ（HTTP の PUT を繰り返す想定）と、健全なら何もしない（冪等: changed: false）。
  // 状態通知は starting（pendingSelection 付き）を経て idle（enabled: true）になる。
  it('enables a disabled manager and makes an equal healthy PUT idempotent', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };

    const enabled = await test.manager.setSelection(selection);
    const unchanged = await test.manager.setSelection(selection);

    expect(enabled).toMatchObject({
      changed: true,
      replaced: false,
      created: true,
    });
    expect(unchanged).toMatchObject({
      changed: false,
      replaced: false,
      created: false,
    });
    expect(test.reserveLease).toHaveBeenCalledTimes(1);
    expect(test.group.start).toHaveBeenCalledTimes(1);
    expect(test.group.reconcile).not.toHaveBeenCalled();
    expect(test.onCommittedSelection).toHaveBeenCalledTimes(1);
    expect(test.onCommittedSelection).toHaveBeenCalledWith(
      selection,
      workspaceGroups(selection),
    );
    expect(test.onStateChange).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        pendingSelection: selection,
        transition: 'starting',
      }),
    );
    expect(test.onStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        selection,
        transition: 'idle',
      }),
    );
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection,
      transition: 'idle',
    });
  });

  // 【補足】refreshWorkspaces（ワークスペースの追加・削除に追従）は 'reload' モードで再解決し、
  // force なしで reconcile する（変更のないワーカーは再起動しない）。
  it('refreshes workspace topology without forcing unchanged workers', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);

    await test.manager.refreshWorkspaces();

    expect(test.resolveGroups).toHaveBeenLastCalledWith(selection, 'reload');
    expect(test.group.reconcile).toHaveBeenCalledWith(
      workspaceGroups(selection),
    );
    expect(test.onCommittedSelection).toHaveBeenCalledTimes(2);
  });

  // 【補足】refreshWorkspaces の reconcile 失敗は channel_worker_start_failed に分類して返し、
  // 遷移状態は idle に戻し、確定済み選択も維持する。
  it('restores idle and classifies workspace topology reconcile failures', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);
    vi.mocked(test.group.reconcile).mockRejectedValueOnce(
      new ChannelWorkerReconcileError('secondary failed', {
        rolledBack: true,
      }),
    );

    await expect(test.manager.refreshWorkspaces()).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
    });
    expect(test.manager.state()).toMatchObject({
      transition: 'idle',
      selection,
    });
  });

  // 【補足】再解決（resolveGroups）自体が失敗した場合も、遷移状態を idle に戻す（reconciling のまま固まらない）。
  it('restores idle when workspace topology resolution fails', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);
    test.resolveGroups.mockRejectedValueOnce(new Error('settings invalid'));

    await expect(test.manager.refreshWorkspaces()).rejects.toThrow(
      'settings invalid',
    );
    expect(test.manager.state()).toMatchObject({
      transition: 'idle',
      selection,
    });
  });

  // 【補足】resolveGroups の await 中に killAllSync（強制終了）が呼ばれたら、解決が終わっても reconcile せず
  // daemon_draining で失敗する。await の前後で状態が変わりうる（非同期処理の再入）ため、await 後に再確認が必要。
  it('does not reconcile after forced shutdown interrupts workspace refresh', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);
    let releaseGroups!: () => void;
    test.resolveGroups.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseGroups = () => resolve(workspaceGroups(selection));
        }),
    );

    const refreshing = test.manager.refreshWorkspaces();
    await vi.waitFor(() => expect(test.resolveGroups).toHaveBeenCalledTimes(2));
    test.manager.killAllSync();
    releaseGroups();

    await expect(refreshing).rejects.toMatchObject({ code: 'daemon_draining' });
    expect(test.group.reconcile).not.toHaveBeenCalled();
  });

  // 【補足】起動時の startInitial は 'initial' モードで解決し、lease を予約してグループを起動する。
  it('starts the initial selection through the boot-time path', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };

    await test.manager.startInitial(selection);

    expect(test.resolveGroups).toHaveBeenCalledWith(selection, 'initial');
    expect(test.reserveLease).toHaveBeenCalledWith(selection);
    expect(test.group.start).toHaveBeenCalledTimes(1);
    expect(test.manager.state()).toMatchObject({ enabled: true, selection });
  });

  // 【補足】グループがまだないうちに始まった drain も記憶しておき、新しく作ったグループに対して
  // start より前に beginWorkspaceDrain を適用することを確認する（invocationCallOrder で呼び出し順を比較）。
  // 順序が逆だと、閉じようとしているワークスペースでワーカーが一瞬起動してしまう。
  it('applies an existing workspace drain before a newly created group starts', async () => {
    const test = setup();

    test.manager.beginWorkspaceDrain(PRIMARY);
    await test.manager.setSelection({
      mode: 'names',
      names: ['telegram'],
    });

    expect(test.group.beginWorkspaceDrain).toHaveBeenCalledWith(PRIMARY);
    expect(
      vi.mocked(test.group.beginWorkspaceDrain).mock.invocationCallOrder[0]!,
    ).toBeLessThan(vi.mocked(test.group.start).mock.invocationCallOrder[0]!);
  });

  // 【補足】起動時（startInitial）にグループの生成が失敗しても、起動経路で予約した lease は解放しない（rolledBack: false）。
  // 【推測】起動時の lease はデーモン本体（run-qwen-serve.ts）が管理しているため、マネージャーが勝手に手放さない設計。
  it('keeps the boot-time lease reserved when group construction fails', async () => {
    const test = setup();
    test.createGroup.mockImplementationOnce(() => {
      throw new Error('group construction failed');
    });

    await expect(
      test.manager.startInitial({ mode: 'names', names: ['telegram'] }),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: false,
    });

    expect(test.releaseLease).not.toHaveBeenCalled();
    expect(test.manager.state()).toMatchObject({ enabled: true });
  });

  // 【補足】同じ選択の有効化が同時に 2 回来た場合、実際にグループを作った最初の呼び出しだけ created: true になる。
  // API 応答（新規作成か既存か）を正しく返すための検証。
  it('marks only the first concurrent enable as created', async () => {
    let releaseStart!: () => void;
    const group = fakeGroup({
      start: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseStart = resolve;
          }),
      ),
    });
    const test = setup(group);
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };

    const first = test.manager.setSelection(selection);
    const second = test.manager.setSelection(selection);
    await vi.waitFor(() => expect(group.start).toHaveBeenCalledTimes(1));
    releaseStart();

    await expect(first).resolves.toMatchObject({ created: true });
    await expect(second).resolves.toMatchObject({ created: false });
  });

  // 【補足】同じ選択でもワーカーが不健全（isHealthy() が false）なら、冪等扱いにせず reconcile して回復を試みる。
  it('reconciles an unhealthy worker when reapplying the same selection', async () => {
    const group = fakeGroup({ isHealthy: vi.fn(() => false) });
    const test = setup(group);
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };

    await test.manager.setSelection(selection);
    const recovered = await test.manager.setSelection(selection);

    expect(group.reconcile).toHaveBeenCalledWith(workspaceGroups(selection), {
      onRollingBack: expect.any(Function),
    });
    expect(recovered).toMatchObject({
      changed: true,
      replaced: false,
      created: false,
    });
  });

  // 【補足】要求した telegram・discord のうち telegram しか接続できていない場合、失敗ではなく
  // partial: true（部分的に準備完了）として成功を返す。
  it('reports partial readiness without treating it as a failed enable', async () => {
    const group = fakeGroup({
      snapshots: () => [
        workerSnapshot({
          channels: ['telegram'],
          requestedChannels: ['telegram', 'discord'],
        }),
      ],
    });
    const test = setup(group);

    await expect(
      test.manager.setSelection({
        mode: 'names',
        names: ['telegram', 'discord'],
      }),
    ).resolves.toMatchObject({ partial: true, changed: true });
  });

  // 【補足】すでに有効な状態で選択を置き換える場合は reconcile で差し替え（replaced: true）、lease は再予約しない。
  // グループの reconcile が changed: false を返しても、選択自体が変わったので changed: true になる。
  it('reconciles replacements without reacquiring the existing lease', async () => {
    const test = setup();
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    vi.mocked(test.group.reconcile).mockResolvedValueOnce({
      changed: false,
      workers: test.group.snapshots(),
    });

    const result = await test.manager.setSelection({
      mode: 'names',
      names: ['discord'],
    });

    expect(result).toMatchObject({ changed: true, replaced: true });
    expect(test.reserveLease).toHaveBeenCalledTimes(1);
    expect(test.group.reconcile).toHaveBeenCalledWith(
      workspaceGroups({ mode: 'names', names: ['discord'] }),
      { onRollingBack: expect.any(Function) },
    );
  });

  // 【補足】reload の解決失敗時も遷移を idle に戻し、pendingSelection（変更中の選択）を状態から消す。
  it('restores an idle transition when reload group resolution fails', async () => {
    const test = setup();
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    test.resolveGroups.mockRejectedValueOnce(new Error('settings invalid'));

    await expect(test.manager.reload()).rejects.toThrow('settings invalid');
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      transition: 'idle',
    });
    expect(test.manager.state()).not.toHaveProperty('pendingSelection');
  });

  // 【補足】reload は force: true で全ワーカーを作り直し、配列の先頭ではなく primary ワークスペースの
  // スナップショットを返すことを確認する（snapshots は secondary が先に並ぶように仕込んである）。
  it('force-reconciles reload and returns the primary snapshot', async () => {
    const primary = workerSnapshot();
    const secondary = workerSnapshot({
      workspaceId: 'secondary',
      workspaceCwd: '/ws/secondary',
      primary: false,
    });
    const group = fakeGroup({
      snapshots: vi.fn(() => [secondary, primary]),
    });
    const test = setup(group);
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);

    await expect(test.manager.reload()).resolves.toEqual(primary);

    expect(test.resolveGroups).toHaveBeenLastCalledWith(selection, 'reload');
    expect(group.reconcile).toHaveBeenLastCalledWith(
      workspaceGroups(selection),
      { force: true, onRollingBack: expect.any(Function) },
    );
  });

  // 【補足】reloadWorkspace(PRIMARY, 'telegram') は forceWorkspaceCwd で PRIMARY だけを作り直す。
  // 再解決の結果に他ワークスペースの変更（changed-elsewhere）が含まれていても、確定済みのグループ構成は
  // 元のまま（initialGroups）で通知されることを確認する（対象外のワークスペースの変更は適用しない）。
  it('reloads only the requested workspace worker', async () => {
    const primary = workerSnapshot();
    const secondary = workerSnapshot({
      workspaceId: 'secondary',
      workspaceCwd: '/ws/secondary',
      primary: false,
    });
    const initialGroups: ChannelWorkspaceGroup[] = [
      {
        workspaceCwd: PRIMARY,
        selection: { mode: 'names', names: ['telegram'] },
      },
      {
        workspaceCwd: '/ws/secondary',
        selection: { mode: 'names', names: ['feishu'] },
      },
    ];
    const targetGroups: ChannelWorkspaceGroup[] = [
      initialGroups[0]!,
      {
        workspaceCwd: '/ws/secondary',
        selection: { mode: 'names', names: ['changed-elsewhere'] },
      },
    ];
    const group = fakeGroup({ snapshots: vi.fn(() => [primary, secondary]) });
    const test = setup(group);
    test.resolveGroups
      .mockResolvedValueOnce(initialGroups)
      .mockResolvedValueOnce(targetGroups);
    await test.manager.setSelection({
      mode: 'names',
      names: ['telegram', 'feishu'],
    });

    await expect(
      test.manager.reloadWorkspace(PRIMARY, 'telegram'),
    ).resolves.toEqual(primary);

    expect(group.reconcile).toHaveBeenLastCalledWith(targetGroups, {
      forceWorkspaceCwd: PRIMARY,
      onRollingBack: expect.any(Function),
    });
    expect(test.onCommittedSelection).toHaveBeenLastCalledWith(
      { mode: 'names', names: ['telegram', 'feishu'] },
      initialGroups,
    );
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。$label がテスト名に埋め込まれる。
  // 設定ファイルの編集で、リロード対象チャネル 'bot' が別ワークスペースへ移った場合・どこにも属さなくなった場合、
  // 対象を限定したリロードは channel_runtime_owner_mismatch で拒否し、reconcile も確定済み構成の変更もしない。
  // 指定ワークスペースの再起動のつもりが、別ワークスペースのチャネルを動かしてしまうのを防ぐ。
  it.each([
    {
      label: 'moves to another workspace',
      targetGroups: [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names' as const, names: ['other'] },
        },
        {
          workspaceCwd: '/ws/secondary',
          selection: { mode: 'names' as const, names: ['feishu', 'bot'] },
        },
      ],
    },
    {
      label: 'becomes ownerless',
      targetGroups: [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names' as const, names: ['other'] },
        },
        {
          workspaceCwd: '/ws/secondary',
          selection: { mode: 'names' as const, names: ['feishu'] },
        },
      ],
    },
  ])(
    'rejects targeted reload when the edited channel $label',
    async ({ targetGroups }) => {
      const initialGroups: ChannelWorkspaceGroup[] = [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['bot', 'other'] },
        },
        {
          workspaceCwd: '/ws/secondary',
          selection: { mode: 'names', names: ['feishu'] },
        },
      ];
      const test = setup();
      test.resolveGroups
        .mockResolvedValueOnce(initialGroups)
        .mockResolvedValueOnce(targetGroups);
      await test.manager.setSelection({
        mode: 'names',
        names: ['bot', 'other', 'feishu'],
      });
      vi.mocked(test.group.reconcile).mockClear();

      await expect(
        test.manager.reloadWorkspace(PRIMARY, 'bot'),
      ).rejects.toMatchObject({ code: 'channel_runtime_owner_mismatch' });

      expect(test.group.reconcile).not.toHaveBeenCalled();
      expect(test.onCommittedSelection).toHaveBeenLastCalledWith(
        { mode: 'names', names: ['bot', 'other', 'feishu'] },
        initialGroups,
      );
    },
  );

  // 【補足】setSelection の第 2 引数 requiredOwner（このチャネルはこのワークスペースが所有しているはず）と
  // 解決結果が食い違う場合（bot が SECONDARY に解決された）、グループ作成・lease 予約・状態通知の前に拒否する。
  it('rejects a required owner mismatch before reconciling selection', async () => {
    const test = setup();
    test.resolveGroups.mockResolvedValueOnce([
      {
        workspaceCwd: '/ws/secondary',
        selection: { mode: 'names', names: ['bot'] },
      },
    ]);

    await expect(
      test.manager.setSelection(
        { mode: 'names', names: ['bot'] },
        { name: 'bot', workspaceCwd: PRIMARY },
      ),
    ).rejects.toMatchObject({ code: 'channel_runtime_owner_mismatch' });

    expect(test.createGroup).not.toHaveBeenCalled();
    expect(test.group.reconcile).not.toHaveBeenCalled();
    expect(test.reserveLease).not.toHaveBeenCalled();
    expect(test.onStateChange).not.toHaveBeenCalled();
  });

  // 【補足】reload 失敗時に、下位から来た起動失敗の詳細（どのワークスペースのどのチャネルが失敗したか）を
  // そのまま ChannelWorkerControlError に引き継ぎ、状態は元の選択のまま idle に戻ることを確認する。
  it('preserves workspace-attributed startup failures from reload', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);
    vi.mocked(test.group.reconcile).mockRejectedValueOnce(
      new ChannelWorkerReconcileError('reload failed', {
        rolledBack: true,
        startupFailures: [
          {
            workspaceCwd: '/ws/secondary',
            channel: 'telegram',
            phase: 'connect',
            code: 'ECONNREFUSED',
            message: 'connection refused',
          },
        ],
      }),
    );

    await expect(test.manager.reload()).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
      startupFailures: [
        {
          workspaceCwd: '/ws/secondary',
          channel: 'telegram',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message: 'connection refused',
        },
      ],
    });
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection,
      transition: 'idle',
    });
  });

  // 【補足】reload の解決待ちの間に killAllSync が呼ばれたら、reconcile せず daemon_draining で失敗する。
  it('does not reconcile after forced shutdown interrupts reload resolution', async () => {
    const test = setup();
    const selection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(selection);
    let releaseGroups!: () => void;
    test.resolveGroups.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseGroups = () => resolve(workspaceGroups(selection));
        }),
    );

    const reloading = test.manager.reload();
    await vi.waitFor(() =>
      expect(test.resolveGroups).toHaveBeenLastCalledWith(selection, 'reload'),
    );
    test.manager.killAllSync();
    releaseGroups();

    await expect(reloading).rejects.toMatchObject({ code: 'daemon_draining' });
    expect(test.group.reconcile).not.toHaveBeenCalled();
  });

  // 【補足】置き換えの reconcile が失敗して元に戻せた（rolledBack: true）場合、確定済み選択は旧選択のまま、
  // 有効状態も維持し、lease も解放しない。
  it('keeps the old committed selection when reconcile rolls back', async () => {
    const group = fakeGroup();
    const test = setup(group);
    const oldSelection: ServeChannelSelection = {
      mode: 'names',
      names: ['telegram'],
    };
    await test.manager.setSelection(oldSelection);
    vi.mocked(group.reconcile).mockRejectedValueOnce(
      new ChannelWorkerReconcileError('discord failed', {
        rolledBack: true,
      }),
    );

    await expect(
      test.manager.setSelection({ mode: 'names', names: ['discord'] }),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
    });
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection: oldSelection,
      transition: 'idle',
    });
    expect(test.releaseLease).not.toHaveBeenCalled();
  });

  // 【補足】reconcile が onRollingBack コールバックを呼ぶと、マネージャーの遷移状態が 'rolling_back' になり
  // （UI でロールバック中と表示できる）、ロールバック完了後に idle に戻ることを確認する。
  it('publishes rolling_back while a failed replacement restores old workers', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    let releaseRollback!: () => void;
    vi.mocked(group.reconcile).mockImplementationOnce(
      async (_groups, options) => {
        options?.onRollingBack?.();
        await new Promise<void>((resolve) => {
          releaseRollback = resolve;
        });
        throw new ChannelWorkerReconcileError('replacement failed', {
          rolledBack: true,
        });
      },
    );

    const replacing = test.manager.setSelection({
      mode: 'names',
      names: ['discord'],
    });
    await vi.waitFor(() => {
      expect(test.manager.state()).toMatchObject({
        transition: 'rolling_back',
        pendingSelection: { mode: 'names', names: ['discord'] },
      });
    });
    releaseRollback();
    await expect(replacing).rejects.toMatchObject({ rolledBack: true });
    expect(test.manager.state().transition).toBe('idle');
  });

  // 【補足】初回起動が失敗し、さらに後始末の stop も失敗（子プロセスの終了を確認できない）した場合:
  //   1. エラーは rolledBack: false・rollbackError・起動失敗の詳細を含む。
  //   2. グループと lease は保持したまま（enabled: true、selection: null）にする。子プロセスが生きているかもしれないため。
  //   3. 後で stopSelection（HTTP の DELETE 相当）を呼ぶと stop を再試行し、成功したら lease を解放する。
  it('retains a failed first-start group and lease until DELETE confirms stop', async () => {
    const group = fakeGroup();
    vi.mocked(group.start).mockRejectedValueOnce(
      new ChannelWorkerStartupError('spawn failed', {
        workspaceCwd: PRIMARY,
        startupFailures: [
          {
            channel: 'telegram',
            phase: 'connect',
            message: 'provider failed',
          },
        ],
      }),
    );
    vi.mocked(group.stop)
      .mockRejectedValueOnce(new Error('exit not observed'))
      .mockResolvedValueOnce(undefined);
    const test = setup(group);

    await expect(
      test.manager.setSelection({ mode: 'names', names: ['telegram'] }),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: false,
      rollbackError: 'exit not observed',
      startupFailures: [
        expect.objectContaining({
          workspaceCwd: PRIMARY,
          message: 'provider failed',
        }),
      ],
    });
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection: null,
    });
    expect(test.releaseLease).not.toHaveBeenCalled();

    await expect(test.manager.stopSelection()).resolves.toMatchObject({
      changed: true,
      state: { enabled: false },
    });
    expect(group.stop).toHaveBeenCalledTimes(2);
    expect(test.releaseLease).toHaveBeenCalledTimes(1);
  });

  // 【補足】初回起動の失敗をきれいに巻き戻せた場合、エラーには試行時の起動失敗の詳細（truncated フラグ含む）を返し、
  // 現在の状態は「完全に無効」に戻る。また返したエラーの startupFailures を書き換えても元の例外オブジェクトに
  // 影響しない（コピーして保持している）ことも確認する。
  it('returns attempted startup failures while current state reflects successful rollback', async () => {
    const group = fakeGroup();
    const startupError = new ChannelWorkerStartupError('worker failed', {
      workspaceCwd: PRIMARY,
      startupFailures: [
        {
          channel: 'telegram',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message: 'connection refused',
        },
      ],
      startupFailuresTruncated: true,
    });
    vi.mocked(group.start).mockRejectedValueOnce(startupError);
    const test = setup(group);

    const error = await test.manager
      .setSelection({ mode: 'names', names: ['telegram'] })
      .catch((value: unknown) => value);

    expect(error).toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
      startupFailuresTruncated: true,
      startupFailures: [
        {
          workspaceCwd: PRIMARY,
          channel: 'telegram',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message: 'connection refused',
        },
      ],
    });
    expect(test.manager.state()).toEqual({
      enabled: false,
      selection: null,
      transition: 'idle',
      workers: [],
    });
    (error as ChannelWorkerControlError).startupFailures![0]!.message =
      'mutated';
    expect(startupError.startupFailures![0]!.message).toBe(
      'connection refused',
    );
  });

  // 【補足】ロールバックも失敗した場合、rollbackError を付けつつ、元の原因（discord の invalid token）を
  // startupFailures から失わないことを確認する。
  it('does not replace attempted failures with a reconcile rollback error', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    vi.mocked(group.reconcile).mockRejectedValueOnce(
      new ChannelWorkerReconcileError('replacement failed', {
        rolledBack: false,
        rollbackError: 'restore failed',
        startupFailures: [
          {
            workspaceCwd: PRIMARY,
            channel: 'discord',
            phase: 'connect',
            message: 'invalid token',
          },
        ],
      }),
    );

    await expect(
      test.manager.setSelection({ mode: 'names', names: ['discord'] }),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: false,
      rollbackError: 'restore failed',
      startupFailures: [
        expect.objectContaining({
          workspaceCwd: PRIMARY,
          channel: 'discord',
          message: 'invalid token',
        }),
      ],
    });
  });

  // 【補足】グループ生成が失敗し、その後始末の lease 解放も失敗した場合、ワーカーはないが lease だけ残っている
  // 状態として enabled: true を維持する。これにより stopSelection（DELETE）で解放を再試行できる（計 2 回）。
  it('keeps a lease-only failure enabled so DELETE can retry its release', async () => {
    const test = setup();
    test.createGroup.mockImplementationOnce(() => {
      throw new Error('group construction failed');
    });
    test.releaseLease
      .mockImplementationOnce(() => {
        throw new Error('lease release failed');
      })
      .mockImplementationOnce(() => {});

    await expect(
      test.manager.setSelection({ mode: 'names', names: ['telegram'] }),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: false,
      rollbackError: 'lease release failed',
    });
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection: null,
      transition: 'idle',
      workers: [],
    });

    await expect(test.manager.stopSelection()).resolves.toMatchObject({
      changed: true,
      state: { enabled: false },
    });
    expect(test.releaseLease).toHaveBeenCalledTimes(2);
  });

  // 【補足】stopSelection でグループの停止が失敗したら（子プロセスがまだ生きている可能性）、lease を解放しない。
  // 解放すると、別のデーモンが同じ Bot で起動して二重接続になる恐れがある。
  it('does not release the lease when stop cannot confirm child exit', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    vi.mocked(group.stop).mockRejectedValueOnce(new Error('still alive'));

    await expect(test.manager.stopSelection()).rejects.toMatchObject({
      code: 'channel_worker_stop_failed',
    });
    expect(test.manager.state()).toMatchObject({ enabled: true });
    expect(test.releaseLease).not.toHaveBeenCalled();
  });

  // 【補足】停止は成功したが lease 解放が失敗した場合、ワーカーは片付け済み（workers: []）として記録し、
  // 再度の stopSelection では stop を繰り返さず（stop は 1 回のみ）lease 解放だけを再試行する。
  it('clears a confirmed-stopped group when lease release fails and retries', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    test.releaseLease.mockImplementationOnce(() => {
      throw new Error('lease owner changed');
    });

    await expect(test.manager.stopSelection()).rejects.toMatchObject({
      code: 'channel_worker_stop_failed',
    });
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection: { mode: 'names', names: ['telegram'] },
      workers: [],
    });

    await expect(test.manager.stopSelection()).resolves.toMatchObject({
      changed: true,
      state: { enabled: false },
    });
    expect(group.stop).toHaveBeenCalledTimes(1);
    expect(test.releaseLease).toHaveBeenCalledTimes(2);
  });

  // 【補足】shutdown が一度始まったら（latch＝元に戻らないフラグ）、Webhook タスクはグループに渡さず拒否する。
  it('rejects webhook work after shutdown latches', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });

    await test.manager.shutdown();

    await expect(
      test.manager.enqueueWebhookTask({
        channelName: 'telegram',
        source: 'alerts',
        eventType: 'failed',
        targetRef: 'default',
        title: 'Build failed',
        payload: {},
      }),
    ).rejects.toMatchObject({ code: 'channel_worker_unavailable' });
    expect(group.enqueueWebhookTask).not.toHaveBeenCalled();
  });

  // 【補足】shutdown がワーカーの停止を待っている最中の配信リクエストは、'Daemon is shutting down.' で拒否する。
  it('rejects delivery while shutdown is draining workers', async () => {
    let releaseStop!: () => void;
    const group = fakeGroup({
      stop: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseStop = resolve;
          }),
      ),
    });
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });

    const shutdown = test.manager.shutdown();
    await vi.waitFor(() => expect(group.stop).toHaveBeenCalled());

    await expect(
      test.manager.deliverChannelMessage(PRIMARY, {
        deliveryId: 'task-1:1000',
        channelName: 'telegram',
        target: { type: 'chat', id: 'group-42' },
        text: 'daily result',
      }),
    ).rejects.toMatchObject({
      code: 'channel_worker_unavailable',
      message: 'Daemon is shutting down.',
    });
    expect(group.deliverChannelMessage).not.toHaveBeenCalled();

    releaseStop();
    await shutdown;
  });

  // 【補足】配信はワークスペース指定付きで確定済みグループの deliverChannelMessage へ委譲される（引数順は request, workspaceCwd）。
  it('routes delivery through the committed group and exact workspace', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({
      mode: 'names',
      names: ['telegram'],
    });
    const delivery = {
      deliveryId: 'task-1:1000',
      channelName: 'telegram',
      target: { type: 'chat' as const, id: 'group-42' },
      text: 'daily result',
    };

    await expect(
      test.manager.deliverChannelMessage(PRIMARY, delivery),
    ).resolves.toEqual({ delivered: true });
    expect(group.deliverChannelMessage).toHaveBeenCalledWith(delivery, PRIMARY);
  });

  // 【補足】有効化の途中で shutdown が呼ばれ、その後に投入された setSelection は daemon_draining で拒否される。
  // 先に始まっていた有効化は完了し、shutdown で lease が 1 回だけ解放される。
  it('serializes mutations and rejects queued work once shutdown latches', async () => {
    let releaseStart!: () => void;
    const group = fakeGroup({
      start: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseStart = resolve;
          }),
      ),
    });
    const test = setup(group);
    const enabling = test.manager.setSelection({
      mode: 'names',
      names: ['telegram'],
    });
    await vi.waitFor(() => expect(group.start).toHaveBeenCalled());
    const shutdown = test.manager.shutdown();
    const queuedSet = test.manager.setSelection({
      mode: 'names',
      names: ['discord'],
    });

    releaseStart();
    await enabling;
    await shutdown;
    await expect(queuedSet).rejects.toBeInstanceOf(ChannelWorkerControlError);
    await expect(queuedSet).rejects.toMatchObject({ code: 'daemon_draining' });
    expect(test.releaseLease).toHaveBeenCalledTimes(1);
  });

  // 【補足】shutdown より前にキューに入った変更（discord → feishu）は、投入順（FIFO）にすべて完了してから
  // shutdown がグループを停止することを確認する。受け付けた操作を黙って捨てないため。
  it('finishes mutations queued before shutdown in FIFO order', async () => {
    const group = fakeGroup();
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });
    let releaseFirst!: () => void;
    vi.mocked(group.reconcile).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () =>
            resolve({ changed: true, workers: group.snapshots() });
        }),
    );

    const first = test.manager.setSelection({
      mode: 'names',
      names: ['discord'],
    });
    const second = test.manager.setSelection({
      mode: 'names',
      names: ['feishu'],
    });
    const shutdown = test.manager.shutdown();
    await vi.waitFor(() => expect(group.reconcile).toHaveBeenCalledTimes(1));
    releaseFirst();

    await expect(first).resolves.toMatchObject({ changed: true });
    await expect(second).resolves.toMatchObject({ changed: true });
    await shutdown;
    expect(group.reconcile).toHaveBeenCalledTimes(2);
    expect(group.stop).toHaveBeenCalledTimes(1);
  });

  // 【補足】shutdown がワーカー停止を待つ間は遷移状態が 'stopping' になり、完了後は無効・idle になる。
  it('publishes stopping while daemon shutdown waits for workers', async () => {
    let releaseStop!: () => void;
    const group = fakeGroup({
      stop: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseStop = resolve;
          }),
      ),
    });
    const test = setup(group);
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });

    const shutdown = test.manager.shutdown();
    await vi.waitFor(() => {
      expect(test.manager.state().transition).toBe('stopping');
    });
    releaseStop();
    await shutdown;

    expect(test.manager.state()).toMatchObject({
      enabled: false,
      transition: 'idle',
    });
  });

  // 【補足】killAllSync（プロセス終了直前などの同期的な強制終了）はグループの killAllSync を呼ぶだけで、
  // lease の解放や状態のクリアはしない（同期処理の中で非同期の後始末はできず、子の終了確認もできないため）。
  it('keeps the lease and worker references during synchronous forced shutdown', async () => {
    const test = setup();
    await test.manager.setSelection({ mode: 'names', names: ['telegram'] });

    test.manager.killAllSync();

    expect(test.group.killAllSync).toHaveBeenCalledTimes(1);
    expect(test.releaseLease).not.toHaveBeenCalled();
    expect(test.manager.state()).toMatchObject({ enabled: true });
  });

  // 【補足】有効化の解決待ち中に killAllSync が呼ばれたら、lease 予約・グループ作成・起動を一切行わず失敗する。
  it('does not create a worker after forced shutdown interrupts group resolution', async () => {
    const test = setup();
    let releaseGroups!: () => void;
    test.resolveGroups.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseGroups = () =>
            resolve(workspaceGroups({ mode: 'names', names: ['telegram'] }));
        }),
    );

    const enabling = test.manager.setSelection({
      mode: 'names',
      names: ['telegram'],
    });
    await vi.waitFor(() => expect(test.resolveGroups).toHaveBeenCalledTimes(1));
    test.manager.killAllSync();
    releaseGroups();

    await expect(enabling).rejects.toMatchObject({ code: 'daemon_draining' });
    expect(test.reserveLease).not.toHaveBeenCalled();
    expect(test.createGroup).not.toHaveBeenCalled();
    expect(test.group.start).not.toHaveBeenCalled();
  });
});
