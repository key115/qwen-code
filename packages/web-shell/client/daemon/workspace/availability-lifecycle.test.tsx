// @vitest-environment jsdom
import { StrictMode, act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useDaemonAvailabilityController } from '../availability-context.js';
import { SessionCatalogStore } from '../../session-catalog/session-catalog-store.js';
import {
  findDaemonAvailability,
  type DaemonAvailability,
} from '../availability.js';
import { detachDaemonClient } from '../session/clientLifecycle';
import { createDaemonRestRequest } from '../rest-request.js';
import {
  DaemonWorkspaceProvider,
  useOptionalDaemonWorkspace,
} from './DaemonWorkspaceProvider';
import type { DaemonWorkspaceContextValue } from './types.js';

// 【補足】このファイルの役割: ./DaemonWorkspaceProvider.tsx と ../availability.ts（daemon の
// 接続可否監視 DaemonAvailability）を組み合わせたときの「ライフサイクル」の結合テスト。
// 実際に React でプロバイダーを描画（jsdom 上）し、fetch だけをモックにして次を検証する。
// - 診断プローブ（GET /health → GET /capabilities）による接続エラーからの回復
// - 古いプローブ結果が新しい capabilities を上書きしないこと（世代管理）
// - ブランド取得（GET /brand）の再試行が上限付きであること
// - アンマウント・StrictMode・autoConnect 切り替え時に、復旧ループの停止やレジストリ
//   （findDaemonAvailability が引く「接続キー → 可用性」の表）が正しく保たれること
// - daemon が落ちている間はリクエストを送らずに DaemonUnavailableError で即失敗する
//   「オフラインゲート」が働くこと
// 再試行タイマー（5s/15s/30s のバックオフ）を実時間で待たないよう、偽タイマー（fake timers）を使う。

// 【補足】テスト全体で共有する状態。offline を true にすると fetch モックが TypeError
// （ブラウザの fetch がネットワーク断で投げる例外と同じ型）を投げ、daemon ダウンを再現する。
// connections は Probe が描画のたびに記録する「プロバイダー ID → 可用性・クライアント・
// ワークスペース状態」で、テストはここから最新の値を取り出して検証する。
let root: Root;
let container: HTMLDivElement;
let offline = false;
let fetchMock: ReturnType<typeof vi.fn<typeof globalThis.fetch>>;
const connections = new Map<
  string,
  {
    availability: DaemonAvailability;
    client: DaemonClient;
    workspace: DaemonWorkspaceContextValue;
  }
>();

// 【補足】プロバイダー配下に置く観測用コンポーネント。React のフック（コンテキスト）経由でしか
// 取れない値を、テストコードから参照できるよう外部の Map に書き出す。何も描画しない（null を返す）。
function Probe({ id }: { id: string }) {
  const availability = useDaemonAvailabilityController();
  const workspace = useOptionalDaemonWorkspace();
  const client = workspace?.client;
  if (availability && client && workspace) {
    connections.set(id, { availability, client, workspace });
  }
  return null;
}

// 【補足】Probe を内包した DaemonWorkspaceProvider の JSX を作るヘルパー。
// props で autoConnect（自動接続の有無）や token（認証トークン）を変えられる。
function provider(
  id: string,
  props: { autoConnect?: boolean; token?: string } = {},
) {
  return (
    <DaemonWorkspaceProvider baseUrl="https://daemon.example" {...props}>
      <Probe id={id} />
    </DaemonWorkspaceProvider>
  );
}

