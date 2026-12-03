/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: early-input.ts の検証。CLI 起動直後、UI（入力欄 composer）がまだ表示されていない間に
// ユーザーが打ったキーは utils/earlyInputCapture.ts が stdin から取り込んでバッファに貯めている。
// early-input.ts はそのバッファを
//   1. decodeCapturedInput: 制御文字やエスケープシーケンスを取り除いた純粋なテキストに変換し、
//   2. drainCapturedInputAsText: バッファから 1 回だけ取り出し、
//   3. injectCapturedInput / armCapturedInputInjection: 入力欄が現れるまでタイマーで待って流し込む。
// 呼び出し元は start-opentui-ui.tsx。これがないと、起動中に打った文字が消えたりゴミ文字が入力欄に混ざったりする。
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  armCapturedInputInjection,
  decodeCapturedInput,
  drainCapturedInputAsText,
  injectCapturedInput,
} from './early-input.js';
import { resetCaptureState } from '../../utils/earlyInputCapture.js';

// 【補足】キャプチャしたバイト列のデコード。端末が送るエスケープシーケンス（矢印キー・ファンクションキー・
// 色指定など）や制御文字を除去し、人が打った文字（改行と日本語・中国語などのマルチバイト文字を含む）だけを残す。
describe('decodeCapturedInput', () => {
  it('returns empty for an empty buffer', () => {
    expect(decodeCapturedInput(Buffer.alloc(0))).toBe('');
  });

  it('keeps printable text and spaces', () => {
    expect(decodeCapturedInput(Buffer.from('hello world'))).toBe('hello world');
  });

  it('keeps newlines but strips carriage returns', () => {
    expect(decodeCapturedInput(Buffer.from('line1\nline2\r'))).toBe(
      'line1\nline2',
    );
  });

  it('strips Ctrl+C and other C0 control bytes', () => {
    expect(decodeCapturedInput(Buffer.from('ab\x03cd\x7f'))).toBe('abcd');
  });

  it('strips CSI escape sequences (arrow keys, etc.)', () => {
    expect(decodeCapturedInput(Buffer.from('x\u001B[Ay\u001B[1;5Cz'))).toBe(
      'xyz',
    );
  });

  it('strips SS3 function-key sequences whole (F1-F4) instead of leaking the payload', () => {
    // The capture filter preserves ESC O P/Q/R/S as user input, so decoding
    // must remove the whole sequence: the C0 pass would otherwise drop only
    // the bare ESC and leave the O+letter in the composer (R1-74).
    // 日本語
    // キャプチャ側のフィルターは ESC O P/Q/R/S（F1〜F4 キー）をユーザー入力として残すので、デコード側でシーケンス全体を
    // 取り除かなければならない。そうしないと制御文字の除去処理が裸の ESC だけを消し、O＋英字が入力欄に残ってしまう（R1-74）。
    expect(
      decodeCapturedInput(Buffer.from('a\u001BOPb\u001BOQc\u001BORd\u001BOSe')),
    ).toBe('abcde');
  });

  it('preserves multibyte (CJK) input', () => {
    expect(decodeCapturedInput(Buffer.from('你好，世界'))).toBe('你好，世界');
  });

  it('strips CSI colon params, intermediates and private flags (R1-5)', () => {
    // kitty CSI-u colon parameters, space intermediate + private `?` flag:
    // the full ECMA-48 production must be consumed as one sequence.
    // 日本語
    // kitty 端末の CSI-u 形式のコロン区切りパラメーター、空白の中間バイト（intermediate）、プライベートフラグ `?`。
    // ECMA-48 の文法全体を 1 つのシーケンスとして消費しなければならない。
    expect(
      decodeCapturedInput(
        Buffer.from('\u001B[38:5:208mA\u001B[ qB\u001B[?25lC'),
      ),
    ).toBe('ABC');
  });

  it('drops a truncated trailing CSI sequence (R1-5)', () => {
    // A replay cut mid-sequence must not leak '[12;3' into the composer.
    // 日本語: シーケンスの途中で切れた再生データで、'[12;3' が入力欄に漏れてはならない。
    expect(decodeCapturedInput(Buffer.from('AB\u001B[12;3'))).toBe('AB');
  });
});

// 【補足】何もキャプチャされていなければ空文字を返す。resetCaptureState でグローバルなキャプチャ状態を毎回初期化する。
describe('drainCapturedInputAsText', () => {
  afterEach(() => resetCaptureState());

  it('returns empty string when nothing was captured', () => {
    resetCaptureState();
    expect(drainCapturedInputAsText()).toBe('');
  });
});

