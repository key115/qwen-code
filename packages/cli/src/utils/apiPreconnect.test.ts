/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  preconnectApi,
  resetPreconnectState,
  waitForPreconnect,
} from './apiPreconnect.js';

// 【補足】このファイルの役割: apiPreconnect.ts（起動直後に API サーバーへ HEAD リクエストを投げて
// TCP+TLS 接続を温めておき、最初の LLM 呼び出しを 100〜200ms 速くする仕組み）の単体テスト。
// 本体は startup/startup-prefetch.ts から preconnectApi(authType, { resolvedBaseUrl, proxy }) として呼ばれる。
// 検証している観点:
//   - 事前接続を省く条件（カスタム CA、環境変数での無効化、サンドボックス、プロキシ未設定）
//   - 送信先 URL の選び方（既知の既定エンドポイントだけ許可し、なりすましドメインやカスタム URL には送らない）
//   - 1 プロセスで 1 回だけ送ること、失敗しても例外を投げないこと
//   - ログに出すエラーメッセージからプロキシの認証情報を伏せる（redact）こと
// 実際のネットワークには出ないよう、undici の fetch と core の共有ディスパッチャーをモックしている。

// Mock the shared dispatcher functions from core
//
// 日本語
// core の共有ディスパッチャー関数をモックする。
// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこで参照するモック変数は vi.hoisted() の中で作る必要がある（普通の const だと未初期化で参照エラーになる）。
// ディスパッチャーは中身を確認できるよう { fake: 'dispatcher' } というダミーを返す。
const { mockGetOrCreateSharedDispatcher, mockDebugLogger } = vi.hoisted(() => {
  const dispatcher = { fake: 'dispatcher' };
  const mockDebugLogger = { debug: vi.fn() };
  return {
    mockGetOrCreateSharedDispatcher: vi.fn(() => dispatcher),
    mockDebugLogger,
  };
});

// Mock fetch. apiPreconnect.ts now uses `import { fetch } from 'undici'`
// rather than the global fetch, so we have to intercept the module export —
// vi.stubGlobal('fetch', …) would not catch the named import.
//
// 日本語
// fetch をモックする。apiPreconnect.ts は現在 `import { fetch } from 'undici'` を
// 使っているので、グローバルの fetch ではなくモジュールのエクスポートを差し替える。
// vi.stubGlobal('fetch', …) では名前付きインポートに届かない。
const { mockFetch } = vi.hoisted(() => ({
  mockFetch: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: mockFetch,
  };
});
// 【補足】core は実物を読み込んだうえで一部だけ差し替える（部分モック）。
// - detectRuntime: 常に 'node' を返し、Node 以外では事前接続しない分岐を通らないようにする
// - createDebugLogger: ログ出力内容を検証するためモックのロガーを返す
// - redactProxyCredentials: 認証情報の伏せ字処理は実物を使い、本当に伏せられるかを確かめる
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    AuthType: {
      USE_OPENAI: 'openai',
      USE_ANTHROPIC: 'anthropic',
      USE_GEMINI: 'gemini',
    },
    createDebugLogger: () => mockDebugLogger,
    detectRuntime: () => 'node',
    getOrCreateSharedDispatcher: mockGetOrCreateSharedDispatcher,
    redactProxyCredentials: actual.redactProxyCredentials,
  };
});

