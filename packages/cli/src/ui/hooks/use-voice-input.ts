/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { Command, keyMatchers } from '../keyMatchers.js';
import type { HistoryItemWithoutId } from '../types.js';
import { escapeAnsiCtrlCodes } from '../utils/textUtils.js';
import type { VoiceStreamSession } from '../voice/voice-stream-session.js';
import type { Key } from './useKeypress.js';

// 【補足】このファイルの役割: 音声入力（push-to-talk ディクテーション）の状態機械を実装する汎用 React フック。
// 録音器・文字起こし・整形・ストリーミング接続などの具体的な実装は引数で注入され（依存性注入）、
// 本フックは「キー入力 → 録音開始 → 停止 → 文字起こし → 整形 → 入力欄への挿入（tap モードなら送信）」
// の制御と、キャンセル・エラー・競合状態の処理だけを担う。
// 呼び出し元: packages/cli/src/ui/hooks/use-prompt-voice-input.ts の usePromptVoiceInput()。
// 状態遷移: idle → recording → transcribing →（refine があれば）refining → idle。
// Esc / Ctrl+C でどの段階からでも idle に戻る（cancelRecording）。
// 並行する非同期処理を区別するため、録音ごとに sessionIdRef を採番し、古いセッションの結果は捨てる。

// 【補足】録音結果の音声データ（バイト列と MIME タイプ）。
export interface RecordedVoiceAudio {
  data: Uint8Array;
  mimeType: string;
}

export interface VoiceRecorderStartOptions {
  /** Enable amplitude-based auto-stop after sustained silence (tap mode). （無音が続いたら振幅に基づいて自動停止する。tap モード用） */
  silenceDetection?: boolean;
  /** Invoked if the recorder stops itself (silence detected) before stop(). （stop() より前に録音器が自ら停止した（無音を検知した）場合に呼ばれる） */
  onAutoStop?: () => void;
}

export type MicrophonePermission = 'granted' | 'denied' | 'prompt' | 'unknown';

// 【補足】録音器の抽象インターフェース。実装は packages/cli/src/ui/voice/voice-recorder.ts の
// createVoiceRecorder() が環境に応じて選ぶ（ネイティブ録音、sox、arecord など）。
// `?:` 付きのメソッドは任意実装で、呼び出し側は `recorder.drain?.()` のようにオプショナル呼び出しする。
export interface VoiceRecorder {
  start: (options?: VoiceRecorderStartOptions) => Promise<void> | void;
  stop: () => Promise<RecordedVoiceAudio>;
  /** Optional: pre-load the backend so the first start() isn't cold. （任意: 最初の start() が遅くならないようバックエンドを事前読み込みする） */
  warmup?: () => void | Promise<void>;
  /** Optional: query OS microphone permission (macOS TCC). （任意: OS のマイク権限を問い合わせる（macOS の TCC）） */
  microphoneStatus?: () => Promise<MicrophonePermission>;
  /** Optional (streaming): return & clear PCM captured since the last call. （任意（ストリーミング用）: 前回呼び出し以降に録音した PCM を返してバッファを空にする） */
  drain?: () => Uint8Array;
  /** Optional: whether this recorder can provide streaming PCM chunks. （任意: この録音器がストリーミング用の PCM チャンクを提供できるか） */
  supportsStreaming?: () => boolean;
  /** Optional: recent input level 0..1 for the waveform. （任意: 波形表示用の直近の入力レベル 0〜1） */
  audioLevel?: () => number;
}

export type VoiceTranscriber = (
  audio: RecordedVoiceAudio,
  context: { voiceModel: string },
) => Promise<string>;

export type VoiceInputStatus =
  | 'idle'
  | 'recording'
  | 'transcribing'
  | 'refining';

/** hold = hold-to-talk (release stops, dictation only). tap = tap to start, tap/silence to stop+submit. （hold = 押している間だけ録音（離すと停止、挿入のみ）。tap = 押して開始、もう一度押すか無音で停止して送信） */
export type VoiceInputMode = 'hold' | 'tap';

