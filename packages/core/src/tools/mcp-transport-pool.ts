/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（daemon）モードで、1 つのワークスペースに属する複数の
// ACP セッションが MCP サーバーへの接続（トランスポート / 子プロセス）を共有するための
// 「MCP トランスポートプール」McpTransportPool を定義する。
// - キーは ConnectionId（`${serverName}::${fingerprint}`）。同じ設定のサーバーは 1 つの PoolEntry を共有し、
//   参照カウント（refs）が 0 になると猶予時間（drain）後に閉じる。
// - セッションごとのツール登録は SessionMcpView（session-mcp-view.ts）が担当し、プール本体は
//   セッションのレジストリに直接書き込まない。
// - WorkspaceMcpBudget（mcp-workspace-budget.ts）で起動できる MCP サーバー数（サーバー名単位のスロット）の
//   上限を管理する（予算は任意指定）。
// - 各エントリの状態機械は PoolEntry（mcp-pool-entry.ts）、キー生成は mcp-pool-key.ts。
// 主な利用元: packages/core/src/tools/mcp-client-manager.ts（プールモード時の discover/acquire）、
// packages/cli/src/acp-integration/acpAgent.ts（プールの生成・drainAll・releaseSession）。
// 設計文書: docs/design/f2-mcp-transport-pool.md。
// 【補足】コメント中の "Pre-fix"（修正前）や "R24" はレビューで直した競合（race）の経緯を指す。

import type { Config, MCPServerConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  MCPServerStatus,
  McpClient,
  type SendSdkMcpMessage,
} from './mcp-client.js';
import {
  defaultPoolEntryOptions,
  PoolEntry,
  type PooledConnection,
  type PoolEntryOptions,
} from './mcp-pool-entry.js';
import { type ConnectionId } from './mcp-pool-events.js';
import {
  connectionIdOf,
  isPoolable,
  mcpTransportOf,
  parseConnectionId,
  POOLED_TRANSPORTS_DEFAULT,
  type McpTransportKind,
} from './mcp-pool-key.js';
import { SessionMcpView } from './session-mcp-view.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type { ToolRegistry } from './tool-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import {
  discoveryTimeoutFor,
  runWithTimeout,
} from './mcp-discovery-timeout.js';
// same `BudgetExhaustedError` thrown by the
// per-session McpClientManager, re-used at the pool's acquire site
// so SDK consumers see the same error class regardless of which path
// (manager or pool) actually enforced the cap.
// 日本語
// セッション単位の McpClientManager が投げるのと同じ `BudgetExhaustedError` をプールの acquire でも
// 再利用する。どちらの経路（マネージャーかプールか）が上限を適用したかに関係なく、
// SDK 利用者が同じエラークラスを受け取れるようにするため。
import { BudgetExhaustedError } from './mcp-client-manager.js';

const debugLogger = createDebugLogger('McpPool');

/**
 * Pool-wide configuration. Caller (typically `QwenAgent` in daemon
 * mode) supplies these from CLI flags + env vars.
 *
 * Per-entry tuning (drain, max idle, reconnect strategy) is resolved
 * from `defaultPoolEntryOptions(transport)` at entry creation; future
 * iterations may surface override knobs here.
 *
 * 日本語
 * プール全体の設定。呼び出し側（通常はデーモンモードの `QwenAgent`）が CLI フラグと環境変数から与える。
 *
 * エントリごとの調整（drain、最大アイドル時間、再接続戦略）はエントリ生成時に
 * `defaultPoolEntryOptions(transport)` から決まる。将来はここで上書き用の設定項目を出すかもしれない。
 */
export interface McpTransportPoolOptions {
  /** Daemon-bound workspace context shared by all entries (single registration). （全エントリで共有する、デーモンに紐づくワークスペースコンテキスト（登録は 1 回）） */
  workspaceContext: WorkspaceContext;
  /** Debug logging flag forwarded to McpClient. （McpClient に渡すデバッグログのフラグ） */
  debugMode: boolean;
  /** SDK MCP message callback; per-session at the caller level — pool bypasses SDK MCP. （SDK MCP のメッセージ送信コールバック。呼び出し側ではセッション単位 — プールは SDK MCP を共有しない） */
  sendSdkMcpMessage?: SendSdkMcpMessage;
  /** Set of transport families that should share pool entries. Default {stdio, websocket}. （プールエントリを共有すべきトランスポート種別の集合。既定は {stdio, websocket}） */
  pooledTransports?: ReadonlySet<McpTransportKind>;
  /** Override drain grace (default 30s). （drain の猶予時間の上書き。既定 30 秒） */
  drainDelayMs?: number;
  /** Override per-entry options (rare; usually defaults are sufficient). （エントリごとのオプションの上書き。まれ。通常は既定値で足りる） */
  entryOptions?: (transport: McpTransportKind) => PoolEntryOptions;
  /**
   * optional workspace-scoped budget controller.
   * When present, pool's `acquire` consults `tryReserve` pre-spawn
   * (refused → `BudgetExhaustedError` after `recordRefusal`) and
   * pool releases the slot when an entry transitions to `closed`
   * with no sibling entry sharing the same `serverName`. Absent →
   * pool runs unbounded (the per-session `McpClientManager`'s budget
   * machinery is dormant in pool mode anyway, so absent here means
   * "no enforcement at all" — operators get this when
   * `--mcp-client-budget` was not configured).
   *
   * 日本語
   * 任意指定の、ワークスペース単位の予算コントローラー。
   * 指定されている場合、プールの `acquire` は起動前に `tryReserve` を確認し
   * （拒否 → `recordRefusal` の後に `BudgetExhaustedError`）、エントリが `closed` に遷移し、
   * 同じ `serverName` を持つ兄弟エントリが無ければスロットを解放する。未指定 → プールは無制限で動く
   * （プールモードではセッション単位の `McpClientManager` の予算機構はいずれにせよ休止しているので、
   * ここで未指定なら「一切制限しない」という意味になる — `--mcp-client-budget` を設定しなかった
   * 運用者はこの状態になる）。
   */
  budget?: WorkspaceMcpBudget;
}

/**
 * Workspace-scoped shared MCP transport pool.
 *
 * core: N ACP sessions on one daemon share one transport
 * per unique (serverName + fingerprint) tuple, instead of each
 * spawning their own MCP child process.
 *
 * See `docs/design/f2-mcp-transport-pool.md` for the full design.
 * Key public methods:
 *   - `acquire(name, cfg, sessionId)` — get or spawn entry, return handle
 *   - `release(id, sessionId)` — drop one reference; pool starts drain at refs=0
 *   - `releaseSession(sessionId)` — bulk release all entries this session holds (uses reverse index, O(refs))
 *   - `restartByName(name, opts?)` — restart all entries (or one via entryIndex)
 *   - `drainAll(opts?)` — graceful + timeout-bounded shutdown for daemon close
 *
 * Lifecycle invariants:
 *   - Entries are eager: first `acquire` for a key spawns; subsequent acquires reuse
 *   - `spawnInFlight` dedupes concurrent acquires for the same key
 *   - Spawn failure releases the reserved budget slot
 *   - Drain timer cancelled on attach; restarted on last detach
 *   - `MAX_IDLE_MS` (5min default) hard cap survives drain/attach flap
 *   - Global `serverStatuses` Map written via aggregated status function
 *
 * 日本語
 * ワークスペース単位で共有される MCP トランスポートプール。
 *
 * 中核: 1 つのデーモン上の N 個の ACP セッションが、それぞれ自前の MCP 子プロセスを起動する代わりに、
 * 一意な（serverName + フィンガープリント）の組ごとに 1 つのトランスポートを共有する。
 *
 * 全体設計は `docs/design/f2-mcp-transport-pool.md` を参照。主な公開メソッド:
 *   - `acquire(name, cfg, sessionId)` — エントリを取得または起動してハンドルを返す
 *   - `release(id, sessionId)` — 参照を 1 つ外す。refs=0 で drain を開始
 *   - `releaseSession(sessionId)` — そのセッションが持つ全エントリを一括解放（逆引き索引を使い O(refs)）
 *   - `restartByName(name, opts?)` — 全エントリ（または entryIndex 指定の 1 つ）を再起動
 *   - `drainAll(opts?)` — デーモン終了時の、正常かつ時間制限付きのシャットダウン
 *
 * ライフサイクルの不変条件:
 *   - エントリは即時生成: キーへの最初の `acquire` で起動し、以降の acquire は再利用する
 *   - `spawnInFlight` で同一キーへの並行 acquire を 1 つにまとめる（重複排除）
 *   - 起動失敗時は予約した予算スロットを解放する
 *   - drain タイマーは attach で取り消され、最後の detach で再開する
 *   - `MAX_IDLE_MS`（既定 5 分）の上限は drain/attach の繰り返しでもリセットされない
 *   - グローバルな `serverStatuses` Map は集約された状態関数経由で書き込まれる
 */
export class McpTransportPool {
  // 【補足】ConnectionId → PoolEntry。プール対象・非対象（unpooled）両方のエントリを保持する。
  private readonly entries = new Map<ConnectionId, PoolEntry>();
  // 【補足】entries のうち、プールで共有しない（セッション専用の）エントリの ID 集合。
  private readonly unpooledIds = new Set<ConnectionId>();
  // 【補足】起動処理中のエントリ。同じキーの並行 acquire は同じ Promise を await して 1 回だけ起動させる。
  private readonly spawnInFlight = new Map<ConnectionId, Promise<PoolEntry>>();
  /** Reverse index for O(refs) `releaseSession`. （`releaseSession` を O(refs) で行うための逆引き索引: sessionId → ConnectionId 集合） */
  private readonly sessionToEntries = new Map<string, Set<ConnectionId>>();
  /**
   * Drain mutex: when `drainAll` is in progress, new
   * acquires reject so they don't latch onto entries that are about
   * to be force-closed. Cleared by `drainAll` only on successful
   * teardown — once set, a fresh pool is required for further work.
   *
   * 日本語
   * drain 用の排他フラグ: `drainAll` の実行中は新しい acquire を拒否し、強制終了されようとしている
   * エントリにしがみつかないようにする。`drainAll` が正常に片付けを終えた場合にのみクリアされる
   * — 一度立ったら、以降の作業には新しいプールが必要。
   * 【注意: 実装との差異】現在の drainAll の実装はこのフラグを false に戻していない
   * （一度立てたら立ちっぱなし）。
   */
  private draining = false;
  /**
   * Monotonic per-server-name index for `entryIndex`. Each
   * new entry for a name gets `nextIndexByName.get(name)++`; old
   * entries keep their assigned index even after newer ones appear
   * (so dashboards don't shuffle).
   *
   * 日本語
   * `entryIndex` 用の、サーバー名ごとに単調増加する番号。名前ごとに新しいエントリは
   * `nextIndexByName.get(name)++` を受け取る。新しいエントリが現れても古いエントリは割り当て済みの
   * 番号を保持する（ダッシュボード上で並びが入れ替わらないように）。
   */
  private readonly nextIndexByName = new Map<string, number>();
  // 【補足】`Required<Omit<..., 'a' | 'b'>> & {...}` は「a, b 以外のプロパティを必須にし、a, b は省略可能のまま」
  // という型。Omit/Required は TypeScript の組み込みユーティリティ型（Java には直接の対応なし）。
  private readonly opts: Required<
    Omit<McpTransportPoolOptions, 'sendSdkMcpMessage' | 'budget'>
  > & {
    sendSdkMcpMessage?: SendSdkMcpMessage;
    budget?: WorkspaceMcpBudget;
  };

  /**
   * @param cliConfig Daemon's bootstrap-session Config; used to call
   *   `client.discoverAndReturn(cliConfig)` during entry init. Per-
   *   session filtering / trust decoration happens later via
   *   `SessionMcpView`, not via this cliConfig.
   *   （デーモンの起動用セッションの Config。エントリ初期化時に
   *   `client.discoverAndReturn(cliConfig)` を呼ぶために使う。セッションごとのフィルタや trust の付与は
   *   この cliConfig ではなく、後で `SessionMcpView` が行う）
   * 【補足】`private readonly cliConfig: Config` のようにコンストラクタ引数にアクセス修飾子を付けると
   * 同名のフィールド宣言と代入を兼ねる（TypeScript のパラメータプロパティ。Java にはない省略記法）。
   */
  constructor(
    private readonly cliConfig: Config,
    options: McpTransportPoolOptions,
  ) {
    this.opts = {
      workspaceContext: options.workspaceContext,
      debugMode: options.debugMode,
      sendSdkMcpMessage: options.sendSdkMcpMessage,
      pooledTransports: options.pooledTransports ?? POOLED_TRANSPORTS_DEFAULT,
      drainDelayMs: options.drainDelayMs ?? 30_000,
      entryOptions: options.entryOptions ?? defaultPoolEntryOptions,
      budget: options.budget,
    };
  }

