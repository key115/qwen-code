/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live Voice の 1 回の「通話（call）」を管理する LiveSessionCoordinator を定義する。
// 構成要素の関係:
// - Host（ブラウザの Web Shell ページ、またはネイティブ macOS Host）: マイク音声を送り、合成音声・字幕・状態を表示する。
//   このクラスからは LiveSessionHostControl（実体は ./live-host-coordinator.ts の LiveHostCoordinator）として操作する。
// - Realtime セッション（./qwen-realtime-session.ts）: DashScope Realtime API との WebSocket 接続。音声認識・
//   音声応答・「委任（delegate）」ツール呼び出しを行う音声モデル。
// - コーディネーターセッション: ACP ブリッジ上の通常の Qwen Code セッション。音声モデルが実作業を委任すると
//   ここにプロンプトを送り（runCoordinatorTurn）、結果を音声モデルへ返す。会話記録もここに保存される。
// - ワーカー: コーディネーターが create_sub_session で作ったサブセッション（Host に一覧表示する）。
// 主な呼び出し元: packages/cli/src/serve/server.ts（liveCoordinator.setHandlers の onStart/onStop/onInputAudio/
// onScreenFeed、speakToUser ハンドラー、終了時の dispose）。
// 【補足】非同期イベントが多いため、「この通話がまだ有効か（isActive）」「このソケット世代が現役か
// （isCurrentSocket）」を各コールバックの冒頭で確認し、古い通話・古い接続からのイベントを無視する設計。

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  escapeXml,
  stripTerminalControlSequences,
  type SessionListItem,
} from '@qwen-code/qwen-code-core';
import type {
  AcpSessionBridge,
  BridgeSession,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  SessionArchivedError,
  SessionNotFoundError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  buildQwenRealtimeInstructions,
  openQwenRealtimeSession,
  QwenRealtimeError,
  type QwenRealtimeCallbacks,
  type RealtimeCloseInfo,
  type QwenRealtimeSession,
  type RealtimeDelegateCall,
  type RealtimeOutputTextEvent,
  type RealtimeTranscriptEntry,
} from './qwen-realtime-session.js';
import type {
  LiveScreenFeedMessage,
  LiveScreenFeedPhase,
  LiveProviderReadiness,
  LiveSessionLocator,
} from './types.js';
import { buildRealtimeStartupContext } from './realtime-startup-context.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { LiveProviderCredential } from './provider-credentials.js';
import {
  isCompatibleLiveSessionSource,
  LIVE_SESSION_SOURCE_PREFIX,
} from '../../runtime/live-session-source.js';
import { normalizeSessionIdForLookup } from '../../config/session-id.js';
import { getErrorMessage } from '../../utils/errors.js';

export { LIVE_SESSION_SOURCE_PREFIX } from '../../runtime/live-session-source.js';

// 【補足】各種上限・タイムアウト:
// - MAX_COORDINATOR_REQUEST_CHARS / RESULT_CHARS: 委任プロンプト・結果テキストの最大長
// - COORDINATOR_TURN_TIMEOUT_MS: コーディネーター 1 ターンの最大時間（10 分）
// - BACKEND_CONTEXT_FLUSH_MS: エージェントの途中メッセージを音声モデルへまとめて送る間隔
// - DEFAULT_GRACEFUL_STOP_DRAIN_MS: 通話停止時に最後の発話の確定を待つ最大時間
// - SESSION_SCAN_SIZE: 再開候補セッションを探す際の 1 ページの件数
// - MAX_LIVE_CAPTION_CHARS: 字幕の最大長
const MAX_COORDINATOR_REQUEST_CHARS = 32_000;
const MAX_COORDINATOR_RESULT_CHARS = 48_000;
const COORDINATOR_TURN_TIMEOUT_MS = 10 * 60_000;
const BACKEND_CONTEXT_FLUSH_MS = 200;
const DEFAULT_GRACEFUL_STOP_DRAIN_MS = 5_000;
const SESSION_SCAN_SIZE = 100;
const MAX_LIVE_CAPTION_CHARS = 8_192;

