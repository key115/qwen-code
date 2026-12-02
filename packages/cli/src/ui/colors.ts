/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager } from './themes/theme-manager.js';
import type { ColorsTheme } from './themes/theme.js';

// 【補足】このファイルの役割: 現在アクティブなテーマの「基本配色（ColorsTheme）」を
// どこからでも `Colors.AccentRed` のように参照できるようにする窓口オブジェクト。
// ui/components/TodoDisplay.tsx、PermissionsDialog.tsx など多数の UI 部品が import している。
// 用途別の色（テキスト・枠線など）は ui/semantic-colors.ts 側が担当する。

// 【補足】各プロパティは getter（`get X() {...}`）で定義されている。
// 値をコピーして保持するのではなく、参照されるたびに themeManager.getActiveTheme() を呼ぶので、
// /theme でテーマを切り替えた直後でも常に最新の色が返る（Java でいう毎回 getter を呼ぶのと同じ）。
// 型注釈 `: ColorsTheme` により、ColorsTheme のキーを 1 つでも書き漏らすとコンパイルエラーになる。
export const Colors: ColorsTheme = {
  get type() {
    return themeManager.getActiveTheme().colors.type;
  },
  get Foreground() {
    return themeManager.getActiveTheme().colors.Foreground;
  },
  get Background() {
    return themeManager.getActiveTheme().colors.Background;
  },
  get LightBlue() {
    return themeManager.getActiveTheme().colors.LightBlue;
  },
  get AccentBlue() {
    return themeManager.getActiveTheme().colors.AccentBlue;
  },
  get AccentPurple() {
    return themeManager.getActiveTheme().colors.AccentPurple;
  },
  get AccentCyan() {
    return themeManager.getActiveTheme().colors.AccentCyan;
  },
  get AccentGreen() {
    return themeManager.getActiveTheme().colors.AccentGreen;
  },
  get AccentYellow() {
    return themeManager.getActiveTheme().colors.AccentYellow;
  },
  get AccentRed() {
    return themeManager.getActiveTheme().colors.AccentRed;
  },
  get AccentYellowDim() {
    return themeManager.getActiveTheme().colors.AccentYellowDim;
  },
  get AccentRedDim() {
    return themeManager.getActiveTheme().colors.AccentRedDim;
  },
  get DiffAdded() {
    return themeManager.getActiveTheme().colors.DiffAdded;
  },
  get DiffRemoved() {
    return themeManager.getActiveTheme().colors.DiffRemoved;
  },
  get Comment() {
    return themeManager.getActiveTheme().colors.Comment;
  },
  get Gray() {
    return themeManager.getActiveTheme().colors.Gray;
  },
  get GradientColors() {
    return themeManager.getActiveTheme().colors.GradientColors;
  },
};
