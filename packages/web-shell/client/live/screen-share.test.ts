/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

// 【補足】このファイルの役割: Live Voice 通話中に画面を共有する live/screen-share.ts のテスト。
// - canShareScreen(): 画面共有 API（navigator.mediaDevices.getDisplayMedia）が使えるか判定する。
// - startScreenShare(onEnded): ブラウザの画面選択ダイアログを出して共有を開始し、
//   grab()（現在の画面を JPEG の base64 で 1 枚取得）/ stop() / label を持つオブジェクトを返す。
// grab() は画像を 190KB（MAX_IMAGE_BYTES）以下に収めるため、JPEG の品質（quality）と解像度を
// 段階的に下げて再エンコードする（エンコード回数には上限がある）。取得した画像は
// live/screen-feed-sampler.ts が定期的にリアルタイムモデルへ送る。
// jsdom には動画・Canvas の実装が無いので、<video> と <canvas> を偽物に差し替え、
// 偽の toBlob() が「幅×高さ×品質」に比例したサイズの JPEG を返したことにして検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canShareScreen, startScreenShare } from './screen-share';

// 【補足】screen-share.ts 側の上限と同じ値（1 枚あたり 190KB）。
const MAX_IMAGE_BYTES = 190 * 1024;

/** Captured before any spy replaces it. （スパイで差し替えられる前の本物の createElement を保存しておく） */
const createElement = document.createElement;

interface FakeCanvas {
  width: number;
  height: number;
  getContext: ReturnType<typeof vi.fn>;
  toBlob: (
    callback: (blob: Blob | null) => void,
    type: string,
    quality: number,
  ) => void;
}

/** Every encode attempt: what was drawn, and at what quality. （エンコードを試みるたびに、描画したサイズと品質、結果のバイト数を記録する） */
const attempts: Array<{
  width: number;
  height: number;
  quality: number;
  bytes: number;
}> = [];

/**
 * Stands in for JPEG: a size that falls with both quality and pixel count, so
 * the ladder has something realistic to converge against.
 *
 * 日本語
 * JPEG の代わり。品質と画素数の両方に比例してサイズが下がるようにしておき、
 * 品質・解像度を段階的に下げる処理（ladder）が現実的な値に収束できるようにする。
 * 【補足】テストごとに係数を変えて「情報量の多い画面」などを表現する（beforeEach で既定値に戻す）。
 */
let bytesFor = (width: number, height: number, quality: number): number =>
  Math.round(width * height * quality * 0.02);

// 【補足】getDisplayMedia が返す映像トラックとストリームの偽物。onended はユーザーがブラウザの
// 「共有を停止」ボタンを押したときに呼ばれるコールバックを模す。
const track = {
  label: 'Terminal — build.log',
  stop: vi.fn(),
  onended: null as null | (() => void),
};
const stream = {
  getVideoTracks: () => [track],
  getTracks: () => [track],
};
const getDisplayMedia = vi.fn();
let video: HTMLVideoElement;

/**
 * A real element, so appending and removing it exercise the same DOM the
 * browser would; only the parts jsdom has no media stack for are stubbed.
 *
 * 日本語
 * 本物の要素を使うので、追加・削除はブラウザと同じ DOM 上で行われる。jsdom にメディア機能が
 * 無い部分（動画のサイズ、play()）だけをスタブにしている。
 */
function fakeVideo(width = 1920, height = 1080): HTMLVideoElement {
  const element = createElement.call(document, 'video') as HTMLVideoElement;
  Object.defineProperty(element, 'videoWidth', { value: width });
  Object.defineProperty(element, 'videoHeight', { value: height });
  element.play = vi.fn(async () => {});
  return element;
}

function fakeCanvas(): FakeCanvas {
  const canvas: FakeCanvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({
      imageSmoothingQuality: '',
      drawImage: vi.fn(),
    })),
    toBlob: (callback, _type, quality) => {
      const bytes = bytesFor(canvas.width, canvas.height, quality);
      attempts.push({
        width: canvas.width,
        height: canvas.height,
        quality,
        bytes,
      });
      callback({
        arrayBuffer: () => Promise.resolve(new Uint8Array(bytes).buffer),
      } as unknown as Blob);
    },
  };
  return canvas;
}

