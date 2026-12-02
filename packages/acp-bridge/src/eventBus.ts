/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Event-bus for the daemon's per-session NDJSON stream.
 *
 * Design notes (from the threat-model):
 *   - Each event carries a monotonic `id` (per session) so the SSE
 *     `Last-Event-ID` reconnect protocol can pick up where the client left
 *     off. Backed by a bounded ring of recent events for replay.
 *   - Subscribers use bounded async queues. A slow subscriber that blows
 *     past its queue limit is sent a final `client_evicted` event and
 *     closed; this keeps a stuck client from holding the daemon hostage
 *     (per the resource-exhaustion entry in the threat-model summary).
 *   - The bus is push-based; consumers iterate the returned AsyncIterable.
 *     Aborting the supplied AbortSignal closes the iterator promptly.
 *
 * 日本語
 * デーモンのセッションごとの NDJSON ストリーム用のイベントバス。
 *
 * 設計メモ（脅威モデルより）:
 *   - 各イベントは（セッション単位で）単調増加する `id` を持つ。これにより SSE の
 *     `Last-Event-ID` 再接続プロトコルで、クライアントが中断した位置から再開できる。再送（replay）
 *     用に、直近のイベントを保持する容量制限付きのリングバッファを持つ。
 *   - 購読者（subscriber）は容量制限付きの非同期キューを使う。キュー上限を超えた遅い購読者には
 *     最後の `client_evicted` イベントを送ってから閉じる。これにより、詰まったクライアントが
 *     デーモンを人質に取る（リソースを占有し続ける）ことを防ぐ（脅威モデル要約のリソース枯渇の項目）。
 *   - バスはプッシュ型で、利用者は返された AsyncIterable を反復する。渡した AbortSignal を
 *     中断すると、イテレーターは速やかに閉じる。
 *
 * 【補足】このファイルの役割と全体像:
 * - 生成: session-control-plane.ts の createSessionEventBus() がセッションごとに
 *   `new EventBus(ringSize, maxSubscribers, compactionEngine, opts)` を作る
 *   （サブエージェント用には packages/cli/src/serve/virtual-subagent-sessions.ts でも生成）。
 * - publish: ACP 子プロセスからの sessionUpdate や許可要求などをブリッジが publish() する。
 * - subscribe: packages/cli/src/serve/routes/sse-events.ts の SSE ルートが subscribe() し、
 *   `for await` で受け取ったイベントを HTTP クライアントへ流す。
 * - 保持の 2 系統: (1) 再接続用のリング `ring`（件数・バイト上限付き）、(2) 圧縮エンジン
 *   （compactionEngine.ts）による、セッション読み込み（loadSession）用の再送ウィンドウ。
 * - 合成フレーム（`client_evicted` / `slow_client_warning` / `state_resync_required` /
 *   `replay_complete`）は id を持たず、通番を消費しない。
 */

import { randomUUID } from 'node:crypto';
import { summarizeReplayEvent } from './replay-summary.js';
import {
  isAvailableCommandsEvent,
  omitAvailableSkillDetails,
} from './available-commands-retention.js';

export { omitAvailableSkillDetails } from './available-commands-retention.js';

// 【補足】圧縮エンジンから取得する再送用スナップショット。compactedTurns は完了済みターンを
// 圧縮したもの、liveJournal は進行中ターンのイベント、lastEventId はスナップショット時点の最新 id。
export interface SessionReplaySnapshot {
  compactedTurns: BridgeEvent[];
  liveJournal: BridgeEvent[];
  lastEventId: number;
  /** Publish-time summary/unverified-seed boundary; absent on summary reads. （publish 時点での要約/未検証シードの境界 id。summary モードで読んだ場合は存在しない） */
  replayProjectionWatermark?: number;
  /**
   * Present (and `true`) once publication retention or compaction failed
   * for this bus. The snapshot may be
   * silently missing events from that point on; consumers should
   * prefer a full transcript reload over trusting it.
   *
   * 日本語
   * このバスで公開時の保持（publication retention）または圧縮が失敗した時点以降、`true` として
   * 存在する。その時点からスナップショットはイベントを黙って欠落している可能性があるので、利用者は
   * それを信用するより、完全なトランスクリプトの再読み込みを優先すべきである。
   * 【補足】型が `true`（リテラル型）なので、値は true か「プロパティ無し」のどちらかしか取らない。
   */
  degraded?: true;
}

// 【補足】'full' = 全イベントをそのまま、'summary' = 要約したイベントだけ（replay-summary.ts）。
export type LiveReplayMode = 'full' | 'summary';

// 【補足】EventBus が委譲する「圧縮エンジン」の契約。実装は compactionEngine.ts の
// TurnBoundaryCompactionEngine（ターン境界ごとにイベントを畳み込む）。
export interface CompactionEngine {
  /**
   * `byteLength` is the serialized size the bus already computed for the
   * event (publish's eager sizing gate) so implementations that track
   * byte budgets don't have to re-stringify. Optional — seeding paths
   * and older callers may omit it and implementations self-compute.
   *
   * 日本語
   * `byteLength` は、バスがそのイベントについて既に計算したシリアライズ後のサイズ（publish の
   * 先行サイズ計測ゲート）なので、バイト予算を追跡する実装は再度 stringify しなくて済む。
   * 省略可能 — シード経路や古い呼び出し元は省略することがあり、その場合は実装が自分で計算する。
   */
  ingest(event: BridgeEvent, byteLength?: number): void;
  seedReplayEvents(events: BridgeEvent[]): void;
  snapshot(liveReplayMode?: LiveReplayMode): SessionReplaySnapshot;
  /**
   * In-flight journal only — events ingested since the last turn
   * boundary — without flattening the compacted replay window. Optional:
   * consumers fall back to `snapshot()` semantics when absent.
   *
   * 日本語
   * 進行中のジャーナルのみ — 直前のターン境界以降に取り込まれたイベント — を、圧縮済みの再送
   * ウィンドウを平坦化せずに返す。省略可能: 無い場合、利用者は `snapshot()` の意味論に
   * フォールバックする。
   * 【補足】メソッド名の後の `?` はオプショナルメソッド（実装しなくてもよい）。
   */
  liveJournalSnapshot?(liveReplayMode?: LiveReplayMode): BridgeEvent[];
  close(): void;
  /**
   * Current live-journal caps — may exceed the configured baseline when
   * adaptive growth raised them mid-turn. Optional: engines without a
   * journal concept simply omit it.
   *
   * 日本語
   * 現在のライブジャーナルの上限 — 適応的拡張（journalGrowthPolicy.ts）がターン途中で引き上げた
   * 場合は、設定された基準値を超えることがある。省略可能: ジャーナルの概念を持たないエンジンは
   * 単に実装しない。
   */
  journalLimits?(): { maxEvents: number; maxBytes: number };
}

// 【補足】`as const` により型が number ではなくリテラル型 `1` になる（BridgeEvent.v の型に使う）。
export const EVENT_SCHEMA_VERSION = 1 as const;

/** A single frame published on the bus. （バスに公開される 1 フレーム） */
export interface BridgeEvent {
  /**
   * Monotonic per-session id, starting at 1. Absent on synthetic
   * terminal frames (e.g. `client_evicted`) so they don't burn a slot
   * in the sequence other subscribers observe — the gap would be
   * visible on the live stream and the resume ring wouldn't have the
   * skipped id either, silently breaking contiguity.
   *
   * 日本語
   * セッション単位で単調増加する id で、1 から始まる。合成された終端フレーム（例: `client_evicted`）
   * には存在しない。そうしないと、他の購読者が観測する通番の枠を消費してしまう — その欠番は
   * ライブストリーム上で見えてしまい、再開用リングにも飛ばした id は無いので、連続性が黙って壊れる。
   */
  id?: number;
  /** Schema version; bumped on breaking frame changes. （スキーマのバージョン。フレームに互換性のない変更があると上げる） */
  v: typeof EVENT_SCHEMA_VERSION;
  /** Frame type: `session_update`, `client_evicted`, or daemon-pushed events. （フレーム種別: `session_update`、`client_evicted`、またはデーモンが送るイベント） */
  type: string;
  /** Frame payload — opaque JSON. （フレームの中身 — バスは解釈しない JSON） */
  data: unknown;
  /**
   * Identifier of the admitted prompt that produced this event, when the
   * event belongs to a specific turn.
   *
   * 日本語
   * イベントが特定のターンに属する場合、そのイベントを生んだ受け付け済みプロンプトの識別子。
   */
  promptId?: string;
  /**
   * Envelope metadata shared by SSE and load/replay responses.
   *
   * 日本語
   * SSE と load/replay 応答で共有されるエンベロープ（外枠）のメタデータ。
   * 【補足】publish() が `serverTimestamp`（サーバー側の時刻）を必ず付与する。
   */
  _meta?: Record<string, unknown>;
  /**
   * Identifier of the client that triggered the event, when known. Used by
   * fan-out consumers to suppress echoes of their own actions.
   *
   * 日本語
   * 判明している場合、そのイベントを引き起こしたクライアントの識別子。ファンアウト先の利用者が、
   * 自分自身の操作のエコー（こだま）を抑制するために使う。
   */
  originatorClientId?: string;
}

// 【補足】subscribe() のオプション。SSE ルートが HTTP の `Last-Event-ID` ヘッダー等から組み立てる。
export interface SubscribeOptions {
  /**
   * Resume from after this event id. Events with `id <= lastEventId` are
   * skipped (already delivered); newer events still buffered in the ring
   * are replayed before live events flow.
   *
   * 日本語
   * この id の後から再開する。`id <= lastEventId` のイベントは（配信済みとして）スキップされ、
   * リングにまだ残っているより新しいイベントは、ライブイベントが流れる前に再送される。
   */
  lastEventId?: number;
  /**
   * Bus epoch token the consumer's `lastEventId` was minted under. When
   * provided and it doesn't match this bus's `epoch`, the cursor belongs
   * to a dead epoch (daemon restart rebuilt the bus) and a full resync is
   * forced regardless of the numeric heuristic below.
   *
   * 日本語
   * 利用者の `lastEventId` が発行されたときのバスのエポック（epoch）トークン。指定されていて
   * このバスの `epoch` と一致しない場合、そのカーソルは死んだエポックのもの（デーモン再起動で
   * バスが作り直された）であり、下記の数値による推定に関係なく完全な再同期が強制される。
   */
  epoch?: string;
  /** Aborts the subscription cleanly. （購読をきれいに中断する） */
  signal?: AbortSignal;
  /**
   * Per-subscriber backlog cap. When exceeded the subscriber is evicted
   * with a final `client_evicted` event. Defaults to 256.
   *
   * 日本語
   * 購読者ごとの滞留（backlog）上限。超えると、最後の `client_evicted` イベントとともに
   * その購読者は追い出される。既定値は 256。
   */
  maxQueued?: number;
  /**
   * Receives low-frequency, per-subscriber queue diagnostics. Return `true`
   * after emitting the human-facing diagnostic; `false` (or a throw) keeps the
   * EventBus legacy stderr fallback.
   *
   * 日本語
   * 頻度の低い、購読者ごとのキュー診断情報を受け取る。人間向けの診断を出力したら `true` を返す。
   * `false`（または例外）なら EventBus の従来の stderr 出力にフォールバックする。
   */
  onSubscriberDiagnostic?: (
    diagnostic: EventBusSubscriberDiagnostic,
  ) => boolean;
}

// 【補足】`slow_client_warning` フレーム/診断の中身（キュー長・バイト数・閾値の種類など）。
export interface EventBusSlowClientWarningData {
  queueSize: number;
  maxQueued: number;
  lastEventId: number;
  queuedBytes: number;
  maxQueuedBytes: number;
  threshold: QueueWarningThreshold;
  triggerEventType: string;
  triggerEventBytes: number;
}

// 【補足】`client_evicted` フレーム/診断の中身。reason は件数超過か、バイト数超過か。
export interface EventBusClientEvictedData {
  reason: 'queue_overflow' | 'queue_bytes_overflow';
  droppedAfter: number;
  queueSize: number;
  maxQueued: number;
  queuedBytes: number;
  maxQueuedBytes: number;
  eventBytes?: number;
  triggerEventType: string;
  triggerEventBytes: number;
}

export type EventBusSubscriberDiagnostic =
  | {
      type: 'slow_client_warning';
      data: EventBusSlowClientWarningData;
    }
  | {
      type: 'client_evicted';
      data: EventBusClientEvictedData;
    };

