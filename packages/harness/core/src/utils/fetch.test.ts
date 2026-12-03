/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterAll,
  afterEach,
} from 'vitest';
// 【補足】このファイルの役割: fetch.ts（HTTP 通信の共通基盤）の単体テスト。fetch.ts は
// LLM プロバイダー API や Web 取得ツールなどあらゆる外部 HTTP 通信の土台で、次を担う:
// - プロキシ設定（HTTPS_PROXY/HTTP_PROXY/NO_PROXY 環境変数、SOCKS5 含む）の解決とグローバル適用
// - SSRF（サーバーサイドリクエストフォージェリ）対策のプライベート IP 判定と、DNS 解決済み IP への固定接続
// - 接続/ヘッダー/本文アイドルの各タイムアウト、AbortSignal による中断、レスポンス本文の後始末
// - 実行環境が Node.js か Bun（別の JavaScript ランタイム）かによる経路の切り替え。Bun は undici の
//   dispatcher を無視したり、HTTP/2 互換層にバグがあったりするため、多数の回避策がある
// 内部で使う HTTP クライアントライブラリ undici、DNS、証明書ストアはすべてモックし、
// 「どの関数がどんなオプションで呼ばれたか」を検証する形のテストが中心。
import * as dnsPromises from 'node:dns/promises';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { ENV_AGENT_SDK_ENTRYPOINT } from '../config/brand.js';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import ipaddr from 'ipaddr.js';

// 【補足】vi.hoisted() で undici のクラス/関数モックをファイル先頭に巻き上げて作る。
// vi.mock() のファクトリは import より前に評価されるため、通常の const では参照できない。
// Agent/Pool/ProxyAgent は undici の「dispatcher」（接続プールを管理し実際に通信するオブジェクト）、
// buildConnector は TCP/TLS 接続を作る関数、getCertificateAuthorities は信頼する CA 証明書一覧を返す関数。
const {
  setGlobalDispatcher,
  Agent,
  Pool,
  ProxyAgent,
  buildConnector,
  getCertificateAuthorities,
  mockUndiciFetch,
  mockUndiciRequest,
} = vi.hoisted(() => ({
  setGlobalDispatcher: vi.fn(),
  Agent: vi.fn(),
  Pool: vi.fn(),
  ProxyAgent: vi.fn(),
  buildConnector: vi.fn(() => vi.fn()),
  getCertificateAuthorities: vi.fn<
    () => readonly string[] | undefined
  >(() => undefined),
  mockUndiciFetch: vi.fn(),
  mockUndiciRequest: vi.fn(),
}));

// 【補足】fetch.ts が import する undici を丸ごと差し替え、実通信を一切行わないようにする。
vi.mock('undici/index.js', () => ({
  setGlobalDispatcher,
  Agent,
  Pool,
  ProxyAgent,
  buildConnector,
  fetch: mockUndiciFetch,
  request: mockUndiciRequest,
}));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(),
}));

vi.mock('./certificate-store.js', () => ({
  getCertificateAuthorities,
}));

// Import after mocks are established
// モックの設定が済んでから import する
// 【補足】トップレベル await による動的 import。fetch.ts はモジュール読み込み時にグローバル dispatcher を
// 設定するなどの副作用があるため、モック確立後に読み込む必要がある。
const {
  isPrivateIp,
  isPrivateIpAsync,
  isGlobalProxyActiveForUrl,
  isProxyActiveForUrl,
  getProxyFromEnvironment,
  resolveProxyFromEnvironment,
  shouldBypassProxy,
  isAddressPrivate,
  fetchWithResolvedIp,
  fetchWithTimeout,
  unmanagedRequest,
  unmanagedStreamRequest,
  proxiedFetch,
  createSafeProxyAgent,
  wrapResponseBodyWithCleanup,
  setGlobalProxy,
  clearGlobalProxy,
  withFetchTimeouts,
  createRequestScopedDispatcher,
  _resetProxyForTesting,
  _resetBunRuntimeCacheForTesting,
} = await import('./fetch.js');

// Mock global fetch
// グローバルの fetch をモックする
// 【補足】元の値（fetch、Bun、プロキシ関連の環境変数）を保存しておき、afterEach/afterAll で復元する。
const originalFetch = global.fetch;
const originalBun = (globalThis as { Bun?: unknown }).Bun;
const originalHttpsProxy = process.env['HTTPS_PROXY'];
const originalNoProxy = process.env['NO_PROXY'];
const originalNoProxyLower = process.env['no_proxy'];
const originalSdkEntrypoint = process.env[ENV_AGENT_SDK_ENTRYPOINT];
global.fetch = vi.fn();

interface ErrorWithCode extends Error {
  code?: string;
}

// 【補足】undici.request() が返すレスポンスオブジェクト（statusCode・headers・Node の Readable 本文）の
// 形を模したテスト用ヘルパー。Bun 経路では fetch ではなく undici.request を使うため、その戻り値を作る。
function undiciResponse(
  body: string | Buffer | Readable | null,
  init: {
    status?: number;
    statusText?: string;
    headers?: Record<string, string | string[]>;
  } = {},
) {
  return {
    statusCode: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    headers: init.headers ?? {},
    body:
      body instanceof Readable
        ? body
        : Readable.from(
            body === null
              ? []
              : [typeof body === 'string' ? Buffer.from(body) : body],
          ),
    trailers: {},
    opaque: null,
    context: {},
  };
}

/**
 * Collect process-level uncaught exceptions raised while `run()` executes,
 * draining one tick afterwards so a stream's deferred `'error'` emission lands
 * before the caller asserts on the result.
 *
 * 日本語
 * `run()` の実行中に発生したプロセスレベルの未捕捉例外（uncaughtException）を集める。
 * 実行後に 1 tick 待つことで、ストリームが遅延して発行する `'error'` イベントが
 * 呼び出し側の検証より前に届くようにする。
 * 【補足】「ストリームの error が誰にも処理されずプロセスを落としていないか」を検証するためのヘルパー。
 */
async function captureUncaughtExceptions(
  run: () => Promise<void>,
): Promise<unknown[]> {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('uncaughtException', onUncaught);
  }
  return uncaught;
}

