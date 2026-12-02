/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { access, lstat, open, readFile, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { StructuredPatchHunk as Hunk } from 'diff';
import {
  findGitRoot,
  NO_EXEC_CONFIG,
  readFirstLineNoFollow,
} from './gitUtils.js';
import { gitEnv } from './git-branches.js';
import { isUnverifiableIdentityError, openNoFollow } from './no-follow-open.js';

// 【補足】このファイルの役割: git の差分（作業ツリー vs HEAD）、作業ツリーの状態（ブランチ・ahead/behind・
// 変更数）、コミットログ/コミット詳細を取得・解析するユーティリティ群。
// - 主な呼び出し元: packages/cli/src/ui/hooks/useDiffData.ts（TUI の /diff 表示）、
//   packages/cli/src/serve/routes/workspace-git-diff.ts（fetchGitDiff / fetchGitDiffHunksForFile）、
//   packages/cli/src/serve/routes/workspace-git-log.ts（fetchGitLog / fetchGitCommitDetail）、
//   packages/cli/src/serve/routes/workspace-git-worktrees.ts（getGitWorkingTreeStatus）、
//   packages/cli/src/serve/routes/ssh-workspace.ts（解析関数を共有）、
//   packages/core/src/services/fileHistoryService.ts（MAX_DIFF_SIZE_BYTES）。
// - 安全性: git 呼び出しには `--no-ext-diff` / `--no-textconv` / NO_EXEC_CONFIG を付け、リポジトリ設定
//   経由で任意コマンドが実行されないようにしている。未追跡ファイルはシンボリックリンクを辿らずに読む。
// - 性能: ファイル数・バイト数・行数に上限（MAX_*）を設け、巨大なワークスペースでもメモリと時間を抑える。
// - 一時状態（merge/rebase/cherry-pick/revert 中）では差分を返さない（ユーザーの意図した変更ではないため）。

/** Re-export so consumers don't need to depend on `diff` directly. （利用側が `diff` パッケージに直接依存しなくて済むよう型を再エクスポートする） */
export type GitDiffHunk = Hunk;

/**
 * A single file's diff hunks plus whether the per-file caps
 * (`MAX_DIFF_SIZE_BYTES` / `MAX_LINES_PER_FILE`) actually cut content — so the
 * viewer can label the diff as incomplete instead of silently under-reporting.
 *
 * 日本語
 * 1 ファイル分の差分ハンク（hunk）と、ファイルごとの上限（`MAX_DIFF_SIZE_BYTES` / `MAX_LINES_PER_FILE`）で
 * 実際に内容が切り詰められたかどうか — ビューアが黙って過少表示するのではなく「不完全」と表示できるように。
 */
export interface GitDiffFileHunks {
  hunks: Hunk[];
  truncated: boolean;
}

// 【補足】promisify でコールバック形式の execFile を Promise 版に変換している（await で使える）。
const execFileAsync = promisify(execFile);

// 【補足】差分全体の集計（変更ファイル数・追加行数・削除行数）。
export interface GitDiffStats {
  filesCount: number;
  linesAdded: number;
  linesRemoved: number;
}

// 【補足】ファイル単位の集計。GitDiffResult.perFileStats の値（キーはリポジトリルート相対パス）。
export interface PerFileStats {
  added: number;
  removed: number;
  isBinary: boolean;
  isUntracked?: boolean;
  /** `true` when the file is removed in the worktree relative to HEAD.
   *  Mutually exclusive with `isUntracked`. Detected via
   *  `git diff HEAD --name-status -z` (status letter `D`); a row like
   *  `0\t10\tfoo.ts` from numstat alone is not enough to distinguish
   *  "deleted" from "heavy edit that drops 10 lines".
   *  （日本語）HEAD に対して作業ツリーでファイルが削除されていれば `true`。`isUntracked` とは排他。
   *  `git diff HEAD --name-status -z`（ステータス文字 `D`）で検出する。numstat の `0\t10\tfoo.ts` の
   *  ような行だけでは「削除」と「10 行を消す大きな編集」を区別できないため。 */
  isDeleted?: boolean;
  /** Only meaningful for untracked files: `true` when the file exceeded the
   *  line-counting read cap and `added` is therefore a lower bound.
   *  （日本語）未追跡ファイルでのみ意味を持つ: 行数カウント用の読み取り上限を超えた場合 `true` で、
   *  そのとき `added` は下限値。 */
  truncated?: boolean;
  /** For a rename detected by `git diff --numstat -z`, the pre-rename path.
   *  The map key (and wire `path`) is the current post-rename path so the
   *  single-file endpoint can address it; this carries the old path for display.
   *  （日本語）`git diff --numstat -z` で検出したリネームの、リネーム前のパス。Map のキー（および通信上の
   *  `path`）は単一ファイル用エンドポイントで指定できるよう現在の（リネーム後の）パスで、これは表示用に
   *  旧パスを運ぶ。 */
  oldPath?: string;
}

// 【補足】fetchGitDiff() の戻り値。perFileStats は Map（Java の LinkedHashMap 同様、挿入順を保持）。
export interface GitDiffResult {
  stats: GitDiffStats;
  perFileStats: Map<string, PerFileStats>;
}

// 【補足】git コマンド 1 回あたりのタイムアウト（ミリ秒）。
const GIT_TIMEOUT_MS = 5000;
/** Maximum files retained in per-file results. Matches issue #2997 "50 files" cap. （ファイル単位の結果に保持する最大ファイル数。issue #2997 の「50 ファイル」上限に合わせる） */
export const MAX_FILES = 50;
/** Per-file diff content cap. Matches issue #2997 "1MB" cap. （ファイルごとの差分内容の上限。issue #2997 の「1MB」上限に合わせる） */
export const MAX_DIFF_SIZE_BYTES = 1_000_000;
/** Per-file diff line cap (GitHub's auto-load threshold). （ファイルごとの差分行数の上限。GitHub の自動読み込みしきい値） */
export const MAX_LINES_PER_FILE = 400;
/** Skip per-file parsing when the diff touches more than this many files. （差分がこれより多くのファイルに及ぶ場合、ファイル単位の解析を省略する） */
export const MAX_FILES_FOR_DETAILS = 500;
/** Sentinel used when `git diff --shortstat` returns nothing — most often
 *  because there are no tracked changes at all. The fast-path threshold
 *  is then driven entirely by the untracked count.
 *  （日本語）`git diff --shortstat` が何も返さないときに使う番兵値 — 多くは追跡中の変更が全く無いため。
 *  その場合、高速経路のしきい値判定は未追跡ファイル数だけで決まる。 */
const EMPTY_STATS: GitDiffStats = {
  filesCount: 0,
  linesAdded: 0,
  linesRemoved: 0,
};
/** How much of an untracked file to read when counting its lines. （未追跡ファイルの行数を数えるときに読む最大バイト数） */
const UNTRACKED_READ_CAP_BYTES = MAX_DIFF_SIZE_BYTES;
/** Per-file read buffer for line counting. With up to MAX_FILES (=50) files
 *  reading concurrently, the worst-case heap footprint is ~3.2 MB instead of
 *  the ~50 MB a single full-cap allocation per file would cost.
 *  （日本語）行数カウント用のファイルごとの読み取りバッファ。最大 MAX_FILES（=50）ファイルを並行して
 *  読んでも、最悪時のヒープ使用量は約 3.2 MB で済む（ファイルごとに上限いっぱいを一度に確保すると約 50 MB）。 */
const UNTRACKED_READ_CHUNK_BYTES = 64 * 1024;
/** Scan the first N bytes for NUL to detect binary files (matches git's heuristic). （先頭 N バイトに NUL があればバイナリと判定する。git のヒューリスティックと同じ） */
const BINARY_SNIFF_BYTES = 8 * 1024;

/**
 * Open an untracked file for diff display through {@link openNoFollow},
 * degrading to a plain read only where the helper's fail-closed refusal is
 * the inode-unverifiable one (ino 0: FAT/exFAT, some SMB shares on Windows).
 * Every call site gates on `lstat(...).isFile()` immediately before the
 * open, so the fallback cannot follow a symlink the gate did not already
 * accept — it merely restores the pre-#8227 read for volumes where identity
 * can never be proven. Without the degradation, EVERY untracked text file on
 * such a volume would collapse to a binary row / dropped hunk even though
 * diff display is not identity-sensitive. Any other refusal (a genuine
 * symlink race) and any plain-open error return `undefined`.
 *
 * 日本語
 * 差分表示のために未追跡ファイルを {@link openNoFollow} で開く。ヘルパーのフェイルクローズな拒否が
 * 「inode で同一性を検証できない」もの（ino 0: FAT/exFAT、Windows の一部 SMB 共有）の場合に限り、
 * 通常の読み取りに格下げする。すべての呼び出し箇所が open の直前に `lstat(...).isFile()` で確認して
 * いるので、このフォールバックがその確認で受け入れていないシンボリックリンクを辿ることは無い —
 * 同一性を決して証明できないボリュームで、#8227 以前の読み取りを復元するだけ。この格下げが無いと、
 * そうしたボリューム上の「すべての」未追跡テキストファイルが、差分表示は同一性に敏感でないにもかかわらず、
 * バイナリ行やハンク欠落になってしまう。それ以外の拒否（本物のシンボリックリンク競合）や通常の open の
 * エラーは `undefined` を返す。
 */
async function openUntrackedForDiffRead(
  absPath: string,
): Promise<FileHandle | undefined> {
  try {
    return await openNoFollow(absPath);
  } catch (error) {
    if (!isUnverifiableIdentityError(error)) return undefined;
  }
  try {
    return await open(absPath);
  } catch {
    return undefined;
  }
}

/**
 * Fetch numstat-based git diff stats (files changed, lines added/removed) and
 * per-file summaries comparing the working tree to HEAD. Structured hunks are
 * available separately via `fetchGitDiffHunks`.
 *
 * Returns `null` when not inside a git repo, when git itself fails, or when
 * the working tree is in a transient state (merge, rebase, cherry-pick,
 * revert) — those states carry incoming changes that weren't intentionally
 * made by the user.
 *
 * 日本語
 * numstat ベースの git 差分の集計（変更ファイル数、追加/削除行数）と、作業ツリーを HEAD と比較した
 * ファイルごとの要約を取得する。構造化されたハンクは `fetchGitDiffHunks` で別途取得できる。
 *
 * git リポジトリ外の場合、git 自体が失敗した場合、作業ツリーが一時状態（merge、rebase、cherry-pick、
 * revert）の場合は `null` を返す — それらの状態はユーザーが意図して行ったのではない取り込み中の変更を含むため。
 * 【補足】処理の流れ:
 * 1. git ルートを探し、一時状態なら null。
 * 2. shortstat（軽い）と未追跡ファイル一覧を並行取得し、合計 > MAX_FILES_FOR_DETAILS なら集計だけ返す（高速経路）。
 * 3. numstat と name-status を並行取得し、ファイルごとの集計と削除フラグを作る。
 * 4. 未追跡ファイルは自分で行数を数え（並行数 MAX_FILES）、合計に加算し、空き枠の分だけ行として追加する。
 * 呼び出し元: packages/cli/src/ui/hooks/useDiffData.ts、packages/cli/src/serve/routes/workspace-git-diff.ts。
 */
export async function fetchGitDiff(cwd: string): Promise<GitDiffResult | null> {
  // Walk ancestors once to find the worktree root; reuse the result for the
  // transient-state probe and every git invocation below. `findGitRoot`
  // doubles as the "is this a git repo" check — a non-null return implies a
  // repo. `git diff` already emits repo-root-relative paths regardless of
  // cwd, but `git ls-files --others` is scoped to cwd, so pinning everything
  // to the same root keeps the path keys consistent and ensures untracked
  // files in sibling directories aren't silently dropped when /diff is
  // invoked from a subdirectory of the worktree.
  // （日本語）祖先ディレクトリを 1 回だけ辿ってワークツリーのルートを探し、その結果を一時状態の確認と
  // 以降のすべての git 呼び出しで再利用する。`findGitRoot` は「git リポジトリか」の確認も兼ねる —
  // null でなければリポジトリ。`git diff` は cwd に関係なくリポジトリルート相対のパスを出すが、
  // `git ls-files --others` は cwd に限定されるので、すべてを同じルートに固定することでパスのキーを
  // 一貫させ、ワークツリーのサブディレクトリから /diff を実行したときに兄弟ディレクトリの未追跡ファイルが
  // 黙って落ちないようにする。
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  if (await isInTransientGitState(gitRoot)) return null;

  // Shortstat probe + untracked scan run in parallel — both are needed
  // regardless of which path we take, and shortstat is O(1) memory so it can
  // short-circuit huge generated workspaces before we pay the per-file
  // numstat cost. For untracked we hold the raw stdout rather than the parsed
  // list so the fast path only has to count NUL bytes instead of allocating
  // a full path array.
  // Every `git diff` invocation passes both `--no-ext-diff` AND
  // `--no-textconv` so the worktree's config can never run user-supplied
  // commands while /diff is only inspecting changes. The two flags cover
  // independent attack surfaces: `--no-ext-diff` blocks `GIT_EXTERNAL_DIFF`
  // and `diff.<name>.command`, while `--no-textconv` blocks the textconv
  // filter that .gitattributes + `diff.<name>.textconv` register (e.g.
  // `pdftotext` to render PDFs). In practice the stats variants
  // (`--shortstat`, `--numstat`, `--name-status`) do not invoke either
  // mechanism, but pinning both flags everywhere is defense-in-depth —
  // git's behavior around these drivers has shifted between versions
  // before.
  //
  // 日本語
  // shortstat の確認と未追跡ファイルの走査を並行実行する — どちらの経路を取るにしても両方必要で、
  // shortstat はメモリ O(1) なので、ファイルごとの numstat のコストを払う前に巨大な生成物ワークスペースを
  // 短絡できる。未追跡については、解析済みリストではなく生の stdout を保持するので、高速経路では
  // パス配列を丸ごと確保せずに NUL バイトを数えるだけで済む。
  // すべての `git diff` 呼び出しに `--no-ext-diff` と `--no-textconv` の「両方」を渡し、/diff が変更を
  // 調べているだけのときにワークツリーの config がユーザー指定のコマンドを実行できないようにする。2 つの
  // フラグは独立した攻撃面を塞ぐ: `--no-ext-diff` は `GIT_EXTERNAL_DIFF` と `diff.<name>.command` を、
  // `--no-textconv` は .gitattributes + `diff.<name>.textconv` が登録する textconv フィルタ（例: PDF を
  // 表示する `pdftotext`）を防ぐ。実際には集計系（`--shortstat`、`--numstat`、`--name-status`）はどちらの
  // 仕組みも起動しないが、両フラグをどこでも固定するのは多層防御 — これらのドライバ周りの git の挙動は
  // 過去にバージョン間で変わったことがある。
  const [shortstatOut, untrackedOut] = await Promise.all([
    runGit(
      [
        '--no-optional-locks',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        'HEAD',
        '--shortstat',
      ],
      gitRoot,
    ),
    runGit(
      [
        '--no-optional-locks',
        'ls-files',
        '-z',
        '--others',
        '--exclude-standard',
      ],
      gitRoot,
    ),
  ]);
  const untrackedCount = countNulDelimited(untrackedOut);

  // Apply the >500-file fast path on tracked + untracked, treating "no
  // shortstat output" (no tracked changes) and "shortstat unparseable"
  // both as zero tracked stats. Without this fall-through, a workspace
  // with 0 tracked + 501 untracked files would slip past the guardrail:
  // shortstat would be empty, parseShortstat would return null, and the
  // slow path would only line-count the first MAX_FILES untracked
  // entries — leaving `filesCount: 501` paired with a `linesAdded` that
  // missed the other 451 files.
  // （日本語）>500 ファイルの高速経路を追跡分 + 未追跡分の合計に適用し、「shortstat の出力なし」（追跡中の
  // 変更なし）と「shortstat が解析不能」の両方を追跡分ゼロとして扱う。この素通しが無いと、追跡 0 + 未追跡
  // 501 ファイルのワークスペースがガードをすり抜ける: shortstat は空、parseShortstat は null を返し、
  // 低速経路は最初の MAX_FILES 個の未追跡エントリしか行数を数えず — `filesCount: 501` と、残り 451
  // ファイルを数え損ねた `linesAdded` の組になってしまう。
  const quickStats =
    (shortstatOut != null && parseShortstat(shortstatOut)) || EMPTY_STATS;
  if (quickStats.filesCount + untrackedCount > MAX_FILES_FOR_DETAILS) {
    return {
      stats: {
        ...quickStats,
        filesCount: quickStats.filesCount + untrackedCount,
      },
      perFileStats: new Map(),
    };
  }

  // Numstat gives us +/- counts; name-status tells us *why* a row exists
  // (D = deleted, M = modified, R<score> = rename, etc.). We need both
  // because numstat alone can't distinguish a delete (`0\tN\tpath`) from
  // a heavy edit that drops N lines.
  // （日本語）numstat は +/- の数を、name-status はその行が存在する「理由」（D = 削除、M = 変更、
  // R<score> = リネームなど）を教えてくれる。numstat だけでは削除（`0\tN\tpath`）と N 行を消す大きな
  // 編集を区別できないので、両方が必要。
  const [numstatOut, nameStatusOut] = await Promise.all([
    runGit(
      [
        '--no-optional-locks',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        'HEAD',
        '--numstat',
        '-z',
      ],
      gitRoot,
    ),
    runGit(
      [
        '--no-optional-locks',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        'HEAD',
        '--name-status',
        '-z',
      ],
      gitRoot,
    ),
  ]);
  if (numstatOut == null) return null;

  const { stats, perFileStats } = parseGitNumstat(numstatOut);
  const deletedPaths =
    nameStatusOut != null ? parseDeletedFromNameStatus(nameStatusOut) : null;
  if (deletedPaths && deletedPaths.size > 0) {
    for (const [filename, s] of perFileStats) {
      if (deletedPaths.has(filename)) s.isDeleted = true;
    }
  }

  if (untrackedCount > 0) {
    // Count every untracked file in the totals, even if the per-file map is
    // already full. Otherwise `filesCount` under-reports whenever tracked
    // changes already fill the `MAX_FILES` slot.
    // （日本語）ファイルごとの Map が既に満杯でも、未追跡ファイルはすべて合計に数える。さもないと、追跡中の
    // 変更が既に `MAX_FILES` 枠を埋めているときに `filesCount` が過少報告になる。
    stats.filesCount += untrackedCount;
    const untrackedPaths = splitNulDelimited(untrackedOut);
    // Read line counts for *every* untracked path that survived the
    // `>MAX_FILES_FOR_DETAILS` fast-path filter (so up to ~500 files at the
    // outer cap, not just the first MAX_FILES). Otherwise a workspace with
    // 51-500 untracked files would surface in the header as e.g. "60 files
    // changed, +50 lines" — the +50 only covering the first 50 files,
    // bypassing the contributions of the remaining 10. Concurrency is
    // bounded to MAX_FILES so peak heap stays around
    // `MAX_FILES * UNTRACKED_READ_CHUNK_BYTES` (~3.2 MB) regardless of how
    // many untracked files are in the slow-path window.
    // （日本語）`>MAX_FILES_FOR_DETAILS` の高速経路フィルタを通過した「すべての」未追跡パスの行数を読む
    // （最初の MAX_FILES 個だけでなく、外側の上限で最大約 500 ファイル）。さもないと 51〜500 個の未追跡
    // ファイルがあるワークスペースが、ヘッダーに例えば「60 files changed, +50 lines」と表示され — +50 は
    // 最初の 50 ファイル分だけで、残り 10 ファイルの寄与が抜ける。並行数は MAX_FILES に制限するので、
    // 低速経路の範囲に未追跡ファイルがいくつあっても、ピークのヒープは
    // `MAX_FILES * UNTRACKED_READ_CHUNK_BYTES`（約 3.2 MB）程度に収まる。
    const lineStats = await mapWithConcurrency(
      untrackedPaths,
      MAX_FILES,
      (relPath) => countUntrackedLines(path.join(gitRoot, relPath)),
    );
    for (const s of lineStats) stats.linesAdded += s.added;

    // Per-file rendering still caps at MAX_FILES — only the first
    // `remainingSlots` untracked entries become visible rows. The rest are
    // already folded into `linesAdded` above and into `filesCount`, so
    // `hiddenCount` covers them faithfully on the renderer side.
    // （日本語）ファイルごとの表示は引き続き MAX_FILES で上限を設ける — 最初の `remainingSlots` 個の
    // 未追跡エントリだけが表示行になる。残りは上の `linesAdded` と `filesCount` に既に含まれているので、
    // 描画側の `hiddenCount` がそれらを正しく扱う。
    const remainingSlots = Math.max(0, MAX_FILES - perFileStats.size);
    const visibleCount = Math.min(remainingSlots, untrackedPaths.length);
    for (let i = 0; i < visibleCount; i++) {
      const relPath = untrackedPaths[i] ?? '';
      const u = lineStats[i] ?? {
        added: 0,
        isBinary: false,
        truncated: false,
      };
      perFileStats.set(relPath, {
        added: u.added,
        removed: 0,
        isBinary: u.isBinary,
        isUntracked: true,
        truncated: u.truncated,
      });
    }
  }

  return { stats, perFileStats };
}

/**
 * Fetch structured hunks for the current working tree vs HEAD. Separate
 * from `fetchGitDiff` so callers that only need stats do not pay the full
 * diff cost.
 *
 * NOTE on memory: this reads the full `git diff HEAD` stdout via `execFile`
 * before applying parser caps (`MAX_FILES`, `MAX_DIFF_SIZE_BYTES`,
 * `MAX_LINES_PER_FILE`). For very large diffs we can buffer up to the
 * `runGit` `maxBuffer` (64 MB) before dropping content. Streaming the
 * parser would let us terminate `git` early at `MAX_FILES`; that's a
 * reasonable follow-up but out of scope for this utility's first cut.
 *
 * 日本語
 * 現在の作業ツリーと HEAD の構造化ハンクを取得する。集計だけが必要な呼び出し元が差分全体のコストを
 * 払わずに済むよう、`fetchGitDiff` とは分けている。
 *
 * メモリに関する注意: パーサの上限（`MAX_FILES`、`MAX_DIFF_SIZE_BYTES`、`MAX_LINES_PER_FILE`）を
 * 適用する前に、`git diff HEAD` の stdout 全体を `execFile` で読み込む。非常に大きな差分では、内容を
 * 捨てる前に `runGit` の `maxBuffer`（64 MB）までバッファすることがある。パーサをストリーミング化すれば
 * `MAX_FILES` の時点で `git` を早期終了できる。妥当な改善案だが、このユーティリティの最初の版の範囲外。
 * 【補足】戻り値は「ファイルパス → ハンク配列」の Map。リポジトリ外/一時状態/失敗時は空の Map。
 */
export async function fetchGitDiffHunks(
  cwd: string,
): Promise<Map<string, Hunk[]>> {
  // Walk ancestors once; reuse for the transient-state probe and the diff
  // call. Running from the repo root also keeps hunk keys repo-root-relative
  // regardless of which subdirectory the caller is in.
  // （日本語）祖先を 1 回だけ辿り、一時状態の確認と diff 呼び出しで再利用する。リポジトリルートから実行
  // することで、呼び出し元がどのサブディレクトリにいてもハンクのキーがルート相対に保たれる。
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return new Map();
  if (await isInTransientGitState(gitRoot)) return new Map();

  // Plain `git diff` honors both `GIT_EXTERNAL_DIFF` / `diff.<name>.command`
  // (blocked by `--no-ext-diff`) AND .gitattributes-driven textconv filters
  // like `diff.<name>.textconv` (blocked by `--no-textconv`) — independent
  // command-execution surfaces, both of which we have to disable on this
  // read-only utility. The stats variants in `fetchGitDiff` already bypass
  // both, but plain diff fires both unless told not to.
  // （日本語）素の `git diff` は `GIT_EXTERNAL_DIFF` / `diff.<name>.command`（`--no-ext-diff` で防ぐ）と、
  // .gitattributes による `diff.<name>.textconv` のような textconv フィルタ（`--no-textconv` で防ぐ）の
  // 「両方」に従う — 独立したコマンド実行の入口で、この読み取り専用ユーティリティでは両方とも無効化しなければ
  // ならない。`fetchGitDiff` の集計系は既に両方を迂回するが、素の diff は指示しない限り両方を発動する。
  const diffOut = await runGit(
    ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', 'HEAD'],
    gitRoot,
  );
  if (diffOut == null) return new Map();
  return parseGitDiff(diffOut);
}

/**
 * Fetch structured hunks for a single file (working tree vs HEAD). Cheaper than
 * `fetchGitDiffHunks`, which diffs the whole tree — this is for on-demand
 * rendering of one file in the diff viewer.
 *
 * `filePath` may be a repo-root-relative path or an absolute path inside the
 * repo (the daemon passes the workspace-sandboxed absolute path). Relative
 * inputs reject absolute prefixes, drive letters, and `..` traversal; absolute
 * inputs are rejected when they fall outside the git root. Both forms are
 * normalized to a git-root-relative path before any git call, so the path can
 * never escape the repository.
 *
 * Untracked files (which `git diff HEAD` omits) are synthesized as a single
 * all-added hunk by reading the file, so the viewer can show new files like any
 * other addition. `truncated` is set whenever the per-file caps cut content on
 * either path (parser cap for tracked diffs, byte/line caps for synthesized
 * untracked ones). Returns `null` for non-repos, transient states, paths
 * outside the repo, binary or unreadable untracked files, and tracked files
 * with no changes.
 *
 * 日本語
 * 1 ファイル分（作業ツリー vs HEAD）の構造化ハンクを取得する。ツリー全体の差分を取る
 * `fetchGitDiffHunks` より安価 — 差分ビューアで 1 ファイルをオンデマンド表示するためのもの。
 *
 * `filePath` はリポジトリルート相対パスか、リポジトリ内の絶対パス（daemon はワークスペースのサンドボックス
 * 内の絶対パスを渡す）。相対入力は絶対パスの接頭辞、ドライブレター、`..` による遡りを拒否し、絶対入力は
 * git ルートの外なら拒否する。どちらの形も git 呼び出しの前に git ルート相対パスへ正規化されるので、
 * パスがリポジトリの外に出ることは無い。
 *
 * 未追跡ファイル（`git diff HEAD` は含めない）は、ファイルを読んで「全行追加」の単一ハンクとして合成し、
 * ビューアが新規ファイルも他の追加と同様に表示できるようにする。`truncated` は、どちらの経路でも
 * ファイルごとの上限で内容が切られたときに設定される（追跡中の差分はパーサの上限、合成した未追跡ファイルは
 * バイト/行の上限）。リポジトリ外、一時状態、リポジトリ外のパス、バイナリまたは読めない未追跡ファイル、
 * 変更の無い追跡ファイルでは `null` を返す。
 * 【補足】oldPath はリネームの場合のリネーム前パス（PerFileStats.oldPath）。渡すと `-M` 付きで旧→新の
 * 差分を取る（新パスが「全行追加」として表示されるのを防ぐ）。
 */
export async function fetchGitDiffHunksForFile(
  cwd: string,
  filePath: string,
  oldPath?: string,
): Promise<GitDiffFileHunks | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  const relPath = toRepoRelativePath(gitRoot, filePath);
  if (relPath === null) return null;
  if (await isInTransientGitState(gitRoot)) return null;

  // For a rename, include the pre-rename path with rename detection so git
  // diffs old→new content instead of reporting the new path as fully added
  // (a single-path pathspec defeats rename detection).
  // （日本語）リネームの場合は、リネーム前のパスをリネーム検出（-M）付きで含め、git が新しいパスを
  // 「全行追加」と報告するのではなく旧→新の内容を比較するようにする（単一パスの pathspec では
  // リネーム検出が働かない）。
  const oldRelPath =
    oldPath != null ? toRepoRelativePath(gitRoot, oldPath) : null;
  const diffArgs = [
    '--no-optional-locks',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
  ];
  if (oldRelPath != null) diffArgs.push('-M');
  diffArgs.push('HEAD', '--');
  if (oldRelPath != null) diffArgs.push(oldRelPath);
  diffArgs.push(relPath);
  const diffOut = await runGit(diffArgs, gitRoot);
  if (diffOut == null) return null;
  const truncatedPaths = new Set<string>();
  const parsed = parseGitDiff(diffOut, truncatedPaths);
  // A single-file diff yields at most one entry; return its hunks regardless of
  // the exact header key (which may carry rename / C-style-quote formatting).
  // （日本語）単一ファイルの差分ではエントリは高々 1 つ。ヘッダーの正確なキー（リネームや C 形式の引用符
  // 付きの書式を含み得る）に関係なく、そのハンクを返す。
  // 【補足】entries().next().value は Map の最初の [キー, 値] を取り出すイテレータ操作。
  if (parsed.size > 0) {
    const [key, hunks] = parsed.entries().next().value as [string, Hunk[]];
    return { hunks: hunks ?? [], truncated: truncatedPaths.has(key) };
  }

  // No tracked diff: synthesize an all-added hunk only for a genuinely
  // untracked (and not ignored) file, matching the `--exclude-standard` listing
  // that drives the diff file list. A tracked-but-unchanged or ignored file
  // yields nothing here and returns null.
  // （日本語）追跡中の差分が無い: 本当に未追跡（かつ無視対象でない）ファイルの場合だけ「全行追加」の
  // ハンクを合成する。差分ファイル一覧を作る `--exclude-standard` の一覧と一致させるため。追跡中で
  // 未変更のファイルや無視対象のファイルはここでは何も生まず、null を返す。
  const untrackedOut = await runGit(
    [
      '--no-optional-locks',
      'ls-files',
      '--others',
      '--exclude-standard',
      '--',
      relPath,
    ],
    gitRoot,
  );
  if (untrackedOut && untrackedOut.trim().length > 0) {
    return synthesizeUntrackedHunk(gitRoot, relPath);
  }
  return null;
}

