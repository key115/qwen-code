/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * マルチエージェントシステム（Arena、Team、Swarm）と Backend 抽象化層で共有する型です。
 * 複数のエージェントを協調させる各モードで、これらの型を共通して使います。
 * @fileoverview Shared types for multi-agent systems (Arena, Team, Swarm)
 * and the Backend abstraction layer.
 *
 * These types are used across different agent orchestration modes.
 */

import type { Content } from '@google/genai';
import type { ContentGenerator } from '../../core/contentGenerator.js';
import type { AnsiOutput } from '../../utils/terminalSerializer.js';
import type {
  AgentMessage,
  AgentStatus,
  PromptConfig,
  ModelConfig,
  RunConfig,
  ToolConfig,
} from '../runtime/agent-types.js';
import type { AgentEventEmitter } from '../runtime/agent-events.js';
import type { ApprovalMode } from '../../config/config.js';
import type { TeammateIdentity } from '../team/types.js';

/**
 * Canonical display mode values shared across core and CLI.
 *
 * 日本語
 * core と CLI が共有する、表示モードの標準値です。
 */
export const DISPLAY_MODE = {
  IN_PROCESS: 'in-process',
  TMUX: 'tmux',
  ITERM2: 'iterm2',
} as const;

/**
 * Supported display mode values.
 *
 * 日本語
 * 対応している表示モードの値です。
 */
export type DisplayMode = (typeof DISPLAY_MODE)[keyof typeof DISPLAY_MODE];

/**
 * Configuration for spawning an agent subprocess.
 *
 * 日本語
 * エージェントのサブプロセスを起動するための設定です。
 */
export interface AgentSpawnConfig {
  /** Unique identifier for this agent （このエージェントを一意に識別する ID です。） */
  agentId: string;
  /** Command to execute (e.g., the CLI binary path) （実行するコマンドです。例えば CLI バイナリのパスを指定します。） */
  command: string;
  /** Arguments to pass to the command （コマンドに渡す引数です。） */
  args: string[];
  /** Working directory for the subprocess （サブプロセスの作業ディレクトリです。） */
  cwd: string;
  /** Additional environment variables (merged with process.env) （追加する環境変数です。process.env とマージします。） */
  env?: Record<string, string>;
  /** Terminal columns (default: 120) （端末の列数です。既定値は 120 です。） */
  cols?: number;
  /** Terminal rows (default: 40) （端末の行数です。既定値は 40 です。） */
  rows?: number;
  /**
   * Backend-specific options (optional).
   * These are ignored by backends that do not support them.
   *
   * 日本語
   * 任意のバックエンド固有のオプションです。対応していないバックエンドは無視します。
   */
  backend?: {
    tmux?: TmuxBackendOptions;
  };

  /**
   * In-process spawn configuration (optional).
   * When provided, InProcessBackend uses this to create an AgentInteractive
   * instead of launching a PTY subprocess.
   *
   * 日本語
   * プロセス内で起動する場合の任意の設定です。指定すると InProcessBackend はこの設定で AgentInteractive を作成し、PTY サブプロセスを起動せずに実行します。
   */
  inProcess?: InProcessSpawnConfig;
}

/**
 * Configuration for spawning an in-process agent (no PTY subprocess).
 *
 * 日本語
 * PTY サブプロセスを使わず、プロセス内でエージェントを起動するための設定です。
 */
export interface InProcessSpawnConfig {
  /** Human-readable agent name for display. （画面に表示する、人が読みやすいエージェント名です。） */
  agentName: string;
  /** Optional initial task to start working on immediately. （起動直後に取りかかる初期タスクです。省略できます。） */
  initialTask?: string;
  /**
   * When true, the agent transitions to COMPLETED instead of IDLE when
   * its message queue empties. Used for team teammates.
   *
   * 日本語
   * true の場合、メッセージキューが空になるとエージェントは IDLE ではなく COMPLETED に移ります。チームメイトで使います。
   */
  completeOnIdle?: boolean;
  /** Runtime configuration for the AgentCore. （AgentCore の実行時設定です。） */
  runtimeConfig: {
    promptConfig: PromptConfig;
    modelConfig: ModelConfig;
    runConfig: RunConfig;
    toolConfig?: ToolConfig;
  };
  /** Optional per-agent approval mode override. （エージェントごとの承認モードの上書き指定です。省略できます。） */
  approvalMode?: ApprovalMode;
  /** Optional teammate identity for in-process team agents. （プロセス内で動くチームエージェントのチームメイト識別情報です。省略できます。） */
  teammateIdentity?: TeammateIdentity;
  /**
   * Per-agent auth/provider overrides. When present, a dedicated
   * ContentGenerator is created for this agent instead of inheriting
   * the parent process's. This enables Arena agents to target different
   * model providers (OpenAI, Anthropic, Gemini, etc.) in the same session.
   *
   * 日本語
   * エージェントごとの認証とプロバイダーの上書き指定です。指定すると、親のジェネレーターを継承せず、このエージェント専用の ContentGenerator を作成します。同じセッションで Arena の各エージェントが OpenAI、Anthropic、Gemini など異なるモデルプロバイダーを利用できます。
   */
  authOverrides?: {
    authType: string;
    apiKey?: string;
    baseUrl?: string;
  };
  /**
   * Optional chat history from the parent session. When provided, this
   * history is prepended to the agent's chat so it has conversational
   * context from the session that spawned it.
   *
   * 日本語
   * 親セッションの会話履歴です。指定するとエージェントのチャットの先頭に追加し、起動元のセッションで交わした会話の文脈を引き継ぎます。省略できます。
   */
  chatHistory?: Content[];
}

