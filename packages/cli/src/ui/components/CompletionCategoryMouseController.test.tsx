/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: <CompletionCategoryMouseController />（CompletionCategoryMouseController.tsx）のテスト。
// 入力補完候補の上部に並ぶカテゴリ（all / file / session）を、マウスの左クリックで切り替えるための
// 不可視のコントローラー部品。マウスイベントの購読（useMouseEvents）と、クリック位置にある要素の判定
// （findElementAtMouseEvent）をモックし、登録されたハンドラーを直接呼び出して挙動を検証する。
// 上の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM 環境で React を描画する指定。
import { type MutableRefObject } from 'react';
import { type DOMElement } from 'ink';
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompletionCategoryMouseController } from './CompletionCategoryMouseController.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { type MouseEvent } from '../utils/mouse.js';
import { findElementAtMouseEvent } from '../utils/mouse-hit.js';

// 【補足】3 つの依存をすべて vi.fn() に置き換える。各テストで戻り値を指定する。
vi.mock('../hooks/useMouseEvents.js', () => ({ useMouseEvents: vi.fn() }));
vi.mock('../hooks/useTerminalSize.js', () => ({ useTerminalSize: vi.fn() }));
vi.mock('../utils/mouse-hit.js', () => ({ findElementAtMouseEvent: vi.fn() }));

// 【補足】React の ref（{ current: 値 } という形のオブジェクト）を手軽に作るヘルパー。
// `<T,>` の末尾カンマは、TSX ファイルでジェネリクスが JSX タグと誤解されないための書き方。
const ref = <T,>(current: T): MutableRefObject<T> => ({ current });

// 【補足】既定値を補ったマウスイベントを作るヘルパー。name（イベント種別）だけは必須。
function makeEvent(
  partial: Partial<MouseEvent> & Pick<MouseEvent, 'name'>,
): MouseEvent {
  return {
    col: 1,
    row: 1,
    shift: false,
    meta: false,
    ctrl: false,
    button: 'left',
    ...partial,
  } as MouseEvent;
}

describe('CompletionCategoryMouseController', () => {
  const containerNode = { tag: 'container' } as unknown as DOMElement;
  const categoryNodes = [
    { tag: 'all' },
    { tag: 'file' },
    { tag: 'session' },
  ] as unknown as DOMElement[];
  const categories = ['all', 'file', 'session'] as const;
  let onSelectCategory: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    onSelectCategory = vi.fn();
    vi.mocked(useTerminalSize).mockReturnValue({ rows: 40, columns: 80 });
    vi.mocked(findElementAtMouseEvent).mockReturnValue(null);
  });

  // 【補足】コンポーネントを描画し、useMouseEvents に渡されたハンドラー関数（1 番目の引数）を取り出して返す。
  // 同時に 2 番目の引数（オプション）で、マウス追跡が有効でボタン操作を追跡する設定になっていることを確認する。
  function mountAndGetHandler(): (event: MouseEvent) => void {
    render(
      <CompletionCategoryMouseController
        containerRef={ref(containerNode)}
        categoryRefs={ref(categoryNodes)}
        categories={categories}
        onSelectCategory={onSelectCategory}
      />,
    );
    const call = vi.mocked(useMouseEvents).mock.calls.at(-1)!;
    expect(call[1]).toMatchObject({ isActive: true, tracking: 'button' });
    return call[0];
  }

  // 【補足】クリック位置の要素がインデックス 2（session）と判定されたら、そのカテゴリを選択する。
  it('selects the exact category under a left click', () => {
    vi.mocked(findElementAtMouseEvent).mockReturnValue(2);
    const handler = mountAndGetHandler();

    handler(makeEvent({ name: 'left-press', col: 19, row: 5 }));

    expect(onSelectCategory).toHaveBeenCalledWith('session');
  });

  // 【補足】どのカテゴリにも当たらない（findElementAtMouseEvent が null）クリックは無視する。
  it('ignores clicks outside category bounds', () => {
    const handler = mountAndGetHandler();

    handler(makeEvent({ name: 'left-press', col: 18, row: 5 }));
    handler(makeEvent({ name: 'left-press', col: 9, row: 5 }));
    handler(makeEvent({ name: 'left-press', col: 19, row: 6 }));

    expect(onSelectCategory).not.toHaveBeenCalled();
  });

  // 【補足】押下（press）以外のマウス移動やボタンを離すイベントでは選択しない。
  it('ignores non-press mouse events', () => {
    vi.mocked(findElementAtMouseEvent).mockReturnValue(2);
    const handler = mountAndGetHandler();

    handler(makeEvent({ name: 'move', col: 19, row: 5 }));
    handler(makeEvent({ name: 'left-release', col: 19, row: 5 }));

    expect(onSelectCategory).not.toHaveBeenCalled();
  });

  // 【補足】当たり判定に渡す画面の高さとして端末の行数（40）を使うことを確認する。
  // 描画フレームが端末より大きくはみ出した場合でも、座標計算がずれないようにするため。
  it('uses terminal height when the composited frame overflows', () => {
    vi.mocked(findElementAtMouseEvent).mockReturnValue(2);
    const handler = mountAndGetHandler();

    handler(makeEvent({ name: 'left-press', col: 19, row: 5 }));

    expect(findElementAtMouseEvent).toHaveBeenCalledWith(
      containerNode,
      categoryNodes,
      expect.objectContaining({ col: 19, row: 5 }),
      40,
      'rect',
    );
    expect(onSelectCategory).toHaveBeenCalledWith('session');
  });
});
