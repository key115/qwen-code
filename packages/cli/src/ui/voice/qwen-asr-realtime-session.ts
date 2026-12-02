/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import WebSocket from 'ws';
import type {
  SocketLike,
  VoiceStreamCallbacks,
  VoiceStreamConfig,
  VoiceStreamSession,
} from './voice-stream-session.js';
import { deriveWebSocketBase } from './voice-stream-session.js';
import { escapeAnsiCtrlCodes } from '../utils/textUtils.js';

// 【補足】このファイルの役割: Qwen ASR realtime（DashScope の `/api-ws/v1/realtime` エンドポイント、
// OpenAI Realtime API に似た JSON イベント形式）によるストリーミング音声認識セッションを開く。
// voice-stream-session.ts（paraformer 等の「タスク」プロトコル版）と同じ VoiceStreamSession インターフェースを返すので、
// 呼び出し元（ui/hooks/use-prompt-voice-input.ts、serve/voice/voice-ws.ts）はモデルに応じて両者を切り替えるだけでよい。
// プロトコルの流れ:
//   1. 接続 → サーバーの session.created を受けて session.update（PCM 16kHz・言語・キーワード・ターン検出なし）を送る
//   2. session.updated でセッション確立 → Promise を resolve
//   3. pushAudio() は PCM を base64 にして input_audio_buffer.append で送る（タスク版と違い JSON テキストで送る）
//   4. 途中結果（...transcription.text）と確定結果（...transcription.completed）を受け取る
//   5. finish() で input_audio_buffer.commit と session.finish を送り、session.finished で全文を確定する

// 【補足】依存注入（テスト用 WebSocket 生成関数）と接続中断用の AbortSignal。
export interface QwenRealtimeDeps {
  createWebSocket?: (
    url: string,
    options: { headers: Record<string, string> },
  ) => SocketLike;
  abortSignal?: AbortSignal;
}

// 【補足】各定数の意味は voice-stream-session.ts と同じ（接続/終了待ちタイムアウト、送信バッファ上限、エラー文の最大長）。
const CONNECT_TIMEOUT_MS = 8000;
const FINISH_TIMEOUT_MS = 60_000;
const MAX_BUFFERED_AUDIO_BYTES = 1024 * 1024;
const MAX_SERVER_ERROR_MESSAGE_LENGTH = 200;
const debugLogger = createDebugLogger('VOICE_QWEN_REALTIME');

// 【補足】接続先 URL を作る。例: ベース URL が https://dashscope.aliyuncs.com/compatible-mode/v1、
// モデルが qwen3-asr-flash-realtime なら、接続先は
// wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime になる。
export function deriveQwenRealtimeUrl(baseUrl: string, model: string): string {
  return `${deriveWebSocketBase(baseUrl)}/api-ws/v1/realtime?model=${encodeURIComponent(model)}`;
}

