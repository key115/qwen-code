// 【補足】このファイルの役割: サイドバーの「アーカイブ済み会話」一覧の並べ替え・検索・日時表示を担う純粋関数群。
// 並べ替え設定はホスト（接続先）ごとに localStorage へ保存する。呼び出し元は WebShellSidebar.tsx
// （readArchivedSessionSort / compareArchivedSessions / matchesArchivedSearch / toServerArchivedSortBy 等）。
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { sessionMatchesGitQuery } from './sessionSearch';

// 【補足】並べ替えの種類: 更新日時 / 最後にユーザーが質問した日時 / 作成日時 / 名前順。
export type ArchivedSessionSort =
  | 'updatedAt'
  | 'lastUserPromptAt'
  | 'createdAt'
  | 'alphabetical';

// 【補足】アーカイブ一覧の種類フィルタ（すべて・タスク・チャネル・ローカル・クラウド）。
export type ArchivedConversationType =
  | 'all'
  | 'tasks'
  | 'channels'
  | 'local'
  | 'cloud';

// 【補足】行に表示する日時がどの項目由来か（ラベル表示の切り替えに使う）。
export type ArchivedTimestampKind =
  | 'updatedAt'
  | 'lastUserPromptAt'
  | 'createdAt';

const ARCHIVED_SORT_STORAGE_PREFIX = 'web-shell:archived-session-sort:';

// 【補足】localStorage から読んだ任意の文字列が正しい並べ替え値かを確かめる型ガード。
// `value is ArchivedSessionSort` を返すので、true の分岐では型が絞り込まれる。
function isArchivedSessionSort(
  value: string | null,
): value is ArchivedSessionSort {
  return (
    value === 'updatedAt' ||
    value === 'lastUserPromptAt' ||
    value === 'createdAt' ||
    value === 'alphabetical'
  );
}

// 【補足】保存済みの並べ替え設定を読む。未保存・不正値・ストレージ使用不可のときは 'updatedAt'（更新日時順）。
export function readArchivedSessionSort(host: string): ArchivedSessionSort {
  try {
    const raw = localStorage.getItem(`${ARCHIVED_SORT_STORAGE_PREFIX}${host}`);
    return isArchivedSessionSort(raw) ? raw : 'updatedAt';
  } catch {
    return 'updatedAt';
  }
}

export function writeArchivedSessionSort(
  host: string,
  sort: ArchivedSessionSort,
): void {
  try {
    localStorage.setItem(`${ARCHIVED_SORT_STORAGE_PREFIX}${host}`, sort);
  } catch {
    // Storage may be disabled by an embedding host.
    // 埋め込み先のホストによってストレージが無効化されている場合がある。
  }
}

