/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: UI 表示用の小さな共通ヘルパー群。
// - getArenaStatusLabel: Arena（複数エージェント比較機能）のエージェント状態をアイコン・文言・色に変換
//   （packages/cli/src/ui/components/arena/ArenaStatusDialog.tsx, ArenaCards.tsx などから利用）
// - 各種しきい値定数と getStatusColor: /stats 画面の数値（成功率・キャッシュ効率など）を緑/黄/赤に色分け
//   （packages/cli/src/ui/components/StatsDisplay.tsx, views/DoctorReport.tsx などから利用）
// - formatDuration: ミリ秒を "1m 5s" 形式に整形
// 色は theme（semantic-colors.js）経由で取得するため、テーマ切り替えに追従する。

import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';

// --- Status Labels ---
// --- ステータスラベル ---

// 【補足】状態表示 1 件分の見た目（アイコン文字・表示テキスト・色）。
export interface StatusLabel {
  icon: string;
  text: string;
  color: string;
}

// 【補足】AgentStatus（core 側の列挙型）を表示用ラベルに変換する。
// 完了系（IDLE/COMPLETED）は成功色、CANCELLED は警告色、FAILED はエラー色、
// 実行中・初期化中は空丸アイコン + 補助色。未知の値は default 節で状態値そのものを表示する
// （core 側に状態が追加されても UI が壊れないようにするためと思われる【推測】）。
export function getArenaStatusLabel(status: AgentStatus): StatusLabel {
  switch (status) {
    case AgentStatus.IDLE:
      return { icon: '✓', text: 'Idle', color: theme.status.success };
    case AgentStatus.COMPLETED:
      return { icon: '✓', text: 'Done', color: theme.status.success };
    case AgentStatus.CANCELLED:
      return { icon: '⊘', text: 'Cancelled', color: theme.status.warning };
    case AgentStatus.FAILED:
      return { icon: '✗', text: 'Failed', color: theme.status.error };
    case AgentStatus.RUNNING:
      return {
        icon: ICON.CIRCLE_EMPTY,
        text: 'Running',
        color: theme.text.secondary,
      };
    case AgentStatus.INITIALIZING:
      return {
        icon: ICON.CIRCLE_EMPTY,
        text: 'Initializing',
        color: theme.text.secondary,
      };
    default:
      return {
        icon: ICON.CIRCLE_EMPTY,
        text: status,
        color: theme.text.secondary,
      };
  }
}

// --- Thresholds ---
// --- しきい値 ---
// 【補足】単位はいずれもパーセント。HIGH 以上で緑、MEDIUM 以上で黄、それ未満で赤として
// getStatusColor() の thresholds（green / yellow）に渡される。
export const TOOL_SUCCESS_RATE_HIGH = 95;
export const TOOL_SUCCESS_RATE_MEDIUM = 85;

export const USER_AGREEMENT_RATE_HIGH = 75;
export const USER_AGREEMENT_RATE_MEDIUM = 45;

export const CACHE_EFFICIENCY_HIGH = 40;
export const CACHE_EFFICIENCY_MEDIUM = 15;

// --- Color Logic ---
// --- 色の判定ロジック ---
// 【補足】value を上から順に比較する: green 以上 → 成功色、yellow 以上 → 警告色、
// red が指定されていて red 以上 → エラー色、どれにも当たらなければ options.defaultColor
// （未指定ならエラー色）。`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
export const getStatusColor = (
  value: number,
  thresholds: { green: number; yellow: number; red?: number },
  options: { defaultColor?: string } = {},
) => {
  if (value >= thresholds.green) {
    return theme.status.success;
  }
  if (value >= thresholds.yellow) {
    return theme.status.warning;
  }
  if (thresholds.red != null && value >= thresholds.red) {
    return theme.status.error;
  }
  return options.defaultColor ?? theme.status.error;
};

// 【補足】ミリ秒を秒に丸め、60 秒未満は "42s"、それ以上は "3m 5s"（端数 0 秒なら "3m"）に整形する。
export function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
