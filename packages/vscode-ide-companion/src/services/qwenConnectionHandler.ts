/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Qwen Connection Handler
 *
 * Handles Qwen Agent connection establishment, authentication, and session creation
 *
 * 日本語
 * Qwen 接続ハンドラー。
 * Qwen エージェントとの接続確立、認証、セッション作成を担当する。
 */

// 【補足】このファイルの役割:
// qwenAgentManager.ts の QwenAgentManager.connect() から呼ばれ、次の順に処理する。
// 1. VS Code の http.proxy 設定があれば CLI に --proxy として渡す
// 2. AcpConnection.connect() で qwen CLI を ACP モードの子プロセスとして起動（失敗時は最大 3 回、指数バックオフで再試行）
// 3. ACP の session/new でチャットセッションを作成（認証が必要なら authenticate してから再作成）
// 4. session/new の応答から、現在のモデル・選択可能なモデル・承認モード（Approval Mode）を取り出して返す
// 返した QwenConnectionResult は QwenAgentManager を通じてチャット画面（Webview）の初期表示に使われる。

import { logger } from '../utils/logger.js';
import * as vscode from 'vscode';
import type { AcpConnection } from './acpConnection.js';
import { isAuthenticationRequiredError } from '../utils/authErrors.js';
import { authMethod } from '../types/acpTypes.js';
import {
  extractModelInfoFromNewSessionResult,
  extractSessionModeState,
  extractSessionModelState,
} from '../utils/acpModelInfo.js';
import { getErrorMessage } from '../utils/errorMessage.js';
import type { ModelInfo } from '@agentclientprotocol/sdk';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';

// 【補足】connect() の結果。
// - sessionCreated: セッションの作成に成功したか
// - requiresAuth: 自動認証が無効で、ユーザー操作によるログインを待つ必要があるか
// - modelInfo / availableModels: 現在のモデルと、切り替え可能なモデル一覧
// - currentModeId / availableModes: 現在の承認モード（ツール実行をどこまで自動許可するか）と選択肢
// `?:` は省略可能なプロパティ（値がないときは undefined）。
export interface QwenConnectionResult {
  sessionCreated: boolean;
  requiresAuth: boolean;
  modelInfo?: ModelInfo;
  availableModels?: ModelInfo[];
  currentModeId?: ApprovalModeValue;
  availableModes?: Array<{
    id: ApprovalModeValue;
    name: string;
    description: string;
  }>;
}

/**
 * Qwen Connection Handler class
 * Handles connection, authentication, and session initialization
 *
 * 日本語
 * Qwen 接続ハンドラーのクラス。接続、認証、セッションの初期化を担当する。
 */
