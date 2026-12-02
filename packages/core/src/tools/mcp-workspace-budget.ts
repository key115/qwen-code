/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP トランスポートプール（McpTransportPool）用の、
// ワークスペース単位の「MCP サーバー起動数の予算（上限）」を管理する WorkspaceMcpBudget を定義する。
// 生成元は packages/cli/src/acp-integration/acpAgent.ts（環境変数 QWEN_SERVE_MCP_CLIENT_BUDGET 等から
// 生成し、プールのオプション budget として渡す）。利用側は mcp-transport-pool.ts と
// mcp-client-manager.ts（バルクパスの開始/終了）。定数・イベント型は
// packages/core/src/tools/mcp-client-manager.ts から取り込み、セッション単位の旧来の予算機構と
// 同じ挙動（75% 警告 / 37.5% 再武装 / 拒否のバッチ通知）をワークスペース全体に対して実現する。
// 【補足】`type McpBudgetEvent` のように import 内で `type` を付けると型専用の import になり、
// コンパイル後の JavaScript からは消える（verbatimModuleSyntax 設定下で必要）。

import { createDebugLogger } from '../utils/debugLogger.js';
import {
  type McpBudgetEvent,
  type McpBudgetMode,
  type McpRefusedServer,
  MCP_BUDGET_REARM_FRACTION,
  MCP_BUDGET_WARN_FRACTION,
} from './mcp-client-manager.js';

const debugLogger = createDebugLogger('McpPool:Budget');

/**
 * workspace-scoped MCP budget controller.
 *
 * Owns the same state machine `McpClientManager` carries inline
 * (slot reservation, 75% hysteresis warning, refused-batch coalescing
 * across a `discoverAllMcpTools*` pass) but lives ONE-PER-WORKSPACE
 * inside `McpTransportPool` instead of N-per-session inside each
 * ACP child's manager. The pool delegates `acquire`/`release` calls
 * here so the cap caps the workspace, not each session — see
 * `docs/design/f2-mcp-transport-pool.md`.
 *
 * Pool-mode budget semantics:
 *   - **Reservation key is server NAME** (matches v1 contract;
 *     two pool entries that share a name but differ by fingerprint
 *     consume ONE slot together, not two — operators should think of
 *     budget as "configured server slots" not "subprocess count").
 *     Subprocess accounting is exposed separately via
 *     `pool.getSnapshot().subprocessCount`.
 *   - **Hysteresis triggers on `reservedSlots.size / clientBudget`**
 *     rather than live (CONNECTED) count, mirroring the manager
 *     because reservation is the bound that prevents over-spawn,
 *     and reservations include in-flight connects + survive
 *     transient `disconnectServer` calls. Stable trigger.
 *   - **Refused batch coalescing** preserves the per-pass contract:
 *     bracket each `discoverAllMcpToolsViaPool` invocation with
 *     `beginBulkPass()` / `endBulkPass()` so per-server refusals
 *     accumulate into a single `refused_batch` event at end of pass.
 *     Out-of-pass refusals (e.g. lazy `readResource` spawn) emit
 *     length-1 batches inline for shape consistency.
 *
 * The legacy `McpClientManager` budget machinery STAYS as-is for
 * standalone qwen and SDK MCP servers (which bypass the pool per
 * ). Pool mode → pool's `WorkspaceMcpBudget` enforces;
 * standalone / SDK MCP → manager's inline machinery enforces. No
 * double-counting because pool mode's `discoverAllMcpToolsViaPool`
 * never calls the manager's `tryReserveSlot`.
 *
 * 日本語
 * ワークスペース単位の MCP 予算（budget）コントローラー。
 *
 * `McpClientManager` がインラインで持っているのと同じ状態機械（スロット予約、75% の
 * ヒステリシス付き警告、`discoverAllMcpTools*` の 1 パス中の拒否をまとめたバッチ化）を担うが、
 * 各 ACP 子プロセスのマネージャー内にセッションごと N 個存在するのではなく、
 * `McpTransportPool` の中にワークスペースごと 1 つだけ存在する。プールは `acquire`/`release` を
 * ここへ委譲するので、上限はセッションごとではなくワークスペース全体にかかる
 * — `docs/design/f2-mcp-transport-pool.md` を参照。
 *
 * プールモードでの予算の意味:
 *   - **予約キーはサーバー名**（v1 の契約と一致。名前が同じでフィンガープリントが異なる
 *     2 つのプールエントリは 2 スロットではなく合わせて 1 スロットを消費する。運用者は予算を
 *     「サブプロセス数」ではなく「設定されたサーバーのスロット数」と考えるべき）。
 *     サブプロセス数は別途 `pool.getSnapshot().subprocessCount` で公開される。
 *   - **ヒステリシスは生存（CONNECTED）数ではなく `reservedSlots.size / clientBudget` で判定**する。
 *     マネージャーと同じく、過剰起動を防ぐ上限は予約であり、予約には接続処理中のものが含まれ、
 *     一時的な `disconnectServer` 呼び出しでも消えないため。安定したトリガーになる。
 *   - **拒否のバッチ化**はパス単位の契約を保つ: 各 `discoverAllMcpToolsViaPool` 呼び出しを
 *     `beginBulkPass()` / `endBulkPass()` で挟み、サーバーごとの拒否をパス終了時の 1 つの
 *     `refused_batch` イベントにまとめる。パス外の拒否（例: `readResource` による遅延起動）は
 *     形を揃えるため長さ 1 のバッチとしてその場で発行する。
 *
 * 従来の `McpClientManager` の予算機構は、単体の qwen と SDK MCP サーバー（プールを経由しない）
 * 向けにそのまま残る。プールモード → プールの `WorkspaceMcpBudget` が制限、
 * 単体 / SDK MCP → マネージャーのインライン機構が制限。プールモードの
 * `discoverAllMcpToolsViaPool` はマネージャーの `tryReserveSlot` を呼ばないので二重計上はない。
 *
 * 【補足】このファイルの役割: MCP サーバーの同時起動数に上限（clientBudget）を設け、
 * mode が 'off'（無制限）/'warn'（警告のみ）/'enforce'（超過分を拒否）のいずれかで制御する。
 * 生成は packages/cli/src/acp-integration/acpAgent.ts で行い、McpTransportPool にオプション
 * （opts.budget）として渡される。プールは acquire 前に tryReserve、拒否時に recordRefusal、
 * エントリ終了時に release を呼ぶ。beginBulkPass/endBulkPass は mcp-client-manager.ts の
 * プール経由ディスカバリー処理（pool.getBudget() で取得）から呼ばれる。
 * イベント（budget_warning / refused_batch）は onEvent 経由で上位（デーモン/UI）へ通知される。
 * 【注意: 実装との差異】本文の "(which bypass the pool per )" は参照先が欠落した文になっている。
 */
