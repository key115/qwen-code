/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 読み込み済み設定（LoadedSettings: ユーザー/ワークスペース/システム
// 各スコープの settings.json をマージしたもの。config/settings.ts で定義）を UI 全体へ配る Context。
// - 提供側: ui/startInteractiveUI.tsx（対話 UI 起動時）や components/StandaloneSessionPicker.tsx。
// - 利用側: Footer.tsx、BaseSelectionList.tsx など多数のコンポーネントが useSettings() で参照する。

import React, { useContext } from 'react';
import type { LoadedSettings } from '../../config/settings.js';

export const SettingsContext = React.createContext<LoadedSettings | undefined>(
  undefined,
);

// 【補足】Provider の外で呼ばれた場合は例外を投げる（設定なしで UI が動くことは想定しない）。
// 戻り値の型は推論により LoadedSettings（undefined チェック後なので undefined は除外される）。
export const useSettings = () => {
  const context = useContext(SettingsContext);
  if (context === undefined) {
    throw new Error('useSettings must be used within a SettingsProvider');
  }
  return context;
};
