/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Service API Types
 *
 * These interfaces define the public API contract for the ControlService facade.
 * They provide type-safe, domain-grouped access to control plane functionality
 * for internal CLI code (nonInteractiveCli, session managers, etc.).
 *
 * 日本語
 * Service API の型定義
 *
 * これらのインターフェースは、ControlService ファサードの公開 API の契約を定義する。
 * CLI 内部のコード（nonInteractiveCli、セッションマネージャーなど）に対して、
 * 制御プレーン機能への型安全でドメインごとにまとまったアクセスを提供する。
 */

// 【補足】このファイルの役割: ControlService（packages/cli/src/nonInteractive/control/ControlService.ts）の
// ゲッター permission / system が返すオブジェクトの型を定める。実装は PermissionController / SystemController。
// McpServiceAPI と HookServiceAPI は将来用の定義で、現状 ControlService 側の実装はコメントアウトされており使われていない。
// TypeScript のインターフェースは構造的型付け（structural typing）で、Java と違い implements 宣言が無くても
// 同じ形のオブジェクトなら適合する（ControlService はオブジェクトリテラルを返している）。
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type {
  MCPServerConfig,
  TeammateApprovalRequestEvent,
  WorkflowApproval,
} from '@qwen-code/qwen-code-core';
import type { PermissionSuggestion } from '../../types.js';

/**
 * Permission Service API
 *
 * Provides permission-related operations including tool execution approval,
 * permission suggestions, and tool call monitoring callbacks.
 *
 * 日本語
 * 権限（Permission）サービス API
 *
 * ツール実行の承認、権限候補の作成、ツール呼び出し監視用コールバックなど、権限関連の操作を提供する。
 */
export interface PermissionServiceAPI {
  /**
   * Build UI suggestions for tool confirmation dialogs
   *
   * Creates actionable permission suggestions based on tool confirmation details,
   * helping host applications present appropriate approval/denial options.
   *
   * 日本語
   * ツール確認ダイアログ向けの UI 候補を組み立てる。
   * ツールの確認詳細をもとに選択可能な権限候補を作り、ホストアプリケーションが適切な承認/拒否の選択肢を
   * 提示できるようにする。
   *
   * @param confirmationDetails - Tool confirmation details (type, title, metadata)（ツールの確認詳細。種類・タイトル・メタデータ）
   * @returns Array of permission suggestions or null if details are invalid（権限候補の配列。詳細が不正なら null）
   */
  buildPermissionSuggestions(
    confirmationDetails: unknown,
  ): PermissionSuggestion[] | null;

  /**
   * Get callback for monitoring tool call status updates
   *
   * Returns a callback function that should be passed to executeToolCall
   * to enable integration with CoreToolScheduler updates. This callback
   * handles outgoing permission requests for tools awaiting approval.
   *
   * 日本語
   * ツール呼び出しの状態更新を監視するコールバックを取得する。
   * executeToolCall に渡すべきコールバック関数を返し、CoreToolScheduler の更新と連携できるようにする。
   * このコールバックは、承認待ちのツールについて送信側の権限リクエスト（SDK への can_use_tool）を処理する。
   *
   * @returns Callback function that processes tool call updates（ツール呼び出しの更新を処理するコールバック関数）
   */
  getToolCallUpdateCallback(): (toolCalls: unknown[]) => void;

  /**
   * Handle a teammate tool approval request routed via the
   * TEAMMATE_APPROVAL_REQUEST team event. Stream-json sessions ask the
   * SDK host for permission; other modes are handled by the caller.
   *
   * 日本語
   * TEAMMATE_APPROVAL_REQUEST チームイベント経由で届いた、チームメイトのツール承認リクエストを処理する。
   * stream-json セッションでは SDK ホストに権限を問い合わせる。それ以外のモードは呼び出し側が処理する。
   */
  handleTeammateApproval(event: TeammateApprovalRequestEvent): Promise<void>;

  // 【補足】ワークフロー実行中の承認待ち（runId と approval で特定）を SDK に問い合わせ、
  // 結果を WorkflowRunRegistry に返す。approvalSignal が中断されたら問い合わせをやめてキャンセル扱いにする。

