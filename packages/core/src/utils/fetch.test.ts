/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as dns } from 'node:dns';
import * as undici from 'undici';
import * as runtimeFetchOptions from './runtimeFetchOptions.js';

// 【補足】このファイルの役割: fetch.ts の単体テスト。fetchWithPolicy は Qwen Code が外部 URL を取得する
// 共通の HTTP 取得関数で、packages/core/src/tools/web-fetch.ts（LLM が使う WebFetch ツール）、
// providers/model-discovery.ts（モデル一覧取得）、omni/download.ts などから呼ばれる。次の安全策を検証する:
// - SSRF（Server-Side Request Forgery）対策: networkPolicy: 'public' では、プライベート IP・ループバック・
//   クラウドのメタデータ用アドレス（169.254.169.254 等）への接続を拒否し、DNS の解決結果を固定（pin）して
//   DNS リバインディング（一度目は公開 IP、二度目は内部 IP を返す攻撃）を防ぐ
// - リダイレクト: 同一ホストのみ追従し、別ホストへのリダイレクトは追従せず呼び出し側へ報告する
// - サイズ上限（maxBytes）・タイムアウト・中断（AbortSignal）・一時的エラー時の 1 回だけの再試行
// - エラー分類（isConnectionLevelError: https で失敗したとき http へフォールバックしてよい接続段階のエラーか）と
//   ユーザー向けのトラブルシューティング文言（formatFetchErrorForUser）
// 多くのテストは globalThis.fetch を差し替えて実通信を行わない。

// 【補足】undici（Node.js 組み込み fetch の実装ライブラリ）をモック化する:
// - fetch は globalThis.fetch に委譲させ、テストごとに差し替えた偽の fetch が使われるようにする
// - Agent（接続を管理するディスパッチャー）はサブクラス化し、コンストラクタに渡されたオプションを
//   agentOptions スパイに記録する（DNS 固定用の lookup や TLS 検証設定が渡されたかを後で検査するため）
// vi.hoisted で作った値は、巻き上げられる vi.mock のファクトリ内から参照できる。
const agentOptions = vi.hoisted(() => vi.fn());
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof undici>();
  return {
    ...actual,
    fetch: vi.fn((...args: Parameters<typeof fetch>) =>
      globalThis.fetch(...args),
    ),
    Agent: class extends actual.Agent {
      constructor(options?: undici.Agent.Options) {
        super(options);
        agentOptions(options);
      }
    },
  };
});
import {
  CONNECTION_LEVEL_ERROR_CODES,
  FetchError,
  fetchWithPolicy,
  formatFetchErrorForUser,
  isConnectionLevelError,
  isPermittedRedirect,
  isPrivateHost,
  type FetchPolicyOptions,
} from './fetch.js';

/** undici's `fetch failed` TypeError whose `cause` carries a Node `code`. （undici が投げる `fetch failed` の TypeError を再現する。`cause` が Node の `code` を持つ。） */
function fetchFailed(causeMessage: string, code: string): Error {
  const err = new TypeError('fetch failed') as TypeError & { cause?: unknown };
  err.cause = Object.assign(new Error(causeMessage), { code });
  return err;
}

const makeTlsError = () =>
  fetchFailed(
    'unable to verify the first certificate',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  );

const redirect = (status: number, location: string) =>
  new Response(null, { status, headers: { location } });

/** Fetches, asserts a `response` result and narrows it for the checks after. （取得を行い、結果が `response` 種別であることを検証し、後続のチェック用に型を絞り込む。） */
// 【補足】fetchWithPolicy の戻り値は kind で区別されるユニオン型（'response' | 'cross-host-redirect'）。
// `if (result.kind !== 'response') throw` により、以降 TypeScript は result を response 型として扱える（型の絞り込み）。
async function fetchResponse(url: string, options: FetchPolicyOptions) {
  const result = await fetchWithPolicy(url, options);
  expect(result.kind).toBe('response');
  if (result.kind !== 'response') throw new Error(`got ${result.kind}`);
  return result;
}

