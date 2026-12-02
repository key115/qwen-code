/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// A review roster or selected wave, as a workflow script.
//
// The script has two parts and only one of them varies. `FAN_OUT_BODY` is a
// fixed constant — the dispatch loop, the accounting, the fail-closed guards —
// and `buildReviewWorkflowScript` splices three literals in front of it: the
// roster the CLI computed, the worktree pin, and the subagent type. No logic
// is generated, only data, so the part that can be wrong is the part a test
// can execute.
//
// Why the roster is baked in rather than passed as `args`: the Workflow tool
// takes `args` as INLINE JSON ("Pass actual JSON, not a stringified value")
// and the vm sandbox has no filesystem — its globals are `agent`, `parallel`,
// `pipeline`, `phase`, `log`, `console`, `args`, `budget`, `workflow`, and
// nothing that opens a file. So an args-carried roster is a roster the model
// has to retype into its tool call, which is the failure this whole change
// exists to remove. Baked in, the model's call carries one path and no
// payload.
//
// Sandbox constraints this must respect (workflow-sandbox.ts):
//   - `meta` must be the first statement and a pure literal.
//   - `Date.now()` / `Math.random()` / `new Date()` throw — scripts are
//     deterministic so a resume can replay them.
//   - `parallel()` takes THUNKS and degrades a failed dispatch to a `null`
//     element rather than rejecting.
//
// No template literals in the body below: this file stores script source
// inside host template literals, so a backtick would end one and a `${` would
// splice host state into the script. String concatenation instead,
// deliberately.
//
// 日本語
// レビューの担当者一覧（roster）、または選んだウェーブ（wave）をワークフロースクリプトにする。
//
// スクリプトは 2 つの部分から成り、変わるのは片方だけである。FAN_OUT_BODY は固定の定数
// （起動ループ、集計、失敗時に中止する fail-closed のガード）で、buildReviewWorkflowScript は
// その前に 3 つのリテラル（CLI が算出した担当者一覧、ワークツリーの固定先、サブエージェントの型）を
// 差し込む。生成されるのはロジックではなくデータだけなので、誤りうる部分はテストで実行できる部分になる。
//
// 担当者一覧を args で渡さずスクリプトに埋め込む理由: Workflow ツールは args をインライン JSON
// （「文字列化した値ではなく実際の JSON を渡す」）として受け取り、vm サンドボックスにはファイルシステムがない。
// グローバルは agent、parallel、pipeline、phase、log、console、args、budget、workflow で、
// ファイルを開けるものはない。そのため args で渡す一覧は、モデルがツール呼び出しに打ち直す必要があり、
// それこそがこの変更全体で取り除こうとしている失敗である。埋め込めば、モデルの呼び出しはパス 1 つだけで
// ペイロードを持たない。
//
// 守るべきサンドボックスの制約（workflow-sandbox.ts）:
//   - meta は最初の文で、純粋なリテラルでなければならない。
//   - Date.now() / Math.random() / new Date() は例外を投げる。再開時に再実行（replay）できるよう、
//     スクリプトは決定的（deterministic）であるため。
//   - parallel() はサンク（thunk、引数なしで後から呼ぶ関数）を受け取り、起動の失敗を reject せず
//     その要素を null にして返す。
//
// 下の本文ではテンプレートリテラルを使わない。このファイルはスクリプトのソースをホスト側の
// テンプレートリテラルに格納しているため、バッククォートがあればそこでリテラルが終わり、`${` があれば
// ホスト側の状態がスクリプトに差し込まれてしまう。そのため意図的に文字列連結を使う。

import { REVIEW_BUILTIN_SUBAGENT_TYPE } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `qwen review emit-workflow`（packages/cli/src/commands/review/emit-workflow.ts）
// が呼ぶ buildReviewWorkflowScript() を提供し、レビュー用サブエージェントを一斉起動する
// Workflow ツール用の JavaScript スクリプト文字列を生成する。
// 生成物は「データ部（meta / AGENTS / WORKING_DIR / AGENT_TYPE の各リテラル）＋固定の FAN_OUT_BODY」。
// バッチ単位の担当者選択（マニフェストの作成・検証）は packages/cli/src/commands/review/lib/workflow-batch.ts が
// 扱い、readWorkflowBatches() が WorkflowAgentSpec の配列を返す。
// 注意: FAN_OUT_BODY は「文字列」であり、その中の `//` コメントは生成スクリプトの一部
// （実行時の値）なので、このファイルの日本語化の対象外として手を加えていない。