// 【補足】エラー後、次の録音開始を受け付けるまでの待ち時間（キー連打でエラーが連発するのを防ぐ）と、
// 前回録音の停止完了を待つ上限時間。
const VOICE_ERROR_RETRY_DELAY_MS = 2000;
const PREVIOUS_STOP_WAIT_TIMEOUT_MS = 5000;
// Terminals emit no key-up event. In hold mode we infer release from the gap
// between auto-repeat keypresses: arm a longer timer on first press (covers the
// OS initial-repeat delay), then a short timer on each repeat. When repeats stop
// (key released) the timer fires and we finalize. Requires terminal key repeat.
// Kept above typical OS initial key-repeat delays so a held key isn't cut off
// before its first auto-repeat arrives (which would truncate the utterance).
//
// 日本語
// 端末はキーを離したイベント（key-up）を送らない。そこで hold モードでは、オートリピートによる
// キー入力の間隔からキーが離されたことを推定する: 最初の押下では長めのタイマーをセットし
// （OS のリピート開始までの遅延をカバー）、以降のリピートごとに短いタイマーをセットし直す。
// リピートが止まる（キーが離される）とタイマーが発火して確定処理を行う。端末のキーリピートが必要。
// 最初の値は一般的な OS のリピート開始遅延より長くしてあり、最初のオートリピートが届く前に
// 押し続けているキーが切られて発話が途切れることのないようにしている。
const HOLD_FIRST_PRESS_RELEASE_MS = 800;
const HOLD_REPEAT_RELEASE_MS = 250;
const debugLogger = createDebugLogger('VOICE_INPUT');

// 【補足】useVoiceInput への引数。録音・文字起こし等の実装を外から受け取ることで、テストではモックを注入できる。
interface UseVoiceInputArgs {
  enabled: boolean;
  mode?: VoiceInputMode;
  voiceModel?: string;
  buffer: Pick<TextBuffer, 'text' | 'insert'>;
  addItem?: (item: HistoryItemWithoutId, timestamp: number) => void;
  createRecorder: () => VoiceRecorder;
  transcribe: VoiceTranscriber;
  /**
   * Optional cleanup pass applied to the final transcript before it is inserted
   * (and, in tap mode, submitted). Runs for both batch and streaming models.
   * Must resolve to usable text even on failure — the hook inserts whatever it
   * returns. The signal is aborted if the recording is cancelled mid-refine.
   *
   * 日本語
   * 最終的な文字起こし結果を挿入（tap モードでは送信も）する前に適用する、任意の整形処理。
   * バッチ型・ストリーミング型どちらのモデルでも実行される。失敗時でも使えるテキストで resolve しなければ
   * ならない — フックは返された内容をそのまま挿入する。整形中に録音がキャンセルされると signal が中断される。
   */
  refine?: (raw: string, signal: AbortSignal) => Promise<string>;
  /**
   * Called after a tap-mode transcript is inserted, to submit the prompt.
   * Receives the resulting prompt text — buffer.insert dispatches async, so the
   * submit handler must not read it back from buffer.text synchronously.
   *
   * 日本語
   * tap モードで文字起こし結果を挿入した後、プロンプトを送信するために呼ばれる。
   * 結果のプロンプト全文を受け取る — buffer.insert は非同期にディスパッチされるため、
   * 送信ハンドラは buffer.text から同期的に読み直してはならない。
   */
  onSubmit?: (text: string) => void;
  /** Pre-load the recorder backend when voice turns on (avoids cold-start race). （音声入力が有効になったら録音バックエンドを事前読み込みする（初回起動の遅延による競合を避ける）） */
  warmup?: () => void | Promise<void>;
  /**
   * Probe the OS microphone permission and surface a notice when it is not
   * granted. Called when a recording actually starts, so users who never
   * dictate are not told about microphone access on every startup.
   *
   * 日本語
   * OS のマイク権限を調べ、許可されていない場合に通知を出す。実際に録音を開始したときに呼ばれるので、
   * 音声入力を使わないユーザーが起動のたびにマイクのアクセスについて知らされることはない。
   */
  checkMicrophonePermission?: () => void;
  /** Enable live streaming transcription (requires openStream + a drain-capable recorder). （リアルタイムのストリーミング文字起こしを有効にする（openStream と drain 対応の録音器が必要）） */
  streaming?: boolean;
  /** Open a streaming session; the hook pumps drained PCM into it while recording. （ストリーミングセッションを開く。録音中、フックは drain した PCM をそこへ送り込み続ける） */
  openStream?: (callbacks: {
    onInterim: (text: string) => void;
    onError?: (error: Error) => void;
  }) => Promise<VoiceStreamSession>;
}

