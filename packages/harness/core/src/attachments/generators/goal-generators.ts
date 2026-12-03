/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Goal state attachment generator.
 *
 * Goal state reaches the model through the message layer (a
 * <system-reminder> attachment), never through the system prompt: the turn
 * counter advances every turn, so folding goal state into the system prompt
 * would invalidate the prompt cache on every turn of a long goal loop.
 *
 * Unlike the plan reminder this one is NOT throttled — the turn budget drives
 * the hard-limit circuit breaker, so the model must see the current count on
 * every turn to be able to wrap up before the breaker trips.
 *
 * 日本語
 * ゴール状態（goal state）の添付ジェネレーター。
 *
 * ゴール状態はシステムプロンプトではなく、必ずメッセージ層（<system-reminder> 添付）
 * を通じてモデルに届ける。ターンカウンターは毎ターン進むため、ゴール状態を
 * システムプロンプトに含めると、長いゴールループの毎ターンでプロンプトキャッシュが無効になってしまう。
 *
 * プランのリマインダーと違い、こちらは間引き（throttle）しない。ターン予算は
 * ハードリミットのサーキットブレーカー（強制停止）を駆動するので、モデルがブレーカー
 * 作動前に作業をまとめられるよう、毎ターン現在のカウントを見せる必要がある。
 */

// 【補足】このファイルの役割:
// - `/goal` 等で設定された「目標（objective）」に向けた自律ループ中に、目標文・消費ターン数・
//   上限ターン数・経過時間・現在時刻を goal_state 添付としてモデルに渡す。
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()。メインスレッドのみ、
//   人間のターンとツール実行後の継続（input === null）の両方で毎回呼ばれる。
// - ゴールの実体は config.getGoalManager()（goal/ 配下）が管理する。

import type { Config } from '../../config/config.js';
import { GoalStatus } from '../../goal/types.js';
import { GoalStateAttachment } from '../types.js';

/**
 * Emit a goal_state attachment when this session has an active goal.
 *
 * Returns [] when there is no goal or the goal is not Active
 * (paused/complete). Goals are session-scoped, so whatever the manager loads
 * belongs to this session by construction.
 *
 * 日本語
 * このセッションに有効なゴールがあるとき、goal_state 添付を出力する。
 *
 * ゴールが無い、またはゴールが Active でない（一時停止・完了）場合は [] を返す。
 * ゴールはセッション単位なので、マネージャーが読み込んだものは構造上このセッションのものである。
 */
export function getGoalStateAttachment(
  config: Config | undefined,
): GoalStateAttachment[] {
  const mgr = config?.getGoalManager();
  const goal = mgr?.getGoal();
  if (!goal) return [];
  if (goal.status !== GoalStatus.Active) return [];

  return [
    new GoalStateAttachment({
      type: 'goal_state' as const,
      objective: goal.objective,
      turnsUsed: goal.turnsUsed,
      maxTurns: goal.maxTurns,
      timeUsedSeconds: goal.timeUsedSeconds,
      currentTime: new Date().toISOString(),
    }),
  ];
}
