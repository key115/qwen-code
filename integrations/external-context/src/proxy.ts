/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { ConfigurationError } from './config.js';

// 【補足】このファイルの役割: プロセス全体の fetch に、環境変数ベースのプロキシ設定を適用する。
// Node.js 組み込みの fetch は内部で undici（HTTP クライアント）を使うが、標準では HTTP_PROXY 等を
// 見ない。undici の EnvHttpProxyAgent を「グローバルディスパッチャー（global dispatcher）」に
// 設定すると、以後のすべての fetch が HTTP_PROXY / HTTPS_PROXY / NO_PROXY に従うようになる。
// 呼び出し元: main.ts / bundled-mem0.ts（MCP サーバー起動時）、auto-recall.ts の runAutoRecall()。
// 戻り値のディスパッチャーは、短命なフックプロセスで destroy() して接続を閉じるために返している。
// 環境変数の値が不正だとコンストラクターが例外を投げるので、利用者向けの ConfigurationError に変換する。
export function installEnvironmentProxy(): EnvHttpProxyAgent {
  try {
    const dispatcher = new EnvHttpProxyAgent();
    setGlobalDispatcher(dispatcher);
    return dispatcher;
  } catch {
    throw new ConfigurationError(
      'Proxy environment configuration is invalid. Check HTTP_PROXY, HTTPS_PROXY, and NO_PROXY.',
    );
  }
}
