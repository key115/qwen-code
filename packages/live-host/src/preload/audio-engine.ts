// 【補足】このファイルの役割: Qwen Live ホスト（Electron アプリ）のオーバーレイウィンドウの preload で動く
// 音声エンジン HostAudioEngine。Web Audio API を使って次の 3 つを担当する。
// 1. マイク入力のキャプチャ: getUserMedia → AudioWorklet（resources/audio-input-worklet.js）で 16kHz PCM16 化
//    → IPC 'live:audio:input' でメインプロセスへ送る（メインがデーモン経由で音声モデルに送信）
// 2. 応答音声の再生: メインから 'live:audio:play' で届く 24kHz PCM16 フレームを AudioBufferSourceNode で連結再生
// 3. 自己診断（self-check）: 入出力デバイスが使えるかを調べ 'live:audio:self-check' で報告
// 生成・IPC の配線は src/preload/index.ts。メイン側の受信は src/main/index.ts の ipcMain.on('live:audio:*')。
// 【補足】preload はレンダラープロセス内で動くため navigator.mediaDevices / AudioContext / localStorage が使え、
// かつ ipcRenderer でメインプロセスと通信できる。
import { ipcRenderer } from 'electron';
import { liveMessage } from '@qwen-code/qwen-live/i18n';
import { HostAudioLifecycle } from './audio-lifecycle.ts';
import {
  audioInputConstraints,
  hasAudioInputDevice,
  isUnavailableDevicePreference,
  shouldRecheckAudioInput,
} from './audio-input-policy.ts';
import {
  OutputPlaybackTracker,
  scheduleOutputFrame,
} from './audio-output-queue.ts';
import type { OutputFrameAdmission } from './audio-output-queue.ts';
import { StreamingOutputResampler } from './audio-output-resampler.ts';
import type { AudioInputDevice } from '../shared/host-api.ts';
import type { PlaybackIdentity } from '../shared/protocol.ts';

// 【補足】OUTPUT_SAMPLE_RATE: デーモンから届く応答音声 PCM のサンプルレート（24kHz）。
// MICROPHONE_DEVICE_STORAGE_KEY: ユーザーが設定画面で選んだマイクのデバイス ID を保存する localStorage キー。
const OUTPUT_SAMPLE_RATE = 24_000;
const MICROPHONE_DEVICE_STORAGE_KEY = 'qwen-live-microphone-input-device-id';

// 【補足】自己診断結果。'live:audio:self-check' でメインへ送られ、UI の権限・セルフチェック表示に使われる。
type AudioSelfCheck = {
  audioInput: boolean;
  audioOutput: boolean;
  inputError?: string;
  outputError?: string;
};

// 【補足】診断イベントの詳細情報。Readonly<Record<...>> は「キーが文字列・値がプリミティブの読み取り専用マップ」型。
// 診断が有効なときだけ src/preload/index.ts が 'live:audio:diagnostic' でメインへ送る。
type AudioDiagnosticDetails = Readonly<
  Record<string, string | number | boolean | undefined>
>;

// 【補足】errorCode: DOMException（NotAllowedError 等）は name を、それ以外は汎用コードを返す。
function errorCode(error: unknown): string {
  if (error instanceof DOMException && error.name) return error.name;
  return 'audio_unavailable';
}

// 【補足】音声エンジン本体。状態は大きく「キャプチャ（capture*）」「出力（output*）」「サービス全体」に分かれる。
// 多くの非同期処理で「世代（generation）」番号を使い、await の間に状態が変わったら古い処理を捨てる
// （captureGeneration / outputGeneration / selfCheckGeneration、および HostAudioLifecycle の世代）。
export class HostAudioEngine {
  // 【補足】キャプチャ用の Web Audio グラフ: captureStream（マイク）→ captureSource → captureNode（AudioWorklet）
  // → MediaStreamDestination（captureOutputStream）。
  private captureContext: AudioContext | undefined;
  private captureStream: MediaStream | undefined;
  private captureOutputStream: MediaStream | undefined;
  private captureSource: MediaStreamAudioSourceNode | undefined;
  private captureNode: AudioWorkletNode | undefined;
  // 【補足】出力側: outputSources は再生中/予約済みのノード、outputCursor は次フレームの開始予定時刻（秒）、
  // outputQueue は play/finish を直列化する Promise チェーン、outputResamplers は応答ごとのリサンプラー。
  private outputContext: AudioContext | undefined;
  private outputSources = new Set<AudioBufferSourceNode>();
  private outputCursor = 0;
  private outputGeneration = 0;
  private outputQueue: Promise<void> = Promise.resolve();
  private readonly outputPlayback = new OutputPlaybackTracker();
  private readonly outputResamplers = new Map<
    string,
    StreamingOutputResampler
  >();
  // 【補足】captureEpoch: メインから指定されたキャプチャの世代番号（会話/接続ごと）。送信 PCM に付けて
  // メイン側で古いエポックのフレームを捨てられるようにする。serviceActive: initialize〜dispose の間 true。
  private outputEndMarkerMode = false;
  private outputMuted = false;
  private captureRequested = false;
  private inputMuted = false;
  private captureEpoch: number | undefined;
  private captureGeneration = 0;
  private mediaDeviceListenerInstalled = false;
  private microphoneAllowed = false;
  private serviceActive = false;
  private selfCheckGeneration = 0;
  private firstCaptureFrameEpoch: number | undefined;
  private readonly lifecycle = new HostAudioLifecycle();