// 【補足】既定の fetch モックは daemon の正常応答を返す（/health は status: 'ok'、
// /capabilities は空の features）。IS_REACT_ACT_ENVIRONMENT は React に「act() 内で更新を
// 処理するテスト環境」だと知らせるフラグで、これが無いと act 関連の警告が出る。
beforeEach(() => {
  vi.useFakeTimers();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  offline = false;
  connections.clear();
  fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
    if (offline) throw new TypeError('offline');
    const path = new URL(String(input)).pathname;
    if (path === '/health') return Response.json({ status: 'ok' });
    if (path === '/capabilities') return Response.json({ features: [] });
    if (path === '/brand') return Response.json({});
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// 【補足】capabilities の取得が 503（daemon 起動途中）で失敗してワークスペースが 'error' 状態に
// なっても、可用性自体は 'available' のまま（/health は応答する）というケースの回復を検証する。
// it.each で「初回接続時の失敗（initial）」と「refreshCapabilities による再取得時の失敗（refresh）」の
// 2 通りを同じ手順で試す。手順:
// 1. /health の応答を Promise で保留しておき、/capabilities だけを 1 回失敗させる
// 2. 'error' 状態を確認後、診断プローブ（availability.check()）を走らせ /health を解放する
// 3. プローブが読んだ capabilities（recovered）が採用され、'connected' に戻ること
// 4. 回復しても generation（障害世代）は進まず、リスナー通知は 1 回だけであること
// 5. その後 120 秒進めても余計な再プローブが起きず、すべて GET（method 指定なし）であること
it.each(['initial', 'refresh'] as const)(
  'recovers a failed %s capabilities request when diagnostics stay available',
  async (mode) => {
    let failCapabilities = mode === 'initial';
    let releaseHealth!: (response: Response) => void;
    const health = new Promise<Response>((resolve) => {
      releaseHealth = resolve;
    });
    fetchMock.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/health') return health;
      if (path === '/capabilities') {
        if (failCapabilities) {
          failCapabilities = false;
          return Response.json({ error: 'Starting' }, { status: 503 });
        }
        return Response.json({ features: ['current'] });
      }
      return Response.json({});
    });
    await act(async () => {
      root.render(provider('diagnostic'));
    });
    const current = () => connections.get('diagnostic')!;
    if (mode === 'refresh') {
      expect(current().workspace.status).toBe('connected');
      failCapabilities = true;
      await act(async () => {
        await current().workspace.refreshCapabilities!().catch(() => undefined);
      });
    }
    expect(current().workspace.status).toBe('error');
    const { availability } = current();
    expect(availability.getSnapshot()).toBe('available');
    const generation = availability.getGeneration();
    const listener = vi.fn();
    const unsubscribe = availability.subscribe(listener);
    fetchMock.mockImplementation(async (input) =>
      Response.json(
        String(input).endsWith('/capabilities')
          ? { features: ['recovered'] }
          : {},
      ),
    );
    await act(async () => {
      releaseHealth(Response.json({ status: 'ok' }));
      await availability.check();
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(availability.getSnapshot()).toBe('available');
    expect(availability.getGeneration()).toBe(generation);
    expect(current().workspace.status).toBe('connected');
    expect(current().workspace.error).toBeUndefined();
    expect(current().workspace.capabilities?.features).toEqual(['recovered']);
    await expect(current().workspace.getCapabilities!()).resolves.toEqual(
      availability.recoveredCapabilities,
    );
    const requests = fetchMock.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(fetchMock).toHaveBeenCalledTimes(requests);
    expect(fetchMock.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    unsubscribe();
  },
);

// 【補足】競合状態（race condition）のテスト。診断プローブの /capabilities 応答（古い 'pre-add'）を
// 保留している間に、refreshCapabilities で新しい 'added' を取得する。その後に古いプローブ結果が
// 届いても、正常接続中の診断プローブの結果は採用されない（DaemonWorkspaceProvider の update() は
// 「回復」か「未接続」時だけ recoveredCapabilities を採用する）ため、'added' が維持されることを確認する。
// これが崩れると、拡張機能の追加直後などに UI が古い機能一覧へ巻き戻ってしまう。
it('keeps a newer capabilities refresh when a diagnostic probe lands later', async () => {
  let capabilitiesCalls = 0;
  let releaseProbeCapabilities!: (response: Response) => void;
  fetchMock.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/health') return Response.json({ status: 'ok' });
    if (path === '/capabilities') {
      capabilitiesCalls++;
      if (capabilitiesCalls === 1) {
        return Response.json({ features: ['pre-add'] });
      }
      if (capabilitiesCalls === 2) {
        return new Promise<Response>((resolve) => {
          releaseProbeCapabilities = resolve;
        });
      }
      return Response.json({ features: ['added'] });
    }
    return Response.json({});
  });
  await act(async () => {
    root.render(provider('stale-probe'));
  });
  const current = () => connections.get('stale-probe')!;
  expect(current().workspace.status).toBe('connected');
  expect(current().workspace.capabilities?.features).toEqual(['pre-add']);
  const diagnostics = current().availability.check();
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await current().workspace.refreshCapabilities!();
  });
  expect(current().workspace.capabilities?.features).toEqual(['added']);
  releaseProbeCapabilities(Response.json({ features: ['pre-add'] }));
  await act(async () => diagnostics);
  expect(current().workspace.capabilities?.features).toEqual(['added']);
  await expect(current().workspace.getCapabilities!()).resolves.toMatchObject({
    features: ['added'],
  });
});

