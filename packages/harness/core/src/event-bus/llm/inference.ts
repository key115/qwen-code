/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelRequestOutcome,
  ModelRequestRunnerEvent,
} from '../../model-request/types.js';
import {
  annotateContextUsageRatio,
  attachThinkingTokenCount,
  getThinkingTokenCount,
} from '../../protocol/provider/usage-converter.js';
import type { ModelStreamRequest } from '../../provider/modelStreamRequest.js';
import type { ModelSelection } from '../../provider/model/modelSelection.js';
import type { ModelPolicyLabels } from '../../core/model-policy.js';
import type { streamProviderRequest } from '../../core/model-request-execution.js';
import {
  getDeliveredModelMessage,
  projectModelUsage,
} from '../../core/model-response-to-query-event.js';
import type { QueryTurn } from '../../core/query-turn.js';
import type { TurnStepInput, TurnStepResult } from '../../core/turn-hooks.js';
import { extractToolUseBlocks } from './result-assembly.js';

// 【補足】このファイルの役割:
// モデル呼び出し（ストリーミング）と「ターンフック（turn hooks）」の橋渡しをする補助関数群。
// ターンフックは SDK ホスト（利用側アプリ）がモデル呼び出しの前後に処理を差し込める仕組みで、
// core/query-turn.ts の step() / stepResult()、core/turn-hooks.ts に実装がある。
// 主な呼び出し元は llm/inference-round.ts の runInference()。
// - withSubagentBusinessSubTask(): サブエージェントのリクエストラベル（課金・分析用）を補う
// - runModelWithTurnHooks(): モデルのストリームをフック経由で流し、フックが契約を守っているか検査する
// - toTurnStepResult(): モデル応答をフックに渡す結果（回答テキスト・ツール呼び出し・使用量）に変換する

/** SDK 宿主显式指定的请求标签优先；其余子 Agent 必须使用稳定类型标签。 （SDK ホストが明示的に指定したリクエストラベルを優先する。それ以外のサブエージェントは安定した種別ラベルを必ず使う） */
// 【補足】policyLabels.subTask が既に（空白以外で）設定されていればそのまま返し、
// 未設定ならサブエージェントの種別ラベルを subTask として補う。元オブジェクトは変更せずコピーを返す。
export function withSubagentBusinessSubTask(
  policyLabels: ModelPolicyLabels | undefined,
  subagentBusinessSubTask: string | undefined,
): ModelPolicyLabels | undefined {
  if (!subagentBusinessSubTask || policyLabels?.subTask?.trim()) {
    return policyLabels;
  }
  return { ...policyLabels, subTask: subagentBusinessSubTask };
}

/**
 * Adapt a native model execution to the turn contract at the host boundary.
 *
 * 日本語
 * ネイティブのモデル実行を、ホスト境界でのターン契約（turn contract）に適合させる。
 *
 * 【補足】AsyncGenerator（async function*）は Java にない構文で、「await しながら値を順に yield する
 * イテレーター」。ここでは 2 重のジェネレーターになっている:
 * 1. 内側: turn.step() に渡す関数。executeModel() で実モデルのストリームを開始し、
 *    各イベントを nativeEvents に記録しつつ yield、終了時の結果を outcome に保存する。
 * 2. 外側: turn.step() が返すストリーム（フックを通過した後のイベント）を読み、
 *    呼び出し元へ yield する。その際、フックが契約を守っているかを検査する:
 *    - 実モデルを必ず呼んだか（outcome があるか）
 *    - 実モデルのイベントを 1 回ずつ、差し替えずに全部転送したか（nativeEvents の Set で照合）
 *    違反なら例外を投げる。最後に turn.stepResult() でフックに結果を通知する。
 * finally の `return()` は、途中で読むのをやめた場合に下流のストリームも確実に閉じるため
 * （Java の try-with-resources のクローズに相当）。
 */
export async function* runModelWithTurnHooks(
  turn: QueryTurn,
  request: ModelStreamRequest,
  messageCount: number,
  executeModel: () => ReturnType<typeof streamProviderRequest>,
): AsyncGenerator<ModelRequestRunnerEvent, ModelRequestOutcome> {
  let outcome: ModelRequestOutcome | undefined;
  const nativeEvents = new Set<ModelRequestRunnerEvent>();
  const stream = turn.step(
    {
      model: request.resolution.model.key,
      effort: request.resolution.config.reasoning?.effort,
      // 保持对话消息的统计口径，不计 system 或工具结果拆分后的消息。
      // （訳）会話メッセージの数え方を維持する。system や、ツール結果の分割で増えたメッセージは数えない。
      messageCount,
    },
    async function* (input) {
      const modelStream = executeModel();
      let done = false;
      try {
        for (;;) {
          const item = await modelStream.next();
          if (item.done) {
            done = true;
            outcome = item.value;
            return toTurnStepResult(input, outcome, request.resolution);
          }
          nativeEvents.add(item.value);
          yield item.value;
        }
      } finally {
        if (!done) await modelStream.return(undefined as never);
      }
    },
  );
  let done = false;
  try {
    for (;;) {
      const item = await stream.next();
      if (item.done) {
        done = true;
        if (!outcome)
          throw new Error('turn.step must delegate to the native model step');
        if (nativeEvents.size > 0)
          throw new Error('turn.step must forward every native event');
        turn.stepResult({
          index: item.value.index,
          model: request.resolution.model.key,
          outcome: outcome.kind,
        });
        return outcome;
      }
      if (!nativeEvents.delete(item.value)) {
        throw new Error(
          'turn.step must forward native events once without replacing them',
        );
      }
      yield item.value;
    }
  } finally {
    if (!done) await stream.return(undefined as never);
  }
}

// 【補足】モデル応答（完了または中断時の受信済み部分）を、フックに渡す TurnStepResult に変換する。
// answer はテキストブロックを改行で連結したもの、toolUses はツール名と入力のコピー。
// structuredClone で深いコピーにするのは、フック側が値を書き換えても本体の状態に影響させないため。
export function toTurnStepResult(
  input: TurnStepInput,
  outcome: ModelRequestOutcome,
  resolution: ModelSelection,
): TurnStepResult {
  const message =
    outcome.kind === 'complete'
      ? outcome.message
      : getDeliveredModelMessage(outcome.message, outcome.delivery);
  const usage = projectModelUsage(message.usage, outcome.requestId);
  if (outcome.kind === 'complete') {
    annotateContextUsageRatio(
      usage,
      resolution.config.context?.contextWindow ??
        resolution.model.limits.maxContextTokens,
    );
  }
  return {
    turnId: input.turnId,
    index: input.index,
    answer: message.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
      .trim(),
    toolUses: extractToolUseBlocks(message).map(({ name, input }) => ({
      name,
      input: structuredClone(input),
    })),
    stopReason: message.stopReason ?? null,
    // Thinking usage is non-enumerable and must survive the detached copy.
    // 思考（thinking）トークン数は列挙不可（non-enumerable）なプロパティなので、切り離したコピーにも引き継ぐ必要がある。
    // 【補足】列挙不可プロパティはスプレッド構文や structuredClone でコピーされないため、明示的に付け直している。
    usage: attachThinkingTokenCount(
      {
        ...structuredClone(usage),
        model: message.model || input.model,
      },
      getThinkingTokenCount(usage),
    ),
  };
}
