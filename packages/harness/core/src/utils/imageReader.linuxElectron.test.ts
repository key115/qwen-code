/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PhotonImage } from '@silvia-odwyer/photon-node';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: imageReader.ts の「Linux Electron 環境では sharp を使わない」分岐のテスト。
// imageReader.ts は画像（LLM に添付する画像）の縮小・形式変換に、通常はネイティブライブラリ
// sharp（libvips）を使い、使えないときは Photon（Rust 製を WebAssembly 化したライブラリ）にフォールバックする。
// Linux 上の Electron（デスクトップアプリ）ではシステムの GLib が libvips のシンボルを奪って
// ネイティブクラッシュ（try/catch で回復不能）を起こすため、getSharp() は sharp を読み込む前に拒否する。
// このテストは、その環境で sharp が一度も読み込まれないこと、他の環境では従来どおり sharp 優先であることを確認する。
// テスト名（describe/it の文字列）は中国語で書かれている。各テストの直前に日本語の説明を付けた。

// 【補足】Photon の読み込み状況を記録・制御する共有オブジェクト。
//   unavailable: true にすると Photon の require を失敗させる（Photon が使えない環境を模擬）
//   loads: Photon が require されたかを確認するための spy
const portable = vi.hoisted(() => ({ unavailable: false, loads: vi.fn() }));
// 【補足】imageReader.ts は createRequire() で作った require で Photon を同期読み込みするため、
// node:module の createRequire を包み、Photon の要求だけを横取りできるようにしている。
vi.mock('node:module', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:module')>();
  return {
    ...original,
    createRequire: (url: string | URL) => {
      const realRequire = original.createRequire(url);
      return (request: string) => {
        if (request === '@silvia-odwyer/photon-node') {
          portable.loads();
          if (portable.unavailable) throw new Error('Photon unavailable');
        }
        return realRequire(request);
      };
    },
  };
});

// 【補足】process.platform と process.versions.electron の元のプロパティ定義（descriptor）を保存し、
// afterEach で完全に元へ戻す。sharpLoads は sharp モジュールが読み込まれたかを記録する spy。
const platformDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'platform',
)!;
const electronDescriptor = Object.getOwnPropertyDescriptor(
  process.versions,
  'electron',
);
const sharpLoads = vi.fn();

// 【補足】OS と Electron のバージョン（undefined なら通常の Node.js）を偽装する。
function setHost(platform: string, electron?: string) {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform,
  });
  Object.defineProperty(process.versions, 'electron', {
    configurable: true,
    value: electron,
  });
}

// 【補足】Photon で単色（灰色）の PNG を生成する。PhotonImage は WASM 側のメモリを持つので、
// finally で free() して解放する（Java の GC と違い手動解放が必要）。
function createPng(width = 11, height = 11): Buffer {
  const image = new PhotonImage(
    new Uint8Array(width * height * 4).fill(128),
    width,
    height,
  );
  try {
    return Buffer.from(image.get_bytes());
  } finally {
    image.free();
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  portable.unavailable = false;
  // 在 import 边界断言，确保生产链路连原生模块加载都不会触发。
  // 测试用原生模块预先在真实宿主加载，避免模拟平台时解析错误的二进制。
  //
  // 日本語
  // import の境界で検証し、本番の処理経路ではネイティブモジュールの読み込みすら起きないことを保証する。
  // テスト用のネイティブモジュールは実際のホスト上で事前に読み込んでおき、プラットフォームを
  // 偽装したときに誤ったバイナリを解決してしまうのを防ぐ。
  // 【補足】ファイル先頭で import 済みの本物の sharp を返しつつ、読み込まれたこと（sharpLoads）を記録する。
  // vi.resetModules() 後の動的 import で imageReader.js を読み直すたびにこのモックが使われる。
  vi.doMock('sharp', () => {
    sharpLoads();
    return { default: sharp };
  });
  setHost('linux', '43.1.1');
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  if (electronDescriptor)
    Object.defineProperty(process.versions, 'electron', electronDescriptor);
  else delete process.versions['electron'];
  vi.doUnmock('sharp');
});