// 【補足】ホワイトラベル用のブランド取得（GET /brand）が 503 で失敗し続けても、再試行は
// 「初回 + 1 回（BRAND_RETRY_DELAY_MS 後）」の計 2 回で止まることを確認する。
// 診断プローブが成功しても接続は元から available なので「回復」扱いにならず、ブランドの
// 再取得は起きない（brandRequests が 1 のまま）点も検証している。無制限に再試行すると
// 起動中の daemon に負荷をかけ続けるため。
it('keeps brand retries bounded while successful diagnostics stay available', async () => {
  let releaseHealth!: (response: Response) => void;
  const health = new Promise<Response>((resolve) => {
    releaseHealth = resolve;
  });
  let brandRequests = 0;
  fetchMock.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/health') return (await health).clone();
    if (path === '/capabilities') return Response.json({ features: [] });
    if (path === '/brand' && ++brandRequests <= 2) {
      return Response.json({ error: 'Starting' }, { status: 503 });
    }
    return Response.json({});
  });
  await act(async () => {
    root.render(provider('brand'));
  });
  expect(brandRequests).toBe(1);
  const { availability } = connections.get('brand')!;
  await act(async () => {
    releaseHealth(Response.json({ status: 'ok' }));
    await availability.check();
  });
  expect(brandRequests).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(brandRequests).toBe(2);
  expect(availability.getSnapshot()).toBe('available');
});

// 【補足】別々の daemon を指す 2 つのプロバイダーをオフラインにして復旧ループ（再プローブの
// タイマー）を動かした後、同じ描画（commit）で両方をアンマウントする。どちらのループも停止し
// （以後 fetch が増えない）、破棄済みの可用性は assertAvailable() で 'unavailable' 例外を
// 投げることを確認する。片方しか止まらないとアンマウント後も裏でリクエストが漏れ続ける。
it('stops both recovery loops when two providers unmount in the same commit', async () => {
  await act(async () => {
    root.render(
      <>
        <DaemonWorkspaceProvider baseUrl="https://first.example">
          <Probe id="first" />
        </DaemonWorkspaceProvider>
        <DaemonWorkspaceProvider baseUrl="https://second.example">
          <Probe id="second" />
        </DaemonWorkspaceProvider>
      </>,
    );
  });
  offline = true;
  await act(async () => {
    await Promise.all(
      [...connections.values()].map(({ availability }) => availability.check()),
    );
  });
  expect(
    fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/health')),
  ).toHaveLength(2);
  await act(async () => root.render(null));
  const requestsAtUnmount = fetchMock.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(fetchMock).toHaveBeenCalledTimes(requestsAtUnmount);
  for (const { availability } of connections.values()) {
    expect(() => availability.assertAvailable()).toThrow('unavailable');
  }
});