// 【補足】EventBus のコンストラクター第 4 引数。各値は下の normalize* 関数で検証・既定値補完される。
export interface EventBusOptions {
  maxRingBytes?: number;
  maxQueuedBytes?: number;
  /**
   * Total serialized-byte budget for the `Last-Event-ID` replay burst a
   * single `subscribe()` may force-push (DAEMON-011). Replay frames bypass
   * the per-subscriber live caps by design (dropping them would break the
   * resume contract), so without this bound a reconnect against a large
   * ring materializes the whole backlog into the queue at once — up to
   * `maxSubscribers` times under concurrent reconnects. When the budget
   * runs out mid-replay the remaining frames are dropped and the consumer
   * gets a `state_resync_required` (`reason: 'replay_budget_exceeded'`)
   * telling it to recover via `loadSession`. NOT named `maxReplayBytes`:
   * that name is taken by the compaction engine's compacted-window budget
   * and both appear in the same `createSessionEventBus` construction.
   *
   * 日本語
   * 1 回の `subscribe()` が強制投入（force-push）できる `Last-Event-ID` 再送バーストの、
   * シリアライズ後バイト数の合計予算（DAEMON-011）。再送フレームは設計上、購読者ごとのライブ上限を
   * 迂回する（捨てると再開の契約が壊れるため）。そのためこの上限が無いと、大きなリングに対する
   * 再接続が滞留分全体を一度にキューへ実体化してしまう — 同時再接続下では最大 `maxSubscribers`
   * 倍にもなる。再送の途中で予算が尽きると、残りのフレームは捨てられ、利用者は
   * `state_resync_required`（`reason: 'replay_budget_exceeded'`）を受け取り、`loadSession` で回復する
   * よう指示される。`maxReplayBytes` という名前にしないのは、その名前が圧縮エンジンの圧縮済み
   * ウィンドウ予算で既に使われており、両者が同じ `createSessionEventBus` の生成処理に現れるため。
   */
  replayBudgetBytes?: number;
  /**
   * Invoked once, on the FIRST compaction failure (`ingest` /
   * `seedReplayEvents` throw). The bus itself doesn't know its session,
   * so the creator injects context-aware diagnostics here. Subsequent
   * failures only keep the degraded flag set, silently.
   *
   * 日本語
   * 「最初の」圧縮失敗（`ingest` / `seedReplayEvents` が例外を投げた）のときに一度だけ呼ばれる。
   * バス自身は自分のセッションを知らないので、生成者がここに文脈付きの診断処理を注入する。
   * 2 回目以降の失敗は、劣化（degraded）フラグを立てたままにするだけで何も出力しない。
   */
  onCompactionError?: (err: unknown) => void;
}

// 【補足】既定の上限値群: 購読者キュー 256 件 / 2 MiB、再送予算 8 MiB、リング 8 MiB（最大 256 MiB）。
const DEFAULT_MAX_QUEUED = 256;
export const DEFAULT_MAX_QUEUED_BYTES = 2 * 1024 * 1024;
export const DEFAULT_REPLAY_BUDGET_BYTES = 4 * DEFAULT_MAX_QUEUED_BYTES;
export const DEFAULT_RING_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_RING_MAX_BYTES = 256 * 1024 * 1024;

// 【補足】`--event-ring-max-bytes` 等の設定値を検証する。packages/cli/src/commands/serve.ts、
// cli/src/serve/run-qwen-serve.ts、cli/src/serve/fast-path.ts からも呼ばれる。不正値は TypeError。
export function normalizeMaxRingBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RING_MAX_BYTES;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RING_MAX_BYTES) {
    throw new TypeError(
      `Invalid eventRingMaxBytes: ${value}. Must be a positive safe integer no larger than ${MAX_RING_MAX_BYTES}.`,
    );
  }
  return value;
}
/**
 * Default replay-ring depth per session. Sized for a 5-second
 * reconnect window over a chatty turn — a single long-running prompt
 * can emit hundreds of frames (test plan reports 13 for a short
 * turn, real workloads can be 10× that or more once tool-call /
 * thought streams pile up). 1000 was the original default and could
 * be exhausted by a moderate turn before the client reconnected.
 * 8000 is the current daemon design target; operators with very
 * long agentic turns can raise it via `qwen serve --event-ring-size <n>`.
 *
 * 日本語
 * セッションごとの再送リングの既定の深さ（件数）。おしゃべりな（イベントの多い）ターンに対する
 * 5 秒の再接続猶予を想定したサイズ — 1 つの長時間プロンプトは数百フレームを出しうる（テスト計画
 * では短いターンで 13 件だが、ツール呼び出しや思考（thought）ストリームが積み重なると実際の
 * ワークロードはその 10 倍以上になりうる）。1000 が当初の既定値だったが、クライアントが再接続する
 * 前に中程度のターンで使い切られることがあった。8000 が現在のデーモンの設計目標値で、非常に長い
 * エージェント的ターンを扱う運用者は `qwen serve --event-ring-size <n>` で引き上げられる。
 */
export const DEFAULT_RING_SIZE = 8_000;
/**
 * Fraction of the frame and byte caps at which a `slow_client_warning`
 * synthetic frame is force-pushed to the at-risk subscriber. The warning
 * fires ONCE per overflow episode (tracked via `sub.warned`); the queue
 * must drain below `WARN_RESET_RATIO` for both caps before another warning
 * can fire — small hysteresis prevents flap-near-threshold spam when a
 * subscriber oscillates around 75% full.
 *
 * 日本語
 * フレーム数とバイト数の上限に対し、この割合に達したら危険な購読者へ合成の `slow_client_warning`
 * フレームを強制投入する。警告は超過エピソードごとに「1 回だけ」発火する（`sub.warned` で追跡）。
 * 次の警告を出すには、両方の上限について `WARN_RESET_RATIO` 未満までキューが減る必要がある —
 * この小さなヒステリシスにより、購読者が 75% 付近を行き来するときの警告の連発を防ぐ。
 * 【補足】例: maxQueued=256 なら 192 件で警告、96 件以下に減ったら再警告可能になる。
 */
const WARN_THRESHOLD_RATIO = 0.75;
/** See `WARN_THRESHOLD_RATIO` doc. （`WARN_THRESHOLD_RATIO` の説明を参照。警告解除の閾値） */
const WARN_RESET_RATIO = 0.375;
/**
 * Per-bus subscriber cap. With per-subscriber `maxQueued` defaulting to
 * 256 frames, 64 concurrent subscribers caps the per-session subscriber
 * memory at ~64 × 256 = 16k queued frames (worst case). Keeps a single
 * session from being opened thousands of times by an attacker to amplify
 * each `publish()` (which is O(N) over subscribers) into a CPU/memory
 * DoS. Daemon's HTTP listener also wants `server.maxConnections`
 * configured at the listener level — see `run-qwen-serve.ts`.
 *
 * 日本語
 * バスごとの購読者数の上限。購読者ごとの `maxQueued` が既定 256 フレームなので、64 の同時購読者で
 * セッションごとの購読者メモリは最悪でも約 64 × 256 = 16k フレームに抑えられる。攻撃者が 1 つの
 * セッションを何千回も開き、各 `publish()`（購読者数に対して O(N)）を CPU/メモリの DoS に増幅
 * させることを防ぐ。デーモンの HTTP リスナー側でも `server.maxConnections` をリスナー単位で
 * 設定したい — `run-qwen-serve.ts` を参照。
 */
const DEFAULT_MAX_SUBSCRIBERS = 64;

// 【補足】既に `_meta.serverTimestamp` が有効な数値ならそれを使い、無ければ現在時刻を使う。
function getServerTimestamp(meta: Record<string, unknown> | undefined): number {
  const existing = meta?.['serverTimestamp'];
  return typeof existing === 'number' && Number.isFinite(existing)
    ? existing
    : Date.now();
}

function normalizeMaxQueuedBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_QUEUED_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('maxQueuedBytes must be a positive safe integer');
  }
  return value;
}

function normalizeReplayBudgetBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_REPLAY_BUDGET_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError('replayBudgetBytes must be a positive safe integer');
  }
  return value;
}

