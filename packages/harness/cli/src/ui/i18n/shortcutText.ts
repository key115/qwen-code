/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { I18nService } from '@qwen-code/core';
import type { UiMessageKey } from './types.js';

// 【補足】このファイルの役割: ダイアログ下部などに出る操作ヒント（例: "↑↓ to navigate · Enter to select · Esc to cancel"）
// を、現在の言語で組み立てる。

// 【補足】ヒント ID → 翻訳キーの対応表。satisfies で値が実在する翻訳キーであることを検査している。
const SHORTCUT_MESSAGE_KEYS = {
  TAB_SWITCH: 'shortcut.tabSwitch',
  TAB_ONLY_SWITCH: 'shortcut.tabOnlySwitch',
  ARROW_SWITCH: 'shortcut.arrowSwitch',
  NAVIGATE: 'shortcut.navigate',
  SELECT: 'shortcut.select',
  CONFIRM: 'shortcut.confirm',
  ENTER_TOGGLE: 'shortcut.toggle',
  ENTER_TO_LIST: 'shortcut.enterToList',
  CANCEL: 'shortcut.cancel',
  CLOSE: 'shortcut.close',
  GO_BACK: 'shortcut.back',
  ESC_CANCEL_SEARCH: 'shortcut.cancelSearch',
  SEARCH: 'shortcut.search',
  S_SESSION_ONLY: 'shortcut.sessionOnly',
  R_REFRESH: 'shortcut.refresh',
  R_EXIT_APPLY: 'shortcut.restartApply',
  TAB_TOGGLE: 'shortcut.tabToggle',
} as const satisfies Record<string, UiMessageKey>;

// 【補足】対応表のキー名（'TAB_SWITCH' | 'NAVIGATE' | ...）のユニオン型。呼び出し側はこの ID で指定する。
export type LocalizedShortcutHintId = keyof typeof SHORTCUT_MESSAGE_KEYS;

// 【補足】可変長引数（...ids）で受け取ったヒントを順に翻訳し、" · " で連結して 1 行にする。
// 例: formatLocalizedShortcutHint(t, 'NAVIGATE', 'SELECT', 'CANCEL')
export function formatLocalizedShortcutHint(
  t: I18nService['get'],
  ...ids: LocalizedShortcutHintId[]
): string {
  return ids.map((id) => t(SHORTCUT_MESSAGE_KEYS[id])).join(' · ');
}
