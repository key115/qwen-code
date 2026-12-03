/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live Voice microphone capture, on the audio rendering thread.
 *
 * Loaded with `audioWorklet.addModule()` from a same-origin URL, so it has to
 * stay a single import-free classic-compatible file: no bundling, no TypeScript,
 * nothing from the rest of the client. It collects the 128-sample render quanta
 * into frames, converts each frame to little-endian PCM16 and measures its RMS
 * here, and posts `{ pcm, level }` with the buffer transferred, which leaves
 * the main thread one WebSocket send per frame.
 *
 * The reason to prefer this over ScriptProcessorNode is that the latter is
 * deprecated, not that it sounds worse today: measured in Chromium against the
 * same microphone, a 2 s main-thread stall cost the ScriptProcessor path one
 * 64 ms frame and this path none, and ten 300 ms stalls cost neither anything.
 *
 * The PCM conversion and the RMS must stay identical to `floatToPcm16` in
 * `../voice/capture-utils.ts`; `capture-worklet.test.ts` pins the two together.
 *
 * 日本語
 * Live Voice のマイク音声取り込み処理。オーディオのレンダリングスレッド上で動く。
 *
 * 同一オリジンの URL から `audioWorklet.addModule()` で読み込まれるため、import を持たない
 * 単一のクラシック互換ファイルである必要がある（バンドル不可・TypeScript 不可・クライアントの
 * 他コードも使えない）。128 サンプル単位のレンダー量子（render quantum）をフレームにまとめ、
 * 各フレームをリトルエンディアンの PCM16 に変換し、RMS（音量の実効値）もここで計算して、
 * バッファを転送（transfer）付きで `{ pcm, level }` として postMessage する。
 * これによりメインスレッドの仕事はフレームごとの WebSocket 送信 1 回だけになる。
 *
 * ScriptProcessorNode より本方式を選ぶ理由は、前者が非推奨（deprecated）だからであって、
 * 現時点で音質が劣るからではない。Chromium で同じマイクを使って測定したところ、メインスレッドが
 * 2 秒止まったとき ScriptProcessor 方式は 64ms のフレームを 1 つ失い、本方式は失わなかった。
 * 300ms の停止 10 回ではどちらも失わなかった。
 *
 * PCM 変換と RMS 計算は `../voice/capture-utils.ts` の `floatToPcm16` と完全に同じでなければならない。
 * `capture-worklet.test.ts` が両者の一致を固定している。
 *
 * 【補足】AudioWorklet はブラウザの音声処理専用スレッド（Java でいう別スレッドのワーカー）で、
 * process() が約 2.7ms（48kHz で 128 サンプル）ごとに呼ばれる。呼び出し元は live/useLiveBrowserHost.ts で
 * AudioWorkletNode('qwen-live-capture') を生成し、port.onmessage で { pcm, level } を受け取る。
 */
/* global AudioWorkletProcessor, registerProcessor */

class QwenLiveCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const frameSize = options?.processorOptions?.frameSize;
    this.frameSize =
      Number.isInteger(frameSize) && frameSize > 0 ? frameSize : 1024;
    this.frame = new Float32Array(this.frameSize);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    // No input connected yet, or the source ended: keep the node alive.
    // まだ入力が接続されていない、または音源が終了した場合でも、ノードは生かしておく。
    // 【補足】process() が false を返すとブラウザがノードを破棄してよいと判断するため、常に true を返す。
    if (!channel) return true;
    // 【補足】受け取った 128 サンプルを frameSize（既定 1024）分たまるまで this.frame に詰め、
    // 満杯になるたびに flush() で送る。1 回の入力がフレーム境界をまたぐこともあるので while で処理する。
    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(
        this.frameSize - this.filled,
        channel.length - offset,
      );
      this.frame.set(channel.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === this.frameSize) {
        this.flush();
      }
    }
    return true;
  }

  flush() {
    const input = this.frame;
    const pcm = new Int16Array(input.length);
    let sumSquares = 0;
    for (let i = 0; i < input.length; i++) {
      let s = input[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      // 【補足】[-1, 1] の浮動小数を 16bit 符号付き整数に変換（負側は -32768、正側は 32767 まで）。
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      sumSquares += s * s;
    }
    this.filled = 0;
    // 【補足】第 2 引数の [pcm.buffer] は Transferable 指定。コピーせず所有権ごとメインスレッドへ移すので高速。
    this.port.postMessage(
      { pcm: pcm.buffer, level: Math.sqrt(sumSquares / input.length) },
      [pcm.buffer],
    );
  }
}

registerProcessor('qwen-live-capture', QwenLiveCaptureProcessor);
