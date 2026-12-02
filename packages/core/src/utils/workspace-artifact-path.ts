/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
  parseWorktreeRoot,
} from './worktree-root.js';

// 【補足】このファイルの役割: セッションの作業ディレクトリ（cwd）が git worktree
// （既定 `<repo>/.qwen/worktrees/<slug>`）の場合でも、成果物（artifact）のパスを
// 「バインドされたワークスペースルート（元リポジトリ）」基準の相対 POSIX パスへ正規化する。
// 主な呼び出し元:
//   - packages/core/src/tools/record-artifact.ts（record_artifact ツール）
//   - packages/core/src/tools/artifact/workspace-auto-record.ts（write_file 等の自動記録）
//   - packages/cli/src/ui/commands/exportCommand.ts（/export コマンド）
// worktree ルートの解釈は ./worktree-root.ts の parseWorktreeRoot() に依存する。
// 正規化結果はデーモンの SessionArtifactStore や `GET /file` ルートが解決する前提と一致させる必要がある。

// 【補足】正規表現のメタ文字をエスケープし、パスセグメントを文字列リテラルとして照合できるようにする。
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】worktree ルートのセグメント列（例: ['.qwen', 'worktrees']）から
// `^(<base>)[/\\].qwen[/\\]worktrees[/\\]<slug>$` 形式の正規表現を作る。
// 区切り文字は Windows の `\\` と POSIX の `/` の両方を許容する。
// キャプチャグループ 1 が worktree を取り除いたベースディレクトリ（＝リポジトリルート候補）になる。
// <slug> 部分は区切り文字を含まない 1 セグメントのみ（ネストしたサブディレクトリは対象外）。
function buildWorktreeDirRegex(segments: readonly string[]): RegExp {
  const joined = segments.map(escapeRegex).join('[\\\\/]');
  return new RegExp(`^(.*)[\\\\/]${joined}[\\\\/][^\\\\/]+$`);
}

// 【補足】既定の worktree ルート（.qwen/worktrees）用の正規表現はモジュール読み込み時に一度だけ生成してキャッシュする。
const WORKTREE_DIR_RE = buildWorktreeDirRegex(DEFAULT_WORKTREE_ROOT_SEGMENTS);

// 【補足】Windows / macOS は既定でファイルシステムが大文字小文字を区別しないため、
// パス比較前に小文字化して誤判定（同じディレクトリなのに不一致）を防ぐ。
function normalizeForComparison(value: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? value.toLowerCase()
    : value;
}

// 【補足】candidateWorktreeDir が candidateBaseDir の「リンクされた git worktree」で
// あることをディスク上の `.git` ファイル内容から検証する。カスタム worktree.root で
// repoRoot が与えられない場合の安全確認に使う。I/O エラー時はすべて false（保守的に「検証できない」扱い）。
function isLinkedWorktreeOfBase(
  candidateWorktreeDir: string,
  candidateBaseDir: string,
): boolean {
  try {
    // A linked git worktree stores a `.git` file whose gitdir points at
    // `<base>/.git/worktrees/<name>`. Submodules also have `.git` files but
    // their gitdir points at `.git/modules/…`, so verify the target actually
    // lives under the base's worktrees/ layout to avoid widening the bound
    // root for submodules or unrelated repositories.
    //
    // 日本語
    // リンクされた git worktree は `.git` ファイル（ディレクトリではない）を持ち、その gitdir は
    // `<base>/.git/worktrees/<name>` を指す。サブモジュールも `.git` ファイルを持つが、その gitdir は
    // `.git/modules/…` を指す。そこで参照先が実際にベースの worktrees/ 配下にあるかを確認し、
    // サブモジュールや無関係なリポジトリのためにバインドされたルートが広がってしまうのを防ぐ。
    const gitFileStat = fs.lstatSync(path.join(candidateWorktreeDir, '.git'));
    if (!gitFileStat.isFile()) {
      return false;
    }
    if (!fs.existsSync(path.join(candidateBaseDir, '.git'))) {
      return false;
    }
    const gitFileContent = fs
      .readFileSync(path.join(candidateWorktreeDir, '.git'), 'utf8')
      .trim();
    // 【補足】`.git` ファイルの中身は `gitdir: <path>` 形式。相対パスの場合もあるので worktree 基準で resolve する。
    const gitdirMatch = gitFileContent.match(/^gitdir:\s*(.+)$/);
    if (!gitdirMatch?.[1]) return false;
    const resolvedGitdir = path.resolve(candidateWorktreeDir, gitdirMatch[1]);
    const baseGitDir = path.join(candidateBaseDir, '.git');
    const worktreesDir = path.join(baseGitDir, 'worktrees');
    // 【補足】`worktreesDir + 区切り文字` で前方一致させ、`worktrees-foo` のような兄弟ディレクトリを誤検出しない。
    // Windows では gitdir に `/` 区切りが書かれることもあるため両方の区切りを試す。
    return (
      resolvedGitdir.startsWith(worktreesDir + path.sep) ||
      resolvedGitdir.startsWith(worktreesDir + '/')
    );
  } catch {
    return false;
  }
}

