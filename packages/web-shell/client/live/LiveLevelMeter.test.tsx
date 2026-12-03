/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: ライブ音声通話中にマイク入力の音量を棒グラフで表示する
// LiveLevelMeter（live/LiveLevelMeter.tsx）のテスト。メーターは音声キャプチャ側
// （live/useLiveBrowserHost.ts）が ref（{ current: { level, at, dropping } }）に書き込む最新の音量を、
// requestAnimationFrame（画面の描画ごとに呼ばれるコールバック）のループで読み取り、
// CSS カスタムプロパティ（LIVE_LEVEL_PROPERTY）を更新してバーの長さを変える。
// React の state を使わず ref + rAF にしているのは、毎フレームの再レンダリングを避けるため。
// テストでは requestAnimationFrame / cancelAnimationFrame を偽物に差し替え、
// paintFrames() で「時計を進めて溜まったフレームを手動で実行する」ことで時間経過を再現する。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveLevelMeter, LIVE_LEVEL_PROPERTY } from './LiveLevelMeter';
import type { LiveInputLevel } from './useLiveBrowserHost';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】frames: 予約された rAF コールバック、cancelled: キャンセルされたハンドル、
// clock: 偽の現在時刻（ミリ秒）。rAF に渡す時刻と、音声フレームの記録時刻 at の両方に使う。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
let frames: FrameRequestCallback[] = [];
let cancelled: number[] = [];
let clock = 0;

/** Advance the display by `count` frames of `intervalMs` each. （画面表示を `intervalMs` 間隔で `count` フレーム進める。既定は 60Hz 相当） */
function paintFrames(count = 1, intervalMs = 1000 / 60): void {
  for (let i = 0; i < count; i++) {
    clock += intervalMs;
    const pending = frames;
    frames = [];
    act(() => {
      pending.forEach((frame) => frame(clock));
    });
  }
}

/** An audio frame captured "now", as the capture callback would record it. （キャプチャ側のコールバックが記録するのと同じ形で「今」受け取った音声フレームを模す。dropping=true はデーモンへ送れず捨てている状態） */
function heard(
  value: { current: LiveInputLevel },
  level: number,
  dropping = false,
): void {
  value.current = { level, at: clock, dropping };
}

function meter(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-live-level-meter]')!;
}

// 【補足】バー要素の CSS プロパティから現在描画されている音量（0〜1）を読み取る。
function level(): number {
  const bar = meter().querySelector<HTMLElement>('div');
  return Number(bar?.style.getPropertyValue(LIVE_LEVEL_PROPERTY) ?? '');
}

function input(): { current: LiveInputLevel } {
  return { current: { level: 0, at: clock, dropping: false } };
}

const onDroppingChange = vi.fn();

function meterElement(
  value: { current: LiveInputLevel },
  muted: boolean,
): React.JSX.Element {
  return (
    <LiveLevelMeter
      level={value}
      muted={muted}
      label="mic"
      droppingLabel="not reaching the daemon"
      onDroppingChange={onDroppingChange}
    />
  );
}

function mount(value: { current: LiveInputLevel }, muted = false): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(meterElement(value, muted)));
  mounted.push({ root, container });
  return container;
}

