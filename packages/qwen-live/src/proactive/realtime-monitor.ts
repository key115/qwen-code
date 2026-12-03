/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

// 【補足】このファイルの役割: Proactive の知覚監視タスク 1 件ごとに、DashScope（Qwen-Omni）Realtime API へ
// 専用の WebSocket 接続を張り、カメラ映像/マイク音声を送り続けて「今、通知すべきか」をモデルに判定させる
// 監視クライアント（DashScopeRealtimeMonitor）。
// 1 回の評価の流れ:
//   1. feedAudio()/feedImage() でメディアを受け取り、input_audio_buffer.append / input_image_buffer.append で送る
//   2. scheduler.ts の poll() が requestEvaluation() を呼ぶ → 無音を少し足して input_audio_buffer.commit
//   3. サーバーの input_audio_buffer.committed を受けて response.create
//   4. response.*.delta / done でテキスト（'wait' / 'Reply: …'）を受け取り、
//      monitor-protocol.ts の parseMonitorAction() で解釈して callbacks.onResult() に渡す
// 会話（モデル側の文脈）は評価をまたいで保持され、sessionRecycleEvals 回ごとやエラー時に接続を作り直す（recycle）。
// 作り直し時は、文脈ウィンドウ内の直近メディアを再送して監視を途切れさせない。
// 生成元: scheduler.ts の installMonitor()（createMonitor 既定値で new DashScopeRealtimeMonitor）。
// デバッグ保存: monitor-debug-store.ts の MonitorDebugRecorder に送信イベントと評価結果を渡す。
// transportGeneration（接続世代）で、古い接続から遅れて届いたイベントを無視する。

import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  deriveQwenOmniRealtimeUrl,
  QwenRealtimeError,
  QWEN_REALTIME_INPUT_SAMPLE_RATE,
  QWEN_REALTIME_LIMITS,
} from '../realtime/realtime-session.js';
import type { SocketLike } from '../realtime/socket.js';
import type {
  MonitorDebugRecorder,
  MonitorDebugStore,
} from './monitor-debug-store.js';
import {
  parseMonitorAction,
  PROACTIVE_MONITOR_SYSTEM_PROMPT,
  type MonitorEvaluationResult,
  type ProactiveMonitorMode,
} from './monitor-protocol.js';

// 【補足】接続（session.updated まで）のタイムアウト 8 秒、1 回の評価のタイムアウト 30 秒。
const CONNECT_TIMEOUT_MS = 8_000;
const EVALUATION_TIMEOUT_MS = 30_000;
// 【補足】100ms 分の無音 PCM（16kHz × 2 バイト × 0.1 秒 = 3,200 バイトのゼロ埋め）。
// 画像の前や commit の前に音声バッファへ足す。音声がないと commit や画像送信が受け付けられないため【推測】。
const SILENCE_PCM = Buffer.alloc(16_000 * 2 * 0.1);
// 【補足】保持・送信待ちにできるメディア件数の上限（既定値。テストで変更可能）。
const MAX_RECENT_INPUTS = 4_096;
// 【補足】エラーコード等プロバイダー由来の文字列をログに載せるときの最大長。
const MAX_PROVIDER_METADATA_CHARS = 256;

type MonitorModality = 'audio' | 'vision';

// 【補足】受け取ったメディア 1 件（音声/画像）。sequence は受信順の通し番号、capturedAt は受信時刻。
// modality をキーにした判別可能なユニオン型 RecentInput としてまとめて扱う。
interface RecentAudio {
  sequence: number;
  capturedAt: number;
  modality: 'audio';
  payload: Uint8Array;
}

interface RecentImage {
  sequence: number;
  capturedAt: number;
  modality: 'vision';
  payload: string;
}

type RecentInput = RecentAudio | RecentImage;

// 【補足】サーバーから届く JSON メッセージ（type 以外の構造は実行時にチェックする）。
interface ProviderMessage extends Record<string, unknown> {
  type?: unknown;
}

// 【補足】モニターの設定（scheduler.ts の installMonitor() が組み立てる）。
// instruction = 監視指示（buildMonitorInstruction() の結果）、contextWindowSec = モダリティごとに
// 保持・再送するメディアの時間幅、sessionRecycleEvals = 何回評価したら接続を作り直すか。
export interface DashScopeRealtimeMonitorOptions {
  endpoint: string;
  apiKey?: string;
  model: string;
  taskId: string;
  taskGeneration: number;
  instruction: string;
  monitorMode: ProactiveMonitorMode;
  modalities: readonly MonitorModality[];
  contextWindowSec: Record<MonitorModality, number>;
  sessionRecycleEvals: number;
  monitorDebug?: MonitorDebugStore;
}

// 【補足】scheduler へのコールバック。onReady = 準備完了、onResult = 評価結果、
// onLifecycleError = 評価外で起きた接続エラー。いずれもタスク世代を一緒に返し、scheduler が古い世代を弾く。
export interface DashScopeRealtimeMonitorCallbacks {
  onReady?: (taskGeneration: number) => void;
  onResult: (result: MonitorEvaluationResult, taskGeneration: number) => void;
  onLifecycleError?: (error: Error, taskGeneration: number) => void;
  onDebug?: (event: string, details: Record<string, unknown>) => void;
}

// 【補足】テスト用の依存注入ポイント（偽 WebSocket・時計・各種タイムアウト・キュー上限）。
export interface DashScopeRealtimeMonitorDeps {
  createWebSocket?: (
    url: string,
    options: {
      headers: Record<string, string>;
      maxPayload: number;
      perMessageDeflate: false;
      handshakeTimeout: number;
    },
  ) => SocketLike;
  now?: () => number;
  connectTimeoutMs?: number;
  evaluationTimeoutMs?: number;
  maxQueuedInputs?: number;
}

