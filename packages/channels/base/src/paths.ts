// 【補足】このファイルの役割: チャネル系パッケージ共通のパス解決ユーティリティ。
//   - resolvePath(): `~` 展開と絶対パス化
//   - getGlobalQwenDir(): グローバル設定ディレクトリ（QWEN_HOME または ~/.qwen）
//   - canonicalizeWorkspacePath(): ワークスペースパスの正規化（同一ディレクトリの別表記を 1 つにまとめる）
//   - getWorkspaceScopeDirName(): ワークスペースごとの状態保存ディレクトリ名
// packages/core に依存しないよう、core の Storage などの処理をここに複製している（コメント参照）。
// 主な呼び出し元: named-session-manager.ts / SessionRouter.ts（ワークスペース同一性の判定）、
// packages/channels/{dingtalk,wecom,email}/src/*state.ts（ワークスペース単位の状態保存先）、
// packages/channels/{qqbot,weixin,msteams} の認証情報・状態ファイルの保存先。
// `node:` 接頭辞付きの import は Node.js 組み込みモジュールであることを明示する ESM の書き方。
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

/**
 * Expands tilde and resolves relative paths to absolute.
 * Mirrors Storage.resolvePath() in packages/core.
 *
 * 日本語
 * チルダ（~）を展開し、相対パスを絶対パスに解決する。
 * packages/core の Storage.resolvePath() と同じ処理。
 * 【補足】`~/` と Windows 形式の `~\` の両方を扱い、残りのパス要素を区切り文字で分割して
 * ホームディレクトリに連結する。`~user` 形式（他ユーザーのホーム）は対象外。
 */
export function resolvePath(dir: string): string {
  let resolved = dir;
  if (
    resolved === '~' ||
    resolved.startsWith('~/') ||
    resolved.startsWith('~\\')
  ) {
    const relativeSegments =
      resolved === '~'
        ? []
        : resolved
            .slice(2)
            .split(/[/\\]+/)
            .filter(Boolean);
    resolved = path.join(os.homedir(), ...relativeSegments);
  }
  // Always run through path.resolve: it is a no-op for an already-normal
  // absolute path but strips trailing separators and collapses `..`/`.`
  // segments, so equivalent spellings of a path that does not exist on disk
  // (where the realpath step cannot help) still canonicalize identically.
  //
  // 日本語
  // 常に path.resolve を通す。正規化済みの絶対パスなら何も変わらないが、末尾の区切り文字を除去し
  // `..` / `.` を畳み込むため、ディスク上に存在しないパス（realpath による正規化が効かない場合）でも、
  // 同じパスの異なる表記が同一の結果になる。
  return path.resolve(resolved);
}

/**
 * Returns the global Qwen home directory (config, credentials, etc.).
 *
 * Priority: QWEN_HOME env var > ~/.qwen
 *
 * This mirrors packages/core Storage.getGlobalQwenDir() without importing
 * from core to avoid cross-package dependencies.
 *
 * 日本語
 * グローバルな Qwen ホームディレクトリ（設定、認証情報など）を返す。
 *
 * 優先順位: 環境変数 QWEN_HOME > ~/.qwen
 *
 * packages/core の Storage.getGlobalQwenDir() と同じ処理だが、パッケージ間の依存を避けるため
 * core から import せずに実装している。
 * 【補足】ホームディレクトリが取得できない環境（空文字）では OS の一時ディレクトリ配下にフォールバックする。
 */
export function getGlobalQwenDir(): string {
  const envDir = process.env['QWEN_HOME'];
  if (envDir) {
    return resolvePath(envDir);
  }
  const homeDir = os.homedir();
  return homeDir
    ? path.join(homeDir, '.qwen')
    : path.join(os.tmpdir(), '.qwen');
}