interface UseVoiceInputReturn {
  status: VoiceInputStatus;
  /** Live partial transcript during streaming (empty otherwise). （ストリーミング中の途中経過の文字起こし（それ以外は空）） */
  interimText: string;
  /** Recent input level 0..1 during recording (for a waveform). （録音中の直近の入力レベル 0〜1（波形表示用）） */
  audioLevel: number;
  handleKeypress: (key: Key) => boolean;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】前回の録音停止処理の完了を待つ。ただし最大 PREVIOUS_STOP_WAIT_TIMEOUT_MS で打ち切り、
// 停止処理の失敗も無視する（デバイス解放待ちで新しい録音が永久に始まらない事態を防ぐ）。
function waitForPreviousStop(stopPromise: Promise<void> | null): Promise<void> {
  if (!stopPromise) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, PREVIOUS_STOP_WAIT_TIMEOUT_MS);
    void stopPromise
      .catch(() => undefined)
      .then(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

// 【補足】文字起こし結果を入力欄に挿入する。ANSI 制御コードをエスケープ（端末への注入対策）して前後空白を除去し、
// 既存テキストの末尾が空白でなければ区切りの空白を足す。空なら null を返して何もしない。
function insertTranscript(
  buffer: Pick<TextBuffer, 'text' | 'insert'>,
  transcript: string,
): string | null {
  const text = escapeAnsiCtrlCodes(transcript).trim();
  if (!text) {
    return null;
  }
  const needsSpace = buffer.text.length > 0 && !/\s$/.test(buffer.text);
  const segment = needsSpace ? ` ${text}` : text;
  // buffer.text is the pre-insert (rendered) value and buffer.insert dispatches
  // async, so compute the resulting prompt text now for callers that submit
  // immediately (tap mode) instead of reading the stale buffer.text back.
  // buffer.text は挿入前（描画済み）の値で、buffer.insert は非同期にディスパッチされる。そのため、
  // すぐ送信する呼び出し側（tap モード）のために、古い buffer.text を読み直すのではなく結果のテキストを今ここで計算する。
  const resulting = buffer.text + segment;
  buffer.insert(segment);
  return resulting;
}

function isCancelKey(key: Key): boolean {
  return key.name === 'escape' || (key.ctrl && key.name === 'c');
}

function logRecorderStopError(error: unknown): void {
  debugLogger.warn('[voice] recorder stop failed:', error);
}

export function useVoiceInput({
  enabled,
  mode = 'hold',
  voiceModel,
  buffer,
  addItem,
  createRecorder,
  transcribe,
  refine,
  onSubmit,
  warmup,
  checkMicrophonePermission,
  streaming,
  openStream,
}: UseVoiceInputArgs): UseVoiceInputReturn {
  // 【補足】state（status / interimText / audioLevel）は描画用。同じ値を ref（statusRef など）にも持つのは、
  // 非同期コールバックやキー処理の中で「最新の値」を同期的に読むため（state はクロージャ内で古くなり得る）。
  // 主な ref: recorderRef=現在の録音器、startPromiseRef/stopPromiseRef=開始・停止の非同期処理、
  // streamSessionRef/streamSessionPromiseRef=ストリーミング接続、pumpTimerRef=PCM 送出・レベル更新の定期タイマー、
  // sessionIdRef=録音ごとの通し番号（古い非同期結果を捨てるため）、mountedRef=アンマウント後の setState 防止。
  const [status, setStatus] = useState<VoiceInputStatus>('idle');
  const [interimText, setInterimText] = useState('');
  const [audioLevel, setAudioLevelState] = useState(0);
  const statusRef = useRef<VoiceInputStatus>('idle');
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const startPromiseRef = useRef<Promise<void> | null>(null);
  const stopPromiseRef = useRef<Promise<void> | null>(null);
  const retryAfterErrorAtRef = useRef(0);
  const mountedRef = useRef(true);
  const cancelRecordingRef = useRef<() => void>(() => {});
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finalizeRef = useRef<(submit: boolean) => void>(() => {});
  const refineAbortRef = useRef<AbortController | null>(null);
  const streamSessionRef = useRef<VoiceStreamSession | null>(null);
  const streamSessionPromiseRef = useRef<Promise<VoiceStreamSession> | null>(
    null,
  );
  const pumpTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sessionIdRef = useRef(0);

  const isStreaming = streaming === true && typeof openStream === 'function';

  const clearPump = useCallback(() => {
    if (pumpTimerRef.current) {
      clearInterval(pumpTimerRef.current);
      pumpTimerRef.current = null;
    }
  }, []);

  const resetStreamUi = useCallback(() => {
    if (mountedRef.current) {
      setInterimText('');
      setAudioLevelState(0);
    }
  }, []);

  const setVoiceStatus = useCallback((next: VoiceInputStatus) => {
    statusRef.current = next;
    if (mountedRef.current) {
      setStatus(next);
    }
  }, []);

  const clearReleaseTimer = useCallback(() => {
    if (releaseTimerRef.current) {
      clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  }, []);

  const reportError = useCallback(
    (error: unknown) => {
      retryAfterErrorAtRef.current = Date.now() + VOICE_ERROR_RETRY_DELAY_MS;
      addItem?.(
        {
          type: 'error',
          text: `Voice transcription failed: ${formatError(error)}`,
        },
        Date.now(),
      );
    },
    [addItem],
  );

  const stopRecorderQuietly = useCallback(async (recorder: VoiceRecorder) => {
    try {
      await recorder.stop();
    } catch (error) {
      logRecorderStopError(error);
    }
  }, []);

  // 【補足】非同期処理が完了した時点で、それが「今も有効な録音セッション」のものかを判定する。
  // キャンセルや新しい録音の開始で recorderRef / sessionIdRef が変わっていれば false。
  const isCurrentSession = useCallback(
    (recorder: VoiceRecorder, sessionId: number) =>
      recorderRef.current === recorder && sessionIdRef.current === sessionId,
    [],
  );

  // 【補足】ストリーミング接続でエラーが起きたら、タイマー・接続・録音器をすべて片付けて idle に戻し、エラーを表示する。
  const handleStreamError = useCallback(
    (recorder: VoiceRecorder, sessionId: number, error: Error) => {
      if (!isCurrentSession(recorder, sessionId)) {
        return;
      }
      clearReleaseTimer();
      clearPump();
      streamSessionRef.current?.abort();
      streamSessionRef.current = null;
      streamSessionPromiseRef.current = null;
      recorderRef.current = null;
      startPromiseRef.current = null;
      void stopRecorderQuietly(recorder);
      setVoiceStatus('idle');
      resetStreamUi();
      reportError(error);
    },
    [
      clearPump,
      clearReleaseTimer,
      isCurrentSession,
      reportError,
      resetStreamUi,
      setVoiceStatus,
      stopRecorderQuietly,
    ],
  );

  const updateAudioLevel = useCallback(
    (recorder: VoiceRecorder, sessionId: number) => {
      if (!isCurrentSession(recorder, sessionId)) return;
      const level = recorder.audioLevel?.();
      if (typeof level === 'number' && mountedRef.current) {
        setAudioLevelState(level);
      }
    },
    [isCurrentSession],
  );

  const startRecording = useCallback(
    (silenceDetection: boolean) => {
      // Permission is probed here rather than during warmup: on macOS an
      // undetermined TCC status is only worth reporting to someone who is
      // actually trying to record.
      // 権限の確認はウォームアップ時ではなくここで行う: macOS で TCC の状態が未決定であることは、
      // 実際に録音しようとしている人にだけ伝える価値があるため。
      // 【補足】録音開始の流れ:
      // 1. 新しい録音器とセッション番号を用意し、status を recording にする
      // 2. 前回の停止完了を待ってから recorder.start()（無音検知時は finalizeRef 経由で確定）
      // 3. 非ストリーミング: 100ms ごとに入力レベルだけ更新
      //    ストリーミング: 接続を開き、100ms ごとに drain() した PCM を session.pushAudio() で送る
      // 4. 途中で失敗したら（catch）後片付けして idle に戻す（"empty audio" はエラー表示しない）
      checkMicrophonePermission?.();
      const recorder = createRecorder();
      const sessionId = ++sessionIdRef.current;
      recorderRef.current = recorder;
      setVoiceStatus('recording');
      if (mountedRef.current) {
        setInterimText('');
        setAudioLevelState(0);
      }
      const startPromise = waitForPreviousStop(stopPromiseRef.current)
        .then(() =>
          Promise.resolve(
            recorder.start({
              silenceDetection,
              onAutoStop: () => finalizeRef.current(true),
            }),
          ),
        )
        .then(async () => {
          if (!isStreaming) {
            if (statusRef.current !== 'recording') {
              return;
            }
            pumpTimerRef.current = setInterval(() => {
              updateAudioLevel(recorder, sessionId);
            }, 100);
            return;
          }
          // Streaming: open the WS session and pump drained PCM into it while
          // recording, surfacing partial transcripts live.
          // ストリーミング: WS（WebSocket）セッションを開き、録音中は drain した PCM をそこへ送り込み、
          // 途中経過の文字起こしをリアルタイムに表示する。
          if (!isCurrentSession(recorder, sessionId)) {
            return;
          }
          if (recorder.supportsStreaming?.() === false) {
            throw new Error(
              'Streaming voice transcription requires native audio capture. Install/rebuild @qwen-code/audio-capture or switch voiceModel to qwen3-asr-flash for batch transcription.',
            );
          }
          const streamPromise = openStream!({
            onInterim: (text) => {
              if (mountedRef.current && isCurrentSession(recorder, sessionId)) {
                setInterimText(text);
              }
            },
            onError: (error) => handleStreamError(recorder, sessionId, error),
          });
          streamSessionPromiseRef.current = streamPromise;
          const session = await streamPromise;
          // 【補足】接続を待っている間にキャンセル・再録音されていたら、開いた接続と録音器を即座に閉じる。
          if (!isCurrentSession(recorder, sessionId)) {
            session.abort();
            void stopRecorderQuietly(recorder);
            return;
          }
          streamSessionRef.current = session;
          if (statusRef.current !== 'recording') {
            return;
          }
          pumpTimerRef.current = setInterval(() => {
            try {
              if (!isCurrentSession(recorder, sessionId)) return;
              const active = recorderRef.current;
              if (!active) return;
              const pcm = active.drain?.();
              if (pcm && pcm.length > 0) session.pushAudio(pcm);
              updateAudioLevel(active, sessionId);
            } catch (error) {
              // 【補足】drain/pushAudio の例外（ネイティブ録音の異常など）。定期タイマーを止め、
              // 接続（確立済み・確立待ちの両方）と録音器を閉じて idle に戻す。
              clearPump();
              clearReleaseTimer();
              const pendingStreamPromise = streamSessionRef.current
                ? null
                : streamSessionPromiseRef.current;
              streamSessionRef.current?.abort();
              streamSessionRef.current = null;
              streamSessionPromiseRef.current = null;
              void pendingStreamPromise
                ?.then((pendingSession) => pendingSession.abort())
                .catch(() => {});
              const active = recorderRef.current;
              recorderRef.current = null;
              startPromiseRef.current = null;
              if (active) {
                void stopRecorderQuietly(active);
              }
              setVoiceStatus('idle');
              resetStreamUi();
              reportError(error);
            }
          }, 100);
        });
      startPromiseRef.current = startPromise;
      void startPromise.catch((error: unknown) => {
        if (
          isCurrentSession(recorder, sessionId) &&
          statusRef.current === 'recording'
        ) {
          recorderRef.current = null;
          startPromiseRef.current = null;
          clearReleaseTimer();
          clearPump();
          void stopRecorderQuietly(recorder);
          streamSessionRef.current?.abort();
          streamSessionRef.current = null;
          void streamSessionPromiseRef.current
            ?.then((session) => session.abort())
            .catch(() => {});
          streamSessionPromiseRef.current = null;
          setVoiceStatus('idle');
          resetStreamUi();
          if (!(error instanceof Error && /empty audio/i.test(error.message))) {
            reportError(error);
          }
        }
      });
    },
    [
      checkMicrophonePermission,
      clearPump,
      clearReleaseTimer,
      createRecorder,
      handleStreamError,
      isCurrentSession,
      isStreaming,
      openStream,
      reportError,
      resetStreamUi,
      setVoiceStatus,
      stopRecorderQuietly,
      updateAudioLevel,
    ],
  );

  // Stop the active recorder, transcribe, and insert. In tap mode (submit) the
  // prompt is auto-submitted; in hold mode the transcript is inserted only.
  // 現在の録音器を止め、文字起こしして挿入する。tap モード（submit=true）ではプロンプトを自動送信し、
  // hold モードでは文字起こし結果を挿入するだけ。
  const finalize = useCallback(
    (submit: boolean) => {
      const recorder = recorderRef.current;
      // Single-shot guard: a tap-stop and the native silence auto-stop can both
      // fire. setVoiceStatus below flips statusRef synchronously, so the second
      // concurrent call sees a non-'recording' status here and bails — avoiding
      // a double recorder.stop() and the spurious "transcription failed" error.
      // 一回限りのガード: tap による停止とネイティブの無音自動停止が両方発火することがある。
      // 下の setVoiceStatus が statusRef を同期的に切り替えるため、並行する 2 回目の呼び出しはここで
      // 'recording' 以外の状態を見て抜ける — recorder.stop() の二重呼び出しと、誤った
      // 「文字起こし失敗」エラーを避けられる。
      if (!recorder || !voiceModel || statusRef.current !== 'recording') {
        return;
      }
      const sessionId = sessionIdRef.current;
      clearReleaseTimer();
      clearPump();
      const startPromise = startPromiseRef.current ?? Promise.resolve();
      const wasStreaming = isStreaming;
      setVoiceStatus('transcribing');
      void startPromise
        .then(async () => {
          const session =
            streamSessionRef.current ??
            (wasStreaming ? await streamSessionPromiseRef.current : null);
          if (session) {
            // Push any remaining audio, tear down the device, then flush the
            // stream and await the final transcript.
            // 残りの音声を送り、デバイスを解放してから、ストリームをフラッシュして最終結果を待つ。
            try {
              const pcm = recorder.drain?.();
              if (pcm && pcm.length > 0) session.pushAudio(pcm);
              await stopRecorderQuietly(recorder);
            } catch (error) {
              // drain()/pushAudio can throw (native crash); abort so the
              // WebSocket isn't left open until the server idle-timeout.
              // drain()/pushAudio は（ネイティブ側のクラッシュで）例外を投げることがある。abort して、
              // サーバーのアイドルタイムアウトまで WebSocket が開いたままにならないようにする。
              session.abort();
              throw error;
            }
            return session.finish();
          }
          // 【補足】バッチ型: 録音を止めて音声データ全体を取得し、文字起こし API に一括で送る。
          const audio = await recorder.stop();
          return transcribe(audio, { voiceModel });
        })
        .then(async (transcript) => {
          if (!mountedRef.current || !isCurrentSession(recorder, sessionId)) {
            return;
          }
          let finalText = transcript;
          if (refine) {
            const escaped = escapeAnsiCtrlCodes(transcript).trim();
            if (escaped) {
              // refine() never throws (falls back to its input), so a failed
              // cleanup still inserts the raw transcript.
              // refine() は例外を投げない（失敗時は入力をそのまま返す）ので、整形に失敗しても
              // 生の文字起こし結果は挿入される。
              setVoiceStatus('refining');
              const controller = new AbortController();
              refineAbortRef.current = controller;
              try {
                finalText = await refine(escaped, controller.signal);
              } finally {
                if (refineAbortRef.current === controller) {
                  refineAbortRef.current = null;
                }
              }
              // A cancel or a new recording during refinement invalidates this
              // result — drop it instead of inserting into a changed buffer.
              // 整形中のキャンセルや新しい録音はこの結果を無効にする — 変化したバッファへ挿入せず破棄する。
              if (
                !mountedRef.current ||
                !isCurrentSession(recorder, sessionId)
              ) {
                return;
              }
            }
          }
          const inserted = insertTranscript(buffer, finalText);
          if (submit && inserted !== null) {
            // Pass the resulting prompt text explicitly — buffer.text hasn't
            // re-rendered yet after the async insert.
            // 結果のプロンプトテキストを明示的に渡す — 非同期の挿入後、buffer.text はまだ再描画されていない。
            onSubmit?.(inserted);
          }
        })
        .catch((error: unknown) => {
          if (!isCurrentSession(recorder, sessionId)) {
            return;
          }
          if (wasStreaming) {
            void stopRecorderQuietly(recorder);
          }
          // A too-short/empty capture (quick tap, or cold-start race) isn't a
          // real failure — silently return to idle instead of a scary error.
          // 短すぎる／空の録音（素早いタップや初回起動時の競合）は本当の失敗ではない —
          // 怖いエラーを出さずに静かに idle へ戻る。
          if (error instanceof Error && /empty audio/i.test(error.message)) {
            return;
          }
          reportError(error);
        })
        .finally(() => {
          if (!isCurrentSession(recorder, sessionId)) return;
          recorderRef.current = null;
          streamSessionRef.current = null;
          streamSessionPromiseRef.current = null;
          startPromiseRef.current = null;
          setVoiceStatus('idle');
          resetStreamUi();
        });
    },
    [
      buffer,
      clearPump,
      clearReleaseTimer,
      isCurrentSession,
      stopRecorderQuietly,
      isStreaming,
      onSubmit,
      refine,
      reportError,
      resetStreamUi,
      setVoiceStatus,
      transcribe,
      voiceModel,
    ],
  );
  finalizeRef.current = finalize;

  // 【補足】録音のキャンセル。セッション番号を進めることで、進行中の非同期処理の結果をすべて無効化する。
  // 録音器の停止は非同期で行い、その Promise を stopPromiseRef に保持して、次の録音開始時に
  // waitForPreviousStop で完了を待てるようにする（デバイスの二重使用を避けるため）。
  const cancelRecording = useCallback(() => {
    sessionIdRef.current += 1;
    clearReleaseTimer();
    clearPump();
    // Cancel any in-flight transcript refinement; the bumped sessionId already
    // drops its result, this just stops the wasted request.
    // 進行中の文字起こし整形をキャンセルする。結果は進めた sessionId で既に破棄されるので、
    // これは無駄なリクエストを止めるだけ。
    refineAbortRef.current?.abort();
    refineAbortRef.current = null;
    const session = streamSessionRef.current;
    streamSessionRef.current = null;
    session?.abort();
    void streamSessionPromiseRef.current
      ?.then((pendingSession) => pendingSession.abort())
      .catch(() => {});
    streamSessionPromiseRef.current = null;
    resetStreamUi();
    const recorder = recorderRef.current;
    setVoiceStatus('idle');
    if (!recorder) {
      return;
    }

    const startPromise = startPromiseRef.current ?? Promise.resolve();
    recorderRef.current = null;
    startPromiseRef.current = null;
    const stopPromise = startPromise
      .then(async () => {
        await recorder.stop();
      })
      .catch(logRecorderStopError)
      .finally(() => {
        if (recorderRef.current === null) {
          setVoiceStatus('idle');
        }
      });
    stopPromiseRef.current = stopPromise;
    void stopPromise.finally(() => {
      if (stopPromiseRef.current === stopPromise) {
        stopPromiseRef.current = null;
      }
    });
  }, [clearPump, clearReleaseTimer, resetStreamUi, setVoiceStatus]);
  cancelRecordingRef.current = cancelRecording;

  // 【補足】hold モード用の「キーが離された」推定タイマー。リピート入力のたびにセットし直され、
  // 指定時間内に次の入力が無ければ finalize(false)（挿入のみ・送信しない）を呼ぶ。
  const armReleaseTimer = useCallback(
    (ms: number) => {
      clearReleaseTimer();
      releaseTimerRef.current = setTimeout(() => {
        releaseTimerRef.current = null;
        finalizeRef.current(false);
      }, ms);
    },
    [clearReleaseTimer],
  );

  // Preload the recorder backend when voice turns on, so the first keypress
  // isn't delayed by a cold native-module load (which would otherwise race the
  // hold-release timer and capture nothing).
  // 音声入力が有効になったら録音バックエンドを事前読み込みし、最初のキー押下がネイティブモジュールの
  // 初回読み込みで遅れないようにする（遅れると hold の離し判定タイマーと競合し、何も録音できない）。
  useEffect(() => {
    if (enabled && voiceModel) {
      void Promise.resolve(warmup?.()).catch(() => {});
    }
  }, [enabled, voiceModel, warmup]);

  // 【補足】設定で音声入力が無効化された、またはモデルが外された場合は進行中の録音を取り消す。
  useEffect(() => {
    if (enabled && voiceModel) {
      return;
    }
    cancelRecording();
  }, [cancelRecording, enabled, voiceModel]);

  useEffect(() => {
    // Reset on (re)mount so StrictMode's mount→unmount→remount (active when
    // DEBUG is set) doesn't leave mountedRef stuck false, which would no-op
    // every gated setState and freeze the voice UI.
    // （再）マウント時にリセットする。StrictMode の「マウント→アンマウント→再マウント」（DEBUG 設定時に有効）で
    // mountedRef が false のまま残ると、ガード付きの setState がすべて何もしなくなり、音声 UI が固まるため。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRecordingRef.current();
    };
  }, []);

  // 【補足】入力プロンプトから全キー入力が渡される。戻り値 true は「このキーは音声入力が処理した」の意味で、
  // 呼び出し側はそれ以上（通常の文字入力など）処理しない。
  // - push-to-talk キー以外: 録音・処理中に Esc / Ctrl+C ならキャンセル、それ以外は false（素通し）
  // - idle で押下: エラー直後の待ち時間中は無視。hold なら録音開始＋離し判定タイマー、tap なら無音検知付きで録音開始
  // - recording 中の押下: hold ならオートリピートとしてタイマー延長、tap なら停止して送信
  // - transcribing / refining 中の押下: 何もせず true（キーを飲み込む）
  const handleKeypress = useCallback(
    (key: Key): boolean => {
      if (
        !enabled ||
        !voiceModel ||
        !keyMatchers[Command.VOICE_PUSH_TO_TALK](key)
      ) {
        if (statusRef.current !== 'idle' && isCancelKey(key)) {
          cancelRecording();
          return true;
        }
        return false;
      }

      if (statusRef.current === 'idle') {
        if (Date.now() < retryAfterErrorAtRef.current) {
          return true;
        }
        if (mode === 'hold') {
          startRecording(false);
          armReleaseTimer(HOLD_FIRST_PRESS_RELEASE_MS);
        } else {
          startRecording(true);
        }
        return true;
      }

      if (statusRef.current === 'recording') {
        if (mode === 'hold') {
          // Auto-repeat keypress while held: keep alive until repeats stop.
          // 押し続けている間のオートリピート入力: リピートが止まるまで録音を継続する。
          armReleaseTimer(HOLD_REPEAT_RELEASE_MS);
        } else {
          finalize(true);
        }
        return true;
      }

      return true;
    },
    [
      armReleaseTimer,
      cancelRecording,
      enabled,
      finalize,
      mode,
      startRecording,
      voiceModel,
    ],
  );

  return { status, interimText, audioLevel, handleKeypress };
}
