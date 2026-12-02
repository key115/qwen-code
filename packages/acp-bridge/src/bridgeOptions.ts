/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `BridgeOptions` and the daemon-host injection seam (`DaemonStatusProvider`)
 * for the ACP bridge factory. Lifted to `@qwen-code/acp-bridge` so the
 * bridge package owns the construction contract independently of
 * `cli/src/serve/`.
 *
 * 日本語
 * ACP ブリッジのファクトリに渡す `BridgeOptions` と、デーモンホスト側の差し込み口
 * （`DaemonStatusProvider`）。ブリッジパッケージが `cli/src/serve/` から独立して構築時の契約を
 * 所有できるよう、`@qwen-code/acp-bridge` に移してある。
 */

// 【補足】このファイルの役割: ACP ブリッジ（デーモン `qwen serve` と、`qwen --acp` で起動される
// エージェント子プロセスとの仲介役）を作るときの「設定・依存注入（DI）用の型」をまとめた定義集。
// - 中心は `BridgeOptions`。packages/acp-bridge/src/bridge.ts の createAcpSessionBridge(opts) が受け取る。
// - 主な生成元: packages/cli/src/serve/run-qwen-serve.ts（本番デーモン）と
//   packages/cli/src/serve/server.ts（createServeApp の既定ブリッジ）。テストも直接組み立てる。
// - 処理（関数）は持たず、型（interface / type）と少数の定数（上限値、ツール名・エラーコードの集合）だけ。
//   後半は子プロセス（エージェント）からデーモンへ逆向きに頼む機能（サブセッション作成、cron 登録、
//   Channel 配信、ライブ画面取得など）のコールバック型が並ぶ。
// - 多くのフィールドは省略可能（`?:`）で、省略時はブリッジ側の既定値が使われる。Java でいえば
//   Builder パターンで任意設定を持つ設定オブジェクトに近い。関数型のフィールドは
//   コールバック（Java の関数型インターフェース／ラムダ）で、ホスト（cli）の機能をブリッジへ注入する。

import type {
  ApprovalMode,
  DaemonBridgeTelemetryMetrics,
  SubSessionWorkspaceBinding,
} from '@qwen-code/qwen-code-core';
import {
  MAX_SUB_SESSION_PROMPT_CHARS,
  MAX_SUB_SESSION_WORKSPACE_CHARS,
} from '@qwen-code/qwen-code-core/subSessionConstants';
import type { SessionExecutionEngine } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import type { ChannelFactory } from './channel.js';
import type { PermissionPolicy } from './permission.js';
import type { PermissionAuditPublisher } from './permissionMediator.js';
import type { ServePreflightCell, ServeWorkspaceEnvStatus } from './status.js';
import type { BridgeFileSystem } from './bridgeFileSystem.js';
import type { JournalGrowthSessionLimit } from './replayWindowLimits.js';
import type { PromptLedgerRecord } from './prompt-ledger.js';
import type {
  BridgeSpawnRequest,
  BridgeRestoreSessionRequest,
} from './bridgeTypes.js';
import type { WorkflowAncestorTrustHandler } from './workflow-ancestor-trust.js';

// 【補足】セッションを動かす実行エンジンの種類（legacy / managed など）。core 側の型の別名。
export type BridgeExecutionEngine = SessionExecutionEngine;
// The ACP host writes this receipt and the Bridge checks it: one definition.
// ACP ホストがこの受領印（receipt）を書き込み、ブリッジがそれを確認する: 定義は 1 か所だけにする。
export { SESSION_EXECUTION_ENGINE_META_KEY } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';

// 【補足】どの実行エンジンで動かすかを選ぶとき（BridgeOptions.executionEngines.select）に渡される文脈。
// 交差型（`A & (B | C)`）: 共通フィールド daemonOwnedStandalone に加え、operation の値によって
// request の型が変わる判別可能ユニオン（discriminated union）。`operation === 'spawn'` で分岐すると
// TypeScript が request を BridgeSpawnRequest に自動で絞り込む（Java の sealed interface ＋ パターンマッチに近い）。
export type BridgeExecutionSelection = {
  readonly daemonOwnedStandalone: boolean;
} & (
  | {
      readonly operation: 'spawn';
      readonly request: Readonly<BridgeSpawnRequest>;
    }
  | {
      readonly operation: 'load' | 'resume';
      readonly request: Readonly<BridgeRestoreSessionRequest>;
    }
);

/**
 * Sink for serve-level diagnostic lines (set by the cli daemon logger).
 * When provided, the bridge tees `writeServeDebugLine` output through
 * this callback alongside the existing stderr write — used by
 * runQwenServe to capture them in the daemon log file. The bridge
 * does not own a file logger itself; this is a pure pass-through hook.
 *
 * 日本語
 * serve レベルの診断行の受け口（cli のデーモンロガーが設定する）。指定されると、ブリッジは
 * `writeServeDebugLine` の出力を既存の stderr 書き込みと並行してこのコールバックにも流す（tee）—
 * runQwenServe がデーモンのログファイルに記録するために使う。ブリッジ自身はファイルロガーを
 * 持たず、これは純粋な受け渡し用フックである。
 */
export type DiagnosticLineSink = (
  line: string,
  level?: 'info' | 'warn' | 'error',
) => void;

/**
 * Append-only sink for the per-session prompt terminal ledger. The bridge
 * owns only the writes (best-effort, synchronous so the daemon-shutdown
 * flush lands before process exit); path resolution, reads, and cold-load
 * reconciliation live in the serve layer, which knows the session storage
 * layout. Keeping this a bare callable seam means the bridge needs no
 * filesystem layout knowledge and no core dependency for ledger paths.
 *
 * 日本語
 * セッションごとの「プロンプト終端台帳（prompt terminal ledger）」への追記専用の受け口。
 * ブリッジが担うのは書き込みだけ（ベストエフォートで、デーモン終了時のフラッシュがプロセス終了前に
 * 確実に終わるよう同期的に行う）。パスの決定、読み込み、コールドロード時の突き合わせ
 * （reconciliation）は、セッションの保存レイアウトを知っている serve 層が担当する。これを
 * 素朴な呼び出し可能な差し込み口に留めることで、ブリッジはファイルシステムのレイアウトも、
 * 台帳パスのための core への依存も持たずに済む。
 *
 * 【補足】台帳は「どのプロンプトが受け付けられ、どう終わったか」の記録で、デーモンがクラッシュ
 * した後に再読み込みしたとき、実行途中だったプロンプトを判定するのに使う【推測】。
 * Sync（同期 I/O）なのは、終了処理中に非同期処理を待てないことがあるため。
 */
export interface PromptLedgerSink {
  appendSync(sessionId: string, record: PromptLedgerRecord): void;
  /**
   * Uuid of the transcript's last record right now, or `undefined` when
   * there is no transcript evidence (fresh session, unreadable file). The
   * bridge stamps it into the `in_flight` record at admission as the
   * dispatch marker; best-effort — a failure or absence only degrades
   * cold-load reconciliation back to its marker-less evidence chain.
   *
   * 日本語
   * 現時点のトランスクリプト（会話記録）の最後のレコードの UUID。トランスクリプトの証拠が無い
   * 場合（新規セッション、読めないファイル）は `undefined`。ブリッジは受け付け時にこれを
   * ディスパッチの目印として `in_flight` レコードに刻む。ベストエフォートであり、失敗や欠落は
   * コールドロード時の突き合わせを目印無しの証拠チェーンに戻すだけ。
   * 【補足】メソッド名の後の `?` は「このメソッドは実装しなくてもよい」という省略可能メソッドの宣言。
   */
  transcriptTailUuid?(sessionId: string): string | undefined;
}

// 【補足】新規セッション（spawn/load/resume/branch）を受け入れてよいかを判定する際の文脈情報。
// 下の BridgeFreshSessionAdmission コールバックに渡される。
export interface BridgeFreshSessionAdmissionContext {
  readonly operation: 'spawn' | 'load' | 'resume' | 'branch';
  readonly workspaceCwd: string;
  readonly sessionId?: string;
  readonly sourceSessionId?: string;
}

// 【補足】受け入れ判定で確保した「枠」。セッション作成が失敗・終了したら release() で返却する
// （セマフォの acquire/release に相当）。
export interface BridgeFreshSessionReservation {
  release(): void;
}

// 【補足】新規セッション受け入れ判定のコールバック型。デーモン全体のセッション上限や負荷監視を
// ブリッジの外から注入する（本番は packages/cli/src/serve/total-session-admission.ts の admit()）。
// 枠を確保できたら Reservation を返し、拒否するときは WorkspaceDrainingError /
// SystemOverloadedError / TotalSessionLimitExceededError を投げる。
// 戻り値型に undefined を含むのは、枠の追跡が不要な実装を許すため【推測】。
// ブリッジ側は session-control-plane.ts の reserveFreshSession() から呼ぶ。
export type BridgeFreshSessionAdmission = (
  context: BridgeFreshSessionAdmissionContext,
) => BridgeFreshSessionReservation | undefined;

// 【補足】セッションがブリッジに登録された／取り除かれたことを通知するイベント。
// `type` の値で判別するユニオン型。ホスト（run-qwen-serve.ts の sessionLifecycle）が
// デーモン全体のセッション台帳を更新するのに使う。
export type BridgeSessionLifecycleEvent =
  | {
      readonly type: 'registered';
      readonly sessionId: string;
      readonly workspaceCwd: string;
      readonly reason: string;
    }
  | {
      readonly type: 'removed';
      readonly sessionId: string;
      readonly workspaceCwd: string;
      readonly reason: string;
    };

export type BridgeSessionLifecycle = (
  event: BridgeSessionLifecycleEvent,
) => void;

/**
 * Allocates monotonically increasing Channel epochs for one canonical
 * workspace. Daemon hosts reuse the same source across runtime replacement;
 * standalone Bridge users may omit it and receive a Bridge-local source.
 *
 * 日本語
 * 1 つの正規化済みワークスペースについて、単調増加するチャネルのエポック（epoch: 世代番号）を
 * 払い出す。デーモンホストはランタイムを置き換えても同じソースを使い回す。単独で使う Bridge の
 * 利用者は省略でき、その場合は Bridge ローカルのソースが使われる。
 *
 * 【補足】チャネル（子プロセス）を作り直すたびに番号を進め、古い世代から遅れて届いた応答や
 * イベントを識別・破棄できるようにするための仕組み。
 */
export interface BridgeRuntimeEpochSource {
  current(): number;
  allocate(): number;
}

// 【補足】MCP の OAuth 認証を開始してよいかを判定するコールバック。OAuth のコールバック用ポートは
// プロセス全体で 1 つなので、同時に 1 つの認証しか走らせられない。許可されたら解放用の関数
// （`() => void`）を返し、使用中なら undefined を返す（→ session-control-plane.ts の
// manageMcpServer() が McpAuthenticationInProgressError を投げる）。
export type BridgeMcpAuthenticationAdmission = (
  workspaceCwd: string,
  serverName: string,
) => (() => void) | undefined;

