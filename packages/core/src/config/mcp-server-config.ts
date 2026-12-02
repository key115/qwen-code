/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP（Model Context Protocol: 外部ツールサーバーをエージェントに接続する
// 標準プロトコル）サーバーの設定を表すクラス MCPServerConfig と、関連する型・判定関数を定義する。
// 設定は settings.json / .mcp.json / 拡張機能 / --mcp-config などから組み立てられ
// （明示的な new MCPServerConfig(...) は packages/cli/src/acp-integration/acpAgent.ts などにある）、
// packages/core/src/tools/mcp-client.ts / mcp-client-manager.ts などの接続処理へ渡される。
// 主な内容: スコープ（由来）と承認ゲート、利用不可理由、サーバー名の glob パターン照合。

import type { MCPOAuthConfig } from '../mcp/oauth-provider.js';

/**
 * Provenance of an MCP server config. Two purposes (see issue #4615):
 *
 * - **Approval gating**: `'project'` (a workspace `.mcp.json`) and `'workspace'`
 *   (a workspace `.qwen/settings.json`) are checked-in / shareable and therefore
 *   untrusted — both are held behind the pending-approval gate. See
 *   {@link isGatedMcpScope}.
 * - **Precedence**: `'workspace'` and `'system'` rank ABOVE a `.mcp.json`
 *   server, while user/default-scoped servers (left `scope` unset) rank below it
 *   — so `.mcp.json` overrides user settings but never enterprise-enforced
 *   `'system'` settings.
 *
 * Configs from user/default settings, extensions, and `--mcp-config` leave
 * `scope` unset.
 *
 * 日本語
 * MCP サーバー設定の由来。用途は二つ（#4615）。
 * - 承認の判定。ワークスペースの `.mcp.json`（`'project'`）とワークスペースの `.qwen/settings.json`（`'workspace'`）は、リポジトリに登録され共有できる設定のため信頼せず、どちらも承認待ちにする。{@link isGatedMcpScope} を参照。
 * - 優先順位。`'workspace'` と `'system'` は `.mcp.json` のサーバーより優先する。 `scope` を設定しないユーザーや既定スコープのサーバーはより低い。`.mcp.json` はユーザー設定を上書きできるが、組織で強制した `'system'` 設定は上書きできない。
 * ユーザーや既定の設定、拡張機能、`--mcp-config` から来た設定では `scope` を設定しない。
 */
export type McpServerScope = 'project' | 'workspace' | 'system';

/**
 * Why an MCP server's tools are currently unavailable, used to give the model a
 * precise tool-not-found recovery action. See
 * `Config.getMcpServerUnavailableReason` in `./config.ts`.
 * - `removed`: deleted from config this session.
 * - `not_allowed`: filtered out by the `mcp.allowed` allow-list.
 * - `excluded`: present in the `mcp.excluded` list.
 * - `pending_approval`: a gated server awaiting approval (#4615).
 *
 * 日本語
 * MCP サーバーのツールが現在使えない理由。ツールが見つからないときに、モデルへ正確な復旧方法を伝えるために使う。`./config.ts` の `Config.getMcpServerUnavailableReason` を参照。
 * - `removed` はこのセッション中に設定から削除された。
 * - `not_allowed` は `mcp.allowed` の許可リストの対象外。
 * - `excluded` は `mcp.excluded` に含まれる。
 * - `pending_approval` は承認が必要で、まだ承認を待っている（#4615）。
 */
export type McpServerUnavailableReason =
  | 'removed'
  | 'not_allowed'
  | 'excluded'
  | 'pending_approval';

/**
 * Scopes whose servers are checked-in / shareable and therefore untrusted: they
 * must be approved before the discovery layer connects them. `'system'`
 * (enterprise-enforced) and unset (user/default/CLI/extension) scopes are
 * trusted and never gated. See issue #4615.
 *
 * 日本語
 * サーバーがリポジトリに登録または共有され得るため、信頼しないスコープ。検出処理は承認後に接続する。組織が強制する `'system'` と、ユーザー、既定、CLI、拡張機能の未指定スコープは信頼済みで、承認判定の対象外。#4615 を参照。
 */
