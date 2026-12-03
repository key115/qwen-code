/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Gapless playback of the 24 kHz PCM16 frames a Live Voice call streams down.
 *
 * Frames are scheduled back to back on the AudioContext clock rather than
 * played as they arrive, so network jitter does not become audible gaps. When
 * playback underruns the schedule restarts from "now": latency must not pile
 * up over a long answer. `clear` is the barge-in path — the daemon sends it
 * the moment the user starts talking over the model.
 *
 * 日本語
 * Live Voice 通話で下り方向にストリーミングされる 24kHz PCM16 フレームを、途切れなく（gapless）再生する。
 *
 * フレームは届いた順にすぐ鳴らすのではなく、AudioContext の時計上で隙間なく連続するよう予約（schedule）する。
 * これによりネットワークの揺らぎ（jitter）が音の途切れとして聞こえないようにする。再生が追いつかず
 * 枯渇（underrun）したら、予約の起点を「今」からやり直す。長い回答で遅延が積み上がってはならないため。
 * `clear` は割り込み（barge-in）用の経路で、ユーザーがモデルの発話にかぶせて話し始めた瞬間に
 * デーモンがこれを送ってくる。
 *
 * 【補足】このファイルの役割: 呼び出し元は live/useLiveBrowserHost.ts。WebSocket で受信した音声データを
 * player.enqueue(epoch, pcm) に渡し、割り込みや通話終了時に player.clear() を呼ぶ。
 * epoch は「通話ごとの世代番号」で、前の通話の音声を誤って消したり鳴らしたりしないために使う。
 */
export const LIVE_OUTPUT_SAMPLE_RATE = 24_000;

// Lead time for the first frame after silence. Small enough to be inaudible,
// large enough that the next frame usually lands before this one ends.
// 無音の後の最初のフレームに与える先行時間（リードタイム）。聞き取れないほど小さく、
// かつ次のフレームがこのフレームの再生終了前にたいてい届く程度には大きい値。
const START_LEAD_SECONDS = 0.04;

interface ScheduledSource {
  epoch: number;
  node: AudioBufferSourceNode;
}

// 【補足】Pick<T, K> は T から指定プロパティだけを抜き出した型。AudioContext 全体ではなく
// 使う 4 つだけに依存させることで、テストで簡単な偽オブジェクトを渡せるようにしている。
export type PcmPlayerContext = Pick<
  AudioContext,
  'currentTime' | 'destination' | 'createBuffer' | 'createBufferSource'
>;

export class PcmPlayer {
  private readonly scheduled = new Set<ScheduledSource>();
  private nextStartTime = 0;
  private muted = false;

  constructor(private readonly context: PcmPlayerContext) {}

  /** Number of frames scheduled and not yet finished. （予約済みでまだ再生が終わっていないフレーム数） */
  get pending(): number {
    return this.scheduled.size;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.clear();
  }

  /** Queue one little-endian PCM16 mono frame belonging to `epoch`. （`epoch` に属するリトルエンディアン PCM16 モノラルのフレームを 1 つキューに積む） */
  enqueue(epoch: number, pcm16: ArrayBuffer): void {
    if (this.muted) return;
    const sampleCount = Math.floor(pcm16.byteLength / 2);
    if (sampleCount === 0) return;
    const view = new DataView(pcm16);
    const buffer = this.context.createBuffer(
      1,
      sampleCount,
      LIVE_OUTPUT_SAMPLE_RATE,
    );
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      channel[i] = view.getInt16(i * 2, true) / 0x8000;
    }

    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.context.destination);
    // 【補足】予約時刻の決め方:
    // 1. 前のフレームの終了予定（nextStartTime）がまだ未来なら、その直後に続けて鳴らす（隙間なし）。
    // 2. 既に過ぎている（＝再生が枯渇した）なら、今 + START_LEAD_SECONDS から鳴らし直す。
    // 3. 次のフレームのために nextStartTime をこのフレームの終了時刻へ進める。
    const now = this.context.currentTime;
    const startAt =
      this.nextStartTime > now ? this.nextStartTime : now + START_LEAD_SECONDS;
    this.nextStartTime = startAt + buffer.duration;

    const entry: ScheduledSource = { epoch, node };
    this.scheduled.add(entry);
    node.onended = () => {
      this.scheduled.delete(entry);
    };
    node.start(startAt);
  }

  /**
   * Drop everything still queued — for one call `epoch`, or for all of them.
   * Audio of a different epoch is left alone: a `clear` for the call that just
   * ended must not cut into the next one.
   *
   * 日本語
   * まだキューに残っている音声をすべて捨てる。対象は通話 `epoch` 1 つ分、または（省略時）全部。
   * 別の epoch の音声には手を付けない。終わったばかりの通話に対する `clear` が、
   * 次の通話の音声まで切ってはならないため。
   */
  clear(epoch?: number): void {
    let cleared = false;
    for (const entry of [...this.scheduled]) {
      if (epoch !== undefined && entry.epoch !== epoch) continue;
      this.scheduled.delete(entry);
      entry.node.onended = null;
      try {
        entry.node.stop();
      } catch {
        /* already finished */
        // 既に再生が終わっている（stop() が例外を投げても無視してよい）
      }
      entry.node.disconnect();
      cleared = true;
    }
    // 【補足】全部消えたら予約の起点をリセットし、次のフレームを「今」から鳴らせるようにする。
    if (cleared && this.scheduled.size === 0) this.nextStartTime = 0;
  }
}
