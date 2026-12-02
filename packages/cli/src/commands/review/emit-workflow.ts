/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review emit-workflow`: a complete review roster or a selected wave,
// dispatched by one fixed workflow while preserving the recorded prompts.
// qwen review emit-workflow はレビューの全担当者、または選択したグループを 1 つの定型ワークフローで起動し、記録済みのプロンプトをそのまま渡す。

// 【補足】このファイルの役割: `/review` スキルの並列レビュー（fan-out）段階で、レビュー担当エージェント群を
// 「LLM が手で 1 体ずつ起動する」代わりに「生成済みワークフロースクリプトを 1 回呼ぶ」形にするサブコマンド。
// 1. plan-diff が書いた計画（plan report JSON）を読む。
// 2. lib/roster.ts の requiredAgents() で必要な担当者一覧を決め、agent-prompt.ts の buildLaunch() で
//    各担当者のプロンプト（指示書）を作る。--batch 指定時は agent-prompt --batch のマニフェストを読む。
// 3. workflow-script.ts の buildReviewWorkflowScript() でスクリプト文字列にし、一時ファイル経由で保存する。
// 4. 標準出力にはスクリプトのパスと人数だけを出す。オーケストレーター LLM はそれを Workflow ツールに渡す。
// 登録元: packages/cli/src/commands/review.ts（emitWorkflowCommand）。手順の記述は
// packages/core/src/skills/bundled/review/SKILL.md。配布確認は check-coverage.ts がプロンプト記録と照合する。

import type { CommandModule } from 'yargs';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { buildLaunch, worktreeResidueOf } from './agent-prompt.js';
import { usableLineCount } from './lib/budget.js';
import {
  ensureWritableReviewWorkflowsDir,
  inertPath,
  reviewWorkflowScriptPath,
} from './lib/paths.js';
import { recordPrompt } from './lib/prompt-record.js';
import { readWorkflowBatches } from './lib/workflow-batch.js';
import type { PlanReport } from './lib/report.js';
import { requiredAgents, type RosterPlan } from './lib/roster.js';
import {
  buildReviewWorkflowScript,
  type WorkflowAgentSpec,
} from './workflow-script.js';

// 【補足】yargs が解析したコマンドライン引数。plan は計画 JSON のパス、rules はプロジェクトルールのパス、
// batch は agent-prompt --batch が出力したマニフェストのパス（複数可）。`?` は省略可能なプロパティ。
interface EmitWorkflowArgs {
  plan: string;
  rules?: string;
  batch?: string[];
}

/** Unknown size cannot safely select the initial roster's topology. */
// サイズが不明な状態では、最初の担当者構成を確実に選べない。
// 【補足】戻り値は「拒否理由の文字列」か「問題なしを表す null」。例外を投げずに理由を返すので、
// 呼び出し側（refuseBlockedFanOut やテスト）が扱い方を選べる。TypeScript の `string | null` はユニオン型で、
// Java の Optional<String> に近い意図を型で表す。
export function fanOutBlocker(plan: RosterPlan): string | null {
  if (!usableLineCount(plan.srcDiffLines) || !usableLineCount(plan.diffLines)) {
    return 'this plan carries no usable diff size fields, so its topology is unknown.';
  }
  return null;
}

/**
 * Throw when the plan is one the generated fan-out cannot serve. Called by
 * the handler BEFORE the session directory is created — a blocked plan must
 * leave no empty tree a later sweep finds — and again by the builder, whose
 * contract direct callers rely on.
 */
// 生成する並列ワークフローが計画に対応できなければ例外を送出する。
// ハンドラーはセッションディレクトリ作成前に呼び、拒否した計画が後の掃除処理に空ディレクトリを残さないようにする。
// ビルダーを直接呼ぶ側にも同じ契約を保証するため、ビルダー側でも調べる。
function refuseBlockedFanOut(plan: RosterPlan): void {
  const blocker = fanOutBlocker(plan);
  if (blocker) {
    throw new Error(
      `emit-workflow: ${blocker} Rebuild the plan before dispatching.`,
    );
  }
}

/**
 * The roster this plan requires, each entry carrying the prompt the
 * hand-launched path would have printed for it.
 *
 * Writes as it goes — `buildLaunch` writes each brief beside the plan, and
 * each prompt is recorded — because those two artifacts ARE the delivery
 * evidence: the brief is what the agent reads, and the record is what
 * `check-coverage` compares the launch against. Building them without writing
 * them would produce a roster no gate could check.
 */
// 計画に必要な各担当者と、手動起動で表示するものと同じプロンプトを組にする。
// 作成と並行して buildLaunch が計画の隣に各指示書を書き、各プロンプトも記録する。
// 指示書は担当者が読むもの、プロンプト記録は check-coverage が実際の起動と照合するものであり、両方が配布の証拠になる。
// 生成だけで保存しなければ、確認できる記録が残らない。
export function buildFanOutRoster(
  report: PlanReport,
  planPath: string,
  rules?: string,
): WorkflowAgentSpec[] {
  // 【補足】`as RosterPlan` は型アサーション（キャスト）。実行時の検査は行われないため、
  // 必要なフィールドの有無は fanOutBlocker() などで個別に確認している。
  const plan = report as RosterPlan;

  refuseBlockedFanOut(plan);

  // The state of the shared review worktree AT BUILD TIME, probed the same
  // way the hand-launched path does (agent-prompt's handler) and threaded
  // into every build below: both paths go through `buildLaunch`, and its
  // byte-parity invariant covers the residue evidence block too. A probe
  // only one path ran would leave the other's briefs silent about a dirty
  // tree — every dispatched agent then reads foreign files as the PR's code,
  // and no gate catches it, because each path records its own prompts and
  // coverage compares like with like.
  // 共有レビュー用ワークツリーの状態を、指示を組み立てる時点で手動起動（agent-prompt のハンドラー）と同じ方法で調べ、その結果を下のすべての組み立て処理に渡す。
  // 両経路は buildLaunch を使い、残留変更の証拠を含めてバイト単位で同じ指示書になる必要がある。
  // 一方だけが検査すると、他方では変更が残ったツリーを知らせず、各担当者が別のファイルまで PR のコードとして読んでしまう。
  // どちらも自分が書いたプロンプトと照合するため、配布の確認では差を検出できない。
  const residue = worktreeResidueOf(report);
  if (residue.unmeasured) {
    writeStderrLine(
      `warning: could not measure whether the review worktree is clean (reason: ` +
        `${inertPath(residue.unmeasured)}). Every brief built by this call says so; an unmeasured tree is ` +
        'not a clean one.',
    );
  }
  if (residue.paths.length > 0) {
    const unlisted = residue.total - residue.paths.length;
    writeStderrLine(
      `warning: the review worktree carries changes its commit does not: ${residue.paths
        .map(inertPath)
        .join(', ')}` +
        (unlisted > 0
          ? ` (and ${unlisted} more — this list is capped; \`git status --porcelain --untracked-files=all\` has the full set)`
          : '') +
        '. Every brief built by this call names those paths and says a defect confined to them ' +
        'is not a finding; the code-reading ones also carry the rule that evidence comes from ' +
        '`git show HEAD:<path>`. Restore them BEFORE dispatching the workflow — a probe left in the ' +
        "shared tree reads to an auditor as the PR's own code, and to Agent 7's build and test " +
        "run as the PR's own failure — and then RE-RUN this same command so the script is rebuilt: " +
        'the suppression above is baked into the briefs it writes, so dispatching it after a ' +
        'restore tells every agent to drop findings in a file that is by then exactly the ' +
        "PR's code. (The prompt records are overwritten, so a rebuild is what the delivery " +
        'check compares against.)',
    );
  }

  // 【補足】必要な担当者ごとに buildLaunch() でプロンプトを生成する。担当は 2 種類あり、
  // 差分の一部（chunk）を読む担当と、役割（role、必要ならファイル指定付き）で決まる担当がある。
  // 戻り値の配列は workflow-script.ts の buildReviewWorkflowScript() にそのまま渡される。
  return requiredAgents(plan).map((req): WorkflowAgentSpec => {
    const { key, prompt } = buildLaunch(
      report,
      planPath,
      req.role === 'chunk'
        ? { chunk: req.chunk }
        : { role: req.role, file: req.file },
      rules,
      residue,
    );
    // The same guard `--roster` makes, for the same reason: the roster is
    // what coverage holds the run to, and the key is what the brief was
    // written under. If they ever disagree, every delivery check downstream
    // reads "brief never reached an agent" on a run that did everything right.
    // --roster と同じ理由で同じ検査をする。
    // 担当者一覧は実行結果の照合に使い、そのキーの下に指示書を書く。
    // 両者が違うと、正しく実行しても後のすべての照合が「担当者に指示書が届かなかった」となる。
    if (key !== req.key) {
      throw new Error(
        `emit-workflow: built "${key}" where the roster requires "${req.key}" ` +
          '— the agent could never be matched to the requirement. This is a ' +
          'bug in the CLI, not in the call.',
      );
    }
    // What was handed out, at a path derived from the plan. `check-coverage`
    // compares this against the prompt the harness recorded the agent being
    // launched with; an unrecorded launch reads as an agent that never ran.
    // 実際に渡した指示を計画から導いたパスに残す。
    // check-coverage は Harness の起動記録にあるプロンプトとこれを比較する。
    // 配布記録がなければ、エージェントが実行されなかったように見える。
    recordPrompt(planPath, key, prompt);
    return { key, prompt };
  });
}

