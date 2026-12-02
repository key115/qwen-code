/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Capture the working tree's diff for a local /review — staged, unstaged, AND
// untracked.
//
// Why the third one is not a nicety: `git diff HEAD` reports changes to files
// git already tracks. A file the user created and has not `git add`ed is in
// neither the index nor HEAD, so it appears in **no** `git diff` output at all.
// The review therefore skipped brand-new files entirely — a new payment path, a
// new auth middleware, the whole file invisible — and when the new file was the
// *only* change, /review reported "no changes to review" and stopped.
//
// The fix must not fix it by staging things. `git add -N` would make untracked
// files show up in `git diff HEAD`, and it would do so by **writing to the
// user's index** — the same class of side effect the mandatory-worktree rule
// exists to prevent. Every new file would silently become a tracked, staged
// path in the user's repo because they asked for a code review. So each
// untracked file is diffed against `/dev/null` with `--no-index`, which touches
// nothing, and the sections are concatenated onto the tracked diff. A unified
// diff is a concatenation of per-file sections; the result parses exactly like
// any other.
//
// 日本語
// ローカルの /review 用に、ワーキングツリーの差分を取得する — ステージ済み、未ステージ、そして未追跡（untracked）も含める。
//
// 3 つ目がおまけではない理由: `git diff HEAD` が報告するのは Git が既に追跡しているファイルの変更だけ。
// ユーザーが作成してまだ `git add` していないファイルはインデックスにも HEAD にも無いので、
// どの `git diff` 出力にも**一切**現れない。そのためレビューは新規ファイルを丸ごと見落としていた —
// 新しい決済処理も、新しい認証ミドルウェアも、ファイル全体が見えない — し、新規ファイルが*唯一の*変更だった場合、
// /review は「レビューする変更はありません」と報告して止まっていた。
//
// ただし、ステージングで解決してはならない。`git add -N` を使えば未追跡ファイルも `git diff HEAD` に出るが、
// それは**ユーザーのインデックスに書き込む**ことで実現される — ワークツリー必須ルールが防ごうとしているのと
// 同じ種類の副作用だ。コードレビューを頼んだだけで、新規ファイルがすべて黙ってユーザーのリポジトリの
// 追跡・ステージ済みパスになってしまう。そこで未追跡ファイルは 1 つずつ `--no-index` で `/dev/null` と比較し
// （何も書き換えない）、その節を追跡済み差分の後ろに連結する。unified diff はファイルごとの節の連結なので、
// 結果は他の差分とまったく同じように解析できる。
//
// 【補足】このファイルの役割: ローカルレビュー（PR ではなく手元の変更）の差分取得。
// - 主な呼び出し元: ../capture-local.ts の captureLocalDiff({ file, includeUntracked }) 呼び出し。
// - 戻り値 LocalDiffCapture には差分本体に加え、レビューできなかったファイル（skipped）と理由を必ず含め、
//   「見ていないのにレビュー済みと扱う」ことを防ぐ。
// - git の呼び出しは ./git.js のラッパー経由。最初の `rev-parse --show-toplevel` と `refExists('HEAD')` 以外は
//   `-C <repoRoot>` を付けてリポジトリルート基準で実行する。

import { lstatSync, statSync, type Stats } from 'node:fs';
import { join, sep } from 'node:path';
import {
  REVIEW_CACHE_DIR,
  RETIRED_REVIEW_LEASE_DIR,
  REVIEW_TMP_DIR,
  REVIEWS_DIR,
  repoRelativeOf,
} from './paths.js';
import { parseDiff, sliceDiffByLines } from './diff-plan.js';
import {
  LITERAL_PATHSPECS,
  NULL_DEVICE,
  PINNED_DIFF_CONFIG,
  PINNED_DIFF_FLAGS,
} from './diff-flags.js';
import {
  git,
  gitRaw,
  gitRawTolerateDiff,
  gitWithInput,
  refExists,
} from './git.js';

/**
 * Untracked files above this size are named but not diffed.
 *
 * An untracked file is whatever the user happened to leave in the tree, and
 * `--exclude-standard` only filters what `.gitignore` covers. A 200 MB core
 * dump, a captured pcap, a vendored tarball that nobody ignored: inlining one
 * into the review diff buys nothing and pushes every real hunk past the chunk
 * planner's budget. They are reported to the caller instead of dropped in
 * silence — a review that quietly skipped a file is the bug this module exists
 * to fix, and re-introducing it one size class up would be a poor trade.
 *
 * 日本語
 * このサイズを超える未追跡ファイルは、名前だけ挙げて差分は取らない。
 *
 * 未追跡ファイルはユーザーがたまたまツリーに残したものなら何でもあり得て、`--exclude-standard` が
 * 除外するのは `.gitignore` で指定されたものだけ。200 MB のコアダンプ、取得した pcap、誰も ignore していない
 * ベンダリング済み tarball などを差分に埋め込んでも得るものはなく、本物のハンクがすべてチャンク計画の予算から
 * 押し出される。こうしたファイルは黙って捨てず呼び出し側に報告する — ファイルを黙って飛ばすレビューこそ
 * このモジュールが直すために存在するバグであり、サイズの大きいもので同じバグを再発させるのは割に合わない。
 */
export const MAX_UNTRACKED_BYTES = 1_000_000;

/**
 * Ceilings on the untracked pass as a whole.
 *
 * `MAX_UNTRACKED_BYTES` bounds any one file; nothing bounded the *set*, and each
 * untracked file costs one synchronous `git` spawn. A working tree whose
 * `.gitignore` does not yet cover `node_modules` — `git init` followed by
 * `npm install`, which is a normal Tuesday — offers tens of thousands of
 * untracked files, and the capture would sit there spawning `git` once per file
 * for minutes before the review began. The old bug made `/review` show nothing;
 * an unbounded fix would make it hang, which is not obviously an improvement.
 *
 * A count this far above any real change (500 new files in one review is already
 * extraordinary; `node_modules` is a hundred times that) means the tree's ignore
 * rules are broken, not that the user wrote a lot of code. So the pass is
 * abandoned wholesale rather than reviewing an arbitrary alphabetical prefix of
 * a build directory — and, being checked before the loop, it costs zero spawns.
 * The user is told, loudly, in the one place that can act on it.
 *
 * 日本語
 * 未追跡ファイル取得処理全体に対する上限。
 *
 * `MAX_UNTRACKED_BYTES` は個々のファイルを制限するが、ファイルの「集合」には上限が無く、未追跡ファイル 1 件ごとに
 * 同期的な `git` プロセス起動が 1 回かかる。`.gitignore` がまだ `node_modules` を含んでいないワーキングツリー
 * （`git init` の直後に `npm install`、というのはごく普通のこと）には数万の未追跡ファイルがあり、取得処理は
 * レビュー開始前に何分も 1 ファイルずつ `git` を起動し続けてしまう。旧バグは `/review` に何も表示させなかったが、
 * 上限なしの修正は `/review` をハングさせるだけで、改善とは言い難い。
 *
 * 実際の変更をはるかに上回る件数（1 回のレビューで新規ファイル 500 件でも異例で、`node_modules` はその 100 倍）は、
 * ユーザーが大量のコードを書いたのではなく、ツリーの ignore 設定が壊れていることを意味する。そのため
 * ビルドディレクトリの任意のアルファベット順先頭部分をレビューするのではなく、この処理を丸ごと諦める —
 * ループの前に判定するので、プロセス起動は 0 回で済む。ユーザーには、対処できる唯一の場所で、はっきりと伝える。
 *
 * 【補足】MAX_UNTRACKED_TOTAL_BYTES は未追跡ファイル差分の合計（および追跡済み差分単体）の上限（10 MB）。
 */
