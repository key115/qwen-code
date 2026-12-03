/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One live call, end to end: owns the realtime connection, routes audio
 * between the Host and the provider, dispatches the seven orchestration
 * tools, pumps backend events into the injector, and drains gracefully on
 * stop.
 *
 * The state-machine disciplines are ported from qwen-code's
 * live-session-coordinator (epoch + generation fences, bounded stop drain);
 * the backend seam is the BackendAdaptor port instead of the in-process
 * bridge.
 *
 * 日本語
 * 1 本のライブ通話（音声通話）を最初から最後まで受け持つ: リアルタイム接続を所有し、Host と
 * プロバイダー（Realtime 音声モデル）の間で音声を中継し、オーケストレーション用ツールを振り分け（dispatch）、
 * バックエンドのイベントを Injector へ流し込み、停止時には穏やかに後始末（graceful drain）する。
 *
 * 状態機械（state machine）の規律は qwen-code の live-session-coordinator から移植したもの
 * （epoch + generation によるフェンス、上限付きの停止ドレイン）。バックエンドとの接合部は、
 * プロセス内ブリッジではなく BackendAdaptor ポートになっている。
 *
 * 【補足】このファイルの役割:
 * - qwen-live デーモン（packages/qwen-live/src/daemon.ts）が new LiveSession({...}) で 1 つ作り、
 *   Host（音声 UI を持つクライアント。LiveHostCoordinator）から届く onStart/onStop/音声/画像/再生通知を
 *   start()/stop()/pushAudio()/pushImage()/playbackStarted() 等に転送する。
 * - 通話中は Realtime API（qwen の音声 LLM、realtime/realtime-session.ts）と WebSocket で接続し、
 *   モデルが呼ぶツール（セッション作成・ハンドオフ・権限応答・Proactive タスク・記憶など）を処理する。
 * - 実際のコーディング作業は「バックエンド」（Qwen Code 等のエージェントを ACP 等で操作する BackendAdaptor）
 *   に委譲し、その結果・進捗・権限確認を Injector（./injector.ts）経由で音声会話へ戻す。
 * - Proactive（能動的な通知: タイマー、画面監視、実況）は proactive/scheduler.ts と連携する。
 * - epoch: Host 側の通話の世代番号。古い通話からの遅延イベントを無視するためのフェンスとして使う。
 * テスト: live-session.test.ts, proactive-delivery.test.ts, review-proactive-diagnostics.test.ts
 */

import { readFile } from 'node:fs/promises';
import {
  pickLeastEscalating,
  stripControlSequences,
} from '../adaptor/adaptor-utils.js';
import type {
  BackendAdaptor,
  BackendEvent,
  BackendHandle,
  ContentBlock,
} from '../adaptor/types.js';
import type { BackendRegistry } from '../adaptor/registry.js';
import type { ProactiveConfig } from '../config.js';
import { liveMessage, type LiveMessageKey } from '../i18n/messages.js';
import type { MemoryService } from '../memory/service.js';
import { renderWmReceipt, type MemorySession } from '../memory/session.js';
import { MemoryDialogueCollector } from '../memory/dialogue.js';
import {
  MEMORY_SYSTEM_PROMPT,
  MEMORY_TOOLS,
  MEMORY_TOOL_NAMES,
} from '../memory/tools.js';
import type { LiveVisualCapture } from '../host/live-host-coordinator.js';
import type {
  LiveState,
  LiveVisualInput,
  LiveVisualSource,
} from '../host/types.js';
import { buildLiveInstructions } from '../realtime/instructions.js';
import {
  openQwenRealtimeSession,
  MAX_REALTIME_INSTRUCTIONS_CHARS,
  QwenRealtimeError,
  QWEN_REALTIME_LIMITS,
  type QwenRealtimeSession,
  type RealtimeCloseInfo,
  type RealtimeResponseDoneEvent,
  type RealtimeResponseAuthority,
  type RealtimeImageDroppedEvent,
  type RealtimeFunctionCall,
  type RealtimeTranscriptEntry,
} from '../realtime/realtime-session.js';
import type { SessionLog } from '../log/session-log.js';
import { LiveLogger } from '../logger.js';
import {
  PermissionBroker,
  type PendingPermission,
} from '../permissions/permission-broker.js';
import {
  ProactiveScheduler,
  type ProactiveDelivery,
  type ProactiveSchedulerControl,
  type ProactiveSchedulerOptions,
} from '../proactive/scheduler.js';
import type { ProactiveTask } from '../proactive/task-manager.js';
import {
  buildProactiveCancelReceipt,
  buildProactiveCreateReceipt,
  buildProactiveFailureReceipt,
  buildProactiveListReceipt,
  buildProactiveUpdateReceipt,
  PROACTIVE_ARGUMENT_RULES,
  renderProactiveToolReceipt,
  type ProactiveReceiptOperation,
  type ProactiveToolReceipt,
} from '../proactive/tool-receipt.js';
import {
  detectProactiveRepairIntent,
  PROACTIVE_CANCEL_REPAIR_INSTRUCTION,
  PROACTIVE_MUTATION_REPAIR_INSTRUCTION,
  type ProactiveRepairKind,
} from '../proactive/tool-repair.js';
import {
  APPSHOT_TOOL_NAME,
  buildLiveSessionTools,
  CANCEL_PROACTIVE_TASK_TOOL_NAME,
  CREATE_LIVE_NARRATION_TOOL_NAME,
  CREATE_PROACTIVE_MONITOR_TOOL_NAME,
  CREATE_PROACTIVE_TIMER_TOOL_NAME,
  HANDOFF_TOOL_NAME,
  LIST_PROACTIVE_TASKS_TOOL_NAME,
  RESPOND_PERMISSION_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_MONITOR_TOOL_NAME,
  SESSION_STOP_TOOL_NAME,
  UPDATE_PROACTIVE_TASK_TOOL_NAME,
} from '../tools/definitions.js';
import {
  ToolDispatcher,
  type ToolContext,
  type ToolDispatchResult,
  type ToolHandler,
} from '../tools/dispatcher.js';
import { HandleRegistry, type JobRecord } from '../tools/handles.js';
import { Injector } from './injector.js';
import type { MonitorDebugStore } from '../proactive/monitor-debug-store.js';
import { SubagentsLedger } from '../subagents/ledger.js';
import type {
  SubagentPermission,
  SubagentStatus,
  SubagentTask,
  SubagentsControlRequest,
  SubagentsControlResult,
  SubagentsSnapshot,
} from '../subagents/types.js';

// 【補足】定数:
// - DEFAULT_GRACEFUL_STOP_DRAIN_MS: 停止要求後、進行中の応答を待つ最大時間（30 秒）
// - MAX_ACCESSIBILITY_CHARS: 画面キャプチャに付くアクセシビリティ情報（テキスト）の上限
// - MAX_VOICE_CONTEXT_*: ハンドオフ時にバックエンドへ渡す直近の会話記録の件数・文字数の上限
// - MAX_SPOKEN_SUMMARY_CHARS: 結果を読み上げる要約 1 文の上限
// - PERMISSION_REMINDER_DELAY_MS: 権限確認を再度注入するまでの遅延
// - PROACTIVE_CANCELLATION_GRACE_MS: Proactive 応答キャンセル後、確定させるまでの猶予
const DEFAULT_GRACEFUL_STOP_DRAIN_MS = 30_000;
const MAX_ACCESSIBILITY_CHARS = 8_000;
const MAX_VOICE_CONTEXT_ENTRIES = 12;
const MAX_VOICE_CONTEXT_CHARS = 4_000;
const MAX_SPOKEN_SUMMARY_CHARS = 200;
const PERMISSION_REMINDER_DELAY_MS = 1_000;
const PROACTIVE_CANCELLATION_GRACE_MS = 250;

// 【補足】Proactive タスクを作成・変更・取消する（状態を変える）ツール名の集合。
// 応答の中でこれらが呼ばれたかを追跡し、モデルが「設定しました」と言いながらツールを呼ばなかった場合の
// 修復（repair）判定に使う（proactiveRepairForResponse() 参照）。
const PROACTIVE_MUTATION_TOOL_NAMES = new Set([
  CREATE_PROACTIVE_MONITOR_TOOL_NAME,
  CREATE_LIVE_NARRATION_TOOL_NAME,
  CREATE_PROACTIVE_TIMER_TOOL_NAME,
  UPDATE_PROACTIVE_TASK_TOOL_NAME,
  CANCEL_PROACTIVE_TASK_TOOL_NAME,
]);

const PROACTIVE_MUTATION_REPAIR_TOOLS = [
  CREATE_PROACTIVE_MONITOR_TOOL_NAME,
  CREATE_LIVE_NARRATION_TOOL_NAME,
  CREATE_PROACTIVE_TIMER_TOOL_NAME,
  UPDATE_PROACTIVE_TASK_TOOL_NAME,
  CANCEL_PROACTIVE_TASK_TOOL_NAME,
] as const;

// 【補足】直近に扱った Proactive タスクの識別情報（「さっきのタイマーを止めて」のような指示の解決に使う）。
interface ProactiveTaskContext {
  taskId: string;
  title: string;
}

// 【補足】修復待ちの状態: どの種類の修復（作成/取消など）か、と関連タスク。
interface PendingProactiveRepair {
  kind: ProactiveRepairKind;
  adjacentTask?: ProactiveTaskContext;
}

// 【補足】Proactive ツールの引数が不正なときに投げる例外。code はツール結果としてモデルに返される。
class ProactiveArgumentsError extends Error {
  readonly code = 'invalid_arguments';
}

// 【補足】ツール名を受領票（receipt）の操作種別に対応付ける。Proactive 系以外は undefined。
function proactiveReceiptOperation(
  toolName: string,
): ProactiveReceiptOperation | undefined {
  switch (toolName) {
    case CREATE_PROACTIVE_MONITOR_TOOL_NAME:
    case CREATE_LIVE_NARRATION_TOOL_NAME:
    case CREATE_PROACTIVE_TIMER_TOOL_NAME:
      return 'create_task';
    case UPDATE_PROACTIVE_TASK_TOOL_NAME:
      return 'update_task';
    case CANCEL_PROACTIVE_TASK_TOOL_NAME:
      return 'cancel_task';
    case LIST_PROACTIVE_TASKS_TOOL_NAME:
      return 'list_tasks';
    default:
      return undefined;
  }
}

// 【補足】モデルが送ってきたツール引数（JSON 文字列）を解析・検証する。
// 1. 空でなければ JSON.parse する。モデルが JSON を二重に文字列化して送ることがあるため、
//    結果が文字列ならもう一度 parse する。
// 2. オブジェクト以外（配列や null 含む）はエラー。
// 3. ツールごとの許可キー以外が含まれていればエラー（打ち間違いを黙って無視しないため）。
// ネストした三項演算子は「ツール名 → 許可キー一覧」の対応表。
function parseProactiveArguments(
  toolName: string,
  raw: string,
): Record<string, unknown> {
  let parsed: unknown = {};
  try {
    if (raw.trim()) {
      parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'string') parsed = JSON.parse(parsed) as unknown;
    }
  } catch {
    throw new ProactiveArgumentsError(PROACTIVE_ARGUMENT_RULES.invalidJson);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ProactiveArgumentsError(PROACTIVE_ARGUMENT_RULES.notObject);
  }
  const args = parsed as Record<string, unknown>;
  const allowed = new Set(
    toolName === CREATE_PROACTIVE_MONITOR_TOOL_NAME
      ? ['title', 'modalities', 'condition', 'trigger_response', 'repeat']
      : toolName === CREATE_LIVE_NARRATION_TOOL_NAME
        ? ['title', 'modalities', 'narration_focus', 'narration_style']
        : toolName === CREATE_PROACTIVE_TIMER_TOOL_NAME
          ? ['title', 'duration_sec', 'reminder_text']
          : toolName === UPDATE_PROACTIVE_TASK_TOOL_NAME
            ? [
                'target_title',
                'target_title_contains',
                'title',
                'modalities',
                'condition',
                'trigger_response',
                'narration_focus',
                'narration_style',
                'repeat',
                'duration_sec',
                'reminder_text',
              ]
            : toolName === CANCEL_PROACTIVE_TASK_TOOL_NAME
              ? ['target_title', 'target_title_contains', 'all']
              : [],
  );
  const unknown = Object.keys(args).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new ProactiveArgumentsError(
      `Unknown Proactive argument${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}.`,
    );
  }
  return args;
}

/**
 * The Host surface LiveSession drives. Structurally satisfied by the ported
 * LiveHostCoordinator.
 *
 * 日本語
 * LiveSession が操作する Host 側のインターフェース。移植した LiveHostCoordinator が構造的に満たしている。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、Java と違い `implements` を書かなくても
 * 同じ形のメソッドを持っていればこの型として渡せる。テストではモックを渡す。
 * 各メソッドの epoch は「どの通話宛てか」を示し、古い epoch の操作は Host 側で無視される（false が返る）。
 */
export interface LiveHostControl {
  setCallState(
    epoch: number,
    state: Exclude<LiveState, 'unavailable' | 'idle'>,
  ): boolean;
  /** Registers the live session as the visual-capture-authorized caller. （このライブセッションを、画面キャプチャを許可された呼び出し元として登録する） */
  setCoordinator(
    epoch: number,
    locator: { workspaceCwd: string; sessionId: string },
  ): boolean;
  sendOutputAudio(epoch: number, pcm16: Uint8Array): boolean;
  finishOutputAudio(epoch: number): void;
  isOutputMuted?(): boolean;
  clearOutput(epoch: number): void;
  setCaption(epoch: number, caption: string): boolean;
  setStatusText(epoch: number, statusText?: string): boolean;
  setTranscript?(epoch: number, transcript: string): boolean;
  failCall(epoch: number, message?: string): boolean;
  setProviderReachability?(readiness?: {
    state: 'ready' | 'checking' | 'unavailable';
    blocker?: 'provider_config' | 'provider_unreachable';
    message?: string;
  }): void;
  captureVisualContext(
    callerSessionId: string,
    options?: { persistAsset?: boolean; screenScope?: 'display' },
  ): Promise<LiveVisualCapture>;
}

// 【補足】Realtime API の接続設定（エンドポイント URL、API キー、モデル名、音声の種類）。
export interface LiveRealtimeConfig {
  endpoint: string;
  apiKey?: string;
  model: string;
  voice?: string;
}

// 【補足】LiveSession のコンストラクタ引数。openRealtime / createProactiveScheduler は
// テストで差し替えるための注入口（省略時は本物の実装を使う）。
export interface LiveSessionOptions {
  host: LiveHostControl;
  registry: BackendRegistry;
  realtime: LiveRealtimeConfig;
  log: SessionLog;
  logger?: LiveLogger;
  openRealtime?: typeof openQwenRealtimeSession;
  proactive?: ProactiveConfig;
  monitorDebug?: MonitorDebugStore;
  memory?: MemoryService;
  createProactiveScheduler?: (
    options: ProactiveSchedulerOptions,
  ) => ProactiveSchedulerControl;
  gracefulStopDrainMs?: number;
  onSubagentsChanged?: (snapshot: SubagentsSnapshot) => void;
}

// 【補足】現在 Realtime 側で応答中の Proactive 配信の進行状況。
// 応答 ID、再生開始/完了、音声が生成されたか・Host へ転送されたか、ミュートで抑止されたか、を記録し、
// 配信が「成功（実際に聞こえた）」か「失敗/延期」かを settleProactiveResponse() で判定する材料にする。
interface ActiveProactiveDelivery {
  delivery: ProactiveDelivery;
  responseId: string;
  playbackStarted: boolean;
  playbackCompleted: boolean;
  audioProduced: boolean;
  audioForwarded: boolean;
  outputSuppressed: boolean;
  responseDone: boolean;
  cancellationGraceTimer?: ReturnType<typeof setTimeout>;
}

// 【補足】1 通話分の状態をまとめたオブジェクト（start() で作り、cleanupContext() で破棄）。
// 主なもの:
// - epoch/callId: 通話の識別。realtime: Realtime 接続。memory*: 記憶機能のセッション
// - stopping: 停止処理中。speechInProgress/responseInFlight: 発話中・応答生成中
// - visualInput/queuedVisualFrame: 画面共有の設定と送信待ちフレーム
// - responseAuthorities: 応答 ID → その応答の発生源（ユーザー/Proactive 等）
// - proactive*: Proactive 配信・修復の追跡用
// - injector: このコンテキスト専用の Injector
// - stopResolve: stop() が返す Promise を解決する関数
interface CallContext {
  epoch: number;
  callId: string;
  realtime?: QwenRealtimeSession;
  memory?: MemorySession;
  memoryDialogue?: MemoryDialogueCollector;
  stopping: boolean;
  speechInProgress: boolean;
  responseInFlight: boolean;
  visualInput: LiveVisualInput;
  observedDisplayId?: string;
  inputAudioStarted: boolean;
  /** Ignore playback receipts for output cleared by an explicit mute. （明示的なミュートで消した出力については再生通知を無視する） */
  playbackSuppressed: boolean;
  queuedVisualFrame?: {
    source: LiveVisualSource;
    image: string;
  };
  visualCaptureTail?: Promise<void>;
  /** Suppress asks until buffered backend events have drained on resume. （再開時、バッファ済みのバックエンドイベントを流し終えるまで確認依頼を出さない） */
  restoringBackendEvents: boolean;
  caption: string;
  loggedInputTranscripts: Map<string, string>;
  loggedResponseTranscripts: Map<string, string>;
  responseAuthorities: Map<string, RealtimeResponseAuthority>;
  pendingToolCalls: Set<{ responseId: string; responseFailed: boolean }>;
  realtimeUnavailable: boolean;
  proactive?: ProactiveSchedulerControl;
  proactiveDeliveries: Map<string, ProactiveDelivery>;
  invalidatedProactiveDeliveries: Set<string>;
  userInterruptedProactiveDeliveries: Set<string>;
  recentProactiveTask?: ProactiveTaskContext;
  proactiveTaskContextByResponse: Map<string, ProactiveTaskContext>;
  proactiveMutationResponses: Set<string>;
  proactiveCommittedMutationResponses: Set<string>;
  directAssistantTranscripts: Map<string, string>;
  pendingProactiveRepair?: PendingProactiveRepair;
  proactiveRepairAwaitingResponse?: PendingProactiveRepair;
  proactiveRepairReceiptPending: boolean;
  pendingProactiveDelivery?: ProactiveDelivery;
  activeProactiveDelivery?: ActiveProactiveDelivery;
  permissionReminderTimer?: ReturnType<typeof setTimeout>;
  defaultSessionHandle?: string;
  injector: Injector;
  stopResolve?: (outcome: void | { error: string }) => void;
}

/**
 * Sentence boundaries for spoken clamps. ASCII terminators count only when
 * followed by whitespace or end-of-string (a period inside a file path, IP,
 * or version must not end a "sentence"); CJK terminators (。！？) count
 * unconditionally — standard CJK typography puts no space after them.
 *
 * 日本語
 * 発話を切り詰める際の文の区切り。ASCII の終止符（. ! ?）は直後が空白か文字列末尾のときだけ区切りとみなす
 * （ファイルパス・IP アドレス・バージョン番号中のピリオドで「文」が終わってはいけないため）。
 * CJK の終止符（。！？）は無条件に区切る — CJK の組版では後ろに空白を入れないのが標準だから。
 * 【補足】(?<=...) は後読み（lookbehind）。区切り文字自体は前の文に残したまま分割できる。
 */
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+|(?<=[。！？])\s*/;

function splitSentences(text: string): string[] {
  return text
    .split(SENTENCE_BOUNDARY)
    .map((part) => part.trim())
    .filter(Boolean);
}

// 【補足】最初の 1 文を取り出し、max 文字を超えれば「…」付きで切る（読み上げ用）。
function firstSentence(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  const sentence = splitSentences(trimmed)[0] ?? trimmed;
  return sentence.length > max ? `${sentence.slice(0, max)}…` : sentence;
}

/**
 * The spoken take-away from a long result: its closing sentence. Backend
 * summaries are tail-clamped, so the head may start mid-sentence — the
 * final sentence is the model's own conclusion and always complete.
 *
 * 日本語
 * 長い結果から読み上げる要点として、最後の 1 文を取り出す。バックエンドの要約は末尾側を残して切り詰められているので、
 * 先頭は文の途中から始まり得る。最後の文はモデル自身の結論であり、常に完結している。
 */
function lastSentence(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  const parts = splitSentences(trimmed);
  const sentence = parts[parts.length - 1] ?? trimmed;
  return sentence.length > max ? `${sentence.slice(0, max)}…` : sentence;
}