export class WorkspaceMcpBudget {
  // 【補足】`?:` は省略可能（undefined になりうる）フィールド。clientBudget が undefined なら上限なし。
  private readonly clientBudget?: number;
  private readonly mode: McpBudgetMode;
  private readonly onEvent?: (event: McpBudgetEvent) => void;

  /**
   * Server names currently holding a budget slot. Used as the
   * authoritative count for hysteresis evaluation and snapshot
   * accounting. Pre-`acquire` the pool calls `tryReserve(name)` and
   * gates the subsequent `spawnEntry` on the result.
   *
   * 日本語
   * 現在予算スロットを保持しているサーバー名の集合。ヒステリシス判定とスナップショット集計の
   * 正となる件数として使う。プールは `acquire` の前に `tryReserve(name)` を呼び、
   * その結果に応じて後続の `spawnEntry`（サブプロセス起動）を行うかを決める。
   */
  private readonly reservedSlots = new Set<string>();

  /**
   * Server names refused during the most recent
   * `beginBulkPass`/`endBulkPass` window. Drained on `endBulkPass`
   * (where the coalesced `refused_batch` event fires); persists into
   * `lastRefusedServerNames` for snapshot consumers.
   *
   * 日本語
   * 直近の `beginBulkPass`/`endBulkPass` 区間で拒否されたサーバー名。`endBulkPass` で
   * 取り出され（そこでまとめた `refused_batch` イベントを発行）、スナップショット利用者向けに
   * `lastRefusedServerNames` へ引き継がれる。
   */
  private readonly pendingRefusalNames = new Set<string>();
  /** Sidecar of `pendingRefusalNames`, same lifetime — emitted in batch. （`pendingRefusalNames` の付随データ（名前→トランスポート種別）。寿命は同じで、バッチで一緒に発行される） */
  private readonly pendingRefusalTransports = new Map<
    string,
    McpRefusedServer['transport']
  >();

