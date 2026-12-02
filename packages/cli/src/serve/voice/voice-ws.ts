/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage } from 'node:http';
import type { RawData, WebSocket } from 'ws';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import {
  loadDaemonVoiceContext,
  type DaemonVoiceContext,
} from './resolve-voice-config.js';
import {
  assertVoiceBaseUrlNetworkAllowed,
  resolveVoiceStreamConfig,
  transcribeVoiceAudio,
} from '../../services/voice-transcriber.js';
import { openVoiceStream } from '../../ui/voice/voice-stream-session.js';
import { openQwenAsrRealtimeStream } from '../../ui/voice/qwen-asr-realtime-session.js';
import { openVoiceStreamWithRetry } from '../../ui/voice/voice-stream-retry.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type {
  VoiceStreamCallbacks,
  VoiceStreamSession,
} from '../../ui/voice/voice-stream-session.js';
import {
  MAX_CONCURRENT_VOICE_SESSIONS,
  type VoiceAdmissionLease,
  type VoiceAdmissionResult,
  VoiceLeaseAbortError,
} from './workspace-voice-coordinator.js';

// 【補足】このファイルの役割: デーモンの `/voice/stream` WebSocket の接続ハンドラーを作る。
// ブラウザから PCM 音声を受け取り、音声認識（ASR: Automatic Speech Recognition）
// プロバイダーへ中継して文字起こし結果を返す。
// - 呼び出し元: serve/server.ts（プライマリワークスペース用と、各ワークスペースランタイム用の
//   2 か所で createVoiceWsConnectionHandler() を呼ぶ）。
// - 設定解決: ./resolve-voice-config.ts、同時実行管理: ./workspace-voice-coordinator.ts。
// - 実際の ASR 通信は CLI の音声入力と共通の実装（ui/voice/*, services/voice-transcriber.ts）を再利用する。
// - 2 つの動作モード:
//   - ストリーミング（リアルタイムモデル）: 上流 ASR と WebSocket を張り、音声を逐次送って途中結果（interim）を返す。
//   - バッチ（非リアルタイムモデル）: 音声をメモリにためて、stop 時に WAV 化して一括で文字起こしする。
const debugLogger = createDebugLogger('VOICE_WS');

// Qwen-ASR caps each audio file at 10 MB / ~5 minutes; guard the batch buffer
// before WAV-encoding so an overlong stream fails with a clear message.
// Qwen-ASR は 1 ファイルあたり 10 MB / 約 5 分が上限。WAV 化の前にバッチ用バッファを
// 検査し、長すぎる録音は分かりやすいメッセージで失敗させる。
const MAX_BATCH_AUDIO_BYTES = 10 * 1024 * 1024;
// 【補足】処理待ちキューに積める音声の上限（バッチ上限の 2 倍）。処理が追いつかない場合に
// メモリを使い果たさないための保護。
const MAX_QUEUED_AUDIO_BYTES = MAX_BATCH_AUDIO_BYTES * 2;
// Hard cap on a single voice connection so a client that opens the socket and
// never sends `stop` can't pin an upstream ASR session indefinitely.
// 1 接続あたりの絶対的な時間上限（6 分）。ソケットを開いたまま `stop` を送らない
// クライアントが上流の ASR セッションを無期限に占有できないようにする。
const MAX_CONNECTION_MS = 6 * 60_000;
// 【補足】クライアントに返す汎用エラー文。上流エラーの詳細（URL や認証情報を含みうる）は
// debugLogger にだけ出し、クライアントには漏らさない。
const GENERIC_TRANSCRIPTION_ERROR =
  'Voice transcription failed. Please try again.';
// 【補足】resolve-voice-config.ts の loadDaemonVoiceContext() が投げるメッセージと同一。
// このメッセージだけはそのままクライアントに見せる（voiceConfigErrorMessage 参照）。
const NO_VOICE_MODEL_ERROR = 'No voice model is configured for this workspace.';