// 【補足】確定済みテキストに次の確定文を空白区切りで追加する（空文字は無視）。
function appendTranscript(existing: string, next: string): string {
  const text = next.trim();
  if (!text) return existing;
  return existing ? `${existing} ${text}` : text;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// 【補足】サーバーのエラー文から ANSI 制御コードを無害化し、長さを制限する（端末表示の安全のため）。
function formatServerErrorMessage(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : 'Qwen ASR realtime failed.';
  return escapeAnsiCtrlCodes(text).slice(0, MAX_SERVER_ERROR_MESSAGE_LENGTH);
}

export function openQwenAsrRealtimeStream(
  config: VoiceStreamConfig,
  callbacks: VoiceStreamCallbacks = {},
  deps: QwenRealtimeDeps = {},
): Promise<VoiceStreamSession> {
  const createWebSocket =
    deps.createWebSocket ??
    ((url, options) =>
      new WebSocket(url, {
        headers: options.headers,
      }) as unknown as SocketLike);

  return new Promise<VoiceStreamSession>((resolve, reject) => {
    if (deps.abortSignal?.aborted) {
      reject(new Error('Voice stream opening was aborted.'));
      return;
    }
    const ws = createWebSocket(
      deriveQwenRealtimeUrl(config.baseUrl, config.model),
      {
        headers: config.apiKey
          ? { Authorization: `Bearer ${config.apiKey}` }
          : {},
      },
    );
    // 【補足】状態変数: opened = session.updated 受信済み、openSettled = 接続の Promise を決着済み、
    // committed = 確定済みテキスト、finish* = finish() 用の Promise・resolve/reject・タイマー、
    // finishedTranscript = 完了した全文、terminalError = finish() 前の致命的エラー、
    // failed = 終了済み（失敗だけでなく session.finished による正常終了でも true にして以後のイベントを無視する）。
    let opened = false;
    let openSettled = false;
    let committed = '';
    let finishPromise: Promise<string> | null = null;
    let finishResolve: ((text: string) => void) | null = null;
    let finishReject: ((error: unknown) => void) | null = null;
    let finishTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let finishedTranscript: string | null = null;
    let terminalError: Error | null = null;
    let failed = false;
    let backpressureWarned = false;
    let onAbort: (() => void) | undefined;

    const removeAbortListener = () => {
      if (!onAbort) return;
      deps.abortSignal?.removeEventListener('abort', onAbort);
      onAbort = undefined;
    };

    // 【補足】すべてのクライアントイベントに一意の event_id を付けて JSON で送る。
    const sendJson = (body: Record<string, unknown>) => {
      ws.send(JSON.stringify({ event_id: randomUUID(), ...body }));
    };

    const close = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
        // 無視する（既に閉じている等で close() が失敗しても問題ない）
      }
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

    // 【補足】失敗処理の集約。通知先: finish() 待ち中 → その Promise を reject / 確立前 → 接続の Promise を reject /
    // 録音中 → terminalError に保持して onError コールバック。
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      removeAbortListener();
      const normalized = toError(error);
      clearConnectTimer();
      clearFinishTimer();
      close();
      if (finishReject) {
        finishReject(normalized);
        finishResolve = null;
        finishReject = null;
        return;
      }
      if (!openSettled) {
        openSettled = true;
        reject(normalized);
        return;
      }
      terminalError = normalized;
      callbacks.onError?.(normalized);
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
      if (!opened) fail(new Error('Qwen ASR realtime connection timed out.'));
    }, CONNECT_TIMEOUT_MS);

    // 【補足】セッション設定。turn_detection: null はサーバー側の発話区間検出（VAD）による自動区切りを無効にし、
    // クライアントが commit したときだけ確定させる設定。corpus_text はキーワード（keyterms）による認識補正用の文脈。
    const sendSessionUpdate = () => {
      sendJson({
        type: 'session.update',
        session: {
          input_audio_format: 'pcm',
          sample_rate: 16000,
          input_audio_transcription: {
            ...(config.language ? { language: config.language } : {}),
            ...(config.keytermsContext
              ? { corpus_text: config.keytermsContext }
              : {}),
          },
          turn_detection: null,
        },
      });
    };

    // 【補足】バイナリメッセージは無視し、テキスト（JSON）イベントを type で振り分ける。
    ws.on('message', (...args: unknown[]) => {
      const data = args[0];
      const isBinary = args[1] === true;
      if (isBinary) return;
      let msg: {
        type?: string;
        text?: unknown;
        stash?: unknown;
        transcript?: unknown;
        error?: { code?: string; message?: string; param?: string };
      };
      try {
        msg = JSON.parse(String(data));
      } catch (error) {
        debugLogger.warn(
          '[voice] failed to parse Qwen ASR realtime message:',
          error,
        );
        return;
      }

      switch (msg.type) {
        case 'session.created':
          sendSessionUpdate();
          break;
        case 'session.updated':
          opened = true;
          openSettled = true;
          clearConnectTimer();
          resolve({
            // 【補足】背圧（送信待ちが 1MB 超）なら音声を捨てる。警告は捨て始めの 1 回だけ。
            pushAudio: (pcm) => {
              if (ws.readyState !== ws.OPEN || pcm.length === 0) return;
              if ((ws.bufferedAmount ?? 0) > MAX_BUFFERED_AUDIO_BYTES) {
                if (!backpressureWarned) {
                  backpressureWarned = true;
                  debugLogger.warn(
                    '[voice] dropping Qwen ASR realtime audio due to socket backpressure.',
                  );
                }
                return;
              }
              backpressureWarned = false;
              sendJson({
                type: 'input_audio_buffer.append',
                audio: Buffer.from(pcm).toString('base64'),
              });
            },
            // 【補足】冪等な終了処理。完了済み/失敗済みなら即決着、それ以外は commit + session.finish を送って
            // session.finished を最大 60 秒待つ。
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
                  fail(new Error('Qwen ASR realtime finish timed out.'));
                }, FINISH_TIMEOUT_MS);
                try {
                  sendJson({ type: 'input_audio_buffer.commit' });
                  sendJson({ type: 'session.finish' });
                } catch (error) {
                  fail(error);
                }
              });
              return finishPromise;
            },
            abort: close,
          });
          break;
        // 【補足】途中結果: text（確定寄りの部分）+ stash（まだ変わりうる部分）をプレビューとして、
        // 確定済みテキストの後ろに付けて通知する。committed 自体は更新しない。
        case 'conversation.item.input_audio_transcription.text': {
          const text = typeof msg.text === 'string' ? msg.text : '';
          const stash = typeof msg.stash === 'string' ? msg.stash : '';
          const preview = `${text}${stash}`.trim();
          callbacks.onInterim?.([committed, preview].filter(Boolean).join(' '));
          break;
        }
        case 'conversation.item.input_audio_transcription.completed':
          if (typeof msg.transcript === 'string') {
            committed = appendTranscript(committed, msg.transcript);
            callbacks.onInterim?.(committed);
          }
          break;
        case 'conversation.item.input_audio_transcription.failed':
          fail(
            new Error(
              formatServerErrorMessage(
                msg.error?.message ??
                  msg.error?.code ??
                  'Qwen ASR realtime transcription failed.',
              ),
            ),
          );
          break;
        // 【補足】正常終了。failed を true にして以後のイベント（close など）でエラー扱いされないようにし、全文で resolve する。
        case 'session.finished':
          if (!openSettled) {
            fail(
              new Error(
                'Qwen ASR realtime session finished before it was ready.',
              ),
            );
            break;
          }
          failed = true;
          removeAbortListener();
          clearFinishTimer();
          finishedTranscript = committed.trim();
          finishResolve?.(finishedTranscript);
          finishResolve = null;
          finishReject = null;
          close();
          break;
        case 'error':
          fail(
            new Error(
              formatServerErrorMessage(
                msg.error?.message ??
                  msg.error?.code ??
                  'Qwen ASR realtime request failed.',
              ),
            ),
          );
          break;
        default:
          break;
      }
    });

    ws.on('error', fail);
    // 【補足】終了済み（failed）以外での切断は、段階に応じて接続失敗 / finish の失敗 / onError として通知する。
    ws.on('close', () => {
      removeAbortListener();
      clearConnectTimer();
      clearFinishTimer();
      if (failed) return;
      if (!openSettled) {
        openSettled = true;
        reject(new Error('Qwen ASR realtime connection closed.'));
        return;
      }
      if (finishReject) {
        finishReject(
          new Error(
            'Qwen ASR realtime connection closed unexpectedly. Transcript may be incomplete.',
          ),
        );
        finishResolve = null;
        finishReject = null;
      } else {
        const error = new Error(
          'Qwen ASR realtime connection closed unexpectedly. Transcript may be incomplete.',
        );
        terminalError ??= error;
        callbacks.onError?.(terminalError);
      }
    });
  });
}
