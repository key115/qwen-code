/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared permission flow (L3→L4) for tool execution.
 *
 * Used by both `CoreToolScheduler` (CLI mode) and `Session` (ACP mode)
 * to ensure consistent permission evaluation.
 *
 * L3: Tool's intrinsic default permission
 * L4: PermissionManager rule override
 *
 * L5 overrides (ApprovalMode: YOLO, AUTO_EDIT, PLAN) are handled by
 * the callers because some (plan mode, AUTO_EDIT) need
 * `confirmationDetails.type` which is only available after calling
 * `invocation.getConfirmationDetails()`.
 *
 * 日本語
 * ツール実行のための共有権限フロー（L3→L4）。
 *
 * `CoreToolScheduler`（CLI モード）と `Session`（ACP モード）の両方から使われ、権限評価の一貫性を保つ。
 *
 * L3: ツール固有の既定権限
 * L4: PermissionManager のルールによる上書き
 *
 * L5 の上書き（承認モード ApprovalMode: YOLO, AUTO_EDIT, PLAN）は呼び出し側で扱う。その一部
 * （plan モード、AUTO_EDIT）は `confirmationDetails.type` を必要とし、それは
 * `invocation.getConfirmationDetails()` を呼んだ後でしか得られないため。
 * 【補足】このファイルの役割: 上記 L3→L4 の評価（evaluatePermissionFlow）と、L5 判定用の小さな
 * 述語関数（needsConfirmation / isPlanModeBlocked / isAutoEditApproved 等）を提供する。
 * 主な呼び出し元: ./coreToolScheduler.ts、packages/cli/src/acp-integration/session/Session.ts
 * （tools/web-fetch.ts・tools/exit-worktree.ts はコメントでこのフローの挙動に言及している）。
 */

import type { AnyToolInvocation } from '../tools/tools.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  buildPermissionCheckContext,
  evaluatePermissionRules,
} from './permission-helpers.js';
import { parseRule } from '../permissions/rule-parser.js';
import type { PermissionDecision } from '../permissions/types.js';
import type { ToolCallConfirmationDetails } from '../tools/tools.js';

export type PermissionFlowPermission = PermissionDecision;

// 【補足】evaluatePermissionFlow() の戻り値。`ReturnType<typeof f>` は関数 f の戻り値の型を取り出す
// ユーティリティ型（ここでは PermissionCheckContext と同じ）。
export interface PermissionFlowResult {
  /** The tool's intrinsic L3 permission before PermissionManager rules. （PermissionManager のルール適用前の、ツール固有の L3 権限） */
  defaultPermission: PermissionFlowPermission;
  /** The final permission after L3→L4 (allow | deny | ask | default) （L3→L4 適用後の最終権限（allow | deny | ask | default）） */
  finalPermission: PermissionFlowPermission;
  /** Whether PM forced 'ask' (hides "Always Allow" buttons) （PM が 'ask' を強制したか（「常に許可」ボタンを隠す）） */
  pmForcedAsk: boolean;
  /** Deny message (only set when finalPermission === 'deny') （拒否メッセージ（finalPermission === 'deny' のときだけ設定）） */
  denyMessage?: string;
  /** Permission check context (needed for injectPermissionRulesIfMissing) （権限チェック用コンテキスト（injectPermissionRulesIfMissing で必要）） */
  pmCtx: ReturnType<typeof buildPermissionCheckContext>;
  /** Whether automatic approval paths must be bypassed for this invocation. （この呼び出しで自動承認の経路を迂回し、必ずユーザーに確認すべきか） */
  requiresUserInteraction: boolean;
}

/**
 * Execute the L3→L4 permission flow.
 *
 * 日本語
 * L3→L4 の権限フローを実行する。
 * （@param config: CLI の設定 / invocation: ツール呼び出し / toolName: 呼び出すツール名 /
 *   toolParams: ツールに渡すパラメーター / signal: 中断シグナル（AbortSignal））
 * 戻り値は権限判定と関連メタデータ。`finalPermission` は 'allow'・'deny'・'ask'・'default' のいずれか。
 * 'default' は、ツールの既定権限が標準値以外を返した場合（ツールの getDefaultPermission 実装の
 * エッジケースなど）に生じる。
 * 【補足】処理手順:
 * 1. L3: invocation.getDefaultPermission() でツール固有の既定権限を得る（読み取り専用なら allow 等）
 * 2. L4: 権限チェック用コンテキストを作り、PermissionManager のルールで上書き評価
 * 3. ツールが requiresUserInteraction（例: ユーザーへの質問）なら、deny 以外を強制的に 'ask' にする
 * 4. deny の場合は、モデルに返す拒否理由メッセージを組み立てる
 *
 * @param config - The CLI config
 * @param invocation - The tool invocation
 * @param toolName - Name of the tool being called
 * @param toolParams - Parameters passed to the tool
 * @returns The permission decision and related metadata.
 *   `finalPermission` can be 'allow', 'deny', 'ask', or 'default'.
 *   The 'default' state is produced when the tool's default permission
 *   returns something other than the standard values (e.g. an edge case
 *   in the tool's getDefaultPermission implementation).
 */
