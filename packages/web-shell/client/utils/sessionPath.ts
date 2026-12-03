/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isWebShellPage } from './navigationUrl';

// 【補足】このファイルの役割: スタンドアロン版 Web Shell の URL パス（`<base>/session/<id>`）と
// セッション ID を相互変換する。アプリが `/app` のようなサブパス配下にデプロイされても動くよう、
// 現在のパスから「ベースパス」を推定して保持する。
// 呼び出し元: ManagedStandaloneApp.tsx、config/daemon.ts、constants/sessions.ts、splitUrl.ts など。

// 【補足】現在の pathname からベースパスを推定する。手順:
//   1. `.../session/<id>` 形式なら `/session/<id>` より前をベースパスとする
//      （正規表現の `(.*)` は貪欲マッチなので最後の `/session/` で区切られる）
//   2. そうでなければ末尾の `/` を除き、最後のセグメントが Web Shell のページ名
//      （isWebShellPage が真。例: 設定画面などのページ）ならそれを取り除いた部分をベースとする
//   3. どちらでもなければパス全体がベースパス
// 例: '/app/session/abc' → '/app'、'/session/abc' → ''（ルート）
export function inferStandaloneBasePath(pathname: string): string {
  const sessionPath = pathname.match(/^(.*)\/session\/[^/]+\/?$/);
  if (sessionPath) return sessionPath[1];
  const path = pathname.replace(/\/$/, '');
  const lastSlash = path.lastIndexOf('/');
  return isWebShellPage(path.slice(lastSlash + 1))
    ? path.slice(0, lastSlash)
    : path;
}

/**
 * Build the pathname for a standalone session URL while preserving any base
 * path the app is deployed under (e.g. `/app/session/<id>` stays under
 * `/app` instead of being reset to `/session/<id>`). With no session id,
 * returns the base path (or `/` at the root).
 *
 * 日本語
 * スタンドアロン版セッション URL の pathname を組み立てる。アプリのデプロイ先ベースパスは
 * 保持する（例: `/app/session/<id>` は `/session/<id>` にリセットされず `/app` 配下に残る）。
 * セッション ID が無い場合はベースパス（ルートなら `/`）を返す。
 * 【補足】ID は encodeURIComponent でエスケープするので、`/` などを含む ID でも 1 セグメントに収まる。
 */
export function buildSessionPathname(
  currentPathname: string,
  sessionId: string | undefined,
): string {
  const basePath = inferStandaloneBasePath(currentPathname);
  return sessionId
    ? `${basePath}/session/${encodeURIComponent(sessionId)}`
    : basePath || '/';
}

/**
 * Extract the session id from a standalone pathname. Anchored to the last
 * `/session/<id>` segment so it agrees with `buildSessionPathname`'s greedy
 * writer; a first-match parse would read the literal `session` segment when
 * the base path itself ends in `/session` (e.g. `/app/session/session/<id>`).
 *
 * 日本語
 * スタンドアロン版の pathname からセッション ID を取り出す。末尾の `/session/<id>` に固定して
 * マッチさせることで、`buildSessionPathname` の貪欲な組み立てと解釈を一致させる。最初に見つかった
 * 位置で解析すると、ベースパス自体が `/session` で終わる場合（例: `/app/session/session/<id>`）に
 * 文字どおりの `session` セグメントを ID と読み違えてしまう。
 * 【補足】decodeURIComponent は不正な % エスケープで例外を投げるため、その場合は undefined を返す。
 */
export function parseSessionId(pathname: string): string | undefined {
  const match = pathname.match(/\/session\/([^/]+)\/?$/);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}
