/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済みの会話トランスクリプト（JSONL のチャット記録 = TranscriptRecordInput）を
// 1 件ずつ読み、ACP の SessionUpdate（user_message_chunk / agent_message_chunk / tool_call / plan など）に
// 変換して「再生（replay）」する状態機械（DefaultTranscriptReplayMachine）と、その出力を組み立てる
// ヘルパー群（createTranscript*Update）を提供する。セッション再読み込み時に、ライブ実行時と同じ形の
// イベント列を UI に流し直すために使う。
// 主な利用元:
// - packages/cli/src/acp-integration/session/history-replayer.ts（ACP の session/load・ページング再生。
//   createTranscriptReplayMachine() を呼ぶ）
// - packages/sdk-typescript/src/daemon/ui/chat-record-transcript.ts（ブラウザ／SDK 側でのトランスクリプト表示）
// - packages/cli/src/acp-integration/session/emitters/*.ts（ライブ送出側も同じ createTranscript*Update を使い、
//   ライブとリプレイで同じ形の更新になるようにしている）
// ブラウザ向けの再生バンドルにも含まれるため、Node.js 専用モジュールを実行時に import しないよう注意している
// （下の import 群のコメント参照）。パッケージ外へは `@qwen-code/acp-bridge/transcriptReplay` として公開。

import {
  parseHookLifecycle,
  type HookLifecycleEvent,
} from '@qwen-code/qwen-code-core/telemetry/hook-lifecycle-contract.js';

import {
  DAEMON_INPUT_ANNOTATIONS_META_KEY,
  parseBackgroundNotificationTurn,
} from './bridgeTypes.js';
import type {
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from '@agentclientprotocol/sdk';
// Use the Node-free transcriptRecords subpath so the browser replay bundle
// does not pull in the full core package barrel.
// 日本語
// Node 非依存の transcriptRecords サブパスを使い、ブラウザ用リプレイバンドルが
// core パッケージ全体のバレル（barrel: まとめて re-export する index）を取り込まないようにする。
import {
  isInternalCodeModeToolResult,
  projectUserTranscriptForDisplay,
  stripGeneratedAttachmentTokens,
  type TranscriptProjectionDiagnostic,
  type TranscriptRecordInput,
  type TranscriptReplayGapInput,
} from '@qwen-code/qwen-code-core/transcriptRecords';
// Telemetry event names, matched against the `ui_telemetry` records this
// module projects. Its own Node-free subpath: `constants.ts` imports nothing,
// and core's `utils/` layer may not re-export a value from outside itself.
// 日本語
// テレメトリのイベント名。このモジュールが変換する `ui_telemetry` レコードと照合する。
// 専用の Node 非依存サブパスを使う: `constants.ts` は何も import せず、また core の `utils/` 層は
// 自分の外にある値を re-export してはいけないことになっているため。
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from '@qwen-code/qwen-code-core/telemetryConstants';
// Node-free like the subpaths above: the compaction utils' only runtime
// import is the pure shell-result helper, so the browser replay bundle
// stays Node-free.
// 日本語
// 上のサブパスと同様に Node 非依存: 圧縮ユーティリティの実行時 import は純粋なシェル結果ヘルパーだけなので、
// ブラウザ用リプレイバンドルは Node 非依存のまま保たれる。
import { compactToolResultDisplayForRecording } from '@qwen-code/qwen-code-core/utils/toolResultDisplayCompaction.js';
import {
  GOAL_PAUSE_REASON_COMMAND,
  isGoalCheckpointBookkeepingRecord,
  parseGoalSnapshotV2,
  parseGoalStateCause,
  parseGoalStateRecordPayloadV2,
  projectGoalCard,
  type GoalSnapshotV2,
  type GoalStateCause,
} from '@qwen-code/qwen-code-core/goalWire';
// Type-only (erased): this module ships in the browser replay bundle.
// 型のみ（コンパイル時に消える）: このモジュールはブラウザ用リプレイバンドルに含まれるため。
// 【補足】`import type` は Java の import と違い、JS 出力から完全に削除される。core パッケージ本体（Node 依存）を
// 実行時に読み込まずに型だけ使うための書き方。
import type {
  QwenAgentMessageMeta,
  SessionAgentAuthor,
  SessionAgentStep,
  SessionAgentTerminalStatus,
  ToolResultDisplay,
} from '@qwen-code/qwen-code-core';

// 【補足】ツール呼び出しの記録はあるが結果の記録が無いまま履歴が終わっていた場合（前回の実行がツール完了前に
// 終了した等）に、finalize() が失敗結果として表示する定型メッセージ。
export const MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE =
  'Tool result missing from saved history; the previous run likely ended ' +
  'before this tool completed.';
// 【補足】ツール結果のプレビュー文字列（_meta.qwenTranscript.resultPreviewText）の最大文字数。巨大な出力で
// 再生イベントが膨らまないよう切り詰める。`100_000` の `_` は数値の区切り（Java と同じ）。
const MAX_RESULT_PREVIEW_TEXT_LENGTH = 100_000;

// 【補足】再生マシンが 1 件の記録から生成する出力の単位。sourceRecordId = 元の記録の uuid、
// emissionOrdinal = 同じ記録から何番目に生成された更新か、update = UI に送る ACP の SessionUpdate。
export interface TranscriptReplayEmission {
  readonly sourceRecordId: string;
  readonly sourceTimestamp?: string;
  readonly emissionOrdinal: number;
  readonly update: SessionUpdate;
}

// 【補足】再生中に積算するトークン使用量と API 時間（cumulativeUsage）。ページング再生ではページをまたいで引き継ぐ。
export interface TranscriptReplayUsageState {
  readonly promptTokens: number;
  readonly cachedTokens: number;
  readonly candidateTokens: number;
  readonly apiTimeMs: number;
}

// 【補足】「呼び出しは見たが結果をまだ見ていない」ツール呼び出し。結果記録が来たら閉じ、最後まで来なければ
// finalize() で MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE 付きの失敗として閉じる。
export interface PendingTranscriptToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly resolvedToolName?: string;
  readonly sourceRecordId: string;
  readonly sourceTimestamp?: string;
  /**
   * The transcript's own id when dedup renamed `callId` (`<id>:2`). Skip
   * sets derived from chat history hold RAW ids, so finalize must match
   * against both.
   *
   * 日本語
   * 重複排除（dedup）で `callId` が改名された（`<id>:2`）ときの、トランスクリプト上の元の id。
   * チャット履歴から作られるスキップ集合は生の（RAW）id を持つので、finalize は両方と照合する必要がある。
   */
  readonly rawCallId?: string;
  /**
   * Set once a timing frame has claimed this call, so a second telemetry
   * record naming the same recorded id resolves to the next allocation
   * instead of re-claiming this one. Persisted with the rest of the pending
   * entry because a page can split between a call and its telemetry.
   *
   * 日本語
   * タイミングフレームがこの呼び出しを一度対応付けたら設定される。同じ記録 id を名指す 2 つ目のテレメトリ
   * 記録は、これを再取得せず次の割り当て（改名された次の呼び出し）に解決される。呼び出しとそのテレメトリの間で
   * ページが分かれることがあるので、他の保留情報と一緒に永続化する。
   */
  readonly timingMatched?: true;
  readonly toolLifecycleExecutionId?: string;
}

// 【補足】再生マシンの持ち越し状態（シリアライズ可能、バージョン v: 1）。snapshot() で取り出し、次ページ再生時に
// initialState として渡すことで、ページをまたいで未完了のツール呼び出し・使用量・ゴール状態を引き継ぐ。
export interface TranscriptReplayStateV1 {
  readonly v: 1;
  readonly pendingToolCalls: readonly PendingTranscriptToolCall[];
  readonly cumulativeUsage: TranscriptReplayUsageState;
  readonly goalState?: GoalSnapshotV2;
  readonly goalCause?: GoalStateCause;
}

// 【補足】tool_call 更新に載せる表示用メタデータ（タイトル、対象ファイル位置、ツール種別 kind）。
export interface TranscriptReplayToolMetadata {
  readonly title: string;
  readonly locations: readonly ToolCallLocation[];
  readonly kind: ToolKind;
}

// 【補足】表示に関する処理を外から差し込むアダプター（Strategy パターン相当）。acp-bridge は CLI のツール登録や
// UI 実装に依存しないため、CLI 側（history-replayer.ts の presentationAdapter()）が実装を渡す。
// 末尾の `?` 付きメソッドは省略可能（実装しなくてもよい）。
export interface TranscriptReplayPresentationAdapter {
  resolveToolMetadata(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
  ): TranscriptReplayToolMetadata;
  formatHistoryGap(gap: TranscriptReplayGapInput): string;
  buildToolResultContentPrefix?(
    resultDisplay: unknown,
  ): readonly ToolCallContent[];
}

// 【補足】createTranscriptReplayMachine() のオプション。initialState = 前ページからの引き継ぎ状態、
// gaps = 履歴の欠落区間、onDiagnostic = 壊れた記録などの診断通知、skipFinalizeCallIds = finalize で
// 「結果欠落」として閉じなくてよい呼び出し id 集合。
export interface TranscriptReplayMachineOptions {
  readonly initialState?: TranscriptReplayStateV1;
  readonly gaps?: readonly TranscriptReplayGapInput[];
  readonly presentation?: TranscriptReplayPresentationAdapter;
  readonly onDiagnostic?: (diagnostic: TranscriptProjectionDiagnostic) => void;
  readonly skipFinalizeCallIds?: ReadonlySet<string>;
  /**
   * Emit a timing frame for every `ui_telemetry` record (see
   * {@link createTranscriptTimingUpdate}). Off by default: these frames add
   * one update per recorded request and per recorded tool call, and the bulk
   * `session/load` replay is capped at a fixed number of updates. Paged
   * replay, which is bounded by records and bytes per page, turns it on.
   *
   * 日本語
   * すべての `ui_telemetry` 記録についてタイミングフレームを出力する（{@link createTranscriptTimingUpdate} 参照）。
   * 既定はオフ: これらのフレームは記録されたリクエストごと・ツール呼び出しごとに更新を 1 つ増やし、
   * 一括の `session/load` 再生は更新数の上限が固定されているため。記録数とバイト数でページごとに上限がある
   * ページング再生ではオンにする。
   */
  readonly includeTiming?: boolean;
}

// 【補足】再生マシンの公開インターフェース。
// - project(record): 記録 1 件を変換し、0 件以上の出力を返す（Iterable なので generator で遅延生成できる）。
// - finalize(): 全記録の処理後に呼び、未完了のツール呼び出しを閉じるなどの後始末出力を返す。
// - snapshot(): 現在の持ち越し状態を返す。
export interface TranscriptReplayMachine {
  project(record: TranscriptRecordInput): Iterable<TranscriptReplayEmission>;
  finalize(): Iterable<TranscriptReplayEmission>;
  snapshot(): TranscriptReplayStateV1;
}

