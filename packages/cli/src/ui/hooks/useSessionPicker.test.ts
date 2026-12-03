/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: 過去セッション一覧ピッカーのロジックフック useSessionPicker
// （./useSessionPicker.ts）のうち、readline 風キー（Ctrl+N = 次 / Ctrl+P = 前）による
// 一覧移動と、一覧モード（'list'）⇔ 検索モード（'search'）の切り替えを検証する .ts 版テスト。
// - フック本体は packages/cli/src/ui/components/SessionPicker.tsx から使われ、
//   /resume のセッション選択ダイアログなどを動かしている。
// - 同名の useSessionPicker.test.tsx は、検索入力の編集・カーソル移動など別観点を扱う。

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionListItem } from '@qwen-code/qwen-code-core';
import type { Key, KeypressHandler } from '../contexts/KeypressContext.js';
import { useKeypress } from './useKeypress.js';
import { useSessionPicker } from './useSessionPicker.js';

type UseKeypressMockOptions = { isActive: boolean };

// 【補足】useKeypress をモックし、フックが isActive: true で登録したハンドラーを
// activeKeypressHandler に捕まえておく。テストはそれを直接呼んでキー入力を再現する。
vi.mock('./useKeypress.js');

let activeKeypressHandler: KeypressHandler | null = null;

// 【補足】テスト用の SessionListItem を作るファクトリ。必須項目に既定値を入れ、
// overrides（Partial<型> = 全プロパティ省略可能な型）で必要な項目だけ上書きする。
const session = (
  sessionId: string,
  overrides: Partial<SessionListItem> = {},
): SessionListItem => ({
  sessionId,
  cwd: '/repo',
  startTime: '2026-01-01T00:00:00.000Z',
  mtime: Date.now(),
  prompt: `prompt ${sessionId}`,
  filePath: `/repo/${sessionId}.jsonl`,
  ...overrides,
});

describe('useSessionPicker', () => {
  const onSelect = vi.fn();
  const onCancel = vi.fn();

  const sessions = [
    session('one', { prompt: 'alpha task' }),
    session('two', { prompt: 'beta task' }),
    session('three', { prompt: 'gamma task' }),
  ];

  beforeEach(() => {
    activeKeypressHandler = null;
    vi.mocked(useKeypress).mockImplementation(
      (handler: KeypressHandler, options?: UseKeypressMockOptions) => {
        activeKeypressHandler = options?.isActive ? handler : null;
      },
    );
    onSelect.mockClear();
    onCancel.mockClear();
  });

  // 【補足】キー押下の再現ヘルパー。ハンドラーが未登録なら例外にしてテストの前提ミスを知らせる。
  const pressKey = (
    name: string,
    sequence: string = name,
    overrides: Partial<Key> = {},
  ) => {
    act(() => {
      if (!activeKeypressHandler) {
        throw new Error(`No active keypress handler for ${name}`);
      }
      activeKeypressHandler({
        name,
        sequence,
        ctrl: false,
        meta: false,
        shift: false,
        paste: false,
        ...overrides,
      });
    });
  };

  // 【補足】ピッカーフックを描画するヘルパー。sessionService: null なのでディスクからの追加読み込みは行わず、
  // initialSessions だけで一覧を構成する。options で任意の引数を上書きできる
  // （Parameters<typeof f>[0] は関数 f の第 1 引数の型を取り出す書き方）。
  const renderPicker = (
    initialSessions: SessionListItem[] = sessions,
    options: Partial<Parameters<typeof useSessionPicker>[0]> = {},
  ) =>
    renderHook(() =>
      useSessionPicker({
        sessionService: null,
        initialSessions,
        maxVisibleItems: 5,
        onSelect,
        onCancel,
        ...options,
      }),
    );

  // 【補足】一覧モードで Ctrl+N が下、Ctrl+P が上への移動として働くことを確認する。
  // '\u000E' / '\u0010' は端末が Ctrl+N / Ctrl+P で送る制御文字。
  it('uses Ctrl+N and Ctrl+P as readline aliases for list navigation', () => {
    const { result } = renderPicker();

    expect(result.current.selectedIndex).toBe(0);
    pressKey('n', '\u000E', { ctrl: true });
    expect(result.current.selectedIndex).toBe(1);

    pressKey('p', '\u0010', { ctrl: true });
    expect(result.current.selectedIndex).toBe(0);
  });

  // 【補足】一覧の先頭でさらに上（Ctrl+P）へ行くと、一覧の上にある検索欄へ移る（検索モードになる）。
  // 上矢印と同じ振る舞いを Ctrl+P でも再現できることを確認する。
  it('uses Ctrl+P at the top of the list to enter search mode', () => {
    const { result } = renderPicker();

    expect(result.current.viewMode).toBe('list');
    pressKey('p', '\u0010', { ctrl: true });

    expect(result.current.viewMode).toBe('search');
    expect(result.current.selectedIndex).toBe(0);
  });

  // 【補足】'/' で検索モードに入った後、一致するセッションがあれば Ctrl+N で一覧へ戻れること。
  it('uses Ctrl+N to leave search mode when matches exist', () => {
    const { result } = renderPicker();

    pressKey('/', '/');
    expect(result.current.viewMode).toBe('search');

    pressKey('n', '\u000E', { ctrl: true });

    expect(result.current.viewMode).toBe('list');
    expect(result.current.filteredSessions).toHaveLength(3);
  });

  // 【補足】印字可能な文字（'z'）を押すと自動的に検索モードに入り、その文字で絞り込まれる。
  // 一致が 0 件なら一覧に移っても選べる項目が無いので、Ctrl+N を押しても検索モードのままにする。
  it('keeps search mode on Ctrl+N when the query has no matches', () => {
    const { result } = renderPicker();

    pressKey('z', 'z');
    expect(result.current.viewMode).toBe('search');
    expect(result.current.filteredSessions).toHaveLength(0);

    pressKey('n', '\u000E', { ctrl: true });

    expect(result.current.viewMode).toBe('search');
    expect(result.current.filteredSessions).toHaveLength(0);
  });
});
