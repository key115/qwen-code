/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /goal スラッシュコマンドの定義。
// 「目標（goal）」はセッションをまたいで保持される長期タスクで、設定するとエージェントが
// 目標用ツール（UpdateGoal など）を使いながら、上限ターン数まで自律的に作業を続ける。
// 使い方: /goal <目標文> [--turns N] | /goal status | clear | pause | resume
// 目標の状態管理そのものは packages/harness/core/src/goal/GoalManager.ts、モデルへ送る文面は
// core/src/goal/template-renderer.ts が担当し、このファイルは引数の解析と結果表示・プロンプト送信を行う。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import {
  GoalStatus,
  renderFirstTurnTemplate,
  wrapUntrustedObjective,
  isPlanStateBlockedByMode,
  isUnlimitedGoalTurns,
  PLAN_MODE_BLOCKED_MESSAGE,
} from '@qwen-code/core';
import { CommandKind, type CommandContext, type SlashCommand } from './types.js';

// 【補足】コマンドの戻り値 3 種類。type プロパティの値で区別する「判別可能ユニオン（discriminated union）」で、
//   'message'              … 画面にメッセージを表示するだけ
//   'local_command_result' … コマンド結果として表示する（ローカル処理の完了報告）
//   'submit_prompt'        … content をモデルへ送信してエージェントを動かす（isMeta: true はユーザー発言ではない内部メッセージ扱い）
// 受け取って処理するのは ui/hooks/slashCommandProcessor.ts。
type GoalMessageResult = {
  type: 'message';
  messageType: 'info' | 'error';
  content: string;
};

type GoalLocalCommandResult = {
  type: 'local_command_result';
  text: string;
};

type GoalSubmitPromptResult = {
  type: 'submit_prompt';
  content: string;
  isMeta?: boolean;
};

type GoalCommandResult =
  | GoalMessageResult
  | GoalLocalCommandResult
  | GoalSubmitPromptResult;

function messageResult(
  content: string,
  messageType: GoalMessageResult['messageType'] = 'info',
): GoalMessageResult {
  return { type: 'message', messageType, content };
}

function localCommandResult(text: string): GoalLocalCommandResult {
  return { type: 'local_command_result', text };
}

// ── Formatting helpers ──────────────────────────────────────────────────────
// 表示の整形用の補助関数

function formatTime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

// 【補足】上限ターン数の表示用ラベル。未設定なら undefined、-1（無制限を表す特別値）なら 'unlimited'。
function goalMaxTurnsLabel(maxTurns: number | undefined): string | undefined {
  if (maxTurns === undefined) return undefined;
  return isUnlimitedGoalTurns(maxTurns) ? 'unlimited' : String(maxTurns);
}

function goalTurnsProgress(
  turnsUsed: number,
  maxTurns: number | undefined,
): string {
  const maxTurnsLabel = goalMaxTurnsLabel(maxTurns);
  return `${turnsUsed}${maxTurnsLabel ? `/${maxTurnsLabel}` : ''}`;
}

// ── Argument parsing ────────────────────────────────────────────────────────
// 引数の解析

function parseSetArgs(raw: string): {
  objective: string;
  maxTurns?: number;
  /** Set when --turns was given but its value is not a positive integer. */
  // --turns の値が正の整数でない場合に設定する。
  invalidTurnsValue?: string;
} {
  // 【補足】例: raw = 'テストを全部通す --turns 20' → objective = 'テストを全部通す', maxTurns = 20。
  // '--turns -1' は無制限として許可。'--turns abc' や '--turns 0' は invalidTurnsValue に元の文字列を入れて返し、
  // 呼び出し側（handleSet）でエラー表示する。
  const turnsMatch = raw.match(/--turns\s+(\S+)/);
  let maxTurns: number | undefined;
  let invalidTurnsValue: string | undefined;
  let objective = raw;

  if (turnsMatch) {
    const turnsStr = turnsMatch[1];
    objective = raw.replace(/--turns\s+\S+/, '').trim();

    maxTurns = parseInt(turnsStr, 10);

    if (
      turnsStr !== '-1' &&
      (!Number.isFinite(maxTurns) ||
        maxTurns <= 0 ||
        !Number.isInteger(maxTurns))
    ) {
      maxTurns = undefined;
      invalidTurnsValue = turnsStr;
    }
  }

  // Other --flags (e.g. shell commands pasted into the objective) are folded
  // into the objective text as-is; only --turns is parsed as a command flag.
  // コマンドのフラグとして解析するのは --turns だけ。
  // 目標文に貼り付けたシェルコマンドなど、他の --flags は目標文の一部としてそのまま扱う。
  return { objective: objective.trim(), maxTurns, invalidTurnsValue };
}