/** One agent, as the generated script's `AGENTS` literal carries it. */
// 生成スクリプトの AGENTS リテラルに格納する担当者 1 人分。
export interface WorkflowAgentSpec {
  /** The roster key — `check-coverage` looks the agent up under this. */
  // 担当者一覧のキー。
  // check-coverage はこれでエージェントを引く。
  key: string;
  /** The launch prompt, verbatim from `buildLaunch`. Passed, never built. */
  // buildLaunch が算出した起動プロンプトをそのまま受け渡し、ここでは組み立てない。
  prompt: string;
}

/**
 * The invariant half of the script: everything after the literals.
 *
 * Exported so its behaviour can be executed and asserted directly, rather
 * than inferred from the text of a generated file.
 */
// 各リテラルの後に続く、スクリプトの固定部分。
// 生成ファイルのテキストから動作を推測せず、直接実行して検証できるようエクスポートする。
// 【補足】FAN_OUT_BODY（生成スクリプトの本文）の処理概要:
// 1. AGENTS が空なら例外（誰も起動しないレビューを「問題なし」と誤認させない）。
// 2. parallel() で全担当者の agent() を同時に起動する。WORKING_DIR があるときだけ workingDir を渡す。
// 3. 戻り値が null / undefined / 空白のみの担当者を missingRoles に集める。
// 4. 1 人でも欠けたら例外（fail closed）。全員欠けた場合は原因調査を促す別メッセージ。
// 5. 全員そろえば { rosterSize, delivered, missingRoles } を返す。
// 本文内のバックスラッシュ付きの引用符やバッククォートは、ホスト側テンプレートリテラル内でのエスケープ表記。
export const FAN_OUT_BODY = `
if (!Array.isArray(AGENTS) || AGENTS.length === 0) {
  // An empty roster is not a clean review, it is a review that dispatched
  // nobody. Returning normally here would hand the caller zero findings and
  // zero missing roles, which reads as "nothing to report".
  throw new Error(
    'review fan-out: the generated roster is empty — no agent would run. ' +
      'Re-run \\'qwen review emit-workflow\\'.',
  );
}

phase('Review');
log(AGENTS.length + ' agents required by this batch');

// One thunk per required agent, dispatched together. The roster is data the
// CLI computed and wrote into this file; this loop cannot shorten it, and
// there is no branch in which an agent is skipped.
//
// AGENT_TYPE is the subagent type the hand-launched path sets as
// subagent_type, so workflow dispatch runs the same agent, with the same
// explicit tool list, over identical prompts; omitting it would substitute
// the runtime's terse default persona instead.
//
// WORKING_DIR is the review's worktree, or null for a review that has none.
// It is the workflow equivalent of the \`working_dir\` the hand-launched path
// sets on every Agent call: without it a dispatched agent reads the user's
// main checkout and describes the wrong tree. Passed only when there is one,
// because \`agent({workingDir})\` refuses an empty string rather than treating
// it as absent. Never together with \`isolation\` — the worktree already
// exists, and the two options are mutually exclusive.
const returns = await parallel(
  AGENTS.map((a) => () =>
    agent(
      a.prompt,
      WORKING_DIR
        ? {
            label: a.key,
            phase: 'Review',
            agentType: AGENT_TYPE,
            workingDir: WORKING_DIR,
          }
        : {
            label: a.key,
            phase: 'Review',
            agentType: AGENT_TYPE,
          },
    ),
  ),
);

// parallel() reports a failed dispatch as a null element rather than
// throwing, and a result whose visible text strips to empty delivered just
// as little — collect both by name. An agent silently missing from the
// fan-out is the one regression this path must not introduce, and the
// coverage gate cannot see this class — it asserts launches, and a
// cap-killed agent WAS launched — so this script is the consumer: any
// missing role fails the step below, instead of reaching the caller as a
// shorter finding set.
const delivered = [];
const missingRoles = [];
for (let i = 0; i < AGENTS.length; i++) {
  const value = returns[i];
  if (
    value === null ||
    value === undefined ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    missingRoles.push(AGENTS[i].key);
  } else {
    delivered.push({ key: AGENTS[i].key, text: value });
  }
}

// Fail closed on ANY missing required agent, not only when every one died:
// the roster is the set of dimensions the plan says this review needs, and
// a shortened delivered list would let the caller aggregate a review that
// silently lacks one of them.
if (missingRoles.length > 0) {
  if (missingRoles.length === AGENTS.length) {
    throw new Error(
      'review fan-out: every agent failed to deliver (' +
        missingRoles.join(', ') +
        '). Check the workflow journal and agent transcripts for the cause ' +
        '(including runtime limits and the worktree pin) before retrying. ' +
        'Do not treat this batch as a clean review.',
    );
  }
  throw new Error(
    'review fan-out: required agents failed to deliver (' +
      missingRoles.join(', ') +
      '). Recover completed results from the workflow journal and agent ' +
      'transcripts, then retry the missing agents. Do not aggregate this ' +
      'batch as complete until every required agent delivers.',
  );
}

return {
  rosterSize: AGENTS.length,
  delivered: delivered,
  missingRoles: missingRoles,
};
`;

