/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { Config, MCPServerConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  addMCPStatusChangeListener,
  MCPServerStatus,
  removeMCPStatusChangeListener,
  type DiscoveredMCPPrompt,
  type DiscoveredMCPResource,
  type McpClient,
  updateMCPServerStatus,
} from './mcp-client.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import {
  connectionIdOf,
  mcpTransportOf,
  type McpTransportKind,
} from './mcp-pool-key.js';
import {
  type ConnectionId,
  type PoolEntryState,
  type PoolEvent,
} from './mcp-pool-events.js';
import type { SessionMcpView } from './session-mcp-view.js';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';
import {
  discoveryTimeoutFor,
  runWithTimeout,
} from './mcp-discovery-timeout.js';

const debugLogger = createDebugLogger('McpPool:Entry');

// 【補足】このファイルの役割: MCP トランスポートプールの 1 エントリ（= 共有される
// 1 本の MCP 接続 / サブプロセス）のライフサイクルを管理する PoolEntry クラスと、
// 各セッションに渡すハンドル PooledConnection（実装は PooledConnectionImpl）を定義する。
// 担当範囲:
//   - 参照カウント（refs: セッション ID の Set）と購読者ビュー（SessionMcpView）の管理
//   - 参照 0 後のドレイン（猶予）タイマーと、最大アイドル時間のハードキャップ
//   - 手動再起動（restart / doRestart）とディスカバリーのタイムアウト
//   - トランスポートの無言切断の検知（statusChangeListener）と自己修復のための退避
//   - npx / uvx などのラッパー経由で起動した孫プロセスの SIGTERM 掃除（sweepAndDisconnect）
// 主な利用者: packages/core/src/tools/mcp-transport-pool.ts の McpTransportPool
// （PoolEntry を生成し、acquire/release/restartByName で操作する）と、
// packages/core/src/tools/mcp-client-manager.ts（PooledConnection を受け取る）。
// 【補足】JavaScript はシングルスレッドだが、`await` の前後で他の非同期処理が割り込むため、
// 「await の前に状態を同期的に書き換える」という順序の工夫が随所にある（下のコメント群参照）。

/**
 * Per-pool-entry tuning. Operators override defaults via the wrapping
 * `McpTransportPool` constructor; daemon CLI flags map there.
 *
 * 日本語
 * プールエントリごとの調整値。運用者は外側の `McpTransportPool` のコンストラクターで
 * 既定値を上書きする（デーモンの CLI フラグはそこにマッピングされる）。
 */
export interface PoolEntryOptions {
  /** Grace period after last subscriber detach before close. Default 30s. （最後の購読者が離れてから閉じるまでの猶予期間。既定 30 秒） */
  drainDelayMs: number;
  /**
   * Hard cap on idle time, started at first idle and NEVER reset by
   * acquire/release flap. Defense against thrashing clients. Default 5min.
   *
   * 日本語
   * アイドル時間の絶対上限。最初にアイドルになった時点から計測を始め、
   * acquire/release の行ったり来たり（flap）では決してリセットしない。
   * 接続・切断を繰り返すクライアントへの防御策。既定 5 分。
   */
  maxIdleMs: number;
  /** Reconnect attempt cap before transitioning to `failed`. Default 3 for stdio/ws, 5 for http/sse. （`failed` に遷移する前の再接続試行回数の上限。既定は stdio/ws で 3、http/sse で 5） 【注意: 実装との差異】defaultPoolEntryOptions() では websocket もリモート扱いで 5 回になる。 */
  maxReconnectAttempts: number;
  /** Reconnect delay strategy. （再接続の待ち時間の戦略: 固定 or 指数バックオフ） */
  reconnectStrategy:
    | { kind: 'fixed'; delayMs: number }
    | { kind: 'exponential'; baseMs: number; capMs: number };
}

/**
 * Pool entry defaults by transport family. See reconnect backoff
 * in the design doc.
 *
 * 日本語
 * トランスポートの種類ごとのプールエントリ既定値。設計文書の再接続バックオフの節を参照。
 */
export function defaultPoolEntryOptions(
  transport: McpTransportKind,
): PoolEntryOptions {
  // 日本語（下の英語コメントの訳）
  // 'websocket' をリモート側の集合に含め、`mcp-discovery-timeout.ts:47` の
  // `discoveryTimeoutFor`（`!!(cfg.httpUrl || cfg.url || cfg.tcp)` — websocket 設定は
  // `cfg.tcp` / `cfg.url` を持つので 5 秒のリモート用ディスカバリータイムアウトになる）と
  // 分類を一致させる。修正前の websocket はディスカバリーはリモート扱い（5 秒）なのに、
  // 再接続はローカル扱い（3 回、固定 5 秒間隔）だった。
  // 注意: `maxReconnectAttempts` と `reconnectStrategy` は現在どのプールのコード経路でも
  // 使われていない（プールモードにはヘルスモニターが無い — `mcp-client-manager.ts:1383-1386`）。
  // この分類の統一はヘルスモニター導入時に向けた先行対応。設計文書が両者をエントリ
  // オプションの契約の一部と宣言しているため、削除せず値を埋めておく。
  // include
  // 'websocket' in the remote set so the classification matches
  // `discoveryTimeoutFor` in `mcp-discovery-timeout.ts:47`
  // (`!!(cfg.httpUrl || cfg.url || cfg.tcp)` — websocket configs
  // populate `cfg.tcp`/`cfg.url` and got the 5s remote discovery
  // timeout). Pre-fix websocket got remote-style discovery timing
  // (5s) but local-style reconnect timing (3 attempts, fixed 5s
  // delay).
  // NOTE: `maxReconnectAttempts` and `reconnectStrategy` are
  // currently unconsumed by any pool code path (pool mode has no
  // health monitor — see `mcp-client-manager.ts:1383-1386`); the
  // classification alignment is forward-looking for when the
  // health monitor lands. Keeping the field populated rather than
  // removing it because the design doc declares both as part of
  // the entry-options contract.
  const isRemote =
    transport === 'http' || transport === 'sse' || transport === 'websocket';
  return {
    drainDelayMs: 30_000,
    maxIdleMs: 5 * 60_000,
    maxReconnectAttempts: isRemote ? 5 : 3,
    reconnectStrategy: isRemote
      ? { kind: 'exponential', baseMs: 1_000, capMs: 16_000 }
      : { kind: 'fixed', delayMs: 5_000 },
  };
}

/**
 * Handle returned to acquirers. Holds a session reference and the
 * subscription seat; callers `release()` to detach. Emits the same
 * `PoolEvent` discriminated union as the parent entry, but scoped
 * to the acquiring session (subscribers only see events from this
 * entry, not other pool entries).
 *
 * 日本語
 * acquire した側に返されるハンドル。セッションの参照と購読枠を保持し、
 * 呼び出し側は `release()` で離脱する。親エントリと同じ `PoolEvent` 判別ユニオンを
 * 発行するが、acquire したセッションの範囲に限られる（購読者に届くのはこのエントリの
 * イベントだけで、他のプールエントリのものは届かない）。
 */
export interface PooledConnection {
  readonly id: ConnectionId;
  /** Stable transport identity; unlike `id`, this is stable for unpooled handles. （安定したトランスポート識別子。`id` と違い、非プールのハンドルでも安定している） */
  readonly transportId: ConnectionId;
  readonly serverName: string;
  readonly entryIndex: number;
  readonly client: McpClient;
  /** Current canonical tool snapshot. Re-issued on `toolsChanged`. （現在の正規のツールスナップショット。`toolsChanged` で再発行される） */
  readonly toolsSnapshot: readonly DiscoveredMCPTool[];
  /** Current canonical prompt snapshot. Re-issued on `promptsChanged`. （現在の正規のプロンプトスナップショット。`promptsChanged` で再発行される） */
  readonly promptsSnapshot: readonly DiscoveredMCPPrompt[];
  /** Current canonical resource snapshot. Re-issued on `resourcesChanged`. （現在の正規のリソーススナップショット。`resourcesChanged` で再発行される） */
  readonly resourcesSnapshot: readonly DiscoveredMCPResource[];
  /** Re-project per-session metadata against the current snapshots. （セッション単位のメタデータを現在のスナップショットに対して再投影する） */
  updateConfig(cfg: MCPServerConfig): void;
  on(event: 'event', listener: (e: PoolEvent) => void): this;
  off(event: 'event', listener: (e: PoolEvent) => void): this;
  /** Release this session's reference; pool starts drain when refs=0. （このセッションの参照を解放する。refs=0 になるとプールがドレインを開始する） */
  release(): void;
}

/**
 * structured outcome of
 * `PoolEntry.sweepAndDisconnect`. The silent-drop fire-and-forget
 * caller (the silent-drop block inside `statusChangeListener`)
 * reads this off the chained promise to surface orphan-process
 * pressure to operators via a structured `warn` log. `forceShutdown`
 * and `doRestart` callers ignore the return — their own catch paths
 * carry richer error signals already.
 *
 * Both `descendantsFound` and `descendantsSignaled` are tracked
 * because partial-signal failure (`signaled < found`) is itself
 * orphan-process-pressure evidence even when the sweep itself does
 * NOT throw — e.g. a child exited between `listDescendantPids` and
 * `sigtermPids`, OR EPERM on a child the daemon doesn't own.
 *
 * Internal — NOT exported. The sweep result never crosses the wire
 * (pool events stay shape-compatible per `PoolEvent` union); this
 * type only exists to give the in-process caller something to chain
 * a log decision on.
 *
 * 日本語
 * `PoolEntry.sweepAndDisconnect` の構造化された結果。無言切断時の撃ちっぱなし
 * （fire-and-forget）の呼び出し側（`statusChangeListener` 内の無言切断ブロック）が、
 * 連結した Promise からこれを読み取り、孤児プロセスが溜まっている兆候を構造化された
 * `warn` ログで運用者に示す。`forceShutdown` と `doRestart` の呼び出し側は戻り値を
 * 無視する — それぞれの catch 経路がより詳しいエラー情報を既に持っているため。
 *
 * `descendantsFound` と `descendantsSignaled` の両方を記録するのは、掃除自体が
 * throw しなくても、部分的なシグナル送信失敗（`signaled < found`）がそれだけで
 * 孤児プロセスの兆候になるため — 例: `listDescendantPids` と `sigtermPids` の間に
 * 子が終了した、またはデーモンが所有しない子に対する EPERM。
 *
 * 内部用 — export しない。掃除結果は外部に送られない（プールイベントは `PoolEvent`
 * ユニオンの形を保つ）。この型は、プロセス内の呼び出し側がログ出力の判断を
 * 連結できるようにするためだけに存在する。
 */
interface SweepResult {
  /** Set when `listDescendantPids` itself threw (sandbox blocking pgrep, ESRCH on root, etc.). （`listDescendantPids` 自体が throw したときに設定される（サンドボックスによる pgrep のブロック、ルートでの ESRCH など）） */
  pidSweepError?: Error;
  /** Number of descendant pids `listDescendantPids` returned. Undefined if root pid unavailable or sweep threw. （`listDescendantPids` が返した子孫 pid の数。ルート pid が取れない、または掃除が throw した場合は undefined） */
  descendantsFound?: number;
  /** Number of descendant pids `sigtermPids` successfully signaled. May be < `descendantsFound`. （`sigtermPids` がシグナル送信に成功した子孫 pid の数。`descendantsFound` より少ないこともある） */
  descendantsSignaled?: number;
}

/**
 * Internal pool-entry record. Created once per `ConnectionId`,
 * holds the shared `McpClient` + its tool/prompt snapshots + ref
 * accounting + reconnect state.
 *
 * Lifecycle: `spawning` → `active` ⇄ (`active` ↔ reconnect via
 * disconnect/connect) → (`active` → `draining` on last detach,
 * `draining` → `active` on attach OR `draining` → `closed` on timer).
 *
 * Restart: external `restart()` triggers a manual disconnect+connect
 * cycle, bumping `generation` and re-emitting snapshots.
 *
 * 日本語
 * 内部用のプールエントリ記録。`ConnectionId` ごとに 1 つ作られ、共有の `McpClient`、
 * そのツール/プロンプトのスナップショット、参照の集計、再接続の状態を保持する。
 *
 * ライフサイクル: `spawning` → `active` ⇄（切断/接続による `active` ↔ 再接続）→
 * （最後の離脱で `active` → `draining`、attach で `draining` → `active`、
 * またはタイマー満了で `draining` → `closed`）。
 *
 * 再起動: 外部からの `restart()` が手動の切断＋接続サイクルを起動し、
 * `generation` を進めてスナップショットを再発行する。
 *
 * 【補足】フィールドの役割:
 *   - localStatus: このエントリ自身の接続状態（グローバル Map とは別に保持）
 *   - state: PoolEntryState（spawning/active/draining/closed/failed）
 *   - _generation: 再起動ごとに増える世代番号。古い再起動の結果を捨てる判定に使う
 *   - refs / subscribers / subscriberHandles: セッション ID → 参照・ビュー・ハンドル
 *   - drainTimer / maxIdleTimer / firstIdleAt: アイドル時のクローズ制御
 */
