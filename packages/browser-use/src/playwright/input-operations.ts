/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 座標ベースの入力操作（cua.*: Computer Use Agent 方式。
// スクリーンショット上の x/y を使う）と、DOM スナップショットのノード ID ベースの入力操作
// （dom_cua.*）を Playwright の mouse / keyboard API で実行する。
// 呼び出し元: playwright-runtime.ts のコマンドディスパッチ（メソッド名の接頭辞で振り分け）。
// 引数は schemas.ts で検証済みである前提で、runtime-helpers.ts の numberArg 等で取り出す。
import { platform } from 'node:os';

import { BrowserRuntimeError } from '../core/errors.js';
import type { DispatchResult } from '../core/primitives.js';
import type { SupportedCommand } from '../core/schemas.js';
import {
  clickOptions,
  mouseButton,
  modifiers,
  numberArg,
  pressKeyChord,
  stringArg,
  withModifiers,
} from './runtime-helpers.js';
import type { Args, TabState } from './runtime-state.js';
import { snapshotRefLocator, snapshotTab } from './snapshot.js';

// 【補足】dom_cua.* コマンドの実行。get_visible_dom はスナップショット（snapshot.ts）を返し、
// click / double_click は node_id（スナップショットの ref）から Locator を得て操作する。
// type / keypress は現在のフォーカス位置に入力する（node_id は受け付けない）。
// click の noWaitAfter: true は「クリック後のナビゲーション完了を待たない」指定。
// scroll は node_id があればその要素にマウスを乗せてから、ホイールで x/y だけスクロールする。
export async function executeDomCuaOperation(
  method: SupportedCommand,
  args: Args,
  tab: TabState,
): Promise<DispatchResult> {
  if (method === 'dom_cua.get_visible_dom') return await snapshotTab(tab);
  switch (method) {
    case 'dom_cua.click': {
      const locator = await domCuaLocator(tab, args);
      await locator.click({ ...clickOptions(args), noWaitAfter: true });
      return null;
    }
    case 'dom_cua.double_click': {
      const locator = await domCuaLocator(tab, args);
      await locator.dblclick(clickOptions(args));
      return null;
    }
    case 'dom_cua.type':
      await tab.page.keyboard.insertText(stringArg(args, 'text'));
      return null;
    case 'dom_cua.keypress':
      await pressKeyChord(tab.page, args.keys);
      return null;
    case 'dom_cua.scroll': {
      if (typeof args.node_id === 'string') {
        const locator = await domCuaLocator(tab, args);
        await locator.hover();
      }
      await tab.page.mouse.wheel(numberArg(args, 'x'), numberArg(args, 'y'));
      return null;
    }
    default:
      throw new BrowserRuntimeError(
        'UNKNOWN_METHOD',
        `Unknown DOM CUA method: ${method}`,
      );
  }
}