  // 【補足】コンストラクタ引数に private readonly を付けると、その場でフィールド宣言と代入を兼ねる
  // （TypeScript のパラメータプロパティ。Java ならフィールド＋代入を別に書く部分）。
  // コールバックは src/preload/index.ts で IPC 送信や入力レベル購読者への配信に接続される。
  constructor(
    private readonly onInputLevel: (level: number) => void = () => {},
    private readonly onDiagnostic: (
      event: string,
      details: AudioDiagnosticDetails,
    ) => void = () => {},
    private readonly onPlaybackStarted: (
      identity: PlaybackIdentity,
    ) => void = () => {},
    private readonly onPlaybackCompleted: (
      identity: PlaybackIdentity,
    ) => void = () => {},
  ) {}

  // 【補足】OS のオーディオデバイス構成が変わった（'devicechange'）ときのハンドラー。
  // 録音中なら入力ストリームだけ差し替え、録音していなければ自己診断をやり直す。
  // アロー関数のフィールドにしているのは this を固定し、add/removeEventListener で同じ参照を使うため。
  private readonly handleDeviceChange = (): void => {
    if (this.captureRequested && this.captureContext && this.captureNode) {
      void this.lifecycle
        .runIfCurrent(() => this.refreshCaptureInput())
        .catch(() => this.reportCaptureError());
      return;
    }
    if (shouldRecheckAudioInput(this.captureRequested)) {
      void this.recheck('audio_device_changed');
    }
  };

  // 【補足】メインからの 'live:audio:initialize'（マイク権限の有無付き）で呼ばれる。新しい世代として
  // サービスを有効化し、デバイス変更の監視を始め、自己診断を実行する。
  initialize(microphoneAllowed: boolean): Promise<void> {
    return this.lifecycle.activate(async () => {
      this.serviceActive = true;
      this.microphoneAllowed = microphoneAllowed;
      this.installMediaDeviceListener();
      await this.recheckCurrent('audio_initialize');
    });
  }

  // 【補足】設定パネル（src/renderer/settings-panel.ts）のマイク選択肢を返す。'default' という仮想デバイスと
  // ID 空（権限未許可時）は除外し、ラベルが取れなければ「デバイス N」相当の多言語文言で補う。
  async listInputDevices(): Promise<AudioInputDevice[]> {
    const selectedDeviceId = this.selectedInputDeviceId();
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter(
        (device) =>
          device.kind === 'audioinput' &&
          device.deviceId.length > 0 &&
          device.deviceId !== 'default',
      )
      .map((device, index) => ({
        deviceId: device.deviceId,
        label:
          device.label ||
          liveMessage('host.device.fallback', { index: index + 1 }),
        selected: device.deviceId === selectedDeviceId,
      }));
  }

  // 【補足】選択マイクを localStorage に保存（undefined なら既定に戻す）し、録音中なら入力を差し替える。
  setInputDevice(deviceId?: string): Promise<void> {
    if (deviceId) localStorage.setItem(MICROPHONE_DEVICE_STORAGE_KEY, deviceId);
    else localStorage.removeItem(MICROPHONE_DEVICE_STORAGE_KEY);
    return this.lifecycle.runIfCurrent(() => this.refreshCaptureInput());
  }

  recheck(reason: string): Promise<void> {
    return this.lifecycle.runIfCurrent(() => this.recheckCurrent(reason));
  }

