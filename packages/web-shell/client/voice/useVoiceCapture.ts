/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useDaemonAvailabilityController } from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import {
  bearerSubprotocol,
  describeMicError,
  floatToPcm16,
  toVoiceWebSocketUrl,
  WS_AUTH_SUBPROTOCOL,
} from './capture-utils';

// Re-exported: existing callers and tests import it from this module.
// 再エクスポート: 既存の呼び出し元やテストがこのモジュールから import しているため。
export { toVoiceWebSocketUrl };

/**
 * Captures 16 kHz mono PCM in the browser and streams it to the immutable
 * workspace owner selected when recording starts. Credentials remain in the
 * browser-to-daemon transport; transcription stays server-side. The bearer
 * subprotocol is verified by the daemon's ACP upgrade listener in
 * `serve/acp-http/index.ts`.
 *
 * 日本語
 * ブラウザで 16 kHz モノラルの PCM を録音し、録音開始時に選ばれた（以後変わらない）ワークスペース
 * 所有者へストリーム送信する。認証情報はブラウザ→デーモン間の通信にだけ使われ、文字起こしは
 * サーバー側で行う。bearer サブプロトコルはデーモンの ACP アップグレードリスナー
 * （`serve/acp-http/index.ts`）が検証する。
 * 【補足】この JSDoc はモジュール全体（useVoiceCapture フック）の説明だが、位置の都合で直後の
 * VoiceCaptureStatus 型に付いている。状態遷移の基本形:
 *   idle → connecting（マイク取得・WebSocket 接続中）→ recording（録音・送信中）
 *        → transcribing（停止して最終結果待ち）→ idle（onFinal で結果通知）
 *   どこからでも失敗すれば error、abort() で idle に戻る。error から再度 start() できる。
 * WebSocket のやり取り（JSON 制御メッセージ + バイナリ PCM）:
 *   送信: {type:'start'} → PCM バイナリ… → {type:'stop'}（確定）または {type:'abort'}（破棄）
 *   受信: {type:'interim', text}（途中結果）/ {type:'final', text}（確定）/ {type:'error', message}
 * 呼び出し元: voice/VoiceButton.tsx。
 */
export type VoiceCaptureStatus =
  | 'idle'
  | 'connecting'
  | 'recording'
  | 'transcribing'
  | 'error';

// 【補足】送信先。ownerKey は所有者（ワークスペース+セッション）の識別キー、streamPath は
// WebSocket のパス（例: 'voice/stream' や 'workspaces/<id>/voice/stream'）。
export interface VoiceCaptureTarget {
  ownerKey: string;
  streamPath: string;
}

// 【補足】最終結果を受け取る前に WebSocket が閉じたときの close コードと理由。
export interface VoiceUnexpectedClose {
  code: number;
  reason: string;
}

export interface UseVoiceCaptureOptions {
  baseUrl: string;
  token?: string;
  target: VoiceCaptureTarget | undefined;
  /** Called with the final transcript (may be empty). （確定した文字起こし結果で呼ばれる。空文字のこともある） */
  onFinal: (text: string) => void;
  onError?: (message: string) => void;
  onUnexpectedClose?: (event: VoiceUnexpectedClose) => void;
}

export interface UseVoiceCaptureReturn {
  status: VoiceCaptureStatus;
  interimText: string;
  /** Recent input level, 0..1, for a live meter. （直近の入力音量 0〜1。音量メーター表示用） */
  audioLevel: number;
  errorMessage: string | undefined;
  start: () => void;
  stop: () => void;
  abort: () => void;
  /**
   * Stop an active capture and resolve with its final transcript once the
   * server finalizes ('' when idle, empty, failed, or aborted). While a flush
   * is pending the final transcript is delivered only through this promise —
   * `onFinal` is suppressed so the caller owns insertion (e.g. a send that
   * must include the dictation).
   *
   * 日本語
   * 進行中の録音を停止し、サーバーが確定した時点の最終結果で解決する（待機中・空・失敗・中断時は ''）。
   * flush の処理中は最終結果をこの Promise 経由でのみ渡す。呼び出し側が挿入を担当できるよう
   * `onFinal` は抑制される（例: 音声入力の内容を含めて送信したい場合）。
   */
  flush: () => Promise<string>;
}

