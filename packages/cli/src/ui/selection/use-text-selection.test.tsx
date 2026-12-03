/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import type { ReadonlyFrame } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import type { MouseEvent } from '../utils/mouse.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { getScreenBuffer, type ScreenBuffer } from './screen-buffer.js';
import {
  TextSelectionController,
  type SelectionQuery,
} from './use-text-selection.js';

// 【補足】このファイルの役割: ./use-text-selection.tsx の TextSelectionController（マウスの
// 押下・ドラッグ・離しをテキスト選択とクリップボードコピーに変換する画面なしコンポーネント）の
// 振る舞いを、依存をすべてモックした状態で細かく検証する。
// 構成:
//   - Ink は描画せず、@testing-library/react の render（jsdom 環境）でフックだけを動かす
//     （先頭の @vitest-environment jsdom 指定はそのため）。
//   - getScreenBuffer をモックし、テストが用意したフレーム（frame 変数）を返す偽 ScreenBuffer を渡す。
//     setSelection（ハイライト指示）は vi.fn() で呼び出し内容を検証し、subscribe に渡された
//     リスナー（listener 変数）をテストから直接呼んで「フレームが更新された」状況を再現する。
//   - useMouseEvents をモックし、コンポーネントが登録したハンドラーを mock.calls から取り出して
//     マウスイベントを直接送り込む。
// 主な観点: 単語（ダブルクリック）/ 行（トリプルクリック）選択とドラッグ拡張、フッター等の追加領域、
// スクロールや内容変化による選択の無効化、右クリックメニュー表示中の一時停止（eventsPaused）、
// 他コンポーネントへの選択範囲公開（selectionQueryRef）。

// 【補足】vi.hoisted() で作った値は、巻き上げられる vi.mock() のファクトリからも参照できる。
// stdout は rows だけを持つ偽物、warn はデバッグログへの警告出力を捕捉するためのモック。
const mocks = vi.hoisted(() => ({
  stdout: { rows: 10 },
  warn: vi.fn(),
}));

// 【補足】ink の他の機能は本物のまま（importOriginal で元モジュールを取得して展開）、
// useStdout だけを偽の stdout を返すよう差し替える部分モック。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({ stdout: mocks.stdout }),
  };
});

// 【補足】createDebugLogger をモックし、クリップボード失敗時の警告ログを検証できるようにする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => ({ warn: mocks.warn }),
  };
});

// 【補足】マウス入力・クリップボード・画面バッファはすべて差し替え、テストから制御する。
vi.mock('../hooks/useMouseEvents.js', () => ({ useMouseEvents: vi.fn() }));
vi.mock('../utils/commandUtils.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('./screen-buffer.js', () => ({ getScreenBuffer: vi.fn() }));

// 【補足】1 行のテキストから、全セル選択可能・境界情報なしのフレームを作るヘルパー。
const makeFrame = (text: string): ReadonlyFrame => ({
  width: text.length,
  height: 1,
  cells: [
    [...text].map((value) => ({
      type: 'char' as const,
      value,
      fullWidth: false,
      styles: [],
      selectable: true,
      flowId: 1,
    })),
  ],
  boundaries: [Array.from({ length: text.length }, () => null)],
});

// 【補足】2 行のフレームを作るヘルパー。1 行目を履歴ビューポート、2 行目をフッター
// （追加の選択可能領域）や領域外の入力欄として使うテストが多い。
const makeTwoLineFrame = (first: string, second: string): ReadonlyFrame => ({
  width: Math.max(first.length, second.length),
  height: 2,
  cells: [makeFrame(first).cells[0], makeFrame(second).cells[0]],
  boundaries: [
    Array.from({ length: Math.max(first.length, second.length) }, () => null),
    Array.from({ length: Math.max(first.length, second.length) }, () => null),
  ],
});

// 【補足】'a中b' を表すフレーム。'中' は全角なので 1 列目（先頭セル）+ 2 列目（空のスペーサー）。
const makeWideFrame = (): ReadonlyFrame => ({
  width: 4,
  height: 1,
  cells: [
    [
      {
        type: 'char',
        value: 'a',
        fullWidth: false,
        styles: [],
        selectable: true,
        flowId: 1,
      },
      {
        type: 'char',
        value: '中',
        fullWidth: true,
        styles: [],
        selectable: true,
        flowId: 1,
      },
      {
        type: 'char',
        value: '',
        fullWidth: false,
        styles: [],
        selectable: true,
        flowId: 1,
      },
      {
        type: 'char',
        value: 'b',
        fullWidth: false,
        styles: [],
        selectable: true,
        flowId: 1,
      },
    ],
  ],
  boundaries: [Array.from({ length: 4 }, () => null)],
});

// 【補足】マウスイベントの生成ヘルパー。col/row は端末の 1 始まり座標で、
// コンポーネント内でフレームの 0 始まり座標に変換される（col 1 → x 0）。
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
  button: 'left',
});

