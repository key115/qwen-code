/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定された全 MCP（Model Context Protocol）サーバーへの接続を管理する
// McpClientManager を定義する。主な責務:
//   - 起動時/設定変更時のツール発見（discoverAllMcpTools 系）と ToolRegistry への登録
//   - サーバーごとの McpClient の生成・切断・再接続、ヘルスチェック（一定間隔でクライアントの接続状態を確認）と自動再接続
//   - クライアント数の予算（budget。warn/enforce/off）管理と、警告・拒否イベントの通知
//   - 共有トランスポートプール（mcp-transport-pool.ts）経由の接続（daemon/serve モード）
//   - 遅延起動（lazy spawn）のサーバーに対するリソース読み込み（readResource）
// 主な呼び出し元: packages/core/src/tools/tool-registry.ts（ToolRegistry が McpClientManager を保持し
// discoverAllTools 等から呼ぶ）、packages/core/src/config/config.ts。
// 関連: ./mcp-client.ts（個々の接続）、./mcp-pool-key.ts / ./mcp-pool-entry.ts / ./mcp-transport-pool.ts（共有プール）、
// ./mcp-workspace-budget.ts（ワークスペース単位の予算）。

import type { Config, MCPServerConfig } from '../config/config.js';
import { isSdkMcpServerConfig } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';
import {
  McpClient,
  MCPDiscoveryState,
  MCPServerStatus,
  attemptAutomaticMcpOAuth,
  getMCPServerStatus,
  populateMcpServerCommand,
  probeMcpServerForOAuth,
  removeMCPServerStatus,
  setMCPDiscoveryState,
} from './mcp-client.js';
import type { SendSdkMcpMessage } from './mcp-client.js';
import { getErrorMessage } from '../utils/errors.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { recordStartupEvent } from '../utils/startupEventSink.js';
import type { EventEmitter } from 'node:events';
import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
// `connectionIdOf` for
// the discoverAllMcpToolsViaPool diff. Static import from a leaf module
// is safe even though mcp-pool-key.ts imports `mcpTransportOf` from
// here — that import is a value-level back-edge that ES module hoisting
// resolves before either side's top-level code runs. The other pool
// modules (mcp-transport-pool.ts, mcp-pool-entry.ts) intentionally use
// `import('...')` types to avoid pulling in their RUNTIME code, but
// mcp-pool-key.ts is pure utility (hash + string concat) with no
// runtime side effects, so a static value import is fine.
//
// 日本語
// discoverAllMcpToolsViaPool の差分計算のために `connectionIdOf` を読み込む。mcp-pool-key.ts は
// こちらから `mcpTransportOf` を import しているが、葉（leaf）モジュールからの静的 import は安全である。
// その import は値レベルの逆向き依存だが、ES モジュールの巻き上げ（hoisting）によって両者の
// トップレベルコードが動く前に解決される。他のプールモジュール（mcp-transport-pool.ts、
// mcp-pool-entry.ts）は実行時コードを読み込まないよう意図的に `import('...')` 型を使っているが、
// mcp-pool-key.ts は副作用のない純粋なユーティリティ（ハッシュと文字列連結）なので、静的な値 import で問題ない。
import { connectionIdOf } from './mcp-pool-key.js';
import type { ConnectionId } from './mcp-pool-events.js';
import {
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
  InvalidMcpConfigError,
} from './mcp-errors.js';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';
import { mcpSessionMetadataKey } from './mcp-session-config.js';
import { runWithTimeout } from './mcp-discovery-timeout.js';
import { warnOnUnmatchedEagerToolEntries } from '../permissions/eager-allowlist-coverage.js';
import { warnOnUnmatchedDisabledToolEntries } from '../permissions/disabled-tools-coverage.js';

const debugLogger = createDebugLogger('MCP');
// 【補足】実行時に追加される MCP 設定に付く内部フラグ名。packages/cli/src/serve/acp-http/index.ts が
// 設定に付与し、addRuntimeMcpServer() が読む。このフラグ付きの追加は、同名の実行時サーバーが既にあり
// 互換でない（フラグ無し、または接続 ID が異なる）場合に 'runtime_name_conflict' としてスキップされる。
export const RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG = '__qwenRuntimeMcpIfAbsent';

/**
 * Configuration for MCP health monitoring
 *
 * 日本語
 * MCP ヘルスモニタリングの設定。
 */
export interface MCPHealthMonitorConfig {
  /** Health check interval in milliseconds (default: 30000ms) （ヘルスチェック間隔（ミリ秒、既定 30000ms）） */
  checkIntervalMs: number;
  /** Number of consecutive failures before marking as disconnected (default: 3) （切断とみなすまでの連続失敗回数（既定 3）） */
  maxConsecutiveFailures: number;
  /** Enable automatic reconnection (default: true) （自動再接続を有効にするか（既定 true）） */
  autoReconnect: boolean;
  /** Delay before reconnection attempt in milliseconds (default: 5000ms) （再接続を試みるまでの待ち時間（ミリ秒、既定 5000ms）） */
  reconnectDelayMs: number;
}

// 【補足】ヘルスモニタの既定値。
const DEFAULT_HEALTH_CONFIG: MCPHealthMonitorConfig = {
  checkIntervalMs: 30000, // 30 seconds （30 秒ごと）
  maxConsecutiveFailures: 3,
  autoReconnect: true,
  reconnectDelayMs: 5000, // 5 seconds （5 秒待つ）
};

/**
 * Upper threshold of the dual-threshold hysteresis used by both the
 * snapshot-based budget cell (v1) and the push-event state
 * machine. When `reservedSlots.size / clientBudget` crosses
 * this fraction upward, a `budget_warning` event fires and the
 * armed-state flips to "fired"; the next fire requires the ratio to
 * drop below `MCP_BUDGET_REARM_FRACTION` first.
 *
 * Picked 0.75 to mirror `slow_client_warning`
 * (`eventBus.ts:WARN_THRESHOLD_RATIO`) — same rationale: "warning"
 * fires before "error" with enough headroom for the operator to act.
 *
 * 日本語
 * スナップショット方式の予算セル（v1）とプッシュイベント型の状態機械の両方で使う、二重しきい値
 * ヒステリシス（hysteresis）の上側しきい値。`reservedSlots.size / clientBudget` がこの割合を
 * 上向きに越えると `budget_warning` イベントが発火し、状態が「発火済み」に切り替わる。次に発火
 * させるには、一度 `MCP_BUDGET_REARM_FRACTION` を下回る必要がある。
 *
 * 0.75 は `slow_client_warning`（`eventBus.ts:WARN_THRESHOLD_RATIO`）に合わせたもので、理由も同じ:
 * 「エラー」より前に、運用者が対処できる余裕を持って「警告」を出すため。
 */
export const MCP_BUDGET_WARN_FRACTION = 0.75 as const;

/**
 * Lower threshold for the hysteresis state machine. After a
 * warning fires, the ratio must drop below this fraction before the
 * state machine re-arms — so a server that flaps just above 0.75
 * doesn't produce a flood of identical warnings. Mirrors
 * `eventBus.ts:WARN_RESET_RATIO` (0.375 = half of the warn fraction).
 *
 * 日本語
 * ヒステリシス状態機械の下側しきい値。警告が発火した後、比率がこの割合を下回るまで再武装
 * （re-arm）しない。これにより 0.75 のすぐ上で上下するサーバーが同じ警告を大量に出すのを防ぐ。
 * `eventBus.ts:WARN_RESET_RATIO`（0.375 = 警告割合の半分）に合わせている。
 */
export const MCP_BUDGET_REARM_FRACTION = 0.375 as const;

/**
 * Budget enforcement mode for MCP client guardrails.
 *
 * `off` — no accounting-driven enforcement (default when no budget is
 *   configured). `getMcpClientAccounting()` still works as pure
 *   observability; slot reservation is a no-op.
 * `warn` — measure-only. Reserved slots track the configured set even
 *   beyond the budget so operators see `liveCount > budget` in the
 *   snapshot. No connect is refused. Snapshot consumers render a
 *   warning cell when `liveCount >= 0.75 * budget`.
 * `enforce` — hard cap. Connects beyond the budget are refused, the
 *   per-server cell shows `errorKind: 'budget_exhausted'`, and the
 *   server name lands in `refusedServerNames`. Refusal is deterministic
 *   by `Object.entries(servers)` declaration order.
 *
 * 日本語
 * MCP クライアントのガードレールにおける予算の強制モード。
 *
 * `off` — 計数に基づく強制を行わない（予算未設定時の既定）。`getMcpClientAccounting()` は純粋な
 *   可観測性（observability）のために引き続き使え、スロット予約は何もしない。
 * `warn` — 計測のみ。予約スロットは予算を超えても設定された集合を追跡し続けるので、運用者は
 *   スナップショットで `liveCount > budget` を確認できる。接続は一切拒否しない。スナップショットの
 *   利用側は `liveCount >= 0.75 * budget` で警告セルを表示する。
 * `enforce` — 厳格な上限。予算を超える接続は拒否され、サーバーごとのセルに
 *   `errorKind: 'budget_exhausted'` が表示され、サーバー名が `refusedServerNames` に入る。
 *   どれを拒否するかは `Object.entries(servers)` の宣言順で決定的に決まる。
 */
export type McpBudgetMode = 'enforce' | 'warn' | 'off';

export interface McpBudgetConfig {
  /**
   * Cap on live MCP clients **per ACP session** (v1; R4 review
   * scope correction — see `acpAgent.newSessionConfig` constructs a
   * fresh `Config`/`McpClientManager` per session, so each session
   * enforces its own copy of the cap independently).
   * shared MCP pool will graduate this to per-workspace.
   * `undefined` = unlimited.
   *
   * 日本語
   * **ACP セッションごと** の稼働 MCP クライアント数の上限（v1。R4 レビューでのスコープ修正 —
   * `acpAgent.newSessionConfig` はセッションごとに新しい `Config`/`McpClientManager` を作るため、
   * 各セッションが独立に自分の上限を強制する）。共有 MCP プールの導入でワークスペース単位に
   * 格上げされる予定。`undefined` は無制限。
   */
  clientBudget?: number;
  /** Behavior at and above the cap. `off` when `clientBudget` is undefined. （上限到達以降の振る舞い。`clientBudget` が undefined なら `off`） */
  budgetMode: McpBudgetMode;
  /**
   * optional callback invoked by the manager when a budget
   * threshold is crossed (`'budget_warning'`) or one or more servers
   * are refused during a discovery pass (`'refused_batch'`). The
   * manager stays decoupled from ACP wire types — the callback is
   * provided by `acpAgent.newSessionConfig` and translates each event
   * into a `connection.extNotification(...)` call carrying the
   * sessionId. Absent in `off` mode (state machine is dormant).
   *
   * 日本語
   * 予算のしきい値を越えたとき（`'budget_warning'`）や、発見処理の 1 パスで 1 つ以上のサーバーが
   * 拒否されたとき（`'refused_batch'`）にマネージャーが呼ぶ任意のコールバック。マネージャーは ACP の
   * 通信型から切り離されたままで、コールバックは `acpAgent.newSessionConfig` が提供し、各イベントを
   * sessionId 付きの `connection.extNotification(...)` 呼び出しに変換する。`off` モードでは存在しない
   * （状態機械は休止している）。
   */
  onBudgetEvent?: (event: McpBudgetEvent) => void;
}

/**
 * One refused-server entry in a `'refused_batch'` event payload.
 * `transport` is the family resolved at refusal time via `mcpTransportOf`;
 * `reason` is `'budget_exhausted'` until additional refusal causes are
 * defined.
 *
 * 日本語
 * `'refused_batch'` イベントのペイロードに含まれる、拒否されたサーバー 1 件分。`transport` は拒否時に
 * `mcpTransportOf` で判定したトランスポート種別。`reason` は追加の拒否理由が定義されるまでは
 * `'budget_exhausted'` のみ。
 */
export interface McpRefusedServer {
  name: string;
  transport: McpTransportKind;
  reason: 'budget_exhausted';
}

/**
 * Discriminated union of guardrail events emitted to `onBudgetEvent`.
 *
 * - `budget_warning` fires on the upward crossing of
 *   `reservedSlots.size / clientBudget >= MCP_BUDGET_WARN_FRACTION`,
 *   then re-arms only after the ratio drops below
 *   `MCP_BUDGET_REARM_FRACTION`. Carries both `liveCount` (CONNECTED
 *   clients) and `reservedCount` (configured-set, including in-flight
 *   reservations) so SDK consumers can render either lens.
 * - `refused_batch` fires once per `discoverAllMcpTools*` pass when
 *   `lastRefusedServerNames.length > 0`, OR as a length-1 batch on the
 *   `readResource` lazy-spawn refusal path. `mode` is the literal
 *   `'enforce'` because `warn` mode never refuses.
 *
 * 日本語
 * `onBudgetEvent` に送られるガードレールイベントの判別共用体（discriminated union。`kind` で種類を判別）。
 *
 * - `budget_warning` は `reservedSlots.size / clientBudget >= MCP_BUDGET_WARN_FRACTION` を上向きに
 *   越えたときに発火し、比率が `MCP_BUDGET_REARM_FRACTION` を下回って初めて再武装する。
 *   `liveCount`（CONNECTED のクライアント数）と `reservedCount`（進行中の予約を含む設定済み集合）の
 *   両方を持つので、SDK 利用側はどちらの観点でも表示できる。
 * - `refused_batch` は `discoverAllMcpTools*` の 1 パスごとに `lastRefusedServerNames.length > 0` なら
 *   1 回発火する。また `readResource` の遅延起動が拒否された経路では長さ 1 のバッチとして発火する。
 *   `warn` モードは拒否しないので `mode` はリテラル `'enforce'` 固定。
 */
export type McpBudgetEvent =
  | {
      kind: 'budget_warning';
      liveCount: number;
      reservedCount: number;
      budget: number;
      thresholdRatio: typeof MCP_BUDGET_WARN_FRACTION;
      mode: 'warn' | 'enforce';
    }
  | {
      kind: 'refused_batch';
      refusedServers: McpRefusedServer[];
      budget: number;
      liveCount: number;
      reservedCount: number;
      mode: 'enforce';
    };

/** Transport family per `MCPServerConfig`. `unknown` covers misconfigured entries. （`MCPServerConfig` ごとのトランスポート種別。設定不備のエントリは `unknown`） */
export type McpTransportKind =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

/**
 * Snapshot of the manager's live + reserved MCP state. The daemon's
 * read-only `GET /workspace/mcp` route fans this out via the ACP
 * `qwen/status/workspace/mcp` ext-method. `subprocessCount` is the
 * value `pgrep -P` baseline harness can validate against.
 *
 * 日本語
 * マネージャーの稼働中＋予約済み MCP 状態のスナップショット。デーモンの読み取り専用
 * `GET /workspace/mcp` ルートが ACP の `qwen/status/workspace/mcp` 拡張メソッド経由でこれを配信する。
 * `subprocessCount` は `pgrep -P` を基準とするテストハーネスが照合できる値である。
 */
export interface McpClientAccounting {
  /** Live (`MCPServerStatus.CONNECTED`) client count, all transports. （稼働中（CONNECTED）のクライアント数。全トランスポート合計） */
  total: number;
  /** Live client count split by transport family. （トランスポート種別ごとの稼働クライアント数） */
  byTransport: Record<McpTransportKind, number>;
  /** stdio + websocket — the only transports that spawn an OS process. （stdio + websocket。OS プロセスを起動する唯一のトランスポート） */
  subprocessCount: number;
  /** Server names currently holding a budget slot (in or over the cap). （現在予算スロットを保持しているサーバー名（上限内・超過とも）） */
  reservedSlots: string[];
  /** Server names refused during the most recent `discoverAllMcpTools*` pass. （直近の `discoverAllMcpTools*` パスで拒否されたサーバー名） */
  refusedServerNames: string[];
}

/**
 * Thrown by `readResource` lazy-spawn path when the live count is
 * already at `clientBudget` and `budgetMode === 'enforce'`. Discovery-
 * time refusals don't throw (they're recorded in `refusedServerNames`
 * and reported via the snapshot), because the discovery loop is
 * best-effort and a thrown error would cancel sibling connects.
 *
 * 日本語
 * 稼働数が既に `clientBudget` に達し、かつ `budgetMode === 'enforce'` のときに、`readResource` の
 * 遅延起動経路で投げられる。発見時の拒否は例外を投げない（`refusedServerNames` に記録され
 * スナップショットで報告される）。発見ループはベストエフォートであり、例外を投げると兄弟の接続まで
 * 中止されてしまうため。
 */
export class BudgetExhaustedError extends Error {
  readonly serverName: string;
  readonly budget: number;
  /**
   * Number of slots currently reserved (== `reservedSlots.size` at the
   * time of the refusal). renamed
   * from `liveCount` because `reservedSlots` tracks reserved server
   * NAMES, not `MCPServerStatus.CONNECTED` clients — a reserved-but-
   * disconnected server still consumes a slot, and that's the
   * accurate quantity blocking this new server from getting in.
   * `getMcpClientAccounting().total` would have been the genuine
   * "live" count and is a different number.
   *
   * 日本語
   * 現在予約されているスロット数（拒否時点の `reservedSlots.size`）。`liveCount` から改名された。
   * `reservedSlots` は予約したサーバー「名」を追跡しており、CONNECTED のクライアント数ではない —
   * 予約済みで切断中のサーバーもスロットを消費し、それこそがこの新規サーバーを阻んでいる正確な量
   * だからである。本当の「稼働」数は `getMcpClientAccounting().total` で、別の数値になる。
   */
  readonly reservedCount: number;
  constructor(serverName: string, budget: number, reservedCount: number) {
    super(
      `MCP client budget exhausted: cannot reserve slot for '${serverName}' ` +
        `(budget=${budget}, reservedCount=${reservedCount}). ` +
        `Raise --mcp-client-budget or remove servers from mcpServers config.`,
    );
    this.name = 'BudgetExhaustedError';
    this.serverName = serverName;
    this.budget = budget;
    this.reservedCount = reservedCount;
  }
}

/**
 * Map an `MCPServerConfig` to its transport family. Aligned with the
 * detection order in `mcp-client.ts:createTransport` (sdk → httpUrl
 * → url → command) with ONE forward-looking exception: `tcp` is
 * mapped here to `websocket` matching the field's declared intent on
 * `MCPServerConfig`, but `createTransport` does NOT yet construct a
 * websocket transport. A config carrying both `tcp` and `command`
 * is labeled `websocket` in the accounting snapshot while the real
 * connection fires through the `command` path as `stdio`. The
 * `subprocessCount = stdio + websocket` arithmetic is therefore
 * accurate-by-vacancy today (no real websocket subprocesses exist
 * yet) and will need revisiting if a websocket transport ships.
 * This is a future core decision: (a) implement WS in
 * createTransport vs (b) drop `tcp` from `MCPServerConfig` + both
 * mappers.
 *
 * `sdk` is checked first because `SDK_MCP_SERVER_FIELDS` may coexist
 * with a placeholder `command` — without the sdk-first order, an
 * in-process SDK server would mis-report as `stdio`.
 *
 * 日本語
 * `MCPServerConfig` をトランスポート種別に対応付ける。`mcp-client.ts:createTransport` の判定順
 * （sdk → httpUrl → url → command）に揃えているが、将来を見越した例外が 1 つある: `tcp` は
 * `MCPServerConfig` 上のフィールドの宣言意図どおり `websocket` に対応付けるが、`createTransport` は
 * まだ websocket トランスポートを生成しない。`tcp` と `command` の両方を持つ設定は、計数スナップショット
 * 上は `websocket` と表示される一方、実際の接続は `command` 経路で `stdio` として行われる。そのため
 * `subprocessCount = stdio + websocket` の計算は、現時点では「実際の websocket サブプロセスが存在しない」
 * ことにより正しいだけであり、websocket トランスポートが実装されたら見直しが必要。これは今後の
 * コア側の判断事項: (a) createTransport に WS を実装する、か (b) `MCPServerConfig` と両マッパーから
 * `tcp` を削除する、か。
 *
 * `sdk` を最初に判定するのは、`SDK_MCP_SERVER_FIELDS` がプレースホルダーの `command` と共存しうる
 * ためで、sdk 優先の順序でないとプロセス内 SDK サーバーが `stdio` と誤報告されてしまう。
 */
export function mcpTransportOf(config: MCPServerConfig): McpTransportKind {
  if (isSdkMcpServerConfig(config)) return 'sdk';
  if (typeof config.httpUrl === 'string') return 'http';
  if (typeof config.url === 'string') return 'sse';
  if (typeof config.tcp === 'string') return 'websocket';
  if (typeof config.command === 'string') return 'stdio';
  return 'unknown';
}

/**
 * Resolve budget config from env vars when the constructor caller
 * doesn't pass one. Daemon-mode (`qwen serve`) sets these when
 * spawning the `qwen --acp` child; standalone `qwen` invocations
 * leave them unset and get `{ budgetMode: 'off' }` — the historical
 * behavior, no enforcement.
 *
 * `QWEN_SERVE_MCP_CLIENT_BUDGET` — positive integer; non-numeric /
 *   zero / negative / NaN are rejected (treated as unset) and a
 *   stderr breadcrumb is written so the misconfiguration is visible.
 * `QWEN_SERVE_MCP_BUDGET_MODE` — `enforce|warn|off`. Defaults to
 *   `warn` when a budget is set, `off` otherwise.
 *
 * 日本語
 * コンストラクタの呼び出し側が予算設定を渡さない場合に、環境変数から予算設定を解決する。
 * デーモンモード（`qwen serve`）は `qwen --acp` 子プロセスを起動する際にこれらを設定する。単独の
 * `qwen` 起動ではこれらは未設定で、従来どおり `{ budgetMode: 'off' }`（強制なし）になる。
 *
 * `QWEN_SERVE_MCP_CLIENT_BUDGET` — 正の整数。数値でない・0・負・NaN は拒否（未設定扱い）し、
 *   設定ミスが見えるよう stderr に痕跡（breadcrumb）を書き出す。
 * `QWEN_SERVE_MCP_BUDGET_MODE` — `enforce|warn|off`。予算が設定されていれば既定 `warn`、なければ `off`。
 */
function readBudgetFromEnv(): McpBudgetConfig {
  const rawBudget = process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
  const rawMode = process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  let clientBudget: number | undefined;
  if (rawBudget !== undefined && rawBudget !== '') {
    // Parse strictly as a decimal integer: Number('0x10')=16, Number('1e2')=100
    // and Number('1.0')=1 all pass isInteger, so a loose parse would silently
    // accept them. Only plain decimal digits should set a budget.
    //
    // 日本語
    // 厳密に 10 進整数として解析する: Number('0x10')=16、Number('1e2')=100、Number('1.0')=1 はどれも
    // isInteger を通過するため、緩い解析では黙って受け入れてしまう。素の 10 進数字だけで予算を設定する。
    const trimmed = rawBudget.trim();
    const parsed = Number(trimmed);
    if (/^\d+$/.test(trimmed) && Number.isSafeInteger(parsed) && parsed > 0) {
      clientBudget = parsed;
    } else {
      // operator typos
      // like `QWEN_SERVE_MCP_CLIENT_BUDGET=abc` previously fell
      // through silently to "no budget" with zero indication. The
      // CLI parent (`commands/serve.ts` + `run-qwen-serve.ts`)
      // validates and throws, but the ACP child process — where
      // this function runs — has no such validation. Surface a
      // boot breadcrumb so operators see the misconfiguration in
      // journald / docker logs.
      //
      // 日本語
      // 運用者のタイプミス（`QWEN_SERVE_MCP_CLIENT_BUDGET=abc` など）は、以前は何の表示もなく
      // 「予算なし」に落ちていた。CLI の親（`commands/serve.ts` + `run-qwen-serve.ts`）は検証して例外を
      // 投げるが、この関数が動く ACP 子プロセスにはその検証がない。起動時の痕跡を出して、運用者が
      // journald / docker のログで設定ミスに気付けるようにする。
      process.stderr.write(
        `qwen serve: ignoring invalid QWEN_SERVE_MCP_CLIENT_BUDGET=` +
          `'${rawBudget}' (expected positive integer); ` +
          `MCP budget enforcement disabled for this child.\n`,
      );
    }
  }
  let budgetMode: McpBudgetMode;
  if (rawMode === 'enforce' || rawMode === 'warn' || rawMode === 'off') {
    budgetMode = rawMode;
  } else {
    if (rawMode !== undefined && rawMode !== '') {
      // Same operator-visibility rationale as the budget breadcrumb
      // above. Unknown mode value silently fell through to the
      // budget-driven default; now it gets a stderr line so the
      // typo is visible.
      //
      // 日本語
      // 上の予算の痕跡と同じく運用者に見せるため。未知のモード値は以前は予算に基づく既定値へ黙って
      // 落ちていたが、今はタイプミスが見えるよう stderr に 1 行出す。
      process.stderr.write(
        `qwen serve: ignoring invalid QWEN_SERVE_MCP_BUDGET_MODE=` +
          `'${rawMode}' (expected enforce|warn|off); falling back to ` +
          `${clientBudget === undefined ? 'off' : 'warn'}.\n`,
      );
    }
    budgetMode = clientBudget === undefined ? 'off' : 'warn';
  }
  // mode-without-budget
  // downgrade. Originally only `enforce` got downgraded — but `warn`
  // mode without a budget threshold is equally meaningless: nothing
  // actionable can ever fire (no `liveCount >= 0.75 * budget`
  // comparison can be true when budget is undefined). Downgrading
  // BOTH to `off` removes the comment-vs-code mismatch in
  // `emitBudgetTelemetry` (which previously claimed
  // `mode !== 'off' ⇒ clientBudget defined` — true for enforce,
  // false for warn until this fix).
  //
  // R9 #7: emit a stderr breadcrumb when the downgrade fires.
  // Pre-fix the downgrade was silent — operator sets
  // `QWEN_SERVE_MCP_BUDGET_MODE=enforce` in a Docker Compose / k8s
  // env without the matching budget, daemon boots happy, snapshot
  // shows `budgetMode: 'off'`, and enforcement is silently
  // disabled. The CLI handler + `runQwenServe` path both throw on
  // this combination; the env-var fallback path (used by the ACP
  // child) was the laggard. Now mirrors the R7 #6 invalid-value
  // breadcrumb pattern.
  //
  // 日本語
  // 予算なしモードの格下げ。当初は `enforce` だけを格下げしていたが、予算しきい値のない `warn` モードも
  // 同様に無意味である: 予算が undefined では `liveCount >= 0.75 * budget` の比較が真になることはなく、
  // 対処可能なものは何も発火しない。両方を `off` に格下げすることで、`emitBudgetTelemetry` におけるコメントと
  // コードの不一致（以前は `mode !== 'off' ⇒ clientBudget が定義済み` と主張していたが、enforce では真、
  // この修正までは warn では偽だった）を解消している。
  //
  // R9 #7: 格下げが起きたら stderr に痕跡を出す。修正前は格下げが無言で行われていた —
  // 運用者が Docker Compose / k8s の環境変数で対応する予算なしに `QWEN_SERVE_MCP_BUDGET_MODE=enforce` を
  // 設定すると、デーモンは問題なく起動し、スナップショットは `budgetMode: 'off'` を示し、強制が黙って
  // 無効化されていた。CLI ハンドラーと `runQwenServe` の経路はどちらもこの組み合わせで例外を投げるが、
  // 環境変数によるフォールバック経路（ACP 子プロセスが使う）だけが遅れていた。今は R7 #6 の不正値
  // 痕跡パターンに揃えている。
  if (
    (budgetMode === 'enforce' || budgetMode === 'warn') &&
    clientBudget === undefined
  ) {
    process.stderr.write(
      `qwen serve: QWEN_SERVE_MCP_BUDGET_MODE=${budgetMode} requires ` +
        `QWEN_SERVE_MCP_CLIENT_BUDGET=N; downgrading to off. ` +
        `Set both env vars to enable MCP guardrail enforcement.\n`,
    );
    budgetMode = 'off';
  }
  return { clientBudget, budgetMode };
}

/**
 * options bag for
 * `McpClientManager` construction, replacing the prior 5 trailing
 * positional parameters (`eventEmitter`, `sendSdkMcpMessage`,
 * `healthConfig`, `budgetConfig`, `pool`). Pre-fix every test site
 * threaded 4 explicit `undefined`s to reach the trailing `pool` arg
 * the fixed positions also blocked future option additions without
 * re-ordering. The options-object form lets each caller name only the
 * fields it cares about and keeps the constructor signature stable
 * across future additions (e.g. when the health-monitor wire-up
 * lands a new `reconnectStrategy` knob).
 *
 * 日本語
 * `McpClientManager` 構築用のオプションオブジェクト。以前の末尾 5 つの位置引数
 * （`eventEmitter`、`sendSdkMcpMessage`、`healthConfig`、`budgetConfig`、`pool`）を置き換える。
 * 修正前は、末尾の `pool` 引数に到達するためにテストの各所で 4 つの `undefined` を明示的に渡す必要があり、
 * 固定位置のため並べ替えなしにオプションを追加することもできなかった。オプションオブジェクト形式なら
 * 呼び出し側は関心のあるフィールドだけを名前で指定でき、将来の追加（例: ヘルスモニタの配線で
 * `reconnectStrategy` 設定が加わる場合）でもコンストラクタのシグネチャが安定する。
 * 【補足】`import('./mcp-transport-pool.js').McpTransportPool` は型だけを参照するインライン import 型で、
 * 実行時にモジュールを読み込まない（循環依存・起動コストの回避）。
 */
