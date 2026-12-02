/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンが管理する ACP エージェント子プロセス（チャネル）の
// 状態オブジェクト HarnessChannel の型と、チャネル集合を管理する ChannelLifecycle の実装。
// - createChannelLifecycle は channel-harness.ts から 1 つ作られ、channel-startup.ts（起動）、
//   session-control-plane.ts（セッション割り当て・終了）、channel-harness.ts（アイドル回収・
//   強制終了）が共有する。
// - 実行エンジン（BridgeExecutionEngine = 'legacy' | 'managed'）ごとに「接続先（attach 可能）」の
//   チャネルを 1 本ずつ持ち、それとは別に「まだ OS に回収されていない全チャネル」の集合を持つ。
//   この二重管理が下記の BkUyD 不変条件の核心。
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type { ActiveWorkHoldCategory, ChildHeapReport } from './bridgeTypes.js';
import type { AcpChannel } from './channel.js';
import type { ChannelLivenessMonitor } from './channel-liveness.js';
import type { BridgeExecutionEngine } from './bridgeOptions.js';

// 【補足】1 本のチャネル（エージェント子プロセス 1 つ）に関する可変状態をまとめたもの。
// readonly でないフィールドは起動・運用中に各モジュールが直接書き換える（Java の DTO に近い）。
export interface HarnessChannel {
  // 【補足】子プロセスが退役受領印（retirement receipts）機能をハンドシェイクで広告したか
  // （channel-handshake.ts で判定し channel-startup.ts が設定）。
  retirementReceipts?: boolean;
  readonly id: string;
  readonly executionEngine?: BridgeExecutionEngine;
  /** Epoch allocated when the handshake completed; 0 until then. （ハンドシェイク完了時に割り当てられるエポック番号。それまでは 0） */
  runtimeEpoch: number;
  // 【補足】最終使用時刻（アイドル回収の判定に使う）。
  lastUsedAt: number;
  readonly channel: AcpChannel;
  readonly connection: ClientSideConnection;
  /** Workspace-level control calls that use the shared channel without a session. （セッションを介さずに共有チャネルを使うワークスペース単位の制御呼び出しの実行中件数） */
  workspaceControlInFlight: number;
  /** A timed-out workspace operation will retire this channel after Sessions drain. （タイムアウトしたワークスペース操作があったため、セッションがすべて抜けた後にこのチャネルを退役させる） */
  retireWhenSessionsDrain: boolean;
  /**
   * Set when an empty channel should be reaped after overlapping
   * session/workspace-control work drains.
   *
   * 日本語
   * 重なっていたセッション/ワークスペース制御の作業がすべて終わった後に、空のチャネルを
   * 回収（reap）すべきときに立てるフラグ。
   */
  emptyReapPending: boolean;
  /** Transport guard fired before the child process exited. （子プロセスが終了する前にトランスポートガードが発動した） */
  transportFailed: boolean;
  /** The transport guard, rather than an existing teardown, condemned it. （既存の後始末処理ではなく、トランスポートガードがこのチャネルを終了に追い込んだ） */
  transportFailureInitiatedTeardown: boolean;
  /** Safe bounded code retained for telemetry; never the raw error message. （テレメトリー用に保持する安全で長さの限られたコード。生のエラーメッセージは決して入れない） */
  transportFailureCode?: string;
  /**
   * Bounded queue-budget detail for `ndjson_queue_limit_exceeded` transport
   * failures: which budget fired plus required/available/cap bytes. Derived
   * from typed error fields only; never the raw error message.
   *
   * 日本語
   * `ndjson_queue_limit_exceeded` によるトランスポート失敗の、長さが限られたキュー予算の詳細:
   * どの予算が発動したかと、必要/利用可能/上限のバイト数。型付きのエラーフィールドからのみ
   * 導出し、生のエラーメッセージは決して使わない。
   * 【補足】生メッセージを避けるのは、ユーザーデータ等がテレメトリーへ漏れるのを防ぐため。
   */
  transportFailureDetail?: string;
  /**
   * Cached channel-close race for workspace-scoped status requests. Workspace
   * status can be polled frequently by dashboards, so keep one promise per
   * channel instead of attaching a new `.then()` to `channel.exited` per poll.
   *
   * 日本語
   * ワークスペース単位のステータス要求のための、キャッシュされた「チャネルクローズ」race。
   * ワークスペースのステータスはダッシュボードから頻繁にポーリングされ得るので、ポーリングごとに
   * `channel.exited` に新しい `.then()` を付ける代わりに、チャネルごとに 1 つの Promise を保持する。
   * 【補足】channel-transport.ts の channelUnavailableReject() で生成される。
   */
  statusClosedReject?: Promise<never>;
  /**
   * Latest self-reported ACP-child resource sample (rss/cpu), refreshed by the
   * daemon's metrics sampler via `refreshChildResource`. Kept on the channel so
   * it drops automatically on a channel swap — the sampler always reads the
   * live channel's cache.
   *
   * 日本語
   * ACP 子プロセスが自己申告した最新のリソースサンプル（rss/cpu）。デーモンのメトリクス
   * サンプラーが `refreshChildResource` で更新する。チャネル上に保持するので、チャネルが
   * 入れ替わると自動的に破棄される — サンプラーは常に現役チャネルのキャッシュを読む。
   */
  childRssBytes?: number;
  childCpuPercent?: number;
  childResourceAt?: number;
  /**
   * The child's lifetime old-generation high-water marks, when it reports
   * them. Absent — never zeroed — for a child that predates the fields or was
   * spawned without the daemon marker, so a reader can tell "not measured"
   * from a measured zero.
   *
   * 日本語
   * 子プロセスが報告する場合の、生涯における old 世代ヒープの最高水位（high-water mark）。
   * これらのフィールドより古い子プロセスや、デーモンのマーカー無しで起動された子プロセスでは
   * 存在しない — ゼロにはしない — ので、読み手は「未計測」と「計測した結果ゼロ」を区別できる。
   */
  childHeap?: ChildHeapReport;
  /**
   * MUST be set to `true` synchronously by any teardown path BEFORE
   * awaiting `channel.kill()`. `ensureChannel` treats a dying channel
   * as absent and spawns a fresh one — without this flag a concurrent
   * `spawnOrAttach` arriving during the SIGTERM grace window (up to
   * 10s) would attach to a transport about to close, landing the
   * caller with a sessionId that 404s on every follow-up request.
   *
   * Teardown owners after the split:
   *
   * - `channel-startup.ts`, `start()`: initialize failure, transport failure,
   *   post-handshake dying/shutdown checks, and runtime-epoch failure.
   * - `session-control-plane.ts`, `doSpawn()` and `restoreSessionWithReplay()`:
   *   session-creation failure when the control plane's session/work predicates
   *   allow the physical channel to be reaped.
   * - `channel-harness.ts`, `killChannelWithLog()` / `reapPendingEmptyChannel()` /
   *   `reclaimIdleChannel()`: idle cleanup, retirement after session work drains,
   *   and explicit idle capacity reclamation.
   * - Control-plane `shutdown()` calls harness `markDying()` for its snapshot
   *   of `ChannelLifecycle.values()` before publishing session removals.
   *
   * **BkUyD invariant**: keep dying handles in `ChannelLifecycle.values()`
   * until `channel.exited` removes them. Harness `killAllSync()` must still
   * reach every child during its SIGTERM grace window, even after a replacement
   * becomes `ChannelLifecycle.current`. `isDying` controls attach availability;
   * lifecycle membership controls physical ownership until OS reap.
   *
   * 日本語
   * どの後始末経路も、`channel.kill()` を await する「前に」同期的に `true` を設定しなければ
   * ならない。`ensureChannel` は終了処理中のチャネルを存在しないものとして扱い、新しいチャネルを
   * 起動する — このフラグが無いと、SIGTERM の猶予期間（最大 10 秒）中に並行して届いた
   * `spawnOrAttach` が、まもなく閉じるトランスポートに接続してしまい、呼び出し元は以降の
   * すべてのリクエストが 404 になる sessionId を受け取ることになる。
   *
   * 分割後の後始末の担当箇所:
   *
   * - `channel-startup.ts` の `start()`: initialize の失敗、トランスポート失敗、
   *   ハンドシェイク後の終了中/シャットダウン中チェック、ランタイムエポックの失敗。
   * - `session-control-plane.ts` の `doSpawn()` と `restoreSessionWithReplay()`:
   *   コントロールプレーンのセッション/作業の述語が物理チャネルの回収を許す場合の、
   *   セッション作成失敗。
   * - `channel-harness.ts` の `killChannelWithLog()` / `reapPendingEmptyChannel()` /
   *   `reclaimIdleChannel()`: アイドル時の片付け、セッション作業が抜けた後の退役、
   *   明示的なアイドル容量の回収。
   * - コントロールプレーンの `shutdown()` は、セッション削除を公開する前に、
   *   `ChannelLifecycle.values()` のスナップショットに対してハーネスの `markDying()` を呼ぶ。
   *
   * **BkUyD 不変条件**: 終了処理中のハンドルは、`channel.exited` が取り除くまで
   * `ChannelLifecycle.values()` に残しておくこと。代わりのチャネルが
   * `ChannelLifecycle.current` になった後でも、ハーネスの `killAllSync()` は SIGTERM 猶予期間中の
   * すべての子プロセスに届かなければならない。`isDying` は接続（attach）の可否を制御し、
   * ライフサイクルへの所属は OS が回収するまでの物理的な所有を制御する。
   * 【補足】「BkUyD」は過去の不具合/レビュー指摘の識別子と思われる【推測】。
   */
  isDying: boolean;
  /**
   * Negotiated active-work reporting for this channel, or `undefined` when the
   * child never acknowledged the capability. `undefined` is *not* "idle": it
   * means this channel contributes no active-work facts at all, so the
   * daemon's reporting grade degrades and pre-existing cleanup behavior
   * applies unchanged. Conflating the two would let an older child either
   * pin every Session forever or look permanently idle.
   *
   * 日本語
   * このチャネルについて交渉済みのアクティブ作業（active-work）報告設定。子プロセスがこの
   * 機能を承認しなかった場合は `undefined`。`undefined` は「アイドル」では *ない*: このチャネルは
   * アクティブ作業の事実を何も提供しないという意味であり、デーモンの報告精度は格下げされ、
   * 従来のクリーンアップ動作がそのまま適用される。両者を混同すると、古い子プロセスが
   * すべてのセッションを永遠に固定してしまうか、逆に常にアイドルに見えてしまう。
   * 【補足】intervalMs は報告間隔、categories は報告対象の作業カテゴリ。snapshot.sessions は
   * セッション ID → (作業 ID → カテゴリ) の入れ子 Map。
   */
  activeWork?: {
    intervalMs: number;
    categories: readonly ActiveWorkHoldCategory[];
    /** Highest snapshot sequence applied; guards against reordering only. （適用済みスナップショットの最大シーケンス番号。順序の入れ替わりを防ぐためだけのもの） */
    seq: number;
    /** Latest report, retained for Sessions registered after it arrived. （最新の報告。報告到着後に登録されたセッションのために保持しておく） */
    snapshot?: {
      receivedAt: number;
      sessions: Map<string, Map<string, ActiveWorkHoldCategory>>;
    };
  };
  // 【補足】生存監視（channel-liveness.ts）のハンドル。停止時に stop() を呼ぶ。
  channelLiveness?: ChannelLivenessMonitor;
  // 【補足】ACP の initialize ハンドシェイクが完了したか。
  handshakeComplete: boolean;
}

