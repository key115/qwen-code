/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The parts of a review plan that `fetch-pr` and `plan-diff` both emit. Keeping
// them here means Step 3B's chunk agents, coverage receipts and anchor
// validation work identically whether the diff came from a PR worktree, a local
// working tree, or `gh pr diff` in cross-repo lightweight mode.
// fetch-pr と plan-diff の両方が出力するレビュー計画の共通部分。
// ここにまとめておくことで、PR のワークツリー、ローカルの作業ツリー、別リポジトリの軽量モードでの gh pr diff のどれを入力にしても、ステップ 3B のチャンク担当者、確認範囲の記録、行の位置の検証が同じように動作する。
//
// 【補足】このファイルの役割: `qwen review` サブコマンド群が作る「レビュー計画レポート」（JSON）の型と生成処理。
// - buildPlanReport(): diff-plan.ts の DiffPlan からファイルごとの指標（FileMetric）と予算（budget.ts）を組み立てる。
//   呼び出し元は fetch-pr.ts（PR モード）、plan-diff.ts、capture-local.ts（ローカル作業ツリー）。
// - stringifyPlanReport(): LLM エージェントが read_file で行単位に読めるよう、整形しつつ小さく JSON 化する。
// - IncrementalBlock/IncrementalScope: 前回ラウンド以降の差分だけを見る「増分レビュー」の範囲情報。
// レポートの読み手は人間ではなく主に LLM のレビュー担当エージェントであり、「1 回の read_file で読める量（約 25,000 バイト）」が設計上の重要な制約になっている。

import { statSync } from 'node:fs';
import { writeStderrLine } from '../../../utils/stdioHelpers.js';
import { classifyHeavy } from './heavy.js';
import type { DiffChunk, DiffPlan, PathKind } from './diff-plan.js';
import {
  reviewBudget,
  type BudgetContext,
  type ReviewBudget,
} from './budget.js';
import type { RepositoryContext } from './repository-context.js';
import { buildSelectionIdentity, type SelectionIdentity } from './selection.js';

