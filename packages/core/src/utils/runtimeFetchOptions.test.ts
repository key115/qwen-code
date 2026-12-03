/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
} from 'vitest';

// 【補足】このファイルの役割: runtimeFetchOptions.ts の単体テスト。
// runtimeFetchOptions.ts は LLM プロバイダー SDK（OpenAI / Anthropic / Gemini）に渡す fetch と
// undici の Dispatcher（接続プール・プロキシ・タイムアウト・TLS 設定を持つ HTTP 送信の実体）を組み立てるモジュールで、
// openaiContentGenerator/provider/default.ts、anthropicContentGenerator.ts、config/config.ts などから使われる。
// 検証の観点:
//   1. buildRuntimeFetchOptions: プロキシ有無で Agent / EnvHttpProxyAgent を使い分け、タイムアウトを無効化すること、
//      作成失敗時のプロバイダー別フォールバック値とログ出力
//   2. Dispatcher のキャッシュ共有（getOrCreateSharedDispatcher / getOrCreateMcpDispatcher）
//   3. TLS 検証の無効化（QWEN_TLS_INSECURE / NODE_TLS_REJECT_UNAUTHORIZED）
//   4. エラーメッセージからのプロキシ認証情報の伏せ字化（redactProxyCredentials / redactProxyError）
// undici 本体はモックに置き換え、渡されたオプションを options プロパティに保存するだけのクラスにしている
// （実際の通信は行わず「どんな設定で作られたか」を検査するため）。実通信での NO_PROXY 検証は
// runtime-fetch-options.no-proxy.test.ts にある。

// Hoist mockWarn and mockConsoleError so they're available to both the vi.mock and test cases
// mockWarn と mockConsoleError を巻き上げ（hoist）て、vi.mock とテストケースの両方から使えるようにする
const { mockWarn, mockConsoleError } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
  mockConsoleError: vi.fn(),
}));

// 【補足】デバッグロガーをモックにし、warn の呼び出し内容（失敗ログ・伏せ字化）をテストで検査できるようにする。
vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    warn: mockWarn,
    error: vi.fn(),
    info: vi.fn(),
  }),
  mockWarn,
}));

const { mockUndiciFetch } = vi.hoisted(() => ({
  mockUndiciFetch: vi.fn(),
}));

// 【補足】undici をモックに差し替える。Agent / EnvHttpProxyAgent は受け取ったオプションを保持するだけ。
// 'http://invalid-proxy' のときだけ、認証情報入りのメッセージで例外を投げ、失敗経路と伏せ字化を検証できるようにしている。
vi.mock('undici', () => {
  class MockAgent {
    options: UndiciOptions;
    constructor(options: UndiciOptions) {
      this.options = options;
    }
  }

  class MockEnvHttpProxyAgent {
    options: UndiciOptions;
    constructor(options: UndiciOptions) {
      this.options = options;
      const httpProxy = (options as { httpProxy?: string }).httpProxy || '';
      // Simulate failure for specifically invalid proxy URLs
      // Note: Real EnvHttpProxyAgent accepts credential URLs — only syntactically invalid URIs fail
      // 特定の不正なプロキシ URL のときだけ失敗を模擬する。
      // 注: 本物の EnvHttpProxyAgent は認証情報付きの URL を受け付ける — 失敗するのは構文的に不正な URI だけである
      if (httpProxy === 'http://invalid-proxy') {
        throw new Error('Invalid proxy URL: http://user:secret@proxy.local');
      }
    }
  }

  return {
    Agent: MockAgent,
    EnvHttpProxyAgent: MockEnvHttpProxyAgent,
    fetch: mockUndiciFetch,
  };
});

import {
  buildRuntimeFetchOptions,
  extractHostnameFromProxyUrl,
  getOrCreateMcpDispatcher,
  getOrCreateSharedDispatcher,
  isTlsVerificationDisabled,
  preloadRuntimeFetchModule,
  redactProxyCredentials,
  redactProxyError,
  resetDispatcherCache,
  setResolvedProxyUrlForRuntimeFetch,
} from './runtimeFetchOptions.js';

type UndiciOptions = Record<string, unknown>;

