/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import type React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { Mock } from 'vitest';
import { vi } from 'vitest';
import type { Key } from './KeypressContext.js';
import {
  KeypressProvider,
  useKeypressContext,
  DRAG_COMPLETION_TIMEOUT_MS,
  PASTE_IDLE_TIMEOUT_MS,
  // CSI_END_O,
  // SS3_END,
  // （上の 2 行は現在使っていないため、コメントアウトされた import）
  SINGLE_QUOTE,
  DOUBLE_QUOTE,
} from './KeypressContext.js';
import { useStdin } from 'ink';
import { EventEmitter } from 'node:events';

// 【補足】このファイルの役割: KeypressContext.tsx（端末 stdin の生バイト列を解析して Key イベントに変換し、
// 購読者へ配る入力処理の中核）の単体テスト。検証範囲は広く、主に次の観点に分かれる:
//   - Kitty キーボードプロトコル（CSI-u 形式 `ESC[<keycode>;<modifier>u`）や xterm modifyOtherKeys の解析
//   - ブラケットペースト（bracketed paste: ESC[200~ … ESC[201~）の組み立て、チャンク分割、詰まりからの復旧
//   - SGR マウスイベント（ESC[<…M）とペーストの混在、raw キー入力パイプライン、ドラッグ&ドロップ
// 実際の端末は使わず、MockStdin（EventEmitter ベースの偽 stdin）に 'keypress' / 'data' イベントを
// emit して入力を再現し、subscribe() した vi.fn() ハンドラーが受け取った Key を検証する。
// renderHook で useKeypressContext() を KeypressProvider 内で実行している。

// 【補足】クリップボードに画像があるかの判定（ネイティブモジュール依存）をモックする。
// vi.hoisted() で作るのは、vi.mock() のファクトリーがファイル先頭へ巻き上げ（hoist）られて
// 通常の変数宣言より先に実行されるため。空ペースト時の画像貼り付け判定に使われる。
const mockClipboardHasImage = vi.hoisted(() => vi.fn());

vi.mock('../utils/clipboardUtils.js', () => ({
  clipboardHasImage: mockClipboardHasImage,
}));

// Mock the 'ink' module to control stdin
// 'ink' モジュールをモックし、stdin をテスト側から制御できるようにする
// 【補足】useStdin() だけを差し替え、各テストの beforeEach で MockStdin を返すよう設定する。
// importOriginal で本物の ink を読み込み、他のエクスポートはそのまま使う。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
  };
});

// 【補足】Node の process.stdin を模した偽オブジェクト。Provider は stdin の 'data'（生バイト列）や
// 'keypress'（readline が解析したキー）イベントを購読するので、テストはそれらを emit して入力を再現する。
// setRawMode などは呼ばれたかどうかだけ分かればよいので vi.fn() にしている。
class MockStdin extends EventEmitter {
  isTTY = true;
  setRawMode = vi.fn();
  override on = this.addListener;
  override removeListener = super.removeListener;
  write = vi.fn();
  resume = vi.fn();
  pause = vi.fn();

  // Helper to simulate a keypress event
  // keypress イベント（readline 解析済みのキー）を模擬するヘルパー
  pressKey(key: Partial<Key>) {
    this.emit('keypress', null, key);
  }

  // Helper to simulate a kitty protocol sequence
  // Kitty プロトコルのシーケンス（生バイト列）を模擬するヘルパー
  sendKittySequence(sequence: string) {
    this.emit('data', Buffer.from(sequence));
  }

  // Helper to simulate a paste event
  // ペーストイベントを模擬するヘルパー
  // 【補足】ブラケットペーストの開始マーカー ESC[200~、本文、終了マーカー ESC[201~ を別々のチャンクで送る。
  sendPaste(text: string) {
    const PASTE_MODE_PREFIX = `\x1b[200~`;
    const PASTE_MODE_SUFFIX = `\x1b[201~`;
    this.emit('data', Buffer.from(PASTE_MODE_PREFIX));
    this.emit('data', Buffer.from(text));
    this.emit('data', Buffer.from(PASTE_MODE_SUFFIX));
  }
}