/**
 * The full script for one review: `meta`, the roster literal, the worktree
 * pin, the subagent type, and the body.
 *
 * `meta.phases` mirrors the skill's step name so the run's progress display
 * reads like the step it is executing.
 *
 * `worktreePath` is the review's worktree (`plan.worktreePath`), or omitted
 * for a review that has none. Baked in as a literal for the same reason the
 * roster is: the sandbox has no filesystem and the model's call carries one
 * path and no payload, so anything the script needs has to be in the script.
 */
// 1 回のレビューの完全なスクリプト。
// meta、担当者一覧、ワークツリー指定、サブエージェントの型、本文の順になる。
// meta.phases はスキルのステップ名とそろえ、進行表示が実行中の工程を示すようにする。
// worktreePath は計画のレビュー用ワークツリーで、なければ省略する。
// サンドボックスにファイルシステムがなく、モデルの呼び出しが持つのはパスだけなので、担当者一覧と同様、スクリプトに必要な値をリテラルとして埋め込む。
export function buildReviewWorkflowScript(
  agents: readonly WorkflowAgentSpec[],
  worktreePath?: string,
): string {
  // Only the two fields the script reads are serialized. A field written here
  // and read nowhere would be a claim the file does not keep.
  // スクリプトが読む 2 フィールドのみをシリアライズする。
  // 利用されないフィールドは、実際には守っていない契約を示すことになる。
  const roster = agents.map((a) => ({ key: a.key, prompt: a.prompt }));
  // `null`, not `undefined`: the script branches on truthiness, and a plan
  // that carried an empty string must reach the script as "no worktree"
  // rather than as a pin `agent()` would then refuse.
  // undefined でなく null を使う。
  // スクリプトは値の真偽で分岐するため、計画の空文字列は agent() が拒否する固定先ではなく、ワークツリーなしとして渡す。
  const pin =
    typeof worktreePath === 'string' && worktreePath ? worktreePath : null;
  // 【補足】値はすべて JSON.stringify() でリテラル化して埋め込む。JSON は JavaScript の
  // 式として正しいので、プロンプト内の引用符や改行もエスケープされ、スクリプトを壊さない。
  // meta は Workflow サンドボックスの制約により先頭の文でなければならない。
  return (
    `export const meta = {\n` +
    `  name: 'review-batch',\n` +
    `  description: 'Launch every agent selected for this review batch in one fan-out',\n` +
    `  phases: [{ title: 'Review', detail: 'one agent per required role' }],\n` +
    `};\n\n` +
    `// Written by \`qwen review emit-workflow\`. The roster below is the one\n` +
    `// \`check-coverage\` holds this run to; editing it makes the two disagree.\n` +
    `const AGENTS = ${JSON.stringify(roster, null, 2)};\n` +
    `// The worktree every agent is pinned to, or null when the review has none.\n` +
    `const WORKING_DIR = ${JSON.stringify(pin)};\n` +
    `// The subagent type the hand-launched path sets on every Agent call.\n` +
    `const AGENT_TYPE = ${JSON.stringify(REVIEW_BUILTIN_SUBAGENT_TYPE)};\n` +
    FAN_OUT_BODY
  );
}
