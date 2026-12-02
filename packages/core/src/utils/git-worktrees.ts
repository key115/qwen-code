/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { runGit, runGitCapture, streamGitRecords } from './git-branches.js';
import { openNoFollow, openSyncNoFollow } from './no-follow-open.js';
import { NO_EXEC_CONFIG } from './gitUtils.js';

// 【補足】このファイルの役割: git ワークツリー（`git worktree`）の一覧・削除・ロック・prune と、
// 削除前の安全確認（サブモジュールのリポジトリや到達不能コミットが失われないか）を提供する。
// - 主な呼び出し元: packages/cli/src/serve/routes/workspace-git-worktrees.ts（Web Shell の
//   ワークツリー管理ルート）。core の index.ts からも再エクスポートされる。
// - git 実行は packages/core/src/utils/git-branches.ts の runGit / runGitCapture / streamGitRecords。
// - すべての git 呼び出しに gitUtils.ts の NO_EXEC_CONFIG（core.fsmonitor 等、リポジトリ設定経由で
//   任意プログラムが実行されるのを防ぐ `-c` 引数）を付けている。
// - リポジトリ側が書いたファイル（gitdir ポインタ、.git ファイル）は、シンボリックリンク追従なし・
//   FIFO でブロックしない・サイズ上限ありで読む（悪意あるリポジトリから daemon を守るため）。
// - 「見られなかった」を「無かった」と混同しないため、判定は 'present'|'absent'|'unknown' の 3 値で返す。

/**
 * 【補足】`git worktree list --porcelain -z` の 1 レコードを表す。parseGitWorktreeList() が生成。
 */
export interface GitWorktreeEntry {
  /** Absolute path as git records it. （git が記録しているとおりの絶対パス） */
  path: string;
  head: string;
  /** Short branch name; `null` when detached or bare. （短いブランチ名。detached またはベアなら `null`） */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  /** Present when the worktree is locked; the reason when git recorded one. （ロック中なら存在。git が理由を記録していればその理由） */
  locked?: string;
  /**
   * Present when git has marked the entry stale: its directory is gone, or
   * the directory outlived its gitfile. git never marks a locked one.
   *
   * 日本語
   * git がエントリを古い（stale）と判定したときに存在する: ディレクトリが消えている、または
   * ディレクトリが gitfile（`.git` ファイル）より長く残っている。ロック中のものを git がこう判定することは無い。
   */
  prunable?: string;
  /** The repository's main worktree, which git lists first and never removes. （リポジトリのメインワークツリー。git は最初に列挙し、決して削除しない） */
  isMain: boolean;
}

/**
 * What a look for a nested repository found.
 *
 * Three answers, not two, because the caller is about to delete a directory:
 * a probe that could not look has not found nothing, and collapsing the two
 * is how a repository the user was never told about goes with the removal.
 *
 * 日本語
 * 入れ子のリポジトリを探した結果。
 *
 * 2 値ではなく 3 値なのは、呼び出し元がディレクトリを削除しようとしているから: 見ることができなかった
 * 確認は「何も見つからなかった」わけではなく、2 つを一緒にすると、ユーザーが知らされていない
 * リポジトリが削除と一緒に消えることになる。
 * 【補足】TypeScript の文字列リテラルのユニオン型（Java の enum に近い使い方）。
 */
export type NestedRepositoryAnswer = 'present' | 'absent' | 'unknown';

/** The answer that has to win when two looks disagree. （2 つの確認結果が食い違うとき優先すべき答え。present > unknown > absent） */
function weightier(
  a: NestedRepositoryAnswer,
  b: NestedRepositoryAnswer,
): NestedRepositoryAnswer {
  if (a === 'present' || b === 'present') return 'present';
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return 'absent';
}

/**
 * Open a repository-written file without following a symlink or waiting on
 * a FIFO.
 *
 * Where the platform has `O_NOFOLLOW` the kernel refuses the link, and
 * `O_NONBLOCK` keeps a FIFO from holding the daemon's thread. Windows has no
 * `O_NOFOLLOW` — or'ing it in there opens straight through a link (#8227) —
 * so it goes through the shared helper's lstat-and-verify fallback instead;
 * and a FIFO is not something a path on its filesystems can be.
 *
 * 日本語
 * リポジトリが書いたファイルを、シンボリックリンクを辿らず、FIFO で待たずに開く。
 *
 * `O_NOFOLLOW` があるプラットフォームではカーネルがリンクを拒否し、`O_NONBLOCK` が FIFO による
 * daemon スレッドの占有を防ぐ。Windows には `O_NOFOLLOW` が無い — そこで OR すると素通しでリンクを
 * 開いてしまう（#8227）— ので、代わりに共有ヘルパー（no-follow-open.ts）の lstat して検証する
 * フォールバックを通す。また Windows のファイルシステム上のパスは FIFO にはなり得ない。
 * 【補足】`as number | undefined` は型アサーション。Node の型定義上は number だが、Windows では
 * 実際には undefined になるため、それを型に反映させている。
 */