// Audio is 16 kHz mono signed-16-bit PCM. Browser capture sends raw frames; the
// batch transcription path (non-streaming models) wants a WAV container.
// 音声は 16 kHz・モノラル・符号付き 16 ビットの PCM。ブラウザは生フレームを送るが、
// バッチ文字起こし（非ストリーミングモデル）には WAV コンテナが必要。
const SAMPLE_RATE = 16_000;

// 【補足】生 PCM の前に 44 バイトの WAV（RIFF）ヘッダーを付ける。数値はすべてリトルエンディアン（LE）。
// 36 + dataLen は「RIFF チャンク全体のサイズ - 8」（ヘッダー残り 36 バイト + 音声データ）。
function encodeWav(pcm: Uint8Array): Uint8Array {
  const header = Buffer.alloc(44);
  const dataLen = pcm.byteLength;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM fmt chunk size （PCM の fmt チャンクサイズ）
  header.writeUInt16LE(1, 20); // audio format = PCM （音声フォーマット = PCM）
  header.writeUInt16LE(1, 22); // channels = mono （チャンネル数 = モノラル）
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate (mono, 16-bit) （1 秒あたりのバイト数。モノラル・16 ビット）
  header.writeUInt16LE(2, 32); // block align （ブロックアライン = 1 サンプルのバイト数）
  header.writeUInt16LE(16, 34); // bits per sample （サンプルあたりのビット数）
  header.write('data', 36);
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}

/** Injection seams for unit tests; production uses the reused CLI pipeline. （単体テスト用の差し替え口。本番では CLI と共用のパイプラインを使う） */
// 【補足】各項目は省略可能（`?:`）で、省略時は下の default* 実装が使われる。
// - loadContext: 音声設定の読込（既定は loadDaemonVoiceContext）
// - env / isWorkspaceTrusted: 設定読込時に渡す環境変数とワークスペース信頼状態
// - openStream / transcribe: ストリーミング接続 / バッチ文字起こし
// - acquireVoiceLease: デーモン全体のコーディネーターからリースを取る関数（本番では server.ts が渡す）
export interface VoiceWsDeps {
  loadContext?: (workspaceCwd: string) => DaemonVoiceContext;
  env?: Readonly<Record<string, string | undefined>>;
  isWorkspaceTrusted?: () => boolean;
  openStream?: (
    ctx: DaemonVoiceContext,
    callbacks: VoiceStreamCallbacks,
    abortSignal?: AbortSignal,
  ) => Promise<VoiceStreamSession>;
  transcribe?: (
    ctx: DaemonVoiceContext,
    pcm: Uint8Array,
    abortSignal?: AbortSignal,
  ) => Promise<string>;
  acquireVoiceLease?: () => VoiceAdmissionResult;
}

// 【補足】本番用のストリーミング接続処理:
// 1. 音声モデル設定からストリーミング接続設定（URL・認証・トランスポート種別）を解決する。
// 2. baseUrl への接続がネットワーク上許可されているか検査する（SSRF 対策等【推測】）。
// 3. トランスポートが 'qwen-asr-realtime' なら Qwen 専用実装、それ以外は汎用実装で接続し、
//    openVoiceStreamWithRetry で接続失敗時に再試行する。
// どの段階の失敗も詳細はデバッグログにだけ出し、汎用エラーに置き換えて投げ直す。
async function defaultOpenStream(
  ctx: DaemonVoiceContext,
  callbacks: VoiceStreamCallbacks,
  abortSignal?: AbortSignal,
): Promise<VoiceStreamSession> {
  try {
    const cfg = resolveVoiceStreamConfig({
      config: ctx.models,
      settings: ctx.settings,
      voiceModel: ctx.voiceModel,
      env: ctx.env,
    });
    await assertVoiceBaseUrlNetworkAllowed(cfg, undefined, abortSignal);
    return await openVoiceStreamWithRetry(
      () =>
        cfg.transport === 'qwen-asr-realtime'
          ? openQwenAsrRealtimeStream(cfg, callbacks, { abortSignal })
          : openVoiceStream(cfg, callbacks, { abortSignal }),
      { abortSignal },
    );
  } catch (error) {
    debugLogger.debug(`[voice-ws] stream open error: ${errMessage(error)}`);
    throw new Error(GENERIC_TRANSCRIPTION_ERROR);
  }
}