/**
 * Trusted child-to-daemon request made immediately before a tool executor.
 * `sessionId` and `promptId` are revalidated by BridgeClient against its
 * runtime-owned active entry before this reaches the host handler.
 *
 * 日本語
 * ツール実行器（tool executor）の直前に、子プロセスからデーモンへ送られる信頼済みの要求。
 * `sessionId` と `promptId` は、これがホストのハンドラーに届く前に、BridgeClient が
 * ランタイム所有の実行中エントリーと照合して再検証する。
 *
 * 【補足】エージェントがシェルなどのツールを実行する直前に、デーモン側のポリシー
 * （packages/acp-bridge/src/externalToolGuard.ts 関連）で実行可否を最終確認するための要求。
 * 子プロセスの自己申告をそのまま信じないよう、ID はブリッジ側で照合し直す。
 */
export interface ExternalToolGuardPrepareRequest {
  readonly sessionId: string;
  /**
   * Runtime-owned active-prompt binding. Absent for context-less shell
   * checks: subagent reasoning loops, cron turns, background notifications,
   * and resumed background agents run without an invocation context by
   * design. A host policy that requires a live prompt must fail closed when
   * the binding is missing.
   *
   * 日本語
   * ランタイムが所有する、実行中プロンプトとの紐付け。文脈を持たないシェル確認では存在しない:
   * サブエージェントの推論ループ、cron のターン、バックグラウンド通知、再開されたバックグラウンド
   * エージェントは、設計上、呼び出し文脈なしで動く。実行中のプロンプトを必須とするホストの
   * ポリシーは、紐付けが無いときは安全側に倒して（fail closed）拒否しなければならない。
   */
  readonly promptId?: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Child-runtime provenance, not a model argument or an OS credential. （子ランタイム由来の来歴情報（権限確認済みか）。モデルの引数でも OS の資格情報でもない。） */
  readonly permissionChecked?: boolean;
  /** Daemon-owned current session working directory. （デーモンが所有する、セッションの現在の作業ディレクトリ。） */
  readonly effectiveCwd?: string;
  /**
   * Directory the child will actually run the tool in, when it differs from
   * the session's own. Untrusted: the host validates it against state it
   * owns before using it as a containment basis.
   *
   * 日本語
   * セッション自身のものと異なる場合に、子プロセスが実際にツールを実行するディレクトリ。
   * 信頼できない値: ホストは封じ込め（containment）の基準として使う前に、自分が所有する状態と
   * 照らして検証する。
   */
  readonly invocationCwd?: string;
}

// 【補足】ガードの判定結果。`allowed` の true/false で判別するユニオン型で、拒否時のみ理由を持てる。
export type ExternalToolGuardPrepareResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason?: string };

// 【補足】ホスト（cli）が実装する非同期のガード関数の型。BridgeOptions.externalToolGuard として注入される。
export type ExternalToolGuardHandler = (
  request: ExternalToolGuardPrepareRequest,
) => Promise<ExternalToolGuardPrepareResult>;

/**
 * Optional injection seam for daemon-host-specific status cells —
 * `process.env` snapshots and the daemon-side preflight checks
 * (Node version, CLI entry path, ripgrep, git, npm, workspace dir).
 *
 * The bridge is intentionally agnostic about how its host computes
 * these cells; production `qwen serve` provides
 * `cli/src/serve/daemon-status-provider.ts` which wraps
 * `buildEnvStatusFromProcess` + `buildDaemonPreflightCells`. Future
 * Mode A / in-process consumers may omit the provider entirely; the
 * bridge falls back to idle placeholders so `getWorkspaceEnvStatus`
 * and the daemon half of `getWorkspacePreflightStatus` stay
 * queryable without coupling the bridge to `process.*` state.
 *
 * Scope is intentionally narrow — strictly the two daemon-host
 * cells the bridge currently delegates. NOT a generic logger /
 * metrics seam; new injection needs should go through their own
 * typed interfaces.
 *
 * 日本語
 * デーモンホスト固有のステータス項目（cell）のための、任意の差し込み口 —
 * `process.env` のスナップショットと、デーモン側の事前チェック（preflight）
 * （Node のバージョン、CLI のエントリパス、ripgrep、git、npm、ワークスペースのディレクトリ）。
 *
 * ブリッジは、ホストがこれらの項目をどう計算するかに意図的に関知しない。本番の `qwen serve` は
 * `buildEnvStatusFromProcess` と `buildDaemonPreflightCells` をラップした
 * `cli/src/serve/daemon-status-provider.ts` を提供する。将来の Mode A／同一プロセス内の利用者は
 * プロバイダーを丸ごと省略してよく、その場合ブリッジはアイドル状態のプレースホルダーに
 * フォールバックするので、ブリッジを `process.*` の状態に結び付けずに `getWorkspaceEnvStatus` と
 * `getWorkspacePreflightStatus` のデーモン側半分を照会できる。
 *
 * 範囲は意図的に狭い — ブリッジが現在委譲している 2 つのデーモンホスト項目だけ。汎用の
 * ロガー／メトリクス用の差し込み口ではない。新たな注入が必要なら、それぞれ専用の型付き
 * インターフェースを通すこと。
 */
export interface DaemonStatusProvider {
  /**
   * Snapshot of the daemon-host process environment for the bound
   * workspace. Reads `process.versions`, runtime / sandbox / proxy
   * state, and presence-only env-var checks. Returns a full
   * `ServeWorkspaceEnvStatus` envelope so the bridge can pass it
   * through to the route handler verbatim — the wire shape is
   * unchanged from pre-injection behavior.
   *
   * 日本語
   * 紐付いたワークスペースに対する、デーモンホストのプロセス環境のスナップショット。
   * `process.versions`、ランタイム／サンドボックス／プロキシの状態、存在有無だけを見る環境変数
   * チェック（値は読まない）を読む。完全な `ServeWorkspaceEnvStatus` の封筒（envelope）を返すので、
   * ブリッジはそれをそのままルートハンドラーへ渡せる — 通信上の形は注入導入前と変わらない。
   *
   * @param boundWorkspace canonicalized workspace path the daemon
   *   is bound to (the same value as `BridgeOptions.boundWorkspace`).
   *   （デーモンが紐付いている正規化済みワークスペースのパス。`BridgeOptions.boundWorkspace` と同じ値。）
   * @param acpChannelLive whether an ACP child is currently up.
   *   Drives the `acpChannelLive` field on the returned envelope so
   *   SDK consumers can render a clear "daemon up but child not
   *   spawned yet" state. The bridge owns this state and passes it
   *   in; the provider does not need to introspect bridge internals.
   *   （ACP 子プロセスが現在起動しているか。返す封筒の `acpChannelLive` に反映され、SDK 利用側は
   *   「デーモンは起動済みだが子プロセスはまだ」という状態を明確に表示できる。この状態はブリッジが
   *   所有して渡すので、プロバイダーがブリッジ内部を覗く必要はない。）
   */
  getEnvStatus(
    boundWorkspace: string,
    acpChannelLive: boolean,
  ): Promise<ServeWorkspaceEnvStatus>;

  /**
   * Daemon-host preflight cells: Node version, CLI entry path,
   * workspace directory existence, ripgrep / git / npm
   * availability. The implementation typically runs each cell via
   * `Promise.allSettled` so a single failing check doesn't poison
   * the whole result.
   *
   * Returns ONLY the daemon-host cells; the ACP-level cells (auth,
   * mcp_discovery, skills, providers, tool_registry, egress) are
   * fetched separately by the bridge through the ACP child's
   * extMethod RPC. The bridge stitches the two halves together for
   * `getWorkspacePreflightStatus`.
   *
   * 日本語
   * デーモンホストの事前チェック項目: Node のバージョン、CLI のエントリパス、ワークスペース
   * ディレクトリの存在、ripgrep / git / npm が使えるか。実装は通常、各項目を `Promise.allSettled`
   * で実行し、1 つのチェックの失敗が結果全体を台無しにしないようにする。
   *
   * 返すのはデーモンホストの項目だけ。ACP レベルの項目（auth、mcp_discovery、skills、providers、
   * tool_registry、egress）は、ブリッジが ACP 子プロセスの extMethod RPC で別途取得する。ブリッジは
   * `getWorkspacePreflightStatus` のために 2 つの半分をつなぎ合わせる。
   *
   * 【補足】`Promise.allSettled` は全 Promise の成功・失敗を待って結果を配列で返す（1 つでも失敗すると
   * 即 reject する `Promise.all` との違い）。
   *
   * @param boundWorkspace canonicalized workspace path; cells like
   *   `workspace_dir` stat this path to check existence.
   *   （正規化済みワークスペースのパス。`workspace_dir` などの項目はこのパスを stat して存在を確認する。）
   */
  getDaemonPreflightCells(
    boundWorkspace: string,
  ): Promise<ServePreflightCell[]>;
}

// 【補足】テレメトリ（OpenTelemetry のスパン等）に付ける属性の型。キーは文字列、値はプリミティブのみ。
// `Record<K, V>` は Java の Map<K, V> に相当する TypeScript の組み込み型（オブジェクトリテラル）。
export type BridgeTelemetryAttributes = Record<
  string,
  string | number | boolean
>;

export type BridgeTelemetryMetrics = DaemonBridgeTelemetryMetrics;

// 【補足】ブリッジが使うテレメトリ（分散トレース・イベント・メトリクス）の差し込み口。
// - captureContext / runWithContext: 非同期処理をまたいでトレース文脈を引き継ぐ（コールバックやキューで
//   処理が後回しになっても、同じトレースに紐付くようにする）。
// - withSpan: fn の実行を 1 つのスパンで囲む。ジェネリクス `<T>` で fn の戻り値型をそのまま返す。
// - injectPromptContext: ACP 子プロセスへ送る要求の `_meta` にトレース文脈を埋め込む（名前に反し、
//   プロンプト以外の ACP 要求にも使われる。session-control-plane.ts の newSession 呼び出し等）。
// 省略時はブリッジ側で何もしない実装（no-op）が使われる（BridgeOptions.telemetry 参照）。
export interface BridgeTelemetry {
  captureContext(): unknown;
  runWithContext<T>(captured: unknown, fn: () => Promise<T>): Promise<T>;
  withSpan<T>(
    operation: string,
    attributes: BridgeTelemetryAttributes,
    fn: () => Promise<T>,
  ): Promise<T>;
  setActiveSpanAttributes?(attributes: BridgeTelemetryAttributes): void;
  event(name: string, attributes: BridgeTelemetryAttributes): void;
  injectPromptContext<T extends object>(request: T): T;
  metrics?: BridgeTelemetryMetrics;
}