// 【補足】毎テストの前に、記録・偽物を初期化し、安全なコンテキスト（HTTPS 等）で
// getDisplayMedia が使える状態にする。document.createElement は video/canvas のときだけ偽物を返す。
beforeEach(() => {
  attempts.length = 0;
  bytesFor = (width, height, quality) =>
    Math.round(width * height * quality * 0.02);
  track.stop.mockReset();
  track.onended = null;
  getDisplayMedia.mockReset();
  getDisplayMedia.mockResolvedValue(stream);
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getDisplayMedia },
    configurable: true,
  });
  Object.defineProperty(window, 'isSecureContext', {
    value: true,
    configurable: true,
  });
  video = fakeVideo();
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag === 'video') return video;
    if (tag === 'canvas') return fakeCanvas() as unknown as HTMLElement;
    return createElement.call(document, tag);
  }) as typeof document.createElement);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】画面共有ボタンを出してよいかの判定。API が無い、または非セキュアコンテキスト
// （getDisplayMedia が必ず拒否される）なら false。
describe('canShareScreen', () => {
  it('is false without getDisplayMedia', () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {},
      configurable: true,
    });
    expect(canShareScreen()).toBe(false);
  });

  it('is false outside a secure context, where the call would reject', () => {
    Object.defineProperty(window, 'isSecureContext', {
      value: false,
      configurable: true,
    });
    expect(canShareScreen()).toBe(false);
  });

  it('is true where a screen can be asked for', () => {
    expect(canShareScreen()).toBe(true);
  });
});

