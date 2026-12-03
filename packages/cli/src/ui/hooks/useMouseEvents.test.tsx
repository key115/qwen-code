/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import type React from 'react';
import { EventEmitter } from 'node:events';
import { renderHook } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useStdin, useStdout } from 'ink';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { VirtualViewportContext } from '../contexts/VirtualViewportContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { useMouseEvents } from './useMouseEvents.js';

// 【補足】このファイルの役割: useMouseEvents フック（ターミナルのマウス報告モードを ON/OFF し、
// マウスイベントを購読するフック）の単体テスト。本体は ./useMouseEvents.ts。
// 利用側は components/shared/ScrollableList.tsx、selection/use-text-selection.tsx、
// context-menu/ContentMouseController.tsx など。
// 【補足】背景: ターミナルは特定のエスケープシーケンスを標準出力に書くとマウス操作を入力として報告してくれる。
//   - \x1b[?1002h … ボタン押下中のドラッグも含めて報告（button-event tracking）
//   - \x1b[?1003h … ボタンを押していない移動（ホバー）も報告（any-event tracking）
//   - \x1b[?1006h … 座標を SGR 形式で報告（大きな画面でも座標が壊れない）
//   末尾が h なら有効化、l なら無効化。
// ここでは stdout.write に何が書かれたかを観察して次を検証する:
//   1. 購読者が複数いても、全員が非アクティブになるまでマウスモードを維持する（参照カウント）。
//   2. ホバーを必要とする購読者がいる間だけ 1003 に格上げし、いなくなったら 1002 に戻す。
//   3. VP ゲート: 仮想ビューポート（VP、端末バッファを自前管理するモード）でないときは
//      ターミナル本来のスクロールバックを壊さないため、原則マウスモードを有効にしない。
//   4. stdout が TTY でない（パイプ・リダイレクト）ときは有効にしない。
//   5. 設定 ui.mouseTracking で無効化できる。
// 【補足】ink の useStdin / useStdout をモックに差し替え、本物の端末の代わりに
// EventEmitter と write を記録するだけのダミー stdout を渡している。

vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
    useStdout: vi.fn(),
  };
});

const mockedUseStdin = vi.mocked(useStdin);
const mockedUseStdout = vi.mocked(useStdout);

// 【補足】期待するエスケープシーケンス。有効化は「追跡モード → SGR」、無効化はその逆順で書かれる。
const ENABLE_MOUSE = '\x1b[?1002h\x1b[?1006h';
const DISABLE_MOUSE = '\x1b[?1006l\x1b[?1002l';
const ENABLE_ANY = '\x1b[?1003h\x1b[?1006h';
const DISABLE_ANY = '\x1b[?1006l\x1b[?1003l';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <KeypressProvider kittyProtocolEnabled={false}>{children}</KeypressProvider>
);

// 【補足】設定 ui.useTerminalBuffer（VP を使うかどうか）を指定してフックを包むラッパーを作る。
const vpWrapper = (useTerminalBuffer: boolean) => {
  const VpWrapper = ({ children }: { children: React.ReactNode }) => (
    <SettingsContext.Provider
      value={
        { merged: { ui: { useTerminalBuffer } } } as unknown as LoadedSettings
      }
    >
      <KeypressProvider kittyProtocolEnabled={false}>
        {children}
      </KeypressProvider>
    </SettingsContext.Provider>
  );
  return VpWrapper;
};

// 【補足】起動時に確定した VP 判定（VirtualViewportContext）と、生の設定値を別々に与えるラッパー。
// 「設定より起動時の判定が優先される」ことを検証するために使う。
const virtualViewportWrapper = (
  virtualViewport: boolean,
  rawUseTerminalBuffer?: boolean,
) => {
  const VpWrapper = ({ children }: { children: React.ReactNode }) => (
    <SettingsContext.Provider
      value={
        {
          merged: { ui: { useTerminalBuffer: rawUseTerminalBuffer } },
        } as unknown as LoadedSettings
      }
    >
      <VirtualViewportContext.Provider value={virtualViewport}>
        <KeypressProvider kittyProtocolEnabled={false}>
          {children}
        </KeypressProvider>
      </VirtualViewportContext.Provider>
    </SettingsContext.Provider>
  );
  return VpWrapper;
};

// Mechanism tests exercise enable/disable/ref-counting independent of the VP
// gate, so they opt out via bypassVpGate.
// 仕組み（有効化・無効化・参照カウント）のテストは VP ゲートとは独立に検証したいので、
// bypassVpGate を指定してゲートを素通りさせる。
function useTwoMouseSubscribers(firstActive: boolean, secondActive: boolean) {
  useMouseEvents(() => {}, { isActive: firstActive, bypassVpGate: true });
  useMouseEvents(() => {}, { isActive: secondActive, bypassVpGate: true });
}

