/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `git` コマンドを起動せず `.git/HEAD` などのメタデータファイルを
// 直接読んで、現在のブランチ名／HEAD を高速に解決するユーティリティ。
// - 主な呼び出し元: packages/cli/src/ui/hooks/useGitBranchName.ts（ステータスラインのブランチ表示）、
//   packages/cli/src/serve/workspace-git-state.ts（daemon のワークスペース Git 状態）。
// - `.git` ディレクトリの解決自体は ./gitDiff.ts の resolveGitDir() に委譲し、
//   ここでは「本物の gitdir か」の検証・キャッシュ・HEAD 解析・reflog の監視（fs.watch）を担う。
// - HEAD ファイルの安全な読み取りは ./gitUtils.ts の readFirstLineNoFollow() を使う。
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { resolveGitDir } from './gitDiff.js';
import { readFirstLineNoFollow } from './gitUtils.js';
import { createDebugLogger } from './debugLogger.js';

/**
 * Direct-read git helpers: resolve the current branch / HEAD by reading the
 * `.git` metadata files instead of spawning `git`. A plain file read is
 * microseconds versus milliseconds for a `git` subprocess on a hot path (the
 * status line re-reads the branch on render), and it cannot hang on a large
 * repository.
 *
 * Scope: this only covers reading the current branch / HEAD. Heavier git
 * operations (diff, log, merge-base, remotes) still belong on the `git` binary.
 *
 * The `.git` directory itself is resolved by {@link resolveGitDir} (shared with
 * gitDiff — it walks up to the repo root and follows a worktree `gitdir:`
 * pointer); here we add a small cache plus HEAD parsing and a reflog watcher.
 *
 * 日本語
 * Git 直接読み取りヘルパー: `git` を起動する代わりに `.git` のメタデータファイルを読んで
 * 現在のブランチ／HEAD を解決する。ホットパス（ステータスラインは描画のたびにブランチを
 * 読み直す）では、単純なファイル読み取りはマイクロ秒、`git` サブプロセスはミリ秒かかり、
 * しかもファイル読み取りなら巨大リポジトリでハングすることもない。
 *
 * 対象範囲: 現在のブランチ／HEAD の読み取りのみ。より重い Git 操作（diff、log、
 * merge-base、リモート）は引き続き `git` バイナリで行う。
 *
 * `.git` ディレクトリ自体は {@link resolveGitDir}（gitDiff と共用。リポジトリルートまで
 * 遡り、worktree の `gitdir:` ポインタをたどる）で解決する。ここではそれに小さなキャッシュ、
 * HEAD の解析、reflog の監視（watcher）を加える。
 */

const SHORT_SHA_LENGTH = 7;
// 【補足】detached HEAD のときに表示する短縮 SHA の桁数（git の短縮 SHA の既定の最小桁数と同じ 7 桁）。

// Failure returns are intentionally silent for the common cases (not a repo, no
// HEAD): a status-line display must not log-spam. Only the unexpected paths
// (watcher errors) emit a debug line, consistent with the other utils here.
//
// 日本語
// よくある失敗（リポジトリでない、HEAD がない）は意図的に何も出力せずに返す。
// ステータスライン表示がログを大量に出してはいけないため。想定外の経路
// （watcher のエラー）だけがデバッグログを出す。これはこのディレクトリの他の utils と同じ方針。
const debug = createDebugLogger('gitDirect');

// git's per-component length cap (a filesystem limit). Applied per
// slash-separated component, NOT to the whole ref — a valid ref can be longer
// than one component's limit.
//
// 日本語
// git の「コンポーネント（パス要素）ごと」の長さ上限（ファイルシステムの制限）。
// スラッシュ区切りの各要素に適用し、ref 全体には適用しない。正当な ref は
// 1 要素の上限より長くなり得る。
const MAX_REF_COMPONENT_LENGTH = 255;