/**
 * Normalize a caller-supplied path (relative or absolute) to a git-root-relative
 * path, or `null` when it escapes the repo. Relative inputs reject absolute
 * prefixes, drive letters, and `..` segments; absolute inputs are mapped through
 * `path.relative` and rejected when the result climbs out of the root.
 *
 * 日本語
 * 呼び出し元が渡したパス（相対または絶対）を git ルート相対パスに正規化する。リポジトリの外に出る場合は
 * `null`。相対入力は絶対パスの接頭辞、ドライブレター、`..` セグメントを拒否し、絶対入力は
 * `path.relative` で変換して、結果がルートの外へ遡る場合は拒否する。
 * 【補足】パストラバーサル（`../../etc/passwd` のような指定）を防ぐセキュリティ上の関数。
 */
function toRepoRelativePath(gitRoot: string, filePath: string): string | null {
  if (!path.isAbsolute(filePath)) {
    if (filePath.length === 0) return null;
    if (filePath.startsWith('/') || filePath.startsWith('\\')) return null;
    if (/^[A-Za-z]:/.test(filePath)) return null;
    if (filePath.split(/[\\/]/).some((segment) => segment === '..'))
      return null;
    return filePath;
  }
  const rel = path.relative(gitRoot, filePath);
  // Reject only a real climb-out (`..` or `../…`), not a literal `..foo`
  // filename at the root, which a bare `startsWith('..')` would over-reject.
  // （日本語）本当の遡り（`..` または `../…`）だけを拒否する。ルートにある `..foo` という文字どおりの
  // ファイル名は拒否しない（単純な `startsWith('..')` だと過剰に拒否してしまう）。
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  )
    return null;
  return rel;
}

