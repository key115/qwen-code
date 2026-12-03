/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <BaseTextInput />（BaseTextInput.tsx）と関連ヘルパーのテスト。
// BaseTextInput はプロンプト入力欄の土台となるコンポーネントで、キー入力を TextBuffer（テキスト編集状態を
// 持つオブジェクト）に渡し、Enter で送信、修飾キー付き Enter で改行などを行う。また IME 入力のために
// 端末の物理カーソルを入力位置に移動させる（Ink の useCursor）。
// 検証内容:
//   1. キー処理: 描画モード切り替えショートカット（Meta+m）を文字として入力しない、修飾キー+Enter で改行
//   2. 物理カーソル: 非表示指定・アンマウント時の扱い、Ink の DOM ノードの位置から絶対座標を計算
//   3. 上枠線の右上ラベルが端末幅を超えないよう省略（…）される
//   4. getAbsolutePosition / defaultRenderLine（ソフトウェアカーソル描画）の単体動作
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import type { DOMElement } from 'ink';
import stringWidth from 'string-width';
import {
  BaseTextInput,
  defaultRenderLine,
  getAbsolutePosition,
  getPhysicalCursorPosition,
} from './BaseTextInput.js';
import { useKeypress } from '../hooks/useKeypress.js';
import type { Key } from '../hooks/useKeypress.js';
import type { TextBuffer } from './shared/text-buffer.js';
import { renderSoftwareCursor } from '../utils/software-cursor.js';

// 【補足】vi.hoisted() で作った値は vi.mock のファクトリ（ファイル先頭に巻き上げられて実行される）からも参照できる。
// 普通の const だと、ファクトリ実行時点ではまだ初期化されていないためエラーになる。
const mockSetCursorPosition = vi.hoisted(() => vi.fn());
const mockUseBoxMetrics = vi.hoisted(() =>
  vi.fn(() => ({
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    hasMeasured: true,
  })),
);

// 【補足】Ink のうち、要素の大きさ測定（useBoxMetrics）と物理カーソル操作（useCursor）だけをモックに差し替え、
// それ以外（Box, Text など）は本物を使う。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useBoxMetrics: mockUseBoxMetrics,
    useCursor: () => ({
      setCursorPosition: mockSetCursorPosition,
    }),
  };
});

// 【補足】キー入力フックをモックし、コンポーネントが登録したハンドラーを取り出して直接キーを送れるようにする。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

const mockedUseKeypress = vi.mocked(useKeypress);

// 【補足】既定値付きのキーイベントを作るヘルパー。
function makeKey(overrides: Partial<Key>): Key {
  return {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
    ...overrides,
  };
}

// 【補足】TextBuffer のモック。編集操作はすべて vi.fn() にして「呼ばれたか」だけを確認する。
function createBuffer() {
  return {
    text: '',
    viewportVisualLines: [''],
    visualCursor: [0, 0],
    visualScrollRow: 0,
    setText: vi.fn(),
    newline: vi.fn(),
    move: vi.fn(),
    killLineRight: vi.fn(),
    killLineLeft: vi.fn(),
    deleteWordLeft: vi.fn(),
    openInExternalEditor: vi.fn(),
    backspace: vi.fn(),
    handleInput: vi.fn(),
  } as unknown as TextBuffer;
}

// 【補足】Ink の DOM 要素のモック。yogaNode（Ink が使うレイアウトエンジン Yoga のノード）が親からの相対位置
// （top/left）を返し、parentNode で親要素につながる。
function createElement(
  top: number,
  left: number,
  parentNode?: DOMElement,
): DOMElement {
  return {
    yogaNode: {
      getComputedLayout: () => ({ top, left }),
    },
    parentNode,
  } as unknown as DOMElement;
}

// 【補足】最後の useKeypress 呼び出しに渡されたハンドラー（最新の描画時のもの）を取り出すヘルパー。
function captureKeypressHandler(): (key: Key) => void {
  const calls = mockedUseKeypress.mock.calls;
  if (calls.length === 0) {
    throw new Error('useKeypress was not called');
  }
  return calls[calls.length - 1]![0] as (key: Key) => void;
}

