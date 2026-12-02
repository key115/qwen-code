/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Parent command for 'qwen review'. Hosts the internal helpers used by
// the /review skill (presubmit checks, post-review cleanup) so the prompt
// can stay short and the logic stays testable.
// qwen review の親コマンド。
// /review スキルが使う提出前の確認やレビュー後の後片付けをまとめ、プロンプトを短く保ちながら処理をテストできるようにする。
//
// 【補足】このファイルの役割: `qwen review <subcommand>` の親コマンド。./review/ 配下の各サブコマンド
// （run, fetch-pr, presubmit, drive, ab-drive, cleanup など）を yargs に登録するだけで、自身は処理を持たない。
// - 呼び出し元: packages/cli/src/config/config.ts。引数に 'review' が含まれる場合だけ動的 import される
//   （全サブコマンドを読み込むため重い）。
// - 新しいサブコマンドを追加するときは、import・.command() 登録・demandCommand のメッセージの 3 か所を更新する。

import type { Argv, CommandModule } from 'yargs';
import { parseArgsCommand } from './review/parse-args.js';
import { matchRemoteCommand } from './review/match-remote.js';
import { composeReviewCommand } from './review/compose-review.js';
import { findingsCommand } from './review/findings.js';
import { recoverFindingsCommand } from './review/recover-findings.js';
import { fetchPrCommand } from './review/fetch-pr.js';
import { captureLocalCommand } from './review/capture-local.js';
import { captureTuiCommand } from './review/capture-tui.js';
import { planDiffCommand } from './review/plan-diff.js';
import { cacheCommitCommand } from './review/cache-commit.js';
import { repoContextCommand } from './review/repo-context.js';
import { prContextCommand } from './review/pr-context.js';
import { commentStatusCommand } from './review/comment-status.js';
import { loadRulesCommand } from './review/load-rules.js';
import { presubmitCommand } from './review/presubmit.js';
import { publishAssetsCommand } from './review/publish-assets.js';
import { resolveAnchorsCommand } from './review/resolve-anchors.js';
import { checkCoverageCommand } from './review/check-coverage.js';
import { agentPromptCommand } from './review/agent-prompt.js';
import { emitWorkflowCommand } from './review/emit-workflow.js';
import { buildTestCommand } from './review/build-test.js';
import { baseTreeCommand } from './review/base-tree.js';
import { scratchTreeCommand } from './review/scratch-tree.js';
import { testDeltaCommand } from './review/test-delta.js';
import { fixDeltaCommand } from './review/fix-delta.js';
import { driveCommand } from './review/drive.js';
import { abDriveCommand } from './review/ab-drive.js';
import { mockProviderCommand } from './review/mock-provider.js';
import { extractStepCommand } from './review/extract-step.js';
import { scriptLintCommand } from './review/script-lint.js';
import { dedupCandidatesCommand } from './review/dedup-candidates.js';
import { revertHunkCommand } from './review/revert-hunk.js';
import { submitCommand } from './review/submit.js';
import { testEfficacyCommand } from './review/test-efficacy.js';
import { testPlanCommand } from './review/test-plan.js';
import { cleanupCommand } from './review/cleanup.js';
import { costLedgerCommand } from './review/cost-ledger.js';
import { runCommand } from './review/run.js';
import { saveArtifactCommand } from './review/save-artifact.js';
import { metaCommand } from './review/meta.js';
import { issueContextCommand } from './review/issue-context.js';
import { fetchDiffCommand } from './review/fetch-diff.js';
import { commentBodyCommand } from './review/comment-body.js';
import { watchRepoCommand } from './review/watch-repo.js';

// 【補足】yargs の CommandModule。builder で各サブコマンドを .command() でぶら下げ、
// demandCommand(1, ...) でサブコマンドの指定を必須にする（無ければメッセージ付きで失敗）。
// .version(false) は親パーサーから継承される --version をこのコマンドでは無効にする。
// 親コマンド自身の handler は実質的に呼ばれない（下のコメント参照）。
export const reviewCommand: CommandModule = {
  command: 'review',
  describe:
    'Run a review non-interactively (`run`), plus the internal helpers used by the /review skill (PR worktree setup, context fetch, rules loading, presubmit checks, cleanup)',
  builder: (yargs: Argv) =>
    yargs
      .command(runCommand)
      .command(parseArgsCommand)
      .command(matchRemoteCommand)
      .command(metaCommand)
      .command(issueContextCommand)
      .command(fetchDiffCommand)
      .command(commentBodyCommand)
      .command(fetchPrCommand)
      .command(captureLocalCommand)
      .command(captureTuiCommand)
      .command(planDiffCommand)
      .command(cacheCommitCommand)
      .command(repoContextCommand)
      .command(prContextCommand)
      .command(commentStatusCommand)
      .command(loadRulesCommand)
      .command(agentPromptCommand)
      .command(emitWorkflowCommand)
      .command(buildTestCommand)
      .command(baseTreeCommand)
      .command(scratchTreeCommand)
      .command(testDeltaCommand)
      .command(fixDeltaCommand)
      .command(driveCommand)
      .command(abDriveCommand)
      .command(mockProviderCommand)
      .command(extractStepCommand)
      .command(scriptLintCommand)
      .command(dedupCandidatesCommand)
      .command(revertHunkCommand)
      .command(resolveAnchorsCommand)
      .command(checkCoverageCommand)
      .command(costLedgerCommand)
      .command(presubmitCommand)
      .command(testEfficacyCommand)
      .command(testPlanCommand)
      .command(findingsCommand)
      .command(recoverFindingsCommand)
      .command(publishAssetsCommand)
      .command(composeReviewCommand)
      .command(saveArtifactCommand)
      .command(submitCommand)
      .command(cleanupCommand)
      .command(watchRepoCommand)
      .demandCommand(
        1,
        'Specify a subcommand: run, parse-args, match-remote, meta, issue-context, fetch-diff, comment-body, fetch-pr, capture-local, capture-tui, plan-diff, cache-commit, repo-context, pr-context, comment-status, load-rules, agent-prompt, emit-workflow, build-test, base-tree, scratch-tree, test-delta, fix-delta, drive, ab-drive, mock-provider, extract-step, script-lint, dedup-candidates, revert-hunk, resolve-anchors, check-coverage, cost-ledger, presubmit, test-efficacy, test-plan, findings, recover-findings, publish-assets, compose-review, save-artifact, submit, cleanup, or watch-repo.',
      )
      .version(false),
  handler: () => {
    // yargs handles this via demandCommand(1) above.
    // 上の demandCommand(1) によって yargs が処理する。
  },
};