  /**
   * expose the budget controller for snapshot
   * builders + status routes. Returns `undefined` when no budget was
   * configured at boot (operator omitted `--mcp-client-budget`).
   *
   * 日本語
   * スナップショット生成処理や状態取得ルート向けに予算コントローラーを公開する。起動時に予算が
   * 設定されていなければ（運用者が `--mcp-client-budget` を省略）`undefined` を返す。
   */
  getBudget(): WorkspaceMcpBudget | undefined {
    return this.opts.budget;
  }

  /**
   * Check whether any pool entry (live OR currently spawning) shares
   * the given `serverName`. Used by the close-callback and spawn-
   * failure rollback to decide whether the budget slot for `name`
   * should still be held — slot ownership is per-NAME, so the slot
   * stays reserved as long as at least one entry / spawn for the
   * name exists.
   *
   * `spawnInFlight` keys have the form `${name}::${fingerprint}`.
   * Pre-fix used `startsWith(`${name}::`)`
   * which produced a false positive when a sibling name BEGAN with
   * `${name}::` (server names can contain `::` per
   * `mcp-pool-key.test.ts:258`; `parseConnectionId` uses
   * `lastIndexOf('::')` precisely to split on the LAST occurrence).
   * `connectionIdOf` is just string concatenation — zero
   * sanitization. Now: parse each id with `parseConnectionId` and
   * compare the extracted `serverName` exactly. Malformed ids
   * (defensive) are skipped so a stray bad key in `spawnInFlight`
   * can't crash the rollback path.
   *
   * 日本語
   * 指定した `serverName` を持つプールエントリ（生存中、または起動中）があるかを調べる。
   * close コールバックと起動失敗時のロールバックで、`name` の予算スロットをまだ保持すべきかの判断に
   * 使う — スロットの所有は名前単位なので、その名前のエントリ / 起動処理が 1 つでもある限り予約は残る。
   *
   * `spawnInFlight` のキーは `${name}::${fingerprint}` の形。修正前は `startsWith(`${name}::`)` を
   * 使っていたため、兄弟の名前が `${name}::` で始まる場合に誤検知していた（`mcp-pool-key.test.ts:258`
   * にある通りサーバー名は `::` を含みうる。`parseConnectionId` が `lastIndexOf('::')` で最後の出現位置で
   * 分割するのはまさにそのため）。`connectionIdOf` は単なる文字列連結で、無害化は一切しない。
   * 現在は各 ID を `parseConnectionId` で解析し、取り出した `serverName` を完全一致で比較する。
   * 不正な ID は（防御的に）読み飛ばし、`spawnInFlight` に紛れた不正キーでロールバック処理が
   * 落ちないようにする。
   */
  private hasNameSibling(serverName: string): boolean {
    for (const e of this.entries.values()) {
      if (e.serverName === serverName) return true;
    }
    for (const id of this.spawnInFlight.keys()) {
      try {
        if (parseConnectionId(id).serverName === serverName) return true;
      } catch {
        // Malformed id — skip rather than crash the rollback path.
        // （不正な ID — ロールバック処理を落とさず読み飛ばす）
      }
    }
    return false;
  }

