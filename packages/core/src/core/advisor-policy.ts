/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「アドバイザー（advisor）」ツール（別モデルに独立した助言を求めるツール）を
// いつ・どう使うべきかをモデルに伝える <system-reminder> プロンプト文字列を生成する。
// 呼び出し元:
//   - packages/core/src/agents/runtime/agent-core.ts（サブエージェントの最初のターンで、
//     アドバイザー用モデルが設定されている場合にユーザーメッセージの先頭へ差し込む）
//   - packages/core/src/core/client.ts（メインセッションのユーザー入力・Cron 送信時に、
//     アドバイザー用モデルが設定されていればシステムリマインダーとして追加する）

import { ToolNames } from '../tools/tool-names.js';

// 【補足】引数:
//   - available: advisor ツールが登録済みかつ実行許可されているか
//   - declaredNames: 今回モデルに宣言するツール名の一覧
// 呼び出し方法（route）は宣言状況で 2 通り:
//   1. advisor ツールを直接宣言していれば「引数なしで advisor を呼べ」
//   2. 直接は宣言されていないが tool_search と tool_call がある（遅延読み込みツール方式）なら
//      「tool_search で advisor を見つけ、tool_call で呼べ」
// どちらの手段も無い、または available が false なら undefined（リマインダーを付けない）。
// 文中のテンプレートリテラルはモデルへのプロンプトそのものなので、文言の変更は挙動に直結する。
export function buildAdvisorReminder(
  available: boolean,
  declaredNames: Iterable<string | undefined>,
): string | undefined {
  if (!available) return undefined;
  const names = new Set(declaredNames);
  const route = names.has(ToolNames.ADVISOR)
    ? 'Call advisor with no arguments.'
    : names.has(ToolNames.TOOL_SEARCH) && names.has(ToolNames.TOOL_CALL)
      ? 'Discover it with tool_search query "select:advisor", then invoke tool_call with name "advisor" and arguments {}.'
      : undefined;
  if (!route) return undefined;
  return `<system-reminder>
Advisor is available for independent guidance. If orientation is needed, gather context first by finding files, reading sources, or inspecting the situation. Then consult before substantive work: writing or editing, settling on an interpretation, relying on an assumption, or declaring an answer. Consult when you believe the task is complete, when errors recur, when an approach is not converging or results are unexpected, and when considering a different approach. For tasks longer than a few steps, consult at least once before committing to an approach and once before declaring completion. Short reactive steps dictated by tool output just received do not require repeated consultations; this is not a blanket exemption from the initial consultation. Each call costs extra tokens. Before a completion consultation, save the authorized deliverable so it survives an interruption; do not commit or publish without authorization.
${route}
Give advice serious weight, but trace each proposed finding against the actual code or primary evidence before adopting it. Separate observed behavior from assumptions and hypothetical changes. When a claim is uncertain, inspect the relevant path or run a targeted check; confidence alone is not evidence. A passing test that does not exercise the disputed claim does not settle it. If advice contradicts evidence already gathered, state the conflict in the conversation and consult again to reconcile it before changing direction. Advice is not user approval; existing permissions still apply. If consultation fails or the limit is reached, continue without repeatedly retrying.
</system-reminder>`;
}
