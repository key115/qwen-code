/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview `/simplify` bundled skill — behavior-preserving cleanup with
 * four parallel review agents, or one inline pass when delegation is unavailable.
 *
 * 日本語
 * `/simplify` バンドルスキル。挙動を変えないコード整理を、4 つの並列レビューエージェントで行う。
 * 委譲（サブエージェントの起動）が使えない場合は、1 回のインライン（自分自身による）レビューで行う。
 *
 * 【補足】このファイルの役割: 変更差分を「再利用・単純化・効率・抽象度（altitude）」の 4 観点で見直し、
 * 修正まで行わせるプロンプトを組み立てる。バグ探しはしない（それは別のレビュー用途）。
 * index.ts の initBundledSkills() から登録される。プロンプト用の定数文字列の中身は実行時の値なので変更しない。
 */

import { AGENT_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import type { BundledSkillRegistrar } from './index.js';

// 【補足】getBody の第 2 引数で受け取るコンテキストのうち、このスキルが使う部分の型。
// skills/inlineSkillActivation.ts が {skillDir, sessionId, toolNames} を組み立てて渡す。
// toolNames には現在使えるツール名の一覧が入り、サブエージェントを起動できない深さでは
// Agent ツールが除外されている。
interface SimplifyBodyContext {
  skillDir: string;
  sessionId: string;
  toolNames?: readonly string[];
}

// 【補足】プロンプトの部品。REVIEW_SCOPE = 対象 diff の集め方、REVIEW_ANGLES = 4 つのレビュー観点、
// APPLY_FIXES = 指摘の重複排除と修正の進め方。buildSimplifyPrompt() で組み合わせる。
const REVIEW_SCOPE = `## Phase 0 — Gather the diff

Run \`git diff @{upstream}...HEAD\` (or \`git diff main...HEAD\` / \`git diff HEAD~1\`
if there is no upstream) to get the unified diff under review. If there are
uncommitted changes, or the range diff is empty, also run \`git diff HEAD\` and
include the working-tree changes. If a PR number, branch name, or file path was
passed as an argument, review that target instead. Treat this diff as the review scope.
`;

const REVIEW_ANGLES = `### Reuse

Find new code that reimplements existing functionality. Search shared utility
modules and files adjacent to the change, and name the existing helper to use.

### Simplification

Find unnecessary complexity introduced by the diff: redundant or derivable state,
copy-paste with slight variation, deep nesting, and dead code left behind.
Name the simpler form that does the same job.

### Efficiency

Find wasted work introduced by the diff: redundant computation, repeated I/O,
independent operations run sequentially, and blocking work added to startup or
hot paths. Check long-lived objects built from closures or captured environments
that retain large values from the enclosing scope; prefer a class or struct that
copies only the fields it needs. Name the cheaper alternative.

### Altitude

Check whether each change addresses the root cause at the right depth instead of
patching a symptom. Look for special cases layered on shared infrastructure.
Name a simpler, more general change to the underlying mechanism when that would
replace a fragile patch.
`;

const APPLY_FIXES = `Deduplicate findings that point at the same line or mechanism, then fix each
remaining issue directly. Skip findings whose fixes would change intended behavior,
require changes well outside the reviewed diff, or are false positives. Note the
skip rather than arguing with it.

Finish with a brief summary of what was fixed and what was skipped, or confirm
that the code was already clean.
`;

// 【補足】canDelegate（Agent ツールでサブエージェントを起動できるか）に応じて Phase 1/2 の文面を切り替える。
//   true  → 4 つのレビューエージェントを 1 メッセージで並列起動させ、全員の完了を待ってから修正させる。
//   false → 自分で 4 観点を 1 回でレビューさせ、要約に「並列レビューではなかった」ことを明記させる。
function buildSimplifyPrompt(canDelegate: boolean): string {
  const review = canDelegate
    ? `## Phase 1 — Review (4 cleanup agents in parallel)

Launch four independent review agents with the ${AGENT_TOOL_NAME} tool in a single
message so they run concurrently. Give each agent the diff and one of the four
angles below.`
    : `## Phase 1 — Review (4 cleanup angles, single pass)

The ${AGENT_TOOL_NAME} tool is unavailable or cannot spawn another agent in this context.
Review all four angles below yourself in this context, in one pass. Do not skip
an angle because delegation is unavailable.`;
  const apply = canDelegate
    ? `Wait for all four agents to complete. ${APPLY_FIXES}`
    : `${APPLY_FIXES}
State clearly in the summary that this was a single-pass inline review without
${AGENT_TOOL_NAME} delegation, not the full four-agent parallel review.
`;
  return `# Simplify: Code Cleanup

Improve the quality of the changed code without changing intended behavior.
Review reuse, simplification, efficiency, and altitude, then apply the fixes.
Do not hunt for correctness bugs.

${REVIEW_SCOPE}
${review}
For each finding, return \`file\`, \`line\`, a one-line \`summary\`, and the concrete
cost: what is duplicated, wasted, or harder to maintain.

${REVIEW_ANGLES}
## Phase 2 — Apply the fixes

${apply}`;
}

export function registerSimplifySkill(registrar: BundledSkillRegistrar): void {
  registrar.registerBundledSkill({
    name: 'simplify',
    description:
      'Review the changed code for reuse, simplification, efficiency, and altitude cleanups, then apply the fixes. Quality only — it does not hunt for bugs.',
    argumentHint: '[<target>]',
    location: 'bundled',
    body: '',
    userInvocable: true,
    disableModelInvocation: true,
    async getBody(args, context?: SimplifyBodyContext) {
      // No tool list means the capability is unknown, so assume delegation works.
      // ツール一覧が無い場合は能力が不明なので、委譲できるものとみなす。
      // 【補足】`a?.b?.includes(x) ?? true` は、context や toolNames が undefined なら true（既定値）になる。
      // 引数（PR 番号・ブランチ・パスなど）があれば先頭に「Review target」を付けてレビュー対象を指定する。
      const canDelegate = context?.toolNames?.includes(AGENT_TOOL_NAME) ?? true;
      const target = args?.trim();
      return `${target ? `Review target: \`${target}\`\n\n` : ''}${buildSimplifyPrompt(canDelegate)}`;
    },
  });
}
