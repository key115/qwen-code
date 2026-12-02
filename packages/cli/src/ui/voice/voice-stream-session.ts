/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import WebSocket from 'ws';
import { escapeAnsiCtrlCodes } from '../utils/textUtils.js';

// Streaming ASR over the DashScope realtime "task" WebSocket protocol
// (paraformer-realtime / fun-asr-realtime). Audio is pushed as raw binary PCM
// (s16le, 16 kHz, mono) and transcripts arrive as `result-generated` events;
// `payload.output.sentence.sentence_end` marks a finalized sentence.
//
// 日本語
// DashScope のリアルタイム「タスク」WebSocket プロトコル（paraformer-realtime / fun-asr-realtime）によるストリーミング音声認識（ASR）。
// 音声は生のバイナリ PCM（s16le・16 kHz・モノラル）として送り、文字起こしは `result-generated` イベントで届く。
// `payload.output.sentence.sentence_end` が確定した文を示す。
//
// 【補足】このファイルの役割: 録音しながら音声を逐次送り、途中経過（interim）を受け取るストリーミング認識セッションを開く。
// 呼び出し元: ui/hooks/use-prompt-voice-input.ts、serve/voice/voice-ws.ts（Qwen ASR realtime 系モデルでは
// 代わりに qwen-asr-realtime-session.ts の openQwenAsrRealtimeStream() を使う）。共通の型（VoiceStreamConfig など）もここで定義。
// プロトコルの流れ:
//   1. WebSocket 接続 → 'open' で run-task（タスク開始要求）を送る
//   2. サーバーの task-started でセッション確立 → Promise を VoiceStreamSession で resolve
//   3. pushAudio() でバイナリ PCM を送り続け、result-generated で途中/確定テキストを受け取る
//   4. finish() で finish-task を送り、task-finished で全文を確定して返す

// 【補足】ストリーム接続の設定（use-prompt-voice-input.ts 等が services/voice-transcriber.ts の設定解決結果から作る）。
export interface VoiceStreamConfig {
  /** HTTPS base URL of the configured provider; its host derives the wss URL. （設定済みプロバイダーの HTTPS ベース URL。このホストから wss の URL を導出する） */
  baseUrl: string;
  apiKey?: string;
  /** A realtime model id, e.g. paraformer-realtime-v2 / fun-asr-realtime. （リアルタイム用モデル ID。例: paraformer-realtime-v2 / fun-asr-realtime） */
  model: string;
  /** Optional BCP-47-ish language code (paraformer language_hints). （任意: BCP-47 風の言語コード（paraformer の language_hints に渡す）） */
  language?: string;
  /** Optional contextual bias text for providers that support corpus prompts. （任意: コーパスプロンプトに対応するプロバイダー向けの、認識を特定語句に寄せる文脈テキスト） */
  keytermsContext?: string;
}

export interface VoiceStreamCallbacks {
  /** The full running transcript (committed sentences + current partial). （進行中の文字起こし全体（確定済みの文 + 現在の途中結果）） */
  onInterim?: (text: string) => void;
  /** Terminal stream errors that arrive while recording, before finish(). （録音中・finish() 前に届いた、ストリームを終わらせる致命的エラー） */
  onError?: (error: Error) => void;
}

// 【補足】確立済みセッションの操作: pushAudio = PCM 送信、finish = 終了して全文を得る、abort = 即切断（結果は破棄）。
export interface VoiceStreamSession {
  pushAudio: (pcm: Uint8Array) => void;
  /** Flush, wait for the final result, and return the full transcript. （送信済みの音声を確定させ、最終結果を待って全文を返す） */
  finish: () => Promise<string>;
  abort: () => void;
}

// 【補足】ws ライブラリの WebSocket のうち、このファイルで使う部分だけを抜き出した構造的な型。
// TypeScript は構造的型付け（structural typing）なので、同じ形を持つテスト用の偽ソケットもそのまま渡せる。
export interface SocketLike {
  readyState: number;
  OPEN: number;
  bufferedAmount?: number;
  send: (data: string | Uint8Array) => void;
  close: () => void;
  on: (event: string, cb: (...args: unknown[]) => void) => void;
}

// 【補足】依存注入（テストでの WebSocket 差し替え）と、接続処理を中断するための AbortSignal。
export interface VoiceStreamDeps {
  createWebSocket?: (
    url: string,
    options: { headers: Record<string, string> },
  ) => SocketLike;
  abortSignal?: AbortSignal;
}

// 【補足】接続（task-started まで）のタイムアウト / finish 後の最終結果待ちのタイムアウト /
// 送信待ちバッファの上限（超えたら音声を捨てる＝背圧（backpressure）対策）/ サーバーエラーメッセージの表示上限文字数。
const CONNECT_TIMEOUT_MS = 8000;
const FINISH_TIMEOUT_MS = 60_000;
const MAX_BUFFERED_AUDIO_BYTES = 1024 * 1024;
const MAX_SERVER_ERROR_MESSAGE_LENGTH = 200;
const debugLogger = createDebugLogger('VOICE_STREAM_SESSION');