const NO_FOLLOW = fs.constants.O_NOFOLLOW as number | undefined;
const POINTER_OPEN_FLAGS =
  fs.constants.O_RDONLY | (NO_FOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// 【補足】ポインタファイルを安全に開く（非同期版 / 同期版）。O_NOFOLLOW が無い環境（Windows）では
// no-follow-open.ts のヘルパーに切り替える。
function openPointer(file: string): Promise<fsPromises.FileHandle> {
  return NO_FOLLOW === undefined
    ? openNoFollow(file)
    : fsPromises.open(file, POINTER_OPEN_FLAGS);
}

function openPointerSync(file: string): number {
  return NO_FOLLOW === undefined
    ? openSyncNoFollow(file)
    : fs.openSync(file, POINTER_OPEN_FLAGS);
}

/** How much of a repository-written pointer file is worth reading. （リポジトリが書いたポインタファイルを読む上限バイト数。これを超えるものは読まない） */
const GITDIR_POINTER_MAX_BYTES = 8192;

/**
 * `target` with every symlink resolved, or `target` if it cannot be.
 *
 * git records the back-pointer with symlinks already resolved, so comparing
 * it against a path a caller holds — `/tmp/x` where git wrote `/private/tmp/x`
 * — would answer "different worktree" about the same directory.
 *
 * Exported because the daemon compares the same pair of paths: two spellings
 * of "the same directory" have to mean the same thing on both sides of that
 * comparison, and a second copy of this is how they come to disagree.
 * Deliberately not `realpathSync.native`, which asks the platform and gets
 * the on-disk spelling back: on a case-insensitive volume that answers with
 * a case git never recorded, and the comparison fails on a worktree that
 * merely changed case.
 *
 * 日本語
 * シンボリックリンクをすべて解決した `target`。解決できなければ `target` 自身（絶対パス化したもの）。
 *
 * git はバックポインタをシンボリックリンク解決済みで記録するので、呼び出し元が持つパス — git が
 * `/private/tmp/x` と書いたところの `/tmp/x` — と比べると、同じディレクトリについて「別の
 * ワークツリー」と答えてしまう。
 *
 * export しているのは daemon も同じパスの組を比較するから: 「同じディレクトリ」の 2 つの表記は、
 * その比較の両側で同じ意味でなければならず、これの 2 つ目のコピーを作ると食い違いが生まれる。
 * 意図的に `realpathSync.native` は使わない。それはプラットフォームに問い合わせてディスク上の表記を
 * 返す: 大文字小文字を区別しないボリュームでは git が記録したことの無い大文字小文字で答え、単に
 * 大文字小文字が変わっただけのワークツリーで比較が失敗する。
 * 【補足】呼び出し元: packages/cli/src/serve/routes/workspace-git-worktrees.ts（パス比較）。
 */
export function realpathOrSelf(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * `target` as the platform spells it, or `target` if it cannot be resolved.
 *
 * Unlike {@link realpathOrSelf} this asks the filesystem for the name it
 * actually holds, which differs from the caller's on a case-insensitive
 * volume and under Unicode normalisation. Use it to decide whether two paths
 * are the same place; use {@link realpathOrSelf} to compare against a path
 * git recorded, where git's own spelling is the one that has to match.
 *
 * 日本語
 * プラットフォームが表記するとおりの `target`。解決できなければ `target` 自身。
 *
 * {@link realpathOrSelf} と違い、ファイルシステムが実際に保持している名前を問い合わせる。それは
 * 大文字小文字を区別しないボリュームや Unicode 正規化の下では呼び出し元の表記と異なる。2 つのパスが
 * 同じ場所かを判定するにはこれを使い、git が記録したパスと比較するには {@link realpathOrSelf} を使う
 * （そこでは git 自身の表記が一致しなければならない）。
 */
export function realpathOnDiskOrSelf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return realpathOrSelf(target);
  }
}

/**
 * The worktree `<admin>/<id>/gitdir` points at, or `null`.
 *
 * Read whole rather than by line: git writes the path verbatim, and a path
 * may contain a newline — which is why the listing asks for `-z`. Opened
 * without following a symlink and without blocking on a FIFO, because the
 * repository chooses what is there. A relative pointer is resolved against
 * the directory holding it, which is what git writes it relative to.
 *
 * 日本語
 * `<admin>/<id>/gitdir` が指すワークツリー。無ければ `null`。
 *
 * 行単位ではなく丸ごと読む: git はパスをそのまま書き、パスは改行を含み得る — だから一覧は `-z` を
 * 要求している。リポジトリが中身を選べるので、シンボリックリンクを辿らず FIFO でブロックせずに開く。
 * 相対ポインタは、それを含むディレクトリ基準で解決する（git がその基準で相対パスを書くため）。
 * 【補足】<admin> は `.git/worktrees`、<id> は各ワークツリーの管理ディレクトリ名。gitdir ファイルの
 * 中身は「ワークツリー側の .git ファイルのパス」なので、dirname でワークツリーのディレクトリになる。
 */
async function readGitdirPointer(
  adminEntryDir: string,
): Promise<string | null> {
  const read = await readGitdirPointerAnswer(adminEntryDir);
  return typeof read === 'object' ? read.at : null;
}

/**
 * {@link readGitdirPointer}, telling "there is no pointer" apart from "there
 * is one this will not read".
 *
 * git lists a worktree only through a pointer it can read, so an entry with
 * none — missing or empty — belongs to no listed worktree. One this refuses
 * to read — a symlink, a FIFO, one past the bound, one it is not allowed to
 * open — may well be the entry git read to list the worktree being asked
 * about, and answering about that worktree then means saying so.
 *
 * 日本語
 * {@link readGitdirPointer} の詳細版で、「ポインタが無い」と「あるが読まない」を区別する。
 *
 * git は読めるポインタを通してしかワークツリーを列挙しないので、ポインタが無い（欠落または空の）
 * エントリは、列挙されたどのワークツリーにも属さない。これが読むのを拒否するもの — シンボリックリンク、
 * FIFO、上限超え、開く権限が無いもの — は、問い合わせ対象のワークツリーを列挙するために git が読んだ
 * エントリかもしれず、そのワークツリーについて答えるならその旨を伝える必要がある。
 * 【補足】戻り値は `{ at: パス }` | 'missing' | 'unreadable' のユニオン型。呼び出し側は
 * typeof === 'object' で分岐する（型の絞り込み / narrowing）。
 */
