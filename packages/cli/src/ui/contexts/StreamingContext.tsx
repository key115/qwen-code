/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM 応答のストリーミング状態（StreamingState: Idle / Responding /
// WaitingForConfirmation。ui/types.ts で定義）を UI ツリーに配る Context。
// - 提供側: ui/App.tsx が uiState.streamingState をメイン画面に配る。
//   components/agent-view/AgentComposer.tsx はサブエージェントのタブ用にローカルな Provider で上書きする。
// - 利用側: LoadingIndicator.tsx / RespondingSpinner.tsx（スピナー表示）、ShowMoreLines.tsx など。

import React, { createContext } from 'react';
import type { StreamingState } from '../types.js';

export const StreamingContext = createContext<StreamingState | undefined>(
  undefined,
);

// 【補足】Provider の外で呼ばれた場合は例外を投げる（状態不明のまま描画させないため）。
export const useStreamingContext = (): StreamingState => {
  const context = React.useContext(StreamingContext);
  if (context === undefined) {
    throw new Error(
      'useStreamingContext must be used within a StreamingContextProvider',
    );
  }
  return context;
};