// 【補足】HTTP(S) のベース URL から WebSocket のベース URL を作る（https → wss、http → ws）。
// OpenAI 互換エンドポイントの末尾 `/compatible-mode/v1` や `/v1` を取り除き、プロバイダーのルートに戻す。
// 例: https://dashscope.aliyuncs.com/compatible-mode/v1 → wss://dashscope.aliyuncs.com
export function deriveWebSocketBase(baseUrl: string): string {
  const url = new URL(baseUrl);
  const wsScheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let prefix = url.pathname.replace(/\/+$/, '');
  if (prefix.endsWith('/compatible-mode/v1')) {
    prefix = prefix.slice(0, -'/compatible-mode/v1'.length);
  } else if (prefix.endsWith('/v1')) {
    prefix = prefix.slice(0, -'/v1'.length);
  }
  return `${wsScheme}//${url.host}${prefix}`;
}

export function deriveStreamUrl(baseUrl: string): string {
  return `${deriveWebSocketBase(baseUrl)}/api-ws/v1/inference`;
}

// 【補足】サーバーからのエラー文を表示用に整える。ANSI 制御コードをエスケープして端末表示の乗っ取りを防ぎ、長さも制限する。
function formatServerErrorMessage(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : 'unknown';
  return escapeAnsiCtrlCodes(text).slice(0, MAX_SERVER_ERROR_MESSAGE_LENGTH);
}

