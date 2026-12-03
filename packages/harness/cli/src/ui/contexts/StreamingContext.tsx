/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { createContext } from 'react';
import type { StreamingState } from '../types.js';

// 【補足】このファイルの役割: モデル応答のストリーミング状態（StreamingState: 待機中・応答受信中・
// 確認待ちなど）を配る Context。スピナー表示や入力欄の有効・無効の切り替えなど、
// 「今モデルが応答中か」で見た目を変えたいコンポーネントが useStreamingContext() で読む。
// 値は AppContainer.tsx 側で StreamingContext.Provider に渡される【推測】。
export const StreamingContext = createContext<StreamingState | undefined>(
  undefined,
);

export const useStreamingContext = (): StreamingState => {
  const context = React.useContext(StreamingContext);
  if (context === undefined) {
    throw new Error(
      'useStreamingContext must be used within a StreamingContextProvider',
    );
  }
  return context;
};