  /**
   * Snapshot-visible list — refused names from the most recent
   * completed pass. NOT cleared on `endBulkPass` emit; only on
   * `beginBulkPass` of the NEXT pass. Backs `getAccounting().refusedServerNames`.
   *
   * 日本語
   * スナップショットから見えるリスト — 直近に完了したパスで拒否された名前。`endBulkPass` の
   * 発行時にはクリアされず、次のパスの `beginBulkPass` でのみクリアされる。
   * `getAccounting().refusedServerNames` の元データ。
   */
  private lastRefusedServerNames: readonly string[] = [];

  /**
   * Hysteresis state for `budget_warning`. Initial `true` = "armed";
   * fires once on upward 75% crossing then disarms; re-arms on
   * downward 37.5% crossing. Mirrors `McpClientManager.warnArmed`.
   *
   * 日本語
   * `budget_warning` のヒステリシス状態。初期値 `true` は「発火可能（armed）」。
   * 使用率が 75% を上向きに超えたときに 1 回だけ発火して解除（disarm）し、37.5% を下回ると
   * 再び発火可能になる。`McpClientManager.warnArmed` と同じ挙動。
   * 【補足】ヒステリシスにより、75% 付近で増減を繰り返しても警告が連発しない。
   */
  private warnArmed = true;

  /**
   * Reentrancy counter for nested bulk passes. Pool's
   * `discoverAllMcpToolsViaPool` increments on entry and decrements
   * in `finally`. While > 0, inline refusals queue without firing
   * (the terminal end-of-pass call drains and emits). Hooks in tests
   * or future code paths that nest passes won't double-emit.
   *
   * 日本語
   * 入れ子になったバルクパスのための再入カウンタ。プールの `discoverAllMcpToolsViaPool` は
   * 開始時に加算し `finally` で減算する。0 より大きい間は、拒否は発行されずにキューに溜まる
   * （最後のパス終了呼び出しが取り出して発行する）。テストのフックや将来パスを入れ子にする
   * コード経路でも二重発行にならない。
   */
  private bulkPassDepth = 0;

  constructor(opts: {
    clientBudget?: number;
    mode: McpBudgetMode;
    onEvent?: (event: McpBudgetEvent) => void;
  }) {
    this.clientBudget = opts.clientBudget;
    // parity: stash undefined when mode is `off` so a stray
    // call after construction can't fire — defense in depth alongside
    // the per-method `mode === 'off'` short-circuits.
    // 日本語
    // 互換性のため: mode が `off` のときは onEvent に undefined を保存し、生成後に紛れ込んだ
    // 呼び出しがイベントを発火できないようにする — 各メソッドの `mode === 'off'` による
    // 早期リターンと併せた多層防御。
    this.mode = opts.mode;
    this.onEvent = opts.mode === 'off' ? undefined : opts.onEvent;
  }

  /** Resolved budget mode (immutable for the controller's lifetime). （確定した予算モード。コントローラーの生存期間中は変わらない） */
  getMode(): McpBudgetMode {
    return this.mode;
  }

  /** Resolved client budget, or `undefined` when unlimited. （確定したクライアント予算。無制限なら `undefined`） */
  getBudget(): number | undefined {
    return this.clientBudget;
  }

  /**
   * Snapshot `reservedSlots` for the snapshot route. Returns a fresh
   * array so callers can mutate without affecting internal state.
   *
   * 日本語
   * スナップショット用ルート向けに `reservedSlots` のスナップショットを返す。新しい配列を返すので、
   * 呼び出し側が変更しても内部状態には影響しない。
   */
  getReservedSlots(): string[] {
    return Array.from(this.reservedSlots);
  }

  /**
   * Snapshot `lastRefusedServerNames` for the snapshot route. Cleared
   * on the start of the NEXT bulk pass (so a `GET /workspace/mcp`
   * between passes still sees the last refusal set).
   *
   * 日本語
   * スナップショット用ルート向けに `lastRefusedServerNames` を返す。次のバルクパス開始時に
   * クリアされる（そのため、パスとパスの間の `GET /workspace/mcp` でも直近の拒否一覧が見える）。
   */
  getRefusedServerNames(): readonly string[] {
    return this.lastRefusedServerNames;
  }

  /** Live count of reserved server names (== `reservedSlots.size`). （予約済みサーバー名の現在数（`reservedSlots.size` と同じ）） */
  getReservedCount(): number {
    return this.reservedSlots.size;
  }

