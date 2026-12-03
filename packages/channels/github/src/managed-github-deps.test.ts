/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-github-deps.ts の createManagedGithubDeps() が返す
// 本番用依存（GitHub REST クライアントと状態ディレクトリのロック）を検証する統合寄りのテスト。
// モックではなく、node:http でローカルに「偽の GitHub API サーバー」を立て、実際の Octokit が
// HTTP で通信する経路を通して次の点を確かめる:
// - 通知・コメントの取得（ページング、since パラメータ、X-Poll-Interval ヘッダー）
// - コメント投稿失敗の分類（definitive = 確実に未書き込み / それ以外 = 曖昧で再照合が必要）
// - レート制限ヒントによるポーリング下限（poll floor）とその上限・期限切れ
// - 送信用プロキシ（egress proxy）経由の通信、ロックの排他、PR/CI 状態の集計
// 本番では packages/cli/src/commands/channel/managed-github.ts がこの deps を使う。
import { createServer, type IncomingMessage } from 'node:http';
import { connect as netConnect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManagedGithubDeps } from './managed-github-deps.js';
import type {
  GithubSendFailure,
  GithubSettings,
} from './managed-github-adapter.js';

const SETTINGS: GithubSettings = {
  token: 'ghp_secret_token',
  baseUrl: 'http://127.0.0.1:0', // replaced per test （テストごとに偽サーバーの URL に置き換える）
  pollInterval: 60_000,
};

// 【補足】偽 GitHub サーバーが返す応答（HTTP ステータス・追加ヘッダー・JSON ボディ）。
interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

