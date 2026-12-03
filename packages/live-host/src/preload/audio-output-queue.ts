// 【補足】このファイルの役割: AI の応答音声（デーモンから届く PCM フレーム列）の再生状態を管理する。
// - OutputPlaybackTracker: 応答（epoch + outputId で識別）ごとに「再生開始」「全フレーム再生完了」を判定する
// - scheduleOutputFrame: Web Audio の時刻軸上で次フレームの開始・終了時刻を計算し、隙間なく連結する
// 呼び出し元は src/preload/audio-engine.ts の HostAudioEngine（play / finishOutputAudio / scheduleOutput）。
// 再生開始・完了は IPC 'live:audio:playback-started' / 'live:audio:playback-completed' でメインへ通知され、
// メイン側（src/main/index.ts）でデーモンへの通知などに使われる。
import type { PlaybackIdentity } from '../shared/protocol.ts';

// 【補足】キューが空の状態から再生を始めるとき、現在時刻からこの秒数だけ遅らせて開始する
// （currentTime ちょうどだと開始が過去扱いになり先頭が欠けることがあるため、と思われる【推測】）。
const OUTPUT_START_DELAY_SECONDS = 0.01;
// 【補足】完了済み応答の「墓標（tombstone）」を保持する上限数。終端マーカー方式で完了後に遅れて届いた
// フレームを拒否するために記録するが、無制限に増えないよう古いものから捨てる。
export const MAX_COMPLETED_OUTPUT_TOMBSTONES = 256;

// 【補足】AudioContext.currentTime 基準（秒）の再生開始・終了時刻。
export type OutputFrameSchedule = {
  startAt: number;
  endAt: number;
};

// 【補足】1 つの応答音声の追跡状態。started: 最初のフレームを受け付け済み、finished: 終端マーカー受信済み、
// completed: 再生完了を通知済み、activeFrames: スケジュール済みで未再生終了のフレーム数。
export type TrackedOutputPlayback = {
  readonly identity: PlaybackIdentity;
  started: boolean;
  finished: boolean;
  completed: boolean;
  activeFrames: number;
};

// 【補足】beginFrame() の結果。playbackStarted が true ならこのフレームが応答の最初のフレーム
// （= 呼び出し側が onPlaybackStarted を通知すべき）。
export type OutputFrameAdmission = {
  output: TrackedOutputPlayback;
  playbackStarted: boolean;
};

// 【補足】finish()/endFrame() の結果。accepted: 状態遷移として有効だったか、
// completed: この呼び出しで応答全体の再生が完了した場合のみ、その識別子が入る。
export type OutputCompletionTransition = {
  accepted: boolean;
  completed?: PlaybackIdentity;
};

// 【補足】Map のキー。epoch（接続・会話の世代）と outputId（応答番号）の組で応答を一意にする。
function outputKey(identity: PlaybackIdentity): string {
  return `${identity.epoch}:${identity.outputId}`;
}

// 【補足】応答ごとの再生ライフサイクルを追跡するクラス。2 つのモードがある。
// - 終端マーカー不要（旧デーモン）: スケジュール済みフレームがすべて鳴り終わった（activeFrames=0）時点で完了
// - 終端マーカー必須（outputAudioEndMarkerV1 対応デーモン）: finish() 受信済み かつ activeFrames=0 で完了
//   （フレーム到着の合間に一時的に 0 になっても完了扱いにしないため）
export class OutputPlaybackTracker {
  private readonly outputs = new Map<string, TrackedOutputPlayback>();
  private readonly completedOutputs = new Set<string>();
  private endMarkerRequired = false;

  // 【補足】HostAudioEngine.setOutputEndMarkerMode() から呼ばれる。モード切替時は呼び出し側で clearOutput() もされる。
  setEndMarkerRequired(required: boolean): void {
    this.endMarkerRequired = required;
  }