// 【補足】正規表現でキャプチャしたベース文字列を、使えるディレクトリパスに整える。
// 空文字（例: `/.qwen/worktrees/x` でルート直下）の場合はファイルシステムのルートを返す。
function finalizeBaseMatch(resolved: string, base: string): string {
  if (!base) {
    return path.parse(resolved).root;
  }
  // `C:\.qwen\worktrees\x` captures `C:`, which is drive-relative, not `C:\`.
  // `C:\.qwen\worktrees\x` からは `C:` がキャプチャされるが、これはドライブ相対パスであって `C:\` ではない（なので区切りを補う）。
  if (/^[A-Za-z]:$/.test(base)) {
    return `${base}${path.sep}`;
  }
  return base;
}

/**
 * Session cwd may be a worktree (`<root>/<worktree.root>/<slug>`, default
 * `<root>/.qwen/worktrees/<slug>`). Artifact consumers (`GET /file`,
 * SessionArtifactStore) always resolve workspacePath against the bound
 * workspace root, so producers must strip that suffix.
 *
 * Custom worktree roots are only stripped when the matched base is proved to be
 * the session's repository root (either matching explicit `repoRoot`, or
 * verified on disk as a linked worktree `.git` file under a parent repository),
 * so a normal repository living under `<parent>/<worktree.root>/<repo>` never
 * widens its workspace root to `<parent>`.
 *
 * Both sides of a comparison should use the same path namespace: either both
 * realpath'd or both unresolved. Mixing them on macOS (`/var` vs `/private/var`)
 * makes a valid file look like it escaped the workspace.
 *
 * 日本語
 * セッションの cwd は worktree（`<root>/<worktree.root>/<slug>`、既定では
 * `<root>/.qwen/worktrees/<slug>`）である可能性がある。成果物の利用側（`GET /file`、
 * SessionArtifactStore）は常に workspacePath をバインドされたワークスペースルート基準で解決するため、
 * 生成側はこの末尾部分を取り除かなければならない。
 *
 * カスタム worktree ルートを取り除くのは、一致したベースがセッションのリポジトリルートであると
 * 証明できた場合（明示的な `repoRoot` と一致する、またはディスク上で親リポジトリ配下のリンク worktree の
 * `.git` ファイルとして検証できる）に限る。これにより `<parent>/<worktree.root>/<repo>` に置かれた
 * 通常のリポジトリが、ワークスペースルートを `<parent>` まで広げてしまうことはない。
 *
 * 比較の両辺は同じパス名前空間を使うこと（両方 realpath 済み、または両方未解決）。
 * macOS で混在させると（`/var` と `/private/var`）、正当なファイルがワークスペース外に
 * 逃げたように見えてしまう。
 *
 * 【補足】引数: targetDir=セッションの cwd、worktreeRoot=設定 `worktree.root` の生値（任意）、
 * repoRoot=既知のリポジトリルート（任意。与えられればディスク検証より優先）。
 * 戻り値: worktree 接尾辞を取り除いたルート。該当しなければ path.resolve(targetDir) そのもの。
 * 【補足】セキュリティ上の意図: ルートを誤って広げると、ワークスペース外のファイルが成果物として
 * 参照可能になってしまうため、「証明できたときだけ広げる」保守的な設計になっている。
 */