export class PoolEntry {
  private localStatus: MCPServerStatus = MCPServerStatus.CONNECTING;
  private state: PoolEntryState = 'spawning';
  private _generation = 0;
  readonly refs = new Set<string>();
  private subscribers = new Map<string, SessionMcpView>();
  private subscriberHandles = new Map<string, PooledConnectionImpl>();
  toolsSnapshot: DiscoveredMCPTool[] = [];
  promptsSnapshot: DiscoveredMCPPrompt[] = [];
  resourcesSnapshot: DiscoveredMCPResource[] = [];
  private drainTimer?: NodeJS.Timeout;
  private maxIdleTimer?: NodeJS.Timeout;
  private firstIdleAt?: number;
  private restartInFlight?: Promise<void>;
  /**
   * set
   * SYNCHRONOUSLY at the top of `doRestart` (before any side effects).
   * Distinct from `restartInFlight` which only becomes truthy AFTER
   * `doRestart()` returns its Promise — the status listener
   * fires synchronously inside `client.disconnect()`'s
   * `updateMCPServerStatus` call (via `sweepAndDisconnect`), which
   * happens BEFORE `restart()`'s `this.restartInFlight = ...` assignment.
   * Without this flag the listener would trip the 'failed'
   * transition mid-restart, aborting the restart at the state guard.
   *
   * 日本語
   * `doRestart` の先頭で（副作用より前に）「同期的に」セットされる。
   * `restartInFlight` とは別物: そちらは `doRestart()` が Promise を返した「後で」初めて
   * truthy になる。ステータスリスナーは（`sweepAndDisconnect` 経由の）
   * `client.disconnect()` 内の `updateMCPServerStatus` 呼び出しの中で同期的に発火し、
   * それは `restart()` の `this.restartInFlight = ...` 代入より前に起きる。
   * このフラグが無いと、リスナーが再起動の途中で 'failed' への遷移を起こし、
   * 状態ガードで再起動が中断されてしまう。
   */
  private restartInProgress = false;
  /**
   * Pool-wide event emitter for entry-scoped events. Each
   * `PooledConnection` registers a single listener that forwards
   * to the subscriber's callback list.
   *
   * 日本語
   * エントリ範囲のイベント用のイベントエミッター。各 `PooledConnection` が
   * 購読者のコールバック一覧へ転送するリスナーを登録する。
   * 【補足】EventEmitter は Node.js 標準の Observer パターン実装（Java の Listener 登録に相当）。
   */
  private readonly emitter = new EventEmitter();

  /**
   * status change
   * listener registered against the module-level `serverStatuses`
   * registry. McpClient.onerror flips the GLOBAL map to DISCONNECTED
   * on transport drop, but pool's `aggregateStatusByName` reads each
   * entry's `localStatus` and "any-CONNECTED-wins" overwrites
   * back. Without this listener, a transport drop would leave
   * `localStatus = CONNECTED` permanently while the actual transport
   * is dead, and snapshot consumers see lying status.
   *
   * Stored so `forceShutdown` can detach to avoid leaking listeners
   * on the module-level array across entry recreate.
   *
   * 日本語
   * モジュールレベルの `serverStatuses` レジストリに登録するステータス変更リスナー。
   * トランスポートが落ちると McpClient.onerror がグローバル Map を DISCONNECTED に
   * 書き換えるが、プールの `aggregateStatusByName` は各エントリの `localStatus` を読み、
   * 「どれか 1 つでも CONNECTED なら CONNECTED」の規則で上書きし直してしまう。
   * このリスナーが無いと、実際のトランスポートは死んでいるのに `localStatus = CONNECTED`
   * のまま残り、スナップショットの利用者が嘘のステータスを見ることになる。
   *
   * エントリ作り直しの際にモジュールレベルの配列へリスナーが漏れないよう、
   * `forceShutdown` で解除できるように保持しておく。
   * 【補足】`Parameters<typeof fn>[0]` は「関数 fn の第 1 引数の型」を取り出すユーティリティ型。
   * Java でいえばリスナーインターフェース型を直接書く代わりに、関数シグネチャから型を導出している。
   */
  private statusChangeListener?: Parameters<
    typeof addMCPStatusChangeListener
  >[0];

  /**
   * Re-entry guard: when our own `updateGlobalStatus` writes to the
   * module-level map, the status-change listener will fire back at
   * us. Skip those echoes (we already know our localStatus).
   *
   * 日本語
   * 再入防止ガード: 自分の `updateGlobalStatus` がモジュールレベルの Map に書き込むと、
   * ステータス変更リスナーが自分に向けて発火し返してくる。そのこだま（echo）は
   * スキップする（自分の localStatus は既に分かっているため）。
   */
  private suppressNextStatusEcho = false;

  /** Transport identity captured at spawn, separate from unpooled lifecycle id. （spawn 時に確定したトランスポート識別子。非プールのライフサイクル ID とは別） */
  readonly transportId: ConnectionId;