/**
 * Build a single all-added hunk from an untracked file's content, capped by
 * `MAX_DIFF_SIZE_BYTES` / `MAX_LINES_PER_FILE` — `truncated` reports when
 * either cap actually cut content, so the caller can say so instead of
 * presenting a silently incomplete file. Binary or unreadable files return
 * `null` so the caller surfaces them without an inline diff.
 *
 * 日本語
 * 未追跡ファイルの内容から「全行追加」の単一ハンクを組み立てる。`MAX_DIFF_SIZE_BYTES` /
 * `MAX_LINES_PER_FILE` で上限を設け、どちらかの上限で実際に内容が切られたら `truncated` で報告する —
 * 呼び出し元が黙って不完全なファイルを見せるのではなく、その旨を伝えられるように。バイナリや読めない
 * ファイルは `null` を返し、呼び出し元はインライン差分無しで表示する。
 */
async function synthesizeUntrackedHunk(
  gitRoot: string,
  filePath: string,
): Promise<GitDiffFileHunks | null> {
  const absPath = path.join(gitRoot, filePath);
  // lstat before open: `ls-files --others` can list FIFOs whose open() blocks
  // forever waiting on a writer. Gate on regular files (as countUntrackedLines
  // does) so expanding an untracked FIFO can't hang the daemon's event loop.
  // （日本語）open の前に lstat する: `ls-files --others` は FIFO を列挙し得て、その open() は書き手を
  // 待って永遠にブロックする。（countUntrackedLines と同様に）通常ファイルだけを通すことで、未追跡の FIFO を
  // 展開しても daemon のイベントループが固まらないようにする。
  try {
    const lst = await lstat(absPath);
    if (!lst.isFile()) return null;
  } catch {
    return null;
  }
  // O_NOFOLLOW closes the TOCTOU window between the lstat above and the
  // open — where the flag does not exist (Windows) the helper compensates
  // with an identity re-check (#8227).
  // （日本語）O_NOFOLLOW は上の lstat と open の間の TOCTOU（確認と使用の時間差）の隙を塞ぐ — その
  // フラグが無い環境（Windows）では、ヘルパーが同一性の再確認で補う（#8227）。
  const fh = await openUntrackedForDiffRead(absPath);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const cap = Math.min(st.size, MAX_DIFF_SIZE_BYTES);
    const buf = Buffer.allocUnsafe(cap);
    let offset = 0;
    while (offset < cap) {
      const { bytesRead } = await fh.read(buf, offset, cap - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    // Binary sniff on the same window git uses (a NUL in the first 8 KB).
    // （日本語）git と同じ範囲でバイナリ判定する（先頭 8 KB に NUL があるか）。
    const sniffEnd = Math.min(offset, BINARY_SNIFF_BYTES);
    for (let i = 0; i < sniffEnd; i++) {
      if (buf[i] === 0) return null;
    }
    const lines = buf.toString('utf8', 0, offset).split('\n');
    // Drop the trailing empty element produced by a final newline.
    // （日本語）末尾の改行によって生じる最後の空要素を落とす。
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const capped = lines.slice(0, MAX_LINES_PER_FILE);
    const truncated =
      st.size > MAX_DIFF_SIZE_BYTES || lines.length > capped.length;
    if (capped.length === 0) return { hunks: [], truncated };
    return {
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: capped.length,
          lines: capped.map((line) => '+' + line),
        },
      ],
      truncated,
    };
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Parse `git diff --numstat -z` output.
 *
 * Wire format (stable per `git-diff(1)`):
 * - Non-rename:  `<added>\t<removed>\t<path>\0`
 * - Rename:      `<added>\t<removed>\t\0<oldpath>\0<newpath>\0`
 *
 * Using `-z` (vs the default newline-delimited form) keeps paths byte-accurate:
 * tabs, newlines, and non-ASCII characters all round-trip without git's
 * C-style quoting, so `perFileStats` keys match the real on-disk filenames.
 *
 * Binary files use `-` for both counts. Only the first `MAX_FILES` entries are
 * retained in `perFileStats`; totals account for every entry.
 *
 * 日本語
 * `git diff --numstat -z` の出力を解析する。
 *
 * 出力形式（`git-diff(1)` で安定）:
 * - リネーム以外: `<added>\t<removed>\t<path>\0`
 * - リネーム:     `<added>\t<removed>\t\0<oldpath>\0<newpath>\0`
 *
 * （デフォルトの改行区切りではなく）`-z` を使うことでパスがバイト単位で正確に保たれる: タブ、改行、
 * 非 ASCII 文字が git の C 形式の引用符付けなしにそのまま往復するので、`perFileStats` のキーが
 * ディスク上の実ファイル名と一致する。
 *
 * バイナリファイルは両方の数に `-` を使う。`perFileStats` に保持するのは最初の `MAX_FILES` 件だけで、
 * 合計はすべてのエントリを数える。
 * 【注意: 実装との差異】この JSDoc は位置的には NumstatEntry インターフェースの直前にあるが、内容は
 * 下の forEachNumstatEntry() / parseGitNumstat() の説明である。
 */
interface NumstatEntry {
  path: string;
  oldPath?: string;
  added: number;
  removed: number;
  isBinary: boolean;
}

// 【補足】numstat の -z 出力を NUL で分割し、1 エントリずつ visit コールバックに渡す。
// path が空のトークンはリネームの印で、続く 2 トークン（旧パス・新パス）を pending/renameOld で
// 組み立ててから visit する（小さな状態機械）。
// `Omit<T, K>` は型 T からプロパティ K を除いた型を作るユーティリティ型。
function forEachNumstatEntry(
  stdout: string,
  visit: (entry: NumstatEntry) => void,
): void {
  const tokens = stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();

  let pending: Omit<NumstatEntry, 'path' | 'oldPath'> | null = null;
  let renameOld: string | null = null;

  for (const token of tokens) {
    if (pending) {
      if (renameOld === null) {
        renameOld = token;
        continue;
      }
      visit({ ...pending, path: token, oldPath: renameOld });
      pending = null;
      renameOld = null;
      continue;
    }

    const firstTab = token.indexOf('\t');
    if (firstTab < 0) continue;
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab < 0) continue;
    const addStr = token.slice(0, firstTab);
    const remStr = token.slice(firstTab + 1, secondTab);
    const path = token.slice(secondTab + 1);
    const isBinary = addStr === '-' || remStr === '-';
    const added = isBinary ? 0 : parseInt(addStr, 10) || 0;
    const removed = isBinary ? 0 : parseInt(remStr, 10) || 0;

    if (path === '') {
      pending = { added, removed, isBinary };
      continue;
    }
    visit({ path, added, removed, isBinary });
  }
}

// 【補足】numstat 出力から GitDiffResult を作る。合計はすべてのエントリで計算し、perFileStats には
// 最初の MAX_FILES 件だけを入れる。内部関数 commitEntry は外側の変数（added 等）を更新するクロージャ。
// 呼び出し元: fetchGitDiff()、packages/cli/src/serve/routes/ssh-workspace.ts。
export function parseGitNumstat(stdout: string): GitDiffResult {
  let added = 0;
  let removed = 0;
  let validFileCount = 0;
  const perFileStats = new Map<string, PerFileStats>();

  forEachNumstatEntry(stdout, (entry) => {
    commitEntry(
      entry.path,
      entry.added,
      entry.removed,
      entry.isBinary,
      entry.oldPath,
    );
  });

  function commitEntry(
    filePath: string,
    fileAdded: number,
    fileRemoved: number,
    isBinary: boolean,
    oldPath?: string,
  ): void {
    validFileCount++;
    added += fileAdded;
    removed += fileRemoved;
    if (perFileStats.size < MAX_FILES) {
      perFileStats.set(filePath, {
        added: fileAdded,
        removed: fileRemoved,
        isBinary,
        ...(oldPath ? { oldPath } : {}),
      });
    }
  }

  return {
    stats: {
      filesCount: validFileCount,
      linesAdded: added,
      linesRemoved: removed,
    },
    perFileStats,
  };
}

/**
 * Parse unified diff output into per-file hunks.
 *
 * Limits applied:
 * - Stop once `MAX_FILES` files have been collected.
 * - Skip files whose raw diff exceeds `MAX_DIFF_SIZE_BYTES`.
 * - Truncate per-file content at `MAX_LINES_PER_FILE` lines; when
 *   `truncatedPaths` is provided, every file that actually lost lines to that
 *   cap is recorded there so callers can surface the truncation instead of
 *   presenting a silently incomplete diff.
 *
 * 日本語
 * unified diff 形式の出力をファイルごとのハンクに解析する。
 *
 * 適用する上限:
 * - `MAX_FILES` 個のファイルを集めたら止める。
 * - 生の差分が `MAX_DIFF_SIZE_BYTES` を超えるファイルはスキップする。
 * - ファイルごとの内容を `MAX_LINES_PER_FILE` 行で切り詰める。`truncatedPaths` が渡されていれば、その
 *   上限で実際に行を失ったファイルをすべてそこに記録し、呼び出し元が黙って不完全な差分を見せるのではなく
 *   切り詰めを表示できるようにする。
 * 【補足】出力引数（truncatedPaths）に結果を書き込む設計。Java の「戻り値 + 副作用でコレクションに追加」と同じ。
 */
