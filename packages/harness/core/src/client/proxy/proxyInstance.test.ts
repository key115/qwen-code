/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsService } from '@qwen-code/resource';
import { ProxyInstance } from './proxyInstance.js';

// 【補足】このファイルの役割: proxyInstance.ts の ProxyInstance（プロセス全体で共有する HTTP プロキシ設定）の単体テスト。
// プロキシ URL の決定順「CLI 引数 --proxy > （設定で無効化されていなければ）環境変数 > なし」と、
// 実行時の上書き（set）を検証する。ProxyInstance はコンストラクターで argv・環境変数・設定を読むため、
// 各テストで process.argv と環境変数（vi.stubEnv）を差し替えてからインスタンスを作る。
//
// 【補足】ENV_KEYS はプロキシ指定に使われうる環境変数（大文字・小文字の両方）。開発者の実環境の値が
// テストに混ざらないよう、beforeEach で一旦すべて空にしてから HTTP_PROXY だけを設定する。
const ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
] as const;

// 【補足】ユーザー設定ファイル（settings.json）の生テキストを返すだけの SettingsService のダミー。
// text を省略すると「設定ファイルなし」を表す。
function settingsService(text?: string): SettingsService {
  return {
    peekUserSettingsSource: () =>
      text === undefined ? undefined : { read: () => text },
  } as unknown as SettingsService;
}

describe('ProxyInstance', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    process.argv = ['node', 'qwen'];
    for (const key of ENV_KEYS) vi.stubEnv(key, '');
    vi.stubEnv('HTTP_PROXY', 'http://env-proxy.test:3128');
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
  });

  // 【補足】CLI 引数での明示指定は、環境変数より優先される。
  it('prefers --proxy over the environment', () => {
    process.argv = ['node', 'qwen', '--proxy', 'http://argv-proxy.test:8080'];
    const instance = new ProxyInstance({
      settingsService: settingsService(),
    });
    expect(instance.resolve()).toBe('http://argv-proxy.test:8080');
  });

  // 【補足】設定 advanced.useProxyFromEnvironment は「環境変数のプロキシを使うか」のゲート。
  // true（または未設定）なら環境変数にフォールバックし、false なら環境変数を無視して直結する（次のテスト）。
  it('falls back to the environment when the settings gate is on', () => {
    const instance = new ProxyInstance({
      settingsService: settingsService(
        JSON.stringify({ advanced: { useProxyFromEnvironment: true } }),
      ),
    });
    expect(instance.resolve()).toBe('http://env-proxy.test:3128');
  });

  it('stays direct when the settings gate is off', () => {
    const instance = new ProxyInstance({
      settingsService: settingsService(
        JSON.stringify({ advanced: { useProxyFromEnvironment: false } }),
      ),
    });
    expect(instance.resolve()).toBeUndefined();
  });

  // 【補足】テスト名の意味:「ネットワークの出口では、プロトコル（スキーム）を補完した環境変数のプロキシを使う」。
  // `127.0.0.1:7890` のようにスキーム無しで書かれた環境変数でも `http://` を補って有効な URL にする。
  it('网络出口使用补全协议后的环境代理', () => {
    vi.stubEnv('HTTP_PROXY', '127.0.0.1:7890');
    const instance = new ProxyInstance({ settingsService: settingsService() });

    expect(instance.resolve()).toBe('http://127.0.0.1:7890');
  });

  // 【補足】設定ファイルが壊れていて解析できない場合も起動を止めず、既定どおり環境変数のプロキシを使う。
  it('keeps environment discovery when the settings file is unreadable', () => {
    const instance = new ProxyInstance({
      settingsService: settingsService('{ not json'),
    });
    expect(instance.resolve()).toBe('http://env-proxy.test:3128');
  });

  // 【補足】set() で実行中にプロキシを差し替え・解除（undefined）できる。共有インスタンスなので以降の全リクエストに効く。
  it('replaces and clears the resolved proxy through set', () => {
    const instance = new ProxyInstance({
      settingsService: settingsService(),
    });
    instance.set('http://runtime-proxy.test:9090');
    expect(instance.resolve()).toBe('http://runtime-proxy.test:9090');
    instance.set(undefined);
    expect(instance.resolve()).toBeUndefined();
  });
});