// 【補足】scheduler.ts から見たモニターのインターフェース。feed*/requestEvaluation は受け付けたかを boolean で返す。
export interface ProactiveRealtimeMonitor {
  start(): Promise<void>;
  feedAudio(pcm16: Uint8Array): boolean;
  feedImage(jpegBase64: string): boolean;
  requestEvaluation(): boolean;
  resetPendingCapture(): void;
  close(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】メッセージから応答 ID を取り出す（response_id 直下、または response.id）。
function responseIdOf(message: ProviderMessage): string | undefined {
  if (typeof message['response_id'] === 'string') {
    return message['response_id'];
  }
  const response = isRecord(message['response']) ? message['response'] : {};
  return typeof response['id'] === 'string' ? response['id'] : undefined;
}

// 【補足】プロバイダー由来の文字列を、ログに載せても安全な場合だけ返す。
// 256 文字以内・API キーを含まない・英数字と _.:/- のみ、という条件を満たさなければ捨てる（秘密情報の漏えい防止）。
function providerMetadata(value: unknown, apiKey?: string): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PROVIDER_METADATA_CHARS ||
    (apiKey !== undefined && apiKey.length > 0 && value.includes(apiKey)) ||
    !/^[A-Za-z0-9_.:/-]+$/u.test(value)
  ) {
    return undefined;
  }
  return value;
}

// 【補足】HTTP ステータスらしき値（"429" や 503）を 100〜599 の整数として取り出す。
function providerStatus(value: unknown): number | undefined {
  const status =
    typeof value === 'string' && /^\d{3}$/u.test(value)
      ? Number(value)
      : typeof value === 'number' && Number.isFinite(value)
        ? Math.trunc(value)
        : undefined;
  return status !== undefined && status >= 100 && status <= 599
    ? status
    : undefined;
}

// 【補足】モニター用の QwenRealtimeError を作る。kind は configuration（設定不備）/ transient（一時的）/
// protocol（プロトコル違反）の分類。第 3 引数 true は fatal（その接続はもう使えない）フラグ。
function monitorError(
  message: string,
  code: string,
  kind: 'configuration' | 'transient' | 'protocol',
  status?: number,
): QwenRealtimeError {
  return new QwenRealtimeError(message, code, true, {
    kind,
    ...(status !== undefined ? { status } : {}),
  });
}

// 【補足】サーバーの 'error' メッセージを、安全化した詳細（code/status/type/param）付きの例外に変換する。
function providerError(
  message: ProviderMessage,
  apiKey?: string,
): QwenRealtimeError {
  const detail = isRecord(message['error']) ? message['error'] : {};
  const code =
    providerMetadata(detail['code'], apiKey) ?? 'monitor_provider_error';
  const status = providerStatus(detail['status'] ?? message['status']);
  const providerType = providerMetadata(detail['type'], apiKey);
  const param = providerMetadata(detail['param'], apiKey);
  return new QwenRealtimeError(
    'DashScope monitor provider request failed.',
    code,
    true,
    {
      ...(status !== undefined ? { status } : {}),
      ...(providerType ? { providerType } : {}),
      ...(param ? { param } : {}),
    },
  );
}

// 【補足】エラーを診断ログ用の項目にまとめる。
function failureDebugDetails(
  error: QwenRealtimeError,
): Record<string, unknown> {
  return {
    error: true,
    kind: error.kind,
    ...(error.code ? { code: error.code } : {}),
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.providerType ? { providerType: error.providerType } : {}),
    ...(error.param ? { param: error.param } : {}),
  };
}

// 【補足】文字列が「サイズ上限内の正しい JPEG の base64」かを検証する。
// 1. 長さが 4 の倍数で上限以内、base64 の文字だけで構成されている。
// 2. デコード結果が JPEG の開始マーカー（FF D8）で始まり終了マーカー（FF D9）で終わる。
// 3. 再エンコードすると元の文字列と一致する（不正な base64 を排除）。
// 不正な画像を送ってサーバー側でエラーになり、接続ごと落ちるのを防ぐ。
function isBoundedJpegBase64(value: string): boolean {
  if (
    value.length === 0 ||
    value.length % 4 !== 0 ||
    value.length > Math.ceil(QWEN_REALTIME_LIMITS.maxInputImageBytes / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)
  ) {
    return false;
  }
  const image = Buffer.from(value, 'base64');
  return (
    image.byteLength >= 4 &&
    image.byteLength <= QWEN_REALTIME_LIMITS.maxInputImageBytes &&
    image[0] === 0xff &&
    image[1] === 0xd8 &&
    image[image.byteLength - 2] === 0xff &&
    image[image.byteLength - 1] === 0xd9 &&
    image.toString('base64') === value
  );
}

// 【補足】主な内部状態:
// - socket / transportGeneration: 現在の接続とその世代。ready = 初期化完了、closed = 終了済み。
// - recycling / needsRecycle: 接続の作り直し中 / 作り直しが必要（エラーや評価回数超過で立つ）。
// - evaluationPhase: 評価の進行状態。idle → commit_pending（commit 送信済み）→ response_requested
//   （response.create 送信済み）→ responding（応答受信中）→ idle。
// - deltaText / finalText: 応答テキストの断片の連結 / 確定テキスト。
// - recentInputs: 文脈ウィンドウ内の直近メディア（作り直し時の再送用）。
// - writerQueue: 送信待ちのメディア（ソケットが詰まっている間に溜まる）。
// - failureSeen/DeliveredTransportGeneration: 同じ接続世代でエラー処理・通知を二重に行わないための記録。
// - pendingConnect: 接続中の Promise を外から完了させるためのハンドル。
export class DashScopeRealtimeMonitor implements ProactiveRealtimeMonitor {
  private readonly createWebSocket: NonNullable<
    DashScopeRealtimeMonitorDeps['createWebSocket']
  >;
  private readonly now: () => number;
  private readonly connectTimeoutMs: number;
  private readonly evaluationTimeoutMs: number;
  private readonly maxQueuedInputs: number;
  private readonly modalities: ReadonlySet<MonitorModality>;
  private socket: SocketLike | undefined;
  private debugRecorder: MonitorDebugRecorder | undefined;
  private transportGeneration = 0;
  private ready = false;
  private closed = false;
  private recycling = false;
  private needsRecycle = false;
  private evaluationPhase:
    | 'idle'
    | 'commit_pending'
    | 'response_requested'
    | 'responding' = 'idle';
  private activeResponseId: string | undefined;
  private deltaText = '';
  private finalText = '';
  private evaluationCount = 0;
  private evaluationTimer: ReturnType<typeof setTimeout> | undefined;
  private recentInputs: RecentInput[] = [];
  private writerQueue: RecentInput[] = [];
  private nextSequence = 0;
  private audioInCurrentBuffer = false;
  private inputImageFrames = 0;
  private inputAudioBytes = 0;
  private lastInputFrameHash: string | undefined;
  private evaluationSequence = 0;
  private failureSeenTransportGeneration: number | undefined;
  private failureDeliveredTransportGeneration: number | undefined;
  private pendingConnect:
    | {
        generation: number;
        finish: (error?: QwenRealtimeError) => void;
      }
    | undefined;

