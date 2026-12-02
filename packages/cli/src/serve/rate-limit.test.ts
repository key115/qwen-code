/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/rate-limit.ts（`qwen serve` デーモンの
// トークンバケット方式レート制限ミドルウェア）の単体テスト。
// - トークンの連続補充（continuous drip）、429 応答と Retry-After ヘッダー
// - リクエストの method/path から prompt / mutation / read ティアへの振り分けと、制限対象外（exempt）パス
// - クライアントキーの抽出（ループバック時は x-qwen-client-id、非ループバック時は IP + client-id）
// - バケット上限到達時の fail-open、draining 中の素通し、reset / onLimitReached / getHitCounts
// を検証する。実際の Express サーバーは立てず、req/res を最小限のモックで代用する。
// 本番の呼び出し元は packages/cli/src/serve/server/rate-limiter-setup.ts など。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRateLimiter, createKeyExtractor } from './rate-limit.js';
import type { Request, Response } from 'express';

// 【補足】Express の Request を最小限に模したモック。既定は「POST /session/abc/prompt」
// （= prompt ティア）で、ヘッダーなし・接続元 IP 192.168.1.1。overrides で method/path/get/socket を差し替える。
// `as unknown as Request` は TypeScript の二段キャストで、型の互換性チェックを意図的に回避している
// （Java の無検査キャストに近い。テスト用モックなので必要なプロパティだけを持たせるため）。
function mockReq(overrides: Record<string, unknown> = {}): Request {
  return {
    method: 'POST',
    path: '/session/abc/prompt',
    get: vi.fn().mockReturnValue(undefined),
    socket: { remoteAddress: '192.168.1.1' },
    ...overrides,
  } as unknown as Request;
}

// 【補足】Express の Response モック。status() / json() はメソッドチェーンできるよう自身を返し、
// 設定されたステータスコードと JSON 本文を statusCode / body に記録する。setHeader は vi.fn() なので
// 呼び出し引数（Retry-After など）を後から検査できる。戻り値型の `A & B` は交差型（intersection type）で、
// 両方のメンバーを併せ持つ型を表す。
function mockRes(): Response & { statusCode: number; body: unknown } {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
    setHeader: vi.fn(),
  } as unknown as Response & { statusCode: number; body: unknown };
  return res;
}

