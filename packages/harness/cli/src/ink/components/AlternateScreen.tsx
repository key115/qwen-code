/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { type ReactNode, useContext, useInsertionEffect, useRef } from 'react';
import instances from '../instances.js';
import {
  DISABLE_MOUSE_TRACKING,
  ENABLE_MOUSE_TRACKING,
  ENTER_ALT_SCREEN,
  EXIT_ALT_SCREEN,
} from '../termio/dec.js';
import StdoutContext from '../compat/StdoutContext.js';
import Box from './Box.js';
import { TerminalSizeContext } from './TerminalSizeContext.js';

/**
 * Run children in the terminal's alternate screen buffer, constrained to
 * the viewport height. While mounted:
 *
 * - Enters the alt screen (DEC 1049), clears it, homes the cursor
 * - Constrains its own height to the terminal row count, so overflow must
 *   be handled via `overflow: scroll` / flexbox (no native scrollback)
 * - Optionally enables SGR mouse tracking (wheel + click/drag)
 *
 * On unmount, disables mouse tracking and exits the alt screen, restoring
 * the main screen's content.
 *
 * Notifies the Ink instance via `setAltScreenActive()` so the renderer
 * keeps the cursor inside the viewport (preventing the cursor-restore LF
 * from scrolling content) and so signal-exit cleanup can exit the alt
 * screen if the component's own unmount doesn't run.
 */
// 子を端末の代替画面バッファーで、表示領域の高さに制限して動かす。
// マウント時に DEC 1049 で切り替え、消去してカーソルを原点に移す。
// 高さは端末の行数に合わせ、端末のスクロール履歴はないため、あふれた分は overflow: scroll やフレックスボックスで処理する。
// 必要に応じてホイール、クリック、ドラッグの SGR マウス追跡を有効にする。
// アンマウントで追跡を止め、主画面に戻して内容を復元する。
// setAltScreenActive() で Ink に通知し、カーソルを範囲内に保って復元時の LF によるスクロールを防ぐ。
// コンポーネントの終了処理が走らなくても signal-exit の後片付けで代替画面を抜けられる。
interface AlternateScreenProps {
  children: ReactNode;
  mouseTracking?: boolean;
}

export function AlternateScreen({
  children,
  mouseTracking = true,
}: AlternateScreenProps) {
  const size = useContext(TerminalSizeContext);
  // Write through the stream Ink renders to. The interactive CLI patches
  // process.stdout.write to keep stray output off the UI, so writing the
  // DEC 1049 switch there drops it: Ink would render alt-screen frames on
  // the main screen.
  // Ink が描画に使うストリームへ書く。
  // 対話 CLI は余計な出力が UI に出ないよう process.stdout.write を差し替えているので、そこに DEC 1049 を書くと切り替えが捨てられ、代替画面向けのフレームを主画面に描いてしまう。
  const { stdout } = useContext(StdoutContext);
  const stdoutRef = useRef(stdout);
  stdoutRef.current = stdout;
  const mouseTrackingRef = useRef(mouseTracking);
  mouseTrackingRef.current = mouseTracking;

  useInsertionEffect(() => {
    const ink = instances.get(process.stdout);
    const stdout = stdoutRef.current;
    const mt = mouseTrackingRef.current;

    // Clear main screen + scrollback BEFORE entering alt screen.
    // iTerm2/Terminal.app show main-screen scrollback when you scroll up
    // while in alt mode — so we must wipe it while still on main screen.
    // Then enter alt screen and clear the alt buffer for a fresh start.
    // 代替画面に移る前に主画面と履歴を消す。
    // iTerm2 と Terminal.app は代替画面でも上にスクロールすると主画面の履歴を見せるため、主画面にいるうちに消す必要がある。
    // その後に代替画面へ切り替え、代替バッファーも空にする。
    stdout.write(
      '\x1B[2J\x1B[3J\x1B[H' +
        ENTER_ALT_SCREEN +
        '\x1B[2J\x1B[H' +
        (mt ? ENABLE_MOUSE_TRACKING : ''),
    );
    ink?.setAltScreenActive(true, mt);

    return () => {
      ink?.setAltScreenActive(false);
      stdout.write((mt ? DISABLE_MOUSE_TRACKING : '') + EXIT_ALT_SCREEN);
    };
  }, []);

  const rows = size?.rows ?? 24;

  return (
    <Box flexDirection="column" height={rows} width="100%" flexShrink={0}>
      {children}
    </Box>
  );
}
