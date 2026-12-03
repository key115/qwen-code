/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * DashScope qwen-omni realtime client, ported from
 * packages/cli/src/serve/live/qwen-realtime-session.ts.
 *
 * The transport, response-arbitration, and defensive-validation layers are
 * unchanged from the port. What changed for the standalone live daemon is the
 * tool surface: instead of a single hardcoded `background_agent` handoff tool
 * whose call stays open for the whole backend turn, the session accepts an
 * arbitrary tool list via config and dispatches every function call through
 * `onFunctionCall`, expecting a prompt receipt-style output for each call via
 * `submitFunctionOutput`.
 *
 * 日本語
 * DashScope の qwen-omni Realtime（リアルタイム音声対話）API 用クライアント。
 * packages/cli/src/serve/live/qwen-realtime-session.ts から移植したもの。
 *
 * 通信層（transport）、応答の調停（response-arbitration）、防御的な入力検証の層は移植元から変えていない。
 * 単体の live デーモン向けに変えたのはツール周り: 以前は `background_agent` という固定の handoff ツール 1 つだけで、
 * その呼び出しはバックエンドの 1 ターンが終わるまで開いたままだった。今は設定で任意のツール一覧を受け取り、
 * すべての関数呼び出し（function call）を `onFunctionCall` に流し、各呼び出しに対してすぐに
 * 「受付票（receipt）」形式の出力を `submitFunctionOutput` で返してもらう前提になっている。
 */

// 【補足】このファイルの役割: Qwen Live の音声対話の心臓部。WebSocket で Realtime API と繋ぎ、
// マイク音声/画像の送信、ASR（音声認識）結果の受信、モデル応答（音声・テキスト）の受信、
// ツール呼び出しの受け渡しを行う。外部に公開するのは openQwenRealtimeSession() と、その戻り値の
// QwenRealtimeSession オブジェクト（pushAudio / submitFunctionOutput / speakToUser など）。
// 主な呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts（LiveSession が通話ごとに開く）。
//
// 用語（このファイル全体で頻出）:
// - callEpoch: 通話（接続）ごとの識別子。古い通話向けの操作やイベントを取り違えないために全イベントに付ける。
// - response: モデルの 1 回の応答。サーバーが response.created → 各種 delta → response.done の順に送る。
// - authority: その応答を「誰が何の目的で」要求したか（ユーザー発話への直接応答、ツール結果の続き、
//   バックエンドからの読み上げ依頼、プロアクティブ通知など）。ツール実行を許すかの判断に使う。
// - inputItem: ユーザーの 1 発話（コミット済み音声入力）。応答と 1 対 1 で結び付け、二重応答や取り違えを防ぐ。
// - speechGeneration: ユーザーが話し始めるたびに増えるカウンタ。古い世代の応答要求を捨てる判定に使う。
//
// 構造: openQwenRealtimeSession() の中に大量のローカル変数（状態）とクロージャ（ローカル関数）を持ち、
// クラスの代わりにしている（Java ならフィールドとメソッドを持つクラスに相当）。
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { SocketLike } from './socket.js';
import { deriveWebSocketBase } from './socket.js';
import { escapeAnsiCtrlCodes } from './sanitize.js';

// 【補足】通話の世代 ID。string でも number でもよいユニオン型（union type）。
export type RealtimeCallEpoch = string | number;

// 【補足】音声のサンプリングレート（Hz）。入力（マイク → API）は 16kHz、出力（API → スピーカー）は 24kHz の PCM16。
export const QWEN_REALTIME_INPUT_SAMPLE_RATE = 16_000;
export const QWEN_REALTIME_OUTPUT_SAMPLE_RATE = 24_000;
// 【補足】システム指示（instructions）の最大文字数。live-session.ts の attachMemory() は
// これから基本指示の長さを引いて、記憶プロンプトに使える文字数を決めている。
export const MAX_REALTIME_INSTRUCTIONS_CHARS = 100_000;

// 【補足】サーバー（または壊れた/悪意ある応答）から過大なデータを受け取ってメモリを使い果たしたり、
// 逆にこちらから巨大なデータを送ったりしないための上限値の一覧。
// - maxInputAudioFrameBytes / maxInputImageBytes: 1 回に送れる音声フレーム / JPEG 画像のサイズ
// - maxOutputAudioFrameBytes: 受信する音声断片 1 つの上限
// - maxBufferedSocketBytes: 未送信バッファがこれを超えたら音声・画像を捨てる（バックプレッシャー対策）
// - maxIncomingMessageBytes: 受信メッセージ 1 件の上限（ws の maxPayload にも使う）
// - maxTranscriptChars / maxTextDeltaChars: 文字起こし全文 / テキスト断片の上限
// - maxFunctionArgumentsChars / maxFunctionOutputChars: ツール引数 / ツール結果の上限
// - maxPendingFunctionCalls: 同時に保持できる未完了ツール呼び出し数
// - maxIdentifierChars: ID 類の文字列長の上限
// `as const` は値をリテラル型かつ readonly にする（Java の static final 定数群に近い）。
export const QWEN_REALTIME_LIMITS = {
  maxInputAudioFrameBytes: 64 * 1024,
  maxInputImageBytes: 190 * 1024,
  maxOutputAudioFrameBytes: 256 * 1024,
  maxBufferedSocketBytes: 1024 * 1024,
  maxIncomingMessageBytes: 1024 * 1024,
  maxTranscriptChars: 256 * 1024,
  maxTextDeltaChars: 64 * 1024,
  maxFunctionArgumentsChars: 32 * 1024,
  maxFunctionOutputChars: 64 * 1024,
  maxPendingFunctionCalls: 8,
  maxIdentifierChars: 256,
} as const;

// 【補足】内部用の定数。
// - CONNECT_TIMEOUT_MS: 接続〜session.updated（準備完了）までの待ち時間上限。
// - NON_DIRECT_RESPONSE_*_TIMEOUT_MS: ユーザー発話以外（ツール継続・読み上げ等）の応答で、
//   response.created / response.done が来るまでの待ち時間上限。来なければ通話を失敗扱いにする。
// - MAX_RECENT_EVENT_IDS 等: 重複検知や履歴保持のための集合の上限（無制限に増えないように）。
// - PROTOCOL_DEBUG_EVENT_TYPES: onProtocolDebug でデバッグ情報を出すイベント種別。
const CONNECT_TIMEOUT_MS = 8000;
const NON_DIRECT_RESPONSE_CREATED_TIMEOUT_MS = 15_000;
const NON_DIRECT_RESPONSE_DONE_TIMEOUT_MS = 120_000;
const MAX_ERROR_MESSAGE_CHARS = 300;
const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;
const MAX_RECENT_EVENT_IDS = 512;
const MAX_TRACKED_INPUT_ITEMS = 32;
const MAX_RETAINED_TRANSCRIPT_ENTRIES = 512;
const PROTOCOL_DEBUG_EVENT_TYPES = new Set([
  'input_audio_buffer.speech_started',
  'input_audio_buffer.speech_stopped',
  'input_audio_buffer.committed',
  'conversation.item.created',
  'conversation.item.input_audio_transcription.completed',
  'conversation.item.input_audio_transcription.failed',
  'response.created',
  'response.done',
]);
// 【補足】モデルが「何も言わない」ことを選ぶための特別なツール名。呼ばれたら空の結果を返すだけ（dispatchFunctionCall 参照）。
// その下の 3 つは、モデルへ送るテキストメッセージに付けるプレフィックス。instructions.ts の指示文で
// [BACKEND] は「黙って文脈として読む」、[SPEAK_TO_USER] は「そのまま読み上げる」、
// [MERGE_WITH_USER] は「ユーザーへの返答に混ぜて話す」と意味づけている。
export const REMAIN_SILENT_TOOL_NAME = 'remain_silent';
const REALTIME_BACKEND_TEXT_PREFIX = '[BACKEND] ';
const REALTIME_SPEAK_TO_USER_PREFIX = '[SPEAK_TO_USER] ';
const REALTIME_MERGED_SPEECH_PREFIX = '[MERGE_WITH_USER] ';
// 【補足】許可されていないツール呼び出しに返す拒否用のツール結果（JSON 文字列）。
// 実行はせず、この結果をモデルに返して「このツールは使えない」と伝える。
const PROACTIVE_REPAIR_REJECTION_OUTPUT = JSON.stringify({
  status: 'error',
  note: 'This tool is not authorized for the Proactive repair turn.',
});
const RESPONSE_TOOL_REJECTION_OUTPUT = JSON.stringify({
  status: 'error',
  note: 'This response is not authorized to call tools.',
});

/**
 * OpenAI-style function tool declaration forwarded to the realtime provider.
 *
 * `capturesTranscript` marks handoff-style tools: when the model calls one,
 * the session captures the live transcript tail (so the orchestrator can pack
 * the recent voice context into the backend prompt) and marks the response as
 * delegated, which keeps the same user turn out of the direct-answer
 * transcript collection.
 *
 * `continuesResponse` marks receipt tools whose result needs another model
 * response. Asynchronous handoff receipts leave it unset because their later
 * backend events are the user-visible result.
 *
 * 日本語
 * Realtime プロバイダーへそのまま転送する、OpenAI 形式の関数ツール宣言。
 *
 * `capturesTranscript` は handoff 系ツールの目印。モデルがこれを呼ぶと、セッションは直近の会話の
 * 文字起こし（transcript）の末尾を取り出し（オーケストレーターが最近の音声のやり取りをバックエンドへの
 * プロンプトに詰められるように）、その応答を「委譲済み」とマークする。これにより同じユーザーターンが
 * 直接応答（direct-answer）の文字起こし収集に重複して入らない。
 *
 * `continuesResponse` は、結果を受けてモデルにもう一度応答させる必要がある受付票ツールの目印。
 * 非同期の handoff 受付票はこれを付けない。後から届くバックエンドのイベント自体がユーザーに見える結果になるため。
 * 【補足】capturesTranscript / continuesResponse はローカル専用のフラグで、サーバーへ送るときは除去される
 * （sendSessionUpdate / flushConfiguration で type と function だけを送る）。
 */
export interface RealtimeToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
  capturesTranscript?: boolean;
  continuesResponse?: boolean;
}
// 【補足】セッションを開くときの設定。endpoint は HTTP/WS どちらの URL でもよい（deriveQwenOmniRealtimeUrl で変換）。
// apiKey は Authorization ヘッダーで送る。instructions/tools は後から configure() で差し替え可能。
export interface QwenRealtimeConfig {
  endpoint: string;
  apiKey?: string;
  model: string;
  callEpoch: RealtimeCallEpoch;
  voice?: string;
  instructions: string;
  tools: readonly RealtimeToolDefinition[];
}

// 【補足】外部依存の差し込み口（テストで差し替えるため）。createWebSocket を渡せば偽のソケットを使え、
// abortSignal で接続を外部から中断でき、各タイムアウトも短く上書きできる（Java の DI に相当）。
export interface QwenRealtimeDeps {
  createWebSocket?: (
    url: string,
    options: {
      headers: Record<string, string>;
      maxPayload: number;
      perMessageDeflate: false;
      handshakeTimeout: number;
    },
  ) => SocketLike;
  abortSignal?: AbortSignal;
  connectTimeoutMs?: number;
  responseCreatedTimeoutMs?: number;
  responseDoneTimeoutMs?: number;
}

// 【補足】以下はコールバックに渡すイベントの型群。`extends` で共通項目（callEpoch, eventId）を継承する。
// フィールド名の後ろの `?` はオプショナル（無いことがある）を意味する。
export interface RealtimeEventContext {
  callEpoch: RealtimeCallEpoch;
  eventId?: string;
}

export interface RealtimeSpeechEvent extends RealtimeEventContext {
  itemId?: string;
  audioStartMs?: number;
  audioEndMs?: number;
}

export interface RealtimeInputTranscriptEvent extends RealtimeEventContext {
  itemId?: string;
  text: string;
  stash?: string;
  language?: string;
  emotion?: string;
}

export interface RealtimeResponseEvent extends RealtimeEventContext {
  responseId: string;
  inputItemId?: string;
  status?: string;
}

// 【補足】応答の発生源（authority）。
// - 'direct': ユーザーの発話に対する通常の応答（ツール呼び出し可能）
// - 'tool_continuation': ツール結果を受けてモデルが続きを話す応答
// - 'backend_speech': speakToUser() で依頼された読み上げ
// - 'proactive': プロアクティブ通知（監視・タイマーのイベント）への応答
// - 'proactive_repair': プロアクティブ用ツール呼び出しの修復依頼（テキストのみ、許可リストのツールだけ）
export type RealtimeResponseAuthority =
  | 'direct'
  | 'tool_continuation'
  | 'backend_speech'
  | 'proactive'
  | 'proactive_repair';

// 【補足】その応答でツール実行を許すか。'direct' はユーザーの実際の発話に紐づく応答だけに与えられる。
// 発話に紐づかない応答（読み上げ依頼など）でモデルが勝手にツールを呼ぶのを防ぐ安全策。
type RealtimeToolCapability = 'none' | 'direct';

// 【補足】応答がキャンセルされた理由: ユーザーの割り込み（話し始めた）/ クライアント側の取り消し / 新しい応答に置き換えられた。
export type RealtimeResponseCancellationReason =
  | 'user_interrupted'
  | 'client_cancelled'
  | 'superseded';

export interface RealtimeResponseDoneEvent extends RealtimeResponseEvent {
  authority?: RealtimeResponseAuthority;
  cancellationReason?: RealtimeResponseCancellationReason;
}

export interface RealtimeResponseCreatedEvent extends RealtimeResponseEvent {
  authority: RealtimeResponseAuthority;
}

export interface RealtimeOutputTextEvent extends RealtimeResponseEvent {
  itemId?: string;
  text: string;
  source: 'text' | 'audio_transcript';
}

export interface RealtimeOutputAudioEvent extends RealtimeResponseEvent {
  itemId?: string;
  audio: Uint8Array;
}

export interface RealtimeFunctionArgumentsEvent extends RealtimeResponseEvent {
  itemId?: string;
  callId: string;
  delta: string;
}

export interface RealtimeTranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
}

export interface RealtimeDirectTranscriptEvent extends RealtimeEventContext {
  responseId?: string;
  inputItemId?: string;
  entries: readonly RealtimeTranscriptEntry[];
}

// 【補足】画像を送らずに捨てた理由: 音声送信前（audio_not_started）/ 未接続 / 送信バッファ詰まり。
export interface RealtimeImageDroppedEvent extends RealtimeEventContext {
  reason:
    | 'audio_not_started'
    | 'connection_unavailable'
    | 'socket_backpressure';
  bufferedBytes: number;
}

export interface RealtimeFunctionCall extends RealtimeResponseEvent {
  itemId?: string;
  callId: string;
  name: string;
  /** Raw JSON argument string as sent by the model; parsing is the caller's job. （モデルが送った生の JSON 引数文字列。パースは呼び出し側の責務） */
  arguments: string;
  /** Transcript tail captured at call time for `capturesTranscript` tools; empty otherwise. （`capturesTranscript` ツールの場合に呼び出し時点で取り出した文字起こしの末尾。それ以外は空） */
  activeTranscript: readonly RealtimeTranscriptEntry[];
}

// 【補足】受信したが無視したイベントの通知（重複・古い応答・古い入力・古い呼び出し・キャンセル済み応答）。
export interface RealtimeIgnoredEvent extends RealtimeEventContext {
  type: string;
  reason:
    | 'duplicate_event'
    | 'stale_response'
    | 'stale_input'
    | 'stale_call'
    | 'cancelled_response';
}

export interface RealtimeCloseInfo {
  reason: 'client' | 'remote' | 'error';
  error?: QwenRealtimeError;
}