  /**
   * 日本語
   * 【補足】コンストラクター引数に `readonly` / `private readonly` を付けると、
   * 同名のフィールドが自動的に宣言・代入される（TypeScript の parameter properties。
   * Java ではフィールド宣言と this.x = x を手で書く部分に相当）。
   *
   * @param id Lifecycle identity. Pooled entries use `name::fingerprint`;
   *   unpooled entries use a unique `name::unpooled-N` value.
   *   （ライフサイクル上の識別子。プールされたエントリは `name::fingerprint`、
   *   非プールのエントリは一意な `name::unpooled-N` を使う）
   * @param serverName Server name as advertised in `MCPServerConfig`.
   *   （`MCPServerConfig` に記載されたサーバー名）
   * @param entryIndex Opaque, monotonic-within-name-group index for
   *   status-route exposure. Stable across reconnect / drain
   *   grace; only changes when an entry is fully closed and a new
   *   one created for the same name.
   *   （ステータス系ルートで公開するための、同名グループ内で単調増加する不透明な番号。
   *   再接続やドレイン猶予をまたいで安定しており、エントリが完全に閉じて同名の
   *   新しいエントリが作られたときだけ変わる）
   * @param cfg Original config used to create the entry (read-only
   *   from `PoolEntry`'s perspective; pool may create a new entry
   *   with a different cfg → different fingerprint → different id).
   *   （エントリ作成に使った元の設定。`PoolEntry` からは読み取り専用。
   *   プールは別の cfg → 別の指紋 → 別の id で新しいエントリを作ることがある）
   * @param client Connected `McpClient` (caller has already called
   *   `client.connect()`).
   *   （接続済みの `McpClient`。呼び出し側が既に `client.connect()` を呼んでいる）
   * @param cliConfig For `client.discoverAndReturn(cliConfig)` calls;
   *   pool injects the bootstrap-session config (which provides the
   *   workspace / trust context; per-session filtering happens later
   *   in `SessionMcpView`).
   *   （`client.discoverAndReturn(cliConfig)` 呼び出し用。プールはブートストラップ
   *   セッションの設定（ワークスペースや信頼のコンテキストを提供）を注入する。
   *   セッション単位のフィルタリングは後で `SessionMcpView` が行う）
   * @param opts Entry-scoped tuning (drain, max idle, reconnect).
   *   （エントリ単位の調整値: ドレイン、最大アイドル、再接続）
   * @param onClosed Pool-level callback fired when this entry
   *   transitions to `closed` so the pool can drop it from its map.
   *   （このエントリが `closed` に遷移したときに呼ばれるプール側のコールバック。
   *   プールが自分の Map からエントリを取り除けるようにする）
   * 【補足】最後の引数 aggregateStatusByName は、同名の全エントリの状態を集約する関数で、
   * 兄弟エントリを見られるプール側から注入される（updateGlobalStatus() で使用）。
   */
  constructor(
    readonly id: ConnectionId,
    readonly serverName: string,
    readonly entryIndex: number,
    // `cfg` carries
    // secrets (env API keys, header auth tokens, OAuth fields) and
    // must NOT be exposed publicly on the entry. Pool callers that
    // need transport classification go through `transportKind`
    // getter (computed via mcpTransportOf) instead of reading cfg
    // directly. Internal: cliConfig/opts/onClosed already private.
    // 日本語: `cfg` には秘密情報（env の API キー、ヘッダーの認証トークン、OAuth の各項目）が
    // 含まれるため、エントリ上で公開してはならない。トランスポート種別が必要なプールの
    // 呼び出し側は cfg を直接読まず、`transportKind` ゲッター（mcpTransportOf で算出）を使う。
    // 内部用: cliConfig / opts / onClosed は既に private。
    private readonly cfg: MCPServerConfig,
    readonly client: McpClient,
    private readonly cliConfig: Config,
    private readonly opts: PoolEntryOptions,
    private readonly onClosed: (id: ConnectionId) => void,
    private readonly aggregateStatusByName: (name: string) => MCPServerStatus,
  ) {
    // Capture rather than recompute from the caller-owned config object: a
    // later in-place mutation must not make an old transport appear current.
    // 日本語: 呼び出し側が所有する設定オブジェクトから毎回計算し直すのではなく、ここで確定させる。
    // 後から設定がその場で書き換えられても、古いトランスポートが最新に見えてはならないため。
    this.transportId = connectionIdOf(serverName, cfg);
    // Unbounded listener count — N session views may attach.
    // リスナー数を無制限にする — N 個のセッションビューが接続しうるため
    // （【補足】既定の上限 10 を超えると Node がメモリリーク警告を出すのを防ぐ）。
    this.emitter.setMaxListeners(0);

    // subscribe to McpClient's
    // module-level status writes (CONNECTING / CONNECTED /
    // DISCONNECTED). When the underlying SDK transport dies and
    // McpClient.onerror writes DISCONNECTED, we need to mirror it
    // into `localStatus` so subsequent `aggregateStatusByName` calls
    // surface accurate state. Filter by serverName; ignore removal
    // notifications (`status === undefined` after disable/uninstall).
    //
    // the module-level
    // `serverStatuses` map is shared across all entries for the same
    // `serverName`. When two entries A and B share a name (different
    // fingerprints — e.g. divergent OAuth tokens), entry A's
    // transport error writes DISCONNECTED to the shared map, and B's
    // listener fires with that status — corrupting B's `localStatus`
    // even though B's transport is healthy. Cross-check the incoming
    // `status` against `this.client.getStatus()` (per-entry truth)
    // so a sibling's status write doesn't bleed into our state.
    //
    // 日本語
    // McpClient がモジュールレベルに書き込むステータス（CONNECTING / CONNECTED /
    // DISCONNECTED）を購読する。下層の SDK トランスポートが死んで McpClient.onerror が
    // DISCONNECTED を書き込んだら、それを `localStatus` に反映し、以後の
    // `aggregateStatusByName` が正確な状態を返すようにする必要がある。serverName で
    // フィルタし、削除通知（無効化/アンインストール後の `status === undefined`）は無視する。
    //
    // モジュールレベルの `serverStatuses` Map は同じ `serverName` の全エントリで共有される。
    // 同名のエントリ A と B（指紋が異なる — 例: OAuth トークンが食い違う）がある場合、
    // A のトランスポートエラーが共有 Map に DISCONNECTED を書き込み、B のリスナーも
    // そのステータスで発火して、B のトランスポートは健全なのに B の `localStatus` を
    // 壊してしまう。届いた `status` を `this.client.getStatus()`（エントリごとの真の状態）と
    // 照合し、兄弟エントリのステータス書き込みが自分の状態に染み出さないようにする。
    //
    // 【補足】リスナー内の判定順:
    //   1. 他サーバー / 削除通知 / 自分の書き込みのこだま / 兄弟の書き込み / 変化なし → 無視
    //   2. localStatus を更新
    //   3. DISCONNECTED かつ active/draining かつ再起動中でない →「無言切断」として
    //      failed へ遷移し、タイマー解除・リスナー解除・failed イベント発行・購読者離脱・
    //      孫プロセス掃除・プールからの除去（onClosed）を行う。
    this.statusChangeListener = (name, status) => {
      if (name !== this.serverName) return;
      if (status === undefined) return;
      if (this.suppressNextStatusEcho) {
        this.suppressNextStatusEcho = false;
        return;
      }
      if (this.client.getStatus() !== status) return;
      if (status === this.localStatus) return;
      this.localStatus = status;
      // Do NOT call updateGlobalStatus here — it would loop back via
      // the listener. McpClient already wrote the authoritative
      // status to the module-level map; our job is to mirror it
      // into localStatus only.
      //
      //
      // transition the entry to terminal state when localStatus flips
      // to DISCONNECTED on a currently-active entry. Pre-fix the
      // transport could die silently (server crash, EPIPE, network
      // drop) and McpClient.onerror would write DISCONNECTED, but
      // `state` stayed `'active'` — only `forceShutdown` and
      // `doRestart`'s catch path transitioned state to terminal. A
      // subsequent `pool.acquire` for the same fingerprint hit the
      // fast-path (`mcp-transport-pool.ts:226-249`), `existing.attach`
      // only rejected on closed/failed, so it attached to the zombie
      // entry, replayed the stale snapshot, and the new session's
      // tool calls all failed on the dead transport. Pool mode has
      // no health monitor (`mcp-client-manager.ts:1383-1386`) so
      // there was no auto-recovery — operator had to manually
      // `POST /workspace/mcp/<name>/restart`. Now: emit `failed`
      // synchronously so the manager-side `onFailed` listener
      // (`mcp-client-manager.ts:1531-1538`) evicts the dead handle
      // from `pooledConnections`, AND set `state='failed'` so the
      // next fast-path `acquire` short-circuits to a fresh spawn via
      // `attach`'s state guard. `localStatus = DISCONNECTED` was
      // already set above; mirrors the sync ordering invariant.
      //
      // Gate on `!this.restartInProgress`: `doRestart`'s `sweepAndDisconnect`
      // intentionally disconnects the client mid-restart, which would
      // otherwise trip this listener and flip state to 'failed' before
      // the reconnect completes. Restart's own catch path handles the
      // 'failed' transition on a reconnect FAILURE; the restart's
      // success path leaves state='active'. Don't preempt that.
      //
      // also
      // catch DISCONNECTED in the 'draining' state. Pre-fix the gate
      // only triggered on 'active', so during the 30s drain window a
      // silent transport drop did NOT flip state→'failed'. A fresh
      // acquire arriving inside that window would hit the fast-path,
      // `attach()` flipped 'draining' → 'active' (cancelling drain
      // timer) and replayed the stale snapshot — exact same zombie-
      // attach failure was meant to prevent, just shifted into
      // the drain window. Cancel the drain timer on the 'draining'
      // path so the now-terminal entry doesn't fire its old
      // `forceShutdown('drain_timer')` after we've already evicted.
      //
      // 日本語
      // ここで updateGlobalStatus を呼んではならない — リスナー経由でループしてしまう。
      // McpClient が正式なステータスを既にモジュールレベルの Map に書いており、
      // ここでの役目は localStatus に反映することだけ。
      //
      // 稼働中のエントリで localStatus が DISCONNECTED に変わったら、エントリを終端状態に
      // 遷移させる。修正前は、トランスポートが黙って死んでも（サーバーのクラッシュ、EPIPE、
      // ネットワーク断）McpClient.onerror が DISCONNECTED を書くだけで `state` は
      // `'active'` のまま残り、終端状態へ遷移させるのは `forceShutdown` と `doRestart` の
      // catch 経路だけだった。その後同じ指紋で `pool.acquire` が来ると高速経路
      // （`mcp-transport-pool.ts:226-249`）に入り、`existing.attach` は closed/failed しか
      // 拒否しないのでゾンビエントリに接続し、古いスナップショットを再生して、新しい
      // セッションのツール呼び出しはすべて死んだトランスポートで失敗した。プールモードには
      // ヘルスモニターが無い（`mcp-client-manager.ts:1383-1386`）ので自動復旧もなく、運用者が
      // 手動で `POST /workspace/mcp/<name>/restart` する必要があった。現在は: `failed` を
      // 同期的に発行してマネージャー側の `onFailed` リスナー（`mcp-client-manager.ts:1531-1538`）
      // が `pooledConnections` から死んだハンドルを除去し、さらに `state='failed'` にして、
      // 次の高速経路の `acquire` が `attach` の状態ガードで弾かれ新規 spawn に回るようにする。
      // `localStatus = DISCONNECTED` は上で設定済みで、同期的な順序の不変条件に合わせている。
      //
      // `!this.restartInProgress` を条件にする: `doRestart` の `sweepAndDisconnect` は
      // 再起動中に意図的にクライアントを切断するため、そうしないとこのリスナーが発火して
      // 再接続完了前に state を 'failed' にしてしまう。再接続「失敗」時の 'failed' 遷移は
      // 再起動側の catch 経路が担当し、成功時は state='active' のまま。それを先取りしない。
      //
      // 'draining' 状態での DISCONNECTED も捕捉する。修正前は 'active' のときだけ条件が
      // 成立したため、30 秒のドレイン猶予中に無言切断が起きても state→'failed' にならなかった。
      // その間に新しい acquire が来ると高速経路に入り、`attach()` が 'draining' → 'active'
      // に戻して（ドレインタイマーを解除し）古いスナップショットを再生する — 防ぎたかった
      // ゾンビ接続の失敗がドレイン期間にずれただけになる。'draining' の経路ではドレイン
      // タイマーも解除し、既に除去済みの終端エントリが古い `forceShutdown('drain_timer')` を
      // 発火しないようにする。
      if (
        status === MCPServerStatus.DISCONNECTED &&
        (this.state === 'active' || this.state === 'draining') &&
        !this.restartInProgress
      ) {
        const wasDraining = this.state === 'draining';
        this.state = 'failed';
        if (wasDraining) {
          this.cancelDrainTimer();
        }
        // full
        // terminal cleanup parity with `forceShutdown` (line 549-608).
        // Pre-fix the path only set state + emitted +
        // removed the status listener, leaving:
        //   - `maxIdleTimer` armed → fired later against an
        //     already-terminal entry (no-op via forceShutdown
        //     idempotency, but a leaked Node timer reference)
        //   - subscribers still attached → views held stale ref to a
        //     dead entry until session releaseSession bulk-cleanup
        //   - `pool.entries.get(id)` STILL returned this entry →
        //     next acquire fast-path hit `existing.attach()` which
        //     rejects on terminal state → "Cannot attach to PoolEntry
        //     in state failed" surfaced to caller, no self-heal. Pool
        //     mode has no health monitor, so the only recovery path
        //     was operator-triggered `/restart`. With `onClosed`
        //     wired below, the pool drops the entry from `entries`
        //     and the next acquire falls through to a fresh spawn.
        //
        // 日本語
        // `forceShutdown`（line 549-608）と同等の完全な終端クリーンアップを行う。
        // 修正前この経路は state の設定・イベント発行・ステータスリスナーの解除だけで、
        // 次のものが残っていた:
        //   - `maxIdleTimer` が仕掛けられたまま → 後で終端済みエントリに対して発火する
        //     （forceShutdown の冪等性により何も起きないが、Node のタイマー参照が漏れる）
        //   - 購読者が接続されたまま → セッションの releaseSession 一括クリーンアップまで
        //     ビューが死んだエントリへの古い参照を持ち続ける
        //   - `pool.entries.get(id)` がまだこのエントリを返す → 次の acquire の高速経路で
        //     `existing.attach()` が終端状態を理由に拒否し、"Cannot attach to PoolEntry
        //     in state failed" が呼び出し側に出て自己修復しない。プールモードには
        //     ヘルスモニターが無いため、復旧手段は運用者による `/restart` だけだった。
        //     下で `onClosed` を呼ぶことで、プールが `entries` からエントリを外し、
        //     次の acquire は新規 spawn に進む。
        if (this.maxIdleTimer) {
          clearTimeout(this.maxIdleTimer);
          this.maxIdleTimer = undefined;
        }
        // Detach the status listener now that we're terminal
        // mirrors the cleanup symmetry in forceShutdown / doRestart
        // catch (otherwise the listener leaks across entry recreation).
        // 日本語: 終端状態になったのでステータスリスナーを解除する。forceShutdown / doRestart の
        // catch と対称なクリーンアップ（そうしないとエントリ再作成をまたいでリスナーが漏れる）。
        if (this.statusChangeListener) {
          removeMCPStatusChangeListener(this.statusChangeListener);
          this.statusChangeListener = undefined;
        }
        // 日本語: 無言切断をログに出し、`--debug` を追っている運用者がどのサーバーで・いつ・
        // どの状態だったかを分かるようにする（doRestart の catch 経路の `debugLogger.error` と同様）。
        // 修正前は `'failed'` イベント自体が唯一の手がかりで、マネージャー側の `onFailed` は
        // 原因をログに残さず黙って `pooledConnections` から削除していた。
        //
        // log the silent drop so operators tailing `--debug` see
        // which server / when / what state, mirroring the doRestart
        // catch path's `debugLogger.error`. Pre-fix the only signal
        // was the `'failed'` event itself; manager-side `onFailed`
        // silently deletes from `pooledConnections` without logging
        // a cause.
        debugLogger.error(
          `PoolEntry ${this.id} silent transport drop ` +
            `(prev state='${wasDraining ? 'draining' : 'active'}', ` +
            `localStatus→DISCONNECTED). ` +
            `Transitioning to 'failed'; evicting from pool.entries + ` +
            `pooledConnections (W122 R20).`,
        );
        // Emit BEFORE subscriber detach so subscribers receive the
        // 'failed' event and can route any pending callTool promises
        // to MCPCallInterruptedError. Mirrors forceShutdown's
        // emit→detach ordering at line 583-593.
        //
        // thread the upstream
        // McpClient.onerror cause (EPIPE, OAuth 401, server crash)
        // into `lastError` instead of emitting only the synthetic
        // marker. Pre-fix the only diagnostic carrier was the synthetic
        // string; operators triaging a 'failed' event had to grep
        // daemon `--debug` logs for the matching `MCP ERROR (...)` line
        // out of band. Now the actual error message is on the wire.
        // Preserves the literal `"silent transport drop"` substring so
        // any operator log-grep tooling that targets the pre-fix marker
        // keeps matching post-fix.
        //
        // 日本語
        // 購読者を離脱させる「前に」発行し、購読者が 'failed' イベントを受け取って保留中の
        // callTool の Promise を MCPCallInterruptedError に振り向けられるようにする。
        // forceShutdown の発行→離脱の順序（line 583-593）と同じ。
        //
        // 合成マーカーだけでなく、上流の McpClient.onerror の原因（EPIPE、OAuth 401、
        // サーバークラッシュ）を `lastError` に通す。修正前は合成文字列が唯一の診断情報で、
        // 'failed' イベントを調べる運用者はデーモンの `--debug` ログから対応する
        // `MCP ERROR (...)` 行を別途 grep する必要があった。現在は実際のエラーメッセージが
        // イベントに載る。修正前のマーカーを対象にした運用者のログ grep ツールが引き続き
        // 一致するよう、`"silent transport drop"` という部分文字列はそのまま残している。
        const upstreamError = this.client.getLastTransportError();
        this.emit({
          kind: 'failed',
          serverName: this.serverName,
          generation: this._generation,
          lastError: upstreamError
            ? `transport disconnected (silent transport drop): ${upstreamError.message}`
            : 'transport disconnected (silent transport drop)',
        });
        // Detach all subscriber views. Snapshot keys
        // because detach mutates `subscribers`.
        // 日本語: すべての購読者ビューを離脱させる。detach が `subscribers` を変更するので、
        // キーのスナップショット（`[...this.subscribers]` でコピーした配列）を走査する。
        for (const [sid] of [...this.subscribers]) {
          this.detach(sid);
        }
        // Ordering fix: chain `updateGlobalStatus` AFTER
        // `sweepAndDisconnect` resolves. Pre-fix the followup
        // called `updateGlobalStatus` synchronously BEFORE the void
        // sweep had run, so the sweep's later `client.disconnect()`
        // — which unconditionally writes
        // `updateMCPServerStatus(name, DISCONNECTED)` at
        // `mcp-client.ts:250` — overwrote the aggregate we just set.
        // For a multi-fingerprint server with an alive sibling,
        // global map flapped CONNECTED (sync) → DISCONNECTED (sweep
        // tail), self-healing only on the next sibling status event.
        // Now: keep the synchronous best-effort write (covers any
        // reader between now and sweep settle), AND chain a second
        // `updateGlobalStatus` onto the sweep so it lands AFTER
        // `client.disconnect()`'s stale write. Both calls are
        // idempotent — `aggregateStatusByName` reads only `localStatus`
        // of remaining entries, and our entry is removed from
        // `pool.entries` by `onClosed` below before either runs the
        // second time.
        //
        // `void` on the chain is intentional — we can't await in a
        // sync listener, and best-effort is the right shape for
        // wrapper-grandchild SIGTERM cleanup (the transport is
        // already dead via the McpClient.onerror that triggered us).
        // Errors inside the chain log at warn/error via
        // `sweepAndDisconnect`'s own catches.
        //
        // 日本語
        // 順序の修正: `updateGlobalStatus` を `sweepAndDisconnect` の完了「後」に連結する。
        // 修正前は void で投げた掃除が走る「前」に同期的に `updateGlobalStatus` を呼んでいたため、
        // 掃除の後半の `client.disconnect()` — `mcp-client.ts:250` で無条件に
        // `updateMCPServerStatus(name, DISCONNECTED)` を書く — が、設定したばかりの集約値を
        // 上書きしていた。生きている兄弟エントリがある複数指紋のサーバーでは、グローバル Map が
        // CONNECTED（同期）→ DISCONNECTED（掃除の末尾）とばたつき、次の兄弟のステータス
        // イベントまで自己修復しなかった。現在は: 同期的なベストエフォートの書き込み
        // （今から掃除完了までの読み手をカバー）を残しつつ、掃除に 2 回目の
        // `updateGlobalStatus` を連結して `client.disconnect()` の古い書き込みの「後」に
        // 反映されるようにする。どちらの呼び出しも冪等 — `aggregateStatusByName` は残りの
        // エントリの `localStatus` だけを読み、このエントリは 2 回目が走る前に下の
        // `onClosed` で `pool.entries` から除去されている。
        //
        // 連結に `void` を付けているのは意図的 — 同期リスナー内では await できず、
        // ラッパーの孫プロセスへの SIGTERM 掃除はベストエフォートが適切な形
        // （トランスポートは、ここを起動した McpClient.onerror の時点で既に死んでいる）。
        // 連結内のエラーは `sweepAndDisconnect` 自身の catch で warn/error ログに出る。
        // 【補足】`void promise` は「戻り値の Promise を意図的に待たない」ことを示す慣用句
        // （ESLint の no-floating-promises 対策も兼ねる）。
        void this.sweepAndDisconnect('silent_drop').then(
          (result) => {
            // surface orphan-process
            // pressure to operators. Two failure shapes worth a
            // structured `warn` here:
            //   (a) `pidSweepError`: pid-discovery itself threw
            //       (pgrep blocked by sandbox, ESRCH at root pid,
            //       etc.). We may have leaked descendants we never
            //       enumerated.
            //   (b) Partial signal: discovery succeeded but
            //       `sigtermPids` killed fewer than discovered
            //       (some children already exited between listing
            //       and signaling, OR EPERM on a child the daemon
            //       doesn't own). Less alarming than (a) but still
            //       worth surfacing during silent drops.
            // Pre-fix `void` discarded both signals; the only
            // observability path was tailing `--debug warn+` for
            // the inner `sweepAndDisconnect` log line out of band.
            //
            // 日本語
            // 孤児プロセスが溜まっている兆候を運用者に示す。ここで構造化 `warn` を出す価値の
            // ある失敗は 2 種類:
            //   (a) `pidSweepError`: pid の探索自体が throw した（サンドボックスによる pgrep の
            //       ブロック、ルート pid での ESRCH など）。列挙できなかった子孫を
            //       取りこぼしているかもしれない。
            //   (b) 部分的なシグナル送信: 探索は成功したが `sigtermPids` が見つけた数より
            //       少なくしか停止できなかった（列挙とシグナル送信の間に一部の子が終了した、
            //       またはデーモンが所有しない子への EPERM）。(a) ほど深刻ではないが、
            //       無言切断時には示す価値がある。
            // 修正前は `void` で両方の情報を捨てており、観測手段は `--debug warn+` で内部の
            // `sweepAndDisconnect` のログ行を別途追うことだけだった。
            const partialSignal =
              result.descendantsFound !== undefined &&
              result.descendantsSignaled !== undefined &&
              result.descendantsSignaled < result.descendantsFound;
            if (result.pidSweepError !== undefined || partialSignal) {
              //
              // log `'unknown'` instead of `0` when the count fields are
              // undefined. They are undefined ONLY in the
              // `pidSweepError` branch (the throw happened before
              // assignment); operators triaging the warn should be able
              // to distinguish "0 found" (sweep succeeded, no children
              // — unusual but possible if grandchildren already exited)
              // from "not measured" (sweep itself threw, count is
              // genuinely unknown). Logging `0` for both was factually
              // ambiguous.
              //
              // 日本語
              // 件数フィールドが undefined のときは `0` ではなく `'unknown'` をログに出す。
              // undefined になるのは `pidSweepError` の分岐だけ（代入前に throw した）。
              // warn を調べる運用者が「0 件見つかった」（掃除は成功、子は無い — 孫が既に
              // 終了していれば珍しいがありうる）と「未計測」（掃除自体が throw し、件数は
              // 本当に不明）を区別できるべきで、両方 `0` と出すのは事実として曖昧だった。
              debugLogger.warn(
                `PoolEntry ${this.id} silent-drop sweep observability: ` +
                  `descendantsFound=${result.descendantsFound ?? 'unknown'}, ` +
                  `descendantsSignaled=${result.descendantsSignaled ?? 'unknown'}, ` +
                  `pidSweepError=${result.pidSweepError?.message ?? 'none'}. ` +
                  `Possible orphan-process pressure — operator should ` +
                  `check for lingering subprocess descendants of the dead ` +
                  `transport.`,
              );
            }
            this.updateGlobalStatus();
          },
          () => {
            // sweepAndDisconnect catches its own errors; this branch
            // is unreachable in practice. Defense against a future
            // refactor that makes the helper rejectable.
            // 日本語: sweepAndDisconnect は自分でエラーを catch するので、この分岐は実際には
            // 到達しない。将来のリファクタリングでヘルパーが reject しうるようになった場合への備え。
            this.updateGlobalStatus();
          },
        );
        // Synchronous best-effort: covers any aggregator-reader
        // racing between now and the sweep's tail. Mirrors
        // forceShutdown line 606. With the chained call above this
        // becomes a leading edge of "eventually correct".
        // 日本語: 同期的なベストエフォート。今から掃除の末尾までの間に集約値を読む者をカバーする。
        // forceShutdown の line 606 と同じ。上で連結した呼び出しと合わせて
        // 「最終的に正しくなる」の先行部分になる。
        this.updateGlobalStatus();
        // Notify the pool so it drops this entry from `pool.entries`
        // The next `pool.acquire(serverName, cfg)` for the
        // same fingerprint will then miss the fast-path lookup and
        // fall through to spawn a fresh entry — pool self-heals
        // after a silent transport drop without operator intervention.
        // 日本語: プールに通知して `pool.entries` からこのエントリを外させる。同じ指紋での次の
        // `pool.acquire(serverName, cfg)` は高速経路の検索で見つからず新規エントリの spawn に進む
        // — 無言切断の後、運用者の介入なしにプールが自己修復する。
        this.onClosed(this.id);
      }
    };
    addMCPStatusChangeListener(this.statusChangeListener);
  }

