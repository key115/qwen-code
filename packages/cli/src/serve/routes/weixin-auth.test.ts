/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: weixin-auth.ts の registerWeixinAuthRoutes() が登録する WeChat（微信）ボットの
// QR コードログイン API のテスト。対象ルート:
// - GET /auth/weixin … 保存済みアカウントの有無（トークンは決して返さない）
// - POST /auth/weixin/flows … ログインフロー開始（上流 iLink Bot API で QR を発行し、裏で状態をポーリング）
// - GET/DELETE /auth/weixin/flows/:id … フローの状態参照・キャンセル
// - POST /auth/weixin/revoke … 全フローのキャンセルと保存済みアカウントの削除
// 上流 API はループバック上の偽 HTTP サーバー（FakeIlink）で置き換え、資格情報は一時ディレクトリ
// （環境変数 WEIXIN_STATE_DIR）に保存させる。本番の登録元は packages/cli/src/serve/server.ts。
// 検証の柱は「ボットトークンを応答に漏らさない」「同時フロー数の上限」「放置フローの回収」「停止時の中断」。
import { createServer, request as httpRequest, type Server } from 'node:http';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QR_MINT_TIMEOUT_MS } from '@qwen-code/channel-weixin/login';
import {
  registerWeixinAuthRoutes,
  TERMINAL_RETENTION_MS,
  UNWATCHED_FLOW_MS,
} from './weixin-auth.js';

// 【補足】上流が返すボットトークン。どの応答本文にもこの文字列が含まれないことを各所で検証する（漏洩検知用の目印）。
const BOT_TOKEN = 'ilink-bot-token-must-never-leak';

/**
 * Loopback stand-in for the iLink Bot API. Scripted responses repeat their last
 * entry once exhausted, so a test only lists the transitions it cares about.
 *
 * 日本語
 * iLink Bot API のループバック上の代役。台本として用意した応答は使い切ると最後の要素を繰り返すので、
 * テストは関心のある状態遷移だけを列挙すればよい。
 * 【補足】qrCalls/statusCalls は上流への呼び出し回数、statusQrcodes は状態問い合わせで使われた QR id の履歴。
 */
class FakeIlink {
  qrResponses: Array<Record<string, unknown>> = [
    { qrcode: 'qr-1', qrcode_img_content: 'https://scan.example/qr-1' },
  ];
  statusResponses: Array<Record<string, unknown>> = [{ status: 'waiting' }];
  qrCalls = 0;
  statusCalls = 0;
  statusQrcodes: string[] = [];
  statusHttpCode = 200;
  /** Holds the mint open, so a client can vanish while it is in flight. （QR 発行（mint）の応答を保留し、処理中にクライアントが消える状況を作れるようにする） */
  mintDelayMs = 0;
  /** Mint requests whose caller went away before the response was written. （応答が書き込まれる前に呼び出し元がいなくなった QR 発行リクエストの数） */
  mintAborts = 0;
  /** Every gate option the route asked for, in registration order. （ルートが要求したゲート（mutate）のオプションすべて。登録順） */
  mutateCalls: Array<{ strict?: boolean } | undefined> = [];
  private server: Server | undefined;
  private disposes: Array<() => void> = [];
  baseUrl = '';