export const MAX_UNTRACKED_FILES = 500;
export const MAX_UNTRACKED_TOTAL_BYTES = 10_000_000;

/** An untracked file the capture did not review, and why. Never dropped mutely. （レビューしなかった未追跡ファイルとその理由。黙って捨てることはしない。） */
export interface SkippedFile {
  path: string;
  /** Size in bytes, or null when the file could not be stat-ed at all. */
  // ファイルサイズ（バイト）。stat すらできなかった場合は null。
  bytes: number | null;
  reason: string;
}

// 【補足】captureLocalDiff() の戻り値。capture-local.ts がこれを使って差分ファイルの保存と
// 「レビューしなかったファイル」の報告を行う。
export interface LocalDiffCapture {
  /** The captured diff: tracked sections first, then untracked ones. */
  // 取得した差分。追跡済みファイルの節が先、未追跡ファイルの節が後。
  diff: Buffer;
  /** Untracked files whose full contents were added to the diff. */
  // 内容全体を差分に追加した未追跡ファイル。
  untracked: string[];
  /** Untracked files that were NOT reviewed. Report every one of them. */
  // レビューしなかった未追跡ファイル。すべて報告すること。
  skipped: SkippedFile[];
  /** True when HEAD does not exist yet (a repo with no commits). */
  // HEAD がまだ存在しない（コミットが 1 つも無いリポジトリ）なら true。
  unbornHead: boolean;
  /** The repo root every path in the capture is relative to. */
  // 取得結果のすべてのパスの基準となるリポジトリルート。
  repoRoot: string;
}

/**
 * The empty tree, in this repository's object format.
 *
 * `git diff <empty-tree>` is what "everything is new" means to git, and it is
 * what an unborn HEAD needs — `git diff HEAD` in a repo with no commits fails
 * outright ("fatal: bad revision 'HEAD'") rather than treating everything as
 * new. The famous `4b825dc…` is the SHA-**1** empty tree and is simply not an
 * object in a SHA-256 repository, so hardcoding it trades one hard failure for
 * a rarer one. Ask git instead; `hash-object` without `-w` computes and writes
 * nothing.
 *
 * 日本語
 * このリポジトリのオブジェクト形式における空ツリー（empty tree）。
 *
 * `git diff <空ツリー>` は Git にとって「すべてが新規」を意味し、HEAD が未生成（unborn）の場合に必要なもの —
 * コミットの無いリポジトリでの `git diff HEAD` は、すべてを新規として扱うのではなく
 * 即座に失敗する（"fatal: bad revision 'HEAD'"）。有名な `4b825dc…` は SHA-1 の空ツリーで、
 * SHA-256 リポジトリには存在しないオブジェクトなので、ハードコードすると 1 つの確実な失敗を
 * より稀な失敗に置き換えるだけ。代わりに Git に尋ねる。`-w` なしの `hash-object` は計算するだけで何も書き込まない。
 */
function emptyTree(repoRoot: string): string {
  // `--stdin` with nothing on it, rather than naming the null device. Git's
  // special-casing of `/dev/null` and `NUL` lives in `diff-no-index.c`'s
  // `get_mode()` — it is on the *diff* code path only. `hash-object` reaches the
  // file through `hash_fd()`, which has no such case, so on Windows it would try
  // to open `NUL` as an ordinary file. An empty stdin needs no device name and
  // no platform branch at all.
  // ヌルデバイスを指定するのではなく、空の `--stdin` を使う。Git が `/dev/null` と `NUL` を特別扱いするのは
  // `diff-no-index.c` の `get_mode()` の中で、*差分*のコード経路だけ。`hash-object` は `hash_fd()` 経由で
  // ファイルを開くがそこには特別扱いが無く、Windows では `NUL` を通常ファイルとして開こうとしてしまう。
  // 空の標準入力ならデバイス名もプラットフォーム分岐も不要。
  return gitWithInput(Buffer.alloc(0), [
    '-C',
    repoRoot,
    'hash-object',
    '-t',
    'tree',
    '--stdin',
  ]);
}

