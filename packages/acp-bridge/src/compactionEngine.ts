/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションのイベントバス（eventBus.ts の EventBus）に流れる
// イベントを、クライアント再接続時の「リプレイ（replay）」用に圧縮・保持するエンジン。
// - session-control-plane.ts の createSessionEventBus() が、セッションごとに
//   `new EventBus(..., new TurnBoundaryCompactionEngine({...}))` として生成する。
// - EventBus が publish のたびに ingest() を呼び、SSE 再接続時に snapshot() /
//   liveJournalSnapshot() でリプレイ用イベントを取り出す。永続化済みトランスクリプトからの
//   復元時は seedReplayEvents() で初期化される。
// 保持するデータは 2 層:
// 1. compactedTurns（リプレイウィンドウ）: 完了したターンを「ターン境界」（turn_complete /
//    turn_error）で畳み込んだもの。テキストのチャンク列は 1 イベントに連結し、ツール呼び出しは
//    最終状態だけ残す。maxReplayBytes を超えたら古いセグメントから捨て、history_truncated を付ける。
// 2. liveJournal（ライブジャーナル）: 実行中ターンの生イベント。full（全量）と summary
//    （replay-summary.ts で要約した射影）の 2 系統を持つ。上限超過時は適応的成長
//    （onJournalGrowth）に相談し、断られたら古いエントリから捨てる。
// 【補足】ストリーミングのトークン数ではなく会話ターン数に比例したサイズにするのが目的。
import {
  isSummaryReplayEvent,
  summarizeReplayEvent,
} from './replay-summary.js';
import { parseBackgroundNotificationTurn } from './bridgeTypes.js';
import {
  EVENT_SCHEMA_VERSION,
  logEventSizingFailed,
  mcpAppTextFallback,
  serializedBridgeEventByteLength,
  type BridgeEvent,
  type CompactionEngine,
  type LiveReplayMode,
  type SessionReplaySnapshot,
} from './eventBus.js';
import {
  normalizeCompactedReplayMaxBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
} from './replayWindowLimits.js';

// 【補足】上限値の定数・正規化関数は replayWindowLimits.ts に定義されており、既存の import 元を
// 壊さないようにここから再エクスポートしている（`export ... from` は Java には無い再公開の構文）。
export type { CompactionEngine, SessionReplaySnapshot };
export {
  DEFAULT_COMPACTED_REPLAY_MAX_BYTES,
  DEFAULT_MAX_JOURNAL_BYTES,
  DEFAULT_MAX_JOURNAL_EVENTS,
  JOURNAL_GROWTH_HARD_CAP_BYTES,
  MAX_COMPACTED_REPLAY_MAX_BYTES,
  normalizeCompactedReplayMaxBytes,
  normalizeJournalGrowthPoolBytes,
  normalizeMaxJournalBytes,
  normalizeMaxJournalEvents,
} from './replayWindowLimits.js';
export type { JournalGrowthSessionLimit } from './replayWindowLimits.js';

// 【補足】`session_update` イベントの data 部分の想定形。ACP の session/update 通知の中身で、
// `[key: string]: unknown` はインデックスシグネチャ（任意のキーを許す。Java の Map<String,Object> に近い）。
interface SessionUpdateData {
  update?: {
    sessionUpdate?: string;
    content?: { type?: string; text?: string };
    toolCallId?: string;
    status?: string;
    _meta?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

// 【補足】ターン境界とみなすイベント型。これを受け取ると現在のターンを畳み込む。
const TURN_BOUNDARY_TYPES = new Set(['turn_complete', 'turn_error']);
// 【補足】一時的な通知で、リプレイに残す意味がないため ingest 時に捨てるイベント型。
const TRANSIENT_TYPES = new Set([
  'history_truncated',
  'slow_client_warning',
  'client_evicted',
  'replay_complete',
  'stream_error',
  // The surviving prefix is already seeded; never nest it in later snapshots.
  // 残った先頭部分は既に seed 済みなので、後のスナップショットに入れ子で含めてはならない。
  'session_rewound',
]);
// 【補足】最新の 1 件だけに意味がある更新種別（利用可能コマンド一覧、現在のモード）。ターン内で
// 何度来ても 1 スロットを上書きする。
const LATEST_WINS_UPDATES = new Set([
  'available_commands_update',
  'current_mode_update',
]);
// 【補足】捨てたセグメントが配列先頭にこの数だけ溜まったら splice で物理的に詰める閾値
// （毎回 shift すると O(n) なので、開始インデックスをずらして遅延的に詰める）。
const REPLAY_SEGMENT_COMPACT_THRESHOLD = 64;
// 【補足】ライブジャーナルで 1 エントリにまとめるテキストチャンクの最大数。
const LIVE_JOURNAL_TEXT_CHUNKS_PER_EVENT = 256;

// 【補足】実行中ターンを畳み込むための作業用スロット（判別共用体）。
// - text / thought: 連続するテキスト/思考チャンクを chunks に貯めて、境界で 1 イベントに連結する。
// - tool: toolCallId ごとに tool_call / tool_call_update をマージした最新状態。
// - misc: そのまま残すイベント。latestWins: 同じ key の最新 1 件だけ残すイベント。
type CompactedSlot =
  | {
      kind: 'text' | 'thought';
      parentToolCallId?: string;
      chunks: string[];
      sourceRecordIds?: readonly string[];
      lastEventId: number;
      lastMeta: unknown;
      lastEnvelopeMeta?: Record<string, unknown>;
      /**
       * Top-level prompt/originator attribution of the most recent chunk.
       * Preserved onto the merged event so resync consumers can still do
       * prompt correlation and originator filtering after compaction.
       *
       * 日本語
       * 最新のチャンクのトップレベルの prompt/originator 帰属情報。マージ後のイベントに
       * 引き継ぐことで、再同期する消費者が圧縮後もプロンプトの対応付けや発信元での
       * フィルタリングを行えるようにする。
       */
      lastTurn?: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
      /** `data.sessionId` of the most recent chunk, same rationale. （最新チャンクの `data.sessionId`。理由は同上） */
      lastSessionId?: string;
    }
  | { kind: 'tool'; toolCallId: string; event: BridgeEvent }
  | { kind: 'misc'; event: BridgeEvent }
  | { kind: 'latestWins'; key: string; event: BridgeEvent };

// 【補足】リプレイウィンドウの 1 単位。完了ターン 1 つ（turnCount=1）か、seed で投入した
// 1 レコード分のイベント群（turnCount=0）。bytes はシリアライズ後のサイズ合計。
interface ReplaySegment {
  events: BridgeEvent[];
  bytes: number;
  turnCount: number;
}

// 【補足】ライブジャーナルで、連続する互換テキストチャンクを 1 エントリにまとめたもの。
// スナップショット時に firstEvent と lastEvent をマージし、chunks を連結して 1 イベントに戻す。
// マージ可否の判定に使う属性（親ツール、バックグラウンドターン、prompt 等）を保持する。
interface LiveJournalTextSegment {
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk';
  chunks: string[];
  sourceRecordIds?: readonly string[];
  parentToolCallId?: string;
  backgroundTurnIdentity?: string;
  promptId?: string;
  originatorClientId?: string;
  sessionId?: string;
  firstEvent: BridgeEvent;
  lastEvent: BridgeEvent;
}

// 【補足】ライブジャーナル 1 系統（full または summary）の状態。entries と entryBytes /
// entryEvents は同じ長さの並行配列で、各エントリのバイト数と元イベント数を持つ。
// truncatedEvents は上限超過で捨てたイベント数、textSegment は現在まとめ中のテキストセグメント。
interface LiveJournalState {
  entries: Array<BridgeEvent | LiveJournalTextSegment>;
  entryBytes: number[];
  entryEvents: number[];
  totalBytes: number;
  totalEvents: number;
  truncatedEvents: number;
  textSegment?: LiveJournalTextSegment;
}

function createLiveJournalState(): LiveJournalState {
  return {
    entries: [],
    entryBytes: [],
    entryEvents: [],
    totalBytes: 0,
    totalEvents: 0,
    truncatedEvents: 0,
  };
}

// 【補足】session_update の `update._meta['qwen.session.recordId']`（永続トランスクリプト上の
// レコード ID）を取り出す。トランスクリプトのページング（beforeRecordId）の目印に使う。
function replayRecordId(event: BridgeEvent): string | undefined {
  if (event.type !== 'session_update') return undefined;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return undefined;
  const update = (data as Record<string, unknown>)['update'];
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return undefined;
  }
  const meta = (update as Record<string, unknown>)['_meta'];
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return undefined;
  }
  const recordId = (meta as Record<string, unknown>)['qwen.session.recordId'];
  return typeof recordId === 'string' ? recordId : undefined;
}

// 【補足】イベント列を末尾から走査し、最後に現れるレコード ID を返す。
function lastRecordIdIn(events: BridgeEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const id = replayRecordId(events[i]!);
    if (id !== undefined) return id;
  }
  return undefined;
}

// 【補足】summary 射影に残るイベントに限定して、最後のレコード ID を返す。
function lastSummaryRecordIdIn(events: BridgeEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (!isSummaryReplayEvent(events[i]!)) continue;
    const id = replayRecordId(events[i]!);
    if (id !== undefined) return id;
  }
  return undefined;
}

// 【補足】リプレイウィンドウから古いセグメントを捨てたときの診断情報（onReplayWindowEviction に渡す）。
export interface ReplayWindowEviction {
  droppedBytes: number;
  droppedEvents: number;
  droppedSegments: number;
  droppedTurns: number;
  maxBytes: number;
  retainedBytes: number;
  retainedEvents: number;
}

/** Current journal caps of a growth request/acknowledgement. （成長の要求/承認における、ジャーナルの現在の上限） */
export interface JournalLimits {
  maxEvents: number;
  maxBytes: number;
}