// 【補足】cua.* コマンドの実行。座標はビューポートの CSS ピクセル。
// click の button は 1=左, 2=中, 3=右（Playwright の mouse.click で処理）、
// 4=戻る, 5=進む（Playwright が対応しないため dispatchAuxiliaryClick で CDP を直接使う）。
// withModifiers は修飾キー（Shift 等）を押したまま操作するためのヘルパー（runtime-helpers.ts）。
export async function executeCuaOperation(
  method: SupportedCommand,
  args: Args,
  tab: TabState,
): Promise<null> {
  const page = tab.page;
  switch (method) {
    case 'cua.click': {
      const button = args.button === undefined ? 1 : numberArg(args, 'button');
      if (button <= 3) {
        await withModifiers(page, args.keypress, async () => {
          await page.mouse.click(numberArg(args, 'x'), numberArg(args, 'y'), {
            button: mouseButton(button),
          });
        });
      } else {
        await dispatchAuxiliaryClick(page, args, button);
      }
      return null;
    }
    case 'cua.double_click':
      await withModifiers(page, args.keypress, async () => {
        await page.mouse.dblclick(numberArg(args, 'x'), numberArg(args, 'y'));
      });
      return null;
    case 'cua.drag': {
      const path = args.path as Array<{ x: number; y: number }>;
      await withModifiers(page, args.keys, async () => {
        await page.mouse.move(path[0]?.x ?? 0, path[0]?.y ?? 0);
        await page.mouse.down();
        try {
          for (const point of path.slice(1))
            await page.mouse.move(point.x, point.y);
        } finally {
          // A held button corrupts every later input on the tab; the
          // guarded release must not mask the gesture's own failure.
          // ボタンを押したままだとそのタブでの以後の入力がすべておかしくなる。ただし保護付きの
          // ボタン解放（失敗は握りつぶす）が、ドラッグ自体の失敗を覆い隠してはならない。
          await page.mouse.up().catch(() => undefined);
        }
      });
      return null;
    }
    case 'cua.keypress':
      await pressKeyChord(page, args.keys);
      return null;
    case 'cua.move':
      await withModifiers(page, args.keys, async () => {
        await page.mouse.move(numberArg(args, 'x'), numberArg(args, 'y'));
      });
      return null;
    case 'cua.scroll':
      await withModifiers(page, args.keypress, async () => {
        await page.mouse.move(numberArg(args, 'x'), numberArg(args, 'y'));
        await page.mouse.wheel(
          numberArg(args, 'scrollX'),
          numberArg(args, 'scrollY'),
        );
      });
      return null;
    case 'cua.type':
      await page.keyboard.insertText(stringArg(args, 'text'));
      return null;
    default:
      throw new BrowserRuntimeError(
        'UNKNOWN_METHOD',
        `Unknown CUA method: ${method}`,
      );
  }
}

async function domCuaLocator(tab: TabState, args: Args) {
  return await snapshotRefLocator(tab, stringArg(args, 'node_id'));
}

// 【補足】マウスの「戻る」(4) /「進む」(5) ボタンのクリックを CDP（Chrome DevTools Protocol）の
// Input.dispatchMouseEvent で直接送る。buttons はビットマスク（8=back, 16=forward）、
// modifiers は CDP の修飾キービット（Alt=1, Ctrl=2, Meta=4, Shift=8）。ControlOrMeta は
// macOS なら Meta、それ以外は Control として扱う。finally で押した修飾キーを逆順に離し、
// 一時的な CDP セッションを切り離す（失敗しても無視して後片付けを続ける）。
async function dispatchAuxiliaryClick(
  page: TabState['page'],
  args: Args,
  buttonNumber: number,
): Promise<void> {
  const button = buttonNumber === 4 ? 'back' : 'forward';
  const buttons = buttonNumber === 4 ? 8 : 16;
  const x = numberArg(args, 'x');
  const y = numberArg(args, 'y');
  const held = modifiers(args.keypress);
  const modifierMask = held.reduce((mask, key) => {
    switch (key) {
      case 'Alt':
        return mask | 1;
      case 'Control':
        return mask | 2;
      case 'Meta':
        return mask | 4;
      case 'ControlOrMeta':
        return mask | (platform() === 'darwin' ? 4 : 2);
      case 'Shift':
        return mask | 8;
      default:
        return mask;
    }
  }, 0);
  const session = await page.context().newCDPSession(page);
  try {
    for (const key of held) await page.keyboard.down(key);
    // The CDP button events bypass Playwright's cursor tracking; a later
    // wheel without a target must land where this click did.
    // CDP のボタンイベントは Playwright のカーソル位置追跡を経由しない。対象指定のない後続の
    // ホイール操作がこのクリック位置で起きるよう、先に Playwright 側でもマウスを移動しておく。
    await page.mouse.move(x, y);
    await session.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      buttons,
      clickCount: 1,
      modifiers: modifierMask,
    });
    await session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      buttons: 0,
      clickCount: 1,
      modifiers: modifierMask,
    });
  } finally {
    for (const key of [...held].reverse())
      await page.keyboard.up(key).catch(() => undefined);
    await session.detach().catch(() => undefined);
  }
}