/**
 * Callback for agent exit events.
 *
 * 日本語
 * エージェントの終了イベントを受け取るコールバックです。
 */
export type AgentExitCallback = (
  agentId: string,
  exitCode: number | null,
  signal: number | null,
) => void;

/**
 * Minimal handle a backend can return for an in-process agent.
 *
 * Both `AgentInteractive` (real) and `FakeAgent` (tests) satisfy this
 * shape. PTY-based backends (tmux, iTerm2) don't expose an agent handle
 * because the agent runs in a subprocess.
 *
 * 日本語
 * バックエンドがプロセス内のエージェントに対して返せる、最小限のハンドルです。
 * 本番の `AgentInteractive`、テストの `FakeAgent` はどちらもこの構造を満たします。PTY を使うバックエンド（tmux、iTerm2）ではエージェントがサブプロセスで動作するため、ハンドルを公開しません。
 */
export interface TeamAgentHandle {
  getStatus(): AgentStatus;
  getEventEmitter(): AgentEventEmitter | undefined;
  enqueueMessage(msg: string): void;
  abort(): void;
  /**
   * Last fatal error, when the agent failed to start or run.
   * Optional: both AgentInteractive and FakeAgent provide it; future
   * handles may not.
   *
   * 日本語
   * エージェントの起動または実行に失敗したときの、直近の致命的エラーです。AgentInteractive と FakeAgent はどちらもこの項目を提供しますが、将来のハンドルでは省略できるため任意です。
   */
  getError?(): string | undefined;
  /**
   * Conversation message history. Optional: in-process handles
   * (AgentInteractive, FakeAgent) provide it; PTY handles don't.
   * TeamManager reads it to recover round text emitted before its
   * event bridge attached.
   *
   * 日本語
   * 会話のメッセージ履歴です。プロセス内のハンドル（AgentInteractive、FakeAgent）は提供しますが、PTY のハンドルでは提供しないため任意です。TeamManager は、イベントの橋渡しを開始する前に出力されたラウンドのテキストを復元するために読み取ります。
   */
  getMessages?(): readonly AgentMessage[];
}

/**
 * Backend abstracts the display/pane management layer for multi-agent systems.
 *
 * Each display mode (in-process / tmux / iTerm2) implements this interface. The orchestration
 * layer (Arena, Team, etc.) delegates all pane operations through the backend,
 * making the display mode transparent.
 *
 * 日本語
 * Backend は、マルチエージェントシステムの表示とペイン管理を抽象化します。
 * プロセス内実行、tmux、iTerm2 の各表示モードがこのインターフェースを実装します。Arena や Team などのオーケストレーション層はすべてのペイン操作をバックエンドに委譲するため、表示モードの違いを意識せずに済みます。
 */
export interface Backend {
  /** Backend type identifier. （バックエンドの種類を示す識別子です。） */
  readonly type: DisplayMode;

  /**
   * Initialize the backend.
   * - in-process: runs in the current process (not yet implemented)
   * - tmux: verifies tmux availability, creates session
   * - iTerm2: verifies iTerm2 is running
   *
   * 日本語
   * バックエンドを初期化します。
   * - in-process は現在のプロセス内で実行します（未実装）。
   * - tmux は tmux の利用可否を確認し、セッションを作成します。
   * - iTerm2 は iTerm2 が起動中であることを確認します。
   */
  init(): Promise<void>;

  // ─── Agent Lifecycle ────────────────────────────────────────
  //
  // 日本語
  // ─── エージェントのライフサイクル ───

  /**
   * Spawn a new agent subprocess.
   *
   *
   * 日本語
   * 新しいエージェントのサブプロセスを起動します。config は起動時の設定（command、args、cwd、env など）です。エージェントのペインまたは PTY が作成され、利用できる状態になると解決する Promise を返します。
   * @param config - Agent spawn configuration (command, args, cwd, env, etc.)
   * @returns Promise that resolves when the agent's pane/PTY is created and ready.
   */
  spawnAgent(config: AgentSpawnConfig): Promise<void>;

