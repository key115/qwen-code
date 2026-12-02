/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 各 MCP サーバーの接続状態（CONNECTED / CONNECTING / DISCONNECTED）と
// 直近の接続失敗メッセージを、プロセス全体で共有するモジュールレベルの Map で管理し、
// 状態変化をリスナー（オブザーバーパターン）へ通知する。
// 書き込み側: packages/core/src/tools/mcp-client.ts、mcp-pool-entry.ts
// （mcp-transport-pool.ts は mcp-client.ts 経由で MCPServerStatus を参照するだけで書き込まない）。
// 読み取り/購読側: packages/cli/src/ui/hooks/useMCPHealth.ts（フッターの MCP ヘルス表示）、
// packages/cli/src/commands/mcp/reconnect.ts（`qwen mcp reconnect` の失敗理由表示）など。
// 【補足】ES モジュールはプロセス内で 1 回だけ評価されるため、ここの Map は Java の static フィールド
// に相当するシングルトン状態になる。

/**
 * Enum representing the connection status of an MCP server
 * （MCP サーバーの接続状態を表す列挙型）
 * 【補足】TypeScript の文字列 enum。値は実行時に 'disconnected' などの文字列になる。
 */
export enum MCPServerStatus {
  /** Server is disconnected or experiencing errors （切断中、またはエラー発生中） */
  DISCONNECTED = 'disconnected',
  /** Server is in the process of connecting （接続処理の途中） */
  CONNECTING = 'connecting',
  /** Server is connected and ready to use （接続済みで利用可能） */
  CONNECTED = 'connected',
}

/**
 * Map to track the status of each MCP server within the core package
 * （core パッケージ内で各 MCP サーバーの状態を追跡する Map。キーはサーバー名）
 */
const serverStatuses: Map<string, MCPServerStatus> = new Map();

/**
 * The most recent connect/discovery failure message per server. Discovery is
 * best-effort and swallows connect errors (logged only via `debugLogger`),
 * so the status enum alone cannot tell a consumer WHY a server is not
 * CONNECTED. Producers that fail a connect/discovery record the cause here;
 * consumers that observe a non-CONNECTED status (e.g. `qwen mcp reconnect`)
 * can read it back. Entries are dropped automatically when the server
 * reaches CONNECTED or is removed from the registry.
 *
 * 日本語
 * サーバーごとの、直近の接続/ディスカバリー（ツール探索）失敗メッセージ。ディスカバリーは
 * ベストエフォートで、接続エラーを握りつぶす（`debugLogger` にログを出すだけ）ため、
 * 状態の enum だけでは、サーバーがなぜ CONNECTED でないのかを利用側が知ることができない。
 * 接続/ディスカバリーに失敗した生産者側がここに原因を記録し、CONNECTED 以外の状態を観測した
 * 利用者側（例: `qwen mcp reconnect`）はそれを読み戻せる。エントリはサーバーが CONNECTED に
 * なるか、レジストリから削除されると自動的に破棄される。
 */
const serverLastErrors: Map<string, string> = new Map();

/**
 * Record the most recent connect/discovery failure message for a server.
 * （サーバーの直近の接続/ディスカバリー失敗メッセージを記録する）
 */
export function recordMCPServerLastError(
  serverName: string,
  message: string,
): void {
  serverLastErrors.set(serverName, message);
}

/**
 * The most recently recorded connect/discovery failure message for a server,
 * or `undefined` when nothing is recorded (never failed, last attempt
 * succeeded, or the server was removed from the registry).
 *
 * 日本語
 * サーバーについて最後に記録された接続/ディスカバリー失敗メッセージ。何も記録されていない場合
 * （一度も失敗していない、直近の試行が成功した、またはレジストリから削除された）は `undefined`。
 */
export function getMCPServerLastError(serverName: string): string | undefined {
  return serverLastErrors.get(serverName);
}