  /**
   * Atomic budget check + reservation. Synchronous so concurrent
   * `pool.acquire` calls under `Promise.all` can't interleave a
   * second reservation past the cap at any `await` boundary.
   *
   * Mirrors `McpClientManager.tryReserveSlot` semantics:
   *   - `reserved` — slot newly held (or `off`-mode no-op)
   *   - `already_held` — slot was already reserved (reconnect / dup
   *     fingerprint for same name)
   *   - `refused` — `enforce` mode and the cap is full
   *
   * 日本語
   * 予算チェックと予約を不可分（atomic）に行う。同期関数なので、`Promise.all` 下で並行する
   * `pool.acquire` 呼び出しが `await` の境目で割り込んで上限を超える 2 つ目の予約をすることはない。
   * 【補足】JavaScript はシングルスレッドのイベントループで動くため、await を含まない同期処理は
   * 途中で他の処理に割り込まれない（Java の synchronized を使わずに排他が成立する）。
   *
   * `McpClientManager.tryReserveSlot` と同じ意味:
   *   - `reserved` — スロットを新たに確保した（または `off` モードで何もしない）
   *   - `already_held` — スロットは既に予約済み（再接続 / 同名で別フィンガープリント）
   *   - `refused` — `enforce` モードで上限に達している
   * 【補足】戻り値は文字列リテラルのユニオン型で、Java の enum に近い使い方をしている。
   * 'warn' モードでは上限を超えても予約され、evaluateState() による警告だけが出る。
   */
  tryReserve(serverName: string): 'reserved' | 'already_held' | 'refused' {
    if (this.reservedSlots.has(serverName)) return 'already_held';
    if (this.clientBudget === undefined || this.mode === 'off') {
      return 'reserved';
    }
    if (
      this.mode === 'enforce' &&
      this.reservedSlots.size >= this.clientBudget
    ) {
      return 'refused';
    }
    this.reservedSlots.add(serverName);
    // Mirror manager's fix #4: drive hysteresis on every
    // upward mutation so a 75% crossing during bulk discovery fires
    // inline, not at end-of-pass.
    // 日本語
    // マネージャー側の修正 #4 と同様に、上向きの変化のたびにヒステリシスを評価する。
    // これにより、バルクディスカバリー中に 75% を超えた場合もパス終了時ではなくその場で発火する。
    this.evaluateState();
    return 'reserved';
  }

  /**
   * Release a server's slot. Idempotent — returns `true` if the slot
   * was actually held (parity with `Set.delete`'s return). Called by
   * the pool when an entry transitions to `closed` / `failed` AND
   * no other entry shares the same name.
   *
   * 日本語
   * サーバーのスロットを解放する。冪等（idempotent）— 実際にスロットを保持していた場合に `true` を
   * 返す（`Set.delete` の戻り値と同じ）。エントリが `closed` / `failed` に遷移し、かつ同名の
   * 他エントリが無いときにプールから呼ばれる。
   */
  release(serverName: string): boolean {
    const had = this.reservedSlots.delete(serverName);
    if (had) this.evaluateState();
    return had;
  }

  /**
   * Record an `enforce`-mode refusal for the current bulk pass.
   * Adds to `pendingRefusalNames` (drained in `endBulkPass`'s emit)
   * AND to `lastRefusedServerNames` (snapshot-visible, drained at
   * NEXT bulk pass start). `warn` mode never refuses, so this should
   * only be called when `mode === 'enforce'`.
   *
   * 日本語
   * 現在のバルクパスにおける `enforce` モードの拒否を記録する。
   * `pendingRefusalNames`（`endBulkPass` の発行で取り出される）に追加する。
   * 【注意: 実装との差異】英語では「AND to `lastRefusedServerNames`」とあるが、実装は
   * ここでは lastRefusedServerNames を直接更新せず、flushRefusedBatch() の時点で反映する。
   * `warn` モードは拒否しないので、`mode === 'enforce'` のときだけ呼ぶべき
   * （それ以外のモードでは何もせず戻る）。
   */
  recordRefusal(
    serverName: string,
    transport: McpRefusedServer['transport'],
  ): void {
    if (this.mode !== 'enforce') return;
    this.pendingRefusalNames.add(serverName);
    this.pendingRefusalTransports.set(serverName, transport);
    debugLogger.warn(
      `MCP server '${serverName}' refused at pool acquire ` +
        `(budget exhausted, budget=${this.clientBudget}, mode=${this.mode})`,
    );
    // Mirror McpClientManager's `refuseAndLog → emitRefusedBatchIfAny`
    // semantic: an out-of-bulk-pass refusal (e.g. a `readResource`
    // lazy-spawn refusal, or a direct `pool.acquire` from a test)
    // flushes immediately as a length-1 batch. Inside a bulk pass,
    // the queue accumulates and `endBulkPass` does the coalesced emit.
    // 日本語
    // McpClientManager の `refuseAndLog → emitRefusedBatchIfAny` と同じ意味:
    // バルクパス外の拒否（例: `readResource` の遅延起動の拒否や、テストからの直接の
    // `pool.acquire`）は長さ 1 のバッチとして即座にフラッシュする。バルクパス内では
    // キューに溜め、`endBulkPass` がまとめて発行する。
    if (this.bulkPassDepth === 0) {
      this.flushRefusedBatch();
    }
  }