export interface FileMetric {
  path: string;
  /**
   * The old path of a rename (`DiffFile.renameFrom`) — absent otherwise, so
   * a plan without renames pays nothing for it. `build-test` reads it: what
   * imported the old path is no longer in any import graph, so a rename
   * runs every suite whole rather than only the tests related to the diff.
   */
  // 名前変更前のパス（DiffFile.renameFrom）。
  // 名前変更がなければ省略し、通常の計画に余分なデータを加えない。
  // build-test はこれを読む。
  // 古いパスを読み込んでいたファイルはインポートグラフに現れないため、名前変更があれば差分に関連したテストだけに絞らず、全スイートを丸ごと実行する。
  renameFrom?: string;
  /**
   * Security-relevant git file mode (`100755` executable, `120000` symlink,
   * `160000` submodule) propagated from `DiffFile.mode` for tiered sandbox
   * escalation; absent for ordinary `100644` files.
   */
  // サンドボックスの制限を段階的に強める判断に使う Git ファイルモード。
  // DiffFile.mode から実行可能ファイル（100755）、シンボリックリンク（120000）、サブモジュール（160000）を引き継ぐ。
  // 通常ファイル（100644）では省略する。
  mode?: '100755' | '120000' | '160000';
  kind: PathKind;
  /**
   * New-side line ranges this file's hunks occupy, 1-based inclusive.
   *
   * Step 7 anchors an inline comment at `(path, line)` and GitHub rejects the
   * whole review with a 422 if any line falls outside every hunk, so validation
   * is a lookup here rather than trial-and-error against the API.
   *
   * These are **hunk** ranges, which include the three context lines git prints
   * around every change. For "which lines did this PR write", use
   * `addedRanges` — see there.
   *
   * Pure-deletion hunks (`@@ -3,4 +2,0 @@`) are omitted: they occupy no new-side
   * line, nothing can be anchored in them, and nothing in them is new.
   */
  // 各ハンクがファイルの変更後の側で占める行範囲。
  // 1 始まりで両端を含む。
  // ステップ 7 では行内コメントを (path, line) に配置する。
  // GitHub はハンク外の行が 1 つでもあればレビュー全体を 422 で拒否するため、API への試行ではなく、この範囲を照合して判定する。
  // ここには Git が通常出力する変更周辺の文脈 3 行も含む。
  // PR が実際に書いた行には addedRanges を使う。
  // 削除だけのハンクは変更後の行を占めず、コメントを配置できる行も新しい行もないので除く。
  hunks: Array<{ newStart: number; newEnd: number }>;
  /**
   * New-side ranges the PR actually wrote — present only on `heavy` files.
   *
   * Step 3B's whole-file invariant agents are the only consumer, and they only
   * run on heavy files. Emitting them for every file inflates the report past
   * what one `read_file` returns, which is the same hole this design closes for
   * the diff itself.
   */
  // PR が変更後の側に実際に書いた範囲。
  // これを使うのはステップ 3B でファイル全体の不変条件を確認する担当者だけで、heavy のファイルだけが対象になる。
  // 全ファイルについて出力すると、レポートも read_file の 1 回の読み取り上限を超え、差分に対して解消した問題が再発する。
  addedRanges?: Array<{ start: number; end: number }>;
  /**
   * This file's own section of the diff file, 1-based inclusive.
   *
   * An invariant agent reads the post-change file, where a deletion leaves no
   * trace: removing a `clearTimeout()`, a `Map.delete()`, or a counter
   * increment is invisible in the text it is given. Reading this range of the
   * diff shows it the `-` lines. Present only on `heavy` files, the only
   * agents that need it.
   */
  // 差分ファイル内で対象ファイル自身のセクションが占める範囲。
  // 1 始まりで両端を含む。
  // 不変条件の担当者が受け取る変更後のファイルには、取り除かれた clearTimeout()、Map.delete()、カウンター加算の跡がない。
  // この範囲を読めば削除行を確認できる。
  // 必要とするのは heavy の担当者だけなので、該当ファイルにのみ付ける。
  diffRange?: { startLine: number; endLine: number };
  addedLines: number;
  removedLines: number;
  changedLines: number;
  /** Lines in the pre-change file; 0 when created, or when unknown. */
  // 変更前の行数。
  // 新規作成または不明の場合は 0。
  preLines: number;
  /** Lines in the post-change file; 0 for a deletion, a binary blob, or unknown. */
  // 変更後の行数。
  // 削除、バイナリ、または不明の場合は 0。
  fileLines: number;
  /** changedLines / fileLines, rounded to 2dp. 0 when fileLines is 0. */
  // changedLines / fileLines を小数点以下 2 桁に丸めた値。
  // fileLines が 0 なら 0。
  rewriteRatio: number;
  /**
   * True when the change is large enough that reviewing it hunk-by-hunk is the
   * wrong frame: the interactions are between the new lines themselves, which
   * may sit hundreds of lines apart. Such a file gets three agents that read it
   * whole and check lifecycle invariants. See SKILL.md Step 3B.
   */
  // ハンク単位のレビューに適さないほど大きな変更なら true。
  // 新しい行どうしは数百行離れていても相互に影響しうるため、この場合は 3 人の担当者がそれぞれファイル全体を読み、ライフサイクルの不変条件を確認する。
  // SKILL.md のステップ 3B を参照。
  heavy: boolean;
  binary: boolean;
}