/**
 * Why git will not be able to diff this entry as a file, or null if it will.
 *
 * `ls-files --others` names three kinds of thing — regular files, symlinks, and
 * directories (it silently ignores FIFOs, sockets and device nodes, so those
 * never arrive here). Directories are the problem, and git's `--no-index`
 * decides what an argument *is* from its **resolved** type:
 *
 * - An **embedded git repository** arrives as `nested/`. Git will not recurse
 *   into another repo, so it hands back the directory itself; `--no-index` then
 *   switches to directory-diff semantics and joins the other operand into it
 *   (`error: Could not access 'nested/null'`).
 * - A **symlink to a directory** arrives as a plain name and resolves the same
 *   way, which is why `lstat` alone cannot judge it and this follows the link
 *   before deciding.
 * - A **symlink to a file** is diffable and must pass: git renders the *link
 *   text* at mode 120000. A **dangling** symlink is diffable for the same reason
 *   — the link text does not depend on the target existing — and it is worth
 *   reviewing precisely *because* it points nowhere, so a failed `stat` here
 *   means "let git have it", not "skip".
 *
 * Anything unforeseen still fails closed: git either errors or produces nothing,
 * and the caller records it as unreviewed rather than as reviewed.
 *
 * 日本語
 * Git がこのエントリをファイルとして差分化できない理由を返す。できるなら null。
 *
 * `ls-files --others` が挙げるのは 3 種類 — 通常ファイル、シンボリックリンク、ディレクトリ
 * （FIFO、ソケット、デバイスノードは黙って無視されるので、ここには来ない）。問題はディレクトリで、
 * Git の `--no-index` は引数が何であるかを**解決後の**種類で判断する:
 *
 * - **埋め込まれた Git リポジトリ**は `nested/` として届く。Git は別リポジトリの中へは再帰しないので
 *   ディレクトリ自体を返し、`--no-index` はディレクトリ差分の意味論に切り替わって、もう一方のオペランドを
 *   そのディレクトリに連結してしまう（`error: Could not access 'nested/null'`）。
 * - **ディレクトリへのシンボリックリンク**は普通の名前として届き、同じように解決される。そのため `lstat` だけでは
 *   判断できず、ここではリンクをたどってから判断する。
 * - **ファイルへのシンボリックリンク**は差分化でき、通す必要がある。Git は*リンク文字列*をモード 120000 で
 *   描画する。**リンク切れ（dangling）**のシンボリックリンクも同じ理由で差分化できる — リンク文字列は
 *   リンク先の存在に依存しない — し、どこも指していない*からこそ*レビューする価値がある。よって
 *   ここで `stat` が失敗したら「スキップ」ではなく「Git に任せる」を意味する。
 *
 * 想定外のものは依然として失敗側に倒れる: Git がエラーを返すか何も出力しないので、
 * 呼び出し側はそれをレビュー済みではなく未レビューとして記録する。
 */
function describeUndiffable(abs: string, st: Stats): string | null {
  if (st.isDirectory()) {
    return (
      'is a directory (an embedded git repository, most likely) — git cannot ' +
      'diff it as a file'
    );
  }
  if (st.isSymbolicLink()) {
    try {
      return statSync(abs).isDirectory()
        ? 'is a symlink to a directory — git cannot diff it as a file'
        : null;
    } catch {
      return null; // Dangling. Git diffs the link text; let it. （リンク切れ。Git はリンク文字列を差分化するので任せる。）
    }
  }
  return null;
}

/**
 * Turn a user-supplied `--file` into a pathspec git will read as **this one
 * file**, from the repo root.
 *
 * Two things are wrong with passing it through untouched.
 *
 * It is relative to where the *user* typed it, and every git call below runs
 * with `-C <repoRoot>`. `qwen review capture-local --file src/foo.ts` from
 * `packages/cli` would therefore look for `<repo>/src/foo.ts` — a different
 * file, usually a nonexistent one — and report no changes.
 *
 * And `--` ends option parsing without disabling **pathspec magic**. A filename
 * is not a pathspec: `a[bc].ts` is a *glob*, and asking git to diff it returns
 * `ab.ts` and `ac.ts` as well, so a review scoped to one file silently reviews
 * others. `--literal-pathspecs` (applied at every call site below) turns the
 * whole argument back into a plain name.
 *
 * 日本語
 * ユーザーが指定した `--file` を、リポジトリルートから見た**この 1 ファイル**として Git が読む
 * パス指定（pathspec）に変換する。
 *
 * そのまま渡すと 2 つの問題がある。
 *
 * まず、それは*ユーザー*が入力した場所からの相対パスだが、下の Git 呼び出しはすべて `-C <repoRoot>` で実行される。
 * `packages/cli` で `qwen review capture-local --file src/foo.ts` とすると `<repo>/src/foo.ts`
 * （別のファイルで、たいてい存在しない）を探し、変更なしと報告してしまう。
 *
 * 次に、`--` はオプション解析を終わらせるが、**pathspec マジック**は無効にしない。ファイル名は pathspec ではない:
 * `a[bc].ts` は *glob* であり、これの差分を求めると `ab.ts` と `ac.ts` も返るので、1 ファイルに絞った
 * レビューが黙って他のファイルまでレビューしてしまう。`--literal-pathspecs`（下のすべての呼び出し箇所で付与）が
 * 引数全体を普通の名前に戻す。
 */
function toRepoPathspec(repoRoot: string, file: string): string {
  // `resolve` does not follow symlinks, but `rev-parse --show-toplevel` returns
  // the canonical root — on macOS `/tmp` is a symlink to `/private/tmp`, so a
  // `--file` given under `/tmp` relativises against a root that shares no prefix
  // with it and the containment check below rejects a file that is plainly
  // inside the repo. Canonicalise both sides before comparing. `realpathSync`
  // throws on a path that does not exist yet, which a `--file` may legitimately
  // be (a brand-new untracked file is exactly this feature's subject), so fall
  // back to the non-canonical form rather than failing the review.
  // Canonicalisation and the segment-aware escape check live in
  // `repoRelativeOf` because `qwen review run` pins the artifact name it polls
  // for from the same answer; a second derivation here is how the two spellings
  // drifted before.
  //
  // 日本語
  // `resolve` はシンボリックリンクをたどらないが、`rev-parse --show-toplevel` は正規化されたルートを返す —
  // macOS では `/tmp` は `/private/tmp` へのシンボリックリンクなので、`/tmp` 配下で指定された `--file` は
  // 共通の接頭辞を持たないルートに対して相対化され、下の包含チェックが明らかにリポジトリ内のファイルを拒否してしまう。
  // 比較前に両側を正規化する。`realpathSync` はまだ存在しないパスで例外を投げるが、`--file` は正当に
  // そうであり得る（まさに新規の未追跡ファイルがこの機能の対象）ので、レビューを失敗させずに非正規形へフォールバックする。
  // 正規化と要素単位の脱出チェックは `repoRelativeOf` にある。`qwen review run` がポーリングする成果物名を
  // 同じ結果から決めているためで、ここで別に導出すると、以前のように 2 つの綴りがずれていく。
  const { rel, abs, escapes } = repoRelativeOf(repoRoot, file);
  if (escapes) {
    throw new Error(
      `--file ${file} resolves to ${abs}, which is outside the repository ` +
        `at ${repoRoot}.`,
    );
  }
  // git speaks forward slashes even on Windows.
  // Git は Windows でもスラッシュ区切りを使う。
  return rel.split(sep).join('/');
}

/**
 * True when git rendered this file as a binary blob rather than as text.
 *
 * `Binary files /dev/null and b/logo.png differ` — that is the entire body. The
 * section parses, and it contains nothing to review.
 *
 * 日本語
 * Git がこのファイルをテキストではなくバイナリとして描画したなら true。
 *
 * `Binary files /dev/null and b/logo.png differ` — これが本文のすべて。節としては解析できるが、
 * レビューできる内容は何も含まれない。
 */
