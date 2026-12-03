/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useLayoutEffect, useMemo } from 'react';
import type { EditorType } from '@qwen-code/core';
import { InputContext, type InputState } from './InputContext.js';
import {
  useTextBuffer,
  type TextBuffer,
} from '../components/shared/text-buffer.js';
import { usePromptStash } from '../hooks/usePromptStash.js';

// 【補足】このファイルの役割: InputContext（InputContext.tsx）に流す値を実際に組み立てる Provider コンポーネント。
// 呼び出し元: ui/AppContainer.tsx が PendingHistoryContext.Provider の内側で `<InputStateProvider ...>` を描画する。
// 入力欄のテキストバッファ（useTextBuffer）と、入力途中の文章の一時退避（usePromptStash）をここで生成し、
// AppContainer から受け取った表示用の値（userMessages、shellModeActive など）と一緒に Context で配る。

/**
 * Must be rendered inside a `UIStateContext.Provider`: the prompt stash reads
 * `isInputActive` and `conversationKey` from UI state.
 */
// UIStateContext.Provider の内側で描画する必要がある。
// プロンプトを退避する処理が UI 状態から isInputActive と conversationKey を読み取るため。
interface InputStateProviderProps {
  children: React.ReactNode;
  userMessages: string[];
  shellModeActive: boolean;
  showEscapePrompt: boolean;
  inputWidth: number;
  suggestionsWidth: number;
  stdin?: NodeJS.ReadStream | null;
  setRawMode?: (mode: boolean) => void;
  getPreferredEditor: () => EditorType | undefined;
  bufferRef: React.MutableRefObject<TextBuffer | null>;
}

export function InputStateProvider({
  children,
  userMessages,
  shellModeActive,
  showEscapePrompt,
  inputWidth,
  suggestionsWidth,
  stdin,
  setRawMode,
  getPreferredEditor,
  bufferRef,
}: InputStateProviderProps): React.JSX.Element {
  // 【補足】入力欄のテキスト・カーソル位置・折り返しなどを管理するバッファを作る。
  // viewport は表示領域（高さ 10 行 × 入力欄の幅）。escapePastedPaths: true は、
  // 貼り付けたファイルパスに含まれる空白などをエスケープする設定【推測】。
  // stdin / setRawMode / getPreferredEditor は、外部エディターで入力を編集する機能に使う。
  const buffer = useTextBuffer({
    initialText: '',
    viewport: { height: 10, width: inputWidth },
    stdin,
    setRawMode,
    escapePastedPaths: true,
    shellModeActive,
    getPreferredEditor,
  });

  // 【補足】AppContainer 側からもバッファに触れるよう、親が渡した ref に最新のバッファを入れる。
  // useLayoutEffect は描画結果が画面に反映される前に同期的に実行されるので、
  // 親がこの ref を読むときに古いバッファを見てしまう時間差を最小にできる。
  useLayoutEffect(() => {
    bufferRef.current = buffer;
  }, [buffer, bufferRef]);

  const stash = usePromptStash({ buffer, bufferRef });

  // 【補足】いずれかの値が変わったときだけ新しい InputState を作る。InputContext を読むコンポーネントの不要な再描画を防ぐ。
  const inputState: InputState = useMemo(
    () => ({
      buffer,
      userMessages,
      shellModeActive,
      showEscapePrompt,
      inputWidth,
      suggestionsWidth,
      stash,
    }),
    [
      buffer,
      userMessages,
      shellModeActive,
      showEscapePrompt,
      inputWidth,
      suggestionsWidth,
      stash,
    ],
  );

  return (
    <InputContext.Provider value={inputState}>{children}</InputContext.Provider>
  );
}
