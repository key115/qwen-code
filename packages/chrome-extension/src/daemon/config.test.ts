/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Chrome 拡張機能がデーモン（ローカルで動く qwen サーバー）の
// 接続先を決める `config.ts` のテスト。
// 主な検証点は、`chrome.storage.local` に保存された接続先 URL がループバック（127.0.0.1 /
// localhost / ::1）以外なら無視して既定値に戻すこと（セキュリティ上の防御）と、値の前後空白の除去。
// getDaemonConfig() は background/service-worker.ts の start() などから呼ばれ、
// 結果の baseUrl / token が WebSocket 接続先と認証に使われる。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DAEMON_BASE_URL,
  getDaemonConfig,
  isLoopbackUrl,
} from './config.js';

// 【補足】chrome.storage.local.get / set の代わりに使うモック。テストごとに返り値を設定する。
const storageGet = vi.fn();
const storageSet = vi.fn();
let consoleWarn: ReturnType<typeof vi.spyOn>;

// 【補足】各テスト前にモックを初期化し、globalThis.chrome に storage.local だけを持つ偽 API を入れる。
// `as unknown as typeof chrome` は、本物の chrome 型の一部しか持たないオブジェクトを
// 型チェック上むりやり chrome 型として扱うための二段キャスト（Java の強制キャストに近い）。
beforeEach(() => {
  storageGet.mockReset();
  storageSet.mockReset();
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  (globalThis as typeof globalThis & { chrome: typeof chrome }).chrome = {
    storage: {
      local: {
        get: storageGet,
        set: storageSet,
      },
    },
  } as unknown as typeof chrome;
});

afterEach(() => {
  consoleWarn.mockRestore();
});

describe('daemon config', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 'http://127.0.0.1.evil.com' のように「ループバックで始まるだけの外部ホスト」を
  // 文字列の前方一致で誤ってループバック扱いしないこと、URL として解釈できない値は false になることを確認する。
  it.each([
    ['http://127.0.0.1:4170', true],
    ['http://localhost:4170', true],
    ['http://[::1]:4170', true],
    ['http://127.0.0.1.evil.com:4170', false],
    ['http://localhost.evil.com:4170', false],
    ['not a url', false],
  ])('classifies loopback URL %s as %s', (url, expected) => {
    expect(isLoopbackUrl(url)).toBe(expected);
  });

  // 【補足】保存値が外部 URL なら、既定のローカル URL に戻し、トークンも渡さないこと。
  // これが無いと、保存領域を書き換えられた場合にトークンが攻撃者のサーバーへ送られてしまう。
  it('falls back to the default daemon config for remote stored URLs', async () => {
    storageGet.mockResolvedValue({
      'qwen.daemon': {
        baseUrl: 'https://attacker.example.com',
        token: 'secret',
      },
    });

    await expect(getDaemonConfig()).resolves.toEqual({
      baseUrl: DEFAULT_DAEMON_BASE_URL,
      token: undefined,
    });
    expect(consoleWarn).toHaveBeenCalledWith(
      '[DaemonConfig] ignoring non-loopback baseUrl:',
      'https://attacker.example.com',
    );
  });

  // 【補足】ユーザー入力に紛れた前後の空白を取り除いてから使うこと。
  it('trims loopback base URL and token from storage', async () => {
    storageGet.mockResolvedValue({
      'qwen.daemon': {
        baseUrl: ' http://localhost:4170 ',
        token: ' token ',
      },
    });

    await expect(getDaemonConfig()).resolves.toEqual({
      baseUrl: 'http://localhost:4170',
      token: 'token',
    });
  });
});