export function isBinarySection(section: Buffer): boolean {
  // Both halves of the old test were wrong, in opposite directions.
  //
  // It read only the first 4096 bytes, on the theory that a binary section is
  // short. Its *header* is short; the path in that header is not bounded, and a
  // Linux path can run to 4096 bytes on its own. Push git's marker past the
  // window and the file reads as text — which certifies unreadable bytes as
  // reviewed, the exact lie this function was added to stop.
  //
  // And it looked for `GIT binary patch` as a substring anywhere. That is a
  // sentence, and sentences appear in prose: a Markdown file with the line
  // `+GIT binary patch is a format git uses` was classified binary and thrown
  // away. Git writes both markers as whole records at the start of a line, so
  // match them there. The section is bounded by the per-file cap, so scanning it
  // is not the expense the window was avoiding.
  //
  // 日本語
  // 以前の判定は 2 つの部分がどちらも、逆方向に間違っていた。
  //
  // バイナリの節は短いという前提で、先頭 4096 バイトしか読んでいなかった。短いのは*ヘッダー*だけで、
  // ヘッダー中のパスに上限は無く、Linux のパスはそれ単体で 4096 バイトに達し得る。Git のマーカーが
  // その窓の外に押し出されるとファイルはテキストと判定され、読めないバイト列をレビュー済みと認定してしまう —
  // この関数がまさに止めるために追加された嘘そのもの。
  //
  // また `GIT binary patch` をどこかに含む部分文字列として探していた。これは文であり、文は散文中にも現れる:
  // `+GIT binary patch is a format git uses` という行を含む Markdown ファイルがバイナリと判定され捨てられた。
  // Git は両方のマーカーを行頭からの完全なレコードとして書くので、そこで照合する。節はファイルごとの上限で
  // 制限されているので、全体を走査しても窓で避けようとしていたほどのコストにはならない。
  // 【補足】正規表現の `m` フラグ（multiline）で `^`/`$` が各行の先頭・末尾に一致する。
  return /^(Binary files .* differ|GIT binary patch)$/m.test(
    section.toString('utf8'),
  );
}

/** Repo-root-relative paths of untracked, non-ignored files. （リポジトリルート基準の、ignore されていない未追跡ファイルのパス一覧。） */
function listUntracked(
  repoRoot: string,
  pathspec?: string,
  excludeStandard = true,
): string[] {
  const args = [
    '-C',
    repoRoot,
    LITERAL_PATHSPECS,
    'ls-files',
    '--others',
    // Deliberately named plumbing wins over ignore rules — repos ordinarily
    // ignore `.qwen/` (this repo's own `.gitignore` does), and exclusion
    // applies to an explicitly pathspec-NAMED file too, so with the flag the
    // named file never reached the filter at all and the round reported
    // clean over the one file it was asked about.
    // 日本語: 明示的に指定されたレビュー用の内部ファイル（plumbing）は ignore 規則より優先する —
    // リポジトリは普通 `.qwen/` を ignore している（このリポジトリの `.gitignore` もそう）が、除外は pathspec で
    // 名指しされたファイルにも適用されるため、このフラグ付きでは名指ししたファイルがフィルタに届かず、
    // 頼まれた唯一のファイルについてラウンドが「変更なし」と報告していた。
    // 【補足】`...(cond ? [a] : [])` はスプレッド構文で、条件が真のときだけ配列要素を追加する定番の書き方。
    ...(excludeStandard ? ['--exclude-standard'] : []),
    '--full-name',
    '-z',
  ];
  // `--` separates paths from options, so a file named `--cached` cannot be
  // read as a flag. It does not stop git reading the name as a glob; that is
  // what `--literal-pathspecs` above is for.
  // `--` はパスとオプションを区切るので、`--cached` という名前のファイルがフラグとして解釈されることはない。
  // ただし名前が glob として読まれるのは防げない。それを防ぐのが上の `--literal-pathspecs`。
  if (pathspec) args.push('--', pathspec);
  const out = gitRaw(...args).toString('utf8');
  // `-z` because a filename may legally contain a newline. Splitting on '\n'
  // would turn one such file into two nonexistent ones.
  // ファイル名には改行を含めることが正当にできるので `-z`（NUL 区切り）を使う。
  // '\n' で分割すると、そうしたファイル 1 つが存在しない 2 つのファイルになってしまう。
  return out.split('\0').filter((p) => p !== '');
}

/**
 * Diff one untracked file against `/dev/null`.
 *
 * Runs from the repo root with a root-relative path, so the `+++ b/<path>`
 * header git writes matches what `git diff HEAD --no-relative` writes for
 * tracked files. Without that, a capture started from a subdirectory would
 * label tracked files from the repo root and untracked ones from the cwd, and
 * two names for one directory tree is how an anchor stops matching.
 *
 * 日本語
 * 1 つの未追跡ファイルを `/dev/null` と比較して差分を取る。
 *
 * リポジトリルートからルート相対パスで実行するので、Git が書く `+++ b/<path>` ヘッダーは、
 * 追跡済みファイルに対して `git diff HEAD --no-relative` が書くものと一致する。そうしないと、
 * サブディレクトリから開始した取得では追跡済みファイルはルート基準、未追跡ファイルはカレントディレクトリ基準で
 * 名前が付き、1 つのディレクトリツリーに 2 つの名前ができて、アンカーが一致しなくなる。
 * 【補足】gitRawTolerateDiff は「差分あり」を示す終了コード 1 を、標準出力が空でない場合に限り失敗扱いしない
 * git 呼び出し（./git.ts）。出力なしの終了コード 1 は例外のままで、呼び出し側が未レビューとして記録する。
 */
function diffUntracked(repoRoot: string, path: string): Buffer {
  return gitRawTolerateDiff(
    '-C',
    repoRoot,
    LITERAL_PATHSPECS,
    ...PINNED_DIFF_CONFIG,
    'diff',
    '--no-index',
    ...PINNED_DIFF_FLAGS,
    '--',
    NULL_DEVICE,
    path,
  );
}

