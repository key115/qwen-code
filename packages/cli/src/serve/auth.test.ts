/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auth.ts（`qwen serve` デーモンの HTTP 認証・認可・CORS ミドルウェア群）の単体テスト。
// 主な検証対象:
// - denyBrowserOriginCors / allowOriginCors: ブラウザからのクロスオリジン要求を拒否・許可リストで制御する CORS 処理
// - createMutationGate / isTrustedLoopbackMode: 状態を変更する（mutation）ルートの認可ゲート。トークン未設定の
//   ループバック開発モードでも、strict なルートは信頼済み primary リスナーかペアリング認証済みのときだけ通す
// - CredentialStore（local-control/credentials.ts）: リスナー種別ごとのトークンと、デスクトップ中継用の使い捨て認証情報
// - parseAllowOriginPatterns / findNonLoopbackHttpOrigin / MutableOriginAllowlist: `--allow-origin` 設定値の解析
// Express の Request/Response を本物のサーバーなしで最小限に偽装し、ミドルウェア関数を直接呼んで結果を観察している。

import { createServer } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  allowOriginCors,
  bearerAuth,
  createMutationGate,
  denyBrowserOriginCors,
  findNonLoopbackHttpOrigin,
  InvalidAllowOriginPatternError,
  isTrustedLoopbackMode,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
  requestHasOperatorAuthority,
} from './auth.js';
import { CredentialStore } from './local-control/credentials.js';
import { tagListener } from './local-control/listener-identity.js';

// 【補足】ミドルウェアを 1 回呼んだ結果（ステータス、JSON ボディ、設定されたヘッダー、next() が呼ばれたか）。
// nextCalled が true なら「通過」、false でステータスが設定されていれば「拒否」と読める。
interface GateResult {
  status?: number;
  body?: unknown;
  headers: Map<string, string>;
  nextCalled: boolean;
}

// 【補足】Express の RequestHandler を直接呼び出すテスト用ヘルパー。
// Response は status / json / setHeader だけを持つ偽物で、呼ばれた値を変数に記録する。
// `{} as Response` は型だけを Response とみなす TypeScript の型アサーション（実体は空オブジェクト）。
// socket は、リスナー種別（primary / local-control）の判定に使われるため、必要なテストだけ渡す。
function invokeGate(
  handler: RequestHandler,
  req: {
    headers?: Record<string, string | undefined>;
    socket?: unknown;
  } = {},
): GateResult {
  let status: number | undefined;
  let body: unknown;
  let nextCalled = false;
  const headers = new Map<string, string>();
  const response = {} as Response;
  response.status = ((code: number): Response => {
    status = code;
    return response;
  }) as Response['status'];
  response.json = ((payload: unknown): Response => {
    body = payload;
    return response;
  }) as Response['json'];
  response.setHeader = ((name: string, value: string | number): Response => {
    headers.set(name.toLowerCase(), String(value));
    return response;
  }) as Response['setHeader'];
  const next: NextFunction = () => {
    nextCalled = true;
  };

  handler(
    {
      headers: req.headers ?? {},
      ...(req.socket !== undefined ? { socket: req.socket } : {}),
    } as Request,
    response,
    next,
  );
  return { status, body, headers, nextCalled };
}

// 【補足】createMutationGate(deps)(gateOpts) で作ったゲートを invokeGate で実行するショートカット。
// deps はデーモン起動時の設定（トークン有無、--require-auth、信頼済みループバックモード）に対応する。
function invokeGatedRoute(
  deps: {
    tokenConfigured: boolean;
    requireAuth: boolean;
    trustedLoopbackMode?: boolean;
  },
  gateOpts?: { strict?: boolean },
  req?: Parameters<typeof invokeGate>[1],
): GateResult {
  const gate = createMutationGate(deps);
  return invokeGate(gate(gateOpts), req);
}