  // 【補足】フレームを 1 つ再生キューに入れてよいか判定し、受け付けるなら activeFrames を増やす。
  // 完了済み（tombstone あり）・終端受信済みの応答のフレームは undefined を返して拒否する。
  beginFrame(identity: PlaybackIdentity): OutputFrameAdmission | undefined {
    const key = outputKey(identity);
    if (this.completedOutputs.has(key)) return undefined;
    let output = this.outputs.get(key);
    if (output?.finished || output?.completed) return undefined;
    if (!output) {
      output = {
        identity: { ...identity },
        started: false,
        finished: false,
        completed: false,
        activeFrames: 0,
      };
      this.outputs.set(key, output);
    }
    output.activeFrames += 1;
    const playbackStarted = !output.started;
    output.started = true;
    return { output, playbackStarted };
  }

  // 【補足】終端マーカー（'live:audio:output-finished'）受信時に呼ばれ、finished を立てて完了判定する。
  finish(identity: PlaybackIdentity): OutputCompletionTransition {
    const output = this.outputs.get(outputKey(identity));
    if (!output || output.finished || output.completed) {
      return { accepted: false };
    }
    output.finished = true;
    return { accepted: true, ...this.maybeComplete(output) };
  }

  // 【補足】1 フレームの再生終了（AudioBufferSourceNode の onended）時に呼ばれる。
  // clear() 後に古いオブジェクトで呼ばれた場合（Map 上の参照と不一致）は accepted:false で無視する。
  endFrame(output: TrackedOutputPlayback): OutputCompletionTransition {
    if (
      this.outputs.get(outputKey(output.identity)) !== output ||
      output.activeFrames <= 0
    ) {
      return { accepted: false };
    }
    output.activeFrames -= 1;
    return { accepted: true, ...this.maybeComplete(output) };
  }

  clear(): void {
    this.outputs.clear();
    this.completedOutputs.clear();
  }

  // 【補足】完了条件を満たしていれば completed を立てて追跡対象から外す。終端マーカーモードでは
  // tombstone に記録し、Set の挿入順を利用して上限超過時は最古のものを削除する（簡易 FIFO）。
  private maybeComplete(
    output: TrackedOutputPlayback,
  ): Pick<OutputCompletionTransition, 'completed'> {
    if (
      output.completed ||
      output.activeFrames !== 0 ||
      (this.endMarkerRequired && !output.finished)
    ) {
      return {};
    }
    output.completed = true;
    const key = outputKey(output.identity);
    this.outputs.delete(key);
    if (this.endMarkerRequired) {
      this.completedOutputs.add(key);
      if (this.completedOutputs.size > MAX_COMPLETED_OUTPUT_TOMBSTONES) {
        const oldest = this.completedOutputs.values().next().value;
        if (oldest !== undefined) this.completedOutputs.delete(oldest);
      }
    }
    return { completed: { ...output.identity } };
  }
}

// 【補足】次フレームの再生区間を計算する。outputCursor（前フレームの終了予定時刻）が未来なら
// その直後に連結し、過去なら（キューが空になっていたら）currentTime + 遅延から開始する。
// sampleRate 指定時（終端マーカーモード）は開始・終了をサンプル境界に丸め、フレーム間に
// 端数の隙間や重なりが生じないようにする（プチノイズ対策）。
export function scheduleOutputFrame(
  currentTime: number,
  outputCursor: number,
  duration: number,
  sampleRate?: number,
): OutputFrameSchedule {
  const candidate =
    outputCursor > currentTime
      ? outputCursor
      : currentTime + OUTPUT_START_DELAY_SECONDS;
  if (sampleRate !== undefined) {
    const startFrame =
      outputCursor > currentTime
        ? Math.round(candidate * sampleRate)
        : Math.ceil(candidate * sampleRate);
    return {
      startAt: startFrame / sampleRate,
      endAt: (startFrame + Math.round(duration * sampleRate)) / sampleRate,
    };
  }
  const startAt = candidate;
  const endAt = startAt + duration;
  return { startAt, endAt };
}