describe('BaseTextInput', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseBoxMetrics.mockReturnValue({
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      hasMeasured: true,
    });
  });

  // 【補足】macOS では Option+m が「µ」という文字シーケンスで届く。これは描画モード切り替えのショートカットなので、
  // 入力欄に µ として打ち込まれてはいけない。
  it('does not type the render-mode shortcut into the buffer', () => {
    const buffer = createBuffer();

    render(<BaseTextInput buffer={buffer} onSubmit={vi.fn()} />);

    const handler = captureKeypressHandler();
    handler(makeKey({ name: 'm', meta: true, sequence: 'µ' }));

    expect(buffer.handleInput).not.toHaveBeenCalled();
  });

  // 【補足】Shift/Ctrl/Meta + Enter は、親の onKeypress が処理しなかった（false を返した）場合、送信ではなく改行になる。
  it.each([
    { modifier: 'Shift', key: { shift: true } },
    { modifier: 'Ctrl', key: { ctrl: true } },
    { modifier: 'Meta', key: { meta: true } },
  ])(
    'uses the logical newline for an unconsumed $modifier+Return',
    ({ key }) => {
      const buffer = createBuffer();
      const onSubmit = vi.fn();
      const onKeypress = vi.fn(() => false);
      render(
        <BaseTextInput
          buffer={buffer}
          onSubmit={onSubmit}
          onKeypress={onKeypress}
        />,
      );
      const event = makeKey({ name: 'return', sequence: '\r', ...key });
      captureKeypressHandler()(event);
      expect(onKeypress).toHaveBeenCalledWith(event);
      expect(buffer.newline).toHaveBeenCalledTimes(1);
      expect(buffer.handleInput).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  // 【補足】ただし貼り付け（paste: true）で来た µ や、通常の文字として打たれた µ は、そのまま入力として扱う。
  it('still passes pasted µ text through to the buffer', () => {
    const buffer = createBuffer();

    render(<BaseTextInput buffer={buffer} onSubmit={vi.fn()} />);

    const handler = captureKeypressHandler();
    const pastedKey = makeKey({ sequence: 'µ', paste: true });
    handler(pastedKey);

    expect(buffer.handleInput).toHaveBeenCalledWith(pastedKey);
  });

  it('passes typed µ text through to the buffer', () => {
    const buffer = createBuffer();

    render(<BaseTextInput buffer={buffer} onSubmit={vi.fn()} />);

    const handler = captureKeypressHandler();
    const typedKey = makeKey({ name: 'µ', sequence: 'µ' });
    handler(typedKey);

    expect(buffer.handleInput).toHaveBeenCalledWith(typedKey);
  });

  // 【補足】showCursor=false なら物理カーソル位置を undefined にして隠す。
  it('hides the physical cursor when showCursor is false', () => {
    const buffer = createBuffer();

    render(
      <BaseTextInput buffer={buffer} onSubmit={vi.fn()} showCursor={false} />,
    );

    expect(mockSetCursorPosition).toHaveBeenCalledWith(undefined);
  });

  // 【補足】アンマウント時のカーソル後始末は useCursor フック側に任せ、コンポーネントが自分で呼ばないこと（二重処理防止）。
  it('leaves cursor cleanup to the useCursor hook', () => {
    const buffer = createBuffer();
    const { unmount } = render(
      <BaseTextInput buffer={buffer} onSubmit={vi.fn()} />,
    );

    mockSetCursorPosition.mockClear();
    unmount();

    expect(mockSetCursorPosition).not.toHaveBeenCalled();
  });

  // 【補足】物理カーソルの画面座標の計算例:
  //   - 要素の絶対位置 = 親をたどった相対位置の合計 → top 2+5+11=18、left 3+7+13=23
  //   - x = 23 + プロンプト記号の幅 2 + カーソル前の文字列 "ab😀" の表示幅 4（絵文字は全角で幅 2）= 29
  //   - y = 18 + (カーソル行 2 − スクロール位置 1) + 枠線分 1 = 20 【推測: 枠線分の 1】
  it('positions the physical cursor from absolute Ink DOM position', () => {
    const root = createElement(2, 3);
    const parent = createElement(5, 7, root);
    const child = createElement(11, 13, parent);

    expect(
      getPhysicalCursorPosition(child, {
        hasMeasured: true,
        showCursor: true,
        cursorVisualRow: 2,
        cursorVisualCol: 3,
        scrollVisualRow: 1,
        linesToRender: ['', 'ab😀cd'],
        prefixWidth: 2,
      }),
    ).toEqual({ x: 29, y: 20 });
  });

  // 【補足】入力欄の上枠線の右上に表示するラベル（セッション名など）が、端末幅に収まるように省略されること。
  // 中国語などの全角文字は表示幅 2 として計算する（stringWidth）。幅が狭すぎるとラベルを出さず枠線だけにする。
  // process.stdout.columns を一時的に書き換え、finally で元のプロパティ定義に戻す。
  it.each([
    { columns: 11, label: 'session', expectedLabel: 'sessi…' },
    { columns: 12, label: '会话标题', expectedLabel: '会话标…' },
    { columns: 20, label: 'session', expectedLabel: 'session' },
    { columns: 4, label: 'session', expectedLabel: '' },
  ])(
    'keeps the top border within $columns columns for "$label"',
    ({ columns, label, expectedLabel }) => {
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        process.stdout,
        'columns',
      );
      Object.defineProperty(process.stdout, 'columns', {
        configurable: true,
        value: columns,
      });

      try {
        const { lastFrame } = render(
          <BaseTextInput
            buffer={createBuffer()}
            onSubmit={vi.fn()}
            topRightLabel={label}
          />,
        );
        const topBorderLine = lastFrame()?.split('\n')[0] ?? '';

        expect(stringWidth(topBorderLine)).toBe(columns);
        if (expectedLabel) {
          expect(topBorderLine).toContain(` ${expectedLabel} `);
        } else {
          expect(topBorderLine).toBe('─'.repeat(columns));
        }
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(process.stdout, 'columns', originalDescriptor);
        } else {
          Reflect.deleteProperty(process.stdout, 'columns');
        }
      }
    },
  );
});

