/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Control Service - Public Programmatic API
 *
 * Provides type-safe access to control plane functionality for internal
 * CLI code. This is the ONLY programmatic interface that should be used by:
 * - nonInteractiveCli
 * - Session managers
 * - Tool execution handlers
 * - Internal CLI logic
 *
 * DO NOT use ControlDispatcher or controllers directly from application code.
 *
 * Architecture:
 * - ControlContext stores shared session state (Layer 1)
 * - ControlDispatcher handles protocol-level routing (Layer 2)
 * - ControlService provides programmatic API for internal CLI usage (Layer 3)
 *
 * ControlService and ControlDispatcher share controller instances to ensure
 * a single source of truth. All higher level code MUST access the control
 * plane exclusively through ControlService.
 *
 * 日本語
 * Control Service — 公開プログラム API
 *
 * CLI 内部のコードに対して、制御プレーン機能への型安全なアクセスを提供する。
 * 以下が使ってよい唯一のプログラム的インターフェースである:
 * - nonInteractiveCli
 * - セッションマネージャー
 * - ツール実行ハンドラー
 * - CLI 内部のロジック
 *
 * アプリケーションコードから ControlDispatcher やコントローラーを直接使ってはならない。
 *
 * アーキテクチャ:
 * - ControlContext がセッションの共有状態を保持する（第 1 層）
 * - ControlDispatcher がプロトコルレベルのルーティングを担う（第 2 層）
 * - ControlService が CLI 内部向けのプログラム API を提供する（第 3 層）
 *
 * ControlService と ControlDispatcher は、信頼できる唯一の情報源（single source of truth）を
 * 保証するためにコントローラーのインスタンスを共有する。上位のコードはすべて、
 * 制御プレーンへのアクセスを ControlService 経由に限定しなければならない（MUST）。
 */

// 【補足】このファイルの役割: 制御プレーンのファサード（Facade）。生成元は
// packages/cli/src/nonInteractive/session.ts（new ControlService(context, dispatcher)）。
// 主な利用者: packages/cli/src/nonInteractiveCli.ts が
// controlService.permission.getToolCallUpdateCallback() をツールスケジューラーに渡し、
// ツール実行の承認待ち（awaiting_approval）を SDK への can_use_tool 問い合わせに橋渡しする。
import type { IControlContext } from './ControlContext.js';
import type { ControlDispatcher } from './ControlDispatcher.js';
import type {
  PermissionServiceAPI,
  SystemServiceAPI,
  // McpServiceAPI,
  // HookServiceAPI,
  // （上 2 つは将来の mcp / hook API 用で、現在はコメントアウトされている）
} from './types/serviceAPIs.js';

/**
 * Control Service
 *
 * Facade layer providing domain-grouped APIs for control plane operations.
 * Shares controller instances with ControlDispatcher to ensure single source
 * of truth and state consistency.
 *
 * 日本語
 * Control Service
 *
 * 制御プレーンの操作をドメインごとにまとめた API を提供するファサード層。
 * 信頼できる唯一の情報源と状態の一貫性を保つため、ControlDispatcher とコントローラーのインスタンスを共有する。
 */
export class ControlService {
  private dispatcher: ControlDispatcher;

  /**
   * Construct ControlService
   *
   * 日本語
   * ControlService を構築する。
   *
   * @param context - Control context (unused directly, passed to dispatcher)（制御コンテキスト。直接は使わず、ディスパッチャー側が保持する）
   * @param dispatcher - Control dispatcher that owns the controller instances（コントローラーのインスタンスを所有する制御ディスパッチャー）
   */
  constructor(context: IControlContext, dispatcher: ControlDispatcher) {
    this.dispatcher = dispatcher;
  }

  /**
   * Permission Domain API
   *
   * Handles tool execution permissions, approval checks, and callbacks.
   * Delegates to the shared PermissionController instance.
   *
   * 日本語
   * 権限（Permission）ドメインの API。
   * ツール実行の権限、承認チェック、コールバックを扱う。共有の PermissionController インスタンスへ委譲する。
   *
   * 【補足】`get permission()` はゲッター（プロパティのように `service.permission` で呼べるメソッド）。
   * `.bind(controller)` でメソッドの this をコントローラーに固定してから渡している。
   * JavaScript ではメソッドを変数に取り出すと this が失われるため、これが必要（Java のメソッド参照とは挙動が違う）。
   */
  get permission(): PermissionServiceAPI {
    const controller = this.dispatcher.permissionController;
    return {
      /**
       * Build UI suggestions for tool confirmation dialogs
       *
       * Creates actionable permission suggestions based on tool confirmation details.
       *
       * 日本語
       * ツール確認ダイアログ向けの UI 候補を組み立てる。
       * ツールの確認詳細をもとに、選択可能な権限の候補を作る。
       *
       * @param confirmationDetails - Tool confirmation details（ツールの確認詳細）
       * @returns Array of permission suggestions or null（権限候補の配列、または null）
       */
      buildPermissionSuggestions:
        controller.buildPermissionSuggestions.bind(controller),

      /**
       * Get callback for monitoring tool call status updates
       *
       * Returns callback function for integration with CoreToolScheduler.
       *
       * 日本語
       * ツール呼び出しの状態更新を監視するコールバックを取得する。
       * CoreToolScheduler と連携するためのコールバック関数を返す。
       *
       * @returns Callback function for tool call updates（ツール呼び出し更新用のコールバック関数）
       */
      getToolCallUpdateCallback:
        controller.getToolCallUpdateCallback.bind(controller),

      /**
       * Handle a teammate tool approval request (stream-json sessions).
       * （チームメイト（サブエージェント）のツール承認リクエストを処理する。stream-json セッション用）
       */
      handleTeammateApproval:
        controller.handleTeammateApproval.bind(controller),

      // 【補足】ワークフローの承認リクエストを SDK に問い合わせる（詳細は permissionController.ts 参照）。

      handleWorkflowApproval:
        controller.handleWorkflowApproval.bind(controller),
    };
  }