// 【補足】チャネル集合の管理インターフェース。
// - current / currentFor(engine): エンジンごとの接続先（attach 可能）チャネル。
// - starting / startingFor / startups: 起動中チャネルの Promise（重複起動の合流用）。
// - size / has / values: OS 未回収の全チャネル（終了処理中を含む）。
// - track: 生成直後に全チャネル集合へ登録。publish: ハンドシェイク完了後に接続先として公開。
// - remove: channel.exited 時に両方から外す。startSpawn / finishSpawn: 起動の合流と終了。
export interface ChannelLifecycle {
  readonly current: HarnessChannel | undefined;
  readonly starting: Promise<HarnessChannel> | undefined;
  readonly size: number;
  currentFor(engine?: BridgeExecutionEngine): HarnessChannel | undefined;
  startingFor(
    engine?: BridgeExecutionEngine,
  ): Promise<HarnessChannel> | undefined;
  startups(): IterableIterator<Promise<HarnessChannel>>;
  has(info: HarnessChannel): boolean;
  values(): IterableIterator<HarnessChannel>;
  track(info: HarnessChannel): void;
  publish(info: HarnessChannel): void;
  remove(info: HarnessChannel): void;
  startSpawn(
    spawn: () => Promise<HarnessChannel>,
    engine?: BridgeExecutionEngine,
  ): Promise<HarnessChannel>;
  finishSpawn(engine?: BridgeExecutionEngine): void;
}