describe('denyBrowserOriginCors', () => {
  // 【補足】Origin ヘッダー付き（＝ブラウザからの）リクエストを 403 で拒否するとき、`Vary: Origin` を付けること。
  // Vary はキャッシュに「Origin ごとに応答が違う」と伝え、別オリジン向けに 403 がキャッシュ再利用されるのを防ぐ。
  it('sets Vary: Origin when rejecting browser Origin requests', () => {
    const res = invokeGate(denyBrowserOriginCors, {
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(403);
    expect(res.headers.get('vary')).toBe('Origin');
  });
});

describe('createMutationGate (#4175 PR 15)', () => {
  // 【補足】「信頼済みループバックモード」は、ループバックにバインド・トークン未設定・--require-auth なし、
  // の 3 条件がすべて揃ったときだけ true になることを表形式で確認する（同一マシンの開発者だけが届く前提のモード）。
  it.each([
    [true, false, false, true],
    [true, true, false, false],
    [true, false, true, false],
    [false, false, false, false],
  ])(
    'derives trusted loopback from bind=%s token=%s requireAuth=%s',
    (loopbackBind, tokenConfigured, requireAuth, expected) => {
      expect(
        isTrustedLoopbackMode({
          loopbackBind,
          tokenConfigured,
          requireAuth,
        }),
      ).toBe(expected);
    },
  );

  // 【補足】デーモンには 2 種類のリスナーがある: primary（通常の API）と local-control（LAN 上の他端末とペアリングする用）。
  // ランタイムトークンは primary でのみ、ペアリングトークンは local-control でのみ有効で、逆は拒否されること。
  // 片方が漏れても、もう片方の入口では使えないようにするための分離。
  it('scopes runtime and pairing credentials to opposite listeners', () => {
    const credentials = new CredentialStore('runtime-token');
    credentials.addPairingToken('pair', 'pairing-token');

    expect(credentials.verify('runtime-token', { kind: 'primary' })).toBe(true);
    expect(credentials.verify('pairing-token', { kind: 'primary' })).toBe(
      false,
    );
    expect(credentials.verify('runtime-token', { kind: 'local-control' })).toBe(
      false,
    );
    expect(credentials.verify('pairing-token', { kind: 'local-control' })).toBe(
      true,
    );
  });

  // 【補足】デスクトップ中継用の認証情報は、(1) 通常の Bearer 認証には使えない、(2) 正しい ACP パスで 1 回だけ
  // 消費でき、作成時の acpPath / sessionId を返す、(3) 2 回目は undefined（使い捨て）、であることを確認する。
  it('keeps desktop relay credentials one-time, short-lived, and outside bearer auth', () => {
    const credentials = new CredentialStore('runtime-token');
    const credential = credentials.createDesktopRelayCredential({
      acpPath: '/workspaces/w/acp',
      sessionId: 'session-1',
    });

    expect(credential).toBeDefined();
    expect(credentials.verify(credential!, { kind: 'primary' })).toBe(false);
    expect(
      credentials.consumeDesktopRelayCredential(
        credential!,
        '/workspaces/w/acp',
      ),
    ).toEqual({ acpPath: '/workspaces/w/acp', sessionId: 'session-1' });
    expect(
      credentials.consumeDesktopRelayCredential(
        credential!,
        '/workspaces/w/acp',
      ),
    ).toBeUndefined();
  });

  // 【補足】ACP パスが一致しない状態で使われた場合も、その時点で認証情報は消費（無効化）されること。
  // その後、正しいパスで使っても undefined になる。推測による総当たりや、漏れた値の使い回しを防ぐため。
  it('consumes a desktop relay credential when the ACP path does not match', () => {
    const credentials = new CredentialStore();
    const credential = credentials.createDesktopRelayCredential({
      acpPath: '/acp',
      sessionId: 'session-1',
    })!;

    expect(
      credentials.consumeDesktopRelayCredential(
        credential,
        '/workspaces/w/acp',
      ),
    ).toBeUndefined();
    expect(
      credentials.consumeDesktopRelayCredential(credential, '/acp'),
    ).toBeUndefined();
  });

  // 【補足】Date.now を偽装して作成から 120 秒 + 1ms 後にし、有効期限（2 分）切れで消費できないことを確認する。
  it('expires a desktop relay credential after two minutes', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const credentials = new CredentialStore();
    const credential = credentials.createDesktopRelayCredential({
      acpPath: '/acp',
      sessionId: 'session-1',
    })!;
    now.mockReturnValue(121_001);

    expect(
      credentials.consumeDesktopRelayCredential(credential, '/acp'),
    ).toBeUndefined();
    now.mockRestore();
  });

  it('passes through when --require-auth is on (global bearerAuth handles enforcement)', () => {
    // `requireAuth: true` is paired with a mandatory token at boot, so
    // the global bearer middleware has already 401'd unauthenticated
    // requests before they reach the gate. The gate is a no-op here.
    // `requireAuth: true` は起動時に必須トークンと組み合わされるので、グローバルな Bearer ミドルウェアが
    // 未認証リクエストをゲートに届く前に 401 で弾いている。ここでのゲートは何もしない。
    const res = invokeGatedRoute(
      { tokenConfigured: true, requireAuth: true },
      { strict: true },
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
    expect(res.body).toBeUndefined();
  });

  // 【補足】トークンが設定されていれば、strict ルートでもゲートは素通し（認証はグローバルな bearerAuth が担当）。
  it('passes through when a token is configured (global bearerAuth handles enforcement)', () => {
    const res = invokeGatedRoute(
      { tokenConfigured: true, requireAuth: false },
      { strict: true },
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
  });

  it('passes through on loopback no-token default for non-strict routes', () => {
    // Backward-compat anchor: existing mutation routes (Wave 1-2) opt
    // in to the gate without `strict`, and must continue to serve
    // unauthenticated callers under the loopback developer default.
    // 後方互換性の確認: 既存の変更系ルート（Wave 1-2）は `strict` なしでゲートを使っており、
    // ループバックの開発者向け既定設定では、未認証の呼び出し元にも引き続き応答しなければならない。
    const res = invokeGatedRoute(
      { tokenConfigured: false, requireAuth: false },
      // `strict` omitted = false
      // `strict` を省略した場合は false として扱われる
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
  });

  // 【補足】トークンなしでも信頼済みループバックモード（trustedLoopbackMode: true）なら strict ルートを通すこと。
  // 自分のマシン上だけで使う開発者が、トークン設定なしでファイル編集などの API を使えるようにするため。
  it('allows strict routes on the trusted tokenless primary listener', () => {
    const res = invokeGatedRoute(
      {
        tokenConfigured: false,
        requireAuth: false,
        trustedLoopbackMode: true,
      },
      { strict: true },
    );
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
  });

  // 【補足】トークンなし・信頼済みモードでもない場合、strict ルートは 401 token_required で拒否すること。
  // エラーメッセージが具体的な対処法（環境変数 QWEN_SERVER_TOKEN か --token）を案内することも確認する。
  it('refuses strict routes with token_required when trusted mode is omitted', () => {
    const res = invokeGatedRoute(
      { tokenConfigured: false, requireAuth: false },
      { strict: true },
    );
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(401);
    expect((res.body as { code?: string }).code).toBe('token_required');
    // The error message must point operators at all three remediation
    // paths, not just one. Test for keyword presence rather than
    // exact text so future copy edits don't churn the assertion.
    // エラーメッセージは、1 つだけでなくすべての対処方法を運用者に示さなければならない。将来の文言修正で
    // アサーションが頻繁に壊れないよう、完全一致ではなくキーワードの有無で確認する。
    // 【注意: 実装との差異】コメントは「3 つの対処法」とあるが、下で確認しているのは QWEN_SERVER_TOKEN と --token の
    // 2 つだけ（--require-auth は意図的に除外、下のコメント参照）。
    const body = res.body as { error?: string };
    expect(body.error).toMatch(/QWEN_SERVER_TOKEN/);
    expect(body.error).toMatch(/--token/);
    // `--require-auth` is intentionally NOT named here as a remediation:
    // setting it without a token is itself a boot-error path (see
    // `run-qwen-serve.ts`). The error must point operators at fixes that
    // work standalone.
    // `--require-auth` は意図的に対処法として挙げない: トークンなしでそれを設定すると、それ自体が起動エラーになる
    // （`run-qwen-serve.ts` 参照）。エラーメッセージは、単独で効果のある対処法を示さなければならない。
    expect(body.error).not.toMatch(/--require-auth/);
  });

  // 【補足】requireAuth: true だがトークンが無い（本来は起動時に弾かれる異常な組み合わせ）場合、
  // trustedLoopbackMode: true が渡されていても信頼済みとはみなさず、fail-closed（安全側に倒して拒否）すること。
  it('does not treat requireAuth without a token as proof of authentication', () => {
    const res = invokeGatedRoute(
      {
        tokenConfigured: false,
        requireAuth: true,
        trustedLoopbackMode: true,
      },
      { strict: true },
    );
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(401);
    expect((res.body as { code?: string }).code).toBe('token_required');
  });

  // 【補足】tagListener でサーバーに「local-control リスナー」の印を付け、そこから来たリクエストは
  // 信頼済みループバックモードでも運用者権限（operator authority）を持たないことを確認する。
  // local-control は LAN 越しの他端末から届きうるので、トークンなしで信頼してはいけない。
  it('does not grant trusted-loopback authority to the Local Control listener', () => {
    const server = createServer();
    tagListener(server, {
      kind: 'local-control',
      authority: '192.168.1.10:4170',
      origin: 'http://192.168.1.10:4170',
    });
    const req = {
      headers: {},
      socket: { server },
    } as unknown as Request;

    expect(requestHasOperatorAuthority(req, true)).toBe(false);
    const res = invokeGatedRoute(
      {
        tokenConfigured: false,
        requireAuth: false,
        trustedLoopbackMode: true,
      },
      { strict: true },
      req as unknown as Parameters<typeof invokeGate>[1],
    );
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(401);
  });

  // 【補足】本番と同じ順序（bearerAuth → createMutationGate）でミドルウェアを連結し、local-control リスナー上で
  // 正しいペアリングトークンを持つリクエストなら、トークン未設定のデーモンでも strict ルートを通過することを確認する。
  // bearerAuth が認証成功をリクエストに記録し、ゲートがそれを見て通す、という連携の検証。
  it('allows a verified pairing request through a strict route on a tokenless daemon', () => {
    const credentials = new CredentialStore();
    credentials.addPairingToken('pair', 'pairing-token');
    const server = createServer();
    tagListener(server, {
      kind: 'local-control',
      authority: '192.168.1.10:4170',
      origin: 'http://192.168.1.10:4170',
    });
    const req = {
      headers: { authorization: 'Bearer pairing-token' },
      socket: { server },
    } as unknown as Request;
    const response = {} as Response;
    response.status = (() => response) as Response['status'];
    response.json = (() => response) as Response['json'];
    let nextCalled = false;

    bearerAuth(credentials)(req, response, () => {
      createMutationGate({ tokenConfigured: false, requireAuth: false })({
        strict: true,
      })(req, response, () => {
        nextCalled = true;
      });
    });

    expect(nextCalled).toBe(true);
  });

  it('returns the same passthrough handler instance across calls when global auth is on (allocation discipline)', () => {
    // The factory caches the no-op when `tokenConfigured`
    // so a route table with N mutation routes doesn't allocate N
    // identical closures. Not a behavioral guarantee for callers, but
    // useful as a regression anchor — if a future change makes the
    // factory return a fresh closure per call, this test will surface
    // the change so reviewers can confirm the allocation cost is
    // intentional.
    // `tokenConfigured` のとき、ファクトリーは何もしないハンドラーをキャッシュするので、N 個の変更系ルートを持つ
    // ルート表でも同一のクロージャを N 個生成しない。呼び出し元への動作保証ではないが、回帰の目印として役立つ:
    // 将来ファクトリーが呼び出しごとに新しいクロージャを返すよう変わったら、このテストがそれを表面化させ、
    // レビュアーがそのメモリ確保コストが意図的なものか確認できる。
    // 【補足】toBe は参照の同一性（Java の ==）を比較する。
    const gate = createMutationGate({
      tokenConfigured: true,
      requireAuth: false,
    });
    const a = gate();
    const b = gate({ strict: true });
    expect(a).toBe(b);
  });

  it('caches both handlers for the non-trusted tokenless branch (allocation symmetry, PR #4236 review #3254467193)', () => {
    // Symmetric to the test above but for the non-trusted tokenless branch:
    // with N strict routes in a route table, the denier must be cached so we
    // don't allocate N identical 401 closures. Identity
    // checks anchor the cache; non-strict and strict gates yield
    // distinct singletons (one passthrough, one denier).
    // 上のテストと対になる、信頼されていないトークンなしの分岐の確認: ルート表に strict ルートが N 個あっても、
    // 拒否ハンドラーはキャッシュされ、同一の 401 クロージャを N 個生成してはならない。同一性の確認でキャッシュを
    // 固定する。非 strict と strict のゲートはそれぞれ別のシングルトン（素通し用と拒否用）になる。
    const gate = createMutationGate({
      tokenConfigured: false,
      requireAuth: false,
    });
    const passA = gate();
    const passB = gate({ strict: false });
    const strictA = gate({ strict: true });
    const strictB = gate({ strict: true });
    expect(passA).toBe(passB);
    expect(strictA).toBe(strictB);
    // And the two singletons must be distinct — otherwise the gate
    // would degenerate to a single shape and lose the "strict gates
    // refuse" property.
    // そして 2 つのシングルトンは別物でなければならない。そうでないとゲートが 1 種類に退化し、
    // 「strict ゲートは拒否する」という性質が失われる。
    expect(passA).not.toBe(strictA);
  });
});

// 【補足】ここから CORS 許可リスト（`--allow-origin`）関連のテスト。
// AllowOriginResult / invokeAllowOrigin は invokeGate と同様の偽装ヘルパーだが、HTTP メソッドを指定でき、
// preflight 応答で呼ばれる res.end() も記録する（ended）。
interface AllowOriginResult {
  status?: number;
  body?: unknown;
  headers: Map<string, string>;
  nextCalled: boolean;
  ended: boolean;
}

function invokeAllowOrigin(
  handler: RequestHandler,
  req: {
    method?: string;
    headers?: Record<string, string | undefined>;
  } = {},
): AllowOriginResult {
  let status: number | undefined;
  let body: unknown;
  let nextCalled = false;
  let ended = false;
  const headers = new Map<string, string>();
  const response = {} as Response;
  response.status = ((code: number): Response => {
    status = code;
    return response;
  }) as Response['status'];
  response.json = ((payload: unknown): Response => {
    body = payload;
    return response;
  }) as Response['json'];
  response.setHeader = ((name: string, value: string | number): Response => {
    headers.set(name.toLowerCase(), String(value));
    return response;
  }) as Response['setHeader'];
  response.end = ((): Response => {
    ended = true;
    return response;
  }) as Response['end'];
  const next: NextFunction = () => {
    nextCalled = true;
  };
  handler(
    {
      method: req.method ?? 'GET',
      headers: req.headers ?? {},
    } as unknown as Request,
    response,
    next,
  );
  return { status, body, headers, nextCalled, ended };
}

describe('parseAllowOriginPatterns (T2.4 #4514)', () => {
  // 【補足】parseAllowOriginPatterns は `--allow-origin` の値を { allowAny（`*` 指定）, origins（正規化済み集合）,
  // loopbackPortWildcards } に変換する。以下は受け付ける形式と拒否する形式を 1 つずつ確認する。
  // 方針は「正規形（URL.origin と完全一致する文字列）だけを受け付け、曖昧な入力は自動補正せず起動エラーにする」。
  it('parses an empty list to an empty allowlist with no wildcard', () => {
    const out = parseAllowOriginPatterns([]);
    expect(out.allowAny).toBe(false);
    expect(out.origins.size).toBe(0);
  });

  it('rejects mixed-case host in the input (URL.origin normalizes, so the round-trip fails)', () => {
    // Documents the strict-by-intent rejection: operators must write
    // the canonical (lowercased) origin. Auto-normalizing would
    // silently accept ambiguous input — explicit failure is clearer.
    // 意図的に厳格な拒否であることを記録する: 運用者は正規形（小文字）のオリジンを書かなければならない。
    // 自動で正規化すると曖昧な入力を黙って受け入れてしまう。明示的に失敗させる方が分かりやすい。
    expect(() => parseAllowOriginPatterns(['http://Localhost:3000'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('accepts a clean canonical origin and stores it lowercased', () => {
    const out = parseAllowOriginPatterns(['http://localhost:3000']);
    expect(out.allowAny).toBe(false);
    expect(out.origins.has('http://localhost:3000')).toBe(true);
  });

  it('accepts a browser-extension opaque-origin scheme (chrome-extension://<id>)', () => {
    // `chrome-extension://` gets an opaque `null` origin from the URL spec, so
    // the canonical origin is rebuilt from scheme+host — this is what lets the
    // extension's origin open the daemon WS reverse channel (issue #5626).
    // `chrome-extension://` は URL 仕様上、不透明な（opaque）`null` オリジンになるので、正規のオリジンを
    // スキーム + ホストから組み立て直している。これにより拡張機能のオリジンがデーモンの WebSocket 逆方向チャネルを
    // 開けるようになる（issue #5626）。
    const out = parseAllowOriginPatterns([
      'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk',
    ]);
    expect(out.allowAny).toBe(false);
    expect(
      out.origins.has('chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk'),
    ).toBe(true);
  });

  // 【補足】拡張機能オリジンでも、末尾スラッシュ付きは正規形でないため拒否すること。
  it('still rejects a trailing slash on an extension origin', () => {
    expect(() =>
      parseAllowOriginPatterns([
        'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk/',
      ]),
    ).toThrow(InvalidAllowOriginPatternError);
  });

  it('accepts the `*` literal and sets allowAny', () => {
    const out = parseAllowOriginPatterns(['*']);
    expect(out.allowAny).toBe(true);
    expect(out.origins.size).toBe(0);
  });

  it('accepts a mix of `*` and concrete origins', () => {
    const out = parseAllowOriginPatterns(['*', 'https://app.example.com']);
    expect(out.allowAny).toBe(true);
    expect(out.origins.has('https://app.example.com')).toBe(true);
  });

  it('rejects trailing slash — operators must write the canonical origin', () => {
    expect(() => parseAllowOriginPatterns(['http://localhost:3000/'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('rejects path components — origins do not carry paths', () => {
    expect(() =>
      parseAllowOriginPatterns(['https://app.example.com/foo']),
    ).toThrow(InvalidAllowOriginPatternError);
  });

  // 【補足】`user:pass@` を含むものは、許可リストがケイパビリティ情報として外部に公開される際に
  // 認証情報が漏れるため拒否する。
  it('rejects userinfo — leaks credentials in capability metadata', () => {
    expect(() =>
      parseAllowOriginPatterns(['http://user:pass@example.com']),
    ).toThrow(InvalidAllowOriginPatternError);
  });

  it('rejects values that are not parseable URLs', () => {
    expect(() => parseAllowOriginPatterns(['not-a-url'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  it('rejects URLs with empty hostname (http://:3000)', () => {
    // Defensive lock against a future Node URL-parser change that
    // accepts the no-host form. Today it throws `Invalid URL`, which
    // the parser-error branch in `parseAllowOriginPatterns` catches.
    // 将来 Node の URL パーサーがホストなしの形式を受け付けるよう変わった場合に備えた防御的な固定。
    // 現在は `Invalid URL` を投げ、`parseAllowOriginPatterns` のパースエラー分岐がそれを捕捉する。
    expect(() => parseAllowOriginPatterns(['http://:3000'])).toThrow(
      InvalidAllowOriginPatternError,
    );
  });

  // 【補足】複数指定のうち不正なものがあれば、そのパターン文字列を pattern プロパティとメッセージに含めて投げること。
  // 運用者がどの値を直せばよいか分かるようにするため。
  it('throws on the first malformed entry, naming it for the operator', () => {
    try {
      parseAllowOriginPatterns(['http://localhost:3000', 'http://broken/']);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidAllowOriginPatternError);
      const e = err as InvalidAllowOriginPatternError;
      expect(e.pattern).toBe('http://broken/');
      expect(e.message).toContain('http://broken/');
    }
  });
});

// 【補足】`http://127.0.0.1:*` のような「ループバックホストの任意ポート」指定のテスト。
// ローカル開発サーバー（Vite 等）はポートが毎回変わりうるため、ループバックに限ってポートのワイルドカードを許す。
// 非ループバックホストへのワイルドカードは、外部サイトを広く許可してしまうので拒否する。
describe('loopback port wildcard', () => {
  it('parses a loopback port wildcard separately from exact origins', () => {
    const out = parseAllowOriginPatterns(['http://127.0.0.1:*']);
    expect(out.allowAny).toBe(false);
    expect(out.origins.size).toBe(0);
    expect(out.loopbackPortWildcards).toEqual([
      { protocol: 'http:', hostname: '127.0.0.1' },
    ]);
  });

  it('accepts https and IPv6 loopback spellings', () => {
    const out = parseAllowOriginPatterns([
      'https://[::1]:*',
      'http://localhost:*',
    ]);
    expect(out.loopbackPortWildcards).toEqual([
      { protocol: 'https:', hostname: '[::1]' },
      { protocol: 'http:', hostname: 'localhost' },
    ]);
  });

  it('rejects a port wildcard on a non-loopback host', () => {
    expect(() =>
      parseAllowOriginPatterns(['https://app.example.com:*']),
    ).toThrow(/only supported for loopback hosts/);
  });

  it('rejects a port wildcard that also names a port', () => {
    expect(() => parseAllowOriginPatterns(['http://127.0.0.1:3000:*'])).toThrow(
      /do not name one/,
    );
  });

  it('rejects a non-http(s) port wildcard', () => {
    expect(() => parseAllowOriginPatterns(['ftp://127.0.0.1:*'])).toThrow(
      /only supported for http and https/,
    );
  });

  // 【補足】findNonLoopbackHttpOrigin は「リモート（非ループバック）の HTTP(S) オリジンが許可リストにあるか」を探し、
  // あれば起動時の警告などに使われる。ループバックのポートワイルドカードはリモート扱いしないこと。
  it('does not classify a loopback port wildcard as a remote origin', () => {
    expect(
      findNonLoopbackHttpOrigin(
        parseAllowOriginPatterns(['http://127.0.0.1:*']),
      ),
    ).toBeUndefined();
  });

  // 【補足】`http://127.0.0.1:*` は 127.0.0.1 の任意ポート（http）にはマッチし preflight に 204 を返すが、
  // ホスト名違い（localhost）、スキーム違い（https）、別ホスト、`null` オリジンにはマッチせず 403 になること。
  it('matches any port on the configured scheme and host only', () => {
    const middleware = allowOriginCors(
      parseAllowOriginPatterns(['http://127.0.0.1:*']),
    );
    for (const origin of [
      'http://127.0.0.1:54321',
      'http://127.0.0.1:1',
      'http://127.0.0.1:80',
    ]) {
      const res = invokeAllowOrigin(middleware, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'GET',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    }
    for (const origin of [
      'http://localhost:54321',
      'https://127.0.0.1:54321',
      'http://192.0.2.1:54321',
      'null',
    ]) {
      const res = invokeAllowOrigin(middleware, {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'GET',
        },
      });
      expect(res.status).toBe(403);
    }
  });

  // 【補足】実行中に許可リストを差し替えられる MutableOriginAllowlist でもワイルドカードが効くこと。
  it('honors the wildcard through MutableOriginAllowlist', () => {
    const allowlist = new MutableOriginAllowlist(
      parseAllowOriginPatterns(['http://127.0.0.1:*']),
    );
    expect(allowlist.allows('http://127.0.0.1:54321')).toBe(true);
    expect(allowlist.allows('http://localhost:54321')).toBe(false);
  });

  // 【補足】IPv6（[::1]）や localhost のワイルドカードは、指定したホスト表記・スキームと完全一致する場合のみ許可する。
  // 同じループバックでも 127.0.0.1 と localhost と [::1] は別オリジンとして扱われる（ブラウザも別扱いするため）。
  it('matches the configured loopback host exactly, including IPv6', () => {
    const ipv6 = allowOriginCors(parseAllowOriginPatterns(['https://[::1]:*']));
    expect(
      invokeAllowOrigin(ipv6, {
        method: 'GET',
        headers: { origin: 'https://[::1]:54321' },
      }).nextCalled,
    ).toBe(true);
    expect(
      invokeAllowOrigin(ipv6, {
        method: 'GET',
        headers: { origin: 'http://[::1]:54321' },
      }).status,
    ).toBe(403);
    expect(
      invokeAllowOrigin(ipv6, {
        method: 'GET',
        headers: { origin: 'https://127.0.0.1:54321' },
      }).status,
    ).toBe(403);

    const localhost = allowOriginCors(
      parseAllowOriginPatterns(['http://localhost:*']),
    );
    expect(
      invokeAllowOrigin(localhost, {
        method: 'GET',
        headers: { origin: 'http://localhost:1234' },
      }).nextCalled,
    ).toBe(true);
    expect(
      invokeAllowOrigin(localhost, {
        method: 'GET',
        headers: { origin: 'http://127.0.0.1:1234' },
      }).status,
    ).toBe(403);
  });
});

describe('findNonLoopbackHttpOrigin', () => {
  // 【補足】localhost、127.0.0.0/8 内のアドレス、IPv6 ループバック、ブラウザ拡張はいずれもリモートとみなさないこと。
  it.each([
    'http://localhost:3000',
    'http://127.0.0.2:3000',
    'https://[::1]:3000',
    'chrome-extension://idkijaaipeeinemigojbjkmfmabokbdk',
  ])('does not classify %s as a remote browser origin', (origin) => {
    expect(
      findNonLoopbackHttpOrigin(parseAllowOriginPatterns([origin])),
    ).toBeUndefined();
  });

  // 【補足】複数ある場合は、指定順で最初の非ループバックオリジンを返すこと。
  it('returns the first non-loopback HTTP(S) origin', () => {
    expect(
      findNonLoopbackHttpOrigin(
        parseAllowOriginPatterns([
          'http://localhost:3000',
          'https://app.example.com',
          'http://192.0.2.1:4170',
        ]),
      ),
    ).toBe('https://app.example.com');
  });
});

describe('allowOriginCors (T2.4 #4514)', () => {
  // 【補足】具体的なオリジン 1 件だけを許可するミドルウェアと、`*`（全許可）のミドルウェアを用意する。
  const middleware = allowOriginCors(
    parseAllowOriginPatterns(['http://localhost:3000']),
  );
  const wildcardMiddleware = allowOriginCors(parseAllowOriginPatterns(['*']));

  // 【補足】Origin ヘッダーが無いリクエストはブラウザ以外（CLI や SDK）からのものなので、CORS の対象外として
  // ヘッダーを一切付けずに素通しすること。認証は別のミドルウェア（bearerAuth）が担う。
  it('passes through requests with no Origin header (CLI / SDK callers)', () => {
    const res = invokeAllowOrigin(middleware, {});
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
    expect(res.headers.size).toBe(0);
  });

  // 【補足】許可されたオリジンには CORS 応答ヘッダー一式を付けて次へ進めること:
  // - Access-Control-Allow-Origin: リクエストのオリジンをそのまま返す
  // - Allow-Methods / Allow-Headers: Authorization や独自ヘッダー（X-Qwen-Event-Epoch）、If-None-Match を許可
  // - Max-Age 86400: preflight 結果を 1 日キャッシュさせる
  // - Expose-Headers: ブラウザの JS から読めるようにする応答ヘッダー（Retry-After や SSE ストリーム ID）
  it('matches an allowlisted origin, sets CORS headers, and calls next()', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.nextCalled).toBe(true);
    expect(res.status).toBeUndefined();
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:3000',
    );
    expect(res.headers.get('vary')).toBe('Origin');
    expect(res.headers.get('access-control-allow-methods')).toMatch(/GET/);
    expect(res.headers.get('access-control-allow-methods')).toMatch(/PUT/);
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /Authorization/,
    );
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /X-Qwen-Event-Epoch/,
    );
    expect(res.headers.get('access-control-allow-headers')).toMatch(
      /If-None-Match/,
    );
    expect(res.headers.get('access-control-max-age')).toBe('86400');
    expect(res.headers.get('access-control-expose-headers')).toBe(
      'Retry-After, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id',
    );
  });

  // 【補足】preflight（Access-Control-Request-Method 付きの OPTIONS）は、後続のルートに渡さずこの場で 204 を返して終えること。
  it('short-circuits OPTIONS preflight with 204 + CORS headers (no chain continuation)', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
      },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.ended).toBe(true);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:3000',
    );
  });

  // 【補足】Access-Control-Request-Method が無い OPTIONS は preflight ではない通常の OPTIONS なので、
  // CORS ヘッダーを付けた上で後続のルートに処理を任せること。
  it('lets plain OPTIONS requests continue after setting CORS headers', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.nextCalled).toBe(true);
    expect(res.ended).toBe(false);
    expect(res.status).toBeUndefined();
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:3000',
    );
  });

  // 【補足】オリジンのスキーム・ホストは大文字小文字を区別しない（RFC 6454）ので、大文字で来ても一致とみなすこと。
  it('matches case-insensitively on scheme/host (RFC 6454 §4)', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'HTTP://LOCALHOST:3000' },
    });
    expect(res.nextCalled).toBe(true);
    // Echo the request's origin verbatim — browser caches use it as a
    // key paired with `Vary: Origin`, so we must echo the exact value
    // the client sent, not a normalized form.
    // リクエストのオリジンを一字一句そのまま返す。ブラウザのキャッシュは `Vary: Origin` と組み合わせて
    // それをキーに使うので、正規化した形ではなく、クライアントが送った値そのものを返さなければならない。
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'HTTP://LOCALHOST:3000',
    );
  });

  // 【補足】許可リストに無いオリジンは、denyBrowserOriginCors と同じ形式の 403 応答で拒否すること。
  it('rejects unmatched origins with the same 403 envelope as denyBrowserOriginCors', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(403);
    expect((res.body as { error?: string }).error).toBe(
      'Request denied by CORS policy',
    );
    // No CORS response headers leak on the reject path — the browser
    // would have nothing to do with them anyway (it's about to block
    // the response), but emitting them would advertise the allowlist
    // size indirectly through header presence.
    // 拒否の経路では CORS 応答ヘッダーを一切漏らさない。ブラウザはどのみち応答をブロックするので使い道はないが、
    // 出力するとヘッダーの有無から許可リストの規模を間接的に知らせてしまう。
    expect(res.headers.has('access-control-allow-origin')).toBe(false);
  });

  // 【補足】`*` 指定時も `Access-Control-Allow-Origin: *` ではなく、リクエストのオリジンをそのまま返すこと。
  // 【推測】Authorization ヘッダー付きの要求では、ブラウザがワイルドカード `*` の応答を受け付けない場合があるため。
  it('`*` admits any origin and echoes the request value', () => {
    const res = invokeAllowOrigin(wildcardMiddleware, {
      method: 'GET',
      headers: { origin: 'https://anywhere.example.com' },
    });
    expect(res.nextCalled).toBe(true);
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://anywhere.example.com',
    );
  });

  it('`Origin: null` (sandboxed iframes, file:// docs) is rejected even under `*`', () => {
    // Defense against a sandboxed-iframe attack: a malicious page can
    // spawn an `<iframe sandbox>` that gets `Origin: null`; echoing
    // `Access-Control-Allow-Origin: null` under `*` would let the
    // iframe's fetch read responses without any cross-origin defense
    // from the operator's allowlist. Explicit drop, not next().
    // サンドボックス化 iframe 攻撃への防御: 悪意あるページは `Origin: null` になる `<iframe sandbox>` を作れる。
    // `*` 指定下で `Access-Control-Allow-Origin: null` を返すと、その iframe の fetch が、運用者の許可リストによる
    // クロスオリジン防御を受けずに応答を読めてしまう。next() ではなく明示的に拒否する。
    const res = invokeAllowOrigin(wildcardMiddleware, {
      method: 'GET',
      headers: { origin: 'null' },
    });
    expect(res.nextCalled).toBe(false);
    expect(res.status).toBe(403);
    expect((res.body as { error?: string }).error).toBe(
      'Request denied by CORS policy',
    );
    expect(res.headers.has('access-control-allow-origin')).toBe(false);
  });

  // 【補足】拒否時にも `Vary: Origin` を付けること。付けないと中間キャッシュ（プロキシ等）が、あるオリジン向けの
  // 403 を、許可されている別のオリジンにも返してしまう恐れがある。
  it('reject path sets `Vary: Origin` so intermediary caches do not serve a stale 403 to a different origin', () => {
    const res = invokeAllowOrigin(middleware, {
      method: 'GET',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('vary')).toBe('Origin');
  });
});