// 【補足】同じ baseUrl を指す 2 つのプロバイダーがオフライン状態のとき、どちらか一方
// （先に登録された方／後に登録された方）をアンマウントしても、残った方の可用性がレジストリに
// 残ることを確認する。その結果、可用性監視を介した REST 呼び出し（createDaemonRestRequest）は
// fetch を一切発行せず DaemonUnavailableError で即座に失敗する（＝オフラインゲートが維持される）。
it.each(['first', 'second'])(
  'keeps the offline gate when the %s same-target provider unmounts',
  async (removed) => {
    const renderProviders = (ids: string[]) =>
      root.render(
        <>
          {ids.map((id) => (
            <DaemonWorkspaceProvider key={id} baseUrl="https://daemon.example">
              <Probe id={id} />
            </DaemonWorkspaceProvider>
          ))}
        </>,
      );
    await act(async () => renderProviders(['first', 'second']));
    offline = true;
    await act(async () => {
      await Promise.all(
        [...connections.values()].map(({ availability }) =>
          availability.check(),
        ),
      );
    });
    const remaining = removed === 'first' ? 'second' : 'first';
    await act(async () => renderProviders([remaining]));
    expect(findDaemonAvailability('https://daemon.example')).toBe(
      connections.get(remaining)!.availability,
    );
    const requestsBefore = fetchMock.mock.calls.length;
    await expect(
      createDaemonRestRequest('https://daemon.example')('/goals'),
    ).rejects.toMatchObject({ name: 'DaemonUnavailableError' });
    expect(fetchMock).toHaveBeenCalledTimes(requestsBefore);
  },
);

// 【補足】React の StrictMode は開発時に effect を「実行 → クリーンアップ → 再実行」と二重に
// 走らせる。プロバイダーはクライアントの破棄をマイクロタスク分遅らせてこれに対処している。
// その後でもクライアントが同一のまま使え、オフライン → 復帰（5 秒後の再プローブ）で
// 'available' に戻って REST 呼び出しが成功することを確認する。
it('preserves a recoverable connection across StrictMode effect cleanup', async () => {
  await act(async () => {
    root.render(<StrictMode>{provider('strict')}</StrictMode>);
  });
  const { availability, client } = connections.get('strict')!;
  expect(() => availability.assertAvailable()).not.toThrow();
  offline = true;
  await act(async () => availability.check());
  expect(availability.getSnapshot()).toBe('unavailable');
  offline = false;
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(availability.getSnapshot()).toBe('available');
  await expect(client.requestRest('/status')).resolves.toMatchObject({
    ok: true,
  });
  expect(connections.get('strict')!.client).toBe(client);
});

// 【補足】プロバイダーのアンマウント時、子コンポーネントのクリーンアップでセッションからの
// 切断（../session/clientLifecycle の detachDaemonClient、本来は POST リクエスト）が走る。
// daemon がオフラインなら、この時点でもオフラインゲートが有効で、POST を送らずに
// DaemonUnavailableError で失敗することを確認する。レジストリからの登録解除は
// queueMicrotask で子のクリーンアップより後に行われるため、このゲートが間に合う。
// 最後に、アンマウント完了後はレジストリが空（undefined）になることも確認する。
it('keeps the offline gate available to child detach cleanup during provider unmount', async () => {
  const detached: Array<Promise<unknown>> = [];
  function ChildCleanup() {
    useEffect(
      () => () => {
        detached.push(
          detachDaemonClient({
            baseUrl: 'https://daemon.example',
            sessionId: 'session-1',
            clientId: 'client-1',
          }).catch((error: unknown) => error),
        );
      },
      [],
    );
    return <Probe id="detach" />;
  }
  await act(async () => {
    root.render(
      <DaemonWorkspaceProvider baseUrl="https://daemon.example">
        <ChildCleanup />
      </DaemonWorkspaceProvider>,
    );
  });
  offline = true;
  await act(async () => connections.get('detach')!.availability.check());
  const requestsBeforeUnmount = fetchMock.mock.calls.length;
  await act(async () => root.render(null));
  expect(detached).toHaveLength(1);
  expect(await detached[0]).toMatchObject({ name: 'DaemonUnavailableError' });
  expect(fetchMock).toHaveBeenCalledTimes(requestsBeforeUnmount);
  expect(
    fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
  ).toHaveLength(0);
  expect(findDaemonAvailability('https://daemon.example')).toBeUndefined();
});