// 【補足】イベントを JSON 化したときの UTF-8 バイト数。JSON にできないイベントは undefined を返す。
// compactionEngine.ts からも使われる。
export function serializedBridgeEventByteLength(
  event: BridgeEvent,
): number | undefined {
  try {
    const serialized = JSON.stringify(event);
    // `undefined` (a bare non-JSON value) and throws (BigInt, circular
    // references) both mean the event cannot survive the SSE wire —
    // report that to the caller instead of pretending it weighs 0 bytes
    // (which let unserializable events bypass every byte cap and then
    // fail at send time — DAEMON-011).
    //
    // 日本語
    // `undefined`（JSON にならない素の値）と例外（BigInt、循環参照）は、どちらもそのイベントが
    // SSE の通信路を通れないことを意味する — 0 バイトであるかのように装うのではなく、呼び出し元に
    // そう報告する（以前は 0 バイト扱いだったため、シリアライズ不能なイベントがすべてのバイト上限を
    // すり抜け、送信時に失敗していた — DAEMON-011）。
    if (serialized === undefined) return undefined;
    return Buffer.byteLength(serialized, 'utf8');
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The over-budget degrade for an MCP App frame: blank the optional HTML,
 * keep the text result. `html: ''` is the renderer's degrade sentinel
 * (the App iframe mounts only when `html` is non-empty), so a frame whose
 * `fallbackText` is empty would degrade to zero renderable content —
 * those are left to the byte cap's eviction, which keeps the original
 * resumable from the replay ring. Matches both `tool_call_update` (live
 * delivery) and `tool_call` (the compacted replay window normalizes to
 * it) so the replay window can apply the same degrade.
 *
 * 日本語
 * 予算超過時の MCP App フレームの劣化（degrade）版を作る: 任意項目の HTML を空にし、テキストの結果を
 * 残す。`html: ''` はレンダラー側の劣化を示す番兵値（App の iframe は `html` が空でないときだけ
 * マウントされる）なので、`fallbackText` が空のフレームは描画できる内容がゼロになってしまう —
 * そうしたフレームはバイト上限による追い出しに任せ、元のフレームは再送リングから再開可能なまま
 * にする。`tool_call_update`（ライブ配信）と `tool_call`（圧縮済み再送ウィンドウはこれに正規化
 * される）の両方にマッチするので、再送ウィンドウでも同じ劣化を適用できる。
 * 【補足】劣化させられない場合は undefined を返す。スプレッド構文 `{ ...x, key: v }` で
 * 元オブジェクトを変更せずに、ネストした `rawOutput.html` だけを差し替えたコピーを作っている。
 */
export function mcpAppTextFallback(
  event: BridgeEvent,
): BridgeEvent | undefined {
  if (event.type !== 'session_update' || !isRecord(event.data))
    return undefined;
  const update = event.data['update'];
  if (
    !isRecord(update) ||
    (update['sessionUpdate'] !== 'tool_call_update' &&
      update['sessionUpdate'] !== 'tool_call')
  ) {
    return undefined;
  }
  const output = update['rawOutput'];
  if (
    !isRecord(output) ||
    output['type'] !== 'mcp_app' ||
    typeof output['html'] !== 'string' ||
    !output['html'] ||
    typeof output['fallbackText'] !== 'string' ||
    !output['fallbackText']
  ) {
    return undefined;
  }
  return {
    ...event,
    data: {
      ...event.data,
      update: { ...update, rawOutput: { ...output, html: '' } },
    },
  };
}

// 【補足】以下 3 つの log* 関数は stderr への診断出力。出力自体の失敗も握りつぶす（publish を
// 決して例外で失敗させないため）。
export function logEventSizingFailed(type: string): void {
  try {
    process.stderr.write(
      `qwen serve: EventBus event sizing failed ${JSON.stringify({ type })}\n`,
    );
  } catch {
    // Best-effort diagnostic; logging must not break publish()'s never-throws contract.
    // 日本語訳: ベストエフォートの診断。ログ出力が publish() の「決して例外を投げない」契約を壊してはならない。
  }
}

function logSubscriberEvicted(data: Record<string, unknown>): void {
  try {
    process.stderr.write(
      `qwen serve: EventBus subscriber evicted ${JSON.stringify(data)}\n`,
    );
  } catch {
    // Best-effort diagnostic; logging must not break publish()'s never-throws contract.
    // 日本語訳: ベストエフォートの診断。ログ出力が publish() の「決して例外を投げない」契約を壊してはならない。
  }
}

// 【補足】警告の原因: フレーム数 / バイト数 / 両方。
export type QueueWarningThreshold = 'frames' | 'bytes' | 'frames_and_bytes';

function logSlowClientWarning(data: Record<string, unknown>): void {
  try {
    process.stderr.write(
      `qwen serve: EventBus slow_client_warning ${JSON.stringify(data)}\n`,
    );
  } catch {
    // Best-effort diagnostic; logging must not break publish()'s never-throws contract.
    // 日本語訳: ベストエフォートの診断。ログ出力が publish() の「決して例外を投げない」契約を壊してはならない。
  }
}

// 【補足】バス内部で管理する購読者 1 件分の状態（外部には公開しない）。
interface InternalSub {
  queue: BoundedAsyncQueue<BridgeEvent>;
  evicted: boolean;
  /** Cap remembered per subscriber so the warning ratio + reset can be
   * checked without rummaging through the queue's private state.
   * 日本語訳: 警告の割合とリセットを、キューの private な状態を探らずに確認できるよう、
   * 購読者ごとに覚えておく上限値。 */
  maxQueued: number;
  /**
   * Pre-computed `WARN_THRESHOLD_RATIO * maxQueued` so `publish()`
   * does one integer compare per subscriber instead of a multiply +
   * compare. `publish()` is on the per-event hot path; per-sub
   * caching here collapses to a single field read in the steady
   * state (after the `!warned` short-circuit).
   *
   * 日本語
   * 事前計算した `WARN_THRESHOLD_RATIO * maxQueued`。`publish()` が購読者ごとに「乗算 + 比較」
   * ではなく整数比較 1 回で済むようにする。`publish()` はイベントごとのホットパスにあり、
   * 購読者単位でキャッシュすることで、定常状態（`!warned` の短絡評価の後）では
   * フィールドの読み取り 1 回にまで縮む。
   */
  warnThreshold: number;
  /** Pre-computed `WARN_RESET_RATIO * maxQueued` — see `warnThreshold`. （事前計算した警告解除の件数閾値） */
  warnResetThreshold: number;
  /** Serialized-byte backlog cap for live entries. （ライブ項目のシリアライズ後バイト数の滞留上限） */
  maxQueuedBytes: number;
  /** Pre-computed `WARN_THRESHOLD_RATIO * maxQueuedBytes`. （事前計算したバイト数の警告閾値） */
  warnBytesThreshold: number;
  /** Pre-computed `WARN_RESET_RATIO * maxQueuedBytes`. （事前計算したバイト数の警告解除閾値） */
  warnBytesResetThreshold: number;
  /**
   * True once `slow_client_warning` has been force-pushed to this
   * subscriber in the current overflow episode. Cleared when the queue
   * drains below `warnResetThreshold` (hysteresis), so a subscriber
   * that recovers and then lags again gets a fresh warning.
   *
   * 日本語
   * 現在の超過エピソードで、この購読者に `slow_client_warning` を強制投入済みなら true。
   * キューが `warnResetThreshold` 未満まで減ると（ヒステリシス）クリアされるので、回復した後に
   * 再び遅れた購読者には新しい警告が届く。
   */
  warned: boolean;
  onSubscriberDiagnostic?: (
    diagnostic: EventBusSubscriberDiagnostic,
  ) => boolean;
  /**
   * Note: cleanup hook for the eviction path (overflow → close queue
   * → remove from `subs`). Without this, the abort listener registered
   * in `subscribe()` would stay attached against the consumer's
   * AbortSignal — and the consumer is by definition stalled (that's
   * what caused the overflow), so `next()` / `return()` / consumer's
   * own abort never fire to detach it. Closures over the queue +
   * signal stay live until the AbortSignal itself goes out of scope.
   * The eviction path calls this to break that retention.
   *
   * 日本語
   * 注意: 追い出し経路（超過 → キューを閉じる → `subs` から削除）用の後始末フック。これが無いと、
   * `subscribe()` で登録した abort リスナーが利用者の AbortSignal に付いたままになる — そして
   * 利用者はそもそも停止している（それが超過の原因）ので、`next()` / `return()` / 利用者自身の
   * abort が発火して切り離されることもない。キューとシグナルを捕捉したクロージャーは、AbortSignal
   * 自体がスコープを外れるまで生き続ける。追い出し経路はこれを呼んでその保持を断ち切る。
   * 【補足】要するにメモリリーク対策。Java でいうリスナーの登録解除（removeListener）忘れの防止。
   */
  dispose: () => void;
}

// 【補足】購読者の診断コールバックを呼び、true を返したら「処理済み」。例外は未処理扱い（false）。
function subscriberDiagnosticHandled(
  sub: InternalSub,
  diagnostic: EventBusSubscriberDiagnostic,
): boolean {
  try {
    return sub.onSubscriberDiagnostic?.(diagnostic) === true;
  } catch {
    return false;
  }
}

/**
 * Thrown by `EventBus.subscribe()` when the per-bus subscriber cap
 * has been reached. The SSE route catches this and surfaces a
 * `stream_error` frame so rejected clients see a readable failure
 * rather than a silent empty stream.
 *
 * 日本語
 * バスごとの購読者上限に達したときに `EventBus.subscribe()` が投げる。SSE ルートはこれを捕まえて
 * `stream_error` フレームを出すので、拒否されたクライアントは何も流れない空のストリームではなく、
 * 読める形の失敗を目にする。
 */
export class SubscriberLimitExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`EventBus subscriber limit reached (${limit})`);
    this.name = 'SubscriberLimitExceededError';
    this.limit = limit;
  }
}

// FIXME(stage-1.5):
// `EventBus` is currently private to the SSE route handler. Stage 1.5
// should lift it to a top-level building block (likely
// `packages/event-bus`) so other agent-exposing surfaces
// (`channels/`, `dualOutput/`, `remoteInput/`, future TUI co-host
// and WebSocket transports) subscribe through the same bus instead
// of running parallel event streams. The `BridgeEvent` shape is
// already close to what's needed; what's missing is the bus being
// publicly addressable. Reference:
// https://github.com/QwenLM/qwen-code/pull/3889#issuecomment-4427773706
//
// 日本語
// FIXME(stage-1.5):
// `EventBus` は現在 SSE ルートハンドラー専用になっている。Stage 1.5 では、他のエージェント公開面
// （`channels/`、`dualOutput/`、`remoteInput/`、将来の TUI 共同ホストや WebSocket トランスポート）
// が並行したイベントストリームを走らせるのではなく同じバスを購読できるよう、これをトップレベルの
// 構成要素（おそらく `packages/event-bus`）に格上げすべきである。`BridgeEvent` の形は既に必要な
// ものに近く、足りないのはバスが外部から参照可能であることだけである。参考: 上記 URL。
// 【補足】クラスの概要: publish() でイベントに id を振ってリングと圧縮エンジンに保存し、全購読者の
// キューへ配る。subscribe() は（必要なら再送してから）ライブイベントを流す AsyncIterable を返す。
export class EventBus {
  private nextId = 1;
  /**
   * Identity token for this bus instance. Regenerated on every construction
   * (daemon restart / bus rebuild), never persisted — a cursor minted under
   * a different epoch is provably stale no matter its numeric value.
   *
   * 日本語
   * このバスインスタンスの識別トークン。生成のたび（デーモン再起動 / バス再構築）に作り直され、
   * 永続化されない — 異なるエポックで発行されたカーソルは、数値に関係なく古いと証明できる。
   */
  readonly epoch: string = randomUUID();
  // 【補足】圧縮エンジンが一度でも失敗したら true（スナップショットに degraded: true を付ける）。
  private compactionDegraded = false;
  private projectionWatermark = 0;
  private readonly onCompactionError?: (err: unknown) => void;
  // 【補足】再接続（Last-Event-ID）用のリングバッファ。古いものから shift() で捨てる。
  // ringEvicted* は統計用（追い出した件数・バイト数）。
  private readonly ring: Array<{ event: BridgeEvent; bytes: number }> = [];
  private ringBytes = 0;
  private ringEvictedEvents = 0;
  private ringEvictedBytes = 0;
  // 【補足】最新の「利用可能なコマンド一覧」イベントの完全版。リング等にはスキル詳細を省いた
  // 軽量版を入れ、読み出し時に restoreLatestCommandSnapshot() で完全版に差し戻す
  // （available-commands-retention.ts 参照）。
  private latestAvailableCommands?: { event: BridgeEvent; bytes: number };
  private readonly maxRingBytes: number;
  private readonly subs = new Set<InternalSub>();
  private readonly maxQueuedBytes: number;
  private readonly replayBudgetBytes: number;
  private closed = false;

  // 【補足】引数: ringSize = リングの最大件数、maxSubscribers = 購読者上限、
  // compactionEngine = 再送ウィンドウ用の圧縮エンジン（省略可）、opts = バイト上限等。
  constructor(
    private readonly ringSize: number = DEFAULT_RING_SIZE,
    private readonly maxSubscribers: number = DEFAULT_MAX_SUBSCRIBERS,
    private readonly compactionEngine?: CompactionEngine,
    opts: EventBusOptions = {},
  ) {
    this.maxRingBytes = normalizeMaxRingBytes(opts.maxRingBytes);
    this.maxQueuedBytes = normalizeMaxQueuedBytes(opts.maxQueuedBytes);
    this.replayBudgetBytes = normalizeReplayBudgetBytes(opts.replayBudgetBytes);
    this.onCompactionError = opts.onCompactionError;
  }

  // 【補足】loadSession 等で使う再送スナップショットを圧縮エンジンから取得する。
  // コマンド一覧イベントを完全版に戻し、劣化していれば degraded: true を付ける。
  // `true as const` は型をリテラル `true` に固定するため（SessionReplaySnapshot.degraded の型に合わせる）。
  snapshotReplay(
    liveReplayMode: LiveReplayMode = 'full',
  ): SessionReplaySnapshot | undefined {
    const snapshot = this.compactionEngine?.snapshot(liveReplayMode);
    if (!snapshot) return undefined;
    const result: SessionReplaySnapshot = {
      ...snapshot,
      compactedTurns: snapshot.compactedTurns.map((event) =>
        this.restoreLatestCommandSnapshot(event),
      ),
      liveJournal: snapshot.liveJournal.map((event) =>
        this.restoreLatestCommandSnapshot(event),
      ),
      ...(this.compactionDegraded ? { degraded: true as const } : {}),
    };
    if (liveReplayMode === 'full') {
      result.replayProjectionWatermark = this.projectionWatermark;
    } else {
      delete result.replayProjectionWatermark;
    }
    return result;
  }

  /**
   * Events ingested since the last turn boundary (the boundary itself is
   * folded into the replay window), without flattening that window.
   * Undefined when no compaction engine is wired or it exposes no journal
   * snapshot.
   *
   * 日本語
   * 直前のターン境界以降に取り込まれたイベント（境界自体は再送ウィンドウに畳み込まれる）を、
   * そのウィンドウを平坦化せずに返す。圧縮エンジンが接続されていないか、ジャーナルの
   * スナップショットを公開していない場合は undefined。
   * 【補足】`a?.b?.(x)` はオプショナルチェーン。a が無い、または b メソッドが無ければ
   * 例外にならず undefined を返す（Java なら null チェックを重ねる処理）。
   */
  liveJournalSnapshot(
    liveReplayMode: LiveReplayMode = 'full',
  ): BridgeEvent[] | undefined {
    return this.compactionEngine
      ?.liveJournalSnapshot?.(liveReplayMode)
      .map((event) => this.restoreLatestCommandSnapshot(event));
  }

  /**
   * The engine's current live-journal caps — may have grown past the
   * configured baseline under adaptive growth. Read by the bridge's
   * growth policy to account granted headroom across its live sessions
   * and by daemon status for the per-session effective limits.
   *
   * 日本語
   * エンジンの現在のライブジャーナル上限 — 適応的拡張のもとで設定された基準値を超えて
   * 拡張されていることがある。ブリッジの拡張ポリシーが、ライブセッション全体で付与した余裕を
   * 会計するために読み、デーモンのステータスがセッションごとの実効上限として読む。
   */
  journalLimits(): { maxEvents: number; maxBytes: number } | undefined {
    return this.compactionEngine?.journalLimits?.();
  }