  // 【補足】自己診断のやり直し。手順:
  // 1. キャプチャ要求を解除し、まず「入出力とも不可（理由 reason）」を即座に報告する（UI を一旦未確認状態にする）
  // 2. AudioContext をすべて閉じてリセット
  // 3. runSelfCheck() で改めて入出力を確認して報告
  // 各 await の後で selfCheckGeneration を比べ、新しい再チェックや dispose が割り込んだら中断する。
  private async recheckCurrent(reason: string): Promise<void> {
    if (!this.serviceActive) return;
    const generation = ++this.selfCheckGeneration;
    this.captureRequested = false;
    this.captureEpoch = undefined;
    ipcRenderer.send('live:audio:self-check', {
      audioInput: false,
      audioOutput: false,
      inputError: reason,
      outputError: reason,
    } satisfies AudioSelfCheck);
    if (!this.serviceActive || generation !== this.selfCheckGeneration) return;
    await this.resetAudioContexts();
    if (!this.serviceActive || generation !== this.selfCheckGeneration) return;
    await this.runSelfCheck(generation);
  }

  // 【補足】出力（AudioContext の有無）と、マイク権限があれば入力（audioinput デバイスの有無）を確認する。
  // 実際にマイクを開くわけではなく、存在確認のみ。
  private async runSelfCheck(generation: number): Promise<void> {
    const result: AudioSelfCheck = {
      audioInput: false,
      audioOutput: false,
    };
    try {
      await this.checkOutput();
      result.audioOutput = true;
    } catch (error) {
      result.outputError = errorCode(error);
    }

    if (this.microphoneAllowed) {
      try {
        await this.checkInput();
        result.audioInput = true;
      } catch (error) {
        result.inputError = errorCode(error);
      }
    }
    if (this.serviceActive && generation === this.selfCheckGeneration) {
      ipcRenderer.send('live:audio:self-check', result);
    }
  }

  // 【補足】メインからの 'live:audio:set-capture' で呼ばれ、録音の開始/停止・ミュートを切り替える。
  // 成功すると src/preload/index.ts が 'live:audio:capture-ready' を、失敗すると 'live:audio:capture-error' を送る。
  setCapture(enabled: boolean, muted: boolean, epoch?: number): Promise<void> {
    return this.lifecycle.runIfCurrent(() =>
      this.setCaptureCurrent(enabled, muted, epoch),
    );
  }

  private async setCaptureCurrent(
    enabled: boolean,
    muted: boolean,
    epoch?: number,
  ): Promise<void> {
    if (enabled && !this.serviceActive)
      throw new Error('audio_service_inactive');
    if (
      enabled &&
      (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 0)
    ) {
      throw new Error('audio_epoch_unavailable');
    }
    // 【補足】録音有効時はエポック必須（非負の安全な整数）。エポックが変わったら（新しい会話等）、
    // 既存キャプチャを止めて作り直し、古いエポックのグラフからの送信が混ざらないようにする。
    // 無効化またはミュート時は入力レベル表示を 0 にしてキャプチャを完全停止する（マイク使用表示も消える）。
    const epochChanged = this.captureEpoch !== epoch;
    this.captureRequested = enabled;
    this.inputMuted = muted;
    this.captureEpoch = epoch;
    if (epochChanged) this.firstCaptureFrameEpoch = undefined;
    if (!enabled || muted) {
      this.onInputLevel(0);
      await this.stopCapture();
      if (enabled) {
        this.onDiagnostic('capture_ready', {
          epoch,
          muted,
          capturing: false,
        });
      }
      return;
    }
    if (epochChanged && this.captureContext) await this.stopCapture();
    await this.startCapture();
    this.onDiagnostic('capture_ready', {
      epoch,
      muted,
      capturing: this.captureStream !== undefined,
      contextState: this.captureContext?.state,
      contextSampleRate: this.captureContext?.sampleRate,
      inputSampleRate: this.captureStream?.getAudioTracks()[0]?.getSettings()
        .sampleRate,
    });
  }

  // 【補足】スピーカーミュート。ミュート時は再生中・予約済みの音声もすべて破棄する。
  setOutputMuted(muted: boolean): void {
    this.outputMuted = muted;
    if (muted) this.clearOutput();
  }

  // 【補足】デーモンが応答音声の終端マーカー（outputAudioEndMarkerV1）に対応しているかを
  // src/main/index.ts の syncOutputAudioEndMarkerMode() が通知してくる。モードが変わったら出力をリセットする。
  // 有効時はリサンプラーで連続変換＋終端で完了判定、無効時はフレームごとに 24kHz の AudioBuffer を再生する。
  setOutputEndMarkerMode(enabled: boolean): void {
    const next = enabled === true;
    if (next === this.outputEndMarkerMode) return;
    this.outputEndMarkerMode = next;
    this.outputPlayback.setEndMarkerRequired(next);
    this.clearOutput();
    this.onDiagnostic('output_end_marker_mode_changed', { enabled: next });
  }