/**
 * Asked before the journal evicts entries past its caps. Returning larger
 * caps raises them in place (no eviction needed while under the new caps);
 * returning `undefined` — or throwing — falls through to eviction. The
 * engine may ask several times per breach while walking toward a grant
 * that retains more; a refusal throttles later asks.
 *
 * 日本語
 * ジャーナルが上限を超えたエントリを捨てる前に問い合わせるコールバック。より大きな上限を返すと
 * その場で上限が引き上げられる（新しい上限内なら捨てる必要はない）。`undefined` を返すか
 * 例外を投げると、通常の削除（eviction）に進む。エンジンは 1 回の超過につき、より多くを
 * 保持できる承認に到達するまで複数回問い合わせることがある。拒否されると、以降の問い合わせは
 * 間引かれる（throttle）。
 * 【補足】実装は session-control-plane.ts で journalGrowthPolicy.ts のポリシーに接続される。
 */
export type JournalGrowthAdvisor = (
  current: JournalLimits,
) => JournalLimits | undefined;

// 【補足】エンジンの設定。maxReplayBytes は畳み込み済みリプレイウィンドウのバイト上限、
// onReplayWindowEviction は古いセグメントを捨てたときの診断通知（デバッグログ用）。
export interface TurnBoundaryCompactionEngineOptions {
  maxReplayBytes?: number;
  onReplayWindowEviction?: (eviction: ReplayWindowEviction) => void;
  /**
   * Caps on the in-flight live journal (DAEMON-009). Compatible consecutive
   * text/thought chunks are grouped into bounded replay events; other events
   * retain their original boundaries. When either cap is hit the oldest
   * journal entries are dropped whole (merged segments included), so the
   * retained tail can be much smaller than the byte cap, and `snapshot()`
   * prepends a `history_truncated` marker
   * (`reason: 'replay_window_exceeded'`, `scope: 'live_journal'`). Turn
   * compaction is unaffected: it folds from the `slots` working set, not
   * the journal. The caps are shared by the session's `full` and
   * `summary` journals, so one in-flight turn can retain up to twice the
   * cap across both journals (see JOURNAL_GROWTH_HARD_CAP_BYTES).
   *
   * 日本語
   * 実行中のライブジャーナルの上限（DAEMON-009）。互換性のある連続したテキスト/思考チャンクは
   * 上限付きのリプレイイベントにまとめられ、その他のイベントは元の区切りのまま保持される。
   * どちらかの上限に達すると、最も古いジャーナルエントリが丸ごと（マージ済みセグメントも含めて）
   * 捨てられるので、保持される末尾はバイト上限よりずっと小さくなり得る。そして `snapshot()` は
   * 先頭に `history_truncated` マーカー（`reason: 'replay_window_exceeded'`、
   * `scope: 'live_journal'`）を付ける。ターンの畳み込みには影響しない: 畳み込みはジャーナルでは
   * なく `slots` という作業集合から行う。上限はセッションの `full` と `summary` の両ジャーナルで
   * 共有されるので、実行中の 1 ターンは両ジャーナル合わせて上限の最大 2 倍を保持し得る
   * （JOURNAL_GROWTH_HARD_CAP_BYTES を参照）。
   */
  maxJournalEvents?: number;
  maxJournalBytes?: number;
  /**
   * Adaptive growth hook: consulted before evicting when a turn outgrows
   * the caps above. Absent → behavior is exactly the fixed-cap eviction.
   *
   * 日本語
   * 適応的成長のフック: ターンが上記の上限を超えたとき、削除の前に相談される。
   * 無い場合 → 動作は固定上限での削除とまったく同じになる。
   */
  onJournalGrowth?: JournalGrowthAdvisor;
  /**
   * Test seam for the growth-refusal throttle. Must be a monotonic
   * millisecond clock; defaults to `performance.now()`, so a backward
   * wall-clock correction cannot stretch a throttle window.
   *
   * 日本語
   * 成長拒否の間引き（throttle）のためのテスト用差し込み口。単調増加するミリ秒の時計で
   * なければならない。既定は `performance.now()` なので、壁時計（wall-clock）が過去に
   * 補正されても間引き期間が伸びることはない。
   */
  now?: () => number;
}

/**
 * After a growth refusal, don't ask again until this much later — a turn
 * that keeps overflowing would otherwise call the advisor on every append.
 * A grant resets the throttle (doubling means at most ~log2(hard cap /
 * baseline) asks per session).
 *
 * 日本語
 * 成長を拒否された後は、この時間が経つまで再度問い合わせない — そうしないと、あふれ続ける
 * ターンが追記のたびにアドバイザーを呼んでしまう。承認されると間引きはリセットされる
 * （倍々に増やすので、問い合わせはセッションあたり最大でも約 log2(ハード上限 / 基準値) 回）。
 */
const JOURNAL_GROWTH_REASK_INTERVAL_MS = 10_000;

/**
 * Step budget for walking reachable grants on one breach. A well-behaved
 * policy doubles toward the hard cap (~log2 steps) and refuses once the
 * pool is empty; the budget only guards a misbehaving advisor granting
 * unbounded non-improving increments.
 *
 * 日本語
 * 1 回の超過で到達可能な承認をたどる際のステップ予算。行儀の良いポリシーはハード上限に向けて
 * 倍々に増やし（約 log2 ステップ）、プールが空になれば拒否する。この予算は、改善にならない
 * 増分を際限なく承認し続ける行儀の悪いアドバイザーに対する防御にすぎない。
 */
const JOURNAL_GROWTH_MAX_GRANTS_PER_BREACH = 64;

/**
 * Compaction engine that merges events at turn boundaries.
 *
 * On each `turn_complete` / `turn_error`, all accumulated events for that
 * turn are folded: consecutive text/thought chunks merge into single events,
 * tool call sequences fold to final state, transient signals are dropped.
 * The relative ordering of different event types is preserved.
 *
 * The result is a replay log whose size is O(conversation_turns), not
 * O(streaming_tokens). Typical compression: 25-30x for chatty sessions.
 *
 * 日本語
 * ターン境界でイベントをマージする圧縮エンジン。
 *
 * `turn_complete` / `turn_error` を受け取るたびに、そのターンで蓄積したすべてのイベントを
 * 畳み込む: 連続するテキスト/思考チャンクは 1 つのイベントにマージし、ツール呼び出しの一連の
 * 更新は最終状態に畳み、一時的なシグナルは捨てる。異なる種類のイベント同士の相対的な順序は保たれる。
 *
 * 結果として、サイズが O(ストリーミングのトークン数) ではなく O(会話のターン数) に比例する
 * リプレイログになる。典型的な圧縮率: やり取りの多いセッションで 25〜30 倍。
 * 【補足】`implements CompactionEngine` は Java と同じくインターフェースの実装宣言
 * （TypeScript は構造的型付けなので、宣言しなくても形が合えば代入できる点が Java と異なる）。
 */
export class TurnBoundaryCompactionEngine implements CompactionEngine {
  private readonly maxReplayBytes: number;
  // Mutable: adaptive growth (see `maybeGrowJournalLimits`) raises these
  // in place when the advisor grants headroom.
  // 可変: アドバイザーが余裕を承認すると、適応的成長（`maybeGrowJournalLimits` 参照）が
  // これらをその場で引き上げる。
  private maxJournalEvents: number;
  private maxJournalBytes: number;
  private readonly onJournalGrowth: JournalGrowthAdvisor | undefined;
  private readonly now: () => number;
  // 【補足】最後に成長を拒否された時刻（間引き判定用）。undefined なら拒否されていない。
  private journalGrowthDeniedAt: number | undefined;
  private readonly onReplayWindowEviction:
    | ((eviction: ReplayWindowEviction) => void)
    | undefined;
  // 【補足】リプレイウィンドウの状態。replaySegmentStart より前の要素は論理的に削除済み。
  // fullJournal / summaryJournal は実行中ターンのライブジャーナル 2 系統。
  // truncatedEvents / truncatedTurns はリプレイウィンドウから捨てたイベント数・ターン数の累計。
  private replaySegments: ReplaySegment[] = [];
  private replaySegmentStart = 0;
  private replayBytes = 0;
  private fullJournal = createLiveJournalState();
  private summaryJournal = createLiveJournalState();
  private lastEventId = 0;
  private closed = false;
  private truncatedEvents = 0;
  private truncatedTurns = 0;
  // Most recent `qwen.session.recordId` observed on an ingested or seeded
  // `session_update`. Surfaced on the `history_truncated` marker emitted by
  // `snapshot()` so clients that lost every turn-boundary event from their
  // retained window (e.g. a live-journal truncation during a single long
  // in-flight turn) still have an anchor for `beforeRecordId` transcript
  // pagination. Undefined until at least one recordId has been observed;
  // omitted from the marker in that case.
  //
  // 日本語
  // 取り込んだ、または seed された `session_update` で観測した最新の `qwen.session.recordId`。
  // `snapshot()` が出す `history_truncated` マーカーに載せるので、保持ウィンドウからターン境界の
  // イベントをすべて失ったクライアント（例: 1 つの長い実行中ターンの間にライブジャーナルが
  // 切り詰められた場合）でも、`beforeRecordId` によるトランスクリプトのページングの目印を持てる。
  // recordId を 1 つも観測するまでは undefined で、その場合マーカーからは省略される。
  // 【補足】summaryRecordId は同じことを summary 射影に残るイベントに限って追跡したもの。
  private activeRecordId: string | undefined;
  private summaryRecordId: string | undefined;
  // Pagination anchor for the replay-path `history_truncated` marker,
  // frozen at the first replay-window eviction. Prefers the first
  // retained recordId (the eviction boundary, so `beforeRecordId`
  // fetches exactly the dropped records with no overlap); falls back to
  // the last dropped recordId when the retained window carries no
  // recordId. Deliberately NOT `activeRecordId` — that one is advanced
  // by `ingest()` on every turn boundary and, when a retained segment
  // carries the last seed recordId, would place the anchor inside the
  // retained window and re-fetch records the client already displays.
  //
  // 日本語
  // リプレイ経路の `history_truncated` マーカー用のページングの目印で、最初にリプレイウィンドウから
  // 削除が起きた時点で固定される。保持された最初の recordId（削除の境界なので、`beforeRecordId` が
  // 捨てられたレコードだけを重複なく取得できる）を優先し、保持ウィンドウに recordId が 1 つも無い
  // 場合は捨てられた最後の recordId にフォールバックする。意図的に `activeRecordId` は使わない —
  // あちらはターン境界ごとに `ingest()` で進められ、保持されたセグメントが seed の最後の recordId を
  // 含む場合に目印を保持ウィンドウの内側に置いてしまい、クライアントが既に表示しているレコードを
  // 再取得させてしまう。
  private replayAnchorRecordId: string | undefined;

