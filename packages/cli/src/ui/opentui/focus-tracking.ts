/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Terminal focus tracking for the OpenTUI leg (ink `useFocus` parity).
 *
 * @opentui/core already parses the focus events — its renderer consumes
 * `\x1b[I` / `\x1b[O` as an input handler and re-emits them as `focus` /
 * `blur` — but nothing switches focus reporting on, so a terminal never
 * sends them. This hook owns the `?1004` mode for the OpenTUI leg; ink's
 * `useFocus` writes the same escapes for the ink leg, and only one leg is
 * ever mounted.
 *
 * The keypress re-assertion is ink's tmux workaround: a session that does not
 * forward focus events would otherwise stay blurred forever, so any key means
 * the terminal is focused.
 *
 * 日本語
 * OpenTUI 側の端末フォーカス追跡（ink の `useFocus` と同等）。
 *
 * @opentui/core は既にフォーカスイベントを解析している（レンダラーが `\x1b[I` / `\x1b[O` を
 * 入力ハンドラーとして消費し、`focus` / `blur` として再発行する）が、フォーカス通知を
 * 有効にする処理がどこにも無いため、端末はそれらを送ってこない。このフックが OpenTUI 側の
 * `?1004` モードを担当する。ink 側では ink の `useFocus` が同じエスケープを書き込むが、
 * マウントされるのは常にどちらか一方だけである。
 *
 * キー入力でのフォーカス再設定は ink の tmux 向け回避策: フォーカスイベントを転送しない
 * セッションでは永久に非フォーカス扱いのままになってしまうので、何かキーが押されたら
 * 端末はフォーカスされているとみなす。
 */
// 【補足】このファイルの役割: React フック useTerminalFocus() を提供し、端末ウィンドウが
// フォーカスされているかを boolean で返す。呼び出し元は start-opentui-ui.tsx。
// 戻り値は useAwaySummary() に渡され、離席中の要約（away recap）を出すかの判定に使われる。
// useEffect の戻り値（クリーンアップ関数）でイベント購読解除とフォーカス通知の無効化を行うのは、
// Java の try-finally / close() に相当する React の後始末の仕組み。
import { useEffect, useState } from 'react';
import { useKeyboard, useRenderer } from '@opentui/react';
import { CliRenderEvents } from '@opentui/core';

// 【補足】DEC プライベートモード 1004（フォーカスイベント通知）を有効化/無効化するエスケープシーケンス。
const ENABLE_FOCUS_REPORTING = '\x1b[?1004h';
const DISABLE_FOCUS_REPORTING = '\x1b[?1004l';

export function useTerminalFocus(): boolean {
  const renderer = useRenderer();
  const [isFocused, setIsFocused] = useState(true);

  useEffect(() => {
    const onFocus = (): void => setIsFocused(true);
    const onBlur = (): void => setIsFocused(false);
    renderer.on(CliRenderEvents.FOCUS, onFocus);
    renderer.on(CliRenderEvents.BLUR, onBlur);
    // A write can still throw with isTTY set (ERR_STREAM_DESTROYED during a
    // fast exit); losing focus events is the same degradation ink has.
    // isTTY が設定されていても書き込みが例外を投げることがある（素早い終了中の
    // ERR_STREAM_DESTROYED）。フォーカスイベントが失われるのは ink と同じ程度の劣化で済む。
    try {
      process.stdout.write(ENABLE_FOCUS_REPORTING);
    } catch {
      // No focus reporting on this stream.
      // このストリームではフォーカス通知を使えない。
    }
    return () => {
      renderer.off(CliRenderEvents.FOCUS, onFocus);
      renderer.off(CliRenderEvents.BLUR, onBlur);
      try {
        process.stdout.write(DISABLE_FOCUS_REPORTING);
      } catch {
        // Nothing left to restore.
        // 元に戻すものはもう無い。
      }
    };
  }, [renderer]);

  useKeyboard(() => {
    setIsFocused(true);
  });

  return isFocused;
}