// 【補足】本番用のバッチ文字起こし。PCM を WAV に包んで transcribeVoiceAudio() に渡す。
// `.catch()` で失敗を汎用エラーへ変換する（Promise を返す関数なので throw は reject になる）。
function defaultTranscribe(
  ctx: DaemonVoiceContext,
  pcm: Uint8Array,
  abortSignal?: AbortSignal,
): Promise<string> {
  return transcribeVoiceAudio(
    { data: encodeWav(pcm), mimeType: 'audio/wav' },
    {
      config: ctx.models,
      settings: ctx.settings,
      voiceModel: ctx.voiceModel,
      env: ctx.env,
      abortSignal,
    },
  ).catch((error: unknown) => {
    debugLogger.debug(
      `[voice-ws] batch transcription error: ${errMessage(error)}`,
    );
    throw new Error(GENERIC_TRANSCRIPTION_ERROR);
  });
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】リースが中断されたときに WebSocket の close 理由として送る文字列を決める。
// signal.reason は AbortController.abort(reason) に渡された値（VoiceLeaseAbortError を想定）。
function voiceLeaseCloseReason(signal: AbortSignal): string {
  if (!(signal.reason instanceof VoiceLeaseAbortError)) {
    return 'Workspace removed';
  }
  switch (signal.reason.kind) {
    case 'daemon_shutdown':
      return 'Server shutting down';
    case 'trust_reconfigured':
      return 'Workspace trust reconfigured';
    case 'workspace_removed':
      return 'Workspace removed';
    default:
      return signal.reason.message;
  }
}

// 【補足】設定読込エラーのうち「音声モデル未設定」だけはユーザーが対処できる情報なので
// そのまま返し、それ以外（baseUrl/apiKey 不足など）は汎用メッセージに置き換える。
function voiceConfigErrorMessage(error: unknown): string {
  const message = errMessage(error);
  return message === NO_VOICE_MODEL_ERROR
    ? message
    : GENERIC_TRANSCRIPTION_ERROR;
}

/** Normalize a `ws` frame (Buffer | ArrayBuffer | Buffer[]) to a Buffer. （`ws` ライブラリのフレーム（Buffer / ArrayBuffer / Buffer[]）を Buffer に正規化する） */
function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

// 【補足】クライアントから届くテキストフレームの制御メッセージ。
interface ControlMessage {
  type: 'start' | 'stop' | 'abort';
}

// 【補足】JSON として解釈できない、または未知の type なら undefined（無視される）。
function parseControl(text: string): ControlMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const type = (parsed as { type?: unknown })?.type;
  if (type === 'start' || type === 'stop' || type === 'abort') {
    return { type };
  }
  return undefined;
}

