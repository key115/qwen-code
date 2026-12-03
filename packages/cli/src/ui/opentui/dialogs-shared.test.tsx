/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Hook-level tests for useDialogSelect: the numeric quick-select timer
 * lifecycle and the resyncKey cursor re-sync.
 *
 * 日本語
 * useDialogSelect フック単位のテスト: 数字キーによるクイック選択（quick-select）のタイマーの
 * ライフサイクルと、resyncKey によるカーソル位置の再同期。
 */

// 【補足】このファイルの役割: dialogs-shared.tsx の共有ダイアログ部品（DialogSelect コンポーネントと
// useDialogSelect フック、幅計算 dialogAreaWidth / dialogContentWidth）を検証する。
// useDialogSelect は OpenTUI 版の各種選択ダイアログ（モデル選択・権限のスコープ選択・拡張機能など）で共通に使う
// 「矢印キーで移動・Enter で確定・数字キーで直接選択」のロジック。Ink 版 RadioButtonSelect の挙動（ink parity）に揃えている。
// 主な観点: 数字選択のタイマー（vi.useFakeTimers で時間を進める）、描画されていない行を確定しないこと、
// 1 回のキーバッチ内でのカーソル移動、無効（disabled）行の扱い、項目リスト変更時のカーソル追従。
import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 【補足】useKeyboard のモックが登録したハンドラーの配列。テストでは最後に登録されたもの（最新のレンダー）を呼ぶ。
const handlers = vi.hoisted(
  () => [] as Array<(key: { name: string; sequence?: string }) => void>,
);

vi.mock('@opentui/react', async () => ({
  useAppContext: (
    await import('../../test-utils/opentui-catalog.js')
  ).catalogAppContext(handlers),
  useKeyboard: (
    handler: (key: { name: string; sequence?: string }) => void,
  ) => {
    handlers.push(handler);
  },
}));

// 【補足】OpenTUI の JSX ランタイムの代用品。<box>/<text> を div/span にし、id を data-id 属性に残す
// （スクリーンリーダー用の id で選択状態を確認するため）。
const runtime = vi.hoisted(() => ({
  async build() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: Record<string, unknown> | null,
      key?: React.Key,
    ) => {
      if (type === 'box' || type === 'text')
        return React.createElement(
          type === 'text' ? 'span' : 'div',
          { key, 'data-id': props?.['id'] },
          props?.['children'] as React.ReactNode,
        );
      return React.createElement(type as React.ElementType, { ...props, key });
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  },
}));
vi.mock('@opentui/react/jsx-runtime', () => runtime.build());
vi.mock('@opentui/react/jsx-dev-runtime', () => runtime.build());

// theme.ts builds a SyntaxStyle at module scope; the native FFI is
// unavailable in the test runtime.
// 日本語: theme.ts はモジュール読み込み時に SyntaxStyle を作るが、テスト環境ではネイティブ FFI が使えないためスタブにする。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  DialogSelect,
  dialogAreaWidth,
  dialogContentWidth,
  useDialogSelect,
} from './dialogs-shared.js';
import { NUMBER_SELECT_TIMEOUT_MS } from './dialogs-core.js';

// 【補足】ダイアログ領域の幅: 端末幅から左右 2 桁ずつの余白を引き、最大 100 桁に制限する。
describe('dialogAreaWidth', () => {
  it('leaves room for the two-column margins ink puts around every popup', () => {
    expect(dialogAreaWidth(100)).toBe(96);
    expect(dialogAreaWidth(80)).toBe(76);
  });

  it('caps at 100 so a wide terminal does not stretch the border', () => {
    expect(dialogAreaWidth(120)).toBe(100);
    expect(dialogAreaWidth(200)).toBe(100);
  });
});

describe('dialogContentWidth', () => {
  it('drops the frame border and padding on both sides', () => {
    // 92 is the rule width ink's model dialog measures at a 100-column
    // terminal, and a full-width rule has to be spelled out to it because
    // OpenTUI has no single-sided border to draw one with.
    // 日本語
    // 92 は、Ink 版のモデル選択ダイアログが 100 桁の端末で測る罫線の幅。OpenTUI には片側だけの枠線が無いため、
    // 横幅いっぱいの罫線は文字で明示的に描く必要があり、その幅を正しく求める必要がある。
    expect(dialogContentWidth(100)).toBe(92);
    expect(dialogContentWidth(120)).toBe(96);
    expect(dialogContentWidth(4)).toBe(0);
  });
});