  /**
   * Stop a specific agent.
   *
   * 日本語
   * 指定したエージェントを停止します。
   */
  stopAgent(agentId: string): void;

  /**
   * Get an in-process agent handle by id, when the backend keeps
   * agents in the current process. PTY-based backends do not expose
   * a handle and may omit this method.
   *
   * 日本語
   * エージェントを現在のプロセス内で管理している場合に、ID を指定してハンドルを取得します。PTY ベースのバックエンドはハンドルを公開せず、このメソッドを省略できます。
   */
  getAgent?(agentId: string): TeamAgentHandle | undefined;

  /**
   * Get the dedicated ContentGenerator an in-process agent was spawned
   * with, when the backend created one for an explicitly requested
   * per-agent route. Lets spawn callers verify a requested route
   * actually materialized instead of silently falling back to the
   * parent's generator. PTY-based backends run each agent in its own
   * process and may omit this method; note that TeamManager fails the
   * spawn of a model-selecting definition on a backend that omits it,
   * because absence makes the route unverifiable.
   *
   * 日本語
   * エージェントごとのルートを明示的に要求し、バックエンドが専用の ContentGenerator を作成した場合に、プロセス内のエージェントの起動に使ったジェネレーターを取得します。これにより起動元は、親のジェネレーターに黙ってフォールバックせず、要求したルートが実際に用意されたかを検証できます。各エージェントを別プロセスで動かす PTY ベースのバックエンドは、このメソッドを省略できます。ただしモデルを指定した定義を起動する場合は、メソッドがないとルートを検証できないため、TeamManager は起動を失敗として扱います。
   */
  getAgentContentGenerator?(agentId: string): ContentGenerator | undefined;

  /**
   * Get why the dedicated ContentGenerator could not be created for an
   * agent, when the backend swallowed the creation failure and fell
   * back to the parent's generator. Lets spawn callers surface the
   * underlying cause (missing API key, bad base URL, ...) instead of a
   * bare "route did not materialize". PTY-based backends may omit this
   * method.
   *
   * 日本語
   * 専用の ContentGenerator の作成に失敗し、バックエンドが例外を外へ送出せず親のジェネレーターにフォールバックした場合に、その原因を取得します。起動元は単に "route did not materialize" と報告する代わりに、API キーの不足や不正なベース URL などの原因を示せます。PTY ベースのバックエンドはこのメソッドを省略できます。
   */
  getAgentContentGeneratorError?(agentId: string): string | undefined;

  /**
   * Stop all running agents.
   *
   * 日本語
   * 実行中の全エージェントを停止します。
   */
  stopAll(): void;

  /**
   * Clean up all resources (kill processes, destroy panes/sessions).
   *
   * 日本語
   * プロセスの終了やペイン、セッションの破棄を含め、すべてのリソースを解放します。
   */
  cleanup(): Promise<void>;

  /**
   * Register a callback for agent exit events.
   *
   * 日本語
   * エージェントの終了イベントに対するコールバックを登録します。
   */
  setOnAgentExit(callback: AgentExitCallback): void;

  /**
   * Wait for all agents to exit, with an optional timeout.
   *
   *
   * 日本語
   * 全エージェントの終了を待ちます。タイムアウトは任意です。すべて終了すれば true、タイムアウトに達した場合は false を返します。
   * @returns true if all agents exited, false if timeout was reached.
   */
  waitForAll(timeoutMs?: number): Promise<boolean>;

  // ─── Active Agent & Navigation ──────────────────────────────
  //
  // 日本語
  // ─── アクティブなエージェントと切り替え操作 ───

  /**
   * Switch the active agent for screen capture and input routing.
   *
   * 日本語
   * 画面のキャプチャーと入力の転送先になるアクティブなエージェントを切り替えます。
   */
  switchTo(agentId: string): void;

  /**
   * Switch to the next agent in order.
   *
   * 日本語
   * 一覧で次に並ぶエージェントに切り替えます。
   */
  switchToNext(): void;

  /**
   * Switch to the previous agent in order.
   *
   * 日本語
   * 一覧で直前に並ぶエージェントに切り替えます。
   */
  switchToPrevious(): void;

  /**
   * Get the ID of the currently active agent.
   *
   * 日本語
   * 現在アクティブなエージェントの ID を取得します。
   */
  getActiveAgentId(): string | null;

  // ─── Screen Capture ─────────────────────────────────────────
  //
  // 日本語
  // ─── 画面のキャプチャー ───

  /**
   * Get the screen snapshot for the currently active agent.
   *
   *
   * 日本語
   * 現在アクティブなエージェントの画面スナップショットを取得します。取得できれば AnsiOutput を返し、アクティブなエージェントがいない場合や未対応の場合は null を返します。
   * @returns AnsiOutput or null if no active agent or not supported.
   */
  getActiveSnapshot(): AnsiOutput | null;

