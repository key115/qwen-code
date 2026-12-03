// 【補足】このファイルの役割: 応答音声（24kHz の PCM）を出力デバイスの AudioContext のサンプルレート
// （例: 48kHz / 44.1kHz）へ、チャンク単位でストリーミング変換するリサンプラー。
// 窓関数付き sinc 補間（windowed-sinc、Blackman 窓）による帯域制限付きリサンプリングを行う。
// src/preload/audio-engine.ts の playCurrent()（終端マーカーモード時のみ）で応答ごとに 1 インスタンス作られ、
// finishOutputAudio() で finish() を呼んで残りを吐き出す。テストは src/main/__tests__/audio-output-resampler.test.ts。
// 【補足】なぜ必要か: フレームごとに独立して変換すると境界で不連続（クリックノイズ）が出るため、
// 前後チャンクにまたがるフィルター状態（pending）を保持して連続的に変換する。

// 【補足】FILTER_HALF_LENGTH: sinc フィルターの片側タップ数（カットオフで割って実際の半径 radius になる）。
// FILTER_PHASES: サンプル間の小数位置を何段階に量子化するか（位相ごとのカーネルをキャッシュする）。
const FILTER_HALF_LENGTH = 16;
const FILTER_PHASES = 1024;

// 【補足】ストリーミング・リサンプラー本体。
// - pending / pendingStart: まだ参照されうる入力サンプルと、その先頭の絶対インデックス
// - inputLength / outputLength: これまでに受け取った入力・出力した出力の総サンプル数
// - cutoff: 正規化カットオフ周波数（ダウンサンプリング時はエイリアス防止のため下げ、さらに 0.94 倍の余裕）
// - kernels: 位相ごとのフィルター係数キャッシュ
export class StreamingOutputResampler {
  private pending = new Float32Array(0);
  private pendingStart = 0;
  private inputLength = 0;
  private outputLength = 0;
  private finished = false;
  private readonly cutoff: number;
  private readonly radius: number;
  private readonly kernels = new Map<number, Float64Array>();

  constructor(
    private readonly inputRate: number,
    private readonly outputRate: number,
  ) {
    this.cutoff = Math.min(1, outputRate / inputRate) * 0.94;
    this.radius = Math.ceil(FILTER_HALF_LENGTH / this.cutoff);
  }

  // 【補足】入力チャンクを追加し、確定できる分の出力サンプルを返す。同一レートなら素通し。
  // 未来側の入力（フィルター半径分）が揃っていない出力はまだ作らず、次回以降に持ち越す。
  push(samples: Float32Array): Float32Array {
    if (this.finished) return new Float32Array(0);
    if (this.inputRate === this.outputRate) return samples;
    const pending = new Float32Array(this.pending.length + samples.length);
    pending.set(this.pending);
    pending.set(samples, this.pending.length);
    this.pending = pending;
    this.inputLength += samples.length;
    return this.render(false);
  }

  // 【補足】応答の終端で呼ぶ。残りの出力を末尾サンプルで端を延長（クランプ）して全て生成し、内部状態を解放する。
  finish(): Float32Array {
    if (this.finished) return new Float32Array(0);
    this.finished = true;
    const output = this.render(true);
    this.pending = new Float32Array(0);
    this.kernels.clear();
    return output;
  }

  private render(final: boolean): Float32Array {
    // Only a terminal marker may pad future samples; chunks share filter state.
    // 終端マーカー（final）のときだけ未来側のサンプルを補完（パディング）してよい。チャンク同士はフィルター状態を共有する。
    // 【補足】処理の流れ:
    // 1. targetLength: 今回までに出力してよい総サンプル数。final でなければ radius 分の先読みが揃う位置まで。
    // 2. 各出力サンプルについて入力上の位置 position を求め、整数部 center と小数部（位相）に分ける。
    // 3. 位相に対応するカーネルを入力に畳み込む（範囲外は先頭/末尾サンプルでクランプ）。
    // 4. 次の出力計算で不要になった古い入力を pending から捨ててメモリを抑える。
    const targetLength = final
      ? Math.round((this.inputLength * this.outputRate) / this.inputRate)
      : Math.max(
          0,
          Math.ceil(
            ((this.inputLength - this.radius) * this.outputRate) /
              this.inputRate,
          ),
        );
    const output = new Float32Array(targetLength - this.outputLength);
    for (let index = 0; index < output.length; index += 1) {
      const position = (this.outputLength * this.inputRate) / this.outputRate;
      const center = Math.floor(position);
      const phase = Math.round((position - center) * FILTER_PHASES);
      const kernel = this.kernel(phase);
      let value = 0;
      for (let tap = 0; tap < kernel.length; tap += 1) {
        const inputIndex = Math.max(
          0,
          Math.min(this.inputLength - 1, center + tap - this.radius),
        );
        value += this.pending[inputIndex - this.pendingStart] * kernel[tap];
      }
      output[index] = value;
      this.outputLength += 1;
    }
    const nextCenter = Math.floor(
      (this.outputLength * this.inputRate) / this.outputRate,
    );
    const discard = Math.max(0, nextCenter - this.radius - this.pendingStart);
    this.pending = this.pending.slice(discard);
    this.pendingStart += discard;
    return output;
  }

  // 【補足】指定位相のフィルター係数（2*radius+1 タップ）を計算してキャッシュする。
  // sinc（理想ローパス）× Blackman 窓（0.42 + 0.5cos + 0.08cos2）を掛け、合計 1 に正規化して音量を保つ。
  private kernel(phase: number): Float64Array {
    const cached = this.kernels.get(phase);
    if (cached) return cached;
    const coefficients = new Float64Array(this.radius * 2 + 1);
    let sum = 0;
    for (let tap = 0; tap < coefficients.length; tap += 1) {
      const distance = tap - this.radius - phase / FILTER_PHASES;
      if (Math.abs(distance) > this.radius) continue;
      const angle = Math.PI * distance * this.cutoff;
      const sinc = angle === 0 ? 1 : Math.sin(angle) / angle;
      const window =
        0.42 +
        0.5 * Math.cos((Math.PI * distance) / this.radius) +
        0.08 * Math.cos((2 * Math.PI * distance) / this.radius);
      coefficients[tap] = this.cutoff * sinc * window;
      sum += coefficients[tap];
    }
    for (let tap = 0; tap < coefficients.length; tap += 1) {
      coefficients[tap] /= sum;
    }
    this.kernels.set(phase, coefficients);
    return coefficients;
  }
}