  get generation(): number {
    return this._generation;
  }

  get currentState(): PoolEntryState {
    return this.state;
  }

  /**
   * Transport family classification for snapshot consumers (e.g.
   * `subprocessCount` in `pool.getSnapshot()`). Exposed as a getter
   * instead of letting callers read `entry.cfg` so secrets in `cfg`
   * (env API keys, header auth tokens, OAuth fields) stay
   * encapsulated.
   *
   * 日本語
   * スナップショットの利用者（例: `pool.getSnapshot()` の `subprocessCount`）向けの
   * トランスポート種別。呼び出し側に `entry.cfg` を読ませる代わりにゲッターとして公開し、
   * `cfg` 内の秘密情報（env の API キー、ヘッダーの認証トークン、OAuth の各項目）を
   * カプセル化したままにする。
   */
  get transportKind(): McpTransportKind {
    return mcpTransportOf(this.cfg);
  }

  /**
   * public terminal-
   * state probe. Lets callers short-circuit before invoking
   * `markActive` / `attach` when a concurrent `forceShutdown` has
   * already torn the entry down (e.g. an unpooled connect/discover
   * window racing `releaseSession`).
   *
   * 日本語
   * 終端状態かどうかを調べる公開メソッド。並行する `forceShutdown` が既にエントリを
   * 破棄している場合（例: 非プールの接続/ディスカバリー中に `releaseSession` が競合した）、
   * 呼び出し側が `markActive` / `attach` を呼ぶ前に打ち切れるようにする。
   */
  isTerminated(): boolean {
    return this.state === 'closed' || this.state === 'failed';
  }

  /**
   * Mark the initial spawn complete. Caller (pool) must call this
   * after constructing the entry, performing the initial discovery,
   * and seeding `toolsSnapshot` / `promptsSnapshot`.
   *
   * 日本語
   * 初回の spawn 完了を記録する。呼び出し側（プール）は、エントリの生成・初回
   * ディスカバリー・`toolsSnapshot` / `promptsSnapshot` の設定を終えた後にこれを呼ぶこと。
   * 【補足】呼び出し元は packages/core/src/tools/mcp-transport-pool.ts（spawnEntry /
   * 非プール接続の作成）。ここで state='active'・CONNECTED になり、attach が可能になる。
   */
  markActive(
    initialTools: DiscoveredMCPTool[],
    initialPrompts: DiscoveredMCPPrompt[],
    // Required (no `= []` default): an omitted arg would silently wipe a
    // server's resources from session registries via `applyResources([])`.
    // 日本語: 必須引数（`= []` の既定値なし）。省略されると `applyResources([])` 経由で
    // セッションのレジストリからサーバーのリソースが黙って消されてしまうため。
    initialResources: DiscoveredMCPResource[],
  ): void {
    // never resurrect a
    // torn-down entry. `forceShutdown` may run concurrently with the
    // unpooled connect/discover window in `createUnpooledConnection`;
    // without this guard, `markActive` would overwrite `state='closed'`
    // back to `'active'`, letting `attach()` succeed against a
    // disconnected client.
    // 日本語: 破棄済みのエントリを決して蘇らせない。`forceShutdown` は
    // `createUnpooledConnection` の非プール接続/ディスカバリー中に並行して走りうる。
    // このガードが無いと `markActive` が `state='closed'` を `'active'` に上書きし、
    // 切断済みのクライアントに対して `attach()` が成功してしまう。
    if (this.state === 'closed' || this.state === 'failed') return;
    this.toolsSnapshot = initialTools;
    this.promptsSnapshot = initialPrompts;
    this.resourcesSnapshot = initialResources;
    this.state = 'active';
    this.localStatus = MCPServerStatus.CONNECTED;
    this.updateGlobalStatus();
  }

  /**
   * Attach a session subscriber. Returns the `PooledConnection`
   * handle for the caller to interact with (events, release).
   *
   * Snapshot replay : immediately invokes
   * `view.applyTools` / `view.applyPrompts` with the current
   * snapshots so the new subscriber doesn't miss state captured
   * between in-flight discover completion and this attach.
   *
   * Cancels drain timer (entry is no longer idle).
   *
   * 日本語
   * セッションの購読者を接続する。呼び出し側がやり取り（イベント、release）に使う
   * `PooledConnection` ハンドルを返す。
   *
   * スナップショットの再生: 現在のスナップショットで即座に `view.applyTools` /
   * `view.applyPrompts` を呼び、実行中のディスカバリー完了からこの attach までの間に
   * 確定した状態を新しい購読者が取りこぼさないようにする。
   *
   * ドレインタイマーを解除する（エントリはもうアイドルではない）。
   *
   * 【補足】再生（applyTools 等）が失敗した場合はロールバックする:
   * 新規参加なら refs/subscribers から取り除いて view.teardown()、既存の再 attach なら
   * 以前のビュー/ハンドルに戻し、state も元に戻して（draining だった場合はドレインを再開）
   * エラーを再 throw する。中途半端な参照が残って永遠にドレインされない事態を防ぐ。
   */
  attach(
    sessionId: string,
    view: SessionMcpView,
    opts?: { skipReplay?: boolean; release?: () => void },
  ): PooledConnection {
    if (this.state === 'closed' || this.state === 'failed') {
      throw new Error(
        `Cannot attach to PoolEntry ${this.id} in state ${this.state}`,
      );
    }
    const previousState = this.state;
    const hadRef = this.refs.has(sessionId);
    const previousView = this.subscribers.get(sessionId);
    const previousHandle = this.subscriberHandles.get(sessionId);
    this.refs.add(sessionId);
    this.subscribers.set(sessionId, view);
    this.cancelDrainTimer();
    if (this.state === 'draining') this.state = 'active';

    // Snapshot replay: synchronously apply current state so the new
    // view doesn't see a transient empty state.
    //
    // `skipReplay` is reserved for callers that have already projected the
    // snapshot into their registries. Current pooled and unpooled acquisition
    // paths both replay here so SessionMcpView remains authoritative.
    //
    // 日本語
    // スナップショットの再生: 新しいビューが一時的な空状態を見ないよう、現在の状態を
    // 同期的に適用する。
    //
    // `skipReplay` は、スナップショットを既に自分のレジストリへ投影済みの呼び出し側のために
    // 予約されている。現在のプール/非プールどちらの取得経路もここで再生するので、
    // SessionMcpView が正となる状態を保つ。
    if (this.state === 'active' && opts?.skipReplay !== true) {
      try {
        view.applyTools(this.toolsSnapshot);
        view.applyPrompts(this.promptsSnapshot);
        view.applyResources(this.resourcesSnapshot);
      } catch (err) {
        if (!hadRef) {
          this.refs.delete(sessionId);
          this.subscribers.delete(sessionId);
          this.subscriberHandles.delete(sessionId);
          try {
            view.teardown();
          } catch {
            /* best effort rollback （ベストエフォートのロールバック） */
          }
        } else if (previousView) {
          this.subscribers.set(sessionId, previousView);
          if (previousHandle) {
            this.subscriberHandles.set(sessionId, previousHandle);
          }
        }
        if (previousState === 'draining' && this.refs.size === 0) {
          this.startDrainTimer(this.opts.drainDelayMs);
        } else {
          this.state = previousState;
        }
        debugLogger.error(
          `Snapshot replay failed for ${sessionId}/${this.serverName}: ${String(err)}`,
        );
        throw err;
      }
    }

    const handle = new PooledConnectionImpl(this, sessionId, opts?.release);
    this.subscriberHandles.set(sessionId, handle);
    return handle;
  }