  // 【補足】実行中ターンの作業用スロット列と、そのインデックス。toolSlotIndex は
  // toolCallId → スロット位置、textSlotIndex はサブエージェント（parentToolCallId）ごとの
  // テキスト/思考スロット位置（sourceRecordIds が同じものを同じスロットにまとめる）。
  private slots: CompactedSlot[] = [];
  private toolSlotIndex: Map<string, number> = new Map();
  private textSlotIndex: Record<
    'text' | 'thought',
    Map<string, Array<{ sourceRecordIds?: readonly string[]; index: number }>>
  > = {
    text: new Map(),
    thought: new Map(),
  };

  constructor(opts: TurnBoundaryCompactionEngineOptions = {}) {
    this.maxReplayBytes = normalizeCompactedReplayMaxBytes(opts.maxReplayBytes);
    this.maxJournalEvents = normalizeMaxJournalEvents(opts.maxJournalEvents);
    this.maxJournalBytes = normalizeMaxJournalBytes(opts.maxJournalBytes);
    this.onJournalGrowth = opts.onJournalGrowth;
    this.now = opts.now ?? (() => performance.now());
    this.onReplayWindowEviction = opts.onReplayWindowEviction;
  }

  /** Current journal caps — may have grown past the configured baseline. （現在のジャーナル上限 — 設定された基準値を超えて成長していることがある） */
  journalLimits(): JournalLimits {
    return { maxEvents: this.maxJournalEvents, maxBytes: this.maxJournalBytes };
  }

  // 【補足】イベントを 1 件取り込む（EventBus の publish から呼ばれる）。手順:
  // 1. lastEventId を更新。一時的なイベントはここで捨てる。
  // 2. recordId を追跡し、full ジャーナルと（要約対象なら）summary ジャーナルに追記する。
  // 3. ターン境界なら現在のターンを畳み込んでリプレイウィンドウに追加する。
  // 4. session_update なら種別に応じてスロットに振り分け、それ以外は misc スロットへ。
  // byteLength はバス側で計算済みのシリアライズサイズ（再計算を避けるため）。
  ingest(event: BridgeEvent, byteLength?: number): void {
    if (this.closed) return;
    if (event.id !== undefined) {
      this.lastEventId = event.id;
    }

    if (TRANSIENT_TYPES.has(event.type)) return;

    // Track the latest recordId seen on any session_update so a later
    // `snapshot()` can surface it on a `history_truncated` marker as a
    // pagination anchor. Runs for every non-transient event — recordIds
    // are sparse (only stamped on session_updates at turn boundaries),
    // so `replayRecordId` returning undefined is the common case and
    // intentionally leaves `activeRecordId` untouched.
    //
    // 日本語
    // 後の `snapshot()` がページングの目印として `history_truncated` マーカーに載せられるよう、
    // どの session_update で見た recordId でも最新のものを追跡する。一時的でないすべての
    // イベントで実行される — recordId はまばら（ターン境界の session_update にだけ付与される）
    // なので、`replayRecordId` が undefined を返すのが普通であり、その場合は意図的に
    // `activeRecordId` を変更しない。
    const summaryEvent = summarizeReplayEvent(event);
    const seenRecordId = replayRecordId(event);
    if (seenRecordId !== undefined) {
      this.activeRecordId = seenRecordId;
      if (summaryEvent) this.summaryRecordId = seenRecordId;
    }

    this.appendLiveJournal(this.fullJournal, event, byteLength);
    if (summaryEvent) {
      this.appendLiveJournal(
        this.summaryJournal,
        summaryEvent,
        summaryEvent === event ? byteLength : undefined,
      );
    }

    if (TURN_BOUNDARY_TYPES.has(event.type)) {
      this.compactCurrentTurn(event);
      return;
    }

    if (event.type === 'session_update') {
      this.classifySessionUpdate(event);
      return;
    }

    this.slots.push({ kind: 'misc', event });
  }

  // 【補足】リプレイ用のスナップショットを返す。compactedTurns（畳み込み済みのターン列。削除が
  // あれば先頭に history_truncated を付ける）、liveJournal（実行中ターン）、lastEventId を含む。
  // liveReplayMode='summary' ならライブジャーナルは要約射影の系統を使う。
  snapshot(liveReplayMode: LiveReplayMode = 'full'): SessionReplaySnapshot {
    const compactedTurns = this.flattenReplaySegments();
    if (this.truncatedEvents > 0) {
      compactedTurns.unshift(
        this.makeHistoryTruncatedEvent(compactedTurns.length),
      );
    }
    return {
      compactedTurns,
      liveJournal: this.liveJournalSnapshot(liveReplayMode),
      lastEventId: this.lastEventId,
    };
  }

  /**
   * Snapshot of only the in-flight live journal — the events ingested
   * since the last turn boundary (a boundary folds its turn into the
   * replay window and resets the journal). Cheaper than `snapshot()`:
   * no replay-window flatten.
   *
   * 日本語
   * 実行中のライブジャーナルだけのスナップショット — 最後のターン境界以降に取り込んだイベント
   * （境界はそのターンをリプレイウィンドウに畳み込み、ジャーナルをリセットする）。
   * `snapshot()` より安価: リプレイウィンドウの平坦化を行わない。
   * 【補足】テキストセグメントはここで 1 イベントに復元される。
   */
  liveJournalSnapshot(liveReplayMode: LiveReplayMode = 'full'): BridgeEvent[] {
    const journal =
      liveReplayMode === 'summary' ? this.summaryJournal : this.fullJournal;
    const journalRecordId =
      liveReplayMode === 'summary' ? this.summaryRecordId : this.activeRecordId;
    const liveJournal = journal.entries.map((entry) =>
      isLiveJournalTextSegment(entry)
        ? mergeLiveJournalTextEvent(
            entry.firstEvent,
            entry.lastEvent,
            entry.chunks,
          )
        : entry,
    );
    if (journal.truncatedEvents > 0) {
      // Same wire shape as the compacted-window marker: the SDK's
      // normalizer and type guard both REQUIRE
      // `reason === 'replay_window_exceeded'` (anything else degrades the
      // frame to an unknown/debug event), so the journal marker reuses it
      // and carries `scope: 'live_journal'` as the discriminator — extra
      // fields pass both validators untouched.
      //
      // 日本語
      // 畳み込みウィンドウのマーカーとワイヤー上の形は同じ: SDK のノーマライザーと型ガードは
      // どちらも `reason === 'replay_window_exceeded'` を「必須」としており（それ以外だと
      // フレームが不明/デバッグイベントに格下げされる）、ジャーナルのマーカーもそれを再利用し、
      // 判別子として `scope: 'live_journal'` を持たせる — 追加フィールドは両方のバリデーターを
      // そのまま通過する。
      liveJournal.unshift({
        v: EVENT_SCHEMA_VERSION,
        type: 'history_truncated',
        data: {
          reason: 'replay_window_exceeded',
          scope: 'live_journal',
          truncatedEvents: journal.truncatedEvents,
          retainedEvents: journal.totalEvents,
          maxBytes: this.maxJournalBytes,
          maxEvents: this.maxJournalEvents,
          // Pagination anchor — see makeHistoryTruncatedEvent.
          // ページングの目印 — makeHistoryTruncatedEvent を参照。
          ...(journalRecordId !== undefined
            ? { recordId: journalRecordId }
            : {}),
          fullTranscriptAvailable: true,
        },
      });
    }
    return liveJournal;
  }

  // 【補足】既存のスナップショット（畳み込み済みターン列）でリプレイウィンドウを初期化し直す。
  // 各イベントを 1 セグメント（turnCount=0）として投入し、ジャーナルと作業スロットは空にする。
  // 【補足】現状 acp-bridge / cli の本番コードからは呼ばれず（テストのみ）、本番の復元経路は下の
  // seedReplayEvents を使う。
  seed(snapshot: { compactedTurns: BridgeEvent[]; lastEventId: number }): void {
    if (this.closed) return;
    this.resetReplayWindow();
    this.lastEventId = snapshot.lastEventId;
    // Drop any previously-observed recordId anchor: the seeded compacted
    // turns are a fresh replay basis and the prior anchor refers to a
    // now-stale position. `activeRecordId` will be rebuilt from any
    // `session_update` recordIds encountered on subsequent `ingest()` calls.
    // 以前に観測した recordId の目印は捨てる: seed された畳み込み済みターンは新しいリプレイの
    // 基盤であり、以前の目印は既に古くなった位置を指している。`activeRecordId` は、以降の
    // `ingest()` 呼び出しで出会う `session_update` の recordId から再構築される。
    this.activeRecordId = undefined;
    this.summaryRecordId = undefined;
    // Pre-scan seeded compactedTurns for the last recordId (mirrors
    // seedReplayEvents) so eviction by addReplaySegment doesn't lose it.
    // seed された compactedTurns を事前に走査して最後の recordId を得ておく（seedReplayEvents と
    // 同じ）。こうすれば addReplaySegment による削除でそれが失われない。
    this.activeRecordId = lastRecordIdIn(snapshot.compactedTurns);
    this.summaryRecordId = lastSummaryRecordIdIn(snapshot.compactedTurns);
    for (const event of snapshot.compactedTurns) {
      if (TRANSIENT_TYPES.has(event.type)) continue;
      this.addReplaySegment([event], 0);
    }
    this.resetJournal();
    this.slots = [];
    this.toolSlotIndex.clear();
    this.clearTextSlotIndex();
  }