  /**
   * Acquire a pooled (or unpooled, if `cfg` is not poolable) connection
   * for `sessionId`. Returns the connection handle; caller should call
   * `pool.release(handle.id, sessionId)` when done.
   *
   * Concurrent acquires for the same `(name, cfg)` are deduped via
   * `spawnInFlight` so only one transport is created.
   *
   * @param sessionToolRegistry The acquiring session's ToolRegistry;
   *   passed to `SessionMcpView` so filtered tool snapshots register
   *   into THIS session, not the pool's shared state.
   * @param sessionPromptRegistry Same for prompts.
   * @param sessionResourceRegistry Same for resources.
   *
   * 日本語（上記の訳）
   * `sessionId` のために、プールされた（`cfg` がプール対象外なら非プールの）接続を取得する。
   * 接続ハンドルを返す。呼び出し側は使い終わったら `pool.release(handle.id, sessionId)` を呼ぶこと。
   * 同じ `(name, cfg)` への並行 acquire は `spawnInFlight` で重複排除され、トランスポートは 1 つだけ作られる。
   * - sessionToolRegistry: 取得するセッションの ToolRegistry。`SessionMcpView` に渡され、フィルタ済みの
   *   ツールのスナップショットがプールの共有状態ではなく「このセッション」に登録される。
   * - sessionPromptRegistry: プロンプトについて同様。
   * - sessionResourceRegistry: リソースについて同様。
   *
   * 【補足】処理の流れ:
   *   1. drain 中なら拒否
   *   2. プール対象で既存エントリがあれば attach して返す（高速経路。終了済みエントリなら追い出して起動へ）
   *   3. 予算チェック（名前単位）。enforce で満杯なら BudgetExhaustedError
   *   4. プール対象外 → createUnpooledConnection()
   *   5. プール対象 → spawnInFlight で起動を 1 本化して await し、attach して返す
   * 主な呼び出し元: packages/core/src/tools/mcp-client-manager.ts のプールモードのディスカバリー処理。
   */
  async acquire(
    serverName: string,
    cfg: MCPServerConfig,
    sessionId: string,
    sessionToolRegistry: ToolRegistry,
    sessionPromptRegistry: PromptRegistry,
    sessionResourceRegistry: ResourceRegistry,
  ): Promise<PooledConnection> {
    if (this.draining) {
      throw new Error(
        `McpTransportPool is draining; refusing acquire for ${serverName} (session ${sessionId})`,
      );
    }

    // For pooled transports, fast-path attach to an existing entry
    // — that entry's prior reservation already covers the slot, no
    // new tryReserve needed.
    // 日本語
    // プール対象のトランスポートでは、既存エントリへの高速経路で attach する
    // — そのエントリの以前の予約がスロットを既にカバーしているので、新たな tryReserve は不要。
    const poolable = isPoolable(cfg, this.opts.pooledTransports);
    const id = poolable ? connectionIdOf(serverName, cfg) : undefined;
    if (id !== undefined) {
      const existing = this.entries.get(id);
      // defense-in-depth
      // against terminal-state attach race. With the silent-drop
      // listener calls `onClosed` which removes the entry from
      // `pool.entries`, so the common path is `entries.get(id) ===
      // undefined` → fall through to spawn. But a narrow race remains:
      // the listener could fire BETWEEN `entries.get(id)` above and
      // the `attach` call below. The pre-check + post-attach try/catch
      // both fall through to spawn so the pool self-heals without
      // surfacing "Cannot attach to PoolEntry in state failed" to the
      // session caller. Also handles the leftover stale entry case
      // (any pre-existing zombie not yet evicted by `onClosed`).
      // 日本語
      // 多層防御: 終了状態のエントリへの attach の競合に備える。silent-drop リスナーが `onClosed` を呼んで
      // `pool.entries` からエントリを除去するので、通常は `entries.get(id) === undefined` となり起動処理へ
      // 進む。しかし狭い競合が残る: 上の `entries.get(id)` と下の `attach` の間にリスナーが発火しうる。
      // 事前チェックと attach 後の try/catch のどちらも起動処理へ進むので、プールは
      // "Cannot attach to PoolEntry in state failed" をセッション側に見せずに自己修復する。
      // `onClosed` でまだ追い出されていない古いゾンビエントリが残っている場合にも対処する。
      if (existing && !existing.isTerminated()) {
        // index update
        // happens AFTER `attach` succeeds. Pre-fix the order was
        // reversed; an `attach` rejection (e.g., entry transitioned
        // to `closed`/`failed` between the `entries.get` check and the
        // `attach` call) left a stale `sessionToEntries[sessionId]`
        // mapping with no matching `entry.refs.has(sessionId)`
        // `releaseSession` would later iterate the stale id and call
        // `entry.detach` on a non-attached session.
        // `attachPooledSession` is the shared view+attach helper;
        // call-site ordering (indexAttach AFTER attach, terminal-state
        // self-heal in catch) stays here, not in the helper.
        // 日本語
        // 逆引き索引の更新は `attach` の成功「後」に行う。修正前は順序が逆で、`attach` が失敗すると
        // （例: `entries.get` の確認と `attach` 呼び出しの間にエントリが `closed`/`failed` に遷移）、
        // 対応する `entry.refs.has(sessionId)` が無いまま `sessionToEntries[sessionId]` に古い対応が残り、
        // 後の `releaseSession` がその古い ID を走査して未 attach のセッションに `entry.detach` を呼んでいた。
        // `attachPooledSession` は view 生成 + attach の共通ヘルパー。呼び出し箇所ごとの順序
        // （attach の後に indexAttach、catch での終了状態の自己修復）はヘルパーではなくここに置く。
        try {
          const conn = this.attachPooledSession(
            existing,
            id,
            serverName,
            cfg,
            sessionId,
            sessionToolRegistry,
            sessionPromptRegistry,
            sessionResourceRegistry,
          );
          this.indexAttach(sessionId, id);
          return conn;
        } catch (err) {
          // A race transitioned the entry to terminal between
          // the isTerminated() pre-check and the attach call. Evict
          // and fall through to spawn instead of propagating
          // "Cannot attach in state failed" out of the pool.
          // 日本語
          // isTerminated() の事前チェックと attach 呼び出しの間に、競合でエントリが終了状態に遷移した。
          // "Cannot attach in state failed" をプールの外へ伝播させず、追い出して起動処理へ進む。
          if (existing.isTerminated()) {
            //
            // Route through `evictEntry` so the budget slot is
            // released. Pre-fix the bare `entries.delete(id)` left
            // the slot reserved permanently — the entry's own
            // `onClosed` (when its async terminal-state tail finally
            // fired) saw `entries.get(id) === undefined` and skipped
            // budget release. `evictEntry` is identity-checked, so
            // it's safe under any interleaving with the entry's own
            // onClosed (the second call no-ops via `current !== entry`).
            // 日本語
            // 予算スロットが解放されるよう `evictEntry` を経由する。修正前は素の `entries.delete(id)` だったため
            // スロットが永久に予約されたままになった — エントリ自身の `onClosed`（非同期の終了処理の後半が
            // 最終的に発火したとき）は `entries.get(id) === undefined` を見て予算解放を飛ばしていた。
            // `evictEntry` は同一性チェック付きなので、エントリ自身の onClosed とどう交錯しても安全
            // （2 回目の呼び出しは `current !== entry` で何もしない）。
            this.evictEntry(id, existing);
            debugLogger.warn(
              `pool self-heal: evicted terminal entry ${id} ` +
                `(state='${existing.currentState}', serverName='${serverName}') ` +
                `mid-attach race; falling through to spawn fresh entry`,
            );
          } else {
            throw err;
          }
        }
      } else if (existing && existing.isTerminated()) {
        //
        // pre-existing terminal entry that hadn't been evicted yet
        // (e.g. mid-`forceShutdown` between the sync `state='closed'`
        // assignment and the async `await sweepAndDisconnect` →
        // `onClosed` tail). `evictEntry` is identity-checked + budget-
        // releasing, mirroring the eventual onClosed semantics. Pre-
        // fix the bare `entries.delete(id)` here permanently leaked
        // the budget slot for this race.
        // 日本語
        // まだ追い出されていない既存の終了状態エントリ（例: `forceShutdown` の途中で、同期的な
        // `state='closed'` の代入と、非同期の `await sweepAndDisconnect` → `onClosed` の後半の間）。
        // `evictEntry` は同一性チェック付きで予算も解放し、最終的な onClosed と同じ意味になる。
        // 修正前はここも素の `entries.delete(id)` で、この競合で予算スロットが永久にリークしていた。
        this.evictEntry(id, existing);
        debugLogger.warn(
          `pool self-heal: evicted stale terminal entry ${id} ` +
            `(state='${existing.currentState}', serverName='${serverName}') ` +
            `before fast-path attach; falling through to spawn fresh entry`,
        );
      }
    }

    // Below this point we're committed to creating a NEW connection
    // (pooled spawn OR unpooled). Apply the workspace budget check
    // by NAME — divergent fingerprints for the same name share one
    // slot (matches v1's "configured server slots" semantic).
    //
    // pre-fix the
    // budget check ran AFTER the `!isPoolable` early-return, so
    // unpooled HTTP/SSE/SDK-MCP connections bypassed enforcement
    // entirely (`--mcp-client-budget=2` would let 3 HTTP MCP servers
    // connect without refusal). Now the check applies uniformly to
    // both branches; refusal under enforce mode throws
    // BudgetExhaustedError so the caller's catch translates to
    // `refused_batch` in the snapshot.
    //
    // hoist `reservationResult` into outer scope so the catch blocks
    // below can distinguish `'reserved'` (THIS acquire actually
    // consumed a slot, must roll back on failure) from
    // `'already_held'` (a same-name sibling held the slot, this
    // acquire reserved nothing, must NOT release on failure). Pre-
    // R24 the catches called `budget.release(serverName)` whenever
    // `!hasNameSibling()` was true — a sibling concurrently evicted
    // between this acquire's `tryReserve` and the catch would cause
    // a phantom release of a slot this acquire never reserved,
    // drifting the budget counter (false-positive
    // `BudgetExhaustedError` refusals or under-counted over-spawn).
    //
    // 日本語
    // ここから先は「新しい接続（プールでの起動、または非プール）」を作ることが確定している。
    // ワークスペースの予算チェックを名前単位で適用する — 同じ名前でフィンガープリントが異なるものは
    // 1 スロットを共有する（v1 の「設定済みサーバーのスロット」という意味と一致）。
    //
    // 修正前は予算チェックが `!isPoolable` の早期 return の「後」で行われていたため、非プールの
    // HTTP/SSE/SDK-MCP 接続は制限を完全にすり抜けていた（`--mcp-client-budget=2` でも 3 つの HTTP MCP
    // サーバーが拒否されずに接続できた）。現在はどちらの分岐にも同じくチェックを適用し、enforce モードでの
    // 拒否は BudgetExhaustedError を投げ、呼び出し側の catch がスナップショットの `refused_batch` に変換する。
    //
    // `reservationResult` を外側のスコープに持ち上げ、下の catch で `'reserved'`（この acquire が実際に
    // スロットを消費した。失敗時はロールバック必須）と `'already_held'`（同名の兄弟がスロットを保持しており、
    // この acquire は何も予約していない。失敗時に解放してはならない）を区別できるようにする。R24 以前は
    // `!hasNameSibling()` が true なら catch が常に `budget.release(serverName)` を呼んでいたため、
    // この acquire の `tryReserve` から catch までの間に兄弟が並行して追い出されると、予約していない
    // スロットを幻の解放（phantom release）してしまい、予算カウンタがずれていた（誤った
    // `BudgetExhaustedError` 拒否や、過剰起動の過少計上）。
    let reservationResult: 'reserved' | 'already_held' | undefined;
    if (this.opts.budget !== undefined) {
      const reservation = this.opts.budget.tryReserve(serverName);
      if (reservation === 'refused') {
        const transport = mcpTransportOf(cfg);
        this.opts.budget.recordRefusal(serverName, transport);
        throw new BudgetExhaustedError(
          serverName,
          this.opts.budget.getBudget() ?? 0,
          this.opts.budget.getReservedCount(),
        );
      }
      // 'reserved' or 'already_held' both proceed — `already_held`
      // means same-name divergent-fingerprint or a reconnect-after-
      // drain. Either way no slot is newly consumed.
      // 日本語
      // 'reserved' と 'already_held' はどちらも先へ進む — `already_held` は同名で別フィンガープリント、
      // または drain 後の再接続を意味する。どちらの場合も（already_held では）新たに消費されるスロットはない。
      reservationResult = reservation;
    }

    // SDK MCP / non-pooled HTTP go through the per-session bypass.
    // （SDK MCP / プール対象外の HTTP は、セッション単位の迂回経路を通る）
    if (!poolable) {
      try {
        return await this.createUnpooledConnection(
          serverName,
          cfg,
          sessionId,
          sessionToolRegistry,
          sessionPromptRegistry,
          sessionResourceRegistry,
        );
      } catch (err) {
        // Only release if THIS acquire actually reserved a new slot.
        // `'already_held'` means the sibling holds it; not ours to
        // release.
        // 日本語
        // この acquire が実際に新しいスロットを予約した場合だけ解放する。
        // `'already_held'` は兄弟が保持しているという意味で、こちらが解放すべきものではない。
        this.rollbackReservationOnSpawnFailure(reservationResult, serverName);
        throw err;
      }
    }

    // From here on poolable === true → id !== undefined (TS doesn't
    // narrow the local across the early-returns above, so re-narrow
    // explicitly via a type predicate). Throwing is unreachable; the
    // assertion documents the invariant for the spawn-in-flight block.
    // 日本語
    // ここから先は poolable === true → id !== undefined（TS は上の早期 return をまたいでローカル変数の型を
    // 絞り込まないので、明示的に絞り込み直す）。throw には到達しない。このアサーションは
    // spawn-in-flight ブロックの不変条件を明文化するためのもの。
    if (id === undefined) {
      throw new Error('unreachable: poolable && id === undefined');
    }
    // In-flight path: another acquire for the same key is already
    // spawning the entry. Await its completion, then attach.
    // 日本語
    // 起動中の経路: 同じキーへの別の acquire が既にエントリを起動中。その完了を待ってから attach する。
    let inFlight = this.spawnInFlight.get(id);
    if (!inFlight) {
      const spawnPromise = this.spawnEntry(serverName, cfg, id);
      // Order of cleanup matters: `finally` removes the in-flight
      // promise from `spawnInFlight` BEFORE the catch block runs the
      // budget rollback, so `hasNameSibling` (which inspects
      // `spawnInFlight.keys`) sees the post-cleanup state.
      // race-fix: previously the rollback only checked `this.entries`
      // and a sibling entry could prematurely keep the slot reserved
      // even when this rollback should have released it.
      // 日本語
      // 後片付けの順序が重要: `finally` が `spawnInFlight` から起動中の Promise を除去してから catch ブロックが
      // 予算のロールバックを行うので、`hasNameSibling`（`spawnInFlight.keys` を見る）は後片付け後の状態を見る。
      // 競合の修正: 以前はロールバックが `this.entries` しか見ておらず、本来解放すべき場面でも兄弟エントリが
      // 早まってスロットを予約し続けることがあった。
      // 【補足】`.finally().catch()` の連鎖は Java の CompletableFuture の whenComplete/exceptionally に近い。
      inFlight = spawnPromise
        .finally(() => {
          this.spawnInFlight.delete(id);
        })
        .catch((err) => {
          // roll back the slot reservation on
          // spawn failure so a transient connect failure
          // doesn't leak the slot until daemon restart.
          //
          // Contract (codified as `rollbackReservationOnSpawnFailure`
          // helper): only release if THIS acquire actually
          // reserved a new slot (`reservationResult === 'reserved'`).
          // `'already_held'` means a sibling holds the slot — phantom-
          // releasing here would decrement the counter if the sibling
          // were concurrently evicted between `tryReserve` and this
          // catch.
          // 日本語
          // 起動失敗時にスロット予約をロールバックし、一時的な接続失敗でデーモン再起動までスロットが
          // リークしないようにする。
          //
          // 契約（`rollbackReservationOnSpawnFailure` ヘルパーとして明文化）: この acquire が実際に
          // 新しいスロットを予約した場合（`reservationResult === 'reserved'`）だけ解放する。
          // `'already_held'` は兄弟が保持しているという意味 — ここで幻の解放をすると、`tryReserve` から
          // この catch までの間に兄弟が並行して追い出された場合にカウンタを減らしてしまう。
          this.rollbackReservationOnSpawnFailure(reservationResult, serverName);
          throw err;
        });
      this.spawnInFlight.set(id, inFlight);
    }
    // index the
    // sessionId BEFORE `await inFlight`. Symmetric to on the
    // unpooled path. Pre-fix the in-flight branch indexed only after
    // `attach` succeeded (former line 351), so `releaseSession(sessionId)`
    // fired during the await window walked an empty `sessionToEntries`
    // entry and missed the in-flight acquire. With the early index a
    // concurrent `releaseSession` AFTER the spawn's `entries.set` runs
    // finds the entry via the reverse index and invokes
    // `forceShutdown`, which the post-await `isTerminated()` guard
    // below catches. NOTE: a `releaseSession` that fires BEFORE
    // spawnEntry's `entries.set` is still a residual race — the reverse
    // index has the id but `entries.get(id)` is `undefined` so
    // `releaseSession`'s loop skips. Closing that window requires
    // per-session cancellation plumbing (tracked as a follow-up).
    // 日本語
    // `await inFlight` の「前」に sessionId を索引に登録する（非プール経路と対称）。修正前は起動中の分岐で
    // `attach` 成功後にしか登録しなかったので、await の間に発火した `releaseSession(sessionId)` は空の
    // `sessionToEntries` を走査して起動中の acquire を見落としていた。早期登録により、起動処理の
    // `entries.set` の「後」に並行して走る `releaseSession` は逆引き索引からエントリを見つけて
    // `forceShutdown` を呼び、下の await 後の `isTerminated()` ガードがそれを検知する。
    // 注意: spawnEntry の `entries.set` より「前」に発火する `releaseSession` は依然として残る競合
    // — 逆引き索引には ID があるが `entries.get(id)` が `undefined` なので `releaseSession` のループは
    // 読み飛ばす。この隙間を閉じるにはセッション単位のキャンセル機構が必要（後続課題として管理）。
    this.indexAttach(sessionId, id);

    let entry: PoolEntry;
    try {
      entry = await inFlight;
    } catch (err) {
      // Roll back the early index on spawn failure so a later
      // `releaseSession(sessionId)` doesn't iterate a stale id with
      // no matching entry.
      // 日本語
      // 起動失敗時は早期登録した索引を戻し、後の `releaseSession(sessionId)` が対応エントリの無い
      // 古い ID を走査しないようにする。
      this.indexDetach(sessionId, id);
      throw err;
    }

    // Post-await terminal-state guard: a concurrent
    // `releaseSession` after `entries.set` may have invoked
    // `forceShutdown` on the now-spawned entry, flipping state to
    // 'closed'. `attach` would throw with a deep "Cannot attach in
    // state closed" error; we surface a clearer message and clean up
    // the reverse index.
    // 日本語
    // await 後の終了状態ガード: `entries.set` の後に並行して走った `releaseSession` が、起動直後のエントリに
    // `forceShutdown` を呼んで状態を 'closed' にしているかもしれない。その場合 `attach` は奥深くで
    // "Cannot attach in state closed" を投げるので、より分かりやすいメッセージを出し逆引き索引を片付ける。
    if (!this.entries.has(id) || entry.isTerminated()) {
      this.indexDetach(sessionId, id);
      throw new Error(
        `PoolEntry ${id} torn down before attach (concurrent release)`,
      );
    }

    try {
      const conn = this.attachPooledSession(
        entry,
        id,
        serverName,
        cfg,
        sessionId,
        sessionToolRegistry,
        sessionPromptRegistry,
        sessionResourceRegistry,
      );
      // re-index
      // AFTER attach succeeds. Pre-fix the early `indexAttach` at the
      // top of this branch was enough on the unpooled path
      // because a concurrent `releaseSession` during the spawn window
      // there always invoked `forceShutdown('manual')` (unpooled +
      // refs=0 → terminal), which the `isTerminated()` guard above
      // caught. On the POOLED path a concurrent `releaseSession`
      // instead calls `entry.startDrainTimer()` (state='draining',
      // NOT terminal) AND then `sessionToEntries.delete(sessionId)`.
      // The post-await guard wouldn't fire (state is 'draining', not
      // 'closed'/'failed'), `attach` would transition the entry back
      // to 'active' and add the ref — but `sessionToEntries[sessionId]`
      // would be empty, so subsequent `releaseSession(sessionId)`
      // returned early without ever dropping the ref. Result: leaked
      // pool ref for the entry's lifetime.
      //
      // Re-running `indexAttach` is idempotent (the underlying
      // `Set.add` is a no-op if the id is already there in the rare
      // case `releaseSession` didn't fire). The early indexAttach at
      // the top stays — it's load-bearing for the `isTerminated()`
      // guard to actually find an entry to forceShutdown if a
      // releaseSession DOES race AFTER `entries.set` runs.
      // 日本語
      // attach 成功「後」に索引を再登録する。非プール経路では先頭の早期 `indexAttach` で十分だった。
      // 起動中に並行して走る `releaseSession` は必ず `forceShutdown('manual')`（非プール + refs=0 → 終了状態）
      // を呼び、上の `isTerminated()` ガードが検知できたからである。しかしプール経路では、並行する
      // `releaseSession` は代わりに `entry.startDrainTimer()`（state='draining'。終了状態ではない）を呼び、
      // その後 `sessionToEntries.delete(sessionId)` を行う。await 後のガードは発火せず（'closed'/'failed' ではなく
      // 'draining'）、`attach` がエントリを 'active' に戻して参照を追加する — しかし
      // `sessionToEntries[sessionId]` は空なので、その後の `releaseSession(sessionId)` は参照を外さずに
      // 早期 return していた。結果: エントリの寿命の間プールの参照がリークする。
      //
      // `indexAttach` の再実行は冪等（`releaseSession` が発火しなかったまれなケースでは、ID が既にあるので
      // 内部の `Set.add` は何もしない）。先頭の早期 indexAttach は残す — `entries.set` の「後」に
      // releaseSession が競合した場合に、`isTerminated()` ガードが forceShutdown 対象のエントリを実際に
      // 見つけるために欠かせない。
      this.indexAttach(sessionId, id);
      return conn;
    } catch (err) {
      // Defensive: if `attach` throws between the `isTerminated` check
      // and this line (narrow but possible race window), clean up the
      // early index. Without this, `releaseSession` would later
      // iterate the stale id.
      // 日本語
      // 防御的処理: `isTerminated` チェックとこの行の間（狭いがありうる競合の隙間）で `attach` が例外を
      // 投げた場合、早期登録した索引を片付ける。これが無いと後で `releaseSession` が古い ID を走査する。
      this.indexDetach(sessionId, id);
      throw err;
    }
  }

