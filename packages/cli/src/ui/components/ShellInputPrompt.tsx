/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type React from 'react';
import { useKeypress } from '../hooks/useKeypress.js';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { keyToAnsi, type Key } from '../hooks/keyToAnsi.js';
import { keyMatchers, Command } from '../keyMatchers.js';

// 【補足】このファイルの役割: シェルツール実行中の対話型プロセス（PTY: 疑似端末）へ、
// ユーザーのキー入力をそのまま転送する「見えない」入力コンポーネント（描画は null）。
// packages/cli/src/ui/components/messages/ToolMessage.tsx から、実行中のシェルにフォーカスが
// ある場合に配置される。キーは keyToAnsi() で ANSI エスケープシーケンスに変換され、
// core の ShellExecutionService.writeToPty() 経由で子プロセスの標準入力へ書き込まれる。

// 【補足】activeShellPtyId: 入力先 PTY の ID（実行中シェルが無ければ null）。
// focus: シェルに入力フォーカスがあるか（省略時 true）。false の間はキーを横取りしない。
export interface ShellInputPromptProps {
  activeShellPtyId: number | null;
  focus?: boolean;
}

export const ShellInputPrompt: React.FC<ShellInputPromptProps> = ({
  activeShellPtyId,
  focus = true,
}) => {
  const handleShellInputSubmit = useCallback(
    (input: string) => {
      if (activeShellPtyId) {
        ShellExecutionService.writeToPty(activeShellPtyId, input);
      }
    },
    [activeShellPtyId],
  );

  const handleInput = useCallback(
    (key: Key) => {
      if (!focus || !activeShellPtyId || keyMatchers[Command.QUIT](key)) {
        return;
      }
      // Don't forward Ctrl+F to the PTY — it's used to toggle shell focus.
      // Without this, the raw ^F control character gets written to the shell.
      // Ctrl+F はシェルへのフォーカス切り替えに使うので PTY へ転送しない。
      // これが無いと、生の ^F 制御文字がシェルに書き込まれてしまう。
      if (keyMatchers[Command.TOGGLE_SHELL_INPUT_FOCUS](key)) {
        return;
      }
      // 【補足】Ctrl+Shift+↑/↓ は PTY へ送らず、表示中の端末出力のスクロールに使う。
      if (key.ctrl && key.shift && key.name === 'up') {
        ShellExecutionService.scrollPty(activeShellPtyId, -1);
        return;
      }

      if (key.ctrl && key.shift && key.name === 'down') {
        ShellExecutionService.scrollPty(activeShellPtyId, 1);
        return;
      }

      const ansiSequence = keyToAnsi(key);
      if (ansiSequence) {
        handleShellInputSubmit(ansiSequence);
      }
    },
    [focus, handleShellInputSubmit, activeShellPtyId],
  );

  // 【補足】useKeypress はグローバルなキー入力イベントを購読するフック。isActive が false の間は
  // ハンドラーが呼ばれないので、フォーカスが入力欄側にあるときはキーを奪わない。
  useKeypress(handleInput, { isActive: focus });

  return null;
};