// 【補足】偽の GitHub API サーバーを起動するヘルパー。
// 1. リクエストボディを読み切り、JSON として解析（失敗したら生文字列のまま）する。
// 2. 受信したリクエストを requests 配列に記録する（テストで URL やメソッドを検証するため）。
// 3. handler の戻り値（同期でも Promise でも可）を JSON 応答として返す。
// listen(0) でポート番号を OS に自動採番させ、他テストとのポート衝突を避けている。
// close() は closeAllConnections() で keep-alive 接続も強制切断し、テスト終了を待たせない。
async function fakeGithub(
  handler: (
    method: string,
    url: string,
    body: unknown,
  ) => Answer | Promise<Answer>,
) {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method!, url: req.url!, body });
      void Promise.resolve(handler(req.method!, req.url!, body)).then(
        (answer) => {
          res.writeHead(answer.status, {
            'content-type': 'application/json',
            ...answer.headers,
          });
          res.end(JSON.stringify(answer.body ?? {}));
        },
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// 【補足】各テストで作ったサーバーやクライアントの後始末関数を溜めておき、afterEach でまとめて実行する。
// splice(0) で配列を空にしつつ取り出すので、次のテストに後始末が持ち越されない。
// vi.unstubAllEnvs() は vi.stubEnv で書き換えた環境変数（NO_PROXY など）を元に戻す。
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// 【補足】偽サーバーを起動し、その URL を baseUrl にした ManagedGithubClient を作るヘルパー。
// サーバーとクライアントの後始末は自動で cleanups に登録される。
async function clientFor(
  handler: (
    method: string,
    url: string,
    body: unknown,
  ) => Answer | Promise<Answer>,
) {
  const github = await fakeGithub(handler);
  cleanups.push(github.close);
  const deps = createManagedGithubDeps();
  const client = await deps.createClient({
    ...SETTINGS,
    baseUrl: github.baseUrl,
  });
  cleanups.push(async () => client.disconnect());
  return { client, github };
}

describe('managed GitHub deps against a fake GitHub endpoint', () => {
  // 【補足】ボット自身のログイン名を取得できること、そして認証失敗（401）のエラーメッセージに
  // トークン文字列が漏れない（redact = 伏せ字化）ことを確認する。ログ経由の秘密漏洩を防ぐため。
  it('resolves the bot identity and redacts a credential failure', async () => {
    const ok = await clientFor(() => ({
      status: 200,
      body: { login: 'bot-user' },
    }));
    expect(await ok.client.resolveIdentity()).toBe('bot-user');

    const bad = await clientFor(() => ({
      status: 401,
      body: { message: 'Bad credentials' },
    }));
    const failure = await bad.client.resolveIdentity().catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure.message)).toMatch(/identity resolution failed/);
    expect(String(failure.message)).not.toContain(SETTINGS.token);
  });

  // 【補足】通知一覧の取得を検証する。
  // - Link ヘッダーの rel="next" をたどって 2 ページ目まで読む（ページング）
  // - 数値 id を文字列に正規化し、subject.url が null なら undefined にする
  // - since パラメータが URL エンコードされて送られる
  // - X-Poll-Interval: 90（秒）がポーリング下限 90,000ms として読み取られる
  it('paginates notifications, passes since and reads the poll floor', async () => {
    const { client, github } = await clientFor((method, url) => {
      const page = new URL(url, 'http://x').searchParams.get('page') ?? '1';
      if (page === '1') {
        return {
          status: 200,
          headers: {
            'x-poll-interval': '90',
            link: `<${github.baseUrl}/notifications?page=2>; rel="next"`,
          },
          body: [
            {
              id: 1,
              reason: 'mention',
              updated_at: '2026-11-16T10:00:00Z',
              subject: {
                title: 'One',
                url: `${github.baseUrl}/repos/o/r/issues/1`,
                type: 'Issue',
              },
            },
          ],
        };
      }
      return {
        status: 200,
        body: [
          {
            id: 2,
            reason: 'comment',
            updated_at: '2026-11-16T10:01:00Z',
            subject: { title: 'Two', url: null, type: 'Issue' },
          },
        ],
      };
    });
    const notifications = await client.listNotifications(
      '2026-11-16T09:59:00Z',
    );
    expect(notifications).toHaveLength(2);
    expect(notifications[0]).toEqual({
      id: '1',
      reason: 'mention',
      updated_at: '2026-11-16T10:00:00Z',
      subject: {
        title: 'One',
        url: `${github.baseUrl}/repos/o/r/issues/1`,
        type: 'Issue',
      },
    });
    expect(notifications[1]!.subject.url).toBeUndefined();
    expect(github.requests[0]!.url).toContain('since=2026-11-16T09%3A59%3A00Z');
    expect(client.pollIntervalFloorMs()).toBe(90_000);
  });

  // 【補足】Issue/PR コメント一覧の取得（since 付き）と、通知スレッドの既読化（PATCH）を確認する。
  it('lists comments with the since window and marks a thread read', async () => {
    const { client, github } = await clientFor((method, _url) => {
      if (method === 'PATCH') return { status: 205 };
      return {
        status: 200,
        body: [
          {
            id: 101,
            node_id: 'IC_101',
            body: '@bot-user hi',
            created_at: '2026-11-16T09:59:00Z',
            user: { login: 'Alice' },
          },
        ],
      };
    });
    const comments = await client.listComments(
      'Owner',
      'Repo',
      7,
      '2026-11-16T09:59:00Z',
    );
    expect(comments).toEqual([
      {
        id: 101,
        node_id: 'IC_101',
        body: '@bot-user hi',
        created_at: '2026-11-16T09:59:00Z',
        user: { login: 'Alice' },
      },
    ]);
    expect(github.requests[0]!.url).toContain(
      '/repos/Owner/Repo/issues/7/comments',
    );
    expect(github.requests[0]!.url).toContain('since=');
    await client.markThreadRead('123');
    expect(github.requests[1]).toMatchObject({
      method: 'PATCH',
      url: '/notifications/threads/123',
    });
  });

  // 【補足】コメント投稿が GitHub の採番した本物の id を返すことを確認する（送信レシートに記録される）。
  it('posts a comment and returns the real platform id', async () => {
    const { client, github } = await clientFor(() => ({
      status: 201,
      body: { id: 9001 },
    }));
    expect(await client.postComment('Owner', 'Repo', 7, 'reply text')).toEqual({
      id: 9001,
    });
    expect(github.requests[0]).toMatchObject({
      method: 'POST',
      url: '/repos/Owner/Repo/issues/7/comments',
      body: { body: 'reply text' },
    });
  });

  // 【補足】コメント投稿の失敗分類の表（テーブル駆動テスト）。
  // definitive: true  = サーバーが確実に書き込まずに拒否した（422/404/401/通常の 403）→ 'rejected' 扱い。
  // definitive: false = 書き込まれたか不明、または一時的（レート制限の 403/429、5xx）→ 'unknown' 扱いで
  //   後からリース照合器（lease reconciler）が決着させる。二重投稿を避ける「最大 1 回」配信のための区別。
  // 403 は x-ratelimit-remaining やメッセージ文言でレート制限か権限エラーかを見分ける。
  const refusalCases: Array<{
    label: string;
    status: number;
    headers: Record<string, string>;
    definitive: boolean;
    body?: unknown;
  }> = [
    { label: 'validation', status: 422, headers: {}, definitive: true },
    { label: 'gone thread', status: 404, headers: {}, definitive: true },
    { label: 'credential', status: 401, headers: {}, definitive: true },
    {
      label: 'permission',
      status: 403,
      headers: { 'x-ratelimit-remaining': '4999' },
      definitive: true,
    },
    {
      label: 'primary rate limit',
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'retry-after': '30' },
      definitive: false,
    },
    {
      label: 'secondary rate limit',
      status: 403,
      headers: { 'x-ratelimit-remaining': '50' },
      definitive: false,
      body: { message: 'You have exceeded a secondary rate limit' },
    },
    {
      label: 'too many requests',
      status: 429,
      headers: { 'retry-after': '30' },
      definitive: false,
    },
    { label: 'server error', status: 500, headers: {}, definitive: false },
  ];
  it.each(refusalCases)(
    'classifies a $label send refusal (definitive=$definitive)',
    async ({ status, headers, definitive, body }) => {
      const { client } = await clientFor(() => ({
        status,
        headers,
        body: body ?? { message: 'refused' },
      }));
      const failure = (await client
        .postComment('Owner', 'Repo', 7, 'reply')
        .catch((error) => error)) as GithubSendFailure;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.definitive).toBe(definitive);
      if (headers['retry-after'] === '30') {
        // The cooldown is an absolute deadline; a few ms elapse between the
        // request and the assertion.
        // （クールダウンは絶対時刻の期限なので、リクエストから検証までの数ミリ秒の経過を許容して 29 秒以上とする。）
        expect(client.pollIntervalFloorMs()).toBeGreaterThanOrEqual(29_000);
      }
    },
  );

  // 【補足】サーバーを先に閉じて接続できない状態にし、ネットワーク障害が曖昧（definitive=false）と
  // 分類されることを確認する。リクエストが届いたか分からないため「拒否」とは断定できない。
  it('classifies a network failure as ambiguous', async () => {
    const github = await fakeGithub(() => ({ status: 200, body: {} }));
    const deps = createManagedGithubDeps();
    const client = await deps.createClient({
      ...SETTINGS,
      baseUrl: github.baseUrl,
    });
    await github.close();
    const failure = (await client
      .postComment('Owner', 'Repo', 7, 'reply')
      .catch((error) => error)) as GithubSendFailure;
    expect(failure).toBeInstanceOf(Error);
    expect(failure.definitive).toBe(false);
    client.disconnect();
  });

  it('caps the poll floor at the 32-bit timer limit on every hint path', async () => {
    // Above 2^31-1 ms Node clamps the delay to ~1 ms, turning a rate-limit
    // cooldown into a retry storm; the Legacy channel caps the same hints.
    // Each far-future hint is asserted at EXACTLY the cap, not merely below
    // it: an upper bound alone would also pass if the hint were ignored and
    // the floor stayed 0, so the exact value pins honoring AND capping.
    //
    // 日本語
    // 2^31-1 ミリ秒を超える遅延を渡すと Node はそれを約 1ms に丸めてしまい、レート制限の
    // クールダウンが逆に再試行の嵐（retry storm）になる。レガシーチャネルも同じヒントに上限を設けている。
    // 遠い未来を示す各ヒントについて、上限「未満」ではなく「ちょうど上限値」であることを検証する。
    // 上限だけをチェックすると、ヒントが無視されて下限が 0 のままでも通ってしまうため、
    // 正確な値で「ヒントを尊重していること」と「上限で切っていること」の両方を固定する。
    // 【補足】検証するヒント経路は 3 つ: retry-after ヘッダー、x-ratelimit-reset（UNIX 秒）、X-Poll-Interval。
    const retryAfter = await clientFor(() => ({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'retry-after': '10000000000' },
      body: { message: 'rate limited' },
    }));
    await retryAfter.client
      .postComment('Owner', 'Repo', 7, 'reply')
      .catch(() => undefined);
    expect(retryAfter.client.pollIntervalFloorMs()).toBe(2_147_483_647);

    const farReset = Math.floor(Date.now() / 1000) + 100_000_000;
    const reset = await clientFor(() => ({
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(farReset),
      },
      body: { message: 'rate limited' },
    }));
    await reset.client
      .postComment('Owner', 'Repo', 7, 'reply')
      .catch(() => undefined);
    expect(reset.client.pollIntervalFloorMs()).toBe(2_147_483_647);

    const pollHeader = await clientFor(() => ({
      status: 200,
      headers: { 'x-poll-interval': '10000000000' },
      body: [],
    }));
    await pollHeader.client.listNotifications('2026-11-16T09:59:00Z');
    expect(pollHeader.client.pollIntervalFloorMs()).toBe(2_147_483_647);
  });

  it('routes GitHub traffic through the egress proxy, never direct', async () => {
    // @octokit/request v9 reads request.fetch, not the pre-fetch request.agent
    // option — an inert agent would go direct and fail in a proxy-only
    // deployment. Prove the wire path: undici's EnvHttpProxyAgent tunnels via
    // CONNECT, so the proxy must observe the tunnel to the target authority
    // and the target answers through it. NO_PROXY is stubbed because the host
    // exempts loopback.
    //
    // 日本語
    // @octokit/request v9 が読むのは request.fetch であり、fetch 以前の request.agent オプションではない。
    // 効かない agent を使うと通信は直結になり、プロキシ経由しか許されない環境で失敗する。
    // ここでは実際の通信経路を証明する: undici の EnvHttpProxyAgent は CONNECT メソッドでトンネルを張るので、
    // プロキシは対象ホスト（authority）へのトンネル要求を観測し、対象サーバーはそのトンネル越しに応答するはず。
    // 環境側がループバック（127.0.0.1）をプロキシ除外しているため、NO_PROXY を空にスタブしている。
    // 【補足】下の proxyServer は CONNECT を受けると対象へ TCP 接続し、双方向に pipe するだけの最小 HTTP プロキシ。
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    const target = await fakeGithub(() => ({
      status: 200,
      body: { login: 'tunneled-bot' },
    }));
    const targetPort = Number(new URL(target.baseUrl).port);
    const connects: string[] = [];
    const proxyServer = createServer((_req, res) => {
      res.writeHead(400);
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      connects.push(req.url ?? '');
      const [host, port] = (req.url ?? '').split(':');
      const upstream = netConnect(Number(port), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    const proxyPort = await new Promise<number>((resolve) =>
      proxyServer.listen(0, '127.0.0.1', () =>
        resolve((proxyServer.address() as { port: number }).port),
      ),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          proxyServer.close(() => resolve());
          proxyServer.closeAllConnections();
        }),
    );
    const deps = createManagedGithubDeps(`http://127.0.0.1:${proxyPort}`);
    const client = await deps.createClient({
      ...SETTINGS,
      baseUrl: target.baseUrl,
    });
    cleanups.push(async () => client.disconnect());
    expect(await client.resolveIdentity()).toBe('tunneled-bot');
    // The tunnel went through the proxy to the target authority; a direct
    // request would have left the proxy's CONNECT log empty.
    // （トンネルはプロキシを通って対象へ届いた。直結していたらプロキシの CONNECT 記録は空のはず。）
    expect(connects).toEqual([`127.0.0.1:${targetPort}`]);
    expect(target.requests).toHaveLength(1);
  });

  // 【補足】disconnect() でクライアントごとのプロキシ用 dispatcher が破棄され、以後の要求が失敗することを確認。
  // 破棄しないと接続が残り、プロセス終了やチャネル再起動時にソケットがリークする。
  it('destroys the proxy dispatcher on disconnect', async () => {
    vi.stubEnv('NO_PROXY', '');
    vi.stubEnv('no_proxy', '');
    const target = await fakeGithub(() => ({
      status: 200,
      body: { login: 'tunneled-bot' },
    }));
    const proxyServer = createServer((_req, res) => {
      res.writeHead(400);
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      const [host, port] = (req.url ?? '').split(':');
      const upstream = netConnect(Number(port), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    const proxyPort = await new Promise<number>((resolve) =>
      proxyServer.listen(0, '127.0.0.1', () =>
        resolve((proxyServer.address() as { port: number }).port),
      ),
    );
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          proxyServer.close(() => resolve());
          proxyServer.closeAllConnections();
        }),
    );
    const deps = createManagedGithubDeps(`http://127.0.0.1:${proxyPort}`);
    const client = await deps.createClient({
      ...SETTINGS,
      baseUrl: target.baseUrl,
    });
    expect(await client.resolveIdentity()).toBe('tunneled-bot');
    client.disconnect();
    await expect(client.resolveIdentity()).rejects.toThrow();
  });

  // 【補足】数値でないスレッド id を黙って URL に埋め込まず、明示的なエラーで拒否することを確認する。
  it('refuses a non-numeric notification thread id loudly', async () => {
    const { client } = await clientFor(() => ({ status: 205 }));
    await expect(client.markThreadRead('not-numeric')).rejects.toThrow(
      /not numeric/,
    );
  });

  it('lets a rate-limit cooldown expire instead of pinning the loop', async () => {
    // The hint is an absolute deadline, not a never-expiring duration: one
    // skewed reset or bogus retry-after must not silence polling for weeks.
    //
    // 日本語
    // ヒントは期限の切れない「期間」ではなく絶対時刻の「期限」である。時刻がずれた reset 値や
    // おかしな retry-after が 1 回来ただけで、何週間もポーリングが止まってはならない。
    // 【補足】Date.now を vi.spyOn でモックして時計を進め、期限後に下限が 0 に戻ることを確認する。
    // try/finally で mockRestore() し、他のテストに偽の時計を持ち越さない。
    const { client } = await clientFor(() => ({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'retry-after': '3600' },
      body: { message: 'rate limited' },
    }));
    await client
      .postComment('Owner', 'Repo', 7, 'reply')
      .catch(() => undefined);
    expect(client.pollIntervalFloorMs()).toBeGreaterThanOrEqual(3_599_000);
    const realNow = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 3_600_001);
    try {
      expect(client.pollIntervalFloorMs()).toBe(0);
    } finally {
      spy.mockRestore();
    }
    // The X-Poll-Interval duration floor is independent of the clock.
    // （X-Poll-Interval による「期間」としての下限は時計に依存しない。1 日進めても 60 秒のまま。）
    const polled = await clientFor(() => ({
      status: 200,
      headers: { 'x-poll-interval': '60' },
      body: [],
    }));
    await polled.client.listNotifications('2026-11-16T09:59:00Z');
    const spy2 = vi.spyOn(Date, 'now').mockReturnValue(realNow + 86_400_000);
    try {
      expect(polled.client.pollIntervalFloorMs()).toBe(60_000);
    } finally {
      spy2.mockRestore();
    }
  });

  // 【補足】同じ状態ディレクトリに対する 2 つ目のロック取得が失敗し、解放後は再取得できることを確認。
  // 同一チャネルのマネージドインスタンスが二重起動して状態ファイルを壊すのを防ぐため。
  it('serializes managed instances of one state directory with a lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'managed-github-lock-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const deps = createManagedGithubDeps();
    const release = await deps.lock(dir, () => {});
    await expect(deps.lock(dir, () => {})).rejects.toThrow();
    await release();
    const second = await deps.lock(dir, () => {});
    await second();
  });

  // 【補足】PR の基準情報（head SHA・マージ可能状態・open/closed）の取得を検証する。
  // GitHub はマージ可能性を非同期に計算するため、計算中は mergeable: null / 'unknown' が返る。
  // それを「不明 = undefined」に変換し、誤って状態変化（merge_conflict など）と判定しないようにする。
  it('reads the PR baseline and maps a computing mergeability to undefined', async () => {
    const { client, github } = await clientFor(() => ({
      status: 200,
      body: {
        head: { sha: 'sha-a' },
        mergeable: true,
        mergeable_state: 'clean',
        state: 'open',
      },
    }));
    expect(await client.getPullRequest('Owner', 'Repo', 9)).toEqual({
      headSha: 'sha-a',
      mergeableState: 'clean',
      state: 'open',
    });
    expect(github.requests[0]!.url).toContain('/repos/Owner/Repo/pulls/9');

    const computing = await clientFor(() => ({
      status: 200,
      body: {
        head: { sha: 'sha-a' },
        mergeable: null,
        mergeable_state: 'unknown',
        state: 'open',
      },
    }));
    expect(
      await computing.client.getPullRequest('Owner', 'Repo', 9),
    ).toMatchObject({ mergeableState: undefined });

    // Empty strings normalize to absent: the state validator refuses an
    // empty baseline field, so the writer must never persist one.
    // （空文字は「値なし」に正規化する。状態バリデーターは空の基準フィールドを拒否するので、書き込み側が
    // 空文字を永続化してはならない。）
    const empty = await clientFor(() => ({
      status: 200,
      body: {
        head: { sha: '' },
        mergeable: false,
        mergeable_state: '',
        state: 'open',
      },
    }));
    expect(await empty.client.getPullRequest('Owner', 'Repo', 9)).toMatchObject(
      { headSha: undefined, mergeableState: undefined },
    );
  });

  // 【補足】CI 状態は「check runs（GitHub Actions など）」と「combined status（旧来の commit status）」の
  // 2 つの API から集計する。check runs に失敗が 1 つでもあれば結論は failing で確定するので、
  // 2 つ目の API 呼び出しを省略する（API 消費量の節約）。
  it('aggregates a failing check run and skips the decided combined status', async () => {
    const { client, github } = await clientFor((_method, url) => {
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          body: {
            total_count: 2,
            check_runs: [
              { name: 'build', status: 'completed', conclusion: 'failure' },
              { name: 'lint', status: 'completed', conclusion: 'success' },
            ],
          },
        };
      }
      return { status: 200, body: { state: 'success', total_count: 1 } };
    });
    expect(await client.getCiStatus('Owner', 'Repo', 'sha-a')).toEqual({
      aggregate: 'failing',
      failedChecks: ['build'],
      namesIncomplete: false,
    });
    // A failure decides the aggregate: the combined status is never fetched.
    // （失敗が集計結果を確定させるので、combined status は取得されない。）
    expect(github.requests.map((r) => r.url)).toEqual([
      expect.stringContaining('/repos/Owner/Repo/commits/sha-a/check-runs'),
    ]);
  });

  it('flags the failed-check list incomplete when the early stop leaves unread pages', async () => {
    // Page 1 carries a failure and a next-page link: the aggregate is decided
    // and paging stops, but the names handed to the agent are only page 1's.
    //
    // 日本語
    // 1 ページ目に失敗と次ページへのリンクがある: 集計結果は確定してページングは止まるが、
    // エージェントに渡す失敗チェック名は 1 ページ目の分だけになる。
    // 【補足】そのため namesIncomplete: true を立て、エージェントに「一覧は不完全」と正直に伝える。
    const withNext = await clientFor((_method, url) => {
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          headers: {
            link: '<https://api.github.com/repositories/1/check-runs?page=2>; rel="next"',
          },
          body: {
            total_count: 150,
            check_runs: [
              { name: 'build', status: 'completed', conclusion: 'failure' },
            ],
          },
        };
      }
      return { status: 200, body: { state: 'success', total_count: 0 } };
    });
    expect(
      await withNext.client.getCiStatus('Owner', 'Repo', 'sha-a'),
    ).toMatchObject({ aggregate: 'failing', namesIncomplete: true });
    // No next page: the single page is the whole list, so no marker.
    // （次ページが無ければその 1 ページが全件なので、不完全マーカーは立たない。）
    const noNext = await clientFor((_method, url) => {
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          body: {
            total_count: 1,
            check_runs: [
              { name: 'build', status: 'completed', conclusion: 'failure' },
            ],
          },
        };
      }
      return { status: 200, body: { state: 'success', total_count: 0 } };
    });
    expect(
      await noNext.client.getCiStatus('Owner', 'Repo', 'sha-a'),
    ).toMatchObject({ aggregate: 'failing', namesIncomplete: false });
  });

  // 【補足】cancelled / stale / startup_failure を pending ではなく failing と数えることを確認する。
  // デーモン側（core の aggregateChecks）と同じ CI 定義に揃え、どちらで監視しても同じ判定にするため。
  it('counts cancelled and stale runs as failing (the daemon CI definition)', async () => {
    for (const conclusion of ['cancelled', 'stale', 'startup_failure']) {
      const { client } = await clientFor((_method, url) => {
        if (url.includes('/check-runs')) {
          return {
            status: 200,
            body: {
              total_count: 1,
              check_runs: [{ name: 'run', status: 'completed', conclusion }],
            },
          };
        }
        return { status: 200, body: { state: 'success', total_count: 0 } };
      });
      expect(
        (await client.getCiStatus('Owner', 'Repo', 'sha-a')).aggregate,
      ).toBe('failing');
    }
  });

  // 【補足】check runs と combined status の組み合わせごとの集計結果（pending/passing/none/failing）を
  // テーブル駆動で網羅する。例: check run が全部成功でも combined status が failure なら failing、
  // どちらも 1 件も無ければ 'none'（CI 未設定）。
  it('aggregates pending, passing and none across checks and combined status', async () => {
    const cases: Array<{
      label: string;
      runs: Array<{ status: string; conclusion?: string | null }>;
      combined: { state: string; total_count: number };
      aggregate: string;
    }> = [
      {
        label: 'in-flight run',
        runs: [{ status: 'in_progress' }],
        combined: { state: 'success', total_count: 0 },
        aggregate: 'pending',
      },
      {
        label: 'completed without conclusion',
        runs: [{ status: 'completed', conclusion: null }],
        combined: { state: 'success', total_count: 0 },
        aggregate: 'pending',
      },
      {
        label: 'green checks',
        runs: [{ status: 'completed', conclusion: 'success' }],
        combined: { state: 'success', total_count: 0 },
        aggregate: 'passing',
      },
      {
        label: 'neutral and skipped count as passing',
        runs: [
          { status: 'completed', conclusion: 'neutral' },
          { status: 'completed', conclusion: 'skipped' },
        ],
        combined: { state: 'success', total_count: 0 },
        aggregate: 'passing',
      },
      {
        label: 'no CI at all',
        runs: [],
        combined: { state: 'pending', total_count: 0 },
        aggregate: 'none',
      },
      {
        label: 'combined failure decides over green checks',
        runs: [{ status: 'completed', conclusion: 'success' }],
        combined: { state: 'failure', total_count: 2 },
        aggregate: 'failing',
      },
      {
        label: 'combined error decides over green checks',
        runs: [{ status: 'completed', conclusion: 'success' }],
        combined: { state: 'error', total_count: 1 },
        aggregate: 'failing',
      },
      {
        label: 'combined pending keeps the head pending',
        runs: [{ status: 'completed', conclusion: 'success' }],
        combined: { state: 'pending', total_count: 1 },
        aggregate: 'pending',
      },
      {
        label: 'combined success passes a check-less head',
        runs: [],
        combined: { state: 'success', total_count: 1 },
        aggregate: 'passing',
      },
    ];
    for (const { label, runs, combined, aggregate } of cases) {
      const { client } = await clientFor((_method, url) => {
        if (url.includes('/check-runs')) {
          return {
            status: 200,
            body: { total_count: runs.length, check_runs: runs },
          };
        }
        return { status: 200, body: combined };
      });
      expect(
        (await client.getCiStatus('Owner', 'Repo', 'sha-a')).aggregate,
        label,
      ).toBe(aggregate);
    }
  });

  // 【補足】1 ページ目で失敗が見つかったら 2 ページ目を取得しないこと（page=2 のリクエストが 0 件）を確認。
  it('stops paging checks once a failure decides the aggregate', async () => {
    const { client, github } = await clientFor((_method, url) => {
      const page = new URL(url, 'http://x').searchParams.get('page') ?? '1';
      if (url.includes('/check-runs') && page === '1') {
        return {
          status: 200,
          headers: {
            link: `<${github.baseUrl}/repos/Owner/Repo/commits/sha-a/check-runs?page=2>; rel="next"`,
          },
          body: {
            total_count: 200,
            check_runs: [
              { name: 'build', status: 'completed', conclusion: 'failure' },
            ],
          },
        };
      }
      return {
        status: 200,
        body: { total_count: 0, check_runs: [] },
      };
    });
    expect((await client.getCiStatus('Owner', 'Repo', 'sha-a')).aggregate).toBe(
      'failing',
    );
    expect(
      github.requests.filter((r) => r.url.includes('page=2')),
    ).toHaveLength(0);
  });

  // 【補足】エージェントへ渡す失敗チェック名は最大 5 件・各 200 文字に切り詰める。
  // プロンプトに巨大な文字列が入ってコンテキストを圧迫するのを防ぐため。
  it('caps the reported failed-check names and their length', async () => {
    const { client } = await clientFor((_method, url) => {
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          body: {
            total_count: 7,
            check_runs: Array.from({ length: 7 }, (_, i) => ({
              name: i === 0 ? 'x'.repeat(300) : `check-${i}`,
              status: 'completed',
              conclusion: 'failure',
            })),
          },
        };
      }
      return { status: 200, body: { state: 'success', total_count: 0 } };
    });
    const { failedChecks, namesIncomplete } = await client.getCiStatus(
      'Owner',
      'Repo',
      'sha-a',
    );
    expect(failedChecks).toHaveLength(5);
    expect(failedChecks[0]).toHaveLength(200);
    // Two of the seven names never reached the agent: the cap raises the same
    // honesty marker the early pagination stop does.
    // （7 件中 2 件の名前はエージェントに届かない。上限による切り捨ても、ページング打ち切りと同じ
    // 「不完全」マーカーを立てる。）
    expect(namesIncomplete).toBe(true);
  });

  it('dedupes repeated runs of one check before spending the name budget', async () => {
    // Five failing runs of one workflow (push, pull_request, merge_group and
    // two re-runs) must not crowd out the other broken workflows: the budget
    // counts distinct names, not runs.
    //
    // 日本語
    // 1 つのワークフローの失敗実行が 5 回（push・pull_request・merge_group と再実行 2 回）あっても、
    // 他の壊れたワークフローを押し出してはならない: 件数枠は実行回数ではなく異なる名前の数で数える。
    const { client } = await clientFor((_method, url) => {
      if (url.includes('/check-runs')) {
        return {
          status: 200,
          body: {
            total_count: 7,
            check_runs: [
              ...Array.from({ length: 5 }, () => ({
                name: 'CI',
                status: 'completed',
                conclusion: 'failure',
              })),
              { name: 'build', status: 'completed', conclusion: 'failure' },
              { name: 'lint', status: 'completed', conclusion: 'failure' },
            ],
          },
        };
      }
      return { status: 200, body: { state: 'success', total_count: 0 } };
    });
    expect(await client.getCiStatus('Owner', 'Repo', 'sha-a')).toEqual({
      aggregate: 'failing',
      failedChecks: ['CI', 'build', 'lint'],
      // Four failing runs are not named, so the list still reports itself as
      // partial rather than exhaustive.
      // （名前の付いていない失敗実行が 4 件あるので、一覧は網羅ではなく部分的だと報告し続ける。）
      namesIncomplete: true,
    });
  });

  // 【補足】PR 取得（コメント投稿以外の読み取り）でレート制限を受けた場合も、ポーリング下限が
  // 更新されることを確認する。どの API 呼び出しでも同じフックでクールダウンを反映するため。
  it('rides the poll-floor hook on a rate-limited PR read', async () => {
    const { client } = await clientFor(() => ({
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'retry-after': '30' },
      body: { message: 'rate limited' },
    }));
    const failure = await client
      .getPullRequest('Owner', 'Repo', 9)
      .catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { status?: number }).status).toBe(403);
    expect(client.pollIntervalFloorMs()).toBeGreaterThanOrEqual(29_000);
  });
});