describe('apiPreconnect', () => {
  // 【補足】「送信済み」フラグはモジュールスコープの状態なので毎回リセットする。
  // プロキシ・CA・サンドボックス関連の環境変数も消し、開発者の環境設定にテスト結果が左右されないようにする。
  beforeEach(() => {
    resetPreconnectState();
    mockFetch.mockClear();
    mockFetch.mockResolvedValue(undefined);
    mockGetOrCreateSharedDispatcher.mockClear();
    mockDebugLogger.debug.mockClear();
    delete process.env['HTTPS_PROXY'];
    delete process.env['https_proxy'];
    delete process.env['HTTP_PROXY'];
    delete process.env['http_proxy'];
    delete process.env['QWEN_CODE_DISABLE_PRECONNECT'];
    delete process.env['NODE_EXTRA_CA_CERTS'];
    delete process.env['SANDBOX'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】NODE_EXTRA_CA_CERTS（社内プロキシ用の独自ルート証明書など）が設定されている環境では、
  // TLS の扱いが変わるため事前接続をしない。
  describe('shouldSkipPreconnect', () => {
    it('should skip when NODE_EXTRA_CA_CERTS is set', () => {
      process.env['NODE_EXTRA_CA_CERTS'] = '/path/to/ca.pem';
      preconnectApi('qwen-oauth', { proxy: 'http://proxy.example.com:8080' });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // 【補足】設定から解決された baseUrl（resolvedBaseUrl）の扱い。
  // 既知の既定エンドポイント（OpenAI、DashScope の各リージョンなど）のときだけ、その URL に送る。
  // ユーザー独自の URL や `api.openai.com.malicious.com` のような偽装サブドメインには送らない
  // （起動時に勝手に任意のサーバーへ通信しないための安全策）。
  // URL でない番兵値（'DYNAMIC_QWEN_OAUTH_BASE_URL' など）や未指定なら authType ごとの既定 URL を使う。
  // 送信は非同期（fire-and-forget）なので、fetch 呼び出しを確認する前に waitForPreconnect() で完了を待つ。
  describe('resolvedBaseUrl handling', () => {
    it('should use resolvedBaseUrl when it is a default URL', async () => {
      preconnectApi('openai', {
        resolvedBaseUrl: 'https://api.openai.com/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.openai.com/v1',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should skip when resolvedBaseUrl is a custom (non-default) URL', () => {
      preconnectApi('openai', {
        resolvedBaseUrl: 'https://custom.api.com/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip when resolvedBaseUrl is a subdomain-spoofed URL', () => {
      preconnectApi('openai', {
        resolvedBaseUrl: 'https://api.openai.com.malicious.com/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should use resolvedBaseUrl when it is a dashscope compatible-mode URL', async () => {
      preconnectApi('openai', {
        resolvedBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should skip when resolvedBaseUrl is a dashscope subdomain-spoofed URL', () => {
      preconnectApi('openai', {
        resolvedBaseUrl: 'https://dashscope.aliyuncs.com.malicious.com/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should accept DashScope regional endpoint (sg-singapore)', async () => {
      preconnectApi('openai', {
        resolvedBaseUrl:
          'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should accept DashScope regional endpoint (us-virginia)', async () => {
      preconnectApi('openai', {
        resolvedBaseUrl: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should accept DashScope regional endpoint (cn-hongkong)', async () => {
      preconnectApi('openai', {
        resolvedBaseUrl:
          'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should fall back to authType default when resolvedBaseUrl is a non-URL sentinel', async () => {
      preconnectApi('qwen-oauth', {
        resolvedBaseUrl: 'DYNAMIC_QWEN_OAUTH_BASE_URL',
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://coding.dashscope.aliyuncs.com',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should fall back to default URL when resolvedBaseUrl is undefined', async () => {
      preconnectApi('qwen-oauth', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://coding.dashscope.aliyuncs.com',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });
  });

  // 【補足】事前接続の基本動作: authType ごとの既定 URL、共有ディスパッチャーの受け渡し、
  // 二重送信の防止、条件が揃わなかった場合の再試行、エラー時の扱いを検証する。
  describe('preconnect behavior', () => {
    it('should use default baseUrl for qwen-oauth', async () => {
      preconnectApi('qwen-oauth', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://coding.dashscope.aliyuncs.com',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should use default baseUrl for openai', async () => {
      preconnectApi('openai', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.openai.com',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    it('should use default baseUrl for anthropic', async () => {
      preconnectApi('anthropic', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.anthropic.com',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    // 【補足】HEAD リクエストに、SDK クライアントと同じ共有ディスパッチャー（undici の接続プール）を渡すことを確認する。
    // 別のプールで温めても後続の API 呼び出しでは再利用されず、事前接続の意味がなくなるため。
    it('should pass shared dispatcher on Node.js runtime', async () => {
      preconnectApi('qwen-oauth', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          dispatcher: { fake: 'dispatcher' },
        }),
      );
    });

    it('should pass configured proxy to shared dispatcher', async () => {
      preconnectApi('qwen-oauth', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockGetOrCreateSharedDispatcher).toHaveBeenCalledWith(
        'http://proxy.example.com:8080',
      );
    });

    // 【補足】2 回呼ばれても HEAD リクエストは 1 回だけ（authType が違っても 2 回目は無視される）。
    it('should not fire twice', async () => {
      preconnectApi('qwen-oauth', {
        proxy: 'http://proxy.example.com:8080',
      });
      preconnectApi('openai', { proxy: 'http://proxy.example.com:8080' });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // 【補足】送信先 URL が決まらず送れなかった場合は「送信済み」にしないので、後の呼び出しで送れることを確認する。
    it('should retry when targetUrl was unavailable on first call', async () => {
      // First call: unknown authType, no resolvedBaseUrl → no targetUrl
      //
      // 日本語
      // 1 回目は認証種別が不明で resolvedBaseUrl もなく、targetUrl が得られない。
      preconnectApi('unknown-auth', {
        proxy: 'http://proxy.example.com:8080',
      });
      expect(mockFetch).not.toHaveBeenCalled();

      // Second call: valid authType → should fire
      //
      // 日本語
      // 2 回目は有効な認証種別なので、事前接続が実行されるはず。
      preconnectApi('qwen-oauth', {
        proxy: 'http://proxy.example.com:8080',
      });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://coding.dashscope.aliyuncs.com',
        expect.objectContaining({ method: 'HEAD' }),
      );
    });

    // 【補足】プロキシ未設定時は SDK が組み込み fetch の独自プールを使うので、undici のプールを温めても無駄。
    // ディスパッチャーも作らず、理由をデバッグログに残すことを確認する。
    it('should skip dispatcher creation when no proxy configured', () => {
      preconnectApi('qwen-oauth');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockGetOrCreateSharedDispatcher).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Skipping preconnect dispatcher: no proxy configured',
      );
    });

    it('should allow a later proxy preconnect after a no-proxy skip', async () => {
      // First call: no proxy, no useful undici pool to warm.
      //
      // 日本語
      // 1 回目はプロキシがなく、事前接続しても使われる undici のプールがない。
      preconnectApi('qwen-oauth');
      expect(mockFetch).not.toHaveBeenCalled();

      // Second call: proxy is now available, so preconnect should still fire.
      //
      // 日本語
      // 2 回目はプロキシを利用できるので、事前接続が実行されるはず。
      preconnectApi('qwen-oauth', { proxy: 'http://proxy.example.com:8080' });
      await waitForPreconnect();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockGetOrCreateSharedDispatcher).toHaveBeenCalledWith(
        'http://proxy.example.com:8080',
      );
    });

    // 【補足】ここから 4 件はエラー処理。事前接続は最適化に過ぎないので、fetch やディスパッチャー作成が
    // 失敗しても呼び出し元（起動処理）に例外を伝えない。ログに残すエラーメッセージからは
    // プロキシ URL の認証情報（token@、user:pass@）を `<redacted>` に置き換え、デバッグログ経由の漏洩を防ぐ。
    it('should handle fetch errors gracefully', async () => {
      mockFetch.mockRejectedValue(new Error('Network error'));
      // Should not throw
      //
      // 日本語
      // 例外を投げないこと。
      expect(() =>
        preconnectApi('qwen-oauth', { proxy: 'http://proxy.example.com:8080' }),
      ).not.toThrow();
    });

    it('should redact proxy credentials from async fetch errors', async () => {
      mockFetch.mockRejectedValue(
        new Error('connect ECONNREFUSED token@proxy.local:8080'),
      );
      preconnectApi('qwen-oauth', {
        proxy: 'http://token@proxy.local:8080',
      });

      await waitForPreconnect();

      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Preconnect failed (ignored): Error: connect ECONNREFUSED <redacted>@proxy.local:8080',
      );
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('token@'),
      );
    });

    it('should handle dispatcher errors gracefully', () => {
      mockGetOrCreateSharedDispatcher.mockImplementation(() => {
        throw new Error('Failed to create dispatcher');
      });
      expect(() =>
        preconnectApi('qwen-oauth', { proxy: 'http://proxy.example.com:8080' }),
      ).not.toThrow();
    });

    it('should redact proxy credentials from dispatcher errors', async () => {
      mockGetOrCreateSharedDispatcher.mockImplementation(() => {
        throw new Error('connect ECONNREFUSED user:pass@proxy.local:8080');
      });

      preconnectApi('qwen-oauth', {
        proxy: 'http://user:pass@proxy.local:8080',
      });

      await waitForPreconnect();

      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'Preconnect failed (ignored): Error: connect ECONNREFUSED <redacted>@proxy.local:8080',
      );
      expect(mockDebugLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('user:pass@'),
      );
    });

    // 【補足】環境変数 QWEN_CODE_DISABLE_PRECONNECT=1 での明示的な無効化と、サンドボックス内での省略を確認する。
    // サンドボックス起動時はプロセスがコンテナ内で再起動されるので、親プロセスで温めた接続は使われない。
    it('should skip when QWEN_CODE_DISABLE_PRECONNECT is set', () => {
      process.env['QWEN_CODE_DISABLE_PRECONNECT'] = '1';
      preconnectApi('qwen-oauth', { proxy: 'http://proxy.example.com:8080' });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip in sandbox mode', () => {
      process.env['SANDBOX'] = '1';
      preconnectApi('qwen-oauth', { proxy: 'http://proxy.example.com:8080' });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