/**
 * Build the per-connection handler for the daemon `/voice/stream` WebSocket.
 *
 * Protocol — client → server:
 *   - text  `{"type":"start"}`  open the upstream session (optional; lazily
 *           opened on first audio frame otherwise)
 *   - binary  raw s16le/16 kHz/mono PCM frames
 *   - text  `{"type":"stop"}`   finalize and return the transcript
 *   - text  `{"type":"abort"}`  discard and close
 *
 * server → client:
 *   - `{"type":"ready","streaming":bool,"model":string}`
 *   - `{"type":"interim","text":string}`  (streaming models only)
 *   - `{"type":"final","text":string}`
 *   - `{"type":"error","message":string}`
 *
 * Capture happens in the browser; the daemon reuses the CLI transcription
 * pipeline so provider credentials never leave the server.
 *
 * 日本語
 * デーモンの `/voice/stream` WebSocket 用に、接続ごとのハンドラーを生成する。
 *
 * プロトコル — クライアント → サーバー:
 *   - テキスト `{"type":"start"}`  上流セッションを開く（任意。送らなければ最初の音声フレーム
 *           受信時に遅延して開く）
 *   - バイナリ 生の s16le/16 kHz/モノラル PCM フレーム
 *   - テキスト `{"type":"stop"}`   確定させて文字起こし結果を返す
 *   - テキスト `{"type":"abort"}`  破棄して閉じる
 *
 * サーバー → クライアント:
 *   - `{"type":"ready","streaming":bool,"model":string}`
 *   - `{"type":"interim","text":string}`  （ストリーミングモデルのみ。途中経過）
 *   - `{"type":"final","text":string}`
 *   - `{"type":"error","message":string}`
 *
 * 音声の取り込みはブラウザで行い、デーモンは CLI の文字起こしパイプラインを再利用するので、
 * プロバイダーの認証情報がサーバー外へ出ることはない。
 *
 * 【補足】boundWorkspace はこのハンドラーが担当するワークスペースのパス。外側の関数は
 * サーバー起動時に 1 回呼ばれ、返された関数が WebSocket 接続のたびに呼ばれる（クロージャ）。
 * 接続ごとの状態遷移: idle →（ensureStarted）→ active →（stop）→ finalizing → closed。
 * エラー・abort・切断・リース中断ではどの状態からでも closed になる。
 * WebSocket の close コード: 1000 = 正常終了、1011 = サーバー内部エラー、
 * 1012 = サービス再起動（ここではワークスペース削除等）、1013 = 混雑のため後で再試行。
 */