describe('useMouseEvents', () => {
  let stdin: EventEmitter & {
    isTTY: boolean;
    setRawMode: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
  };
  let stdout: { write: ReturnType<typeof vi.fn>; isTTY: boolean };

  beforeEach(() => {
    stdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: vi.fn(),
      resume: vi.fn(),
      pause: vi.fn(),
    });
    stdout = { write: vi.fn(), isTTY: true };
    mockedUseStdin.mockReturnValue({
      stdin,
      setRawMode: vi.fn(),
      isRawModeSupported: true,
    } as unknown as ReturnType<typeof useStdin>);
    mockedUseStdout.mockReturnValue({ stdout } as unknown as ReturnType<
      typeof useStdout
    >);
  });

  afterEach(() => {
    vi.clearAllMocks();
    stdin.removeAllListeners();
  });

  // 【補足】2 つの購読者のうち 1 つが非アクティブになっても無効化シーケンスは出さず、
  // 両方が非アクティブになった時点で 1 回だけ無効化する。さらにアンマウント時に二重に無効化しないことも確認。
  it('keeps terminal mouse mode enabled until all subscribers are inactive', () => {
    const { rerender, unmount } = renderHook(
      ({ firstActive, secondActive }) =>
        useTwoMouseSubscribers(firstActive, secondActive),
      {
        initialProps: { firstActive: true, secondActive: true },
        wrapper,
      },
    );

    expect(stdout.write).toHaveBeenCalledTimes(1);
    expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);

    stdout.write.mockClear();
    rerender({ firstActive: false, secondActive: true });
    expect(stdout.write).not.toHaveBeenCalledWith(DISABLE_MOUSE);

    rerender({ firstActive: false, secondActive: false });
    expect(stdout.write).toHaveBeenCalledTimes(1);
    expect(stdout.write).toHaveBeenCalledWith(DISABLE_MOUSE);

    stdout.write.mockClear();
    unmount();
    expect(stdout.write).not.toHaveBeenCalled();
  });

  it('upgrades to ?1003h when a hover (any) subscriber is active, then restores ?1002h', () => {
    const { rerender, unmount } = renderHook(
      ({
        buttonActive,
        anyActive,
      }: {
        buttonActive: boolean;
        anyActive: boolean;
      }) => {
        useMouseEvents(() => {}, {
          isActive: buttonActive,
          bypassVpGate: true,
        });
        useMouseEvents(() => {}, {
          isActive: anyActive,
          tracking: 'any',
          bypassVpGate: true,
        });
      },
      {
        initialProps: { buttonActive: true, anyActive: false },
        wrapper,
      },
    );

    // Only the button subscriber is active → button-event tracking.
    // ボタン購読者だけがアクティブ → button-event tracking（1002）で有効化。
    expect(stdout.write).toHaveBeenCalledTimes(1);
    expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);

    // Hover subscriber mounts → upgrade: disable 1002, enable 1003.
    // ホバー購読者が加わる → 格上げ: 1002 を無効化してから 1003 を有効化。
    stdout.write.mockClear();
    rerender({ buttonActive: true, anyActive: true });
    expect(stdout.write).toHaveBeenCalledWith(DISABLE_MOUSE);
    expect(stdout.write).toHaveBeenCalledWith(ENABLE_ANY);

    // Hover subscriber leaves → downgrade back to 1002.
    // ホバー購読者が抜ける → 1002 に格下げして戻す。
    stdout.write.mockClear();
    rerender({ buttonActive: true, anyActive: false });
    expect(stdout.write).toHaveBeenCalledWith(DISABLE_ANY);
    expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);

    // Last subscriber leaves → disable entirely.
    // 最後の購読者が抜ける → 完全に無効化。
    stdout.write.mockClear();
    rerender({ buttonActive: false, anyActive: false });
    expect(stdout.write).toHaveBeenCalledWith(DISABLE_MOUSE);

    unmount();
  });

  it('enables ?1003h directly when the only active subscriber wants hover', () => {
    const { unmount } = renderHook(
      () =>
        useMouseEvents(() => {}, {
          isActive: true,
          tracking: 'any',
          bypassVpGate: true,
        }),
      { wrapper },
    );

    expect(stdout.write).toHaveBeenCalledTimes(1);
    expect(stdout.write).toHaveBeenCalledWith(ENABLE_ANY);

    stdout.write.mockClear();
    unmount();
    expect(stdout.write).toHaveBeenCalledWith(DISABLE_ANY);
  });

  // 【補足】VP ゲート: 非 VP（通常のスクロールバック表示）でマウスモードを有効にすると、
  // ターミナルのホイールスクロールやテキスト選択が使えなくなるため、原則として有効化しない。
  // モーダルなど明示的に bypassVpGate を指定した箇所だけ例外とする。
  describe('VP gate', () => {
    it('non-VP without bypass: does NOT enable mouse mode (native scrollback preserved)', () => {
      renderHook(() => useMouseEvents(() => {}, { isActive: true }), {
        wrapper: vpWrapper(false),
      });
      expect(stdout.write).not.toHaveBeenCalledWith(ENABLE_MOUSE);
    });

    it('VP without bypass: enables mouse mode', () => {
      renderHook(() => useMouseEvents(() => {}, { isActive: true }), {
        wrapper: vpWrapper(true),
      });
      expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);
    });

    // 【補足】設定が未指定でも、起動時に VP と判定されていればマウスモードを有効にする。
    it('uses the startup VP decision when the raw setting is unset', () => {
      renderHook(() => useMouseEvents(() => {}, { isActive: true }), {
        wrapper: virtualViewportWrapper(true),
      });
      expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);
    });

    // 【補足】設定上は useTerminalBuffer: true でも、起動時の判定が非 VP なら無効のまま（起動時判定が優先）。
    it('keeps mouse mode off when the startup decision overrides an enabled setting', () => {
      renderHook(() => useMouseEvents(() => {}, { isActive: true }), {
        wrapper: virtualViewportWrapper(false, true),
      });
      expect(stdout.write).not.toHaveBeenCalledWith(ENABLE_MOUSE);
    });

    it('bypassVpGate: enables mouse mode even in non-VP (modal / VP viewport)', () => {
      renderHook(
        () => useMouseEvents(() => {}, { isActive: true, bypassVpGate: true }),
        { wrapper: vpWrapper(false) },
      );
      expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);
    });
  });

  describe('non-TTY stdout', () => {
    it('does NOT enable mouse mode when stdout is not a TTY (piped/redirected)', () => {
      // Mirrors `qwen | tee log`: stdin is still a raw-mode-capable TTY, but
      // stdout is piped. Even an active bypassVpGate surface (the transcript's
      // focused ScrollableList) must not emit SGR mouse escapes into the
      // captured output.
      // `qwen | tee log` のような状況を再現する: stdin はまだ raw モード可能な TTY だが、stdout はパイプされている。
      // bypassVpGate を指定したアクティブな面（トランスクリプトのフォーカス中 ScrollableList）であっても、
      // 取り込まれる出力に SGR マウスのエスケープシーケンスを書き込んではならない。
      stdout.isTTY = false;
      renderHook(
        () => useMouseEvents(() => {}, { isActive: true, bypassVpGate: true }),
        { wrapper: vpWrapper(false) },
      );
      expect(stdout.write).not.toHaveBeenCalledWith(ENABLE_MOUSE);
    });
  });

  // 【補足】ユーザー設定 ui.mouseTracking でマウス追跡そのものを無効化できることを確認する。
  // bypassVpGate を指定していても、この設定が false なら有効化しない。
  describe('mouseTracking setting', () => {
    const mouseTrackingWrapper = (mouseTracking: boolean) => {
      const Wrapper = ({ children }: { children: React.ReactNode }) => (
        <SettingsContext.Provider
          value={
            {
              merged: { ui: { useTerminalBuffer: true, mouseTracking } },
            } as unknown as LoadedSettings
          }
        >
          <KeypressProvider kittyProtocolEnabled={false}>
            {children}
          </KeypressProvider>
        </SettingsContext.Provider>
      );
      return Wrapper;
    };

    it('ui.mouseTracking: false keeps mouse mode disabled', () => {
      renderHook(
        () => useMouseEvents(() => {}, { isActive: true, bypassVpGate: true }),
        { wrapper: mouseTrackingWrapper(false) },
      );
      expect(stdout.write).not.toHaveBeenCalledWith(ENABLE_MOUSE);
    });

    it('ui.mouseTracking: true enables mouse mode', () => {
      renderHook(
        () => useMouseEvents(() => {}, { isActive: true, bypassVpGate: true }),
        { wrapper: mouseTrackingWrapper(true) },
      );
      expect(stdout.write).toHaveBeenCalledWith(ENABLE_MOUSE);
    });
  });
});