  // 【補足】応答音声フレーム（PCM16 リトルエンディアン）の再生要求。'live:audio:play' から呼ばれる。
  // サービス停止中・ミュート中・空や奇数バイト（16bit で割り切れない）・不正な識別子のフレームは診断を残して捨てる。
  // 呼び出し時点の outputGeneration を捕捉してキューに積み、実行時に clearOutput() 済みなら破棄する。
  play(frame: Uint8Array, identity: PlaybackIdentity): Promise<void> {
    if (
      !this.serviceActive ||
      this.outputMuted ||
      frame.byteLength === 0 ||
      frame.byteLength % 2 !== 0 ||
      !Number.isSafeInteger(identity.epoch) ||
      identity.epoch < 0 ||
      !Number.isSafeInteger(identity.outputId) ||
      identity.outputId < 0
    ) {
      this.onDiagnostic('output_frame_skipped', {
        bytes: frame.byteLength,
        serviceActive: this.serviceActive,
        outputMuted: this.outputMuted,
        epoch: identity.epoch,
        outputId: identity.outputId,
      });
      return Promise.resolve();
    }
    const playbackIdentity = { ...identity };
    const generation = this.outputGeneration;
    return this.enqueueOutput(() =>
      this.playCurrent(frame, playbackIdentity, generation),
    );
  }

  // 【補足】応答音声の終端マーカー（'live:audio:output-finished'）の処理。終端マーカーモード時のみ有効。
  // 1. その応答のリサンプラーに残っている末尾サンプル（tail）を吐き出して再生予約する
  // 2. OutputPlaybackTracker.finish() で終端受信を記録し、全フレーム再生済みなら完了を通知する
  // play() と同じ outputQueue で直列化されるので、先に届いたフレームの処理より後に実行される。
  finishOutputAudio(identity: PlaybackIdentity): Promise<void> {
    const playbackIdentity = { ...identity };
    const generation = this.outputGeneration;
    return this.enqueueOutput(() => {
      if (
        !this.outputEndMarkerMode ||
        generation !== this.outputGeneration ||
        !Number.isSafeInteger(playbackIdentity.epoch) ||
        playbackIdentity.epoch < 0 ||
        !Number.isSafeInteger(playbackIdentity.outputId) ||
        playbackIdentity.outputId < 0
      ) {
        this.onDiagnostic('output_finish_skipped', {
          epoch: playbackIdentity.epoch,
          outputId: playbackIdentity.outputId,
          generation,
          currentGeneration: this.outputGeneration,
          markerMode: this.outputEndMarkerMode,
        });
        return;
      }
      const key = this.outputKey(playbackIdentity);
      const resampler = this.outputResamplers.get(key);
      try {
        if (resampler && this.outputContext) {
          this.outputResamplers.delete(key);
          const tail = resampler.finish();
          if (tail.length > 0) {
            const admission = this.outputPlayback.beginFrame(playbackIdentity);
            if (admission) {
              this.scheduleOutput(
                this.outputContext,
                tail,
                this.outputContext.sampleRate,
                admission,
                generation,
                { bytes: 0, tail: true },
              );
            }
          }
        }
      } catch (error) {
        this.clearOutput();
        throw error;
      }
      const transition = this.outputPlayback.finish(playbackIdentity);
      if (!transition.accepted) {
        this.onDiagnostic('output_finish_stale', {
          epoch: playbackIdentity.epoch,
          outputId: playbackIdentity.outputId,
          generation,
        });
        return;
      }
      this.onDiagnostic('output_finish_received', {
        epoch: playbackIdentity.epoch,
        outputId: playbackIdentity.outputId,
        generation,
        activeSources: this.outputSources.size,
      });
      if (transition.completed) {
        this.onPlaybackCompleted(transition.completed);
      }
    });
  }

  // 【補足】出力処理を順番に実行するための Promise チェーン。前の失敗はチェーン継続のため握りつぶすが、
  // 戻り値 result は呼び出し元（src/preload/index.ts の .catch）にエラーを伝える。
  private enqueueOutput(operation: () => Promise<void> | void): Promise<void> {
    const result = this.outputQueue.catch(() => undefined).then(operation);
    this.outputQueue = result.catch(() => undefined);
    return result;
  }

