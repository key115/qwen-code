/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションの公開プランモード（plan mode）を実装する。
// プランモードではエージェントは読み取り系ツールしか使えず、exit_plan_mode ツールで Markdown のプランを提出し、
// ユーザーが承認すると同じターンが選択された実行権限で続行される。
// - HOSTED_PUBLIC_PLAN_TOOL: LLM に提示する exit_plan_mode のツール宣言
// - HOSTED_PUBLIC_PLAN_READS / HOSTED_PUBLIC_PLAN_REFUSAL: プランモード中に許可するツールと、拒否時に LLM へ返す文
// - hostedPublicPlanActive(): あるターンが現在プランモード中かどうかを判定する
// 主な呼び出し元: hosted-workspace-tool-turn.ts（ツール宣言の切り替えと、ツール呼び出しの許否判定）。
import type { FunctionDeclaration } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { readHostedTurnApprovalSelection } from './hosted-approval-selection.js';
import {
  readHostedActionOptions,
  hostedActionAllowed,
} from './hosted-tool-approval.js';
import { readHostedApprovalContinuation } from './hosted-approval-continuation.js';

// 【補足】exit_plan_mode のツール宣言。説明文は LLM にそのまま渡る（要旨: 完全な Markdown のプランを、
// バッチ内の唯一の呼び出しとしてユーザー承認に提出する。承認まで読み取り専用のまま。承認後は選択された実行権限でターンを続ける）。
export const HOSTED_PUBLIC_PLAN_TOOL: FunctionDeclaration = {
  name: 'exit_plan_mode',
  description:
    'Submit your complete Markdown plan for user approval, as the only call in a batch. Remain read-only until approval. Approval continues this Turn under its selected execution permission.',
  parametersJsonSchema: {
    type: 'object',
    properties: { plan: { type: 'string', minLength: 1, maxLength: 24000 } },
    required: ['plan'],
    additionalProperties: false,
  },
};

// 【補足】プランモード中でも許可される読み取り系ツールの名前。
export const HOSTED_PUBLIC_PLAN_READS = new Set([
  'read_file',
  'glob',
  'skill',
  'ask_user_question',
]);
// 【補足】プランモード中に許可されないツールが呼ばれたときに LLM へ返す拒否メッセージ（英語のまま LLM に渡る）。
export const HOSTED_PUBLIC_PLAN_REFUSAL =
  'Plan mode is read-only: only read_file, glob, static skill loading, a single ask_user_question call and a single exit_plan_mode call are allowed. Submit a plan with exit_plan_mode and wait for the user to approve it before making changes or running Shell commands.';

// 【補足】ターン（promptId）がまだプランモード中かを判定する。
// 1. ターンの承認選択（入力時に記録）で planMode が指定されていなければ false
// 2. ジャーナルの 'action.changed'（state: decided）を順に見て、このターンの exit_plan_mode に対する
//    承認アクションが許可（allowed）されたものを探す
// 3. 見つかれば保存済みの承認継続（continuation）を読み、それが元の exit_plan_mode 呼び出し 1 件だけで
//    ID も一致することを検証したうえで false（プランモード終了）を返す。食い違えば改ざん・不整合として例外
// 4. 見つからなければ true（まだプランモード中）
export async function hostedPublicPlanActive(
  session: ManagedSession,
  promptId: string,
): Promise<boolean> {
  if (!(await readHostedTurnApprovalSelection(session, promptId))?.planMode)
    return false;
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  for (const event of events) {
    if (event.kind !== 'action.changed' || event.payload['state'] !== 'decided')
      continue;
    const action = session.authority.action(String(event.payload['requestId']));
    if (!action) continue;
    const options = await readHostedActionOptions(session, action);
    if (
      options.turnId !== promptId ||
      options.toolName !== 'exit_plan_mode' ||
      !options.continuationRef ||
      !hostedActionAllowed(action, options.policyRevision)
    )
      continue;
    const saved = await readHostedApprovalContinuation(
      session,
      options.continuationRef,
      promptId,
    );
    if (
      saved.plan.calls.length !== 1 ||
      saved.plan.calls[0].call.name !== 'exit_plan_mode' ||
      saved.plan.calls[0].call.callId !== options.functionCallId ||
      saved.plan.calls[0].actionId !== action.requestId
    )
      throw new Error('Plan approval does not match its original call.');
    return false;
  }
  return true;
}