export async function evaluatePermissionFlow(
  config: Config,
  invocation: AnyToolInvocation,
  toolName: string,
  toolParams: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PermissionFlowResult> {
  // ── L3: Tool's default permission ───────────────────────────────────
  // （L3: ツールの既定権限）
  const defaultPermission = await invocation.getDefaultPermission(signal);

  // ── L4: PermissionManager override ──────────────────────────────────
  // （L4: PermissionManager による上書き）
  const pm = config.getPermissionManager?.();
  const pmCtx = buildPermissionCheckContext(
    toolName,
    // Some tools scope their rules by values derived during the L3 check.
    // （一部のツールは、L3 チェック中に導出した値でルールのスコープを決める。その場合はそれを使う）
    invocation.getPermissionMatchParams?.() ?? toolParams,
    config.getTargetDir?.() ?? '',
    invocation.permissionAliases,
    invocation.mcpIdentity,
  );
  const { finalPermission, pmForcedAsk } = await evaluatePermissionRules(
    pm,
    defaultPermission,
    pmCtx,
  );
  const requiresUserInteraction =
    invocation.requiresUserInteraction?.() === true;
  const effectivePermission =
    requiresUserInteraction && finalPermission !== 'deny'
      ? 'ask'
      : finalPermission;

  // Build result
  // （結果を組み立てる）
  const result: PermissionFlowResult = {
    defaultPermission,
    finalPermission: effectivePermission as PermissionFlowPermission,
    pmForcedAsk,
    pmCtx,
    requiresUserInteraction,
  };

  // Add deny message if denied
  // （拒否された場合は拒否メッセージを付ける）
  if (finalPermission === 'deny') {
    if (defaultPermission === 'deny') {
      result.denyMessage = `Tool "${toolName}" is denied: the tool's default permission is 'deny'.`;
    } else {
      const matchingRule = pm?.findMatchingDenyRule(pmCtx);
      const ruleInfo = matchingRule
        ? ` Matching deny rule: "${matchingRule}".`
        : '';
      // A specifier-scoped deny (e.g. `Bash(npm view *)`) blocks only this
      // invocation, not the whole tool. Say so explicitly so the model does
      // not abandon the tool entirely (issue #11405). Tool-wide catch-alls
      // (`Bash(*)`, `Read(//**)`, `WebFetch(*)`) block the tool entirely and
      // must NOT get this reassurance.
      //
      // 日本語
      // specifier でスコープされた拒否（例: `Bash(npm view *)`）は、ツール全体ではなくこの呼び出しだけを
      // ブロックする。モデルがツールそのものの使用を諦めてしまわないよう、それを明示する（issue #11405）。
      // ツール全体を対象にした包括ルール（`Bash(*)`、`Read(//**)`、`WebFetch(*)`）はツール全体を
      // ブロックするので、この「他の使い方は許可されている」という文言を付けてはならない。
      const stillPermitted =
        matchingRule && !isToolWideDenyRule(matchingRule)
          ? ' Other uses of this tool are still permitted.'
          : '';
      result.denyMessage = `This "${toolName}" invocation was denied by permission rules.${ruleInfo}${stillPermitted}`;
    }
  }

  return result;
}

/**
 * Whether a raw deny-rule string blocks the tool as a whole (tool-wide)
 * rather than a single scoped invocation.
 *
 * Tool-wide forms are the bare tool name (`Bash`), an empty specifier
 * (`Bash()`), the command/domain catch-all (`Bash(*)`, `WebFetch(*)`), and
 * the filesystem-root path catch-all (`Read(//**)`). A rule like
 * `Bash(npm view *)` is scoped and returns false.
 *
 * 日本語
 * 生の deny ルール文字列が、スコープされた 1 回の呼び出しではなく、ツール全体をブロックするものか
 * どうかを判定する。
 *
 * ツール全体の形式は: ツール名のみ（`Bash`）、空の specifier（`Bash()`）、コマンド/ドメインの包括指定
 * （`Bash(*)`、`WebFetch(*)`）、ファイルシステムのルートを指すパスの包括指定（`Read(//**)`）。
 * `Bash(npm view *)` のようなルールはスコープ付きなので false を返す。
 */
function isToolWideDenyRule(raw: string): boolean {
  const rule = parseRule(raw);
  if (!rule.specifier) {
    // No specifier blocks the whole tool; a param-matcher-only rule
    // (e.g. `Agent(model:opus)`) is still scoped by its matchers.
    // （specifier が無いルールはツール全体をブロックする。ただしパラメーターマッチャーだけを持つルール
    // （例: `Agent(model:opus)`）はマッチャーでスコープされている）
    return !rule.toolParamMatchers?.length;
  }
  if (rule.specifierKind === 'path') {
    // `//**` resolves to the filesystem root (`/**`) and matches every path.
    // （`//**` はファイルシステムのルート（`/**`）に解決され、あらゆるパスに一致する）
    return rule.specifier === '//**';
  }
  // `*` is the documented catch-all for command and domain specifiers.
  // （`*` はコマンド・ドメインの specifier について文書化された包括指定）
  return rule.specifier === '*';
}

/**
 * Check if the tool needs user confirmation based on the permission flow
 * result and the current ApprovalMode.
 *
 * This handles the YOLO mode override (L5) which doesn't require
 * confirmationDetails.
 *
 * Note: Plan mode and AUTO_EDIT mode are L5 overrides that need
 * confirmationDetails.type - callers must handle those separately.
 *
 * 日本語
 * 権限フローの結果と現在の承認モードから、ツールにユーザー確認が必要かを判定する。
 *
 * confirmationDetails を必要としない YOLO モードの上書き（L5）はここで扱う。
 *
 * 注意: plan モードと AUTO_EDIT モードは confirmationDetails.type を必要とする L5 上書きなので、
 * 呼び出し側で別途処理すること。
 * 【補足】deny は確認ではなく実行拒否なので false（確認不要）を返す点に注意。
 */
export function needsConfirmation(
  finalPermission: PermissionFlowPermission,
  approvalMode: ApprovalMode,
  toolName: string,
  requiresUserInteraction = false,
): boolean {
  if (finalPermission === 'deny') {
    return false;
  }
  if (requiresUserInteraction) {
    return true;
  }
  const isAskUserQuestionTool = toolName === ToolNames.ASK_USER_QUESTION;

  // YOLO mode auto-approves everything except ask_user_question
  // （YOLO モードは ask_user_question 以外のすべてを自動承認する）
  if (approvalMode === ApprovalMode.YOLO && !isAskUserQuestionTool) {
    return false;
  }

  return finalPermission === 'ask' || finalPermission === 'default';
}

// 【補足】forceConfirmationForAllow が真なら、'allow' でも確認を求める（'ask' に格上げ）。
// それ以外は finalPermission をそのまま返す。
export function getEffectivePermissionForConfirmation(
  finalPermission: PermissionFlowPermission,
  forceConfirmationForAllow: boolean,
): PermissionFlowPermission {
  if (forceConfirmationForAllow && finalPermission === 'allow') {
    return 'ask';
  }
  return finalPermission;
}

/**
 * Check if plan mode blocks the tool execution.
 *
 * This must be called AFTER getting confirmationDetails because it needs
 * `confirmationDetails.type`.
 *
 * 日本語
 * plan モードがツールの実行をブロックするかを判定する。
 *
 * `confirmationDetails.type` が必要なので、confirmationDetails を取得した「後で」呼ぶこと。
 * 【補足】plan モード中でも、plan モードの出入りツール・ユーザーへの質問ツール・'info' 型
 * （読み取り系の確認）は許可される。それ以外（編集・コマンド実行など）はブロックされる。
 */
export function isPlanModeBlocked(
  isPlanMode: boolean,
  isExitPlanModeTool: boolean,
  isAskUserQuestionTool: boolean,
  confirmationDetails?: ToolCallConfirmationDetails,
  isEnterPlanModeTool?: boolean,
): boolean {
  return (
    isPlanMode &&
    !isExitPlanModeTool &&
    !isAskUserQuestionTool &&
    !isEnterPlanModeTool &&
    confirmationDetails?.type !== 'info'
  );
}

/**
 * Check if AUTO_EDIT mode auto-approves the tool.
 *
 * This must be called AFTER getting confirmationDetails because it needs
 * `confirmationDetails.type`.
 *
 * 日本語
 * AUTO_EDIT モードがツールを自動承認するかを判定する。
 *
 * `confirmationDetails.type` が必要なので、confirmationDetails を取得した「後で」呼ぶこと。
 * 【補足】自動承認されるのは 'edit'（ファイル編集）と 'info' 型の確認のみ。
 */
export function isAutoEditApproved(
  approvalMode: ApprovalMode,
  confirmationDetails?: ToolCallConfirmationDetails,
): boolean {
  return (
    approvalMode === ApprovalMode.AUTO_EDIT &&
    (confirmationDetails?.type === 'edit' ||
      confirmationDetails?.type === 'info')
  );
}