/** Stubs fetch to answer its n-th call with `respond(n)`; returns a counter. （fetch をスタブ化し、n 回目の呼び出しに `respond(n)` で応答させる。戻り値は呼び出し回数を返す関数。） */
function stubByCall(respond: (call: number) => Response): () => number {
  let calls = 0;
  globalThis.fetch = vi.fn(async () => respond(++calls)) as typeof fetch;
  return () => calls;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

// 【補足】networkPolicy: 'public'（インターネット上の公開ホストのみ許可）の SSRF 対策テスト。
// LLM がプロンプトインジェクション等で社内ネットワークやクラウドのメタデータ API を取得させられるのを防ぐ。
describe('public fetch policy', () => {
  const options: FetchPolicyOptions = {
    networkPolicy: 'public',
    timeoutMs: 5_000,
    maxBytes: 1024,
    maxRedirects: 3,
  };

  beforeEach(() => {
    agentOptions.mockClear();
    vi.mocked(undici.fetch).mockClear();
    globalThis.fetch = vi
      .fn()
      .mockImplementation(async () => new Response('docs'));
  });

  afterEach(() => vi.restoreAllMocks());

  // 【補足】接続前に拒否される URL: 平文の http、URL 内の認証情報、ループバック、リンクローカル
  // （クラウドのメタデータ 169.254.169.254）、キャリアグレード NAT 帯（100.64/10）、IPv6 ループバック、
  // IPv4 射影 IPv6 アドレス（::ffff:7f00:1 = 127.0.0.1）。fetch が一度も呼ばれないことも確認する。
  it.each([
    'http://example.com',
    'https://user:secret@example.com',
    'https://127.0.0.1',
    'https://169.254.169.254',
    'https://100.100.100.200',
    'https://[::1]',
    'https://[::ffff:7f00:1]',
  ])('refuses %s before opening a connection', async (url) => {
    await expect(fetchWithPolicy(url, options)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  // 【補足】DNS が公開 IP とプライベート IP を混ぜて返した場合も拒否する（どれか 1 つでも危険なら不可）。
  // `as never` はモックの戻り値の型合わせのためのキャスト（テスト都合）。
  it('refuses mixed public/private DNS answers', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ] as never);
    await expect(
      fetchWithPolicy('https://example.com', options),
    ).rejects.toThrow('blocked address');
    expect(fetch).not.toHaveBeenCalled();
  });

  // 【補足】Bun などでは undici の Agent（DNS 固定用ディスパッチャー）を強制できないため、
  // 安全策が効かない状態で通信するより、'require Node.js' エラーで拒否する。
  it('refuses runtimes that cannot enforce the pinned dispatcher', async () => {
    vi.spyOn(runtimeFetchOptions, 'detectRuntime').mockReturnValue('bun');
    await expect(fetchWithPolicy('https://8.8.8.8', options)).rejects.toThrow(
      'require Node.js',
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(agentOptions).not.toHaveBeenCalled();
  });

  // 【補足】DNS リバインディング対策: 1 回目の DNS は公開 IP、2 回目以降は 127.0.0.1 を返すように設定し、
  // リダイレクト後や 429 による再試行前に DNS を引き直して危険なアドレスを検出することを確認する。
  // リダイレクトの場合は 'blocked address' で reject、再試行の場合は再試行を行わず最初の 429 応答を返す
  // （どちらも fetch は 1 回だけ）。
  it.each(['redirect', 'retry'])(
    'rechecks DNS after a %s and refuses rebinding',
    async (mode) => {
      const lookup = vi
        .spyOn(dns, 'lookup')
        .mockResolvedValueOnce([
          { address: '93.184.216.34', family: 4 },
        ] as never)
        .mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
      vi.mocked(fetch).mockResolvedValueOnce(
        mode === 'redirect'
          ? redirect(302, '/next')
          : new Response(null, { status: 429 }),
      );
      if (mode === 'redirect')
        await expect(
          fetchWithPolicy('https://example.com', options),
        ).rejects.toThrow('blocked address');
      else
        expect(
          (await fetchWithPolicy('https://example.com', options)).kind,
        ).toBe('response');
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】DNS 固定の仕組みの検証:
  // 1. 事前に検査済みの IP（93.184.216.34）だけを返す lookup 関数と、TLS 証明書検証あり
  //    （rejectUnauthorized: true）の設定で専用の undici Agent が作られる
  // 2. その lookup を呼ぶと DNS を引き直さず固定 IP を返す（dns.lookup は最初の 1 回のみ）
  // 3. 本文を読み終えたら Agent は close される（接続・ソケットのリーク防止）
  it('pins DNS in a dedicated TLS-verified dispatcher and closes it after the body', async () => {
    const lookup = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const response = await fetchResponse('https://example.com/docs', options);
    expect(response.body.toString()).toBe('docs');
    expect(undici.fetch).toHaveBeenCalledTimes(1);
    expect(agentOptions).toHaveBeenCalledWith({
      connect: { lookup: expect.any(Function), rejectUnauthorized: true },
    });
    const pinnedLookup = agentOptions.mock.calls[0][0]!.connect as {
      lookup: NonNullable<import('node:net').LookupFunction>;
    };
    const resolved = vi.fn();
    pinnedLookup.lookup('example.com', {}, resolved);
    expect(resolved).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    expect(lookup).toHaveBeenCalledTimes(1);
    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit & {
      dispatcher: undici.Agent;
    };
    expect(init.dispatcher).toBeInstanceOf(undici.Agent);
    expect(init.dispatcher.closed).toBe(true);
  });

  // 【補足】別ホスト（ここでは内部アドレス）へのリダイレクトは追従せず、kind: 'cross-host-redirect' として返す。
  // 呼び出し側（web-fetch.ts）がユーザーや LLM に「リダイレクト先を改めて取得するか」を委ねるため。
  it('does not follow a cross-host redirect', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      redirect(302, 'https://127.0.0.1/private'),
    );
    expect(
      await fetchWithPolicy('https://8.8.8.8/docs', options),
    ).toMatchObject({
      kind: 'cross-host-redirect',
      redirectUrl: 'https://127.0.0.1/private',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// 【補足】formatFetchErrorForUser は fetch の失敗をユーザー向けメッセージに整形する。TLS エラー（社内プロキシの
// 自己署名証明書など）やネットワークエラーには「Troubleshooting:」として、接続確認・--proxy・
// NODE_EXTRA_CA_CERTS（追加の CA 証明書）・--insecure（証明書検証の無効化）の案内を付ける。
// 検証がすでに無効化されている（QWEN_TLS_INSECURE 等）場合は --insecure を勧めない。
// 環境変数を書き換えるので、テスト前に削除し、テスト後に元の値へ戻している。
describe('formatFetchErrorForUser', () => {
  const saved = {
    QWEN_TLS_INSECURE: process.env['QWEN_TLS_INSECURE'],
    NODE_TLS_REJECT_UNAUTHORIZED: process.env['NODE_TLS_REJECT_UNAUTHORIZED'],
  };

  beforeEach(() => {
    delete process.env['QWEN_TLS_INSECURE'];
    delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('includes troubleshooting hints for TLS errors', () => {
    const message = formatFetchErrorForUser(makeTlsError(), {
      url: 'https://chat.qwen.ai',
    });

    expect(message).toContain('fetch failed');
    expect(message).toContain('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
    expect(message).toContain('Troubleshooting:');
    expect(message).toContain('Confirm you can reach https://chat.qwen.ai');
    expect(message).toContain('--proxy');
    expect(message).toContain('NODE_EXTRA_CA_CERTS');
    expect(message).toContain('--insecure');
  });

  it('omits the --insecure hint when verification is already disabled', () => {
    process.env['QWEN_TLS_INSECURE'] = '1';
    const message = formatFetchErrorForUser(makeTlsError());

    expect(message).toContain('already disabled');
    expect(message).not.toContain('NODE_EXTRA_CA_CERTS');
    expect(message).not.toContain('pass `--insecure`');
  });

  it('includes troubleshooting hints for network codes', () => {
    const fetchError = new FetchError(
      'Request timed out after 100ms',
      'ETIMEDOUT',
    );
    const message = formatFetchErrorForUser(fetchError, {
      url: 'https://example.com',
    });

    expect(message).toContain('Request timed out after 100ms');
    expect(message).toContain('Troubleshooting:');
    expect(message).toContain('Confirm you can reach https://example.com');
    expect(message).toContain('--proxy');
    expect(message).not.toContain('NODE_EXTRA_CA_CERTS');
  });

  it('does not include troubleshooting for non-fetch errors', () => {
    expect(formatFetchErrorForUser(new Error('boom'))).toBe('boom');
  });
});

describe('isConnectionLevelError', () => {
  // The exact expected membership of CONNECTION_LEVEL_ERROR_CODES (fetch.ts).
  // One list drives both the per-code cases below and the membership pin, so
  // dropping a member reddens a named case and adding one reddens the pin.
  //
  // 日本語
  // CONNECTION_LEVEL_ERROR_CODES（fetch.ts）に含まれるべき要素の正確な一覧。1 つのリストで
  // 下のコードごとのケースと「要素の固定（pin）」テストの両方を駆動するので、要素を削除すると
  // 名前付きのケースが失敗し、要素を追加すると固定テストが失敗する。
  const EXPECTED_CONNECTION_LEVEL_CODES = [
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EPROTO',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ];

  it('pins the exact membership of CONNECTION_LEVEL_ERROR_CODES', () => {
    // Widening direction: every member is an https→http downgrade trigger in
    // tools/web-fetch.ts, so an addition — a mid-transfer code, or a TLS code
    // added to TLS_ERROR_CODES only to widen the shouldShowTlsHint message —
    // must be a deliberate change to this list, not a silent one.
    //
    // 日本語
    // 拡大方向の歯止め: 要素はどれも tools/web-fetch.ts で https→http へのダウングレードの引き金になる。
    // そのため追加（転送途中のエラーコードや、shouldShowTlsHint のメッセージ対象を広げるためだけに
    // TLS_ERROR_CODES に足した TLS コードなど）は、気付かれないまま入るのではなく、このリストへの
    // 意図的な変更でなければならない。
    // 【補足】http へのフォールバックは平文通信になるので、対象を安易に広げるとセキュリティが下がる。
    expect([...CONNECTION_LEVEL_ERROR_CODES].sort()).toEqual(
      [...EXPECTED_CONNECTION_LEVEL_CODES].sort(),
    );
  });

  it.each(EXPECTED_CONNECTION_LEVEL_CODES)(
    'treats %s as connection-level (https upgrade may fall back to http)',
    (code) => {
      expect(
        isConnectionLevelError(new FetchError(`connect ${code}`, code)),
      ).toBe(true);
    },
  );

  // Two distinct exclusion classes, not one:
  // - Name resolution (ENOTFOUND, EAI_AGAIN) fails before any socket exists.
  //   The upgrade changes only the scheme, so the http fallback would
  //   re-resolve the same hostname and cannot succeed — a guaranteed-fail
  //   cleartext retry on every unresolvable host. EAI_AGAIN also already gets
  //   one retry inside fetchWithPolicy (RETRYABLE_ERROR_CODES).
  // - Mid-transfer failures on an already-established, healthy connection: a
  //   fallback would re-fetch a stalled-but-live https response over
  //   cleartext, doubling the worst-case wait for an ambiguous gain (same
  //   rationale as the ETIMEDOUT exclusion in fetch.ts).
  //
  // 日本語
  // 除外される理由は 1 種類ではなく 2 種類ある:
  // - 名前解決の失敗（ENOTFOUND、EAI_AGAIN）は、ソケットが作られる前に起きる。アップグレードで変わるのは
  //   スキームだけなので、http へのフォールバックは同じホスト名を再度解決するだけで成功しえない。つまり
  //   解決できないホストのたびに、必ず失敗する平文の再試行をすることになる。EAI_AGAIN はすでに
  //   fetchWithPolicy 内で 1 回再試行されている（RETRYABLE_ERROR_CODES）。
  // - すでに確立された正常な接続上での転送途中の失敗: フォールバックすると、止まっているが生きている
  //   https の応答を平文で取り直すことになり、得られるかどうか曖昧な利益のために最悪待ち時間が倍になる
  //   （fetch.ts で ETIMEDOUT を除外しているのと同じ理由）。
  it.each([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'EPIPE',
  ])('does not treat %s as connection-level', (code) => {
    expect(isConnectionLevelError(new FetchError(code, code))).toBe(false);
  });

  it('returns false for non-FetchError values and code-less FetchErrors', () => {
    expect(isConnectionLevelError(new Error('boom'))).toBe(false);
    expect(isConnectionLevelError(new FetchError('no code'))).toBe(false);
  });
});

// 【補足】isPermittedRedirect(元 URL, リダイレクト先) は自動で追従してよいリダイレクトかを判定する。
// 同一ホスト、または www. の有無だけが違うホストは許可。別ホスト・https→http のダウングレード・
// ポート違い・認証情報付き・不正な URL・127.0.0.1⇔localhost の書き換えは不許可。
describe('isPermittedRedirect', () => {
  it.each([
    ['https://example.com/a', 'https://example.com/b', true],
    ['https://example.com/a', 'https://www.example.com/a', true],
    ['https://www.example.com/a', 'https://example.com/a', true],
    ['https://example.com/a', 'https://other.example.org/a', false],
    ['https://example.com/a', 'http://example.com/a', false],
    ['https://example.com/a', 'https://example.com:8443/a', false],
    ['https://example.com/a', 'https://user:pw@example.com/a', false],
    ['https://example.com/a', 'not a url', false],
    ['http://127.0.0.1:8080/a', 'http://localhost:8080/a', false],
  ])('%s -> %s => %s', (original, redirect, expected) => {
    expect(isPermittedRedirect(original, redirect)).toBe(expected);
  });
});

describe('fetchWithPolicy', () => {
  const opts = { timeoutMs: 5000, maxBytes: 1000, maxRedirects: 3 };

  // 【補足】globalThis.fetch を、渡されたハンドラーで応答する偽物に差し替える。本物の fetch と同様に、
  // すでに中断済みの signal が渡されたら中断理由（signal.reason）で例外を投げる。
  // 【補足】networkPolicy を指定しないこの describe では DNS 固定の SSRF 対策を通らず、globalThis.fetch が直接使われる。
  function stubFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ): void {
    globalThis.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const signal = init?.signal;
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        return handler(url, init);
      },
    ) as typeof fetch;
  }

  it('returns the response body, status and final URL', async () => {
    stubFetch(
      () =>
        new Response('hello', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    );
    const result = await fetchResponse('https://example.com/x', opts);
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('text/plain');
    expect(result.body.toString()).toBe('hello');
    expect(result.finalUrl).toBe('https://example.com/x');
  });

  it('follows same-host redirects and reports the final URL', async () => {
    stubFetch((url) =>
      url.endsWith('/start')
        ? redirect(302, '/target')
        : new Response('landed', { status: 200 }),
    );
    const result = await fetchResponse('https://example.com/start', opts);
    expect(result.finalUrl).toBe('https://example.com/target');
    expect(result.body.toString()).toBe('landed');
  });

  it('wraps a malformed Location header in a FetchError', async () => {
    stubFetch(() => redirect(301, 'http://[invalid'));
    await expect(
      fetchWithPolicy('https://example.com/bad-redirect', opts),
    ).rejects.toThrow(/malformed Location header/);
  });

  it('surfaces cross-host redirects without following them', async () => {
    stubFetch(() => redirect(301, 'https://other.example.org/t'));
    const result = await fetchWithPolicy('https://example.com/start', opts);
    expect(result).toEqual({
      kind: 'cross-host-redirect',
      originalUrl: 'https://example.com/start',
      redirectUrl: 'https://other.example.org/t',
      status: 301,
    });
  });

  it('errors after exceeding the redirect hop limit', async () => {
    let n = 0;
    stubFetch(() => redirect(302, `/hop-${n++}`));
    await expect(
      fetchWithPolicy('https://example.com/start', opts),
    ).rejects.toThrow(/Too many redirects/);
  });

  // 【補足】サイズ上限（maxBytes）の 2 段構え: Content-Length ヘッダーで事前に分かれば本文を読む前に拒否し、
  // ヘッダーがない場合はストリームで読みながら累計が上限を超えた時点で拒否する（巨大な応答でメモリを使い果たさないため）。
  it('rejects oversized responses via Content-Length before reading', async () => {
    stubFetch(
      () =>
        new Response('irrelevant', {
          status: 200,
          headers: { 'content-length': '999999' },
        }),
    );
    await expect(
      fetchWithPolicy('https://example.com/big', opts),
    ).rejects.toThrow(/Response too large/);
  });

  it('rejects oversized responses while streaming when no Content-Length', async () => {
    const chunk = new Uint8Array(600).fill(120);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk); // 1200 > maxBytes 1000 （累計 1200 バイトが上限 1000 を超える）
        controller.close();
      },
    });
    stubFetch(() => new Response(body, { status: 200 }));
    await expect(
      fetchWithPolicy('https://example.com/big-stream', opts),
    ).rejects.toThrow(/exceeded the 1000-byte limit while streaming/);
  });

  it('propagates caller aborts', async () => {
    const controller = new AbortController();
    controller.abort(new Error('user cancelled'));
    stubFetch(() => new Response('never', { status: 200 }));
    await expect(
      fetchWithPolicy('https://example.com/x', {
        ...opts,
        signal: controller.signal,
      }),
    ).rejects.toThrow('user cancelled');
  });

  it('returns a non-2xx status without buffering its body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      // No data and never closes: a body that would stall a reader until the
      // timeout. The non-2xx path must cancel it, not read it.
      // （データがなく閉じることもない本文: 読み手をタイムアウトまで止めてしまう。
      // 2xx 以外の経路ではこれを読まずにキャンセルしなければならない。）
      pull() {},
      cancel() {
        cancelled = true;
      },
    });
    stubFetch(
      () =>
        new Response(body, {
          status: 500,
          statusText: 'Internal Server Error',
        }),
    );
    const result = await fetchResponse('https://example.com/boom', opts);
    expect(result.status).toBe(500);
    expect(result.statusText).toBe('Internal Server Error');
    expect(result.body.length).toBe(0);
    expect(cancelled).toBe(true);
  });

  // 【補足】API 呼び出し用のオプション（retryTransient: false = 再試行しない、readErrorBody: true = エラー時も本文を読む）
  // では、403/429 の本文（業務的なエラー内容）と Retry-After ヘッダーを保持し、リクエストを再送しない。
  // 次のテストでは、エラー本文が上限を超えても、ステータス（403）だけは失わずに返すことを確認する。
  it.each([403, 429])(
    'preserves API %s business bodies and Retry-After without replaying the request',
    async (status) => {
      const body = JSON.stringify({
        error: 'access_denied',
        error_description: 'Backend message',
      });
      stubFetch(
        () => new Response(body, { status, headers: { 'Retry-After': '30' } }),
      );
      const result = await fetchResponse('https://example.com/models', {
        ...opts,
        retryTransient: false,
        readErrorBody: true,
      });
      expect(result).toMatchObject({ status, retryAfter: '30' });
      expect(result.body.toString()).toBe(body);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])(
    'retains API permission status when an error body exceeds its limit (declared=%s)',
    async (declared) => {
      stubFetch(
        () =>
          new Response('x'.repeat(5000), {
            status: 403,
            ...(declared ? { headers: { 'Content-Length': '5000' } } : {}),
          }),
      );
      const result = await fetchResponse('https://example.com/models', {
        ...opts,
        retryTransient: false,
        readErrorBody: true,
      });
      expect(result.status).toBe(403);
      expect(result.body.length).toBe(0);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it('reports the status of an oversized error page, not a size error', async () => {
    // A 404 whose body exceeds maxBytes must surface as 404, not EMSGSIZE:
    // the status is what the caller acts on, and the body is discarded.
    // （本文が maxBytes を超える 404 は、EMSGSIZE（サイズエラー）ではなく 404 として返さなければならない:
    // 呼び出し側が判断に使うのはステータスであり、本文は捨てられるので。）
    stubFetch(
      () =>
        new Response('x'.repeat(5000), {
          status: 404,
          statusText: 'Not Found',
          headers: { 'content-length': '5000' },
        }),
    );
    const result = await fetchResponse('https://example.com/missing', opts);
    expect(result.status).toBe(404);
    expect(result.body.length).toBe(0);
  });
});

// 【補足】再試行の方針: 403 / 429（一時的なブロック・レート制限）と一時的なネットワークエラー
// （ECONNRESET、EAI_AGAIN）は 1 回だけ再試行する。再試行も失敗したら元の応答を返す。
// 404 のような決定的なステータスや、証明書エラーのような非一時的エラーは再試行しない（無駄なため）。
describe('fetchWithPolicy retry', () => {
  const opts = { timeoutMs: 10_000, maxBytes: 1000, maxRedirects: 3 };

  it.each([
    [403, 'blocked', 'https://example.com/flaky'],
    [429, 'rate limited', 'https://example.com/limited'],
  ])(
    'retries once on %s and returns the successful second response',
    async (status, body, url) => {
      const calls = stubByCall((call) =>
        call === 1
          ? new Response(body, { status })
          : new Response('recovered', { status: 200 }),
      );

      const result = await fetchResponse(url, opts);
      expect(calls()).toBe(2);
      expect(result.status).toBe(200);
      expect(result.body.toString()).toBe('recovered');
    },
  );

  it('returns the original 403 when the retry also fails', async () => {
    const calls = stubByCall(() => new Response('blocked', { status: 403 }));

    const result = await fetchWithPolicy('https://example.com/blocked', opts);
    expect(calls()).toBe(2);
    if (result.kind === 'response') expect(result.status).toBe(403);
  });

  it.each(['ECONNRESET', 'EAI_AGAIN'])(
    'retries once on transient network errors (%s)',
    async (code) => {
      const calls = stubByCall((call) => {
        if (call === 1) throw fetchFailed('transient failure', code);
        return new Response('ok', { status: 200 });
      });

      const result = await fetchWithPolicy('https://example.com/reset', opts);
      expect(calls()).toBe(2);
      if (result.kind === 'response') expect(result.status).toBe(200);
    },
  );

  it('does not retry deterministic statuses like 404', async () => {
    const calls = stubByCall(() => new Response('nope', { status: 404 }));

    const result = await fetchWithPolicy('https://example.com/missing', opts);
    expect(calls()).toBe(1);
    if (result.kind === 'response') expect(result.status).toBe(404);
  });

  it('does not retry non-transient network errors', async () => {
    const calls = stubByCall(() => {
      throw fetchFailed('cert invalid', 'CERT_HAS_EXPIRED');
    });

    await expect(
      fetchWithPolicy('https://example.com/tls', opts),
    ).rejects.toThrow('fetch failed');
    expect(calls()).toBe(1);
  });
});

// 【補足】再試行の前には待ち時間（500ms）がある。その待機中にユーザーが中断したり全体のタイムアウトが
// 来たりした場合は、元の 403 を返すのではなく、中断/タイムアウトのエラーを優先して伝える
// （ユーザーのキャンセルが「403 エラー」と誤表示されないようにするため）。
describe('fetchWithPolicy retry abort handling', () => {
  const opts = { timeoutMs: 10_000, maxBytes: 1000, maxRedirects: 3 };

  it('retries once on undici socket errors (UND_ERR_SOCKET)', async () => {
    const calls = stubByCall((call) => {
      if (call === 1) throw fetchFailed('other side closed', 'UND_ERR_SOCKET');
      return new Response('ok', { status: 200 });
    });

    const result = await fetchWithPolicy('https://example.com/reset', opts);
    expect(calls()).toBe(2);
    if (result.kind === 'response') expect(result.status).toBe(200);
  });

  it('propagates caller abort over the original 403 during the retry window', async () => {
    const controller = new AbortController();
    const calls = stubByCall(() => new Response('blocked', { status: 403 }));
    setTimeout(() => controller.abort(new Error('user cancelled')), 100);

    await expect(
      fetchWithPolicy('https://example.com/blocked', {
        ...opts,
        signal: controller.signal,
      }),
    ).rejects.toThrow('user cancelled');
    expect(calls()).toBe(1);
  });

  it('propagates timeout over the original 403 during the retry window', async () => {
    stubByCall(() => new Response('blocked', { status: 403 }));

    // 200ms budget expires inside the 500ms retry delay.
    // （200ms の制限時間は、500ms の再試行待機の途中で尽きる。）
    await expect(
      fetchWithPolicy('https://example.com/blocked', {
        ...opts,
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/timed out after 200ms/);
  });
});

describe('fetchWithPolicy multi-address (AggregateError) classification', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const opts = { timeoutMs: 5000, maxBytes: 1000, maxRedirects: 3 };

  // Mirrors Node's NodeAggregateError (lib/internal/errors.js): an exhausted
  // dual-stack connect rejects with `TypeError: fetch failed` whose cause is
  // an AggregateError carrying every per-address attempt, and whose top-level
  // `code` is only the FIRST attempted address's code — so reading that one
  // code makes the classification attempt-order dependent (issue #12720).
  //
  // 日本語
  // Node の NodeAggregateError（lib/internal/errors.js）を再現する: デュアルスタック（IPv4/IPv6）の接続試行が
  // すべて失敗すると `TypeError: fetch failed` で reject され、その cause はアドレスごとの試行をすべて持つ
  // AggregateError になる。トップレベルの `code` は「最初に」試したアドレスのコードだけなので、その 1 つの
  // コードだけを読むと、分類結果が試行順序に依存してしまう（issue #12720）。
  function makeDualStackFetchError(codes: string[]): TypeError {
    const attempts = codes.map((code) =>
      Object.assign(new Error(`connect ${code} 203.0.113.1:443`), { code }),
    );
    const aggregate = new AggregateError(
      attempts,
      'connect failed',
    ) as AggregateError & { code?: string };
    aggregate.code = codes[0];
    return new TypeError('fetch failed', { cause: aggregate });
  }

  // 【補足】fetch が指定のエラーを投げるようにして fetchWithPolicy を呼び、FetchError に変換されたことを確認した上で
  // isConnectionLevelError の判定結果を返すテスト用ヘルパー。
  // `.then(成功時, 失敗時)` で、reject されたエラーを値として受け取っている（成功したらテスト失敗）。
  async function classifyFetchFailure(thrown: Error): Promise<boolean> {
    globalThis.fetch = vi.fn(async () => {
      throw thrown;
    }) as typeof fetch;
    const error = await fetchWithPolicy('https://example.com/x', opts).then(
      () => {
        throw new Error('expected fetchWithPolicy to reject');
      },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FetchError);
    return isConnectionLevelError(error);
  }

  // ENETUNREACH is the issue's scenario; ECONNREFUSED is the same defect with
  // a code already whitelisted before #12705 (maskable on main today).
  // （ENETUNREACH は issue で報告されたシナリオ。ECONNREFUSED は #12705 以前から許可リストにあったコードでの
  // 同じ不具合（現在の main でも隠れてしまいうる）。いずれの試行順序でも connection-level と判定されること。）
  it.each(['ENETUNREACH', 'ECONNREFUSED'])(
    'classifies a whitelisted %s attempt as connection-level in either attempt order',
    async (code) => {
      await expect(
        classifyFetchFailure(makeDualStackFetchError(['ETIMEDOUT', code])),
      ).resolves.toBe(true);
      await expect(
        classifyFetchFailure(makeDualStackFetchError([code, 'ETIMEDOUT'])),
      ).resolves.toBe(true);
    },
  );

  it('unwraps per-attempt TypeError wrappers (undici retry shape)', async () => {
    // The same shape as errors.test.ts's AggregateError case: members carry
    // their code one `.cause` deeper, so the aggregate's own top-level code
    // is undefined and even first-match classification found nothing.
    // （errors.test.ts の AggregateError のケースと同じ形: 各要素はコードを `.cause` の 1 段深いところに持つので、
    // AggregateError 自身のトップレベルの code は undefined になり、最初の一致で分類する方式でも何も見つからなかった。）
    const wrapAttempt = (code: string) =>
      new TypeError('fetch failed', {
        cause: Object.assign(new Error(`connect ${code}`), { code }),
      });
    const aggregate = new AggregateError([
      wrapAttempt('ETIMEDOUT'),
      wrapAttempt('ENETUNREACH'),
    ]);
    await expect(
      classifyFetchFailure(new TypeError('fetch failed', { cause: aggregate })),
    ).resolves.toBe(true);
  });

  it('stays non-connection-level when no attempt is whitelisted', async () => {
    // ETIMEDOUT remains deliberately excluded at the per-attempt level.
    // （ETIMEDOUT は試行ごとのレベルでも意図的に除外されたままである。）
    await expect(
      classifyFetchFailure(makeDualStackFetchError(['ETIMEDOUT', 'ETIMEDOUT'])),
    ).resolves.toBe(false);
    await expect(
      classifyFetchFailure(makeDualStackFetchError(['ETIMEDOUT', 'ENOTFOUND'])),
    ).resolves.toBe(false);
  });

  it('keeps the single-error path unchanged', async () => {
    const refused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    });
    await expect(classifyFetchFailure(refused)).resolves.toBe(true);

    const timedOut = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ETIMEDOUT'), {
        code: 'ETIMEDOUT',
      }),
    });
    await expect(classifyFetchFailure(timedOut)).resolves.toBe(false);
  });
});