  /**
   * System Domain API
   *
   * Handles system-level operations and session management.
   * Delegates to the shared SystemController instance.
   *
   * 日本語
   * システム（System）ドメインの API。
   * システムレベルの操作とセッション管理を扱う。共有の SystemController インスタンスへ委譲する。
   */
  get system(): SystemServiceAPI {
    const controller = this.dispatcher.systemController;
    return {
      /**
       * Get control capabilities
       *
       * Returns the control capabilities object indicating what control
       * features are available. Used exclusively for the initialize
       * control response. System messages do not include capabilities.
       *
       * 日本語
       * 制御能力（capabilities）を取得する。
       * どの制御機能が利用可能かを示す capabilities オブジェクトを返す。
       * initialize 制御リクエストへの応答でのみ使われ、system メッセージには capabilities は含まれない。
       *
       * @returns Control capabilities object（制御能力オブジェクト）
       */
      getControlCapabilities: () => controller.buildControlCapabilities(),
    };
  }

  /**
   * MCP Domain API
   *
   * Handles Model Context Protocol server interactions.
   * Delegates to the shared MCPController instance.
   *
   * 日本語
   * MCP ドメインの API。
   * Model Context Protocol サーバーとのやり取りを扱う。共有の MCPController インスタンスへ委譲する。
   *
   * 【補足】下のコードは丸ごとコメントアウトされた将来用の案で、現在は無効。
   * 中の英語コメントの要旨: getMcpClient はサーバー名から MCP クライアントを取得（なければ遅延生成）する予定で、
   * 現状はプレースホルダーとして例外を投げる。listServers は SDK 側・CLI 側の MCP サーバー名を重複なく列挙する。
   * なお MCPController というクラスは現存せず、相当するのは SdkMcpController。
   */
  // get mcp(): McpServiceAPI {
  //   return {
  //     /**
  //      * Get or create MCP client for a server (lazy initialization)
  //      *
  //      * Returns existing client or creates new connection.
  //      *
  //      * @param serverName - Name of the MCP server
  //      * @returns Promise with client and config
  //      */
  //     getMcpClient: async (serverName: string) => {
  //       // MCPController has a private method getOrCreateMcpClient
  //       // We need to expose it via the API
  //       // For now, throw error as placeholder
  //       // The actual implementation will be added when we update MCPController
  //       throw new Error(
  //         `getMcpClient not yet implemented in ControlService. Server: ${serverName}`,
  //       );
  //     },
  //
  //     /**
  //      * List all available MCP servers
  //      *
  //      * Returns names of configured/connected MCP servers.
  //      *
  //      * @returns Array of server names
  //      */
  //     listServers: () => {
  //       // Get servers from context
  //       const sdkServers = Array.from(
  //         this.dispatcher.mcpController['context'].sdkMcpServers,
  //       );
  //       const cliServers = Array.from(
  //         this.dispatcher.mcpController['context'].mcpClients.keys(),
  //       );
  //       return [...new Set([...sdkServers, ...cliServers])];
  //     },
  //   };
  // }

  /**
   * Hook Domain API
   *
   * Handles hook callback processing (placeholder for future expansion).
   * Delegates to the shared HookController instance.
   *
   * 日本語
   * フック（Hook）ドメインの API。
   * フックコールバックの処理を扱う（将来の拡張のための仮置き）。共有の HookController インスタンスへ委譲する。
   * 【補足】下のコードもコメントアウトされており無効（HookController はまだ公開メソッドを持たないため）。
   */
  // get hook(): HookServiceAPI {
  //   // HookController has no public methods yet - controller access reserved for future use
  //   return {};
  // }

  /**
   * Cleanup all controllers
   *
   * Should be called on session shutdown. Delegates to dispatcher's shutdown
   * method to ensure all controllers are properly cleaned up.
   *
   * 日本語
   * すべてのコントローラーを後片付けする。
   * セッション終了時に呼ぶこと。全コントローラーが確実に後片付けされるよう、ディスパッチャーの shutdown() に委譲する。
   */
  cleanup(): void {
    // Delegate to dispatcher which manages controller cleanup
    // コントローラーの後片付けを管理するディスパッチャーに委譲する
    this.dispatcher.shutdown();
  }
}
