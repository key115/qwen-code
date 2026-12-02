/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の `@` 補完に「過去のセッション」を候補として出す。
// core の SessionService で現在プロジェクトのセッション一覧を取得し、短時間キャッシュしたうえで
// 入力パターンで絞り込み、`session:<sessionId>` を値とする Suggestion に変換する。
// 主な呼び出し元: ui/hooks/useAtCompletion.ts（getSessionSuggestions）。
// 関連: session-mention-ref.ts（参照文字列の生成・解析）、atCommandProcessor.ts（送信時の解決）。

import { SessionService } from '@qwen-code/qwen-code-core';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../../runtime/agent-session-source.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import {
  buildSessionRef,
  SESSION_MENTION_PREFIX,
} from './session-mention-ref.js';
import { t } from '../../i18n/index.js';

const MAX_SESSION_SUGGESTIONS = 20;

/**
 * Short TTL for the per-cwd session listing cache. Listing walks the chats
 * dir (synchronous readdir/stat plus a bounded tail read per file), so
 * re-running it on every keystroke adds visible input latency. A few seconds
 * is short enough that a freshly created/renamed session still appears
 * promptly, while a burst of keystrokes reuses one listing.
 *
 * 日本語
 * cwd ごとのセッション一覧キャッシュの短い TTL（有効期限）。一覧取得は chats ディレクトリを走査する
 * （同期的な readdir/stat に加え、ファイルごとに上限付きの末尾読み込み）ため、キー入力のたびに
 * 再実行すると入力遅延が目に見える。数秒程度なら、新規作成・改名したセッションもすぐに反映される一方、
 * 連続したキー入力では 1 回分の一覧を使い回せる。
 */
const SESSION_LIST_CACHE_TTL_MS = 3000;

interface CacheEntry {
  items: SessionListItem[];
  expiresAt: number;
}

// Cache the visible listing keyed by cwd; pattern filtering is cheap and
// always applied fresh below.
// 表示用の一覧を cwd をキーにキャッシュする。パターンによる絞り込みは軽いので、下で毎回新しく適用する。
// 【補足】モジュールレベルの Map なのでプロセス内で共有される（Java の static フィールドに相当）。
const listingCache = new Map<string, CacheEntry>();

/** Test-only: clear the module-level listing cache between cases. （テスト専用: テストケース間でモジュールレベルの一覧キャッシュをクリアする。） */
export function __resetSessionSuggestionCacheForTest(): void {
  listingCache.clear();
}

// 【補足】キャッシュ付きのセッション一覧取得。キーは cwd と worktreeRoot を NUL 文字（\0）で
// 連結したもの（パスに現れない文字で区切り、衝突を防ぐ）。エージェント由来のセッション
// （AGENT_HOST / AGENT の source type）は補完候補から除外する。
async function listSessionsCached(
  cwd: string,
  nowMs: number,
  worktreeRoot?: string,
): Promise<SessionListItem[]> {
  const cacheKey = `${cwd}\0${worktreeRoot ?? ''}`;
  const cached = listingCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) {
    return cached.items;
  }
  try {
    const service =
      worktreeRoot !== undefined
        ? new SessionService(cwd, { worktreeRoot })
        : new SessionService(cwd);
    const res = await service.listSessions({
      size: MAX_SESSION_SUGGESTIONS,
      excludeSourceTypes: [
        AGENT_HOST_SESSION_SOURCE_TYPE,
        AGENT_SESSION_SOURCE_TYPE,
      ],
    });
    listingCache.set(cacheKey, {
      items: res.items,
      expiresAt: nowMs + SESSION_LIST_CACHE_TTL_MS,
    });
    return res.items;
  } catch {
    // Listing failure: cache nothing so the next keystroke retries, and yield
    // an empty list so file/MCP/extension completion is never blocked.
    // 一覧取得に失敗した場合: 何もキャッシュせず次のキー入力で再試行させ、
    // 空リストを返してファイル/MCP/拡張機能の補完を妨げないようにする。
    return [];
  }
}

/**
 * Lists prior sessions for the current project as `@` completion suggestions.
 * Scope is enforced by SessionService (current project only). The disk listing
 * is cached per cwd for a short TTL (see {@link SESSION_LIST_CACHE_TTL_MS}) so
 * rapid keystrokes don't re-walk the chats directory; pattern filtering runs
 * fresh on the cached items. A listing failure yields an empty list so the
 * Sessions tab simply shows nothing rather than breaking file/MCP/extension
 * completion.
 *
 * 日本語
 * 現在のプロジェクトの過去セッションを `@` 補完候補として列挙する。範囲（現在のプロジェクトのみ）は
 * SessionService が保証する。ディスク上の一覧は cwd ごとに短い TTL でキャッシュされる
 * （{@link SESSION_LIST_CACHE_TTL_MS} 参照）ので、素早いキー入力で chats ディレクトリを毎回走査しない。
 * パターンによる絞り込みはキャッシュされた項目に対して毎回行う。一覧取得に失敗した場合は空リストを返し、
 * Sessions タブが何も表示しないだけで、ファイル/MCP/拡張機能の補完は壊れない。
 *
 * @param nowMs Injected clock for the cache TTL (defaults to Date.now()).
 *   Exposed for deterministic tests.
 *   （キャッシュ TTL 用に注入する時刻。既定は Date.now()。テストを決定的にするために公開している）
 * @param worktreeRoot Configured `worktree.root` for matching sessions recorded
 *   from custom-root worktrees.
 *   （設定の `worktree.root`。独自ルートの worktree で記録されたセッションを照合するために使う）
 */
export async function getSessionSuggestions(
  cwd: string,
  pattern: string,
  nowMs: number = Date.now(),
  worktreeRoot?: string,
): Promise<Suggestion[]> {
  const items = await listSessionsCached(cwd, nowMs, worktreeRoot);

  // Strip the `session:` prefix when present. A bare `@session` (no colon)
  // is treated as an empty filter so the user sees all sessions rather than
  // filtering by the literal word "session".
  // `session:` プレフィックスがあれば取り除く。コロンなしの `@session` だけの場合は空フィルターとして
  // 扱い、"session" という単語で絞り込むのではなく全セッションを表示する。
  // 【補足】ラベルはカスタムタイトル → 最初のプロンプト → セッション ID の順で採用。
  // `satisfies Suggestion` は型を Suggestion に広げずに適合だけ検査する TS の構文
  // （`as` と違い、型不一致はコンパイルエラーになる）。
  const stripped = pattern.startsWith(SESSION_MENTION_PREFIX)
    ? pattern.slice(SESSION_MENTION_PREFIX.length)
    : pattern.toLowerCase() === 'session'
      ? ''
      : pattern;
  const needle = stripped.trim().toLowerCase();
  return items
    .map((s) => {
      const label = s.customTitle?.trim() || s.prompt || s.sessionId;
      const description = s.customTitle ? s.prompt : undefined;
      return {
        label,
        value: buildSessionRef(s.sessionId),
        description,
        sourceBadge: t('Session'),
        category: 'session' as const,
      } satisfies Suggestion;
    })
    .filter((sug) =>
      needle.length === 0
        ? true
        : `${sug.label} ${sug.description ?? ''}`
            .toLowerCase()
            .includes(needle),
    );
}