  /**
   * Refresh one attached session's metadata without reconnecting the shared
   * transport. The view owns filtering and per-session tool decoration; the
   * entry remains the single source of truth for discovery snapshots.
   *
   * 日本語
   * 共有トランスポートを再接続せずに、接続済みの 1 セッションのメタデータを更新する。
   * フィルタリングとセッション単位のツール装飾はビューが担当し、ディスカバリーの
   * スナップショットはエントリが唯一の正（single source of truth）であり続ける。
   * 【補足】view.updateConfig() が false（変化なし）を返したら何もしない。
   * 変化があり active なら、現スナップショットを再適用して新しいフィルター設定を反映する。
   */
  updateSessionConfig(sessionId: string, cfg: MCPServerConfig): void {
    if (this.isTerminated()) {
      throw new Error(
        `Cannot update config on PoolEntry ${this.id} in state ${this.state}`,
      );
    }
    const view = this.subscribers.get(sessionId);
    if (!view) {
      throw new Error(
        `Cannot update config for detached session ${sessionId} on PoolEntry ${this.id}`,
      );
    }
    if (!view.updateConfig(cfg)) return;
    if (this.state === 'active') {
      view.applyTools(this.toolsSnapshot);
      view.applyPrompts(this.promptsSnapshot);
      view.applyResources(this.resourcesSnapshot);
    }
  }

  /**
   * Detach a session subscriber. Tears down the subscriber's
   * registrations via `view.teardown()` and removes the ref.
   * Caller (pool) starts the drain timer when `refs.size === 0`.
   *
   * 日本語
   * セッションの購読者を切り離す。`view.teardown()` で購読者の登録を片付け、参照を外す。
   * `refs.size === 0` になったらドレインタイマーを開始するのは呼び出し側（プール）の役目。
   */
  detach(sessionId: string): void {
    const view = this.subscribers.get(sessionId);
    if (view) {
      try {
        view.teardown();
      } catch (err) {
        debugLogger.error(
          `View teardown failed for ${sessionId}/${this.serverName}: ${String(err)}`,
        );
      }
    }
    this.subscribers.delete(sessionId);
    this.subscriberHandles.delete(sessionId);
    this.refs.delete(sessionId);
  }

  /**
   * Start the grace-period drain timer. Cancelled by subsequent
   * `attach()`. Fires `forceShutdown()` on expiry.
   *
   * 日本語
   * 猶予期間のドレインタイマーを開始する。その後の `attach()` で解除され、
   * 満了すると `forceShutdown()` を発火する。
   * 【補足】タイマーは 2 本: drainTimer（毎回張り直す短い猶予、既定 30 秒）と
   * maxIdleTimer（最初のアイドル時だけ張る長いハードキャップ、既定 5 分）。
   */
  startDrainTimer(delayMs: number): void {
    this.cancelDrainTimer();
    this.state = 'draining';
    // Track first-idle time for the hard MAX_IDLE cap; only set if
    // not already idle (don't reset on flap).
    // 日本語: MAX_IDLE のハードキャップ用に最初のアイドル時刻を記録する。まだアイドルで
    // ない場合だけ設定する（ばたつきでリセットしない）。
    if (this.firstIdleAt === undefined) {
      this.firstIdleAt = Date.now();
      this.maxIdleTimer = setTimeout(() => {
        // the C2 fix
        // intentionally lets `maxIdleTimer` survive attach/detach
        // flap so the hard cap measures wall-clock from FIRST idle
        // — but the timer's fire-action must still respect current
        // refs. Pre-fix: a session re-attached inside the 30s drain
        // grace, used the entry for 4+ minutes, then `maxIdleTimer`
        // (started at the first detach) fired and force-closed an
        // actively-used entry. The session would then permanently
        // lose this server's tools because nothing re-acquires from
        // outside — `discoverAllMcpToolsViaPool` only runs at
        // discovery-pass boundaries and pool-mode disables health
        // checks. Now: if there are active refs, the timer is a
        // no-op that resets `firstIdleAt` so the next idle window
        // gets a fresh hard cap.
        //
        // 日本語
        // C2 修正は意図的に `maxIdleTimer` を attach/detach のばたつきをまたいで生かし、
        // ハードキャップが「最初の」アイドルからの実時間を測るようにしている — ただし
        // タイマーの発火時の動作は、その時点の refs を尊重しなければならない。
        // 修正前: セッションが 30 秒のドレイン猶予内に再接続し 4 分以上エントリを使った後、
        // （最初の detach で開始した）`maxIdleTimer` が発火して使用中のエントリを強制クローズしていた。
        // 外部から再取得する仕組みが無いため、そのセッションはこのサーバーのツールを永久に
        // 失う — `discoverAllMcpToolsViaPool` はディスカバリーの区切りでしか走らず、
        // プールモードではヘルスチェックが無効。現在は: アクティブな refs があれば
        // タイマーは何もせず `firstIdleAt` をリセットし、次のアイドル期間に新しい
        // ハードキャップが適用されるようにする。
        if (this.refs.size > 0) {
          debugLogger.debug(
            `PoolEntry ${this.id} max-idle reached but ${this.refs.size} ` +
              `sessions active; deferring close, resetting first-idle window`,
          );
          this.maxIdleTimer = undefined;
          this.firstIdleAt = undefined;
          return;
        }
        debugLogger.warn(
          `PoolEntry ${this.id} hit MAX_IDLE_MS (${this.opts.maxIdleMs}ms); force-closing`,
        );
        void this.forceShutdown('max_idle');
      }, this.opts.maxIdleMs);
      // Don't block process exit.
      // プロセスの終了を妨げない（タイマーだけが残っていても Node が終了できるようにする）。
      this.maxIdleTimer.unref?.();
    }
    this.drainTimer = setTimeout(() => {
      void this.forceShutdown('drain_timer');
    }, delayMs);
    this.drainTimer.unref?.();
  }

  cancelDrainTimer(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    // the maxIdle hard
    // cap is intentionally NEVER reset by attach/detach flap. Pre-fix
    // this code cleared `maxIdleTimer` + `firstIdleAt` whenever
    // `refs.size > 0`, but `attach()` adds the ref BEFORE calling
    // `cancelDrainTimer`, so the condition was always true and the
    // hard cap got reset on every attach — completely defeating its
    // purpose (per design: "started at first idle and NEVER
    // reset"). Now `cancelDrainTimer` only cancels the drain grace
    // timer; the maxIdle timer survives the entire entry lifetime
    // and is only cleared by `forceShutdown` (which is the entry's
    // terminal transition).
    //
    // 日本語
    // maxIdle のハードキャップは attach/detach のばたつきで意図的に「決して」リセットしない。
    // 修正前は `refs.size > 0` のたびに `maxIdleTimer` と `firstIdleAt` をクリアしていたが、
    // `attach()` は `cancelDrainTimer` を呼ぶ「前に」参照を追加するので条件は常に真になり、
    // attach のたびにハードキャップがリセットされて目的が完全に失われていた
    // （設計: 「最初のアイドルで開始し、決してリセットしない」）。現在 `cancelDrainTimer` は
    // ドレイン猶予のタイマーだけを解除し、maxIdle タイマーはエントリの生存期間中ずっと残り、
    // `forceShutdown`（エントリの終端遷移）でのみクリアされる。
    // 【補足】例外として doRestartInner() と無言切断の経路（statusChangeListener）も
    // maxIdleTimer を明示的にクリアする。
  }

  /**
   * Force shutdown of this entry. Disconnects the client (caller is
   * responsible for descendant pid sweep BEFORE calling this — see
   * commit 3's `pid-descendants` integration in
   * `McpTransportPool.shutdownEntry`).
   *
   * Idempotent: repeated calls no-op once state === `closed` or
   * `failed`.
   *
   * 日本語
   * このエントリを強制的に終了する。クライアントを切断する（子孫 pid の掃除は、これを
   * 呼ぶ「前に」呼び出し側が行う責任がある — `McpTransportPool.shutdownEntry` における
   * コミット 3 の `pid-descendants` 統合を参照）。
   *
   * 冪等: state が `closed` または `failed` になった後の呼び出しは何もしない。
   *
   * 【注意: 実装との差異】現在の実装では、子孫 pid の掃除はこのメソッド内の
   * sweepAndDisconnect() が行っており、呼び出し側の責任にはなっていない。
   * 【補足】手順: (1) 同期的に state='closed'・DISCONNECTED にして並行 attach を拒否 →
   * (2) タイマーとステータスリスナーを解除 → (3) disconnected イベント発行 →
   * (4) 全購読者を detach → (5) await で孫プロセス掃除＋切断 → (6) グローバル状態更新 →
   * (7) onClosed でプールから除去。
   */
  async forceShutdown(
    reason: 'drain_timer' | 'max_idle' | 'manual',
  ): Promise<void> {
    if (this.state === 'closed' || this.state === 'failed') return;
    // flip state to
    // `'closed'` SYNCHRONOUSLY before any await. Pre-fix this
    // assignment lived at line 361, after `await listDescendantPids`
    // and `await client.disconnect()` — during those yields a
    // concurrent `acquire` would call `attach()`, which only
    // rejects 'closed'/'failed', and would return a handle to an
    // entry mid-teardown (zombie connection). Now any concurrent
    // attach sees 'closed' immediately and rejects.
    // 日本語: await の前に state を「同期的に」`'closed'` にする。修正前はこの代入が
    // line 361 にあり、`await listDescendantPids` と `await client.disconnect()` の後だった —
    // その間の yield 中に並行する `acquire` が `attach()`（'closed'/'failed' しか拒否しない）を
    // 呼ぶと、破棄途中のエントリへのハンドル（ゾンビ接続）が返されていた。現在は並行する
    // attach は即座に 'closed' を見て拒否する。
    this.state = 'closed';
    // missed sibling of
    // C4 fix. Pre-fix `localStatus = DISCONNECTED` happened AFTER
    // `await sweepAndDisconnect` — during that async yield,
    // `getSnapshot()` / `aggregateStatusByName` reading
    // `entry.getLocalStatus()` still returned `CONNECTED` for an
    // entry mid-teardown. Set it synchronously alongside `state` so
    // any concurrent reader sees a consistent (closed, disconnected)
    // pair.
    // 日本語: C4 修正で漏れていた兄弟ケース。修正前は `localStatus = DISCONNECTED` が
    // `await sweepAndDisconnect` の「後」だったため、その非同期 yield 中に
    // `getSnapshot()` / `aggregateStatusByName` が `entry.getLocalStatus()` を読むと、
    // 破棄途中のエントリについてまだ `CONNECTED` が返っていた。`state` と同時に同期的に
    // 設定し、並行する読み手が一貫した（closed, disconnected）の組を見るようにする。
    this.localStatus = MCPServerStatus.DISCONNECTED;
    this.suppressNextStatusEcho = true;
    this.cancelDrainTimer();
    if (this.maxIdleTimer) {
      clearTimeout(this.maxIdleTimer);
      this.maxIdleTimer = undefined;
    }
    // Detach the module-level status listener now that this entry
    // is terminal — leaving it attached would leak across entry
    // recreation.
    // 日本語: このエントリは終端状態になったので、モジュールレベルのステータスリスナーを解除する
    // — 付けたままだとエントリ再作成をまたいでリークする。
    if (this.statusChangeListener) {
      removeMCPStatusChangeListener(this.statusChangeListener);
      this.statusChangeListener = undefined;
    }
    // Notify any remaining subscribers BEFORE disconnecting so
    // pending callTool promises can route to MCPCallInterruptedError.
    // 日本語: 切断「前に」残りの購読者へ通知し、保留中の callTool の Promise を
    // MCPCallInterruptedError に振り向けられるようにする。
    this.emit({
      kind: 'disconnected',
      serverName: this.serverName,
      generation: this._generation,
      reason: 'transport_closed',
    });
    // Tear down all subscriber views in case the pool didn't
    // releaseSession explicitly (defense in depth).
    // 日本語: プールが明示的に releaseSession しなかった場合に備え、全購読者ビューを破棄する（多層防御）。
    for (const [sid] of this.subscribers) {
      this.detach(sid);
    }
    // SIGTERM descendant
    // processes + disconnect via the shared `sweepAndDisconnect`
    // helper. Wrapper processes (`npx`, `uvx`, `pnpm dlx`) spawn the
    // actual server as a grandchild; killing only the wrapper via
    // `client.disconnect()` alone would leak the real server. The
    // helper unifies the sweep+disconnect pattern across
    // `forceShutdown` AND `doRestart` (both pre- and failure-
    // paths) so future changes to either step happen in one place.
    // 日本語: 共通ヘルパー `sweepAndDisconnect` で子孫プロセスへの SIGTERM と切断を行う。
    // ラッパープロセス（`npx`、`uvx`、`pnpm dlx`）は実際のサーバーを孫プロセスとして起動するため、
    // `client.disconnect()` だけでラッパーを止めると本物のサーバーが漏れる。このヘルパーは
    // `forceShutdown` と `doRestart`（事前・失敗の両経路）の掃除＋切断パターンを統一し、
    // どちらの手順を将来変える場合も 1 か所で済むようにしている。
    await this.sweepAndDisconnect(reason);
    // state + localStatus already set synchronously above.
    // Just propagate the now-stable status into
    // the module-global map for cross-name aggregators.
    // 日本語: state と localStatus は上で同期的に設定済み。ここでは確定したステータスを、
    // 名前横断の集約者のためにモジュールグローバルな Map へ反映するだけ。
    this.updateGlobalStatus();
    this.onClosed(this.id);
  }