// 【補足】直近の音声会話の書き起こしを「User: …」「Assistant: …」形式のテキストにする。
// ハンドオフ（音声で受けた依頼をバックエンドへ渡す）時に、会話の文脈として添えるために使う。
// 長すぎる場合は先頭を捨てて末尾（最新）を残す。
function formatVoiceContext(
  entries: readonly RealtimeTranscriptEntry[],
): string {
  const recent = entries.slice(-MAX_VOICE_CONTEXT_ENTRIES);
  let block = recent
    .map(
      (entry) =>
        `${entry.role === 'user' ? 'User' : 'Assistant'}: ${entry.text}`,
    )
    .join('\n');
  if (block.length > MAX_VOICE_CONTEXT_CHARS) {
    block = `…${block.slice(block.length - MAX_VOICE_CONTEXT_CHARS)}`;
  }
  return block;
}

// 【補足】Realtime 接続失敗のエラーをユーザー向けメッセージ（i18n 済み）に変換する。
// configuration 種別のエラーは、HTTP 401/403 や "api key" 等の語を含めば認証エラー、それ以外は設定エラーとして
// 文言を変える。戻り値の configuration=true は「ユーザーが設定を直す必要がある」ことを呼び出し側に伝える。
function realtimeFailureMessage(
  error: unknown,
  fallback: LiveMessageKey,
): { message: string; configuration: boolean } {
  if (!(error instanceof QwenRealtimeError)) {
    return {
      message: liveMessage(fallback, { detail: '' }),
      configuration: false,
    };
  }
  const detail = error.message.trim();
  if (error.kind !== 'configuration') {
    return {
      message: liveMessage(fallback, { detail: detail ? ` ${detail}` : '' }),
      configuration: false,
    };
  }
  const authenticationFailure =
    error.status === 401 ||
    error.status === 403 ||
    /api[ _.-]?key|auth|unauthori[sz]ed|forbidden/iu.test(
      `${error.code ?? ''} ${detail}`,
    );
  return {
    message: authenticationFailure
      ? detail
        ? liveMessage('runtime.realtimeAuth', { detail })
        : liveMessage('runtime.realtimeAuthEmpty')
      : detail
        ? liveMessage('runtime.realtimeConfig', { detail })
        : liveMessage('runtime.realtimeConfigEmpty'),
    configuration: true,
  };
}

// 【補足】ライブ通話のオーケストレーター本体。デーモンにつき 1 インスタンスで、通話のたびに
// start() で CallContext（this.active）を作り直す。通話をまたいで保持するもの:
// - handles: ジョブ/セッションのハンドル（モデルに見せる短い ID）とバックエンド上の実体の対応表
// - broker: 権限確認（permission）の仲介（permissions/permission-broker.ts）
// - observedSessions / backendPumps: 監視中のバックエンドセッションと、そのイベント受信ループの中断用 AbortController
// - subagents: Host の UI に表示するサブエージェント（バックエンドタスク）一覧（subagents/ledger.ts）
// - stopOperations / requestedStops / permissionOperations: UI からの停止・権限操作の重複防止
// - controlReceipts: 通話中のモデルへ伝えるべき制御メッセージ（UI 操作の結果）の保留分
export class LiveSession {
  private readonly host: LiveHostControl;
  private readonly registry: BackendRegistry;
  private readonly log: SessionLog;
  private readonly logger: LiveLogger;
  private readonly openRealtime: typeof openQwenRealtimeSession;
  private readonly createProactiveScheduler: (
    options: ProactiveSchedulerOptions,
  ) => ProactiveSchedulerControl;
  private readonly gracefulStopDrainMs: number;
  private readonly handles = new HandleRegistry();
  private readonly broker: PermissionBroker;
  /** Stream sessions explicitly observed by this Live daemon across calls. （この Live デーモンが通話をまたいで明示的に監視しているストリームセッション） */
  private readonly observedSessions = new Map<string, BackendHandle>();
  private readonly backendPumps = new Map<string, AbortController>();
  private readonly pendingSubmissions = new Map<
    string,
    {
      count: number;
      events: BackendEvent[];
    }
  >();
  private readonly joinedTasks = new Map<string, string>();
  private readonly subagents: SubagentsLedger;
  private readonly stopOperations = new Map<
    string,
    Promise<SubagentsControlResult>
  >();
  private readonly requestedStops = new Map<
    string,
    { accepted: boolean; terminal?: string }
  >();
  private readonly permissionOperations = new Map<
    string,
    { decision: 'allow' | 'deny'; promise: Promise<SubagentsControlResult> }
  >();
  private readonly controlReceipts = new Map<string, string>();
  private controlReceiptSeq = 0;
  private disposed = false;
  private active?: CallContext;

  constructor(private readonly options: LiveSessionOptions) {
    this.host = options.host;
    this.registry = options.registry;
    this.log = options.log;
    this.subagents = new SubagentsLedger((snapshot) =>
      options.onSubagentsChanged?.(this.withPendingPermissions(snapshot)),
    );
    this.logger = options.logger ?? new LiveLogger();
    this.openRealtime = options.openRealtime ?? openQwenRealtimeSession;
    this.createProactiveScheduler =
      options.createProactiveScheduler ??
      ((schedulerOptions) => new ProactiveScheduler(schedulerOptions));
    this.gracefulStopDrainMs =
      options.gracefulStopDrainMs ?? DEFAULT_GRACEFUL_STOP_DRAIN_MS;
    this.broker = new PermissionBroker({
      adaptorFor: (backend) => this.adaptorFor(backend),
      log: (type, payload) => this.log.write(type, payload),
    });
  }

  /** The adaptor that owns a backend handle (registry routing). （バックエンドハンドルを所有するアダプター。レジストリで振り分ける） */
  private adaptorFor(handle: BackendHandle): BackendAdaptor {
    return this.registry.adaptorFor(handle);
  }