// Control chars (C0 0x00-0x1f, space 0x20, DEL 0x7f, C1 0x80-0x9f), zero-width
// (U+200B-U+200D, U+FEFF) and bidi-override (U+202A-U+202E, U+2066-U+2069)
// characters, the Unicode line separators, and the characters git disallows in a
// ref name: ~ ^ : ? * [ and backslash. With `git` no longer vetting the value, a
// hand-written HEAD could otherwise smuggle terminal escapes (CSI/OSC), bidi or
// zero-width spoofing, or line separators into the status-line branch name.
// The class is long but must stay on one line so the eslint-disable applies.
//
// 日本語
// 制御文字（C0 0x00-0x1f、空白 0x20、DEL 0x7f、C1 0x80-0x9f）、ゼロ幅文字
// （U+200B-U+200D、U+FEFF）、双方向テキスト上書き（bidi-override: U+202A-U+202E、
// U+2066-U+2069）、Unicode の行区切り文字、そして git が ref 名で禁止する文字
// ~ ^ : ? * [ とバックスラッシュ。もう `git` が値を検査しないので、これがないと
// 手書きの HEAD 経由でターミナルのエスケープシーケンス（CSI/OSC）、bidi やゼロ幅文字による
// 偽装、行区切り文字をステータスラインのブランチ名に紛れ込ませられてしまう。
// 文字クラスは長いが、eslint-disable が効くよう 1 行に収める必要がある。
// 【補足】下の prettier-ignore / eslint-disable-next-line と正規表現の行の間には何も挿入しないこと。
// prettier-ignore
// eslint-disable-next-line no-control-regex
const INVALID_REF_CHARS = /[\x00-\x20\x7f-\x9f\u200b-\u200d\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff~^:?*[\\]/;

/**
 * Validate a branch/ref name well enough to trust it as a display value — and,
 * defensively, before anything downstream might use it as a path segment. This
 * is a sufficient subset of git's `check-ref-format` rules: it rejects empty
 * names, leading/trailing slashes, leading/trailing dots, `..` (path
 * traversal), `@{`, `.lock` suffixes, and the control/space/special characters
 * git itself forbids.
 *
 * 日本語
 * ブランチ名／ref 名を、表示用の値として信用できる程度に検証する。また念のため、
 * 後段でパス要素として使われる可能性に備えて検査する。これは git の `check-ref-format`
 * ルールの十分なサブセットで、空文字、先頭・末尾のスラッシュ、先頭・末尾のドット、
 * `..`（パストラバーサル）、`@{`、`.lock` 接尾辞、そして git 自身が禁止する
 * 制御文字・空白・特殊文字を拒否する。
 * 【補足】readGitHead() から呼ばれ、HEAD 内の `ref: refs/heads/<branch>` の <branch> 部分を検証する。
 * ほかに ./git-branches.ts、./git-remotes.ts、packages/cli/src/serve/routes/workspace-git-branches.ts でも使われる。
 */
export function isValidRefName(name: string): boolean {
  // 'HEAD' is ambiguous with a detached HEAD and git rejects it as a branch name.
  // 'HEAD' は detached HEAD と紛らわしく、git もブランチ名として拒否する。
  if (!name || name === 'HEAD') return false;
  if (name.startsWith('/') || name.endsWith('/')) return false;
  if (name.startsWith('.') || name.endsWith('.')) return false;
  if (name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//')) return false;
  // git applies the dot/.lock rules per slash-separated component, not just to
  // the whole name: no component may start or end with a dot, or end with `.lock`.
  //
  // 日本語
  // git はドット／.lock のルールを名前全体だけでなくスラッシュ区切りの各要素に適用する。
  // どの要素もドットで始まったり終わったり、`.lock` で終わったりしてはならない。
  if (name.includes('/.') || name.includes('./') || name.includes('.lock/')) {
    return false;
  }
  if (name.includes('@{')) return false;
  if (INVALID_REF_CHARS.test(name)) return false;
  // Length limit is per slash-separated component (a filesystem cap), not the
  // whole ref — a deeply nested but valid ref can exceed any single component.
  //
  // 日本語
  // 長さ制限はスラッシュ区切りの要素ごと（ファイルシステムの上限）で、ref 全体ではない。
  // 深くネストした正当な ref は、単一要素の上限を超える長さになり得る。
  if (name.split('/').some((c) => c.length > MAX_REF_COMPONENT_LENGTH)) {
    return false;
  }
  return true;
}

/** A SHA-1 (40 hex) or SHA-256 (64 hex) object id. （SHA-1（16 進 40 桁）または SHA-256（16 進 64 桁）のオブジェクト ID か判定する） */
export function isValidGitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value) || /^[0-9a-f]{64}$/.test(value);
}

