/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: セッションピッカーのフック useSessionPicker（./useSessionPicker.ts）の
// 「複数選択（multi-select）」まわりの不変条件と状態を検証する .tsx 版テスト。
// - 複数選択は /delete（複数セッションの一括削除）で使われる。Space でチェックを付け外しし、
//   Enter でチェック済みの ID 群を onConfirmMulti に渡す。
// - 削除という取り返しのつかない操作に関わるため、「誤って別のセッションを削除しない」
//   「削除してはいけないセッション（現在のセッション = disabledIds）を含めない」ことを重点的に確認する。
// - JSX（<KeypressProvider>）を使うので拡張子が .tsx。同名の .ts 版は Ctrl+N/P の移動を扱う。

import type React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Key } from '../contexts/KeypressContext.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { useSessionPicker } from './useSessionPicker.js';

// 【補足】useKeypress のモックが登録したハンドラーを貯める入れ物。vi.hoisted で
// vi.mock のファクトリより先に作っておく。最後に登録されたもの（at(-1)）が最新の描画のハンドラー。
const keypressState = vi.hoisted(() => ({
  handlers: [] as Array<(key: Key) => void>,
}));

vi.mock('./useKeypress.js', () => ({
  useKeypress: vi.fn((handler: (key: Key) => void, options) => {
    if (options.isActive) {
      keypressState.handlers.push(handler);
    }
  }),
}));

// 【補足】renderHook の wrapper オプションに渡す。フックを KeypressProvider の内側で描画し、
// 本番と同じコンテキスト構成にする（kitty キーボードプロトコルは無効）。
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <KeypressProvider kittyProtocolEnabled={false}>{children}</KeypressProvider>
);

// 【補足】最新のハンドラーに Key を渡してキー押下を再現する。指定しなかった項目は既定値で埋める。
function pressKey(key: Partial<Key>) {
  const handler = keypressState.handlers.at(-1);
  expect(handler).toBeDefined();
  act(() => {
    handler?.({
      name: '',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
      ...key,
    });
  });
}

const sessions = [
  {
    sessionId: 's1',
    prompt: 'one',
    cwd: '/tmp',
    gitBranch: 'main',
    startTime: '2025-01-01T00:00:00Z',
    mtime: 0,
    filePath: '/tmp/s1.json',
    messageCount: 1,
  },
  {
    sessionId: 's2',
    prompt: 'two',
    cwd: '/tmp',
    gitBranch: 'main',
    startTime: '2025-01-01T00:00:00Z',
    mtime: 0,
    filePath: '/tmp/s2.json',
    messageCount: 1,
  },
];

beforeEach(() => {
  keypressState.handlers = [];
  vi.clearAllMocks();
});

// 【補足】設定の組み合わせが矛盾しているときに、描画時点で例外を投げて早期に気付かせることを検証する。
describe('useSessionPicker invariants', () => {
  it('throws when enableMultiSelect is on without onConfirmMulti', () => {
    // Without onConfirmMulti the Enter handler skips the multi-select
    // branch and silently falls through to single-select on the cursor
    // row — Space still toggles checkboxes and the footer reads
    // "N selected", so the user thinks N items will be deleted but only
    // one is. Refuse the misconfiguration loudly.
    // onConfirmMulti が無いと、Enter ハンドラーは複数選択の分岐を飛ばして、カーソル行の単一選択へ
    // 黙って流れてしまう — Space は相変わらずチェックボックスを切り替え、フッターは「N selected」と
    // 表示するので、ユーザーは N 件削除されると思うのに実際は 1 件だけになる。
    // この設定ミスは大きな声で（例外で）拒否する。
    const renderFn = () =>
      renderHook(
        () =>
          useSessionPicker({
            sessionService: null,
            onSelect: vi.fn(),
            onCancel: vi.fn(),
            maxVisibleItems: 5,
            enableMultiSelect: true,
            initialSessions: [],
          }),
        { wrapper },
      );

    expect(renderFn).toThrow(/onConfirmMulti/);
  });

  // 【補足】複数選択（Space でチェック）とプレビュー（Space で内容表示）を同時に有効にすると
  // Space キーの意味が衝突するので、例外で拒否することを確認する。
  it('throws when enableMultiSelect and enablePreview both bind Space', () => {
    const renderFn = () =>
      renderHook(
        () =>
          useSessionPicker({
            sessionService: null,
            onSelect: vi.fn(),
            onCancel: vi.fn(),
            maxVisibleItems: 5,
            enableMultiSelect: true,
            enablePreview: true,
            onConfirmMulti: vi.fn(),
            initialSessions: [],
          }),
        { wrapper },
      );

    expect(renderFn).toThrow(/both bind Space/);
  });
});

