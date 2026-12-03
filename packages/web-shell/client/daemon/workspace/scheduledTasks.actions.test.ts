/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { isSystemOverloadedError } from '../session/httpErrors.js';
import { createDaemonWorkspaceActions } from './actions.js';

// 【補足】このファイルの役割: actions.ts の createDaemonWorkspaceActions() のうち、スケジュールタスク
// （cron 式で定期的にプロンプトを実行させる機能）の一覧・作成・更新・実行・削除操作と、
// ワークスペース指定時の振り分け（セッショングループ・プロバイダー読み込みを含む）の単体テスト。
// グローバルの fetch をモックに差し替え、送られた URL・HTTP メソッド・ヘッダー・ボディを検証する。
// 検証の観点:
//   1. REST の形（GET/POST/PATCH/DELETE、JSON ボディ、Bearer トークン、ID の URL エンコード）
//   2. エラー時にサーバーのメッセージや「過負荷」エラーの種別を保ったまま例外にすること
//   3. workspaceId 指定時は /workspaces/<id>/... の修飾ルートを使うこと
//   4. 所有セッション指定（expectedSessionId）はデーモンが対応している場合だけ送ること

// Assert the native REST request sent by the SDK, including auth and bodies.
// SDK が送るネイティブ REST リクエストを、認証ヘッダーやボディも含めて検証する。
// 【補足】makeActions はテスト用 actions を作るヘルパー。getClient が返すダミーの client は
// capabilities()（デーモンの対応機能一覧）だけを持ち、features で所有者ガード対応の有無を切り替えられる。
function makeActions(
  token?: string,
  features: string[] = ['scheduled_task_owner_selection'],
) {
  return createDaemonWorkspaceActions({
    getClient: () => ({ capabilities: async () => ({ features }) }) as never,
    getWorkspaceCwd: () => '/ws',
    baseUrl: '',
    token,
  });
}

// 【補足】成功レスポンス（200 + JSON）と失敗レスポンス（任意のステータス + JSON）を作るヘルパー。
const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});
const fail = (status: number, body: unknown) => Response.json(body, { status });

