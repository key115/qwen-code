/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from '../utils/random-uuid.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useDaemonAvailabilityController } from '../daemon/availability-context.js';
import type { DaemonLiveStatus } from '@qwen-code/sdk';
import {
  describeMicError,
  floatToPcm16,
  MICROPHONE_CONSTRAINTS,
  toVoiceWebSocketUrl,
  voiceWebSocketProtocols,
} from '../voice/capture-utils';
import { LIVE_OUTPUT_SAMPLE_RATE, PcmPlayer } from './pcm-player';
import {
  canShareScreen,
  startScreenShare,
  type LiveScreenShareHandle,
} from './screen-share';
import { sampleScreen } from './screen-feed-sampler';
// Emitted as a same-origin asset by the app build, which the Web Shell CSP
// (`script-src 'self'`) lets `audioWorklet.addModule()` load.
// アプリのビルドで同一オリジンのアセットとして出力される。Web Shell の CSP（`script-src 'self'`）は
// これなら `audioWorklet.addModule()` での読み込みを許可する。
// 【補足】`?url` は Vite の機能で、ファイル内容ではなく「配信される URL 文字列」を import する。
import captureWorkletUrl from './capture-worklet.js?url';

/**
 * Makes this page the Live Voice audio endpoint: it holds the daemon's single
 * Host lease over WS `/live/web`, streams the microphone up and plays the
 * model's speech. The call itself is still driven through `/live/*` (start,
 * stop, mute); this hook only moves audio and mirrors the pushed status.
 *
 * 日本語
 * このページを Live Voice の音声エンドポイントにする。WebSocket `/live/web` 上でデーモンの唯一の
 * ホスト貸与権（Host lease）を保持し、マイク音声を上り送信し、モデルの発話を再生する。
 * 通話そのもの（開始・終了・ミュート）は引き続き `/live/*` の HTTP API で操作する。
 * このフックは音声を運び、プッシュされた状態を写し取るだけ。
 *
 * 【補足】このファイルの役割: 呼び出し元は live/useLiveVoice.ts（onStatus でプッシュ状態を受け取る）。
 * 大まかな流れ（connect()）:
 * 1. ユーザー操作の中で AudioContext（取り込み用 16kHz・再生用 24kHz）を同期的に作る。
 * 2. マイク許可を得て、AudioWorklet（capture-worklet.js）か、使えなければ ScriptProcessorNode で取り込む。
 * 3. WebSocket を開き host.hello を送ってホスト登録。以後のメッセージ:
 *    - バイナリ: モデル音声（先頭 16 バイトがヘッダー、先頭 8 バイトが epoch）→ PcmPlayer で再生
 *    - JSON: host.welcome / host.state（通話状態）、host.ping、host.clear_output（割り込み）、
 *      host.capture_visual（画面キャプチャ要求）、host.screen_feed_state（画面フィード）
 * 4. マイクのフレームは [epoch 8 バイト + PCM16] のバイナリで送る。
 * epoch は通話ごとの番号で、別の通話の音声が混ざらないようにするための識別子。
 */
export const LIVE_WEB_HOST_PATH = '/live/web';
const LIVE_HOST_PROTOCOL_VERSION = 9;
const LIVE_WEB_HOST_BUNDLE_ID = 'com.alibaba.qwen-code.web-shell';
const LIVE_INPUT_SAMPLE_RATE = 16_000;
// 64 ms per frame. Dictation uses 4096 (256 ms), which is fine for a
// transcript but far too laggy for a conversation.
// 1 フレーム 64ms（16kHz で 1024 サンプル）。音声入力（dictation）は 4096（256ms）を使っており、
// 書き起こしには十分だが、会話には遅延が大きすぎる。
const LIVE_INPUT_FRAME_SIZE = 1024;
// 【補足】送信フレーム先頭の epoch（64bit 整数）のバイト数と、受信音声フレームのヘッダーのバイト数。
const INPUT_EPOCH_BYTES = 8;
const OUTPUT_HEADER_BYTES = 16;
// Skip microphone frames rather than queue them behind a stalled socket: late
// audio is worse than missing audio in a live call.
// ソケットが詰まっているときは、マイクのフレームを後ろに並べるのではなく捨てる。
// リアルタイム通話では、遅れて届く音声は欠けた音声より悪いため。
// 【補足】WebSocket.bufferedAmount（未送信バイト数）がこの値を超えたら送信をスキップする。
const MAX_SOCKET_BUFFERED_BYTES = 256 * 1024;
// `bufferedAmount` hovering around the limit would flip the dropping flag on
// every 64 ms frame. Reported state holds for this long after the last frame
// actually dropped, so it changes a couple of times a second at most.
// `bufferedAmount` が上限付近をうろつくと、64ms のフレームごとに破棄フラグが反転してしまう。
// 報告する状態は最後に実際に破棄した時点からこの時間だけ保持するので、変化は多くても毎秒 2 回程度に収まる。
const DROPPING_HOLD_MS = 500;
// The daemon fails a call that receives audio before its realtime session is
// open, so nothing is sent while the call is still `starting`.
// リアルタイムセッションが開く前に音声を受け取ると、デーモンはその通話を失敗させる。
// そのため通話がまだ `starting` の間は何も送らない。この集合に含まれる状態のときだけ音声・画面を送る。
const STREAMING_STATES: ReadonlySet<DaemonLiveStatus['state']> = new Set([
  'listening',
  'thinking',
  'speaking',
]);

