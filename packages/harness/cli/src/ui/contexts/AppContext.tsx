/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';

// 【補足】このファイルの役割: アプリ全体で共有する最小限の情報（現在はバージョン文字列だけ）を配る Context。
// 【補足】React の Context（コンテキスト）は、親コンポーネントで Provider に渡した値を、
// 何階層も下の子孫コンポーネントから props のバケツリレー無しで読めるようにする仕組み。
// Java でいえば「描画ツリーの範囲だけで有効な DI コンテナ／ThreadLocal」に近いイメージ。
// 子孫コンポーネントは useAppContext() で読む。

export interface AppState {
  version: string;
}

export const AppContext = createContext<AppState | null>(null);

// 【補足】Provider の外で呼ぶと null が返るため、それを「使い方の誤り」として例外にするカスタムフック。
// 呼び出し側は null チェック不要で AppState を受け取れる（このフォルダーの Context で共通のパターン）。
export const useAppContext = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
};
