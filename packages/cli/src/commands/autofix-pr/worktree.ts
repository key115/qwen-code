/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The checks every helper that writes from the autofix worktree makes first.
// autofix の作業ツリーから書き込みを行うすべてのヘルパーが最初に行う確認。

// 【補足】このファイルの役割: autofix-pr の各ヘルパー（sync.ts, push.ts, prepare.ts, cleanup.ts, snapshot.ts,
// status.ts）が作業ツリーで git を実行・書き込みする前に使う、検証と git 実行の共通関数群。
// 背景となる脅威: 修正周期では LLM が PR のコード（信頼できない内容）を作業ツリーで扱う。作業ツリー内の .git や
// サブモジュールの gitfile を書き換えられると、core.fsmonitor などの設定経由で次の git 実行時に任意コマンドが走りうる。
// そのため git に尋ねず、ファイルを直接読んで「元のクローンが管理する Git ディレクトリを指しているか」を確かめる。
// 主な関数: untrustedGitfile / untrustedCheckoutGit / untrustedSubmodules（信頼性検査）、requireWorktree（前提条件の検査）、
// networkGit / networkGitEnv / remoteRef（リモート通信）、hasUncommittedChanges / checkoutHoldsWork / isAncestor（状態の判定）。

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { GIT_TIMEOUT_MS, gitOpt, gitProbe, gitRaw } from '../review/lib/git.js';
import { shellQuotePath } from '../review/lib/shell-quote.js';
import { redirectedAncestor, sanitizedGitEnv } from '../review/lib/worktree.js';
import type { AutofixPrPaths } from './state.js';
import { AutofixPrRefusal } from './refusal.js';

/**
 * Why the worktree's `.git` is not to be trusted, or null. It is a file a
 * round's code can rewrite: pointed at a git directory that code built,
 * every git command in the worktree would read that directory's config, and
 * a `core.fsmonitor` command there runs on the next `git status`. So before
 * any git command in the worktree, the file must name this clone's own
 * admin entry for a worktree, and that entry must point back at it. Read
 * from the files, not asked of git, which would read the config in
 * question; `root` is the genuine clone (its main worktree), whose git is the
 * user's — never a linked worktree the calling round could repoint at a
 * replacement repository, which would vouch for itself.
 */
// 作業ツリーの .git を信頼できない理由、または信頼できるときは null を返す。
// .git は周期のコードが書き換えられるファイルで、そのコードが作った Git ディレクトリを指すようにされると、
// 作業ツリー内のすべての git コマンドがそのディレクトリの設定を読み、そこにある core.fsmonitor のコマンドが次の git status で実行されてしまう。
// そのため作業ツリーで git を実行する前に、元のクローンが管理するその作業ツリー用の項目が指され、項目が同じ作業ツリーを指し返していることを確認する。
// 検査対象の設定を読み込む git に尋ねず、ファイルを直接読む。
// root は利用者の git を含む元のクローンのメイン作業ツリーとし、呼び出し元の周期が別リポジトリへ付け替えられるリンク先の作業ツリー
// （自分で自分を保証してしまう）を信頼の基準にしない。
export function untrustedGitfile(
  worktreePath: string,
  root: string,
): string | null {
  const dotGit = join(worktreePath, '.git');
  let text: string;
  try {
    if (!lstatSync(dotGit).isFile()) {
      return `${dotGit} is not the gitfile of a linked worktree`;
    }
    text = readFileSync(dotGit, 'utf8');
  } catch {
    // None: git walks up, and finds a git directory a round's code may have
    // planted beside the worktree, naming it as its `core.worktree`.
    // .git がない場合、git は親ディレクトリへさかのぼって探索する。周期のコードが作業ツリーの横に
    // 仕込んだ Git ディレクトリが core.worktree でこの作業ツリーを指していれば、それを使ってしまう。
    return `${worktreePath} is not a git worktree: it has no gitfile of its own`;
  }
  // 【補足】ここからの検証手順:
  //   1. gitfile の中身（gitdir: <path>）を git と同じ規則で読み取る。
  //   2. 元のクローンの共通 Git ディレクトリ（--git-common-dir）の worktrees/ 直下にある項目を指しているか確認する。
  //   3. その項目の gitdir ファイルが、逆にこの作業ツリーの .git を指し返しているか確認する（相互参照の一致）。
  // どこかで食い違えば理由の文字列を返し、全部通れば null（＝信頼できる）。
  const pointer = gitfilePointer(text);
  if (typeof pointer !== 'string') return `${dotGit} ${pointer.refused}`;
  const common = gitOpt('-C', root, 'rev-parse', '--git-common-dir');
  if (common === null) return `git cannot find the git directory of ${root}`;
  try {
    const entry = asGitNames(worktreePath, pointer);
    const entries = realpathSync.native(
      join(resolve(root, common), 'worktrees'),
    );
    if (dirname(entry) !== entries) {
      return `${dotGit} points to ${pointer}, not to this clone's own entry for a worktree`;
    }
    const back = readFileSync(join(entry, 'gitdir'), 'utf8').replace(
      /[\r\n]+$/,
      '',
    );
    if (asGitNames(entry, back) !== realpathSync.native(dotGit)) {
      return `${dotGit} points to ${entry}, the entry of another worktree`;
    }
  } catch {
    return `${dotGit} points to ${pointer}, which is not this clone's entry for it`;
  }
  return null;
}