const items = Array.from({ length: 15 }, (_, i) => ({
  key: `item-${i}`,
  value: `item-${i}`,
}));

// 【補足】最新のハンドラーに 1 キーを送るヘルパー（1 キーごとに再レンダーされる）。
const press = (key: { name: string; sequence?: string }) => {
  const handler = handlers[handlers.length - 1];
  if (!handler) throw new Error('no keyboard handler registered');
  act(() => handler(key));
};

/** One React batch: the renderer delivers a burst of keys to the handler
 *  registered by the last render, with no re-render in between. （1 回の React バッチ: レンダラーはまとめて届いたキーを最後のレンダーで登録されたハンドラーに渡し、キーの間に再レンダーは入らない） */
const pressBatched = (keys: Array<{ name: string; sequence?: string }>) => {
  const handler = handlers[handlers.length - 1];
  if (!handler) throw new Error('no keyboard handler registered');
  act(() => {
    for (const key of keys) handler(key);
  });
};

// 【補足】数字キーによるクイック選択。1 桁押すとすぐには確定せず、2 桁目を待つタイマー（NUMBER_SELECT_TIMEOUT_MS）を
// 仕掛け、タイムアウトで確定（flush）する。フェイクタイマーで時間を進めて挙動を確認する。
describe('useDialogSelect numeric quick-select', () => {
  beforeEach(() => {
    handlers.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('flushes the pending single-digit selection on timeout', () => {
    const onSelect = vi.fn();
    renderHook(() => useDialogSelect({ items, numbers: true, onSelect }));
    press({ name: '1', sequence: '1' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).toHaveBeenCalledWith('item-0');
  });

  it('rejects a digit whose row falls outside the painted window', () => {
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    // Row 5 is beyond the three-row window: the keystroke is ignored entirely
    // rather than committing a row the user was never shown.
    // 日本語: 5 行目は 3 行のウィンドウの外。ユーザーに一度も見せていない行を確定しないよう、このキー入力は丸ごと無視する。
    press({ name: '5', sequence: '5' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(result.current.activeIndex).toBe(0);

    // A row inside the window still quick-selects.
    // 日本語: ウィンドウ内の行なら引き続きクイック選択できる。
    press({ name: '3', sequence: '3' });
    expect(onSelect).toHaveBeenCalledWith('item-2');
  });

  it('lets a multi-digit number reach a painted row past a scrolled window', () => {
    // Fifteen rows in a three-row window scrolled to rows 11-13: the painted
    // labels read 11. 12. 13., so typing 12 must select the twelfth row. A
    // guard that tests every PREFIX against the window refuses the leading 1
    // (row one is not painted) and clears the buffer, so the row can never be
    // typed; only a completed number is tested.
    // 日本語
    // 15 行を 3 行のウィンドウで表示し、11〜13 行目までスクロールした状態。描画されたラベルは 11. 12. 13. なので、
    // 12 と打てば 12 行目を選ばなければならない。すべての「接頭辞（prefix）」をウィンドウと照合する方式だと、
    // 先頭の 1（1 行目は描画されていない）を拒否してバッファを消してしまい、その行を永遠に打てなくなる。
    // そのため照合するのは打ち終えた数字だけにする。
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    for (let i = 0; i < 12; i++) press({ name: 'down' });
    expect(result.current.activeIndex).toBe(12);
    expect(result.current.scrollOffset).toBe(10);

    press({ name: '1', sequence: '1' });
    // The prefix's own row (1) is unpainted, so the highlight must not move
    // and no flush is armed — but the buffer survives for the next digit.
    // 日本語: 接頭辞 1 の行は描画されていないのでハイライトは動かず、確定タイマーも仕掛けない。ただし次の桁のためにバッファは残す。
    expect(result.current.activeIndex).toBe(12);
    press({ name: '2', sequence: '2' });

    expect(onSelect).toHaveBeenCalledWith('item-11');
  });

  it('expires a refused prefix, so it cannot complete against a later digit', () => {
    // Fifteen rows in a three-row window scrolled to rows 11-13: the leading
    // 1 addresses row one, which is unpainted, so it is kept only as a
    // prefix. With no expiry the buffer outlives the keystroke sequence, and
    // a 1 pressed a minute later completes 11 — committing a row the second
    // keystroke never addressed.
    // 日本語
    // 同じく 11〜13 行目までスクロールした状態。先頭の 1 は描画されていない 1 行目を指すので、接頭辞としてだけ保持される。
    // 有効期限がないとバッファがキー入力の一連の流れより長生きし、1 分後に押した 1 で 11 が成立してしまう
    // （2 回目のキー入力が意図していない行を確定してしまう）。
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    for (let i = 0; i < 12; i++) press({ name: 'down' });
    expect(result.current.scrollOffset).toBe(10);

    press({ name: '1', sequence: '1' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    press({ name: '1', sequence: '1' });

    expect(onSelect).not.toHaveBeenCalled();
    expect(result.current.activeIndex).toBe(12);
  });

  it('disarms the pending flush when a follow-up digit leaves the window', () => {
    const onSelect = vi.fn();
    renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    press({ name: '1', sequence: '1' });
    // '12' addresses row twelve, outside the three-row window: the buffer
    // resets and the pending timer must not fire a stale commit.
    // 日本語: '12' は 12 行目を指し 3 行のウィンドウの外。バッファはリセットされ、保留中のタイマーが古い確定を実行してはならない。
    press({ name: '2', sequence: '2' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('disarms the pending flush when a follow-up digit is invalid', () => {
    const onSelect = vi.fn();
    renderHook(() => useDialogSelect({ items, numbers: true, onSelect }));
    press({ name: '1', sequence: '1' });
    // '19' is out of range: the buffer resets and the pending timer must
    // not fire a stale commit of the pre-digit highlight.
    // 日本語: '19' は範囲外。バッファはリセットされ、保留中のタイマーが数字入力前のハイライトを確定してはならない。
    press({ name: '9', sequence: '9' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('refuses the pending flush when the window shrank past the highlight', () => {
    // The digit armed the flush against the window it was typed into. A
    // resize inside the timeout window can leave the highlight unpainted,
    // and the flush would then commit it with no row on screen to show for
    // the choice.
    // 日本語
    // 数字キーは、入力された時点のウィンドウを前提に確定タイマーを仕掛けている。タイムアウトまでの間に
    // リサイズでハイライト行が描画されなくなると、画面に表示されていない選択を確定してしまう。
    const onSelect = vi.fn();
    const { rerender } = renderHook(
      ({ maxItemsToShow }: { maxItemsToShow: number }) =>
        useDialogSelect({ items, numbers: true, maxItemsToShow, onSelect }),
      { initialProps: { maxItemsToShow: items.length } },
    );
    press({ name: '1', sequence: '1' });
    rerender({ maxItemsToShow: 0 });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  // 【補足】React の StrictMode は開発時にエフェクトを 2 回実行する。タイマーが二重に仕掛けられて onSelect が 2 回呼ばれないことを確認する。
  // （R2-1 などはレビュー指摘の番号と思われる【推測】）
  it('fires onSelect exactly once on the timeout flush (R2-1, StrictMode)', () => {
    const onSelect = vi.fn();
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <React.StrictMode>{children}</React.StrictMode>
    );
    renderHook(() => useDialogSelect({ items, numbers: true, onSelect }), {
      wrapper: Wrapper,
    });
    press({ name: '1', sequence: '1' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('item-0');
  });
});

// 【補足】1 回のキーバッチ（再レンダーなし）の中でもカーソル位置が正しく更新されることの検証。
// 実装側は ref で最新のカーソル位置を持ち、state の反映を待たずに次のキーを処理する。
describe('useDialogSelect cursor within one key batch', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('ignores the arrows while the budget paints no rows', () => {
    // The zero-row budget that refuses Enter has no painted row for the
    // arrows to reach either: highlightIndex fires onHighlight, and on a
    // highlight-driven step like the scope one that alone retargets what the
    // next Enter writes.
    // 日本語
    // 表示行数 0 の予算では Enter を拒否するが、矢印キーで移動できる描画済みの行もない。highlightIndex は
    // onHighlight を呼ぶので、スコープ選択のようにハイライトに連動するステップでは、それだけで次の Enter が
    // 書き込む対象が変わってしまう。
    const onHighlight = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({
        items,
        numbers: false,
        maxItemsToShow: 0,
        onHighlight,
      }),
    );
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(0);
    expect(onHighlight).not.toHaveBeenCalled();
  });

  it('moves the highlight once per arrow key in a single batch', () => {
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: false }),
    );
    pressBatched([{ name: 'down' }, { name: 'down' }, { name: 'down' }]);
    expect(result.current.activeIndex).toBe(3);
  });

  it('selects the row the batch arrows reached, not the pre-batch one', () => {
    const onSelect = vi.fn();
    renderHook(() => useDialogSelect({ items, numbers: false, onSelect }));
    pressBatched([
      { name: 'down' },
      { name: 'down' },
      { name: 'return', sequence: '\r' },
    ]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('item-2');
  });

  it('refuses Enter when the batch walked the highlight off the painted row', () => {
    // One painted row, held ↓: the burst writes the cursor through its ref
    // while `scrollOffset` stays at the value this render painted with, and
    // no render happens between the keys, so Enter would commit a row the
    // screen never showed as highlighted.
    // 日本語
    // 描画行は 1 行で、↓ を押し続けた状態。バーストではカーソルは ref を通じて更新されるが、`scrollOffset` は
    // このレンダーで描画したときの値のまま。キーの間にレンダーが入らないので、Enter は画面上で一度も
    // ハイライト表示されなかった行を確定してしまう。それを拒否すること。
    const onSelect = vi.fn();
    renderHook(() =>
      useDialogSelect({
        items,
        numbers: false,
        maxItemsToShow: 1,
        initialIndex: items.length - 1,
        onSelect,
      }),
    );
    pressBatched([
      { name: 'down' },
      { name: 'down' },
      { name: 'return', sequence: '\r' },
    ]);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

// 【補足】setActiveIndex（Ink の SET_ACTIVE_INDEX と同等）の検証。プログラムからの直接指定では無効行にも移動できるが、
// 矢印キー相当の highlightIndex は無効行を飛ばす。無効行で Enter を押しても何も起きない。
describe('useDialogSelect setActiveIndex (ink SET_ACTIVE_INDEX parity)', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('labels a real disabled row and keeps Enter a no-op on it', () => {
    // 【補足】見出し（Marketplaces）のような無効行が、スクリーンリーダー用の id で「無効」と表示されることも確認する。
    const mixed = [
      { key: 'heading', value: 'Marketplaces', disabled: true },
      { key: 'live', value: 'Add new' },
    ];
    const onSelect = vi.fn();
    let focusDisabled = () => {};
    function List() {
      const selection = useDialogSelect({ items: mixed, onSelect });
      focusDisabled = () => selection.setActiveIndex(0);
      return React.createElement(DialogSelect, {
        items: mixed,
        activeIndex: selection.activeIndex,
        scrollOffset: selection.scrollOffset,
        onSelectIndex: selection.selectIndex,
      });
    }
    const { container } = render(React.createElement(List));
    expect(container.textContent).toContain('Marketplaces');
    expect(container.textContent).toContain('Add new');
    const disabled = container.querySelector(
      '[data-id="screen-reader-unselected-option-disabled"]',
    );
    expect(disabled?.textContent).toContain('Marketplaces');
    expect(
      container.querySelector('[data-id="screen-reader-selected-option"]')
        ?.textContent,
    ).toContain('Add new');
    act(() => focusDisabled());
    expect(disabled?.getAttribute('data-id')).toBe(
      'screen-reader-selected-option-disabled',
    );
    press({ name: 'return', sequence: '\r' });
    expect(onSelect).not.toHaveBeenCalled();
    press({ name: 'down' });
    press({ name: 'return', sequence: '\r' });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('Add new');
  });

  it('setActiveIndex can land on a disabled row (R2-2)', () => {
    const mixed = [
      { key: 'a', value: 'a' },
      { key: 'b', value: 'b', disabled: true },
      { key: 'c', value: 'c' },
    ];
    const { result } = renderHook(() =>
      useDialogSelect({ items: mixed, numbers: false }),
    );
    expect(result.current.activeIndex).toBe(0);
    // A one-row step toward the disabled row must not get stuck — ink's
    // SET_ACTIVE_INDEX accepts any in-range index.
    // 日本語: 無効行へ 1 行ずつ移動する操作が止まってはならない。Ink の SET_ACTIVE_INDEX は範囲内のどの位置も受け付ける。
    act(() => result.current.setActiveIndex(1));
    expect(result.current.activeIndex).toBe(1);
    act(() => result.current.setActiveIndex(2));
    expect(result.current.activeIndex).toBe(2);
  });

  it('highlightIndex still skips disabled rows (arrow-key semantics)', () => {
    const mixed = [
      { key: 'a', value: 'a' },
      { key: 'b', value: 'b', disabled: true },
      { key: 'c', value: 'c' },
    ];
    const { result } = renderHook(() =>
      useDialogSelect({ items: mixed, numbers: false }),
    );
    act(() => result.current.highlightIndex(1));
    expect(result.current.activeIndex).toBe(0);
  });
});

// 【補足】resyncKey: ダイアログ内の表示（ビュー）が切り替わったことを示すキー。値が変わったときだけ initialIndex を
// 再適用し、同じキーでの再レンダーではユーザーが動かしたカーソルを保持する。
describe('useDialogSelect resyncKey', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('re-applies initialIndex when the key changes, not on every render', () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (props: { resyncKey: string; initialIndex: number }) =>
        useDialogSelect({ items, numbers: false, onSelect, ...props }),
      { initialProps: { resyncKey: 'mount', initialIndex: 0 } },
    );
    expect(result.current.activeIndex).toBe(0);

    rerender({ resyncKey: 'scope-select', initialIndex: 1 });
    expect(result.current.activeIndex).toBe(1);

    // The user moves within the re-synced view; same key must not reset.
    // 日本語: ユーザーが再同期後のビュー内で移動した場合、同じキーのままならリセットしてはならない。
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(2);
    rerender({ resyncKey: 'scope-select', initialIndex: 1 });
    expect(result.current.activeIndex).toBe(2);
  });

  it('disarms an armed numeric flush on view swap (R4-3)', () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      const { rerender } = renderHook(
        (props: { resyncKey: string }) =>
          useDialogSelect({ items, numbers: true, onSelect, ...props }),
        { initialProps: { resyncKey: 'mount' } },
      );
      // Arm a digit flush in the first view.
      // 日本語: 最初のビューで数字の確定タイマーを仕掛ける。
      press({ name: '1', sequence: '1' });
      // Tab to another view before the flush timeout fires.
      // 日本語: タイムアウト前に Tab で別のビューへ切り替える。
      rerender({ resyncKey: 'scope-select' });
      act(() => {
        vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
      });
      // The stale flush must not commit a selection in the new view.
      // 日本語: 古い確定タイマーが新しいビューで選択を確定してはならない。
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】項目リストが変わったときのカーソル再同期（Ink の INITIALIZE と同等）。
// アクティブな項目を key で追いかけ、その key が消えたら初期位置へ戻す。
describe('useDialogSelect items re-sync (ink INITIALIZE parity)', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('clamps the cursor when the list shrinks below activeIndex', () => {
    const onSelect = vi.fn();
    const shrinking = items.slice(0, 3);
    const { result, rerender } = renderHook(
      (props: { items: typeof items }) =>
        useDialogSelect({ items: props.items, numbers: false, onSelect }),
      { initialProps: { items: shrinking } },
    );
    press({ name: 'down' });
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(2);

    // Uninstalling the last row: the cursor's item key is gone, ink falls
    // back to the initial index instead of stranding it past the end.
    // 日本語: 最後の行をアンインストールした場合。カーソルの項目の key が消えるので、Ink は末尾の外に取り残さず初期位置へ戻す。
    rerender({ items: items.slice(0, 2) });
    expect(result.current.activeIndex).toBe(0);
    // Enter on the clamped cursor still selects a real row.
    // 日本語: 戻ったカーソルで Enter を押しても実在する行が選ばれる。
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('item-0');
  });

  it('follows the active item by key when the list is reordered', () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (props: { items: typeof items }) =>
        useDialogSelect({ items: props.items, numbers: false, onSelect }),
      { initialProps: { items: items.slice(0, 3) } },
    );
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(1);

    // item-1 moves to the front; the cursor follows the item, not the slot.
    // 日本語: item-1 が先頭へ移動する。カーソルは位置（スロット）ではなく項目を追いかける。
    rerender({ items: [items[1]!, items[0]!, items[2]!] });
    expect(result.current.activeIndex).toBe(0);
  });

  it('keeps the slot when a new array has the same key at the same index', () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (props: { items: typeof items }) =>
        useDialogSelect({ items: props.items, numbers: false, onSelect }),
      { initialProps: { items: items.slice(0, 3) } },
    );
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(1);

    // 【補足】配列が新しく作り直されても、同じ位置に同じ key があればカーソル位置はそのまま。
    rerender({ items: [...items.slice(0, 3)] });
    expect(result.current.activeIndex).toBe(1);
  });
});