  /**
   * Drop one session's reference to a connection. Starts the drain
   * grace timer if this was the last reference.
   *
   * Idempotent on unknown id (e.g. entry already closed via restart
   * or shutdown).
   *
   * 日本語
   * あるセッションの接続への参照を 1 つ外す。最後の参照だった場合は drain の猶予タイマーを開始する。
   * 未知の ID に対しては冪等（例: 再起動やシャットダウンで既に閉じたエントリ）。
   * 【補足】非プール（unpooled）エントリはセッション専用なので、猶予なしで即座に強制終了する。
   * `void promise` は「Promise を意図的に待たない」ことを示す書き方（未処理 Promise の lint 警告回避）。
   */
  release(id: ConnectionId, sessionId: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.detach(sessionId);
    this.indexDetach(sessionId, id);
    if (entry.refs.size === 0) {
      if (this.unpooledIds.has(id)) {
        void entry.forceShutdown('manual');
        return;
      }
      entry.startDrainTimer(this.opts.drainDelayMs);
    }
  }

  /**
   * Bulk release all entries `sessionId` currently holds. O(refs of
   * this session) via the reverse index. Use this from
   * `acpAgent.killSession` to ensure no leaked refs.
   *
   * 日本語
   * `sessionId` が現在保持している全エントリを一括解放する。逆引き索引により、このセッションの参照数に
   * 比例する O(refs) で済む。参照のリークを防ぐため `acpAgent.killSession` から使うこと。
   */
  releaseSession(sessionId: string): void {
    const ids = this.sessionToEntries.get(sessionId);
    if (!ids) return;
    // Snapshot the set since detach mutates state.
    // （detach が状態を変更するので、集合のスナップショットを取ってから反復する）
    const idList = [...ids];
    for (const id of idList) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      entry.detach(sessionId);
      if (entry.refs.size === 0) {
        if (this.unpooledIds.has(id)) {
          void entry.forceShutdown('manual');
          continue;
        }
        entry.startDrainTimer(this.opts.drainDelayMs);
      }
    }
    this.sessionToEntries.delete(sessionId);
  }

  /**
   * Restart all pool entries matching `serverName`, or just the one
   * with `entryIndex` if specified. Runs in parallel via
   * `Promise.all` with per-entry try/catch (rejections never escape);
   * returns per-entry results so the caller can surface per-entry
   * success/failure (restart route). Note: the previous
   * docstring named `Promise.allSettled`, but the implementation
   * actually uses `Promise.all` — the per-entry try/catch makes
   * Promise.all safe but the docstring was misleading.
   *
   * 日本語
   * `serverName` に一致する全プールエントリ、または `entryIndex` が指定されていればその 1 つを再起動する。
   * エントリごとの try/catch 付きで `Promise.all` により並列実行し（reject が外へ漏れることはない）、
   * 呼び出し側（restart ルート）がエントリごとの成否を表示できるよう、エントリごとの結果を返す。
   * 注: 以前のドキュメントは `Promise.allSettled` と書いていたが、実装は実際には `Promise.all` を使う
   * — エントリごとの try/catch により Promise.all でも安全だが、ドキュメントが誤解を招いていた。
   */
  async restartByName(
    serverName: string,
    opts?: { entryIndex?: number },
  ): Promise<
    Array<{
      entryIndex: number;
      restarted: boolean;
      durationMs?: number;
      reason?: string;
    }>
  > {
    // defense-in-depth
    // gate matching `acquire()`'s `draining` check. Pre-fix
    // `restartByName` could call `entry.restart()` mid-`drainAll()`,
    // spawning a fresh subprocess via `client.connect()` that
    // wasn't in the entry snapshot drainAll captured — leak path.
    // 日本語
    // 多層防御: `acquire()` の `draining` チェックに合わせたゲート。修正前は `drainAll()` の途中でも
    // `restartByName` が `entry.restart()` を呼べたため、`client.connect()` で drainAll が取得した
    // エントリのスナップショットに含まれない新しいサブプロセスが起動され、リークの経路になっていた。
    if (this.draining) return [];
    const matching = [...this.entries.values()].filter(
      (e) =>
        e.serverName === serverName &&
        (opts?.entryIndex === undefined || e.entryIndex === opts.entryIndex),
    );
    if (matching.length === 0) return [];
    return Promise.all(
      matching.map(async (entry) => {
        const started = Date.now();
        try {
          await entry.restart();
          //
          // re-arm the drain timer if the restarted entry has no
          // subscribers. `doRestart` unconditionally cancels both
          // `drainTimer` and `maxIdleTimer` at the top so the restart
          // can proceed atomically, but pre-fix the success
          // path never restored the drain lifecycle. If an operator
          // invokes `/workspace/mcp/<srv>/restart` on an idle entry
          // (refs=0, drain timer running), the entry transitioned back
          // to `'active'` and then sat forever with no subscribers
          // a leaked subprocess until the next restart or `drainAll`.
          // Re-arming here hands the lifecycle back to the standard
          // refs=0 → drain → close path. We do this at the pool level
          // rather than inside `entry.restart()` so the operator-
          // configured pool `drainDelayMs` is used instead of
          // `PoolEntry.opts.drainDelayMs` (which defaults to 30s and
          // is independent of the pool's setting).
          // 日本語
          // 再起動したエントリに購読者がいなければ drain タイマーを再設定する。`doRestart` は再起動を
          // 不可分に進めるため先頭で `drainTimer` と `maxIdleTimer` の両方を無条件に取り消すが、修正前は
          // 成功経路で drain のライフサイクルを元に戻していなかった。運用者がアイドル状態のエントリ
          // （refs=0、drain タイマー稼働中）に `/workspace/mcp/<srv>/restart` を実行すると、エントリは
          // `'active'` に戻ったあと購読者がいないまま放置され、次の再起動か `drainAll` までサブプロセスが
          // リークしていた。ここで再設定することで、標準の refs=0 → drain → close の経路にライフサイクルを
          // 戻す。`entry.restart()` 内ではなくプール側で行うのは、`PoolEntry.opts.drainDelayMs`（既定 30 秒で
          // プールの設定とは独立）ではなく、運用者が設定したプールの `drainDelayMs` を使うため。
          if (entry.refs.size === 0 && !this.unpooledIds.has(entry.id)) {
            entry.startDrainTimer(this.opts.drainDelayMs);
          }
          return {
            entryIndex: entry.entryIndex,
            restarted: true,
            durationMs: Date.now() - started,
          };
        } catch (err) {
          return {
            entryIndex: entry.entryIndex,
            restarted: false,
            reason: String(err instanceof Error ? err.message : err),
          };
        }
      }),
    );
  }

  // the pool-level
  // `onEntryEvent(id, listener)` subscriber API was removed since
  // it had zero callers — F4 (status stream route) was supposed to
  // consume it but isn't shipping in this PR. Sessions still
  // subscribe to entry events via `PooledConnection.on('event', ...)`
  // (used by `McpClientManager` for the `'failed'` evict path);
  // re-introduce the pool-level `onEntryEvent` API alongside its
  // first concrete F4 consumer.
  //
  // 日本語
  // プールレベルの `onEntryEvent(id, listener)` 購読 API は呼び出し元が 0 だったため削除した
  // — F4（状態ストリームのルート）が使う予定だったが、この PR では出荷しない。セッションは引き続き
  // `PooledConnection.on('event', ...)` でエントリのイベントを購読する（`McpClientManager` が `'failed'` 時の
  // 追い出し経路で使用）。プールレベルの `onEntryEvent` API は、F4 の最初の具体的な利用者と一緒に再導入する。

  /**
   * Snapshot the pool's current state for the daemon's
   * `GET /workspace/mcp` status route. Returns a plain object so the
   * caller can serialize directly.
   *
   * `entryCount` per server name + `entrySummary` array
   * (opaque `entryIndex`, NOT raw fingerprint) for multi-entry name
   * collisions.
   *
   * 日本語
   * デーモンの `GET /workspace/mcp` 状態ルート向けに、プールの現在の状態のスナップショットを取る。
   * 呼び出し側がそのままシリアライズできるよう、プレーンなオブジェクトを返す。
   * 同名の複数エントリに対しては、サーバー名ごとの `entryCount` と `entrySummary` 配列
   * （生のフィンガープリントではなく不透明な `entryIndex`）を返す。
   * 【補足】フィンガープリントは設定（秘密情報を含みうる）から計算されるため外部に出さない【推測】。
   */
  getSnapshot(): McpPoolSnapshot {
    const byName = new Map<
      string,
      {
        entryCount: number;
        entrySummary: Array<{
          entryIndex: number;
          refs: number;
          status: MCPServerStatus;
        }>;
      }
    >();
    let total = 0;
    let subprocessCount = 0;
    for (const entry of this.entries.values()) {
      const status = entry.getLocalStatus();
      if (status === MCPServerStatus.CONNECTED) {
        total += 1;
        // only
        // count `stdio` toward `subprocessCount`. Websocket transports
        // dial a (potentially remote) MCP server over the network and
        // don't spawn a local OS child — including them inflates the
        // subprocess metric and misleads operators doing capacity
        // planning. Read transport via the new `entry.transportKind`
        // getter so `entry.cfg` (carrying secrets) stays encapsulated.
        // 日本語
        // `subprocessCount` には `stdio` だけを数える。websocket トランスポートは（リモートかもしれない）
        // MCP サーバーへネットワーク接続するだけでローカルの OS 子プロセスを起動しない — 含めると
        // サブプロセス指標が水増しされ、容量計画をする運用者を誤らせる。秘密情報を含む `entry.cfg` を
        // カプセル化したままにするため、新しい `entry.transportKind` ゲッター経由でトランスポートを読む。
        if (entry.transportKind === 'stdio') {
          subprocessCount += 1;
        }
      }
      const row = byName.get(entry.serverName) ?? {
        entryCount: 0,
        entrySummary: [],
      };
      row.entryCount += 1;
      row.entrySummary.push({
        entryIndex: entry.entryIndex,
        refs: entry.refs.size,
        status,
      });
      byName.set(entry.serverName, row);
    }
    return {
      total,
      subprocessCount,
      byName: Object.fromEntries(byName.entries()),
    };
  }

  /**
   * Aggregate the local statuses of all entries that share `name`,
   * collapsing to a single MCPServerStatus per the "any-CONNECTED
   * wins" rule. Called by individual `PoolEntry` instances
   * via the callback wired in their constructor.
   *
   * 日本語
   * `name` を共有する全エントリのローカル状態を集約し、「どれか 1 つでも CONNECTED なら CONNECTED」の
   * 規則で 1 つの MCPServerStatus にまとめる。各 `PoolEntry` から、コンストラクタで渡された
   * コールバック経由で呼ばれる。
   * 【補足】優先度は CONNECTED > CONNECTING > DISCONNECTED。結果は mcp-status.ts のグローバル状態に書かれる。
   */
  aggregateStatusByName(serverName: string): MCPServerStatus {
    let sawConnecting = false;
    for (const entry of this.entries.values()) {
      if (entry.serverName !== serverName) continue;
      const s = entry.getLocalStatus();
      if (s === MCPServerStatus.CONNECTED) return MCPServerStatus.CONNECTED;
      if (s === MCPServerStatus.CONNECTING) sawConnecting = true;
    }
    return sawConnecting
      ? MCPServerStatus.CONNECTING
      : MCPServerStatus.DISCONNECTED;
  }

  /**
   * Graceful (or force) shutdown of all entries. Used by `QwenAgent.close`.
   *
   * Returns `DrainResult` with counts for shutdown logging. Wall-clock
   * bounded by `timeoutMs` (default 10s); entries that fail to close
   * within budget are reported in `errors` and the pool nevertheless
   * clears its maps (caller is exiting the process).
   *
   * 日本語
   * 全エントリを正常に（または強制的に）シャットダウンする。`QwenAgent.close` から使われる。
   *
   * シャットダウンのログ用に件数を含む `DrainResult` を返す。実時間は `timeoutMs`（既定 10 秒）で
   * 上限が決まり、時間内に閉じられなかったエントリは `errors` に報告されるが、それでもプールは
   * Map をクリアする（呼び出し側はプロセスを終了しようとしているため）。
   * 【補足】手順: (1) draining フラグで新規 acquire を拒否 → (2) 起動中の spawn を期限付きで待つ →
   * (3) エントリのスナップショットを取り全エントリを並列に forceShutdown → (4) 残り時間で打ち切り →
   * (5) 件数を確定して内部 Map をクリア。
   */
  async drainAll(opts?: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<DrainResult> {
    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const force = opts?.force ?? false;

    // block new
    // acquires for the duration of drain. After this flag flips,
    // `acquire` rejects with a "draining" error so a session
    // attempting to attach mid-drain doesn't end up holding a handle
    // to an entry that's about to be force-closed.
    // 日本語
    // drain の間は新しい acquire を遮断する。このフラグが立つと `acquire` は "draining" エラーで拒否するので、
    // drain 中に attach しようとしたセッションが、まもなく強制終了されるエントリのハンドルを握ることはない。
    this.draining = true;
    const deadline = Date.now() + timeoutMs;

    // Wait for in-flight spawn promises to settle BEFORE taking the
    // entry snapshot, so a spawn that's about to call
    // `this.entries.set(id, entry)` doesn't sneak past `entries.clear()`
    // and leak. `Promise.allSettled` tolerates spawn rejection (the
    // failed entry simply won't appear in `this.entries`).
    //
    // the
    // `Promise.allSettled` wait was previously UNBOUNDED — a spawn
    // with a large `discoveryTimeoutMs` override (or a stuck spawn
    // running its own 30s default) would block daemon shutdown for
    // the full discovery timeout BEFORE `drainAll`'s 8-10s budget
    // even began, defeating the caller's shutdown deadline. Now the
    // in-flight wait races against the SAME `timeoutMs` budget; if
    // it doesn't settle, we proceed with whatever entries are
    // already in `this.entries` (the rest will be force-closed via
    // `clear()` below). Per-spawn timeouts bound individual
    // spawns; the race here is the safety net for misconfigured
    // overrides.
    //
    // 日本語
    // エントリのスナップショットを取る「前」に起動中の spawn の Promise が決着するのを待つ。まもなく
    // `this.entries.set(id, entry)` を呼ぼうとしている spawn が `entries.clear()` をすり抜けてリークしないように
    // するため。`Promise.allSettled` は spawn の reject を許容する（失敗したエントリは `this.entries` に現れない
    // だけ）。
    //
    // 以前は `Promise.allSettled` の待機に上限が無かった — 大きな `discoveryTimeoutMs` の上書きを持つ spawn
    // （または既定の 30 秒で止まっている spawn）があると、`drainAll` の 8〜10 秒の予算が始まる前に
    // ディスカバリーのタイムアウト全体の間デーモン終了をブロックし、呼び出し側の終了期限を台無しにしていた。
    // 現在は起動中の待機を「同じ」`timeoutMs` の予算と競争（race）させる。決着しなければ、既に
    // `this.entries` にあるエントリで先へ進む（残りは下の `clear()` で強制的に捨てられる）。
    // spawn ごとのタイムアウトが個々の spawn を制限し、ここでの race は設定ミスの上書きに対する安全網である。
    // 【補足】Promise.race は最初に決着した Promise の結果を採用する。タイマーの unref() は、このタイマーだけが
    // 残っていてもプロセス終了を妨げないようにする Node.js の機能。
    if (this.spawnInFlight.size > 0) {
      const spawnWait = Promise.allSettled([...this.spawnInFlight.values()]);
      let inflightTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        spawnWait.then(() => {
          if (inflightTimer) clearTimeout(inflightTimer);
        }),
        new Promise<void>((resolve) => {
          inflightTimer = setTimeout(
            () => {
              const stuckIds = [...this.spawnInFlight.keys()];
              debugLogger.warn(
                `drainAll: spawnInFlight wait timed out after ${timeoutMs}ms; ` +
                  `${stuckIds.length} spawn(s) still in-flight: ${stuckIds.join(
                    ', ',
                  )}. Proceeding with drain.`,
              );
              resolve();
            },
            Math.max(0, deadline - Date.now()),
          );
          inflightTimer.unref?.();
        }),
      ]);
    }
    // Snapshot AFTER spawnInFlight settles (or timed out) so any
    // entry that just got `entries.set` from a completing spawn is
    // in the list.
    // 日本語
    // spawnInFlight が決着した（またはタイムアウトした）「後」にスナップショットを取り、完了したばかりの spawn が
    // `entries.set` したエントリも一覧に含める。
    const entries = [...this.entries.values()];
    const drained: number[] = [];
    const errors: Array<{
      entryIndex: number;
      serverName: string;
      error: string;
    }> = [];
    const shutdownPromises = entries.map((entry) =>
      entry
        .forceShutdown(force ? 'manual' : 'drain_timer')
        .then(() => drained.push(entry.entryIndex))
        .catch((err: unknown) => {
          errors.push({
            entryIndex: entry.entryIndex,
            serverName: entry.serverName,
            error: String(err instanceof Error ? err.message : err),
          });
        }),
    );
    // clear the timer
    // when the shutdown promises win the race (otherwise it stays
    // armed until natural fire — `unref` prevents process hang but
    // the timer object leaks). Snapshot `drained` / `errors` lengths
    // BEFORE returning so the caller doesn't receive a live
    // reference to mutating arrays (background `shutdownPromises`
    // can keep pushing if any settle after the timeout). The
    // `forced` count is computed via subtraction at the snapshot
    // moment and clamped to non-negative so a late settle pushing
    // into `drained` after the snapshot can't make `forced` go
    // negative.
    // 日本語
    // シャットダウンの Promise 群が race に勝ったらタイマーを解除する（さもないと自然に発火するまで設定された
    // まま残る — `unref` によりプロセスが止まることはないが、タイマーオブジェクトがリークする）。返す前に
    // `drained` / `errors` の長さをスナップショットし、呼び出し側が変化し続ける配列への生の参照を受け取らない
    // ようにする（タイムアウト後に決着したバックグラウンドの `shutdownPromises` が push し続けうるため）。
    // `forced` の件数はスナップショット時点の引き算で求め、0 未満にならないよう丸める。スナップショット後に
    // 遅れて決着して `drained` に push されても、`forced` が負にならないようにするため。
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const remaining = Math.max(0, deadline - Date.now());
    await Promise.race([
      Promise.all(shutdownPromises).then(() => {
        if (drainTimer) clearTimeout(drainTimer);
      }),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => resolve(), remaining);
        drainTimer.unref?.();
      }),
    ]);
    const drainedCount = drained.length;
    const errorsCount = errors.length;
    const forced = Math.max(0, entries.length - drainedCount - errorsCount);
    const errorsCopy = [...errors];
    this.entries.clear();
    this.unpooledIds.clear();
    this.sessionToEntries.clear();
    this.spawnInFlight.clear();
    return {
      drained: drainedCount,
      forced,
      errors: errorsCopy,
    };
  }

  // ---------- internals ----------
  // （ここから下は内部実装）

  /**
   * shared
   * view+attach helper for the two POOLED `acquire()` branches (the
   * fast-path for an existing entry, and the post-spawn attach after
   * `await inFlight`). Pre-fix both branches inlined the same 3-step
   * pattern (build view → entry.attach → return) with identical
   * release-callback wiring; stated cleanup goal is to dedupe
   * without losing the per-call-site race-window invariant comments
   * that explain WHY each branch's surrounding ordering is what it is.
   *
   * NOT used by `createUnpooledConnection` — the unpooled release
   * callback runs `entry.forceShutdown('manual')` directly (no pool
   * refcount accounting since unpooled entries are per-session) and
   * also calls `indexDetach` from the release callback itself.
   *
   * Caller is responsible for:
   *   - Terminal-state pre-check (`!entry.isTerminated()`) + race-
   *     window self-heal (`evictEntry` on the catch path).
   *   - Reverse-index ordering (early `indexAttach` BEFORE await on
   *     the post-spawn branch; AFTER attach on the fast-path;
   *     re-indexAttach AFTER attach on post-spawn).
   *   The race-window comments live at the call sites because they
   *   describe the surrounding ordering, not the attach itself.
   *
   * 日本語
   * プール対象の `acquire()` の 2 つの分岐（既存エントリへの高速経路と、`await inFlight` 後の起動後 attach）
   * で共有する view 生成 + attach のヘルパー。修正前は両分岐が同じ 3 手順（view を作る → entry.attach →
   * 返す）を同一の release コールバック配線ごとインラインで書いていた。目的は、各分岐の前後の順序が
   * なぜそうなっているかを説明する呼び出し箇所ごとの競合コメントを失わずに、重複を除くこと。
   *
   * `createUnpooledConnection` では使わない — 非プールの release コールバックは
   * `entry.forceShutdown('manual')` を直接実行し（非プールのエントリはセッション専用なのでプールの参照カウント
   * 管理は不要）、release コールバック自身で `indexDetach` も呼ぶ。
   *
   * 呼び出し側の責任:
   *   - 終了状態の事前チェック（`!entry.isTerminated()`）と、競合時の自己修復（catch 経路での `evictEntry`）。
   *   - 逆引き索引の順序（起動後の分岐では await の前に早期 `indexAttach`、高速経路では attach の後、
   *     起動後の分岐では attach の後に再度 indexAttach）。
   *   競合に関するコメントは attach 自体ではなく前後の順序を説明するものなので、呼び出し箇所に置いている。
   */
  private attachPooledSession(
    entry: PoolEntry,
    id: ConnectionId,
    serverName: string,
    cfg: MCPServerConfig,
    sessionId: string,
    sessionToolRegistry: ToolRegistry,
    sessionPromptRegistry: PromptRegistry,
    sessionResourceRegistry: ResourceRegistry,
  ): PooledConnection {
    const view = new SessionMcpView(
      sessionToolRegistry,
      sessionPromptRegistry,
      sessionResourceRegistry,
      sessionId,
      serverName,
      cfg,
    );
    return entry.attach(sessionId, view, {
      release: () => this.release(id, sessionId),
    });
  }

  /**
   * Roll back THIS acquire's slot reservation on
   * spawn failure. Used by both the unpooled-spawn catch and the
   * pooled-spawn-in-flight catch — both decisions are identical:
   *   - `'reserved'` → THIS acquire newly held the slot; release
   *                        if no sibling holds it
   *   - `'already_held'` → sibling holds it; never release here (the
   *                        sibling's own onClosed / evictEntry will
   *                        handle it). Pre-R24 the bare
   *                        `!hasNameSibling()` check would phantom-
   *                        release a slot this acquire never reserved
   *                        when the sibling was concurrently evicted.
   *   - `undefined` → no budget configured; nothing to do.
   *
   * 日本語
   * 起動失敗時に「この acquire の」スロット予約をロールバックする。非プールの起動の catch と、プールの
   * 起動中 Promise の catch の両方で使い、判断はどちらも同じ:
   *   - `'reserved'` → この acquire が新たにスロットを確保した。兄弟が保持していなければ解放する
   *   - `'already_held'` → 兄弟が保持している。ここでは決して解放しない（兄弟自身の onClosed / evictEntry が
   *                        処理する）。R24 以前は素の `!hasNameSibling()` チェックのため、兄弟が並行して
   *                        追い出されると、この acquire が予約していないスロットを幻の解放をしていた。
   *   - `undefined` → 予算が設定されていない。何もしない。
   */
  private rollbackReservationOnSpawnFailure(
    reservationResult: 'reserved' | 'already_held' | undefined,
    serverName: string,
  ): void {
    if (
      this.opts.budget !== undefined &&
      reservationResult === 'reserved' &&
      !this.hasNameSibling(serverName)
    ) {
      this.opts.budget.release(serverName);
    }
  }

  /**
   *
   * Single source of truth for evicting a pooled entry from
   * `this.entries` AND releasing its budget slot. Used by:
   *   - The pool-managed onClosed callback (terminal-state transition
   *     paths: `forceShutdown`, `doRestart` catch, / silent-
   *     drop listener).
   *   - The fast-path self-heal branches (catch + else-if) which
   *     pre-fix called `this.entries.delete(id)` directly and bypassed
   *     budget release entirely → permanent slot leak per occurrence.
   *
   * Identity check (`current === entry`):
   *   The same id can host multiple entry objects across its lifetime
   *   (eviction + respawn). When `forceShutdown`'s async tail
   *   (`await sweepAndDisconnect`) runs concurrently with a
   *   fast-path eviction + spawn under the same id, the OLD entry's
   *   onClosed fires AFTER the NEW entry has been inserted. Without
   *   this guard, the OLD onClosed would silently evict the NEW
   *   entry and (incorrectly) release its budget slot. `entry` may
   *   be `undefined` only during the brief constructor window where
   *   the assignment hasn't completed; in production the callback
   *   is never invoked synchronously from the constructor.
   *
   * Budget release: matches the prior inline logic exactly
   * `hasNameSibling` keeps the slot reserved when divergent-
   * fingerprint entries (e.g. multi-OAuth) or in-flight spawns share
   * the name.
   *
   * 日本語
   * プールのエントリを `this.entries` から追い出し、かつ予算スロットを解放する処理の唯一の正（single source
   * of truth）。利用箇所:
   *   - プール管理の onClosed コールバック（終了状態への遷移経路: `forceShutdown`、`doRestart` の catch、
   *     silent-drop リスナー）。
   *   - 高速経路の自己修復分岐（catch と else-if）。修正前は `this.entries.delete(id)` を直接呼んで予算解放を
   *     完全に飛ばしていた → 発生するたびにスロットが永久にリーク。
   *
   * 同一性チェック（`current === entry`）:
   *   同じ ID は、その生涯の中で複数のエントリオブジェクトを持ちうる（追い出し + 再起動）。`forceShutdown` の
   *   非同期の後半（`await sweepAndDisconnect`）が、同じ ID での高速経路の追い出し + 起動と並行して走ると、
   *   新しいエントリが挿入された「後」に古いエントリの onClosed が発火する。このガードが無いと、古い onClosed が
   *   新しいエントリを黙って追い出し、その予算スロットを（誤って）解放してしまう。`entry` が `undefined` に
   *   なりうるのは、代入が完了していないコンストラクタ中の短い時間だけ。本番ではこのコールバックが
   *   コンストラクタから同期的に呼ばれることはない。
   *
   * 予算解放: 以前のインライン処理と完全に同じ — フィンガープリントの異なるエントリ（例: 複数の OAuth）や
   * 起動中の spawn が名前を共有している間は、`hasNameSibling` によりスロットを予約したままにする。
   */
  private evictEntry(id: ConnectionId, entry: PoolEntry | undefined): void {
    if (entry === undefined) return;
    const current = this.entries.get(id);
    if (current !== entry) return;
    this.entries.delete(id);
    if (this.opts.budget !== undefined) {
      if (!this.hasNameSibling(entry.serverName)) {
        this.opts.budget.release(entry.serverName);
      }
    }
  }

  // 【補足】プール対象の新しいエントリを起動する。McpClient を作り、PoolEntry で包み、
  // connect + discoverAndReturn をタイムアウト付きで実行し、成功したら entries に登録して active にする。
  // 失敗時はエントリを強制終了・除去し、クライアントを切断してから例外を投げ直す
  // （予算のロールバックは呼び出し元 acquire() の catch が担当）。
  private async spawnEntry(
    serverName: string,
    cfg: MCPServerConfig,
    id: ConnectionId,
  ): Promise<PoolEntry> {
    const entryIndex = this.allocateEntryIndex(serverName);
    const transport = mcpTransportOf(cfg);
    const entryOpts = this.opts.entryOptions(transport);

    const client = new McpClient(
      serverName,
      cfg,
      // The pool itself doesn't use the per-session registries — the
      // McpClient's `discoverAndReturn` (commit 1) is pure. Passing
      // placeholders that throw on use would catch any regression
      // where a pool path accidentally fell back to legacy `discover()`.
      // 日本語
      // プール自体はセッションごとのレジストリを使わない — McpClient の `discoverAndReturn`（commit 1）は
      // 副作用のない純粋な処理。使われると例外を投げるダミーを渡すことで、プールの経路が誤って旧来の
      // `discover()` にフォールバックするような退行を検知できる。
      poisonedToolRegistry(serverName),
      poisonedPromptRegistry(serverName),
      this.opts.workspaceContext,
      this.opts.debugMode,
      this.opts.sendSdkMcpMessage,
    );

    //
    // capture `entry` in the onClosed callback closure so the eviction
    // helper can identity-check against a respawned entry. Pre-fix the
    // callback did `entries.get(closedId)` and unconditionally
    // `entries.delete(closedId)` — but if a concurrent fast-path
    // eviction + spawn replaced this id with a NEW entry between the
    // OLD entry's terminal-state transition and its async tail
    // (`forceShutdown`'s `await sweepAndDisconnect`), `onClosed(id)`
    // would silently evict the new entry and (incorrectly) release
    // its budget slot. `evictEntry` below short-circuits when the
    // current map slot doesn't match the captured ref — safe under
    // any interleaving with 's self-heal path.
    // Mutable holder so the onClosed callback can resolve the
    // captured entry reference at fire time (not construction time
    // the entry doesn't exist yet when we build the callback).
    // `entryRef.current` is guaranteed populated before the callback
    // is ever invoked: the assignment happens synchronously after the
    // PoolEntry constructor returns, and onClosed is only called from
    // terminal-state code paths that fire AFTER construction.
    // 日本語
    // onClosed コールバックのクロージャで `entry` を捕捉し、追い出しヘルパーが再起動後のエントリと同一性を
    // 比較できるようにする。修正前はコールバックが `entries.get(closedId)` を行い無条件に
    // `entries.delete(closedId)` していた — しかし古いエントリの終了状態への遷移とその非同期の後半
    // （`forceShutdown` の `await sweepAndDisconnect`）の間に、並行する高速経路の追い出し + 起動がこの ID を
    // 新しいエントリに置き換えていると、`onClosed(id)` が新しいエントリを黙って追い出し、その予算スロットを
    // （誤って）解放していた。下の `evictEntry` は、現在の Map のスロットが捕捉した参照と一致しないと何もしない
    // — 自己修復経路とどう交錯しても安全。
    // 変更可能な入れ物（holder）を使い、onClosed コールバックが捕捉したエントリ参照を生成時ではなく発火時に
    // 解決できるようにする（コールバックを作る時点ではエントリはまだ存在しない）。`entryRef.current` は
    // コールバックが呼ばれる前に必ず設定済み: 代入は PoolEntry のコンストラクタが返った直後に同期的に行われ、
    // onClosed は生成「後」に発火する終了状態の経路からしか呼ばれない。
    // 【補足】React の useRef と同じ「{ current }」パターン。Java なら AtomicReference に近い。
    const entryRef: { current: PoolEntry | undefined } = {
      current: undefined,
    };
    const onClosedForThisEntry = (closedId: ConnectionId) => {
      this.evictEntry(closedId, entryRef.current);
    };
    const entry = new PoolEntry(
      id,
      serverName,
      entryIndex,
      cfg,
      client,
      this.cliConfig,
      entryOpts,
      onClosedForThisEntry,
      (name) => this.aggregateStatusByName(name),
    );
    entryRef.current = entry;

    try {
      //
      // bound the `connect()` + `discoverAndReturn()` sequence with
      // a wall-clock timeout matching
      // `McpClientManager.runWithDiscoveryTimeout` (stdio default
      // 30s, remote 5s, per-server `discoveryTimeoutMs` override).
      // Pre-fix a hung server's connect/discover left
      // `spawnInFlight` unresolved forever — every session sharing
      // this `ConnectionId` waited indefinitely AND the budget slot
      // was never rolled back. The timeout's `reject` triggers the
      // catch path which forces shutdown + budget rollback.
      //
      // `entries.set(id, entry)` + `entry.markActive(...)` MUST
      // live OUTSIDE the timeout-wrapped IIFE. Previously they
      // were inside; if the
      // timeout fired, the catch removed the entry and
      // forceShutdown'd it, but the IIFE kept running. When
      // connect/discover settled later, the IIFE's late `entries.set`
      // re-inserted the deleted entry and `markActive` set
      // `state='active'` + `localStatus=CONNECTED` on a transport
      // that was already disconnected by forceShutdown → zombie
      // entry that subsequent `acquire`s would attach to. Moving
      // them out of the IIFE means the timeout's reject reaches
      // the catch BEFORE these state writes can happen; if the
      // background IIFE eventually settles, its return value is
      // discarded by the rejected `await runWithTimeout(...)`.
      //
      // 日本語
      // `connect()` + `discoverAndReturn()` の一連の処理を、`McpClientManager.runWithDiscoveryTimeout` と同じ
      // 実時間のタイムアウトで制限する（stdio は既定 30 秒、リモートは 5 秒、サーバーごとの
      // `discoveryTimeoutMs` で上書き可）。修正前は、応答しないサーバーの connect/discover が `spawnInFlight` を
      // 永遠に未解決のままにし、この `ConnectionId` を共有する全セッションが無期限に待たされ、予算スロットも
      // ロールバックされなかった。タイムアウトの `reject` が catch 経路を起動し、強制終了と予算のロールバックを行う。
      //
      // `entries.set(id, entry)` と `entry.markActive(...)` は、タイムアウトで包んだ即時実行関数（IIFE）の
      // 「外」に置かなければならない。以前は中にあった。タイムアウトが発火すると catch がエントリを除去して
      // forceShutdown したが、IIFE は走り続けていた。後で connect/discover が決着すると、IIFE の遅れた
      // `entries.set` が削除済みエントリを再挿入し、`markActive` が forceShutdown で既に切断されたトランスポートに
      // `state='active'` + `localStatus=CONNECTED` を設定 → 以降の `acquire` が attach してしまうゾンビエントリに
      // なっていた。IIFE の外に出すことで、これらの状態書き込みより「前」にタイムアウトの reject が catch に届く。
      // バックグラウンドの IIFE が最終的に決着しても、その戻り値は reject 済みの `await runWithTimeout(...)` に
      // よって捨てられる。
      // 【補足】`(async () => { ... })()` は即時実行の非同期関数（IIFE）で、その場で Promise を作る書き方。
      const timeoutMs = discoveryTimeoutFor(cfg);
      const snap = await runWithTimeout(
        (async () => {
          await client.connect();
          // explicitly
          // opt out of `applyConfigFilters` for pool snapshot. Per-
          // session `SessionMcpView.applyTools` is the authoritative
          // filter (otherwise pool-mode trust + include/exclude would
          // apply twice — once at the shared snapshot level and again
          // at the per-session view, with potentially divergent
          // decisions when sessions in the same workspace have
          // different runtime trust state).
          // 日本語
          // プールのスナップショットでは `applyConfigFilters` を明示的に無効にする。セッションごとの
          // `SessionMcpView.applyTools` が正式なフィルタである（さもないとプールモードの trust と
          // include/exclude が 2 回適用される — 共有スナップショットの段階とセッションごとの view の段階で。
          // 同じワークスペースのセッションが異なる実行時 trust 状態を持つと、判断が食い違う可能性がある）。
          return client.discoverAndReturn(this.cliConfig, {
            applyConfigFilters: false,
          });
        })(),
        timeoutMs,
        `pool spawn for ${id} ` +
          `(pool will roll back the spawn and free its budget slot)`,
      );
      if (this.draining) {
        debugLogger.warn(
          `Spawn for ${id} completed while pool is draining; discarding entry`,
        );
        try {
          await entry.forceShutdown('manual');
        } catch {
          /* best effort — shutdown path already in progress （ベストエフォート — シャットダウン処理は既に進行中） */
        }
        throw new Error(`McpTransportPool is draining; discarded spawn ${id}`);
      }
      //
      // register the entry in `this.entries` BEFORE markActive's
      // updateGlobalStatus runs. Pre-fix the order was reversed,
      // and `aggregateStatusByName(serverName)` iterated `entries`
      // without finding the just-spawned entry → returned
      // DISCONNECTED → wrote that to the module-level map → my
      // status-change listener echoed it back as `localStatus =
      // DISCONNECTED`, defeating the CONNECTED state markActive
      // had just set. Setting first means the aggregator sees the
      // entry mid-`active` transition and returns CONNECTED.
      // 日本語
      // markActive の updateGlobalStatus が走る「前」に `this.entries` へエントリを登録する。修正前は順序が逆で、
      // `aggregateStatusByName(serverName)` が `entries` を走査しても起動したばかりのエントリが見つからず
      // → DISCONNECTED を返し → それをモジュールレベルの Map に書き → 状態変化リスナーがそれを
      // `localStatus = DISCONNECTED` として跳ね返し、markActive が設定した CONNECTED を打ち消していた。
      // 先に登録すれば、集約処理は `active` への遷移途中のエントリを見て CONNECTED を返す。
      this.entries.set(id, entry);
      entry.markActive(snap.tools, snap.prompts, snap.resources);
      debugLogger.info(
        `Spawned pool entry ${id} (entryIndex=${entryIndex}, transport=${transport})`,
      );
      return entry;
    } catch (err) {
      debugLogger.error(
        `Failed to spawn pool entry for '${serverName}' ` +
          `(id=${id}, transport=${transport}): ${String(err)}`,
      );
      // Don't leak the entry. McpClient self-flips status to
      // DISCONNECTED on discoverAndReturn error.
      // `entries.delete` is idempotent — covers the race where the
      // error came from `markActive` AFTER `entries.set` ran (rare;
      // markActive is mostly assignment + updateGlobalStatus, but
      // a listener could throw). Catches both pre- and post-set
      // failure modes uniformly.
      //
      // also call
      // `entry.forceShutdown('manual')` to remove the
      // `statusChangeListener` that the `PoolEntry` constructor
      // registered. Pre-fix every spawn failure leaked one listener
      // permanently — module-level `serverStatuses` notifications
      // would still fire on the orphan listener, slowly degrading
      // status-update latency over the daemon's lifetime. Wrap in
      // try/catch because the entry is in an inconsistent state
      // (state machine never reached `active`); errors are
      // non-actionable here.
      //
      // 日本語
      // エントリをリークさせない。McpClient は discoverAndReturn のエラー時に自分で状態を DISCONNECTED にする。
      // `entries.delete` は冪等 — `entries.set` の「後」に `markActive` からエラーが出た競合（まれ。markActive は
      // ほぼ代入と updateGlobalStatus だけだが、リスナーが例外を投げうる）もカバーする。set の前後どちらの
      // 失敗にも一様に対処できる。
      //
      // さらに `entry.forceShutdown('manual')` も呼び、`PoolEntry` のコンストラクタが登録した
      // `statusChangeListener` を除去する。修正前は起動失敗のたびにリスナーが 1 つ永久にリークしていた —
      // モジュールレベルの `serverStatuses` の通知が孤立したリスナーにも発火し続け、デーモンの稼働とともに
      // 状態更新の遅延が徐々に悪化していた。エントリは不整合な状態（状態機械が `active` に達していない）なので
      // try/catch で包む。ここでのエラーには対処しようがない。
      try {
        await entry.forceShutdown('manual');
      } catch {
        /* best effort — entry never reached active state （ベストエフォート — エントリは active に達していない） */
      }
      this.entries.delete(id);
      try {
        await client.disconnect();
      } catch {
        /* best effort （ベストエフォート） */
      }
      throw err;
    }
  }

  // 【補足】サーバー名ごとに 0, 1, 2… と単調増加する entryIndex を払い出す。
  private allocateEntryIndex(serverName: string): number {
    const next = this.nextIndexByName.get(serverName) ?? 0;
    this.nextIndexByName.set(serverName, next + 1);
    return next;
  }

  // 【補足】逆引き索引 sessionToEntries の追加/削除。削除で集合が空になればセッションのキーごと消す。
  private indexAttach(sessionId: string, id: ConnectionId): void {
    let ids = this.sessionToEntries.get(sessionId);
    if (!ids) {
      ids = new Set();
      this.sessionToEntries.set(sessionId, ids);
    }
    ids.add(id);
  }

  private indexDetach(sessionId: string, id: ConnectionId): void {
    const ids = this.sessionToEntries.get(sessionId);
    if (!ids) return;
    ids.delete(id);
    if (ids.size === 0) this.sessionToEntries.delete(sessionId);
  }

  /**
   * Per-session connection for transports that bypass the pool (SDK
   * MCP, HTTP/SSE when not opt-in). Constructs a fresh `McpClient`
   * tied to THIS session's registries. No refcounting; lifetime
   * managed by the caller via `release()`.
   *
   * Stored in `this.entries` with an `unpooled-*` id so shared lifecycle
   * methods (`releaseSession`, `drainAll`, budget sibling checks, and
   * snapshots) can still reach it even though it is never reused by another
   * session.
   *
   * 日本語
   * プールを迂回するトランスポート（SDK MCP、オプトインしていない HTTP/SSE）用のセッション専用接続。
   * 「このセッション」のレジストリに結びついた新しい `McpClient` を作る。参照カウントは無く、寿命は
   * 呼び出し側が `release()` で管理する。
   *
   * 他のセッションに再利用されることはないが、共通のライフサイクル処理（`releaseSession`、`drainAll`、
   * 予算の兄弟チェック、スナップショット）から到達できるよう、`unpooled-*` という ID で `this.entries` に
   * 格納する。
   */
  private async createUnpooledConnection(
    serverName: string,
    cfg: MCPServerConfig,
    sessionId: string,
    sessionToolRegistry: ToolRegistry,
    sessionPromptRegistry: PromptRegistry,
    sessionResourceRegistry: ResourceRegistry,
  ): Promise<PooledConnection> {
    const entryIndex = this.allocateEntryIndex(serverName);
    const id: ConnectionId =
      `${serverName}::unpooled-${entryIndex}` as ConnectionId;
    const transport = mcpTransportOf(cfg);
    const entryOpts = this.opts.entryOptions(transport);
    const client = new McpClient(
      serverName,
      cfg,
      sessionToolRegistry,
      sessionPromptRegistry,
      this.opts.workspaceContext,
      this.opts.debugMode,
      this.opts.sendSdkMcpMessage,
    );

    // Build a SessionMcpView that wraps this session's registries.
    // post-/
    // refactor, the unpooled path uses `client.discoverAndReturn`
    // (pure) to obtain a snapshot, then routes through `markActive`
    // + `attach` (no `skipReplay`) — so `view.applyTools` /
    // `applyPrompts` are the AUTHORITATIVE filtered registration
    // (apply per-session `includeTools` / `excludeTools` and the
    // trust copy), not no-ops. Do NOT re-add `skipReplay: true` on
    // the `attach` call below — that would silently re-introduce
    //  (unpooled servers receiving ALL tools, every tool with
    // `trust: undefined`).
    // 日本語
    // このセッションのレジストリを包む SessionMcpView を作る。リファクタリング後、非プールの経路は
    // `client.discoverAndReturn`（純粋）でスナップショットを得て、`markActive` + `attach`（`skipReplay` なし）を
    // 通す — そのため `view.applyTools` / `applyPrompts` は何もしない処理ではなく、正式なフィルタ済み登録
    // （セッションごとの `includeTools` / `excludeTools` と trust のコピーを適用）である。下の `attach` 呼び出しに
    // `skipReplay: true` を再び付けてはならない — 非プールのサーバーが「全」ツールを受け取り、全ツールが
    // `trust: undefined` になる不具合を黙って再発させてしまう。
    const view = new SessionMcpView(
      sessionToolRegistry,
      sessionPromptRegistry,
      sessionResourceRegistry,
      sessionId,
      serverName,
      cfg,
    );

    const entry = new PoolEntry(
      id,
      serverName,
      entryIndex,
      cfg,
      client,
      this.cliConfig,
      entryOpts,
      // release the
      // budget slot when this unpooled entry closes. Pre-fix
      // unpooled connections (HTTP/SSE not in `pooledTransports`,
      // SDK MCP) bypassed budget enforcement entirely AND skipped
      // budget release on close — the slot was never reserved
      // either, but this hook makes the close-path symmetric for
      // when budget is now reserved at acquire (follow-on).
      // `hasNameSibling` keeps the slot reserved if any pooled
      // entry or in-flight spawn shares the name.
      // 日本語
      // この非プールのエントリが閉じたら予算スロットを解放する。修正前は、非プールの接続（`pooledTransports`
      // に含まれない HTTP/SSE、SDK MCP）は予算の制限を完全にすり抜け、閉じるときの予算解放も飛ばしていた —
      // スロットは予約もされていなかったが、このフックにより、acquire 時に予算を予約するようになった現在
      // （後続の修正）に合わせて close 経路が対称になる。プール対象のエントリや起動中の spawn が名前を共有して
      // いれば、`hasNameSibling` がスロットを予約したままにする。
      (closedId) => {
        this.entries.delete(closedId);
        this.unpooledIds.delete(closedId);
        if (this.opts.budget !== undefined) {
          if (!this.hasNameSibling(serverName)) {
            this.opts.budget.release(serverName);
          }
        }
      },
      // aggregator
      // delegates to McpClient.getStatus() instead of hardcoded
      // CONNECTED. After `forceShutdown` flips client to
      // DISCONNECTED, the global serverStatuses Map gets the
      // correct value rather than a permanently-stale CONNECTED
      // (which would mislead operators reading the global map
      // for unpooled servers).
      // 日本語
      // 状態の集約処理は、固定の CONNECTED ではなく McpClient.getStatus() に委譲する。`forceShutdown` が
      // クライアントを DISCONNECTED にした後、グローバルな serverStatuses Map には、永久に古いままの
      // CONNECTED ではなく正しい値が入る（非プールのサーバーについてグローバル Map を読む運用者を誤らせない）。
      () => client.getStatus(),
    );

    try {
      this.entries.set(id, entry);
      this.unpooledIds.add(id);
      // populate the
      // reverse index synchronously, BEFORE the connect/discover
      // await. Pre-fix, `releaseSession(sessionId)` fired during this
      // window walked an empty `sessionToEntries[sessionId]` and
      // returned without touching the in-flight unpooled entry — the
      // transport kept starting and `attach()` later registered tools/
      // prompts into a session that had already been closed. With the
      // early indexing, a concurrent `releaseSession` finds the entry,
      // calls `entry.forceShutdown('manual')` (which synchronously
      // flips state→'closed'), and the post-await
      // `isTerminated()` guard below catches it. Every error/discard
      // path now mirrors this with `indexDetach` to keep the index
      // consistent.
      // 日本語
      // connect/discover の await より「前」に、同期的に逆引き索引を登録する。修正前は、この間に発火した
      // `releaseSession(sessionId)` が空の `sessionToEntries[sessionId]` を走査し、起動中の非プールエントリに
      // 触れずに戻っていた — トランスポートは起動し続け、後で `attach()` が既に閉じたセッションにツール/
      // プロンプトを登録していた。早期登録により、並行する `releaseSession` はエントリを見つけて
      // `entry.forceShutdown('manual')`（同期的に state→'closed' にする）を呼び、await 後の `isTerminated()`
      // ガードがそれを検知する。すべてのエラー/破棄の経路は、索引の整合性を保つため `indexDetach` で対になる。
      this.indexAttach(sessionId, id);
      // bound the
      // unpooled connect+discover with the same `runWithTimeout`
      // wrapper `spawnEntry` and `doRestart` use. Pre-
      // fix a hung SDK MCP / non-pooled HTTP server blocked
      // `acquire` indefinitely, stalling the entire session's tool
      // discovery. Same `discoveryTimeoutFor(cfg)` resolution
      // (stdio 30s default, remote 5s, per-server override).
      // 日本語
      // 非プールの connect + discover も、`spawnEntry` や `doRestart` と同じ `runWithTimeout` で制限する。
      // 修正前は、応答しない SDK MCP / 非プール HTTP サーバーが `acquire` を無期限にブロックし、セッション全体の
      // ツールディスカバリーを止めていた。`discoveryTimeoutFor(cfg)` の決め方も同じ
      // （stdio は既定 30 秒、リモートは 5 秒、サーバーごとの上書き）。
      const timeoutMs = discoveryTimeoutFor(cfg);
      // route
      // unpooled through the same `discoverAndReturn` snapshot path as
      // the pooled flow, so the per-session `SessionMcpView.applyTools`
      // / `applyPrompts` filter+trust+rename pipeline is the
      // authoritative registration. Pre-fix `client.discover(cliConfig)`
      // called `discoverAndReturn({ applyConfigFilters: false })` and
      // then registered the UNFILTERED snapshot directly into the
      // session registries, while `attach(skipReplay: true)` bypassed
      // the only filtering layer (view.applyTools). Net effect: SDK
      // MCP / HTTP / SSE servers with `includeTools` / `excludeTools`
      // received ALL tools and every tool had `trust: undefined`. The
      // prior "avoid double-registration" rationale is obsolete
      // `view.applyTools` calls `removeMcpToolsByServer(serverName)`
      // first, so the snapshot path is idempotent.
      // 日本語
      // 非プールもプールの流れと同じ `discoverAndReturn` のスナップショット経路を通し、セッションごとの
      // `SessionMcpView.applyTools` / `applyPrompts` のフィルタ + trust + 名前変更の処理を正式な登録とする。
      // 修正前は `client.discover(cliConfig)` が `discoverAndReturn({ applyConfigFilters: false })` を呼んでから、
      // 「フィルタ前」のスナップショットを直接セッションのレジストリに登録し、一方で `attach(skipReplay: true)` が
      // 唯一のフィルタ層（view.applyTools）を迂回していた。結果: `includeTools` / `excludeTools` を持つ SDK MCP /
      // HTTP / SSE サーバーが「全」ツールを受け取り、全ツールが `trust: undefined` になっていた。以前の
      // 「二重登録を避ける」という理由はもはや当てはまらない — `view.applyTools` は最初に
      // `removeMcpToolsByServer(serverName)` を呼ぶので、スナップショット経路は冪等である。
      const snap = await runWithTimeout(
        (async () => {
          await client.connect();
          // same
          // opt-out as the pooled spawn — view.applyTools handles
          // filtering for the unpooled path too (/ fix routes
          // unpooled through attach's snapshot-replay).
          // 日本語
          // プールの起動と同じく無効化する — 非プールの経路でも view.applyTools がフィルタを担う
          // （修正により非プールも attach のスナップショット再生を通るようになった）。
          return await client.discoverAndReturn(this.cliConfig, {
            applyConfigFilters: false,
          });
        })(),
        timeoutMs,
        `unpooled spawn for ${id} ` +
          `(pool will roll back the spawn and free its budget slot)`,
      );
      // Re-check terminal state after the await — a concurrent
      // `releaseSession(sessionId)` may have invoked `forceShutdown`
      // while we were spawning. Without this guard, `markActive` /
      // `attach` would either resurrect the entry or throw deep in
      // attach's state check, leaking the in-flight transport. Now
      // that the / fix routes registration through `attach`'s
      // snapshot-replay path, no direct registry mutation has happened
      // yet at this point — `attach` is the only side-effecting call
      // below. `view.teardown` is still defensive in case a future
      // refactor moves registration earlier; it's a cheap no-op when
      // nothing has been registered for this server.
      // 日本語
      // await の後に終了状態を再確認する — 起動中に並行する `releaseSession(sessionId)` が `forceShutdown` を
      // 呼んだかもしれない。このガードが無いと、`markActive` / `attach` がエントリを復活させるか、attach の状態
      // チェックの奥で例外を投げ、起動中のトランスポートをリークさせる。修正で登録が `attach` のスナップショット
      // 再生経路を通るようになったので、この時点ではまだレジストリへの直接の変更は起きていない — 副作用のある
      // 呼び出しは下の `attach` だけ。`view.teardown` は、将来のリファクタリングで登録が前倒しされた場合に備えた
      // 防御的処理で、このサーバーについて何も登録されていなければ安価な何もしない処理である。
      if (this.draining || !this.entries.has(id) || entry.isTerminated()) {
        try {
          view.teardown();
        } catch {
          /* best effort — view may already be torn down （ベストエフォート — view は既に破棄済みかもしれない） */
        }
        try {
          await entry.forceShutdown('manual');
        } catch {
          /* best effort — pool is already draining （ベストエフォート — プールは既に drain 中） */
        }
        this.indexDetach(sessionId, id);
        throw new Error(
          `McpTransportPool is draining or unpooled ${id} was cancelled`,
        );
      }
      entry.markActive(snap.tools, snap.prompts, snap.resources);
      // Unpooled handle: snapshot replay through `view.applyTools` /
      // `applyPrompts` applies per-session `includeTools` / `excludeTools`
      // filtering and the per-session trust copy (fix). Release
      // callback runs `forceShutdown` directly — no pool refcount
      // accounting for unpooled entries since they're per-session.
      // 日本語
      // 非プールのハンドル: `view.applyTools` / `applyPrompts` によるスナップショット再生で、セッションごとの
      // `includeTools` / `excludeTools` フィルタと trust のコピーを適用する（修正済み）。release コールバックは
      // `forceShutdown` を直接実行する — 非プールのエントリはセッション専用なので、プールの参照カウント管理はない。
      const conn = entry.attach(sessionId, view, {
        release: () => {
          this.indexDetach(sessionId, id);
          void entry.forceShutdown('manual');
        },
      });
      return conn;
    } catch (err) {
      // same listener-
      // leak as the pooled spawn-failure path. The unpooled
      // entry's ctor also registered a `statusChangeListener` via
      // `addMCPStatusChangeListener`, and only `forceShutdown`
      // removes it. Pre-fix every unpooled connect/discover failure
      // leaked one listener permanently.
      // 日本語
      // プールの起動失敗経路と同じリスナーのリーク対策。非プールのエントリのコンストラクタも
      // `addMCPStatusChangeListener` で `statusChangeListener` を登録しており、それを除去するのは
      // `forceShutdown` だけ。修正前は非プールの connect/discover が失敗するたびにリスナーが 1 つ永久にリークしていた。
      try {
        await entry.forceShutdown('manual');
      } catch {
        /* best effort — entry never reached active state （ベストエフォート — エントリは active に達していない） */
      }
      this.entries.delete(id);
      this.unpooledIds.delete(id);
      // Roll back the early reverse-index insertion above so
      // `sessionToEntries[sessionId]` does not accumulate stale ids
      // pointing at deleted entries. `indexDetach` is a no-op if the
      // failure happened before we ever indexed (e.g. an error in
      // `entries.set` itself, which is impossible today but defends
      // against future restructuring).
      // 日本語
      // 上で早期に挿入した逆引き索引を戻し、`sessionToEntries[sessionId]` に削除済みエントリを指す古い ID が
      // 溜まらないようにする。索引登録より前に失敗した場合（例: `entries.set` 自体のエラー。現状ではありえないが
      // 将来の構造変更への備え）は `indexDetach` は何もしない。
      this.indexDetach(sessionId, id);
      try {
        await client.disconnect();
      } catch {
        /* best effort （ベストエフォート） */
      }
      throw err;
    }
  }
}