const SAMPLE_RATE = 16_000;
const FRAME_SIZE = 4096;
const START_TIMEOUT_MS = 60_000;
const TRANSCRIPTION_TIMEOUT_MS = 60_000;
// 【補足】定数:
//   SAMPLE_RATE      … ASR サーバーが要求するサンプリングレート（16kHz）
//   FRAME_SIZE       … ScriptProcessor が 1 回に渡すサンプル数（16kHz で約 256ms）
//   START_TIMEOUT_MS … 録音開始（マイク許可＋接続）を待つ上限
//   TRANSCRIPTION_TIMEOUT_MS … サーバー応答（途中結果・最終結果）を待つ上限
//   MAX_BUFFERED_PCM_BYTES … WebSocket 接続前に録れた音声を一時保管する上限
//     （16000 サンプル × 2 バイト × 60 秒 ≒ 1.9MB）。接続を待つ間の発話も取りこぼさないためのバッファ。
const MAX_BUFFERED_PCM_BYTES =
  SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT * (START_TIMEOUT_MS / 1000);

// 【補足】録音 1 回分のブラウザ資源。cleanup() でまとめて解放する。
// 音声経路: マイク(MediaStream) → source → processor（PCM 化して送信）→ sink（音量 0）→ スピーカー出力
interface CaptureResources {
  ws?: WebSocket;
  stream?: MediaStream;
  context?: AudioContext;
  source?: MediaStreamAudioSourceNode;
  // ScriptProcessorNode (not AudioWorklet): the Web Shell CSP `script-src`
  // omits `blob:`, which blocks a Blob-URL worklet module. ScriptProcessor
  // needs no module load, so it sidesteps CSP entirely.
  // AudioWorklet ではなく ScriptProcessorNode を使う理由: Web Shell の CSP（コンテンツセキュリティ
  // ポリシー）の `script-src` に `blob:` が含まれないため、Blob URL で読み込む worklet モジュールは
  // ブロックされる。ScriptProcessor はモジュール読み込みが不要なので CSP を完全に回避できる。
  processor?: ScriptProcessorNode;
  sink?: GainNode;
  transcribeTimeout?: ReturnType<typeof setTimeout>;
}

// 【補足】録音開始時点の情報を固定した「スナップショット」。録音中に props（target やコールバック）が
// 変わっても、この録音は開始時の送信先・コールバックで完結させる。generation と組み合わせて、
// 非同期コールバックが「今の録音」のものかを判定する（snapshotIsCurrent）。
interface CaptureSnapshot {
  generation: number;
  ownerKey: string;
  streamPath: string;
  onFinal: (text: string) => void;
  onError?: (message: string) => void;
  onUnexpectedClose?: (event: VoiceUnexpectedClose) => void;
}

// 【補足】flush() 待ちの状態。Promise と、それを外から解決するための resolve 関数、タイムアウトを保持する。
interface PendingFlush {
  promise: Promise<string>;
  resolve: (text: string) => void;
  timeout?: ReturnType<typeof setTimeout>;
}

