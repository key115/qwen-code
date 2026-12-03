/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_AGENT_SDK_ENTRYPOINT, runLogger } from '@qwen-code/core';
import type { MergedSettings } from '../config/settings.js';
import {
  logProxyResolution,
  resolveProxyFromSettings,
} from './proxySettings.js';

// 【補足】このファイルの役割: proxySettings.ts のテスト。resolveProxyFromSettings() は CLI 起動時
// （config/config.ts）に、LLM API 等への HTTP 通信で使うプロキシを次の優先順位で決める:
//   1. SDK のホストが明示的に渡したプロキシ（explicitProxy）
//   2. 設定 advanced.useProxyFromEnvironment が false なら直接接続（direct）
//   3. 環境変数 HTTPS_PROXY / HTTP_PROXY（小文字版も）
//   4. 何も無ければ直接接続
// logProxyResolution() はその結果をログに出す（認証情報は伏せ字、同じ内容は 1 回だけ）。
// テスト名は中国語なので、各 it の直前に日本語訳を添える。

// 【補足】advanced.useProxyFromEnvironment だけを持つ設定オブジェクトを作るヘルパー。
// Pick<T, K> は型 T からプロパティ K だけを取り出した型（TypeScript のユーティリティ型）。

function settings(
  useProxyFromEnvironment = true,
): Pick<MergedSettings, 'advanced'> {
  return {
    advanced: {
      useProxyFromEnvironment,
    },
  } as Pick<MergedSettings, 'advanced'>;
}

describe('resolveProxyFromSettings', () => {
  beforeEach(() => {
    // 【補足】開発者の実行環境のプロキシ環境変数がテスト結果に影響しないよう、全部空にしておく。
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, '');
    for (const variable of [
      'HTTPS_PROXY',
      'https_proxy',
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]) {
      vi.stubEnv(variable, '');
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('保留独立 CLI 的环境代理发现行为', () => {
    // 【補足】訳:「単独起動の CLI では、環境変数からプロキシを検出する従来の動作を維持する」。
    vi.stubEnv('HTTPS_PROXY', 'http://environment-proxy.test:8080');

    expect(resolveProxyFromSettings(settings())).toEqual({
      proxy: 'http://environment-proxy.test:8080',
      source: 'environment',
      environmentVariable: 'HTTPS_PROXY',
      noProxyEnvironmentVariable: undefined,
      mode: 'standalone',
    });
  });

  it('SDK 模式继承宿主环境并补全缺少的代理协议', () => {
    // 【補足】訳:「SDK モードではホストの環境変数を引き継ぎ、欠けているプロトコルを補う」。
    // '127.0.0.1:7890' のようにスキーム無しの値は 'http://' を補ったうえで使い、
    // NO_PROXY（プロキシを使わない宛先の一覧）がどの環境変数から来たかも記録する。
    vi.stubEnv('HTTP_PROXY', '127.0.0.1:7890');
    vi.stubEnv('NO_PROXY', 'localhost,.internal.test');

    expect(resolveProxyFromSettings(settings(), { sdkMode: true })).toEqual({
      proxy: 'http://127.0.0.1:7890',
      source: 'environment',
      environmentVariable: 'HTTP_PROXY',
      noProxyEnvironmentVariable: 'NO_PROXY',
      mode: 'sdk',
    });
  });

  it('SDK 宿主显式代理优先于环境和用户代理发现开关', () => {
    // 【補足】訳:「SDK ホストが明示したプロキシは、環境変数やユーザーの検出設定より優先される」。
    // socks5h:// は socks5:// に正規化される（使用する HTTP クライアントが受け付ける形式に揃える）。
    vi.stubEnv('HTTPS_PROXY', 'http://environment-proxy.test:8080');

    expect(
      resolveProxyFromSettings(settings(false), {
        sdkMode: true,
        explicitProxy: 'socks5h://127.0.0.1:1080',
      }),
    ).toEqual({
      proxy: 'socks5://127.0.0.1:1080',
      source: 'explicit',
      noProxyEnvironmentVariable: undefined,
      mode: 'sdk',
    });
  });

  it('关闭环境代理发现时在 SDK 模式下显式直连', () => {
    // 【補足】訳:「環境プロキシの検出を無効にしている場合、SDK モードでも明示的に直接接続する」。
    vi.stubEnv('HTTPS_PROXY', 'http://environment-proxy.test:8080');

    expect(
      resolveProxyFromSettings(settings(false), { sdkMode: true }),
    ).toEqual({
      proxy: undefined,
      source: 'direct',
      directReason: 'environment-discovery-disabled',
      mode: 'sdk',
    });
  });

  it('未配置代理环境时记录直连原因', () => {
    // 【補足】訳:「プロキシの環境変数が無いときは、直接接続になった理由を記録する」。
    expect(resolveProxyFromSettings(settings(), { sdkMode: true })).toEqual({
      proxy: undefined,
      source: 'direct',
      directReason: 'environment-not-configured',
      mode: 'sdk',
    });
  });

  // 【補足】訳:「SDK ホストが明示的に渡した無効なプロキシ %s を拒否する」。
  // 環境変数と違い、明示指定はスキーム補完をせず、未対応スキーム（ftp）やスキーム無しなら
  // TypeError で起動を失敗させる（設定ミスに気付かないまま直接接続されるのを防ぐ）。
  it.each(['ftp://invalid-proxy.test', '127.0.0.1:7890'])(
    '拒绝 SDK 宿主显式传入的无效代理 %s',
    (explicitProxy) => {
      vi.stubEnv('HTTPS_PROXY', 'http://environment-proxy.test:8080');

      expect(() =>
        resolveProxyFromSettings(settings(), {
          sdkMode: true,
          explicitProxy,
        }),
      ).toThrow(TypeError);
    },
  );

  it('日志记录代理来源并脱敏认证信息', () => {
    // 【補足】訳:「ログにプロキシの取得元を記録し、認証情報をマスクする」。
    // URL 中のユーザー名・パスワード（alice:secret）は ***:*** に置き換えられる。
    // 同じ結果で 2 回呼んでもログは 1 回だけ（前回と同じメッセージは抑止する）ことも確認している。
    vi.stubEnv('HTTPS_PROXY', 'http://alice:secret@proxy.test:8080');
    const log = vi.spyOn(runLogger, 'log').mockImplementation(() => undefined);

    logProxyResolution(
      resolveProxyFromSettings(settings(), { sdkMode: true }),
    );
    logProxyResolution(
      resolveProxyFromSettings(settings(), { sdkMode: true }),
    );

    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        'mode=sdk, source=environment, environmentVariable=HTTPS_PROXY',
      ),
    );
    const message = String(log.mock.calls[0]?.[0]);
    expect(message).toContain('proxy=http://***:***@proxy.test:8080/');
    expect(message).not.toContain('alice');
    expect(message).not.toContain('secret');
  });
});
