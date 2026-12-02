/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末ウィンドウにフォーカスがあるかどうかを追跡するフック。
// 端末のフォーカス通知モード（DEC private mode 1004）を有効にすると、フォーカスの出入りで
// 端末が ESC [ I / ESC [ O を stdin に送ってくるので、それを読み取って isFocused を更新する。
// 主な呼び出し元: ui/AppContainer.tsx（非フォーカス時の通知などに利用）、ui/contexts/KeypressContext.tsx
// （FOCUS_IN/FOCUS_OUT 定数をキー入力として扱わないために参照）。OpenTUI 版の ui/opentui/focus-tracking.ts は
// 同じエスケープシーケンスを独自に定義している。
// ink の useStdin / useStdout は Ink（React で CLI を描画するライブラリ）が管理する入出力ストリームを返す。
import { useStdin, useStdout } from 'ink';
import { useEffect, useState } from 'react';
import { useKeypress } from './useKeypress.js';

// ANSI escape codes to enable/disable terminal focus reporting
//
// 日本語
// 端末のフォーカス通知を有効化または無効化する ANSI エスケープコード。
export const ENABLE_FOCUS_REPORTING = '\x1b[?1004h';
export const DISABLE_FOCUS_REPORTING = '\x1b[?1004l';

// ANSI escape codes for focus events
//
// 日本語
// フォーカスイベントを表す ANSI エスケープコード。
export const FOCUS_IN = '\x1b[I';
export const FOCUS_OUT = '\x1b[O';

export const useFocus = () => {
  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const [isFocused, setIsFocused] = useState(true);

  useEffect(() => {
    // 【補足】1 回の data イベントに複数のシーケンスが含まれ得るので、最後に現れた方（lastIndexOf が大きい方）を採用する。
    const handleData = (data: Buffer) => {
      const sequence = data.toString();
      const lastFocusIn = sequence.lastIndexOf(FOCUS_IN);
      const lastFocusOut = sequence.lastIndexOf(FOCUS_OUT);

      if (lastFocusIn > lastFocusOut) {
        setIsFocused(true);
      } else if (lastFocusOut > lastFocusIn) {
        setIsFocused(false);
      }
    };

    // Enable focus reporting
    // フォーカス通知を有効にする。
    stdout?.write(ENABLE_FOCUS_REPORTING);
    stdin?.on('data', handleData);

    return () => {
      // Disable focus reporting on cleanup
      //
      // 日本語
      // 終了処理でフォーカス通知を無効にする。
      stdout?.write(DISABLE_FOCUS_REPORTING);
      stdin?.removeListener('data', handleData);
    };
  }, [stdin, stdout]);

  useKeypress(
    (_) => {
      if (!isFocused) {
        // If the user has typed a key, and we cannot possibly be focused out.
        // This is a workaround for some tmux use cases. It is still useful to
        // listen for the true FOCUS_IN event as well as that will update the
        // focus state earlier than waiting for a keypress.
        //
        // 日本語
        // ユーザーがキーを入力したのなら、フォーカスが外れているはずはない。
        // これは一部の tmux 利用時の回避策（FOCUS_IN が届かないことがある）である。
        // それでも本来の FOCUS_IN イベントを監視する価値はあり、キー入力を待つより早くフォーカス状態を更新できる。
        setIsFocused(true);
      }
    },
    { isActive: true },
  );

  return isFocused;
};