/** Everything a review plan says about a diff, regardless of where it came from. */
// 差分の取得元を問わず、レビュー計画が差分について記録する情報。
export interface PlanReport {
  reviewProfile?: 'docs-nav';
  diffLines: number;
  diffChars: number;
  /**
   * Diff lines in `source` files. The review topology is chosen from this, not
   * from `diffLines` — a 150-line production change shipping 800 lines of new
   * tests carries the risk of a small change, and neither do prose or lockfiles.
   */
  // source ファイルの差分行数。
  // レビューの体制は diffLines ではなくこの値から選ぶ。
  // 本番コード 150 行に新規テスト 800 行を添えても本番コードの変更は小さいままであり、文書やロックファイルも同じリスクとしては数えない。
  srcDiffLines: number;
  testDiffLines: number;
  docsDiffLines: number;
  generatedDiffLines: number;
  /**
   * Whether the diff signals a wrapping type — the Agent 1e roster gate reads
   * this (see `hasWrapperTypes` in roster.ts). Always written by the capture
   * commands this CLI ships; a plan with NO field was written by an older CLI,
   * and the gate treats absent exactly like true — the check must not vanish
   * from a review over version skew.
   */
  // 差分にラッパー型の兆候があるか。
  // 担当者 1e を選ぶ判定が参照する（roster.ts の hasWrapperTypes）。
  // この CLI の取得コマンドは常に出力する。
  // フィールドがないのは古い CLI の計画なので、欠落を true と同じ扱いにし、バージョン差によって確認が省かれないようにする。
  wrapperSignal: boolean;
  /** Contiguous, non-overlapping line ranges tiling the whole diff file. */
  // 差分ファイル全体を隙間なく、重複せずに覆う連続した行範囲。
  chunks: DiffChunk[];
  files: FileMetric[];
  /**
   * How much walking the size-elastic parts of the run owe (see lib/budget.ts).
   *
   * In the plan rather than in a flag, for the reason `effort` is: every reader
   * must see the same number, and a budget the caller passes is a budget the
   * caller can inflate. It never scales a *dimension* away — that is the
   * roster's job, and the roster reads `effort`.
   */
  // 実行のうち規模に応じて伸縮する部分が負う調査量（lib/budget.ts）。
  // effort と同じ理由でフラグではなく計画に記録する: 全読者が同じ値を見る必要があり、呼び出し側が渡す予算は呼び出し側が水増しできてしまう。
  // この値で観点（dimension）そのものを削ることはない。それは担当者構成（roster）の役割で、roster は effort を読む。
  budget: ReviewBudget;
  /**
   * What this plan was computed from, digested — see lib/selection.ts.
   *
   * Coverage re-reads the plan from its path long after the agents ran, and
   * until this existed the only thing tying the two together was the plan
   * file's mtime, which says nothing about the diff the chunk ranges index
   * into.
   */
  // この計画の算出元を示すダイジェスト（lib/selection.ts）。
  // 確認範囲の集計は担当者の作業後に時間を置いて計画を読み直す。
  // 以前は計画ファイルの更新時刻しか結び付きがなく、それではチャンクの行範囲がどの差分を指すかを特定できなかった。
  selection: SelectionIdentity;
  /**
   * The review's wall, as a DURATION from the attempt's start, in seconds —
   * written by every capture command unless it was told `--deadline none`.
   * A duration rather than an epoch because the plan is never rewritten on
   * `--resume` (its mtime is the run epoch every fence keys on), and an
   * epoch stored at capture would be stale for every continuation; the
   * readers add it to the CURRENT attempt's start instead, which the
   * run-session ledger records afresh when a resume starts a new session (a
   * same-session resume continues the attempt, and its wall). See lib/deadline.ts
   * `resolveReviewDeadline` for precedence — the environment's epoch, when
   * CI exports one, wins over this.
   */
  // 試行の開始から数えたレビューの制限時間（秒）。
  // --deadline none が指定されない限り、各取得コマンドが書き込む。
  // --resume では計画を更新せず、その更新時刻を各処理が実行の起点に使うため、取得時に絶対時刻を書いてしまうと再開のたびに古くなる。
  // そこで時間の長さを記録し、読み取り側が現在の試行の開始時刻に加える。
  // 新しいセッションで再開すると run-session 台帳が開始時刻を再記録し、同じセッションの再開なら試行と期限を引き継ぐ。
  // 優先順位は lib/deadline.ts の resolveReviewDeadline を参照。
  // CI が環境変数で絶対時刻を渡していればそちらを優先する。
  deadlineSeconds?: number;
  /**
   * Where `deadlineSeconds` came from: `flag` for `--deadline <minutes>`,
   * `default` for the tier's own wall. The distinction is load-bearing for
   * the huge round tier, which reduces only under an explicit clock.
   */
  // deadlineSeconds の出所。
  // --deadline <minutes> なら flag、その規模の既定の制限時間なら default。
  // とくに大規模なラウンドでは期限が明示されたときだけ確認量を減らすため、この区別が必要である。
  deadlineSource?: 'flag' | 'default';
  repositoryContext?: RepositoryContext;
}

