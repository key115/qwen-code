/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use のスクリーンショット取得処理。
// Chrome 拡張ブリッジ（ChromeBridge）経由で CDP（Chrome DevTools Protocol）コマンドを送り、
// JPEG 画像を base64 で取得して ScreenshotEnvelope（画像＋座標メタデータ）にまとめて返す。
// 呼び出し元: packages/browser-use/src/playwright/playwright-runtime.ts の screenshot 系コマンド処理
// （captureTabScreenshot()）。結果は src/sdk/context.ts の screenshotCall() で SDK 向け形式に変換される。
// 取得方式は 2 通り:
//   1. ビューポート全体: Page.startScreencast で「最新フレーム」を 1 枚受け取る（高速・スクロール位置付き）
//   2. フルページ / clip 指定 / フレーム取得失敗時: Page.captureScreenshot で領域を撮影
// 画像は常に「CSS ピクセル 1:1」（coordinateSpace: 'css-pixels'）で返す契約になっており、
// CUA（Computer Use Agent: 画像上の座標でクリック等を行う操作）がそのまま座標として使えるようにしている。
import { Buffer } from 'node:buffer';
import { clearTimeout, setTimeout } from 'node:timers';

import type { ChromeBridge } from '../bridge/index.js';
import { BrowserRuntimeError } from '../core/errors.js';
import type { ScreenshotEnvelope } from '../core/primitives.js';
import {
  MAX_FULLPAGE_SCREENSHOT_PIXELS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_PIXELS,
  assertScreenshotBudget,
  assertScreenshotDimensions,
} from '../core/screenshot-budget.js';
import {
  isClip,
  jpegDimensions,
  numberArg,
  record,
} from './runtime-helpers.js';
import type { Args, TabState } from './runtime-state.js';

const FRAME_TIMEOUT_MS = 2_000;
const CAPTURE_TIMEOUT_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 1_000;
// window.devicePixelRatio is page script: a spoofed or stale value would
// become an unbounded clip.scale, so only ratios a real Chrome window can
// report (25%–500% zoom on displays of a few device pixels per CSS pixel)
// are trusted, and Chrome's own pixels correct whatever the page reported.
//
// 日本語
// window.devicePixelRatio はページ側スクリプトの値である。偽装された値や古い値が
// そのまま使われると clip.scale が際限なく大きくなり得るため、実際の Chrome ウィンドウが
// 報告し得る比率（ズーム 25%〜500%、CSS ピクセルあたり数デバイスピクセルのディスプレイ）だけを
// 信頼する。ページの報告値が何であれ、最終的には Chrome 自身が出力したピクセルで補正する。
// 【補足】FRAME_TIMEOUT_MS: スクリーンキャストのフレーム待ち・ページ内プローブの上限、
// CAPTURE_TIMEOUT_MS: 通常の CDP 呼び出しの上限、CLEANUP_TIMEOUT_MS: 停止・ACK など後片付けの上限。
const MIN_DEVICE_PIXEL_RATIO = 0.25;
const MAX_DEVICE_PIXEL_RATIO = 8;
// 【補足】タブごとの撮影待ち行列。WeakMap（キーがガベージコレクションされると自動で消える Map）
// を使い、閉じられたタブの TabState がリークしないようにしている。
const screenshotQueues = new WeakMap<TabState, Promise<unknown>>();