export function createVoiceWsConnectionHandler(
  boundWorkspace: string,
  deps: VoiceWsDeps = {},
): (ws: WebSocket, req: IncomingMessage) => void {
  const loadContext =
    deps.loadContext ??
    ((workspaceCwd: string) =>
      loadDaemonVoiceContext(workspaceCwd, {
        env: deps.env,
        workspaceTrusted: deps.isWorkspaceTrusted?.() ?? true,
      }));
  const openStream = deps.openStream ?? defaultOpenStream;
  const transcribe = deps.transcribe ?? defaultTranscribe;
  // Kept only for direct embeds that have not supplied the daemon-wide
  // coordinator. Production always uses `acquireVoiceLease`.
  // デーモン全体のコーディネーターを渡さずに直接組み込む利用者のためだけに残してある。
  // 本番では常に `acquireVoiceLease` を使う。
  // 【補足】このローカル版リースは中断されることがない（controller.abort() を呼ぶ箇所がない）。
  let activeSessions = 0;
  const acquireLocalLease = (): VoiceAdmissionResult => {
    if (activeSessions >= MAX_CONCURRENT_VOICE_SESSIONS) {
      return { kind: 'rejected', reason: 'capacity' };
    }
    activeSessions++;
    const controller = new AbortController();
    let released = false;
    const lease: VoiceAdmissionLease = {
      signal: controller.signal,
      release: () => {
        if (released) return;
        released = true;
        activeSessions--;
      },
    };
    return { kind: 'admitted', lease };
  };

  // 【補足】ここから下が接続ごとに実行される部分。まずリースを取得し、拒否なら理由に応じて閉じる。
  return (ws: WebSocket) => {
    const admission = (deps.acquireVoiceLease ?? acquireLocalLease)();
    if (admission.kind === 'rejected') {
      writeStderrLine('qwen serve: voice websocket rejected');
      try {
        if (admission.reason === 'draining') {
          ws.close(1012, 'Workspace removed');
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'error',
            message: 'Too many voice sessions in progress; try again shortly.',
          }),
        );
        ws.close(1013, 'busy');
      } catch {
        // ignore
        // 無視する
      }
      return;
    }
    const lease = admission.lease;
    writeStderrLine('qwen serve: voice websocket accepted');
    let released = false;
    const releaseSlot = () => {
      if (!released) {
        released = true;
        lease.release();
        writeStderrLine('qwen serve: voice websocket slot released');
      }
    };

    // 【補足】接続ごとの状態変数:
    // - state: 文字列リテラルのユニオン型で表した状態機械（Java の enum の代わり）
    // - ctx: 音声設定（初回 ensureStarted で読込）
    // - session / sessionPromise: 上流ストリーミングセッション（接続完了前は Promise のみ）
    // - pcmChunks / bufferedBytes: バッチモードで溜めている音声とそのサイズ
    // - queuedBytes: 直列化チェーンに積まれ未処理の音声バイト数
    // - pendingOperations: 実行中のメッセージ処理数（0 になるまでリースを返さない）
    // - operationController: 接続終了時に上流への処理を中断するための AbortController
    let state: 'idle' | 'active' | 'finalizing' | 'closed' = 'idle';
    let ctx: DaemonVoiceContext | undefined;
    let session: VoiceStreamSession | undefined;
    let sessionPromise: Promise<VoiceStreamSession> | undefined;
    const pcmChunks: Uint8Array[] = [];
    let bufferedBytes = 0;
    let queuedBytes = 0;
    let pendingOperations = 0;
    const operationController = new AbortController();
    // Serialize message handling so async start/push/finalize never interleave.
    // メッセージ処理を直列化し、非同期の start/push/finalize が交互に割り込まないようにする。
    // 【補足】受信のたびに chain = chain.then(...) と後ろにつなぐことで、前の処理の完了を待ってから
    // 次を実行する単一キューになる（Java の単一スレッド Executor に近い役割）。
    let chain: Promise<void> = Promise.resolve();

    const hardTimer = setTimeout(() => {
      if (state !== 'closed') fail('Voice session exceeded the time limit.');
    }, MAX_CONNECTION_MS);
    hardTimer.unref?.();

    // Read `state` through a helper so an async error path (e.g. a failed
    // `ensureStarted`) that flips it to 'closed' isn't flow-narrowed away by
    // an earlier guard.
    // `state` はヘルパー経由で読む。非同期のエラー経路（例: `ensureStarted` の失敗）が state を
    // 'closed' に書き換えても、手前のガードによる型の絞り込み（flow narrowing）で
    // その可能性が消されてしまわないようにするため。
    // 【補足】TypeScript は `if (state === 'closed') return;` の後では state が 'closed' でないと
    // 推論するため、await 後に直接 `state === 'closed'` と書くと型エラーや誤推論になりうる。
    const isClosed = (): boolean => state === 'closed';

    // 【補足】接続が閉じていて、かつ実行中の処理が残っていないときだけリースを返す。
    // 処理途中でリースを返すと、上限を超えて新しいセッションを受け付けてしまうため。
    const releaseSlotWhenIdle = (): void => {
      if (state === 'closed' && pendingOperations === 0) releaseSlot();
    };

    const sendJson = (obj: unknown): void => {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify(obj));
        } catch {
          // socket already going away — nothing to do
          // ソケットはすでに閉じかけている — 何もしない
        }
      }
    };

    // 【補足】接続終了時の共通後始末。状態を closed にし、タイマー解除、上流処理の中断、
    // 上流セッションの破棄、バッファ解放を行う。リースの返却は releaseSlotWhenIdle() が別途行う。
    function cleanup(): void {
      state = 'closed';
      clearTimeout(hardTimer);
      if (!operationController.signal.aborted) {
        operationController.abort(new Error('Voice connection closed.'));
      }
      if (session) {
        try {
          session.abort();
        } catch {
          // best effort
          // ベストエフォート（失敗しても気にしない）
        }
        session = undefined;
      }
      sessionPromise = undefined;
      pcmChunks.length = 0;
      bufferedBytes = 0;
      queuedBytes = 0;
    }

    // 【補足】コーディネーターがリースを中断したら（ワークスペース削除・デーモン終了など）、
    // 後始末して 1012 で接続を閉じる。{ once: true } でリスナーは 1 回だけ実行される。
    lease.signal.addEventListener(
      'abort',
      () => {
        if (state === 'closed') return;
        cleanup();
        try {
          ws.close(1012, voiceLeaseCloseReason(lease.signal));
        } catch {
          // ignore
          // 無視する
        }
        releaseSlotWhenIdle();
      },
      { once: true },
    );

    // 【補足】エラー終了。クライアントに error メッセージを送ってから 1011 で閉じる。
    // 既に closed なら何もしない（二重送信防止）。
    function fail(message: string): void {
      if (state === 'closed') return;
      writeStderrLine(`qwen serve: voice websocket failed: ${message}`);
      sendJson({ type: 'error', message });
      cleanup();
      releaseSlotWhenIdle();
      try {
        ws.close(1011, 'voice error');
      } catch {
        // ignore
        // 無視する
      }
    }

    // 【補足】初回だけ実行される開始処理（ctx があれば何もしない）:
    // 1. 音声設定を読み込む（失敗なら fail して終了）。
    // 2. クライアントへ 'ready' を送る。
    // 3. ストリーミングモデルなら上流セッションを開く。開いている間に接続が閉じられていたら
    //    開いたセッションを即破棄する（リソースリーク防止）。
    // 4. idle なら active に遷移（finalize 中から呼ばれた場合は finalizing のまま）。
    async function ensureStarted(): Promise<void> {
      if (ctx) return;
      try {
        ctx = loadContext(boundWorkspace);
      } catch (error) {
        debugLogger.debug(
          `[voice-ws] load context error: ${errMessage(error)}`,
        );
        fail(voiceConfigErrorMessage(error));
        return;
      }
      sendJson({
        type: 'ready',
        streaming: ctx.streaming,
        model: ctx.voiceModel,
      });
      if (ctx.streaming) {
        const callbacks: VoiceStreamCallbacks = {
          onInterim: (text) => sendJson({ type: 'interim', text }),
          onError: (error) => {
            debugLogger.debug(
              `[voice-ws] upstream error: ${errMessage(error)}`,
            );
            fail(GENERIC_TRANSCRIPTION_ERROR);
          },
        };
        const opening = openStream(ctx, callbacks, operationController.signal);
        sessionPromise = opening;
        const opened = await opening;
        if (state === 'closed') {
          try {
            opened.abort();
          } catch {
            // best effort
            // ベストエフォート（失敗しても気にしない）
          }
          return;
        }
        session = opened;
      }
      if (state === 'idle') state = 'active';
    }

    // 【補足】stop 受信時の確定処理。ストリーミングなら上流セッションの finish() で最終結果を、
    // バッチなら溜めた PCM を一括で文字起こしして 'final' を送り、1000（正常）で閉じる。
    // `ctx!` の `!` は非 null アサーション（ensureStarted 成功後なので ctx は必ずある、とコンパイラに伝える）。
    async function finalize(): Promise<void> {
      if (state === 'closed' || state === 'finalizing') return;
      state = 'finalizing';
      await ensureStarted();
      if (isClosed()) return;
      let transcript = '';
      if (ctx!.streaming) {
        const active =
          session ?? (sessionPromise ? await sessionPromise : undefined);
        if (isClosed()) return;
        if (active) {
          try {
            transcript = await active.finish();
          } finally {
            session = undefined;
          }
        }
      } else if (pcmChunks.length > 0) {
        transcript = await transcribe(
          ctx!,
          Buffer.concat(pcmChunks),
          operationController.signal,
        );
      }
      sendJson({ type: 'final', text: transcript });
      writeStderrLine('qwen serve: voice websocket finalized successfully');
      cleanup();
      releaseSlotWhenIdle();
      try {
        ws.close(1000, 'done');
      } catch {
        // ignore
        // 無視する
      }
    }

    // 【補足】直列化チェーン上で 1 メッセージずつ処理する本体。
    // - バイナリ: 音声フレーム。ストリーミングなら上流へ転送、バッチならバッファに追加（上限超過で fail）。
    // - テキスト: start なら開始、stop なら確定。abort は即時性が必要なため ws.on('message') 側で処理済み。
    async function handleMessage(
      data: Buffer,
      isBinary: boolean,
    ): Promise<void> {
      if (state === 'closed' || state === 'finalizing') return;
      if (isBinary) {
        await ensureStarted();
        if (isClosed()) return;
        if (ctx!.streaming) {
          const active =
            session ?? (sessionPromise ? await sessionPromise : undefined);
          active?.pushAudio(data);
        } else {
          bufferedBytes += data.byteLength;
          if (bufferedBytes > MAX_BATCH_AUDIO_BYTES) {
            fail('Recording is too long for transcription (max ~5 minutes).');
            return;
          }
          pcmChunks.push(data);
        }
        return;
      }
      const control = parseControl(data.toString('utf8'));
      if (!control) return;
      switch (control.type) {
        case 'start':
          writeStderrLine('qwen serve: voice websocket start received');
          await ensureStarted();
          return;
        case 'stop':
          writeStderrLine('qwen serve: voice websocket stop received');
          await finalize();
          return;
        default:
          return;
      }
    }

    // 【補足】WebSocket の受信イベント（コールバックは同期的に呼ばれる）。
    // 1. abort はキューに積まず即座に処理する（先行処理の完了を待たずに中断できるように）。
    // 2. 音声はキュー上の未処理量を加算し、上限を超えたら fail する（メモリ保護）。
    // 3. それ以外はチェーンに積んで handleMessage を順番に実行する。処理後に未処理量と
    //    実行中件数を戻し、予期しない例外は汎用エラーとして fail する。
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = toBuffer(data);
      if (!isBinary) {
        const control = parseControl(buf.toString('utf8'));
        if (control?.type === 'abort') {
          writeStderrLine('qwen serve: voice websocket abort received');
          cleanup();
          try {
            ws.close(1000, 'aborted');
          } catch {
            // ignore
            // 無視する
          }
          releaseSlotWhenIdle();
          return;
        }
      }
      const queuedSize = isBinary ? buf.byteLength : 0;
      if (queuedSize > 0) {
        queuedBytes += queuedSize;
        if (queuedBytes > MAX_QUEUED_AUDIO_BYTES) {
          fail('Queued voice audio exceeded the memory limit.');
          releaseSlotWhenIdle();
          return;
        }
      }
      chain = chain
        .then(async () => {
          pendingOperations++;
          try {
            await handleMessage(buf, isBinary);
          } finally {
            if (queuedSize > 0) {
              queuedBytes = Math.max(0, queuedBytes - queuedSize);
            }
            pendingOperations--;
            releaseSlotWhenIdle();
          }
        })
        .catch((error: unknown) => {
          debugLogger.debug(`[voice-ws] ${errMessage(error)}`);
          fail(GENERIC_TRANSCRIPTION_ERROR);
          releaseSlotWhenIdle();
        });
    });
    // 【補足】クライアント側からの切断やソケットエラーでも後始末し、可能ならリースを返す。
    ws.on('close', () => {
      if (state !== 'closed') cleanup();
      releaseSlotWhenIdle();
    });
    ws.on('error', (error: Error) => {
      debugLogger.debug(`[voice-ws] socket error: ${error.message}`);
      if (state !== 'closed') cleanup();
      releaseSlotWhenIdle();
    });
  };
}