  // 【補足】永続化されたトランスクリプト等から復元したイベント列でリプレイウィンドウを初期化する
  // （EventBus から呼ばれる）。同じ recordId を持つ連続イベントを 1 セグメントにまとめて投入し、
  // recordId を持たないイベントは 1 件ずつのセグメントにする。レコード単位でまとめることで、
  // 削除時に 1 レコードの途中で切れないようにしている。
  seedReplayEvents(events: BridgeEvent[]): void {
    if (this.closed) return;
    this.resetReplayWindow();
    this.activeRecordId = undefined;
    this.summaryRecordId = undefined;
    // Pre-scan for the last recordId BEFORE segments are added (and
    // possibly evicted) so a subsequent `snapshot()` can still stamp it
    // on a `history_truncated` marker as a pagination anchor. Without
    // this, a seed whose head is evicted by the replay-byte cap would
    // lose its only recordId-bearing events and the marker would ship
    // with no anchor, breaking transcript pagination on reconnect.
    //
    // 日本語
    // セグメントを追加する（そして削除される可能性がある）「前に」最後の recordId を事前走査して
    // おき、後の `snapshot()` がそれをページングの目印として `history_truncated` マーカーに
    // 付けられるようにする。これが無いと、先頭がリプレイのバイト上限で削除された seed では、
    // recordId を持つ唯一のイベント群が失われ、マーカーが目印なしで送られてしまい、再接続時の
    // トランスクリプトのページングが壊れる。
    this.activeRecordId = lastRecordIdIn(events);
    this.summaryRecordId = lastSummaryRecordIdIn(events);
    let recordEvents: BridgeEvent[] = [];
    let recordId: string | undefined;
    const flushRecord = () => {
      this.addReplaySegment(recordEvents, 0);
      recordEvents = [];
      recordId = undefined;
    };
    for (const event of events) {
      this.recordLastEventId(event);
      if (TRANSIENT_TYPES.has(event.type)) continue;
      const nextRecordId = replayRecordId(event);
      if (nextRecordId === undefined) {
        flushRecord();
        this.addReplaySegment([event], 0);
        continue;
      }
      if (recordId !== undefined && recordId !== nextRecordId) {
        flushRecord();
      }
      recordId = nextRecordId;
      recordEvents.push(event);
    }
    flushRecord();
    this.resetJournal();
    this.slots = [];
    this.toolSlotIndex.clear();
    this.clearTextSlotIndex();
  }

