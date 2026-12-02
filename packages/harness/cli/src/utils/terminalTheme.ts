/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type TerminalBackgroundColor,
  terminalCapabilityManager,
} from '../ui/utils/terminalCapabilityManager.js';
import {
  themeManager,
  isAutoThemeSetting,
} from '../ui/themes/theme-manager.js';
import type { LoadedSettings } from '../config/settings.js';
import { type Config, coreEvents, runLogger } from '@qwen-code/core';

/**
 * Detects terminal capabilities, loads themes, and sets the active theme.
 * @param config The application config.
 * @param settings The loaded settings.
 * @returns The detected terminal background color.
 */
// 引数：settings：読み込み済みの設定。
export async function setupTerminalAndTheme(
  config: Config,
  settings: LoadedSettings,
): Promise<TerminalBackgroundColor> {
  // Load custom themes before the async terminal probe so startup can overlap
  // terminal capability detection with app initialization without causing
  // validateTheme() to miss user-defined themes.
  // validateTheme() がユーザー定義テーマを見逃さないよう、端末への非同期照会より先にカスタムテーマを読み込む。
  // これにより、端末の機能検出とアプリの初期化を並行して進められる。
  themeManager.loadCustomThemes(settings.merged.ui.customThemes);

  let terminalBackground: TerminalBackgroundColor = undefined;
  if (config.isInteractive() && process.stdin.isTTY) {
    // Windows cmd/PowerShell/ConPTY can deliver terminal probe responses through
    // the same raw-mode stdin path as user input before Ink owns stdin. Avoid
    // startup probes there so the first Enter is never consumed by detection.
    // Windows の cmd/PowerShell/ConPTY では、Ink が標準入力を管理する前に照会応答とユーザー入力が同じ raw モードの入力経路に届くことがある。
    // 最初の Enter を検出が消費しないよう、そこでは起動時に照会しない。
    if (process.platform !== 'win32') {
      // Detect terminal capabilities (Kitty protocol, background color) in parallel.
      // Kitty プロトコルと背景色など、端末の機能を並行して検出する。
      await terminalCapabilityManager.detectCapabilities();
    }
    terminalBackground = terminalCapabilityManager.getTerminalBackgroundColor();
  }

  // Resolving before the first frame is what makes 'auto' correct on startup
  // rather than 60 seconds later. A concrete theme name resolves to itself.
  // 最初のフレームより前に解決し、'auto' を 60 秒後ではなく起動時から正しく反映する。
  // 具体的なテーマ名はそのまま使う。
  const themeSetting = settings.merged.ui.theme;
  const resolvedTheme = themeManager.resolveThemeSetting(
    themeSetting,
    terminalBackground,
    settings.merged.ui.autoThemePair,
  );
  if (!themeManager.setActiveTheme(resolvedTheme)) {
    // If the theme is not found during initial load, log a warning and continue.
    // The useThemeCommand hook in AppContainer.tsx will handle opening the dialog.
    // 初回の読み込みでテーマが見つからなければ、警告を記録して続行する。
    // ダイアログを開く処理は AppContainer.tsx の useThemeCommand フックが担当する。
    runLogger.warn(`Warning: Theme "${resolvedTheme}" not found.`);
  }

  config.setTerminalBackground(terminalBackground);
  themeManager.setTerminalBackground(terminalBackground);

  // Only a theme the user pinned can be "wrong" — auto mode already picked the
  // matching one, and telling users to run /theme to fix something the CLI just
  // handled is pure noise. The mismatch test uses the same hysteresis band the
  // follower switches on, so a warning always implies a fix is available.
  // 自動モードは背景に合わせて選ぶため、不一致になり得るのはユーザーが固定したテーマだけ。
  // CLI が解決済みなのに /theme を勧める必要はない。
  // 不一致の判定と自動追従の切り替えには同じヒステリシスの幅を使い、警告を出したときは実際に修正できるようにする。
  if (!isAutoThemeSetting(themeSetting) && terminalBackground !== undefined) {
    const currentTheme = themeManager.getActiveTheme();
    const backgroundType = themeManager.getMismatchedBackgroundType(
      currentTheme,
      terminalBackground,
    );
    if (backgroundType) {
      coreEvents.emitFeedback(
        'warning',
        `Theme '${currentTheme.name}' (${currentTheme.type}) might look incorrect on your ${backgroundType} terminal background. Type /theme to change theme, or pick 'Auto' to follow your terminal automatically.`,
      );
    }
  }

  return terminalBackground;
}