// 【補足】Kitty プロトコルを中心とした各種キー解析のテスト群。wrapper の引数で
// kittyProtocolEnabled（Kitty プロトコル有効か）と pasteWorkaround（Windows / Node < 20 向けの
// パススルーモード）を切り替えられるようにしている。
describe('KeypressContext - Kitty Protocol', () => {
  let stdin: MockStdin;
  const mockSetRawMode = vi.fn();

  const wrapper = ({
    children,
    kittyProtocolEnabled = true,
    pasteWorkaround = false,
  }: {
    children: React.ReactNode;
    kittyProtocolEnabled?: boolean;
    pasteWorkaround?: boolean;
  }) => (
    <KeypressProvider
      kittyProtocolEnabled={kittyProtocolEnabled}
      pasteWorkaround={pasteWorkaround}
    >
      {children}
    </KeypressProvider>
  );

  beforeEach(() => {
    vi.clearAllMocks();
    mockClipboardHasImage.mockResolvedValue(false);
    stdin = new MockStdin();
    (useStdin as Mock).mockReturnValue({
      stdin,
      setRawMode: mockSetRawMode,
    });
  });

  // 【補足】Enter 系と、macOS の Option キー合成文字、Kitty の Super（Cmd）修飾、modifyOtherKeys 形式、
  // ペーストの詰まり復旧など、入力確定まわりのテスト（describe 名より範囲が広い）。
  describe('Enter key handling', () => {
    // 【補足】µ のような非 ASCII 文字が修飾キー付きと誤解釈されず、そのまま印字可能文字として届くことを確認する。
    it('preserves typed µ as printable text', () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper,
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.pressKey({
          name: 'µ',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'µ',
        });
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'µ',
          meta: false,
          sequence: 'µ',
        }),
      );
    });

    // 【補足】macOS では Option+t を押すと端末が合成文字「†」を送ってくる。Alt+t のショートカットとして
    // 扱えるよう name='t'・meta=true に書き換えることを確認する。process.platform を一時的に 'darwin' に
    // 差し替え、finally で必ず元に戻す（他テストへの影響を防ぐ）。
    it('rewrites macOS composed Option+t glyph "†" to Alt+t', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });
      try {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper,
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        act(() => {
          stdin.pressKey({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
            sequence: '†',
          });
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 't',
            meta: true,
            sequence: '†',
          }),
        );
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
          writable: true,
        });
      }
    });

    // 【補足】macOS 以外では「†」は本当にその文字を入力した可能性があるので、書き換えないことを確認する。
    it('leaves "†" untouched on non-macOS platforms', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'linux',
        configurable: true,
        writable: true,
      });
      try {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper,
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        act(() => {
          stdin.pressKey({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
            sequence: '†',
          });
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: '',
            meta: false,
            sequence: '†',
          }),
        );
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
          writable: true,
        });
      }
    });

    // 【補足】Option+v の合成文字「√」も同様に Alt+v へ書き換えられることを確認する。
    it('rewrites macOS composed Option+v glyph "√" to Alt+v', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
        writable: true,
      });
      try {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper,
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        act(() => {
          stdin.pressKey({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
            sequence: '√',
          });
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'v',
            meta: true,
            sequence: '√',
          }),
        );
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
          writable: true,
        });
      }
    });

    // 【補足】macOS 以外では「√」を書き換えないことを確認する。
    it('leaves "√" untouched on non-macOS platforms', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'linux',
        configurable: true,
        writable: true,
      });
      try {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper,
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        act(() => {
          stdin.pressKey({
            name: '',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
            sequence: '√',
          });
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: '',
            meta: false,
            sequence: '√',
          }),
        );
      } finally {
        Object.defineProperty(process, 'platform', {
          value: originalPlatform,
          configurable: true,
          writable: true,
        });
      }
    });

    it('should recognize regular enter key (keycode 13) in kitty protocol', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for regular enter: ESC[13u
      // 通常の Enter の Kitty プロトコルシーケンス ESC[13u を送る
      act(() => {
        stdin.sendKittySequence(`\x1b[13u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'return',
          kittyProtocol: true,
          ctrl: false,
          meta: false,
          shift: false,
        }),
      );
    });

    it('should recognize numpad enter key (keycode 57414) in kitty protocol', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for numpad enter: ESC[57414u
      // テンキーの Enter の Kitty プロトコルシーケンス ESC[57414u を送る
      act(() => {
        stdin.sendKittySequence(`\x1b[57414u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'return',
          kittyProtocol: true,
          ctrl: false,
          meta: false,
          shift: false,
        }),
      );
    });

    it('should handle numpad enter with modifiers', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for numpad enter with Shift (modifier 2): ESC[57414;2u
      // Shift 付き（modifier 2）のテンキー Enter のシーケンス ESC[57414;2u を送る
      act(() => {
        stdin.sendKittySequence(`\x1b[57414;2u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'return',
          kittyProtocol: true,
          ctrl: false,
          meta: false,
          shift: true,
        }),
      );
    });

    it('should handle numpad enter with Ctrl modifier', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for numpad enter with Ctrl (modifier 5): ESC[57414;5u
      // Ctrl 付き（modifier 5）のテンキー Enter のシーケンス ESC[57414;5u を送る
      act(() => {
        stdin.sendKittySequence(`\x1b[57414;5u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'return',
          kittyProtocol: true,
          ctrl: true,
          meta: false,
          shift: false,
        }),
      );
    });

    it('should handle numpad enter with Alt modifier', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for numpad enter with Alt (modifier 3): ESC[57414;3u
      // Alt 付き（modifier 3）のテンキー Enter のシーケンス ESC[57414;3u を送る
      // 【補足】Kitty の modifier 値は「1 + 押された修飾キーのビット和」（Shift=1, Alt=2, Ctrl=4, Super=8）。
      act(() => {
        stdin.sendKittySequence(`\x1b[57414;3u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'return',
          kittyProtocol: true,
          ctrl: false,
          meta: true,
          shift: false,
        }),
      );
    });

    it('maps the Kitty Super (Command) bit to meta so Cmd+C does not leak "c"', () => {
      // A Kitty-protocol terminal forwards Cmd+C as ESC [ 99 ; 9 u (keycode 99
      // = "c", modifier 9 = base 1 + Super bit 8) while performing the copy
      // itself. If the Super bit is dropped, this parses as a bare printable
      // "c" (meta: false) and the text buffer inserts it. Super must surface as
      // meta so the input handler skips insertion. See issue #7990.
      //
      // 日本語
      // Kitty プロトコル対応の端末は、Cmd+C を自分でコピーとして処理しつつ ESC [ 99 ; 9 u
      // （keycode 99 = "c"、modifier 9 = 基数 1 + Super ビット 8）としてアプリにも転送する。Super ビットを
      // 落とすと修飾なしの印字可能文字 "c"（meta: false）と解釈され、テキストバッファに挿入されてしまう。
      // 入力ハンドラーが挿入をスキップできるよう、Super は meta として表に出す必要がある（issue #7990）。
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.sendKittySequence(`\x1b[99;9u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'c',
          kittyProtocol: true,
          ctrl: false,
          meta: true,
          shift: false,
        }),
      );
    });

    it('maps the Kitty Super bit to meta on the reverse-tab path', () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Cmd+Shift+Tab: modifier 10 = base 1 + Shift 1 + Super 8
      // Cmd+Shift+Tab の場合: modifier 10 = 基数 1 + Shift 1 + Super 8
      act(() => {
        stdin.sendKittySequence(`\x1b[1;10Z`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'tab', shift: true, meta: true }),
      );
    });

    it('maps the Kitty Super bit to meta on the functional-keys path', () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Cmd+Home: modifier 9 = base 1 + Super 8. Use Home (H), not an arrow
      // (A/B/C/D): readline claims modified arrows before they reach the Kitty
      // arrowPrefix decoder, so an arrow case would pass even without the fix.
      //
      // 日本語
      // Cmd+Home: modifier 9 = 基数 1 + Super 8。矢印キー（A/B/C/D）ではなく Home（H）を使う。
      // 修飾付きの矢印は Kitty の arrowPrefix デコーダーに届く前に readline が処理してしまうため、
      // 矢印で試すと修正が無くてもテストが通ってしまう。
      act(() => {
        stdin.sendKittySequence(`\x1b[1;9H`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'home', meta: true }),
      );
    });

    it('decodes Shift+Enter modifyOtherKeys form without Kitty enabled', () => {
      // Ghostty (and other xterm modifyOtherKeys terminals) send Shift+Enter as
      // ESC [ 27 ; 2 ; 13 ~ when the Kitty protocol is not negotiated. readline
      // shreds this into a partial CSI plus stray "13~" characters; without the
      // reassembly path the tail leaks into the input instead of inserting a
      // newline. This is the core Shift+Enter fix.
      //
      // 日本語
      // Ghostty（や xterm の modifyOtherKeys 対応端末）は、Kitty プロトコルが有効化されていないとき、
      // Shift+Enter を ESC [ 27 ; 2 ; 13 ~ として送る。readline はこれを不完全な CSI と余分な "13~" に
      // 分解してしまうため、組み立て直す処理が無いと末尾が入力欄に漏れ、改行が入らない。これが Shift+Enter 修正の核心。
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: false }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.sendKittySequence(`\x1b[27;2;13~`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'return', ctrl: false, shift: true }),
      );
      // The stray digits/tilde must not leak as literal input.
      // 余分な数字やチルダが文字入力として漏れてはならない。
      expect(keyHandler).not.toHaveBeenCalledWith(
        expect.objectContaining({ sequence: '~' }),
      );
    });

    it('decodes Ctrl+Enter modifyOtherKeys form without Kitty enabled', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: false }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      // ESC [ 27 ; 5 ; 13 ~  (modifier 5 = Ctrl)
      // ESC [ 27 ; 5 ; 13 ~ （modifier 5 は Ctrl を表す）
      act(() => {
        stdin.sendKittySequence(`\x1b[27;5;13~`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'return', ctrl: true, shift: false }),
      );
    });

    it('decodes Shift+Enter modifyOtherKeys form with Kitty enabled (not Escape)', () => {
      // With Kitty enabled the same bytes were previously misread as Escape
      // (the leading 27 marker mistaken for the Escape key code), which tripped
      // the double-Esc rewind prompt. The third parameter is the real key code.
      //
      // 日本語
      // Kitty 有効時、同じバイト列が以前は Escape と誤読されていた（先頭の 27 というマーカーを Escape の
      // キーコードと取り違えた）。そのため Esc 2 回押しで出る巻き戻しプロンプトが誤って表示された。
      // 3 番目のパラメーターが本当のキーコード。
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.sendKittySequence(`\x1b[27;2;13~`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'return', shift: true }),
      );
      expect(keyHandler).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: 'escape' }),
      );
    });

    it('treats 0x03 inside bracketed paste as verbatim content, not Ctrl+C', async () => {
      // Bracketed paste carries verbatim content, so a 0x03 byte in the
      // pasted text must NOT be interpreted as Ctrl+C. A paste that never
      // receives its paste-end marker is recovered by the idle timeout
      // (see the next test), not by an in-paste Ctrl+C escape hatch.
      //
      // 日本語
      // ブラケットペーストは内容をそのまま運ぶので、貼り付けたテキスト内の 0x03 バイトを Ctrl+C と
      // 解釈してはならない。終了マーカーが届かないペーストは、ペースト中の Ctrl+C による脱出口ではなく、
      // アイドルタイムアウト（次のテスト参照）で回復させる。
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      // paste-start, then content containing 0x03, then paste-end.
      // ペースト開始、0x03 を含む本文、ペースト終了の順に送る。
      act(() => {
        stdin.emit('data', Buffer.from('\x1b[200~ab\x03cd\x1b[201~'));
      });
      await new Promise((r) => setTimeout(r, 50));

      // The 0x03 must NOT surface as a Ctrl+C keypress...
      // 0x03 が Ctrl+C のキー入力として表に出てはならない…
      const ctrlCSeen = keyHandler.mock.calls.some(
        (c) => c[0]?.ctrl === true && c[0]?.name === 'c',
      );
      expect(ctrlCSeen).toBe(false);

      // ...it stays embedded in the verbatim paste payload.
      // …ペーストの内容の中にそのまま埋め込まれたままであるべき。
      const pasteEvent = keyHandler.mock.calls.find((c) => c[0]?.paste);
      expect(pasteEvent?.[0]?.sequence).toBe('ab\x03cd');
    });

    it('auto-recovers from a stuck paste mode via idle timeout', async () => {
      // Automatic recovery safety net for the same "must restart terminal"
      // lockup the Ctrl+C test above covers manually: if paste-end never
      // arrives, an idle timeout should flush whatever is in the paste
      // buffer and reset paste state so normal typing resumes automatically
      // (without requiring the user to hit Ctrl+C or restart the terminal).
      //
      // 日本語
      // 上の Ctrl+C テストが手動で扱う「端末を再起動するしかない」固まり状態に対する、自動復旧の安全網。
      // ペースト終了マーカーが届かなくても、アイドルタイムアウトでペーストバッファの中身を送り出し、
      // ペースト状態をリセットして、通常の入力が自動的に再開されるようにする
      // （ユーザーに Ctrl+C や端末の再起動を求めない）。
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.emit('data', Buffer.from('\x1b[200~hello'));
      });

      // Wait long enough for the paste idle timeout to trigger recovery.
      // Derived from the production constant so the test stays in sync
      // if the timeout is ever tuned.
      //
      // 日本語
      // ペーストのアイドルタイムアウトによる復旧が起きるまで十分に待つ。
      // 本番の定数（PASTE_IDLE_TIMEOUT_MS）から算出しているので、タイムアウト値を調整してもテストは追従する。
      await new Promise((r) => setTimeout(r, PASTE_IDLE_TIMEOUT_MS + 200));

      // A plain ASCII key after recovery must reach the handler.
      // 復旧後の普通の ASCII キーはハンドラーに届かなければならない。
      act(() => {
        stdin.emit('data', Buffer.from('z'));
      });
      await new Promise((r) => setTimeout(r, 50));

      const zSeen = keyHandler.mock.calls.some(
        (c) => c[0]?.sequence === 'z' && c[0]?.paste !== true,
      );
      expect(zSeen).toBe(true);
    });

    it('does not drop paste content that ends with a partial paste-end marker on idle flush', async () => {
      // Regression: when a paste ends with bytes that partially match the
      // paste-end marker (\x1b[201~) and paste-end never actually arrives,
      // those held-back tail bytes are legitimate content and must be
      // included when the idle timeout flushes — not silently dropped.
      //
      // 日本語
      // 回帰テスト: ペーストの末尾が終了マーカー（\x1b[201~）の一部と一致するバイトで終わり、本物の終了マーカーが
      // 届かない場合、保留していたその末尾バイトは正当な内容なので、アイドルタイムアウトで送り出すときに
      // 含めなければならない（黙って捨ててはならない）。
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      // paste-start + content that ends with a partial paste-end prefix
      // (\x1b[20), and NO real paste-end.
      //
      // 日本語
      // ペースト開始 + 終了マーカーの先頭部分（\x1b[20）で終わる本文を送り、本物の終了マーカーは送らない。
      act(() => {
        stdin.emit('data', Buffer.from('\x1b[200~hi\x1b[20'));
      });

      await new Promise((r) => setTimeout(r, PASTE_IDLE_TIMEOUT_MS + 200));

      const pasteEvent = keyHandler.mock.calls.find((c) => c[0]?.paste);
      expect(pasteEvent?.[0]?.sequence).toBe('hi\x1b[20');
    });

    it('reassembles paste content delivered across three or more stdin chunks', async () => {
      // Large pastes arrive in many small stdin data events. The raw-level
      // interceptor (handleStdinData) must accumulate content across all
      // chunks and broadcast a single paste event with the complete text —
      // the core optimization this PR adds.
      //
      // 日本語
      // 大きなペーストは多数の小さな stdin の data イベントに分かれて届く。生データレベルの割り込み処理
      // （handleStdinData）は全チャンクにわたって内容を蓄積し、完全なテキストを 1 つのペーストイベントとして
      // 配信しなければならない。これがこの PR で追加した中心的な最適化。
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Deliver paste-start + content across three separate data events,
      // with the paste-end marker intact in the final chunk.
      //
      // 日本語
      // ペースト開始 + 本文を 3 回の data イベントに分けて送り、最後のチャンクに完全な終了マーカーを入れる。
      act(() => {
        stdin.emit('data', Buffer.from('\x1b[200~chunk1'));
        stdin.emit('data', Buffer.from('chunk2'));
        stdin.emit('data', Buffer.from('chunk3\x1b[201~'));
      });

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledTimes(1);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          paste: true,
          sequence: 'chunk1chunk2chunk3',
        }),
      );
    });

    it('does not intercept a paste-start split immediately after its ESC byte (documented tradeoff)', async () => {
      // partialMarkerTailLength uses minLen=2 on the prefix path, so a lone
      // trailing ESC (0x1b) is never held back: holding it would delay every
      // real Esc keypress that lands at a read boundary (common) to catch the
      // rare case of the OS splitting the paste-start as "\x1b" | "[200~...".
      // This test pins that tradeoff — when the split happens, the paste-start
      // is missed and the content leaks to readline instead of being intercepted
      // as one clean paste event. Changing minLen to 1 would detect this split
      // (and start delaying boundary Esc keypresses), making this test fail.
      //
      // 日本語
      // partialMarkerTailLength は開始マーカー側で minLen=2 を使うので、末尾にある単独の ESC（0x1b）は保留されない。
      // それを保留すると、読み取り境界にたまたま来た本物の Esc キー入力（よくある）がすべて遅れてしまう。
      // その代償を払ってまで、OS がペースト開始を "\x1b" | "[200~..." と分割するまれなケースを拾うことはしない。
      // このテストはそのトレードオフを固定する: 分割が起きるとペースト開始を見逃し、内容は 1 つのペーストとして
      // 横取りされずに readline へ漏れる。minLen を 1 に変えればこの分割を検出できる（そして境界の Esc が遅れ始める）が、
      // その場合このテストは失敗する。
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Deliver the paste-start split right after its ESC byte across two read
      // boundaries (the realistic OS delivery this tradeoff concerns). The gap
      // lets readline's 0ms escape timeout emit the lone ESC before the rest
      // arrives, so neither the raw interceptor nor readline sees a leading ESC
      // on "[200~...".
      //
      // 日本語
      // ペースト開始を ESC バイトの直後で分割し、2 回の読み取り境界にまたがって送る（このトレードオフが
      // 想定する現実的な OS の届け方）。間を空けることで readline の 0ms のエスケープタイムアウトが残りの到着前に
      // 単独の ESC を発行するため、生データの割り込み処理も readline も "[200~..." の先頭に ESC を見ない。
      act(() => {
        stdin.emit('data', Buffer.from('\x1b'));
      });
      await new Promise((r) => setTimeout(r, 20));
      act(() => {
        stdin.emit('data', Buffer.from('[200~body\x1b[201~'));
      });
      await new Promise((r) => setTimeout(r, 50));

      // The paste-start was missed: the content was NOT intercepted as one clean
      // paste event...
      // ペースト開始は見逃された: 内容は 1 つのペーストイベントとして横取りされていない…
      const cleanPaste = keyHandler.mock.calls.find(
        (c) => c[0]?.paste === true && c[0]?.sequence === 'body',
      );
      expect(cleanPaste).toBeUndefined();

      // ...it leaked to readline as literal characters (the "[" of "[200~"
      // arrives as a plain keypress). Changing minLen to 1 would hold the lone
      // ESC, intercept this paste at the raw level, and flip both assertions —
      // surfacing the boundary-Esc-keypress delay cost of that choice.
      //
      // 日本語
      // …readline へ文字として漏れた（"[200~" の "[" が普通のキー入力として届く）。minLen を 1 にすると
      // 単独の ESC を保留してこのペーストを生データレベルで横取りし、両方のアサーションが逆転する。
      // それによって、その選択の代償（境界での Esc キー入力の遅延）が表面化する。
      const leakedMarker = keyHandler.mock.calls.find(
        (c) => c[0]?.paste !== true && c[0]?.sequence === '[',
      );
      expect(leakedMarker).toBeDefined();
    });

    it('does not prematurely flush a slow keypress-level paste (idle timer reschedules)', () => {
      // Regression for the passthrough/keypress-level path: the idle timeout
      // must stay armed ~1s past the LATEST character. A slow paste (< 1000
      // chars with characters spaced > 1s apart, e.g. high-latency SSH or tmux
      // rate-limiting) must NOT be flushed mid-paste — otherwise a partial
      // paste is broadcast and a later '\r' could become a real Enter. This
      // drives the keypress-level paste state machine directly via keypress
      // events (paste-start + content), which is how passthrough mode feeds it.
      //
      // 日本語
      // パススルー／keypress レベルの経路の回帰テスト: アイドルタイムアウトは「最後の」文字から約 1 秒後まで
      // 有効であり続けなければならない。遅いペースト（1000 文字未満で文字間隔が 1 秒超。例: 遅延の大きい SSH や
      // tmux の流量制限）を途中で送り出してはならない。そうしないと部分的なペーストが配信され、後から来た '\r' が
      // 本物の Enter になってしまう。このテストは keypress イベント（ペースト開始 + 本文）で keypress レベルの
      // ペースト状態機械を直接動かす（パススルーモードが実際にそうやって入力を渡すため）。
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });
      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        act(() => {
          stdin.pressKey({
            name: 'paste-start',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
            sequence: '\x1b[200~',
          });
        });

        // Deliver characters spaced just under the idle timeout apart. Each
        // must push the flush deadline forward so nothing flushes mid-paste.
        //
        // 日本語
        // アイドルタイムアウトより少し短い間隔で文字を送る。各文字が送り出しの期限を先へ延ばすので、
        // ペースト途中で送り出されることはない。
        for (let i = 0; i < 3; i++) {
          act(() => {
            vi.advanceTimersByTime(PASTE_IDLE_TIMEOUT_MS - 100);
          });
          act(() => {
            stdin.pressKey({
              name: 'a',
              ctrl: false,
              meta: false,
              shift: false,
              paste: false,
              sequence: 'a',
            });
          });
        }

        // No paste flushed yet — every character arrived within the idle window.
        // まだペーストは送り出されていない — どの文字もアイドル時間内に届いたため。
        const flushedEarly = keyHandler.mock.calls.some(
          (c) => c[0]?.paste === true,
        );
        expect(flushedEarly).toBe(false);

        // Now go idle for the full timeout: the whole paste flushes as one event.
        // ここでタイムアウトの全期間アイドルにする: ペースト全体が 1 つのイベントとして送り出される。
        act(() => {
          vi.advanceTimersByTime(PASTE_IDLE_TIMEOUT_MS + 200);
        });

        const pasteEvent = keyHandler.mock.calls.find(
          (c) => c[0]?.paste === true,
        );
        expect(pasteEvent?.[0]?.sequence).toBe('aaa');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should not process kitty sequences when kitty protocol is disabled', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: false }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for numpad enter
      // テンキー Enter の Kitty プロトコルシーケンスを送る
      act(() => {
        stdin.sendKittySequence(`\x1b[57414u`);
      });

      // When kitty protocol is disabled, the sequence should be passed through
      // as individual keypresses, not recognized as a single enter key
      //
      // 日本語
      // Kitty プロトコルが無効なら、シーケンスは 1 つの Enter キーとして認識されず、
      // 個々のキー入力として素通しされるべき。
      expect(keyHandler).not.toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'return',
          kittyProtocol: true,
        }),
      );
    });
  });

  // 【補足】Kitty 形式の Escape（ESC[27u）が escape キーとして認識されることを確認する。
  describe('Escape key handling', () => {
    it('should recognize escape key (keycode 27) in kitty protocol', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) =>
          wrapper({ children, kittyProtocolEnabled: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send kitty protocol sequence for escape: ESC[27u
      //
      // 日本語
      // Escape の Kitty プロトコルシーケンス ESC[27u を送る。
      act(() => {
        stdin.sendKittySequence('\x1b[27u');
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'escape',
          kittyProtocol: true,
        }),
      );
    });
  });

  // 【補足】Kitty 形式の Tab / Backspace と、その修飾キー付き（Shift+Tab・Option+Backspace・Ctrl+Backspace）の解析。
  describe('Tab and Backspace handling', () => {
    it('should recognize Tab key in kitty protocol', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => {
        stdin.sendKittySequence(`\x1b[9u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'tab',
          kittyProtocol: true,
          shift: false,
        }),
      );
    });

    it('should recognize Shift+Tab in kitty protocol', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      // Modifier 2 is Shift
      // modifier 2 は Shift
      act(() => {
        stdin.sendKittySequence(`\x1b[9;2u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'tab',
          kittyProtocol: true,
          shift: true,
        }),
      );
    });

    it('should recognize Backspace key in kitty protocol', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => {
        stdin.sendKittySequence(`\x1b[127u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'backspace',
          kittyProtocol: true,
          meta: false,
        }),
      );
    });

    it('should recognize Option+Backspace in kitty protocol', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      // Modifier 3 is Alt/Option
      // modifier 3 は Alt/Option
      act(() => {
        stdin.sendKittySequence(`\x1b[127;3u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'backspace',
          kittyProtocol: true,
          meta: true,
        }),
      );
    });

    it('should recognize Ctrl+Backspace in kitty protocol', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      // Modifier 5 is Ctrl
      // modifier 5 は Ctrl
      act(() => {
        stdin.sendKittySequence(`\x1b[127;5u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'backspace',
          kittyProtocol: true,
          ctrl: true,
        }),
      );
    });

    // 【補足】Kitty 形式で届いた Ctrl+C も通常どおり Ctrl+C（中断・終了の脱出口）として扱われることを確認する。
    it('should still treat Kitty Ctrl+C as the escape hatch', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      // Modifier 5 is Ctrl
      // modifier 5 は Ctrl
      act(() => {
        stdin.sendKittySequence(`\x1b[99;5u`);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'c',
          ctrl: true,
          shift: false,
          kittyProtocol: true,
        }),
      );
    });
  });

  // 【補足】ペースト関連のテスト群。ブラケットペーストの本文を 1 つの paste イベント（paste: true、
  // sequence に全文）にまとめられるか、マーカーやマウスシーケンスがチャンク境界で分断されても
  // 正しく扱えるか、パススルーモードでの詰まりから復旧できるか、などを検証する。
  describe('paste mode', () => {
    it('should handle multiline paste as a single event', async () => {
      const keyHandler = vi.fn();
      const pastedText = 'This \n is \n a \n multiline \n paste.';

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper,
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Simulate a bracketed paste event
      // ブラケットペーストのイベントを模擬する
      act(() => {
        stdin.sendPaste(pastedText);
      });

      await waitFor(() => {
        // Expect the handler to be called exactly once for the entire paste
        // ペースト全体に対してハンドラーがちょうど 1 回だけ呼ばれることを期待する
        expect(keyHandler).toHaveBeenCalledTimes(1);
      });

      // Verify the single event contains the full pasted text
      // その 1 つのイベントに貼り付けたテキスト全体が含まれていることを確認する
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          paste: true,
          sequence: pastedText,
        }),
      );
    });

    // 【補足】空のペーストは「クリップボードの画像を貼ろうとした」可能性があるため画像の有無を調べる。
    // その判定用ネイティブモジュールが使えない場合（onUnavailable コールバック）、Key に
    // clipboardImageUnavailable: true が付き、利用側がユーザーに知らせられることを確認する。
    it('reports an unavailable native module for an empty paste', async () => {
      const keyHandler = vi.fn();
      mockClipboardHasImage.mockImplementation(async (onUnavailable) => {
        onUnavailable?.();
        return false;
      });
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendPaste(''));

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            clipboardImageUnavailable: true,
          }),
        );
      });
    });

    describe('paste mode markers', () => {
      // These tests use pasteWorkaround=true to force passthrough mode for raw keypress testing
      // これらのテストは pasteWorkaround=true でパススルーモードを強制し、生のキー入力処理を検証する

      it('should handle complete paste sequence with markers', async () => {
        const keyHandler = vi.fn();
        const pastedText = 'pasted content';

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send complete paste sequence: prefix + content + suffix
        // 完全なペーストシーケンス（開始マーカー + 本文 + 終了マーカー）を送る
        act(() => {
          stdin.emit('data', Buffer.from(`\x1b[200~${pastedText}\x1b[201~`));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        // Should emit a single paste event with the content
        // 本文を持つ 1 つのペーストイベントが発行されるべき
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: pastedText,
            name: '',
          }),
        );
      });

      it('should not dispatch SGR mouse events embedded in pasted content', async () => {
        const keyHandler = vi.fn();
        const mouseHandler = vi.fn();
        // An SGR left-press (\x1b[<0;5;5M) hidden inside bracketed paste must
        // be treated as paste content, never reconstructed into a real click —
        // otherwise a pasted payload could select a dialog option or move the
        // cursor without the user pressing anything.
        //
        // 日本語
        // ブラケットペーストの中に隠れた SGR の左クリック（\x1b[<0;5;5M）はペーストの内容として扱わねばならず、
        // 本物のクリックとして再構成してはならない。そうしないと、貼り付けたデータだけで、ユーザーが何も押さずに
        // ダイアログの選択肢が選ばれたりカーソルが動いたりしてしまう（セキュリティ上の問題）。
        const mouseSequence = '\x1b[<0;5;5M';

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
          result.current.subscribeMouse(mouseHandler);
        });

        act(() => {
          stdin.emit('data', Buffer.from(`\x1b[200~${mouseSequence}\x1b[201~`));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        // No mouse event should ever be dispatched from pasted bytes.
        // 貼り付けたバイト列からマウスイベントが配信されることは決してあってはならない。
        expect(mouseHandler).not.toHaveBeenCalled();
        // The bytes are delivered as a single paste event instead, carrying
        // the SGR payload as literal content.
        //
        // 日本語
        // 代わりにバイト列は 1 つのペーストイベントとして届き、SGR の内容は文字どおりのテキストとして運ばれる。
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({ paste: true }),
        );
        expect(keyHandler.mock.calls[0][0].sequence).toContain('0;5;5');
      });

      it('should not dispatch SGR mouse events when a paste begins mid-reassembly', async () => {
        const keyHandler = vi.fn();
        const mouseHandler = vi.fn();
        // Race: a real mouse-move starts an SGR fragment (`\x1b[<…` with no
        // terminating `M` yet), then a bracketed paste begins. paste-start must
        // not be swallowed into the SGR buffer — otherwise `isPaste` stays false
        // and an SGR left-press embedded in the pasted content gets
        // reconstructed into a real click (e.g. auto-selecting a dialog option).
        //
        // 日本語
        // 競合状態: 本物のマウス移動が SGR の断片（終端の `M` がまだ無い `\x1b[<…`）を始めた直後に、
        // ブラケットペーストが始まる。ペースト開始マーカーが SGR バッファに飲み込まれてはならない。
        // そうなると `isPaste` が false のままになり、ペースト内容に埋め込まれた SGR 左クリックが本物のクリックとして
        // 再構成されてしまう（例: ダイアログの選択肢が自動で選ばれる）。
        const partialMouseMove = '\x1b[<35;10;5';
        const embeddedClick = '\x1b[<0;5;5M';

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
          result.current.subscribeMouse(mouseHandler);
        });

        act(() => {
          // Partial mouse-move fragment arrives first (no terminating M).
          // 先にマウス移動の断片が届く（終端の M なし）。
          stdin.emit('data', Buffer.from(partialMouseMove));
          // Then a paste carrying an embedded SGR left-press.
          // 次に、SGR の左クリックを埋め込んだペーストが届く。
          stdin.emit('data', Buffer.from(`\x1b[200~${embeddedClick}\x1b[201~`));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalled();
        });

        // No mouse event should ever be dispatched from the pasted bytes.
        // 貼り付けたバイト列からマウスイベントが配信されることは決してあってはならない。
        expect(mouseHandler).not.toHaveBeenCalled();
        // The embedded SGR payload arrives as literal paste content.
        // 埋め込まれた SGR の内容は、文字どおりのペースト内容として届く。
        const pasteCall = keyHandler.mock.calls.find((c) => c[0]?.paste);
        expect(pasteCall).toBeDefined();
        expect(pasteCall?.[0].sequence).toContain('0;5;5');
      });

      it('abandons a runaway SGR mouse buffer so later keystrokes still arrive', async () => {
        const keyHandler = vi.fn();
        const mouseHandler = vi.fn();
        // A malformed `\x1b[<` with no terminator (e.g. stray subprocess output)
        // must not swallow input indefinitely: once the reassembly buffer passes
        // the SGR length cap it is abandoned, so a following keystroke is
        // delivered normally instead of being buffered and discarded.
        //
        // 日本語
        // 終端の無い不正な `\x1b[<`（例: サブプロセスの出力が紛れ込んだもの）が入力を無期限に飲み込んではならない。
        // 再構成バッファが SGR の長さ上限を超えたら破棄されるので、後続のキー入力はバッファされて捨てられることなく
        // 通常どおり届く。
        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
          result.current.subscribeMouse(mouseHandler);
        });

        act(() => {
          // Start SGR reassembly, then feed long garbage without a terminator
          // to overflow the cap, followed by a plain 'a'.
          //
          // 日本語
          // SGR の再構成を開始させ、終端の無い長いゴミデータで上限を超えさせ、その後に普通の 'a' を送る。
          stdin.emit('data', Buffer.from('\x1b[<'));
          stdin.emit('data', Buffer.from('1'.repeat(60)));
          stdin.emit('data', Buffer.from('a'));
        });

        await waitFor(() => {
          expect(
            keyHandler.mock.calls.some((c) => c[0]?.sequence === 'a'),
          ).toBe(true);
        });
        // The garbage never reconstructs into a real mouse event.
        // ゴミデータが本物のマウスイベントとして再構成されることはない。
        expect(mouseHandler).not.toHaveBeenCalled();
      });

      // 【補足】以下 4 つは、パススルーモードで SGR のホイールイベント（スクロール）がマウス購読者に届くことを、
      // 単独・分割チャンク・直前に \r / \r\n が同じチャンクで来る、の各パターンで確認する。
      it('dispatches a standalone SGR wheel event to mouse subscribers (pasteWorkaround path)', async () => {
        const mouseHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribeMouse(mouseHandler);
        });

        // A pure SGR scroll-down event (button 65) arriving alone.
        // 単独で届く純粋な SGR の下スクロールイベント（ボタン番号 65）。
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[<65;10;20M'));
        });

        await waitFor(() => {
          expect(mouseHandler).toHaveBeenCalledTimes(1);
        });
        expect(mouseHandler).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'scroll-down', col: 10, row: 20 }),
        );
      });

      it('dispatches SGR wheel event arriving in fragmented chunks (pasteWorkaround path)', async () => {
        const mouseHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribeMouse(mouseHandler);
        });

        // SGR sequence split across two stdin chunks.
        // 2 つの stdin チャンクに分割された SGR シーケンス。
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[<64;5'));
          stdin.emit('data', Buffer.from(';15M'));
        });

        await waitFor(() => {
          expect(mouseHandler).toHaveBeenCalledTimes(1);
        });
        expect(mouseHandler).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'scroll-up', col: 5, row: 15 }),
        );
      });

      it('dispatches SGR wheel event when \\r arrives in the same chunk (pasteWorkaround path)', async () => {
        const mouseHandler = vi.fn();
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
          result.current.subscribeMouse(mouseHandler);
        });

        // Windows Terminal may deliver a preceding Enter (\r) in the same
        // stdin chunk as the SGR mouse sequence. The \r must not cause
        // shouldFlushRawDataAsPaste to misclassify the SGR data as paste.
        //
        // 日本語
        // Windows Terminal は、直前の Enter（\r）を SGR マウスシーケンスと同じ stdin チャンクで送ることがある。
        // その \r によって shouldFlushRawDataAsPaste が SGR データをペーストと誤分類してはならない。
        act(() => {
          stdin.emit('data', Buffer.from('\r\x1b[<65;10;20M'));
        });

        await waitFor(() => {
          expect(mouseHandler).toHaveBeenCalledTimes(1);
        });
        expect(mouseHandler).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'scroll-down', col: 10, row: 20 }),
        );
      });

      it('dispatches SGR wheel event when \\r\\n arrives in the same chunk (pasteWorkaround path)', async () => {
        const mouseHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribeMouse(mouseHandler);
        });

        // Windows-style \r\n followed by SGR in one chunk.
        // 1 つのチャンク内で Windows 形式の \r\n の後に SGR が続く。
        act(() => {
          stdin.emit('data', Buffer.from('\r\n\x1b[<65;3;7M'));
        });

        await waitFor(() => {
          expect(mouseHandler).toHaveBeenCalledTimes(1);
        });
        expect(mouseHandler).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'scroll-down', col: 3, row: 7 }),
        );
      });

      it('should handle empty paste sequence', async () => {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send empty paste sequence: prefix immediately followed by suffix
        // 空のペーストシーケンス（開始マーカーの直後に終了マーカー）を送る
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[200~\x1b[201~'));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        // Should emit a paste event with empty content
        // 内容が空のペーストイベントが発行されるべき
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: '',
            name: '',
          }),
        );
      });

      it('should handle data before paste markers', async () => {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send data before paste sequence
        // ペーストシーケンスの前にデータを送る
        act(() => {
          stdin.emit('data', Buffer.from('before\x1b[200~pasted\x1b[201~'));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(7); // 6 chars + 1 paste event （6 文字 + ペーストイベント 1 回）
        });

        // Should process 'before' as individual characters
        // 'before' は 1 文字ずつのキー入力として処理されるべき
        expect(keyHandler).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ name: 'b' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ name: 'e' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          3,
          expect.objectContaining({ name: 'f' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          4,
          expect.objectContaining({ name: 'o' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          5,
          expect.objectContaining({ name: 'r' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          6,
          expect.objectContaining({ name: 'e' }),
        );

        // Then emit paste event
        // その後にペーストイベントが発行される
        expect(keyHandler).toHaveBeenNthCalledWith(
          7,
          expect.objectContaining({
            paste: true,
            sequence: 'pasted',
          }),
        );
      });

      it('should handle data after paste markers', async () => {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send paste sequence followed by data
        // ペーストシーケンスの後にデータを続けて送る
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[200~pasted\x1b[201~after'));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(6); // 1 paste event + 5 individual chars for 'after' （ペーストイベント 1 回 + 'after' の 5 文字）
        });

        // Should emit paste event first
        // 先にペーストイベントが発行されるべき
        expect(keyHandler).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            paste: true,
            sequence: 'pasted',
          }),
        );

        // Then process 'after' as individual characters (since it doesn't contain return)
        // 続いて 'after' が 1 文字ずつ処理される（改行 \r を含まないため）
        expect(keyHandler).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            name: 'a',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          3,
          expect.objectContaining({
            name: 'f',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          4,
          expect.objectContaining({
            name: 't',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          5,
          expect.objectContaining({
            name: 'e',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          6,
          expect.objectContaining({
            name: 'r',
            paste: false,
          }),
        );
      });

      it('should handle complex sequence with multiple paste blocks', async () => {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send complex sequence: data + paste1 + data + paste2 + data
        // 複合シーケンス（データ + ペースト1 + データ + ペースト2 + データ）を送る
        act(() => {
          stdin.emit(
            'data',
            Buffer.from(
              'start\x1b[200~first\x1b[201~middle\x1b[200~second\x1b[201~end',
            ),
          );
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(16); // 5 + 1 + 6 + 1 + 3 = 16 calls
        });

        // Check the sequence: 'start' (5 chars) + paste1 + 'middle' (6 chars) + paste2 + 'end' (3 chars as paste)
        // 順序を確認: 'start'（5 文字）+ ペースト1 + 'middle'（6 文字）+ ペースト2 + 'end'（3 文字）
        // 【注意: 実装との差異】コメントでは 'end' を「as paste」としているが、後続のアサーションでは
        // 'end' は 1 文字ずつのキー入力として検証されている（下の「'end' as individual characters」参照）。
        let callIndex = 1;

        // 'start'
        // 'start' の部分
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 's' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 't' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'a' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'r' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 't' }),
        );

        // first paste
        // 1 つ目のペースト
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({
            paste: true,
            sequence: 'first',
          }),
        );

        // 'middle'
        // 'middle' の部分
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'm' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'i' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'd' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'd' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'l' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'e' }),
        );

        // second paste
        // 2 つ目のペースト
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({
            paste: true,
            sequence: 'second',
          }),
        );

        // 'end' as individual characters (since it doesn't contain return)
        // 'end' は 1 文字ずつ処理される（改行 \r を含まないため）
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'e' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'n' }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          callIndex++,
          expect.objectContaining({ name: 'd' }),
        );
      });

      it('should handle fragmented paste markers across multiple data events', async () => {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send fragmented paste sequence
        // 断片化したペーストシーケンスを送る
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[200~partial'));
          stdin.emit('data', Buffer.from(' content\x1b[201~'));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        // Should combine the fragmented content into a single paste event
        // 断片化した内容が 1 つのペーストイベントにまとめられるべき
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: 'partial content',
          }),
        );
      });

      it('should handle multiline content within paste markers', async () => {
        const keyHandler = vi.fn();
        const multilineContent = 'line1\nline2\nline3';

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send paste sequence with multiline content
        // 複数行の内容を含むペーストシーケンスを送る
        act(() => {
          stdin.emit(
            'data',
            Buffer.from(`\x1b[200~${multilineContent}\x1b[201~`),
          );
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        // Should emit a single paste event with the multiline content
        // 複数行の内容を持つ 1 つのペーストイベントが発行されるべき
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: multilineContent,
          }),
        );
      });

      it('should handle paste markers split across buffer boundaries', async () => {
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Send paste marker split across multiple data events
        // 複数の data イベントにまたがって分割したペーストマーカーを送る
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[20'));
          stdin.emit('data', Buffer.from('0~content\x1b[2'));
          stdin.emit('data', Buffer.from('01~'));
        });

        await waitFor(() => {
          // With the current implementation, fragmented paste markers get reconstructed
          // into a single paste event for 'content'
          //
          // 日本語
          // 現在の実装では、断片化したペーストマーカーは組み立て直され、'content' の 1 つのペーストイベントになる
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        // Should reconstruct the fragmented paste markers into a single paste event
        // 断片化したペーストマーカーを組み立て直し、1 つのペーストイベントにするべき
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: 'content',
          }),
        );
      });

      it('reassembles paste content whose end marker straddles a chunk boundary', async () => {
        const keyHandler = vi.fn();

        // kittyProtocolEnabled (non-passthrough) routes stdin through
        // handleStdinData — the raw-level paste interceptor this optimization
        // adds. The straddled paste-end marker must be reassembled there, so
        // this test exercises that path rather than the legacy passthrough one.
        //
        // 日本語
        // kittyProtocolEnabled（パススルーでない）モードでは stdin は handleStdinData を通る。これがこの最適化で
        // 追加した生データレベルのペースト割り込み処理。チャンク境界をまたいだ終了マーカーはそこで組み立て直す
        // 必要があるため、このテストは旧来のパススルー経路ではなくその経路を検証する。
        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, kittyProtocolEnabled: true }),
        });

        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Large pastes arrive in many stdin chunks, and the paste-end marker
        // (\x1b[201~) can straddle a chunk boundary. The partial-marker tail
        // must be held back and prepended to the next chunk so content is never
        // truncated at the boundary — the exact case this optimization targets.
        //
        // 日本語
        // 大きなペーストは多数の stdin チャンクで届き、終了マーカー（\x1b[201~）がチャンク境界をまたぐことがある。
        // マーカーの一部に見える末尾は保留して次のチャンクの先頭に付け直さなければならない。そうすれば
        // 内容が境界で切り詰められることはない。これこそがこの最適化が狙うケース。
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[200~hello world\x1b[20'));
          stdin.emit('data', Buffer.from('1~'));
        });

        await waitFor(() => {
          expect(keyHandler).toHaveBeenCalledTimes(1);
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: 'hello world',
          }),
        );
      });

      it('Ctrl+C escapes a stuck paste in passthrough mode', () => {
        // The keypress-level Ctrl+C escape hatch (passthrough mode:
        // pasteWorkaround / Windows / Node < 20) must clear paste state and
        // dispatch the Ctrl+C keypress so the user can recover from a stuck
        // paste (paste-start without paste-end) without restarting the
        // terminal — the legacy counterpart of the raw-level idle timeout.
        //
        // 日本語
        // keypress レベルの Ctrl+C による脱出口（パススルーモード: pasteWorkaround / Windows / Node < 20）は、
        // ペースト状態をクリアし、Ctrl+C のキー入力を配信しなければならない。これによりユーザーは端末を再起動せずに
        // 詰まったペースト（開始マーカーのみで終了マーカーが無い）から復旧できる。生データレベルのアイドルタイムアウトに
        // 相当する、旧来経路での仕組み。
        const keyHandler = vi.fn();

        const { result } = renderHook(() => useKeypressContext(), {
          wrapper: ({ children }) =>
            wrapper({ children, pasteWorkaround: true }),
        });
        act(() => {
          result.current.subscribe(keyHandler);
        });

        // Enter paste mode via raw data (how passthrough mode feeds the
        // keypress-level state machine: stdin data → handleRawKeypress →
        // keypressStream → readline → handleKeypress). Send paste-start
        // with one character of content, but NO paste-end.
        //
        // 日本語
        // 生データ経由でペーストモードに入る（パススルーモードは keypress レベルの状態機械にこの経路で入力を渡す:
        // stdin の data → handleRawKeypress → keypressStream → readline → handleKeypress）。
        // ペースト開始マーカーと 1 文字の内容を送り、終了マーカーは送らない。
        act(() => {
          stdin.emit('data', Buffer.from('\x1b[200~a'));
        });

        // Ctrl+C must escape the stuck paste...
        // Ctrl+C で詰まったペーストから抜け出せなければならない…
        act(() => {
          stdin.emit('data', Buffer.from('\x03'));
        });

        // ...dispatching the Ctrl+C keypress to the handler...
        // …Ctrl+C のキー入力をハンドラーに配信し…
        const ctrlC = keyHandler.mock.calls.find(
          (c) => c[0]?.ctrl === true && c[0]?.name === 'c',
        );
        expect(ctrlC).toBeDefined();

        // ...and clearing paste state so normal typing resumes.
        // …ペースト状態をクリアして通常の入力を再開させる。
        act(() => {
          stdin.emit('data', Buffer.from('z'));
        });

        const zKey = keyHandler.mock.calls.find(
          (c) => c[0]?.sequence === 'z' && c[0]?.paste !== true,
        );
        expect(zKey).toBeDefined();
      });
    });

    it('buffers fragmented paste chunks before emitting newlines', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        act(() => {
          stdin.emit('data', Buffer.from('\r'));
          stdin.emit('data', Buffer.from('rest of paste'));
        });

        act(() => {
          vi.advanceTimersByTime(8);
        });

        // With the current implementation, fragmented data gets combined and
        // treated as a single paste event due to the buffering mechanism
        //
        // 日本語
        // 現在の実装では、断片化したデータはバッファリングの仕組みによって結合され、1 つのペーストイベントとして扱われる
        expect(keyHandler).toHaveBeenCalledTimes(1);

        // Should be treated as a paste event with the combined content
        // 結合された内容を持つペーストイベントとして扱われるべき
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            paste: true,
            sequence: '\rrest of paste',
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】パススルーモードで stdin の生データ（'data' イベント）がキー入力に変換される経路のテスト。
  // 1 文字ずつの即時処理、タブ文字の扱い、改行を含まない大きなチャンクの扱いなどを確認する。
  // vi.useFakeTimers() でタイマーを手動で進め、タイムアウト待ちの挙動を決定的に検証している。
  describe('Raw keypress pipeline', () => {
    // These tests use pasteWorkaround=true to force passthrough mode for raw keypress testing
    // これらのテストは pasteWorkaround=true でパススルーモードを強制し、生のキー入力処理を検証する

    it('should buffer input data and wait for timeout', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        // Send single character
        // 1 文字だけ送る
        act(() => {
          stdin.emit('data', Buffer.from('a'));
        });

        // With the current implementation, single characters are processed immediately
        // 現在の実装では、1 文字の入力は（タイムアウトを待たず）即座に処理される
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'a',
            sequence: 'a',
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】単独のタブ文字はペーストではなく Tab キーとして扱われる（補完操作などが壊れないように）ことを確認する。
    it('should keep a literal tab key as a non-paste keypress', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        act(() => {
          stdin.emit('data', Buffer.from('\t'));
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'tab',
            sequence: '\t',
            paste: false,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】タブを含む 1 行の文字列が 1 チャンクで届いた場合はペーストとみなし、タブで補完が誤発動しないようにする。
    it('should mark single-line tabbed raw chunks as paste', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.emit('data', Buffer.from('first\tsecond'));
      });

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledTimes(1);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: '',
          sequence: 'first\tsecond',
          paste: true,
        }),
      );
    });

    it('should concatenate new data and reset timeout', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        // Send first chunk
        // 1 つ目のチャンクを送る
        act(() => {
          stdin.emit('data', Buffer.from('hel'));
        });

        // Advance timer partially
        // タイマーを途中まで進める
        act(() => {
          vi.advanceTimersByTime(4);
        });

        // Send second chunk before timeout
        // タイムアウト前に 2 つ目のチャンクを送る
        act(() => {
          stdin.emit('data', Buffer.from('lo'));
        });

        // With the current implementation, data is processed as individual characters
        // since 'hel' doesn't contain return (0x0d)
        //
        // 日本語
        // 現在の実装では、'hel' は改行（0x0d）を含まないので、データは 1 文字ずつのキー入力として処理される
        expect(keyHandler).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            name: 'h',
            sequence: 'h',
            paste: false,
          }),
        );

        expect(keyHandler).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            name: 'e',
            sequence: 'e',
            paste: false,
          }),
        );

        expect(keyHandler).toHaveBeenNthCalledWith(
          3,
          expect.objectContaining({
            name: 'l',
            sequence: 'l',
            paste: false,
          }),
        );

        // Second chunk 'lo' is also processed as individual characters
        // 2 つ目のチャンク 'lo' も 1 文字ずつ処理される
        expect(keyHandler).toHaveBeenNthCalledWith(
          4,
          expect.objectContaining({
            name: 'l',
            sequence: 'l',
            paste: false,
          }),
        );

        expect(keyHandler).toHaveBeenNthCalledWith(
          5,
          expect.objectContaining({
            name: 'o',
            sequence: 'o',
            paste: false,
          }),
        );

        expect(keyHandler).toHaveBeenCalledTimes(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should flush immediately when buffer exceeds limit', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        // Create a large buffer that exceeds the 64 byte limit
        // 64 バイトの上限を超える大きなバッファを作る
        const largeData = 'x'.repeat(65);

        act(() => {
          stdin.emit('data', Buffer.from(largeData));
        });

        // Should flush immediately without waiting for timeout
        // Large data without return gets treated as individual characters
        //
        // 日本語
        // タイムアウトを待たずに即座に送り出されるべき。
        // 改行を含まない大きなデータは 1 文字ずつのキー入力として扱われる
        expect(keyHandler).toHaveBeenCalledTimes(65);

        // Each character should be processed individually
        // 各文字が個別に処理されるべき
        for (let i = 0; i < 65; i++) {
          expect(keyHandler).toHaveBeenNthCalledWith(
            i + 1,
            expect.objectContaining({
              name: 'x',
              sequence: 'x',
              paste: false,
            }),
          );
        }

        // Advancing timer should not cause additional calls
        // タイマーを進めても追加の呼び出しは起きないはず
        const callCountBefore = keyHandler.mock.calls.length;
        act(() => {
          vi.advanceTimersByTime(8);
        });

        expect(keyHandler).toHaveBeenCalledTimes(callCountBefore);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should clear timeout when new data arrives', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        // Send first chunk
        // 1 つ目のチャンクを送る
        act(() => {
          stdin.emit('data', Buffer.from('a'));
        });

        // Advance timer almost to completion
        // タイムアウト直前までタイマーを進める
        act(() => {
          vi.advanceTimersByTime(7);
        });

        // Send second chunk (should reset timeout)
        // 2 つ目のチャンクを送る（タイムアウトはリセットされるはず）
        act(() => {
          stdin.emit('data', Buffer.from('b'));
        });

        // With the current implementation, both characters are processed immediately
        // 現在の実装では、両方の文字とも即座に処理される
        expect(keyHandler).toHaveBeenCalledTimes(2);

        // First event should be 'a', second should be 'b'
        // 1 つ目のイベントは 'a'、2 つ目は 'b' であるべき
        expect(keyHandler).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            name: 'a',
            sequence: 'a',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            name: 'b',
            sequence: 'b',
            paste: false,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should handle multiple separate keypress events', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        // First keypress
        // 1 回目のキー入力
        act(() => {
          stdin.emit('data', Buffer.from('a'));
        });

        act(() => {
          vi.advanceTimersByTime(8);
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            sequence: 'a',
          }),
        );

        keyHandler.mockClear();

        // Second keypress after first completed
        // 1 回目の処理が終わった後の 2 回目のキー入力
        act(() => {
          stdin.emit('data', Buffer.from('b'));
        });

        act(() => {
          vi.advanceTimersByTime(8);
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            sequence: 'b',
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should handle rapid sequential data within buffer limit', () => {
      vi.useFakeTimers();
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), {
        wrapper: ({ children }) => wrapper({ children, pasteWorkaround: true }),
      });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      try {
        // Send multiple small chunks rapidly
        // 小さなチャンクを立て続けに送る
        act(() => {
          stdin.emit('data', Buffer.from('h'));
          stdin.emit('data', Buffer.from('e'));
          stdin.emit('data', Buffer.from('l'));
          stdin.emit('data', Buffer.from('l'));
          stdin.emit('data', Buffer.from('o'));
        });

        // With the current implementation, each character is processed immediately
        // 現在の実装では、各文字は即座に処理される
        expect(keyHandler).toHaveBeenCalledTimes(5);

        // Each character should be processed as individual keypress events
        // 各文字が個別のキー入力イベントとして処理されるべき
        expect(keyHandler).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            name: 'h',
            sequence: 'h',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            name: 'e',
            sequence: 'e',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          3,
          expect.objectContaining({
            name: 'l',
            sequence: 'l',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          4,
          expect.objectContaining({
            name: 'l',
            sequence: 'l',
            paste: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          5,
          expect.objectContaining({
            name: 'o',
            sequence: 'o',
            paste: false,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】キー入力のデバッグログ設定（debugKeystrokeLogging）の有無にかかわらず Kitty シーケンスが正しく
  // 処理されること、また不正に長いシーケンスでバッファがあふれてもクラッシュしないことを確認する。
  describe('debug keystroke logging', () => {
    it('should handle kitty sequences when debugKeystrokeLogging is false', async () => {
      const keyHandler = vi.fn();

      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <KeypressProvider
          kittyProtocolEnabled={true}
          debugKeystrokeLogging={false}
        >
          {children}
        </KeypressProvider>
      );

      const { result } = renderHook(() => useKeypressContext(), { wrapper });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send a kitty sequence - should work without debug logging
      // Kitty シーケンスを送る — デバッグログ無しでも動作するはず
      act(() => {
        stdin.sendKittySequence('\x1b[27u');
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'escape',
          kittyProtocol: true,
        }),
      );
    });

    it('should handle kitty sequences when debugKeystrokeLogging is true', async () => {
      const keyHandler = vi.fn();

      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <KeypressProvider
          kittyProtocolEnabled={true}
          debugKeystrokeLogging={true}
        >
          {children}
        </KeypressProvider>
      );

      const { result } = renderHook(() => useKeypressContext(), { wrapper });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send a complete kitty sequence for escape - should work with debug logging
      // Escape の完全な Kitty シーケンスを送る — デバッグログ有りでも動作するはず
      act(() => {
        stdin.sendKittySequence('\x1b[27u');
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'escape',
          kittyProtocol: true,
        }),
      );
    });

    it('should handle kitty buffer overflow without crashing', async () => {
      const keyHandler = vi.fn();

      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <KeypressProvider
          kittyProtocolEnabled={true}
          debugKeystrokeLogging={true}
        >
          {children}
        </KeypressProvider>
      );

      const { result } = renderHook(() => useKeypressContext(), { wrapper });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send an invalid long sequence to trigger overflow - should not crash
      // 不正に長いシーケンスを送ってバッファあふれを起こす — クラッシュしないはず
      const longInvalidSequence = '\x1b[' + 'x'.repeat(100);
      expect(() => {
        act(() => {
          stdin.sendKittySequence(longInvalidSequence);
        });
      }).not.toThrow();
    });
  });

  // 【補足】Home/End/F1/Delete/PageUp などの機能キーについて、修飾パラメーター付き（ESC[1;2H 等）と
  // 旧来の形式（ESC[A 等）の両方を it.each の表駆動テストで検証する。$sequence や $expected.name は
  // テスト名に表の値を埋め込むための vitest の書式。
  describe('Parameterized functional keys', () => {
    it.each([
      // Parameterized
      // パラメーター付きの形式
      { sequence: `\x1b[1;2H`, expected: { name: 'home', shift: true } },
      { sequence: `\x1b[1;5F`, expected: { name: 'end', ctrl: true } },
      { sequence: `\x1b[1;1P`, expected: { name: 'f1' } },
      { sequence: `\x1b[1;3Q`, expected: { name: 'f2', meta: true } },
      { sequence: `\x1b[3~`, expected: { name: 'delete' } },
      { sequence: `\x1b[5~`, expected: { name: 'pageup' } },
      { sequence: `\x1b[6~`, expected: { name: 'pagedown' } },
      { sequence: `\x1b[1~`, expected: { name: 'home' } },
      { sequence: `\x1b[4~`, expected: { name: 'end' } },
      { sequence: `\x1b[2~`, expected: { name: 'insert' } },
      // Legacy Arrows
      // 旧来形式の矢印キー
      {
        sequence: `\x1b[A`,
        expected: { name: 'up', ctrl: false, meta: false, shift: false },
      },
      {
        sequence: `\x1b[B`,
        expected: { name: 'down', ctrl: false, meta: false, shift: false },
      },
      {
        sequence: `\x1b[C`,
        expected: { name: 'right', ctrl: false, meta: false, shift: false },
      },
      {
        sequence: `\x1b[D`,
        expected: { name: 'left', ctrl: false, meta: false, shift: false },
      },
      // Legacy Home/End
      // 旧来形式の Home/End
      {
        sequence: `\x1b[H`,
        expected: { name: 'home', ctrl: false, meta: false, shift: false },
      },
      {
        sequence: `\x1b[F`,
        expected: { name: 'end', ctrl: false, meta: false, shift: false },
      },
    ])(
      'should recognize sequence "$sequence" as $expected.name',
      ({ sequence, expected }) => {
        const keyHandler = vi.fn();
        const { result } = renderHook(() => useKeypressContext(), { wrapper });
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.sendKittySequence(sequence));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining(expected),
        );
      },
    );
  });

  // 【補足】Kitty の CSI-u 形式で届く印字可能キー（スペース・英字）を文字入力として扱うこと、
  // 未対応の CSI-u キー（CapsLock など）は捨てつつ後続の入力を妨げないことを確認する。
  describe('Printable CSI-u keys', () => {
    it('parses kitty CSI-u space as a space key with literal sequence', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[32u`));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'space',
          sequence: ' ',
          kittyProtocol: true,
        }),
      );
    });

    it('parses kitty CSI-u printable letters as literal input', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[100u`)); // 'd'

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'd',
          sequence: 'd',
          kittyProtocol: true,
        }),
      );
    });

    it('drops unsupported Kitty CSI-u keys without blocking later input', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[57358u`)); // CAPS_LOCK （CapsLock キー。未対応なので捨てられる）
      act(() =>
        stdin.pressKey({
          name: 'a',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'a',
        }),
      );

      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'a',
          sequence: 'a',
        }),
      );
    });

    it('recovers plain text that arrives in the same chunk after an unsupported CSI-u key', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() =>
        stdin.pressKey({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x1b[57358ua',
        }),
      );

      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'a',
          sequence: 'a',
          kittyProtocol: true,
        }),
      );
    });

    it('drops unsupported CSI-u variants with event metadata and keeps parsing', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[57358;1:1u\x1b[100u`));

      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'd',
          sequence: 'd',
          kittyProtocol: true,
        }),
      );
    });
  });

  // 【補足】Kitty はテンキー（keypad）を Unicode の私用領域（57399 以降）のキーコードで送る。
  // それらを数字・記号・矢印などの通常キーに変換できること、未割り当てのコードでは何も発行しないことを確認する。
  describe('Kitty keypad private-use keys', () => {
    it.each([
      { keyCode: 57399, digit: '0' },
      { keyCode: 57400, digit: '1' },
      { keyCode: 57401, digit: '2' },
      { keyCode: 57402, digit: '3' },
      { keyCode: 57403, digit: '4' },
      { keyCode: 57404, digit: '5' },
      { keyCode: 57405, digit: '6' },
      { keyCode: 57406, digit: '7' },
      { keyCode: 57407, digit: '8' },
      { keyCode: 57408, digit: '9' },
    ])(
      'parses kitty keypad digit keyCode $keyCode as "$digit"',
      ({ keyCode, digit }) => {
        const keyHandler = vi.fn();
        const { result } = renderHook(() => useKeypressContext(), { wrapper });
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.sendKittySequence(`\x1b[${keyCode}u`));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: digit,
            sequence: digit,
            kittyProtocol: true,
          }),
        );
      },
    );

    it.each([
      { keyCode: 57409, char: '.' },
      { keyCode: 57410, char: '/' },
      { keyCode: 57411, char: '*' },
      { keyCode: 57412, char: '-' },
      { keyCode: 57413, char: '+' },
      { keyCode: 57415, char: '=' },
      { keyCode: 57416, char: ',' },
    ])(
      'parses kitty keypad printable keyCode $keyCode as "$char"',
      ({ keyCode, char }) => {
        const keyHandler = vi.fn();
        const { result } = renderHook(() => useKeypressContext(), { wrapper });
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.sendKittySequence(`\x1b[${keyCode}u`));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: char,
            sequence: char,
            kittyProtocol: true,
          }),
        );
      },
    );

    it.each([
      { keyCode: 57417, name: 'left' },
      { keyCode: 57418, name: 'right' },
      { keyCode: 57419, name: 'up' },
      { keyCode: 57420, name: 'down' },
      { keyCode: 57421, name: 'pageup' },
      { keyCode: 57422, name: 'pagedown' },
      { keyCode: 57423, name: 'home' },
      { keyCode: 57424, name: 'end' },
      { keyCode: 57425, name: 'insert' },
      { keyCode: 57426, name: 'delete' },
    ])(
      'parses kitty keypad functional keyCode $keyCode as $name',
      ({ keyCode, name }) => {
        const keyHandler = vi.fn();
        const { result } = renderHook(() => useKeypressContext(), { wrapper });
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.sendKittySequence(`\x1b[${keyCode};5u`));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name,
            ctrl: true,
            kittyProtocol: true,
          }),
        );
      },
    );

    it('does not emit a placeholder for unmapped private-use keyCodes', () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[57398u`));

      expect(keyHandler).not.toHaveBeenCalled();
    });
  });

  // 【補足】Shift+Tab の 2 つの表現（旧来の ESC[Z と、パラメーター付きの ESC[1;2Z）がどちらも認識されることを確認する。
  describe('Shift+Tab forms', () => {
    it.each([
      { sequence: `\x1b[Z`, description: 'legacy reverse Tab' },
      { sequence: `\x1b[1;2Z`, description: 'parameterized reverse Tab' },
    ])(
      'should recognize $description "$sequence" as Shift+Tab',
      ({ sequence }) => {
        const keyHandler = vi.fn();
        const { result } = renderHook(() => useKeypressContext(), { wrapper });
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.sendKittySequence(sequence));
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'tab', shift: true }),
        );
      },
    );
  });

  // 【補足】1 つのチャンクに複数のシーケンスが連結されて届くケース（Delete の連打など）や、
  // 不完全なシーケンスの後に完全なシーケンスが来るケースを正しく分解できることを確認する。
  describe('Double-tap and batching', () => {
    it('should emit two delete events for double-tap CSI[3~', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[3~`));
      act(() => stdin.sendKittySequence(`\x1b[3~`));

      expect(keyHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ name: 'delete' }),
      );
      expect(keyHandler).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ name: 'delete' }),
      );
    });

    it('should parse two concatenated tilde-coded sequences in one chunk', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.sendKittySequence(`\x1b[3~\x1b[5~`));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'delete' }),
      );
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'pageup' }),
      );
    });

    it('should ignore incomplete CSI then parse the next complete sequence', async () => {
      const keyHandler = vi.fn();
      const { result } = renderHook(() => useKeypressContext(), { wrapper });
      act(() => result.current.subscribe(keyHandler));

      // Incomplete ESC sequence then a complete Delete
      // 不完全な ESC シーケンスの後に完全な Delete が来る
      act(() => {
        // Provide an incomplete ESC sequence chunk with a real ESC character
        // 本物の ESC 文字を含む、不完全な ESC シーケンスのチャンクを送る
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          sequence: '\x1b[1;',
        });
      });
      act(() => stdin.sendKittySequence(`\x1b[3~`));

      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'delete' }),
      );
    });
  });
});

// 【補足】ファイルを端末にドラッグ&ドロップすると、パスが引用符付きの文字列として入力される。
// 現在の実装は引用符でドラッグを検知して溜め込むことはせず、すべての文字を即座に配信することを確認する
// 以前は引用符を起点にバッファしていたが、引用符の打鍵で入力が遅れるため廃止された。
// 最近の端末はファイルのドロップをブラケットペーストで送るので、そちらで処理される（KeypressContext.tsx の注記参照）。
describe('Drag and Drop Handling', () => {
  let stdin: MockStdin;
  const mockSetRawMode = vi.fn();

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <KeypressProvider kittyProtocolEnabled={true}>{children}</KeypressProvider>
  );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    stdin = new MockStdin();
    (useStdin as Mock).mockReturnValue({
      stdin,
      setRawMode: mockSetRawMode,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('drag start by quotes', () => {
    it('should broadcast single quote immediately without lag', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), { wrapper });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: SINGLE_QUOTE,
        });
      });

      // Quote should be broadcast immediately without any delay
      // 引用符は遅延なく即座に配信されるべき
      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          sequence: SINGLE_QUOTE,
          paste: false,
        }),
      );
    });

    it('should broadcast double quote immediately without lag', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), { wrapper });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: DOUBLE_QUOTE,
        });
      });

      // Quote should be broadcast immediately without any delay
      // 引用符は遅延なく即座に配信されるべき
      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          sequence: DOUBLE_QUOTE,
          paste: false,
        }),
      );
    });
  });

  describe('drag collection and completion', () => {
    it('should broadcast all characters immediately (no quote-based drag detection)', async () => {
      const keyHandler = vi.fn();

      const { result } = renderHook(() => useKeypressContext(), { wrapper });

      act(() => {
        result.current.subscribe(keyHandler);
      });

      // Send quote
      // 引用符を送る
      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: SINGLE_QUOTE,
        });
      });

      expect(keyHandler).toHaveBeenCalledTimes(1);

      // Send path characters - all should be broadcast immediately
      // パスの文字を送る — すべて即座に配信されるべき
      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '/',
        });
      });

      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'p',
        });
      });

      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'a',
        });
      });

      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 't',
        });
      });

      act(() => {
        stdin.pressKey({
          name: undefined,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'h',
        });
      });

      // All characters should be broadcast immediately
      // すべての文字が即座に配信されるべき
      expect(keyHandler).toHaveBeenCalledTimes(6);

      // Fast-forward timeout - should not trigger any additional broadcasts
      // タイムアウトまで時間を進める — 追加の配信は起きないはず
      act(() => {
        vi.advanceTimersByTime(DRAG_COMPLETION_TIMEOUT_MS + 10);
      });

      // Still 6 broadcasts - no drag detection
      // 配信は 6 回のまま — ドラッグ検知は行われない
      expect(keyHandler).toHaveBeenCalledTimes(6);
    });
  });
});
