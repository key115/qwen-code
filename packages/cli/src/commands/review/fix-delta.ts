/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review fix-delta`: what `--fix` actually changed, as a diff — the fix
// auditor's input (Step 6B).
//
// The question the audit asks is about the EDIT, not the diff under review: a
// local review's tree already carries the user's uncommitted change, and the
// fixer's hunks land on top of it, so `git diff HEAD` after the edits is the
// user's change and the fix together, indistinguishable. The edit is the
// difference between two states of the same working tree — before the first
// `edit` call and after the last — so this command records the first state and
// diffs the second against it.
//
// The record is a git tree object, written through a THROWAWAY index: seed it,
// `add -A` the working tree, `write-tree`. The user's own index is never
// written (a `--fix` review runs in their checkout, and their staging state is
// theirs), the stash stack is never touched (it is shared across worktrees and
// other sessions), and nothing is checked out or reset. The tree object is
// unreferenced garbage after the review — the same thing `git stash create`
// leaves behind.
//
// What the hunks cover is a fixed scope, stated on every `--since` run
// (`FIX_DELTA_SCOPE`), not certified per run: the capture records the files
// HEAD tracks and every other file no ignore rule hides, in this repository.
// An edit inside a submodule or a nested repository, to a gitignored file HEAD
// does not track, or to a path in the review's name families is outside that
// scope, and a hunk shows a file as git stores it; the scope line names each.
// A commit between the moments is detected and disclosed. The audit these hunks feed is a disclosure that changes no
// verdict, so a stated scope is the proportionate answer — a per-run probe of
// every way git can hide an edit is an enumeration with no last entry.
// qwen review fix-delta は --fix が実際に変更した部分を差分として出し、ステップ 6B の修正監査に渡す。
// ローカルの作業ツリーには利用者の未コミットの変更がすでにあり、その上に修正担当者が変更を加えるため、編集後の git diff HEAD では両者を区別できない。
// 最初の edit 前と最後の edit 後という、同じ作業ツリーの 2 時点を比較するために、最初の状態を記録してから現在との差分を求める。
// 使い捨てのインデックスを初期化し、作業ツリーを add -A して write-tree で Git のツリーオブジェクトにする。
// 利用者のインデックスには書き込まず（--fix レビューは利用者のチェックアウト上で動き、ステージング状態は利用者のものだから）、複数ワークツリーや他のセッションで共有する stash も操作せず、チェックアウトやリセットも行わない。
// レビュー後に残るのは git stash create と同じく参照されないツリーオブジェクトだけである。
// ハンクの範囲は実行ごとの完全性を保証するのでなく、固定の FIX_DELTA_SCOPE を毎回の --since で示す。
// このリポジトリで HEAD が追跡するファイルと無視規則に該当しないその他のファイルを記録する。
// サブモジュールや入れ子のリポジトリ内、HEAD が追跡しない gitignore 対象、レビュー自身の命名規則に該当するパスへの編集は範囲外で、ハンクはファイルを Git が格納する形式で示す。範囲を示す行（scope line）はこれらをそれぞれ明記する。
// 2 時点間のコミットは検出して知らせる。
// このハンクを入力とする監査は判定（verdict）を変えない開示にすぎないので、対象範囲を明示するのが釣り合いの取れた対応である。Git が編集を隠しうるあらゆる方法を実行ごとに調べるのは、終わりのない列挙になる。

// 【補足】このファイルの役割: `qwen review fix-delta` サブコマンドの実装。
// /review スキル（packages/core/src/skills/bundled/review/SKILL.md）の --fix 実行時に 2 回呼ばれる:
//   1. 最初の edit の前に `fix-delta --snapshot --out <snap.json>` で作業ツリーをツリーオブジェクトとして記録
//   2. 最後の edit の後に `fix-delta --since <snap.json> --out <diff>` で、記録との差分（修正担当が加えたハンク）を出力
// 出力された差分は Step 6B の修正監査（fix audit）の入力になる。
// コマンドは packages/cli/src/commands/review.ts で fixDeltaCommand として登録される。
// git 呼び出しは ./lib/git.ts のラッパー（gitWithEnv で GIT_INDEX_FILE を差し替える）経由で行う。

import type { CommandModule } from 'yargs';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { git, gitOpt, gitRaw, gitWithEnv } from './lib/git.js';
import { inertPath, repoRelativeOf } from './lib/paths.js';

/** What `--snapshot` writes and `--since` reads back. */
// --snapshot で書き込み、--since で読み戻す記録。
export interface FixSnapshot {
  /** The repository root the tree was taken in — a snapshot is not portable. */
  // ツリーの取得元となるリポジトリルート。
  // スナップショットを別のリポジトリには持ち込めない。
  root: string;
  /** The tree object recording the working tree at snapshot time. */
  // スナップショット時点の作業ツリーを記録するツリーオブジェクト。
  tree: string;
  /**
   * The commit the capture was seeded from, or null under an unborn HEAD.
   * Read ONCE and used for both the seed and the record, so the two cannot
   * describe different moments. `--since` compares it with HEAD then: a
   * commit between the moments moves nothing in a comparison seeded from the
   * snapshot's own tree, so it is disclosed instead.
   */
  // 取得時の起点にしたコミット。
  // HEAD にまだコミットがなければ null。
  // 一度だけ読み、起点と記録に同じ値を使って別の時点を指さないようにする。
  // --since はこの値とその時点の HEAD を比較する。
  // 間にコミットがあってもスナップショット自身を起点とする比較は変わらないので、その事実を別に知らせる。
  head: string | null;
}

/**
 * The review's own NAME families under `.qwen/tmp` — what the flow writes
 * between the two states: the side files (`qwen-review-{target}-*`, the plan
 * and its `-prompts` directory among them), the file-target plan family
 * (`file-review-{file}-*`) and the worktree family (`review-pr-*`). Keyed on
 * the names the flow writes, never on whole directories, so content a user's
 * repository keeps elsewhere under `.qwen` stays reviewable — and a finding's
 * fix there stays in the hunks. Matched at any depth: the review writes them
 * under the directory it was run from, which is the repository root in the
 * common case and a subdirectory otherwise.
 */
// .qwen/tmp の下でレビュー処理自身が 2 時点の間に書くものを、名前のパターンで識別する。
// 計画や -prompts ディレクトリを含む qwen-review-{target}-* の補助ファイル、ファイル対象の file-review-{file}-*、ワークツリーの review-pr-* が対象。
// ディレクトリ全体を外さず名前で選ぶため、.qwen の他の場所にある利用者のファイルやその修正はレビュー対象に残る。
// 通常はルートだがサブディレクトリからもレビューを実行できるので、どの深さでも一致させる。
export const FIX_DELTA_EXCLUDES = [
  '.qwen/tmp/qwen-review-*',
  '.qwen/tmp/review-pr-*',
  '.qwen/tmp/file-review-*',
] as const;

/**
 * What the hunks can and cannot hold, printed on every `--since` run so the
 * audit's reader sees the scope beside the result. Exported for the tests
 * that pin it; the skill relays it under the Fix audit heading.
 */
// ハンクに含められるものと対象外のもの。
// 各 --since 実行で結果のそばに表示し、監査を読む人に範囲を伝える。
// テストから確認できるようエクスポートし、スキルは「Fix audit」の見出しの下に示す。
export const FIX_DELTA_SCOPE =
  'fix-delta: scope — the hunks hold what `git add -A` records in this ' +
  'repository: the files HEAD tracks, and every other file no ignore rule ' +
  'hides. Not in them: an edit inside a submodule or a nested repository, to ' +
  "a gitignored file HEAD does not track, or to any path in the review's " +
  '.qwen/tmp name families (qwen-review-*, review-pr-*, file-review-*), ' +
  'tracked or not. A hunk shows a file as git stores it: a binary file (a ' +
  '`binary` or `-diff` attribute included) as `Binary files … differ`, ' +
  'without its content, and a clean-filtered file (Git LFS) as its filtered ' +
  'form. An edit that changes the ignore rules brings what they hid in as ' +
  'additions (a hidden nested repository as its gitlink).';

/**
 * The name-family exclusions both captures share. A family needs both forms:
 * `X` alone leaves the contents of a directory matching `X` captured
 * (measured: `qwen-review-x-prompts/c.md` survived it). The `**` prefix
 * leaves no literal part, so an ignore rule over `.qwen/` or `tmp/` never
 * makes `add` refuse them.
 */
// 両方の取得処理が共有する命名パターンによる除外。
// ディレクトリ自体とその内容の両形式が必要で、X だけでは X に一致したディレクトリ配下が残る（実測で qwen-review-x-prompts/c.md が該当した）。
// ** で始めればリテラルの接頭辞がなく、.qwen/ や tmp/ に無視ルールがあっても add は拒否しない。
const FAMILY_EXCLUDES = FIX_DELTA_EXCLUDES.flatMap((p) => [
  `:(glob,exclude)**/${p}`,
  `:(glob,exclude)**/${p}/**`,
]);

/**
 * The command's own side files — `--out`, and the `--since` record — as
 * literal exclusions for the DIFF, when they fall inside the repository, so a
 * caller that points them outside the families still gets hunks free of them.
 * Only the diff takes them, never a capture: `add` refuses outright ("The
 * following paths are ignored") when a pathspec item's literal prefix names an
 * ignored path, a negative item included, and `diff-tree` has no such rule.
 * A side file both trees happen to record is simply not compared.
 */
