// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ContentMouseController.tsx（VP モードでのリンククリックと右クリックメニューを
// 扱う描画なしコンポーネント）のテスト。実際の端末を使わず、以下をモックして振る舞いだけを検証する:
// - useMouseEvents: 登録されたマウスハンドラーを取り出し、テストから直接マウスイベントを送り込む
// - getScreenBuffer: 画面に描画されたセル（文字と OSC 8 ハイパーリンク）を、テストで組み立てたフレームで差し替える
// - openBrowserSecurely / copyToClipboard: ブラウザ起動やクリップボード書き込みを呼ばれたかどうかだけ記録する
// - useStdout / useTerminalSize: 端末サイズを固定値（変更も可）にする
// フェイクタイマー（vi.useFakeTimers）で、ダブルクリック判定の待ち時間（MULTI_CLICK_MS）を一瞬で進める。

import { act, cleanup, render } from '@testing-library/react';
import type { ReadonlyFrame } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import type { MouseEvent } from '../utils/mouse.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { openBrowserSecurely } from '@qwen-code/qwen-code-core';
import {
  getScreenBuffer,
  type ScreenBuffer,
} from '../selection/screen-buffer.js';
import { MULTI_CLICK_MS } from '../selection/use-text-selection.js';
import { ContentMouseController } from './ContentMouseController.js';
import { ContextMenuProvider, useContextMenu } from './ContextMenuContext.js';

// 【補足】vi.mock のファクトリーから参照する値は vi.hoisted() で作る（vi.mock はファイル先頭に巻き上げられるため）。
// stdout/size は端末サイズ、warn はデバッグロガーの warn を記録するモック。
const mocks = vi.hoisted(() => ({
  stdout: { rows: 24 },
  warn: vi.fn(),
  size: { columns: 80, rows: 24 },
}));

vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({ stdout: mocks.stdout }),
  };
});

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => ({ warn: mocks.warn }),
    openBrowserSecurely: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('../hooks/useMouseEvents.js', () => ({ useMouseEvents: vi.fn() }));
vi.mock('../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => mocks.size,
}));
vi.mock('../utils/commandUtils.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../selection/screen-buffer.js', () => ({
  getScreenBuffer: vi.fn(),
}));

// 【補足】テストで使うリンク先 URL。
const LINK_URL = 'https://example.com/';

// 【補足】Ink の合成フレームの 1 セル分のデータを作る。osc8Url を渡すと、OSC 8 エスケープシーケンス
// （端末でクリック可能なハイパーリンクを表す `ESC ] 8 ;; URL BEL`）のスタイル付きセルになる。
function makeCell(
  value: string,
  osc8Url?: string,
): ReadonlyFrame['cells'][number][number] {
  return {
    type: 'char',
    value,
    fullWidth: false,
    styles: osc8Url
      ? [
          {
            type: 'ansi',
            code: `\x1b]8;;${osc8Url}\x07`,
            endCode: '\x1b]8;;\x07',
          },
        ]
      : [],
    selectable: true,
    flowId: 1,
  };
}

/** Frame: row 0 = "link here", the word "link" (cols 0-3) is hyperlinked. （フレーム: 行 0 は「link here」で、単語「link」（列 0〜3）にハイパーリンクが付いている） */
function makeLinkFrame(): ReadonlyFrame {
  const text = 'link here';
  return {
    width: text.length,
    height: 1,
    cells: [
      [...text].map((ch, i) => makeCell(ch, i < 4 ? LINK_URL : undefined)),
    ],
    boundaries: [Array.from({ length: text.length }, () => null)],
  } as unknown as ReadonlyFrame;
}

/** Wide variant: the link sits at the left edge, plain cells beyond the
 * menu box's reach (used to hit the outside-press dismissal path).
 *
 * 日本語
 * 幅の広い版: リンクは左端にあり、その先はメニュー箱が届かない普通のセルが続く
 * （メニューの外側を押して閉じる処理を通すために使う）。 */
function makeWideLinkFrame(): ReadonlyFrame {
  const text = 'link' + ' '.repeat(26);
  return {
    width: text.length,
    height: 1,
    cells: [
      [...text].map((ch, i) => makeCell(ch, i < 4 ? LINK_URL : undefined)),
    ],
    boundaries: [Array.from({ length: text.length }, () => null)],
  } as unknown as ReadonlyFrame;
}

// 【補足】マウスイベントを作るヘルパー。col/row は端末座標（1 始まり）。name が right で始まれば右ボタン。
const makeEvent = (
  name: MouseEvent['name'],
  col: number,
  row = 1,
): MouseEvent => ({
  name,
  col,
  row,
  shift: false,
  meta: false,
  ctrl: false,
  button: name.startsWith('right') ? 'right' : 'left',
});

