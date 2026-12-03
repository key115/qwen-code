/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { wrapUntrustedObjective } from '../../goal/template-renderer.js';
import { systemReminder } from '../message-helpers.js';
import { isUnlimitedGoalTurns } from '../../goal/types.js';

// 【補足】このファイルの役割:
// - `/goal` で登録された自律ループの目標（ゴール）の進捗を毎ターンモデルへ伝える
//   GoalStateAttachment を定義する。
// - 生成元: generators/goal-generators.ts の getGoalStateAttachment()
//   （get-attachments.ts から、メインスレッドで人間のターン・inter-turn の両方）。
// - 目標文はユーザー由来の信頼できないテキストなので、wrapUntrustedObjective() で囲んで
//   埋め込む（プロンプトインジェクション対策）。

/**
 * Active goal state reminder.
 *
 * Goal state is injected through the message layer (as a <system-reminder>)
 * rather than the system prompt: the turn counter changes every turn, so
 * folding it into the system prompt would invalidate the prompt cache on
 * every single turn of a long goal loop.
 *
 * 日本語
 * 有効なゴールの状態リマインダー。
 *
 * ゴール状態はシステムプロンプトではなくメッセージ層（<system-reminder> として）で注入する。
 * ターンカウンターは毎ターン変わるので、システムプロンプトに含めると長いゴールループの
 * 毎ターンでプロンプトキャッシュが無効になってしまうため。
 */
export class GoalStateAttachment extends BaseAttachment {
  readonly type = 'goal_state' as const;
  /** The goal objective. （ゴールの目標文） */
  declare objective: string;
  /** Interaction turns already consumed. （すでに消費した対話ターン数） */
  declare turnsUsed: number;
  /** Bounded hard turn ceiling or -1 for unlimited. （ターン数の厳格な上限。無制限なら -1） */
  declare maxTurns?: number;
  /** Wall-clock seconds spent on the goal so far. （これまでにゴールに費やした実時間（秒）） */
  declare timeUsedSeconds: number;
  /** ISO timestamp when the reminder was generated. （リマインダー生成時の ISO 形式タイムスタンプ） */
  declare currentTime: string;

  constructor(data: AttachmentData<GoalStateAttachment>) {
    super(data);
  }

  // 【補足】進捗表示（budget）は 3 通り: 上限なし情報（maxTurns 未設定）、無制限（-1）、
  // 上限あり（到達したら「自動一時停止される」旨を付記）。ネストした三項演算子で選んでいる。
  override toUserMessages(): ModelStreamUserMessage[] {
    const budget =
      this.maxTurns === undefined
        ? `${this.turnsUsed} turns used`
        : isUnlimitedGoalTurns(this.maxTurns)
          ? `${this.turnsUsed}/unlimited turns used`
          : `${this.turnsUsed}/${this.maxTurns} turns used` +
            (this.turnsUsed >= this.maxTurns
              ? ' (limit reached — the goal will be auto-paused)'
              : '');
    const limitNote =
      this.maxTurns !== undefined && !isUnlimitedGoalTurns(this.maxTurns)
        ? ` The goal is auto-paused once ${this.maxTurns} turns are used; only the user can grant more turns (/goal resume).`
        : '';

    return [
      systemReminder(
        `An active goal is registered in the goal system — do NOT create it again.\n` +
          `${wrapUntrustedObjective(this.objective)}\n` +
          `Progress: ${budget} | time used: ${this.timeUsedSeconds}s | current time: ${this.currentTime}.${limitNote}\n` +
          `Keep working towards this goal and call update_goal with status "complete" once it is fully achieved.`,
      ),
    ];
  }
}
