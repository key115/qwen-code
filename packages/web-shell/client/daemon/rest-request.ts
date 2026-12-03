/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonClient, findDaemonAvailability } from './availability.js';

// 【補足】このファイルの役割: デーモン（qwen serve）の REST API を叩くための fetch 相当の関数を作る。
// 可用性（availability）管理と連携し、失敗を報告してオフライン検知に使わせる。主な呼び出し元は
// components/local-control-api.ts、components/StandaloneAuth.tsx、
// components/workspace-agents/threads-api.ts など。

/** Native REST bridge, including hosts on an older supported peer SDK. （ネイティブ REST ブリッジ。サポート対象の古い peer SDK を使うホストにも対応する） */
// 【補足】引数: baseUrl はデーモンの URL、token は Bearer 認証トークン、client は既存の DaemonClient
// （省略時は生成）、bypassAvailability=true なら可用性チェック/報告を行わない（認証画面など
// デーモンがまだ「利用可能」と判定されていない段階で使う【推測】）。
// 戻り値は (path, init) => Promise<Response> の関数。
//
// 処理の流れ:
//   1. 可用性オブジェクトがあれば世代番号（generation）を記録し、利用不可なら assertAvailable() で即失敗。
//   2. 新しい SDK（requestRest あり）なら SDK に委譲し、成否を reportFailure() で可用性に報告する。
//   3. 古い SDK なら自前で fetch する: パスの検証、Authorization ヘッダーの付与、
//      呼び出し側が signal を渡していなければ 30 秒タイムアウトの AbortController を用意する。
export function createDaemonRestRequest(
  baseUrl: string,
  token?: string,
  client?: DaemonClient,
  bypassAvailability = false,
): (path: string, init?: RequestInit) => Promise<Response> {
  const sdk =
    client ??
    (bypassAvailability
      ? new DaemonClient({ baseUrl, token })
      : createDaemonClient({ baseUrl, token }));
  return async (path, init = {}) => {
    const availability = bypassAvailability
      ? undefined
      : findDaemonAvailability(baseUrl, token, sdk);
    const generation = availability?.getGeneration();
    availability?.assertAvailable();
    if (typeof sdk.requestRest === 'function') {
      // Caller signals own their deadlines; otherwise keep the SDK connect timeout.
      // 呼び出し側の signal は自前で期限を管理する（タイムアウト 0 = SDK 側は無制限）。signal が無ければ SDK の接続タイムアウトを維持する。
      try {
        const response = await sdk.requestRest(
          path,
          init,
          init.signal ? 0 : undefined,
        );
        // 【補足】成功時も HTTP ステータスを報告する。可用性側でステータスに応じて状態を判断する【推測】。
        availability?.reportFailure(
          { status: response.status },
          init.signal ?? undefined,
          generation,
        );
        return response;
      } catch (error) {
        availability?.reportFailure(
          error,
          init.signal ?? undefined,
          generation,
        );
        throw error;
      }
    }
    // 【補足】セキュリティ上のパス検証: path は "/" で始まる絶対ルートパスでなければならず、
    // "//host" のようなプロトコル相対 URL や別オリジンへの書き換えを拒否する。
    // さらに下で、結合後の URL が baseUrl のパス配下に留まること（"../" での脱出防止）を確認する。
    if (
      !/^\/(?![/\\\t\r\n])/.test(path) ||
      new URL(path, 'http://daemon.invalid').origin !== 'http://daemon.invalid'
    ) {
      throw new Error('Daemon REST requests require an absolute route path');
    }
    const root = baseUrl.replace(/\/+$/, '');
    const base = new URL(`${root}/`, 'http://daemon.invalid');
    if (
      !new URL(`${root}${path}`, 'http://daemon.invalid').pathname.startsWith(
        base.pathname,
      )
    ) {
      throw new Error('Daemon REST requests must stay within the base path');
    }
    const headers = new Headers(
      token ? { Authorization: `Bearer ${token}` } : {},
    );
    new Headers(init.headers).forEach((value, name) =>
      headers.set(name, value),
    );
    // 【補足】トランスポートが専用の fetch を持っていればそれを使い、無ければブラウザ標準の fetch を使う。
    // bind(globalThis) は this を固定するため（ブラウザの fetch は this が window でないと例外になる）。
    const fetchImpl =
      sdk.transport?.restFetch ?? globalThis.fetch.bind(globalThis);
    const controller = init.signal ? undefined : new AbortController();
    const timer = controller
      ? setTimeout(
          () => controller.abort(new DOMException('timeout', 'TimeoutError')),
          30_000,
        )
      : undefined;
    try {
      return await (availability?.wrapFetch(fetchImpl) ?? fetchImpl)(
        `${root}${path}`,
        { ...init, headers, signal: init.signal ?? controller?.signal },
      );
    } finally {
      clearTimeout(timer);
    }
  };
}
