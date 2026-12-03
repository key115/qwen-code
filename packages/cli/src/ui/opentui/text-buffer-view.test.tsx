// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: text-buffer-view.ts（ink 共通の TextBuffer と OpenTUI ネイティブの
// TextareaRenderable の間の位置変換）の単体テスト。TextBuffer はコードポイント単位、ネイティブ側は
// 表示セル幅単位（全角・絵文字は幅 2、結合文字は幅 0）で位置を持つため、そのずれを正しく扱えるかを検証する。
// 先頭の `@vitest-environment jsdom` は React フック（renderHook）を動かすための DOM 環境指定。
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextareaRenderable } from '@opentui/core';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import { getCachedStringWidth } from '../utils/textUtils.js';
import {
  nativeOffsetToCodePoint,
  projectTextBuffer,
  replaceNativeSelection,
} from './text-buffer-view.js';

// 【補足】@opentui/core のネイティブライブラリ（FFI 経由の Zig 実装）はテスト環境で使えないため、
// resolveRenderLib() をモックし、encodeUnicode / freeUnicode の呼び出しを記録する。
// vi.hoisted() を使うのは、vi.mock() のファクトリがファイル先頭へ巻き上げられ（hoist）
// import より先に実行されるため、そこから参照する変数も先に用意しておく必要があるから。
const native = vi.hoisted(() => ({ encode: vi.fn(), free: vi.fn() }));
vi.mock('@opentui/core', () => ({
  resolveRenderLib: () => ({
    encodeUnicode: native.encode,
    freeUnicode: native.free,
  }),
}));

// 【補足】encodeUnicode のモックは、渡された文字列全体の表示幅を getCachedStringWidth で計算し、
// 1 要素の配列として返す（実装側は data の width を合計するので、合計値だけ正しければよい）。
beforeEach(() => {
  native.encode.mockReset().mockImplementation((text: string) => ({
    data: [{ width: getCachedStringWidth(text) }],
  }));
  native.free.mockClear();
});

// 【補足】TextareaRenderable の偽物（フェイク）を作る。setText / setCursor / clearSelection は
// 呼び出しを記録しつつ内部状態も更新し、select() でテストからネイティブ側の選択範囲を設定できる。
// `as unknown as TextareaRenderable` は型を無理やり合わせる二段キャスト（Java の強制キャストに近いが
// 実行時チェックはない）。必要なメンバーだけを持つ偽物を本物の型として渡すために使う。
function view(text: string) {
  let selection: { start: number; end: number } | null = null;
  const editor = {
    plainText: text,
    logicalCursor: { row: 0, col: 0 },
    setText: vi.fn((next: string) => {
      editor.plainText = next;
    }),
    setCursor: vi.fn((row: number, col: number) => {
      editor.logicalCursor = { row, col };
      selection = null;
    }),
    getSelection: () => selection,
    clearSelection: vi.fn(() => {
      selection = null;
    }),
    editBuffer: {
      getTextRange: vi.fn<(start: number, end: number) => string>(),
    },
  };
  return {
    native: editor as unknown as TextareaRenderable,
    editor,
    select: (start: number, end: number) => {
      selection = { start, end };
    },
  };
}

// 【補足】本物の useTextBuffer フック（編集状態の持ち主＝owner）を renderHook で動かす。
// カーソルは末尾（コードポイント数）に置く。テストは owner 側の論理位置と view 側の表示位置を見比べる。
function owner(text: string) {
  return renderHook(() =>
    useTextBuffer({
      initialText: text,
      initialCursorOffset: [...text].length,
      viewport: { width: 40, height: 8 },
      isValidPath: () => false,
    }),
  );
}