/**
 * What the capture callback last saw. `at` is the `performance.now()` of that
 * frame: a meter that only kept the level would go on showing the last value
 * after the callback stops firing (a suspended AudioContext, a device change),
 * which is exactly when it is being looked at.
 *
 * 日本語
 * 取り込みコールバックが最後に見た値。`at` はそのフレームの `performance.now()`。
 * レベルだけを保持するメーターだと、コールバックが止まった後（AudioContext の一時停止やデバイス変更）も
 * 最後の値を表示し続けてしまう。まさにそういうときこそ利用者がメーターを見ているのに。
 */
export interface LiveInputLevel {
  /** RMS of the frame, 0..1. Zero while input is muted. （フレームの RMS、0〜1。入力ミュート中は 0） */
  level: number;
  at: number;
  /**
   * The call is running but frames are not being sent: the socket is backed
   * up. The microphone is fine and the daemon is still not hearing it. Held
   * for a moment after the last dropped frame, so it does not flicker.
   *
   * 日本語
   * 通話は動いているがフレームが送られていない状態（ソケットが詰まっている）。マイクは正常なのに、
   * デーモンには聞こえていない。ちらつかないよう、最後にフレームを破棄してからしばらく保持する。
   */
  dropping: boolean;
}

const SILENT_INPUT: LiveInputLevel = { level: 0, at: 0, dropping: false };

const CAPTURE_WORKLET_PROCESSOR = 'qwen-live-capture';

/**
 * `worklet`: microphone frames are produced, converted and measured on the
 * audio rendering thread. `script-processor`: the deprecated main-thread
 * node, kept as the fallback for wherever the worklet module cannot be
 * loaded — a browser without AudioWorklet, or an embedding whose library build
 * inlines the module as a `data:` URL the CSP refuses.
 *
 * 日本語
 * `worklet`: マイクのフレームをオーディオのレンダリングスレッド上で生成・変換・計測する。
 * `script-processor`: 非推奨のメインスレッド上のノード。worklet モジュールを読み込めない環境
 * （AudioWorklet の無いブラウザや、ライブラリビルドがモジュールを CSP に拒否される `data:` URL として
 * 埋め込んでしまう組み込み環境）向けのフォールバックとして残している。
 */
export type LiveCaptureMode = 'worklet' | 'script-processor';

// 【補足】ブラウザホストの接続段階: 未接続 → 接続中 → 接続済み、または エラー。
export type LiveBrowserHostPhase =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'error';

// 【補足】接続が閉じた理由。括弧内の数字は WebSocket のクローズコード（4000 番台はアプリ独自の定義）。
// 'microphone' はマイク取得失敗、'lost' はその他の切断。
export type LiveBrowserHostCloseReason =
  /** Another Host holds the lease (4009). `connect({ takeover })` may help. （別のホストが貸与権を持っている。`connect({ takeover })` で奪い取れる場合がある） */
  | 'occupied'
  /** A native Host took over (4010). （ネイティブホストに引き継がれた） */
  | 'superseded-native'
  /** Another Web Shell tab took over (4010). （別の Web Shell タブに引き継がれた） */
  | 'superseded-tab'
  /** Live Voice is off, or the workspace is not trusted (4003). （Live Voice が無効、またはワークスペースが信頼されていない） */
  | 'refused'
  | 'microphone'
  | 'lost';

export interface UseLiveBrowserHostOptions {
  baseUrl: string;
  token?: string;
  /** Status pushed by the daemon; fresher than polling `/live/status`. （デーモンがプッシュする状態。`/live/status` のポーリングより新しい） */
  onStatus?: (status: DaemonLiveStatus) => void;
}

export interface UseLiveBrowserHostResult {
  phase: LiveBrowserHostPhase;
  closeReason: LiveBrowserHostCloseReason | undefined;
  errorMessage: string | undefined;
  /** How the microphone is being captured; undefined until connected. （マイクの取り込み方式。接続するまでは undefined） */
  captureMode: LiveCaptureMode | undefined;
  /**
   * Most recent microphone frame, for a meter. A ref rather than state:
   * at 64 ms frames this changes ~16 times a second, and re-rendering the
   * dialog that often would steal the main thread from the very
   * ScriptProcessor callback that produces the audio.
   *
   * 日本語
   * メーター表示用の、最新のマイクフレームの情報。state ではなく ref にしている理由: 64ms フレームだと
   * 毎秒約 16 回変わるので、その頻度でダイアログを再描画すると、音声を生成している当の
   * ScriptProcessor コールバックからメインスレッドを奪ってしまうため。
   */
  inputLevel: RefObject<LiveInputLevel>;
  /** Must run inside a user gesture: it asks for the microphone. （マイク許可を求めるので、ユーザー操作の中で呼ぶこと） */
  connect: (options?: { takeover?: boolean }) => void;
  disconnect: () => void;
  /** What the model can see, and when it last looked. （モデルが見られる画面と、最後に見た時刻） */
  screenShare: LiveScreenShareState;
  /** Must run inside a user gesture: it asks which screen to share. （共有する画面を選ばせるので、ユーザー操作の中で呼ぶこと） */
  startSharingScreen: () => Promise<void>;
  stopSharingScreen: () => void;
  screenFeed: LiveScreenFeedState;
}

