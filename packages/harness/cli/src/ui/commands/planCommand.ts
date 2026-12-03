/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /plan スラッシュコマンドの定義。計画モード（Plan Mode）の切り替えと、計画ファイルの操作を行う。
// 計画モードでは、エージェントはファイル編集などを行わず、調査して実装計画を立てることに専念する。
//   - /plan [依頼文] … 計画モードの ON/OFF を切り替える。ON にする際に依頼文があれば、それをモデルへ送信する
//   - /plan copy     … 承認済みの計画ファイルをクリップボードにコピー
//   - /plan open     … 計画ファイルを $EDITOR で開いて編集
// 計画状態の管理は core の PlanStateManager（config.planStateManager）が担う。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import {
  type CommandContext,
  CommandKind,
  type SlashCommand,
} from './types.js';
import {
  coreEvents,
  runLogger,
  processSingleFileContent,
  partToString,
  readFileWithEncoding,
  isPlanStateBlockedByMode,
  PLAN_MODE_BLOCKED_MESSAGE,
} from '@qwen-code/core';
import { MessageType } from '../types.js';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { copyToClipboard } from '../utils/commandUtils.js';

// 【補足】coreEvents.emitFeedback() は core 側のイベントを通じて UI に通知（info / warning / error）を表示させる仕組み。
async function copyAction(context: CommandContext) {
  const config = context.services.agentContext?.config;
  if (!config) {
    runLogger.debug('Plan copy command: config is not available in context');
    return;
  }

  const planPath = config.getApprovedPlanPath();

  if (!planPath) {
    coreEvents.emitFeedback('warning', 'No approved plan found to copy.');
    return;
  }

  try {
    const content = await readFileWithEncoding(planPath);
    await copyToClipboard(content);
    coreEvents.emitFeedback(
      'info',
      `Plan copied to clipboard (${path.basename(planPath)}).`,
    );
  } catch (error) {
    coreEvents.emitFeedback('error', `Failed to copy plan: ${error}`, error);
  }
}

async function openAction(context: CommandContext) {
  const config = context.services.agentContext?.config;
  if (!config) {
    runLogger.debug('Plan open command: config is not available in context');
    return;
  }

  // Prefer the approved plan path; fall back to the current session plan file.
  // 承認済み計画のパスを優先し、なければ現在のセッションの計画ファイルを使う。
  let planPath = config.getApprovedPlanPath();
  if (!planPath) {
    const plansDir = config.storage.getPlansDir();
    const sessionId = config.getSessionId();
    if (plansDir && sessionId) {
      planPath = config.planStateManager.getPlanFilePath(plansDir, sessionId);
    }
  }

  if (!planPath) {
    coreEvents.emitFeedback('warning', 'No plan file found to open.');
    return;
  }

  // 【補足】環境変数 EDITOR → VISUAL → vi の順で使うエディターを決める。
  // spawnSync は子プロセスの終了まで Node.js の処理全体を止める同期実行。stdio: 'inherit' で
  // ターミナルの入出力をエディターに引き渡すため、その間 CLI の画面は操作できない。
  const editor = process.env['EDITOR'] || process.env['VISUAL'] || 'vi';

  try {
    // Open the plan file in $EDITOR (blocking — waits for editor to close).
    // 計画ファイルを $EDITOR で開き、エディターを閉じるまで待つ。
    const result = spawnSync(editor, [planPath], { stdio: 'inherit' });

    if (result.error) {
      coreEvents.emitFeedback(
        'error',
        `Failed to open editor "${editor}": ${result.error.message}`,
        result.error,
      );
      return;
    }

    // After editing, re-read the plan and surface an update notification.
    // 編集後は計画を読み直し、更新を通知する。
    try {
      const updatedContent = await readFileWithEncoding(planPath);
      coreEvents.emitFeedback(
        'info',
        `Plan file updated (${path.basename(planPath)}).`,
      );
      context.ui.addItem({
        type: MessageType.GEMINI,
        text: updatedContent,
      });
    } catch {
      // File may not have been saved — silently ignore.
      // ファイルを保存しなかった可能性があるため、何も通知せず終了する。
    }
  } catch (error) {
    coreEvents.emitFeedback(
      'error',
      `Failed to open plan in editor: ${error}`,
      error,
    );
  }
}

export const planCommand: SlashCommand = {
  name: 'plan',
  description: 'Toggle Plan Mode (enter when off, exit when on)',
  kind: CommandKind.BUILT_IN,
  autoExecute: false,
  action: async (context) => {
    const config = context.services.agentContext?.config;
    if (!config) {
      runLogger.debug('Plan command: config is not available in context');
      return;
    }

    // Toggle — if already in plan, exit it.
    // 既に計画状態なら、それを終了する。
    if (config.isPlanMode()) {
      config.planStateManager.exit();
      config.notifyPlanStateChanged();
      coreEvents.emitFeedback('info', 'Exited Plan Mode.');
      return;
    }

    // This entry point bypasses the tool permission pipeline, so it consults
    // the shared plan-exclusion policy directly.
    // この入口ではツールの権限判定を経由しないため、計画状態を除外する共通方針を直接確認する。
    if (isPlanStateBlockedByMode(config.getPermissionMode())) {
      coreEvents.emitFeedback('warning', PLAN_MODE_BLOCKED_MESSAGE);
      return;
    }

    // Enter plan state via PlanStateManager (not setPermissionMode).
    // setPermissionMode ではなく PlanStateManager を介して計画状態を開始する。
    config.planStateManager.enter();
    // 【補足】以前に事前承認したプロンプトを取り消す。【推測】計画モードに入る際に過去の承認を持ち越さないため。
    config.resetPreApprovedPrompts?.();
    config.notifyPlanStateChanged();
    coreEvents.emitFeedback('info', 'Switched to Plan Mode.');

    // 【補足】"/plan ログイン機能を追加したい" のように依頼文があれば、計画モードに入ったうえでそれをモデルへ送る。
    if (context.invocation?.args) {
      return {
        type: 'submit_prompt',
        content: context.invocation.args,
      };
    }

    // 【補足】依頼文がなく、既に承認済みの計画があれば、その内容を画面に表示して確認できるようにする。
    const approvedPlanPath = config.getApprovedPlanPath();

    if (!approvedPlanPath) {
      return;
    }

    try {
      const content = await processSingleFileContent(
        approvedPlanPath,
        config.storage.getPlansDir(),
        config.getFileSystemService(),
      );
      const fileName = path.basename(approvedPlanPath);

      coreEvents.emitFeedback('info', `Approved Plan: ${fileName}`);

      context.ui.addItem({
        type: MessageType.GEMINI,
        text: partToString(content.llmContent),
      });
      return;
    } catch (error) {
      coreEvents.emitFeedback(
        'error',
        `Failed to read approved plan at ${approvedPlanPath}: ${error}`,
        error,
      );
      return;
    }
  },
  subCommands: [
    {
      name: 'copy',
      description: 'Copy the currently approved plan to your clipboard',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      takesArgs: false,
      action: copyAction,
    },
    {
      name: 'open',
      description: 'Open the current plan file in $EDITOR',
      kind: CommandKind.BUILT_IN,
      autoExecute: true,
      takesArgs: false,
      action: openAction,
    },
  ],
};