// resolveGitDir walks ancestors and parses the worktree gitdir pointer on every
// call; a successful result is stable for a given cwd within a session, so it
// is cached. A miss (non-repo) is NOT cached — the directory may become a repo
// mid-session (git init / clone), so it is always re-checked. HEAD is never
// cached either: it is re-read every call so a branch switch shows at once.
//
// 日本語
// resolveGitDir は呼ばれるたびに祖先ディレクトリをたどり、worktree の gitdir ポインタを解析する。
// 成功した結果はセッション中、同じ cwd に対して安定しているのでキャッシュする。
// 失敗（リポジトリでない）はキャッシュしない。セッション途中で（git init / clone により）
// リポジトリになる可能性があるため、毎回再確認する。HEAD もキャッシュしない。
// ブランチ切り替えが即座に反映されるよう毎回読み直す。
// 【補足】キーは path.resolve(cwd)、値は検証済みの gitDir の絶対パス。モジュールスコープの
// Map なのでプロセス全体で共有される（Java の static フィールドに近い）。
const gitDirCache = new Map<string, string>();

/**
 * Clear all cached gitDir state (e.g. after a repo is created/removed). Both
 * the resolution cache and the shared reflog watchers are gitDir-keyed, so this
 * also tears the watchers down — clearing only half would leak their fds.
 *
 * 日本語
 * キャッシュされた gitDir 関連の状態をすべてクリアする（例: リポジトリの作成／削除後）。
 * 解決キャッシュと共有 reflog watcher はどちらも gitDir をキーにしているので、
 * watcher も一緒に破棄する。片方だけクリアすると watcher のファイルディスクリプタ（fd）がリークする。
 */
export function clearGitDirCache(): void {
  closeAllRepoBranchWatches();
  gitDirCache.clear();
}