// ── Sub-command helpers ─────────────────────────────────────────────────────
// サブコマンド用の補助関数

function goalUnavailable(
  messageType: GoalMessageResult['messageType'] = 'error',
): GoalMessageResult {
  return messageResult(
    'Goal is unavailable because the session is not initialized.',
    messageType,
  );
}

/** Goal tools appear/disappear with goal state; refresh the cached schema. */
// 目標の状態によって使えるツールが変わるため、キャッシュしたスキーマを更新する。
function invalidateGoalToolSchema(context: CommandContext): void {
  context.services.agentContext?.config
    ?.getToolRegistry()
    .invalidateSchemaCache();
}

// ── Sub-command handlers ────────────────────────────────────────────────────
// サブコマンドの処理

// 【補足】/goal <目標文> の処理。手順:
//   1. 旧形式 "/goal set ..." なら set を取り除き、非推奨の注意を表示
//   2. 引数を解析し、目標文が空・--turns が不正ならエラー
//   3. GoalManager.setGoal() で目標を登録し、目標用ツールが見えるようスキーマキャッシュを無効化
//   4. 初回ターン用テンプレートを含むプロンプトを submit_prompt で返し、モデルに作業を開始させる
async function handleSet(
  context: CommandContext,
  args: string,
): Promise<GoalCommandResult> {
  const manager = context.services.agentContext?.config.getGoalManager();
  if (!manager) return goalUnavailable();

  // Backward compat with the removed `set` subcommand: strip a leading
  // "set" token so "/goal set <obj>" keeps working; the objective text stays
  // identical to what the old dispatch produced.
  // 削除済みの set サブコマンドとの互換性を保つ。
  // 先頭に set があれば取り除き、/goal set <obj> で以前と同じ目標文を得られるようにする。
  let effectiveArgs = args;
  const legacySetMatch = args.match(/^set(?:\s+|$)/);
  if (legacySetMatch) {
    effectiveArgs = args.slice(legacySetMatch[0].length);
    context.ui.addItem(
      {
        type: 'info',
        text: 'Note: "/goal set" is deprecated — use "/goal `<objective>`" instead.',
      },
      Date.now(),
    );
  }

  const parsed = parseSetArgs(effectiveArgs);
  if (!parsed.objective) {
    return messageResult(
      'Usage: /goal `<description> [--turns <number>]`',
      'error',
    );
  }

  if (parsed.invalidTurnsValue !== undefined) {
    return messageResult(
      `Invalid --turns value "${parsed.invalidTurnsValue}" — expected a positive integer or -1. Usage: /goal \`<description> [--turns <number>]\``,
      'error',
    );
  }

  try {
    const goal = manager.setGoal(
      {
        objective: parsed.objective,
        maxTurns: parsed.maxTurns,
      },
      { triggerSource: 'slash_set', reason: 'user' },
    ).value;

    // Invalidate tool schema cache so goal tools become visible to the model.
    // モデルから目標ツールが見えるよう、ツールスキーマのキャッシュを無効にする。
    invalidateGoalToolSchema(context);

    const maxTurnsLabel = goalMaxTurnsLabel(goal.maxTurns);
    const turnsStr =
      maxTurnsLabel !== undefined ? ` | Max turns: ${maxTurnsLabel}` : '';
    context.ui.addItem(
      {
        type: 'info',
        text: `Goal set: ${goal.objective}${turnsStr}`,
      },
      Date.now(),
    );

    const limitStr =
      maxTurnsLabel === undefined
        ? 'none'
        : maxTurnsLabel === 'unlimited'
          ? 'unlimited'
          : `${maxTurnsLabel} turns — when the limit is reached the goal is force-paused automatically`;

    // 【補足】as const は 'submit_prompt' を string ではなくリテラル型として扱わせ、戻り値の型に合致させるため。
    // プロンプト末尾で「既に登録済みなので create_goal を再度呼ぶな」とモデルに明示している。
    return {
      type: 'submit_prompt' as const,
      isMeta: true,
      content: `${renderFirstTurnTemplate(goal)}

Goal state: turns used ${goalTurnsProgress(goal.turnsUsed, goal.maxTurns)} | turn limit: ${limitStr} | current time: ${new Date().toISOString()}.
The goal is ALREADY registered in the goal system — do NOT call create_goal again. Start working towards this goal now, breaking it down into steps if needed.`,
    };
  } catch (e) {
    return messageResult(
      `Failed to set goal: ${e instanceof Error ? e.message : String(e)}`,
      'error',
    );
  }
}

