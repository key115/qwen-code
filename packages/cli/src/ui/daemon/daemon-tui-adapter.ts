/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve` のようなバックグラウンドで動くエージェント本体）から
// 届く ACP（Agent Client Protocol）準拠のイベントストリームを、Ink TUI が扱う履歴アイテム
// （HistoryItem / tool_group）や権限要求の更新（DaemonTuiUpdate）に変換するアダプター。
// - reduceDaemonEventToTuiUpdates: 1 イベント → 0 個以上の UI 更新、という純粋な変換（reducer）。
// - DaemonTuiAdapter: イベント購読ループ（pump）の開始・停止・再接続位置（lastEventId）の管理と、
//   プロンプト送信・キャンセル・モデル切替・権限応答の RPC を担うクラス。
// デーモンから来るデータは信頼境界の外側とみなし、表示前に ANSI エスケープや制御文字、
// 双方向テキスト制御文字を除去（サニタイズ）する。端末を乗っ取るエスケープシーケンス注入を防ぐため。
// 【補足】調査時点では本番コードからの import は見当たらず、daemon-tui-adapter.test.ts から利用されている。

import type {
  ContentBlock,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { isVisionBridgeNoticeDisplay } from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import {
  FINDING_CONFIDENCES,
  FINDING_OUTCOMES,
  FINDING_SEVERITIES,
  FINDING_SOURCES,
  REPORT_FINDINGS_LEVELS,
} from '@qwen-code/qwen-code-core/tools/report-findings.js';
import { isAdvisorDisplay } from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  ToolCallStatus,
  type HistoryItemToolGroup,
  type HistoryItemWithoutId,
  type IndividualToolCallDisplay,
} from '../types.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from '../utils/findings-coalescing.js';

// 【補足】デーモンから届く 1 イベント。id は再接続時の再開位置、v はプロトコルバージョン（1 のみ対応）、
// type はイベント種別（'session_update' 等）、data は種別ごとのペイロード（未検証なので unknown）。
export interface DaemonTuiEvent {
  id?: number;
  v: 1;
  type: string;
  data: unknown;
  originatorClientId?: string;
}

export interface DaemonTuiPromptResult {
  stopReason?: string;
  [key: string]: unknown;
}

// 【補足】デーモンのセッションに対するクライアント側インターフェース（依存性逆転のための抽象。
// テストではモックを渡せる）。events() は非同期ジェネレーター（AsyncGenerator）で、
// `for await` でイベントを 1 件ずつ受け取る（Java の Iterator を非同期にしたもの）。
export interface DaemonTuiSessionClient {
  readonly sessionId: string;
  readonly workspaceCwd: string;
  readonly lastEventId?: number;
  prompt(
    req: { prompt: ContentBlock[] },
    signal?: AbortSignal,
  ): Promise<DaemonTuiPromptResult>;
  events(opts?: {
    signal?: AbortSignal;
    lastEventId?: number;
    resume?: boolean;
  }): AsyncGenerator<DaemonTuiEvent>;
  cancel(): Promise<void>;
  setModel(modelId: string): Promise<Record<string, unknown>>;
  respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
  ): Promise<boolean>;
}

// 【補足】UI に渡す更新の判別共用体（discriminated union）。type フィールドの値で TS が
// 残りのフィールドの型を絞り込める（Java の sealed interface + パターンマッチに近い）。
export type DaemonTuiUpdate =
  | {
      type: 'history';
      item: HistoryItemWithoutId;
      daemonEventId?: number;
    }
  | {
      type: 'permission_request';
      requestId: string;
      request: RequestPermissionRequest;
      daemonEventId?: number;
    }
  | {
      type: 'tool_group_update';
      item: HistoryItemToolGroup;
      daemonEventId?: number;
    }
  | {
      type: 'permission_resolved';
      requestId: string;
      outcome?: unknown;
      daemonEventId?: number;
    }
  | {
      type: 'model_switched';
      modelId: string;
      daemonEventId?: number;
    }
  | {
      type: 'disconnected';
      reason: string;
      daemonEventId?: number;
    };

export interface DaemonTuiAdapterOptions {
  session: DaemonTuiSessionClient;
  onUpdate: (update: DaemonTuiUpdate) => void;
}

// 【補足】reducer が保持する状態。ツール呼び出しを ID で保持し、挿入順（toolCallOrder）も記録して
// 上限（MAX_TOOL_CALLS）を超えたら古いものから捨てる。プロンプト送信ごとにクリアされる。
export interface DaemonTuiReducerState {
  toolCallsById: Map<string, IndividualToolCallDisplay>;
  toolCallOrder: string[];
}

export function createDaemonTuiReducerState(): DaemonTuiReducerState {
  return { toolCallsById: new Map(), toolCallOrder: [] };
}

function clearDaemonTuiReducerState(state: DaemonTuiReducerState): void {
  state.toolCallsById.clear();
  state.toolCallOrder.length = 0;
}

// 【補足】以下は表示量の上限と、端末制御シーケンス除去用の正規表現。
// OSC（ESC ]…BEL/ST）、DCS 等の文字列系（ESC P/X/^/_ … ST）、CSI（ESC [ …）、C1 制御（ESC @〜_）、
// 8 ビット版の C1 CSI（0x9B）と C1 文字列（0x90 等 … 0x9C）、双方向テキスト制御文字（Trojan Source 対策）。
// UNKNOWN_EVENT_TYPES 等は警告を一度だけ出すためのモジュールレベルの集合（上限付きでメモリ増加を防ぐ）。
const MAX_TOOL_CALLS = 128;
const MAX_PLAN_ENTRIES = 200;
const MAX_DISPLAY_TEXT_LENGTH = 20_000;
const MAX_UNKNOWN_EVENT_TYPES = 100;
const MAX_UNSUPPORTED_PROTOCOL_VERSIONS = 20;
const STOP_TIMEOUT_MS = 5_000;
const ESC = String.fromCharCode(27);
const OSC_RE = new RegExp(`${ESC}\\][\\s\\S]*?(?:\\x07|${ESC}\\\\)`, 'g');
const DCS_RE = new RegExp(`${ESC}[PX^_][\\s\\S]*?${ESC}\\\\`, 'g');
const CSI_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g');
const C1_RE = new RegExp(`${ESC}[@-Z\\\\-_]`, 'g');
const C1_CSI_RE = /\x9b[0-?]*[ -/]*[@-~]/g;
const C1_STRING_RE = /[\x90\x98\x9e\x9f][\s\S]*?\x9c/g;
const BIDI_CONTROL_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const UNKNOWN_EVENT_TYPES = new Set<string>();
const UNSUPPORTED_PROTOCOL_VERSIONS = new Set<string>();
const debugLogger = createDebugLogger('DAEMON_TUI_ADAPTER');

// 【補足】`value is Record<...>` は型ガード（type predicate）。true を返した場合、呼び出し側で
// value の型がその型に絞り込まれる。unknown のデータを安全に扱うための基本部品。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getTextContent(content: unknown): string | undefined {
  if (!isRecord(content)) {
    return undefined;
  }
  return getString(content['text']);
}

function getSessionUpdate(data: unknown): Record<string, unknown> | undefined {
  if (!isRecord(data) || !isRecord(data['update'])) {
    return undefined;
  }
  return data['update'];
}

// 【補足】ACP の 'plan' 更新（計画のエントリ配列）を「1. [status] content」形式のテキストに整形する。
function formatPlan(entries: unknown): string | undefined {
  if (!Array.isArray(entries)) {
    return undefined;
  }
  const lines = entries
    .slice(0, MAX_PLAN_ENTRIES)
    .filter(isRecord)
    .map((entry, index) => {
      const content = getString(entry['content']) ?? '';
      const status = getString(entry['status']) ?? 'pending';
      return `${index + 1}. [${sanitizeDisplayText(status)}] ${sanitizeDisplayText(content)}`;
    })
    .filter((line) => line.trim().length > 0);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

// 【補足】デーモン側のツール状態文字列（ACP 表記と内部表記の両方）を TUI の ToolCallStatus に変換する。
// 未知の値は安全側に倒して Error 扱いにする。
function mapToolStatus(status: unknown): ToolCallStatus {
  switch (status) {
    case 'pending':
      return ToolCallStatus.Pending;
    case 'confirming':
      return ToolCallStatus.Confirming;
    case 'in_progress':
    case 'running':
      return ToolCallStatus.Executing;
    case 'completed':
    case 'success':
      return ToolCallStatus.Success;
    case 'failed':
    case 'error':
      return ToolCallStatus.Error;
    case 'canceled':
    case 'cancelled':
      return ToolCallStatus.Canceled;
    default:
      return ToolCallStatus.Error;
  }
}

// 【補足】切断理由やエラーメッセージ用のサニタイズ。制御シーケンスと改行以外の制御文字を除去し、
// 最大 500 文字に切り詰める。
function sanitizeReason(reason: string): string {
  const withoutAnsi = stripControlSequences(reason);
  let sanitized = '';
  for (const char of withoutAnsi) {
    const code = char.charCodeAt(0);
    if ((code < 32 && code !== 10) || code === 127 || isC1Control(code)) {
      continue;
    }
    sanitized += char;
    if (sanitized.length >= 500) {
      break;
    }
  }
  return sanitized;
}

// 【補足】表示テキスト用のサニタイズ。タブと改行は残し、それ以外の制御文字を除去、
// MAX_DISPLAY_TEXT_LENGTH（2 万文字）で切り詰める。
function sanitizeDisplayText(text: string): string {
  const stripped = stripControlSequences(text);
  let sanitized = '';
  for (const char of stripped) {
    const code = char.charCodeAt(0);
    if (
      (code < 32 && code !== 9 && code !== 10) ||
      code === 127 ||
      isC1Control(code)
    ) {
      continue;
    }
    sanitized += char;
    if (sanitized.length >= MAX_DISPLAY_TEXT_LENGTH) {
      break;
    }
  }
  return sanitized;
}

// 【補足】除去の順序が重要: 先に長い文字列系シーケンス（OSC/DCS/C1 文字列）を丸ごと消し、
// その後で短い CSI や単独の ESC+1 文字を消す。逆にすると中身だけが表示に残ってしまう。
function stripControlSequences(value: string): string {
  return value
    .replace(BIDI_CONTROL_RE, '')
    .replace(OSC_RE, '')
    .replace(DCS_RE, '')
    .replace(C1_STRING_RE, '')
    .replace(C1_CSI_RE, '')
    .replace(CSI_RE, '')
    .replace(C1_RE, '');
}

function isC1Control(code: number): boolean {
  return code >= 0x80 && code <= 0x9f;
}

// 【補足】任意の JSON 風の値を再帰的に走査し、すべての文字列をサニタイズする（構造は維持）。
function sanitizeDaemonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return sanitizeDisplayText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDaemonValue(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entryValue]) => [
        key,
        sanitizeDaemonValue(entryValue),
      ]),
    );
  }
  return value;
}

function createSanitizedDaemonError(error: unknown): Error {
  const message = sanitizeReason(
    error instanceof Error ? error.message : String(error),
  );
  return new Error(`Daemon RPC failed: ${message}`);
}

function isEnumValue(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === 'string' && allowed.includes(value);
}

// The trust boundary for findings_list: past this check the payload reaches
// FindingsDisplay, which reads `findings` and its fields unconditionally.
// Anything short of the full typed shape — a discriminator-only payload, a
// missing array, a bad enum — falls back to the plain-text rendering instead
// of crashing the TUI.
// findings_list の信頼境界: このチェックを通過したペイロードは FindingsDisplay に渡され、
// FindingsDisplay は `findings` とそのフィールドを無条件に読み取る。完全な型の形を満たさないもの
// （判別子だけのペイロード、配列の欠落、不正な列挙値など）は、TUI をクラッシュさせる代わりに
// プレーンテキスト表示にフォールバックする。
function isFindingsListDisplay(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value['findings'])) {
    return false;
  }
  if (
    value['level'] !== undefined &&
    !isEnumValue(value['level'], REPORT_FINDINGS_LEVELS)
  ) {
    return false;
  }
  if (
    value['omittedFindings'] !== undefined &&
    typeof value['omittedFindings'] !== 'number'
  ) {
    return false;
  }
  return (value['findings'] as unknown[]).every(
    (entry) =>
      isRecord(entry) &&
      typeof entry['file'] === 'string' &&
      typeof entry['summary'] === 'string' &&
      typeof entry['shortSummary'] === 'string' &&
      typeof entry['failureScenario'] === 'string' &&
      isEnumValue(entry['severity'], FINDING_SEVERITIES) &&
      (entry['confidence'] === undefined ||
        isEnumValue(entry['confidence'], FINDING_CONFIDENCES)) &&
      (entry['source'] === undefined ||
        isEnumValue(entry['source'], FINDING_SOURCES)) &&
      (entry['outcome'] === undefined ||
        isEnumValue(entry['outcome'], FINDING_OUTCOMES)) &&
      (entry['line'] === undefined || typeof entry['line'] === 'number') &&
      (entry['id'] === undefined || typeof entry['id'] === 'string') &&
      (entry['category'] === undefined ||
        typeof entry['category'] === 'string') &&
      (entry['outcomeNote'] === undefined ||
        typeof entry['outcomeNote'] === 'string'),
  );
}

// 【補足】ツール結果（rawOutput）を TUI の resultDisplay 形式に変換する。
// 既知の構造化表示（vision bridge 通知、advisor、findings_list、diff、ANSI 出力、todo 等）は
// サニタイズしたうえで構造のまま渡し、専用コンポーネントで描画させる。
// それ以外は JSON 文字列化してテキストとして表示する（JSON 化できない値は String() で文字列化）。
function formatToolResultDisplay(
  value: unknown,
): IndividualToolCallDisplay['resultDisplay'] {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return sanitizeDisplayText(value);
  }
  if (isVisionBridgeNoticeDisplay(value)) {
    return sanitizeDaemonValue(
      value,
    ) as IndividualToolCallDisplay['resultDisplay'];
  }
  if (isAdvisorDisplay(value)) {
    return sanitizeDaemonValue(
      value,
    ) as IndividualToolCallDisplay['resultDisplay'];
  }
  if (
    isRecord(value) &&
    value['type'] === 'mcp_app' &&
    typeof value['fallbackText'] === 'string'
  ) {
    return sanitizeDisplayText(value['fallbackText']);
  }
  if (
    isRecord(value) &&
    (value['type'] === 'ask_user_question_answers' ||
      value['type'] === 'shell_result') &&
    typeof value['text'] === 'string'
  ) {
    return sanitizeDisplayText(value['text']);
  }
  if (isRecord(value) && value['type'] === 'findings_list') {
    // Discriminator-first rejection: a findings_list record that fails the
    // full shape check falls back to the text rendering below no matter
    // what other keys it carries, so `ansiOutput`/`fileDiff` cannot smuggle
    // it past the guard and into FindingsDisplay.
    // 判別子を優先した拒否: 完全な形のチェックに失敗した findings_list レコードは、他にどんなキーを
    // 持っていても下のテキスト表示にフォールバックする。これにより `ansiOutput`/`fileDiff` を
    // 抱き合わせてガードをすり抜け、FindingsDisplay に到達させることはできない。
    if (isFindingsListDisplay(value)) {
      return sanitizeDaemonValue(
        value,
      ) as IndividualToolCallDisplay['resultDisplay'];
    }
  } else if (
    isRecord(value) &&
    (typeof value['fileDiff'] === 'string' ||
      'ansiOutput' in value ||
      value['type'] === 'todo_list' ||
      value['type'] === 'plan_summary' ||
      value['type'] === 'task_execution' ||
      value['type'] === 'mcp_tool_progress')
  ) {
    return sanitizeDaemonValue(
      value,
    ) as IndividualToolCallDisplay['resultDisplay'];
  }
  try {
    return sanitizeDisplayText(JSON.stringify(value));
  } catch {
    return sanitizeDisplayText(String(value));
  }
}

// 【補足】ACP の tool_call の content 配列（{ content: { text } } または { text }）からテキストを抽出して連結する。
function formatToolContentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts = value
    .map((item) => {
      if (!isRecord(item)) {
        return undefined;
      }
      const content = item['content'];
      if (isRecord(content)) {
        const text = getString(content['text']);
        return text === undefined ? undefined : sanitizeDisplayText(text);
      }
      const text = getString(item['text']);
      return text === undefined ? undefined : sanitizeDisplayText(text);
    })
    .filter((part): part is string => part !== undefined && part.length > 0);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

// 【補足】セッション終了系イベント用に「切断通知」と「エラー履歴」の 2 つの更新をまとめて作る。
function terminalUpdates(
  event: DaemonTuiEvent,
  reason: string,
): DaemonTuiUpdate[] {
  const sanitizedReason = sanitizeReason(reason);
  return [
    {
      type: 'disconnected',
      reason: sanitizedReason,
      daemonEventId: event.id,
    },
    {
      type: 'history',
      item: {
        type: 'error',
        text: `Daemon session disconnected: ${sanitizedReason}`,
      },
      daemonEventId: event.id,
    },
  ];
}

// 【補足】ACP の tool_call / tool_call_update を、状態（state）に蓄積したツール呼び出しとマージし、
// 現在のツール一覧全体を 1 つの tool_group 履歴アイテムとして返す。
// - _meta.toolLifecycle だけを持ち状態も内容もない更新は無視する（ライフサイクル通知のみのため）。
// - 新しい値がないフィールドは前回値（previous）を引き継ぐ（差分更新に対応）。
// - state が無い場合はその 1 件だけの tool_group を返す。
function toolUpdateToHistoryItem(
  update: Record<string, unknown>,
  state?: DaemonTuiReducerState,
): HistoryItemToolGroup | undefined {
  const lifecycleMeta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  if (
    lifecycleMeta?.['toolLifecycle'] !== undefined &&
    update['status'] === undefined &&
    update['content'] === undefined
  )
    return undefined;
  const toolCallId = getString(update['toolCallId']);
  if (!toolCallId) {
    return undefined;
  }

  const title = getString(update['title']);
  const kind = getString(update['kind']);
  const safeToolCallId = sanitizeDisplayText(toolCallId);
  const safeTitle =
    title === undefined ? undefined : sanitizeDisplayText(title);
  const safeKind = kind === undefined ? undefined : sanitizeDisplayText(kind);
  const rawOutput = formatToolResultDisplay(update['rawOutput']);
  const contentOutput = formatToolContentText(update['content']);
  const previous = state?.toolCallsById.get(toolCallId);
  const tool: IndividualToolCallDisplay = {
    callId: safeToolCallId,
    name: safeKind ?? safeTitle ?? previous?.name ?? safeToolCallId,
    description:
      safeTitle ?? safeKind ?? previous?.description ?? safeToolCallId,
    resultDisplay: rawOutput ?? contentOutput ?? previous?.resultDisplay,
    status:
      update['status'] == null
        ? (previous?.status ?? ToolCallStatus.Pending)
        : mapToolStatus(update['status']),
    // Confirmation UI is driven by daemon permission_request events. The
    // in-process ToolCallConfirmationDetails shape contains callbacks and is
    // not directly serializable across the daemon boundary.
    // 確認 UI はデーモンの permission_request イベントで駆動する。プロセス内の
    // ToolCallConfirmationDetails の形はコールバックを含むため、デーモン境界を越えて直接シリアライズできない。
    confirmationDetails: previous?.confirmationDetails,
  };

  if (state && !state.toolCallsById.has(toolCallId)) {
    state.toolCallOrder.push(toolCallId);
  }
  state?.toolCallsById.set(toolCallId, tool);
  if (state) {
    while (state.toolCallOrder.length > MAX_TOOL_CALLS) {
      const oldest = state.toolCallOrder.shift();
      if (oldest !== undefined) {
        state.toolCallsById.delete(oldest);
      }
    }
    // A delivered findings list REPLACES the session's earlier one: the
    // projection keeps a single logical report, so the previous list's
    // entry takes the replacement marker instead of rendering beside it.
    // 新たに届いた findings リストは、セッション内の以前のリストを「置き換える」。投影（projection）は
    // 論理的に 1 つのレポートだけを保持するため、以前のリストの項目は並べて描画せず、置き換え済みマーカーにする。
    if (isFindingsListDisplay(tool.resultDisplay)) {
      for (const [id, entry] of state.toolCallsById) {
        if (id === toolCallId) continue;
        if (isFindingsListDisplay(entry.resultDisplay)) {
          state.toolCallsById.set(id, {
            ...entry,
            resultDisplay: SUPERSEDED_FINDINGS_MESSAGE,
          });
        }
      }
    }
  }
  return {
    type: 'tool_group',
    tools: Array.from(state?.toolCallsById.values() ?? [tool]),
  };
}

// 【補足】permission_request イベントのデータが最低限必要な形（requestId, sessionId, toolCall, options）を
// 満たしているか検証する型ガード。満たさないイベントは無視される。
function isPermissionRequestData(
  value: unknown,
): value is RequestPermissionRequest & { requestId: string } {
  return (
    isRecord(value) &&
    typeof value['requestId'] === 'string' &&
    typeof value['sessionId'] === 'string' &&
    isRecord(value['toolCall']) &&
    typeof value['toolCall']['toolCallId'] === 'string' &&
    typeof value['toolCall']['kind'] === 'string' &&
    Array.isArray(value['options']) &&
    value['options'].every(
      (option) => isRecord(option) && typeof option['optionId'] === 'string',
    )
  );
}

// 【補足】権限要求の表示用テキストをサニタイズする。ただし toolCallId は照合キーなので元の値のまま残す
// （サニタイズで値が変わると応答時に対応が取れなくなるため）。
function sanitizePermissionRequest(
  request: RequestPermissionRequest & { requestId: string },
): RequestPermissionRequest & { requestId: string } {
  const sanitizedToolCall = sanitizeDaemonValue(
    request.toolCall,
  ) as typeof request.toolCall;
  return {
    ...request,
    toolCall: {
      ...sanitizedToolCall,
      toolCallId: request.toolCall.toolCallId,
    },
    options: request.options.map((option) => ({
      ...option,
      name:
        typeof option.name === 'string'
          ? sanitizeDisplayText(option.name)
          : option.name,
    })),
  };
}

// 【補足】権限要求の結果を 'cancelled' か 'selected'+optionId の 2 形だけに正規化する。それ以外は undefined。
function sanitizePermissionOutcome(value: unknown): unknown | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const outcome = value['outcome'];
  if (outcome === 'cancelled') {
    return { outcome };
  }
  if (outcome === 'selected' && typeof value['optionId'] === 'string') {
    return { outcome, optionId: sanitizeDisplayText(value['optionId']) };
  }
  return undefined;
}

function warnUnknownEventTypeOnce(event: DaemonTuiEvent): void {
  const eventType = sanitizeDisplayText(event.type);
  if (UNKNOWN_EVENT_TYPES.has(eventType)) {
    return;
  }
  if (UNKNOWN_EVENT_TYPES.size >= MAX_UNKNOWN_EVENT_TYPES) {
    return;
  }
  UNKNOWN_EVENT_TYPES.add(eventType);
  debugLogger.warn('[DaemonTuiAdapter] Unknown daemon event type:', {
    eventType,
    eventId: event.id,
  });
}

function shouldReportUnsupportedProtocolVersion(version: unknown): boolean {
  const sanitizedVersion = sanitizeDisplayText(String(version));
  if (UNSUPPORTED_PROTOCOL_VERSIONS.has(sanitizedVersion)) {
    return false;
  }
  if (UNSUPPORTED_PROTOCOL_VERSIONS.size >= MAX_UNSUPPORTED_PROTOCOL_VERSIONS) {
    return false;
  }
  UNSUPPORTED_PROTOCOL_VERSIONS.add(sanitizedVersion);
  return true;
}

// Wire close-reason tokens are internal identifiers; only the stop path has
// copy of its own. Everything else renders the same generic line rather than
// leaking tokens like `client_close` into the transcript.
// 通信上のクローズ理由トークンは内部識別子であり、独自の文言を持つのは停止経路だけ。
// それ以外はすべて同じ汎用の 1 行を表示し、`client_close` のようなトークンを会話記録に漏らさない。
const SESSION_CLOSED_REASON_COPY: Record<string, string> = {
  client_close: 'Session closed',
  last_client_detached: 'Session closed after the last client detached',
  idle_timeout: 'Session closed after idle timeout',
};

// 【補足】デーモンイベント 1 件を UI 更新の配列に変換する reducer（state を渡した場合はツール状態を更新する）。
// 主な分岐:
// - session_update: エージェントの発話チャンク → 'gemini_content' 履歴、tool_call 系 → tool_group 更新、
//   plan → info 履歴。ユーザー発話や思考（thought）チャンクは表示しない。
// - permission_request / permission_resolved: 権限ダイアログの表示・解決。
// - model_switched / model_fallback: モデル切替・フォールバックの通知。
// - session_closed / session_died / client_evicted / stream_error: 切断として扱う。
// - 未知の種別: 一度だけ警告ログを出して無視（前方互換性）。
export function reduceDaemonEventToTuiUpdates(
  event: DaemonTuiEvent,
  state?: DaemonTuiReducerState,
): DaemonTuiUpdate[] {
  switch (event.type) {
    case 'session_update': {
      const update = getSessionUpdate(event.data);
      const sessionUpdate = getString(update?.['sessionUpdate']);
      const text = getTextContent(update?.['content']);

      if (sessionUpdate === 'user_message_chunk') {
        return [];
      }

      if (sessionUpdate === 'agent_message_chunk' && text) {
        return [
          {
            type: 'history',
            item: { type: 'gemini_content', text: sanitizeDisplayText(text) },
            daemonEventId: event.id,
          },
        ];
      }

      if (sessionUpdate === 'agent_thought_chunk') {
        return [];
      }

      if (
        update &&
        (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update')
      ) {
        const item = toolUpdateToHistoryItem(update, state);
        return item
          ? [{ type: 'tool_group_update', item, daemonEventId: event.id }]
          : [];
      }

      if (sessionUpdate === 'plan') {
        const text = formatPlan(update?.['entries']);
        return text
          ? [
              {
                type: 'history',
                item: { type: 'info', text },
                daemonEventId: event.id,
              },
            ]
          : [];
      }

      return [];
    }

    case 'permission_request': {
      if (!isPermissionRequestData(event.data)) {
        return [];
      }
      const request = sanitizePermissionRequest(event.data);
      return [
        {
          type: 'permission_request',
          requestId: request.requestId,
          request,
          daemonEventId: event.id,
        },
      ];
    }

    case 'permission_resolved': {
      if (
        !isRecord(event.data) ||
        typeof event.data['requestId'] !== 'string'
      ) {
        return [];
      }
      const outcome = sanitizePermissionOutcome(event.data['outcome']);
      return [
        {
          type: 'permission_resolved',
          requestId: event.data['requestId'],
          outcome,
          daemonEventId: event.id,
        },
      ];
    }

    case 'model_switched': {
      if (!isRecord(event.data) || typeof event.data['modelId'] !== 'string') {
        return [];
      }
      const modelId = sanitizeDisplayText(event.data['modelId']);
      return [
        {
          type: 'model_switched',
          modelId,
          daemonEventId: event.id,
        },
        {
          type: 'history',
          item: {
            type: 'info',
            text: `Model switched to ${modelId}`,
          },
          daemonEventId: event.id,
        },
      ];
    }

    case 'model_fallback': {
      if (
        !isRecord(event.data) ||
        typeof event.data['fromModel'] !== 'string' ||
        typeof event.data['toModel'] !== 'string'
      ) {
        return [];
      }
      const fromModel = sanitizeDisplayText(event.data['fromModel']);
      const toModel = sanitizeDisplayText(event.data['toModel']);
      return [
        {
          type: 'history',
          item: {
            type: 'notification',
            text: `Model ${fromModel} unavailable, falling back to ${toModel}`,
          },
          daemonEventId: event.id,
        },
      ];
    }

    case 'session_closed': {
      const data = isRecord(event.data) ? event.data : {};
      const reason =
        data['persistenceUnconfirmed'] === true
          ? 'Workspace runtime stopped; session persistence is unconfirmed'
          : data['cause'] === 'workspace_runtime_stop'
            ? 'Workspace runtime stopped.'
            : (SESSION_CLOSED_REASON_COPY[getString(data['reason']) ?? ''] ??
              'Session closed');
      return terminalUpdates(event, reason);
    }

    case 'session_died': {
      const reason =
        isRecord(event.data) && typeof event.data['reason'] === 'string'
          ? event.data['reason']
          : 'session_died';
      return terminalUpdates(event, reason);
    }

    case 'client_evicted': {
      const reason =
        isRecord(event.data) && typeof event.data['reason'] === 'string'
          ? event.data['reason']
          : 'client_evicted';
      return terminalUpdates(event, reason);
    }

    case 'stream_error': {
      const reason =
        isRecord(event.data) && typeof event.data['error'] === 'string'
          ? event.data['error']
          : 'stream_error';
      return terminalUpdates(event, reason);
    }

    default:
      warnUnknownEventTypeOnce(event);
      return [];
  }
}

// 【補足】デーモンセッションと TUI をつなぐ状態付きアダプター。
// lifecycle は 'idle' → 'running' → 'stopping' → 'idle' と遷移する。
// - start(): イベント購読ループ（pumpEvents）を開始。停止処理中に呼ばれたら停止完了後に再開する予約をする。
// - stop(): AbortController で購読を中断し、最大 STOP_TIMEOUT_MS（5 秒）だけ終了を待つ。
//   時間切れなら強制的に idle に戻す。
// - pumpGeneration: 古い pump の finally が新しい pump の状態を壊さないよう、世代番号で区別する。
// - busy: 同時に 2 つのプロンプトを送らないためのフラグ。
export class DaemonTuiAdapter {
  private readonly session: DaemonTuiSessionClient;
  private readonly onUpdate: (update: DaemonTuiUpdate) => void;
  private readonly reducerState = createDaemonTuiReducerState();
  private eventController: AbortController | null = null;
  private eventPump: Promise<void> | null = null;
  private lastSeenEventId: number | undefined;
  private lifecycle: 'idle' | 'running' | 'stopping' = 'idle';
  private restartAfterStop = false;
  private pumpGeneration = 0;
  private busy = false;

  constructor(options: DaemonTuiAdapterOptions) {
    this.session = options.session;
    this.onUpdate = options.onUpdate;
    this.lastSeenEventId = options.session.lastEventId;
  }

  start(): void {
    if (this.lifecycle === 'running') {
      return;
    }
    if (this.lifecycle === 'stopping') {
      this.restartAfterStop = true;
      return;
    }
    this.startPump();
  }

  private startPump(): void {
    this.eventController = new AbortController();
    this.lifecycle = 'running';
    const generation = ++this.pumpGeneration;
    this.eventPump = this.pumpEvents(this.eventController.signal, generation);
  }

  async stop(): Promise<void> {
    if (this.lifecycle === 'idle') {
      return;
    }
    this.lifecycle = 'stopping';
    this.eventController?.abort();
    if (this.eventPump) {
      try {
        const drained = await this.waitForPumpToDrain(this.eventPump);
        if (!drained && this.lifecycle === 'stopping') {
          debugLogger.error(
            '[DaemonTuiAdapter] Event pump did not drain within timeout; forcing idle',
          );
          this.forceIdleAfterPumpTimeout();
        }
      } catch {
        /* pump errors are converted into updates */
        /* pump のエラーは更新（disconnected 等）に変換済みなので、ここでは無視する */
      }
    }
  }

  // 【補足】プロンプトを送信し、ターン終了まで待つ。応答内容自体は events() 経由のイベントで届く。
  // 送信前に reducer 状態をクリアして、ツール一覧を新しいターン分だけにする。
  // 失敗時はデーモンとの接続が壊れたとみなして切断扱いにし、サニタイズ済みのエラーを投げる。
  async sendPrompt(
    prompt: string | ContentBlock[],
  ): Promise<DaemonTuiPromptResult> {
    this.assertRunning();
    if (this.busy) {
      throw new Error('A prompt is already in progress');
    }
    this.busy = true;
    clearDaemonTuiReducerState(this.reducerState);
    const promptBlocks =
      typeof prompt === 'string'
        ? ([{ type: 'text', text: prompt }] as ContentBlock[])
        : prompt;
    try {
      const result = await this.session.prompt(
        { prompt: promptBlocks },
        this.eventController?.signal,
      );
      return typeof result.stopReason === 'string'
        ? { ...result, stopReason: sanitizeReason(result.stopReason) }
        : result;
    } catch (error) {
      this.reportDaemonFailure(error, { disconnect: true });
      throw createSanitizedDaemonError(error);
    } finally {
      this.busy = false;
    }
  }

  async cancel(): Promise<void> {
    this.assertRunning();
    try {
      await this.session.cancel();
    } catch (error) {
      this.reportDaemonFailure(error);
      throw createSanitizedDaemonError(error);
    }
  }

  async setModel(modelId: string): Promise<Record<string, unknown>> {
    this.assertRunning();
    try {
      return await this.session.setModel(modelId);
    } catch (error) {
      this.reportDaemonFailure(error);
      throw createSanitizedDaemonError(error);
    }
  }

  async approvePermission(
    requestId: string,
    optionId: string,
  ): Promise<boolean> {
    this.assertRunning();
    try {
      return await this.session.respondToPermission(requestId, {
        outcome: { outcome: 'selected', optionId },
      });
    } catch (error) {
      this.reportDaemonFailure(error);
      throw createSanitizedDaemonError(error);
    }
  }

  async rejectPermission(requestId: string): Promise<boolean> {
    this.assertRunning();
    try {
      return await this.session.respondToPermission(requestId, {
        outcome: { outcome: 'cancelled' },
      });
    } catch (error) {
      this.reportDaemonFailure(error);
      throw createSanitizedDaemonError(error);
    }
  }

  get currentSessionId(): string {
    return this.session.sessionId;
  }

  get workspaceCwd(): string {
    return this.session.workspaceCwd;
  }

  // 【補足】TS の getter（プロパティのように `adapter.lastEventId` で読める）。再接続時の再開位置。
  get lastEventId(): number | undefined {
    return this.lastSeenEventId ?? this.session.lastEventId;
  }

  // 【補足】イベント購読ループ本体。lastEventId から再開（resume）しつつイベントを受け取り、
  // プロトコルバージョンを確認して reducer に通し、得られた更新を onUpdate に渡す。
  // ストリームが中断以外の理由で終わったら切断として通知する。finally では、自分が最新の世代の場合のみ
  // 状態を idle に戻し、再開予約があれば start() し直す。
  private async pumpEvents(
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    try {
      const resumeId = this.lastSeenEventId ?? this.session.lastEventId;
      for await (const event of this.session.events({
        signal,
        lastEventId: resumeId,
        resume: true,
      })) {
        if (signal.aborted) {
          break;
        }
        if (event.id !== undefined) {
          this.lastSeenEventId = event.id;
        }
        if ((event as { v?: unknown }).v !== 1) {
          if (
            !shouldReportUnsupportedProtocolVersion(
              (event as { v?: unknown }).v,
            )
          ) {
            continue;
          }
          this.emit({
            type: 'history',
            item: {
              type: 'error',
              text: `Unsupported daemon protocol version: ${sanitizeDisplayText(
                String((event as { v?: unknown }).v),
              )}`,
            },
            daemonEventId: event.id,
          });
          continue;
        }
        for (const update of reduceDaemonEventToTuiUpdates(
          event,
          this.reducerState,
        )) {
          this.emit(update);
        }
      }
      if (!signal.aborted) {
        this.emit({
          type: 'disconnected',
          reason: 'event stream ended',
        });
        this.emit({
          type: 'history',
          item: { type: 'info', text: 'Daemon event stream ended' },
        });
      }
    } catch (error) {
      if (!signal.aborted) {
        const message = sanitizeReason(
          error instanceof Error ? error.message : String(error),
        );
        this.emit({ type: 'disconnected', reason: message });
      }
    } finally {
      if (this.pumpGeneration === generation) {
        this.eventController = null;
        this.eventPump = null;
        const shouldRestart = this.restartAfterStop;
        this.restartAfterStop = false;
        this.lifecycle = 'idle';
        if (shouldRestart) {
          this.start();
        }
      }
    }
  }

  // 【補足】RPC 失敗の報告。disconnect 指定かつ実行中なら購読を中断して切断として扱い、
  // それ以外はエラーを履歴に表示するだけにする。
  private reportDaemonFailure(
    error: unknown,
    options: { disconnect?: boolean } = {},
  ): void {
    const message = sanitizeReason(
      error instanceof Error ? error.message : String(error),
    );
    if (options.disconnect && this.lifecycle === 'running') {
      this.lifecycle = 'stopping';
      this.eventController?.abort();
      this.emit({ type: 'disconnected', reason: message });
      return;
    }
    this.emit({
      type: 'history',
      item: { type: 'error', text: `Daemon RPC failed: ${message}` },
    });
  }

  private emit(update: DaemonTuiUpdate): void {
    try {
      this.onUpdate(update);
    } catch {
      /* isolate renderer callback failures from the daemon event pump */
      /* 描画側コールバックの失敗が、デーモンのイベント購読ループに波及しないよう隔離する */
    }
  }

  private assertRunning(): void {
    if (this.lifecycle !== 'running') {
      throw new Error('Daemon TUI adapter is not running');
    }
  }

  // 【補足】pump の終了とタイムアウトを Promise.race で競わせ、時間内に終わったら true を返す。
  // timeout.unref() はこのタイマーだけが残っていても Node プロセスの終了を妨げないようにする指定。
  private async waitForPumpToDrain(pump: Promise<void>): Promise<boolean> {
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pump.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timeout = setTimeout(() => {
            timedOut = true;
            resolve();
          }, STOP_TIMEOUT_MS);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
    return !timedOut;
  }

  // 【補足】pump が時間内に終わらなかった場合の強制リセット。世代番号を進めることで、
  // 後から古い pump の finally が実行されても状態を上書きしないようにする。
  private forceIdleAfterPumpTimeout(): void {
    const staleController = this.eventController;
    staleController?.abort();
    this.pumpGeneration += 1;
    const shouldRestart = this.restartAfterStop;
    this.restartAfterStop = false;
    this.eventController = null;
    this.eventPump = null;
    this.lifecycle = 'idle';
    if (shouldRestart) {
      this.start();
    }
  }
}
