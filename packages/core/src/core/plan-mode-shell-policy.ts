/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { PermissionCheckContext } from '../permissions/types.js';
import { ToolNames } from '../tools/tool-names.js';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationPayload,
} from '../tools/tools.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import {
  classifyShellCommandSafety,
  classifyShellCommandSafetyInDirectory,
  type ShellCommandSafety,
} from '../utils/shellAstParser.js';
import { normalizeMonitorCommand } from '../utils/shell-utils.js';

// 【補足】このファイルの役割: plan モード（計画のみで変更を加えないモード）中のシェル系ツール
// （run_shell_command / monitor）の実行可否を決めるポリシー。コマンドを AST 解析で
// 'read-only'（読み取り専用）/ 'write'（状態変更）/ 'unknown'（判定不能）に分類し、
// read-only は実行可、write はブロック、unknown はその 1 回限りのユーザー承認を求める。
// 承認待ちの間にモード・権限ポリシー・引数・作業ディレクトリが変わっていないかを「スナップショット」と
// 比較して検証し、変わっていれば承認を無効（stale）にする（TOCTOU 対策）。
// 処理の流れ（呼び出し元: ./coreToolScheduler.ts、packages/cli/src/acp-integration/session/Session.ts）:
// 1. evaluatePlanModeShellPolicy: 分類とスナップショット作成
// 2. validatePlanModeShellContext: 実行前・確認前にスナップショットとの一致を検証
// 3. decoratePlanModeShellConfirmation: 確認ダイアログに警告を付け「常に許可」等を隠す
// 4. validatePlanModeShellApproval: ユーザーの承認結果を検証（ProceedOnce 以外や内容変更は取り消し）
// 以下の定数はモデル/ユーザーに示すメッセージ（英語のまま出力される）。
const UNKNOWN_WARNING =
  'Plan mode could not determine whether this shell command is read-only. Approval applies only to this exact invocation once; it may modify system state, and Plan mode will remain active.';
const WRITE_BLOCK_MESSAGE =
  'Plan mode blocked this shell command because it was classified as state-modifying. Do not retry it through wrappers or obfuscation; continue read-only investigation and include the action in the plan.';
const NO_APPROVAL_MESSAGE =
  'Plan mode could not determine whether this shell command is read-only, and no approval surface is available. The command was not run; Plan mode remains active.';
const STALE_APPROVAL_MESSAGE =
  'Plan-mode shell approval is no longer valid because the mode, permission policy, or exact invocation changed. Submit a new tool call.';

// 【補足】分類した時点の状態のスナップショット。後で現在の状態と比較し、承認が古くなっていないか
// （モード切り替え・引数の差し替え・作業ディレクトリ変更など）を検出するために使う。
// approvalModeRevision は承認モードが変更されるたびに増える版番号。
interface PlanModeShellContextSnapshot {
  requestArgs: Record<string, unknown>;
  invocationParams: Record<string, unknown>;
  approvalModeRevision: number;
  permissionContext: PermissionCheckContext;
  ambientWorkingDirectory?: string;
}

type ApplicablePlanModeShellDecision = {
  classification: ShellCommandSafety;
  rawCommand: string;
  snapshot: PlanModeShellContextSnapshot;
  writeBlockMessage: typeof WRITE_BLOCK_MESSAGE;
  noApprovalMessage: typeof NO_APPROVAL_MESSAGE;
};

// 【補足】ポリシー評価の結果（@internal = 内部用 API）。対象外なら 'not-applicable'、対象なら分類と
// スナップショットを持つ。
/** @internal */
export type PlanModeShellDecision =
  | { classification: 'not-applicable' }
  | ApplicablePlanModeShellDecision;

// 【補足】型ガード。true なら decision を ApplicablePlanModeShellDecision（snapshot 等を持つ側）に絞り込める。
function isApplicable(
  decision: PlanModeShellDecision,
): decision is ApplicablePlanModeShellDecision {
  return decision.classification !== 'not-applicable';
}

// 【補足】structuredClone による深いコピー。スナップショットが後から呼び出し側の変更で書き換わらないようにする。
function clone<T>(value: T): T {
  return structuredClone(value);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Plan-mode shell policy evaluation was aborted.');
}

