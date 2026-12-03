/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Regression tests for vim Esc key isolation.
 *
 * Guards against Esc leaking from vim INSERT mode into AppContainer's
 * escape handler (cancel stream / "Press Esc again to clear").
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { act } from 'react';
import {
  VimModeProvider,
  useVimModeState,
  useVimModeActions,
} from './VimModeContext.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: VimModeContext.tsx（入力欄の Vim キーバインド状態を共有する Context）の
// 回帰テスト。ライセンスヘッダー内の説明のとおり、Vim の INSERT モードで押した Esc が
// AppContainer.tsx の Esc ハンドラー（ストリーミングの中断や「もう一度 Esc で入力をクリア」表示）に
// 漏れないことを守る。その鍵は、VimModeContext が「状態（State）」と「操作（Actions）」を
// 別々の Context に分けていること。操作だけを使う AppContainer は、モードが変わっても
// 再レンダリングされない必要がある。
// ink-testing-library の render() は Ink（端末向け React）コンポーネントを仮想端末に描画する。

// 【補足】テスト用の最小 LoadedSettings を作る。VimModeProvider が読むのは
// merged.general.vimMode（初期値）と setValue（切り替え時の永続化）だけなので、それ以外は省略し
// `as unknown as LoadedSettings` で型を合わせている（Java のダウンキャストに近いが実行時チェックは無い）。
function makeSettings(vimEnabled = true): LoadedSettings {
  return {
    merged: { general: { vimMode: vimEnabled } },
    setValue: vi.fn().mockResolvedValue(undefined),
  } as unknown as LoadedSettings;
}

describe('VimModeContext — Esc key isolation in INSERT mode', () => {
  // 【補足】useVimModeActions() から setVimMode 関数が取得でき、呼んでも例外が出ないことを確認する基本テスト。
  // act() は React の状態更新を同期的に反映させるためのラッパー。
  it('setVimMode should be available and callable', () => {
    const settings = makeSettings(true);
    let capturedSetVimMode: ((mode: 'NORMAL' | 'INSERT') => void) | null = null;

    function Capture() {
      const { setVimMode } = useVimModeActions();
      capturedSetVimMode = setVimMode;
      return <Text>ok</Text>;
    }

    render(
      <VimModeProvider settings={settings}>
        <Capture />
      </VimModeProvider>,
    );

    expect(capturedSetVimMode).toBeTypeOf('function');

    expect(() => {
      act(() => {
        capturedSetVimMode!('NORMAL');
      });
    }).not.toThrow();
  });

  // 【補足】再レンダリングしても setVimMode が同じ関数参照のままであることを確認する。
  // 参照が変わると、それを useEffect/useCallback の依存配列に入れている利用側
  // （hooks/vim.ts など）で無駄な再実行や再登録が起きるため。
  it('setVimMode reference should be stable across re-renders', () => {
    const settings = makeSettings(true);
    const refs: Array<(mode: 'NORMAL' | 'INSERT') => void> = [];

    function Capture() {
      const { setVimMode } = useVimModeActions();
      refs.push(setVimMode);
      return <Text>ok</Text>;
    }

    const { rerender } = render(
      <VimModeProvider settings={settings}>
        <Capture />
      </VimModeProvider>,
    );

    rerender(
      <VimModeProvider settings={settings}>
        <Capture />
      </VimModeProvider>,
    );

    expect(refs.length).toBeGreaterThanOrEqual(2);
    expect(refs[0]).toBe(refs[refs.length - 1]);
  });

  // 【補足】本ファイルの中心となるテスト。操作 Context だけを購読するコンポーネントは、
  // モードが INSERT → NORMAL に変わっても再レンダリングされないことを、描画回数を数えるスパイで確認する。
  it('Actions consumers should NOT re-render when mode changes', () => {
    const settings = makeSettings(true);
    const actionsSpy = vi.fn();
    let setVimModeRef: (mode: 'NORMAL' | 'INSERT') => void = () => {};

    function ActionsCapture() {
      const { setVimMode } = useVimModeActions();
      setVimModeRef = setVimMode;
      actionsSpy();
      return <Text>ok</Text>;
    }

    render(
      <VimModeProvider settings={settings}>
        <ActionsCapture />
      </VimModeProvider>,
    );

    act(() => {
      setVimModeRef('INSERT');
    });
    actionsSpy.mockClear();

    // Simulate Esc in INSERT mode → NORMAL
    // INSERT モードで Esc を押して NORMAL に戻る操作を再現する
    act(() => {
      setVimModeRef('NORMAL');
    });

    // Actions consumer must NOT re-render — this is the key invariant.
    // If it re-renders, AppContainer would also re-render on every Esc,
    // causing the "Press Esc again" leak.
    //
    // 日本語
    // 操作だけを使うコンポーネントは再レンダリングされてはならない。これが最も重要な不変条件。
    // もし再レンダリングされると AppContainer も Esc のたびに再レンダリングされ、
    // 「もう一度 Esc を押すと…」の表示が漏れ出る不具合につながる。
    expect(actionsSpy.mock.calls.length).toBe(0);
  });

  // 【補足】逆に、状態 Context を購読するコンポーネント（Footer.tsx のモード表示など）は
  // モード変化で再レンダリングされることを確認する。分割しすぎて表示が更新されない退行を防ぐ。
  it('State consumers should re-render when mode changes', () => {
    const settings = makeSettings(true);
    const stateSpy = vi.fn();
    let setVimModeRef: (mode: 'NORMAL' | 'INSERT') => void = () => {};

    function StateCapture() {
      const { vimMode } = useVimModeState();
      setVimModeRef = useVimModeActions().setVimMode;
      stateSpy();
      return <Text>{vimMode}</Text>;
    }

    render(
      <VimModeProvider settings={settings}>
        <StateCapture />
      </VimModeProvider>,
    );

    act(() => {
      setVimModeRef('INSERT');
    });
    stateSpy.mockClear();

    act(() => {
      setVimModeRef('NORMAL');
    });

    // State consumer should re-render to reflect the new mode
    // 状態を使うコンポーネントは新しいモードを反映するため再レンダリングされるべき
    expect(stateSpy.mock.calls.length).toBeGreaterThan(0);
  });
});