describe('ContentMouseController', () => {
  let frame: ReadonlyFrame;
  let viewportRect: { x: number; y: number; width: number; height: number };

  // 【補足】各テストの前にモックとフレームを初期状態に戻し、フェイクタイマーを有効にする。
  // getScreenBuffer() は getter で現在の frame 変数を返すので、テスト中に frame を差し替えると即座に反映される。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.size = { columns: 80, rows: 24 };
    frame = makeLinkFrame();
    viewportRect = { x: 0, y: 0, width: frame.width, height: 1 };
    vi.mocked(copyToClipboard).mockResolvedValue(undefined);
    vi.mocked(getScreenBuffer).mockReturnValue({
      get frame() {
        return frame;
      },
      get dimensions() {
        return { width: frame.width, height: frame.height };
      },
      setSelection: vi.fn(),
      subscribe: () => vi.fn(),
    } as unknown as ScreenBuffer);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // 【補足】mount() の戻り値。fire でマウスイベントを送り、getMenu / getSelectedIndex でメニュー状態を覗く。
  interface Mounted {
    fire: (event: MouseEvent) => void;
    getMenu: () => ReturnType<typeof useContextMenu>['menu'];
    getSelectedIndex: () => number;
  }

  // 【補足】テスト対象を ContextMenuProvider の中に描画する。MenuProbe は描画せずに useContextMenu() の値を
  // 外側の変数に書き出すだけの「覗き見用」コンポーネント。selectionRange を渡すとテキスト選択中の状態を再現できる。
  function mount(
    selectionRange?: {
      sx: number;
      sy: number;
      ex: number;
      ey: number;
    },
    options: { hitTestScrollbar?: () => boolean } = {},
  ): Mounted {
    let latestMenu: Mounted['getMenu'] extends () => infer R ? R : never = null;
    let latestSelectedIndex = 0;
    const MenuProbe = () => {
      const menuContext = useContextMenu();
      latestMenu = menuContext.menu;
      latestSelectedIndex = menuContext.selectedIndex;
      return null;
    };
    const selectionQueryRef = {
      current: selectionRange ? { getRange: () => selectionRange } : null,
    };
    render(
      <ContextMenuProvider>
        <ContentMouseController
          isActive
          getViewportRect={() => viewportRect}
          hitTestScrollbar={options.hitTestScrollbar ?? (() => false)}
          selectionQueryRef={selectionQueryRef}
        />
        <MenuProbe />
      </ContextMenuProvider>,
    );
    return {
      // Always dispatch through the handler from the LATEST render so the
      // closure sees current menu state (useMouseEvents is re-invoked with a
      // fresh handler each render).
      //
      // 日本語
      // 常に「最新の描画」で登録されたハンドラー経由でイベントを送る。そうすればクロージャーが現在の
      // メニュー状態を参照できる（useMouseEvents は描画のたびに新しいハンドラーで呼び直される）。
      // 【補足】useMouseEvents はモックなので、mock.calls.at(-1)![0] で最後の呼び出しの第 1 引数（ハンドラー）を取り出している。
      fire: (event) =>
        act(() => {
          const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
          handler(event);
        }),
      getMenu: () => latestMenu,
      getSelectedIndex: () => latestSelectedIndex,
    };
  }

  /** Advance past the multi-click window (fake timers). （マルチクリック判定の待ち時間をフェイクタイマーで経過させる） */
  const runOutWindow = () =>
    act(() => {
      vi.advanceTimersByTime(MULTI_CLICK_MS);
    });

  // 【補足】左クリックでリンクを開く動作のテスト。ダブルクリック（単語選択）と区別するため、
  // 離してから MULTI_CLICK_MS 経過するまで「開く」を保留する。ドラッグ・スクロール・連続クリックでは開かない。
  describe('single click opens links', () => {
    it('opens the URL under the pointer on press+release in the same cell', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      runOutWindow();
      expect(openBrowserSecurely).toHaveBeenCalledWith(LINK_URL);
    });

    it('opens only after the multi-click window has elapsed', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      expect(openBrowserSecurely).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(MULTI_CLICK_MS - 1);
      });
      expect(openBrowserSecurely).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(openBrowserSecurely).toHaveBeenCalledTimes(1);
    });

    it('does not open when release lands on a different cell (drag)', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('move', 3, 1));
      fire(makeEvent('left-release', 3, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    it('does not open when a drag returns to the starting cell', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('move', 3, 1));
      fire(makeEvent('move', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    it('does not open when a scroll invalidates the press anchor', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('scroll-down', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    it('does not open on plain cells', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 7, 1));
      fire(makeEvent('left-release', 7, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    it('does not open when the click completes a double-click chain', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    it('a follow-up press inside the window cancels the pending open', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      // 窗口内的再次按下可能是双击的起始，必须取消挂起的打开。
      // （上の中国語コメントの訳）ウィンドウ内での 2 回目の押下はダブルクリックの始まりかもしれないので、保留中の「開く」を取り消さなければならない。
      fire(makeEvent('left-press', 7, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    it('a scroll after release cancels the pending open', () => {
      const { fire } = mount();
      fire(makeEvent('left-press', 2, 1));
      fire(makeEvent('left-release', 2, 1));
      fire(makeEvent('scroll-down', 2, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });

    // 【補足】ブラウザ起動が失敗（不正な URL など）したら、URL をクリップボードにコピーして警告を出すこと。
    it('falls back to clipboard when the launcher rejects a crafted http(s) URL', async () => {
      vi.mocked(openBrowserSecurely).mockRejectedValueOnce(
        new Error('Invalid URL: https://'),
      );
      frame = {
        ...frame,
        cells: [[...'link'].map(() => makeCell('l', 'https://'))],
      } as unknown as ReadonlyFrame;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { fire } = mount();
      fire(makeEvent('left-press', 1, 1));
      fire(makeEvent('left-release', 1, 1));
      runOutWindow();
      expect(openBrowserSecurely).toHaveBeenCalledWith('https://');
      // The .catch fallback runs on a microtask after the rejection settles.
      // 拒否（reject）が確定した後、.catch のフォールバックはマイクロタスクで実行される。
      // 【補足】await Promise.resolve() を 2 回挟んでマイクロタスクキューを進め、フォールバック処理の完了を待っている。
      await Promise.resolve();
      await Promise.resolve();
      expect(copyToClipboard).toHaveBeenCalledWith('https://');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Link copied to clipboard'),
      );
      warnSpy.mockRestore();
    });

    // 【補足】http(s) 以外（mailto: など）のリンクはブラウザで開かず、クリップボードにコピーすること（安全のため）。
    it('copies non-http(s) links to the clipboard instead', async () => {
      frame = {
        ...frame,
        cells: [[...'mail'].map(() => makeCell('m', 'mailto:dev@example.com'))],
      } as unknown as ReadonlyFrame;
      const { fire } = mount();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fire(makeEvent('left-press', 1, 1));
      fire(makeEvent('left-release', 1, 1));
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
      expect(copyToClipboard).toHaveBeenCalledWith('mailto:dev@example.com');
      await Promise.resolve();
      await Promise.resolve();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('mailto:dev@example.com'),
      );
      warnSpy.mockRestore();
    });

    // 【補足】クリップボードへのコピー自体が失敗した場合は「開けなかった」ではなく「コピーできなかった」と報告すること。
    it('reports a clipboard failure as a copy failure, not an open failure', async () => {
      frame = {
        ...frame,
        cells: [[...'mail'].map(() => makeCell('m', 'mailto:dev@example.com'))],
      } as unknown as ReadonlyFrame;
      vi.mocked(copyToClipboard).mockRejectedValueOnce(
        new Error('no clipboard'),
      );
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { fire } = mount();
      fire(makeEvent('left-press', 1, 1));
      fire(makeEvent('left-release', 1, 1));
      runOutWindow();
      await Promise.resolve();
      await Promise.resolve();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Unable to copy link to clipboard'),
      );
      expect(mocks.warn).toHaveBeenCalledWith(
        'Clipboard copy failed:',
        expect.any(Error),
      );
      warnSpy.mockRestore();
    });
  });

  // 【補足】右クリックで開くコンテキストメニューのテスト。リンク上なら「リンクを開く/コピー」、
  // テキスト選択中なら「選択範囲をコピー」の項目が出る。範囲外・スクロールバー上では開かない。
  describe('right-click context menu', () => {
    it('opens with link items over a hyperlink', () => {
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 2, 1));
      const menu = getMenu();
      expect(menu).not.toBeNull();
      expect(menu!.items.map((item) => item.id)).toEqual([
        'open-link',
        'copy-link',
      ]);
    });

    it('opens with Copy Selection when a selection is active on plain text', () => {
      const { fire, getMenu } = mount({ sx: 5, sy: 0, ex: 8, ey: 0 });
      fire(makeEvent('right-press', 7, 1));
      const menu = getMenu();
      expect(menu!.items.map((item) => item.id)).toEqual(['copy-selection']);
    });

    it('does not open on plain text without a selection', () => {
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 7, 1));
      expect(getMenu()).toBeNull();
    });

    it('does not open outside the viewport', () => {
      viewportRect = { x: 0, y: 5, width: frame.width, height: 1 };
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 2, 1));
      expect(getMenu()).toBeNull();
    });

    it('does not open over the scrollbar', () => {
      const { fire, getMenu } = mount(undefined, {
        hitTestScrollbar: () => true,
      });
      fire(makeEvent('right-press', 2, 1));
      expect(getMenu()).toBeNull();
    });

    // 【補足】マウストラッキングのモード。通常は 'button'（ボタン押下時のみ通知）、メニュー表示中は
    // ホバーを拾うため 'any'（移動も通知）を要求すること。
    it("requests 'button' tracking normally and 'any' while the menu is open", () => {
      const { fire } = mount();
      expect(vi.mocked(useMouseEvents).mock.calls.at(-1)![1]).toEqual({
        isActive: true,
        tracking: 'button',
      });
      fire(makeEvent('right-press', 2, 1));
      expect(vi.mocked(useMouseEvents).mock.calls.at(-1)![1]).toEqual({
        isActive: true,
        tracking: 'any',
      });
    });

    it('clicking a menu item launches the browser and closes the menu', () => {
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 2, 1)); // opens the menu at grid (1,0) （グリッド座標 (1,0) にメニューが開く）
      expect(getMenu()).not.toBeNull();
      // Item 0 sits at grid row position.y+1=1 → terminal row 2, col 2.
      // 項目 0 はグリッドの行 position.y+1=1 にある → 端末の行 2、列 2。
      // 【補足】端末のマウス座標は 1 始まり、グリッド（合成フレーム）座標は 0 始まりなので 1 ずれる。
      fire(makeEvent('left-press', 2, 2));
      expect(openBrowserSecurely).toHaveBeenCalledWith(LINK_URL);
      expect(getMenu()).toBeNull();
    });

    it('hovering a menu row updates the selected index', () => {
      const { fire, getMenu, getSelectedIndex } = mount();
      fire(makeEvent('right-press', 2, 1)); // grid (1,0), 2 items （グリッド (1,0) に項目 2 つのメニュー）
      expect(getSelectedIndex()).toBe(0);
      // Item 1 at grid row 2 → terminal row 3.
      // 項目 1 はグリッドの行 2 → 端末の行 3。
      fire(makeEvent('move', 2, 3));
      expect(getSelectedIndex()).toBe(1);
      // Click then executes the hovered (second) item.
      // その後のクリックで、ホバー中の（2 番目の）項目が実行される。
      fire(makeEvent('left-press', 2, 3));
      expect(copyToClipboard).toHaveBeenCalledWith(LINK_URL);
      expect(getMenu()).toBeNull();
    });

    it('a press outside the menu rect closes it', () => {
      // Wide frame so cells beyond the menu box are outside its rect.
      // 幅の広いフレームを使い、メニュー箱より外のセルが矩形の外側になるようにする。
      frame = makeWideLinkFrame();
      viewportRect = { x: 0, y: 0, width: frame.width, height: 1 };
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 2, 1)); // menu at grid (1,0) （メニューはグリッド (1,0)）
      expect(getMenu()).not.toBeNull();
      fire(makeEvent('left-press', 28, 1)); // grid x 27 > box width 21 （グリッド x=27 はメニュー箱の幅 21 より外）
      expect(getMenu()).toBeNull();
    });

    it('a middle-press outside the menu closes it', () => {
      frame = makeWideLinkFrame();
      viewportRect = { x: 0, y: 0, width: frame.width, height: 1 };
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 2, 1));
      expect(getMenu()).not.toBeNull();
      fire({ ...makeEvent('left-press', 28, 1), name: 'middle-press' });
      expect(getMenu()).toBeNull();
    });

    it('a right-press over another cell re-opens the menu there', () => {
      const { fire, getMenu } = mount({ sx: 5, sy: 0, ex: 8, ey: 0 });
      fire(makeEvent('right-press', 2, 1)); // over the link （リンクの上）
      expect(getMenu()!.items.map((item) => item.id)).toEqual([
        'open-link',
        'copy-link',
        'copy-selection',
      ]);
      fire(makeEvent('right-press', 7, 1)); // plain cell, selection active （選択範囲がある状態で、リンクのない普通のセル）
      expect(getMenu()!.items.map((item) => item.id)).toEqual([
        'copy-selection',
      ]);
    });

    it('Copy Selection copies the text snapshotted at menu-open time', () => {
      const { fire, getMenu } = mount({ sx: 5, sy: 0, ex: 8, ey: 0 });
      fire(makeEvent('right-press', 7, 1)); // menu at grid (6,0) （メニューはグリッド (6,0)）
      expect(getMenu()!.items.map((item) => item.id)).toEqual([
        'copy-selection',
      ]);
      // The frame keeps streaming while the menu is open: the snapshot must
      // win over a re-derivation against the new cells.
      //
      // 日本語
      // メニューを開いている間もフレームはストリーミングで更新され続ける。新しいセルから選択テキストを
      // 取り直すのではなく、メニューを開いた時点のスナップショットが優先されなければならない。
      frame = {
        ...frame,
        cells: [[...'xxxx erin'].map((ch) => makeCell(ch))],
      } as unknown as ReadonlyFrame;
      // Item 0 at grid row 1 → terminal row 2, col inside the box.
      // 項目 0 はグリッドの行 1 → 端末の行 2。列はメニュー箱の内側。
      fire(makeEvent('left-press', 8, 2));
      expect(copyToClipboard).toHaveBeenCalledWith('here');
      expect(getMenu()).toBeNull();
    });

    it('scroll closes the menu', () => {
      const { fire, getMenu } = mount();
      fire(makeEvent('right-press', 2, 1));
      expect(getMenu()).not.toBeNull();
      fire(makeEvent('scroll-down', 2, 1));
      expect(getMenu()).toBeNull();
    });
  });

  // 【補足】メニューの寿命のテスト。コントローラーのアンマウント・非アクティブ化・端末サイズ変更で
  // メニューが閉じること、保留中のリンクオープンが取り消されることを確認する。
  describe('menu lifetime', () => {
    const mountWithProbe = () => {
      let latestMenu: ReturnType<typeof useContextMenu>['menu'] = null;
      const MenuProbe = () => {
        latestMenu = useContextMenu().menu;
        return null;
      };
      // Build fresh elements on every render: React bails out of re-rendering
      // a subtree handed the same element reference, which would hide
      // terminal-size changes from the controller.
      //
      // 日本語
      // 描画のたびに新しい要素を作る。同じ要素の参照を渡された部分木について React は再描画を省略するため、
      // 端末サイズの変化がコントローラーに伝わらなくなってしまう。
      const tree = (withController: boolean, active = true) => (
        <ContextMenuProvider>
          {withController ? (
            <ContentMouseController
              isActive={active}
              getViewportRect={() => viewportRect}
              hitTestScrollbar={() => false}
            />
          ) : null}
          <MenuProbe />
        </ContextMenuProvider>
      );
      const result = render(tree(true));
      const rerenderWith = (withController: boolean, active = true) =>
        result.rerender(tree(withController, active));
      const openMenu = () =>
        act(() => {
          const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
          handler(makeEvent('right-press', 2, 1));
        });
      return { latestMenu: () => latestMenu, rerenderWith, openMenu };
    };

    it('closes the menu when the controller unmounts while it is open', () => {
      const { latestMenu, rerenderWith, openMenu } = mountWithProbe();
      openMenu();
      expect(latestMenu()).not.toBeNull();

      // A view switch unmounts MainContent (and this controller) while the
      // provider-level menu would otherwise survive.
      //
      // 日本語
      // 画面の切り替えで MainContent（とこのコントローラー）がアンマウントされても、プロバイダー側の
      // メニュー状態はそのままでは残ってしまう。
      rerenderWith(false);
      expect(latestMenu()).toBeNull();
    });

    it('closes the menu when the controller deactivates while it is open', () => {
      const { latestMenu, rerenderWith, openMenu } = mountWithProbe();
      openMenu();
      expect(latestMenu()).not.toBeNull();

      // A dialog opening mid-interaction flips isActive to false.
      // 操作の途中でダイアログが開くと isActive が false に切り替わる。
      rerenderWith(true, false);
      expect(latestMenu()).toBeNull();
    });

    it('closes the menu when terminal dimensions change while it is open', () => {
      const { latestMenu, rerenderWith, openMenu } = mountWithProbe();
      openMenu();
      expect(latestMenu()).not.toBeNull();

      mocks.size = { columns: 80, rows: 12 };
      rerenderWith(true);
      expect(latestMenu()).toBeNull();
    });

    it('cancels a pending link open when the controller unmounts', () => {
      const { rerenderWith } = mountWithProbe();
      act(() => {
        const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
        handler(makeEvent('left-press', 2, 1));
        handler(makeEvent('left-release', 2, 1));
      });
      rerenderWith(false);
      runOutWindow();
      expect(openBrowserSecurely).not.toHaveBeenCalled();
    });
  });
});