/**
 * Construction options for `createAcpSessionBridge`. Most fields are
 * tuning knobs with sensible defaults; `boundWorkspace` is the only
 * strictly-required field. See per-field JSDoc for caller contract.
 *
 * 日本語
 * `createAcpSessionBridge` の構築オプション。ほとんどのフィールドは妥当な既定値を持つ調整用の
 * つまみで、厳密に必須なのは `boundWorkspace` だけ。呼び出し側の約束事は各フィールドの JSDoc を参照。
 *
 * 【補足】packages/acp-bridge/src/bridge.ts の createAcpSessionBridge(opts) に渡され、
 * 実処理の大半は packages/acp-bridge/src/session-control-plane.ts が `opts.xxx` として参照する。
 * 本番では packages/cli/src/serve/run-qwen-serve.ts が CLI フラグや settings から値を組み立てる。
 */
export interface BridgeOptions {
  /** Captured owner runtime for saved webpage bytes and references. （保存済みウェブページのバイト列と参照のために取り込んだ、所有者ランタイムのベースディレクトリ。） */
  artifactSnapshotRuntimeBaseDir?: string;
  /**
   * Optional lazy resolver for the workspace's configured `worktree.root`
   * setting, forwarded to `SessionArtifactStore` so custom dot-prefixed
   * worktree roots do not trip the skipped-directory gate.
   *
   * 日本語
   * ワークスペースで設定された `worktree.root` を遅延評価で解決する任意の関数。`SessionArtifactStore` に
   * 渡され、ドットで始まる独自のワークツリールートが「スキップ対象ディレクトリ」の判定に
   * 引っかからないようにする。
   * 【補足】戻り値型が `string | undefined | Promise<...>` なので、同期・非同期どちらの実装も許す。
   */
  resolveWorktreeRoot?: () => string | undefined | Promise<string | undefined>;
  /**
   * Runtime-owned directory for persistent session attachment bytes. Daemon
   * callers provide a workspace-scoped directory under the Qwen runtime temp
   * root. Direct embedded callers may omit it for process-local storage.
   *
   * 日本語
   * セッションの添付ファイル（attachment）のバイト列を永続化する、ランタイム所有のディレクトリ。
   * デーモンの呼び出し元は Qwen ランタイムの一時ルート配下にワークスペース単位のディレクトリを
   * 渡す。直接組み込む呼び出し元は省略でき、その場合はプロセスローカルな保存になる。
   */
  sessionAttachmentsRoot?: string;
  /**
   * Fallback root for reading session attachments stored before
   * `sessionAttachmentsRoot` was reconfigured (e.g. the previous default
   * directory). Writes always go to `sessionAttachmentsRoot`; reads and
   * removes that miss there consult this root so existing attachments
   * survive a root switch.
   *
   * 日本語
   * `sessionAttachmentsRoot` が設定し直される前に保存された添付ファイルを読むための
   * フォールバック用ルート（例: 以前の既定ディレクトリ）。書き込みは常に `sessionAttachmentsRoot` へ
   * 行い、そこで見つからなかった読み込み・削除だけがこのルートを参照するので、ルートを切り替えても
   * 既存の添付ファイルが失われない。
   */
  sessionAttachmentsFallbackRoot?: string;
  /**
   * `single` shares one session per workspace across HTTP
   * clients (live-collaboration default); `thread` gives each `spawnOrAttach`
   * call its own session for strict isolation.
   *
   * Daemon-wide default. Per-request callers can override via
   * `BridgeSpawnRequest.sessionScope` — the override wins and the
   * daemon-wide value acts only as the fallback when the request
   * omits the field. See the `session_scope_override` capability on
   * `/capabilities.features` for negotiation.
   * Reference:
   * https://github.com/QwenLM/qwen-code/pull/3889#issuecomment-4427875644
   *
   * 日本語
   * `single` はワークスペースごとに 1 つのセッションを HTTP クライアント間で共有する
   * （ライブ共同作業向けの既定）。`thread` は `spawnOrAttach` の呼び出しごとに専用のセッションを
   * 与え、厳密に分離する。
   *
   * デーモン全体の既定値。リクエストごとに `BridgeSpawnRequest.sessionScope` で上書きでき、
   * 上書きが優先される — デーモン全体の値はリクエストがこのフィールドを省略したときの
   * フォールバックとしてのみ働く。ネゴシエーションについては `/capabilities.features` の
   * `session_scope_override` 機能（capability）を参照。
   * 参考: 上記 URL。
   */
  sessionScope?: 'single' | 'thread';
  /** Channel factory; defaults to spawning `qwen --acp` as a child process. （チャネルのファクトリ。既定では `qwen --acp` を子プロセスとして起動する。） */
  channelFactory?: ChannelFactory;
  /**
   * Server-owned selection; restore must use verified durable ownership.
   * （サーバー側が所有する実行エンジンの選択。復元時は検証済みの永続的な所有情報を使わなければならない。）
   *
   * 【補足】指定するとブリッジは「ペア（paired）Bridge」になり、legacy と managed の 2 種類の
   * チャネルファクトリを持って、セッションごとに select() でどちらを使うかを決める。
   * bridgeErrors.ts の「paired Bridge」に関する隔離（quarantine）の説明はこの構成を指す。
   */
  executionEngines?: {
    legacy: ChannelFactory;
    managed: ChannelFactory;
    select(
      context: BridgeExecutionSelection,
    ): BridgeExecutionEngine | Promise<BridgeExecutionEngine>;
  };
  /**
   * How long a quarantined channel of a paired Bridge may drain before its
   * running turns are cancelled and it is terminated. Measured once from the
   * start of the quarantine and never extended by activity. Defaults to five
   * minutes. Validated on every Bridge, but only a Bridge with
   * `executionEngines` quarantines this way.
   *
   * 日本語
   * ペア Bridge の隔離されたチャネルが、実行中のターンを cancel されて終了させられるまでに
   * 排出（drain）してよい時間。隔離の開始時点から一度だけ計測し、活動があっても延長しない。
   * 既定は 5 分。すべての Bridge で値は検証されるが、このように隔離するのは `executionEngines` を
   * 持つ Bridge だけ。
   */
  quarantineDrainTimeoutMs?: number;
  /** Workspace-scoped epoch source shared across Bridge replacement. （Bridge が置き換えられても共有される、ワークスペース単位のエポック払い出し元。） */
  runtimeEpochSource?: BridgeRuntimeEpochSource;
  /** Daemon-global admission for the process-wide MCP OAuth callback port. （プロセス全体で 1 つの MCP OAuth コールバック用ポートに対する、デーモン全体での受け入れ判定。） */
  acquireMcpAuthentication?: BridgeMcpAuthenticationAdmission;
  /** How long to wait for the child's `initialize` reply before giving up. （子プロセスからの `initialize` 応答を諦めるまで待つ時間（ミリ秒）。） */
  initializeTimeoutMs?: number;
  /**
   * How long to wait for `session/load` and `session/resume`. Defaults to
   * 60 seconds; an explicitly configured `initializeTimeoutMs` can raise it,
   * but never lower it.
   *
   * 日本語
   * `session/load` と `session/resume` を待つ時間。既定は 60 秒。明示的に設定された
   * `initializeTimeoutMs` はこれを引き上げることはあっても、引き下げることはない。
   * 【補足】タイムアウト時は SessionRestoreTimeoutError（status.ts）となる。放棄された処理の後始末が
   * 確定するまで、同じ ID への再要求は RestoreInProgressError（awaiting_abandoned_cleanup）で拒否されうる。
   */
  sessionRestoreTimeoutMs?: number;
  /**
   * Cap on concurrent live sessions. `spawnOrAttach` calls that would
   * cross this throw `SessionLimitExceededError`; attaches to an
   * existing session (same workspace under `single` scope) are not
   * counted. `0` / `Infinity` disable the cap. Defaults to 32 — see
   * `ServeOptions.maxSessions` for the rationale.
   *
   * 日本語
   * 同時に稼働するセッション数の上限。これを超える `spawnOrAttach` 呼び出しは
   * `SessionLimitExceededError` を投げる。既存セッションへのアタッチ（`single` スコープで同じ
   * ワークスペース）は数えない。`0` / `Infinity` で上限を無効化する。既定は 32 — 理由は
   * `ServeOptions.maxSessions` を参照。
   */
  maxSessions?: number;
  /**
   * Host-level admission hook for fresh session creation across runtimes.
   * Must be synchronous so callers can reserve before any async child or ACP
   * side effect starts. Attaches bypass this hook.
   *
   * 日本語
   * ランタイムをまたいだ新規セッション作成に対する、ホストレベルの受け入れフック。
   * 非同期の子プロセス起動や ACP の副作用が始まる前に枠を予約できるよう、同期関数でなければならない。
   * アタッチはこのフックを通らない。
   * 【補足】同期である理由: await を挟むとその間に別の要求が割り込み、上限チェックと予約の間に
   * 競合（check-then-act の競合）が起きるため。Node.js はシングルスレッドなので、await の無い
   * 同期区間は他の処理に割り込まれない。
   */
  freshSessionAdmission?: BridgeFreshSessionAdmission;
  /**
   * Host-level live session owner callback. The bridge emits registration
   * only after a live entry is installed, and removal when that live entry is
   * removed. Callback failures are diagnostic only and do not fail session
   * lifecycle operations.
   *
   * 日本語
   * ホストレベルの、稼働中セッションの所有者向けコールバック。ブリッジは稼働中エントリーが
   * 組み込まれた後にだけ登録（registered）を通知し、そのエントリーが取り除かれたときに削除
   * （removed）を通知する。コールバックの失敗は診断用に記録されるだけで、セッションの
   * ライフサイクル操作を失敗させない。
   */
  sessionLifecycle?: BridgeSessionLifecycle;
  /**
   * Per-session SSE replay ring depth. Sets `ringSize` on every
   * `new EventBus(...)` the bridge constructs (both fresh sessions
   * and restored sessions). Defaults to `DEFAULT_RING_SIZE` (8000,
   * the daemon design target). Must be a positive finite integer; `0` /
   * `NaN` / negative throw at boot (fail-CLOSED — same posture as
   * `maxSessions`, where silently disabling a backpressure knob on a
   * config typo is worse than failing to start).
   *
   * Operators tune via `qwen serve --event-ring-size <n>`. Cost
   * scales linearly with `ringSize`; each retained `BridgeEvent` is
   * an object reference plus its serialized payload (text chunks /
   * tool-call args / etc.), so the per-session memory ceiling is
   * `ringSize × average-event-size` held until the session ends.
   *
   * 日本語
   * セッションごとの SSE 再送用リングバッファ（replay ring）の深さ（件数）。ブリッジが作るすべての
   * `new EventBus(...)`（新規セッションと復元セッションの両方）の `ringSize` に設定される。
   * 既定は `DEFAULT_RING_SIZE`（8000、デーモン設計上の目標値）。正の有限整数でなければならず、
   * `0` / `NaN` / 負数は起動時に例外を投げる（fail-CLOSED — `maxSessions` と同じ姿勢で、設定の
   * 打ち間違いでバックプレッシャーのつまみを黙って無効化するほうが、起動に失敗するより悪い）。
   *
   * 運用者は `qwen serve --event-ring-size <n>` で調整する。コストは `ringSize` に比例し、保持される
   * 各 `BridgeEvent` はオブジェクト参照とその直列化済みペイロード（テキストチャンク／ツール呼び出しの
   * 引数など）なので、セッションあたりのメモリ上限は `ringSize × 平均イベントサイズ` で、
   * セッション終了まで保持される。
   *
   * 【補足】SSE（Server-Sent Events）はサーバーからブラウザ等へイベントを流す HTTP の仕組み。
   * クライアントが再接続したとき `Last-Event-ID` 以降を再送できるよう、直近のイベントをリングに残す。
   */
  eventRingSize?: number;
  /**
   * Per-session retained SSE ring byte cap, including the latest full commands
   * snapshot. Defaults to 8 MiB. Must be a positive safe integer up to 256 MiB;
   * there is no unlimited sentinel.
   *
   * 日本語
   * セッションごとに保持する SSE リングのバイト数上限（最新のコマンド一覧の完全なスナップショットを
   * 含む）。既定は 8 MiB。256 MiB 以下の正の安全な整数（safe integer）でなければならず、
   * 「無制限」を表す特別値は無い。
   */
  eventRingMaxBytes?: number;
  /**
   * Per-session cap, in serialized bytes, for the in-memory compacted replay
   * snapshot returned by `session/load` late attach. This bounds daemon heap
   * retained for historical replay; the current unfinished live turn remains in
   * `liveJournal` until its turn boundary. Defaults to 4 MiB. Must be a
   * positive safe integer; there is no unlimited sentinel.
   *
   * 日本語
   * `session/load` の遅延アタッチ（late attach）で返す、メモリ上の圧縮済み再生スナップショット
   * （compacted replay snapshot）のセッションごとの上限（直列化後のバイト数）。過去分の再生のために
   * デーモンのヒープに保持される量を抑える。現在の未完了のライブターンは、ターンの区切りまで
   * `liveJournal` に残る。既定は 4 MiB。正の安全な整数でなければならず、無制限を表す特別値は無い。
   */
  compactedReplayMaxBytes?: number;
  /**
   * Per-session cap on replay entries retained in the in-flight live journal
   * (the current unfinished turn). Consecutive compatible text/thought chunks
   * share bounded entries. When exceeded, the oldest journal entries are
   * dropped. Defaults to 10 000. Must be a positive safe integer.
   *
   * 日本語
   * 実行中のライブジャーナル（現在の未完了ターン）に保持する再生エントリー数の、セッションごとの
   * 上限。連続する互換性のあるテキスト／思考（thought）チャンクは上限付きのエントリーを共有する。
   * 超えると最も古いジャーナルエントリーから捨てる。既定は 10 000。正の安全な整数でなければならない。
   */
  maxJournalEvents?: number;
  /**
   * Per-session source-event byte cap on the in-flight live journal (the
   * current unfinished turn) — accounted from serialized source events even
   * when compatible chunks share a replay entry. When exceeded, the oldest
   * journal entries are dropped whole (at least one entry is always kept),
   * so the retained tail can be much smaller than the cap. Defaults to
   * 8 MiB. Must be a positive safe integer.
   *
   * 日本語
   * 実行中のライブジャーナル（現在の未完了ターン）の、元イベントのバイト数上限（セッションごと）—
   * 互換チャンクが 1 つの再生エントリーを共有していても、直列化された元イベント単位で計上する。
   * 超えると最も古いジャーナルエントリーを丸ごと捨てる（最低 1 件は常に残す）ので、残る末尾は
   * 上限よりずっと小さくなりうる。既定は 8 MiB。正の安全な整数でなければならない。
   */
  maxJournalBytes?: number;
  /**
   * Pool, in bytes, that per-session live-journal caps may grow into when
   * an in-flight turn outgrows `maxJournalEvents` / `maxJournalBytes`
   * (adaptive growth). The bridge doubles a breaching session's caps —
   * never past a per-session hard cap of 256 MiB — while the growth
   * granted across every live session sharing the pool stays within it.
   * The pool is a DAEMON-WIDE ceiling: `runQwenServe` derives one from the
   * memory budget and hands the same value plus a shared session-limits
   * provider (see `journalGrowthSessionLimits`) to every bridge it
   * constructs, so concurrent growth across workspaces is accounted
   * against one aggregate, not one pool per bridge. `undefined` (the
   * default) disables growth: fixed-cap eviction, exactly the pre-growth
   * behavior. `runQwenServe` skips the pool when the operator pinned the
   * journal flags or the budget resolution leaves no usable headroom. Must
   * be a positive safe integer when provided.
   *
   * 日本語
   * 実行中のターンが `maxJournalEvents` / `maxJournalBytes` を超えて大きくなったとき、セッションごとの
   * ライブジャーナル上限を拡張してよい原資（プール、バイト単位）— 適応的な拡張（adaptive growth）。
   * ブリッジは上限を超えたセッションの上限を倍にする — セッションあたりのハード上限 256 MiB は
   * 決して超えない — 一方で、このプールを共有するすべての稼働中セッションに与えた拡張分の合計が
   * プールの範囲内に収まるようにする。プールはデーモン全体の上限: `runQwenServe` がメモリ予算から
   * 1 つ導き出し、同じ値と共有のセッション上限プロバイダー（`journalGrowthSessionLimits` 参照）を
   * 自分が作るすべてのブリッジに渡すので、ワークスペースをまたぐ同時の拡張は、ブリッジごとのプール
   * ではなく 1 つの合計に対して計上される。`undefined`（既定）は拡張を無効にする: 固定上限での
   * 追い出し（eviction）で、拡張導入前とまったく同じ挙動。運用者がジャーナル関連のフラグを
   * 固定した場合や、予算の算出で使える余裕が残らない場合、`runQwenServe` はプールを設定しない。
   * 指定する場合は正の安全な整数でなければならない。
   */
  journalGrowthPoolBytes?: number;
  /**
   * Current journal byte caps of EVERY live session sharing this bridge's
   * growth pool, including this bridge's own, each with the baseline cap
   * that session started at (bridges sharing a pool may run different
   * baselines). `runQwenServe` wires an aggregator over all of its
   * bridges so the daemon-wide pool is accounted once; a standalone
   * bridge leaves it unset and the advisor accounts only this bridge's
   * sessions. Ignored without `journalGrowthPoolBytes`.
   *
   * 日本語
   * このブリッジの拡張プールを共有する「すべての」稼働中セッション（このブリッジ自身のものを含む）の
   * 現在のジャーナルバイト上限と、各セッションの開始時の基準上限（プールを共有するブリッジ同士でも
   * 基準値が異なることがある）。`runQwenServe` は全ブリッジを集約する関数を配線し、デーモン全体の
   * プールが一度だけ計上されるようにする。単独のブリッジは未設定のままにし、その場合
   * アドバイザーはこのブリッジのセッションだけを計上する。`journalGrowthPoolBytes` が無ければ無視される。
   */
  journalGrowthSessionLimits?: () => readonly JournalGrowthSessionLimit[];
  /**
   * Registers this bridge's own live-session journal-cap enumerator with
   * the shared pool (called once at construction when growth is enabled)
   * and receives the unregister hook, invoked on bridge shutdown. Wired by
   * `runQwenServe` alongside `journalGrowthSessionLimits`; ignored without
   * `journalGrowthPoolBytes`.
   *
   * 日本語
   * このブリッジ自身の稼働中セッションのジャーナル上限を列挙する関数を共有プールに登録し
   * （拡張が有効なとき構築時に 1 回呼ばれる）、登録解除用のフックを受け取る。解除フックは
   * ブリッジのシャットダウン時に呼ばれる。`runQwenServe` が `journalGrowthSessionLimits` と一緒に
   * 配線する。`journalGrowthPoolBytes` が無ければ無視される。
   * 【補足】戻り値の `() => void` は「登録解除関数」を返すパターン（イベント購読の unsubscribe と同じ発想）。
   */
  registerJournalGrowthSessionLimits?: (
    provider: () => readonly JournalGrowthSessionLimit[],
  ) => () => void;
  /**
   * Per-`requestPermission` wall clock. After this many ms with no client
   * vote, the agent's permission promise resolves as cancelled. Defaults to
   * disabled so human permissions and questions wait for an explicit decision
   * or session lifecycle cancellation.
   * `0` / `Infinity` / non-finite disable the timeout.
   *
   * 日本語
   * `requestPermission` 1 件ごとの実時間の制限。クライアントの投票が無いままこのミリ秒数が過ぎると、
   * エージェント側の権限要求 Promise は「キャンセル」として解決される。既定は無効で、人間による
   * 権限判断や質問は、明示的な決定かセッションのライフサイクルによるキャンセルまで待つ。
   * `0` / `Infinity` / 有限でない値はタイムアウトを無効にする。
   */
  permissionResponseTimeoutMs?: number;
  /**
   * When true, load/resume re-hangs a trailing unanswered ask_user_question
   * via a tracked restore prompt. Default false. Must match the ACP child
   * `--restore-ask-user-question` extraArg.
   *
   * 日本語
   * true のとき、load/resume で、末尾に残った未回答の ask_user_question（ユーザーへの質問ツール）を、
   * 追跡される復元用プロンプト経由で再び保留状態に戻す。既定は false。ACP 子プロセスに渡す
   * `--restore-ask-user-question` の追加引数と一致させなければならない。
   */
  restoreAskUserQuestion?: boolean;
  /**
   * Enables direct daemon shell execution through session shell APIs.
   * Defaults to false. Callers should turn this on only when the daemon has
   * bearer auth or trusted-loopback operator authority and route layers require
   * a session-bound client id.
   *
   * 日本語
   * セッションシェル API を通した、デーモンでの直接シェル実行を有効にする。既定は false。
   * 呼び出し元がこれを有効にしてよいのは、デーモンに Bearer 認証または信頼されたループバックの
   * 運用者権限があり、かつルート層がセッションに紐付いたクライアント ID を要求する場合に限る。
   * 【補足】無効時は bridgeErrors.ts の SessionShellDisabledError（403）になる。
   */
  sessionShellCommandEnabled?: boolean;
  /**
   * Per-session cap on pending permissions in flight. New
   * `requestPermission` calls past this cap resolve as cancelled with
   * a stderr warning. Defaults to 64. `0` / `Infinity` disable the
   * cap.
   *
   * 日本語
   * セッションごとの、処理中（保留中）の権限要求の上限。上限を超えた新しい `requestPermission`
   * 呼び出しは、stderr への警告付きで「キャンセル」として解決される。既定は 64。
   * `0` / `Infinity` で上限を無効にする。
   */
  maxPendingPermissionsPerSession?: number;
  /**
   * Per-session cap on accepted prompts that have not settled yet,
   * including the currently running prompt and queued prompts behind it.
   * Defaults to 5. `0` / `Infinity` disable the cap.
   *
   * 日本語
   * セッションごとの、まだ確定していない受け付け済みプロンプトの上限（実行中のプロンプトと、
   * その後ろに並んだプロンプトを含む）。既定は 5。`0` / `Infinity` で上限を無効にする。
   * 【補足】超えると bridgeErrors.ts の PromptQueueFullError（503）になる。
   */
  maxPendingPromptsPerSession?: number;
  /**
   * Absolute, **already-canonical** path this bridge/runtime is bound to.
   * `spawnOrAttach` calls whose
   * `workspaceCwd` doesn't canonicalize to this same value throw
   * `WorkspaceMismatchError` (route → 400 with code `workspace_mismatch`).
   *
   * **Caller contract**: pass the result of
   * `canonicalizeWorkspace(path)`. `runQwenServe` does this at boot
   * and threads the same canonical value into the bridge AND
   * `createServeApp` (via `deps.boundWorkspace`) so all three —
   * `/capabilities.workspaceCwd`, the `POST /session` cwd fallback,
   * and this bridge's mismatch check — share one canonical form. The
   * constructor only checks `path.isAbsolute`; it does NOT
   * re-canonicalize (a redundant `realpathSync.native` could
   * theoretically diverge from the runQwenServe canonicalize on
   * NFS-transient / mid-rename filesystems, landing the bridge with
   * one canonical form while `/capabilities` advertises another).
   * Direct embeds / tests calling `createAcpSessionBridge` themselves
   * MUST canonicalize before passing.
   *
   * 日本語
   * このブリッジ／ランタイムが紐付く、絶対パスかつ**正規化済み**のパス。`workspaceCwd` を正規化しても
   * この値と同じにならない `spawnOrAttach` 呼び出しは `WorkspaceMismatchError` を投げる
   * （ルート → code `workspace_mismatch` の 400）。
   *
   * **呼び出し側の約束事**: `canonicalizeWorkspace(path)` の結果を渡すこと。`runQwenServe` は起動時に
   * これを行い、同じ正規化済みの値をブリッジと `createServeApp`（`deps.boundWorkspace` 経由）の両方に
   * 渡すので、`/capabilities.workspaceCwd`、`POST /session` の cwd フォールバック、このブリッジの
   * 不一致チェックの 3 つが 1 つの正規形を共有する。コンストラクタは `path.isAbsolute` だけを確認し、
   * 再正規化は「しない」（冗長な `realpathSync.native` は、NFS の一時的な状態やリネーム途中の
   * ファイルシステムでは理論上 runQwenServe の正規化結果と食い違いうる。そうなるとブリッジは
   * ある正規形を持ち、`/capabilities` は別の正規形を公開することになる）。
   * `createAcpSessionBridge` を自分で呼ぶ直接の組み込みやテストは、渡す前に必ず正規化しなければならない。
   *
   * 【補足】このインターフェースで唯一の必須フィールド（`?` が無い）。
   */
  boundWorkspace: string;
  /**
   * Per-handle env overrides forwarded to `defaultSpawnChannelFactory`
   * at spawn time. Concurrent embedded daemons in the same process
   * use this to avoid cross-contaminating each other's MCP budget /
   * mode env (the `defaultSpawnChannelFactory` snapshots
   * `process.env` AT SPAWN TIME, not at `runQwenServe()` call
   * time — so the last `runQwenServe()` to set the global env
   * would win for all subsequent spawns across all daemon
   * handles, breaking the documented per-daemon policy).
   *
   * Shape: `Record<string, string | undefined>`. A `string` value
   * sets the env var for the child; `undefined` explicitly
   * REMOVES the var from the child env (useful for "this daemon
   * has no MCP budget" embedded callers that need to scrub a
   * stale global). Keys NOT present in this record are inherited
   * from `process.env` as before.
   *
   * Custom `channelFactory` callers receive this through the
   * factory's second arg and decide what to do with it (tests
   * typically ignore it; the production factory merges it).
   *
   * 日本語
   * 起動時に `defaultSpawnChannelFactory` へ渡す、ハンドルごとの環境変数の上書き。同じプロセス内で
   * 同時に動く組み込みデーモン同士が、互いの MCP 予算やモード用の環境変数を汚染しないために使う
   * （`defaultSpawnChannelFactory` は `process.env` を `runQwenServe()` 呼び出し時ではなく「起動時」に
   * スナップショットするので、グローバルな env を最後に設定した `runQwenServe()` が、その後の
   * すべてのデーモンハンドルの起動に勝ってしまい、文書化されたデーモンごとのポリシーが壊れる）。
   *
   * 形: `Record<string, string | undefined>`。`string` 値は子プロセスにその環境変数を設定し、
   * `undefined` は子プロセスの env からその変数を明示的に「削除」する（古いグローバル値を消す必要が
   * ある「このデーモンには MCP 予算が無い」タイプの組み込み呼び出し元に便利）。このレコードに
   * 無いキーは、従来どおり `process.env` から継承される。
   *
   * 独自の `channelFactory` を使う呼び出し元は、ファクトリの第 2 引数でこれを受け取り、どう扱うかを
   * 決める（テストは通常無視し、本番のファクトリはマージする）。
   */
  childEnvOverrides?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional managed-ACP tool guard. When present, the private ACP child may
   * request one pre-execution decision through the authenticated channel.
   * BridgeClient validates session ownership and the active prompt before
   * invoking this handler. Omitted callers retain the existing behavior and
   * the child-to-parent method is unavailable.
   *
   * 日本語
   * 任意の managed-ACP 用ツールガード。指定されると、非公開の ACP 子プロセスは認証済みチャネルを
   * 通して、実行前の判定を 1 回要求できる。BridgeClient はこのハンドラーを呼ぶ前に、セッションの
   * 所有関係と実行中のプロンプトを検証する。省略した呼び出し元は従来の挙動のままで、
   * 子から親へのこのメソッドは利用できない。
   */
  externalToolGuard?: ExternalToolGuardHandler;
  /**
   * -- optional callback for persisting `tools.
   * approvalMode` to the workspace settings file. Invoked by
   * `setSessionApprovalMode` ONLY when the route caller passes
   * `{persist: true}`. The default `runQwenServe` wires this to
   * `loadSettings(boundWorkspace).setValue(SettingScope.Workspace,
   * 'tools.approvalMode', mode)`. Bridge tests and embedded callers
   * may omit it; when omitted, `setSessionApprovalMode` still applies
   * the in-process change and returns `persisted: false` regardless
   * of the request flag.
   *
   * 日本語
   * `tools.approvalMode` をワークスペースの設定ファイルへ永続化するための任意のコールバック。
   * ルートの呼び出し元が `{persist: true}` を渡したときに「だけ」`setSessionApprovalMode` が呼ぶ。
   * 既定の `runQwenServe` はこれを `loadSettings(boundWorkspace).setValue(SettingScope.Workspace,
   * 'tools.approvalMode', mode)` に配線する。ブリッジのテストや組み込み呼び出し元は省略でき、
   * 省略時でも `setSessionApprovalMode` はプロセス内の変更は適用し、リクエストのフラグに関係なく
   * `persisted: false` を返す。
   *
   * 【補足】approvalMode はツール実行時の承認方針（毎回確認する／編集は自動承認する／すべて自動 など）。
   */
  persistApprovalMode?: (
    boundWorkspace: string,
    mode: ApprovalMode,
  ) => Promise<void>;
  /**
   * #4175 Wave 5 PR 22b/2 — optional injection seam for daemon-host
   * status cells (env snapshot, daemon preflight). Production
   * `qwen serve` provides
   * `createDaemonStatusProvider()` from
   * `cli/src/serve/daemon-status-provider.ts`.
   *
   * **When omitted**: the bridge returns idle placeholders for
   * `getWorkspaceEnvStatus` (full envelope with empty `cells: []`
   * and `acpChannelLive` from bridge state) and an empty array for
   * the daemon half of `getWorkspacePreflightStatus` (the ACP-level
   * cells are still fetched normally when a child is live). This
   * matches the "idle status is queryable" pattern previous work
   * established for diagnostic routes — direct embeds and tests
   * that don't need daemon-host cells can omit the provider
   * without crashing those routes.
   *
   * Mode A in-process consumers (`qwen --serve`, future) typically
   * omit this provider — they don't run a separate daemon process
   * so daemon-host environment cells are not meaningful. They can
   * still query the routes; they'll see empty/idle cells.
   *
   * 日本語
   * #4175 Wave 5 PR 22b/2 — デーモンホストのステータス項目（env スナップショット、デーモンの
   * 事前チェック）のための任意の差し込み口。本番の `qwen serve` は
   * `cli/src/serve/daemon-status-provider.ts` の `createDaemonStatusProvider()` を渡す。
   *
   * **省略時**: ブリッジは `getWorkspaceEnvStatus` に対してアイドル状態のプレースホルダー
   * （空の `cells: []` とブリッジ状態から得た `acpChannelLive` を持つ完全な封筒）を返し、
   * `getWorkspacePreflightStatus` のデーモン側半分には空配列を返す（子プロセスが稼働していれば、
   * ACP レベルの項目は通常どおり取得される）。これは以前の作業で診断用ルートに確立された
   * 「アイドル状態でも照会できる」パターンに合わせたもので、デーモンホストの項目を必要としない
   * 直接の組み込みやテストは、これらのルートをクラッシュさせずにプロバイダーを省略できる。
   *
   * Mode A の同一プロセス内の利用者（`qwen --serve`、将来）は通常このプロバイダーを省略する —
   * 別のデーモンプロセスを動かさないので、デーモンホストの環境項目に意味が無いため。それでも
   * ルートは照会でき、空／アイドルの項目が見える。
   */
  statusProvider?: DaemonStatusProvider;
  /** Optional daemon telemetry seam. Omitted callers get no-op spans/logs. （任意のデーモン用テレメトリの差し込み口。省略すると何もしない（no-op）スパン／ログになる。） */
  telemetry?: BridgeTelemetry;
  /**
   * Optional prompt terminal ledger sink. When provided, the bridge appends
   * an `in_flight` record when a prompt is admitted and a terminal record at
   * the single `publishPromptTerminal` exit (including the close/kill/
   * channel-crash/daemon-shutdown flushes), so a restarted daemon can
   * reconcile dangling prompts on cold session load. Writes are best-effort:
   * failures are logged to stderr and never block prompt execution or
   * teardown. Omitted callers keep the pre-existing behavior (no
   * persistence, cold loads answer "unknown" for pre-restart prompts).
   *
   * 日本語
   * 任意のプロンプト終端台帳の受け口。指定されると、ブリッジはプロンプト受け付け時に `in_flight`
   * レコードを、そして唯一の出口である `publishPromptTerminal`（close/kill/チャネルのクラッシュ/
   * デーモン終了時のフラッシュを含む）で終端レコードを追記する。これにより、再起動したデーモンは
   * コールドなセッション読み込み時に宙ぶらりんのプロンプトを突き合わせられる。書き込みは
   * ベストエフォート: 失敗は stderr に記録されるだけで、プロンプトの実行や後片付けを妨げない。
   * 省略した呼び出し元は従来の挙動（永続化なし。コールドロードでは再起動前のプロンプトに
   * 「unknown」と答える）のまま。
   */
  promptLedger?: PromptLedgerSink;

