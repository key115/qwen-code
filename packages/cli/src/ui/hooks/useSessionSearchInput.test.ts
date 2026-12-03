/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: セッションピッカーの検索欄の入力処理フック useSessionSearchInput と、
// 「そのキーを検索文字として受け付けるか」の判定関数 isPrintableSearchChar
// （どちらも ./useSessionSearchInput.ts）の単体テスト。
// - 呼び出し元: ./useSessionPicker.ts（/resume や /delete のセッション一覧の検索モード）。
// - 検索欄が空になったら onExitToList が呼ばれ、ピッカーは一覧モードに戻る。
//   「空になった瞬間に 1 回だけ」呼ぶ（最初から空のときや、空のまま削除キーを押したときは呼ばない）
//   のが重要な仕様で、その境界を多くのテストで固定している。
// - 端末ごとに Backspace の送る値（DEL 0x7F / BS 0x08）が違う点や、絵文字のような
//   複数コードポイントの文字（書記素クラスター）を 1 文字として扱う点も検証する。

import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  isPrintableSearchChar,
  useSessionSearchInput,
} from './useSessionSearchInput.js';
import type { Key } from './useKeypress.js';

// 【補足】Key オブジェクトを作る短縮ヘルパー。指定しない項目は既定値（修飾キー無し・空文字列）になる。
function k(overrides: Partial<Key>): Key {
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

// 【補足】isPrintableSearchChar: 修飾キー無しの「表示可能な 1 文字」だけを true にする判定。
// 制御文字・エスケープシーケンス・貼り付け・Ctrl/Meta 付きのキーは検索文字として扱わない。
describe('isPrintableSearchChar', () => {
  it('accepts a single printable ASCII char', () => {
    expect(isPrintableSearchChar(k({ name: 'a', sequence: 'a' }))).toBe(true);
  });

  // 【補足】絵文字は複数のコードポイント（国旗は 2 つ、家族絵文字は ZWJ で連結した 7 つ）で
  // できていても、見た目 1 文字（書記素クラスター / grapheme cluster）なら受け付ける。
  it('accepts one printable emoji grapheme cluster', () => {
    expect(isPrintableSearchChar(k({ name: '', sequence: '🚀' }))).toBe(true);
    expect(isPrintableSearchChar(k({ name: '', sequence: '🇨🇳' }))).toBe(true);
    expect(isPrintableSearchChar(k({ name: '', sequence: '👨‍👩‍👧‍👦' }))).toBe(true);
  });

  it('accepts SPACE — caller decides whether to seed it', () => {
    // The picker's outer handler suppresses leading-whitespace queries
    // separately. The predicate itself only filters by character class.
    // 先頭が空白だけのクエリは、ピッカー外側のハンドラーが別途抑止する。
    // この判定関数自体は文字の種類でのみふるい分ける。
    expect(isPrintableSearchChar(k({ name: 'space', sequence: ' ' }))).toBe(
      true,
    );
  });

  it('rejects Ctrl-modified keys', () => {
    expect(
      isPrintableSearchChar(k({ name: 'a', sequence: 'a', ctrl: true })),
    ).toBe(false);
  });

  it('rejects Meta-modified keys', () => {
    expect(
      isPrintableSearchChar(k({ name: 'a', sequence: 'a', meta: true })),
    ).toBe(false);
  });

  it('rejects bracketed pastes (multi-line content must never seed a query)', () => {
    expect(
      isPrintableSearchChar(k({ name: 'paste', sequence: 'a', paste: true })),
    ).toBe(false);
  });

  it('rejects multi-character sequences (e.g. CSI escape sequences)', () => {
    expect(isPrintableSearchChar(k({ name: 'up', sequence: '[A' }))).toBe(
      false,
    );
  });

  it('rejects empty sequences (synthetic / structural keys)', () => {
    expect(isPrintableSearchChar(k({ name: 'return', sequence: '' }))).toBe(
      false,
    );
  });

  it('rejects control characters below 0x20 (Tab, Enter, Esc)', () => {
    expect(isPrintableSearchChar(k({ name: 'tab', sequence: '\t' }))).toBe(
      false,
    );
    expect(isPrintableSearchChar(k({ name: 'return', sequence: '\r' }))).toBe(
      false,
    );
    expect(isPrintableSearchChar(k({ name: 'escape', sequence: '' }))).toBe(
      false,
    );
  });

  // 【補足】C1 制御文字（U+0080〜U+009F）も表示できないので拒否する。
  it('rejects C1 control characters', () => {
    expect(isPrintableSearchChar(k({ name: 'csi', sequence: '\u009b' }))).toBe(
      false,
    );
    expect(isPrintableSearchChar(k({ name: 'nel', sequence: '\u0085' }))).toBe(
      false,
    );
  });

  it('rejects DEL (0x7F) — Backspace would otherwise slip through', () => {
    expect(isPrintableSearchChar(k({ name: 'backspace', sequence: '' }))).toBe(
      false,
    );
  });
});

// 【補足】削除キーの判定（フック内部の isDeletionKey）を、フック経由で間接的に検証する。
// キー名が付かない生のバイト（DEL 0x7F / BS 0x08）も削除として扱う一方、
// Ctrl や Meta が付いている場合は削除扱いにしない。
describe('isDeletionKey', () => {
  it('recognises DEL byte (0x7F) as a deletion key', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    expect(result.current.searchQuery).toBe('a');
    // Raw DEL byte with no name — the Windows Backspace path
    // 名前の無い生の DEL バイト — Windows で Backspace を押したときの経路
    act(() => {
      result.current.handleSearchKey(k({ name: '', sequence: '\x7f' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('recognises BS byte (0x08) as a deletion key', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'x', sequence: 'x' }));
    });
    expect(result.current.searchQuery).toBe('x');
    // Raw BS byte with no name — alternate Windows Backspace path
    // 名前の無い生の BS バイト — Windows の Backspace のもう 1 つの経路
    act(() => {
      result.current.handleSearchKey(k({ name: '', sequence: '\b' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('does not treat DEL/BS byte as a printable char', () => {
    expect(isPrintableSearchChar(k({ name: '', sequence: '\x7f' }))).toBe(
      false,
    );
    expect(isPrintableSearchChar(k({ name: '', sequence: '\b' }))).toBe(false);
  });

  it('does not treat Ctrl+H (BS byte with ctrl) as a deletion key', () => {
    // Ctrl+H delivers name:'h', ctrl:true, sequence:'\b' on many terminals.
    // The byte fallback must not fire when a modifier is active.
    // 多くの端末で Ctrl+H は name:'h', ctrl:true, sequence:'\b' として届く。
    // 修飾キーが押されているときは、バイト値による代替判定を発動させてはならない。
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    expect(result.current.searchQuery).toBe('a');
    // Ctrl+H must be swallowed, not treated as Backspace
    // Ctrl+H は Backspace として扱わず、黙って無視しなければならない
    act(() => {
      result.current.handleSearchKey(
        k({ name: 'h', sequence: '\b', ctrl: true }),
      );
    });
    expect(result.current.searchQuery).toBe('a');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('does not treat Meta+BS byte as a deletion key', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    expect(result.current.searchQuery).toBe('a');
    act(() => {
      result.current.handleSearchKey(
        k({ name: '', sequence: '\x7f', meta: true }),
      );
    });
    expect(result.current.searchQuery).toBe('a');
    expect(onExitToList).not.toHaveBeenCalled();
  });
});

describe('useSessionSearchInput', () => {
  // Each keystroke gets its own act() — terminal events arrive in
  // separate render cycles, and the ref-backed setter fires
  // onExitToList synchronously within the state updater when it
  // detects a non-empty → empty transition. Batching multiple keys
  // into one act() collapses the intermediate states the setter
  // needs to observe.
  // キー入力ごとに act() を分ける — 端末のイベントは別々の描画サイクルで届き、ref で裏打ちされた
  // setter は「空でない → 空」への遷移を検出すると、state の更新関数の中で同期的に onExitToList を呼ぶ。
  // 複数のキーを 1 つの act() にまとめると、setter が観測すべき途中の状態がつぶれてしまう。

  it('starts with an empty query', () => {
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList: vi.fn() }),
    );
    expect(result.current.searchQuery).toBe('');
  });

  it('does not fire onExitToList on initial mount with the default empty query', () => {
    // Pin the prev-ref guard: the setter must distinguish "started
    // empty" from "transitioned to empty". Without the guard, every
    // mount with a default-empty query would falsely call the parent
    // out of search mode before search ever started.
    // 直前値の ref によるガードを固定する: setter は「最初から空」と「空に遷移した」を区別しなければならない。
    // このガードが無いと、既定値の空クエリでマウントするたびに、検索が始まってもいないのに
    // 親を誤って検索モードから抜けさせてしまう。
    const onExitToList = vi.fn();
    renderHook(() => useSessionSearchInput({ onExitToList }));
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('appends a printable char to the query', () => {
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList: vi.fn() }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    expect(result.current.searchQuery).toBe('a');
  });

  it('accumulates printable chars across separate keystrokes', () => {
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList: vi.fn() }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'b', sequence: 'b' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'c', sequence: 'c' }));
    });
    expect(result.current.searchQuery).toBe('abc');
  });

  it('Backspace pops one char without exiting while query stays non-empty', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'b', sequence: 'b' }));
    });
    expect(result.current.searchQuery).toBe('ab');

    act(() => {
      result.current.handleSearchKey(k({ name: 'backspace', sequence: '' }));
    });
    expect(result.current.searchQuery).toBe('a');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  // 【補足】Backspace は UTF-16 の 1 単位ではなく、見た目 1 文字（書記素）分を消す。
  // JavaScript の文字列は UTF-16 なので、単純に slice(0, -1) すると絵文字が壊れた文字になる。
  it('Backspace removes one whole emoji grapheme', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.setSearchQuery('a🚀');
    });

    act(() => {
      result.current.handleSearchKey(k({ name: 'backspace', sequence: '' }));
    });

    expect(result.current.searchQuery).toBe('a');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('Backspace through the last emoji clears the query AND exits to list', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.setSearchQuery('👨‍👩‍👧‍👦');
    });

    act(() => {
      result.current.handleSearchKey(k({ name: 'backspace', sequence: '' }));
    });

    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('Backspace through the last char clears the query AND exits to list', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'backspace', sequence: '' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('Delete behaves like Backspace (pop + exit on empty)', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'delete' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  // 【補足】以下 3 つは「一発で全消去して一覧へ戻る」キー（Esc / Ctrl+U / Ctrl+L）の検証。
  it('Esc clears any current query and exits to list', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'b', sequence: 'b' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'escape', sequence: '' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+U wipes the query and exits — single-stroke equivalent of full Backspace', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'b', sequence: 'b' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'c', sequence: 'c' }));
    });
    act(() => {
      result.current.handleSearchKey(
        k({ name: 'u', sequence: '', ctrl: true }),
      );
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+L wipes the query and exits (alias of Ctrl+U for muscle-memory parity)', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    act(() => {
      result.current.handleSearchKey(
        k({ name: 'l', sequence: '', ctrl: true }),
      );
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('silently swallows unrecognized keys (search owns the keyboard)', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'a', sequence: 'a' }));
    });
    // Tab, Page-Up, and Ctrl+B all hit search while focused — they
    // must neither mutate the query nor leak through as exits.
    // フォーカス中は Tab、Page-Up、Ctrl+B もすべて検索欄に届く — これらはクエリを変更してはならず、
    // 検索終了として漏れ出てもいけない。
    act(() => {
      result.current.handleSearchKey(k({ name: 'tab', sequence: '\t' }));
    });
    act(() => {
      result.current.handleSearchKey(k({ name: 'pageup' }));
    });
    act(() => {
      result.current.handleSearchKey(
        k({ name: 'b', sequence: '', ctrl: true }),
      );
    });
    expect(result.current.searchQuery).toBe('a');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it("exposes setSearchQuery for the parent's implicit-entry path", () => {
    // The picker uses this to seed the query when a printable char
    // arrives in list mode — covered here as a smoke test that the
    // setter (functional and direct) round-trips through the hook
    // independently of handleSearchKey.
    // ピッカーは一覧モード中に印字可能な文字が届いたとき、これを使ってクエリの初期値を入れる
    // （暗黙の検索開始）。ここでは、setter（関数形式・直接値の両方）が handleSearchKey とは独立に
    // フックを往復して動くことを、簡単な動作確認（smoke test）として検証する。
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.setSearchQuery('seed');
    });
    expect(result.current.searchQuery).toBe('seed');
    // Seeding the query (empty → non-empty) must NOT trigger exit.
    // クエリの初期値を入れる（空 → 空でない）ことで終了が起きてはならない。
    expect(onExitToList).not.toHaveBeenCalled();

    act(() => {
      result.current.setSearchQuery((q) => `${q}-more`);
    });
    expect(result.current.searchQuery).toBe('seed-more');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  // 【補足】以下は onExitToList の発火条件の境界テスト。発火するのは「空でない → 空」の遷移だけで、
  // すでに空の状態で空をセット・削除キー・Esc・Ctrl+U・Ctrl+L を押しても発火しない。
  it('fires onExitToList when setSearchQuery direct-empty is called on a non-empty query', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.setSearchQuery('seed');
    });
    expect(result.current.searchQuery).toBe('seed');
    expect(onExitToList).not.toHaveBeenCalled();
    act(() => {
      result.current.setSearchQuery('');
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).toHaveBeenCalledTimes(1);
  });

  it('does not fire onExitToList when setSearchQuery direct-empty is called on an already-empty query', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.setSearchQuery('');
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('does not fire onExitToList when Backspace is pressed on an already-empty query', () => {
    // The prev !== '' guard must prevent a false exit when the user
    // presses Backspace (or Delete) while the query is already empty.
    // クエリがすでに空のときにユーザーが Backspace（または Delete）を押しても、
    // prev !== '' のガードが誤った終了を防がなければならない。
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'backspace', sequence: '' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('does not fire onExitToList when Esc is pressed on an already-empty query', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(k({ name: 'escape', sequence: '' }));
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('does not fire onExitToList when Ctrl+U is pressed on an already-empty query', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(
        k({ name: 'u', sequence: '', ctrl: true }),
      );
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).not.toHaveBeenCalled();
  });

  it('does not fire onExitToList when Ctrl+L is pressed on an already-empty query', () => {
    const onExitToList = vi.fn();
    const { result } = renderHook(() =>
      useSessionSearchInput({ onExitToList }),
    );
    act(() => {
      result.current.handleSearchKey(
        k({ name: 'l', sequence: '', ctrl: true }),
      );
    });
    expect(result.current.searchQuery).toBe('');
    expect(onExitToList).not.toHaveBeenCalled();
  });
});