// 【補足】音声録音・送信を管理する React フック。状態（status 等）は useState で UI に公開し、
// 非同期コールバックから即座に参照したい値は useRef に持つ（useState の値はクロージャに古い値が
// 残るため、statusRef のように ref と二重管理している）。
export function useVoiceCapture({
  baseUrl,
  token,
  target,
  onFinal,
  onError,
  onUnexpectedClose,
}: UseVoiceCaptureOptions): UseVoiceCaptureReturn {
  const [status, setStatus] = useState<VoiceCaptureStatus>('idle');
  const [interimText, setInterimText] = useState('');
  const [audioLevel, setAudioLevel] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string>();
  const availability = useDaemonAvailabilityController();

  // 【補足】ref の役割:
  //   generationRef        … 録音ごと・cleanup ごとに増える世代番号（古い非同期処理の無効化）
  //   stopWhenConnectedRef … 接続中に停止要求が来たことを記録し、接続完了時に即確定させる
  //   statusRef            … status の最新値（非同期コールバック用）
  //   snapshotRef          … 現在の録音のスナップショット（無ければ録音していない）
  //   flushRef             … 進行中の flush()
  const resourcesRef = useRef<CaptureResources>({});
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const stopWhenConnectedRef = useRef(false);
  const statusRef = useRef<VoiceCaptureStatus>('idle');
  const snapshotRef = useRef<CaptureSnapshot | undefined>(undefined);
  const flushRef = useRef<PendingFlush | null>(null);

  const applyStatus = useCallback((next: VoiceCaptureStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearTranscribeTimeout = useCallback(() => {
    const resources = resourcesRef.current;
    if (!resources.transcribeTimeout) return;
    clearTimeout(resources.transcribeTimeout);
    resources.transcribeTimeout = undefined;
  }, []);

  // 【補足】待っている flush() があれば text で解決して片付ける。
  const settleFlush = useCallback((text: string) => {
    const pending = flushRef.current;
    if (!pending) return;
    flushRef.current = null;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.resolve(text);
  }, []);

  // 【補足】音声系の資源だけを解放する（WebSocket は残す）。マイクのトラックを stop() しないと
  // ブラウザのマイク使用中表示が消えない。
  const teardownAudio = useCallback(() => {
    const resources = resourcesRef.current;
    if (resources.processor) resources.processor.onaudioprocess = null;
    for (const node of [
      resources.processor,
      resources.source,
      resources.sink,
    ]) {
      try {
        node?.disconnect();
      } catch {
        // Best-effort browser resource cleanup.
        // ブラウザ資源の解放はベストエフォート（失敗しても無視）。
      }
    }
    resources.stream?.getTracks().forEach((track) => track.stop());
    if (resources.context && resources.context.state !== 'closed') {
      void resources.context.close().catch(() => {});
    }
    resources.processor = undefined;
    resources.source = undefined;
    resources.sink = undefined;
    resources.stream = undefined;
    resources.context = undefined;
  }, []);

  // 【補足】録音に関する資源をすべて解放する。世代番号を進めるので、実行中の非同期処理は以後無視される。
  // WebSocket はハンドラーを外してから close するので、この close で onclose（エラー扱い）は呼ばれない。
  const cleanup = useCallback(() => {
    generationRef.current++;
    snapshotRef.current = undefined;
    stopWhenConnectedRef.current = false;
    teardownAudio();
    clearTranscribeTimeout();
    const resources = resourcesRef.current;
    if (resources.ws) {
      try {
        resources.ws.onopen = null;
        resources.ws.onmessage = null;
        resources.ws.onerror = null;
        resources.ws.onclose = null;
        resources.ws.close();
      } catch {
        // Best-effort browser resource cleanup.
        // ブラウザ資源の解放はベストエフォート（失敗しても無視）。
      }
      resources.ws = undefined;
    }
  }, [clearTranscribeTimeout, teardownAudio]);

  // 【補足】そのスナップショットが今も有効な録音か（マウント中・世代一致・同一オブジェクト）。
  const snapshotIsCurrent = useCallback(
    (snapshot: CaptureSnapshot): boolean =>
      mountedRef.current &&
      generationRef.current === snapshot.generation &&
      snapshotRef.current === snapshot,
    [],
  );

  // 【補足】失敗処理: 資源を解放し、flush 待ちを '' で解決し、error 状態とメッセージを設定する。
  // デーモンに到達できないエラーは統一メッセージに置き換える（voice-error.ts で翻訳される）。
  const fail = useCallback(
    (error: unknown, snapshot: CaptureSnapshot) => {
      if (!snapshotIsCurrent(snapshot)) return;
      const message = isDaemonUnavailableError(error)
        ? 'Cannot reach the service.'
        : error instanceof Error
          ? error.message
          : String(error);
      cleanup();
      settleFlush('');
      if (!mountedRef.current) return;
      applyStatus('error');
      setInterimText('');
      setAudioLevel(0);
      setErrorMessage(message);
      snapshot.onError?.(message);
    },
    [applyStatus, cleanup, settleFlush, snapshotIsCurrent],
  );

  // 【補足】正常完了処理: 最終結果 text で flush 待ちを解決し、idle に戻して onFinal を呼ぶ。
  const finishWith = useCallback(
    (text: string, snapshot: CaptureSnapshot) => {
      if (!snapshotIsCurrent(snapshot)) return;
      const flushing = flushRef.current !== null;
      cleanup();
      settleFlush(text);
      if (!mountedRef.current) return;
      applyStatus('idle');
      setInterimText('');
      setAudioLevel(0);
      // A pending flush owns the transcript: its caller inserts the text
      // (e.g. into the composer right before a send), so onFinal must not
      // insert it a second time.
      // flush 待ちがある場合、文字起こし結果の所有者はその flush。呼び出し側が文字を挿入する
      // （例: 送信直前に入力欄へ）ので、onFinal で 2 回目の挿入をしてはならない。
      if (!flushing) snapshot.onFinal(text);
    },
    [applyStatus, cleanup, settleFlush, snapshotIsCurrent],
  );

  // 【補足】録音を破棄する。接続中ならサーバーに {type:'abort'} を送って文字起こしを中止させ、
  // エラー表示も含めて idle に戻す。
  const abort = useCallback(() => {
    const resources = resourcesRef.current;
    if (resources.ws?.readyState === WebSocket.OPEN) {
      try {
        resources.ws.send(JSON.stringify({ type: 'abort' }));
      } catch {
        // The socket may have closed between the readyState check and send.
        // readyState の確認から send までの間にソケットが閉じている可能性がある。
      }
    }
    cleanup();
    settleFlush('');
    if (!mountedRef.current) return;
    applyStatus('idle');
    setInterimText('');
    setAudioLevel(0);
    setErrorMessage(undefined);
  }, [applyStatus, cleanup, settleFlush]);

  // 【補足】録音を止めて確定させる: マイクを解放して transcribing 状態にし、{type:'stop'} を送って
  // 最終結果を待つ。一定時間内に final が来なければタイムアウト失敗にする。
  const finalize = useCallback(
    (ws: WebSocket, snapshot: CaptureSnapshot) => {
      teardownAudio();
      setAudioLevel(0);
      applyStatus('transcribing');
      try {
        ws.send(JSON.stringify({ type: 'stop' }));
        clearTranscribeTimeout();
        resourcesRef.current.transcribeTimeout = setTimeout(() => {
          if (
            snapshotIsCurrent(snapshot) &&
            statusRef.current === 'transcribing'
          ) {
            fail('Transcription timed out.', snapshot);
          }
        }, TRANSCRIPTION_TIMEOUT_MS);
      } catch {
        fail('Failed to finalize voice transcription.', snapshot);
      }
    },
    [
      applyStatus,
      clearTranscribeTimeout,
      fail,
      snapshotIsCurrent,
      teardownAudio,
    ],
  );

  // 【補足】送信先（所有者・パス）が変わったら、進行中の録音は破棄し、そうでなければ表示状態をリセットする。
  // 別のワークスペース/セッションへ音声が混ざって送られるのを防ぐ。
  const targetIdentity = target
    ? JSON.stringify([target.ownerKey, target.streamPath])
    : undefined;
  const previousTargetIdentityRef = useRef(targetIdentity);
  useLayoutEffect(() => {
    if (previousTargetIdentityRef.current === targetIdentity) return;
    previousTargetIdentityRef.current = targetIdentity;
    if (snapshotRef.current) abort();
    else {
      applyStatus('idle');
      setInterimText('');
      setAudioLevel(0);
      setErrorMessage(undefined);
    }
  }, [abort, applyStatus, targetIdentity]);

  // 【補足】録音開始。手順:
  //   1. idle/error 以外なら何もしない。スナップショットを作り connecting にする。
  //   2. デーモン到達可能性・getUserMedia の有無（非セキュアコンテキストでは使えない）を確認。
  //   3. 16kHz の AudioContext を作る（ブラウザが別レートを強制したらエラー）。
  //   4. 開始タイムアウトを仕掛け、非同期でマイク許可を取りつつ AudioContext の resume を待つ。
  //   5. 音声経路を組み、WebSocket を開く。接続前に録れた PCM は bufferedPcm に貯める。
  //   6. onopen で {type:'start'} とバッファ済み PCM を送り recording へ。以後は録音しながら送信。
  //   7. onmessage で interim/final/error を処理、onclose（最終結果前）は失敗として扱う。
  const start = useCallback(() => {
    if (
      !target ||
      (statusRef.current !== 'idle' && statusRef.current !== 'error')
    ) {
      return;
    }

    setErrorMessage(undefined);
    setInterimText('');
    applyStatus('connecting');
    const snapshot: CaptureSnapshot = {
      generation: ++generationRef.current,
      ownerKey: target.ownerKey,
      streamPath: target.streamPath,
      onFinal,
      ...(onError ? { onError } : {}),
      ...(onUnexpectedClose ? { onUnexpectedClose } : {}),
    };
    snapshotRef.current = snapshot;
    try {
      availability?.assertAvailable();
    } catch (error) {
      fail(error, snapshot);
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      fail(
        window.isSecureContext
          ? 'Microphone capture is not supported in this browser.'
          : 'Microphone needs a secure context — open the Web Shell via localhost/127.0.0.1 or https.',
        snapshot,
      );
      return;
    }

    let context: AudioContext;
    let contextReady: Promise<void>;
    try {
      context = new AudioContext({ sampleRate: SAMPLE_RATE });
      resourcesRef.current.context = context;
      if (context.sampleRate !== SAMPLE_RATE) {
        throw new Error(
          `Browser audio rate ${context.sampleRate} Hz is not the required ${SAMPLE_RATE} Hz.`,
        );
      }
      contextReady =
        context.state === 'suspended' ? context.resume() : Promise.resolve();
    } catch (error) {
      fail(error, snapshot);
      return;
    }

    clearTranscribeTimeout();
    resourcesRef.current.transcribeTimeout = setTimeout(() => {
      if (snapshotIsCurrent(snapshot) && statusRef.current === 'connecting') {
        fail('Voice capture timed out while starting.', snapshot);
      }
    }, START_TIMEOUT_MS);

    void (async () => {
      try {
        const streamPromise = navigator.mediaDevices
          .getUserMedia({
            audio: {
              channelCount: 1,
              echoCancellation: true,
              noiseSuppression: true,
            },
          })
          .then(
            (stream) => {
              if (!snapshotIsCurrent(snapshot)) {
                stream.getTracks().forEach((track) => track.stop());
              } else {
                resourcesRef.current.stream = stream;
              }
              return stream;
            },
            (error: unknown) => {
              throw new Error(describeMicError(error));
            },
          );
        const [stream] = await Promise.all([streamPromise, contextReady]);
        if (!snapshotIsCurrent(snapshot)) return;

        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(FRAME_SIZE, 1, 1);
        // ScriptProcessor fires only while connected to a destination. A muted
        // gain node keeps the microphone out of the speakers.
        // ScriptProcessor は出力先（destination）に接続されている間しか発火しない。
        // 音量 0 の gain ノードを挟むことで、マイク音声がスピーカーから出ないようにする。
        const sink = context.createGain();
        sink.gain.value = 0;
        resourcesRef.current.source = source;
        resourcesRef.current.processor = processor;
        resourcesRef.current.sink = sink;

        availability?.assertAvailable();
        const ws = new WebSocket(
          toVoiceWebSocketUrl(baseUrl, snapshot.streamPath),
          token ? [WS_AUTH_SUBPROTOCOL, bearerSubprotocol(token)] : undefined,
        );
        ws.binaryType = 'arraybuffer';
        resourcesRef.current.ws = ws;
        const bufferedPcm: ArrayBuffer[] = [];
        let bufferedPcmBytes = 0;
        let streamStarted = false;

        // 【補足】FRAME_SIZE サンプルごとに呼ばれる。PCM16 に変換して、接続済みなら即送信、
        // 未接続ならバッファに貯める（上限を超えたら失敗）。
        processor.onaudioprocess = (event: AudioProcessingEvent) => {
          if (!snapshotIsCurrent(snapshot)) return;
          const { pcm, level } = floatToPcm16(
            event.inputBuffer.getChannelData(0),
          );
          setAudioLevel(level);
          if (streamStarted) {
            if (ws.readyState === WebSocket.OPEN) ws.send(pcm);
          } else {
            if (bufferedPcmBytes + pcm.byteLength > MAX_BUFFERED_PCM_BYTES) {
              fail(
                'Voice capture buffer limit reached while starting.',
                snapshot,
              );
              return;
            }
            bufferedPcm.push(pcm);
            bufferedPcmBytes += pcm.byteLength;
          }
        };
        // 【補足】接続中に既に停止要求が来ていれば、音声経路をつながず録音しない。
        if (!stopWhenConnectedRef.current) {
          source.connect(processor);
          processor.connect(sink);
          sink.connect(context.destination);
        }

        ws.onopen = () => {
          if (!snapshotIsCurrent(snapshot)) {
            try {
              ws.close();
            } catch {
              // The stale socket may already be closed.
              // 古くなったソケットは既に閉じている可能性がある。
            }
            return;
          }
          ws.send(JSON.stringify({ type: 'start' }));
          streamStarted = true;
          for (const pcm of bufferedPcm) ws.send(pcm);
          bufferedPcm.length = 0;
          bufferedPcmBytes = 0;
          clearTranscribeTimeout();
          if (stopWhenConnectedRef.current) {
            stopWhenConnectedRef.current = false;
            finalize(ws, snapshot);
            return;
          }
          // 【補足】録音中にサーバーから何の応答も無い場合の監視。メッセージを受信するたびに解除される。
          resourcesRef.current.transcribeTimeout = setTimeout(() => {
            if (
              snapshotIsCurrent(snapshot) &&
              statusRef.current === 'recording'
            ) {
              fail(
                'No response from server. Check that the voice model is running.',
                snapshot,
              );
            }
          }, TRANSCRIPTION_TIMEOUT_MS);
          applyStatus('recording');
        };

        ws.onmessage = (event: MessageEvent) => {
          if (!snapshotIsCurrent(snapshot)) return;
          if (
            statusRef.current === 'connecting' ||
            statusRef.current === 'recording'
          ) {
            clearTranscribeTimeout();
          }
          let message: { type?: string; text?: string; message?: string };
          try {
            message = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (message.type === 'interim') {
            setInterimText(message.text ?? '');
          } else if (message.type === 'final') {
            finishWith(message.text ?? '', snapshot);
          } else if (message.type === 'error') {
            fail(
              message.message ?? message.text ?? 'Voice transcription failed.',
              snapshot,
            );
          }
        };

        ws.onerror = () => {
          // The close event carries the useful code and reason.
          // 有用なコードと理由は close イベントに含まれるので、ここでは何もしない。
        };
        ws.onclose = (event) => {
          // A close before a final result is never successful completion.
          // 最終結果より前の切断は、決して正常完了ではない。
          // 【補足】4000 未満（標準の close コード）かつ 1013（混雑）以外なら、デーモン自体が落ちて
          // いないか到達可能性チェックを走らせる。コード 0 は異常切断 1006 として扱う。
          // 1013 は理由文字列をそのまま（無ければ定型文を）エラーメッセージにする。
          if (
            !snapshotIsCurrent(snapshot) ||
            !(
              statusRef.current === 'recording' ||
              statusRef.current === 'connecting' ||
              statusRef.current === 'transcribing'
            )
          ) {
            return;
          }
          if (event.code < 4000 && event.code !== 1013)
            void availability?.check();
          const code = event.code || 1006;
          const reason = event.reason || 'none';
          try {
            snapshot.onUnexpectedClose?.({ code, reason });
          } catch {
            // An observer must not prevent capture cleanup.
            // 監視側のコールバックが例外を投げても、録音の後片付けを妨げてはならない。
          }
          fail(
            code === 1013
              ? reason === 'none'
                ? 'Voice capacity is temporarily unavailable. Retry shortly.'
                : reason
              : `Voice connection closed (code=${code}, reason=${reason}).`,
            snapshot,
          );
        };
      } catch (error) {
        fail(error, snapshot);
      }
    })();
  }, [
    applyStatus,
    availability,
    baseUrl,
    clearTranscribeTimeout,
    fail,
    finalize,
    finishWith,
    onError,
    onFinal,
    onUnexpectedClose,
    snapshotIsCurrent,
    target,
    token,
  ]);

  // 【補足】録音停止（確定）。
  //   - WebSocket が開いていて録音中なら finalize() で最終結果を待つ。
  //   - まだ接続中なら、マイクを止めて「接続したら即確定」フラグを立てる（それまでの音声は送られる）。
  //   - それ以外（録音していない等）は abort()。
  const stop = useCallback(() => {
    const snapshot = snapshotRef.current;
    const ws = resourcesRef.current.ws;
    if (!snapshot || !ws || ws.readyState !== WebSocket.OPEN) {
      if (snapshot && statusRef.current === 'connecting') {
        if (resourcesRef.current.processor) teardownAudio();
        stopWhenConnectedRef.current = true;
        clearTranscribeTimeout();
        return;
      }
      abort();
      return;
    }
    if (statusRef.current === 'transcribing') return;
    finalize(ws, snapshot);
  }, [abort, clearTranscribeTimeout, finalize, teardownAudio]);

  const flush = useCallback((): Promise<string> => {
    if (flushRef.current) return flushRef.current.promise;
    if (!snapshotRef.current) return Promise.resolve('');
    let resolve!: (text: string) => void;
    const promise = new Promise<string>((resolver) => {
      resolve = resolver;
    });
    const pending: PendingFlush = { promise, resolve };
    flushRef.current = pending;
    // stop() while still connecting clears the start timeout, so a flush
    // needs its own bound. Route the expiry through fail() like the regular
    // transcribe timeout: the send proceeds without the dictation, but the
    // user sees why instead of a silent abort that also clears the error.
    //
    // 日本語
    // 接続中に stop() すると開始タイムアウトが解除されるため、flush には独自の上限時間が必要。
    // 期限切れは通常の文字起こしタイムアウトと同じく fail() を通す。送信は音声入力の内容なしで進むが、
    // エラーまで消してしまう無言の中断ではなく、ユーザーに理由が見えるようにする。
    // 【補足】`let resolve!: ...` の `!` は「後で必ず代入される」と型チェッカーに伝える確定代入アサーション。
    // Promise のコンストラクタ内で resolve を外へ取り出す定番パターン（Java の CompletableFuture に近い使い方）。
    pending.timeout = setTimeout(() => {
      const snapshot = snapshotRef.current;
      if (snapshot) fail('Transcription timed out.', snapshot);
      else settleFlush('');
    }, TRANSCRIPTION_TIMEOUT_MS);
    stop();
    return promise;
  }, [fail, settleFlush, stop]);

  // 【補足】デーモンの到達可能性を購読し、録音中に到達不能になったら失敗させる。
  // アンマウントや availability の切り替え時は購読解除し、録音中なら破棄する。
  useEffect(() => {
    const unsubscribe = availability?.subscribe(() => {
      const snapshot = snapshotRef.current;
      if (snapshot && availability.getSnapshot() !== 'available') {
        fail('Cannot reach the service.', snapshot);
      }
    });
    return () => {
      unsubscribe?.();
      if (snapshotRef.current) abort();
    };
  }, [availability, abort, fail]);

  // 【補足】アンマウント時は flush 待ちを '' で解決し、資源をすべて解放する。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      settleFlush('');
      cleanup();
    };
  }, [cleanup, settleFlush]);

  return {
    status,
    interimText,
    audioLevel,
    errorMessage,
    start,
    stop,
    abort,
    flush,
  };
}