// 【補足】非同期処理 operation と中断シグナル（AbortSignal）を競争（race）させる。先に中断されれば
// その理由で reject し、そうでなければ operation の結果で resolve/reject する。settled フラグで
// 二重決着を防ぎ、決着時に abort リスナーを外してリークを防ぐ。operation 自体は中断されず、
// 結果を待たなくなるだけである点に注意。
function raceWithAbort<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortError(signal));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(abortError(signal)));

    signal.addEventListener('abort', onAbort, { once: true });
    let pending: Promise<T>;
    try {
      pending = operation();
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

function appendUnique(values: string[] | undefined, value: string): string[] {
  return values?.includes(value) ? values : [...(values ?? []), value];
}

// 【補足】コマンドが実行される作業ディレクトリ。ツール引数 directory があればそれ、無ければ対象ディレクトリ。
function effectiveWorkingDirectory(
  config: Config,
  invocationParams: Record<string, unknown>,
): string {
  const directory = invocationParams['directory'];
  return typeof directory === 'string' && directory.length > 0
    ? directory
    : config.getTargetDir();
}

// 【補足】内部用 API（@internal）。plan モード中のシェル/monitor 呼び出しを分類し、スナップショットを作る。
// シェル/monitor 以外のツール、または plan モード以外なら 'not-applicable'。monitor は
// 監視用ラッパーを外した実コマンド（safetyCommand）で分類する。分類中に中断されたら例外を再送出し、
// 分類器自体の失敗は安全側に倒して 'unknown'（＝ユーザー承認が必要）とする。
/** @internal */
export async function evaluatePlanModeShellPolicy(input: {
  config: Config;
  toolName: string;
  requestArgs: Record<string, unknown>;
  invocationParams: Record<string, unknown>;
  permissionContext: PermissionCheckContext;
  ambientWorkingDirectory?: string;
  signal: AbortSignal;
}): Promise<PlanModeShellDecision> {
  if (
    input.toolName !== ToolNames.SHELL &&
    input.toolName !== ToolNames.MONITOR
  ) {
    return { classification: 'not-applicable' };
  }
  if (input.config.getApprovalMode() !== ApprovalMode.PLAN) {
    return { classification: 'not-applicable' };
  }

  const rawCommand =
    typeof input.invocationParams['command'] === 'string'
      ? input.invocationParams['command']
      : '';
  const safetyCommand =
    input.toolName === ToolNames.MONITOR
      ? normalizeMonitorCommand(rawCommand).safetyCommand
      : rawCommand;
  const permissionContext = clone(input.permissionContext);
  permissionContext.cwd = effectiveWorkingDirectory(
    input.config,
    input.invocationParams,
  );
  permissionContext.toolParams = clone(input.invocationParams);
  const invocationDirectory = input.invocationParams['directory'];
  const ambientWorkingDirectory =
    input.ambientWorkingDirectory ??
    (typeof invocationDirectory !== 'string' || invocationDirectory.length === 0
      ? input.config.getTargetDir()
      : undefined);
  const snapshot: PlanModeShellContextSnapshot = {
    requestArgs: clone(input.requestArgs),
    invocationParams: clone(input.invocationParams),
    approvalModeRevision: input.config.getApprovalModeRevision(),
    permissionContext,
    ambientWorkingDirectory,
  };

  let classification: ShellCommandSafety;
  try {
    classification = await raceWithAbort(
      () =>
        permissionContext.cwd
          ? classifyShellCommandSafetyInDirectory(
              safetyCommand,
              permissionContext.cwd,
            )
          : classifyShellCommandSafety(safetyCommand),
      input.signal,
    );
  } catch (error) {
    if (input.signal.aborted) throw error;
    classification = 'unknown';
  }

  return {
    classification,
    rawCommand,
    snapshot,
    writeBlockMessage: WRITE_BLOCK_MESSAGE,
    noApprovalMessage: NO_APPROVAL_MESSAGE,
  };
}

// 【補足】内部用 API（@internal）。現在の状態がスナップショットと一致するかを検証し、不一致ならエラー
// メッセージを返す。戻り値が undefined なら有効、文字列なら STALE_APPROVAL_MESSAGE（無効）。検証内容:
// plan モードのままか / モードの版番号が同じか / 作業ディレクトリ・引数が深い比較で同一か /
// PermissionManager が今は deny を返さないか。権限評価は非同期なので、その後にもう一度
// matchesSnapshot() で再確認している（await 中の状態変化への対策）。
/** @internal */
export async function validatePlanModeShellContext(input: {
  config: Config;
  decision: PlanModeShellDecision;
  requestArgs: Record<string, unknown>;
  invocationParams: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<string | undefined> {
  if (!isApplicable(input.decision)) return undefined;
  const decision = input.decision;

  if (input.signal.aborted) throw abortError(input.signal);

  const matchesSnapshot = () =>
    !input.signal.aborted &&
    input.config.getApprovalMode() === ApprovalMode.PLAN &&
    input.config.getApprovalModeRevision() ===
      decision.snapshot.approvalModeRevision &&
    (decision.snapshot.ambientWorkingDirectory === undefined ||
      input.config.getTargetDir() ===
        decision.snapshot.ambientWorkingDirectory) &&
    effectiveWorkingDirectory(input.config, input.invocationParams) ===
      decision.snapshot.permissionContext.cwd &&
    isDeepStrictEqual(input.requestArgs, decision.snapshot.requestArgs) &&
    isDeepStrictEqual(
      input.invocationParams,
      decision.snapshot.invocationParams,
    );

  if (!matchesSnapshot()) return STALE_APPROVAL_MESSAGE;

  const permissionManager = input.config.getPermissionManager?.();
  if (permissionManager) {
    try {
      const currentPermission = await raceWithAbort(
        () =>
          permissionManager.evaluate(
            clone(decision.snapshot.permissionContext),
          ),
        input.signal,
      );
      if (currentPermission === 'deny') return STALE_APPROVAL_MESSAGE;
    } catch {
      if (input.signal.aborted) throw abortError(input.signal);
      return STALE_APPROVAL_MESSAGE;
    }
  }

  if (input.signal.aborted) throw abortError(input.signal);
  return matchesSnapshot() ? undefined : STALE_APPROVAL_MESSAGE;
}

// 【補足】内部用 API（@internal）。確認ダイアログの内容を plan モード向けに加工する。
// 確認の型が ask_user_question なら分類に関係なく noApprovalMessage で例外を投げる。分類が unknown 以外なら
// 「常に許可」を隠すだけ。unknown の場合、exec 型には警告を追加し、edit 型には変更（modify）と IDE 差分表示も
// 無効にして正確なシェルコマンドを警告に示す。それ以外の型では承認手段が無いため例外を投げて実行しない。
/** @internal */
export function decoratePlanModeShellConfirmation(
  decision: PlanModeShellDecision,
  confirmation: ToolCallConfirmationDetails,
): ToolCallConfirmationDetails {
  if (!isApplicable(decision)) return confirmation;

  if (confirmation.type === 'ask_user_question') {
    throw new Error(decision.noApprovalMessage);
  }

  if (decision.classification !== 'unknown') {
    return { ...confirmation, hideAlwaysAllow: true };
  }

  if (confirmation.type === 'exec') {
    return {
      ...confirmation,
      hideAlwaysAllow: true,
      warnings: appendUnique(confirmation.warnings, UNKNOWN_WARNING),
    };
  }

  if (confirmation.type === 'edit') {
    const warnings = appendUnique(confirmation.warnings, UNKNOWN_WARNING);
    return {
      ...confirmation,
      hideAlwaysAllow: true,
      hideModify: true,
      skipIdeDiff: true,
      warnings: appendUnique(
        warnings,
        `Exact shell command: \`${decision.rawCommand}\``,
      ),
    };
  }

  throw new Error(decision.noApprovalMessage);
}

// 【補足】内部用 API（@internal）。ユーザーの承認結果を検証し、無効なら Cancel に差し替える。
// Cancel はそのまま通す。それ以外は、(1) 状態がスナップショットと一致する、(2) 結果が
// ProceedOnce（今回だけ許可）である、(3) 承認時に内容（newContent / updatedInput）が書き換えられて
// いない、のすべてを満たす場合のみ ProceedOnce を返す。「常に許可」系は plan モードでは受け付けない。
/** @internal */
export async function validatePlanModeShellApproval(input: {
  config: Config;
  decision: PlanModeShellDecision;
  requestArgs: Record<string, unknown>;
  invocationParams: Record<string, unknown>;
  signal: AbortSignal;
  outcome: ToolConfirmationOutcome;
  payload?: ToolConfirmationPayload;
}): Promise<{
  outcome: ToolConfirmationOutcome;
  payload?: ToolConfirmationPayload;
}> {
  if (!isApplicable(input.decision)) {
    return { outcome: input.outcome, payload: input.payload };
  }

  if (input.outcome === ToolConfirmationOutcome.Cancel) {
    return {
      outcome: ToolConfirmationOutcome.Cancel,
      ...(input.payload?.cancelMessage
        ? { payload: { cancelMessage: input.payload.cancelMessage } }
        : {}),
    };
  }

  const invalidContext = await validatePlanModeShellContext(input);
  const invalidOutcome = input.outcome !== ToolConfirmationOutcome.ProceedOnce;
  const invalidPayload =
    input.payload?.newContent !== undefined ||
    (input.payload?.updatedInput !== undefined &&
      !isDeepStrictEqual(
        input.payload.updatedInput,
        input.decision.snapshot.requestArgs,
      ));

  if (invalidContext || invalidOutcome || invalidPayload) {
    return {
      outcome: ToolConfirmationOutcome.Cancel,
      payload: { cancelMessage: STALE_APPROVAL_MESSAGE },
    };
  }

  return { outcome: ToolConfirmationOutcome.ProceedOnce };
}