/**
 * Capture staged + unstaged + untracked changes as one unified diff.
 *
 * `file` scopes the capture to a single path (a `/review <file-path>` target).
 * Nothing here writes to the index, the worktree, or any ref.
 *
 * 日本語
 * ステージ済み + 未ステージ + 未追跡の変更を 1 つの unified diff として取得する。
 *
 * `file` は取得を 1 つのパス（`/review <file-path>` の対象）に限定する。
 * ここでは インデックス、ワークツリー、ref のいずれにも書き込まない。
 * 【補足】【注意: 実装との差異】この JSDoc は本来 captureLocalDiff() の説明だが、間に isReviewPlumbing 用の
 * JSDoc と定数・関数が挟まっているため、位置上は REVIEW_PLUMBING の前にある。
 */
/**
 * Is this repo-relative path the review's own plumbing?
 *
 * Segment-exact at ANY depth, not anchored to the cwd. The `paths.ts`
 * constants are cwd-relative for every invocation, so a round started from
 * `sub/` writes `sub/.qwen/…` — which a filter built from THIS invocation's
 * cwd does not match. A repo that does not ignore `.qwen` then lets the next
 * root-invoked round capture the previous round's cache, reports, and args
 * record as the user's untracked work, and the cache changes every round by
 * construction, so an incremental round could never again report "no
 * changes". Matching the segment wherever it sits closes both directions with
 * no dependence on where either round ran.
 *
 * Segment-exact matters for the same reason `toRepoPathspec` records: a
 * directory named `.qwen-notes` or `tmpfiles` is the user's, not ours.
 *
 * Built from the constants rather than spelled out beside them: the lease
 * directory moved once already — out of `.qwen/tmp`, which the review sandbox
 * mounts read-write — and a hand-written alternation stayed behind, so a
 * checkout holding a lease captured that churned lease JSON as the user's
 * untracked change, and an incremental round could never again report "no
 * changes". `sep` becomes `/` because git spells every path with forward
 * slashes on every platform, which is the spelling `repoRelPath` arrives in.
 *
 * 日本語
 * このリポジトリ相対パスはレビュー自身の内部ファイル（plumbing）か?
 *
 * カレントディレクトリに固定せず、*任意の深さ*で要素単位に完全一致させる。`paths.ts` の定数は
 * 毎回の起動でカレントディレクトリ相対なので、`sub/` から開始したラウンドは `sub/.qwen/…` に書き込み、
 * *今回の*起動のカレントディレクトリから作ったフィルタには一致しない。すると `.qwen` を ignore していない
 * リポジトリでは、次にルートから起動したラウンドが前回のキャッシュ、レポート、引数記録をユーザーの
 * 未追跡作業として取り込んでしまい、キャッシュは構造上毎ラウンド変わるので、増分ラウンドは二度と
 * 「変更なし」と報告できなくなる。要素がどこにあっても一致させれば、どちらのラウンドがどこで実行されたかに
 * 依存せず両方向を塞げる。
 *
 * 要素単位の完全一致が重要なのは `toRepoPathspec` に記した理由と同じ: `.qwen-notes` や `tmpfiles` という
 * ディレクトリはユーザーのもので、こちらのものではない。
 *
 * 横に書き出すのではなく定数から組み立てている: リースのディレクトリは一度移動した（レビューの
 * サンドボックスが読み書き可能でマウントする `.qwen/tmp` の外へ）のに、手書きの選択肢（alternation）は
 * 取り残され、リースを持つチェックアウトでは頻繁に変わるリース JSON をユーザーの未追跡変更として取り込み、
 * 増分ラウンドが二度と「変更なし」と報告できなくなった。`sep` を `/` にするのは、Git がどのプラットフォームでも
 * パスをスラッシュで綴り、`repoRelPath` もその綴りで届くため。
 * 【補足】`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')` は正規表現の特殊文字をエスケープする定番処理
 * （ディレクトリ名中の `.` などを文字どおりに一致させる）。
 */
const REVIEW_PLUMBING = new RegExp(
  `(?:^|/)(?:${[
    REVIEW_TMP_DIR,
    REVIEW_CACHE_DIR,
    REVIEWS_DIR,
    RETIRED_REVIEW_LEASE_DIR,
  ]
    .map((dir) =>
      dir
        .split(sep)
        .join('/')
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('|')})(?:/|$)`,
);

export function isReviewPlumbing(repoRelPath: string): boolean {
  return REVIEW_PLUMBING.test(repoRelPath);
}

/**
 * The tracked diff with the review's own plumbing sections removed.
 *
 * Ignore rules never apply to TRACKED files, so a repo that once committed
 * its `.qwen` plumbing gets the cache back in `git diff HEAD` every round —
 * and Step 8 rewrites that cache after every clean round, so the section is
 * there by construction. The round then reviews its own ledger JSON, and
 * `changedSince` can never empty: the incremental loop can never report "no
 * changes". Exactly the pathology the untracked filter beside this exists to
 * prevent, on the half it could not reach.
 *
 * The exemption is a NAMED plumbing pathspec, file- or directory-shaped:
 * `/review .qwen/reviews/saved.md` is a deliberate request for exactly the
 * section this drop exists to remove, so whatever came back stays. A
 * NON-plumbing pathspec still drops: a directory target carries every
 * tracked section beneath it, and "whatever came back is what the user
 * asked for" is only true of file-shaped names — a repo that committed its
 * own plumbing would otherwise review its ledger JSON as user content under
 * a `sub/` target, and its every-round churn would keep `changedSince` from
 * ever emptying. This matches the untracked filter beside this, which drops
 * plumbing descendants of a directory target the same way.
 *
 * 日本語
 * レビュー自身の内部ファイルの節を取り除いた追跡済み差分。
 *
 * ignore 規則は追跡済みファイルには決して適用されないので、かつて `.qwen` の内部ファイルをコミットした
 * リポジトリでは、毎ラウンド `git diff HEAD` にキャッシュが戻ってくる — しかも Step 8 がクリーンなラウンドの
 * たびにキャッシュを書き換えるので、その節は構造上必ず存在する。するとラウンドは自身の台帳 JSON を
 * レビューし、`changedSince` は決して空にならず、増分ループは「変更なし」と報告できない。隣の未追跡フィルタが
 * 防ごうとしている病理そのものが、そのフィルタの届かない半分で起きる。
 *
 * 例外は、内部ファイルを*名指しした* pathspec（ファイル形でもディレクトリ形でも）: `/review .qwen/reviews/saved.md`
 * は、この除去が取り除こうとする節そのものを意図的に要求しているので、返ってきたものはそのまま残す。
 * 内部ファイル以外の pathspec では引き続き除去する: ディレクトリ対象はその配下の追跡済みの節をすべて含み、
 * 「返ってきたものがユーザーの要求したもの」が成り立つのはファイル形の名前だけ — そうしないと、内部ファイルを
 * コミットしたリポジトリでは `sub/` 対象の下で台帳 JSON をユーザーの内容としてレビューし、毎ラウンドの変化で
 * `changedSince` が空にならない。これは隣の未追跡フィルタがディレクトリ対象配下の内部ファイルを同様に
 * 除去するのと揃えてある。
 */
