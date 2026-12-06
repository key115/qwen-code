/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】このファイルの役割: 「今どのエージェント（メイン/サブエージェント）として実行中か」を、
// 引数で引き回さずに非同期処理全体へ伝搬させる。Node.js の AsyncLocalStorage を使っており、
// Java の ThreadLocal に近いが、スレッドではなく async/await・Promise の呼び出しチェーン単位で値が引き継がれる。
// 設定側: agents/run-agent.ts、services/autoDream/autoDreamService.ts など（runWithAgentContext）。
// 参照側: hooks/hookEventHandler.ts（フック入力にエージェント ID を載せる）、agents/local-agent-runner.ts、
// attachments/get-attachments.ts、cli/src/headless/controlStream.ts など（getAgentContext）。

/**
 * Contextual information for the currently executing agent.
 * Used to propagate agent identity into hook inputs.
 *
 * 日本語
 * 現在実行中のエージェントに関する文脈情報。
 * エージェントの識別情報をフック（hook）の入力へ伝搬するために使う。
 */
export interface AgentContext {
  /** The unique ID of the agent. （エージェントの一意な ID） */
  agentId: string;
  /** The type/name of the agent (e.g., agent definition name). （エージェントの種別/名前。例: エージェント定義名） */
  agentType: string;
  /** Human-readable owner name used by shared task lists. （共有タスクリストで担当者として表示する、人が読める名前） */
  agentName?: string;
  /** Team identifier shared by cooperating agents. （協調動作するエージェント同士で共有するチーム識別子） */
  teamName?: string;
}

/**
 * AsyncLocalStorage instance for agent context.
 *
 * 日本語
 * エージェント文脈を保持する AsyncLocalStorage のインスタンス。
 * 【補足】モジュール内に閉じた（export しない）シングルトン。外部からは下の関数経由でのみ読み書きする。
 */
const agentContext = new AsyncLocalStorage<AgentContext>();

/**
 * Runs a function within an agent context.
 *
 * 日本語
 * 指定したエージェント文脈の中で関数を実行する。
 * 【補足】fn の中から（await を挟んだ後も含めて）呼ばれる getAgentContext() は context を返す。
 * fn の実行が終われば文脈は自動的に元に戻る。
 *
 * @param context The agent context to set. （設定するエージェント文脈）
 * @param fn The function to run. （実行する関数）
 * @returns The result of the function. （関数の戻り値をそのまま返す）
 */
export function runWithAgentContext<T>(context: AgentContext, fn: () => T): T {
  return agentContext.run(context, fn);
}

/**
 * Runs a function detached from any inherited agent context.
 *
 * 日本語
 * 継承されたエージェント文脈から切り離して関数を実行する。
 * 【補足】サブエージェントの中から起動されたが、メインセッション側の処理として扱いたい
 * 処理（例: services/queueProcessor.ts のキュー処理）で、文脈を誤って引き継がないために使う。
 *
 * @param fn The function to run without agent context. （エージェント文脈なしで実行する関数）
 * @returns The result of the function. （関数の戻り値）
 */
export function runWithoutAgentContext<T>(fn: () => T): T {
  return agentContext.exit(fn);
}

/**
 * Retrieves the current agent context.
 *
 * 日本語
 * 現在のエージェント文脈を取得する。
 *
 * @returns The current AgentContext, or undefined if not in a subagent context. （現在の AgentContext。サブエージェント文脈の外なら undefined）
 */
export function getAgentContext(): AgentContext | undefined {
  return agentContext.getStore();
}