  // 【補足】ポート 0（OS が空きポートを選ぶ）で偽サーバーを起動し、baseUrl を記録する。
  // /ilink/bot/get_bot_qrcode が QR 発行、/ilink/bot/get_qrcode_status が状態問い合わせ。
  async start(): Promise<void> {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/ilink/bot/get_bot_qrcode') {
        const body =
          this.qrResponses[Math.min(this.qrCalls, this.qrResponses.length - 1)];
        this.qrCalls += 1;
        if (this.mintDelayMs > 0) {
          const timer = setTimeout(
            () => res.end(JSON.stringify(body)),
            this.mintDelayMs,
          );
          // An aborted fetch closes the socket before anything is written.
          // 中断（abort）された fetch は、何も書き込まれないうちにソケットを閉じる。
          req.on('close', () => {
            if (res.writableEnded) return;
            this.mintAborts += 1;
            clearTimeout(timer);
          });
          return;
        }
        res.end(JSON.stringify(body));
        return;
      }
      if (url.pathname === '/ilink/bot/get_qrcode_status') {
        this.statusQrcodes.push(url.searchParams.get('qrcode') ?? '');
        const body =
          this.statusResponses[
            Math.min(this.statusCalls, this.statusResponses.length - 1)
          ];
        this.statusCalls += 1;
        res.statusCode = this.statusHttpCode;
        res.end(JSON.stringify(body));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    this.server = server;
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    this.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  // 【補足】サーバーを閉じる。closeAllConnections() で keep-alive 接続も強制的に切り、close の完了を待てるようにする
  // （`?.` は Node のバージョンによってメソッドが無い場合に備えたオプショナル呼び出し）。
  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  // 【補足】registerWeixinAuthRoutes() が返す後始末関数（dispose = デーモン停止時の処理）を記録し、runDispose() でまとめて呼ぶ。
  setDispose(dispose: () => void): void {
    this.disposes.push(dispose);
  }

  runDispose(): void {
    for (const dispose of this.disposes) dispose();
    this.disposes = [];
  }
}

/**
 * A client constant read from its source rather than mirrored as a literal: a
 * copy here would stay green when either side moved. Same cross-package
 * contract pattern as `workspace-settings-i18n.test.ts`.
 *
 * 日本語
 * クライアント側の定数を、リテラルとして写し取るのではなくソースから読み取る。ここにコピーを置くと、
 * どちらか一方が変わってもテストは通り続けてしまうため。`workspace-settings-i18n.test.ts` と同じ、
 * パッケージをまたぐ契約を検証するパターン。
 * 【補足】packages/web-shell/client/components/channels/ 配下のファイルを正規表現で読み、`_` 区切りを除いて数値化する。
 */
function readClientConstant(file: string, name: string): number {
  const source = readFileSync(
    fileURLToPath(
      new URL(
        `../../../../web-shell/client/components/channels/${file}`,
        import.meta.url,
      ),
    ),
    'utf8',
  );
  const match = new RegExp(`const ${name} = ([\\d_]+);`).exec(source);
  if (!match?.[1]) throw new Error(`Cannot locate ${name} in ${file}`);
  return Number(match[1].replaceAll('_', ''));
}

// 【補足】テスト用アプリにルートを登録する。mutate は変更系ルート用のゲート（認可ミドルウェア）の偽物で、
// Bearer secret 以外は 401 を返す。options で放置フロー回収時間や終端状態の保持時間を短縮できる。
function mount(
  fake: FakeIlink,
  options: { unwatchedFlowMs?: number; terminalRetentionMs?: number } = {},
) {
  // The options are recorded, not ignored: `strict` is the only thing keeping
  // these routes closed on a daemon without a bearer token, and the real gate
  // returns one shared passthrough once a token is configured, so the option
  // is observable only here.
  // 日本語
  // オプションは無視せず記録する: bearer トークンの無いデーモンでこれらのルートを閉じておく唯一の仕組みが `strict` であり、
  // 本物のゲートはトークン設定後は共通の素通しハンドラーを 1 つ返すだけなので、オプションを観測できるのはここしかない。
  const mutate = vi.fn((opts?: { strict?: boolean }): RequestHandler => {
    fake.mutateCalls.push(opts);
    return (req, res, next) => {
      if (req.header('authorization') !== 'Bearer secret') {
        res.status(401).json({ code: 'token_required' });
        return;
      }
      next();
    };
  });
  const app = express();
  app.use(express.json());
  const dispose = registerWeixinAuthRoutes(app, mutate, {
    apiBaseUrl: fake.baseUrl,
    ...options,
  });
  fake.setDispose(dispose);
  return app;
}

// 【補足】リクエストに正しい Bearer トークンを付けるヘルパー。
const auth = (test: request.Test) => test.set('Authorization', 'Bearer secret');

/**
 * The flow view is `waiting` from the moment it is created, so waiting on that
 * status says nothing about the upstream loop having started — the first poll
 * lands a second later. Waiting on the upstream call itself is both the
 * liveness control the stop assertions need and a deterministic one: asserting
 * "at least one poll happened" right after a view read is a race that only
 * passes when the suite happens to be slow.
 *
 * 日本語
 * フローのビューは作成された瞬間から `waiting` なので、その状態を待っても上流のポーリングループが始まったかどうかは
 * 分からない（最初のポーリングは 1 秒後に来る）。上流への呼び出しそのものを待つことが、停止確認のアサーションに必要な
 * 生存確認（liveness control）であり、かつ決定的な方法でもある。ビューを読んだ直後に「少なくとも 1 回ポーリングした」と
 * 断言するのは、テストスイートがたまたま遅いときだけ通る競合状態になる。
 */
async function waitForUpstreamPoll(
  fake: FakeIlink,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (fake.statusCalls === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(fake.statusCalls).toBeGreaterThan(0);
}

/**
 * A live flow polls once a second, so two consecutive windows tell a stopped
 * flow from a running one. The first window also lets a request that was
 * already airborne when the flow was dropped land: comparing a single
 * post-drop snapshot against a pre-drop one races that call and flakes under
 * load, which is a defect in the test rather than in the route.
 *
 * 日本語
 * 稼働中のフローは 1 秒ごとにポーリングするので、連続する 2 つの時間窓を比べれば停止したフローと動いているフローを
 * 区別できる。最初の窓は、フローが破棄された時点で既に送信中だったリクエストが着地するための猶予でもある。
 * 破棄後のスナップショット 1 つを破棄前と比べると、その呼び出しと競合して高負荷時に不安定になる。それはルートではなく
 * テスト側の欠陥である。
 */
async function expectPollingStopped(fake: FakeIlink): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const settled = fake.statusCalls;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(fake.statusCalls).toBe(settled);
}

// 【補足】フローの状態が指定値になるまで 50ms 間隔で GET を繰り返す（既定 8 秒でタイムアウトし、最後のビューを含むエラーを投げる）。
async function waitForStatus(
  app: express.Express,
  id: string,
  status: string,
  timeoutMs = 8000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const response = await auth(request(app).get(`/auth/weixin/flows/${id}`));
    last = response.body as Record<string, unknown>;
    if (last['status'] === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `flow ${id} never reached ${status}; last view ${JSON.stringify(last)}`,
  );
}

describe('weixin auth routes', () => {
  let stateDir: string;
  let fake: FakeIlink;
  let app: express.Express;
  let bodies: string[];

  // 【補足】各テストごとに一時ディレクトリを資格情報の保存先にし、偽上流を起動してアプリを組む。
  // afterEach で dispose（フロー停止）→ 偽上流停止 → 環境変数と一時ディレクトリの後始末を行う。
  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'weixin-auth-test-'));
    process.env['WEIXIN_STATE_DIR'] = stateDir;
    bodies = [];
    fake = new FakeIlink();
    await fake.start();
    app = mount(fake);
  });

  afterEach(async () => {
    fake.runDispose();
    await fake.stop();
    delete process.env['WEIXIN_STATE_DIR'];
    rmSync(stateDir, { recursive: true, force: true });
  });

  /** Every response body seen so far, for the token-leak assertions. （これまでに見たすべての応答本文。トークン漏洩のアサーション用） */
  function record(response: request.Response): request.Response {
    recordView(response.body);
    return response;
  }

  function recordView(view: unknown): void {
    // A 204 carries no body; stringify(undefined) is undefined, not a string,
    // and would make the toContain assertion throw instead of passing.
    // 204 には本文が無い。stringify(undefined) は文字列ではなく undefined なので、そのままだと
    // toContain のアサーションが通る代わりに例外を投げてしまう（だから 'null' に置き換える）。
    bodies.push(JSON.stringify(view) ?? 'null');
  }

  // 【補足】アカウント未保存なら configured: false を返し、上流 API を一切呼ばないこと、キャッシュ禁止ヘッダーが付くことを検証。
  it('reports a logged-out account without calling upstream', async () => {
    const response = record(await auth(request(app).get('/auth/weixin')));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ enabled: true, configured: false });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(fake.qrCalls).toBe(0);
    expect(fake.statusCalls).toBe(0);
  });

  // 【補足】保存済みアカウントがあれば userId と保存日時を返すが、トークンは応答に含めないことを検証。
  // saveAccount は動的 import（await import(...)）で読み込み、環境変数で切り替えた保存先に書かせる。
  it('reports a stored account without echoing the token', async () => {
    const { saveAccount } = await import('@qwen-code/channel-weixin/accounts');
    saveAccount({
      token: BOT_TOKEN,
      baseUrl: 'https://ilinkai.weixin.qq.com',
      userId: 'user-1',
      savedAt: '2026-11-09T00:00:00.000Z',
    });

    const response = record(await auth(request(app).get('/auth/weixin')));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      enabled: true,
      configured: true,
      userId: 'user-1',
      savedAt: '2026-11-09T00:00:00.000Z',
    });
    expect(JSON.stringify(response.body)).not.toContain(BOT_TOKEN);
  });

  // 【補足】正常系: フロー開始で 201 と QR（URL とターミナル描画用テキスト）が返り、上流が confirmed になると状態が ready になり、
  // 資格情報が account.json にパーミッション 0600（所有者のみ読み書き）で保存され、どの応答にもトークンが出ないことを検証。
  it('starts a flow with a scannable QR and reaches ready', async () => {
    fake.statusResponses = [
      {
        status: 'confirmed',
        bot_token: BOT_TOKEN,
        baseurl: 'https://ilinkai.weixin.qq.com',
        ilink_user_id: 'user-1',
      },
    ];

    const started = record(
      await auth(request(app).post('/auth/weixin/flows')).send({}),
    );
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({
      status: 'waiting',
      qrcodeUrl: 'https://scan.example/qr-1',
    });
    expect(typeof started.body['id']).toBe('string');
    // Type first: `String(undefined)` is the nine-character 'undefined', so a
    // length check alone would bless the very regression this test names —
    // an encoder that stopped producing a block QR.
    // 日本語
    // 型を先に確認する: `String(undefined)` は 9 文字の 'undefined' なので、長さの確認だけだと、
    // このテストが名指ししている退行（ブロック状の QR を生成しなくなったエンコーダー）を見逃してしまう。
    expect(started.body['qrText']).toEqual(expect.any(String));
    expect((started.body['qrText'] as string).length).toBeGreaterThan(0);

    const ready = await waitForStatus(
      app,
      started.body['id'] as string,
      'ready',
    );
    recordView(ready);
    expect(ready['status']).toBe('ready');

    const accountPath = join(stateDir, 'account.json');
    expect(existsSync(accountPath)).toBe(true);
    const saved = JSON.parse(readFileSync(accountPath, 'utf-8')) as {
      token: string;
      userId: string;
    };
    expect(saved.token).toBe(BOT_TOKEN);
    expect(saved.userId).toBe('user-1');
    expect(statSync(accountPath).mode & 0o777).toBe(0o600);

    // The whole point of the view contract: the credential is persisted, never
    // returned. Check every body observed across the sequence, not just the last.
    // ビューの約束事の要点: 資格情報は保存されるが、決して返されない。最後の応答だけでなく、一連の流れで観測したすべての本文を確認する。
    for (const body of bodies) expect(body).not.toContain(BOT_TOKEN);
  });

  // 【補足】上流の 'scaned'（上流 API 側の綴り）を 'scanned' に変換し、scanned → ready の順に遷移することを検証。
  it('advances through scanned before ready', async () => {
    fake.statusResponses = [
      { status: 'scaned' },
      { status: 'confirmed', bot_token: BOT_TOKEN },
    ];

    const started = record(
      await auth(request(app).post('/auth/weixin/flows')).send({}),
    );
    const id = started.body['id'] as string;

    const scanned = await waitForStatus(app, id, 'scanned');
    expect(scanned['status']).toBe('scanned');
    const ready = await waitForStatus(app, id, 'ready');
    expect(ready['status']).toBe('ready');
  });

  // 【補足】未知のフロー id には JSON 形式の 404 flow_not_found を返すことを検証。
  it('returns a JSON flow_not_found for an unknown id', async () => {
    const response = record(
      await auth(request(app).get('/auth/weixin/flows/nope')),
    );

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ code: 'flow_not_found' });
  });

  // 【補足】フローのビューにもキャッシュ禁止ヘッダーが付くことを検証。
  it('serves the flow view with no-store', async () => {
    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const view = await auth(
      request(app).get(`/auth/weixin/flows/${started.body['id'] as string}`),
    );

    expect(view.status).toBe(200);
    expect(view.headers['cache-control']).toBe('no-store');
  });

  // 【補足】上流でログインに成功しても資格情報を保存できなければ、ready ではなく error（credentials_error）にすることを検証。
  it('reports credentials_error when the account cannot be written', async () => {
    // A regular file where the state directory should be makes the credential
    // write throw. The login succeeded upstream, so reporting `ready` here
    // would claim an account that was never stored.
    // 日本語
    // 状態ディレクトリがあるべき場所に通常ファイルを置くと、資格情報の書き込みが例外を投げる。上流ではログインが成功しているので、
    // ここで `ready` を報告すると、保存されていないアカウントを「ある」と主張することになる。
    rmSync(stateDir, { recursive: true, force: true });
    writeFileSync(stateDir, 'not a directory');
    fake.statusResponses = [{ status: 'confirmed', bot_token: BOT_TOKEN }];

    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const view = await waitForStatus(
      app,
      started.body['id'] as string,
      'error',
    );

    expect(view).toMatchObject({
      status: 'error',
      errorCode: 'credentials_error',
    });
    expect(JSON.stringify(view)).not.toContain(BOT_TOKEN);
  });

  // 【補足】保存済みアカウントを読めない場合は、500 ではなく安定したコード（502 credentials_error）で答えることを検証。
  it('answers a stable code, not a 500, when the account cannot be read', async () => {
    // `loadAccount` reaches `getStateDir`, whose mkdir sits outside its own
    // try. The directory must be *missing* under a regular file for that mkdir
    // to run and throw ENOTDIR — pointing the state dir at the file itself
    // makes existsSync true and no mkdir happens. A bare 500 would reach the
    // panel as an English stack trace, and 404 would be read as "this daemon
    // has no WeChat support".
    //
    // 日本語
    // `loadAccount` は `getStateDir` を呼び、その mkdir は自身の try の外にある。その mkdir が実行されて ENOTDIR を投げるには、
    // ディレクトリが通常ファイルの下で「存在しない」必要がある。状態ディレクトリをファイルそのものに向けると existsSync が true になり
    // mkdir は行われない。素の 500 はパネルに英語のスタックトレースとして届き、404 は「このデーモンは WeChat 非対応」と解釈されてしまう。
    rmSync(stateDir, { recursive: true, force: true });
    writeFileSync(stateDir, 'not a directory');
    process.env['WEIXIN_STATE_DIR'] = join(stateDir, 'state');

    const response = await auth(request(app).get('/auth/weixin'));

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ code: 'credentials_error' });
  });

  // 【補足】資格情報ファイルが壊れている（JSON でない）場合はエラーではなく「未設定」として扱うことを検証。
  it('reads a corrupt credential file as not configured', async () => {
    // `loadAccount` swallows read and parse errors and returns null, so the 502
    // above covers only a state directory that cannot be created. Pinned so the
    // protocol doc's narrower claim stays true: re-login is the recovery for a
    // credential the daemon cannot parse.
    // 日本語
    // `loadAccount` は読み込みと解析のエラーを握りつぶして null を返すので、上の 502 が対象とするのは作成できない状態ディレクトリだけ。
    // プロトコル文書のより限定的な主張（デーモンが解析できない資格情報からの復旧手段は再ログイン）が正しいままであるよう固定しておく。
    writeFileSync(join(stateDir, 'account.json'), 'not json');

    const response = await auth(request(app).get('/auth/weixin'));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ configured: false });
  });

  // 【補足】revoke で資格情報の削除に失敗しても（502 credentials_error）、進行中のフローはすべてキャンセルされ、
  // 上流へのポーリングも止まることを検証。
  it('cancels every flow even when the credential cannot be removed', async () => {
    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const id = started.body['id'] as string;
    await waitForStatus(app, id, 'waiting');
    await waitForUpstreamPoll(fake);
    // Same fixture the write-side case uses: a regular file where the state
    // directory should be makes `clearAccount` throw.
    // 書き込み側のケースと同じフィクスチャ: 状態ディレクトリがあるべき場所に通常ファイルがあると `clearAccount` が例外を投げる。
    rmSync(stateDir, { recursive: true, force: true });
    writeFileSync(stateDir, 'not a directory');

    const revoked = await auth(request(app).post('/auth/weixin/revoke'));

    expect(revoked.status).toBe(502);
    expect(revoked.body).toEqual({ code: 'credentials_error' });
    // The handler cancels before it clears, so the flow is gone either way.
    // ハンドラーは削除より先にキャンセルするので、どちらにせよフローは消えている。
    const gone = await auth(request(app).get(`/auth/weixin/flows/${id}`));
    expect(gone.status).toBe(404);
    await expectPollingStopped(fake);
  });

  // 【補足】QR が期限切れ（expired）になり差し替えの QR を発行中の間、ビューは古い（使えない）QR を表示し続けないことを検証。
  // 差し替えの発行を 400ms 遅らせ、さらに 2 枚目には URL が無いので、ビューから qrcodeUrl/qrText が消えた状態を観測する。
  it('stops advertising a dead QR while the replacement is minted', async () => {
    // `expired` fires before the refresh mint, and a refresh with no URL
    // publishes no replacement at all — the view must not keep presenting the
    // dead code as scannable for the rest of the deadline.
    // 日本語
    // `expired` は差し替え発行の前に発火し、URL の無い差し替えは何も公開しない。ビューは期限まで
    // 使えないコードをスキャン可能なものとして表示し続けてはならない。
    fake.statusResponses = [{ status: 'expired' }];
    fake.mintDelayMs = 400;
    fake.qrResponses = [
      { qrcode: 'qr-1', qrcode_img_content: 'https://scan.example/qr-1' },
      { qrcode: 'qr-2' },
    ];

    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const id = started.body['id'] as string;
    expect(started.body['qrcodeUrl']).toBe('https://scan.example/qr-1');

    // The terminal `expired` view is URL-less too, so breaking on "no URL"
    // alone would also accept a route that never clears the dead QR and simply
    // runs the retry budget out. Only a *live* QR-less view is the state under
    // test, and a terminal status ends the wait as a failure rather than a
    // timeout.
    //
    // 日本語
    // 終端の `expired` ビューにも URL が無いので、「URL が無い」だけでループを抜けると、使えない QR を消さずに
    // 再試行の予算を使い切るだけのルートでも通ってしまう。検証したいのは「稼働中（waiting）で QR が無い」ビューだけであり、
    // 終端状態になったらタイムアウトではなく失敗としてループを終える。
    const deadline = Date.now() + 8000;
    let view: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      const response = await auth(request(app).get(`/auth/weixin/flows/${id}`));
      view = response.body as Record<string, unknown>;
      if (view['status'] !== 'waiting') break;
      if (fake.statusCalls > 0 && view['qrcodeUrl'] === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(fake.statusCalls).toBeGreaterThan(0);
    expect(view['status']).toBe('waiting');
    expect(view['qrcodeUrl']).toBeUndefined();
    expect(view['qrText']).toBeUndefined();
  });

  // 【補足】開始・キャンセル・revoke の 3 ルートはすべて変更系ゲート（mutate）を strict モードで通すことを検証。
  // 認証なしでは 401 となり、上流の QR 発行も行われない。
  it('requires the mutation gate on start, cancel and revoke', async () => {
    const start = await request(app).post('/auth/weixin/flows').send({});
    const cancel = await request(app).delete('/auth/weixin/flows/nope');
    const revoke = await request(app).post('/auth/weixin/revoke');

    expect([start.status, cancel.status, revoke.status]).toEqual([
      401, 401, 401,
    ]);
    expect(fake.qrCalls).toBe(0);
    // The 401s above are produced by the stub whatever option it is given, so
    // they cannot detect a route downgraded to bare `mutate()`. On a daemon
    // with no bearer token, `strict` is the only thing that keeps start,
    // cancel and revoke closed — and revoke unlinks the process-global
    // credential every workspace shares.
    // 日本語
    // 上の 401 は、どのオプションが渡されてもスタブが返すので、素の `mutate()` に格下げされたルートを検出できない。
    // bearer トークンの無いデーモンでは、開始・キャンセル・revoke を閉じておく唯一の仕組みが `strict` であり、
    // しかも revoke はすべてのワークスペースが共有するプロセス全体の資格情報を削除する。
    expect(fake.mutateCalls).toEqual([
      { strict: true },
      { strict: true },
      { strict: true },
    ]);
  });

  // 【補足】フローをキャンセル（DELETE → 204）すると、上流へのポーリングが止まり、フローが 404 になることを検証。
  it('stops polling upstream once a flow is cancelled', async () => {
    const started = record(
      await auth(request(app).post('/auth/weixin/flows')).send({}),
    );
    const id = started.body['id'] as string;
    // Liveness control: without at least one upstream poll before the drop,
    // "polling stopped" would also be true of a flow that never polled at all.
    // 生存確認: 破棄前に少なくとも 1 回の上流ポーリングが無いと、「ポーリングが止まった」はそもそも
    // 1 度もポーリングしなかったフローにも当てはまってしまう。
    await waitForStatus(app, id, 'waiting');
    await waitForUpstreamPoll(fake);

    const cancelled = await auth(
      request(app).delete(`/auth/weixin/flows/${id}`),
    );
    expect(cancelled.status).toBe(204);

    await expectPollingStopped(fake);
    const gone = await auth(request(app).get(`/auth/weixin/flows/${id}`));
    expect(gone.status).toBe(404);
  });

  // 【補足】revoke は進行中のフローをキャンセルし、保存済みアカウントのファイルを削除することを検証（以後 configured: false）。
  it('revoke cancels in-flight flows and removes the account', async () => {
    const { saveAccount } = await import('@qwen-code/channel-weixin/accounts');
    saveAccount({
      token: BOT_TOKEN,
      baseUrl: 'https://ilinkai.weixin.qq.com',
      savedAt: '2026-11-09T00:00:00.000Z',
    });
    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const id = started.body['id'] as string;
    await waitForStatus(app, id, 'waiting');
    await waitForUpstreamPoll(fake);

    const revoked = await auth(request(app).post('/auth/weixin/revoke'));
    expect(revoked.status).toBe(204);
    expect(existsSync(join(stateDir, 'account.json'))).toBe(false);

    await expectPollingStopped(fake);
    const status = await auth(request(app).get('/auth/weixin'));
    expect(status.body).toMatchObject({ configured: false });
  });

  // 【補足】同時に進行できるフローは最大 4 つで、5 つ目は 429 too_many_flows になり、上流の QR 発行も行わないことを検証。
  it('caps concurrent flows', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await auth(request(app).post('/auth/weixin/flows')).send(
        {},
      );
      expect(response.status).toBe(201);
      ids.push(response.body['id'] as string);
    }

    const fifth = await auth(request(app).post('/auth/weixin/flows')).send({});
    expect(fifth.status).toBe(429);
    expect(fifth.body).toEqual({ code: 'too_many_flows' });
    // A refused start must not spend an upstream QR request.
    // 拒否された開始が上流の QR リクエストを消費してはならない。
    expect(fake.qrCalls).toBe(4);
  });

  // 【補足】終了済み（ready 等の終端状態）のフローは上限の数に含めないことを検証。
  it('does not count finished flows against the cap', async () => {
    // A terminal view is retained so a polling client can read it. Four
    // finished logins must not refuse a fifth start with nothing running.
    // 終端のビューはポーリング中のクライアントが読めるよう保持されるが、完了済みのログイン 4 件のせいで、
    // 何も実行中でないのに 5 件目の開始が拒否されてはならない。
    fake.statusResponses = [{ status: 'confirmed', bot_token: BOT_TOKEN }];
    for (let i = 0; i < 4; i += 1) {
      const started = await auth(request(app).post('/auth/weixin/flows')).send(
        {},
      );
      expect(started.status).toBe(201);
      await waitForStatus(app, started.body['id'] as string, 'ready');
    }

    const fifth = await auth(request(app).post('/auth/weixin/flows')).send({});

    expect(fifth.status).toBe(201);
  });

  // 【補足】クライアントがポーリングをやめた稼働中のフローは、放置時間（ここでは 300ms に短縮）を過ぎると回収（reap）され、
  // 404 になり上流へのポーリングも止まり、枠が空いて新しいフローを開始できることを検証。
  it('reaps a live flow whose client stopped polling', async () => {
    // A page reload after the 201 loses the id: no DELETE can reach the flow
    // and `res.on('close')` cannot fire once the response is out. Without a
    // watchdog it holds a live slot and polls upstream for its whole deadline.
    // 日本語
    // 201 の後にページを再読み込みすると id が失われる: DELETE はフローに届かず、応答が送信済みなので `res.on('close')` も発火しない。
    // ウォッチドッグが無ければ、そのフローは稼働枠を占有したまま、期限いっぱい上流へポーリングし続ける。
    const watched = mount(fake, { unwatchedFlowMs: 300 });
    const started = await auth(
      request(watched).post('/auth/weixin/flows'),
    ).send({});
    const id = started.body['id'] as string;
    await waitForUpstreamPoll(fake);

    await new Promise((resolve) => setTimeout(resolve, 600));

    const gone = await auth(request(watched).get(`/auth/weixin/flows/${id}`));
    expect(gone.status).toBe(404);
    await expectPollingStopped(fake);
    // The slot is free again, which is the operator-visible half.
    // 枠が再び空いていること。これが運用者から見える側の効果。
    const next = await auth(request(watched).post('/auth/weixin/flows')).send(
      {},
    );
    expect(next.status).toBe(201);
  });

  // 【補足】放置時間（300ms）より短い間隔（100ms）でポーリングし続けているフローは回収されないことを検証。
  it('does not reap a flow a client is still polling', async () => {
    // The bound must exceed the worst gap between served polls, or the sweep
    // cancels a live login mid-scan. Poll faster than the bound here and the
    // flow must survive several of its windows; the sizing arithmetic itself
    // is pinned by the contract case below.
    // 日本語
    // 回収までの時間は、処理されたポーリング同士の最悪の間隔より長くなければならない。そうでないと掃除処理が
    // スキャン途中の稼働中ログインをキャンセルしてしまう。ここでは時間より速くポーリングし、フローがその時間窓を何回分も
    // 生き延びることを確認する。時間の大きさの計算自体は下の契約テストで固定している。
    const watched = mount(fake, { unwatchedFlowMs: 300 });
    const started = await auth(
      request(watched).post('/auth/weixin/flows'),
    ).send({});
    const id = started.body['id'] as string;

    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const view = await auth(request(watched).get(`/auth/weixin/flows/${id}`));
      expect(view.status).toBe(200);
    }
  });

  // 【補足】サーバー側の放置判定時間（UNWATCHED_FLOW_MS）が、Web Shell クライアントのポーリング間隔 + リクエストのタイムアウトより長く、
  // かつ 75 秒以上であることを、クライアントのソースから定数を読み取って検証（パッケージをまたぐ契約テスト）。
  it('keeps the abandonment bound above the client worst-case poll gap', () => {
    // The panel schedules its next poll only after the previous one settles,
    // so one request that stalls for its whole budget delays the next poll
    // this daemon serves by that much. A bound sized against the cadence alone
    // reaps a login the operator is still watching, and the panel reads the
    // resulting 404 as "logged out" with no error.
    //
    // 日本語
    // パネルは前回のポーリングが完了してから次のポーリングを予約するので、予算いっぱいまで停滞したリクエストが 1 つあると、
    // このデーモンが処理する次のポーリングがその分だけ遅れる。ポーリング間隔だけを基準に決めた時間では、運用者がまだ見ている
    // ログインを回収してしまい、パネルはその結果の 404 をエラー表示なしの「ログアウト」と解釈する。
    const interval = readClientConstant(
      'WeixinLoginPanel.tsx',
      'POLL_INTERVAL_MS',
    );
    const requestBudget = readClientConstant(
      'weixin-auth-api.ts',
      'WEIXIN_REQUEST_TIMEOUT_MS',
    );

    expect(interval + requestBudget).toBeLessThan(UNWATCHED_FLOW_MS);
    // The second half of the same rationale. Chromium throttles a page hidden
    // for five minutes to about one timer per minute, so a backgrounded login
    // goes ~60 s between polls plus the request budget. Pinning only the stall
    // gap above would let the bound drop to 60 s — under the window it was
    // sized for — with the suite still green.
    //
    // 日本語
    // 同じ理由の後半。Chromium は 5 分間非表示のページのタイマーを 1 分に約 1 回まで間引くので、バックグラウンドのログインは
    // ポーリング間隔が約 60 秒 + リクエスト予算になる。上の停滞間隔だけを固定していると、時間を 60 秒まで下げても
    // （本来想定した時間窓を下回るのに）テストは通ったままになってしまう。
    expect(UNWATCHED_FLOW_MS).toBeGreaterThanOrEqual(75_000);
  });

  // 【補足】クライアントのフロー開始タイムアウト（WEIXIN_START_TIMEOUT_MS）が、デーモン側の QR 発行タイムアウト（QR_MINT_TIMEOUT_MS）より
  // 長いことを検証する契約テスト。
  it('keeps the client start budget above the daemon mint bound', () => {
    // The start handler awaits the mint and then renders the QR before it
    // answers, so its wall clock exceeds the mint bound. A client budget equal
    // to that bound aborts a mint the daemon was about to complete, and the
    // pre-response disconnect then cancels the flow — the failure this budget
    // split exists to remove, relocated to the boundary.
    //
    // 日本語
    // 開始ハンドラーは QR 発行を待ち、さらに QR を描画してから応答するので、その所要時間は発行の上限を超える。
    // クライアントの予算がその上限と同じだと、デーモンがまさに完了させようとしていた発行を中断してしまい、応答前の切断が
    // フローをキャンセルする。この予算の分離で取り除こうとした失敗が、境界へ移動しただけになってしまう。
    const startBudget = readClientConstant(
      'weixin-auth-api.ts',
      'WEIXIN_START_TIMEOUT_MS',
    );

    expect(startBudget).toBeGreaterThan(QR_MINT_TIMEOUT_MS);
  });

  // 【補足】終端状態（ready）のビューは、放置判定時間（300ms）を過ぎても保持期間内なら読めることを検証。
  it('keeps a terminal view readable past the abandonment bound', async () => {
    // A client that stops polling just before the login completes must still
    // find the outcome: terminal views belong to the retention timer, not to
    // the watchdog. Without the clear in `finish()` this reads 404 long before
    // the documented 60 s retention is up.
    // 日本語
    // ログイン完了直前にポーリングをやめたクライアントでも結果を見つけられなければならない: 終端ビューの寿命を決めるのは
    // ウォッチドッグではなく保持タイマーである。`finish()` での解除が無いと、文書化された 60 秒の保持期間よりずっと前に 404 になる。
    fake.statusResponses = [{ status: 'confirmed', bot_token: BOT_TOKEN }];
    const watched = mount(fake, { unwatchedFlowMs: 300 });
    const started = await auth(
      request(watched).post('/auth/weixin/flows'),
    ).send({});
    const id = started.body['id'] as string;
    await waitForStatus(watched, id, 'ready');

    await new Promise((resolve) => setTimeout(resolve, 600));

    const view = await auth(request(watched).get(`/auth/weixin/flows/${id}`));
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ status: 'ready' });
  });

  // 【補足】終端状態のビューは保持期間（ここでは 1.5 秒に短縮）が過ぎると削除され、未知の id と同じ 404 flow_not_found になることを検証。
  // 本番の既定保持期間が 60 秒であることも固定する。
  it('drops a terminal view once the retention window elapses', async () => {
    // The retention timer in `finish()` is the only thing that reaps a
    // terminal view: the GET handler skips the watchdog for terminal statuses
    // and nothing else cancels it. Without this case, deleting that timer
    // leaves the suite green.
    //
    // The window this case drives is the seam, so it cannot notice the
    // production default being shortened — pin the documented value too.
    //
    // 日本語
    // `finish()` 内の保持タイマーが終端ビューを回収する唯一の仕組み: GET ハンドラーは終端状態ではウォッチドッグを飛ばし、
    // 他にキャンセルするものも無い。このケースが無ければ、そのタイマーを削除してもテストは通ったままになる。
    //
    // このケースで操作する時間窓は差し替え口（seam）なので、本番の既定値が短くされても気づけない。文書化された値も固定しておく。
    expect(TERMINAL_RETENTION_MS).toBe(60_000);
    fake.statusResponses = [{ status: 'confirmed', bot_token: BOT_TOKEN }];
    const watched = mount(fake, {
      unwatchedFlowMs: 10_000,
      terminalRetentionMs: 1_500,
    });
    const started = await auth(
      request(watched).post('/auth/weixin/flows'),
    ).send({});
    const id = started.body['id'] as string;
    await waitForStatus(watched, id, 'ready');

    // Readable inside the window…
    // 保持期間内なら読める…
    const during = await auth(request(watched).get(`/auth/weixin/flows/${id}`));
    expect(during.status).toBe(200);

    // Well past the window, so a loaded runner cannot land the read inside it.
    // 時間窓を十分に過ぎてから読む。負荷の高い実行環境でも読み込みが窓の中に入ってしまわないように。
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    // …and gone after it, with the same shape an unknown id gets.
    // …そして期間後には消えており、未知の id と同じ形の応答になる。
    const after = await auth(request(watched).get(`/auth/weixin/flows/${id}`));
    expect(after.status).toBe(404);
    expect(after.body).toEqual({ code: 'flow_not_found' });
  });

  // 【補足】QR 発行（mint）の最中にデーモンが停止（dispose）したら、上流への発行リクエストが AbortSignal で中断され、
  // 開始リクエストは 502 で終わることを検証。
  it('aborts the upstream mint when the daemon shuts down mid-mint', async () => {
    // The route must hand its controller signal to `startLogin`. Without it,
    // shutdown returns while the mint request stays open for its whole bound.
    // ルートはコントローラーのシグナルを `startLogin` に渡さなければならない。そうでないと、停止処理が戻った後も
    // 発行リクエストが上限時間いっぱい開いたままになる。
    fake.mintDelayMs = 600;
    // supertest is lazy: the request only leaves when something subscribes.
    // supertest は遅延実行: 何かが購読（then）して初めてリクエストが送信される。
    const pending = auth(request(app).post('/auth/weixin/flows'))
      .send({})
      .then((response) => response);
    const deadline = Date.now() + 8000;
    while (fake.qrCalls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fake.qrCalls).toBeGreaterThan(0);

    fake.runDispose();
    const started = await pending;
    expect(started.status).toBe(502);

    // The route answers as soon as the fetch rejects; the peer observes the
    // closed socket a tick later.
    // ルートは fetch が reject された時点で応答するが、相手（偽上流）がソケットのクローズを観測するのは少し後になる。
    const abortDeadline = Date.now() + 2000;
    while (fake.mintAborts === 0 && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fake.mintAborts).toBe(1);
  });

  // 【補足】6 件の開始を同時に送っても、上限 4 件が守られ（201 が 4 件、429 が 2 件）、上流の QR 発行も 4 回だけであることを検証。
  it('holds the cap under concurrent starts', async () => {
    // Sequential starts cannot expose the race: the cap must be checked and
    // the slot reserved without an intervening await, or every concurrent
    // request passes the check before any of them registers.
    // 逐次の開始では競合を露呈できない: 上限の確認と枠の予約を間に await を挟まずに行わないと、
    // どれかが登録される前に同時リクエストすべてが確認を通過してしまう。
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        auth(request(app).post('/auth/weixin/flows')).send({}),
      ),
    );

    const created = responses.filter((item) => item.status === 201);
    const refused = responses.filter((item) => item.status === 429);
    expect(created).toHaveLength(4);
    expect(refused).toHaveLength(2);
    for (const item of refused) {
      expect(item.body).toEqual({ code: 'too_many_flows' });
    }
    expect(fake.qrCalls).toBe(4);
  });

  // 【補足】QR 発行の応答前にクライアントが切断したフローは破棄され、枠が解放されることを検証。
  // supertest ではなく生の http.request で接続し、偽上流に発行リクエストが届いたのを確認してから destroy() で切断する。
  it('drops a flow whose client vanished before the mint answered', async () => {
    // A tab refresh during login aborts the POST, so the client never learns
    // the id and can never cancel. The daemon must not keep the flow: a leaked
    // slot would leave one fewer real login able to start. The drop is
    // triggered by the upstream call actually arriving rather than by a sleep,
    // which would race the mint on a loaded machine and fail for the wrong
    // reason.
    //
    // 日本語
    // ログイン中のタブ更新は POST を中断するので、クライアントは id を知ることがなく、キャンセルもできない。デーモンはそのフローを
    // 残してはならない: 枠が漏れると、開始できる本物のログインが 1 つ減ってしまう。破棄のきっかけは sleep ではなく
    // 上流呼び出しが実際に届いたことにする。sleep だと負荷の高いマシンで発行と競合し、見当違いの理由で失敗するため。
    const mintDelayMs = 1000;
    fake.mintDelayMs = mintDelayMs;
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const gone = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/auth/weixin/flows',
        method: 'POST',
        headers: {
          authorization: 'Bearer secret',
          'content-type': 'application/json',
        },
      });
      // The client disappearing is the point of the test, not a failure.
      // クライアントが消えることこそがテストの要点であり、失敗ではない（error イベントを無視する）。
      gone.on('error', () => undefined);
      gone.end('{}');
      const deadline = Date.now() + 8000;
      while (fake.qrCalls === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(fake.qrCalls).toBeGreaterThan(0);
      gone.destroy();
      // Let the delayed mint answer, so the drop is the only thing that could
      // have freed the slot.
      // 遅延させた発行を応答させ、枠を解放できたのが破棄だけになるようにする。
      await new Promise((resolve) => setTimeout(resolve, mintDelayMs + 400));
    } finally {
      fake.mintDelayMs = 0;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // All four slots are free again; a leak would make the fourth 429.
    // 4 つの枠がすべて空いているはず。漏れていれば 4 件目が 429 になる。
    fake.qrResponses = [
      { qrcode: 'qr-ok', qrcode_img_content: 'https://scan.example/ok' },
    ];
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const ok = await auth(request(app).post('/auth/weixin/flows')).send({});
      statuses.push(ok.status);
    }
    expect(statuses).toEqual([201, 201, 201, 201]);
  });

  // 【補足】QR の期限切れで差し替えた新しい QR が、上流だけでなく提供されるビュー（qrcodeUrl・qrText）にも反映されることを検証。
  it('publishes the replacement QR in the served view, not just upstream', async () => {
    // The refresh branch had only upstream counters read against it, so a view
    // that kept the first code forever would stay green.
    // 差し替え分岐には上流側のカウンターしか検証が無かったので、最初のコードを永遠に保持するビューでもテストが通ってしまっていた。
    fake.statusResponses = [{ status: 'expired' }];
    fake.qrResponses = [
      { qrcode: 'qr-1', qrcode_img_content: 'https://scan.example/qr-1' },
      { qrcode: 'qr-2', qrcode_img_content: 'https://scan.example/qr-2' },
    ];

    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const id = started.body['id'] as string;
    expect(started.body['qrcodeUrl']).toBe('https://scan.example/qr-1');

    const deadline = Date.now() + 8000;
    let view: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      const response = await auth(request(app).get(`/auth/weixin/flows/${id}`));
      view = response.body as Record<string, unknown>;
      if (view['qrcodeUrl'] === 'https://scan.example/qr-2') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(view['qrcodeUrl']).toBe('https://scan.example/qr-2');
    expect(view['qrText']).toEqual(expect.any(String));
  });

  // 【補足】QR の差し替え回数には上限（再発行 2 回）があり、3 回目の期限切れで状態 expired（errorCode: qr_expired）で終わることを検証。
  it('ends expired after the refresh budget', async () => {
    fake.statusResponses = [{ status: 'expired' }];
    fake.qrResponses = [
      { qrcode: 'qr-1', qrcode_img_content: 'https://scan.example/qr-1' },
      { qrcode: 'qr-2', qrcode_img_content: 'https://scan.example/qr-2' },
      { qrcode: 'qr-3', qrcode_img_content: 'https://scan.example/qr-3' },
    ];

    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const view = await waitForStatus(
      app,
      started.body['id'] as string,
      'expired',
    );

    expect(view).toMatchObject({ status: 'expired', errorCode: 'qr_expired' });
    // One initial mint plus two refreshes; the third expiry terminates first.
    // 最初の発行 1 回 + 差し替え 2 回。3 回目の期限切れで先に終了する。
    expect(fake.qrCalls).toBe(3);
    expect(fake.statusQrcodes).toContain('qr-2');
    expect(fake.statusQrcodes).toContain('qr-3');
  });

  // 【補足】上流の状態問い合わせが HTTP 500 を返した場合、安定したコード login_failed にまとめ、上流の内部詳細を漏らさないことを検証。
  it('maps an upstream failure to a stable error code', async () => {
    fake.statusHttpCode = 500;
    fake.statusResponses = [{ errmsg: 'internal upstream detail' }];

    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const view = await waitForStatus(
      app,
      started.body['id'] as string,
      'error',
    );

    expect(view).toMatchObject({ status: 'error', errorCode: 'login_failed' });
    expect(JSON.stringify(view)).not.toContain('internal upstream detail');
  });

  // 【補足】QR を発行できない（qrcode が空）場合は 502 qr_unavailable を返し、失敗したフローが枠を占有しないことを検証。
  it('reports qr_unavailable when the QR cannot be minted', async () => {
    fake.qrResponses = [{ qrcode: '' }];

    const response = record(
      await auth(request(app).post('/auth/weixin/flows')).send({}),
    );

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ code: 'qr_unavailable' });
    // A failed mint must not occupy a slot: four more starts still succeed.
    // 失敗した発行は枠を占有してはならない: この後 4 回開始してもすべて成功する。
    fake.qrResponses = [
      { qrcode: 'qr-ok', qrcode_img_content: 'https://scan.example/ok' },
    ];
    for (let i = 0; i < 4; i += 1) {
      const ok = await auth(request(app).post('/auth/weixin/flows')).send({});
      expect(ok.status).toBe(201);
    }
  });

  // 【補足】スキャン可能な URL（qrcode_img_content）を持たない QR は拒否する（502 qr_unavailable）ことを検証。
  it('refuses a QR that carries no scannable URL', async () => {
    // A qrcode id alone is not a login: the flow would be live with neither a
    // QR to scan nor a link to open, and a live flow renders no retry action,
    // so the operator would be stuck until the deadline. The real encoder
    // failing is a different case and stays tolerated (next test).
    // 日本語
    // qrcode id だけではログインにならない: フローは、スキャンする QR も開くリンクも無いまま稼働状態になり、
    // 稼働中のフローには再試行操作が表示されないので、運用者は期限まで身動きが取れなくなる。
    // 本物のエンコーダーの失敗は別のケースで、引き続き許容される（次のテスト）。
    fake.qrResponses = [{ qrcode: 'qr-no-url' }];

    const response = record(
      await auth(request(app).post('/auth/weixin/flows')).send({}),
    );

    expect(response.status).toBe(502);
    expect(response.body).toEqual({ code: 'qr_unavailable' });
    // The slot must be released: four more starts still succeed.
    // 枠は解放されなければならない: この後 4 回開始してもすべて成功する。
    fake.qrResponses = [
      { qrcode: 'qr-ok', qrcode_img_content: 'https://scan.example/ok' },
    ];
    for (let i = 0; i < 4; i += 1) {
      const ok = await auth(request(app).post('/auth/weixin/flows')).send({});
      expect(ok.status).toBe(201);
    }
  });

  // 【補足】URL が長すぎてターミナル用 QR を描画できなくても、qrText を省いて生の URL だけを返し、ログインは ready まで進むことを検証。
  it('keeps the flow usable when the QR is too long to render', async () => {
    // qrcode-terminal throws past its capacity; the flow must still carry the
    // raw URL and reach ready rather than failing the login.
    // qrcode-terminal は容量を超えると例外を投げる。それでもフローは生の URL を保持し、ログインを失敗させずに ready に到達しなければならない。
    fake.qrResponses = [
      {
        qrcode: 'qr-1',
        qrcode_img_content: `https://scan.example/${'x'.repeat(4000)}`,
      },
    ];
    fake.statusResponses = [{ status: 'confirmed', bot_token: BOT_TOKEN }];

    const started = record(
      await auth(request(app).post('/auth/weixin/flows')).send({}),
    );

    expect(started.status).toBe(201);
    expect(started.body['qrText']).toBeUndefined();
    expect(String(started.body['qrcodeUrl']).length).toBeGreaterThan(4000);
    const ready = await waitForStatus(
      app,
      started.body['id'] as string,
      'ready',
    );
    expect(ready['status']).toBe('ready');
    for (const body of bodies) expect(body).not.toContain(BOT_TOKEN);
  });

  // 【補足】dispose（デーモン停止時の後始末）で進行中のポーリングが中断され、以後のルートは無効化されて
  // 開始は 404 weixin_unavailable、状態取得は enabled: false を返すことを検証。
  it('dispose aborts in-flight polling and closes the routes', async () => {
    const started = await auth(request(app).post('/auth/weixin/flows')).send(
      {},
    );
    const id = started.body['id'] as string;
    await waitForStatus(app, id, 'waiting');
    await waitForUpstreamPoll(fake);

    fake.runDispose();

    await expectPollingStopped(fake);
    const start = await auth(request(app).post('/auth/weixin/flows')).send({});
    expect(start.status).toBe(404);
    expect(start.body).toEqual({ code: 'weixin_unavailable' });
    const status = await auth(request(app).get('/auth/weixin'));
    expect(status.body).toMatchObject({ enabled: false });
  });
});