// 【補足】選択の無効化は queueMicrotask で遅延実行されるので、Promise を 1 回 await して
// マイクロタスクキューを消化させるためのヘルパー。
const flushMicrotasks = (): Promise<void> => Promise.resolve();

describe('TextSelectionController', () => {
  let frame: ReadonlyFrame;
  let setSelection: ReturnType<typeof vi.fn>;
  let listener: ((nextFrame: ReadonlyFrame) => void) | undefined;
  let scrollState: {
    scrollTop: number;
    scrollHeight: number;
    innerHeight: number;
  };
  let viewportRect: { x: number; y: number; width: number; height: number };
  let additionalSelectableRects: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
  }>;

  // 【補足】各テストの前に、既定の状態（1 行 'hello'、ビューポート = その 1 行、スクロールなし、
  // 追加領域なし）と偽 ScreenBuffer を用意する。frame/dimensions は getter なので、テスト中に
  // frame 変数を差し替えると、コンポーネントが次に読むときに新しいフレームが返る。
  beforeEach(() => {
    vi.clearAllMocks();
    frame = makeFrame('hello');
    setSelection = vi.fn();
    listener = undefined;
    scrollState = { scrollTop: 0, scrollHeight: 1, innerHeight: 1 };
    viewportRect = { x: 0, y: 0, width: frame.width, height: 1 };
    additionalSelectableRects = [];
    vi.mocked(copyToClipboard).mockResolvedValue(undefined);
    vi.mocked(getScreenBuffer).mockReturnValue({
      get frame() {
        return frame;
      },
      get dimensions() {
        return { width: frame.width, height: frame.height };
      },
      setSelection,
      subscribe: (nextListener: (nextFrame: ReadonlyFrame) => void) => {
        listener = nextListener;
        return vi.fn();
      },
    } as unknown as ScreenBuffer);
  });

  afterEach(cleanup);

  // 【補足】コントローラーを描画し、useMouseEvents モックに最後に渡されたハンドラー
  // （＝コンポーネントのマウス処理関数）を返す。mock.calls.at(-1)![0] は「最後の呼び出しの第 1 引数」。
  const mount = (): ((event: MouseEvent) => void) => {
    render(
      <TextSelectionController
        isActive
        getViewportRect={() => viewportRect}
        getAdditionalSelectableRects={() => additionalSelectableRects}
        getScrollState={() => scrollState}
        hitTestScrollbar={() => false}
      />,
    );
    return vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
  };

  // 【補足】1〜5 列目をドラッグして 'hello' 全体を選択する定型操作。
  const selectHello = (handler: (event: MouseEvent) => void): void => {
    handler(makeEvent('left-press', 1));
    handler(makeEvent('move', 5));
    handler(makeEvent('left-release', 5));
  };

  // 【補足】基本動作: ドラッグ → ハイライト範囲が設定され、離したときにテキストがコピーされる。
  it('turns a mouse drag into a highlight and clipboard payload', () => {
    const handler = mount();
    selectHello(handler);

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 4,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('hello');
  });

  // 【補足】端末によっては move イベントが来ないまま離しイベントだけが届く。その場合も
  // 離した位置のセルまでを選択に含めることを確認する。
  it('includes the release cell when no move event is emitted', () => {
    const handler = mount();
    handler(makeEvent('left-press', 1));
    handler(makeEvent('left-release', 5));

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 4,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('hello');
  });

  // 【補足】履歴ビューポート外でも getAdditionalSelectableRects で登録した領域（フッターなど）は
  // 選択・コピーできることを確認する。
  it('turns a footer drag into a highlight and clipboard payload', () => {
    frame = makeTwoLineFrame('hello', 'status');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    additionalSelectableRects = [{ x: 0, y: 1, width: 6, height: 1 }];
    const handler = mount();

    handler(makeEvent('left-press', 1, 2));
    handler(makeEvent('move', 6, 2));
    handler(makeEvent('left-release', 6, 2));

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 1,
      ex: 5,
      ey: 1,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('status');
  });

  // 【補足】フッターで始めたドラッグが履歴（1 行目）に入っても、選択はフッター領域内に
  // 切り詰められる（領域をまたいだ選択はしない）。
  it('clamps a footer drag to the footer when it enters history', () => {
    frame = makeTwoLineFrame('hello', 'status');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    additionalSelectableRects = [{ x: 0, y: 1, width: 6, height: 1 }];
    const handler = mount();

    handler(makeEvent('left-press', 1, 2));
    handler(makeEvent('move', 3, 1));
    handler(makeEvent('left-release', 3, 1));

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 1,
      ex: 2,
      ey: 1,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('sta');
  });

  // 【補足】登録されていない領域（例: 入力欄）でのドラッグは選択を開始しない。
  // 入力欄のクリックはカーソル移動など別の用途に使われるため。
  it('does not select frame content outside registered regions', () => {
    frame = makeTwoLineFrame('hello', 'input');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    const handler = mount();

    handler(makeEvent('left-press', 1, 2));
    handler(makeEvent('left-release', 5, 2));

    expect(setSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】Date.now を 1000 → 1100 と返すようにし、時間的にはダブルクリック判定の範囲内に
  // しておく。それでも直前がドラッグなら、次のクリックはダブルクリック（単語選択）にならないこと。
  it('does not treat a click after a drag as a double-click', () => {
    vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1100);
    const handler = mount();
    selectHello(handler);

    handler(makeEvent('left-press', 1));
    handler(makeEvent('left-release', 1));

    expect(copyToClipboard).toHaveBeenCalledTimes(1);
    expect(copyToClipboard).toHaveBeenLastCalledWith('hello');
  });

  it('does not highlight a bare char-mode click', () => {
    const handler = mount();
    handler(makeEvent('left-press', 1));

    // Assert on press: release clears the highlight either way, so only the
    // press call pins the bare-click suppression.
    // 押下時点で検証する: 離したときはどのみちハイライトが消えるので、「単なるクリックでは
    // ハイライトしない」ことを確実に固定できるのは押下時の呼び出しだけである。
    expect(setSelection).toHaveBeenLastCalledWith(null);

    handler(makeEvent('left-release', 1));

    expect(setSelection).toHaveBeenLastCalledWith(null);
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】ダブルクリックで単語を選んだ後にドラッグすると、文字単位ではなく単語単位で
  // 選択が広がる（一般的なテキストエディタやブラウザと同じ挙動）。
  // vi.spyOn(Date, 'now').mockReturnValue(1000) で時刻を固定し、連続クリックを確実に
  // マルチクリックと判定させている。
  it('extends a double-click word selection word-wise on drag', () => {
    frame = makeFrame('foo bar baz');
    viewportRect = { x: 0, y: 0, width: 11, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2)); // first click on "foo" （"foo" 上の 1 回目のクリック）
    handler(makeEvent('left-press', 2)); // double-click -> selects "foo" （ダブルクリック → "foo" を選択）
    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 2,
      ey: 0,
    });
    handler(makeEvent('move', 10)); // drag to "baz" （"baz" までドラッグ）
    handler(makeEvent('left-release', 10));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 10,
      ey: 0,
    });
    // The press-time copy survives so a repaint before release cannot lose
    // the word; the release overwrites it with the grown range.
    // 押下時点のコピーはそのまま残るので、離す前に再描画が起きても単語は失われない。
    // 離したときに、広がった範囲で上書きコピーされる。
    expect(copyToClipboard).toHaveBeenCalledWith('foo');
    expect(copyToClipboard).toHaveBeenCalledWith('foo bar baz');
    expect(copyToClipboard).toHaveBeenCalledTimes(2);
  });

  // 【補足】トリプルクリックで行を選んだ後にドラッグすると、行単位で選択が広がる。
  // 2 行目の途中（3 列目）までドラッグしても、2 行目全体（'world!' の末尾 5 列目）まで選ばれる。
  it('extends a triple-click line selection line-wise on drag', () => {
    frame = makeTwoLineFrame('hello', 'world!');
    viewportRect = { x: 0, y: 0, width: 6, height: 2 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1));
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1)); // double-click -> word "hello" （ダブルクリック → 単語 "hello"）
    handler(makeEvent('left-press', 2, 1)); // triple-click -> line 0 （トリプルクリック → 0 行目）
    handler(makeEvent('move', 3, 2)); // drag into the middle of line 1 （1 行目の途中までドラッグ）
    handler(makeEvent('left-release', 3, 2));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 5,
      ey: 1,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('hello\nworld!');
  });

  // 【補足】複数単語の行でも、行選択のドラッグ拡張は単語単位ではなく行全体になることを確認する。
  it('extends a triple-click line selection across multi-word lines', () => {
    frame = makeTwoLineFrame('foo bar', 'baz qux');
    viewportRect = { x: 0, y: 0, width: 7, height: 2 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1));
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1)); // double-click -> word "foo" （ダブルクリック → 単語 "foo"）
    handler(makeEvent('left-press', 2, 1)); // triple-click -> line 0 （トリプルクリック → 0 行目）
    handler(makeEvent('move', 2, 2)); // drag into 'baz' on line 1 （1 行目の 'baz' までドラッグ）
    handler(makeEvent('left-release', 2, 2));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 6,
      ey: 1,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('foo bar\nbaz qux');
  });

  // 【補足】1 文字の単語は開始＝終了の「潰れた」範囲になるが、単純なクリックとは違い
  // 中身があるのでコピーする。押下時と離し時で計 2 回コピーされる。
  it('copies a single-character word on a no-drag double-click', () => {
    frame = makeFrame('a b');
    viewportRect = { x: 0, y: 0, width: 3, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 1));
    handler(makeEvent('left-release', 1));
    handler(makeEvent('left-press', 1)); // double-click -> selects "a" （ダブルクリック → "a" を選択）
    handler(makeEvent('left-release', 1));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 0,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('a');
    expect(copyToClipboard).toHaveBeenCalledTimes(2);
  });

  // 【補足】LLM の応答ストリーミング中は画面が頻繁に再描画される。ダブルクリック押下で
  // 'foo' をコピーした直後に内容が変わって選択がクリアされても、押下時のコピーは有効なまま残り、
  // 離したときに書き換わった内容を再コピーしない（コピーは 1 回だけ）ことを確認する。
  it('keeps the double-click copy when streaming clears the selection before release', () => {
    frame = makeFrame('foo bar');
    viewportRect = { x: 0, y: 0, width: 7, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2));
    handler(makeEvent('left-release', 2));
    handler(makeEvent('left-press', 2)); // double-click -> copies "foo" （ダブルクリック → "foo" をコピー）
    listener!(makeFrame('foo baz')); // streaming repaint clears the selection （ストリーミングの再描画で選択がクリアされる）
    handler(makeEvent('left-release', 2)); // release arrives after the clear （クリア後に離しイベントが届く）
    nowSpy.mockRestore();

    expect(copyToClipboard).toHaveBeenCalledTimes(1);
    expect(copyToClipboard).toHaveBeenCalledWith('foo');
  });

  // 【補足】1 文字だけの行をトリプルクリックしても、行としてコピーされることを確認する。
  it('copies a one-cell line on a no-drag triple-click', () => {
    frame = makeFrame('x');
    viewportRect = { x: 0, y: 0, width: 1, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 1));
    handler(makeEvent('left-release', 1));
    handler(makeEvent('left-press', 1));
    handler(makeEvent('left-release', 1)); // double-click -> word "x" （ダブルクリック → 単語 "x"）
    handler(makeEvent('left-press', 1)); // triple-click -> line "x" （トリプルクリック → 行 "x"）
    handler(makeEvent('left-release', 1));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 0,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('x');
  });

  // 【補足】行末の選択不可な余白（flowId: null）をトリプルクリックしても、その行の
  // 実際の文字（'history'）が選ばれることを確認する。
  it('triple-clicks history text from non-selectable trailing padding', () => {
    const content = makeFrame('history').cells[0];
    const padding = Array.from({ length: 3 }, () => ({
      type: 'char' as const,
      value: ' ',
      fullWidth: false,
      styles: [],
      selectable: false,
      flowId: null,
    }));
    frame = {
      width: 10,
      height: 1,
      cells: [[...content, ...padding]],
      boundaries: [Array.from({ length: 10 }, () => null)],
    };
    viewportRect = { x: 0, y: 0, width: 10, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();

    for (let click = 0; click < 3; click++) {
      handler(makeEvent('left-press', 10));
      handler(makeEvent('left-release', 10));
    }
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 6,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('history');
  });

  // 【補足】行選択のドラッグ先が次の行の余白部分でも、選択終端は文字のある最後の列
  // （'world' の 4 列目）に揃い、余白はコピーに含まれないことを確認する。
  it('keeps a line drag aligned when it moves into trailing padding', () => {
    const first = makeFrame('hello').cells[0];
    const second = makeFrame('world').cells[0];
    const padding = Array.from({ length: 3 }, () => ({
      type: 'char' as const,
      value: ' ',
      fullWidth: false,
      styles: [],
      selectable: false,
      flowId: null,
    }));
    frame = {
      width: 8,
      height: 2,
      cells: [
        [...first, ...padding],
        [...second, ...padding],
      ],
      boundaries: [
        Array.from({ length: 8 }, () => null),
        Array.from({ length: 8 }, () => null),
      ],
    };
    viewportRect = { x: 0, y: 0, width: 8, height: 2 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1));
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1));
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('move', 8, 2));
    handler(makeEvent('left-release', 8, 2));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 4,
      ey: 1,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('hello\nworld');
  });

  // 【補足】単語選択でも、move イベントなしで離された位置まで単語単位で広げることを確認する。
  it('extends a word drag to the release cell when no move event is emitted', () => {
    frame = makeFrame('foo bar baz');
    viewportRect = { x: 0, y: 0, width: 11, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2));
    handler(makeEvent('left-press', 2)); // double-click -> selects "foo" （ダブルクリック → "foo" を選択）
    handler(makeEvent('left-release', 10)); // release over "baz" with no move （move なしで "baz" 上で離す）
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 10,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('foo bar baz');
  });

  // 【補足】単語選択を左方向（逆方向）へドラッグした場合も、起点の単語 "baz" を含めたまま
  // 左側の単語まで広がる（範囲は読み順に正規化される）。
  it('extends a double-click word selection backward when dragging left', () => {
    frame = makeFrame('foo bar baz');
    viewportRect = { x: 0, y: 0, width: 11, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 9)); // first click on "baz" （"baz" 上の 1 回目のクリック）
    handler(makeEvent('left-press', 9)); // double-click -> selects "baz" （ダブルクリック → "baz" を選択）
    handler(makeEvent('move', 1)); // drag back onto "foo" （"foo" まで戻るようにドラッグ）
    handler(makeEvent('left-release', 1));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 10,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('foo bar baz');
  });

  // 【補足】行選択を上方向へドラッグした場合も、起点の行全体を含めたまま上の行まで広がる。
  it('extends a triple-click line selection backward when dragging up', () => {
    frame = makeTwoLineFrame('hello', 'world!');
    viewportRect = { x: 0, y: 0, width: 6, height: 2 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2, 2));
    handler(makeEvent('left-release', 2, 2));
    handler(makeEvent('left-press', 2, 2));
    handler(makeEvent('left-release', 2, 2)); // double-click -> word "world!" （ダブルクリック → 単語 "world!"）
    handler(makeEvent('left-press', 2, 2)); // triple-click -> line 1 （トリプルクリック → 1 行目）
    handler(makeEvent('move', 2, 1)); // drag up onto line 0 （0 行目まで上にドラッグ）
    handler(makeEvent('left-release', 2, 1));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 5,
      ey: 1,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('hello\nworld!');
  });

  // 【補足】複数行にまたがる行選択では、途中の行（全体が覆われる行）の末尾空白は残す。
  it('keeps covered-row trailing spaces in a multi-row line drag', () => {
    frame = makeTwoLineFrame('aaa ', 'bbb');
    viewportRect = { x: 0, y: 0, width: 4, height: 2 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1));
    handler(makeEvent('left-press', 2, 1));
    handler(makeEvent('left-release', 2, 1)); // double-click -> word "aaa" （ダブルクリック → 単語 "aaa"）
    handler(makeEvent('left-press', 2, 1)); // triple-click -> line 0 （トリプルクリック → 0 行目）
    handler(makeEvent('move', 2, 2)); // drag onto line 1 （1 行目までドラッグ）
    handler(makeEvent('left-release', 2, 2));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 2,
      ey: 1,
    });
    // Covered rows keep written trailing spaces (getSelectedText contract);
    // only the final row ends at the line span's trimmed last content column.
    // 覆われた行は、書き込まれた末尾空白を保持する（getSelectedText の仕様）。
    // 最終行だけが、行範囲の「末尾空白を除いた最後の文字の列」で終わる。
    expect(copyToClipboard).toHaveBeenLastCalledWith('aaa \nbbb');
  });

  // 【補足】単語選択のドラッグ先が空白（単語がない）の場合は、そのカーソル位置のセルまでで
  // 止める（'foo ' のように空白 1 つ分まで）。
  it('falls back to the cursor cell when a word drag lands on whitespace', () => {
    frame = makeFrame('foo bar baz');
    viewportRect = { x: 0, y: 0, width: 11, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2));
    handler(makeEvent('left-press', 2)); // double-click -> selects "foo" （ダブルクリック → "foo" を選択）
    handler(makeEvent('move', 4)); // drag onto the gap after "foo" （"foo" の後ろの空白までドラッグ）
    handler(makeEvent('left-release', 4));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 3,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('foo ');
  });

  // 【補足】ダブルクリックしたままマウスが少しずれて（drift）離されても、連続クリックの
  // カウントは途切れず、3 回目のクリックで行選択になることを確認する。
  it('keeps the triple-click chain across drift during a held double-click', () => {
    frame = makeFrame('foo bar baz');
    viewportRect = { x: 0, y: 0, width: 11, height: 1 };
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const handler = mount();
    handler(makeEvent('left-press', 2));
    handler(makeEvent('left-release', 2));
    handler(makeEvent('left-press', 2)); // double-click -> selects "foo" （ダブルクリック → "foo" を選択）
    handler(makeEvent('move', 4)); // drift off the word while held （押したまま単語の外へずれる）
    handler(makeEvent('left-release', 4));
    handler(makeEvent('left-press', 2)); // third click -> selects the line （3 回目のクリック → 行を選択）
    handler(makeEvent('left-release', 2));
    nowSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 10,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenLastCalledWith('foo bar baz');
  });

  // 【補足】全角文字 '中' の右半分（スペーサー、端末 3 列目＝x 2）で押下しても、選択開始は
  // 先頭セル（x 1）に補正され、'中' が欠けずにコピーされることを確認する。
  it('snaps a wide-character spacer to the leading cell', () => {
    frame = makeWideFrame();
    const handler = mount();
    handler(makeEvent('left-press', 3));
    handler(makeEvent('move', 4));
    handler(makeEvent('left-release', 4));

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 1,
      sy: 0,
      ex: 3,
      ey: 0,
    });
    expect(copyToClipboard).toHaveBeenCalledWith('中b');
  });

  // 【補足】クリップボードへのコピーは非同期（Promise）で、失敗しても例外を投げずに
  // デバッグログへ警告を出すだけにする（UI を落とさないため）。
  it('records clipboard failures in the debug log', async () => {
    vi.mocked(copyToClipboard).mockRejectedValue(new Error('unavailable'));
    const handler = mount();
    selectHello(handler);
    await Promise.resolve();

    expect(mocks.warn).toHaveBeenCalledWith(
      'Failed to copy selected text:',
      expect.any(Error),
    );
  });

  // 【補足】ここから「選択の無効化」のテスト。履歴がスクロールすると選択座標が指す内容が
  // 変わるので、選択をクリア（setSelection(null)）する。クリアはマイクロタスクで遅延するので
  // flushMicrotasks() を待ってから検証する。
  it('clears a completed selection when scrollTop changes', async () => {
    const handler = mount();
    selectHello(handler);
    setSelection.mockClear();

    scrollState = { ...scrollState, scrollTop: 1 };
    listener!(frame);
    await flushMicrotasks();

    expect(setSelection).toHaveBeenCalledWith(null);
  });

  // 【補足】サイズが同じでも、選択領域内の内容が変わったら（'hello' → 'hullo'）クリアする。
  it('clears a completed selection when same-size frame content changes', async () => {
    const handler = mount();
    selectHello(handler);
    setSelection.mockClear();

    listener!(makeFrame('hullo'));
    await flushMicrotasks();

    expect(setSelection).toHaveBeenCalledWith(null);
  });

  it('clears the painted highlight when the controller unmounts', () => {
    const handler = mount();
    selectHello(handler);
    // The painted range lives on the per-stdout frame controller, which outlives
    // this component. Without an unmount teardown, a view that replaces this one
    // (switching away from a teammate tab, or between teammates) re-stamps the
    // highlight over cells the user never selected there — and no successor can
    // repair it, because `clearSelection()` early-returns on an empty own
    // selection, which is what every fresh controller starts with.
    //
    // 日本語
    // ハイライト範囲は stdout ごとのフレームコントローラー上にあり、このコンポーネントより
    // 長く生き残る。アンマウント時の後始末がないと、このビューを置き換えたビュー（チームメイトの
    // タブから離れる、チームメイト間を切り替えるなど）で、ユーザーが選んでいないセルの上に
    // ハイライトが再び描かれてしまう。しかも後継のコントローラーはそれを直せない。
    // `clearSelection()` は自分の選択が空なら何もせず戻るが、新しいコントローラーは
    // 必ず空の選択から始まるためである。
    // 【補足】cleanup() は @testing-library/react の関数で、描画したコンポーネントをアンマウントする。
    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 4,
      ey: 0,
    });

    cleanup();

    expect(setSelection).toHaveBeenLastCalledWith(null);
  });

  // 【補足】自分のハイライト描画でもフレーム購読が呼ばれる。内容が同じならクリアしないこと
  // （クリアすると「描画→クリア→描画…」でハイライトが消えてしまう）を確認する。
  it('keeps a selection across its own highlight repaint', () => {
    const handler = mount();
    selectHello(handler);
    setSelection.mockClear();

    listener!(makeFrame('hello'));

    expect(setSelection).not.toHaveBeenCalled();
  });

  // 【補足】選択領域外（2 行目の入力欄など）の変化では選択を残す。
  it('keeps a selection when content outside the viewport changes', () => {
    frame = makeTwoLineFrame('hello', 'prompt');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    const handler = mount();
    selectHello(handler);
    setSelection.mockClear();

    listener!(makeTwoLineFrame('hello', 'footer'));

    expect(setSelection).not.toHaveBeenCalled();
  });

  // 【補足】フッター上の選択は、履歴（1 行目）が変わっても残り、フッター自身の内容が変わると
  // クリアされる。選択を所有する領域の変化だけを見ていることの確認。
  it('clears a footer selection when footer content changes', async () => {
    frame = makeTwoLineFrame('hello', 'status');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    additionalSelectableRects = [{ x: 0, y: 1, width: 6, height: 1 }];
    const handler = mount();
    handler(makeEvent('left-press', 1, 2));
    handler(makeEvent('left-release', 6, 2));
    setSelection.mockClear();

    listener!(makeTwoLineFrame('hullo', 'status'));
    expect(setSelection).not.toHaveBeenCalled();

    listener!(makeTwoLineFrame('hello', 'footer'));
    await flushMicrotasks();

    expect(setSelection).toHaveBeenCalledWith(null);
  });

  // 【補足】フッター領域の位置（y: 1 → 2）が変わった場合も、座標が無意味になるのでクリアする。
  it('clears a footer selection when its layout changes', async () => {
    frame = makeTwoLineFrame('hello', 'status');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    additionalSelectableRects = [{ x: 0, y: 1, width: 6, height: 1 }];
    const handler = mount();
    handler(makeEvent('left-press', 1, 2));
    handler(makeEvent('left-release', 6, 2));
    setSelection.mockClear();

    additionalSelectableRects = [{ x: 0, y: 2, width: 6, height: 1 }];
    listener!(frame);
    await flushMicrotasks();

    expect(setSelection).toHaveBeenCalledWith(null);
  });

  // 【補足】履歴のスクロールはフッターの内容に影響しないので、フッター上の選択は残す。
  it('keeps a footer selection while history scrolls', async () => {
    frame = makeTwoLineFrame('hello', 'status');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    additionalSelectableRects = [{ x: 0, y: 1, width: 6, height: 1 }];
    const handler = mount();
    handler(makeEvent('left-press', 1, 2));
    handler(makeEvent('left-release', 6, 2));
    setSelection.mockClear();

    scrollState = { ...scrollState, scrollTop: 1, scrollHeight: 2 };
    listener!(frame);
    await flushMicrotasks();

    expect(setSelection).not.toHaveBeenCalled();
  });

  // 【補足】フッターをドラッグ中に履歴がスクロールしても、ドラッグは中断されず継続する。
  it('keeps a footer drag active while history scrolls', () => {
    frame = makeTwoLineFrame('hello', 'status');
    viewportRect = { x: 0, y: 0, width: 5, height: 1 };
    additionalSelectableRects = [{ x: 0, y: 1, width: 6, height: 1 }];
    const handler = mount();
    handler(makeEvent('left-press', 1, 2));
    setSelection.mockClear();

    scrollState = { ...scrollState, scrollTop: 1 };
    handler(makeEvent('move', 5, 2));

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 1,
      ex: 4,
      ey: 1,
    });
  });

  // 【補足】競合状態（race condition）のテスト。手順:
  //   1. 'hello' を選択した後、内容変化を通知して無効化（クリア）をマイクロタスクに積む。
  //      queueMicrotask をスパイで差し替え、コールバックを queued 配列に溜めて実行を止めておく。
  //   2. その間に新しい選択（press → release）を行う。これで選択の世代番号が進む。
  //   3. 溜めておいた古い無効化を実行しても、世代が違うので新しい選択はクリアされないこと。
  it('does not let stale invalidation clear a newer selection', () => {
    const handler = mount();
    selectHello(handler);
    setSelection.mockClear();

    const queued: Array<() => void> = [];
    const queueSpy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((callback) => queued.push(callback));
    frame = makeFrame('hullo');
    listener!(frame);

    handler(makeEvent('left-press', 1));
    handler(makeEvent('left-release', 5));
    queued[0]();
    queueSpy.mockRestore();

    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 4,
      ey: 0,
    });
  });

  // 【補足】eventsPaused（右クリックメニュー表示中などにマウスイベントを一時無視するフラグ）を
  // 指定して描画するヘルパー。以下のテストで一時停止中の挙動を確認する。
  const renderController = (eventsPaused: boolean) =>
    render(
      <TextSelectionController
        isActive
        eventsPaused={eventsPaused}
        getViewportRect={() => viewportRect}
        getScrollState={() => scrollState}
        hitTestScrollbar={() => false}
      />,
    );

  // 【補足】一時停止中は新しい選択を開始しない（メニューの下で選択が始まらないように）。
  it('does not start a selection while eventsPaused', () => {
    renderController(true);
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    handler(makeEvent('left-press', 1));
    handler(makeEvent('move', 5));
    handler(makeEvent('left-release', 5));

    expect(setSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】一時停止に切り替わっても既存の選択は消さない。メニューの「Copy Selection」が
  // その選択を使うため。rerender で props を変えて再描画し、新しいハンドラーを取り出している。
  it('preserves an existing selection when eventsPaused flips on', () => {
    const { rerender } = renderController(false);
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    selectHello(handler);
    expect(setSelection).toHaveBeenLastCalledWith({
      sx: 0,
      sy: 0,
      ex: 4,
      ey: 0,
    });
    setSelection.mockClear();

    rerender(
      <TextSelectionController
        isActive
        eventsPaused
        getViewportRect={() => viewportRect}
        getScrollState={() => scrollState}
        hitTestScrollbar={() => false}
      />,
    );
    const pausedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    pausedHandler(makeEvent('left-press', 1));
    pausedHandler(makeEvent('left-release', 1));

    // No clear (setSelection(null)) and no new selection — the range survives.
    // クリア（setSelection(null)）も新しい選択も起きず、範囲は残っている。
    expect(setSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).toHaveBeenCalledTimes(1);
  });

  // 【補足】通常時はマウスホイール 1 目盛りで選択をクリアする（スクロールで内容がずれるため）。
  it('clears the selection on a wheel tick while not paused', () => {
    const handler = mount();
    selectHello(handler);
    setSelection.mockClear();

    handler(makeEvent('scroll-down', 1));

    expect(setSelection).toHaveBeenCalledWith(null);
  });

  // 【補足】一時停止中のホイールは無視し、選択を残す。
  it('drops a wheel tick while eventsPaused instead of clearing', () => {
    const { rerender } = renderController(false);
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    selectHello(handler);
    setSelection.mockClear();

    rerender(
      <TextSelectionController
        isActive
        eventsPaused
        getViewportRect={() => viewportRect}
        getScrollState={() => scrollState}
        hitTestScrollbar={() => false}
      />,
    );
    const pausedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    pausedHandler(makeEvent('scroll-down', 1));

    // Nothing scrolled while the menu owns the pointer — the selection the
    // menu's Copy Selection offers must survive the wheel tick.
    // メニューがポインタを占有している間は何もスクロールしていない。メニューの
    // Copy Selection が提供する選択は、ホイール操作の後も残っていなければならない。
    expect(setSelection).not.toHaveBeenCalled();
  });

  // 【補足】ドラッグ途中でメニューが開いて一時停止になり、その間に離しイベントが来た場合でも
  // ドラッグを終了扱いにする。そうしないと、一時停止解除後に押下なしの離しイベントが来たとき、
  // 古いドラッグが「復活」してユーザーが選んでいない範囲をコピーしてしまう。
  it('finishes an in-flight drag when the release lands while eventsPaused', () => {
    const { rerender } = renderController(false);
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    handler(makeEvent('left-press', 1));
    handler(makeEvent('move', 3));

    // The context menu opens mid-drag and pauses events before the release.
    // ドラッグ途中でコンテキストメニューが開き、離す前にイベントが一時停止される。
    rerender(
      <TextSelectionController
        isActive
        eventsPaused
        getViewportRect={() => viewportRect}
        getScrollState={() => scrollState}
        hitTestScrollbar={() => false}
      />,
    );
    const pausedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    pausedHandler(makeEvent('left-release', 4));
    setSelection.mockClear();
    vi.mocked(copyToClipboard).mockClear();

    // After resume, a bare release (no press) must not resurrect the stale
    // drag and copy a range the user never selected.
    // 再開後、押下を伴わない離しイベントで古いドラッグを復活させ、ユーザーが選んでいない
    // 範囲をコピーしてはならない。
    rerender(
      <TextSelectionController
        isActive
        getViewportRect={() => viewportRect}
        getScrollState={() => scrollState}
        hitTestScrollbar={() => false}
      />,
    );
    const resumedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    resumedHandler(makeEvent('left-release', 5));

    expect(setSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  // 【補足】selectionQueryRef は、右クリックメニュー（../context-menu/ContentMouseController.tsx）
  // が「今の選択範囲」を読み取るための読み取り専用の窓口。マウント中は getRange() を持つ
  // オブジェクトが入り、アンマウントで null に戻ることを検証する。
  describe('selectionQueryRef', () => {
    const mountWithQuery = () => {
      const selectionQueryRef = { current: null as SelectionQuery | null };
      render(
        <TextSelectionController
          isActive
          getViewportRect={() => viewportRect}
          getScrollState={() => scrollState}
          hitTestScrollbar={() => false}
          selectionQueryRef={selectionQueryRef}
        />,
      );
      const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
      return { selectionQueryRef, handler };
    };

    it('reports the normalized range of a drag selection', () => {
      const { selectionQueryRef, handler } = mountWithQuery();
      expect(selectionQueryRef.current).not.toBeNull();
      selectHello(handler);
      expect(selectionQueryRef.current!.getRange()).toEqual({
        sx: 0,
        sy: 0,
        ex: 4,
        ey: 0,
      });
    });

    // 【補足】単なるクリック（潰れた選択）は「選択なし」として null を返す。
    it('reports null for a bare collapsed click', () => {
      const { selectionQueryRef, handler } = mountWithQuery();
      handler(makeEvent('left-press', 2));
      handler(makeEvent('left-release', 2));
      expect(selectionQueryRef.current!.getRange()).toBeNull();
    });

    it('still reports a collapsed word span from a single-cell double-click', () => {
      frame = makeFrame('x = 5');
      vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1100);
      const { selectionQueryRef, handler } = mountWithQuery();
      handler(makeEvent('left-press', 5));
      handler(makeEvent('left-press', 5));
      // The isolated '5' is a one-cell word span: collapsed but carrying
      // text, so Copy Selection must still be offered.
      // 孤立した '5' は 1 セルだけの単語範囲で、潰れてはいるが文字を含むので、
      // Copy Selection は引き続き提供されなければならない。
      expect(selectionQueryRef.current!.getRange()).toEqual({
        sx: 4,
        sy: 0,
        ex: 4,
        ey: 0,
      });
    });

    it('clears the ref on unmount', () => {
      const { selectionQueryRef } = mountWithQuery();
      expect(selectionQueryRef.current).not.toBeNull();
      cleanup();
      expect(selectionQueryRef.current).toBeNull();
    });
  });
});