  /**
   * Whether ACP text reads are delegated to the client filesystem service.
   * Defaults to true for generic ACP, IDE, remote, and virtual-filesystem
   * compatibility. Same-host runtimes may set false so the child uses its
   * regular CLI filesystem service for every `FileSystemService.readTextFile`
   * consumer. Final ACP text writes remain delegated independently.
   *
   * 日本語
   * ACP のテキスト読み込みを、クライアント側のファイルシステムサービスに委譲するかどうか。
   * 汎用 ACP、IDE、リモート、仮想ファイルシステムとの互換性のため既定は true。同一ホストの
   * ランタイムは false にでき、その場合子プロセスはすべての `FileSystemService.readTextFile` の利用箇所で
   * 通常の CLI ファイルシステムサービスを使う。最終的な ACP テキスト書き込みの委譲はこれとは独立に続く。
   * 【補足】委譲すると、読み込みのたびに子→親（ブリッジ）への RPC が発生する。同一ホストなら
   * 子プロセスが直接読むほうが速いため、false を選べるようにしている【推測】。
   */
  delegateReadTextFileToClient?: boolean;

  /**
   * Optional fs injection seam. When provided, the enabled
   * `BridgeClient.readTextFile` / `BridgeClient.writeTextFile` callbacks
   * delegate ACP fs calls to this implementation instead of using
   * BridgeClient's inline `fs.realpath` / `fs.writeFile` / `fs.readFile`
   * proxy.
   *
   * Production `qwen serve` injects a `WorkspaceFileSystem` adapter for final
   * text writes and for defensive handling of unexpected delegated reads.
   *
   * When omitted (tests, Mode A in-process consumers, channels /
   * IDE companion using the bridge directly), BridgeClient's inline
   * proxy is used — preserves the pre-F1 behavior verbatim so
   * existing test fixtures don't need updating and channels /
   * IDE keep working without depending on `cli/src/serve/fs/`.
   *
   * 日本語
   * 任意の fs 差し込み口。指定されると、有効化された `BridgeClient.readTextFile` /
   * `BridgeClient.writeTextFile` コールバックは、BridgeClient 内蔵の `fs.realpath` / `fs.writeFile` /
   * `fs.readFile` プロキシを使う代わりに、ACP の fs 呼び出しをこの実装へ委譲する。
   *
   * 本番の `qwen serve` は、最終的なテキスト書き込みと、想定外に委譲された読み込みを防御的に扱うために
   * `WorkspaceFileSystem` のアダプタを注入する。
   *
   * 省略時（テスト、Mode A の同一プロセス内の利用者、ブリッジを直接使う channels / IDE コンパニオン）は
   * BridgeClient の内蔵プロキシが使われる — F1 以前の挙動をそのまま保つので、既存のテスト用
   * フィクスチャを更新する必要がなく、channels / IDE は `cli/src/serve/fs/` に依存せずに動き続ける。
   * 【補足】インターフェースの定義と契約は bridgeFileSystem.ts を参照。
   */
  fileSystem?: BridgeFileSystem;
  /**
   * -- active permission mediation policy for the
   * `MultiClientPermissionMediator`. When omitted, defaults to
   * `'first-responder'` (the pre-F3 behavior — any validated voter
   * wins immediately). The bridge captures this once at construction
   * time; `runQwenServe` reads it from `settings.policy.
   * permissionStrategy` and the mediator snapshots it onto every
   * pending entry at issue time so live-reload of settings does not
   * change the rules under in-flight requests.
   *
   * 日本語
   * `MultiClientPermissionMediator` が使う、有効な権限調停ポリシー。省略時は `'first-responder'`
   * （F3 以前の挙動 — 検証済みの投票者のうち最初に投票した者が即座に決める）。ブリッジは構築時に
   * これを一度だけ取り込む。`runQwenServe` は `settings.policy.permissionStrategy` からこれを読み、
   * メディエーターは発行時に保留中の各エントリーへスナップショットするので、設定のライブリロードで
   * 処理中の要求のルールが変わることはない。
   * 【補足】複数クライアント（Web UI・IDE・SDK など）が同じセッションに接続しているとき、
   * 誰の許可・拒否を採用するかを決める方針。値の一覧は permission.ts の PermissionPolicy を参照。
   */
  permissionPolicy?: PermissionPolicy;
  /**
   * -- optional fixed quorum for `consensus` policy.
   * MUST be a positive integer if provided; the F3 settings layer
   * validates this and fails startup on non-integer / non-positive
   * values. Capped at `M = votersAtIssue.size` at request time to
   * prevent unreachable quorum. Unset → `floor(M/2) + 1` (default
   * majority).
   *
   * 日本語
   * `consensus`（合意）ポリシー用の任意の固定定足数（quorum）。指定する場合は正の整数でなければならず、
   * F3 の設定層がこれを検証して、整数でない／正でない値なら起動に失敗させる。到達不能な定足数を
   * 防ぐため、要求時に `M = votersAtIssue.size`（発行時点の投票者数）で頭打ちにする。
   * 未設定 → `floor(M/2) + 1`（既定は過半数）。
   */
  permissionConsensusQuorum?: number;
  /**
   * -- injection seam for the permission audit
   * publisher.
   *
   * **When omitted**: the bridge falls back to
   * `createNoOpPermissionAuditPublisher` so embedded callers (and
   * the bridge unit-test suite) can run the mediator without an
   * audit consumer.
   *
   * **In production** (`qwen serve`), `run-qwen-serve.ts` allocates a
   * `PermissionAuditRing` (default capacity 512), wraps it with
   * `createPermissionAuditPublisher`, and passes the result here.
   * The ring stays alive for the lifetime of the daemon so a future
   * `GET /workspace/permission/audit` route (out of F3 v1 scope)
   * can lift it out for query.
   *
   * Permission timeouts also produce a stderr breadcrumb directly
   * from the mediator's timer callback (independent of this
   * publisher) so operators tailing daemon stderr always see
   * timeouts even when the audit publisher is the no-op fallback.
   *
   * 日本語
   * 権限監査（permission audit）の発行者のための差し込み口。
   *
   * **省略時**: ブリッジは `createNoOpPermissionAuditPublisher` にフォールバックするので、組み込みの
   * 呼び出し元（とブリッジの単体テスト群）は監査の受け手なしでメディエーターを動かせる。
   *
   * **本番**（`qwen serve`）では、`run-qwen-serve.ts` が `PermissionAuditRing`（既定容量 512）を確保し、
   * `createPermissionAuditPublisher` で包んだものをここに渡す。リングはデーモンの生存期間中ずっと
   * 保持されるので、将来の `GET /workspace/permission/audit` ルート（F3 v1 の範囲外）がそれを取り出して
   * 照会できる。
   *
   * 権限のタイムアウトは、（この発行者とは独立に）メディエーターのタイマーコールバックから直接
   * stderr に痕跡を残すので、デーモンの stderr を追っている運用者は、監査の発行者が no-op の
   * フォールバックであってもタイムアウトを必ず確認できる。
   */
  permissionAudit?: PermissionAuditPublisher;
  /**
   * Optional: tee `writeServeDebugLine` output. See {@link DiagnosticLineSink}.
   * No-op when omitted. Set by cli `runQwenServe` from the daemon logger.
   *
   * 日本語
   * 任意: `writeServeDebugLine` の出力を分岐（tee）させる。{@link DiagnosticLineSink} を参照。
   * 省略時は何もしない。cli の `runQwenServe` がデーモンロガーから設定する。
   */
  onDiagnosticLine?: DiagnosticLineSink;
  /**
   * Keeps the ACP child alive after the last session and workspace operation
   * drain. `0` or unset kills it immediately. Timers are `.unref()`'d so they
   * do not prevent daemon exit.
   *
   * 日本語
   * 最後のセッションとワークスペース操作が終わった後も、ACP 子プロセスを生かしておく時間。
   * `0` または未設定なら即座に終了させる。タイマーは `.unref()` されるので、デーモンの終了を妨げない。
   * 【補足】`.unref()` は Node.js のタイマーを「イベントループを生かし続ける理由」から外す指定。
   * 子プロセスを残すのは、次のセッション作成時の起動コスト（数秒）を省くため。
   */
  channelIdleTimeoutMs?: number;
  /**
   * How often the session reaper scans for idle sessions, in
   * milliseconds. Default: 60_000 (1 minute). `0` or `Infinity`
   * disables the reaper entirely. The timer is `.unref()`'d.
   *
   * 日本語
   * セッション回収器（reaper）がアイドルなセッションを走査する間隔（ミリ秒）。
   * 既定: 60_000（1 分）。`0` または `Infinity` で回収器を完全に無効にする。タイマーは `.unref()` される。
   */
  sessionReapIntervalMs?: number;
  /**
   * A session with zero SSE subscribers and no active prompt that has
   * not received a heartbeat for this many milliseconds is reaped.
   * Note: `clientIds.size` is intentionally NOT checked — the reaper
   * covers the crash path where clients never sent a detach request.
   * Default: 1_800_000 (30 minutes). `0` or `Infinity` disables.
   *
   * 日本語
   * SSE の購読者が 0 で、実行中のプロンプトも無く、このミリ秒数の間ハートビートを受け取っていない
   * セッションは回収される。注意: `clientIds.size` は意図的に確認「しない」— 回収器は、クライアントが
   * detach 要求を送らないままクラッシュした経路をカバーするためのもの。
   * 既定: 1_800_000（30 分）。`0` または `Infinity` で無効。
   */
  sessionIdleTimeoutMs?: number;
  /**
   * Grace period after a prompt settles before an otherwise-idle session
   * may be auto-closed, in milliseconds.
   *
   * Poll-based SSE clients (e.g. the DataAgent CLI, which reconnects every
   * ~12 s) are disconnected between polls. When a prompt settles while no
   * subscriber is attached, the immediate `prompt_settled` auto-close fires
   * before the client can reconnect — destroying the session and forcing a
   * resume that creates a new EventBus epoch. The client then reconnects
   * with its old `Last-Event-ID`, detects the epoch mismatch, and emits a
   * `state_resync_required` error (`reason=epoch_reset`).
   *
   * Setting this to a value greater than the client's maximum poll interval
   * (e.g. `60_000` for a 12 s poll cycle) defers the close until the
   * reconnecting subscriber can cancel the timer via `subscribeEvents`.
   *
   * `0` (the default) preserves the original behavior: close fires
   * immediately when the session is idle at prompt-settle time. Library
   * consumers embedding the bridge directly are unaffected unless they opt
   * in by setting this value. For `qwen serve`, pass
   * `--session-prompt-settled-close-grace-ms 60000` (or similar) to enable
   * protection for poll-based clients.
   *
   * The grace hold lives in `entryIsAutoCloseCandidate`, which gates every
   * automatic close path — including `last_client_detached` and
   * `idle_timeout` — so during the window none of those triggers close the
   * session either. Only explicit close, kill, and shutdown bypass the hold.
   *
   * 日本語
   * プロンプトが確定（settle）してから、他に何もしていないセッションを自動クローズしてよくなるまでの
   * 猶予時間（ミリ秒）。
   *
   * ポーリング型の SSE クライアント（例: 約 12 秒ごとに再接続する DataAgent CLI）は、ポーリングの間は
   * 切断されている。購読者が誰もいないときにプロンプトが確定すると、クライアントが再接続する前に
   * 即時の `prompt_settled` 自動クローズが発火する — セッションが破棄され、新しい EventBus の
   * エポックを作る resume を強いられる。その後クライアントは古い `Last-Event-ID` で再接続し、
   * エポックの不一致を検出して `state_resync_required` エラー（`reason=epoch_reset`）を出す。
   *
   * これをクライアントの最大ポーリング間隔より大きな値（例: 12 秒周期なら `60_000`）にすると、
   * 再接続した購読者が `subscribeEvents` 経由でタイマーを取り消せるまでクローズが先送りされる。
   *
   * `0`（既定）は元の挙動を保つ: プロンプト確定時にセッションがアイドルなら即座にクローズする。
   * ブリッジを直接組み込むライブラリ利用者は、この値を設定してオプトインしない限り影響を受けない。
   * `qwen serve` では、ポーリング型クライアントの保護を有効にするには
   * `--session-prompt-settled-close-grace-ms 60000`（または同様の値）を渡す。
   *
   * 猶予による保留は `entryIsAutoCloseCandidate` にあり、これは `last_client_detached` や
   * `idle_timeout` を含むすべての自動クローズ経路の関門になっているので、猶予期間中はそれらの
   * トリガーもセッションを閉じない。保留を迂回するのは明示的な close、kill、shutdown だけ。
   */
  sessionPromptSettledCloseGraceMs?: number;
  /**
   * Reverse tool channel (issue #5626, Phase 2). Looks up the
   * `sendSdkMcpMessage`-shaped sender for a client-hosted MCP server by its
   * advertised `server` name, returning `undefined` when no client currently
   * hosts it.
   *
   * The `qwen --acp` child binds its session `McpClientManager`'s
   * `sendSdkMcpMessage` to a `qwen/control/client_mcp/message` ext-method
   * (child → parent). `BridgeClient.extMethod` answers that method by calling
   * THIS lookup to reach the per-WS-connection `ClientMcpRegistrar` that
   * carries the JSON-RPC frame down the daemon WS to the extension and returns
   * the correlated response.
   *
   * Backed by a process-scoped registry the serve layer populates on
   * `mcp_register` and clears on `mcp_unregister` / WS close (see
   * `cli/src/serve/acp-http/client-mcp-sender-registry.ts`). When omitted
   * (tests, Mode A consumers, channels / IDE companion), the child never
   * receives an SDK MCP runtime server, so the method is never called.
   *
   * 日本語
   * 逆方向のツールチャネル（issue #5626、フェーズ 2）。クライアント側でホストされている MCP サーバー用の、
   * `sendSdkMcpMessage` の形をした送信関数を、公開された `server` 名で検索する。現在どのクライアントも
   * それをホストしていなければ `undefined` を返す。
   *
   * `qwen --acp` 子プロセスは、自分のセッションの `McpClientManager` が持つ `sendSdkMcpMessage` を
   * `qwen/control/client_mcp/message` という ext-method（子 → 親）に結び付ける。`BridgeClient.extMethod`
   * はこのメソッドに応答する際にこの検索関数を呼び、WS 接続ごとの `ClientMcpRegistrar` に到達する。
   * それが JSON-RPC フレームをデーモンの WS 経由で拡張機能（extension）へ運び、対応する応答を返す。
   *
   * 実体は、serve 層が `mcp_register` で登録し、`mcp_unregister` / WS の切断で消去するプロセス単位の
   * レジストリ（`cli/src/serve/acp-http/client-mcp-sender-registry.ts` 参照）。省略時（テスト、Mode A の
   * 利用者、channels / IDE コンパニオン）は、子プロセスが SDK MCP ランタイムサーバーを受け取らないので、
   * このメソッドは決して呼ばれない。
   *
   * 【補足】通常の MCP は「エージェント → MCP サーバー」だが、ここではブラウザ拡張などクライアント側に
   * MCP サーバーがあり、子プロセス → ブリッジ → WebSocket → クライアントと逆向きに中継する。
   */
  clientMcpSender?: ClientMcpMessageSender;
  /**
   * Daemon-host seam for the `create_sub_session` tool. When a tool running
   * inside a child's agent turn asks (over `extMethod`) to spawn a fresh
   * top-level sub-session and run a prompt in it, the bridge's `extMethod`
   * dispatch forwards it here. It RETURNS A PROMISE so the `'first-turn'` completion
   * mode can wait for the sub-session's first turn and return its result to the
   * caller. Omitted by tests / Mode A / non-daemon embeds — the tool then
   * reports itself unavailable (daemon-only).
   *
   * 日本語
   * `create_sub_session` ツールのためのデーモンホスト側の差し込み口。子プロセスのエージェントターン内で
   * 動くツールが（`extMethod` 経由で）新しいトップレベルのサブセッションを起動してプロンプトを実行するよう
   * 頼むと、ブリッジの `extMethod` ディスパッチがそれをここへ転送する。`'first-turn'` 完了モードで
   * サブセッションの最初のターンを待ち、その結果を呼び出し元に返せるよう、Promise を「返す」。
   * テスト／Mode A／デーモン以外の組み込みでは省略され、その場合ツールは自らを利用不可（デーモン専用）と報告する。
   */
  onCreateSubSession?: CreateSubSessionHandler;
  /** Resolve the destination shown in the caller's one-time approval. （呼び出し元の一回限りの承認画面に表示する宛先（ワークスペース）を解決する。） */
  onResolveSubSessionWorkspace?: ResolveSubSessionWorkspaceHandler;
  /** Handles a trusted `cron_create` request to bind a durable task to the
   * caller's currently executing daemon session.
   * （呼び出し元が現在実行中のデーモンセッションに永続的なタスクを結び付ける、信頼済みの
   * `cron_create` 要求を処理する。） */
  onCreateCurrentSessionScheduledTask?: CurrentSessionScheduledTaskCreateHandler;
  /** Handles one child-initiated Channel delivery attempt. The bridge
   * authenticates the session and publishes the sanitized result event.
   * （子プロセスが開始した Channel 配信の試行 1 回を処理する。ブリッジはセッションを認証し、
   * 無害化（sanitize）した結果イベントを発行する。） */
  onChannelDelivery?: ChannelDeliveryHandler;
  /** Resolves ancestor workflow trust from the owning daemon runtime. （所有するデーモンランタイムから、祖先ワークフローの信頼情報を解決する。） */
  onWorkflowAncestorTrust?: WorkflowAncestorTrustHandler;
  /** Live owner authorization, read immediately before forwarding a prompt. （プロンプトを転送する直前に読む、現在の所有者による認可。） */
  isWorkflowModeWriteAllowed?: (sessionId: string) => boolean;
}