  /**
   * Get the screen snapshot for a specific agent.
   *
   *
   * 日本語
   * 指定したエージェントの画面スナップショットを取得します。キャプチャー対象は agentId で指定し、scrollOffset には現在の表示範囲からさかのぼる行数を指定します（既定値 0）。取得すれば AnsiOutput、見つからない場合や未対応の場合は null を返します。
   * @param agentId - Agent to capture
   * @param scrollOffset - Lines to scroll back from viewport (default: 0)
   * @returns AnsiOutput or null if not found or not supported.
   */
  getAgentSnapshot(agentId: string, scrollOffset?: number): AnsiOutput | null;

  /**
   * Get the maximum scrollback length for an agent's terminal buffer.
   *
   *
   * 日本語
   * エージェントの端末バッファーでさかのぼれる最大行数を取得します。未対応の場合は 0 を返します。
   * @returns Number of scrollable lines, or 0 if not supported.
   */
  getAgentScrollbackLength(agentId: string): number;

  // ─── Input ──────────────────────────────────────────────────
  //
  // 日本語
  // ─── 入力 ───

  /**
   * Forward input to the currently active agent's PTY stdin.
   *
   *
   * 日本語
   * 現在アクティブなエージェントの PTY の標準入力に入力を転送します。転送できた場合は true、それ以外は false を返します。
   * @returns true if input was forwarded, false otherwise.
   */
  forwardInput(data: string): boolean;

  /**
   * Write input to a specific agent's PTY stdin.
   *
   *
   * 日本語
   * 指定したエージェントの PTY の標準入力に書き込みます。書き込めた場合は true、それ以外は false を返します。
   * @returns true if input was written, false otherwise.
   */
  writeToAgent(agentId: string, data: string): boolean;

  // ─── Resize ─────────────────────────────────────────────────
  //
  // 日本語
  // ─── サイズ変更 ───

  /**
   * Resize all agent terminals/panes.
   *
   * 日本語
   * すべてのエージェントの端末またはペインのサイズを変更します。
   */
  resizeAll(cols: number, rows: number): void;

  // ─── External Session Info ─────────────────────────────────
  //
  // 日本語
  // ─── 外部セッションの情報 ───

  /**
   * Get a user-facing hint for how to attach to the external display session.
   *
   * When the backend runs in external mode (e.g., a detached tmux server),
   * this returns a shell command the user can run to view the agent panes.
   * Returns null if not applicable (e.g., running inside tmux or iTerm2).
   *
   * 日本語
   * 外部表示用セッションへの接続方法をユーザーに示します。デタッチした tmux サーバーなどの外部モードでは、ユーザーがエージェントのペインを表示するために実行できるシェルコマンドを返します。tmux 内や iTerm2 内での実行など、該当しない場合は null を返します。
   */
  getAttachHint(): string | null;
}

/**
 * Optional tmux backend configuration.
 *
 * 日本語
 * 任意の tmux バックエンド設定です。
 */
export interface TmuxBackendOptions {
  /** tmux server name for -L (when running outside tmux) （tmux の外で実行するときに -L で指定するサーバー名です。） */
  serverName?: string;
  /** tmux session name to use/create (when running outside tmux) （tmux の外で実行するときに、使用または作成するセッションの名前です。） */
  sessionName?: string;
  /** tmux window name to use/create (when running outside tmux) （tmux の外で実行するときに、使用または作成するウィンドウの名前です。） */
  windowName?: string;
  /** Pane title for this agent （このエージェントのペインのタイトルです。） */
  paneTitle?: string;
  /** Border style for inactive panes (tmux style string, e.g. "fg=blue") （非アクティブなペインの枠のスタイルです。tmux のスタイル文字列（例 "fg=blue"）で指定します。） */
  paneBorderStyle?: string;
  /** Border style for active pane (tmux style string, e.g. "fg=green,bold") （アクティブなペインの枠のスタイルです。tmux のスタイル文字列（例 "fg=green,bold"）で指定します。） */
  paneActiveBorderStyle?: string;
  /** Pane border format (default: "#{pane_title}") （ペインの枠の書式です。既定値は "#{pane_title}" です。） */
  paneBorderFormat?: string;
  /** Pane border status location （ペインの枠に付けるステータス表示の位置です。） */
  paneBorderStatus?: 'top' | 'bottom' | 'off';
  /** Leader pane width percentage (default: 30) （リーダーペインの幅をパーセントで指定します。既定値は 30 です。） */
  leaderPaneWidthPercent?: number;
  /** First split percent when inside tmux (default: 70) （tmux 内で最初に分割する際の割合です。既定値は 70 です。） */
  firstSplitPercent?: number;
}