// 【補足】「Linux Electron での画像処理の隔離」: 全処理が Photon/WASM で完結し sharp を読まないこと。
describe('Linux Electron 的图片处理隔离', () => {
  // 【補足】「添付画像は WASM で縮小され、sharp は一切読み込まれない」。
  // 2100x42 の画像が最大幅 2000 に合わせて縦横比を保ったまま 2000x40 に縮小されることを確認。
  it('附件图片通过 WASM 缩放，始终不加载 sharp', async () => {
    const { maybeResizeAndDownsampleImageBuffer } = await import(
      './imageReader.js'
    );
    const input = createPng(2100, 42);
    const result = await maybeResizeAndDownsampleImageBuffer(
      input,
      input.length,
      'png',
    );
    const decoded = PhotonImage.new_from_byteslice(result.buffer);
    try {
      expect(decoded.get_width()).toBe(2000);
      expect(decoded.get_height()).toBe(40);
    } finally {
      decoded.free();
    }
    expect(portable.loads).toHaveBeenCalled();
    expect(sharpLoads).not.toHaveBeenCalled();
  });

  // 【補足】「BMP の変換とトークン圧縮でもネイティブ処理に戻らない」。
  // 54 バイトのヘッダー（BITMAPFILEHEADER + BITMAPINFOHEADER）を手書きして 11x11・32bit の BMP を作り、
  // PNG に変換されることを確認する。さらに maxTokens: 1 の極端に小さい予算で JPEG 圧縮経路も通す。
  // processImageBufferWithTokenBudget は画像が LLM のトークン予算に収まるよう縮小・圧縮する関数。
  it('BMP 转换和 token 压缩也不会绕回原生处理器', async () => {
    const { processImageBufferWithTokenBudget } = await import(
      './imageReader.js'
    );
    const bmp = Buffer.alloc(54 + 11 * 11 * 4);
    bmp.write('BM');
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(11, 18);
    bmp.writeInt32LE(11, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(32, 28);
    bmp.writeUInt32LE(bmp.length - 54, 34);
    bmp.fill(128, 54);
    const result = await processImageBufferWithTokenBudget(bmp, {
      maxTokens: 100,
    });
    expect(result.mediaType).toBe('image/png');
    const decoded = PhotonImage.new_from_byteslice(
      Buffer.from(result.base64, 'base64'),
    );
    try {
      expect(decoded.get_width()).toBe(11);
    } finally {
      decoded.free();
    }
    // 极低预算触发现有的最终 JPEG 压缩路径，也不能回退加载 sharp。
    // 極端に低い予算で既存の最終 JPEG 圧縮経路を通すが、その場合も sharp の読み込みにフォールバックしてはならない。
    const compressed = await processImageBufferWithTokenBudget(createPng(), {
      maxTokens: 1,
    });
    expect(compressed.mediaType).toBe('image/jpeg');
    expect(sharpLoads).not.toHaveBeenCalled();
  });

  // 【補足】「Photon も使えない場合は制限付きのパススルー（無加工でそのまま渡す）のみ許し、sharp は試さない」。
  // 小さい画像はそのまま返り、縮小が必要な大きい画像はエラー（加工できないので拒否）になる。
  it('Photon 不可用时仅允许受限透传，不尝试 sharp', async () => {
    portable.unavailable = true;
    const { maybeResizeAndDownsampleImageBuffer } = await import(
      './imageReader.js'
    );
    const input = createPng();
    const result = await maybeResizeAndDownsampleImageBuffer(
      input,
      input.length,
      'png',
    );
    expect(result.buffer).toEqual(input);
    const oversized = createPng(2100, 42);
    await expect(
      maybeResizeAndDownsampleImageBuffer(oversized, oversized.length, 'png'),
    ).rejects.toThrow();
    expect(sharpLoads).not.toHaveBeenCalled();
  });

  // 【補足】「壊れた画像は引き続き拒否し、WASM 経路を選んだからといって検証を緩めない」。
  // 末尾 12 バイト（PNG の終端チャンク IEND）を切り落とした PNG が 'missing IEND' で拒否されること。
  it('损坏图片仍然拒绝，不因选择 WASM 放宽校验', async () => {
    const { maybeResizeAndDownsampleImageBuffer } = await import(
      './imageReader.js'
    );
    const truncated = createPng().subarray(0, -12);
    await expect(
      maybeResizeAndDownsampleImageBuffer(truncated, truncated.length, 'png'),
    ).rejects.toThrow(/missing IEND/);
    expect(sharpLoads).not.toHaveBeenCalled();
  });
});

// 【補足】「他のホストでは sharp 優先の方針を維持する」。Linux の通常 Node、macOS/Windows
// （Electron 有無を問わず）では sharp が読み込まれ、Photon には切り替わらないことを確認する。
// 隔離が Linux かつ Electron の組み合わせだけに限定されていることの検証。
describe('其他宿主保留 sharp 优先策略', () => {
  it.each([
    ['linux', undefined],
    ['darwin', undefined],
    ['win32', undefined],
    ['darwin', '43.1.1'],
    ['win32', '43.1.1'],
  ])('%s / Electron=%s 不切换到 Photon', async (platform, electron) => {
    setHost(platform!, electron);
    const { maybeResizeAndDownsampleImageBuffer } = await import(
      './imageReader.js'
    );
    const input = createPng();
    const result = await maybeResizeAndDownsampleImageBuffer(
      input,
      input.length,
      'png',
    );
    expect(result.buffer).toEqual(input);
    expect(sharpLoads).toHaveBeenCalled();
    expect(portable.loads).not.toHaveBeenCalled();
  });
});
