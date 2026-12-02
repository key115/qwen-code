/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review plan-diff`: partition an already-captured diff file into review
// chunks and emit the same plan `fetch-pr` emits.
//
// Step 3B's chunk agents are defined as "one per entry in `chunks[]`", and only
// `fetch-pr` produced a chunk plan. A local-diff review, or a cross-repo review
// in lightweight mode, therefore routed into a topology it had no chunk list
// for — no receipts, no tiling guarantee, and the orchestrator left to improvise
// line ranges. Those two paths now capture their diff to a file (redirection
// bypasses Shell model-output truncation) and run this.
// qwen review plan-diff は取得済みの差分ファイルをチャンクに分け、fetch-pr と同じレビュー計画を出力する。
// ステップ 3B は chunks[] の各要素に 1 人ずつ担当者を割り当てるが、以前は fetch-pr しか計画を作らず、ローカル差分や別リポジトリの軽量レビューでは分割一覧なしでその段階に入っていた。
// その結果、担当範囲の記録も全体を覆う保証もなく、取りまとめ役が行範囲を決めていた。
// 現在は両経路とも差分をファイルへ直接出力し、シェルツールがモデルに返す出力の切り詰めを避けてから、このコマンドを実行する。

// 【補足】このファイルの役割: `qwen review plan-diff <diff_path> --out <json>` の実装。
// packages/cli/src/commands/review.ts でサブコマンドとして登録され、/review スキル
// （packages/core/src/skills/bundled/review/SKILL.md の Step 1「Diff capture and the review topology」節）がローカル差分や軽量モードで呼ぶ。
// 同じ形式の計画 JSON を作る兄弟コマンドは fetch-pr.ts（PR のワークツリーあり）と capture-local.ts（ローカル作業ツリー）。
// 主な依存: lib/diff-plan.ts の buildDiffPlan()（チャンク分割）、lib/report.ts の buildPlanReport()（共通レポート）、
// lib/deadline.ts の captureDeadline()（実行期限）、lib/effort.ts の planEffortField()（作業量レベル）。
// 出力 JSON は後続の agent-prompt / emit-workflow / check-coverage などが読み、チャンク担当エージェントの割り当てに使う。

import type { CommandModule } from 'yargs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  writeStdoutLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  commandPrefixed,
  ensureReviewTmpDir,
  writesIntoReviewTmp,
} from './lib/paths.js';
import { planEffortField } from './lib/effort.js';
import { HOSTNAME_RE } from './lib/gh.js';
import {
  deadlineOption,
  EFFORT_OPTION,
  type ReviewEffort,
} from './parse-args.js';
import {
  buildDiffPlan,
  DEFAULT_MAX_CHUNK_LINES,
  READ_FILE_CHAR_CAP,
} from './lib/diff-plan.js';
import {
  buildPlanReport,
  warnOnReportSize,
  type PlanReport,
  stringifyPlanReport,
} from './lib/report.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import { captureDeadline, validateDeadlineFlag } from './lib/deadline.js';

// 【補足】yargs が解析した引数。diff_path は位置引数なのでスネークケース、オプションはキャメルケースで届く。
interface PlanDiffArgs {
  diff_path: string;
  out: string;
  /** yargs camelCases `--max-chunk-lines`; the snake_case form does not exist. */
  // yargs は --max-chunk-lines をキャメルケースに変換する。
  // スネークケースのフィールドはない。
  maxChunkLines: number;
  /** The PR this diff came from — passed ONLY after `pr-context` succeeded. */
  // 差分の取得元の PR。
  // pr-context に成功した場合だけ渡す。
  pr?: number;
  repo?: string;
  /** The PR's host — recorded so Agent 0's evidence fetch is welded with it. */
  // PR のホスト。
  // 担当者 0 が証拠取得に使うコマンドに同じホストを組み込むため記録する。
  host?: string;
  effort?: ReviewEffort;
  /** `--deadline`: minutes, or `none`; omitted for the tier's default wall. */
  // --deadline は分単位または none。
  // 省略すればその段階の既定の制限時間を使う。
  deadline?: string;
}

/** A plan for a diff nobody fetched: no worktree — and PR identity only when
 *  the caller resolved one (--pr/--repo, lightweight cross-repo mode). Declared
 *  here so a refactor away from the conditional spread cannot silently drop the
 *  fields the roster's Agent-0 requirement reads. */
// fetch-pr を使わない差分の計画にはワークツリーがなく、呼び出し側が --pr と --repo で取得元を特定した場合だけ PR 識別情報がある（別リポジトリの軽量モード）。
// ここで宣言し、条件付きスプレッドを別の実装に変えても、担当者 0 の要否に使うフィールドが知られずに消えないようにする。
// 【補足】`PlanReport & {...}` は交差型（intersection type）で、PlanReport の全フィールドに右側のフィールドを足した型。
// Java の「継承して項目を追加したクラス」に近いが、クラスではなく構造的な型の合成である。
type PlanDiffResult = PlanReport & {
  diffPath: string;
  diffPathAbsolute: string;
  prNumber?: string;
  ownerRepo?: string;
  /** The PR's host, when the caller passed one (GitHub Enterprise). */
  // 呼び出し側が指定した場合の PR ホスト（GitHub Enterprise など）。
  host?: string;
  /** The review's effort, recorded so the roster reads one value everywhere. */
  // すべての場所で同じ値から担当者を選べるよう、レビューの effort を記録する。
  effort?: ReviewEffort;
};

// 【補足】処理の流れ:
//   1. --deadline の検証（重い処理の前に引数エラーを出す）
//   2. 差分ファイルの読み込み
//   3. --pr / --repo の組の整合性と --host の形式を検証（TypeError → exit 2）
//   4. buildDiffPlan() でチャンク分割し、captureDeadline() で実行期限を決定
//   5. PR 識別情報・レポート共通部・期限・effort をスプレッド構文で 1 つのオブジェクトに合成
//   6. --out に JSON を書き出し、差分が空なら警告、規模の要約を標準エラーに出す
function runPlanDiff(args: PlanDiffArgs): void {
  const { diff_path: diffPath, out } = args;
  // A malformed or too-short --deadline is a usage error (exit 2, like
  // --host below), and it must fail here, before the diff is read and
  // planned, not at the plan write after that work is done — both bars, the
  // env-free floor and this shell's pricing. The same validation runs again
  // inside `captureDeadline`; it is pure given the environment.
  // 形式が不正または短すぎる --deadline は下の --host と同じ引数エラー（終了コード 2）。
  // 環境によらない下限と、このシェルで必要な時間の両方を、差分を読んで計画する前に検証する。
  // 書き出し時点まで処理を進めないためである。
  // captureDeadline 内でも同じ検証を行い、環境が同じなら結果も同じになる。
  validateDeadlineFlag(process.env, args.deadline);

  let diffText: string;
  try {
    diffText = readFileSync(diffPath, 'utf8');
  } catch (err) {
    throw new Error(
      `Cannot read diff file ${diffPath}: ${(err as Error).message}`,
    );
  }

  // Exactly one of the pair is a call error: the roster requires Agent 0 only
  // when the plan carries both, and a plan with half an identity would silently
  // drop the requirement the caller meant to add. (No `plan-diff:` prefix here
  // — the handler's catch prepends it once; a doubled prefix is a bug.)
  // 組の一方だけを指定するのは呼び出しエラー。
  // 両方が計画にある場合だけ担当者 0 を必要とするため、片方だけなら呼び出し側の意図と異なり要件が黙って外れる。
  // plan-diff: はハンドラーの catch が 1 回付けるので、ここでは付けず二重の接頭辞を防ぐ。
  if ((args.pr === undefined) !== (args.repo === undefined)) {
    throw new TypeError(
      '--pr and --repo go together — the roster requires the ' +
        'issue-fidelity agent only when the plan carries the full PR identity.',
    );
  }

  // The plan is a file on disk and the role-0 weld interpolates this host
  // unquoted into a shell command the agent runs verbatim — validate before
  // recording, as fetch-pr's handler does via setGhHost's HOSTNAME_RE.
  // A NON-EMPTY all-whitespace `--host` must be rejected, not dropped from
  // the plan (dropping would route the welded evidence fetch at github.com).
  // 計画のホスト名はディスクに保存され、その後、担当者 0 がそのまま実行するシェルコマンドに引用符なしで組み込まれる。
  // fetch-pr が setGhHost の HOSTNAME_RE を使うのと同様、記録前に検証する。
  // 空でなく空白だけの --host を指定なしとして落とすと証拠の取得先が github.com に変わるため、拒否する。
  const host =
    args.host === undefined || args.host === '' ? undefined : args.host.trim();
  if (host !== undefined && !HOSTNAME_RE.test(host)) {
    throw new TypeError(
      `--host is not a hostname: ${JSON.stringify(args.host)}`,
    );
  }

  // 【補足】wall.fields は計画に書く期限フィールド（deadlineSeconds / deadlineSource、または空）、
  // wall.explicit は「明示的な期限があるか」で、buildPlanReport() の監査ラウンド数の上限判断に渡す。
  const plan = buildDiffPlan(diffText, args.maxChunkLines);
  const wall = captureDeadline(process.env, args.deadline, plan);
  const result: PlanDiffResult = {
    diffPath,
    diffPathAbsolute: resolve(diffPath),
    // The PR identity, when the caller resolved one. This is what lets the
    // roster require Agent 0 on a lightweight cross-repo review — a diff-only
    // plan without it cannot demand an agent nobody could build. Passed only
    // when `pr-context` succeeded, so its presence doubles as the
    // context-availability signal.
    // 呼び出し側が解決した PR の識別情報。
    // これにより別リポジトリの軽量レビューでも担当者 0 を必須にできる。
    // 識別情報もワークツリーもない差分だけの計画では、用意できない担当者を要求しない。
    // pr-context の成功時だけ渡すため、コンテキストが利用できることも示す。
    // 【補足】`...(cond ? {a, b} : {})` は条件付きスプレッド。条件が偽なら空オブジェクトを展開するので、
    // キー自体が結果に現れない（値が undefined のキーが残るのとは異なり、JSON にも出力されない）。
    ...(args.pr !== undefined && args.repo !== undefined
      ? {
          prNumber: String(args.pr),
          ownerRepo: args.repo,
          // The host rides along so the welded Agent 0 command routes at the
          // Enterprise host — a lightweight run never executes fetch-pr, the
          // other writer of this fact. Validated above (HOSTNAME_RE).
          // Enterprise ホスト上の PR なら、担当者 0 用に組み立てたコマンドもそのホストに向ける。
          // 軽量実行では、通常この情報を書く fetch-pr を実行しない。
          // ホストは上で HOSTNAME_RE による検証済み。
          ...(host !== undefined ? { host } : {}),
        }
      : {}),
    // No `git show` is possible here — there is no ref to resolve a path
    // against — so per-file line counts and heaviness are unavailable. Chunk
    // coverage, which is what Step 3B needs, is not.
    // パスを解決する元の ref がなく git show は使えないため、ファイル別の行数や重さは分からない。
    // 一方、ステップ 3B に必要なチャンクの網羅性は確認できる。
    ...buildPlanReport(
      plan,
      null,
      {
        operatorRoundCap: operatorReviewSettings().reverseAuditRounds,
        hasDeadline: wall.explicit,
      },
      diffText,
    ),
    ...wall.fields,
    ...planEffortField(args.effort),
  };

  // A standalone plan-diff is a round's first writer into the scratch
  // directory, so the guard runs — but only when `--out` actually lands
  // there, like the sibling entry points. Guarding unconditionally refused
  // a hand-run whose artifacts stay outside the tree entirely, for a
  // directory it then never touched.
  // 単独の plan-diff はこのラウンドで初めて作業用ディレクトリに書く場合があるため、他の入り口と同じく --out が実際にそこを指すときだけ検査する。
  // 常に検査すると、成果物をすべてツリー外に置く手動実行まで、使用しないディレクトリを理由に拒否してしまう。
  if (writesIntoReviewTmp(out)) ensureReviewTmpDir('plan-diff');
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, stringifyPlanReport(result), 'utf8');
  writeStdoutLine(`Wrote diff plan to ${out}`);
  if (plan.diffLines === 0) {
    // A file-path review of an unchanged file lands here. An empty plan gives
    // the chunk agents nothing to read, and a review over nothing returns a
    // clean verdict. The skill has a no-diff branch; say so loudly in case it
    // is skipped.
    // 指定したファイルに変更がない場合の経路。
    // 計画が空ならチャンク担当者は何も読めず、そのままでは空の対象に問題なしの判定が出る。
    // スキルには差分なしの分岐があるが、そこに入らなかった場合にも伝わるよう明示する。
    writeStderrLine(
      `WARNING: the diff is empty — 0 chunks. Reviewing from this plan would ` +
        `examine no code. Review the file's current contents instead.`,
    );
  }
  writeStderrLine(
    `Diff: ${plan.diffLines} lines (${plan.srcDiffLines} source, ` +
      `${plan.testDiffLines} test, ${plan.docsDiffLines} docs, ` +
      `${plan.generatedDiffLines} generated) -> ${plan.chunks.length} review chunk(s)`,
  );
  // 【補足】計画 JSON がエージェントの read_file 1 回で読める文字数上限を超えそうなら警告する（lib/report.ts）。
  warnOnReportSize(out, READ_FILE_CHAR_CAP);
}