  /** The byte half of `journalLimits()`; the growth-policy hot path. （`journalLimits()` のバイト側だけ。拡張ポリシーのホットパスで使う） */
  journalLimitBytes(): number | undefined {
    return this.journalLimits()?.maxBytes;
  }

  private markCompactionDegraded(err: unknown): void {
    if (this.compactionDegraded) return;
    this.compactionDegraded = true;
    try {
      this.onCompactionError?.(err);
    } catch {
      // Diagnostics callback must not break publish()'s never-throws
      // contract.
      // 日本語訳: 診断コールバックが publish() の「決して例外を投げない」契約を壊してはならない。
    }
  }

  /** Most recent id ever assigned by `publish`. 0 if no events published. （`publish` が最後に割り当てた id。まだ何も公開していなければ 0） */
  get lastEventId(): number {
    return this.nextId - 1;
  }

  /** Same-epoch source boundary, including filtering that did not assign an ID. （同一エポック内のソース境界。id を割り当てなかったフィルタリング分も含む） */
  get replayProjectionWatermark(): number {
    return this.projectionWatermark;
  }

  /** Snapshot of the live subscriber count. （現在の購読者数） */
  get subscriberCount(): number {
    return this.subs.size;
  }

  // 【補足】リングの保持状況（件数・バイト数・最古 id・追い出し統計）を返す。
  // session-control-plane.ts のデーモンステータス集計（セッションごとの情報）から呼ばれる。
  retentionSnapshot(): {
    ringCount: number;
    ringBytes: number;
    earliestEventId?: number;
    evictedEvents: number;
    evictedBytes: number;
    availableCommandsSnapshotBytes: number;
  } {
    return {
      ringCount: this.ring.length,
      ringBytes: this.retainedBytes(),
      ...(this.ring[0]?.event.id !== undefined
        ? { earliestEventId: this.ring[0].event.id }
        : {}),
      evictedEvents: this.ringEvictedEvents,
      evictedBytes: this.ringEvictedBytes,
      availableCommandsSnapshotBytes: this.latestAvailableCommands?.bytes ?? 0,
    };
  }

  private retainedBytes(): number {
    return this.ringBytes + (this.latestAvailableCommands?.bytes ?? 0);
  }

  private restoreLatestCommandSnapshot(event: BridgeEvent): BridgeEvent {
    const latest = this.latestAvailableCommands;
    return latest && latest.event.id === event.id ? latest.event : event;
  }

  private retainCommandSnapshot(event: BridgeEvent): BridgeEvent {
    const retained = omitAvailableSkillDetails(event);
    if (isAvailableCommandsEvent(event)) {
      this.latestAvailableCommands =
        retained === event
          ? undefined
          : { event, bytes: serializedBridgeEventByteLength(event) ?? 0 };
    }
    return retained;
  }

  private clearRetention(): void {
    this.ring.length = 0;
    this.ringBytes = 0;
    this.latestAvailableCommands = undefined;
  }

  // 【補足】再送用の保持（圧縮エンジンとリング）を空にする。id の通番はリセットしない。
  resetReplay(): void {
    this.compactionEngine?.seedReplayEvents([]);
    this.clearRetention();
  }

  // 【補足】セッション復元時などに、過去のイベント群へ新しい id を振って圧縮エンジンに投入する
  // （購読者には配信しない）。`Omit<BridgeEvent, 'id' | 'v'>` は id と v を除いた型
  // （呼び出し側は id/v を指定できず、バスが付与する）。
  seedReplayEvents(
    inputs: Array<Omit<BridgeEvent, 'id' | 'v'>>,
  ): BridgeEvent[] {
    if (this.closed) return [];
    if (inputs.length === 0) return [];

    const events: BridgeEvent[] = [];
    for (const input of inputs) {
      const existingMeta = input._meta;
      const event: BridgeEvent = {
        id: this.nextId++,
        v: EVENT_SCHEMA_VERSION,
        ...input,
        _meta: {
          ...(existingMeta ?? {}),
          serverTimestamp: getServerTimestamp(existingMeta),
        },
      };
      events.push(event);
    }
    // Seeds can copy projected cached replay and assign it newer IDs.
    // 日本語訳: シードは、投影（要約）済みのキャッシュされた再送をコピーして、より新しい id を振る
    // ことがある。
    this.projectionWatermark = this.lastEventId;
    this.clearRetention();
    try {
      const retainedEvents = events.map((event) =>
        this.retainCommandSnapshot(event),
      );
      this.compactionEngine?.seedReplayEvents(retainedEvents);
    } catch (err) {
      this.latestAvailableCommands = undefined;
      // CompactionEngine is best-effort; mirror publish()'s never-throws
      // contract for bulk replay seeding. Mark the snapshot degraded so
      // consumers stop trusting it silently (DAEMON-008).
      // 日本語訳: CompactionEngine はベストエフォート。一括の再送シードでも publish() の「決して
      // 例外を投げない」契約に合わせる。利用者が黙って信用し続けないよう、スナップショットを
      // 劣化扱いにする（DAEMON-008）。
      this.markCompactionDegraded(err);
    }

    // Seeded replay frames intentionally do not enter the reconnect ring. A
    // partially retained ring would no longer be a contiguous suffix of all ids
    // this bus produced, so clear it and let subscribe() surface resync for
    // stale cursors.
    // 日本語訳: シードした再送フレームは意図的に再接続用リングへ入れない。一部だけ保持したリングは、
    // このバスが生成した全 id の連続した末尾ではなくなるので、リングを空にし、古いカーソルに
    // 対しては subscribe() が再同期（resync）を通知するようにする。
    return events;
  }

  private eventDetailMode: LiveReplayMode = 'full';

  // 【補足】'summary' にすると、以降の publish() は要約できないイベントを捨て、要約版だけを流す。
  setEventDetailMode(mode: LiveReplayMode): void {
    this.eventDetailMode = mode;
  }