/**
 * Why an in-place watch's checkout — the user's own, which may be the
 * clone's main worktree — is not to be trusted, or null. A linked worktree
 * is judged by `untrustedGitfile` as ever; the main worktree has a `.git`
 * directory instead of a gitfile, and that directory must be this clone's
 * own git directory, compared as the kernel resolves the paths — no git
 * command runs in the checkout, which would read the config in question.
 * `root` is the genuine clone (its main worktree), as for `untrustedGitfile`.
 */
// in-place の監視で利用者自身のチェックアウトを信頼できない理由を返し、問題がなければ null。
// リンクした作業ツリーはこれまでどおり untrustedGitfile で検証する。
// メインの作業ツリーの .git はファイルでなくディレクトリなので、カーネルのパス解決結果でクローン自身の Git ディレクトリと同一と確かめる。
// 検査中の設定を読まないようチェックアウト内で git を実行せず、root は untrustedGitfile と同じく元のクローンのメイン作業ツリーを使う。
export function untrustedCheckoutGit(
  worktreePath: string,
  root: string,
): string | null {
  const dotGit = join(worktreePath, '.git');
  const kind = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!kind) return `${worktreePath} has no .git of its own`;
  if (kind.isFile()) return untrustedGitfile(worktreePath, root);
  if (!kind.isDirectory()) {
    return `${dotGit} is neither a gitfile nor a git directory`;
  }
  const common = gitOpt('-C', root, 'rev-parse', '--git-common-dir');
  if (common === null) return `git cannot find the git directory of ${root}`;
  try {
    if (
      realpathSync.native(dotGit) !== realpathSync.native(resolve(root, common))
    ) {
      return `${dotGit} is not the git directory of this clone`;
    }
  } catch {
    return `${dotGit} names a git directory this check cannot read`;
  }
  return null;
}

/**
 * Why a checked-out submodule of the worktree could hand git a config the
 * tree controls, or null: `git status --ignore-submodules=none` goes into
 * every submodule with that submodule's own config. Each `.git` there must
 * be a gitfile naming a git directory inside the clone's own, where `git
 * submodule` keeps them — one embedded in the submodule, or anywhere else
 * a round's code can write, is not. Call it once `untrustedGitfile` passed:
 * it lists the submodules with git, in the worktree.
 */
// チェックアウト済みサブモジュールが信頼できない設定を git に渡しうる理由を返し、問題がなければ null。
// git status --ignore-submodules=none はサブモジュール自身の設定も読むため、各 .git がクローン側で管理する Git ディレクトリを指す gitfile であることを確認する。
// サブモジュール内に埋め込まれた Git ディレクトリや、その他周期のコードが書き込める場所を指すものは信頼しない。
// サブモジュールの一覧取得は作業ツリーで git を使うので、untrustedGitfile の確認後に呼ぶ。
export function untrustedSubmodules(
  worktreePath: string,
  root: string,
): string | null {
  const common = gitOpt('-C', root, 'rev-parse', '--git-common-dir');
  if (common === null) return `git cannot find the git directory of ${root}`;
  try {
    return untrustedSubmodulesIn(
      worktreePath,
      realpathSync.native(resolve(root, common)),
      0,
    );
  } catch {
    return `the submodules of ${worktreePath} cannot be checked`;
  }
}

