/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  isSdkMcpServerConfig,
  type MCPServerConfig,
} from '../config/config.js';
import type { MCPOAuthConfig } from '../mcp/oauth-provider.js';
import { type McpTransportKind, mcpTransportOf } from './mcp-client-manager.js';
import {
  effectiveAppResourceMaxBytes,
  effectiveAppResourceTimeoutMs,
} from './mcp-app-resource-limits.js';
import type { ConnectionId } from './mcp-pool-events.js';

// 【補足】このファイルの役割: MCP トランスポートプールの「キー」計算を担う。
// どの MCP サーバー設定同士なら 1 つの接続（サブプロセス）を共有してよいかを、
// 設定の正規化 → JSON 化 → SHA-256 の指紋（fingerprint）で判定する。
//   - isPoolable(): プール共有の対象かどうか
//   - fingerprint() / connectionIdOf(): 共有単位のキーと ConnectionId の生成
// 主な呼び出し元: packages/core/src/tools/mcp-transport-pool.ts（acquire 時のキー計算）、
// packages/core/src/tools/mcp-client-manager.ts、mcp-pool-entry.ts。
// 【補足】キーに含める項目が足りないと、別セッションの認証情報や環境変数で動く接続を
// 共有してしまう（情報漏えい）。逆に余計な項目を含めると同一サーバーを無駄に複数起動する。

/**
 * Truncated SHA-256 hex (first 16 chars = 64 bits). At realistic pool
 * size (N < 1000 entries per workspace, typically < 100), birthday-
 * collision probability is < 10^-15 — safe to use as map key without
 * a fallback path.
 *
 * 日本語
 * 先頭だけに切り詰めた SHA-256 の 16 進文字列（先頭 16 文字 = 64 ビット）。
 * 現実的なプールサイズ（ワークスペースあたり N < 1000 エントリ、通常 < 100）では
 * 誕生日衝突の確率は 10^-15 未満なので、衝突時のフォールバック無しで Map のキーに使って安全。
 */
export type PoolKey = string;

/**
 * `McpTransportKind` and `mcpTransportOf` re-exported from
 * `mcp-client-manager.ts` (where they originated as part of the
 * budget guardrail accounting). imports + re-exports
 * via the pool barrel for downstream daemon code.
 *
 * 日本語
 * `McpTransportKind` と `mcpTransportOf` を `mcp-client-manager.ts`
 * （予算ガードレールの集計の一部として元々定義された場所）から再エクスポートする。
 * 下流のデーモン側コードのために、プールのバレル（まとめて export するモジュール）経由で
 * import 兼再エクスポートしている。
 */
export { mcpTransportOf, type McpTransportKind } from './mcp-client-manager.js';

/**
 * Default set of transports the pool will share. stdio + websocket
 * are true OS subprocesses whose state is observable and isolatable;
 * HTTP/SSE servers often bind state to the request stream and need
 * explicit operator opt-in. See `docs/design/f2-mcp-transport-pool.md`.
 *
 * 日本語
 * プールが共有する既定のトランスポート集合。stdio と websocket は実体のある
 * OS サブプロセスで、状態を観測・分離しやすい。HTTP/SSE サーバーは状態を
 * リクエストストリームに紐付けることが多いため、運用者が明示的にオプトインする必要がある。
 * `docs/design/f2-mcp-transport-pool.md` を参照。
 */
export const POOLED_TRANSPORTS_DEFAULT: ReadonlySet<McpTransportKind> = new Set(
  ['stdio', 'websocket'],
);

/**
 * Decide whether a server config is eligible for pool sharing.
 * SDK MCP servers always bypass (per-session by design); other
 * transports gated on the operator's `pooledTransports` selection.
 *
 * 日本語
 * サーバー設定がプール共有の対象になれるかを判定する。SDK MCP サーバーは
 * 設計上セッション単位なので常に対象外。それ以外のトランスポートは、運用者が
 * 選択した `pooledTransports` に含まれるかどうかで決まる。
 */
export function isPoolable(
  cfg: MCPServerConfig,
  pooledTransports: ReadonlySet<McpTransportKind>,
): boolean {
  if (isSdkMcpServerConfig(cfg)) return false;
  return pooledTransports.has(mcpTransportOf(cfg));
}