  /**
   * Publish an event to the bus. Returns the constructed `BridgeEvent`
   * (with `id` + `v` assigned) on success, or `undefined` when the bus
   * is closed, the event is unserializable, or summary mode filters it.
   * Filtering is a normal no-op; rejected events do not consume an ID.
   *
   * **Never throws** (never-throws contract). Closed-bus and unserializable
   * events are handled as return-undefined no-ops;
   * subscriber-enqueue failures are caught internally and
   * translated to per-subscriber eviction. Call sites can rely on
   * this — the historical `try { publish(...) } catch {}` blocks in
   * `httpAcpBridge.ts` are defense-in-depth, not load-bearing, and
   * may be removed in a future cleanup pass without changing
   * behavior. Don't add new try/catch wrappers around `publish()`.
   *
   * 日本語
   * イベントをバスに公開する。成功すると（`id` と `v` を割り当てた）`BridgeEvent` を返し、バスが
   * 閉じている、イベントがシリアライズ不能、または summary モードで除外された場合は `undefined` を
   * 返す。除外は通常の何もしない処理であり、拒否されたイベントは id を消費しない。
   *
   * **決して例外を投げない**（never-throws 契約）。閉じたバスとシリアライズ不能なイベントは
   * undefined を返す何もしない処理として扱い、購読者キューへの投入失敗は内部で捕捉して
   * 購読者ごとの追い出しに変換する。呼び出し側はこれに依存してよい — `httpAcpBridge.ts` に残る
   * 歴史的な `try { publish(...) } catch {}` ブロックは多層防御であって必須ではなく、将来の
   * 整理で挙動を変えずに削除してよい。`publish()` の周りに新しい try/catch を追加しないこと。
   *
   * 【補足】処理の流れ:
   * 1. id（仮）・v・serverTimestamp を付けたイベントを組み立てる（summary モードなら要約に変換）。
   * 2. JSON サイズを計測（シリアライズ不能なら拒否）。コマンド一覧は軽量版を保持用に作る。
   * 3. ここで初めて nextId を進め、リングと圧縮エンジンに保存。件数/バイト上限を超えた古い分を捨てる。
   * 4. 全購読者のキューへ push。溢れた購読者は client_evicted を送って追い出し、
   *    閾値を超えた購読者には slow_client_warning を 1 回送る。
   * 【補足】`httpAcpBridge.ts` は現存しないファイル名で、現在その処理は bridge.ts /
   * session-control-plane.ts などに分割されている。
   */
  publish(input: Omit<BridgeEvent, 'id' | 'v'>): BridgeEvent | undefined {
    // Publishing against a closed bus is a no-op rather than a throw.
    // The shutdown path closes per-session buses *before* awaiting
    // `channel.kill()`, which leaves a small window where the agent can
    // still emit a `sessionUpdate` notification or fire a
    // `requestPermission`. Throwing here would force every call site to
    // wrap publish in try/catch — and would corrupt state in
    // `BridgeClient.requestPermission`, where the daemon-wide pending
    // map mutation runs *before* the publish (see executor in
    // `httpAcpBridge.ts`). Returning undefined keeps callers
    // straightforward; nobody can observe a frame nobody can subscribe
    // to anyway.
    //
    // 日本語
    // 閉じたバスへの公開は例外ではなく何もしない処理にする。シャットダウン経路は `channel.kill()`
    // を await する「前に」セッションごとのバスを閉じるので、エージェントがまだ `sessionUpdate`
    // 通知を送ったり `requestPermission` を発火したりできる小さな隙間が残る。ここで例外を投げると
    // すべての呼び出し元が publish を try/catch で包む必要が生じ、さらに `BridgeClient.requestPermission`
    // の状態を壊してしまう（そこではデーモン全体の保留マップの変更が publish の「前に」行われる —
    // `httpAcpBridge.ts` の executor を参照）。undefined を返せば呼び出し元は素直なままでよい。
    // 誰も購読できないフレームは、どのみち誰にも観測されない。
    if (this.closed) return undefined;
    const existingMeta = input._meta;
    let event: BridgeEvent = {
      // Read WITHOUT incrementing: a rejected event must not burn an id —
      // other subscribers would see a sequence gap (3 → 5) that resume
      // logic misreads as ring eviction. `nextId` advances only after the
      // event has passed the serializability gate below.
      // 日本語訳: インクリメント「せずに」読む: 拒否されたイベントが id を消費してはならない —
      // さもないと他の購読者に通番の欠け（3 → 5）が見え、再開ロジックがリングからの追い出しと
      // 誤読する。`nextId` は、イベントが下のシリアライズ可能性ゲートを通過した後でのみ進める。
      id: this.nextId,
      v: EVENT_SCHEMA_VERSION,
      ...input,
      _meta: {
        ...(existingMeta ?? {}),
        serverTimestamp: getServerTimestamp(existingMeta),
      },
    };
    if (this.eventDetailMode === 'summary') {
      const projected = summarizeReplayEvent(event);
      if (!projected) {
        this.projectionWatermark = this.lastEventId;
        return undefined;
      }
      event = projected;
    }
    // Eager sizing doubles as the serializability gate (DAEMON-011): an
    // event JSON.stringify cannot represent would bypass every byte cap
    // at weight 0 and then fail at SSE send time anyway. Reject it here —
    // no ring entry, no compaction ingest, no fanout — so "in the ring"
    // implies "serializable" for the replay and journal byte accounting.
    // The SSE route stringifies every delivered frame regardless, so this
    // only moves that cost earlier (once per publish, memoized for all
    // subscribers).
    //
    // 日本語
    // 先行サイズ計測はシリアライズ可能性ゲートを兼ねる（DAEMON-011）: JSON.stringify で表現できない
    // イベントは重さ 0 としてすべてのバイト上限をすり抜け、結局 SSE 送信時に失敗する。ここで
    // 拒否する — リングにも入れず、圧縮エンジンにも取り込まず、ファンアウトもしない — ことで、
    // 「リングにある」ことが「シリアライズ可能である」ことを意味し、再送とジャーナルのバイト会計が
    // 成り立つ。SSE ルートはどのみち配信フレームをすべて stringify するので、これはそのコストを
    // 前倒しするだけである（publish ごとに 1 回、全購読者で使い回す）。
    const eventBytes = serializedBridgeEventByteLength(event);
    if (eventBytes === undefined) {
      logEventSizingFailed(event.type);
      this.markCompactionDegraded(new Error('Event serialization failed'));
      return undefined;
    }
    let retained: BridgeEvent;
    let retainedBytes: number | undefined;
    let commandSnapshot: boolean;
    try {
      retained = omitAvailableSkillDetails(event);
      commandSnapshot = isAvailableCommandsEvent(event);
      retainedBytes =
        retained === event
          ? eventBytes
          : serializedBridgeEventByteLength(retained);
    } catch (error) {
      logEventSizingFailed(event.type);
      this.markCompactionDegraded(error);
      return undefined;
    }
    if (retainedBytes === undefined) {
      logEventSizingFailed(event.type);
      this.markCompactionDegraded(
        new Error('Retained event serialization failed'),
      );
      return undefined;
    }
    if (commandSnapshot) {
      this.latestAvailableCommands =
        retained === event ? undefined : { event, bytes: eventBytes };
    }
    this.nextId += 1;
    if (this.eventDetailMode === 'summary') {
      this.projectionWatermark = this.lastEventId;
    }
    this.ring.push({ event: retained, bytes: retainedBytes });
    this.ringBytes += retainedBytes;
    try {
      this.compactionEngine?.ingest(retained, retainedBytes);
    } catch (err) {
      // CompactionEngine is best-effort; a throw must not break the
      // publish() never-throws contract (never-throws). Mark the snapshot
      // degraded so consumers stop trusting it silently (DAEMON-008).
      // 日本語訳: CompactionEngine はベストエフォート。例外が publish() の never-throws 契約を
      // 壊してはならない。利用者が黙って信用し続けないよう、スナップショットを劣化扱いにする
      // （DAEMON-008）。
      this.markCompactionDegraded(err);
    }
    // Eviction-by-shift is O(n) once the ring is full. At the current
    // default `ringSize=8000` (the target) the per-publish shift work
    // measures in low milliseconds on chatty sessions — still well
    // below per-frame latency budgets. A circular-buffer refactor
    // would push it to O(1) but adds index bookkeeping; deferred until
    // profiling actually flags it, or the operator bumps
    // `--event-ring-size` to an order of magnitude larger.
    //
    // 日本語
    // shift による追い出しは、リングが満杯になると O(n) になる。現在の既定値 `ringSize=8000`
    // （目標値）では、おしゃべりなセッションでも publish ごとの shift 処理は数ミリ秒程度と測定され、
    // フレームごとのレイテンシ予算を十分に下回る。循環バッファへのリファクタリングで O(1) にできるが、
    // インデックス管理が増えるので、プロファイリングで実際に問題になるか、運用者が
    // `--event-ring-size` を 1 桁大きくするまで先送りしている。
    // 【補足】`retainedBytes() > maxRingBytes && ring.length > 1` により、1 件だけならバイト上限を
    // 超えていても残す（最新イベントは必ず再送できるように）。
    while (
      this.ring.length > this.ringSize ||
      (this.retainedBytes() > this.maxRingBytes && this.ring.length > 1)
    ) {
      const dropped = this.ring.shift()!;
      this.ringBytes -= dropped.bytes;
      this.ringEvictedEvents += 1;
      this.ringEvictedBytes += dropped.bytes;
    }
    const getEventBytes = () => eventBytes;
    // Snapshot the subscribers so an in-loop `this.subs.delete(sub)`
    // (the new immediate-eviction cleanup below) doesn't mutate the
    // Set we're iterating.
    // 日本語訳: ループ内の `this.subs.delete(sub)`（下の即時追い出しの後始末）が、反復中の Set を
    // 変更しないよう、購読者のスナップショット（配列コピー）を取る。
    for (const sub of Array.from(this.subs)) {
      if (sub.evicted) continue;
      const pushResult = sub.queue.push(event, getEventBytes, () => {
        // Only queued subscribers lose optional HTML; direct delivery and
        // the replay ring retain the original App. Keep both queue caps.
        // 日本語訳: 任意の HTML を失うのはキューに溜まっている購読者だけで、直接配信と再送リングは
        // 元の App を保持する。キューの両方の上限（件数・バイト）は維持する。
        // 【補足】この関数はキューがバイト上限を超えそうなときだけ BoundedAsyncQueue.push() から呼ばれる。
        const fallback = mcpAppTextFallback(event);
        const bytes = fallback && serializedBridgeEventByteLength(fallback);
        return fallback && bytes !== undefined
          ? { value: fallback, bytes }
          : undefined;
      });
      if (!pushResult.ok) {
        sub.evicted = true;
        // Synthetic terminal frame: NO `id` field. Otherwise it would
        // burn a slot in the per-session monotonic sequence (`nextId++`)
        // visible to every OTHER subscriber as a gap (3 → 5, missing 4).
        // Healthy subscribers would see the gap on the live stream and
        // on `Last-Event-ID: 3` resume the ring has no record of 4
        // either — silently broken contiguity contradicts the
        // `BridgeEvent.id` doc-comment. Same pattern as `stream_error`
        // in server.ts; `formatSseFrame` omits the `id:` line when
        // `id` is absent.
        //
        // 日本語
        // 合成の終端フレーム: `id` フィールドは「無し」。さもないとセッションごとの単調増加の通番
        // （`nextId++`）の枠を消費し、「他の」すべての購読者に欠番（3 → 5、4 が無い）として見える。
        // 健全な購読者はライブストリーム上で欠番を目にし、`Last-Event-ID: 3` で再開してもリングに
        // 4 の記録は無い — 黙って連続性が壊れることは `BridgeEvent.id` の doc コメントと矛盾する。
        // server.ts の `stream_error` と同じパターンで、`formatSseFrame` は `id` が無ければ `id:`
        // 行を省略する。
        const evictionData = {
          reason: pushResult.reason,
          droppedAfter: event.id as number,
          queueSize: pushResult.liveSize,
          maxQueued: sub.maxQueued,
          queuedBytes: pushResult.liveBytes,
          maxQueuedBytes: sub.maxQueuedBytes,
          ...(pushResult.reason === 'queue_bytes_overflow'
            ? { eventBytes: pushResult.eventBytes }
            : {}),
        };
        const evictionDiagnostic: EventBusSubscriberDiagnostic = {
          type: 'client_evicted',
          data: {
            ...evictionData,
            triggerEventType: event.type,
            triggerEventBytes: eventBytes,
          },
        };
        if (!subscriberDiagnosticHandled(sub, evictionDiagnostic)) {
          logSubscriberEvicted(evictionData);
        }
        const evictionFrame: BridgeEvent = {
          v: EVENT_SCHEMA_VERSION,
          type: 'client_evicted',
          data: evictionData,
        };
        // Force-push the eviction frame; close immediately after so the
        // consumer iterator unwinds with a final synthetic event.
        // 日本語訳: 追い出しフレームを強制投入し、直後に閉じる。これで利用者のイテレーターは
        // 最後の合成イベントを受け取ってから終了する。
        sub.queue.forcePush(evictionFrame);
        sub.queue.close();
        // Note: dispose the subscription cleanly. `sub.dispose()`
        // both removes from `this.subs` AND detaches the
        // AbortSignal listener that `subscribe()` registered. Pre-
        // fix the eviction path only did `this.subs.delete(sub)`,
        // leaving the abort listener attached against the stalled
        // consumer's signal — the queue + sub closures were
        // retained until the AbortSignal itself went out of scope.
        // Under attack (thousands of stalled SSE clients) this
        // amplified into significant heap retention.
        //
        // 日本語
        // 注意: 購読をきれいに破棄する。`sub.dispose()` は `this.subs` からの削除と、`subscribe()`
        // が登録した AbortSignal リスナーの切り離しの両方を行う。修正前の追い出し経路は
        // `this.subs.delete(sub)` しかしておらず、停止した利用者のシグナルに abort リスナーが
        // 付いたままだった — キューと購読者のクロージャーは AbortSignal 自体がスコープを外れるまで
        // 保持されていた。攻撃下（何千もの停止した SSE クライアント）では、これが大きなヒープ保持に
        // 増幅されていた。
        sub.dispose();
        continue;
      }
      // Backpressure warning: synthetic `slow_client_warning` frame to
      // the at-risk subscriber when its live backlog crosses
      // `WARN_THRESHOLD_RATIO`. Fires ONCE per overflow episode (the
      // `warned` flag clears only after `WARN_RESET_RATIO` hysteresis
      // drain). Like `client_evicted` the frame carries no `id` — it
      // is private to this subscriber and must not burn a sequence
      // slot the replay ring would otherwise be missing for other
      // healthy subscribers. Force-push so the warning bypasses the
      // exact backlog cap that triggered it.
      //
      // Ordering: `forcePush` appends to the queue's back. Pushing to
      // the FRONT was considered to maximize lead-time, but (a) the
      // forward-position invariant in `BoundedAsyncQueue.next()`'s
      // `forcedInBuf` accounting is sized for "replay at front, live
      // at back" — mid-stream front-insertion would mis-count the
      // live backlog cap; and (b) when a consumer is actively
      // `await`ing `next()`, `forcePush`'s `resolvers.shift()`
      // shortcut delivers the warning immediately without ever
      // touching `buf`. The back-of-queue case only matters for
      // stalled consumers — and a stalled consumer can't drain
      // regardless of warning position, so the ordering is
      // informational by the time they finally pull it.
      //
      // The `warnThreshold` / `warnResetThreshold` are pre-computed
      // at `subscribe()` time so the per-publish hot path is one
      // integer compare per subscriber (after the `!warned`
      // short-circuit collapses warm-state checks to a single
      // boolean read).
      //
      // 日本語
      // 背圧（backpressure）警告: 危険な購読者のライブ滞留が `WARN_THRESHOLD_RATIO` を超えたら、
      // その購読者に合成の `slow_client_warning` フレームを送る。超過エピソードごとに「1 回」だけ
      // 発火する（`warned` フラグは `WARN_RESET_RATIO` のヒステリシスまで減ったときだけクリア）。
      // `client_evicted` と同様にこのフレームは `id` を持たない — この購読者専用であり、他の健全な
      // 購読者にとって再送リングに存在しない通番の枠を消費してはならない。警告を引き起こした
      // まさにその滞留上限を迂回できるよう、強制投入する。
      //
      // 順序: `forcePush` はキューの末尾に追加する。猶予時間を最大化するため「先頭」に入れることも
      // 検討したが、(a) `BoundedAsyncQueue.next()` の `forcedInBuf` 会計における前方位置の不変条件は
      // 「再送は先頭、ライブは末尾」を前提としており、ストリーム途中で先頭に挿入するとライブ滞留上限を
      // 数え間違える。(b) 利用者が `next()` を実際に `await` している場合、`forcePush` の
      // `resolvers.shift()` の近道で `buf` に触れずに警告が即座に届く。末尾に入るケースが問題になる
      // のは停止した利用者だけで、停止した利用者は警告の位置に関係なく消化できないので、最終的に
      // 受け取る頃には順序は参考情報にすぎない。
      //
      // `warnThreshold` / `warnResetThreshold` は `subscribe()` 時に事前計算しているので、publish
      // ごとのホットパスは購読者ごとに整数比較 1 回で済む（`!warned` の短絡評価により、温まった
      // 状態の確認は真偽値の読み取り 1 回に縮む）。
      // 【注意: 実装との差異】(a) で言及している `forcedInBuf` は現在の BoundedAsyncQueue には無く、
      // 各要素の `forced` タグと `liveCount` に置き換えられている（下の BoundedAsyncQueue の説明参照）。
      const liveSize = pushResult.liveSize;
      const liveBytes = pushResult.liveBytes;
      if (
        sub.warned &&
        liveSize <= sub.warnResetThreshold &&
        liveBytes <= sub.warnBytesResetThreshold
      ) {
        sub.warned = false;
      }
      const frameThresholdReached = liveSize >= sub.warnThreshold;
      const byteThresholdReached = liveBytes >= sub.warnBytesThreshold;
      if (!sub.warned && (frameThresholdReached || byteThresholdReached)) {
        sub.warned = true;
        const threshold: QueueWarningThreshold =
          frameThresholdReached && byteThresholdReached
            ? 'frames_and_bytes'
            : byteThresholdReached
              ? 'bytes'
              : 'frames';
        const warningData = {
          queueSize: liveSize,
          maxQueued: sub.maxQueued,
          // `event.id` is always defined here — the just-published
          // `event` is constructed at the top of `publish()` with
          // `id: this.nextId++`. No `??` fallback needed.
          // 日本語訳: ここでは `event.id` は常に定義されている — 公開したばかりの `event` は
          // `publish()` の冒頭で `id: this.nextId++` として組み立てられている。`??` による代替値は不要。
          // 【注意: 実装との差異】現在の実装は冒頭で `id: this.nextId`（インクリメントせずに読む）とし、
          // ゲート通過後に `this.nextId += 1` している。id が定義済みである点は変わらない。
          lastEventId: event.id as number,
          queuedBytes: liveBytes,
          maxQueuedBytes: sub.maxQueuedBytes,
          threshold,
        };
        const warningDiagnostic: EventBusSubscriberDiagnostic = {
          type: 'slow_client_warning',
          data: {
            ...warningData,
            triggerEventType: event.type,
            triggerEventBytes: eventBytes,
          },
        };
        if (!subscriberDiagnosticHandled(sub, warningDiagnostic)) {
          logSlowClientWarning(warningData);
        }
        const warningFrame: BridgeEvent = {
          v: EVENT_SCHEMA_VERSION,
          type: 'slow_client_warning',
          data: warningData,
        };
        sub.queue.forcePush(warningFrame);
      }
    }
    return event;
  }

