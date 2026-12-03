/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell の画面状態（どのページ・どのセッションを開いているか）と
// ブラウザの URL を相互変換する（クライアントサイドルーティング）。
// URL の形:
// - <basePath>/                         → チャット（新規）
// - <basePath>/session/<sessionId>      → 特定セッションのチャット
// - <basePath>/<page>（plugins 等）     → 各管理ページ
// クエリ ?workspace=<id> または ?context=standalone|live でセッションの所属先を表す。
// basePath は Web Shell を /qwen のようなサブパスに埋め込むときの接頭辞。
// 主な呼び出し元: client/navigation.tsx（URL 変更の監視と history.pushState）。

// 【補足】`as const` により要素が文字列リテラル型のタプルになり、下の WebShellPage 型を導出できる。
export const WEB_SHELL_PAGES = [
  'plugins',
  'channels',
  'channel-events',
  'live',
  'scheduled-tasks',
  'pr-watches',
  'goals',
  'artifacts',
  'settings',
] as const;
export type WebShellPage = (typeof WEB_SHELL_PAGES)[number];
export interface SessionUrlTarget {
  sessionId?: string;
  workspaceId?: string;
  context?: 'standalone' | 'live';
}
// 【補足】ルート（画面）を表す型。`{ page: 'chat' } & SessionUrlTarget` は 2 つの型の
// 交差型（intersection type）で、両方のプロパティを併せ持つ。
export type WebShellRoute =
  | { page: WebShellPage }
  | ({ page: 'chat' } & SessionUrlTarget);

// 【補足】basePath の末尾スラッシュを除き、"/" で始まる絶対パスでない、またはクエリ/フラグメントを
// 含む場合は設定ミスとして例外を投げる。
export function normalizeNavigationBasePath(basePath = ''): string {
  const base = basePath.replace(/\/+$/, '');
  if (base && (!base.startsWith('/') || /[?#]/.test(base))) {
    throw new Error('Web Shell basePath must be an absolute URL pathname');
  }
  return base;
}

export function isWebShellPage(value: string): value is WebShellPage {
  return WEB_SHELL_PAGES.some((page) => page === value);
}

// 【補足】URL → ルートの変換。手順:
// 1. basePath 配下でなければ undefined（Web Shell の管轄外）。
// 2. クエリから所属先を決める（context が優先、なければ workspace）。
// 3. パスが空ならチャット、既知のページ名ならそのページ、/session/<id> ならそのセッション。
//    セッション ID は URL デコードし、不正なエンコードなら undefined。
export function readNavigationUrl(
  url: URL,
  basePath = '',
): WebShellRoute | undefined {
  const base = normalizeNavigationBasePath(basePath);
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
    return undefined;
  }
  const path = url.pathname.slice(base.length).replace(/\/$/, '');
  const context = url.searchParams.get('context');
  const workspaceId = url.searchParams.get('workspace') || undefined;
  const scope: SessionUrlTarget =
    context === 'standalone' || context === 'live'
      ? { context }
      : workspaceId
        ? { workspaceId }
        : {};
  if (!path) return { page: 'chat', ...scope };
  if (isWebShellPage(path.slice(1))) {
    return { page: path.slice(1) as WebShellPage };
  }
  const match = path.match(/^\/session\/([^/]+)$/);
  if (!match) return undefined;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
  return { page: 'chat', sessionId, ...scope };
}

// 【補足】ルート → URL の変換（readNavigationUrl の逆）。現在の URL を複製してパスを差し替え、
// workspace / context クエリは一旦消してから、セッション指定のチャットのときだけ付け直す。
// それ以外のクエリ（ホストアプリ独自のもの等）は保持される。
export function buildNavigationUrl(
  current: URL,
  route: WebShellRoute,
  basePath = '',
): URL {
  const url = new URL(current);
  const base = normalizeNavigationBasePath(basePath);
  url.pathname =
    route.page !== 'chat'
      ? `${base}/${route.page}`
      : route.sessionId
        ? `${base}/session/${encodeURIComponent(route.sessionId)}`
        : base || '/';
  url.searchParams.delete('workspace');
  url.searchParams.delete('context');
  if (route.page === 'chat' && route.sessionId) {
    if (route.context) url.searchParams.set('context', route.context);
    else if (route.workspaceId) {
      url.searchParams.set('workspace', route.workspaceId);
    }
  }
  return url;
}