  // 【補足】エンジンを閉じて全状態を破棄する（以降の ingest/seed は無視される）。
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.resetReplayWindow();
    this.resetJournal();
    this.activeRecordId = undefined;
    this.summaryRecordId = undefined;
    this.slots = [];
    this.toolSlotIndex.clear();
    this.clearTextSlotIndex();
  }

  // 【補足】ライブジャーナル 1 系統にイベントを追記する。手順:
  // 1. テキストチャンクで、直前のエントリがまとめ中のセグメントと全属性が一致し、チャンク数・
  //    バイト数の上限内なら、そのセグメントに連結する。
  // 2. そうでなければ新しいエントリ（テキストなら新しいセグメント）として追加する。
  // 3. 上限超過なら適応的成長を相談し（maybeGrowJournalLimits）、それでも超過していれば
  //    先頭（最も古いエントリ）から丸ごと捨て、捨てたイベント数を truncatedEvents に加算する。
  private appendLiveJournal(
    journal: LiveJournalState,
    event: BridgeEvent,
    byteLength?: number,
  ): void {
    const bytes = byteLength ?? serializedBridgeEventByteLength(event) ?? 0;
    const textChunk = liveJournalTextChunk(event);
    const current = journal.textSegment;
    const currentIndex = journal.entries.length - 1;
    if (
      textChunk &&
      current &&
      journal.entries[currentIndex] === current &&
      current.chunks.length < LIVE_JOURNAL_TEXT_CHUNKS_PER_EVENT &&
      journal.entryBytes[currentIndex]! + bytes <= this.maxJournalBytes &&
      current.sessionUpdate === textChunk.sessionUpdate &&
      current.parentToolCallId === textChunk.parentToolCallId &&
      current.backgroundTurnIdentity === textChunk.backgroundTurnIdentity &&
      stringArraysEqual(current.sourceRecordIds, textChunk.sourceRecordIds) &&
      current.promptId === event.promptId &&
      current.originatorClientId === event.originatorClientId &&
      current.sessionId === captureSessionId(event) &&
      hasOnlyTimestampEnvelopeMeta(current.lastEvent._meta) &&
      hasOnlyTimestampEnvelopeMeta(event._meta)
    ) {
      current.chunks.push(textChunk.text);
      current.lastEvent = event;
      journal.entryBytes[currentIndex]! += bytes;
      journal.entryEvents[currentIndex]! += 1;
      journal.totalBytes += bytes;
      journal.totalEvents += 1;
    } else {
      let entry: BridgeEvent | LiveJournalTextSegment = event;
      if (textChunk) {
        const segment: LiveJournalTextSegment = {
          sessionUpdate: textChunk.sessionUpdate,
          chunks: [textChunk.text],
          sourceRecordIds: textChunk.sourceRecordIds,
          parentToolCallId: textChunk.parentToolCallId,
          backgroundTurnIdentity: textChunk.backgroundTurnIdentity,
          promptId: event.promptId,
          originatorClientId: event.originatorClientId,
          sessionId: captureSessionId(event),
          firstEvent: event,
          lastEvent: event,
        };
        entry = segment;
        journal.textSegment = segment;
      } else {
        journal.textSegment = undefined;
      }
      journal.entries.push(entry);
      journal.entryBytes.push(bytes);
      journal.entryEvents.push(1);
      journal.totalBytes += bytes;
      journal.totalEvents += 1;
    }

    // Mirror the eviction condition exactly: at a single entry the byte
    // loop below keeps the last entry, so a grant there would charge the
    // shared pool while buying zero eviction. Skip boundary appends for
    // the same reason: compactCurrentTurn() discards the journal right
    // after this call, so a grant would be charged for nothing.
    //
    // 日本語
    // 削除条件を正確に写す: エントリが 1 つだけのとき、下のバイト数ループは最後のエントリを
    // 残すので、そこで承認を得ると削除を 1 つも防げないのに共有プールが消費されてしまう。
    // ターン境界での追記も同じ理由でスキップする: compactCurrentTurn() はこの呼び出しの直後に
    // ジャーナルを破棄するので、承認は何の役にも立たずに課金されてしまう。
    if (
      !TURN_BOUNDARY_TYPES.has(event.type) &&
      (journal.entries.length > this.maxJournalEvents ||
        (journal.totalBytes > this.maxJournalBytes &&
          journal.entries.length > 1))
    ) {
      this.maybeGrowJournalLimits(journal);
    }

    while (
      journal.entries.length > this.maxJournalEvents ||
      (journal.totalBytes > this.maxJournalBytes && journal.entries.length > 1)
    ) {
      const dropped = journal.entries.shift();
      journal.totalBytes -= journal.entryBytes.shift() ?? 0;
      const droppedEvents = journal.entryEvents.shift() ?? 0;
      journal.totalEvents -= droppedEvents;
      journal.truncatedEvents += droppedEvents;
      if (dropped === journal.textSegment) {
        journal.textSegment = undefined;
      }
    }
  }

  /**
   * Consults the growth advisor once the journal breaches its caps and
   * applies a grant in place, so the eviction loop below only drops what
   * still exceeds the (possibly raised) caps. An intermediate grant that
   * does not yet retain an extra entry is still applied tentatively —
   * each applied cap is what the next ask reports and is charged for —
   * and the walk continues until a grant retains strictly more than the
   * pre-breach caps, the advisor refuses, or the step budget runs out. A
   * walk that never improves retention rolls back to the original caps
   * and counts as a refusal, so the pool is never charged for growth that
   * preserves no replay. Never throws: a misbehaving advisor degrades to
   * plain eviction, matching the engine's best-effort contract.
   *
   * 日本語
   * ジャーナルが上限を超えたときに成長アドバイザーに相談し、承認をその場で適用する。これにより、
   * 下の削除ループは（引き上げられたかもしれない）上限をまだ超えている分だけを捨てる。まだ追加の
   * エントリを保持できない途中段階の承認も仮に適用する — 適用した上限が次の問い合わせで報告され、
   * 課金の対象になる — そして、承認が超過前の上限より厳密に多くを保持できるようになるか、
   * アドバイザーが拒否するか、ステップ予算が尽きるまで続ける。保持数が一度も改善しなかった場合は
   * 元の上限に戻して拒否として扱うので、リプレイを何も守らない成長でプールが消費されることはない。
   * 決して例外を投げない: 行儀の悪いアドバイザーは単なる削除に格下げされ、エンジンの
   * ベストエフォートの契約と一致する。
   */
  private maybeGrowJournalLimits(journal: LiveJournalState): void {
    const advisor = this.onJournalGrowth;
    if (!advisor || this.closed) return;
    const now = this.now();
    if (this.journalGrowthDeniedAt !== undefined) {
      const sinceDenialMs = now - this.journalGrowthDeniedAt;
      // A negative reading means the injected clock jumped backward; treat
      // the window as elapsed rather than refusing asks until the old
      // wall-clock time is reached again.
      // 負の値は注入された時計が過去に飛んだことを意味する。古い壁時計の時刻に再び達するまで
      // 問い合わせを拒否し続けるのではなく、間引き期間は経過したものとして扱う。
      if (
        sinceDenialMs >= 0 &&
        sinceDenialMs < JOURNAL_GROWTH_REASK_INTERVAL_MS
      ) {
        return;
      }
    }
    const originalEvents = this.maxJournalEvents;
    const originalBytes = this.maxJournalBytes;
    const originalRetained = this.retainedTailCount(
      journal,
      originalEvents,
      originalBytes,
    );
    // 【補足】承認が不正（非整数、バイト上限が増えていない、イベント上限が減っている）なら打ち切る。
    // 正当な承認は適用し、保持できるエントリ数が元より増えた時点で成功として終了する。
    for (let step = 0; step < JOURNAL_GROWTH_MAX_GRANTS_PER_BREACH; step++) {
      let grant: JournalLimits | undefined;
      try {
        grant = advisor({
          maxEvents: this.maxJournalEvents,
          maxBytes: this.maxJournalBytes,
        });
      } catch {
        grant = undefined;
      }
      if (
        !grant ||
        !Number.isSafeInteger(grant.maxBytes) ||
        !Number.isSafeInteger(grant.maxEvents) ||
        grant.maxBytes <= this.maxJournalBytes ||
        grant.maxEvents < this.maxJournalEvents
      ) {
        break;
      }
      this.maxJournalBytes = grant.maxBytes;
      this.maxJournalEvents = grant.maxEvents;
      if (
        this.retainedTailCount(journal, grant.maxEvents, grant.maxBytes) >
        originalRetained
      ) {
        this.journalGrowthDeniedAt = undefined;
        return;
      }
    }
    this.maxJournalEvents = originalEvents;
    this.maxJournalBytes = originalBytes;
    this.journalGrowthDeniedAt = now;
  }

  /** Entries of the newest-first tail the eviction loop would retain. （指定の上限で削除ループを回した場合に、新しい方から何エントリが残るか） */
  private retainedTailCount(
    journal: LiveJournalState,
    maxEvents: number,
    maxBytes: number,
  ): number {
    let count = 0;
    let bytes = 0;
    for (let i = journal.entries.length - 1; i >= 0; i--) {
      const entryBytes = journal.entryBytes[i] ?? 0;
      if (count + 1 > maxEvents) break;
      // Mirror the eviction loop: a single entry is always kept, even one
      // that alone exceeds the byte cap.
      // 削除ループを写す: 単独でバイト上限を超えるエントリであっても、1 エントリは常に残す。
      if (count >= 1 && bytes + entryBytes > maxBytes) break;
      count += 1;
      bytes += entryBytes;
    }
    return count;
  }

  // 【補足】session_update を種別ごとに作業スロットへ振り分ける:
  // - agent_message_chunk / agent_thought_chunk: テキスト/思考スロットにマージ。ただし個別メッセージ
  //   （qwenDiscreteMessage）や実行/フックのライフサイクル通知はマージせず misc として残す。
  // - tool_call / tool_call_update: toolCallId ごとのスロットにマージ（status/content を持たない
  //   ライフサイクル通知は misc）。新しいツールが始まったら、その親のテキスト索引を消して区切る。
  // - available_commands_update / current_mode_update: latestWins で最新だけ残す。
  // - その他: misc。
  private classifySessionUpdate(event: BridgeEvent): void {
    const data = event.data as SessionUpdateData | undefined;
    const updateType = data?.update?.sessionUpdate;

    if (!updateType) {
      this.slots.push({ kind: 'misc', event });
      return;
    }

    switch (updateType) {
      case 'agent_message_chunk': {
        const meta = data?.update?._meta as Record<string, unknown> | undefined;
        if (
          hasDiscreteMessageMeta(data?.update?._meta) ||
          meta?.['executionLifecycle'] !== undefined ||
          meta?.['hookLifecycle'] !== undefined
        ) {
          this.slots.push({ kind: 'misc', event });
          break;
        }
        this.mergeTextSlot('text', event, data);
        break;
      }
      case 'agent_thought_chunk': {
        if (hasDiscreteMessageMeta(data?.update?._meta)) {
          this.slots.push({ kind: 'misc', event });
          break;
        }
        this.mergeTextSlot('thought', event, data);
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const update = data?.update;
        const meta = update?.['_meta'] as Record<string, unknown> | undefined;
        if (
          meta?.['toolLifecycle'] !== undefined &&
          update?.['status'] === undefined &&
          update?.['content'] === undefined
        ) {
          this.slots.push({ kind: 'misc', event });
          break;
        }
        const toolCallId = data?.update?.toolCallId;
        if (!toolCallId) {
          this.slots.push({ kind: 'misc', event });
          break;
        }
        const existingIdx = this.toolSlotIndex.get(toolCallId);
        if (existingIdx !== undefined) {
          const slot = this.slots[existingIdx] as Extract<
            CompactedSlot,
            { kind: 'tool' }
          >;
          slot.event = mergeToolCallEvent(slot.event, event);
        } else {
          const normalizedEvent = normalizeToolCallType(event);
          this.toolSlotIndex.set(toolCallId, this.slots.length);
          this.slots.push({
            kind: 'tool',
            toolCallId,
            event: normalizedEvent,
          });
          // Evict text/thought index entries for this tool's parent so
          // subsequent chunks from the same subagent create new slots,
          // preserving text segmentation around tool-call boundaries.
          // このツールの親に対応するテキスト/思考の索引エントリを削除し、同じサブエージェントからの
          // 後続チャンクが新しいスロットを作るようにする。これでツール呼び出しの境界の前後で
          // テキストの区切りが保たれる。
          const toolParent = extractParentToolCallIdFromMeta(
            data?.update?._meta,
          );
          if (toolParent) {
            this.textSlotIndex.text.delete(toolParent);
            this.textSlotIndex.thought.delete(toolParent);
          }
        }
        break;
      }
      default: {
        if (LATEST_WINS_UPDATES.has(updateType)) {
          const existingIdx = this.slots.findIndex(
            (s) => s.kind === 'latestWins' && s.key === updateType,
          );
          if (existingIdx !== -1) {
            (
              this.slots[existingIdx] as Extract<
                CompactedSlot,
                { kind: 'latestWins' }
              >
            ).event = event;
          } else {
            this.slots.push({ kind: 'latestWins', key: updateType, event });
          }
        } else {
          this.slots.push({ kind: 'misc', event });
        }
        break;
      }
    }
  }

  // 【補足】テキスト/思考チャンクをスロットにマージする。サブエージェント経由（parentToolCallId あり）と
  // トップレベルで扱いを分ける。マージ時は chunks に追記し、最新の id・メタ情報・帰属情報で更新する。
  private mergeTextSlot(
    kind: 'text' | 'thought',
    event: BridgeEvent,
    data: SessionUpdateData | undefined,
  ): void {
    const text = data?.update?.content?.text ?? '';
    const meta = data?.update?._meta;
    const parentToolCallId = extractParentToolCallIdFromMeta(meta);
    const sourceRecordIds = extractSourceRecordIdsFromMeta(meta);

    if (parentToolCallId != null) {
      // Subagent path: merge by (kind, parentToolCallId) regardless of
      // position. Parallel subagents interleave chunks; the index lets
      // us reassemble each subagent's stream without garbling.
      // サブエージェント経路: 位置に関係なく (kind, parentToolCallId) でマージする。並列の
      // サブエージェントはチャンクが交互に混ざるので、索引を使って各サブエージェントのストリームを
      // 混線させずに組み立て直す。
      const entries = this.textSlotIndex[kind].get(parentToolCallId) ?? [];
      const existingIdx = entries.find((entry) =>
        stringArraysEqual(entry.sourceRecordIds, sourceRecordIds),
      )?.index;
      if (existingIdx !== undefined) {
        const slot = this.slots[existingIdx] as Extract<
          CompactedSlot,
          { kind: 'text' | 'thought' }
        >;
        slot.chunks.push(text);
        if (event.id !== undefined) slot.lastEventId = event.id;
        slot.lastMeta = mergeTranscriptUpdateMeta(slot.lastMeta, meta);
        slot.lastEnvelopeMeta = event._meta ?? slot.lastEnvelopeMeta;
        slot.lastTurn = captureTurnFields(event, slot.lastTurn);
        slot.lastSessionId = captureSessionId(event) ?? slot.lastSessionId;
      } else {
        entries.push({ sourceRecordIds, index: this.slots.length });
        this.textSlotIndex[kind].set(parentToolCallId, entries);
        this.slots.push({
          kind,
          parentToolCallId,
          chunks: [text],
          sourceRecordIds,
          lastEventId: event.id ?? 0,
          lastMeta: meta,
          lastEnvelopeMeta: event._meta,
          lastTurn: captureTurnFields(event),
          lastSessionId: captureSessionId(event),
        });
      }
    } else {
      // Top-level path: merge only consecutive same-kind chunks that
      // also have no parentToolCallId. Preserves text segmentation
      // around tool calls and between slash-command output and model replies.
      // トップレベル経路: 同じ種類で parentToolCallId も無い「連続した」チャンクだけをマージする。
      // これでツール呼び出しの前後や、スラッシュコマンドの出力とモデルの返答の間で、テキストの
      // 区切りが保たれる。
      const lastSlot = this.slots[this.slots.length - 1];
      if (
        lastSlot &&
        lastSlot.kind === kind &&
        lastSlot.parentToolCallId == null &&
        stringArraysEqual(lastSlot.sourceRecordIds, sourceRecordIds) &&
        (kind !== 'text' ||
          hasSlashCommandSource(lastSlot.lastMeta) ===
            hasSlashCommandSource(meta))
      ) {
        lastSlot.chunks.push(text);
        if (event.id !== undefined) lastSlot.lastEventId = event.id;
        lastSlot.lastMeta = mergeTranscriptUpdateMeta(lastSlot.lastMeta, meta);
        lastSlot.lastEnvelopeMeta = event._meta ?? lastSlot.lastEnvelopeMeta;
        lastSlot.lastTurn = captureTurnFields(event, lastSlot.lastTurn);
        lastSlot.lastSessionId =
          captureSessionId(event) ?? lastSlot.lastSessionId;
      } else {
        this.slots.push({
          kind,
          parentToolCallId: undefined,
          chunks: [text],
          sourceRecordIds,
          lastEventId: event.id ?? 0,
          lastMeta: meta,
          lastEnvelopeMeta: event._meta,
          lastTurn: captureTurnFields(event),
          lastSessionId: captureSessionId(event),
        });
      }
    }
  }

  // 【補足】現在のターンを畳み込む: スロット順にイベントを生成し（テキスト/思考は連結した 1 イベント、
  // それ以外は保持していたイベント）、最後に境界イベントを付けて 1 セグメント（1 ターン）として
  // リプレイウィンドウに追加する。その後ジャーナルと作業スロットをリセットする。
  private compactCurrentTurn(boundaryEvent: BridgeEvent): void {
    const compacted: BridgeEvent[] = [];

    for (const slot of this.slots) {
      switch (slot.kind) {
        case 'text':
        case 'thought':
          compacted.push(
            makeMergedSessionUpdateEvent(
              slot.kind === 'text'
                ? 'agent_message_chunk'
                : 'agent_thought_chunk',
              slot.chunks.join(''),
              slot.lastEventId,
              slot.lastMeta,
              slot.lastEnvelopeMeta,
              slot.lastTurn,
              slot.lastSessionId,
            ),
          );
          break;
        case 'tool':
        case 'misc':
        case 'latestWins':
          compacted.push(slot.event);
          break;
        default:
          break;
      }
    }

    compacted.push(boundaryEvent);
    this.addReplaySegment(compacted, 1);
    this.resetJournal();
    this.slots = [];
    this.toolSlotIndex.clear();
    this.clearTextSlotIndex();
  }

  private recordLastEventId(event: BridgeEvent): void {
    if (event.id !== undefined) {
      this.lastEventId = event.id;
    }
  }

  private resetJournal(): void {
    this.fullJournal = createLiveJournalState();
    this.summaryJournal = createLiveJournalState();
    // Grown caps intentionally persist across turn boundaries — they are
    // session ceilings, not per-turn state. A refusal, however, belonged
    // to the finished turn's pressure; a new turn gets a fresh ask.
    // 成長した上限は意図的にターン境界をまたいで維持する — それはターンごとの状態ではなく
    // セッションの上限だからである。一方、拒否は終わったターンの圧力に属するものなので、新しい
    // ターンでは改めて問い合わせる。
    this.journalGrowthDeniedAt = undefined;
  }

  // 【補足】イベント群を 1 セグメントとしてリプレイウィンドウに追加し、バイト上限を適用する。
  private addReplaySegment(events: BridgeEvent[], turnCount: number): void {
    if (events.length === 0) return;
    const bytes = events.reduce(
      // Live events passed the publish-time serializability gate, but the
      // seed paths (persisted transcripts) bypass it — log a diagnostic
      // and count 0 so a single unserializable record can't wedge the
      // replay-window accounting.
      // ライブのイベントは publish 時のシリアライズ可能性チェックを通過しているが、seed 経路
      // （永続化されたトランスクリプト）はそれを迂回する — 診断ログを出して 0 として数え、
      // シリアライズできないレコード 1 件でリプレイウィンドウの集計が詰まらないようにする。
      (sum, event) => {
        const size = serializedBridgeEventByteLength(event);
        if (size === undefined) {
          logEventSizingFailed(event.type);
          return sum;
        }
        return sum + size;
      },
      0,
    );
    this.replaySegments.push({ events: events.slice(), bytes, turnCount });
    this.replayBytes += bytes;
    this.enforceReplayWindow();
  }

  // 【補足】リプレイウィンドウをバイト上限内に収める。手順:
  // 1. 最新セグメントより前の MCP App の HTML を軽量なフォールバックに置き換えて縮める。
  // 2. それでも超過なら、最新の 1 セグメントを残して古いセグメントから捨てる（統計を加算）。
  // 3. 最新セグメントの HTML も必要なら縮める。
  // 4. 何か捨てたら、ページングの目印を固定し、配列を必要に応じて詰め、診断を通知する。
  private enforceReplayWindow(): void {
    this.degradeReplayAppHtml(this.replaySegments.length - 1);
    let droppedSegmentCount = 0;
    let droppedBytes = 0;
    let droppedEvents = 0;
    let droppedTurns = 0;
    let lastDroppedRecordId: string | undefined;

    while (
      this.replayBytes > this.maxReplayBytes &&
      this.activeReplaySegmentCount() > 1
    ) {
      const dropped = this.replaySegments[this.replaySegmentStart]!;
      this.replaySegmentStart += 1;
      droppedSegmentCount += 1;
      droppedBytes += dropped.bytes;
      droppedEvents += dropped.events.length;
      droppedTurns += dropped.turnCount;
      this.replayBytes -= dropped.bytes;
      this.truncatedEvents += dropped.events.length;
      this.truncatedTurns += dropped.turnCount;
      const droppedRecordId = lastRecordIdIn(dropped.events);
      if (droppedRecordId !== undefined) {
        lastDroppedRecordId = droppedRecordId;
      }
    }

    this.degradeReplayAppHtml(this.replaySegments.length);

    if (droppedSegmentCount > 0) {
      // Freeze the pagination anchor at the first eviction so later
      // ingests don't move it. Prefer the FIRST retained recordId — the
      // eviction boundary itself — so `beforeRecordId` fetches exactly
      // the dropped records with no overlap against the retained window.
      // Only when the retained window carries no recordId at all (the
      // live-journal-overflow fallback this anchor exists for) fall back
      // to the last dropped recordId, which still reaches the older
      // history without touching the recordId-less retained window.
      // Using the pre-scanned `activeRecordId` (last recordId across ALL
      // seed events) here was wrong: when a retained segment carried it,
      // the anchor sat inside the retained window and `beforeRecordId`
      // re-fetched records the client already displays, duplicating
      // transcript blocks (prepend has no dedup).
      //
      // 日本語
      // ページングの目印を最初の削除時点で固定し、後の取り込みで動かないようにする。保持された
      // 「最初の」recordId — 削除の境界そのもの — を優先し、`beforeRecordId` が捨てられたレコードだけを
      // 保持ウィンドウと重複なく取得できるようにする。保持ウィンドウに recordId がまったく無い場合
      // （この目印が存在する理由である、ライブジャーナルあふれのフォールバック）に限り、捨てられた
      // 最後の recordId にフォールバックする。それでも recordId の無い保持ウィンドウに触れずに
      // 古い履歴に到達できる。ここで事前走査した `activeRecordId`（seed の全イベントを通じた最後の
      // recordId）を使うのは誤りだった: 保持セグメントがそれを含む場合、目印が保持ウィンドウの
      // 内側に置かれ、`beforeRecordId` がクライアントが既に表示しているレコードを再取得し、
      // トランスクリプトのブロックが重複していた（先頭への追加は重複排除しない）。
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子（初回の値を固定する）。
      this.replayAnchorRecordId ??=
        this.firstRetainedReplayRecordId() ?? lastDroppedRecordId;
      this.compactReplaySegmentQueueIfNeeded();
      this.notifyReplayWindowEviction({
        droppedBytes,
        droppedEvents,
        droppedSegments: droppedSegmentCount,
        droppedTurns,
        maxBytes: this.maxReplayBytes,
        retainedBytes: this.replayBytes,
        retainedEvents: this.flattenReplaySegments().length,
      });
    }
  }

  // 【補足】保持中のセグメントを古い順に見て、最初に recordId を持つセグメントの（その中で最後の）recordId を返す。
  private firstRetainedReplayRecordId(): string | undefined {
    for (let i = this.replaySegmentStart; i < this.replaySegments.length; i++) {
      const recordId = lastRecordIdIn(this.replaySegments[i]!.events);
      if (recordId !== undefined) return recordId;
    }
    return undefined;
  }

  // 【補足】保持中のセグメントのイベントを 1 本の配列に平坦化する。
  private flattenReplaySegments(): BridgeEvent[] {
    return this.replaySegments
      .slice(this.replaySegmentStart)
      .flatMap((segment) => segment.events);
  }

  /**
   * Blank retained MCP App `html` oldest-first while the window is over
   * budget, before whole segments are evicted. One ceiling-size App
   * document overflows the default window on its own (JSON escaping
   * expands html up to ~6x), so without this degrade the oversized
   * segment crowds out every older turn and is then itself evicted by
   * the next one — a reconnecting client could not replay the App at
   * all. The renderer falls back to `fallbackText`; the full document
   * remains in the persisted transcript. The newest segment is degraded
   * only if eviction of older segments cannot make it fit. Segment events are
   * replaced with copies: the live ring keeps the original frame for
   * `Last-Event-ID` resume.
   *
   * 日本語
   * ウィンドウが予算超過の間、セグメントを丸ごと捨てる前に、保持している MCP App の `html` を
   * 古い順に空にする。上限サイズの App ドキュメント 1 つだけで既定のウィンドウをあふれさせる
   * （JSON エスケープで html は最大約 6 倍に膨らむ）ので、この格下げが無いと、巨大なセグメントが
   * それより古いすべてのターンを押し出し、次のターンで自分自身も捨てられる — 再接続した
   * クライアントは App をまったくリプレイできなくなる。レンダラーは `fallbackText` に
   * フォールバックし、完全なドキュメントは永続化されたトランスクリプトに残る。最新のセグメントは、
   * 古いセグメントを捨てても収まらない場合にのみ格下げされる。セグメントのイベントはコピーで
   * 置き換える: ライブのリングバッファは `Last-Event-ID` での再開のために元のフレームを保持する。
   * 【補足】end は処理対象セグメントの終端（この位置は含まない）。
   */
  private degradeReplayAppHtml(end: number): void {
    for (
      let i = this.replaySegmentStart;
      i < end && this.replayBytes > this.maxReplayBytes;
      i++
    ) {
      const segment = this.replaySegments[i]!;
      for (
        let j = 0;
        j < segment.events.length && this.replayBytes > this.maxReplayBytes;
        j++
      ) {
        const event = segment.events[j]!;
        const degraded = mcpAppTextFallback(event);
        if (degraded === undefined) continue;
        const originalBytes = serializedBridgeEventByteLength(event);
        const degradedBytes = serializedBridgeEventByteLength(degraded);
        if (originalBytes === undefined || degradedBytes === undefined)
          continue;
        segment.events[j] = degraded;
        segment.bytes += degradedBytes - originalBytes;
        this.replayBytes += degradedBytes - originalBytes;
      }
    }
  }

  private activeReplaySegmentCount(): number {
    return this.replaySegments.length - this.replaySegmentStart;
  }

  // 【補足】論理削除済みの先頭要素が閾値以上溜まったら、配列から物理的に取り除く。
  private compactReplaySegmentQueueIfNeeded(): void {
    if (this.replaySegmentStart < REPLAY_SEGMENT_COMPACT_THRESHOLD) return;
    this.replaySegments.splice(0, this.replaySegmentStart);
    this.replaySegmentStart = 0;
  }

  private notifyReplayWindowEviction(eviction: ReplayWindowEviction): void {
    try {
      this.onReplayWindowEviction?.(eviction);
    } catch {
      // Best-effort diagnostic; eviction accounting must not break replay.
      // ベストエフォートの診断。削除の集計がリプレイを壊してはならない。
    }
  }

  // 【補足】リプレイウィンドウの一部を捨てたことをクライアントに知らせる合成イベントを作る。
  // id を持たない（合成イベント）。fullTranscriptAvailable: true は「完全な履歴は別途取得できる」の意。
  private makeHistoryTruncatedEvent(retainedEvents: number): BridgeEvent {
    return {
      v: EVENT_SCHEMA_VERSION,
      type: 'history_truncated',
      data: {
        reason: 'replay_window_exceeded',
        truncatedEvents: this.truncatedEvents,
        retainedEvents,
        maxBytes: this.maxReplayBytes,
        ...(this.truncatedTurns > 0
          ? { truncatedTurns: this.truncatedTurns }
          : {}),
        // Pagination anchor for clients whose retained window lost every
        // turn-boundary event (e.g. live-journal truncation during one
        // long in-flight turn). Uses the eviction-time anchor, not
        // `activeRecordId`, so a post-seed `ingest()` can't push it past
        // records the client already displays. Undefined when no recordId
        // was observed before the first eviction — the field is
        // intentionally omitted in that case so old clients continue to
        // validate the marker shape.
        //
        // 日本語
        // 保持ウィンドウからターン境界のイベントをすべて失ったクライアント（例: 1 つの長い実行中
        // ターンの間のライブジャーナルの切り詰め）向けのページングの目印。`activeRecordId` ではなく
        // 削除時点で固定した目印を使うので、seed 後の `ingest()` がクライアントの表示済みレコードより
        // 先へ目印を押し出すことはない。最初の削除より前に recordId を観測していなければ undefined —
        // その場合、古いクライアントが引き続きマーカーの形を検証できるよう、フィールドを意図的に省く。
        ...(this.replayAnchorRecordId !== undefined
          ? { recordId: this.replayAnchorRecordId }
          : {}),
        fullTranscriptAvailable: true,
      },
    };
  }

  private resetReplayWindow(): void {
    this.replaySegments = [];
    this.replaySegmentStart = 0;
    this.replayBytes = 0;
    this.truncatedEvents = 0;
    this.truncatedTurns = 0;
    this.replayAnchorRecordId = undefined;
  }

  private clearTextSlotIndex(): void {
    this.textSlotIndex.text.clear();
    this.textSlotIndex.thought.clear();
  }
}