describe('native view over the Ink edit owner', () => {
  // 【補足】'甲🙂e\u0301' は 4 コードポイント（甲・🙂・e・結合アクセント）で表示幅は 2+2+1+0=5。
  // 論理位置 4（末尾）と 3（結合アクセントの直前）はどちらも表示列 5 になる。
  // 表示列から論理位置を逆算（round-trip）すると 3 が 4 に化けてしまうので、それをしないことを確認する。
  // 位置 3 に 'Z' を挿入でき、undo 後もカーソルが 3 に戻ることまで検証する。
  it('does not round-trip two logical positions sharing the same visible cell', () => {
    const text = '甲🙂e\u0301';
    const buffer = owner(text);
    const projected = view(text);
    projectTextBuffer(projected.native, buffer.result.current, 'unicode');
    expect(projected.editor.logicalCursor).toEqual({ row: 0, col: 5 });
    expect(buffer.result.current.cursor).toEqual([0, 4]);
    act(() => buffer.result.current.moveToOffset(3));
    projectTextBuffer(projected.native, buffer.result.current, 'unicode');
    expect(projected.editor.logicalCursor).toEqual({ row: 0, col: 5 });
    expect(buffer.result.current.cursor).toEqual([0, 3]);
    act(() => buffer.result.current.insert('Z'));
    expect(buffer.result.current.text).toBe('甲🙂eZ\u0301');
    act(() => buffer.result.current.undo());
    expect(buffer.result.current.cursor).toEqual([0, 3]);
  });

  // 【補足】家族の絵文字（ZWJ＝ゼロ幅接合子で 4 人をつないだ 7 コードポイント）は表示上 1 文字・幅 2。
  // 1 文字ずつ測ると幅を過大に数えてしまうため、カーソル前の文字列全体を 1 回で encodeUnicode に渡し、
  // 指定した幅計算方式（'unicode'）が使われること、確保したメモリを 1 回解放することを確認する。
  it('measures the complete ZWJ prefix using the selected native width method', () => {
    const text = '👨‍👩‍👧‍👦';
    const buffer = owner(text);
    const projected = view('');
    projectTextBuffer(projected.native, buffer.result.current, 'unicode');
    expect(native.encode).toHaveBeenCalledExactlyOnceWith(text, 'unicode');
    expect(projected.editor.plainText).toBe(text);
    expect(projected.editor.logicalCursor).toEqual({ row: 0, col: 2 });
    expect(buffer.result.current.cursor).toEqual([0, 7]);
    expect(native.free).toHaveBeenCalledTimes(1);
  });

  // 【補足】マウス・選択範囲のネイティブオフセットは、ネイティブが返す先頭からのテキスト
  // （getTextRange）のコードポイント数で論理位置に変換する。オフセット 4→'甲🙂'(2)、5→'甲🙂e\u0301'(4)。
  // 選択 (4,5) は 'e' と結合アクセントの 2 コードポイントに相当し、それを 'X' に置換できること、
  // その置換が undo/redo 1 回分として扱われることを確認する。
  it('uses returned native prefix text for explicit mouse/selection offsets, including combining marks', () => {
    const text = '甲🙂e\u0301tail';
    const buffer = owner(text);
    const projected = view(text);
    projected.editor.editBuffer.getTextRange.mockImplementation(
      (_start, end) => (end === 4 ? '甲🙂' : '甲🙂e\u0301'),
    );
    expect(nativeOffsetToCodePoint(projected.native, 5)).toBe(4);
    projected.select(4, 5);
    act(() => {
      expect(
        replaceNativeSelection(projected.native, buffer.result.current, 'X'),
      ).toBe(true);
    });
    expect(buffer.result.current.text).toBe('甲🙂Xtail');
    expect(buffer.result.current.cursor).toEqual([0, 3]);
    expect(projected.editor.clearSelection).toHaveBeenCalledTimes(1);
    act(() => buffer.result.current.undo());
    expect(buffer.result.current.text).toBe(text);
    act(() => buffer.result.current.redo());
    expect(buffer.result.current.text).toBe('甲🙂Xtail');
  });

  // 【補足】選択なし・長さ 0 の選択では false を返して何もしないこと。余計な undo 項目が積まれていれば
  // 1 回の undo で 'base' に戻らないので、それで「履歴を汚していない」ことを確かめている。
  it('does not introduce an undo entry for an absent or collapsed native selection', () => {
    const buffer = owner('base');
    const projected = view('base');
    act(() => buffer.result.current.insert('Z'));
    expect(
      replaceNativeSelection(projected.native, buffer.result.current, 'X'),
    ).toBe(false);
    projected.select(2, 2);
    expect(
      replaceNativeSelection(projected.native, buffer.result.current, 'X'),
    ).toBe(false);
    act(() => buffer.result.current.undo());
    expect(buffer.result.current.text).toBe('base');
    expect(projected.editor.editBuffer.getTextRange).not.toHaveBeenCalled();
  });
});