/** True if `p` exists and is a directory. （`p` が存在し、かつディレクトリなら true） */
async function isDir(p: string): Promise<boolean> {
  try {
    return (await fsPromises.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** A git object store: `objects/` + `refs/` (standalone repo, or a worktree's common dir). （Git のオブジェクトストア `objects/` + `refs/` があるか。通常リポジトリ、または worktree の共通ディレクトリ） */
async function hasGitStore(dir: string): Promise<boolean> {
  // 【補足】Promise.all で 2 つの stat を並行実行し、両方ディレクトリなら true。
  const [objects, refs] = await Promise.all([
    isDir(path.join(dir, 'objects')),
    isDir(path.join(dir, 'refs')),
  ]);
  return objects && refs;
}

/**
 * Verify `gitDir` is a real git directory, the way git itself decides — so the
 * automatic, zero-click display read can't be tricked where `git rev-parse`
 * couldn't.
 *
 * Security: `resolveGitDir` follows a `.git`-FILE `gitdir:` pointer verbatim, so
 * a crafted project could aim it at an arbitrary path or stand up a fake `.git`
 * with just a HEAD; the old `git rev-parse` path refused both with "not a git
 * repository" (exit 128). git treats a directory as a gitdir only if the object
 * store is present: a standalone repo has `objects/` + `refs/` directly; a
 * linked worktree / submodule gitdir instead carries a `commondir` file
 * pointing at the main gitdir that does. Incomplete forgeries (a lone HEAD, or a
 * path-shaped `.git/worktrees/x` containing only a HEAD) have neither and are
 * rejected. This matches git's own validity check rather than a path shape,
 * which a `gitdir:` pointer can fake.
 *
 * 日本語
 * `gitDir` が本物の Git ディレクトリかを、git 自身と同じ判定方法で検証する。これにより、
 * 自動で（ユーザー操作なしに）行われる表示用の読み取りが、`git rev-parse` なら騙されなかった
 * 細工に騙されることを防ぐ。
 *
 * セキュリティ: `resolveGitDir` は `.git` が「ファイル」の場合の `gitdir:` ポインタを
 * そのままたどるので、細工されたプロジェクトはそれを任意のパスに向けたり、HEAD だけを持つ
 * 偽の `.git` を用意したりできる。以前の `git rev-parse` 経路はどちらも
 * "not a git repository"（終了コード 128）で拒否していた。git はオブジェクトストアが
 * 存在する場合にのみディレクトリを gitdir とみなす。通常リポジトリは `objects/` + `refs/` を
 * 直接持ち、リンクされた worktree／サブモジュールの gitdir は、それらを持つメイン gitdir を
 * 指す `commondir` ファイルを持つ。不完全な偽装（HEAD だけ、あるいは HEAD だけを含む
 * `.git/worktrees/x` 風のパス）はどちらも持たないので拒否される。これはパスの形
 * （`gitdir:` ポインタで偽装できる）ではなく、git 自身の妥当性チェックに合わせたもの。
 */
async function isRealGitDir(gitDir: string): Promise<boolean> {
  if (await hasGitStore(gitDir)) return true;
  // A worktree/submodule gitdir has no object store of its own; commondir points
  // at the main gitdir that does. Read it bounded + O_NOFOLLOW, like HEAD, so a
  // crafted oversized or symlinked commondir can't OOM or redirect us.
  //
  // 日本語
  // worktree／サブモジュールの gitdir は自前のオブジェクトストアを持たず、commondir が
  // それを持つメイン gitdir を指す。HEAD と同様にサイズ上限付き + O_NOFOLLOW で読み、
  // 細工された巨大な commondir やシンボリックリンクの commondir でメモリ不足（OOM）に
  // なったり別の場所へ誘導されたりしないようにする。
  const rel = await readFirstLineNoFollow(path.join(gitDir, 'commondir'));
  if (!rel) return false;
  // 【補足】commondir の中身は通常 gitDir からの相対パス（例: "../.."）なので path.resolve で絶対化する。
  return hasGitStore(path.resolve(gitDir, rel.trim()));
}

// 【補足】resolveGitDir()（パス探索）と isRealGitDir()（中身の検証）を組み合わせ、
// 信頼できる gitDir だけを返す。検証に落ちたら null（= リポジトリではない扱い）。
async function resolveTrustedGitDir(cwd: string): Promise<string | null> {
  const gitDir = await resolveGitDir(cwd);
  if (!gitDir) return null;
  return (await isRealGitDir(gitDir)) ? gitDir : null;
}

// 【補足】gitDirCache を使った resolveTrustedGitDir() のキャッシュ付きラッパー。
// resolveBranchName() と watchRepoBranch() の両方がここを経由する。
async function getCachedGitDir(cwd: string): Promise<string | null> {
  const key = path.resolve(cwd);
  const cached = gitDirCache.get(key);
  if (cached !== undefined) return cached;
  const gitDir = await resolveTrustedGitDir(key);
  // Only cache a successful resolution. A null (non-repo) result may become
  // valid later (git init / clone mid-session), so always re-check.
  //
  // 日本語
  // 成功した解決結果だけをキャッシュする。null（リポジトリでない）は後から有効に
  // なり得る（セッション途中の git init / clone）ので、毎回再確認する。
  if (gitDir !== null) gitDirCache.set(key, gitDir);
  return gitDir;
}

/** Parsed HEAD: a branch name, or a detached commit (full object id). （解析済みの HEAD。ブランチ名、または detached 状態のコミット（完全なオブジェクト ID）） */
export interface GitHead {
  // 【補足】'branch' | 'detached' は文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
  type: 'branch' | 'detached';
  /** Branch name when `type === 'branch'`, otherwise the full commit sha. （`type === 'branch'` ならブランチ名、それ以外は完全なコミット SHA） */
  name: string;
}

/**
 * Read and parse `<gitDir>/HEAD` directly. Returns null when HEAD is missing,
 * unreadable, or unrecognized.
 *
 * The branch name is taken verbatim from the `ref: refs/heads/<branch>` line,
 * so packed-refs never need to be consulted. A detached HEAD holds the raw
 * object id, which is returned as-is (callers shorten it for display).
 *
 * 日本語
 * `<gitDir>/HEAD` を直接読んで解析する。HEAD が存在しない、読めない、または形式を
 * 認識できない場合は null を返す。
 *
 * ブランチ名は `ref: refs/heads/<branch>` 行からそのまま取り出すので、packed-refs を
 * 参照する必要はない。detached HEAD は生のオブジェクト ID を保持しており、それを
 * そのまま返す（表示用の短縮は呼び出し側が行う）。
 * 【補足】HEAD の例: ブランチ上なら "ref: refs/heads/main"、detached なら "3f2a…（40 桁）"。
 */
export async function readGitHead(gitDir: string): Promise<GitHead | null> {
  // O_NOFOLLOW refuses a symlinked HEAD atomically (no lstat→read TOCTOU); the
  // bounded read parses only the first line so a huge file isn't loaded.
  //
  // 日本語
  // O_NOFOLLOW はシンボリックリンクの HEAD をアトミックに拒否する（lstat→read 間の
  // TOCTOU（確認と使用の時間差）競合がない）。サイズ上限付きの読み取りで先頭行だけを
  // 解析するので、巨大なファイルを丸ごと読み込むことはない。
  const firstLine = await readFirstLineNoFollow(path.join(gitDir, 'HEAD'));
  if (firstLine === null) return null;
  const content = firstLine.trim();

  if (content.startsWith('ref:')) {
    const ref = content.slice(4).trim();
    // 【補足】refs/heads/ 以外（例: refs/remotes/...）を指す HEAD は通常ありえないので不正扱い。
    if (!ref.startsWith('refs/heads/')) return null;
    const name = ref.slice('refs/heads/'.length);
    if (!isValidRefName(name)) return null;
    return { type: 'branch', name };
  }
  // Detached HEAD: the file holds a raw (SHA-1 or SHA-256) object id.
  // detached HEAD: ファイルには生の（SHA-1 または SHA-256 の）オブジェクト ID が入っている。
  if (isValidGitSha(content)) {
    return { type: 'detached', name: content };
  }
  return null;
}

/**
 * Resolve a display string for the current branch of `cwd`: the branch name,
 * or a short commit hash when detached. Returns undefined when `cwd` is not in
 * a git repository or HEAD can't be read.
 *
 * 日本語
 * `cwd` の現在のブランチを表示用文字列として解決する。ブランチ名、または detached 時は
 * 短縮コミットハッシュを返す。`cwd` が Git リポジトリ内にない、または HEAD を読めない
 * 場合は undefined を返す。
 * 【補足】packages/cli/src/ui/hooks/useGitBranchName.ts などから呼ばれる公開 API。
 */
export async function resolveBranchName(
  cwd: string,
): Promise<string | undefined> {
  const gitDir = await getCachedGitDir(cwd);
  if (!gitDir) return undefined;
  const head = await readGitHead(gitDir);
  if (!head) return undefined;
  return head.type === 'branch'
    ? head.name
    : head.name.slice(0, SHORT_SHA_LENGTH);
}

// 【補足】1 つの gitDir に対する共有 watcher と、その購読者（変更時に呼ぶコールバック）の集合。
interface RepoBranchWatch {
  watcher: fs.FSWatcher;
  subscribers: Set<() => void>;
}

// Keyed by resolved gitDir so that multiple subscribers on the same repository
// share a single fs.watch.
//
// 日本語
// 解決済み gitDir をキーにして、同じリポジトリの複数の購読者が 1 つの fs.watch を共有する。
const repoBranchWatches = new Map<string, RepoBranchWatch>();

/** Close every shared reflog watcher and drop the entries. （共有されている reflog watcher をすべて閉じ、エントリを削除する） */
function closeAllRepoBranchWatches(): void {
  for (const entry of repoBranchWatches.values()) {
    try {
      entry.watcher.close();
    } catch {
      // already closed
      // すでに閉じている
    }
  }
  repoBranchWatches.clear();
}

/**
 * Subscribe to branch changes for `cwd`'s repository.
 *
 * Multiple subscribers on the same git dir share one `fs.watch` on
 * `<gitDir>/logs/HEAD` (the reflog, which moves on branch switch / commit /
 * reset). The returned disposer removes this subscriber and tears the watch
 * down once the last subscriber leaves. If the repo can't be resolved or has
 * no reflog yet, the disposer is a harmless no-op.
 *
 * 日本語
 * `cwd` のリポジトリのブランチ変更を購読する。
 *
 * 同じ git dir の複数の購読者は `<gitDir>/logs/HEAD`（reflog。ブランチ切り替え／コミット／
 * reset で更新される）に対する 1 つの `fs.watch` を共有する。返される解除関数（disposer）は
 * この購読者を取り除き、最後の購読者がいなくなった時点で watch を破棄する。リポジトリを
 * 解決できない、またはまだ reflog がない場合、解除関数は何もしない無害な関数になる。
 * 【補足】使い方: `const dispose = await watchRepoBranch(cwd, refresh);` → 不要になったら `dispose()`。
 * 主な呼び出し元は packages/cli/src/ui/hooks/useGitBranchName.ts（React の useEffect の後始末で dispose）。
 * onChange は「何か変わった」通知のみで、新しいブランチ名は呼び出し側が resolveBranchName() で読み直す。
 */
export async function watchRepoBranch(
  cwd: string,
  onChange: () => void,
): Promise<() => void> {
  const gitDir = await getCachedGitDir(cwd);
  if (!gitDir) return () => {};

  let entry = repoBranchWatches.get(gitDir);
  if (!entry) {
    const logsHeadPath = path.join(gitDir, 'logs', 'HEAD');
    try {
      await fsPromises.access(logsHeadPath, fs.constants?.F_OK ?? 0);
      // Refuse a symlinked reflog: we'd otherwise place a persistent watch on a
      // file outside the repo. A residual lstat→watch TOCTOU remains (fs.watch
      // has no O_NOFOLLOW form), but the watch only ever fires readGitHead —
      // which opens HEAD with O_NOFOLLOW — and never reads logs/HEAD's content.
      //
      // 日本語
      // シンボリックリンクの reflog は拒否する。そうしないとリポジトリ外のファイルに
      // 永続的な watch を張ってしまう。lstat→watch 間の TOCTOU は残る（fs.watch には
      // O_NOFOLLOW 相当がない）が、watch が引き起こすのは readGitHead（HEAD を
      // O_NOFOLLOW で開く）だけで、logs/HEAD の中身は一切読まない。
      if ((await fsPromises.lstat(logsHeadPath)).isSymbolicLink()) {
        return () => {};
      }
    } catch {
      // No reflog yet (unborn repo) or unreadable. Return a no-op without
      // caching a watcher-less entry, so a later caller can establish the
      // watch once the reflog appears (e.g. after the first commit).
      //
      // 日本語
      // まだ reflog がない（コミットのない unborn リポジトリ）か、読めない。watcher なしの
      // エントリをキャッシュせずに no-op を返すので、reflog が現れた後（例: 最初のコミット後）の
      // 呼び出しで watch を確立できる。
      return () => {};
    }
    // A concurrent caller may have registered the entry while we awaited
    // access(); this post-await block runs atomically w.r.t. other microtasks,
    // so re-checking here guarantees a single watcher per gitDir.
    //
    // 日本語
    // access() を await している間に、並行する別の呼び出しがエントリを登録したかもしれない。
    // この await 後のブロックは他のマイクロタスクに対してアトミックに実行される
    // （JavaScript はシングルスレッドで、次の await まで割り込まれない）ので、ここで再確認すれば
    // gitDir ごとに watcher が 1 つであることを保証できる。
    const existing = repoBranchWatches.get(gitDir);
    if (existing) {
      entry = existing;
    } else {
      let watcher: fs.FSWatcher;
      try {
        // 【補足】reflog ファイルが変更（change）または置き換え（rename）されたら全購読者に通知する。
        watcher = fs.watch(logsHeadPath, (eventType: string) => {
          if (eventType === 'change' || eventType === 'rename') {
            repoBranchWatches.get(gitDir)?.subscribers.forEach((cb) => {
              // Isolate subscriber failures: in this shared-watcher fan-out one
              // throwing callback must not halt the others or crash the watch.
              //
              // 日本語
              // 購読者の失敗を隔離する。共有 watcher からのファンアウト（一斉通知）では、
              // 1 つのコールバックが例外を投げても他を止めたり watch を落としたりしてはならない。
              try {
                cb();
              } catch {
                // ignore a subscriber's own error
                // 購読者自身のエラーは無視する
              }
            });
          }
        });
      } catch (err) {
        // fs.watch throws synchronously if logs/HEAD vanished after access()
        // (TOCTOU: git gc / reflog expire / worktree removal) or a platform
        // watch limit (ENOSPC) is hit. Fall back to a no-op rather than
        // rejecting (which the hook's bare `void init()` would surface as an
        // unhandled rejection).
        //
        // 日本語
        // access() の後に logs/HEAD が消えた場合（TOCTOU: git gc / reflog expire /
        // worktree 削除）や、プラットフォームの watch 数上限（ENOSPC）に達した場合、
        // fs.watch は同期的に例外を投げる。reject する代わりに no-op へフォールバックする
        // （reject すると、フック側の素の `void init()` が未処理の Promise 拒否
        // （unhandled rejection）として表面化させてしまう）。
        debug.warn(`failed to watch reflog for ${gitDir}: ${err}`);
        return () => {};
      }
      // fs.FSWatcher is an EventEmitter: an unhandled 'error' (reflog removed
      // by `git gc` / `reflog expire`, worktree removal, inode change, or a
      // platform watch limit) would crash the process. Tear the watch down
      // instead — subscribers simply stop auto-refreshing.
      //
      // 日本語
      // fs.FSWatcher は EventEmitter なので、'error' イベントを処理しないと（`git gc` /
      // `reflog expire` による reflog 削除、worktree 削除、inode の変化、watch 数上限などで）
      // プロセスがクラッシュする。代わりに watch を破棄する。購読者は自動更新されなくなるだけ。
      watcher.on('error', (err: Error) => {
        debug.warn(
          `reflog watcher error for ${gitDir}; branch will no longer auto-update: ${err?.message}`,
        );
        // 【補足】その間に別の watcher に差し替わっていた場合はそちらを消さないよう、同一性を確認してから削除する。
        const current = repoBranchWatches.get(gitDir);
        if (current?.watcher === watcher) {
          try {
            watcher.close();
          } catch {
            // already closed
            // すでに閉じている
          }
          repoBranchWatches.delete(gitDir);
        }
      });
      entry = { watcher, subscribers: new Set() };
      repoBranchWatches.set(gitDir, entry);
    }
  }

  entry.subscribers.add(onChange);

  // 【補足】解除関数はクロージャ。disposed フラグで二重呼び出しを無害にし、
  // 最後の購読者が抜けたら watcher を閉じて Map から削除する（参照カウント方式）。
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const e = repoBranchWatches.get(gitDir);
    if (!e) return;
    e.subscribers.delete(onChange);
    if (e.subscribers.size === 0) {
      e.watcher.close();
      repoBranchWatches.delete(gitDir);
    }
  };
}