/**
 * Build the shared half of a plan report.
 *
 * `postImageLines` resolves a path's line count in the post-change tree. It is
 * null when there is no tree to resolve against — a bare diff file — in which
 * case heaviness cannot be decided and no file is heavy.
 *
 * `context` carries the two facts about the machine that the round cap depends
 * on — the operator's `review.reverseAuditRounds` ceiling and whether this run
 * has an EXPLICIT deadline — and is a **required** parameter, deliberately not resolved
 * in here. Three capture commands build a plan; an optional parameter is one a
 * call site can quietly omit, and a policy that silently applies to two of the
 * three review entry points is worse than one that applies to none. Passing
 * `{}` is how a caller says "neither applies" — visibly, at the call site.
 * Resolving them here instead would make this builder's tests depend on the
 * machine's own `~/.qwen` and on its environment.
 */
// 計画レポートの共通部分を作る。
// postImageLines は変更後のツリーからパスの行数を求める。
// 差分ファイルしかなく参照できるツリーがない場合は null とし、重さは判定できないため heavy に分類するファイルはない。
// context は監査ラウンド数を制限する 2 つの条件、利用者設定 review.reverseAuditRounds の上限と実行期限の明示有無を保持する。
// 3 つの取得コマンドがすべて明示的に値を渡すよう必須引数とする。
// 一部のコマンドだけ暗黙に方針を適用する方が、どこにも適用しないより問題が大きい。
// どちらにも該当しない場合も呼び出し箇所で {} を渡す。
// ここで設定を解決する方式ではテストがマシンの ~/.qwen と環境変数に依存してしまう。
export function buildPlanReport(
  plan: DiffPlan,
  postImageLines: ((path: string) => number) | null,
  context: BudgetContext,
  /**
   * The diff text `plan` was built from, so the report can record what its
   * chunk ranges index into (see lib/selection.ts).
   *
   * Required, and positional, for exactly the reason `context` is: three
   * capture commands build a plan, and an identity that two of them record is
   * worse than one none of them do — a reader cannot tell a plan with no
   * identity apart from a plan whose writer forgot. The type system asks all
   * three.
   */
  // plan を作成した元の差分テキスト。
  // チャンクの範囲が指す元データをレポートに記録するために使う（lib/selection.ts）。
  // context と同じ理由で必須の位置引数にする。
  // 3 コマンド中 2 つだけが識別情報を記録する状態では、意図した欠落と書き忘れを読み取り側で区別できない。
  // 型検査ですべての呼び出し元に指定を求める。
  diffText: string,
): PlanReport {
  const files = plan.files.map((f): FileMetric => {
    const changedLines = f.addedLines + f.removedLines;
    // 【補足】postImageLines が null（参照できるツリーがない）またはバイナリなら行数は 0 とし、heavy 判定の対象外になる。
    const fileLines = f.binary || !postImageLines ? 0 : postImageLines(f.path);
    // Derived, not measured. `git show <base>:<path>` would need a second
    // process per file and, worse, would return nothing for a **renamed** file
    // — whose new path does not exist at the base — silently reporting
    // preLines 0 and classifying a wholesale rewrite as "not heavy". The
    // identity is exact for a complete unified diff and stays correct for
    // creations, deletions, and renames alike.
    // 行数は実測する代わりに算出する。
    // git show <base>:<path> を使うと各ファイルで余分にプロセスを起動し、名前変更時には新しいパスがベースに存在しないので何も得られない。
    // すると変更前の行数が 0 と記録され、全面的な書き換えも heavy から外れる。
    // 完全な unified diff ではこの計算式が成り立ち、新規作成・削除・名前変更も扱える。
    const preLines = postImageLines
      ? Math.max(0, fileLines - f.addedLines + f.removedLines)
      : 0;
    const { rewriteRatio, heavy } = classifyHeavy({
      preLines,
      fileLines,
      changedLines,
      binary: f.binary,
      kind: f.kind,
    });
    // 【補足】`...(条件 ? { key: 値 } : {})` は「条件を満たすときだけプロパティを付ける」TypeScript/JS の定番イディオム。
    // undefined を値として書くのではなくキー自体を省くため、JSON 出力にも現れない（Java の Builder で setter を呼ばない操作に近い）。
    // 削除だけのハンク（newCount === 0）は変更後の行を持たないので hunks から除く。
    return {
      path: f.path,
      ...(f.renameFrom !== undefined ? { renameFrom: f.renameFrom } : {}),
      ...(f.mode !== undefined ? { mode: f.mode } : {}),
      kind: f.kind,
      hunks: f.hunks
        .filter((h) => h.newCount > 0)
        .map((h) => ({ newStart: h.newStart, newEnd: h.newEnd })),
      ...(heavy
        ? {
            addedRanges: f.addedRanges,
            diffRange: { startLine: f.diffStart, endLine: f.diffEnd },
          }
        : {}),
      addedLines: f.addedLines,
      removedLines: f.removedLines,
      changedLines,
      preLines,
      fileLines,
      rewriteRatio,
      heavy,
      binary: f.binary,
    };
  });

  return {
    diffLines: plan.diffLines,
    diffChars: plan.diffChars,
    srcDiffLines: plan.srcDiffLines,
    testDiffLines: plan.testDiffLines,
    docsDiffLines: plan.docsDiffLines,
    generatedDiffLines: plan.generatedDiffLines,
    wrapperSignal: plan.wrapperSignal,
    chunks: plan.chunks,
    files,
    selection: buildSelectionIdentity(diffText, plan.chunks),
    budget: reviewBudget(
      {
        srcDiffLines: plan.srcDiffLines,
        diffLines: plan.diffLines,
        changedFiles: files.length,
      },
      context,
    ),
  };
}