/**
 * Snapshot shape returned by `pool.getSnapshot()`. The wrapping
 * status route (commit 5) projects this into the existing
 * `GET /workspace/mcp` response with `scope: 'workspace'`.
 *
 * 日本語
 * `pool.getSnapshot()` が返すスナップショットの形。それを包む状態ルート（commit 5）が、既存の
 * `GET /workspace/mcp` のレスポンスに `scope: 'workspace'` として投影する。
 */
export interface McpPoolSnapshot {
  /** Total CONNECTED clients across all entries. （全エントリ合計の CONNECTED クライアント数） */
  total: number;
  /**
   * Live local-subprocess count — stdio entries that are CONNECTED.
   * Websocket transports dial a (potentially remote) MCP server over
   * the network and don't spawn a local OS child, so they're
   * deliberately excluded.
   *
   * 日本語
   * 生存中のローカルサブプロセス数 — CONNECTED な stdio エントリ。websocket トランスポートは（リモートかも
   * しれない）MCP サーバーへネットワーク接続するだけでローカルの OS 子プロセスを起動しないので、意図的に除外する。
   */
  subprocessCount: number;
  /** Per-server entry details. （サーバー名ごとのエントリ詳細。Record<K, V> は Java の Map<K, V> 相当のオブジェクト型） */
  byName: Record<
    string,
    {
      entryCount: number;
      entrySummary: Array<{
        entryIndex: number;
        refs: number;
        status: MCPServerStatus;
      }>;
    }
  >;
}