export interface McpClientManagerOptions {
  eventEmitter?: EventEmitter;
  sendSdkMcpMessage?: SendSdkMcpMessage;
  healthConfig?: Partial<MCPHealthMonitorConfig>;
  budgetConfig?: McpBudgetConfig;
  pool?: import('./mcp-transport-pool.js').McpTransportPool;
}

/**
 * Manages the lifecycle of multiple MCP clients, including local child processes.
 * This class is responsible for starting, stopping, and discovering tools from
 * a collection of MCP servers defined in the configuration.
 *
 * 日本語
 * ローカルの子プロセスを含む、複数の MCP クライアントのライフサイクルを管理する。
 * このクラスは、設定で定義された MCP サーバー群の起動・停止と、ツールの発見を担う。
 * 【補足】主なフィールド:
 *   - clients: サーバー名 → McpClient（単一セッション経路の接続）
 *   - healthCheckTimers / consecutiveFailures / isReconnecting: ヘルスチェックと再接続の状態
 *   - serverDiscoveryPromises: サーバーごとの進行中の発見処理（重複起動の防止）
 *   - reservedSlots ほか: 予算（budget）の管理
 *   - pool / pooledConnections: 共有トランスポートプール経路の接続
 */
export class McpClientManager {
  private clients: Map<string, McpClient> = new Map();
  private readonly toolRegistry: ToolRegistry;
  private readonly cliConfig: Config;
  private discoveryState: MCPDiscoveryState = MCPDiscoveryState.NOT_STARTED;
  private readonly eventEmitter?: EventEmitter;
  private readonly sendSdkMcpMessage?: SendSdkMcpMessage;
  private healthConfig: MCPHealthMonitorConfig;
  private healthCheckTimers: Map<string, NodeJS.Timeout> = new Map();
  private consecutiveFailures: Map<string, number> = new Map();
  private isReconnecting: Map<string, boolean> = new Map();
  private serverDiscoveryPromises: Map<string, Promise<void>> = new Map();

  /**
   * Per connected server, the single-session "connected config key" of the
   * config it was last connected with — see {@link singleSessionConnectedKeyOf}.
   * Single-session path only; pool mode tracks transport identity via
   * `pooledConnections[].transportId` and its own `desiredIds` diff.
   * Lets `discoverAllMcpToolsIncremental` detect an in-place config change to an
   * already-connected server and reconnect it, instead of leaving it on the
   * stale config. Unlike the transport-only `connectionIdOf`, this key also
   * covers the discovery-time metadata (trust / alwaysLoadTools / includeTools /
   * excludeTools) so editing those re-applies it. Set on successful connect;
   * cleared on every teardown path so a stale key can't mask a later change.
   *
   * 日本語
   * 接続中のサーバーごとに、最後に接続したときの設定から求めた単一セッション用の「接続済み設定キー」を
   * 保持する（{@link singleSessionConnectedKeyOf} を参照）。単一セッション経路専用で、プールモードでは
   * `pooledConnections[].transportId` と独自の `desiredIds` 差分でトランスポートの同一性を追跡する。
   * これにより `discoverAllMcpToolsIncremental` は、接続済みサーバーの設定がその場で変更されたことを
   * 検出し、古い設定のまま放置せずに再接続できる。トランスポートのみを見る `connectionIdOf` と異なり、
   * このキーは発見時のメタデータ（trust / alwaysLoadTools / includeTools / excludeTools）も含むので、
   * それらを編集すると再適用される。接続成功時に設定し、あらゆる切断経路でクリアするので、古いキーが
   * 後の変更を覆い隠すことはない。
   */
  private readonly connectedConfigKeys = new Map<string, string>();

  /**
   * Budget bookkeeping. Slots are reserved synchronously by server name
   * inside the discovery loop BEFORE any `await client.connect()`, so
   * `Promise.all(discoveryPromises)` cannot interleave a second connect
   * past the cap. `enforce` mode refuses past the cap; `warn` mode
   * over-reserves so accounting reflects the configured set; `off`
   * doesn't reserve at all.
   *
   * 日本語
   * 予算の帳簿。スロットは発見ループ内で、どの `await client.connect()` よりも前に、サーバー名で
   * 同期的に予約される。そのため `Promise.all(discoveryPromises)` が上限を越えて 2 つ目の接続を
   * 割り込ませることはない。`enforce` モードは上限超過を拒否し、`warn` モードは計数が設定済み集合を
   * 反映するよう超過して予約し、`off` はそもそも予約しない。
   * 【補足】JavaScript はシングルスレッドのイベントループなので、await を挟まない同期処理の間は
   * 他の処理が割り込まない。これを利用してロックなしで予約の一貫性を保っている。
   */
  private readonly reservedSlots = new Set<string>();
  private readonly clientBudget?: number;
  private readonly budgetMode: McpBudgetMode;
  /**
   * names whose
   * slot was freshly reserved (not `'already_held'`) by an
   * in-flight `discoverMcpToolsForServerInternal` call. Read by
   * `runWithDiscoveryTimeout`'s timeout handler to decide whether
   * to release the slot on hard timeout — fresh reservations
   * release (server never connected, slot shouldn't permanently
   * block other servers); `'already_held'` reconnects keep their
   * slot (operator's previously-healthy server shouldn't be
   * permanently demoted by a transient timeout).
   *
   * Lifetime: `add` after `tryReserveSlot` returns `'reserved'`
   * with the `.has` guard, `delete` in success / catch / finally
   * cleanup. Idempotent — multiple deletes are no-ops.
   *
   * 日本語
   * 進行中の `discoverMcpToolsForServerInternal` 呼び出しによって、スロットが新規に予約された
   * （`'already_held'` ではない）サーバー名。`runWithDiscoveryTimeout` のタイムアウト処理が、強制タイム
   * アウト時にスロットを解放するかを判断するのに読む — 新規予約は解放する（サーバーは一度も接続して
   * おらず、そのスロットが他のサーバーを恒久的に塞ぐべきではない）。`'already_held'` の再接続は
   * スロットを保持する（以前は健全だったサーバーが、一時的なタイムアウトで恒久的に降格されるべきでない）。
   *
   * 寿命: `tryReserveSlot` が `'reserved'` を返した後に `.has` ガード付きで `add` し、成功 / catch /
   * finally の後始末で `delete` する。冪等であり、複数回の delete は何もしない。
   */
  private readonly freshReservations = new Set<string>();
  /**
   * Servers refused during the most recent `discoverAllMcpTools*` pass.
   * Reset at the start of each pass; survives between passes so a
   * snapshot taken between discoveries still shows the last set of
   * refusals to operators.
   *
   * 日本語
   * 直近の `discoverAllMcpTools*` パスで拒否されたサーバー。各パスの開始時にリセットされ、パス間では
   * 保持されるので、発見と発見の間に取ったスナップショットでも運用者に直近の拒否集合を示せる。
   */
  private lastRefusedServerNames: string[] = [];
  /**
   * transport family (`stdio`/`http`/...) resolved for each
   * entry in `lastRefusedServerNames`, captured at refusal time. The
   * `'refused_batch'` event payload includes the per-server transport
   * so dashboards can break down "which kind of servers got refused"
   * without re-walking config.
   *
   * Lifetime mirrors `lastRefusedServerNames`: reset at the start of
   * each `discoverAllMcpTools*` pass + on `stop()` + on
   * `dropRefusalEntry` (operator removed/disconnected the server).
   * NOT cleared on `emitRefusedBatchIfAny` — the snapshot-visible
   * refusal state survives between passes per the contract,
   * so a snapshot taken between passes still reports the last
   * refusal set with correct transport metadata. The push-event
   * idempotency invariant is held by the separate
   * `pendingRefusalNames` queue, not by clearing this map.
   *
   * 日本語
   * `lastRefusedServerNames` の各エントリについて、拒否時に判定したトランスポート種別（`stdio`/`http`/...）。
   * `'refused_batch'` イベントのペイロードはサーバーごとのトランスポートを含むので、ダッシュボードは
   * 設定を再走査せずに「どの種類のサーバーが拒否されたか」を集計できる。
   *
   * 寿命は `lastRefusedServerNames` と同じ: 各 `discoverAllMcpTools*` パスの開始時、`stop()` 時、
   * `dropRefusalEntry`（運用者がサーバーを削除/切断した）時にリセットされる。`emitRefusedBatchIfAny`
   * ではクリアしない — 契約上、スナップショットから見える拒否状態はパス間で保持されるので、パス間の
   * スナップショットでも直近の拒否集合を正しいトランスポート情報付きで報告できる。プッシュイベントの
   * 冪等性は、このマップのクリアではなく別の `pendingRefusalNames` キューで保たれる。
   */
  private lastRefusedTransports = new Map<string, McpTransportKind>();
  /**
   * queue of refusal names NOT YET emitted as a push event.
   * `lastRefusedServerNames` is the snapshot-visible state and MUST
   * survive between passes (contract). The push-event path
   * needs separate accounting so a length-1 batch fired by a single-
   * server / readResource refusal doesn't get re-emitted by the
   * bulk-pass end-of-pass call. `refuseAndLog` adds to both;
   * `emitRefusedBatchIfAny` drains and clears this set without
   * touching `lastRefusedServerNames`. Empty whenever there are no
   * unsent refusals, regardless of pass.
   *
   * 日本語
   * まだプッシュイベントとして送出していない拒否名のキュー。`lastRefusedServerNames` はスナップショットから
   * 見える状態であり、パス間で保持されなければならない（契約）。プッシュイベント経路には別の計数が必要で、
   * 単一サーバー / readResource の拒否で発火した長さ 1 のバッチが、一括パス終了時の呼び出しで再送出され
   * ないようにする。`refuseAndLog` は両方に追加し、`emitRefusedBatchIfAny` は `lastRefusedServerNames` には
   * 触れずにこの集合を取り出してクリアする。未送出の拒否が無ければ、パスに関係なく常に空。
   */
  private pendingRefusalNames = new Set<string>();
  /**
   * hysteresis state for `'budget_warning'` events. `true`
   * means "next 75% upward crossing fires"; `false` means "warning
   * already fired, waiting for ratio to drop below 37.5% to re-arm".
   * Stays `true` permanently in `off` mode (the state machine
   * short-circuits before touching it). Initial value `true` so the
   * first crossing during a session always fires.
   *
   * 日本語
   * `'budget_warning'` イベントのヒステリシス状態。`true` は「次に 75% を上向きに越えたら発火する」、
   * `false` は「警告は発火済みで、比率が 37.5% を下回って再武装するのを待っている」を意味する。
   * `off` モードでは状態機械がこれに触れる前に打ち切るので恒久的に `true` のまま。初期値 `true` に
   * より、セッション中の最初の越境は必ず発火する。
   */
  private warnArmed = true;
  /**
   * re-entrant counter that
   * tracks whether a bulk discovery pass is currently in flight.
   * Incremented on entry to `discoverAllMcpTools` /
   * `discoverAllMcpToolsIncremental`; decremented in the matching
   * `finally`. While > 0, `emitRefusedBatchIfAny` short-circuits so
   * per-server refusals queue up; the bulk pass's own end-of-pass
   * call (which runs AFTER `bulkPassDepth--`) drains the queue once
   * as a coalesced batch — preserving the documented "one batch per
   * pass" contract regardless of which inner code path enqueued the
   * refusals (`discoverMcpToolsForServerInternal` from incremental,
   * inline `refuseAndLog` from legacy bulk).
   *
   * Counter rather than boolean to defend against re-entry (a future
   * code path that nests bulk passes — e.g. a discovery hook that
   * itself triggers reload — wouldn't accidentally clear the flag
   * mid-outer-pass).
   *
   * 日本語
   * 一括発見パスが進行中かどうかを追跡する再入可能なカウンタ。`discoverAllMcpTools` /
   * `discoverAllMcpToolsIncremental` の入口で増やし、対応する `finally` で減らす。0 より大きい間は
   * `emitRefusedBatchIfAny` が打ち切るので、サーバーごとの拒否はキューに溜まる。一括パス自身の
   * パス終了時の呼び出し（`bulkPassDepth--` の後に実行される）がキューを 1 回だけまとめて送出する —
   * どの内部経路（incremental からの `discoverMcpToolsForServerInternal`、旧一括経路のインライン
   * `refuseAndLog`）が拒否を積んだかに関係なく、文書化された「1 パスにつき 1 バッチ」の契約を守る。
   *
   * boolean ではなくカウンタにしているのは再入への備え（将来、一括パスを入れ子にする経路 — 例えば
   * 自身で再読み込みを起こす発見フック — が、外側のパスの途中で誤ってフラグを消さないように）。
   */
  private bulkPassDepth = 0;
  /**
   * optional callback set at construction time OR via
   * `setOnBudgetEvent` after construction. When non-`null` and
   * `budgetMode !== 'off'`, the manager fires it on every threshold
   * crossing or non-empty refusal batch. Decouples core from ACP
   * wire types; `acpAgent.newSessionConfig` provides the adapter
   * that translates events into `connection.extNotification`.
   *
   * The setter exists because the production construction path
   * (`ToolRegistry` constructor → `loadCliConfig`) doesn't expose a
   * hook to thread the callback through. acpAgent registers the
   * callback after `loadCliConfig` returns but BEFORE
   * `config.initialize()` fires the first discovery — so no events
   * are missed.
   *
   * 日本語
   * 構築時、または構築後に `setOnBudgetEvent` で設定される任意のコールバック。非 `null` かつ
   * `budgetMode !== 'off'` のとき、マネージャーはしきい値の越境や空でない拒否バッチのたびにこれを呼ぶ。
   * コアを ACP の通信型から切り離しており、`acpAgent.newSessionConfig` がイベントを
   * `connection.extNotification` に変換するアダプターを提供する。
   *
   * セッターがあるのは、本番の構築経路（`ToolRegistry` コンストラクタ → `loadCliConfig`）にコールバックを
   * 通す口がないため。acpAgent は `loadCliConfig` から戻った後、かつ `config.initialize()` が最初の発見を
   * 開始する前にコールバックを登録するので、イベントの取りこぼしはない。
   */
  private onBudgetEvent?: (event: McpBudgetEvent) => void;

  /**
   * when present, non-SDK MCP server discovery
   * delegates to the workspace-shared pool instead of spawning a
   * per-session `McpClient`. Tracked here so `disconnectServer` /
   * `stop` can `release` the pool reference cleanly without leaking
   * refs (the pool's drain timer kicks in when refs hit zero).
   *
   * SDK MCP servers (`isSdkMcpServerConfig`) always bypass the pool
   * — the `sendSdkMcpMessage` callback is per-session by design and
   * the pool's transport is workspace-level. Per-server gating in
   * `discoverMcpToolsForServer` keeps the legacy path for SDK MCP.
   *
   * 日本語
   * これが存在する場合、SDK 以外の MCP サーバーの発見は、セッションごとの `McpClient` を起動する代わりに
   * ワークスペース共有のプールへ委譲する。ここで追跡しておくことで、`disconnectServer` / `stop` が参照を
   * 漏らさず綺麗にプールへ `release` できる（参照数が 0 になるとプールの drain タイマーが動く）。
   *
   * SDK MCP サーバー（`isSdkMcpServerConfig`）は常にプールを迂回する — `sendSdkMcpMessage` コールバックは
   * 設計上セッションごとであり、プールのトランスポートはワークスペース単位だから。`discoverMcpToolsForServer`
   * 内のサーバーごとの判定で、SDK MCP には従来経路を使い続ける。
   */
  private readonly pool?: import('./mcp-transport-pool.js').McpTransportPool;
  private readonly pooledConnections = new Map<
    string,
    import('./mcp-pool-entry.js').PooledConnection
  >();
  /**
   * re-entrancy guard
   * for `discoverAllMcpToolsViaPool`. Two passes interleaving (full
   * + incremental, or two incrementals) could see
   * `pooledConnections.has(name) === false` simultaneously and both
   * call `pool.acquire`, with the second `set(name, conn2)` silently
   * overwriting the first → conn1 leaks (refcount never reaches 0,
   * drain timer never fires). The mutex serializes passes; a second
   * caller awaits the same promise and sees the resolved state.
   *
   * 日本語
   * `discoverAllMcpToolsViaPool` の再入防止ガード。2 つのパス（full と incremental、または incremental 2 つ）が
   * 交互に進むと、両方が同時に `pooledConnections.has(name) === false` を見て `pool.acquire` を呼び、2 つ目の
   * `set(name, conn2)` が 1 つ目を黙って上書きする → conn1 がリークする（参照数が 0 にならず drain タイマーも
   * 発火しない）。このミューテックスでパスを直列化し、2 つ目の呼び出し側は同じ Promise を待って解決後の
   * 状態を見る。
   */
  private discoveryInFlight?: Promise<void>;

  /**
   * set true by
   * `stop()` when its 5s shutdown-grace timer wins the race against
   * `discoveryInFlight`. The in-flight discovery pass checks this
   * flag before calling `pooledConnections.set(...)` so a late-
   * resolving `pool.acquire` (whose 30s default timeout exceeds the
   * shutdown cap) doesn't orphan an entry by re-populating the Map
   * after `releaseAllPooledConnections` cleared it.
   *
   * 日本語
   * `stop()` の 5 秒の終了猶予タイマーが `discoveryInFlight` との競争に勝ったときに true にされる。
   * 進行中の発見パスは `pooledConnections.set(...)` を呼ぶ前にこのフラグを確認する。これにより、遅れて
   * 解決した `pool.acquire`（既定のタイムアウト 30 秒は終了時の上限を超える）が、
   * `releaseAllPooledConnections` がクリアした後のマップに再登録してエントリを孤立させることを防ぐ。
   */
  private stopTimedOut = false;

  // 【補足】コンストラクタ。ヘルス設定は既定値にオプションを上書きマージ（スプレッド構文）し、
  // 予算設定はオプション優先・無ければ環境変数から解決する。予算なしの enforce/warn は off に格下げする。
  // 【補足】主な生成元: packages/core/src/tools/tool-registry.ts の ToolRegistry コンストラクタ。
  constructor(
    config: Config,
    toolRegistry: ToolRegistry,
    options: McpClientManagerOptions = {},
  ) {
    this.cliConfig = config;
    this.toolRegistry = toolRegistry;
    this.pool = options.pool;

    this.eventEmitter = options.eventEmitter;
    this.sendSdkMcpMessage = options.sendSdkMcpMessage;
    this.healthConfig = { ...DEFAULT_HEALTH_CONFIG, ...options.healthConfig };
    const budgetConfig = options.budgetConfig;

    // Tests inject `budgetConfig` directly; production reads env vars
    // set by `qwen serve --mcp-client-budget=N --mcp-budget-mode=X`
    // when spawning the ACP child. Standalone `qwen` invocations
    // leave both unset and get `mode: 'off'` — the pre-PR-14 default.
    // テストは `budgetConfig` を直接注入する。本番では ACP 子プロセスを起動する
    // `qwen serve --mcp-client-budget=N --mcp-budget-mode=X` が設定した環境変数を読む。単独の `qwen` 起動では
    // どちらも未設定で、PR-14 以前の既定である `mode: 'off'` になる。
    const resolved = budgetConfig ?? readBudgetFromEnv();
    let resolvedMode = resolved.budgetMode;
    // mirror
    // `readBudgetFromEnv`'s `(enforce|warn)`-without-budget
    // downgrade for the direct-`budgetConfig` path too. All
    // production callers (CLI handler, `runQwenServe`, env-var
    // fallback) validate upfront, but a future code path that
    // injects `budgetConfig` without running the validation
    // would re-introduce the silent fail-open. Defense in depth.
    //
    // R10 line 357: emit the same stderr breadcrumb the env-var
    // path uses. Pre-R10 the env-var path logged on downgrade but
    // this constructor path was silent — same operator-visibility
    // failure mode (operator only sees `budgetMode: 'off'` after
    // the fact via the snapshot). Now both paths surface the
    // misconfiguration at boot, so a future caller that bypasses
    // CLI / env-var validation can't ship a daemon that
    // advertises `mcp_guardrails` while silently disabling
    // enforcement.
    //
    // 日本語
    // `readBudgetFromEnv` の「予算なしの (enforce|warn) を格下げする」処理を、`budgetConfig` を直接渡す
    // 経路でも同様に行う。本番の呼び出し元（CLI ハンドラー、`runQwenServe`、環境変数フォールバック）は
    // 事前に検証するが、検証を経ずに `budgetConfig` を注入する将来の経路があると、黙ってフェイルオープン
    // （強制が効かない状態）する問題が再発しうる。多層防御（defense in depth）。
    //
    // R10 line 357: 環境変数経路と同じ stderr の痕跡を出す。R10 以前は環境変数経路だけが格下げ時に
    // ログを出し、このコンストラクタ経路は無言だった — 運用者は事後にスナップショットで
    // `budgetMode: 'off'` を見て初めて気付くという同じ問題がある。今は両経路とも起動時に設定ミスを
    // 表に出すので、CLI / 環境変数の検証を迂回する将来の呼び出し元が、`mcp_guardrails` を宣伝しながら
    // 黙って強制を無効にしたデーモンを出荷することはできない。
    if (
      (resolvedMode === 'enforce' || resolvedMode === 'warn') &&
      resolved.clientBudget === undefined
    ) {
      process.stderr.write(
        `qwen serve: McpClientManager constructed with budgetMode=${resolvedMode} ` +
          `but no clientBudget; downgrading to off.\n`,
      );
      resolvedMode = 'off';
    }
    this.clientBudget = resolved.clientBudget;
    this.budgetMode = resolvedMode;
    // capture the optional event callback only when enforcement
    // is actually live. In `off` mode the state machine never runs, so
    // a stray callback would never fire — stash `undefined` to make
    // that invariant visible at the field level.
    // 強制が実際に有効なときだけ任意のイベントコールバックを保持する。`off` モードでは状態機械が
    // 動かないので、余分なコールバックは決して発火しない — その不変条件をフィールドの値で見えるよう
    // `undefined` を入れておく。
    this.onBudgetEvent =
      resolvedMode === 'off' ? undefined : resolved.onBudgetEvent;
  }

  /**
   * Atomic budget check + slot reservation. Synchronous so the
   * concurrent discovery loop (`Promise.all` over server entries) can't
   * interleave a second connect past the cap at any `await` boundary.
   *
   * Returns:
   *   `reserved` — slot newly held (or `off`-mode no-op)
   *   `already_held` — slot was already reserved (reconnect / dup)
   *   `refused` — `enforce` mode and the cap is full
   *
   * 日本語
   * 予算チェックとスロット予約を不可分（atomic）に行う。同期関数なので、並行する発見ループ
   * （サーバーエントリに対する `Promise.all`）がどの `await` 境界でも上限を越える 2 つ目の接続を
   * 割り込ませることはできない。
   *
   * 戻り値:
   *   `reserved` — スロットを新たに確保した（または `off` モードでの何もしない成功）
   *   `already_held` — スロットは既に予約済み（再接続 / 重複）
   *   `refused` — `enforce` モードで上限が埋まっている
   */
  private tryReserveSlot(
    serverName: string,
  ): 'reserved' | 'already_held' | 'refused' {
    if (this.reservedSlots.has(serverName)) return 'already_held';
    if (this.clientBudget === undefined || this.budgetMode === 'off') {
      return 'reserved';
    }
    if (
      this.budgetMode === 'enforce' &&
      this.reservedSlots.size >= this.clientBudget
    ) {
      return 'refused';
    }
    // `warn` mode (and `enforce` under cap) — track in the configured set.
    // `warn` モード（および上限内の `enforce`）— 設定済み集合として追跡する。
    this.reservedSlots.add(serverName);
    // drive the hysteresis state
    // machine on every upward slot mutation so a 75% crossing during
    // bulk discovery fires inline, not at end-of-pass. Pre-fix the
    // bulk path's terminal evaluate saw the post-stabilization ratio
    // and missed transient crossings.
    //
    // 日本語
    // スロットが増えるたびにヒステリシス状態機械を動かし、一括発見中の 75% 越えをパス終了時ではなく
    // その場で発火させる。修正前は一括経路の最後の評価が安定後の比率しか見ず、一時的な越境を見逃していた。
    this.evaluateBudgetState();
    return 'reserved';
  }

  /**
   * single release path for
   * `reservedSlots`. Delete + re-evaluate hysteresis on every
   * downward mutation so re-arming through the 37.5% boundary
   * happens whether the release came from operator
   * `disconnectServer`, config-driven `removeServer`, discovery
   * timeout cleanup, or a connect-failure catch block.
   *
   * Returns `true` when the name was actually held (parity with
   * `Set.delete`'s return); idempotent on already-released names.
   *
   * 日本語
   * `reservedSlots` の唯一の解放経路。削除のたびにヒステリシスを再評価するので、解放が運用者の
   * `disconnectServer`、設定による `removeServer`、発見タイムアウトの後始末、接続失敗の catch ブロックの
   * どこから来ても、37.5% 境界を下回ったときの再武装が行われる。
   *
   * 名前が実際に保持されていた場合に `true` を返す（`Set.delete` の戻り値と同じ）。解放済みの名前に対しては冪等。
   */
  private releaseSlotName(name: string): boolean {
    const had = this.reservedSlots.delete(name);
    if (had) this.evaluateBudgetState();
    return had;
  }

  /**
   * Snapshot the manager's MCP accounting for the daemon's read-only
   * `GET /workspace/mcp` route. Cheap to call — iterates `this.clients`
   * once and constructs a fresh struct each time so callers can mutate
   * the returned arrays without affecting internal state.
   *
   * `total` counts only `CONNECTED` clients; `reservedSlots` includes
   * the configured set (which under `enforce` mode is bounded by
   * `clientBudget`, but under `warn` mode can exceed it).
   *
   * 日本語
   * デーモンの読み取り専用 `GET /workspace/mcp` ルート向けに、マネージャーの MCP 計数のスナップショットを取る。
   * 呼び出しは軽量 — `this.clients` を 1 回走査し、毎回新しい構造体を作るので、呼び出し側が返された配列を
   * 変更しても内部状態には影響しない。
   *
   * `total` は `CONNECTED` のクライアントだけを数える。`reservedSlots` は設定済み集合を含む（`enforce`
   * モードでは `clientBudget` が上限だが、`warn` モードでは超えうる）。
   */
  getMcpClientAccounting(): McpClientAccounting {
    const byTransport: Record<McpTransportKind, number> = {
      stdio: 0,
      sse: 0,
      http: 0,
      websocket: 0,
      sdk: 0,
      unknown: 0,
    };
    let total = 0;
    const servers = this.cliConfig.getMcpServers() ?? {};
    for (const [name, client] of this.clients) {
      if (client.getStatus() !== MCPServerStatus.CONNECTED) continue;
      const cfg = servers[name];
      const transport: McpTransportKind = cfg ? mcpTransportOf(cfg) : 'unknown';
      byTransport[transport] += 1;
      total += 1;
    }
    return {
      total,
      byTransport,
      subprocessCount: byTransport.stdio + byTransport.websocket,
      reservedSlots: Array.from(this.reservedSlots),
      refusedServerNames: [...this.lastRefusedServerNames],
    };
  }

  /** Returns this manager's status for a server without consulting the
   * process-wide compatibility status registry.
   * （プロセス全体の互換用ステータスレジストリを参照せずに、このマネージャーが持つサーバーの状態を返す。
   * プール接続 → 単一セッション接続 → DISCONNECTED の順に `??` で解決する） */
  getServerStatus(serverName: string): MCPServerStatus {
    return (
      this.pooledConnections.get(serverName)?.client.getStatus() ??
      this.clients.get(serverName)?.getStatus() ??
      MCPServerStatus.DISCONNECTED
    );
  }

  /** Resolved budget mode (env-var or constructor-supplied). （解決済みの予算モード（環境変数またはコンストラクタ指定）） */
  getMcpBudgetMode(): McpBudgetMode {
    return this.budgetMode;
  }

  /** Resolved client budget, or `undefined` when unlimited. （解決済みのクライアント予算。無制限なら `undefined`） */
  getMcpClientBudget(): number | undefined {
    return this.clientBudget;
  }

  /**
   * register (or replace) the budget-event callback. Production
   * code path: acpAgent constructs Config (which constructs the
   * manager via env-var defaults) then calls this BEFORE
   * `config.initialize()` so the callback is wired before the first
   * discovery pass fires.
   *
   * No-op in `off` mode — the state machine never runs, so a callback
   * here would never fire. Tests can pass a callback at construction
   * via `budgetConfig.onBudgetEvent` instead, which avoids this
   * setter path.
   *
   * 日本語
   * 予算イベントのコールバックを登録（または置換）する。本番の経路: acpAgent が Config を構築し（その中で
   * 環境変数の既定値でマネージャーが構築される）、`config.initialize()` の前にこれを呼ぶので、最初の発見パスが
   * 始まる前にコールバックが配線される。
   *
   * `off` モードでは何もしない — 状態機械が動かないので、ここで設定したコールバックは決して発火しない。
   * テストはこのセッター経路を避け、構築時に `budgetConfig.onBudgetEvent` でコールバックを渡せる。
   */
  setOnBudgetEvent(
    callback: ((event: McpBudgetEvent) => void) | undefined,
  ): void {
    if (this.budgetMode === 'off') return;
    this.onBudgetEvent = callback;
  }

