/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager } from './themes/theme-manager.js';
import type { SemanticColors } from './themes/semantic-tokens.js';
import type { ThemeType } from './themes/theme.js';

// 【補足】このファイルの役割: UI コンポーネントが色を指定するときの窓口。
// 「赤」「#ff0000」のような具体色ではなく、theme.status.error や theme.text.secondary のような
// 「意味（semantic）」で色を指定し、実際の色は現在のテーマ（themes/theme-manager.ts）から決まる。
// 例: ui/layouts/DefaultAppLayout.tsx の <Text color={theme.text.secondary}>。

/**
 * Returns the ThemeType of the currently active theme.
 */
// 現在有効なテーマの ThemeType を返す。
export function getThemeType(): ThemeType {
  return themeManager.getThemeType();
}

/**
 * Returns the name of the currently active theme.
 */
// 現在有効なテーマの名前を返す。
export function getThemeName(): string {
  return themeManager.getThemeName();
}

// 【補足】各プロパティはゲッター（get）で、参照されるたびに themeManager から最新の色を取り出す。
// 通常の値として固定すると、ユーザーが /theme でテーマを切り替えたときに古い色のまま残ってしまうため。
// import 側は `theme.text.accent` と普通のプロパティのように書ける。
export const theme: SemanticColors = {
  get text() {
    return themeManager.getSemanticColors().text;
  },
  get background() {
    return themeManager.getSemanticColors().background;
  },
  get border() {
    return themeManager.getSemanticColors().border;
  },
  get ui() {
    return themeManager.getSemanticColors().ui;
  },
  get status() {
    return themeManager.getSemanticColors().status;
  },
  get agent() {
    return themeManager.getSemanticColors().agent;
  },
};

/**
 * Resolve a semantic color path (e.g., 'status.error', 'text.accent') to an
 * actual theme color string. Used by permission-mode config so that color
 * values defined in core can be resolved against the runtime theme.
 */
// status.error や text.accent などの意味別の色パスを、実際のテーマの色を表す文字列に変換する。
// 権限モード設定で、コア側が定義した色を実行時のテーマに照らして解決するために使う。
// 【補足】呼び出し元: ui/components/PermissionModeIndicator.tsx、InputPrompt.tsx、ui/hooks/useComposerStatus.ts。
// 例: resolveThemeColor('status.error') → theme.status.error の色文字列。
// 'foo.bar' のように存在しないパスや、'.' を含まない文字列の場合は空文字を返す（例外は投げない）。
// `as [string, string]` は split の結果を 2 要素のタプルとみなす型アサーションで、実行時の検査はしない。
export function resolveThemeColor(path: string): string {
  const [group, key] = path.split('.') as [string, string];
  const section = theme[group as keyof SemanticColors];
  if (section && typeof section === 'object' && key in section) {
    return (section as Record<string, string>)[key] ?? '';
  }
  return '';
}