// 【補足】ジャーナルのエントリがテキストセグメントかどうかの型ガード（firstEvent の有無で判定）。
function isLiveJournalTextSegment(
  entry: BridgeEvent | LiveJournalTextSegment,
): entry is LiveJournalTextSegment {
  return 'firstEvent' in entry;
}

// 【補足】イベントがライブジャーナルでまとめてよいテキスト/思考チャンクなら、マージ判定に必要な
// 属性を取り出して返す。想定外のキーや未知のメタ情報を持つ場合は undefined（＝まとめずに生のまま残す）。
function liveJournalTextChunk(event: BridgeEvent):
  | {
      sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk';
      text: string;
      sourceRecordIds?: readonly string[];
      parentToolCallId?: string;
      backgroundTurnIdentity?: string;
    }
  | undefined {
  if (event.type !== 'session_update') return undefined;
  const data = event.data as SessionUpdateData | undefined;
  const sessionUpdate = data?.update?.sessionUpdate;
  if (
    sessionUpdate !== 'agent_message_chunk' &&
    sessionUpdate !== 'agent_thought_chunk'
  ) {
    return undefined;
  }
  if (!hasOnlyModeledChunkKeys(data)) {
    return undefined;
  }
  if (
    hasDiscreteMessageMeta(data?.update?._meta) ||
    hasUnmodeledTextMeta(data?.update?._meta)
  ) {
    return undefined;
  }
  const content = data?.update?.content;
  if (content?.type !== 'text' || typeof content.text !== 'string') {
    return undefined;
  }
  return {
    sessionUpdate,
    text: content.text,
    sourceRecordIds: extractSourceRecordIdsFromMeta(data?.update?._meta),
    parentToolCallId: extractParentToolCallIdFromMeta(data?.update?._meta),
    backgroundTurnIdentity: extractBackgroundTurnIdentityFromMeta(
      data?.update?._meta,
    ),
  };
}