  /**
   * Whether a discovery / reconnect for `serverName` is currently in
   * flight (started but not yet resolved). Used by the daemon's
   * `POST /workspace/mcp/:server/restart` route
   * to short-circuit a redundant restart with `skipped:in_flight`
   * rather than awaiting the original discovery promise. Calling
   * `discoverMcpToolsForServer` during an in-flight pass is safe
   * (it joins the existing promise), but the route prefers the
   * fast-path skip so the HTTP latency stays bounded.
   *
   * 日本語
   * `serverName` の発見 / 再接続が現在進行中（開始済みで未解決）かどうか。デーモンの
   * `POST /workspace/mcp/:server/restart` ルートが、元の発見 Promise を待つ代わりに `skipped:in_flight` で
   * 冗長な再起動を打ち切るのに使う。進行中のパスの最中に `discoverMcpToolsForServer` を呼ぶのは安全だが
   * （既存の Promise に合流する）、ルートは HTTP の待ち時間を抑えるため高速なスキップを優先する。
   */
  isServerDiscovering(serverName: string): boolean {
    return this.serverDiscoveryPromises.has(serverName);
  }

  /**
   * drop a server's
   * entry from the per-pass refusal log, if present. The
   * `indexOf` + `splice` pattern was repeated at 4 sites
   * (`removeServer`, `disconnectServer`, `runWithDiscoveryTimeout`
   * timeout handler, `readResource` late-reserve clear). Centralizing
   * here makes future fixes (e.g. emitting an `mcp_budget_cleared`
   * event when the entry is dropped) a one-place change.
   *
   * 日本語
   * パスごとの拒否ログから、サーバーのエントリがあれば削除する。`indexOf` + `splice` のパターンが 4 箇所
   * （`removeServer`、`disconnectServer`、`runWithDiscoveryTimeout` のタイムアウト処理、`readResource` の遅延予約
   * クリア）で繰り返されていた。ここに集約することで、将来の修正（例: エントリ削除時に `mcp_budget_cleared`
   * イベントを出す）を 1 箇所の変更で済ませられる。
   */
  private dropRefusalEntry(serverName: string): void {
    const idx = this.lastRefusedServerNames.indexOf(serverName);
    if (idx >= 0) {
      this.lastRefusedServerNames.splice(idx, 1);
    }
    // keep the transport map aligned with the names list so a
    // late-cleared refusal (e.g. operator removed the server) doesn't
    // leave stale transport metadata that would surface in a future
    // batch event if the same name later got refused again.
    // トランスポートのマップも名前リストと揃えておく。遅れてクリアされた拒否（例: 運用者がサーバーを削除）が
    // 古いトランスポート情報を残し、同じ名前が後で再び拒否されたときのバッチイベントに現れないようにする。
    this.lastRefusedTransports.delete(serverName);
    // drop the name from the unsent-refusals queue too. If it
    // was queued but not yet emitted, the operator action that
    // cleared it (disconnect, server removed) makes the queued
    // event stale; if it was already emitted, this is a no-op.
    // 未送出の拒否キューからも名前を除く。キューに積まれ未送出だった場合、それをクリアした運用者の操作
    // （切断、サーバー削除）によってキュー内のイベントは古くなる。既に送出済みなら何もしない。
    this.pendingRefusalNames.delete(serverName);
  }

  /**
   * record a refusal +
   * emit the operator-visible stderr breadcrumb. The push +
   * stderr.write block was repeated at 3 sites (`discoverAllMcpTools`
   * + `discoverAllMcpToolsIncremental` + `discoverMcpToolsForServerInternal`).
   * Centralizing here keeps the message format consistent and makes
   * future telemetry additions (e.g. `recordStartupEvent` per
   * refusal) a one-place change.
   *
   * Idempotent on the push: if `serverName` is already in the list
   * (rare but possible for the lazy-spawn refusal path which can be
   * reached more than once for the same server), the array isn't
   * grown. The stderr line still fires so the operator sees the
   * refusal at every reproduction.
   *
   * 日本語
   * 拒否を記録し、運用者に見える stderr の痕跡を出す。push + stderr.write のブロックが 3 箇所
   * （`discoverAllMcpTools`、`discoverAllMcpToolsIncremental`、`discoverMcpToolsForServerInternal`）で
   * 繰り返されていた。ここに集約してメッセージ形式を揃え、将来のテレメトリ追加（例: 拒否ごとの
   * `recordStartupEvent`）を 1 箇所の変更で済ませる。
   *
   * push は冪等: `serverName` が既にリストにある場合（まれだが、同じサーバーに複数回到達しうる遅延起動の
   * 拒否経路ではありうる）、配列は増えない。stderr 行は毎回出るので、運用者は再現のたびに拒否を確認できる。
   */
  private refuseAndLog(
    serverName: string,
    serverConfig: MCPServerConfig | undefined,
  ): void {
    if (!this.lastRefusedServerNames.includes(serverName)) {
      this.lastRefusedServerNames.push(serverName);
    }
    // record the transport family at refusal time so the
    // `refused_batch` event payload can break it down. Latest-write
    // wins: a duplicate refusal in the same pass updates the entry
    // instead of growing the names list (mirrors the `.includes`
    // guard above).
    // `refused_batch` イベントのペイロードで内訳を出せるよう、拒否時にトランスポート種別を記録する。
    // 後勝ち: 同じパス内の重複拒否は名前リストを増やさずエントリを更新する（上の `.includes` ガードと対応）。
    this.lastRefusedTransports.set(
      serverName,
      serverConfig ? mcpTransportOf(serverConfig) : 'unknown',
    );
    // queue the name for the next push-event emit. Set
    // semantics make repeated `refuseAndLog` for the same name in
    // one pass collapse into one queued entry (matches the
    // `lastRefusedServerNames.includes` guard above).
    // 次のプッシュイベント送出用に名前をキューに積む。Set なので、1 パス内で同じ名前に対し
    // `refuseAndLog` が繰り返されても 1 エントリにまとまる（上の `lastRefusedServerNames.includes` ガードと対応）。
    this.pendingRefusalNames.add(serverName);
    process.stderr.write(
      `qwen serve: MCP server '${serverName}' refused (budget exhausted, ` +
        `budget=${this.clientBudget}, mode=enforce)\n`,
    );
  }

  /**
   * post-discovery budget
   * telemetry was duplicated verbatim in `discoverAllMcpTools` and
   * `discoverAllMcpToolsIncremental`. Centralized here so future
   * field additions to `mcp_budget_decision` happen in one place.
   * `off` mode is a no-op — operators who never set a budget don't
   * pollute the startup-event sink.
   *
   * Invariant (post R8 #2): `mode !== 'off'` ⇒ `clientBudget` was
   * resolved. Both `readBudgetFromEnv` AND the constructor downgrade
   * `enforce`/`warn`-without-budget to `off` so neither call site can
   * leave a budgetless mode reaching this telemetry path.
   * `clientBudget ?? 0` is kept as belt-and-suspenders against future
   * call sites that might bypass both validations.
   *
   * 日本語
   * 発見後の予算テレメトリは `discoverAllMcpTools` と `discoverAllMcpToolsIncremental` に一字一句重複していた。
   * ここに集約し、`mcp_budget_decision` へのフィールド追加を 1 箇所で済ませる。`off` モードでは何もしない —
   * 予算を一度も設定しない運用者の起動イベント記録先を汚さないため。
   *
   * 不変条件（R8 #2 以降）: `mode !== 'off'` ⇒ `clientBudget` は解決済み。`readBudgetFromEnv` とコンストラクタの
   * 両方が予算なしの `enforce`/`warn` を `off` に格下げするので、どちらの呼び出し元からも予算なしのモードが
   * このテレメトリ経路に届くことはない。`clientBudget ?? 0` は、両方の検証を迂回しうる将来の呼び出し元に
   * 対する念のための保険（belt-and-suspenders）として残している。
   */
  private emitBudgetTelemetry(configuredCount: number): void {
    if (this.budgetMode === 'off') return;
    recordStartupEvent('mcp_budget_decision', {
      mode: this.budgetMode,
      budget: this.clientBudget ?? 0,
      configured: configuredCount,
      reserved: this.reservedSlots.size,
      refused: this.lastRefusedServerNames.length,
    });
  }

  /**
   * hysteresis state machine for `'budget_warning'` events.
   * Called at end of each discovery pass and in the `readResource`
   * lazy-spawn path after a successful slot reservation.
   *
   * Invariants:
   *   - In `off` mode or with no budget configured: hard no-op.
   *     `warnArmed` stays at its initial `true`, never read or
   *     mutated. The constructor's `onBudgetEvent` capture is
   *     `undefined` in `off` mode, so an accidental call wouldn't
   *     fire anyway — defense in depth.
   *   - Trigger is `reservedSlots.size / clientBudget`, NOT
   *     `liveCount / clientBudget`. Reservations include in-flight
   *     connects and survive transient `disconnectServer` calls,
   *     making the trigger stable against connect/disconnect
   *     chatter. Payload exposes BOTH so SDK consumers can pick.
   *   - One fire per upward 75% crossing; no fire while the ratio
   *     stays at or above 0.75; re-arms only on dropping below
   *     0.375. Mirrors `slow_client_warning`'s hysteresis exactly.
   *
   * 日本語
   * `'budget_warning'` イベント用のヒステリシス状態機械。各発見パスの終了時と、`readResource` の遅延起動
   * 経路でスロット予約に成功した後に呼ばれる。
   *
   * 不変条件:
   *   - `off` モードまたは予算未設定: 完全に何もしない。`warnArmed` は初期値 `true` のままで、読み書き
   *     されない。`off` モードではコンストラクタが `onBudgetEvent` を `undefined` にしているので、誤って
   *     呼ばれても発火しない — 多層防御。
   *   - 発火条件は `liveCount / clientBudget` ではなく `reservedSlots.size / clientBudget`。予約は進行中の
   *     接続を含み、一時的な `disconnectServer` 呼び出しでも残るので、接続/切断の揺れに対して条件が安定する。
   *     ペイロードは両方を公開するので SDK 利用側が選べる。
   *   - 75% を上向きに越えるたびに 1 回発火。比率が 0.75 以上の間は発火しない。0.375 を下回ったときだけ
   *     再武装する。`slow_client_warning` のヒステリシスと完全に同じ。
   * 【補足】例: 予算 4 のとき、予約 3 個（0.75）で警告 → 1 個（0.25）まで減ると再武装 → 再び 3 個で警告。
   */
  private evaluateBudgetState(): void {
    if (this.budgetMode === 'off' || this.clientBudget === undefined) return;
    const ratio = this.reservedSlots.size / this.clientBudget;
    if (this.warnArmed && ratio >= MCP_BUDGET_WARN_FRACTION) {
      this.warnArmed = false;
      // visibility for oncall
      // pre-fix `evaluateBudgetState` had ZERO log output, so
      // operators couldn't distinguish "events emitted but
      // dropped downstream" from "events never emitted." Mirrors
      // the stderr breadcrumb in `refuseAndLog` for the refusal
      // side; warning side now has its own debug trail.
      // オンコール担当者向けの可視性。修正前の `evaluateBudgetState` はログを一切出さなかったため、運用者は
      // 「イベントは出たが下流で落ちた」と「イベントがそもそも出ていない」を区別できなかった。拒否側の
      // `refuseAndLog` の stderr 痕跡に対応して、警告側にも独自のデバッグ記録を残す。
      debugLogger.info(
        `MCP budget warning fired (ratio=${ratio.toFixed(2)}, ` +
          `reservedCount=${this.reservedSlots.size}, ` +
          `budget=${this.clientBudget}, mode=${this.budgetMode})`,
      );
      this.emitBudgetEvent({
        kind: 'budget_warning',
        liveCount: this.getMcpClientAccounting().total,
        reservedCount: this.reservedSlots.size,
        budget: this.clientBudget,
        thresholdRatio: MCP_BUDGET_WARN_FRACTION,
        mode: this.budgetMode,
      });
    } else if (!this.warnArmed && ratio < MCP_BUDGET_REARM_FRACTION) {
      this.warnArmed = true;
      // re-arm transitions are silent
      // by design (no SDK event), but operators dashboarding budget
      // pressure benefit from knowing the manager has re-armed
      // the next 75% crossing will fire a fresh warning.
      // 再武装の遷移は設計上無言（SDK イベントなし）だが、予算の逼迫をダッシュボード化している運用者には、
      // マネージャーが再武装し次の 75% 越えで新たな警告が出ることを知る価値がある。
      debugLogger.info(
        `MCP budget warning re-armed (ratio=${ratio.toFixed(2)}, ` +
          `budget=${this.clientBudget}; next 75% crossing will fire)`,
      );
    }
  }

  /**
   * coalesce per-pass refusals into a single `'refused_batch'`
   * event. Called at end of `discoverAllMcpTools` and
   * `discoverAllMcpToolsIncremental`, plus the `readResource` lazy-
   * spawn refusal path (where it emits a length-1 batch for shape
   * consistency).
   *
   * Idempotent on empty queue: when `pendingRefusalNames.size === 0`
   * the call short-circuits without firing or clearing.
   *
   * What gets cleared on a successful emit:
   * - `pendingRefusalNames` — drained, so a follow-up
   *   `emitRefusedBatchIfAny` in the same pass is a no-op.
   *
   * What does NOT get cleared on emit (doc fix):
   * - `lastRefusedServerNames` — snapshot-visible, must survive
   *   between passes so `GET /workspace/mcp` reports the last
   *   refusal set even after the push event fired.
   * - `lastRefusedTransports` — sidecar of the names list, same
   *   lifetime: reset at start of each pass / `stop()` /
   *   `dropRefusalEntry`, NOT on emit.
   *
   * `mode: 'enforce'` is a literal: `warn` mode never refuses, so the
   * code path that calls `refuseAndLog` (the only writer of
   * `lastRefusedServerNames`) is reachable only under `enforce`.
   *
   * 日本語
   * パス内の拒否を 1 つの `'refused_batch'` イベントにまとめる。`discoverAllMcpTools` と
   * `discoverAllMcpToolsIncremental` の終了時、および `readResource` の遅延起動の拒否経路（形を揃えるため
   * 長さ 1 のバッチを出す）から呼ばれる。
   *
   * キューが空なら冪等: `pendingRefusalNames.size === 0` のときは発火もクリアもせず打ち切る。
   *
   * 送出成功時にクリアされるもの:
   * - `pendingRefusalNames` — 取り出されるので、同じパス内で続けて `emitRefusedBatchIfAny` を呼んでも何もしない。
   *
   * 送出時にクリアされないもの（ドキュメント修正）:
   * - `lastRefusedServerNames` — スナップショットから見える状態で、プッシュイベント送出後も
   *   `GET /workspace/mcp` が直近の拒否集合を報告できるよう、パス間で保持されなければならない。
   * - `lastRefusedTransports` — 名前リストの付属情報で寿命も同じ: 各パス開始時 / `stop()` /
   *   `dropRefusalEntry` でリセットされ、送出時にはリセットされない。
   *
   * `mode: 'enforce'` はリテラル: `warn` モードは拒否しないので、`refuseAndLog`（`lastRefusedServerNames` の
   * 唯一の書き込み元）を呼ぶ経路には `enforce` 時にしか到達しない。
   */
  private emitRefusedBatchIfAny(): void {
    // suppress inline emit while
    // a bulk pass is active. The bulk pass's terminal emit (after
    // `bulkPassDepth--` in its `finally`) will drain the queue once.
    // This preserves the documented "one batch per `discoverAllMcpTools*`
    // pass" contract — pre-fix, every per-server refusal inside an
    // incremental pass produced its own length-1 batch, breaking the
    // contract for the most common refusal scenario.
    //
    // 日本語
    // 一括パスが進行中の間はその場での送出を抑止する。一括パスの最後の送出（`finally` 内の
    // `bulkPassDepth--` の後）がキューを 1 回で取り出す。これで文書化された「`discoverAllMcpTools*` の
    // 1 パスにつき 1 バッチ」の契約を守る — 修正前は incremental パス内のサーバーごとの拒否がそれぞれ
    // 長さ 1 のバッチを生み、最もよくある拒否シナリオで契約を破っていた。
    if (this.bulkPassDepth > 0) return;
    if (this.pendingRefusalNames.size === 0) return;
    if (this.clientBudget === undefined || this.budgetMode !== 'enforce') {
      // Defensive: refusals queued without `enforce` + budget means
      // some upstream path mis-reserved. Drain the queue so it
      // doesn't loop into the next pass; skip the emit (we can't
      // build a truthful payload without a real budget value).
      //
      // pre-fix this branch was silent.
      // The two writers of `pendingRefusalNames` (`refuseAndLog`)
      // are gated on `enforce` mode, so reaching this point means
      // an invariant violation. Surface the regression at debug
      // level so a future bug can be diagnosed by flipping debug
      // on, not by reverse-engineering missing telemetry.
      //
      // 日本語
      // 防御的処理: `enforce` + 予算なしで拒否がキューに積まれているのは、上流のどこかが誤って予約した
      // ということ。次のパスに持ち越してループしないようキューを空にし、送出はしない（本当の予算値なしでは
      // 正しいペイロードを作れない）。
      //
      // 修正前はこの分岐は無言だった。`pendingRefusalNames` の書き込み元（`refuseAndLog`）は `enforce`
      // モードに限定されているので、ここに到達するのは不変条件違反を意味する。将来のバグを、欠けた
      // テレメトリから逆算するのではなく debug を有効にするだけで診断できるよう、debug レベルで退行を表に出す。
      debugLogger.warn(
        `MCP guardrail: dropped ${this.pendingRefusalNames.size} ` +
          `pending refusal(s) — invariant violation ` +
          `(budget=${this.clientBudget}, mode=${this.budgetMode}). ` +
          `This branch should be unreachable; investigate the ` +
          `refuseAndLog call sites.`,
      );
      this.pendingRefusalNames.clear();
      return;
    }
    // emit names in `lastRefusedServerNames` insertion order,
    // restricted to the not-yet-emitted set. Insertion order matches
    // config-declaration order (the loop in `discoverAllMcpTools*`
    // uses `Object.entries`), giving SDK consumers a deterministic
    // ordering across reconnects.
    // 未送出の集合に限定して、`lastRefusedServerNames` の挿入順で名前を出す。挿入順は設定の宣言順と一致する
    // （`discoverAllMcpTools*` のループは `Object.entries` を使う）ので、SDK 利用側は再接続をまたいで
    // 決定的な順序を得られる。
    const namesInOrder = this.lastRefusedServerNames.filter((n) =>
      this.pendingRefusalNames.has(n),
    );
    if (namesInOrder.length === 0) {
      // The pending set is non-empty but none of the names appear in
      // `lastRefusedServerNames` — shouldn't happen given `refuseAndLog`
      // adds to both. Drain defensively to avoid a stuck queue.
      //
      // same rationale as the
      // budget/mode invariant branch above — surface unreachable
      // states so future regressions are diagnosable.
      //
      // 日本語
      // 保留集合は空でないのに、どの名前も `lastRefusedServerNames` に無い — `refuseAndLog` が両方に追加する
      // ので本来起こらない。キューが詰まらないよう防御的に空にする。
      //
      // 理由は上の予算/モードの不変条件分岐と同じ — 到達不能な状態を表に出し、将来の退行を診断可能にする。
      debugLogger.warn(
        `MCP guardrail: dropped ${this.pendingRefusalNames.size} ` +
          `pending refusal(s) — names absent from ` +
          `lastRefusedServerNames (the two writers in refuseAndLog ` +
          `are paired; reaching this branch indicates a sync gap).`,
      );
      this.pendingRefusalNames.clear();
      return;
    }
    const refusedServers: McpRefusedServer[] = namesInOrder.map((name) => ({
      name,
      transport: this.lastRefusedTransports.get(name) ?? 'unknown',
      reason: 'budget_exhausted' as const,
    }));
    this.emitBudgetEvent({
      kind: 'refused_batch',
      refusedServers,
      budget: this.clientBudget,
      liveCount: this.getMcpClientAccounting().total,
      reservedCount: this.reservedSlots.size,
      mode: 'enforce',
    });
    this.pendingRefusalNames.clear();
  }