describe('rateLimit', () => {
  // 【補足】トークンバケットの基本動作。偽タイマー（vi.useFakeTimers）で Date.now() を固定・前進させ、
  // 時間経過によるトークン補充を決定的（deterministic）に検証する。
  describe('token bucket - continuous drip', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】prompt ティアの max=3 に対し、3 回までは next() が呼ばれ、4 回目で 429 と
    // { code: 'rate_limit_exceeded', tier: 'prompt' } が返ることを確認する。
    it('allows requests up to max', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 3 },
          mutation: { windowMs: 60_000, max: 30 },
          read: { windowMs: 60_000, max: 120 },
        },
        hostname: '127.0.0.1',
      });

      const next = vi.fn();
      for (let i = 0; i < 3; i++) {
        const res = mockRes();
        limiter.middleware(mockReq(), res, next);
      }
      expect(next).toHaveBeenCalledTimes(3);

      // 4th request should be rate limited
      // 4 回目のリクエストはレート制限されるはず
      const res = mockRes();
      limiter.middleware(mockReq(), res, vi.fn());
      expect(res.statusCode).toBe(429);
      expect(res.body).toMatchObject({
        code: 'rate_limit_exceeded',
        tier: 'prompt',
      });
      limiter.dispose();
    });

    // 【補足】固定ウィンドウでのリセットではなく、経過時間に比例してトークンが少しずつ戻る
    // （max/windowMs トークン/ms）ことを検証する。max=2, windowMs=60s なら 30 秒で約 1 トークン回復する。
    it('refills tokens continuously over time', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 2 },
          mutation: { windowMs: 60_000, max: 30 },
          read: { windowMs: 60_000, max: 120 },
        },
        hostname: '127.0.0.1',
      });

      const next = vi.fn();
      // Exhaust tokens
      // トークンを使い切る
      limiter.middleware(mockReq(), mockRes(), next);
      limiter.middleware(mockReq(), mockRes(), next);
      expect(next).toHaveBeenCalledTimes(2);

      // Immediately: rate limited
      // 直後はレート制限される
      const res1 = mockRes();
      limiter.middleware(mockReq(), res1, vi.fn());
      expect(res1.statusCode).toBe(429);

      // Advance 30s (half window): should have ~1 token
      // 30 秒（ウィンドウの半分）進めると、約 1 トークン回復しているはず
      vi.advanceTimersByTime(30_000);
      const next2 = vi.fn();
      limiter.middleware(mockReq(), mockRes(), next2);
      expect(next2).toHaveBeenCalledTimes(1);

      limiter.dispose();
    });

    // 【補足】429 応答時に Retry-After ヘッダー（秒数の文字列）が正の値で設定されることを確認する。
    // クライアント（Web UI や SDK）が再試行までの待ち時間を知るために必要。
    // mock.calls は vi.fn() の呼び出し引数の履歴で、その中から 'Retry-After' の呼び出しを探している。
    it('includes Retry-After header on 429', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 30 },
          read: { windowMs: 60_000, max: 120 },
        },
        hostname: '127.0.0.1',
      });

      limiter.middleware(mockReq(), mockRes(), vi.fn());
      const res = mockRes();
      limiter.middleware(mockReq(), res, vi.fn());
      expect(res.statusCode).toBe(429);
      expect(res.setHeader).toHaveBeenCalledWith(
        'Retry-After',
        expect.any(String),
      );
      expect(
        Number(
          (res.setHeader as ReturnType<typeof vi.fn>).mock.calls.find(
            (c: string[]) => c[0] === 'Retry-After',
          )?.[1],
        ),
      ).toBeGreaterThan(0);
      limiter.dispose();
    });

    it('handles clock skew (negative elapsed) via Math.max(0, elapsed)', () => {
      // The implementation uses Math.max(0, now - lastRefill) to guard
      // against clock regression. We verify the code doesn't crash or
      // subtract tokens when elapsed is negative by testing the algorithm
      // directly: two rapid requests within the same ms should both work
      // (elapsed=0 means no refill, but initial tokens cover it).
      //
      // 日本語
      // 実装は時計の巻き戻り（clock regression）に備えて Math.max(0, now - lastRefill) を使っている。
      // ここでは経過時間が負でもクラッシュやトークン減算が起きないことを、アルゴリズムを直接使って確認する:
      // 同じミリ秒内の 2 連続リクエストはどちらも通るはず
      // （elapsed=0 なら補充はないが、初期トークンで足りる）。
      // 【補足】偽タイマー下なので 2 回の呼び出しは同一時刻になる。実際に負の経過時間を発生させては
      // いないため、このテストは「elapsed=0 のケース」の確認にとどまる点に留意。
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 5 },
          mutation: { windowMs: 60_000, max: 30 },
          read: { windowMs: 60_000, max: 120 },
        },
        hostname: '127.0.0.1',
      });

      const next = vi.fn();
      // Two requests at exactly the same timestamp (elapsed=0)
      // まったく同じタイムスタンプでの 2 リクエスト（elapsed=0）
      limiter.middleware(mockReq(), mockRes(), next);
      limiter.middleware(mockReq(), mockRes(), next);
      expect(next).toHaveBeenCalledTimes(2);
      limiter.dispose();
    });
  });

  // 【補足】rate-limit.ts の resolveTier() の振り分けを検証するグループ。全ティアの max を 1 にしておき、
  // 「2 回目が 429 になり body.tier が何か」で、どのティアに課金されたかを判定する。
  // 制限対象外（exempt）のパスは何回呼んでも next() が呼ばれることで確認する。
  // `ReturnType<typeof createRateLimiter>` は関数の戻り値型を取り出す TypeScript のユーティリティ型。
  describe('tier resolution', () => {
    let limiter: ReturnType<typeof createRateLimiter>;

    beforeEach(() => {
      limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 1 },
          read: { windowMs: 60_000, max: 1 },
        },
        hostname: '127.0.0.1',
      });
    });
    afterEach(() => {
      limiter.dispose();
    });

    // 【補足】workspaceQualifiedAcpEnabled: true のとき、/workspaces/<id>/acp（末尾スラッシュ・大文字小文字違いを含む）
    // が制限対象外になる一方、/workspaces/<id>/acp/extra のような近傍パスは mutation ティアで制限されることを確認する。
    // ACP（Agent Client Protocol）トランスポートは長寿命の接続で、内部で別途 checkRate() を使うため、
    // Express ミドルウェアでの二重課金を避ける意図と考えられる【推測】。
    it('exempts only enabled workspace-qualified ACP transport paths', () => {
      const qualifiedLimiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 1 },
          read: { windowMs: 60_000, max: 1 },
        },
        hostname: '127.0.0.1',
        workspaceQualifiedAcpEnabled: true,
      });

      for (const path of [
        '/workspaces/secondary-id/acp',
        '/workspaces/secondary-id/acp/',
        '/WORKSPACES/secondary-id/ACP',
      ]) {
        const next = vi.fn();
        qualifiedLimiter.middleware(mockReq({ path }), mockRes(), next);
        qualifiedLimiter.middleware(mockReq({ path }), mockRes(), next);
        expect(next).toHaveBeenCalledTimes(2);
      }

      const nearby = '/workspaces/secondary-id/acp/extra';
      qualifiedLimiter.middleware(
        mockReq({ path: nearby }),
        mockRes(),
        vi.fn(),
      );
      const res = mockRes();
      qualifiedLimiter.middleware(mockReq({ path: nearby }), res, vi.fn());
      expect(res.body).toMatchObject({ tier: 'mutation' });
      qualifiedLimiter.dispose();
    });

    // 【補足】機能フラグが無効（既定）のときは、同じパスでも免除されず mutation として課金されることを確認する。
    it('does not exempt workspace-qualified ACP when the route is disabled', () => {
      const path = '/workspaces/secondary-id/acp';
      limiter.middleware(mockReq({ path }), mockRes(), vi.fn());
      const res = mockRes();
      limiter.middleware(mockReq({ path }), res, vi.fn());
      expect(res.body).toMatchObject({ tier: 'mutation' });
    });

    it('classifies POST .../prompt as prompt tier', () => {
      const next = vi.fn();
      limiter.middleware(
        mockReq({ path: '/session/x/prompt' }),
        mockRes(),
        next,
      );
      expect(next).toHaveBeenCalled();
      // Second should be rate limited in prompt tier
      // 2 回目は prompt ティアでレート制限されるはず
      const res = mockRes();
      limiter.middleware(mockReq({ path: '/session/x/prompt' }), res, vi.fn());
      expect(res.body).toMatchObject({ tier: 'prompt' });
    });

    it('classifies POST /session as mutation tier', () => {
      const next = vi.fn();
      limiter.middleware(
        mockReq({ method: 'POST', path: '/session' }),
        mockRes(),
        next,
      );
      expect(next).toHaveBeenCalled();
      const res = mockRes();
      limiter.middleware(
        mockReq({ method: 'POST', path: '/session' }),
        res,
        vi.fn(),
      );
      expect(res.body).toMatchObject({ tier: 'mutation' });
    });

    // 【補足】POST /sessions/catalog は POST だが実質的に読み取り操作なので read ティアに課金される。
    // さらに、read を使い切った後でも POST /session（mutation）は通る＝mutation の枠を消費していないことを確認する。
    // it.each は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
    it.each(['/sessions/catalog', '/sessions/catalog/', '/SESSIONS/CATALOG'])(
      'charges %s to the read quota without consuming mutation quota',
      (path) => {
        const next = vi.fn();
        limiter.middleware(mockReq({ path }), mockRes(), next);
        const res = mockRes();
        limiter.middleware(mockReq({ path }), res, vi.fn());
        expect(res.body).toMatchObject({ tier: 'read' });
        limiter.middleware(mockReq({ path: '/session' }), mockRes(), next);
        expect(next).toHaveBeenCalledTimes(2);
      },
    );

    // 【補足】POST /sessions/live-state も同様に読み取り扱い（read ティア）であることを確認する。
    it.each([
      '/sessions/live-state',
      '/sessions/live-state/',
      '/SESSIONS/LIVE-STATE',
    ])('charges %s to the read quota', (path) => {
      const next = vi.fn();
      limiter.middleware(mockReq({ path }), mockRes(), next);
      const res = mockRes();
      limiter.middleware(mockReq({ path }), res, vi.fn());
      expect(res.body).toMatchObject({ tier: 'read' });
    });

    // 【補足】read 扱いは完全一致のみで、/sessions/catalog/extra のような前方一致パスは mutation のままであることを確認する。
    it('keeps neighboring catalog paths in the mutation tier', () => {
      const path = '/sessions/catalog/extra';
      limiter.middleware(mockReq({ path }), mockRes(), vi.fn());
      const res = mockRes();
      limiter.middleware(mockReq({ path }), res, vi.fn());
      expect(res.body).toMatchObject({ tier: 'mutation' });
    });

    // 【補足】免除対象以外の GET は read ティアに分類される。
    it('classifies GET as read tier', () => {
      const next = vi.fn();
      limiter.middleware(
        mockReq({ method: 'GET', path: '/workspace/mcp' }),
        mockRes(),
        next,
      );
      expect(next).toHaveBeenCalled();
      const res = mockRes();
      limiter.middleware(
        mockReq({ method: 'GET', path: '/workspace/mcp' }),
        res,
        vi.fn(),
      );
      expect(res.body).toMatchObject({ tier: 'read' });
    });

    // 【補足】マルチワークスペース用の GET /workspaces/<id>/sessions も read ティアになることを確認する。
    it('classifies plural workspace session listing as read tier', () => {
      const next = vi.fn();
      limiter.middleware(
        mockReq({
          method: 'GET',
          path: '/workspaces/ws-secondary/sessions',
        }),
        mockRes(),
        next,
      );
      expect(next).toHaveBeenCalled();
      const res = mockRes();
      limiter.middleware(
        mockReq({
          method: 'GET',
          path: '/workspaces/ws-secondary/sessions',
        }),
        res,
        vi.fn(),
      );
      expect(res.body).toMatchObject({ tier: 'read' });
    });

    // 【補足】ヘルスチェック（監視ツールが頻繁に叩く）は制限対象外で、何回でも通ることを確認する。
    it('exempts GET /health', () => {
      const next = vi.fn();
      for (let i = 0; i < 5; i++) {
        limiter.middleware(
          mockReq({ method: 'GET', path: '/health' }),
          mockRes(),
          next,
        );
      }
      expect(next).toHaveBeenCalledTimes(5);
    });

    it('exempts no GET path other than /health', () => {
      // Pins the shape of the GET/HEAD exemption after `/demo` was removed
      // from it. Any future widening of the predicate — a second pre-auth
      // page, a prefix match — flips one of these to `next()` and fails here
      // instead of silently letting an unauthenticated route escape the
      // limiter.
      //
      // 日本語
      // `/demo` を GET/HEAD の免除対象から外した後の、免除条件の形を固定（pin）するテスト。
      // 将来この条件が広がると（認証前ページの追加や前方一致化など）、どれかが `next()` を通ってここで失敗する。
      // そうすれば、未認証のルートがレート制限を黙ってすり抜けることを防げる。
      for (const path of ['/demo', '/health/deep', '/healthz', '/']) {
        // A fresh limiter per path: the read bucket is keyed by caller, not by
        // path, so one shared limiter would exhaust after the first entry.
        // パスごとに新しいリミッターを使う: read バケットのキーはパスではなく呼び出し元なので、
        // 1 つのリミッターを共有すると最初のパスで枠を使い切ってしまう。
        const scoped = createRateLimiter({
          tiers: {
            prompt: { windowMs: 60_000, max: 1 },
            mutation: { windowMs: 60_000, max: 1 },
            read: { windowMs: 60_000, max: 1 },
          },
          hostname: '127.0.0.1',
        });
        const next = vi.fn();
        const res = mockRes();
        scoped.middleware(mockReq({ method: 'GET', path }), mockRes(), next);
        scoped.middleware(mockReq({ method: 'GET', path }), res, vi.fn());
        expect(next).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(429);
        expect(res.body).toMatchObject({ tier: 'read' });
        scoped.dispose();
      }
    });

    // 【補足】以下 4 つは制限対象外パスの確認。heartbeat（セッション維持の定期 ping）、
    // SSE（Server-Sent Events）のイベントストリーム、/acp、CORS プリフライトの OPTIONS は、
    // 制限すると接続維持やブラウザの通信自体が壊れるため免除されている。
    it('exempts POST .../heartbeat', () => {
      const next = vi.fn();
      for (let i = 0; i < 5; i++) {
        limiter.middleware(
          mockReq({ method: 'POST', path: '/session/x/heartbeat' }),
          mockRes(),
          next,
        );
      }
      expect(next).toHaveBeenCalledTimes(5);
    });

    it('exempts GET .../events (SSE)', () => {
      const next = vi.fn();
      for (let i = 0; i < 5; i++) {
        limiter.middleware(
          mockReq({ method: 'GET', path: '/session/x/events' }),
          mockRes(),
          next,
        );
      }
      expect(next).toHaveBeenCalledTimes(5);
    });

    it('exempts /acp routes', () => {
      const next = vi.fn();
      for (let i = 0; i < 5; i++) {
        limiter.middleware(
          mockReq({ method: 'POST', path: '/acp' }),
          mockRes(),
          next,
        );
      }
      expect(next).toHaveBeenCalledTimes(5);
    });

    it('exempts OPTIONS requests', () => {
      const next = vi.fn();
      for (let i = 0; i < 5; i++) {
        limiter.middleware(
          mockReq({ method: 'OPTIONS', path: '/session/x/prompt' }),
          mockRes(),
          next,
        );
      }
      expect(next).toHaveBeenCalledTimes(5);
    });

    // 【補足】末尾スラッシュ付きの /session/x/prompt/ も正規化されて prompt ティアに分類されることを確認する。
    it('handles trailing slash', () => {
      const next = vi.fn();
      limiter.middleware(
        mockReq({ path: '/session/x/prompt/' }),
        mockRes(),
        next,
      );
      expect(next).toHaveBeenCalled();
      const res = mockRes();
      limiter.middleware(mockReq({ path: '/session/x/prompt/' }), res, vi.fn());
      expect(res.body).toMatchObject({ tier: 'prompt' });
    });
  });

  // 【補足】createKeyExtractor() のテスト。バケットを分ける「誰のリクエストか」のキーの作り方を検証する。
  // - ループバック（127.0.0.1）バインド: 接続元 IP は全員同じなので x-qwen-client-id ヘッダーで区別（なければ 'anonymous'）
  // - 非ループバック（0.0.0.0）バインド: 接続元 IP を基本とし、client-id があれば `IP:client-id` にする
  describe('key extraction', () => {
    it('uses client-id on loopback', () => {
      const extractor = createKeyExtractor('127.0.0.1');
      const req = mockReq({
        get: vi
          .fn()
          .mockImplementation((h: string) =>
            h === 'x-qwen-client-id' ? 'my-client' : undefined,
          ),
      });
      expect(extractor(req)).toBe('cid:my-client');
    });

    it('falls back to anonymous on loopback without client-id', () => {
      const extractor = createKeyExtractor('127.0.0.1');
      const req = mockReq();
      expect(extractor(req)).toBe('anonymous');
    });

    it('uses IP on non-loopback', () => {
      const extractor = createKeyExtractor('0.0.0.0');
      const req = mockReq({
        get: vi.fn().mockReturnValue(undefined),
        socket: { remoteAddress: '10.0.0.5' },
      });
      expect(extractor(req as unknown as Request)).toBe('10.0.0.5');
    });

    // 【補足】デュアルスタック環境では IPv4 接続が `::ffff:10.0.0.5` 形式で見えるため、
    // 接頭辞を除去して IPv4 と同じキーに正規化することを確認する（同一クライアントが別キー扱いになるのを防ぐ）。
    it('normalizes IPv6-mapped IPv4', () => {
      const extractor = createKeyExtractor('0.0.0.0');
      const req = mockReq({
        get: vi.fn().mockReturnValue(undefined),
        socket: { remoteAddress: '::ffff:10.0.0.5' },
      });
      expect(extractor(req as unknown as Request)).toBe('10.0.0.5');
    });

    it('combines IP and client-id on non-loopback', () => {
      const extractor = createKeyExtractor('0.0.0.0');
      const req = mockReq({
        get: vi
          .fn()
          .mockImplementation((h: string) =>
            h === 'x-qwen-client-id' ? 'web-1' : undefined,
          ),
        socket: { remoteAddress: '10.0.0.5' },
      });
      expect(extractor(req as unknown as Request)).toBe('10.0.0.5:web-1');
    });

    // 【補足】CLIENT_ID_RE（server/request-helpers.ts）に合わない client-id（空白を含む等）は無視され、
    // 'anonymous' 扱いになることを確認する。任意文字列でキー空間を汚染されるのを防ぐ。
    it('rejects invalid client-id', () => {
      const extractor = createKeyExtractor('127.0.0.1');
      const req = mockReq({
        get: vi
          .fn()
          .mockImplementation((h: string) =>
            h === 'x-qwen-client-id' ? 'bad id with spaces' : undefined,
          ),
      });
      expect(extractor(req)).toBe('anonymous');
    });
  });

  // 【補足】fail-open = 異常時に「拒否」ではなく「許可」側に倒す設計。バケット数が上限 MAX_BUCKETS（10,000）に
  // 達すると、新しいキーにはバケットを作らずリクエストを通す（メモリ枯渇攻撃への対策で、正規利用を止めないため）。
  describe('fail-open', () => {
    it('passes through when bucket map is at capacity', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 1 },
          read: { windowMs: 60_000, max: 1 },
        },
        hostname: '0.0.0.0',
      });

      // Fill with 10000 unique keys by consuming their tokens
      // トークンを消費させて、一意なキーを 10000 個分詰め込む
      // 【補足】hostname が 0.0.0.0（非ループバック）なのでキーは接続元 IP になり、IP を変えるだけで別キーになる。
      for (let i = 0; i < 10_001; i++) {
        const req = mockReq({
          method: 'GET',
          path: '/workspace/mcp',
          get: vi.fn().mockReturnValue(undefined),
          socket: {
            remoteAddress: `10.${Math.floor(i / 256) % 256}.${i % 256}.1`,
          },
        });
        limiter.middleware(req as unknown as Request, mockRes(), vi.fn());
      }

      // New unique key should fail-open (pass through)
      // 新しい一意キーは fail-open（素通し）になるはず
      const next = vi.fn();
      const req = mockReq({
        method: 'GET',
        path: '/workspace/mcp',
        get: vi.fn().mockReturnValue(undefined),
        socket: { remoteAddress: '99.99.99.99' },
      });
      limiter.middleware(req as unknown as Request, mockRes(), next);
      expect(next).toHaveBeenCalled();
      limiter.dispose();
    });
  });

  // 【補足】シャットダウン処理中（draining）は setDraining(true) で制限を無効化し、
  // 進行中のクライアントが 429 で詰まらずに処理を終えられるようにする。
  describe('draining', () => {
    it('passes all requests through when draining', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 1 },
          read: { windowMs: 60_000, max: 1 },
        },
        hostname: '127.0.0.1',
      });

      // Exhaust prompt bucket
      // prompt バケットを使い切る
      limiter.middleware(mockReq(), mockRes(), vi.fn());
      const res1 = mockRes();
      limiter.middleware(mockReq(), res1, vi.fn());
      expect(res1.statusCode).toBe(429);

      // Enable draining
      // draining を有効化する
      limiter.setDraining(true);

      // Should pass through now
      // 今度は素通しされるはず
      const next = vi.fn();
      limiter.middleware(mockReq(), mockRes(), next);
      expect(next).toHaveBeenCalled();

      limiter.dispose();
    });
  });

  // 【補足】reset() が全バケットと 429 ヒット数を消去し、再びリクエストを許可することを確認する。
  describe('reset', () => {
    it('clears all buckets and hit counts', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 1 },
          read: { windowMs: 60_000, max: 1 },
        },
        hostname: '127.0.0.1',
      });

      // Exhaust and trigger a hit
      // 使い切って 429（ヒット）を 1 回発生させる
      limiter.middleware(mockReq(), mockRes(), vi.fn());
      limiter.middleware(mockReq(), mockRes(), vi.fn());
      expect(limiter.getHitCounts().prompt).toBe(1);

      // Reset
      // リセット
      limiter.reset();
      expect(limiter.getHitCounts().prompt).toBe(0);

      // Should allow again
      // 再び許可されるはず
      const next = vi.fn();
      limiter.middleware(mockReq(), mockRes(), next);
      expect(next).toHaveBeenCalled();

      limiter.dispose();
    });
  });

  // 【補足】onLimitReached はサンプリングされたログ用コールバック。同じ (tier, key) では 1 回目と
  // 100 回ごとにだけ呼ばれ、第 3 引数は前回以降に抑制（suppressed）された件数。
  // 最初の拒否では ('prompt', 'anonymous', 0) で呼ばれることを確認する。
  describe('onLimitReached callback', () => {
    it('fires on first rejection', () => {
      const cb = vi.fn();
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 30 },
          read: { windowMs: 60_000, max: 120 },
        },
        hostname: '127.0.0.1',
        onLimitReached: cb,
      });

      limiter.middleware(mockReq(), mockRes(), vi.fn());
      limiter.middleware(mockReq(), mockRes(), vi.fn());

      expect(cb).toHaveBeenCalledWith('prompt', 'anonymous', 0);
      limiter.dispose();
    });
  });

  // 【補足】getHitCounts() がティアごとに 429 発生回数を独立して数えることを確認する。
  // この値は /health ルート等で運用メトリクスとして公開される。
  describe('getHitCounts', () => {
    it('tracks hits per tier', () => {
      const limiter = createRateLimiter({
        tiers: {
          prompt: { windowMs: 60_000, max: 1 },
          mutation: { windowMs: 60_000, max: 1 },
          read: { windowMs: 60_000, max: 1 },
        },
        hostname: '127.0.0.1',
      });

      // Trigger prompt hit
      // prompt ティアで 429 を発生させる
      limiter.middleware(mockReq(), mockRes(), vi.fn());
      limiter.middleware(mockReq(), mockRes(), vi.fn());

      // Trigger read hit
      // read ティアで 429 を発生させる
      limiter.middleware(
        mockReq({ method: 'GET', path: '/capabilities' }),
        mockRes(),
        vi.fn(),
      );
      limiter.middleware(
        mockReq({ method: 'GET', path: '/capabilities' }),
        mockRes(),
        vi.fn(),
      );

      const hits = limiter.getHitCounts();
      expect(hits.prompt).toBe(1);
      expect(hits.read).toBe(1);
      expect(hits.mutation).toBe(0);

      limiter.dispose();
    });
  });
});
