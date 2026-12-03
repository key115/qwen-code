/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SuggestionsDisplay, type Suggestion } from './SuggestionsDisplay.js';
import { RowMouseController } from './shared/RowMouseController.js';
import { CompletionCategoryMouseController } from './CompletionCategoryMouseController.js';

// 【補足】このファイルの役割: 補完候補一覧（SuggestionsDisplay.tsx）のマウス操作の「配線」を検証するテスト。
// 実際のマウスイベント処理は RowMouseController（行のホバー/クリック）と
// CompletionCategoryMouseController（カテゴリタブのクリック）が担当するので、両方を null を返す
// モックコンポーネントに差し替え、「どの条件でマウントされ、どんな props が渡されるか」だけを確認する。
// ファイル先頭の @vitest-environment jsdom は、DOM ノード（ref.current）を扱うためにブラウザ風環境で実行する指定。
vi.mock('./shared/RowMouseController.js', () => ({
  RowMouseController: vi.fn(() => null),
}));
vi.mock('./CompletionCategoryMouseController.js', () => ({
  CompletionCategoryMouseController: vi.fn(() => null),
}));

// 【補足】テスト用のスラッシュコマンド候補 3 件。
const suggestions: Suggestion[] = [
  { label: 'help', value: 'help' },
  { label: 'clear', value: 'clear' },
  { label: 'model', value: 'model' },
];