  // 【補足】依存の既定値を決める。既定の WebSocket は ws ライブラリで、圧縮（perMessageDeflate）は無効。
  // `as unknown as SocketLike` は、ws の WebSocket 型をこのパッケージの最小インターフェース SocketLike として
  // 扱うための二段階の型アサーション（直接変換できない型同士を変換するときの定番の書き方）。
  constructor(
    private readonly options: DashScopeRealtimeMonitorOptions,
    private readonly callbacks: DashScopeRealtimeMonitorCallbacks,
    deps: DashScopeRealtimeMonitorDeps = {},
  ) {
    this.modalities = new Set(options.modalities);
    this.now = deps.now ?? Date.now;
    this.connectTimeoutMs = deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.evaluationTimeoutMs =
      deps.evaluationTimeoutMs ?? EVALUATION_TIMEOUT_MS;
    this.maxQueuedInputs = Math.max(
      1,
      Math.floor(deps.maxQueuedInputs ?? MAX_RECENT_INPUTS),
    );
    this.createWebSocket =
      deps.createWebSocket ??
      ((url, socketOptions) =>
        new WebSocket(url, {
          headers: socketOptions.headers,
          maxPayload: socketOptions.maxPayload,
          perMessageDeflate: socketOptions.perMessageDeflate,
          handshakeTimeout: socketOptions.handshakeTimeout,
        }) as unknown as SocketLike);
  }