// 【補足】各 SessionUpdate の `_meta` に載せる共通情報。timestamp（エポックミリ秒に変換）、
// sourceRecordIds（どの記録から来たか）、planToolCallId/todoPlanId（TODO 計画との紐付け）、
// resultPreviewText、extra（任意の追加メタ）など。buildUpdateMeta() が `_meta` オブジェクトに組み立てる。
interface UpdateMetaOptions {
  readonly timestamp?: string | number;
  readonly sourceRecordIds?: readonly string[];
  readonly planToolCallId?: string;
  readonly todoPlanId?: string;
  readonly resultPreviewText?: string;
  /**
   * Explicit `qwenTranscript.segmentId`. Set only where live and replay must
   * agree on a segment id the record alone determines (session agent
   * records); the replay machine then keeps it instead of deriving one.
   *
   * 日本語
   * 明示的な `qwenTranscript.segmentId`。記録単体で決まるセグメント id をライブと再生で一致させる必要がある
   * 箇所（セッションのエージェント記録）だけで設定する。その場合、再生マシンは自前で導出せずこれを保持する。
   */
  readonly segmentId?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface TranscriptMessageUpdateOptions extends UpdateMetaOptions {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly thought?: boolean;
}

export interface TranscriptToolCallStartOptions extends UpdateMetaOptions {
  readonly toolName: string;
  readonly callId: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly metadata: TranscriptReplayToolMetadata;
  readonly asUpdate?: boolean;
}

export interface TranscriptToolCallResultOptions extends UpdateMetaOptions {
  readonly toolName: string;
  readonly callId: string;
  readonly success: boolean;
  readonly message?: readonly unknown[];
  readonly resultDisplay?: unknown;
  readonly errorMessage?: string;
  readonly artifacts?: readonly unknown[];
  readonly contentPrefix?: readonly ToolCallContent[];
  /**
   * Producer identity for the AgentTool call this result closes. Rebuilt by
   * replay from the `task_execution` display so a reloaded session carries
   * the same `_meta.agent` the live wire had.
   *
   * 日本語
   * この結果が閉じる AgentTool 呼び出しの生成元（producer）の識別情報。再生時に `task_execution` 表示から
   * 再構築し、再読み込みしたセッションがライブ通信時と同じ `_meta.agent` を持つようにする。
   */
  readonly agent?: {
    agentName: string;
    depth: number;
    kind: 'subagent';
  };
}

// 【補足】TODO（計画）項目と計画全体の形。todo_write ツールの結果表示から抽出され、ACP の plan 更新になる。
export interface TranscriptTodoItem {
  readonly id?: string;
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
  readonly blockedBy?: readonly string[];
}

export interface TranscriptTodoPlan {
  readonly planId?: string;
  readonly sessionWorkflow?: boolean;
  readonly todos: TranscriptTodoItem[];
}

export interface TranscriptUsageUpdateOptions extends UpdateMetaOptions {
  readonly text?: string;
}

export interface TranscriptUsageMetadataInput {
  readonly promptTokenCount?: unknown;
  readonly candidatesTokenCount?: unknown;
  readonly totalTokenCount?: unknown;
  readonly thoughtsTokenCount?: unknown;
  readonly cachedContentTokenCount?: unknown;
}

// 【補足】再生で扱う /goal（自律目標）ステータスカードの種類。これ以外の kind は無視される。
const TRANSCRIPT_GOAL_STATUS_KINDS = new Set([
  'set',
  'achieved',
  'cleared',
  'failed',
  'aborted',
  // A paused goal is not running, and dropping the card here is not neutral:
  // the replay stream is what feeds the goal renderer, so the older `set` card
  // stays newest and every surface keeps claiming autonomous work is under way.
  // Kept in step with `GOAL_CARD_KINDS` in core's `goal-legacy-cards.ts`,
  // which the daemon-side readers validate the same on-disk cards against.
  // 日本語
  // 一時停止（paused）したゴールは実行中ではなく、ここでカードを捨てるのは中立ではない:
  // 再生ストリームがゴール描画の入力なので、古い `set` カードが最新のまま残り、すべての画面が
  // 自律的な作業が進行中だと表示し続けてしまう。core の `goal-legacy-cards.ts` の `GOAL_CARD_KINDS` と
  // 同期させること（デーモン側の読み取り処理は、同じディスク上のカードをそれで検証する）。
  'paused',
  'checking',
]);

interface TranscriptGoalStatus {
  readonly kind: string;
  readonly condition: string;
  readonly iterations?: number;
  readonly setAt?: number;
  readonly durationMs?: number;
  readonly lastReason?: string;
}

// 【補足】型ガード: null でも配列でもない object なら true（以降 value を Record として扱える）。
function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】メッセージの parts 配列のうち、テキスト部分をまとめて 1 つの表示用テキスト displayText に置き換える
// （最初のテキスト位置に 1 回だけ入れ、残りのテキスト部分は捨てる）。画像などテキスト以外はそのまま残す。
function replaceTextPartsForDisplay(
  parts: readonly unknown[] | undefined,
  displayText: string,
): readonly unknown[] {
  const projected: unknown[] = [];
  let replacedText = false;
  for (const part of parts ?? []) {
    if (isObjectRecord(part) && typeof part['text'] === 'string') {
      if (!replacedText && displayText.length > 0) {
        projected.push({ text: displayText });
      }
      replacedText = true;
    } else {
      projected.push(part);
    }
  }
  if (!replacedText && displayText.length > 0) {
    projected.push({ text: displayText });
  }
  return projected;
}

// 【補足】タイムスタンプ（数値または ISO 文字列）をエポックミリ秒に変換する。不正値なら undefined。
export function toTranscriptEpochMs(
  timestamp?: string | number,
): number | undefined {
  if (typeof timestamp === 'number') {
    return Number.isFinite(timestamp) ? timestamp : undefined;
  }
  if (typeof timestamp !== 'string') return undefined;
  const epochMs = new Date(timestamp).getTime();
  return Number.isFinite(epochMs) ? epochMs : undefined;
}

// 【補足】UpdateMetaOptions から SessionUpdate の `_meta` を組み立てる。値があるものだけを入れ、何も無ければ
// undefined を返す。`...(cond ? { k } : {})` は「条件を満たすときだけプロパティを追加する」TS/JS の定番イディオム。
function buildUpdateMeta(
  options: UpdateMetaOptions,
): Record<string, unknown> | undefined {
  const timestamp = toTranscriptEpochMs(options.timestamp);
  const sourceRecordIds = dedupeStrings(options.sourceRecordIds ?? []);
  const qwenTranscript = {
    ...(sourceRecordIds.length > 0 ? { sourceRecordIds } : {}),
    ...(options.planToolCallId
      ? { planToolCallId: options.planToolCallId }
      : {}),
    ...(options.resultPreviewText
      ? { resultPreviewText: options.resultPreviewText }
      : {}),
    ...(options.segmentId ? { segmentId: options.segmentId } : {}),
  };
  const meta: Record<string, unknown> = {
    ...(options.extra ?? {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(Object.keys(qwenTranscript).length > 0 ? { qwenTranscript } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

// 【補足】テキストメッセージの SessionUpdate を作る。role と thought から
// user_message_chunk / agent_thought_chunk（思考過程）/ agent_message_chunk を選ぶ。
// `as SessionUpdate` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
export function createTranscriptMessageUpdate(
  options: TranscriptMessageUpdateOptions,
): SessionUpdate {
  const meta = buildUpdateMeta(options);
  return {
    sessionUpdate:
      options.role === 'user'
        ? 'user_message_chunk'
        : options.thought
          ? 'agent_thought_chunk'
          : 'agent_message_chunk',
    content: { type: 'text', text: options.text },
    ...(meta ? { _meta: meta } : {}),
  } as SessionUpdate;
}

// 【補足】マルチエージェントの実行終了ステータス。`satisfies` は「値が型に適合するか検査するが、推論型は変えない」
// TS 4.9+ の構文で、ここでは列挙値の綴り間違いをコンパイル時に検出するために使っている。
const AGENT_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'offline',
] satisfies SessionAgentTerminalStatus[]);

/** `SubagentValidator`'s name constraint, re-checked on the replay side. （`SubagentValidator` のエージェント名制約を再生側でも再確認する。） */
const SUBAGENT_NAME_PATTERN = /^[\p{L}\p{N}_-]+$/u;

// 【補足】記録の author（発言エージェント情報）を検証して取り出す。必須の agentId/name が無ければ undefined。
function parseAgentAuthor(value: unknown): SessionAgentAuthor | undefined {
  if (
    !isObjectRecord(value) ||
    typeof value['agentId'] !== 'string' ||
    typeof value['name'] !== 'string'
  ) {
    return undefined;
  }
  const program = value['program'];
  return {
    agentId: value['agentId'],
    name: value['name'],
    ...(typeof value['color'] === 'string' ? { color: value['color'] } : {}),
    ...(program === 'qwen' || program === 'claude' || program === 'codex'
      ? { program }
      : {}),
    ...(typeof value['runtimeId'] === 'string'
      ? { runtimeId: value['runtimeId'] }
      : {}),
    ...(typeof value['squadName'] === 'string' && value['squadName']
      ? { squadName: value['squadName'] }
      : {}),
    ...(typeof value['memberSquadName'] === 'string' && value['memberSquadName']
      ? { memberSquadName: value['memberSquadName'] }
      : {}),
  };
}

// 【補足】エージェント実行のステップ一覧を検証して取り出す。flatMap で不正要素を除外（空配列を返すと消える）。
function parseAgentSteps(value: unknown): SessionAgentStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps = value.flatMap((step): SessionAgentStep[] =>
    isObjectRecord(step) &&
    typeof step['id'] === 'string' &&
    typeof step['title'] === 'string' &&
    (step['status'] === 'running' ||
      step['status'] === 'completed' ||
      step['status'] === 'failed')
      ? [{ id: step['id'], title: step['title'], status: step['status'] }]
      : [],
  );
  return steps.length > 0 ? steps : undefined;
}

export interface AgentRecordTranscriptUpdateInput {
  /** uuid of the `agent_message` / `agent_mention` record. （`agent_message` / `agent_mention` 記録の uuid。） */
  readonly recordId: string;
  readonly subtype: 'agent_message' | 'agent_mention';
  /** The record's `systemPayload`; validated here. （記録の `systemPayload`。ここで検証する。） */
  readonly payload: unknown;
  readonly timestamp?: string | number;
}

/**
 * The one session update a session multi-agent record projects to. Shared by
 * replay (`projectUserRecord`) and the ACP child's live emission when it
 * writes the record, so both carry the same role, text, `_meta.qwenAgentMessage`
 * and `qwenTranscript.{segmentId, sourceRecordIds}` and reconcile.
 *
 * - `agent_message`: an assistant chunk authored by the agent, segment
 *   `agent:<runId>`.
 * - `agent_mention`: a user chunk, segment `mention:<recordId>`.
 *
 * Returns `undefined` for a payload without display text.
 *
 * 日本語
 * セッションのマルチエージェント記録 1 件を変換した、唯一のセッション更新。再生（`projectUserRecord`）と、
 * ACP 子プロセスが記録を書くときのライブ送出の両方で共有され、両者が同じ role・テキスト・
 * `_meta.qwenAgentMessage`・`qwenTranscript.{segmentId, sourceRecordIds}` を持って突き合わせ（reconcile）できる。
 *
 * - `agent_message`: エージェントが書いたアシスタントのチャンク。セグメントは `agent:<runId>`。
 * - `agent_mention`: ユーザーのチャンク。セグメントは `mention:<recordId>`。
 *
 * 表示テキストの無いペイロードには `undefined` を返す。
 */
export function createAgentRecordTranscriptUpdate(
  input: AgentRecordTranscriptUpdateInput,
): SessionUpdate | undefined {
  const payload = isObjectRecord(input.payload) ? input.payload : undefined;
  if (!payload || typeof payload['displayText'] !== 'string') return undefined;
  const displayText = payload['displayText'];
  const author = parseAgentAuthor(payload['author']);
  if (input.subtype === 'agent_message') {
    const runId =
      typeof payload['runId'] === 'string' && payload['runId'].length > 0
        ? payload['runId']
        : undefined;
    const status =
      typeof payload['status'] === 'string' &&
      AGENT_TERMINAL_STATUSES.has(payload['status'])
        ? (payload['status'] as SessionAgentTerminalStatus)
        : undefined;
    const error =
      typeof payload['error'] === 'string' && payload['error'].length > 0
        ? payload['error']
        : undefined;
    const steps = parseAgentSteps(payload['steps']);
    const totalTokens =
      typeof payload['totalTokens'] === 'number' &&
      Number.isFinite(payload['totalTokens'])
        ? payload['totalTokens']
        : undefined;
    // A failed run can end with no reply text; show why instead of nothing.
    // TODO(multi-agent): UI copy for an empty failed reply is a placeholder.
    // 日本語: 失敗した実行は返信テキストなしで終わることがあるので、何も出さない代わりに理由を表示する。
    // TODO(multi-agent): 空の失敗返信に対する UI 文言は仮のもの。
    const squadOutcome =
      payload['squadOutcome'] === 'no_action' ? 'no_action' : undefined;
    // An empty chunk is dropped by the client's normalizer, so a squad
    // leader's silent "no action" turn carries a short placeholder; the UI
    // renders it from `squadOutcome`, not from this text.
    // 日本語
    // 空のチャンクはクライアントの正規化処理で捨てられるため、スクワッドリーダーの無言の「対応不要」ターンには
    // 短いプレースホルダーを入れる。UI はこのテキストではなく `squadOutcome` から描画する。
    const text =
      displayText.length > 0
        ? displayText
        : status && status !== 'completed'
          ? (error ?? `Agent run ${status}.`)
          : squadOutcome
            ? 'No action needed.'
            : '';
    if (text.length === 0) return undefined;
    const agentMeta: QwenAgentMessageMeta = {
      kind: 'agent_message',
      ...(author ? { author } : {}),
      ...(runId ? { runId } : {}),
      ...(status ? { status } : {}),
      ...(error ? { error } : {}),
      ...(steps ? { steps } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      ...(squadOutcome ? { squadOutcome } : {}),
    };
    return createTranscriptMessageUpdate({
      role: 'assistant',
      text,
      timestamp: input.timestamp,
      sourceRecordIds: [input.recordId],
      // TODO(multi-agent): a record without runId falls back to its uuid.
      // TODO(multi-agent): runId の無い記録は、その uuid にフォールバックする。
      segmentId: runId ? `agent:${runId}` : `agent-record:${input.recordId}`,
      extra: {
        source: 'agent_message',
        qwenAgentMessage: agentMeta,
        qwenDiscreteMessage: true,
      },
    });
  }
  if (displayText.length === 0) return undefined;
  const mentionedAgentIds = Array.isArray(payload['mentionedAgentIds'])
    ? payload['mentionedAgentIds'].filter(
        (id): id is string => typeof id === 'string',
      )
    : [];
  const mentionedSquadIds = Array.isArray(payload['mentionedSquadIds'])
    ? payload['mentionedSquadIds'].filter(
        (id): id is string => typeof id === 'string',
      )
    : [];
  const mentionError =
    typeof payload['error'] === 'string' && payload['error'].length > 0
      ? payload['error']
      : undefined;
  const sentTo = isObjectRecord(payload['sentTo'])
    ? payload['sentTo']
    : undefined;
  const mentionMeta: QwenAgentMessageMeta = {
    kind: 'agent_mention',
    mentionedAgentIds,
    ...(sentTo &&
    typeof sentTo['sessionId'] === 'string' &&
    typeof sentTo['workspaceCwd'] === 'string'
      ? {
          sentTo: {
            sessionId: sentTo['sessionId'],
            workspaceCwd: sentTo['workspaceCwd'],
            ...(typeof sentTo['title'] === 'string'
              ? { title: sentTo['title'] }
              : {}),
          },
        }
      : {}),
    ...(mentionedSquadIds.length > 0 ? { mentionedSquadIds } : {}),
    ...(mentionError ? { error: mentionError } : {}),
    ...(author ? { author } : {}),
  };
  return createTranscriptMessageUpdate({
    role: 'user',
    text: displayText,
    timestamp: input.timestamp,
    sourceRecordIds: [input.recordId],
    // The contract comment says `mention:<recordKey>`; the record uuid is
    // what both live and replay know, so it is the key here.
    // 日本語: 契約コメントでは `mention:<recordKey>` だが、ライブと再生の両方が知っているのは記録の uuid なので、
    // ここではそれをキーとする。
    segmentId: `mention:${input.recordId}`,
    extra: {
      source: 'agent_mention',
      qwenAgentMessage: mentionMeta,
      qwenDiscreteMessage: true,
    },
  });
}

// 【補足】ユーザーが添付した画像（base64 データ）を user_message_chunk の image コンテンツとして作る。
export function createTranscriptImageUpdate(
  options: UpdateMetaOptions & {
    readonly data: string;
    readonly mimeType: string;
  },
): SessionUpdate {
  const meta = buildUpdateMeta(options);
  return {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'image', data: options.data, mimeType: options.mimeType },
    ...(meta ? { _meta: meta } : {}),
  } as SessionUpdate;
}

// 【補足】本体データではなく attachmentId で参照する添付（画像／リソース）の更新を作る。必須項目が欠けていれば undefined。
// `as unknown as SessionUpdate` は、ACP の型定義に無い attachmentId を含むため一度 unknown を経由して強制キャストしている。
function createTranscriptAttachmentReferenceUpdate(
  reference: Record<string, unknown>,
  options: UpdateMetaOptions,
): SessionUpdate | undefined {
  if (
    (reference['type'] !== 'image' && reference['type'] !== 'resource') ||
    typeof reference['attachmentId'] !== 'string' ||
    typeof reference['mimeType'] !== 'string' ||
    typeof reference['size'] !== 'number'
  ) {
    return undefined;
  }
  const meta = buildUpdateMeta(options);
  return {
    sessionUpdate: 'user_message_chunk',
    content: {
      type: reference['type'],
      attachmentId: reference['attachmentId'],
      mimeType: reference['mimeType'],
      size: reference['size'],
    },
    ...(meta ? { _meta: meta } : {}),
  } as unknown as SessionUpdate;
}

// 【補足】トークン使用量フレームを作る。モデル応答の usageMetadata（Gemini 形式のフィールド名）を
// ACP 側の usage 形式（inputTokens/outputTokens/...）に変換し、`_meta.usage` に載せた空テキストの
// agent_message_chunk として返す。
export function createTranscriptUsageUpdate(
  usageMetadata: TranscriptUsageMetadataInput,
  options: TranscriptUsageUpdateOptions = {},
): SessionUpdate {
  const usage = {
    inputTokens: finiteNumber(usageMetadata.promptTokenCount) ?? 0,
    outputTokens: finiteNumber(usageMetadata.candidatesTokenCount) ?? 0,
    totalTokens: finiteNumber(usageMetadata.totalTokenCount) ?? 0,
    ...(finiteNumber(usageMetadata.thoughtsTokenCount) !== undefined
      ? { thoughtTokens: finiteNumber(usageMetadata.thoughtsTokenCount) }
      : {}),
    ...(finiteNumber(usageMetadata.cachedContentTokenCount) !== undefined
      ? {
          cachedReadTokens: finiteNumber(usageMetadata.cachedContentTokenCount),
        }
      : {}),
  };
  const meta = buildUpdateMeta({
    ...options,
    extra: { usage, ...(options.extra ?? {}) },
  });
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: options.text ?? '' },
    _meta: meta,
  } as SessionUpdate;
}

/**
 * Recorded timing for one model request or one tool call, read back from the
 * `ui_telemetry` records the telemetry loggers persist alongside the
 * conversation.
 *
 * Every field but `kind` and `durationMs` is optional and is only ever set
 * from a recorded value: a trajectory that shows a fabricated duration is
 * worse than one that shows none.
 *
 * 日本語
 * 1 回のモデルリクエストまたは 1 回のツール呼び出しについて記録されたタイミング。テレメトリのロガーが
 * 会話と一緒に永続化する `ui_telemetry` 記録から読み戻す。
 *
 * `kind` と `durationMs` 以外のフィールドはすべて省略可能で、記録された値からしか設定しない:
 * でっち上げの所要時間を表示する軌跡（trajectory）は、何も表示しないものより悪い。
 */
export interface TranscriptTimingMeta {
  readonly executionId?: string;
  readonly kind: 'request' | 'tool';
  /**
   * Epoch ms. A request is logged when its stream ends, so its start time is
   * a real subtraction from a real end time. A tool call carries one only when
   * its record does (`started_at_ms`): tool calls can be logged in one loop
   * after their whole batch settles, so the record's timestamp is the batch's
   * end and subtracting a tool's own duration from it would misplace it.
   *
   * 日本語
   * エポックミリ秒。リクエストはストリーム終了時に記録されるので、開始時刻は実際の終了時刻からの
   * 実際の引き算で求まる。ツール呼び出しは記録に `started_at_ms` がある場合だけ開始時刻を持つ:
   * ツール呼び出しはバッチ全体が決着した後に 1 つのループで記録されることがあり、記録のタイムスタンプは
   * バッチの終了時刻なので、そこからツール自身の所要時間を引くと位置がずれてしまう。
   */
  readonly startedAt?: number;
  readonly durationMs: number;
  /** `kind === 'request'`: dispatch to first user-visible content. （送信から最初にユーザーに見える内容までの時間 = TTFT。） */
  readonly ttftMs?: number;
  /** `kind === 'request'`: request start to first user-visible content. （リクエスト開始から最初に見える内容までの時間。） */
  readonly firstVisibleOffsetMs?: number;
  /** `kind === 'request'`: 'error' comes from an `api_error` record. （'error' は `api_error` 記録由来。） */
  readonly status?: 'ok' | 'error';
  readonly responseId?: string;
  readonly promptId?: string;
  readonly model?: string;
  /** `kind === 'tool'`: pairs the frame with its `tool_call` update. （このフレームを対応する `tool_call` 更新と結び付ける。） */
  readonly callId?: string;
  readonly toolName?: string;
  readonly toolStatus?: 'success' | 'error' | 'cancelled';
  /** Set when a subagent issued the request or tool call. （サブエージェントが発行したリクエスト／ツール呼び出しのとき設定。） */
  readonly subagentId?: string;
}

/**
 * Build a timing frame: an empty-text assistant chunk carrying `_meta.timing`.
 *
 * The carrier matches the usage frame's shape on purpose. An empty-text chunk
 * opens no message segment, and clients that do not know the key normalize it
 * to nothing, so the frame is inert for every existing reader.
 *
 * It deliberately carries no `_meta.usage`: a present `usage.durationMs` is
 * what tells the daemon host a frame came from a live model round rather than
 * replay, and reusing it here would double-count into the metrics ring.
 *
 * 日本語
 * タイミングフレームを作る: `_meta.timing` を持つ空テキストのアシスタントチャンク。
 *
 * 運び役（carrier）の形は意図的に使用量フレームと同じにしている。空テキストのチャンクはメッセージ
 * セグメントを開かず、このキーを知らないクライアントは何もしないものとして正規化するので、
 * 既存のすべての読み手にとって無害である。
 *
 * 意図的に `_meta.usage` を載せない: `usage.durationMs` があることが、そのフレームが再生ではなく
 * ライブのモデル往復から来たことをデーモンホストに伝える目印であり、ここで再利用するとメトリクスの
 * リングバッファに二重計上されてしまう。
 */
export function createTranscriptTimingUpdate(
  timing: TranscriptTimingMeta,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  const meta = buildUpdateMeta({
    ...options,
    extra: { timing, ...(options.extra ?? {}) },
  });
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: meta,
  } as SessionUpdate;
}