/**
 * Looks up the JSON-RPC sender for a client-hosted MCP server by name. Returns
 * `undefined` when no client currently advertises `serverName`. The returned
 * callback delivers `payload` to the client-hosted server and resolves with the
 * correlated JSON-RPC response. `payload` is typed `unknown` to keep this
 * package free of an MCP-SDK dependency; the serve layer passes a
 * `JSONRPCMessage`.
 *
 * 日本語
 * クライアント側でホストされる MCP サーバー用の JSON-RPC 送信関数を名前で検索する。現在どの
 * クライアントも `serverName` を公開していなければ `undefined` を返す。返されるコールバックは
 * `payload` をクライアント側のサーバーへ届け、対応する JSON-RPC 応答で resolve する。このパッケージを
 * MCP-SDK への依存から切り離しておくため `payload` は `unknown` 型にしている。serve 層は
 * `JSONRPCMessage` を渡す。
 *
 * 【注意: 実装との差異】この JSDoc は直下の `ClientMcpMessageContext` に付いているが、内容は
 * その下の `ClientMcpMessageSender` 型の説明である（後からインターフェースが間に挿入されたためと思われる）。
 */
export interface ClientMcpMessageContext {
  sessionId?: string;
}

// 【補足】「関数を返す関数」の型: serverName を渡すと、送信関数（payload を送り Promise で応答を返す）
// または undefined が返る。
export type ClientMcpMessageSender = (
  serverName: string,
) =>
  | ((payload: unknown, context?: ClientMcpMessageContext) => Promise<unknown>)
  | undefined;