export class QwenConnectionHandler {
  /**
   * Connect to Qwen service and establish session
   *
   * 日本語
   * Qwen サービス（ACP モードの qwen CLI）に接続し、セッションを確立する。
   *
   * @param connection - ACP connection instance （ACP 接続のインスタンス）
   * @param workingDir - Working directory （作業ディレクトリ。通常はワークスペースのルート）
   * @param cliEntryPath - CLI entry path (if provided will override the path in configuration) （CLI のエントリーパス。指定すると設定上のパスより優先される）
   * 【注意: 実装との差異】cliEntryPath は必須引数であり、「指定されれば」という任意扱いにはなっていない。
   * @param options - Optional connection settings （任意の接続設定。autoAuthenticate=false にすると、認証が必要な場合に自動ログインせず requiresAuth=true を返す）
   */
  async connect(
    connection: AcpConnection,
    workingDir: string,
    cliEntryPath: string,
    options?: {
      autoAuthenticate?: boolean;
    },
  ): Promise<QwenConnectionResult> {
    const connectId = Date.now();
    logger.log(`[QwenAgentManager] 🚀 CONNECT() CALLED - ID: ${connectId}`);
    const autoAuthenticate = options?.autoAuthenticate ?? true;
    let sessionCreated = false;
    let requiresAuth = false;
    let modelInfo: ModelInfo | undefined;
    let availableModels: ModelInfo[] | undefined;
    let currentModeId: ApprovalModeValue | undefined;
    let availableModes:
      | Array<{
          id: ApprovalModeValue;
          name: string;
          description: string;
        }>
      | undefined;

    // Build extra CLI arguments (only essential parameters)
    // CLI に渡す追加引数を組み立てる（必要最小限のパラメータのみ）
    // 【補足】VS Code の設定 http.proxy（なければ http.https.proxy）を CLI の --proxy に引き継ぐ。
    // 社内プロキシ環境で、拡張から起動した CLI も LLM API に到達できるようにするため。
    const extraArgs: string[] = [];
    const httpConfig = vscode.workspace.getConfiguration('http');
    const proxyUrl =
      httpConfig.get<string>('proxy') || httpConfig.get<string>('https.proxy');
    if (proxyUrl) {
      extraArgs.push('--proxy', proxyUrl);
      logger.log(
        '[QwenAgentManager] Using proxy from VSCode settings:',
        proxyUrl,
      );
    }

    // Retry loop for connection.connect() to handle transient spawn failures
    // (e.g., SIGTERM during the 1-second startup grace period)
    //
    // 日本語
    // 一時的な起動失敗（例: 起動直後 1 秒の猶予期間中に SIGTERM を受けた）に対処するため、
    // connection.connect() を再試行するループ。
    // 【補足】待ち時間は 1 秒 → 2 秒（上限 4 秒）と倍々に増やす指数バックオフ（exponential backoff）。
    // 3 回とも失敗したら最後のエラーを投げる。`cliEntryPath!` の `!` は「null/undefined ではない」と
    // コンパイラに伝える非 null アサーション（実行時のチェックはしない）。
    const maxConnectAttempts = 3;
    for (let attempt = 1; attempt <= maxConnectAttempts; attempt++) {
      try {
        logger.log(
          `[QwenAgentManager] Connecting to ACP process (attempt ${attempt}/${maxConnectAttempts})...`,
        );
        await connection.connect(cliEntryPath!, workingDir, extraArgs);
        logger.log('[QwenAgentManager] ACP process connected successfully');
        break;
      } catch (connectError) {
        logger.error(
          `[QwenAgentManager] Connect attempt ${attempt} failed:`,
          getErrorMessage(connectError),
        );
        if (attempt === maxConnectAttempts) {
          throw connectError;
        }
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 4000);
        logger.log(`[QwenAgentManager] Retrying connect in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    // Try to restore existing session or create new session
    // Note: Auto-restore on connect is disabled to avoid surprising loads
    // when user opens a "New Chat" tab. Restoration is now an explicit action
    // (session selector → session/load) or handled by higher-level flows.
    //
    // 日本語
    // 既存セッションの復元、または新規セッションの作成を試みる。
    // 注意: 接続時の自動復元は無効にしている。ユーザーが「New Chat」タブを開いたときに、
    // 予期せず過去の会話が読み込まれるのを避けるため。復元は明示的な操作
    // （セッション選択 → session/load）か、上位の処理フローで行う。
    // 【補足】そのため sessionRestored は常に false で、下の else 側は現状到達しない。
    const sessionRestored = false;

    // Create new session if unable to restore
    // 復元できない場合は新規セッションを作成する
    if (!sessionRestored) {
      logger.log(
        '[QwenAgentManager] no sessionRestored, Creating new session...',
      );

      try {
        logger.log(
          '[QwenAgentManager] Creating new session (letting CLI handle authentication)...',
        );
        const newSessionResult = await this.newSessionWithRetry(
          connection,
          workingDir,
          3,
          authMethod,
          autoAuthenticate,
        );
        modelInfo =
          extractModelInfoFromNewSessionResult(newSessionResult) || undefined;

        // Extract available models from session/new response
        // session/new の応答から選択可能なモデル一覧を取り出す
        // 【補足】あわせて承認モード（modeState）も取り出す。これらはチャット画面のモデル/モード切り替え UI に使われる。
        const modelState = extractSessionModelState(newSessionResult);
        if (
          modelState?.availableModels &&
          modelState.availableModels.length > 0
        ) {
          availableModels = modelState.availableModels;
          logger.log(
            '[QwenAgentManager] Extracted availableModels from session/new:',
            availableModels.map((m) => m.modelId),
          );
        }
        const modeState = extractSessionModeState(newSessionResult);
        currentModeId = modeState?.currentModeId;
        availableModes = modeState?.availableModes;

        logger.log('[QwenAgentManager] New session created successfully');
        sessionCreated = true;
      } catch (sessionError) {
        // 【補足】自動認証が無効で、かつ「認証が必要」というエラーなら、例外にせず requiresAuth=true を返す。
        // 呼び出し側はログインボタンなどを表示し、ユーザーの操作を待つ。それ以外のエラーはそのまま投げる。
        const needsAuth =
          autoAuthenticate === false &&
          isAuthenticationRequiredError(sessionError);
        if (needsAuth) {
          requiresAuth = true;
          logger.log(
            '[QwenAgentManager] Session creation requires authentication; waiting for user-triggered login.',
          );
        } else {
          logger.error(
            `\n⚠️ [SESSION FAILED] newSessionWithRetry threw error\n`,
          );
          logger.error(`[QwenAgentManager] Error details:`, sessionError);
          throw sessionError;
        }
      }
    } else {
      sessionCreated = true;
    }

    logger.log(`\n========================================`);
    logger.log(`[QwenAgentManager] ✅ CONNECT() COMPLETED SUCCESSFULLY`);
    logger.log(`========================================\n`);
    return {
      sessionCreated,
      requiresAuth,
      modelInfo,
      availableModels,
      currentModeId,
      availableModes,
    };
  }

  /**
   * Create new session (with retry)
   *
   * 日本語
   * 新規セッションを作成する（再試行あり）。
   * 【補足】処理の流れ（試行ごと）:
   * 1. session/new を送る。成功すれば結果を返す
   * 2. 「認証が必要」エラーなら、autoAuthenticate=false の場合はそのまま投げる。
   *    true の場合は authenticate → 300ms 待機 → session/new を即座に再試行する
   * 3. それでも失敗したら、指数バックオフ（1 秒, 2 秒, …最大 5 秒）で待って次の試行へ
   * 戻り値は ACP の session/new の応答（型を確定させず unknown のまま返し、acpModelInfo.ts の関数で解析する）。
   *
   * @param connection - ACP connection instance （ACP 接続のインスタンス）
   * @param workingDir - Working directory （作業ディレクトリ）
   * @param maxRetries - Maximum number of retries （最大試行回数）
   */
  private async newSessionWithRetry(
    connection: AcpConnection,
    workingDir: string,
    maxRetries: number,
    authMethod: string,
    autoAuthenticate: boolean,
  ): Promise<unknown> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        logger.log(
          `[QwenAgentManager] Creating session (attempt ${attempt}/${maxRetries})...`,
        );
        const res = await connection.newSession(workingDir);
        logger.log('[QwenAgentManager] Session created successfully');
        return res;
      } catch (error) {
        lastError = error;
        const errorMessage = getErrorMessage(error);
        logger.error(
          `[QwenAgentManager] Session creation attempt ${attempt} failed:`,
          errorMessage,
        );

        // If Qwen reports that authentication is required, try to
        // authenticate on-the-fly once and retry without waiting.
        //
        // 日本語
        // Qwen が「認証が必要」と報告した場合は、その場で一度認証を試み、待たずに再試行する。
        const requiresAuth = isAuthenticationRequiredError(error);
        if (requiresAuth) {
          if (!autoAuthenticate) {
            logger.log(
              '[QwenAgentManager] Authentication required but auto-authentication is disabled. Propagating error.',
            );
            throw error;
          }
          logger.log(
            '[QwenAgentManager] Qwen requires authentication. Authenticating and retrying session/new...',
          );
          try {
            await connection.authenticate(authMethod);
            // FIXME: @yiliang114 If there is no delay for a while, immediately executing
            // newSession may cause the cli authorization jump to be triggered again
            // Add a slight delay to ensure auth state is settled
            //
            // 日本語
            // FIXME: 少し待たずにすぐ newSession を実行すると、CLI の認可（ログイン画面への遷移）が
            // もう一度発生してしまうことがある。認証状態が確定するよう、わずかな遅延を入れる。
            await new Promise((resolve) => setTimeout(resolve, 300));
            logger.log(
              '[QwenAgentManager] newSessionWithRetry Authentication successful',
            );
            // Retry immediately after successful auth
            // 認証に成功したらすぐに再試行する
            const res = await connection.newSession(workingDir);
            logger.log(
              '[QwenAgentManager] Session created successfully after auth',
            );
            return res;
          } catch (authErr) {
            logger.error(
              '[QwenAgentManager] Re-authentication failed:',
              authErr,
            );
            // Fall through to retry logic below
            // 下の通常の再試行処理へ進む（ここでは例外を投げない）
          }
        }

        if (attempt === maxRetries) {
          throw error;
        }

        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
        logger.log(`[QwenAgentManager] Retrying in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    // 【補足】ループ内で必ず return か throw するため、通常ここには来ない（maxRetries が 0 以下の場合の保険）。
    if (lastError !== undefined) {
      throw lastError;
    }

    throw new Error('Session creation failed unexpectedly');
  }
}