// 【補足】診断ログ。環境変数 QWEN_LIVE_DIAGNOSTICS=1 のときだけ、1 行 1 JSON で stderr に出力する。
function writeLiveDiagnostic(
  event: string,
  details: Readonly<Record<string, string | number | boolean | undefined>>,
): void {
  if (process.env['QWEN_LIVE_DIAGNOSTICS'] !== '1') return;
  process.stderr.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      source: 'live-session',
      event,
      ...details,
    })}\n`,
  );
}

// 【補足】診断用の音声キャプチャ（生 PCM をファイルへ保存し、バイト数と SHA-256 を記録する）。
// provider-output はモデルの出力音声、daemon-input はデーモンが受け取ったマイク音声。
interface LiveAudioCapture {
  source: 'provider-output' | 'daemon-input';
  path: string;
  stream: ReturnType<typeof createWriteStream>;
  hash: ReturnType<typeof createHash>;
  bytes: number;
}

// 【補足】QWEN_LIVE_DIAGNOSTICS=1 かつ QWEN_LIVE_DIAGNOSTICS_DIR 指定時だけキャプチャファイルを開く。
// ディレクトリは 0o700、ファイルは 0o600（所有者のみ）で作成し、'wx' フラグで既存ファイルの上書きを防ぐ。
// 識別子は英数字等以外を '_' に置換してパストラバーサルを防ぐ。失敗しても通話を妨げないよう undefined を返す。
function openLiveAudioCapture(
  source: LiveAudioCapture['source'],
  identifier: string,
): LiveAudioCapture | undefined {
  const directory = process.env['QWEN_LIVE_DIAGNOSTICS_DIR'];
  if (process.env['QWEN_LIVE_DIAGNOSTICS'] !== '1' || !directory?.trim()) {
    return undefined;
  }
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const safeIdentifier = identifier.replace(/[^A-Za-z0-9_-]/g, '_');
    const path = join(
      directory,
      `${source}-${Date.now()}-${safeIdentifier}.pcm`,
    );
    const stream = createWriteStream(path, { flags: 'wx', mode: 0o600 });
    stream.on('error', () => undefined);
    return { source, path, stream, hash: createHash('sha256'), bytes: 0 };
  } catch {
    return undefined;
  }
}

// 【補足】キャプチャを閉じ、保存したバイト数とハッシュを診断ログに書く。
function closeLiveAudioCapture(
  capture: LiveAudioCapture | undefined,
  reason: string,
): void {
  if (!capture) return;
  capture.stream.end();
  writeLiveDiagnostic('audio_capture_closed', {
    captureSource: capture.source,
    path: capture.path,
    bytes: capture.bytes,
    sha256: capture.hash.digest('hex'),
    reason,
  });
}

// 【補足】このクラスから Host 側（UI）を操作するためのインターフェース。実装は LiveHostCoordinator。
// 多くのメソッドは epoch（通話の世代番号）を受け取り、現在の通話と一致しなければ無視して false を返す。メソッド名に `?` が付いたもの（setScreenFeedState? など）は実装が任意のオプショナルメソッド。
export interface LiveSessionHostControl {
  setScreenFeedState?(
    epoch: number,
    feedId: string,
    phase: LiveScreenFeedPhase,
    message?: string,
  ): boolean;
  setCallState(
    epoch: number,
    state:
      | 'starting'
      | 'listening'
      | 'thinking'
      | 'speaking'
      | 'stopping'
      | 'error',
  ): boolean;
  setCoordinator(epoch: number, locator: LiveSessionLocator): boolean;
  setPendingPermission(epoch: number, pending: boolean): boolean;
  setWorkers(epoch: number, workers: readonly LiveSessionLocator[]): boolean;
  sendOutputAudio(epoch: number, pcm16: Uint8Array): boolean;
  clearOutput(epoch: number): void;
  failCall(epoch: number, message?: string): boolean;
  setProviderReachability(readiness?: LiveProviderReadiness): void;
  setTranscript?(epoch: number, transcript: string): boolean;
  setCaption(epoch: number, caption: string): boolean;
  setStatusText(epoch: number, statusText?: string): boolean;
}

// 【補足】コンストラクタに注入する依存（server.ts で生成）。
// - getProviderCredential: Realtime API の資格情報（provider-credentials.ts で解決）
// - materializeConversationDirectory / discardEmptyConversationDirectory: Live 会話ごとの隔離ディレクトリの作成・破棄
// - openRealtimeSession / listRecentSessions: テストで差し替え可能にするためのフック
// - interruptTaskWaits: 委任の実行中にユーザーの追加指示（steering）が来たとき、LiveTaskService の
//   wait_threads 待機を打ち切る（handleSteering から呼ばれる）
export interface LiveSessionCoordinatorOptions {
  host: LiveSessionHostControl;
  ensureConversationRuntime: () => Promise<WorkspaceRuntime>;
  workspaceRegistry: WorkspaceRegistry;
  getProviderCredential: () => LiveProviderCredential;
  materializeConversationDirectory: (sessionId: string) => Promise<string>;
  discardEmptyConversationDirectory: (sessionId: string) => Promise<unknown>;
  openRealtimeSession?: typeof openQwenRealtimeSession;
  listRecentSessions?: (
    runtime: WorkspaceRuntime,
  ) => Promise<readonly SessionListItem[]>;
  interruptTaskWaits?: (callerSessionId: string) => void;
  coordinatorTurnTimeoutMs?: number;
  gracefulStopDrainMs?: number;
}

// 【補足】1 回の通話の全状態。start() で作られ、終了時に破棄される。主なフィールド:
// - epoch / callId: Host 側と共有する通話の識別子。mode は前回の Live 会話を再開するか新規か
// - callAbort: 通話全体の中断。turnAborts: 実行中のコーディネーターターンの中断
// - realtime / realtimeGeneration / connectedGeneration: 現在の Realtime 接続とその世代番号
// - coordinator* : コーディネーターセッションの位置・作成中 Promise・リース・状態フラグ
// - workers / workerIds / pendingWorkerIds: コーディネーターが作ったサブセッション
// - delegateAdmissions / activeHandoff: 音声モデルからの委任呼び出しの受理状態と実行中の委任
// - *InputTranscripts / speechInProgress / inputCommitPending 等: ユーザー発話の認識状況
// - outputCaption*: 字幕表示の状態
// - stopping / stopCompletion / finishStop / stopDrainTimer / stopFinalizing: 段階的（graceful）停止の状態
// - transcriptPersistence: 会話記録の保存処理を直列化する Promise チェーン
interface LiveCallContext {
  screenFeed?: {
    id: string;
    phase: 'starting' | 'streaming';
    pendingImage?: string;
    lastSentAt?: number;
    timer?: ReturnType<typeof setTimeout>;
  };
  epoch: number;
  callId: string;
  mode: 'resume' | 'new';
  callAbort: AbortController;
  turnAborts: Set<AbortController>;
  credential?: LiveProviderCredential;
  runtime?: WorkspaceRuntime;
  runtimePromise?: Promise<WorkspaceRuntime>;
  realtime?: QwenRealtimeSession;
  realtimeGeneration: number;
  connectedGeneration?: number;
  resumeCandidate?: SessionListItem;
  coordinator?: LiveSessionLocator;
  coordinatorPromise?: Promise<LiveSessionLocator>;
  coordinatorLease?: BridgeSession;
  coordinatorFresh: boolean;
  coordinatorPromptAdmitted: boolean;
  coordinatorEstablished: boolean;
  observerAbort?: AbortController;
  pendingPermissionRequestIds: Set<string>;
  workers: LiveSessionLocator[];
  workerIds: Set<string>;
  pendingWorkerIds: Set<string>;
  delegatesInFlight: number;
  delegateAdmissions: Map<string, DelegateAdmission>;
  activeHandoff?: ActiveHandoff;
  flushBackendContext?: () => void;
  completedInputTranscripts: Map<string, string>;
  partialInputTranscripts: Map<string, string>;
  activePartialInputItemId?: string;
  responseInFlight: boolean;
  speechInProgress: boolean;
  inputCommitPending: boolean;
  inputAwaitingResponse: boolean;
  outputCaption: string;
  outputCaptionResponseId?: string;
  outputCaptionSource?: RealtimeOutputTextEvent['source'];
  realtimeInstructions?: string;
  stopping: boolean;
  stopCompletion?: Promise<void | { error: string }>;
  finishStop?: (outcome?: { error: string }) => void;
  diagnosticInputCapture?: LiveAudioCapture;
  transcriptPersistence: Promise<void>;
  pendingCommittedInputItemIds: Set<string>;
  unattributedCommittedInputCount: number;
  stopDrainTimer?: ReturnType<typeof setTimeout>;
  stopFinalizing?: boolean;
}

// 【補足】委任 1 件の受理状態。scheduled → dispatching → admitted / cancelled と遷移する。
// promise はコーディネーターにプロンプトが受理されたか（true）否か（false）で一度だけ解決する。
interface DelegateAdmission {
  state: 'scheduled' | 'dispatching' | 'admitted' | 'cancelled';
  promise: Promise<boolean>;
  settle: (admitted: boolean) => void;
}

// 【補足】実行中の委任（ハンドオフ）。その間に来た追加の委任は「割り込み指示（steering）」として扱われ、
// turnComplete でこのターンの終了を待てる。
interface ActiveHandoff {
  callId: string;
  generation: number;
  source: QwenRealtimeSession;
  admission: DelegateAdmission;
  turnComplete: Promise<void>;
  finishTurn: () => void;
}

// 【補足】外から一度だけ解決できる Promise（Deferred パターン）を作る。`let resolve!:` の `!` は
// 「後で必ず代入される」と TypeScript に伝える明確な代入アサーション（definite assignment assertion）。
function createTurnCompletion(): Pick<
  ActiveHandoff,
  'turnComplete' | 'finishTurn'
> {
  let resolve!: () => void;
  let settled = false;
  return {
    turnComplete: new Promise<void>((next) => {
      resolve = next;
    }),
    finishTurn: () => {
      if (settled) return;
      settled = true;
      resolve();
    },
  };
}

// 【補足】DelegateAdmission の生成（同じく Deferred パターン。settle は 2 回目以降無視）。
function createDelegateAdmission(): DelegateAdmission {
  let resolve!: (admitted: boolean) => void;
  let settled = false;
  const admission: DelegateAdmission = {
    state: 'scheduled',
    promise: new Promise<boolean>((next) => {
      resolve = next;
    }),
    settle: (admitted) => {
      if (settled) return;
      settled = true;
      resolve(admitted);
    },
  };
  return admission;
}

// 【補足】runCoordinatorTurn() の結果: エージェントの応答テキストと停止理由。
interface CollectedTurn {
  text: string;
  stopReason: string;
}

function errorMessage(error: unknown): string {
  // The ACP bridge rejects with the JSON-RPC error object itself rather than an
  // Error, and `String()` renders that as "[object Object]", hiding the cause
  // from everything downstream: the call banner, the provider blocker and the
  // daemon log. `getErrorMessage` reads `message` off such an object.
  //
  // 日本語
  // ACP ブリッジは Error ではなく JSON-RPC のエラーオブジェクトそのもので reject する。
  // `String()` はそれを "[object Object]" と表示してしまい、通話バナー・プロバイダーのブロッカー表示・
  // デーモンログなど下流のすべてから原因が見えなくなる。`getErrorMessage` はそのようなオブジェクトから
  // `message` を読み取る。
  // 【補足】さらに端末制御シーケンスを除去し、500 文字に切り詰める。
  return stripTerminalControlSequences(getErrorMessage(error)).slice(0, 500);
}

// 【補足】Realtime 接続失敗の分類。provider_config（設定不備）は Host の準備状況に「利用不可」として表示し、
// provider_unreachable（一時的な到達不能）はブロッカーとして残さない（failContext 参照）。
type ProviderFailureBlocker =
  | 'provider_config'
  | 'provider_unreachable'
  | undefined;

function providerFailureBlocker(error: unknown): ProviderFailureBlocker {
  if (!(error instanceof QwenRealtimeError)) return undefined;
  if (error.kind === 'configuration') return 'provider_config';
  if (error.kind === 'transient') return 'provider_unreachable';
  return undefined;
}

// 【補足】ここから下はブリッジイベント（ACP の session_update 通知など）から必要な値を安全に取り出す
// ヘルパー群。データは unknown 型なので、オブジェクトか・配列でないかを都度確認してから読む。
// sessionUpdate: session_update イベントの update 部分を返す。
function sessionUpdate(
  event: BridgeEvent,
): Record<string, unknown> | undefined {
  if (event.type !== 'session_update') return undefined;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return undefined;
  const update = (data as Record<string, unknown>)['update'];
  return update && typeof update === 'object' && !Array.isArray(update)
    ? (update as Record<string, unknown>)
    : undefined;
}

// 【補足】update._meta.source（例: 'background_notification'）を返す。
function updateSource(update: Record<string, unknown>): string | undefined {
  const meta = update['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta))
    return undefined;
  const source = (meta as Record<string, unknown>)['source'];
  return typeof source === 'string' ? source : undefined;
}

// 【補足】update._meta.qwenDiscreteMessage === true か（ターンの回答ではない独立メッセージ）。
function isDiscreteMessageUpdate(update: Record<string, unknown>): boolean {
  const meta = update['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  return (meta as Record<string, unknown>)['qwenDiscreteMessage'] === true;
}

// 【補足】update._meta.backgroundTask.taskId を返す（バックグラウンド通知の発生元タスク）。
function updateBackgroundTaskId(
  update: Record<string, unknown>,
): string | undefined {
  const meta = update['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return undefined;
  }
  const backgroundTask = (meta as Record<string, unknown>)['backgroundTask'];
  if (
    !backgroundTask ||
    typeof backgroundTask !== 'object' ||
    Array.isArray(backgroundTask)
  ) {
    return undefined;
  }
  const taskId = (backgroundTask as Record<string, unknown>)['taskId'];
  return typeof taskId === 'string' ? taskId : undefined;
}

// 【補足】update.content.text を返す（無ければ空文字）。
function updateText(update: Record<string, unknown>): string {
  const content = update['content'];
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return '';
  }
  const text = (content as Record<string, unknown>)['text'];
  return typeof text === 'string' ? text : '';
}

// 【補足】上限（MAX_COORDINATOR_RESULT_CHARS）を超えないように文字列を連結する。
function appendBounded(current: string, chunk: string): string {
  if (current.length >= MAX_COORDINATOR_RESULT_CHARS) return current;
  return `${current}${chunk.slice(0, MAX_COORDINATOR_RESULT_CHARS - current.length)}`;
}

// 【補足】トップレベル（親なし）で、Live 用のソース情報を持つセッションか（再開候補の判定）。
function isCompatibleLiveSession(item: SessionListItem): boolean {
  return (
    item.parentSessionId === undefined &&
    isCompatibleLiveSessionSource({
      sourceType: item.sourceType,
      sourceId: item.sourceId,
    })
  );
}

// 【補足】コーディネーターへ送るモデル向けプロンプトを XML 風のタグで組み立てる。
// 音声モデルからの依頼文と、直近の音声会話の書き起こし（transcript_delta）を含める。
// escapeXml でタグの偽装（プロンプトインジェクション）を防ぎ、長さも上限で切る。
function buildDelegationPrompt(
  request: string,
  activeTranscript: readonly RealtimeTranscriptEntry[],
): string {
  const boundedRequest = request.slice(0, MAX_COORDINATOR_REQUEST_CHARS);
  const transcriptDelta = activeTranscript
    .map((entry) => `${entry.role}: ${entry.text}`)
    .join('\n')
    .slice(0, MAX_COORDINATOR_REQUEST_CHARS);
  return [
    '<realtime_delegation>',
    `  <input>${escapeXml(boundedRequest)}</input>`,
    ...(transcriptDelta
      ? [`  <transcript_delta>${escapeXml(transcriptDelta)}</transcript_delta>`]
      : []),
    '</realtime_delegation>',
  ].join('\n');
}

// 【補足】create_sub_session ツール（組み込み）の完了イベントから、作成されたサブセッション id を取り出す。
// rawOutput は `[先頭8文字](qwen-session://<id>) started|completed...` 形式で、正規表現で厳密に検証し、
// 表示用の短縮 id が実 id の先頭 8 文字と一致する場合のみ受け付ける（偽装出力の誤認防止）。
function workerIdFromEvent(event: BridgeEvent): string | undefined {
  const update = sessionUpdate(event);
  if (
    update?.['sessionUpdate'] !== 'tool_call_update' ||
    update['status'] !== 'completed'
  ) {
    return undefined;
  }
  const meta = update['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return undefined;
  }
  const metaRecord = meta as Record<string, unknown>;
  if (
    metaRecord['toolName'] !== 'create_sub_session' ||
    metaRecord['provenance'] !== 'builtin'
  ) {
    return undefined;
  }
  const rawOutput = update['rawOutput'];
  if (typeof rawOutput !== 'string') return undefined;
  const match =
    /^\[([A-Za-z0-9._:-]{1,8})\]\(qwen-session:\/\/([A-Za-z0-9._:-]{1,128})\) (?:started|completed(?: \(stopReason: [A-Za-z0-9._:-]{1,64}\))?)$/.exec(
      rawOutput,
    );
  if (!match?.[1] || !match[2] || match[1] !== match[2].slice(0, 8)) {
    return undefined;
  }
  return match[2];
}

// 【補足】ツール実行の権限確認の発生/解決イベントを { requestId, pending } に変換する。
// ユーザーへの質問（qwenInteractionKind='user_question'）は権限確認ではないので除外する。
function toolPermissionEvent(
  event: BridgeEvent,
): { requestId: string; pending: boolean } | undefined {
  if (
    event.type !== 'permission_request' &&
    event.type !== 'permission_resolved'
  ) {
    return undefined;
  }
  if (
    typeof event.data !== 'object' ||
    event.data === null ||
    Array.isArray(event.data)
  ) {
    return undefined;
  }
  const data = event.data as Record<string, unknown>;
  const requestId = data['requestId'];
  if (typeof requestId !== 'string' || requestId.length > 256) return undefined;
  if (event.type === 'permission_request') {
    const toolCall = data['toolCall'];
    if (
      typeof toolCall === 'object' &&
      toolCall !== null &&
      !Array.isArray(toolCall)
    ) {
      const meta = (toolCall as Record<string, unknown>)['_meta'];
      if (
        typeof meta === 'object' &&
        meta !== null &&
        !Array.isArray(meta) &&
        (meta as Record<string, unknown>)['qwenInteractionKind'] ===
          'user_question'
      ) {
        return undefined;
      }
    }
  }
  return { requestId, pending: event.type === 'permission_request' };
}

// 【補足】Live 通話のコーディネーター本体。同時に有効な通話は active の 1 つだけ。
// inFlightTurnAborts: 全通話のターン中断（dispose 時に一括中断）。
// closedCoordinatorSessionIds: 終了した通話のコーディネーターセッション id。終了後に届いた
// speakToUser を例外ではなく false で静かに拒否するために覚えておく。
export class LiveSessionCoordinator {
  private readonly openRealtime: typeof openQwenRealtimeSession;
  private readonly turnTimeoutMs: number;
  private readonly gracefulStopDrainMs: number;
  private readonly inFlightTurnAborts = new Set<AbortController>();
  private readonly closedCoordinatorSessionIds = new Set<string>();
  private active?: LiveCallContext;

  constructor(private readonly options: LiveSessionCoordinatorOptions) {
    this.openRealtime = options.openRealtimeSession ?? openQwenRealtimeSession;
    this.turnTimeoutMs =
      options.coordinatorTurnTimeoutMs ?? COORDINATOR_TURN_TIMEOUT_MS;
    this.gracefulStopDrainMs = Math.max(
      1,
      options.gracefulStopDrainMs ?? DEFAULT_GRACEFUL_STOP_DRAIN_MS,
    );
  }

  // 【補足】Host からの画面共有メッセージを処理する（start / frame / stop）。
  // - start: 既存の共有を止め、音声モデルに「画面共有開始。画像は受動的な文脈であり、それだけで発話しない」
  //   と伝えてから starting 状態にする
  // - frame: 最新画像を pendingImage に保持するだけ（実際の送信はマイク音声と一緒に forwardScreenFrame で行う）
  // - stop: 共有を終了
  // 15 秒間フレームが来なければエラーとして共有を止める（armScreenFeedTimeout）。
  handleScreenFeed(message: LiveScreenFeedMessage): void {
    const context = this.active;
    if (
      !context ||
      !this.isActive(context) ||
      context.stopping ||
      context.epoch !== message.epoch
    )
      return;
    if (message.type === 'host.screen_feed_start') {
      this.stopScreenFeed(context);
      if (!context.realtime) {
        this.options.host.setScreenFeedState?.(
          context.epoch,
          message.feedId,
          'error',
          'The Live conversation is not ready.',
        );
        return;
      }
      context.screenFeed = { id: message.feedId, phase: 'starting' };
      try {
        if (
          !context.realtime.sendBackendContext(
            '[SCREEN_SHARE] Screen sharing started. New images are passive screen context for this voice conversation. Do not speak or act just because sharing started or a frame arrived.',
          )
        ) {
          this.stopScreenFeed(
            context,
            'error',
            'The realtime connection is unavailable.',
          );
          return;
        }
      } catch {
        this.stopScreenFeed(
          context,
          'error',
          'The realtime connection is unavailable.',
        );
        return;
      }
      this.options.host.setScreenFeedState?.(
        context.epoch,
        message.feedId,
        'starting',
      );
      this.armScreenFeedTimeout(context);
      return;
    }
    const feed = context.screenFeed;
    if (feed?.id !== message.feedId) return;
    if (message.type === 'host.screen_feed_stop') {
      this.stopScreenFeed(context);
      return;
    }
    this.armScreenFeedTimeout(context);
    feed.pendingImage = message.image;
  }

  private armScreenFeedTimeout(context: LiveCallContext): void {
    const feed = context.screenFeed;
    if (!feed) return;
    clearTimeout(feed.timer);
    feed.timer = setTimeout(() => {
      if (!this.isActive(context) || context.screenFeed !== feed) return;
      this.stopScreenFeed(
        context,
        'error',
        'Screen frames stopped arriving. Stop sharing and share again.',
      );
    }, 15_000);
    feed.timer.unref?.();
  }

  private forwardScreenFrame(context: LiveCallContext, image: string): void {
    const feed = context.screenFeed;
    if (!feed || context.stopping || !this.isActive(context)) return;
    // Bound provider traffic even if a browser sends a burst of frames.
    // ブラウザが大量のフレームを一気に送ってきても、プロバイダーへの通信量を抑える。
    // 【補足】送信間隔は最低 900ms。pushImage が受理されたら streaming 状態にする。
    const now = Date.now();
    if (feed.lastSentAt !== undefined && now - feed.lastSentAt < 900) return;
    feed.lastSentAt = now;
    feed.pendingImage = undefined;
    try {
      const accepted = context.realtime?.pushImage(image) === true;
      const phase = accepted ? 'streaming' : 'starting';
      if (phase !== feed.phase) {
        feed.phase = phase;
        this.options.host.setScreenFeedState?.(context.epoch, feed.id, phase);
      }
    } catch {
      this.stopScreenFeed(
        context,
        'error',
        'The realtime connection could not accept the screen. Stop sharing and share again.',
      );
    }
  }

  private stopScreenFeed(
    context: LiveCallContext,
    phase: 'stopped' | 'error' = 'stopped',
    message?: string,
  ): void {
    const feed = context.screenFeed;
    if (!feed) return;
    clearTimeout(feed.timer);
    context.screenFeed = undefined;
    if (!context.stopping) {
      try {
        context.realtime?.sendBackendContext(
          '[SCREEN_SHARE] Screen sharing stopped. Previous images are historical context, not the current screen. Do not speak just because sharing stopped.',
        );
      } catch {
        // Local capture must stop even when the provider socket is gone.
        // プロバイダーのソケットが既に無くても、ローカルの画面キャプチャは止めなければならない。
      }
    }
    this.options.host.setScreenFeedState?.(
      context.epoch,
      feed.id,
      phase,
      message,
    );
  }

  // 【補足】コーディネーター（エージェント）が「ユーザーに話しかける」ツールを使ったときに呼ばれる
  // （server.ts の setLiveSpeakToUserHandler 経由）。呼び出し元が現在の通話のコーディネーターでなければ拒否する。
  // 送る前に溜まっている途中メッセージを flush し、発話の順序を保つ。
  async speakToUser(
    callerSessionId: string,
    message: string,
  ): Promise<boolean> {
    const context = this.active;
    if (context?.coordinator?.sessionId !== callerSessionId) {
      if (this.closedCoordinatorSessionIds.has(callerSessionId)) return false;
      throw new Error('No active Live conversation owns this backend session.');
    }
    if (!this.isActive(context) || context.stopping || !context.realtime)
      return false;
    context.flushBackendContext?.();
    return context.realtime.speakToUser(message);
  }

  // 【補足】通話開始。処理の流れ:
  // 1. 既存の通話を即座に閉じ、新しい LiveCallContext を作る
  // 2. 資格情報を取得し、会話ランタイムの準備（再開モードなら直近の Live セッションを探す）を開始
  // 3. コーディネーターセッションを再開または新規作成（新規なら表示名を 'Voice chat' に設定）
  // 4. ワークスペース等の起動時コンテキストから音声モデル用の指示文（instructions）を組み立てる
  // 5. Realtime に接続し、成功したら listening 状態へ
  // 失敗時は failContext で Host にエラーを通知する（設定不備ならプロバイダー利用不可として表示）。
  async start(call: {
    epoch: number;
    callId: string;
    mode: 'resume' | 'new';
  }): Promise<void> {
    await this.closeActiveNow();
    const context: LiveCallContext = {
      ...call,
      callAbort: new AbortController(),
      turnAborts: new Set(),
      realtimeGeneration: 0,
      coordinatorFresh: false,
      coordinatorPromptAdmitted: false,
      coordinatorEstablished: false,
      pendingPermissionRequestIds: new Set(),
      workers: [],
      workerIds: new Set(),
      pendingWorkerIds: new Set(),
      delegatesInFlight: 0,
      delegateAdmissions: new Map(),
      completedInputTranscripts: new Map(),
      partialInputTranscripts: new Map(),
      responseInFlight: false,
      speechInProgress: false,
      inputCommitPending: false,
      inputAwaitingResponse: false,
      outputCaption: '',
      stopping: false,
      transcriptPersistence: Promise.resolve(),
      pendingCommittedInputItemIds: new Set(),
      unattributedCommittedInputCount: 0,
    };
    this.active = context;
    this.options.host.setProviderReachability({ state: 'checking' });
    try {
      context.credential = this.options.getProviderCredential();
      context.runtimePromise = this.prepareConversationRuntime(context);
      const coordinator = await this.ensureCoordinator(context);
      if (context.coordinatorFresh) {
        try {
          context.runtime?.bridge.updateSessionMetadata(coordinator.sessionId, {
            displayName: 'Voice chat',
            titleSource: 'auto',
          });
        } catch {
          /* the session remains usable when a title write fails */
          // タイトルの書き込みに失敗してもセッションは使えるので無視する。
        }
      }
      const runtime = context.runtime;
      const currentCwd = context.coordinatorLease?.currentCwd;
      if (!runtime || !currentCwd) {
        throw new Error('Live conversation workspace is unavailable.');
      }
      context.realtimeInstructions = buildQwenRealtimeInstructions(
        await buildRealtimeStartupContext({
          runtime,
          workspaceRegistry: this.options.workspaceRegistry,
          sessionId: coordinator.sessionId,
          currentCwd,
        }),
      );
      await this.connectRealtime(context);
      if (!this.isActive(context) || context.stopping) return;
      context.coordinatorEstablished = true;
      this.options.host.setProviderReachability(undefined);
      this.options.host.setCaption(context.epoch, '');
      this.options.host.setStatusText(context.epoch);
      this.options.host.setCallState(context.epoch, 'listening');
    } catch (error) {
      if (!this.isActive(context)) return;
      this.failContext(
        context,
        `Live Voice failed to start: ${errorMessage(error)}`,
        providerFailureBlocker(error),
      );
    }
  }

  // 【補足】会話ランタイムを確保し、resume モードなら再開候補のセッションを探す。
  // 途中で通話が終わっていたら AbortError（DOMException）で中断する。
  private async prepareConversationRuntime(
    context: LiveCallContext,
  ): Promise<WorkspaceRuntime> {
    const runtime = await this.options.ensureConversationRuntime();
    if (!this.isActive(context)) {
      throw new DOMException('Live call ended.', 'AbortError');
    }
    context.runtime = runtime;
    if (context.mode === 'resume') {
      context.resumeCandidate = this.options.listRecentSessions
        ? (await this.options.listRecentSessions(runtime)).find(
            isCompatibleLiveSession,
          )
        : await this.findRecentCompatibleSession(runtime);
    }
    if (!this.isActive(context)) {
      throw new DOMException('Live call ended.', 'AbortError');
    }
    return runtime;
  }

  // 【補足】Host からの停止要求。epoch / callId が現在の通話と一致する場合だけ段階的停止を開始する。
  // 戻り値の Promise は停止完了で解決し、失敗時は { error } を返す。
  stop(call: {
    epoch: number;
    callId: string;
  }): Promise<void | { error: string }> {
    if (
      !this.active ||
      this.active.epoch !== call.epoch ||
      this.active.callId !== call.callId
    ) {
      return Promise.resolve();
    }
    return this.beginGracefulStop(this.active);
  }

  // 【補足】Host から届いたマイク音声（16bit PCM）を Realtime セッションへ転送する。停止中・別通話なら false。
  // `??=` は左辺が null/undefined のときだけ代入する演算子（診断キャプチャを初回だけ開く）。
  // 音声が受理されたら、保留中の画面フレームがあれば一緒に送る（音声入力に合わせて画像を送る設計）。
  pushAudio(call: { epoch: number; callId: string; pcm16: Buffer }): boolean {
    if (
      !this.active ||
      this.active.epoch !== call.epoch ||
      this.active.callId !== call.callId ||
      this.active.stopping
    ) {
      return false;
    }
    const context = this.active;
    context.diagnosticInputCapture ??= openLiveAudioCapture(
      'daemon-input',
      call.callId,
    );
    if (context.diagnosticInputCapture) {
      context.diagnosticInputCapture.bytes += call.pcm16.byteLength;
      context.diagnosticInputCapture.hash.update(call.pcm16);
      context.diagnosticInputCapture.stream.write(Buffer.from(call.pcm16));
    }
    const accepted = context.realtime?.pushAudio(call.pcm16) ?? false;
    if (accepted) {
      const pending = context.screenFeed?.pendingImage;
      if (pending) {
        this.forwardScreenFrame(context, pending);
      }
    }
    return accepted;
  }

  // 【補足】デーモン終了時に server.ts から呼ばれる。現在の通話を閉じ、全ターンを中断する。
  dispose(): void {
    void this.closeActiveNow();
    for (const abort of this.inFlightTurnAborts) abort.abort();
  }

  // 【補足】アクティブなセッションをページングしながら探し、最初に見つかった Live 互換セッションを返す
  // （一覧は新しい順と思われる【推測】）。同じカーソルが再び返ってきたら無限ループを避けて打ち切る。
  private async findRecentCompatibleSession(
    runtime: WorkspaceRuntime,
  ): Promise<SessionListItem | undefined> {
    const service = createWorkspaceRuntimeSessionService(runtime);
    let cursor: number | string | undefined;
    const seenCursors = new Set<number | string>();
    while (true) {
      const page = await service.listSessions({
        size: SESSION_SCAN_SIZE,
        archiveState: 'active',
        ...(cursor !== undefined ? { cursor } : {}),
      });
      const match = page.items.find(isCompatibleLiveSession);
      if (match) return match;
      if (!page.hasMore || page.nextCursor === undefined) return undefined;
      if (seenCursors.has(page.nextCursor)) return undefined;
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  // 【補足】Realtime セッションのイベントコールバックを、接続世代（generation）ごとに作る。
  // 各コールバックは冒頭で isCurrentSocket / isInteractiveSocket を確認し、再接続前の古いソケットや
  // 停止中の通話からのイベントを無視する。主なイベント:
  // - onSpeechStarted / onSpeechStopped / onInputCommitted: ユーザー発話の開始・終了・確定（Host の状態表示を更新）
  // - onInputTranscript*: ユーザー発話の書き起こし（途中 / 確定）
  // - onDelegateCall: 音声モデルが作業をコーディネーターへ委任（handleDelegate / handleSteering）
  // - onResponseCreated / onOutputText* / onOutputAudio* / onResponseDone: モデル応答（字幕・音声）
  // - onBargeIn: ユーザーが応答中に話し始めた（出力を打ち切る）
  // - onError / onClose: 致命的エラーや切断時は通話を失敗させる
  private callbacksFor(
    context: LiveCallContext,
    generation: number,
  ): QwenRealtimeCallbacks {
    let diagnosticResponseId: string | undefined;
    let diagnosticAudioFrames = 0;
    let diagnosticAudioBytes = 0;
    let diagnosticFirstAudioAt: number | undefined;
    let diagnosticAudioCapture: LiveAudioCapture | undefined;
    const diagnostic = (
      event: string,
      details: Readonly<
        Record<string, string | number | boolean | undefined>
      > = {},
    ): void => {
      writeLiveDiagnostic(event, {
        epoch: context.epoch,
        generation,
        ...details,
      });
    };
    return {
      onReady: () => diagnostic('realtime_ready'),
      onSpeechStarted: ({ itemId }) => {
        if (!this.isInteractiveSocket(context, generation)) return;
        diagnostic('speech_started', {
          hasItemId: itemId !== undefined,
          responseId: diagnosticResponseId,
          outputFrames: diagnosticAudioFrames,
          outputBytes: diagnosticAudioBytes,
          clearReason: 'speech_started',
        });
        context.speechInProgress = true;
        context.inputCommitPending = true;
        context.inputAwaitingResponse = false;
        const partialItemId = itemId ?? `partial:${randomUUID()}`;
        context.activePartialInputItemId = partialItemId;
        if (!context.partialInputTranscripts.has(partialItemId)) {
          context.partialInputTranscripts.set(partialItemId, '');
        }
        this.options.host.clearOutput(context.epoch);
        this.options.host.setCaption(context.epoch, '');
        this.options.host.setStatusText(context.epoch);
        this.options.host.setCallState(context.epoch, 'listening');
      },
      onSpeechStopped: () => {
        if (!this.isCurrentSocket(context, generation)) return;
        diagnostic('speech_stopped');
        context.speechInProgress = false;
        if (!context.stopping) {
          this.options.host.setStatusText(context.epoch);
          this.options.host.setCallState(context.epoch, 'thinking');
        }
      },
      onInputCommitted: ({ itemId }) => {
        if (!this.isCurrentSocket(context, generation)) return;
        diagnostic('input_committed');
        context.speechInProgress = false;
        context.inputCommitPending = false;
        context.inputAwaitingResponse = true;
        if (itemId) context.pendingCommittedInputItemIds.add(itemId);
        else context.unattributedCommittedInputCount += 1;
      },
      onInputCancelled: ({ itemId }) => {
        if (!this.isCurrentSocket(context, generation)) return;
        this.resolveCommittedInput(context, itemId);
        context.completedInputTranscripts.delete(itemId);
        this.maybeFinishGracefulStop(context);
      },
      onInputTranscriptDelta: ({ itemId, text }) => {
        if (this.isCurrentSocket(context, generation)) {
          const partialItemId =
            itemId ??
            context.activePartialInputItemId ??
            `partial:${randomUUID()}`;
          context.activePartialInputItemId = partialItemId;
          context.partialInputTranscripts.set(partialItemId, text);
          this.options.host.setTranscript?.(context.epoch, text);
        }
      },
      onInputTranscriptDone: ({ itemId, text }) => {
        if (this.isCurrentSocket(context, generation)) {
          const completedItemId =
            itemId ??
            context.activePartialInputItemId ??
            `unattributed:${randomUUID()}`;
          context.partialInputTranscripts.delete(completedItemId);
          if (context.activePartialInputItemId === completedItemId) {
            context.activePartialInputItemId = undefined;
          }
          this.options.host.setTranscript?.(context.epoch, text);
          if (text.trim()) {
            context.completedInputTranscripts.set(completedItemId, text);
          }
        }
      },
      // 【補足】委任呼び出しの処理:
      // 1. どのユーザー入力に対する委任かを特定する（inputItemId が無ければ書き起こし本文の一致で推定）
      // 2. DelegateAdmission を作って受理待ちとして登録（段階的停止はこれが片付くまで待つ）
      // 3. 既に実行中の委任（activeHandoff）があれば、追加指示（steering）として handleSteering へ
      // 4. 無ければ新しいハンドオフとして handleDelegate へ
      // いずれも完了時（finally）に件数・登録を片付け、停止処理が完了できるか確認する。
      onDelegateCall: (event) => {
        if (!this.isCurrentSocket(context, generation)) return;
        const source = context.realtime;
        if (!source) return;
        let trackedInputItemId = event.inputItemId;
        if (!trackedInputItemId) {
          const matchingInputs = [
            ...context.completedInputTranscripts.entries(),
          ].filter(([, transcript]) => transcript === event.request);
          trackedInputItemId =
            matchingInputs.length === 1
              ? matchingInputs[0]![0]
              : `delegate:${event.callId}`;
        }
        if (event.request.trim()) {
          context.completedInputTranscripts.set(
            trackedInputItemId,
            event.request,
          );
        }
        const admission = createDelegateAdmission();
        context.delegateAdmissions.set(trackedInputItemId, admission);
        context.delegatesInFlight += 1;
        const markPromptAdmitted = () => {
          admission.state = 'admitted';
          this.resolveCommittedInput(context, trackedInputItemId);
          admission.settle(true);
          this.maybeFinishGracefulStop(context);
        };
        const activeHandoff = context.activeHandoff;
        if (activeHandoff) {
          admission.state = 'dispatching';
          void this.handleSteering(
            context,
            event,
            generation,
            source,
            activeHandoff,
            markPromptAdmitted,
          )
            .then((persisted) => {
              if (!persisted) {
                admission.state = 'cancelled';
                admission.settle(false);
              } else {
                context.completedInputTranscripts.delete(trackedInputItemId);
              }
            })
            .catch(() => {
              admission.state = 'cancelled';
              admission.settle(false);
            })
            .finally(() => {
              if (admission.state === 'dispatching') {
                admission.state = 'cancelled';
              }
              admission.settle(admission.state === 'admitted');
              context.delegatesInFlight = Math.max(
                0,
                context.delegatesInFlight - 1,
              );
              if (
                context.delegateAdmissions.get(trackedInputItemId) === admission
              ) {
                context.delegateAdmissions.delete(trackedInputItemId);
              }
              this.maybeFinishGracefulStop(context);
            });
          return;
        }

        admission.state = 'dispatching';
        const handoff: ActiveHandoff = {
          callId: event.callId,
          generation,
          source,
          admission,
          ...createTurnCompletion(),
        };
        context.activeHandoff = handoff;
        void this.handleDelegate(
          context,
          event,
          generation,
          source,
          markPromptAdmitted,
        )
          .then((persisted) => {
            if (!persisted) {
              admission.state = 'cancelled';
              admission.settle(false);
              return;
            }
            context.completedInputTranscripts.delete(trackedInputItemId);
          })
          .catch(() => {
            admission.state = 'cancelled';
            admission.settle(false);
          })
          .finally(() => {
            handoff.finishTurn();
            if (context.activeHandoff === handoff) {
              context.activeHandoff = undefined;
            }
            if (admission.state === 'dispatching') {
              admission.state = 'cancelled';
            }
            admission.settle(admission.state === 'admitted');
            context.delegatesInFlight = Math.max(
              0,
              context.delegatesInFlight - 1,
            );
            if (
              context.delegateAdmissions.get(trackedInputItemId) === admission
            ) {
              context.delegateAdmissions.delete(trackedInputItemId);
            }
            this.maybeFinishGracefulStop(context);
          });
      },
      onDirectTranscript: ({ entries }) => {
        if (!this.isCurrentSocket(context, generation)) return;
        this.queueRealtimeTranscript(context, entries);
      },
      onResponseCreated: ({ responseId, authority }) => {
        if (!this.isCurrentSocket(context, generation)) return;
        closeLiveAudioCapture(diagnosticAudioCapture, 'next_response');
        diagnosticAudioCapture = openLiveAudioCapture(
          'provider-output',
          responseId,
        );
        diagnosticResponseId = responseId;
        diagnosticAudioFrames = 0;
        diagnosticAudioBytes = 0;
        diagnosticFirstAudioAt = undefined;
        diagnostic('response_created', { responseId, authority });
        context.speechInProgress = false;
        context.inputCommitPending = false;
        context.inputAwaitingResponse = false;
        context.responseInFlight = true;
        if (!context.stopping) {
          context.outputCaption = '';
          context.outputCaptionResponseId = responseId;
          context.outputCaptionSource = undefined;
          this.options.host.setCaption(context.epoch, '');
          this.options.host.setStatusText(context.epoch);
          this.options.host.setCallState(context.epoch, 'thinking');
        }
      },
      onOutputTextDelta: (event) => {
        this.updateOutputCaption(context, generation, event, false);
      },
      onOutputTextDone: (event) => {
        this.updateOutputCaption(context, generation, event, true);
      },
      onOutputAudioDelta: ({ responseId, audio }) => {
        if (!this.isInteractiveSocket(context, generation)) return;
        diagnosticAudioFrames += 1;
        diagnosticAudioBytes += audio.byteLength;
        if (diagnosticAudioCapture) {
          diagnosticAudioCapture.bytes += audio.byteLength;
          diagnosticAudioCapture.hash.update(audio);
          diagnosticAudioCapture.stream.write(Buffer.from(audio));
        }
        if (diagnosticFirstAudioAt === undefined) {
          diagnosticFirstAudioAt = Date.now();
          diagnostic('output_audio_first', {
            responseId,
            frameBytes: audio.byteLength,
          });
        }
        if (!this.options.host.sendOutputAudio(context.epoch, audio)) {
          diagnostic('output_audio_rejected', {
            responseId,
            outputFrames: diagnosticAudioFrames,
            outputBytes: diagnosticAudioBytes,
          });
          this.failContext(
            context,
            'Live Host could not accept realtime output audio.',
            undefined,
          );
          return;
        }
        this.options.host.setCallState(context.epoch, 'speaking');
      },
      onOutputAudioDone: ({ responseId }) => {
        if (!this.isCurrentSocket(context, generation)) return;
        diagnostic('output_audio_done', {
          responseId,
          outputFrames: diagnosticAudioFrames,
          outputBytes: diagnosticAudioBytes,
          outputDurationMs:
            diagnosticFirstAudioAt === undefined
              ? undefined
              : Date.now() - diagnosticFirstAudioAt,
        });
      },
      onAudioDropped: () => {
        if (!this.isInteractiveSocket(context, generation)) return;
        this.failContext(
          context,
          'Realtime input audio was dropped before reaching the provider.',
          undefined,
        );
      },
      // 【補足】応答完了。古い応答（diagnosticResponseId 不一致）の完了なら入力の確定待ちだけ解消する。
      // 委任中でなければ listening に戻る。
      onResponseDone: ({ responseId, inputItemId, status }) => {
        if (!this.isCurrentSocket(context, generation)) return;
        if (diagnosticResponseId !== responseId) {
          diagnostic('response_done_stale', { responseId, status });
          this.resolveCommittedInput(context, inputItemId);
          if (inputItemId) {
            context.completedInputTranscripts.delete(inputItemId);
          }
          this.maybeFinishGracefulStop(context);
          return;
        }
        diagnostic('response_done', {
          responseId,
          status,
          outputFrames: diagnosticAudioFrames,
          outputBytes: diagnosticAudioBytes,
          outputDurationMs:
            diagnosticFirstAudioAt === undefined
              ? undefined
              : Date.now() - diagnosticFirstAudioAt,
        });
        closeLiveAudioCapture(diagnosticAudioCapture, status ?? 'done');
        diagnosticAudioCapture = undefined;
        if (diagnosticResponseId === responseId) {
          diagnosticResponseId = undefined;
        }
        context.responseInFlight = false;
        context.inputAwaitingResponse = false;
        this.resolveCommittedInput(context, inputItemId);
        if (inputItemId) {
          context.completedInputTranscripts.delete(inputItemId);
        }
        if (!context.stopping && context.delegatesInFlight === 0) {
          this.options.host.setStatusText(context.epoch);
          this.options.host.setCallState(context.epoch, 'listening');
        }
        this.maybeFinishGracefulStop(context);
      },
      onBargeIn: ({ responseId }) => {
        if (!this.isInteractiveSocket(context, generation)) return;
        diagnostic('barge_in', {
          responseId,
          outputFrames: diagnosticAudioFrames,
          outputBytes: diagnosticAudioBytes,
          clearReason: 'barge_in',
        });
        this.options.host.clearOutput(context.epoch);
        this.options.host.setCaption(context.epoch, '');
        this.options.host.setStatusText(context.epoch);
        this.options.host.setCallState(context.epoch, 'listening');
      },
      onError: (error) => {
        if (!this.isCurrentSocket(context, generation) || !error.fatal) return;
        this.failContext(context, error.message, providerFailureBlocker(error));
      },
      onClose: (info) => {
        closeLiveAudioCapture(diagnosticAudioCapture, `socket_${info.reason}`);
        diagnosticAudioCapture = undefined;
        this.handleRealtimeClose(context, generation, info);
      },
    };
  }

  // 【補足】Realtime（DashScope）に接続する。世代番号を 1 増やしてから接続し、接続完了までに通話が
  // 終わった・別の接続が始まった場合はこの接続を閉じて破棄する。成功したら入力・字幕関連の状態を初期化する。
  private async connectRealtime(context: LiveCallContext): Promise<void> {
    const credential = context.credential;
    if (!credential)
      throw new Error('Live provider credential is unavailable.');
    if (!this.isActive(context) || context.stopping) {
      throw new DOMException('Live call ended.', 'AbortError');
    }
    const generation = ++context.realtimeGeneration;
    const realtime = await this.openRealtime(
      {
        endpoint: credential.endpoint,
        apiKey: credential.apiKey,
        model: credential.realtimeModel,
        voice: credential.voice,
        callEpoch: context.epoch,
        instructions: context.realtimeInstructions,
      },
      this.callbacksFor(context, generation),
      { abortSignal: context.callAbort.signal },
    );
    if (
      !this.isActive(context) ||
      context.stopping ||
      context.realtimeGeneration !== generation
    ) {
      realtime.close();
      throw new DOMException('Live call ended.', 'AbortError');
    }
    context.realtime = realtime;
    context.connectedGeneration = generation;
    context.responseInFlight = false;
    context.speechInProgress = false;
    context.inputCommitPending = false;
    context.inputAwaitingResponse = false;
    context.activePartialInputItemId = undefined;
    context.outputCaption = '';
    context.outputCaptionResponseId = undefined;
    context.outputCaptionSource = undefined;
    context.partialInputTranscripts.clear();
    context.completedInputTranscripts.clear();
    context.delegateAdmissions.clear();
    context.pendingCommittedInputItemIds.clear();
    context.unattributedCommittedInputCount = 0;
  }

  // 【補足】Realtime ソケットの切断。こちらから閉じた（client）場合や古い世代、停止中は無視し、
  // それ以外（予期しない切断）は通話を失敗させる。
  private handleRealtimeClose(
    context: LiveCallContext,
    generation: number,
    info: RealtimeCloseInfo,
  ): void {
    if (
      info.reason === 'client' ||
      !this.isCurrentSocket(context, generation)
    ) {
      return;
    }
    if (context.stopping) return;
    this.failContext(
      context,
      info.error?.message ?? 'Realtime provider disconnected.',
      providerFailureBlocker(info.error),
    );
  }

  // 【補足】段階的（graceful）停止の開始。ユーザーの最後の発話を取りこぼさないための仕組み:
  // 1. stopping=true にし、実行中ターンの中断・画面共有停止・出力音声のクリアを行う
  // 2. 期限タイマー（gracefulStopDrainMs）を張り、期限切れなら forceFinishGracefulStop で強制終了
  // 3. 未処理の発話（stop tail）が無ければすぐ finishGracefulStop
  // 4. 発話中または確定待ちなら commitInputAudio で入力を確定させ、その応答・委任の受理を待つ
  //    （以後 maybeFinishGracefulStop が各イベントで完了判定する。確定に失敗したらエラー付きで即終了）
  // 同じ通話への 2 回目以降の呼び出しは、最初の stopCompletion を共有する。
  private beginGracefulStop(
    context: LiveCallContext,
  ): Promise<void | { error: string }> {
    if (context.stopCompletion) return context.stopCompletion;
    context.stopCompletion = new Promise((resolve) => {
      context.finishStop = resolve;
    });
    if (!this.isActive(context)) {
      context.finishStop?.();
      return context.stopCompletion;
    }
    context.stopping = true;
    this.options.host.setProviderReachability(undefined);
    for (const abort of context.turnAborts) abort.abort();
    this.stopScreenFeed(context);
    closeLiveAudioCapture(context.diagnosticInputCapture, 'call_stopping');
    context.diagnosticInputCapture = undefined;
    this.options.host.clearOutput(context.epoch);
    context.stopDrainTimer = setTimeout(() => {
      this.forceFinishGracefulStop(
        context,
        context.stopFinalizing
          ? 'Live Voice could not finish stopping before the stop deadline.'
          : 'Live Voice could not confirm the final spoken input before the stop deadline.',
        !context.stopFinalizing,
      );
    }, this.gracefulStopDrainMs);
    context.stopDrainTimer.unref?.();
    if (!this.hasPendingStopTail(context)) {
      void this.finishGracefulStop(context);
      return context.stopCompletion;
    }
    if (context.speechInProgress || context.inputCommitPending) {
      let committed = false;
      try {
        committed = context.realtime?.commitInputAudio() ?? false;
      } catch {
        committed = false;
      }
      if (!committed) {
        void this.finishGracefulStop(
          context,
          {
            error: 'Live Voice could not commit the final spoken input.',
          },
          true,
        );
      }
    }
    return context.stopCompletion;
  }

  // 【補足】停止時にまだ待つべきもの（発話中・確定待ち・確定済みで応答待ち・委任の送信中）があるか。
  private hasPendingStopTail(context: LiveCallContext): boolean {
    return (
      context.speechInProgress ||
      context.inputCommitPending ||
      context.pendingCommittedInputItemIds.size > 0 ||
      context.unattributedCommittedInputCount > 0 ||
      [...context.delegateAdmissions.values()].some(
        (admission) => admission.state === 'dispatching',
      )
    );
  }

  // 【補足】確定済み入力 1 件を「処理済み」にする。itemId が無い入力は件数カウンタで管理する。
  private resolveCommittedInput(
    context: LiveCallContext,
    itemId: string | undefined,
  ): void {
    if (itemId) context.pendingCommittedInputItemIds.delete(itemId);
    else if (context.unattributedCommittedInputCount > 0) {
      context.unattributedCommittedInputCount -= 1;
    }
  }

  // 【補足】停止中で、待つものが無くなっていれば停止を完了させる。各種イベントの後に呼ばれる。
  private maybeFinishGracefulStop(context: LiveCallContext): void {
    if (
      !this.isActive(context) ||
      !context.stopping ||
      !context.finishStop ||
      this.hasPendingStopTail(context)
    ) {
      return;
    }
    void this.finishGracefulStop(context);
  }

  // 【補足】音声モデル側で直接完結した会話（委任されなかったやり取り）の書き起こしを、
  // 前の保存完了後に順番に保存する（Promise チェーンで直列化）。保存失敗は通話の失敗として扱う。
  private queueRealtimeTranscript(
    context: LiveCallContext,
    transcript: readonly RealtimeTranscriptEntry[],
  ): void {
    if (transcript.length === 0) return;
    const next = context.transcriptPersistence.then(() =>
      this.persistRealtimeTranscript(context, transcript),
    );
    context.transcriptPersistence = next;
    void next.catch((error: unknown) => {
      if (context.stopping) return;
      this.failContext(
        context,
        `Live Voice could not persist the realtime transcript: ${errorMessage(error)}`,
        undefined,
      );
    });
  }

  // 【補足】書き起こしをコーディネーターセッションの会話記録に追記する（ブリッジの appendSessionLiveTranscript）。
  // 記録が書かれたので coordinatorPromptAdmitted=true とし、このセッションを「仮」として破棄しないようにする。
  private async persistRealtimeTranscript(
    context: LiveCallContext,
    transcript: readonly RealtimeTranscriptEntry[],
  ): Promise<void> {
    const runtime = context.runtime;
    const sessionId = context.coordinator?.sessionId;
    const model = context.credential?.realtimeModel;
    if (!runtime || !sessionId || !model || !this.isActive(context)) {
      throw new Error('Live conversation session is unavailable.');
    }
    await runtime.bridge.appendSessionLiveTranscript(
      sessionId,
      transcript,
      model,
    );
    context.coordinatorPromptAdmitted = true;
  }

  // 【補足】段階的停止の最終処理（1 回だけ実行）。未保存の書き起こしの残り（transcript tail）を保存し、
  // 必要なら未処理入力を破棄して Realtime を閉じ、コンテキストを閉じてから stopCompletion を解決する。
  private async finishGracefulStop(
    context: LiveCallContext,
    outcome?: { error: string },
    discardPendingInput = false,
  ): Promise<void> {
    if (
      !this.isActive(context) ||
      !context.finishStop ||
      context.stopFinalizing
    )
      return;
    context.stopFinalizing = true;
    const realtime = context.realtime;
    const transcriptTail = realtime?.takeTranscriptTail() ?? [];
    try {
      await context.transcriptPersistence;
      if (transcriptTail.length > 0) {
        await this.persistRealtimeTranscript(context, transcriptTail);
      }
    } catch {
      outcome ??= {
        error: 'Live Voice could not persist the final transcript.',
      };
    }
    if (this.isActive(context)) {
      if (discardPendingInput) {
        this.invalidateRealtime(context);
        realtime?.close({ discardPendingInput: true });
      }
      await this.closeContext(context);
    }
    if (!this.isActive(context) && !context.finishStop) return;
    if (context.stopDrainTimer) clearTimeout(context.stopDrainTimer);
    context.stopDrainTimer = undefined;
    const finish = context.finishStop;
    context.finishStop = undefined;
    finish?.(outcome);
  }

  // 【補足】停止期限切れ時の強制終了。待たずに即座に閉じ、Live 会話のアクティブ状態解除は投げっぱなしで行い、
  // stopCompletion をエラー付きで解決する。
  private forceFinishGracefulStop(
    context: LiveCallContext,
    error: string,
    discardPendingInput: boolean,
  ): void {
    if (!context.finishStop) return;
    context.stopDrainTimer = undefined;
    if (this.isActive(context)) {
      if (discardPendingInput) {
        const realtime = context.realtime;
        this.invalidateRealtime(context);
        realtime?.close({ discardPendingInput: true });
      }
      if (context.runtime && context.coordinator) {
        void context.runtime.bridge
          .setSessionLiveConversationActive(
            context.coordinator.sessionId,
            false,
          )
          .catch(() => undefined);
      }
      this.closeContextNow(context);
    }
    const finish = context.finishStop;
    context.finishStop = undefined;
    finish({ error });
  }

  // 【補足】通話を失敗として終わらせる。停止中なら段階的停止をエラー付きで完了させ、そうでなければ
  // Host に failCall で通知して閉じる。設定不備（provider_config）の場合はプロバイダーを「利用不可」として
  // Host に表示し続け、それ以外は準備状況表示をクリアする。
  private failContext(
    context: LiveCallContext,
    message: string,
    providerBlocker: ProviderFailureBlocker,
  ): void {
    if (!this.isActive(context)) return;
    if (context.stopping) {
      void this.finishGracefulStop(context, { error: message }, true);
    } else {
      context.stopping = true;
      this.stopScreenFeed(context);
      this.options.host.failCall(context.epoch, message);
      void this.closeContext(context);
    }
    this.options.host.setProviderReachability(
      providerBlocker === 'provider_config'
        ? {
            state: 'unavailable',
            blocker: providerBlocker,
            message,
          }
        : undefined,
    );
  }

  // 【補足】委任の実行中に来た追加の委任（ユーザーの割り込み指示＝steering）の処理。
  // 1. 先行する委任のプロンプトが受理されるのを待つ（受理されなかったら諦める）
  // 2. LiveTaskService の wait_threads 待機を打ち切り、エージェントが新しい指示に反応できるようにする
  // 3. enqueueMidTurnMessage で実行中ターンへの割り込みメッセージとしてキューに入れる。受理されれば完了
  // 4. 受理されなければ（ターンが既に終わっていた等）先行ターンの完了を待ち、次のターンとして実行する
  private async handleSteering(
    context: LiveCallContext,
    event: RealtimeDelegateCall,
    generation: number,
    source: QwenRealtimeSession,
    activeHandoff: ActiveHandoff,
    onPromptAdmitted: () => void,
  ): Promise<boolean> {
    if (
      !this.isActive(context) ||
      context.activeHandoff !== activeHandoff ||
      activeHandoff.source !== source ||
      activeHandoff.generation !== generation
    ) {
      return false;
    }
    if (!(await activeHandoff.admission.promise)) return false;
    if (
      !this.isCurrentSocket(context, generation) ||
      context.realtime !== source
    ) {
      return false;
    }
    const locator = await this.ensureCoordinator(context);
    this.options.interruptTaskWaits?.(locator.sessionId);
    const runtime = context.runtime;
    if (!runtime) return false;
    const modelPrompt = buildDelegationPrompt(
      event.request,
      event.activeTranscript,
    );
    const runAsNextTurn = async (notifyAdmission: boolean) => {
      if (
        !this.isCurrentSocket(context, generation) ||
        context.realtime !== source
      ) {
        return false;
      }
      let admitted = false;
      await this.runCoordinatorTurn(
        context,
        locator,
        event.request,
        modelPrompt,
        () => {
          admitted = true;
          if (notifyAdmission) onPromptAdmitted();
        },
        (message) => {
          if (this.isCurrentSocket(context, generation)) {
            source.sendBackendContext(message);
          }
        },
      );
      return admitted;
    };
    // `queueOnly`: if the turn already settled, promotion would run this
    // steering as a bare prompt no coordinator collector subscribes to — the
    // response would never reach the Realtime source, and no turn deadline
    // would apply. Rejecting the idle case keeps the `runCoordinatorTurn`
    // fallback in charge of the next turn.
    //
    // 日本語
    // `queueOnly`: ターンが既に終わっていた場合、（キューからの）昇格によってこの steering は
    // どのコーディネーター収集処理も購読していない素のプロンプトとして実行されてしまう — その応答は
    // Realtime 側に届かず、ターンの期限も適用されない。アイドル時を拒否することで、次のターンは
    // `runCoordinatorTurn` によるフォールバックが担当し続ける。
    // 【補足】onSettledWithoutDrain は、キューに入ったがターンが（このメッセージを処理せずに）終わった
    // 場合のコールバック。そのときは次のターンとして実行し直す。
    const routed = runtime.bridge.enqueueMidTurnMessage(
      locator.sessionId,
      modelPrompt,
      undefined,
      undefined,
      {
        queueOnly: true,
        onSettledWithoutDrain: () => {
          void runAsNextTurn(false).catch((error: unknown) => {
            if (
              this.isCurrentSocket(context, generation) &&
              context.realtime === source
            ) {
              source.sendBackendContext(
                `The Qwen Code agent could not complete the request: ${errorMessage(error)}`,
              );
            }
          });
        },
      },
    );
    if (routed.accepted) {
      onPromptAdmitted();
      return true;
    }

    await activeHandoff.turnComplete;
    return runAsNextTurn(true);
  }

  // 【補足】新規の委任を処理する。書き起こしの保存完了を待ってからコーディネーターを確保し、
  // runCoordinatorTurn でプロンプトを送る。エージェントの途中メッセージは sendHandoffUpdate で
  // 音声モデルに逐次伝え、最後に completeHandoff で委任の完了を通知する。
  // 失敗時はエラー文を sendHandoffUpdate で音声モデルへ伝える。
  // 戻り値は runCoordinatorTurn が例外なく完了したか（変数名は persisted）。
  // 【補足】末尾の if は completeHandoff の呼び出し（副作用）のためで、条件の真偽に関わらず同じ値を返す。
  private async handleDelegate(
    context: LiveCallContext,
    event: RealtimeDelegateCall,
    generation: number,
    source: QwenRealtimeSession,
    onPromptAdmitted: () => void,
  ): Promise<boolean> {
    if (!this.isActive(context)) return false;
    if (!context.stopping) {
      this.options.host.setStatusText(context.epoch);
      this.options.host.setCallState(context.epoch, 'thinking');
    }
    let persisted = false;
    try {
      await context.transcriptPersistence;
      const locator = await this.ensureCoordinator(context);
      if (!this.isActive(context)) return false;
      await this.runCoordinatorTurn(
        context,
        locator,
        event.request,
        buildDelegationPrompt(event.request, event.activeTranscript),
        onPromptAdmitted,
        (message) => {
          if (
            this.isCurrentSocket(context, generation) &&
            context.realtime === source
          ) {
            source.sendHandoffUpdate({
              callEpoch: context.epoch,
              callId: event.callId,
              output: message,
            });
          }
        },
      );
      persisted = true;
    } catch (error) {
      const message = `The Qwen Code agent could not complete the request: ${errorMessage(error)}`;
      if (
        this.isCurrentSocket(context, generation) &&
        context.realtime === source
      ) {
        source.sendHandoffUpdate({
          callEpoch: context.epoch,
          callId: event.callId,
          output: message,
        });
      }
    }
    if (
      this.isCurrentSocket(context, generation) &&
      context.realtime === source &&
      source.completeHandoff({
        callEpoch: context.epoch,
        callId: event.callId,
      })
    ) {
      return persisted;
    }
    return persisted;
  }

  // 【補足】コーディネーターセッションを（1 回だけ）用意する。同時呼び出しは同じ coordinatorPromise を共有し、
  // 失敗したら Promise をクリアして次回再試行できるようにする。
  private async ensureCoordinator(
    context: LiveCallContext,
  ): Promise<LiveSessionLocator> {
    if (context.coordinator) return context.coordinator;
    await context.runtimePromise;
    if (!this.isActive(context)) {
      throw new DOMException('Live call ended.', 'AbortError');
    }
    context.coordinatorPromise ??= this.createOrResumeCoordinator(
      context,
    ).catch((error) => {
      context.coordinatorPromise = undefined;
      throw error;
    });
    return context.coordinatorPromise;
  }

  // 【補足】コーディネーターセッションの再開または新規作成:
  // 1. 再開候補があれば resumeSession で再開を試みる。見つからない/アーカイブ済みなら新規作成にフォールバック、
  //    それ以外のエラーは通話を失敗させる
  // 2. 新規作成時は sourceId に `LIVE_SESSION_SOURCE_PREFIX + callId` を付け、Live 用セッションと識別できるようにする
  // 3. prepareCoordinatorSession で隔離ディレクトリへ移動・Live 会話アクティブ化
  // 4. 通話が終わっていた、または Host への通知が失敗したらロールバックして中断
  // 5. 成功したらバックグラウンド通知の監視（startBackgroundObserver）を開始
  private async createOrResumeCoordinator(
    context: LiveCallContext,
  ): Promise<LiveSessionLocator> {
    const runtime = context.runtime;
    if (!runtime) throw new Error('Conversation workspace is unavailable.');
    let sessionId: string | undefined;
    let sessionLease: BridgeSession | undefined;
    let sessionLeaseIsFresh = false;
    const candidate = context.resumeCandidate;
    if (candidate) {
      try {
        const resumed = await runtime.bridge.resumeSession({
          sessionId: normalizeSessionIdForLookup(candidate.sessionId),
          workspaceCwd: runtime.workspaceCwd,
          ...(candidate.parentSessionId
            ? { parentSessionId: candidate.parentSessionId }
            : {}),
          ...(candidate.sourceType ? { sourceType: candidate.sourceType } : {}),
          ...(candidate.sourceId ? { sourceId: candidate.sourceId } : {}),
        });
        await this.prepareCoordinatorSession(context, runtime, resumed, false);
        sessionId = resumed.sessionId;
        sessionLease = resumed;
      } catch (error) {
        context.resumeCandidate = undefined;
        if (!this.isActive(context)) throw error;
        if (
          !(error instanceof SessionNotFoundError) &&
          !(error instanceof SessionArchivedError)
        ) {
          this.failContext(
            context,
            `Resuming the Live conversation failed: ${errorMessage(error)}`,
            undefined,
          );
          throw error;
        }
      }
    }
    if (!sessionId) {
      const created = await runtime.bridge.spawnOrAttach({
        workspaceCwd: runtime.workspaceCwd,
        sessionScope: 'thread',
        sourceType: 'default',
        sourceId: `${LIVE_SESSION_SOURCE_PREFIX}${context.callId}`,
      });
      await this.prepareCoordinatorSession(context, runtime, created, true);
      sessionId = created.sessionId;
      sessionLease = created;
      sessionLeaseIsFresh = true;
    }
    const locator = {
      workspaceCwd: runtime.workspaceCwd,
      workspaceId: runtime.workspaceId,
      sessionId,
    };
    if (!this.isActive(context)) {
      if (sessionLease) {
        await this.rollbackPreparedCoordinator(
          runtime,
          sessionLease,
          sessionLeaseIsFresh,
        );
      }
      throw new DOMException('Live call ended.', 'AbortError');
    }
    if (!this.options.host.setCoordinator(context.epoch, locator)) {
      if (sessionLease) {
        await this.rollbackPreparedCoordinator(
          runtime,
          sessionLease,
          sessionLeaseIsFresh,
        );
      }
      throw new DOMException('Live call ended.', 'AbortError');
    }
    context.coordinator = locator;
    context.coordinatorLease = sessionLease;
    context.coordinatorFresh = sessionLeaseIsFresh;
    if (!context.stopping) {
      this.startBackgroundObserver(context, runtime.bridge, sessionId);
    }
    return locator;
  }

  // 【補足】コーディネーターセッションを Live 会話用に準備する。
  // - 新規作成時は sourcePersisted（ソース情報が安全に保存済み）を必須とする（再開候補の判定に使うため【推測】）
  // - 会話ごとの隔離ディレクトリを実体化し、セッションの cwd をそこへ移す（allowedRoots で範囲を制限）
  // - 再開したセッションが既にプロンプト実行中なら cwd は動かせないので、既に隔離ディレクトリにいるかだけ確認
  // - 最後に Live 会話アクティブ状態にする
  // 失敗時はロールバックしてから例外を再送出する。
  private async prepareCoordinatorSession(
    context: LiveCallContext,
    runtime: WorkspaceRuntime,
    session: BridgeSession,
    requirePersistedSource: boolean,
  ): Promise<void> {
    try {
      if (requirePersistedSource && session.sourcePersisted !== true) {
        throw new Error(
          'Live session source metadata was not persisted safely.',
        );
      }
      const conversationCwd =
        await this.options.materializeConversationDirectory(session.sessionId);
      if (!this.isActive(context)) {
        throw new DOMException('Live call ended.', 'AbortError');
      }
      if (!requirePersistedSource && session.hasActivePrompt === true) {
        if (session.currentCwd !== conversationCwd) {
          throw new Error(
            'Active Live session is outside its isolated conversation directory.',
          );
        }
        await runtime.bridge.setSessionLiveConversationActive(
          session.sessionId,
          true,
        );
        return;
      }
      const changed = await runtime.bridge.changeSessionCwd(session.sessionId, {
        path: conversationCwd,
        allowedRoots: [runtime.workspaceCwd],
        managedRelocation: 'live-conversation',
      });
      if (changed.newCwd !== conversationCwd) {
        throw new Error('Live session directory relocation was rejected.');
      }
      session.currentCwd = changed.newCwd;
      await runtime.bridge.setSessionLiveConversationActive(
        session.sessionId,
        true,
      );
      if (!this.isActive(context)) {
        throw new DOMException('Live call ended.', 'AbortError');
      }
    } catch (error) {
      await this.rollbackPreparedCoordinator(
        runtime,
        session,
        requirePersistedSource,
      );
      throw error;
    }
  }

  // 【補足】準備途中のコーディネーターセッションを片付ける。実行中・既存接続ならクライアントを外すだけ、
  // それ以外はセッションを終了し、新規作成分なら記録ファイルも削除、空の会話ディレクトリも破棄する。
  // ここでのエラーはすべて無視し、呼び出し元の元のエラーを優先する。
  private async rollbackPreparedCoordinator(
    runtime: WorkspaceRuntime,
    session: BridgeSession,
    removeFreshTranscript: boolean,
  ): Promise<void> {
    const bridge = runtime.bridge;
    let sessionClosed = false;
    try {
      if (session.hasActivePrompt === true) {
        if (session.clientId) {
          await bridge.detachClient(session.sessionId, session.clientId);
        }
      } else if (session.attached) {
        if (session.clientId) {
          await bridge.detachClient(session.sessionId, session.clientId);
        }
      } else {
        sessionClosed = await bridge.killSession(session.sessionId, {
          requireZeroAttaches: true,
        });
      }
    } catch {
      /* preserve the original setup failure */
      // 元のセットアップ失敗（の例外）を優先して伝えるため、ここでの失敗は無視する。
    }
    if (!sessionClosed) return;
    if (removeFreshTranscript) {
      try {
        const transcriptRemoved = await createWorkspaceRuntimeSessionService(
          runtime,
        ).removeSession(session.sessionId);
        if (transcriptRemoved) bridge.markSessionCatalogChanged();
      } catch {
        /* preserve the original setup failure */
        // 元のセットアップ失敗（の例外）を優先して伝えるため、ここでの失敗は無視する。
      }
    }
    try {
      await this.options.discardEmptyConversationDirectory(session.sessionId);
    } catch {
      /* preserve the original setup failure */
      // 元のセットアップ失敗（の例外）を優先して伝えるため、ここでの失敗は無視する。
    }
  }

  // 【補足】コーディネーターセッションで 1 ターン実行し、応答テキストを集める。処理の流れ:
  // 1. 現在の最終イベント id を記録し、ターン用の AbortController とタイムアウトタイマーを用意
  // 2. イベント購読（collect）を先に開始する。ワーカー（サブセッション）の検出は全イベントで行い、
  //    それ以外は promptId が一致するイベントだけを処理する（Host の状態テキスト更新もここ）:
  //    - agent_message_chunk: 応答テキストを蓄積し、未送信分を BACKEND_CONTEXT_FLUSH_MS 後にまとめて
  //      onAgentMessage で音声モデルへ送る
  //    - tool_call: 溜まったメッセージを即送信（ツール実行前の発言を先に伝える）
  //    - turn_complete / turn_error: 停止理由を記録してループ終了
  // 3. sendPrompt でプロンプトを送り（prompt は表示・記録用、modelPrompt はモデルへ渡す委任用 XML）、
  //    ターン完了と収集完了を待つ
  // 4. finally で必ずタイマー解除・購読の中断・登録解除を行う
  private async runCoordinatorTurn(
    context: LiveCallContext,
    locator: LiveSessionLocator,
    prompt: string,
    modelPrompt: string,
    onPromptAdmitted?: () => void,
    onAgentMessage?: (text: string) => void,
  ): Promise<CollectedTurn> {
    if (!this.isActive(context) || context.stopping) {
      throw new DOMException('Live call ended.', 'AbortError');
    }
    const runtime = context.runtime;
    if (!runtime) throw new Error('Conversation workspace is unavailable.');
    const bridge = runtime.bridge;
    const promptId = randomUUID();
    const lastEventId = bridge.getSessionLastEventId(locator.sessionId);
    const turnAbort = new AbortController();
    context.turnAborts.add(turnAbort);
    this.inFlightTurnAborts.add(turnAbort);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      turnAbort.abort();
    }, this.turnTimeoutMs);
    timer.unref?.();
    const signal = turnAbort.signal;
    let text = '';
    let agentMessage = '';
    let agentMessageTimer: ReturnType<typeof setTimeout> | undefined;
    let stopReason: string | undefined;
    const flushAgentMessage = () => {
      if (agentMessageTimer) {
        clearTimeout(agentMessageTimer);
        agentMessageTimer = undefined;
      }
      if (!agentMessage.trim()) return;
      onAgentMessage?.(agentMessage);
      agentMessage = '';
    };
    const scheduleAgentMessageFlush = () => {
      if (agentMessageTimer || !agentMessage.trim()) return;
      agentMessageTimer = setTimeout(
        flushAgentMessage,
        BACKEND_CONTEXT_FLUSH_MS,
      );
      agentMessageTimer.unref?.();
    };
    context.flushBackendContext = flushAgentMessage;
    const collect = (async () => {
      for await (const event of bridge.subscribeEvents(locator.sessionId, {
        lastEventId,
        signal,
      })) {
        await this.captureWorker(context, event);
        if (event.promptId !== promptId) continue;
        const update = sessionUpdate(event);
        this.updateCoordinatorStatus(context, update);
        if (update?.['sessionUpdate'] === 'agent_message_chunk') {
          // Discrete frames (background status, realtime transcript echoes)
          // carry the live RPC's promptId when a same-turn background result
          // is consumed inline; they are never the turn's answer.
          // 独立フレーム（バックグラウンド状態通知、realtime 書き起こしのエコー）は、同じターン内で
          // バックグラウンド結果がインラインで消費されると live RPC の promptId を持つことがあるが、
          // ターンの回答になることは決してない。
          if (isDiscreteMessageUpdate(update)) continue;
          const chunk = updateText(update);
          text = appendBounded(text, chunk);
          agentMessage = appendBounded(agentMessage, chunk);
          scheduleAgentMessageFlush();
        } else if (update?.['sessionUpdate'] === 'tool_call') {
          flushAgentMessage();
        } else if (event.type === 'turn_complete') {
          flushAgentMessage();
          this.options.host.setStatusText(context.epoch);
          const data = event.data as { stopReason?: unknown };
          stopReason =
            typeof data?.stopReason === 'string' ? data.stopReason : 'end_turn';
          break;
        } else if (event.type === 'turn_error') {
          this.options.host.setStatusText(context.epoch);
          const data = event.data as { message?: unknown };
          if (typeof data?.message === 'string') {
            text = appendBounded(text, `${text ? '\n' : ''}${data.message}`);
            agentMessage = appendBounded(
              agentMessage,
              `${agentMessage ? '\n' : ''}${data.message}`,
            );
          }
          flushAgentMessage();
          stopReason = 'error';
          break;
        }
      }
    })();
    try {
      try {
        const turn = bridge.sendPrompt(
          locator.sessionId,
          {
            sessionId: locator.sessionId,
            prompt: [{ type: 'text', text: prompt }],
          },
          signal,
          {
            promptId,
            modelPrompt,
            deadlineMs: this.turnTimeoutMs,
            onPromptAdmitted: () => {
              context.coordinatorPromptAdmitted = true;
              onPromptAdmitted?.();
            },
          },
        );
        await turn;
        await collect;
      } catch (error) {
        if (timedOut) throw new Error('Live backend turn timed out.');
        throw error;
      }
      if (!stopReason) {
        if (timedOut) throw new Error('Live backend turn timed out.');
        if (signal.aborted) {
          throw new DOMException('Live backend turn cancelled.', 'AbortError');
        }
        throw new Error('Live backend event stream ended before the turn.');
      }
      return { text, stopReason };
    } finally {
      flushAgentMessage();
      if (context.flushBackendContext === flushAgentMessage) {
        context.flushBackendContext = undefined;
      }
      if (this.isActive(context)) {
        this.options.host.setStatusText(context.epoch);
      }
      clearTimeout(timer);
      turnAbort.abort();
      await collect.catch(() => undefined);
      context.turnAborts.delete(turnAbort);
      this.inFlightTurnAborts.delete(turnAbort);
    }
  }

  // 【補足】コーディネーターセッションのイベントを通話中ずっと監視する（ターン外のイベントも含む）。
  // - 権限確認要求の発生/解決を追跡し、保留中があれば Host に表示する
  // - ワーカー（サブセッション）の作成を検出する
  // - バックグラウンドタスク完了通知（background_notification）とそれへの応答を集め、通知サイクルの完了時に
  //   その発生元がこの通話のワーカーであれば、内容を音声モデルへ文脈として送る（ユーザーへ音声で伝わる）
  // `AbortSignal.any([...])` はいずれかが中断されたら中断される合成シグナル（通話終了 or 監視の張り替え）。
  private startBackgroundObserver(
    context: LiveCallContext,
    bridge: AcpSessionBridge,
    sessionId: string,
  ): void {
    context.observerAbort?.abort();
    const observerAbort = new AbortController();
    context.observerAbort = observerAbort;
    const signal = AbortSignal.any([
      context.callAbort.signal,
      observerAbort.signal,
    ]);
    const lastEventId = bridge.getSessionLastEventId(sessionId);
    context.pendingPermissionRequestIds.clear();
    for (const interaction of bridge.getSessionSummary(sessionId)
      .pendingInteractions ?? []) {
      if (interaction.kind === 'permission') {
        context.pendingPermissionRequestIds.add(interaction.requestId);
      }
    }
    this.options.host.setPendingPermission(
      context.epoch,
      context.pendingPermissionRequestIds.size > 0,
    );
    void (async () => {
      let announcement = '';
      let response = '';
      let backgroundTaskId: string | undefined;
      try {
        for await (const event of bridge.subscribeEvents(sessionId, {
          lastEventId,
          signal,
        })) {
          const permission = toolPermissionEvent(event);
          if (permission) {
            if (permission.pending) {
              context.pendingPermissionRequestIds.add(permission.requestId);
            } else {
              context.pendingPermissionRequestIds.delete(permission.requestId);
            }
            this.options.host.setPendingPermission(
              context.epoch,
              context.pendingPermissionRequestIds.size > 0,
            );
          }
          await this.captureWorker(context, event);
          const update = sessionUpdate(event);
          if (update?.['sessionUpdate'] === 'agent_message_chunk') {
            const source = updateSource(update);
            if (source === 'background_notification') {
              const text = updateText(update);
              announcement = announcement
                ? appendBounded(announcement, `\n${text}`)
                : text;
              // A frame arriving after reply chunks is a same-execution
              // inline consumption, not a new announcement: keep the
              // accumulated response and the worker-gate key so the
              // executing turn's reply stays speakable. Cycle state resets
              // on `background_notification_turn_complete`.
              // 応答チャンクの後に届いたフレームは同じ実行内でのインライン消費であり、新しい通知ではない:
              // 蓄積済みの応答とワーカー判定用のキーを保持し、実行中ターンの応答を読み上げ可能なままにする。
              // サイクルの状態は `background_notification_turn_complete` でリセットされる。
              if (response === '') {
                const taskId = updateBackgroundTaskId(update);
                if (taskId !== undefined) backgroundTaskId = taskId;
              }
            } else if (source === 'background_notification_response') {
              response = appendBounded(response, updateText(update));
            }
          }
          if (event.type === 'background_notification_turn_complete') {
            const spoken = response.trim() || announcement.trim();
            if (
              spoken &&
              backgroundTaskId !== undefined &&
              context.workerIds.has(backgroundTaskId) &&
              this.isActive(context) &&
              !context.stopping &&
              context.realtime?.sendBackendContext(spoken)
            ) {
              this.options.host.setStatusText(context.epoch);
            }
            announcement = '';
            response = '';
            backgroundTaskId = undefined;
          }
        }
      } catch {
        /* call shutdown and session teardown both end this observer */
        // 通話の終了とセッションの破棄のどちらでもこの監視は（例外で）終わるので、無視してよい。
      } finally {
        if (context.observerAbort === observerAbort && this.isActive(context)) {
          context.pendingPermissionRequestIds.clear();
          this.options.host.setPendingPermission(context.epoch, false);
        }
      }
    })();
  }

  // 【補足】イベントがサブセッション作成を示していれば、そのセッションの親が本当に現在のコーディネーターか
  // を保存情報で確認してから、ワーカー一覧に追加して Host に通知する。重複・並行処理は pendingWorkerIds で防ぐ。
  private async captureWorker(
    context: LiveCallContext,
    event: BridgeEvent,
  ): Promise<void> {
    if (!this.isActive(context)) return;
    const runtime = context.runtime;
    const coordinatorId = context.coordinator?.sessionId;
    const sessionId = workerIdFromEvent(event);
    if (!runtime || !coordinatorId || !sessionId) return;
    if (
      sessionId === coordinatorId ||
      context.workerIds.has(sessionId) ||
      context.pendingWorkerIds.has(sessionId)
    ) {
      return;
    }
    context.pendingWorkerIds.add(sessionId);
    try {
      const parentSessionId =
        await createWorkspaceRuntimeSessionService(runtime).readParentSessionId(
          sessionId,
        );
      if (
        !this.isActive(context) ||
        context.coordinator?.sessionId !== coordinatorId ||
        parentSessionId !== coordinatorId ||
        context.workerIds.has(sessionId)
      ) {
        return;
      }
      context.workerIds.add(sessionId);
      context.workers.push({
        workspaceCwd: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
        sessionId,
      });
      this.options.host.setWorkers(context.epoch, context.workers);
    } finally {
      context.pendingWorkerIds.delete(sessionId);
    }
  }

  // 【補足】この context が現在の通話で、かつ中断されていないか。
  private isActive(context: LiveCallContext): boolean {
    return this.active === context && !context.callAbort.signal.aborted;
  }

  // 【補足】モデル応答の字幕を更新する。応答 id が変わったらリセット。字幕のソースは音声の書き起こし
  // （audio_transcript）を優先し、それが来た後のテキスト出力は無視、テキストから書き起こしに切り替わったら作り直す。
  // done=true なら確定テキストで置き換え、途中なら追記する。
  private updateOutputCaption(
    context: LiveCallContext,
    generation: number,
    event: RealtimeOutputTextEvent,
    done: boolean,
  ): void {
    if (!this.isInteractiveSocket(context, generation)) return;
    if (context.outputCaptionResponseId !== event.responseId) {
      context.outputCaption = '';
      context.outputCaptionResponseId = event.responseId;
      context.outputCaptionSource = undefined;
    }
    if (
      context.outputCaptionSource === 'audio_transcript' &&
      event.source === 'text'
    ) {
      return;
    }
    if (
      context.outputCaptionSource === 'text' &&
      event.source === 'audio_transcript'
    ) {
      context.outputCaption = '';
    }
    context.outputCaptionSource = event.source;
    context.outputCaption = (
      done ? event.text : `${context.outputCaption}${event.text}`
    ).slice(0, MAX_LIVE_CAPTION_CHARS);
    this.options.host.setCaption(context.epoch, context.outputCaption);
  }

  // 【補足】コーディネーターのイベントから Host の状態テキストを更新する。ツール実行開始時はツールの
  // タイトル（1 行目のみ、制御文字除去）を表示し、完了・失敗や応答テキストの到着でクリアする。
  private updateCoordinatorStatus(
    context: LiveCallContext,
    update: Record<string, unknown> | undefined,
  ): void {
    if (!update || context.stopping) return;
    const type = update['sessionUpdate'];
    if (type === 'tool_call') {
      const title = update['title'];
      this.options.host.setStatusText(
        context.epoch,
        typeof title === 'string'
          ? stripTerminalControlSequences(title).split(/\r?\n/, 1)[0]
          : undefined,
      );
      return;
    }
    if (type === 'tool_call_update') {
      const status = update['status'];
      if (status === 'completed' || status === 'failed') {
        this.options.host.setStatusText(context.epoch);
      }
      return;
    }
    if (type === 'agent_message_chunk') {
      this.options.host.setStatusText(context.epoch);
    }
  }

  // 【補足】generation が現在接続中の Realtime ソケットの世代か。isInteractiveSocket はさらに停止中でないこと。
  private isCurrentSocket(
    context: LiveCallContext,
    generation: number,
  ): boolean {
    return (
      this.isActive(context) &&
      context.connectedGeneration === generation &&
      context.realtimeGeneration === generation &&
      context.realtime !== undefined
    );
  }

  private isInteractiveSocket(
    context: LiveCallContext,
    generation: number,
  ): boolean {
    return !context.stopping && this.isCurrentSocket(context, generation);
  }

  // 【補足】現在の Realtime 接続を無効化する。世代番号を進めるので、以後その接続のコールバックは無視される。
  private invalidateRealtime(context: LiveCallContext): void {
    context.realtime = undefined;
    context.connectedGeneration = undefined;
    context.responseInFlight = false;
    context.speechInProgress = false;
    context.inputCommitPending = false;
    context.inputAwaitingResponse = false;
    context.outputCaption = '';
    context.outputCaptionResponseId = undefined;
    context.outputCaptionSource = undefined;
    context.realtimeGeneration += 1;
  }

  // 【補足】新規作成したが一度も使われなかった（確立前・プロンプト未受理）コーディネーターセッションを破棄する。
  // 開始直後に切った通話で空のセッションが一覧に残らないようにするため。
  private discardProvisionalCoordinator(context: LiveCallContext): void {
    const runtime = context.runtime;
    const session = context.coordinatorLease;
    if (
      !runtime ||
      !session ||
      !context.coordinatorFresh ||
      context.coordinatorEstablished ||
      context.coordinatorPromptAdmitted
    ) {
      return;
    }
    context.coordinatorLease = undefined;
    context.coordinatorFresh = false;
    context.coordinator = undefined;
    void this.rollbackPreparedCoordinator(runtime, session, true);
  }

  // 【補足】通話コンテキストを同期的に閉じる: ターン中断、確立済みコーディネーター id の
  // closedCoordinatorSessionIds への記録、画面共有停止、仮セッション破棄、active の解除、
  // 監視と通話全体の中断、Realtime 接続の無効化とクローズ。
  private closeContextNow(context: LiveCallContext): void {
    for (const abort of context.turnAborts) abort.abort();
    if (context.coordinatorEstablished && context.coordinator) {
      this.closedCoordinatorSessionIds.add(context.coordinator.sessionId);
    }
    this.stopScreenFeed(context);
    closeLiveAudioCapture(context.diagnosticInputCapture, 'context_closed');
    context.diagnosticInputCapture = undefined;
    this.discardProvisionalCoordinator(context);
    if (this.active === context) this.active = undefined;
    context.observerAbort?.abort();
    context.callAbort.abort();
    const realtime = context.realtime;
    this.invalidateRealtime(context);
    realtime?.close();
  }

  // 【補足】Live 会話のアクティブ状態をブリッジ側で解除してから（失敗は無視）、同期的に閉じる。
  private async closeContext(context: LiveCallContext): Promise<void> {
    this.stopScreenFeed(context);
    const runtime = context.runtime;
    const sessionId = context.coordinator?.sessionId;
    if (runtime && sessionId) {
      await runtime.bridge
        .setSessionLiveConversationActive(sessionId, false)
        .catch(() => undefined);
    }
    this.closeContextNow(context);
  }

  // 【補足】現在の通話を段階的停止なしで即座に閉じる（新しい通話の開始時・dispose 時）。
  private async closeActiveNow(): Promise<void> {
    const context = this.active;
    if (!context) return;
    context.stopping = true;
    this.options.host.setProviderReachability(undefined);
    for (const abort of context.turnAborts) abort.abort();
    this.stopScreenFeed(context);
    await this.closeContext(context);
  }
}