  // 【補足】監視を開始する。デバッグ記録係を（まだなければ）作り、接続する。
  // 戻り値の Promise は session.updated 受信後の初期化完了で resolve、失敗・タイムアウトで reject される。
  // `??=` は左辺が null/undefined のときだけ代入する演算子。
  start(): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        monitorError('Monitor is closed.', 'monitor_closed', 'protocol'),
      );
    }
    this.debugRecorder ??= this.options.monitorDebug?.create(
      {
        taskId: this.options.taskId,
        taskGeneration: this.options.taskGeneration,
        model: this.options.model,
        modalities: this.options.modalities,
      },
      this.options.apiKey,
    );
    return this.connect();
  }

  // 【補足】マイク音声を受け取る。音声を監視しないタスクなら何もせず true（受け付けた扱い）。
  // 空・奇数バイト（PCM16 として不正）・大きすぎるフレームは false。
  // 受け取った音声はコピーして recentInputs に記録し、準備完了なら送信キューに積んで送る。
  // 準備中・作り直し待ちなら記録だけしておき、接続完了時にまとめて再送する。
  feedAudio(pcm16: Uint8Array): boolean {
    if (!this.modalities.has('audio')) return true;
    if (
      pcm16.byteLength === 0 ||
      pcm16.byteLength % 2 !== 0 ||
      pcm16.byteLength > QWEN_REALTIME_LIMITS.maxInputAudioFrameBytes
    ) {
      return false;
    }
    const input: RecentAudio = {
      sequence: ++this.nextSequence,
      capturedAt: this.now(),
      modality: 'audio',
      payload: Uint8Array.from(pcm16),
    };
    this.remember(input);
    if (!this.ready || this.needsRecycle) return true;
    if (!this.enqueueWriterInput(input)) return false;
    this.drainWriterQueue();
    return true;
  }

  // 【補足】画像を受け取る。処理の流れは feedAudio() と同じ（JPEG として正しいかを先に検証する）。
  feedImage(jpegBase64: string): boolean {
    if (!this.modalities.has('vision')) return true;
    if (!isBoundedJpegBase64(jpegBase64)) return false;
    const input: RecentImage = {
      sequence: ++this.nextSequence,
      capturedAt: this.now(),
      modality: 'vision',
      payload: jpegBase64,
    };
    this.remember(input);
    if (!this.ready || this.needsRecycle) return true;
    if (!this.enqueueWriterInput(input)) return false;
    this.drainWriterQueue();
    return true;
  }

  // 【補足】評価（モデルへの判定依頼）を開始する。開始できたら true、今は無理なら false（次の poll で再試行）。
  // 1. 作り直しが必要ならここで開始して false。準備中・作り直し中・評価中も false。
  // 2. 送信待ちメディアをすべて送り切れなければ false（commit がメディアを追い越さないため）。
  // 3. ソケットが詰まっていれば false。
  // 4. 評価状態を commit_pending にし、無音を足して input_audio_buffer.commit を送る。
  //    送信失敗なら評価エラーとして即座に結果を返す（この場合も評価自体は「開始した」ので true）。
  // 5. 診断ログを出し、評価タイムアウトを張る。
  requestEvaluation(): boolean {
    if (this.closed) return false;
    if (this.needsRecycle) {
      this.beginRecycle();
      return false;
    }
    if (!this.ready || this.recycling || this.evaluationPhase !== 'idle') {
      return false;
    }
    if (!this.drainWriterQueue() || this.writerQueue.length > 0) return false;
    if (this.socketIsBackpressured()) return false;
    this.evaluationPhase = 'commit_pending';
    this.evaluationSequence += 1;
    this.activeResponseId = undefined;
    this.deltaText = '';
    this.finalText = '';
    if (
      !this.appendSilence() ||
      !this.send({ type: 'input_audio_buffer.commit' })
    ) {
      const error = monitorError(
        'Monitor could not commit its input buffer.',
        'monitor_commit_failed',
        'transient',
      );
      this.finishEvaluation(
        {
          triggered: false,
          summary: '',
          currentState: '',
          error: error.message,
        },
        error,
      );
      return true;
    }
    this.debug('proactive.monitor_commit', {
      evaluation: this.evaluationSequence,
      imageFrames: this.inputImageFrames,
      audioBytes: this.inputAudioBytes,
      audioMs:
        (this.inputAudioBytes / (QWEN_REALTIME_INPUT_SAMPLE_RATE * 2)) * 1_000,
      ...(this.lastInputFrameHash
        ? { lastFrameHash: this.lastInputFrameHash }
        : {}),
    });
    this.resetInputDiagnostics();
    this.audioInCurrentBuffer = false;
    this.armEvaluationTimeout();
    return true;
  }

  // 【補足】未評価のメディアを捨てる（繰り返しタスクの発火後など。scheduler.ts の trigger() から呼ばれる）。
  // サーバー側の音声バッファも input_audio_buffer.clear で消す。失敗したら接続を失敗扱いにする。
  resetPendingCapture(): void {
    // Preserve the resident conversation and its Reply/wait action history.
    // （常駐している会話と、その Reply/wait の行動履歴は保持する）
    this.recentInputs = [];
    this.writerQueue = [];
    this.audioInCurrentBuffer = false;
    this.resetInputDiagnostics();
    if (this.ready && !this.send({ type: 'input_audio_buffer.clear' })) {
      this.failCurrentTransport(
        monitorError(
          'Monitor could not clear its pending input buffer.',
          'monitor_clear_failed',
          'transient',
        ),
      );
    }
  }

  // 【補足】監視を終了する。接続世代を進めて以後のイベントを無効にし、評価・ソケット・メディアを破棄する。
  // 接続中なら、その start() の Promise を「接続中に閉じられた」エラーで完了させる。
  close(): void {
    if (this.closed) return;
    this.debugRecorder?.close();
    const pendingConnect = this.pendingConnect;
    this.closed = true;
    this.ready = false;
    this.transportGeneration += 1;
    this.clearEvaluationTimer();
    this.evaluationPhase = 'idle';
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      /* already closed */
      // （すでに閉じている）
    }
    this.recentInputs = [];
    this.writerQueue = [];
    this.resetInputDiagnostics();
    pendingConnect?.finish(
      monitorError(
        'Monitor was closed while connecting.',
        'monitor_connection_closed',
        'transient',
      ),
    );
  }

  // 【補足】新しい WebSocket 接続を張る（初回・作り直し共通）。
  // 1. 進行中の接続があれば「置き換えられた」エラーで終わらせ、古いソケットを閉じ、接続世代を進める。
  // 2. Authorization ヘッダー付きで接続し、メッセージを処理するハンドラを登録する。
  //    current() で「このソケットが今も現役か」を確認し、古い接続のイベントは無視する。
  // 3. 初期化手順: session.created → session.update 送信 → session.updated →
  //    監視指示を会話に追加（initializeConversation）→ 直近メディアを再送 → ready・onReady。
  // 4. 評価中のイベント（committed / response.* / error）を処理する。
  // 5. エラー・切断・アップグレード拒否・接続タイムアウトは failConnection() で一元処理する。
  private connect(): Promise<void> {
    this.pendingConnect?.finish(
      monitorError(
        'Monitor connection was superseded.',
        'monitor_connection_superseded',
        'transient',
      ),
    );
    const old = this.socket;
    this.ready = false;
    this.audioInCurrentBuffer = false;
    this.resetInputDiagnostics();
    this.writerQueue = [];
    const generation = ++this.transportGeneration;
    this.debugRecorder?.beginTransport(generation);
    this.socket = undefined;
    try {
      old?.close();
    } catch {
      /* old generation is already fenced */
      // （古い世代はすでに隔離済みなので、close の失敗は無視してよい）
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let sessionUpdateSent = false;
      const timeout: {
        timer: ReturnType<typeof setTimeout> | undefined;
      } = { timer: undefined };
      let socket: SocketLike;
      // 【補足】接続 Promise を一度だけ完了させる（settled で二重完了を防止）。
      const finishConnect = (error?: QwenRealtimeError): void => {
        if (settled) return;
        settled = true;
        if (timeout.timer !== undefined) clearTimeout(timeout.timer);
        if (this.pendingConnect?.generation === generation) {
          this.pendingConnect = undefined;
        }
        if (error) reject(error);
        else resolve();
      };
      this.pendingConnect = { generation, finish: finishConnect };
      try {
        socket = this.createWebSocket(
          deriveQwenOmniRealtimeUrl(this.options.endpoint, this.options.model),
          {
            headers: this.options.apiKey
              ? { Authorization: `Bearer ${this.options.apiKey}` }
              : {},
            maxPayload: QWEN_REALTIME_LIMITS.maxIncomingMessageBytes,
            perMessageDeflate: false,
            handshakeTimeout: this.connectTimeoutMs,
          },
        );
      } catch {
        finishConnect(
          monitorError(
            'Monitor connection could not be created.',
            'monitor_connection_failed',
            'configuration',
          ),
        );
        return;
      }
      this.socket = socket;

      const current = (): boolean =>
        !this.closed &&
        generation === this.transportGeneration &&
        this.socket === socket;

      // 【補足】接続の失敗処理（同じ世代で 1 回だけ）。作り直しが必要とマークしたうえで:
      // - 接続確立前なら start()/connect() の Promise を reject する。
      // - 評価中ならその評価をエラーで終える（onResult でエラーが伝わる）。
      // - 評価外なら onLifecycleError で scheduler に伝える。
      const failConnection = (error: QwenRealtimeError): void => {
        if (!current()) return;
        if (this.failureSeenTransportGeneration === generation) return;
        this.failureSeenTransportGeneration = generation;
        this.ready = false;
        this.needsRecycle = true;
        this.resetInputDiagnostics();
        if (!settled) {
          finishConnect(error);
          return;
        }
        if (this.evaluationPhase !== 'idle') {
          this.failureDeliveredTransportGeneration = generation;
          this.finishEvaluation(
            {
              triggered: false,
              summary: '',
              currentState: '',
              error: error.message,
            },
            error,
          );
        } else {
          this.deliverLifecycleFailure(error, generation);
        }
      };

      // 【補足】args[0] はデータ、args[1] は isBinary（ws の仕様）。バイナリメッセージは無視する。
      socket.on('message', (...args: unknown[]) => {
        if (!current() || args[1] === true) return;
        let parsed: unknown;
        try {
          const raw = String(args[0]);
          if (
            Buffer.byteLength(raw) >
            QWEN_REALTIME_LIMITS.maxIncomingMessageBytes
          ) {
            failConnection(
              monitorError(
                'Monitor provider message was too large.',
                'monitor_message_too_large',
                'protocol',
              ),
            );
            return;
          }
          parsed = JSON.parse(raw) as unknown;
        } catch {
          failConnection(
            monitorError(
              'Monitor provider message was invalid JSON.',
              'monitor_invalid_json',
              'protocol',
            ),
          );
          return;
        }
        if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
          failConnection(
            monitorError(
              'Monitor provider message was invalid.',
              'monitor_invalid_message',
              'protocol',
            ),
          );
          return;
        }
        const message = parsed as ProviderMessage;
        const type = message.type as string;
        // 【補足】セッション作成通知 → 監視用の設定（テキスト出力のみ・ツールなし等）を送る。
        if (type === 'session.created' && !sessionUpdateSent) {
          sessionUpdateSent = true;
          if (!this.sendSessionUpdate()) {
            failConnection(
              monitorError(
                'Monitor session update was rejected.',
                'monitor_session_update_failed',
                'transient',
              ),
            );
          }
          return;
        }
        // 【補足】設定反映の通知 → 会話初期化・直近メディアの再送をして準備完了にする。
        // 評価回数カウンタもリセットする（新しい会話の始まり）。
        if (type === 'session.updated' && !this.ready) {
          if (!this.initializeConversation()) {
            failConnection(
              monitorError(
                'Monitor initialization was rejected.',
                'monitor_initialization_failed',
                'transient',
              ),
            );
            return;
          }
          this.ready = true;
          this.needsRecycle = false;
          this.evaluationCount = 0;
          this.rebuildWriterQueue();
          if (!this.drainWriterQueue(false)) {
            failConnection(
              monitorError(
                'Monitor media replay failed.',
                'monitor_media_replay_failed',
                'transient',
              ),
            );
            return;
          }
          this.debug('proactive.monitor_ready', {
            generation,
            model: providerMetadata(this.options.model, this.options.apiKey),
          });
          finishConnect();
          this.callbacks.onReady?.(this.options.taskGeneration);
          return;
        }
        // 【補足】commit が受理された → 応答生成（response.create）を依頼する。
        if (type === 'input_audio_buffer.committed') {
          if (this.evaluationPhase !== 'commit_pending') return;
          this.debug('proactive.monitor_committed', {
            evaluation: this.evaluationSequence,
          });
          this.evaluationPhase = 'response_requested';
          if (!this.send({ type: 'response.create' })) {
            const error = monitorError(
              'Monitor response request was rejected.',
              'monitor_response_request_failed',
              'transient',
            );
            this.finishEvaluation(
              {
                triggered: false,
                summary: '',
                currentState: '',
                error: error.message,
              },
              error,
            );
          }
          return;
        }
        if (type === 'response.created') {
          this.acceptResponse(message);
          return;
        }
        // 【補足】応答テキストの断片を連結する（上限文字数で切り詰め）。プロバイダーや設定により
        // イベント名が異なるため 3 種類を同じに扱う。
        if (
          type === 'response.text.delta' ||
          type === 'response.output_text.delta' ||
          type === 'response.audio_transcript.delta'
        ) {
          if (!this.acceptResponse(message)) return;
          if (typeof message['delta'] === 'string') {
            this.deltaText = `${this.deltaText}${message['delta']}`.slice(
              0,
              QWEN_REALTIME_LIMITS.maxTranscriptChars,
            );
          }
          return;
        }
        // 【補足】確定テキスト。あれば断片の連結より優先して使う。
        if (
          type === 'response.text.done' ||
          type === 'response.output_text.done' ||
          type === 'response.audio_transcript.done'
        ) {
          if (!this.acceptResponse(message)) return;
          const text = message['text'] ?? message['transcript'];
          if (typeof text === 'string') {
            this.finalText = text.slice(
              0,
              QWEN_REALTIME_LIMITS.maxTranscriptChars,
            );
          }
          return;
        }
        // 【補足】応答完了。status が completed 以外（キャンセル・失敗等）なら評価エラー、
        // そうでなければ completeResponse() でテキストを解釈する。
        if (type === 'response.done') {
          if (!this.acceptResponse(message)) return;
          const response = isRecord(message['response'])
            ? message['response']
            : {};
          if (
            response['status'] !== undefined &&
            response['status'] !== 'completed'
          ) {
            const error = monitorError(
              'Monitor response did not complete successfully.',
              'monitor_response_incomplete',
              'protocol',
            );
            this.finishEvaluation(
              {
                triggered: false,
                summary: '',
                currentState: '',
                error: error.message,
              },
              error,
            );
            return;
          }
          this.completeResponse();
          return;
        }
        if (type === 'error') {
          failConnection(providerError(message, this.options.apiKey));
        }
      });

      socket.on('error', () => {
        failConnection(
          monitorError(
            'Monitor WebSocket failed.',
            'monitor_socket_error',
            'transient',
          ),
        );
      });
      socket.on('close', () => {
        if (!current()) return;
        failConnection(
          monitorError(
            'Monitor WebSocket closed.',
            'monitor_connection_closed',
            'transient',
          ),
        );
      });
      socket.on('unexpected-response', () => {
        failConnection(
          monitorError(
            'Monitor WebSocket upgrade was rejected.',
            'monitor_upgrade_rejected',
            'configuration',
          ),
        );
      });

      timeout.timer = setTimeout(() => {
        failConnection(
          monitorError(
            'Monitor connection timed out.',
            'monitor_connection_timeout',
            'transient',
          ),
        );
      }, this.connectTimeoutMs);
      timeout.timer.unref?.();
    });
  }

  // 【補足】監視用のセッション設定を送る: 出力はテキストのみ、音声の自動文字起こしなし、
  // サーバー側の発話区切り検出（turn_detection）なし（評価タイミングはこちらの commit で決める）、
  // システムプロンプトは PROACTIVE_MONITOR_SYSTEM_PROMPT、ツールは使わせない。
  private sendSessionUpdate(): boolean {
    return this.send({
      type: 'session.update',
      session: {
        modalities: ['text'],
        input_audio_format: 'pcm',
        output_audio_format: 'pcm',
        input_audio_transcription: null,
        turn_detection: null,
        instructions: PROACTIVE_MONITOR_SYSTEM_PROMPT,
        smooth_output: false,
        tools: [],
        tool_choice: 'none',
      },
    });
  }

  // 【補足】監視指示をユーザーメッセージとして会話に追加し、続けて無音を音声バッファに入れる。
  // 指示が空なら初期化失敗とする。
  private initializeConversation(): boolean {
    if (!this.options.instruction.trim()) return false;
    if (
      !this.send({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: this.options.instruction.trim() },
          ],
        },
      }) ||
      !this.appendSilence()
    ) {
      return false;
    }
    return true;
  }

  // 【補足】直近メディアとして記録し、ウィンドウ外の古いものと件数超過分を捨てる。
  private remember(input: RecentInput): void {
    this.recentInputs.push(input);
    this.pruneRecentInputs();
    while (this.recentInputs.length > this.maxQueuedInputs) {
      this.recentInputs.shift();
    }
  }

  // 【補足】送信待ちキューに積む。満杯のときの捨て方:
  // 1. キュー内に画像があれば最も古い画像を捨てる（音声は連続性が重要なので優先して残す）。
  // 2. 画像がなく、新しい入力が画像なら新しい画像の方を捨てて false。
  // 3. どちらでもなければ（すべて音声）最も古い音声を捨てる。
  private enqueueWriterInput(input: RecentInput): boolean {
    if (this.writerQueue.length >= this.maxQueuedInputs) {
      const firstVision = this.writerQueue.findIndex(
        (candidate) => candidate.modality === 'vision',
      );
      if (firstVision >= 0) {
        const [dropped] = this.writerQueue.splice(firstVision, 1);
        if (dropped) this.dropQueuedInput(dropped);
      } else if (input.modality === 'vision') {
        this.dropQueuedInput(input);
        return false;
      } else {
        const dropped = this.writerQueue.shift();
        if (dropped) this.dropQueuedInput(dropped);
      }
    }
    this.writerQueue.push(input);
    return true;
  }

  // 【補足】捨てたメディアを再送対象（recentInputs）からも除き、診断ログに残す。
  private dropQueuedInput(input: RecentInput): void {
    this.recentInputs = this.recentInputs.filter(
      (candidate) => candidate.sequence !== input.sequence,
    );
    this.debug('proactive.monitor_input_dropped', {
      modality: input.modality,
      reason: 'writer_queue_full',
    });
  }

  // 【補足】モダリティごとの文脈ウィンドウより古いメディアを、記録と送信待ちの両方から捨てる。
  private pruneRecentInputs(): void {
    const now = this.now();
    const inWindow = (input: RecentInput): boolean =>
      input.capturedAt >=
      now - this.options.contextWindowSec[input.modality] * 1_000;
    this.recentInputs = this.recentInputs.filter(inWindow);
    this.writerQueue = this.writerQueue.filter(inWindow);
  }

  // 【補足】接続し直した直後に、直近メディアをすべて送信待ちにする（新しい会話へ再送するため）。
  private rebuildWriterQueue(): void {
    this.pruneRecentInputs();
    this.writerQueue = [...this.recentInputs];
  }

  /**
   * Drain capture writes in FIFO order without ever blocking the producer.
   * A backpressured socket keeps the head queued; the next media arrival or
   * scheduler evaluation retries it. A commit is admitted only after this
   * queue is empty, so it can never overtake accepted media.
   *
   * 日本語
   * 取得したメディアの書き込みを FIFO（先入れ先出し）順に送り出す。生産者（メディアを渡す側）を
   * 決してブロックしない。ソケットが詰まっている（backpressure）間は先頭をキューに残したままにし、
   * 次のメディア到着か scheduler の評価要求で再試行する。commit はこのキューが空になってから
   * 初めて受け付けるので、受け付け済みのメディアを commit が追い越すことはない。
   *
   * 【補足】戻り値: 送信が詰まって中断した場合も true（失敗ではない）。送信自体に失敗したときだけ false で、
   * reportFailure が true なら接続を失敗扱いにする（接続直後の再送時は呼び出し側が失敗処理するので false を渡す）。
   */
  private drainWriterQueue(reportFailure = true): boolean {
    if (!this.ready || this.needsRecycle) return true;
    this.pruneRecentInputs();
    while (this.writerQueue.length > 0) {
      if (this.socketIsBackpressured()) return true;
      const input = this.writerQueue[0]!;
      if (!this.appendInput(input)) {
        if (this.socketIsBackpressured()) return true;
        if (reportFailure) {
          this.failCurrentTransport(
            monitorError(
              'Monitor media writer failed.',
              'monitor_media_writer_failed',
              'transient',
            ),
          );
        }
        return false;
      }
      this.writerQueue.shift();
    }
    return true;
  }

  // 【補足】メディア 1 件を送信する。音声は base64 にして input_audio_buffer.append。
  // 画像は、現在の音声バッファに音声がまだなければ先に無音を足してから input_image_buffer.append する
  // （画像は音声バッファに紐づけて扱われるため【推測】）。送信した画像は SHA-256 の先頭 16 桁を診断に残す。
  private appendInput(input: RecentInput): boolean {
    if (input.modality === 'audio') {
      const sent = this.send(
        {
          type: 'input_audio_buffer.append',
          audio: Buffer.from(input.payload).toString('base64'),
        },
        true,
      );
      if (sent) {
        this.audioInCurrentBuffer = true;
        this.inputAudioBytes += input.payload.byteLength;
      }
      return sent;
    }
    if (!this.audioInCurrentBuffer && !this.appendSilence()) return false;
    const sent = this.send(
      { type: 'input_image_buffer.append', image: input.payload },
      true,
    );
    if (sent) {
      const image = Buffer.from(input.payload, 'base64');
      this.inputImageFrames += 1;
      this.lastInputFrameHash = createHash('sha256')
        .update(image)
        .digest('hex')
        .slice(0, 16);
      this.debug('proactive.monitor_image_sent', {
        sequence: input.sequence,
        bytes: image.byteLength,
        frameHash: this.lastInputFrameHash,
      });
    }
    return sent;
  }

  // 【補足】100ms の無音を音声バッファに追加する。
  private appendSilence(): boolean {
    const sent = this.send(
      {
        type: 'input_audio_buffer.append',
        audio: SILENCE_PCM.toString('base64'),
      },
      true,
    );
    if (sent) {
      this.audioInCurrentBuffer = true;
      this.inputAudioBytes += SILENCE_PCM.byteLength;
    }
    return sent;
  }

  private resetInputDiagnostics(): void {
    this.inputImageFrames = 0;
    this.inputAudioBytes = 0;
    this.lastInputFrameHash = undefined;
  }

  // 【補足】受信した response.* イベントが、現在の評価の応答として受け付けるべきものかを判定する。
  // 評価中でなければ無視。最初に見えた応答 ID を記録し、以後は別 ID の応答を無視する
  // （古い応答や無関係な応答のテキストが混ざらないように）。
  private acceptResponse(message: ProviderMessage): boolean {
    if (
      this.evaluationPhase !== 'response_requested' &&
      this.evaluationPhase !== 'responding'
    ) {
      return false;
    }
    const responseId = responseIdOf(message);
    if (
      this.activeResponseId !== undefined &&
      responseId !== undefined &&
      responseId !== this.activeResponseId
    ) {
      return false;
    }
    if (this.activeResponseId === undefined && responseId !== undefined) {
      this.activeResponseId = responseId;
    }
    this.evaluationPhase = 'responding';
    return true;
  }

  // 【補足】応答テキストを解釈して評価を終える。評価回数が sessionRecycleEvals に達したら、
  // 次回の評価前に接続を作り直す（会話履歴が長くなり続けるのを防ぐため）。
  // 解釈できない出力（プロトコル違反）は評価エラーとし、会話が壊れている可能性があるので作り直しを要求する。
  private completeResponse(): void {
    const raw = this.finalText || this.deltaText;
    this.evaluationCount += 1;
    if (this.evaluationCount >= this.options.sessionRecycleEvals) {
      this.needsRecycle = true;
    }
    try {
      const result = parseMonitorAction(raw, this.options.monitorMode);
      this.debug('proactive.monitor_action', {
        evaluation: this.evaluationSequence,
        action:
          raw.trim() === 'wait'
            ? 'wait'
            : result.ignoredAction
              ? 'function_call'
              : 'reply',
        responseChars: raw.length,
      });
      this.finishEvaluation(result);
    } catch {
      this.debug('proactive.monitor_action', {
        evaluation: this.evaluationSequence,
        action: 'invalid',
        responseChars: raw.length,
      });
      this.needsRecycle = true;
      const error = monitorError(
        'Monitor returned an invalid action.',
        'monitor_invalid_action',
        'protocol',
      );
      this.finishEvaluation(
        {
          triggered: false,
          summary: '',
          currentState: '',
          error: error.message,
        },
        error,
      );
    }
  }

  // 【補足】評価を終えて結果を scheduler に返す（評価中でなければ何もしない＝二重完了防止）。
  // 1. デバッグ記録に結果を保存する。
  // 2. タイマーと評価状態をリセットする。
  // 3. エラーメッセージを安全化する（モデル出力由来のエラー文は外に出さず汎用文に置き換える）。
  // 4. エラー時は作り直しを要求する。
  // 5. onResult() でタスク世代付きで結果を渡す。
  private finishEvaluation(
    result: MonitorEvaluationResult,
    failure?: QwenRealtimeError,
  ): void {
    if (this.evaluationPhase === 'idle') return;
    this.debugRecorder?.result({
      evaluation: this.evaluationSequence,
      transportGeneration: this.transportGeneration,
      responseId: this.activeResponseId,
      status: failure || result.error ? 'failed' : 'completed',
      text: this.finalText || this.deltaText,
      result,
      ...(failure ? { failure: failureDebugDetails(failure) } : {}),
    });
    this.clearEvaluationTimer();
    this.evaluationPhase = 'idle';
    this.activeResponseId = undefined;
    this.deltaText = '';
    this.finalText = '';
    const safeResult = failure
      ? { ...result, error: failure.message }
      : result.error
        ? { ...result, error: 'Monitor evaluation failed.' }
        : result;
    const safeFailure =
      failure ??
      (safeResult.error
        ? monitorError(
            safeResult.error,
            'monitor_evaluation_failed',
            'protocol',
          )
        : undefined);
    if (safeResult.error) {
      this.needsRecycle = true;
      this.resetInputDiagnostics();
    }
    this.debug('proactive.monitor_result', {
      evaluation: this.evaluationSequence,
      triggered: safeResult.triggered,
      ...(safeResult.ignoredAction
        ? { ignoredAction: safeResult.ignoredAction }
        : {}),
      ...(safeFailure ? failureDebugDetails(safeFailure) : {}),
    });
    this.callbacks.onResult(safeResult, this.options.taskGeneration);
  }

  // 【補足】評価が evaluationTimeoutMs 以内に終わらなければタイムアウトエラーで評価を終える。
  private armEvaluationTimeout(): void {
    this.clearEvaluationTimer();
    this.evaluationTimer = setTimeout(() => {
      this.evaluationTimer = undefined;
      const error = monitorError(
        'Monitor evaluation timed out.',
        'monitor_evaluation_timeout',
        'transient',
      );
      this.finishEvaluation(
        {
          triggered: false,
          summary: '',
          currentState: '',
          error: error.message,
        },
        error,
      );
    }, this.evaluationTimeoutMs);
    this.evaluationTimer.unref?.();
  }

  private clearEvaluationTimer(): void {
    if (this.evaluationTimer !== undefined) {
      clearTimeout(this.evaluationTimer);
      this.evaluationTimer = undefined;
    }
  }

  // 【補足】接続の作り直しを開始する（多重実行しない）。失敗した場合は、その世代が今も最新なら
  // onLifecycleError で scheduler に伝え、次の評価要求で再度作り直しを試みる。
  private beginRecycle(): void {
    if (this.recycling || this.closed) return;
    this.recycling = true;
    this.ready = false;
    const connecting = this.connect();
    const generation = this.transportGeneration;
    void connecting
      .catch((error: unknown) => {
        this.needsRecycle = true;
        if (!this.closed && generation === this.transportGeneration) {
          this.deliverLifecycleFailure(
            error instanceof QwenRealtimeError
              ? error
              : monitorError(
                  'Monitor recycle failed.',
                  'monitor_recycle_failed',
                  'transient',
                ),
            generation,
          );
        }
      })
      .finally(() => {
        this.recycling = false;
      });
  }

  // 【補足】ソケットの送信バッファ（bufferedAmount）が上限を超えて詰まっているか。
  // ネットワークが遅いときにメモリへ際限なく溜め込まないための判定。
  private socketIsBackpressured(): boolean {
    const socket = this.socket;
    return Boolean(
      socket &&
        socket.readyState === socket.OPEN &&
        (socket.bufferedAmount ?? 0) >
          QWEN_REALTIME_LIMITS.maxBufferedSocketBytes,
    );
  }

  // 【補足】ソケットのイベントハンドラ外（送信失敗など）で検出した失敗を、現在の接続世代の失敗として
  // 処理する。内容は connect() 内の failConnection() と同じ（評価中なら評価エラー、そうでなければライフサイクルエラー）。
  private failCurrentTransport(error: QwenRealtimeError): void {
    const generation = this.transportGeneration;
    if (this.closed || this.failureSeenTransportGeneration === generation) {
      return;
    }
    this.failureSeenTransportGeneration = generation;
    this.ready = false;
    this.needsRecycle = true;
    this.resetInputDiagnostics();
    if (this.evaluationPhase !== 'idle') {
      this.failureDeliveredTransportGeneration = generation;
      this.finishEvaluation(
        {
          triggered: false,
          summary: '',
          currentState: '',
          error: error.message,
        },
        error,
      );
      return;
    }
    this.deliverLifecycleFailure(error, generation);
  }

  // 【補足】onLifecycleError を、最新の接続世代について 1 回だけ呼ぶ。
  private deliverLifecycleFailure(
    error: QwenRealtimeError,
    generation: number,
  ): void {
    if (
      this.closed ||
      generation !== this.transportGeneration ||
      this.failureDeliveredTransportGeneration === generation
    ) {
      return;
    }
    this.failureDeliveredTransportGeneration = generation;
    this.callbacks.onLifecycleError?.(error, this.options.taskGeneration);
  }

  // 【補足】イベントを送信する。閉じている・未接続・（enforceBackpressure 時に）詰まっている場合は送らず false。
  // 各イベントに一意の event_id を付け、送信できたものだけデバッグ記録に渡す。
  private send(
    body: Record<string, unknown>,
    enforceBackpressure = false,
  ): boolean {
    const socket = this.socket;
    if (
      this.closed ||
      !socket ||
      socket.readyState !== socket.OPEN ||
      (enforceBackpressure &&
        (socket.bufferedAmount ?? 0) >
          QWEN_REALTIME_LIMITS.maxBufferedSocketBytes)
    ) {
      return false;
    }
    const payload = { event_id: randomUUID(), ...body };
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      return false;
    }
    this.debugRecorder?.sent(payload);
    return true;
  }

  private debug(event: string, details: Record<string, unknown>): void {
    try {
      this.callbacks.onDebug?.(event, {
        taskId: this.options.taskId,
        taskGeneration: this.options.taskGeneration,
        transportGeneration: this.transportGeneration,
        ...details,
      });
    } catch {
      // Diagnostics must not interrupt media delivery or evaluation.
      // （診断処理がメディア送信や評価を中断させてはならない）
    }
  }
}