  /**
   * shared sweep +
   * disconnect helper used by `forceShutdown` AND `doRestart` (both
   * pre-call and failure path). Pre-fix the same try/catch pair was
   * duplicated 3 ways with different log levels — drift target.
   *
   * Order matters: descendant pids SIGTERMed BEFORE
   * `client.disconnect()` so wrapper grandchildren (`npx`, `uvx`,
   * `pnpm dlx`) get killed before their parent's transport closes.
   * Best-effort throughout: per-pid failures tolerated by
   * `sigtermPids`'s ESRCH-tolerant loop; pid lookup returns
   * undefined for remote transports / already-exited stdio children.
   *
   * Log levels: pid-sweep failure at `warn`
   * (operator should investigate orphan-process pressure);
   * disconnect failure at `error` (a stuck disconnect is rarer and
   * usually indicates a transport bug worth surfacing). Pre-
   * `doRestart` had logged both at `debug` — production
   * observability gap that masked PID exhaustion.
   *
   * now returns a `SweepResult` so the
   * silent-drop fire-and-forget caller (which `void`-discards the
   * promise and would otherwise lose the orphan-process-pressure
   * signal entirely) can chain a structured warn log when either pid
   * sweep threw or `sigtermPids` partially signaled. The `forceShutdown`
   * and `doRestart` callers continue to ignore the return value (their
   * caller-side `await` discards it) — those paths already carry rich
   * error signals via their own catches and don't need the extra
   * surface. The internal log lines stay unchanged for backward
   * compat with existing log-tail tooling.
   *
   * 日本語
   * `forceShutdown` と `doRestart`（事前呼び出しと失敗経路の両方）で使う、掃除＋切断の
   * 共通ヘルパー。修正前は同じ try/catch の組がログレベル違いで 3 か所に重複しており、
   * ずれの温床だった。
   *
   * 順序が重要: 子孫 pid への SIGTERM を `client.disconnect()` より「前に」送り、
   * ラッパーの孫プロセス（`npx`、`uvx`、`pnpm dlx`）を親のトランスポートが閉じる前に止める。
   * 全体がベストエフォート: pid ごとの失敗は `sigtermPids` の ESRCH 許容ループが吸収し、
   * pid 取得はリモートトランスポートや既に終了した stdio の子では undefined を返す。
   *
   * ログレベル: pid 掃除の失敗は `warn`（運用者が孤児プロセスの増加を調査すべき）、
   * 切断の失敗は `error`（切断が詰まるのはまれで、通常は表に出すべきトランスポートの
   * バグを示す）。以前の `doRestart` は両方を `debug` で出しており、PID 枯渇を覆い隠す
   * 本番環境での観測上の穴になっていた。
   *
   * 現在は `SweepResult` を返すので、無言切断時の撃ちっぱなしの呼び出し側（Promise を
   * `void` で捨てるため、そのままでは孤児プロセスの兆候が完全に失われる）が、pid 掃除が
   * throw した場合や `sigtermPids` が部分的にしか送れなかった場合に構造化 warn ログを
   * 連結できる。`forceShutdown` と `doRestart` の呼び出し側は引き続き戻り値を無視する
   * （呼び出し側の `await` が捨てる）— それらの経路は自前の catch で十分なエラー情報を
   * 持っており、追加の情報は不要。既存のログ追跡ツールとの後方互換のため、内部の
   * ログ行は変えていない。
   */
  private async sweepAndDisconnect(reason: string): Promise<SweepResult> {
    const result: SweepResult = {};
    try {
      const rootPid = this.client.getTransportPid?.();
      if (rootPid !== undefined) {
        const descendants = await listDescendantPids(rootPid);
        if (descendants.length > 0) {
          result.descendantsFound = descendants.length;
          result.descendantsSignaled = sigtermPids(descendants);
          debugLogger.debug(
            `Sent SIGTERM to ${result.descendantsSignaled}/${descendants.length} descendants ` +
              `of pid ${rootPid} for ${this.id} (${reason})`,
          );
        }
      }
    } catch (err) {
      result.pidSweepError =
        err instanceof Error ? err : new Error(String(err));
      debugLogger.warn(
        `Descendant pid sweep failed for ${this.id} (${reason}): ${String(
          err,
        )}. Proceeding with disconnect.`,
      );
    }
    try {
      await this.client.disconnect();
    } catch (err) {
      // Disconnect failure is rare (usually a transport bug worth
      // surfacing) and gets a structured error log here. No
      // SweepResult field captures this — the silent-drop chain
      // doesn't gate the outer warn on it (the inner error log
      // already gives operators the signal), and forceShutdown /
      // doRestart callers ignore the return entirely.
      // Note: was previously stored on `SweepResult.disconnectError`
      // but had no reader — removed as dead data.
      // 日本語: 切断の失敗はまれ（通常は表に出すべきトランスポートのバグ）なので、ここで
      // 構造化 error ログを出す。SweepResult にはこれを表すフィールドは無い — 無言切断の連結処理は
      // 外側の warn の判断にこれを使わず（内側の error ログで運用者には十分伝わる）、
      // forceShutdown / doRestart の呼び出し側は戻り値自体を無視するため。
      // 注: 以前は `SweepResult.disconnectError` に格納していたが、読み手がいなかったので
      // 死んだデータとして削除した。
      debugLogger.error(
        `client.disconnect failed for ${this.id} (${reason}): ${String(err)}`,
      );
    }
    return result;
  }

  /**
   * Manual restart: disconnect + reconnect + re-discover. Coalesces
   * concurrent calls into a single in-flight promise so the restart
   * route and a parallel health-monitor reconnect can't race.
   *
   * 日本語
   * 手動再起動: 切断 + 再接続 + 再ディスカバリー。並行した呼び出しを 1 つの実行中
   * Promise にまとめ（coalesce）、再起動ルートと並行するヘルスモニターの再接続が
   * 競合しないようにする。
   * 【補足】呼び出し元は packages/core/src/tools/mcp-transport-pool.ts の restartByName()
   * （HTTP の `POST /workspace/mcp/<name>/restart` 経由）。`.finally()` で完了時に
   * restartInFlight をクリアするので、次の restart() は新しく実行される。
   */
  async restart(): Promise<void> {
    if (this.restartInFlight) return this.restartInFlight;
    this.restartInFlight = this.doRestart().finally(() => {
      this.restartInFlight = undefined;
    });
    return this.restartInFlight;
  }

  private async doRestart(): Promise<void> {
    if (this.state === 'closed' || this.state === 'failed') {
      throw new Error(
        `Cannot restart PoolEntry ${this.id} in state ${this.state}`,
      );
    }
    // set
    // the in-progress flag SYNCHRONOUSLY at the top of doRestart so
    // the listener (which fires synchronously inside the
    // upcoming `client.disconnect()` → `updateMCPServerStatus` chain)
    // skips its 'failed' transition for this entry's intentional
    // mid-restart disconnect. `restartInFlight` is set by the outer
    // `restart()` wrapper AFTER doRestart returns its Promise — too
    // late to gate the synchronous listener fire. Cleared by the
    // `finally` wrapper around `doRestartInner` (pre-fix
    // this comment said "Cleared in the success-path tail
    // AND every throw path below", but the actual mechanism is
    // try/finally — there are no per-path manual clears).
    //
    // 日本語
    // doRestart の先頭で進行中フラグを「同期的に」立て、（この後の `client.disconnect()` →
    // `updateMCPServerStatus` の連鎖の中で同期的に発火する）リスナーが、このエントリの
    // 意図的な再起動途中の切断に対して 'failed' 遷移をスキップするようにする。
    // `restartInFlight` は外側の `restart()` ラッパーが doRestart の Promise を受け取った
    // 「後で」設定するので、同期的なリスナー発火を止めるには遅すぎる。
    // クリアは `doRestartInner` を囲む `finally` で行う（修正前このコメントは「成功経路の末尾と
    // 以下のすべての throw 経路でクリアする」と書いていたが、実際の仕組みは try/finally で、
    // 経路ごとの手動クリアは無い）。
    this.restartInProgress = true;
    try {
      return await this.doRestartInner();
    } finally {
      this.restartInProgress = false;
    }
  }