  /**
   * Open a bulk pass scope. Bracket the pool's
   * `discoverAllMcpToolsViaPool` body so per-server refusals from
   * concurrent acquires accumulate into ONE coalesced `refused_batch`
   * event at end of pass. Reentrant: depth counter so nested passes
   * (currently unused but reserved) don't drop refusals from the
   * outer pass.
   *
   * Side effect: on the OUTERMOST `beginBulkPass` (depth 0 → 1), this
   * resets `lastRefusedServerNames` so the new pass starts with a
   * clean slate. Snapshot consumers between passes see the previous
   * pass's refusals; the new pass's refusals appear once `endBulkPass`
   * fires.
   *
   * 日本語
   * バルクパスのスコープを開く。プールの `discoverAllMcpToolsViaPool` 本体をこれで挟み、
   * 並行する acquire によるサーバーごとの拒否を、パス終了時の 1 つの `refused_batch` イベントに
   * まとめる。再入可能: 深さカウンタにより、入れ子のパス（現状は未使用だが将来用）でも
   * 外側のパスの拒否を取りこぼさない。
   *
   * 副作用: 最も外側の `beginBulkPass`（深さ 0 → 1）で `lastRefusedServerNames` をリセットし、
   * 新しいパスをまっさらな状態で始める。パス間のスナップショット利用者には前パスの拒否が見え、
   * 新しいパスの拒否は `endBulkPass` の発火後に見えるようになる。
   */
  beginBulkPass(): void {
    if (this.bulkPassDepth === 0) {
      this.lastRefusedServerNames = [];
    }
    this.bulkPassDepth += 1;
  }

  /**
   * Close a bulk pass scope. On the OUTERMOST close (depth 1 → 0),
   * drains `pendingRefusalNames` into `lastRefusedServerNames` and
   * fires a single `refused_batch` event if any refusals were
   * recorded during the pass. Inner closes are no-ops.
   *
   * 日本語
   * バルクパスのスコープを閉じる。最も外側を閉じるとき（深さ 1 → 0）に `pendingRefusalNames` を
   * `lastRefusedServerNames` へ移し、パス中に拒否が記録されていれば `refused_batch` イベントを
   * 1 回だけ発火する。内側を閉じる呼び出しは何もしない。
   */
  endBulkPass(): void {
    if (this.bulkPassDepth === 0) {
      // Defensive — caller paired endBulkPass without beginBulkPass.
      // Log and treat as no-op so we don't go negative.
      // 日本語
      // 防御的処理 — 呼び出し側が beginBulkPass なしで endBulkPass を呼んだ。
      // カウンタが負にならないよう、ログを出して何もしない扱いにする。
      debugLogger.warn(
        'WorkspaceMcpBudget.endBulkPass called without matching beginBulkPass; ignoring',
      );
      return;
    }
    this.bulkPassDepth -= 1;
    if (this.bulkPassDepth > 0) return;
    this.flushRefusedBatch();
  }