// 【補足】ツール実行のライフサイクルイベント（開始／終了）。交差型 `A & (B | C | D)` で、共通フィールドに
// phase ごとに異なるフィールドを組み合わせた判別可能ユニオン（discriminated union）。Java なら sealed interface と
// record の組み合わせに近い。`not_started` は実行に至らず終わった（承認拒否など）ケース。
export type TranscriptToolLifecycle = {
  readonly v: 1;
  readonly kind: 'tool';
  readonly executionId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly subagentId?: string;
} & (
  | {
      readonly phase: 'started';
      readonly executionStatus: 'running';
      readonly startedAt: number;
    }
  | {
      readonly phase: 'ended';
      readonly executionStatus: 'not_started';
      readonly endedAt: number;
      readonly outcome: 'success' | 'error' | 'cancelled';
    }
  | {
      readonly phase: 'ended';
      readonly executionStatus: 'success' | 'error' | 'cancelled';
      readonly startedAt: number;
      readonly endedAt: number;
      readonly executionDurationMs: number;
      readonly outcome: 'success' | 'error' | 'cancelled';
    }
);

// 【補足】記録内の toolLifecycle（unknown）を厳密に検証して TranscriptToolLifecycle を返す。phase ごとに
// あるべきフィールド・あってはならないフィールド・時刻の前後関係を確認し、少しでも矛盾すれば undefined。
export function parseToolLifecycle(
  value: unknown,
): TranscriptToolLifecycle | undefined {
  if (!isObjectRecord(value) || value['v'] !== 1 || value['kind'] !== 'tool')
    return undefined;
  const strings: Record<string, string> = {};
  for (const key of ['executionId', 'sessionId', 'callId', 'toolName']) {
    const entry = value[key];
    if (typeof entry !== 'string' || !entry.trim()) return undefined;
    strings[key] = entry;
  }
  const subagentId = value['subagentId'];
  if (
    subagentId !== undefined &&
    (typeof subagentId !== 'string' || !subagentId.trim())
  )
    return undefined;
  const shared = {
    v: 1 as const,
    kind: 'tool' as const,
    executionId: strings['executionId']!,
    sessionId: strings['sessionId']!,
    callId: strings['callId']!,
    toolName: strings['toolName']!,
    ...(typeof subagentId === 'string' ? { subagentId } : {}),
  };
  const startedAt = finiteNumber(value['startedAt']);
  if (value['phase'] === 'started') {
    if (
      value['executionStatus'] !== 'running' ||
      startedAt === undefined ||
      startedAt < 0 ||
      value['endedAt'] !== undefined ||
      value['outcome'] !== undefined ||
      value['executionDurationMs'] !== undefined
    )
      return undefined;
    return {
      ...shared,
      phase: 'started',
      executionStatus: 'running',
      startedAt,
    };
  }
  if (value['phase'] !== 'ended') return undefined;
  const endedAt = finiteNumber(value['endedAt']);
  const outcome = value['outcome'];
  if (
    endedAt === undefined ||
    endedAt < 0 ||
    (outcome !== 'success' && outcome !== 'error' && outcome !== 'cancelled')
  )
    return undefined;
  const executionStatus = value['executionStatus'];
  if (executionStatus === 'not_started') {
    if (
      value['startedAt'] !== undefined ||
      value['executionDurationMs'] !== undefined
    )
      return undefined;
    return { ...shared, phase: 'ended', executionStatus, endedAt, outcome };
  }
  const executionDurationMs = finiteNumber(value['executionDurationMs']);
  if (
    (executionStatus !== 'success' &&
      executionStatus !== 'error' &&
      executionStatus !== 'cancelled') ||
    startedAt === undefined ||
    startedAt < 0 ||
    endedAt < startedAt ||
    executionDurationMs === undefined ||
    executionDurationMs < 0
  )
    return undefined;
  return {
    ...shared,
    phase: 'ended',
    executionStatus,
    startedAt,
    endedAt,
    executionDurationMs,
    outcome,
  };
}

// 【補足】ツールライフサイクルを `_meta.toolLifecycle` に載せた tool_call_update を作る。
export function createTranscriptToolLifecycleUpdate(
  toolLifecycle: TranscriptToolLifecycle,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: toolLifecycle.callId,
    _meta: buildUpdateMeta({
      ...options,
      extra: { ...(options.extra ?? {}), toolLifecycle },
    }),
  } as SessionUpdate;
}

// 【補足】モデルリクエスト（kind: 'request'）の実行ライフサイクル。outcome の 'interrupted' + reason
// 'consumer_closed' は、受信側（消費者）が閉じたためにストリームが中断されたことを表す。
export type TranscriptExecutionLifecycle = {
  readonly v: 1;
  readonly kind: 'request';
  readonly executionId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly model: string;
  readonly startedAt: number;
  readonly subagentId?: string;
} & (
  | { readonly phase: 'started' }
  | {
      readonly phase: 'ended';
      readonly endedAt: number;
      readonly durationMs: number;
      readonly outcome: 'success' | 'error' | 'cancelled' | 'interrupted';
      readonly reason?: 'consumer_closed';
    }
);

// 【補足】記録内の executionLifecycle を検証する。reason は outcome が 'interrupted' のときだけ許される。
export function parseExecutionLifecycle(
  value: unknown,
): TranscriptExecutionLifecycle | undefined {
  if (
    !isObjectRecord(value) ||
    value['v'] !== 1 ||
    value['kind'] !== 'request'
  ) {
    return undefined;
  }
  const strings: Record<string, string> = {};
  for (const key of ['executionId', 'sessionId', 'promptId', 'model']) {
    const entry = value[key];
    if (typeof entry !== 'string' || !entry.trim()) return undefined;
    strings[key] = entry;
  }
  const startedAt = finiteNumber(value['startedAt']);
  if (startedAt === undefined || startedAt < 0) return undefined;
  const subagentId = value['subagentId'];
  if (
    subagentId !== undefined &&
    (typeof subagentId !== 'string' || !subagentId.trim())
  ) {
    return undefined;
  }
  const shared = {
    v: 1 as const,
    kind: 'request' as const,
    executionId: strings['executionId']!,
    sessionId: strings['sessionId']!,
    promptId: strings['promptId']!,
    model: strings['model']!,
    startedAt,
    ...(typeof subagentId === 'string' ? { subagentId } : {}),
  };
  if (value['phase'] === 'started') return { ...shared, phase: 'started' };
  if (value['phase'] !== 'ended') return undefined;
  const endedAt = finiteNumber(value['endedAt']);
  const durationMs = finiteNumber(value['durationMs']);
  const outcome = value['outcome'];
  if (
    endedAt === undefined ||
    endedAt < startedAt ||
    durationMs === undefined ||
    durationMs < 0 ||
    (outcome !== 'success' &&
      outcome !== 'error' &&
      outcome !== 'cancelled' &&
      outcome !== 'interrupted')
  ) {
    return undefined;
  }
  if (
    value['reason'] !== undefined &&
    (value['reason'] !== 'consumer_closed' || outcome !== 'interrupted')
  )
    return undefined;
  return {
    ...shared,
    phase: 'ended',
    endedAt,
    durationMs,
    outcome,
    ...(value['reason'] === 'consumer_closed'
      ? { reason: 'consumer_closed' as const }
      : {}),
  };
}

// 【補足】フック（hooks: ユーザー定義の前後処理）のライフサイクルを `_meta.hookLifecycle` に載せた空チャンクを作る。
export function createTranscriptHookLifecycleUpdate(
  hookLifecycle: HookLifecycleEvent,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: buildUpdateMeta({
      ...options,
      extra: { ...(options.extra ?? {}), hookLifecycle },
    }),
  } as SessionUpdate;
}

// 【補足】モデルリクエストのライフサイクルを `_meta.executionLifecycle` に載せた空チャンクを作る。
export function createTranscriptExecutionLifecycleUpdate(
  executionLifecycle: TranscriptExecutionLifecycle,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  return {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '' },
    _meta: buildUpdateMeta({
      ...options,
      extra: { ...(options.extra ?? {}), executionLifecycle },
    }),
  } as SessionUpdate;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * A subagent round's prompt id is `<sessionId>#<agentId>#<round>`; the main
 * session's is `<sessionId>########<n>`, which splits into nine parts rather
 * than three. Kept in step with `extractSubagentSuffix` in core's
 * `openaiLogger.ts`, the canonical reader of this shape.
 *
 * 日本語
 * サブエージェントのラウンドのプロンプト id は `<sessionId>#<agentId>#<round>`、メインセッションのものは
 * `<sessionId>########<n>` で、こちらは 3 つではなく 9 つに分割される。この形の正規の読み手である
 * core の `openaiLogger.ts` の `extractSubagentSuffix` と同期させること。
 */
function isSubagentPromptId(promptId: string | undefined): boolean {
  if (promptId === undefined) return false;
  const parts = promptId.split('#');
  if (parts.length !== 3) return false;
  const [, agentId, round] = parts;
  return Boolean(agentId) && /^\d+$/.test(round ?? '');
}

function parseToolTimingStatus(
  value: unknown,
): TranscriptTimingMeta['toolStatus'] {
  return value === 'success' || value === 'error' || value === 'cancelled'
    ? value
    : undefined;
}

/**
 * Project a `ui_telemetry` record's payload into a timing frame's metadata,
 * or `undefined` when the record carries no usable timing.
 *
 * Response text, tool arguments and token counts are deliberately left behind:
 * the first two are large and already in the conversation, and token counts
 * already ride on the usage frame.
 *
 * 日本語
 * `ui_telemetry` 記録のペイロードをタイミングフレームのメタデータに変換する。使えるタイミングが
 * 無ければ `undefined`。
 *
 * 応答テキスト、ツール引数、トークン数は意図的に持ち込まない: 前の 2 つは大きく既に会話に含まれており、
 * トークン数は既に使用量フレームに載っているため。
 */