  /**
   * single boundary for `onBudgetEvent`
   * invocation. The manager's state machine and refused-batch
   * coalescer both call this — the production ACP adapter wraps its
   * extNotification in `void ... .catch()` so async failures don't
   * leak, but the callback ITSELF could throw synchronously (a future
   * test fixture, a buggy adapter, an unexpected serialization
   * crash). Without this guard, the throw would propagate into MCP
   * discovery / `readResource` / `disconnectServer` paths and abort
   * unrelated work — budget push events are best-effort telemetry,
   * NEVER critical-path.
   *
   * Logs at `debug` level so production daemons stay quiet on the
   * happy path; oncall flips debug on when investigating an MCP
   * guardrail incident and sees both delivery successes (via
   * `evaluateBudgetState`'s info logs) and failures.
   *
   * 日本語
   * `onBudgetEvent` 呼び出しの唯一の境界。マネージャーの状態機械と拒否バッチの集約処理の両方がこれを呼ぶ。
   * 本番の ACP アダプターは extNotification を `void ... .catch()` で包んで非同期の失敗を漏らさないが、
   * コールバック自体が同期的に例外を投げる可能性はある（将来のテスト用フィクスチャ、バグのあるアダプター、
   * 予期しないシリアライズのクラッシュ）。このガードがないと、例外が MCP の発見 / `readResource` /
   * `disconnectServer` の経路に伝播して無関係な処理を中断させてしまう — 予算のプッシュイベントは
   * ベストエフォートのテレメトリであり、決してクリティカルパスではない。
   *
   * 本番デーモンが正常時に静かであるよう `debug` レベルでログを出す。MCP ガードレールの障害を調べる
   * オンコール担当者は debug を有効にして、配信の成功（`evaluateBudgetState` の info ログ）と失敗の両方を見る。
   */
  private emitBudgetEvent(event: McpBudgetEvent): void {
    if (!this.onBudgetEvent) return;
    try {
      this.onBudgetEvent(event);
    } catch (err) {
      debugLogger.debug(
        `MCP budget event callback threw (kind=${event.kind}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Single source of truth for the effective server map: the configured
   * servers plus the `mcpServerCommand`-derived `mcp` server, each stamped
   * with the session target dir as its cwd. Every discovery entry point
   * resolves servers through here so the recipe cannot diverge.
   *
   * 日本語
   * 実効サーバーマップの唯一の情報源: 設定されたサーバーと、`mcpServerCommand` から導出される `mcp`
   * サーバーに、それぞれセッションの対象ディレクトリを cwd として付与したもの。すべての発見の入口がここを
   * 通してサーバーを解決するので、組み立て方が食い違うことはない。
   */
  private getEffectiveMcpServers(): Record<string, MCPServerConfig> {
    return populateMcpServerCommand(
      this.cliConfig.getMcpServers() || {},
      this.cliConfig.getMcpServerCommand(),
      this.cliConfig.getTargetDir(),
    );
  }

  /**
   * Initiates the tool discovery process for all configured MCP servers.
   * It connects to each server, discovers its available tools, and registers
   * them with the `ToolRegistry`.
   *
   * in pool mode (`this.pool !== undefined`),
   * non-SDK MCP servers go through the workspace-shared transport
   * pool. SDK MCP and HTTP/SSE (when not opt-in) fall back through
   * the pool's own `createUnpooledConnection` path so this manager
   * doesn't need to maintain a parallel SDK code path. Pool entries
   * are tracked in `this.pooledConnections` for `disconnectServer` /
   * `stop` to release cleanly.
   *
   * 日本語
   * 設定済みの全 MCP サーバーについてツール発見処理を開始する。各サーバーに接続し、利用可能なツールを
   * 発見して `ToolRegistry` に登録する。
   *
   * プールモード（`this.pool !== undefined`）では、SDK 以外の MCP サーバーはワークスペース共有の
   * トランスポートプールを通る。SDK MCP や（オプトインしていない）HTTP/SSE は、プール自身の
   * `createUnpooledConnection` 経路へフォールバックするので、このマネージャーが SDK 用の並行コード経路を
   * 持つ必要はない。プールのエントリは `disconnectServer` / `stop` で綺麗に解放できるよう
   * `this.pooledConnections` で追跡する。
   * 【補足】非プール時の流れ: 信頼されていないフォルダなら何もしない → 既存接続を stop() で全停止 →
   * 各サーバーについて（無効/承認待ちはスキップ）予算スロット予約 → McpClient 生成 → connect → discover
   * を Promise.all で並行実行 → 予算テレメトリ・拒否バッチ送出・許可リスト照合の警告。
   * 主な呼び出し元: packages/core/src/tools/tool-registry.ts の discoverAllTools() 系。
   */
  async discoverAllMcpTools(cliConfig: Config): Promise<void> {
    if (cliConfig.isTrustedFolder?.() === false) {
      return;
    }
    if (this.pool) {
      return this.discoverAllMcpToolsViaPool(cliConfig);
    }
    await this.stop();

    const servers = this.getEffectiveMcpServers();

    // mark the bulk pass active
    // so per-server `emitRefusedBatchIfAny` calls (which the inner
    // `discoverMcpToolsForServer` path makes when it refuses a slot)
    // queue the names instead of firing length-1 batches inline. The
    // matching `bulkPassDepth--` + terminal `emitRefusedBatchIfAny`
    // run after `Promise.all` resolves, draining the queue once as
    // a coalesced length-N batch.
    //
    // 日本語
    // 一括パスを進行中としてマークする。これにより、内部の `discoverMcpToolsForServer` 経路がスロットを
    // 拒否したときに呼ぶサーバーごとの `emitRefusedBatchIfAny` は、長さ 1 のバッチをその場で出す代わりに
    // 名前をキューに積む。対応する `bulkPassDepth--` と最後の `emitRefusedBatchIfAny` は `Promise.all` の
    // 解決後に実行され、キューを長さ N の 1 バッチとしてまとめて取り出す。
    this.bulkPassDepth++;
    try {
      this.discoveryState = MCPDiscoveryState.IN_PROGRESS;
      // Reset per-pass refusal log so a snapshot taken after this pass
      // reflects THIS pass's refusals, not a stale one. Reservations
      // (this.reservedSlots) persist across passes — they're keyed by
      // server name, which is the operator's intent unit.
      // パスごとの拒否ログをリセットし、このパス後のスナップショットが古いものではなく「このパス」の拒否を
      // 反映するようにする。予約（this.reservedSlots）はパスをまたいで残る — 運用者の意図の単位である
      // サーバー名をキーにしているため。
      this.lastRefusedServerNames = [];
      // keep the transport sidecar aligned with the names list,
      // and drain any unsent refusal queue from a prior pass so it
      // can't bleed into this pass's batch.
      // トランスポートの付属情報を名前リストと揃え、前のパスの未送出の拒否キューを空にして、
      // このパスのバッチに混ざらないようにする。
      this.lastRefusedTransports.clear();
      this.pendingRefusalNames.clear();

      this.eventEmitter?.emit('mcp-client-update', this.clients);
      const discoveryPromises = Object.entries(servers).map(
        async ([name, config]) => {
          // Skip disabled servers
          // 無効化されたサーバーはスキップする
          if (cliConfig.isMcpServerDisabled(name)) {
            debugLogger.debug(`Skipping disabled MCP server: ${name}`);
            return;
          }

          // Skip project-scoped (`.mcp.json`) servers the user has not
          // approved (#4615). This MUST be before `tryReserveSlot` /
          // `new McpClient` / `connect()` so an untrusted `.mcp.json` never
          // spawns a process, opens a transport, or runs a health check.
          // ユーザーが承認していないプロジェクトスコープ（`.mcp.json`）のサーバーはスキップする（#4615）。
          // 信頼されていない `.mcp.json` がプロセス起動・トランスポート確立・ヘルスチェックを一切行わないよう、
          // これは必ず `tryReserveSlot` / `new McpClient` / `connect()` より前に置く（セキュリティ上重要）。
          if (cliConfig.isMcpServerPendingApproval?.(name)) {
            debugLogger.debug(`Skipping MCP server pending approval: ${name}`);
            return;
          }

          // Budget gate : synchronous slot reservation BEFORE the
          // `await client.connect()` below. Refusal only happens under
          // `enforce` mode; `warn` mode reserves regardless so accounting
          // reflects the configured set. `off` is a no-op.
          // 予算ゲート: 下の `await client.connect()` より前に同期的にスロットを予約する。拒否は `enforce` モードで
          // のみ起こり、`warn` モードは計数が設定済み集合を反映するよう常に予約する。`off` は何もしない。
          const reservation = this.tryReserveSlot(name);
          if (reservation === 'refused') {
            this.refuseAndLog(name, config);
            return;
          }

          // For SDK MCP servers, pass the sendSdkMcpMessage callback
          // SDK MCP サーバーには sendSdkMcpMessage コールバックを渡す
          // 【補足】SDK MCP サーバーは別プロセスではなく、SDK 利用側（ホストアプリ）内で動くサーバー。
          // メッセージはこのコールバック経由で ホスト側へ中継される。
          const sdkCallback = isSdkMcpServerConfig(config)
            ? this.sendSdkMcpMessage
            : undefined;

          const client = new McpClient(
            name,
            config,
            this.toolRegistry,
            this.cliConfig.getPromptRegistry(),
            this.cliConfig.getWorkspaceContext(),
            this.cliConfig.getDebugMode(),
            sdkCallback,
          );
          this.clients.set(name, client);

          this.eventEmitter?.emit('mcp-client-update', this.clients);
          try {
            await client.connect();
            await client.discover(cliConfig);
            // Record the fingerprint of the config this client connected with
            // so a later `discoverAllMcpToolsIncremental` can detect an
            // in-place config change. The single-session reconcile guard
            // skips a still-connected server whose fingerprint is `undefined`,
            // so a bulk connect (this path is reached via legacy blocking boot
            // + extension reload) that omitted this would silently drop a
            // subsequent edit — same invariant the per-server path upholds.
            // このクライアントが接続した設定のフィンガープリントを記録し、後の
            // `discoverAllMcpToolsIncremental` がその場での設定変更を検出できるようにする。単一セッションの
            // 調整ガードは、フィンガープリントが `undefined` の接続中サーバーをスキップするので、一括接続
            // （この経路には旧来のブロッキング起動と拡張機能の再読み込みから到達する）でこれを省くと後の
            // 編集が黙って無視されてしまう — サーバーごとの経路が守っているのと同じ不変条件。
            this.connectedConfigKeys.set(
              name,
              this.singleSessionConnectedKeyOf(name, config),
            );
            this.eventEmitter?.emit('mcp-client-update', this.clients);
          } catch (error) {
            // zombie slot leak.
            // `tryReserveSlot(name)` reserved a slot above. If `connect()`
            // throws, the slot would stay reserved forever and the client
            // entry would stay in `this.clients` in a never-CONNECTED
            // state, blocking other servers in `enforce` mode until a
            // full discovery restart. Release both so the budget cap
            // reflects actual usable capacity.
            //
            // Slot bookkeeping in this bulk path is partially redundant
            // with `await this.stop()` at the top of
            // `discoverAllMcpTools` (line ~320) — the next bulk run
            // wipes `reservedSlots` regardless. But the SAME catch
            // ALSO needs to handle the transport (see below): the
            // client object held by `clients.delete(name)` only had
            // its tracking reference removed, not its underlying
            // transport closed. Leaving the orphan transport alive
            // would leak the stdio child / WebSocket / HTTP socket
            // for the rest of the process — `stop()` can't clean it
            // because we just removed it from the map.
            //
            // The per-server reconnect path
            // (`discoverMcpToolsForServerInternal`) keeps the slot
            // when `weReservedSlot === false` so health-monitor retry
            // doesn't have to compete for capacity — different
            // lifecycle, different contract. Bulk path always releases
            // because every server is "fresh" here (preceded by
            // stop()).
            //
            // also
            // call `await client.disconnect()` BEFORE dropping the
            // reference. R7 #3 fixed the analogous leak in the
            // per-server path; this is the bulk-path mirror. Errors
            // intentionally swallowed (we're already in a discovery-
            // failure catch; double-throwing would lose the original
            // error context).
            //
            // 日本語
            // ゾンビスロットのリーク対策。上で `tryReserveSlot(name)` がスロットを予約した。`connect()` が
            // 例外を投げると、スロットは永久に予約されたまま、クライアントのエントリも一度も CONNECTED に
            // ならない状態で `this.clients` に残り、`enforce` モードでは発見全体を再起動するまで他のサーバーを
            // 塞いでしまう。両方を解放し、予算上限が実際に使える容量を反映するようにする。
            //
            // この一括経路でのスロット管理は、`discoverAllMcpTools` 冒頭の `await this.stop()` と一部重複する —
            // 次の一括実行はいずれにせよ `reservedSlots` を消去する。しかし同じ catch でトランスポートも処理する
            // 必要がある（下記参照）: `clients.delete(name)` で外れるのは追跡用の参照だけで、背後のトランスポートは
            // 閉じられない。孤立したトランスポートを生かしておくと、stdio 子プロセス / WebSocket / HTTP ソケットが
            // プロセス終了までリークする — マップから外したばかりなので `stop()` でも片付けられない。
            //
            // サーバーごとの再接続経路（`discoverMcpToolsForServerInternal`）は、`weReservedSlot === false` の
            // ときスロットを保持するので、ヘルスモニタの再試行が容量を奪い合う必要がない — ライフサイクルも
            // 契約も異なる。一括経路では（stop() が先行するので）全サーバーが「新規」なので常に解放する。
            //
            // 参照を捨てる前に `await client.disconnect()` も呼ぶ。R7 #3 でサーバーごとの経路の同種のリークを
            // 修正しており、これは一括経路側の対応。エラーは意図的に握りつぶす（既に発見失敗の catch 内であり、
            // 二重に例外を投げると元のエラーの文脈が失われる）。
            try {
              await client.disconnect();
            } catch {
              // best-effort transport cleanup
              // ベストエフォートのトランスポート後始末
            }
            this.releaseSlotName(name);
            this.clients.delete(name);
            this.eventEmitter?.emit('mcp-client-update', this.clients);
            // Log the error but don't let a single failed server stop the others
            // エラーはログに出すが、1 つのサーバーの失敗で他のサーバーを止めない
            debugLogger.error(
              `Error during discovery for server '${name}': ${getErrorMessage(
                error,
              )}`,
            );
          }
        },
      );

      await Promise.all(discoveryPromises);
      this.discoveryState = MCPDiscoveryState.COMPLETED;
      this.emitBudgetTelemetry(Object.keys(servers).length);
    } finally {
      // fix #3: drop the bulk-pass marker BEFORE the terminal
      // emit so `emitRefusedBatchIfAny` actually fires (its early-
      // return guard reads `bulkPassDepth`). The warning event fires
      // inline from `tryReserveSlot` / `releaseSlotName` whenever a
      // slot mutation crosses the 75% threshold
      // #4 — so no terminal `evaluateBudgetState` is needed here.
      // Refused batch is the only deferred emit (coalesced over the
      // whole pass — fix #3 makes this a strict invariant).
      //
      // 日本語
      // 修正 #3: 最後の送出の前に一括パスのマーカーを外し、`emitRefusedBatchIfAny` が実際に発火するように
      // する（その早期 return ガードが `bulkPassDepth` を読むため）。警告イベントはスロット変更が 75% の
      // しきい値を越えるたびに `tryReserveSlot` / `releaseSlotName` からその場で発火する（#4）ので、ここで
      // 最後に `evaluateBudgetState` を呼ぶ必要はない。拒否バッチだけが遅延送出される（パス全体でまとめる —
      // 修正 #3 でこれを厳格な不変条件にしている）。
      this.bulkPassDepth--;
      this.emitRefusedBatchIfAny();
    }
    // The registry is settled, so `tools.eager` entries that name no
    // discovered tool can be reported without warning prematurely (#12435).
    // レジストリが確定したので、発見されたどのツールも指さない `tools.eager` のエントリを、早すぎる警告に
    // ならずに報告できる（#12435）。
    warnOnUnmatchedEagerToolEntries(cliConfig);
    // Same boundary for `tools.disabled`: a misspelt entry removes nothing,
    // and the operator cannot tell that from the setting working (#15752).
    // `tools.disabled` も同じ境界で: 綴り間違いのエントリは何も除外せず、運用者は設定が効いている状態と
    // 区別できないため（#15752）。
    warnOnUnmatchedDisabledToolEntries(cliConfig);
  }

  /**
   * Connects to a single MCP server and discovers its tools/prompts.
   * The connected client is tracked so it can be closed by {@link stop}.
   *
   * This is primarily used for on-demand re-discovery flows (e.g. after OAuth).
   *
   * 日本語
   * 単一の MCP サーバーに接続し、そのツール/プロンプトを発見する。接続したクライアントは {@link stop} で
   * 閉じられるよう追跡される。
   *
   * 主に必要時の再発見フロー（例: OAuth 認証の後）で使われる。
   * 【補足】プールモードで SDK 以外のサーバーなら、プール経路の発見を走らせ、reconnect 指定かつ接続が
   * 変わっていなければプール側で再起動する。それ以外は、同じサーバーの発見が進行中ならそれに合流し、
   * なければ discoverMcpToolsForServerInternal() を起動して serverDiscoveryPromises に登録する（重複防止）。
   */
  async discoverMcpToolsForServer(
    serverName: string,
    cliConfig: Config,
    reconnect = false,
  ): Promise<void> {
    const servers = this.getEffectiveMcpServers();
    const serverConfig = servers[serverName];
    if (!serverConfig) {
      return;
    }
    if (this.pool && !isSdkMcpServerConfig(serverConfig)) {
      const previous = this.pooledConnections.get(serverName);
      await this.discoverAllMcpToolsViaPool(cliConfig);
      if (
        reconnect &&
        previous &&
        this.pooledConnections.get(serverName) === previous
      ) {
        const [result] = await this.pool.restartByName(serverName, {
          entryIndex: previous.entryIndex,
        });
        if (!result?.restarted) {
          throw new Error(`Failed to reconnect MCP server '${serverName}'`);
        }
      }
      return;
    }

    const inProgressDiscovery = this.serverDiscoveryPromises.get(serverName);
    if (inProgressDiscovery) {
      await inProgressDiscovery;
      return;
    }

    const discoveryPromise = this.discoverMcpToolsForServerInternal(
      serverName,
      cliConfig,
    );
    this.serverDiscoveryPromises.set(serverName, discoveryPromise);

    try {
      await discoveryPromise;
    } finally {
      if (this.serverDiscoveryPromises.get(serverName) === discoveryPromise) {
        this.serverDiscoveryPromises.delete(serverName);
      }
    }
  }

  // 【補足】単一サーバーの（再）発見の本体（非プール経路）。手順:
  //   1. 信頼されていないフォルダ・無効化・承認待ちならスキップ。
  //   2. 予算スロットを予約（拒否なら拒否を記録して長さ 1 のバッチを送出）。
  //   3. ヘルスチェックを止め、既存クライアントを切断して旧ツール/プロンプトを削除。
  //   4. 新しい McpClient を作って connect → discover。成功したら設定キー記録・拒否エントリ削除・
  //      ヘルスチェック開始。失敗したら新規予約ならスロット解放、再接続ならスロット保持。
  // 呼び出し元: discoverMcpToolsForServer()（/mcp reconnect、OAuth 後、ヘルスモニタの reconnectServer など）。
  private async discoverMcpToolsForServerInternal(
    serverName: string,
    cliConfig: Config,
  ): Promise<void> {
    const servers = this.getEffectiveMcpServers();
    const serverConfig = servers[serverName];
    if (!serverConfig) {
      return;
    }
    if (cliConfig.isTrustedFolder?.() === false) {
      debugLogger.debug(
        `Skipping MCP server in untrusted folder: ${serverName}`,
      );
      return;
    }
    // disabled gate.
    // `discoverMcpToolsForServerInternal` is reachable from
    // `/mcp reconnect`, OAuth re-discovery, and the health monitor's
    // `reconnectServer`. Without this check those paths could
    // resurrect a server the operator has explicitly disabled,
    // wasting a budget slot and registering tools the user told us
    // to ignore. Mirrors the disabled checks in
    // `discoverAllMcpTools` + `discoverAllMcpToolsIncremental` +
    // `readResource`.
    //
    // Optional-chain on `isMcpServerDisabled` is defensive against
    // test fixtures that omit the method (the bulk paths already
    // assume it exists; this single-server path was the laggard).
    // Production `Config` always defines the method.
    //
    // 日本語
    // 無効化ゲート。`discoverMcpToolsForServerInternal` には `/mcp reconnect`、OAuth 後の再発見、ヘルスモニタの
    // `reconnectServer` から到達する。このチェックがないと、それらの経路が運用者が明示的に無効化したサーバーを
    // 復活させ、予算スロットを無駄にし、ユーザーが無視するよう指示したツールを登録してしまう。
    // `discoverAllMcpTools`、`discoverAllMcpToolsIncremental`、`readResource` の無効化チェックと対応する。
    //
    // `isMcpServerDisabled` のオプショナルチェーンは、このメソッドを省いたテスト用フィクスチャへの防御
    // （一括経路は既に存在を前提としており、この単一サーバー経路だけが遅れていた）。本番の `Config` は
    // 常にこのメソッドを定義している。
    if (this.cliConfig.isMcpServerDisabled?.(serverName)) {
      debugLogger.debug(`Skipping disabled MCP server: ${serverName}`);
      return;
    }

    // Pending-approval project servers (`.mcp.json`) are never connected on the
    // single-server path either (#4615). Optional-chain matches the defensive
    // style above for test fixtures that omit the method.
    // 承認待ちのプロジェクトサーバー（`.mcp.json`）は、単一サーバー経路でも決して接続しない（#4615）。
    // オプショナルチェーンは、メソッドを省いたテスト用フィクスチャ向けの上と同じ防御的スタイル。
    if (this.cliConfig.isMcpServerPendingApproval?.(serverName)) {
      debugLogger.debug(`Skipping MCP server pending approval: ${serverName}`);
      return;
    }

    // single-server rediscovery (reachable from
    // `/mcp reconnect <name>` and `ToolRegistry.discoverToolsForServer`)
    // previously bypassed the budget gate, so a server refused at startup
    // could be brought online later under `enforce` mode and exceed the
    // cap. True reconnect against a held slot returns `'already_held'`
    // and falls through unchanged; only a fresh attempt against a server
    // without a reservation can be refused. Best-effort semantics — log
    // the refusal and return without creating an `McpClient`; the caller
    // observes the absence via `getStatus()` like any other discovery
    // failure.
    //
    // 日本語
    // 単一サーバーの再発見（`/mcp reconnect <name>` と `ToolRegistry.discoverToolsForServer` から到達）は以前
    // 予算ゲートを迂回していたため、起動時に拒否されたサーバーが後で `enforce` モード下で稼働し、上限を超え
    // られた。スロットを保持済みの本当の再接続は `'already_held'` を返してそのまま進み、予約を持たない
    // サーバーへの新規の試行だけが拒否されうる。ベストエフォートの意味論 — 拒否をログに出し、`McpClient` を
    // 作らずに戻る。呼び出し側は他の発見失敗と同様に `getStatus()` で不在を観測する。
    const reservation = this.tryReserveSlot(serverName);
    if (reservation === 'refused') {
      this.refuseAndLog(serverName, serverConfig);
      // single-server refusal (e.g. health-monitor retry into
      // a full budget, `/mcp reconnect <name>`) emits a length-1
      // batch for shape consistency with the bulk-pass refusal.
      // Operators / dashboards see one event shape regardless of
      // entrypoint.
      // 単一サーバーの拒否（例: 予算が満杯の状態でのヘルスモニタ再試行、`/mcp reconnect <name>`）は、一括パスの
      // 拒否と形を揃えるため長さ 1 のバッチを出す。運用者 / ダッシュボードは入口に関係なく同じイベント形を見る。
      this.emitRefusedBatchIfAny();
      return;
    }
    // track whether THIS call
    // freshly reserved the slot. Used in the connect-failure catch
    // below — only the fresh-reserve case releases the slot; a true
    // reconnect (`'already_held'`) keeps its existing reservation so
    // health-monitor retry doesn't have to compete for capacity.
    //
    // The `reservedSlots.has(serverName)` guard distinguishes a real
    // reservation from an `off`-mode no-op: in `off` mode
    // `tryReserveSlot` returns `'reserved'` WITHOUT adding to the
    // set (no enforcement), so we don't want to fire cleanup for
    // a slot we never actually took — that would unnecessarily
    // remove the failed client entry and break the
    // health-monitor-driven retry loop (regression test:
    // "should restore health checks after failed server
    // rediscovery").
    //
    // 日本語
    // この呼び出しが新規にスロットを予約したかを追跡する。下の接続失敗の catch で使い、新規予約の場合だけ
    // スロットを解放する。本当の再接続（`'already_held'`）は既存の予約を保持し、ヘルスモニタの再試行が容量を
    // 奪い合わなくて済むようにする。
    //
    // `reservedSlots.has(serverName)` のガードは、本当の予約と `off` モードの何もしない成功を区別する: `off`
    // モードでは `tryReserveSlot` は集合に追加せずに（強制なしで）`'reserved'` を返すので、実際には取っていない
    // スロットの後始末を走らせたくない — そうすると失敗したクライアントのエントリを不要に削除し、ヘルスモニタ
    // 主導の再試行ループを壊してしまう（回帰テスト: "should restore health checks after failed server rediscovery"）。
    const weReservedSlot =
      reservation === 'reserved' && this.reservedSlots.has(serverName);
    // mark this name in
    // `freshReservations` so the `runWithDiscoveryTimeout` timeout
    // handler can distinguish fresh-reservation timeouts (release
    // the slot — never connected, shouldn't block others) from
    // `'already_held'` reconnect timeouts (keep the slot — operator's
    // previously-healthy server shouldn't be demoted by a transient
    // timeout). Cleared in success / catch / finally below so the
    // marker only spans the current discoverMcpToolsForServerInternal
    // invocation.
    //
    // 日本語
    // この名前を `freshReservations` に記録し、`runWithDiscoveryTimeout` のタイムアウト処理が、新規予約の
    // タイムアウト（スロットを解放 — 一度も接続しておらず他を塞ぐべきでない）と、`'already_held'` の再接続の
    // タイムアウト（スロットを保持 — 以前は健全だったサーバーを一時的なタイムアウトで降格させるべきでない）を
    // 区別できるようにする。下の成功 / catch / finally でクリアされるので、印は現在の
    // discoverMcpToolsForServerInternal 呼び出しの間だけ有効。
    if (weReservedSlot) {
      this.freshReservations.add(serverName);
    }

    this.stopHealthCheck(serverName);

    // Ensure we don't leak an existing connection for this server.
    // このサーバーの既存接続をリークさせないようにする（切断してから作り直す）。
    const existingClient = this.clients.get(serverName);
    if (existingClient) {
      try {
        existingClient.clearOAuthState?.();
        await existingClient.disconnect();
      } catch (error) {
        debugLogger.error(
          `Error stopping client '${serverName}': ${getErrorMessage(error)}`,
        );
      } finally {
        this.clients.delete(serverName);
        // Purge the OLD config's tools/prompts before rediscovery. `discover()`
        // only adds/overwrites by name and never purges, and `disconnect()`
        // doesn't touch the registries — so when this path reconnects a server
        // whose config CHANGED (the incremental fingerprint-diff branch), any
        // tool the new config drops or renames would otherwise linger,
        // selectable by the model but bound to the now-closed client. Clearing
        // here also keeps the failure path clean (a rediscovery that throws
        // leaves no stale entries behind). Mirrors `removeServer` /
        // `addRuntimeMcpServer`'s replace branch. Same-config reconnects
        // (`/mcp reconnect`, health monitor, OAuth) simply re-register the
        // identical set immediately after.
        //
        // 日本語
        // 再発見の前に、古い設定のツール/プロンプトを一掃する。`discover()` は名前で追加/上書きするだけで
        // 削除はせず、`disconnect()` はレジストリに触れない — そのため、この経路が設定の「変わった」サーバーを
        // 再接続する場合（incremental のフィンガープリント差分の分岐）、新しい設定で削除・改名されたツールが
        // 残り続け、モデルから選択可能なのに既に閉じたクライアントに紐付いた状態になってしまう。ここで
        // クリアすれば失敗経路もきれいに保てる（例外を投げた再発見が古いエントリを残さない）。`removeServer` /
        // `addRuntimeMcpServer` の置換分岐と対応する。同じ設定での再接続（`/mcp reconnect`、ヘルスモニタ、OAuth）は
        // 直後に同一の集合を再登録するだけ。
        this.purgeServerRegistries(serverName);
        this.eventEmitter?.emit('mcp-client-update', this.clients);
      }
    }

    // For SDK MCP servers, pass the sendSdkMcpMessage callback.
    // SDK MCP サーバーには sendSdkMcpMessage コールバックを渡す。
    const sdkCallback = isSdkMcpServerConfig(serverConfig)
      ? this.sendSdkMcpMessage
      : undefined;

    const client = new McpClient(
      serverName,
      serverConfig,
      this.toolRegistry,
      this.cliConfig.getPromptRegistry(),
      this.cliConfig.getWorkspaceContext(),
      this.cliConfig.getDebugMode(),
      sdkCallback,
    );

    this.clients.set(serverName, client);
    this.eventEmitter?.emit('mcp-client-update', this.clients);

    try {
      await client.connect();
      await client.discover(cliConfig);
      // Record the connected-config key of the config this client is now
      // connected with, so the incremental reconcile can detect a later
      // in-place config change and reconnect (mirrors the pool path's
      // transport-identity tracking, plus the session metadata — see
      // singleSessionConnectedKeyOf).
      // このクライアントが今接続している設定の接続済み設定キーを記録し、incremental の調整処理が後の
      // その場での設定変更を検出して再接続できるようにする（プール経路のトランスポート同一性の追跡に、
      // セッションのメタデータを加えたものに相当 — singleSessionConnectedKeyOf を参照）。
      this.connectedConfigKeys.set(
        serverName,
        this.singleSessionConnectedKeyOf(serverName, serverConfig),
      );
      // a server that
      // was refused at a previous discovery pass and is now
      // successfully (re)connected via this path (e.g. `/mcp
      // reconnect`, health-monitor retry after another server was
      // removed) leaves a stale entry in `lastRefusedServerNames`.
      // The snapshot would then report `error / disabledReason:
      // 'budget'` for a CONNECTED server until the next discovery
      // pass clears the per-pass log. Clear it here so post-success
      // snapshots immediately reflect reality. Mirrors the same
      // pattern in `readResource`'s late-reserve branch.
      //
      // 日本語
      // 以前の発見パスで拒否され、今この経路（例: `/mcp reconnect`、他サーバー削除後のヘルスモニタ再試行）で
      // （再）接続に成功したサーバーは、`lastRefusedServerNames` に古いエントリを残す。そのままだと次の発見
      // パスがパスごとのログを消すまで、スナップショットは CONNECTED のサーバーを
      // `error / disabledReason: 'budget'` と報告してしまう。成功後のスナップショットがすぐ実態を反映するよう
      // ここでクリアする。`readResource` の遅延予約分岐と同じパターン。
      this.dropRefusalEntry(serverName);
      // fix #4: hysteresis is driven inline by
      // `tryReserveSlot` (upward) and `releaseSlotName` (downward).
      // The standalone `evaluateBudgetState` that used to live here
      // is now redundant — the reservation that opened this branch
      // already fired the warning if it crossed 75%.
      // 修正 #4: ヒステリシスは `tryReserveSlot`（増加側）と `releaseSlotName`（減少側）からその場で駆動される。
      // 以前ここにあった単独の `evaluateBudgetState` は冗長になった — この分岐に入った予約が 75% を越えて
      // いれば既に警告を発火している。
    } catch (error) {
      // two-mode
      // cleanup for connect failure, matching the `readResource`
      // R2 C3 fix pattern:
      //
      //   - `weReservedSlot === true` (this call freshly took a
      //     slot for a brand-new server): RELEASE the slot + drop
      //     the client. The server never successfully held a slot
      //     and shouldn't permanently block another server in
      //     `enforce` mode. Operator can re-add it later; the next
      //     `discoverAllMcpToolsIncremental` pass will re-reserve
      //     if capacity is available.
      //   - `weReservedSlot === false` (reconnect against an
      //     `'already_held'` slot — e.g. health-monitor retry,
      //     `/mcp reconnect` against a stable-but-momentarily-flaky
      //     server): KEEP the slot. The original successful connect
      //     established operator intent + capacity reservation; a
      //     transient reconnect hiccup shouldn't lose that.
      //
      // Corrected here: align with
      // `discoverAllMcpTools` (bulk) catch and `readResource`
      // (lazy spawn) catch. All three paths now use the same
      // weReserved-driven cleanup.
      //
      // 日本語
      // 接続失敗時の 2 モードの後始末。`readResource` の R2 C3 修正パターンに合わせている:
      //
      //   - `weReservedSlot === true`（この呼び出しが真新しいサーバーのためにスロットを新規に取った）:
      //     スロットを解放しクライアントを削除する。そのサーバーは一度もスロットを正常に保持しておらず、
      //     `enforce` モードで他のサーバーを恒久的に塞ぐべきではない。運用者は後で再追加でき、次の
      //     `discoverAllMcpToolsIncremental` パスが容量があれば再予約する。
      //   - `weReservedSlot === false`（`'already_held'` スロットに対する再接続 — 例: ヘルスモニタの再試行、
      //     安定しているが一時的に不調なサーバーへの `/mcp reconnect`）: スロットを保持する。元の接続成功で
      //     運用者の意図と容量予約が確立しており、一時的な再接続の不調でそれを失うべきではない。
      //
      // ここで修正: `discoverAllMcpTools`（一括）の catch と `readResource`（遅延起動）の catch に揃えた。
      // 3 つの経路すべてが同じ weReserved 主導の後始末を使う。
      if (weReservedSlot) {
        // transport
        // leak — when `connect()` succeeded (transport established)
        // but `discover()` later threw, deleting the client without
        // calling `disconnect()` left the stdio child process /
        // socket alive until Node exits. Best-effort disconnect
        // here closes the transport before dropping our reference.
        // Errors from disconnect are intentionally swallowed
        // (we're already in a discovery-failure catch; double-
        // throwing would lose the original error context).
        //
        // 日本語
        // トランスポートのリーク対策 — `connect()` が成功（トランスポート確立）した後に `discover()` が例外を
        // 投げた場合、`disconnect()` を呼ばずにクライアントを削除すると、stdio 子プロセス / ソケットが Node の
        // 終了まで生き続けていた。ここでベストエフォートの切断を行い、参照を捨てる前にトランスポートを閉じる。
        // 切断時のエラーは意図的に握りつぶす（既に発見失敗の catch 内で、二重に例外を投げると元のエラーの
        // 文脈が失われる）。
        try {
          await client.disconnect();
        } catch {
          // best-effort transport cleanup
          // ベストエフォートのトランスポート後始末
        }
        this.releaseSlotName(serverName);
        this.clients.delete(serverName);
        this.connectedConfigKeys.delete(serverName);
      }
      // Log the error but don't throw: callers expect best-effort discovery.
      // エラーはログに出すが例外は投げない: 呼び出し側はベストエフォートの発見を期待している。
      debugLogger.error(
        `Error during discovery for server '${serverName}': ${getErrorMessage(
          error,
        )}`,
      );
    } finally {
      this.startHealthCheck(serverName);
      this.eventEmitter?.emit('mcp-client-update', this.clients);
      // R8 #4: clear the fresh-reservation marker — this in-flight
      // call has settled (success, catch, OR a timeout that already
      // ran its handler). Idempotent on the timeout-already-deleted
      // case.
      // R8 #4: 新規予約の印を消す — この進行中の呼び出しは決着した（成功、catch、または既にハンドラーを
      // 実行したタイムアウト）。タイムアウト側で既に削除済みの場合も冪等。
      this.freshReservations.delete(serverName);
    }
  }

  /**
   * pool-mode discovery. Iterates configured
   * servers and calls `pool.acquire(name, cfg, sessionId, toolReg,
   * promptReg)` for each non-disabled server. Pool internally:
   *   - Returns the existing PoolEntry if same fingerprint already
   *     spawned for this workspace (other sessions sharing it)
   *   - Spawns a new entry otherwise (deduped via spawnInFlight)
   *   - For SDK MCP / non-pooled HTTP: routes to
   *     `createUnpooledConnection` (per-session McpClient with the
   *     supplied session registries)
   *   - On attach: synchronously applies tool/prompt snapshots into
   *     the supplied session registries via `SessionMcpView`
   *
   * Per-session reconnect / health monitoring / budget enforcement
   * lives inside the pool, NOT in this manager — `this.reservedSlots`
   * / `this.healthCheckTimers` etc. stay empty in pool mode (they're
   * still allocated for legacy mode coexistence).
   *
   * Pre-pool path's `await this.stop()` releases EVERYTHING; here we
   * only need to drop the manager's own pool refs because cross-
   * session pool entries still belong to the pool.
   *
   * 日本語
   * プールモードの発見。設定済みのサーバーを走査し、無効化されていない各サーバーについて
   * `pool.acquire(name, cfg, sessionId, toolReg, promptReg)` を呼ぶ。プール内部では:
   *   - 同じフィンガープリントでこのワークスペース向けに起動済み（他セッションと共有）なら既存の PoolEntry を返す
   *   - そうでなければ新しいエントリを起動する（spawnInFlight で重複排除）
   *   - SDK MCP / プール対象外の HTTP は `createUnpooledConnection`（渡されたセッションのレジストリを使う
   *     セッションごとの McpClient）へ回す
   *   - アタッチ時: `SessionMcpView` を通じて、ツール/プロンプトのスナップショットを渡されたセッションの
   *     レジストリへ同期的に適用する
   *
   * セッションごとの再接続 / ヘルスモニタ / 予算強制はこのマネージャーではなくプール内にある —
   * プールモードでは `this.reservedSlots` / `this.healthCheckTimers` などは空のまま（旧モードと共存するため
   * 確保だけはされている）。
   *
   * プール以前の経路の `await this.stop()` はすべてを解放するが、ここではマネージャー自身のプール参照を
   * 落とすだけでよい。セッション横断のプールエントリは引き続きプールに属するため。
   */
  private discoverAllMcpToolsViaPool(cliConfig: Config): Promise<void> {
    // Re-entrancy guard : if a pass is in flight, return the
    // same promise so the caller awaits the in-flight resolution
    // instead of triggering a parallel pass that races on
    // `pooledConnections`. Cleanup runs in `.finally` so the next
    // call (after this pass completes) starts fresh.
    // 再入防止ガード: パスが進行中なら同じ Promise を返し、呼び出し側は `pooledConnections` 上で競合する
    // 並行パスを起こさずに進行中の解決を待つ。後始末は `.finally` で行うので、このパス完了後の次の呼び出しは
    // 新規に始まる。
    if (this.discoveryInFlight) return this.discoveryInFlight;
    this.discoveryInFlight = this.runDiscoverAllMcpToolsViaPool(
      cliConfig,
    ).finally(() => {
      this.discoveryInFlight = undefined;
    });
    return this.discoveryInFlight;
  }

  private async runDiscoverAllMcpToolsViaPool(
    cliConfig: Config,
  ): Promise<void> {
    if (!this.pool) return; // unreachable; caller already gates （到達不能。呼び出し側で既に判定済み）
    // reset the
    // shutdown-timeout flag at the START of every discovery pass. The
    // flag is sticky — it persists across `stop()` calls until
    // explicitly reset. Without this reset, a manager that survived
    // one timed-out shutdown (e.g., a slow MCP server during SIGTERM
    // exceeding the 5s grace cap) would then enter every subsequent
    // discovery pass with the guard already true, silently calling
    // `conn.release()` and skipping `pooledConnections.set(...)` for
    // every server — the manager would appear to discover servers but
    // none would be reachable for subsequent tool calls. A fresh
    // discovery pass means we're past any prior shutdown phase.
    //
    // 日本語
    // 発見パスの開始のたびに終了タイムアウトのフラグをリセットする。このフラグは粘着的（sticky）で、明示的に
    // リセットされるまで `stop()` 呼び出しをまたいで残る。リセットしないと、一度タイムアウトした終了処理
    // （例: SIGTERM 中の遅い MCP サーバーが 5 秒の猶予上限を超えた）を生き延びたマネージャーは、以降すべての
    // 発見パスにガードが true のまま入り、全サーバーについて黙って `conn.release()` を呼び
    // `pooledConnections.set(...)` を飛ばしてしまう — サーバーを発見したように見えて、後のツール呼び出しでは
    // どれにも到達できない。新しい発見パスが始まったということは、以前の終了フェーズはもう過ぎている。
    this.stopTimedOut = false;
    this.discoveryState = MCPDiscoveryState.IN_PROGRESS;
    // also write the
    // module-global `mcpDiscoveryState`. Pre-fix the pool path only
    // updated `this.discoveryState` (manager-local) — `GET /workspace/mcp`
    // and the MCP preflight cell read the GLOBAL via
    // `getMCPDiscoveryState()` and reported `not_started` for a
    // workspace whose pool discovery was running or already
    // complete. Snapshot now reflects reality regardless of which
    // discovery path (legacy per-session or pool) is active.
    // モジュールグローバルの `mcpDiscoveryState` にも書き込む。修正前のプール経路は（マネージャーローカルの）
    // `this.discoveryState` しか更新しておらず、`GET /workspace/mcp` と MCP のプリフライトセルは
    // `getMCPDiscoveryState()` 経由でグローバルを読むため、プールの発見が実行中または完了済みのワークスペースに
    // ついて `not_started` と報告していた。今はどちらの発見経路（旧来のセッションごと / プール）が有効でも
    // スナップショットが実態を反映する。
    setMCPDiscoveryState(MCPDiscoveryState.IN_PROGRESS);
    // bracket the pass with the pool's budget
    // bulk-pass scope so per-server BudgetExhaustedError refusals
    // accumulate into ONE coalesced `refused_batch` event at end of
    // pass — matches per-pass contract for the snapshot
    // route AND the typed push event consumers depend on.
    // パスをプールの予算の一括パススコープで囲み、サーバーごとの BudgetExhaustedError による拒否がパス終了時に
    // 1 つの `refused_batch` イベントにまとまるようにする — スナップショットのルートと、利用側が依存する型付き
    // プッシュイベントの両方の「パスごと」の契約に合わせる。
    const poolBudget = this.pool.getBudget();
    poolBudget?.beginBulkPass();
    try {
      const sessionId = this.cliConfig.getSessionId();
      const promptRegistry = this.cliConfig.getPromptRegistry();
      const resourceRegistry = this.cliConfig.getResourceRegistry();
      const servers = this.getEffectiveMcpServers();
      // diff against the
      // current `pooledConnections` instead of releasing all then
      // re-acquiring everything. Pre-fix every incremental discovery
      // pass (the default progressive-mode boot path also routes
      // through here) was: `release-all` → `view.teardown` →
      // `removeMcpToolsByServer` for every server, then
      // `pool.acquire` → `view.applyTools` re-registers everything.
      // That left a brief window with zero MCP tools registered AND
      // bounced every pool entry's drain timer for no reason. Now:
      //   1. Build the desired (name, fingerprint) set from current
      //      transport config (skip disabled, skip SDK MCP).
      //   2. Release stale pooled connections (server removed,
      //      disabled, or fingerprint changed) — survivors stay
      //      attached, no tool registry churn.
      //   3. Refresh surviving session views, and acquire only desired
      //      connections we don't already hold by transport identity.
      // SDK MCP servers always re-run via legacy
      // `discoverMcpToolsForServer` (idempotent on re-call; the
      // legacy path's `discoverMcpToolsForServer` purges existing
      // entries before rediscovery).
      //
      // 日本語
      // すべてを解放して再取得する代わりに、現在の `pooledConnections` との差分を取る。修正前は incremental な
      // 発見パスのたびに（既定のプログレッシブ起動経路もここを通る）、`release-all` → `view.teardown` → 全サーバー
      // について `removeMcpToolsByServer`、その後 `pool.acquire` → `view.applyTools` ですべてを再登録していた。
      // そのため MCP ツールが 1 つも登録されていない短い時間が生じ、全プールエントリの drain タイマーも理由なく
      // 振り回されていた。現在は:
      //   1. 現在のトランスポート設定から望ましい (name, fingerprint) 集合を作る（無効化と SDK MCP は除く）。
      //   2. 古くなったプール接続（サーバー削除、無効化、フィンガープリント変更）を解放する — 残るものは
      //      アタッチされたままで、ツールレジストリの入れ替えは起きない。
      //   3. 残ったセッションビューを更新し、トランスポート同一性でまだ保持していない望ましい接続だけを取得する。
      // SDK MCP サーバーは常に旧来の `discoverMcpToolsForServer` で再実行する（再呼び出しに対して冪等。旧経路の
      // `discoverMcpToolsForServer` は再発見前に既存エントリを削除する）。
      const desiredIds = new Map<string, ConnectionId>();
      for (const [name, config] of Object.entries(servers)) {
        if (cliConfig.isMcpServerDisabled(name)) continue;
        // Trust boundary (#4615): a gated `.mcp.json`/workspace server pending
        // user approval must not be "desired" — otherwise the release loop
        // below would keep (or a hot-reload would acquire) a pool connection
        // before the user approves. The legacy path already skips pending; the
        // pool path must match. Optional-chain is defensive for the daemon
        // surface where `isMcpServerPendingApproval` may be absent.
        // 信頼境界（#4615）: ユーザー承認待ちのゲート対象 `.mcp.json`/ワークスペースのサーバーを「望ましい」と
        // してはならない — さもないと下の解放ループが（あるいはホットリロードが）ユーザーの承認前にプール接続を
        // 保持（取得）してしまう。旧経路は既に承認待ちをスキップしており、プール経路もそれに合わせる。
        // オプショナルチェーンは `isMcpServerPendingApproval` が存在しないかもしれないデーモン側への防御。
        if (cliConfig.isMcpServerPendingApproval?.(name)) continue;
        if (isSdkMcpServerConfig(config)) continue;
        desiredIds.set(name, connectionIdOf(name, config));
      }
      // Release connections that are stale (no longer wanted, or
      // wanted but with a different fingerprint).
      // 古くなった接続（もう不要、または必要だがフィンガープリントが異なる）を解放する。
      for (const [name, conn] of [...this.pooledConnections]) {
        const desired = desiredIds.get(name);
        if (desired === undefined || desired !== conn.transportId) {
          try {
            conn.release();
          } catch (err) {
            debugLogger.debug(
              `Pool release error (ignored): ${getErrorMessage(err)}`,
            );
          }
          this.pooledConnections.delete(name);
        }
      }
      const acquirePromises = Object.entries(servers).map(
        async ([name, config]) => {
          if (cliConfig.isMcpServerDisabled(name)) {
            debugLogger.debug(
              `Skipping disabled MCP server (pool mode): ${name}`,
            );
            return;
          }
          // Trust boundary (#4615): never acquire a connection / spawn a
          // process for a gated server still pending approval. Mirrors the
          // legacy single-session path and the `desiredIds` filter above.
          // 信頼境界（#4615）: 承認待ちのゲート対象サーバーについては、決して接続を取得 / プロセスを起動しない。
          // 旧来の単一セッション経路と上の `desiredIds` フィルターに対応する。
          if (cliConfig.isMcpServerPendingApproval?.(name)) {
            debugLogger.debug(
              `Skipping pending-approval MCP server (pool mode): ${name}`,
            );
            return;
          }
          // SDK MCP servers MUST
          // stay on the legacy McpClientManager path because their
          // `sendSdkMcpMessage` callback is bound per-session in this
          // manager's ctor, but the workspace-shared pool was
          // constructed in `QwenAgent` ctor without it. Routing SDK
          // MCP through `pool.acquire` would yield an McpClient with
          // `sendSdkMcpMessage: undefined`, breaking SDK MCP server
          // tool calls. The legacy path below preserves the
          // per-session callback wiring and SDK servers continue to
          // work bit-for-bit identically to the legacy daemon mode.
          //
          // 日本語
          // SDK MCP サーバーは旧来の McpClientManager 経路に留めなければならない。その `sendSdkMcpMessage`
          // コールバックはこのマネージャーのコンストラクタでセッションごとに束縛されるが、ワークスペース共有の
          // プールは `QwenAgent` のコンストラクタでそれなしに構築されているため。SDK MCP を `pool.acquire` に
          // 通すと `sendSdkMcpMessage: undefined` の McpClient ができ、SDK MCP サーバーのツール呼び出しが壊れる。
          // 下の旧経路はセッションごとのコールバック配線を保ち、SDK サーバーは旧デーモンモードと完全に同じに動く。
          if (isSdkMcpServerConfig(config)) {
            await this.discoverMcpToolsForServer(name, cliConfig);
            return;
          }
          // A surviving transport still needs its per-session metadata
          // refreshed. `updateConfig` canonicalizes equivalent filters and
          // becomes a no-op when nothing semantically changed, avoiding both
          // transport and registry churn.
          // 生き残ったトランスポートも、セッションごとのメタデータは更新が必要。`updateConfig` は等価なフィルターを
          // 正規化し、意味的に何も変わっていなければ何もしないので、トランスポートとレジストリの入れ替えを避けられる。
          const existingConnection = this.pooledConnections.get(name);
          if (existingConnection) {
            try {
              existingConnection.updateConfig(config);
            } catch (err) {
              // Settings reconciliation is a bulk pass: one session-view
              // refresh must not prevent sibling servers from refreshing or
              // connecting. Runtime add/replace keeps its stricter error
              // propagation because that operation has a single caller-owned
              // outcome.
              // 設定の調整は一括パス: 1 つのセッションビュー更新の失敗が、兄弟サーバーの更新や接続を妨げては
              // ならない。実行時の追加/置換は、結果を呼び出し側が単独で所有する操作なので、より厳格なエラー
              // 伝播を維持している。
              debugLogger.error(
                `Pool metadata refresh failed for ${name}: ${getErrorMessage(err)}`,
              );
            }
            return;
          }
          try {
            const conn = await this.pool!.acquire(
              name,
              config,
              sessionId,
              this.toolRegistry,
              promptRegistry,
              resourceRegistry,
            );
            //
            // subscribe to entry-level events so a `'failed'` event
            // (entry's restart hit reconnect-budget exhaustion →
            // terminal failure → entry removed from `pool.entries`)
            // evicts our stale handle.
            //
            // Keep a NAMED listener and unregister it on
            // 'failed' BEFORE deleting from `pooledConnections`. Pre-
            // fix the anonymous arrow stayed attached to the entry's
            // EventEmitter even after we deleted from
            // `pooledConnections` — the listener's closure pinned
            // `this` (manager) and `conn` (PooledConnection wrapper),
            // making cleanup depend on whole-object GC. With named +
            // self-unregister, the listener detaches as soon as the
            // 'failed' event fires.
            //
            // Idempotent — a second 'failed' event on the same id
            // is a no-op via `get(name) === conn` guard;
            // `releaseAllPooledConnections` / `stop` also call
            // `conn.release()` independently.
            //
            // 日本語
            // エントリ単位のイベントを購読し、`'failed'` イベント（エントリの再起動が再接続予算を使い切った →
            // 終端的な失敗 → エントリが `pool.entries` から削除された）で古いハンドルを追い出す。
            //
            // 名前付きのリスナーを保持し、`pooledConnections` から削除する前に 'failed' 時に登録解除する。修正前は
            // 無名アロー関数が `pooledConnections` から削除した後もエントリの EventEmitter に付いたままで、
            // リスナーのクロージャが `this`（マネージャー）と `conn`（PooledConnection ラッパー）を捕捉し続け、
            // 後始末がオブジェクト全体の GC 頼みになっていた。名前付き + 自己登録解除にすれば、'failed' イベントが
            // 発火した時点でリスナーが外れる。
            //
            // 冪等 — 同じ id への 2 回目の 'failed' イベントは `get(name) === conn` ガードにより何もしない。
            // `releaseAllPooledConnections` / `stop` も独立に `conn.release()` を呼ぶ。
            const onFailed = (e: import('./mcp-pool-events.js').PoolEvent) => {
              if (e.kind !== 'failed') return;
              if (this.pooledConnections.get(name) === conn) {
                this.pooledConnections.delete(name);
              }
              conn.off('event', onFailed);
            };
            conn.on('event', onFailed);
            // skip
            // the set if shutdown already passed its 5s grace cap and
            // released pool connections. A late-resolving pool.acquire
            // (whose own 30s stdio timeout exceeds the shutdown cap)
            // would otherwise repopulate `pooledConnections` AFTER
            // `releaseAllPooledConnections` cleared it — orphan entry
            // (refcount never reaches 0, drain timer never fires).
            // Release the just-acquired connection so the pool's
            // refcount drops back to where it would have been if the
            // acquire had been refused.
            //
            // 日本語
            // 終了処理が既に 5 秒の猶予上限を過ぎてプール接続を解放していたら set を飛ばす。遅れて解決した
            // pool.acquire（自身の stdio タイムアウト 30 秒は終了上限を超える）が、`releaseAllPooledConnections` が
            // クリアした後に `pooledConnections` を再登録してしまうと孤立エントリになる（参照数が 0 にならず
            // drain タイマーも発火しない）。取得したばかりの接続を解放し、プールの参照数を、取得が拒否された
            // 場合と同じ値に戻す。
            if (this.stopTimedOut) {
              try {
                conn.release();
              } catch {
                /* best effort — shutdown in progress （ベストエフォート — 終了処理中） */
              }
              return;
            }
            this.pooledConnections.set(name, conn);
          } catch (err) {
            // Pool acquire failure for one server is non-fatal for
            // siblings (matches the legacy `discoverMcpToolsForServer`
            // catch behavior). Operator visibility through standard
            // error logger; status snapshot reflects reality via the
            // global `serverStatuses` Map (pool's
            // `aggregateStatusByName` keeps it consistent).
            //
            // `BudgetExhaustedError` from the
            // pool's pre-spawn budget gate is not a "failure" — the
            // refusal was deliberate, already recorded by the pool's
            // `recordRefusal`, and will surface as a `refused_batch`
            // event at end of pass. Log at debug to avoid flooding
            // operators with one error per refused server.
            //
            // 日本語
            // 1 つのサーバーのプール取得失敗は兄弟サーバーにとって致命的ではない（旧来の
            // `discoverMcpToolsForServer` の catch の振る舞いと同じ）。運用者には標準のエラーロガーで見せ、状態の
            // スナップショットはグローバルな `serverStatuses` マップ経由で実態を反映する（プールの
            // `aggregateStatusByName` が整合性を保つ）。
            //
            // プールの起動前予算ゲートからの `BudgetExhaustedError` は「失敗」ではない — 拒否は意図的で、プールの
            // `recordRefusal` で既に記録済みであり、パス終了時に `refused_batch` イベントとして現れる。拒否された
            // サーバーごとにエラーを出して運用者を溢れさせないよう debug レベルでログを出す。
            if (err instanceof BudgetExhaustedError) {
              debugLogger.debug(
                `Pool refused acquire for ${name} (budget exhausted, ` +
                  `budget=${err.budget}, reservedCount=${err.reservedCount})`,
              );
            } else {
              // The shared pool is injected by the ACP daemon, where opening
              // a local browser is invalid. Record the OAuth requirement so a
              // mediated client can authenticate, but do not auto-retry here.
              // 共有プールは ACP デーモンが注入するもので、そこではローカルのブラウザを開くことはできない。
              // 仲介するクライアントが認証できるよう OAuth が必要であることを記録するが、ここで自動再試行はしない。
              await probeMcpServerForOAuth(name, config);
              debugLogger.error(
                `Pool acquire failed for ${name}: ${getErrorMessage(err)}`,
              );
            }
          }
        },
      );
      await Promise.all(acquirePromises);
    } finally {
      poolBudget?.endBulkPass();
      this.discoveryState = MCPDiscoveryState.COMPLETED;
      // Same global update as the IN_PROGRESS write
      // above; preflight cell + snapshot route both read the global.
      // 上の IN_PROGRESS 書き込みと同じグローバル更新。プリフライトセルとスナップショットのルートは
      // どちらもグローバルを読む。
      setMCPDiscoveryState(MCPDiscoveryState.COMPLETED);
      this.eventEmitter?.emit('mcp-client-update', this.clients);
    }
    // Same settled-registry report as the per-session bulk pass (#12435).
    // セッションごとの一括パスと同じく、レジストリ確定後に報告する（#12435）。
    warnOnUnmatchedEagerToolEntries(cliConfig);
    warnOnUnmatchedDisabledToolEntries(cliConfig);
  }

  // 【補足】このマネージャーが保持する全プール参照を解放する（エラーは無視）。参照数 0 のエントリは
  // プール側の drain タイマーで後に閉じられる。
  private releaseAllPooledConnections(): void {
    for (const conn of this.pooledConnections.values()) {
      try {
        conn.release();
      } catch (err) {
        debugLogger.debug(
          `Pool release error (ignored): ${getErrorMessage(err)}`,
        );
      }
    }
    this.pooledConnections.clear();
  }

  /**
   * Stops all running local MCP servers and closes all client connections.
   * This is the cleanup method to be called on application exit.
   *
   * 日本語
   * 実行中のローカル MCP サーバーをすべて停止し、すべてのクライアント接続を閉じる。
   * アプリケーション終了時に呼ぶ後始末メソッド。
   * 【補足】discoverAllMcpTools()（非プール）の冒頭でも呼ばれ、全接続をリセットしてから再発見する。
   */
  async stop(): Promise<void> {
    // Stop all health checks first
    // まずすべてのヘルスチェックを止める
    this.stopAllHealthChecks();

    // drain
    // the in-flight pool discovery pass BEFORE releasing pool refs.
    // Pre-fix `stop()` called `releaseAllPooledConnections()` while a
    // pool-mode `discoverAllMcpToolsViaPool` was still mid-flight (e.g.
    // progressive discovery running during shutdown). The in-flight
    // pass would subsequently call `pool.acquire(...)` and attach a
    // fresh entry to `pooledConnections` AFTER the release loop had
    // already cleared the Map — leaking pool refs that no caller now
    // tracks.
    //
    // Hardening over plain `await`:
    //   1. Outer 5s deadline via `Promise.race` — a single hung MCP
    //      server should not block daemon SIGTERM indefinitely;
    //      individual acquires are bounded by `runWithTimeout`
    //      (stdio default 30s, remote 5s), but the aggregate
    //      `discoveryInFlight` promise has no inherent cap. Matches
    //      the pool's own `drainAll` shutdown-bounded contract.
    //   2. Debug log on entry + on rejection — pre-fix the empty catch
    //      silently swallowed rejections; an MCP-discovery hang during
    //      shutdown left zero log trail. Now operators tailing
    //      `--debug` see what `stop()` waited on AND whether the wait
    //      ended via resolution / rejection / timeout.
    //   3. Timer `unref()` so the grace timer doesn't hold the event
    //      loop open if discovery actually resolves first.
    //
    // 日本語
    // プール参照を解放する前に、進行中のプール発見パスの完了を待つ。修正前の `stop()` は、プールモードの
    // `discoverAllMcpToolsViaPool` がまだ進行中（例: 終了中に走るプログレッシブ発見）の間に
    // `releaseAllPooledConnections()` を呼んでいた。進行中のパスはその後 `pool.acquire(...)` を呼び、解放ループが
    // 既にマップをクリアした後に新しいエントリを `pooledConnections` に追加する — 誰も追跡しないプール参照が
    // リークしていた。
    //
    // 単純な `await` に対する強化:
    //   1. `Promise.race` による外側の 5 秒の期限 — ハングした MCP サーバー 1 つがデーモンの SIGTERM を無期限に
    //      止めるべきではない。個々の acquire は `runWithTimeout`（stdio 既定 30 秒、リモート 5 秒）で上限が
    //      あるが、集約した `discoveryInFlight` Promise には本質的な上限がない。プール自身の `drainAll` の
    //      「終了時は上限付き」という契約に合わせている。
    //   2. 入口と拒否時の debug ログ — 修正前は空の catch が拒否を黙って握りつぶし、終了時の MCP 発見のハングが
    //      ログに何も残さなかった。今は `--debug` を追う運用者が、`stop()` が何を待ったか、待ちが解決 / 拒否 /
    //      タイムアウトのどれで終わったかを確認できる。
    //   3. タイマーを `unref()` し、発見が先に解決した場合に猶予タイマーがイベントループを生かし続けないようにする。
    if (this.discoveryInFlight) {
      debugLogger.debug(
        'stop(): awaiting in-flight pool discovery to drain (5s cap)',
      );
      const SHUTDOWN_DISCOVERY_GRACE_MS = 5_000;
      // clear the
      // grace timer in `finally` so its callback doesn't fire after
      // discovery settles cleanly. Without this, every clean shutdown
      // logs the false-positive "did not settle within 5s grace"
      // debug line 5s later (whenever the event loop happens to still
      // be alive). `t.unref()` only prevents the timer from holding
      // the loop open — it does NOT prevent the callback from
      // executing if other refs keep the loop alive.
      // 猶予タイマーを `finally` でクリアし、発見が綺麗に決着した後にコールバックが発火しないようにする。
      // これがないと、正常な終了のたびに 5 秒後（その時点でイベントループがまだ生きていれば）誤検知の
      // 「did not settle within 5s grace」debug 行が出てしまう。`t.unref()` はタイマーがループを生かし続けるのを
      // 防ぐだけで、他の参照がループを生かしていればコールバックの実行自体は防がない。
      // 【補足】`ReturnType<typeof setTimeout>` は setTimeout の戻り値型を取り出す書き方（Node と
      // ブラウザで型が異なるのを吸収する）。
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      // The `stopTimedOut` flag is set synchronously inside
      // the grace-timer callback below — i.e. the instant the timer
      // fires (when `Promise.race` resolves via the timeout branch)
      // and BEFORE `stop()` proceeds to `releaseAllPooledConnections`.
      // Any in-flight `pool.acquire` callback that resolves between
      // the grace timeout firing and the release loop running sees
      // the gate at line ~1572 and skips the `pooledConnections.set`,
      // preventing the orphan-entry bug described below. Previously the
      // comment said "set BEFORE the race" which misled readers into
      // expecting a synchronous pre-set; the line citation `~1539`
      // was also stale (the consumer guard is at ~1572).
      // Pre-fix: a slow `pool.acquire` (stdio default 30s timeout)
      // that resolved at 8s did `pooledConnections.set` AFTER the
      // release loop had cleared the Map — orphan entry in the pool.
      //
      // 日本語
      // `stopTimedOut` フラグは下の猶予タイマーのコールバック内で同期的に設定される — つまりタイマーが発火した
      // 瞬間（`Promise.race` がタイムアウト側で解決するとき）で、`stop()` が `releaseAllPooledConnections` に
      // 進む前である。猶予タイムアウトの発火から解放ループの実行までの間に解決した進行中の `pool.acquire`
      // コールバックは、line ~1572 のゲートを見て `pooledConnections.set` を飛ばし、下記の孤立エントリのバグを
      // 防ぐ。以前のコメントは「race の前に設定する」と書いており、同期的な事前設定を期待させる誤解を招いていた。
      // 行番号の引用 `~1539` も古かった（利用側のガードは ~1572）。
      // 修正前: 遅い `pool.acquire`（stdio 既定 30 秒のタイムアウト）が 8 秒で解決すると、解放ループがマップを
      // クリアした後に `pooledConnections.set` を行い、プールに孤立エントリが残っていた。
      // 【注意: 実装との差異】コメント中の行番号（line ~1572 など）はファイルの変更で既にずれている。
      // 実際のガードは runDiscoverAllMcpToolsViaPool() 内の `if (this.stopTimedOut)` の箇所。
      try {
        await Promise.race([
          this.discoveryInFlight,
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(() => {
              this.stopTimedOut = true;
              debugLogger.debug(
                'stop(): in-flight discovery did not settle within 5s grace; proceeding',
              );
              resolve();
            }, SHUTDOWN_DISCOVERY_GRACE_MS);
            graceTimer.unref?.();
          }),
        ]);
      } catch (err) {
        debugLogger.debug(
          `stop(): in-flight discovery rejected (proceeding): ${getErrorMessage(
            err,
          )}`,
        );
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
      }
    }