beforeEach(() => {
  frames = [];
  cancelled = [];
  clock = 10_000;
  onDroppingChange.mockReset();
  let nextHandle = 1;
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
    frames.push(frame);
    return nextHandle++;
  });
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
    cancelled.push(handle);
  });
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('LiveLevelMeter', () => {
  // 【補足】音量が上がるときは即座に追従し（アタック）、下がるときはゆっくり減衰する（リリース）
  // ことを検証。生の RMS（二乗平均平方根＝音の大きさ）は小さい値なので 8 倍に増幅して表示している。
  it('follows speech up immediately and lets it fall back gradually', () => {
    const value = input();
    mount(value);

    // Raw RMS is small; the meter amplifies it the way dictation's does.
    // （訳）生の RMS 値は小さいので、音声入力（dictation）のメーターと同様に増幅して表示する。
    heard(value, 0.05);
    paintFrames();
    expect(level()).toBeCloseTo(0.4, 3);

    // A louder frame is taken at once...
    // （訳）より大きい音のフレームは即座に反映され……
    heard(value, 0.1);
    paintFrames();
    expect(level()).toBeCloseTo(0.8, 3);

    // ...and silence decays instead of snapping to zero, so the bar reads as
    // a voice rather than flickering once per audio frame.
    // （訳）……無音になっても一気に 0 にはならず減衰する。そのためバーは音声フレームごとに
    // ちらつくのではなく、声の動きとして見える。
    heard(value, 0);
    paintFrames();
    expect(level()).toBeCloseTo(0.68, 2);
    for (let i = 0; i < 10; i++) {
      heard(value, 0);
      paintFrames();
    }
    expect(level()).toBeLessThan(0.2);
  });

  // 【補足】減衰を「フレーム数」ではなく「経過時間」で計算していることを検証。
  // 60Hz と 144Hz のディスプレイで、同じ 64ms 後の減衰率がほぼ同じであることを比べる。
  it('falls at the same speed whatever the display refresh rate', () => {
    // One audio frame apart (~64 ms), on a 60 Hz and on a 144 Hz display.
    // （訳）音声フレーム 1 個分（約 64ms）の間隔を、60Hz と 144Hz のディスプレイで試す。
    const falls = [1000 / 60, 1000 / 144].map((interval) => {
      for (const { root, container } of mounted.splice(0)) {
        act(() => root.unmount());
        container.remove();
      }
      frames = [];
      const value = input();
      mount(value);
      heard(value, 0.125);
      paintFrames(1, interval);
      const peak = level();
      const steps = Math.round(64 / interval);
      for (let i = 0; i < steps; i++) {
        heard(value, 0);
        paintFrames(1, interval);
      }
      return level() / peak;
    });

    // Per-frame decay would leave ~52% at 60 Hz but ~23% at 144 Hz: the bar
    // would saw-tooth between audio frames on a fast display.
    // （訳）フレームごとに一定率で減衰させると 60Hz では約 52%、144Hz では約 23% 残ることになり、
    // 高速なディスプレイでは音声フレームの合間にバーがのこぎり歯状に上下してしまう。
    expect(falls[0]).toBeGreaterThan(0.45);
    expect(falls[1]).toBeGreaterThan(0.45);
    expect(Math.abs(falls[0]! - falls[1]!)).toBeLessThan(0.06);
  });

  // 【補足】音声フレームが届かなくなった（記録時刻 at が古いまま）場合、最後の値で固まらず
  // 0 まで落ちることを検証。マイクが止まったのに音が入っているように見える誤表示を防ぐ。
  it('drops to zero when audio frames stop arriving, instead of freezing', () => {
    const value = input();
    mount(value);
    heard(value, 0.1);
    paintFrames();
    expect(level()).toBeCloseTo(0.8, 3);

    // The capture callback stalls (suspended AudioContext, device change):
    // the ref keeps its last level and its old timestamp.
    // （訳）キャプチャのコールバックが止まる（AudioContext の一時停止やデバイス切り替え）と、
    // ref には最後の音量と古いタイムスタンプが残り続ける。
    paintFrames(15); // 250 ms （250 ミリ秒分）
    const afterStall = level();
    paintFrames(60); // a further second （さらに 1 秒分）
    expect(afterStall).toBeLessThan(0.8);
    expect(level()).toBe(0);
  });

  // 【補足】dropping=true（音声はマイクで取れているが、送信が詰まってデーモンに届かず捨てている）
  // のとき、data-dropping 属性とツールチップ（title）が切り替わることを検証。
  it('shows that frames are being dropped rather than sent', () => {
    const value = input();
    mount(value);
    expect(meter().dataset['dropping']).toBe('false');
    expect(meter().title).toBe('mic');

    heard(value, 0.1, true);
    paintFrames();
    // The bar still follows the voice: the microphone is not the problem.
    // （訳）バーは声に追従し続ける。問題はマイクではない（送信側の問題だ）と分かるようにするため。
    expect(level()).toBeGreaterThan(0);
    expect(meter().dataset['dropping']).toBe('true');
    expect(meter().title).toBe('not reaching the daemon');

    heard(value, 0.1, false);
    paintFrames();
    expect(meter().dataset['dropping']).toBe('false');
    expect(meter().title).toBe('mic');
  });

  // 【補足】onDroppingChange（親ダイアログへの通知）は状態が変わったときだけ 1 回呼ばれ、
  // 毎フレーム呼ばれたり、初期状態の「問題なし」を通知したりしないことを検証。
  it('reports a dropping flip once, not on every frame, and never the initial "fine"', () => {
    const value = input();
    mount(value);
    heard(value, 0.1);
    paintFrames(5);
    // "Not dropping" is what the dialog already assumes.
    // （訳）「捨てていない」はダイアログが最初から前提としている状態なので、通知不要。
    expect(onDroppingChange).not.toHaveBeenCalled();

    for (let i = 0; i < 20; i++) {
      heard(value, 0.1, true);
      paintFrames();
    }
    expect(onDroppingChange.mock.calls).toEqual([[true]]);

    for (let i = 0; i < 20; i++) {
      heard(value, 0.1, false);
      paintFrames();
    }
    expect(onDroppingChange.mock.calls).toEqual([[true], [false]]);
  });

  // 【補足】ミュートされた（またはメーターが消えた）ら「捨てている」報告を取り消す（false を通知）。
  // 取り消さないと、親に古い警告が残り続けてしまう。
  it('withdraws a dropping report when it is muted or goes away', () => {
    const value = input();
    mount(value);
    heard(value, 0.1, true);
    paintFrames();
    expect(onDroppingChange).toHaveBeenLastCalledWith(true);

    const { root } = mounted[0]!;
    act(() => root.render(meterElement(value, true)));
    expect(onDroppingChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】通話中にミュートしたら、バーに 0 を実際に描画し、rAF ループもキャンセルして止めること
  // （空回りし続けない＝CPU を無駄に使わない）を検証。
  it('paints zero and stops animating when input becomes muted mid-call', () => {
    const value = input();
    const container = mount(value);
    heard(value, 0.1);
    paintFrames();
    expect(level()).toBeCloseTo(0.8, 3);
    expect(frames).toHaveLength(1);

    const bar = container.querySelector<HTMLElement>(
      '[data-live-level-meter] > div',
    )!;
    const paint = vi.spyOn(bar.style, 'setProperty');
    const { root } = mounted[0]!;
    act(() => root.render(meterElement(value, true)));

    // An actual paint of 0 — `level()` alone reads 0 for "never painted" too.
    // （訳）実際に 0 を描画したことを確認する。`level()` だけでは「一度も描画していない」場合も 0 と読めるため。
    expect(paint).toHaveBeenCalledWith(LIVE_LEVEL_PROPERTY, '0.000');
    expect(cancelled).not.toHaveLength(0);
    // And nothing is queued any more: the loop is over, not idling.
    // （訳）もう何も予約されていない。ループは待機中ではなく終了している。
    frames = [];
    paintFrames(5);
    expect(level()).toBe(0);
    expect(frames).toHaveLength(0);
  });

  // 【補足】無音で 0 に落ち着いたら、同じ値を毎フレーム書き直さない（不要なスタイル更新を避ける）。
  it('settles at zero and stops rewriting the same value', () => {
    const value = input();
    const container = mount(value);
    heard(value, 0.1);
    paintFrames();
    for (let i = 0; i < 60; i++) {
      heard(value, 0);
      paintFrames();
    }
    expect(level()).toBe(0);

    const bar = container.querySelector<HTMLElement>(
      '[data-live-level-meter] > div',
    )!;
    const spy = vi.spyOn(bar.style, 'setProperty');
    paintFrames(30);
    // Silence must not repaint the property on every frame.
    // （訳）無音の間、毎フレーム CSS プロパティを再設定してはいけない。
    expect(spy).not.toHaveBeenCalled();
  });

  // 【補足】増幅後に 1 を超える大音量でも、メーターの上限 1 で頭打ち（clamp）にする。
  it('clamps a loud frame to the top of the meter', () => {
    const value = input();
    mount(value);
    heard(value, 1);
    paintFrames();
    expect(level()).toBe(1);
  });

  it('holds at zero while input is muted, and does not animate', () => {
    const value = input();
    heard(value, 0.5);
    mount(value, true);

    expect(level()).toBe(0);
    expect(frames).toHaveLength(0);
    expect(meter().getAttribute('data-muted')).toBe('true');
  });

  it('stops painting once it is gone', () => {
    const value = input();
    mount(value);
    paintFrames();
    const { root, container } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();

    expect(cancelled).not.toHaveLength(0);
  });

  // 【補足】メーターは装飾扱い（aria-hidden）で、スクリーンリーダーには読ませない。
  // 意味のある情報（通話状態）は隣の表示が担うため。
  it('is decorative: the call state beside it carries the meaning', () => {
    mount(input());
    expect(meter().getAttribute('aria-hidden')).toBe('true');
    expect(meter().getAttribute('title')).toBe('mic');
  });
});
