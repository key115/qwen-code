/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Single owner of the GitHub API-root → web-origin mapping. The adapter
 * resolves prompt-metadata URLs with it, and the daemon's channel-events
 * route emits the resolved origin as link metadata, so browser clients
 * concatenate a ready origin instead of re-deriving it (the browser bundle
 * cannot import this Node-only package).
 *
 * 日本語
 * GitHub API ルート（API root）→ Web オリジン（web origin）の対応付けを一手に担う唯一の場所。
 * アダプターはプロンプトのメタデータ URL をこれで解決し、デーモンの channel-events ルートは
 * 解決済みのオリジンをリンクメタデータとして送出する。そのためブラウザ側クライアントは
 * オリジンを自前で導出し直さず、出来上がったオリジンを連結するだけでよい
 * （ブラウザ用バンドルはこの Node 専用パッケージを import できないため）。
 *
 * 【補足】このファイルの役割: 設定値 baseUrl（REST API のルート URL）から、PR やコメントへの
 * リンクに使う Web 画面のオリジンを求める。変換例:
 *   1. 未設定/空文字 → 'https://api.github.com' として扱い → 'https://github.com'
 *   2. GHE Server 'https://ghe.example.com/api/v3' → 末尾 /api/v3 を除去 → 'https://ghe.example.com'
 *   3. GHE Cloud データレジデンシー 'https://api.acme.ghe.com' → 'https://acme.ghe.com'
 *   4. 末尾のスラッシュは除去する
 * 主な呼び出し元: GithubAdapter.ts のコンストラクター（this.webOrigin）、
 * packages/cli/src/serve/channel-link-meta.ts、packages/cli/src/serve/server/pr-watch-deps.ts
 * （後者 2 つは package.json の exports のサブパス '@qwen-code/channel-github/web-origin' 経由）。
 * 引数が unknown 型なのは、検証前の設定オブジェクトの値をそのまま受け取るため（文字列以外は既定値扱い）。
 */
export function resolveGithubWebOrigin(baseUrl: unknown): string {
  const raw =
    typeof baseUrl === 'string' && baseUrl.trim()
      ? baseUrl.trim()
      : 'https://api.github.com';
  return (
    raw
      .replace(/\/api\/v3\/?$/, '')
      .replace(/^https:\/\/api\.github\.com/, 'https://github.com')
      // GitHub Enterprise Cloud data-residency tenants serve the web UI at
      // <tenant>.ghe.com and the REST API at api.<tenant>.ghe.com. Binding
      // URLs carry the web host, so map the API host to it. Scoped to a
      // single .ghe.com label on purpose: a self-hosted GHE Server may
      // legitimately serve web and API from an `api.`-prefixed host.
      // 日本語
      // GitHub Enterprise Cloud のデータレジデンシー（data residency）テナントは、Web UI を
      // <tenant>.ghe.com で、REST API を api.<tenant>.ghe.com で提供する。バインディングの URL は
      // Web 側のホストを持つので、API ホストを Web ホストへ変換する。対象を .ghe.com 直下の
      // 1 ラベルに限定しているのは意図的: 自前ホストの GHE Server は `api.` で始まるホストで
      // Web と API の両方を正当に提供している場合があるため。
      .replace(/^https:\/\/api\.([^./]+\.ghe\.com)/i, 'https://$1')
      .replace(/\/+$/, '')
  );
}