function parseTelemetryTiming(
  payload: unknown,
): TranscriptTimingMeta | undefined {
  const uiEvent = isObjectRecord(payload)
    ? isObjectRecord(payload['uiEvent'])
      ? payload['uiEvent']
      : undefined
    : undefined;
  if (!uiEvent) return undefined;
  const eventName = uiEvent['event.name'];
  if (
    eventName !== EVENT_API_RESPONSE &&
    eventName !== EVENT_API_ERROR &&
    eventName !== EVENT_TOOL_CALL
  ) {
    return undefined;
  }
  const durationMs = finiteNumber(uiEvent['duration_ms']);
  if (durationMs === undefined || durationMs < 0) return undefined;

  const shared = {
    durationMs,
    ...(nonEmptyString(uiEvent['response_id']) !== undefined
      ? { responseId: nonEmptyString(uiEvent['response_id']) }
      : {}),
    ...(nonEmptyString(uiEvent['prompt_id']) !== undefined
      ? { promptId: nonEmptyString(uiEvent['prompt_id']) }
      : {}),
    ...(nonEmptyString(uiEvent['subagent_id']) !== undefined
      ? { subagentId: nonEmptyString(uiEvent['subagent_id']) }
      : {}),
  };

  if (eventName === EVENT_TOOL_CALL) {
    // Without a call id the frame cannot be paired with anything.
    // 呼び出し id が無いとフレームを何とも対応付けられない。
    const callId = nonEmptyString(uiEvent['call_id']);
    if (callId === undefined) return undefined;
    const toolName = nonEmptyString(uiEvent['function_name']);
    const toolStatus = parseToolTimingStatus(uiEvent['status']);
    // Earlier panel development builds recorded the same value as started_at.
    // 以前のパネル開発ビルドは同じ値を started_at として記録していた。
    const startedAt = finiteNumber(
      uiEvent['started_at_ms'] ?? uiEvent['started_at'],
    );
    // Legacy non-success records use zero for missing timing. A recorded start
    // distinguishes a measured zero duration from that placeholder.
    // 日本語: 旧形式の非成功記録は、タイミングが無いことを 0 で表していた。記録された開始時刻があれば、
    // 実測の 0 ミリ秒とそのプレースホルダーを区別できる。
    if (
      durationMs === 0 &&
      toolStatus !== 'success' &&
      (startedAt === undefined || startedAt < 0)
    )
      return undefined;
    return {
      kind: 'tool',
      ...shared,
      ...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
      callId,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolStatus !== undefined ? { toolStatus } : {}),
    };
  }

  const ttftMs = finiteNumber(uiEvent['ttft_ms']);
  const firstVisibleOffsetMs = finiteNumber(uiEvent['first_visible_offset_ms']);
  const model = nonEmptyString(uiEvent['model']);
  // A request is logged the moment its stream ends, so its `event.timestamp`
  // really is this span's end and the start time follows from the duration.
  // Tool calls are logged in a batch loop after the whole batch settles, so
  // the same subtraction would misplace a tool; theirs is read from the
  // record above — see `startedAt` on the type.
  // 日本語
  // リクエストはストリームが終わった瞬間に記録されるので、その `event.timestamp` はまさにこの区間の終了時刻であり、
  // 開始時刻は所要時間から求まる。ツール呼び出しはバッチ全体が決着した後のループで記録されるため、
  // 同じ引き算ではツールの位置がずれる。ツールの開始時刻は上の記録から読む — 型の `startedAt` 参照。
  const endMs = toTranscriptEpochMs(
    typeof uiEvent['event.timestamp'] === 'string'
      ? uiEvent['event.timestamp']
      : undefined,
  );
  return {
    kind: 'request',
    ...shared,
    ...(nonEmptyString(uiEvent['execution_id']) !== undefined
      ? { executionId: nonEmptyString(uiEvent['execution_id']) }
      : {}),
    ...(endMs !== undefined ? { startedAt: endMs - durationMs } : {}),
    status: eventName === EVENT_API_RESPONSE ? 'ok' : 'error',
    ...(ttftMs !== undefined && ttftMs >= 0 && ttftMs <= durationMs
      ? { ttftMs }
      : {}),
    ...(firstVisibleOffsetMs !== undefined &&
    firstVisibleOffsetMs >= 0 &&
    firstVisibleOffsetMs <= durationMs
      ? { firstVisibleOffsetMs }
      : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

// 【補足】ツール呼び出し開始の更新（ACP の tool_call、asUpdate 指定時は tool_call_update）を作る。
// タイトル・位置・種別は presentation アダプター由来のメタデータ、rawInput はツール引数。
// `_meta` にはツール名と provenance（組み込み／MCP など出自。MCP なら serverId も）を載せる。
export function createTranscriptToolCallStartUpdate(
  options: TranscriptToolCallStartOptions,
): SessionUpdate {
  const provenance = resolveToolProvenance(options.toolName);
  return {
    sessionUpdate: options.asUpdate ? 'tool_call_update' : 'tool_call',
    toolCallId: options.callId,
    status: options.status ?? 'pending',
    title: options.metadata.title,
    content: [],
    locations: [...options.metadata.locations],
    kind: options.metadata.kind,
    rawInput: options.args ?? {},
    _meta: buildUpdateMeta({
      ...options,
      extra: {
        toolName: options.toolName,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        ...(options.extra ?? {}),
      },
    }),
  } as SessionUpdate;
}

// 【補足】ツール呼び出し結果の tool_call_update（status: completed/failed）を作る。
// ライブ送出側（packages/cli/src/acp-integration/session/emitters/tool-call-emitter.ts）とも共有される。
export function createTranscriptToolCallResultUpdate(
  options: TranscriptToolCallResultOptions,
): SessionUpdate {
  const provenance = resolveToolProvenance(options.toolName);
  // Live results reach the daemon's replay journal uncompacted, and every
  // session/load embeds that journal. A single edit of a large file carries
  // the whole old and new file contents twice (diff content + rawOutput),
  // which ballooned one observed load response to ~40 MB (#16171). Emit the
  // same bounded display the recorder persists, so warm replay matches what
  // cold replay from the transcript already shows. Idempotent for the
  // already-sanitized displays cold replay passes in.
  // 日本語
  // ライブの結果は圧縮されないままデーモンの再生ジャーナルに届き、session/load のたびにそのジャーナル全体が
  // 埋め込まれる。大きなファイルを 1 回編集するだけで、旧・新ファイル内容全体が 2 回ずつ（diff コンテンツ +
  // rawOutput）運ばれ、観測された例では load 応答が約 40 MB に膨らんだ（#16171）。記録側が永続化するのと同じ
  // 上限付きの表示を出し、ウォーム再生（ジャーナル）がトランスクリプトからのコールド再生と同じ内容になるようにする。
  // コールド再生が渡してくる既にサニタイズ済みの表示に対しては冪等（何度適用しても結果が変わらない）。
  const resultDisplay = compactToolResultDisplayForRecording(
    options.resultDisplay as ToolResultDisplay | undefined,
  );
  const content = buildToolResultContent({ ...options, resultDisplay });
  const update: Record<string, unknown> = {
    sessionUpdate: 'tool_call_update',
    toolCallId: options.callId,
    status: options.success ? 'completed' : 'failed',
    content,
    _meta: buildUpdateMeta({
      ...options,
      resultPreviewText: getToolContentText(options.contentPrefix),
      extra: {
        toolName: options.toolName,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        ...(options.artifacts && options.artifacts.length > 0
          ? { artifacts: options.artifacts }
          : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.extra ?? {}),
      },
    }),
  };
  const rawOutput = getReplayRawOutput(resultDisplay);
  if (rawOutput !== undefined) update['rawOutput'] = rawOutput;
  return update as unknown as SessionUpdate;
}

// 【補足】コンテンツ配列からテキスト部分を改行区切りで連結しプレビュー用文字列を作る。
// MAX_RESULT_PREVIEW_TEXT_LENGTH を超えるなら（途中で切らず）プレビュー自体を諦めて undefined を返す。
function getToolContentText(
  content: readonly ToolCallContent[] | undefined,
): string | undefined {
  let text = '';
  for (const entry of content ?? []) {
    if (entry.type !== 'content' || entry.content.type !== 'text') continue;
    const next = entry.content.text;
    if (
      text.length + (text ? 1 : 0) + next.length >
      MAX_RESULT_PREVIEW_TEXT_LENGTH
    ) {
      return undefined;
    }
    text += `${text ? '\n' : ''}${next}`;
  }
  return text || undefined;
}

// 【補足】tool_call_update の rawOutput に入れる値を決める。切り詰め済みのファイル差分表示なら、
// 差分が完全な場合に限り fileName/fileDiff だけを返し、差分自体が切り詰められていれば rawOutput を省略する。
function getReplayRawOutput(resultDisplay: unknown): unknown {
  if (!isTruncatedSessionDiffDisplay(resultDisplay)) return resultDisplay;
  if (
    resultDisplay['fileDiffTruncated'] === true ||
    typeof resultDisplay['fileDiff'] !== 'string'
  ) {
    return undefined;
  }
  return {
    fileName: resultDisplay['fileName'],
    fileDiff: resultDisplay['fileDiff'],
  };
}

// 【補足】TODO 一覧を ACP の plan 更新に変換する。各項目の id / blockedBy は `_meta.qwenTodo` に、
// 累積使用量は `_meta.stats` に載せる。`'medium' as const` はリテラル型として固定するための指定。
export function createTranscriptPlanUpdate(
  todos: readonly TranscriptTodoItem[],
  cumulativeUsage?: TranscriptReplayUsageState,
  options: UpdateMetaOptions = {},
): SessionUpdate {
  const meta = buildUpdateMeta({
    ...options,
    extra: {
      ...(cumulativeUsage ? { stats: { ...cumulativeUsage } } : {}),
      ...(options.todoPlanId
        ? { qwenTodoPlan: { id: options.todoPlanId } }
        : {}),
      ...(options.extra ?? {}),
    },
  });
  return {
    sessionUpdate: 'plan',
    entries: todos.map((todo) => ({
      content: todo.content,
      priority: 'medium' as const,
      status: todo.status,
      ...(todo.id || todo.blockedBy
        ? {
            _meta: {
              qwenTodo: {
                ...(todo.id ? { id: todo.id } : {}),
                ...(todo.blockedBy ? { blockedBy: [...todo.blockedBy] } : {}),
              },
            },
          }
        : {}),
    })),
    ...(meta ? { _meta: meta } : {}),
  } as SessionUpdate;
}

// 【補足】todo_write ツールの結果表示（または引数）から TODO 項目配列だけを取り出す簡易版。
export function extractTranscriptTodos(
  resultDisplay: unknown,
  args?: Readonly<Record<string, unknown>>,
): TranscriptTodoItem[] | null {
  return extractTranscriptTodoPlan(resultDisplay, args)?.todos ?? null;
}

// 【補足】TODO 計画を取り出す。優先順位: 1) 結果表示から抽出、2) 結果表示が無い（null/undefined）ときだけ
// 引数 args.todos から復元。結果表示があるのに形式不明なら null（誤った計画を出さない）。
export function extractTranscriptTodoPlan(
  resultDisplay: unknown,
  args?: Readonly<Record<string, unknown>>,
): TranscriptTodoPlan | null {
  const fromDisplay = extractTodoPlanFromDisplay(resultDisplay);
  if (fromDisplay) return fromDisplay;
  if (resultDisplay !== null && resultDisplay !== undefined) return null;
  return args && Array.isArray(args['todos'])
    ? { todos: normalizeTodos(args['todos']) }
    : null;
}

// 【補足】再生マシンのファクトリー。実装クラスを外へ公開せず、インターフェース TranscriptReplayMachine として返す。
// 呼び出し元: packages/cli/src/acp-integration/session/history-replayer.ts、
// packages/sdk-typescript/src/daemon/ui/chat-record-transcript.ts。
export function createTranscriptReplayMachine(
  options: TranscriptReplayMachineOptions = {},
): TranscriptReplayMachine {
  return new DefaultTranscriptReplayMachine(options);
}

// 【補足】トランスクリプト再生の状態機械本体。記録を時系列順に project() に渡し、最後に finalize() を呼ぶ使い方を想定。
// 主な内部状態:
// - pendingToolCalls: 結果待ちのツール呼び出し（callId → 情報）
// - usedToolCallIds: 一度使った callId（重複した id を `<id>:2` のように改名するため）
// - gapByChild: 履歴欠落（gap）の直後にある記録 uuid → gap 情報（その記録の前に欠落通知を差し込む）
// - usage: 累積トークン使用量、goalState/goalCause: /goal の現在状態
class DefaultTranscriptReplayMachine implements TranscriptReplayMachine {
  private readonly pendingToolCalls = new Map<
    string,
    PendingTranscriptToolCall
  >();
  private readonly usedToolCallIds = new Set<string>();
  private readonly gapByChild = new Map<string, TranscriptReplayGapInput>();
  private readonly usage: {
    promptTokens: number;
    cachedTokens: number;
    candidateTokens: number;
    apiTimeMs: number;
  };
  private finalized = false;
  private goalState: GoalSnapshotV2 | undefined;
  private goalCause: GoalStateCause | undefined;

  // 【補足】`private readonly options` はコンストラクタ引数をそのままフィールドにする TS のパラメータプロパティ
  // （Java でフィールド宣言 + this.options = options を書くのと同じ）。initialState を検証して内部状態を復元する。
  constructor(private readonly options: TranscriptReplayMachineOptions) {
    const initialState = parseInitialState(
      options.initialState,
      options.onDiagnostic,
    );
    this.usage = { ...initialState.cumulativeUsage };
    this.goalState = initialState.goalState;
    this.goalCause = initialState.goalCause;
    for (const pending of initialState.pendingToolCalls) {
      this.pendingToolCalls.set(pending.callId, pending);
      this.usedToolCallIds.add(pending.callId);
    }
    for (const gap of options.gaps ?? []) {
      if (!this.gapByChild.has(gap.childUuid)) {
        this.gapByChild.set(gap.childUuid, gap);
      }
    }
  }

  // 【補足】`*` はジェネレーター関数（yield で値を 1 つずつ返す）。記録の type（user/assistant/tool_result/system）
  // ごとの project* メソッドへ振り分ける。内部の emit() は出力に共通処理を施す:
  // 1. バックグラウンド通知ターンなら `_meta.backgroundTurn` を付ける。
  // 2. 連続する同種のチャンク（lane）に同じ segmentId を付け、UI が 1 つのメッセージとしてまとめられるようにする。
  // 3. 境界となる更新（ツール呼び出し等）や独立メッセージ（discrete）でセグメントを区切る。
  *project(record: TranscriptRecordInput): Iterable<TranscriptReplayEmission> {
    if (this.finalized) {
      throw new Error(
        'Cannot project records after transcript replay finalize.',
      );
    }
    let ordinal = 0;
    let activeSegmentLane: string | undefined;
    let activeSegmentId: string | undefined;
    const backgroundTurn = parseBackgroundNotificationTurn(
      record.subtype === 'background_task_completed'
        ? undefined
        : (record as unknown as Record<string, unknown>)['backgroundTurn'],
    );
    const emit = (update: SessionUpdate): TranscriptReplayEmission => {
      if (backgroundTurn)
        update = { ...update, _meta: { ...update._meta, backgroundTurn } };
      const emissionOrdinal = ordinal++;
      const lane = transcriptSegmentLane(update);
      if (lane && (lane !== activeSegmentLane || !activeSegmentId)) {
        activeSegmentLane = lane;
        activeSegmentId = `${record.uuid}:${emissionOrdinal}`;
      } else if (!lane && isTranscriptSegmentBoundary(update)) {
        activeSegmentLane = undefined;
        activeSegmentId = undefined;
      }
      // An update that already names its segment (session agent records)
      // keeps it, so the live emission and this replay reconcile.
      // 日本語: 既に自分のセグメントを名指ししている更新（セッションのエージェント記録）はそれを保持し、
      // ライブ送出とこの再生が突き合わせできるようにする。
      const projectedUpdate =
        lane && activeSegmentId && !hasExplicitTranscriptSegmentId(update)
          ? withTranscriptSegmentId(update, activeSegmentId)
          : update;
      if (isTranscriptDiscreteMessage(update)) {
        activeSegmentLane = undefined;
        activeSegmentId = undefined;
      }
      return {
        sourceRecordId: record.uuid,
        ...(record.timestamp ? { sourceTimestamp: record.timestamp } : {}),
        emissionOrdinal,
        update: projectedUpdate,
      };
    };
    const meta = {
      timestamp: record.timestamp,
      sourceRecordIds: [record.uuid],
      ...(record.subtype === 'realtime_message'
        ? {
            extra: {
              source: 'realtime_voice',
              qwenDiscreteMessage: true,
            },
          }
        : {}),
    };

    // 【補足】この記録の直前に履歴の欠落があれば、まず欠落を知らせるアシスタントメッセージを出す。
    const gap = this.gapByChild.get(record.uuid);
    if (gap) {
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: this.formatGap(gap),
          ...meta,
          extra: { source: 'history_gap', qwenDiscreteMessage: true },
        }),
      );
    }

    switch (record.type) {
      case 'user':
        yield* this.projectUserRecord(record, emit, meta);
        break;
      case 'assistant':
        yield* this.projectAssistantRecord(record, emit, meta);
        break;
      case 'tool_result':
        if (!isInternalCodeModeToolResult(record)) {
          yield* this.projectToolResult(record, emit, meta);
        }
        break;
      case 'system':
        yield* this.projectSystemRecord(record, emit, meta);
        break;
      default:
        this.report(
          'unknown_record_or_part',
          'Skipped an unknown transcript record type.',
          record.uuid,
        );
    }
  }

  // 【補足】全記録の処理後の後始末。結果が記録されなかったツール呼び出しを、skipFinalizeCallIds に含まれるもの
  // （改名前の rawCallId でも照合）を除き、MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE 付きの失敗として閉じる。
  // 2 回目以降の呼び出しは何もしない（冪等）。
  *finalize(): Iterable<TranscriptReplayEmission> {
    if (this.finalized) return;
    this.finalized = true;
    const skip = this.options.skipFinalizeCallIds;
    let ordinal = 0;
    for (const pending of [...this.pendingToolCalls.values()]) {
      if (
        skip &&
        (skip.has(pending.callId) ||
          (pending.rawCallId !== undefined && skip.has(pending.rawCallId)))
      )
        continue;
      this.pendingToolCalls.delete(pending.callId);
      this.report(
        'missing_tool_result',
        'A transcript tool call has no persisted result.',
        pending.sourceRecordId,
      );
      yield {
        sourceRecordId: pending.sourceRecordId,
        ...(pending.sourceTimestamp
          ? { sourceTimestamp: pending.sourceTimestamp }
          : {}),
        emissionOrdinal: ordinal++,
        update: createTranscriptToolCallResultUpdate({
          toolName: pending.toolName,
          callId: pending.callId,
          success: false,
          errorMessage: MISSING_TRANSCRIPT_TOOL_RESULT_MESSAGE,
          timestamp: pending.sourceTimestamp,
          sourceRecordIds: [pending.sourceRecordId],
        }),
      };
    }
  }

  // 【補足】現在の持ち越し状態のコピーを返す（内部のオブジェクトを外へ漏らさないようスプレッドで複製）。
  // ページング再生では、ページ末尾でこれを保存し、次ページの initialState として渡す。
  snapshot(): TranscriptReplayStateV1 {
    return {
      v: 1,
      pendingToolCalls: [...this.pendingToolCalls.values()].map((pending) => ({
        ...pending,
      })),
      cumulativeUsage: { ...this.usage },
      ...(this.goalState ? { goalState: this.goalState } : {}),
      ...(this.goalCause ? { goalCause: this.goalCause } : {}),
    };
  }

  // 【補足】user 記録の変換。subtype により分岐する:
  // - agent_message / agent_mention: マルチエージェント記録 → createAgentRecordTranscriptUpdate()
  // - goal_runtime / notification / cron / mid_turn_user_message: 保存された displayText（表示用テキスト）を優先して出す
  // - それ以外（通常のユーザー入力）: projectUserTranscriptForDisplay() で表示用に整形してから parts を変換
  // いずれも最後に添付参照（attachmentReferences / resourceLinks）を出力する。
  private *projectUserRecord(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const payload = isObjectRecord(record.systemPayload)
      ? record.systemPayload
      : undefined;
    // Records written before element validation (or by a hostile writer) can
    // hold non-object entries; skip them individually so valid tags on the
    // same record still restore, matching the live echo the client rendered.
    // 日本語
    // 要素の検証が入る前に書かれた記録（あるいは悪意ある書き込み手）は、オブジェクトでない要素を含みうる。
    // 1 つずつ除外し、同じ記録上の正しいタグは復元されるようにする（クライアントが描画したライブのエコーと一致させる）。
    const savedInputAnnotations: unknown =
      payload?.[DAEMON_INPUT_ANNOTATIONS_META_KEY];
    const savedInputAnnotationList: unknown[] = Array.isArray(
      savedInputAnnotations,
    )
      ? savedInputAnnotations
      : [];
    const replayedInputAnnotations =
      savedInputAnnotationList.filter(isObjectRecord);
    const userMeta: UpdateMetaOptions = {
      ...meta,
      extra: {
        ...meta.extra,
        ...(typeof record.daemonPromptId === 'string' &&
        record.daemonPromptId.trim().length > 0
          ? { promptId: record.daemonPromptId }
          : {}),
        ...(replayedInputAnnotations.length > 0
          ? { [DAEMON_INPUT_ANNOTATIONS_META_KEY]: replayedInputAnnotations }
          : {}),
      },
    };
    if (
      record.subtype === 'agent_message' ||
      record.subtype === 'agent_mention'
    ) {
      // `message` holds the model envelope; project the authored display
      // text through the helper the live emission uses.
      // 日本語: `message` にはモデル向けのエンベロープが入っているので、作成者が書いた表示テキストを
      // ライブ送出と同じヘルパーで変換する。
      const update = createAgentRecordTranscriptUpdate({
        recordId: record.uuid,
        subtype: record.subtype,
        payload: record.systemPayload,
        timestamp: record.timestamp,
      });
      if (update) yield emit(update);
      return;
    }
    const replayMeta: UpdateMetaOptions =
      record.subtype === 'mid_turn_user_message'
        ? {
            ...userMeta,
            extra: {
              ...userMeta.extra,
              source: 'mid_turn_message_injected',
              qwenDiscreteMessage: true,
            },
          }
        : userMeta;
    if (
      record.subtype === 'goal_runtime' ||
      record.subtype === 'notification' ||
      record.subtype === 'cron' ||
      record.subtype === 'mid_turn_user_message'
    ) {
      const displayText =
        payload && typeof payload['displayText'] === 'string'
          ? stripGeneratedAttachmentTokens(payload['displayText'], payload)
          : undefined;
      // 【補足】ターン途中で注入されたメッセージがテキスト無し（画像だけ等）の場合は、添付だけを出して終える。
      if (record.subtype === 'mid_turn_user_message' && displayText === '') {
        const media = [
          ...this.projectUserAttachmentReferences(payload, emit, replayMeta),
        ];
        if (media.length > 0) {
          yield* media;
          return;
        }
      }
      if (displayText) {
        const isNotification = record.subtype === 'notification';
        const backgroundTask =
          payload && isObjectRecord(payload['backgroundTask'])
            ? payload['backgroundTask']
            : undefined;
        yield emit(
          createTranscriptMessageUpdate({
            role: 'user',
            text: displayText,
            ...replayMeta,
            ...(isNotification
              ? {
                  extra: {
                    source: 'background_notification',
                    qwenDiscreteMessage: true,
                    ...(backgroundTask ? { backgroundTask } : {}),
                  },
                }
              : record.subtype === 'cron'
                ? { extra: { source: 'cron' } }
                : record.subtype === 'goal_runtime'
                  ? { extra: { source: 'goal_runtime' } }
                  : {}),
          }),
        );
        yield* this.projectUserAttachmentReferences(payload, emit, replayMeta);
        return;
      }
      if (record.subtype !== 'mid_turn_user_message') return;
    }

    const projection = projectUserTranscriptForDisplay(record);
    if (projection.displayText !== undefined) {
      const displayText = stripGeneratedAttachmentTokens(
        projection.displayText,
        payload,
      );
      yield* this.projectMessageParts(
        record,
        'user',
        emit,
        replayMeta,
        undefined,
        replaceTextPartsForDisplay(record.message?.parts, displayText),
      );
      yield* this.projectUserAttachmentReferences(payload, emit, replayMeta);
      return;
    }

    yield* this.projectMessageParts(
      record,
      'user',
      emit,
      replayMeta,
      undefined,
      projection.parts,
    );
    yield* this.projectUserAttachmentReferences(payload, emit, replayMeta);
  }

  // 【補足】ユーザー記録のペイロードにある添付参照（attachmentId で参照する画像／リソース）と resource_link を
  // user_message_chunk として出力する。resource_link は structuredClone で深いコピーを作ってから載せる。
  private *projectUserAttachmentReferences(
    payload: Record<string, unknown> | undefined,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const references = payload?.['attachmentReferences'];
    for (const reference of Array.isArray(references) ? references : []) {
      if (!isObjectRecord(reference)) continue;
      const update = createTranscriptAttachmentReferenceUpdate(reference, meta);
      if (update) yield emit(update);
    }
    const resourceLinks = payload?.['resourceLinks'];
    for (const link of Array.isArray(resourceLinks) ? resourceLinks : []) {
      if (
        !isObjectRecord(link) ||
        link['type'] !== 'resource_link' ||
        typeof link['uri'] !== 'string' ||
        link['uri'].length === 0 ||
        typeof link['name'] !== 'string'
      ) {
        continue;
      }
      const updateMeta = buildUpdateMeta(meta);
      yield emit({
        sessionUpdate: 'user_message_chunk',
        content: structuredClone(link),
        ...(updateMeta ? { _meta: updateMeta } : {}),
      } as SessionUpdate);
    }
  }

  // 【補足】assistant 記録の変換。テキスト／思考／ツール呼び出しの parts を出力し、使用量（usageMetadata）フレームは
  // 「最初のツール呼び出しの直前」か、ツール呼び出しが無ければ「最後」に 1 回だけ出す（usageEmitted フラグで制御）。
  // ライブ実行時の送出順序（応答の使用量 → ツール呼び出し）に合わせるため。【推測】
  private *projectAssistantRecord(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const usageMetadata = isObjectRecord(record.usageMetadata)
      ? record.usageMetadata
      : undefined;
    let usageEmitted = false;
    const takeUsageUpdate = (): SessionUpdate | undefined => {
      if (!usageMetadata || usageEmitted) return undefined;
      usageEmitted = true;
      this.addUsage(usageMetadata);
      return createTranscriptUsageUpdate(usageMetadata, meta);
    };
    yield* this.projectMessageParts(
      record,
      'assistant',
      emit,
      meta,
      takeUsageUpdate,
    );
    const trailingUsage = takeUsageUpdate();
    if (trailingUsage) yield emit(trailingUsage);
  }

  // 【補足】メッセージの parts 配列（Gemini 形式: text / inlineData / functionCall / functionResponse）を
  // 1 つずつ SessionUpdate に変換する共通処理。
  // - text: メッセージ／思考チャンク
  // - inlineData: ユーザーの画像のみ対応（それ以外は診断を報告してスキップ）
  // - functionCall: ツール呼び出し開始。callId を割り当て、assistant なら結果待ち（pendingToolCalls）に登録する。
  //   todo_write は結果側で plan 更新として出すため、ここでは開始イベントを出さない。
  // - functionResponse: 結果は tool_result 記録側で扱うので無視（未知パーツ扱いにもしない）。
  // beforeToolCall はツール呼び出し直前に差し込む更新（使用量フレーム）を返すコールバック、
  // partsOverride は表示用に置き換えた parts を使う場合に指定する。
  private *projectMessageParts(
    record: TranscriptRecordInput,
    role: 'user' | 'assistant',
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
    beforeToolCall?: () => SessionUpdate | undefined,
    partsOverride?: readonly unknown[],
  ): Iterable<TranscriptReplayEmission> {
    const parts = partsOverride ?? record.message?.parts;
    if (!parts) return;
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      if (!isObjectRecord(part)) {
        this.report(
          'malformed_part',
          'Skipped a malformed transcript message part.',
          record.uuid,
          `message.parts[${partIndex}]`,
        );
        continue;
      }
      let recognized = false;
      if (typeof part['text'] === 'string' && part['text'].length > 0) {
        recognized = true;
        yield emit(
          createTranscriptMessageUpdate({
            role,
            text: part['text'],
            thought: role === 'assistant' && part['thought'] === true,
            ...meta,
          }),
        );
      }
      const inlineData = isObjectRecord(part['inlineData'])
        ? part['inlineData']
        : undefined;
      if (inlineData) {
        recognized = true;
        const data = inlineData['data'];
        const mimeType = inlineData['mimeType'];
        if (
          role === 'user' &&
          typeof data === 'string' &&
          typeof mimeType === 'string' &&
          mimeType.startsWith('image/')
        ) {
          yield emit(createTranscriptImageUpdate({ data, mimeType, ...meta }));
        } else {
          this.report(
            'malformed_part',
            'Skipped an unsupported or malformed inline transcript part.',
            record.uuid,
            `message.parts[${partIndex}].inlineData`,
          );
        }
      }
      const functionCall = isObjectRecord(part['functionCall'])
        ? part['functionCall']
        : undefined;
      if (functionCall) {
        recognized = true;
        const toolName =
          typeof functionCall['name'] === 'string' ? functionCall['name'] : '';
        const args = isObjectRecord(functionCall['args'])
          ? functionCall['args']
          : {};
        if (!toolName) {
          this.report(
            'malformed_part',
            'Skipped a tool call without a tool name.',
            record.uuid,
            `message.parts[${partIndex}].functionCall`,
          );
          continue;
        }
        const preToolUpdate = beforeToolCall?.();
        if (preToolUpdate) yield emit(preToolUpdate);
        if (toolName === 'todo_write') continue;
        const explicitId =
          typeof functionCall['id'] === 'string' &&
          functionCall['id'].length > 0
            ? functionCall['id']
            : undefined;
        // 【補足】記録に id が無い古い形式では「記録 uuid + パート位置」から決定的な id を合成する。
        // 再生を何度行っても同じ id になるので、クライアント側の重複排除と整合する。
        const callId = this.allocateToolCallId(
          explicitId ?? `qwen-replay-tool:${record.uuid}:${partIndex}`,
        );
        const update = createTranscriptToolCallStartUpdate({
          toolName,
          callId,
          args,
          status: 'in_progress',
          metadata: this.resolveToolMetadata(toolName, args, record.uuid),
          ...meta,
        });
        yield emit(update);
        if (role === 'assistant') {
          this.pendingToolCalls.set(callId, {
            callId,
            toolName,
            ...(toolName === 'tool_call' &&
            typeof args['name'] === 'string' &&
            args['name'].trim()
              ? { resolvedToolName: args['name'].trim() }
              : {}),
            sourceRecordId: record.uuid,
            ...(record.timestamp ? { sourceTimestamp: record.timestamp } : {}),
            ...(explicitId !== undefined && explicitId !== callId
              ? { rawCallId: explicitId }
              : {}),
          });
        }
      }
      if (!recognized && !('functionResponse' in part)) {
        this.report(
          'unknown_record_or_part',
          'Skipped an unknown transcript message part.',
          record.uuid,
          `message.parts[${partIndex}]`,
        );
      }
    }
  }

  // 【補足】tool_result 記録の変換。結果に対応する callId を決め（明示 id があれば再利用、無ければツール名で
  // 結果待ちの呼び出しと突き合わせ）、結果待ちから外してから結果更新を出す。
  // todo_write は plan 更新に、サブエージェント（task_execution 表示）の結果は使用量フレームも追加で出す。
  private *projectToolResult(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    const result = isObjectRecord(record.toolCallResult)
      ? record.toolCallResult
      : undefined;
    const toolName = extractToolName(record);
    if (!toolName) {
      this.report(
        'malformed_part',
        'A transcript tool result has no tool name.',
        record.uuid,
        'message.parts',
      );
    }
    const explicitCallId = extractToolResultCallId(record, result);
    const callId = explicitCallId
      ? this.allocateToolCallId(explicitCallId, true)
      : this.correlateResultCallId(toolName, record.uuid);
    this.pendingToolCalls.delete(callId);

    const resultDisplay = result?.['resultDisplay'];
    if (toolName === 'todo_write') {
      const plan = extractTranscriptTodoPlan(resultDisplay);
      if (plan) {
        yield emit(
          createTranscriptPlanUpdate(plan.todos, this.usage, {
            ...meta,
            planToolCallId: callId,
            todoPlanId: plan.planId,
            ...(plan.sessionWorkflow
              ? {
                  extra: {
                    ...meta.extra,
                    qwenSessionWorkflow: true,
                  },
                }
              : {}),
          }),
        );
      }
      return;
    }

    yield emit(
      createTranscriptToolCallResultUpdate({
        toolName,
        callId,
        success:
          result?.['status'] === undefined
            ? !result?.['error']
            : result['status'] === 'success' && !result['error'],
        errorMessage: extractErrorMessage(result?.['error']),
        message: record.message?.parts,
        resultDisplay,
        artifacts: Array.isArray(result?.['artifacts'])
          ? result['artifacts']
          : undefined,
        contentPrefix: this.buildToolResultContentPrefix(
          resultDisplay,
          record.uuid,
        ),
        // The live wire stamps `_meta.agent` on the AgentTool call from
        // `SubAgentTracker`; persistence keeps only the `subagentName` in the
        // `task_execution` display, so rebuild the root-parented identity
        // here to keep a reloaded session attributable.
        // 日本語
        // ライブ通信では `SubAgentTracker` が AgentTool 呼び出しに `_meta.agent` を付けるが、永続化されるのは
        // `task_execution` 表示内の `subagentName` だけなので、ここでルートを親とする識別情報を再構築し、
        // 再読み込みしたセッションでも生成元を辿れるようにする。
        ...(isTaskExecutionDisplay(resultDisplay)
          ? { agent: agentIdentityFromTaskExecution(resultDisplay) }
          : {}),
        ...meta,
      }),
    );

    if (isTaskExecutionDisplay(resultDisplay)) {
      const usage = usageFromTaskExecution(resultDisplay);
      if (Object.keys(usage).length > 0) {
        this.addUsage(usage);
        yield emit(
          createTranscriptUsageUpdate(usage, {
            ...meta,
            extra: { ...meta.extra, parentToolCallId: callId },
          }),
        );
      }
    }
  }

  // 【補足】system 記録の変換。subtype ごとの処理:
  // - ui_telemetry: includeTiming 時のみ、フック／リクエスト／ツールのライフサイクルやタイミングフレームを出す
  // - turn_result: キャンセルされたターンの情報（promptCancelled）を出す
  // - background_task_completed: バックグラウンドタスク完了通知
  // - agent_session_ready: サブエージェントセッションの準備完了を、対応するツール呼び出しの更新として出す
  // - goal_state: /goal の状態変化（ゴールカードと、必要なら制御コマンドのユーザーメッセージ）
  // - slash_command: スラッシュコマンドの結果表示（ゴールカード、コンテキスト圧縮情報など）
  private *projectSystemRecord(
    record: TranscriptRecordInput,
    emit: (update: SessionUpdate) => TranscriptReplayEmission,
    meta: UpdateMetaOptions,
  ): Iterable<TranscriptReplayEmission> {
    if (record.subtype === 'ui_telemetry') {
      // Emitted in place, at the telemetry record's own position, rather than
      // attached to the assistant record it describes. A backward page may
      // start exactly at that assistant record, which would strand its
      // `api_response` record on the older page, and backward pages replay
      // with no carried state. Stateless frames survive any page split; the
      // client pairs them across its own contiguous event window.
      // 日本語
      // 説明対象の assistant 記録に付けるのではなく、テレメトリ記録自身の位置でその場で出力する。
      // 後方向（過去方向）のページはちょうどその assistant 記録から始まることがあり、そうなると
      // `api_response` 記録が古い側のページに取り残される。しかも後方向のページは持ち越し状態なしで再生される。
      // 状態を持たないフレームならどんなページ分割にも耐え、クライアントが自分の連続したイベント窓の中で対応付ける。
      if (!this.options.includeTiming) return;
      const payload = record.systemPayload;
      const uiEvent = isObjectRecord(payload) ? payload['uiEvent'] : undefined;
      if (
        isObjectRecord(uiEvent) &&
        uiEvent['event.name'] === 'hook_lifecycle'
      ) {
        const lifecycle = parseHookLifecycle(uiEvent);
        if (lifecycle)
          yield emit(createTranscriptHookLifecycleUpdate(lifecycle, meta));
        return;
      }
      if (
        isObjectRecord(uiEvent) &&
        uiEvent['event.name'] === 'request_lifecycle'
      ) {
        const lifecycle = parseExecutionLifecycle(uiEvent);
        if (lifecycle)
          yield emit(createTranscriptExecutionLifecycleUpdate(lifecycle, meta));
        return;
      }
      if (
        isObjectRecord(uiEvent) &&
        uiEvent['event.name'] === 'tool_lifecycle'
      ) {
        // 【補足】メインエージェントのツールライフサイクルは、記録上の生の callId を、再生で改名された callId
        // （`<id>:2` など）に対応付ける。同じ executionId で既に対応付けた呼び出しを優先し、無ければ未対応付けのものを使う。
        const lifecycle = parseToolLifecycle(uiEvent);
        if (lifecycle) {
          let callId = lifecycle.callId;
          if (!lifecycle.subagentId) {
            const candidates = [...this.pendingToolCalls.values()].filter(
              (pending) =>
                (pending.rawCallId ?? pending.callId) === lifecycle.callId &&
                (pending.toolName === lifecycle.toolName ||
                  pending.resolvedToolName === lifecycle.toolName),
            );
            const pending =
              candidates.find(
                (item) =>
                  item.toolLifecycleExecutionId === lifecycle.executionId,
              ) ??
              candidates.find(
                (item) => item.toolLifecycleExecutionId === undefined,
              );
            if (pending) {
              callId = pending.callId;
              this.pendingToolCalls.set(callId, {
                ...pending,
                toolLifecycleExecutionId: lifecycle.executionId,
              });
            }
          }
          yield emit({
            ...createTranscriptToolLifecycleUpdate(lifecycle, meta),
            toolCallId: callId,
          } as SessionUpdate);
        }
        return;
      }
      const timing = parseTelemetryTiming(record.systemPayload);
      if (!timing) return;
      yield emit(
        createTranscriptTimingUpdate(this.resolveTimingCallId(timing), meta),
      );
      return;
    }
    // 【補足】キャンセルされたターンだけを対象に、経過時間（elapsedMs）付きの promptCancelled メタを出す。
    if (record.subtype === 'turn_result') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      const cancelledAt = finiteNumber(payload?.['cancelledAt']);
      const startedAt = finiteNumber(payload?.['startedAt']);
      const promptId = payload?.['promptId'];
      if (
        payload?.['state'] !== 'cancelled' ||
        cancelledAt === undefined ||
        typeof promptId !== 'string' ||
        !promptId ||
        (payload['startedAt'] !== undefined && startedAt === undefined)
      )
        return;
      const elapsedMs = Math.max(0, cancelledAt - (startedAt ?? cancelledAt));
      if (!Number.isFinite(elapsedMs)) return;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: '',
          ...meta,
          extra: {
            qwenDiscreteMessage: true,
            promptCancelled: { promptId, cancelledAt, elapsedMs },
          },
        }),
      );
      return;
    }
    if (record.subtype === 'background_task_completed') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      if (!payload || typeof payload['displayText'] !== 'string') return;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: payload['displayText'],
          ...meta,
          extra: {
            source: 'background_task_completed',
            qwenDiscreteMessage: true,
            ...(isObjectRecord(payload['backgroundTask'])
              ? { backgroundTask: payload['backgroundTask'] }
              : {}),
          },
        }),
      );
      return;
    }
    // 【補足】対応する結果待ちのツール呼び出しが無い準備完了記録は孤立（orphan）として診断を報告し捨てる。
    if (record.subtype === 'agent_session_ready') {
      const payload = isObjectRecord(record.systemPayload)
        ? record.systemPayload
        : undefined;
      if (
        typeof payload?.['callId'] !== 'string' ||
        payload['callId'].length === 0 ||
        typeof payload['subagentSessionReady'] !== 'boolean'
      ) {
        this.report(
          'malformed_agent_session_ready',
          'Skipped a malformed subagent session readiness record.',
          record.uuid,
          'systemPayload',
        );
        return;
      }
      const callId = payload['callId'];
      if (!this.pendingToolCalls.has(callId)) {
        this.report(
          'orphan_agent_session_ready',
          'Skipped subagent readiness without a matching pending tool call.',
          record.uuid,
          'systemPayload.callId',
        );
        return;
      }
      yield emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        _meta: buildUpdateMeta({
          ...meta,
          extra: {
            subagentSessionReady: payload['subagentSessionReady'],
          },
        }),
      });
      return;
    }
    if (record.subtype === 'goal_state') {
      const payload = parseGoalStateRecordPayloadV2(record.systemPayload);
      if (!payload) {
        this.report(
          'malformed_goal_state',
          'Skipped a malformed Goal state transcript record.',
          record.uuid,
          'systemPayload',
        );
        return;
      }
      // 【補足】チェックポイントの帳簿付けだけの記録（表示上の変化が無い）は状態だけ更新して何も出さない。
      const bookkeepingOnly = isGoalCheckpointBookkeepingRecord({
        cause: payload.cause,
        previousCause: this.goalCause,
        previous: this.goalState,
        next: payload.snapshot,
      });
      const goalStatus = projectGoalCard(payload, this.goalState?.goal ?? null);
      const goalControlCommand = projectGoalControlCommand(
        payload.cause,
        payload.snapshot,
      );
      this.goalState = payload.snapshot;
      this.goalCause = payload.cause;
      if (bookkeepingOnly) return;
      if (goalControlCommand) {
        yield emit(
          createTranscriptMessageUpdate({
            role: 'user',
            text: goalControlCommand,
            ...meta,
            extra: {
              source: 'goal_control',
              'qwen.session.recordId': record.uuid,
            },
          }),
        );
      }
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: '',
          ...meta,
          extra: {
            goalState: payload.snapshot,
            goalStatus,
            'qwen.session.recordId': record.uuid,
          },
        }),
      );
      return;
    }
    // 【補足】ここから slash_command の結果（phase: 'result'）の処理。outputHistoryItems の各項目を出力する。
    // 'checking'（ゴール判定中）カードは一時的な状態なので再生しない。テキストの `\n` を `  \n` に置換するのは、
    // Markdown で行末に空白 2 つを付けると改行として表示されるため。
    if (record.subtype !== 'slash_command') return;
    const payload = isObjectRecord(record.systemPayload)
      ? record.systemPayload
      : undefined;
    if (payload?.['phase'] !== 'result') return;
    const items = Array.isArray(payload['outputHistoryItems'])
      ? payload['outputHistoryItems']
      : [];
    for (const item of items) {
      const goalStatus = parseTranscriptGoalStatus(item);
      if (goalStatus) {
        if (goalStatus.condition.length === 0) {
          this.report(
            'malformed_part',
            'Skipped replay of a goal card whose condition is empty.',
            record.uuid,
            'systemPayload.outputHistoryItems.goalStatus.condition',
          );
        } else if (goalStatus.kind !== 'checking') {
          yield emit(
            createTranscriptMessageUpdate({
              role: 'assistant',
              text: '',
              ...meta,
              extra: { goalStatus },
            }),
          );
        }
        continue;
      }
      if (!isObjectRecord(item) || typeof item['text'] !== 'string') continue;
      const contextCompression = isObjectRecord(item['contextCompression'])
        ? item['contextCompression']
        : undefined;
      const contextCompressionNotice = isObjectRecord(
        item['contextCompressionNotice'],
      )
        ? item['contextCompressionNotice']
        : undefined;
      yield emit(
        createTranscriptMessageUpdate({
          role: 'assistant',
          text: item['text'].replace(/\n/g, '  \n'),
          ...meta,
          extra: {
            source: 'slash_command',
            ...(contextCompression ? { contextCompression } : {}),
            // Replayed on its own key, exactly as it was recorded: the folded
            // block keeps both, so the note survives beside the result.
            // 日本語: 記録されたとおり独自のキーで再生する: 折りたたまれたブロックは両方を保持するので、
            // 注記は結果の横に残る。
            ...(contextCompressionNotice ? { contextCompressionNotice } : {}),
            ...(Array.isArray(item['sessionArtifacts'])
              ? { sessionArtifacts: item['sessionArtifacts'] }
              : {}),
          },
        }),
      );
    }
  }

  // 【補足】累積使用量にトークン数を加算する（apiTimeMs はここでは加算しない）。
  private addUsage(metadata: Readonly<Record<string, unknown>>): void {
    this.usage.promptTokens += finiteNumber(metadata['promptTokenCount']) ?? 0;
    this.usage.candidateTokens +=
      finiteNumber(metadata['candidatesTokenCount']) ?? 0;
    this.usage.cachedTokens +=
      finiteNumber(metadata['cachedContentTokenCount']) ?? 0;
  }

  // 【補足】id の無い結果記録を、同じツール名の結果待ち呼び出しと突き合わせる。候補がちょうど 1 つなら
  // それを使い、0 個または複数なら曖昧として診断を報告し、新しい合成 id を割り当てる（誤った対応付けを避ける）。
  private correlateResultCallId(toolName: string, recordId: string): string {
    const candidates = [...this.pendingToolCalls.values()].filter(
      (pending) => pending.toolName === toolName,
    );
    if (candidates.length === 1) return candidates[0]!.callId;
    this.report(
      'ambiguous_tool_call_correlation',
      'A tool result could not be matched to exactly one pending tool call.',
      recordId,
    );
    return this.allocateToolCallId(`qwen-replay-tool:${recordId}:result`);
  }

  // 【補足】callId を割り当てる。未使用ならそのまま、使用済みなら `<id>:2`, `<id>:3` … と連番で改名して一意にする
  // （モデルが同じ id を再利用した場合でも、UI 上で別々のツール呼び出しとして表示するため）。
  // reuse=true（結果側）で、その id が結果待ちなら同じ id を返す。
  private allocateToolCallId(candidate: string, reuse = false): string {
    if (reuse && this.pendingToolCalls.has(candidate)) {
      this.usedToolCallIds.add(candidate);
      return candidate;
    }
    if (!this.usedToolCallIds.has(candidate)) {
      this.usedToolCallIds.add(candidate);
      return candidate;
    }
    let occurrence = 2;
    while (this.usedToolCallIds.has(`${candidate}:${occurrence}`)) {
      occurrence += 1;
    }
    const id = `${candidate}:${occurrence}`;
    this.usedToolCallIds.add(id);
    return id;
  }

  /**
   * Re-point a tool timing frame at the call id the tool_call update actually
   * went out with. `allocateToolCallId` rewrites ids that collide within a
   * replay, keeping the recorded one as `rawCallId`; telemetry records the raw
   * one. The owning pending entry is still open here, because a tool's
   * telemetry record is written after its assistant record and before its
   * result. A subagent's tool never has a pending entry in this machine, so
   * its id passes through untouched.
   *
   * When one recorded id was allocated more than once, the candidates are
   * consumed in allocation order — the map preserves insertion order — so the
   * first telemetry record naming it takes the first allocation rather than
   * every record collapsing onto the rewritten one.
   *
   * Two guards keep a subagent's tool from claiming a main-session call.
   * `logToolCall` attaches no subagent identity, so a subagent's tool
   * telemetry is indistinguishable by id alone — only its prompt id says it
   * came from a subagent, and this machine holds no pending entry for a
   * subagent's own calls. A provider that reuses `call_0` on every response
   * would otherwise let the first tool inside an Agent call claim the Agent
   * call itself, permanently, via `timingMatched`. The tool name has to agree
   * for the same reason.
   *
   * 日本語
   * ツールのタイミングフレームを、tool_call 更新が実際に送られたときの呼び出し id に向け直す。
   * `allocateToolCallId` は再生内で衝突した id を書き換え、記録上の id を `rawCallId` として保持するが、
   * テレメトリは生の id を記録している。対応する結果待ちエントリはこの時点でまだ開いている
   * （ツールのテレメトリ記録は assistant 記録の後、結果の前に書かれるため）。サブエージェントのツールは
   * このマシンに結果待ちエントリを持たないので、その id はそのまま通過する。
   *
   * 1 つの記録 id が複数回割り当てられた場合、候補は割り当て順に消費される（Map は挿入順を保持する）ので、
   * その id を名指す最初のテレメトリ記録は最初の割り当てを取り、すべての記録が書き換え後の 1 つに
   * 集中することはない。
   *
   * サブエージェントのツールがメインセッションの呼び出しを横取りしないよう、2 つの防御がある。
   * `logToolCall` はサブエージェントの識別情報を付けないため、サブエージェントのツールのテレメトリは
   * id だけでは区別できない — サブエージェント由来だと分かるのはプロンプト id だけであり、このマシンは
   * サブエージェント自身の呼び出しの結果待ちエントリを持たない。毎回の応答で `call_0` を再利用する
   * プロバイダーだと、そうしなければ Agent 呼び出し内の最初のツールが `timingMatched` によって
   * Agent 呼び出しそのものを永久に横取りしてしまう。ツール名も一致しなければならないのは同じ理由である。
   */
  private resolveTimingCallId(
    timing: TranscriptTimingMeta,
  ): TranscriptTimingMeta {
    if (timing.kind !== 'tool' || timing.callId === undefined) return timing;
    if (isSubagentPromptId(timing.promptId)) return timing;
    for (const pending of this.pendingToolCalls.values()) {
      const recordedId = pending.rawCallId ?? pending.callId;
      if (recordedId !== timing.callId || pending.timingMatched) continue;
      if (
        timing.toolName !== undefined &&
        pending.toolName !== timing.toolName &&
        pending.resolvedToolName !== timing.toolName
      )
        continue;
      this.pendingToolCalls.set(pending.callId, {
        ...pending,
        timingMatched: true,
      });
      return { ...timing, callId: pending.callId };
    }
    return timing;
  }

  // 【補足】以下 3 つは presentation アダプター呼び出しのラッパー。アダプターが無い・例外を投げた場合は
  // 決定的な既定値（fallbackToolMetadata など）にフォールバックし、情報レベル（affectsCompleteness=false）の診断を出す。
  // 表示用の処理が失敗しても再生全体を止めないための設計。
  private resolveToolMetadata(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    recordId: string,
  ): TranscriptReplayToolMetadata {
    try {
      return (
        this.options.presentation?.resolveToolMetadata(toolName, args) ??
        fallbackToolMetadata(toolName, args)
      );
    } catch {
      this.report(
        'presentation_fallback',
        'Tool presentation metadata fell back to deterministic defaults.',
        recordId,
        undefined,
        false,
      );
      return fallbackToolMetadata(toolName, args);
    }
  }

  private formatGap(gap: TranscriptReplayGapInput): string {
    try {
      return (
        this.options.presentation?.formatHistoryGap(gap) ??
        'Some earlier messages are unavailable because the saved history is incomplete.'
      );
    } catch {
      this.report(
        'presentation_fallback',
        'History gap presentation fell back to deterministic defaults.',
        gap.childUuid,
        undefined,
        false,
      );
      return 'Some earlier messages are unavailable because the saved history is incomplete.';
    }
  }

  private buildToolResultContentPrefix(
    resultDisplay: unknown,
    recordId: string,
  ): readonly ToolCallContent[] {
    try {
      return (
        this.options.presentation?.buildToolResultContentPrefix?.(
          resultDisplay,
        ) ?? defaultToolResultContentPrefix(resultDisplay)
      );
    } catch {
      this.report(
        'presentation_fallback',
        'Tool result content presentation fell back to deterministic defaults.',
        recordId,
        undefined,
        false,
      );
      return defaultToolResultContentPrefix(resultDisplay);
    }
  }

  // 【補足】診断（diagnostic）を onDiagnostic コールバックに通知する。affectsCompleteness が true なら
  // 「再生結果が不完全になりうる」警告（warning）、false なら情報（info）扱い。
  private report(
    code: string,
    message: string,
    recordId?: string,
    path?: string,
    affectsCompleteness = true,
  ): void {
    this.options.onDiagnostic?.({
      code,
      severity: affectsCompleteness ? 'warning' : 'info',
      message,
      affectsCompleteness,
      ...(recordId ? { recordId } : {}),
      ...(path ? { path } : {}),
    });
  }
}

