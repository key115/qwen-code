/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  normalizeProxyUrl,
  redactProxyUrl,
  resolveProxyFromEnvironment,
  runLogger,
  type ProxyEnvironmentVariable,
} from '@qwen-code/core';
import type { MergedSettings } from '../config/settings.js';

// 【補足】このファイルの役割: CLI が LLM API などへ HTTP 通信する際に使うプロキシを、起動時に決定する。
// 主な呼び出し元: config/config.ts（resolveProxyFromSettings() と logProxyResolution()）。
// 優先順位: 1) SDK から明示的に渡されたプロキシ → 2) 設定 advanced.useProxyFromEnvironment が有効なら
// 環境変数（HTTPS_PROXY / HTTP_PROXY など）→ 3) どちらも無ければ直接接続。

export interface ProxyResolutionOptions {
  /** SDK 通过启动接口显式传入的代理。 */
  // （訳）SDK が起動インターフェースで明示的に渡したプロキシ。
  explicitProxy?: string;
  /** 用于记录当前启动形态，不改变代理解析规则。 */
  // （訳）現在の起動形態（SDK 経由か単独起動か）をログに記録するためのもので、プロキシの解決規則は変えない。
  sdkMode?: boolean;
}

// 【補足】解決結果。source でどの経路で決まったか、directReason で直接接続になった理由が分かる。
// readonly は再代入不可（Java の final フィールドに相当）。
export interface ProxyResolution {
  readonly proxy: string | undefined;
  readonly source: 'explicit' | 'environment' | 'direct';
  readonly environmentVariable?: ProxyEnvironmentVariable;
  readonly noProxyEnvironmentVariable?: 'NO_PROXY' | 'no_proxy';
  readonly directReason?:
    | 'environment-discovery-disabled'
    | 'environment-not-configured';
  readonly mode: 'sdk' | 'standalone';
}

// 【補足】直前に出力したログ文。同じ内容のログを繰り返し出さないために使う。
let lastProxyResolutionLog: string | undefined;

/**
 * Resolves the proxy that the CLI should use during startup.
 *
 * An explicit startup proxy always wins. When it is omitted, both standalone
 * and SDK launches follow the user setting that controls environment proxy
 * discovery. Disabling that setting is the explicit direct-connection policy.
 */
// 起動時に CLI が使うプロキシを決定する。
// 起動時に明示したプロキシを最優先する。省略した場合、
// 単独起動でも SDK 経由でも、環境変数のプロキシを検出する
// かどうかのユーザー設定に従う。無効なら明示的に直接接続する。
export function resolveProxyFromSettings(
  settings: Pick<MergedSettings, 'advanced'>,
  options: ProxyResolutionOptions = {},
): ProxyResolution {
  const mode = options.sdkMode ? 'sdk' : 'standalone';
  const noProxyEnvironmentVariable = process.env['NO_PROXY']
    ? 'NO_PROXY'
    : process.env['no_proxy']
      ? 'no_proxy'
      : undefined;

  if (options.explicitProxy !== undefined) {
    return {
      proxy: normalizeProxyUrl(options.explicitProxy),
      source: 'explicit',
      noProxyEnvironmentVariable,
      mode,
    };
  }
  if (!settings.advanced.useProxyFromEnvironment) {
    return {
      proxy: undefined,
      source: 'direct',
      directReason: 'environment-discovery-disabled',
      mode,
    };
  }

  const environmentProxy = resolveProxyFromEnvironment();
  if (environmentProxy) {
    return {
      proxy: environmentProxy.proxy,
      source: 'environment',
      environmentVariable: environmentProxy.source,
      noProxyEnvironmentVariable,
      mode,
    };
  }

  return {
    proxy: undefined,
    source: 'direct',
    directReason: 'environment-not-configured',
    mode,
  };
}

// 【補足】解決結果を診断ログに 1 行で出す。プロキシ URL に含まれうるユーザー名・パスワードは
// redactProxyUrl() で伏せ字にする。直前と同じ内容なら出力しない。
export function logProxyResolution(resolution: ProxyResolution): void {
  let message: string;
  if (resolution.proxy) {
    message =
      `[proxy] Proxy configuration resolved: mode=${resolution.mode}, source=${resolution.source}, ` +
        `environmentVariable=${resolution.environmentVariable ?? 'none'}, ` +
        `noProxyEnvironmentVariable=${resolution.noProxyEnvironmentVariable ?? 'none'}, ` +
        `proxy=${redactProxyUrl(resolution.proxy)}`;
  } else {
    message =
      `[proxy] Proxy configuration resolved: mode=${resolution.mode}, source=direct, ` +
      `reason=${resolution.directReason ?? 'unspecified'}`;
  }

  if (message === lastProxyResolutionLog) return;
  lastProxyResolutionLog = message;
  runLogger.log(message);
}