// 【補足】セッションが上位（live-session.ts）へ状況を知らせるためのコールバック群。すべて任意。
// 主なもの:
// - onReady: 接続と初期設定が完了した
// - onSpeechStarted / onSpeechStopped / onInputCommitted: ユーザー発話の開始・終了・確定（VAD による検出）
// - onInputTranscriptDelta / Done: ユーザー発話の文字起こし（途中経過 / 確定）
// - onOutputTextDelta / onOutputAudioDelta: モデル応答のテキスト・音声の断片（音声はスピーカーへ流す）
// - onFunctionCall: モデルがツールを呼んだ（上位が実行し submitFunctionOutput で結果を返す）
// - onResponseCreated / onResponseDone: 応答の開始・終了
// - onBargeIn: モデルが話している最中にユーザーが割り込んだ（再生中の音声を止めるために使う）
// - onDialogue: 記憶機能などに渡す「確定した会話 1 発言」
// - onError / onClose: エラー通知と切断通知
// コールバック内で例外が出ると通話全体を失敗扱いにする（下の callback() ヘルパー参照）。
export interface QwenRealtimeCallbacks {
  onDialogue?: (
    event: RealtimeEventContext & {
      inputItemId: string;
      role: 'user' | 'assistant';
      text: string;
      source?: 'normal' | 'filler';
      interrupted?: boolean;
    },
  ) => void;
  onReady?: (event: RealtimeEventContext & { sessionId?: string }) => void;
  onSpeechStarted?: (event: RealtimeSpeechEvent) => void;
  onSpeechStopped?: (event: RealtimeSpeechEvent) => void;
  onInputCommitted?: (
    event: RealtimeSpeechEvent & { responsePending: boolean },
  ) => void;
  onInputTranscriptDelta?: (event: RealtimeInputTranscriptEvent) => void;
  onInputTranscriptDone?: (event: RealtimeInputTranscriptEvent) => void;
  onOutputTextDelta?: (event: RealtimeOutputTextEvent) => void;
  onOutputTextDone?: (event: RealtimeOutputTextEvent) => void;
  onOutputAudioDelta?: (event: RealtimeOutputAudioEvent) => void;
  onOutputAudioDone?: (
    event: RealtimeResponseEvent & { itemId?: string },
  ) => void;
  onFunctionArgumentsDelta?: (event: RealtimeFunctionArgumentsEvent) => void;
  onFunctionCall?: (event: RealtimeFunctionCall) => void;
  onResponseCreated?: (event: RealtimeResponseCreatedEvent) => void;
  onResponseDone?: (event: RealtimeResponseDoneEvent) => void;
  onDirectTranscript?: (event: RealtimeDirectTranscriptEvent) => void;
  onBargeIn?: (event: RealtimeResponseEvent) => void;
  onIgnoredEvent?: (event: RealtimeIgnoredEvent) => void;
  onProtocolDebug?: (details: Record<string, unknown>) => void;
  onAudioDropped?: (event: RealtimeEventContext) => void;
  onImageDropped?: (event: RealtimeImageDroppedEvent) => void;
  onError?: (error: QwenRealtimeError) => void;
  onClose?: (info: RealtimeCloseInfo) => void;
}

// 【補足】submitFunctionOutput() でどの呼び出しへの結果かを指定するための参照（通話世代 + call_id）。
export interface RealtimeFunctionCallRef {
  callEpoch: RealtimeCallEpoch;
  callId: string;
}

// 【補足】discardPendingInput: true なら、文字起こしが終わっていない発話が残っていても失敗扱いにせず閉じる。
export interface RealtimeCloseOptions {
  discardPendingInput?: boolean;
}

// 【補足】openQwenRealtimeSession() が返すセッション操作のインターフェース。
// - closed: 切断時に解決される Promise（Java の CompletableFuture に相当）
// - configure: 指示文とツール一覧の差し替え（応答中なら終わるまで送信を保留）
// - pushAudio / pushImage: マイク音声（PCM16）/ カメラ・画面の JPEG を送る
// - commitInputAudio / clearInputAudio: 入力音声バッファの確定 / 破棄
// - cancelResponse: 現在の応答を取り消す
// - sendBackendContext: [BACKEND] 付きの「黙って読む」文脈を追加（応答は作らない）
// - speakToUser: [SPEAK_TO_USER] 付きで読み上げ応答を要求
// - respondToProactiveEvent / requestProactiveRepair: プロアクティブ通知の応答 / ツール呼び出し修復の要求
// - takeTranscriptTail: まだ取り出していない直接応答の文字起こしを取り出す
// 戻り値の boolean は多くが「送信（受付）できたか」。false ならソケット切断や状態不一致で受け付けなかった。
export interface QwenRealtimeSession {
  readonly callEpoch: RealtimeCallEpoch;
  readonly closed: Promise<RealtimeCloseInfo>;
  flushDialogue: () => void;
  configure: (update: {
    instructions: string;
    tools: readonly RealtimeToolDefinition[];
  }) => boolean;
  pushAudio: (pcm16: Uint8Array) => boolean;
  pushImage: (jpegBase64: string) => boolean;
  commitInputAudio: () => boolean;
  clearInputAudio: () => boolean;
  cancelResponse: () => boolean;
  /** Submit the (receipt-style) output for a dispatched function call. （振り分け済みの関数呼び出しに対して受付票形式の出力を返す） */
  submitFunctionOutput: (
    ref: RealtimeFunctionCallRef,
    output: string,
  ) => boolean;
  sendBackendContext: (text: string) => boolean;
  speakToUser: (message: string) => boolean;
  respondToProactiveEvent: (event: string) => boolean;
  requestProactiveRepair: (
    instruction: string,
    allowedToolNames: readonly string[],
  ) => boolean;
  takeTranscriptTail: () => readonly RealtimeTranscriptEntry[];
  close: (options?: RealtimeCloseOptions) => void;
}

// 【補足】エラーの分類。'configuration'（API キー・エンドポイント・モデル名の誤りなど、再試行しても直らない）、
// 'transient'（レート制限・5xx・タイムアウトなど一時的で再接続で直りうる）、'protocol'（想定外の応答形式など）。
// 上位はこれを見て再接続するか、ユーザーに設定を直すよう伝えるかを決める。
export type QwenRealtimeErrorKind = 'configuration' | 'transient' | 'protocol';

export interface QwenRealtimeErrorOptions {
  kind?: QwenRealtimeErrorKind;
  status?: number;
  providerType?: string;
  param?: string;
  closeCode?: number;
}

// 【補足】エラーコード・メッセージ・HTTP ステータスからエラー種別を推定する。
// 1. 429 / 5xx / 接続系コード / メッセージ中の rate limit・timeout 等の語 → 'transient'
// 2. 400/401/403/404 / invalid api key・unauthorized・model not found 等の語 → 'configuration'
// 3. どちらでもなければ → 'protocol'
// 一時的エラーの判定を先に行うので、両方の語を含む場合は 'transient' が優先される。
function classifyRealtimeErrorKind(
  code: string | undefined,
  message: string,
  status?: number,
): QwenRealtimeErrorKind {
  const normalized = `${code ?? ''} ${message}`.toLowerCase();
  if (
    status === 429 ||
    (status !== undefined && status >= 500 && status <= 599) ||
    [
      'connection_closed',
      'connection_failed',
      'connection_timeout',
      'socket_error',
      'send_failed',
    ].includes(code ?? '') ||
    /\b429\b|rate[ _.-]?limit|throttl|limit_requests|limitrequests|resourceexhausted|resource_exhausted|limit_burst_rate|insufficient_quota|service_unavailable|internal[ _.-]?error|system[ _.-]?error|modelservicefailed|timeout|temporar/.test(
      normalized,
    )
  ) {
    return 'transient';
  }
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    /invalid[ _.-]?(api[ _.-]?key|endpoint|model|request)|authentication|unauthori[sz]ed|forbidden|permission|model[ _.-]?(not[ _.-]?found|not[ _.-]?supported)/.test(
      normalized,
    )
  ) {
    return 'configuration';
  }
  return 'protocol';
}

// 【補足】このモジュール専用のエラー型。fatal が true なら通話は続行不可（切断される）。
// kind を明示しなければ classifyRealtimeErrorKind で自動判定する。
export class QwenRealtimeError extends Error {
  readonly code?: string;
  readonly fatal: boolean;
  readonly kind: QwenRealtimeErrorKind;
  readonly status?: number;
  readonly providerType?: string;
  readonly param?: string;
  readonly closeCode?: number;

  constructor(
    message: string,
    code?: string,
    fatal = true,
    options: QwenRealtimeErrorOptions = {},
  ) {
    super(message);
    this.name = 'QwenRealtimeError';
    this.code = code;
    this.fatal = fatal;
    this.kind =
      options.kind ?? classifyRealtimeErrorKind(code, message, options.status);
    this.status = options.status;
    this.providerType = options.providerType;
    this.param = options.param;
    this.closeCode = options.closeCode;
  }
}

// 【補足】モデルから受け取り中/処理中のツール呼び出し 1 件の状態。
// - arguments: ストリーミングで届く引数文字列を連結したもの
// - dispatched: 上位（onFunctionCall）へ渡したか、あるいは自動で結果を決めたか
// - outputSubmitted: ツール結果を API へ送ったか
// - responseCompleted: この呼び出しを含む応答が response.done になったか
// - pendingOutput: 応答がまだ進行中のため送信を保留している結果（応答完了後に送る）
// - repairDeferred / repairEventId: proactive_repair 応答の呼び出しを、応答完了まで実行保留しているか
interface PendingFunctionCall {
  responseId: string;
  itemId?: string;
  callId: string;
  name?: string;
  arguments: string;
  dispatched: boolean;
  outputSubmitted: boolean;
  responseCompleted: boolean;
  speechGeneration: number;
  repairDeferred?: boolean;
  repairEventId?: string;
  pendingOutput?: {
    output: string;
  };
}

// 【補足】こちらから送る response.create（応答生成要求）1 件。同時に 1 つしか応答を走らせないため、
// 実行中なら responseCreateQueue に積まれ、前の応答が終わってから順に送られる。
// speechMessage があれば、要求前に [SPEAK_TO_USER] 等のプレフィックス付きメッセージとして会話に追加する。
interface ResponseCreateRequest {
  requestId: string;
  authority: RealtimeResponseAuthority;
  speechMessage?: string;
  inputItemId?: string;
  speechGeneration: number;
  cancelled: boolean;
  cancellationReason?: RealtimeResponseCancellationReason;
  repairAllowedToolNames?: ReadonlySet<string>;
  toolCapability: RealtimeToolCapability;
}

// 【補足】ツール結果を返した後にモデルへ「続きを話して」と頼む（tool_continuation 応答）ための保留情報。
interface ToolContinuationState {
  speechGeneration: number;
  toolCapability: RealtimeToolCapability;
  inputItemId?: string;
}

// 【補足】サーバーから受信した JSON メッセージ。中身は信用できないので unknown として扱い、使う前に型を検査する。
interface ProviderMessage extends Record<string, unknown> {
  type?: unknown;
  event_id?: unknown;
}

