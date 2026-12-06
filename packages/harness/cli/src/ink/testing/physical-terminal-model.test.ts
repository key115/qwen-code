/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import {
  getClearTerminalSequence,
  getEraseViewportSequence,
} from '../clearTerminal.js';
import {
  CURSOR_HOME,
  cursorPosition,
  cursorDown,
  ERASE_LINE,
  ERASE_SCREEN,
  eraseToEndOfScreen,
} from '../termio/csi.js';
import { RESTORE_CURSOR, SAVE_CURSOR } from '../termio/esc.js';
import { PhysicalTerminalModel } from './physical-terminal-model.js';

// 【補足】このファイルの役割: testing/physical-terminal-model.ts の PhysicalTerminalModel（テスト専用の簡易端末モデル）
// 自体のテスト。このモデルは log-update.test.ts / ink.test.ts などで「実際の端末に出力を流したらどうなるか」を
// 確かめるのに使われるため、モデルが実端末と違う振る舞いをすると他のテストの信頼性が崩れる。
// スクロール履歴の各行に ID を振り、ユーザーが履歴をスクロールして見ている先頭行（viewedTopIdentity）も追跡できるのが特徴。

// 【補足】幅 12・高さ 3 の端末に 4 行を書き、1 行（history-1）がスクロール履歴に押し出された状態を作る。
function createTerminalWithScrollback(): PhysicalTerminalModel {
  const terminal = new PhysicalTerminalModel(12, 3);
  terminal.write('history-1\r\nhistory-2\r\nvisible-1\r\nvisible-2');
  return terminal;
}

describe('PhysicalTerminalModel', () => {
  // 【補足】最下行で改行（LF）すると、最上行が履歴に 1 行送られ、表示中の行は残りの 3 行になる。
  it('models LF at the bottom as a new native scrollback row', () => {
    const terminal = createTerminalWithScrollback();

    expect(terminal.scrollbackRowIds).toHaveLength(1);
    expect(terminal.activeLines).toEqual([
      'history-2',
      'visible-1',
      'visible-2',
    ]);
  });

  // 【補足】ユーザーが履歴の先頭までスクロールして見ている状態で、見える範囲だけを消すシーケンスを流しても、
  // 履歴の行 ID もユーザーが見ている行も変わらず、表示中の行だけが空になりカーソルが左上に戻る。
  it('keeps scrollback and the user viewport identity during viewport erase', () => {
    const terminal = createTerminalWithScrollback();
    terminal.scrollViewportToScrollbackRow(0);
    const scrollbackIds = terminal.scrollbackRowIds;
    const viewedTopIdentity = terminal.viewedTopIdentity;

    terminal.write(getEraseViewportSequence(terminal.rows));

    expect(terminal.scrollbackRowIds).toEqual(scrollbackIds);
    expect(terminal.viewedTopIdentity).toBe(viewedTopIdentity);
    expect(terminal.activeLines).toEqual(['', '', '']);
    expect(terminal.cursor).toEqual({ x: 0, y: 0 });
  });

  // 【補足】CSI 2J（画面消去）は表示中の画面だけを消し履歴は残す。CSI 3J を含む全消去シーケンスは履歴も消し、
  // ユーザーが見ていた行も失われる（実端末の挙動に合わせたモデル化）。
  it('models CSI 2J as screen-only and CSI 3J as destructive', () => {
    const terminal = createTerminalWithScrollback();
    terminal.scrollViewportToScrollbackRow(0);
    const viewedTopIdentity = terminal.viewedTopIdentity;

    terminal.write(ERASE_SCREEN + CURSOR_HOME);
    expect(terminal.scrollbackRowIds).toHaveLength(1);
    expect(terminal.viewedTopIdentity).toBe(viewedTopIdentity);

    terminal.write(getClearTerminalSequence());
    expect(terminal.scrollbackRowIds).toEqual([]);
    expect(terminal.viewedTopIdentity).not.toBe(viewedTopIdentity);
  });

  // 【補足】カーソル保存（SAVE_CURSOR）→ 別位置に書く → 復元（RESTORE_CURSOR）→ 画面末尾まで消去、の流れで、
  // 復元したカーソル位置より後ろだけが消えることを確認する（ink.tsx の起動処理が使う手順）。
  it('restores the cursor and erases only from it to the screen end', () => {
    const terminal = new PhysicalTerminalModel(12, 3);
    terminal.write(
      '$ qwen' +
        SAVE_CURSOR +
        cursorPosition(3, 1) +
        'stale' +
        RESTORE_CURSOR +
        eraseToEndOfScreen(),
    );

    expect(terminal.activeLines).toEqual(['$ qwen', '', '']);
    expect(terminal.cursor).toEqual({ x: 6, y: 0 });
  });

  // 【補足】カーソルの下移動（CSI B）は最下行で止まり、改行と違って履歴を増やさない。
  it('clamps cursor-down at the bottom without creating scrollback', () => {
    const terminal = new PhysicalTerminalModel(8, 2);
    terminal.write(cursorDown(20));
    const scrollbackIds = terminal.scrollbackRowIds;

    terminal.write(cursorDown(1));

    expect(terminal.cursor).toEqual({ x: 0, y: 1 });
    expect(terminal.scrollbackRowIds).toEqual(scrollbackIds);
  });

  // 【補足】背景色付きのセルは activeBackgroundMask で '#' として表される。行消去すると、その時点の装飾
  // （ここではリセット済みの既定の背景）で消されるので '#' が無くなる。
  it('tracks background cells and clears them with the active rendition', () => {
    const terminal = new PhysicalTerminalModel(6, 2);
    terminal.write('\x1b[48;2;52;56;58m  \x1b[0m');

    expect(terminal.activeBackgroundMask).toEqual(['##', '']);

    terminal.write(CURSOR_HOME + ERASE_LINE);

    expect(terminal.activeBackgroundMask).toEqual(['', '']);
  });

  // 【補足】全角文字（你）は 2 列を占める。幅 4 の端末では 'ab你' で 1 行が埋まり、'X' は次の行に折り返される。
  it('advances by terminal columns for wide characters', () => {
    const terminal = new PhysicalTerminalModel(4, 2);

    terminal.write('ab你X');

    expect(terminal.activeLines).toEqual(['ab你', 'X']);
    expect(terminal.cursor).toEqual({ x: 1, y: 1 });
  });
});