// 【補足】更新の `_meta.qwenTranscript.segmentId` を設定した新しいオブジェクトを返す（元の update は変更しない）。
function withTranscriptSegmentId(
  update: SessionUpdate,
  segmentId: string,
): SessionUpdate {
  const record = update as unknown as Record<string, unknown>;
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  const transcript =
    meta && isObjectRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  return {
    ...record,
    _meta: {
      ...(meta ?? {}),
      qwenTranscript: {
        ...(transcript ?? {}),
        segmentId,
      },
    },
  } as unknown as SessionUpdate;
}

// 【補足】更新が既に segmentId を持っているか（エージェント記録など、明示的に指定済みのもの）。
function hasExplicitTranscriptSegmentId(update: SessionUpdate): boolean {
  const meta = (update as unknown as Record<string, unknown>)['_meta'];
  const transcript = isObjectRecord(meta) ? meta['qwenTranscript'] : undefined;
  return (
    isObjectRecord(transcript) &&
    typeof transcript['segmentId'] === 'string' &&
    transcript['segmentId'].length > 0
  );
}

// 【補足】セグメントの「レーン」キーを返す。同じレーンの連続したチャンクは同じ segmentId にまとめられる。
// 例: `agent_message_chunk:text:root`（親ツール呼び出しが無いメインのアシスタントテキスト）。
// 空テキストのチャンク（使用量・タイミングフレーム）はレーンを持たず、セグメントを開かない。
function transcriptSegmentLane(update: SessionUpdate): string | undefined {
  const record = update as unknown as Record<string, unknown>;
  const kind = record['sessionUpdate'];
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  const parentToolCallId =
    typeof meta?.['parentToolCallId'] === 'string'
      ? meta['parentToolCallId']
      : 'root';
  if (
    kind === 'user_message_chunk' ||
    kind === 'agent_message_chunk' ||
    kind === 'agent_thought_chunk'
  ) {
    const content = isObjectRecord(record['content'])
      ? record['content']
      : undefined;
    const contentType =
      typeof content?.['type'] === 'string' ? content['type'] : undefined;
    if (!contentType) return undefined;
    if (
      contentType === 'text' &&
      (typeof content?.['text'] !== 'string' || content['text'].length === 0)
    ) {
      return undefined;
    }
    return `${String(kind)}:${contentType}:${parentToolCallId}`;
  }
  if (kind === 'shell_output' || kind === 'tool_output') {
    const source = typeof meta?.['source'] === 'string' ? meta['source'] : '';
    const stream = typeof record['stream'] === 'string' ? record['stream'] : '';
    return `${String(kind)}:${source}:${stream}`;
  }
  return undefined;
}