// 【補足】/goal status（および引数なしの /goal）: 目標文・状態・使用ターン数・経過時間を表示する。
// refresh() で永続化された最新状態を読み直してから表示する。
async function handleStatus(
  context: CommandContext,
): Promise<GoalMessageResult> {
  const manager = context.services.agentContext?.config.getGoalManager();
  if (!manager) return goalUnavailable('info');

  manager.refresh();
  const goal = manager.getGoal();
  if (!goal) {
    return messageResult(
      'No active goal. Use /goal `<description>` to create one.',
    );
  }

  const maxTurnsLabel = goalMaxTurnsLabel(goal.maxTurns);
  const turnsStr = maxTurnsLabel
    ? `${goal.turnsUsed} / ${maxTurnsLabel}`
    : `${goal.turnsUsed}`;

  const lines = [
    `**Goal:** ${goal.objective}`,
    `**Status:** ${goal.status}`,
    `**Turns:** ${turnsStr}`,
    `**Time:** ${formatTime(goal.timeUsedSeconds)}`,
  ];

  return messageResult(lines.join('\n'));
}

// 【補足】/goal clear: 目標を削除する。削除できたときだけ目標用ツールを隠すためスキーマを更新する。
async function handleClear(
  context: CommandContext,
): Promise<GoalMessageResult | GoalLocalCommandResult> {
  const manager = context.services.agentContext?.config.getGoalManager();
  if (!manager) return goalUnavailable();

  const cleared = manager.clearGoal({
    reason: 'user',
    triggerSource: 'slash_clear',
  }).value;

  if (cleared) {
    // Refresh the tool schema cache after the goal state change.
    // 目標の状態が変わったらツールスキーマのキャッシュを更新する。
    invalidateGoalToolSchema(context);
  }

  return cleared
    ? localCommandResult('Goal cleared.')
    : messageResult('No active goal to clear.');
}

// 【補足】/goal pause: 目標を一時停止する（自律的な継続ターンが止まる）。
async function handlePause(
  context: CommandContext,
): Promise<GoalMessageResult | GoalLocalCommandResult> {
  const manager = context.services.agentContext?.config.getGoalManager();
  if (!manager) return goalUnavailable();

  const paused = (
    await manager.pauseForInterrupt({
      triggerSource: 'slash_pause',
      reason: 'user',
    })
  ).value;
  if (!paused) {
    return messageResult('No active goal to pause.');
  }

  // Refresh the tool schema cache after the goal state change. Goal tools
  // stay visible while paused so the model can resume via UpdateGoal
  // (status "active") when the user explicitly asks for it.
  // 目標の状態変更後にツールスキーマのキャッシュを更新する。
  // 一時停止中も目標ツールは表示する。
  // ユーザーが明示的に再開を求めたとき、モデルが UpdateGoal の状態を "active" にして再開できるため。
  invalidateGoalToolSchema(context);

  return localCommandResult(
    `Goal paused: ${manager.getGoal()?.objective ?? 'unknown'}`,
  );
}