export function parseGitDiff(
  stdout: string,
  truncatedPaths?: Set<string>,
): Map<string, Hunk[]> {
  const result = new Map<string, Hunk[]>();
  if (!stdout.trim()) return result;

  // 【補足】`m` フラグ付き正規表現で、各行頭の "diff --git " を境にファイル単位へ分割する。
  const fileDiffs = stdout.split(/^diff --git /m).filter(Boolean);

  for (const fileDiff of fileDiffs) {
    if (result.size >= MAX_FILES) break;
    // Use UTF-8 byte length (not JS string .length, which counts UTF-16 code
    // units) so the cap matches the documented `MAX_DIFF_SIZE_BYTES` semantic
    // on non-ASCII diffs.
    // （日本語）（UTF-16 のコード単位を数える JS 文字列の .length ではなく）UTF-8 のバイト長を使い、
    // 非 ASCII の差分でも上限が文書どおりの `MAX_DIFF_SIZE_BYTES`（バイト数）の意味になるようにする。
    if (Buffer.byteLength(fileDiff, 'utf8') > MAX_DIFF_SIZE_BYTES) continue;

    const lines = fileDiff.split('\n');
    // The `diff --git a/X b/Y` header is ambiguous for paths that contain
    // ` b/` (e.g. `a b/c.txt` yields `diff --git a/a b/c.txt b/a b/c.txt`).
    // Prefer the unambiguous metadata that follows: `rename to`, `copy to`,
    // or the `+++ b/<path>` / `--- a/<path>` lines. Git appends a trailing
    // TAB to those paths when they contain whitespace — that's our real
    // end-of-path marker.
    // （日本語）`diff --git a/X b/Y` ヘッダーは ` b/` を含むパスで曖昧になる（例: `a b/c.txt` は
    // `diff --git a/a b/c.txt b/a b/c.txt` になる）。後続の曖昧さの無いメタデータ — `rename to`、
    // `copy to`、または `+++ b/<path>` / `--- a/<path>` 行 — を優先する。git はパスが空白を含むとき
    // 末尾に TAB を付けるので、それが本当のパスの終端の目印になる。
    const filePath = extractFilePath(lines);
    if (filePath === null) continue;

    const fileHunks: Hunk[] = [];
    let currentHunk: Hunk | null = null;
    let lineCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const hunkMatch = line.match(
        /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/,
      );
      if (hunkMatch) {
        if (currentHunk) fileHunks.push(currentHunk);
        currentHunk = {
          oldStart: parseInt(hunkMatch[1] ?? '0', 10),
          oldLines: parseInt(hunkMatch[2] ?? '1', 10),
          newStart: parseInt(hunkMatch[3] ?? '0', 10),
          newLines: parseInt(hunkMatch[4] ?? '1', 10),
          lines: [],
        };
        continue;
      }

      // Pre-hunk metadata is only skipped before the first `@@` header. Once
      // inside a hunk, a line like `---foo` is a removed source line whose
      // content happens to start with `---`, and must not be dropped.
      // （日本語）ハンク前のメタデータを読み飛ばすのは最初の `@@` ヘッダーより前だけ。ハンク内に入った後の
      // `---foo` のような行は、内容がたまたま `---` で始まる削除行であり、落としてはならない。
      if (!currentHunk) {
        continue;
      }

      if (
        line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ')
      ) {
        if (lineCount >= MAX_LINES_PER_FILE) {
          // A content line exists beyond the cap, so this file's hunks are
          // genuinely incomplete (an exactly-at-cap diff never reaches here).
          // （日本語）上限を超えた位置に内容行があるので、このファイルのハンクは本当に不完全（ちょうど上限
          // ぴったりの差分はここに来ない）。
          truncatedPaths?.add(filePath);
          break;
        }
        // Force a flat string copy to break V8 sliced-string references so the
        // whole raw diff can be GC'd once parsing finishes.
        // （日本語）フラットな文字列コピーを強制して V8 のスライス文字列（sliced string）の参照を断ち、
        // 解析終了後に生の差分全体がガベージコレクトされるようにする。
        // 【補足】V8 は部分文字列を元の大きな文字列への参照として持つことがあり、小さな行が残るだけで
        // 巨大な元文字列がメモリに残ってしまう。'' + line で独立した文字列にしている。
        currentHunk.lines.push('' + line);
        lineCount++;
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file" — metadata the viewer renders as a
        // marker. Keep it so a trailing-newline-only edit isn't shown as
        // identical removed/added lines. Not counted against the content cap.
        // （日本語）"\ No newline at end of file" — ビューアが目印として表示するメタデータ。末尾の改行だけを
        // 変えた編集が、同一内容の削除行/追加行として表示されないよう保持する。内容行の上限には数えない。
        currentHunk.lines.push('' + line);
      }
    }

    if (currentHunk) fileHunks.push(currentHunk);
    if (fileHunks.length > 0) result.set(filePath, fileHunks);
  }

  return result;
}

/**
 * Decode a path field from a `diff --git` header — handles both unquoted
 * (`b/foo.txt`) and C-style quoted (`"b/tab\there.txt"`) forms.
 *
 * Git wraps a path in `"..."` and applies C-style escaping (`\t`, `\n`,
 * `\r`, `\"`, `\\`, plus octal `\NNN` for non-ASCII bytes) whenever the
 * raw path contains a character that breaks the simple space-delimited
 * format. `core.quotepath=false` disables ONLY the octal escaping for
 * non-ASCII bytes; control chars and quotes are still escaped, so we
 * must decode them ourselves to preserve the real on-disk filename.
 *
 * Octal escapes are decoded as raw byte values then UTF-8-decoded en
 * masse so multi-byte sequences like `\346\226\207` (文) round-trip
 * correctly even though we never set quotepath=true ourselves.
 *
 * 日本語
 * `diff --git` ヘッダーのパス欄をデコードする — 引用符なし（`b/foo.txt`）と C 形式の引用符付き
 * （`"b/tab\there.txt"`）の両方を扱う。
 *
 * 生のパスが単純なスペース区切り形式を壊す文字を含むとき、git はパスを `"..."` で囲み、C 形式の
 * エスケープ（`\t`、`\n`、`\r`、`\"`、`\\`、および非 ASCII バイトの 8 進 `\NNN`）を適用する。
 * `core.quotepath=false` が無効にするのは非 ASCII バイトの 8 進エスケープ「だけ」で、制御文字や引用符は
 * 依然としてエスケープされるので、ディスク上の実ファイル名を保つには自分でデコードしなければならない。
 *
 * 8 進エスケープは生のバイト値としてデコードしてから、まとめて UTF-8 デコードするので、自分では
 * quotepath=true を設定しなくても `\346\226\207`（文）のようなマルチバイト列が正しく往復する。
 * 【補足】呼び出し元: extractFilePath()（このファイル内）、packages/cli/src/commands/review/lib/diff-plan.ts。
 */
export function unquoteCStylePath(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"') || s.length < 2) return s;
  const inner = s.slice(1, -1);
  // Build raw bytes first so octal `\NNN` sequences (each one byte of a
  // potentially multi-byte UTF-8 character) reassemble correctly. We walk by
  // Unicode code points (not UTF-16 code units), so non-BMP characters such as
  // emoji that may appear inside a quoted path under `core.quotepath=false`
  // round-trip through UTF-8 instead of being split into lone surrogates.
  // （日本語）まず生のバイト列を組み立て、8 進 `\NNN` 列（それぞれマルチバイト UTF-8 文字の 1 バイト
  // かもしれない）が正しく再構成されるようにする。（UTF-16 のコード単位ではなく）Unicode のコードポイント
  // 単位で走査するので、`core.quotepath=false` のとき引用符付きパス内に現れ得る絵文字のような BMP 外の
  // 文字も、孤立したサロゲートに分割されずに UTF-8 を経由して往復する。
  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const c = inner.charCodeAt(i);
    if (c !== 0x5c /* '\' */) {
      const cp = inner.codePointAt(i);
      if (cp === undefined) {
        i++;
        continue;
      }
      const ch = String.fromCodePoint(cp);
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += ch.length;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      i++;
      continue;
    }
    switch (next) {
      case 'a':
        bytes.push(0x07);
        i += 2;
        break;
      case 'b':
        bytes.push(0x08);
        i += 2;
        break;
      case 'f':
        bytes.push(0x0c);
        i += 2;
        break;
      case 'v':
        bytes.push(0x0b);
        i += 2;
        break;
      case 't':
        bytes.push(0x09);
        i += 2;
        break;
      case 'n':
        bytes.push(0x0a);
        i += 2;
        break;
      case 'r':
        bytes.push(0x0d);
        i += 2;
        break;
      case '"':
        bytes.push(0x22);
        i += 2;
        break;
      case '\\':
        bytes.push(0x5c);
        i += 2;
        break;
      default:
        if (next >= '0' && next <= '7') {
          let octal = '';
          while (
            octal.length < 3 &&
            i + 1 + octal.length < inner.length &&
            (inner[i + 1 + octal.length] ?? '') >= '0' &&
            (inner[i + 1 + octal.length] ?? '') <= '7'
          ) {
            octal += inner[i + 1 + octal.length];
          }
          bytes.push(parseInt(octal, 8) & 0xff);
          i += 1 + octal.length;
        } else {
          bytes.push(...Buffer.from(next, 'utf8'));
          i += 2;
        }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Extract the real filename from a `diff --git` file block, avoiding the
 * ambiguity of `diff --git a/X b/Y` when `X` itself contains ` b/`.
 *
 * Preference order:
 *   1. `rename to <path>` / `copy to <path>` — the authoritative new name.
 *   2. `+++ b/<path>` — the new-side path for in-place modifications. When
 *      the file was deleted the line reads `+++ /dev/null`; we then fall back
 *      to `--- a/<path>` for the old name.
 *   3. `--- a/<path>` alone — for the rare case where `+++` is absent.
 *
 * Each candidate path goes through `stripTab` (cut at the trailing TAB git
 * appends after whitespace-containing paths) and `unquoteCStylePath`
 * (decode `"..."` C-quoted form for paths whose raw bytes include tabs,
 * newlines, quotes, or non-ASCII characters that core.quotepath does not
 * suppress). Without the unquote step, fetchGitDiffHunks would silently
 * drop hunks for any tracked file whose name contains those characters.
 *
 * Returns `null` when the block has no hunks or no recognizable path line
 * (mode-only changes, for example).
 *
 * 日本語
 * `diff --git` のファイルブロックから本当のファイル名を取り出す。`X` 自体が ` b/` を含むときの
 * `diff --git a/X b/Y` の曖昧さを避ける。
 *
 * 優先順位:
 *   1. `rename to <path>` / `copy to <path>` — 信頼できる新しい名前。
 *   2. `+++ b/<path>` — その場での変更の新側パス。ファイルが削除された場合その行は `+++ /dev/null`
 *      になるので、旧名を得るために `--- a/<path>` にフォールバックする。
 *   3. `--- a/<path>` のみ — `+++` が無い稀なケース用。
 *
 * 各候補パスは `stripTab`（空白を含むパスの後ろに git が付ける末尾 TAB で切る）と `unquoteCStylePath`
 * （生のバイトがタブ、改行、引用符、または core.quotepath が抑止しない非 ASCII 文字を含むパスの
 * `"..."` C 形式引用をデコード）を通す。unquote の手順が無いと、fetchGitDiffHunks はそうした文字を
 * 名前に含む追跡ファイルのハンクを黙って落としてしまう。
 *
 * ブロックにハンクが無いか、認識できるパス行が無い場合（例えばモードだけの変更）は `null` を返す。
 */
function extractFilePath(lines: string[]): string | null {
  let plus: string | null = null;
  let minus: string | null = null;
  let renameTo: string | null = null;
  let copyTo: string | null = null;
  for (const line of lines) {
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('+++ ')) plus = line.slice(4);
    else if (line.startsWith('--- ')) minus = line.slice(4);
    else if (line.startsWith('rename to ')) renameTo = line.slice(10);
    else if (line.startsWith('copy to ')) copyTo = line.slice(8);
  }
  const stripTab = (s: string): string => {
    const t = s.indexOf('\t');
    return t >= 0 ? s.slice(0, t) : s;
  };
  // Strip the TAB-end-of-path marker first, then C-unquote — git emits the
  // TAB AFTER the closing quote on quoted paths.
  // （日本語）まずパス終端の TAB を取り除き、その後で C 形式の引用を外す — 引用符付きパスでは git は
  // 閉じ引用符の「後」に TAB を出力するため。
  const normalize = (s: string): string => unquoteCStylePath(stripTab(s));
  if (renameTo !== null) return normalize(renameTo);
  if (copyTo !== null) return normalize(copyTo);
  if (plus !== null) {
    const p = normalize(plus);
    if (p !== '/dev/null' && p.startsWith('b/')) return p.slice(2);
    // Deleted file — fall back to the old path.
    // （日本語）削除されたファイル — 旧パスにフォールバックする。
    if (minus !== null) {
      const m = normalize(minus);
      if (m !== '/dev/null' && m.startsWith('a/')) return m.slice(2);
    }
    return null;
  }
  if (minus !== null) {
    const m = normalize(minus);
    if (m !== '/dev/null' && m.startsWith('a/')) return m.slice(2);
  }
  return null;
}

/**
 * Parse `git diff --shortstat` output, e.g.
 * ` 3 files changed, 42 insertions(+), 7 deletions(-)`.
 *
 * The regex is anchored (line start/end with the `m` flag) and uses single
 * literal spaces plus bounded `\d{1,10}` digit runs. This closes CodeQL alert
 * #137: the previous unanchored form with `\s+` and `\d+` in nested optional
 * groups could backtrack polynomially on crafted strings of `0`s.
 *
 * 日本語
 * `git diff --shortstat` の出力（例: ` 3 files changed, 42 insertions(+), 7 deletions(-)`）を解析する。
 *
 * 正規表現は（`m` フラグで行頭/行末に）アンカーし、単一のリテラル空白と長さを制限した `\d{1,10}` の
 * 数字列を使う。これで CodeQL アラート #137 を解消している: 以前の、入れ子の省略可能グループ内で `\s+` と
 * `\d+` を使うアンカー無しの形は、`0` を並べた細工文字列で多項式時間のバックトラックを起こし得た
 * （ReDoS: 正規表現によるサービス拒否）。
 * 【補足】マッチしなければ null（呼び出し元 fetchGitDiff は EMPTY_STATS にフォールバック）。
 */
export function parseShortstat(stdout: string): GitDiffStats | null {
  const match = stdout.match(
    /^ ?(\d{1,10}) files? changed(?:, (\d{1,10}) insertions?\(\+\))?(?:, (\d{1,10}) deletions?\(-\))?$/m,
  );
  if (!match) return null;
  return {
    filesCount: parseInt(match[1] ?? '0', 10),
    linesAdded: parseInt(match[2] ?? '0', 10),
    linesRemoved: parseInt(match[3] ?? '0', 10),
  };
}

/**
 * Parse `git diff HEAD --name-status -z` output and return the paths whose
 * status is `D` (deleted in the worktree).
 *
 * Wire format with `-z`: `<status>\0<path>\0` per entry, except renames and
 * copies which span three tokens: `R<score>\0<oldpath>\0<newpath>\0` (and
 * `C<score>\0...`). We only care about deletions here, so renames/copies
 * are walked past — neither half of a rename pair is "deleted" in the
 * user-facing sense (the file still exists under the new name).
 *
 * 日本語
 * `git diff HEAD --name-status -z` の出力を解析し、ステータスが `D`（作業ツリーで削除）のパスを返す。
 *
 * `-z` 付きの形式: エントリごとに `<status>\0<path>\0`。ただしリネームとコピーは 3 トークンにまたがる:
 * `R<score>\0<oldpath>\0<newpath>\0`（および `C<score>\0...`）。ここで関心があるのは削除だけなので、
 * リネーム/コピーは読み飛ばす — リネームの組のどちらも、ユーザーから見た意味では「削除」ではない
 * （ファイルは新しい名前で存在し続ける）。
 */
export function parseDeletedFromNameStatus(stdout: string): Set<string> {
  const tokens = stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();

  const deleted = new Set<string>();
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i] ?? '';
    i++;
    if (status === '') continue;
    const head = status[0];
    // Rename / copy entries are followed by TWO path tokens.
    // （日本語）リネーム/コピーのエントリの後には「2 つ」のパストークンが続く。
    if (head === 'R' || head === 'C') {
      i += 2;
      continue;
    }
    const path = tokens[i] ?? '';
    i++;
    if (head === 'D' && path !== '') deleted.add(path);
  }
  return deleted;
}