// `mergeLiveJournalTextEvent` rebuilds a merged entry by spread-merging
// the segment's first and last source events, so only chunks whose data,
// update, and content carry exactly the modeled keys can join a segment —
// extra data/update keys would leak into the merged aggregate, and extra
// content keys (ACP TextContent `annotations` / `_meta`) would be dropped
// by the `{ type, text }` content rebuild, so such chunks stay raw entries.
//
// 日本語
// `mergeLiveJournalTextEvent` はセグメントの最初と最後の元イベントをスプレッドでマージして
// エントリを再構築するので、data・update・content が想定したキーだけを持つチャンクしか
// セグメントに参加できない — data/update に余分なキーがあればマージ結果に漏れ出し、content に
// 余分なキー（ACP の TextContent の `annotations` / `_meta`）があれば `{ type, text }` での
// content 再構築で落ちてしまうため、そうしたチャンクは生のエントリのまま残す。
function hasOnlyModeledChunkKeys(data: SessionUpdateData | undefined): boolean {
  if (!data || !data.update) return false;
  const content: unknown = data.update.content;
  return (
    Object.keys(data).every((key) => key === 'sessionId' || key === 'update') &&
    Object.keys(data.update).every(
      (key) => key === 'sessionUpdate' || key === 'content' || key === '_meta',
    ) &&
    (content === undefined ||
      (typeof content === 'object' &&
        content !== null &&
        Object.keys(content).every((key) => key === 'type' || key === 'text')))
  );
}

// 【補足】テキストセグメントを 1 イベントに戻す。最初と最後のイベントをスプレッド構文
// （`...obj`、後のものが優先）で浅くマージし、content だけ連結したテキストに差し替える。
function mergeLiveJournalTextEvent(
  existing: BridgeEvent,
  incoming: BridgeEvent,
  chunks: readonly string[],
): BridgeEvent {
  const existingData = existing.data as SessionUpdateData;
  const incomingData = incoming.data as SessionUpdateData;
  return {
    ...existing,
    ...incoming,
    data: {
      ...existingData,
      ...incomingData,
      update: {
        ...existingData.update,
        ...incomingData.update,
        content: { type: 'text', text: chunks.join('') },
      },
    },
  };
}

// 【補足】畳み込み時に、テキスト/思考スロットから連結済みの session_update イベントを生成する。
// eventId が 0（不明）なら id は付けない。
function makeMergedSessionUpdateEvent(
  sessionUpdate: string,
  text: string,
  eventId: number,
  meta: unknown,
  envelopeMeta: Record<string, unknown> | undefined,
  turn?: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>,
  sessionId?: string,
): BridgeEvent {
  return {
    id: eventId || undefined,
    v: EVENT_SCHEMA_VERSION,
    type: 'session_update',
    // Re-stamp prompt/originator attribution captured from the source
    // chunks — clients rebuilding state from a compacted snapshot need
    // them for prompt correlation and originator filtering. Present only
    // when the source events carried them ("present only if set" style).
    // 元のチャンクから取得した prompt/originator の帰属情報を付け直す — 圧縮済みスナップショットから
    // 状態を再構築するクライアントは、プロンプトの対応付けと発信元でのフィルタリングにそれを必要と
    // する。元のイベントが持っていた場合だけ付ける（「設定されている場合のみ存在」スタイル）。
    ...(turn?.promptId !== undefined ? { promptId: turn.promptId } : {}),
    ...(turn?.originatorClientId !== undefined
      ? { originatorClientId: turn.originatorClientId }
      : {}),
    ...(envelopeMeta !== undefined ? { _meta: envelopeMeta } : {}),
    data: {
      ...(sessionId !== undefined ? { sessionId } : {}),
      update: {
        sessionUpdate,
        content: { type: 'text', text },
        ...(meta != null ? { _meta: meta } : {}),
      },
    },
  };
}

/**
 * Field-level merge of `promptId`/`originatorClientId` from an incoming
 * event with an earlier capture. Each field falls back independently so a
 * chunk carrying only one field does not silently drop the other from the
 * previous capture (mirrors the tool_call path's per-field `??` merge).
 *
 * 日本語
 * 新しいイベントの `promptId`/`originatorClientId` を、以前に取得した値とフィールド単位で
 * マージする。各フィールドが独立にフォールバックするので、片方のフィールドしか持たない
 * チャンクが、以前に取得したもう片方を黙って落とすことはない（tool_call 経路の、フィールド
 * ごとの `??` マージと同じ）。
 * 【補足】`??` は左辺が null/undefined のときだけ右辺を使う（`||` と違い 0 や '' は保持する）。
 */
function captureTurnFields(
  event: BridgeEvent,
  previous?: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>,
): Pick<BridgeEvent, 'promptId' | 'originatorClientId'> | undefined {
  const promptId = event.promptId ?? previous?.promptId;
  const originatorClientId =
    event.originatorClientId ?? previous?.originatorClientId;
  if (promptId === undefined && originatorClientId === undefined) {
    return undefined;
  }
  return {
    ...(promptId !== undefined ? { promptId } : {}),
    ...(originatorClientId !== undefined ? { originatorClientId } : {}),
  };
}

/** `data.sessionId` of an event when present and a string. （イベントの `data.sessionId` が存在し文字列ならそれを返す） */
function captureSessionId(event: BridgeEvent): string | undefined {
  const sessionId = (event.data as { sessionId?: unknown } | undefined)
    ?.sessionId;
  return typeof sessionId === 'string' ? sessionId : undefined;
}

// 【補足】ツールスロットの最初のイベントが tool_call_update だった場合、種別を tool_call に
// 揃えた新しいイベントを返す（クライアントがリプレイ時に「ツール開始」として扱えるようにするため）。
function normalizeToolCallType(event: BridgeEvent): BridgeEvent {
  const data = event.data as SessionUpdateData | undefined;
  if (data?.update?.sessionUpdate === 'tool_call_update') {
    return {
      ...event,
      data: {
        ...data,
        update: { ...data.update, sessionUpdate: 'tool_call' },
      },
    };
  }
  return event;
}

