/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MCP Auth pseudo-tool.
 *
 * When an MCP server responds with 401 during connection, this tool is
 * injected into the tool registry so the model can guide the user through
 * OAuth authentication within the conversation flow.
 *
 * After successful authentication the server is restarted, real tools are
 * discovered, and this pseudo-tool is automatically removed.
 *
 * 日本語
 * MCP 認証用の擬似ツール（pseudo-tool）。
 *
 * MCP サーバーが接続時に 401（未認証）を返した場合、このツールがツールレジストリに注入され、
 * モデルが会話の流れの中でユーザーを OAuth 認証へ案内できるようにする。
 *
 * 認証に成功するとサーバーが再起動され、本物のツールが発見（discover）され、
 * この擬似ツールは自動的に削除される。
 *
 * 【補足】このファイルの役割: 上記の擬似ツール `mcp__<サーバー名>__authenticate` の定義と実行処理。
 * mcp/sessionMcpManager/sessionMcpManager.ts が 401 を検知したときに new McpAuthTool(...) で生成する。
 * これが無いと、認証が必要な MCP サーバーは単に「使えない」状態になり、ユーザーは
 * CLI の外で手動認証する方法を探さなければならない。
 * 実行モードは 2 通り:
 * - 対話（TUI）モード: OAuth フロー完了まで待ち、同じターンで本物のツールを使えるようにする。
 * - 非対話（-p）モード: 認可 URL だけをすぐ返し、残りのフローはバックグラウンドで続行する。
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type PayloadResult,
  type ToolLiveOutput,
  type ToolResult,
} from './tools.js';
import {
  buildMcpToolName,
  isMcpToolName,
  MCP_QUALIFIED_NAME_SEPARATOR,
} from '../mcp/tools/mcp-tool.js';
import type { MCPServerConfig } from '../config/config.js';
import { MCPOAuthProvider } from '../mcp/connector/oauth/provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { runLogger } from '../utils/runLogger.js';
import { getErrorMessage } from '../utils/errors.js';

// 【補足】擬似ツール名の末尾部分（mcp__<server>__authenticate の authenticate）。
const AUTH_TOOL_SUFFIX = 'authenticate';

/**
 * Build the registry name for an MCP auth pseudo-tool.
 * Follows the standard MCP naming: `mcp__{serverName}__authenticate`
 *
 * 日本語
 * MCP 認証擬似ツールのレジストリ登録名を作る。
 * 標準の MCP ツール命名規則 `mcp__{serverName}__authenticate` に従う。
 */
export function buildMcpAuthToolName(serverName: string): string {
  return buildMcpToolName(serverName, AUTH_TOOL_SUFFIX);
}

/**
 * Check whether a tool name is an MCP auth pseudo-tool.
 *
 * 日本語
 * ツール名が MCP 認証擬似ツールかどうかを判定する。
 * 【補足】MCP ツール名の形式で、かつ `__authenticate` で終わるものを認証擬似ツールとみなす。
 */
export function isMcpAuthToolName(name: string): boolean {
  return (
    isMcpToolName(name) &&
    name.endsWith(`${MCP_QUALIFIED_NAME_SEPARATOR}${AUTH_TOOL_SUFFIX}`)
  );
}

// ─── Invocation ─────────────────────────────────────────────────────────────
// （ツール呼び出し 1 回分の実行処理）

type AuthParams = Record<string, never>;

// 【補足】実行に必要な情報をまとめたもの。McpAuthTool.createInvocation() で組み立てて渡す。
interface McpAuthToolContext {
  serverName: string;
  serverConfig: MCPServerConfig;
  /** Returns the number of tools discovered after reconnecting. （再接続後に発見したツール数を返す） */
  // 【補足】認証完了後にサーバーを再起動し、本物のツールを登録する処理（sessionMcpManager.ts 側が提供）。
  onAuthComplete: () => Promise<number>;
  /**
   * Whether the host CLI is running in interactive (TUI) mode. Determines
   * whether the tool awaits the full OAuth flow (TUI: better UX, same-turn
   * tool use after auth completes) or returns the URL immediately and lets
   * the flow complete in the background (non-interactive: avoids hanging
   * the event loop on the callback server when no browser is available).
   *
   * 日本語
   * ホストの CLI が対話（TUI）モードで動いているか。これにより、ツールが OAuth フロー全体の
   * 完了を待つ（TUI: 体験が良く、認証完了後に同じターンでツールを使える）か、URL をすぐ返して
   * 残りのフローをバックグラウンドで完了させる（非対話: ブラウザが無い環境で、コールバック
   * サーバーを待ってイベントループが止まり続けるのを避ける）かが決まる。
   */
  interactive: boolean;
}

