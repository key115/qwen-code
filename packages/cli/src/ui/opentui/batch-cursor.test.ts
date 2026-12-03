/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Hook-level tests for the mirror every dialog list reads inside a key burst:
 * useBatchSafeCursor for a numeric cursor, useBatchSafeState for any other
 * value.
 *
 * 日本語
 * キー入力の連打（key burst）の最中に各ダイアログのリストが読み取る「ミラー」のフック単位テスト。
 * 数値カーソル用の useBatchSafeCursor と、それ以外の任意の値用の useBatchSafeState を対象とする。
 *
 * 【補足】このファイルの役割: ./batch-cursor.ts の単体テスト。React の useState は更新を
 * 次の再描画まで反映しないため、矢印キーを押しっぱなしにして 1 回の描画バッチ内に複数のキーが
 * 届くと、各キー処理が同じ古い値を読んで「3 回押したのに 1 つしか動かない」ことが起きる。
 * そこで値を useRef（ミラー）にも即時に書き込み、同じバッチ内の次の処理がミラーから最新値を読めるようにする。
 * 主な利用元: OpenTUI 版の dialogs-shared.tsx・dialogs-settings.tsx・input-prompt.tsx・session-picker.tsx など。
 */

import { act, renderHook } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';

describe('useBatchSafeCursor', () => {
  // 【補足】1 回のバッチ内で 3 回「ミラーの値 + 1」を書くと、各書き込みが前の書き込みを読めて 3 になることを検証。
  it('publishes each write to the mirror before the next one reads it', () => {
    const { result } = renderHook(() => useBatchSafeCursor());
    // One React batch, the way the renderer delivers a held arrow: no
    // re-render lands between the writes.
    // 日本語: 押しっぱなしの矢印キーをレンダラーが届けるのと同じく、1 つの React バッチで実行する
    // （書き込みの間に再描画は挟まらない）。
    act(() => {
      result.current.setCursor(result.current.cursorRef.current + 1);
      result.current.setCursor(result.current.cursorRef.current + 1);
      result.current.setCursor(result.current.cursorRef.current + 1);
    });
    expect(result.current.cursor).toBe(3);
  });

  // 【補足】初期値を関数で渡す（遅延初期化 lazy initial value）と、state とミラーの両方に反映されることを検証。
  it('honours a lazy initial value', () => {
    const { result } = renderHook(() => useBatchSafeCursor(() => 7));
    expect(result.current.cursor).toBe(7);
    expect(result.current.cursorRef.current).toBe(7);
  });
});

describe('useBatchSafeState', () => {
  // 【補足】数値以外（ここでは 'a'→'b'→'c' の巡回）でも、ミラー経由なら 2 回の書き込みが正しく積み重なることを検証。
  it('publishes a non-numeric write to the mirror before the next one reads it', () => {
    const { result } = renderHook(() =>
      useBatchSafeState<'a' | 'b' | 'c'>('a'),
    );
    const next = { a: 'b', b: 'c', c: 'a' } as const;
    act(() => {
      result.current.setValue(next[result.current.ref.current]);
      result.current.setValue(next[result.current.ref.current]);
    });
    // Stepping off the state value instead would stop at 'b': both writes
    // would read what the render before the burst held.
    // 日本語: もし state の値から次を計算していたら 'b' で止まってしまう。両方の書き込みが、
    // バースト前の描画時点の値を読むことになるため。
    expect(result.current.value).toBe('c');
  });

  // 【補足】Set のような非プリミティブ値でも遅延初期化が state とミラーの両方に効くことを検証。
  it('honours a lazy initial value', () => {
    const { result } = renderHook(() =>
      useBatchSafeState<ReadonlySet<string>>(() => new Set(['a'])),
    );
    expect([...result.current.value]).toEqual(['a']);
    expect([...result.current.ref.current]).toEqual(['a']);
  });

  // 【補足】ミラーが外部から書き換えられて state とずれても、次の再描画で state の値に戻す
  // （ミラーは state の写しであり、state が正）ことを検証。
  it('pulls a drifted mirror back to the value on the next render', () => {
    const { result, rerender } = renderHook(() => useBatchSafeState('keep'));
    act(() => {
      result.current.ref.current = 'drifted';
    });
    expect(result.current.ref.current).toBe('drifted');

    rerender();

    expect(result.current.ref.current).toBe('keep');
    expect(result.current.value).toBe('keep');
  });
});