  // 【補足】キューから実行される 1 フレーム分の再生処理。手順:
  // 1. 世代・状態チェック（AudioContext 準備の await 前後で 2 回）
  // 2. OutputPlaybackTracker.beginFrame() で受付判定（完了済み応答の遅延フレームは拒否）
  // 3. Int16 → Float32（-1.0〜1.0）へ変換しつつ、診断用に peak / RMS / ゼロ交差数を計算
  // 4. 終端マーカーモードならリサンプラーで出力デバイスのレートへ変換
  // 5. scheduleOutput() で AudioBufferSourceNode を作り再生予約
  private async playCurrent(
    frame: Uint8Array,
    playbackIdentity: PlaybackIdentity,
    generation: number,
  ): Promise<void> {
    if (
      generation !== this.outputGeneration ||
      !this.serviceActive ||
      this.outputMuted
    ) {
      this.onDiagnostic('output_frame_stale', {
        bytes: frame.byteLength,
        generation,
        currentGeneration: this.outputGeneration,
        outputMuted: this.outputMuted,
      });
      return;
    }
    try {
      const context = await this.ensureOutputContext();
      if (
        generation !== this.outputGeneration ||
        !this.serviceActive ||
        this.outputMuted
      ) {
        this.onDiagnostic('output_frame_stale', {
          bytes: frame.byteLength,
          generation,
          currentGeneration: this.outputGeneration,
          outputMuted: this.outputMuted,
        });
        return;
      }

      const admission = this.outputPlayback.beginFrame(playbackIdentity);
      if (!admission) {
        this.onDiagnostic('output_frame_identity_skipped', {
          epoch: playbackIdentity.epoch,
          outputId: playbackIdentity.outputId,
          generation,
        });
        return;
      }
      const samples = frame.byteLength / 2;
      const channel = new Float32Array(samples);
      const view = new DataView(
        frame.buffer,
        frame.byteOffset,
        frame.byteLength,
      );
      let peak = 0;
      let sumSquares = 0;
      let zeroCrossings = 0;
      let previous = 0;
      for (let index = 0; index < samples; index += 1) {
        const sample = view.getInt16(index * 2, true) / 0x8000;
        channel[index] = sample;
        peak = Math.max(peak, Math.abs(sample));
        sumSquares += sample * sample;
        if (
          index > 0 &&
          ((previous < 0 && sample >= 0) || (previous >= 0 && sample < 0))
        ) {
          zeroCrossings += 1;
        }
        previous = sample;
      }
      let outputSamples: Float32Array = channel;
      let sampleRate = OUTPUT_SAMPLE_RATE;
      // Legacy peers cannot mark the end, so retain their per-frame drain path.
      // 旧来の相手（デーモン）は終端をマークできないため、フレームごとに出し切る従来の経路を残す。
      // 【補足】非マーカーモードでは 24kHz の AudioBuffer をそのまま作り、ブラウザ側に変換を任せる。
      if (this.outputEndMarkerMode) {
        const key = this.outputKey(playbackIdentity);
        let resampler = this.outputResamplers.get(key);
        if (!resampler) {
          resampler = new StreamingOutputResampler(
            OUTPUT_SAMPLE_RATE,
            context.sampleRate,
          );
          this.outputResamplers.set(key, resampler);
        }
        outputSamples = resampler.push(channel);
        sampleRate = context.sampleRate;
      }
      this.scheduleOutput(
        context,
        outputSamples,
        sampleRate,
        admission,
        generation,
        {
          bytes: frame.byteLength,
          rms: Math.sqrt(sumSquares / samples),
          peak,
          zeroCrossings,
        },
      );
    } catch (error) {
      // 【補足】途中で clearOutput() された（世代が変わった）ための失敗なら無視。それ以外は出力を破棄して投げ直す。
      if (generation !== this.outputGeneration) {
        this.onDiagnostic('output_frame_stale', {
          bytes: frame.byteLength,
          generation,
          currentGeneration: this.outputGeneration,
          outputMuted: this.outputMuted,
        });
        return;
      }
      this.clearOutput();
      throw error;
    }
  }

  private outputKey(identity: PlaybackIdentity): string {
    return `${identity.epoch}:${identity.outputId}`;
  }