/**
 * The path a gitfile names, read as git reads it (setup.c,
 * read_gitfile_gently): the file starts with `gitdir: `, one space, and the
 * path is the rest of it, less the line breaks that end it — spaces and
 * all. Any other reading could pass a path git resolves elsewhere, inside
 * the worktree.
 */
// gitfile が指すパスを git と同じ方法で読む（setup.c の read_gitfile_gently）。
// 冒頭の gitdir: と空白1つを除き、末尾の改行を取り除いた残りが空白を含めてパスになる。
// 異なる解釈をすると、git の実際の解決先と検証対象が食い違う可能性がある。
// 【補足】戻り値はユニオン型 `string | { refused: string }`。呼び出し側は `typeof pointer !== 'string'` という
// 型ガードで分岐し、以降の行では TypeScript が型を自動で絞り込む（Java の instanceof 後のキャストが不要なイメージ）。
function gitfilePointer(text: string): string | { refused: string } {
  if (!text.startsWith('gitdir: ')) {
    return { refused: 'is not a gitfile git reads' };
  }
  const pointer = text.slice('gitdir: '.length).replace(/[\r\n]+$/, '');
  if (pointer === '' || pointer.includes('\0') || /[\r\n]/.test(pointer)) {
    return { refused: 'names no git directory git and this check read alike' };
  }
  return pointer;
}

/**
 * Resolved as the kernel resolves what git hands it: symlinks first, a `..`
 * after the link it follows. A lexical resolve() reads `link/..`
 * differently, so the joined string goes to the native realpath as is.
 */
// git が渡すパスをカーネルと同じ順序で解決する。
// シンボリックリンクが先にたどられ、その後の親参照はリンク先を基準にする。
// 文字列だけの resolve() とは異なるため、結合した文字列をそのままネイティブの realpath に渡す。
function asGitNames(base: string, named: string): string {
  return realpathSync.native(
    isAbsolute(named) ? named : `${base}${sep}${named}`,
  );
}

/** Refuses a path that is not UTF-8, which a lossy read would rename. */
// 途中で文字を失う読み取りによって別の名前にならないよう、UTF-8 でないパスを拒否する。
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Deep enough for any real nesting; deeper is refused, not trusted. */
// 実用上の入れ子に十分な深さを設け、それ以上は信頼せず拒否する。
const MAX_SUBMODULE_DEPTH = 8;

/**
 * Why a checked-out submodule under `dir` could hand git a config the tree
 * controls, or null. Each one's `.git` must be a gitfile naming a git
 * directory inside the clone's own (`common`), where `git submodule` keeps
 * them — never one inside the worktree, which a round's code can build —
 * and so on for the submodules of each.
 */
