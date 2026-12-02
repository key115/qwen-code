/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import type { WorkflowAgentSpec } from '../workflow-script.js';
import { readRecordedPrompts } from './prompt-record.js';

// 【補足】このファイルの役割: レビューのワークフロー（workflow）で起動するエージェントの「バッチ・マニフェスト」を
// 作成・検証する。
//   - createWorkflowBatch(): `qwen review agent-prompt` 系（packages/cli/src/commands/review/agent-prompt.ts）の
//     バッチモードから呼ばれ、選んだエージェントのキーと起動プロンプトの SHA-256 ダイジェストを JSON で出力する。
//   - readWorkflowBatches(): packages/cli/src/commands/review/emit-workflow.ts から呼ばれ、マニフェストを読み戻して
//     記録済みプロンプト（prompt-record.ts の readRecordedPrompts()）と突き合わせ、ワークフロー用のエージェント一覧を返す。
// 目的は「明示的に選ばれたキーだけを、記録時と一字一句同じプロンプトで」起動させること。別の計画や再取得された実行、
// 書き換えられたプロンプトが混ざると例外で拒否する。

// 【補足】マニフェスト 1 ファイル分の JSON 形状。plan は計画ファイルの実パス、epoch は計画ファイルの更新時刻（mtimeMs）で、
// 「どの実行（run）のマニフェストか」を識別するための値。agents は選んだキーとプロンプトのダイジェストの組。
interface WorkflowBatch {
  plan: string;
  epoch: number;
  agents: Array<{ key: string; digest: string }>;
}

// 【補足】プロンプト本文を SHA-256 の 16 進文字列にする。マニフェストには本文ではなくダイジェストだけを残し、
// 読み戻し時に記録済みプロンプトが変わっていないかを照合するのに使う。
const digest = (prompt: string): string =>
  createHash('sha256').update(prompt).digest('hex');

// 【補足】計画ファイル planPath の現在の epoch で記録済みプロンプトを読み、keys の各キーについてダイジェストを作る。
// keys が空・重複あり、またはプロンプトが未記録/空（epoch より古い記録は readRecordedPrompts が除外するので「古い」も含む）
// なら例外を投げる。
export function createWorkflowBatch(
  planPath: string,
  keys: string[],
): WorkflowBatch {
  const epoch = statSync(planPath).mtimeMs;
  const records = readRecordedPrompts(planPath, epoch);
  if (keys.length === 0 || new Set(keys).size !== keys.length) {
    throw new Error(
      'review batch: expected a nonempty set of unique agent keys',
    );
  }
  return {
    plan: realpathSync(planPath),
    epoch,
    agents: keys.map((key) => {
      const prompt = records.get(key);
      if (!prompt?.trim()) {
        throw new Error(`review batch: missing or stale prompt for ${key}`);
      }
      return { key, digest: digest(prompt) };
    }),
  };
}

// 【補足】マニフェスト群を読み、エージェント仕様（キーと起動プロンプト）の配列を返す。検証内容:
//   1. マニフェストが 1 つ以上指定されていること。
//   2. 各マニフェストの plan/epoch が現在の計画ファイルと一致すること（別の計画や、同じパスで再取得された実行を拒否）。
//   3. キーが文字列で、マニフェストをまたいで重複しないこと。
//   4. 記録済みプロンプトが存在し、そのダイジェストがマニフェスト作成時と同じであること（改ざん・差し替えの検出）。
// `batch?.plan` はオプショナルチェーン（optional chaining）で、JSON が null でも例外にせず undefined として比較する。
export function readWorkflowBatches(
  planPath: string,
  manifestPaths: string[],
): WorkflowAgentSpec[] {
  const plan = realpathSync(planPath);
  const epoch = statSync(planPath).mtimeMs;
  const records = readRecordedPrompts(planPath, epoch);
  const seen = new Set<string>();
  const agents: WorkflowAgentSpec[] = [];
  if (manifestPaths.length === 0) {
    throw new Error('review batch: no manifests selected');
  }
  for (const file of manifestPaths) {
    const batch = JSON.parse(
      readFileSync(file, 'utf8'),
    ) as WorkflowBatch | null;
    if (
      batch?.plan !== plan ||
      batch.epoch !== epoch ||
      !Array.isArray(batch.agents) ||
      batch.agents.length === 0
    ) {
      throw new Error(
        `review batch: ${file} is empty or belongs to another plan/run`,
      );
    }
    for (const entry of batch.agents) {
      if (typeof entry?.key !== 'string' || seen.has(entry.key)) {
        throw new Error(
          `review batch: invalid or duplicate agent key in ${file}`,
        );
      }
      const prompt = records.get(entry.key);
      if (!prompt?.trim() || digest(prompt) !== entry.digest) {
        throw new Error(
          `review batch: missing, stale or changed prompt for ${entry.key}`,
        );
      }
      seen.add(entry.key);
      agents.push({ key: entry.key, prompt });
    }
  }
  return agents;
}
