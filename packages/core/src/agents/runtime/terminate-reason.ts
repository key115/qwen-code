/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AgentTerminateMode } from './agent-types.js';
import type { LoopType } from '../../telemetry/types.js';

const LOOP_DETECTED_WORDING = 'Agent stopped: loop detected';

// Total on purpose, like the severity table in agent-interactive.ts: a new
// AgentTerminateMode has to choose its wording here or `tsc` fails. `null`
// means "no wording", which suppresses the UI message and leaves each
// throwing caller its own text.
//
// 日本語
// agent-interactive.ts の重大度の表と同じく、全モードを対象とします。
// 新しい AgentTerminateMode の文言をここで決めなければ tsc が失敗します。
// null は文言がないことを示します。UI ではメッセージを表示せず、
// 例外を投げる各呼び出し側が独自の文言を使います。
const TERMINATE_MODE_WORDING: Record<AgentTerminateMode, string | null> = {
  [AgentTerminateMode.MAX_TURNS]: 'Agent stopped: maximum turns reached.',
  [AgentTerminateMode.TIMEOUT]: 'Agent stopped: time limit reached.',
  [AgentTerminateMode.ERROR]: 'Agent stopped due to an error.',
  [AgentTerminateMode.LOOP_DETECTED]: `${LOOP_DETECTED_WORDING}.`,
  [AgentTerminateMode.GOAL]: null,
  [AgentTerminateMode.CANCELLED]: null,
  [AgentTerminateMode.SHUTDOWN]: null,
  [AgentTerminateMode.HOOK_STOPPED]: 'Agent stopped by a hook.',
};

/**
 * Human-readable wording for a terminate mode. CANCELLED and SHUTDOWN have
 * no wording of their own: the UI suppresses them, and a caller that throws
 * on them is expected to supply its own text. Undefined for anything else,
 * so callers keep whatever text they were given.
 *
 * 日本語
 * 終了モードを人が読める文言に変換します。
 * CANCELLED と SHUTDOWN 自体には文言がありません。UI は表示を省き、例外を投げる呼び出し側は独自の文言を指定します。
 * 定義にない値では undefined を返し、呼び出し側は受け取った文言を維持します。
 */
export function describeAgentTerminateReason(
  reason: string | undefined,
  loopType?: LoopType | null,
): string | undefined {
  if (!reason || !Object.hasOwn(TERMINATE_MODE_WORDING, reason)) {
    return undefined;
  }
  if (reason === AgentTerminateMode.LOOP_DETECTED && loopType) {
    // Name the stop so it is attributable (issue #9450).
    //
    // 日本語
    // どの停止条件に該当したか識別できるよう、その名前を付けます（issue #9450）。
    return `${LOOP_DETECTED_WORDING} (${loopType}).`;
  }
  return TERMINATE_MODE_WORDING[reason as AgentTerminateMode] ?? undefined;
}

/**
 * Error text for a forked agent that did not reach its goal. A terminate
 * mode never reaches the user as its raw token: it becomes its wording, or
 * the caller's own text for the modes that have none. Anything else is a
 * message the agent itself produced and is passed through unchanged.
 *
 * 日本語
 * ゴールに到達しなかった分岐エージェントのエラーテキストです。
 * 終了モードは読みやすい文言に変換し、文言がなければ呼び出し側のテキストを使います。
 * それ以外はエージェント自身が生成したメッセージなので、そのまま返します。
 */
export function terminateReasonMessage(
  reason: string | undefined,
  fallback: string,
): string {
  const described = describeAgentTerminateReason(reason);
  if (described) return described;
  // Every AgentTerminateMode member is keyed by its own value, so the enum
  // object doubles as the lookup for "is this an internal token". `hasOwn`
  // rather than `in`, which would also match `toString` and friends.
  //
  // 日本語
  // AgentTerminateMode の各項目は値と同じキーで定義されています。
  // そのため列挙型のオブジェクトで、内部のトークンかどうかも調べられます。
  // in では toString など継承したキーまで一致するため、hasOwn を使います。
  if (!reason || Object.hasOwn(AgentTerminateMode, reason)) return fallback;
  return reason;
}