// 【補足】CDP コマンド送信関数の型。Java の関数型インターフェースに相当する「関数型エイリアス」。
type SendCdp = (
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<Record<string, unknown>>;

export async function captureTabScreenshot(
  tab: TabState,
  args: Args,
  bridge: ChromeBridge,
): Promise<ScreenshotEnvelope> {
  // Chrome has one screencast per target, not one per CDP caller.
  // Chrome のスクリーンキャストは CDP の呼び出し元ごとではなく、ターゲット（タブ）ごとに 1 つしかない。
  // 【補足】そのため同じタブへの撮影要求を Promise チェーンで直列化する。前の撮影が失敗しても
  // .catch() で握りつぶして次を実行し、最後の要求が完了したらキューから取り除く。
  const pending = (screenshotQueues.get(tab) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => capture(tab, args, bridge));
  screenshotQueues.set(tab, pending);
  try {
    return await pending;
  } finally {
    if (screenshotQueues.get(tab) === pending) screenshotQueues.delete(tab);
  }
}

async function capture(
  tab: TabState,
  args: Args,
  bridge: ChromeBridge,
): Promise<ScreenshotEnvelope> {
  const send: SendCdp = async (
    method,
    params = {},
    timeoutMs = CAPTURE_TIMEOUT_MS,
  ) =>
    record(
      await bridge.request(
        'cdp.send',
        { tabId: tab.providerTabId, method, params },
        timeoutMs,
      ),
    );
  // A fresh screencast timestamp can still carry pre-scroll compositor
  // pixels. Let painting catch up before measuring the page, but do not wait
  // indefinitely in background tabs, and never let a broken page world take
  // the capture down with it: the ratio is then measured from the captured
  // pixels instead.
  //
  // 日本語
  // 新しいスクリーンキャストのタイムスタンプであっても、スクロール前のコンポジタ（compositor）の
  // ピクセルを含んでいる場合がある。ページを計測する前に描画を追いつかせるが、バックグラウンドタブで
  // 無期限に待つことはしない。また、壊れたページ環境（page world）が撮影全体を道連れにすることも
  // 許さない。その場合の比率は、撮影したピクセルから計測し直す。
  // 【補足】ページ内で requestAnimationFrame を 2 回待ち（＝描画 2 フレーム分）、最大 250ms で
  // window.devicePixelRatio を返す式を Runtime.evaluate で実行している。
  let probedRatio: number | undefined;
  try {
    const pixelRatio = record(
      (
        await send(
          'Runtime.evaluate',
          {
            expression: `new Promise(resolve => {
              let first = 0, second = 0;
              const timer = setTimeout(finish, 250);
              function finish() {
                clearTimeout(timer);
                cancelAnimationFrame(first);
                cancelAnimationFrame(second);
                resolve(window.devicePixelRatio);
              }
              first = requestAnimationFrame(() => {
                second = requestAnimationFrame(finish);
              });
            })`,
            awaitPromise: true,
            returnByValue: true,
          },
          FRAME_TIMEOUT_MS,
        )
      ).result,
    ).value;
    if (isPlausibleRatio(pixelRatio)) probedRatio = pixelRatio;
  } catch {
    probedRatio = undefined;
  }
  let devicePixelRatio = probedRatio ?? 1;
  const layout = await send('Page.getLayoutMetrics');
  const viewport = record(layout.cssVisualViewport);
  const content = record(layout.cssContentSize);
  const viewportWidth = numberArg(viewport, 'clientWidth');
  const viewportHeight = numberArg(viewport, 'clientHeight');
  assertScreenshotDimensions(viewportWidth, viewportHeight, 'Viewport');
  const clip = isClip(args.clip) ? args.clip : undefined;
  const fullPage = args.fullPage === true;
  const constrained = fullPage || clip !== undefined;
  const width =
    clip?.width ?? (fullPage ? numberArg(content, 'width') : viewportWidth);
  const height =
    clip?.height ?? (fullPage ? numberArg(content, 'height') : viewportHeight);
  // The image's top-left pixel as a document point; only a viewport capture
  // is directly aligned with the viewport coordinate space cua consumes.
  // 画像の左上ピクセルを文書（document）座標で表したもの。CUA が使うビューポート座標系と
  // 直接一致するのはビューポート撮影の場合だけである。
  // 【補足】fullPage ならコンテンツ全体の原点、それ以外は現在のスクロール位置（pageX/pageY）に
  // clip のオフセットを足した位置になる。
  const origin = {
    x: fullPage
      ? numberArg(content, 'x')
      : numberArg(viewport, 'pageX') + (clip?.x ?? 0),
    y: fullPage
      ? numberArg(content, 'y')
      : numberArg(viewport, 'pageY') + (clip?.y ?? 0),
  };
  if (constrained)
    assertScreenshotBudget(
      width,
      height,
      fullPage ? 'Full-page' : 'Clip',
      fullPage ? MAX_FULLPAGE_SCREENSHOT_PIXELS : MAX_SCREENSHOT_PIXELS,
    );

  let data: string | undefined;
  let frameOrigin: { x: number; y: number } | undefined;
  // 【補足】ビューポート全体の撮影かつ比率 1 以上なら、まずスクリーンキャストのフレームを試す。
  // 取れなければ（undefined）下の captureRegion() にフォールバックする。
  if (!constrained && devicePixelRatio >= 1) {
    const frame = await viewportFrame(
      tab.providerTabId,
      bridge,
      send,
      width,
      height,
      origin,
    );
    if (frame !== undefined) {
      data = frame.data;
      frameOrigin = frame.origin;
    }
  }
  if (data === undefined) {
    const scale = 1 / devicePixelRatio;
    data = await captureRegion(send, constrained, origin, width, height, scale);
    // The ratio behind clip.scale came from page script (or defaulted to 1
    // when the probe failed), so Chrome's own output is the authority: when
    // the pixels disagree with the requested CSS region, derive the real
    // ratio from what Chrome produced and re-capture once instead of
    // failing the capture or shipping rescaled pixels.
    //
    // 日本語
    // clip.scale の元になった比率はページ側スクリプト由来（プローブ失敗時は既定値 1）なので、
    // Chrome 自身の出力を正とする。ピクセル寸法が要求した CSS 領域と食い違う場合は、Chrome が
    // 生成した画像から実際の比率を逆算し、撮影を失敗させたり拡大縮小済みのピクセルを返したり
    // せずに、1 回だけ撮り直す。
    // 【補足】例: 幅 800 CSS px を scale=1 で撮って 1600px の画像が返れば、実比率は 2 と判断し
    // scale=0.5 で再撮影する。
    const measured = jpegDimensions(Buffer.from(data, 'base64'));
    const implied = measured.width / (width * scale);
    if (
      regionMismatch(measured, width, height) &&
      isPlausibleRatio(implied) &&
      Math.abs(implied - devicePixelRatio) > 0.01
    ) {
      devicePixelRatio = implied;
      data = await captureRegion(
        send,
        constrained,
        origin,
        width,
        height,
        1 / implied,
      );
    }
  }

  const buffer = Buffer.from(data, 'base64');
  const dimensions = jpegDimensions(buffer);
  // The css-pixels contract requires the capture to come back 1:1 with the
  // requested CSS region; a ratio Chrome's pixels did not confirm must not
  // silently ship a rescaled image.
  // css-pixels 契約では、撮影結果が要求した CSS 領域と 1:1 で返ってくる必要がある。
  // Chrome のピクセルで裏付けられなかった比率のまま、拡大縮小された画像を黙って返してはならない。
  // 【補足】以降は最終検証: 寸法の一致、ピクセル数の予算（budget）、エンコード後のバイト数上限。
  // いずれかに違反すれば BrowserRuntimeError を投げ、モデル側にリトライや clip 縮小を促す。
  if (regionMismatch(dimensions, width, height))
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      'Chrome returned a screenshot that does not match the viewport; retry',
    );
  if (constrained)
    assertScreenshotBudget(
      dimensions.width,
      dimensions.height,
      'Captured',
      fullPage ? MAX_FULLPAGE_SCREENSHOT_PIXELS : MAX_SCREENSHOT_PIXELS,
    );
  else
    assertScreenshotDimensions(dimensions.width, dimensions.height, 'Captured');
  if (buffer.length > MAX_SCREENSHOT_BYTES)
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      'Chrome screenshot exceeded the encoded byte budget; use a smaller clip',
    );
  return {
    base64: data,
    mimeType: 'image/jpeg',
    ...dimensions,
    viewport: { width: viewportWidth, height: viewportHeight },
    devicePixelRatio,
    coordinateSpace: 'css-pixels',
    origin: frameOrigin ?? origin,
  };
}