export function createChannelLifecycle(
  defaultEngine?: BridgeExecutionEngine,
): ChannelLifecycle {
  // Each engine slot has one attach-available channel. Cleared
  // ONLY by the `channel.exited` handler in channel-harness.ts when the OS
  // reaps the underlying child process. Teardown initiators
  // (`killSession` last-session-leaving — via `startIdleTimer` ->
  // `killChannelWithLog` / `reapPendingEmptyChannel`,
  // `doSpawn`-newSession-failure on an empty channel, `ensureChannel`
  // init-failure / late-shutdown, `shutdown`) set `isDying = true`
  // but LEAVE
  // `channelInfo` pointing at the dying channel until OS reap — that
  // asymmetry IS the BkUyD invariant. It lets `killAllSync` reach a
  // mid-SIGTERM-grace channel through `aliveChannels` while a
  // concurrent `spawnOrAttach` can already start spawning a fresh
  // replacement (which overwrites `channelInfo` when its
  // handshake completes). Race-aware code paths (`ensureChannel`,
  // `killAllSync`) gate on `isDying` rather than presence; see
  // `HarnessChannel.isDying` for the per-set-site rationale.
  //
  // 日本語
  // 各エンジンの枠ごとに、接続（attach）可能なチャネルを 1 本持つ。これをクリアするのは、
  // OS が下層の子プロセスを回収したときの channel-harness.ts の `channel.exited` ハンドラー
  // だけである。後始末を始める側（`killSession` で最後のセッションが抜けるとき —
  // `startIdleTimer` -> `killChannelWithLog` / `reapPendingEmptyChannel` 経由 —、空チャネルでの
  // `doSpawn` の newSession 失敗、`ensureChannel` の初期化失敗/遅延シャットダウン、`shutdown`）は
  // `isDying = true` を設定するが、OS が回収するまで `channelInfo` は終了中のチャネルを
  // 指したままにする — この非対称性こそが BkUyD 不変条件である。これにより `killAllSync` は
  // SIGTERM 猶予期間中のチャネルにも `aliveChannels` 経由で到達でき、同時に並行する
  // `spawnOrAttach` は新しい代替チャネルの起動を始められる（その代替がハンドシェイクを
  // 完了すると `channelInfo` を上書きする）。競合を意識したコード経路（`ensureChannel`、
  // `killAllSync`）は存在の有無ではなく `isDying` で判定する。設定箇所ごとの理由は
  // `HarnessChannel.isDying` を参照。
  // 【補足】コメント中の `channelInfo` は、分割前の名残で現在の `channels` Map を指す。
  const channels = new Map<BridgeExecutionEngine | undefined, HarnessChannel>();
  // BkUyD: superset of `channelInfo` covering channels
  // that are dying but not yet OS-reaped. `killSession` /
  // `doSpawn`-newSession-failure / `shutdown` mark a channel as
  // `isDying` and start its async kill; meanwhile a concurrent
  // `spawnOrAttach` can spawn a FRESH channel and reassign
  // `channelInfo`. Without this set, the dying channel becomes
  // unreachable — a double-Ctrl+C arriving mid-grace would call
  // `killAllSync()`, find only the fresh channel in `channelInfo`,
  // force-kill it, and `process.exit(1)` would orphan the dying one
  // whose SIGTERM hadn't yet completed. The set is the OS-level
  // "still alive" source of truth: entries are added when a channel
  // is created and removed when its `channel.exited` resolves.
  // `killAllSync` iterates THIS set to fire SIGKILL on every alive
  // child regardless of whether it's still the attach target.
  //
  // 日本語
  // BkUyD: `channelInfo` の上位集合で、終了処理中だがまだ OS に回収されていないチャネルも含む。
  // `killSession` / `doSpawn` の newSession 失敗 / `shutdown` はチャネルを `isDying` にして
  // 非同期の kill を始める。その間に並行する `spawnOrAttach` が新しいチャネルを起動し、
  // `channelInfo` を差し替えることがある。この集合が無いと、終了中のチャネルに到達できなくなる —
  // 猶予期間中に Ctrl+C が 2 回押されると `killAllSync()` が呼ばれ、`channelInfo` にある新しい
  // チャネルだけを見つけて強制 kill し、`process.exit(1)` によって SIGTERM がまだ完了していない
  // 終了中のチャネルが孤児になってしまう。この集合は OS レベルの「まだ生きている」ことの
  // 唯一の情報源であり、チャネル作成時に追加され、その `channel.exited` が resolve したときに
  // 削除される。`killAllSync` は「この」集合を走査し、接続先かどうかにかかわらず生きている
  // すべての子プロセスに SIGKILL を送る。
  const aliveChannels = new Set<HarnessChannel>();
  // Coalesces a concurrent second `ensureChannel()` call onto the
  // first one's spawn so we never create two children for the same
  // engine. Cleared in the `finally` of the creator.
  // 並行する 2 回目の `ensureChannel()` 呼び出しを 1 回目の起動に合流させ、同じエンジンに
  // 子プロセスを 2 つ作らないようにする。作成者側の `finally` でクリアされる。
  const starting = new Map<
    BridgeExecutionEngine | undefined,
    Promise<HarnessChannel>
  >();

  // 【補足】オブジェクトリテラルで ChannelLifecycle を実装して返す（Java の匿名クラスに相当）。
  // `get current()` は getter プロパティ。`(engine = defaultEngine)` は引数のデフォルト値。
  return {
    get current() {
      return channels.get(defaultEngine);
    },
    get starting() {
      return starting.get(defaultEngine);
    },
    currentFor: (engine = defaultEngine) => channels.get(engine),
    startingFor: (engine = defaultEngine) => starting.get(engine),
    startups: () => starting.values(),
    get size() {
      return aliveChannels.size;
    },
    has(info) {
      return aliveChannels.has(info);
    },
    values() {
      return aliveChannels.values();
    },
    track(info) {
      aliveChannels.add(info);
    },
    publish(info) {
      channels.set(info.executionEngine, info);
    },
    // 【補足】接続先の Map からは「それが自分自身を指している場合だけ」消す。既に代替チャネルに
    // 置き換わっていれば、その代替を消してしまわないようにするため。
    remove(info) {
      aliveChannels.delete(info);
      if (channels.get(info.executionEngine) === info)
        channels.delete(info.executionEngine);
    },
    // 【補足】起動中の Promise があればそれを返し（合流）、無ければ spawn() を呼んで登録する。
    startSpawn(spawn, engine = defaultEngine) {
      let promise = starting.get(engine);
      if (!promise) {
        promise = spawn();
        starting.set(engine, promise);
      }
      return promise;
    },
    finishSpawn(engine = defaultEngine) {
      starting.delete(engine);
    },
  };
}
