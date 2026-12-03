/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: proxy.ts の installEnvironmentProxy() の単体テスト。
// installEnvironmentProxy は undici（Node.js 組み込み fetch の実装ライブラリ）の EnvHttpProxyAgent を
// グローバル dispatcher（全 fetch が使う通信エージェント）に設定し、環境変数 HTTP_PROXY / HTTPS_PROXY / NO_PROXY に
// 従ってプロキシ経由で通信できるようにする。main.ts と auto-recall.ts の起動時に呼ばれる。
// Node.js の fetch は既定ではこれらの環境変数を見ないため、社内プロキシ環境で動かすにはこの設定が必要。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvHttpProxyAgent } from 'undici';

// 【補足】setGlobalDispatcher だけをモックにし（他の undici の export は本物）、テストがプロセス全体の fetch 設定を
// 書き換えてしまわないようにしつつ、何が設定されたかを検査する。
const setGlobalDispatcher = vi.hoisted(() => vi.fn());

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  setGlobalDispatcher,
}));

beforeEach(() => {
  setGlobalDispatcher.mockReset();
});

describe('installEnvironmentProxy', () => {
  // 【補足】EnvHttpProxyAgent のインスタンスが作られ、それがグローバル dispatcher に設定されることを確認する。
  // 後始末として dispatcher.destroy() で接続プールを閉じる。
  it('installs an environment-aware HTTP dispatcher', async () => {
    const { installEnvironmentProxy } = await import('./proxy.js');

    const dispatcher = installEnvironmentProxy();

    expect(dispatcher).toBeInstanceOf(EnvHttpProxyAgent);
    expect(setGlobalDispatcher).toHaveBeenCalledWith(dispatcher);
    await dispatcher.destroy();
  });

  // 【補足】dispatcher の設定で例外が起きた場合、元のエラー内容（プロキシの URL や資格情報を含みうる）を出さず、
  // 確認すべき環境変数名だけを示す固定メッセージの ConfigurationError に変換することを確認する。
  it('converts dispatcher failures to a sanitized configuration error', async () => {
    setGlobalDispatcher.mockImplementation(() => {
      throw new Error('secret proxy detail');
    });
    const { installEnvironmentProxy } = await import('./proxy.js');

    expect(() => installEnvironmentProxy()).toThrow(
      'Proxy environment configuration is invalid. Check HTTP_PROXY, HTTPS_PROXY, and NO_PROXY.',
    );
  });

  // 【補足】モックではなく本物の EnvHttpProxyAgent に不正な HTTP_PROXY（URL でない文字列）を渡し、同じ固定メッセージのエラーになることを確認する。
  it('rejects a malformed proxy environment value via the real dispatcher', async () => {
    const { installEnvironmentProxy } = await import('./proxy.js');
    // Undici prefers the lowercase variable, so an inherited value must not
    // shadow the malformed uppercase one this test provides.
    // （訳）undici は小文字の環境変数を優先するため、継承した値がこのテストで与える不正な大文字の値を隠してしまわないようにする。
    vi.stubEnv('http_proxy', undefined);
    vi.stubEnv('HTTP_PROXY', 'not a URL');
    try {
      expect(() => installEnvironmentProxy()).toThrow(
        'Proxy environment configuration is invalid. Check HTTP_PROXY, HTTPS_PROXY, and NO_PROXY.',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