/** Ceilings on sub-session arguments arriving over `extMethod`. The child is a
 * separate process, so this trust boundary keeps its own enforcement.
 * （`extMethod` 経由で届くサブセッション引数の上限。子は別プロセスなので、この信頼境界では
 * 独自に上限を強制する。） */
export { MAX_SUB_SESSION_PROMPT_CHARS, MAX_SUB_SESSION_WORKSPACE_CHARS };

/** Ceiling on the sub-session display name. It is a label — the launcher
 * truncates it to 60 chars for display anyway.
 * （サブセッションの表示名の上限。単なるラベルであり、どのみちランチャーが表示用に 60 文字へ切り詰める。） */
export const MAX_SUB_SESSION_NAME_CHARS = 200;

/**
 * Payload the bridge forwards to {@link BridgeOptions.onCreateSubSession} when
 * the `create_sub_session` tool requests a sub-session.
 *
 * 日本語
 * `create_sub_session` ツールがサブセッションを要求したとき、ブリッジが
 * {@link BridgeOptions.onCreateSubSession} へ転送するペイロード。
 *
 * 【補足】本番の受け手は packages/cli/src/serve/create-sub-session.ts。エージェントが
 * 「別セッションに作業を投げる」（並行タスク・スケジュール実行など）ための要求内容。
 */