// 【補足】beforeEach で全モックとプロキシ/Bun 判定のキャッシュをリセットし、NO_PROXY などの環境変数を消す。
// fetch.ts はモジュール内にグローバル状態（現在のプロキシ、Bun 判定結果）を持つため、
// テスト間で状態が漏れないよう _reset...ForTesting で初期化している。
describe('fetch utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(Agent).mockReset();
    vi.mocked(Pool).mockReset();
    vi.mocked(ProxyAgent).mockReset();
    vi.mocked(buildConnector).mockReset();
    vi.mocked(buildConnector).mockReturnValue(vi.fn());
    vi.mocked(getCertificateAuthorities).mockReset();
    vi.mocked(getCertificateAuthorities).mockReturnValue(undefined);
    vi.mocked(mockUndiciFetch).mockReset();
    vi.mocked(mockUndiciRequest).mockReset();
    _resetProxyForTesting();
    _resetBunRuntimeCacheForTesting();
    delete process.env['NO_PROXY'];
    delete process.env['no_proxy'];
    delete process.env[ENV_AGENT_SDK_ENTRYPOINT];
    if (originalBun === undefined) {
      delete (globalThis as { Bun?: unknown }).Bun;
    } else {
      (globalThis as { Bun?: unknown }).Bun = originalBun;
    }
    // Default DNS lookup to return a public IP, or the IP itself if valid
    // 既定の DNS 解決は公開 IP（93.184.216.34）を返す。ホスト名が IP として有効ならその IP 自体を返す
    // 【補足】これにより SSRF 対策のプライベート IP 判定に引っかからず、通常の通信経路をテストできる。
    vi.mocked(
      dnsPromises.lookup as (
        hostname: string,
        options: LookupAllOptions,
      ) => Promise<LookupAddress[]>,
    ).mockImplementation(async (hostname: string) => {
      if (ipaddr.isValid(hostname)) {
        return [{ address: hostname, family: hostname.includes(':') ? 6 : 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetProxyForTesting();
    _resetBunRuntimeCacheForTesting();
    if (originalNoProxy === undefined) {
      delete process.env['NO_PROXY'];
    } else {
      process.env['NO_PROXY'] = originalNoProxy;
    }
    if (originalNoProxyLower === undefined) {
      delete process.env['no_proxy'];
    } else {
      process.env['no_proxy'] = originalNoProxyLower;
    }
    if (originalHttpsProxy === undefined) {
      delete process.env['HTTPS_PROXY'];
    } else {
      process.env['HTTPS_PROXY'] = originalHttpsProxy;
    }
    if (originalSdkEntrypoint === undefined) {
      delete process.env[ENV_AGENT_SDK_ENTRYPOINT];
    } else {
      process.env[ENV_AGENT_SDK_ENTRYPOINT] = originalSdkEntrypoint;
    }
  });

  // 【補足】環境変数からプロキシ URL を決める関数のテスト。優先順位は
  // HTTPS_PROXY → https_proxy → HTTP_PROXY → http_proxy で、空白だけの値は無視する。
  // 戻り値の source は「どの環境変数から取ったか」で、エラーメッセージ等で使われる。
  // 下の中国語のテスト名は文字列リテラルなので変更せず、訳をコメントで添える。
  describe('resolveProxyFromEnvironment', () => {
    it.each([
      ['127.0.0.1:7890', 'http://127.0.0.1:7890'],
      [' proxy.example.test:8080 ', 'http://proxy.example.test:8080'],
      ['[::1]:7890', 'http://[::1]:7890'],
    // 【補足】テスト名の訳: 「スキーム（協議）なしのプロキシ %s に http:// を補う」。
    // '127.0.0.1:7890' のような指定は http:// を付けて URL にする。前後の空白も除く。
    // 渡した environment オブジェクト自体は書き換えない（副作用なし）ことも確認する。
    ])('为无协议代理 %s 补全 HTTP 协议', (input, expected) => {
      const environment = { HTTP_PROXY: input };

      expect(resolveProxyFromEnvironment(environment)).toEqual({
        proxy: expected,
        source: 'HTTP_PROXY',
      });
      expect(environment.HTTP_PROXY).toBe(input);
    });

    it.each(['http', 'https', 'socks', 'socks5', 'socks5h', 'ftp'])(
      // 【補足】テスト名の訳: 「明示された %s スキームは後続の検証のためにそのまま残す」。
      // 未対応のスキーム（ftp 等）もここでは弾かず、プロキシ設定時（setGlobalProxy）に検証する。
      '保留显式的 %s 协议供后续校验',
      (scheme) => {
        const proxy = `${scheme}://proxy.example.test:8080`;

        expect(resolveProxyFromEnvironment({ HTTPS_PROXY: ` ${proxy} ` })).toEqual({
          proxy,
          source: 'HTTPS_PROXY',
        });
      },
    );

    // 【補足】テスト名の訳: 「空白の値は飛ばし、実際に採用した環境変数を source として保持する」。
    it('跳过空白值并保留实际命中的环境变量来源', () => {
      expect(
        resolveProxyFromEnvironment({
          HTTPS_PROXY: '   ',
          https_proxy: '',
          HTTP_PROXY: '127.0.0.1:7890',
        }),
      ).toEqual({ proxy: 'http://127.0.0.1:7890', source: 'HTTP_PROXY' });
      expect(resolveProxyFromEnvironment({ HTTP_PROXY: '  ' })).toBeUndefined();
      expect(resolveProxyFromEnvironment({})).toBeUndefined();
    });

    // 【補足】テスト名の訳: 「大文字/小文字のプロキシ環境変数の優先順位を保つ」。
    // 優先度の高い変数から 1 つずつ削除し、次の候補が採用されることを順に確認する。
    it('保持大小写代理环境变量的优先级', () => {
      const environment: NodeJS.ProcessEnv = {
        HTTPS_PROXY: 'first.example.test:8080',
        https_proxy: 'second.example.test:8080',
        HTTP_PROXY: 'third.example.test:8080',
        http_proxy: 'fourth.example.test:8080',
      };

      for (const [source, proxy] of [
        ['HTTPS_PROXY', 'http://first.example.test:8080'],
        ['https_proxy', 'http://second.example.test:8080'],
        ['HTTP_PROXY', 'http://third.example.test:8080'],
        ['http_proxy', 'http://fourth.example.test:8080'],
      ]) {
        expect(resolveProxyFromEnvironment(environment)).toEqual({ proxy, source });
        delete environment[source];
      }
    });
  });

  // 【補足】SDK（TypeScript SDK 等）から子プロセスとして起動された場合も、親から受け継いだ
  // HTTPS_PROXY/NO_PROXY を使うことを確認する。ENV_AGENT_SDK_ENTRYPOINT は SDK 経由の起動を示す環境変数。
  describe('SDK proxy environment inheritance', () => {
    it('uses proxy and bypass variables inherited by an SDK child process', () => {
      process.env[ENV_AGENT_SDK_ENTRYPOINT] = 'sdk-ts';
      process.env['HTTPS_PROXY'] = 'http://environment-proxy.test:8080';
      process.env['NO_PROXY'] = 'example.com';

      expect(getProxyFromEnvironment()).toBe(
        'http://environment-proxy.test:8080',
      );
      expect(resolveProxyFromEnvironment()).toEqual({
        proxy: 'http://environment-proxy.test:8080',
        source: 'HTTPS_PROXY',
      });
      expect(shouldBypassProxy(new URL('https://example.com'))).toBe(true);
    });
  });

  // 【補足】1 リクエスト専用の dispatcher（キャッシュせず呼び出し側が所有・破棄する）を作る関数のテスト。
  // 長時間のアップロード/ダウンロードなど、グローバル設定と異なるタイムアウトが必要な通信で使う。
  // connect（TCP 接続）・headers（レスポンスヘッダー到着まで）・body（本文のアイドル）の 3 種のタイムアウトを渡す。
  describe('createRequestScopedDispatcher', () => {
    const timeouts = {
      connectTimeoutMs: 30_000,
      headersTimeoutMs: 600_000,
      bodyTimeoutMs: 60_000,
    };

    // 【補足】呼ぶたびに新しい Agent が作られ（共有しない）、タイムアウトと keep-alive 設定、
    // 証明書ストアの CA（'test-ca'）を使う connector が渡されることを検証する。
    it('creates a fresh direct dispatcher with Core TLS and timeout options', () => {
      const firstAgent = { kind: 'first-direct' };
      const secondAgent = { kind: 'second-direct' };
      const connector = vi.fn();
      vi.mocked(Agent)
        .mockReturnValueOnce(firstAgent)
        .mockReturnValueOnce(secondAgent);
      vi.mocked(buildConnector).mockReturnValue(connector);
      vi.mocked(getCertificateAuthorities).mockReturnValue(['test-ca']);

      const first = createRequestScopedDispatcher(
        new URL('https://oss.example.test/object'),
        timeouts,
      );
      const second = createRequestScopedDispatcher(
        new URL('https://oss.example.test/object'),
        timeouts,
      );

      expect(first).toBe(firstAgent);
      expect(second).toBe(secondAgent);
      expect(first).not.toBe(second);
      expect(Agent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          headersTimeout: 600_000,
          bodyTimeout: 60_000,
          keepAliveTimeout: 55_000,
          keepAliveMaxTimeout: 60_000,
          connect: expect.any(Function),
        }),
      );
      expect(buildConnector).toHaveBeenLastCalledWith({
        keepAlive: true,
        keepAliveInitialDelay: 15_000,
        ca: ['test-ca'],
        timeout: 30_000,
      });
    });

    // 【補足】グローバルプロキシ設定中は ProxyAgent を使い、NO_PROXY に一致する宛先なら直接接続の Agent を使う。
    // ProxyAgent の 1 回目の戻り値は setGlobalProxy 用、2 回目がリクエスト専用 dispatcher 用。
    it('uses the active proxy unless NO_PROXY bypasses the target', () => {
      const globalProxy = { kind: 'global-proxy', close: vi.fn() };
      const proxiedDispatcher = { kind: 'proxied' };
      const directDispatcher = { kind: 'direct' };
      vi.mocked(ProxyAgent)
        .mockReturnValueOnce(globalProxy)
        .mockReturnValueOnce(proxiedDispatcher);
      vi.mocked(Agent).mockReturnValue(directDispatcher);

      setGlobalProxy('http://proxy.example.test:8080');
      const proxied = createRequestScopedDispatcher(
        new URL('https://oss.example.test/object'),
        timeouts,
      );
      process.env['NO_PROXY'] = 'oss.example.test';
      const bypassed = createRequestScopedDispatcher(
        new URL('https://oss.example.test/object'),
        timeouts,
      );

      expect(proxied).toBe(proxiedDispatcher);
      expect(bypassed).toBe(directDispatcher);
      expect(ProxyAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: 'http://proxy.example.test:8080',
          headersTimeout: 600_000,
          bodyTimeout: 60_000,
        }),
      );
    });

    // 【補足】globalThis.Bun を定義して Bun 実行環境を装う。Bun では HTTP/2 互換層に不具合があるため
    // allowH2: false（HTTP/1.1 固定）で Agent を作ることを確認する。
    it('uses Bun-compatible HTTP/1.1 options for direct dispatchers', () => {
      const dispatcher = { kind: 'bun-direct' };
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(Agent).mockReturnValue(dispatcher);

      const result = createRequestScopedDispatcher(
        new URL('https://oss.example.test/object'),
        timeouts,
      );

      expect(result).toBe(dispatcher);
      expect(Agent).toHaveBeenLastCalledWith(
        expect.objectContaining({ allowH2: false }),
      );
    });
  });

  afterAll(() => {
    global.fetch = originalFetch;
    if (originalBun === undefined) {
      delete (globalThis as { Bun?: unknown }).Bun;
    } else {
      (globalThis as { Bun?: unknown }).Bun = originalBun;
    }
  });

  // 【補足】IP アドレスがプライベート/予約済み範囲かの判定。SSRF 対策の中核で、Web 取得ツールなどが
  // モデルの指示で社内ネットワークやクラウドのメタデータサービス（169.254.169.254）へアクセスするのを防ぐ。
  // IPv4-mapped IPv6（::ffff:10.0.0.1 など）のような表記揺れによるすり抜けも検出する必要がある。
  describe('isAddressPrivate', () => {
    it('should identify private IPv4 addresses', () => {
      expect(isAddressPrivate('10.0.0.1')).toBe(true);
      expect(isAddressPrivate('127.0.0.1')).toBe(true);
      expect(isAddressPrivate('172.16.0.1')).toBe(true);
      expect(isAddressPrivate('192.168.1.1')).toBe(true);
    });

    it('should identify non-routable and reserved IPv4 addresses (RFC 6890)', () => {
      expect(isAddressPrivate('0.0.0.0')).toBe(true);
      expect(isAddressPrivate('100.64.0.1')).toBe(true);
      expect(isAddressPrivate('192.0.0.1')).toBe(true);
      expect(isAddressPrivate('192.0.2.1')).toBe(true);
      expect(isAddressPrivate('192.88.99.1')).toBe(true);
      // Benchmark range (198.18.0.0/15)
      // ベンチマーク用範囲（198.18.0.0/15）。ipaddr.js では unicast 扱いだが予約済みなので private とみなす
      expect(isAddressPrivate('198.18.0.0')).toBe(true);
      expect(isAddressPrivate('198.18.0.1')).toBe(true);
      expect(isAddressPrivate('198.19.255.255')).toBe(true);
      expect(isAddressPrivate('198.51.100.1')).toBe(true);
      expect(isAddressPrivate('203.0.113.1')).toBe(true);
      expect(isAddressPrivate('224.0.0.1')).toBe(true);
      expect(isAddressPrivate('240.0.0.1')).toBe(true);
    });

    it('should identify private IPv6 addresses', () => {
      expect(isAddressPrivate('::1')).toBe(true);
      expect(isAddressPrivate('fc00::')).toBe(true);
      expect(isAddressPrivate('fd00::')).toBe(true);
      expect(isAddressPrivate('fe80::')).toBe(true);
      expect(isAddressPrivate('febf::')).toBe(true);
    });

    it('should identify special local addresses', () => {
      expect(isAddressPrivate('0.0.0.0')).toBe(true);
      expect(isAddressPrivate('::')).toBe(true);
      expect(isAddressPrivate('localhost')).toBe(true);
    });

    it('should identify link-local addresses', () => {
      expect(isAddressPrivate('169.254.169.254')).toBe(true);
    });

    it('should identify IPv4-mapped IPv6 private addresses', () => {
      expect(isAddressPrivate('::ffff:127.0.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:10.0.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:169.254.169.254')).toBe(true);
      expect(isAddressPrivate('::ffff:192.168.1.1')).toBe(true);
      expect(isAddressPrivate('::ffff:172.16.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:0.0.0.0')).toBe(true);
      expect(isAddressPrivate('::ffff:100.64.0.1')).toBe(true);
      expect(isAddressPrivate('::ffff:a9fe:101')).toBe(true); // 169.254.1.1 （16 進表記の 169.254.1.1 でもすり抜けない）
    });

    it('should identify public addresses as non-private', () => {
      expect(isAddressPrivate('8.8.8.8')).toBe(false);
      expect(isAddressPrivate('93.184.216.34')).toBe(false);
      expect(isAddressPrivate('2001:4860:4860::8888')).toBe(false);
      expect(isAddressPrivate('::ffff:8.8.8.8')).toBe(false);
    });
  });

  // 【補足】URL のホスト部分（DNS 解決なし）がプライベート IP か localhost かを同期的に判定する。
  describe('isPrivateIp', () => {
    it('should identify private IPs in URLs', () => {
      expect(isPrivateIp('http://10.0.0.1/')).toBe(true);
      expect(isPrivateIp('https://127.0.0.1:8080/')).toBe(true);
      expect(isPrivateIp('http://localhost/')).toBe(true);
      expect(isPrivateIp('http://[::1]/')).toBe(true);
    });

    it('should identify public IPs in URLs as non-private', () => {
      expect(isPrivateIp('http://8.8.8.8/')).toBe(false);
      expect(isPrivateIp('https://google.com/')).toBe(false);
    });
  });

  // 【補足】ドメイン名を DNS 解決してから判定する非同期版。公開ドメインに見えてもプライベート IP に
  // 解決されるケース（DNS rebinding 等）を検出する。DNS 解決に失敗したら安全側に倒して例外にする（fail closed）。
  describe('isPrivateIpAsync', () => {
    it('should identify private IPs directly', async () => {
      expect(await isPrivateIpAsync('http://10.0.0.1/')).toBe(true);
    });

    it('should identify domains resolving to private IPs', async () => {
      vi.mocked(
        dnsPromises.lookup as (
          hostname: string,
          options: LookupAllOptions,
        ) => Promise<LookupAddress[]>,
      ).mockImplementation(async () => [{ address: '10.0.0.1', family: 4 }]);
      expect(await isPrivateIpAsync('http://malicious.com/')).toBe(true);
    });

    it('should identify domains resolving to public IPs as non-private', async () => {
      vi.mocked(
        dnsPromises.lookup as (
          hostname: string,
          options: LookupAllOptions,
        ) => Promise<LookupAddress[]>,
      ).mockImplementation(async () => [{ address: '8.8.8.8', family: 4 }]);
      expect(await isPrivateIpAsync('http://google.com/')).toBe(false);
    });

    it('should throw error if DNS resolution fails (fail closed)', async () => {
      vi.mocked(dnsPromises.lookup).mockRejectedValue(new Error('DNS Error'));
      await expect(isPrivateIpAsync('http://unreachable.com/')).rejects.toThrow(
        'Failed to verify if URL resolves to private IP',
      );
    });

    it('should return false for invalid URLs instead of throwing verification error', async () => {
      expect(await isPrivateIpAsync('not-a-url')).toBe(false);
    });
  });

  // 【補足】ある宛先への通信が実際にプロキシ経由になるかを返す。プロキシ経由だとクライアント側で
  // 接続先 IP を確認できないため、呼び出し側がセキュリティ判断（プライベート IP 判定の可否等）に使う。
  // HTTP(S) 以外のスキームや NO_PROXY 一致の宛先は false。
  describe('isProxyActiveForUrl', () => {
    it('requires a configured proxy and an HTTP(S) target', () => {
      expect(
        isProxyActiveForUrl(undefined, new URL('https://example.com/path')),
      ).toBe(false);
      expect(
        isProxyActiveForUrl(
          'http://proxy.example:8080',
          new URL('https://example.com/path'),
        ),
      ).toBe(true);
      expect(
        isProxyActiveForUrl(
          'http://proxy.example:8080',
          new URL('ftp://example.com/path'),
        ),
      ).toBe(false);
    });

    it('returns false when NO_PROXY matches the target', () => {
      process.env['NO_PROXY'] = 'example.com';
      expect(
        isProxyActiveForUrl(
          'http://proxy.example:8080',
          new URL('https://api.example.com/path'),
        ),
      ).toBe(false);
    });

    // 【補足】isGlobalProxyActiveForUrl は引数ではなく、現在インストール済みのグローバルプロキシを見て判定する。
    it('reflects the shared proxy route used by unmanaged requests', () => {
      const target = new URL('https://approval.internal/hook');

      expect(isGlobalProxyActiveForUrl(target)).toBe(false);
      setGlobalProxy('http://proxy.example:8080');
      expect(isGlobalProxyActiveForUrl(target)).toBe(true);

      process.env['NO_PROXY'] = 'approval.internal';
      expect(isGlobalProxyActiveForUrl(target)).toBe(false);
    });
  });

  // 【補足】タイムアウト付き fetch。モックの fetch は signal が中断されるまで解決しない Promise を返し、
  // タイムアウト時は「Request timed out after 50ms」、呼び出し側の中断時は「Request was aborted」と
  // 原因を区別したエラーになることを検証する（リトライ判断やユーザー向け表示で区別が必要なため）。
  describe('fetchWithTimeout', () => {
    it('should handle timeouts', async () => {
      vi.mocked(global.fetch).mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            if (init?.signal) {
              init.signal.addEventListener('abort', () => {
                const error = new Error(
                  'The operation was aborted',
                ) as ErrorWithCode;
                error.name = 'AbortError';
                error.code = 'ABORT_ERR';
                reject(error);
              });
            }
          }),
      );

      await expect(fetchWithTimeout('http://example.com', 50)).rejects.toThrow(
        'Request timed out after 50ms',
      );
    });

    it('distinguishes caller cancellation from a timeout', async () => {
      vi.mocked(global.fetch).mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          }),
      );
      const controller = new AbortController();
      const request = fetchWithTimeout('http://example.com', 10_000, {
        signal: controller.signal,
      });

      controller.abort();

      await expect(request).rejects.toMatchObject({
        code: 'ABORT_ERR',
        message: 'Request was aborted',
      });
    });
  });

  // 【補足】プロセス全体のプロキシを設定する setGlobalProxy のテスト。CLI 起動時に設定やプロキシ環境変数から
  // 呼ばれ、以降の proxiedFetch や（Bun では）global.fetch がこのプロキシを経由する。
  // 不正な URL を渡しても既存のプロキシ状態を壊さないこと（失敗時の原子性）も重要な検証点。
  describe('setGlobalProxy', () => {
    // 【補足】証明書ストアが返す CA 一覧（同梱 CA＋OS の CA）が、直接接続の connector と
    // プロキシ接続（proxyTls: プロキシまでの TLS、requestTls: 宛先までの TLS）の両方に渡ることを確認する。
    // 社内プロキシの自己署名 CA などを信頼するために必要。
    it('uses the resolved CA collection for direct and proxy TLS', () => {
      vi.mocked(getCertificateAuthorities).mockReturnValue([
        'bundled-ca',
        'system-ca',
      ]);
      vi.mocked(buildConnector).mockClear();

      _resetProxyForTesting();

      expect(buildConnector).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ca: ['bundled-ca', 'system-ca'],
        }),
      );

      setGlobalProxy('http://proxy.example.com');

      expect(ProxyAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          proxyTls: expect.objectContaining({
            ca: ['bundled-ca', 'system-ca'],
          }),
          requestTls: expect.objectContaining({
            ca: ['bundled-ca', 'system-ca'],
          }),
        }),
      );
    });

    // 【補足】既定のタイムアウトは 300 秒。Node では allowH2 を一切指定しない
    // （undici 自身の既定値に任せ、Bun 用の回避策が Node に漏れないようにする）ことも確認する。
    // `mock.calls.at(-1)?.[0]` は「最後の呼び出しの第 1 引数」を取り出す書き方。
    it('should configure ProxyAgent with the default 300s timeout', () => {
      const proxyUrl = 'http://proxy.example.com';
      setGlobalProxy(proxyUrl);

      expect(ProxyAgent).toHaveBeenCalledWith({
        uri: proxyUrl,
        headersTimeout: 300_000,
        bodyTimeout: 300_000,
        keepAliveTimeout: 55000,
        keepAliveMaxTimeout: 60000,
        maxHeaderSize: 16384,
        proxyTls: expect.objectContaining({ keepAlive: true }),
        requestTls: expect.objectContaining({ keepAlive: true }),
      });
      const options = vi.mocked(ProxyAgent).mock.calls.at(-1)?.[0] as {
        allowH2?: boolean;
        proxyTls?: { allowH2?: boolean };
        requestTls?: { allowH2?: boolean };
      };
      expect(options).not.toHaveProperty('allowH2');
      expect(options.proxyTls).not.toHaveProperty('allowH2');
      expect(options.requestTls).not.toHaveProperty('allowH2');
    });

    // 【補足】Bun では ProxyAgent 本体・proxyTls・requestTls すべてで allowH2: false にして HTTP/2 を無効化する。
    it('disables npm undici HTTP/2 for safe proxy agents in Bun', () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      createSafeProxyAgent('http://proxy.example.com');

      expect(ProxyAgent).toHaveBeenLastCalledWith({
        uri: 'http://proxy.example.com',
        keepAliveTimeout: 55_000,
        keepAliveMaxTimeout: 60_000,
        allowH2: false,
        maxHeaderSize: 16_384,
        proxyTls: expect.objectContaining({
          keepAlive: true,
          allowH2: false,
        }),
        requestTls: expect.objectContaining({
          keepAlive: true,
          allowH2: false,
        }),
      });
    });

    // 【補足】Node では SOCKS5 プロキシも undici の ProxyAgent にそのまま渡す。
    it('should pass SOCKS5 proxy URLs to undici ProxyAgent outside Bun', () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';

      setGlobalProxy(proxyUrl);

      expect(ProxyAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: proxyUrl,
        }),
      );
    });

    // 【補足】socks5h（DNS 解決をプロキシ側で行う指定）は undici が理解できる socks5:// に正規化して渡す。
    it('should normalize SOCKS5H proxy URLs before creating ProxyAgent outside Bun', () => {
      setGlobalProxy('socks5h://proxy.example.com:1080');

      expect(ProxyAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: 'socks5://proxy.example.com:1080',
        }),
      );
    });

    // 【補足】ProxyAgent の生成が失敗したら、プロキシ状態を中途半端に残さず、後続の proxiedFetch は
    // 通常の global.fetch（直接接続）で行われることを確認する。
    it('does not retain proxy state when ProxyAgent construction fails', async () => {
      const proxyUrl = 'http://proxy.example.com';
      vi.mocked(ProxyAgent).mockImplementationOnce(() => {
        throw new TypeError('Invalid proxy URL');
      });
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));

      expect(() => setGlobalProxy(proxyUrl)).toThrow('Invalid proxy URL');

      await proxiedFetch('https://example.com/path', { method: 'GET' });

      expect(global.fetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'GET',
      });
    });

    // 【補足】socks4 などの未対応スキームで再設定しようとして失敗しても、直前に有効だった HTTP プロキシが
    // 引き続き使われる（undici.fetch に proxyDispatcher が渡る）ことを確認する。
    it('preserves the previous proxy state when a new proxy URL is unsupported', async () => {
      const proxyDispatcher = { kind: 'proxy' };
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy('http://proxy.example.com');

      expect(() => setGlobalProxy('socks4://proxy.example.com:1080')).toThrow(
        'proxy must use',
      );

      await proxiedFetch('https://example.com/path', { method: 'GET' });

      expect(mockUndiciFetch).toHaveBeenLastCalledWith(
        new URL('https://example.com/path'),
        expect.objectContaining({
          method: 'GET',
          dispatcher: proxyDispatcher,
        }),
      );
      expect(nativeFetch).not.toHaveBeenCalled();
    });

    // 【補足】Bun ではグローバルの fetch 自体を proxiedFetch に差し替えてプロキシを効かせる。
    // clearGlobalProxy で元の fetch に戻し、再設定で再び差し替えられることを確認する。
    it('reinstalls the Bun global fetch proxy after clearing and re-enabling it', () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const nativeFetch = global.fetch;

      setGlobalProxy('http://first-proxy.example.com');
      expect(global.fetch).toBe(proxiedFetch);

      clearGlobalProxy();
      expect(global.fetch).toBe(nativeFetch);

      setGlobalProxy('http://second-proxy.example.com');
      expect(global.fetch).toBe(proxiedFetch);
    });

    it.each([
      // 【補足】ユーザー名かパスワードの片方だけが空の SOCKS5 認証情報は拒否し、既存のプロキシ設定は維持する（Bun）。
      'socks5://user:@proxy.example.com:1080',
      'socks5://:password@proxy.example.com:1080',
    ])(
      'rejects incomplete Bun SOCKS5 credentials without replacing the active proxy: %s',
      async (invalidProxyUrl) => {
        (globalThis as { Bun?: unknown }).Bun = {};
        _resetBunRuntimeCacheForTesting();
        vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
        const nativeFetch = global.fetch;
        const activeProxyUrl = 'http://active-proxy.example.com:8080';

        setGlobalProxy(activeProxyUrl);

        expect(() => setGlobalProxy(invalidProxyUrl)).toThrow(
          'SOCKS5 proxy credentials must include both a non-empty username and password',
        );

        await proxiedFetch('https://example.com/path', { method: 'GET' });

        expect(global.fetch).toBe(proxiedFetch);
        expect(nativeFetch).toHaveBeenLastCalledWith(
          'https://example.com/path',
          {
            method: 'GET',
            proxy: activeProxyUrl,
          },
        );
      },
    );
  });

  // 【補足】プロキシ設定・タイムアウト・中断を考慮して通信する proxiedFetch と、その仲間
  // （unmanagedRequest: 一般的な外部サイト向け、unmanagedStreamRequest: 長時間ストリーム向け、
  // fetchWithResolvedIp: DNS 解決済み IP に固定した通信）のテスト。このファイルの大半を占める。
  // Node では undici.fetch に dispatcher を渡し、Bun では Bun ネイティブ fetch の proxy オプションや
  // undici.request を使うため、同じ機能をランタイムごとに検証している。
  // withFetchTimeouts(init, timeouts) はリクエスト初期化オプションにタイムアウト指定を付与するヘルパー。
  describe('proxiedFetch', () => {
    // 【補足】リクエストごとの接続タイムアウト（1234ms）が TCP connector の timeout に反映されることを確認する。
    it('passes the per-request connect timeout to the Node connector', async () => {
      const timeoutDispatcher = { kind: 'connect-timeout', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(timeoutDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { connectTimeoutMs: 1234, requestTimeoutMs: 10_000 },
        ),
      );

      expect(buildConnector).toHaveBeenLastCalledWith(
        expect.objectContaining({ timeout: 1234 }),
      );
    });

    // 【補足】unmanagedRequest は総タイムアウト（AbortSignal）と接続タイムアウトを持つ専用 dispatcher で
    // undici.fetch を呼ぶ。HTTPDNS や自動リトライは行わず、global.fetch も使わない。
    it('uses shared bounded semantics for unmanaged requests', async () => {
      const timeoutDispatcher = { kind: 'unmanaged', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(timeoutDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      await unmanagedRequest(
        'https://example.com/path',
        { method: 'GET' },
        { timeoutMs: 5000, connectTimeoutMs: 750 },
      );

      expect(buildConnector).toHaveBeenLastCalledWith(
        expect.objectContaining({ timeout: 750 }),
      );
      expect(mockUndiciFetch).toHaveBeenLastCalledWith(
        new URL('https://example.com/path'),
        expect.objectContaining({
          method: 'GET',
          signal: expect.any(AbortSignal),
          dispatcher: timeoutDispatcher,
        }),
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    // 【補足】ストリーム用リクエストは、ヘッダー到着までのタイムアウトはあるが、本文には総時間・アイドルの
    // 期限を設けない（bodyTimeout: 0、AbortSignal.timeout も使わない）。本文の終了は呼び出し側の signal で制御する。
    // SSE のような長時間ストリームを途中で切らないため。
    it('keeps unmanaged stream bodies open after response headers', async () => {
      const streamDispatcher = { kind: 'stream', close: vi.fn() };
      const caller = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      vi.mocked(Agent).mockReturnValue(streamDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      try {
        await unmanagedStreamRequest(
          'https://example.com/path',
          { method: 'GET', signal: caller.signal },
          { connectTimeoutMs: 750, responseHeadersTimeoutMs: 5000 },
        );

        expect(timeoutSpy).not.toHaveBeenCalled();
        expect(Agent).toHaveBeenLastCalledWith(
          expect.objectContaining({ headersTimeout: 5000, bodyTimeout: 0 }),
        );
        expect(mockUndiciFetch).toHaveBeenLastCalledWith(
          new URL('https://example.com/path'),
          expect.objectContaining({
            method: 'GET',
            signal: caller.signal,
            dispatcher: streamDispatcher,
          }),
        );
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it.each([
      // 【補足】総タイムアウトで中断された直後に、通信側からソケットエラー（ECONNRESET）が返ってきた場合、
      // 根本原因であるタイムアウトの理由（TimeoutError）を優先してエラーにすることを Node/Bun 両方で確認する。
      // AbortSignal.timeout をスパイして、テストから任意のタイミングで中断できる signal に差し替えている。
      { runtime: 'Node', bun: false },
      { runtime: 'Bun', bun: true },
    ])(
      'prefers the total timeout reason over a response error on $runtime',
      async ({ bun }) => {
        if (bun) {
          (globalThis as { Bun?: unknown }).Bun = {};
        } else {
          delete (globalThis as { Bun?: unknown }).Bun;
        }
        _resetBunRuntimeCacheForTesting();

        const total = new AbortController();
        const timeoutReason = new DOMException(
          'Request timed out after 60000ms',
          'TimeoutError',
        );
        const socketError = Object.assign(new Error('socket closed'), {
          code: 'ECONNRESET',
        });
        const timeoutSpy = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValue(total.signal);
        const rejectWithSocketError = async () => {
          total.abort(timeoutReason);
          throw socketError;
        };
        if (bun) {
          vi.mocked(global.fetch).mockImplementation(rejectWithSocketError);
        } else {
          vi.mocked(mockUndiciFetch).mockImplementation(rejectWithSocketError);
        }

        try {
          await expect(
            unmanagedRequest(
              'https://example.com/path',
              { method: 'GET' },
              { timeoutMs: 60_000 },
            ),
          ).rejects.toBe(timeoutReason);
        } finally {
          timeoutSpy.mockRestore();
        }
      },
    );

    // 【補足】signal が中断されていなければ、通信エラー（TLS 失敗など）はそのまま呼び出し側へ伝える。
    it('preserves a response error when the effective signal is active', async () => {
      const networkError = new Error('TLS handshake failed');
      vi.mocked(mockUndiciFetch).mockRejectedValue(networkError);

      await expect(
        unmanagedRequest(
          'https://example.com/path',
          { method: 'GET' },
          { timeoutMs: 60_000 },
        ),
      ).rejects.toBe(networkError);
    });

    // 【補足】timeoutMs: 0 のような不正な引数は同期的に throw せず、reject された Promise として返す
    // （呼び出し側が await/catch だけで扱えるようにするため）。
    it('returns validation failures as rejected promises', async () => {
      const request = unmanagedRequest(
        'https://example.com/path',
        { method: 'GET' },
        { timeoutMs: 0 },
      );

      await expect(request).rejects.toThrow(RangeError);
    });

    // 【補足】AbortSignal.any（複数の signal を合成する比較的新しい API）が存在しない実行環境を再現し、
    // それでも呼び出し側の中断と総タイムアウトを正しく合成して中断できる（フォールバック実装が動く）ことを確認する。
    it('combines unmanaged cancellation without AbortSignal.any', async () => {
      const originalAny = AbortSignal.any;
      Object.defineProperty(AbortSignal, 'any', {
        configurable: true,
        value: undefined,
      });
      const caller = new AbortController();
      vi.mocked(mockUndiciFetch).mockImplementation(
        async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason),
              { once: true },
            );
          }),
      );

      try {
        const request = unmanagedRequest(
          'https://example.com/path',
          { method: 'GET', signal: caller.signal },
          { timeoutMs: 5000 },
        );
        caller.abort(new DOMException('caller stopped', 'AbortError'));

        await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        Object.defineProperty(AbortSignal, 'any', {
          configurable: true,
          value: originalAny,
        });
      }
    });

    // 【補足】Bun ネイティブ fetch はヘッダーサイズ上限を持たないため、fetch.ts 側で 16KB の上限を検査し、
    // 超過したら ProtocolLimitError を投げることを確認する（巨大ヘッダーによるメモリ圧迫対策）。
    it('enforces the response-header limit on Bun native fetch paths', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(
        new Response('body', {
          headers: { 'x-large': 'x'.repeat(16_384) },
        }),
      );

      await expect(
        proxiedFetch('https://example.com/path'),
      ).rejects.toMatchObject({
        name: 'ProtocolLimitError',
        code: 'protocol_limit',
        phase: 'protocol',
        limitKind: 'http_response_headers',
        limitBytes: 16_384,
      });
    });

    // 【補足】Node では requestTimeoutMs から headersTimeout/bodyTimeout を設定した専用 Agent を作り、
    // undici.fetch に dispatcher として渡す（global.fetch は使わない）。
    it('uses a per-request timeout dispatcher outside Bun', async () => {
      const timeoutDispatcher = { kind: 'timeout', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(timeoutDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts({ method: 'GET' }, { requestTimeoutMs: 600000 }),
      );

      expect(response.status).toBe(200);
      expect(Agent).toHaveBeenCalledWith({
        headersTimeout: 600000,
        bodyTimeout: 600000,
        keepAliveTimeout: 55000,
        keepAliveMaxTimeout: 60000,
        maxHeaderSize: 16384,
        connect: expect.any(Function),
      });
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://example.com/path'),
        {
          method: 'GET',
          dispatcher: timeoutDispatcher,
        },
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    // 【補足】bodyIdleTimeoutMs: 0 を明示したら undici の bodyTimeout も 0（無効）になる。長時間ストリーム用。
    it('passes explicit zero to undici to disable the stream body timeout', async () => {
      const streamDispatcher = { kind: 'stream', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(streamDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { connectTimeoutMs: 10_000, bodyIdleTimeoutMs: 0 },
        ),
      );

      expect(Agent).toHaveBeenLastCalledWith({
        headersTimeout: expect.any(Number),
        bodyTimeout: 0,
        keepAliveTimeout: 55_000,
        keepAliveMaxTimeout: 60_000,
        maxHeaderSize: 16_384,
        connect: expect.any(Function),
      });
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://example.com/path'),
        expect.objectContaining({ dispatcher: streamDispatcher }),
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    // 【補足】小数のタイムアウト値は切り上げて整数にしてから undici に渡す（1000.1 → 1001、50.1 → 51）。
    it('rounds fractional fetch timeouts before creating Node dispatchers', async () => {
      const timeoutDispatcher = { kind: 'timeout', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(timeoutDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000.1, bodyIdleTimeoutMs: 50.1 },
        ),
      );

      expect(Agent).toHaveBeenCalledWith({
        headersTimeout: 1001,
        bodyTimeout: 51,
        keepAliveTimeout: 55000,
        keepAliveMaxTimeout: 60000,
        maxHeaderSize: 16384,
        connect: expect.any(Function),
      });
    });

    // 【補足】Bun ネイティブ fetch には独自のアイドル制限（約 5 分）があり、長いタイムアウトを指定しても
    // 先に切れてしまう。そこで timeout: false で Bun 側の制限を無効化し、fetch.ts 自身のタイマーで期限を管理する。
    // 偽タイマー（vi.useFakeTimers）で時間を進め、360 秒時点ではまだ中断されず、600 秒で
    // response_headers 段階の TimeoutError になることを、直接・プロキシ・NO_PROXY 迂回の 3 経路で確認する。
    it.each(['direct', 'proxy', 'bypass'] as const)(
      'replaces Bun native idle expiry with managed deadlines on %s requests',
      async (route) => {
        vi.useFakeTimers();
        (globalThis as { Bun?: unknown }).Bun = {};
        _resetBunRuntimeCacheForTesting();
        if (route === 'bypass') process.env['NO_PROXY'] = 'example.com';
        const nativeFetch = vi.mocked(global.fetch);
        nativeFetch.mockImplementation(
          async (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(init.signal?.reason),
              );
            }),
        );
        if (route !== 'direct') setGlobalProxy('http://proxy.example.com:8080');
        const request = proxiedFetch(
          'https://example.com/path',
          withFetchTimeouts(
            {},
            { requestTimeoutMs: 600_000, bodyIdleTimeoutMs: 600_000 },
          ),
        );
        const rejection = request.catch((error: unknown) => error);
        // Bun's own idle limit would have fired by now.
        // Bun 自身のアイドル制限なら、この時点で既に発火しているはず。
        await vi.advanceTimersByTimeAsync(360_000);
        const init = nativeFetch.mock.calls[0][1];
        expect(init?.signal?.aborted).toBe(false);
        expect(init).toMatchObject({
          timeout: false,
          ...(route === 'proxy'
            ? { proxy: 'http://proxy.example.com:8080' }
            : {}),
        });
        await vi.advanceTimersByTimeAsync(240_000);
        await expect(rejection).resolves.toMatchObject({
          name: 'TimeoutError',
          message: 'Request timed out after 600000ms',
          phase: 'response_headers',
        });
      },
    );

    // 【補足】タイムアウト指定がなければ、オプションを加工せず Bun ネイティブ fetch をそのまま呼ぶ。
    it('keeps Bun native defaults when no deadline is declared', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const response = await proxiedFetch('https://example.com/path', {
        method: 'GET',
      });
      expect(await response.text()).toBe('ok');
      expect(global.fetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'GET',
      });
    });

    // 【補足】Bun でリクエストタイムアウトだけを指定した場合も、本文のアイドル期限としてその値を使い、
    // 本文が来ないまま止まる（ハングする）ことを防ぐ。
    it('retains a body deadline when only the request timeout is declared on Bun', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(
          new ReadableStream({
            start() {
              /* keep body open */
              // 本文を開いたままにする（何も送らない）
            },
          }),
        ),
      );
      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts({}, { requestTimeoutMs: 1000 }),
      );
      const rejection = response.text().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1001);
      await expect(rejection).resolves.toMatchObject({
        name: 'TimeoutError',
        message: 'Response body idle timeout after 1000ms',
      });
    });

    // 【補足】本文のチャンクが 50ms 以上届かなければ「Response body idle timeout」で本文の読み取りが失敗する。
    // `.then(成功時, 失敗時)` の形で、成功してしまったらテスト失敗、失敗時はエラー内容を検証している。
    it('applies body idle timeout to Bun direct native fetch responses', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              /* keep body open without chunks */
              // チャンクを送らずに本文を開いたままにする
            },
          }),
        ),
      );

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
        ),
      );
      const textPromise = response.text();
      const rejection = textPromise.then(
        () => {
          throw new Error('Expected response text to reject');
        },
        (error: unknown) => {
          expect(error).toMatchObject({
            name: 'TimeoutError',
            message: 'Response body idle timeout after 50ms',
          });
        },
      );

      await vi.advanceTimersByTimeAsync(51);

      await rejection;
    });

    // 【補足】アイドルタイムアウト 0 ならレスポンスをラップせず、Bun が返したオブジェクトそのものを返す。
    it('does not synthesize a Bun body timer when idle timeout is zero', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const nativeResponse = new Response(
        new ReadableStream<Uint8Array>({
          start() {
            /* keep body open without chunks */
            // チャンクを送らずに本文を開いたままにする
          },
        }),
      );
      vi.mocked(global.fetch).mockResolvedValue(nativeResponse);

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { connectTimeoutMs: 10_000, bodyIdleTimeoutMs: 0 },
        ),
      );

      expect(response).toBe(nativeResponse);
    });

    // 【補足】リクエストタイムアウト 100ms・本文アイドル 50ms の設定で、本文は 40ms 間隔で 4 チャンク届く（計 約 200ms）。
    // ヘッダー到着後はリクエストタイムアウトを解除し、本文はアイドル期限だけで監視するので、合計 100ms を超えても
    // 最後まで 'xxxx' を読めることを確認する。
    it('clears the request timeout once Bun response headers arrive when body idle timeout is active', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      const encoder = new TextEncoder();
      let internalSignal: AbortSignal | undefined;
      let chunksSent = 0;
      vi.mocked(global.fetch).mockImplementation(async (_input, init) => {
        internalSignal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              internalSignal?.addEventListener(
                'abort',
                () => {
                  controller.error(internalSignal?.reason);
                },
                { once: true },
              );
            },
            pull(controller) {
              return new Promise<void>((resolve) => {
                setTimeout(() => {
                  if (internalSignal?.aborted) {
                    controller.error(internalSignal.reason);
                    resolve();
                    return;
                  }
                  if (chunksSent >= 4) {
                    controller.close();
                  } else {
                    chunksSent++;
                    controller.enqueue(encoder.encode('x'));
                  }
                  resolve();
                }, 40);
              });
            },
          }),
        );
      });

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 100, bodyIdleTimeoutMs: 50 },
        ),
      );

      const textPromise = response.text();
      await vi.advanceTimersByTimeAsync(220);

      await expect(textPromise).resolves.toBe('xxxx');
    });

    // 【補足】利用者が本文を読み始める前はアイドル期限を数えない。読み始めが遅れただけでタイムアウトにしないため。
    it('does not apply body idle timeout before the consumer starts reading', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      const encoder = new TextEncoder();
      let chunksSent = 0;
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (chunksSent === 0) {
                chunksSent++;
                controller.enqueue(encoder.encode('x'));
              }
            },
          }),
        ),
      );

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
        ),
      );

      await vi.advanceTimersByTimeAsync(51);

      const reader = response.body!.getReader();

      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: encoder.encode('x'),
      });
    });

    // 【補足】1 チャンク目の後、次のチャンクが永遠に来ない（解決しない Promise）場合、
    // 読み取り待ちの間にアイドル期限が切れてエラーになることを確認する。
    it('applies body idle timeout while the next body read is pending', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      const encoder = new TextEncoder();
      let chunksSent = 0;
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (chunksSent === 0) {
                chunksSent++;
                controller.enqueue(encoder.encode('x'));
                return;
              }
              return new Promise<void>(() => {});
            },
          }),
        ),
      );

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
        ),
      );
      const reader = response.body!.getReader();

      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: encoder.encode('x'),
      });
      const pendingRead = reader.read();
      const rejection = pendingRead.then(
        () => {
          throw new Error('Expected reader read to reject');
        },
        (error: unknown) => {
          expect(error).toMatchObject({
            name: 'TimeoutError',
            message: 'Response body idle timeout after 50ms',
          });
        },
      );
      await vi.advanceTimersByTimeAsync(51);

      await rejection;
    });

    // 【補足】プロキシ設定中でも NO_PROXY で直接接続になった Bun の経路に、本文アイドルタイムアウトが効くことを確認する。
    it('applies body idle timeout to Bun NO_PROXY bypass responses', async () => {
      vi.useFakeTimers();
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      process.env['NO_PROXY'] = 'example.com';
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              /* keep body open without chunks */
              // チャンクを送らずに本文を開いたままにする
            },
          }),
        ),
      );

      setGlobalProxy(proxyUrl);
      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
        ),
      );
      const textPromise = response.text();
      const rejection = textPromise.then(
        () => {
          throw new Error('Expected response text to reject');
        },
        (error: unknown) => {
          expect(error).toMatchObject({
            name: 'TimeoutError',
            message: 'Response body idle timeout after 50ms',
          });
        },
      );

      await vi.advanceTimersByTimeAsync(51);

      await rejection;
    });

    // 【補足】タイムアウト用にラップした本文でも、本文を読み終えるまでは呼び出し側（upstream）の中断が
    // 内部の fetch に伝わり、中断理由（'User cancelled'）がそのまま本文読み取りのエラーになることを確認する。
    it('keeps upstream abort wired until a Bun timeout-wrapped body is consumed', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      let internalSignal: AbortSignal | undefined;
      vi.mocked(global.fetch).mockImplementation(async (_input, init) => {
        internalSignal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              return new Promise<void>((_resolve, reject) => {
                internalSignal?.addEventListener(
                  'abort',
                  () => {
                    const reason =
                      internalSignal?.reason ??
                      new DOMException('Request aborted', 'AbortError');
                    controller.error(reason);
                    reject(reason);
                  },
                  { once: true },
                );
              });
            },
          }),
        );
      });

      const upstream = new AbortController();
      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET', signal: upstream.signal },
          { requestTimeoutMs: 1000 },
        ),
      );

      const textPromise = response.text();
      upstream.abort(new DOMException('User cancelled', 'AbortError'));

      await expect(textPromise).rejects.toMatchObject({
        name: 'AbortError',
        message: 'User cancelled',
      });
    });

    // 【補足】下層ストリームの cancel() が永遠に終わらなくても、中断エラーは待たずにすぐ呼び出し側へ返す。
    // Promise.race で「1ms 以内にエラーが返るか、'pending' のままか」を判定している。
    it('does not wait for the underlying body cancel before surfacing upstream abort', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      const cancel = vi.fn(() => new Promise<void>(() => {}));
      vi.mocked(global.fetch).mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              return new Promise<void>(() => {});
            },
            cancel,
          }),
        ),
      );

      const upstream = new AbortController();
      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET', signal: upstream.signal },
          { requestTimeoutMs: 1000 },
        ),
      );
      const textPromise = response.text();
      const raced = Promise.race([
        textPromise.catch((error) => error),
        new Promise<'pending'>((resolve) =>
          setTimeout(() => resolve('pending'), 1),
        ),
      ]);

      upstream.abort(new DOMException('User cancelled', 'AbortError'));
      await vi.advanceTimersByTimeAsync(1);

      await expect(raced).resolves.toMatchObject({
        name: 'AbortError',
        message: 'User cancelled',
      });
      expect(cancel).toHaveBeenCalledWith(upstream.signal.reason);
    });

    it.each([
      {
        // 【補足】wrapResponseBodyWithCleanup（本文の終了時に cleanup を 1 回だけ呼ぶラッパー）で、本文ストリームのエラーと
        // upstream の中断（タイムアウト or 呼び出し側の中断）が競合した場合、根本原因である中断理由を優先することを確認する。
        // cleanup（dispatcher の close などの後始末）がちょうど 1 回呼ばれることも検証する。
        label: 'timeout',
        reason: new DOMException(
          'Request timed out after 60000ms',
          'TimeoutError',
        ),
      },
      {
        label: 'caller cancellation',
        reason: new DOMException('User cancelled', 'AbortError'),
      },
    ])(
      'prefers upstream $label over a competing body stream error',
      async ({ reason }) => {
        const upstream = new AbortController();
        const streamError = new Error('stream aborted');
        let sourceController:
          | ReadableStreamDefaultController<Uint8Array>
          | undefined;
        let markPullStarted: (() => void) | undefined;
        const pullStarted = new Promise<void>((resolve) => {
          markPullStarted = resolve;
        });
        const response = new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              sourceController = controller;
            },
            pull() {
              markPullStarted?.();
              return new Promise<void>(() => {});
            },
          }),
        );
        const cleanup = vi.fn();
        const wrapped = wrapResponseBodyWithCleanup(
          response,
          cleanup,
          upstream.signal,
        );

        const read = wrapped.body!.getReader().read();
        await pullStarted;
        sourceController!.error(streamError);
        upstream.abort(reason);

        await expect(read).rejects.toBe(reason);
        expect(cleanup).toHaveBeenCalledOnce();
      },
    );

    // 【補足】upstream が中断されていなければ、本文ストリームのエラーをそのまま返す（上のテストと対になるケース）。
    it('preserves a body stream error while the upstream signal is active', async () => {
      const upstream = new AbortController();
      const streamError = new Error('body read failed');
      let sourceController:
        | ReadableStreamDefaultController<Uint8Array>
        | undefined;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            sourceController = controller;
          },
        }),
      );
      const cleanup = vi.fn();
      const wrapped = wrapResponseBodyWithCleanup(
        response,
        cleanup,
        upstream.signal,
      );

      const read = wrapped.body!.getReader().read();
      sourceController!.error(streamError);

      await expect(read).rejects.toBe(streamError);
      expect(cleanup).toHaveBeenCalledOnce();
    });

    // 【補足】利用者が本文を cancel したら、
    // 1. 下層ストリームの cancel を理由付きで呼び
    // 2. その完了を待たずに内部の fetch を中断し（internalSignal.aborted）
    // 3. upstream signal に登録したリスナーを外し、タイマーも全部消す（リーク防止）
    // ことを確認する。`void cancellation.catch(...)` は未処理の reject 警告を防ぐための書き方。
    it('cancels the body before aborting Bun fetch without waiting for cancellation', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.useFakeTimers();
      const upstream = new AbortController();
      const removeListener = vi.spyOn(upstream.signal, 'removeEventListener');
      let finishCancellation!: () => void;
      const cancel = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishCancellation = resolve;
          }),
      );
      let internalSignal: AbortSignal | undefined;
      vi.mocked(global.fetch).mockImplementation(async (_input, init) => {
        internalSignal = init!.signal!;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              internalSignal!.addEventListener(
                'abort',
                () => {
                  controller.error(internalSignal!.reason);
                },
                { once: true },
              );
            },
            cancel,
          }),
        );
      });
      try {
        const response = await proxiedFetch(
          'https://example.com/path',
          withFetchTimeouts(
            { signal: upstream.signal },
            { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
          ),
        );
        const cancellation = response.body!.cancel('done');
        void cancellation.catch(() => {});
        expect(cancel).toHaveBeenCalledWith('done');
        expect(internalSignal?.aborted).toBe(true);
        expect(internalSignal?.reason).toBe('done');
        expect(removeListener).toHaveBeenCalledWith(
          'abort',
          expect.any(Function),
        );
        expect(vi.getTimerCount()).toBe(0);
        finishCancellation();
        await expect(cancellation).resolves.toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】下層の cancel が失敗したらその失敗を返しつつ、内部の fetch の中断は必ず行う。
    it('preserves underlying cancellation failures while still aborting Bun fetch', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const error = new Error('body cancellation failed');
      let internalSignal: AbortSignal | undefined;
      vi.mocked(global.fetch).mockImplementation(async (_input, init) => {
        internalSignal = init!.signal!;
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel: () => Promise.reject(error),
          }),
        );
      });
      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts({}, { bodyIdleTimeoutMs: 50 }),
      );
      await expect(response.body!.cancel()).rejects.toBe(error);
      expect(internalSignal?.aborted).toBe(true);
    });

    // 【補足】タイムアウト用に作り直した Response でも、url・redirected・type などのメタデータが
    // clone を重ねても失われないことを確認する。最後に各本文を cancel してリソースを解放する。
    it('preserves response metadata through repeated clones of a timeout-wrapped response', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const original = new Response('ok');
      Object.defineProperty(original, 'url', {
        value: 'https://example.com/path',
        configurable: true,
      });
      Object.defineProperty(original, 'redirected', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(original, 'type', {
        value: 'cors',
        configurable: true,
      });
      vi.mocked(global.fetch).mockResolvedValue(original);

      const response = await proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
        ),
      );
      const firstClone = response.clone();
      const secondClone = firstClone.clone();

      expect(firstClone.url).toBe('https://example.com/path');
      expect(firstClone.redirected).toBe(true);
      expect(firstClone.type).toBe('cors');
      expect(secondClone.url).toBe('https://example.com/path');
      expect(secondClone.redirected).toBe(true);
      expect(secondClone.type).toBe('cors');
      response.body?.cancel().catch(() => {});
      firstClone.body?.cancel().catch(() => {});
      secondClone.body?.cancel().catch(() => {});
    });

    // 【補足】fetchWithResolvedIp は、事前に解決した IP（HTTPDNS などで取得）へ接続を固定しつつ、
    // URL のホスト名は元のまま使う（Host ヘッダー・TLS の SNI・証明書検証は元のホスト名で行う）。
    // markerHeader（X-Qwen-HTTPDNS-IP）に接続先 IP を付けて送ることも確認する。Node では専用 Agent を dispatcher に使う。
    it('uses an undici dispatcher for resolved IP fetches outside Bun', async () => {
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      const response = await fetchWithResolvedIp(
        'https://api2.example.com/path',
        { method: 'GET', headers: { 'x-test': '1' } },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(response.status).toBe(200);
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://api2.example.com/path'),
        {
          method: 'GET',
          headers: {
            'x-test': '1',
            'X-Qwen-HTTPDNS-IP': '203.0.113.20',
          },
          dispatcher: resolvedDispatcher,
        },
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    // 【補足】タイムアウト指定がある場合も、タイムアウト用と IP 固定用で Agent を 2 つ作らず、
    // IP 固定の Agent 1 つにタイムアウトを設定する（そうしないと IP 固定が外れてしまう）。
    it('preserves the resolved IP dispatcher when per-request timeout is set outside Bun', async () => {
      const resolvedDispatcher = { kind: 'resolved-timeout', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(Agent).mockClear();
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));

      const response = await fetchWithResolvedIp(
        'https://api2.example.com/path',
        withFetchTimeouts({ method: 'GET' }, { requestTimeoutMs: 600000 }),
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(response.status).toBe(200);
      expect(Agent).toHaveBeenCalledTimes(1);
      expect(Agent).toHaveBeenCalledWith({
        headersTimeout: 600000,
        bodyTimeout: 600000,
        keepAliveTimeout: 55000,
        keepAliveMaxTimeout: 60000,
        maxHeaderSize: 16384,
        connect: expect.any(Function),
      });
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://api2.example.com/path'),
        {
          method: 'GET',
          headers: {
            'X-Qwen-HTTPDNS-IP': '203.0.113.20',
          },
          dispatcher: resolvedDispatcher,
        },
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    // 【補足】Bun では undici.fetch の本文が止まる不具合があるため、undici.request を使って Response に変換する。
    // 検証内容:
    // 1. undici.request に URL・ヘッダー（文字列本文には Content-Type を補う）・dispatcher が渡される
    // 2. Agent の connect が、hostname を固定 IP に、servername（SNI）を元のホスト名にして基の connector を呼ぶ
    // 3. 接続済みソケットがそのまま callback に渡る
    // 4. Bun なので Agent と connector の allowH2 が false
    it('uses the bundled undici request API for resolved IP fetches in Bun', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      const baseConnect = vi.fn();
      vi.mocked(buildConnector).mockReturnValue(baseConnect);
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse('ok'));

      const response = await fetchWithResolvedIp(
        'https://api2.example.com/path?q=1',
        { method: 'POST', headers: { 'x-test': '1' }, body: 'hi' },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(response.status).toBe(200);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockUndiciRequest).toHaveBeenCalledWith(
        new URL('https://api2.example.com/path?q=1'),
        {
          method: 'POST',
          headers: {
            'x-test': '1',
            'X-Qwen-HTTPDNS-IP': '203.0.113.20',
            'Content-Type': 'text/plain;charset=UTF-8',
          },
          body: 'hi',
          dispatcher: resolvedDispatcher,
          signal: undefined,
        },
      );
      expect(mockUndiciFetch).not.toHaveBeenCalled();

      const agentOptions = vi.mocked(Agent).mock.calls.at(-1)?.[0] as {
        connect(
          options: { servername?: string },
          callback: (...args: unknown[]) => void,
        ): void;
      };
      const callback = vi.fn();
      agentOptions.connect({ servername: 'api2.example.com' }, callback);
      expect(baseConnect).toHaveBeenCalledWith(
        {
          hostname: '203.0.113.20',
          servername: 'api2.example.com',
        },
        expect.any(Function),
      );
      const connectedSocket = { marker: 'original-socket' };
      baseConnect.mock.calls[0][1](null, connectedSocket);
      expect(callback).toHaveBeenCalledWith(null, connectedSocket);
      expect(Agent).toHaveBeenLastCalledWith(
        expect.objectContaining({ allowH2: false }),
      );
      expect(buildConnector).toHaveBeenLastCalledWith(
        expect.objectContaining({ allowH2: false }),
      );
    });

    // 【補足】URLSearchParams の本文は文字列化して application/x-www-form-urlencoded を補う。
    // ただし呼び出し側が content-type を指定していればそれを優先する（大文字小文字違いで重複させない）。
    it('preserves URLSearchParams content type on Bun resolved IP requests', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciRequest)
        .mockResolvedValueOnce(undiciResponse('default'))
        .mockResolvedValueOnce(undiciResponse('custom'));

      await fetchWithResolvedIp(
        'https://api2.example.com/form',
        {
          method: 'POST',
          body: new URLSearchParams({ query: 'hello world' }),
        },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );
      await fetchWithResolvedIp(
        'https://api2.example.com/custom-form',
        {
          method: 'POST',
          headers: { 'content-type': 'application/custom' },
          body: new URLSearchParams({ query: 'custom' }),
        },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(mockUndiciRequest).toHaveBeenNthCalledWith(
        1,
        new URL('https://api2.example.com/form'),
        expect.objectContaining({
          body: 'query=hello+world',
          headers: {
            'X-Qwen-HTTPDNS-IP': '203.0.113.20',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          },
        }),
      );
      expect(mockUndiciRequest).toHaveBeenNthCalledWith(
        2,
        new URL('https://api2.example.com/custom-form'),
        expect.objectContaining({
          body: 'query=custom',
          headers: {
            'content-type': 'application/custom',
            'X-Qwen-HTTPDNS-IP': '203.0.113.20',
          },
        }),
      );
    });

    // 【補足】Blob の本文は変換せずそのまま undici.request に渡す。
    it('passes Blob bodies directly to undici on Bun resolved IP requests', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse('ok'));
      const body = new Blob(['blob-payload'], {
        type: 'application/octet-stream',
      });

      await fetchWithResolvedIp(
        'https://api2.example.com/upload',
        { method: 'POST', body },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(mockUndiciRequest).toHaveBeenCalledWith(
        new URL('https://api2.example.com/upload'),
        expect.objectContaining({ body }),
      );
    });

    // 【補足】Web 標準の FormData は undici.request がそのまま扱えないため、multipart/form-data に
    // エンコードした Readable にして渡す。boundary（区切り文字列）がヘッダーと本文で一致することを確認する。
    it('encodes native FormData before passing it to undici.request in Bun', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse('ok'));
      const form = new FormData();
      form.append('prompt', 'hello world');

      await fetchWithResolvedIp(
        'https://api2.example.com/upload',
        { method: 'POST', body: form },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      const requestOptions = vi.mocked(mockUndiciRequest).mock
        .calls[0]?.[1] as {
        body: Readable;
        headers: Record<string, string>;
      };
      const contentType = Object.entries(requestOptions.headers).find(
        ([name]) => name.toLowerCase() === 'content-type',
      )?.[1];
      expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
      const chunks: Buffer[] = [];
      for await (const chunk of requestOptions.body) {
        chunks.push(Buffer.from(chunk));
      }
      const encodedBody = Buffer.concat(chunks).toString('utf8');
      expect(encodedBody).toContain('name="prompt"');
      expect(encodedBody).toContain('hello world');
      expect(encodedBody).toContain(
        `--${contentType?.slice('multipart/form-data; boundary='.length)}`,
      );
    });

    // 【補足】undici.request が永遠に解決しなくても、25ms のタイムアウトで response_headers 段階の
    // TimeoutError を返す（下層の Promise の完了を待たない）。
    it('surfaces Bun undici request timeouts without waiting for the transport promise', async () => {
      vi.useFakeTimers();
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciRequest).mockReturnValue(new Promise(() => {}));

      const pending = fetchWithResolvedIp(
        'https://api2.example.com/slow',
        withFetchTimeouts(undefined, { requestTimeoutMs: 25 }),
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
        },
      );

      await Promise.all([
        expect(pending).rejects.toMatchObject({
          name: 'TimeoutError',
          phase: 'response_headers',
        }),
        vi.advanceTimersByTimeAsync(25),
      ]);
    });

    // 【補足】undici.request は fetch と違い自動で解凍しないため、fetch.ts 側で gzip を解凍して本文を返す。
    // content-encoding ヘッダーは元の値のまま残る。
    it('decodes gzip responses from Bun undici request transports', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      const compressed = gzipSync('decoded-response');
      vi.mocked(mockUndiciRequest).mockResolvedValue(
        undiciResponse(compressed, {
          headers: {
            'content-encoding': 'gzip',
            'content-length': String(compressed.byteLength),
          },
        }),
      );

      const response = await fetchWithResolvedIp(
        'https://api2.example.com/compressed',
        { method: 'GET' },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(await response.text()).toBe('decoded-response');
      expect(response.headers.get('content-encoding')).toBe('gzip');
    });

    // 【補足】content-encoding が 6 重（上限 5）の異常なレスポンスで解凍処理がエラーになり本文を破棄した場合も、
    // エラーは Promise の reject として返し、本文ストリームの error イベントが uncaughtException として
    // 漏れ出さない（プロセスを落とさない）ことを captureUncaughtExceptions で確認する。
    it('does not leak an error when response decoding already destroyed the body', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(Agent).mockReturnValue({ kind: 'resolved' });

      const body = new Readable({
        read() {},
      });
      vi.mocked(mockUndiciRequest).mockResolvedValue(
        undiciResponse(body, {
          headers: {
            'content-encoding': 'gzip, gzip, gzip, gzip, gzip, gzip',
          },
        }),
      );

      const uncaught = await captureUncaughtExceptions(async () => {
        await expect(
          fetchWithResolvedIp(
            'https://api2.example.com/over-encoded',
            { method: 'GET' },
            {
              ip: '203.0.113.20',
              originalHostname: 'api2.example.com',
            },
          ),
        ).rejects.toThrow(
          'too many content-encodings in response: 6, maximum allowed is 5',
        );
      });

      expect(body.destroyed).toBe(true);
      expect(uncaught).toEqual([]);
    });

    // 【補足】IP 固定の接続で別ホストへのリダイレクト（302）を受けた場合、固定 IP は元のホスト用なので使えない。
    // そこで通常の fetch でリダイレクト先を取得し、結果の url/redirected を正しく設定することを確認する。
    it('falls back to normal fetch when a Bun resolved IP redirect crosses hosts', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();

      vi.mocked(mockUndiciRequest).mockResolvedValueOnce(
        undiciResponse(null, {
          status: 302,
          headers: { location: 'https://other.example.com/next' },
        }),
      );
      vi.mocked(global.fetch).mockResolvedValue(new Response('redirected'));

      const response = await fetchWithResolvedIp(
        'https://api2.example.com/start',
        { method: 'GET' },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(response.status).toBe(200);
      expect(response.url).toBe('https://other.example.com/next');
      expect(response.redirected).toBe(true);
      expect(mockUndiciRequest).toHaveBeenCalledOnce();
      expect(global.fetch).toHaveBeenCalledWith(
        'https://other.example.com/next',
        {
          method: 'GET',
          headers: {},
        },
      );
    });

    // 【補足】Bun では undici の dispatcher が効かないため、Bun ネイティブ fetch の proxy オプションで
    // HTTP プロキシを指定する。ここから先は Bun/Node 別のプロキシ経路と NO_PROXY の扱いのテストが続く。
    it('uses Bun native fetch proxy for HTTP proxies', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const nativeFetch = global.fetch;
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));

      setGlobalProxy(proxyUrl);

      const response = await proxiedFetch('https://example.com/path', {
        method: 'POST',
        headers: { 'x-test': '1' },
      });

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'POST',
        headers: { 'x-test': '1' },
        proxy: proxyUrl,
      });
    });

    // 【補足】リクエスト単位で proxyUrl を指定（呼び出し側で経路を確定済み）した場合は、
    // NO_PROXY に一致していてもそのプロキシを使う。
    it('uses Bun native fetch proxy for pinned per-request HTTP proxy routes', async () => {
      const proxyUrl = 'http://selected-proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      process.env['NO_PROXY'] = 'example.com';
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      const response = await proxiedFetch(
        'https://example.com/path',
        { method: 'GET' },
        { proxyUrl },
      );

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'GET',
        proxy: proxyUrl,
      });
    });

    // 【補足】Bun ネイティブのプロキシ経由 fetch にも、内部 signal を渡してリクエストタイムアウトを適用する。
    // 1000ms 経過で内部 signal が中断され、response_headers 段階の TimeoutError になることを確認する。
    it('wraps Bun native proxy fetches with request timeout support', async () => {
      vi.useFakeTimers();
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      let internalSignal: AbortSignal | undefined;
      const nativeFetch = global.fetch;
      vi.mocked(global.fetch).mockImplementation(async (_input, init) => {
        internalSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () =>
              reject(new DOMException('native fetch aborted', 'AbortError')),
            { once: true },
          );
        });
      });

      setGlobalProxy(proxyUrl);

      const responsePromise = proxiedFetch(
        'https://example.com/path',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1000, bodyIdleTimeoutMs: 50 },
        ),
      );

      expect(nativeFetch).toHaveBeenCalledWith(
        'https://example.com/path',
        expect.objectContaining({
          method: 'GET',
          proxy: proxyUrl,
          signal: expect.any(AbortSignal),
        }),
      );

      const rejection = responsePromise.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1001);
      expect(internalSignal?.aborted).toBe(true);
      await expect(rejection).resolves.toMatchObject({
        name: 'TimeoutError',
        phase: 'response_headers',
      });
    });

    // 【補足】Bun では setGlobalProxy が global.fetch を差し替えるため、proxiedFetch を使わない
    // ライブラリ等が素の fetch() を呼んでもプロキシが効く。
    it('patches global fetch in Bun so direct fetch uses native proxy support', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const nativeFetch = global.fetch;
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));

      setGlobalProxy(proxyUrl);

      const response = await fetch('https://example.com/path', {
        method: 'GET',
      });

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'GET',
        proxy: proxyUrl,
      });
    });

    // 【補足】差し替えた global.fetch でも、NO_PROXY に一致する宛先には proxy オプションを付けない。
    it('bypasses Bun native proxy support when NO_PROXY matches', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      process.env['NO_PROXY'] = 'example.com';
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      const response = await fetch('https://example.com/path', {
        method: 'GET',
      });

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'GET',
      });
    });

    // 【補足】Node では NO_PROXY 一致時に ProxyAgent ではなく直接接続の Agent を dispatcher に使う。
    it('bypasses the Node proxy dispatcher when NO_PROXY matches', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      const directDispatcher = { kind: 'direct' };
      const proxyDispatcher = { kind: 'proxy' };
      vi.mocked(Agent).mockReturnValue(directDispatcher);
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      process.env['NO_PROXY'] = 'example.com';
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      const response = await proxiedFetch('https://example.com/path', {
        method: 'GET',
      });

      expect(response.status).toBe(200);
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://example.com/path'),
        {
          method: 'GET',
          dispatcher: directDispatcher,
        },
      );
      expect(nativeFetch).not.toHaveBeenCalled();
    });

    // 【補足】NO_PROXY に一致しない（internal.example.com のみ除外）宛先は ProxyAgent を使う。
    it('uses the Node proxy dispatcher when NO_PROXY does not match', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      const proxyDispatcher = { kind: 'proxy' };
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      process.env['NO_PROXY'] = 'internal.example.com';
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      await proxiedFetch('https://example.com/path', { method: 'GET' });

      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://example.com/path'),
        {
          method: 'GET',
          dispatcher: proxyDispatcher,
        },
      );
      expect(nativeFetch).not.toHaveBeenCalled();
    });

    // 【補足】Node でも proxyUrl を指定すれば、グローバルのプロキシや NO_PROXY を読み直さず、
    // 指定されたプロキシ用の ProxyAgent を作って使う（経路判断と実際の通信の食い違いを防ぐ）。
    it('uses a per-request proxy URL instead of re-reading global proxy state', async () => {
      const globalProxyDispatcher = { kind: 'global-proxy' };
      const selectedProxyDispatcher = { kind: 'selected-proxy' };
      vi.mocked(ProxyAgent)
        .mockReturnValueOnce(globalProxyDispatcher)
        .mockReturnValueOnce(selectedProxyDispatcher);
      process.env['NO_PROXY'] = 'example.com';
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy('http://global-proxy.example.com:8080');
      await proxiedFetch(
        'https://example.com/path',
        { method: 'GET' },
        { proxyUrl: 'http://selected-proxy.example.com:8080' },
      );

      expect(ProxyAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: 'http://selected-proxy.example.com:8080',
        }),
      );
      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://example.com/path'),
        {
          method: 'GET',
          dispatcher: selectedProxyDispatcher,
        },
      );
      expect(nativeFetch).not.toHaveBeenCalled();
    });

    // 【補足】file: など HTTP(S) 以外の宛先はプロキシを通さない。
    it('bypasses the Node proxy dispatcher for unsupported target protocols', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      const proxyDispatcher = { kind: 'proxy' };
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      await proxiedFetch('file:///tmp/test-test', { method: 'GET' });

      expect(mockUndiciFetch).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ method: 'GET' }),
      );
      const [, callInit] = vi.mocked(mockUndiciFetch).mock.calls.at(-1)!;
      expect((callInit as { dispatcher?: unknown }).dispatcher).not.toBe(
        proxyDispatcher,
      );
      expect(nativeFetch).not.toHaveBeenCalled();
    });

    // 【補足】NO_PROXY の IPv6 アドレス＋ポート指定（[2001:db8::1]:8443）も正しく一致判定できることを確認する。
    it('bypasses the Bun proxy when NO_PROXY matches an IPv6 host and port', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      process.env['NO_PROXY'] = '[2001:db8::1]:8443';
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));

      setGlobalProxy(proxyUrl);

      const response = await fetch('https://[2001:db8::1]:8443/path');

      expect(response.status).toBe(200);
    });

    // 【補足】http:// の宛先も Bun ネイティブのプロキシを経由する（クエリ文字列もそのまま）。
    it('passes HTTP targets through Bun native proxy support', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      const response = await proxiedFetch('http://example.com/path?q=1', {
        method: 'POST',
      });

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith('http://example.com/path?q=1', {
        method: 'POST',
        proxy: proxyUrl,
      });
    });

    // 【補足】プロキシ URL に含まれる認証情報（user:pass@）を削らずに Bun へ渡す。
    it('preserves proxy URL credentials for Bun native proxy support', async () => {
      const proxyUrl = 'http://user:pass@proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      await proxiedFetch('https://example.com/path', { method: 'GET' });

      expect(nativeFetch).toHaveBeenCalledWith('https://example.com/path', {
        method: 'GET',
        proxy: proxyUrl,
      });
    });

    // 【補足】https:// のプロキシ（プロキシまでの通信も TLS）も Bun ネイティブで扱える。
    it('uses Bun native proxy support for HTTPS proxy URLs', async () => {
      const proxyUrl = 'https://proxy.example.com:8443';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      await proxiedFetch('http://example.com/path', { method: 'GET' });

      expect(nativeFetch).toHaveBeenCalledWith('http://example.com/path', {
        method: 'GET',
        proxy: proxyUrl,
      });
    });

    // 【補足】Bun ネイティブ fetch は SOCKS5 を扱えないため、Bun でも SOCKS5 は undici の ProxyAgent ＋
    // undici.request で送る。タイムアウトも ProxyAgent と request の両方に渡る。
    it('routes SOCKS5 through undici ProxyAgent in Bun', async () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';
      const proxyDispatcher = { kind: 'socks-proxy', close: vi.fn() };
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      const response = await proxiedFetch(
        'http://example.com/path?q=1',
        withFetchTimeouts({ method: 'GET' }, { requestTimeoutMs: 300_000 }),
      );

      expect(response.status).toBe(200);
      expect(ProxyAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          uri: proxyUrl,
          headersTimeout: 300000,
          bodyTimeout: 300000,
        }),
      );
      expect(Pool).not.toHaveBeenCalled();
      expect(mockUndiciRequest).toHaveBeenCalledWith(
        new URL('http://example.com/path?q=1'),
        {
          method: 'GET',
          headers: undefined,
          body: undefined,
          dispatcher: proxyDispatcher,
          signal: expect.any(AbortSignal),
          headersTimeout: 300000,
          bodyTimeout: 300000,
        },
      );
      // Bun's native fetch ignores undici's dispatcher option, so routing the
      // request through it would silently bypass the proxy.
      // Bun のネイティブ fetch は undici の dispatcher オプションを無視するので、
      // そちらに流すとプロキシを黙って迂回してしまう。
      expect(nativeFetch).not.toHaveBeenCalled();
    });

    // 【補足】リクエストタイムアウトは headersTimeout、本文アイドルタイムアウトは bodyTimeout に対応づけて渡す。
    it('passes SOCKS request and body-idle timeouts to ProxyAgent and undici.request', async () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';
      const proxyDispatcher = { kind: 'socks-proxy', close: vi.fn() };
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse('ok'));

      setGlobalProxy(proxyUrl);

      await proxiedFetch(
        'http://example.com/slow',
        withFetchTimeouts(
          { method: 'GET' },
          { requestTimeoutMs: 1_000, bodyIdleTimeoutMs: 2_000 },
        ),
      );

      expect(ProxyAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uri: proxyUrl,
          headersTimeout: 1000,
          bodyTimeout: 2000,
        }),
      );
      expect(mockUndiciRequest).toHaveBeenCalledWith(
        new URL('http://example.com/slow'),
        expect.objectContaining({
          dispatcher: proxyDispatcher,
          headersTimeout: 1000,
          bodyTimeout: 2000,
        }),
      );
    });

    // 【補足】Bun の Readable.toWeb() には、キャンセル後に enqueue してプロセス例外を起こす不具合があるため、
    // fetch.ts は独自の pull 型ブリッジで Node ストリームを Web ストリームに変換する。toWeb が呼ばれないこと、
    // 後から push した本文がストリームとして読めることを確認する。
    it('streams a SOCKS response body without going through Readable.toWeb', async () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';
      const body = new Readable({
        read() {
          // The test controls when the transport body completes.
          // 転送側の本文がいつ完了するかはテストが制御する。
        },
      });
      const proxyDispatcher = { close: vi.fn() };
      const toWebSpy = vi.spyOn(Readable, 'toWeb');
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse(body));

      try {
        setGlobalProxy(proxyUrl);
        const response = await proxiedFetch(
          'http://example.com/stream',
          withFetchTimeouts(
            { method: 'GET' },
            { requestTimeoutMs: 300_000, bodyIdleTimeoutMs: 0 },
          ),
        );

        expect(toWebSpy).not.toHaveBeenCalled();

        body.push('payload');
        body.push(null);

        await expect(response.text()).resolves.toBe('payload');
      } finally {
        toWebSpy.mockRestore();
      }
    });

    // 【補足】Bun 固有の tls オプション（証明書検証の無効化など）は SOCKS 経路では効かないため、
    // 黙って無視せずエラーにする（セキュリティ設定が適用されたと誤解させないため）。
    it('rejects per-request Bun TLS options on SOCKS instead of silently ignoring them', async () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(ProxyAgent).mockReturnValue({ close: vi.fn() });

      setGlobalProxy(proxyUrl);

      await expect(
        proxiedFetch('http://example.com/path', {
          method: 'GET',
          tls: { rejectUnauthorized: false },
        } as RequestInit),
      ).rejects.toThrow('Per-request tls options are not supported');
    });

    // 【補足】undici.request は自動でリダイレクトを追わないので fetch.ts が手動で追う。その際、
    // 別オリジンへのリダイレクトでは Authorization や Cookie を外して送る（認証情報の漏洩防止。ブラウザの fetch と同じ挙動）。
    it('strips credentials across cross-origin redirects in Bun', async () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';
      const proxyDispatcher = { kind: 'socks-proxy', close: vi.fn() };
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciRequest)
        .mockResolvedValueOnce(
          undiciResponse(null, {
            status: 302,
            headers: { location: 'http://other.example.com/next' },
          }),
        )
        .mockResolvedValueOnce(undiciResponse('redirected'));

      setGlobalProxy(proxyUrl);
      const response = await proxiedFetch(
        'http://example.com/start',
        withFetchTimeouts(
          {
            method: 'GET',
            headers: {
              authorization: 'Bearer secret',
              cookie: 'session=secret',
            },
          },
          { requestTimeoutMs: 300_000 },
        ),
      );

      expect(await response.text()).toBe('redirected');
      expect(response.url).toBe('http://other.example.com/next');
      expect(response.redirected).toBe(true);
      expect(mockUndiciRequest).toHaveBeenCalledTimes(2);
      expect(mockUndiciRequest).toHaveBeenNthCalledWith(
        2,
        new URL('http://other.example.com/next'),
        {
          method: 'GET',
          headers: {},
          body: undefined,
          dispatcher: proxyDispatcher,
          signal: expect.any(AbortSignal),
          headersTimeout: 300000,
          bodyTimeout: 300000,
        },
      );
    });

    // 【補足】Web の ReadableStream のリクエスト本文は、undici.request が扱える Node の Readable に変換して渡す。
    // duplex: 'half' はストリーム本文を送るときに Node の fetch が要求するオプション。
    it('converts Bun SOCKS streaming request bodies for undici.request', async () => {
      const proxyUrl = 'socks5://proxy.example.com:1080';
      const proxyDispatcher = { kind: 'socks-proxy', close: vi.fn() };
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciRequest).mockResolvedValue(undiciResponse('ok'));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('abc'));
          controller.close();
        },
      });

      setGlobalProxy(proxyUrl);
      await proxiedFetch(
        'http://example.com/upload',
        withFetchTimeouts(
          {
            method: 'POST',
            body,
            // @ts-expect-error -- Node fetch requires duplex for stream bodies.
            duplex: 'half',
          },
          { requestTimeoutMs: 300_000 },
        ),
      );

      expect(mockUndiciRequest).toHaveBeenCalledWith(
        new URL('http://example.com/upload'),
        {
          method: 'POST',
          headers: undefined,
          body: expect.any(Readable),
          dispatcher: proxyDispatcher,
          signal: expect.any(AbortSignal),
          headersTimeout: 300000,
          bodyTimeout: 300000,
        },
      );
    });

    // 【補足】Request オブジェクトをそのまま渡した場合も、加工せず proxy オプションだけ付けて Bun に渡す。
    it('passes Request objects through Bun native proxy support', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      const request = new Request('http://example.com/items', {
        method: 'PUT',
        headers: { 'x-request': '1' },
        body: 'hello',
      });
      const response = await proxiedFetch(request);

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith(request, {
        proxy: proxyUrl,
      });
    });

    // 【補足】HTTP プロキシ経路ではストリーム本文も変換せず、そのまま Bun ネイティブ fetch に渡す。
    it('passes streaming request bodies through Bun native proxy support', async () => {
      const proxyUrl = 'http://proxy.example.com:8080';
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(global.fetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('abc'));
          controller.close();
        },
      });

      const response = await proxiedFetch('http://example.com/upload', {
        method: 'POST',
        body: stream,
        // @ts-expect-error -- Node fetch requires duplex for stream bodies.
        duplex: 'half',
      });

      expect(response.status).toBe(200);
      expect(nativeFetch).toHaveBeenCalledWith('http://example.com/upload', {
        method: 'POST',
        body: stream,
        duplex: 'half',
        proxy: proxyUrl,
      });
    });

    // 【補足】同じホストへのリダイレクトなら、固定 IP の dispatcher を使い続ける。
    // 302 リダイレクトでは POST が GET に変わり本文も送らない（HTTP の仕様どおり）ことも確認する。
    it('keeps the resolved-IP dispatcher across same-host redirects in Bun', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      const resolvedDispatcher = { kind: 'resolved', close: vi.fn() };
      vi.mocked(Agent).mockReturnValue(resolvedDispatcher);
      vi.mocked(mockUndiciRequest)
        .mockResolvedValueOnce(
          undiciResponse(null, {
            status: 302,
            headers: { location: 'http://api2.example.com/next' },
          }),
        )
        .mockResolvedValueOnce(undiciResponse('ok'));

      const response = await fetchWithResolvedIp(
        'http://api2.example.com/start',
        { method: 'POST', body: 'payload' },
        {
          ip: '203.0.113.20',
          originalHostname: 'api2.example.com',
          markerHeader: 'X-Qwen-HTTPDNS-IP',
        },
      );

      expect(response.status).toBe(200);
      expect(response.url).toBe('http://api2.example.com/next');
      expect(response.redirected).toBe(true);
      expect(mockUndiciRequest).toHaveBeenCalledTimes(2);
      expect(mockUndiciRequest).toHaveBeenNthCalledWith(
        2,
        new URL('http://api2.example.com/next'),
        {
          method: 'GET',
          body: undefined,
          headers: {
            'X-Qwen-HTTPDNS-IP': '203.0.113.20',
          },
          dispatcher: resolvedDispatcher,
          signal: undefined,
        },
      );
    });

    // 【補足】SSE（Server-Sent Events）のストリームを、最初のデータが届く前にタイムアウトで cancel したケース。
    // undici の本文は終了前に破棄されると AbortError を error イベントとして発行するため、
    // fetch.ts が受け皿（no-op のリスナー）を付けずに破棄すると uncaughtException でプロセスが落ちる。
    // それが起きないことを captureUncaughtExceptions で確認する。
    it('cancels an unconsumed undici body without leaking an uncaught abort error', async () => {
      (globalThis as { Bun?: unknown }).Bun = {};
      _resetBunRuntimeCacheForTesting();
      vi.mocked(Agent).mockReturnValue({ kind: 'resolved' });

      // Mimic undici's BodyReadable: destroying a body that has not ended
      // synthesizes `AbortError: Request aborted` and emits it as an 'error'
      // event. Without a sink that event escapes as an uncaughtException.
      // undici の BodyReadable を模倣する: 終了していない本文を破棄すると
      // `AbortError: Request aborted` を合成して 'error' イベントとして発行する。
      // 受け皿がなければ、そのイベントは uncaughtException として漏れ出す。
      class SynthesizingAbortBody extends Readable {
        override _read(): void {}
        override _destroy(
          error: Error | null,
          callback: (error: Error | null) => void,
        ): void {
          callback(
            error ??
              Object.assign(new Error('Request aborted'), {
                name: 'AbortError',
                code: 'UND_ERR_ABORTED',
              }),
          );
        }
      }

      const body = new SynthesizingAbortBody();
      vi.mocked(mockUndiciRequest).mockResolvedValue(
        undiciResponse(body, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      );

      const response = await fetchWithResolvedIp(
        'http://api3.example.com/sse',
        { method: 'POST', body: 'payload' },
        { ip: '203.0.113.30', originalHostname: 'api3.example.com' },
      );

      const uncaught = await captureUncaughtExceptions(async () => {
        // The first-payload deadline cancels the response before any iterator
        // consumed it.
        // 最初のペイロードの期限切れにより、どのイテレーターも読む前にレスポンスが cancel される。
        await response.body?.cancel(
          new Error('Model stream timed out before first payload after 60s'),
        );
      });

      expect(uncaught).toEqual([]);
      expect(body.destroyed).toBe(true);
    });

    // 【補足】Node では Bun 用の proxy オプションを使わず、ProxyAgent を dispatcher として undici.fetch に渡す。
    it('uses a Node dispatcher outside Bun instead of Bun proxy options', async () => {
      const proxyUrl = 'http://proxy.example.com';
      const proxyDispatcher = { kind: 'proxy' };
      vi.mocked(ProxyAgent).mockReturnValue(proxyDispatcher);
      vi.mocked(mockUndiciFetch).mockResolvedValue(new Response('ok'));
      const nativeFetch = global.fetch;

      setGlobalProxy(proxyUrl);
      await proxiedFetch('https://example.com', { method: 'GET' });

      expect(mockUndiciFetch).toHaveBeenCalledWith(
        new URL('https://example.com'),
        {
          method: 'GET',
          dispatcher: proxyDispatcher,
        },
      );
      expect(nativeFetch).not.toHaveBeenCalled();
    });
  });
});