  /**
   * Note: registration is synchronous — by the time `subscribe()` returns,
   * the subscriber is already attached and will receive any subsequent
   * `publish()` even if the consumer hasn't started iterating yet. (A
   * generator-style implementation would defer registration to the first
   * `next()` call, which races with publishes that happen before the
   * consumer's first await.)
   *
   * The returned iterator is NOT safe to drive from concurrent callers —
   * two simultaneous `.next()` calls would race for the same event from
   * the underlying queue. Daemon usage is sequential (`for await ... of`
   * inside the SSE route), so this is safe in production. Callers that
   * fan an iterator out to multiple consumers must serialize themselves.
   *
   * 日本語
   * 注意: 登録は同期的に行われる — `subscribe()` が戻った時点で購読者は既に接続されており、
   * 利用者がまだ反復を始めていなくても、その後のすべての `publish()` を受け取る（ジェネレーター
   * 形式の実装だと登録が最初の `next()` 呼び出しまで遅れ、利用者の最初の await より前に起きる
   * publish と競合してしまう）。
   *
   * 返されるイテレーターは並行する呼び出し元から駆動しても安全ではない — 2 つの `.next()` を同時に
   * 呼ぶと、下層のキューの同じイベントを奪い合う。デーモンでの使い方は逐次的（SSE ルート内の
   * `for await ... of`）なので、本番では安全である。1 つのイテレーターを複数の利用者に配る
   * 呼び出し元は、自分で直列化しなければならない。
   *
   * 【補足】処理の流れ:
   * 1. 購読者上限を確認し、BoundedAsyncQueue と InternalSub を作って登録する。
   * 2. `lastEventId` 指定時（再接続）は、必要に応じて `state_resync_required` を先頭に入れ、
   *    リングから続きを再送（予算超過なら打ち切って再同期を要求）し、最後に `replay_complete` を入れる。
   * 3. AbortSignal に後始末（onAbort）を登録し、キューを読む AsyncIterable を返す。
   */
  subscribe(opts: SubscribeOptions = {}): AsyncIterable<BridgeEvent> {
    if (this.closed) {
      return emptyAsyncIterable<BridgeEvent>();
    }
    // Per-bus subscriber cap: refuse rather than admit a subscriber
    // that would push us past the limit. An accepted-but-immediately-
    // evicted alternative would still pay the `BoundedAsyncQueue`
    // allocation + the per-publish iteration cost. Throw a typed
    // error so the SSE route can surface a `stream_error` frame to
    // the rejected client (rather than returning an empty iterable
    // that closes silently — that left oncall blind to "some
    // clients get events, some don't" under load).
    //
    // 日本語
    // バスごとの購読者上限: 上限を超えさせる購読者は受け入れずに拒否する。受け入れてすぐ追い出す
    // 方法でも `BoundedAsyncQueue` の確保と publish ごとの反復コストはかかってしまう。型付きの例外を
    // 投げ、SSE ルートが拒否されたクライアントに `stream_error` フレームを出せるようにする（黙って
    // 閉じる空の iterable を返すと、負荷時に「一部のクライアントにはイベントが届き、一部には届かない」
    // 状況を運用担当（oncall）が把握できなかった）。
    if (this.subs.size >= this.maxSubscribers) {
      throw new SubscriberLimitExceededError(this.maxSubscribers);
    }
    const maxQueued = opts.maxQueued ?? DEFAULT_MAX_QUEUED;
    const queue = new BoundedAsyncQueue<BridgeEvent>(
      maxQueued,
      this.maxQueuedBytes,
    );

    // `dispose` is assigned below (mutable so the closure can reference
    // `sub.dispose`); placeholder no-op covers the brief window between
    // `subs.add(sub)` and the real assignment so an absurdly fast
    // `publish() → forcePush → close → dispose()` race can't crash.
    // 日本語訳: `dispose` は下で代入する（クロージャーが `sub.dispose` を参照できるよう変更可能に
    // している）。`subs.add(sub)` から実際の代入までのわずかな隙間は、仮の何もしない関数で埋める。
    // これで極端に速い `publish() → forcePush → close → dispose()` の競合でもクラッシュしない。
    const sub: InternalSub = {
      queue,
      evicted: false,
      maxQueued,
      warnThreshold: WARN_THRESHOLD_RATIO * maxQueued,
      warnResetThreshold: WARN_RESET_RATIO * maxQueued,
      maxQueuedBytes: this.maxQueuedBytes,
      warnBytesThreshold: WARN_THRESHOLD_RATIO * this.maxQueuedBytes,
      warnBytesResetThreshold: WARN_RESET_RATIO * this.maxQueuedBytes,
      warned: false,
      onSubscriberDiagnostic: opts.onSubscriberDiagnostic,
      dispose: () => {},
    };
    this.subs.add(sub);

    if (opts.lastEventId !== undefined) {
      // Detect ring eviction on resume
      // (ring eviction detection): if the earliest event still in the ring has
      // `id > lastEventId + 1`, then events between `lastEventId + 1`
      // and `earliestInRing - 1` were evicted before the consumer
      // reconnected — the consumer's reducer has a gap it doesn't
      // know about. Pre-fix the resume silently succeeded ("you
      // caught up!") even though the SDK reducer's state was now
      // diverged from the daemon's truth.
      //
      // Emit `state_resync_required` as an id-less synthetic frame
      // (no `id` — same no-burn pattern as `client_evicted`, so it
      // doesn't occupy a slot in the per-session monotonic sequence
      // other subscribers observe). **Unlike `client_evicted`, the
      // stream stays OPEN after this frame** — the resync frame is
      // emitted FIRST (before replay), and replay + live frames
      // continue flowing afterward. The SDK reducer treats this as
      // "your state is stale; call loadSession before applying any
      // further deltas" — see `awaitingResync` flag in the SDK
      // reducer. The prior wording was corrected to note
      // that called this "TERMINAL" — that's misleading for oncall;
      // `client_evicted` is genuinely terminal (closes stream),
      // `state_resync_required` is recovery-oriented (keeps stream
      // open).
      //
      // Replay continues after the resync frame (per design): the
      // SDK reducer will auto-skip delta application until
      // loadSession clears the flag, but the frames stay on the
      // wire so SDK has the option to compute a "what you missed"
      // diff later. This is network-friendly (no extra reconnect).
      //
      // 日本語
      // 再開時のリング追い出しの検出: リングに残る最古のイベントが `id > lastEventId + 1` なら、
      // `lastEventId + 1` から `earliestInRing - 1` までのイベントは利用者の再接続前に追い出されて
      // いる — 利用者のリデューサー（状態を組み立てる側）は自分の知らない欠落を抱えている。修正前は
      // 再開が黙って成功し（「追いつきました！」）、SDK のリデューサーの状態はデーモンの真の状態から
      // 乖離していた。
      //
      // `state_resync_required` を id 無しの合成フレームとして出す（`client_evicted` と同じく id を
      // 消費しないパターンで、他の購読者が観測する通番の枠を占めない）。**`client_evicted` と違い、
      // このフレームの後もストリームは開いたまま** — 再同期フレームは（再送の前に）「最初に」出され、
      // その後も再送とライブフレームが流れ続ける。SDK のリデューサーはこれを「状態が古いので、
      // 以降の差分を適用する前に loadSession を呼べ」と解釈する — SDK リデューサーの
      // `awaitingResync` フラグを参照。以前の文言はこれを「終端（TERMINAL）」と呼んでいたが運用担当に
      // 誤解を与えるので訂正した。`client_evicted` は本当に終端（ストリームを閉じる）で、
      // `state_resync_required` は回復志向（ストリームを開いたまま）である。
      //
      // 再同期フレームの後も再送は続ける（設計どおり）: SDK リデューサーは loadSession がフラグを
      // 消すまで差分の適用を自動的にスキップするが、フレームは通信路に残るので、SDK は後で
      // 「見逃した内容」の差分を計算する選択肢を持てる。追加の再接続が不要なのでネットワークに優しい。
      // Epoch-reset detection (epoch-reset detection).
      // `this.nextId` is the next id this bus will assign, so the bus has
      // only ever emitted ids `< nextId` THIS epoch. A consumer presenting
      // `lastEventId >= nextId` therefore saw an id this epoch never
      // produced — the only way that happens is a previous bus epoch
      // (daemon restart / EventBus rebuild resets `nextId` to 1 and clears
      // the ring). The `ring_evicted` check below is structurally blind to
      // this: after a restart the ring is empty (`earliestInRing ===
      // undefined`), so it is skipped and the consumer would otherwise get
      // a bare `replay_complete{replayedCount:0}` — a false "you're caught
      // up" while its accumulated reducer state is stale data from the dead
      // epoch. Emit `state_resync_required` (reason `epoch_reset`) first.
      //
      // The numeric heuristic alone is defeated once the new epoch's event
      // count catches up with the stale cursor. When the consumer also
      // presents the epoch token it minted the cursor under, a mismatch
      // forces the same resync deterministically (DAEMON-001); `detail`
      // lets operators tell the two triggers apart.
      //
      // 日本語
      // エポックのリセット検出。`this.nextId` はこのバスが次に割り当てる id なので、このエポックで
      // バスが出したことのある id は `< nextId` のものだけである。`lastEventId >= nextId` を提示する
      // 利用者は、このエポックが一度も生成していない id を見たことになる — それが起こりうるのは
      // 前のバスのエポック（デーモン再起動 / EventBus 再構築で `nextId` は 1 に戻りリングは空になる）
      // だけである。下の `ring_evicted` の判定は構造的にこれを検出できない: 再起動後はリングが空
      // （`earliestInRing === undefined`）なので判定がスキップされ、利用者は単なる
      // `replay_complete{replayedCount:0}` を受け取ってしまう — 蓄積したリデューサーの状態が死んだ
      // エポックの古いデータなのに、偽の「追いついた」になる。そこで（reason `epoch_reset` の）
      // `state_resync_required` を最初に出す。
      //
      // 数値による推定だけでは、新しいエポックのイベント数が古いカーソルに追いつくと見破れなくなる。
      // 利用者がカーソル発行時のエポックトークンも提示していれば、不一致によって同じ再同期を
      // 決定的に強制できる（DAEMON-001）。`detail` により運用者は 2 つの発火要因を区別できる。
      // 【補足】state_resync_required の reason は 4 種類: epoch_reset（エポック違い）、
      // seeded_replay_not_in_ring（シードした分がリングに無い）、ring_evicted（リングから追い出し済み）、
      // replay_budget_exceeded（再送予算超過）。
      const epochMismatch =
        opts.epoch !== undefined && opts.epoch !== this.epoch;
      const epochReset = epochMismatch || opts.lastEventId >= this.nextId;
      if (epochReset) {
        queue.forcePush({
          v: EVENT_SCHEMA_VERSION,
          type: 'state_resync_required',
          data: {
            reason: 'epoch_reset',
            ...(epochMismatch ? { detail: 'epoch_mismatch' } : {}),
            lastDeliveredId: opts.lastEventId,
            // Ring is typically empty right after a restart; fall back to
            // `nextId` (the first id this epoch will assign) so the field
            // stays meaningful ("fresh sequence starts here").
            // 日本語訳: 再起動直後はリングは通常空なので、`nextId`（このエポックで最初に割り当てる
            // id）にフォールバックし、フィールドが意味を保つ（「新しい通番はここから始まる」）ようにする。
            earliestAvailableId: this.ring[0]?.event.id ?? this.nextId,
          },
        });
      } else {
        const earliestInRing = this.ring[0]?.event.id;
        if (
          earliestInRing === undefined &&
          opts.lastEventId < this.nextId - 1
        ) {
          queue.forcePush({
            v: EVENT_SCHEMA_VERSION,
            type: 'state_resync_required',
            data: {
              reason: 'seeded_replay_not_in_ring',
              lastDeliveredId: opts.lastEventId,
              earliestAvailableId: this.nextId,
            },
          });
        } else if (
          earliestInRing !== undefined &&
          earliestInRing > opts.lastEventId + 1
        ) {
          queue.forcePush({
            v: EVENT_SCHEMA_VERSION,
            type: 'state_resync_required',
            data: {
              reason: 'ring_evicted',
              lastDeliveredId: opts.lastEventId,
              earliestAvailableId: earliestInRing,
            },
          });
        }
      }
      // After an epoch reset the consumer's cursor belongs to a dead epoch,
      // so every current-epoch event is "new" to it. Filtering replay by the
      // stale `lastEventId` (e.g. 50) would drop the fresh low-id events
      // (1,2,3…) entirely. Replay the whole current ring in that case.
      // 日本語訳（上のコメント）: エポックのリセット後、利用者のカーソルは死んだエポックのものなので、
      // 現エポックのイベントはすべて利用者にとって「新しい」。古い `lastEventId`（例: 50）で再送を
      // 絞り込むと、新しい小さい id のイベント（1, 2, 3…）がまるごと落ちてしまう。その場合は現在の
      // リング全体を再送する。
      const replayFrom = epochReset ? 0 : opts.lastEventId;
      // Force-push replay frames so they bypass the per-subscriber size
      // cap. The cap protects against a slow live consumer; replay is
      // already historical and silently dropping it would undermine the
      // `Last-Event-ID` resume contract (the consumer would think they
      // caught up). The bypass is still bounded: `replayBudgetBytes` caps
      // the total serialized bytes one replay burst may materialize
      // (DAEMON-011) — past it the remaining frames are dropped and the
      // consumer is told to recover via loadSession (resync frame below).
      //
      // 日本語
      // 再送フレームは強制投入し、購読者ごとのサイズ上限を迂回させる。上限は遅いライブ利用者から
      // 守るためのものであり、再送は既に過去のデータなので、黙って捨てると `Last-Event-ID` 再開の
      // 契約を損なう（利用者は追いついたと思い込む）。ただし迂回にも上限はある: `replayBudgetBytes`
      // が 1 回の再送バーストで実体化できるシリアライズ後バイト数の合計を制限する（DAEMON-011）—
      // それを超えると残りのフレームは捨てられ、利用者は loadSession で回復するよう指示される
      // （下の再同期フレーム）。
      let replayedCount = 0;
      let lastReplayedId: number | undefined;
      let replayBytes = 0;
      let budgetExceededAtId: number | undefined;
      for (const entry of this.ring) {
        const e = this.restoreLatestCommandSnapshot(entry.event);
        // The ring only ever contains live events (publish() always
        // assigns an id before pushing to ring), so `e.id` is never
        // undefined here — but the type system can't see that since
        // BridgeEvent.id is optional for synthetic terminal frames.
        // Guard explicitly to keep narrow typing without runtime cost.
        // 日本語訳: リングにはライブイベントしか入らない（publish() はリングに入れる前に必ず id を
        // 割り当てる）ので、ここで `e.id` が undefined になることはない — しかし合成の終端フレーム用に
        // BridgeEvent.id は省略可能なので、型システムにはそれが見えない。実行時コストなしに型を
        // 絞り込む（narrowing）ため、明示的にガードする。
        if (e.id !== undefined && e.id > replayFrom) {
          if (budgetExceededAtId !== undefined) continue;
          // Ring events passed publish's serializability gate, so sizing
          // cannot fail here; `?? 0` keeps the accounting total-ordered
          // if it ever does. Sized lazily per frame — replay is a
          // low-frequency path.
          // 日本語訳: リングのイベントは publish のシリアライズ可能性ゲートを通過済みなので、ここで
          // サイズ計測は失敗しない。万一失敗しても `?? 0` で会計が破綻しないようにしている。再送は
          // 低頻度の経路なので、フレームごとに遅延計算する。
          // 【補足】`budgetExceededAtId` が決まった後は `continue` で残りを読み飛ばす。
          replayBytes += serializedBridgeEventByteLength(e) ?? 0;
          if (replayBytes > this.replayBudgetBytes && replayedCount > 0) {
            budgetExceededAtId = e.id;
            continue;
          }
          queue.forcePush(e);
          replayedCount += 1;
          lastReplayedId = e.id;
        }
      }
      // Budget exhausted mid-replay: the frames already pushed are the
      // contiguous prefix from `replayFrom + 1`, so the consumer applied
      // them safely — but everything past `budgetExceededAtId` was
      // dropped. Tell the consumer its accumulated state is no longer
      // trustworthy (recover via loadSession), exactly like the
      // ring-eviction path. `replayedCount > 0` above guarantees at least
      // one frame always fits so a single event larger than the budget
      // still resumes (parity with the live byte cap's first-item rule).
      //
      // 日本語
      // 再送の途中で予算が尽きた場合: 既に投入したフレームは `replayFrom + 1` からの連続した先頭部分
      // なので、利用者はそれを安全に適用できる — しかし `budgetExceededAtId` 以降はすべて捨てられた。
      // リングからの追い出しの経路とまったく同じく、利用者に蓄積した状態がもう信頼できないこと
      // （loadSession で回復せよ）を伝える。上の `replayedCount > 0` 条件により、少なくとも 1 フレームは
      // 必ず入るので、予算より大きな単一イベントでも再開できる（ライブのバイト上限の先頭項目ルールと同等）。
      if (budgetExceededAtId !== undefined) {
        queue.forcePush({
          v: EVENT_SCHEMA_VERSION,
          type: 'state_resync_required',
          data: {
            reason: 'replay_budget_exceeded',
            lastDeliveredId: lastReplayedId ?? opts.lastEventId,
            earliestAvailableId: budgetExceededAtId,
          },
        });
      }
      // Emit a `replay_complete` sentinel so consumers can deterministically
      // drop catch-up indicators. Fires both when replay actually
      // delivered frames AND when there was nothing to replay (so the
      // consumer always sees the transition from "catching up" to
      // "live"). Synthetic frame — no `id` so it doesn't burn a slot in
      // the per-session sequence (same pattern as `client_evicted` /
      // `state_resync_required`).
      //
      // Without this sentinel, a consumer attaching via Last-Event-ID
      // has no positive signal that replay drained — they have to
      // heuristically time out the spinner. The state_resync_required
      // path already has its own frame (above); the success path
      // needed parity.
      //
      // `replayedCount` is the actual number of frames force-pushed,
      // counted in the loop above — NOT `lastId - opts.lastEventId`,
      // which would over-count when the ring has holes (state_resync
      // path leaves a gap before the ring's earliest id).
      //
      // 日本語
      // 利用者が追いつき表示を確実に消せるよう、`replay_complete` という番兵フレームを出す。再送が
      // 実際にフレームを配信した場合も、再送するものが無かった場合も発火する（利用者は常に「追いつき
      // 中」から「ライブ」への遷移を目にする）。合成フレーム — id を持たないので、セッション単位の
      // 通番の枠を消費しない（`client_evicted` / `state_resync_required` と同じパターン）。
      //
      // この番兵が無いと、Last-Event-ID で接続した利用者は再送が終わったという積極的な合図を持てず、
      // スピナーを経験則でタイムアウトさせるしかない。state_resync_required の経路には既に独自の
      // フレームがある（上記）ので、成功経路にも同等のものが必要だった。
      //
      // `replayedCount` は上のループで数えた、実際に強制投入したフレーム数である — `lastId -
      // opts.lastEventId` ではない。後者はリングに穴があると過大に数えてしまう（state_resync の経路では
      // リングの最古 id の前に欠落が残る）。
      queue.forcePush({
        v: EVENT_SCHEMA_VERSION,
        type: 'replay_complete',
        data: {
          // Note: `lastReplayedEventId`
          // is the canonical wire name — the old `lastEventId` collided
          // semantically with the SSE protocol's `Last-Event-ID` (envelope
          // `id`) in raw daemon traces. Emit both: `lastReplayedEventId`
          // for current SDKs and `lastEventId` as a deprecated alias so
          // pre-rename consumers keep working (additive, non-breaking).
          // 日本語訳: 注意: `lastReplayedEventId` が正式な通信上の名前 — 旧名 `lastEventId` は、生の
          // デーモンのトレース上で SSE プロトコルの `Last-Event-ID`（エンベロープの `id`）と意味が
          // 衝突していた。両方を出す: 現行の SDK 向けに `lastReplayedEventId`、改名前の利用者が
          // 動き続けるよう非推奨の別名として `lastEventId`（追加のみで、互換性を壊さない）。
          ...(lastReplayedId !== undefined
            ? {
                lastReplayedEventId: lastReplayedId,
                lastEventId: lastReplayedId,
              }
            : {}),
          replayedCount,
        },
      });
    }

    // 【補足】dispose: 購読者の登録解除と abort リスナーの切り離し。`disposed` フラグで冪等
    // （何度呼んでも 1 回分の効果）にしている。
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.subs.delete(sub);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    sub.dispose = dispose;

    // Abort tears the subscription down immediately, even if the consumer
    // never iterates again — without this the entry would linger in
    // `this.subs` until somebody called `next()`/`return()`. Idempotent
    // through `disposed`, so a double-abort or race with `return()` is
    // safe.
    //
    // `{ drain: false }` so the consumer doesn't keep yielding
    // already-queued events after the abort — the subscribe doc says
    // abort closes the iterator "promptly". Draining first contradicts
    // that contract and adds post-abort work to the SSE route (each
    // drained event ends up serialized over a socket nobody is
    // listening to). The eviction path keeps default (drain=true) so
    // the synthetic `client_evicted` terminal frame still reaches the
    // consumer.
    //
    // 日本語
    // 中断（abort）は、利用者が二度と反復しなくても購読を即座に解体する — これが無いと、誰かが
    // `next()`/`return()` を呼ぶまでエントリーが `this.subs` に残り続ける。`disposed` によって冪等
    // なので、二重の abort や `return()` との競合も安全である。
    //
    // `{ drain: false }` にして、中断後に既にキューにあるイベントを利用者に渡し続けないようにする —
    // subscribe の説明では abort はイテレーターを「速やかに」閉じるとしている。先に排出すると
    // その契約と矛盾し、SSE ルートに中断後の無駄な処理を増やす（排出された各イベントは、誰も聞いて
    // いないソケットにシリアライズされる）。追い出し経路は既定値（drain=true）のままにして、合成の
    // `client_evicted` 終端フレームが利用者に届くようにする。
    const onAbort = () => {
      queue.close({ drain: false });
      dispose();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    // 【補足】`for await` で使える AsyncIterable を返す。next() はキューから 1 件取り出し、
    // 終端（done）なら後始末する。return() はループの途中脱出（break・例外・切断）時に呼ばれる。
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<BridgeEvent> => ({
        async next(): Promise<IteratorResult<BridgeEvent>> {
          const r = await queue.next();
          if (r.done) dispose();
          return r;
        },
        async return(): Promise<IteratorResult<BridgeEvent>> {
          queue.close();
          dispose();
          return { value: undefined as unknown as BridgeEvent, done: true };
        },
      }),
    };
  }