  /**
   * Drain `pendingRefusalNames` into `lastRefusedServerNames` and fire
   * a single coalesced `refused_batch` event. Shared between
   * `endBulkPass` (the bulk-pass terminal flush) and `recordRefusal`
   * (the out-of-bulk-pass length-1 inline flush).
   *
   * 日本語
   * `pendingRefusalNames` を `lastRefusedServerNames` へ移し、まとめた `refused_batch` イベントを
   * 1 回発火する。`endBulkPass`（バルクパス終了時のフラッシュ）と `recordRefusal`
   * （バルクパス外での長さ 1 の即時フラッシュ）で共有される。
   * 【補足】onEvent（購読者側）が例外を投げても予算の状態が壊れないよう try/catch で
   * ログに留める。lastRefusedServerNames は Object.freeze で外部から変更できない配列にする。
   */
  private flushRefusedBatch(): void {
    if (this.pendingRefusalNames.size === 0) return;
    if (this.clientBudget === undefined || this.mode !== 'enforce') {
      // Should be unreachable per recordRefusal's mode gate; defensive
      // drain to avoid leaking refusals into the next pass.
      // 日本語
      // recordRefusal のモードチェックにより本来は到達しない。拒否が次のパスへ漏れないよう
      // 防御的に空にしておく。
      this.pendingRefusalNames.clear();
      this.pendingRefusalTransports.clear();
      return;
    }
    const refusedServers: McpRefusedServer[] = [];
    const names: string[] = [];
    for (const name of this.pendingRefusalNames) {
      const transport = this.pendingRefusalTransports.get(name) ?? 'unknown';
      refusedServers.push({
        name,
        transport,
        reason: 'budget_exhausted',
      });
      names.push(name);
    }
    this.lastRefusedServerNames = Object.freeze(names);
    this.pendingRefusalNames.clear();
    this.pendingRefusalTransports.clear();
    if (this.onEvent) {
      try {
        this.onEvent({
          kind: 'refused_batch',
          refusedServers,
          budget: this.clientBudget,
          liveCount: this.reservedSlots.size,
          reservedCount: this.reservedSlots.size,
          mode: 'enforce',
        });
      } catch (err) {
        debugLogger.error(
          `WorkspaceMcpBudget refused_batch event delivery failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  /**
   * Hysteresis state machine for `budget_warning`. Mirrors
   * `McpClientManager.evaluateBudgetState` exactly: one fire per
   * upward 75% crossing; re-arms only on dropping below 37.5%.
   * Called on every `tryReserve` / `release` mutation.
   *
   * 日本語
   * `budget_warning` のヒステリシス状態機械。`McpClientManager.evaluateBudgetState` と完全に同じ:
   * 75% を上向きに超えるたびに 1 回発火し、37.5% を下回ったときだけ再び発火可能になる。
   * `tryReserve` / `release` による変更のたびに呼ばれる。
   * 【補足】例: budget=8 なら 6 個目の予約で警告（6/8=0.75）、その後 2 個（0.25）まで減ると再武装。
   */
  private evaluateState(): void {
    if (this.mode === 'off' || this.clientBudget === undefined) return;
    const ratio = this.reservedSlots.size / this.clientBudget;
    if (this.warnArmed && ratio >= MCP_BUDGET_WARN_FRACTION) {
      this.warnArmed = false;
      debugLogger.info(
        `MCP workspace budget warning fired (ratio=${ratio.toFixed(2)}, ` +
          `reservedCount=${this.reservedSlots.size}, ` +
          `budget=${this.clientBudget}, mode=${this.mode})`,
      );
      if (this.onEvent) {
        try {
          this.onEvent({
            kind: 'budget_warning',
            // `liveCount` reflects reserved (configured) count for
            // workspace scope — the pool's CONNECTED count is queried
            // separately via `pool.getSnapshot().total` so consumers
            // that want the strict "live" lens still have it.
            // 日本語
            // ワークスペース範囲では `liveCount` は予約済み（設定済み）数を表す — プールの
            // CONNECTED 数は別途 `pool.getSnapshot().total` で取得できるので、厳密な「生存数」の
            // 観点が欲しい利用者もそれを使える。
            liveCount: this.reservedSlots.size,
            reservedCount: this.reservedSlots.size,
            budget: this.clientBudget,
            thresholdRatio: MCP_BUDGET_WARN_FRACTION,
            mode: this.mode,
          });
        } catch (err) {
          debugLogger.error(
            `WorkspaceMcpBudget budget_warning event delivery failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    } else if (!this.warnArmed && ratio < MCP_BUDGET_REARM_FRACTION) {
      this.warnArmed = true;
      debugLogger.info(
        `MCP workspace budget warning re-armed (ratio=${ratio.toFixed(2)}, ` +
          `budget=${this.clientBudget}; next 75% crossing will fire)`,
      );
    }
  }
}