// 【補足】設定のエンドポイントから Realtime の WebSocket URL を作る。
// 1. スキームは http/https/ws/wss のみ許可。URL に認証情報（user:pass@ や api_key= 等のクエリ）があれば拒否
//    （ログや URL に API キーが漏れるのを防ぐため。キーはヘッダーで送る）。
// 2. http(s) なら socket.ts の deriveWebSocketBase で ws(s) のベースに変換し、/api-ws/v1/realtime を付ける。
// 3. ws(s) ならパス末尾に /api-ws/v1/realtime が無ければ付ける。
// 4. 最後に ?model=<モデル名> を設定する。
// 例: https://dashscope.aliyuncs.com/compatible-mode/v1 + qwen3.5-omni-plus-realtime
//   → wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.5-omni-plus-realtime
export function deriveQwenOmniRealtimeUrl(
  endpoint: string,
  model: string,
): string {
  const parsed = new URL(endpoint);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error('Realtime endpoint must use HTTP or WebSocket.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Realtime endpoint must not contain credentials.');
  }
  for (const name of parsed.searchParams.keys()) {
    if (/api.?key|authorization|token/i.test(name)) {
      throw new Error('Realtime endpoint must not contain credentials.');
    }
  }

  let url: URL;
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    const base = deriveWebSocketBase(parsed.toString());
    url = new URL(
      parsed.pathname.replace(/\/+$/, '').endsWith('/api-ws/v1/realtime')
        ? base
        : `${base}/api-ws/v1/realtime`,
    );
    for (const [name, value] of parsed.searchParams) {
      url.searchParams.append(name, value);
    }
  } else {
    url = parsed;
    if (!url.pathname.replace(/\/+$/, '').endsWith('/api-ws/v1/realtime')) {
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/api-ws/v1/realtime`;
    }
  }
  url.searchParams.set('model', model);
  return url.toString();
}

// 【補足】以下は受信データの検証ヘルパー。`value is Record<...>` は型ガード（type predicate）で、
// true を返した後の分岐では TypeScript が value をオブジェクト型として扱えるようになる。
// optionalString は「文字列かつ長さ上限内」のときだけ値を返し、それ以外は undefined にする。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(
  value: unknown,
  maxChars: number = QWEN_REALTIME_LIMITS.maxIdentifierChars,
): string | undefined {
  return typeof value === 'string' && value.length <= maxChars
    ? value
    : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

// 【補足】エラーメッセージを安全な文字列にする。API キーが含まれていれば [REDACTED] に置換し、
// ANSI 制御シーケンスを無害化し、長さを MAX_ERROR_MESSAGE_CHARS に切り詰める。
function sanitizeErrorText(raw: unknown, apiKey?: string): string {
  let text =
    typeof raw === 'string'
      ? raw
      : Buffer.isBuffer(raw) || raw instanceof Uint8Array
        ? Buffer.from(raw).toString('utf8')
        : 'Qwen Realtime request failed.';
  if (apiKey) text = text.split(apiKey).join('[REDACTED]');
  return escapeAnsiCtrlCodes(text).slice(0, MAX_ERROR_MESSAGE_CHARS);
}

// 【補足】"429" のような 3 桁文字列または数値を、100〜599 の範囲の HTTP ステータスとして読む。
function optionalHttpStatus(value: unknown): number | undefined {
  const status =
    typeof value === 'string' && /^\d{3}$/.test(value)
      ? Number(value)
      : optionalFiniteNumber(value);
  return status !== undefined && status >= 100 && status <= 599
    ? Math.trunc(status)
    : undefined;
}

// 【補足】response.done の status=failed から、status_details.error の内容を元にエラーを作る（fatal=false）。
function responseFailureError(
  response: Record<string, unknown> | undefined,
  apiKey?: string,
): QwenRealtimeError {
  const details = isRecord(response?.['status_details'])
    ? response['status_details']
    : undefined;
  const providerError = isRecord(details?.['error'])
    ? details['error']
    : undefined;
  const code = optionalString(providerError?.['code']) ?? 'response_failed';
  const status = optionalHttpStatus(
    providerError?.['status'] ?? details?.['status'],
  );
  const providerType = optionalString(providerError?.['type']);
  const param = optionalString(providerError?.['param']);
  const message = sanitizeErrorText(
    providerError?.['message'] ??
      details?.['reason'] ??
      'Realtime response failed.',
    apiKey,
  );
  return new QwenRealtimeError(message, code, false, {
    kind: classifyRealtimeErrorKind(code, message, status),
    ...(status !== undefined ? { status } : {}),
    ...(providerType ? { providerType } : {}),
    ...(param ? { param } : {}),
  });
}

// 【補足】WebSocket へのアップグレード（HTTP → WS 切替）が HTTP エラーで拒否された場合のエラーを作る。
// レスポンス本文が JSON なら error.code / error.message を使い、無ければ http_<status> を使う。
function upgradeFailureError(
  status: number | undefined,
  body: string,
  apiKey?: string,
): QwenRealtimeError {
  let payload: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    payload = isRecord(parsed) ? parsed : undefined;
  } catch {
    payload = undefined;
  }
  const providerError = isRecord(payload?.['error'])
    ? payload['error']
    : payload;
  const code =
    optionalString(providerError?.['code']) ??
    (status ? `http_${status}` : 'connection_failed');
  const fallback = status
    ? `Realtime provider rejected the WebSocket upgrade (${status}).`
    : 'Realtime provider rejected the WebSocket upgrade.';
  const message =
    typeof providerError?.['message'] === 'string'
      ? sanitizeErrorText(providerError['message'], apiKey)
      : fallback;
  return new QwenRealtimeError(message, code, true, {
    kind: classifyRealtimeErrorKind(code, message, status),
    ...(status !== undefined ? { status } : {}),
  });
}

// 【補足】サーバーから届いた base64 音声断片を検証してバイト列に戻す。
// 文字種・長さ・PCM16（2 バイト単位）であること・上限サイズを確認し、不正なら undefined。
function parseAudioDelta(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const maxBase64Chars =
    Math.ceil(QWEN_REALTIME_LIMITS.maxOutputAudioFrameBytes / 3) * 4 + 4;
  if (value.length > maxBase64Chars || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return undefined;
  }
  const decoded = Buffer.from(value, 'base64');
  if (
    decoded.length === 0 ||
    decoded.length % 2 !== 0 ||
    decoded.length > QWEN_REALTIME_LIMITS.maxOutputAudioFrameBytes
  ) {
    return undefined;
  }
  return new Uint8Array(decoded);
}

// 【補足】送信する画像が「サイズ上限内の正しい JPEG の base64」かを検証する。
// JPEG は先頭 0xFFD8（SOI）・末尾 0xFFD9（EOI）で始まり/終わるので、それを確認する。
// 最後の再エンコード一致チェックで、非正規な base64 表現も弾く。
function isBoundedJpegBase64(value: string): boolean {
  const maxBase64Chars =
    Math.ceil(QWEN_REALTIME_LIMITS.maxInputImageBytes / 3) * 4;
  if (
    value.length === 0 ||
    value.length > maxBase64Chars ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  ) {
    return false;
  }
  const jpeg = Buffer.from(value, 'base64');
  return (
    jpeg.byteLength >= 4 &&
    jpeg.byteLength <= QWEN_REALTIME_LIMITS.maxInputImageBytes &&
    jpeg[0] === 0xff &&
    jpeg[1] === 0xd8 &&
    jpeg[jpeg.byteLength - 2] === 0xff &&
    jpeg[jpeg.byteLength - 1] === 0xd9 &&
    jpeg.toString('base64') === value
  );
}

// 【補足】Realtime セッションを開くメイン関数。接続して初期設定が完了（session.updated 受信）したら
// QwenRealtimeSession で解決される Promise を返す。失敗時は QwenRealtimeError で reject。
// 全体の流れ:
// 1. 設定を検証し、WebSocket URL を作って接続する。
// 2. サーバーから session.created が来たら session.update（音声形式・VAD・指示・ツール）を送る。
// 3. session.updated で準備完了 → Promise を resolve。
// 4. 以後は ws.on('message') の switch でイベントを処理し、状態を更新してコールバックを呼ぶ。
// 5. エラー・切断・中断（AbortSignal）・接続タイムアウトはすべて fail() / settleClosed() に集約する。
// 応答は常に 1 つだけ実行し、他の応答要求はキューに積む（同時に 2 つ話し出さないため）。
export function openQwenRealtimeSession(
  config: QwenRealtimeConfig,
  callbacks: QwenRealtimeCallbacks = {},
  deps: QwenRealtimeDeps = {},
): Promise<QwenRealtimeSession> {
  const connectTimeoutMs = deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const responseCreatedTimeoutMs =
    deps.responseCreatedTimeoutMs ?? NON_DIRECT_RESPONSE_CREATED_TIMEOUT_MS;
  const responseDoneTimeoutMs =
    deps.responseDoneTimeoutMs ?? NON_DIRECT_RESPONSE_DONE_TIMEOUT_MS;
  const createWebSocket =
    deps.createWebSocket ??
    ((url, options) =>
      new WebSocket(url, {
        headers: options.headers,
        maxPayload: options.maxPayload,
        perMessageDeflate: options.perMessageDeflate,
        handshakeTimeout: options.handshakeTimeout,
      }) as unknown as SocketLike);

  // 【補足】Promise コンストラクタ内で接続処理を行い、session.updated 受信時に resolve、失敗時に reject する。
  // 以降のローカル変数・関数はすべてこの 1 回の接続（通話）の状態を表すクロージャ。
  return new Promise<QwenRealtimeSession>((resolve, reject) => {
    if (
      typeof config.instructions !== 'string' ||
      config.instructions.length > MAX_REALTIME_INSTRUCTIONS_CHARS
    ) {
      reject(
        new QwenRealtimeError(
          'Realtime instructions exceed the supported size.',
          'instructions_too_large',
          true,
          { kind: 'configuration' },
        ),
      );
      return;
    }
    if (deps.abortSignal?.aborted) {
      reject(new QwenRealtimeError('Realtime connection was aborted.'));
      return;
    }

    let realtimeUrl: string;
    try {
      realtimeUrl = deriveQwenOmniRealtimeUrl(config.endpoint, config.model);
    } catch (error) {
      reject(
        new QwenRealtimeError(
          sanitizeErrorText(
            error instanceof Error ? error.message : error,
            config.apiKey,
          ),
          'invalid_endpoint',
          true,
          { kind: 'configuration' },
        ),
      );
      return;
    }

    // 【補足】API キーは URL ではなく Authorization: Bearer ヘッダーで送る。
    // perMessageDeflate: false は WebSocket 圧縮を無効化（圧縮爆弾対策と遅延低減のため【推測】）。
    let ws: SocketLike;
    try {
      ws = createWebSocket(realtimeUrl, {
        headers: config.apiKey
          ? { Authorization: `Bearer ${config.apiKey}` }
          : {},
        maxPayload: QWEN_REALTIME_LIMITS.maxIncomingMessageBytes,
        perMessageDeflate: false,
        handshakeTimeout: connectTimeoutMs,
      });
    } catch (error) {
      reject(
        new QwenRealtimeError(
          sanitizeErrorText(
            error instanceof Error ? error.message : error,
            config.apiKey,
          ),
          'connection_failed',
          true,
          { kind: 'transient' },
        ),
      );
      return;
    }

    // 【補足】ここから接続ごとの状態変数。主なもの:
    // - ready: session.updated を受け取り準備完了したか / settled: 外側の Promise を解決・拒否済みか
    // - terminal: 失敗または相手側切断で終了したか / closedByClient: こちらから close() したか
    // - activeResponseId / activeResponseAuthority: 現在実行中の応答とその発生源
    // - pendingResponseCreate: response.create を送ったが response.created がまだ来ていない要求
    // - responseCreateQueue: 実行待ちの応答要求の列
    // - speechGeneration: ユーザー発話ごとに増える世代番号（古い要求の破棄判定）
    // - directResponsePending: ユーザー発話への直接応答を要求すべき/要求中の状態
    // - effectiveInstructions / effectiveTools / configurationDirty: 現在の設定と「未送信の変更あり」フラグ
    // - speechInputInProgress / speechCommitPending: 発話中 / 発話は終わったが入力確定待ち
    // Map / Set 群: 応答 ID や入力アイテム ID ごとの付随情報（発生源・ツール許可・文字起こし等）を保持する。
    let ready = false;
    let settled = false;
    let terminal = false;
    let closedByClient = false;
    let sessionUpdateSent = false;
    let activeResponseId: string | undefined;
    let lastCompletedResponseId: string | undefined;
    let activeAudioResponseId: string | undefined;
    let pendingResponseCreate: ResponseCreateRequest | undefined;
    let responseCreateQueue: ResponseCreateRequest[] = [];
    let speechGeneration = 0;
    let speechGenerationAdvancedForInput = false;
    let directResponsePending = false;
    let activeResponseAuthority: RealtimeResponseAuthority | undefined;
    let effectiveInstructions = config.instructions;
    let effectiveTools = [...config.tools];
    let configurationDirty = false;
    let responseInstructions = false;
    const toolsByName = new Map<string, RealtimeToolDefinition>(
      config.tools.map((tool) => [tool.function.name, tool]),
    );
    let backpressureWarned = false;
    let hasSentInputAudio = false;
    let speechInputInProgress = false;
    let speechCommitPending = false;
    let responseCreatedInProgress = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let responseCreatedTimer: ReturnType<typeof setTimeout> | undefined;
    let responseDoneTimer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const cancelledResponseIds = new Set<string>();
    const cancelledResponseReasons = new Map<
      string,
      RealtimeResponseCancellationReason
    >();
    const recentEventIds = new Set<string>();
    const pendingCalls = new Map<string, PendingFunctionCall>();
    const toolContinuationStates = new Map<string, ToolContinuationState>();
    const pendingSpeechItemIds = new Set<string>();
    const committedInputItemIds = new Set<string>();
    const completedInputTranscripts = new Map<string, string>();
    const responseInputItemIds = new Map<string, string>();
    const consumedInputItemIds = new Set<string>();
    const transcriptEntries: RealtimeTranscriptEntry[] = [];
    const pendingDirectTranscriptEntries: RealtimeTranscriptEntry[] = [];
    const collectedDirectResponseIds = new Set<string>();
    const collectedDirectInputItemIds = new Set<string>();
    const responseAuthorities = new Map<string, RealtimeResponseAuthority>();
    const responseToolCapabilities = new Map<string, RealtimeToolCapability>();
    const responseWithTools = new Set<string>();
    const dialogueInputs = new Set<string>();
    const dialogueResponses = new Set<string>();
    const dialoguePrefixes = new Map<string, string>();
    const repairToolAllowlists = new Map<string, ReadonlySet<string>>();
    const delegatedResponseIds = new Set<string>();
    const responseOutputText = new Map<
      string,
      { text: string; audioTranscript: string }
    >();
    let newInputEntry = false;
    let newOutputEntry = false;
    let resolveClosed: (info: RealtimeCloseInfo) => void = () => undefined;
    const closed = new Promise<RealtimeCloseInfo>((res) => {
      resolveClosed = res;
    });
    let closedSettled = false;

    // 【補足】デバッグ用に、受信イベントの要点（ID・種別・内部状態の件数など）を onProtocolDebug へ渡す。
    // 本文や任意文字列は渡さず、ID は英数記号のみで API キーを含まないものだけ、列挙値は許可リスト内だけに絞る
    // （ログに機密や制御文字が混ざらないように）。
    const protocolDebug = (message: ProviderMessage, type: string): void => {
      if (!callbacks.onProtocolDebug || !PROTOCOL_DEBUG_EVENT_TYPES.has(type))
        return;
      try {
        const identifier = (value: unknown): string | undefined => {
          const id = optionalString(value);
          return id &&
            /^[A-Za-z0-9_.:-]+$/.test(id) &&
            (!config.apiKey || !id.includes(config.apiKey))
            ? id
            : undefined;
        };
        const enumeration = (value: unknown, allowed: readonly string[]) =>
          typeof value === 'string' && allowed.includes(value)
            ? value
            : undefined;
        const item = isRecord(message['item']) ? message['item'] : undefined;
        const response = isRecord(message['response'])
          ? message['response']
          : undefined;
        const details = isRecord(response?.['status_details'])
          ? response['status_details']
          : undefined;
        const itemId = optionalString(
          type === 'conversation.item.created'
            ? item?.['id']
            : message['item_id'],
        );
        const responseId = optionalString(
          response?.['id'] ?? message['response_id'],
        );
        const contentKinds = Array.isArray(item?.['content'])
          ? [
              ...new Set(
                item['content'].flatMap((part) => {
                  const kind = isRecord(part)
                    ? enumeration(part['type'], [
                        'input_audio',
                        'input_text',
                        'input_image',
                        'audio',
                        'text',
                      ])
                    : undefined;
                  return kind ? [kind] : [];
                }),
              ),
            ]
          : undefined;
        callbacks.onProtocolDebug({
          type,
          eventId: identifier(message.event_id),
          itemId: identifier(itemId),
          responseId: identifier(responseId),
          activeResponseId: identifier(activeResponseId),
          activeResponseAuthority,
          responseCancelled:
            responseId !== undefined && cancelledResponseIds.has(responseId),
          cancellationReason:
            responseId === undefined
              ? undefined
              : cancelledResponseReasons.get(responseId),
          itemType: enumeration(item?.['type'], [
            'message',
            'function_call',
            'function_call_output',
          ]),
          role: enumeration(item?.['role'], ['user', 'assistant', 'system']),
          contentKinds,
          responseStatus: enumeration(response?.['status'], [
            'in_progress',
            'completed',
            'cancelled',
            'failed',
            'incomplete',
          ]),
          statusType: enumeration(details?.['type'], [
            'completed',
            'cancelled',
            'failed',
            'incomplete',
          ]),
          statusReason: enumeration(details?.['reason'], [
            'turn_detected',
            'client_cancelled',
            'user_interrupted',
            'superseded',
            'max_output_tokens',
            'content_filter',
          ]),
          pendingSpeechItems: pendingSpeechItemIds.size,
          committedInputItems: committedInputItemIds.size,
          completedInputTranscripts: completedInputTranscripts.size,
          consumedInputItems: consumedInputItemIds.size,
          hasPendingSpeechItem:
            itemId !== undefined && pendingSpeechItemIds.has(itemId),
          hasCommittedInputItem:
            itemId !== undefined && committedInputItemIds.has(itemId),
          hasCompletedInputTranscript:
            itemId !== undefined && completedInputTranscripts.has(itemId),
          hasConsumedInputItem:
            itemId !== undefined && consumedInputItemIds.has(itemId),
          hasPendingResponseCreate: pendingResponseCreate !== undefined,
          queuedResponseCreates: responseCreateQueue.length,
          hasSentInputAudio,
          speechInputInProgress,
          speechCommitPending,
          directResponsePending,
        });
      } catch {
        // Diagnostics must not change the call's protocol or lifecycle.
        // 診断処理が通話のプロトコルやライフサイクルに影響してはならない（例外は握りつぶす）。
      }
    };

    // 【補足】上位コールバックを安全に呼ぶヘルパー。コールバックが例外を投げたら callback_failed として
    // 通話を失敗させ false を返す（呼び出し側は false なら後続処理を中断する）。
    const callback = (fn: (() => void) | undefined): boolean => {
      if (!fn) return true;
      try {
        fn();
        return true;
      } catch (error) {
        fail(
          new QwenRealtimeError(
            sanitizeErrorText(
              error instanceof Error ? error.message : error,
              config.apiKey,
            ),
            'callback_failed',
          ),
        );
        return false;
      }
    };

    // 【補足】closed Promise を一度だけ解決し onClose を呼ぶ。終了後の観測側の例外は無視する。
    const settleClosed = (info: RealtimeCloseInfo) => {
      if (closedSettled) return;
      closedSettled = true;
      resolveClosed(info);
      try {
        callbacks.onClose?.(info);
      } catch {
        /* ignore observer failures after shutdown （終了後の観測側の失敗は無視） */
      }
    };

    const clearConnectTimer = () => {
      if (!connectTimer) return;
      clearTimeout(connectTimer);
      connectTimer = undefined;
    };

    const clearResponseCreatedTimer = () => {
      if (!responseCreatedTimer) return;
      clearTimeout(responseCreatedTimer);
      responseCreatedTimer = undefined;
    };

    const clearResponseDoneTimer = () => {
      if (!responseDoneTimer) return;
      clearTimeout(responseDoneTimer);
      responseDoneTimer = undefined;
    };

    const clearResponseTimers = () => {
      clearResponseCreatedTimer();
      clearResponseDoneTimer();
    };

    const removeAbortListener = () => {
      if (!abortListener) return;
      deps.abortSignal?.removeEventListener('abort', abortListener);
      abortListener = undefined;
    };

    const closeSocket = () => {
      try {
        ws.close();
      } catch {
        /* ignore （例外は無視する） */
      }
    };

    const notifyError = (error: QwenRealtimeError) => {
      try {
        callbacks.onError?.(error);
      } catch {
        /* ignore error observer failures （エラー通知先の失敗は無視） */
      }
    };

    // 【補足】「ユーザーが話した内容の文字起こしが終わる前に接続が切れた」ことを表すエラー。
    // pendingInputLossError() は、発話中・確定待ち・確定済みだが文字起こし未完了の入力があればこのエラーを返す。
    // 一時的エラーで切れた場合でも、発話が失われたことを上位に正しく伝えるために使う（fail() 参照）。
    const unrecoverableInputError = (): QwenRealtimeError =>
      new QwenRealtimeError(
        'Realtime connection ended before accepted speech finished transcribing.',
        'unrecoverable_input',
        true,
        { kind: 'protocol' },
      );

    const pendingInputLossError = (): QwenRealtimeError | undefined => {
      const hasUnresolvedCommittedInput = [...committedInputItemIds].some(
        (itemId) => !completedInputTranscripts.has(itemId),
      );
      return speechInputInProgress ||
        speechCommitPending ||
        hasUnresolvedCommittedInput
        ? unrecoverableInputError()
        : undefined;
    };

    // 【補足】致命的な失敗の集約処理（一度だけ実行）。タイマー・中断リスナー・ソケットを片付け、
    // 準備完了前なら外側の Promise を reject、準備完了後なら onError で通知し、最後に closed を解決する。
    // transient なエラーでも未処理の発話が残っていれば unrecoverable_input に差し替えて報告する。
    // `function` 宣言にしているのは、上で定義した const 関数（callback 等）から巻き上げ（hoisting）で参照するため。
    function fail(error: QwenRealtimeError): void {
      if (terminal) return;
      const inputLossError = pendingInputLossError();
      const reportedError =
        error.kind === 'transient' && inputLossError ? inputLossError : error;
      terminal = true;
      if (activeResponseId) collectDialogueResponse(activeResponseId, true);
      clearConnectTimer();
      clearResponseTimers();
      removeAbortListener();
      closeSocket();
      if (!settled) {
        settled = true;
        reject(reportedError);
      } else {
        notifyError(reportedError);
      }
      settleClosed({ reason: 'error', error: reportedError });
    }

    const protocolError = (message: string, code: string) => {
      fail(new QwenRealtimeError(message, code));
    };

    // 【補足】API へ JSON イベントを送る共通関数。毎回ランダムな event_id を付ける。
    // 終了済み・未接続なら送らず false。送信例外は send_failed として通話を失敗させる。
    const sendJson = (body: Record<string, unknown>): boolean => {
      if (terminal || closedByClient || ws.readyState !== ws.OPEN) return false;
      try {
        ws.send(JSON.stringify({ event_id: randomUUID(), ...body }));
        return true;
      } catch (error) {
        fail(
          new QwenRealtimeError(
            sanitizeErrorText(
              error instanceof Error ? error.message : error,
              config.apiKey,
            ),
            'send_failed',
          ),
        );
        return false;
      }
    };

    // 【補足】非 direct 応答のタイムアウト時、上位へ failed の onResponseDone を通知してから通話を失敗させる。
    const reportResponseTimeout = (
      request: ResponseCreateRequest,
      responseId: string,
      phase: 'created' | 'done',
    ): void => {
      callback(() =>
        callbacks.onResponseDone?.({
          callEpoch: config.callEpoch,
          responseId,
          status: 'failed',
          authority: request.authority,
          ...(request.cancellationReason
            ? { cancellationReason: request.cancellationReason }
            : {}),
        }),
      );
      fail(
        new QwenRealtimeError(
          `Realtime ${request.authority} response timed out waiting for response.${phase}.`,
          `response_${phase}_timeout`,
          true,
          { kind: 'transient' },
        ),
      );
    };

    // 【補足】configure() で変更された指示・ツールを session.update で送る。
    // 応答が実行中・作成待ちのときに設定を変えると、その応答がどの設定で動くか曖昧になるため、
    // 応答が無いタイミングまで送信を遅らせる（その間は true を返し「後で送る」扱い）。
    const flushConfiguration = (): boolean => {
      if (
        !configurationDirty ||
        !ready ||
        activeResponseId ||
        pendingResponseCreate ||
        responseCreatedInProgress
      )
        return true;
      if (
        !sendJson({
          type: 'session.update',
          session: {
            instructions: effectiveInstructions,
            tools: effectiveTools.map((tool) => ({
              type: tool.type,
              function: tool.function,
            })),
          },
        })
      )
        return false;
      configurationDirty = false;
      return true;
    };

    // 【補足】response.create 送信後、response.created が一定時間来なければタイムアウトにするタイマー。
    // direct（ユーザー発話への応答）には付けない。unref() はこのタイマーだけで Node プロセスが
    // 終了できなくなるのを防ぐ（`?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し）。
    const armResponseCreatedTimer = (request: ResponseCreateRequest): void => {
      clearResponseCreatedTimer();
      if (request.authority === 'direct') return;
      responseCreatedTimer = setTimeout(() => {
        responseCreatedTimer = undefined;
        if (pendingResponseCreate !== request || terminal || closedByClient) {
          return;
        }
        pendingResponseCreate = undefined;
        reportResponseTimeout(
          request,
          `unacknowledged-${request.requestId}`,
          'created',
        );
      }, responseCreatedTimeoutMs);
      responseCreatedTimer.unref?.();
    };

    // 【補足】response.created 後、response.done が一定時間来なければ response.cancel を送りタイムアウト扱いにする。
    const armResponseDoneTimer = (
      request: ResponseCreateRequest,
      responseId: string,
    ): void => {
      clearResponseDoneTimer();
      if (request.authority === 'direct') return;
      responseDoneTimer = setTimeout(() => {
        responseDoneTimer = undefined;
        if (activeResponseId !== responseId || terminal || closedByClient) {
          return;
        }
        sendJson({ type: 'response.cancel' });
        reportResponseTimeout(request, responseId, 'done');
      }, responseDoneTimeoutMs);
      responseDoneTimer.unref?.();
    };

    // 【補足】応答をキャンセル済みとして記録する。以後その応答のイベントは無視される（isCurrentResponse 参照）。
    // 未実行のツール呼び出しは破棄。retainActive=true なら activeResponseId を残し、response.done を待つ。
    // キャンセル済み ID は最大 16 件だけ保持し、古いものから捨てる（Set は挿入順を保つので先頭が最古）。
    const markResponseCancelled = (
      responseId: string,
      retainActive = false,
      reason: RealtimeResponseCancellationReason = 'superseded',
    ): void => {
      if (cancelledResponseIds.has(responseId)) {
        if (!cancelledResponseReasons.has(responseId)) {
          cancelledResponseReasons.set(responseId, reason);
        }
        return;
      }
      cancelledResponseIds.add(responseId);
      cancelledResponseReasons.set(responseId, reason);
      for (const [callId, call] of pendingCalls) {
        if (
          call.responseId === responseId &&
          (!call.dispatched || call.repairDeferred)
        ) {
          pendingCalls.delete(callId);
        }
      }
      if (!retainActive && activeResponseId === responseId) {
        activeResponseId = undefined;
        activeResponseAuthority = undefined;
      }
      if (activeAudioResponseId === responseId) {
        activeAudioResponseId = undefined;
      }
      if (cancelledResponseIds.size > 16) {
        const oldest = cancelledResponseIds.values().next().value;
        if (typeof oldest === 'string') {
          cancelledResponseIds.delete(oldest);
          cancelledResponseReasons.delete(oldest);
        }
      }
    };

    // 【補足】画像を送らずに捨てたことを onImageDropped で通知する（dropImage は通知して false を返す）。
    const reportDroppedImage = (
      reason: RealtimeImageDroppedEvent['reason'],
    ): void => {
      callback(() =>
        callbacks.onImageDropped?.({
          callEpoch: config.callEpoch,
          reason,
          bufferedBytes: ws.bufferedAmount ?? 0,
        }),
      );
    };

    const dropImage = (reason: RealtimeImageDroppedEvent['reason']): false => {
      reportDroppedImage(reason);
      return false;
    };

    // 【補足】ツール結果を function_call_output アイテムとして会話に追加し、呼び出しを完了扱いにする。
    // その応答の全ツール結果が揃えば maybeRequestToolContinuation で続きの応答を要求する。
    const sendFunctionCallOutput = (
      call: PendingFunctionCall,
      output: string,
    ): boolean => {
      if (
        !sendJson({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: call.callId,
            output,
          },
        })
      ) {
        return false;
      }
      call.outputSubmitted = true;
      call.pendingOutput = undefined;
      pendingCalls.delete(call.callId);
      maybeRequestToolContinuation(call.responseId);
      return true;
    };

    // 【補足】response.create を実際に送る。
    // 1. 要求時から speechGeneration が変わって（ユーザーが新たに話して）いれば古い要求として黙って捨てる。
    // 2. 保留中の設定変更を先に送る。
    // 3. speechMessage があれば先に会話へ追加する（プロアクティブ系はプレフィックス無し、それ以外は [SPEAK_TO_USER]）。
    // 4. response.create を送る。proactive_repair はテキストのみ（音声で話させない）。
    // configure() 後は responseInstructions=true となり、応答ごとに最新の指示文も同梱する。
    const sendResponseCreate = (request: ResponseCreateRequest): boolean => {
      if (request.speechGeneration !== speechGeneration) {
        return true;
      }
      if (!flushConfiguration()) return false;
      if (
        request.speechMessage !== undefined &&
        !sendBackendConversationItem(
          request.speechMessage,
          request.authority === 'proactive' ||
            request.authority === 'proactive_repair'
            ? ''
            : REALTIME_SPEAK_TO_USER_PREFIX,
        )
      ) {
        return false;
      }
      pendingResponseCreate = request;
      if (
        sendJson({
          type: 'response.create',
          response: {
            ...(responseInstructions
              ? { instructions: effectiveInstructions }
              : {}),
            modalities:
              request.authority === 'proactive_repair'
                ? ['text']
                : ['text', 'audio'],
          },
        })
      ) {
        armResponseCreatedTimer(request);
        return true;
      }
      pendingResponseCreate = undefined;
      clearResponseCreatedTimer();
      return false;
    };

    // 【補足】応答生成を要求する入口。
    // - ユーザー発話への直接応答が保留中（directResponsePending）に別種の要求が来たら、新たに応答を作らず
    //   [MERGE_WITH_USER] 付きで会話に混ぜ、ユーザーへの返答の中で一緒に話してもらう（二重に話し出すのを防ぐ）。
    // - 他の応答が実行中・作成待ちならキューへ。そうでなければ即送信。
    // toolCapability の既定: direct かつ発話アイテムに紐づく場合だけ 'direct'（ツール可）、それ以外は 'none'。
    const requestResponseCreate = (
      authority: RealtimeResponseAuthority,
      speechMessage?: string,
      inputItemId?: string,
      repairAllowedToolNames?: ReadonlySet<string>,
      toolCapability: RealtimeToolCapability = authority === 'direct' &&
      inputItemId !== undefined
        ? 'direct'
        : 'none',
    ): boolean => {
      if (authority !== 'direct' && directResponsePending) {
        if (
          speechMessage !== undefined &&
          !sendBackendConversationItem(
            speechMessage,
            REALTIME_MERGED_SPEECH_PREFIX,
          )
        ) {
          return false;
        }
        // The direct request has left the socket but has not been accepted by
        // the provider yet. Cancel and replace it so the merged item, which is
        // ordered after that first request on the wire, is guaranteed to be in
        // the response context instead of becoming a second spoken turn.
        //
        // 日本語
        // direct の要求はソケットからは送信済みだが、プロバイダーにはまだ受理されていない。
        // それを取り消して置き換えることで、通信上その最初の要求より後に並ぶ「混ぜ込み用アイテム」が、
        // 2 回目の発話ターンになるのではなく、確実に応答のコンテキストに含まれるようにする。
        if (
          pendingResponseCreate?.authority === 'direct' &&
          !pendingResponseCreate.cancelled
        ) {
          const pendingDirect = pendingResponseCreate;
          pendingDirect.cancelled = true;
          pendingDirect.cancellationReason = 'superseded';
          responseCreateQueue.unshift({
            requestId: randomUUID(),
            authority: 'direct',
            ...(pendingDirect.inputItemId
              ? { inputItemId: pendingDirect.inputItemId }
              : {}),
            speechGeneration,
            cancelled: false,
            toolCapability: pendingDirect.toolCapability,
          });
        }
        return true;
      }
      const request = {
        requestId: randomUUID(),
        authority,
        ...(speechMessage !== undefined ? { speechMessage } : {}),
        ...(inputItemId !== undefined ? { inputItemId } : {}),
        ...(repairAllowedToolNames !== undefined
          ? { repairAllowedToolNames }
          : {}),
        speechGeneration,
        cancelled: false,
        toolCapability,
      };
      if (pendingResponseCreate || activeResponseId) {
        responseCreateQueue.push(request);
        return true;
      }
      return sendResponseCreate(request);
    };

    // 【補足】応答が無い状態になったらキューから次の要求を取り出して送る。キャンセル済みは飛ばし、
    // queueMicrotask で次を試す（現在の処理が終わった直後に実行される。再帰で深くならないように）。
    const flushResponseCreate = (): void => {
      if (pendingResponseCreate || activeResponseId) {
        return;
      }
      if (!flushConfiguration()) return;
      const next = responseCreateQueue.shift();
      if (!next) return;
      if (next.cancelled) {
        queueMicrotask(flushResponseCreate);
        return;
      }
      sendResponseCreate(next);
    };

    // 【補足】指定応答のツール呼び出しがすべて片付き、かつ continuesResponse ツールが含まれていた場合に、
    // モデルへ続きの応答（tool_continuation）を要求する。ユーザーが新たに話していたら要求しない。
    const maybeRequestToolContinuation = (responseId: string): void => {
      if (
        [...pendingCalls.values()].some(
          (call) => call.responseId === responseId,
        )
      ) {
        return;
      }
      const continuation = toolContinuationStates.get(responseId);
      if (!continuation) return;
      toolContinuationStates.delete(responseId);
      if (continuation.speechGeneration !== speechGeneration) return;
      requestResponseCreate(
        'tool_continuation',
        undefined,
        continuation.inputItemId,
        undefined,
        continuation.toolCapability,
      );
    };

    // 【補足】プレフィックス付きのテキストを「ユーザーロールのメッセージ」として会話に追加する（応答は作らない）。
    // Realtime API にはシステムロールでの途中追加の手段が限られるため、プレフィックスで意味を区別している【推測】。
    const sendBackendConversationItem = (
      text: string,
      prefix = REALTIME_BACKEND_TEXT_PREFIX,
    ): boolean =>
      sendJson({
        type: 'conversation.item.create',
        item: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: `${prefix}${text}`,
            },
          ],
        },
      });

    // 【補足】ツール結果の送信。その呼び出しを含む応答がまだ実行中なら pendingOutput に保留し、
    // 応答完了（completePendingCallsForResponse）時に送る。実行中に結果を送ると応答と競合するため。
    const queueFunctionCallOutput = (
      call: PendingFunctionCall,
      output: string,
    ): boolean => {
      if (call.outputSubmitted || call.pendingOutput) return false;
      if (!call.responseCompleted && activeResponseId === call.responseId) {
        call.pendingOutput = { output };
        return true;
      }
      if (!sendFunctionCallOutput(call, output)) return false;
      return true;
    };

    // 【補足】応答の終了時に、その応答のツール呼び出しを整理する。失敗・未振り分け・修復保留中は破棄、
    // 保留中の結果があれば送信し、最後に続きの応答が必要か確認する。
    const completePendingCallsForResponse = (
      responseId: string,
      status: string | undefined,
    ): void => {
      if (status === 'failed' || status === 'cancelled') {
        toolContinuationStates.delete(responseId);
      }
      for (const [callId, call] of [...pendingCalls]) {
        if (call.responseId !== responseId) continue;
        call.responseCompleted = true;
        if (status === 'failed' || !call.dispatched || call.repairDeferred) {
          pendingCalls.delete(callId);
          continue;
        }
        const pendingOutput = call.pendingOutput;
        if (!pendingOutput) continue;
        call.pendingOutput = undefined;
        if (!sendFunctionCallOutput(call, pendingOutput.output) && !terminal) {
          fail(
            new QwenRealtimeError(
              'Realtime function output could not be sent.',
              'function_output_send_failed',
              true,
              { kind: 'transient' },
            ),
          );
          return;
        }
      }
      maybeRequestToolContinuation(responseId);
    };

    // 【補足】発話アイテムの確定文字起こしを保存する。同じ入力に 2 回確定が来たり、上限を超えたりしたら
    // プロトコル違反として通話を失敗させる（どの発話への応答か曖昧になるのを避けるため）。
    const rememberCompletedInputTranscript = (
      itemId: string,
      transcript: string,
    ): boolean => {
      if (consumedInputItemIds.has(itemId)) return false;
      const existing = completedInputTranscripts.get(itemId);
      if (existing !== undefined) {
        protocolError(
          'Realtime provider supplied multiple final transcripts for one input.',
          'ambiguous_final_transcript',
        );
        return false;
      }
      if (
        completedInputTranscripts.size >= MAX_TRACKED_INPUT_ITEMS &&
        !completedInputTranscripts.has(itemId)
      ) {
        protocolError(
          'Realtime provider created too many pending final transcripts.',
          'too_many_pending_inputs',
        );
        return false;
      }
      completedInputTranscripts.set(itemId, transcript);
      return true;
    };

    // 【補足】発話アイテムを「処理済み」にして関連情報を消す。consumed 集合は直近 32 件だけ保持し、
    // 遅れて届いた文字起こしなどを「古い入力」として識別するのに使う。
    const consumeInputItem = (itemId: string): void => {
      completedInputTranscripts.delete(itemId);
      committedInputItemIds.delete(itemId);
      collectedDirectInputItemIds.delete(itemId);
      consumedInputItemIds.add(itemId);
      while (consumedInputItemIds.size > MAX_TRACKED_INPUT_ITEMS) {
        const oldest = consumedInputItemIds.values().next().value;
        if (typeof oldest !== 'string') break;
        consumedInputItemIds.delete(oldest);
      }
    };

    // 【補足】応答に紐づいていた発話アイテムを消費し、その ID を返す。
    const consumeResponseInput = (responseId: string): string | undefined => {
      responseWithTools.delete(responseId);
      dialoguePrefixes.delete(responseId);
      const itemId = responseInputItemIds.get(responseId);
      responseInputItemIds.delete(responseId);
      if (itemId) consumeInputItem(itemId);
      return itemId;
    };

    const pushTranscriptEntry = (entry: RealtimeTranscriptEntry): void => {
      transcriptEntries.push(entry);
      // Long stretches without a capturing handoff must not grow the
      // retained transcript without bound: evict the oldest entries past a
      // fixed cap.
      // 日本語: 文字起こしを取り込む handoff が長時間呼ばれなくても、保持する文字起こしが際限なく
      // 増えないよう、上限を超えた古いエントリから捨てる。
      while (transcriptEntries.length > MAX_RETAINED_TRANSCRIPT_ENTRIES) {
        transcriptEntries.shift();
      }
    };

    // 【補足】文字起こしの断片を追記する。直前と同じ話者かつ forceNew=false なら同じエントリに連結、
    // そうでなければ新しいエントリを作る。applyTranscriptDone は確定文で置き換える版。
    const appendTranscriptDelta = (
      role: RealtimeTranscriptEntry['role'],
      delta: string,
      forceNew: boolean,
    ): void => {
      if (!delta) return;
      const last = transcriptEntries.at(-1);
      if (!forceNew && last?.role === role) {
        last.text += delta;
        return;
      }
      pushTranscriptEntry({ role, text: delta });
    };

    const applyTranscriptDone = (
      role: RealtimeTranscriptEntry['role'],
      text: string,
      forceNew: boolean,
    ): void => {
      if (!text) return;
      const last = transcriptEntries.at(-1);
      if (!forceNew && last?.role === role) {
        last.text = text;
        return;
      }
      pushTranscriptEntry({ role, text });
    };

    // 【補足】直接応答の会話記録を onDirectTranscript で上位へ渡す。コールバックが無い/失敗した場合は
    // pendingDirectTranscriptEntries に溜め、takeTranscriptTail() で後から取り出せるようにする。
    const deliverDirectTranscript = (
      entries: readonly RealtimeTranscriptEntry[],
      responseId?: string,
      inputItemId?: string,
    ): void => {
      if (entries.length === 0) return;
      const copiedEntries = entries.map((entry) => ({ ...entry }));
      if (!callbacks.onDirectTranscript) {
        pendingDirectTranscriptEntries.push(...copiedEntries);
        return;
      }
      if (
        !callback(() =>
          callbacks.onDirectTranscript?.({
            callEpoch: config.callEpoch,
            ...(responseId ? { responseId } : {}),
            ...(inputItemId ? { inputItemId } : {}),
            entries: copiedEntries,
          }),
        )
      ) {
        pendingDirectTranscriptEntries.push(...copiedEntries);
      }
    };

    // 【補足】direct 応答 1 件について「ユーザー発話 + アシスタント応答」の組を集めて上位へ渡す。
    // handoff で委譲済みの応答は、文字起こしがバックエンド側へ既に渡っているので対象外。
    // 音声の文字起こし（audioTranscript）を優先し、無ければテキスト出力を使う。
    const collectDirectTranscript = (responseId: string): void => {
      if (
        collectedDirectResponseIds.has(responseId) ||
        responseAuthorities.get(responseId) !== 'direct' ||
        delegatedResponseIds.has(responseId)
      ) {
        return;
      }
      const inputItemId = responseInputItemIds.get(responseId);
      const input = inputItemId
        ? completedInputTranscripts.get(inputItemId)
        : undefined;
      const output = responseOutputText.get(responseId);
      const assistant = output?.audioTranscript || output?.text;
      const entries: RealtimeTranscriptEntry[] = [];
      if (inputItemId && input?.trim()) {
        collectedDirectInputItemIds.add(inputItemId);
        entries.push({ role: 'user', text: input });
      }
      if (assistant?.trim()) {
        entries.push({ role: 'assistant', text: assistant });
      }
      if (entries.length === 0) return;
      collectedDirectResponseIds.add(responseId);
      deliverDirectTranscript(entries, responseId, inputItemId);
    };

    // 【補足】記憶機能などへ渡す「アシスタントの 1 発言」を onDialogue で通知する（応答ごとに一度だけ）。
    // ツールを呼んだ応答の発言は「つなぎの言葉」として source='filler' とする
    // （例: 「確認しますね」）。割り込まれた応答は interrupted=true。
    const collectDialogueResponse = (
      responseId: string,
      interrupted = false,
    ): void => {
      if (
        dialogueResponses.has(responseId) ||
        responseToolCapabilities.get(responseId) !== 'direct'
      )
        return;
      const inputItemId = responseInputItemIds.get(responseId);
      const output = responseOutputText.get(responseId);
      const text = [
        dialoguePrefixes.get(responseId),
        output?.audioTranscript || output?.text,
      ]
        .filter(Boolean)
        .join('\n');
      if (!inputItemId || !text) return;
      dialogueResponses.add(responseId);
      if (dialogueResponses.size > MAX_TRACKED_INPUT_ITEMS)
        dialogueResponses.delete(dialogueResponses.values().next().value!);
      callback(() =>
        callbacks.onDialogue?.({
          callEpoch: config.callEpoch,
          inputItemId,
          role: 'assistant',
          text,
          source:
            responseWithTools.has(responseId) && !interrupted
              ? 'filler'
              : 'normal',
          interrupted,
        }),
      );
    };

    // 【補足】ユーザーの 1 発言（確定文字起こし）を onDialogue で通知する（発話アイテムごとに一度だけ）。
    const collectDialogueInput = (itemId: string, text: string): void => {
      if (dialogueInputs.has(itemId)) return;
      dialogueInputs.add(itemId);
      if (dialogueInputs.size > MAX_TRACKED_INPUT_ITEMS)
        dialogueInputs.delete(dialogueInputs.values().next().value!);
      callback(() =>
        callbacks.onDialogue?.({
          callEpoch: config.callEpoch,
          inputItemId: itemId,
          role: 'user',
          text,
        }),
      );
    };

    // 【補足】まだ上位へ渡していない直接応答の会話（と、応答に紐づかなかったユーザー発話）を集めて返し、
    // 保留分を空にする（splice(0) は配列の全要素を取り出して空にする）。委譲済みの発話は除く。
    const takeTranscriptTail = (): readonly RealtimeTranscriptEntry[] => {
      for (const responseId of responseAuthorities.keys()) {
        collectDirectTranscript(responseId);
      }
      const delegatedInputItemIds = new Set(
        [...delegatedResponseIds]
          .map((responseId) => responseInputItemIds.get(responseId))
          .filter((itemId): itemId is string => itemId !== undefined),
      );
      for (const [itemId, text] of completedInputTranscripts) {
        if (
          collectedDirectInputItemIds.has(itemId) ||
          delegatedInputItemIds.has(itemId) ||
          !text.trim()
        ) {
          continue;
        }
        collectedDirectInputItemIds.add(itemId);
        deliverDirectTranscript([{ role: 'user', text }]);
      }
      return pendingDirectTranscriptEntries.splice(0).map((entry) => ({
        ...entry,
      }));
    };

    const takeHandoffTranscriptTail =
      (): readonly RealtimeTranscriptEntry[] => {
        const tail = transcriptEntries.map((entry) => ({ ...entry }));
        // Everything up to here has now been handed off and is never read
        // again; drop the consumed entries (instead of only advancing a
        // cursor) so retention and the dedup scan in takeHandoffTranscript
        // stay bounded by one capture window, not the whole call history.
        // 日本語: ここまでの内容は handoff で渡し終え、再び読むことはない。カーソルを進めるだけでなく
        // 消費済みエントリを削除することで、保持量と takeHandoffTranscript の重複確認の走査範囲を、
        // 通話全体の履歴ではなく 1 回分の取り込み範囲に抑える。
        transcriptEntries.length = 0;
        return tail;
      };

    // 【補足】応答ごとの出力テキスト（text と audioTranscript を別々に）を蓄積する。done なら確定文で置き換える。
    const updateResponseOutputText = (
      responseId: string,
      source: RealtimeOutputTextEvent['source'],
      text: string,
      done: boolean,
    ): void => {
      const current = responseOutputText.get(responseId) ?? {
        text: '',
        audioTranscript: '',
      };
      const key = source === 'audio_transcript' ? 'audioTranscript' : 'text';
      current[key] = done ? text : `${current[key]}${text}`;
      responseOutputText.set(responseId, current);
    };

    // 【補足】handoff 系ツール（capturesTranscript）呼び出し時に、ここまでの文字起こしを取り出す。
    // ASR がモデルより遅れて、まだユーザー発話が記録されていない場合に備え、ツール引数から取り出した
    // 依頼文が未記録ならユーザー発話として追加してから取り出す。取り出し後は次の発言を新エントリにする。
    const takeHandoffTranscript = (
      input: string,
    ): readonly RealtimeTranscriptEntry[] => {
      const trimmed = input.trim();
      if (
        trimmed &&
        !transcriptEntries.some(
          (entry) => entry.role === 'user' && entry.text.trim() === trimmed,
        )
      ) {
        pushTranscriptEntry({ role: 'user', text: trimmed });
      }
      const transcript = takeHandoffTranscriptTail();
      newInputEntry = true;
      newOutputEntry = true;
      return transcript;
    };

    // 【補足】応答をユーザーの発話アイテムに結び付ける。未紐付けの確定済み発話がちょうど 1 つならそれを使う。
    // 2 つ以上あるとどの発話への応答か判断できないため、プロトコルエラーにする。
    const bindResponseInput = (responseId: string): boolean => {
      if (responseInputItemIds.has(responseId)) return true;
      const boundInputItemIds = new Set(responseInputItemIds.values());
      const candidates = [...committedInputItemIds].filter(
        (itemId) =>
          !boundInputItemIds.has(itemId) && !consumedInputItemIds.has(itemId),
      );
      if (candidates.length > 1) {
        protocolError(
          'Realtime response could not be associated with one unique input.',
          'ambiguous_input_transcript',
        );
        return false;
      }
      const itemId = candidates[0];
      if (!itemId) return false;
      responseInputItemIds.set(responseId, itemId);
      return true;
    };

    // 【補足】キャンセルした応答の後始末（サーバーの response.done を待たずに完了扱いにする場合に使う）。
    // 会話記録の収集 → ツール呼び出しの整理 → 入力の消費 → onResponseDone(cancelled) の通知 →
    // 応答ごとの情報の削除 → 次の応答要求の送信、の順で行う。
    const finalizeCancelledResponse = (responseId: string): void => {
      if (activeResponseId === responseId) clearResponseDoneTimer();
      if (!cancelledResponseIds.has(responseId)) {
        markResponseCancelled(responseId);
      }
      const authority =
        responseAuthorities.get(responseId) ??
        (activeResponseId === responseId
          ? activeResponseAuthority
          : undefined) ??
        'direct';
      const cancellationReason = cancelledResponseReasons.get(responseId);
      const responseInputItemId = responseInputItemIds.get(responseId);
      collectDialogueResponse(responseId, true);
      collectDirectTranscript(responseId);
      completePendingCallsForResponse(responseId, 'cancelled');
      consumeResponseInput(responseId);
      if (activeResponseId === responseId) {
        activeResponseId = undefined;
        activeResponseAuthority = undefined;
      }
      if (activeAudioResponseId === responseId) {
        activeAudioResponseId = undefined;
      }
      lastCompletedResponseId = responseId;
      cancelledResponseIds.delete(responseId);
      callback(() =>
        callbacks.onResponseDone?.({
          callEpoch: config.callEpoch,
          responseId,
          ...(responseInputItemId ? { inputItemId: responseInputItemId } : {}),
          status: 'cancelled',
          authority,
          ...(cancellationReason ? { cancellationReason } : {}),
        }),
      );
      cancelledResponseReasons.delete(responseId);
      responseAuthorities.delete(responseId);
      responseToolCapabilities.delete(responseId);
      repairToolAllowlists.delete(responseId);
      delegatedResponseIds.delete(responseId);
      responseOutputText.delete(responseId);
      collectedDirectResponseIds.delete(responseId);
      queueMicrotask(flushResponseCreate);
    };

    const eventContext = (message: ProviderMessage): RealtimeEventContext => ({
      callEpoch: config.callEpoch,
      eventId: optionalString(message.event_id),
    });

    const ignoreEvent = (
      message: ProviderMessage,
      type: string,
      reason: RealtimeIgnoredEvent['reason'],
    ) => {
      callback(() =>
        callbacks.onIgnoredEvent?.({
          ...eventContext(message),
          type,
          reason,
        }),
      );
    };

    const readResponseId = (
      message: ProviderMessage,
      fromResponseObject = false,
    ): string | undefined => {
      const response = isRecord(message['response'])
        ? message['response']
        : undefined;
      return optionalString(
        fromResponseObject ? response?.['id'] : message['response_id'],
      );
    };

    // 【補足】受信イベントが「現在実行中の応答」のものか判定する。キャンセル済みや古い応答のイベントは
    // onIgnoredEvent で通知して無視する（割り込み後に遅れて届く音声を再生しないため）。
    const isCurrentResponse = (
      message: ProviderMessage,
      type: string,
      responseId: string,
    ): boolean => {
      if (cancelledResponseIds.has(responseId)) {
        ignoreEvent(message, type, 'cancelled_response');
        return false;
      }
      if (activeResponseId !== responseId) {
        ignoreEvent(message, type, 'stale_response');
        return false;
      }
      return true;
    };

    const isProactiveRepairResponse = (responseId: string): boolean =>
      responseAuthorities.get(responseId) === 'proactive_repair';

    // 【補足】ユーザー発話アイテムを確定（commit）する。input_audio_buffer.committed か、
    // 音声入力を含む conversation.item.created から呼ばれる。
    // 1. 重複なら無視、上限超過ならエラー。
    // 2. 発話中フラグを下ろし、必要なら speechGeneration を進める。
    // 3. すでに direct 応答が走っていれば（サーバーが自動で応答を始めたケース）その応答に発話を紐付けてツールを許可する。
    // 4. そうでなければ direct 応答を新たに要求する（turn_detection.create_response=false のため自前で要求する）。
    const commitInputItem = (
      message: ProviderMessage,
      type: string,
      itemId: string,
    ): void => {
      if (
        committedInputItemIds.has(itemId) ||
        consumedInputItemIds.has(itemId)
      ) {
        pendingSpeechItemIds.delete(itemId);
        ignoreEvent(message, type, 'duplicate_event');
        return;
      }
      if (committedInputItemIds.size >= MAX_TRACKED_INPUT_ITEMS) {
        protocolError(
          'Realtime provider created too many pending input items.',
          'too_many_pending_inputs',
        );
        return;
      }
      pendingSpeechItemIds.delete(itemId);
      speechInputInProgress = false;
      speechCommitPending = false;
      if (!speechGenerationAdvancedForInput) speechGeneration += 1;
      speechGenerationAdvancedForInput = false;
      const activeDirectResponse =
        activeResponseId !== undefined &&
        activeResponseAuthority === 'direct' &&
        !cancelledResponseIds.has(activeResponseId);
      if (!activeDirectResponse) {
        directResponsePending = true;
      }
      lastCompletedResponseId = undefined;
      committedInputItemIds.add(itemId);
      if (
        activeDirectResponse &&
        activeResponseId &&
        !bindResponseInput(activeResponseId)
      ) {
        return;
      }
      callback(() =>
        callbacks.onInputCommitted?.({
          ...eventContext(message),
          itemId,
          responsePending: !activeDirectResponse,
        }),
      );
      if (terminal) return;
      if (activeDirectResponse) {
        directResponsePending = false;
        if (activeResponseId) {
          responseToolCapabilities.set(activeResponseId, 'direct');
        }
      } else if (directResponsePending) {
        requestResponseCreate('direct', undefined, itemId);
      }
    };

    /**
     * Best-effort extraction of the user-request text from a tool-call
     * argument payload. Only used to augment the captured transcript for
     * `capturesTranscript` tools (ASR may lag behind the model's call); the
     * raw argument string is always handed to the orchestrator untouched.
     *
     * 日本語
     * ツール呼び出しの引数からユーザーの依頼文をベストエフォートで取り出す。用途は
     * `capturesTranscript` ツールの取り込む文字起こしを補うことだけ（ASR がモデルの呼び出しより遅れることがあるため）。
     * 生の引数文字列は常にそのままオーケストレーターへ渡す。
     * 【補足】task / input_transcript / input / text / prompt / query の順に、最初に見つかった空でない文字列を返す。
     */
    const extractInputTranscript = (rawArguments: string): string => {
      if (rawArguments.length === 0) return '';
      try {
        const parsed = JSON.parse(rawArguments) as unknown;
        if (isRecord(parsed)) {
          for (const key of [
            'task',
            'input_transcript',
            'input',
            'text',
            'prompt',
            'query',
          ]) {
            const value = parsed[key];
            if (typeof value === 'string' && value.trim()) {
              return value.trim();
            }
          }
        }
      } catch {
        /* match the Codex V2 parser: use raw arguments when JSON is invalid （Codex V2 のパーサーに合わせ、JSON が不正なら生の引数を使う） */
      }
      return '';
    };

    // 【補足】引数が揃ったツール呼び出しを振り分ける中心処理。判定順:
    // 1. 振り分け済みなら、内容が変わっていないかだけ確認（変わっていればプロトコルエラー）。
    // 2. proactive_repair 応答の呼び出し → 応答完了まで保留（dispatchCompletedRepairCalls で処理）。
    // 3. remain_silent → 空の結果を返して終わり。
    // 4. この応答にツール権限が無い（'direct' でない）→ 拒否結果を返す。
    // 5. 宣言されていないツール → エラー受付票を返す（モデルが口頭で立て直せるように）。
    // 6. 通常のツール → 必要なら続き応答の予約と文字起こしの取り込みを行い、onFunctionCall で上位へ渡す。
    //    上位（live-session.ts）が実処理を始め、submitFunctionOutput で受付票を返す。
    const dispatchFunctionCall = (
      message: ProviderMessage,
      call: PendingFunctionCall,
      rawArguments: string,
    ): void => {
      if (call.dispatched) {
        if (call.arguments !== rawArguments) {
          protocolError(
            'Realtime model changed a function call after dispatch.',
            'ambiguous_handoff',
          );
        }
        return;
      }
      if (repairToolAllowlists.has(call.responseId)) {
        call.arguments = rawArguments;
        call.dispatched = true;
        call.repairDeferred = true;
        call.repairEventId = optionalString(message.event_id);
        return;
      }
      if (call.name === REMAIN_SILENT_TOOL_NAME) {
        call.arguments = rawArguments;
        call.dispatched = true;
        queueFunctionCallOutput(call, '');
        return;
      }
      const toolCapability =
        responseToolCapabilities.get(call.responseId) ?? 'none';
      const tool = call.name ? toolsByName.get(call.name) : undefined;
      if (toolCapability !== 'direct') {
        call.arguments = rawArguments;
        call.dispatched = true;
        queueFunctionCallOutput(call, RESPONSE_TOOL_REJECTION_OUTPUT);
        return;
      }
      responseWithTools.add(call.responseId);
      if (!tool) {
        // A tool the config never declared: answer with an error receipt so
        // the model can recover aloud instead of waiting on a call that no
        // handler will ever complete.
        // 日本語: 設定で宣言していないツール。誰も完了させない呼び出しをモデルが待ち続けないよう、
        // エラーの受付票を返して、モデルが口頭で立て直せるようにする。
        call.arguments = rawArguments;
        call.dispatched = true;
        toolContinuationStates.set(call.responseId, {
          speechGeneration: call.speechGeneration,
          toolCapability,
          inputItemId: responseInputItemIds.get(call.responseId),
        });
        queueFunctionCallOutput(
          call,
          JSON.stringify({
            status: 'error',
            note: `Unknown tool: ${call.name ?? '(unnamed)'}`,
          }),
        );
        return;
      }
      call.arguments = rawArguments;
      call.dispatched = true;
      if (tool.continuesResponse) {
        toolContinuationStates.set(call.responseId, {
          speechGeneration: call.speechGeneration,
          toolCapability,
          inputItemId: responseInputItemIds.get(call.responseId),
        });
      }
      let activeTranscript: readonly RealtimeTranscriptEntry[] = [];
      if (tool.capturesTranscript) {
        activeTranscript = takeHandoffTranscript(
          extractInputTranscript(rawArguments),
        );
        delegatedResponseIds.add(call.responseId);
      }
      callback(() =>
        callbacks.onFunctionCall?.({
          ...eventContext(message),
          responseId: call.responseId,
          inputItemId: responseInputItemIds.get(call.responseId),
          itemId: call.itemId,
          callId: call.callId,
          name: call.name ?? '',
          arguments: rawArguments,
          activeTranscript,
        }),
      );
    };

    // 【補足】proactive_repair 応答が正常完了した後に、保留していたツール呼び出しを処理する。
    // 許可リストにあり宣言済みのツールを「最初の 1 件だけ」上位へ渡し、それ以外は拒否結果を返す
    // （修復ターンで意図しない複数操作が行われないようにする安全策）。
    const dispatchCompletedRepairCalls = (responseId: string): void => {
      const allowlist = repairToolAllowlists.get(responseId);
      if (!allowlist) return;
      let authorizedCallDispatched = false;
      for (const call of pendingCalls.values()) {
        if (call.responseId !== responseId || !call.repairDeferred) continue;
        call.repairDeferred = false;
        const name = call.name ?? '';
        const authorized =
          !authorizedCallDispatched &&
          allowlist.has(name) &&
          toolsByName.has(name);
        if (!authorized) {
          queueFunctionCallOutput(call, PROACTIVE_REPAIR_REJECTION_OUTPUT);
          continue;
        }
        authorizedCallDispatched = true;
        toolContinuationStates.set(responseId, {
          speechGeneration: call.speechGeneration,
          toolCapability: 'none',
        });
        callback(() =>
          callbacks.onFunctionCall?.({
            callEpoch: config.callEpoch,
            ...(call.repairEventId ? { eventId: call.repairEventId } : {}),
            responseId,
            itemId: call.itemId,
            callId: call.callId,
            name,
            arguments: call.arguments,
            activeTranscript: [],
          }),
        );
        if (terminal) return;
      }
    };

    // 【補足】外部へ返すセッションオブジェクト。各メソッドは上の状態とヘルパーを使うクロージャ。
    const session: QwenRealtimeSession = {
      callEpoch: config.callEpoch,
      closed,
      flushDialogue: () => {
        if (activeResponseId) collectDialogueResponse(activeResponseId, true);
      },
      // 【補足】指示文・ツールを差し替える。変化があれば configurationDirty を立て、可能なら即送信する。
      // `||=` は「左辺が falsy のときだけ代入」する論理代入演算子。
      configure: (update) => {
        if (terminal || closedByClient) return false;
        if (
          typeof update.instructions !== 'string' ||
          update.instructions.length > MAX_REALTIME_INSTRUCTIONS_CHARS
        )
          throw new RangeError(
            'Realtime instructions exceed the supported size.',
          );
        const changed =
          effectiveInstructions !== update.instructions ||
          JSON.stringify(effectiveTools) !== JSON.stringify(update.tools);
        effectiveInstructions = update.instructions;
        effectiveTools = [...update.tools];
        toolsByName.clear();
        for (const tool of effectiveTools)
          toolsByName.set(tool.function.name, tool);
        configurationDirty ||= changed;
        responseInstructions = true;
        return flushConfiguration();
      },
      // 【補足】マイク音声（PCM16）を base64 にして input_audio_buffer.append で送る。
      // 送信バッファが詰まっていれば捨て、最初の 1 回だけ onAudioDropped で知らせる（連続通知を避ける）。
      // フレームサイズが不正な場合は呼び出し側のバグなので RangeError を投げる。
      pushAudio: (pcm16) => {
        if (pcm16.length === 0) return false;
        if (
          pcm16.length % 2 !== 0 ||
          pcm16.length > QWEN_REALTIME_LIMITS.maxInputAudioFrameBytes
        ) {
          throw new RangeError(
            'Realtime input must be a bounded PCM16 audio frame.',
          );
        }
        if (
          terminal ||
          closedByClient ||
          ws.readyState !== ws.OPEN ||
          (ws.bufferedAmount ?? 0) > QWEN_REALTIME_LIMITS.maxBufferedSocketBytes
        ) {
          if (!backpressureWarned) {
            backpressureWarned = true;
            callback(() =>
              callbacks.onAudioDropped?.({ callEpoch: config.callEpoch }),
            );
          }
          return false;
        }
        backpressureWarned = false;
        const sent = sendJson({
          type: 'input_audio_buffer.append',
          audio: Buffer.from(pcm16).toString('base64'),
        });
        if (sent) hasSentInputAudio = true;
        return sent;
      },
      // 【補足】カメラ/画面の JPEG を送る。API の仕様上、音声を送り始める前の画像は受け付けられないため
      // 音声未送信なら捨てる【推測】。接続不可・送信詰まりの場合も捨てて理由を通知する。
      pushImage: (jpegBase64) => {
        if (!isBoundedJpegBase64(jpegBase64)) {
          throw new RangeError(
            'Realtime image input must be a bounded JPEG base64 frame.',
          );
        }
        if (!hasSentInputAudio) return dropImage('audio_not_started');
        if (terminal || closedByClient || ws.readyState !== ws.OPEN) {
          return dropImage('connection_unavailable');
        }
        if (
          (ws.bufferedAmount ?? 0) > QWEN_REALTIME_LIMITS.maxBufferedSocketBytes
        ) {
          return dropImage('socket_backpressure');
        }
        return sendJson({
          type: 'input_image_buffer.append',
          image: jpegBase64,
        });
      },
      commitInputAudio: () => sendJson({ type: 'input_audio_buffer.commit' }),
      // 【補足】入力音声バッファを破棄し、発話関連の状態もリセットする。
      clearInputAudio: () => {
        const sent = sendJson({ type: 'input_audio_buffer.clear' });
        if (sent) {
          speechInputInProgress = false;
          speechCommitPending = false;
          speechGenerationAdvancedForInput = false;
          directResponsePending = false;
          pendingSpeechItemIds.clear();
        }
        return sent;
      },
      // 【補足】現在の応答をこちらから取り消す。response.cancel を送り、サーバーの応答を待たずに後始末する。
      cancelResponse: () => {
        if (!activeResponseId || cancelledResponseIds.has(activeResponseId)) {
          return false;
        }
        const responseId = activeResponseId;
        clearResponseDoneTimer();
        markResponseCancelled(responseId, false, 'client_cancelled');
        const sent = sendJson({ type: 'response.cancel' });
        finalizeCancelledResponse(responseId);
        return sent;
      },
      // 【補足】上位がツールの受付票を返す入口。通話世代違い・未知/送信済みの呼び出し・終了後なら
      // stale_call として無視し false。中身が空や上限超過なら RangeError。
      submitFunctionOutput: (ref, output) => {
        const call = pendingCalls.get(ref.callId);
        if (
          ref.callEpoch !== config.callEpoch ||
          !call ||
          !call.dispatched ||
          call.outputSubmitted ||
          terminal ||
          closedByClient
        ) {
          callback(() =>
            callbacks.onIgnoredEvent?.({
              callEpoch: config.callEpoch,
              type: 'conversation.item.create',
              reason: 'stale_call',
            }),
          );
          return false;
        }
        if (
          typeof output !== 'string' ||
          output.trim().length === 0 ||
          output.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars
        ) {
          throw new RangeError(
            'Realtime function output exceeded the allowed size.',
          );
        }
        return queueFunctionCallOutput(call, output);
      },
      // 【補足】[BACKEND] 付きの文脈を会話に追加するだけ（応答は要求しない）。進捗などを黙って伝える用途。
      sendBackendContext: (text) => {
        if (
          typeof text !== 'string' ||
          text.trim().length === 0 ||
          text.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars
        ) {
          throw new RangeError(
            'Realtime backend context exceeded the allowed size.',
          );
        }
        if (terminal || closedByClient) return false;
        return sendBackendConversationItem(text);
      },
      // 【補足】[SPEAK_TO_USER] 付きメッセージを追加して読み上げ応答（backend_speech）を要求する。
      speakToUser: (message) => {
        if (
          typeof message !== 'string' ||
          message.trim().length === 0 ||
          message.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars
        ) {
          throw new RangeError(
            'Realtime speech request exceeded the allowed size.',
          );
        }
        if (terminal || closedByClient) return false;
        return requestResponseCreate('backend_speech', message);
      },
      respondToProactiveEvent: (event) => {
        if (
          typeof event !== 'string' ||
          event.trim().length === 0 ||
          event.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars
        ) {
          throw new RangeError(
            'Realtime Proactive event exceeded the allowed size.',
          );
        }
        if (terminal || closedByClient) return false;
        // Injector owns Proactive retry/FIFO ordering. Never admit one into
        // Realtime's private response queue: queued requests can be discarded
        // by a later speech_started event without a response.done callback,
        // which would leave Injector waiting forever for that delivery.
        // 日本語: プロアクティブ通知の再試行と先入れ先出し（FIFO）の順序管理は Injector 側の責務。
        // Realtime 内部の応答キューには決して入れない。キュー内の要求は後の speech_started で
        // response.done の通知なしに捨てられることがあり、そうなると Injector がその配信完了を永遠に待ち続けてしまう。
        // 【補足】そのため、何か処理中なら false を返して「今は受け付けない」と Injector に伝え、再試行させる。
        if (
          responseCreatedInProgress ||
          directResponsePending ||
          pendingResponseCreate !== undefined ||
          activeResponseId !== undefined ||
          toolContinuationStates.size > 0 ||
          responseCreateQueue.length > 0
        ) {
          return false;
        }
        return requestResponseCreate('proactive', event);
      },
      // 【補足】プロアクティブ用ツール呼び出しの「修復」応答を要求する。モデルが通知系ツールを正しく呼ばなかった
      // 場合などに、限定したツール（allowedToolNames）だけを許可したテキストのみの応答を作らせる。
      // 呼び出し元: orchestrator/live-session.ts の requestProactiveRepair()。完全に何もしていない状態でだけ受け付ける。
      requestProactiveRepair: (instruction, allowedToolNames) => {
        if (
          typeof instruction !== 'string' ||
          instruction.trim().length === 0 ||
          instruction.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars
        ) {
          throw new RangeError(
            'Realtime Proactive repair instruction exceeded the allowed size.',
          );
        }
        const allowlist = new Set(allowedToolNames);
        if (
          allowlist.size === 0 ||
          allowlist.size > QWEN_REALTIME_LIMITS.maxPendingFunctionCalls ||
          [...allowlist].some(
            (name) =>
              typeof name !== 'string' ||
              name.length === 0 ||
              name.length > QWEN_REALTIME_LIMITS.maxIdentifierChars ||
              !toolsByName.has(name),
          )
        ) {
          throw new RangeError(
            'Realtime Proactive repair tools must be a bounded allowlist of declared tools.',
          );
        }
        if (
          terminal ||
          closedByClient ||
          speechInputInProgress ||
          speechCommitPending ||
          directResponsePending ||
          pendingResponseCreate !== undefined ||
          activeResponseId !== undefined ||
          toolContinuationStates.size > 0 ||
          responseCreateQueue.length > 0
        ) {
          return false;
        }
        return requestResponseCreate(
          'proactive_repair',
          instruction,
          undefined,
          allowlist,
        );
      },
      takeTranscriptTail,
      // 【補足】こちらから閉じる。未処理の発話が残っていて discardPendingInput でなければ、
      // 発話の喪失をエラーとして報告する（黙って捨てない）。
      close: (options) => {
        if (closedByClient || terminal) return;
        if (!options?.discardPendingInput) {
          const inputLossError = pendingInputLossError();
          if (inputLossError) {
            fail(inputLossError);
            return;
          }
        }
        closedByClient = true;
        if (activeResponseId) collectDialogueResponse(activeResponseId, true);
        clearConnectTimer();
        clearResponseTimers();
        removeAbortListener();
        closeSocket();
        settleClosed({ reason: 'client' });
      },
    };

    // 【補足】接続直後（session.created 受信時）に一度だけ送る初期設定。
    // - modalities: テキストと音声の両方で応答
    // - audio / input_audio_format: qwen3.5-omni 系は新しい audio.format 形式、それ以外は旧形式で PCM を指定
    // - input_audio_transcription: ユーザー音声の文字起こしに使う ASR モデル
    // - turn_detection: semantic_vad（意味ベースの発話区切り検出）。create_response=false でサーバーに
    //   自動応答させず、こちらが commitInputItem で応答を要求する。interrupt_response=true でユーザーが
    //   話し始めたら応答を中断させる（割り込み / barge-in）。
    const sendSessionUpdate = () => {
      if (sessionUpdateSent) return;
      sessionUpdateSent = true;
      sendJson({
        type: 'session.update',
        session: {
          modalities: ['text', 'audio'],
          ...(config.voice ? { voice: config.voice } : {}),
          ...(config.model === 'qwen3.5-omni-plus-realtime' ||
          config.model === 'qwen3.5-omni-flash-realtime'
            ? {
                audio: {
                  input: {
                    format: {
                      type: 'pcm',
                      sample_rate: QWEN_REALTIME_INPUT_SAMPLE_RATE,
                    },
                  },
                  output: {
                    format: {
                      type: 'pcm',
                      sample_rate: QWEN_REALTIME_OUTPUT_SAMPLE_RATE,
                    },
                  },
                },
              }
            : { input_audio_format: 'pcm', output_audio_format: 'pcm' }),
          input_audio_transcription: {
            model: 'qwen3-asr-flash-realtime',
          },
          instructions: effectiveInstructions,
          turn_detection: {
            type: 'semantic_vad',
            create_response: false,
            interrupt_response: true,
          },
          // Strip local-only behavior flags from the wire shape.
          // ローカル専用のフラグ（capturesTranscript 等）は送信データから取り除く。
          tools: effectiveTools.map((tool) => ({
            type: tool.type,
            function: tool.function,
          })),
          tool_choice: 'auto',
        },
      });
    };

    // 【補足】受信メッセージの処理。前段で共通検証を行ってから、type ごとの switch に振り分ける。
    // 1. バイナリ・サイズ超過・不正 JSON・非オブジェクト・type 欠落はプロトコルエラー。
    // 2. event_id が直近に見たものなら重複として無視（直近 512 件を記憶）。
    // 3. switch でイベント種別ごとに処理。
    // ws ライブラリの 'message' イベントは (data, isBinary) で呼ばれるので args[1] === true がバイナリ。
    ws.on('message', (...args: unknown[]) => {
      if (terminal || closedByClient) return;
      if (args[1] === true) {
        protocolError(
          'Realtime provider sent an unexpected binary message.',
          'unexpected_binary_message',
        );
        return;
      }
      const raw = String(args[0]);
      if (
        Buffer.byteLength(raw) > QWEN_REALTIME_LIMITS.maxIncomingMessageBytes
      ) {
        protocolError(
          'Realtime provider message exceeded the allowed size.',
          'message_too_large',
        );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        protocolError(
          'Realtime provider sent invalid JSON.',
          'invalid_provider_message',
        );
        return;
      }
      if (!isRecord(parsed)) {
        protocolError(
          'Realtime provider message must be an object.',
          'invalid_provider_message',
        );
        return;
      }
      const message = parsed as ProviderMessage;
      const type = optionalString(message.type);
      if (!type) {
        protocolError(
          'Realtime provider message omitted its type.',
          'invalid_provider_message',
        );
        return;
      }
      const eventId = optionalString(message.event_id);
      if (eventId) {
        if (recentEventIds.has(eventId)) {
          ignoreEvent(message, type, 'duplicate_event');
          return;
        }
        recentEventIds.add(eventId);
        if (recentEventIds.size > MAX_RECENT_EVENT_IDS) {
          const oldest = recentEventIds.values().next().value;
          if (typeof oldest === 'string') recentEventIds.delete(oldest);
        }
      }

      protocolDebug(message, type);
      switch (type) {
        // 【補足】接続確立 → 初期設定を送る。
        case 'session.created': {
          sendSessionUpdate();
          break;
        }
        // 【補足】初回の設定反映完了で準備完了とし、外側の Promise を resolve する（2 回目以降は無視）。
        case 'session.updated': {
          if (ready) break;
          ready = true;
          clearConnectTimer();
          const providerSession = isRecord(message['session'])
            ? message['session']
            : undefined;
          if (
            !callback(() =>
              callbacks.onReady?.({
                ...eventContext(message),
                sessionId: optionalString(providerSession?.['id']),
              }),
            )
          ) {
            break;
          }
          settled = true;
          resolve(session);
          break;
        }
        // 【補足】VAD がユーザーの話し始めを検出した。
        // 1. 世代を進め、キュー内の応答要求をすべて破棄する（読み上げ予定のメッセージは [MERGE_WITH_USER] として会話に残す）。
        // 2. 作成待ちの要求もキャンセル（user_interrupted）。それらに紐づく発話は消費済みにする。
        // 3. モデルが話している最中なら割り込み（barge-in）として onBargeIn を通知し、その応答をキャンセル扱いにする。
        case 'input_audio_buffer.speech_started': {
          const itemId = optionalString(message['item_id']);
          const supersededInputItemIds = new Set<string>();
          pendingSpeechItemIds.clear();
          if (itemId) pendingSpeechItemIds.add(itemId);
          newInputEntry = true;
          speechInputInProgress = true;
          speechCommitPending = true;
          directResponsePending = true;
          if (!speechGenerationAdvancedForInput) {
            speechGeneration += 1;
            speechGenerationAdvancedForInput = true;
          }
          for (const request of responseCreateQueue) {
            if (request.authority === 'direct' && request.inputItemId) {
              supersededInputItemIds.add(request.inputItemId);
            }
            if (request.speechMessage !== undefined) {
              sendBackendConversationItem(
                request.speechMessage,
                REALTIME_MERGED_SPEECH_PREFIX,
              );
            }
          }
          responseCreateQueue = [];
          if (pendingResponseCreate) {
            if (
              pendingResponseCreate.authority === 'direct' &&
              pendingResponseCreate.inputItemId
            ) {
              supersededInputItemIds.add(pendingResponseCreate.inputItemId);
            }
            pendingResponseCreate.cancelled = true;
            pendingResponseCreate.cancellationReason = 'user_interrupted';
          }
          for (const supersededInputItemId of supersededInputItemIds) {
            consumeInputItem(supersededInputItemId);
          }
          if (
            !callback(() =>
              callbacks.onSpeechStarted?.({
                ...eventContext(message),
                itemId,
                audioStartMs: optionalFiniteNumber(message['audio_start_ms']),
              }),
            )
          ) {
            break;
          }
          if (activeResponseId && !cancelledResponseIds.has(activeResponseId)) {
            const interruptedResponseId = activeResponseId;
            collectDialogueResponse(interruptedResponseId, true);
            callback(() =>
              callbacks.onBargeIn?.({
                ...eventContext(message),
                responseId: interruptedResponseId,
              }),
            );
            markResponseCancelled(
              interruptedResponseId,
              true,
              'user_interrupted',
            );
          }
          break;
        }
        // 【補足】話し終わりを検出（この後 committed / item.created で入力が確定する）。
        case 'input_audio_buffer.speech_stopped': {
          const itemId = optionalString(message['item_id']);
          speechInputInProgress = false;
          callback(() =>
            callbacks.onSpeechStopped?.({
              ...eventContext(message),
              itemId,
              audioEndMs: optionalFiniteNumber(message['audio_end_ms']),
            }),
          );
          break;
        }
        // 【補足】会話にアイテムが追加された。音声入力を含むユーザーメッセージで、待っていた発話に該当すれば確定する
        // （committed より先にこちらが届くプロバイダーへの対応）。
        case 'conversation.item.created': {
          const item = isRecord(message['item']) ? message['item'] : undefined;
          const itemId = optionalString(item?.['id']);
          const content = Array.isArray(item?.['content'])
            ? item['content']
            : [];
          const isPendingAudioInput =
            itemId !== undefined &&
            item?.['type'] === 'message' &&
            content.some(
              (part) => isRecord(part) && part['type'] === 'input_audio',
            ) &&
            (pendingSpeechItemIds.has(itemId) ||
              (speechCommitPending && pendingSpeechItemIds.size === 0));
          if (isPendingAudioInput) {
            commitInputItem(message, type, itemId);
          }
          break;
        }
        case 'input_audio_buffer.committed': {
          const itemId = optionalString(message['item_id']);
          if (!itemId) {
            protocolError(
              'Realtime committed input omitted its identifier.',
              'invalid_input_item',
            );
            break;
          }
          commitInputItem(message, type, itemId);
          break;
        }
        // 【補足】ユーザー発話の文字起こしの途中経過。text（確定部分）+ stash（暫定部分）を連結して扱う。
        // delta は追記、text は置き換えとして文字起こし履歴に反映する。
        case 'conversation.item.input_audio_transcription.delta':
        case 'conversation.item.input_audio_transcription.text': {
          const itemId = optionalString(message['item_id']);
          const text = optionalString(
            message['text'] ?? message['delta'] ?? '',
            QWEN_REALTIME_LIMITS.maxTranscriptChars,
          );
          const stash = optionalString(
            message['stash'] ?? '',
            QWEN_REALTIME_LIMITS.maxTranscriptChars,
          );
          if (
            text === undefined ||
            stash === undefined ||
            text.length + stash.length > QWEN_REALTIME_LIMITS.maxTranscriptChars
          ) {
            protocolError(
              'Realtime input transcript exceeded the allowed size.',
              'transcript_too_large',
            );
            break;
          }
          const transcriptText = `${text}${stash}`;
          if (type === 'conversation.item.input_audio_transcription.delta') {
            appendTranscriptDelta('user', transcriptText, newInputEntry);
          } else {
            applyTranscriptDone('user', transcriptText, newInputEntry);
          }
          newInputEntry = false;
          callback(() =>
            callbacks.onInputTranscriptDelta?.({
              ...eventContext(message),
              itemId,
              text: `${text}${stash}`,
              stash,
              language: optionalString(message['language']),
              emotion: optionalString(message['emotion']),
            }),
          );
          break;
        }
        // 【補足】ユーザー発話の文字起こし確定。確定済みの入力アイテムに対するものでなければプロトコルエラー。
        case 'conversation.item.input_audio_transcription.completed': {
          const itemId = optionalString(message['item_id']);
          if (itemId && consumedInputItemIds.has(itemId)) {
            const transcript = optionalString(
              message['transcript'],
              QWEN_REALTIME_LIMITS.maxTranscriptChars,
            );
            if (transcript !== undefined)
              collectDialogueInput(itemId, transcript);
            // A benign late final: barge-in or response.done already consumed
            // this input before the ASR stream delivered its transcript. Drop
            // it instead of treating a healthy call as a protocol violation.
            // 日本語: 無害な遅延確定。ASR が文字起こしを届ける前に、割り込みや response.done で
            // この入力は既に消費済みになっている。正常な通話をプロトコル違反として扱わず、捨てる。
            ignoreEvent(message, type, 'stale_input');
            break;
          }
          if (!itemId || !committedInputItemIds.has(itemId)) {
            protocolError(
              'Realtime final transcript had no committed input item.',
              'unattributed_final_transcript',
            );
            break;
          }
          const transcript = optionalString(
            message['transcript'],
            QWEN_REALTIME_LIMITS.maxTranscriptChars,
          );
          if (transcript === undefined) {
            protocolError(
              'Realtime input transcript exceeded the allowed size.',
              'transcript_too_large',
            );
            break;
          }
          if (!rememberCompletedInputTranscript(itemId, transcript)) break;
          collectDialogueInput(itemId, transcript);
          applyTranscriptDone('user', transcript, newInputEntry);
          newInputEntry = false;
          callback(() =>
            callbacks.onInputTranscriptDone?.({
              ...eventContext(message),
              itemId,
              text: transcript,
            }),
          );
          break;
        }
        // 【補足】文字起こし失敗。未処理の発話が失われるなら通話を失敗させ、そうでなければ非致命エラーとして通知する。
        case 'conversation.item.input_audio_transcription.failed': {
          const itemId = optionalString(message['item_id']);
          if (
            itemId &&
            (committedInputItemIds.has(itemId) ||
              consumedInputItemIds.has(itemId))
          )
            collectDialogueInput(itemId, '');
          const error = isRecord(message['error'])
            ? message['error']
            : undefined;
          const inputLossError = pendingInputLossError();
          if (inputLossError) {
            fail(inputLossError);
          } else {
            notifyError(
              new QwenRealtimeError(
                sanitizeErrorText(
                  error?.['message'] ??
                    error?.['code'] ??
                    'Realtime input transcription failed.',
                  config.apiKey,
                ),
                optionalString(error?.['code']),
                false,
              ),
            );
          }
          break;
        }
        // 【補足】サーバーが応答を開始した。この応答を「現在の応答」として登録する。主な処理:
        // 1. 別の応答が実行中なら、それを superseded（置き換え）としてキャンセルする。
        //    ただしプロバイダーが 1 つの直接応答を複数の応答に分割した場合は、同じ発話への続きとして扱う。
        // 2. 要求（pendingResponseCreate）があれば authority を引き継ぎ、無ければサーバー自発の 'direct' 扱い。
        // 3. 要求が既にキャンセル済みなら即 response.cancel を送る。
        // 4. 発話アイテムとの紐付けとツール権限（direct/none）を決め、onResponseCreated を通知する。
        // try/finally で、処理中は responseCreatedInProgress=true にして設定送信などの割り込みを防ぐ。
        case 'response.created': {
          const responseId = readResponseId(message, true);
          if (!responseId) {
            protocolError(
              'Realtime response omitted its identifier.',
              'invalid_response',
            );
            break;
          }
          responseCreatedInProgress = true;
          try {
            const responseRequest = pendingResponseCreate;
            let splitResponseInputItemId: string | undefined;
            let splitDialogueText: string | undefined;
            let supersededResponseId: string | undefined;
            if (activeResponseId && activeResponseId !== responseId) {
              supersededResponseId = activeResponseId;
              const supersededInputItemId =
                responseInputItemIds.get(supersededResponseId);
              if (
                responseRequest === undefined &&
                activeResponseAuthority === 'direct' &&
                !cancelledResponseIds.has(supersededResponseId) &&
                supersededInputItemId !== undefined &&
                committedInputItemIds.has(supersededInputItemId)
              ) {
                const boundInputItemIds = new Set(
                  responseInputItemIds.values(),
                );
                const hasNewUnboundInput = [...committedInputItemIds].some(
                  (itemId) =>
                    itemId !== supersededInputItemId &&
                    !boundInputItemIds.has(itemId),
                );
                if (!hasNewUnboundInput) {
                  // Some providers split one direct answer across consecutive
                  // responses without issuing another response.create request.
                  // Preserve the real microphone capability for that same turn
                  // instead of consuming it with the superseded segment.
                  // 日本語: 一部のプロバイダーは、新たな response.create 要求なしに 1 つの直接応答を
                  // 連続する複数の応答に分割する。その場合、置き換えられた断片と一緒に消費してしまわず、
                  // 同じターンの実際のマイク入力に基づくツール権限を維持する。
                  splitResponseInputItemId = supersededInputItemId;
                  const priorOutput =
                    responseOutputText.get(supersededResponseId);
                  splitDialogueText = [
                    dialoguePrefixes.get(supersededResponseId),
                    priorOutput?.audioTranscript || priorOutput?.text,
                  ]
                    .filter(Boolean)
                    .join('\n');
                  responseInputItemIds.delete(supersededResponseId);
                }
              }
              clearResponseDoneTimer();
              markResponseCancelled(supersededResponseId, false, 'superseded');
            }
            clearResponseCreatedTimer();
            const responseAuthority: RealtimeResponseAuthority =
              responseRequest?.authority ?? 'direct';
            activeResponseId = responseId;
            activeResponseAuthority = responseAuthority;
            responseAuthorities.set(responseId, responseAuthority);
            if (splitDialogueText)
              dialoguePrefixes.set(responseId, splitDialogueText);
            newOutputEntry = true;
            pendingResponseCreate = undefined;
            activeAudioResponseId = undefined;
            if (responseRequest) {
              armResponseDoneTimer(responseRequest, responseId);
            }
            // Register the replacement before notifying observers that the
            // prior response ended. Those callbacks may synchronously enqueue
            // another response, which must queue behind this provider-created
            // response instead of being mistaken for it.
            // 日本語: 前の応答が終わったと観測側に通知する前に、置き換え先の応答を登録しておく。
            // それらのコールバックが同期的に別の応答を要求することがあり、その要求をこの応答と取り違えず、
            // プロバイダーが作成したこの応答の後ろに並ばせる必要があるため。
            if (supersededResponseId) {
              finalizeCancelledResponse(supersededResponseId);
              if (terminal || closedByClient) break;
            }
            if (responseRequest?.cancelled) {
              markResponseCancelled(
                responseId,
                true,
                responseRequest.cancellationReason ?? 'superseded',
              );
              sendJson({ type: 'response.cancel' });
              break;
            }
            if (
              responseAuthority === 'proactive_repair' &&
              responseRequest?.repairAllowedToolNames
            ) {
              repairToolAllowlists.set(
                responseId,
                responseRequest.repairAllowedToolNames,
              );
            }
            if (
              responseAuthority === 'tool_continuation' &&
              responseRequest?.toolCapability === 'direct' &&
              responseRequest.inputItemId
            ) {
              responseInputItemIds.set(responseId, responseRequest.inputItemId);
            } else if (activeResponseAuthority === 'direct') {
              if (responseRequest?.inputItemId) {
                responseInputItemIds.set(
                  responseId,
                  responseRequest.inputItemId,
                );
              } else if (splitResponseInputItemId) {
                responseInputItemIds.set(responseId, splitResponseInputItemId);
              } else {
                bindResponseInput(responseId);
              }
              if (terminal) break;
            }
            const responseInputItemId = responseInputItemIds.get(responseId);
            const hasDirectInput =
              responseAuthority === 'direct' &&
              responseInputItemId !== undefined &&
              committedInputItemIds.has(responseInputItemId);
            responseToolCapabilities.set(
              responseId,
              hasDirectInput
                ? 'direct'
                : responseRequest?.toolCapability === 'direct' &&
                    responseAuthority === 'tool_continuation'
                  ? 'direct'
                  : 'none',
            );
            if (responseAuthority === 'direct') directResponsePending = false;
            const response = isRecord(message['response'])
              ? message['response']
              : undefined;
            callback(() =>
              callbacks.onResponseCreated?.({
                ...eventContext(message),
                responseId,
                ...(responseInputItemId
                  ? { inputItemId: responseInputItemId }
                  : {}),
                authority: responseAuthority,
                status: optionalString(response?.['status']),
              }),
            );
            break;
          } finally {
            responseCreatedInProgress = false;
          }
        }
        // 【補足】応答音声の断片。現在の応答のものだけを検証して onOutputAudioDelta へ（修復応答は音声を流さない）。
        // response.audio.* と response.output_audio.* はプロバイダー/バージョン違いの同義イベント。
        case 'response.audio.delta':
        case 'response.output_audio.delta': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          const audio = parseAudioDelta(message['delta']);
          if (!audio) {
            protocolError(
              'Realtime output audio frame was invalid or too large.',
              'invalid_audio_frame',
            );
            break;
          }
          if (isProactiveRepairResponse(responseId)) break;
          activeAudioResponseId = responseId;
          callback(() =>
            callbacks.onOutputAudioDelta?.({
              ...eventContext(message),
              responseId,
              itemId: optionalString(message['item_id']),
              audio,
            }),
          );
          break;
        }
        case 'response.audio.done':
        case 'response.output_audio.done': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          if (activeAudioResponseId === responseId) {
            activeAudioResponseId = undefined;
          }
          if (isProactiveRepairResponse(responseId)) break;
          callback(() =>
            callbacks.onOutputAudioDone?.({
              ...eventContext(message),
              responseId,
              itemId: optionalString(message['item_id']),
            }),
          );
          break;
        }
        // 【補足】応答テキスト（または音声の文字起こし）の断片。履歴と応答ごとの出力に追記し、上位へ通知する。
        case 'response.text.delta':
        case 'response.output_text.delta':
        case 'response.audio_transcript.delta': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          const delta = optionalString(
            message['delta'],
            QWEN_REALTIME_LIMITS.maxTextDeltaChars,
          );
          if (delta === undefined) {
            protocolError(
              'Realtime output text delta exceeded the allowed size.',
              'text_delta_too_large',
            );
            break;
          }
          if (isProactiveRepairResponse(responseId)) break;
          appendTranscriptDelta('assistant', delta, newOutputEntry);
          newOutputEntry = false;
          updateResponseOutputText(
            responseId,
            type.includes('audio_transcript') ? 'audio_transcript' : 'text',
            delta,
            false,
          );
          callback(() =>
            callbacks.onOutputTextDelta?.({
              ...eventContext(message),
              responseId,
              itemId: optionalString(message['item_id']),
              text: delta,
              source: type.includes('audio_transcript')
                ? 'audio_transcript'
                : 'text',
            }),
          );
          break;
        }
        // 【補足】応答テキスト（または音声の文字起こし）の確定版。追記ではなく置き換える。
        case 'response.text.done':
        case 'response.output_text.done':
        case 'response.audio_transcript.done': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          const text = optionalString(
            message['text'] ?? message['transcript'],
            QWEN_REALTIME_LIMITS.maxTranscriptChars,
          );
          if (text === undefined) {
            protocolError(
              'Realtime output text exceeded the allowed size.',
              'transcript_too_large',
            );
            break;
          }
          if (isProactiveRepairResponse(responseId)) break;
          applyTranscriptDone('assistant', text, newOutputEntry);
          newOutputEntry = false;
          updateResponseOutputText(
            responseId,
            type.includes('audio_transcript') ? 'audio_transcript' : 'text',
            text,
            true,
          );
          callback(() =>
            callbacks.onOutputTextDone?.({
              ...eventContext(message),
              responseId,
              itemId: optionalString(message['item_id']),
              text,
              source: type.includes('audio_transcript')
                ? 'audio_transcript'
                : 'text',
            }),
          );
          break;
        }
        // 【補足】ツール呼び出し引数のストリーミング断片。呼び出しごとに連結して保持する（上限チェックあり）。
        // 振り分け後に引数が変わるのは異常なのでエラー。
        case 'response.function_call_arguments.delta': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          const callId = optionalString(message['call_id']);
          const delta = optionalString(
            message['delta'],
            QWEN_REALTIME_LIMITS.maxFunctionArgumentsChars,
          );
          if (!callId || delta === undefined) {
            protocolError(
              'Realtime function argument event was invalid.',
              'invalid_function_arguments',
            );
            break;
          }
          const existing = pendingCalls.get(callId);
          if (existing && existing.responseId !== responseId) {
            ignoreEvent(message, type, 'stale_call');
            break;
          }
          if (existing?.dispatched) {
            protocolError(
              'Realtime model changed a handoff call after dispatch.',
              'ambiguous_handoff',
            );
            break;
          }
          if (
            !existing &&
            pendingCalls.size >= QWEN_REALTIME_LIMITS.maxPendingFunctionCalls
          ) {
            protocolError(
              'Realtime provider created too many pending function calls.',
              'too_many_function_calls',
            );
            break;
          }
          const call: PendingFunctionCall = existing ?? {
            responseId,
            itemId: optionalString(message['item_id']),
            callId,
            arguments: '',
            dispatched: false,
            outputSubmitted: false,
            responseCompleted: false,
            speechGeneration,
          };
          if (
            call.arguments.length + delta.length >
            QWEN_REALTIME_LIMITS.maxFunctionArgumentsChars
          ) {
            protocolError(
              'Realtime function arguments exceeded the allowed size.',
              'function_arguments_too_large',
            );
            break;
          }
          call.arguments += delta;
          pendingCalls.set(callId, call);
          if (isProactiveRepairResponse(responseId)) break;
          callback(() =>
            callbacks.onFunctionArgumentsDelta?.({
              ...eventContext(message),
              responseId,
              itemId: call.itemId,
              callId,
              delta,
            }),
          );
          break;
        }
        // 【補足】ツール呼び出しの引数が確定。名前と完全な引数で dispatchFunctionCall に回す。
        case 'response.function_call_arguments.done': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          const callId = optionalString(message['call_id']);
          const name = optionalString(message['name']);
          const args = optionalString(
            message['arguments'],
            QWEN_REALTIME_LIMITS.maxFunctionArgumentsChars,
          );
          if (!callId || !name || args === undefined) {
            protocolError(
              'Realtime function completion was invalid.',
              'invalid_function_arguments',
            );
            break;
          }
          const existing = pendingCalls.get(callId);
          if (existing && existing.responseId !== responseId) {
            ignoreEvent(message, type, 'stale_call');
            break;
          }
          if (existing?.dispatched) {
            if (existing.name !== name || existing.arguments !== args) {
              protocolError(
                'Realtime model changed a handoff call after dispatch.',
                'ambiguous_handoff',
              );
            }
            break;
          }
          if (
            !existing &&
            pendingCalls.size >= QWEN_REALTIME_LIMITS.maxPendingFunctionCalls
          ) {
            protocolError(
              'Realtime provider created too many pending function calls.',
              'too_many_function_calls',
            );
            break;
          }
          const call: PendingFunctionCall = existing ?? {
            responseId,
            itemId: optionalString(message['item_id']),
            callId,
            arguments: '',
            dispatched: false,
            outputSubmitted: false,
            responseCompleted: false,
            speechGeneration,
          };
          call.name = name;
          pendingCalls.set(callId, call);
          dispatchFunctionCall(message, call, args);
          break;
        }
        // 【補足】出力アイテム完了。function_call アイテムなら arguments.done と同様に処理する
        // （arguments.done を送らないプロバイダーへの保険。既に振り分け済みなら内容一致だけ確認）。
        case 'response.output_item.done': {
          const responseId = readResponseId(message);
          if (!responseId || !isCurrentResponse(message, type, responseId)) {
            break;
          }
          const item = isRecord(message['item']) ? message['item'] : undefined;
          if (item?.['type'] !== 'function_call') break;
          const callId = optionalString(item['call_id']);
          const name = optionalString(item['name']);
          const args = optionalString(
            item['arguments'],
            QWEN_REALTIME_LIMITS.maxFunctionArgumentsChars,
          );
          if (!callId || !name || args === undefined) break;
          const existing = pendingCalls.get(callId);
          if (existing && existing.responseId !== responseId) {
            ignoreEvent(message, type, 'stale_call');
            break;
          }
          if (existing?.dispatched) {
            if (existing.name !== name || existing.arguments !== args) {
              protocolError(
                'Realtime model changed a handoff call after dispatch.',
                'ambiguous_handoff',
              );
            }
            break;
          }
          if (
            !existing &&
            pendingCalls.size >= QWEN_REALTIME_LIMITS.maxPendingFunctionCalls
          ) {
            protocolError(
              'Realtime provider created too many pending function calls.',
              'too_many_function_calls',
            );
            break;
          }
          const call: PendingFunctionCall = existing ?? {
            responseId,
            itemId: optionalString(item['id']),
            callId,
            arguments: '',
            dispatched: false,
            outputSubmitted: false,
            responseCompleted: false,
            speechGeneration,
          };
          call.name = name;
          pendingCalls.set(callId, call);
          dispatchFunctionCall(message, call, args);
          break;
        }
        // 【補足】応答終了。
        // - キャンセル済み応答なら、cancelled として後始末して onResponseDone を通知する。
        // - 通常なら: 失敗時の発話喪失チェック → 完了時は保留中の修復ツール呼び出しを処理 →
        //   ツール結果の送信・続き応答の要求 → 会話記録の収集 → 状態クリア → onResponseDone 通知。
        // - 最後に queueMicrotask(flushResponseCreate) でキューの次の応答要求を送る。
        case 'response.done': {
          const responseId =
            readResponseId(message, true) ??
            readResponseId(message) ??
            activeResponseId;
          if (!responseId) {
            if (lastCompletedResponseId) {
              ignoreEvent(message, type, 'stale_response');
              break;
            }
            protocolError(
              'Realtime response completion omitted its identifier.',
              'invalid_response',
            );
            break;
          }
          if (cancelledResponseIds.has(responseId)) {
            if (activeResponseId === responseId) clearResponseDoneTimer();
            const authority =
              responseAuthorities.get(responseId) ??
              activeResponseAuthority ??
              'direct';
            const cancellationReason = cancelledResponseReasons.get(responseId);
            const responseInputItemId = responseInputItemIds.get(responseId);
            collectDialogueResponse(responseId, true);
            collectDirectTranscript(responseId);
            cancelledResponseIds.delete(responseId);
            completePendingCallsForResponse(responseId, 'cancelled');
            consumeResponseInput(responseId);
            if (activeResponseId === responseId) {
              activeResponseId = undefined;
              activeResponseAuthority = undefined;
            }
            if (activeAudioResponseId === responseId) {
              activeAudioResponseId = undefined;
            }
            lastCompletedResponseId = responseId;
            callback(() =>
              callbacks.onResponseDone?.({
                ...eventContext(message),
                responseId,
                ...(responseInputItemId
                  ? { inputItemId: responseInputItemId }
                  : {}),
                status: 'cancelled',
                authority,
                ...(cancellationReason ? { cancellationReason } : {}),
              }),
            );
            cancelledResponseReasons.delete(responseId);
            queueMicrotask(flushResponseCreate);
            responseAuthorities.delete(responseId);
            responseToolCapabilities.delete(responseId);
            repairToolAllowlists.delete(responseId);
            delegatedResponseIds.delete(responseId);
            responseOutputText.delete(responseId);
            collectedDirectResponseIds.delete(responseId);
            break;
          }
          if (!isCurrentResponse(message, type, responseId)) break;
          clearResponseDoneTimer();
          const response = isRecord(message['response'])
            ? message['response']
            : undefined;
          const status = optionalString(response?.['status']);
          const responseAuthority =
            responseAuthorities.get(responseId) ??
            activeResponseAuthority ??
            'direct';
          const responseInputItemId = responseInputItemIds.get(responseId);
          if (activeResponseAuthority === 'direct' && status === 'failed') {
            const inputLossError = pendingInputLossError();
            if (inputLossError) fail(inputLossError);
            if (terminal) break;
          }
          if (status === 'completed') {
            dispatchCompletedRepairCalls(responseId);
            if (terminal) break;
          }
          completePendingCallsForResponse(responseId, status);
          collectDialogueResponse(
            responseId,
            status === 'cancelled' || status === 'failed',
          );
          collectDirectTranscript(responseId);
          lastCompletedResponseId = responseId;
          activeResponseId = undefined;
          activeResponseAuthority = undefined;
          activeAudioResponseId = undefined;
          consumeResponseInput(responseId);
          responseAuthorities.delete(responseId);
          responseToolCapabilities.delete(responseId);
          repairToolAllowlists.delete(responseId);
          delegatedResponseIds.delete(responseId);
          responseOutputText.delete(responseId);
          collectedDirectResponseIds.delete(responseId);
          callback(() =>
            callbacks.onResponseDone?.({
              ...eventContext(message),
              responseId,
              ...(responseInputItemId
                ? { inputItemId: responseInputItemId }
                : {}),
              status,
              authority: responseAuthority,
            }),
          );
          if (status === 'failed') {
            notifyError(responseFailureError(response, config.apiKey));
          }
          queueMicrotask(flushResponseCreate);
          break;
        }
        // 【補足】レート制限情報の通知は使わないので無視。
        case 'rate_limits.updated':
        case 'rate_limit.updated': {
          break;
        }
        // 【補足】サーバーからのエラーイベント。内容を安全化・分類して致命エラーとして通話を終了する。
        case 'error': {
          const providerError = isRecord(message['error'])
            ? message['error']
            : undefined;
          const code = optionalString(providerError?.['code']);
          const providerType = optionalString(providerError?.['type']);
          const param = optionalString(providerError?.['param']);
          const status = optionalHttpStatus(
            providerError?.['status'] ?? message['status'],
          );
          const errorMessage = sanitizeErrorText(
            providerError?.['message'] ??
              providerError?.['code'] ??
              'Qwen Realtime request failed.',
            config.apiKey,
          );
          const kind = classifyRealtimeErrorKind(code, errorMessage, status);
          fail(
            new QwenRealtimeError(errorMessage, code, true, {
              kind,
              status,
              providerType,
              param,
            }),
          );
          break;
        }
        default:
          break;
      }
    });

    // 【補足】WebSocket へのアップグレードが HTTP エラー応答で返ってきた場合（ws ライブラリのイベント）。
    // 原因（例: 401 の API キー誤り）を伝えるため、レスポンス本文を最大 16KB まで読んでからエラーにする。
    // on.call(response, ...) は response.on(...) を this を指定して呼ぶ書き方（型が unknown のため）。
    ws.on('unexpected-response', (...args: unknown[]) => {
      const response = isRecord(args[1]) ? args[1] : undefined;
      const status = optionalHttpStatus(response?.['statusCode']);
      const on = response?.['on'];
      if (typeof on !== 'function') {
        fail(upgradeFailureError(status, '', config.apiKey));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      let complete = false;
      const finish = () => {
        if (complete) return;
        complete = true;
        fail(
          upgradeFailureError(
            status,
            Buffer.concat(chunks).toString('utf8'),
            config.apiKey,
          ),
        );
      };
      on.call(response, 'data', (chunk: unknown) => {
        if (bytes >= MAX_ERROR_RESPONSE_BYTES) return;
        const data =
          typeof chunk === 'string'
            ? Buffer.from(chunk)
            : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array
              ? Buffer.from(chunk)
              : undefined;
        if (!data) return;
        const bounded = data.subarray(0, MAX_ERROR_RESPONSE_BYTES - bytes);
        chunks.push(bounded);
        bytes += bounded.byteLength;
      });
      on.call(response, 'end', finish);
      on.call(response, 'aborted', finish);
      on.call(response, 'error', finish);
    });

    // 【補足】ソケットのエラー。メッセージに "Unexpected server response: 401" 等があればステータスを抽出する。
    ws.on('error', (rawError: unknown) => {
      const errorText = sanitizeErrorText(
        rawError instanceof Error ? rawError.message : rawError,
        config.apiKey,
      );
      const statusMatch = /unexpected server response:\s*(\d{3})/i.exec(
        errorText,
      );
      const status = optionalHttpStatus(statusMatch?.[1]);
      fail(
        new QwenRealtimeError(
          errorText,
          status ? `http_${status}` : 'socket_error',
          true,
          { status },
        ),
      );
    });

    // 【補足】相手側（サーバー/ネットワーク）による切断。未処理の発話があれば発話喪失エラーにする。
    // 切断コード 1001/1006/1011/1012/1013（離脱・異常切断・サーバーエラー・再起動・過負荷）は一時的エラーとして扱い、
    // 上位が再接続を試みられるようにする。
    ws.on('close', (...args: unknown[]) => {
      clearConnectTimer();
      clearResponseTimers();
      removeAbortListener();
      if (closedByClient || terminal) return;
      const inputLossError = pendingInputLossError();
      if (inputLossError) {
        fail(inputLossError);
        return;
      }
      const code = optionalFiniteNumber(args[0]);
      terminal = true;
      if (activeResponseId) collectDialogueResponse(activeResponseId, true);
      const reason = sanitizeErrorText(args[1], config.apiKey);
      const suffix = code ? ` (${code}${reason ? `: ${reason}` : ''})` : '';
      const reasonKind = classifyRealtimeErrorKind(undefined, reason);
      const error = new QwenRealtimeError(
        `Realtime connection closed unexpectedly${suffix}.`,
        'connection_closed',
        true,
        {
          kind:
            code !== undefined && [1001, 1006, 1011, 1012, 1013].includes(code)
              ? 'transient'
              : reasonKind,
          closeCode: code,
        },
      );
      if (!settled) {
        settled = true;
        reject(error);
      } else {
        notifyError(error);
      }
      settleClosed({ reason: 'remote', error });
    });

    // 【補足】外部からの中断（AbortSignal）と接続タイムアウトの設定。abort 済みなら即座に失敗させる。
    abortListener = () => {
      fail(new QwenRealtimeError('Realtime connection was aborted.'));
    };
    deps.abortSignal?.addEventListener('abort', abortListener, { once: true });
    if (deps.abortSignal?.aborted) abortListener();

    connectTimer = setTimeout(() => {
      if (!ready) {
        fail(
          new QwenRealtimeError(
            'Realtime connection timed out.',
            'connection_timeout',
          ),
        );
      }
    }, connectTimeoutMs);
  });
}
