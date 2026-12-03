// 【補足】このファイルの役割: Web Shell の Service Worker スクリプト client/sw.js の振る舞いを検証するテスト。
// sw.js はブラウザのバックグラウンドで動き、ページの通信（fetch）を横取りできる。方針は次のとおり:
// 1. ハッシュ付きビルド成果物（/assets/index-abc12345.js など）だけをキャッシュ優先（cache-first）で返す
// 2. manifest・daemon API・認証付き・SSE（text/event-stream）・他オリジンには一切手を出さない
// 3. HTML は決してキャッシュせず、daemon に繋がらないときだけ 503 の「再試行」ページを返す
// 4. 新しいバージョンが有効化されたら古いシェル用キャッシュを削除する
// sw.js は素の JS なので、node:vm の runInNewContext で self / caches / fetch をモックした
// 独立コンテキストで実行し、登録されたイベントリスナーを直接呼び出してテストしている。
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

// ビルド前の sw.js ソースを文字列として読み込む（import.meta.url はこのファイルの URL。ESM での __dirname 相当）。
const source = readFileSync(new URL('./sw.js', import.meta.url), 'utf8');

// 【補足】new Response() の type は通常 'default' になる。sw.js は「同一オリジン応答（type === 'basic'）」
// だけをキャッシュするので、テスト用に type を 'basic' に上書きした Response を作るヘルパー。
function basicResponse(body: string, init?: ResponseInit) {
  const response = new Response(body, init);
  Object.defineProperty(response, 'type', { value: 'basic' });
  return response;
}

// Service Worker の実行環境を模擬するハーネス。
// - fetch: ネットワーク取得のモック
// - cache / caches: CacheStorage のモック（中身は Map で保持）
// - self: Service Worker のグローバル。addEventListener で登録されたリスナーを listeners に記録する
// 戻り値の fetchEvent() は 'fetch' イベントを、lifecycle() は 'install' / 'activate' イベントを発火させる。
function worker() {
  const fetch = vi.fn();
  const store = new Map<string, Response>();
  const listeners = new Map<string, (event: unknown) => void>();
  const cache = {
    match: vi.fn(async (request: Request) => store.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      store.set(request.url, response);
    }),
  };
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async (): Promise<string[]> => []),
    delete: vi.fn(async () => true),
  };
  const self = {
    location: { origin: 'https://qwen.example' },
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
  };
  // sw.js を上記モックをグローバルとして実行する。ここで sw.js が install/activate/fetch のリスナーを登録する。
  runInNewContext(source, { self, caches, fetch, URL, Response });
  // fetch イベントを発火させる。respondWith が呼ばれた＝SW が応答を横取りした、呼ばれない＝ブラウザ任せ。
  // waitUntil に渡された Promise（キャッシュ書き込みなど、応答後も続く処理）は pending に集めて後で待てるようにする。
  function fetchEvent(path: string, overrides: Record<string, unknown> = {}) {
    const respondWith = vi.fn();
    const pending: Array<Promise<unknown>> = [];
    const request = {
      url: new URL(path, self.location.origin).href,
      method: 'GET',
      mode: 'cors',
      headers: new Headers(),
      ...overrides,
    };
    listeners.get('fetch')!({
      request,
      respondWith,
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    });
    return { respondWith, request, pending };
  }
  // install / activate のようなライフサイクルイベントを発火させ、waitUntil の処理完了まで待つ。
  async function lifecycle(type: string) {
    const pending: Array<Promise<unknown>> = [];
    listeners.get(type)!({
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    });
    await Promise.all(pending);
  }
  return { fetch, cache, caches, self, fetchEvent, lifecycle };
}

// ハッシュ付きアセットのキャッシュ挙動。
describe('service worker shell assets', () => {
  // 1 回目はネットワークから取得してキャッシュに保存し、2 回目以降はキャッシュから返す。
  // 保存するのは clone() した独立の本文なので、ブラウザが最初の応答本文を読み切っても
  // キャッシュ側の本文は何度でも読めることを検証する（clone し忘れると 2 回目以降が空になる）。
  // VERSION 未定義時はキャッシュ名が 'qwen-code-shell-v1-dev' になることも確認。
  it('keeps an independent cached body after the browser consumes the response', async () => {
    const w = worker();
    w.fetch.mockResolvedValueOnce(basicResponse('asset-v1'));
    const first = w.fetchEvent('/assets/index-abc12345.js');
    const response: Response = await first.respondWith.mock.calls[0][0];
    expect(await response.text()).toBe('asset-v1');
    await Promise.all(first.pending);
    for (let i = 0; i < 2; i++) {
      const hit = w.fetchEvent('/assets/index-abc12345.js');
      const cached: Response = await hit.respondWith.mock.calls[0][0];
      expect(await cached.text()).toBe('asset-v1');
    }
    expect(w.fetch).toHaveBeenCalledOnce();
    expect(w.caches.open).toHaveBeenCalledWith('qwen-code-shell-v1-dev');
  });

  // プライベートブラウズ等で caches.open が失敗しても、ネットワークから読み込んで UI 表示を妨げないこと。
  it('still loads assets when CacheStorage is unavailable', async () => {
    const w = worker();
    w.caches.open.mockRejectedValueOnce(new Error('Storage disabled'));
    w.fetch.mockResolvedValueOnce(basicResponse('online'));
    const event = w.fetchEvent('/assets/index-abc12345.js');
    expect(await (await event.respondWith.mock.calls[0][0]).text()).toBe(
      'online',
    );
  });

  // 容量超過で cache.put が失敗しても、waitUntil に渡した Promise は reject せず解決すること
  // （reject されると SW のイベント処理が失敗扱いになるため）。
  it('settles the cache lifetime promise when storage is full', async () => {
    const w = worker();
    w.cache.put.mockRejectedValueOnce(new Error('Quota exceeded'));
    w.fetch.mockResolvedValueOnce(basicResponse('online'));
    const event = w.fetchEvent('/assets/index-abc12345.js');
    expect(await (await event.respondWith.mock.calls[0][0]).text()).toBe(
      'online',
    );
    await expect(Promise.all(event.pending)).resolves.toEqual([undefined]);
  });

  // 404 などの失敗レスポンスはキャッシュしないこと（エラー応答を固定化しないため）。
  it('does not cache failed responses', async () => {
    const w = worker();
    w.fetch.mockResolvedValueOnce(basicResponse('Not found', { status: 404 }));
    const event = w.fetchEvent('/assets/missing-abc12345.js');
    expect((await event.respondWith.mock.calls[0][0]).status).toBe(404);
    expect(w.cache.put).not.toHaveBeenCalled();
  });
});

