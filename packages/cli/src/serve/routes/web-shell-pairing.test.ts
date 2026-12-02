/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-shell-pairing.ts の registerWebShellPairingRoutes() が登録する
// Web Shell の端末ペアリング API（招待の発行 POST /web-shell/pairing、招待コードと端末トークンの交換
// POST /web-shell/pairing/exchange、端末一覧 GET /web-shell/devices、失効 DELETE /web-shell/devices/:id）のテスト。
// 本番（packages/cli/src/serve/server.ts）と同じ順序でミドルウェア（アクセスログ → 自己オリジン判定 → CORS →
// ペアリングルート → Bearer 認証 → レート制限）を組み、認証・オリジン照合・有効期限・件数上限・
// レート制限・LAN アドレス選択・TLS 判定といったセキュリティ上の約束事を検証する。
import express from 'express';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allowOriginCors,
  bearerAuth,
  parseAllowOriginPatterns,
} from '../auth.js';
import { CredentialStore } from '../local-control/credentials.js';
import { installRemoteSelfOriginMiddleware } from '../server/self-origin.js';
import { registerWebShellPairingRoutes } from './web-shell-pairing.js';
import { listLanCandidates } from '../local-control/lan-interfaces.js';
import { tagListener } from '../local-control/listener-identity.js';
import { createRateLimiter, type RateLimiterInstance } from '../rate-limit.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { installAccessLogMiddleware } from '../server/access-log.js';

// 【補足】LAN インターフェース候補の列挙をモック化する（既定は空配列）。実マシンのネットワーク構成に
// テスト結果が左右されないようにし、個別テストで候補数を作り分けるため。
vi.mock('../local-control/lan-interfaces.js', () => ({
  listLanCandidates: vi.fn(() => []),
}));

// 【補足】テストで使う Host（authority = ホスト:ポート）とオリジン。limiters は作成したレート制限器を記録し、
// afterEach で dispose（内部タイマー等の後始末）するための配列。
const authority = 'qwen.test:4170';
const origin = `http://${authority}`;
const limiters: RateLimiterInstance[] = [];

// 【補足】本番に近い構成のテスト用アプリを組み立てる。
// - hostname: デーモンの bind アドレス（'0.0.0.0' 等のワイルドカードかループバックかでペアリングの可否が変わる）。
// - token: プライマリ（運用者）の Bearer トークン。undefined なら認証なしの開放状態。
// - options.allowOrigins: CORS で許可する外部オリジン。rateLimit: レート制限を有効にする（mutation 枠は 1 分 2 回）。
//   logger: アクセスログを記録する偽ロガー。
// 戻り値の issue() は運用者として招待を発行するリクエスト、exchange(code) は招待コードで端末トークンを得るリクエスト。
// /probe は Bearer 認証が通るかを確かめるための 204 を返すダミールート。
function setup(
  hostname = '0.0.0.0',
  token: string | undefined = 'runtime-secret',
  options: {
    allowOrigins?: string[];
    rateLimit?: boolean;
    logger?: DaemonLogger;
  } = {},
) {
  const app = express();
  const credentials = new CredentialStore(token);
  if (options.logger) installAccessLogMiddleware(app, options.logger, () => 0);
  installRemoteSelfOriginMiddleware(
    app,
    hostname,
    token ? credentials : undefined,
  );
  app.use(
    allowOriginCors(parseAllowOriginPatterns(options.allowOrigins ?? [])),
  );
  const limiter = options.rateLimit
    ? createRateLimiter({
        hostname,
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 2 },
          read: { windowMs: 60_000, max: 10 },
        },
      })
    : undefined;
  if (limiter) limiters.push(limiter);
  registerWebShellPairingRoutes(app, credentials, hostname, limiter);
  app.use(bearerAuth(credentials));
  if (limiter) app.use(limiter.middleware);
  app.post('/probe', (_req, res) => res.sendStatus(204));
  app.get('/probe', (_req, res) => res.sendStatus(204));
  const issue = () =>
    request(app)
      .post('/web-shell/pairing')
      .set('Host', authority)
      .set('Origin', origin)
      .set('Authorization', 'Bearer runtime-secret');
  const exchange = (code: string, host = authority) =>
    request(app)
      .post('/web-shell/pairing/exchange')
      .set('Host', host)
      .set('Origin', `http://${host}`)
      .set('Authorization', `Bearer ${code}`);
  return { app, credentials, issue, exchange };
}