// 【補足】入力欄のハンドル（setText を持つオブジェクト）が現れるまで一定間隔で再試行し、現れたら 1 回だけ書き込む。
// setTimeoutFn / clearTimeoutFn を差し替えられるので、フェイクタイマーで時間を制御して検証する。
describe('injectCapturedInput', () => {
  afterEach(() => vi.useRealTimers());

  it('injects text once the composer handle appears', () => {
    vi.useFakeTimers();
    const setTimeoutFn = (fn: () => void, ms: number) => setTimeout(fn, ms);
    const clearTimeoutFn = (h: unknown) =>
      clearTimeout(h as ReturnType<typeof setTimeout>);

    let handle: { setText: (t: string) => void } | null = null;
    const setText = vi.fn();

    injectCapturedInput(() => handle, 'hello', {
      intervalMs: 10,
      maxAttempts: 5,
      setTimeoutFn,
      clearTimeoutFn,
    });

    // Not attached yet: nothing written.
    // 日本語: まだ入力欄がつながっていない。何も書き込まれない。
    vi.advanceTimersByTime(10);
    expect(setText).not.toHaveBeenCalled();

    handle = { setText };
    vi.advanceTimersByTime(10);
    expect(setText).toHaveBeenCalledWith('hello');
  });

  it('does nothing for empty text', () => {
    const setTimeoutFn = vi.fn();
    const dispose = injectCapturedInput(() => null, '', { setTimeoutFn });
    expect(setTimeoutFn).not.toHaveBeenCalled();
    dispose();
  });

  it('stops retrying after maxAttempts without a handle', () => {
    vi.useFakeTimers();
    const setTimeoutFn = (fn: () => void, ms: number) => setTimeout(fn, ms);
    const clearTimeoutFn = (h: unknown) =>
      clearTimeout(h as ReturnType<typeof setTimeout>);
    const dispose = injectCapturedInput(() => null, 'x', {
      intervalMs: 1,
      maxAttempts: 2,
      setTimeoutFn,
      clearTimeoutFn,
    });
    // Should not throw or loop forever; disposing is a no-op afterwards.
    // 日本語: 例外も無限ループも起きないこと。その後の dispose は何もしない（no-op）。
    vi.advanceTimersByTime(100);
    dispose();
  });
});

// 【補足】armCapturedInputInjection は injectCapturedInput の再試行予算（maxAttempts）を使い切っても、
// 一定時間後に再度予約（re-arm）する。起動時のダイアログ（認証・フォルダー信頼など）で入力欄の表示が遅れても
// 取り込んだ入力を失わないため。
describe('armCapturedInputInjection', () => {
  afterEach(() => vi.useRealTimers());

  it('re-arms past the budget and delivers once the composer mounts (R6-3)', () => {
    vi.useFakeTimers();
    let handle: { setText: (t: string) => void } | null = null;
    const setText = vi.fn();

    const dispose = armCapturedInputInjection(() => handle, 'early text', {
      intervalMs: 25,
      maxAttempts: 4,
    });

    // Boot dialog keeps the composer unmounted: the first budget exhausts
    // without a delivery.
    // 日本語: 起動時のダイアログが入力欄を未マウントのままにしているので、最初の予算は配送なしで使い切られる。
    vi.advanceTimersByTime(25 * 4 + 10);
    expect(setText).not.toHaveBeenCalled();

    // Dialog closes, composer mounts: a later budget still delivers.
    // 日本語: ダイアログが閉じて入力欄がマウントされる。後の予算で配送される。
    handle = { setText };
    vi.advanceTimersByTime(250 + 25 * 4 + 10);
    expect(setText).toHaveBeenCalledTimes(1);
    expect(setText).toHaveBeenCalledWith('early text');

    // Delivered exactly once — no second poller rewrites the composer.
    // 日本語: 配送はちょうど 1 回。2 つ目のポーラーが入力欄を書き換えることはない。
    vi.advanceTimersByTime(5000);
    expect(setText).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('does nothing for empty text', () => {
    const setTimeoutFn = vi.fn();
    const dispose = armCapturedInputInjection(() => null, '', {
      setTimeoutFn,
    });
    expect(setTimeoutFn).not.toHaveBeenCalled();
    dispose();
  });

  it('cancels the pending re-arm when disposed', () => {
    vi.useFakeTimers();
    let handle: { setText: (t: string) => void } | null = null;
    const setText = vi.fn();
    const dispose = armCapturedInputInjection(() => handle, 'x', {
      intervalMs: 25,
      maxAttempts: 2,
    });
    vi.advanceTimersByTime(100); // first budget exhausts （最初の予算を使い切る）
    dispose();
    handle = { setText };
    vi.advanceTimersByTime(2000);
    expect(setText).not.toHaveBeenCalled();
  });
});
