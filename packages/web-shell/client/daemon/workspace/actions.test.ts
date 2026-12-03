/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions.js';
import type { DaemonScheduledTask } from './types.js';

// 【補足】このファイルの役割: ./actions.ts の createDaemonWorkspaceActions() が返す
// ワークスペース操作群（DaemonWorkspaceActions）の単体テスト。
// Web Shell の設定画面・サイドバー（チャネル、定期実行タスク、サブスクリプション認証、MCP、
// 拡張機能、ワークスペース管理など）は、これらの操作を通して daemon（qwen serve）を呼ぶ。
// テストの作り方は大きく 2 種類ある。
// 1. 本物の DaemonClient（@qwen-code/sdk/daemon）を使い、グローバル fetch だけをモックにする:
//    実際に送られる URL パス・HTTP メソッド・Authorization ヘッダー・本文を検証する。
// 2. DaemonClient を必要なメソッドだけ持つ偽オブジェクトに置き換える（`as unknown as DaemonClient`）:
//    actions が「どの SDK メソッドを・どのワークスペース向けに・どの引数で」呼ぶか、
//    タイムアウトを掛けるかどうかを検証する。
// `as unknown as X` は TypeScript の二段キャストで、型が無関係なオブジェクトを強制的に X 扱いする
// （テスト用の部分モックでよく使う手法）。
describe('workspace actions', () => {
  // 【補足】チャネル（DingTalk 等のチャットボット連携）で観測された連絡先一覧の取得。
  // workspaceId を渡すとそのワークスペースのルート、省略するとプライマリのルートを使い、
  // 「現在 UI で選んでいる作業ディレクトリ（getWorkspaceCwd）」には暗黙にフォールバックしないこと、
  // 両方ともトークンが Bearer ヘッダーで送られることを確認する。定期実行タスクの通知先を選ぶ画面が
  // タスクの属するワークスペースの連絡先を正しく引けるようにするため。
  it('loads authenticated observed contacts from the task workspace without ambient fallback', async () => {
    const contacts = {
      users: [],
      groups: [
        {
          channelName: 'bot',
          id: 'chat-1',
          label: 'Team',
          lastObservedAt: '2026-11-07T00:00:00Z',
          users: [],
          topics: [],
        },
      ],
    };
    const fetch = vi
      .fn()
      .mockImplementation(async () => Response.json(contacts));
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/unrelated-workspace',
      baseUrl: 'http://daemon',
      token: 'test-token',
    });

    await expect(
      actions.listChannelObservedContacts('workspace/b'),
    ).resolves.toEqual(contacts);
    await actions.listChannelObservedContacts();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/workspaces/workspace%2Fb/channel/observed-contacts',
      '/workspace/channel/observed-contacts',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init.headers).get('Authorization')).toBe(
        'Bearer test-token',
      );
    }
    client.dispose();
  });

  // 【補足】取得失敗（500）を「連絡先 0 件」という成功結果にすり替えず、daemon のエラーメッセージ付きの
  // 例外として伝えることを確認する。空として扱うと、ユーザーは障害に気付けない。
  it('reports contact discovery failure without returning an empty successful result', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async () =>
        Response.json(
          { error: 'Observed channel contacts are unavailable.' },
          { status: 500 },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/ws',
      baseUrl: 'http://daemon',
    });
    await expect(actions.listChannelObservedContacts('ws')).rejects.toThrow(
      'Observed channel contacts are unavailable.',
    );
    client.dispose();
  });

  // 【補足】定期実行タスクの delivery（実行結果の送り先。ここではチャネルのチャット）の扱いを検証する。
  // - 一覧取得で delivery がそのまま保持されること
  // - 作成・更新の本文で「設定（値あり）」「省略（キー自体を送らない＝変更しない）」
  //   「解除（null を送る）」の 3 通りが区別されて送られること
  // - すべて対象ワークスペース（ws-b）のルートに送られること
  // fetch モックは init.method の有無で GET（一覧）と POST/PATCH（作成・更新）を見分けて応答を変えている。
  it('preserves delivery on reads and sends set, omitted and clear updates to the task workspace', async () => {
    const delivery: NonNullable<DaemonScheduledTask['delivery']> = {
      kind: 'channel',
      target: { channelName: 'bot', type: 'chat', id: 'chat-1' },
    };
    const fetch = vi
      .fn()
      .mockImplementation(async (_url, init) =>
        Response.json(
          init?.method
            ? { id: 'task-1', delivery }
            : { tasks: [{ id: 'task-1', delivery }] },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => client,
      getWorkspaceCwd: () => '/unrelated-workspace',
      baseUrl: 'http://daemon',
    });
    expect((await actions.listScheduledTasks('ws-b'))[0].delivery).toEqual(
      delivery,
    );
    await actions.createScheduledTask(
      { cron: '0 9 * * *', prompt: 'Summary', delivery },
      'ws-b',
    );
    await actions.updateScheduledTask('task-1', { delivery }, 'ws-b');
    await actions.updateScheduledTask('task-1', { name: 'Renamed' }, 'ws-b');
    await actions.updateScheduledTask('task-1', { delivery: null }, 'ws-b');
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/workspaces/ws-b/scheduled-tasks',
      '/workspaces/ws-b/scheduled-tasks',
      '/workspaces/ws-b/scheduled-tasks/task-1',
      '/workspaces/ws-b/scheduled-tasks/task-1',
      '/workspaces/ws-b/scheduled-tasks/task-1',
    ]);
    expect(
      fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body)),
    ).toEqual([
      { cron: '0 9 * * *', prompt: 'Summary', delivery },
      { delivery },
      { name: 'Renamed' },
      { delivery: null },
    ]);
    client.dispose();
  });

  // 【補足】Qwen サブスクリプション（ログイン）関連の操作は、ワークスペースに属さない
  // プロセス全体（process-global）のルート `/auth/subscription/...` を使うことを確認する。
  // 作業ディレクトリが未確定（undefined）でも呼べ、全リクエストにトークンが付くことも検証する。
  it('uses authenticated process-global subscription routes without a workspace', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(async (_url, init) =>
        init?.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : Response.json({ enabled: true, id: 'flow-1', status: 'waiting' }),
      );
    vi.stubGlobal('fetch', fetch);
    const owner = new DaemonClient({ baseUrl: 'http://localhost:3001' });
    const actions = createDaemonWorkspaceActions({
      getClient: () => owner,
      getWorkspaceCwd: () => undefined,
      baseUrl: 'http://localhost:3001',
      token: 'test-daemon-token',
    });
    const options = { signal: new AbortController().signal };
    await actions.getSubscriptionConfig(options);
    await actions.startSubscriptionLogin();
    await actions.getSubscriptionLogin('flow-1', options);
    await actions.cancelSubscriptionLogin('flow-1');
    await actions.getSubscriptionUserInfo(options);
    await actions.signOutSubscription();
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/auth/subscription',
      '/auth/subscription/flows',
      '/auth/subscription/flows/flow-1',
      '/auth/subscription/flows/flow-1',
      '/auth/subscription/userinfo',
      '/auth/subscription/revoke',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init.headers).get('Authorization')).toBe(
        'Bearer test-daemon-token',
      );
    }
    owner.dispose();
  });

  // 【補足】サブスクリプションの有効化は、引数で明示されたワークスペース（/secondary）に対して行い、
  // 現在のワークスペース（/primary）に勝手に適用しないことを確認する。後半では、作業ディレクトリが
  // 無い状態で呼ぶと同期的に例外となり、SDK が呼ばれない（呼び出し回数が 1 のまま）ことを確認する。
  it('activates only the explicitly selected workspace and rejects a missing selection', async () => {
    const activateSubscription = vi.fn().mockResolvedValue({
      authType: 'qwen-subscription',
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'applied' },
    });
    const workspaceByCwd = vi.fn().mockReturnValue({ activateSubscription });
    let cwd: string | undefined = '/primary';
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => cwd,
      baseUrl: 'http://localhost:3001',
    });
    const options = { signal: new AbortController().signal };
    await actions.activateSubscription({
      ...options,
      workspaceCwd: '/secondary',
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(activateSubscription).toHaveBeenCalledWith(options);
    cwd = undefined;
    expect(() => actions.activateSubscription()).toThrow(
      'workspace is not connected',
    );
    expect(activateSubscription).toHaveBeenCalledOnce();
  });

  // 【補足】競合状態のテスト。手順:
  // 1. 旧 daemon（3001 番ポート、token-a）でログイン開始の POST を投げ、応答を保留する
  // 2. その間にワークスペースのクライアントが破棄され、新 daemon（3002 番、token-b）に切り替わる
  // 3. 保留していた応答（flow-a）が遅れて届く
  // 4. 旧 actions で flow-a をキャンセルすると、DELETE は新 daemon ではなく「開始した元の daemon」と
  //    元のトークンに送られること
  // actions.ts の subscriptionRequest() が共有クライアントではなく呼び出しごとに使い捨ての
  // DaemonClient を作るため、クライアント破棄後でもログインの後始末ができる。
  it('cancels a late start on its original daemon after the workspace client is disposed', async () => {
    let finishStart!: (response: Response) => void;
    const fetch = vi.fn().mockImplementation((url, init) => {
      if (
        url === 'http://localhost:3001/auth/subscription/flows' &&
        init.method === 'POST'
      ) {
        return new Promise<Response>((resolve) => {
          finishStart = resolve;
        });
      }
      return Promise.resolve(
        init?.method === 'DELETE'
          ? new Response(null, { status: 204 })
          : Response.json({ id: 'flow-b', status: 'waiting' }),
      );
    });
    vi.stubGlobal('fetch', fetch);
    const original = new DaemonClient({ baseUrl: 'http://localhost:3001' });
    const replacement = new DaemonClient({ baseUrl: 'http://localhost:3002' });
    let current = original;
    const makeActions = (baseUrl: string, token: string) =>
      createDaemonWorkspaceActions({
        getClient: () => current,
        getWorkspaceCwd: () => undefined,
        baseUrl,
        token,
      });
    const oldActions = makeActions('http://localhost:3001', 'token-a');
    const start = oldActions.startSubscriptionLogin();
    original.dispose();
    current = replacement;
    const newActions = makeActions('http://localhost:3002', 'token-b');
    finishStart(Response.json({ id: 'flow-a', status: 'waiting' }));
    const flow = await start;
    await oldActions.cancelSubscriptionLogin(flow.id);
    await newActions.startSubscriptionLogin();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'http://localhost:3001/auth/subscription/flows',
      'http://localhost:3001/auth/subscription/flows/flow-a',
      'http://localhost:3002/auth/subscription/flows',
    ]);
    expect(fetch.mock.calls[1][1].method).toBe('DELETE');
    expect(
      new Headers(fetch.mock.calls[1][1].headers).get('Authorization'),
    ).toBe('Bearer token-a');
    replacement.dispose();
  });

  // 【補足】UI 言語の変更先の振り分けを検証する。
  // - scope='user' ならユーザー設定（setUserLanguage）に保存し、cwd を渡してもワークスペースは使わない
  // - scope='workspace' なら指定されたワークスペース（workspaceByCwd）の設定に保存する
  // - scope='workspace' なのに cwd が無ければ 'unavailable' を含むエラーで拒否する
  it('changes UI language without a session and targets the requested workspace', async () => {
    const result = {
      language: 'en',
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 1 },
    };
    const setUserLanguage = vi.fn().mockResolvedValue(result);
    const setUiLanguage = vi.fn().mockResolvedValue(result);
    const workspaceByCwd = vi.fn(() => ({ setUiLanguage }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ setUserLanguage, workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/primary',
      baseUrl: '',
    });
    await expect(actions.setUiLanguage('ru', 'user')).resolves.toEqual(result);
    expect(setUserLanguage).toHaveBeenCalledWith('ru');
    await expect(
      actions.setUiLanguage('ru', 'user', '/secondary'),
    ).resolves.toEqual(result);
    expect(setUserLanguage).toHaveBeenCalledTimes(2);
    expect(workspaceByCwd).not.toHaveBeenCalled();
    await expect(
      actions.setUiLanguage('ru', 'workspace', '/secondary'),
    ).resolves.toEqual(result);
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(setUiLanguage).toHaveBeenCalledWith('ru');
    await expect(actions.setUiLanguage('ru', 'workspace')).rejects.toThrow(
      'unavailable',
    );
    expect(setUserLanguage).toHaveBeenCalledTimes(2);
  });

  // 【補足】各テストで差し替えたグローバル fetch と偽タイマーを元に戻す。
  // vitest のフックは describe 内のどこに書いても、その describe 内の全テストに適用される。
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // 【補足】ワークスペースの表示名変更などが、SDK の updateWorkspace にそのまま委譲されること。
  it('forwards workspace updates to the daemon client', async () => {
    const workspace = {
      id: 'secondary',
      cwd: '/ws/secondary',
      displayName: 'Payments',
      primary: false,
      trusted: true,
    };
    const updateWorkspace = vi.fn().mockResolvedValue(workspace);
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ updateWorkspace }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.updateWorkspace('secondary', { displayName: 'Payments' }),
    ).resolves.toEqual(workspace);
    expect(updateWorkspace).toHaveBeenCalledWith('secondary', {
      displayName: 'Payments',
    });
  });

  // 【補足】ACP（Agent Client Protocol: daemon とエージェント実行プロセス間の通信）の事前起動
  // （preheat）で、呼び出し側が指定したタイムアウト値が SDK にそのまま渡ることを確認する。
  // 事前起動しておくと最初のプロンプト送信時の待ち時間を減らせる。
  it('preheats ACP with the requested timeout', async () => {
    const workspaceAcpPreheat = vi.fn().mockResolvedValue({
      ready: true,
      channelLive: true,
      durationMs: 2,
    });
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceAcpPreheat }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.preheatAcp(5_000)).resolves.toMatchObject({
      ready: true,
      channelLive: true,
    });
    expect(workspaceAcpPreheat).toHaveBeenCalledWith(5_000);
  });

  // 【補足】拡張機能アーカイブ（zip）のアップロードは、SDK 自身のタイムアウト
  // （EXTENSION_ARCHIVE_UPLOAD_TIMEOUT_MS = 120 秒）より 10 秒長い 130 秒の外側タイムアウトを
  // 掛けている。SDK の詳細なエラーが先に出る余地を残すためで、ここでは SDK が永遠に応答しない
  // 場合に 130 秒で外側のタイムアウトエラーになることを確認する。
  it('allows the SDK archive timeout to run before the wrapper timeout', async () => {
    vi.useFakeTimers();
    const installExtensionArchive = vi.fn(() => new Promise<never>(() => {}));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ installExtensionArchive }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });
    const result = actions
      .installExtensionArchive({
        archive: new Blob(['archive']),
        filename: 'demo.zip',
        consent: true,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    await vi.advanceTimersByTimeAsync(130_000);

    await expect(result).resolves.toMatchObject({
      message: 'Install extension timed out after 130000ms',
    });
  });

  // 【補足】認証プロバイダーの追加（installAuthProvider）とモデル削除（deleteModel）には
  // actions 側でタイムアウトを掛けず、SDK に任せることを確認する。既定の 30 秒を超える 50 秒が
  // 経過してもどちらも未完了（settled=false）のままで、その後 SDK が応答すれば正常に完了する。
  // 設定ファイルの書き込みなど時間のかかる変更を途中で「失敗」と表示しないため。
  it('leaves model-provider mutation timeouts to the SDK client', async () => {
    vi.useFakeTimers();
    let resolveInstall!: (value: {
      v: 1;
      providerId: string;
      providerLabel: string;
      authType: string;
      message: string;
    }) => void;
    let resolveDelete!: (value: {
      removed: true;
      clearedActiveModel: false;
      requiresRestart: false;
    }) => void;
    const installAuthProvider = vi.fn(
      () =>
        new Promise<{
          v: 1;
          providerId: string;
          providerLabel: string;
          authType: string;
          message: string;
        }>((resolve) => {
          resolveInstall = resolve;
        }),
    );
    const deleteModel = vi.fn(
      () =>
        new Promise<{
          removed: true;
          clearedActiveModel: false;
          requiresRestart: false;
        }>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ installAuthProvider, deleteModel }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });
    let installSettled = false;
    let deleteSettled = false;
    const install = actions
      .installAuthProvider({ providerId: 'openai', apiKey: 'key' })
      .finally(() => {
        installSettled = true;
      });
    const deletion = actions
      .deleteModel({ authType: 'openai', modelId: 'gpt-4o' })
      .finally(() => {
        deleteSettled = true;
      });

    await vi.advanceTimersByTimeAsync(50_000);
    expect(installSettled).toBe(false);
    expect(deleteSettled).toBe(false);

    resolveInstall({
      v: 1,
      providerId: 'openai',
      providerLabel: 'OpenAI',
      authType: 'openai',
      message: 'saved',
    });
    resolveDelete({
      removed: true,
      clearedActiveModel: false,
      requiresRestart: false,
    });
    await Promise.all([install, deletion]);
  });

  // 【補足】ワークスペース削除には、呼び出し側が指定した timeoutMs（ここでは 10ms）で
  // 外側のタイムアウトが掛かること、オプションが SDK の remove() にそのまま渡ることを確認する。
  it('applies the action timeout to workspace removal', async () => {
    vi.useFakeTimers();
    const remove = vi.fn(() => new Promise<never>(() => {}));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceById: () => ({ remove }) }) as never,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const result = actions
      .removeWorkspace('secondary', { force: true, timeoutMs: 10 })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(10);

    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: 'Remove workspace timed out after 10ms',
    });
    expect(remove).toHaveBeenCalledWith({ force: true, timeoutMs: 10 });
  });

  it('forwards successful workspace removal results', async () => {
    const removal = {
      removed: true as const,
      workspaceId: 'secondary',
      workspaceCwd: '/ws/secondary',
      forced: false,
      persistedRegistrationRemoved: true,
      activity: {
        sessions: 0,
        activePrompts: 0,
        pendingSessionStarts: 0,
        acpConnections: 0,
        memoryTasks: 0,
        channelWorkers: 0,
      },
    };
    const remove = vi.fn().mockResolvedValue(removal);
    const workspaceById = vi.fn(() => ({ remove }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceById }) as never,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.removeWorkspace('secondary', { force: false }),
    ).resolves.toEqual(removal);
    expect(workspaceById).toHaveBeenCalledWith('secondary');
    expect(remove).toHaveBeenCalledWith({ force: false });
  });

  it('rejects workspace removal without a connected client', async () => {
    const actions = createDaemonWorkspaceActions({
      getClient: () => undefined,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.removeWorkspace('secondary')).rejects.toThrow(
      'Remove workspace failed: DaemonClient is not connected',
    );
  });

  // 【補足】timeoutMs: 0 は「タイムアウト無効」を表す特別な値（sentinel）。0 を falsy として
  // 既定値に置き換えたりせず、そのまま SDK に渡し、タイムアウトも掛けないことを確認する
  // （`||` ではなく `??` を使う必要がある典型例）。
  it('preserves zero as the disabled timeout sentinel', async () => {
    vi.useFakeTimers();
    const removal = {
      removed: true as const,
      workspaceId: 'secondary',
      workspaceCwd: '/ws/secondary',
      forced: false,
      persistedRegistrationRemoved: false,
      activity: {
        sessions: 0,
        activePrompts: 0,
        pendingSessionStarts: 0,
        acpConnections: 0,
        memoryTasks: 0,
        channelWorkers: 0,
      },
    };
    const remove = vi.fn().mockResolvedValue(removal);
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceById: () => ({ remove }) }) as never,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(
      actions.removeWorkspace('secondary', { timeoutMs: 0 }),
    ).resolves.toEqual(removal);
    expect(remove).toHaveBeenCalledWith({ timeoutMs: 0 });
  });

  // 【補足】チャネル設定の更新やペアリング承認は、daemon 側でボットの再起動などを伴い時間が
  // かかることがある。actions 側で先回りしてタイムアウトさせず（preempt しない）、5 分経っても
  // pending のままで、SDK が応答すれば成功することを確認する。
  it('does not preempt SDK timeouts for channel mutations', async () => {
    vi.useFakeTimers();
    let resolveUpsert!: () => void;
    let resolveApproval!: () => void;
    const upsertWorkspaceChannel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveUpsert = resolve;
        }),
    );
    const approveWorkspaceChannelPairing = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveApproval = resolve;
        }),
    );
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({
          workspaceByCwd: () => ({
            upsertWorkspaceChannel,
            approveWorkspaceChannelPairing,
          }),
        }) as never,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });
    let upsertStatus = 'pending';
    let approvalStatus = 'pending';
    const upsert = actions
      .upsertChannel('bot', {
        expectedRevision: '1',
        config: { type: 'dingtalk' },
      })
      .then(
        () => {
          upsertStatus = 'resolved';
        },
        () => {
          upsertStatus = 'rejected';
        },
      );
    const approval = actions.channelPairing.approve('bot', 'ABCDEFGH').then(
      () => {
        approvalStatus = 'resolved';
      },
      () => {
        approvalStatus = 'rejected';
      },
    );

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(upsertStatus).toBe('pending');
    expect(approvalStatus).toBe('pending');

    resolveUpsert();
    resolveApproval();
    await Promise.all([upsert, approval]);
    expect(upsertStatus).toBe('resolved');
    expect(approvalStatus).toBe('resolved');
  });

  // 【補足】実行中の拡張機能操作（インストール等）の一覧取得が SDK にそのまま委譲されること。
  it('loads active extension operations from the daemon client', async () => {
    const activeExtensionOperations = vi
      .fn()
      .mockResolvedValue({ v: 1, operations: [] });
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ activeExtensionOperations }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(actions.activeExtensionOperations()).resolves.toEqual({
      v: 1,
      operations: [],
    });
    expect(activeExtensionOperations).toHaveBeenCalledOnce();
  });

  // 【補足】MCP（Model Context Protocol: 外部ツールサーバー）の再読み込み・状態取得は、
  // 現在選択中のワークスペースのランタイム（workspaceByCwd(cwd)）に対して行うことを確認する。
  // MCP サーバーはワークスペースごとのエージェント実行環境に接続されているため。
  it('reloads MCP through the selected workspace runtime client', async () => {
    const reloadRuntimeMcp = vi.fn().mockResolvedValue({ accepted: true });
    const workspaceByCwd = vi.fn(() => ({ reloadRuntimeMcp }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(actions.reloadMcp()).resolves.toEqual({ accepted: true });
    expect(workspaceByCwd).toHaveBeenCalledWith('/workspace');
    expect(reloadRuntimeMcp).toHaveBeenCalledOnce();
  });

  it('loads MCP status from the selected workspace runtime', async () => {
    const runtimeMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/secondary',
      initialized: false,
      servers: [],
    });
    const workspaceByCwd = vi.fn(() => ({ runtimeMcp }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await expect(actions.loadMcpStatus()).resolves.toMatchObject({
      workspaceCwd: '/secondary',
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
  });

  // 【補足】MCP サーバー設定の保存先の振り分け。scope='user' はユーザー設定（全ワークスペース共通）、
  // scope='workspace' は選択中ワークスペースの設定に書き込む。
  it('persists MCP configuration in the requested scope', async () => {
    const setUserMcpServer = vi
      .fn()
      .mockResolvedValue({ activation: 'reconciling' });
    const setMcpServer = vi
      .fn()
      .mockResolvedValue({ activation: 'reconciling' });
    const workspaceByCwd = vi.fn(() => ({ setMcpServer }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ setUserMcpServer, workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await actions.setMcpServer('user-docs', 'user', { command: 'user' });
    await actions.setMcpServer('workspace-docs', 'workspace', {
      command: 'workspace',
    });

    expect(setUserMcpServer).toHaveBeenCalledWith('user-docs', {
      command: 'user',
    });
    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(setMcpServer).toHaveBeenCalledWith('workspace-docs', {
      command: 'workspace',
    });
  });

  // 【補足】有効化（enable）は、どの層で無効化されていても確実に有効になるよう、ユーザー層 →
  // ワークスペース層の順で両方に enabled=true を書き込む。invocationCallOrder（モック間の
  // 通し呼び出し順）で順序も検証している。結果の changed は各層の結果の OR になる。
  it('enables an MCP server in every disabled scope', async () => {
    const setUserMcpServerEnabled = vi
      .fn()
      .mockResolvedValue({ changed: true, activation: 'reconciling' });
    const setMcpServerEnabled = vi
      .fn()
      .mockResolvedValue({ changed: true, activation: 'reconciling' });
    const workspaceByCwd = vi.fn(() => ({
      mcpConfig: vi.fn().mockResolvedValue({
        user: {},
        workspace: {},
      }),
      setMcpServerEnabled,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({
          setUserMcpServerEnabled,
          workspaceByCwd,
        }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await expect(actions.manageMcpServer('docs', 'enable')).resolves.toEqual({
      serverName: 'docs',
      action: 'enable',
      ok: true,
      changed: true,
    });
    expect(setUserMcpServerEnabled).toHaveBeenCalledWith('docs', true);
    expect(setMcpServerEnabled).toHaveBeenCalledWith('docs', true);
    expect(setUserMcpServerEnabled.mock.invocationCallOrder[0]!).toBeLessThan(
      setMcpServerEnabled.mock.invocationCallOrder[0]!,
    );
  });

  // 【補足】無効化（disable）は、サーバーが定義されている層だけを書き換える。ここではユーザー設定に
  // のみ定義されているので、ユーザー層だけで無効化し、ワークスペース層には触れないことを確認する。
  it('disables a user MCP server in user scope', async () => {
    const setUserMcpServerEnabled = vi
      .fn()
      .mockResolvedValue({ changed: true, activation: 'reconciling' });
    const setMcpServerEnabled = vi.fn();
    const workspaceByCwd = vi.fn(() => ({
      mcpConfig: vi.fn().mockResolvedValue({
        user: { docs: { command: 'docs' } },
        workspace: {},
      }),
      setMcpServerEnabled,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({
          setUserMcpServerEnabled,
          workspaceByCwd,
        }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/secondary',
      baseUrl: 'http://daemon',
    });

    await actions.manageMcpServer('docs', 'disable');

    expect(setUserMcpServerEnabled).toHaveBeenCalledWith('docs', false);
    expect(setMcpServerEnabled).not.toHaveBeenCalled();
  });

  // 【補足】拡張機能のインストール中などに daemon がユーザーへ質問（interaction）したとき、その回答を
  // SDK に引数そのままで転送することを確認する。次のテストは、クライアント未接続なら拒否すること。
  it('forwards an extension interaction response to the daemon client', async () => {
    const respondToExtensionInteraction = vi
      .fn()
      .mockResolvedValue({ accepted: true });
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ respondToExtensionInteraction }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(
      actions.respondToExtensionInteraction(
        'op-1',
        'interaction-1',
        { value: 'answer' },
        'client-1',
      ),
    ).resolves.toEqual({ accepted: true });
    expect(respondToExtensionInteraction).toHaveBeenCalledWith(
      'op-1',
      'interaction-1',
      { value: 'answer' },
      'client-1',
    );
  });

  it('rejects when no daemon client is connected', async () => {
    const actions = createDaemonWorkspaceActions({
      getClient: () => undefined,
      getWorkspaceCwd: () => '/workspace',
      baseUrl: 'http://daemon',
    });

    await expect(
      actions.respondToExtensionInteraction('op-1', 'interaction-1', {
        cancelled: true,
      }),
    ).rejects.toThrow('Respond to extension interaction failed');
  });

  // 【補足】チャネル管理（一覧・追加更新・削除・起動設定・開始/停止/再起動）とペアリング
  // （ボットに話しかけた送信者をコードで承認する仕組み）の各操作が、呼び出し「時点」の作業
  // ディレクトリのワークスペースに送られることを検証する。途中で cwd を /workspace-a →
  // /workspace-b に変えており、actions が cwd を生成時にキャッシュせず毎回 getWorkspaceCwd() を
  // 読むことを確認している。また、ペアリングコードは小文字のまま { code } として渡される。
  it('routes Channel management and pairing through the current workspace', async () => {
    let cwd = '/workspace-a';
    const catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ];
    const snapshot = { revision: '1', instances: {} };
    const mutation = {
      snapshot,
      instance: {
        name: 'bot',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'stopped' as const },
      },
    };
    const pairing = { requests: [] };
    const approval = {
      ...pairing,
      approved: {
        senderId: 'sender-1',
        senderName: 'Alice',
        code: 'ABCDEFGH',
        createdAt: 1,
      },
    };
    const pairingApprovals = { senderIds: ['sender-1', 'sender-2'] };
    const pairingRevocation = {
      revoked: 'sender-1',
      senderIds: ['sender-2'],
    };
    const workspace = {
      workspaceChannelTypes: vi.fn().mockResolvedValue(catalog),
      workspaceChannels: vi.fn().mockResolvedValue(snapshot),
      upsertWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      deleteWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      setWorkspaceChannelStartup: vi.fn().mockResolvedValue(mutation),
      startWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      stopWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      restartWorkspaceChannel: vi.fn().mockResolvedValue(mutation),
      workspaceChannelPairingRequests: vi.fn().mockResolvedValue(pairing),
      approveWorkspaceChannelPairing: vi.fn().mockResolvedValue(approval),
      workspaceChannelPairingApprovals: vi
        .fn()
        .mockResolvedValue(pairingApprovals),
      revokeWorkspaceChannelPairingApproval: vi
        .fn()
        .mockResolvedValue(pairingRevocation),
    };
    const workspaceByCwd = vi.fn(() => workspace);
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => cwd,
      baseUrl: 'http://daemon',
    });

    await expect(actions.loadChannels()).resolves.toEqual({
      catalog,
      snapshot,
    });
    cwd = '/workspace-b';
    await actions.upsertChannel('bot', {
      expectedRevision: '1',
      config: { type: 'dingtalk' },
    });
    await actions.removeChannel('bot', { expectedRevision: '1' });
    await actions.setChannelStartup('bot', {
      expectedRevision: '1',
      enabled: true,
    });
    await actions.startChannel('bot');
    await actions.stopChannel('bot');
    await actions.restartChannel('bot');
    await expect(actions.channelPairing.list('bot')).resolves.toBe(pairing);
    await expect(
      actions.channelPairing.approve('bot', 'abcdefgh'),
    ).resolves.toBe(approval);
    await expect(actions.channelPairing.approvals('bot')).resolves.toBe(
      pairingApprovals,
    );
    await expect(
      actions.channelPairing.revoke('bot', { senderId: 'sender-1' }),
    ).resolves.toBe(pairingRevocation);
    await expect(
      actions.channelPairing.revoke('bot', { groupId: 'group-1' }),
    ).resolves.toBe(pairingRevocation);

    expect(workspaceByCwd).toHaveBeenNthCalledWith(1, '/workspace-a');
    expect(workspaceByCwd).toHaveBeenLastCalledWith('/workspace-b');
    expect(workspace.upsertWorkspaceChannel).toHaveBeenCalledWith('bot', {
      expectedRevision: '1',
      config: { type: 'dingtalk' },
    });
    expect(workspace.deleteWorkspaceChannel).toHaveBeenCalledWith('bot', {
      expectedRevision: '1',
    });
    expect(workspace.setWorkspaceChannelStartup).toHaveBeenCalledWith('bot', {
      expectedRevision: '1',
      enabled: true,
    });
    expect(workspace.startWorkspaceChannel).toHaveBeenCalledWith('bot');
    expect(workspace.stopWorkspaceChannel).toHaveBeenCalledWith('bot');
    expect(workspace.restartWorkspaceChannel).toHaveBeenCalledWith('bot');
    expect(workspace.approveWorkspaceChannelPairing).toHaveBeenCalledWith(
      'bot',
      { code: 'abcdefgh' },
    );
    expect(workspace.workspaceChannelPairingApprovals).toHaveBeenCalledWith(
      'bot',
    );
    expect(
      workspace.revokeWorkspaceChannelPairingApproval,
    ).toHaveBeenCalledWith('bot', { senderId: 'sender-1' });
    expect(
      workspace.revokeWorkspaceChannelPairingApproval,
    ).toHaveBeenCalledWith('bot', { groupId: 'group-1' });
  });

  // 【補足】作業ディレクトリが未選択なら、SDK を呼ばずに「接続されていない」エラーで拒否すること。
  it('rejects Channel management without a selected workspace', async () => {
    const workspaceByCwd = vi.fn();
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => undefined,
      baseUrl: 'http://daemon',
    });

    await expect(actions.loadChannels()).rejects.toThrow(
      'Daemon workspace is not connected',
    );
    expect(workspaceByCwd).not.toHaveBeenCalled();
  });

  // 【補足】ディレクトリ選択ダイアログ（daemon 側のマシンで OS のダイアログを開く）の 3 テスト:
  // 委譲されること、ユーザー操作待ちのため 320 秒の長いタイムアウトが掛かること、
  // クライアント未接続なら拒否されること。
  it('forwards the directory picker to the daemon client', async () => {
    const pickerResult = {
      kind: 'workspace-directory-picker',
      selected: true,
      path: '/Users/me/code',
    };
    const workspaceDirectoryPicker = vi.fn().mockResolvedValue(pickerResult);
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ workspaceDirectoryPicker }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.pickWorkspaceDirectory()).resolves.toEqual(
      pickerResult,
    );
    expect(workspaceDirectoryPicker).toHaveBeenCalledOnce();
  });

  it('applies the 320s timeout to the directory picker', async () => {
    vi.useFakeTimers();
    const workspaceDirectoryPicker = vi.fn(() => new Promise<never>(() => {}));
    const actions = createDaemonWorkspaceActions({
      getClient: () =>
        ({ workspaceDirectoryPicker }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const result = actions.pickWorkspaceDirectory().then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(320_000);

    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: 'Open directory picker timed out after 320000ms',
    });
  });

  it('rejects the directory picker without a connected client', async () => {
    const actions = createDaemonWorkspaceActions({
      getClient: () => undefined,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await expect(actions.pickWorkspaceDirectory()).rejects.toThrow(
      'Open directory picker failed: DaemonClient is not connected',
    );
  });

  // 【補足】ワークスペースに追加ディレクトリ（作業対象を複数フォルダに広げる機能）を一覧・追加・
  // 削除する操作が、引数で指定したワークスペースの SDK メソッドに委譲されること。
  it('forwards workspace directory operations to the selected workspace', async () => {
    const directories = vi.fn().mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: [],
    });
    const addDirectory = vi.fn().mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: ['/extra'],
      changed: true,
      warnings: [],
    });
    const removeDirectory = vi.fn().mockResolvedValue({
      v: 1,
      primaryDirectory: '/ws',
      directories: [],
      changed: true,
      warnings: [],
    });
    const workspaceByCwd = vi.fn(() => ({
      directories,
      addDirectory,
      removeDirectory,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    await actions.listWorkspaceDirectories('/ws');
    await actions.addWorkspaceDirectory('/ws', '/extra');
    await actions.removeWorkspaceDirectory('/ws', '/extra');

    expect(workspaceByCwd).toHaveBeenCalledTimes(3);
    expect(workspaceByCwd).toHaveBeenCalledWith('/ws');
    expect(directories).toHaveBeenCalledOnce();
    expect(addDirectory).toHaveBeenCalledWith('/extra');
    expect(removeDirectory).toHaveBeenCalledWith('/extra');
  });

  // 【補足】成果物ライブラリ（セッションで生成されたファイル等の一覧）の一括取得と、
  // ストリーム取得の両方が、指定ワークスペースのクライアントに中断シグナル（AbortSignal）付きで
  // 委譲されることを確認する。artifactLibraryStream は非同期ジェネレーター（async function*）で、
  // `for await` で 1 イベントずつ受け取れる（Java の Iterator を非同期にしたもの）。
  it('forwards artifactLibrary and artifactLibraryStream to the selected workspace client', async () => {
    const libraryResult = { v: 1 as const, sessions: [], errors: [] };
    const artifactLibrary = vi.fn().mockResolvedValue(libraryResult);
    const artifactLibraryStream = vi.fn(async function* () {
      yield { type: 'start' as const, v: 1 as const, total: 0 };
      yield {
        type: 'complete' as const,
        v: 1 as const,
        total: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      };
    });
    const workspaceByCwd = vi.fn(() => ({
      artifactLibrary,
      artifactLibraryStream,
    }));
    const actions = createDaemonWorkspaceActions({
      getClient: () => ({ workspaceByCwd }) as unknown as DaemonClient,
      getWorkspaceCwd: () => '/ws',
      baseUrl: '',
    });

    const controller = new AbortController();
    await expect(
      actions.artifactLibrary('/ws-target', { signal: controller.signal }),
    ).resolves.toEqual(libraryResult);
    const events = [];
    for await (const ev of actions.artifactLibraryStream('/ws-target', {
      signal: controller.signal,
    })) {
      events.push(ev.type);
    }

    expect(workspaceByCwd).toHaveBeenCalledWith('/ws-target');
    expect(artifactLibrary).toHaveBeenCalledWith({ signal: controller.signal });
    expect(artifactLibraryStream).toHaveBeenCalledWith({
      signal: controller.signal,
    });
    expect(events).toEqual(['start', 'complete']);
  });
});
