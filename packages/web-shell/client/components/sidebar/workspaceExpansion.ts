// 【補足】このファイルの役割: サイドバーの各セクション（ワークスペース、最近のセッション等）の
// 展開/折りたたみ状態をブラウザの localStorage に永続化するユーティリティ。
// キーは `qwen.web-shell.sidebar.workspace-expanded:<id>`。値は文字列 'true' / 'false'。
// 主な呼び出し元: sidebar/WebShellSidebar.tsx、sidebar/WorkspaceSection.tsx、
// sidebar/RecentSessions.tsx、sidebar/StandaloneRecents.tsx、managed/ManagedWorkspaceNavigation.tsx。
// 各関数の `typeof window === 'undefined'` チェックは、SSR やテストなど window が無い環境への備え。
const STORAGE_PREFIX = 'qwen.web-shell.sidebar.workspace-expanded:';

// 【補足】ユーザーが一度でも展開状態を明示的に保存したかどうかを返す（既定値と区別するため）。
export function hasWorkspaceExpansionPreference(id: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${id}`) !== null;
  } catch {
    return false;
  }
}

// 【補足】保存値が 'false' のときだけ折りたたみ。未保存・読み取り失敗時は既定で展開（true）。
export function readWorkspaceExpanded(id: string): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${id}`) !== 'false';
  } catch {
    return true;
  }
}

export function writeWorkspaceExpanded(id: string, expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${id}`, String(expanded));
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // プライベートブラウズや埋め込み（iframe 等）の環境では localStorage が使えないことがある。
  }
}

// The primary expansion id is keyed by the primary workspace cwd, which is
// only provisional until the registered workspace list lands. Move a
// preference written under the provisional id so the choice survives.
//
// 日本語
// プライマリワークスペースの展開状態 ID はプライマリワークスペースの cwd をキーにしているが、
// 登録済みワークスペース一覧が届くまでは暫定的な値にすぎない。暫定 ID で書かれた設定を
// 正式な ID へ移し、ユーザーの選択が失われないようにする。
// 【補足】呼び出し元: sidebar/WebShellSidebar.tsx（暫定 ID と確定 ID が異なると分かった時点）。
export function migrateWorkspaceExpansionPreference(
  previousId: string,
  nextId: string,
): void {
  if (typeof window === 'undefined' || previousId === nextId) return;
  try {
    const previousKey = `${STORAGE_PREFIX}${previousId}`;
    const nextKey = `${STORAGE_PREFIX}${nextId}`;
    const stored = window.localStorage.getItem(previousKey);
    if (stored === null) return;
    if (window.localStorage.getItem(nextKey) !== null) {
      // The registered preference already won; drop the superseded
      // provisional entry so it stops reading as a live preference.
      // 正式 ID 側の設定がすでに優先されているので、不要になった暫定エントリを削除し、
      // 有効な設定として読まれ続けないようにする。
      window.localStorage.removeItem(previousKey);
      return;
    }
    window.localStorage.setItem(nextKey, stored);
    window.localStorage.removeItem(previousKey);
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
    // プライベートブラウズや埋め込み（iframe 等）の環境では localStorage が使えないことがある。
  }
}
