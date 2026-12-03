/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import stableStringify from 'json-stable-stringify';
import { getPluginEnvironment } from './connector/transport/support.js';
import { normalizeMcpServerType } from '../config/mcpServerTypeNormalization.js';
import { expandMcpEnvVars } from './mcpEnvExpansion.js';
import {
  MCP_ENTERPRISE_SOURCE,
  type MCPServerConfig,
} from './mcpServerConfig.js';
import { isMcpHostAuthenticated } from './authenticationOwnership.js';

// 【補足】このファイルの役割: リモート（HTTP/SSE）MCP サーバーの OAuth トークンを保存・検索するときの
// 「キー」を決める。oauth-token-storage.ts（トークン保存）や connector/oauth/provider.ts（OAuth 処理）が使う。
// 接続先 URL・トランスポート種別・固定ヘッダーが変わったら別の ID になるので、例えば URL を別サーバーに
// 書き換えたとき、以前のサーバー向けトークンが誤って送られることを防げる（セキュリティ上の意味がある）。

/** Which stored OAuth credentials belong to a server. （保存済みの OAuth 認証情報のうち、どれがそのサーバーのものか） */
export interface McpOAuthCredentialIdentity {
  /**
   * The storage key: `<name>|<16 hex of sha256({type, url, headers})>`, the
   * name being `plugin:<plugin name>:<server>` for a plugin's server. A
   * change of transport, address or static headers is a new identity.
   *
   * 日本語
   * 保存キー: `<name>|<sha256({type, url, headers}) の先頭 16 桁（16 進）>`。プラグインのサーバーでは
   * name は `plugin:<プラグイン名>:<サーバー名>` になる。トランスポート・接続先・固定ヘッダーの
   * いずれかが変われば別の ID になる。
   */
  readonly key: string;
  /** Where credentials were stored before: the bare server name. （旧形式の保存キー: サーバー名そのもの） */
  readonly legacyKey: string;
  /**
   * The key the first plugin credential scheme used,
   * `plugin:<plugin name>:<server>`; read and removed alongside `legacyKey`.
   *
   * 日本語
   * 最初のプラグイン用認証情報方式が使っていたキー `plugin:<プラグイン名>:<サーバー名>`。
   * `legacyKey` と同様に、読み取り（移行）と削除の対象になる。
   */
  readonly legacyPluginKey?: string;
  /** The server address, expanded and normalized. （環境変数展開・正規化済みのサーバー URL） */
  readonly url: string;
  readonly fromPlugin: boolean;
  readonly enterprise?: boolean;
}

/**
 * The credential identity of a server that signs in with local OAuth;
 * undefined for one that cannot (stdio, SDK-hosted, or host-authenticated).
 * Variables are expanded the way the connection expands them, so a raw and
 * an expanded config give the same identity.
 *
 * 日本語
 * ローカルの OAuth でサインインするサーバーの認証情報 ID を返す。それができないサーバー
 * （stdio、SDK ホスト、ホスト側で認証されるもの）では undefined。
 * 変数は接続時と同じ方法で展開するので、生の設定と展開済みの設定で同じ ID になる。
 *
 * 【補足】処理の流れ:
 * 1. URL（httpUrl 優先、なければ url）がない・ホスト認証・SDK なら対象外として undefined
 * 2. プロセス環境変数＋プラグイン用環境変数で `${VAR}` を展開し、URL を正規化
 * 3. トランスポート種別を決め、ヘッダー値も展開
 * 4. {type, url, headers} をキー順を揃えて JSON 化し SHA-256 → 先頭 16 桁をダイジェストにする
 * 5. 企業管理（enterprise）/ プラグイン / 通常 で名前の形式を変えてキーを組み立てる
 */
export function mcpOAuthCredentialIdentity(
  serverName: string,
  config: MCPServerConfig,
): McpOAuthCredentialIdentity | undefined {
  const rawUrl = config.httpUrl ?? config.url;
  if (!rawUrl || isMcpHostAuthenticated(config) || config.type === 'sdk') {
    return undefined;
  }
  const env = { ...process.env, ...getPluginEnvironment(config.plugin) };
  const url = normalizeMcpServerUrl(expandMcpEnvVars(rawUrl, env));
  // A bare `url` is tried as Streamable HTTP first; the key must not depend
  // on whether this connection later fell back to SSE. Aliases are folded
  // here, as not every caller hands over a normalized config.
  // （`url` だけの指定はまず Streamable HTTP として試される。キーは、その接続が後で SSE に
  // フォールバックしたかどうかに依存してはならない。別名（alias）の正規化もここで行う。
  // 呼び出し元がすべて正規化済みの設定を渡すとは限らないため）
  const type = config.httpUrl
    ? 'http'
    : normalizeMcpServerType(config.type ?? 'http');
  const headers = Object.fromEntries(
    Object.entries(config.headers ?? {}).map(([name, value]) => [
      name,
      expandMcpEnvVars(value, env),
    ]),
  );
  const digest = createHash('sha256')
    .update(stableStringify({ type, url, headers }) ?? '')
    .digest('hex')
    .slice(0, 16);
  // 【補足】MCP_ENTERPRISE_SOURCE は設定オブジェクトに付けられる隠しプロパティのキー（企業管理設定の出どころ）。
  // 型定義に無いプロパティなので、交差型（`&`）で一時的に型を広げてから読み取っている。
  const enterprise = (
    config as MCPServerConfig & { [MCP_ENTERPRISE_SOURCE]?: string }
  )[MCP_ENTERPRISE_SOURCE];
  const name = enterprise
    ? `enterprise:${enterprise}:${serverName}`
    : config.plugin
      ? `plugin:${config.plugin.name}:${serverName}`
      : serverName;
  return {
    key: `${name}|${digest}`,
    legacyKey: enterprise ? `${name}|${digest}` : serverName,
    ...(enterprise ? { enterprise: true } : {}),
    url,
    fromPlugin: config.plugin !== undefined,
    ...(config.plugin ? { legacyPluginKey: name } : {}),
  };
}

/**
 * One spelling per address: lower-case host, no default port, no fragment,
 * no trailing `/` on a non-root path. Anything that is not a URL is kept as
 *
 * 日本語
 * 同じ接続先は 1 通りの表記にする: ホスト名は小文字、既定ポートは省略、フラグメント（#以降）は除去、
 * ルート以外のパスでは末尾の `/` を除去。URL として解釈できないものは書かれたまま残す。
 * 【補足】ホスト名の小文字化と既定ポート（https の 443 など）の省略は WHATWG URL の toString() が自動で行う。
 * 例: `HTTPS://Example.com:443/mcp/#x` → `https://example.com/mcp`
 * written.
 */
export function normalizeMcpServerUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }
    return parsed.toString();
  } catch {
    return url.trim();
  }
}