export interface CreateSubSessionInfo {
  /** Prompt to run in the freshly-spawned sub-session. （新しく起動したサブセッションで実行するプロンプト。） */
  prompt: string;
  /** When the request resolves: `'sent'` = as soon as the prompt is dispatched;
   * `'first-turn'` = after the sub-session's first turn completes (result
   * returned). Extensible — more criteria may be added later.
   * （要求がいつ resolve するか: `'sent'` = プロンプトが送り出された時点ですぐ、
   * `'first-turn'` = サブセッションの最初のターンが完了した後（結果を返す）。拡張可能で、
   * 今後さらに条件が追加されうる。） */
  completion: 'sent' | 'first-turn';
  /** Optional model service id for the sub-session (falls back to default). （サブセッションに使う任意のモデルサービス ID。省略時は既定にフォールバック。） */
  model?: string;
  /** Optional named group for a scheduled-task run session. （スケジュールタスク実行セッション用の任意のグループ名。） */
  groupId?: string;
  /** Optional display name for the sub-session in the session list. （セッション一覧に表示するサブセッションの任意の名前。） */
  name?: string;
  /**
   * Registered workspace (absolute path or id) to run the sub-session in.
   * Absent means the caller's workspace. Never set for scheduled-task runs.
   *
   * 日本語
   * サブセッションを実行する、登録済みのワークスペース（絶対パスまたは ID）。省略時は呼び出し元の
   * ワークスペース。スケジュールタスクの実行では決して設定されない。
   */
  workspace?: string;
  // 【補足】ワークスペース登録の世代番号。承認時と実行時でワークスペースが差し替わっていないかの確認用【推測】。
  workspaceGeneration?: string;
  /** Revalidate YOLO because the calling tool skipped one-time approval. （呼び出し元のツールが一回限りの承認を省略したので、YOLO（全自動承認）モードであることを再検証する。） */
  requiresYolo?: true;
  /** Revalidate AUTO because the authorization was automatic, not human. （承認が人間ではなく自動で行われたので、AUTO モードであることを再検証する。） */
  requiresAutoMode?: true;
  /**
   * An existing session in `workspace` to send the prompt to.
   * Never set for scheduled-task runs.
   *
   * 日本語
   * プロンプトを送る、`workspace` 内の既存セッション。スケジュールタスクの実行では決して設定されない。
   */
  sessionId?: string;
  /** Optional immutable creator attribution for the fresh session. （新しいセッションの、変更不可の作成元の帰属情報（種類）。任意。） */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. （`sourceType` と組になる、作成元固有の識別子。任意。） */
  sourceId?: string;
  /**
   * The calling session's id. REQUIRED, and authenticated against the
   * connection's owned sessions before it reaches the host — it keys the
   * per-caller concurrency bucket and the depth-1 nesting gate, so a caller
   * that could omit it would face neither.
   *
   * 日本語
   * 呼び出し元セッションの ID。必須であり、ホストに届く前に、その接続が所有するセッションと照合して
   * 認証される — 呼び出し元ごとの同時実行数の枠（bucket）と、入れ子を深さ 1 に制限する関門のキーに
   * なるので、これを省略できる呼び出し元はどちらの制限も受けなくなってしまう。
   * 【補足】`requiresYolo?: true` のように型が `true` だけのリテラル型は、「付けるなら true のみ」を表す。
   */
  callerSessionId: string;
}