// 【補足】isPrivateHost は URL のホストがプライベート/内部ネットワークかを判定する。
// web-fetch.ts は公開ホストの http URL を https に自動アップグレードするが、内部ホストは https に
// 対応していないことが多いのでアップグレードしない。IPv4 のプライベート帯・ループバック・リンクローカル・
// CGNAT（100.64.0.0/10）、localhost・.internal・.local・ドットなしのホスト名、IPv6 のループバック・
// リンクローカル（fe80::/10）・ULA（fc00::/7）・IPv4 射影アドレスを網羅的に確認する。
describe('isPrivateHost', () => {
  it.each([
    // Private/internal — never https-upgraded
    // （プライベート/内部 — https へのアップグレードは決して行わない）
    ['http://10.0.0.5/x', true],
    ['http://192.168.1.1/x', true],
    ['http://172.16.0.1/x', true],
    ['http://127.0.0.1:8080/x', true],
    ['http://localhost:3000/x', true],
    ['http://app.localhost/x', true],
    ['http://host.docker.internal:9000/x', true],
    ['http://intranet/wiki', true],
    ['http://dev.internal/x', true],
    ['http://nas.local/x', true],
    ['http://169.254.169.254/latest/meta-data', true],
    ['http://100.64.0.1/x', true],
    ['http://100.127.255.255/x', true],
    ['http://0.0.0.0/x', true],
    ['http://[::]/x', true],
    ['http://[::1]/x', true],
    ['http://[::ffff:127.0.0.1]/x', true],
    ['http://[::ffff:7f00:1]/x', true],
    ['http://[::ffff:c0a8:101]/x', true],
    ['http://[fe80::1]/x', true],
    ['http://[fe9f::1]/x', true],
    ['http://[fc00::1]/x', true],
    ['http://[fd00::1]/x', true],
    ['http://[fdff::1]/x', true],
    // Public — eligible for the https upgrade
    // （公開 — https へのアップグレード対象。100.128.0.1 や 169.253.1.1 は各プライベート帯のすぐ外側の境界値）
    ['http://example.com/x', false],
    ['http://93.184.216.34/x', false],
    ['http://100.128.0.1/x', false],
    ['http://169.253.1.1/x', false],
    ['http://[2606:4700:4700::1111]/x', false],
    ['http://[::ffff:5db8:d822]/x', false],
  ])('%s → private=%s', (url, expected) => {
    expect(isPrivateHost(url)).toBe(expected);
  });
});

// 【補足】同一ホスト内のリダイレクト（GitHub のリポジトリ名変更による /old → /new など）は最後まで追従し、
// 最終 URL を返すことを確認する。
describe('fetchWithPolicy same-host redirects', () => {
  const opts = { timeoutMs: 5000, maxBytes: 1000, maxRedirects: 3 };

  it('follows same-host redirects to completion', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
      input.toString().endsWith('/QwenLM/old')
        ? redirect(302, '/QwenLM/new')
        : new Response('landed', { status: 200 }),
    ) as typeof fetch;

    const result = await fetchResponse('https://github.com/QwenLM/old', opts);
    expect(result.finalUrl).toBe('https://github.com/QwenLM/new');
    expect(result.body.toString()).toBe('landed');
  });
});