/**
 * Normalize OAuth config so functionally-equivalent shapes collapse
 * to the same fingerprint. `undefined`, `null`, `{}`, `{enabled: false}`
 * all mean "no OAuth" → all return `null`.
 *
 * Scopes / audiences sorted so callsite order doesn't matter; explicit
 * `null` defaults so an undefined field doesn't change the hash vs an
 * explicitly null one.
 *
 * hash every
 * `MCPOAuthConfig` field (oauth-provider.ts:51-62). Pre-fix only
 * `clientId` / `scopes` / `authorizationUrl` / `tokenUrl` were hashed
 * — so two configs differing ONLY in `clientSecret` / `audiences` /
 * `redirectUri` / `tokenParamName` / `registrationUrl` collapsed to
 * the same fingerprint and shared a pool entry, leaking the first
 * config's effective credentials/audience/redirect into the second
 * session's transport. Especially load-bearing for `clientSecret`
 * (confidential client) and `audiences` (multi-audience tokens).
 *
 * 日本語
 * OAuth 設定を正規化し、機能的に同等な形が同じ指紋になるようにする。
 * `undefined`、`null`、`{}`、`{enabled: false}` はすべて「OAuth 無し」を意味し、
 * いずれも `null` を返す。
 *
 * scopes / audiences はソートして呼び出し側の並び順に依存しないようにする。
 * 未指定フィールドは明示的に `null` を既定値とし、undefined と明示的 null とで
 * ハッシュが変わらないようにする。
 *
 * `MCPOAuthConfig` の全フィールド（oauth-provider.ts:51-62）をハッシュ対象にする。
 * 修正前は `clientId` / `scopes` / `authorizationUrl` / `tokenUrl` だけをハッシュしていたため、
 * `clientSecret` / `audiences` / `redirectUri` / `tokenParamName` / `registrationUrl` だけが
 * 異なる 2 つの設定が同じ指紋にまとまってプールエントリを共有し、最初の設定の
 * 実効的な認証情報・audience・リダイレクト先が 2 つ目のセッションのトランスポートに
 * 漏れていた。特に `clientSecret`（コンフィデンシャルクライアント）と
 * `audiences`（複数 audience トークン）で重要。
 * 【補足】`[...o.scopes].sort()` はスプレッド構文で配列をコピーしてからソートしている
 * （`sort()` は破壊的なので、元の設定オブジェクトを書き換えないため）。
 */
export function canonicalOAuth(
  o?: MCPOAuthConfig | null,
): Record<string, unknown> | null {
  if (!o || !o.enabled) return null;
  return {
    enabled: true,
    clientId: o.clientId ?? null,
    clientSecret: o.clientSecret ?? null,
    scopes: o.scopes ? [...o.scopes].sort() : null,
    audiences: o.audiences ? [...o.audiences].sort() : null,
    authorizationUrl: o.authorizationUrl ?? null,
    tokenUrl: o.tokenUrl ?? null,
    redirectUri: o.redirectUri ?? null,
    tokenParamName: o.tokenParamName ?? null,
    registrationUrl: o.registrationUrl ?? null,
  };
}

/**
 * Sort entries by key for stable JSON. Returns `[]` for nullish input
 * so callsites can treat `undefined` env / headers identically to
 * empty objects.
 *
 * 日本語
 * JSON 化の結果を安定させるため、エントリをキー順にソートする。nullish
 * （null / undefined）の入力には `[]` を返すので、呼び出し側は未定義の env / headers を
 * 空オブジェクトと同じに扱える。
 * 【補足】JavaScript のオブジェクトはキーの挿入順を保持するため、同じ内容でも
 * 挿入順が違うと JSON.stringify の結果が変わる。それを防ぐためのソート。
 */
function sortedEntries(
  obj: Record<string, string> | undefined | null,
): Array<[string, string]> {
  if (!obj) return [];
  return Object.entries(obj).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
}

/**
 * Compute the pool fingerprint for an MCP server config. Two configs
 * with identical transport, auth, env, and shared tool-snapshot settings
 * produce the same fingerprint and thus share a pool entry; any divergence
 * creates a distinct entry. App resource limits belong in the key because
 * discovery stores them in the shared tool snapshot without per-session
 * re-projection. They hash at their enforced (clamped/floored/defaulted)
 * values — the same normalization the read site applies — so configs whose
 * effective policy is byte-identical share one entry instead of spawning a
 * second process for one server.
 *
 * Hashed fields (transport and shared tool-snapshot settings):
 *   transport, command, args, cwd, env, url, httpUrl, tcp, headers,
 *   timeout, appResourceMaxBytes, appResourceTimeoutMs, versionNegotiation,
 *   oauth, authProviderType, targetAudience,
 *   targetServiceAccount
 *
 * Excluded fields (per-session filter / metadata; do NOT change the
 * underlying transport):
 *   includeTools, excludeTools, trust, alwaysLoadTools, description,
 *   extensionName,
 *   discoveryTimeoutMs (operational tuning; honored from the first
 *   acquire's config but not in the key — see TODO below)
 *
 * TODO(follow-up): if two sessions race-acquire the same key with
 * different discoveryTimeoutMs values, the first wins. This matches
 * previous behavior (per-session managers each used their own timeout)
 * but could surprise operators tuning per-session. Acceptable for v1.
 *
 * 日本語
 * MCP サーバー設定のプール指紋を計算する。トランスポート・認証・環境変数・
 * 共有ツールスナップショット設定がすべて同一の 2 つの設定は同じ指紋になり、
 * プールエントリを共有する。どれかが異なれば別エントリになる。
 * アプリリソースの上限値もキーに含める。ディスカバリーがこれらを共有ツールスナップショットに
 * 保存し、セッションごとに再投影しないため。上限値は実際に適用される値
 * （丸め・下限適用・既定値補完の後）でハッシュする — 読み取り側と同じ正規化なので、
 * 実効ポリシーが完全に同一の設定は 1 つのエントリを共有し、同じサーバーのために
 * 2 つ目のプロセスを起動しない。
 *
 * ハッシュ対象のフィールド（トランスポートと共有ツールスナップショットの設定）:
 *   transport, command, args, cwd, env, url, httpUrl, tcp, headers,
 *   timeout, appResourceMaxBytes, appResourceTimeoutMs, versionNegotiation,
 *   oauth, authProviderType, targetAudience, targetServiceAccount
 *
 * 除外するフィールド（セッション単位のフィルター / メタデータで、下層の
 * トランスポートを変えない）:
 *   includeTools, excludeTools, trust, alwaysLoadTools, description,
 *   extensionName,
 *   discoveryTimeoutMs（運用上の調整値。最初の acquire の設定値が使われるが
 *   キーには含めない — 下記 TODO 参照）
 *
 * TODO(follow-up): 2 つのセッションが異なる discoveryTimeoutMs で同じキーを
 * 競合して acquire した場合、先勝ちになる。これは以前の挙動（各セッションの
 * マネージャーがそれぞれのタイムアウトを使用）と一致するが、セッション単位で
 * 調整している運用者を驚かせる可能性がある。v1 としては許容範囲。
 *
 * 【補足】処理の流れ: (1) 対象フィールドを固定順のオブジェクトに詰める
 * （`?? null` で undefined を null に揃える）→ (2) JSON.stringify →
 * (3) SHA-256 → (4) 先頭 16 文字に切り詰め。
 * 【補足】ドキュメントの一覧には無いが、実装では extensionArtifactRevision も
 * （値がある場合のみ）キーに含めている。
 */