// 【補足】daemon が利用不可の間はセッション一覧ストア（SessionCatalogStore）のポーリングを
// 一時停止し（setPaused(true)）、復旧後に再開する（setPaused(false)）ことを確認する。
// vi.spyOn でプロトタイプのメソッドを監視し、呼び出し引数だけを見ている（実装はそのまま動く）。
it('pauses the workspace catalog while the daemon is unavailable', async () => {
  const setPaused = vi.spyOn(SessionCatalogStore.prototype, 'setPaused');
  await act(async () => root.render(provider('paused')));
  const { availability } = connections.get('paused')!;
  offline = true;
  await act(async () => availability.check(true));
  expect(setPaused).toHaveBeenLastCalledWith(true);
  offline = false;
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(setPaused).toHaveBeenLastCalledWith(false);
});

// 【補足】autoConnect を true → false → true と切り替えたとき、無効化で古い可用性が破棄・
// 登録解除され、再有効化では新しい可用性が作られてレジストリに登録されることを確認する。
// 破棄済みの古いオブジェクトを使い回すと、永遠に 'unavailable' のままになってしまうため。
it('creates a fresh usable controller when autoConnect is disabled then enabled', async () => {
  const renderEnabled = (autoConnect: boolean) =>
    root.render(provider('toggle', { autoConnect }));
  await act(async () => renderEnabled(true));
  const first = connections.get('toggle')!;
  await act(async () => renderEnabled(false));
  expect(findDaemonAvailability('https://daemon.example')).toBeUndefined();
  expect(() => first.availability.assertAvailable()).toThrow('unavailable');
  await act(async () => renderEnabled(true));
  const next = connections.get('toggle')!;
  expect(next.availability).not.toBe(first.availability);
  expect(findDaemonAvailability('https://daemon.example')).toBe(
    next.availability,
  );
  await expect(next.client.requestRest('/status')).resolves.toMatchObject({
    ok: true,
  });
});

// 【補足】StrictMode の遅延クリーンアップ（queueMicrotask(unregister)）の後も、有効な可用性が
// レジストリに残ることを確認する。キーは baseUrl（末尾スラッシュの有無は正規化される）と
// token の組なので、'https://daemon.example/' でも同じエントリが見つかる。
it('retains the active registry entry after deferred StrictMode cleanup', async () => {
  await act(async () => {
    root.render(
      <StrictMode>{provider('registry', { token: 'secret' })}</StrictMode>,
    );
  });
  const { availability } = connections.get('registry')!;
  expect(findDaemonAvailability('https://daemon.example/', 'secret')).toBe(
    availability,
  );
  offline = true;
  await act(async () => availability.check());
  expect(
    findDaemonAvailability('https://daemon.example', 'secret')?.getSnapshot(),
  ).toBe('unavailable');
});

// 【補足】プローブが 401 を受けると状態は 'auth-required' になり、自動再試行は止まる。
// ただしユーザーが別タブでログインし直すなど外部で解決できる可能性があるため、タブが
// 前面に戻った（visibilitychange イベント）ときには再プローブすることを確認する。
// Promise.resolve() を 2 回 await しているのは、check() 内部の非同期処理を進めるため。
it('probes on foreground after auth-required can be fixed externally', async () => {
  await act(async () => root.render(provider('auth')));
  const { availability } = connections.get('auth')!;
  fetchMock.mockImplementation(async () => new Response(null, { status: 401 }));
  await act(async () => availability.check(true));
  expect(availability.getSnapshot()).toBe('auth-required');
  const before = fetchMock.mock.calls.length;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
});