  private async doRestartInner(): Promise<void> {
    // restart
    // supersedes drain. Pre-fix the entry could be in `'draining'`
    // state (refs=0, both `drainTimer` AND `maxIdleTimer` running)
    // when `restartByName` arrived; either timer firing during
    // `doRestart`'s awaits would call `forceShutdown` → entry
    // removed from `pool.entries`, subscribers detached. Then
    // `doRestart` resumes with `client.connect()` spawning a fresh
    // subprocess the pool no longer tracks. The drain fix cancelled
    // `drainTimer` but missed the `maxIdleTimer` sibling —
    // its fire-action's `refs.size > 0` check still fails when refs
    // are 0 mid-restart. Cancel BOTH timers + reset `firstIdleAt`
    // so a future detach starts a fresh idle window, and transition
    // `'draining' → 'active'` so the restart completes atomically.
    //
    // 日本語
    // 再起動はドレインより優先する。修正前は `restartByName` が来たときにエントリが
    // `'draining'` 状態（refs=0 で `drainTimer` と `maxIdleTimer` の両方が稼働中）だと、
    // `doRestart` の await 中にどちらかのタイマーが発火して `forceShutdown` を呼び、
    // エントリが `pool.entries` から除去され購読者も離脱していた。その後 `doRestart` が再開し、
    // `client.connect()` でプールがもう追跡していない新しいサブプロセスを起動してしまう。
    // ドレインの修正は `drainTimer` を解除したが兄弟の `maxIdleTimer` を見落としていた —
    // その発火時の `refs.size > 0` チェックは再起動中 refs が 0 なので通らない。
    // 両方のタイマーを解除し `firstIdleAt` もリセットして次の detach で新しいアイドル期間が
    // 始まるようにし、`'draining' → 'active'` に遷移させて再起動を不可分に完了させる。
    //
    // 【補足】doRestartInner() の全体手順:
    //   1. タイマー解除・draining→active
    //   2. 世代番号を +1 し disconnected(reason='restart') を発行
    //   3. 旧トランスポートを掃除＋切断
    //   4. タイムアウト付きで connect + discoverAndReturn（失敗なら failed へ遷移して throw）
    //   5. 世代ガード / 状態ガード（別の再起動や forceShutdown に追い越されたら掃除して throw）
    //   6. スナップショット更新 → 全購読者ビューへ再適用 → CONNECTED に更新
    //   7. reconnected / toolsChanged / promptsChanged / resourcesChanged を発行
    this.cancelDrainTimer();
    if (this.maxIdleTimer) {
      clearTimeout(this.maxIdleTimer);
      this.maxIdleTimer = undefined;
    }
    this.firstIdleAt = undefined;
    if (this.state === 'draining') {
      this.state = 'active';
    }
    const oldGen = this._generation;
    this._generation += 1;
    this.emit({
      kind: 'disconnected',
      serverName: this.serverName,
      generation: oldGen,
      reason: 'restart',
    });
    // sweep +
    // disconnect via the shared `sweepAndDisconnect` helper. Pre-fix
    // `client.disconnect` alone killed only the wrapper (npx /
    // uvx / pnpm dlx), letting the actual MCP server grandchild
    // survive as an orphan. The helper mirrors `forceShutdown`'s
    // sweep + disconnect with identical log levels (warn for sweep
    // failures, error for disconnect failures).
    // 日本語: 共通ヘルパー `sweepAndDisconnect` で掃除＋切断する。修正前は `client.disconnect` だけで
    // ラッパー（npx / uvx / pnpm dlx）しか止まらず、実際の MCP サーバーの孫プロセスが孤児として
    // 生き残っていた。このヘルパーは `forceShutdown` の掃除＋切断と同じログレベル
    // （掃除の失敗は warn、切断の失敗は error）で動く。
    await this.sweepAndDisconnect('restart');
    // wrap connect +
    // discover in try/catch. Pre-fix a thrown `client.connect()` or
    // `client.discoverAndReturn()` propagated up to `restartByName`
    // but left the entry in zombie state: `localStatus` still
    // CONNECTED (never updated on the failure path), `state` still
    // `active`, snapshot pointing at the pre-restart tools — pool
    // snapshot lies, subsequent acquires reuse the broken entry.
    // On failure: transition to `'failed'` terminal state so
    // `aggregateStatusByName` reflects reality and the next
    // `pool.acquire` for this fingerprint spawns a fresh entry.
    // 日本語: connect + discover を try/catch で囲む。修正前は `client.connect()` や
    // `client.discoverAndReturn()` が throw すると `restartByName` まで伝播する一方、エントリは
    // ゾンビ状態のまま残っていた: `localStatus` は CONNECTED のまま（失敗経路で更新されない）、
    // `state` は `active` のまま、スナップショットは再起動前のツールを指したまま — プールの
    // スナップショットは嘘をつき、以後の acquire は壊れたエントリを再利用する。
    // 失敗時は `'failed'` 終端状態に遷移し、`aggregateStatusByName` が実態を反映し、
    // この指紋での次の `pool.acquire` が新規エントリを spawn するようにする。
    let snap: {
      tools: DiscoveredMCPTool[];
      prompts: DiscoveredMCPPrompt[];
      resources: DiscoveredMCPResource[];
    };
    try {
      // bound the
      // restart's connect+discover with the same wall-clock timeout
      // `spawnEntry` uses. Pre-fix a hung server during a
      // restart blocked `restartInFlight` indefinitely; because
      // `restart()` coalesces concurrent callers onto the same
      // promise, every subsequent restart attempt also hung forever
      // and the HTTP restart-route handler never returned. The
      // timeout falls through to the existing catch (which sweeps
      // descendants and transitions to `'failed'`).
      // 日本語: 再起動の connect + discover を、`spawnEntry` と同じ実時間タイムアウトで制限する。
      // 修正前は再起動中にサーバーがハングすると `restartInFlight` が無期限にブロックされ、
      // `restart()` は並行呼び出しを同じ Promise にまとめるので、以後の再起動もすべて永遠に
      // ハングし、HTTP の再起動ルートハンドラーが応答を返さなかった。タイムアウトは既存の
      // catch（子孫を掃除して `'failed'` に遷移する）に流れる。
      // 【補足】`(async () => { ... })()` は即時実行の async 関数（IIFE）で、複数の await を
      // 1 つの Promise にまとめて runWithTimeout に渡すための書き方。
      const timeoutMs = discoveryTimeoutFor(this.cfg);
      snap = await runWithTimeout(
        (async () => {
          await this.client.connect();
          // pool
          // restart path opts out of applyConfigFilters; per-session
          // SessionMcpView is the authoritative filter (mirrors the
          // pool spawn path in mcp-transport-pool.ts).
          // 日本語: プールの再起動経路は applyConfigFilters を使わない。セッションごとの
          // SessionMcpView が正のフィルターとなる（mcp-transport-pool.ts のプール spawn 経路と同じ）。
          return this.client.discoverAndReturn(this.cliConfig, {
            applyConfigFilters: false,
          });
        })(),
        timeoutMs,
        `pool restart for ${this.id} ` +
          `(pool will roll back the restart and free its budget slot)`,
      );
    } catch (err) {
      debugLogger.error(
        `Restart of ${this.id} failed at connect/discover: ${String(err)}. Transitioning to 'failed'.`,
      );
      // the failure
      // catch previously skipped the descendant pid sweep, leaving
      // grandchildren of the partially-spawned new transport (npx /
      // uvx wrappers that finished the prelude before connect or
      // discover threw) as orphans. `sweepAndDisconnect` here
      // targets the NEW transport's pid (the OLD transport was
      // already disconnected pre-attempt). Best-effort; per-pid
      // failures tolerated by sigtermPids inside the helper.
      // 日本語: 以前の失敗時 catch は子孫 pid の掃除を飛ばしており、部分的に起動した新しい
      // トランスポートの孫プロセス（connect や discover が throw する前に前処理を終えた
      // npx / uvx ラッパー）が孤児として残っていた。ここでの `sweepAndDisconnect` は「新しい」
      // トランスポートの pid が対象（古いトランスポートは試行前に切断済み）。
      // ベストエフォート。pid ごとの失敗はヘルパー内の sigtermPids が吸収する。
      await this.sweepAndDisconnect('restart_failed');
      this.state = 'failed';
      this.localStatus = MCPServerStatus.DISCONNECTED;
      this.suppressNextStatusEcho = true;
      this.updateGlobalStatus();
      // Detach the status listener — terminal state mirrors forceShutdown.
      // ステータスリスナーを解除する — 終端状態での処理は forceShutdown と同じ。
      if (this.statusChangeListener) {
        removeMCPStatusChangeListener(this.statusChangeListener);
        this.statusChangeListener = undefined;
      }
      this.emit({
        kind: 'failed',
        serverName: this.serverName,
        generation: this._generation,
        lastError: err instanceof Error ? err.message : String(err),
      });
      // Detach all subscribers since the entry is terminal — they'll
      // get the `failed` event above and remove this server's tools
      // from their session registries via SessionMcpView.teardown.
      // 日本語: エントリは終端状態なので全購読者を離脱させる — 購読者は上の `failed` イベントを
      // 受け取り、SessionMcpView.teardown でセッションのレジストリからこのサーバーのツールを除去する。
      for (const [sid] of this.subscribers) {
        this.detach(sid);
      }
      this.onClosed(this.id);
      throw err;
    }
    // Generation guard: if a second restart raced in, drop our results.
    //
    // also sweep the
    // newly-spawned transport before returning. `client.connect()`
    // above already spawned the new subprocess (npx/uvx/pnpm dlx
    // wrapper + MCP server grandchild); the OLD transport was
    // disconnected via `sweepAndDisconnect('restart')` pre-attempt,
    // so the new spawn would otherwise leak as net-new orphans. Same
    // class of leak that prior fixes were designed to prevent;
    // applying their pattern here closes the gap on the
    // generation-superseded path.
    //
    // 日本語
    // 世代ガード: 2 つ目の再起動が割り込んできた場合は、自分の結果を捨てる。
    //
    // 戻る前に、新しく起動したトランスポートも掃除する。上の `client.connect()` は既に
    // 新しいサブプロセス（npx/uvx/pnpm dlx のラッパー + MCP サーバーの孫）を起動している。
    // 古いトランスポートは試行前に `sweepAndDisconnect('restart')` で切断済みなので、
    // そのままでは新しい起動分がまるごと孤児として漏れる。以前の修正が防ごうとしたのと
    // 同じ種類のリークであり、そのパターンをここに適用して世代追い越し経路の穴を塞ぐ。
    // 【補足】restart() は並行呼び出しをまとめるため通常は起きないが、防御的なチェック。
    if (oldGen + 1 !== this._generation) {
      // throw rather
      // than return silently. `restartByName`'s try/catch translates
      // the throw into `{restarted: false, reason: <message>}` on the
      // HTTP response. Pre-fix the void return resolved `restart()`
      // successfully → `restartByName` reported `{restarted: true}`
      // even though the snapshot was discarded and (on the state-
      // guard path) the entry was force-shut-down mid-restart.
      // Operators saw "restart succeeded" while sessions silently
      // lost the server. Sweep the new transport before throwing so
      // the leak fix still holds.
      // 日本語: 黙って return せず throw する。`restartByName` の try/catch がこの throw を
      // HTTP 応答の `{restarted: false, reason: <message>}` に変換する。修正前は void の return で
      // `restart()` が正常に解決 → スナップショットは捨てられ（状態ガード経路では）エントリが
      // 再起動途中に強制終了されていたのに `restartByName` は `{restarted: true}` を報告していた。
      // 運用者は「再起動成功」と見る一方、セッションは黙ってサーバーを失っていた。
      // リーク修正を維持するため、throw の前に新しいトランスポートを掃除する。
      await this.sweepAndDisconnect('restart_superseded');
      throw new Error(
        `Restart of ${this.id} superseded by newer generation; ` +
          `discarded stale snapshot + swept new transport.`,
      );
    }
    // state guard
    // after the generation guard. If `forceShutdown` ran during any
    // of `doRestart`'s awaits (e.g., a `drainAll` mid-restart on
    // shutdown, or a sibling restart that triggered a transient
    // close), the entry is in `'closed'` / `'failed'` — writing
    // CONNECTED + emitting `reconnected` on a pool-evicted zombie
    // entry would leave subscribers thinking they're attached to a
    // healthy connection. Drop the snapshot AND sweep the new
    // transport (`client.connect()` already spawned
    // the new subprocess by the time we got here, so a silent
    // return would leak grandchildren).
    //
    // Fix: read `this.state` into a `currentState: PoolEntryState`
    // local. TypeScript's CFA narrows `this.state` along the
    // non-throwing path of the `try { connect; discover } catch`
    // (the catch sets `state='failed'` and throws) — so by the time
    // CFA reaches this line, the type is `'spawning' | 'active'`
    // and the comparison against `'closed'` / `'failed'` becomes a
    // TS2367 "no overlap" build error. The runtime guard is
    // semantically required (concurrent `forceShutdown` CAN mutate
    // state across `await` boundaries), but we have to defeat the
    // narrowing.
    // `this.state as PoolEntryState` re-widens the type — assignment
    // alone preserves the narrowing through the local variable, so a
    // cast is required to defeat CFA explicitly.
    //
    // 日本語
    // 世代ガードの後の状態ガード。`doRestart` のいずれかの await 中に `forceShutdown` が
    // 走った場合（例: シャットダウン時の再起動途中の `drainAll`、一時的なクローズを起こした
    // 兄弟の再起動）、エントリは `'closed'` / `'failed'` になっている — プールから除去済みの
    // ゾンビエントリに CONNECTED を書いて `reconnected` を発行すると、購読者は健全な接続に
    // 繋がっていると思い込む。スナップショットを捨て、新しいトランスポートも掃除する
    // （ここに来た時点で `client.connect()` は新しいサブプロセスを起動済みなので、
    // 黙って return すると孫プロセスが漏れる）。
    //
    // 修正: `this.state` を `currentState: PoolEntryState` のローカル変数に読み込む。
    // TypeScript の制御フロー解析（CFA）は `try { connect; discover } catch` の throw しない経路に
    // 沿って `this.state` を絞り込む（catch は `state='failed'` にして throw する）ため、この行に
    // 来た時点で型は `'spawning' | 'active'` になり、`'closed'` / `'failed'` との比較が
    // TS2367「重なりが無い」ビルドエラーになる。実行時のガードは意味的に必須だが
    // （並行する `forceShutdown` は `await` 境界をまたいで state を変えうる）、
    // 絞り込みを無効化しなければならない。
    // `this.state as PoolEntryState` で型を再び広げる — 代入だけではローカル変数を通じて
    // 絞り込みが保たれてしまうので、CFA を明示的に無効化するキャストが必要。
    // 【補足】TypeScript のコンパイラは await をまたいだ他の非同期処理による変更を考慮しない。
    // Java でいえば volatile なフィールドを読み直す意図を型システムに伝えるためのキャスト。
    const currentState = this.state as PoolEntryState;
    if (currentState === 'closed' || currentState === 'failed') {
      // Same rationale as the generation-guard branch
      // above): throw so `restartByName` reports
      // `{restarted: false, reason: <message>}` to the HTTP caller
      // instead of falsely reporting success on an aborted restart.
      // Sweep the new transport first so the leak fix still
      // covers the throw path.
      // 日本語: 上の世代ガードの分岐と同じ理由: throw して、中断された再起動について
      // 成功と偽らず、`restartByName` が HTTP 呼び出し元へ `{restarted: false, reason: <message>}` を
      // 返すようにする。リーク修正が throw 経路でも効くよう、先に新しいトランスポートを掃除する。
      await this.sweepAndDisconnect('restart_superseded');
      throw new Error(
        `Restart of ${this.id} aborted: entry state is ${currentState} ` +
          `(forceShutdown ran concurrently mid-restart). ` +
          `Snapshot discarded; new transport swept.`,
      );
    }
    this.toolsSnapshot = snap.tools;
    this.promptsSnapshot = snap.prompts;
    // Only overwrite the resource snapshot when the re-read returned
    // something: `discoverAndReturn` / `listMcpResources` swallow a transient
    // `resources/list` failure to [], so storing that empty snapshot would
    // make every session that attaches AFTER the restart receive zero
    // resources (the `SessionMcpView.applyResources` no-op only protects
    // already-attached sessions). Keeping the prior snapshot preserves
    // resources for new and existing subscribers alike. (Trade-off, as in
    // `McpClient.discover()`: a legitimate drop-to-zero keeps the stale set
    // until a non-empty re-read. Tools/prompts keep their existing behavior.)
    // 日本語: リソースのスナップショットは、再読み込みで何か返ってきたときだけ上書きする:
    // `discoverAndReturn` / `listMcpResources` は一時的な `resources/list` の失敗を [] として
    // 握りつぶすため、その空スナップショットを保存すると、再起動「後」に attach した全セッションが
    // リソース 0 件を受け取ることになる（`SessionMcpView.applyResources` の何もしない処理が守るのは
    // 既に接続済みのセッションだけ）。以前のスナップショットを保持すれば、新旧どちらの購読者も
    // リソースを維持できる。（トレードオフは `McpClient.discover()` と同じ: 本当に 0 件に減った場合も、
    // 空でない再読み込みがあるまで古い集合が残る。ツール/プロンプトは従来の挙動のまま。）
    if (snap.resources.length > 0) {
      this.resourcesSnapshot = snap.resources;
    }
    // subscribers don't
    // listen on the entry's EventEmitter, so emitting toolsChanged /
    // promptsChanged alone leaves session ToolRegistry instances
    // holding stale pre-restart registrations. Latent until commit 5
    // landed the restart HTTP route — now it's a correctness bug.
    // Iterate `this.subscribers` directly and re-apply the fresh
    // snapshots so each session's registry gets the new tools/prompts/
    // resources (SessionMcpView.applyTools handles the
    // remove-old-then-register-new contract internally).
    // 日本語: 購読者はエントリの EventEmitter を聞いていないので、toolsChanged / promptsChanged を
    // 発行するだけでは、セッションの ToolRegistry が再起動前の古い登録を持ったままになる。
    // コミット 5 で再起動 HTTP ルートが入るまでは潜在的だったが、今は正しさに関わるバグ。
    // `this.subscribers` を直接走査して新しいスナップショットを再適用し、各セッションの
    // レジストリが新しいツール/プロンプト/リソースを得るようにする（SessionMcpView.applyTools が
    // 「古いものを外してから新しいものを登録する」契約を内部で処理する）。
    // 【補足】1 つのビューの失敗が他のビューへの反映を止めないよう、ビューごとに try/catch する。
    for (const [sid, view] of this.subscribers) {
      try {
        view.applyTools(this.toolsSnapshot);
        view.applyPrompts(this.promptsSnapshot);
        view.applyResources(this.resourcesSnapshot);
      } catch (err) {
        debugLogger.error(
          `Restart fan-out to view ${sid}/${this.serverName} failed: ${String(
            err,
          )}`,
        );
      }
    }
    this.localStatus = MCPServerStatus.CONNECTED;
    this.suppressNextStatusEcho = true;
    this.updateGlobalStatus();
    this.emit({
      kind: 'reconnected',
      serverName: this.serverName,
      generation: this._generation,
    });
    this.emit({
      kind: 'toolsChanged',
      serverName: this.serverName,
      snapshot: this.toolsSnapshot,
      generation: this._generation,
    });
    this.emit({
      kind: 'promptsChanged',
      serverName: this.serverName,
      snapshot: this.promptsSnapshot,
      generation: this._generation,
    });
    this.emit({
      kind: 'resourcesChanged',
      serverName: this.serverName,
      snapshot: this.resourcesSnapshot,
      generation: this._generation,
    });
    // the
    // caller (pool's `restartByName`) is responsible for re-arming
    // the drain timer when `refs.size === 0` after restart. The
    // re-arm lives at the pool level rather than here so it uses the
    // pool's operator-configured `drainDelayMs` (e.g. tight 100ms in
    // tests) instead of `PoolEntry.opts.drainDelayMs` which falls
    // through to the entry's transport-default 30s. See
    // `mcp-transport-pool.ts:restartByName` for the re-arm site.
    //
    // 日本語
    // 再起動後に `refs.size === 0` ならドレインタイマーを張り直すのは、呼び出し側（プールの
    // `restartByName`）の責任。張り直しをここでなくプール側に置くのは、エントリのトランスポート
    // 既定値 30 秒になってしまう `PoolEntry.opts.drainDelayMs` ではなく、運用者が設定した
    // プールの `drainDelayMs`（例: テストでの 100ms）を使うため。張り直し箇所は
    // `mcp-transport-pool.ts:restartByName` を参照。
  }