  /** Close all live subscribers and prevent further `publish`/`subscribe`. （すべてのライブ購読者を閉じ、以降の `publish`/`subscribe` を受け付けなくする） */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const sub of this.subs) {
      sub.queue.close();
      // Dispose, not just close: `dispose()` also detaches the
      // AbortSignal listener that `subscribe()` registered. Without it a
      // subscriber that never started iterating kept its abort listener
      // (and the queue + sub closures it captures) alive for as long as
      // the caller's signal, long after the bus was gone — the same
      // retention bug the eviction path fixed (see publish()) showing up
      // on the close() path (DAEMON-010). Dispose is idempotent, and
      // mutating `this.subs` mid-iteration is safe for Sets when only
      // deleting the current element.
      //
      // 日本語
      // close だけでなく dispose する: `dispose()` は `subscribe()` が登録した AbortSignal リスナーも
      // 切り離す。これが無いと、反復を始めていない購読者は、バスが消えた後も呼び出し元のシグナルが
      // 生きている限り abort リスナー（とそれが捕捉するキューと購読者のクロージャー）を保持し続けた —
      // 追い出し経路で直したのと同じ保持バグ（publish() 参照）が close() の経路にも現れていた
      // （DAEMON-010）。dispose は冪等であり、Set を反復中に現在の要素だけを削除するのは安全である。
      sub.dispose();
    }
    this.subs.clear();
    this.clearRetention();
    this.compactionEngine?.close();
  }
}