// 【補足】チェック状態（checkedIds）の操作と、Enter で確定したときに何が渡されるかを検証する。
describe('useSessionPicker multi-select state', () => {
  // 【補足】複数選択を有効にしてピッカーを描画するヘルパー。disabledIds にはチェックできない ID
  // （実際の /delete では現在使用中のセッション）を渡す。
  const renderPicker = (disabledIds?: readonly string[]) =>
    renderHook(
      () =>
        useSessionPicker({
          sessionService: null,
          onSelect: vi.fn(),
          onCancel: vi.fn(),
          onConfirmMulti: vi.fn(),
          maxVisibleItems: 5,
          enableMultiSelect: true,
          initialSessions: sessions,
          disabledIds,
        }),
      { wrapper },
    );

  // 【補足】toggleChecked で同じ ID を 2 回呼ぶと、追加 → 削除になる（トグル）。
  it('toggleChecked adds and removes ids', () => {
    const { result } = renderPicker();

    expect(result.current.checkedIds.size).toBe(0);

    act(() => result.current.toggleChecked('s1'));
    expect(result.current.checkedIds.has('s1')).toBe(true);

    act(() => result.current.toggleChecked('s1'));
    expect(result.current.checkedIds.has('s1')).toBe(false);
  });

  it('toggleChecked is a no-op on disabled ids', () => {
    // Active session must never enter the commit set even if a future
    // caller wires a Space binding that bypasses the picker's UI gate.
    // 将来の呼び出し側が、ピッカーの UI 側のガードを迂回する Space の割り当てを作ったとしても、
    // 現在のセッション（active session）が確定対象の集合に入ることは決してあってはならない。
    const { result } = renderPicker(['s1']);

    act(() => result.current.toggleChecked('s1'));

    expect(result.current.checkedIds.has('s1')).toBe(false);
    expect(result.current.disabledIdSet.has('s1')).toBe(true);
  });

  // 【補足】キー操作の経路: カーソル行（先頭 s1）で Space → チェック、Enter → ['s1'] で onConfirmMulti。
  it('toggles the cursor row with Space and commits checked ids with Enter', () => {
    const onConfirmMulti = vi.fn();
    renderHook(
      () =>
        useSessionPicker({
          sessionService: null,
          onSelect: vi.fn(),
          onCancel: vi.fn(),
          onConfirmMulti,
          maxVisibleItems: 5,
          enableMultiSelect: true,
          initialSessions: sessions,
        }),
      { wrapper },
    );

    pressKey({ name: 'space', sequence: ' ' });
    pressKey({ name: 'return', sequence: '\r' });

    expect(onConfirmMulti).toHaveBeenCalledWith(['s1']);
  });

  // 【補足】キー操作でも無効 ID（s1）はチェックできず、Enter を押しても onConfirmMulti も onSelect も
  // 呼ばれない（= 現在のセッションを削除する経路が無い）ことを確認する。
  it('does not commit disabled ids from the keyboard path', () => {
    const onSelect = vi.fn();
    const onConfirmMulti = vi.fn();
    renderHook(
      () =>
        useSessionPicker({
          sessionService: null,
          onSelect,
          onCancel: vi.fn(),
          onConfirmMulti,
          maxVisibleItems: 5,
          enableMultiSelect: true,
          initialSessions: sessions.slice(0, 1),
          disabledIds: ['s1'],
        }),
      { wrapper },
    );

    pressKey({ name: 'space', sequence: ' ' });
    pressKey({ name: 'return', sequence: '\r' });

    expect(onConfirmMulti).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('Enter with nothing checked falls back to onSelect on the cursor', () => {
    // Existing single-select UX must survive the multi-select wiring:
    // when the user opens /delete and just presses Enter without
    // checking anything, the behavior is identical to the pre-PR
    // single-delete flow.
    // 既存の単一選択の操作感は、複数選択の配線を加えた後も保たれなければならない:
    // ユーザーが /delete を開いて何もチェックせずに Enter を押した場合、動作はこの PR 以前の
    // 単一削除の流れと同一になる。
    const onSelect = vi.fn();
    const onConfirmMulti = vi.fn();
    renderHook(
      () =>
        useSessionPicker({
          sessionService: null,
          onSelect,
          onCancel: vi.fn(),
          onConfirmMulti,
          maxVisibleItems: 5,
          enableMultiSelect: true,
          initialSessions: sessions,
        }),
      { wrapper },
    );

    pressKey({ name: 'return', sequence: '\r' });

    expect(onSelect).toHaveBeenCalledWith('s1');
    expect(onConfirmMulti).not.toHaveBeenCalled();
  });

  it('Enter commits checked ids even when hidden by the branch filter', () => {
    // Filter is navigation, not a selection gate. If the user checks s2
    // (on branch 'feature') and then turns on Ctrl+B branch filter
    // (current branch 'main'), Enter must still commit s2 — not silently
    // drop it because it's no longer visible, and not fall through to
    // single-select on the cursor (which would delete s1, the *wrong*
    // session and the data-loss regression the round-2 fix sealed).
    // フィルターは移動のためのもので、選択を制限するものではない。ユーザーが s2（ブランチ 'feature'）を
    // チェックしてから Ctrl+B のブランチフィルターをオンにした（現在のブランチは 'main'）場合でも、
    // Enter は s2 を確定しなければならない — 見えなくなったからといって黙って捨ててはならず、
    // カーソル行の単一選択に流れてもいけない（それだと s1 という *間違った* セッションを削除してしまう。
    // これは 2 回目のレビュー対応で塞いだデータ消失の不具合）。
    const onSelect = vi.fn();
    const onConfirmMulti = vi.fn();
    const twoBranchSessions = [
      sessions[0],
      { ...sessions[1], gitBranch: 'feature' },
    ];
    const { result } = renderHook(
      () =>
        useSessionPicker({
          sessionService: null,
          onSelect,
          onCancel: vi.fn(),
          onConfirmMulti,
          maxVisibleItems: 5,
          enableMultiSelect: true,
          initialSessions: twoBranchSessions,
          currentBranch: 'main',
        }),
      { wrapper },
    );

    // Move to s2 and check it.
    // s2 に移動してチェックする。
    pressKey({ name: 'down', sequence: '\x1b[B' });
    pressKey({ name: 'space', sequence: ' ' });
    expect(result.current.checkedIds.has('s2')).toBe(true);

    // Toggle branch filter — s2 ('feature') drops out of view, s1 stays.
    // ブランチフィルターを切り替える — s2（'feature'）は表示から外れ、s1 は残る。
    // 【補足】'\x02' は端末が Ctrl+B で送る制御文字。
    pressKey({ name: 'b', sequence: '\x02', ctrl: true });
    expect(result.current.filterByBranch).toBe(true);
    expect(result.current.filteredSessions.map((s) => s.sessionId)).toEqual([
      's1',
    ]);

    pressKey({ name: 'return', sequence: '\r' });

    expect(onConfirmMulti).toHaveBeenCalledWith(['s2']);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