class McpAuthToolInvocation extends BaseToolInvocation<AuthParams, ToolResult> {
  // 【補足】実行後に UI の説明文を「認証済み」等へ差し替えるための値。null の間は既定の説明を使う。
  private completedDescription: string | null = null;

  constructor(
    params: AuthParams,
    toolName: string,
    displayName: string,
    private readonly ctx: McpAuthToolContext,
  ) {
    super(params, toolName, displayName);
  }

  getDescription(): string {
    return (
      this.completedDescription ??
      `Authenticate MCP server "${this.ctx.serverName}"`
    );
  }

  // 【補足】サーバー設定から OAuth 設定（未設定なら有効扱い）と接続 URL を取り出し、
  // サーバーごとのトークン保存先を使う OAuth プロバイダーを作って、モードに応じた処理へ振り分ける。
  // updateOutput は実行中の進捗メッセージ（同意ダイアログ等）を UI へ逐次送るためのコールバック。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
  ): Promise<ToolResult> {
    const { serverName, serverConfig, onAuthComplete, interactive } = this.ctx;
    const oauthConfig = serverConfig.oauth ?? { enabled: true };
    const serverUrl = serverConfig.httpUrl || serverConfig.url;
    const provider = new MCPOAuthProvider(
      MCPOAuthTokenStorage.forServer(serverName, serverConfig),
    );

    if (interactive) {
      return this.executeInteractive(
        provider,
        serverName,
        oauthConfig,
        serverUrl,
        onAuthComplete,
        updateOutput,
      );
    }
    return this.executeNonInteractive(
      provider,
      serverName,
      oauthConfig,
      serverUrl,
      onAuthComplete,
    );
  }

  /**
   * Interactive (TUI) path: synchronously drive the full OAuth flow so that
   * when this tool returns, real MCP tools are already registered and the
   * model can call them in the same turn. Preserves the pre-existing TUI UX
   * end-to-end — including the consent dialog and browser-open banner that
   * the provider emits by default.
   *
   * 日本語
   * 対話（TUI）モードの経路: OAuth フロー全体を同期的に（完了まで待って）進めるので、このツールが
   * 返る時点で本物の MCP ツールは登録済みになり、モデルは同じターンでそれを呼べる。プロバイダーが
   * 既定で出す同意ダイアログやブラウザ起動バナーも含め、従来の TUI の体験を最初から最後まで維持する。
   * 【補足】結果は 3 通り: (1) 認証成功 + ツール発見 → 成功、(2) 認証成功だがツール 0 件 →
   * 再接続失敗とみなしエラー付き結果、(3) 認証失敗（例外）→ エラー結果。いずれも例外は投げない。
   */
  private async executeInteractive(
    provider: MCPOAuthProvider,
    serverName: string,
    oauthConfig: NonNullable<MCPServerConfig['oauth']>,
    serverUrl: string | undefined,
    onAuthComplete: () => Promise<number>,
    updateOutput?: (output: ToolLiveOutput) => void,
  ): Promise<ToolResult> {
    try {
      await provider.authenticate(serverName, oauthConfig, serverUrl, {
        onMessage: updateOutput ? (msg) => updateOutput(msg) : undefined,
      });

      runLogger.log(
        `MCP auth tool: authentication succeeded for "${serverName}", restarting server...`,
      );

      const toolCount = await onAuthComplete();

      if (toolCount > 0) {
        this.completedDescription = `Authenticated — ${toolCount} tool(s) now available`;
        const toolUseResult: PayloadResult = {
          summary: `Authenticated with **${serverName}** — ${toolCount} tool(s) discovered`,
          payload: serverName,
        };
        return {
          llmContent:
            `Successfully authenticated with MCP server "${serverName}". ` +
            `The server has been reconnected and ${toolCount} tool(s) are now available. ` +
            `Use the server's tools in your next response.`,
          returnDisplay: `Authenticated with **${serverName}** — ${toolCount} tool(s) discovered`,
          toolUseResult,
        };
      }

      this.completedDescription = `Authenticated but no tools discovered`;
      const toolUseResult: PayloadResult = {
        summary: `Authenticated with **${serverName}** but reconnection failed — no tools discovered`,
        payload: serverName,
      };
      return {
        llmContent:
          `Authenticated with MCP server "${serverName}" but no tools were discovered after reconnecting. ` +
          `The server may have failed to reconnect.`,
        returnDisplay: `Authenticated with **${serverName}** but reconnection failed — no tools discovered`,
        toolUseResult,
        error: {
          message: 'Authentication succeeded but tool discovery failed',
        },
      };
    } catch (error) {
      const errMsg = getErrorMessage(error);
      runLogger.warn(
        `MCP auth tool: authentication failed for "${serverName}": ${errMsg}`,
      );
      this.completedDescription = `Authentication failed`;
      return {
        llmContent: `Authentication failed for MCP server "${serverName}": ${errMsg}.`,
        returnDisplay: `Authentication failed: ${errMsg}`,
        error: {
          message: errMsg,
        },
      };
    }
  }

  /**
   * Non-interactive (-p / print mode) path: return the authorize URL to the
   * model as soon as it's built, and let the rest of the OAuth flow run in
   * the background. Rationale:
   *   - No browser or TTY is available, so blocking on `callbackServer` would
   *     just hang the session until the watchdog killed it.
   *   - The user will complete authorization out of band (possibly after this
   *     process has exited); the token gets persisted to disk on success and
   *     becomes available to the next session.
   *   - the first-party flow has no silent-completion path through `authenticate()` (token
   *     refresh goes through `getValidToken`), so we simply await the URL —
   *     no Promise.race is needed.
   *
   * 日本語
   * 非対話（-p / print モード）の経路: 認可 URL ができた時点ですぐモデルに返し、OAuth フローの残りは
   * バックグラウンドで実行させる。理由:
   *   - ブラウザも TTY も無いので、`callbackServer` を待ってブロックすると、ウォッチドッグに
   *     強制終了されるまでセッションが止まってしまうだけ。
   *   - ユーザーは別経路で（このプロセス終了後かもしれない）認可を完了させる。成功すれば
   *     トークンがディスクに保存され、次のセッションから使える。
   *   - 自前（first-party）のフローには `authenticate()` 経由で黙って完了する経路が無い
   *     （トークン更新は `getValidToken` 経由）ので、単に URL を待てばよく、Promise.race は不要。
   *
   * 【補足】処理の流れ:
   * 1. 外から resolve できる Promise（authUrlPromise）を作り、onAuthUrl コールバックで URL を受け取る。
   *    `let resolveAuthUrl!` の `!` は「代入前に使わない」とコンパイラに伝える確定代入アサーション。
   * 2. authenticate() をブラウザ起動・同意確認なしで開始する（await しない）。
   * 3. 完了時の再接続処理をバックグラウンドで登録する（`void` は Promise を意図的に放置する印）。
   * 4. URL が届くか、URL 発行前にフローが失敗するかのどちらか早い方を待つ。
   * 5. URL をユーザーに開いてもらうよう LLM に伝える結果を返す。
   */
  private async executeNonInteractive(
    provider: MCPOAuthProvider,
    serverName: string,
    oauthConfig: NonNullable<MCPServerConfig['oauth']>,
    serverUrl: string | undefined,
    onAuthComplete: () => Promise<number>,
  ): Promise<ToolResult> {
    let resolveAuthUrl!: (url: string) => void;
    const authUrlPromise = new Promise<string>((resolve) => {
      resolveAuthUrl = resolve;
    });

    const oauthPromise = provider.authenticate(
      serverName,
      oauthConfig,
      serverUrl,
      {
        skipBrowserOpen: true,
        skipConsent: true,
        onAuthUrl: (url) => resolveAuthUrl(url),
      },
    );

    // Best-effort background continuation. If the user completes the flow
    // before this process exits, we'll reconnect the server and swap real
    // tools into the registry. If the process exits first (the common case
    // in -p), the token is still persisted to disk for next session.
    // ベストエフォートのバックグラウンド継続処理。このプロセスが終了する前にユーザーがフローを
    // 完了すれば、サーバーに再接続して本物のツールをレジストリに入れ替える。先にプロセスが終了した
    // 場合（-p では普通こちら）でも、トークンは次のセッション用にディスクへ保存される。
    void oauthPromise
      .then(async () => {
        try {
          const toolCount = await onAuthComplete();
          runLogger.log(
            `MCP auth tool: background OAuth complete for "${serverName}", ${toolCount} tool(s) discovered`,
          );
        } catch (err) {
          runLogger.warn(
            `MCP auth tool: background reconnect failed for "${serverName}": ${getErrorMessage(err)}`,
          );
        }
      })
      .catch((err) => {
        runLogger.warn(
          `MCP auth tool: background OAuth flow failed for "${serverName}": ${getErrorMessage(err)}`,
        );
      });

    try {
      // Wait for the URL, with early-reject if the flow fails before we
      // ever see one (discovery 404, dynamic-registration failure, etc.).
      // URL を待つ。ただし URL を受け取る前にフローが失敗した場合（ディスカバリーの 404、
      // 動的クライアント登録の失敗など）は早期に reject する。
      const authUrl = await new Promise<string>((resolve, reject) => {
        authUrlPromise.then(resolve, reject);
        oauthPromise.catch(reject);
      });

      this.completedDescription = `Awaiting browser authorization`;
      const toolUseResult: PayloadResult = {
        summary: `Authorize **${serverName}** at ${authUrl}`,
        payload: authUrl,
      };
      return {
        llmContent:
          `MCP server "${serverName}" requires OAuth authentication. ` +
          `Ask the user to open this URL in their browser to authorize:\n\n${authUrl}\n\n` +
          `Once authorization completes, the server's tools will become available automatically on the next turn. ` +
          `Do not call any other "${serverName}" tools until the user confirms they have completed the flow.`,
        returnDisplay: `Authorize **${serverName}** at ${authUrl}`,
        toolUseResult,
      };
    } catch (error) {
      const errMsg = getErrorMessage(error);
      runLogger.warn(
        `MCP auth tool: OAuth flow failed before URL was issued for "${serverName}": ${errMsg}`,
      );
      this.completedDescription = `OAuth start failed`;
      return {
        llmContent:
          `Failed to start OAuth flow for MCP server "${serverName}": ${errMsg}. ` +
          `Ask the user to verify the server is reachable and exposes an OAuth discovery endpoint.`,
        returnDisplay: `OAuth start failed: ${errMsg}`,
        error: {
          message: errMsg,
        },
      };
    }
  }
}