async function readGitdirPointerAnswer(
  adminEntryDir: string,
): Promise<{ at: string } | 'missing' | 'unreadable'> {
  let handle: fsPromises.FileHandle | undefined;
  try {
    handle = await openPointer(path.join(adminEntryDir, 'gitdir'));
    const stat = await handle.stat();
    // Whole or nothing. A pointer longer than any path git writes is not one
    // this should read a prefix of: `path.dirname` of a cut-off path names a
    // real directory that was never meant, and the caller would authorise a
    // prune against it. Answer "cannot tell" instead.
    // （日本語）全部か無しか。git が書くどのパスより長いポインタは、その先頭部分だけを読むべきものでは
    // ない: 途中で切れたパスの `path.dirname` は意図されていない実在のディレクトリを指し、呼び出し元が
    // それに対する prune を許可してしまう。代わりに「判別できない」と答える。
    if (!stat.isFile() || stat.size > GITDIR_POINTER_MAX_BYTES) {
      return 'unreadable';
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const raw = buffer.toString('utf8', 0, bytesRead).replace(/\s+$/, '');
    if (!raw) return 'missing';
    // Against the real directory holding it, not the spelling the caller
    // happened to use: a relative pointer resolved against `/tmp/x` answers
    // with a path git never wrote, and the worktree it names is usually gone
    // — so nothing further can resolve it back.
    // （日本語）呼び出し元がたまたま使った表記ではなく、ポインタを含む実ディレクトリ基準で解決する:
    // `/tmp/x` 基準で解決した相対ポインタは git が書いたことの無いパスを返し、それが指すワークツリーは
    // 大抵もう消えている — なので後から解決し直すこともできない。
    return {
      at: realpathOrSelf(
        path.dirname(path.resolve(realpathOrSelf(adminEntryDir), raw)),
      ),
    };
  } catch (err) {
    return saysNothingIsThere(err) ? 'missing' : 'unreadable';
  } finally {
    await handle?.close().catch(() => {});
  }
}

// 【補足】porcelain 形式の 1 行 `<key> <value>` から値を取り出す。値なしの行（例: `detached`）は ''、
// キーが違えば undefined を返す。
function attribute(line: string, key: string): string | undefined {
  if (line === key) return '';
  return line.startsWith(`${key} `) ? line.slice(key.length + 1) : undefined;
}

// 【補足】-z 形式では各属性行が NUL 終端され、空フィールド（連続 NUL）がレコード区切りになる。
// `worktree <path>` 行で新しいエントリを開始し、最初のエントリがメインワークツリー（isMain）。
/** Parse `git worktree list --porcelain -z` output. （`git worktree list --porcelain -z` の出力を解析する） */
export function parseGitWorktreeList(raw: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  for (const line of raw.split('\0')) {
    if (line === '') {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const worktreePath = attribute(line, 'worktree');
    if (worktreePath !== undefined) {
      current = {
        path: worktreePath,
        head: '',
        branch: null,
        detached: false,
        bare: false,
        isMain: entries.length === 0,
      };
      continue;
    }
    if (!current) continue;
    const head = attribute(line, 'HEAD');
    const branch = attribute(line, 'branch');
    const locked = attribute(line, 'locked');
    const prunable = attribute(line, 'prunable');
    if (head !== undefined) current.head = head;
    else if (branch !== undefined)
      current.branch = branch.replace(/^refs\/heads\//, '');
    else if (line === 'detached') current.detached = true;
    else if (line === 'bare') current.bare = true;
    else if (locked !== undefined) current.locked = locked;
    else if (prunable !== undefined) current.prunable = prunable;
  }
  if (current) entries.push(current);
  return entries;
}

/** List every worktree of the repository containing `cwd`, main first. （`cwd` を含むリポジトリの全ワークツリーを、メインを先頭に列挙する） */
export async function listGitWorktrees(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<GitWorktreeEntry[]> {
  const raw = await runGit(
    cwd,
    [...NO_EXEC_CONFIG, 'worktree', 'list', '--porcelain', '-z'],
    env,
  );
  return parseGitWorktreeList(raw);
}

/**
 * Remove one linked worktree, and only that one.
 *
 * Without `force` git refuses a worktree with uncommitted changes or a lock;
 * callers decide when to override. A worktree whose directory has already
 * disappeared is dropped without `force`, because git validates `<path>/.git`
 * only when the directory is there to validate — which is also why this
 * rejects, at every force level, a registration git can no longer validate:
 * a directory that outlived its gitfile (`fatal: validation failed …
 * '<path>/.git' does not exist`), a `.git` that is not a gitfile, or one
 * pointing at another repository. {@link pruneGitWorktrees} clears the first
 * of those; the rest need a hand at a terminal.
 *
 * 日本語
 * リンクされたワークツリーを 1 つ、そしてそれだけを削除する。
 *
 * `force` が無ければ git は未コミットの変更やロックがあるワークツリーを拒否する。いつ上書きするかは
 * 呼び出し元が決める。ディレクトリが既に消えているワークツリーは `force` 無しで取り除かれる。git は
 * ディレクトリが存在して検証できるときにだけ `<path>/.git` を検証するからだ — それがまた、git がもう
 * 検証できない登録を、どの force レベルでもこれが拒否する理由でもある: gitfile より長く残った
 * ディレクトリ（`fatal: validation failed … '<path>/.git' does not exist`）、gitfile ではない `.git`、
 * 別のリポジトリを指すもの。最初のものは {@link pruneGitWorktrees} が片付け、残りはターミナルでの
 * 手作業が必要。
 * 【補足】force 時に `--force` を 2 回渡すのは git の仕様: 1 回で未コミット変更を無視、2 回でロック済み
 * ワークツリーも削除する。`--` の後にパスを置き、オプション注入を防いでいる。
 */
export async function removeGitWorktree(
  cwd: string,
  worktreePath: string,
  options: { force?: boolean } = {},
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  // A worktree's own repository chooses `core.fsmonitor`, and git refreshes
  // the index — running it — on the status check the non-forced removal
  // makes. The shared `runGit` these go through does not scrub those keys,
  // so every git call in this file passes them itself; closing it in
  // `runGit` would cover the branch and remote helpers too.
  // （日本語）`core.fsmonitor` はワークツリー自身のリポジトリが選べる設定で、git は force 無しの削除が
  // 行う状態チェックでインデックスをリフレッシュする — その際に fsmonitor を実行する。ここで通る共有の
  // `runGit` はそれらのキーを除去しないので、このファイルの git 呼び出しはすべて自分で NO_EXEC_CONFIG を
  // 渡している。`runGit` 側で塞げばブランチやリモートのヘルパーもカバーできるだろう。
  await runGit(
    cwd,
    [
      ...NO_EXEC_CONFIG,
      'worktree',
      'remove',
      ...(options.force ? ['--force', '--force'] : []),
      '--',
      worktreePath,
    ],
    env,
  );
}

/**
 * Whether any branch, remote-tracking branch or tag contains `commit`.
 *
 * A detached worktree is the only thing pointing at its own HEAD, so removing
 * it can be the last reference to those commits. Refs are shared across a
 * repository's worktrees, so this asks from anywhere in it.
 *
 * 日本語
 * いずれかのブランチ、リモート追跡ブランチ、タグが `commit` を含むかどうか。
 *
 * detached のワークツリーは、自分の HEAD を指す唯一の存在なので、それを削除するとそれらのコミットへの
 * 最後の参照が消えることがある。ref はリポジトリのワークツリー間で共有されるので、リポジトリ内の
 * どこからでも問い合わせられる。
 * 【補足】`--count=1` で 1 件見つかれば十分（出力が空でなければ到達可能）。
 */
export async function commitIsReachable(
  cwd: string,
  commit: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const out = await runGit(
    cwd,
    [
      ...NO_EXEC_CONFIG,
      'for-each-ref',
      '--count=1',
      '--contains',
      commit,
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ],
    env,
  );
  return out.trim().length > 0;
}

/**
 * Whether this worktree's checkout holds a repository of its own.
 *
 * A submodule checked out inside a worktree keeps its own repository — under
 * the worktree's admin directory once git has absorbed it, inside its own
 * working directory before that — and a forced removal deletes it with
 * everything else, including commits the superproject's branch still names.
 *
 * Asked the way git asks it: the index names gitlinks, and a gitlink whose
 * path holds a repository is what `git worktree remove` refuses on. Not
 * `git submodule status`, which answers from `.gitmodules` rather than the
 * index — it says nothing about a gitlink with no mapping, and exits 128 on
 * one, which would take every properly mapped submodule beside it down with
 * the error.
 *
 * 日本語
 * このワークツリーのチェックアウトが独自のリポジトリを含むかどうか。
 *
 * ワークツリー内にチェックアウトされたサブモジュールは独自のリポジトリを持つ — git が吸収（absorb）
 * した後はワークツリーの管理ディレクトリの下に、その前は自分の作業ディレクトリの中に — そして強制削除は
 * それを他のすべてと一緒に削除する。スーパープロジェクトのブランチがまだ名指ししているコミットも含めて。
 *
 * git と同じ方法で問う: インデックスが gitlink を列挙し、パスにリポジトリを持つ gitlink こそ
 * `git worktree remove` が拒否する対象。`git submodule status` は使わない。それはインデックスではなく
 * `.gitmodules` から答えるので、対応付けの無い gitlink については何も言わず、そうしたものがあると
 * 128 で終了し、隣にある正しく対応付けられたサブモジュールまで道連れにエラーになってしまう。
 * 【補足】ストリーミングのコールバックが true を返すと読み取りを打ち切る（'present' が確定した時点）。
 */
export async function worktreeHoldsSubmodules(
  worktreePath: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<NestedRepositoryAnswer> {
  let answer: NestedRepositoryAnswer = 'absent';
  // Streamed, not buffered: the index is as large as the repository, and a
  // buffered read of a monorepo's index fails. Records stay bytes until a
  // path is taken out of one, because git writes paths as the bytes they are
  // and a decoded-then-split stream loses the ones that are not UTF-8.
  // （日本語）バッファではなくストリームで読む: インデックスはリポジトリと同じくらい大きく、モノレポの
  // インデックスをバッファで読むと失敗する。レコードはパスを取り出すまでバイト列のまま扱う。git は
  // パスを生のバイト列として書くので、デコードしてから分割すると UTF-8 でないものが失われるため。
  await streamGitRecords(
    worktreePath,
    [...NO_EXEC_CONFIG, 'ls-files', '--stage', '-z'],
    (record) => {
      // `<mode> <sha> <stage>\t<path>`; gitlinks are mode 160000.
      // （日本語）形式は `<mode> <sha> <stage>\t<path>`。gitlink（サブモジュール）はモード 160000。
      if (!record.subarray(0, GITLINK_MODE.length).equals(GITLINK_MODE)) {
        return false;
      }
      const tab = record.indexOf(0x09);
      if (tab === -1) return false;
      const bytes = record.subarray(tab + 1);
      const name = bytes.toString('utf8');
      // A path that does not survive decoding names some other directory,
      // so what is at its real path cannot be looked at — and a look that
      // could not happen is not a look that found nothing.
      // （日本語）デコードで壊れるパスは別のディレクトリを指してしまうので、本当のパスにあるものを
      // 見ることができない — そして行えなかった確認は「何も見つからなかった」確認ではない。
      // 【補足】UTF-8 で往復変換して元のバイト列と一致するかで、デコードが無損失だったかを判定している。
      answer = Buffer.from(name, 'utf8').equals(bytes)
        ? weightier(
            answer,
            pathHoldsRepository(path.resolve(worktreePath, name)),
          )
        : weightier(answer, 'unknown');
      return answer === 'present';
    },
    env,
  );
  return answer;
}

/** `ls-files --stage` begins a gitlink's record with its mode. （`ls-files --stage` は gitlink のレコードをそのモードで始める） */
const GITLINK_MODE = Buffer.from('160000 ');

/**
 * The registrations `git worktree prune` would drop, by admin-directory name.
 *
 * `git worktree list` is not the same set: a registration whose `gitdir` file
 * is missing or empty is absent from the listing, cannot be locked, and is
 * dropped by prune all the same — taking the HEAD and reflog that may be the
 * last anchor for commits no ref contains. This asks git what it would do
 * rather than inferring it from what it shows.
 *
 * 日本語
 * `git worktree prune` が削除するであろう登録を、管理ディレクトリ名で返す。
 *
 * `git worktree list` とは同じ集合ではない: `gitdir` ファイルが欠落または空の登録は一覧に現れず、
 * ロックもできないが、それでも prune で削除される — どの ref にも含まれないコミットの最後の拠り所かも
 * しれない HEAD と reflog も一緒に。これは git の表示から推測するのではなく、git が何をするかを
 * 直接問う（`-n` = dry-run）。
 * 【補足】戻り値の各要素: id = 管理ディレクトリ名（読めなければ null）、worktreePath = その登録が
 * 指すワークツリー（特定できなければ null）。呼び出し元（workspace-git-worktrees.ts）は、prune が
 * 対象ワークツリー以外を巻き込まないことの確認に使う。
 */
export async function dryRunGitWorktreePrune(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Array<{ id: string | null; worktreePath: string | null }>> {
  // `-v` reports on stderr, so reading stdout alone would answer "nothing".
  // （日本語）`-v` の報告は stderr に出るので、stdout だけを読むと「何も無い」と答えてしまう。
  const { stdout, stderr } = await runGitCapture(
    cwd,
    [...NO_EXEC_CONFIG, 'worktree', 'prune', '-n', '-v'],
    env,
  );
  const report = `${stdout}\n${stderr}`;
  const named: Array<string | null> = report
    .split('\n')
    .map((line) => /^Removing worktrees\/(.+): /.exec(line.trim())?.[1])
    .filter((id): id is string => id !== undefined);
  // git announces one registration per line and writes the admin directory's
  // name into it verbatim — and that name belongs to the repository, which
  // may put a newline in it. A line parser then loses the announcement
  // entirely. Count the announcements instead of trusting the lines, and
  // stand in for every one that could not be read: a registration nobody can
  // name is still a registration prune would take, and the caller has to see
  // it to refuse rather than be told the coast is clear.
  // （日本語）git は登録ごとに 1 行で告知し、管理ディレクトリ名をそのまま書き込む — その名前は
  // リポジトリが決めるもので、改行を含めることもできる。すると行パーサはその告知を丸ごと失う。行を
  // 信用せず告知の数を数え、読めなかったものはすべて null で埋める: 誰も名前を挙げられない登録も
  // prune が削除する登録であることに変わりはなく、呼び出し元は「問題なし」と告げられるのではなく、
  // それを見て拒否できなければならない。
  const announcements = report.split('Removing worktrees/').length - 1;
  while (named.length < announcements) named.push(null);
  if (named.length === 0) return [];
  // Anything in that directory which is not a directory is a stray file —
  // a `.DS_Store`, a half-written temporary — and prune names it too. It
  // holds no registration and no commits, so counting it would fail a
  // removal for a reason that has nothing to do with any worktree.
  // （日本語）そのディレクトリ内のディレクトリでないものは迷子のファイル — `.DS_Store` や書きかけの
  // 一時ファイル — で、prune はそれも名指しする。登録もコミットも持たないので、数えるとワークツリーと
  // 無関係な理由で削除を失敗させてしまう。
  const commonDir = (
    await runGit(cwd, [...NO_EXEC_CONFIG, 'rev-parse', '--git-common-dir'], env)
  ).trim();
  const admin = path.resolve(cwd, commonDir, 'worktrees');
  const entries: Array<{ id: string | null; worktreePath: string | null }> = [];
  for (const id of named) {
    if (id === null) {
      entries.push({ id: null, worktreePath: null });
      continue;
    }
    const entryPath = path.join(admin, id);
    if (isSymlink(entryPath)) {
      // An admin entry that is a link is not one git made, and prune
      // follows a link to a directory and empties whatever it names — which
      // can be anywhere on disk. So it is counted and never attributed: a
      // pointer inside it naming the worktree being removed must not be
      // able to authorise that. That holds for a link that leads nowhere or
      // to a file too: what it leads to is only known now, and the prune
      // runs later — a directory made at its target in between is what it
      // would empty. Refusing costs a removal the user can retry once the
      // link is gone; the alternative costs whatever directory it names.
      // （日本語）リンクになっている管理エントリは git が作ったものではなく、prune はディレクトリへの
      // リンクを辿ってその指す先を空にする — それはディスク上のどこでもあり得る。なので数えはするが
      // 決して特定のワークツリーに帰属させない: その中にある、削除対象のワークツリーを指すポインタが
      // それを許可できてはならない。どこにも繋がらないリンクやファイルへのリンクでも同じ: リンク先が
      // 分かるのは今だけで、prune は後で実行される — その間にリンク先に作られたディレクトリが空にされる
      // 対象になる。拒否のコストは、リンクが消えた後にユーザーが再試行できる削除 1 回分。逆の選択の
      // コストは、リンクが指すあらゆるディレクトリ。
      entries.push({ id, worktreePath: null });
      continue;
    }
    let dir;
    try {
      dir = fs.statSync(entryPath);
    } catch {
      // Anything that cannot be looked at stays a registration.
      // （日本語）見ることができないものは登録として扱い続ける（安全側）。
      entries.push({ id, worktreePath: null });
      continue;
    }
    if (!dir.isDirectory()) continue;
    // An entry with nothing in it holds no back-pointer, no HEAD and no
    // reflog, so it is litter in the same sense a stray file is. One that has
    // lost only its `gitdir` still holds the commits this exists to protect.
    // （日本語）中身が空のエントリはバックポインタも HEAD も reflog も持たないので、迷子のファイルと同じ
    // 意味でゴミ。`gitdir` だけを失ったものは、この処理が守るべきコミットをまだ保持している。
    try {
      if (fs.readdirSync(path.join(admin, id)).length === 0) continue;
    } catch {
      // Unreadable: treated as a registration, which fails closed.
      // （日本語）読めない: 登録として扱う（フェイルクローズ）。
    }
    // The admin side records the worktree it belongs to, and keeps doing so
    // after the worktree's own gitfile is gone — which is the whole shape
    // this fallback exists for. A caller can therefore tell whether the one
    // entry prune would drop is the one it asked about, rather than trusting
    // that a count of one means the right one.
    // （日本語）管理側は自分が属するワークツリーを記録しており、ワークツリー自身の gitfile が消えた後も
    // 記録し続ける — まさにこのフォールバックが存在する理由の形。そのため呼び出し元は、「1 件だから
    // 正しいはず」と信じるのではなく、prune が削除する 1 件が問い合わせたものかどうかを判別できる。
    entries.push({
      id,
      worktreePath: await readGitdirPointer(path.join(admin, id)),
    });
  }
  return entries;
}

/** Whether the error says nothing is there, rather than that we cannot look. （エラーが「見られない」ではなく「何も無い」を意味するかどうか） */
function saysNothingIsThere(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// 【補足】lstat（リンク自体を調べる）でシンボリックリンクかを判定。調べられなければ false。
function isSymlink(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/** What stat says about `target`, with "cannot look" kept apart from "no". （`target` を stat した結果。「見られない」(unknown) と「無い」(absent) を区別して返す） */
function lookAt(target: string): fs.Stats | 'absent' | 'unknown' {
  try {
    return fs.statSync(target);
  } catch (err) {
    return saysNothingIsThere(err) ? 'absent' : 'unknown';
  }
}

/** Whether `<admin>/<id>/modules` holds a repository, not merely exists. （`<admin>/<id>/modules` が単に存在するだけでなく、リポジトリを保持しているかどうか） */
function adminEntryHoldsModules(adminEntryDir: string): NestedRepositoryAnswer {
  const modules = path.join(adminEntryDir, 'modules');
  const entry = lookAt(modules);
  // 【補足】lookAt が文字列（'absent'|'unknown'）を返したらそのまま答えにする（typeof による型の絞り込み）。
  if (typeof entry === 'string') return entry;
  if (!entry.isDirectory()) return 'absent';
  try {
    // git refuses a removal on the directory's mere existence, but an empty
    // one holds nothing to lose, and warning about it would name a loss that
    // cannot happen.
    // （日本語）git はディレクトリが存在するだけで削除を拒否するが、空のディレクトリには失うものが無く、
    // それについて警告すると起こり得ない損失を告げることになる。
    return fs.readdirSync(modules).length > 0 ? 'present' : 'absent';
  } catch {
    return 'unknown';
  }
}

// 【補足】判定: `.git` がディレクトリなら中に HEAD があるかを確認、ファイルなら gitfile（`gitdir: ...`）かを確認。
/** Whether `<at>` holds a repository of its own, rather than any `.git`. （`<at>` が、単なる `.git` ではなく独自のリポジトリを持つかどうか） */
function pathHoldsRepository(at: string): NestedRepositoryAnswer {
  const dot = lookAt(path.join(at, '.git'));
  if (typeof dot === 'string') return dot;
  if (dot.isDirectory()) {
    // An empty `.git` directory, or a directory of unrelated files, is not
    // a repository — and calling it one puts a sentence about a loss in
    // front of git's own, more exact, refusal.
    // （日本語）空の `.git` ディレクトリや無関係なファイルのディレクトリはリポジトリではない — それを
    // リポジトリと呼ぶと、git 自身のより正確な拒否メッセージの前に、損失についての文を置くことになる。
    const head = lookAt(path.join(at, '.git', 'HEAD'));
    return typeof head === 'string' ? head : 'present';
  }
  return gitfileAnswer(at);
}

/**
 * Whether the admin side of this worktree holds a submodule's own repository.
 *
 * Removing a registration takes `<admin>/<id>/` with it, and a submodule
 * checked out in that worktree keeps its own repository under
 * `<admin>/<id>/modules/<name>`. `git submodule status` needs a checkout to
 * answer, so for the shapes that have none this reads the admin side
 * instead — and those are the shapes that need it most: git refuses to
 * remove a worktree whose `<admin>/<id>/modules` exists only while the
 * checkout is still there, and deletes the admin directory without a word
 * once it is gone.
 *
 * Which admin entry belongs to this worktree is decided by the back-pointer
 * and nothing else. The worktree's own gitfile names an entry too, and
 * reading it would be one stat rather than one read per registration — but
 * it names whatever it was last written with, and a directory renamed by
 * hand rather than with `git worktree move` leaves one worktree's gitfile
 * naming another's entry. The scan costs a read per registration on a
 * repository with many; the answer decides whether a repository is deleted
 * without being mentioned, so it is the back-pointer that answers.
 *
 * 日本語
 * このワークツリーの管理側が、サブモジュール独自のリポジトリを保持しているかどうか。
 *
 * 登録を削除すると `<admin>/<id>/` も一緒に消え、そのワークツリーにチェックアウトされたサブモジュールは
 * 独自のリポジトリを `<admin>/<id>/modules/<name>` の下に持っている。`git submodule status` は答えるのに
 * チェックアウトを必要とするので、チェックアウトが無い形ではこれが代わりに管理側を読む — そしてそれこそが
 * 最も必要な形: git が `<admin>/<id>/modules` の存在するワークツリーの削除を拒否するのはチェックアウトが
 * まだある間だけで、チェックアウトが消えた後は何も言わずに管理ディレクトリを削除してしまう。
 *
 * どの管理エントリがこのワークツリーのものかは、バックポインタ「だけ」で決める。ワークツリー自身の
 * gitfile もエントリを名指しし、それを読めば登録ごとに 1 回の読み取りではなく stat 1 回で済む — しかし
 * それは最後に書かれた内容を指すだけで、`git worktree move` ではなく手でリネームしたディレクトリでは、
 * あるワークツリーの gitfile が別のワークツリーのエントリを指したままになる。登録の多いリポジトリでは
 * 走査は登録ごとに 1 回の読み取りを要するが、この答えはリポジトリが告知なしに削除されるかどうかを
 * 決めるので、答えるのはバックポインタである。
 * 【補足】呼び出し元: packages/cli/src/serve/routes/workspace-git-worktrees.ts の削除前チェック。
 * doubt（ポインタが読めないエントリで modules が存在する、または判別できなかった）場合は、gitfile が読めたエントリを指して
 * いれば答えを確定、そうでなければ 'unknown' を混ぜて安全側に倒す。
 */
export async function worktreeAdminHoldsModules(
  cwd: string,
  worktreePath: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<NestedRepositoryAnswer> {
  const commonDir = (
    await runGit(cwd, [...NO_EXEC_CONFIG, 'rev-parse', '--git-common-dir'], env)
  ).trim();
  const admin = realpathOrSelf(path.resolve(cwd, commonDir, 'worktrees'));
  const wanted = realpathOrSelf(worktreePath);
  let ids: string[];
  try {
    ids = fs.readdirSync(admin);
  } catch (err) {
    return saysNothingIsThere(err) ? 'absent' : 'unknown';
  }
  let answer: NestedRepositoryAnswer = 'absent';
  const found: string[] = [];
  let doubt = false;
  for (const id of ids) {
    const back = await readGitdirPointerAnswer(path.join(admin, id));
    // No pointer at all: git cannot have listed this worktree through it.
    // （日本語）ポインタが全く無い: git がこれを通してこのワークツリーを列挙したはずはない。
    if (back === 'missing') continue;
    if (back === 'unreadable') {
      // git may have read this pointer where this will not, so it may be
      // the entry being asked about — and if it holds a repository, that is
      // one this cannot rule out. Held until the scan is over, and set
      // aside only if the worktree's own gitfile names an entry that was
      // read: that is the entry git validates and acts on. Without that —
      // no checkout left, or two entries naming the same path — git picks
      // by directory order, and the unreadable one may be its pick.
      // （日本語）こちらが読まないポインタを git は読んだかもしれないので、問い合わせ対象のエントリで
      // ある可能性がある — そしてそれがリポジトリを持つなら、除外できないリポジトリになる。走査が
      // 終わるまで保留し、ワークツリー自身の gitfile が「読めた」エントリを指している場合にだけ脇に
      // 置く: それが git が検証し操作するエントリだから。それが無い場合 — チェックアウトが残っていない、
      // または 2 つのエントリが同じパスを指す — git はディレクトリ順で選び、読めないものが選ばれる
      // かもしれない。
      if (adminEntryHoldsModules(path.join(admin, id)) !== 'absent') {
        doubt = true;
      }
      continue;
    }
    if (back.at !== wanted) continue;
    found.push(realpathOrSelf(path.join(admin, id)));
    // Any of them may be the one holding it: a first match without `modules`
    // answering for the rest would miss the repository behind it.
    // （日本語）どれがリポジトリを持つエントリでもあり得る: `modules` の無い最初の一致で残りの分まで
    // 答えると、その後ろにあるリポジトリを見逃す。
    answer = weightier(answer, adminEntryHoldsModules(path.join(admin, id)));
    if (answer === 'present') return answer;
  }
  if (!doubt) return answer;
  const own = gitfileTarget(worktreePath);
  return own !== null && found.includes(own)
    ? answer
    : weightier(answer, 'unknown');
}

/**
 * The admin entry `<worktree>/.git` names, or `null` when there is no
 * gitfile this will read. Opened like every pointer here: without following
 * a link or waiting on a FIFO, and never past the bound.
 *
 * 日本語
 * `<worktree>/.git` が指す管理エントリ。読める gitfile が無ければ `null`。ここの他のポインタと同様に
 * 開く: リンクを辿らず、FIFO で待たず、上限を超えて読まない。
 */
function gitfileTarget(worktreePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = openPointerSync(path.join(worktreePath, '.git'));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > GITDIR_POINTER_MAX_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const raw = buffer.toString('utf8', 0, read).replace(/\s+$/, '');
    if (!raw.startsWith('gitdir: ')) return null;
    return realpathOrSelf(
      path.resolve(realpathOrSelf(worktreePath), raw.slice('gitdir: '.length)),
    );
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already gone.
        // （日本語）既に閉じられている（無視してよい）。
      }
    }
  }
}

/**
 * Whether `<at>/.git`, a file, is a gitfile naming a repository.
 *
 * Bounded, symlink-free and non-blocking for the same reason the
 * back-pointer is: the checkout is somewhere a repository can write, and
 * this runs on the daemon's own thread. A FIFO left here would otherwise
 * hold that thread — and so every workspace and every session — until
 * somebody wrote to it.
 *
 * 日本語
 * ファイルである `<at>/.git` が、リポジトリを指す gitfile かどうか。
 *
 * バックポインタと同じ理由で、サイズ上限あり・シンボリックリンクなし・非ブロッキングで読む:
 * チェックアウトはリポジトリが書き込める場所であり、これは daemon 自身のスレッドで動く。ここに FIFO が
 * 置かれていると、誰かが書き込むまでそのスレッドを — したがってすべてのワークスペースとすべての
 * セッションを — 止めてしまう。
 * 【補足】ここでは同期 API（openSync/readSync）を使っているため、ブロックするとイベントループ全体が
 * 止まる。O_NONBLOCK が重要なのはそのため。
 */
function gitfileAnswer(at: string): NestedRepositoryAnswer {
  let fd: number | undefined;
  try {
    fd = openPointerSync(path.join(at, '.git'));
    const stat = fs.fstatSync(fd);
    // A FIFO, a socket: not a repository, and nothing that holds one.
    // （日本語）FIFO やソケット: リポジトリではなく、リポジトリを保持するものでもない。
    if (!stat.isFile()) return 'absent';
    if (stat.size > GITDIR_POINTER_MAX_BYTES) return 'unknown';
    const buffer = Buffer.alloc(stat.size);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, read).startsWith('gitdir: ')
      ? 'present'
      : 'absent';
  } catch (err) {
    return saysNothingIsThere(err) ? 'absent' : 'unknown';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already gone.
        // （日本語）既に閉じられている（無視してよい）。
      }
    }
  }
}

/** Take git's own lock on a worktree, which prune then skips. （ワークツリーに git 自身のロックをかける。prune はロック中のものをスキップする） */
export async function lockGitWorktree(
  cwd: string,
  worktreePath: string,
  reason: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await runGit(
    cwd,
    [
      ...NO_EXEC_CONFIG,
      'worktree',
      'lock',
      '--reason',
      reason,
      '--',
      worktreePath,
    ],
    env,
  );
}

/** Release {@link lockGitWorktree}. （{@link lockGitWorktree} のロックを解除する） */
export async function unlockGitWorktree(
  cwd: string,
  worktreePath: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await runGit(
    cwd,
    [...NO_EXEC_CONFIG, 'worktree', 'unlock', '--', worktreePath],
    env,
  );
}

/**
 * Drop every registration git has already marked prunable.
 *
 * Repository-wide by nature: git offers no per-path form, so this is the last
 * resort for the registrations {@link removeGitWorktree} cannot clear and git
 * has marked prunable. It deletes no files — a directory that outlived its
 * gitfile keeps its contents — and it skips locked worktrees, which git never
 * marks prunable anyway.
 *
 * 日本語
 * git が既に prunable と判定した登録をすべて削除する。
 *
 * 本質的にリポジトリ全体に作用する: git にはパス単位の形が無いので、これは {@link removeGitWorktree} が
 * 片付けられず、git が prunable と判定した登録のための最後の手段。ファイルは削除しない — gitfile より
 * 長く残ったディレクトリは中身を保つ — そしてロック中のワークツリーはスキップする（git はそもそもそれを
 * prunable と判定しない）。
 * 【補足】呼び出し元（packages/cli/src/serve/routes/workspace-git-worktrees.ts の削除ルート）は、
 * 他の prunable なワークツリーを lockGitWorktree() で保護し、dryRunGitWorktreePrune() で「削除されるのが
 * 対象の 1 件だけ」であることを確認してからこれを呼び、最後に unlockGitWorktree() で保護を解除する。
 */
export async function pruneGitWorktrees(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await runGit(cwd, [...NO_EXEC_CONFIG, 'worktree', 'prune'], env);
}