// 【補足】すぐ終了する（何も返さない）AsyncIterable。閉じたバスへの subscribe() で返す。
function emptyAsyncIterable<T>(): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]: (): AsyncIterator<T> => ({
      async next(): Promise<IteratorResult<T>> {
        return { value: undefined as unknown as T, done: true };
      },
    }),
  };
}

/**
 * Promise-based bounded queue. `push` returns a rejection result (instead of
 * blocking or throwing) when full so callers can decide how to react — the
 * EventBus uses that signal to evict slow subscribers.
 *
 * The caps (`maxSize` and `maxBytes`) apply only to LIVE items pushed via
 * `push()`. Items inserted via `forcePush()` (the `Last-Event-ID` replay
 * path on subscribe, the terminal `client_evicted` frame, and the mid-stream
 * `slow_client_warning` frame) carry a `forced` tag per entry and never
 * count toward either cap. Without this split, a reconnect with a large
 * backlog would force-push ~ringSize entries into `buf`, push `buf.length`
 * past `maxSize`, and the very next live publish would evict the
 * just-resumed subscriber — defeating the resume contract.
 *
 * Previously this class tracked `forcedInBuf` as a count, which was
 * correct only when forced frames stayed contiguous at the FRONT of the
 * buffer (subscribe-time replay). The `slow_client_warning` path
 * force-pushes mid-stream to the BACK of the queue, so the count-based
 * approach drifted: a live shift would decrement `forcedInBuf`, then a
 * later cap check on a live push would under-count the live backlog and
 * warn/evict the client before there were actually `maxSize` live
 * items. The per-entry `forced` tag below is the position-independent
 * fix.
 *
 * 日本語
 * Promise ベースの容量制限付きキュー。満杯のとき `push` は（ブロックしたり例外を投げたりせず）
 * 拒否結果を返し、呼び出し側が対応を決められるようにする — EventBus はその合図を使って遅い購読者を
 * 追い出す。
 *
 * 上限（`maxSize` と `maxBytes`）は `push()` で入れた「ライブ」項目にだけ適用される。
 * `forcePush()` で入れた項目（subscribe 時の `Last-Event-ID` 再送経路、終端の `client_evicted`
 * フレーム、ストリーム途中の `slow_client_warning` フレーム）は要素ごとに `forced` タグを持ち、
 * どちらの上限にも数えられない。この区別が無いと、大きな滞留を持つ再接続は約 ringSize 件を `buf` に
 * 強制投入して `buf.length` を `maxSize` 超えにし、直後のライブ publish で再開したばかりの購読者を
 * 追い出してしまう — 再開の契約が台無しになる。
 *
 * 以前このクラスは `forcedInBuf` を件数として追跡していたが、それが正しいのは強制フレームがバッファの
 * 「先頭」に連続して並ぶ場合（subscribe 時の再送）だけだった。`slow_client_warning` の経路はストリーム
 * 途中でキューの「末尾」に強制投入するので、件数ベースの方式はずれていった: ライブ項目の shift で
 * `forcedInBuf` が減り、その後のライブ push での上限判定がライブ滞留を少なく数え、実際には `maxSize`
 * 件のライブ項目が無いのに警告/追い出しをしてしまう。下の要素ごとの `forced` タグは、位置に依存しない
 * 修正である。
 */
interface BoundedQueueEntry<T> {
  value: T;
  /** True for replay / eviction / slow_client_warning frames (don't count toward caps). （再送 / 追い出し / slow_client_warning フレームなら true（上限に数えない）） */
  forced: boolean;
  bytes: number;
}

// 【補足】push() の結果。ok: true なら受理（現在のライブ件数・バイト数付き）、ok: false なら
// 件数超過（queue_overflow）かバイト超過（queue_bytes_overflow）で拒否。
type PushResult =
  | {
      ok: true;
      liveSize: number;
      liveBytes: number;
    }
  | {
      ok: false;
      reason: 'queue_overflow';
      liveSize: number;
      liveBytes: number;
    }
  | {
      ok: false;
      reason: 'queue_bytes_overflow';
      liveSize: number;
      liveBytes: number;
      eventBytes: number;
    };

// 【補足】EventBus の購読者 1 人ごとに 1 つ作られる内部キュー。buf = 未読の値、resolvers =
// next() で値を待っている Promise の resolve 関数群（値が来たら buf を経由せず直接渡す）。
class BoundedAsyncQueue<T> {
  private readonly buf: Array<BoundedQueueEntry<T>> = [];
  private readonly resolvers: Array<(v: IteratorResult<T>) => void> = [];
  private closed = false;
  /**
   * O(1) snapshot of how many LIVE (non-forced) entries are in `buf`.
   * Maintained directly by `push()`/`next()`: any time a forced entry
   * is added or removed `liveCount` is untouched; any time a live entry
   * is added or removed `liveCount` moves with it. Replaces the
   * position-dependent `forcedInBuf` heuristic — `liveCount` is correct
   * no matter where in the queue the forced entries are.
   *
   * 日本語
   * `buf` 内のライブ（強制でない）項目数の O(1) スナップショット。`push()`/`next()` が直接維持する:
   * 強制項目の追加・削除では `liveCount` は変わらず、ライブ項目の追加・削除では一緒に増減する。
   * 位置に依存する `forcedInBuf` の推定を置き換えたもので、強制項目がキューのどこにあっても
   * `liveCount` は正しい。
   */
  private liveCount = 0;
  private liveBytes = 0;

  constructor(
    private readonly maxSize: number,
    private readonly maxBytes: number,
  ) {}

  /**
   * Number of LIVE (non-force-pushed) items currently waiting in the
   * buffer. Backpressure decisions in `EventBus.publish()` (the
   * `slow_client_warning` threshold) read this value.
   *
   * 日本語
   * バッファ内で現在待っているライブ（強制投入でない）項目の数。`EventBus.publish()` の背圧判定
   * （`slow_client_warning` の閾値）がこの値を読む。
   */
  get size(): number {
    return this.liveCount;
  }

  get bytes(): number {
    return this.liveBytes;
  }

  push(
    value: T,
    getBytes: () => number,
    fallback?: () => { value: T; bytes: number } | undefined,
  ): PushResult {
    if (this.closed) {
      return {
        ok: false,
        reason: 'queue_overflow',
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
      };
    }
    const r = this.resolvers.shift();
    if (r) {
      r({ value, done: false });
      return {
        ok: true,
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
      };
    }
    // Cap is on the LIVE backlog only.
    // 日本語訳: 上限はライブの滞留にだけ適用する。
    // 【補足】上の `resolvers.shift()` の分岐: 待っている読み手がいれば値を直接渡すので、
    // キューには溜まらず上限判定も不要。
    if (this.liveCount >= this.maxSize) {
      return {
        ok: false,
        reason: 'queue_overflow',
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
      };
    }
    let bytes = getBytes();
    const reduced =
      this.liveCount > 0 && this.liveBytes + bytes > this.maxBytes
        ? fallback?.()
        : undefined;
    if (reduced) {
      value = reduced.value;
      bytes = reduced.bytes;
    }
    // First-item rule: an empty queue admits one over-budget frame
    // without degrading it (parity with the replay path's `replayedCount > 0`
    // guarantee). A subscriber with an empty backlog is keeping up;
    // evicting it buys nothing — the ring keeps the original frame and a
    // resume would replay the identical bytes.
    //
    // 日本語
    // 先頭項目ルール: 空のキューは、予算超過のフレームでも劣化させずに 1 つ受け入れる（再送経路の
    // `replayedCount > 0` の保証と同等）。滞留が空の購読者は追いつけているので、追い出しても何の
    // 得もない — リングは元のフレームを保持しており、再開すれば同じバイト列が再送されるだけである。
    // 【補足】その直前で、バイト超過になりそうなら fallback（MCP App の HTML を空にした軽量版）に
    // 差し替えて、なお超過する場合だけ拒否する。
    if (this.liveCount > 0 && this.liveBytes + bytes > this.maxBytes) {
      return {
        ok: false,
        reason: 'queue_bytes_overflow',
        liveSize: this.liveCount,
        liveBytes: this.liveBytes,
        eventBytes: bytes,
      };
    }
    this.buf.push({ value, forced: false, bytes });
    this.liveCount += 1;
    this.liveBytes += bytes;
    return {
      ok: true,
      liveSize: this.liveCount,
      liveBytes: this.liveBytes,
    };
  }

  /** Bypasses the size cap. Used for replay frames, eviction terminal,
   * and slow-client warnings.
   * 日本語訳: サイズ上限を迂回して投入する。再送フレーム、追い出しの終端フレーム、遅い
   * クライアントへの警告に使う。 */
  forcePush(value: T): void {
    if (this.closed) return;
    const r = this.resolvers.shift();
    if (r) {
      r({ value, done: false });
      return;
    }
    this.buf.push({ value, forced: true, bytes: 0 });
  }

  /**
   * Mark the queue closed. By default `next()` continues to drain
   * any items already in `buf` before returning `done: true` —
   * that's what the eviction path relies on (the synthetic
   * `client_evicted` frame is force-pushed THEN close is called,
   * and we want the consumer to see the terminal frame before the
   * iterator unwinds).
   *
   * Pass `{ drain: false }` to drop buffered items immediately
   * (the AbortSignal-driven unsubscribe path uses this — the
   * subscribe docstring says abort should close the iterator
   * promptly, but draining hundreds of queued events first
   * contradicts that and adds post-abort work to the SSE route).
   *
   * 日本語
   * キューを閉じた状態にする。既定では、`next()` は `done: true` を返す前に `buf` に既にある項目を
   * 排出し続ける — 追い出し経路はこれに依存している（合成の `client_evicted` フレームを強制投入して
   * から close を呼び、イテレーターが終わる前に利用者に終端フレームを見せたい）。
   *
   * `{ drain: false }` を渡すと、バッファの項目を即座に捨てる（AbortSignal による購読解除の経路が
   * これを使う — subscribe の説明では abort はイテレーターを速やかに閉じるべきとしており、先に
   * 何百ものキュー済みイベントを排出するとそれと矛盾し、SSE ルートに中断後の処理を増やすため）。
   */
  close(opts: { drain?: boolean } = {}): void {
    if (this.closed) return;
    this.closed = true;
    if (opts.drain === false) {
      // Truncate the buffer so subsequent `next()` calls see the
      // closed sentinel immediately.
      // 日本語訳: 以降の `next()` 呼び出しがすぐに「閉じた」番兵値を見るよう、バッファを切り詰める。
      this.buf.length = 0;
      this.liveCount = 0;
      this.liveBytes = 0;
    }
    while (this.resolvers.length > 0) {
      this.resolvers.shift()!({
        value: undefined as unknown as T,
        done: true,
      });
    }
  }

  next(): Promise<IteratorResult<T>> {
    // Length check first — `buf.shift() !== undefined` would mis-handle a
    // queue whose element type legitimately includes `undefined`. The bus
    // never pushes undefined today, but the queue is generic.
    // 日本語訳: 長さの確認を先に行う — `buf.shift() !== undefined` だと、要素型が正当に `undefined` を
    // 含むキューを誤って扱ってしまう。現在バスは undefined を入れないが、キューはジェネリックである。
    // 【補足】取り出した項目がライブ（forced でない）なら liveCount/liveBytes を減らす。
    // バッファが空で閉じていなければ、値が来るまで待つ Promise を resolvers に登録する。
    if (this.buf.length > 0) {
      const entry = this.buf.shift() as BoundedQueueEntry<T>;
      if (!entry.forced) {
        this.liveCount -= 1;
        this.liveBytes -= entry.bytes;
      }
      return Promise.resolve({ value: entry.value, done: false });
    }
    if (this.closed) {
      return Promise.resolve({
        value: undefined as unknown as T,
        done: true,
      });
    }
    return new Promise((resolve) => this.resolvers.push(resolve));
  }
}