// 【補足】_meta.parentToolCallId（サブエージェントの出力なら親ツール呼び出しの ID）を取り出す。空文字は無視。
function extractParentToolCallIdFromMeta(meta: unknown): string | undefined {
  if (typeof meta === 'object' && meta !== null) {
    const val = (meta as Record<string, unknown>)['parentToolCallId'];
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  }
  return undefined;
}

// 【補足】_meta.backgroundTurn（バックグラウンド通知ターンの識別情報）を検証し、比較用に
// JSON 文字列化して返す（オブジェクト同士の等価比較を文字列比較で済ませるため）。
function extractBackgroundTurnIdentityFromMeta(
  meta: unknown,
): string | undefined {
  if (typeof meta !== 'object' || meta === null) return undefined;
  const backgroundTurn = parseBackgroundNotificationTurn(
    (meta as Record<string, unknown>)['backgroundTurn'],
  );
  return backgroundTurn ? JSON.stringify(backgroundTurn) : undefined;
}

// 【補足】_meta.qwenTranscript.sourceRecordIds（このチャンクの元になったトランスクリプトの
// レコード ID 群）を、文字列だけに絞り重複を除いて返す。空なら undefined。
function extractSourceRecordIdsFromMeta(
  meta: unknown,
): readonly string[] | undefined {
  if (typeof meta !== 'object' || meta === null) return undefined;
  const transcript = (meta as Record<string, unknown>)['qwenTranscript'];
  if (typeof transcript !== 'object' || transcript === null) return undefined;
  const ids = (transcript as Record<string, unknown>)['sourceRecordIds'];
  if (!Array.isArray(ids)) return undefined;
  const normalized = [
    ...new Set(ids.filter((id): id is string => typeof id === 'string')),
  ];
  return normalized.length > 0 ? normalized : undefined;
}

// 【補足】2 つの文字列配列（undefined 可）が要素ごとに等しいかを判定する。
function stringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

// 【補足】_meta.qwenDiscreteMessage === true（他とマージしてはいけない独立メッセージ）かを判定する。
function hasDiscreteMessageMeta(meta: unknown): boolean {
  return (
    typeof meta === 'object' &&
    meta !== null &&
    (meta as Record<string, unknown>)['qwenDiscreteMessage'] === true
  );
}

// 【補足】スラッシュコマンドの出力（_meta.source === 'slash_command'）かを判定する。
function hasSlashCommandSource(meta: unknown): boolean {
  return (
    typeof meta === 'object' &&
    meta !== null &&
    (meta as Record<string, unknown>)['source'] === 'slash_command'
  );
}

// 【補足】イベントの封筒（envelope）側の _meta がタイムスタンプ類だけ（または無し）かを判定する。
// それ以外の情報があるチャンクは、マージすると情報が失われるのでまとめない。
function hasOnlyTimestampEnvelopeMeta(meta: unknown): boolean {
  if (meta === undefined) return true;
  if (typeof meta !== 'object' || meta === null) return false;
  return Object.keys(meta).every(
    (key) => key === 'timestamp' || key === 'serverTimestamp',
  );
}

// 【補足】update._meta に「マージ処理が想定していないキー/値」が含まれるかを判定する（true なら
// ライブジャーナルでまとめない）。許可リスト方式: timestamp 類、parentToolCallId、subagentType、
// agent、backgroundTurn、qwenTranscript（sourceRecordIds / planToolCallId のみ）以外は未知扱い。
function hasUnmodeledTextMeta(meta: unknown): boolean {
  if (meta === undefined) return false;
  if (typeof meta !== 'object' || meta === null) return true;
  const record = meta as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === 'timestamp' || key === 'serverTimestamp') {
      continue;
    }
    if (key === 'parentToolCallId') {
      // Empty strings model "no parent": extractParentToolCallIdFromMeta
      // ignores them, so both replay surfaces agree the chunk is top-level.
      // 空文字列は「親なし」を表す: extractParentToolCallIdFromMeta はそれを無視するので、
      // 両方のリプレイ面（畳み込みとライブジャーナル）でそのチャンクがトップレベルだと一致する。
      if (typeof value !== 'string') return true;
      continue;
    }
    if (key === 'subagentType') {
      // Display label SubAgentTracker pairs with parentToolCallId. The
      // completed-turn path merges by parentToolCallId alone and lets the
      // latest meta carry the label, so the live view must match instead
      // of splitting on it.
      // SubAgentTracker が parentToolCallId と組にする表示用ラベル。完了ターンの経路は
      // parentToolCallId だけでマージし、最新のメタ情報にラベルを持たせるので、ライブ表示も
      // これで分割せずに合わせなければならない。
      if (typeof value !== 'string') return true;
      continue;
    }
    if (key === 'agent') {
      // Identity stamp SubAgentTracker pairs with the same two keys. Merging
      // never reads it, so an unenrolled key would split every streamed
      // subagent delta in the live view only.
      // SubAgentTracker が同じ 2 つのキーと組にする識別スタンプ。マージ処理はこれを読まないので、
      // 許可リストに登録しないと、ライブ表示でだけストリーミングされたサブエージェントの差分が
      // すべて分割されてしまう。
      if (typeof value !== 'object' || value === null) return true;
      continue;
    }
    if (key === 'backgroundTurn') {
      const backgroundTurn = parseBackgroundNotificationTurn(value);
      if (
        backgroundTurn === undefined ||
        Object.keys(value as Record<string, unknown>).some(
          (key) => !Object.hasOwn(backgroundTurn, key),
        )
      )
        return true;
      continue;
    }
    if (key === 'qwenTranscript') {
      if (typeof value !== 'object' || value === null) return true;
      const transcript = value as Record<string, unknown>;
      for (const [field, fieldValue] of Object.entries(transcript)) {
        if (field === 'sourceRecordIds') {
          if (
            !Array.isArray(fieldValue) ||
            fieldValue.some((id) => typeof id !== 'string')
          ) {
            return true;
          }
          continue;
        }
        if (field === 'planToolCallId') {
          if (typeof fieldValue !== 'string') return true;
          continue;
        }
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

// 【補足】同じ toolCallId の既存イベントに新しい更新をマージする。update のフィールドは
// null/undefined 以外の新しい値で上書きし（部分更新を想定）、_meta の sourceRecordIds は和集合にする。
// id・帰属情報は新しい方を優先し、種別は常に tool_call にする。
function mergeToolCallEvent(
  existing: BridgeEvent,
  incoming: BridgeEvent,
): BridgeEvent {
  const existingData = existing.data as SessionUpdateData | undefined;
  const incomingData = incoming.data as SessionUpdateData | undefined;
  const existingUpdate = existingData?.update ?? {};
  const incomingUpdate = incomingData?.update ?? {};

  const merged: Record<string, unknown> = { ...existingUpdate };
  for (const [key, value] of Object.entries(incomingUpdate)) {
    if (value !== undefined && value !== null) {
      merged[key] = value;
    }
  }
  const updateMeta = mergeTranscriptUpdateMeta(
    existingUpdate['_meta'],
    incomingUpdate['_meta'],
  );
  if (updateMeta !== undefined) merged['_meta'] = updateMeta;
  // Always use 'tool_call' as the compacted type
  // 圧縮後の種別は常に 'tool_call' にする
  merged['sessionUpdate'] = 'tool_call';
  const mergedMeta =
    existing._meta || incoming._meta
      ? { ...(existing._meta ?? {}), ...(incoming._meta ?? {}) }
      : undefined;
  // Latest-wins attribution, mirroring `id`: the folded tool_call keeps
  // the most recent prompt/originator stamp so resync consumers can still
  // correlate it to its turn ("present only if set" style).
  // `id` と同じく最新優先の帰属情報: 畳み込んだ tool_call は最新の prompt/originator のスタンプを
  // 保持するので、再同期する消費者も引き続きそれをターンに対応付けられる（「設定されている場合
  // のみ存在」スタイル）。
  const promptId = incoming.promptId ?? existing.promptId;
  const originatorClientId =
    incoming.originatorClientId ?? existing.originatorClientId;

  return {
    id: incoming.id ?? existing.id,
    v: EVENT_SCHEMA_VERSION,
    type: 'session_update',
    ...(promptId !== undefined ? { promptId } : {}),
    ...(originatorClientId !== undefined ? { originatorClientId } : {}),
    ...(mergedMeta ? { _meta: mergedMeta } : {}),
    data: {
      ...existingData,
      ...incomingData,
      update: merged,
    },
  };
}

// 【補足】update._meta 同士をマージする。基本は新しい方で上書きするが、qwenTranscript は中身を
// マージし、sourceRecordIds は両方の和集合（重複除去）にする（どのレコード由来かを失わないため）。
function mergeTranscriptUpdateMeta(
  existing: unknown,
  incoming: unknown,
): unknown {
  const existingRecord =
    typeof existing === 'object' && existing !== null
      ? (existing as Record<string, unknown>)
      : undefined;
  const incomingRecord =
    typeof incoming === 'object' && incoming !== null
      ? (incoming as Record<string, unknown>)
      : undefined;
  if (!existingRecord && !incomingRecord) return undefined;
  const sourceRecordIds = [
    ...new Set([
      ...(extractSourceRecordIdsFromMeta(existingRecord) ?? []),
      ...(extractSourceRecordIdsFromMeta(incomingRecord) ?? []),
    ]),
  ];
  const existingTranscript = extractTranscriptMeta(existingRecord);
  const incomingTranscript = extractTranscriptMeta(incomingRecord);
  return {
    ...(existingRecord ?? {}),
    ...(incomingRecord ?? {}),
    ...(existingTranscript || incomingTranscript || sourceRecordIds.length > 0
      ? {
          qwenTranscript: {
            ...(existingTranscript ?? {}),
            ...(incomingTranscript ?? {}),
            ...(sourceRecordIds.length > 0 ? { sourceRecordIds } : {}),
          },
        }
      : {}),
  };
}

// 【補足】_meta.qwenTranscript がオブジェクトならそれを返す。
function extractTranscriptMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const transcript = meta?.['qwenTranscript'];
  return typeof transcript === 'object' && transcript !== null
    ? (transcript as Record<string, unknown>)
    : undefined;
}