function dropPlumbingSections(diff: Buffer, pathspec?: string): Buffer {
  if (diff.length === 0) return diff;
  if (pathspec !== undefined && isReviewPlumbing(pathspec)) return diff;
  // The cap gate runs BEFORE any decode: an over-cap tracked diff is
  // rejected by the caller whole, never inlined, so parsing it first made
  // the pathological case this gate exists for pay the cost it avoids —
  // and near `gitRaw`'s 512 MiB ceiling an all-ASCII diff decodes past
  // Node's maximum string length, so the decode throws instead of
  // producing the caller's graceful skip record. The one semantic delta,
  // accepted: a diff whose plumbing DROP would have shrunk it under the
  // cap is rejected whole rather than rescued — an 11 MB diff is the cap's
  // pathology whatever it is made of, and the skip record says so.
  //
  // 日本語
  // 上限チェックはデコードより前に行う: 上限超過の追跡済み差分は呼び出し側で丸ごと拒否され埋め込まれないので、
  // 先に解析すると、このチェックが対象とする病的なケースに、まさに避けたいコストを払わせることになる —
  // しかも `gitRaw` の 512 MiB 上限付近では、ASCII のみの差分でもデコード結果が Node の最大文字列長を超え、
  // 呼び出し側の穏当なスキップ記録ではなく例外になる。受け入れた唯一の意味上の違い: 内部ファイルの節を
  // 除去すれば上限を下回ったはずの差分も、救済されず丸ごと拒否される — 11 MB の差分は中身が何であれ
  // 上限が想定する病理であり、スキップ記録がそれを伝える。
  if (diff.length > MAX_UNTRACKED_TOTAL_BYTES) return diff;
  const files = parseDiff(diff.toString('utf8')).files;
  if (!files.some((f) => isReviewPlumbing(f.path))) return diff;
  return sliceDiffByLines(
    diff,
    files
      .filter((f) => !isReviewPlumbing(f.path))
      .map((f) => ({ startLine: f.diffStart, endLine: f.diffEnd })),
  );
}