/**
 * Warn when the report itself is too large for one `read_file` call.
 *
 * The orchestrator reads this file the same way an agent reads a chunk, and it
 * truncates at the same ceiling — silently losing the tail of `chunks[]`, which
 * is the meta-version of the coverage hole this whole design closes. The report
 * stays pretty-printed so it can be paged by line; a compact one-line JSON
 * could not be paged at all.
 */
// レポートそのものが read_file の 1 回分を超えるときに警告する。
// 全体を取りまとめる側も担当者がチャンクを読むのと同じ方法でレポートを読むため、同じ上限で chunks[] の末尾を見落としうる。
// 行単位で続きを読めるようインデントを付ける。
// 1 行の圧縮 JSON ではページ分けできない。
// 【補足】ファイルが読めない（stat 失敗）場合は黙って何もしない。警告は stderr に出すだけで処理は止めない。
export function warnOnReportSize(path: string, cap: number): void {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return;
  }
  if (size > cap) {
    writeStderrLine(
      `NOTE: the plan report is ${size} bytes, past what one read_file call ` +
        `returns (~${cap}). Page it with offset/limit until isTruncated is false.`,
    );
  }
}

/**
 * Serialize a plan report so it is both **pageable** and **small**.
 *
 * Those pull in opposite directions. Compact JSON is one enormous line, and
 * `read_file` pages at line boundaries, so a report that does not fit in one
 * call could never be read at all. Fully indented JSON pages fine but spends
 * four lines on `{ "startLine": 812, "endLine": 815 }`, and a heavily rewritten
 * file contributes hundreds of those: on PR #6457 — 7 files, one of them
 * rewritten — indentation alone pushed the report to 25 070 bytes, past the
 * ~25 000 a single read returns. The report that tells an agent how to page
 * everything else could not itself be read in one call.
 *
 * So indent the structure and inline the leaves. Same JSON, same semantics,
 * one range per line, 12% smaller.
 */
