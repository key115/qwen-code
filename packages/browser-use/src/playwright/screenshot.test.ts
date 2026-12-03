/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Buffer } from 'node:buffer';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import type {
  BridgeEvent,
  BridgeEventListener,
  ChromeBridge,
} from '../bridge/index.js';
import { jpegDimensions } from './runtime-helpers.js';
import type { TabState } from './runtime-state.js';
import { captureTabScreenshot } from './screenshot.js';

// 【補足】このファイルの役割: screenshot.ts の captureTabScreenshot() の単体テスト。
// 本物の Chrome 拡張の代わりに偽ブリッジ ScreenshotBridge を使い、CDP（Chrome DevTools
// Protocol）コマンドへの応答とスクリーンキャストのフレームイベントを自在に発生させて、
// 次の点を検証する:
//   1. ページ内プローブ（requestAnimationFrame 2 回 or 250ms で devicePixelRatio を返す）の挙動
//   2. ビューポート撮影は Page.startScreencast の新しいフレームを使う高速経路を通ること
//   3. フレームが得られない/不正なときに Page.captureScreenshot へフォールバックすること
//   4. devicePixelRatio の偽装・異常値への耐性と Chrome 実ピクセルからの補正
//   5. clip / fullPage 時の座標（origin）計算、サイズ・バイト数の上限チェック
//   6. 同一タブへの撮影の直列化、イベントリスナーの解放
// 呼び出し元の本体は packages/browser-use/src/playwright/playwright-runtime.ts。

// 【補足】ChromeBridge を実装した偽ブリッジ。request() は vi.fn() で包まれ、呼ばれた CDP
// メソッドの順序を methods() で検査できる。onStart/onCapture/onStop フックを差し替えると、
// スクリーンキャスト開始時のフレーム送出や失敗をテストごとに再現できる。
// 既定では viewport 800x600・DPR 2 で、開始と同時に新しいフレームを 1 枚送る。
class ScreenshotBridge implements ChromeBridge {
  listeners = new Set<BridgeEventListener>();
  viewport = { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 };
  content = { x: 0, y: 0, width: 800, height: 1200 };
  pixelRatio = 2;
  probeError: Error | undefined;
  captureData = jpeg(800, 600).toString('base64');
  onStart: () => void | Promise<void> = () => this.frame();
  onCapture: () => void | Promise<void> = () => undefined;
  onStop: () => void | Promise<void> = () => undefined;
  async start() {}
  async stop() {}
  isConnected() {
    return true;
  }
  onConnectionChange() {
    return () => undefined;
  }
  onEvent(listener: BridgeEventListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  request = vi.fn(
    async (
      _method: string,
      args: Record<string, unknown> = {},
      _timeoutMs?: number,
    ): Promise<unknown> => {
      switch (args.method) {
        case 'Page.getLayoutMetrics':
          return {
            cssVisualViewport: this.viewport,
            cssContentSize: this.content,
          };
        case 'Runtime.evaluate':
          if (this.probeError !== undefined) throw this.probeError;
          return { result: { value: this.pixelRatio } };
        case 'Page.startScreencast':
          await this.onStart();
          return {};
        case 'Page.stopScreencast':
          await this.onStop();
          return {};
        case 'Page.captureScreenshot':
          await this.onCapture();
          return { data: this.captureData };
        default:
          return {};
      }
    },
  );
  // 【補足】登録済みリスナー全員にブリッジイベントを配る（拡張から CDP イベントが届いた状況の再現）。
  emit(event: BridgeEvent) {
    for (const listener of this.listeners) listener(event);
  }
  // 【補足】Page.screencastFrame イベントを 1 枚送る。既定はタブ 17・現在時刻のタイムスタンプ・
  // ビューポートと同サイズの JPEG。params / source で一部を上書きして不正フレームも作れる。
  frame(
    params: Record<string, unknown> = {},
    source: Partial<BridgeEvent> = {},
  ) {
    this.emit({
      type: 'event',
      tabId: 17,
      method: 'Page.screencastFrame',
      ...source,
      params: {
        sessionId: 1,
        metadata: { timestamp: Date.now() / 1000 },
        data: jpeg(
          this.viewport.clientWidth,
          this.viewport.clientHeight,
        ).toString('base64'),
        ...params,
      },
    });
  }
  methods() {
    return this.request.mock.calls.map(([, args]) => args?.method);
  }
}

function tab(): TabState {
  // Screenshot acquisition needs only the owned provider target, not a Page.
  // スクリーンショット取得に必要なのは所有しているプロバイダー側ターゲット（タブ ID）だけで、
  // Playwright の Page は不要。【補足】そのため最小限のオブジェクトを `as TabState` で型変換している。
  return { providerTabId: 17 } as TabState;
}

// 【補足】指定サイズの最小限の JPEG ヘッダー（SOI + SOF0 + EOI）を作る。画素データは無いが、
// jpegDimensions() が幅・高さを読めれば十分なので、サイズ検証用のダミー画像として使う。
// SOF0 セグメント内のオフセット 7 に高さ、9 に幅をビッグエンディアンで書き込む。
function jpeg(width: number, height: number): Buffer {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0, 0xff, 0xd9,
  ]);
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes;
}