export function fingerprint(cfg: MCPServerConfig): PoolKey {
  const canonical = {
    transport: mcpTransportOf(cfg),
    // Reinstalling at the same path can leave command, arguments, and env
    // identical while changing the executable or the script it loads.
    // 同じパスに再インストールすると、command・引数・env は同一のまま、
    // 実行ファイルや読み込むスクリプトだけが変わることがある（そのため改訂番号をキーに含める）。
    // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッドの定石。
    // 値が無いときはキー自体を出さないので、従来の設定の指紋が変わらない。
    ...(cfg.extensionArtifactRevision
      ? { extensionArtifactRevision: cfg.extensionArtifactRevision }
      : {}),
    command: cfg.command ?? null,
    args: cfg.args ?? [],
    cwd: cfg.cwd ?? null,
    env: sortedEntries(cfg.env),
    url: cfg.url ?? null,
    httpUrl: cfg.httpUrl ?? null,
    tcp: cfg.tcp ?? null,
    headers: sortedEntries(cfg.headers),
    timeout: cfg.timeout ?? null,
    appResourceMaxBytes: effectiveAppResourceMaxBytes(cfg.appResourceMaxBytes),
    appResourceTimeoutMs: effectiveAppResourceTimeoutMs(
      cfg.appResourceTimeoutMs,
    ),
    automaticVersionNegotiation: cfg.versionNegotiation === 'auto',
    oauth: canonicalOAuth(cfg.oauth),
    authProviderType: cfg.authProviderType ?? null,
    targetAudience: cfg.targetAudience ?? null,
    targetServiceAccount: cfg.targetServiceAccount ?? null,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Build the `ConnectionId` from server name + computed fingerprint.
 * Form: `${name}::${fp16hex}`. Same name + different fingerprints
 * (e.g. divergent OAuth tokens or env between sessions) yields
 * distinct ConnectionIds — see global state coexistence for how
 * the global `serverStatuses` Map handles multi-entry name collisions.
 *
 * 日本語
 * サーバー名と計算した指紋から `ConnectionId` を組み立てる。
 * 形式は `${name}::${fp16hex}`。名前が同じでも指紋が異なれば（例: セッション間で
 * OAuth トークンや env が食い違う）別の ConnectionId になる。グローバルな
 * `serverStatuses` Map が同名の複数エントリをどう扱うかは「グローバル状態の共存」を参照。
 */
export function connectionIdOf(
  serverName: string,
  cfg: MCPServerConfig,
): ConnectionId {
  return `${serverName}::${fingerprint(cfg)}` as ConnectionId;
}

/**
 * Parse a ConnectionId back into its components. Useful for status
 * routes that need to surface the (serverName, entryIndex) pair
 * without exposing the raw fingerprint to clients.
 *
 * 日本語
 * ConnectionId を構成要素に分解する。生の指紋をクライアントに見せずに
 * （serverName, entryIndex）の組を返す必要があるステータス系ルートで役立つ。
 * 【補足】`lastIndexOf('::')` を使うのは、サーバー名自体に `::` が含まれていても
 * 末尾の指紋（16 進なので `::` を含まない）を正しく切り出すため。
 */
export function parseConnectionId(id: ConnectionId): {
  serverName: string;
  fingerprint: PoolKey;
} {
  const sep = id.lastIndexOf('::');
  if (sep < 0) {
    throw new Error(`Invalid ConnectionId: ${id}`);
  }
  return {
    serverName: id.slice(0, sep),
    fingerprint: id.slice(sep + 2),
  };
}
