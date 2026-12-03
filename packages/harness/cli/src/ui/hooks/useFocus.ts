/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末ウィンドウがフォーカスされているか（ユーザーが今この端末を見ているか）を追跡するフック。
// 端末の「フォーカス通知（focus reporting）」機能を有効にすると、フォーカスの出入りで
// ESC [ I / ESC [ O という制御シーケンスが標準入力に届くので、それを監視する。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useFocus()。
// isFocused は、非フォーカス時の通知（ベル・デスクトップ通知など）の判断に使われる【推測】。

import { useStdin, useStdout } from 'ink';
import { useCallback, useEffect, useState } from 'react';
import { useKeypressContext } from '../contexts/KeypressContext.js';

// ANSI escape codes to enable/disable terminal focus reporting
// 端末のフォーカス通知を有効化または無効化する ANSI エスケープコード。
export const ENABLE_FOCUS_REPORTING = '\x1b[?1004h';
export const DISABLE_FOCUS_REPORTING = '\x1b[?1004l';

// ANSI escape codes for focus events
// フォーカスイベントを表す ANSI エスケープコード。
export const FOCUS_IN = '\x1b[I';
export const FOCUS_OUT = '\x1b[O';

export const useFocus = (): {
  isFocused: boolean;
  hasReceivedFocusEvent: boolean;
} => {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  // 【補足】初期値は「フォーカスあり」。フォーカス通知に対応しない端末もあるため、
  // hasReceivedFocusEvent で「一度でも本物の通知を受け取ったか」を別に持ち、isFocused を信用してよいか判断できるようにしている。
  const [isFocused, setIsFocused] = useState(true);
  const [hasReceivedFocusEvent, setHasReceivedFocusEvent] = useState(false);

  useEffect(() => {
    // 【補足】1 回の data に複数のシーケンスが含まれることがあるため、最後に出現した方（lastIndexOf が大きい方）を最新状態とみなす。
    // どちらも含まれない通常のキー入力では両方 -1 になり、状態は変えない。
    const handleData = (data: Buffer) => {
      const sequence = data.toString();
      const lastFocusIn = sequence.lastIndexOf(FOCUS_IN);
      const lastFocusOut = sequence.lastIndexOf(FOCUS_OUT);

      if (lastFocusIn > lastFocusOut) {
        setHasReceivedFocusEvent(true);
        setIsFocused(true);
      } else if (lastFocusOut > lastFocusIn) {
        setHasReceivedFocusEvent(true);
        setIsFocused(false);
      }
    };

    // Enable focus reporting
    // フォーカス通知を有効にする。
    stdout?.write(ENABLE_FOCUS_REPORTING);
    stdin?.on('data', handleData);

    return () => {
      // Disable focus reporting on cleanup
      // 終了処理でフォーカス通知を無効にする。
      stdout?.write(DISABLE_FOCUS_REPORTING);
      stdin?.removeListener('data', handleData);
    };
  }, [stdin, stdout]);

  const { registerOnAnyKeypress, unregisterOnAnyKeypress } =
    useKeypressContext();

  // 【補足】KeypressContext に「どのキーでも呼ばれる」リスナーとして登録し、フォーカス外判定の誤りを補正する。
  const handleAnyKeypress = useCallback(() => {
    if (!isFocused) {
      // If the user has typed a key, they cannot possibly be focused out.
      // This is a workaround for some tmux use cases. It is still useful to
      // listen for the true FOCUS_IN event as that will update the focus
      // state earlier than waiting for a keypress.
      // キー入力があれば、端末には必ずフォーカスがある。
      // 一部の tmux 利用時の問題を回避する処理。
      // 実際の FOCUS_IN イベントも監視すれば、キー入力を待つより早くフォーカス状態を更新できる。
      setIsFocused(true);
    }
  }, [isFocused]);

  useEffect(() => {
    registerOnAnyKeypress(handleAnyKeypress);
    return () => {
      unregisterOnAnyKeypress(handleAnyKeypress);
    };
  }, [handleAnyKeypress, registerOnAnyKeypress, unregisterOnAnyKeypress]);

  return {
    isFocused,
    hasReceivedFocusEvent,
  };
};