// 【補足】メッセージ／思考チャンク以外の更新（tool_call、plan など）はセグメントの区切りになる。
function isTranscriptSegmentBoundary(update: SessionUpdate): boolean {
  const record = update as unknown as Record<string, unknown>;
  const kind = record['sessionUpdate'];
  return (
    typeof kind === 'string' &&
    kind !== 'agent_message_chunk' &&
    kind !== 'agent_thought_chunk' &&
    kind !== 'user_message_chunk'
  );
}

// 【補足】`_meta.qwenDiscreteMessage` が true の更新は独立したメッセージで、前後のチャンクとまとめない。
function isTranscriptDiscreteMessage(update: SessionUpdate): boolean {
  const record = update as unknown as Record<string, unknown>;
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  return meta?.['qwenDiscreteMessage'] === true;
}

// 【補足】ゴール状態の変化原因（cause）から、ユーザーが打ったはずの /goal コマンド文字列を復元する。
// ランタイムが自動で起こした変化（turn_finished、検証結果など）は undefined（ユーザー発言として出さない）。
// default で assertNever() を呼ぶのは網羅性チェック: cause の型に新しい値が追加されて case が漏れると、
// `never` 型に代入できずコンパイルエラーになる（Java の sealed + switch パターンの網羅チェックに近い）。
function projectGoalControlCommand(
  cause: GoalStateCause,
  snapshot: GoalSnapshotV2,
): string | undefined {
  switch (cause) {
    case 'create':
    case 'replace':
      return snapshot.goal ? `/goal ${snapshot.goal.objective}` : undefined;
    case 'edit':
      return snapshot.goal
        ? `/goal edit ${snapshot.goal.objective}`
        : undefined;
    case 'pause':
      // Only a pause the user typed replays as the user typing it. The
      // runtime writes `pause` records of its own -- the no-progress bound
      // stops an idle Goal with no one at the keyboard -- and attributing
      // those to the user would assert the opposite of what happened. The
      // paused card that follows carries `lastReason` either way. A record
      // written before pauses carried reasons keeps the historical
      // projection.
      // 日本語
      // ユーザーが入力した pause だけを、ユーザーの入力として再生する。ランタイムは独自に `pause` 記録を書く
      // （進捗なしの上限が、キーボードの前に誰もいないアイドル状態のゴールを止める）ので、それをユーザーの
      // 操作とみなすと実際とは逆のことを主張してしまう。後に続く一時停止カードはどちらの場合も `lastReason` を持つ。
      // pause が理由を持つようになる前に書かれた記録は、従来どおりの変換を保つ。
      return snapshot.goal?.lastReason === undefined ||
        snapshot.goal.lastReason === GOAL_PAUSE_REASON_COMMAND
        ? `/goal ${cause}`
        : undefined;
    case 'resume':
    case 'clear':
      return `/goal ${cause}`;
    case 'turn_finished':
    case 'checkpoint':
    case 'verifier_accept':
    case 'verifier_reject':
    case 'complete':
    case 'blocked':
    case 'usage_limited':
    case 'migrated':
      return undefined;
    default:
      return assertNever(cause);
  }
}

