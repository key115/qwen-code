/**
 * Shared localStorage helpers for Web Shell session-organization collapse
 * state. Primary sidebar and per-workspace sections both write into one app
 * key so preferences survive reload without competing overwrites.
 *
 * Id conventions:
 * - Primary catalog: `group:<id>`, `recent`, `color:<name>`,
 *   `scheduled-task:<taskId>`, `channel-type:<type>`
 * - Workspace-scoped: `ws:<workspaceId>|group:<id>` (including automatic
 *   scheduled-task ids), `ws:<workspaceId>|ungrouped`
 *
 * 日本語
 * Web Shell のセッション整理（グループ等）の折りたたみ状態を扱う、共有の localStorage ヘルパー。
 * プライマリサイドバーとワークスペースごとのセクションの両方が 1 つのアプリ用キーに書き込むので、
 * 設定はリロード後も残り、互いに上書きし合うこともない。
 *
 * id の命名規則:
 * - プライマリカタログ: `group:<id>`, `recent`, `color:<name>`,
 *   `scheduled-task:<taskId>`, `channel-type:<type>`
 * - ワークスペース単位: `ws:<workspaceId>|group:<id>`（自動生成されるスケジュールタスクの id を含む）、
 *   `ws:<workspaceId>|ungrouped`
 *
 * 【補足】このファイルの役割: 上記 id を「折りたたまれているセクションの集合」として JSON 配列で保存・復元する。
 * WebShellSidebar.tsx（プライマリ側）と WorkspaceSection.tsx（ワークスペース側）から呼ばれる。
 * 「所有者（owner）」= どちらの UI が管理する id か、を `ws:` 接頭辞の有無で区別する。
 */

export const COLLAPSED_SESSION_SECTIONS_STORAGE_KEY =
  'qwen-code-web-shell-collapsed-session-groups';

// 【補足】ワークスペース単位の id に付く接頭辞。これが無い id はプライマリ側の所有とみなす。
const WORKSPACE_SECTION_PREFIX = 'ws:';

export function isPrimaryCollapsedSectionId(id: string): boolean {
  return !id.startsWith(WORKSPACE_SECTION_PREFIX);
}

export function workspaceGroupSectionId(
  workspaceId: string,
  groupId: string,
): string {
  return `${WORKSPACE_SECTION_PREFIX}${workspaceId}|group:${groupId}`;
}

export function workspaceUngroupedSectionId(workspaceId: string): string {
  return `${WORKSPACE_SECTION_PREFIX}${workspaceId}|ungrouped`;
}

export function isWorkspaceCollapsedSectionId(
  workspaceId: string,
  id: string,
): boolean {
  return id.startsWith(`${WORKSPACE_SECTION_PREFIX}${workspaceId}|`);
}

// 【補足】保存済みの折りたたみ id 集合を読み込む。SSR などで window が無い場合、JSON が壊れている場合、
// 配列でない場合はすべて空集合を返す（UI は「全部展開」で表示されるだけで、例外にはしない）。
// `(item): item is string =>` は型ガード（type predicate）で、filter の結果の型を string[] に絞り込む。
export function readCollapsedSessionSectionIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
    );
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      ),
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedSessionSectionIds(
  ids: ReadonlySet<string>,
): void {
  try {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(Array.from(ids).sort()),
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // プライベートブラウジングや埋め込み環境では localStorage が使えないことがある。
  }
}

/**
 * Replace one owner's subset of collapsed ids while preserving other owners
 * (primary vs per-workspace), so parallel writers do not clobber each other.
 *
 * 日本語
 * ある所有者（プライマリ側かワークスペース単位か）が管理する折りたたみ id の部分集合だけを置き換え、
 * 他の所有者の分は保持する。これにより、並行して書き込む複数の UI が互いの状態を消さない。
 *
 * 【補足】手順: 1) 保存済み集合を読む 2) isOwned に該当する id を取り除く 3) ownedIds を足して書き戻す。
 */
export function replaceOwnedCollapsedSessionSectionIds(
  ownedIds: ReadonlySet<string>,
  isOwned: (id: string) => boolean,
): void {
  const stored = readCollapsedSessionSectionIds();
  const next = new Set(Array.from(stored).filter((id) => !isOwned(id)));
  for (const id of ownedIds) next.add(id);
  writeCollapsedSessionSectionIds(next);
}

// 【補足】指定ワークスペースの id だけを抜き出し、接頭辞を外したローカル id（グループ id または
// 'ungrouped'）の集合に変換する。WorkspaceSection.tsx が初期状態の復元に使う。
export function readWorkspaceCollapsedGroupIds(
  workspaceId: string,
): Set<string> {
  const stored = readCollapsedSessionSectionIds();
  const local = new Set<string>();
  const groupPrefix = `${WORKSPACE_SECTION_PREFIX}${workspaceId}|group:`;
  const ungroupedId = workspaceUngroupedSectionId(workspaceId);
  for (const id of stored) {
    if (id === ungroupedId) {
      local.add('ungrouped');
    } else if (id.startsWith(groupPrefix)) {
      local.add(id.slice(groupPrefix.length));
    }
  }
  return local;
}

// 【補足】readWorkspaceCollapsedGroupIds の逆変換。ローカル id に `ws:<id>|...` 接頭辞を付け直し、
// そのワークスペース所有分だけを置き換えて保存する。
export function writeWorkspaceCollapsedGroupIds(
  workspaceId: string,
  localIds: ReadonlySet<string>,
): void {
  const owned = new Set<string>();
  for (const id of localIds) {
    owned.add(
      id === 'ungrouped'
        ? workspaceUngroupedSectionId(workspaceId)
        : workspaceGroupSectionId(workspaceId, id),
    );
  }
  replaceOwnedCollapsedSessionSectionIds(owned, (id) =>
    isWorkspaceCollapsedSectionId(workspaceId, id),
  );
}