describe('SuggestionsDisplay mouse wiring', () => {
  // 【補足】vi.fn() の呼び出し履歴がテスト間で混ざらないよう、毎回クリアする。
  beforeEach(() => vi.clearAllMocks());

  // 【補足】マウス有効かつコールバックありなら RowMouseController がマウントされ、スクロール位置と
  // コールバックがそのまま渡されることを確認。mock.calls[0][0] は「1 回目の呼び出しの第 1 引数」= props。
  it('mounts RowMouseController with the scroll offset + callbacks when enabled', () => {
    const onHoverIndex = vi.fn();
    const onSelectIndex = vi.fn();
    render(
      <SuggestionsDisplay
        suggestions={suggestions}
        activeIndex={0}
        isLoading={false}
        width={60}
        scrollOffset={2}
        userInput=""
        mode="slash"
        mouseEnabled
        onHoverIndex={onHoverIndex}
        onSelectIndex={onSelectIndex}
      />,
    );
    expect(RowMouseController).toHaveBeenCalled();
    const props = vi.mocked(RowMouseController).mock.calls[0][0];
    // scrollOffset is the index of the first visible suggestion (startIndex),
    // so RowMouseController maps visible position → original suggestion index.
    //
    // 日本語
    // scrollOffset は表示中の最初の候補のインデックス（startIndex）。RowMouseController はこれを使って
    // 「画面上の何行目か」を「元の候補配列の何番目か」に変換する。
    expect(props.scrollOffset).toBe(2);
    expect(props.onHoverIndex).toBe(onHoverIndex);
    expect(props.onSelectIndex).toBe(onSelectIndex);
  });

  // 【補足】mouseEnabled=false なら行マウスコントローラはマウントしない（マウス無効時に余計なイベント処理をしない）。
  it('does not mount RowMouseController when mouse is disabled', () => {
    render(
      <SuggestionsDisplay
        suggestions={suggestions}
        activeIndex={0}
        isLoading={false}
        width={60}
        scrollOffset={0}
        userInput=""
        mode="slash"
        mouseEnabled={false}
        onHoverIndex={vi.fn()}
        onSelectIndex={vi.fn()}
      />,
    );
    expect(RowMouseController).not.toHaveBeenCalled();
  });

  // 【補足】onHoverIndex/onSelectIndex が渡されていなければ、マウスを有効にしてもマウントしない。
  it('does not mount RowMouseController when the callbacks are absent', () => {
    render(
      <SuggestionsDisplay
        suggestions={suggestions}
        activeIndex={0}
        isLoading={false}
        width={60}
        scrollOffset={0}
        userInput=""
        mode="slash"
        mouseEnabled
      />,
    );
    expect(RowMouseController).not.toHaveBeenCalled();
  });

  // 【補足】@ 補完などの reverse モードでカテゴリタブ（All / Files / Sessions）があるとき、カテゴリ用コントローラに
  // 正確なタブ一覧と、各タブの DOM ノード参照（categoryRefs）が渡されることを確認。
  // categoryRefs の各ノードからテキストを取り出し、タブ表示名と順序が一致するかまで検証している（クリック位置の判定に使われるため）。
  it('mounts the category controller with exact tabs when enabled', () => {
    const onSelectCategory = vi.fn();
    render(
      <SuggestionsDisplay
        suggestions={[
          { label: 'a.ts', value: 'a.ts', category: 'file' },
          { label: 'Session', value: 'session:1', category: 'session' },
        ]}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        mouseEnabled
        activeCategory="all"
        availableCategories={['all', 'file', 'session']}
        onSelectCategory={onSelectCategory}
      />,
    );

    expect(CompletionCategoryMouseController).toHaveBeenCalled();
    const props = vi.mocked(CompletionCategoryMouseController).mock.calls[0][0];
    expect(props.categories).toEqual(['all', 'file', 'session']);
    expect(props.containerRef.current).not.toBeNull();
    expect(props.categoryRefs.current).toHaveLength(props.categories.length);
    expect(
      props.categoryRefs.current.map((node) => {
        const textElement = node?.childNodes[0];
        if (!textElement || textElement.nodeName === '#text') return '';

        return textElement.childNodes
          .map((child) => (child.nodeName === '#text' ? child.nodeValue : ''))
          .join('')
          .trim();
      }),
    ).toEqual(['All', 'Files', 'Sessions']);
    expect(props.onSelectCategory).toBe(onSelectCategory);
  });

  // 【補足】マウス無効時はカテゴリ用コントローラもマウントしない。
  it('does not mount the category controller when mouse is disabled', () => {
    render(
      <SuggestionsDisplay
        suggestions={[
          { label: 'a.ts', value: 'a.ts', category: 'file' },
          { label: 'Session', value: 'session:1', category: 'session' },
        ]}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        mouseEnabled={false}
        activeCategory="all"
        availableCategories={['all', 'file', 'session']}
        onSelectCategory={vi.fn()}
      />,
    );

    expect(CompletionCategoryMouseController).not.toHaveBeenCalled();
  });

  // 【補足】onSelectCategory が無ければ、クリックしても何もできないのでマウントしない。
  it('does not mount the category controller without a selection callback', () => {
    render(
      <SuggestionsDisplay
        suggestions={[
          { label: 'a.ts', value: 'a.ts', category: 'file' },
          { label: 'Session', value: 'session:1', category: 'session' },
        ]}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        mouseEnabled
        activeCategory="all"
        availableCategories={['all', 'file', 'session']}
      />,
    );

    expect(CompletionCategoryMouseController).not.toHaveBeenCalled();
  });

  // 【補足】カテゴリが 2 種類（all と file のみ）ではタブバー自体が非表示になるため、コントローラもマウントしない。
  // （SuggestionsDisplay.tsx の showTabBar は availableCategories が 3 個以上のときだけ true。タブが実質 1 つなら切り替える意味がない）
  it('does not mount the category controller when the tab bar is hidden', () => {
    render(
      <SuggestionsDisplay
        suggestions={suggestions}
        activeIndex={0}
        isLoading={false}
        width={80}
        scrollOffset={0}
        userInput=""
        mode="reverse"
        mouseEnabled
        activeCategory="all"
        availableCategories={['all', 'file']}
        onSelectCategory={vi.fn()}
      />,
    );

    expect(CompletionCategoryMouseController).not.toHaveBeenCalled();
  });
});
