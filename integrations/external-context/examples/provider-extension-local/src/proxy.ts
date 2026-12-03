/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { ProviderConfigurationError } from './provider.js';

// 【補足】このファイルの役割: HTTP_PROXY / HTTPS_PROXY / NO_PROXY 環境変数に従うプロキシを、
// undici のグローバルディスパッチャーとして設定する（以降の fetch すべてに適用される）。
// main.ts の起動処理から呼ばれる。本体の ../../src/proxy.ts と同じ役割だが、
// こちらは proxyTunnel: false を指定している。【推測】HTTP の宛先へは CONNECT トンネルを張らず、
// 通常の HTTP プロキシ転送を使うための指定（undici のオプション）。
// 環境変数の値が不正な場合は設定エラーとして起動を失敗させる。
export function installEnvironmentProxy(): EnvHttpProxyAgent {
  try {
    const dispatcher = new EnvHttpProxyAgent({ proxyTunnel: false });
    setGlobalDispatcher(dispatcher);
    return dispatcher;
  } catch {
    throw new ProviderConfigurationError(
      'Provider proxy configuration is invalid.',
    );
  }
}