/** Result the daemon host returns for a create-sub-session request. `result`
 * (the sub-session's first-turn output) is present only for `'first-turn'`.
 * （サブセッション作成要求に対してデーモンホストが返す結果。`result`（サブセッションの最初のターンの
 * 出力）は `'first-turn'` のときだけ存在する。） */
export interface CreateSubSessionResult {
  sessionId: string;
  /** Canonical destination for a cross-workspace session link. （ワークスペースをまたぐセッションリンクの正規化済みの宛先。） */
  workspaceCwd?: string;
  result?: string;
  stopReason?: string;
  /** Whether the parent lineage was durably written to the sub-session's
   * transcript. `false` = live-only (gone from the persisted list after a
   * daemon restart). Absent when the spawn carried no parent.
   * （親子関係（系譜）がサブセッションのトランスクリプトに永続的に書き込まれたか。`false` = メモリ上のみ
   * （デーモン再起動後は永続化された一覧から消える）。起動時に親が無ければ存在しない。） */
  parentSessionPersisted?: boolean;
  /** The task id a `sent` completion will carry, when it is not `sessionId`:
   * one session can report several completions to the same caller.
   * （`sent` 完了が持つタスク ID（`sessionId` と異なる場合）: 1 つのセッションが同じ呼び出し元に
   * 複数の完了を報告しうるため。） */
  taskId?: string;
}

/** Daemon-host callback that spawns a sub-session and (for `'first-turn'`) waits
 * for its first turn. Returns a Promise so the tool can block on the result.
 * （サブセッションを起動し、（`'first-turn'` なら）最初のターンを待つデーモンホスト側のコールバック。
 * ツールが結果を待てるよう Promise を返す。） */
export type CreateSubSessionHandler = (
  info: CreateSubSessionInfo,
) => Promise<CreateSubSessionResult>;

// 【補足】呼び出し元セッションと指定ワークスペース（パスまたは ID）から、実際の紐付け先を解決する同期関数の型。
export type ResolveSubSessionWorkspaceHandler = (
  callerSessionId: string,
  workspace: string,
) => SubSessionWorkspaceBinding;

// 【補足】エージェントが `cron_create` ツールで「今のセッションに紐付く定期実行タスク」を作るときの要求内容。
// - cron: cron 式（例 "0 9 * * *"）、recurring: 繰り返しか一回限りか
// - assertCallerPromptActive: 呼び出し元のプロンプトがまだ実行中かを確認し、そうでなければ例外を投げる関数
//   （非同期処理の途中でプロンプトが終わっていたら登録を中止するため）【推測】。
export interface CurrentSessionScheduledTaskCreateInfo {
  callerSessionId: string;
  promptId: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  /** Shell command run at each fire outside the model (a scheduled-task gate). （発火のたびにモデルの外で実行されるシェルコマンド（スケジュールタスクの関門）。） */
  gate?: string;
  assertCallerPromptActive: () => void;
}

export interface CurrentSessionScheduledTaskCreateResult {
  id: string;
  cron: string;
  /** The gate stored with the task, or null for none: echoed so the child can
   * tell a daemon that dropped a requested gate.
   * （タスクと共に保存された関門。無ければ null。要求した関門をデーモンが落としたことを子プロセスが
   * 判別できるよう、エコーバックする。） */
  gate?: string | null;
}

export type CurrentSessionScheduledTaskCreateHandler = (
  info: CurrentSessionScheduledTaskCreateInfo,
) => Promise<CurrentSessionScheduledTaskCreateResult>;

// 【補足】以下は Live 機能の専用ツール（capture_screen_context：画面コンテキスト取得、5 つのタスクツール、
// バックエンド専用の発話ツール speak_to_user）のために、子プロセスがデーモンへ依頼する処理の型と上限値。
// ハンドラーは BridgeOptions ではなく、bridgeTypes.ts で宣言されたブリッジの setter
// （setLiveScreenContextCaptureHandler / setLiveTaskToolRequestHandler / setLiveSpeakToUserHandler）で
// 後から設定・解除される（packages/cli/src/serve/server.ts が呼ぶ）。
// 画面のアクセシビリティテキストの最大文字数。
export const MAX_LIVE_SCREEN_CONTEXT_TEXT_CHARS = 32_000;

export interface LiveScreenContextCaptureInfo {
  callerSessionId: string;
}

export interface LiveScreenContextCaptureResult {
  appName: string;
  windowTitle?: string;
  accessibilityText: string;
  screenshotPath: string;
}

export type LiveScreenContextCaptureHandler = (
  info: LiveScreenContextCaptureInfo,
) => Promise<LiveScreenContextCaptureResult>;

// 【補足】ライブ機能から使えるスレッド（タスク）操作ツール名の一覧。`as const` で読み取り専用タプルにし、
// 下の `(typeof LIVE_TASK_TOOL_NAMES)[number]` で要素の文字列リテラルのユニオン型
// （'list_threads' | 'read_thread' | ...）を導出している。値と型を 1 か所で管理する TypeScript の定番手法。
export const LIVE_TASK_TOOL_NAMES = [
  'list_threads',
  'read_thread',
  'wait_threads',
  'send_message_to_thread',
  'create_thread',
] as const;

export type LiveTaskToolName = (typeof LIVE_TASK_TOOL_NAMES)[number];

export interface LiveTaskToolRequestInfo {
  callerSessionId: string;
  name: LiveTaskToolName;
  arguments: Record<string, unknown>;
}

export type LiveTaskToolRequestHandler = (
  info: LiveTaskToolRequestInfo,
) => Promise<Record<string, unknown>>;

export const MAX_LIVE_SPEAK_TO_USER_MESSAGE_CHARS = 32_000;

export interface LiveSpeakToUserInfo {
  callerSessionId: string;
  message: string;
}

export type LiveSpeakToUserHandler = (
  info: LiveSpeakToUserInfo,
) => Promise<void | boolean>;

// Canonical set — cli channel-delivery-ipc.ts and bridgeClient.ts import this;
// sdk-typescript events.ts carries an independent copy with a cross-check test.
// 正規の集合 — cli の channel-delivery-ipc.ts と bridgeClient.ts はこれを import する。
// sdk-typescript の events.ts は独立したコピーを持ち、相互チェックのテストで一致を確認している。
// 【補足】型（ChannelDeliveryErrorCode）は コンパイル時のみ、Set（CHANNEL_DELIVERY_ERROR_CODES）は
// 実行時の検証用。TypeScript の型は実行時に消えるため、両方を並べて定義している。
export type ChannelDeliveryErrorCode =
  | 'channel_worker_unavailable'
  | 'channel_delivery_timeout'
  | 'channel_delivery_invalid'
  | 'channel_delivery_rejected'
  | 'channel_delivery_queue_full'
  | 'channel_delivery_failed';

export const CHANNEL_DELIVERY_ERROR_CODES: ReadonlySet<string> = new Set([
  'channel_worker_unavailable',
  'channel_delivery_timeout',
  'channel_delivery_invalid',
  'channel_delivery_rejected',
  'channel_delivery_queue_full',
  'channel_delivery_failed',
]);

// 【補足】Channel（Telegram・DingTalk・Feishu 等の外部チャットへの送信経路。packages/channels/* 参照）配信 1 件分の要求内容。
// source は「プロンプト中の送信」か「スケジュール実行からの送信」か、target は送信先（ユーザー／チャット）。
// 結果は ChannelDeliveryHostResult（delivered / skipped / failed + エラーコード）で返す。
export interface ChannelDeliveryInfo {
  sessionId: string;
  deliveryId: string;
  source: 'prompt' | 'scheduled';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
  text: string;
  promptId?: string;
  taskId?: string;
  firedAt?: number;
}

export type ChannelDeliveryHostResult =
  | { status: 'delivered' }
  | { status: 'skipped' }
  | {
      status: 'failed';
      code: ChannelDeliveryErrorCode;
      error: string;
    };

export type ChannelDeliveryHandler = (
  info: ChannelDeliveryInfo,
) => Promise<ChannelDeliveryHostResult>;