  /** LiveCallHandlers.onStart （Host の通話開始ハンドラーから呼ばれる） */
  // 【補足】通話開始の処理。おおまかな流れ:
  //   1. 前の通話が残っていれば closeActive() で閉じ、新しい CallContext と Injector を作る。
  //   2. Host に 'starting' 状態を通知し、記憶機能を接続してから Realtime API へ接続する（openRealtime）。
  //      このときシステム指示（instructions）とツール定義、イベントのコールバック（callbacksFor）を渡す。
  //   3. 接続できたら Proactive スケジューラを（有効なら）作り、Host を 'listening' 状態にする。
  //   4. 監視中のバックエンドセッションのイベント受信（pump）を再開し、保留中の制御メッセージと権限確認を注入する。
  //   5. 接続に失敗したら Host に失敗を通知し、設定起因ならプロバイダー到達性も 'unavailable' にして例外を再送出する。
  // 途中で別の通話に切り替わった（this.active !== context）場合は、その時点で処理を打ち切る。
  async start(call: {
    epoch: number;
    callId: string;
    mode: 'resume' | 'new';
    visualInput: LiveVisualInput;
  }): Promise<void> {
    this.closeActive();
    const context: CallContext = {
      epoch: call.epoch,
      callId: call.callId,
      stopping: false,
      speechInProgress: false,
      responseInFlight: false,
      visualInput: { ...call.visualInput },
      inputAudioStarted: false,
      playbackSuppressed: this.host.isOutputMuted?.() === true,
      restoringBackendEvents: true,
      caption: '',
      loggedInputTranscripts: new Map(),
      loggedResponseTranscripts: new Map(),
      responseAuthorities: new Map(),
      pendingToolCalls: new Set(),
      realtimeUnavailable: false,
      proactiveDeliveries: new Map(),
      invalidatedProactiveDeliveries: new Set(),
      userInterruptedProactiveDeliveries: new Set(),
      proactiveTaskContextByResponse: new Map(),
      proactiveMutationResponses: new Set(),
      proactiveCommittedMutationResponses: new Set(),
      directAssistantTranscripts: new Map(),
      proactiveRepairReceiptPending: false,
      injector: new Injector({
        sink: {
          injectContext: (text) => this.injectContext(context, text),
          injectSpeech: (text) => this.injectSpeech(context, text),
          injectProactive: (event) => this.injectProactiveEvent(context, event),
          onInjected: (item, spoken) => {
            if (item.kind === 'control' && item.controlId)
              this.controlReceipts.delete(item.controlId);
            if (item.kind === 'proactive' && item.deliveryId) {
              context.pendingProactiveDelivery =
                context.proactiveDeliveries.get(item.deliveryId);
            }
            this.log.write(spoken ? 'inject.speech' : 'inject.context', {
              kind: item.kind,
              job: item.jobHandle,
              chars: item.context.length,
            });
          },
        },
      }),
    };
    this.active = context;
    this.options.memory?.setLocked(true);
    this.log.write('session.start', {
      callId: call.callId,
      epoch: call.epoch,
      mode: call.mode,
      backends: this.registry.names().join(','),
      model: this.options.realtime.model,
      voice: this.options.realtime.voice,
    });
    this.host.setCallState(call.epoch, 'starting');
    // Register the live call itself as the visual-capture-authorized caller.
    // このライブ通話自体を、画面キャプチャを許可された呼び出し元として登録する。
    this.host.setCoordinator(call.epoch, {
      workspaceCwd: '/',
      sessionId: call.callId,
    });
    this.debug('realtime.connecting', {
      epoch: call.epoch,
      model: this.options.realtime.model,
    });

    try {
      this.attachMemory(context);
      const realtime = await this.openRealtime(
        {
          endpoint: this.options.realtime.endpoint,
          ...(this.options.realtime.apiKey
            ? { apiKey: this.options.realtime.apiKey }
            : {}),
          model: this.options.realtime.model,
          callEpoch: call.epoch,
          ...(this.options.realtime.voice
            ? { voice: this.options.realtime.voice }
            : {}),
          instructions: this.instructions(context),
          tools: this.sessionTools(context),
        },
        this.callbacksFor(context),
      );
      if (this.active !== context || context.stopping) {
        realtime.close({ discardPendingInput: true });
        return;
      }
      context.realtime = realtime;
      this.syncMemorySettings();
      if (this.options.proactive?.enabled) {
        context.proactive = this.createProactiveScheduler({
          config: this.options.proactive,
          monitorDebug: this.options.monitorDebug,
          realtime: {
            endpoint: this.options.realtime.endpoint,
            ...(this.options.realtime.apiKey
              ? { apiKey: this.options.realtime.apiKey }
              : {}),
            model: this.options.realtime.model,
          },
          onEvent: (delivery) =>
            this.enqueueProactiveDelivery(context, delivery),
          onDeliveryInvalidated: (delivery) =>
            this.invalidateProactiveDelivery(context, delivery),
          onTaskFailed: (task, error) =>
            this.onProactiveTaskFailed(context, task, error),
          onTaskChanged: (task, notification) =>
            this.observeProactive(context, task, notification),
          captureVision: () => this.captureObserverVision(context, 'display'),
          debug: (event, details) => this.debug(event, details),
        });
      }
      if (
        context.visualInput.source !== call.visualInput.source ||
        context.visualInput.mode !== call.visualInput.mode
      ) {
        this.sendVisualSettings(context);
      }
      this.host.setCallState(call.epoch, 'listening');
      for (const [sessionHandle, backend] of this.observedSessions) {
        this.ensurePump(sessionHandle, backend);
      }
      // Let in-flight resolutions settle before replaying pending asks. The
      // daemon observer remains subscribed while the voice call is down.
      //
      // 日本語
      // 保留中の確認依頼を再生する前に、処理中の解決（resolution）を落ち着かせる。
      // 音声通話が切れている間も、デーモンの監視（observer）は購読を続けている。
      // 【補足】setTimeout(…, 0) で一度イベントループに制御を返し、同期的に積まれた処理を先に走らせる。
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this.active !== context || context.stopping) return;
      context.restoringBackendEvents = false;
      this.enqueueControlReceipts(context);
      for (const pending of this.broker.pendingUserRequests) {
        this.enqueuePermission(context, pending);
      }
    } catch (error) {
      const failure = realtimeFailureMessage(
        error,
        'runtime.realtimeConnectDetail',
      );
      this.debug('realtime.connect_failed', {
        epoch: call.epoch,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof QwenRealtimeError
          ? {
              code: error.code,
              kind: error.kind,
              status: error.status,
            }
          : {}),
      });
      this.log.write('error', {
        source: 'realtime',
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof QwenRealtimeError
          ? {
              code: error.code,
              kind: error.kind,
              status: error.status,
            }
          : {}),
      });
      if (this.active === context) {
        this.host.failCall(call.epoch, failure.message);
        if (failure.configuration) {
          this.host.setProviderReachability?.({
            state: 'unavailable',
            blocker: 'provider_config',
            message: failure.message,
          });
        }
        if (this.active === context) this.cleanupContext(context);
      }
      throw error;
    }
  }

  /** LiveCallHandlers.onStop （Host の通話停止ハンドラーから呼ばれる） */
  // 【補足】通話の停止。即座に切らず、ユーザーの最後の発話とモデルの応答が落ち着くまで待つ（graceful drain）。
  // - 既に停止中なら、既存の stopResolve に連鎖させて同じ結果を待つ Promise を返す（二重停止対策）。
  // - 戻り値の { error } は「最後の発話を確定できなかった/時間切れ」をデーモン経由で Host に伝える。
  // - 待機中は 100ms ごとに状態をポーリングし、gracefulStopDrainMs で打ち切る。
  stop(call: {
    epoch: number;
    callId: string;
  }): Promise<void | { error: string }> {
    const context = this.active;
    if (!context || context.epoch !== call.epoch) return Promise.resolve();
    if (context.stopping) {
      return new Promise((resolve) => {
        const previous = context.stopResolve;
        context.stopResolve = (outcome) => {
          previous?.(outcome);
          resolve(outcome);
        };
      });
    }
    context.stopping = true;
    this.clearProactiveCancellationGrace(context.activeProactiveDelivery);
    context.proactive?.dispose();
    context.proactive = undefined;
    this.host.clearOutput(context.epoch);
    this.host.setCallState(context.epoch, 'stopping');

    return new Promise((resolve) => {
      context.stopResolve = resolve;
      const finish = (outcome: void | { error: string }) => {
        if (this.active === context) this.finishStop(context, outcome);
      };
      // Commit any trailing speech so the provider transcribes it, then wait
      // for the in-flight response to settle — bounded by the drain budget.
      // The commit ack (onInputCommitted) clears speechInProgress, so the
      // drain settles deterministically instead of burning the full budget.
      //
      // 日本語
      // 末尾の発話を確定（commit）してプロバイダーに書き起こさせ、その後処理中の応答が落ち着くのを待つ
      // — 待ち時間はドレイン予算（drain budget）で上限を設ける。確定の応答（onInputCommitted）で
      // speechInProgress が解除されるので、予算を使い切らずに決定的に完了する。
      if (context.speechInProgress) {
        let committed = false;
        try {
          committed = context.realtime?.commitInputAudio() ?? false;
        } catch {
          committed = false;
        }
        if (!committed) {
          finish({
            error: liveMessage('runtime.finalInputCommit'),
          });
          return;
        }
      }
      if (!context.responseInFlight && !context.speechInProgress) {
        finish(undefined);
        return;
      }
      const timer = setTimeout(() => {
        finish({
          error: liveMessage('runtime.finalInputTimeout'),
        });
      }, this.gracefulStopDrainMs);
      timer.unref?.();
      context.injector.dispose();
      const poll = setInterval(() => {
        if (this.active !== context) {
          clearInterval(poll);
          clearTimeout(timer);
          return;
        }
        if (!context.responseInFlight && !context.speechInProgress) {
          clearInterval(poll);
          clearTimeout(timer);
          finish(undefined);
        }
      }, 100);
      poll.unref?.();
    });
  }

  /** LiveCallHandlers.onInputAudio （Host のマイク音声入力ハンドラーから呼ばれる） */
  // 【補足】マイク音声（PCM16）を Realtime へ送る。Proactive の画面/音声監視にも同じ音声を渡す。
  // 最初の音声を送った後に、保留していた映像フレーム（queuedVisualFrame）を送る
  // （Realtime 側は音声入力が始まる前の画像を受け付けないため【推測】）。
  pushAudio(call: { epoch: number; callId: string; pcm16: Buffer }): boolean {
    const context = this.active;
    if (!context || context.epoch !== call.epoch || context.stopping) {
      return true; // stale frames are dropped, not fatal （古い通話のフレームは捨てるだけで致命的ではない）
    }
    if (!context.realtime) return true; // still connecting （まだ接続中）
    try {
      // Propagate the provider's backpressure signal: a false return
      // means the socket buffer is over its cap and frames are being
      // dropped — the port source fails the call rather than letting VAD
      // and transcription run on a gappy utterance.
      //
      // 日本語
      // プロバイダーの背圧（backpressure）シグナルを伝える: false はソケットのバッファが上限を超えて
      // フレームが捨てられていることを意味する — VAD や書き起こしが途切れた発話で動くよりも、
      // ポート側（呼び出し元）で通話を失敗させる。
      const accepted = context.realtime.pushAudio(call.pcm16);
      if (!accepted) return false;
      context.proactive?.feedAudio(call.pcm16);
      context.inputAudioStarted = true;
      const queued = context.queuedVisualFrame;
      context.queuedVisualFrame = undefined;
      if (
        queued &&
        context.visualInput.mode === 'live-feed' &&
        context.visualInput.source === queued.source
      ) {
        this.forwardVisualFrame(context, queued.source, queued.image);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** LiveCallHandlers.onPlaybackStarted （Host がモデル音声の再生を開始した通知） */
  // 【補足】Injector のウィンドウを閉じ、Proactive 配信中なら「再生開始」を記録する。ミュート中は無視する。
  playbackStarted(call: { epoch: number }): void {
    const context = this.active;
    if (!context || context.epoch !== call.epoch || context.stopping) return;
    if (context.playbackSuppressed || this.host.isOutputMuted?.() === true) {
      this.debug('playback.started_ignored', {
        epoch: call.epoch,
        reason: 'output_muted',
      });
      return;
    }
    context.injector.notePlaybackStarted();
    const active = context.activeProactiveDelivery;
    if (active && !active.playbackStarted) {
      active.playbackStarted = true;
    }
    this.debug('playback.started', { epoch: call.epoch });
  }

  /** LiveCallHandlers.onPlaybackCompleted （Host がモデル音声の再生を終えた通知） */
  // 【補足】Proactive 配信の応答生成も終わっていれば、スケジューラに配信完了（acknowledgeDelivery）を伝える。
  playbackCompleted(call: { epoch: number }): void {
    const context = this.active;
    if (!context || context.epoch !== call.epoch || context.stopping) return;
    if (context.playbackSuppressed) {
      this.debug('playback.completed_ignored', {
        epoch: call.epoch,
        reason: 'output_muted',
      });
      return;
    }
    const active = context.activeProactiveDelivery;
    if (active?.playbackStarted && !active.playbackCompleted) {
      active.playbackCompleted = true;
      if (active.responseDone) {
        context.proactive?.acknowledgeDelivery(active.delivery);
        context.proactiveDeliveries.delete(active.delivery.deliveryId);
        context.activeProactiveDelivery = undefined;
      }
    }
    // A completed Proactive cycle may synchronously release the next FIFO
    // item, so settle its scheduler state before reopening the Injector.
    //
    // 日本語
    // Proactive サイクルが完了すると、Injector は同期的に次の FIFO 項目を送り出す可能性がある。
    // だから Injector を再び開く前に、スケジューラ側の状態を確定させておく。
    context.injector.notePlaybackCompleted();
    this.debug('playback.completed', { epoch: call.epoch });
  }

  /** LiveCallHandlers.onOutputMuted （ユーザーが出力音声をミュートした通知） */
  // 【補足】Proactive 応答の音声が既に出ていれば、配信済みとして抑止処理（suppressProactiveOutput）を行う。
  // まだ音声が無ければ単に再生状態を解除する（無音の応答を成功扱いにしないため）。
  outputMuted(call: { epoch: number }): void {
    const context = this.active;
    if (!context || context.epoch !== call.epoch || context.stopping) return;
    context.playbackSuppressed = true;
    const active = context.activeProactiveDelivery;
    if (
      active &&
      (active.audioProduced || active.audioForwarded || active.playbackStarted)
    ) {
      this.suppressProactiveOutput(context, active);
    } else {
      context.injector.noteOutputSuppressed();
    }
    this.debug('playback.suppressed', { epoch: call.epoch });
  }

  /** LiveCallHandlers.onInputImage （Host からのカメラ/画面の映像フレーム） */
  // 【補足】映像モードが 'live-feed' かつ送信元が一致するときだけ処理する。
  // Proactive の画面監視と記憶機能には常に渡し、Realtime へは接続済みかつ音声入力開始後のみ送る。
  // それ以前のフレームは最新 1 枚だけ queuedVisualFrame に保留する。
  pushImage(call: {
    epoch: number;
    callId: string;
    source: LiveVisualSource;
    image: string;
    displayId?: string;
  }): boolean {
    const context = this.active;
    if (!context || context.epoch !== call.epoch || context.stopping) {
      return true;
    }
    if (
      context.visualInput.mode !== 'live-feed' ||
      context.visualInput.source !== call.source
    ) {
      return true;
    }
    if (call.source === 'screen' && call.displayId)
      this.observeDisplay(context, call.displayId);
    context.proactive?.feedImage(call.image);
    context.memory?.feedImage(call.image, call.source);
    if (!context.realtime || !context.inputAudioStarted) {
      context.queuedVisualFrame = {
        source: call.source,
        image: call.image,
      };
      this.debug('visual.frame_queued', {
        epoch: call.epoch,
        source: call.source,
        reason: context.realtime ? 'audio_not_started' : 'realtime_connecting',
      });
      return true;
    }
    return this.forwardVisualFrame(context, call.source, call.image);
  }

  // 【補足】Host 側で映像入力の設定（送信元: カメラ/画面、モード、ディスプレイ）が変わったときに呼ばれる。
  // 変更があれば保留フレームを捨て、送信元/ディスプレイが変わったなら Proactive の映像状態もリセットする。
  setVisualSettings(call: {
    epoch: number;
    callId: string;
    visualInput: LiveVisualInput;
  }): void {
    const context = this.active;
    if (!context || context.epoch !== call.epoch || context.stopping) return;
    const sourceChanged =
      context.visualInput.source !== call.visualInput.source;
    const displayChanged =
      (context.visualInput.screenDisplayId ?? 'primary').toLowerCase() !==
      (call.visualInput.screenDisplayId ?? 'primary').toLowerCase();
    if (
      sourceChanged ||
      displayChanged ||
      context.visualInput.mode !== call.visualInput.mode
    ) {
      context.queuedVisualFrame = undefined;
    }
    context.visualInput = { ...call.visualInput };
    if (sourceChanged || displayChanged) {
      context.observedDisplayId = undefined;
      context.proactive?.resetVisualSource();
    }
    if (sourceChanged) context.memory?.setVisualSource(call.visualInput.source);
    this.debug('visual.settings', {
      epoch: call.epoch,
      source: call.visualInput.source,
      mode: call.visualInput.mode,
      screenDisplayId: call.visualInput.screenDisplayId ?? 'primary',
    });
    if (context.realtime) this.sendVisualSettings(context);
  }

  // 【補足】デーモン終了時に呼ばれる。通話を閉じ、すべてのバックエンドイベント受信ループを中断する。
  dispose(): void {
    this.disposed = true;
    this.closeActive();
    for (const abort of this.backendPumps.values()) abort.abort();
    this.backendPumps.clear();
    this.subagents.dispose();
    this.joinedTasks.clear();
  }

  // 【補足】Host の UI に表示する「サブエージェント（バックエンドタスク/Proactive タスク）」一覧のスナップショット。
  getSubagentsSnapshot(): SubagentsSnapshot {
    return this.withPendingPermissions(this.subagents.snapshot());
  }

  private withPendingPermissions(
    snapshot: SubagentsSnapshot,
  ): SubagentsSnapshot {
    return {
      ...snapshot,
      pendingUnassignedPermissions: this.broker.pendingUserRequests.filter(
        (pending) => !this.permissionTaskId(pending),
      ).length,
    };
  }

  // 【補足】Host の UI からのサブエージェント操作（一覧取得 list / 権限応答 permission / 停止 stop）を処理する。
  // 例外は 'action_failed' エラー結果に変換し、UI 側へ例外を伝播させない。
  async handleSubagentsRequest(
    request: SubagentsControlRequest,
  ): Promise<SubagentsControlResult> {
    let result: SubagentsControlResult;
    try {
      result = await this.dispatchSubagentsRequest(request);
    } catch {
      result = { type: 'error', code: 'action_failed' };
    }
    this.debug('subagents.control', {
      action: request.action,
      ...('taskId' in request ? { taskId: request.taskId } : {}),
      ...('requestHandle' in request
        ? { requestHandle: request.requestHandle }
        : {}),
      ...(result.type === 'outcome' ? { outcome: result.outcome } : {}),
      ...(result.type === 'error' ? { code: result.code } : {}),
    });
    return result;
  }

  // 【補足】操作種別ごとの実処理。
  // - list: ページ単位の一覧に、各タスクの停止可否と保留中の権限確認（最大 8 件）を付けて返す。
  // - permission: ハンドルを解決し、選択肢として有効な判断かを確認してから応答する。
  //   同じ要求の二重クリックは進行中の Promise を共有し、逆の判断は拒否する。
  // - それ以外（stop）: 同じタスクの停止要求は進行中の Promise を共有する。
  private async dispatchSubagentsRequest(
    request: SubagentsControlRequest,
  ): Promise<SubagentsControlResult> {
    if (this.disposed) return { type: 'error', code: 'unavailable' };
    if (request.action === 'list') {
      const page = this.subagents.page(request.offset, request.selectedId);
      page.snapshot = this.withPendingPermissions(page.snapshot);
      page.snapshot.tasks = page.snapshot.tasks.map((task) =>
        this.decorateSubagent(task),
      );
      if (page.selected) {
        page.selected = this.decorateSubagent(page.selected);
        const permissions = this.broker.pendingUserRequests.filter(
          (pending) => this.permissionTaskId(pending) === page.selected!.id,
        );
        page.selected.permissions = permissions
          .slice(0, 8)
          .map((pending) => this.permissionView(pending));
        page.selected.permissionsOmitted = Math.max(0, permissions.length - 8);
      }
      const unassigned = this.broker.pendingUserRequests.filter(
        (pending) => !this.permissionTaskId(pending),
      );
      page.unassignedPermissions = unassigned
        .slice(0, 8)
        .map((pending) => this.permissionView(pending));
      page.unassignedPermissionsOmitted = Math.max(0, unassigned.length - 8);
      return { type: 'page', page };
    }
    if (request.action === 'permission') {
      const pending = this.broker.resolveHandle(request.requestHandle);
      if (
        !pending ||
        !this.broker.pendingUserRequests.includes(pending) ||
        !this.permissionView(pending).choices.some(
          (choice) => choice.decision === request.decision,
        )
      )
        return { type: 'error', code: 'permission_unavailable' };
      const existing = this.permissionOperations.get(request.requestHandle);
      if (existing)
        return existing.decision === request.decision
          ? existing.promise
          : { type: 'error', code: 'permission_unavailable' };
      const operation = this.respondSubagentPermission(
        pending,
        request.decision,
      );
      this.permissionOperations.set(request.requestHandle, {
        decision: request.decision,
        promise: operation,
      });
      try {
        return await operation;
      } finally {
        this.permissionOperations.delete(request.requestHandle);
      }
    }
    const existing = this.stopOperations.get(request.taskId);
    if (existing) return existing;
    const operation = this.stopSubagent(request.taskId);
    this.stopOperations.set(request.taskId, operation);
    try {
      return await operation;
    } finally {
      this.stopOperations.delete(request.taskId);
    }
  }

  // 【補足】タスクに「停止できるか（canStop）」と、できない理由（stopReason）を付与する。
  // 理由の優先順: 終了済み(ended) > 停止処理中(stopping) > 追跡外(untracked) > 停止非対応(unsupported)。
  // harness:〜 はバックエンドのジョブ、proactive:〜 は Proactive タスクを表す ID。
  private decorateSubagent(task: SubagentTask): SubagentTask {
    const ended = ['completed', 'failed', 'cancelled'].includes(task.status);
    const stopping = this.requestedStops.has(task.id);
    const job =
      task.kind === 'harness'
        ? this.handles.resolveJob(task.id.slice('harness:'.length))
        : undefined;
    const tracked =
      task.kind === 'harness'
        ? Boolean(
            job?.jobRef &&
              ['accepted', 'running'].includes(job.state) &&
              this.handles.resolveSession(job.sessionHandle),
          )
        : Boolean(
            this.active?.proactive
              ?.listTasks()
              .some((candidate) => `proactive:${candidate.taskId}` === task.id),
          );
    const supported =
      task.kind === 'proactive' ||
      Boolean(job && this.adaptorFor(job.backend).cancelJob);
    const stopReason = ended
      ? 'ended'
      : stopping
        ? 'stopping'
        : !tracked
          ? 'untracked'
          : !supported
            ? 'unsupported'
            : undefined;
    return {
      ...task,
      canStop: stopReason === undefined,
      ...(stopReason ? { stopReason } : {}),
    };
  }

  // 【補足】UI から要求されたタスク停止の実処理。
  // 1. ジョブ状態から「停止不可」「終了済み」を先に判定する。
  // 2. Proactive タスクならスケジューラでキャンセルし、制御メッセージ（control receipt）をモデル向けに積む。
  // 3. バックエンドのジョブなら adaptor.cancelJob() を呼ぶ。結果:
  //    - 'not_found': バックエンドに無い（既に終わった可能性）
  //    - 'stopped': バックエンドがキャンセルを確定した
  //    - それ以外: 受け付けたが終了確認待ち（後でバックエンドの終了イベントが finishRequestedStop() を呼ぶ）
  // requestedStops は「停止要求中」の印で、UI に 'stopping' と表示するために使う。
  // 【補足】cancelJob.call(adaptor, …) は Function.prototype.call で this を明示している
  // （メソッドを変数に取り出すと this が外れるため。Java には無い JavaScript 特有の注意点）。
  private async stopSubagent(taskId: string): Promise<SubagentsControlResult> {
    const task = this.subagents.get(taskId);
    const job = taskId.startsWith('harness:')
      ? this.handles.resolveJob(taskId.slice('harness:'.length))
      : undefined;
    if (job && ['interrupted'].includes(job.state))
      return { type: 'error', code: 'not_stoppable' };
    if (job && !['accepted', 'running'].includes(job.state))
      return { type: 'outcome', outcome: 'already_ended', taskId };
    if (!task) return { type: 'error', code: 'not_found' };
    const view = this.decorateSubagent(task);
    if (view.stopReason === 'ended')
      return { type: 'outcome', outcome: 'already_ended', taskId };
    if (view.stopReason === 'stopping')
      return { type: 'outcome', outcome: 'stopping', taskId };
    if (!view.canStop) return { type: 'error', code: 'not_stoppable' };
    if (task.kind === 'proactive') {
      const cancelled = this.active?.proactive?.cancelTaskById(
        taskId.slice('proactive:'.length),
      );
      if (!cancelled || cancelled.status !== 'cancelled')
        return { type: 'error', code: 'not_stoppable' };
      this.queueControlReceipt(
        taskId,
        'Stop requested; task cancelled and cleanup completed.',
      );
      return { type: 'outcome', outcome: 'stopped', taskId };
    }
    if (!job?.jobRef) return { type: 'error', code: 'not_stoppable' };
    const cancelJob = this.adaptorFor(job.backend).cancelJob;
    if (!cancelJob) return { type: 'error', code: 'not_stoppable' };
    const stop = { accepted: false, terminal: undefined as string | undefined };
    this.requestedStops.set(taskId, stop);
    this.subagents.touch();
    try {
      const result = await cancelJob.call(
        this.adaptorFor(job.backend),
        job.backend,
        job.jobRef,
      );
      if (result === 'not_found') {
        this.requestedStops.delete(taskId);
        this.subagents.touch();
        if (stop.terminal) this.queueControlReceipt(taskId, stop.terminal);
        return stop.terminal
          ? job.state === 'interrupted'
            ? { type: 'error', code: 'not_stoppable' }
            : { type: 'outcome', outcome: 'already_ended', taskId }
          : { type: 'error', code: 'not_found' };
      }
      stop.accepted = true;
      this.queueControlReceipt(
        taskId,
        'Stop requested. Awaiting backend terminal confirmation.',
      );
      if (result === 'stopped' && !stop.terminal) {
        job.state = 'cancelled';
        this.subagents.result(taskId, 'cancelled', 'cancelled');
        stop.terminal = 'Backend confirmed cancellation.';
      }
      if (stop.terminal) this.finishRequestedStop(taskId, stop.terminal);
      else this.subagents.update(taskId, {});
      if (job.state === 'interrupted')
        return { type: 'error', code: 'not_stoppable' };
      return {
        type: 'outcome',
        outcome: stop.terminal
          ? job.state === 'cancelled'
            ? 'stopped'
            : 'already_ended'
          : 'stopping',
        taskId,
      };
    } catch {
      this.requestedStops.delete(taskId);
      this.subagents.touch();
      if (stop.terminal) {
        this.queueControlReceipt(taskId, stop.terminal);
        return { type: 'error', code: 'action_failed' };
      }
      this.queueControlReceipt(
        taskId,
        'The stop request could not be confirmed; the task may still be running.',
      );
      return { type: 'error', code: 'action_failed' };
    }
  }

  // 【補足】権限確認がどのタスク（harness:ジョブハンドル）に属するかを求める。UI の一覧に表示中でなければ undefined。
  private permissionTaskId(pending: PendingPermission): string | undefined {
    const job = pending.jobRef
      ? this.handles.jobByRef(pending.backend, pending.jobRef)
      : undefined;
    const taskId =
      job && job.sessionHandle === pending.sessionHandle
        ? `harness:${job.jobHandle}`
        : undefined;
    return taskId && this.subagents.get(taskId) ? taskId : undefined;
  }

  // 【補足】権限確認を UI 表示用の形に変換する。制御文字（ANSI エスケープ等）を除去し、長さを制限する。
  // 選択肢は「許可/拒否」それぞれで最も権限昇格の少ない（least escalating）オプションを選ぶ。
  // タイトルが切り詰められた場合は、ユーザーが全文を見ずに許可してしまわないよう「許可」を出さない。
  private permissionView(pending: PendingPermission): SubagentPermission {
    const title = stripControlSequences(pending.title);
    const titleTruncated = title.length > 4096;
    const choices: SubagentPermission['choices'] = [];
    for (const decision of ['allow', 'deny'] as const) {
      if (decision === 'allow' && titleTruncated) continue;
      const option = pickLeastEscalating(
        pending.options,
        decision === 'allow' ? 'proceed' : 'reject',
      );
      if (option)
        choices.push({
          decision,
          ...(option.escalation ? { scope: option.escalation } : {}),
        });
    }
    return {
      requestHandle: pending.requestHandle,
      backend: stripControlSequences(pending.backend.adaptor).slice(0, 256),
      sessionId: pending.sessionHandle.slice(0, 256),
      title: title.slice(0, 4096),
      ...(titleTruncated ? { titleTruncated: true } : {}),
      choices,
    };
  }

  // 【補足】UI で選ばれた権限の判断をバックエンドへ届け、音声会話側のキューから同じ確認依頼を取り消し、
  // 「ユーザーが許可/拒否した」ことをモデルに伝える制御メッセージを積む。
  private async respondSubagentPermission(
    pending: PendingPermission,
    decision: 'allow' | 'deny',
  ): Promise<SubagentsControlResult> {
    try {
      const outcome = await this.broker.respond(
        pending.requestHandle,
        decision,
      );
      this.subagents.touch();
      if (outcome !== 'delivered')
        return { type: 'error', code: 'permission_unavailable' };
      const taskId = this.permissionTaskId(pending);
      if (taskId)
        this.subagents.update(taskId, { status: 'running', activity: '' });
      this.active?.injector.retractPermission(
        this.scopedPermissionId(pending.backend, pending.requestId),
      );
      this.queueControlReceipt(
        taskId ?? pending.requestHandle,
        `Permission ${pending.requestHandle} ${decision === 'allow' ? 'allowed' : 'denied'} by the user.`,
      );
      return {
        type: 'outcome',
        outcome: decision === 'allow' ? 'allowed' : 'denied',
        requestHandle: pending.requestHandle,
      };
    } catch {
      return { type: 'error', code: 'action_failed' };
    }
  }

  // 【補足】UI 操作の結果をモデルに伝える制御メッセージ（[SUBAGENT_CONTROL …]）を登録する。
  // 通話中なら即座に Injector に積み、通話外なら controlReceipts に残して次の通話開始時に積む
  // （enqueueControlReceipts）。Injector が配信したら onInjected で controlReceipts から削除される。
  private queueControlReceipt(taskId: string, text: string): void {
    const id = `control_${++this.controlReceiptSeq}`;
    const receipt = `[SUBAGENT_CONTROL ${taskId}] ${text}`;
    this.controlReceipts.set(id, receipt);
    const context = this.active;
    if (context && !context.stopping && context.realtime)
      context.injector.enqueue({
        kind: 'control',
        controlId: id,
        context: receipt,
      });
  }

  private enqueueControlReceipts(context: CallContext): void {
    for (const [controlId, text] of this.controlReceipts)
      context.injector.enqueue({ kind: 'control', controlId, context: text });
  }

  // 【補足】停止要求中のタスクに終了が確定したとき呼ばれる。cancelJob の受け付け前なら記録だけして、
  // stopSubagent() 側で結果を報告させる（二重報告を防ぐ）。
  private finishRequestedStop(taskId: string, terminal: string): void {
    const stop = this.requestedStops.get(taskId);
    if (!stop) return;
    stop.terminal = terminal;
    if (!stop.accepted) return;
    this.requestedStops.delete(taskId);
    this.queueControlReceipt(taskId, terminal);
  }

  // 【補足】バックエンドのジョブ状態を UI のサブエージェント一覧（ledger）に反映する。
  // ジョブ自体が終端状態なら、渡された status よりジョブの状態を優先する。
  private observeJob(job: JobRecord, status: SubagentStatus): void {
    if (job.state === 'done') status = 'completed';
    if (
      job.state === 'failed' ||
      job.state === 'cancelled' ||
      job.state === 'interrupted'
    )
      status = job.state;
    this.debug('subagents.job_state', {
      sessionHandle: job.sessionHandle,
      jobHandle: job.jobHandle,
      kind: 'harness',
      status,
    });
    this.subagents.upsert({
      id: `harness:${job.jobHandle}`,
      kind: 'harness',
      title: firstSentence(job.task, 180),
      request: job.task,
      status,
      createdAt: job.createdAt,
      updatedAt: Date.now(),
      backend: job.backend.adaptor,
      sessionId: job.sessionHandle,
    });
  }

  // 【補足】バックエンドセッションがアイドルになったのに終了報告の無いジョブを 'interrupted'（結果不明）にする。
  private reconcileSubagentSession(sessionHandle: string): void {
    for (const job of this.handles.reconcileIdleSession(sessionHandle)) {
      this.subagents.update(`harness:${job.jobHandle}`, {
        status: 'interrupted',
        activity: liveMessage('subagents.outcomeUnknown'),
      });
      this.finishRequestedStop(
        `harness:${job.jobHandle}`,
        'Task tracking ended without terminal confirmation; the task may still be running.',
      );
    }
  }

  // 【補足】Proactive タスクの状態変化（スケジューラの onTaskChanged から呼ばれる）を UI 一覧に反映する。
  // statuses は Proactive の状態 → UI の表示状態の対応表（Record<K, V> は Java の Map<K, V> 相当の型）。
  private observeProactive(
    context: CallContext,
    task: ProactiveTask,
    notification?: 'queued' | 'speaking' | 'delivered',
  ): void {
    const statuses: Record<ProactiveTask['status'], SubagentStatus> = {
      provisioning: 'starting',
      running: 'monitoring',
      delivering: 'delivering',
      completed: 'completed',
      cancelled: 'cancelled',
      failed: 'failed',
    };
    const id = `proactive:${task.taskId}`;
    this.subagents.upsert({
      id,
      kind: 'proactive',
      title: task.title,
      status: statuses[task.status],
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      request:
        task.taskType === 'perception_monitor'
          ? task.taskDescription
          : task.reminderText,
      source:
        task.taskType === 'time_reminder'
          ? 'timer'
          : task.modalities
              .map((modality) =>
                modality === 'vision' ? context.visualInput.source : 'audio',
              )
              .join(', '),
      activity:
        task.status === 'cancelled' && context.stopping
          ? liveMessage('subagents.callEnded')
          : (task.error ?? task.lastSummary ?? ''),
      ...(task.lastSummary ? { output: task.lastSummary } : {}),
      triggerCount: task.triggerCount,
      pendingNotifications: task.pendingDeliveryCount ?? 0,
      notification,
      ...(task.taskType === 'time_reminder' && task.remainingSec !== undefined
        ? { remainingSec: task.remainingSec }
        : {}),
    });
    if (task.lastSummary || task.error)
      this.subagents.update(
        id,
        {},
        {
          kind: task.error ? 'status' : 'observation',
          text: task.error ?? task.lastSummary!,
        },
      );
  }

  // 【補足】記憶（memory）機能の設定変更を通話に反映する。無効化されたら切り離し、有効なら接続し、
  // Realtime 接続済みならシステム指示とツール定義を送り直す。デーモンの設定変更時にも呼ばれる。
  syncMemorySettings(): void {
    const service = this.options.memory;
    const context = this.active;
    if (!service || !context) return;
    if (!service.settings.enabled) this.detachMemory(context);
    else if (!context.memory && !context.stopping) this.attachMemory(context);
    context.memory?.setObserverEnabled(service.settings.observer.enabled);
    if (context.realtime) {
      this.publishMemoryInstructions(context);
      if (!context.stopping) context.memory?.startObserver();
    }
  }

  // 【補足】Realtime モデルに渡すシステム指示（system prompt）を組み立てる。
  // 記憶機能が有効なら、記憶用の指示と、記憶から作ったプロンプトブロックを連結する。
  private instructions(context: CallContext): string {
    const base = buildLiveInstructions(
      context.visualInput,
      undefined,
      this.options.proactive?.enabled === true,
    );
    return context.memory
      ? [
          base,
          MEMORY_SYSTEM_PROMPT,
          'For omnibio and omniretrieve, follow their tool-specific timing: call before answering without surrounding text, instead of the ordinary orchestration pre-tool acknowledgement.',
          context.memory.promptBlocks(),
        ].join('\n\n')
      : base;
  }

  // 【補足】Realtime モデルに公開するツール定義の一覧（記憶機能が有効なら記憶ツールを追加）。
  private sessionTools(context: CallContext) {
    const tools = buildLiveSessionTools(
      this.options.proactive?.enabled === true,
    );
    return context.memory ? [...tools, ...MEMORY_TOOLS] : tools;
  }

  // 【補足】通話中に指示とツール定義を Realtime セッションへ再送する（session.update 相当【推測】）。
  private publishMemoryInstructions(context: CallContext): void {
    if (this.active !== context || !context.realtime) return;
    context.realtime.configure({
      instructions: this.instructions(context),
      tools: this.sessionTools(context),
    });
  }

  // 【補足】記憶セッションを接続する。maxPromptChars は「指示全体の上限 − 基本指示 − 記憶用指示 − 余裕 1000 文字」で、
  // 記憶ブロックが Realtime の指示の文字数上限を超えないようにするための予算。
  // MemoryDialogueCollector は会話の発言を集めて記憶へ記録する。
  private attachMemory(context: CallContext): void {
    if (!this.options.memory || context.memory) return;
    const memory = this.options.memory.attach({
      sessionId: context.callId,
      maxPromptChars:
        MAX_REALTIME_INSTRUCTIONS_CHARS -
        buildLiveInstructions(
          context.visualInput,
          undefined,
          this.options.proactive?.enabled === true,
        ).length -
        MEMORY_SYSTEM_PROMPT.length -
        1_000,
      visualSource: context.visualInput.source,
      captureVision: async () => {
        const source = context.visualInput.source;
        const image = await this.captureObserverVision(context);
        return image ? { image, source } : undefined;
      },
    });
    if (!memory) return;
    context.memory = memory;
    context.memoryDialogue = new MemoryDialogueCollector({
      recordUser: (text) => memory.recordUser(text),
      recordAssistant: (text, options) => memory.recordAssistant(text, options),
    });
  }

  // 【補足】記憶セッションを切り離す。切る前に Realtime 側に溜まった会話記録を吐き出させる（flushDialogue）。
  private detachMemory(context: CallContext): void {
    if (context.memory) context.realtime?.flushDialogue?.();
    context.memoryDialogue?.close();
    context.memoryDialogue = undefined;
    if (context.memory) this.options.memory?.finish(context.memory);
    context.memory = undefined;
  }

  // -- realtime callbacks ---------------------------------------------------
  // -- Realtime セッションからのイベントを受け取るコールバック群 --

  // 【補足】openRealtime() に渡すイベントハンドラー一式を作る。各ハンドラーは context をクロージャで捕まえる。
  // current() は「このコールバックがまだ現在の通話のものか」を判定するガード。通話が切り替わった後に
  // 古い接続から遅れて届いたイベントで、新しい通話の状態を壊さないために全ハンドラーの先頭で使う。
  // 主なイベント:
  // - onSpeechStarted: ユーザーが話し始めた（バージイン処理、Proactive 配信の中断）
  // - onInputCommitted / onInputTranscriptDone: ユーザー発話の確定と書き起こし
  // - onOutputAudioDelta: モデル音声の断片 → Host へ転送
  // - onResponseCreated / onResponseDone: 応答の開始・終了（authority = 応答の発生源）
  // - onFunctionCall: モデルのツール呼び出し → dispatchTool()
  // - onError / onClose: 致命的エラーや切断時に通話を失敗させる
  private callbacksFor(context: CallContext) {
    const current = (session?: QwenRealtimeSession): boolean =>
      this.active === context &&
      (context.realtime === undefined || session === undefined
        ? true
        : context.realtime === session);

    return {
      onDialogue: (event: {
        inputItemId: string;
        role: 'user' | 'assistant';
        text: string;
        source?: 'normal' | 'filler';
        interrupted?: boolean;
      }) => {
        if (current()) context.memoryDialogue?.accept(event);
      },
      onReady: () => {
        if (!current()) return;
        this.debug('realtime.ready', { epoch: context.epoch });
        this.log.write('session.start', { phase: 'realtime_ready' });
      },
      onProtocolDebug: (details: Record<string, unknown>) => {
        if (current()) this.debug('realtime.protocol', details);
      },
      // 【補足】ユーザーが話し始めたら、修復待ちを破棄し、再生中/生成中の応答があれば出力を消す（バージイン）。
      // Proactive 配信中なら「ユーザーが割り込んだ」として記録し、必要なら配信を後回しにする。
      onSpeechStarted: () => {
        if (!current()) return;
        context.speechInProgress = true;
        context.pendingProactiveRepair = undefined;
        context.proactiveRepairAwaitingResponse = undefined;
        const activeProactive = context.activeProactiveDelivery;
        const interruptedProactive =
          activeProactive?.delivery ?? context.pendingProactiveDelivery;
        if (interruptedProactive) {
          context.userInterruptedProactiveDeliveries.add(
            interruptedProactive.deliveryId,
          );
        }
        const outputWasPlaying = context.injector.noteSpeechStarted();
        if (context.proactiveRepairReceiptPending) {
          context.proactiveRepairReceiptPending = false;
          context.responseInFlight = false;
          context.injector.noteResponseDone();
        }
        if (context.responseInFlight || outputWasPlaying) {
          context.playbackSuppressed = true;
          this.host.clearOutput(context.epoch);
          this.host.setCaption(context.epoch, '');
          this.host.setStatusText(context.epoch);
          context.injector.noteOutputCleared();
          this.log.write('playback.cleared', {
            reason: 'speech_started',
          });
        }
        if (
          activeProactive &&
          (activeProactive.responseDone ||
            activeProactive.cancellationGraceTimer !== undefined) &&
          !activeProactive.playbackCompleted
        ) {
          this.deferInterruptedProactiveDelivery(
            context,
            activeProactive.delivery,
          );
        }
        this.enqueuePendingPermissions(context);
        this.log.write('vad.speech_started', {});
      },
      onSpeechStopped: () => {
        if (!current()) return;
        this.log.write('vad.speech_stopped', {});
      },
      // The provider's input-commit ack: the utterance is out of the buffer,
      // so speech is no longer "in progress" for the stop drain / injector.
      // Once stopping, pushAudio drops frames, so this ack (or the transcript
      // final below) is the only remaining clearer.
      //
      // 日本語
      // プロバイダーからの入力確定の応答: 発話はバッファから出たので、停止ドレインや Injector にとって
      // 発話は「進行中」ではなくなる。停止処理中は pushAudio がフレームを捨てるので、
      // この応答（または下の書き起こし完了）が speechInProgress を解除する唯一の手段になる。
      onInputCommitted: (event: {
        responsePending: boolean;
        itemId?: string;
      }) => {
        if (!current()) return;
        if (event.itemId) context.memoryDialogue?.beginInput(event.itemId);
        context.speechInProgress = false;
        context.injector.noteInputCommitted(event.responsePending);
        this.log.write('vad.speech_stopped', { phase: 'input_committed' });
      },
      onInputTranscriptDone: (event: { itemId?: string; text: string }) => {
        if (!current()) return;
        context.speechInProgress = false;
        this.host.setTranscript?.(context.epoch, event.text);
        this.log.write('transcript.user', { text: event.text });
        if (event.itemId) {
          context.loggedInputTranscripts.set(event.itemId, event.text);
        }
      },
      onOutputTextDelta: (event: { text: string; source: string }) => {
        if (!current()) return;
        context.caption = `${context.caption}${event.text}`;
        this.host.setCaption(context.epoch, context.caption);
      },
      onOutputTextDone: (event: { responseId: string; text: string }) => {
        if (!current()) return;
        context.caption = '';
        this.log.write('transcript.assistant', { text: event.text });
        context.loggedResponseTranscripts.set(event.responseId, event.text);
      },
      onOutputAudioDelta: (event: {
        responseId: string;
        audio: Uint8Array;
      }) => {
        if (!current()) return;
        const proactive =
          context.activeProactiveDelivery?.responseId === event.responseId
            ? context.activeProactiveDelivery
            : undefined;
        if (proactive) proactive.audioProduced = true;
        if (this.host.isOutputMuted?.() === true) {
          context.playbackSuppressed = true;
          if (proactive) this.suppressProactiveOutput(context, proactive);
          else context.injector.noteOutputSuppressed();
          return;
        }
        const forwarded = this.host.sendOutputAudio(context.epoch, event.audio);
        if (!forwarded) return;
        context.playbackSuppressed = false;
        if (proactive) proactive.audioForwarded = true;
        // Mark playback optimistically until the Host's playback receipt
        // arrives, so an early backend event cannot interrupt queued audio.
        //
        // 日本語
        // Host から再生通知が届くまで、楽観的に「再生中」とみなしておく。そうしないと、
        // 早く届いたバックエンドのイベントが再生待ちの音声に割り込んでしまう。
        context.injector.notePlaybackStarted();
      },
      // 【補足】応答の生成開始。authority（発生源）ごとの処理:
      // - 'direct': ユーザーの発話への応答 → 直前の Proactive タスクをこの応答に関連付ける
      // - 'proactive_repair': 修復依頼への応答 → 修復対象のタスクを関連付ける
      // - 'proactive': Proactive 配信 → 無効化済みならキャンセル、そうでなければ activeProactiveDelivery を作る
      // 猶予期間中のキャンセル済み Proactive があり、別の応答が始まったら、その Proactive は失敗扱いにする。
      onResponseCreated: (event: {
        responseId: string;
        authority: RealtimeResponseAuthority;
        inputItemId?: string;
      }) => {
        if (!current()) return;
        let cancelledInvalidatedProactive = false;
        context.responseInFlight = true;
        context.injector.noteResponseCreated(event.authority);
        context.responseAuthorities.set(event.responseId, event.authority);
        const cancelledProactive = context.activeProactiveDelivery;
        if (
          cancelledProactive?.cancellationGraceTimer !== undefined &&
          cancelledProactive.responseId !== event.responseId
        ) {
          this.failProactiveResponse(
            context,
            cancelledProactive.delivery,
            'Foreground Realtime cancelled a Proactive event.',
          );
        }
        if (
          event.authority === 'tool_continuation' &&
          context.proactiveRepairReceiptPending
        ) {
          context.proactiveRepairReceiptPending = false;
        }
        if (event.authority === 'direct' && event.inputItemId) {
          const adjacentTask = context.recentProactiveTask;
          context.recentProactiveTask = undefined;
          if (adjacentTask) {
            context.proactiveTaskContextByResponse.set(
              event.responseId,
              adjacentTask,
            );
          }
        } else if (event.authority === 'proactive_repair') {
          const repair = context.proactiveRepairAwaitingResponse;
          context.proactiveRepairAwaitingResponse = undefined;
          if (repair?.adjacentTask) {
            context.proactiveTaskContextByResponse.set(
              event.responseId,
              repair.adjacentTask,
            );
          }
        }
        if (event.authority === 'proactive') {
          const delivery = context.pendingProactiveDelivery;
          context.pendingProactiveDelivery = undefined;
          if (
            delivery &&
            context.invalidatedProactiveDeliveries.has(delivery.deliveryId)
          ) {
            context.invalidatedProactiveDeliveries.delete(delivery.deliveryId);
            context.proactiveDeliveries.delete(delivery.deliveryId);
            context.injector.abortProactive(delivery.deliveryId);
            cancelledInvalidatedProactive = true;
            context.realtime?.cancelResponse();
            context.playbackSuppressed = true;
            this.host.clearOutput(context.epoch);
            context.injector.noteOutputCleared();
          } else if (delivery) {
            context.activeProactiveDelivery = {
              delivery,
              responseId: event.responseId,
              playbackStarted: false,
              playbackCompleted: false,
              audioProduced: false,
              audioForwarded: false,
              outputSuppressed: false,
              responseDone: false,
            };
            // Match the source Proactive runtime: response.created is the
            // bounded-delivery boundary. Waiting for a Host playback-start
            // receipt here could wedge the FIFO forever if that receipt is
            // lost.
            //
            // 日本語
            // 元の Proactive ランタイムに合わせる: response.created が「上限付き配信」の境界。
            // ここで Host の再生開始通知を待つと、その通知が失われたときに FIFO が永久に詰まりかねない。
            context.proactive?.announcementStarted(delivery);
          }
        }
        // During the stop drain the call state must stay 'stopping' — a
        // 'speaking' flip here would strand the coordinator (its finish/fail
        // paths early-return unless the call is still 'stopping').
        // cancelResponse() may synchronously deliver response.done. Do not
        // overwrite the listening state restored by that nested callback.
        //
        // 日本語
        // 停止ドレイン中は通話状態を 'stopping' のままにしなければならない — ここで 'speaking' に変えると
        // コーディネーターが立ち往生する（その finish/fail の経路は、通話がまだ 'stopping' でないと早期 return するため）。
        // cancelResponse() は同期的に response.done を届けることがある。そのネストしたコールバックで
        // 戻された 'listening' 状態を上書きしてはいけない。
        if (
          !context.stopping &&
          !cancelledInvalidatedProactive &&
          event.authority !== 'proactive_repair'
        ) {
          this.host.setCallState(context.epoch, 'speaking');
        }
        this.log.write('response.created', {
          responseId: event.responseId,
          authority: event.authority,
        });
      },
      // 【補足】応答の終了。処理の流れ:
      //   1. 失敗した応答に属する実行中ツール呼び出しに印を付ける（結果を返しても無意味なため）。
      //   2. Host への音声ストリームを閉じる。
      //   3. Proactive 修復が必要か判定し、必要なら修復を依頼する（requestProactiveRepair）。
      //   4. Proactive 応答なら配信の成否を確定する（settleProactiveResponse）。
      //   5. Injector に応答終了を伝え、応答 ID ごとの追跡情報を削除し、Host を 'listening' に戻す。
      //   6. ユーザーへの直接応答の後は、未回答の権限確認があれば再通知を予約する。
      onResponseDone: (event: RealtimeResponseDoneEvent) => {
        if (!current()) return;
        if (event.status === 'failed') {
          for (const call of context.pendingToolCalls.values()) {
            if (call.responseId === event.responseId) {
              call.responseFailed = true;
            }
          }
        }
        // Some provider terminal paths omit response.audio.done. Closing the
        // stream here is an idempotent fallback; Host playback may still drain
        // afterwards before the completion barrier opens.
        //
        // 日本語
        // プロバイダーの終了経路によっては response.audio.done が省略される。ここでストリームを閉じるのは
        // 冪等（idempotent: 何度呼んでも同じ結果）なフォールバック。完了の障壁が開く前に、
        // Host 側の再生がこの後もまだ残りを流し続けることはあり得る。
        this.host.finishOutputAudio(context.epoch);
        context.caption = '';
        const authority =
          context.responseAuthorities.get(event.responseId) ?? event.authority;
        const awaitingRepairReceipt =
          authority === 'proactive_repair' &&
          context.proactiveRepairReceiptPending;
        context.responseInFlight = awaitingRepairReceipt;
        const repair = this.proactiveRepairForResponse(
          context,
          event,
          authority,
        );
        if (repair) {
          this.requestProactiveRepair(context, repair);
        } else if (
          authority === 'tool_continuation' &&
          context.proactiveMutationResponses.has(event.responseId)
        ) {
          context.pendingProactiveRepair = undefined;
        }
        let completeProactiveCycle = true;
        if (authority === 'proactive') {
          completeProactiveCycle = this.settleProactiveResponse(context, event);
        }
        this.restoreAdjacentTaskAfterIncompleteTurn(context, event);
        if (!awaitingRepairReceipt) {
          context.injector.noteResponseDone(
            completeProactiveCycle ? authority : undefined,
          );
        }
        context.responseAuthorities.delete(event.responseId);
        context.proactiveTaskContextByResponse.delete(event.responseId);
        context.proactiveMutationResponses.delete(event.responseId);
        context.proactiveCommittedMutationResponses.delete(event.responseId);
        context.directAssistantTranscripts.delete(event.responseId);
        if (!repair) this.retryPendingProactiveRepair(context);
        if (!context.stopping && !awaitingRepairReceipt) {
          this.host.setCallState(context.epoch, 'listening');
        }
        this.log.write('response.done', {
          responseId: event.responseId,
          status: event.status,
          authority,
        });
        context.loggedResponseTranscripts.delete(event.responseId);
        if (event.inputItemId) {
          context.loggedInputTranscripts.delete(event.inputItemId);
        }
        if (authority === 'direct') {
          this.schedulePermissionReminder(context);
        }
      },
      // 【補足】Realtime 側がバージイン（ユーザーの割り込み）で応答を打ち切った通知。
      // ユーザーがまだ話していなければ（onSpeechStarted で処理済みでなければ）ここで出力を消す。
      onBargeIn: (event: { responseId: string }) => {
        if (!current()) return;
        if (context.activeProactiveDelivery?.responseId === event.responseId) {
          context.userInterruptedProactiveDeliveries.add(
            context.activeProactiveDelivery.delivery.deliveryId,
          );
        }
        if (!context.speechInProgress) {
          context.playbackSuppressed = true;
          this.host.clearOutput(context.epoch);
          this.host.setCaption(context.epoch, '');
          this.host.setStatusText(context.epoch);
          context.injector.noteOutputCleared();
          this.log.write('playback.cleared', {
            reason: 'barge_in',
            responseId: event.responseId,
          });
        } else {
          this.log.write('response.cancelled', {
            responseId: event.responseId,
          });
        }
      },
      // 【補足】モデルからのツール呼び出し（Tool Calling）。修復応答中なら受領待ちに、Proactive 変更系ツールなら
      // その応答 ID を記録してから dispatchTool() を非同期に実行する。
      // `void promise` は「Promise を待たないことを意図している」と示す書き方（未処理 Promise の lint 警告を避ける）。
      onFunctionCall: (event: RealtimeFunctionCall) => {
        if (!current()) return;
        if (
          context.responseAuthorities.get(event.responseId) ===
          'proactive_repair'
        ) {
          context.proactiveRepairReceiptPending = true;
        }
        if (PROACTIVE_MUTATION_TOOL_NAMES.has(event.name)) {
          context.proactiveMutationResponses.add(event.responseId);
        }
        if (
          event.name === RESPOND_PERMISSION_TOOL_NAME &&
          context.permissionReminderTimer !== undefined
        ) {
          clearTimeout(context.permissionReminderTimer);
          context.permissionReminderTimer = undefined;
        }
        void this.dispatchTool(context, event);
      },
      // 【補足】直接応答の書き起こし。アシスタントの発言は修復判定用に保持し、
      // まだログに書いていない発言だけをログに残す（重複記録を避ける）。
      onDirectTranscript: (event: {
        responseId?: string;
        inputItemId?: string;
        entries: readonly RealtimeTranscriptEntry[];
      }) => {
        if (!current()) return;
        const assistantTranscript = event.entries
          .filter((entry) => entry.role === 'assistant')
          .map((entry) => entry.text)
          .join('\n')
          .trim();
        if (event.responseId && assistantTranscript) {
          context.directAssistantTranscripts.set(
            event.responseId,
            assistantTranscript,
          );
        }
        for (const entry of event.entries) {
          const alreadyLogged =
            entry.role === 'user'
              ? event.inputItemId !== undefined &&
                context.loggedInputTranscripts.get(event.inputItemId) ===
                  entry.text
              : event.responseId !== undefined &&
                context.loggedResponseTranscripts.get(event.responseId) ===
                  entry.text;
          if (alreadyLogged) continue;
          this.log.write(
            entry.role === 'user' ? 'transcript.user' : 'transcript.assistant',
            { text: entry.text, direct: true },
          );
        }
      },
      onAudioDropped: () => {
        // The provider is dropping mic frames (socket buffer over its
        // cap): speech would run on a gappy utterance with no error
        // surfaced — fail the call instead, mirroring the port source.
        //
        // 日本語
        // プロバイダーがマイクのフレームを捨てている（ソケットのバッファが上限超過）: このままだと
        // エラーも出ずに途切れた発話で処理が進むので、代わりに通話を失敗させる（ポート側の動作に合わせる）。
        if (this.active !== context) return;
        this.log.write('error', {
          source: 'realtime',
          message: 'audio frames were dropped: provider socket backpressured',
        });
        this.host.failCall(context.epoch, liveMessage('runtime.audioDropped'));
      },
      onImageDropped: (event: RealtimeImageDroppedEvent) => {
        if (!current()) return;
        this.debug('realtime.image_dropped', {
          epoch: context.epoch,
          reason: event.reason,
          bufferedBytes: event.bufferedBytes,
        });
      },
      onError: (error: QwenRealtimeError) => {
        if (!current()) return;
        this.debug('realtime.error', {
          epoch: context.epoch,
          message: error.message,
          fatal: error.fatal,
          ...(error.code ? { code: error.code } : {}),
          ...(error.kind ? { kind: error.kind } : {}),
          ...(error.status !== undefined ? { status: error.status } : {}),
          ...(error.providerType ? { providerType: error.providerType } : {}),
          ...(error.param ? { param: error.param } : {}),
          ...(error.closeCode !== undefined
            ? { closeCode: error.closeCode }
            : {}),
        });
        this.log.write('error', {
          source: 'realtime',
          code: error.code,
          message: error.message,
          fatal: error.fatal,
          kind: error.kind,
          status: error.status,
          providerType: error.providerType,
          param: error.param,
          closeCode: error.closeCode,
        });
        if (error.fatal) {
          context.realtimeUnavailable = true;
          // The socket is done for. Clear the drain flags before failCall()
          // asks this session to stop, or a live utterance would replace the
          // provider failure with a misleading final-input commit error.
          //
          // 日本語
          // ソケットはもう使えない。failCall() がこのセッションに停止を求める前にドレイン用のフラグを消しておく。
          // そうしないと、話している途中の発話のせいで、プロバイダーの障害が
          // 誤解を招く「最後の入力の確定エラー」に置き換わってしまう。
          context.responseInFlight = false;
          context.speechInProgress = false;
        }
        if (error.fatal && !context.stopping) {
          const failure = realtimeFailureMessage(
            error,
            'runtime.realtimeFailed',
          );
          this.host.failCall(context.epoch, failure.message);
          if (failure.configuration) {
            this.host.setProviderReachability?.({
              state: 'unavailable',
              blocker: 'provider_config',
              message: failure.message,
            });
          }
          this.cleanupContext(context);
        }
      },
      // 【補足】Realtime 接続が閉じた。こちらから閉じた（reason === 'client'）以外は通話失敗として Host に伝える。
      onClose: (info: RealtimeCloseInfo) => {
        if (this.active !== context) return;
        context.realtimeUnavailable = true;
        this.debug('realtime.closed', {
          epoch: context.epoch,
          reason: info.reason,
        });
        this.log.write('session.end', { reason: info.reason });
        if (context.stopping) {
          context.responseInFlight = false;
          context.speechInProgress = false;
          return;
        }
        if (info.reason !== 'client') {
          const failure = realtimeFailureMessage(
            info.error,
            'runtime.realtimeDisconnected',
          );
          this.host.failCall(context.epoch, failure.message);
          if (failure.configuration) {
            this.host.setProviderReachability?.({
              state: 'unavailable',
              blocker: 'provider_config',
              message: failure.message,
            });
          }
          this.cleanupContext(context);
        }
      },
    };
  }

  // -- tools ----------------------------------------------------------------
  // -- ツール呼び出しの処理 --

  // 【補足】モデルのツール呼び出し 1 件を処理し、結果（receipt）を Realtime へ返す。
  // 1. Host を 'thinking' 状態にし、呼び出しをログに残す（記憶ツールは内容を伏せて文字数だけ）。
  // 2. ツールの種類で振り分ける: 記憶ツール → dispatchMemoryTool / Proactive 系 → dispatchProactiveTool /
  //    それ以外（セッション作成・ハンドオフ等）→ ToolDispatcher + toolHandlers()。
  // 3. 結果が大きすぎる/空の場合は補正し、submitFunctionOutput() で返す。
  // 4. 返せなかった場合、元の応答が既に失敗していれば無視、それ以外は通話を失敗させる。
  private async dispatchTool(
    context: CallContext,
    event: RealtimeFunctionCall,
  ): Promise<void> {
    const call = { responseId: event.responseId, responseFailed: false };
    context.pendingToolCalls.add(call);
    if (!context.stopping) {
      this.host.setCallState(context.epoch, 'thinking');
    }
    this.log.write('tool.call', {
      name: event.name,
      callId: event.callId,
      ...(MEMORY_TOOL_NAMES.has(event.name)
        ? { argumentChars: event.arguments.length }
        : { args: event.arguments.slice(0, 2_000) }),
    });
    const operation = proactiveReceiptOperation(event.name);
    let result: ToolDispatchResult;
    if (MEMORY_TOOL_NAMES.has(event.name)) {
      result = await this.dispatchMemoryTool(context, event);
    } else if (operation) {
      result = this.dispatchProactiveTool(context, event, operation);
    } else {
      const dispatcher = new ToolDispatcher({
        handlers: this.toolHandlers(context),
      });
      const ctx: ToolContext = { activeTranscript: event.activeTranscript };
      result = await dispatcher.dispatch(event.name, event.arguments, ctx);
    }
    // The realtime session rejects empty or oversized outputs; a stranded
    // call would hang that response's arbitration. Clamp defensively.
    //
    // 日本語
    // Realtime セッションは空や大きすぎる出力を拒否する。結果を返せないまま残った呼び出しは、
    // その応答の調停（arbitration）を止めてしまう。防御的に大きさを抑える。
    let receipt = result.receipt;
    if (receipt.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars) {
      receipt = JSON.stringify({
        status: 'error',
        note: 'The result was too large to return; check the session on screen.',
      });
    }
    if (!receipt.trim()) receipt = '{}';
    this.log.write('tool.result', {
      name: event.name,
      callId: event.callId,
      ok: result.ok,
      receipt: receipt.slice(0, 2_000),
    });
    context.pendingToolCalls.delete(call);
    if (this.active !== context || !context.realtime) return;
    try {
      const submitted = context.realtime.submitFunctionOutput(
        { callEpoch: context.epoch, callId: event.callId },
        receipt,
      );
      if (!submitted) {
        // A failed response has already retired its pending tool calls; the
        // backend side effect can finish after that nonfatal provider error.
        //
        // 日本語
        // 失敗した応答は、保留中のツール呼び出しを既に片付けている。バックエンド側の処理（副作用）は、
        // その致命的でないプロバイダーエラーの後に終わることもある（その場合の結果は捨ててよい）。
        if (call.responseFailed && !context.realtimeUnavailable) {
          this.debug('tool.output_ignored', {
            callId: event.callId,
            responseId: event.responseId,
            reason: 'response_failed',
          });
          return;
        }
        throw new Error('Realtime rejected the tool result.');
      }
    } catch (error) {
      this.log.write('error', {
        source: 'tool_output',
        message: error instanceof Error ? error.message : String(error),
      });
      if (this.active === context) {
        this.host.failCall(
          context.epoch,
          liveMessage('runtime.toolResultFailed'),
        );
        this.cleanupContext(context);
      }
    }
  }

  // 【補足】記憶ツールの処理。
  // - omnibio: 記憶の更新操作（operations）を適用する
  // - それ以外（omniretrieve）: 会話（dialogue）または環境（env）の記憶を検索する
  // 引数は二重 JSON 文字列化にも対応し、許可されたキー以外があれば失敗扱い。
  // 処理後は記憶の内容がシステム指示に反映されるよう publishMemoryInstructions() で再送する。
  // 途中で記憶セッションが切り替わった/閉じた場合は、古い結果を返さず失敗とする。
  private async dispatchMemoryTool(
    context: CallContext,
    event: RealtimeFunctionCall,
  ): Promise<ToolDispatchResult> {
    const memory = context.memory;
    const failed = {
      ok: false,
      receipt:
        event.name === 'omnibio'
          ? 'Failed to update memory.'
          : 'Failed to search memory.',
    };
    if (!memory || memory.closed) return failed;
    try {
      let args: unknown = JSON.parse(event.arguments);
      if (typeof args === 'string') args = JSON.parse(args);
      if (!args || typeof args !== 'object' || Array.isArray(args))
        return failed;
      const values = args as Record<string, unknown>;
      const allowed =
        event.name === 'omnibio'
          ? ['operations']
          : ['query', 'source', 'time_range'];
      if (Object.keys(values).some((key) => !allowed.includes(key)))
        return failed;
      let result: ToolDispatchResult;
      if (event.name === 'omnibio') {
        const applied = memory.applyOmnibio(values['operations']);
        result = { ok: applied.succeeded, receipt: renderWmReceipt(applied) };
      } else {
        if (values['source'] !== 'dialogue' && values['source'] !== 'env')
          return failed;
        const retrieved = await memory.retrieve({
          query: values['query'],
          source: values['source'],
          timeRange: values['time_range'],
        });
        result = {
          ok: retrieved.count !== undefined,
          receipt: retrieved.receipt,
        };
      }
      if (context.memory !== memory || memory.closed) return failed;
      this.publishMemoryInstructions(context);
      return result;
    } catch (error) {
      this.debug('memory.tool_failed', {
        name: event.name,
        kind: error instanceof Error ? error.name : 'unknown',
      });
      return failed;
    }
  }

  // 【補足】Proactive タスク系ツール（画面監視の作成、実況の作成、タイマーの作成、更新、取消、一覧）の処理。
  // 結果は「受領票（receipt）」としてモデルへ返す。committed=true は実際に状態が変わったことを意味する。
  // 更新・取消でタスク名の指定（selector）が無い場合は、直前に扱ったタスク（adjacent）を対象にする
  // （例:「さっきのタイマーを消して」）。その場合に許される引数は限定されている。
  // 例外はすべて失敗の受領票に変換し、モデルが現在のタスク一覧を見て言い直せるようにする。
  // `...(cond ? { key: value } : {})` は条件付きでプロパティを含めるイディオム（undefined のキーを作らないため）。
  private dispatchProactiveTool(
    context: CallContext,
    event: RealtimeFunctionCall,
    operation: ProactiveReceiptOperation,
  ): ToolDispatchResult {
    const proactive = context.proactive;
    let receipt: ProactiveToolReceipt;
    try {
      if (!proactive) throw new Error('Proactive is disabled.');
      const args = parseProactiveArguments(event.name, event.arguments);
      switch (event.name) {
        case CREATE_PROACTIVE_MONITOR_TOOL_NAME: {
          const task = proactive.createPerceptionMonitor({
            title: args['title'],
            modalities: args['modalities'],
            condition: args['condition'],
            triggerResponse: args['trigger_response'],
            repeat: args['repeat'],
          });
          this.assertProactiveMutationSucceeded(task);
          receipt = buildProactiveCreateReceipt(task, proactive.listTasks());
          this.recordCommittedProactiveMutation(
            context,
            event.responseId,
            task,
          );
          break;
        }
        case CREATE_LIVE_NARRATION_TOOL_NAME: {
          const task = proactive.createLiveNarration({
            title: args['title'],
            modalities: args['modalities'],
            narrationFocus: args['narration_focus'],
            narrationStyle: args['narration_style'],
          });
          this.assertProactiveMutationSucceeded(task);
          receipt = buildProactiveCreateReceipt(task, proactive.listTasks());
          this.recordCommittedProactiveMutation(
            context,
            event.responseId,
            task,
          );
          break;
        }
        case CREATE_PROACTIVE_TIMER_TOOL_NAME: {
          const task = proactive.createTimer({
            title: args['title'],
            durationSec: args['duration_sec'],
            reminderText: args['reminder_text'],
          });
          this.assertProactiveMutationSucceeded(task);
          receipt = buildProactiveCreateReceipt(task, proactive.listTasks());
          this.recordCommittedProactiveMutation(
            context,
            event.responseId,
            task,
          );
          break;
        }
        case UPDATE_PROACTIVE_TASK_TOOL_NAME: {
          const adjacent = this.adjacentProactiveTask(
            context,
            event.responseId,
          );
          const hasSelector =
            args['target_title'] !== undefined ||
            args['target_title_contains'] !== undefined;
          if (!hasSelector) {
            if (Object.keys(args).length !== 1 || args['repeat'] !== true) {
              throw new ProactiveArgumentsError(
                PROACTIVE_ARGUMENT_RULES.selectorlessUpdateRepeatOnly,
              );
            }
            if (!adjacent) {
              throw new ProactiveArgumentsError(
                PROACTIVE_ARGUMENT_RULES.selectorlessUpdateNoAdjacent,
              );
            }
          }
          const task = proactive.updateTask({
            ...(args['target_title'] !== undefined
              ? { targetTitle: args['target_title'] }
              : args['target_title_contains'] === undefined && adjacent
                ? { targetTitle: adjacent.title }
                : {}),
            ...(args['target_title_contains'] !== undefined
              ? { targetTitleContains: args['target_title_contains'] }
              : {}),
            ...(args['title'] !== undefined ? { title: args['title'] } : {}),
            ...(args['modalities'] !== undefined
              ? { modalities: args['modalities'] }
              : {}),
            ...(args['condition'] !== undefined
              ? { condition: args['condition'] }
              : {}),
            ...(args['trigger_response'] !== undefined
              ? { triggerResponse: args['trigger_response'] }
              : {}),
            ...(args['narration_focus'] !== undefined
              ? { narrationFocus: args['narration_focus'] }
              : {}),
            ...(args['narration_style'] !== undefined
              ? { narrationStyle: args['narration_style'] }
              : {}),
            ...(args['repeat'] !== undefined ? { repeat: args['repeat'] } : {}),
            ...(args['duration_sec'] !== undefined
              ? { durationSec: args['duration_sec'] }
              : {}),
            ...(args['reminder_text'] !== undefined
              ? { reminderText: args['reminder_text'] }
              : {}),
          });
          this.assertProactiveMutationSucceeded(task);
          receipt = buildProactiveUpdateReceipt(task, proactive.listTasks());
          this.recordCommittedProactiveMutation(
            context,
            event.responseId,
            task,
          );
          break;
        }
        case CANCEL_PROACTIVE_TASK_TOOL_NAME: {
          const adjacent = this.adjacentProactiveTask(
            context,
            event.responseId,
          );
          const hasSelector =
            args['target_title'] !== undefined ||
            args['target_title_contains'] !== undefined ||
            args['all'] === true;
          if (!hasSelector) {
            if (Object.keys(args).length !== 0) {
              throw new ProactiveArgumentsError(
                PROACTIVE_ARGUMENT_RULES.selectorlessCancelEmptyOnly,
              );
            }
            if (!adjacent) {
              throw new ProactiveArgumentsError(
                PROACTIVE_ARGUMENT_RULES.selectorlessCancelNoAdjacent,
              );
            }
          }
          const cancelled = proactive.cancelTasks({
            ...(args['target_title'] !== undefined
              ? { targetTitle: args['target_title'] }
              : args['target_title_contains'] === undefined &&
                  args['all'] !== true &&
                  adjacent
                ? { targetTitle: adjacent.title }
                : {}),
            ...(args['target_title_contains'] !== undefined
              ? { targetTitleContains: args['target_title_contains'] }
              : {}),
            ...(args['all'] !== undefined ? { all: args['all'] } : {}),
          });
          receipt = buildProactiveCancelReceipt(
            cancelled,
            proactive.listTasks(),
          );
          if (receipt.committed) {
            this.recordCommittedProactiveMutation(context, event.responseId);
          }
          break;
        }
        case LIST_PROACTIVE_TASKS_TOOL_NAME:
          receipt = buildProactiveListReceipt(proactive.listTasks());
          break;
        default:
          throw new Error(`Unsupported Proactive tool: ${event.name}.`);
      }
    } catch (error) {
      this.log.write('error', {
        source: 'proactive_tool',
        tool: event.name,
        message: error instanceof Error ? error.message : String(error),
      });
      let activeTasks: ProactiveTask[] = [];
      try {
        activeTasks = proactive?.listTasks() ?? [];
      } catch {
        /* the original failure remains authoritative */
        // 元の失敗が正（一覧取得の失敗は無視する）
      }
      receipt = buildProactiveFailureReceipt(operation, error, activeTasks);
    }
    return {
      ok: receipt.committed,
      receipt: renderProactiveToolReceipt(receipt),
    };
  }

  // 【補足】オーケストレーション用ツール（ツール名 → 処理関数）の対応表を作る。tools/dispatcher.ts の
  // ToolDispatcher が引数の JSON 解析と結果の文字列化を担い、ここでは各ツールの中身だけを書く。
  // 主なツール:
  // - appshot: 画面/カメラを 1 枚キャプチャしてモデルに渡す（on-demand モード時のみ）
  // - session_list / session_create: バックエンドのセッション一覧取得・新規作成
  // - handoff: 音声で受けた依頼をバックエンドのセッションへ渡す（中心的なツール）
  // - session_monitor / session_stop: セッション/ジョブの状態確認・停止
  // - respond_permission: バックエンドからの権限確認にユーザーの判断を返す
  // 各ハンドラーの戻り値オブジェクトは JSON にされてモデルへの受領票（receipt）になる。
  private toolHandlers(context: CallContext): ReadonlyMap<string, ToolHandler> {
    const handlers = new Map<string, ToolHandler>();

    handlers.set(APPSHOT_TOOL_NAME, async () => {
      if (context.visualInput.mode !== 'on-demand') {
        throw new Error(
          'Appshot is disabled while visual input uses Live Feed mode.',
        );
      }
      const capture = await this.captureVisualContext(context, true);
      if (capture.source !== context.visualInput.source) {
        throw new Error('The visual source changed while Appshot was running.');
      }
      const asset = capture.screenshotPath
        ? this.handles.registerAsset({
            path: capture.screenshotPath,
            mimeType: capture.source === 'screen' ? 'image/png' : 'image/jpeg',
          })
        : undefined;
      this.debug('visual.snapshot_captured', {
        epoch: context.epoch,
        source: capture.source,
        width: capture.width,
        height: capture.height,
        bytes: Buffer.byteLength(capture.image, 'base64'),
      });
      return {
        status: 'ok',
        source: capture.source,
        width: capture.width,
        height: capture.height,
        ...(capture.appName ? { app: capture.appName } : {}),
        ...(capture.windowTitle ? { window: capture.windowTitle } : {}),
        ...(capture.accessibilityText
          ? {
              accessibility_text: capture.accessibilityText.slice(
                0,
                MAX_ACCESSIBILITY_CHARS,
              ),
            }
          : {}),
        ...(asset ? { asset: asset.assetHandle } : {}),
      };
    });

    handlers.set(SESSION_LIST_TOOL_NAME, async () => {
      const rows: Array<Record<string, unknown>> = [];
      for (const entry of this.registry.all()) {
        // One dead backend must not empty the whole list.
        // 1 つのバックエンドが落ちていても、一覧全体を空にしてはいけない。
        let summaries;
        try {
          summaries = await entry.adaptor.listSessions();
        } catch (error) {
          this.log.write('error', {
            source: 'session_list',
            backend: entry.adaptor.name,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        for (const summary of summaries) {
          const handle = this.handles.session(summary.handle);
          const pending = this.broker.pendingForSession(handle);
          // A lost terminal event cannot prove success. Retire a stale job
          // as interrupted only when the backend also reports idle.
          //
          // 日本語
          // 終了イベントが失われても、成功したとは証明できない。古いジョブを「中断（interrupted）」として
          // 片付けるのは、バックエンドもアイドルだと報告している場合に限る。
          if (
            summary.state !== 'busy' &&
            !entry.adaptor.isBusy(summary.handle)
          ) {
            this.reconcileSubagentSession(handle);
          }
          const activeJob = this.handles.activeJobForSession(handle);
          rows.push({
            handle,
            backend: entry.adaptor.name,
            ...(summary.label ? { label: summary.label } : {}),
            ...(summary.cwd ? { cwd: summary.cwd } : {}),
            state: pending
              ? 'waiting_for_permission'
              : entry.adaptor.isBusy(summary.handle)
                ? 'busy'
                : summary.state,
            ...(pending
              ? {
                  pending_permission: {
                    request_id: pending.requestHandle,
                    title: pending.title,
                  },
                }
              : {}),
            ...(activeJob ? { active_job: activeJob.jobHandle } : {}),
          });
        }
      }
      return { status: 'ok', sessions: rows };
    });

    // 【補足】backend 引数で名前指定されたアダプターを使い、無ければ既定のアダプターでセッションを作る。
    // 作成後すぐにイベント受信ループ（ensurePump）を開始し、モデルには短いハンドルだけを返す。
    handlers.set(SESSION_CREATE_TOOL_NAME, async (args) => {
      let adaptor = this.registry.defaultAdaptor;
      if (typeof args['backend'] === 'string' && args['backend'].trim()) {
        const named = this.registry.byAdaptorName(args['backend'].trim());
        if (!named) {
          return {
            status: 'error',
            note: `unknown backend '${args['backend']}'; configured backends: ${this.registry.names().join(', ')}.`,
          };
        }
        if (named.status !== 'ready') {
          return {
            status: 'error',
            note: `backend '${named.adaptor.name}' is unavailable: ${named.lastError ?? 'preflight failed'}.`,
          };
        }
        adaptor = named.adaptor;
      }
      const backend = await adaptor.createSession({
        ...(typeof args['cwd'] === 'string' ? { cwd: args['cwd'] } : {}),
        ...(typeof args['label'] === 'string' ? { label: args['label'] } : {}),
      });
      const handle = this.handles.session(backend);
      this.ensurePump(handle, backend);
      return { status: 'ok', handle };
    });

    // 【補足】handoff の処理手順:
    //   1. 渡し先セッションを決める（resolveHandoffTarget）。
    //   2. 依頼文・直近の会話・参照画像などからコンテンツブロックを作る（buildHandoffBlocks）。
    //   3. pendingSubmissions で「送信中」を記録し、その間に届いたバックエンドイベントはバッファする
    //      （ジョブの登録前にイベントが届くと、どのジョブのものか分からないため）。
    //   4. adaptor.prompt() で送信。実行中なら steer（実行中のターンへの追加指示）として送る。
    //   5. 受領結果の jobRef（バックエンド側のジョブ ID）で JobRecord を作る/既存に紐付け、UI 一覧に反映。
    //      実行中のターンに合流（joinedActiveTurn）した場合は、messageId で合流先のジョブを特定する。
    //   6. finishSubmission() でバッファしたイベントを処理し、モデルにジョブハンドルを返す。
    handlers.set(HANDOFF_TOOL_NAME, async (args, ctx) => {
      const task = typeof args['task'] === 'string' ? args['task'].trim() : '';
      if (!task) {
        return { status: 'error', note: 'handoff needs a task.' };
      }
      const target = await this.resolveHandoffTarget(context, args['session']);
      if ('error' in target) return { status: 'error', note: target.error };
      const { handle, backend } = target;

      const blocks = await this.buildHandoffBlocks(
        task,
        ctx.activeTranscript,
        args['input_refs'],
      );
      const adaptor = this.adaptorFor(backend);
      const caps = adaptor.capabilities();
      const busy = adaptor.isBusy(backend);
      // Image-capable backends only: strip image blocks the backend cannot
      // take and say so in the receipt — silently dropping them would let
      // the model claim the screenshot was delivered.
      //
      // 日本語
      // 画像を受け付けるバックエンドに限る: 受け付けられない画像ブロックは取り除き、受領票でそう伝える
      // — 黙って捨てると、モデルが「スクリーンショットを渡しました」と言えてしまう。
      let sentBlocks = blocks;
      let imageNote: string | undefined;
      if (!caps.imageInput && blocks.some((b) => b.type === 'image')) {
        sentBlocks = blocks.filter((b) => b.type !== 'image');
        imageNote = 'this session cannot take images; sent the text only';
      }
      const pending = this.pendingSubmissions.get(handle) ?? {
        count: 0,
        events: [],
      };
      pending.count += 1;
      this.pendingSubmissions.set(handle, pending);
      this.ensurePump(handle, backend);
      const finishSubmission = (jobRef?: string) => {
        pending.count -= 1;
        if (pending.count === 0) this.pendingSubmissions.delete(handle);
        const buffered = pending.events.filter(
          (event) =>
            pending.count === 0 ||
            (jobRef !== undefined &&
              'jobRef' in event &&
              event.jobRef === jobRef),
        );
        pending.events = pending.events.filter(
          (event) => !buffered.includes(event),
        );
        for (const event of buffered) {
          this.onBackendEvent(handle, backend, event);
        }
      };
      let receipt;
      try {
        receipt = await adaptor.prompt(backend, sentBlocks, {
          steer: busy && caps.steering !== 'none',
        });
      } catch (error) {
        finishSubmission();
        throw error;
      }
      if (receipt.status === 'rejected') {
        finishSubmission();
        return {
          status: 'rejected',
          session: handle,
          note: receipt.note ?? 'the session refused the task',
        };
      }
      // Match the acknowledged message, never just the next external turn.
      // 確認応答されたメッセージと照合する。単に「次の外部ターン」と結び付けてはいけない。
      const joinMessage = receipt.joinedActiveTurn
        ? receipt.joinedMessageId
        : undefined;
      let jobRef = joinMessage ? undefined : receipt.jobRef;
      const joinedRefs = new Set(
        pending.events.flatMap((event) =>
          event.type === 'turn_joined' && event.messageId === joinMessage
            ? [event.jobRef]
            : joinMessage && 'jobRef' in event && event.jobRef === joinMessage
              ? [joinMessage]
              : [],
        ),
      );
      if (jobRef === undefined && joinMessage && joinedRefs.size === 1) {
        const candidate = [...joinedRefs][0]!;
        const owner = this.handles.jobByRef(backend, candidate);
        if (
          !owner ||
          (owner.sessionHandle === handle && owner.backend.id === backend.id)
        )
          jobRef = candidate;
      }
      const previousJoinHandle = joinMessage
        ? this.joinedTasks.get(this.joinedTaskKey(backend, joinMessage))
        : undefined;
      const previousJoin = previousJoinHandle
        ? this.handles.resolveJob(previousJoinHandle)
        : undefined;
      const existing = previousJoin
        ? ((jobRef !== undefined
            ? this.bindJoinedTask(previousJoin.jobHandle, backend, jobRef)
            : undefined) ?? previousJoin)
        : jobRef !== undefined
          ? this.handles.jobByRef(backend, jobRef)
          : undefined;
      const job =
        existing ??
        this.handles.createJob({
          sessionHandle: handle,
          backend,
          ...(jobRef !== undefined ? { jobRef } : {}),
          task,
        });
      this.observeJob(
        job,
        receipt.status === 'queued'
          ? 'queued'
          : job.state === 'running'
            ? 'running'
            : 'starting',
      );
      if (joinMessage && joinedRefs.size <= 1)
        this.joinedTasks.set(
          this.joinedTaskKey(backend, joinMessage),
          job.jobHandle,
        );
      finishSubmission(jobRef);
      this.ensurePump(handle, backend);
      const notes = [receipt.note, imageNote].filter(Boolean).join('. ');
      return {
        status: receipt.status,
        job: job.jobHandle,
        session: handle,
        ...(notes ? { note: notes } : {}),
      };
    });

    // 【補足】ジョブまたはセッションの現在状態（権限待ち/実行中/アイドル）と、保留中の権限確認を返す。
    handlers.set(SESSION_MONITOR_TOOL_NAME, (args) => {
      const job =
        typeof args['job'] === 'string'
          ? this.handles.resolveJob(args['job'])
          : undefined;
      const sessionHandle =
        job?.sessionHandle ??
        (typeof args['session'] === 'string' ? args['session'].trim() : '');
      const backend = this.handles.resolveSession(sessionHandle);
      if (!backend) {
        return {
          status: 'error',
          note: 'unknown session; call session_list first.',
        };
      }
      if (!this.adaptorFor(backend).isBusy(backend)) {
        this.reconcileSubagentSession(sessionHandle);
      }
      const activeJob = job ?? this.handles.activeJobForSession(sessionHandle);
      const sessionPending = this.broker.pendingForSession(sessionHandle);
      const jobPending =
        activeJob?.jobRef !== undefined
          ? this.broker.pendingForJob(backend, activeJob.jobRef)
          : undefined;
      const pending = job ? jobPending : sessionPending;
      return {
        status: 'ok',
        session: sessionHandle,
        state: pending
          ? 'waiting_for_permission'
          : this.adaptorFor(backend).isBusy(backend)
            ? 'busy'
            : 'idle',
        ...(pending
          ? {
              pending_permission: {
                request_id: pending.requestHandle,
                title: pending.title,
              },
            }
          : {}),
        ...(activeJob
          ? {
              job: activeJob.jobHandle,
              job_state: jobPending
                ? 'waiting_for_permission'
                : activeJob.state,
              task: activeJob.task.slice(0, 200),
            }
          : {}),
      };
    });

    // 【補足】job 指定ならそのジョブだけを UI の停止と同じ経路（handleSubagentsRequest）で止める。
    // session 指定ならセッション全体をキャンセルする。どちらも終了確認は後でバックエンドのイベントで届く。
    handlers.set(SESSION_STOP_TOOL_NAME, async (args) => {
      const job =
        typeof args['job'] === 'string'
          ? this.handles.resolveJob(args['job'])
          : undefined;
      if (typeof args['job'] === 'string') {
        if (!job)
          return {
            status: 'error',
            note: 'unknown job; no task was cancelled.',
          };
        const result = await this.handleSubagentsRequest({
          action: 'stop',
          taskId: `harness:${job.jobHandle}`,
        });
        return result.type === 'outcome'
          ? {
              status:
                result.outcome === 'stopping' ? 'cancelling' : result.outcome,
              session: job.sessionHandle,
            }
          : {
              status: 'error',
              note: result.type === 'error' ? result.code : 'action_failed',
            };
      }
      const sessionHandle =
        job?.sessionHandle ??
        (typeof args['session'] === 'string' ? args['session'].trim() : '');
      const backend =
        job?.backend ?? this.handles.resolveSession(sessionHandle);
      if (!backend) {
        return {
          status: 'error',
          note: 'unknown session or job; call session_list first.',
        };
      }
      await this.adaptorFor(backend).cancel(backend);
      this.queueControlReceipt(
        sessionHandle,
        'Session stop requested. Awaiting backend terminal confirmation.',
      );
      return { status: 'cancelling', session: sessionHandle };
    });

    // 【補足】ユーザーが音声で答えた権限確認の判断（allow / allow_always / deny）をバックエンドへ届ける。
    // note（「このファイルだけ」等の条件）があれば、別途バックエンドへの指示として送る。
    handlers.set(RESPOND_PERMISSION_TOOL_NAME, async (args) => {
      const requestHandle =
        typeof args['request_id'] === 'string' ? args['request_id'] : '';
      const decision = args['decision'];
      if (
        decision !== 'allow' &&
        decision !== 'allow_always' &&
        decision !== 'deny'
      ) {
        return {
          status: 'error',
          note: 'decision must be allow, allow_always, or deny.',
        };
      }
      const note = typeof args['note'] === 'string' ? args['note'].trim() : '';
      // Resolve before respond(): a delivered vote clears the pending entry,
      // and the backend handle is needed to relay the user's constraint.
      //
      // 日本語
      // respond() の前に解決しておく: 判断が届くと保留エントリは消えてしまうが、
      // ユーザーの条件を伝えるにはバックエンドのハンドルが必要だから。
      const pending = this.broker.resolveHandle(requestHandle);
      const outcome = await this.broker.respond(
        requestHandle,
        decision,
        note || undefined,
      );
      this.subagents.touch();
      if (outcome === 'not_found') {
        return {
          status: 'error',
          note: `no pending request ${requestHandle}.`,
        };
      }
      if (pending) {
        const job = pending.jobRef
          ? this.handles.jobByRef(pending.backend, pending.jobRef)
          : undefined;
        if (job)
          this.subagents.update(`harness:${job.jobHandle}`, {
            status: 'running',
            activity: '',
          });
        context.injector.retractPermission(
          this.scopedPermissionId(pending.backend, pending.requestId),
        );
      }
      // The vote channel carries no free text; a user constraint ("only this
      // file") would otherwise be silently discarded — the grant would be
      // broader than the user believes. Relay it as a user instruction to
      // the same backend session through the existing prompt/steer path.
      //
      // 日本語
      // 判断を伝える経路には自由記述の欄が無い。ユーザーの条件（「このファイルだけ」など）はそのままだと
      // 黙って捨てられ、ユーザーが思っているより広い許可になってしまう。そこで既存の prompt/steer 経路を使い、
      // 同じバックエンドセッションへユーザーの指示として伝える。
      if (note && pending && outcome === 'delivered') {
        try {
          await this.adaptorFor(pending.backend).prompt(
            pending.backend,
            [
              {
                type: 'text',
                text:
                  `The user answered the permission request "${pending.title}" ` +
                  `with "${decision}" and added this constraint, which you must ` +
                  `follow: ${note}`,
              },
            ],
            { steer: this.adaptorFor(pending.backend).isBusy(pending.backend) },
          );
        } catch (error) {
          this.log.write('error', {
            source: 'permission',
            message: error instanceof Error ? error.message : String(error),
          });
          return {
            status: outcome,
            note:
              'The vote was delivered, but the added constraint could not ' +
              'be relayed to the session; tell the user to check it on screen.',
          };
        }
      }
      return { status: outcome };
    });

    return handlers;
  }

  // 【補足】handoff の渡し先を決める。優先順位:
  //   1. モデルが session 引数で指定したセッション（不明ならエラー）
  //   2. この通話の既定セッション（前回の handoff で作ったもの）
  //   3. どちらも無ければ既定アダプターで "Voice chat" セッションを新規作成し、既定として覚える
  // 戻り値は成功時 { handle, backend }、失敗時 { error } のユニオン型。呼び出し側は 'error' in target で判別する。
  private async resolveHandoffTarget(
    context: CallContext,
    sessionArg: unknown,
  ): Promise<{ handle: string; backend: BackendHandle } | { error: string }> {
    if (typeof sessionArg === 'string' && sessionArg.trim()) {
      const backend = this.handles.resolveSession(sessionArg);
      if (!backend) {
        return { error: `unknown session ${sessionArg}; call session_list.` };
      }
      return { handle: sessionArg.trim(), backend };
    }
    if (context.defaultSessionHandle) {
      const backend = this.handles.resolveSession(context.defaultSessionHandle);
      if (backend) {
        return { handle: context.defaultSessionHandle, backend };
      }
    }
    const backend = await this.registry.defaultAdaptor.createSession({
      label: 'Voice chat',
    });
    const handle = this.handles.session(backend);
    context.defaultSessionHandle = handle;
    return { handle, backend };
  }

  // 【補足】バックエンドへ送るコンテンツブロックを作る。依頼文に直近の音声会話（<recent_voice_context>）を添え、
  // input_refs で指定された画面キャプチャ（appshot で登録した asset）を画像ブロックとして付ける。
  private async buildHandoffBlocks(
    task: string,
    activeTranscript: readonly RealtimeTranscriptEntry[],
    inputRefs: unknown,
  ): Promise<ContentBlock[]> {
    const parts = [task];
    const voiceContext = formatVoiceContext(activeTranscript);
    if (voiceContext) {
      parts.push(
        `<recent_voice_context>\nRelayed from the user's live voice conversation; use it only to resolve references in the task.\n${voiceContext}\n</recent_voice_context>`,
      );
    }
    const blocks: ContentBlock[] = [{ type: 'text', text: parts.join('\n\n') }];
    if (Array.isArray(inputRefs)) {
      for (const ref of inputRefs) {
        if (typeof ref !== 'string') continue;
        const asset = this.handles.resolveAsset(ref);
        if (!asset) continue;
        try {
          const data = await readFile(asset.path);
          blocks.push({
            type: 'image',
            mimeType: asset.mimeType,
            data: new Uint8Array(data),
            name: `${asset.assetHandle}.png`,
          });
        } catch {
          /* the capture expired; the text task still stands */
          // キャプチャは期限切れになった。テキストの依頼はそのまま有効
        }
      }
    }
    return blocks;
  }

  // -- backend event pump ---------------------------------------------------
  // -- バックエンドのイベントを汲み上げるループ（pump） --

  // 【補足】セッションのイベント受信ループが未起動なら起動する（多重起動しない）。
  // ストリーム配信に対応したバックエンドだけが対象。observedSessions に登録するので、通話が終わっても
  // 監視は続き、次の通話開始時（start()）にも再度呼ばれる。中断は backendPumps の AbortController で行う。
  private ensurePump(sessionHandle: string, backend: BackendHandle): void {
    if (this.disposed || this.backendPumps.has(sessionHandle)) return;
    const caps = this.adaptorFor(backend).capabilities();
    if (caps.eventDelivery !== 'stream') {
      // A per-turn/poll backend has no long-lived stream to pump; its
      // completions arrive another way. Guard so such an adaptor never
      // spins a broken resubscribe loop.
      //
      // 日本語
      // ターン単位/ポーリング型のバックエンドには、汲み上げるべき長寿命のストリームが無い。完了通知は別経路で届く。
      // そうしたアダプターで壊れた再購読ループが回り続けないようにガードする。
      this.log.write('error', {
        source: 'pump',
        session: sessionHandle,
        message: `backend '${backend.adaptor}' does not stream events (${caps.eventDelivery}); not observed`,
      });
      return;
    }
    this.observedSessions.set(sessionHandle, backend);
    const abort = new AbortController();
    this.backendPumps.set(sessionHandle, abort);
    void this.pump(sessionHandle, backend, abort.signal).catch((error) => {
      this.log.write('error', {
        source: 'pump',
        session: sessionHandle,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async pump(
    sessionHandle: string,
    backend: BackendHandle,
    signal: AbortSignal,
  ): Promise<void> {
    // The SSE stream can end without a session_closed (daemon restart,
    // dropped connection). Resubscribe with backoff instead of leaving the
    // session permanently unobserved — completion events would be lost.
    //
    // 日本語
    // SSE ストリームは session_closed 無しに終わることがある（デーモン再起動、接続断）。
    // セッションを監視されないまま放置せず、バックオフ付きで再購読する — さもないと完了イベントが失われる。
    // 【補足】for await...of は非同期イテレーター（AsyncIterable）を 1 件ずつ待ちながら回す構文。
    // 待ち時間は 1 秒から倍々で最大 10 秒。イベントを受け取れたら 1 秒に戻す。
    // 待機中に中断（abort）されたらすぐ抜けられるよう、タイマーと abort イベントの早い方で再開する。
    let backoffMs = 1_000;
    while (!this.disposed && !signal.aborted) {
      let sawEvent = false;
      try {
        for await (const event of this.adaptorFor(backend).events(backend, {
          signal,
        })) {
          if (this.disposed || signal.aborted) return;
          sawEvent = true;
          backoffMs = 1_000;
          this.log.write('backend.event', {
            session: sessionHandle,
            type: event.type,
            ...('jobRef' in event && event.jobRef !== undefined
              ? { jobRef: event.jobRef }
              : {}),
          });
          this.onBackendEvent(sessionHandle, backend, event);
          if (event.type === 'session_closed') {
            this.backendPumps.delete(sessionHandle);
            return;
          }
        }
      } catch (error) {
        if (signal.aborted || this.disposed) break;
        this.log.write('error', {
          source: 'pump',
          session: sessionHandle,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (signal.aborted || this.disposed) break;
      const job = this.handles.activeJobForSession(sessionHandle);
      if (job)
        this.subagents.update(`harness:${job.jobHandle}`, {
          activity: liveMessage('subagents.reconnecting'),
        });
      this.log.write('backend.event', {
        session: sessionHandle,
        type: 'stream_ended',
        resubscribeInMs: backoffMs,
        sawEvent,
      });
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, backoffMs);
        signal.addEventListener('abort', finish, { once: true });
        timer.unref?.();
      });
      backoffMs = Math.min(backoffMs * 2, 10_000);
    }
    this.backendPumps.delete(sessionHandle);
  }

  // 【補足】「実行中ターンに合流したメッセージ」を識別する複合キー（JSON 文字列化で Map のキーにする）。
  private joinedTaskKey(backend: BackendHandle, messageId: string): string {
    return JSON.stringify([backend.adaptor, backend.id, messageId]);
  }

  // 【補足】合流したメッセージのジョブを、バックエンドが後から通知した jobRef に紐付ける。
  // 別のジョブに統合された場合は、UI 一覧から元のタスク行を消す。
  private bindJoinedTask(
    handle: string,
    backend: BackendHandle,
    jobRef: string,
  ): JobRecord | undefined {
    const joined = this.handles.bindJoinedJob(handle, backend, jobRef);
    if (joined) {
      if (joined.state === 'accepted') joined.state = 'running';
      if (joined.jobHandle !== handle)
        this.subagents.forgetJoinedTask(`harness:${handle}`);
      this.observeJob(joined, 'running');
    }
    return joined;
  }

  // 【補足】バックエンドからのイベント 1 件を処理する中心メソッド。pump() と handoff の finishSubmission() から呼ばれる。
  // 1. 通話中（context あり）かを判定する。通話外でも UI 一覧（subagents）は更新するが、音声への注入はしない。
  // 2. turn_joined や promoted メッセージなら、合流先ジョブとの紐付けを行う。
  // 3. どのジョブのイベントか（observedJob）を求める。handoff 送信中でジョブ未登録なら、
  //    イベントを最大 128 件バッファして後で処理する（あふれたら進捗系から捨てる）。
  // 4. 種類ごとに処理: progress/speak/turn_complete/turn_error は Injector に積んで音声会話へ伝え、
  //    permission_request は PermissionBroker を経由してユーザーに確認を求める。
  private onBackendEvent(
    sessionHandle: string,
    backend: BackendHandle,
    event: BackendEvent,
  ): void {
    const context =
      this.active && !this.active.stopping && this.active.realtime
        ? this.active
        : undefined;
    const pending = this.pendingSubmissions.get(sessionHandle);
    if (event.type === 'turn_joined') {
      const key = this.joinedTaskKey(backend, event.messageId);
      const handle = this.joinedTasks.get(key);
      if (!handle) {
        if (pending && pending.events.length < 128) pending.events.push(event);
        return;
      }
      this.bindJoinedTask(handle, backend, event.jobRef);
      return;
    }
    if ('jobRef' in event && event.jobRef) {
      // Undrained messages promoted to the prompt FIFO keep their message ID.
      // まだ処理されずプロンプトの FIFO に昇格したメッセージは、メッセージ ID をそのまま jobRef として持つ。
      const promoted = this.joinedTasks.get(
        this.joinedTaskKey(backend, event.jobRef),
      );
      if (promoted) this.bindJoinedTask(promoted, backend, event.jobRef);
    }
    const observedJob =
      'jobRef' in event && event.jobRef
        ? this.handles.jobByRef(backend, event.jobRef)
        : event.type === 'permission_request' ||
            event.type === 'permission_resolved'
          ? undefined
          : this.handles.activeJobForSession(sessionHandle);
    const buffered =
      !observedJob &&
      'jobRef' in event &&
      Boolean(event.jobRef) &&
      pending !== undefined;
    this.debug('backend.lifecycle', {
      sessionHandle,
      ...(observedJob ? { jobHandle: observedJob.jobHandle } : {}),
      type: event.type,
      activeCall: context !== undefined,
      buffered,
      ...(event.type === 'activity' ? { kind: event.kind } : {}),
      ...('text' in event ? { textChars: event.text.length } : {}),
      ...('summary' in event ? { summaryChars: event.summary.length } : {}),
      ...('detail' in event ? { detailChars: event.detail?.length ?? 0 } : {}),
      ...(event.type === 'turn_error'
        ? { errorChars: event.error.length }
        : {}),
      ...(event.type === 'permission_request'
        ? { permissionPending: true, permissionOptions: event.options.length }
        : {}),
      ...(event.type === 'permission_resolved'
        ? { permissionPending: false, resolvedByUs: event.byUs }
        : {}),
    });
    if (pending && event.type === 'permission_resolved') {
      const unresolved = pending.events.filter(
        (entry) =>
          entry.type !== 'permission_request' ||
          entry.requestId !== event.requestId,
      );
      if (unresolved.length !== pending.events.length) {
        // The request never reached the broker. Retire the buffered ask so
        // a later receipt cannot reopen a vote already handled elsewhere.
        //
        // 日本語
        // その確認依頼はまだ broker に届いていない。バッファ中の依頼を取り下げて、
        // 後から届く受領で、別の場所で処理済みの判断が再び開かれないようにする。
        pending.events = unresolved;
        return;
      }
    }
    if (!observedJob && 'jobRef' in event && event.jobRef && pending) {
      pending.events.push(event);
      if (pending.events.length > 128) {
        const advisory = pending.events.findIndex(
          (entry) => entry.type === 'activity' || entry.type === 'progress',
        );
        pending.events.splice(advisory === -1 ? 0 : advisory, 1);
      }
      return;
    }
    const id = observedJob ? `harness:${observedJob.jobHandle}` : undefined;
    switch (event.type) {
      case 'turn_started': {
        const job = observedJob;
        if (job && !['accepted', 'running'].includes(job.state)) return;
        if (job) job.state = 'running';
        if (id) this.subagents.update(id, { status: 'running', activity: '' });
        return;
      }
      case 'activity': {
        if (id) this.subagents.append(id, event.kind, event.text);
        return;
      }
      case 'progress': {
        if (id) this.subagents.append(id, 'tool', event.summary);
        if (!context) return;
        const job = observedJob;
        context.injector.enqueue({
          kind: 'progress',
          context: `[PROGRESS ${job?.jobHandle ?? sessionHandle}] ${event.summary}`,
          ...(job ? { jobHandle: job.jobHandle } : {}),
        });
        return;
      }
      case 'speak': {
        if (id) this.subagents.append(id, 'message', event.text);
        if (!context) return;
        context.injector.enqueue({
          kind: 'speak',
          context: `[BACKEND ${sessionHandle}] ${event.text}`,
          spoken: event.text.slice(0, MAX_SPOKEN_SUMMARY_CHARS),
        });
        return;
      }
      // 【補足】ジョブ完了。ユーザーが停止を要求していたジョブなら音声での報告はしない（停止の制御メッセージで伝わる）。
      // 読み上げは要約の最後の 1 文（結論）だけ、詳細は無音コンテキストで渡す。
      case 'turn_complete': {
        const job = observedJob;
        if (job && ['done', 'failed', 'cancelled'].includes(job.state)) return;
        const manuallyStopped = Boolean(id && this.requestedStops.has(id));
        if (job) job.state = 'done';
        if (id)
          this.subagents.result(id, 'completed', event.detail ?? event.summary);
        if (id)
          this.finishRequestedStop(
            id,
            'Backend reported completion after the stop request; cancellation was not confirmed.',
          );
        if (manuallyStopped) return;
        if (!context) return;
        const label = job?.jobHandle ?? sessionHandle;
        const spokenSummary = lastSentence(
          event.summary,
          MAX_SPOKEN_SUMMARY_CHARS,
        );
        context.injector.enqueue({
          kind: 'complete',
          context: `[COMPLETE ${label}] ${event.detail ?? event.summary}`,
          spoken: spokenSummary
            ? `${this.spokenTaskLabel(job)} finished. ${spokenSummary}`
            : `${this.spokenTaskLabel(job)} finished.`,
          ...(job ? { jobHandle: job.jobHandle } : {}),
        });
        return;
      }
      case 'turn_error': {
        const job = observedJob;
        if (job && ['done', 'failed', 'cancelled'].includes(job.state)) return;
        const manuallyStopped = Boolean(id && this.requestedStops.has(id));
        if (job)
          job.state = event.error === 'cancelled' ? 'cancelled' : 'failed';
        if (id)
          this.subagents.result(
            id,
            event.error === 'cancelled' ? 'cancelled' : 'failed',
            event.error,
          );
        if (id)
          this.finishRequestedStop(
            id,
            event.error === 'cancelled'
              ? 'Backend confirmed cancellation.'
              : 'Backend reported failure after the stop request.',
          );
        if (manuallyStopped) return;
        if (!context) return;
        const label = job?.jobHandle ?? sessionHandle;
        if (event.error === 'cancelled') {
          context.injector.enqueue({
            kind: 'complete',
            context: `[COMPLETE ${label}] cancelled at the user's request.`,
          });
          return;
        }
        context.injector.enqueue({
          kind: 'error',
          context: `[ERROR ${label}] ${event.error}`,
          spoken: `${this.spokenTaskLabel(job)} hit a problem. ${firstSentence(event.error, 120)}`,
          ...(job ? { jobHandle: job.jobHandle } : {}),
        });
        return;
      }
      // 【補足】権限確認の要求。PermissionBroker が自動応答（ポリシーで許可等）するか、ユーザーに聞く必要があるかを決める。
      // ユーザーに聞く場合だけ、通話中かつ再開処理中でなければ Injector に積む（通話外なら次の通話開始時に積まれる）。
      case 'permission_request': {
        if (id)
          this.subagents.update(
            id,
            { status: 'waiting', activity: event.title },
            { kind: 'status', text: event.title },
          );
        void this.broker
          .onRequest({
            requestId: event.requestId,
            backend,
            sessionHandle,
            ...(event.jobRef !== undefined ? { jobRef: event.jobRef } : {}),
            title: event.title,
            options: event.options,
            allowAutoAnswer: context !== undefined,
          })
          .then((ask) => {
            this.subagents.touch();
            if (ask.autoAnswered && id)
              this.subagents.update(id, { status: 'running', activity: '' });
            if (
              ask.autoAnswered ||
              ask.alreadyPending ||
              !context ||
              context.restoringBackendEvents ||
              this.active !== context ||
              context.stopping
            ) {
              return;
            }
            this.enqueuePermission(context, ask.pending);
          })
          .catch((error: unknown) => {
            // A rejected broker chain must never become an unhandled
            // rejection (it would take the whole daemon down mid-call).
            //
            // 日本語
            // broker の Promise チェーンが reject されても、未処理の reject（unhandled rejection）にしてはいけない
            // （Node.js では通話中にデーモン全体が落ちてしまう）。
            this.log.write('error', {
              source: 'permission',
              message: error instanceof Error ? error.message : String(error),
            });
            if (context && this.active === context && !context.stopping) {
              context.injector.enqueue({
                kind: 'error',
                context: `[ERROR ${sessionHandle}] A permission request could not be processed; the task may be stuck waiting for approval.`,
                spoken:
                  'A task is waiting for an approval I could not process. You may need to check it on screen.',
              });
            }
          });
        return;
      }
      // 【補足】権限確認が解決された（自分経由、または画面など別の場所で）。キューに残った確認依頼を取り消し、
      // 既にモデルへ伝えた後に別の場所で解決された場合は「もう回答不要」と知らせる。
      case 'permission_resolved': {
        const pending = this.broker.onResolved(backend, event.requestId);
        if (pending) this.subagents.touch();
        const pendingJob = pending?.jobRef
          ? this.handles.jobByRef(backend, pending.jobRef)
          : undefined;
        if (pendingJob)
          this.subagents.update(`harness:${pendingJob.jobHandle}`, {
            status: 'running',
            activity: '',
          });
        if (!context) return;
        const retracted = context.injector.retractPermission(
          this.scopedPermissionId(backend, event.requestId),
        );
        if (!event.byUs) {
          if (!retracted && pending) {
            context.injector.enqueue({
              kind: 'progress',
              context: `[BACKEND ${sessionHandle}] The permission request (${pending.requestHandle}) was already handled elsewhere; no answer needed.`,
            });
          }
        }
        return;
      }
      case 'session_closed': {
        // A closed session must not keep resolving every session-less
        // handoff to a dead target for the rest of the call (WebShell
        // deletion, daemon restart, idle reaper): stop resolving its
        // handle entirely and clear the default so
        // resolveHandoffTarget's createSession fall-through rebuilds.
        //
        // 日本語
        // 閉じたセッションが、この通話の残りの間ずっと、セッション指定の無い handoff を死んだ宛先へ解決し続けては
        // いけない（WebShell での削除、デーモン再起動、アイドル回収などで起こる）。そのハンドルの解決を完全にやめ、
        // 既定セッションも消して、resolveHandoffTarget の createSession への分岐で作り直されるようにする。
        this.handles.closeSession(sessionHandle);
        for (const [key, handle] of this.joinedTasks)
          if (this.handles.resolveJob(handle)?.sessionHandle === sessionHandle)
            this.joinedTasks.delete(key);
        this.reconcileSubagentSession(sessionHandle);
        this.broker.clearSession(sessionHandle);
        this.subagents.touch();
        this.observedSessions.delete(sessionHandle);
        if (context?.defaultSessionHandle === sessionHandle) {
          context.defaultSessionHandle = undefined;
        }
        return;
      }
      default:
        return;
    }
  }

  // 【補足】権限確認を Injector に積む。context はモデル向けの指示（respond_permission で答えること、
  // 結果が delivered になるまで「許可した」と言わないこと）、spoken はユーザーへの問いかけ。
  // requestId はバックエンド名で修飾して、別バックエンドの同じ ID と衝突しないようにする（scopedPermissionId）。
  private enqueuePermission(
    context: CallContext,
    pending: PendingPermission,
  ): void {
    context.injector.enqueue({
      kind: 'permission',
      requestId: this.scopedPermissionId(pending.backend, pending.requestId),
      context: `[PERMISSION ${pending.requestHandle}] Session ${pending.sessionHandle} wants to run: ${pending.title}. Ask the user and relay their answer with respond_permission in this response. Do not claim it was allowed until that tool returns status delivered.`,
      spoken: `The task wants to ${pending.title}. Should I allow it?`,
    });
  }

  private enqueuePendingPermissions(context: CallContext): void {
    if (this.active !== context || context.stopping) return;
    for (const pending of this.broker.pendingUserRequests) {
      this.enqueuePermission(context, pending);
    }
  }

  // 【補足】未回答の権限確認があれば、少し後（1 秒）に再度キューへ積んで思い出させる。
  // モデルが respond_permission を呼べばタイマーは解除される（onFunctionCall 参照）。
  private schedulePermissionReminder(context: CallContext): void {
    if (this.broker.pendingUserRequests.length === 0) return;
    if (context.permissionReminderTimer !== undefined) {
      clearTimeout(context.permissionReminderTimer);
    }
    context.permissionReminderTimer = setTimeout(() => {
      context.permissionReminderTimer = undefined;
      this.enqueuePendingPermissions(context);
    }, PERMISSION_REMINDER_DELAY_MS);
    context.permissionReminderTimer.unref?.();
  }

  private scopedPermissionId(
    backend: BackendHandle,
    requestId: string,
  ): string {
    return `${backend.adaptor}:${requestId}`;
  }

  // 【補足】読み上げ用のタスク名（"The task to …"）。依頼文の最初の 1 文を短く使う。
  private spokenTaskLabel(job: JobRecord | undefined): string {
    if (!job) return 'A task';
    const task = firstSentence(job.task, 80);
    return task ? `The task to ${task}` : 'A task';
  }

  private proactiveTaskContext(task: ProactiveTask): ProactiveTaskContext {
    return { taskId: task.taskId, title: task.title };
  }

  // 【補足】Proactive の変更が実際に確定した応答を記録し、そのタスクを「直前のタスク」として覚える。
  private recordCommittedProactiveMutation(
    context: CallContext,
    responseId: string,
    task?: ProactiveTask,
  ): void {
    context.proactiveCommittedMutationResponses.add(responseId);
    context.recentProactiveTask = task
      ? this.proactiveTaskContext(task)
      : undefined;
  }

  // 【補足】応答が別の応答に置き換えられた（superseded）か、変更ツールが失敗した場合は、
  // 「直前のタスク」を応答開始前の値に戻す（未完了のターンで文脈が失われないように）。
  private restoreAdjacentTaskAfterIncompleteTurn(
    context: CallContext,
    event: RealtimeResponseDoneEvent,
  ): void {
    const failedMutation =
      context.proactiveMutationResponses.has(event.responseId) &&
      !context.proactiveCommittedMutationResponses.has(event.responseId);
    if (event.cancellationReason !== 'superseded' && !failedMutation) return;
    const prior = context.proactiveTaskContextByResponse.get(event.responseId);
    if (prior) context.recentProactiveTask = prior;
  }

  private assertProactiveMutationSucceeded(task: ProactiveTask): void {
    if (task.status === 'failed') {
      throw new Error(task.error || 'Proactive task failed to start.');
    }
  }

  private adjacentProactiveTask(
    context: CallContext,
    responseId: string,
  ): ProactiveTaskContext | undefined {
    return context.proactiveTaskContextByResponse.get(responseId);
  }

  // 【補足】Proactive の「修復（repair）」が必要かを判定する。
  // 状況: ユーザーへの直接応答で、モデルが「タイマーを設定しました」「止めました」などと話したのに、
  // 実際には Proactive 変更ツールを呼んでいなかった。発話内容から意図を検出し（detectProactiveRepairIntent）、
  // 必要なら修復の種類（作成系/取消）を返す。
  private proactiveRepairForResponse(
    context: CallContext,
    event: RealtimeResponseDoneEvent,
    authority: RealtimeResponseAuthority | undefined,
  ): PendingProactiveRepair | undefined {
    if (
      !context.proactive ||
      authority !== 'direct' ||
      !event.inputItemId ||
      event.status !== 'completed' ||
      context.proactiveMutationResponses.has(event.responseId)
    ) {
      return undefined;
    }
    const kind = detectProactiveRepairIntent(
      context.directAssistantTranscripts.get(event.responseId),
    );
    if (!kind) return undefined;
    const adjacentTask = context.proactiveTaskContextByResponse.get(
      event.responseId,
    );
    return {
      kind,
      ...(adjacentTask ? { adjacentTask } : {}),
    };
  }

  // 【補足】Realtime に修復応答を依頼する。修復用の指示と、使ってよいツールを限定して渡す。
  // 受け付けられなければ pendingProactiveRepair に残し、応答が落ち着いた後に再試行する（retryPendingProactiveRepair）。
  private requestProactiveRepair(
    context: CallContext,
    repair: PendingProactiveRepair,
  ): void {
    if (this.active !== context || context.stopping || !context.realtime)
      return;
    const instruction =
      repair.kind === 'cancel'
        ? PROACTIVE_CANCEL_REPAIR_INSTRUCTION
        : PROACTIVE_MUTATION_REPAIR_INSTRUCTION;
    const allowedTools =
      repair.kind === 'cancel'
        ? [CANCEL_PROACTIVE_TASK_TOOL_NAME]
        : PROACTIVE_MUTATION_REPAIR_TOOLS;
    let accepted = false;
    try {
      accepted = context.realtime.requestProactiveRepair(
        instruction,
        allowedTools,
      );
    } catch (error) {
      this.log.write('error', {
        source: 'proactive_repair',
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (accepted) {
      context.pendingProactiveRepair = undefined;
      context.proactiveRepairAwaitingResponse = repair;
      this.debug('proactive.repair_requested', {
        epoch: context.epoch,
        kind: repair.kind,
      });
      return;
    }
    context.pendingProactiveRepair = repair;
    this.debug('proactive.repair_deferred', {
      epoch: context.epoch,
      kind: repair.kind,
    });
  }

  private retryPendingProactiveRepair(context: CallContext): void {
    const repair = context.pendingProactiveRepair;
    if (
      !repair ||
      context.speechInProgress ||
      context.responseInFlight ||
      context.responseAuthorities.size > 0
    )
      return;
    this.requestProactiveRepair(context, repair);
  }

  // 【補足】Proactive タスクが失敗したとき（スケジューラの onTaskFailed）、ユーザーに音声で知らせる。
  // 文面は中国語固定（「この監視は継続できなかったので再設定してください」の意）。タイトルからは
  // 制御文字や括弧類を除去して、プロンプトへの注入を防ぐ。
  private onProactiveTaskFailed(
    context: CallContext,
    task: ProactiveTask,
    error: string,
  ): void {
    this.log.write('error', {
      source: 'proactive_task',
      taskId: task.taskId,
      message: error,
    });
    this.debug('proactive.task_failed', {
      epoch: context.epoch,
      taskId: task.taskId,
      reason: 'task_failed',
      errorChars: error.length,
    });
    if (this.active !== context || context.stopping) return;
    const normalizedTitle = firstSentence(task.title, 80).replace(
      /[\p{C}"“”<>[\]{}]/gu,
      '',
    );
    const notice = normalizedTitle
      ? `“${normalizedTitle}”这项后台监控未能继续运行，请重新设置。`
      : '有一项后台监控未能继续运行，请重新设置。';
    context.injector.enqueue({
      kind: 'error',
      context: `[PROACTIVE_TASK_FAILED] ${notice}`,
      spoken: notice,
    });
  }

  // 【補足】Proactive 応答の終了時に、配信の成否を確定する。戻り値は「Injector の Proactive サイクルを完了させてよいか」。
  // 判定の順序:
  //   1. 配信が無効化されていた → 破棄（false）
  //   2. ユーザーの割り込みでキャンセル → 配信を後回しにして再キュー（false）
  //   3. 応答が失敗 → 配信失敗（false）
  //   4. 理由不明のキャンセル → VAD イベントが遅れて届く可能性を考え、短い猶予タイマー後に失敗扱い（false）
  //   5. ミュート中でも音声は生成された → 配信成功（true）
  //   6. 音声が Host に届いていない → 失敗（false）
  //   7. それ以外 → 成功。再生も完了済みならスケジューラに配信完了を通知（true）
  private settleProactiveResponse(
    context: CallContext,
    event: RealtimeResponseDoneEvent,
  ): boolean {
    const active =
      context.activeProactiveDelivery?.responseId === event.responseId
        ? context.activeProactiveDelivery
        : undefined;
    const delivery = active?.delivery ?? context.pendingProactiveDelivery;
    if (!delivery) return false;

    const deliveryId = delivery.deliveryId;
    const invalidated =
      context.invalidatedProactiveDeliveries.delete(deliveryId);
    const userInterrupted =
      event.cancellationReason === 'user_interrupted' ||
      context.userInterruptedProactiveDeliveries.has(deliveryId);

    if (invalidated) {
      if (context.pendingProactiveDelivery?.deliveryId === deliveryId) {
        context.pendingProactiveDelivery = undefined;
      }
      if (active) {
        this.clearProactiveCancellationGrace(active);
        context.activeProactiveDelivery = undefined;
      }
      context.userInterruptedProactiveDeliveries.delete(deliveryId);
      context.proactiveDeliveries.delete(deliveryId);
      context.injector.abortProactive(deliveryId);
      return false;
    }

    if (
      event.status === 'cancelled' &&
      userInterrupted &&
      !active?.playbackCompleted
    ) {
      this.deferInterruptedProactiveDelivery(context, delivery);
      return false;
    }

    if (event.status === 'failed') {
      this.failProactiveResponse(
        context,
        delivery,
        'Foreground Realtime failed while delivering a Proactive event.',
      );
      return false;
    }

    if (event.status === 'cancelled') {
      if (
        active &&
        !active.playbackCompleted &&
        !context.stopping &&
        event.cancellationReason === undefined
      ) {
        if (active.cancellationGraceTimer === undefined) {
          // Provider cancellation can precede its VAD event. Keep the FIFO
          // closed briefly without treating cancelled playback as completed.
          //
          // 日本語
          // プロバイダーのキャンセルは、VAD イベントより先に届くことがある。キャンセルされた再生を
          // 完了扱いにせず、少しの間だけ FIFO を閉じたままにする。
          active.cancellationGraceTimer = setTimeout(() => {
            if (this.active !== context || context.stopping) return;
            if (context.activeProactiveDelivery !== active) return;
            this.debug('proactive.cancel_grace_expired', {
              epoch: context.epoch,
              taskId: delivery.taskId,
              deliveryId,
              responseId: active.responseId,
            });
            this.failProactiveResponse(
              context,
              delivery,
              'Foreground Realtime cancelled a Proactive event.',
            );
          }, PROACTIVE_CANCELLATION_GRACE_MS);
          active.cancellationGraceTimer.unref?.();
          this.debug('proactive.cancel_grace_wait', {
            epoch: context.epoch,
            taskId: delivery.taskId,
            deliveryId,
            responseId: active.responseId,
            graceMs: PROACTIVE_CANCELLATION_GRACE_MS,
          });
        }
        return false;
      }
      this.failProactiveResponse(
        context,
        delivery,
        'Foreground Realtime cancelled a Proactive event.',
      );
      return false;
    }

    if (active?.outputSuppressed && active.audioProduced) {
      active.responseDone = true;
      context.proactive?.acknowledgeDelivery(delivery);
      context.proactiveDeliveries.delete(deliveryId);
      context.userInterruptedProactiveDeliveries.delete(deliveryId);
      context.activeProactiveDelivery = undefined;
      return true;
    }

    if (!active || (!active.audioForwarded && !active.playbackStarted)) {
      this.failProactiveResponse(
        context,
        delivery,
        'Foreground Realtime completed a Proactive event without audio.',
      );
      return false;
    }

    active.responseDone = true;
    context.userInterruptedProactiveDeliveries.delete(deliveryId);
    if (active.playbackCompleted) {
      context.proactive?.acknowledgeDelivery(delivery);
      context.proactiveDeliveries.delete(deliveryId);
      context.activeProactiveDelivery = undefined;
    }
    return true;
  }

  private clearProactiveCancellationGrace(
    active: ActiveProactiveDelivery | undefined,
  ): boolean {
    if (active?.cancellationGraceTimer === undefined) return false;
    clearTimeout(active.cancellationGraceTimer);
    active.cancellationGraceTimer = undefined;
    return true;
  }

  // 【補足】ユーザーに割り込まれた Proactive 配信を後回しにする。スケジューラで延期（deferDelivery）し、
  // Injector のキュー先頭に戻す（retryProactiveAtFront）。どちらかができなければ配信失敗にする。
  private deferInterruptedProactiveDelivery(
    context: CallContext,
    delivery: ProactiveDelivery,
  ): boolean {
    const deliveryId = delivery.deliveryId;
    if (context.pendingProactiveDelivery?.deliveryId === deliveryId) {
      context.pendingProactiveDelivery = undefined;
    }
    if (context.activeProactiveDelivery?.delivery.deliveryId === deliveryId) {
      this.clearProactiveCancellationGrace(context.activeProactiveDelivery);
      context.activeProactiveDelivery = undefined;
    }
    context.userInterruptedProactiveDeliveries.delete(deliveryId);
    const deferred = context.proactive?.deferDelivery(delivery) === true;
    const requeued =
      deferred &&
      context.injector.retryProactiveAtFront({
        kind: 'proactive',
        context: delivery.event,
        deliveryId,
      });
    if (requeued) {
      this.debug('proactive.delivery_requeued', {
        epoch: context.epoch,
        taskId: delivery.taskId,
        deliveryId,
        reason: 'user_interrupted',
      });
      return true;
    }
    this.failProactiveResponse(
      context,
      delivery,
      'Interrupted Proactive delivery could not be queued again.',
    );
    return false;
  }

  // 【補足】ミュートで Proactive 応答の出力を抑止した場合の処理。音声は生成済みなので配信済みとみなし、
  // 応答も終わっていればスケジューラに完了を通知する。
  private suppressProactiveOutput(
    context: CallContext,
    active: ActiveProactiveDelivery,
  ): void {
    if (active.outputSuppressed) return;
    active.outputSuppressed = true;
    if (active.responseDone) {
      context.proactive?.acknowledgeDelivery(active.delivery);
      context.proactiveDeliveries.delete(active.delivery.deliveryId);
      context.activeProactiveDelivery = undefined;
    }
    // Releasing the Injector can synchronously submit the next FIFO item.
    // Settle the completed delivery above before reopening that gate.
    //
    // 日本語
    // Injector を解放すると、同期的に次の FIFO 項目が送信される可能性がある。
    // そのゲートを再び開く前に、上で完了した配信を確定させておく。
    context.injector.noteOutputSuppressed(true);
  }

  // 【補足】Proactive 配信を失敗として確定する。追跡情報を消し、スケジューラに失敗を通知し（failDelivery）、
  // 出力音声を消して Injector の Proactive サイクルを解放する。
  private failProactiveResponse(
    context: CallContext,
    delivery: ProactiveDelivery,
    error: string,
  ): void {
    const deliveryId = delivery.deliveryId;
    if (context.pendingProactiveDelivery?.deliveryId === deliveryId) {
      context.pendingProactiveDelivery = undefined;
    }
    if (context.activeProactiveDelivery?.delivery.deliveryId === deliveryId) {
      this.clearProactiveCancellationGrace(context.activeProactiveDelivery);
      context.activeProactiveDelivery = undefined;
    }
    context.invalidatedProactiveDeliveries.delete(deliveryId);
    context.userInterruptedProactiveDeliveries.delete(deliveryId);
    context.proactiveDeliveries.delete(deliveryId);
    context.proactive?.failDelivery(delivery, error);
    context.playbackSuppressed = true;
    this.host.clearOutput(context.epoch);
    context.injector.noteOutputCleared();
    context.injector.abortProactive(deliveryId);
  }

  // 【補足】スケジューラ（proactive/scheduler.ts）の onEvent から呼ばれ、Proactive のお知らせを Injector に積む。
  // 戻り値 false はスケジューラに「受け付けられなかった」と伝える（通話外・停止中など）。
  private enqueueProactiveDelivery(
    context: CallContext,
    delivery: ProactiveDelivery,
  ): boolean {
    if (this.active !== context || context.stopping || !context.realtime) {
      return false;
    }
    context.proactiveDeliveries.set(delivery.deliveryId, delivery);
    const accepted = context.injector.enqueue({
      kind: 'proactive',
      context: delivery.event,
      deliveryId: delivery.deliveryId,
    });
    if (!accepted) {
      context.proactiveDeliveries.delete(delivery.deliveryId);
    }
    return accepted;
  }

  // 【補足】スケジューラ側で配信が不要になった（タスク取消など）ときの処理。配信がどの段階にあるかで分岐する:
  //   1. まだ Injector のキュー内 → 取り除くだけ
  //   2. 送信済みで応答 ID 未割り当て（pending）→ 無効化の印だけ付け、onResponseCreated でキャンセルする
  //   3. 応答中（active）→ 出力を消し、応答をキャンセルする（猶予タイマー中なら既にキャンセル済み）
  private invalidateProactiveDelivery(
    context: CallContext,
    delivery: ProactiveDelivery,
  ): void {
    if (this.active !== context) return;
    if (context.injector.retractProactive(delivery.deliveryId)) {
      context.proactiveDeliveries.delete(delivery.deliveryId);
      context.userInterruptedProactiveDeliveries.delete(delivery.deliveryId);
      return;
    }
    if (context.pendingProactiveDelivery?.deliveryId === delivery.deliveryId) {
      context.invalidatedProactiveDeliveries.add(delivery.deliveryId);
      // Keep the Injector cycle closed until the provider assigns this
      // already-submitted request a response id. Releasing it here could let
      // the next FIFO item overwrite pendingProactiveDelivery and claim the
      // cancelled response.
      //
      // 日本語
      // プロバイダーがこの送信済み要求に応答 ID を割り当てるまで、Injector のサイクルは閉じたままにする。
      // ここで解放すると、次の FIFO 項目が pendingProactiveDelivery を上書きし、
      // キャンセルされた応答を自分のものとして扱ってしまう可能性がある。
      return;
    }
    if (
      context.activeProactiveDelivery?.delivery.deliveryId ===
      delivery.deliveryId
    ) {
      const responseAlreadyCancelled = this.clearProactiveCancellationGrace(
        context.activeProactiveDelivery,
      );
      context.activeProactiveDelivery = undefined;
      context.proactiveDeliveries.delete(delivery.deliveryId);
      context.userInterruptedProactiveDeliveries.delete(delivery.deliveryId);
      context.playbackSuppressed = true;
      this.host.clearOutput(context.epoch);
      context.injector.noteOutputCleared();
      context.injector.abortProactive(delivery.deliveryId);
      if (!responseAlreadyCancelled) context.realtime?.cancelResponse();
    }
  }

  // 【補足】Proactive の画面監視や記憶機能のために、画面/カメラを 1 枚キャプチャする（on-demand モード時のみ）。
  // キャプチャの完了を待つ間に通話や映像設定が変わったら、結果を捨てて undefined を返す。
  private async captureObserverVision(
    context: CallContext,
    screenScope?: 'display',
  ): Promise<string | undefined> {
    if (
      this.active !== context ||
      context.stopping ||
      context.visualInput.mode !== 'on-demand'
    ) {
      return undefined;
    }
    const visualInput = context.visualInput;
    const source = visualInput.source;
    const capture = await this.captureVisualContext(
      context,
      false,
      source === 'screen' ? screenScope : undefined,
    );
    if (
      this.active !== context ||
      context.stopping ||
      context.visualInput.mode !== 'on-demand' ||
      context.visualInput !== visualInput ||
      capture.source !== source
    ) {
      return undefined;
    }
    if (capture.screenScope === 'display' && capture.displayId)
      this.observeDisplay(context, capture.displayId);
    return capture.image;
  }

  // 【補足】キャプチャ対象のディスプレイが変わったら、保留フレームと Proactive の映像状態をリセットする
  // （別画面の映像を連続したものとして比較しないため）。
  private observeDisplay(context: CallContext, displayId: string): void {
    const normalized = displayId.toLowerCase();
    if (context.observedDisplayId && context.observedDisplayId !== normalized) {
      context.queuedVisualFrame = undefined;
      context.proactive?.resetVisualSource();
    }
    context.observedDisplayId = normalized;
  }

  // 【補足】Host に画面キャプチャを依頼する。同時に複数のキャプチャが走らないよう、visualCaptureTail で
  // Promise を数珠つなぎにして直列化する（前のキャプチャが成功・失敗どちらで終わっても次を開始する）。
  // persistAsset=true は、キャプチャ画像をファイルとして残し handoff で参照できるようにする指定。
  private captureVisualContext(
    context: CallContext,
    persistAsset: boolean,
    screenScope?: 'display',
  ): Promise<LiveVisualCapture> {
    const visualInput = context.visualInput;
    const beginCapture = () => {
      if (
        this.active !== context ||
        context.stopping ||
        context.visualInput.mode !== 'on-demand' ||
        context.visualInput !== visualInput
      ) {
        throw new Error('Visual capture is no longer available.');
      }
      return this.host.captureVisualContext(context.callId, {
        persistAsset,
        ...(screenScope ? { screenScope } : {}),
      });
    };
    const capture = context.visualCaptureTail
      ? context.visualCaptureTail.then(beginCapture)
      : beginCapture();
    const tail = capture.then(
      () => undefined,
      () => undefined,
    );
    context.visualCaptureTail = tail;
    void tail.then(() => {
      if (context.visualCaptureTail === tail) {
        context.visualCaptureTail = undefined;
      }
    });
    return capture;
  }

  // -- injection sinks -------------------------------------------------------
  // -- Injector の出力先（sink）。Realtime セッションへの実際の送信を行う --
  // 【補足】いずれも通話が現在のもので、接続済み・停止中でないときだけ送る。送信失敗（例外含む）は false を返し、
  // Injector が後で再試行する。
  // - injectContext: 無音コンテキスト（sendBackendContext）
  // - injectSpeech: 指定文の読み上げ依頼（speakToUser）
  // - injectProactiveEvent: Proactive イベントへの応答依頼（respondToProactiveEvent）

  private injectContext(context: CallContext, text: string): boolean {
    if (this.active !== context || !context.realtime || context.stopping) {
      return false;
    }
    try {
      return context.realtime.sendBackendContext(text);
    } catch {
      return false;
    }
  }

  private injectSpeech(context: CallContext, text: string): boolean {
    if (this.active !== context || !context.realtime || context.stopping) {
      return false;
    }
    try {
      return context.realtime.speakToUser(text);
    } catch {
      return false;
    }
  }

  private injectProactiveEvent(context: CallContext, event: string): boolean {
    if (this.active !== context || !context.realtime || context.stopping) {
      return false;
    }
    try {
      return context.realtime.respondToProactiveEvent(event);
    } catch {
      return false;
    }
  }

  // 【補足】映像入力の設定（送信元とモード）を、無音コンテキストとしてモデルへ伝える。
  private sendVisualSettings(context: CallContext): void {
    try {
      const sent = context.realtime?.sendBackendContext(
        `[VISUAL_INPUT] source=${context.visualInput.source} mode=${context.visualInput.mode}.`,
      );
      this.debug('visual.settings_forwarded', {
        epoch: context.epoch,
        source: context.visualInput.source,
        mode: context.visualInput.mode,
        sent: sent === true,
      });
    } catch (error) {
      this.debug('visual.settings_forwarded', {
        epoch: context.epoch,
        source: context.visualInput.source,
        mode: context.visualInput.mode,
        sent: false,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 【補足】映像フレーム（base64 画像）を Realtime へ送る。拒否・例外はデバッグログだけ残して false を返す。
  private forwardVisualFrame(
    context: CallContext,
    source: LiveVisualSource,
    image: string,
  ): boolean {
    try {
      const accepted = context.realtime?.pushImage(image) ?? false;
      this.debug(accepted ? 'visual.frame_forwarded' : 'visual.frame_dropped', {
        epoch: context.epoch,
        source,
        bytes: Buffer.byteLength(image, 'base64'),
        ...(accepted ? {} : { reason: 'realtime_rejected' }),
      });
      return accepted;
    } catch (error) {
      this.debug('visual.frame_dropped', {
        epoch: context.epoch,
        source,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private debug(event: string, details: Record<string, unknown>): void {
    try {
      this.logger.debug(`${event} ${JSON.stringify(details)}`);
    } catch {
      // A diagnostic sink must not interrupt background observation or calls.
      // 診断用の出力先が、バックグラウンドの監視や通話を中断させてはいけない。
    }
  }

  // -- teardown ---------------------------------------------------------------
  // -- 後始末（通話の終了処理） --

  // 【補足】停止ドレインが終わったときの処理。コンテキストを片付け、stop() が返した Promise を解決する。
  private finishStop(
    context: CallContext,
    outcome: void | { error: string },
  ): void {
    const resolve = context.stopResolve;
    context.stopResolve = undefined;
    this.cleanupContext(context);
    this.log.write('session.end', {
      callId: context.callId,
      ...(outcome && 'error' in outcome ? { error: outcome.error } : {}),
    });
    resolve?.(outcome);
  }

  // 【補足】通話コンテキストの全リソースを解放する（停止完了・接続失敗・致命的エラー・新しい通話開始時に呼ばれる）。
  // タイマー、Proactive スケジューラ、記憶セッション、Injector、Realtime 接続を閉じ、追跡用の Map/Set を空にする。
  // 何度呼んでも安全なように書かれている。
  private cleanupContext(context: CallContext): void {
    this.clearProactiveCancellationGrace(context.activeProactiveDelivery);
    this.detachMemory(context);
    if (this.active === context) {
      this.active = undefined;
      this.options.memory?.setLocked(false);
    }
    if (context.permissionReminderTimer !== undefined) {
      clearTimeout(context.permissionReminderTimer);
      context.permissionReminderTimer = undefined;
    }
    context.proactive?.dispose();
    context.proactive = undefined;
    context.proactiveDeliveries.clear();
    context.invalidatedProactiveDeliveries.clear();
    context.userInterruptedProactiveDeliveries.clear();
    context.recentProactiveTask = undefined;
    context.proactiveTaskContextByResponse.clear();
    context.proactiveMutationResponses.clear();
    context.proactiveCommittedMutationResponses.clear();
    context.directAssistantTranscripts.clear();
    context.pendingToolCalls.clear();
    context.pendingProactiveRepair = undefined;
    context.proactiveRepairAwaitingResponse = undefined;
    context.proactiveRepairReceiptPending = false;
    context.pendingProactiveDelivery = undefined;
    context.activeProactiveDelivery = undefined;
    context.injector.dispose();
    try {
      context.realtime?.close({ discardPendingInput: true });
    } catch {
      /* already closed */
      // 既に閉じている
    }
    // A stop() waiter must never be left hanging when the context is torn
    // down through another path (daemon shutdown, fatal error).
    //
    // 日本語
    // stop() の待ち手を、別の経路（デーモン終了、致命的エラー）でコンテキストが破棄されたときに
    // 永遠に待たせたままにしてはいけない。
    const resolve = context.stopResolve;
    context.stopResolve = undefined;
    resolve?.(undefined);
  }

  // 【補足】現在の通話があれば片付ける（start() の冒頭と dispose() から呼ばれる）。
  private closeActive(): void {
    const context = this.active;
    if (!context) return;
    this.cleanupContext(context);
  }
}