    // release all pool refs this manager holds.
    // Pool's drain timer kicks in for entries that hit refs=0; other
    // sessions still referencing the same entry keep it alive.
    // このマネージャーが保持する全プール参照を解放する。参照数 0 になったエントリにはプールの drain タイマーが
    // 動き、同じエントリを参照している他のセッションがあればそれは生き続ける。
    this.releaseAllPooledConnections();

    const disconnectionPromises = Array.from(this.clients.entries()).map(
      async ([name, client]) => {
        try {
          client.clearOAuthState?.();
          await client.disconnect();
        } catch (error) {
          debugLogger.error(
            `Error stopping client '${name}': ${getErrorMessage(error)}`,
          );
        }
      },
    );

    await Promise.all(disconnectionPromises);
    this.clients.clear();
    this.connectedConfigKeys.clear();
    this.consecutiveFailures.clear();
    this.isReconnecting.clear();
    this.serverDiscoveryPromises.clear();
    // clean shutdown releases ALL budget slots. A subsequent
    // `discoverAllMcpTools*` (e.g. the `discoverAllMcpTools` call in
    // its own body line 90, which awaits `this.stop()` first) starts
    // from an empty reservation set.
    // 正常な終了ではすべての予算スロットを解放する。後続の `discoverAllMcpTools*`（例: 自身の本体で先に
    // `this.stop()` を await する `discoverAllMcpTools` 呼び出し）は空の予約集合から始まる。
    // 【注意: 実装との差異】コメント中の「line 90」は古い行番号で、現在の discoverAllMcpTools() 内の
    // `await this.stop()` を指している。
    this.reservedSlots.clear();
    this.freshReservations.clear();
    this.lastRefusedServerNames = [];
    // post-`stop` the manager is fresh — clear refusal
    // transport sidecar, drain the unsent-refusal queue, and re-arm
    // the warning state machine so the next discovery pass that
    // crosses 75% fires anew.
    // `stop` 後のマネージャーは新品同様 — 拒否のトランスポート付属情報をクリアし、未送出の拒否キューを空にし、
    // 警告の状態機械を再武装して、次に 75% を越えた発見パスで改めて発火するようにする。
    this.lastRefusedTransports.clear();
    this.pendingRefusalNames.clear();
    this.warnArmed = true;
  }

  /**
   * Disconnects a specific MCP server.
   * @param serverName The name of the server to disconnect.（切断するサーバーの名前）
   *
   * 日本語
   * 特定の MCP サーバーを切断する。
   */
  async disconnectServer(serverName: string): Promise<void> {
    // Stop health check for this server
    // このサーバーのヘルスチェックを止める
    this.stopHealthCheck(serverName);

    // release this server's pool reference if
    // we acquired one. Pool starts drain timer at refs=0; entry will
    // be force-closed unless another session re-acquires.
    // このサーバーのプール参照を取得していれば解放する。参照数 0 でプールは drain タイマーを開始し、他の
    // セッションが再取得しない限りエントリは強制的に閉じられる。
    const pooled = this.pooledConnections.get(serverName);
    if (pooled) {
      pooled.release();
      this.pooledConnections.delete(serverName);
    }

    const client = this.clients.get(serverName);
    if (client) {
      try {
        client.clearOAuthState?.();
        await client.disconnect();
      } catch (error) {
        debugLogger.error(
          `Error disconnecting client '${serverName}': ${getErrorMessage(error)}`,
        );
      } finally {
        this.clients.delete(serverName);
        this.connectedConfigKeys.delete(serverName);
        this.consecutiveFailures.delete(serverName);
        this.isReconnecting.delete(serverName);
        this.serverDiscoveryPromises.delete(serverName);
        this.eventEmitter?.emit('mcp-client-update', this.clients);
      }
    }
    // explicit operator-driven disconnect releases the budget
    // slot AND drops the entry from the per-pass refusal log. Outside
    // the `if (client)` guard because a budget-refused server has NO
    // `McpClient` instance — but operator intent ("stop tracking this
    // server") still demands the records be cleared so a subsequent
    // snapshot doesn't keep tagging it as `budget_exhausted`. The
    // internal reconnect path (`discoverMcpToolsForServerInternal`)
    // calls `existingClient.disconnect()` directly, NOT this public
    // method, so reconnect still doesn't release the slot.
    // 運用者による明示的な切断は、予算スロットを解放し、パスごとの拒否ログからもエントリを除く。予算で拒否された
    // サーバーには `McpClient` インスタンスが無いので `if (client)` ガードの外に置くが、運用者の意図（「この
    // サーバーの追跡をやめる」）からは、後のスナップショットがそれを `budget_exhausted` と表示し続けないよう記録を
    // 消す必要がある。内部の再接続経路（`discoverMcpToolsForServerInternal`）はこの公開メソッドではなく
    // `existingClient.disconnect()` を直接呼ぶので、再接続ではスロットは解放されない。
    this.releaseSlotName(serverName);
    this.dropRefusalEntry(serverName);
  }

  getDiscoveryState(): MCPDiscoveryState {
    return this.discoveryState;
  }

  // 【補足】各サーバーが initialize 時に返した instructions（モデル向けの利用説明）を集める。
  // ToolRegistry.getMcpServerInstructions() 経由で packages/core/src/core/client.ts の
  // queueMcpServerInstructionsReminder() や core/environmentContext.ts の
  // buildMcpServerInstructionsReminder() に渡り、モデル向けのリマインダーになる。
  getServerInstructions(): Map<string, string> {
    const instructions = new Map<string, string>();
    for (const [serverName, client] of this.clients) {
      const serverInstructions = client.getInstructions();
      if (serverInstructions) {
        instructions.set(serverName, serverInstructions);
      }
    }
    return instructions;
  }

  /**
   * Gets the health monitoring configuration
   *
   * 日本語
   * ヘルスモニタリングの設定を取得する（内部状態を守るためコピーを返す）。
   */
  getHealthConfig(): MCPHealthMonitorConfig {
    return { ...this.healthConfig };
  }

  /**
   * Updates the health monitoring configuration
   *
   * 日本語
   * ヘルスモニタリングの設定を更新する（部分指定を既存設定にマージする）。
   */
  updateHealthConfig(config: Partial<MCPHealthMonitorConfig>): void {
    this.healthConfig = { ...this.healthConfig, ...config };
    // Restart health checks with new configuration
    // 新しい設定でヘルスチェックを再始動する
    this.stopAllHealthChecks();
    if (this.healthConfig.autoReconnect) {
      this.startAllHealthChecks();
    }
  }

  /**
   * Starts health monitoring for a specific server
   *
   * 日本語
   * 特定のサーバーのヘルスモニタリングを開始する。
   * 【補足】setInterval で checkIntervalMs ごとに performHealthCheck() を呼ぶ。
   */
  private startHealthCheck(serverName: string): void {
    if (!this.healthConfig.autoReconnect) {
      return;
    }

    // Don't arm a health-check timer for a server that no longer has a
    // tracked client. The discovery-timeout handler deletes the client
    // before the discovery `finally` block runs `startHealthCheck`, and
    // without this guard we'd create a timer that fires every
    // checkIntervalMs and ultimately reconnects an intentionally
    // timed-out server (bypassing `runWithDiscoveryTimeout`).
    // 追跡中のクライアントがもう無いサーバーにはヘルスチェックのタイマーを仕掛けない。発見タイムアウトの
    // ハンドラーは、発見の `finally` ブロックが `startHealthCheck` を実行する前にクライアントを削除する。この
    // ガードがないと、checkIntervalMs ごとに発火するタイマーが作られ、意図的にタイムアウトさせたサーバーを最終的に
    // 再接続してしまう（`runWithDiscoveryTimeout` を迂回して）。
    if (!this.clients.has(serverName)) {
      return;
    }

    // Clear existing timer if any
    // 既存のタイマーがあればクリアする
    this.stopHealthCheck(serverName);

    const timer = setInterval(async () => {
      await this.performHealthCheck(serverName);
    }, this.healthConfig.checkIntervalMs);
    // Health monitoring is background bookkeeping — it must never hold the
    // event loop open. Short-lived consumers (`qwen mcp reconnect`, other
    // one-shot Config users) call `config.shutdown()` while an incremental
    // discovery pass is still in flight; that pass's `finally` block then
    // re-arms health checks AFTER `stop()` already cleared them, and a
    // ref'd interval left the process hanging forever (issue #9944). Long-
    // running sessions keep their own loop refs (TTY / server sockets), so
    // unref'ing the monitor does not shorten its life where it matters.
    // ヘルスモニタリングは裏方の管理作業であり、決してイベントループを生かし続けてはならない。短命な利用者
    // （`qwen mcp reconnect` などの単発の Config 利用者）は、incremental な発見パスがまだ進行中のうちに
    // `config.shutdown()` を呼ぶ。そのパスの `finally` ブロックは `stop()` がヘルスチェックをクリアした後に再び
    // 仕掛け、参照付き（ref）のインターバルがプロセスを永久にハングさせていた（issue #9944）。長時間動くセッションは
    // 自前のループ参照（TTY / サーバーソケット）を持つので、モニタを unref しても重要な場面で寿命は縮まない。
    timer.unref?.();

    this.healthCheckTimers.set(serverName, timer);
  }

  /**
   * Stops health monitoring for a specific server
   *
   * 日本語
   * 特定のサーバーのヘルスモニタリングを停止する。
   */
  private stopHealthCheck(serverName: string): void {
    const timer = this.healthCheckTimers.get(serverName);
    if (timer) {
      clearInterval(timer);
      this.healthCheckTimers.delete(serverName);
    }
  }

  /**
   * Stops all health checks
   *
   * 日本語
   * すべてのヘルスチェックを停止する。
   */
  private stopAllHealthChecks(): void {
    for (const [, timer] of this.healthCheckTimers.entries()) {
      clearInterval(timer);
    }
    this.healthCheckTimers.clear();
  }

  /**
   * Starts health checks for all connected servers
   *
   * 日本語
   * 接続中のすべてのサーバーについてヘルスチェックを開始する。
   */
  private startAllHealthChecks(): void {
    for (const serverName of this.clients.keys()) {
      this.startHealthCheck(serverName);
    }
  }

  /**
   * Performs a health check on a specific server
   *
   * 日本語
   * 特定のサーバーのヘルスチェックを行う。
   * 【補足】状態が CONNECTED でなければ連続失敗数を増やし、しきい値に達したら reconnectServer() を起動する。
   * CONNECTED なら失敗数を 0 にリセットする（ping 等の能動的な疎通確認はせず、クライアントの状態だけを見る）。
   */
  private async performHealthCheck(serverName: string): Promise<void> {
    const client = this.clients.get(serverName);
    if (!client) {
      return;
    }

    // Skip if already reconnecting
    // 既に再接続中ならスキップする
    if (this.isReconnecting.get(serverName)) {
      return;
    }

    try {
      // Check if client is connected by getting its status
      // 状態を取得してクライアントが接続中か確認する
      const status = client.getStatus();

      if (status !== MCPServerStatus.CONNECTED) {
        // Connection is not healthy
        // 接続が健全でない
        const failures = (this.consecutiveFailures.get(serverName) || 0) + 1;
        this.consecutiveFailures.set(serverName, failures);

        debugLogger.warn(
          `Health check failed for server '${serverName}' (${failures}/${this.healthConfig.maxConsecutiveFailures})`,
        );

        if (failures >= this.healthConfig.maxConsecutiveFailures) {
          // Trigger reconnection
          // 再接続を開始する
          await this.reconnectServer(serverName);
        }
      } else {
        // Connection is healthy, reset failure count
        // 接続は健全なので失敗数をリセットする
        this.consecutiveFailures.set(serverName, 0);
      }
    } catch (error) {
      debugLogger.error(
        `Error during health check for server '${serverName}': ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Reconnects a specific server
   *
   * 日本語
   * 特定のサーバーに再接続する。
   * 【補足】isReconnecting フラグで多重実行を防ぎ、reconnectDelayMs 待ってから
   * discoverMcpToolsForServer() で接続し直す。
   */
  private async reconnectServer(serverName: string): Promise<void> {
    if (this.isReconnecting.get(serverName)) {
      return;
    }

    this.isReconnecting.set(serverName, true);
    debugLogger.info(`Attempting to reconnect to server '${serverName}'...`);

    try {
      // Wait before reconnecting
      // 再接続の前に待機する
      // 【補足】setTimeout を Promise で包んで await できる「sleep」にする定番の書き方。
      await new Promise((resolve) =>
        setTimeout(resolve, this.healthConfig.reconnectDelayMs),
      );

      await this.discoverMcpToolsForServer(serverName, this.cliConfig);

      // Reset failure count on successful reconnection
      // 再接続に成功したら失敗数をリセットする
      this.consecutiveFailures.set(serverName, 0);
      debugLogger.info(`Successfully reconnected to server '${serverName}'`);
    } catch (error) {
      debugLogger.error(
        `Failed to reconnect to server '${serverName}': ${getErrorMessage(error)}`,
      );
    } finally {
      this.isReconnecting.set(serverName, false);
    }
  }

  /**
   * Discovers tools incrementally for all configured servers.
   * Only updates servers that have changed or are new.
   *
   * 日本語
   * 設定済みの全サーバーについて差分的（incremental）にツールを発見する。変更されたか新規のサーバーだけを更新する。
   * 【補足】既定のプログレッシブ起動（Config.startMcpDiscoveryInBackground）や MCP 設定のホットリロードから呼ばれる。
   * 手順: (1) 設定から消えたサーバーを removeServer → (2) 無効化/承認待ちは除外（接続済みなら削除）、新規・
   * 切断中・設定変更されたサーバーを更新対象に → (3) 各対象をタイムアウト付きで並行に発見し、OAuth が必要なら
   * 自動認証後に再発見 → (4) ヘルスチェック開始・起動イベント記録 → (5) 拒否バッチ送出・許可リスト照合の警告。
   */
  async discoverAllMcpToolsIncremental(cliConfig: Config): Promise<void> {
    if (!cliConfig.isTrustedFolder()) {
      return;
    }
    // incremental
    // discovery is the path `Config.startMcpDiscoveryInBackground` takes
    // during `config.initialize()` under the default progressive mode.
    // Without this gate, daemon-mode sessions would bypass the
    // workspace-shared pool and silently revert to per-session
    // McpClient spawning during boot — the exact regression `discoverAllMcpTools`
    // was hardened against. Route through the same pool branch so every
    // discovery entry point honors the pool injection.
    // incremental 発見は、既定のプログレッシブモードで `config.initialize()` 中に
    // `Config.startMcpDiscoveryInBackground` が通る経路。このゲートがないと、デーモンモードのセッションは
    // ワークスペース共有のプールを迂回し、起動中に黙ってセッションごとの McpClient 起動に戻ってしまう —
    // `discoverAllMcpTools` が対策済みのまさにその退行。同じプール分岐に回し、すべての発見の入口がプールの
    // 注入を尊重するようにする。
    if (this.pool) {
      return this.discoverAllMcpToolsViaPool(cliConfig);
    }

    const servers = this.getEffectiveMcpServers();

    // suppress per-server
    // length-1 batches inside this incremental pass — the
    // `discoverMcpToolsForServerInternal` calls below would otherwise
    // emit one batch per refused server, breaking the documented
    // "one batch per pass" contract. The terminal
    // `emitRefusedBatchIfAny` (after `bulkPassDepth--`) drains the
    // queue once.
    // この incremental パス内でのサーバーごとの長さ 1 のバッチを抑止する — そうしないと下の
    // `discoverMcpToolsForServerInternal` 呼び出しが拒否されたサーバーごとに 1 バッチを出し、文書化された
    // 「1 パスにつき 1 バッチ」の契約を破ってしまう。最後の `emitRefusedBatchIfAny`（`bulkPassDepth--` の後）が
    // キューを 1 回で取り出す。
    this.bulkPassDepth++;
    try {
      this.discoveryState = MCPDiscoveryState.IN_PROGRESS;
      // Reset per-pass refusal log; see the sibling reset in
      // `discoverAllMcpTools` for rationale.
      // パスごとの拒否ログをリセットする。理由は `discoverAllMcpTools` 内の同様のリセットを参照。
      this.lastRefusedServerNames = [];
      // keep the transport sidecar aligned with the names list,
      // and drain any unsent refusal queue from a prior pass.
      // トランスポートの付属情報を名前リストと揃え、前のパスの未送出の拒否キューを空にする。
      this.lastRefusedTransports.clear();
      this.pendingRefusalNames.clear();
      recordStartupEvent('mcp_discovery_start', {
        serverCount: Object.keys(servers).length,
        incremental: true,
      });
      // Mirrors `discoverAllMcpTools`: announce IN_PROGRESS so UI subscribers
      // (MCP status pill, AppContainer batch-flush effect) know discovery
      // started, even when no servers need updates this pass.
      // `discoverAllMcpTools` と同様: IN_PROGRESS を通知し、UI の購読者（MCP 状態ピル、AppContainer の一括
      // フラッシュ effect）が、このパスで更新の必要なサーバーが無い場合でも発見の開始を知れるようにする。
      this.eventEmitter?.emit('mcp-client-update', this.clients);

      // Tracks the first successful server discover so we can emit the
      // `mcp_first_tool_registered` event exactly once. "First successful
      // discover" rather than a tool-count delta — simpler and aligns with the
      // user-perceived metric ("first MCP server is ready").
      // 最初に発見に成功したサーバーを追跡し、`mcp_first_tool_registered` イベントをちょうど 1 回だけ出す。
      // ツール数の増分ではなく「最初の発見成功」としているのは、単純でユーザーが体感する指標（「最初の MCP
      // サーバーが使える状態になった」）と一致するため。
      let firstToolEventFired = false;

      // Find servers that are new or have changed configuration
      // 新規または設定が変わったサーバーを探す
      const serversToUpdate: string[] = [];
      const currentServerNames = new Set(this.clients.keys());
      const newServerNames = new Set(Object.keys(servers));

      // process removals BEFORE the new-server
      // reservation pass so freed slots are visible to `tryReserveSlot`.
      // Scenario: budget=2, currently `{a, b}` reserved, new config
      // `{a, c}`. Pre-fix order refused `c` because `b`'s slot was only
      // freed after the new-server loop. Now `b` is removed first →
      // reservedSlots={a} → `c` reservation succeeds. Disabled-mid-session
      // removals stay inline (below) because they also release slots
      // via `removeServer`'s `reservedSlots.delete` — same call, just
      // reached from a different branch.
      //
      // 日本語
      // 新規サーバーの予約パスより前に削除を処理し、空いたスロットが `tryReserveSlot` から見えるようにする。
      // シナリオ: budget=2、現在 `{a, b}` が予約済み、新しい設定は `{a, c}`。修正前の順序では、`b` のスロットが
      // 新規サーバーのループの後にしか解放されないため `c` が拒否されていた。今は `b` が先に削除され →
      // reservedSlots={a} → `c` の予約が成功する。セッション途中での無効化による削除は（下で）インラインのまま
      // だが、これも `removeServer` の `reservedSlots.delete` でスロットを解放する — 同じ呼び出しに別の分岐から
      // 到達するだけ。
      for (const name of currentServerNames) {
        if (!newServerNames.has(name)) {
          // Server was removed from configuration
          // サーバーが設定から削除された
          await this.removeServer(name);
        }
      }

      // Check for new servers or configuration changes
      // 新規サーバーや設定変更を確認する
      for (const [name] of Object.entries(servers)) {
        // Mirror `discoverAllMcpTools` (line ~102): users who explicitly
        // disabled a server via `mcpServers.<name>.disabled: true` must not
        // see it reconnected by the incremental path. Without this, the
        // PR-A background path silently re-registers tools the user has
        // told us to ignore.
        // A project server (`.mcp.json`) that was pending approval at startup
        // is treated exactly like a disabled server here: never reconnected,
        // and torn down if a prior pass had connected it.
        //
        // 日本語
        // `discoverAllMcpTools`（line ~102）と同様: `mcpServers.<name>.disabled: true` で明示的にサーバーを無効化した
        // ユーザーが、incremental 経路でそれが再接続されるのを目にしてはならない。これがないと、PR-A の
        // バックグラウンド経路が、ユーザーが無視するよう指示したツールを黙って再登録してしまう。
        // 起動時に承認待ちだったプロジェクトサーバー（`.mcp.json`）もここでは無効化サーバーと全く同じに扱う:
        // 決して再接続せず、前のパスで接続済みなら取り壊す。
        // 【注意: 実装との差異】「line ~102」は古い行番号。対応する処理は discoverAllMcpTools() 内の
        // `isMcpServerDisabled(name)` によるスキップ箇所。
        if (
          cliConfig.isMcpServerDisabled(name) ||
          cliConfig.isMcpServerPendingApproval?.(name)
        ) {
          debugLogger.debug(
            cliConfig.isMcpServerDisabled(name)
              ? `Skipping disabled MCP server: ${name}`
              : `Skipping MCP server pending approval: ${name}`,
          );
          // If the server was previously enabled and got connected, we now
          // need to tear it down — otherwise its client, registered tools
          // and health checks linger after an enabled→disabled mid-session
          // transition (e.g. via `/mcp disable <name>`). `removeServer`
          // disconnects, drops the client entry, removes tools from the
          // registry, stops the health check, and removes the global
          // status so the Footer pill stops counting it.
          // サーバーが以前は有効で接続済みだった場合、ここで取り壊す必要がある — さもないとセッション途中の
          // 有効→無効の遷移（例: `/mcp disable <name>`）の後も、そのクライアント・登録済みツール・ヘルスチェックが
          // 残り続ける。`removeServer` は切断し、クライアントのエントリを削除し、レジストリからツールを除き、
          // ヘルスチェックを止め、グローバルな状態を削除するので、フッターのピルもそれを数えなくなる。
          if (this.clients.has(name)) {
            await this.removeServer(name);
          }
          continue;
        }
        const existingClient = this.clients.get(name);
        if (!existingClient) {
          // pre-reservation
          // here was a TOCTOU race. The inner
          // `discoverMcpToolsForServerInternal` ALSO does `tryReserveSlot`
          // (added in R1 fix #1). With BOTH sites reserving, the
          // reservation lifecycle didn't align with the timeout
          // cleanup site — `runWithDiscoveryTimeout`'s timeout handler
          // could release the slot mid-flight while the inner
          // `connect()` later resolves successfully, leaving a
          // CONNECTED client with NO reservation. Next pass admits
          // another new server because `reservedSlots.size < budget`,
          // and `enforce` mode silently exceeds the cap.
          //
          // Fix: delete the pre-reservation. `discoverMcpToolsForServerInternal`
          // owns the reservation lifecycle end-to-end (reserve →
          // try-catch around connect → release on weReservedSlot
          // failure path → cleared by timeout handler if it fires).
          // Refusal still happens — just inside the inner call. The
          // operator-visible behavior is identical; only the race is
          // closed.
          //
          // 日本語
          // ここでの事前予約は TOCTOU（チェックと使用の間の）競合だった。内側の
          // `discoverMcpToolsForServerInternal` も（R1 修正 #1 で追加された）`tryReserveSlot` を行う。両方で予約すると、
          // 予約のライフサイクルがタイムアウトの後始末箇所と揃わない — `runWithDiscoveryTimeout` のタイムアウト処理が
          // 処理途中でスロットを解放し、その後に内側の `connect()` が成功すると、予約のない CONNECTED クライアントが
          // 残る。次のパスは `reservedSlots.size < budget` のため別の新規サーバーを受け入れ、`enforce` モードが黙って
          // 上限を超えてしまう。
          //
          // 修正: 事前予約を削除した。予約のライフサイクルは `discoverMcpToolsForServerInternal` が端から端まで所有する
          // （予約 → connect を囲む try-catch → weReservedSlot の失敗経路で解放 → 発火すればタイムアウト処理がクリア）。
          // 拒否は依然として起こる — 内側の呼び出しの中で起こるだけ。運用者から見える振る舞いは同一で、競合だけが
          // 塞がれた。
          serversToUpdate.push(name);
        } else if (
          existingClient.getStatus() === MCPServerStatus.DISCONNECTED
        ) {
          // Disconnected server, try to reconnect
          // 切断中のサーバーなので再接続を試みる
          serversToUpdate.push(name);
        } else {
          // Still-connected server: detect an in-place config change
          // (command / url / env / headers / oauth, plus the discovery metadata
          // trust / alwaysLoadTools / includeTools / excludeTools) by comparing
          // the connected-config key it was connected with against the desired
          // one. This is
          // the single-session equivalent of the pool path's `desiredIds` diff
          // — without it, editing a live server's config at runtime would leave
          // it running on the stale config. `connectedConfigKeys` is set on
          // every successful connect, so a CONNECTED client without a recorded
          // key is not expected; guard against `undefined` anyway to avoid a
          // spurious reconnect of a healthy server.
          // `discoverMcpToolsForServerInternal` disconnects the stale client
          // before reconnecting with the freshly-read config, so pushing the
          // name is sufficient — no explicit teardown needed here.
          //
          // 日本語
          // 接続中のサーバー: 接続時の接続済み設定キーと望ましいキーを比較して、その場での設定変更（command / url /
          // env / headers / oauth と、発見時メタデータの trust / alwaysLoadTools / includeTools / excludeTools）を
          // 検出する。これはプール経路の `desiredIds` 差分の単一セッション版 — これがないと、実行時に稼働中サーバーの
          // 設定を編集しても古い設定で動き続けてしまう。`connectedConfigKeys` は接続成功のたびに設定されるので、
          // キーが記録されていない CONNECTED クライアントは想定外だが、健全なサーバーの不要な再接続を避けるため
          // `undefined` に対してもガードする。`discoverMcpToolsForServerInternal` は新たに読んだ設定で再接続する前に
          // 古いクライアントを切断するので、名前を積むだけで十分で、ここで明示的に取り壊す必要はない。
          const currentKey = this.connectedConfigKeys.get(name);
          if (
            currentKey !== undefined &&
            currentKey !== this.singleSessionConnectedKeyOf(name, servers[name])
          ) {
            serversToUpdate.push(name);
          }
        }
      }

      // Update only the servers that need it. Each per-server discover is
      // wrapped in a discovery-only timeout (stdio default 30s, remote 5s,
      // per-server override via `discoveryTimeoutMs`). Tool-call timeout is
      // intentionally left alone — a long-running tool invocation is not a
      // startup pathology.
      // 必要なサーバーだけを更新する。サーバーごとの発見はそれぞれ発見専用のタイムアウト（stdio 既定 30 秒、
      // リモート 5 秒、`discoveryTimeoutMs` でサーバーごとに上書き可）で包まれる。ツール呼び出しのタイムアウトは
      // 意図的にそのまま — 長時間かかるツール呼び出しは起動時の異常ではないため。
      // 【補足】OAuth: まず発見し、probeMcpServerForOAuth で認証要否を調べ、対話モードかつブラウザ起動が
      // 抑止されていなければ attemptAutomaticMcpOAuth で自動認証し、成功したら再発見する。
      const discoveryPromises = serversToUpdate.map(async (name) => {
        const serverConfig = servers[name];
        try {
          await this.runWithDiscoveryTimeout(name, serverConfig, () =>
            this.discoverMcpToolsForServer(name, cliConfig),
          );
          await probeMcpServerForOAuth(name, serverConfig);
          const authenticated = await attemptAutomaticMcpOAuth(
            name,
            serverConfig,
            cliConfig.isInteractive?.() === true &&
              cliConfig.isBrowserLaunchSuppressed?.() !== true,
          );
          if (authenticated) {
            await this.runWithDiscoveryTimeout(name, serverConfig, () =>
              this.discoverMcpToolsForServer(name, cliConfig),
            );
          }
          // `discoverMcpToolsForServerInternal` swallows connect/discover
          // errors (best-effort discovery semantics — see its catch block),
          // so the try here resolves even for failed servers. Only the
          // timeout path reaches the catch below. Consult the actual
          // server status to decide which outcome to record, otherwise
          // every auth failure / crash / "no tools found" looks like
          // `ready` in the startup profile.
          // `discoverMcpToolsForServerInternal` は接続/発見のエラーを握りつぶす（ベストエフォートの発見の意味論 —
          // その catch ブロック参照）ので、ここの try は失敗したサーバーでも正常に解決する。下の catch に到達するのは
          // タイムアウト経路だけ。実際のサーバー状態を見てどの結果を記録するか決める。そうしないと、認証失敗 /
          // クラッシュ / 「ツールが見つからない」がすべて起動プロファイル上 `ready` に見えてしまう。
          const client = this.clients.get(name);
          const actuallyReady =
            !!client && getMCPServerStatus(name) === MCPServerStatus.CONNECTED;
          if (actuallyReady) {
            if (!firstToolEventFired) {
              firstToolEventFired = true;
              recordStartupEvent('mcp_first_tool_registered', {
                serverName: name,
              });
            }
            recordStartupEvent(`mcp_server_ready:${name}`, {
              outcome: 'ready',
            });
          } else {
            recordStartupEvent(`mcp_server_ready:${name}`, {
              outcome: 'failed',
              reason: 'connect or discover error',
            });
          }
        } catch (error) {
          // Defensive cleanup: the dedup Map entry is normally removed by
          // `discoverMcpToolsForServer`'s `finally`, but `runWithDiscoveryTimeout`
          // can reject before that finally runs (the timeout also disconnects
          // the client to abort the underlying handshake). Without this
          // explicit delete, a brief window exists where a subsequent
          // `discoverMcpToolsForServer(name)` call would short-circuit on
          // a now-doomed promise.
          // 防御的な後始末: 重複排除マップのエントリは通常 `discoverMcpToolsForServer` の `finally` で削除されるが、
          // `runWithDiscoveryTimeout` はその finally の実行前に reject しうる（タイムアウトは背後のハンドシェイクを
          // 中断するためクライアントも切断する）。この明示的な削除がないと、後続の `discoverMcpToolsForServer(name)`
          // 呼び出しが、もう失敗が確定した Promise で打ち切られてしまう短い時間ができる。
          this.serverDiscoveryPromises.delete(name);
          recordStartupEvent(`mcp_server_ready:${name}`, {
            outcome: 'failed',
            reason: getErrorMessage(error),
          });
          debugLogger.error(
            `Error during incremental discovery for server '${name}': ${getErrorMessage(error)}`,
          );
        }
      });

      await Promise.all(discoveryPromises);

      // Start health checks for all connected servers
      // 接続中の全サーバーについてヘルスチェックを開始する
      if (this.healthConfig.autoReconnect) {
        this.startAllHealthChecks();
      }

      this.discoveryState = MCPDiscoveryState.COMPLETED;
      recordStartupEvent('mcp_all_servers_settled', {
        serverCount: Object.keys(servers).length,
        incremental: true,
      });
      this.emitBudgetTelemetry(Object.keys(servers).length);
    } finally {
      // fix #3: drop the bulk marker BEFORE the terminal
      // emit so `emitRefusedBatchIfAny` actually fires the coalesced
      // batch. Warning fires inline from `tryReserveSlot` /
      // `releaseSlotName` (fix #4) — no terminal
      // `evaluateBudgetState` here.
      // 修正 #3: まとめたバッチを `emitRefusedBatchIfAny` が実際に送出するよう、最後の送出の前に一括マーカーを外す。
      // 警告は `tryReserveSlot` / `releaseSlotName` からその場で発火する（修正 #4）ので、ここで最後に
      // `evaluateBudgetState` を呼ぶ必要はない。
      this.bulkPassDepth--;
      this.emitRefusedBatchIfAny();
    }
    // Trailing `mcp-client-update` AFTER flipping discoveryState to
    // COMPLETED. Without this the per-server updates above all fire while
    // the state is still IN_PROGRESS, so the AppContainer batch-flush
    // subscriber never observes the terminal state.
    // discoveryState を COMPLETED にした後に、末尾の `mcp-client-update` を出す。これがないと上のサーバーごとの
    // 更新はすべて状態がまだ IN_PROGRESS の間に発火し、AppContainer の一括フラッシュ購読者が終端状態を観測できない。
    this.eventEmitter?.emit('mcp-client-update', this.clients);
    // Default startup path (`Config.startMcpDiscoveryInBackground`) and the
    // MCP hot-reload reconcile both land here, so this is where a misspelt
    // `tools.eager` entry becomes visible (#12435).
    // 既定の起動経路（`Config.startMcpDiscoveryInBackground`）と MCP ホットリロードの調整処理はどちらもここに
    // 到達するので、綴り間違いの `tools.eager` エントリが見えるようになるのはここ（#12435）。
    warnOnUnmatchedEagerToolEntries(cliConfig);
    // Repeated discovery is deduplicated by the helper's per-Config ledger.
    // 繰り返しの発見による重複警告は、ヘルパー側の Config ごとの台帳で排除される。
    warnOnUnmatchedDisabledToolEntries(cliConfig);
  }

  /**
   * Caps how long a single MCP server's discover handshake is allowed to
   * take during startup. Local stdio servers default to 30s; remote
   * HTTP/SSE servers default to 5s (mirrors Claude Code's
   * `CLAUDE_AI_MCP_TIMEOUT_MS`). Per-server override via
   * `mcpServers.<name>.discoveryTimeoutMs` in settings.
   *
   * 日本語
   * 起動時に、単一の MCP サーバーの発見ハンドシェイクにかけてよい時間を制限する。ローカルの stdio サーバーは
   * 既定 30 秒、リモートの HTTP/SSE サーバーは既定 5 秒（Claude Code の `CLAUDE_AI_MCP_TIMEOUT_MS` に合わせた）。
   * 設定の `mcpServers.<name>.discoveryTimeoutMs` でサーバーごとに上書きできる。
   * 【補足】Promise を自前で組み立てるパターン: setTimeout でタイムアウトを仕掛け、fn() の結果とどちらが先かを
   * timedOut フラグで判定する。タイムアウト時は子孫プロセスへ SIGTERM、切断、登録済みツール等の削除、
   * クライアント削除、（新規予約なら）スロット解放を行ってから reject する。
   */
  private runWithDiscoveryTimeout<T>(
    serverName: string,
    serverConfig: MCPServerConfig | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const timeoutMs = this.discoveryTimeoutFor(serverConfig);
    let timedOut = false;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(async () => {
        timedOut = true;
        // CRITICAL: rejecting `runWithDiscoveryTimeout` does NOT cancel
        // the underlying `discoverMcpToolsForServer` — it keeps trying
        // to `connect()` / `discover()`, and if the slow server
        // eventually responds, `discover()` registers its tools into
        // the live `toolRegistry` and re-emits `mcp-client-update`.
        // From the user's perspective the server "failed" but its tools
        // are silently active, including any that shadow built-ins.
        //
        // Disconnect the client to abort the handshake so the background
        // promise rejects, then drop any tools that DID slip through the
        // race window. A fire-and-forget `client.disconnect()` is NOT
        // enough: `disconnect()` awaits `transport.close()`, and the
        // in-flight `discover()` may have already pumped its `tools/list`
        // response through the transport AND iterated
        // `toolRegistry.registerTool(tool)` synchronously by the time
        // the close lands. The earlier fix's comment described the
        // pre-fix state as a "remote-exploitable silent-tool-registration
        // vector" — `await` plus `removeMcpToolsByServer` closes it.
        //
        // 日本語
        // 重要: `runWithDiscoveryTimeout` を reject しても、背後の `discoverMcpToolsForServer` はキャンセルされない —
        // `connect()` / `discover()` を試み続け、遅いサーバーが最終的に応答すれば、`discover()` が稼働中の
        // `toolRegistry` にツールを登録し `mcp-client-update` を再送出する。ユーザーから見るとサーバーは「失敗」
        // したのに、そのツール（組み込みツールを覆い隠すものも含む）が黙って有効になってしまう。
        //
        // クライアントを切断してハンドシェイクを中断し、背後の Promise を reject させ、その後で競合の隙間をすり
        // 抜けて登録されたツールを削除する。投げっぱなしの `client.disconnect()` では不十分: `disconnect()` は
        // `transport.close()` を待つが、close が届く頃には進行中の `discover()` が既に `tools/list` の応答を
        // トランスポートから受け取り、`toolRegistry.registerTool(tool)` を同期的に回し終えているかもしれない。
        // 以前の修正のコメントは修正前の状態を「リモートから悪用可能な、ツールの無言登録の経路」と表現していた —
        // `await` と `removeMcpToolsByServer` でそれを塞ぐ。
        // 【補足】stdio サーバーの場合は、まずトランスポートのプロセス ID から子孫プロセスを列挙して SIGTERM を送る
        // （サーバーが起動した孫プロセスのリーク防止）。
        const client = this.clients.get(serverName);
        if (client) {
          try {
            const rootPid = client.getTransportPid?.();
            if (rootPid !== undefined) {
              const descendants = await listDescendantPids(rootPid);
              if (descendants.length > 0) {
                const signaled = sigtermPids(descendants);
                debugLogger.debug(
                  `Sent SIGTERM to ${signaled}/${descendants.length} descendants ` +
                    `of pid ${rootPid} for timed-out server '${serverName}'`,
                );
                if (signaled < descendants.length) {
                  debugLogger.warn(
                    `Partial signal for timed-out server '${serverName}': ` +
                      `${signaled}/${descendants.length} descendants of pid ${rootPid} signaled. ` +
                      'Remaining processes may leak.',
                  );
                }
              }
            } else {
              debugLogger.debug(
                `Skipping descendant pid sweep for timed-out server '${serverName}': transport pid unavailable`,
              );
            }
          } catch (err) {
            debugLogger.warn(
              `Descendant pid sweep for timed-out server '${serverName}' threw: ${getErrorMessage(err)}. Proceeding with disconnect.`,
            );
          }
          try {
            await client.disconnect();
          } catch (err) {
            debugLogger.debug(
              `Forced disconnect of timed-out server '${serverName}' threw: ${getErrorMessage(err)}`,
            );
          }
        }
        // Drop any tools/prompts/resources that registered during the
        // disconnect window. No-op if the server hadn't reached `discover()`
        // yet, so it's safe to always call. A server that registered prompts /
        // resources but stalled `tools/list` past the timeout would otherwise
        // leak them bound to the closed transport.
        // 切断の隙間に登録されたツール/プロンプト/リソースを削除する。サーバーがまだ `discover()` に到達していなければ
        // 何もしないので、常に呼んで安全。プロンプト / リソースを登録したが `tools/list` がタイムアウトを過ぎても
        // 止まっていたサーバーは、そうしないとそれらを閉じたトランスポートに紐付いたままリークさせてしまう。
        this.purgeServerRegistries(serverName);
        // Prevent the discovery `finally` block's `startHealthCheck` from
        // resurrecting this server: without removing the client entry,
        // `performHealthCheck` would observe `status !== CONNECTED` for
        // ~maxConsecutiveFailures intervals and then call
        // `reconnectServer()` → `discoverMcpToolsForServer()` directly,
        // bypassing `runWithDiscoveryTimeout` entirely. The intentionally
        // timed-out server would silently come back. Removing the client
        // entry + stopping any pending health-check timer closes that
        // loop; `startHealthCheck` early-returns when the client is
        // absent, so the trailing `finally`-block call becomes a no-op.
        // 発見の `finally` ブロックの `startHealthCheck` がこのサーバーを復活させないようにする: クライアントの
        // エントリを削除しないと、`performHealthCheck` は ~maxConsecutiveFailures 回の間隔で `status !== CONNECTED` を
        // 観測し、その後 `reconnectServer()` → `discoverMcpToolsForServer()` を直接呼び、`runWithDiscoveryTimeout` を
        // 完全に迂回する。意図的にタイムアウトさせたサーバーが黙って戻ってきてしまう。クライアントのエントリを削除し
        // 保留中のヘルスチェックタイマーを止めればこのループは閉じる。クライアントが無いと `startHealthCheck` は
        // 早期 return するので、末尾の `finally` ブロックの呼び出しは何もしなくなる。
        this.stopHealthCheck(serverName);
        this.clients.delete(serverName);
        this.connectedConfigKeys.delete(serverName);
        // Release the budget slot ONLY if THIS in-flight
        // discoverMcpToolsForServerInternal call freshly reserved
        // it. `freshReservations.has(serverName)` distinguishes:
        //
        //   - Fresh reservation (never connected): release — a server
        //     that never connected shouldn't permanently consume a
        //     slot under enforce mode.
        //   - `'already_held'` reconnect (server was previously
        //     healthy, now flaky): KEEP the slot. Health-monitor
        //     retry doesn't have to compete for capacity with new
        //     servers admitted during the timeout window.
        //
        // Originally treated all timeouts as "release"
        // R8 #4 caught the asymmetry with the connect-failure
        // path's `weReservedSlot` guard. Now they match.
        //
        // 日本語
        // 予算スロットは、この進行中の discoverMcpToolsForServerInternal 呼び出しが新規に予約した場合に限り解放する。
        // `freshReservations.has(serverName)` で次を区別する:
        //
        //   - 新規予約（一度も接続していない）: 解放する — 一度も接続しなかったサーバーが enforce モードで
        //     スロットを恒久的に消費すべきではない。
        //   - `'already_held'` の再接続（以前は健全で、今は不調なサーバー）: スロットを保持する。ヘルスモニタの
        //     再試行が、タイムアウトの間に受け入れられた新規サーバーと容量を奪い合わなくて済む。
        //
        // 当初はすべてのタイムアウトを「解放」として扱っていた。R8 #4 で、接続失敗経路の `weReservedSlot` ガードとの
        // 非対称性が指摘された。今は両者が一致している。
        if (this.freshReservations.has(serverName)) {
          this.releaseSlotName(serverName);
          this.freshReservations.delete(serverName);
        }
        // And drop any stale refusal entry — operator intent shifts
        // when a slot becomes free again, and snapshot consumers
        // shouldn't keep tagging a now-slotless server as
        // `disabledReason: 'budget'`.
        // また古い拒否エントリも削除する — スロットが再び空けば運用者の意図は変わり、スナップショットの利用側が
        // スロットを持たなくなったサーバーを `disabledReason: 'budget'` と表示し続けるべきではない。
        this.dropRefusalEntry(serverName);
        reject(
          new Error(
            `MCP server '${serverName}' discovery timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      fn().then(
        (value) => {
          clearTimeout(timer);
          // Suppress success after timeout — the timeout already
          // rejected the outer promise; resolving it again is a no-op
          // but the success path would also re-emit
          // `mcp_server_ready:ready` and `mcp_first_tool_registered`
          // even though the rest of the system has moved on.
          // タイムアウト後の成功は抑止する — タイムアウトが既に外側の Promise を reject しており、再度 resolve しても
          // 何も起きないが、成功経路は、システムの他の部分が既に先へ進んでいるのに
          // `mcp_server_ready:ready` と `mcp_first_tool_registered` を再送出してしまうため。
          if (!timedOut) resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          if (!timedOut) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        },
      );
    });
  }

  /**
   * Minimum / maximum discovery timeouts. `0` or a negative value as a
   * per-server override would cause every discover to fire its timeout on
   * the next tick — combined with the lack of disconnect on timeout this
   * was a remote-exploitable silent-tool-registration vector (a
   * MITM/attacker-controlled MCP server could land its tools after the
   * timeout fired). `Infinity` / very large values would hang
   * `waitForMcpReady()` forever for non-interactive paths. The 100ms
   * floor is generous (real handshakes start in single-digit ms locally,
   * tens of ms remote); the 5-minute ceiling matches the longest tool
   * call timeouts we've documented.
   *
   * 日本語
   * 発見タイムアウトの最小値 / 最大値。サーバーごとの上書きで `0` や負の値を指定すると、すべての発見が次の tick で
   * タイムアウトを発火してしまう — タイムアウト時に切断しなかったことと合わせて、これはリモートから悪用可能な
   * ツールの無言登録の経路だった（MITM/攻撃者が制御する MCP サーバーがタイムアウト発火後にツールを登録できた）。
   * `Infinity` / 非常に大きな値は、非対話経路で `waitForMcpReady()` を永久にハングさせる。100ms の下限は十分に
   * 寛大（実際のハンドシェイクはローカルで数 ms、リモートで数十 ms で始まる）で、5 分の上限は文書化している最長の
   * ツール呼び出しタイムアウトに合わせている。
   * 【補足】`private static readonly` は Java の `private static final` 定数に相当する。
   */
  private static readonly MIN_DISCOVERY_TIMEOUT_MS = 100;
  private static readonly MAX_DISCOVERY_TIMEOUT_MS = 300_000;

  private discoveryTimeoutFor(serverConfig?: MCPServerConfig): number {
    const override = serverConfig?.discoveryTimeoutMs;
    if (override !== undefined && Number.isFinite(override)) {
      return Math.max(
        McpClientManager.MIN_DISCOVERY_TIMEOUT_MS,
        Math.min(override, McpClientManager.MAX_DISCOVERY_TIMEOUT_MS),
      );
    }
    // Remote transports (HTTP/SSE/WebSocket) carry network risk and get
    // a shorter default; stdio servers we trust the user already runs
    // locally. `tcp` is the WebSocket transport field on
    // `MCPServerConfig` — without it, websocket servers fall through to
    // the stdio default and a hung WS handshake holds back the
    // non-interactive `waitForMcpReady()` for 30s instead of 5s.
    // リモートのトランスポート（HTTP/SSE/WebSocket）はネットワークのリスクを伴うので短めの既定値にする。stdio
    // サーバーはユーザーが既にローカルで動かしているものとして信頼する。`tcp` は `MCPServerConfig` 上の WebSocket
    // トランスポートのフィールド — これを見ないと websocket サーバーが stdio の既定値に落ち、ハングした WS
    // ハンドシェイクが非対話の `waitForMcpReady()` を 5 秒ではなく 30 秒も止めてしまう。
    const isRemote = !!(
      serverConfig?.httpUrl ||
      serverConfig?.url ||
      serverConfig?.tcp
    );
    return isRemote ? 5_000 : 30_000;
  }

  /**
   * The single-session reconnect key for a server config. `connectionIdOf` is
   * intentionally transport-only (it excludes the per-session discovery filters
   * so the shared pool can reuse a transport across sessions with different
   * filters). But the single-session reconcile must ALSO reconnect when only a
   * discovery metadata changes. Append the same canonical metadata identity
   * used by pooled session views so equivalent filters do not reconnect.
   *
   * 日本語
   * サーバー設定に対する単一セッション用の再接続キー。`connectionIdOf` は意図的にトランスポートのみを対象とする
   * （共有プールがフィルターの異なるセッション間でトランスポートを再利用できるよう、セッションごとの発見フィルターを
   * 除外している）。しかし単一セッションの調整処理は、発見メタデータだけが変わった場合にも再接続しなければならない。
   * プールのセッションビューが使うのと同じ正規化済みメタデータの識別子を付け足し、等価なフィルターでは再接続しない
   * ようにする。
   * 【補足】形式は `<connectionId>|<sessionMetadataKey>`。
   */
  private singleSessionConnectedKeyOf(
    serverName: string,
    config: MCPServerConfig,
  ): string {
    return `${connectionIdOf(serverName, config)}|${mcpSessionMetadataKey(config)}`;
  }

  /**
   * Purge a server's entries from all three registries (tools + prompts +
   * resources). Every teardown path must clean all three atomically — a missed
   * registry leaves stale entries bound to a closed client (selectable by the
   * model, or surfaced by `listMcpResources`). Centralized here so adding a
   * future registry is one edit, not a hunt across teardown sites. Callers keep
   * their own transport disconnect / map deletes / health-check / status /
   * budget handling — only the registry purge is shared.
   *
   * 日本語
   * サーバーのエントリを 3 つのレジストリ（ツール + プロンプト + リソース）すべてから削除する。どの取り壊し経路も
   * 3 つを不可分に掃除しなければならない — 1 つでも漏れると、閉じたクライアントに紐付いた古いエントリが残る
   * （モデルから選択可能になったり、`listMcpResources` に現れたりする）。ここに集約し、将来レジストリを追加しても
   * 取り壊し箇所を探し回らず 1 箇所の編集で済むようにする。呼び出し側はトランスポートの切断 / マップの削除 /
   * ヘルスチェック / 状態 / 予算の処理を自前で行い、共有するのはレジストリの削除だけ。
   */
  private purgeServerRegistries(serverName: string): void {
    this.toolRegistry.removeMcpToolsByServer(serverName);
    this.cliConfig.getPromptRegistry().removePromptsByServer(serverName);
    this.cliConfig.getResourceRegistry().removeResourcesByServer(serverName);
  }

  /**
   * Removes a server and its tools
   *
   * 日本語
   * サーバーとそのツールを削除する。
   * 【補足】設定から消えた/セッション途中で無効化されたサーバー向け（discoverAllMcpToolsIncremental から呼ばれる）。
   * 切断・クライアント削除・ヘルスチェック停止・スロット解放・拒否エントリ削除・レジストリ削除・グローバル状態の
   * 削除までを一括で行う。
   */
  private async removeServer(serverName: string): Promise<void> {
    const client = this.clients.get(serverName);
    if (client) {
      try {
        client.clearOAuthState?.();
        await client.disconnect();
      } catch (error) {
        debugLogger.error(
          `Error disconnecting removed server '${serverName}': ${getErrorMessage(error)}`,
        );
      }
      this.clients.delete(serverName);
      this.stopHealthCheck(serverName);
      this.consecutiveFailures.delete(serverName);
    }
    this.connectedConfigKeys.delete(serverName);

    // server gone from config (or disabled mid-session) releases
    // the budget slot too — operator intent is "this server should not
    // be running", so it must not block a different server from taking
    // its place on the next discovery pass.
    // 設定から消えた（またはセッション途中で無効化された）サーバーは予算スロットも解放する — 運用者の意図は
    // 「このサーバーは動いているべきでない」なので、次の発見パスで別のサーバーがその場所を取るのを妨げてはならない。
    this.releaseSlotName(serverName);
    // also drop the entry from the per-pass
    // refusal log so a snapshot taken between discoveries doesn't
    // stale-tag the (now-disabled or now-removed) server as
    // `disabledReason: 'budget'`. Operator action wins over the
    // last-pass startup refusal record.
    // パスごとの拒否ログからもエントリを除き、発見と発見の間のスナップショットが（無効化/削除済みの）サーバーを
    // 古い情報で `disabledReason: 'budget'` と表示しないようにする。運用者の操作は前回パスの起動時拒否記録に優先する。
    this.dropRefusalEntry(serverName);

    // Remove tools, prompts and resources for this server. Unlike
    // `ToolRegistry.disconnectServer`, this config-driven removal path never
    // cleaned up the prompt/resource registries, so a removed/changed server
    // leaked them across a hot-reload.
    // このサーバーのツール・プロンプト・リソースを削除する。`ToolRegistry.disconnectServer` と異なり、この設定主導の
    // 削除経路は以前プロンプト/リソースのレジストリを掃除しておらず、削除/変更されたサーバーがホットリロードを
    // またいでそれらをリークしていた。
    this.purgeServerRegistries(serverName);

    // The server has been removed from configuration, so drop it from the
    // global status registry too — the health pill should no longer count it.
    // サーバーは設定から削除されたので、グローバルな状態レジストリからも除く — ヘルスのピルはもう数えるべきでない。
    removeMCPServerStatus(serverName);

    this.eventEmitter?.emit('mcp-client-update', this.clients);
  }

  // 【補足】MCP サーバーからリソース（resources/read）を読み込む。
  //   - プール接続があればそれを使う（切断済みなら追い出してエラー）。
  //   - 単一セッション接続が無ければ「遅延起動（lazy spawn）」: 無効化/承認待ちを確認し、予算スロットを予約
  //     （拒否なら BudgetExhaustedError）、McpClient を生成してタイムアウト付きで接続する。
  //   - 接続失敗時は、この呼び出しが新規予約した場合だけスロット解放・クライアント削除を行う。
  // options.signal は中断シグナル（AbortSignal）で、呼び出し側のキャンセルを読み込み要求に伝える。
  // 【補足】主な呼び出し元: packages/core/src/tools/tool-registry.ts の readMcpResource()。その先は
  // core/src/tools/read-mcp-resource.ts（リソース読み込みツール）や cli/src/ui/hooks/atCommandProcessor.ts
  // （@ 参照でのリソース添付）から呼ばれる。
  async readResource(
    serverName: string,
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    const servers = this.getEffectiveMcpServers();
    const serverConfig = servers[serverName];
    if (this.cliConfig.isMcpServerDisabled(serverName)) {
      throw new Error(`MCP server '${serverName}' is disabled.`);
    }
    const pooled = this.pooledConnections.get(serverName);
    if (pooled) {
      // self-heal
      // pre-call health check. There is a narrow window between a
      // silent transport drop (/ flips entry to 'failed' +
      // emits the 'failed' event) and the manager-side `onFailed`
      // listener evicting the handle from `pooledConnections`. A
      // `readResource` landing in that window pre-fix delegated to
      // `pooled.client.readResource` on a dead transport and
      // surfaced an opaque MCP `"Transport is closed"` error.
      // Detect the dead handle, evict it inline (so the next call
      // re-acquires through the legacy spawn path below), and throw
      // a clear server-unavailable error the caller can surface.
      // Mirrors the self-heal philosophy: the pool already
      // owns the eviction, we just close the observability gap on
      // the read path.
      //
      // 日本語
      // 自己修復のための呼び出し前ヘルスチェック。トランスポートの無言の切断（エントリを 'failed' にして 'failed'
      // イベントを出す）から、マネージャー側の `onFailed` リスナーが `pooledConnections` からハンドルを追い出すまでの
      // 間に狭い隙間がある。修正前は、その隙間に来た `readResource` が死んだトランスポート上の
      // `pooled.client.readResource` に委譲し、不透明な MCP の `"Transport is closed"` エラーを出していた。死んだ
      // ハンドルを検出してその場で追い出し（次の呼び出しは下の旧来の起動経路で再取得する）、呼び出し側が表示できる
      // 分かりやすい「サーバー利用不可」エラーを投げる。自己修復の思想に合わせたもの: 追い出しは既にプールが
      // 担っており、ここでは読み込み経路の可観測性の隙間を塞ぐだけ。
      if (pooled.client.getStatus() !== MCPServerStatus.CONNECTED) {
        this.pooledConnections.delete(serverName);
        throw new Error(
          `MCP server '${serverName}' pool entry disconnected; retry after discovery.`,
        );
      }
      return pooled.client.readResource(uri, options);
    }

    let client = this.clients.get(serverName);
    // track whether THIS call
    // reserved the slot + created the client, so the zombie-leak
    // cleanup on `connect()` failure (below) only fires for
    // newly-created lazy spawns — never for a reuse of an already-
    // CONNECTED client (`client !== undefined` branch).
    // この呼び出しがスロットを予約しクライアントを作ったかを追跡し、下の `connect()` 失敗時のゾンビリーク後始末が、
    // 新たに作った遅延起動の場合にだけ発火するようにする — 既に CONNECTED のクライアントの再利用
    // （`client !== undefined` の分岐）では決して発火しない。
    let weReservedSlot = false;
    // hoist the
    // serverConfig lookup so the timeout-wrapped connect site
    // (below) can pass it to `discoveryTimeoutFor` regardless of
    // whether we're on the lazy-spawn or already-existing-client
    // path. Existing clients get the same per-server discovery
    // timeout as fresh ones — uniform behavior across spawn paths.
    // serverConfig の参照を巻き上げ、遅延起動経路か既存クライアント経路かに関係なく、タイムアウトで包んだ接続箇所
    // （下）が `discoveryTimeoutFor` に渡せるようにする。既存クライアントも新規と同じサーバーごとの発見タイムアウトを
    // 受ける — 起動経路をまたいで一様な振る舞い。
    if (!client) {
      // invariant : the lookup→
      // disabled-check→budget-reserve→client-create sequence below
      // runs synchronously — no `await` until `client.connect()`.
      // `cliConfig.getMcpServers()` returns the current Map snapshot,
      // and `cliConfig` is mutated only between discovery passes (via
      // settings reload) or via `removeServer` (which releases its
      // own slot). So the TOCTOU window between `serverConfig`
      // lookup and `tryReserveSlot` is closed by Node's single-
      // threaded execution model. If the manager ever grows an
      // `await`-containing branch in this section, wrap from line
      // below through `clients.set` in `try { ... } catch {
      // this.reservedSlots.delete(serverName); throw; }` to close
      // a real race.
      //
      // 日本語
      // 不変条件: 下の「参照 → 無効化チェック → 予算予約 → クライアント生成」の手順は同期的に実行される —
      // `client.connect()` までに `await` はない。`cliConfig.getMcpServers()` は現在のマップのスナップショットを返し、
      // `cliConfig` が変更されるのは発見パスの合間（設定の再読み込み）か `removeServer`（自分のスロットを解放する）の
      // ときだけ。そのため `serverConfig` の参照と `tryReserveSlot` の間の TOCTOU の隙間は、Node のシングルスレッド
      // 実行モデルによって閉じている。もしこの区間に `await` を含む分岐を追加することがあれば、下の行から
      // `clients.set` までを `try { ... } catch { this.reservedSlots.delete(serverName); throw; }` で包み、実際の競合を
      // 塞ぐこと。
      if (!serverConfig) {
        throw new Error(`MCP server '${serverName}' is not configured.`);
      }

      // the lazy-spawn path
      // previously bypassed `isMcpServerDisabled`. A server the
      // operator disabled via `mcpServers.<name>.disabled: true` or
      // `/mcp disable <name>` could be resurrected by any resource
      // read call. Now matches the disabled-check pattern in
      // `discoverAllMcpTools` and `discoverAllMcpToolsIncremental`.
      // Placed BEFORE the budget gate so a disabled server reports
      // its actual reason rather than a misleading budget refusal.
      // 遅延起動経路は以前 `isMcpServerDisabled` を迂回していた。運用者が `mcpServers.<name>.disabled: true` や
      // `/mcp disable <name>` で無効化したサーバーが、任意のリソース読み込み呼び出しで復活しえた。今は
      // `discoverAllMcpTools` と `discoverAllMcpToolsIncremental` の無効化チェックのパターンに合わせている。無効化
      // されたサーバーが誤解を招く予算拒否ではなく本当の理由を報告するよう、予算ゲートより前に置く。
      if (this.cliConfig.isMcpServerDisabled(serverName)) {
        throw new Error(`MCP server '${serverName}' is disabled.`);
      }

      // A pending-approval project server (`.mcp.json`) must not be lazy-spawned
      // by a resource read either (#4615).
      // 承認待ちのプロジェクトサーバー（`.mcp.json`）は、リソース読み込みによっても遅延起動してはならない（#4615）。
      if (this.cliConfig.isMcpServerPendingApproval?.(serverName)) {
        throw new Error(`MCP server '${serverName}' is pending approval.`);
      }

      // Budget gate : a lazy `readResource` against a server
      // that was refused at discovery time (or that the operator has
      // never connected) must NOT silently spawn a new MCP client past
      // the cap. Discovery-time refusals don't throw (best-effort
      // semantics), but the resource-read caller has a synchronous
      // consumer that benefits from a typed error it can render.
      // 予算ゲート: 発見時に拒否された（または運用者が一度も接続していない）サーバーに対する遅延の `readResource` は、
      // 上限を越えて黙って新しい MCP クライアントを起動してはならない。発見時の拒否は例外を投げない（ベストエフォートの
      // 意味論）が、リソース読み込みの呼び出し側には同期的な利用者がいて、表示できる型付きエラーの方が都合がよい。
      const reservation = this.tryReserveSlot(serverName);
      if (reservation === 'refused') {
        // R7 #7 helper: refuseAndLog records the entry + emits the
        // operator-visible stderr breadcrumb. Calling it BEFORE the
        // throw so operators get the same stderr trail as bulk
        // discovery refusals — the throw alone doesn't surface to
        // stderr (caller decides what to do with the typed error).
        // R7 #7 のヘルパー: refuseAndLog はエントリを記録し、運用者に見える stderr の痕跡を出す。運用者が一括発見の
        // 拒否と同じ stderr の記録を得られるよう、throw の前に呼ぶ — throw だけでは stderr に現れない（型付きエラーを
        // どう扱うかは呼び出し側が決める）。
        this.refuseAndLog(serverName, serverConfig);
        // lazy-spawn refusal emits a length-1 batch BEFORE
        // throwing so SDK consumers see the structured event whether
        // or not they catch the typed error. Order matches the
        // discovery paths: emit, then throw / return.
        // 遅延起動の拒否は throw の前に長さ 1 のバッチを出し、SDK 利用側が型付きエラーを捕捉するかどうかに関係なく
        // 構造化イベントを見られるようにする。順序は発見経路と同じ: 送出してから throw / return。
        this.emitRefusedBatchIfAny();
        throw new BudgetExhaustedError(
          serverName,
          this.clientBudget as number,
          this.reservedSlots.size,
        );
      }
      // R7 #4: align with `discoverMcpToolsForServerInternal`
      // `tryReserveSlot` returns `'reserved'` in `off` mode WITHOUT
      // adding to the set. The `.has` guard ensures we only treat it
      // as a real reservation when the slot was actually taken.
      // R7 #4: `discoverMcpToolsForServerInternal` に合わせる。`tryReserveSlot` は `off` モードでは集合に追加せずに
      // `'reserved'` を返す。`.has` ガードで、実際にスロットを取った場合だけ本当の予約として扱う。
      weReservedSlot =
        reservation === 'reserved' && this.reservedSlots.has(serverName);

      // a server
      // that was refused at discovery time stays in
      // `lastRefusedServerNames` so the snapshot reports it. If a
      // later `readResource` call successfully reserves a slot for
      // that server (e.g., another server was disconnected and
      // freed capacity), the refusal entry becomes stale — the
      // snapshot would keep tagging the now-connected server as
      // `disabledReason: 'budget'`. Drop the stale entry here so
      // the next snapshot reflects the late-reservation success.
      // 発見時に拒否されたサーバーは、スナップショットが報告できるよう `lastRefusedServerNames` に残る。後の
      // `readResource` 呼び出しがそのサーバーのスロット予約に成功した場合（例: 別サーバーが切断され容量が空いた）、
      // 拒否エントリは古くなる — スナップショットが接続済みのサーバーを `disabledReason: 'budget'` と表示し続けて
      // しまう。ここで古いエントリを削除し、次のスナップショットが遅れての予約成功を反映するようにする。
      if (weReservedSlot) {
        this.dropRefusalEntry(serverName);
        // no inline evaluate
        // needed — `tryReserveSlot` already fired the warning if
        // the upward crossing happened during reservation.
        // その場での評価は不要 — 予約中に上向きの越境が起きていれば `tryReserveSlot` が既に警告を発火している。
      }

      const sdkCallback = isSdkMcpServerConfig(serverConfig)
        ? this.sendSdkMcpMessage
        : undefined;

      client = new McpClient(
        serverName,
        serverConfig,
        this.toolRegistry,
        this.cliConfig.getPromptRegistry(),
        this.cliConfig.getWorkspaceContext(),
        this.cliConfig.getDebugMode(),
        sdkCallback,
      );
      this.clients.set(serverName, client);
      this.eventEmitter?.emit('mcp-client-update', this.clients);
    }

    // when an already-
    // tracked client exists (the `if (!client)` block above is
    // skipped), the disabled gate added in R3 #5 doesn't fire. So a
    // server connected pre-disable, then operator-disabled mid-
    // session via `/mcp disable <name>` or a settings reload, would
    // still serve resource reads via its existing CONNECTED client
    // until the next incremental discovery pass calls `removeServer`.
    // Re-check disabled state on every readResource, regardless of
    // whether the client was just lazy-spawned or pre-existing.
    // 既に追跡中のクライアントがある場合（上の `if (!client)` ブロックが飛ばされる）、R3 #5 で追加した無効化ゲートは
    // 働かない。そのため無効化前に接続され、セッション途中で `/mcp disable <name>` や設定の再読み込みで運用者に無効化
    // されたサーバーが、次の incremental 発見パスが `removeServer` を呼ぶまで既存の CONNECTED クライアント経由で
    // リソース読み込みに応じ続けてしまう。クライアントが今遅延起動されたか既存かに関係なく、毎回の readResource で
    // 無効化状態を再確認する。
    if (this.cliConfig.isMcpServerDisabled(serverName)) {
      throw new Error(`MCP server '${serverName}' is disabled.`);
    }

    // Re-check pending approval on every readResource too (#4615): a server can
    // flip to pending if its `.mcp.json` config changed since approval.
    // 毎回の readResource で承認待ちも再確認する（#4615）: 承認後に `.mcp.json` の設定が変わると、サーバーは承認待ちに
    // 戻りうる。
    if (this.cliConfig.isMcpServerPendingApproval?.(serverName)) {
      throw new Error(`MCP server '${serverName}' is pending approval.`);
    }

    if (client.getStatus() !== MCPServerStatus.CONNECTED) {
      const timeoutMs = this.discoveryTimeoutFor(serverConfig);
      try {
        // wrap the
        // lazy-spawn `client.connect()` in the same discovery
        // timeout the bulk + incremental paths use. Pre-fix a hung
        // MCP server during a resource-read spawn would block
        // forever and permanently consume a budget slot under
        // `enforce` mode, cascading into total budget exhaustion
        // on subsequent discovery passes. Reuses
        // `discoveryTimeoutFor` so per-server `discoveryTimeoutMs`
        // overrides apply uniformly across spawn paths.
        //
        // R10 line 1572 cleanup contract: when the timeout side
        // wins the race, the catch below calls
        // `await client.disconnect()` to abort the orphan
        // `client.connect()` that's still pending in the
        // background. This relies on `McpClient.disconnect()`
        // cancelling an in-flight connect — closing the underlying
        // transport (stdio child SIGTERM, WebSocket close frame,
        // HTTP socket teardown) so the pending connect promise
        // settles. If `disconnect()` on a never-completed connect
        // were a no-op, the orphan transport would survive with
        // no `this.clients` entry and `stop()` couldn't reach it.
        // This same contract is relied on by
        // `runWithDiscoveryTimeout`'s timeout handler (bulk +
        // incremental paths), so all three spawn paths share the
        // assumption — verified by the bulk path having shipped
        // production-stable for several releases. Worth a unit
        // test in a follow-up that exercises the
        // disconnect-cancels-pending-connect invariant against
        // a fixture that asserts the transport is actually torn
        // down.
        //
        // 日本語
        // 遅延起動の `client.connect()` を、一括・incremental 経路が使うのと同じ発見タイムアウトで包む。修正前は、
        // リソース読み込みによる起動中にハングした MCP サーバーが永久にブロックし、`enforce` モードでは予算スロットを
        // 恒久的に消費して、後続の発見パスで予算の完全な枯渇に連鎖していた。`discoveryTimeoutFor` を再利用するので、
        // サーバーごとの `discoveryTimeoutMs` 上書きが起動経路をまたいで一様に適用される。
        //
        // R10 line 1572 の後始末の契約: タイムアウト側が競争に勝った場合、下の catch が `await client.disconnect()` を
        // 呼び、背後でまだ保留中の孤立した `client.connect()` を中断する。これは `McpClient.disconnect()` が進行中の
        // 接続をキャンセルすること — 背後のトランスポートを閉じ（stdio 子プロセスへの SIGTERM、WebSocket の close
        // フレーム、HTTP ソケットの取り壊し）、保留中の接続 Promise を決着させること — に依存している。完了していない
        // 接続に対する `disconnect()` が何もしないなら、孤立したトランスポートは `this.clients` にエントリのないまま
        // 生き残り、`stop()` からも届かない。同じ契約は `runWithDiscoveryTimeout` のタイムアウト処理（一括 +
        // incremental 経路）も依存しているので、3 つの起動経路すべてがこの前提を共有する — 一括経路が数リリースに
        // わたり本番で安定稼働していることで検証済み。「disconnect が保留中の connect をキャンセルする」不変条件を、
        // トランスポートが実際に取り壊されたことを検証するフィクスチャで確かめる単体テストを後続で追加する価値がある。
        // 【補足】`Promise.race` で connect とタイムアウト用 Promise を競わせ、先に決着した方を採用する。
        // `Promise<never>` は「決して resolve しない（reject のみ）」ことを表す型。

        let timeoutId: NodeJS.Timeout | undefined;
        await Promise.race([
          client.connect(),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
              reject(
                new Error(
                  `MCP server '${serverName}' lazy connect timed out after ${timeoutMs}ms`,
                ),
              );
            }, timeoutMs);
          }),
        ]).finally(() => {
          if (timeoutId) clearTimeout(timeoutId);
        });
        // Record the fingerprint of the config this client connected with so a
        // later `discoverAllMcpToolsIncremental` can detect an in-place config
        // change. The reconcile guard skips a still-connected server whose
        // key is `undefined`; without this, a server first brought up by a lazy
        // resource read would silently ignore a subsequent edit.
        // このクライアントが接続した設定のフィンガープリントを記録し、後の `discoverAllMcpToolsIncremental` が
        // その場での設定変更を検出できるようにする。調整ガードはキーが `undefined` の接続中サーバーをスキップするので、
        // これがないと遅延リソース読み込みで最初に立ち上がったサーバーは後の編集を黙って無視してしまう。
        this.connectedConfigKeys.set(
          serverName,
          this.singleSessionConnectedKeyOf(serverName, serverConfig),
        );
        // start
        // the health monitor on a successful lazy spawn. Pre-fix
        // a lazy-spawned server that later disconnected (crash,
        // network) had no automatic reconnect path — the client
        // sat DISCONNECTED in `this.clients` until the next
        // readResource or incremental pass. Mirror the
        // `discoverMcpToolsForServerInternal` finally-block
        // pattern.
        // 遅延起動に成功したらヘルスモニタを開始する。修正前は、遅延起動したサーバーが後で切断（クラッシュ、
        // ネットワーク）しても自動再接続の経路がなく、次の readResource か incremental パスまでクライアントは
        // `this.clients` 内で DISCONNECTED のままだった。`discoverMcpToolsForServerInternal` の finally ブロックの
        // パターンに合わせる。
        this.startHealthCheck(serverName);
      } catch (err) {
        //
        // zombie slot leak + transport leak.
        //
        // A failed lazy spawn would otherwise permanently consume
        // a budget slot AND leave a never-CONNECTED client entry
        // in `this.clients` (which `getMcpClientAccounting`
        // correctly excludes from `total`, but the slot still
        // blocks other servers). Only release if THIS call did
        // the reservation — a reuse path with an already-tracked
        // client must not collateral-damage another caller's
        // slot.
        //
        // R9 #2: `connect()` may have established the transport
        // (spawned the stdio child / opened the socket) before
        // throwing on a later handshake step. Best-effort
        // `await client.disconnect()` closes that transport
        // before dropping the reference — mirrors the R7 #3 +
        // R8 #1 fixes in the discovery-side catch blocks.
        //
        // 日本語
        // ゾンビスロットのリーク + トランスポートのリーク対策。
        //
        // 失敗した遅延起動は、そのままだと予算スロットを恒久的に消費し、かつ一度も CONNECTED にならないクライアントの
        // エントリを `this.clients` に残す（`getMcpClientAccounting` は `total` から正しく除外するが、スロットは依然と
        // して他のサーバーを塞ぐ）。この呼び出しが予約した場合に限って解放する — 既に追跡中のクライアントを再利用する
        // 経路が、別の呼び出し元のスロットを巻き添えで壊してはならない。
        //
        // R9 #2: `connect()` は、後のハンドシェイク段階で例外を投げる前にトランスポートを確立（stdio 子プロセスを
        // 起動 / ソケットを開いた）しているかもしれない。参照を捨てる前にベストエフォートの
        // `await client.disconnect()` でそのトランスポートを閉じる — 発見側の catch ブロックにおける R7 #3 + R8 #1 の
        // 修正と対応する。
        if (weReservedSlot) {
          try {
            await client.disconnect();
          } catch {
            // best-effort transport cleanup
            // ベストエフォートのトランスポート後始末
          }
          this.releaseSlotName(serverName);
          this.clients.delete(serverName);
          this.eventEmitter?.emit('mcp-client-update', this.clients);
        }
        throw err;
      }

      // #13796: a lazily spawned server must also be discovered, or it stays
      // CONNECTED with zero registered tools for the rest of the session.
      // Best-effort and separately bounded — this read only needs a live
      // transport, so neither a `tools/list` slower than the spawn's budget
      // nor a server that advertises nothing (indistinguishable from a
      // transient list blip — see `listMcpResources`) may fail it.
      // #13796: 遅延起動したサーバーも発見しなければならない。さもないとセッションの残りの間、登録ツール 0 個で
      // CONNECTED のまま残る。ベストエフォートで別途上限付き — この読み込みに必要なのは生きたトランスポートだけ
      // なので、起動の予算より遅い `tools/list` も、何も公開しないサーバー（一時的な一覧の不調と区別できない —
      // `listMcpResources` 参照）も、読み込みを失敗させてはならない。
      await this.discoverBestEffortAfterLazySpawn(
        serverName,
        client,
        timeoutMs,
      );
    }

    return client.readResource(uri, options);
  }

  /**
   * Best-effort discovery for the `readResource` lazy-spawn path (#13796).
   *
   * Registers the freshly spawned server's tools, prompts and resources so it
   * isn't left CONNECTED-but-empty, while never failing the read that
   * triggered the spawn:
   *
   *   - bounded by the same `discoveryTimeoutMs` budget as the other spawn
   *     paths, so a hung `tools/list` can't fall back to its own 10-minute
   *     `MCP_DEFAULT_TIMEOUT_MSEC` default;
   *   - `preserveStatusOnFailure` keeps the client CONNECTED, because
   *     `discover()` otherwise flips it to DISCONNECTED on failure and
   *     `McpClient.readResource()` refuses to serve a non-CONNECTED client —
   *     which would convert this best-effort step back into a failed read,
   *     on a transport that is demonstrably alive.
   *
   * A failure is logged and swallowed, matching the bulk path's "callers
   * expect best-effort discovery" contract.
   *
   * 日本語
   * `readResource` の遅延起動経路向けのベストエフォートの発見（#13796）。
   *
   * 新たに起動したサーバーのツール・プロンプト・リソースを登録し、CONNECTED なのに空という状態を避ける。ただし、
   * 起動のきっかけとなった読み込みを決して失敗させない:
   *
   *   - 他の起動経路と同じ `discoveryTimeoutMs` の予算で上限を設けるので、ハングした `tools/list` が独自の 10 分の
   *     `MCP_DEFAULT_TIMEOUT_MSEC` 既定値に落ちることはない。
   *   - `preserveStatusOnFailure` でクライアントを CONNECTED のまま保つ。そうしないと `discover()` は失敗時に
   *     DISCONNECTED に切り替え、`McpClient.readResource()` は CONNECTED でないクライアントへの応答を拒むので、
   *     明らかに生きているトランスポート上で、このベストエフォートの段階が失敗した読み込みに逆戻りしてしまう。
   *
   * 失敗はログに出して握りつぶす。一括経路の「呼び出し側はベストエフォートの発見を期待している」契約に合わせる。
   */
  private async discoverBestEffortAfterLazySpawn(
    serverName: string,
    client: McpClient,
    timeoutMs: number,
  ): Promise<void> {
    try {
      await runWithTimeout(
        client.discover(this.cliConfig, { preserveStatusOnFailure: true }),
        timeoutMs,
        `discovery after lazy spawn of '${serverName}'`,
      );
    } catch (error) {
      // Log the error but don't throw: the read only needs a live transport.
      // エラーはログに出すが例外は投げない: 読み込みに必要なのは生きたトランスポートだけ。
      debugLogger.error(
        `Error during discovery after lazy spawn of '${serverName}': ${getErrorMessage(error)}`,
      );
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // T2.8: Runtime MCP server lifecycle (add / remove)
  // ────────────────────────────────────────────────────────────────────
  // T2.8: 実行時の MCP サーバーのライフサイクル（追加 / 削除）
  // 【補足】設定ファイルではなく、実行中にクライアント（SDK/daemon の API 等）から MCP サーバーを追加・削除する機能。
  // Config の「実行時オーバーレイ」に書き込み、設定ファイル由来のサーバーを上書き（shadow）することもある。

  /**
   * Add (or replace) a runtime MCP server, wiring:
   *   1. Config runtime overlay (shadow-over-settings detection)
   *   2. Budget guard (enforce throws, warn returns skipped)
   *   3. Pool acquire (or standalone McpClient connect + discover)
   *
   * Returns a result object describing what happened. Throws
   * `McpBudgetWouldExceedError` on hard-cap violations,
   * `McpServerSpawnFailedError` on transport failures,
   * `InvalidMcpConfigError` on bad config.
   *
   * 日本語
   * 実行時の MCP サーバーを追加（または置換）し、次を配線する:
   *   1. Config の実行時オーバーレイ（設定ファイルのサーバーを覆い隠すかの検出）
   *   2. 予算ガード（enforce は例外を投げ、warn はスキップ結果を返す）
   *   3. プールからの取得（またはプールなしの McpClient の connect + discover）
   *
   * 何が起きたかを表す結果オブジェクトを返す。上限違反では `McpBudgetWouldExceedError`、トランスポートの失敗では
   * `McpServerSpawnFailedError`、不正な設定では `InvalidMcpConfigError` を投げる。
   * 【補足】ifAbsent フラグ（RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG）付きの追加は、同名の実行時サーバーが既にあり
   * 互換でなければ 'runtime_name_conflict' でスキップする。同じフィンガープリントのプール接続が既にあれば
   * 再接続せずセッションの射影だけを更新する（冪等な置換）。
   */
  async addRuntimeMcpServer(
    name: string,
    config: MCPServerConfig,
    originatorClientId: string,
  ): Promise<AddRuntimeMcpServerResult> {
    this.cliConfig.assertGeneratedUiServerNotReplaced({ [name]: config });

    // Reject explicitly excluded servers
    // 明示的に除外されたサーバーは拒否する
    if (this.cliConfig.isMcpServerDisabled(name)) {
      throw new InvalidMcpConfigError(
        name,
        `server '${name}' is in excludedMcpServers and cannot be added at runtime`,
      );
    }

    debugLogger.info(
      `addRuntimeMcpServer: ${name} (transport=${mcpTransportOf(config)}, client=${originatorClientId})`,
    );

    // Validate config minimally: must have at least one transport field
    // 設定を最小限検証する: トランスポートのフィールドが少なくとも 1 つ必要
    const transport = mcpTransportOf(config);
    if (transport === 'unknown') {
      throw new InvalidMcpConfigError(
        name,
        'config must specify at least one of: command, url, httpUrl, tcp',
      );
    }

    // Detect shadow-over-settings
    // 設定ファイルのサーバーを覆い隠すかを検出する
    const settingsServers = this.cliConfig.getSettingsMcpServers() ?? {};
    const shadowedSettings = name in settingsServers;

    // Check for idempotent replace: same name + same fingerprint means
    // no pool churn needed. Compare against the existing pooled
    // connection (if any).
    // 冪等な置換かを確認する: 同じ名前 + 同じフィンガープリントならプールの入れ替えは不要。既存のプール接続
    // （あれば）と比較する。
    const newConnId = connectionIdOf(name, config);
    const ifAbsent =
      (config as MCPServerConfig & Record<string, unknown>)[
        RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG
      ] === true;
    if (ifAbsent) {
      const existingRuntimeConfig = this.cliConfig.getRuntimeMcpServers()[name];
      const existingIsIfAbsent =
        (
          existingRuntimeConfig as
            | (MCPServerConfig & Record<string, unknown>)
            | undefined
        )?.[RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG] === true;
      if (
        existingRuntimeConfig &&
        (!existingIsIfAbsent ||
          connectionIdOf(name, existingRuntimeConfig) !== newConnId)
      ) {
        return {
          name,
          skipped: true,
          reason: 'runtime_name_conflict',
        };
      }
    }
    const existingConn = this.pooledConnections.get(name);
    if (existingConn && existingConn.transportId === newConnId) {
      // Same fingerprint — refresh the session projection, then persist the
      // Config overlay. Refreshing first leaves the overlay untouched when
      // the refresh throws, mirroring the spawn-failure rollback below.
      // 同じフィンガープリント — セッションの射影を更新してから Config のオーバーレイを永続化する。先に更新することで、
      // 更新が例外を投げた場合にオーバーレイは手付かずのまま残る（下の起動失敗時のロールバックと対応）。
      existingConn.updateConfig(config);
      this.cliConfig.addRuntimeMcpServer(name, config);
      // Session-visible count, matching the standalone branch below: the
      // refresh above re-filtered the session, so the unfiltered snapshot
      // size would misreport what clients can actually invoke.
      // セッションから見えるツール数（下のプールなしの分岐と同じ）: 上の更新でセッションのフィルターがかけ直されたので、
      // フィルター前のスナップショットのサイズでは、クライアントが実際に呼び出せる数を誤って報告してしまう。
      const toolCount = this.toolRegistry.getToolsByServer(name).length;
      return {
        name,
        transport,
        replaced: false,
        shadowedSettings,
        toolCount,
        originatorClientId,
      };
    }

    // Budget guard — check using the appropriate budget layer
    // 予算ガード — 適切な予算の層で確認する
    const budget = this.pool?.getBudget();
    if (budget) {
      // Pool mode: use workspace budget
      // プールモード: ワークスペースの予算を使う
      const mode = budget.getMode();
      if (mode === 'enforce' || mode === 'warn') {
        // Only apply budget check if this is a genuinely NEW name
        // (not a re-add of the same name already holding a slot)
        // 本当に新しい名前の場合だけ予算チェックを適用する（既にスロットを持つ同名の再追加ではない場合）
        const reservation = budget.tryReserve(name);
        if (reservation === 'refused') {
          // Hard cap — enforce mode
          // 厳格な上限 — enforce モード
          throw new McpBudgetWouldExceedError(name);
        }
        // In warn mode, if the budget is at or above capacity and this
        // is a new reservation, return a soft refusal
        // warn モードで予算が容量以上かつ新規予約なら、穏やかな拒否（スキップ結果）を返す
        if (
          mode === 'warn' &&
          reservation === 'reserved' &&
          budget.getBudget() !== undefined &&
          budget.getReservedCount() > budget.getBudget()!
        ) {
          // Roll back the reservation — we're not actually spawning
          // 予約を取り消す — 実際には起動しないため
          budget.release(name);
          return {
            name,
            skipped: true,
            reason: 'budget_warning_only',
          };
        }
      }
    } else if (this.budgetMode !== 'off') {
      // Standalone mode: use manager-level budget
      // プールなしモード: マネージャー単位の予算を使う
      const reservation = this.tryReserveSlot(name);
      if (reservation === 'refused') {
        throw new McpBudgetWouldExceedError(name);
      }
      if (
        this.budgetMode === 'warn' &&
        reservation === 'reserved' &&
        this.clientBudget !== undefined &&
        this.reservedSlots.size > this.clientBudget
      ) {
        this.releaseSlotName(name);
        return {
          name,
          skipped: true,
          reason: 'budget_warning_only',
        };
      }
    }

    // Release existing connection for this name (if replacing with
    // different fingerprint)
    // この名前の既存接続を解放する（異なるフィンガープリントで置き換える場合）
    const replaced = this.pooledConnections.has(name) || this.clients.has(name);
    if (existingConn) {
      try {
        existingConn.release();
      } catch {
        /* best effort （ベストエフォート） */
      }
      this.pooledConnections.delete(name);
      this.purgeServerRegistries(name);
      this.stopHealthCheck(name);
    }
    const existingClient = this.clients.get(name);
    if (existingClient) {
      this.stopHealthCheck(name);
      try {
        await existingClient.disconnect();
      } catch {
        /* best effort （ベストエフォート） */
      }
      this.clients.delete(name);
      this.connectedConfigKeys.delete(name);
      this.purgeServerRegistries(name);
      // Do NOT releaseSlotName here — the budget slot carries over to
      // the new entry being spawned. Releasing + not re-reserving would
      // leave the running server unaccounted in the budget.
      // ここでは releaseSlotName しないこと — 予算スロットは起動する新しいエントリに引き継がれる。解放して再予約
      // しないと、稼働中のサーバーが予算上で計上されないままになる。
    }

    // Write the Config runtime overlay BEFORE spawning so
    // `getMcpServers()` reflects the new entry immediately (the pool
    // acquire + discover may read config for trust/filters).
    // 起動の前に Config の実行時オーバーレイを書き込み、`getMcpServers()` がすぐに新しいエントリを反映するように
    // する（プールの取得 + 発見が trust/フィルターのために設定を読む可能性がある）。
    this.cliConfig.addRuntimeMcpServer(name, config);

    // Acquire the transport
    // トランスポートを取得する
    let toolCount = 0;
    try {
      if (this.pool && !isSdkMcpServerConfig(config)) {
        // Pool mode: acquire through the shared pool
        // プールモード: 共有プール経由で取得する
        const sessionId = this.cliConfig.getSessionId();
        const promptRegistry = this.cliConfig.getPromptRegistry();
        const resourceRegistry = this.cliConfig.getResourceRegistry();
        const conn = await this.pool.acquire(
          name,
          config,
          sessionId,
          this.toolRegistry,
          promptRegistry,
          resourceRegistry,
        );
        this.pooledConnections.set(name, conn);
        toolCount = conn.toolsSnapshot.length;
      } else {
        // Standalone mode: create a per-session McpClient
        // プールなしモード: セッションごとの McpClient を作る
        const sdkCallback = isSdkMcpServerConfig(config)
          ? this.sendSdkMcpMessage
          : undefined;
        const client = new McpClient(
          name,
          config,
          this.toolRegistry,
          this.cliConfig.getPromptRegistry(),
          this.cliConfig.getWorkspaceContext(),
          this.cliConfig.getDebugMode(),
          sdkCallback,
        );
        this.clients.set(name, client);
        this.eventEmitter?.emit('mcp-client-update', this.clients);
        await client.connect();
        await client.discover(this.cliConfig);
        this.connectedConfigKeys.set(
          name,
          this.singleSessionConnectedKeyOf(name, config),
        );
        this.eventEmitter?.emit('mcp-client-update', this.clients);
        toolCount = this.toolRegistry.getToolsByServer(name).length;
      }
    } catch (err) {
      // Spawn failed — roll back Config overlay + budget reservation
      // 起動に失敗した — Config のオーバーレイと予算の予約をロールバックする
      this.cliConfig.removeRuntimeMcpServer(name);
      if (budget) {
        budget.release(name);
      } else if (this.budgetMode !== 'off') {
        this.releaseSlotName(name);
      }
      // Clean up any partial state (including tools/prompts/resources from a
      // partial discover) so a failed runtime add leaves nothing behind.
      // 中途半端な状態（途中まで進んだ発見によるツール/プロンプト/リソースを含む）を片付け、失敗した実行時追加が
      // 何も残さないようにする。
      this.purgeServerRegistries(name);
      this.pooledConnections.delete(name);
      removeMCPServerStatus(name);
      const failedClient = this.clients.get(name);
      if (failedClient) {
        try {
          await failedClient.disconnect();
        } catch {
          /* best effort （ベストエフォート） */
        }
      }
      this.clients.delete(name);
      this.connectedConfigKeys.delete(name);
      this.stopHealthCheck(name);
      this.eventEmitter?.emit('mcp-client-update', this.clients);

      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = message.includes('timed out');
      const exitCode =
        err instanceof Error && 'exitCode' in err
          ? (err as { exitCode?: number }).exitCode
          : undefined;
      throw new McpServerSpawnFailedError(name, {
        exitCode,
        stderr: message,
        timeout: isTimeout,
      });
    }

    return {
      name,
      transport,
      replaced,
      shadowedSettings,
      toolCount,
      originatorClientId,
    };
  }

  /**
   * Remove a runtime MCP server previously added via
   * `addRuntimeMcpServer`. Drops the Config overlay, releases the
   * pool connection (or disconnects the standalone client), and
   * releases the budget slot.
   *
   * Idempotent: returns `{skipped: true, reason: 'not_present'}` when
   * no runtime entry exists for `name`.
   *
   * 日本語
   * `addRuntimeMcpServer` で以前追加した実行時の MCP サーバーを削除する。Config のオーバーレイを外し、プール接続を
   * 解放（またはプールなしのクライアントを切断）し、予算スロットを解放する。
   *
   * 冪等: `name` に対する実行時エントリが無ければ `{skipped: true, reason: 'not_present'}` を返す。
   * 【補足】設定ファイル由来のサーバーを覆い隠していた場合、オーバーレイを外すと設定ファイル側の定義が再び有効に
   * なる（wasShadowingSettings で呼び出し側に伝える）。ただしここでは再接続は行わない【推測】。
   */
  async removeRuntimeMcpServer(
    name: string,
    originatorClientId: string,
  ): Promise<RemoveRuntimeMcpServerResult> {
    // Check whether this name is a runtime entry
    // Config.removeRuntimeMcpServer returns true only if the entry was
    // in the runtime map.
    // この名前が実行時エントリかを確認する。Config.removeRuntimeMcpServer は、エントリが実行時マップにあった
    // 場合にだけ true を返す。
    const wasRuntime = this.cliConfig.removeRuntimeMcpServer(name);
    if (!wasRuntime) {
      return { name, skipped: true, reason: 'not_present' };
    }

    // Detect whether this was shadowing a settings-layer entry
    // 設定層のエントリを覆い隠していたかを検出する
    const settingsServers = this.cliConfig.getSettingsMcpServers() ?? {};
    const wasShadowingSettings = name in settingsServers;

    // Release pool connection (identity-check prevents race with concurrent add)
    // プール接続を解放する（同一性チェックで並行する追加との競合を防ぐ）
    const poolConn = this.pooledConnections.get(name);
    if (poolConn) {
      try {
        poolConn.release();
      } catch {
        /* best effort （ベストエフォート） */
      }
      if (this.pooledConnections.get(name) === poolConn) {
        this.pooledConnections.delete(name);
      }
    }

    // Disconnect standalone client
    // プールなしのクライアントを切断する
    const client = this.clients.get(name);
    if (client) {
      try {
        await client.disconnect();
      } catch {
        /* best effort （ベストエフォート） */
      }
      this.clients.delete(name);
      this.eventEmitter?.emit('mcp-client-update', this.clients);
    }

    // Cleanup: tool registry, prompts, resources, status, health check,
    // diagnostics (mirrors removeServer)
    // 後始末: ツールレジストリ、プロンプト、リソース、状態、ヘルスチェック、診断情報（removeServer と対応）
    this.purgeServerRegistries(name);
    removeMCPServerStatus(name);
    this.stopHealthCheck(name);
    this.consecutiveFailures.delete(name);
    this.isReconnecting.delete(name);
    this.connectedConfigKeys.delete(name);
    this.dropRefusalEntry(name);

    // Release budget slot
    // 予算スロットを解放する
    const budget = this.pool?.getBudget();
    if (budget) {
      budget.release(name);
    } else if (this.budgetMode !== 'off') {
      this.releaseSlotName(name);
    }

    return {
      name,
      removed: true,
      wasShadowingSettings,
      originatorClientId,
    };
  }
}

// ────────────────────────────────────────────────────────────────────
// T2.8: Result types for runtime MCP server add/remove
// ────────────────────────────────────────────────────────────────────
// T2.8: 実行時の MCP サーバー追加/削除の結果型
// 【補足】いずれも「成功」と「スキップ」のユニオン型。呼び出し側は `'skipped' in result` などで判別する
// （Java なら sealed interface + 実装クラスで表すところを、TypeScript ではオブジェクト型のユニオンで表す）。

export type AddRuntimeMcpServerResult =
  | {
      name: string;
      transport: McpTransportKind;
      replaced: boolean;
      shadowedSettings: boolean;
      toolCount: number;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

export type RemoveRuntimeMcpServerResult =
  | {
      name: string;
      removed: true;
      wasShadowingSettings: boolean;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'not_present';
    };

// Re-export error classes for convenience
// 利便性のためエラークラスを再エクスポートする
export {
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
  InvalidMcpConfigError,
} from './mcp-errors.js';