export function isGatedMcpScope(scope: McpServerScope | undefined): boolean {
  return scope === 'project' || scope === 'workspace';
}

/**
 * Test whether a server name matches a single pattern. Patterns use simple
 * glob semantics: `*` matches any sequence of characters (including empty),
 * `?` matches exactly one character. A pattern without glob characters is
 * compared as an exact string (no behavior change for existing configs).
 * Uses an iterative two-pointer algorithm — O(n×m) worst case, no regex,
 * no backtracking vulnerability.
 *
 * 日本語
 * サーバー名が一つのパターンに一致するか調べる。単純な glob として、`*` は空を含む任意の文字列に、`?` はちょうど一文字に一致する。glob 文字がなければ文字列の完全一致で比較し、既存設定の挙動は変わらない。二つの位置を進める反復アルゴリズムで、最悪計算量は O(n×m)。正規表現を使わず、バックトラッキングの脆弱性はない。
 */
export function matchesServerPattern(name: string, pattern: string): boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return name === pattern;
  }
  // 【補足】ni = name 側の位置、pi = pattern 側の位置。starPi / starNi は直近の `*` の位置と、
  // その `*` に照合を始めた name 側の位置。不一致が起きたら直近の `*` に戻り、`*` が 1 文字多く
  // 吸収したものとして再試行する（戻り先として直近の `*` 1 つだけを保持する方式。`*` は空から始めて 1 文字ずつ広げる）。
  // 例: name='server-a', pattern='ser*a' → 'ser' 一致後、`*` が 'ver-' を吸収し、最後の 'a' が一致。
  let ni = 0;
  let pi = 0;
  let starNi = -1;
  let starPi = -1;
  while (ni < name.length) {
    if (
      pi < pattern.length &&
      (pattern[pi] === '?' || pattern[pi] === name[ni])
    ) {
      ni++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starPi = pi++;
      starNi = ni;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      ni = ++starNi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

/**
 * Test whether a server name matches any pattern in the given list.
 * Returns false for an empty or undefined list.
 *
 * 日本語
 * サーバー名が指定された一覧のいずれかのパターンに一致するか調べる。一覧が空または未定義なら false。
 */
export function matchesAnyServerPattern(
  name: string,
  patterns: string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((p) => matchesServerPattern(name, p));
}

// 【補足】MCP サーバーへの認証方式。動的検出（OAuth の自動ディスカバリ）、Google の認証情報
// （ADC）、サービスアカウントの借用（impersonation）のいずれか。
export enum AuthProviderType {
  DYNAMIC_DISCOVERY = 'dynamic_discovery',
  GOOGLE_CREDENTIALS = 'google_credentials',
  SERVICE_ACCOUNT_IMPERSONATION = 'service_account_impersonation',
}

// 【補足】MCP サーバー 1 件分の設定（不変の値オブジェクト）。
// コンストラクタ引数に `readonly` を付けた「パラメータプロパティ」構文なので、各引数がそのまま
// 読み取り専用の公開フィールドになり、本体 `{}` は空でよい（Java の record に近い使い方）。
// どのトランスポートを使うかは、設定されたフィールド（command / url / httpUrl / tcp）で決まる。
// 引数は位置引数のため、新しい項目は既存の呼び出し箇所を壊さないよう常に末尾へ追加されている。
export class MCPServerConfig {
  constructor(
    // For stdio transport
    //
    // 日本語
    // stdio トランスポート用。
    readonly command?: string,
    readonly args?: string[],
    readonly env?: Record<string, string>,
    readonly cwd?: string,
    // For sse transport
    //
    // 日本語
    // SSE トランスポート用。
    readonly url?: string,
    // For streamable http transport
    //
    // 日本語
    // Streamable HTTP トランスポート用。
    readonly httpUrl?: string,
    readonly headers?: Record<string, string>,
    // For websocket transport
    //
    // 日本語
    // WebSocket トランスポート用。
    readonly tcp?: string,
    // Common
    //
    // 日本語
    // 共通設定。
    // 【補足】timeout はツール呼び出しのタイムアウト（ミリ秒）。trust が true のサーバーは、
    // そのツール実行時のユーザー確認を省略する（信頼済み扱い。ただしフォルダーが信頼済みの場合のみ。
    // packages/core/src/tools/mcp-tool.ts を参照）。
    readonly timeout?: number,
    readonly trust?: boolean,
    // Metadata
    //
    // 日本語
    // メタデータ。
    readonly description?: string,
    readonly includeTools?: string[],
    readonly excludeTools?: string[],
    readonly extensionName?: string,
    // OAuth configuration
    //
    // 日本語
    // OAuth 設定。
    // 【補足】authProviderType は認証方式（上の AuthProviderType）を明示するときに使う。
    readonly oauth?: MCPOAuthConfig,
    readonly authProviderType?: AuthProviderType,
    // Service Account Configuration
    //
    // 日本語
    // サービスアカウントの設定。
    /* targetAudience format: CLIENT_ID.apps.googleusercontent.com （targetAudience の形式は CLIENT_ID.apps.googleusercontent.com。） */
    readonly targetAudience?: string,
    /* targetServiceAccount format: <service-account-name>@<project-num>.iam.gserviceaccount.com （targetServiceAccount の形式は <service-account-name>@<project-num>.iam.gserviceaccount.com。） */
    readonly targetServiceAccount?: string,
    // SDK MCP server type - 'sdk' indicates server runs in SDK process
    //
    // 日本語
    // SDK の MCP サーバー種別。'sdk' はサーバーが SDK のプロセス内で動くことを示す。
    readonly type?: 'sdk',
    /**
     * Per-server cap on the discovery handshake (`connect` + `tools/list` +
     * `prompts/list` + `resources/list`). Defaults: 30s for stdio servers,
     * 5s for remote HTTP/SSE. Tool-call timeout (`timeout` above) is
     * unaffected — a long-running tool invocation is not a startup
     * pathology. Appended at the end of the parameter list to avoid
     * shifting positional arguments at the many `new MCPServerConfig(...)`
     * call sites.
     *
     * 日本語
     * サーバーごとの検出ハンドシェイク（`connect`、`tools/list`、`prompts/list`、`resources/list`）の制限時間。既定では stdio は30秒、リモートの HTTP や SSE は5秒。上の `timeout` によるツール呼び出しの制限には影響しない。長時間のツール実行自体は起動時の異常ではないため。多数の `new MCPServerConfig(...)` の位置引数がずれないよう、引数リストの末尾に追加する。
     */
    readonly discoveryTimeoutMs?: number,
    /**
     * Provenance of this server config (see {@link McpServerScope}). Gated
     * scopes (`'project'`, `'workspace'`) are held behind the pending-approval
     * gate; `'system'` and unset scopes connect as before. Also drives
     * precedence in `assembleMcpServers`. Appended at the end of the parameter
     * list to avoid shifting positional arguments at the many
     * `new MCPServerConfig(...)` call sites. See issue #4615.
     *
     * 日本語
     * このサーバー設定の由来（{@link McpServerScope} を参照）。`'project'` と `'workspace'` は承認まで接続を保留する。`'system'` と未指定は従来どおり接続する。`assembleMcpServers` の優先順位にも使う。多数の `new MCPServerConfig(...)` の位置引数をずらさないよう、引数リストの末尾に追加する。#4615 を参照。
     */
    readonly scope?: McpServerScope,
    readonly alwaysLoadTools?: boolean,
    readonly agentPluginV1?: boolean,
    readonly versionNegotiation?: 'auto' | 'legacy',
    readonly appResourceMaxBytes?: number,
    readonly appResourceTimeoutMs?: number,
    /** Internal artifact identity of an extension-provided transport. （拡張機能が提供するトランスポートの内部アーティファクト識別子。） */
    readonly extensionArtifactRevision?: string,
  ) {}
}

/**
 * Check if an MCP server config represents an SDK server
 *
 * 日本語
 * MCP サーバー設定が SDK サーバーを表すか確認する。
 */
export function isSdkMcpServerConfig(config: MCPServerConfig): boolean {
  return config.type === 'sdk';
}