export function resolveBoundWorkspaceRoot(
  targetDir: string,
  worktreeRoot?: string,
  repoRoot?: string,
): string {
  const resolved = path.resolve(targetDir);
  // Rank both the dedicated default `.qwen/worktrees/<slug>` suffix and any
  // verified custom `worktree.root/<slug>` suffix by longest stripped root
  // (most segments). This preserves legacy `.qwen/worktrees/<slug>` under
  // `worktree.root: "worktrees"` (2 > 1 -> `<repo>`) while also stripping
  // nested custom `sub/.qwen/worktrees/<slug>` to `<repo>` (3 > 2).
  //
  // 日本語
  // 専用の既定接尾辞 `.qwen/worktrees/<slug>` と、検証済みのカスタム `worktree.root/<slug>` 接尾辞の
  // 両方を、取り除くルートの長さ（セグメント数）が最も長いもので優先順位付けする。これにより
  // `worktree.root: "worktrees"` の下でも従来の `.qwen/worktrees/<slug>` を `<repo>` に戻せ（2 > 1）、
  // 同時にネストしたカスタム `sub/.qwen/worktrees/<slug>` も `<repo>` に戻せる（3 > 2）。
  // 【補足】`best` は「候補なし」を null で表すユニオン型（Java の Optional 相当を null で表現）。
  let best: { base: string; segmentCount: number } | null = null;
  const defaultMatch = resolved.match(WORKTREE_DIR_RE);
  if (defaultMatch) {
    best = {
      base: finalizeBaseMatch(resolved, defaultMatch[1] ?? ''),
      segmentCount: DEFAULT_WORKTREE_ROOT_SEGMENTS.length,
    };
  }
  // 【補足】カスタム worktree.root が指定され、かつ既定値でない場合のみ追加の照合を行う。
  // parseWorktreeRoot() は不正な値（絶対パス、`..` を含む等）で例外を投げるため try で囲む。
  if (worktreeRoot !== undefined) {
    try {
      const parsed = parseWorktreeRoot(worktreeRoot);
      if (!parsed.isDefault) {
        const customMatch = resolved.match(
          buildWorktreeDirRegex(parsed.segments),
        );
        if (customMatch) {
          const base = finalizeBaseMatch(resolved, customMatch[1] ?? '');
          // 【補足】repoRoot が分かっていれば文字列比較で検証、無ければ `.git` ファイルをディスク上で確認する。
          const verified =
            repoRoot !== undefined
              ? normalizeForComparison(path.resolve(base)) ===
                normalizeForComparison(path.resolve(repoRoot))
              : isLinkedWorktreeOfBase(resolved, base);
          if (
            verified &&
            (!best || parsed.segments.length > best.segmentCount)
          ) {
            best = { base, segmentCount: parsed.segments.length };
          }
        }
      }
    } catch {
      // Invalid worktree.root — do not strip a custom prefix.
      // 不正な worktree.root の場合はカスタム接頭辞を取り除かない（既定の照合結果のみ使う）。
    }
  }
  return best ? best.base : resolved;
}

/**
 * Convert an absolute file path into the root-relative posix workspacePath
 * that the daemon store and `GET /file` understand. Returns null when the
 * file is outside the bound workspace root (including the root itself).
 *
 * This helper does not apply write_file's extension whitelist. Callers that
 * only auto-record selected kinds must filter first.
 *
 * 日本語
 * 絶対ファイルパスを、デーモンのストアと `GET /file` が理解できる「ルート相対の POSIX 形式
 * workspacePath」に変換する。ファイルがバインドされたワークスペースルートの外にある場合
 * （ルート自体を含む）は null を返す。
 *
 * このヘルパーは write_file の拡張子ホワイトリストを適用しない。特定の種類だけを自動記録する
 * 呼び出し元は、先にフィルタリングしておく必要がある。
 *
 * 【補足】例: targetDir=`/repo/.qwen/worktrees/feat`、absoluteFilePath=`/repo/.qwen/worktrees/feat/out/a.html`
 * → ルートは `/repo` となり、戻り値は `.qwen/worktrees/feat/out/a.html`（区切りは常に `/`）。
 */
export function toCanonicalWorkspaceArtifactPath(
  absoluteFilePath: string,
  targetDir: string,
  worktreeRoot?: string,
  repoRoot?: string,
): string | null {
  const baseDir = resolveBoundWorkspaceRoot(targetDir, worktreeRoot, repoRoot);
  const relativePath = path.relative(baseDir, path.resolve(absoluteFilePath));
  // 【補足】空文字（＝ルート自身）、`..` で始まる（＝ルート外）、絶対パス（＝Windows で別ドライブ）は
  // すべてワークスペース外として扱い null を返す。パストラバーサル対策でもある。
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    return null;
  }
  // 【補足】Windows の `\\` 区切りを `/` に揃え、OS に依存しない識別子にする。
  return relativePath.split(path.sep).join('/');
}
