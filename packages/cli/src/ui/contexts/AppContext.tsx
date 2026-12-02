/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アプリ全体の静的な情報（CLI のバージョン、起動時の警告メッセージ一覧）を
// 子孫コンポーネントに配る React Context と、それを取り出すフック useAppContext() を定義する。
// - 値は ui/AppContainer.tsx で AppContext.Provider に設定される。
// - components/MainContent.tsx や components/Notifications.tsx などが useAppContext() で参照する。
import { createContext, useContext } from 'react';

// 【補足】version は表示用の CLI バージョン、startupWarnings は起動時に表示する警告文の配列。
export interface AppState {
  version: string;
  startupWarnings: string[];
}

export const AppContext = createContext<AppState | null>(null);

// 【補足】プロバイダーの外で呼ばれた（context が null）場合は、設定漏れに気づけるよう例外を投げる。
export const useAppContext = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
};