// 【補足】NUL 区切り出力の要素数を数える（配列を作らずに数えるので、巨大な未追跡一覧でも軽い）。
function countNulDelimited(stdout: string | null): number {
  if (!stdout) return 0;
  let count = 0;
  for (let i = 0; i < stdout.length; i++) {
    if (stdout.charCodeAt(i) === 0) count++;
  }
  return count;
}

function splitNulDelimited(stdout: string | null): string[] {
  if (!stdout) return [];
  return stdout.split('\0').filter(Boolean);
}

// 【補足】countUntrackedLines() の結果（未追跡ファイル 1 つ分の行数集計）。
interface UntrackedLineStats {
  added: number;
  isBinary: boolean;
  /** `true` when the file was larger than the read cap so `added` is a lower
   *  bound (the caller is expected to surface this so the user knows).
   *  （日本語）ファイルが読み取り上限より大きく、`added` が下限値であるとき `true`（呼び出し元は
   *  ユーザーに分かるよう表示することが期待される）。 */
  truncated: boolean;
}

/**
 * Count lines in an untracked file so the /diff totals include it. Reads up
 * to `UNTRACKED_READ_CAP_BYTES`, bails on NUL in the first `BINARY_SNIFF_BYTES`
 * (git's own heuristic), and swallows read errors into a zero-result so one
 * unreadable file can't block the whole command. `truncated` is set when
 * `fstat(size) > bytesRead`, so the UI can mark partial counts honestly
 * instead of silently under-reporting a 10 MB log as `+20k`.
 *
 * Uses `lstat` before `open` to gate on regular files only — git's
 * `ls-files --others` can list FIFOs (whose `open()` would block forever
 * waiting on a writer) and symlinks (whose target may live outside the
 * worktree). Symlinks and non-regular files render as binary `~` rows.
 *
 * 日本語
 * /diff の合計に含めるため、未追跡ファイルの行数を数える。`UNTRACKED_READ_CAP_BYTES` まで読み、先頭
 * `BINARY_SNIFF_BYTES` に NUL があれば打ち切り（git 自身のヒューリスティック）、読み取りエラーは結果ゼロとして
 * 握りつぶすので、読めないファイル 1 つでコマンド全体が止まることは無い。`fstat(size) > bytesRead` のとき
 * `truncated` を設定するので、UI は 10 MB のログを黙って `+20k` と過少報告するのではなく、部分的な数で
 * あることを正直に示せる。
 *
 * `open` の前に `lstat` を使い、通常ファイルだけを通す — git の `ls-files --others` は FIFO（`open()` が
 * 書き手を待って永遠にブロックする）やシンボリックリンク（リンク先がワークツリーの外にあり得る）を列挙し得る。
 * シンボリックリンクと通常でないファイルはバイナリの `~` 行として表示される。
 */
async function countUntrackedLines(
  absPath: string,
): Promise<UntrackedLineStats> {
  let st;
  try {
    st = await lstat(absPath);
  } catch {
    // File raced out from under ls-files (deleted, permission revoked, etc.).
    // Surface it as a binary row to be consistent with the open-failure /
    // non-regular-file branches below — `+0 (new)` would lie about it being
    // an empty text file when we genuinely have no signal.
    // （日本語）ls-files の後でファイルが競合的に消えた（削除、権限剥奪など）。下の open 失敗 / 通常でない
    // ファイルの分岐と揃えてバイナリ行として表示する — `+0 (new)` だと、本当は何の手がかりも無いのに
    // 空のテキストファイルだと偽ることになる。
    return { added: 0, isBinary: true, truncated: false };
  }
  if (!st.isFile()) {
    return { added: 0, isBinary: true, truncated: false };
  }
  // O_NOFOLLOW closes the TOCTOU window between the lstat above and the
  // open — where the flag does not exist (Windows) the helper compensates
  // with an identity re-check (#8227).
  // （日本語）O_NOFOLLOW は上の lstat と open の間の TOCTOU の隙を塞ぐ — そのフラグが無い環境
  // （Windows）ではヘルパーが同一性の再確認で補う（#8227）。
  const fh = await openUntrackedForDiffRead(absPath);
  if (!fh) {
    // ELOOP from O_NOFOLLOW (path raced into a symlink between lstat and
    // open) and any other open error all collapse to a binary row so the
    // file appears once in the listing without contributing line counts.
    // （日本語）O_NOFOLLOW による ELOOP（lstat と open の間にパスがシンボリックリンクに差し替えられた）や
    // その他の open エラーはすべてバイナリ行にまとめ、ファイルは一覧に 1 回現れるが行数には寄与しない。
    return { added: 0, isBinary: true, truncated: false };
  }
  try {
    // Stream the file in fixed-size chunks instead of allocating one full
    // `UNTRACKED_READ_CAP_BYTES` buffer per call. With up to MAX_FILES
    // line-counts running concurrently the heap footprint stays around
    // `MAX_FILES * UNTRACKED_READ_CHUNK_BYTES` (~3.2 MB) rather than the
    // ~50 MB a one-shot full-cap alloc would have cost on a constrained
    // host. Behavior (line count, binary sniff, truncation flag) is
    // identical to the single-shot path.
    // （日本語）呼び出しごとに `UNTRACKED_READ_CAP_BYTES` 全体のバッファを確保するのではなく、固定サイズの
    // チャンクでファイルをストリーム読みする。最大 MAX_FILES 個の行数カウントが並行しても、ヒープ使用量は
    // `MAX_FILES * UNTRACKED_READ_CHUNK_BYTES`（約 3.2 MB）程度に留まり、制約のあるホストで一括確保なら
    // かかった約 50 MB を避けられる。振る舞い（行数、バイナリ判定、切り詰めフラグ）は一括読みの経路と同じ。
    const buf = Buffer.allocUnsafe(UNTRACKED_READ_CHUNK_BYTES);
    let totalRead = 0;
    let lines = 0;
    let lastByte = -1;
    let sniffedBytes = 0;
    while (totalRead < UNTRACKED_READ_CAP_BYTES) {
      const remaining = UNTRACKED_READ_CAP_BYTES - totalRead;
      const toRead = Math.min(buf.length, remaining);
      const { bytesRead } = await fh.read(buf, 0, toRead, totalRead);
      if (bytesRead === 0) break;

      // Binary sniff on the first BINARY_SNIFF_BYTES across cumulative reads.
      // Almost always completes inside the first chunk because chunk size
      // (64 KB) is much larger than the sniff window (8 KB).
      // （日本語）累積の読み取りにわたって、先頭 BINARY_SNIFF_BYTES でバイナリ判定する。チャンクサイズ
      // （64 KB）が判定範囲（8 KB）よりずっと大きいので、ほぼ常に最初のチャンク内で完了する。
      if (sniffedBytes < BINARY_SNIFF_BYTES) {
        const sniffEnd = Math.min(bytesRead, BINARY_SNIFF_BYTES - sniffedBytes);
        for (let i = 0; i < sniffEnd; i++) {
          if (buf[i] === 0) {
            return { added: 0, isBinary: true, truncated: false };
          }
        }
        sniffedBytes += sniffEnd;
      }

      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0x0a) lines++;
      }
      lastByte = buf[bytesRead - 1] ?? -1;
      totalRead += bytesRead;
    }

    if (totalRead === 0) {
      return { added: 0, isBinary: false, truncated: false };
    }
    // Truncated only when we hit the cap with more bytes still on disk.
    // A `read()` returning 0 means EOF, so we naturally exit untruncated.
    // （日本語）切り詰めとみなすのは、上限に達し、かつディスク上にまだバイトが残っている場合だけ。
    // `read()` が 0 を返せば EOF なので、自然に切り詰めなしで抜ける。
    let truncated = false;
    if (totalRead >= UNTRACKED_READ_CAP_BYTES) {
      const { size } = await fh.stat();
      truncated = size > totalRead;
    }
    // If the portion we read ends mid-line (no trailing `\n`) and the read
    // reached EOF, count that trailing partial line. When the read was cut
    // short by the cap, the "trailing partial" is really a line that
    // continues past the cap; counting it here would double-count once the
    // cap is raised.
    // （日本語）読んだ部分が行の途中で終わり（末尾に `\n` が無い）、かつ読み取りが EOF に達したなら、
    // その末尾の不完全な行を数える。上限で読み取りが打ち切られた場合、その「末尾の不完全な行」は実際には
    // 上限の先まで続く行であり、ここで数えると上限を上げたときに二重に数えることになる。
    if (!truncated && lastByte !== 0x0a) lines++;
    return { added: lines, isBinary: false, truncated };
  } catch {
    // Mid-read failure (EIO, fh.stat throwing, etc.). Discard the partial
    // count and surface as binary — same opaque marker as every other
    // "we couldn't read this" branch in this function.
    // （日本語）読み取り途中の失敗（EIO、fh.stat の例外など）。途中までの数は捨て、バイナリとして表示する —
    // この関数の他の「読めなかった」分岐すべてと同じ不透明な目印。
    return { added: 0, isBinary: true, truncated: false };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Resolve the real git directory for a working tree, following `.git` file
 * indirection used by linked worktrees (`git worktree add`) and submodules.
 * Returns `null` when the location is not inside a git repo.
 *
 * 日本語
 * 作業ツリーの本当の git ディレクトリを解決する。リンクされたワークツリー（`git worktree add`）や
 * サブモジュールが使う `.git` ファイルによる間接参照を辿る。git リポジトリ内でなければ `null`。
 */
export async function resolveGitDir(cwd: string): Promise<string | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  return resolveGitDirFromRoot(gitRoot);
}

/**
 * Same contract as `resolveGitDir`, but skips the ancestor walk when the
 * caller has already resolved the worktree root. Used by `fetchGitDiff` /
 * `fetchGitDiffHunks` so they walk ancestors at most once per invocation.
 *
 * 日本語
 * `resolveGitDir` と同じ契約だが、呼び出し元がワークツリーのルートを既に解決している場合に祖先の走査を
 * 省く。`fetchGitDiff` / `fetchGitDiffHunks` が呼び出しごとに祖先を高々 1 回しか辿らないようにするために使う。
 * 【補足】`.git` がディレクトリならそれ自体、ファイルなら中の `gitdir: <path>` を（相対ならルート基準で）解決する。
 */
async function resolveGitDirFromRoot(gitRoot: string): Promise<string | null> {
  const dotGit = path.join(gitRoot, '.git');
  try {
    const s = await stat(dotGit);
    if (s.isDirectory()) return dotGit;
    if (!s.isFile()) return null;
    const content = await readFile(dotGit, 'utf8');
    const match = content.match(/^gitdir:\s*(.+?)\s*$/m);
    if (!match || !match[1]) return null;
    const raw = match[1];
    return path.isAbsolute(raw) ? raw : path.resolve(gitRoot, raw);
  } catch {
    return null;
  }
}