  handleWorkflowApproval(
    runId: string,
    approval: WorkflowApproval,
    rawArgs: Record<string, unknown>,
    approvalSignal: AbortSignal,
  ): Promise<void>;
}

/**
 * System Service API
 *
 * Provides system-level operations for the control system.
 *
 * Note: System messages and slash commands are NOT part of the control system API.
 * They are handled independently via buildSystemMessage() from nonInteractiveHelpers.ts,
 * regardless of whether the control system is available.
 *
 * 日本語
 * システム（System）サービス API
 *
 * 制御システムのためのシステムレベルの操作を提供する。
 *
 * 注: system メッセージとスラッシュコマンドは制御システム API の一部ではない。
 * それらは制御システムが利用可能かどうかに関係なく、nonInteractiveHelpers.ts の buildSystemMessage() で
 * 独立して処理される。
 */
export interface SystemServiceAPI {
  /**
   * Get control capabilities
   *
   * Returns the control capabilities object indicating what control
   * features are available. Used exclusively for the initialize control
   * response. System messages do not include capabilities as they are
   * independent of the control system.
   *
   * 日本語
   * 制御能力（capabilities）を取得する。
   * どの制御機能が利用可能かを示す capabilities オブジェクトを返す。initialize の制御応答でのみ使われる。
   * system メッセージは制御システムから独立しているため、capabilities を含まない。
   *
   * @returns Control capabilities object（制御能力オブジェクト）
   */
  getControlCapabilities(): Record<string, unknown>;
}

/**
 * MCP Service API
 *
 * Provides Model Context Protocol server interaction including
 * lazy client initialization and server discovery.
 *
 * 日本語
 * MCP サービス API
 *
 * クライアントの遅延初期化やサーバーの列挙を含む、Model Context Protocol サーバーとのやり取りを提供する。
 * 【補足】現状は未使用（ControlService の mcp ゲッターはコメントアウトされている）。
 */
export interface McpServiceAPI {
  /**
   * Get or create MCP client for a server (lazy initialization)
   *
   * Returns an existing client from cache or creates a new connection
   * if this is the first request for the server. Handles connection
   * lifecycle and error recovery.
   *
   * 日本語
   * サーバー用の MCP クライアントを取得、なければ作成する（遅延初期化）。
   * キャッシュ済みのクライアントがあればそれを返し、そのサーバーへの初回リクエストなら新しく接続する。
   * 接続のライフサイクル管理とエラーからの回復も扱う。
   *
   * @param serverName - Name of the MCP server to connect to（接続先の MCP サーバー名）
   * @returns Promise resolving to client instance and server configuration（クライアントとサーバー設定で解決する Promise）
   * @throws Error if server is not configured or connection fails（サーバーが未設定、または接続に失敗した場合）
   */
  getMcpClient(serverName: string): Promise<{
    client: Client;
    config: MCPServerConfig;
  }>;

  /**
   * List all available MCP servers
   *
   * Returns names of both SDK-managed and CLI-managed MCP servers
   * that are currently configured or connected.
   *
   * 日本語
   * 利用可能なすべての MCP サーバーを列挙する。
   * 現在設定済みまたは接続済みの、SDK 管理と CLI 管理の両方の MCP サーバー名を返す。
   *
   * @returns Array of server names（サーバー名の配列）
   */
  listServers(): string[];
}

/**
 * Hook Service API
 *
 * Provides hook callback processing (placeholder for future expansion).
 *
 * 日本語
 * フック（Hook）サービス API
 *
 * フックコールバックの処理を提供する（将来の拡張のための仮置き）。
 */
export interface HookServiceAPI {
  // Future: Hook-related methods will be added here
  // For now, hook functionality is handled only via control requests
  // 将来: フック関連のメソッドはここに追加される。
  // 現時点では、フック機能は制御リクエスト経由でのみ扱われる。
  // 【注意: 実装との差異】上の英語では「今はメソッドが無い」趣旨だが、registerHookCallback がすでに宣言されている
  // （ただし実装しているクラスは無く、このインターフェース自体が未使用）。
  registerHookCallback(callback: unknown): void;
}
