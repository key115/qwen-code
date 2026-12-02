// 【補足】このファイルの役割: 会話の各ターンで「変更されたファイル」一覧を、ワークスペース内の正当な
// ファイルだけに絞り込むための純粋関数群。useWorkspaceFileChanges.ts（React フック）と App.tsx から使われる。
// - fileChangeOwnerSessionId: サブエージェントの仮想セッション ID から親セッション ID を取り出す
// - workspaceRelativeChangePath: 変更パスをワークスペース相対パスに正規化（外側なら undefined）
// - loadGitIgnoredChangePaths: .gitignore で無視されるパスを daemon にバッチ問い合わせ
// - filterWorkspaceFileChanges: 上記の結果でターンごとの変更一覧をフィルタリング
import type { TurnOutputFileChange } from './TurnOutputs';
import { normalizePath } from './artifactUtils';

// 【補足】ファイル変更の「所有」セッション ID を返す。通常のセッション ID はそのまま返す。
// サブエージェントの仮想セッション ID は `subagent.<base64url(親ID)>.<base64url(agentId)>` 形式
// （packages/cli/src/serve/virtual-subagent-sessions.ts で生成）なので、親 ID 部分をデコードして返す。
// 安全のための検証: 長さ上限 2,000、base64url の文字種、デコード結果が [A-Za-z0-9_-]{1,500} であること、
// 再エンコードして元の文字列と一致すること（パディング付き等の非正規な表現を拒否）。失敗時は undefined。
// atob/btoa はブラウザー標準の base64 デコード/エンコード関数。base64url は '+'→'-'、'/'→'_' に置換し '=' を省いた形式。
export function fileChangeOwnerSessionId(
  sessionId: string,
): string | undefined {
  if (!sessionId.startsWith('subagent.')) return sessionId;
  if (sessionId.length > 2_000) return undefined;
  const parts = /^subagent\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(sessionId);
  if (!parts) return undefined;
  try {
    const parent = atob(parts[1].replaceAll('-', '+').replaceAll('_', '/'));
    return /^[A-Za-z0-9_-]{1,500}$/.test(parent) &&
      btoa(parent)
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '') === parts[1]
      ? parent
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】ツールが報告したファイルパスを、ワークスペースルートからの相対パスに変換する。
// Windows のドライブレター（'C:\' 等）を保ったまま区切り文字を正規化してから判定する:
// - 空、'~'（ホーム）始まり、NUL 文字を含むパスは拒否（undefined）
// - 絶対パスはルート配下（ルートそのものは除く）なら相対部分を返す
// - 相対パスは '..' で外に出るものやドライブ相対（'C:foo'）を拒否し、それ以外はそのまま返す
// ワークスペース外のファイルを変更一覧に出さない・誤って開かせないための境界チェック。
export function workspaceRelativeChangePath(
  filePath: string,
  workspaceCwd: string,
): string | undefined {
  const normalize = (value: string) => {
    const drive = /^[a-zA-Z]:[\\/]/.test(value) ? value.slice(0, 2) : '';
    const rest = drive ? value.slice(2) : value;
    return drive + (normalizePath(rest) || (drive || rest === '/' ? '/' : ''));
  };
  const root = normalize(workspaceCwd);
  const file = normalize(filePath);
  if (
    !root ||
    !file ||
    file === '~' ||
    file.startsWith('~/') ||
    file.includes('\0')
  )
    return undefined;
  if (file.startsWith('/') || /^[a-zA-Z]:\//.test(file)) {
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return file.startsWith(prefix) && file.length > prefix.length
      ? file.slice(prefix.length)
      : undefined;
  }
  return file === '..' || file.startsWith('../') || /^[a-zA-Z]:/.test(file)
    ? undefined
    : file;
}

// 【補足】パス一覧を 256 件ずつのバッチに分けて load（daemon の workspaceGitIgnoredPaths 呼び出し）に渡し、
// git に無視される（.gitignore 対象の）パスの集合を返す。リクエストサイズを抑えるためのバッチ化。
// 途中のバッチが失敗したらそこで打ち切り、それまでに分かった分だけを返す（残りは「無視されない」扱い）。
// 逐次 await しているので、バッチは並列ではなく 1 つずつ順番に送られる。
export async function loadGitIgnoredChangePaths(
  paths: readonly string[],
  load: (batch: string[]) => Promise<{ ignoredPaths: string[] }>,
): Promise<ReadonlySet<string>> {
  const ignored = new Set<string>();
  for (let index = 0; index < paths.length; index += 256) {
    try {
      const result = await load(paths.slice(index, index + 256));
      for (const file of result.ignoredPaths) ignored.add(file);
    } catch {
      break;
    }
  }
  return ignored;
}

// 【補足】ターン ID → 変更一覧 の Map を、次の条件を満たす変更だけに絞り込んだ新しい Map を返す:
// (1) ワークスペース相対パスに変換できる、(2) git に無視されていない、
// (3) knownPaths が与えられた場合はそこに含まれる（ignore 判定済みのパスだけを表示するため）。
// 変更が 1 つも残らないターンは結果から除く。ignoredPaths の既定値 `= new Set()` は引数省略時に使われる。
export function filterWorkspaceFileChanges(
  byTurn: ReadonlyMap<string, readonly TurnOutputFileChange[]>,
  workspaceCwd: string,
  ignoredPaths: ReadonlySet<string> = new Set(),
  knownPaths?: ReadonlySet<string>,
): ReadonlyMap<string, readonly TurnOutputFileChange[]> {
  const result = new Map<string, readonly TurnOutputFileChange[]>();
  for (const [turnId, changes] of byTurn) {
    const visible = changes.filter((change) => {
      const relative = workspaceRelativeChangePath(change.path, workspaceCwd);
      return (
        relative !== undefined &&
        !ignoredPaths.has(relative) &&
        (!knownPaths || knownPaths.has(relative))
      );
    });
    if (visible.length) result.set(turnId, visible);
  }
  return result;
}