// 【補足】merge / cherry-pick / revert / rebase の途中かどうかを、git ディレクトリ内の目印ファイル/
// ディレクトリの存在（access が成功するか）で判定する。fetchGitDiff 系はこれが true なら差分を返さない。
async function isInTransientGitState(gitRoot: string): Promise<boolean> {
  const gitDir = await resolveGitDirFromRoot(gitRoot);
  if (!gitDir) return false;

  // Rebase-in-progress is signalled by a directory, not a ref file. Both
  // rebase-apply (git-am backed) and rebase-merge (interactive / `-m`) forms
  // are covered. REBASE_HEAD alone misses the common case.
  // （日本語）rebase 中であることは ref ファイルではなくディレクトリで示される。rebase-apply（git-am
  // ベース）と rebase-merge（対話的 / `-m`）の両方の形をカバーする。REBASE_HEAD だけでは一般的な
  // ケースを見逃す。
  const transientPaths = [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
  ];

  const results = await Promise.all(
    transientPaths.map((name) =>
      access(path.join(gitDir, name))
        .then(() => true)
        .catch(() => false),
    ),
  );
  return results.some(Boolean);
}

/**
 * Run an async mapper over `items` with at most `limit` operations in
 * flight at once. Used for untracked-file line counting so a workspace with
 * a few hundred untracked files doesn't open 500 file descriptors in
 * parallel — peak heap stays at `limit * UNTRACKED_READ_CHUNK_BYTES`
 * regardless of `items.length`.
 *
 * Order-preserving: `results[i]` corresponds to `items[i]`. Failures
 * propagate as thrown errors (`countUntrackedLines` already swallows its
 * own I/O errors, so callers here see no rejections in practice).
 *
 * 日本語
 * `items` に非同期の変換関数を適用する。同時に実行中の処理は最大 `limit` 個。未追跡ファイルの行数
 * カウントに使い、数百個の未追跡ファイルがあるワークスペースで 500 個のファイルディスクリプタを並行して
 * 開かないようにする — `items.length` に関係なく、ピークのヒープは `limit * UNTRACKED_READ_CHUNK_BYTES` に
 * 留まる。
 *
 * 順序を保つ: `results[i]` は `items[i]` に対応する。失敗は例外として伝播する（`countUntrackedLines` は
 * 自分の I/O エラーを既に握りつぶすので、実際にはここの呼び出し元が reject を見ることは無い）。
 * 【補足】実装は「limit 個ずつのバッチを Promise.all で待つ」方式（スライディングウィンドウではない）。
 * `<T, R>` はジェネリクス（Java のジェネリックメソッドと同じ考え方）。
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const effective = Math.max(1, limit);
  const results: R[] = new Array(items.length);
  for (let i = 0; i < items.length; i += effective) {
    const slice = items.slice(i, i + effective);
    const batch = await Promise.all(slice.map((item) => fn(item)));
    for (let j = 0; j < batch.length; j++) {
      results[i + j] = batch[j] as R;
    }
  }
  return results;
}

// 【補足】このファイル専用の git 実行ヘルパー（git-branches.ts の runGit とは別物で、引数順も異なる）。
// 失敗時は例外を投げずに null を返す設計なので、呼び出し側は `== null` で判定する。
async function runGit(
  args: string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  // `core.quotepath=false` keeps non-ASCII filenames as UTF-8 in git's output
  // instead of octal-escaping them (`\346\226\207.txt`), which would otherwise
  // end up as literal keys in `perFileStats`. The guard rides along here because
  // every git call in this file goes through this one helper: the `status`,
  // `ls-files`, `diff` and `diff-tree` ones refresh the index, which is what
  // runs a planted `core.fsmonitor` helper, and a call site added later inherits
  // the guard instead of having to remember it.
  // （日本語）`core.quotepath=false` は、git の出力で非 ASCII のファイル名を 8 進エスケープ
  // （`\346\226\207.txt`）せず UTF-8 のまま保つ。さもないとそれが `perFileStats` のキーにそのまま入って
  // しまう。ガード（NO_EXEC_CONFIG）をここに同乗させているのは、このファイルのすべての git 呼び出しが
  // この 1 つのヘルパーを通るから: `status`、`ls-files`、`diff`、`diff-tree` はインデックスをリフレッシュし、
  // それが仕込まれた `core.fsmonitor` ヘルパーを実行するきっかけになる。後から追加される呼び出し箇所も、
  // 覚えておかなくてもガードを引き継げる。
  const fullArgs = ['-c', 'core.quotepath=false', ...NO_EXEC_CONFIG, ...args];
  try {
    const { stdout } = await execFileAsync('git', fullArgs, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      // Given one, the caller's environment and not the process's: a daemon
      // serving several workspaces runs git for each in that workspace's own
      // environment, with the variables that would point git at some other
      // repository taken out. Without one, the process's, as before.
      // （日本語）env が渡されたら、プロセスのではなく呼び出し元の環境を使う: 複数のワークスペースを
      // 提供する daemon は、各ワークスペースの git をそのワークスペース自身の環境で実行し、git を別の
      // リポジトリに向けてしまう変数（GIT_DIR など）は取り除く（gitEnv）。渡されなければ従来どおり
      // プロセスの環境を使う。
      ...(env ? { env: gitEnv(env) } : {}),
    });
    return stdout;
  } catch {
    return null;
  }
}

/** An in-progress git operation that the status indicator should surface. （ステータス表示で示すべき進行中の git 操作） */
export type GitOperation =
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'bisect';

/**
 * Working-tree summary for the status line / Web Shell git chip: branch,
 * detached-HEAD flag, upstream ahead/behind, staged / unstaged / untracked /
 * conflicted file counts, stash count, and any in-progress operation. A single
 * `git status --porcelain=v1 --branch -z` call drives everything except stash
 * and the operation (read directly from the git dir to avoid extra
 * subprocesses).
 *
 * Unlike `fetchGitDiff`, this does NOT bail on a transient state — a
 * merge / rebase / cherry-pick / revert in progress is exactly what the
 * indicator should show (reported via `operation`). `git status` still
 * produces valid output during these states.
 *
 * Returns `null` only when not inside a git repo or when git itself fails.
 *
 * 日本語
 * ステータスライン / Web Shell の git チップ用の作業ツリー要約: ブランチ、detached HEAD フラグ、upstream に
 * 対する ahead/behind、ステージ済み / 未ステージ / 未追跡 / コンフリクトのファイル数、stash 数、進行中の
 * 操作。stash と操作（余計なサブプロセスを避けるため git ディレクトリから直接読む）以外は、
 * `git status --porcelain=v1 --branch -z` の 1 回の呼び出しですべて賄う。
 *
 * `fetchGitDiff` と違い、一時状態でも中断「しない」— merge / rebase / cherry-pick / revert の進行中こそ
 * 表示が示すべきもの（`operation` で報告）。`git status` はこれらの状態でも有効な出力を返す。
 *
 * `null` を返すのは、git リポジトリ内でない場合と git 自体が失敗した場合だけ。
 * 【注意: 実装との差異】この JSDoc は GitWorkingTreeStatus インターフェースに付いているが、「Returns `null`」
 * などの記述は直後の関数 getGitWorkingTreeStatus() の振る舞いの説明である。
 */
export interface GitWorkingTreeStatus {
  /** Branch name, or `null` when detached / unborn / unreadable. （ブランチ名。detached / 未誕生 / 読めない場合は `null`） */
  branch: string | null;
  /** `true` for a detached HEAD (branch holds no name). （detached HEAD なら `true`（branch は名前を持たない）） */
  detached: boolean;
  /** `false` for an unborn HEAD (no commits yet): no worktree base exists. （未誕生の HEAD（まだコミットが無い）なら `false`: ワークツリーの基点が存在しない） */
  hasHead: boolean;
  /** `true` when the branch tracks an upstream. （ブランチが upstream を追跡していれば `true`） */
  hasUpstream: boolean;
  /** Commits ahead of upstream (0 without an upstream). （upstream より進んでいるコミット数。upstream が無ければ 0） */
  ahead: number;
  /** Commits behind upstream (0 without an upstream). （upstream より遅れているコミット数。upstream が無ければ 0） */
  behind: number;
  /** Files with a staged change (porcelain X column). （ステージ済みの変更があるファイル数（porcelain の X 列）） */
  staged: number;
  /** Files with an unstaged change (porcelain Y column). （未ステージの変更があるファイル数（porcelain の Y 列）） */
  unstaged: number;
  /** Untracked files (`??`). （未追跡ファイル数（`??`）） */
  untracked: number;
  /** Unmerged (conflicted) entries. （未マージ（コンフリクト）のエントリ数） */
  conflicted: number;
  /** Stash entries (lines in `logs/refs/stash`). （stash のエントリ数（`logs/refs/stash` の行数）） */
  stashCount: number;
  /** In-progress operation, if any. （進行中の操作があればその種類） */
  operation?: GitOperation;
}

// 【補足】作業ツリーの状態を取得する。呼び出し元: packages/cli/src/serve/routes/workspace-git.ts、
// packages/cli/src/serve/workspace-git-state.ts、packages/cli/src/serve/routes/workspace-git-worktrees.ts
// （ワークツリー削除前の未コミット確認）。options.countHiddenUntracked は、リポジトリ設定で
// 未追跡ファイルが隠されていても数えさせるためのフラグ。stash 数と進行中の操作は Promise.all で並行取得する。
export async function getGitWorkingTreeStatus(
  cwd: string,
  options: {
    countHiddenUntracked?: boolean;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<GitWorkingTreeStatus | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;

  const stdout = await runGit(
    [
      '--no-optional-locks',
      // A repository can set `status.showUntrackedFiles = no`, which hides
      // untracked files from `git status` — and from git's own safety check.
      // A caller about to destroy the directory asks for them anyway;
      // `normal` is the default, so the output it gets is the ordinary one.
      // （日本語）リポジトリは `status.showUntrackedFiles = no` を設定でき、それは未追跡ファイルを
      // `git status` から — そして git 自身の安全チェックからも — 隠す。ディレクトリを破壊しようとしている
      // 呼び出し元はそれでも未追跡ファイルを要求する。`normal` がデフォルトなので、得られる出力は通常どおり。
      ...(options.countHiddenUntracked
        ? ['-c', 'status.showUntrackedFiles=normal']
        : []),
      'status',
      '--porcelain=v1',
      '--branch',
      '-z',
    ],
    gitRoot,
    options.env,
  );
  if (stdout == null) return null;

  // `-z` NUL-terminates each entry; the `--branch` header is always first.
  // （日本語）`-z` は各エントリを NUL で終端する。`--branch` のヘッダー（`## ...`）は常に先頭。
  const tokens = stdout.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  const head = tokens.shift() ?? '';
  const branch = parseStatusBranchLine(head);
  const counts = parseStatusEntries(tokens);
  const [stashCount, operation] = await Promise.all([
    countStashEntries(gitRoot),
    detectGitOperation(gitRoot),
  ]);

  return {
    ...branch,
    ...counts,
    stashCount,
    ...(operation ? { operation } : {}),
  };
}

// 【補足】parseStatusBranchLine() の結果。GitWorkingTreeStatus のブランチ関連フィールドに展開される。
interface StatusBranchLine {
  branch: string | null;
  detached: boolean;
  /** false for an unborn HEAD (no commits yet): no worktree base exists. （未誕生の HEAD（まだコミットが無い）なら false: ワークツリーの基点が存在しない） */
  hasHead: boolean;
  hasUpstream: boolean;
  ahead: number;
  behind: number;
}

const NO_BRANCH: StatusBranchLine = {
  branch: null,
  detached: false,
  hasHead: false,
  hasUpstream: false,
  ahead: 0,
  behind: 0,
};

/**
 * Parse the `## ...` header from `git status --branch`. Forms handled:
 * `## branch...upstream [ahead N, behind M]`, `## branch`, `## HEAD (no
 * branch)` (detached), and `## No commits yet on branch` / `## Initial commit
 * on branch` (unborn).
 *
 * 日本語
 * `git status --branch` の `## ...` ヘッダーを解析する。扱う形:
 * `## branch...upstream [ahead N, behind M]`、`## branch`、`## HEAD (no branch)`（detached）、
 * `## No commits yet on branch` / `## Initial commit on branch`（未誕生）。
 * 【補足】NO_BRANCH をスプレッド構文 `{ ...NO_BRANCH, ... }` でコピーしてから一部を上書きしている
 * （共有定数を直接変更しないため）。
 */
export function parseStatusBranchLine(line: string): StatusBranchLine {
  if (!line.startsWith('## ')) return { ...NO_BRANCH };
  let desc = line.slice(3);

  if (desc.startsWith('HEAD (no branch)')) {
    return { ...NO_BRANCH, detached: true, hasHead: true };
  }
  const unborn = desc.match(/^(?:No commits yet|Initial commit) on (.+)$/);
  if (unborn) {
    return { ...NO_BRANCH, branch: unborn[1] ?? null, hasHead: false };
  }

  let ahead = 0;
  let behind = 0;
  const bracket = desc.match(/ \[([^\]]*)\]$/);
  if (bracket) {
    const inner = bracket[1] ?? '';
    const aheadMatch = inner.match(/ahead (\d+)/);
    const behindMatch = inner.match(/behind (\d+)/);
    ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
    behind = behindMatch ? Number(behindMatch[1]) : 0;
    desc = desc.slice(0, bracket.index).trimEnd();
  }

  const hasUpstream = desc.includes('...');
  // Split at the last `...` (the branch/upstream separator). Git forbids `..`
  // in ref names so a branch can't itself contain `...`, but lastIndexOf is the
  // robust split point regardless.
  // （日本語）最後の `...`（ブランチと upstream の区切り）で分割する。git は ref 名に `..` を禁止しているので
  // ブランチ名自体が `...` を含むことは無いが、いずれにせよ lastIndexOf が頑健な分割点。
  const sepIndex = desc.lastIndexOf('...');
  const branch = sepIndex >= 0 ? desc.slice(0, sepIndex) : desc;
  return {
    branch: branch || null,
    detached: false,
    hasHead: true,
    hasUpstream,
    ahead,
    behind,
  };
}

