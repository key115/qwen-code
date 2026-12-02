/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { parsePositiveIntegerEnv } from '../../utils/env.js';
import {
  resolveConcurrencyLimit,
  resolveSubagentMaxTimeMinutes,
  resolveSubagentMaxTurns,
  MAX_WORKFLOW_CONCURRENCY_ENV,
  type WorkflowSubagentBounds,
} from './workflow-orchestrator.js';

// 【補足】このファイルの役割: `/review` コマンドが生成する「レビュー用ファンアウト（fan-out）ワークフロー
// スクリプト」だけに、通常のワークフローより緩い実行上限（同時実行数・サブエージェントの
// ターン数/時間・全体の経過時間）を適用するための判定と値の算出を行う。
// 主な呼び出し元:
// - packages/core/src/agents/runtime/workflow-runner.ts（スクリプト読み込み後に resolveReviewWorkflowLimits() を呼び、
//   undefined なら通常の上限を使う）
// - packages/cli/src/commands/review/lib/deadline.ts（resolveReviewWorkflowConcurrency() で並列プールの大きさを見積もる）
// レビュー用スクリプトは packages/cli/src/commands/review/lib/paths.ts の規約で
// `<generated>/review/<セッション>/qwen-review-<10桁hex>-<SHA-256>.js` に書き出される。
const debugLogger = createDebugLogger('REVIEW_WORKFLOW');

// 【補足】レビュー用ワークフローの同時実行数を決める。優先順:
// 1. QWEN_CODE_MAX_WORKFLOW_CONCURRENCY（正の整数なら）
// 2. QWEN_CODE_MAX_TOOL_CONCURRENCY（未設定・不正なら既定 10）
// 決めた値を resolveConcurrencyLimit()（workflow-orchestrator.ts）に通し、上限クランプ等の共通処理を適用する。
// `||` は左辺が 0（= 未設定扱い）のとき右辺へフォールバックするために使っている。
export function resolveReviewWorkflowConcurrency(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const configured =
    parsePositiveIntegerEnv(env[MAX_WORKFLOW_CONCURRENCY_ENV], 0) ||
    parsePositiveIntegerEnv(env['QWEN_CODE_MAX_TOOL_CONCURRENCY'], 10);
  return resolveConcurrencyLimit({
    [MAX_WORKFLOW_CONCURRENCY_ENV]: String(configured),
  });
}

// 【補足】レビュー用ワークフローに適用する上限一式。subagent = サブエージェント 1 体あたりの
// 最大ターン数・最大分数、concurrency = 同時実行数、maxWallClockMs = ワークフロー全体の経過時間上限（ミリ秒）。
export interface ReviewWorkflowLimits {
  subagent: WorkflowSubagentBounds;
  concurrency: number;
  maxWallClockMs: number;
}

export async function resolveReviewWorkflowLimits(
  scriptPath: string,
  generatedDir: string,
  scriptContent: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): Promise<ReviewWorkflowLimits | undefined> {
  // 【補足】スクリプトが「本物のレビュー生成スクリプト」かを厳しく確認し、該当しなければ undefined
  // （＝通常の上限を使う）を返す。緩い上限を任意スクリプトに悪用させないためのセキュリティ上の判定。手順:
  // 1. generatedDir 自体がシンボリックリンクなら拒否（リンクで別の場所を指させる攻撃を防ぐ）。
  // 2. realpath（リンク解決後の実パス）で、スクリプトが `<generated>/review/` 配下にあるか確認。
  // 3. ファイル名 `qwen-review-<10hex>-<64hex>.js` の 64 桁部分が、実際に実行するソースの SHA-256 と一致するか確認
  //    （内容が書き換えられていれば一致しない）。
  // 4. 上限値を算出: 経過時間は QWEN_CODE_MAX_WORKFLOW_SECONDS（既定 6 時間）。さらに
  //    QWEN_REVIEW_DEADLINE_EPOCH（レビュー全体の締め切り、UNIX 秒）があれば、結果のまとめ（compose）用に
  //    QWEN_REVIEW_DEADLINE_COMPOSE_FLOOR_SECONDS（既定 1200 秒）を残した残り時間で上限を短縮する。
  //    残りが無ければ起動自体をエラーにする。
  // 5. サブエージェントは最大 500 ターン・100 分を既定値とする（環境変数で上書き可能）。
  let canonicalScript: string;
  try {
    if ((await fs.lstat(generatedDir)).isSymbolicLink()) return undefined;
    const generatedRoot = await fs.realpath(generatedDir);
    canonicalScript = await fs.realpath(scriptPath);
    if (
      !canonicalScript.startsWith(path.join(generatedRoot, 'review') + path.sep)
    ) {
      return undefined;
    }
  } catch (error) {
    // 【補足】ディレクトリが無い（ENOENT）のは通常ケースなので黙って通常上限へ。それ以外の I/O エラーは警告ログだけ出す。
    // `error as NodeJS.ErrnoException` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(
        'Cannot classify review workflow; using generic limits:',
        error,
      );
    }
    return undefined;
  }
  const digest = /^qwen-review-[a-f0-9]{10}-([a-f0-9]{64})\.js$/.exec(
    path.basename(canonicalScript),
  )?.[1];
  // Hash the source already loaded for execution, not a second filesystem read.
  //
  // 日本語
  // 実行用に読み込んだソースをそのままハッシュ化します。ファイルを読み直す必要はありません。
  if (
    !digest ||
    createHash('sha256').update(scriptContent).digest('hex') !== digest
  ) {
    return undefined;
  }

  const seconds = Number(env['QWEN_CODE_MAX_WORKFLOW_SECONDS']);
  let maxWallClockMs =
    (Number.isFinite(seconds) && seconds > 0 ? seconds : 6 * 60 * 60) * 1000;
  const deadline = Number(env['QWEN_REVIEW_DEADLINE_EPOCH']);
  if (Number.isFinite(deadline) && deadline > 0) {
    const rawFloor = env['QWEN_REVIEW_DEADLINE_COMPOSE_FLOOR_SECONDS'];
    const floor = Number(rawFloor);
    const floorSeconds =
      rawFloor?.trim() && Number.isFinite(floor) && floor >= 0 ? floor : 1200;
    const remainingMs = deadline * 1000 - nowMs - floorSeconds * 1000;
    if (remainingMs <= 0) {
      throw new Error(
        'Review workflow was not launched: the review deadline has reached ' +
          'the compose reserve floor. Recover completed findings and compose now.',
      );
    }
    maxWallClockMs = Math.min(maxWallClockMs, remainingMs);
  }
  return {
    subagent: {
      max_turns: resolveSubagentMaxTurns(env, 500),
      max_time_minutes: resolveSubagentMaxTimeMinutes(env, 100),
    },
    concurrency: resolveReviewWorkflowConcurrency(env),
    maxWallClockMs,
  };
}
