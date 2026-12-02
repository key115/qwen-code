/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A hint that describes a keyboard shortcut for the footer bar.
 */
// フッターバーに表示するキーボードショートカットの案内。
export interface ShortcutHint {
  /** Display text, e.g. "↑↓ navigate" */
  // 表示用の文言。
  // 例は「↑↓ navigate」。
  label: string;
  /** Sort weight — lower numbers appear further left (default: 50) */
  // 並べ替えの重み。
  // 値が小さいほど左に表示する。
  // 既定値は 50。
  order: number;
  /**
   * Optional association with a Command enum value.
   * @deprecated No longer used for filtering — kept for backward compatibility.
   */
  // 必要に応じて Command 列挙型の値を関連付ける。
  // 現在は絞り込みには使わず、後方互換性のために残す。
  command?: unknown;
}