describe('startScreenShare', () => {
  // 【補足】画面共有では音声を要求しない。Live 通話はすでにマイクを使っているため。
  it('asks for video only: a Live call already owns the microphone', async () => {
    await startScreenShare(() => {});
    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: true,
      audio: false,
    });
  });

  // 【補足】最初の品質 0.9・元の解像度で上限に収まれば、1 回のエンコードでそのまま返す。
  it('keeps native resolution when it already fits', async () => {
    const share = await startScreenShare(() => {});

    const frame = await share.grab();

    expect(frame).toMatchObject({ width: 1920, height: 1080 });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ width: 1920, quality: 0.9 });
  });

  // 【補足】5K のような巨大な画面は、最初のエンコード前に長辺 2560px 以下へ縮小する。
  it('caps a very large display before the first encode', async () => {
    video = fakeVideo(5120, 2880);
    const share = await startScreenShare(() => {});

    const frame = await share.grab();

    expect(Math.max(frame.width, frame.height)).toBeLessThanOrEqual(2560);
  });

  // 【補足】上限に収まらないときは、まず品質を下げ（解像度は保つ）、それでも駄目なら超過率から
  // 必要な縮小率を計算して（比例的な狙い = proportional aim）一気に縮める。文字の読みやすさには
  // 画素数のほうが効くので、画素より品質を先に犠牲にする方針を検証している。
  it('spends quality, not pixels, when the screen does not fit', async () => {
    // Dense enough that native resolution overshoots at the top quality.
    // （訳）最高品質・元の解像度では上限を超える程度に情報量の多い画面にする。
    bytesFor = (width, height, quality) =>
      Math.round(width * height * quality * 0.25);
    const share = await startScreenShare(() => {});

    const frame = await share.grab();

    const last = attempts.at(-1)!;
    expect(last.bytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(frame.width).toBe(last.width);
    // The payload itself, not just the encode log: without this, delivering
    // the wrong attempt's bytes — or none — passes. The fake blob is a zero
    // fill, so base64 round-trips to exactly the logged length.
    // （訳）エンコードの記録だけでなく実際の送信データも確認する。これが無いと、別の試行のデータを
    // 返しても（あるいは何も返さなくても）通ってしまう。偽の Blob はゼロ埋めなので、base64 を
    // デコードすると記録したバイト数とちょうど同じ長さになる。
    expect(atob(frame.image).length).toBe(last.bytes);
    // Three encodes is what the proportional aim costs here (q0.9 native,
    // q0.45 native, q0.45 aimed); a fixed shrink step would need four. Without
    // this the aim is indistinguishable from `scale *= 0.95`, which on a dense
    // 4K share would exhaust the encode budget and refuse a frame the aim
    // delivers.
    // （訳）比例的な狙いを使うとここでは 3 回のエンコードで済む（品質 0.9・元解像度 → 品質 0.45・
    // 元解像度 → 品質 0.45・計算した縮小率）。固定幅で縮めると 4 回必要になる。この確認が無いと
    // 狙い撃ちと `scale *= 0.95` の区別がつかない。後者だと情報量の多い 4K 共有ではエンコード回数の
    // 上限を使い切り、狙い撃ちなら送れたはずのフレームを拒否してしまう。
    expect(attempts).toHaveLength(3);
    // The budget is there to be used: measured against real encoders, a frame
    // delivered at half the limit loses stack-trace detail that the same bytes
    // at more pixels keep.
    // （訳）上限（予算）は使い切るためにある。実際のエンコーダで測ると、上限の半分で送った画像は、
    // 同じバイト数でも画素数を多くした画像なら読めるスタックトレースの細部が潰れてしまう。
    expect(last.bytes / MAX_IMAGE_BYTES).toBeGreaterThan(0.85);
    // Quality went to the bottom of the ladder so the pixels did not have to.
    // （訳）画素を削らずに済むよう、品質は段階の最下段（0.45）まで下げている。
    expect(last.quality).toBe(0.45);
    // More pixels than the old coupled ladder, which dropped scale and quality
    // together and landed near half the budget.
    // （訳）旧方式（縮小率と品質を同時に下げ、予算の半分程度に着地していた）より画素数が多いこと。
    const coupled = attempts.find((a) => a.quality === 0.75);
    expect(coupled).toBeUndefined();
    expect(frame.width * frame.height).toBeGreaterThan(1_000_000);
  });

  // 【補足】品質を最下段に下げた時点で余裕をもって収まる（縮小不要だった）場合は、
  // 品質を上げ直して予算を有効に使うことを検証。
  it('takes quality back when the bottom step never had to shrink', async () => {
    // Overshoots at the top quality by a hair, fits easily lower down.
    // （訳）最高品質ではわずかに上限を超えるが、品質を下げれば楽に収まる画面。
    bytesFor = (width, height, quality) =>
      Math.round(width * height * quality * 0.1097);
    const share = await startScreenShare(() => {});

    const frame = await share.grab();

    // Full resolution, because the limit was never about pixels here.
    // （訳）ここでは上限超過の原因は画素数ではなかったので、元の解像度のまま。
    expect(frame).toMatchObject({ width: 1920, height: 1080 });
    const last = attempts.at(-1)!;
    expect(last.bytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    // ...and not at the bottom quality, which would have been given away for
    // nothing.
    // （訳）……しかも最下段の品質ではない。最下段のままだと品質を無駄に手放したことになる。
    expect(last.quality).toBeGreaterThan(0.45);
  });

  // 【補足】エンコードは重い処理なので、1 回の grab() での試行回数は最大 8 回に制限される。
  it('keeps the number of encodes bounded', async () => {
    bytesFor = (width, height, quality) =>
      Math.round(width * height * quality * 0.25);
    const share = await startScreenShare(() => {});

    await share.grab();

    expect(attempts.length).toBeLessThanOrEqual(8);
  });

  it('stops at the encode budget when shrinking barely helps', async () => {
    // Just over the limit at every scale, so the aim step aims almost nowhere:
    // ~23 passes would be needed to reach MIN_EDGE. This is what the encode
    // budget is for, and the only shape that reaches it — every other fixture
    // converges or bottoms out on size first.
    // （訳）どの縮小率でもわずかに上限を超えるので、狙い撃ちのステップはほとんど縮めない。
    // 最小辺（MIN_EDGE）に届くには約 23 回必要になる。これこそエンコード回数上限の出番であり、
    // 上限に到達するのはこの形だけ（他のテストデータは先に収束するか、サイズの下限で止まる）。
    bytesFor = () => Math.round(MAX_IMAGE_BYTES * 1.02);
    const share = await startScreenShare(() => {});

    await expect(share.grab()).rejects.toThrow('too detailed');

    // Exactly the budget, not merely "not too many": raising MAX_ENCODES has
    // to fail here, or the constant is decoration.
    // （訳）「多すぎない」ではなく、ちょうど上限回数であること。MAX_ENCODES を増やしたら
    // ここが失敗しなければ、その定数は飾りでしかない。
    expect(attempts).toHaveLength(8);
    // The last pass still had pixels to give, so size was never the stop.
    // （訳）最後の試行でもまだ縮める余地があった。つまり停止理由はサイズ下限ではない。
    expect(
      Math.max(attempts.at(-1)!.width, attempts.at(-1)!.height),
    ).toBeGreaterThan(480);
  });

  // 【補足】どこまで縮めても上限に収まらない場合は、読めないほど潰れた画像を送るより
  // エラー（'too detailed'）にすることを検証。
  it('refuses rather than sending a screen nothing could read', async () => {
    // No scale within reach gets under the limit.
    // （訳）許容範囲内のどの縮小率でも上限を下回らない。
    bytesFor = () => MAX_IMAGE_BYTES * 40;
    const share = await startScreenShare(() => {});

    await expect(share.grab()).rejects.toThrow('too detailed');
  });

  // 【補足】ユーザーがブラウザ側で共有を止めた（track.onended）ら onEnded で通知し、
  // トラックを止め、以後の grab() は拒否する。
  it('reports the share ending and refuses later frames', async () => {
    const onEnded = vi.fn();
    const share = await startScreenShare(onEnded);

    track.onended?.();

    expect(onEnded).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalled();
    await expect(share.grab()).rejects.toThrow('no longer shared');
  });

  // 【補足】stop() を何度呼んでもトラックの停止は 1 回だけ（冪等）。
  it('stops every track once, however often it is stopped', async () => {
    const onEnded = vi.fn();
    const share = await startScreenShare(onEnded);

    share.stop();
    share.stop();

    expect(track.stop).toHaveBeenCalledTimes(1);
    // Stopping on our side is not an ending to report back to the page.
    // （訳）こちら側から止めた場合は、ページに通知すべき「終了」ではない。
    expect(onEnded).not.toHaveBeenCalled();
  });

  // 【補足】停止後に <video> 要素がページから取り除かれ、ストリームへの参照も消えること（後片付け）を検証。
  it('leaves nothing of itself in the page', async () => {
    const share = await startScreenShare(() => {});
    // It has to be in the document while sharing: a detached element is not
    // reliably decoded, and `drawImage` would return a blank frame.
    // （訳）共有中は文書内に置く必要がある。文書から切り離された要素は確実にはデコードされず、
    // `drawImage` が真っ白なフレームを返すことがあるため。
    expect(video.isConnected).toBe(true);

    share.stop();

    expect(video.isConnected).toBe(false);
    expect(video.srcObject).toBeNull();
  });

  // 【補足】共有対象の名前（トラックの label）を返し、ダイアログに「何を共有中か」を表示できるようにする。
  it('names what is shared so the dialog can show it', async () => {
    const share = await startScreenShare(() => {});
    expect(share.label).toBe('Terminal — build.log');
  });

  // 【補足】映像トラックが無いストリームが返ってきたらエラーにし、取得したトラックは止めて解放する（リーク防止）。
  it('releases the stream when the display produces no video track', async () => {
    getDisplayMedia.mockResolvedValue({
      getVideoTracks: () => [],
      getTracks: () => [track],
    });

    await expect(startScreenShare(() => {})).rejects.toThrow(
      'carried no video',
    );
    expect(track.stop).toHaveBeenCalled();
  });
});
