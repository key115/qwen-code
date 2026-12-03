/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マイク音声を取り込む AudioWorklet（live/capture-worklet.js）のテスト。
// AudioWorklet はブラウザの音声処理専用スレッドで動くコードで、128 サンプル単位（render quantum）で
// process() が呼ばれる。このワークレットはそれを frameSize（既定 1024）サンプル分ためて
// Float32（-1〜1）→ PCM16（16bit 整数）に変換し、音量（level = RMS）と一緒に postMessage で
// メインスレッド（live/useLiveBrowserHost.ts）へ送る。送られた PCM はデーモン経由でリアルタイム音声モデルへ届く。
// 音声スレッドは import を使えないので .js の単独ファイルとして書かれており、テストでは
// ソース文字列を読み込んで new Function() で実行し、グローバル（AudioWorkletProcessor 等）を偽物で注入する。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { floatToPcm16 } from '../voice/capture-utils';

const SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'capture-worklet.js'),
  'utf8',
);

interface Posted {
  pcm: ArrayBuffer;
  level: number;
}

/** Evaluate the worklet file the way the audio thread does: with its globals. （音声スレッドと同じように、グローバル変数を与えてワークレットのファイルを評価する。registerProcessor で登録されたクラスを生成し、postMessage された内容を posted に記録する） */
function loadProcessor(frameSize?: number) {
  const posted: Array<{ message: Posted; transfer: unknown[] }> = [];
  let registered: { name: string; ctor: new (options?: unknown) => unknown };
  class AudioWorkletProcessor {
    port = {
      postMessage: (message: Posted, transfer: unknown[]) =>
        posted.push({ message, transfer }),
    };
  }
  new Function('AudioWorkletProcessor', 'registerProcessor', SOURCE)(
    AudioWorkletProcessor,
    (name: string, ctor: new (options?: unknown) => unknown) => {
      registered = { name, ctor };
    },
  );
  const processor = new registered!.ctor(
    frameSize === undefined ? undefined : { processorOptions: { frameSize } },
  ) as { process: (inputs: Float32Array[][]) => boolean };
  return { name: registered!.name, processor, posted };
}

// 【補足】process() の inputs 形式（入力ごと × チャンネルごとの Float32Array）で 1 チャンネル分を作る。
function quantum(values: number[]): Float32Array[][] {
  return [[Float32Array.from(values)]];
}

describe('Live capture worklet', () => {
  // 【補足】import/export を含まない単一ファイルであり、登録名が 'qwen-live-capture'
  // （useLiveBrowserHost.ts の CAPTURE_WORKLET_PROCESSOR と一致）であることを検証。
  it('is a single import-free file the audio thread can load as is', () => {
    expect(SOURCE).not.toMatch(/^\s*import\s/m);
    expect(SOURCE).not.toMatch(/^\s*export\s/m);
    expect(loadProcessor().name).toBe('qwen-live-capture');
  });

  // 【補足】128 サンプル × 7 回では送らず、8 回目（= 1024 サンプル）で 1 フレーム送ることを検証。
  // PCM16 は 1 サンプル 2 バイトなので byteLength は 2048。process() が true を返すのは
  // 「このノードを生かし続けて」という意味。
  it('collects 128-sample render quanta into one frame', () => {
    const { processor, posted } = loadProcessor(1024);
    for (let i = 0; i < 7; i++) {
      expect(processor.process(quantum(new Array(128).fill(0.25)))).toBe(true);
    }
    expect(posted).toHaveLength(0);

    processor.process(quantum(new Array(128).fill(0.25)));
    expect(posted).toHaveLength(1);
    expect(posted[0]!.message.pcm.byteLength).toBe(1024 * 2);
    // The buffer is handed over, not copied, on every frame.
    // （訳）毎フレーム、バッファはコピーではなく所有権ごと引き渡される（transfer）。
    // 【補足】postMessage の第 2 引数に ArrayBuffer を渡すと、コピーせずにメインスレッドへ移動できる（高速）。
    expect(posted[0]!.transfer).toEqual([posted[0]!.message.pcm]);
  });

  // 【補足】入力の区切りとフレームの区切りがずれる場合（3 個 + 5 個 → 4 個 × 2 フレーム）でも、
  // サンプルを取りこぼさず次のフレームへ持ち越すことを検証。
  it('carries samples across a quantum that straddles two frames', () => {
    const { processor, posted } = loadProcessor(4);
    processor.process(quantum([0.1, 0.2, 0.3]));
    processor.process(quantum([0.4, 0.5, 0.6, 0.7, 0.8]));

    expect(posted).toHaveLength(2);
    const first = new Int16Array(posted[0]!.message.pcm);
    const second = new Int16Array(posted[1]!.message.pcm);
    expect([...first]).toEqual([
      ...new Int16Array(
        floatToPcm16(Float32Array.from([0.1, 0.2, 0.3, 0.4])).pcm,
      ),
    ]);
    expect([...second]).toEqual([
      ...new Int16Array(
        floatToPcm16(Float32Array.from([0.5, 0.6, 0.7, 0.8])).pcm,
      ),
    ]);
  });

  it('converts and measures exactly like the main-thread capture path', () => {
    // Out-of-range samples, both signs, silence: the daemon must not be able
    // to tell which capture path produced a frame.
    // （訳）範囲外のサンプル、正負両方、無音を含める。どちらのキャプチャ経路（ワークレット /
    // メインスレッドの voice/capture-utils.ts）で作ったフレームか、デーモン側で区別できてはならない。
    const samples = [0, 0.5, -0.5, 1, -1, 1.7, -2.3, 0.123456, -0.987654];
    const { processor, posted } = loadProcessor(samples.length);
    processor.process(quantum(samples));

    const expected = floatToPcm16(Float32Array.from(samples));
    expect([...new Int16Array(posted[0]!.message.pcm)]).toEqual([
      ...new Int16Array(expected.pcm),
    ]);
    expect(posted[0]!.message.level).toBeCloseTo(expected.level, 12);
  });

  // 【補足】入力が空（マイク切断直後など）でも false を返してノードを終了させず、何も送らない。
  it('stays alive through a missing input instead of ending the node', () => {
    const { processor, posted } = loadProcessor(4);
    expect(processor.process([])).toBe(true);
    expect(processor.process([[]])).toBe(true);
    expect(posted).toHaveLength(0);
  });

  // 【補足】frameSize に 0 等の不正値が来たら既定の 1024 サンプルを使う。
  it('falls back to 1024 samples when given no usable frame size', () => {
    const { processor, posted } = loadProcessor(0);
    processor.process(quantum(new Array(1024).fill(0)));
    expect(posted).toHaveLength(1);
  });
});