// 【補足】コマンド本体。例外はそのまま yargs まで伝わり、CLI のエラーとして表示される。
// 処理順は「引数の組み合わせ検査 → 計画読込 → ルール読込 → 初期構成の検査 → 出力先検査 →
// 担当者とプロンプト記録の生成 → スクリプト保存 → パス出力」。副作用（記録の書き込み）の前に検査を済ませる。
function runEmitWorkflow(args: EmitWorkflowArgs): void {
  if (args.batch !== undefined && args.rules !== undefined) {
    throw new Error(
      'emit-workflow: --rules cannot be combined with --batch; project rules are already recorded in each batch.',
    );
  }
  let report: PlanReport;
  try {
    report = JSON.parse(readFileSync(args.plan, 'utf8')) as PlanReport;
  } catch (err) {
    throw new Error(
      `emit-workflow: cannot read the plan ${args.plan}: ${(err as Error).message}`,
    );
  }

  // Same refusal as `agent-prompt`, for the same reason: a rules path that
  // does not resolve would silently review without the project rules the run
  // was told to enforce.
  // agent-prompt と同じ理由で拒否する。
  // ルールのパスが解決できないまま続けると、適用を求められたプロジェクトルールなしでレビューしてしまう。
  let rules: string | undefined;
  if (args.rules) {
    try {
      rules = readFileSync(args.rules, 'utf8');
    } catch (err) {
      throw new Error(
        `emit-workflow: cannot read the rules ${args.rules}: ` +
          `${(err as Error).message}. Omit --rules if this review has none.`,
      );
    }
  }

  // Batch manifests already select their roles; only a fresh roster needs
  // the plan's diff sizes to choose its topology.
  // バッチのマニフェストは担当を選択済み。
  // 差分サイズから初期構成を決める必要があるのは、新規に担当者一覧を作る場合だけ。
  if (args.batch === undefined) refuseBlockedFanOut(report as RosterPlan);
  const batchAgents =
    args.batch === undefined
      ? undefined
      : readWorkflowBatches(args.plan, args.batch);

  // Validate the output directory before building any delivery evidence.
  // 配布を示す記録を作る前に、出力先ディレクトリを検証する。
  ensureWritableReviewWorkflowsDir();
  // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を評価する。
  // バッチ指定がなければここで初めて担当者一覧を作り、プロンプト記録も書き込まれる。
  const agents = batchAgents ?? buildFanOutRoster(report, args.plan, rules);
  const planWorktree = (report as RosterPlan).worktreePath;
  const script = buildReviewWorkflowScript(
    agents,
    typeof planWorktree === 'string' ? planWorktree : undefined,
  );
  // 【補足】保存先パスは計画のパスとスクリプト内容から決まる（lib/paths.ts）。
  // 一時ファイル名には randomUUID() を付け、同時実行でも衝突しないようにしている。
  const scriptPath = reviewWorkflowScriptPath(args.plan, script);

  const temporaryPath = `${scriptPath}.${randomUUID()}.tmp`;
  // Temp-and-rename, and the write is inside the cleanup too: a failure
  // mid-write (ENOSPC, EIO) throws AFTER the temp file exists, and a finally
  // that only covered the rename would leave the half-written shape behind.
  // The rename also replaces an existing entry at the target — a symlink
  // planted there is replaced, never written through.
  // 一時ファイルに書いてから名前を変更する。
  // 書き込みの途中で ENOSPC や EIO になる時点では一時ファイルがすでに存在するので、書き込み自体も finally の後始末が及ぶ範囲に入れ、未完了のファイルを残さない。
  // 名前変更は保存先に既存の項目があれば置き換える。
  // そこにリンクがあってもリンク経由では書き込まない。
  try {
    writeFileSync(temporaryPath, script, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporaryPath, scriptPath);
  } finally {
    rmSync(temporaryPath, { force: true });
  }

  // One path and a count. Nothing here is a prompt: the prompts are inside the
  // script, which nobody is asked to read, retype or relay — which is the
  // property this command exists for.
  // 出力するのはパス 1 個と件数だけ。
  // プロンプトはスクリプト内にあり、誰にもその読み取り、再入力、中継を求めないようにするのがこのコマンドの目的である。
  writeStdoutLine(
    `${agents.length} agents required. The fan-out is a workflow: make ONE ` +
      'Workflow call with the scriptPath below and no `args`, and do not ' +
      'build agent calls by hand for this step.',
  );
  writeStdoutLine(`scriptPath: ${resolve(scriptPath)}`);
}

export const emitWorkflowCommand: CommandModule = {
  command: 'emit-workflow',
  describe:
    'Emit a review roster or selected batch as a runnable workflow script, so it ' +
    'is dispatched by code instead of hand-launched',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the plan report from Step 1',
      })
      .option('rules', {
        type: 'string',
        describe:
          'Path to the project rules from Step 2, if the project has any',
      })
      .option('batch', {
        type: 'string',
        array: true,
        requiresArg: true,
        describe:
          'Manifest paths emitted by agent-prompt --batch for this wave',
      }),
  handler: (argv) => {
    runEmitWorkflow(argv as unknown as EmitWorkflowArgs);
  },
};