// SW が横取りしてはいけないリクエスト群。いずれも respondWith も fetch も caches.open も呼ばれないことを確認する。
// manifest・アイコン（ハッシュなし）・daemon API（/session, /capabilities, /health）・POST・
// Authorization ヘッダー付き・SSE ストリーム・他オリジンが対象。
// 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s / %j はテスト名への埋め込み。
describe('service worker bypass', () => {
  it.each([
    ['/manifest.webmanifest', {}],
    ['/assets/icon-192.png', {}],
    ['/assets/icon.svg', {}],
    ['/session/abc/events', {}],
    ['/capabilities', {}],
    ['/health', {}],
    ['/permission/request', { method: 'POST' }],
    ['/assets/main.js', { method: 'POST' }],
    ['/', { method: 'POST' }],
    [
      '/assets/index-abc12345.js',
      { headers: new Headers({ authorization: 'Bearer x' }) },
    ],
    [
      '/assets/index-abc12345.js',
      { headers: new Headers({ accept: 'text/event-stream' }) },
    ],
    ['https://other.example/assets/index.js', {}],
  ])('leaves %s to the browser network stack (%j)', (path, overrides) => {
    const w = worker();
    expect(w.fetchEvent(path, overrides).respondWith).not.toHaveBeenCalled();
    expect(w.fetch).not.toHaveBeenCalled();
    expect(w.caches.open).not.toHaveBeenCalled();
  });
});

// ページ遷移（mode: 'navigate'）の扱い。
describe('service worker navigation', () => {
  // オンライン時の遷移は fetch 結果をそのまま返し、HTML をキャッシュしないこと（古いセッション画面を見せないため）。
  it('passes successful navigations through without caching HTML', async () => {
    const w = worker();
    const online = new Response('document html');
    w.fetch.mockResolvedValueOnce(online);
    const event = w.fetchEvent('/', { mode: 'navigate' });
    expect(await event.respondWith.mock.calls[0][0]).toBe(online);
    expect(w.caches.open).not.toHaveBeenCalled();
  });

  // daemon 停止中（fetch が TypeError で失敗）なら、no-store の 503 HTML（英語＋中国語の再試行案内）を返すこと。
  it('returns a real 503 retry page when the daemon is offline', async () => {
    const w = worker();
    w.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const event = w.fetchEvent('/session/123', { mode: 'navigate' });
    const response: Response = await event.respondWith.mock.calls[0][0];
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('Try again');
    expect(html).toContain('重试');
    expect(w.caches.open).not.toHaveBeenCalled();
  });

  // 503 ページの「Try again」リンクの onclick を実際に評価し、location.reload() を呼んで
  // false を返す（＝リンク遷移自体はキャンセルする）ことを検証する。
  // href="" のまま遷移すると、クエリ付きの現在 URL が失われる可能性があるため【推測】。
  it('reloads the current document and cancels Retry link navigation', async () => {
    const w = worker();
    w.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const event = w.fetchEvent('/session/123?workspace=review', {
      mode: 'navigate',
    });
    const response: Response = await event.respondWith.mock.calls[0][0];
    const dom = new JSDOM(await response.text());
    const handler = dom.window.document
      .querySelector('a')!
      .getAttribute('onclick');
    expect(handler).not.toBeNull();
    const reload = vi.fn();
    const result = runInNewContext(`(function () { ${handler} })()`, {
      location: { reload },
    });
    expect(reload).toHaveBeenCalledOnce();
    expect(result).toBe(false);
    dom.window.close();
  });

  // iframe などのサブフレーム遷移は横取りしないこと。
  it('leaves subframe navigations to the browser network stack', () => {
    const w = worker();
    const event = w.fetchEvent('/frame.html', {
      mode: 'navigate',
      destination: 'iframe',
    });
    expect(event.respondWith).not.toHaveBeenCalled();
    expect(w.fetch).not.toHaveBeenCalled();
  });
});

describe('service worker lifecycle', () => {
  // install で即 skipWaiting、activate で clients.claim し、'qwen-code-shell-' で始まる
  // 現行以外のキャッシュだけ削除する（無関係なキャッシュは残す）ことを検証する。
  it('activates immediately and removes only older shell caches', async () => {
    const w = worker();
    w.caches.keys.mockResolvedValueOnce([
      'qwen-code-shell-v1-dev',
      'qwen-code-shell-v1-0.1.0',
      'unrelated-cache',
    ]);
    await w.lifecycle('install');
    await w.lifecycle('activate');
    expect(w.self.skipWaiting).toHaveBeenCalledOnce();
    expect(w.self.clients.claim).toHaveBeenCalledOnce();
    expect(w.caches.delete.mock.calls).toEqual([['qwen-code-shell-v1-0.1.0']]);
  });
});