// 【補足】ローカル差分取得の本体（../capture-local.ts から呼ばれる）。処理の流れ:
// 1. `git rev-parse --show-toplevel` でリポジトリルートを求める。
// 2. HEAD が無ければ空ツリーを比較の基準にする。
// 3. `git diff <base>` で追跡済みの変更（ステージ済み + 未ステージ）を取得し、内部ファイルの節を除く。
// 4. includeUntracked なら未追跡ファイルを 1 つずつ `/dev/null` と比較し、サイズ・種類・バイナリ判定で
//    除外したものは skipped に理由付きで記録する。
// 5. 追跡済み → 未追跡の順に連結した差分を返す。
// 引数 opts は分割代入で受け取り、includeUntracked は省略時 true（デフォルト値付き分割代入）。
export function captureLocalDiff(opts: {
  file?: string;
  includeUntracked?: boolean;
}): LocalDiffCapture {
  const { file, includeUntracked = true } = opts;
  // The launch directory is judged by `lib/git`'s wrappers, so the `rev-parse`
  // below refuses before `git diff` can refresh the index through a planted
  // pointer. No second gate here: a duplicate whose only contribution is a
  // nicer message is one more thing to keep in step with the real one.
  //
  // Everything below runs against the repo *root*, not the process's cwd. A
  // capture started from a subdirectory must still see the whole working tree —
  // and, more subtly, must label its files the same way `git diff --no-relative`
  // does, or the tracked and untracked halves of one diff would name the same
  // directory tree two different ways.
  //
  // 日本語
  // 起動ディレクトリの安全性は `lib/git` のラッパーが判定するので、下の `rev-parse` は、`git diff` が
  // 仕込まれたポインタ経由でインデックスを更新する前に拒否する。ここに 2 つ目の関門は置かない:
  // メッセージが少し親切になるだけの重複は、本物と歩調を合わせ続けるべきものを 1 つ増やすだけ。
  //
  // 以下はすべてプロセスのカレントディレクトリではなくリポジトリ*ルート*に対して実行する。サブディレクトリから
  // 開始した取得でもワーキングツリー全体を見る必要があり、さらに微妙な点として、ファイル名の付け方を
  // `git diff --no-relative` と揃えないと、1 つの差分の追跡済み部分と未追跡部分が同じディレクトリツリーを
  // 2 通りの名前で呼ぶことになる。
  const repoRoot = git('rev-parse', '--show-toplevel');

  // A repo with no commits has no HEAD to diff against, and `git diff HEAD`
  // there fails outright ("fatal: bad revision 'HEAD'") rather than treating
  // everything as new. Diff against the empty tree instead, which is what
  // "everything is new" means to git.
  // コミットの無いリポジトリには比較対象の HEAD が無く、そこでの `git diff HEAD` はすべてを新規として扱わず
  // 即座に失敗する（"fatal: bad revision 'HEAD'"）。代わりに、Git にとって「すべてが新規」を意味する空ツリーと比較する。
  const unbornHead = !refExists('HEAD');
  const base = unbornHead ? emptyTree(repoRoot) : 'HEAD';

  // The user typed `--file` relative to *their* directory; every git call here
  // runs with `-C <repoRoot>`. Re-base it, and strip it of pathspec magic.
  // ユーザーは `--file` を*自分の*ディレクトリ基準で入力したが、ここの Git 呼び出しはすべて `-C <repoRoot>` で動く。
  // 基準を付け替え、pathspec マジックも取り除く。
  const pathspec = file ? toRepoPathspec(repoRoot, file) : undefined;
  // The user NAMED a plumbing path — a file or a directory under
  // `.qwen/tmp|review-cache|reviews` — when reviewing it is the point. Both
  // halves of the capture key on this one predicate so they cannot disagree:
  // the tracked drop keeps its sections, and the untracked filter lists its
  // files even when ignore rules cover them.
  // 日本語: ユーザーが内部ファイルのパス（`.qwen/tmp|review-cache|reviews` 配下のファイルやディレクトリ）を
  // *名指しした*なら、それをレビューすることが目的。取得の両半分がこの 1 つの判定を使うので食い違わない:
  // 追跡済み側の除去はその節を残し、未追跡側のフィルタは ignore 規則に該当してもそのファイルを列挙する。
  const namedPlumbing = pathspec !== undefined && isReviewPlumbing(pathspec);

  // `git diff HEAD` is what covers the whole tracked scope: a bare `git diff`
  // omits staged changes.
  // 追跡済みの範囲全体を扱うのは `git diff HEAD`。引数なしの `git diff` はステージ済みの変更を含まない。
  const trackedArgs = [
    '-C',
    repoRoot,
    LITERAL_PATHSPECS,
    ...PINNED_DIFF_CONFIG,
    'diff',
    ...PINNED_DIFF_FLAGS,
    base,
  ];
  if (pathspec) trackedArgs.push('--', pathspec);
  const trackedDiff = dropPlumbingSections(gitRaw(...trackedArgs), pathspec);

  const untracked: string[] = [];
  const skipped: SkippedFile[] = [];

  // The aggregate budget covered only untracked files; the tracked diff could
  // still grow to `gitRaw`'s 512 MiB buffer and then be concatenated, decoded,
  // and re-split by the planner. A tracked diff over the whole-capture cap is
  // itself the pathology the cap exists for — a generated file committed, a
  // vendored tree staged — so it is reported, not inlined.
  //
  // 日本語
  // 合計の予算は未追跡ファイルしか対象にしておらず、追跡済み差分は `gitRaw` の 512 MiB バッファまで膨らんでから
  // 連結・デコードされ、計画処理で再分割され得た。取得全体の上限を超える追跡済み差分は、それ自体がこの上限の
  // 想定する病理（生成ファイルのコミット、ベンダリングしたツリーのステージ）なので、埋め込まずに報告する。
  const parts: Buffer[] = [];
  if (trackedDiff.length > MAX_UNTRACKED_TOTAL_BYTES) {
    skipped.push({
      path: 'tracked changes',
      bytes: trackedDiff.length,
      reason:
        `the tracked diff is ${Math.round(trackedDiff.length / 1_000_000)} MB, ` +
        `over the ${Math.round(MAX_UNTRACKED_TOTAL_BYTES / 1_000_000)} MB ` +
        `capture cap — review it in smaller commits`,
    });
  } else {
    parts.push(trackedDiff);
  }

  if (includeUntracked) {
    // The review writes its own plumbing before and after this capture runs:
    // scratch files under `.qwen/tmp` (the args record, the diff, the plan),
    // the persistent incremental cache under `.qwen/review-cache` (rewritten
    // by Step 8 after every clean round), and per-round artifacts under
    // `.qwen/reviews`. In a repo that does not ignore `.qwen`, `ls-files
    // --others` lists all of them as the user's untracked work — and the
    // cache is worse than noise: hashed into its own next-round candidate it
    // changes every round by construction, so an incremental round could
    // never again report "no changes". None of it is ever the change under
    // review; drop it.
    //
    // …unless the user NAMED plumbing. An explicit `--file` under
    // `.qwen/reviews` is a deliberate request to review it — round notes, a
    // saved report — and dropping it here left the round claiming "the
    // working tree is clean, 0 chunks" over the one file it was asked about,
    // with no `Not reviewed` record: mute, which this module's `SkippedFile`
    // contract forbids. A NAMED plumbing path exempts itself and — for a
    // directory-shaped target — its children; everything else under the
    // plumbing directories is still dropped, exactly as the tracked half
    // drops plumbing sections under a non-plumbing directory target.
    //
    // 日本語
    // レビューはこの取得の前後に自分の内部ファイルを書き込む: `.qwen/tmp` 配下の作業ファイル（引数記録、差分、計画）、
    // `.qwen/review-cache` 配下の永続的な増分キャッシュ（クリーンなラウンドごとに Step 8 が書き換える）、
    // `.qwen/reviews` 配下のラウンドごとの成果物。`.qwen` を ignore していないリポジトリでは
    // `ls-files --others` がこれらすべてをユーザーの未追跡作業として列挙する — そしてキャッシュは雑音以上に悪い:
    // 次ラウンドの候補のハッシュに自身が含まれるので構造上毎ラウンド変わり、増分ラウンドは二度と「変更なし」と
    // 報告できなくなる。どれもレビュー対象の変更ではないので除去する。
    //
    // …ただしユーザーが内部ファイルを*名指しした*場合は除く。`.qwen/reviews` 配下を明示した `--file` は、
    // それ（ラウンドのメモ、保存したレポート）をレビューしたいという意図的な要求で、ここで除去すると、頼まれた
    // 唯一のファイルについて「ワーキングツリーはクリーン、0 チャンク」と主張し、`Not reviewed` 記録も残らなかった:
    // このモジュールの `SkippedFile` 契約が禁じる「黙って捨てる」状態。名指しした内部ファイルのパスはそれ自身と、
    // ディレクトリ形の対象ならその子孫を除外対象から外す。内部ディレクトリ配下のそれ以外は引き続き除去し、
    // 追跡済み側が内部ファイル以外のディレクトリ対象の下で内部ファイルの節を除去するのとまったく同じ扱いになる。
    const candidates = listUntracked(repoRoot, pathspec, !namedPlumbing).filter(
      (p) => namedPlumbing || !isReviewPlumbing(p),
    );

    if (candidates.length > MAX_UNTRACKED_FILES) {
      // Checked before the loop: the whole point is to spend zero spawns on a
      // tree whose ignore rules are broken.
      // 日本語: ループの前に判定する。ignore 設定が壊れたツリーでプロセス起動を 1 回も使わないことが目的。
      skipped.push({
        path: `${candidates.length} untracked files`,
        bytes: null,
        reason:
          `${candidates.length} untracked files exceeds the ` +
          `${MAX_UNTRACKED_FILES}-file cap, so NONE of them were reviewed. ` +
          `A count this size usually means .gitignore does not cover a build ` +
          `or dependency directory. Ignore them, or stage the ones you want ` +
          `reviewed, or re-run with untracked capture off.`,
      });
    } else {
      let budget = MAX_UNTRACKED_TOTAL_BYTES;
      // 【補足】budget は未追跡ファイル差分の残り予算（バイト）。採用した節の長さだけ減らしていく。
      for (const path of candidates) {
        let bytes: number;
        try {
          // `lstat`, not `stat`. Two things turn on it.
          //
          // `ls-files --others` names directory-shaped entries: an embedded git
          // repo comes out as `nested/`, and a symlink to a directory as a plain
          // name. `stat` follows the link and succeeds on both, and git then
          // fails to diff them — quietly, because it fails by exiting 1 with no
          // output, which used to read as "an empty diff". The path was recorded
          // as reviewed and nobody had looked at it: the exact lie this module
          // exists to prevent, and worse than the old bug, which at least never
          // claimed otherwise. A FIFO is worse still — git *blocks* reading it,
          // and the review hangs until the git timeout fires.
          //
          // And a symlink to a 5 MB file is 20 bytes of link text to git, not
          // 5 MB, so `stat`'s size would skip it against the wrong number.
          //
          // 日本語
          // `stat` ではなく `lstat` を使う。これで 2 つのことが変わる。
          //
          // `ls-files --others` はディレクトリ形のエントリを挙げる: 埋め込み Git リポジトリは `nested/` として、
          // ディレクトリへのシンボリックリンクは普通の名前として出てくる。`stat` はリンクをたどってどちらでも成功し、
          // その後 Git は差分化に失敗する — しかも終了コード 1 で出力なしという形で静かに失敗するため、
          // 以前は「空の差分」と読まれていた。そのパスはレビュー済みと記録され、誰も見ていなかった:
          // このモジュールが防ぐべき嘘そのものであり、少なくとも何も主張しなかった旧バグより悪い。FIFO はさらに悪く、
          // Git は読み込みで*ブロック*し、git のタイムアウトが発火するまでレビューがハングする。
          //
          // また 5 MB のファイルへのシンボリックリンクは、Git にとって 5 MB ではなく 20 バイトのリンク文字列なので、
          // `stat` のサイズで判定すると誤った数値でスキップしてしまう。
          const abs = join(repoRoot, path);
          const st = lstatSync(abs);
          const kind = describeUndiffable(abs, st);
          if (kind) {
            skipped.push({ path, bytes: null, reason: kind });
            continue;
          }
          bytes = st.size;
        } catch (err) {
          // A path `ls-files` just named can still be unreachable: a build
          // script's scratch file removed underneath us, or a name whose bytes
          // do not survive the round-trip through a JS string on this platform.
          // Skipping it must not take the whole capture down — but it must not
          // be silent either.
          // 日本語: `ls-files` が挙げたばかりのパスでも到達できないことがある: ビルドスクリプトの一時ファイルが
          // 途中で消された場合や、このプラットフォームでは JS 文字列との往復でバイト列が保たれない名前など。
          // スキップで取得全体を止めてはならないが、黙っていてもいけない。
          skipped.push({
            path,
            bytes: null,
            reason: `could not be read (${(err as Error).message})`,
          });
          continue;
        }

        if (bytes > MAX_UNTRACKED_BYTES) {
          skipped.push({
            path,
            bytes,
            reason: `${Math.round(bytes / 1000)} kB exceeds the ${Math.round(
              MAX_UNTRACKED_BYTES / 1000,
            )} kB untracked-file cap`,
          });
          continue;
        }
        if (bytes > budget) {
          skipped.push({
            path,
            bytes,
            reason:
              `the untracked capture reached its ` +
              `${Math.round(MAX_UNTRACKED_TOTAL_BYTES / 1_000_000)} MB total cap`,
          });
          continue;
        }

        let section: Buffer;
        try {
          section = diffUntracked(repoRoot, path);
        } catch (err) {
          // Fail closed. Whatever git could not render — a special file that
          // slipped the lstat gate, a permissions wall, a name it will not take
          // — is a file nobody reviewed, and it says so rather than joining
          // `untracked`, which claims the opposite.
          // 日本語: 失敗側に倒す。Git が描画できなかったもの — lstat の関門をすり抜けた特殊ファイル、権限の壁、
          // 受け付けない名前 — は誰もレビューしていないファイルであり、逆の主張をする `untracked` に入れず、そう報告する。
          skipped.push({
            path,
            bytes,
            reason: `git could not diff it (${(err as Error).message.trim()})`,
          });
          continue;
        }

        // Charge the budget with what git actually produced, not with what
        // `lstat` said a moment earlier. The size gate above is a cheap way to
        // skip a file without spawning git; it is not a measurement of the diff,
        // and it is not even a measurement of the file — an editor writing the
        // file between the `lstat` and git's read makes it stale. The section in
        // hand is the only number that is true.
        // 日本語: 予算は少し前に `lstat` が示した値ではなく、Git が実際に生成した量で差し引く。上のサイズ判定は
        // Git を起動せずにファイルを飛ばすための安価な手段で、差分の計測ではないし、ファイルの計測ですらない —
        // `lstat` と Git の読み込みの間にエディタが書き込めば値は古くなる。手元にある節の長さだけが正しい数値。
        if (section.length > MAX_UNTRACKED_BYTES) {
          skipped.push({
            path,
            bytes: section.length,
            reason:
              `its diff is ${Math.round(section.length / 1000)} kB, over the ` +
              `${Math.round(MAX_UNTRACKED_BYTES / 1000)} kB untracked-file cap ` +
              `(the rendered diff, not the file — unified-diff framing and a ` +
              `file that grew after it was measured both land here)`,
          });
          continue;
        }
        if (section.length > budget) {
          skipped.push({
            path,
            bytes: section.length,
            reason:
              `the untracked capture reached its ` +
              `${Math.round(MAX_UNTRACKED_TOTAL_BYTES / 1_000_000)} MB total cap`,
          });
          continue;
        }

        if (isBinarySection(section)) {
          // Git renders a binary file as the single line `Binary files ... differ`
          // and nothing else. The section is well-formed and parses, but it holds
          // not one byte an agent could read — so recording the path among the
          // files "whose contents are in the diff" is the same lie the directory
          // entries told, just quieter: a small PNG or a `.pyc` would be certified
          // as reviewed by a review that could not see it.
          // 日本語: Git はバイナリファイルを `Binary files ... differ` の 1 行だけで描画する。節としては正しく
          // 解析できるが、エージェントが読めるバイトは 1 つも無い — そのパスを「内容が差分に含まれる」ファイルとして
          // 記録するのは、ディレクトリのエントリがついていたのと同じ、より静かな嘘になる: 小さな PNG や `.pyc` が、
          // それを見られなかったレビューによってレビュー済みと認定されてしまう。
          skipped.push({
            path,
            bytes,
            reason:
              'is a binary file — git emits only a "Binary files differ" ' +
              'marker, so there is nothing for a reviewer to read',
          });
          continue;
        }

        budget -= section.length;
        parts.push(section);
        untracked.push(path);
      }
    }
  }

  return {
    diff: Buffer.concat(parts),
    untracked,
    skipped,
    unbornHead,
    repoRoot,
  };
}