// 【補足】サーバー（デーモン）の一覧 API に渡す sortBy 値に変換する。サーバーは updatedAt と lastUserPromptAt
// しか扱えないので、作成日時順・名前順は updatedAt でページ取得してからクライアント側で並べ替える。
// サーバーが「質問日時順」をサポートしていない場合は undefined（パラメータを送らない）。
export function toServerArchivedSortBy(
  sort: ArchivedSessionSort,
  questionSortSupported: boolean,
): 'updatedAt' | 'lastUserPromptAt' | undefined {
  if (!questionSortSupported) return undefined;
  return sort === 'lastUserPromptAt' ? 'lastUserPromptAt' : 'updatedAt';
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// 【補足】行に表示する日時を選ぶ。並べ替え種別に応じた候補を優先順に試し、最初に有効な日時を返す。
// 例: 質問日時順なら lastUserPromptAt → updatedAt → createdAt の順でフォールバックする。
export function resolveArchivedSessionTimestamp(
  session: DaemonSessionSummary,
  sort: ArchivedSessionSort,
): { iso: string; kind: ArchivedTimestampKind } | undefined {
  const candidates: Array<{
    iso: string | undefined;
    kind: ArchivedTimestampKind;
  }> =
    sort === 'lastUserPromptAt'
      ? [
          { iso: session.lastUserPromptAt, kind: 'lastUserPromptAt' },
          { iso: session.updatedAt, kind: 'updatedAt' },
          { iso: session.createdAt, kind: 'createdAt' },
        ]
      : sort === 'createdAt'
        ? [
            { iso: session.createdAt, kind: 'createdAt' },
            { iso: session.updatedAt, kind: 'updatedAt' },
          ]
        : [
            { iso: session.updatedAt, kind: 'updatedAt' },
            { iso: session.createdAt, kind: 'createdAt' },
          ];
  for (const candidate of candidates) {
    if (candidate.iso && parseTimestampMs(candidate.iso) !== undefined) {
      return { iso: candidate.iso, kind: candidate.kind };
    }
  }
  return undefined;
}

// 【補足】UI 言語に合わせて日時を整形する（Intl.DateTimeFormat）。不正な言語タグで例外が出たら既定ロケールで表示する。
export function formatArchivedTimestamp(iso: string, language: string): string {
  const ms = parseTimestampMs(iso);
  if (ms === undefined) return '';
  const date = new Date(ms);
  try {
    return new Intl.DateTimeFormat(language, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

// 【補足】降順（新しい順）の比較。値が無い（undefined）ものは常に末尾へ回す。
function compareDescOptional(
  aMs: number | undefined,
  bMs: number | undefined,
): number {
  if (aMs !== undefined && bMs !== undefined) return bMs - aMs;
  if (aMs !== undefined) return -1;
  if (bMs !== undefined) return 1;
  return 0;
}

// 【補足】Array.prototype.sort() 用の比較関数。
// - alphabetical: 表示名の大文字小文字を区別しない比較（名前なしは末尾）
// - createdAt: 作成日時の新しい順
// - lastUserPromptAt: 質問日時の新しい順、同じなら更新日時順
// - それ以外（updatedAt）: 更新日時（無ければ作成日時）の新しい順
// いずれも最後は sessionId で順序を確定させ、並びが不安定にならないようにする。
export function compareArchivedSessions(
  a: DaemonSessionSummary,
  b: DaemonSessionSummary,
  sort: ArchivedSessionSort,
): number {
  if (sort === 'alphabetical') {
    const aTitle = a.displayName?.trim() ?? '';
    const bTitle = b.displayName?.trim() ?? '';
    if (aTitle && !bTitle) return -1;
    if (!aTitle && bTitle) return 1;
    if (aTitle && bTitle) {
      const byTitle = aTitle.localeCompare(bTitle, undefined, {
        sensitivity: 'base',
      });
      if (byTitle !== 0) return byTitle;
    }
    return a.sessionId.localeCompare(b.sessionId);
  }

  if (sort === 'createdAt') {
    const byCreated = compareDescOptional(
      parseTimestampMs(a.createdAt),
      parseTimestampMs(b.createdAt),
    );
    if (byCreated !== 0) return byCreated;
    return a.sessionId.localeCompare(b.sessionId);
  }

  if (sort === 'lastUserPromptAt') {
    const byQuestion = compareDescOptional(
      parseTimestampMs(a.lastUserPromptAt),
      parseTimestampMs(b.lastUserPromptAt),
    );
    if (byQuestion !== 0) return byQuestion;
  }

  const byUpdated = compareDescOptional(
    parseTimestampMs(a.updatedAt ?? a.createdAt),
    parseTimestampMs(b.updatedAt ?? b.createdAt),
  );
  if (byUpdated !== 0) return byUpdated;
  return a.sessionId.localeCompare(b.sessionId);
}

// 【補足】アーカイブ検索: 表示名・セッション id の部分一致、または git 情報（PR 番号・ブランチ等）での一致。
// 空の検索語ならすべて一致とみなす。
export function matchesArchivedSearch(
  session: DaemonSessionSummary,
  rawQuery: string,
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const label = session.displayName?.trim().toLowerCase() ?? '';
  return (
    label.includes(query) ||
    session.sessionId.toLowerCase().includes(query) ||
    sessionMatchesGitQuery(session, query)
  );
}