// 【補足】画面フィード（1 秒ごとの連続フレーム送信）の状態。supported はデーモンが screenFeedV1 に対応しているか。
// 単発の画面キャプチャ（host.capture_visual）とは別の仕組み。
export interface LiveScreenFeedState {
  supported: boolean;
  feedId?: string;
  phase: 'idle' | 'starting' | 'streaming' | 'stopped' | 'error';
  message?: string;
}

export interface LiveScreenShareState {
  /** False where `getDisplayMedia` is unavailable, so the share is never offered. （`getDisplayMedia` が使えない環境では false で、共有の選択肢を出さない） */
  supported: boolean;
  sharing: boolean;
  /** The track's own name for what is shared, e.g. a window title. （共有対象のトラック名。例: ウィンドウタイトル） */
  label: string | undefined;
  errorMessage: string | undefined;
  /** `performance.now()` of the last frame the model was given, for the UI. （モデルに最後にフレームを渡した時刻。UI 表示用） */
  lastLookAt: number | undefined;
  /** The model asked while nothing was shared, so the UI can offer to start. （何も共有していないときにモデルが画面を求めた。UI が共有開始を促せるようにする） */
  requestedWhileIdle: boolean;
}

// 【補足】接続中に確保したリソース一式。release() でまとめて解放する。
interface HostResources {
  ws?: WebSocket;
  stream?: MediaStream;
  capture?: AudioContext;
  playback?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  processor?: ScriptProcessorNode;
  worklet?: AudioWorkletNode;
  sink?: GainNode;
  player?: PcmPlayer;
}

// 【補足】WebSocket のクローズコード（と理由文字列）を UI 向けの切断理由に変換する。
function closeReasonFor(
  code: number,
  reason: string,
): LiveBrowserHostCloseReason {
  if (code === 4009) return 'occupied';
  if (code === 4010) {
    return /native/i.test(reason) ? 'superseded-native' : 'superseded-tab';
  }
  if (code === 4003) return 'refused';
  return 'lost';
}

function describeShareError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'NotAllowedError') {
    return 'Screen sharing was not allowed.';
  }
  return error instanceof Error && error.message
    ? error.message
    : 'The screen could not be captured.';
}

function randomNonce(): string {
  return randomUUID();
}