/**
 * Canonicalizes a workspace path for identity purposes: tilde-expand and
 * resolve, then realpath so symlinked and platform-case-variant spellings of
 * the same directory collapse to one identity (e.g. macOS `/tmp/ws` vs
 * `/private/tmp/ws`). This locally mirrors the repo's cross-module workspace
 * identity contract, `canonicalizeWorkspace` in
 * `packages/acp-bridge/src/workspacePaths.ts` — channel-base intentionally
 * avoids cross-package imports, the same way this file mirrors core's
 * `Storage`. A path that does not exist keeps its resolved spelling, matching
 * the acp-bridge ENOENT fallback.
 *
 * Deliberately broader than acp-bridge on OTHER realpath errors
 * (EACCES/EIO/ELOOP): acp-bridge propagates those because workspace
 * registration must fail loudly, but pairing storage is a best-effort
 * subsystem — a transient FS error must not prevent the channel from
 * starting, so every failure falls back to the resolved spelling.
 *
 * 日本語
 * ワークスペースパスを同一性判定のために正規化する: チルダ展開と絶対パス化を行い、さらに realpath を
 * 取ることで、シンボリックリンク経由の表記や、プラットフォームによる大文字小文字違いの表記を
 * 同じディレクトリとして 1 つにまとめる（例: macOS の `/tmp/ws` と `/private/tmp/ws`）。
 * これはリポジトリ内のモジュール横断的なワークスペース同一性の取り決め
 * （`packages/acp-bridge/src/workspacePaths.ts` の `canonicalizeWorkspace`）をローカルに複製したもの。
 * channel-base は、このファイルが core の `Storage` を複製しているのと同様に、意図的にパッケージ間の
 * import を避けている。存在しないパスは解決済みの表記のまま保持し、acp-bridge の ENOENT 時の
 * フォールバックと一致させる。
 *
 * それ以外の realpath エラー（EACCES/EIO/ELOOP）については、意図的に acp-bridge より寛容にしている:
 * acp-bridge ではワークスペース登録が明確に失敗すべきなのでこれらのエラーを伝播させるが、
 * ペアリング情報の保存はベストエフォートのサブシステムであり、一時的なファイルシステムエラーで
 * チャネルの起動を妨げてはならないため、どの失敗でも解決済みの表記にフォールバックする。
 * 【補足】realpathSync.native は OS ネイティブの realpath を使う同期版で、JS 実装版より高速。
 */
export function canonicalizeWorkspacePath(workspaceCwd: string): string {
  const resolved = resolvePath(workspaceCwd);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Directory name for a workspace-scoped slice of channel state, derived from
 * the workspace's working directory.
 *
 * `<sanitized-basename>-<sha256[:12]>`: the basename keeps the directory
 * human-recognizable; the hash of the FULL canonicalized path makes it
 * unique, so two workspaces named `app` in different parents never collide.
 * The input is canonicalized (resolve + realpath) so `/a/b`, `/a/b/`, `~/…`,
 * and symlinked spellings of the same directory all map to the same scope —
 * keeping the CLI's `--cwd .` and a daemon worker's settings-provided cwd in
 * agreement about which store they address.
 *
 * 日本語
 * ワークスペースの作業ディレクトリから導出する、ワークスペース単位のチャネル状態を置くディレクトリ名。
 *
 * 形式は `<サニタイズ済みのベース名>-<sha256 の先頭 12 桁>`: ベース名で人間が見て分かるようにし、
 * 正規化済みのフルパスのハッシュで一意性を保つため、親ディレクトリが異なる 2 つの `app` ワークスペースが
 * 衝突することはない。入力は正規化（resolve + realpath）されるので、`/a/b`、`/a/b/`、`~/…`、
 * シンボリックリンク経由の表記はすべて同じスコープに対応する。これにより CLI の `--cwd .` と
 * デーモンのワーカーが設定から受け取った cwd とで、参照するストアが一致する。
 * 【補足】ベース名は英数字と `._-` 以外を `_` に置換し 32 文字に切り詰める。ルート `/` のように
 * ベース名が空ならハッシュのみを使う。
 */
export function getWorkspaceScopeDirName(workspaceCwd: string): string {
  const resolved = canonicalizeWorkspacePath(workspaceCwd);
  const hash = crypto
    .createHash('sha256')
    .update(resolved)
    .digest('hex')
    .slice(0, 12);
  const base = path
    .basename(resolved)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 32);
  return base ? `${base}-${hash}` : hash;
}