// コマンド自身の --out と --since の記録がリポジトリ内にある場合、差分からパスをリテラル指定で除く。
// 規定の命名パターン外を利用者が選んでもハンクに混ぜない。
// 除外は比較だけに適用する。
// add は否定指定も含め、pathspec のリテラル部分が無視対象だとエラーで拒否するが、diff-tree にその制限はない。
// 両時点で記録された補助ファイルも、比較だけを省けばよい。
function sideFileExcludes(
  root: string,
  sideFiles: Array<string | undefined>,
): string[] {
  const specs: string[] = [];
  for (const file of sideFiles) {
    if (file === undefined) continue;
    const { rel, escapes } = repoRelativeOf(root, file);
    if (rel !== '' && !escapes) specs.push(`:(exclude,literal)${rel}`);
  }
  return specs;
}

/**
 * Record the working tree under `root` as a tree object and return its sha.
 * Runs through a throwaway index seeded from `seed` (a commit or a tree; null
 * starts empty), so the user's index is untouched. The seed decides what the
 * capture treats as tracked: an ignored path the seed holds is re-hashed from
 * disk like any tracked file.
 */
// root の作業ツリーをツリーオブジェクトとして記録し、SHA を返す。
// コミットまたはツリーの seed を起点とする使い捨てインデックスを使う。
// null なら空から始め、利用者のインデックスには触れない。
// 追跡済みの判定は起点で決まるため、そこに含まれるパスは無視規則に一致していても他の追跡ファイルと同様にディスクから再ハッシュする。
export function snapshotWorkingTree(
  root: string,
  seed: string | null,
  excludes: readonly string[],
): string {
  // Under the git dir, never the system temp dir: a TMPDIR inside the
  // working tree (a sandbox that points it there) put the throwaway index
  // itself into the capture, and an untouched tree read as changed.
  // 一時インデックスはシステムの一時ディレクトリではなく Git の管理ディレクトリ内に置く。
  // サンドボックスが TMPDIR を作業ツリー内に置く場合、一時インデックス自身が取得対象に入り、未変更のツリーにも変更ありと出ていたためである。
  const scratch = mkdtempSync(
    join(git('-C', root, 'rev-parse', '--absolute-git-dir'), 'qwen-fix-delta-'),
  );
  const env = { GIT_INDEX_FILE: join(scratch, 'index') };

  // 【補足】手順: (1) read-tree で一時インデックスを seed（または空）で初期化 → (2) add -A で作業ツリーを一時インデックスに登録
  // → (3) write-tree でツリーオブジェクトを作り SHA を返す。環境変数 GIT_INDEX_FILE で git に一時インデックスを使わせるので、
  // 利用者の .git/index は変わらない。finally で一時ディレクトリを必ず削除する（例外時も含む）。
  try {
    gitWithEnv(env, [
      '-C',
      root,
      'read-tree',
      ...(seed === null ? ['--empty'] : [seed]),
    ]);
    gitWithEnv(env, [
      // Stderr the orchestrator reads, kept to what it must relay: a fresh
      // index re-hashes every file, and under `core.autocrlf` each LF file
      // prints its own conversion warning (the stored blob is the same
      // either way), and a nested repository's multi-line advice buries
      // the one-line warning beside it.
      // 取りまとめ役へ渡す標準エラー出力は必要な内容に絞る。
      // 新しいインデックスでは全ファイルを再ハッシュし、core.autocrlf 有効時には LF の各ファイルについて、保存される blob が変わらなくても変換警告が出る。
      // また入れ子のリポジトリに関する複数行の案内で、本当に伝えるべき 1 行の警告が埋もれることがある。
      '-c',
      'core.safecrlf=false',
      '-c',
      'advice.addEmbeddedRepo=false',
      '-C',
      root,
      'add',
      '-A',
      // A sparse checkout's cone does not bound what the audit covers: an
      // untracked file outside it made `add` refuse the whole capture.
      // スパースチェックアウトのコーンは監査範囲の境界ではない。
      // コーン外に未追跡ファイルがあると add が取得全体を拒否することがあった。
      '--sparse',
      '--',
      '.',
      ...excludes,
    ]);
    return gitWithEnv(env, ['-C', root, 'write-tree']);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** HEAD as a commit sha, or null when it is unborn. */
// HEAD のコミット SHA。
// 最初のコミット前なら null。
function headCommit(root: string): string | null {
  return gitOpt(
    '-C',
    root,
    'rev-parse',
    '--verify',
    '--quiet',
    'HEAD^{commit}',
  );
}

// 【補足】SHA-1（40 桁）と SHA-256（64 桁）の両方のオブジェクト ID を受け付ける形式チェック。スナップショット JSON の検証に使う。
const SHA = /^[0-9a-f]{40,64}$/;

// 【補足】コマンド引数。--snapshot と --since はどちらか一方だけを指定する（runFixDelta の冒頭で検証）。
export interface FixDeltaArgs {
  snapshot: boolean;
  since?: string;
  out: string;
}

// 【補足】fix-delta の本体（fixDeltaCommand.handler から呼ばれる。テストからも直接呼べるよう export）。
// --snapshot モード: HEAD を起点に作業ツリーを記録し {root, tree, head} の JSON を --out に書く。
// --since モード: スナップショットを検証（形式・同じリポジトリか・ツリーが存在するか）→ スナップショットのツリーを起点に現在を記録
// → diff-tree で 2 つのツリーの差分を --out に書く → 変更ファイル一覧、HEAD の移動、対象範囲（FIX_DELTA_SCOPE）を stderr に開示。
export function runFixDelta(args: FixDeltaArgs): void {
  // Presence, not truthiness: yargs parses a bare `--since` as the empty
  // string, and `--snapshot --since` must not run in snapshot mode.
  // 値の真偽でなくオプションの存在で判定する。
  // yargs は値なしの --since を空文字列にするため、--snapshot --since がスナップショットモードに入ってはならない。
  if (args.snapshot === (args.since !== undefined)) {
    throw new Error(
      'fix-delta: pass exactly one of --snapshot (record the tree before the ' +
        'first edit) or --since <snapshot.json> (diff the tree now against it).',
    );
  }
  if (args.since === '') {
    throw new Error(
      'fix-delta: --since needs the snapshot file `--snapshot --out <file>` ' +
        'wrote; an empty path names nothing.',
    );
  }
  const root = git('rev-parse', '--show-toplevel');
  mkdirSync(dirname(resolve(args.out)), { recursive: true });

  if (args.snapshot) {
    const head = headCommit(root);
    const tree = snapshotWorkingTree(root, head, FAMILY_EXCLUDES);
    const snapshot: FixSnapshot = { root, tree, head };
    writeFileSync(resolve(args.out), `${JSON.stringify(snapshot, null, 2)}\n`);
    writeStderrLine(`fix-delta: snapshot ${tree} of ${inertPath(root)}`);
    return;
  }

  let snapshot: FixSnapshot;
  try {
    const raw = JSON.parse(readFileSync(args.since as string, 'utf8')) as {
      root?: unknown;
      tree?: unknown;
      head?: unknown;
    };
    if (
      typeof raw.root !== 'string' ||
      typeof raw.tree !== 'string' ||
      !SHA.test(raw.tree) ||
      !(
        raw.head === null ||
        (typeof raw.head === 'string' && SHA.test(raw.head))
      )
    ) {
      throw new Error('not a fix-delta snapshot ({root, tree, head})');
    }
    snapshot = { root: raw.root, tree: raw.tree, head: raw.head };
  } catch (err) {
    throw new Error(
      `fix-delta: cannot read the snapshot ${args.since}: ${(err as Error).message}. ` +
        'Pass the file `fix-delta --snapshot --out <file>` wrote before the edits.',
    );
  }
  if (resolve(snapshot.root) !== resolve(root)) {
    throw new Error(
      `fix-delta: the snapshot was taken in ${snapshot.root}, but this is ${root}. ` +
        'A snapshot diffs only against the tree it recorded.',
    );
  }
  if (
    gitOpt('-C', root, 'cat-file', '-e', `${snapshot.tree}^{tree}`) === null
  ) {
    throw new Error(
      `fix-delta: the snapshot tree ${snapshot.tree.slice(0, 12)} is not in this ` +
        'repository. Take the snapshot in the same checkout the edits are applied in.',
    );
  }

  // Seeded from the snapshot's own tree, never from HEAD now: the two
  // captures then differ only by what is on disk, and whatever the first
  // one tracked (an ignored path HEAD held included) the second re-hashes.
  // 今回の HEAD でなくスナップショット自身のツリーを起点とする。
  // これで両時点の違いはディスク上の状態に限られ、最初に追跡したパスは、HEAD が追跡していた無視対象も含めて 2 回目に再ハッシュする。
  const now = snapshotWorkingTree(root, snapshot.tree, FAMILY_EXCLUDES);
  const headNow = headCommit(root);
  const range = [
    snapshot.tree,
    now,
    '--',
    '.',
    ...FAMILY_EXCLUDES,
    ...sideFileExcludes(root, [args.out, args.since]),
  ];
  const diff =
    now === snapshot.tree
      ? Buffer.alloc(0)
      : gitRaw(
          '-c',
          'core.quotePath=false',
          '-C',
          root,
          // Plumbing: no user `diff.*` setting (external driver, textconv,
          // prefixes, color) applies, so the patch is git's own. Non-ASCII
          // names stay readable for the auditor instead of octal-quoted.
          // Git の内部向けコマンドで比較し、利用者の diff.* 設定（外部ドライバー、textconv、接頭辞、色）を適用せず、Git 自身のパッチを出す。
          // 非 ASCII の名前も 8 進数の引用にせず、監査者が読める形を保つ。
          'diff-tree',
          '-r',
          '-p',
          '-M',
          ...range,
        );
  writeFileSync(resolve(args.out), diff);

  // 【補足】ここからは監査を読む人（LLM オーケストレーター）向けの開示。差分の有無と変更ファイル（最大 8 件）を示す。
  if (diff.length === 0) {
    writeStderrLine(
      'fix-delta: the tree is unchanged since the snapshot — nothing was ' +
        'applied within the scope below, or the snapshot was taken after the edits.',
    );
  } else {
    const names = gitRaw(
      '-C',
      root,
      'diff-tree',
      '-r',
      '-M',
      '--name-only',
      '-z',
      ...range,
    )
      .toString('utf8')
      .split('\0')
      .filter((name) => name !== '')
      .map(inertPath);
    const shown = names.slice(0, 8).join(', ');
    writeStderrLine(
      `fix-delta: ${names.length} file(s) changed since the snapshot — ${shown}` +
        (names.length > 8 ? `, and ${names.length - 8} more` : ''),
    );
  }
  if (headNow !== snapshot.head) {
    writeStderrLine(
      'fix-delta: HEAD moved between the two moments ' +
        `(${snapshot.head?.slice(0, 12) ?? 'unborn'} -> ${headNow?.slice(0, 12) ?? 'unborn'}) — ` +
        'the hunks still compare the working tree with the snapshot, so a ' +
        'committed edit is in them, and so is anything a pull, rebase or ' +
        'checkout in between brought in; a gitignored file a commit started ' +
        'tracking is not.',
    );
  }
  writeStderrLine(FIX_DELTA_SCOPE);
}

// 【補足】yargs のコマンド定義。packages/cli/src/commands/review.ts で `qwen review fix-delta` として登録される。
export const fixDeltaCommand: CommandModule = {
  command: 'fix-delta',
  describe:
    'Record the working tree before `--fix` edits it (--snapshot), then diff ' +
    'the tree against that record after the edits (--since): the hunks the fix ' +
    "applied, for the Step 6B fix audit. Never writes the user's index or the stash.",
  builder: (yargs) =>
    yargs
      .option('snapshot', {
        type: 'boolean',
        describe: 'Record the working tree now, as a tree object, into --out',
      })
      .option('since', {
        type: 'string',
        describe:
          'A snapshot file from --snapshot; writes the diff from it to the ' +
          "tree now into --out (the review's own side files excluded)",
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Where to write the snapshot (JSON) or the diff',
      }),
  handler: (argv) => {
    runFixDelta({
      snapshot: argv['snapshot'] === true,
      since: argv['since'] as string | undefined,
      out: argv['out'] as string,
    });
  },
};