// 【補足】parseStatusEntries() の結果（ファイル数の内訳）。
interface StatusCounts {
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
}

/**
 * git's unmerged determination: any `U` in either column, or both-deleted /
 * both-added. These are counted separately (a conflict is neither a plain
 * staged nor unstaged change) and not double-counted into staged/unstaged.
 *
 * 日本語
 * git の未マージ判定: どちらかの列に `U`、または両側削除（DD）/ 両側追加（AA）。これらは別に数え
 * （コンフリクトは単なるステージ済みでも未ステージの変更でもない）、staged/unstaged に二重計上しない。
 */
function isUnmergedEntry(x: string, y: string): boolean {
  if (x === 'U' || y === 'U') return true;
  if (x === 'D' && y === 'D') return true;
  if (x === 'A' && y === 'A') return true;
  return false;
}

/**
 * Count staged / unstaged / untracked / conflicted entries from `git status
 * --porcelain=v1 -z` tokens (the branch header is already removed). Each entry
 * is `XY <path>`; a rename/copy carries a second NUL-separated path that is
 * skipped.
 *
 * 日本語
 * `git status --porcelain=v1 -z` のトークン（ブランチヘッダーは除去済み）から、ステージ済み / 未ステージ /
 * 未追跡 / コンフリクトのエントリを数える。各エントリは `XY <path>`。リネーム/コピーは NUL 区切りの
 * 2 つ目のパスを持ち、それは読み飛ばす。
 * 【補足】X 列 = インデックス（ステージ）の状態、Y 列 = 作業ツリーの状態。
 */
export function parseStatusEntries(tokens: string[]): StatusCounts {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? '';
    // A real entry has two status chars then a space; anything else (a rename's
    // second path, a stray token) is not an entry header.
    // （日本語）本当のエントリは 2 文字のステータスの後に空白が続く。それ以外（リネームの 2 つ目のパス、
    // 迷子のトークン）はエントリの先頭ではない。
    if (tok.length < 3 || tok[2] !== ' ') continue;
    const x = tok[0];
    const y = tok[1];
    if (x === '?' && y === '?') {
      untracked++;
      continue;
    }
    if (x === '!' && y === '!') continue; // ignored; not emitted without --ignored （無視対象。--ignored が無ければ出力されない）
    if (isUnmergedEntry(x, y)) {
      conflicted++;
      continue;
    }
    if (x !== ' ' && x !== '?') staged++;
    if (y !== ' ' && y !== '?') unstaged++;
    // Rename/copy entries carry a second NUL-separated path; skip it.
    // （日本語）リネーム/コピーのエントリは NUL 区切りの 2 つ目のパスを持つので、それを読み飛ばす。
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
  }
  return { staged, unstaged, untracked, conflicted };
}

/**
 * Detect an in-progress operation by probing the git dir for the marker files
 * git writes during merge / rebase / cherry-pick / revert / bisect. Order
 * matters: rebase markers are checked first so a rebase isn't misreported.
 *
 * 日本語
 * merge / rebase / cherry-pick / revert / bisect の間に git が書く目印ファイルを git ディレクトリで調べ、
 * 進行中の操作を検出する。順序が重要: rebase の目印を最初に確認し、rebase が誤って報告されないようにする
 * （rebase 中は内部的に cherry-pick 等の目印も現れ得るため【推測】）。
 */
async function detectGitOperation(
  gitRoot: string,
): Promise<GitOperation | undefined> {
  const gitDir = await resolveGitDirFromRoot(gitRoot);
  if (!gitDir) return undefined;
  const checks: Array<[string, GitOperation]> = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['BISECT_LOG', 'bisect'],
  ];
  for (const [name, op] of checks) {
    try {
      await access(path.join(gitDir, name));
      return op;
    } catch {
      // Marker absent; try the next.
      // （日本語）目印が無い。次を試す。
    }
  }
  return undefined;
}

/**
 * Resolve the git dir shared by every worktree of a repository.
 *
 * For a linked worktree (`git worktree add`) `resolveGitDirFromRoot` returns
 * the per-worktree dir `.git/worktrees/<name>`, which is correct for the
 * per-worktree state the callers above probe — HEAD, the index, and the
 * MERGE_HEAD / rebase-* / BISECT_LOG markers all live there. Refs and their
 * reflogs do not: they live in the common dir, which git records in a
 * `commondir` file next to those markers. Falls back to `gitDir` itself,
 * which is the right answer for a main worktree (no `commondir` file).
 *
 * 日本語
 * リポジトリのすべてのワークツリーが共有する git ディレクトリを解決する。
 *
 * リンクされたワークツリー（`git worktree add`）では、`resolveGitDirFromRoot` はワークツリー単位の
 * ディレクトリ `.git/worktrees/<name>` を返す。これは上の呼び出し元が調べるワークツリー単位の状態に
 * とっては正しい — HEAD、インデックス、MERGE_HEAD / rebase-* / BISECT_LOG の目印はすべてそこにある。
 * ref とその reflog はそうではない: それらは共通ディレクトリにあり、git はその場所を目印と同じ場所の
 * `commondir` ファイルに記録する。`commondir` ファイルが無ければ `gitDir` 自身にフォールバックする
 * （メインワークツリーではそれが正しい答え）。
 */
async function resolveCommonGitDir(gitDir: string): Promise<string> {
  // Read it the way gitDirect.ts already reads this same file: O_NOFOLLOW
  // refuses a symlink and O_NONBLOCK never blocks on a FIFO. A plain readFile
  // on a crafted `commondir` named pipe would hang forever and pin a libuv
  // thread-pool slot, and `getGitWorkingTreeStatus` polls unattended, so it has
  // to survive a hostile repository -- the same hazard countStashEntries below
  // guards against for the reflog it reads.
  // （日本語）gitDirect.ts が同じファイルを読むのと同じ方法で読む: O_NOFOLLOW はシンボリックリンクを拒否し、
  // O_NONBLOCK は FIFO で決してブロックしない。細工された `commondir` 名前付きパイプに素の readFile を
  // 行うと永遠に止まり、libuv のスレッドプールの枠を占有し続ける。`getGitWorkingTreeStatus` は無人で
  // ポーリングされるので、悪意あるリポジトリにも耐えなければならない — 下の countStashEntries が読む
  // reflog について防いでいるのと同じ危険。
  const raw = (
    await readFirstLineNoFollow(path.join(gitDir, 'commondir'))
  )?.trim();
  if (!raw) return gitDir;
  return path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
}

