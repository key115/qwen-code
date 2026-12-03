/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHookWithProviders } from '../../test-utils/render.js';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import { useHistorySearch } from './useHistorySearch.js';

// 【補足】このファイルの役割: ./useHistorySearch.ts の単体テスト。
// useHistorySearch は入力欄の「履歴検索オーバーレイ」（シェルモードの Ctrl+R 逆方向検索や、過去のチャット送信文の検索）の
// ライフサイクルを管理するフック。ui/components/InputPrompt.tsx から、シェル履歴用とメッセージ履歴用に 2 回呼ばれる。
// 提供する操作:
//   - enter(): 検索を開始し、取り消し用に入力欄のテキストとカーソル位置を保存する
//   - cancel(): 保存していたテキストに戻して閉じる（Esc）
//   - finish(): テキストを戻さずに閉じる（候補を確定・送信した後）
//   - resolveSubmitText(): 候補を選択中ならその値、なければ入力中のテキストを返す
// 候補の絞り込み自体は useReverseSearchCompletion が担当し、入力のたびにデバウンス（debounce）して実行される。

const HISTORY = ['ls -l', 'echo hello', 'echo world', 'git status'];

// 【補足】実物の TextBuffer（入力欄の編集状態）と useHistorySearch を組み合わせたテスト用フック。
// モックではなく本物のバッファーを使うことで、cancel() による復元などを実際のテキストで確認できる。
function useHarness(initialText: string, history: readonly string[]) {
  const buffer = useTextBuffer({
    initialText,
    initialCursorOffset: initialText.length,
    viewport: { width: 80, height: 20 },
    onChange: () => {},
  });
  const search = useHistorySearch(buffer, history);
  return { buffer, search };
}

describe('useHistorySearch', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】初期状態では検索は非アクティブで、候補リストも表示されないこと。
  it('starts inactive and exposes a completion engine', async () => {
    const { result } = await renderHookWithProviders(() =>
      useHarness('', HISTORY),
    );
    expect(result.current.search.active).toBe(false);
    expect(result.current.search.completion.showSuggestions).toBe(false);
  });

  // 【補足】enter() で検索がアクティブになること（スナップショットの効果は次の cancel テストで確認する）。
  it('enter() activates the overlay and snapshots buffer state', async () => {
    const { result } = await renderHookWithProviders(() =>
      useHarness('echo', HISTORY),
    );

    act(() => {
      result.current.search.enter();
    });

    expect(result.current.search.active).toBe(true);
  });

  // 【補足】検索中に入力欄が書き換わっても、cancel() で検索開始前のテキスト（'original text'）に戻ること。
  // Esc で検索をやめたときに、ユーザーが書きかけていた入力が失われないようにするため。
  it('cancel() restores buffer text and deactivates', async () => {
    const { result } = await renderHookWithProviders(() =>
      useHarness('original text', HISTORY),
    );

    act(() => {
      result.current.search.enter();
    });
    // While search is active the user typically types a query that mutates
    // the buffer; simulate that here.
    // 検索中は通常、検索語の入力によってバッファーが変化します。
    // その操作を再現します。
    act(() => {
      result.current.buffer.setText('echo');
    });
    expect(result.current.buffer.text).toBe('echo');

    act(() => {
      result.current.search.cancel();
    });

    expect(result.current.search.active).toBe(false);
    expect(result.current.buffer.text).toBe('original text');
  });

  // 【補足】finish() は確定操作なので、検索中に変わったテキストをそのまま残して閉じること。
  it('finish() closes without restoring', async () => {
    const { result } = await renderHookWithProviders(() =>
      useHarness('echo', HISTORY),
    );

    act(() => {
      result.current.search.enter();
    });
    act(() => {
      result.current.buffer.setText('echo world');
    });

    act(() => {
      result.current.search.finish();
    });

    expect(result.current.search.active).toBe(false);
    // Buffer is NOT restored.
    // バッファーは復元されません。
    expect(result.current.buffer.text).toBe('echo world');
  });

  // 【補足】候補を何も選んでいない（候補計算前）ときは、入力欄のテキストがそのまま送信対象になること。
  it('resolveSubmitText falls back to buffer text when nothing selected', async () => {
    const { result } = await renderHookWithProviders(() =>
      useHarness('typed query', HISTORY),
    );

    act(() => {
      result.current.search.enter();
    });

    expect(result.current.search.resolveSubmitText()).toBe('typed query');
  });

  // 【補足】候補が選択されているときは、入力欄ではなく選択中の候補の値を送信対象にすること。
  // 手順: initialProps で非アクティブのまま描画 → rerender で active: true にして描画中に enter() を呼ぶ →
  // 偽タイマーを 300ms 進めて候補計算（デバウンス）を完了させる → 候補が表示され、先頭が選択されていることを確認。
  // 'echo' は HISTORY の 'echo hello' / 'echo world' に一致する。
  it('resolveSubmitText returns the active suggestion value when one is selected', async () => {
    const { result, rerender } = await renderHookWithProviders(
      (props: { active: boolean }) => {
        const harness = useHarness('echo', HISTORY);
        if (props.active && !harness.search.active) {
          harness.search.enter();
        }
        return harness;
      },
      { initialProps: { active: false } },
    );

    rerender({ active: true });
    // Allow useReverseSearchCompletion's debounced effect to settle.
    // useReverseSearchCompletion のデバウンスされた副作用が実行されるまで待ちます。
    act(() => {
      vi.advanceTimersByTime(300);
    });

    const { suggestions, activeSuggestionIndex, showSuggestions } =
      result.current.search.completion;
    expect(showSuggestions).toBe(true);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(activeSuggestionIndex).toBeGreaterThanOrEqual(0);
    expect(result.current.search.resolveSubmitText()).toBe(
      suggestions[activeSuggestionIndex].value,
    );
  });
});