// 【補足】ref 群の役割（React の state と違い、変更しても再描画されない）:
// - generationRef: connect ごとの世代番号。古い接続のコールバックが後から動いても isCurrent() で無視する。
// - phaseRef / statusRef / epochRef: WebSocket コールバック内から最新値を読むための写し。
// - resourcesRef: 確保した音声・ソケット資源。
// - shareRef / shareGenerationRef: 画面共有ハンドルと、その世代番号（共有のやり直し検出用）。
// - feedRef / feedAttemptRef / feedSupportedRef: 画面フィードの現在の状態、同じ試行の重複防止キー、対応可否。
export function useLiveBrowserHost({
  baseUrl,
  token,
  onStatus,
}: UseLiveBrowserHostOptions): UseLiveBrowserHostResult {
  const [phase, setPhase] = useState<LiveBrowserHostPhase>('idle');
  const availability = useDaemonAvailabilityController();
  const [closeReason, setCloseReason] = useState<LiveBrowserHostCloseReason>();
  const [errorMessage, setErrorMessage] = useState<string>();
  const [captureMode, setCaptureMode] = useState<LiveCaptureMode>();
  const [screenShare, setScreenShare] = useState<LiveScreenShareState>(() => ({
    supported: canShareScreen(),
    sharing: false,
    label: undefined,
    errorMessage: undefined,
    lastLookAt: undefined,
    requestedWhileIdle: false,
  }));
  const [screenFeed, setScreenFeed] = useState<LiveScreenFeedState>({
    supported: false,
    phase: 'idle',
  });
  const feedSupportedRef = useRef(false);
  const feedAttemptRef = useRef<string | undefined>(undefined);
  const feedRef = useRef<
    { id: string; epoch: number; cancel?: () => void } | undefined
  >(undefined);
  const shareGenerationRef = useRef(0);
  const shareRef = useRef<LiveScreenShareHandle | undefined>(undefined);

  const phaseRef = useRef<LiveBrowserHostPhase>('idle');
  const generationRef = useRef(0);
  const resourcesRef = useRef<HostResources>({});
  const statusRef = useRef<DaemonLiveStatus | undefined>(undefined);
  const epochRef = useRef(0);
  const inputLevelRef = useRef<LiveInputLevel>(SILENT_INPUT);
  const droppingUntilRef = useRef(0);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const applyPhase = useCallback((next: LiveBrowserHostPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  // 【補足】画面フィードを止める。サンプラーを止め、デーモンにも host.screen_feed_stop を送る。
  const stopScreenFeed = useCallback(() => {
    const feed = feedRef.current;
    if (!feed) return;
    feed.cancel?.();
    feedRef.current = undefined;
    const ws = resourcesRef.current.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'host.screen_feed_stop',
          epoch: feed.epoch,
          feedId: feed.id,
        }),
      );
    }
    setScreenFeed((previous) => ({
      ...previous,
      phase: 'stopped',
      message: undefined,
    }));
  }, []);

  // 【補足】画面フィードの開始をデーモンに要求する。条件（デーモン対応・画面共有中・通話中・ソケット接続中）が
  // そろったときだけ送る。attempt（epoch と共有世代の組）が前回と同じなら二重に開始しない。
  // 実際のフレーム送信は、デーモンから host.screen_feed_state（starting/streaming）が返ってきてから始まる。
  const startScreenFeed = useCallback(() => {
    const ws = resourcesRef.current.ws;
    const status = statusRef.current;
    const attempt = `${epochRef.current}:${shareGenerationRef.current}`;
    if (
      !feedSupportedRef.current ||
      !shareRef.current ||
      !status ||
      !STREAMING_STATES.has(status.state) ||
      ws?.readyState !== WebSocket.OPEN ||
      feedAttemptRef.current === attempt
    )
      return;
    stopScreenFeed();
    feedAttemptRef.current = attempt;
    const feed = { id: randomNonce(), epoch: epochRef.current };
    feedRef.current = feed;
    setScreenFeed({ supported: true, phase: 'starting', feedId: feed.id });
    ws.send(
      JSON.stringify({
        type: 'host.screen_feed_start',
        epoch: feed.epoch,
        feedId: feed.id,
      }),
    );
  }, [stopScreenFeed]);

  const stopSharingScreen = useCallback(() => {
    shareGenerationRef.current += 1;
    stopScreenFeed();
    shareRef.current?.stop();
    shareRef.current = undefined;
    setScreenShare((previous) => ({
      ...previous,
      sharing: false,
      label: undefined,
      requestedWhileIdle: false,
    }));
  }, [stopScreenFeed]);

  // 【補足】画面共有を（やり直しも含め）開始する。共有世代を進めておき、await の後で世代が変わっていたら
  // 途中で別の操作が入ったとみなして結果を捨てる。
  const startSharingScreen = useCallback(async () => {
    const shareGeneration = ++shareGenerationRef.current;
    stopScreenFeed();
    shareRef.current?.stop();
    shareRef.current = undefined;
    setScreenShare((previous) => ({
      ...previous,
      sharing: false,
      label: undefined,
      errorMessage: undefined,
    }));
    let handle: LiveScreenShareHandle;
    try {
      handle = await startScreenShare(() => {
        if (shareGeneration !== shareGenerationRef.current) return;
        shareGenerationRef.current += 1;
        stopScreenFeed();
        // The user pressed the browser's own "Stop sharing".
        // ユーザーがブラウザ自身の「共有を停止」を押した。
        shareRef.current = undefined;
        setScreenShare((previous) => ({
          ...previous,
          sharing: false,
          label: undefined,
        }));
      });
    } catch (error) {
      if (shareGeneration !== shareGenerationRef.current) return;
      // A refused picker is a choice, not a failure worth reporting back.
      // 画面選択を拒否・キャンセルしたのはユーザーの選択であり、エラーとして報告すべき失敗ではない。
      const cancelled =
        error instanceof DOMException &&
        (error.name === 'NotAllowedError' || error.name === 'AbortError');
      setScreenShare((previous) => ({
        ...previous,
        sharing: false,
        label: undefined,
        errorMessage: cancelled ? undefined : describeShareError(error),
      }));
      return;
    }
    if (shareGeneration !== shareGenerationRef.current) {
      handle.stop();
      return;
    }
    shareRef.current = handle;
    setScreenShare((previous) => ({
      ...previous,
      sharing: true,
      label: handle.label,
      errorMessage: undefined,
      requestedWhileIdle: false,
    }));
    startScreenFeed();
  }, [stopScreenFeed, startScreenFeed]);

  // 【補足】接続で確保した全リソース（画面フィード、音声ノード、マイク、AudioContext、WebSocket、画面共有）を解放する。
  // ハンドラを null にしてから閉じることで、閉じる際のイベントが古い処理を動かさないようにしている。
  const release = useCallback(() => {
    shareGenerationRef.current += 1;
    stopScreenFeed();
    feedSupportedRef.current = false;
    feedAttemptRef.current = undefined;
    setScreenFeed({ supported: false, phase: 'idle' });
    const resources = resourcesRef.current;
    resourcesRef.current = {};
    if (resources.processor) resources.processor.onaudioprocess = null;
    resources.processor?.disconnect();
    if (resources.worklet) {
      resources.worklet.port.onmessage = null;
      resources.worklet.port.close();
      resources.worklet.disconnect();
    }
    resources.source?.disconnect();
    resources.sink?.disconnect();
    resources.stream?.getTracks().forEach((track) => track.stop());
    resources.player?.clear();
    void resources.capture?.close().catch(() => undefined);
    void resources.playback?.close().catch(() => undefined);
    const ws = resources.ws;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close(1000);
      }
    }
    statusRef.current = undefined;
    inputLevelRef.current = SILENT_INPUT;
    droppingUntilRef.current = 0;
    // The share exists to feed this Host; losing the Host ends it, so no page
    // keeps a screen open that nothing can look at.
    // 画面共有はこのホストにフレームを供給するためにある。ホストを失えば共有も終える。
    // 誰も見ていない画面を開いたままにするページを残さないため。
    shareRef.current?.stop();
    shareRef.current = undefined;
    setScreenShare((previous) => ({
      ...previous,
      sharing: false,
      label: undefined,
      lastLookAt: undefined,
      requestedWhileIdle: false,
    }));
  }, [stopScreenFeed]);

  // 【補足】接続を終了して最終状態（idle/error）と理由を設定する。generation が現在のものと一致するときだけ動く
  // （同じ接続の終了処理が二重に走ったり、古い接続のイベントで新しい接続を終わらせたりしないため）。
  const end = useCallback(
    (
      generation: number,
      next: LiveBrowserHostPhase,
      reason?: LiveBrowserHostCloseReason,
      message?: string,
    ) => {
      if (generationRef.current !== generation) return;
      generationRef.current += 1;
      release();
      setCaptureMode(undefined);
      setCloseReason(reason);
      setErrorMessage(message);
      applyPhase(next);
    },
    [applyPhase, release],
  );

  const disconnect = useCallback(() => {
    end(generationRef.current, 'idle');
  }, [end]);

  // 【補足】ブラウザをホストとして接続する。全体の流れはファイル冒頭の JSDoc を参照。
  // options.takeover が true なら、他のホストが持つ貸与権を奪い取るよう要求する。
  const connect = useCallback(
    (options: { takeover?: boolean } = {}) => {
      if (phaseRef.current === 'connecting' || phaseRef.current === 'connected')
        return;
      const generation = ++generationRef.current;
      const isCurrent = () => generationRef.current === generation;
      setCloseReason(undefined);
      setErrorMessage(undefined);
      applyPhase('connecting');
      try {
        availability?.assertAvailable();
      } catch (error) {
        end(
          generation,
          'error',
          'lost',
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        end(
          generation,
          'error',
          'microphone',
          window.isSecureContext
            ? 'Microphone capture is not supported in this browser.'
            : 'Microphone needs a secure context — open the Web Shell via localhost/127.0.0.1 or https.',
        );
        return;
      }

      // Both contexts are created synchronously, inside the user gesture that
      // called connect(); a context created later would start suspended.
      // 両方の AudioContext は、connect() を呼んだユーザー操作の中で同期的に作る。
      // 後から作ると（ブラウザの自動再生制限により）一時停止（suspended）状態で始まってしまうため。
      let capture: AudioContext;
      let playback: AudioContext;
      try {
        capture = new AudioContext({ sampleRate: LIVE_INPUT_SAMPLE_RATE });
        resourcesRef.current.capture = capture;
        playback = new AudioContext({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
        resourcesRef.current.playback = playback;
        if (capture.sampleRate !== LIVE_INPUT_SAMPLE_RATE) {
          throw new Error(
            `Browser audio rate ${capture.sampleRate} Hz is not the required ${LIVE_INPUT_SAMPLE_RATE} Hz.`,
          );
        }
      } catch (error) {
        end(
          generation,
          'error',
          'microphone',
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      void (async () => {
        const mic = navigator.mediaDevices.getUserMedia(MICROPHONE_CONSTRAINTS);
        let stream: MediaStream;
        try {
          [stream] = await Promise.all([
            mic,
            capture.state === 'suspended' ? capture.resume() : undefined,
            playback.state === 'suspended' ? playback.resume() : undefined,
          ]);
        } catch (error) {
          // A resume leg can reject after the microphone was already granted
          // but before the stream reached `resourcesRef`. `release()` cannot
          // stop tracks it never saw, so the abandoned stream must be stopped
          // here, however late it arrives.
          // resume の側が、マイク許可は既に得られたがストリームが `resourcesRef` に入る前に失敗することがある。
          // `release()` は見たことのないトラックを止められないので、放棄されたストリームは
          // どれだけ遅れて届いてもここで止めなければならない（止めないとマイク使用中表示が残る）。
          void mic.then(
            (abandoned) =>
              abandoned.getTracks().forEach((track) => track.stop()),
            () => undefined,
          );
          end(generation, 'error', 'microphone', describeMicError(error));
          return;
        }
        if (!isCurrent()) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        resourcesRef.current.stream = stream;

        const player = new PcmPlayer(playback);
        resourcesRef.current.player = player;
        const source = capture.createMediaStreamSource(stream);
        // Either capture node only runs while it feeds a destination. A muted
        // gain node keeps the microphone out of the speakers.
        // どちらの取り込みノードも、出力先（destination）につながっている間しか動かない。
        // 音量 0 の gain ノードを挟むことで、マイク音声がスピーカーから出ないようにする。
        const sink = capture.createGain();
        sink.gain.value = 0;
        Object.assign(resourcesRef.current, { source, sink });

        // Frames arrive from whichever capture node gets built below; the
        // socket they go to is opened after it.
        // フレームは下で作るどちらかの取り込みノードから届く。送り先のソケットはその後で開く。
        // 【補足】そのため最初は何もしない関数を入れておき、ソケット準備後に本物の処理に差し替える。
        let onFrame: (pcm: ArrayBuffer, level: number) => void = () => {};
        // addModule() is a network round trip, the only await between here and
        // the socket. Nothing is built or stored until it is back and this
        // connect is known to still be the current one: a node parked in
        // resourcesRef by an abandoned connect would belong to the next one.
        // addModule() はネットワーク往復を伴い、ここからソケットまでの間で唯一の await である。
        // 結果が返ってきて、この connect がまだ現在のものだと確認できるまでは何も作らず保存もしない。
        // 放棄された connect が resourcesRef に置いたノードは、次の connect のものとして扱われてしまうため。
        let workletLoaded = false;
        try {
          if (!capture.audioWorklet) throw new Error('AudioWorklet missing');
          await capture.audioWorklet.addModule(captureWorkletUrl);
          workletLoaded = true;
        } catch {
          // Falls back below.
          // 下のフォールバックに任せる。
        }
        if (!isCurrent()) return;

        let captureNode: AudioNode | undefined;
        if (workletLoaded) {
          try {
            const worklet = new AudioWorkletNode(
              capture,
              CAPTURE_WORKLET_PROCESSOR,
              {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                channelCount: 1,
                channelCountMode: 'explicit',
                processorOptions: { frameSize: LIVE_INPUT_FRAME_SIZE },
              },
            );
            worklet.port.onmessage = (
              event: MessageEvent<{ pcm: ArrayBuffer; level: number }>,
            ) => onFrame(event.data.pcm, event.data.level);
            resourcesRef.current.worklet = worklet;
            captureNode = worklet;
          } catch {
            // Falls back below.
            // 下のフォールバックに任せる。
          }
        }
        if (!captureNode) {
          // ScriptProcessorNode is deprecated and runs on the main thread, but
          // it needs no module load: the Web Shell CSP has no `blob:` or
          // `data:` in `script-src`, and a library build hands the worklet
          // over as exactly such a URL. Dictation makes the same choice.
          // ScriptProcessorNode は非推奨でメインスレッド上で動くが、モジュールの読み込みが不要という利点がある。
          // Web Shell の CSP の `script-src` には `blob:` も `data:` も無く、ライブラリビルドは worklet を
          // まさにそうした URL として渡してくる。音声入力（dictation）も同じ選択をしている。
          const processor = capture.createScriptProcessor(
            LIVE_INPUT_FRAME_SIZE,
            1,
            1,
          );
          processor.onaudioprocess = (event: AudioProcessingEvent) => {
            const { pcm, level } = floatToPcm16(
              event.inputBuffer.getChannelData(0),
            );
            onFrame(pcm, level);
          };
          resourcesRef.current.processor = processor;
          captureNode = processor;
        }
        setCaptureMode(
          resourcesRef.current.worklet ? 'worklet' : 'script-processor',
        );

        // Only now, with a working microphone, take the Host lease.
        // マイクが動くと分かった今になって初めて、ホスト貸与権を取りに行く。
        const url = new URL(toVoiceWebSocketUrl(baseUrl, LIVE_WEB_HOST_PATH));
        if (options.takeover) url.searchParams.set('takeover', '1');
        availability?.assertAvailable();
        const ws = new WebSocket(
          url.toString(),
          voiceWebSocketProtocols(token),
        );
        ws.binaryType = 'arraybuffer';
        resourcesRef.current.ws = ws;

        // 【補足】接続直後に host.hello で自己紹介する（ホストの種類、プロトコルバージョン、権限、自己診断結果）。
        // デーモンは host.welcome で応答し、そこで phase が 'connected' になる。
        ws.onopen = () => {
          if (!isCurrent()) return;
          ws.send(
            JSON.stringify({
              type: 'host.hello',
              kind: 'browser',
              protocolVersion: LIVE_HOST_PROTOCOL_VERSION,
              hostVersion: 'web-shell',
              bundleId: LIVE_WEB_HOST_BUNDLE_ID,
              instanceNonce: randomNonce(),
              permissions: { microphone: 'granted' },
              selfChecks: {
                audioInput: stream.getAudioTracks().length > 0,
                audioOutput: playback.state === 'running',
                // Whether a screen is shared right now is not settled here:
                // this says the daemon may ask, and an unshared screen is
                // answered with a failure the model can relay.
                // 今画面を共有しているかどうかはここでは決めない。これは「デーモンが画面を求めてよい」という
                // 意味であり、共有していない場合はモデルが利用者に伝えられる失敗として応答する。
                screenShare: canShareScreen(),
              },
            }),
          );
        };

        ws.onmessage = (event: MessageEvent) => {
          if (!isCurrent()) return;
          // 【補足】バイナリメッセージ＝モデルの音声。先頭 8 バイトの epoch で通話を識別して再生キューへ。
          if (typeof event.data !== 'string') {
            const data = event.data as ArrayBuffer;
            if (data.byteLength <= OUTPUT_HEADER_BYTES) return;
            const epoch = Number(new DataView(data).getBigUint64(0));
            player.enqueue(epoch, data.slice(OUTPUT_HEADER_BYTES));
            return;
          }
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(event.data) as Record<string, unknown>;
          } catch {
            return;
          }
          switch (message['type']) {
            case 'host.welcome':
            case 'host.state': {
              // 【補足】通話状態の更新。epoch が変わった（＝別の通話になった）場合:
              //   - 直前まで通話中だったなら画面共有ごと止める（前の通話用に共有した画面を次の通話に流さない）。
              //   - そうでなければ画面フィードだけ止める。
              // 通話中でなくなった場合も同様に共有を止める。最後に出力ミュートを反映し、上位（useLiveVoice）へ通知する。
              const status = message['status'] as DaemonLiveStatus | undefined;
              if (typeof message['epoch'] === 'number') {
                if (message['epoch'] !== epochRef.current) {
                  if (
                    statusRef.current &&
                    (STREAMING_STATES.has(statusRef.current.state) ||
                      statusRef.current.state === 'starting')
                  ) {
                    stopSharingScreen();
                  } else {
                    stopScreenFeed();
                  }
                }
                epochRef.current = message['epoch'];
              }
              if (status) {
                if (!STREAMING_STATES.has(status.state)) stopScreenFeed();
                if (
                  statusRef.current &&
                  (STREAMING_STATES.has(statusRef.current.state) ||
                    statusRef.current.state === 'starting') &&
                  !STREAMING_STATES.has(status.state) &&
                  status.state !== 'starting'
                )
                  stopSharingScreen();
                statusRef.current = status;
                player.setMuted(status.outputMuted === true);
                onStatusRef.current?.(status);
              }
              if (message['type'] === 'host.welcome') {
                feedSupportedRef.current = message['screenFeedV1'] === true;
                setScreenFeed((previous) => ({
                  ...previous,
                  supported: feedSupportedRef.current,
                }));
                applyPhase('connected');
              }
              startScreenFeed();
              return;
            }
            case 'host.screen_feed_state': {
              // 【補足】デーモンからの画面フィード状態通知。現在のフィード（id と epoch が一致）宛てでなければ無視。
              // stopped/error なら後片付けし、starting/streaming になったら sampleScreen で 1 秒ごとの送信を開始する。
              // canSend はソケットの送信バッファが空のときだけ true にし、画像で音声送信を詰まらせないようにしている。
              const feed = feedRef.current;
              const next = message['phase'];
              if (
                !feed ||
                feed.id !== message['feedId'] ||
                feed.epoch !== message['epoch'] ||
                !['starting', 'streaming', 'stopped', 'error'].includes(
                  String(next),
                )
              )
                return;
              setScreenFeed({
                supported: true,
                feedId: feed.id,
                phase: next as LiveScreenFeedState['phase'],
                message:
                  typeof message['message'] === 'string'
                    ? message['message'].slice(0, 2000)
                    : undefined,
              });
              if (next === 'stopped' || next === 'error') {
                feed.cancel?.();
                feedRef.current = undefined;
              } else if (!feed.cancel && shareRef.current) {
                const share = shareRef.current;
                feed.cancel = sampleScreen({
                  grab: () => share.grab(),
                  canSend: () =>
                    isCurrent() &&
                    feedRef.current === feed &&
                    shareRef.current === share &&
                    epochRef.current === feed.epoch &&
                    !!statusRef.current &&
                    STREAMING_STATES.has(statusRef.current.state) &&
                    ws.readyState === WebSocket.OPEN &&
                    ws.bufferedAmount === 0,
                  send: (image) =>
                    ws.send(
                      JSON.stringify({
                        type: 'host.screen_feed_frame',
                        epoch: feed.epoch,
                        feedId: feed.id,
                        image,
                      }),
                    ),
                  onError: (error) => {
                    if (feedRef.current !== feed) return;
                    stopScreenFeed();
                    setScreenFeed({
                      supported: true,
                      feedId: feed.id,
                      phase: 'error',
                      message: describeShareError(error),
                    });
                  },
                });
              }
              return;
            }
            // 【補足】生存確認（ping）に pong で応答する。
            case 'host.ping':
              ws.send(
                JSON.stringify({
                  type: 'host.pong',
                  pingId: message['pingId'],
                }),
              );
              return;
            // 【補足】割り込み（barge-in）: ユーザーが話し始めたので、再生待ちのモデル音声を破棄する。
            case 'host.clear_output':
              player.clear(
                typeof message['epoch'] === 'number'
                  ? message['epoch']
                  : undefined,
              );
              return;
            case 'host.capture_visual': {
              // 【補足】モデル（デーモン）からの単発の画面キャプチャ要求。画面を 1 枚取得して
              // host.visual_capture_result で返す。要求 ID（requestId）で応答を対応付ける。
              const requestId = message['requestId'];
              if (typeof requestId !== 'string' || !requestId) return;
              const fail = (error: string) => {
                if (!isCurrent() || ws.readyState !== WebSocket.OPEN) return;
                ws.send(
                  JSON.stringify({
                    type: 'host.visual_capture_result',
                    requestId,
                    success: false,
                    error,
                  }),
                );
              };
              if (message['source'] !== 'screen') {
                fail('This Host can only share a screen.');
                return;
              }
              // The daemon drops a result whose call has since changed, but by
              // then the frame has already left the machine. Refuse before
              // reading the screen at all.
              // 通話が変わった後の結果はデーモン側で捨てられるが、その時点でフレームは既にこのマシンから
              // 送り出されてしまっている。だから画面を読む前の段階で拒否する。
              if (
                typeof message['epoch'] === 'number' &&
                message['epoch'] !== epochRef.current
              ) {
                fail('The Live call changed before the screen was read.');
                return;
              }
              const share = shareRef.current;
              if (!share) {
                setScreenShare((previous) => ({
                  ...previous,
                  requestedWhileIdle: true,
                }));
                fail('The user is not sharing a screen.');
                return;
              }
              const requestedEpoch = epochRef.current;
              const requestedShareGeneration = shareGenerationRef.current;
              void share
                .grab()
                .then((frame) => {
                  if (!isCurrent() || ws.readyState !== WebSocket.OPEN) return;
                  if (
                    shareRef.current !== share ||
                    epochRef.current !== requestedEpoch ||
                    shareGenerationRef.current !== requestedShareGeneration
                  ) {
                    fail(
                      'The screen share or Live call changed before capture finished.',
                    );
                    return;
                  }
                  ws.send(
                    JSON.stringify({
                      type: 'host.visual_capture_result',
                      requestId,
                      success: true,
                      source: 'screen',
                      image: frame.image,
                      width: frame.width,
                      height: frame.height,
                      appName: 'Shared screen',
                      windowTitle: share.label,
                      // A page cannot read the accessibility tree of whatever
                      // it is shown; the image is the whole of the context.
                      // Web ページは表示中の内容のアクセシビリティツリーを読めないので、画像がコンテキストのすべて。
                      accessibilityText: '',
                    }),
                  );
                  setScreenShare((previous) => ({
                    ...previous,
                    lastLookAt: performance.now(),
                  }));
                })
                .catch((error: unknown) => fail(describeShareError(error)));
              return;
            }
            default:
              return;
          }
        };

        // 【補足】切断時: アプリ独自コード（4000 以上）や 1013（再試行要求）以外での切断なら、デーモン自体が
        // 落ちていないか可用性チェックを走らせる。その後、理由を付けて接続を終了する。
        ws.onclose = (event: CloseEvent) => {
          if (isCurrent() && event.code < 4000 && event.code !== 1013)
            void availability?.check();
          const reason = closeReasonFor(event.code, event.reason);
          end(generation, 'error', reason, event.reason || undefined);
        };
        ws.onerror = () => {
          /* a close event always follows and carries the reason */
          // error の後には必ず close イベントが続き、そちらが理由を持っているので、ここでは何もしない。
        };

        // 【補足】マイクのフレームごとの処理（本物の onFrame）:
        // 1. ソケット未接続・状態不明・入力ミュートならメーターを 0 にして終了。
        // 2. 通話中（STREAMING_STATES）でソケットの未送信量が上限超えなら、このフレームを捨てる（dropped）。
        // 3. メーター用のレベルと dropping フラグ（保持時間付き）を更新する。
        // 4. 通話中かつ捨てない場合のみ、[epoch(8 バイト, ビッグエンディアン) + PCM16] を送信する。
        onFrame = (pcm, level) => {
          if (!isCurrent()) return;
          const at = performance.now();
          const status = statusRef.current;
          if (
            ws.readyState !== WebSocket.OPEN ||
            !status ||
            status.inputMuted === true
          ) {
            // No socket, or muted: the meter reads zero rather than freezing
            // at the last level it saw.
            // ソケットが無いかミュート中: メーターは最後に見たレベルで固まるのではなく 0 を示す。
            inputLevelRef.current = { level: 0, at, dropping: false };
            return;
          }
          const streaming = STREAMING_STATES.has(status.state);
          // Whether THIS frame is dropped decides what is sent; whether
          // dropping is REPORTED outlives it, or the flag would flicker.
          // このフレームを捨てるかどうかで送信内容が決まる。一方、破棄中だと報告する状態はそれより長く続ける。
          // そうしないとフラグがちらつくため。
          const dropped =
            streaming && ws.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES;
          if (dropped) droppingUntilRef.current = at + DROPPING_HOLD_MS;
          if (!streaming) droppingUntilRef.current = 0;
          const dropping = streaming && at < droppingUntilRef.current;
          // Measured whenever the microphone is open, including before the
          // call starts: "will it hear me?" is the question to answer while
          // there is still a button to press. During a call a dropped frame
          // is flagged, so a moving bar never means "the daemon hears this"
          // when it does not.
          // レベルはマイクが開いている間ずっと計測する（通話開始前も含む）。「ちゃんと聞こえるか？」は、
          // まだボタンを押す前にこそ答えるべき問いだから。通話中にフレームを捨てたらフラグを立てるので、
          // 実際には聞こえていないのに動くバーが「デーモンに聞こえている」ことを意味してしまうことはない。
          inputLevelRef.current = { level, at, dropping };
          if (!streaming || dropped) return;
          const frame = new Uint8Array(INPUT_EPOCH_BYTES + pcm.byteLength);
          new DataView(frame.buffer).setBigUint64(0, BigInt(epochRef.current));
          frame.set(new Uint8Array(pcm), INPUT_EPOCH_BYTES);
          ws.send(frame.buffer);
        };
        // 【補足】音声グラフを接続して取り込みを開始: マイク → 取り込みノード → 無音 gain → 出力先。
        source.connect(captureNode);
        captureNode.connect(sink);
        sink.connect(capture.destination);
      })();
    },
    [
      applyPhase,
      availability,
      baseUrl,
      end,
      token,
      stopScreenFeed,
      stopSharingScreen,
      startScreenFeed,
    ],
  );

  // 【補足】デーモンが利用不可になったら接続を 'lost' で終了する。アンマウント時も接続中なら終了する。
  useEffect(() => {
    const unsubscribe = availability?.subscribe(() => {
      if (
        availability.getSnapshot() !== 'available' &&
        (phaseRef.current === 'connecting' || phaseRef.current === 'connected')
      ) {
        end(generationRef.current, 'error', 'lost');
      }
    });
    return () => {
      unsubscribe?.();
      if (
        phaseRef.current === 'connecting' ||
        phaseRef.current === 'connected'
      ) {
        end(generationRef.current, 'idle');
      }
    };
  }, [availability, end]);

  // 【補足】ページを離れる（pagehide）ときやアンマウント時に、マイクやソケットを確実に解放する。
  useEffect(() => {
    const onPageHide = () => end(generationRef.current, 'idle');
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      generationRef.current += 1;
      release();
    };
  }, [end, release]);

  return {
    phase,
    closeReason,
    errorMessage,
    captureMode,
    inputLevel: inputLevelRef,
    connect,
    disconnect,
    screenShare,
    startSharingScreen,
    stopSharingScreen,
    screenFeed,
  };
}