/**
 * Event listeners for MCP server status changes.
 * `status` is `undefined` when the server has been removed from the registry
 * (e.g. disabled via `/mcp`), so consumers can drop it from their snapshots
 * rather than continue to count it as `DISCONNECTED`.
 *
 * 日本語
 * MCP サーバーの状態変化に対するイベントリスナー。
 * サーバーがレジストリから削除された場合（例: `/mcp` で無効化）は `status` が `undefined` になる。
 * 利用側はそれを `DISCONNECTED` として数え続けるのではなく、スナップショットから除外できる。
 * 【補足】`MCPServerStatus | undefined` はユニオン型。Java の関数型インターフェースに相当する
 * 関数型エイリアスとして定義している。
 */
type StatusChangeListener = (
  serverName: string,
  status: MCPServerStatus | undefined,
) => void;
const statusChangeListeners: StatusChangeListener[] = [];

/**
 * Add a listener for MCP server status changes
 * （MCP サーバーの状態変化リスナーを登録する）
 */
export function addMCPStatusChangeListener(
  listener: StatusChangeListener,
): void {
  statusChangeListeners.push(listener);
}

/**
 * Remove a listener for MCP server status changes
 * （MCP サーバーの状態変化リスナーを解除する。React フックのクリーンアップ等から呼ばれる）
 */
export function removeMCPStatusChangeListener(
  listener: StatusChangeListener,
): void {
  const index = statusChangeListeners.indexOf(listener);
  if (index !== -1) {
    statusChangeListeners.splice(index, 1);
  }
}

/**
 * Update the status of an MCP server
 * （MCP サーバーの状態を更新し、全リスナーへ同期的に通知する）
 */
export function updateMCPServerStatus(
  serverName: string,
  status: MCPServerStatus,
): void {
  serverStatuses.set(serverName, status);
  if (status === MCPServerStatus.CONNECTED) {
    // A live connection invalidates any previously recorded failure cause;
    // keeping it would let a stale error shadow a recovered server.
    // 日本語
    // 生きた接続ができた時点で、以前に記録した失敗原因は無効になる。
    // 残しておくと、復旧したサーバーに古いエラーが覆いかぶさって見えてしまう。
    serverLastErrors.delete(serverName);
  }
  // Snapshot the listener list so a listener that detaches itself (or
  // attaches a new one) during dispatch doesn't mutate the array we're
  // iterating.
  // 日本語
  // リスナー一覧のスナップショット（コピー）を取る。通知中にリスナーが自分を解除したり
  // 新しいリスナーを登録したりしても、反復中の配列が変更されないようにするため
  // （Java の ConcurrentModificationException 対策に相当）。
  for (const listener of [...statusChangeListeners]) {
    listener(serverName, status);
  }
}

/**
 * Remove an MCP server from the status registry and notify listeners.
 * Used when a server is disabled or removed from configuration so it no
 * longer shows up in the Footer's MCP health pill as offline.
 *
 * 日本語
 * MCP サーバーを状態レジストリから削除し、リスナーへ通知する。
 * サーバーが無効化または設定から削除されたときに使い、フッターの MCP ヘルス表示（pill）に
 * オフラインとして表示され続けないようにする。
 * 【補足】未登録のサーバーなら通知しない（不要なイベントを避ける）。失敗メッセージは常に削除する。
 */
export function removeMCPServerStatus(serverName: string): void {
  serverLastErrors.delete(serverName);
  if (!serverStatuses.has(serverName)) {
    return;
  }
  serverStatuses.delete(serverName);
  for (const listener of [...statusChangeListeners]) {
    listener(serverName, undefined);
  }
}

/**
 * Get the current status of an MCP server
 * （MCP サーバーの現在の状態を取得する。未登録なら DISCONNECTED を返す）
 */
export function getMCPServerStatus(serverName: string): MCPServerStatus {
  return serverStatuses.get(serverName) || MCPServerStatus.DISCONNECTED;
}

/**
 * Get all MCP server statuses
 * （全 MCP サーバーの状態を取得する。内部 Map を外部から変更されないようコピーを返す）
 */
export function getAllMCPServerStatuses(): Map<string, MCPServerStatus> {
  return new Map(serverStatuses);
}
