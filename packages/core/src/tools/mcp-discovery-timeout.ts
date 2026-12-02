/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '../config/config.js';

/**
 *
 * shared discovery-timeout primitives used by BOTH
 * `McpTransportPool.spawnEntry` (initial connect/discover) AND
 * `PoolEntry.doRestart` (manual restart). Pre-fix only spawn was
 * bounded; a hung restart blocked `restartInFlight` indefinitely
 * and the HTTP route handler never returned.
 *
 * Mirrors `McpClientManager.runWithDiscoveryTimeout` /
 * `discoveryTimeoutFor` exactly (stdio default 30s, remote 5s,
 * per-server `discoveryTimeoutMs` override clamped to [100ms, 300s])
 * — same wall-clock contract regardless of whether a server's
 * discovery happens in pool mode or legacy per-session mode.
 *
 * 日本語
 * `McpTransportPool.spawnEntry`（初回の接続とディスカバリー）と
 * `PoolEntry.doRestart`（手動再起動）の両方で使う、ディスカバリー（discovery:
 * ツール/プロンプト一覧の取得）タイムアウト用の共通部品。修正前は spawn
 * 側だけが時間制限されており、再起動がハングすると `restartInFlight` が
 * 無期限にブロックされ、HTTP ルートハンドラーが応答を返さなくなっていた。
 *
 * `McpClientManager.runWithDiscoveryTimeout` / `discoveryTimeoutFor` と
 * 完全に同じ規則（stdio の既定 30 秒、リモートの既定 5 秒、サーバーごとの
 * `discoveryTimeoutMs` 上書きは [100ms, 300s] に丸める）を使い、プールモードでも
 * 従来のセッション単位モードでも同じ実時間（wall-clock）上限を保証する。
 */

// 【補足】このファイルの役割: MCP サーバーのディスカバリー（接続直後の
// tools/list 等）に実時間の上限を課すユーティリティ。
// 主な利用箇所:
//   - packages/core/src/tools/mcp-transport-pool.ts（プールエントリ生成時・非プール接続時）
//   - packages/core/src/tools/mcp-pool-entry.ts の doRestart()（再起動時）
//   - packages/core/src/tools/mcp-client.ts（mcpVersionNegotiationFor() のプローブ時間計算、
//     disconnect() のセッション終了 DELETE、GET SSE 応答本文の抜粋読み取りの時間制限）
// ハングした MCP サーバーがエージェント全体の起動や HTTP 応答を止めないための安全装置。

/** Hard floor for the per-server `discoveryTimeoutMs` override. （サーバーごとの `discoveryTimeoutMs` 上書き値の下限） */
const MIN_DISCOVERY_TIMEOUT_MS = 100;
/** Hard ceiling for the per-server `discoveryTimeoutMs` override. （サーバーごとの `discoveryTimeoutMs` 上書き値の上限） */
const MAX_DISCOVERY_TIMEOUT_MS = 300_000;
/** stdio default — local subprocesses get more leeway for cold start. （stdio の既定値。ローカルのサブプロセスはコールドスタートに時間がかかるため長めに取る） */
const STDIO_DEFAULT_TIMEOUT_MS = 30_000;
/** Remote default — networked transports carry latency risk. （リモートの既定値。ネットワーク経由のトランスポートは遅延リスクがあるため短めにして早く諦める） */
const REMOTE_DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Resolve the discovery timeout for a server config. stdio defaults
 * to 30s, remote (HTTP / SSE / WebSocket) defaults to 5s, per-server
 * `discoveryTimeoutMs` override is honored when present (clamped to
 * [100ms, 300s]).
 *
 * 日本語
 * サーバー設定からディスカバリーのタイムアウト値（ミリ秒）を決める。stdio は
 * 既定 30 秒、リモート（HTTP / SSE / WebSocket）は既定 5 秒。サーバーごとの
 * `discoveryTimeoutMs` が指定されていればそれを優先する（[100ms, 300s] に丸める）。
 * 【補足】`Number.isFinite` で NaN / Infinity を弾き、不正値なら既定値にフォールバックする。
 * リモート判定は httpUrl / url / tcp のいずれかがあるかどうか（command だけなら stdio）。
 */
export function discoveryTimeoutFor(cfg: MCPServerConfig): number {
  const override = cfg.discoveryTimeoutMs;
  if (override !== undefined && Number.isFinite(override)) {
    return Math.max(
      MIN_DISCOVERY_TIMEOUT_MS,
      Math.min(override, MAX_DISCOVERY_TIMEOUT_MS),
    );
  }
  const isRemote = !!(cfg.httpUrl || cfg.url || cfg.tcp);
  return isRemote ? REMOTE_DEFAULT_TIMEOUT_MS : STDIO_DEFAULT_TIMEOUT_MS;
}

/**
 * Race `task` against a wall-clock timer. The background `task`
 * promise is NOT cancelled on timeout — Node's Promise model can't
 * cancel an in-flight `await`. Instead, the caller's catch block
 * runs `forceShutdown`/`sweepAndDisconnect` which closes the
 * transport, racing the disconnect ahead of any silent tool
 * registration the slow server might be midway through. Same
 * approach `McpClientManager.runWithDiscoveryTimeout` uses for the
 * same race.
 *
 * Returns the `task` value on success; rejects with a
 * `Timed out after Nms: <label>` Error if the timer fires first.
 *
 * 日本語
 * `task` と実時間タイマーを競争（race）させる。タイムアウトしても裏で動いている
 * `task` の Promise はキャンセルされない（Node の Promise モデルでは実行中の
 * `await` を取り消せない）。代わりに呼び出し側の catch ブロックが
 * `forceShutdown` / `sweepAndDisconnect` を実行してトランスポートを閉じ、
 * 遅いサーバーが途中まで進めているかもしれない「黙ったままのツール登録」より先に
 * 切断を済ませる。`McpClientManager.runWithDiscoveryTimeout` が同じ競合に対して
 * 取っているのと同じ手法。
 *
 * 成功時は `task` の値を返す。先にタイマーが発火した場合は
 * `Timed out after Nms: <label>` の Error で reject する。
 *
 * 【補足】Java の `CompletableFuture.orTimeout` に近いが、元のタスクは止まらない点に注意。
 * `timer.unref?.()` はタイマーだけが残っている場合にプロセス終了を妨げないための指定
 * （`?.` は unref が存在しない環境＝ブラウザ等でも安全に呼ぶためのオプショナルチェーン）。
 * task が先に完了/失敗したら clearTimeout でタイマーを解除し、無駄な reject を防ぐ。
 */
export function runWithTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms: ${label}. The MCP server may be hung.`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    task.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