// ページ分けでき、かつ小さい形式で計画レポートをシリアライズする。
// 圧縮 JSON は巨大な 1 行になるので、行単位で読む read_file では 1 回に収まらなければ最後まで読めない。
// 一方、すべてにインデントを付けると startLine と endLine の 1 組に 4 行を使い、大きな書き換えでは数百組になる。
// PR #6457 は 7 ファイル中 1 件を書き換えただけでインデントによって 25,070 バイトに達し、1 回に読める約 25,000 バイトを超えた。
// 他の成果物の読み方を伝えるレポート自体が 1 回で読めなくなるため、全体の構造にはインデントを付け、末端の範囲は 1 行ずつにまとめる。
// JSON の意味は保ったまま 12% 小さくなる。
// 【補足】処理手順: (1) JSON.stringify で 2 スペースインデント → (2) 正規表現で {start,end}・{startLine,endLine}・
// {newStart,newEnd}・{path,newStart,newEnd} の 4 種類のオブジェクトだけを 1 行に畳む → (3) 末尾に改行を付ける。
// 例: 4 行の `{\n "startLine": 812,\n "endLine": 815\n}` → `{ "startLine": 812, "endLine": 815 }`。
export function stringifyPlanReport(report: unknown): string {
  const indented = JSON.stringify(report, null, 2);
  // Collapse each two-field range onto one line. The patterns require unescaped
  // double quotes, and JSON escapes every quote inside a string value as `\"`,
  // so no path, ref, or message can be mistaken for a range.
  // 2 フィールドを持つ各範囲を 1 行にまとめる。
  // パターンが要求するのはエスケープされていない二重引用符であり、JSON は文字列内の引用符をエスケープするので、パス、ref、メッセージを範囲と取り違えない。
  return (
    indented
      .replace(
        /\{\s*"start": (\d+),\s*"end": (\d+)\s*\}/g,
        '{ "start": $1, "end": $2 }',
      )
      .replace(
        /\{\s*"startLine": (\d+),\s*"endLine": (\d+)\s*\}/g,
        '{ "startLine": $1, "endLine": $2 }',
      )
      .replace(
        /\{\s*"newStart": (\d+),\s*"newEnd": (\d+)\s*\}/g,
        '{ "newStart": $1, "newEnd": $2 }',
      )
      .replace(
        /\{\s*"path": ("(?:[^"\\]|\\.)*"),\s*"newStart": (\d+),\s*"newEnd": (\d+)\s*\}/g,
        '{ "path": $1, "newStart": $2, "newEnd": $3 }',
      ) + '\n'
  );
}

/**
 * The plan's `incremental` field, as both producers write it and every
 * consumer reads it.
 *
 * NESTED, deliberately. The PR flow's block answers two questions — MAY this
 * anchor scope the round (`since`/`effective`/`reason`, which only that flow
 * has) and WHICH files it scoped to — and the second is what the brief
 * renderer and the roster read. The local flow has no ruling to report, only
 * a scope, so it writes the same `scope` key and nothing else. Flattening it
 * on one side is not a shorter spelling of the same thing: the consumers key
 * on `incremental.scope`, so a flat local block renders no incremental frame
 * at all and every widened file is re-reviewed from scratch — the exact token
 * burn this feature exists to prevent, and invisible, because the diff IS
 * sliced and the round looks incremental everywhere else.
 */
// 両方の生成元が書き、全利用側が読む計画の incremental フィールド。
// 意図的に入れ子にする。
// PR 経路のブロックは、その起点で範囲を決めてよいか（since、effective、reason は PR 固有）と、どのファイルを対象にしたかを示す。
// 指示の描画と担当者の選定が読むのは後者。
// ローカル経路は範囲だけを報告するため、同じ scope キーのみを書く。
// 読み取り側は incremental.scope を参照するため、一方だけ平坦にするとローカルの増分指示が消え、再追加した全ファイルを一からレビューする。
// 差分自体は正しく絞られ、他の箇所では増分に見えるので、余分なトークン消費に気付きにくい。
export interface IncrementalBlock {
  scope?: IncrementalScope;
}

/**
 * WHICH files an incrementally-scoped round reviews, and why. It lives HERE,
 * beside the other plan-report shapes, and not in a module of its own: a
 * types-only module is erased by esbuild at every import site, and the
 * bundle-staleness digest guard rightly refuses a review-source file the
 * bundle can never contain.
 */