// dir 配下のチェックアウト済みサブモジュールがツリー内で変更可能な設定を git に渡しうる理由、または問題がなければ null。
// 各 .git は git submodule が元のクローンの common の下に配置した管理ディレクトリを指す gitfile でなければならない。
// 子のサブモジュールにも同じ確認を行う。
function untrustedSubmodulesIn(
  dir: string,
  common: string,
  depth: number,
): string | null {
  // The bytes as git wrote them, however many: a path may hold a CR or an
  // LF, which a line-normalising read would turn into another path, and an
  // index runs past the default 1 MiB of output in a large repository.
  // git が書いたバイト列を長さを問わずそのまま読む。
  // パスに CR や LF を含む場合、改行を正規化すると別のパスに変わる。
  // 大きなリポジトリのインデックスは既定の出力上限1 MiB を超えることもある。
  let listed: string;
  try {
    listed = STRICT_UTF8.decode(gitRaw('-C', dir, 'ls-files', '--stage', '-z'));
  } catch {
    return `git cannot list the files of ${dir} as paths this check reads exactly`;
  }
  for (const record of listed.split('\0')) {
    // `<mode> <object> <stage>\t<path>`; 160000 is a submodule.
    // 形式はモード、オブジェクト、ステージ番号、タブ、パスの順。
    // モード 160000 はサブモジュール。
    if (!record.startsWith('160000 ')) continue;
    const path = record.slice(record.indexOf('\t') + 1);
    const sub = join(dir, path);
    const dotGit = join(sub, '.git');
    const kind = (file: string) => {
      try {
        return lstatSync(file);
      } catch (error) {
        // Absent — not checked out — is the one answer git also skips.
        // git 自身が読み飛ばすのは、チェックアウトされておらず存在しない場合だけ。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    };
    let text: string;
    try {
      const subStat = kind(sub);
      if (subStat === null) continue;
      if (subStat.isSymbolicLink()) {
        return `the submodule ${sub} is a symlink`;
      }
      const gitStat = kind(dotGit);
      if (gitStat === null) continue;
      if (!gitStat.isFile()) {
        return `${dotGit} is not the gitfile of a submodule the clone keeps`;
      }
      text = readFileSync(dotGit, 'utf8');
    } catch {
      return `the submodule ${sub} cannot be read`;
    }
    const pointer = gitfilePointer(text);
    if (typeof pointer !== 'string') return `${dotGit} ${pointer.refused}`;
    let entry: string;
    try {
      entry = asGitNames(sub, pointer);
    } catch {
      return `${dotGit} points to ${pointer}, which does not exist`;
    }
    // 【補足】relative(common, entry) が空文字列・`..` 始まり・絶対パスなら、entry は common の外側（または common 自体）。
    // つまり git submodule が管理する場所ではないので信頼しない。
    const inside = relative(common, entry);
    if (
      inside === '' ||
      inside.startsWith(`..${sep}`) ||
      inside === '..' ||
      isAbsolute(inside)
    ) {
      return `${dotGit} points to ${pointer}, outside the clone's own git directory`;
    }
    if (depth + 1 >= MAX_SUBMODULE_DEPTH) {
      return `the submodules under ${dir} nest too deep to check`;
    }
    const nested = untrustedSubmodulesIn(sub, common, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

/**
 * Throws unless the watch's worktree is a git worktree of its own, at its
 * own path, with the watch's branch checked out. Inside a directory that is
 * not a worktree, git finds the enclosing clone; through a symlink — the
 * worktree's own path or a directory above it, up to `root` — another
 * checkout; on another branch — the user's copy of the PR branch, say — a
 * push would publish that branch's commits and a reset would discard them.
 *
 * `root` is the watch's root worktree, the stop of the symlink walk. `trustRoot`
 * is the genuine clone the gitfile is validated against — the clone's main
 * worktree (`repoRoot()`), the stable identity of the clone, never a linked
 * worktree a round could repoint at a replacement repository. They differ
 * whenever a watch is rooted in a linked worktree, so the trust anchor is a
 * separate parameter, not `root`. This is defense-in-depth against the
 * git-level gitfile rewrite, not a boundary against a round that can write any
 * same-user file (see `anchorStoreRoot` in state.ts).
 *
 * `inPlace` marks the user's own checkout (`prepare --in-place`): the git
 * trust check accepts the clone's main worktree too, and `switchBack` is
 * never honored — a checkout on another branch is the user's to switch back.
 */
// 監視の作業ツリーが所定のパスにある独立した作業ツリーで、監視用ブランチをチェックアウトしていなければ例外にする。
// 作業ツリーでない通常ディレクトリでは git が外側のクローンを見つけ、シンボリックリンク（作業ツリー自身か root までの上位ディレクトリ）
// 経由では別のチェックアウトを操作してしまう。別のブランチ（例: 利用者自身の PR ブランチのコピー）では、
// プッシュがそのブランチのコミットを公開し、リセットがそれを破棄してしまう。
// root はリンクをたどって確認する上限となる監視のルートで、trustRoot は gitfile を検証するための元のクローンのメイン作業ツリー（repoRoot()）。
// リンクした作業ツリーに監視がある場合は両者が異なるので別々に渡す。
// gitfile に関する追加の保護で、同じユーザーのファイルを自由に変更できるコードに対する隔離ではない（state.ts の anchorStoreRoot を参照）。
// inPlace は prepare --in-place で利用者自身のチェックアウトを使うことを表す。
// 元のクローンのメイン作業ツリーも認め、switchBack は行わず、ブランチを戻すかは利用者に任せる。
export function requireWorktree(
  paths: AutofixPrPaths,
  prNumber: number,
  root: string,
  switchBack = false,
  trustRoot: string = root,
  inPlace = false,
): void {
  // 【補足】検査の順序: 存在 → シンボリックリンクでない → 祖先にシンボリックリンクがない → .git の信頼性 →
  // git から見たトップレベルが自分自身 → 監視用ブランチをチェックアウトしている。
  // 信頼性検査（untrusted*）を git コマンド実行より前に置いているのが重要で、順序を入れ替えると悪意ある設定を読んでしまう。
  const worktreePath = paths.worktreePath;
  if (!existsSync(worktreePath)) {
    throw new Error(
      `${worktreePath} does not exist; run \`qwen autofix-pr prepare ${prNumber} --repo <owner>/<repo>\` to recreate it.`,
    );
  }
  if (lstatSync(worktreePath).isSymbolicLink()) {
    throw new Error(`${worktreePath} is a symlink, not the watch's worktree.`);
  }
  const redirected = redirectedAncestor(worktreePath, root);
  if (redirected !== null) {
    throw new Error(
      `${worktreePath} resolves through the symlink ${redirected}; it is not the watch's worktree.`,
    );
  }
  const untrusted = inPlace
    ? untrustedCheckoutGit(worktreePath, trustRoot)
    : untrustedGitfile(worktreePath, trustRoot);
  if (untrusted !== null) {
    throw new Error(
      `${untrusted}: no git command runs in ${worktreePath} until the worktree is checked and removed.`,
    );
  }
  const top = gitOpt('-C', worktreePath, 'rev-parse', '--show-toplevel');
  if (top === null || realpathSync(top) !== realpathSync(worktreePath)) {
    throw new Error(`${worktreePath} is not a git worktree.`);
  }
  const branch = gitOpt('-C', worktreePath, 'symbolic-ref', '-q', 'HEAD');
  // Ending a round may take the worktree back to the watch's branch from
  // one a fix switched to: that branch keeps its commits, and what is not
  // committed is discarded anyway. A merge, rebase or cherry-pick a fix
  // left stopped refuses the switch (a rebase holds HEAD detached), so it is
  // quit first; none of these touches a branch. Never in the user's own
  // checkout (`inPlace`): switching it is the user's to do.
  // 周期の終了時、修正中に別のブランチへ移っていれば監視用のブランチに戻せる。
  // 移動先のコミットはそのブランチに残り、未コミットの変更はどのみち破棄する。
  // 中断したマージ、リベース、cherry-pick が残ると切り替えが拒否され、リベース中は HEAD も分離するため、先にそれらの処理を終了する。
  // ブランチ自体は変更しない。
  // inPlace の利用者のチェックアウトではこの操作をせず、切り替えは利用者に任せる。
  if (branch !== `refs/heads/${paths.branch}` && switchBack && !inPlace) {
    for (const quit of [
      ['merge', '--quit'],
      ['rebase', '--quit'],
      ['cherry-pick', '--quit'],
      ['revert', '--quit'],
      ['am', '--quit'],
    ]) {
      gitProbe('-C', worktreePath, ...quit);
    }
  }
  if (
    branch !== `refs/heads/${paths.branch}` &&
    switchBack &&
    !inPlace &&
    gitOpt(
      '-c',
      'submodule.recurse=false',
      '-C',
      worktreePath,
      'switch',
      '--quiet',
      '--discard-changes',
      paths.branch,
    ) !== null
  ) {
    return;
  }
  if (branch !== `refs/heads/${paths.branch}`) {
    const checkedOut = `${worktreePath} has ${branch ? branch.replace(/^refs\/heads\//, 'branch ') : 'a detached HEAD'} checked out, not ${paths.branch}`;
    // Asked to switch back (`sync --discard`), git refused: the branch is
    // checked out elsewhere, or a lock or a missing branch stops it.
    // Discarding again would only ask the same.
    // sync --discard で監視用ブランチへ戻そうとして git に拒否された。
    // 他の場所でそのブランチを使っているか、ロックやブランチの欠落で処理できない。
    // 再び破棄を選んでも同じことを試すだけ。
    if (switchBack && !inPlace) {
      // The branch checked out in another worktree is the one cause no
      // command of the watch can clear: `cleanup` cannot delete the branch
      // either while that checkout holds it.
      // 別の作業ツリーがそのブランチを使っている状況だけは、監視自身のコマンドで解消できない。
      // 相手が保持する間は cleanup もブランチを削除できない。
      const holder = branchHolder(worktreePath, worktreePath, paths.branch);
      throw new SwitchBackRefused(
        holder
          ? `${checkedOut}, and git could not switch it back: ${paths.branch} is checked out in ${holder.path}${freeing(holder, worktreePath)}; until then neither a round nor \`qwen autofix-pr cleanup ${prNumber}\` can use or remove the branch.`
          : `${checkedOut}, and git could not switch it back; remove the watch with \`qwen autofix-pr cleanup ${prNumber} --force\` and prepare it again.`,
      );
    }
    throw new AutofixPrRefusal(
      'worktree_dirty',
      `${checkedOut}; switch it back before pushing or syncing.`,
    );
  }
}

/** Another worktree of the clone that git counts as having a branch checked
 * out: `main` for the clone's own checkout, which git never removes;
 * `stale` once it is no checkout any more (its directory or its `.git`
 * deleted by hand), which git still counts until the record is pruned. */
// git がブランチの使用元とみなす、同じクローンの別の作業ツリー。
// main は git が削除しない本体のチェックアウト。
// stale はディレクトリまたは .git を手で消したなど、もうチェックアウトではないもの。
// 記録が整理されるまで git は後者も使用中とみなす。
export interface Holder {
  path: string;
  main: boolean;
  stale: boolean;
  locked: boolean;
}

/** A directory's real path; for one that is gone, its parent's real path
 * and its name. */
// ディレクトリの実パス。
// すでに消えていれば親の実パスとその名前を使う。
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

/** A worktree of the clone `cwd` is in, other than `self` (the watch's own,
 * which may be gone), with `branch` checked out; or null. */
// cwd が属するクローン内で、self（監視自身の作業ツリー。
// すでに消えている場合もある）以外に branch をチェックアウトしている作業ツリーを返す。
// なければ null。
export function branchHolder(
  cwd: string,
  self: string,
  branch: string,
): Holder | null {
  // NUL-separated from git 2.36 on, so that a path keeps a newline in it;
  // an older git has only the line form.
  // パス中の改行を保持するため、Git 2.36 以降は NUL 区切りを使う。
  // それより古い git には行単位の形式しかない。
  const z = gitOpt('-C', cwd, 'worktree', 'list', '--porcelain', '-z');
  const out = z ?? gitOpt('-C', cwd, 'worktree', 'list', '--porcelain');
  if (out === null) return null;
  const end = z === null ? '\n' : '\0';
  const own = canonical(self);
  // git lists the main worktree first.
  // git はメインの作業ツリーを最初に列挙する。
  for (const [index, entry] of out.split(end.repeat(2)).entries()) {
    const fields = entry.split(end);
    const value = (name: string) =>
      fields
        .find((field) => field.startsWith(`${name} `))
        ?.slice(name.length + 1);
    const path = value('worktree');
    if (!path || value('branch') !== `refs/heads/${branch}`) continue;
    if (canonical(path) === own) continue;
    return {
      path,
      main: index === 0,
      // What makes git call a record `prunable`, asked here rather than
      // read: git says it only from 2.31 on, and never of a locked record.
      // git が記録を prunable と呼ぶ条件をここで判定する。
      // この表示があるのは Git 2.31 以降で、ロック中の記録には付かないため、出力を読むだけでは分からない。
      stale: !existsSync(join(path, '.git')),
      locked: fields.some((field) => /^locked(?: |$)/.test(field)),
    };
  }
  return null;
}

/** How the user frees the branch `holder` keeps. `git worktree prune`
 * drops a stale record but not a locked one, and `git worktree remove`
 * refuses a locked worktree, one whose `.git` is gone, and the clone's own
 * checkout. Each command runs as printed from any directory: the path in it
 * is quoted, and it names `anchor`, a directory of the clone git has just
 * been run in, to run in. */
// holder が保持するブランチを利用者が解放する方法を示す。
// git worktree prune は古い記録を除くがロック済みのものを残す。
// git worktree remove はロック済み、.git が消えている、またはクローン自身のチェックアウトなら拒否する。
// 表示のままどのディレクトリからでも実行できるよう、パスを引用し、作業場所にはそのクローンで直前に git を実行した anchor を指定する。
// 【補足】戻り値は「…is checked out in <path>」の直後に連結される文の断片（先頭が `. ` や `, `）。
// 呼び出し元は requireWorktree() の SwitchBackRefused メッセージや cleanup.ts など。
export function freeing(
  { path, main, stale, locked }: Holder,
  anchor: string,
): string {
  if (main) return '. Switch that checkout to another branch';
  const git = `git -C ${shellQuotePath(anchor)} worktree`;
  const quoted = shellQuotePath(path);
  const gone =
    'worktree git still records although nothing is checked out there any more';
  const free = stale
    ? `drop its record with \`${git} prune\``
    : `switch that checkout to another branch or remove it (\`${git} remove ${quoted}\`)`;
  if (locked) {
    return `, ${stale ? `a locked ${gone}` : 'which is locked'}. Unlock it (\`${git} unlock ${quoted}\`), then ${free}`;
  }
  return `${stale ? `, a ${gone}` : ''}. ${free[0].toUpperCase()}${free.slice(1)}`;
}

/** `sync --discard` asked to switch the worktree back to the watch's
 * branch, and git refused: the worktree cannot be cleaned. */
// sync --discard が監視用ブランチへ戻すよう要求したが git が拒否したため、作業ツリーを片付けられない。
// 【補足】AutofixPrRefusal（refusal.ts）のサブクラスで、拒否コードは 'failed'。sync.ts の syncLocked() は
// `instanceof SwitchBackRefused` で捕まえ、例外ではなく synced:false の結果として返す。
export class SwitchBackRefused extends AutofixPrRefusal {
  constructor(message: string) {
    super('failed', message);
  }
}

/**
 * What the user's own `git fetch` and `git push` connect and authenticate
 * with — an ssh command, an askpass helper, the global config holding a
 * credential helper — which `sanitizedGitEnv` drops for every other call.
 */
// 利用者自身の git fetch と git push が接続と認証に使うもの。
// SSH コマンド、askpass ヘルパー、認証情報ヘルパーを設定するグローバル設定などがあり、他の呼び出しでは sanitizedGitEnv が除く。
const USER_TRANSPORT_ENV = [
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_CONFIG_GLOBAL',
  'XDG_CONFIG_HOME',
];

/** The environment of a git call that reaches a remote, as the user would. */
// 利用者と同じ方法でリモートに接続する git 呼び出しに渡す環境。
// 【補足】sanitizedGitEnv()（review/lib/worktree.ts）で危険な GIT_* 環境変数を取り除いた上で、
// リモート接続・認証に必要な利用者の設定（USER_TRANSPORT_ENV）だけを戻す。GIT_TERMINAL_PROMPT=0 で
// パスワード入力待ちによるハング（非対話実行で永久に止まること）を防ぐ。
export function networkGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...sanitizedGitEnv(),
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of USER_TRANSPORT_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Runs a git command that reaches a remote; throws when it fails. */
// リモートへ接続する git コマンドを実行し、失敗時は例外を出す。
export function networkGit(args: string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: networkGitEnv(),
  }).trim();
}

/**
 * The commit `ref` names on `target`, from `git ls-remote`: undefined when
 * the remote cannot be read, null when it has no such ref. Only the line of
 * `ref` itself counts: ls-remote matches the tail of a ref name, so asking
 * for `refs/heads/x` also lists `refs/heads/a/refs/heads/x`, which may sort
 * first.
 */
// git ls-remote で target の ref が指すコミットを取得する。
// リモートを読めなければ undefined、読めても参照がなければ null。
// ls-remote は末尾が一致する長い参照も返し、その行が先になることがあるため、指定した ref 自体の行だけを使う。
// 【補足】戻り値は `string | null | undefined` の 3 状態。undefined（読めない）と null（存在しない）を区別し、
// 呼び出し元（push.ts, snapshot.ts, cleanup.ts）が「通信失敗」と「ブランチ削除済み」を別扱いできるようにしている。
export function remoteRef(
  target: string,
  ref: string,
  cwd?: string,
): string | null | undefined {
  let listed: string;
  try {
    listed = networkGit([
      ...(cwd ? ['-C', cwd] : []),
      'ls-remote',
      target,
      ref,
    ]);
  } catch {
    return undefined;
  }
  for (const line of listed.split('\n')) {
    const [sha, name] = line.split('\t');
    if (name === ref && sha) return sha;
  }
  return null;
}

/**
 * Whether a checkout holds work git reports, or null when git cannot read it.
 * The flags override `status.showUntrackedFiles` and submodule `ignore`
 * settings, as this directory's other scans do. Only `.qwen` is the watch's:
 * anything beside its `tmp` directory under there is the user's work. An
 * in-place watch's checkout holds the watch's own files under `.qwen/tmp`,
 * so its dirty checks use this, not `hasUncommittedChanges`.
 */
// チェックアウトに git が検出した変更があるかを返し、git が読めなければ null。
// 他の走査と同じく status.showUntrackedFiles とサブモジュールの ignore 設定を上書きする。
// 監視用の .qwen の下でも tmp 以外は利用者の作業。
// in-place のチェックアウトには監視自身のファイルが .qwen/tmp にあるので、変更確認には hasUncommittedChanges の代わりにこれを使う。
export function checkoutHoldsWork(path: string): boolean | null {
  // -z: porcelain v1 C-quotes a non-ASCII path, and a quoted `.qwen/tmp`
  // watch file would read as the user's work. NUL-delimited records carry
  // the path as git stores it; a rename's old path is its own record and,
  // not starting `??`, still counts as work.
  // -z を使わない porcelain v1 は非 ASCII のパスを C 形式で引用し、引用された .qwen/tmp の監視ファイルを利用者の作業と誤認しうる。
  // NUL 区切りなら git に保存したパスのまま取得できる。
  // 名前変更前のパスは独立したレコードで、?? で始まらないので変更として数える。
  const status = gitOpt(
    '--no-optional-locks',
    '-C',
    path,
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=none',
  );
  if (status === null) return null;
  const records = status.split('\0').filter((record) => record !== '');
  // 【補足】porcelain v1 の各レコードは `XY <path>`（先頭 2 文字が状態、3 文字目が空白）。
  // `??` は未追跡ファイルなので、record.slice(3) がパスになる。
  const onlyWatchDir = (record: string) =>
    record.startsWith('??') && isUnderQwen(record.slice(3));
  if (records.some((record) => !onlyWatchDir(record))) return true;
  if (records.length === 0) return false;
  // Only `.qwen` is untracked: ask what it holds besides the watch's `tmp`.
  // 未追跡なのが .qwen だけなら、その中の監視用 tmp 以外を調べる。
  const userFiles = gitOpt(
    '--no-optional-locks',
    '-C',
    path,
    'ls-files',
    '--others',
    '--exclude-standard',
    '--',
    '.qwen',
    ':(exclude).qwen/tmp',
  );
  if (userFiles === null) return null;
  return userFiles.trim() !== '';
}

/** A porcelain path at or under `.qwen`. */
// porcelain 形式の出力で .qwen 自体またはその配下を指すパス。
function isUnderQwen(file: string): boolean {
  return file === '.qwen' || file.startsWith('.qwen/');
}

/**
 * Whether the worktree has anything uncommitted, untracked files included
 * whatever `status.showUntrackedFiles` says.
 */
// 作業ツリーに未コミットの変更があるか調べる。
// status.showUntrackedFiles の設定にかかわらず、未追跡のファイルも含める。
export function hasUncommittedChanges(worktreePath: string): boolean {
  const status = gitOpt(
    '-C',
    worktreePath,
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignore-submodules=none',
  );
  if (status === null) throw new Error(`git cannot read ${worktreePath}`);
  return status !== '';
}

/**
 * Whether `ancestor` is an ancestor of (or equal to) `descendant`, asked in
 * the worktree. Exit 1 is git's "no"; anything else means it could not tell.
 */
// 作業ツリーで ancestor が descendant の祖先か同じコミットかを調べる。
// git の終了コード1は否定を意味し、他の異常終了では判定できない。
// 【補足】`git merge-base --is-ancestor` の終了コードで判定する。gitProbe は例外を投げず status を返すヘルパー。
// sync.ts の分岐（早送り可能か、履歴が書き換えられたか）の中心となる判定。
export function isAncestor(
  worktreePath: string,
  ancestor: string,
  descendant: string,
): boolean {
  const { status } = gitProbe(
    '-C',
    worktreePath,
    'merge-base',
    '--is-ancestor',
    ancestor,
    descendant,
  );
  if (status === 0) return true;
  if (status === 1) return false;
  throw new Error(
    `git cannot compare ${ancestor.slice(0, 12)} with ${descendant.slice(0, 12)} in ${worktreePath}`,
  );
}