  /**
   * Fire an event to all subscribers. Stays inside the entry's
   * EventEmitter so `PooledConnection.on('event', cb)` and
   * `removeListener` work correctly.
   *
   * iterate listeners
   * with per-listener try/catch instead of delegating to
   * `EventEmitter.emit` directly. Pre-fix a synchronous throw from
   * one session's listener (e.g. session A's view triggered an
   * exception) crashed the emit call — siblings B, C never received
   * the event. In `forceShutdown`'s emit-then-disconnect sequence
   * (line 449), one buggy listener could prevent subprocess
   * cleanup, budget slot release, and entry eviction for ALL
   * sessions sharing the entry. Now per-listener errors log to
   * debug and the iteration continues to the next listener.
   *
   * 日本語
   * 全購読者にイベントを送る。エントリの EventEmitter の中に留め、
   * `PooledConnection.on('event', cb)` と `removeListener` が正しく動くようにする。
   *
   * `EventEmitter.emit` に直接任せず、リスナーごとに try/catch しながら走査する。
   * 修正前は 1 つのセッションのリスナーが同期的に throw すると（例: セッション A のビューが
   * 例外を起こす）emit 呼び出し全体が落ち、兄弟の B、C にはイベントが届かなかった。
   * `forceShutdown` の「発行してから切断」の手順（line 449）では、1 つのバグったリスナーが
   * エントリを共有する「全」セッションについて、サブプロセスの後始末・予算枠の解放・
   * エントリの除去を妨げえた。現在はリスナーごとのエラーをログに出して次のリスナーへ進む。
   */
  emit(event: PoolEvent): void {
    const listeners = this.emitter.listeners('event') as Array<
      (e: PoolEvent) => void
    >;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (err) {
        debugLogger.error(
          `PoolEntry listener error for ${this.id} ` +
            `(event.kind=${event.kind}): ${
              err instanceof Error ? err.message : String(err)
            }`,
        );
      }
    }
  }

  internalOn(listener: (e: PoolEvent) => void): void {
    this.emitter.on('event', listener);
  }

  internalOff(listener: (e: PoolEvent) => void): void {
    this.emitter.off('event', listener);
  }

  /**
   * Write the aggregated status (`any-CONNECTED-wins` across entries
   * with same `serverName`) into the process-global
   * `serverStatuses` Map. Pool delegates the aggregation function
   * because only the pool can see sibling entries.
   *
   * 日本語
   * 集約したステータス（同じ `serverName` のエントリ全体で「どれか CONNECTED なら CONNECTED」）を
   * プロセスグローバルな `serverStatuses` Map に書き込む。兄弟エントリを見られるのはプールだけなので、
   * 集約関数はプールに委ねる。
   * 【補足】この書き込みは mcp-client.ts の updateMCPServerStatus() を経由し、UI の
   * MCP ステータス表示（/mcp コマンドなど）が読むグローバル状態に反映される。
   */
  private updateGlobalStatus(): void {
    const aggregated = this.aggregateStatusByName(this.serverName);
    updateMCPServerStatus(this.serverName, aggregated);
  }

  /** Local status for the pool's aggregator. Not part of public API. （プールの集約処理用のローカルステータス。公開 API ではない） */
  getLocalStatus(): MCPServerStatus {
    return this.localStatus;
  }
}

/**
 * Public-facing connection handle. Wraps an entry-scoped event
 * listener so subscribers can `release()` cleanly without leaking
 * listeners.
 *
 * 日本語
 * 公開用の接続ハンドル。エントリ範囲のイベントリスナーを包み、購読者がリスナーを
 * 漏らさずに `release()` できるようにする。
 * 【補足】ゲッター群はすべて親 PoolEntry の値をそのまま返す薄いラッパー。
 * セッション 1 つにつきハンドル 1 つで、release() は 1 回だけ有効（released フラグ）。
 */
class PooledConnectionImpl implements PooledConnection {
  private readonly listeners = new Set<(e: PoolEvent) => void>();
  private released = false;

  constructor(
    private readonly entry: PoolEntry,
    readonly sessionId: string,
    // the `_view`
    // parameter was accepted but never stored or referenced. The
    // underscore prefix signaled intent ("kept for parity / future
    // use") but the deferred-need never materialized; per-subscriber
    // filters live on `SessionMcpView` itself, not on the connection
    // handle. Removed entirely to drop the dead parameter from the
    // constructor signature and unblock callers from passing through
    // a redundant arg (the pool's `attach` already wires the view to
    // the entry's subscriber map at line ~410).
    // Pool-supplied release callback. Wired by `pool.acquire` to call
    // `pool.release(id, sessionId)` so subscribers can `handle.release()`
    // without needing a pool reference.
    // 日本語: 以前は `_view` 引数を受け取っていたが、保存も参照もされていなかった。アンダースコアの
    // 接頭辞は「互換性/将来のために残す」という意図を示していたが、その必要は結局生じなかった
    // （購読者ごとのフィルターは接続ハンドルではなく `SessionMcpView` 自身にある）。コンストラクター
    // シグネチャから死んだ引数を除き、呼び出し側が冗長な引数を渡さずに済むよう完全に削除した
    // （プールの `attach` が line ~410 でビューをエントリの購読者 Map に既に結び付けている）。
    // プールが渡す release コールバック。`pool.acquire` が `pool.release(id, sessionId)` を呼ぶように
    // 結線するので、購読者はプールへの参照を持たずに `handle.release()` できる。
    private readonly releaseCallback?: () => void,
  ) {}

  get id(): ConnectionId {
    return this.entry.id;
  }
  get transportId(): ConnectionId {
    return this.entry.transportId;
  }
  get serverName(): string {
    return this.entry.serverName;
  }
  get entryIndex(): number {
    return this.entry.entryIndex;
  }
  get client(): McpClient {
    return this.entry.client;
  }
  get toolsSnapshot(): readonly DiscoveredMCPTool[] {
    return this.entry.toolsSnapshot;
  }
  get promptsSnapshot(): readonly DiscoveredMCPPrompt[] {
    return this.entry.promptsSnapshot;
  }
  get resourcesSnapshot(): readonly DiscoveredMCPResource[] {
    return this.entry.resourcesSnapshot;
  }

  updateConfig(cfg: MCPServerConfig): void {
    if (this.released) {
      throw new Error(
        `Cannot update config on released MCP connection ${this.id}`,
      );
    }
    this.entry.updateSessionConfig(this.sessionId, cfg);
  }

  on(event: 'event', listener: (e: PoolEvent) => void): this {
    if (event !== 'event') return this;
    // the local
    // `Set<>` deduplicates the public-API listener registration, but
    // `entry.internalOn` (a thin wrapper over `EventEmitter.on`)
    // does NOT dedup — calling `on(cb)` twice with the same listener
    // would register the listener twice on the entry's emitter while
    // appearing as a single entry in `this.listeners`. On `release()`
    // (line 1126) we'd call `internalOff(cb)` once, leaving one
    // registration leaking on the entry's emitter that fires once
    // per future event for the entry's lifetime. Detect the duplicate
    // pre-attach and short-circuit so internalOn is invoked exactly
    // once per unique (handle, listener) pair.
    // 日本語: ローカルの `Set<>` は公開 API でのリスナー登録の重複を除くが、`entry.internalOn`
    // （`EventEmitter.on` の薄いラッパー）は重複を除かない — 同じリスナーで `on(cb)` を 2 回呼ぶと、
    // `this.listeners` では 1 件に見えるのにエントリのエミッターには 2 回登録される。
    // `release()`（line 1126）では `internalOff(cb)` を 1 回しか呼ばないので、1 つの登録が
    // エントリのエミッターに漏れ残り、エントリの生存期間中、以後のイベントごとに 1 回発火し続ける。
    // 接続前に重複を検出して打ち切り、(ハンドル, リスナー) の組ごとに internalOn を
    // ちょうど 1 回だけ呼ぶようにする。
    if (this.listeners.has(listener)) return this;
    this.listeners.add(listener);
    this.entry.internalOn(listener);
    return this;
  }

  off(event: 'event', listener: (e: PoolEvent) => void): this {
    if (event !== 'event') return this;
    this.listeners.delete(listener);
    this.entry.internalOff(listener);
    return this;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    // Detach all our listeners to avoid leaks (the entry may live
    // beyond this connection in the drain window).
    // 日本語: リークを避けるため自分のリスナーをすべて外す（ドレイン期間中、エントリは
    // この接続より長生きしうる）。
    for (const l of this.listeners) {
      this.entry.internalOff(l);
    }
    this.listeners.clear();
    // Invoke the pool-supplied release callback so refs are properly
    // dropped and the drain timer can start at refs=0. Commit-2
    // review P1 #1 fix: prior to wiring this callback, calling
    // handle.release() was a no-op and leaked refs until the
    // session's `releaseSession` bulk-cleanup fired.
    // 日本語: プールが渡した release コールバックを呼び、参照が正しく外れて refs=0 で
    // ドレインタイマーが始まるようにする。コミット 2 のレビュー P1 #1 の修正: このコールバックを
    // 結線する前は handle.release() が何もせず、セッションの `releaseSession` 一括クリーンアップが
    // 走るまで参照が漏れていた。
    this.releaseCallback?.();
  }
}