// 【補足】到達しないはずの分岐で呼ぶ網羅性チェック用ヘルパー。実行時に来たら例外を投げる。
function assertNever(value: never): never {
  throw new Error(`Unsupported Goal state cause: ${String(value)}`);
}

// 【補足】slash_command 結果内の goal_status 項目を検証して TranscriptGoalStatus を返す。未知の kind は無視。
function parseTranscriptGoalStatus(
  value: unknown,
): TranscriptGoalStatus | undefined {
  if (!isObjectRecord(value) || value['type'] !== 'goal_status') {
    return undefined;
  }
  const kind = value['kind'];
  const condition = value['condition'];
  if (
    typeof kind !== 'string' ||
    !TRANSCRIPT_GOAL_STATUS_KINDS.has(kind) ||
    typeof condition !== 'string'
  ) {
    return undefined;
  }

  const iterations = finiteNumber(value['iterations']);
  const setAt = finiteNumber(value['setAt']);
  const durationMs = finiteNumber(value['durationMs']);
  const lastReason =
    typeof value['lastReason'] === 'string' ? value['lastReason'] : undefined;
  return {
    kind,
    condition,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(setAt !== undefined ? { setAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(lastReason !== undefined ? { lastReason } : {}),
  };
}

// 【補足】presentation アダプターが無い場合のツール結果前置コンテンツ。vision_bridge_notice 表示
// （画像を扱えないモデル向けの代替処理の通知）だけ、summary と notice をテキストとして先頭に付ける。
function defaultToolResultContentPrefix(
  resultDisplay: unknown,
): readonly ToolCallContent[] {
  if (
    !isObjectRecord(resultDisplay) ||
    resultDisplay['type'] !== 'vision_bridge_notice' ||
    typeof resultDisplay['summary'] !== 'string' ||
    typeof resultDisplay['notice'] !== 'string'
  ) {
    return [];
  }
  return [
    {
      type: 'content',
      content: {
        type: 'text',
        text: `${resultDisplay['summary']}\n${resultDisplay['notice']}`,
      },
    },
  ];
}

// 【補足】外部から渡された initialState（前ページの snapshot() 結果。永続化を経由しうる）を検証して復元する。
// - 未指定 → 空の状態
// - オブジェクトでない／バージョン違い → TypeError（呼び出し側のバグなので明示的に失敗させる）
// - 個々の不正なエントリ → 診断を報告してそのエントリだけ捨てる／既定値に戻す（部分的に救済する）
function parseInitialState(
  value: TranscriptReplayMachineOptions['initialState'],
  onDiagnostic: TranscriptReplayMachineOptions['onDiagnostic'],
): TranscriptReplayStateV1 {
  const empty: TranscriptReplayStateV1 = {
    v: 1,
    pendingToolCalls: [],
    cumulativeUsage: emptyUsage(),
  };
  if (value === undefined) return empty;
  if (!isObjectRecord(value)) {
    throw new TypeError('Invalid transcript replay state.');
  }
  if ('v' in value && value['v'] !== 1) {
    throw new TypeError('Unsupported transcript replay state version.');
  }
  const rawPending = Array.isArray(value['pendingToolCalls'])
    ? value['pendingToolCalls']
    : [];
  const pendingToolCalls = rawPending.flatMap(
    (pending): PendingTranscriptToolCall[] => {
      if (
        !isObjectRecord(pending) ||
        typeof pending['callId'] !== 'string' ||
        typeof pending['toolName'] !== 'string' ||
        typeof pending['sourceRecordId'] !== 'string'
      ) {
        onDiagnostic?.({
          code: 'invalid_replay_state',
          severity: 'warning',
          message: 'Dropped a malformed pending tool call from replay state.',
          affectsCompleteness: true,
        });
        return [];
      }
      return [
        {
          callId: pending['callId'],
          toolName: pending['toolName'],
          ...(typeof pending['resolvedToolName'] === 'string'
            ? { resolvedToolName: pending['resolvedToolName'] }
            : {}),
          sourceRecordId: pending['sourceRecordId'],
          ...(typeof pending['sourceTimestamp'] === 'string'
            ? { sourceTimestamp: pending['sourceTimestamp'] }
            : {}),
          // Dropping these would make a timing frame that arrives on a later
          // page resolve against the recorded id instead of the allocated one.
          // 日本語: これらを捨てると、後のページで届いたタイミングフレームが、割り当て後の id ではなく
          // 記録上の id に対して解決されてしまう。
          ...(typeof pending['rawCallId'] === 'string'
            ? { rawCallId: pending['rawCallId'] }
            : {}),
          ...(typeof pending['toolLifecycleExecutionId'] === 'string' &&
          pending['toolLifecycleExecutionId'].length > 0
            ? { toolLifecycleExecutionId: pending['toolLifecycleExecutionId'] }
            : {}),
          ...(pending['timingMatched'] === true
            ? { timingMatched: true as const }
            : {}),
        },
      ];
    },
  );
  const rawUsage: unknown = value.cumulativeUsage;
  const usage: Record<string, unknown> = isObjectRecord(rawUsage)
    ? rawUsage
    : {};
  const validUsage =
    finiteNumber(usage['promptTokens']) !== undefined &&
    finiteNumber(usage['cachedTokens']) !== undefined &&
    finiteNumber(usage['candidateTokens']) !== undefined &&
    finiteNumber(usage['apiTimeMs']) !== undefined;
  if (!validUsage) {
    onDiagnostic?.({
      code: 'invalid_replay_state',
      severity: 'warning',
      message: 'Reset invalid cumulative usage in transcript replay state.',
      affectsCompleteness: true,
    });
  }
  const rawGoalState = value['goalState'];
  const goalState =
    rawGoalState === undefined ? undefined : parseGoalSnapshotV2(rawGoalState);
  if (rawGoalState !== undefined && !goalState) {
    onDiagnostic?.({
      code: 'invalid_replay_state',
      severity: 'warning',
      message: 'Dropped a malformed Goal state from replay state.',
      affectsCompleteness: true,
    });
  }
  const rawGoalCause = value['goalCause'];
  const goalCause =
    rawGoalCause === undefined ? undefined : parseGoalStateCause(rawGoalCause);
  if (rawGoalCause !== undefined && !goalCause) {
    onDiagnostic?.({
      code: 'invalid_replay_state',
      severity: 'warning',
      message: 'Dropped a malformed Goal cause from replay state.',
      affectsCompleteness: true,
    });
  }
  return {
    v: 1,
    pendingToolCalls,
    cumulativeUsage: validUsage
      ? {
          promptTokens: usage['promptTokens'] as number,
          cachedTokens: usage['cachedTokens'] as number,
          candidateTokens: usage['candidateTokens'] as number,
          apiTimeMs: usage['apiTimeMs'] as number,
        }
      : emptyUsage(),
    ...(goalState ? { goalState } : {}),
    ...(goalCause ? { goalCause } : {}),
  };
}

// 【補足】使用量がすべて 0 の初期値。
function emptyUsage(): TranscriptReplayUsageState {
  return {
    promptTokens: 0,
    cachedTokens: 0,
    candidateTokens: 0,
    apiTimeMs: 0,
  };
}

// 【補足】presentation アダプターが無い／失敗した場合のツール表示メタデータ。タイトルは
// 「ツール名: 引数 description」、位置情報なし、種別 other。
function fallbackToolMetadata(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): TranscriptReplayToolMetadata {
  const description =
    typeof args['description'] === 'string' ? args['description'].trim() : '';
  return {
    title: description ? `${toolName}: ${description}` : toolName,
    locations: [],
    kind: 'other',
  };
}

// 【補足】ツールの出自を判定する。MCP ツールは `mcp__<serverId>__<toolName>` という命名規約なので、
// 接頭辞 `mcp__` があり 3 分割以上できれば MCP（serverId 付き）、それ以外は組み込み（builtin）とする。
function resolveToolProvenance(toolName: string): {
  provenance: 'builtin' | 'mcp';
  serverId?: string;
} {
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    if (parts.length >= 3 && parts[1]) {
      return { provenance: 'mcp', serverId: parts[1] };
    }
  }
  return { provenance: 'builtin' };
}

// 【補足】ツール結果の content 配列を組み立てる。優先順位:
// 1. ファイル差分表示があれば diff コンテンツ（切り詰め済みならプレビューテキスト）
// 2. エラーメッセージがあればそのテキスト
// 3. それ以外は message の text パーツと functionResponse.response（output → error → JSON 全体の順）をテキスト化
// いずれも contentPrefix（前置コンテンツ）を先頭に付ける。
function buildToolResultContent(
  options: TranscriptToolCallResultOptions,
): ToolCallContent[] {
  const prefix = [...(options.contentPrefix ?? [])];
  const diff = extractDiffContent(options.resultDisplay);
  if (diff) return [...prefix, diff];
  if (options.errorMessage) {
    return [
      ...prefix,
      {
        type: 'content',
        content: { type: 'text', text: options.errorMessage },
      },
    ];
  }
  const content: ToolCallContent[] = [...prefix];
  for (const part of options.message ?? []) {
    if (!isObjectRecord(part)) continue;
    if (typeof part['text'] === 'string' && part['text']) {
      content.push({
        type: 'content',
        content: { type: 'text', text: part['text'] },
      });
    }
    const response = isObjectRecord(part['functionResponse'])
      ? part['functionResponse']
      : undefined;
    const payload =
      response && isObjectRecord(response['response'])
        ? response['response']
        : undefined;
    if (!payload) continue;
    try {
      const output = payload['output'];
      const error = payload['error'];
      const text =
        typeof output === 'string'
          ? output
          : typeof error === 'string'
            ? error
            : JSON.stringify(payload);
      content.push({
        type: 'content',
        content: { type: 'text', text },
      });
    } catch {
      // A non-serializable result has no safe text representation.
      // 日本語: シリアライズできない結果（循環参照など）には安全なテキスト表現が無いので出さない。
    }
  }
  return content;
}

// 【補足】編集系ツールの結果表示（fileName と newContent を持つ）を ACP の diff コンテンツに変換する。
// セッション保存用に切り詰められた表示（truncatedForSession）は、完全な旧／新内容が無いので説明テキストにする。
function extractDiffContent(resultDisplay: unknown): ToolCallContent | null {
  if (!isObjectRecord(resultDisplay)) return null;
  if (!('fileName' in resultDisplay) || !('newContent' in resultDisplay)) {
    return null;
  }
  if (isTruncatedSessionDiffDisplay(resultDisplay)) {
    return {
      type: 'content',
      content: {
        type: 'text',
        text: buildTruncatedDiffPreviewText(resultDisplay),
      },
    };
  }
  return {
    type: 'diff',
    path:
      typeof resultDisplay['filePath'] === 'string'
        ? resultDisplay['filePath']
        : typeof resultDisplay['fileName'] === 'string'
          ? resultDisplay['fileName']
          : '',
    oldText:
      typeof resultDisplay['originalContent'] === 'string'
        ? resultDisplay['originalContent']
        : '',
    newText:
      typeof resultDisplay['newContent'] === 'string'
        ? resultDisplay['newContent']
        : '',
  };
}

// 【補足】セッション履歴保存時に切り詰められたファイル差分表示かを判定する型ガード。
function isTruncatedSessionDiffDisplay(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return (
    isObjectRecord(value) &&
    value['truncatedForSession'] === true &&
    'fileName' in value &&
    'newContent' in value
  );
}

// 【補足】切り詰められた差分について、何が省略されたかを説明する英語の表示テキストを作る。
function buildTruncatedDiffPreviewText(
  display: Readonly<Record<string, unknown>>,
): string {
  const fileName =
    typeof display['fileName'] === 'string'
      ? display['fileName']
      : 'the edited file';
  const fileDiffLength =
    typeof display['fileDiffLength'] === 'number'
      ? ` Original fileDiff length: ${display['fileDiffLength']} chars.`
      : '';
  return display['fileDiffTruncated'] === true
    ? `Full diff omitted from saved session history for ${fileName}.${fileDiffLength}`
    : `Saved session preview only for ${fileName}; full original and new file contents are unavailable.`;
}

// 【補足】tool_result 記録の parts から最初の functionResponse.name（ツール名）を取り出す。無ければ空文字。
function extractToolName(record: TranscriptRecordInput): string {
  for (const part of record.message?.parts ?? []) {
    if (!isObjectRecord(part) || !isObjectRecord(part['functionResponse'])) {
      continue;
    }
    const name = part['functionResponse']['name'];
    if (typeof name === 'string') return name;
  }
  return '';
}

// 【補足】結果記録の呼び出し id を取り出す。toolCallResult.callId を優先し、無ければ functionResponse.id。
function extractToolResultCallId(
  record: TranscriptRecordInput,
  result: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (typeof result?.['callId'] === 'string' && result['callId'].length > 0) {
    return result['callId'];
  }
  for (const part of record.message?.parts ?? []) {
    if (!isObjectRecord(part) || !isObjectRecord(part['functionResponse'])) {
      continue;
    }
    const id = part['functionResponse']['id'];
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

// 【補足】todo_write の結果表示から TODO 計画を取り出す。オブジェクト形式と、JSON 文字列として保存された
// 旧形式の両方に対応する。type が todo_list でなければ null。
function extractTodoPlanFromDisplay(value: unknown): TranscriptTodoPlan | null {
  if (isObjectRecord(value) && value['type'] === 'todo_list') {
    return Array.isArray(value['todos'])
      ? {
          ...(typeof value['planId'] === 'string'
            ? { planId: value['planId'] }
            : {}),
          ...(value['sessionWorkflow'] === true
            ? { sessionWorkflow: true }
            : {}),
          todos: normalizeTodos(value['todos']),
        }
      : null;
  }
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObjectRecord(parsed) &&
      parsed['type'] === 'todo_list' &&
      Array.isArray(parsed['todos'])
      ? {
          ...(typeof parsed['planId'] === 'string'
            ? { planId: parsed['planId'] }
            : {}),
          ...(parsed['sessionWorkflow'] === true
            ? { sessionWorkflow: true }
            : {}),
          todos: normalizeTodos(parsed['todos']),
        }
      : null;
  } catch {
    return null;
  }
}

// 【補足】TODO 項目配列を検証・正規化する。content が文字列で status が既知の値の項目だけ残す。
function normalizeTodos(values: readonly unknown[]): TranscriptTodoItem[] {
  return values.flatMap((value): TranscriptTodoItem[] => {
    if (!isObjectRecord(value) || typeof value['content'] !== 'string')
      return [];
    const status = value['status'];
    if (
      status !== 'pending' &&
      status !== 'in_progress' &&
      status !== 'completed'
    ) {
      return [];
    }
    return [
      {
        ...(typeof value['id'] === 'string' ? { id: value['id'] } : {}),
        content: value['content'],
        status,
        ...(Array.isArray(value['blockedBy']) &&
        value['blockedBy'].every((dependency) => typeof dependency === 'string')
          ? { blockedBy: value['blockedBy'] as string[] }
          : {}),
      },
    ];
  });
}

// 【補足】task_execution（サブエージェント実行）表示から、ライブ時と同じ `_meta.agent` 識別情報を再構築する。
// 実際にサブエージェントが動いた確かな証拠がある場合だけ返し、怪しければ undefined（誤った帰属を作らない）。
function agentIdentityFromTaskExecution(
  display: Record<string, unknown>,
): { agentName: string; depth: number; kind: 'subagent' } | undefined {
  const subagentName = display['subagentName'];
  if (typeof subagentName !== 'string' || subagentName.length === 0) {
    return undefined;
  }
  // `executionMode` separates a validated name from the raw model-supplied
  // `subagent_type` (`buildSpawnBlockedResult` sets neither), but it is written
  // by rejection paths too — worktree-provisioning failure and the foreground
  // model-slot cancel both persist it for a subagent whose session never
  // registered. `subagentSessionReady` is the positive evidence that a session
  // existed, so a mode-shaped display without it stays unattributed rather
  // than minting an identity the live wire never stamped.
  // 日本語
  // `executionMode` は、検証済みの名前とモデルが渡した生の `subagent_type` を区別する
  // （`buildSpawnBlockedResult` はどちらも設定しない）。ただし拒否経路でも書かれる —
  // worktree 準備の失敗と、フォアグラウンドのモデルスロットのキャンセルは、どちらもセッションが登録されなかった
  // サブエージェントについてこれを永続化する。`subagentSessionReady` はセッションが存在したことの積極的な証拠なので、
  // それが無いモード付きの表示は帰属なしのままにし、ライブ通信が一度も付けなかった識別情報を作り出さない。
  const executionMode = display['executionMode'];
  if (executionMode === 'foreground' || executionMode === 'background') {
    if (display['subagentSessionReady'] !== true) return undefined;
  } else {
    // Positive allowlist. A persisted record may come from a truncated or
    // older writer, so an absent or non-string status is not evidence that
    // anything ran; a negative allowlist would mint on exactly that input.
    // 日本語
    // 積極的な許可リスト（allowlist）。永続化された記録は切り詰められたものや古い書き手のものかもしれず、
    // status が無い／文字列でないことは何かが実行された証拠にならない。否定形のリスト（拒否リスト）だと、
    // まさにその入力で識別情報を作ってしまう。
    const status = display['status'];
    if (
      typeof status !== 'string' ||
      (status !== 'completed' &&
        status !== 'running' &&
        status !== 'background' &&
        status !== 'cancelled')
    ) {
      return undefined;
    }
  }
  if (!SUBAGENT_NAME_PATTERN.test(subagentName)) return undefined;
  // A persisted `task_execution` carries no lineage beyond its own type name,
  // so replay can only ever rebuild the root-parented form; nested identity
  // still requires the live wire.
  // 日本語: 永続化された `task_execution` は自分の型名以上の系譜（親子関係）を持たないので、再生では
  // ルートを親とする形しか再構築できない。入れ子の識別情報には依然としてライブ通信が必要。
  return { agentName: `/root/${subagentName}`, depth: 1, kind: 'subagent' };
}
// 【補足】サブエージェント実行（AgentTool）の結果表示かを判定する型ガード。
function isTaskExecutionDisplay(
  value: unknown,
): value is Record<string, unknown> {
  return isObjectRecord(value) && value['type'] === 'task_execution';
}

// 【補足】サブエージェント実行サマリーのトークン数を、モデル応答の usageMetadata と同じフィールド名に変換する
// （createTranscriptUsageUpdate() / addUsage() にそのまま渡せるようにするため）。
function usageFromTaskExecution(
  display: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const summary = isObjectRecord(display['executionSummary'])
    ? display['executionSummary']
    : undefined;
  if (!summary) return {};
  return {
    ...(finiteNumber(summary['inputTokens']) !== undefined
      ? { promptTokenCount: summary['inputTokens'] }
      : {}),
    ...(finiteNumber(summary['outputTokens']) !== undefined
      ? { candidatesTokenCount: summary['outputTokens'] }
      : {}),
    ...(finiteNumber(summary['thoughtTokens']) !== undefined
      ? { thoughtsTokenCount: summary['thoughtTokens'] }
      : {}),
    ...(finiteNumber(summary['cachedTokens']) !== undefined
      ? { cachedContentTokenCount: summary['cachedTokens'] }
      : {}),
    ...(finiteNumber(summary['totalTokens']) !== undefined
      ? { totalTokenCount: summary['totalTokens'] }
      : {}),
  };
}

// 【補足】有限の数値なら返し、それ以外（NaN、Infinity、数値でない値）は undefined。
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

// 【補足】Error インスタンスまたは { message: string } 形式のオブジェクトからエラーメッセージを取り出す。
function extractErrorMessage(value: unknown): string | undefined {
  if (value instanceof Error) return value.message;
  if (!isObjectRecord(value)) return undefined;
  return typeof value['message'] === 'string' ? value['message'] : undefined;
}

// 【補足】空文字を除き、出現順を保ったまま重複を除く（Set は挿入順を保持する）。
function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}