// The sync option builders require undici to be preloaded (issue #7264);
// vi.mock('undici') intercepts the dynamic import, so this loads the mock.
//
// 日本語
// 同期版のオプション構築関数は、undici が事前に読み込まれていることを要求する（issue #7264）。
// vi.mock('undici') が動的 import を横取りするので、ここで読み込まれるのはモックである。
beforeAll(async () => {
  await preloadRuntimeFetchModule();
});

// 【補足】以下は戻り値から Dispatcher のオプションや fetch を取り出すための小さなヘルパー群。
// 戻り値の型がプロバイダーごとに異なるため、unknown から型アサーションで取り出している。
type DispatcherResult = {
  fetchOptions?: { dispatcher?: { options?: UndiciOptions } };
};
const getDispatcherOptions = (result: unknown): UndiciOptions | undefined =>
  (result as DispatcherResult).fetchOptions?.dispatcher?.options;
const fetchOf = (result: unknown) => (result as { fetch?: unknown }).fetch;
const containing = (text: string) => expect.stringContaining(text);

describe('buildRuntimeFetchOptions (node runtime)', () => {
  beforeEach(() => {
    resetDispatcherCache();
    mockWarn.mockClear();
    mockConsoleError.mockClear();
    vi.spyOn(console, 'error').mockImplementation(mockConsoleError);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Asserts the result carries fetchOptions and returns its dispatcher options.
  // 結果が fetchOptions を持つことを検証し、その Dispatcher のオプションを返す。
  const dispatcherOptionsOf = (result: object | undefined) => {
    expect(result).toBeDefined();
    expect(result && 'fetchOptions' in result).toBe(true);
    return getDispatcherOptions(result);
  };
  // 【補足】headersTimeout / bodyTimeout が 0 ＝ タイムアウト無効。LLM の応答は思考やストリーミングで
  // 長時間かかることがあるため、undici 既定の 300 秒で切れないようにしている（タイムアウトは SDK 側で管理）。
  const noProxyTimeouts = {
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: 60_000,
  };
  const proxiedTimeouts = {
    httpProxy: 'http://proxy.local',
    httpsProxy: 'http://proxy.local',
    headersTimeout: 0,
    bodyTimeout: 0,
  };
  // A dispatcher failure logs once to the debug log and once to
  // console.error for production visibility.
  //
  // 日本語
  // Dispatcher の作成失敗は、デバッグログに 1 回、本番でも目に見えるよう console.error に 1 回記録される。
  const expectFailureLoggedOnce = () => {
    expect(mockWarn).toHaveBeenCalledOnce();
    expect(mockWarn).toHaveBeenCalledWith(
      containing('Failed to create proxy dispatcher'),
    );
    expect(mockConsoleError).toHaveBeenCalledOnce();
    expect(mockConsoleError).toHaveBeenCalledWith(
      containing('[RUNTIME_FETCH]'),
    );
  };

  // 【補足】プロキシ未設定時は、3 プロバイダーとも通常の Agent（タイムアウト無効）と同梱 undici の fetch を返すことを確認する。
  it('returns Agent with disabled timeouts for OpenAI when no proxy is set', () => {
    const result = buildRuntimeFetchOptions('openai');
    expect(dispatcherOptionsOf(result)).toMatchObject(noProxyTimeouts);
    expect(fetchOf(result)).toBe(mockUndiciFetch);
  });

  it('returns Agent with disabled timeouts for Anthropic when no proxy is set', () => {
    const result = buildRuntimeFetchOptions('anthropic');
    expect(dispatcherOptionsOf(result)).toMatchObject(noProxyTimeouts);
    expect(fetchOf(result)).toBe(mockUndiciFetch);
  });

  it('returns Agent with disabled timeouts for Gemini when no proxy is set', () => {
    const result = buildRuntimeFetchOptions('gemini');
    expect(dispatcherOptionsOf(result)).toMatchObject(noProxyTimeouts);
    expect(fetchOf(result)).toBe(mockUndiciFetch);
  });

  // 【補足】プロキシ設定時は EnvHttpProxyAgent（NO_PROXY を尊重するプロキシ対応 Dispatcher）を使うことを確認する。
  it('uses EnvHttpProxyAgent with disabled timeouts when proxy is set', () => {
    const result = buildRuntimeFetchOptions('openai', 'http://proxy.local');
    expect(dispatcherOptionsOf(result)).toMatchObject(proxiedTimeouts);
  });

  it('returns fetchOptions with EnvHttpProxyAgent for Anthropic with proxy', () => {
    const result = buildRuntimeFetchOptions('anthropic', 'http://proxy.local');
    expect(dispatcherOptionsOf(result)).toMatchObject(proxiedTimeouts);
  });

  it('returns fetchOptions with EnvHttpProxyAgent for Gemini with proxy', () => {
    const result = buildRuntimeFetchOptions('gemini', 'http://proxy.local');
    expect(dispatcherOptionsOf(result)).toMatchObject(proxiedTimeouts);
  });

  it('pins fetch to undici when proxy is set so dispatcher and fetch share a version', () => {
    // Regression for `invalid onError method`: Node's built-in fetch (newer
    // undici) cannot accept a dispatcher built from a different undici major.
    // The function must hand back the bundled undici's fetch alongside the
    // dispatcher.
    //
    // 日本語
    // `invalid onError method` の回帰テスト: Node 組み込みの fetch（より新しい undici）は、
    // メジャーバージョンが異なる undici で作った Dispatcher を受け付けられない。
    // そのため関数は Dispatcher と一緒に、同梱している undici の fetch を返さなければならない。
    const proxy = 'http://proxy.local';
    const openaiResult = buildRuntimeFetchOptions('openai', proxy);
    expect(fetchOf(openaiResult)).toBe(mockUndiciFetch);
    const anthropicResult = buildRuntimeFetchOptions('anthropic', proxy);
    expect(fetchOf(anthropicResult)).toBe(mockUndiciFetch);
    const geminiResult = buildRuntimeFetchOptions('gemini', proxy);
    expect(fetchOf(geminiResult)).toBe(mockUndiciFetch);
  });

  it('injects undiciFetch when no proxy is set', () => {
    // No-proxy path uses a bundled undici Agent with disabled timeouts,
    // so it also pins undiciFetch to avoid version-mismatch between the
    // bundled undici and Node.js built-in undici.
    //
    // 日本語
    // プロキシなしの経路でもタイムアウトを無効化した同梱 undici の Agent を使うので、
    // 同梱 undici と Node.js 組み込み undici のバージョン不一致を避けるため、こちらも undiciFetch に固定する。
    expect(fetchOf(buildRuntimeFetchOptions('openai'))).toBe(mockUndiciFetch);
    expect(fetchOf(buildRuntimeFetchOptions('anthropic'))).toBe(
      mockUndiciFetch,
    );
    expect(fetchOf(buildRuntimeFetchOptions('gemini'))).toBe(mockUndiciFetch);
  });

  it('returns undefined for OpenAI when dispatcher creation fails', () => {
    // Falls back to no dispatcher.
    // Dispatcher なしにフォールバックする。
    // 【補足】OpenAI SDK には undefined（オプション指定なし）、Anthropic/Gemini には空オブジェクト {} を返す
    // （実装側の NO_DISPATCHER_FALLBACK）。SDK ごとに「何も指定しない」の表し方が違うため。
    expect(
      buildRuntimeFetchOptions('openai', 'http://invalid-proxy'),
    ).toBeUndefined();
    expectFailureLoggedOnce();
  });

  it('returns empty object for Anthropic when dispatcher creation fails', () => {
    expect(
      buildRuntimeFetchOptions('anthropic', 'http://invalid-proxy'),
    ).toEqual({});
    expectFailureLoggedOnce();
  });

  it('returns empty object for Gemini when dispatcher creation fails', () => {
    expect(buildRuntimeFetchOptions('gemini', 'http://invalid-proxy')).toEqual(
      {},
    );
    expectFailureLoggedOnce();
  });

  it('redacts credentials from proxy URL in error message', () => {
    // http://invalid-proxy triggers dispatcher failure whose error message
    // contains credentials that should be redacted in both logs.
    //
    // 日本語
    // http://invalid-proxy は Dispatcher の作成失敗を引き起こし、そのエラーメッセージには
    // 認証情報が含まれる。それは両方のログで伏せ字（redact）にされなければならない。
    const result = buildRuntimeFetchOptions('openai', 'http://invalid-proxy');
    expect(result).toBeUndefined();
    for (const log of [mockWarn, mockConsoleError]) {
      expect(log).toHaveBeenCalledWith(containing('<redacted>'));
      expect(log).not.toHaveBeenCalledWith(containing('secret'));
    }
  });

  it('logs hostname (without credentials) in failure message', () => {
    buildRuntimeFetchOptions('openai', 'http://invalid-proxy');
    expect(mockWarn).toHaveBeenCalledWith(containing('invalid-proxy'));
    expect(mockWarn).not.toHaveBeenCalledWith(containing('secret'));
  });

  it('logs each failure separately (no deduplication)', () => {
    // Deduplication was removed to allow administrators to see each credential
    // change attempt's failure when debugging proxy issues
    //
    // 日本語
    // 重複排除は削除された。プロキシの問題をデバッグする際に、管理者が認証情報を変更した試行ごとの
    // 失敗を確認できるようにするためである。
    buildRuntimeFetchOptions('openai', 'http://invalid-proxy');
    buildRuntimeFetchOptions('openai', 'http://invalid-proxy');
    buildRuntimeFetchOptions('anthropic', 'http://invalid-proxy');
    expect(mockWarn).toHaveBeenCalledTimes(3);
    expect(mockConsoleError).toHaveBeenCalledTimes(3);
    expect(mockWarn).toHaveBeenNthCalledWith(1, containing('(first failure)'));
    expect(mockWarn).toHaveBeenNthCalledWith(2, containing('(failure #2)'));
    expect(mockWarn).toHaveBeenNthCalledWith(3, containing('(failure #3)'));
  });
});

// 【補足】同じプロキシ URL なら同じ Dispatcher を使い回す（接続プールを共有して TCP+TLS の再接続を減らす）ことを検証する。
// 事前接続（preconnect）と実際の SDK リクエストが同じインスタンスを使うことも確認している。
describe('getOrCreateSharedDispatcher', () => {
  beforeEach(() => {
    resetDispatcherCache();
    mockWarn.mockClear();
    mockConsoleError.mockClear();
  });

  it('returns the same instance for repeated calls with the same proxy', () => {
    const d1 = getOrCreateSharedDispatcher('http://proxy.local');
    const d2 = getOrCreateSharedDispatcher('http://proxy.local');
    expect(d1).toBe(d2);
  });

  it('returns different instances for different proxy URLs', () => {
    const d1 = getOrCreateSharedDispatcher('http://proxy.local');
    const d2 = getOrCreateSharedDispatcher('http://proxy.other');
    expect(d1).not.toBe(d2);
  });

  it('shares the same EnvHttpProxyAgent dispatcher with buildRuntimeFetchOptions when proxy is set', () => {
    const shared = getOrCreateSharedDispatcher('http://proxy.local');
    const result = buildRuntimeFetchOptions('openai', 'http://proxy.local');
    expect((result as DispatcherResult).fetchOptions?.dispatcher).toBe(shared);
  });
});

// 【補足】MCP サーバーとの HTTP 通信用 Dispatcher のテスト。Config を参照できない MCP の経路でも、
// setResolvedProxyUrlForRuntimeFetch() で記録された明示的プロキシ（--proxy / settings.proxy）が使われること、
// 記録が無ければ環境変数ベースの Dispatcher を使うこと、キャッシュリセットで記録も消えることを確認する。
describe('getOrCreateMcpDispatcher', () => {
  beforeEach(() => {
    resetDispatcherCache();
  });

  it('routes MCP traffic through the explicitly configured proxy dispatcher', () => {
    setResolvedProxyUrlForRuntimeFetch('http://proxy.example.com:8080');
    const dispatcher = getOrCreateMcpDispatcher(false);
    expect(dispatcher).toBe(
      getOrCreateSharedDispatcher('http://proxy.example.com:8080', false),
    );
  });

  it('falls back to a cached env-aware dispatcher when no explicit proxy is registered', () => {
    const d1 = getOrCreateMcpDispatcher(false);
    expect(d1).toBe(getOrCreateMcpDispatcher(false));
    expect(d1).not.toBe(
      getOrCreateSharedDispatcher('http://proxy.local', false),
    );
  });

  it('drops the registered explicit proxy when the dispatcher cache is reset', () => {
    setResolvedProxyUrlForRuntimeFetch('http://proxy.example.com:8080');
    resetDispatcherCache();
    const dispatcher = getOrCreateMcpDispatcher(false);
    expect(dispatcher).not.toBe(
      getOrCreateSharedDispatcher('http://proxy.example.com:8080', false),
    );
  });
});

// 【補足】社内の自己署名証明書のプロキシなどのために、TLS 証明書の検証を無効化するオプトアウトのテスト。
// QWEN_TLS_INSECURE（独自変数）と NODE_TLS_REJECT_UNAUTHORIZED=0（Node 標準）のどちらでも有効になり、
// 直接接続（connect）・プロキシ経由の接続先（requestTls）・プロキシ自体（proxyTls）すべてに rejectUnauthorized: false が設定される。
// 検証あり/なしの Dispatcher がキャッシュを共有しないことも重要（混ざると意図しない検証無効化が起きる）。
describe('TLS verification opt-out (insecure)', () => {
  const savedEnv = {
    QWEN_TLS_INSECURE: process.env['QWEN_TLS_INSECURE'],
    NODE_TLS_REJECT_UNAUTHORIZED: process.env['NODE_TLS_REJECT_UNAUTHORIZED'],
  };

  beforeEach(() => {
    resetDispatcherCache();
    delete process.env['QWEN_TLS_INSECURE'];
    delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const noProxyConnect = () =>
    getDispatcherOptions(buildRuntimeFetchOptions('openai'))?.['connect'];
  const noVerify = { rejectUnauthorized: false };

  it('does not set connect options on the no-proxy Agent by default', () => {
    expect(noProxyConnect()).toBeUndefined();
  });

  it('disables verification on the no-proxy Agent via QWEN_TLS_INSECURE', () => {
    process.env['QWEN_TLS_INSECURE'] = '1';
    expect(noProxyConnect()).toEqual(noVerify);
  });

  it('honors NODE_TLS_REJECT_UNAUTHORIZED=0 for parity', () => {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    expect(noProxyConnect()).toEqual(noVerify);
  });

  it('ignores falsy QWEN_TLS_INSECURE values', () => {
    process.env['QWEN_TLS_INSECURE'] = '0';
    expect(noProxyConnect()).toBeUndefined();
  });

  it('configures TLS opt-out for direct and proxied requests', () => {
    process.env['QWEN_TLS_INSECURE'] = '1';
    const { options } = getOrCreateSharedDispatcher(
      'http://proxy.local',
    ) as unknown as { options: UndiciOptions };
    expect(options['requestTls']).toEqual(noVerify);
    expect(options['proxyTls']).toEqual(noVerify);
    expect(options['connect']).toEqual(noVerify);
  });

  it('keeps secure and insecure dispatchers in separate cache entries', () => {
    const secure = getOrCreateSharedDispatcher('http://proxy.local');
    process.env['QWEN_TLS_INSECURE'] = '1';
    const insecure = getOrCreateSharedDispatcher('http://proxy.local');
    expect(secure).not.toBe(insecure);
  });

  // 【補足】真とみなす値（'1'/'true'/'yes'/'on'、大文字小文字・前後空白を無視）と、それ以外は偽になることを確認する。
  describe('isTlsVerificationDisabled', () => {
    it.each(['1', 'true', 'TRUE', 'Yes', 'on', '  1  '])(
      'treats QWEN_TLS_INSECURE=%j as enabled',
      (value) => {
        process.env['QWEN_TLS_INSECURE'] = value;
        expect(isTlsVerificationDisabled()).toBe(true);
      },
    );

    it.each(['0', 'false', 'no', 'off', '', 'enabled'])(
      'treats QWEN_TLS_INSECURE=%j as disabled',
      (value) => {
        process.env['QWEN_TLS_INSECURE'] = value;
        expect(isTlsVerificationDisabled()).toBe(false);
      },
    );

    it('honors NODE_TLS_REJECT_UNAUTHORIZED=0', () => {
      process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
      expect(isTlsVerificationDisabled()).toBe(true);
    });

    it('ignores NODE_TLS_REJECT_UNAUTHORIZED values other than "0"', () => {
      process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '1';
      expect(isTlsVerificationDisabled()).toBe(false);
    });

    it('returns false when neither variable is set', () => {
      expect(isTlsVerificationDisabled()).toBe(false);
    });
  });
});

// 【補足】エラーメッセージ中のプロキシ認証情報（user:pass@ や token@）を <redacted> に置き換える関数のテスト。
// 前半の it.each は「伏せ字にすべきケース」、後半は「メールアドレスや git@github.com のように伏せ字にしてはいけないケース」。
// 認証情報がログや画面に漏れるのを防ぎつつ、誤検出で無関係な情報を消さないバランスを検証している。
describe('redactProxyCredentials', () => {
  it.each([
    [
      'redacts credentials from a single proxy URL',
      'Failed to connect: http://user:secret@proxy.local',
      'Failed to connect: http://<redacted>@proxy.local',
    ],
    [
      'redacts every credential occurrence in a multi-URL error message',
      'Failed: http://a:b@p1; cause: http://c:d@p2',
      'Failed: http://<redacted>@p1; cause: http://<redacted>@p2',
    ],
    [
      'does not over-redact non-userinfo @ characters past the hostname',
      'http://user:pass@proxy.local/contact@example.com',
      'http://<redacted>@proxy.local/contact@example.com',
    ],
    [
      'redacts credentials in Node.js native error format (no scheme)',
      'connect ECONNREFUSED user:pass@proxy.local:8080',
      'connect ECONNREFUSED <redacted>@proxy.local:8080',
    ],
    [
      'redacts token-only credentials in Node.js native error format',
      'connect ECONNREFUSED token@proxy.local:8080',
      'connect ECONNREFUSED <redacted>@proxy.local:8080',
    ],
    [
      'redacts token-only credentials for localhost proxy endpoints',
      'connect ECONNREFUSED token@localhost:8080',
      'connect ECONNREFUSED <redacted>@localhost:8080',
    ],
    [
      'redacts token-only credentials for IP proxy endpoints',
      'connect ECONNREFUSED token@10.0.0.5:8080',
      'connect ECONNREFUSED <redacted>@10.0.0.5:8080',
    ],
    [
      'redacts token-only credentials for corporate proxy endpoints',
      'connect ECONNREFUSED token@gateway.corp.local:8080',
      'connect ECONNREFUSED <redacted>@gateway.corp.local:8080',
    ],
    [
      'redacts token-only credentials for public hosts in network error context',
      'connect ECONNREFUSED token@public.example.com:8080',
      'connect ECONNREFUSED <redacted>@public.example.com:8080',
    ],
    [
      'redacts bare credentials when the password contains colons',
      'connect ECONNREFUSED user:pass:word@proxy.local:8080',
      'connect ECONNREFUSED <redacted>@proxy.local:8080',
    ],
    [
      'preserves labels and delimiters around bare proxy credentials',
      'cause=(user:pass@proxy.local:8080)',
      'cause=(<redacted>@proxy.local:8080)',
    ],
  ])('%s', (_title, msg, redacted) => {
    expect(redactProxyCredentials(msg)).toBe(redacted);
  });

  it.each([
    [
      'preserves messages without proxy URLs unchanged',
      'Network timeout occurred',
    ],
    [
      'does not redact ordinary email addresses',
      'Contact support@example.com or set email=user@example.com',
    ],
    [
      'does not redact SSH-style host and port strings',
      'ssh failed for git@github.com:22',
    ],
    [
      'does not redact email-like strings followed by numeric suffixes',
      'see user@example.com:42 for line reference',
    ],
    [
      'does not redact email-like strings followed by larger line numbers',
      'see user@example.com:123 for line reference',
    ],
    [
      'does not redact email-like strings near ordinary request prose',
      'request mentions user@example.com:123 in prose',
    ],
    [
      'does not redact email-like strings near ordinary fetch prose',
      'fetch the owner from user@example.local:123',
    ],
  ])('%s', (_title, msg) => {
    expect(redactProxyCredentials(msg)).toBe(msg);
  });

  it('does not double-redact when both patterns are present', () => {
    const msg =
      'http://user:pass@proxy.local — cause: connect ECONNREFUSED user:pass@proxy.local:8080';
    const result = redactProxyCredentials(msg);
    expect(result).not.toContain('user');
    expect(result).not.toContain('pass');
    expect(result).toContain('proxy.local');
  });
});

// 【補足】文字列だけでなく Error オブジェクト全体（message・stack・cause・AggregateError.errors）を伏せ字化する関数のテスト。
// 基本は元のオブジェクトをその場で書き換えて同じ参照を返すが、message が読み取り専用で書き換えられない場合は
// プロトタイプ（クラス）を保ったクローンを返す。SDK のエラーが持つ status / code などのメタデータを失わないこと、
// 循環する cause で無限ループしないこと、DOMException（AbortError）の型を壊さないことも確認している。
describe('redactProxyError', () => {
  const TOKEN_MSG = 'connect ECONNREFUSED token@proxy.local:8080';
  const REDACTED_TOKEN_MSG = 'connect ECONNREFUSED <redacted>@proxy.local:8080';
  // 【補足】指定プロパティを書き込み不可・再定義不可にするヘルパー（Object.defineProperty で属性を指定）。
  const makeReadOnly = (target: object, key: string, value: unknown) =>
    Object.defineProperty(target, key, {
      value,
      writable: false,
      configurable: false,
    });

  it('redacts proxy credentials from Error message and stack in-place', () => {
    const error = new Error(TOKEN_MSG);
    error.stack = `Error: ${TOKEN_MSG}\n    at test`;

    expect(redactProxyError(error)).toBe(error);
    expect(error.message).toBe(REDACTED_TOKEN_MSG);
    expect(error.stack).toContain('<redacted>@proxy.local:8080');
    expect(error.stack).not.toContain('token@');
  });

  it('redacts proxy credentials from string errors', () => {
    expect(redactProxyError('407 via http://user:pass@proxy.local')).toBe(
      '407 via http://<redacted>@proxy.local',
    );
  });

  it('preserves SDK error metadata while redacting nested causes', () => {
    const cause = new Error('connect ECONNREFUSED token@localhost:8080');
    const error = Object.assign(
      new Error('request failed via http://user:pass@proxy.local'),
      { status: 407, code: 'proxy_auth_required', cause },
    );

    expect(redactProxyError(error)).toBe(error);
    expect(error.status).toBe(407);
    expect(error.code).toBe('proxy_auth_required');
    expect(error.message).toBe(
      'request failed via http://<redacted>@proxy.local',
    );
    expect(cause.message).toBe(
      'connect ECONNREFUSED <redacted>@localhost:8080',
    );
  });

  it('does not throw on circular causes', () => {
    const error = new Error(TOKEN_MSG) as Error & { cause?: unknown };
    error.cause = error;

    expect(() => redactProxyError(error)).not.toThrow();
    expect(error.message).toBe(REDACTED_TOKEN_MSG);
    expect(error.cause).toBe(error);
  });

  it('returns a redacted clone when an error-like object has read-only fields', () => {
    const error: { message?: string; stack?: string } = {};
    makeReadOnly(error, 'message', TOKEN_MSG);
    Object.defineProperty(error, 'status', { value: 407, enumerable: true });

    const result = redactProxyError(error) as {
      message?: string;
      status?: number;
    };

    expect(result).not.toBe(error);
    expect(result.message).toBe(REDACTED_TOKEN_MSG);
    expect(result.status).toBe(407);
    expect(error.message).toBe(TOKEN_MSG);
  });

  it('preserves Error subclass prototype when cloning read-only fields', () => {
    class ProxySdkError extends Error {
      status = 407;
    }

    const error = new ProxySdkError(TOKEN_MSG);
    makeReadOnly(error, 'message', error.message);

    const result = redactProxyError(error) as ProxySdkError;

    expect(result).not.toBe(error);
    expect(result).toBeInstanceOf(ProxySdkError);
    expect(result.status).toBe(407);
    expect(result.message).toBe(REDACTED_TOKEN_MSG);
  });

  it('keeps read-only circular causes on the redacted clone', () => {
    class ProxySdkError extends Error {
      status = 407;
      override cause?: unknown;
    }

    const error = new ProxySdkError(TOKEN_MSG);
    makeReadOnly(error, 'message', error.message);
    makeReadOnly(error, 'cause', error);

    const result = redactProxyError(error) as ProxySdkError;

    expect(result).not.toBe(error);
    expect(result).toBeInstanceOf(ProxySdkError);
    expect(result.status).toBe(407);
    expect(result.message).toBe(REDACTED_TOKEN_MSG);
    expect(result.cause).toBe(result);
    expect((result.cause as Error).message).not.toContain('token@');
  });

  it('redacts nested AggregateError errors', () => {
    const nestedError = new Error(TOKEN_MSG);
    const aggregateError = new AggregateError(
      [nestedError],
      'fetch failed via http://user:pass@proxy.local',
    );

    const result = redactProxyError(aggregateError) as AggregateError;
    const [redactedNestedError] = result.errors as Error[];

    expect(result).toBe(aggregateError);
    expect(result.message).toBe(
      'fetch failed via http://<redacted>@proxy.local',
    );
    expect(redactedNestedError).toBe(nestedError);
    expect(redactedNestedError.message).toBe(REDACTED_TOKEN_MSG);
  });

  it('preserves DOMException brand when redacting AbortError with or without credentials', () => {
    const cleanAbort = new DOMException(
      'This operation was aborted',
      'AbortError',
    );
    const cleanResult = redactProxyError(cleanAbort) as DOMException;
    expect(cleanResult).toBe(cleanAbort);
    expect(cleanResult.name).toBe('AbortError');
    expect(cleanResult.message).toBe('This operation was aborted');

    const credentialAbort = new DOMException(
      'aborted via http://user:secret@proxy.local:8080',
      'AbortError',
    );
    const redactedResult = redactProxyError(credentialAbort) as DOMException;
    expect(redactedResult).toBeInstanceOf(DOMException);
    expect(redactedResult.name).toBe('AbortError');
    expect(redactedResult.message).toBe(
      'aborted via http://<redacted>@proxy.local:8080',
    );
  });

  it('returns clean read-only errors untouched without unnecessary cloning', () => {
    const cleanReadOnly: { message?: string; status?: number } = {};
    makeReadOnly(cleanReadOnly, 'message', 'Network timeout occurred');
    Object.defineProperty(cleanReadOnly, 'status', {
      value: 504,
      enumerable: true,
    });

    expect(redactProxyError(cleanReadOnly)).toBe(cleanReadOnly);
  });

  // 【補足】別の実行コンテキスト（realm）由来などで instanceof DOMException が使えない「DOMException もどき」を、
  // グローバルの DOMException を一時的に undefined にして再現し、それでも伏せ字化できることを確認する。
  it('redacts message on fallback-cloned [object DOMException] when global DOMException is unavailable', () => {
    const proto = {
      [Symbol.toStringTag]: 'DOMException',
      get name() {
        return 'AbortError';
      },
      get message() {
        return 'aborted via http://user:secret@proxy.local:8080';
      },
    };
    const crossRealmLike = Object.create(proto) as {
      name: string;
      message: string;
    };

    vi.stubGlobal('DOMException', undefined);
    try {
      const redacted = redactProxyError(crossRealmLike) as {
        name: string;
        message: string;
      };
      expect(redacted).not.toBe(crossRealmLike);
      expect(redacted.name).toBe('AbortError');
      expect(redacted.message).toBe(
        'aborted via http://<redacted>@proxy.local:8080',
      );
      expect(redacted.message).not.toContain('secret');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// 【補足】ログ用にプロキシ URL から認証情報を除いた host:port だけを取り出す関数のテスト。
describe('extractHostnameFromProxyUrl', () => {
  it('extracts host and port from a valid credentialed proxy URL', () => {
    expect(
      extractHostnameFromProxyUrl('http://user:secret@proxy.local:8080'),
    ).toBe('proxy.local:8080');
  });

  it('extracts host and port from a scheme-less credentialed proxy value', () => {
    expect(extractHostnameFromProxyUrl('user:secret@proxy.local:8080')).toBe(
      'proxy.local:8080',
    );
  });

  it('redacts fallback output when no safe hostname can be extracted', () => {
    expect(extractHostnameFromProxyUrl('http://user:secret@')).toBe(
      'http://<redacted>@',
    );
  });
});

// 【補足】preloadRuntimeFetchModule() を await する前に同期関数を呼んだ場合、原因と対処が分かるエラーを投げることを確認する。
// vi.resetModules() でモジュールキャッシュを消し、まだ undici を読み込んでいない新しいモジュールインスタンスを import している。
describe('requireUndici guard', () => {
  it('throws an actionable error when a sync builder runs before preload', async () => {
    vi.resetModules();
    const fresh = await import('./runtimeFetchOptions.js');
    expect(() =>
      fresh.getOrCreateSharedDispatcher('http://proxy.local'),
    ).toThrow(/undici is not loaded yet; await preloadRuntimeFetchModule\(\)/);
  });
});