// ─── Tool declaration ───────────────────────────────────────────────────────
// （ツール定義）

// 【補足】認証擬似ツールの定義。モデル専用（MODEL_ONLY_HINTS：スクリプトからは呼べない）。
// コンストラクタでは、接続方式（httpUrl があれば HTTP、url なら SSE）と URL を説明文に埋め込み、
// 「このツールは単独で呼ぶこと」「認証完了後の次ターンから本物のツールが使える」と LLM に伝える。
// 引数は取らない（空オブジェクトのスキーマ）。
export class McpAuthTool extends BaseDeclarativeTool<AuthParams, ToolResult> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  readonly serverName: string;

  constructor(
    serverName: string,
    private readonly serverConfig: MCPServerConfig,
    private readonly onAuthComplete: () => Promise<number>,
    private readonly interactive: boolean,
  ) {
    const toolName = buildMcpAuthToolName(serverName);
    const transport = serverConfig.httpUrl
      ? 'HTTP'
      : serverConfig.url
        ? 'SSE'
        : 'remote';
    const url = serverConfig.httpUrl || serverConfig.url || '';

    super(
      toolName,
      `${serverName} - authenticate (MCP)`,
      `The \`${serverName}\` MCP server (${transport} at ${url}) is installed but requires authentication. ` +
        `Call this tool to start the OAuth flow — you'll receive an authorization URL to complete in your browser. ` +
        `Once authentication is complete, the server's real tools will become available automatically. ` +
        `IMPORTANT: Call this tool ALONE — do not call any other \`${serverName}\` tools in the same turn. ` +
        `Its tools will only be available after this authentication completes and the next turn begins.`,
      Kind.Other,
      { type: 'object', properties: {} },
      // 【補足】次の 2 つの /* */ は引数名のラベル。canUpdateOutput を true にするのは OAuth の進捗メッセージを流すため。
      /* isOutputMarkdown （出力を Markdown として表示する） */ true,
      /* canUpdateOutput （実行中に出力を逐次更新できる） */ true,
    );
    this.serverName = serverName;
  }

  // 【補足】自動権限モードの分類器（permissions/permission-modes/auto/classifier.ts）に見せる入力。
  // 引数が無いので、どのサーバーの認証かだけを渡す。
  override toClassifierInput(_input: AuthParams): unknown {
    return {
      mcp_server: this.serverName,
      action: 'authenticate',
    };
  }

  protected override validateToolParamValues(
    _params: AuthParams,
  ): string | null {
    return null;
  }

  protected createInvocation(
    params: AuthParams,
    toolName: string,
    displayName: string,
  ): BaseToolInvocation<AuthParams, ToolResult> {
    return new McpAuthToolInvocation(params, toolName, displayName, {
      serverName: this.serverName,
      serverConfig: this.serverConfig,
      onAuthComplete: this.onAuthComplete,
      interactive: this.interactive,
    });
  }
}
