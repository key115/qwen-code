/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末ウィンドウ（CLI アプリ全体）がフォーカスを持っているかを共有する Context。
// - 提供側: ui/AppContainer.tsx が useFocus()（端末のフォーカスイベント検知）の結果を
//   <ShellFocusContext.Provider value={isFocused}> で配る。
// - 利用側: components/InputPrompt.tsx がフォーカス中のみカーソルを表示し、枠線をフォーカス色にし、
//   フォローアップ提案を有効にする。
// 既定値は true（Provider が無い環境ではフォーカスありとみなす）。

import { createContext, useContext } from 'react';

export const ShellFocusContext = createContext<boolean>(true);

export const useShellFocusState = () => useContext(ShellFocusContext);
