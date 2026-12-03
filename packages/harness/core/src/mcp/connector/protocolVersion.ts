/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー設定の `protocolVersion`（ユーザーが明示指定する
// MCP プロトコルのリビジョン文字列、例: '2025-06-18' や '2026-07-28'）を解釈し、
// 接続時のバージョン交渉（version negotiation）方針に変換する。
// - 主な呼び出し元: ./connectMcpServer.ts の createProtocolClient()（交渉方針の決定）、
//   レガシーハンドシェイクへの再試行判定、SSE へのフォールバック判定。
// - MCP のリビジョンは「レガシー系（2025 年系、`initialize` リクエストで交渉）」と
//   「モダン系（2026 年系、バージョンを固定 pin して使う）」の 2 系統に分かれる。
// - 未知の値（タイプミスや新しすぎる設定ファイル）はエラーにせず警告ログを出して自動交渉に任せる。
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  type VersionNegotiationOptions,
} from '@modelcontextprotocol/client';
import { runLogger } from '../../utils/runLogger.js';
import type { MCPServerConfig } from '../mcpServerConfig.js';

// `SUPPORTED_PROTOCOL_VERSIONS` from the client package lists only the legacy
// family, so the modern revisions this client can pin are tracked here.
//
// 日本語
// クライアントパッケージの `SUPPORTED_PROTOCOL_VERSIONS` にはレガシー系（2025 年系）しか
// 載っていないため、このクライアントが固定（pin）できるモダン系リビジョンはここで管理する。
// 【補足】`readonly string[]` は Java の不変リストに近い型注釈（コンパイル時のみ書き換えを禁止）。
const MODERN_PROTOCOL_VERSIONS: readonly string[] = ['2026-07-28'];
const LEGACY_PROTOCOL_VERSIONS = new Set(SUPPORTED_PROTOCOL_VERSIONS);

// Unknown values fall back to automatic negotiation, so they must keep the
// app-level legacy retry available; only a recognized revision replaces it.
//
// 日本語
// 未知の値は自動交渉にフォールバックするので、アプリ側の「レガシー方式での再試行」を
// 残しておく必要がある。既知のリビジョンが明示されたときだけ、その再試行を置き換える。
// 【補足】true のとき connectMcpServer.ts はレガシーハンドシェイクへの自動ダウングレード
// （再試行）を行わない。明示指定されたバージョンが黙って変わるのを防ぐため。
export function hasRequestedProtocolVersion(config: MCPServerConfig): boolean {
  const requested = readRequestedVersion(config);
  return (
    requested !== undefined &&
    (MODERN_PROTOCOL_VERSIONS.includes(requested) ||
      LEGACY_PROTOCOL_VERSIONS.has(requested))
  );
}

// 【補足】設定でモダン系リビジョンが明示されているか。true なら connectMcpServer.ts の
// trySseFallback() は旧式 SSE トランスポートへのフォールバックを行わない
// （SSE はモダン系プロトコルに対応しないため）。
export function pinsModernProtocolVersion(config: MCPServerConfig): boolean {
  const requested = readRequestedVersion(config);
  return requested !== undefined && MODERN_PROTOCOL_VERSIONS.includes(requested);
}

/**
 * The configured legacy revision the `initialize` handshake must offer. The
 * SDK otherwise offers the newest supported revision, so an explicit
 * 2025-family value would select the handshake without changing its version.
 *
 * 日本語
 * `initialize` ハンドシェイクで提示（offer）すべき、設定済みのレガシー系リビジョンを返す。
 * これを渡さないと SDK は対応する最新のリビジョンを提示してしまうため、2025 年系の値を
 * 明示しても「ハンドシェイク方式」は選ばれるがバージョン自体は変わらない、という事態になる。
 * 【補足】レガシー系が指定されていなければ undefined を返す。
 */
export function pinnedLegacyProtocolVersion(
  config: MCPServerConfig,
): string | undefined {
  const requested = readRequestedVersion(config);
  return requested !== undefined && LEGACY_PROTOCOL_VERSIONS.has(requested)
    ? requested
    : undefined;
}

// 【補足】設定値の前後空白を除去し、空文字や未設定は undefined に正規化する共通ヘルパー。
// `?.` はオプショナルチェーン（null/undefined なら以降を評価せず undefined を返す）。
function readRequestedVersion(config: MCPServerConfig): string | undefined {
  const requested = config.protocolVersion?.trim();
  return requested === undefined || requested.length === 0
    ? undefined
    : requested;
}

/**
 * Applies the configured `protocolVersion` on top of the transport's default
 * policy. A known legacy revision runs the plain `initialize` handshake, a
 * known modern revision pins it, and a revision this client does not know (a
 * newer settings file, a typo) keeps the default. `fallback` is undefined for
 * transports that cannot negotiate, which is also how an explicit revision
 * lands on such a transport and gets reported.
 *
 * 日本語
 * トランスポートごとの既定の交渉方針の上に、設定された `protocolVersion` を適用する。
 * 既知のレガシー系リビジョンなら素の `initialize` ハンドシェイクを使い、既知のモダン系なら
 * そのバージョンに固定（pin）し、このクライアントが知らないリビジョン（新しい設定ファイルや
 * タイプミス）なら既定方針のまま。交渉できないトランスポートでは `fallback` が undefined に
 * なり、明示リビジョンがそうしたトランスポートに指定された場合もこの経路で検出・警告される。
 *
 * 【補足】判定の流れ:
 *   1. 指定なし → fallback（トランスポート既定）をそのまま返す
 *   2. fallback が undefined（交渉不可のトランスポート、例: SDK ホスト型）→ 警告して undefined
 *   3. モダン系 → `{ mode: { pin: <version> } }`
 *   4. レガシー系 → `{ mode: 'legacy' }`
 *   5. 未知 → 対応一覧付きで警告し fallback（自動交渉）
 */
export function resolveProtocolNegotiation(
  serverName: string,
  config: MCPServerConfig,
  fallback: VersionNegotiationOptions | undefined,
): VersionNegotiationOptions | undefined {
  const requested = readRequestedVersion(config);
  if (requested === undefined) return fallback;

  if (fallback === undefined) {
    runLogger.warn(
      `MCP server '${serverName}': protocolVersion '${requested}' does not apply to the configured transport; ignoring it.`,
    );
    return undefined;
  }

  if (MODERN_PROTOCOL_VERSIONS.includes(requested)) {
    return { mode: { pin: requested } };
  }

  if (LEGACY_PROTOCOL_VERSIONS.has(requested)) {
    return { mode: 'legacy' };
  }

  runLogger.warn(
    `MCP server '${serverName}': protocolVersion '${requested}' is not supported by this client (supported: ${[
      ...MODERN_PROTOCOL_VERSIONS,
      ...SUPPORTED_PROTOCOL_VERSIONS,
    ].join(', ')}); using automatic negotiation.`,
  );
  return fallback;
}
