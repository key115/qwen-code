/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用フィクスチャ。オフライン状態から始まるデーモンを模擬し、
// App.test.tsx や DaemonStatusDialog.test.tsx などのテストが「接続断→復帰」の挙動を検証するのに使う。
import { DaemonAvailability } from './availability.js';

// 【補足】offlineDaemon: server.healthy を false にした偽の fetch を DaemonAvailability に注入する。
// テスト側で server.healthy = true にすると、/health には { status: 'ok' }、それ以外
// （capabilities 取得など）には { features } を返すようになり、デーモン復帰を再現できる。
export function offlineDaemon(
  baseUrl = 'http://daemon',
  features: string[] = [],
) {
  const server = { healthy: false };
  const nativeFetch: typeof fetch = async (input) => {
    if (!server.healthy) throw new TypeError('offline');
    return Response.json(
      String(input).endsWith('/health') ? { status: 'ok' } : { features },
    );
  };
  return {
    server,
    availability: new DaemonAvailability(baseUrl, undefined, nativeFetch),
  };
}