  // 【補足】サンプル列を AudioBuffer に詰め、outputCursor の直後に隙間なく再生予約する。
  // サンプルが 0 個（リサンプラーがまだ出力を確定できない等）なら、フレームの受付だけ終わらせる。
  // 応答の最初のフレームなら onPlaybackStarted、ノード再生終了で応答全体が終われば onPlaybackCompleted を呼ぶ。
  private scheduleOutput(
    context: AudioContext,
    samples: Float32Array,
    sampleRate: number,
    admission: OutputFrameAdmission,
    generation: number,
    details: AudioDiagnosticDetails,
  ): void {
    const capturedOutput = admission.output;
    const playbackIdentity = capturedOutput.identity;
    if (samples.length === 0) {
      this.outputPlayback.endFrame(capturedOutput);
      if (admission.playbackStarted) {
        this.onPlaybackStarted(playbackIdentity);
      }
      return;
    }
    const audioBuffer = context.createBuffer(1, samples.length, sampleRate);
    audioBuffer.getChannelData(0).set(samples);
    const schedule = scheduleOutputFrame(
      context.currentTime,
      this.outputCursor,
      audioBuffer.duration,
      this.outputEndMarkerMode ? context.sampleRate : undefined,
    );
    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(context.destination);
    source.onended = () => {
      this.outputSources.delete(source);
      source.disconnect();
      const transition = this.outputPlayback.endFrame(capturedOutput);
      this.onDiagnostic('output_source_ended', {
        generation,
        currentGeneration: this.outputGeneration,
        remainingSources: this.outputSources.size,
      });
      if (transition.completed) {
        this.onPlaybackCompleted(transition.completed);
      }
    };
    this.outputSources.add(source);
    source.start(schedule.startAt);
    this.outputCursor = schedule.endAt;
    if (admission.playbackStarted) {
      this.onPlaybackStarted(playbackIdentity);
    }
    this.onDiagnostic('output_frame_scheduled', {
      ...details,
      epoch: playbackIdentity.epoch,
      outputId: playbackIdentity.outputId,
      generation,
      contextState: context.state,
      contextTime: context.currentTime,
      startAt: schedule.startAt,
      endAt: schedule.endAt,
      queuedSeconds: Math.max(0, schedule.endAt - context.currentTime),
      activeSources: this.outputSources.size,
      contextSampleRate: context.sampleRate,
      inputSampleRate: OUTPUT_SAMPLE_RATE,
      sourceSampleRate: sampleRate,
    });
  }

  // 【補足】出力を即座に全停止して状態を破棄する（割り込み・ミュート・エラー時）。世代を進めることで
  // キュー内の未実行フレームも実行時に破棄される。AudioContext も閉じ、次回再生時に作り直す。
  // メインからの 'live:audio:clear'（ユーザーの割り込み発話など）でも呼ばれる。
  clearOutput(): void {
    this.onDiagnostic('output_clear', {
      generation: this.outputGeneration,
      activeSources: this.outputSources.size,
      contextState: this.outputContext?.state,
      contextTime: this.outputContext?.currentTime,
      outputCursor: this.outputCursor,
    });
    this.outputGeneration += 1;
    this.outputPlayback.clear();
    this.outputResamplers.clear();
    for (const source of this.outputSources) {
      try {
        source.stop();
      } catch {
        // A source that ended between iteration and stop is already clear.
        // 反復中から stop までの間に再生が終わったソースは、すでに片付いているので無視してよい。
      }
    }
    this.outputSources.clear();
    const context = this.outputContext;
    this.outputContext = undefined;
    this.outputCursor = 0;
    void context?.close().catch(() => undefined);
  }

  // 【補足】サービス停止（'live:audio:deactivate' やウィンドウ破棄時）。状態フラグの解除と出力停止は
  // 同期的に即実行し、キャプチャの close と AudioContext のリセットは HostAudioLifecycle のキュー最後で待つ。
  dispose(): Promise<void> {
    let captureClose = Promise.resolve();
    return this.lifecycle.deactivate(
      () => {
        this.serviceActive = false;
        this.selfCheckGeneration += 1;
        this.clearOutput();
        this.captureRequested = false;
        this.captureEpoch = undefined;
        this.microphoneAllowed = false;
        captureClose = this.stopCapture();
        if (this.mediaDeviceListenerInstalled) {
          navigator.mediaDevices.removeEventListener(
            'devicechange',
            this.handleDeviceChange,
          );
          this.mediaDeviceListenerInstalled = false;
        }
      },
      async () => {
        await captureClose;
        await this.resetAudioContexts();
      },
    );
  }

