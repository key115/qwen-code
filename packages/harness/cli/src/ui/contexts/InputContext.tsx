/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { PromptStashState } from '../hooks/usePromptStash.js';

// 【補足】このファイルの役割: プロンプト入力欄まわりの状態（入力中テキストのバッファ、過去の送信メッセージ、
// シェルモードかどうか、Esc 案内を出すか、入力欄の幅など）を配る Context の型と読み取りフックを定義する。
// 値を実際に組み立てて Provider に渡すのは同じフォルダーの InputStateProvider.tsx。
// 読み取り側の例: components/toast.ts の getToastMessage() が showEscapePrompt と buffer を参照する。
// stash は入力途中の文章を一時退避する機能（hooks/usePromptStash.ts）の状態。

export interface InputState {
  buffer: TextBuffer;
  userMessages: string[];
  shellModeActive: boolean;
  showEscapePrompt: boolean;
  inputWidth: number;
  suggestionsWidth: number;
  stash: PromptStashState;
}

export const InputContext = createContext<InputState | null>(null);

export const useInputState = () => {
  const context = useContext(InputContext);
  if (!context) {
    throw new Error('useInputState must be used within an InputProvider');
  }
  return context;
};
