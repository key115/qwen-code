/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemPrompt } from '../prompts/types.js';
import type { Message, UserMessage } from '../protocol/transcript/message.js';
import type { TaskTrigger } from '../core/task-trigger.js';
import type { QueryState } from './state.js';

// 【補足】このファイルの役割:
// 「タスクが開始された」ことを示す業務上の事実（TaskStartedFacts）を、最初のモデル要求の時点で
// 1 回だけ取り出す。conversation/conversation-handler.ts の captureTaskStarted() から呼ばれ、
// 結果は handle() の戻り値（results.ts の ConversationResult）として上位へ渡される
// （【推測】テレメトリやタスク履歴の記録に使われる）。
// 値は深いコピー + 再帰的 freeze した不変スナップショットにするので、後で会話状態が変わっても影響を受けない。

/**
 * Business facts at the first selected model, before result handling.
 *
 * 日本語
 * 最初にモデルが選択された時点（結果処理より前）の業務上の事実。
 *
 * 【補足】taskId は lifecycle.requestSetId、priorHistory は今回の入力より前の履歴、
 * initialMessages は今回送る最初のメッセージ列（conversation/submit.ts で作成）。
 * readonly はコンパイル時だけの制約なので、実行時にも書き換えを防ぐため Object.freeze を併用している。
 */
export interface TaskStartedFacts {
  readonly occurredAt: number;
  readonly taskId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly commandInvocationId?: string;
  readonly trigger: TaskTrigger;
  readonly promptText: string;
  readonly priorHistory: readonly Message[];
  readonly initialMessages: readonly Message[];
  readonly currentMessage?: UserMessage;
  readonly currentMessageUuid?: string;
  readonly systemPrompt?: SystemPrompt;
  readonly permissionMode?: string;
  readonly model: string;
  readonly thinkingBudget?: number;
  readonly reasoningEffort?: string;
  readonly isSubagent: boolean;
  readonly goal?: Readonly<{ id?: string; active: boolean }>;
}

/**
 * A detached, recursively frozen snapshot; transcript input is serializable.
 *
 * 日本語
 * 元のオブジェクトから切り離され、再帰的に凍結（freeze）されたスナップショットを返す。
 * トランスクリプトの入力はシリアライズ可能なので structuredClone でコピーできる。
 *
 * 【補足】手順: 1. structuredClone で深いコピー（関数等を含むと例外） 2. 子要素から順に Object.freeze。
 * 既に凍結済みのオブジェクトはスキップして無駄な再走査を避ける。
 * Object.freeze は Java の不変コレクションと違い浅い凍結なので、再帰で全階層を凍結している。
 */
export function immutableSnapshot<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}

// 【補足】タスク開始の事実を一度だけ取り出す。次のいずれかなら undefined を返す:
// - 既に取り出し済み（state.task.started）
// - ライフサイクルやモデルがまだ決まっていない
// 初回のみ started を true にして TaskStartedFacts を組み立てる。
export function captureTaskStarted(
  state: QueryState,
): TaskStartedFacts | undefined {
  const { input, lifecycle, model } = state;
  if (state.task.started || !lifecycle || !model) return undefined;
  state.task.started = true;
  const { params } = input;
  let goal: TaskStartedFacts['goal'];
  try {
    const manager =
      params.isSubagent === true ? undefined : input.config.getGoalManager();
    if (manager)
      goal = { id: manager.getGoalId(), active: manager.isGoalActive };
  } catch {
    // An unavailable optional goal manager does not prevent task startup.
    // 任意機能のゴールマネージャーが使えなくても、タスク開始は妨げない。
  }
  // 【補足】initialMessages は submit.ts で既に immutableSnapshot 済みのことが多いので、
  // 凍結済みならそのまま使い、二重コピーを避ける。
  const initialMessages = state.task.initialMessages ?? [];
  const frozenInitialMessages = Object.isFrozen(initialMessages)
    ? initialMessages
    : immutableSnapshot(initialMessages);
  return Object.freeze({
    ...immutableSnapshot({
      occurredAt: Date.now(),
      taskId: lifecycle.requestSetId,
      sessionId: input.sessionId,
      promptId: params.promptId,
      commandInvocationId: params.commandInvocationId,
      trigger: state.task.trigger!,
      promptText: input.promptText,
      priorHistory: params.messages ?? [],
      currentMessage: state.userMessage,
      currentMessageUuid: params.userMessage?.uuid,
      systemPrompt: model.systemPrompt,
      permissionMode: params.permissionMode,
      model: model.key,
      thinkingBudget: model.initialThinkingBudget,
      reasoningEffort: model.resolution.config.reasoning?.effort,
      isSubagent: params.isSubagent === true,
      goal,
    }),
    initialMessages: frozenInitialMessages,
  });
}