// 増分ラウンドがどのファイルをなぜ調べるかを記録する。
// 他の計画レポートの型と同じ場所に置く。
// 型だけの独立モジュールはすべてのインポート箇所で esbuild が消去するため、バンドルの鮮度を確認するダイジェスト検査では、バンドルに含まれ得ないレビューソースとして拒否される。
export interface IncrementalScope {
  /**
   * What the scope is measured FROM: a commit sha on the PR flow, a
   * content-addressed state id on the local flow. Display-only downstream —
   * briefs render its first 12 characters.
   */
  // 範囲の基準点。
  // PR 経路はコミット SHA、ローカル経路は内容に基づく状態 ID。
  // 後続では表示専用で、指示書に先頭 12 文字を出す。
  anchor: string;
  /** Files changed since the anchor — reviewed on their hunks, in full. */
  // 起点以降に変更されたファイル。
  // そのすべてのハンクを通してレビューする。
  deltaFiles: string[];
  /**
   * Still-clean files pulled back in by the one-hop widening, each with the
   * changed files it imports — the seam its brief directs the agent at.
   */
  // 直接のインポート関係をたどって再追加した確認済みファイルと、それぞれが読み込む変更ファイル。
  // 担当者への指示はその間の連携の確認を求める。
  interaction: Array<{ path: string; importsChanged: string[] }>;
  /**
   * How many still-clean files this scope leaves out. A count, not a list:
   * nothing downstream reads the names, and on a large plan the list alone
   * measured 23 KB against the plan's one-read budget.
   */
  // この範囲から除外した確認済みファイルの数。
  // 後続処理は名前を使わず、大きな計画では一覧だけで 23 KB に達して 1 回の読み取り上限を圧迫するため、件数だけを記録する。
  contextFileCount: number;
  /**
   * Where the full-range diff still is, for a reader who needs all of it.
   * The local flow writes it; the PR flow has no retained full-range diff to
   * point at yet and omits the field.
   */
  // 全範囲の差分が必要な読者に向けた保存場所。
  // ローカル経路はこれを書き込む。
  // PR 経路は全範囲の差分を保存していないのでフィールドを省く。
  fullDiffPath?: string | null;
  /**
   * Cached paths whose RECORDED change is gone from this capture — the file
   * deleted, or the change discarded back to the diff base — while no diff
   * section survives for them. The scope-emptied stop's split key: a cache
   * finding citing one of these is SUPERSEDED (the bytes it cited no longer
   * exist), and one citing any other path sits byte-identical to the round
   * that recorded it. Published as a LIST because the split is per cited
   * path and file presence cannot answer it — a discarded change leaves the
   * file present with the cited bytes gone. Bounded by the cache's file
   * count; absent when empty.
   */
  // ファイルの削除や変更の取り消しにより、キャッシュに記録していた変更が現在の取得結果から消え、差分セクションも残らないパス。
  // 対象範囲が空で停止するとき、指摘がこれらのパスを引用していれば根拠のバイト列はもう存在せず、指摘は旧情報と判定する。
  // ほかのパスなら記録時のラウンドとバイト単位で一致する。
  // 取り消しではファイルだけが残ることもあり、その有無で判定できないため、パスごとの一覧を公開する。
  // 件数はキャッシュ内のファイル数以下で、空なら省く。
  supersededPaths?: string[];
}

/**
 * Render an incremental anchor for humans: truncate only sha-shaped labels.
 * The label space holds 40-64-hex commit shas AND the literal
 * `content-verdicts`; a blind 12-char slice printed `content-verd` into the
 * summary line and every brief. One copy, because `agent-prompt`'s two call
 * sites (the summary line and the chunk frames) must never drift.
 */
// 人が読む増分レビューの起点名は、SHA の形のものだけ短縮する。
// 40～64 桁の 16 進コミット SHA のほか、固定文字列 content-verdicts もあり、一律に先頭 12 文字を取ると要約行と全指示書に content-verd と表示される。
// agent-prompt の 2 箇所（要約と各チャンクの枠）でずれないよう、同じ実装を使う。
export function displayAnchor(label: string): string {
  return /^[0-9a-f]{40,64}$/i.test(label) ? label.slice(0, 12) : label;
}