// 【補足】getAbsolutePosition: Ink の DOM ノードの画面上の絶対位置を、親ノードの相対位置を足し合わせて求める関数。
describe('getAbsolutePosition', () => {
  it('returns undefined for a missing node', () => {
    expect(getAbsolutePosition(null)).toBeUndefined();
  });

  it('sums computed layout offsets across parent nodes', () => {
    const root = createElement(2, 3);
    const parent = createElement(5, 7, root);
    const child = createElement(11, 13, parent);

    expect(getAbsolutePosition(child)).toEqual({ top: 18, left: 23 });
  });

  // 【補足】yogaNode を持たないノード（テキストノードなど）は加算をスキップする。
  it('skips nodes without yogaNode in the parent chain', () => {
    const root = createElement(2, 3);
    const middle = { parentNode: root } as unknown as DOMElement;
    const child = createElement(11, 13, middle);

    expect(getAbsolutePosition(child)).toEqual({ top: 13, left: 16 });
  });

  it('skips nodes whose getComputedLayout returns undefined', () => {
    const root = createElement(2, 3);
    const middle = {
      yogaNode: {
        getComputedLayout: () => undefined,
      },
      parentNode: root,
    } as unknown as DOMElement;
    const child = createElement(11, 13, middle);

    expect(getAbsolutePosition(child)).toEqual({ top: 13, left: 16 });
  });
});

// 【補足】defaultRenderLine: 入力欄の 1 行を描画する既定の関数。カーソル位置の文字を反転表示などで強調する
// 「ソフトウェアカーソル」を描く。カーソルが行末にあるときは空白 1 文字をカーソルとして描く。
describe('defaultRenderLine', () => {
  it('renders the software cursor on the current character', () => {
    const { lastFrame } = render(
      <>
        {defaultRenderLine({
          lineText: 'hello',
          isOnCursorLine: true,
          cursorCol: 2,
          showCursor: true,
          visualLineIndex: 0,
          absoluteVisualIndex: 0,
          buffer: createBuffer(),
          scrollVisualRow: 0,
        })}
      </>,
    );

    expect(lastFrame()).toContain(`he${renderSoftwareCursor('l')}lo`);
  });

  it('renders the software cursor as a trailing space', () => {
    const { lastFrame } = render(
      <>
        {defaultRenderLine({
          lineText: 'hello',
          isOnCursorLine: true,
          cursorCol: 5,
          showCursor: true,
          visualLineIndex: 0,
          absoluteVisualIndex: 0,
          buffer: createBuffer(),
          scrollVisualRow: 0,
        })}
      </>,
    );

    expect(lastFrame()).toContain(`hello${renderSoftwareCursor(' ')}`);
  });
});