/** Stash count = lines in `<commonDir>/logs/refs/stash` (0 when absent). （stash 数 = `<commonDir>/logs/refs/stash` の行数（無ければ 0）） */
async function countStashEntries(gitRoot: string): Promise<number> {
  const gitDir = await resolveGitDirFromRoot(gitRoot);
  if (!gitDir) return 0;
  // The stash is a single ref shared by the whole repository, so it must be
  // read from the common dir. Reading it from the per-worktree dir reported 0
  // stashes inside every linked worktree, whatever `git stash list` said.
  // （日本語）stash はリポジトリ全体で共有される単一の ref なので、共通ディレクトリから読まなければならない。
  // ワークツリー単位のディレクトリから読むと、`git stash list` の結果に関係なく、リンクされたすべての
  // ワークツリーで stash が 0 と報告されていた。
  const commonDir = await resolveCommonGitDir(gitDir);
  const stashLog = path.join(commonDir, 'logs', 'refs', 'stash');
  // lstat before read: a symlink-to-FIFO would block readFile forever (the
  // same hazard the untracked-file readers guard against). Only count a
  // regular file.
  // （日本語）読む前に lstat する: FIFO へのシンボリックリンクだと readFile が永遠にブロックする（未追跡
  // ファイルの読み取りが防いでいるのと同じ危険）。通常ファイルだけを数える。
  try {
    const st = await lstat(stashLog);
    if (!st.isFile()) return 0;
  } catch {
    return 0;
  }
  try {
    const content = await readFile(stashLog, 'utf8');
    return content.split('\n').filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Git log
// （日本語）git ログ（コミット履歴）関連
// ---------------------------------------------------------------------------

/** Maximum entries per `fetchGitLog` page. （`fetchGitLog` の 1 ページあたりの最大件数） */
export const MAX_LOG_LIMIT = 200;
/** Default page size for `fetchGitLog`. （`fetchGitLog` のデフォルトのページサイズ） */
export const DEFAULT_LOG_LIMIT = 50;

// 【補足】コミットログの 1 件。LOG_FORMAT の各フィールドに対応する。
export interface GitLogEntry {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  /** Unix timestamp in seconds. （Unix タイムスタンプ（秒）） */
  authorDate: number;
  subject: string;
  /** `%D` output, e.g. `"HEAD -> main, origin/main, v1.2.0"`. （`%D` の出力。例: `"HEAD -> main, origin/main, v1.2.0"`） */
  refs: string;
  /** Parent SHAs (length > 1 ⇒ merge commit). （親コミットの SHA（2 個以上ならマージコミット）） */
  parents: string[];
  /** Committer timestamp in seconds; the key `--date-order` walks by. （コミッターのタイムスタンプ（秒）。`--date-order` が走査に使うキー） */
  commitDate: number;
}

// 【補足】fetchGitLog() の 1 ページ分の結果。hasMore = 次のページがあるか（limit + 1 件取得して判定）。
export interface GitLogResult {
  entries: GitLogEntry[];
  hasMore: boolean;
}

// 【補足】コミット詳細のファイル単位の numstat。
export interface GitCommitFileStat {
  path: string;
  added: number;
  removed: number;
  isBinary: boolean;
}

// 【補足】fetchGitCommitDetail() の結果（本文・変更ファイル一覧・合計・非表示件数を含む）。
export interface GitCommitDetail {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  authorDate: number;
  subject: string;
  body: string;
  refs: string;
  parents: string[];
  files: GitCommitFileStat[];
  filesCount: number;
  linesAdded: number;
  linesRemoved: number;
  hiddenCount: number;
}

// 【補足】git log の --format 指定。%x00（NUL）区切りで 9 フィールド: 完全 SHA、短縮 SHA、作者名、
// 作者メール、作者日時、件名、ref 名、親 SHA、コミット日時。詳細用（LOG_DETAIL_FORMAT）は最後が本文（%b）。
// 本文や件名に改行が含まれても NUL 区切りなら安全に分割できる。
const LOG_FORMAT = '%H%x00%h%x00%an%x00%ae%x00%at%x00%s%x00%D%x00%P%x00%ct';
const LOG_FIELDS = 9;
const LOG_DETAIL_FORMAT =
  '%H%x00%h%x00%an%x00%ae%x00%at%x00%s%x00%D%x00%P%x00%b';

function parseLogFields(parts: string[]): GitLogEntry | null {
  if (parts.length !== LOG_FIELDS) return null;
  return {
    sha: parts[0],
    shortSha: parts[1],
    authorName: parts[2],
    authorEmail: parts[3],
    authorDate: parseInt(parts[4], 10) || 0,
    subject: parts[5],
    refs: parts[6],
    parents: parts[7] ? parts[7].split(' ').filter(Boolean) : [],
    commitDate: parseInt(parts[8], 10) || 0,
  };
}

// 【補足】fetchGitLog() のオプション。limit/skip はページング、range は `main..feature` のような範囲指定。
export interface GitLogOptions {
  limit?: number;
  skip?: number;
  range?: string;
  /** Walk HEAD plus every local branch, remote branch, and tag. （HEAD に加え、すべてのローカルブランチ・リモートブランチ・タグを走査する） */
  all?: boolean;
  /**
   * Keep only commits whose message, author, or hash matches. Message and
   * author matching is a case-insensitive fixed-string search; a hex query
   * of at least four characters also resolves as a commit hash prefix.
   *
   * 日本語
   * メッセージ、作者、またはハッシュが一致するコミットだけを残す。メッセージと作者の照合は大文字小文字を
   * 区別しない固定文字列検索。4 文字以上の 16 進のクエリはコミットハッシュの接頭辞としても解決する。
   */
  search?: string;
  /**
   * Single refs whose reachable commits are excluded from the window
   * (`git log <range> --not <refs>`). Used to drop commits already covered by
   * a bound PR. Every ref must pass the single-ref whitelist; an unsafe ref
   * refuses the whole fetch (`null`) rather than silently running unscoped.
   *
   * 日本語
   * そこから到達可能なコミットを範囲から除外する単一の ref 群（`git log <range> --not <refs>`）。紐づいた
   * PR で既にカバーされているコミットを落とすために使う。すべての ref は単一 ref のホワイトリストを通過
   * しなければならず、安全でない ref があると、黙って範囲指定なしで実行するのではなく取得全体を拒否する（`null`）。
   */
  excludeRefs?: string[];
}

// 【補足】all: true のときに git log に渡すリビジョン指定（全ブランチ・タグ・リモート）。
const LOG_ALL_REVISIONS = ['HEAD', '--branches', '--tags', '--remotes'];

// 【補足】range がオプション注入（先頭 `-`）や不正な文字を含まないかのホワイトリスト検査。
function isSafeLogRange(range: string): boolean {
  return (
    !range.startsWith('-') &&
    !range.startsWith('..') &&
    /^[A-Za-z0-9_./~^-]+$/.test(range)
  );
}

/**
 * A single ref (no range): the log-range whitelist minus any `..`, so an
 * excluded ref can never smuggle a second revision or a flag into argv. A
 * leading `^` is also refused: it is git's negation operator, and `--not ^ref`
 * XORs the two negations into an inclusion, widening the window instead of
 * narrowing it (a trailing `^`/`~` revision suffix stays allowed).
 *
 * 日本語
 * 単一の ref（範囲ではない）: ログ範囲のホワイトリストから `..` を除いたもので、除外 ref が 2 つ目の
 * リビジョンやフラグを argv に紛れ込ませられないようにする。先頭の `^` も拒否する: それは git の否定演算子で、
 * `--not ^ref` は 2 つの否定が打ち消し合って「包含」になり、範囲を狭めるどころか広げてしまう（末尾の
 * `^`/`~` のリビジョン接尾辞は引き続き許可）。
 */
function isSafeSingleRef(ref: string): boolean {
  return (
    !ref.startsWith('-') &&
    !ref.startsWith('^') &&
    !ref.includes('..') &&
    /^[A-Za-z0-9_./~^-]+$/.test(ref)
  );
}

// 【補足】NUL 区切りの git log 出力を LOG_FIELDS 個ずつ区切って GitLogEntry の配列にする。
function parseLogRecords(stdout: string): GitLogEntry[] {
  const fields = stdout.split('\0');
  if (fields.at(-1) === '') fields.pop();
  const entries: GitLogEntry[] = [];
  for (let i = 0; i + LOG_FIELDS <= fields.length; i += LOG_FIELDS) {
    const entry = parseLogFields(fields.slice(i, i + LOG_FIELDS));
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * Fetch a page of commit log entries (newest first).
 *
 * The walk is `--date-order`, so a parent never precedes one of its children
 * and a lane graph can be laid out from `parents` alone. Returns `null` when
 * not inside a git repo or when git fails. An empty repo (no commits)
 * returns `{ entries: [], hasMore: false }`.
 *
 * 日本語
 * コミットログのエントリを 1 ページ分取得する（新しい順）。
 *
 * 走査は `--date-order` なので、親が自分の子より前に来ることは無く、`parents` だけからレーン（枝分かれ）
 * グラフを配置できる。git リポジトリ内でない場合や git が失敗した場合は `null`。空のリポジトリ（コミット
 * 無し）は `{ entries: [], hasMore: false }` を返す。
 * 【補足】limit + 1 件取得し、limit を超えた分があれば hasMore = true とするページング手法。
 * search 指定時は searchGitLog() に委ねる。
 */
export async function fetchGitLog(
  cwd: string,
  options?: GitLogOptions,
): Promise<GitLogResult | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;

  const limit = Math.min(
    Math.max(options?.limit ?? DEFAULT_LOG_LIMIT, 1),
    MAX_LOG_LIMIT,
  );
  const skip = Math.max(options?.skip ?? 0, 0);
  const revisions = options?.all
    ? [...LOG_ALL_REVISIONS]
    : options?.range && isSafeLogRange(options.range)
      ? [options.range]
      : [];
  const excludeRefs = options?.excludeRefs ?? [];
  if (excludeRefs.length > 0) {
    // Fail closed: an unsafe excluded ref must not degrade into an unscoped
    // walk that re-lists the very commits the exclusion exists to drop.
    // （日本語）フェイルクローズ: 安全でない除外 ref があっても、除外の目的であるコミットそのものを再び
    // 列挙してしまう範囲指定なしの走査に格下げしてはならない。
    if (!excludeRefs.every(isSafeSingleRef)) return null;
    // Drop safe-but-absent refs instead of failing the whole walk. A bound PR
    // head can be missing from the local object database (a refreshed
    // headRefOid, a gc'd head), and a base branch's remote-tracking ref may
    // not exist (a fork whose integration remote is `upstream`, a clone with
    // no remote). `git log --not <missing>` dies with `bad object`, which
    // would otherwise refuse the entire window and — via the caller's
    // no-exclusion retry — drop the *present* exclusions too, re-listing the
    // covered commits. Probing each ref keeps the exclusion surgical: only
    // the absent ref's commits may reappear, the rest stay excluded.
    // （日本語）安全だが存在しない ref は、走査全体を失敗させずに落とす。紐づいた PR の head はローカルの
    // オブジェクトデータベースに無いことがあり（更新された headRefOid、gc された head）、ベースブランチの
    // リモート追跡 ref も存在しないことがある（統合用リモートが `upstream` のフォーク、リモートの無い
    // クローン）。`git log --not <存在しない ref>` は `bad object` で死に、そうなると範囲全体が拒否され —
    // 呼び出し元の「除外なしで再試行」によって「存在する」除外まで落ち、カバー済みのコミットが再び列挙される。
    // ref ごとに存在確認することで除外を局所的に保つ: 再出現し得るのは存在しない ref のコミットだけで、
    // 残りは除外されたまま。
    const present: string[] = [];
    for (const ref of excludeRefs) {
      const sha = await runGit(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${ref}^{commit}`,
        ],
        gitRoot,
      );
      if (sha !== null) present.push(ref);
    }
    if (revisions.length === 0) revisions.push('HEAD');
    if (present.length > 0) revisions.push('--not', ...present);
  }
  const search = options?.search?.trim();
  if (search) {
    return searchGitLog(gitRoot, revisions, search, limit, skip);
  }

  const stdout = await runGit(
    [
      '--no-optional-locks',
      'log',
      '-z',
      `--format=${LOG_FORMAT}`,
      '--date-order',
      '-n',
      String(limit + 1),
      ...(skip > 0 ? ['--skip', String(skip)] : []),
      ...revisions,
      '--',
    ],
    gitRoot,
  );
  if (stdout === null) {
    // git log fails on an empty repo (no commits yet). Distinguish that from
    // a real failure by probing HEAD: if HEAD doesn't resolve either, the
    // repo simply has no commits.
    // （日本語）空のリポジトリ（まだコミットが無い）では git log が失敗する。HEAD を確認して本当の失敗と
    // 区別する: HEAD も解決できなければ、リポジトリに単にコミットが無いだけ。
    const head = await runGit(['rev-parse', '--verify', 'HEAD'], gitRoot);
    return head === null ? { entries: [], hasMore: false } : null;
  }

  const entries = parseLogRecords(stdout);
  return { entries: entries.slice(0, limit), hasMore: entries.length > limit };
}

/**
 * git ANDs `--grep` with `--author`, so the message and author matches are
 * two walks whose union is paged here. Each walk is capped at the page window
 * and the union is re-ordered by commit date, ties keeping each walk's own
 * order, so a page boundary can shift by an entry where the walks interleave;
 * callers de-duplicate by sha.
 *
 * 日本語
 * git は `--grep` と `--author` を AND で結合するので、メッセージ一致と作者一致は 2 回の走査とし、その
 * 和集合をここでページングする。各走査はページの範囲で上限を設け、和集合はコミット日時で並べ直す
 * （同時刻は各走査自身の順序を保つ）。そのため走査が交互に現れる箇所ではページ境界が 1 件ずれることが
 * あり、呼び出し元は sha で重複を除く。
 * 【補足】クエリが 16 進 4〜40 文字ならハッシュ接頭辞としての検索（3 本目の問い合わせ）も並行して行う。
 * 結果は bySha（Map）で重複除去し、rank（最初に見つかった順）を同時刻の並べ替えに使う。
 */
async function searchGitLog(
  gitRoot: string,
  revisions: string[],
  query: string,
  limit: number,
  skip: number,
): Promise<GitLogResult> {
  const window = String(skip + limit + 1);
  // The hash-prefix arm below shows a single named commit with --no-walk, so
  // it cannot take the positive revisions (a range would re-walk); it still
  // must honour the exclusion, so carry just the `--not <refs>` tail.
  // （日本語）下のハッシュ接頭辞のアームは --no-walk で名指しした 1 コミットだけを表示するので、肯定側の
  // リビジョンは渡せない（範囲だと再走査してしまう）。それでも除外は守らなければならないので、
  // `--not <refs>` の末尾部分だけを持ち込む。
  const notAt = revisions.indexOf('--not');
  const negation = notAt === -1 ? [] : revisions.slice(notAt);
  const walk = (filter: string) =>
    runGit(
      [
        '--no-optional-locks',
        'log',
        '-z',
        `--format=${LOG_FORMAT}`,
        '--date-order',
        '-i',
        '--fixed-strings',
        filter,
        '-n',
        window,
        ...revisions,
        '--',
      ],
      gitRoot,
    );
  const runs = [walk(`--grep=${query}`), walk(`--author=${query}`)];
  if (/^[0-9a-f]{4,40}$/i.test(query)) {
    runs.push(
      runGit(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${query}^{commit}`,
        ],
        gitRoot,
      ).then((sha) =>
        sha
          ? runGit(
              [
                '--no-optional-locks',
                'log',
                '-z',
                `--format=${LOG_FORMAT}`,
                '--no-walk',
                sha.trim(),
                ...negation,
                '--',
              ],
              gitRoot,
            )
          : null,
      ),
    );
  }
  const bySha = new Map<string, { entry: GitLogEntry; rank: number }>();
  for (const stdout of await Promise.all(runs)) {
    for (const entry of parseLogRecords(stdout ?? '')) {
      if (!bySha.has(entry.sha))
        bySha.set(entry.sha, { entry, rank: bySha.size });
    }
  }
  const entries = [...bySha.values()]
    .sort((a, b) => b.entry.commitDate - a.entry.commitDate || a.rank - b.rank)
    .map((item) => item.entry);
  return {
    entries: entries.slice(skip, skip + limit),
    hasMore: entries.length > skip + limit,
  };
}

/**
 * Fetch full detail for a single commit: metadata (including body) plus
 * per-file numstat.
 *
 * Returns `null` when not inside a git repo, the sha is invalid / not found,
 * or git fails.
 *
 * 日本語
 * 1 コミットの完全な詳細を取得する: メタデータ（本文を含む）とファイルごとの numstat。
 *
 * git リポジトリ内でない場合、sha が不正 / 見つからない場合、git が失敗した場合は `null`。
 * 【補足】sha は 16 進 7〜40 文字に限定して検証する（引数注入対策）。
 */
export async function fetchGitCommitDetail(
  cwd: string,
  sha: string,
): Promise<GitCommitDetail | null> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return null;

  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;

  const metaRaw = await runGit(
    [
      '--no-optional-locks',
      'log',
      '-1',
      '-z',
      `--format=${LOG_DETAIL_FORMAT}`,
      sha,
    ],
    gitRoot,
  );
  if (metaRaw === null) return null;

  const parts = metaRaw.split('\0');
  if (parts.at(-1) === '') parts.pop();
  if (parts.length !== 9) return null;

  const parents = parts[7] ? parts[7].split(' ').filter(Boolean) : [];

  // Per-file stats via diff-tree. `--root` handles the initial commit (no
  // parent). For merge commits, plain diff-tree outputs nothing; diff against
  // the first parent to show what the merge introduced.
  // （日本語）diff-tree でファイルごとの集計を取る。`--root` は最初のコミット（親なし）を扱う。マージ
  // コミットでは素の diff-tree は何も出力しないので、第 1 親と比較してマージが持ち込んだ内容を示す。
  const diffTreeArgs =
    parents.length > 1
      ? [
          '--no-optional-locks',
          'diff-tree',
          '--no-commit-id',
          '--numstat',
          // Detect renames so `git mv` counts as one file (by its new path),
          // matching the main `git diff` path — diff-tree is plumbing and does
          // NOT honour diff.renames, so without -M a rename splits into a
          // delete + add pair. The three-token `-z` rename sequence it then
          // emits is handled by the pending-rename state machine below.
          // （日本語）リネームを検出し、`git mv` を（新しいパスで）1 ファイルとして数える。メインの
          // `git diff` 経路と揃えるため — diff-tree は plumbing コマンドで diff.renames に従わないので、
          // -M が無いとリネームが削除 + 追加の組に分かれてしまう。-M 付きで出力される 3 トークンの `-z`
          // リネーム列は、下の保留リネームの状態機械（forEachNumstatEntry）が処理する。
          '-M',
          '-r',
          '-z',
          `${sha}^1`,
          sha,
        ]
      : [
          '--no-optional-locks',
          'diff-tree',
          '--no-commit-id',
          '--numstat',
          // Detect renames so `git mv` counts as one file (by its new path),
          // matching the main `git diff` path — diff-tree is plumbing and does
          // NOT honour diff.renames, so without -M a rename splits into a
          // delete + add pair. The three-token `-z` rename sequence it then
          // emits is handled by the pending-rename state machine below.
          // （日本語）リネームを検出し、`git mv` を（新しいパスで）1 ファイルとして数える。メインの
          // `git diff` 経路と揃えるため — diff-tree は plumbing コマンドで diff.renames に従わないので、
          // -M が無いとリネームが削除 + 追加の組に分かれてしまう。-M 付きで出力される 3 トークンの `-z`
          // リネーム列は、下の保留リネームの状態機械（forEachNumstatEntry）が処理する。
          '-M',
          '-r',
          '-z',
          '--root',
          sha,
        ];
  const numstatRaw = await runGit(diffTreeArgs, gitRoot);

  const files: GitCommitFileStat[] = [];
  let filesCount = 0;
  let linesAdded = 0;
  let linesRemoved = 0;

  if (numstatRaw) {
    forEachNumstatEntry(numstatRaw, (entry) => {
      filesCount++;
      linesAdded += entry.added;
      linesRemoved += entry.removed;
      if (files.length < MAX_FILES) {
        files.push({
          path: entry.path,
          added: entry.added,
          removed: entry.removed,
          isBinary: entry.isBinary,
        });
      }
    });
  }

  return {
    sha: parts[0],
    shortSha: parts[1],
    authorName: parts[2],
    authorEmail: parts[3],
    authorDate: parseInt(parts[4], 10) || 0,
    subject: parts[5],
    refs: parts[6],
    parents,
    body: parts[8].replace(/\n$/, ''),
    files,
    filesCount,
    linesAdded,
    linesRemoved,
    hiddenCount: Math.max(filesCount - files.length, 0),
  };
}