// 【補足】招待 URL のフラグメント（`#pairing=<code>`）からペアリングコードを取り出す。
// フラグメントはブラウザーがサーバーへ送らない部分なので、秘密値の受け渡しに使われている。
function codeOf(response: { body: { url: string } }): string {
  return new URLSearchParams(new URL(response.body.url).hash.slice(1)).get(
    'pairing',
  )!;
}

// 【補足】テストごとにレート制限器を破棄し、spyOn 等のモックを元に戻し、LAN 候補のモックを空配列に戻す。
// `limiters.splice(0)` は配列の全要素を取り出しつつ配列を空にするイディオム。
afterEach(() => {
  for (const limiter of limiters.splice(0)) limiter.dispose();
  vi.restoreAllMocks();
  vi.mocked(listLanCandidates).mockReturnValue([]);
});

describe('Web Shell pairing', () => {
  // 【補足】不正な交換リクエストを大量に送ってレート制限（429）を受けた後でも、運用者の正規リクエスト（GET /probe）の
  // アクセスログは失われないことを検証。交換失敗は「認証前の拒否」として別の予算でログ抑制されるため、
  // 攻撃的な洪水が運用者用のログ予算を食い潰さない。Date.now を固定してレート制限の時間窓を動かさない。
  it('preserves operator access logs after a throttled exchange flood', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const logger: DaemonLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      raw: vi.fn(),
      setPort: vi.fn(),
      getLogPath: () => '',
      getDaemonId: () => 'pairing-test',
      getStatus: () => ({
        runId: 'pairing-test',
        mode: 'stderr-only',
        health: 'ok',
        issues: [],
        droppedRecords: 0,
        droppedBytes: 0,
      }),
      flush: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const { app, exchange } = setup('0.0.0.0', 'runtime-secret', {
      rateLimit: true,
      logger,
    });
    for (let i = 0; i < 130; i++) {
      expect((await exchange('invalid')).status).toBe(i < 2 ? 401 : 429);
    }
    for (let i = 0; i < 6; i++) {
      await request(app)
        .get('/probe')
        .set('Host', authority)
        .set('Origin', origin)
        .set('Authorization', 'Bearer runtime-secret')
        .expect(204);
    }
    expect(logger.info).toHaveBeenCalledTimes(6);
    expect(logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /probe', status: 204 }),
    );
  });

  // 【補足】CORS で許可された外部オリジンからの交換は、CORS ヘッダーは返すが、招待のオリジンと一致しないので 401 で拒否し、
  // しかも招待を消費しないことを検証。許可リスト外のオリジンは CORS 層で 403。最後に正しいオリジンから交換すると成功する。
  it('rejects an allowlisted foreign Origin without consuming the invitation', async () => {
    const allowedOrigin = 'http://allowed.test';
    const { issue, exchange } = setup('0.0.0.0', 'runtime-secret', {
      allowOrigins: [allowedOrigin],
    });
    const code = codeOf(await issue());
    const rejected = await exchange(code).set('Origin', allowedOrigin);
    expect(rejected.headers['access-control-allow-origin']).toBe(allowedOrigin);
    expect(rejected.status).toBe(401);
    expect(
      (await exchange(code).set('Origin', 'http://evil.test')).status,
    ).toBe(403);
    expect((await exchange(code)).status).toBe(200);
  });

  // 【補足】招待の発行は Bearer 認証の後でレート制限（mutation 枠 = 1 分 2 回）されることを検証。
  // 認証失敗（401）は枠を消費せず、3 回目の正規発行が 429（retry-after: 30 秒）になる。
  it('rate-limits issuance after bearer authentication', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { issue } = setup('0.0.0.0', 'runtime-secret', { rateLimit: true });
    expect(
      (await issue().unset('Origin').set('Authorization', 'Bearer wrong'))
        .status,
    ).toBe(401);
    expect((await issue()).status).toBe(200);
    expect((await issue()).status).toBe(200);
    const rejected = await issue();
    expect(rejected.status).toBe(429);
    expect(rejected.body).toMatchObject({
      code: 'rate_limit_exceeded',
      tier: 'mutation',
    });
    expect(rejected.headers['retry-after']).toBe('30');
  });

  // 【補足】不正な交換が続くと（認証前のレート制限で）429 になるが、429 で弾かれた正しいコードの招待は消費されず、
  // 時間窓が過ぎた後（Date.now を 31 秒に進める）に同じコードで交換できることを検証。
  // 交換で得たトークンはプライマリ相当の資格情報として検証が通る。
  it('rate-limits invalid exchanges without consuming a throttled invitation', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { credentials, issue, exchange } = setup(
      '0.0.0.0',
      'runtime-secret',
      { rateLimit: true },
    );
    const code = codeOf(await issue());
    for (const clientId of ['untrusted-1', 'untrusted-2']) {
      expect(
        (await exchange('invalid').set('X-Qwen-Client-Id', clientId)).status,
      ).toBe(401);
    }
    const throttled = await exchange(code).set(
      'X-Qwen-Client-Id',
      'untrusted-3',
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers['cache-control']).toBe('no-store');
    now.mockReturnValue(31_000);
    const paired = await exchange(code).set('X-Qwen-Client-Id', 'untrusted-4');
    expect(paired.status).toBe(200);
    expect(credentials.verify(paired.body.token, { kind: 'primary' })).toBe(
      true,
    );
  });

  // 【補足】正常系: 既定構成で招待を発行でき（有効期限 60 秒、平文 HTTP なので encrypted: false、キャッシュ禁止）、
  // URL に運用者のトークンが含まれないこと、招待コード自体は資格情報として使えないこと、
  // 交換は 1 回だけ成功し、得られたトークンは運用者トークンとも local-control 用とも別の独立した資格情報で、
  // Bearer 認証を通過できることを検証。
  it('issues by default and exchanges once for an independent primary credential', async () => {
    const { app, credentials, issue, exchange } = setup();
    const issued = await issue();
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({
      active: true,
      encrypted: false,
      expiresInMs: 60_000,
    });
    // An empty qrText hides the QR panel entirely and leaves the operator
    // with no code to scan; the route initializes it to '' before the
    // qrcode callback assigns it.
    // 日本語
    // qrText が空だと QR パネル自体が非表示になり、運用者はスキャンするコードを得られない。
    // ルートは qrcode のコールバックが代入する前に '' で初期化しているので、空でないことを確認する。
    expect(typeof issued.body.qrText).toBe('string');
    expect(issued.body.qrText.length).toBeGreaterThan(0);
    expect(issued.body.url).not.toContain('runtime-secret');
    expect(issued.headers['cache-control']).toBe('no-store');
    const code = codeOf(issued);
    expect(credentials.verify(code, { kind: 'primary' })).toBe(false);
    const paired = await exchange(code);
    expect(paired.status).toBe(200);
    expect(paired.headers['cache-control']).toBe('no-store');
    expect(paired.body.token).not.toBe('runtime-secret');
    expect(
      credentials.verify(paired.body.token, { kind: 'local-control' }),
    ).toBe(false);
    expect((await exchange(code)).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/probe')
          .set('Host', authority)
          .set('Origin', origin)
          .set('Authorization', `Bearer ${paired.body.token}`)
      ).status,
    ).toBe(204);
  });

  // 【補足】交換で端末に UUID 形式の deviceId が付き、端末一覧 API で id と作成日時だけが返り、
  // 端末トークン（資格情報）は一覧に一切含まれないことを検証。
  it('names a paired device and lists it without exposing its credential', async () => {
    const { app, issue, exchange } = setup();
    const paired = await exchange(codeOf(await issue()));
    expect(paired.status).toBe(200);
    expect(paired.body.deviceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    const listed = await request(app)
      .get('/web-shell/devices')
      .set('Host', authority)
      .set('Origin', origin)
      .set('Authorization', 'Bearer runtime-secret');
    expect(listed.status).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.body.devices).toEqual([
      { id: paired.body.deviceId, createdAt: expect.any(Number) },
    ]);
    expect(JSON.stringify(listed.body)).not.toContain(paired.body.token);
  });

  // 【補足】端末を個別に失効させると、その端末のトークンだけが使えなくなり（401）、他の端末は影響を受けないこと、
  // 既に失効済みの端末を再度失効させると 404 になることを検証。
  it('revokes one paired device without touching the others', async () => {
    const { app, issue, exchange } = setup();
    const first = await exchange(codeOf(await issue()));
    const second = await exchange(codeOf(await issue()));
    const probe = (token: string) =>
      request(app)
        .post('/probe')
        .set('Host', authority)
        .set('Origin', origin)
        .set('Authorization', `Bearer ${token}`);
    const revoke = (deviceId: string) =>
      request(app)
        .delete(`/web-shell/devices/${deviceId}`)
        .set('Host', authority)
        .set('Origin', origin)
        .set('Authorization', 'Bearer runtime-secret');
    expect((await probe(first.body.token)).status).toBe(204);
    const revoked = await revoke(first.body.deviceId);
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ revoked: true });
    expect((await probe(first.body.token)).status).toBe(401);
    expect((await probe(second.body.token)).status).toBe(204);
    expect((await revoke(first.body.deviceId)).status).toBe(404);
  });

  // 【補足】端末の一覧・失効には認証（Bearer）が必須であることを検証。
  it('requires a credential to list or revoke devices', async () => {
    const { app, issue, exchange } = setup();
    const paired = await exchange(codeOf(await issue()));
    expect(
      (await request(app).get('/web-shell/devices').set('Host', authority))
        .status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .delete(`/web-shell/devices/${paired.body.deviceId}`)
          .set('Host', authority)
      ).status,
    ).toBe(401);
  });

  // 【補足】招待の有効期限（60 秒）の扱いを検証。時刻 1000ms で 3 件発行し 1 件を交換、46 秒時点で新たに発行しても
  // 他の招待は無効化されず（スキャン中の招待は交換できる）、61 秒時点で未使用の古い招待は期限切れ（401）になる。
  // 一方、交換済みの端末トークンは招待の期限とは無関係に有効なまま。
  it('expires invitations without expiring connected devices or invalidating in-progress scans', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { credentials, issue, exchange } = setup();
    const first = await issue();
    const unused = await issue();
    const inProgress = await issue();
    const paired = await exchange(codeOf(first));
    now.mockReturnValue(46_000);
    const fresh = await issue();
    expect(fresh.body.url).not.toBe(unused.body.url);
    expect((await exchange(codeOf(inProgress))).status).toBe(200);
    now.mockReturnValue(61_000);
    expect((await exchange(codeOf(unused))).status).toBe(401);
    expect((await exchange(codeOf(fresh))).status).toBe(200);
    expect(credentials.verify(paired.body.token, { kind: 'primary' })).toBe(
      true,
    );
  });

  // 【補足】認証なしの発行、不正なコード、異なる Host での交換（招待に記録したオリジンと不一致）は 401、
  // 許可されていないオリジンは 403 で拒否し、それらの失敗で招待が消費されないことを検証。
  it('denies unauthenticated issuance, invalid codes and wrong origins', async () => {
    const { app, issue, exchange } = setup();
    expect((await request(app).post('/web-shell/pairing')).status).toBe(401);
    expect((await exchange('invalid')).status).toBe(401);
    const issued = await issue();
    expect((await exchange(codeOf(issued), 'other.test:4170')).status).toBe(
      401,
    );
    expect(
      (
        await request(app)
          .post('/web-shell/pairing/exchange')
          .set('Host', authority)
          .set('Origin', 'http://evil.test')
          .set('Authorization', `Bearer ${codeOf(issued)}`)
      ).status,
    ).toBe(403);
    expect((await exchange(codeOf(issued))).status).toBe(200);
  });

  // 【補足】ループバックに bind している場合（省略表記 127.1 や IPv4 射影表記を含む）は他端末から届かないため、
  // ペアリングを無効（active: false）にし、既存の Local Control 経路に任せることを検証。
  it.each(['127.0.0.1', '127.1', '127.0.1', '::ffff:127.0.0.1'])(
    'keeps loopback on the existing Local Control path for %s',
    async (hostname) => {
      const { app } = setup(hostname);
      const response = await request(app)
        .post('/web-shell/pairing')
        .set('Authorization', 'Bearer runtime-secret');
      expect(response.body).toEqual({ active: false });
    },
  );

  // 【補足】Local Control 用リスナー（tagListener で kind: 'local-control' を付けたサーバー）経由では、
  // プライマリの招待コードを交換できず、ペアリングの発行も無効（active: false）になることを検証。
  // 資格情報の種類（リスナー）を混同させないためのセキュリティ境界。
  it('never exchanges a primary invitation on the Local Control listener', async () => {
    const { app, credentials, issue } = setup();
    const issued = await issue();
    credentials.addPairingToken('local', 'local-token');
    const server = createServer(app);
    tagListener(server, { kind: 'local-control' });
    expect(
      (
        await request(server)
          .post('/web-shell/pairing/exchange')
          .set('Host', authority)
          .set('Authorization', `Bearer ${codeOf(issued)}`)
      ).status,
    ).toBe(401);
    expect(
      (
        await request(server)
          .post('/web-shell/pairing')
          .set('Host', authority)
          .set('Authorization', 'Bearer local-token')
      ).body,
    ).toEqual({ active: false });
  });

  // 【補足】トークン無し（認証不要）の組み込みアプリでは、非ループバックでもペアリングを有効にしないことを検証
  // （誰でも通れる状態で端末トークンを発行しても意味が無く危険なため）。
  it('does not create pairing on an embedded tokenless non-loopback app', async () => {
    const app = express();
    registerWebShellPairingRoutes(app, new CredentialStore(), '0.0.0.0');
    expect((await request(app).post('/web-shell/pairing')).body).toEqual({
      active: false,
    });
  });

  // 【補足】ワイルドカード bind で LAN 候補が複数ある場合、address 未指定や候補外のアドレス（evil.test）では
  // 招待を発行せずインターフェース一覧を返して選ばせ、候補内のアドレスを指定したときだけそのアドレスの招待 URL を返すことを検証。
  it.each(['127.0.0.1', '0.0.0.0', '[::]'])(
    'offers a network choice for %s access and accepts only eligible addresses',
    async (host) => {
      const interfaces = [
        { interfaceName: 'en0', address: '192.168.1.2' },
        { interfaceName: 'en1', address: '10.0.0.2' },
      ];
      vi.mocked(listLanCandidates).mockReturnValue(interfaces);
      const { app } = setup();
      const issue = (address?: string) =>
        request(app)
          .post('/web-shell/pairing')
          .set('Host', `${host}:4170`)
          .set('Authorization', 'Bearer runtime-secret')
          .send({ address });
      expect((await issue()).body).toEqual({ active: true, interfaces });
      expect((await issue('evil.test')).body).toEqual({
        active: true,
        interfaces,
      });
      expect(new URL((await issue('10.0.0.2')).body.url).origin).toBe(
        'http://10.0.0.2:4170',
      );
    },
  );

  // 【補足】ワイルドカード bind で LAN 候補が 1 つも無い場合は、空の interfaces を返すことを検証。
  it('answers an empty network choice when a wildcard bind has no LAN candidate', async () => {
    const { app } = setup();
    const response = await request(app)
      .post('/web-shell/pairing')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer runtime-secret');
    expect(response.status).toBe(200);
    // The client's no-network copy and its re-poll gate key on exactly this
    // shape.
    // クライアント側の「ネットワークなし」表示と再ポーリングの判定は、まさにこの形に依存している。
    expect(response.body).toEqual({ active: true, interfaces: [] });
  });

  // 【補足】特定アドレスに bind していてループバック経由で発行した場合、招待には bind アドレスのオリジンが記録され、
  // そのオリジンでしか交換できないことを検証。
  it('redeems an invitation only at the substituted bound origin', async () => {
    const { app, exchange } = setup('192.168.1.5');
    const issued = await request(app)
      .post('/web-shell/pairing')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer runtime-secret');
    expect(issued.status).toBe(200);
    expect(new URL(issued.body.url).origin).toBe('http://192.168.1.5:4170');
    const code = codeOf(issued);
    // The stored origin is the substituted one: redemption dialed back at
    // the loopback address fails, and only the bound address redeems.
    // 保存されるオリジンは置き換え後のもの: ループバックアドレスに戻って交換しようとすると失敗し、
    // bind アドレス経由のときだけ交換できる。
    expect((await exchange(code, '127.0.0.1:4170')).status).toBe(401);
    expect((await exchange(code, '192.168.1.5:4170')).status).toBe(200);
  });

  // 【補足】ワイルドカード bind で LAN 候補が 1 つだけなら、選択肢を返さず自動的にそのアドレスで招待 URL を作ることを検証。
  it('auto-selects the only LAN candidate on a wildcard bind', async () => {
    vi.mocked(listLanCandidates).mockReturnValue([
      { interfaceName: 'en0', address: '192.168.1.2' },
    ]);
    const { app } = setup();
    const response = await request(app)
      .post('/web-shell/pairing')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer runtime-secret');
    expect(response.status).toBe(200);
    expect(response.body.interfaces).toBeUndefined();
    expect(new URL(response.body.url).origin).toBe('http://192.168.1.2:4170');
  });

  // 【補足】'0'、'0.0'、'[::0]'、IPv4 射影表記など、さまざまな綴りのワイルドカード bind でも LAN 選択肢を返すことを検証。
  it.each(['0', '0.0', '[::0]', '::ffff:0.0.0.0'])(
    'offers the LAN choice on a wildcard bind spelled %s',
    async (hostname) => {
      const interfaces = [
        { interfaceName: 'en0', address: '192.168.1.2' },
        { interfaceName: 'en1', address: '10.0.0.2' },
      ];
      vi.mocked(listLanCandidates).mockReturnValue(interfaces);
      const { app } = setup(hostname);
      const response = await request(app)
        .post('/web-shell/pairing')
        .set('Host', '127.0.0.1:4170')
        .set('Authorization', 'Bearer runtime-secret');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ active: true, interfaces });
    },
  );

  // 【補足】特定アドレス bind にループバック経由でアクセスした場合、招待 URL のホストは bind アドレスに置き換えられることを検証
  // （別端末から 127.0.0.1 では届かないため）。
  it('substitutes the bound address when a specific bind is reached over loopback', async () => {
    const { app } = setup('192.168.1.5');
    const response = await request(app)
      .post('/web-shell/pairing')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer runtime-secret');
    expect(response.status).toBe(200);
    expect(new URL(response.body.url).origin).toBe('http://192.168.1.5:4170');
  });

  // 【補足】IPv6 アドレスに bind している場合、URL のホストは角括弧付き（[2001:db8::5]）で設定されることを検証。
  it('brackets a raw IPv6 bind when substituting the bound address', async () => {
    const { app } = setup('2001:db8::5');
    const response = await request(app)
      .post('/web-shell/pairing')
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer runtime-secret');
    expect(response.status).toBe(200);
    // Assigning the unbracketed literal to URL.hostname would silently
    // no-op and leave the QR pointing at the browser's own loopback.
    // 角括弧なしのリテラルを URL.hostname に代入すると黙って無視され、QR はブラウザー自身のループバックを指したままになってしまう。
    expect(new URL(response.body.url).hostname).toBe('[2001:db8::5]');
  });

  // 【補足】有効な招待は最大 64 件で、上限に達すると最も古い招待だけが追い出されることを検証（2 番目は交換できる）。
  it('evicts only the oldest live invitation at the cap', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { issue, exchange } = setup();
    const oldest = await issue();
    const second = await issue();
    for (let index = 0; index < 63; index++) await issue();
    expect((await exchange(codeOf(oldest))).status).toBe(401);
    expect((await exchange(codeOf(second))).status).toBe(200);
  });

  // 【補足】招待件数の上限に加え、ペアリング済み端末が上限（128 台）に達したら新しい交換を 409 で拒否し、
  // 既存の端末の資格情報は失効させないことを検証。
  it('bounds invitations and refuses excess devices without revoking existing credentials', async () => {
    const { credentials, issue, exchange } = setup();
    const first = await issue();
    for (let index = 0; index < 64; index++) await issue();
    expect((await exchange(codeOf(first))).status).toBe(401);
    for (let index = 0; index < 128; index++)
      expect(
        credentials.addWebShellToken(`device-${index}`, `device-${index}`),
      ).toBe(true);
    expect((await exchange(codeOf(await issue()))).status).toBe(409);
    expect(credentials.verify('device-0', { kind: 'primary' })).toBe(true);
  });
});