  private async checkInput(): Promise<void> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (!hasAudioInputDevice(devices)) {
      throw new Error('audio_input_unavailable');
    }
  }

  private async checkOutput(): Promise<void> {
    if (typeof AudioContext === 'undefined')
      throw new Error('audio_output_unavailable');
  }

  private async ensureOutputContext(): Promise<AudioContext> {
    const created = this.outputContext === undefined;
    const context =
      this.outputContext ??
      new AudioContext({
        // Keep the device clock; changing it can disrupt other apps' audio.
        // デバイスのクロック（サンプルレート）はそのまま使う。変更すると他アプリの音声を乱すおそれがある。
        // 【補足】そのため sampleRate を 24kHz に指定せず、必要ならリサンプラーで変換している。
        latencyHint: 'interactive',
      });
    this.outputContext = context;
    if (context.state === 'suspended') await context.resume();
    if (context.state !== 'running')
      throw new Error('audio_output_unavailable');
    if (created) {
      this.onDiagnostic('output_context_ready', {
        sourceSampleRate: OUTPUT_SAMPLE_RATE,
        contextSampleRate: context.sampleRate,
        resampling: context.sampleRate !== OUTPUT_SAMPLE_RATE,
        contextState: context.state,
      });
    }
    return context;
  }

  // 【補足】マイクキャプチャの開始。手順:
  // 1. マイクの MediaStream を開く（openInputStream）
  // 2. AudioContext を作り、AudioWorklet モジュール（audio-input-worklet.js、renderer と同じディレクトリに配置）を読み込む
  // 3. マイク → Worklet（'qwen-pcm16-input'）→ MediaStreamDestination をつなぐ
  // 4. Worklet から port.postMessage で届く { level, pcm16 } を受け、入力レベルを UI へ、PCM を
  //    'live:audio:input'（エポック付き）でメインへ送る
  // 各 await の後で世代・要求状態・エポックを再確認し、途中で停止や変更があればストリームを閉じて中断する。
  private async startCapture(): Promise<void> {
    const epoch = this.captureEpoch;
    if (
      this.captureContext ||
      !this.captureRequested ||
      this.inputMuted ||
      epoch === undefined
    )
      return;
    const generation = ++this.captureGeneration;
    const stream = await this.openInputStream();
    if (
      generation !== this.captureGeneration ||
      !this.captureRequested ||
      this.inputMuted ||
      this.captureEpoch !== epoch
    ) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    const context = new AudioContext({ latencyHint: 'interactive' });
    try {
      await context.audioWorklet.addModule(
        new URL('./audio-input-worklet.js', window.location.href).href,
      );
      if (
        generation !== this.captureGeneration ||
        !this.captureRequested ||
        this.inputMuted ||
        this.captureEpoch !== epoch
      ) {
        for (const track of stream.getTracks()) track.stop();
        await context.close();
        return;
      }
      const source = context.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(context, 'qwen-pcm16-input', {
        channelCount: 1,
        channelCountMode: 'explicit',
        outputChannelCount: [1],
      });
      const destination = context.createMediaStreamDestination();
      destination.channelCount = 1;
      source.connect(worklet);
      worklet.connect(destination);
      worklet.port.onmessage = (
        event: MessageEvent<{ level: number; pcm16: ArrayBuffer }>,
      ) => {
        if (
          !this.serviceActive ||
          !this.captureRequested ||
          this.inputMuted ||
          this.captureContext !== context ||
          this.captureNode !== worklet ||
          this.captureEpoch !== epoch
        ) {
          return;
        }
        const { level, pcm16 } = event.data;
        this.onInputLevel(level);
        if (pcm16.byteLength > 0) {
          ipcRenderer.send('live:audio:input', {
            epoch,
            pcm16: new Uint8Array(pcm16),
          });
          if (this.firstCaptureFrameEpoch !== epoch) {
            this.firstCaptureFrameEpoch = epoch;
            this.onDiagnostic('capture_first_frame', {
              epoch,
              bytes: pcm16.byteLength,
              contextState: context.state,
            });
          }
        }
      };
      this.captureStream = stream;
      this.captureOutputStream = destination.stream;
      this.captureSource = source;
      this.captureContext = context;
      this.captureNode = worklet;
      this.monitorInputTracks(stream, generation);
      if (context.state === 'suspended') await context.resume();
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  // 【補足】キャプチャ停止。世代を進めて進行中の startCapture/refreshCaptureInput を無効化し、
  // フィールドを先にクリアしてからノード切断・トラック停止・AudioContext の close を行う。
  private async stopCapture(): Promise<void> {
    this.captureGeneration += 1;
    this.firstCaptureFrameEpoch = undefined;
    const source = this.captureSource;
    const node = this.captureNode;
    const stream = this.captureStream;
    const outputStream = this.captureOutputStream;
    const context = this.captureContext;
    this.captureSource = undefined;
    this.captureNode = undefined;
    this.captureStream = undefined;
    this.captureOutputStream = undefined;
    this.captureContext = undefined;
    source?.disconnect();
    node?.disconnect();
    for (const track of stream?.getTracks() ?? []) track.stop();
    for (const track of outputStream?.getTracks() ?? []) track.stop();
    await context?.close().catch(() => undefined);
  }

  // 【補足】録音中にマイクだけを差し替える（デバイス変更・マイク選択変更時）。AudioContext と Worklet は
  // そのまま再利用し、新しいソースを接続してから古いソースを切断するので、送信が途切れにくい。
  private async refreshCaptureInput(): Promise<void> {
    const context = this.captureContext;
    const worklet = this.captureNode;
    if (!context || !worklet || !this.captureRequested || this.inputMuted)
      return;
    const generation = ++this.captureGeneration;
    const stream = await this.openInputStream();
    if (
      generation !== this.captureGeneration ||
      !this.captureRequested ||
      this.inputMuted ||
      context !== this.captureContext ||
      worklet !== this.captureNode
    ) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const source = context.createMediaStreamSource(stream);
    source.connect(worklet);
    this.monitorInputTracks(stream, generation);
    const previousSource = this.captureSource;
    const previousStream = this.captureStream;
    this.captureSource = source;
    this.captureStream = stream;
    previousSource?.disconnect();
    for (const track of previousStream?.getTracks() ?? []) track.stop();
  }

  // 【補足】マイクのトラックが終了（デバイス取り外し・OS 側で無効化など）したら、そのキャプチャ世代が
  // まだ現役の場合に限り自己診断をやり直す。
  private monitorInputTracks(stream: MediaStream, generation: number): void {
    for (const track of stream.getAudioTracks()) {
      const handleUnavailable = (): void => {
        if (generation === this.captureGeneration) {
          void this.recheck('audio_input_track_unavailable');
        }
      };
      track.addEventListener('ended', handleUnavailable, { once: true });
    }
  }

  private reportCaptureError(): void {
    ipcRenderer.send('live:audio:capture-error', {
      code: 'audio_input_unavailable',
    });
  }

  private selectedInputDeviceId(): string | undefined {
    const selected = localStorage
      .getItem(MICROPHONE_DEVICE_STORAGE_KEY)
      ?.trim();
    return selected || undefined;
  }

  // 【補足】マイクストリームを開く。段階的フォールバック:
  // 1. 保存済みデバイスを exact 指定で開く（そのデバイスが無い/条件不一致なら次へ、それ以外のエラーは投げる）
  // 2. 既定デバイスで開く
  // 3. 既定で NotSupportedError の場合のみ、列挙で見つけた最初の実デバイスを明示指定して開く
  private async openInputStream(): Promise<MediaStream> {
    const selectedDeviceId = this.selectedInputDeviceId();
    if (selectedDeviceId) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: audioInputConstraints(selectedDeviceId),
          video: false,
        });
      } catch (error) {
        if (!isUnavailableDevicePreference(error)) throw error;
      }
    }
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: audioInputConstraints(),
        video: false,
      });
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== 'NotSupportedError'
      ) {
        throw error;
      }
      const fallback = (await navigator.mediaDevices.enumerateDevices()).find(
        (device) =>
          device.kind === 'audioinput' &&
          device.deviceId.length > 0 &&
          device.deviceId !== 'default',
      );
      if (!fallback) throw error;
      return navigator.mediaDevices.getUserMedia({
        audio: audioInputConstraints(fallback.deviceId),
        video: false,
      });
    }
  }

  // 【補足】出力・キャプチャの両方の AudioContext を閉じる（再チェック時と dispose 時）。
  private async resetAudioContexts(): Promise<void> {
    this.clearOutput();
    await this.stopCapture();
    const outputContext = this.outputContext;
    this.outputContext = undefined;
    this.outputCursor = 0;
    await outputContext?.close().catch(() => undefined);
  }

  private installMediaDeviceListener(): void {
    if (this.mediaDeviceListenerInstalled) return;
    navigator.mediaDevices.addEventListener(
      'devicechange',
      this.handleDeviceChange,
    );
    this.mediaDeviceListenerInstalled = true;
  }
}
