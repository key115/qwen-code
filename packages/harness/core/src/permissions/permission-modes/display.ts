/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * How each permission mode is presented in the TUI: title, short title, symbol,
 * colour.
 *
 * Colours are raw hex rather than theme tokens so the mode indicator renders
 * identically under every theme — the mode is a safety signal, and a theme must
 * not be able to make YOLO look calm.
 *
 * 日本語
 * 各権限モードを TUI（ターミナル UI）でどう見せるか（タイトル・短縮タイトル・記号・色）を定義する。
 *
 * 色はテーマのトークンではなく生の 16 進カラーコードで指定している。モード表示は安全上の
 * シグナルなので、どのテーマでも同じ見た目にし、テーマによって YOLO（全自動承認）が
 * 穏やかな色に見えてしまうことを防ぐため。
 */

// 【補足】このファイルの役割: モード → 表示情報 の対応表（DISPLAY）と、それを引く小さな関数群。
// 主な利用元: packages/harness/cli/src/ui/components/PermissionModeIndicator.tsx（入力欄付近の
// モード表示）、InputPrompt.tsx、hooks/useComposerStatus.ts。
// 色は危険度順に 灰(Default) → 紫(Accept Edits) → 琥珀(Auto) → 橙(Don't Ask) → 赤(YOLO)。

import { PermissionModes, type PermissionMode } from '../manager/decision/index.js';

export interface PermissionModeDisplay {
  /** Full title, e.g. shown in the mode selector. （正式タイトル。例: モード選択画面に表示） */
  title: string;
  /** Compact title for the status row. （ステータス行用の短いタイトル） */
  shortTitle: string;
  /** Indicator glyph; empty for modes that need no warning. （警告記号。警告不要なモードでは空文字） */
  symbol: string;
  /** Raw hex colour. （生の 16 進カラーコード） */
  color: string;
  /** Optional one-liner for the mode selector. （モード選択画面用の任意の一行説明） */
  description?: string;
}

// 【補足】Record<K, V> は Java の Map<K, V> に近いが、キー集合 K（全モード）を
// すべて定義しないとコンパイルエラーになるため、モード追加時の表示定義漏れを防げる。
const DISPLAY: Record<PermissionMode, PermissionModeDisplay> = {
  [PermissionModes.Default]: {
    title: 'Default',
    shortTitle: 'Default',
    symbol: '',
    color: '#A0A0A0', // neutral gray — least prominent （中間の灰色。最も目立たない）
  },
  [PermissionModes.AcceptEdits]: {
    title: 'Accept Edits',
    shortTitle: 'Accept Edits',
    symbol: '',
    color: '#C084FC', // bright purple （明るい紫）
  },
  [PermissionModes.Auto]: {
    title: 'Auto Mode',
    shortTitle: 'Auto',
    symbol: '⏵⏵',
    color: '#FBBF24', // amber — model-driven （琥珀色。モデル判断で承認）
    description: 'Auto Mode - workspace 内操作自动批准，外部操作需确认',
  },
  [PermissionModes.DontAsk]: {
    title: "Don't Ask",
    shortTitle: "Don't Ask",
    symbol: '⏵⏵',
    color: '#F97316', // orange — serious, below YOLO （橙。危険度は高いが YOLO よりは下）
  },
  [PermissionModes.Yolo]: {
    title: 'YOLO',
    shortTitle: 'YOLO',
    symbol: '⏵⏵',
    color: '#EF4444', // vivid red — most dangerous （鮮やかな赤。最も危険）
  },
};

/** Colours for the work-state badges, which are orthogonal to permission modes. （作業状態バッジの色。権限モードとは独立した軸） */
// 【補足】plan はプランモード中、goal はゴール実行中を示すバッジ。`as const` で値をリテラル型として固定（読み取り専用）にしている。
export const WORK_STATE_COLORS = {
  plan: '#2DD4BF',
  goal: '#6366F1',
} as const;

// 【補足】未指定や未知のモードは Default の表示にフォールバックする（表示で例外を出さないため）。
function displayFor(mode: PermissionMode | undefined): PermissionModeDisplay {
  if (mode === undefined) {
    return DISPLAY[PermissionModes.Default];
  }
  return DISPLAY[mode] ?? DISPLAY[PermissionModes.Default];
}

export function permissionModeTitle(mode: PermissionMode | undefined): string {
  return displayFor(mode).title;
}

export function permissionModeShortTitle(
  mode: PermissionMode | undefined,
): string {
  return displayFor(mode).shortTitle;
}

export function permissionModeSymbol(mode: PermissionMode | undefined): string {
  return displayFor(mode).symbol;
}

export function permissionModeColor(mode: PermissionMode | undefined): string {
  return displayFor(mode).color;
}

export function permissionModeDescription(
  mode: PermissionMode | undefined,
): string | undefined {
  return displayFor(mode).description;
}