// 【補足】TLS（HTTPS）で待ち受けた場合に、発行した招待が「暗号化あり」と報告されることを検証するグループ。
describe('Web Shell pairing over TLS', () => {
  // Long-lived self-signed cert (CN=localhost, SAN IP:127.0.0.1), used only
  // to put a real TLSSocket under the route — `req.protocol` must come from
  // the socket, not a forwarded header. Not a real secret; the same fixture
  // as server/self-origin.test.ts.
  // 日本語
  // 長期間有効な自己署名証明書（CN=localhost, SAN IP:127.0.0.1）。ルートの下に本物の TLSSocket を置くためだけに使う。
  // `req.protocol` は転送ヘッダーではなくソケットから決まらなければならないため。本物の秘密情報ではなく、
  // server/self-origin.test.ts と同じフィクスチャ。
  const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUfuVC8Ulq3HIg+1tf36JrjAa6dr4wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MDYzMDAyMjIxOVoYDzIxMjYw
NjA2MDIyMjE5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCnEk5caJsr2ShJwi4bkAMr1/IzzueiUFbnnqs3XpaB
ANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2MVHoDMH3zx4V36VcXUaeR+/wZbFRN
94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATGJZkzmGT8+M5CqDCW4isHlpGvbn0T
SdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wTAOIM8e8HC1VTMw1OhXDAus6ro7z+
u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7kmYwT9J1Gyw9cQQj8vcipyLq6q3Hz
iMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIYshAYRsKNAgMBAAGjbzBtMB0GA1Ud
DgQWBBSM8bvfq77vXg5fsuhYGXsLuKjqxzAfBgNVHSMEGDAWgBSM8bvfq77vXg5f
suhYGXsLuKjqxzAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAGUBgaBYEO119e28j61PTijfhw7mV
Q8AxlUjlv+HHx+IAPR+E8w7jiS97oxvFSIkmbV+FAQOWwTE+oNvrL5qSFlG7cI60
wj+Jxwxr+/SShV5Jm7JlynAGxOvOZ1mfxzyGrlm5cg4hoRvcoWAtB/qtiIyFIz/s
fDAdZiFXRoTaZnpyPWA6iydf3mc0ZOastHib+mlFb+aedKz9by/f2Z1CY6RfckEj
20c9Mar85RYkVtVTIWNSwItASmQVBaoXsXK33y4C0P1NmPoYBzyPSXsOlmIZXui5
WYj2mrPe2DL5gCeNUxMhmzgv0bgoYiksHmdyNjRmO5AQlcdjX/7CHg0zEQ==
-----END CERTIFICATE-----
`;
  const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCnEk5caJsr2ShJ
wi4bkAMr1/IzzueiUFbnnqs3XpaBANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2M
VHoDMH3zx4V36VcXUaeR+/wZbFRN94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATG
JZkzmGT8+M5CqDCW4isHlpGvbn0TSdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wT
AOIM8e8HC1VTMw1OhXDAus6ro7z+u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7k
mYwT9J1Gyw9cQQj8vcipyLq6q3HziMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIY
shAYRsKNAgMBAAECggEAQW/tG0qphEog+orAznDgnRqOtfYTScLX1w6RlzVIE60H
p3HPs/1B7HOHNyWxZtCPbxVI47NAAwfCbyVjSL6EhqgeQbI2N173GDmvKzH/7y3D
3GraM+L4tZOSw80KVTdpzqSObInk6IMuu4FceRX2cBLvjrIbne1l1yoFU8Yd3SCM
t8J46vMys7Rh4yR0iOl1hFeLYj8KolTdp6uNYTxaHMt363G7/TcJYRqjrLkpBpXJ
dJiP58a3WulvVKVHBjZYVmHLlkvla7LQ9tPRsk0gUQfzNpLzl6oBacrNrRv1F7Oe
keYqt+Kpy9HhZIHt57ahwKmjhjrfIUpyQadF/me0rQKBgQDVbLV6VngGjMSCPQOQ
VZcAMFZ+y1fgaHeVZwuFeRlCEHBDDmw5eWdUdUQNIRckpqf0IlU39aP/cLgjNZ0W
nmxfUwhdgEMam2aHZ/8eqrOl0HTa+F5PWz8NPLKsQ970vPb1XCsoEtDVXEsMqK+s
4h+zjRzy6lLy2cWvYZrDr/KwywKBgQDIZmitKO0MIJOWeqwI3MQvbBXCz9aEIG+3
0ISQreD/7Z/IEcwrMpDD+z1sOj9OUO2GFflECdhtqo416cv3uo8LLABxuzsYOgug
ZPgW9oPKVRLfqc43/n0JMtIvS+Na/7C/nCNwcZZZU91V+VG4+1rexINQybnCRbQw
cBZLcX8nBwKBgQDMdZhl2vChVbnsCwee/l/qjmROk/9bvLjTKCSheaH46Eaj9u03
IlcbUjwfV9QUCJReDYYWVf0GebXuBS64vIyVxbX93SJsGvPeRILjniT8dPd9zvKK
k5+TztJctaiiTWVJKUMu4NevjvtW5UNnHDnCiS1yiYltnbMEkTzyu1yEgQKBgAYk
pYbRX1rk0MFnJ0jqQ5VUkeIz7taEDAiterLYsbIGvcQrT3/vf+KSHBLqQjCLaIyY
tdhxGNJbzRo3/YmtjV8BTU4vOCOI+/xBvB0wF2AndXmnweuTgI+8oBbVE7YhanCl
P6zdvocke/97shailemISqI6XNhovJpThUtwwj4XAoGATwSvzX0VLRpoWwDl30oi
hxyfpb0iCzGik49j/oL+ZB5C8F8AdBpza8eTXJAeAVP7L5nvWffMgvcXs5sGMF7e
ARaOwZHpfsTw4Aq74yAWUKXumVGFXQpZMRj/QWgQEItTYF7rJVARIssv5miDbHvW
1Qm2tDpPnmCd1BedIYWCnHA=
-----END PRIVATE KEY-----
`;

  // 【補足】HTTPS サーバー（ポート 0 = 空きポートを OS に選ばせる）で待ち受け、発行結果が encrypted: true、
  // URL が https:// になることを検証。finally で環境変数を元に戻し、サーバーを閉じる。
  it('reports issued pairings as encrypted over a TLS socket', async () => {
    const { app } = setup();
    const server = createHttpsServer({ cert: TLS_CERT, key: TLS_KEY }, app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    // The fixture is self-signed; the client half of the handshake must not
    // anchor it while the server half keeps real TLSSocket semantics.
    // フィクスチャは自己署名なので、ハンドシェイクのクライアント側ではそれを信頼の起点として検証させない
    // （NODE_TLS_REJECT_UNAUTHORIZED=0）。一方、サーバー側は本物の TLSSocket の振る舞いを保つ。
    const previous = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    try {
      const issued = await request(server)
        .post('/web-shell/pairing')
        .set('Host', authority)
        .set('Origin', `https://${authority}`)
        .set('Authorization', 'Bearer runtime-secret');
      expect(issued.status).toBe(200);
      // A TLS operator told "unencrypted" learns to ignore the warning that
      // matters on the plain-HTTP daemon next door.
      // TLS の運用者に「暗号化なし」と表示してしまうと、隣で動く平文 HTTP デーモンでこそ重要な警告を無視する癖がついてしまう。
      expect(issued.body.encrypted).toBe(true);
      expect(issued.body.url).toContain('https://');
    } finally {
      if (previous === undefined)
        delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
      else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = previous;
      server.close();
    }
  });
});