describe('scheduled-tasks workspace actions', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】fetch の呼び出し引数から RequestInit（第 2 引数）とヘッダーを取り出すヘルパー。
  const initOf = (call: unknown[]) => call[1] as RequestInit;
  const headersOf = (init: RequestInit) => new Headers(init.headers);

  // 【補足】一覧は GET /scheduled-tasks（method 未指定 = 既定の GET も許容）で、tasks 配列を返し、
  // Bearer トークンが付くことを検証する。
  it('lists tasks with a GET and returns the tasks array', async () => {
    fetchMock.mockResolvedValue(
      ok({ v: 1, tasks: [{ id: 'a' }, { id: 'b' }] }),
    );
    const tasks = await makeActions('tok').listScheduledTasks();
    expect(tasks).toEqual([{ id: 'a' }, { id: 'b' }]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/scheduled-tasks');
    expect(initOf(fetchMock.mock.calls[0]).method ?? 'GET').toBe('GET');
    expect(headersOf(init).get('Authorization')).toBe('Bearer tok');
  });

  // 【補足】レスポンスに tasks が無くても undefined ではなく空配列を返す（画面側が安全に map できる）。
  it('returns [] when the response omits tasks', async () => {
    fetchMock.mockResolvedValue(ok({ v: 1 }));
    expect(await makeActions().listScheduledTasks()).toEqual([]);
  });

  // 【補足】作成は POST + Content-Type: application/json で、cron 式とプロンプトをボディに入れることを検証する。
  it('creates a task with a POST + JSON body', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'x' }));
    const res = await makeActions().createScheduledTask({
      cron: '0 9 * * *',
      prompt: 'p',
    });
    expect(res).toEqual({ id: 'x' });
    const init = initOf(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks');
    expect(init.method).toBe('POST');
    expect(headersOf(init).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toMatchObject({
      cron: '0 9 * * *',
      prompt: 'p',
    });
  });

  // 【補足】更新は PATCH で、ID 'a/b' の '/' を %2F にエンコードしてパス区切りと混同させないことを検証する。
  it('updates with a PATCH and URL-encodes the id', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'a/b' }));
    await makeActions().updateScheduledTask('a/b', { enabled: false });
    const init = initOf(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks/a%2Fb');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ enabled: false });
  });

  it('deletes with a DELETE', async () => {
    fetchMock.mockResolvedValue(ok({ deleted: true, id: 'id1' }));
    await makeActions().deleteScheduledTask('id1');
    const init = initOf(fetchMock.mock.calls[0]);
    expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks/id1');
    expect(init.method).toBe('DELETE');
  });

  // 【補足】400 などの失敗時に、サーバーが返したエラーメッセージ（'bad cron'）を含む例外になることを検証する。
  it('throws with the server error message on a non-ok response', async () => {
    fetchMock.mockResolvedValue(
      fail(400, { error: 'bad cron', code: 'invalid_cron' }),
    );
    await expect(
      makeActions().createScheduledTask({ cron: 'x', prompt: 'p' }),
    ).rejects.toThrow(/bad cron/);
  });

  // 【補足】作成と実行で 503 + code 'system_overloaded' が返ったとき、単なる Error ではなく
  // DaemonHttpError として投げ、isSystemOverloadedError() で「過負荷」と判別できることを検証する。
  // UI はこの判別で「混雑中」の案内や作成ボタンの一時停止（useDaemonOverloadPause の refusal）を行うため、
  // 種別が失われると通常のエラー表示になってしまう。
  it('preserves overload error identity for fresh task creation and a cold run', async () => {
    const body = {
      error: 'System overloaded (cpu_load)',
      code: 'system_overloaded',
    };
    for (const operation of [
      () =>
        makeActions().createScheduledTask({ cron: '0 9 * * *', prompt: 'p' }),
      () => makeActions().runScheduledTask('task-1'),
    ]) {
      fetchMock.mockResolvedValueOnce(fail(503, body));
      await expect(operation()).rejects.toSatisfy(
        (error) =>
          error instanceof DaemonHttpError && isSystemOverloadedError(error),
      );
    }
  });

  // 【補足】workspaceId を指定した場合のルート選択（/workspaces/<id>/scheduled-tasks...）を検証するグループ。
  describe('workspace-qualified targeting', () => {
    it('lists a named workspace via the qualified route', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, tasks: [] }));
      await makeActions().listScheduledTasks('ws-2');
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks',
      );
    });

    it('creates in a named workspace via the qualified route', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'x' }));
      await makeActions().createScheduledTask(
        { cron: '0 9 * * *', prompt: 'p' },
        'ws-2',
      );
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks',
      );
      expect(initOf(fetchMock.mock.calls[0]).method).toBe('POST');
    });

    it('patches / runs / deletes a task in a named workspace', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'a' }));
      await makeActions().updateScheduledTask('a', { enabled: false }, 'ws-2');
      await makeActions().runScheduledTask('a', 'ws-2');
      await makeActions().deleteScheduledTask('a', 'ws-2');
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks/a',
      );
      expect(fetchMock.mock.calls[1][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks/a/run',
      );
      expect(fetchMock.mock.calls[2][0]).toBe(
        '/workspaces/ws-2/scheduled-tasks/a',
      );
    });

    // 【補足】更新・実行・削除で expectedSessionId（タスクを所有するはずのセッション）がクエリに載ることを検証する。
    // null は「どのセッションにも属さないタスク」を意味し、空文字 '' として送られる（undefined = 指定なしとは区別）。
    // 相対 URL を new URL(url, 'http://local') で解析してクエリを取り出している。
    it('sends the expected session on mutation routes, including null', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'a' }));
      await makeActions().updateScheduledTask(
        'a',
        { enabled: false },
        undefined,
        'session-a',
      );
      await makeActions().runScheduledTask('unbound', undefined, null);
      await makeActions().deleteScheduledTask('a', 'ws-2', 'session/b');

      const urls = fetchMock.mock.calls.map(
        ([url]) => new URL(url, 'http://local'),
      );
      expect(urls[0].searchParams.get('expectedSessionId')).toBe('session-a');
      expect(urls[1].searchParams.get('expectedSessionId')).toBe('');
      expect(urls[2].pathname).toBe('/workspaces/ws-2/scheduled-tasks/a');
      expect(urls[2].searchParams.get('expectedSessionId')).toBe('session/b');
    });

    // 【補足】ワークスペース指定（絶対パス '/abs/path'）とタスク ID の両方がエンコードされることを検証する。
    it('url-encodes both the workspace selector and the task id', async () => {
      fetchMock.mockResolvedValue(ok({ id: 'a' }));
      await makeActions().updateScheduledTask(
        'a/b',
        { enabled: false },
        '/abs/path',
      );
      expect(fetchMock.mock.calls[0][0]).toBe(
        '/workspaces/%2Fabs%2Fpath/scheduled-tasks/a%2Fb',
      );
    });

    // 【補足】workspaceId 省略時や undefined を明示した場合は、プライマリ用の /scheduled-tasks を使う。
    it('falls back to the primary (unqualified) route when omitted', async () => {
      fetchMock.mockResolvedValue(ok({ v: 1, tasks: [] }));
      await makeActions().listScheduledTasks();
      await makeActions().listScheduledTasks(undefined);
      expect(fetchMock.mock.calls[0][0]).toBe('/scheduled-tasks');
      expect(fetchMock.mock.calls[1][0]).toBe('/scheduled-tasks');
    });
  });
});