export function openVoiceStream(
  config: VoiceStreamConfig,
  callbacks: VoiceStreamCallbacks = {},
  deps: VoiceStreamDeps = {},
): Promise<VoiceStreamSession> {
  const createWebSocket =
    deps.createWebSocket ??
    ((url, options) =>
      new WebSocket(url, {
        headers: options.headers,
      }) as unknown as SocketLike);

  // 【補足】戻り値の Promise は「セッションが確立した（task-started）」時点で resolve し、確立前の失敗で reject する。
  // 状態変数: started = タスク開始済み、settled = 終了（成功・失敗とも）済みで以後のイベントを無視する、
  // committed = 確定済みの文の連結、finish* = finish() の Promise とその resolve/reject・タイマー、
  // terminalError = finish() 前に起きた致命的エラー（後で finish() が呼ばれたら即 reject するため保持）。
  return new Promise<VoiceStreamSession>((resolve, reject) => {
    if (deps.abortSignal?.aborted) {
      reject(new Error('Voice stream opening was aborted.'));
      return;
    }
    const streamUrl = deriveStreamUrl(config.baseUrl);
    const ws = createWebSocket(streamUrl, {
      headers: config.apiKey
        ? { Authorization: `Bearer ${config.apiKey}` }
        : {},
    });
    const taskId = randomUUID();
    let started = false;
    let settled = false;
    let committed = '';
    let finishPromise: Promise<string> | null = null;
    let finishResolve: ((text: string) => void) | null = null;
    let finishReject: ((error: unknown) => void) | null = null;
    let finishTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let terminalError: Error | null = null;
    let finishedTranscript: string | null = null;
    let backpressureWarned = false;
    let onAbort: (() => void) | undefined;

    const removeAbortListener = () => {
      if (!onAbort) return;
      deps.abortSignal?.removeEventListener('abort', onAbort);
      onAbort = undefined;
    };

    const clearFinishTimer = () => {
      if (finishTimer) {
        clearTimeout(finishTimer);
        finishTimer = null;
      }
    };

    const clearConnectTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    // 【補足】失敗処理を 1 か所に集約。誰に通知するかは段階で変わる:
    // finish() 待ち中 → finish の Promise を reject / 確立前 → 接続の Promise を reject / 録音中 → onError コールバック。
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      const normalized =
        error instanceof Error ? error : new Error(String(error));
      clearConnectTimer();
      clearFinishTimer();
      try {
        ws.close();
      } catch {
        /* ignore */
        // 無視する（既に閉じている等で close() が失敗しても問題ない）
      }
      if (finishReject) {
        finishReject(normalized);
        finishResolve = null;
        finishReject = null;
      } else {
        terminalError = normalized;
        if (!started) {
          reject(normalized);
        } else {
          callbacks.onError?.(normalized);
        }
      }
    };

    if (deps.abortSignal) {
      onAbort = () => fail(new Error('Voice stream opening was aborted.'));
      if (deps.abortSignal.aborted) {
        onAbort();
        return;
      }
      deps.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    connectTimer = setTimeout(() => {
      if (!started) fail(new Error('Voice stream connection timed out.'));
    }, CONNECT_TIMEOUT_MS);

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
          payload: {
            task_group: 'audio',
            task: 'asr',
            function: 'recognition',
            model: config.model,
            parameters: {
              format: 'pcm',
              sample_rate: 16000,
              ...(config.language ? { language_hints: [config.language] } : {}),
            },
            input: {},
          },
        }),
      );
    });

    ws.on('message', (...args: unknown[]) => {
      const data = args[0];
      const isBinary = args[1] === true;
      if (isBinary) return;
      let msg: {
        header?: {
          event?: string;
          error_code?: string;
          error_message?: string;
        };
        payload?: {
          output?: {
            sentence?: {
              text?: unknown;
              sentence_end?: boolean;
              heartbeat?: boolean;
            };
          };
        };
      };
      try {
        msg = JSON.parse(String(data));
      } catch (error) {
        debugLogger.warn('[voice] failed to parse stream message:', error);
        return;
      }
      const event = msg.header?.event;
      if (event === 'task-started') {
        started = true;
        clearConnectTimer();
        resolve({
          // 【補足】送信待ちデータ（bufferedAmount）が上限を超えていたら、その音声は捨てる（メモリ肥大防止）。
          // 警告ログは捨て始めた最初の 1 回だけ出し、送信が再開できたらフラグを戻す。
          pushAudio: (pcm) => {
            if (
              ws.readyState === ws.OPEN &&
              pcm.length > 0 &&
              (ws.bufferedAmount ?? 0) <= MAX_BUFFERED_AUDIO_BYTES
            ) {
              backpressureWarned = false;
              ws.send(pcm);
            } else if (pcm.length > 0 && !backpressureWarned) {
              backpressureWarned = true;
              debugLogger.warn(
                '[voice] dropping DashScope audio due to socket backpressure',
              );
            }
          },
          // 【補足】冪等（何度呼んでも同じ Promise を返す）。既に完了・失敗していれば即座に結果を返し、
          // そうでなければ finish-task を送って task-finished を最大 60 秒待つ。
          finish: () => {
            if (finishPromise) return finishPromise;
            finishPromise = new Promise<string>((res, rej) => {
              if (finishedTranscript !== null) {
                res(finishedTranscript);
                return;
              }
              if (terminalError) {
                rej(terminalError);
                return;
              }
              finishResolve = res;
              finishReject = rej;
              finishTimer = setTimeout(() => {
                fail(new Error('Voice stream finish timed out.'));
              }, FINISH_TIMEOUT_MS);
              try {
                ws.send(
                  JSON.stringify({
                    header: {
                      action: 'finish-task',
                      task_id: taskId,
                      streaming: 'duplex',
                    },
                    payload: { input: {} },
                  }),
                );
              } catch (error) {
                fail(error);
              }
            });
            return finishPromise;
          },
          abort: () => {
            try {
              ws.close();
            } catch {
              /* ignore */
              // 無視する（既に閉じている等で close() が失敗しても問題ない）
            }
          },
        });
      } else if (event === 'result-generated') {
        // 【補足】heartbeat（生存確認）は無視。sentence_end なら確定文として committed に追加し、
        // そうでなければ「確定済み + 途中の文」を一時表示用に通知する（committed は変えない）。
        const sentence = msg.payload?.output?.sentence;
        if (
          sentence &&
          !sentence.heartbeat &&
          typeof sentence.text === 'string'
        ) {
          if (sentence.sentence_end) {
            committed = committed
              ? `${committed} ${sentence.text}`
              : sentence.text;
            callbacks.onInterim?.(committed);
          } else {
            const running = committed
              ? `${committed} ${sentence.text}`
              : sentence.text;
            callbacks.onInterim?.(running);
          }
        }
      } else if (event === 'task-finished') {
        if (!started) {
          // Out-of-order finish before task-started: the connect promise only
          // resolves on task-started, so reject it instead of hanging forever.
          //
          // 日本語
          // task-started より前に finish が届いた（順序の乱れ）: 接続の Promise は task-started でしか
          // resolve されないので、永遠に待ち続けないよう reject する。
          fail(new Error('Voice stream finished before it started.'));
          return;
        }
        finishedTranscript = committed.trim();
        settled = true;
        removeAbortListener();
        clearConnectTimer();
        clearFinishTimer();
        try {
          ws.close();
        } catch {
          /* ignore */
          // 無視する（既に閉じている等で close() が失敗しても問題ない）
        }
        finishResolve?.(finishedTranscript);
        finishResolve = null;
        finishReject = null;
      } else if (event === 'task-failed') {
        clearConnectTimer();
        fail(
          new Error(
            `Voice stream failed at ${streamUrl} task ${taskId} (${msg.header?.error_code ?? 'error'}): ${formatServerErrorMessage(
              msg.header?.error_message,
            )}`,
          ),
        );
      }
    });

    ws.on('error', (...args: unknown[]) => {
      clearConnectTimer();
      const error = args[0];
      fail(error instanceof Error ? error : new Error(String(error)));
    });

    // 【補足】正常完了（settled 済み）以外での切断を、段階に応じたエラーとして通知する。
    ws.on('close', () => {
      removeAbortListener();
      clearConnectTimer();
      clearFinishTimer();
      if (settled) return;
      if (started && finishReject) {
        settled = true;
        finishReject(
          new Error(
            'Voice stream connection closed unexpectedly. Transcript may be incomplete.',
          ),
        );
        finishResolve = null;
        finishReject = null;
      } else if (!started) {
        fail(new Error('Voice stream closed before it started.'));
      } else {
        const err = new Error(
          'Voice stream connection closed unexpectedly. Transcript may be incomplete.',
        );
        terminalError ??= err;
        callbacks.onError?.(err);
      }
    });
  });
}