describe('Chrome screenshot acquisition', () => {
  // 【補足】Runtime.evaluate に送られたプローブ式を node:vm の別コンテキストで実際に評価し、
  // (a) requestAnimationFrame が 2 回発火したとき（paint）、(b) 250ms のタイマーが先に切れた
  // とき（timeout）のどちらでも devicePixelRatio で解決し、残りの rAF/タイマーを確実に
  // 解除することを検証する。描画同期の待ちが無制限にならないことの確認。
  it.each(['paint', 'timeout'])(
    'bounds rendering synchronization via %s',
    async (completion) => {
      const bridge = new ScreenshotBridge();
      await captureTabScreenshot(tab(), {}, bridge);
      const args = bridge.request.mock.calls.find(
        ([, args]) => args?.method === 'Runtime.evaluate',
      )?.[1]?.params as { expression: string; awaitPromise: boolean };
      const frames = new Map<number, () => void>();
      let nextId = 0;
      let timeout: () => void = () => undefined;
      const clearTimer = vi.fn();
      const pending: Promise<number> = runInNewContext(args.expression, {
        window: { devicePixelRatio: 2 },
        requestAnimationFrame: (callback: () => void) => {
          frames.set(++nextId, callback);
          return nextId;
        },
        cancelAnimationFrame: (id: number) => frames.delete(id),
        setTimeout: (callback: () => void, ms: number) => {
          expect(ms).toBe(250);
          timeout = callback;
          return 7;
        },
        clearTimeout: clearTimer,
      });
      const resolved = vi.fn();
      void pending.then(resolved);
      if (completion === 'paint') {
        frames.get(1)?.();
        await Promise.resolve();
        expect(resolved).not.toHaveBeenCalled();
        frames.get(2)?.();
      } else timeout();
      await expect(pending).resolves.toBe(2);
      expect(args.awaitPromise).toBe(true);
      expect(frames.size).toBe(0);
      expect(clearTimer).toHaveBeenCalledWith(7);
    },
  );

  // 【補足】高速経路: スクリーンキャストの新しいフレームをそのまま返し、captureScreenshot を
  // 呼ばないこと、CDP 呼び出し順、startScreencast の引数、リスナー解放を検証する。
  it('returns a fresh screencast frame without a capture or Playwright font wait', async () => {
    const bridge = new ScreenshotBridge();
    const image = await captureTabScreenshot(tab(), {}, bridge);
    expect(image).toEqual({
      base64: jpeg(800, 600).toString('base64'),
      mimeType: 'image/jpeg',
      width: 800,
      height: 600,
      viewport: { width: 800, height: 600 },
      devicePixelRatio: 2,
      coordinateSpace: 'css-pixels',
      origin: { x: 0, y: 0 },
    });
    expect(bridge.methods()).toEqual([
      'Runtime.evaluate',
      'Page.getLayoutMetrics',
      'Page.startScreencast',
      'Page.stopScreencast',
      'Page.screencastFrameAck',
    ]);
    expect(bridge.request).toHaveBeenCalledWith(
      'cdp.send',
      {
        tabId: 17,
        method: 'Page.startScreencast',
        params: {
          format: 'jpeg',
          quality: 80,
          everyNthFrame: 1,
          maxWidth: 800,
          maxHeight: 600,
        },
      },
      2_000,
    );
    expect(bridge.listeners.size).toBe(0);
  });

  it('ignores other targets and acknowledges old frames before accepting a new frame', async () => {
    const bridge = new ScreenshotBridge();
    bridge.onStart = () => {
      bridge.frame({ data: 'wrong tab' }, { tabId: 18 });
      bridge.frame({ data: 'wrong session' }, { sessionId: 'child' });
      bridge.frame({
        sessionId: 2,
        metadata: { timestamp: Date.now() / 1000 - 10 },
        data: 'old',
      });
      bridge.frame({ sessionId: 3 });
    };
    const image = await captureTabScreenshot(tab(), {}, bridge);
    expect(image.base64).toBe(jpeg(800, 600).toString('base64'));
    // The fallback capture answers the same bytes, so only the absence of a
    // capture shows the fresh frame was accepted.
    // フォールバック撮影も同じバイト列を返すので、新しいフレームが採用されたことは
    // captureScreenshot が呼ばれていないことでしか確認できない。
    // 【補足】別タブ・子セッション（sessionId 付き）のイベントは無視され、古いフレーム（10 秒前）は
    // ACK だけ返して捨てられ、その後の新しいフレームが採用されることを検証している。
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
    expect(
      bridge.request.mock.calls
        .filter(([, args]) => args?.method === 'Page.screencastFrameAck')
        .map(([, args]) => args?.params),
    ).toEqual([{ sessionId: 2 }, { sessionId: 3 }]);
  });

  it('publishes the frame scroll origin when it disagrees with the measured origin', async () => {
    const bridge = new ScreenshotBridge();
    bridge.viewport.pageY = 700;
    bridge.onStart = () =>
      bridge.frame({
        metadata: { timestamp: Date.now() / 1000, scrollOffsetY: 200 },
      });
    const image = await captureTabScreenshot(tab(), {}, bridge);
    // The frame's pixels and its scroll offsets are a matched pair, so the
    // envelope describes the accepted frame; a fallback capture clipped to
    // the stale pre-scroll origin would certify pixels it does not contain.
    // フレームの画素とそのスクロールオフセットは対になっているため、結果のエンベロープは
    // 採用したフレームを記述する。スクロール前の古い origin で切り抜いたフォールバック撮影を
    // すると、実際には含まない画素をあたかも含むかのように保証してしまう。
    // 【補足】計測時の pageY=700 よりフレームの scrollOffsetY=200 を優先して origin に使うこと。
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
    expect(bridge.methods()).toContain('Page.screencastFrameAck');
    expect(image.origin).toEqual({ x: 0, y: 200 });
    expect(bridge.listeners.size).toBe(0);
  });

  // 【補足】フレームのスクロール位置が計測値と一致する通常ケースでも高速経路のままであること。
  it('keeps the fast path when the frame matches the measured origin', async () => {
    const bridge = new ScreenshotBridge();
    bridge.viewport.pageY = 700;
    bridge.onStart = () =>
      bridge.frame({
        metadata: { timestamp: Date.now() / 1000, scrollOffsetY: 700 },
      });
    const image = await captureTabScreenshot(tab(), {}, bridge);
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
    expect(image.origin).toEqual({ x: 0, y: 700 });
  });

  // 【補足】ページ内プローブ（Runtime.evaluate）が失敗しても撮影は続行し、DPR は既定値 1 として報告されること。
  it('captures without page script when the settle probe fails', async () => {
    const bridge = new ScreenshotBridge();
    bridge.probeError = new Error('Execution context was destroyed');
    const image = await captureTabScreenshot(tab(), {}, bridge);
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
    expect(image).toMatchObject({
      width: 800,
      height: 600,
      devicePixelRatio: 1,
    });
    expect(bridge.listeners.size).toBe(0);
  });

  it('measures the ratio from Chrome pixels when the probe fails on HiDPI', async () => {
    const bridge = new ScreenshotBridge();
    bridge.probeError = new Error('Execution context was destroyed');
    bridge.onStart = () => {
      throw new Error('Screencast unavailable');
    };
    bridge.captureData = jpeg(1600, 1200).toString('base64');
    let captures = 0;
    bridge.onCapture = () => {
      // The mock reads captureData after this hook, so flip it only for the
      // re-capture that follows the measurement.
      // モックはこのフックの後で captureData を読むので、計測後の再撮影（2 回目）のときだけ
      // 値を切り替える。【補足】1 回目は scale=1 で 1600x1200 が返り、実際の比率 2 を推定して
      // scale=0.5 で撮り直す流れを再現している。
      captures += 1;
      if (captures === 2)
        bridge.captureData = jpeg(800, 600).toString('base64');
    };
    const image = await captureTabScreenshot(tab(), {}, bridge);
    expect(image).toMatchObject({
      width: 800,
      height: 600,
      devicePixelRatio: 2,
    });
    const scales = bridge.request.mock.calls
      .filter(([, args]) => args?.method === 'Page.captureScreenshot')
      .map(
        ([, args]) => (args?.params as { clip: { scale: number } }).clip.scale,
      );
    expect(scales).toEqual([1, 0.5]);
    expect(bridge.listeners.size).toBe(0);
  });

  it('recovers the real ratio when the page-probed ratio disagrees with Chrome pixels', async () => {
    const bridge = new ScreenshotBridge();
    // A page (or a privacy extension) reports devicePixelRatio 3 on a real
    // DPR-2 host, so the first fallback capture lands at two-thirds size.
    // ページ（またはプライバシー保護拡張）が実際は DPR 2 のホストで devicePixelRatio 3 を
    // 報告するため、最初のフォールバック撮影は 2/3 のサイズになる。
    // 【補足】Chrome の実画素から本当の比率 2 を復元し、scale 0.5 で撮り直すことを検証する。
    bridge.pixelRatio = 3;
    bridge.onStart = () => {
      throw new Error('Screencast unavailable');
    };
    bridge.captureData = jpeg(533, 400).toString('base64');
    let captures = 0;
    bridge.onCapture = () => {
      captures += 1;
      if (captures === 2)
        bridge.captureData = jpeg(800, 600).toString('base64');
    };
    const image = await captureTabScreenshot(tab(), {}, bridge);
    expect(image).toMatchObject({ width: 800, height: 600 });
    expect(image.devicePixelRatio).toBeCloseTo(2, 2);
    const scales = captureScales(bridge);
    expect(scales).toHaveLength(2);
    expect(scales[0]).toBeCloseTo(1 / 3, 5);
    expect(scales[1]).toBeCloseTo(0.5, 2);
    expect(bridge.listeners.size).toBe(0);
  });

  it.each([0.01, 100, -2, 0])(
    'ignores a page-probed ratio of %s outside the device range',
    async (ratio) => {
      const bridge = new ScreenshotBridge();
      bridge.pixelRatio = ratio;
      bridge.onStart = () => {
        throw new Error('Screencast unavailable');
      };
      const image = await captureTabScreenshot(tab(), {}, bridge);
      expect(image).toMatchObject({
        width: 800,
        height: 600,
        devicePixelRatio: 1,
      });
      // The rejected value never reaches clip.scale.
      // 却下された値は clip.scale に決して使われない（範囲外の比率は無視され DPR=1 扱い）。
      expect(captureScales(bridge)).toEqual([1]);
    },
  );

  // 【補足】フレームが来ない場合、FRAME_TIMEOUT_MS（2 秒）で待ちを打ち切り、スクリーンキャストを
  // 止めてから viewport 範囲（captureBeyondViewport: false）の captureScreenshot に切り替えること。
  // 実時間で約 2 秒かかるテスト。
  it('stops an idle screencast after two seconds, then uses bounded capture', async () => {
    const bridge = new ScreenshotBridge();
    bridge.onStart = () => undefined;
    const startedAt = performance.now();
    const pending = captureTabScreenshot(tab(), {}, bridge);
    await vi.waitFor(() =>
      expect(bridge.methods()).toContain('Page.startScreencast'),
    );
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
    await expect(pending).resolves.toMatchObject({ mimeType: 'image/jpeg' });
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1_900);
    expect(bridge.methods().slice(-2)).toEqual([
      'Page.stopScreencast',
      'Page.captureScreenshot',
    ]);
    expect(bridge.request).toHaveBeenCalledWith(
      'cdp.send',
      {
        tabId: 17,
        method: 'Page.captureScreenshot',
        params: {
          format: 'jpeg',
          quality: 80,
          captureBeyondViewport: false,
          clip: { x: 0, y: 0, width: 800, height: 600, scale: 0.5 },
        },
      },
      5_000,
    );
    expect(bridge.listeners.size).toBe(0);
  });

  // 【補足】タブ非表示・開始エラー・サイズ不一致・不正画像のいずれでもフォールバック撮影に切り替わり、
  // スクリーンキャストを停止し、イベントリスナーを解放する（リークしない）こと。
  it.each(['hidden', 'start-error', 'wrong-size', 'invalid-image'])(
    'falls back after %s and releases its listeners',
    async (failure) => {
      const bridge = new ScreenshotBridge();
      bridge.onStart = () => {
        if (failure === 'hidden')
          bridge.emit({
            type: 'event',
            tabId: 17,
            method: 'Page.screencastVisibilityChanged',
            params: { visible: false },
          });
        else if (failure === 'start-error')
          throw new Error('Screencast unavailable');
        else
          bridge.frame({
            data:
              failure === 'wrong-size'
                ? jpeg(400, 300).toString('base64')
                : 'invalid',
          });
      };
      await expect(
        captureTabScreenshot(tab(), {}, bridge),
      ).resolves.toMatchObject({ width: 800, height: 600 });
      expect(bridge.methods()).toContain('Page.stopScreencast');
      expect(bridge.methods()).toContain('Page.captureScreenshot');
      expect(bridge.listeners.size).toBe(0);
    },
  );

  // 【補足】stopScreencast（後片付け）が失敗しても、既に受け取ったフレームを捨てずに返すこと。
  it('does not let cleanup failure lose a captured frame', async () => {
    const bridge = new ScreenshotBridge();
    bridge.onStop = () => {
      throw new Error('Cleanup failed');
    };
    await expect(
      captureTabScreenshot(tab(), {}, bridge),
    ).resolves.toMatchObject({ width: 800 });
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
    expect(bridge.methods().at(-1)).toBe('Page.screencastFrameAck');
  });

  // 【補足】同じタブへの 2 つの撮影要求が直列化されること（1 つ目の実行中は 2 つ目が
  // getLayoutMetrics すら呼ばない）、1 つ目が失敗しても 2 つ目は正常に完了することを検証する。
  // blocked Promise を手動で resolve して 1 つ目の進行を制御している。
  it('serializes captures on the same tab, including recovery after failure', async () => {
    const bridge = new ScreenshotBridge();
    const target = tab();
    let complete: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      complete = resolve;
    });
    bridge.onStart = async () => {
      await blocked;
      throw new Error('No screencast');
    };
    bridge.onCapture = () => {
      throw new Error('Capture timed out');
    };
    const first = captureTabScreenshot(target, {}, bridge);
    const rejected = first.catch((error: unknown) => error);
    const second = captureTabScreenshot(target, {}, bridge);
    await vi.waitFor(() =>
      expect(bridge.methods()).toContain('Page.startScreencast'),
    );
    expect(
      bridge.methods().filter((x) => x === 'Page.getLayoutMetrics'),
    ).toHaveLength(1);
    bridge.onStart = () => bridge.frame();
    complete();
    expect(await rejected).toMatchObject({ message: 'Capture timed out' });
    await expect(second).resolves.toMatchObject({ width: 800 });
    expect(bridge.listeners.size).toBe(0);
  });

  // 【補足】clip 指定時はスクリーンキャストを使わず、ビューポート相対の clip 座標にスクロール量
  // （pageX/pageY）を加えたドキュメント座標で captureScreenshot すること。
  it('preserves viewport-relative crop coordinates after scrolling', async () => {
    const bridge = new ScreenshotBridge();
    bridge.viewport.pageX = 120;
    bridge.viewport.pageY = 700;
    bridge.captureData = jpeg(200, 100).toString('base64');
    await captureTabScreenshot(
      tab(),
      { clip: { x: 10, y: 20, width: 200, height: 100 } },
      bridge,
    );
    expect(bridge.methods()).not.toContain('Page.startScreencast');
    expect(bridge.request).toHaveBeenCalledWith(
      'cdp.send',
      {
        tabId: 17,
        method: 'Page.captureScreenshot',
        params: {
          format: 'jpeg',
          quality: 80,
          captureBeyondViewport: true,
          clip: { x: 130, y: 720, width: 200, height: 100, scale: 0.5 },
        },
      },
      5_000,
    );
  });

  // 【補足】fullPage 指定時はスクロール位置に関係なく、コンテンツ全体のサイズ（cssContentSize）で撮ること。
  it('uses content dimensions for full-page capture', async () => {
    const bridge = new ScreenshotBridge();
    bridge.viewport.pageY = 300;
    bridge.captureData = jpeg(800, 1200).toString('base64');
    await expect(
      captureTabScreenshot(tab(), { fullPage: true }, bridge),
    ).resolves.toMatchObject({ width: 800, height: 1200 });
    expect(bridge.methods()).not.toContain('Page.startScreencast');
    expect(bridge.request.mock.calls.at(-1)?.[1]?.params).toMatchObject({
      clip: { x: 0, y: 0, width: 800, height: 1200, scale: 0.5 },
    });
  });

  // 【補足】結果の origin（画像左上のドキュメント座標）が、fullPage では (0,0)、clip ではスクロール量＋
  // clip 座標、通常のビューポート撮影ではスクロール量になること。CUA がクリック座標を変換する際に使う値。
  it('publishes the document origin of full-page and clipped captures', async () => {
    const full = new ScreenshotBridge();
    full.viewport.pageX = 120;
    full.viewport.pageY = 800;
    full.content = { x: 0, y: 0, width: 800, height: 2000 };
    full.captureData = jpeg(800, 2000).toString('base64');
    await expect(
      captureTabScreenshot(tab(), { fullPage: true }, full),
    ).resolves.toMatchObject({ origin: { x: 0, y: 0 } });

    const clipped = new ScreenshotBridge();
    clipped.viewport.pageX = 120;
    clipped.viewport.pageY = 800;
    clipped.captureData = jpeg(200, 100).toString('base64');
    await expect(
      captureTabScreenshot(
        tab(),
        { clip: { x: 10, y: 20, width: 200, height: 100 } },
        clipped,
      ),
    ).resolves.toMatchObject({ origin: { x: 130, y: 820 } });

    const scrolled = new ScreenshotBridge();
    scrolled.viewport.pageX = 120;
    scrolled.viewport.pageY = 800;
    await expect(
      captureTabScreenshot(tab(), {}, scrolled),
    ).resolves.toMatchObject({ origin: { x: 120, y: 800 } });
  });

  // 【補足】ビューポート撮影には clip 用の画素数上限（MAX_SCREENSHOT_PIXELS）を適用せず、2560x1440 でもそのまま返すこと。
  it('does not shrink a large viewport to the explicit-crop pixel budget', async () => {
    const bridge = new ScreenshotBridge();
    bridge.viewport.clientWidth = 2560;
    bridge.viewport.clientHeight = 1440;
    await expect(
      captureTabScreenshot(tab(), {}, bridge),
    ).resolves.toMatchObject({ width: 2560, height: 1440 });
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
  });

  // 【補足】DPR < 1（ズームアウト等）では、スクリーンキャストだと拡大（upscale）が必要になるため使わず、
  // scale = 1/DPR で captureScreenshot すること。
  it('bypasses screencast if it would have to upscale pixels', async () => {
    const bridge = new ScreenshotBridge();
    bridge.pixelRatio = 0.8;
    await captureTabScreenshot(tab(), {}, bridge);
    expect(bridge.methods()).not.toContain('Page.startScreencast');
    expect(bridge.request.mock.calls.at(-1)?.[1]?.params).toMatchObject({
      clip: { scale: 1.25 },
    });
  });

  // 【補足】スクリーンキャストを経由しないビューポート撮影でも、エンコード後のバイト数上限
  // （MAX_SCREENSHOT_BYTES）を超えたら OPERATION_FAILED で拒否すること。
  it('bounds a viewport capture that bypasses the screencast', async () => {
    const bridge = new ScreenshotBridge();
    bridge.pixelRatio = 0.5;
    bridge.viewport = {
      clientWidth: 3000,
      clientHeight: 1914,
      pageX: 0,
      pageY: 0,
    };
    bridge.captureData = Buffer.concat([
      jpeg(3000, 1914),
      Buffer.alloc(4 * 1024 * 1024),
    ]).toString('base64');
    await expect(captureTabScreenshot(tab(), {}, bridge)).rejects.toMatchObject(
      {
        code: 'OPERATION_FAILED',
        message: expect.stringContaining('byte budget'),
      },
    );
    expect(bridge.methods()).not.toContain('Page.startScreencast');
  });

  // 【補足】以下 3 件はサイズ検証: CSS 1:1 にならないフォールバック撮影・clip 撮影は拒否し、
  // fullPage はビューポートより縦長でも許可すること。
  it('rejects a fallback capture that does not match the CSS viewport', async () => {
    const bridge = new ScreenshotBridge();
    bridge.onStart = () => {
      throw new Error('Screencast unavailable');
    };
    bridge.captureData = jpeg(1600, 1200).toString('base64');
    await expect(captureTabScreenshot(tab(), {}, bridge)).rejects.toMatchObject(
      {
        code: 'OPERATION_FAILED',
        message: expect.stringContaining('does not match the viewport'),
      },
    );
  });

  it('rejects a clipped capture that does not match the requested region', async () => {
    const bridge = new ScreenshotBridge();
    bridge.captureData = jpeg(400, 200).toString('base64');
    await expect(
      captureTabScreenshot(
        tab(),
        { clip: { x: 0, y: 0, width: 200, height: 100 } },
        bridge,
      ),
    ).rejects.toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringContaining('does not match the viewport'),
    });
  });

  it('allows a full-page capture taller than one viewport', async () => {
    const bridge = new ScreenshotBridge();
    bridge.content = { x: 0, y: 0, width: 1920, height: 3000 };
    bridge.captureData = jpeg(1920, 3000).toString('base64');
    await expect(
      captureTabScreenshot(tab(), { fullPage: true }, bridge),
    ).resolves.toMatchObject({ width: 1920, height: 3000 });
  });

  // 【補足】以下はモデルへ送れる画像サイズの上限チェック: デコード後のバイト数超過、撮影前の
  // 画素数超過（INVALID_ARGUMENT で captureScreenshot 自体を呼ばない）、空・非画像データの拒否。
  it('rejects a capture whose decoded bytes exceed the model image ceiling', async () => {
    const bridge = new ScreenshotBridge();
    bridge.captureData = Buffer.concat([
      jpeg(800, 1200),
      Buffer.alloc(4 * 1024 * 1024),
    ]).toString('base64');
    await expect(
      captureTabScreenshot(tab(), { fullPage: true }, bridge),
    ).rejects.toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringContaining('byte budget'),
    });
  });

  it('rejects oversized full-page requests before capture', async () => {
    const bridge = new ScreenshotBridge();
    bridge.content.height = 10_000;
    await expect(
      captureTabScreenshot(tab(), { fullPage: true }, bridge),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(bridge.methods()).not.toContain('Page.captureScreenshot');
  });

  it.each(['', 'not an image'])(
    'rejects unusable capture results: %j',
    async (data) => {
      const bridge = new ScreenshotBridge();
      bridge.captureData = data;
      await expect(
        captureTabScreenshot(tab(), { fullPage: true }, bridge),
      ).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
    },
  );

  // 【補足】runtime-helpers.ts の jpegDimensions(): APP0 などのメタデータセグメントを読み飛ばし、
  // ベースライン（SOF0=0xC0）とプログレッシブ（SOF2=0xC2）の両方からサイズを取り出し、
  // 途中で切れたデータは 'invalid JPEG' で例外にすること。
  it('parses baseline and progressive JPEG dimensions past metadata segments', () => {
    const image = jpeg(1280, 720);
    const withMetadata = Buffer.concat([
      image.subarray(0, 2),
      Buffer.from([0xff, 0xe0, 0, 4, 0, 0]),
      image.subarray(2),
    ]);
    expect(jpegDimensions(withMetadata)).toEqual({ width: 1280, height: 720 });
    image[3] = 0xc2;
    expect(jpegDimensions(image)).toEqual({ width: 1280, height: 720 });
    expect(() => jpegDimensions(image.subarray(0, 12))).toThrow('invalid JPEG');
  });
});

// 【補足】これまでに送られた Page.captureScreenshot の clip.scale を呼び出し順に取り出す。
function captureScales(bridge: ScreenshotBridge): number[] {
  return bridge.request.mock.calls
    .filter(([, args]) => args?.method === 'Page.captureScreenshot')
    .map(
      ([, args]) => (args?.params as { clip: { scale: number } }).clip.scale,
    );
}