// 【補足】yargs のコマンド定義。--effort と --deadline のオプション定義は parse-args.ts の
// EFFORT_OPTION / deadlineOption() を共有し、他のサブコマンドと同じ説明・選択肢になるようにしている。
export const planDiffCommand: CommandModule = {
  command: 'plan-diff <diff_path>',
  describe:
    'Partition a captured diff file into review chunks and write the plan as JSON',
  builder: (yargs) =>
    yargs
      .positional('diff_path', {
        type: 'string',
        demandOption: true,
        describe: 'Path to a unified diff captured with the pinned flags',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path (will be overwritten)',
      })
      .option('pr', {
        type: 'number',
        describe:
          'The PR number this diff came from (lightweight cross-repo mode). ' +
          'Pass together with --repo, and ONLY after pr-context succeeded — ' +
          'it makes the roster require the issue-fidelity agent.',
      })
      .option('repo', {
        type: 'string',
        describe: 'owner/repo of the PR, together with --pr',
      })
      .option('host', {
        type: 'string',
        describe:
          "The PR's host (GitHub Enterprise), together with --pr/--repo — " +
          "recorded into the plan so Agent 0's issue-evidence fetch routes " +
          'at it; github.com when omitted',
      })
      .option('max-chunk-lines', {
        type: 'number',
        default: DEFAULT_MAX_CHUNK_LINES,
        describe:
          'Target size, in diff lines, of each review chunk. A chunk boundary falls on a hunk boundary; a hunk larger than this is split only at a top-level declaration, never inside a function.',
      })
      .option('effort', EFFORT_OPTION)
      .option('deadline', deadlineOption({ resumes: false })),
  handler: (argv) => {
    // The sibling handlers' contract: usage errors (a TypeError — the
    // malformed --host above) exit 2, everything else exits 1 — never an
    // uncaught crash banner for a repairable invocation.
    // 他のハンドラーと同じ契約。
    // 引数の誤り（不正な --host などの TypeError）は終了コード 2、それ以外は 1 とする。
    // 呼び直して修正できる誤りで未捕捉のクラッシュ表示を出さない。
    try {
      runPlanDiff(argv as unknown as PlanDiffArgs);
    } catch (err) {
      // writeStderrLineSafe, not writeStderrLine: a broken stderr (an
      // early-exited reader) must not let the throw escape the catch and
      // lose the exit-2/exit-1 classification this handler exists to give.
      // writeStderrLineSafe を使う。
      // 標準エラーの読み手が先に終了しても、書き込み例外が catch の外へ漏れて、本来知らせる終了値 2 と 1 の区別が失われないようにする。
      writeStderrLineSafe(commandPrefixed('plan-diff', (err as Error).message));
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