// 【補足】Page.captureScreenshot で指定領域を JPEG（品質 80）撮影し、base64 文字列を返す。
// constrained（フルページまたは clip 指定）のときは captureBeyondViewport でビューポート外も撮る。
async function captureRegion(
  send: SendCdp,
  constrained: boolean,
  origin: { x: number; y: number },
  width: number,
  height: number,
  scale: number,
): Promise<string> {
  const result = await send('Page.captureScreenshot', {
    format: 'jpeg',
    quality: 80,
    captureBeyondViewport: constrained,
    clip: { x: origin.x, y: origin.y, width, height, scale },
  });
  if (typeof result.data !== 'string' || result.data.length === 0)
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      'Chrome returned no screenshot data',
    );
  return result.data;
}

interface ViewportFrame {
  data: string;
  sessionId: number;
  origin: { x: number; y: number };
}

// 【補足】スクリーンキャスト（Page.startScreencast）で「撮影開始以降の新しいフレーム」を 1 枚待つ。
// 手順:
//   1. settle（Promise の resolve）を外に取り出し、タイムアウト・イベント・finally のどこからでも
//      一度だけ確定できるようにする（2 回目以降の resolve 呼び出しは無視される）。
//   2. bridge.onEvent でこのタブの CDP イベントを購読し、新鮮なフレームが来たら確定する。
//      タブが非表示になった（screencastVisibilityChanged: visible=false）ら undefined で確定。
//      古いフレームは ACK だけ返して次のフレームを要求する。
//   3. 寸法がビューポートと一致しなければ（リサイズ中やズーム）使わず undefined を返す。
//   4. finally でタイマー解除・購読解除・スクリーンキャスト停止・最終フレームの ACK を必ず行う。
// undefined を返した場合、呼び出し元は captureRegion() にフォールバックする。
async function viewportFrame(
  tabId: number,
  bridge: ChromeBridge,
  send: SendCdp,
  width: number,
  height: number,
  origin: { x: number; y: number },
): Promise<ViewportFrame | undefined> {
  let settle: (frame: ViewportFrame | undefined) => void = () => undefined;
  const nextFrame = new Promise<ViewportFrame | undefined>((resolve) => {
    settle = resolve;
  });
  const timer = setTimeout(() => settle(undefined), FRAME_TIMEOUT_MS);
  const startedAt = Date.now() / 1_000;
  const removeListener = bridge.onEvent((event) => {
    if (event.tabId !== tabId || event.sessionId !== undefined) return;
    const params = record(event.params);
    if (
      event.method === 'Page.screencastVisibilityChanged' &&
      params.visible === false
    ) {
      settle(undefined);
      return;
    }
    if (event.method !== 'Page.screencastFrame') return;
    const sessionId = params.sessionId;
    if (typeof sessionId !== 'number') return;
    const metadata = record(params.metadata);
    const timestamp = metadata.timestamp;
    const fresh =
      typeof timestamp === 'number' &&
      Number.isFinite(timestamp) &&
      timestamp >= startedAt;
    if (fresh && typeof params.data === 'string' && params.data.length > 0) {
      // The frame's scroll offsets describe the frame's own pixels, so they
      // — not the origin measured before the capture — are what the envelope
      // may publish for it; a frame without offsets keeps the measured one.
      // フレームのスクロールオフセットはそのフレーム自身のピクセルを表すので、撮影前に計測した
      // 原点ではなくこちらを結果として公開すべきである。オフセットを持たないフレームでは
      // 計測済みの原点をそのまま使う。
      settle({
        data: params.data,
        sessionId,
        origin: {
          x: scrollOffset(metadata.scrollOffsetX, origin.x),
          y: scrollOffset(metadata.scrollOffsetY, origin.y),
        },
      });
      return;
    }
    void send(
      'Page.screencastFrameAck',
      { sessionId },
      CLEANUP_TIMEOUT_MS,
    ).catch(() => undefined);
  });
  let frame: ViewportFrame | undefined;
  try {
    await send(
      'Page.startScreencast',
      {
        format: 'jpeg',
        quality: 80,
        everyNthFrame: 1,
        maxWidth: Math.round(width),
        maxHeight: Math.round(height),
      },
      FRAME_TIMEOUT_MS,
    );
    frame = await nextFrame;
    if (frame === undefined) return undefined;
    const dimensions = jpegDimensions(Buffer.from(frame.data, 'base64'));
    // A resized viewport or a non-default zoom must not change CUA coordinates.
    // ビューポートのリサイズや既定以外のズームによって CUA の座標が変わってはならない。
    return dimensions.width === Math.round(width) &&
      dimensions.height === Math.round(height)
      ? frame
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    removeListener();
    settle(undefined);
    await send('Page.stopScreencast', {}, CLEANUP_TIMEOUT_MS).catch(
      () => undefined,
    );
    if (frame !== undefined)
      await send(
        'Page.screencastFrameAck',
        { sessionId: frame.sessionId },
        CLEANUP_TIMEOUT_MS,
      ).catch(() => undefined);
  }
}

function scrollOffset(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

// 【補足】戻り値型 `value is number` は TypeScript の型ガード（type guard）。true を返した後の
// 呼び出し側では value が number 型として扱われる（Java の instanceof 後のキャストを自動で行うイメージ）。
function isPlausibleRatio(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_DEVICE_PIXEL_RATIO &&
    value <= MAX_DEVICE_PIXEL_RATIO
  );
}

// ±1 covers Chrome's rounding of fractional CSS sizes.
// ±1 の許容は、Chrome が小数の CSS サイズを丸める誤差を吸収するため。
function regionMismatch(
  actual: { width: number; height: number },
  width: number,
  height: number,
): boolean {
  return (
    Math.abs(actual.width - Math.round(width)) > 1 ||
    Math.abs(actual.height - Math.round(height)) > 1
  );
}