// 【補足】/goal resume: 目標を再開する。状況により 2 通り:
//   A. 状態が Active のまま実行だけ中断された場合 → 状態は変えず、続きを促すプロンプトを送る
//   B. Paused / Blocked の場合 → activateAfterResume() で Active に戻し、必要なら計画モードも復元してから送る
// 目標文は wrapUntrustedObjective() で <untrusted_objective> タグに包む。ユーザー入力の目標文を
// 「上位の指示」ではなく「データ」としてモデルに扱わせる、プロンプトインジェクション対策。
async function handleResume(
  context: CommandContext,
): Promise<GoalCommandResult> {
  const manager = context.services.agentContext?.config.getGoalManager();
  if (!manager) return goalUnavailable();

  manager.refresh();
  const goal = manager.getGoal();

  // No goal at all → nothing to resume
  // 目標が存在しないため、再開するものはない。
  if (!goal) {
    return messageResult('No paused goal to resume.');
  }

  // Goal is still active (e.g. user pressed Ctrl+C / Esc to interrupt) →
  // re-trigger execution without changing status.
  // Ctrl+C や Esc で実行だけを中断し、目標がまだ有効な場合は、状態を変えずに実行を再開する。
  if (goal.status === GoalStatus.Active) {
    invalidateGoalToolSchema(context);

    context.ui.addItem(
      { type: 'info', text: `Goal resumed: ${goal.objective}` },
      Date.now(),
    );

    return {
      type: 'submit_prompt' as const,
      isMeta: true,
      content: `Goal resumed. ${wrapUntrustedObjective(goal.objective)}

Goal state: turns used ${goalTurnsProgress(goal.turnsUsed, goal.maxTurns)} | current time: ${new Date().toISOString()}.
Continuing work...`,
    };
  }

  // Goal is paused (or blocked — UpdateGoal promises the user can revive a
  // blocked goal with /goal resume) → activate it. This is a user action, so
  // an exhausted turn budget is topped up with a fresh block.
  // 一時停止中またはブロック中の目標を有効に戻す。
  // ブロック中でも /goal resume で再開できることは UpdateGoal の仕様。
  // ユーザー自身の操作なので、ターンの上限に達していれば新しい枠を補う。
  const activated = (
    await manager.activateAfterResume({
      grantFreshBudget: true,
      triggerSource: 'slash_resume',
      reason: 'user',
    })
  ).value;
  if (!activated) {
    return messageResult('No paused goal to resume.');
  }

  // Restore plan state if it was active before the process was killed.
  // Skipped when the active permission mode excludes plan state; this entry
  // point bypasses the tool permission pipeline, so it consults the shared
  // plan-exclusion policy directly.
  // プロセスの終了前に計画状態が有効であれば復元する。
  // 現在の権限モードが計画状態を許可しない場合は復元しない。
  // この入口ではツールの権限判定を経由しないため、計画を除外する共通方針を直接確認する。
  const resumedGoalForPlan = manager.getGoal();
  if (resumedGoalForPlan?.planWasActive) {
    const fullConfig = context.services.agentContext?.config;
    if (
      fullConfig &&
      isPlanStateBlockedByMode(fullConfig.getPermissionMode())
    ) {
      context.ui.addItem(
        {
          type: 'info',
          text: `Plan mode was not restored. ${PLAN_MODE_BLOCKED_MESSAGE}`,
        },
        Date.now(),
      );
    } else if (fullConfig) {
      fullConfig.planStateManager.enter();
      fullConfig.notifyPlanStateChanged();
      context.ui.addItem(
        { type: 'info', text: 'Plan mode restored (was active before exit).' },
        Date.now(),
      );
    }
  }

  // Invalidate tool schema cache so goal tools become visible again.
  // 目標ツールを再表示するため、ツールスキーマのキャッシュを無効にする。
  invalidateGoalToolSchema(context);

  const resumedGoal = manager.getGoal();
  context.ui.addItem(
    {
      type: 'info',
      text: `Goal resumed: ${resumedGoal?.objective ?? 'unknown'}${resumedGoal?.maxTurns !== undefined ? ` | Turns: ${goalTurnsProgress(resumedGoal.turnsUsed, resumedGoal.maxTurns)}` : ''}`,
    },
    Date.now(),
  );

  return {
    type: 'submit_prompt' as const,
    isMeta: true,
    content: `Goal resumed. ${
      resumedGoal
        ? wrapUntrustedObjective(resumedGoal.objective)
        : 'No objective could be restored.'
    }

Goal state: turns used ${goalTurnsProgress(resumedGoal?.turnsUsed ?? 0, resumedGoal?.maxTurns)} | current time: ${new Date().toISOString()}.
Continuing work...`,
  };
}

// ── Command definition ──────────────────────────────────────────────────────
// コマンドの定義

export const goalCommand: SlashCommand = {
  name: 'goal',
  description: 'Set or manage a persistent goal for the current session',
  kind: CommandKind.BUILT_IN,
  autoExecute: false,
  takesArgs: true,
  argumentHint:
    '<objective> [--turns <number>] | status | clear | pause | resume',
  // 【補足】引数ありなら目標の設定、引数なしなら状態表示。'status' 等の語はまず subCommands 側で照合される。
  action: async (ctx, args) =>
    args?.trim() ? handleSet(ctx, args) : handleStatus(ctx),
  subCommands: [
    {
      name: 'status',
      description: 'Show current goal status',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      isSafeConcurrent: true,
      takesArgs: false,
      action: async (ctx) => handleStatus(ctx),
    },
    {
      name: 'clear',
      description: 'Remove the current goal',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      isSafeConcurrent: true,
      takesArgs: false,
      action: async (ctx) => handleClear(ctx),
    },
    {
      name: 'pause',
      description: 'Pause the current goal',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      isSafeConcurrent: true,
      takesArgs: false,
      action: async (ctx) => handlePause(ctx),
    },
    {
      name: 'resume',
      description: 'Resume a paused goal',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      // 【補足】resume はモデルへプロンプトを送るため、他と違い isSafeConcurrent を付けていない（応答中は実行不可）。
      takesArgs: false,
      action: async (ctx) => handleResume(ctx),
    },
  ],
};