/**
 * Result of `pool.drainAll`. `forced` counts entries that didn't
 * close within the wall-clock budget — operator should investigate
 * the corresponding stderr logs.
 *
 * 日本語
 * `pool.drainAll` の結果。`forced` は実時間の予算内に閉じなかったエントリの数 — 運用者は対応する
 * stderr のログを調査すべき。
 */
export interface DrainResult {
  drained: number;
  forced: number;
  errors: Array<{
    entryIndex: number;
    serverName: string;
    error: string;
  }>;
}

/**
 * A ToolRegistry stub that throws on any registration attempt. Used
 * inside the pool's `McpClient` instances so that any regression
 * where a pool entry accidentally falls back to legacy `discover()`
 * (which would write to these registries instead of returning a
 * snapshot) immediately surfaces as a loud error rather than
 * cross-contaminating sessions.
 *
 * 日本語
 * 登録しようとすると例外を投げる ToolRegistry のスタブ。プール内の `McpClient` インスタンスで使い、プールの
 * エントリが誤って旧来の `discover()`（スナップショットを返す代わりにこれらのレジストリに書き込む）に
 * フォールバックするような退行が起きたら、セッション間でツールが混ざる前に即座に大きなエラーとして表面化させる。
 * 【補足】`as unknown as ToolRegistry` は型を強制的に変換する二段キャスト。registerTool 以外のメソッドは
 * 存在しないので、呼ばれれば TypeError になる。
 */
function poisonedToolRegistry(serverName: string): ToolRegistry {
  return {
    registerTool() {
      throw new Error(
        `Pool invariant violated: poisoned ToolRegistry for ${serverName} ` +
          'received registerTool. A pool path must use discoverAndReturn, not discover.',
      );
    },
  } as unknown as ToolRegistry;
}

// 【補足】poisonedToolRegistry のプロンプト版。registerPrompt が呼ばれたら例外を投げる。
function poisonedPromptRegistry(serverName: string): PromptRegistry {
  return {
    registerPrompt() {
      throw new Error(
        `Pool invariant violated: poisoned PromptRegistry for ${serverName} ` +
          'received registerPrompt. A pool path must use discoverAndReturn.',
      );
    },
  } as unknown as PromptRegistry;
}

// `runWithTimeout` + `discoveryTimeoutFor` moved to
// `mcp-discovery-timeout.ts` so `PoolEntry.doRestart`
// can share the same primitives without cross-module value imports.
// 日本語
// `runWithTimeout` と `discoveryTimeoutFor` は `mcp-discovery-timeout.ts` へ移動した。
// `PoolEntry.doRestart` がモジュールをまたぐ値の import なしに同じ部品を共有できるようにするため。
