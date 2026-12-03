// 【補足】このファイルの役割: マイク入力を 16kHz・モノラル・16bit PCM（PCM16）に変換する AudioWorklet プロセッサー。
// AudioWorklet はブラウザ（Electron のレンダラー）の音声処理専用スレッドで動くスクリプトで、
// src/preload/audio-engine.ts の startCapture() が audioWorklet.addModule() で読み込み、
// 'qwen-pcm16-input' という名前で AudioWorkletNode を作る。ここから postMessage で送った PCM は
// IPC（'live:audio:input'）でメインプロセスへ渡され、Realtime 音声モデル（qwen-live デーモン経由）へ送られる。
// 【補足】バンドルされない素の JS で resources/ に置かれ、vite.config.ts の publicDir 指定によりそのまま dist/renderer へコピーされる。
// sampleRate・AudioWorkletProcessor・registerProcessor は AudioWorklet のグローバルスコープが提供する。
class QwenPcm16InputProcessor extends AudioWorkletProcessor {
  // 【補足】pending: まだ変換していない入力サンプル。cursor: pending 内の次に読む位置（小数を含む）。
  // output: 変換済みで未送信のサンプル。ratio: 入力サンプルレート / 16000（例: 48kHz 入力なら 3）。
  constructor() {
    super();
    this.pending = [];
    this.cursor = 0;
    this.output = [];
    this.ratio = sampleRate / 16000;
  }

  // 【補足】音声レンダリングの 1 量子（通常 128 サンプル）ごとに呼ばれる。true を返すとノードを生かし続ける。
  // 入力を出力にもコピーする（パススルー）。audio-engine.ts は出力を MediaStreamDestination につないでいるが、
  // そのストリームは停止時に止めるだけなので、ノードを処理グラフにつないで動かし続けるためと思われる【推測】。
  process(inputs, outputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;
    const output = outputs[0]?.[0];
    if (output) output.set(channel.subarray(0, output.length));
    for (let index = 0; index < channel.length; index += 1) {
      this.pending.push(channel[index]);
    }

    // 【補足】リサンプリング: ratio 個分の入力が揃っている限り 16kHz の出力サンプルを 1 つずつ作る。
    // - ratio >= 1（ダウンサンプリング）: 区間 [cursor, cursor+ratio) の平均を取る（簡易ローパスを兼ねる）
    // - ratio < 1（アップサンプリング）: 隣接 2 サンプルの線形補間
    // 値は [-1, 1] にクリップする。
    while (this.cursor + this.ratio <= this.pending.length) {
      let value;
      if (this.ratio >= 1) {
        const start = Math.floor(this.cursor);
        const end = Math.max(start + 1, Math.floor(this.cursor + this.ratio));
        let sum = 0;
        for (let index = start; index < end; index += 1)
          sum += this.pending[index];
        value = sum / (end - start);
      } else {
        const start = Math.floor(this.cursor);
        const fraction = this.cursor - start;
        const next = Math.min(start + 1, this.pending.length - 1);
        value =
          this.pending[start] * (1 - fraction) + this.pending[next] * fraction;
      }
      this.output.push(Math.max(-1, Math.min(1, value)));
      this.cursor += this.ratio;

      // 【補足】320 サンプル = 16kHz で 20ms 分のフレーム。溜まるたびに Int16 へ変換して送る。
      // 負は 0x8000、正は 0x7fff を掛けて Int16 の範囲に収める。peak は入力レベル表示用の最大振幅。
      // postMessage の第 2 引数で ArrayBuffer を転送（transfer）し、コピーせず所有権ごと渡す。
      if (this.output.length >= 320) {
        const pcm = new Int16Array(320);
        let peak = 0;
        for (let index = 0; index < pcm.length; index += 1) {
          const sample = this.output[index];
          peak = Math.max(peak, Math.abs(sample));
          pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }
        this.output.splice(0, pcm.length);
        this.port.postMessage({ level: peak, pcm16: pcm.buffer }, [pcm.buffer]);
      }
    }

    // 【補足】読み終えた整数部分だけ pending から捨て、cursor の小数部分は次の呼び出しへ持ち越す。
    const consumed = Math.floor(this.cursor);
    if (consumed > 0) {
      this.pending.splice(0, consumed);
      this.cursor -= consumed;
    }
    return true;
  }
}

// 【補足】audio-engine.ts の new AudioWorkletNode(context, 'qwen-pcm16-input', ...) と同じ名前で登録する。
registerProcessor('qwen-pcm16-input', QwenPcm16InputProcessor);