// 【補足】所有者指定（expectedSessionId）付き変更操作の、デーモン機能（'scheduled_task_owner_selection'）による可否を検証する。
// 未対応の旧デーモンはクエリを無視して他セッションのタスクを変更し得るため、送信前に拒否する必要がある。
describe('owner-selected scheduled-task mutations', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】デーモンが対応を表明していれば、expectedSessionId 付きで送信する。
  it('sends an owner-selected mutation when the capability is advertised', async () => {
    fetchMock.mockResolvedValue(ok({ id: 'child' }));
    await makeActions().updateScheduledTask(
      'child',
      { enabled: false },
      undefined,
      'session-a',
    );
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/scheduled-tasks/child?expectedSessionId=session-a',
    );
  });

  // 【補足】未対応（features が空）なら HTTP を一切送らずに 'expectedSessionId' を含むエラーで reject する。
  it('rejects owner selection before HTTP when the daemon lacks the capability', async () => {
    await expect(
      makeActions(undefined, []).deleteScheduledTask(
        'child',
        undefined,
        'session-a',
      ),
    ).rejects.toThrow('expectedSessionId');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// 【補足】スケジュールタスク画面で使う、セッショングループ一覧・作成とプロバイダー読み込みの振り分けを検証する。
// 明示されたワークスペースが現在のワークスペースと異なる（または未設定）なら client.workspaceByCwd() 経由、
// 同じなら非修飾の client メソッドを直接使う。誤ると別ワークスペースのタスクに
// プライマリのグループやモデル一覧が紐づいてしまう。
describe('scheduled-task routing workspace actions', () => {
  // 【補足】現在のワークスペースが未設定（getWorkspaceCwd → undefined）でも、明示指定があれば修飾クライアントを使う。
  it('uses an explicit workspace even when no current workspace is bound', async () => {
    const qualified = {
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
      workspaceProviders: vi.fn().mockResolvedValue({ providers: [] }),
    };
    const client = {
      workspaceByCwd: vi.fn().mockReturnValue(qualified),
      listSessionGroups: vi.fn(),
      createSessionGroup: vi.fn(),
      workspaceProviders: vi.fn(),
    };
    const actions = createDaemonWorkspaceActions({
      getClient: () => client as never,
      getWorkspaceCwd: () => undefined,
      baseUrl: '',
    });

    await actions.listSessionGroups('/repo/secondary');
    await actions.createSessionGroup(
      { name: 'Automations', color: 'blue' },
      '/repo/secondary',
    );
    await actions.loadProviders('/repo/secondary');

    expect(client.workspaceByCwd).toHaveBeenCalledTimes(3);
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/repo/secondary');
    expect(qualified.listSessionGroups).toHaveBeenCalledOnce();
    expect(qualified.createSessionGroup).toHaveBeenCalledWith({
      name: 'Automations',
      color: 'blue',
    });
    expect(qualified.workspaceProviders).toHaveBeenCalledOnce();
    expect(client.listSessionGroups).not.toHaveBeenCalled();
    expect(client.createSessionGroup).not.toHaveBeenCalled();
    expect(client.workspaceProviders).not.toHaveBeenCalled();
  });

  // 【補足】現在のワークスペース（/repo/main）と違うワークスペースが明示されたら修飾クライアントを使う。
  it('uses an explicit workspace when a different workspace is bound', async () => {
    const qualified = {
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
      workspaceProviders: vi.fn().mockResolvedValue({ providers: [] }),
    };
    const client = {
      workspaceByCwd: vi.fn().mockReturnValue(qualified),
      listSessionGroups: vi.fn(),
      createSessionGroup: vi.fn(),
      workspaceProviders: vi.fn(),
    };
    const actions = createDaemonWorkspaceActions({
      getClient: () => client as never,
      getWorkspaceCwd: () => '/repo/main',
      baseUrl: '',
    });

    await actions.listSessionGroups('/repo/secondary');
    await actions.createSessionGroup(
      { name: 'Automations', color: 'blue' },
      '/repo/secondary',
    );
    await actions.loadProviders('/repo/secondary');

    expect(client.workspaceByCwd).toHaveBeenCalledTimes(3);
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/repo/secondary');
    expect(client.listSessionGroups).not.toHaveBeenCalled();
    expect(client.createSessionGroup).not.toHaveBeenCalled();
    expect(client.workspaceProviders).not.toHaveBeenCalled();
  });

  // 【補足】明示指定が現在のワークスペースと同じなら workspaceByCwd は使わず、非修飾のメソッドを直接呼ぶ。
  it('uses unqualified actions when the explicit workspace is already bound', async () => {
    const client = {
      workspaceByCwd: vi.fn(),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
      workspaceProviders: vi.fn().mockResolvedValue({ providers: [] }),
    };
    const actions = createDaemonWorkspaceActions({
      getClient: () => client as never,
      getWorkspaceCwd: () => '/repo/main',
      baseUrl: '',
    });

    await actions.listSessionGroups('/repo/main');
    await actions.createSessionGroup(
      { name: 'Automations', color: 'blue' },
      '/repo/main',
    );
    await actions.loadProviders('/repo/main');

    expect(client.workspaceByCwd).not.toHaveBeenCalled();
    expect(client.listSessionGroups).toHaveBeenCalledOnce();
    expect(client.createSessionGroup).toHaveBeenCalledOnce();
    expect(client.workspaceProviders).toHaveBeenCalledOnce();
  });
});
