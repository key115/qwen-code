/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { logger } from '../utils/logger.js';
import { AcpConnection } from './acpConnection.js';
import type {
  ModelInfo,
  AvailableCommand,
  ContentBlock,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import type {
  AuthenticateUpdateNotification,
  SlashCommandNotification,
} from '../types/acpTypes.js';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';
import type { PromptSubmissionOptions } from '../types/connectionTypes.js';
import { QwenSessionReader, type QwenSession } from './qwenSessionReader.js';
import { qwenContentToText, qwenRecordToText } from './qwenTranscriptText.js';
import { QwenSessionManager } from './qwenSessionManager.js';
import type {
  ChatMessage,
  PlanEntry,
  ToolCallUpdateData,
  QwenAgentCallbacks,
  UsageStatsPayload,
} from '../types/chatTypes.js';
import {
  QwenConnectionHandler,
  type QwenConnectionResult,
} from '../services/qwenConnectionHandler.js';
import { QwenSessionUpdateHandler } from './qwenSessionUpdateHandler.js';
import { authMethod } from '../types/acpTypes.js';
import {
  extractModelInfoFromNewSessionResult,
  extractSessionModeState,
  extractSessionModelState,
} from '../utils/acpModelInfo.js';
import { isAuthenticationRequiredError } from '../utils/authErrors.js';
import { getErrorMessage } from '../utils/errorMessage.js';
import { handleAuthenticateUpdate } from '../utils/authNotificationHandler.js';
import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';

// 【補足】このファイルの役割:
// VS Code 拡張の中で「AI エージェント（qwen CLI）との対話」を一手に引き受ける窓口クラス QwenAgentManager を定義する。
// チャット画面（Webview）側のハンドラー（webview/providers/WebViewProvider.ts、webview/handlers/* など）は
// このクラスだけを通してエージェントを操作し、ACP 通信の詳細（acpConnection.ts）を意識しなくて済む。
// 主な責務:
// - 接続・再接続・切断（qwenConnectionHandler.ts に手順を委譲）
// - プロンプト送信、中断、承認モード/モデルの切り替え
// - セッション一覧・読み込み・削除・名前変更（ACP が使えなければディスク上の履歴を直接読むフォールバックあり）
// - CLI からの通知（sessionUpdate）を UI 用のコールバック（QwenAgentCallbacks）に変換して渡す
//   （通常は qwenSessionUpdateHandler.ts、履歴の再生中はこのファイル内で個別メッセージに変換）
// `export type { ... }` は型だけを再エクスポートする構文で、他ファイルがここから型を import できるようにしている。
export type { ChatMessage, PlanEntry, ToolCallUpdateData };

/**
 * Extract session list items from ACP response.
 * Handles both 'sessions' (new) and 'items' (legacy) response shapes.
 *
 * 日本語
 * ACP の応答からセッション一覧の項目を取り出す。
 * 'sessions'（新形式）と 'items'（旧形式）の両方の応答の形に対応する。
 *
 * @param response - The ACP session/list response （ACP の session/list の応答）
 * @returns Array of session items, or empty array if invalid （セッション項目の配列。不正な形なら空配列）
 */
export function extractSessionListItems(
  response: unknown,
): Array<Record<string, unknown>> {
  if (!response || typeof response !== 'object') {
    return [];
  }

  const payload = response as {
    sessions?: unknown;
    items?: unknown;
  };

  // Prefer 'sessions' field, fall back to 'items' for backwards compatibility
  // 'sessions' フィールドを優先し、後方互換性のため 'items' にフォールバックする
  if (Array.isArray(payload.sessions)) {
    return payload.sessions as Array<Record<string, unknown>>;
  }

  if (Array.isArray(payload.items)) {
    return payload.items as Array<Record<string, unknown>>;
  }

  return [];
}

/**
 * Qwen Agent Manager
 *
 * Coordinates various modules and provides unified interface
 *
 * 日本語
 * Qwen エージェントマネージャー。
 * 各モジュールを取りまとめ、統一されたインターフェースを提供する。
 * 【補足】このコメントは本来クラス QwenAgentManager の説明だが、位置の都合で直下の
 * AgentConnectOptions インターフェースに付いている。
 */
// 【補足】接続時のオプション。autoAuthenticate=false なら、認証が必要でも自動でログインせず呼び出し側に任せる。
interface AgentConnectOptions {
  autoAuthenticate?: boolean;
}
// 【補足】セッション作成時のオプション。forceNew=true なら既存セッションの再利用を避けて必ず新規作成する。
interface AgentSessionOptions {
  autoAuthenticate?: boolean;
  forceNew?: boolean;
}

export class QwenAgentManager {
  // 【補足】CLI との ACP 接続（子プロセス）
  private connection: AcpConnection;
  // 【補足】ディスク上のセッション履歴（JSON / JSONL）を直接読むためのリーダー（ACP が使えないときのフォールバック）
  private sessionReader: QwenSessionReader;
  // 【補足】旧形式（session-<ID>.json）のセッションファイルを読むためのマネージャー
  private sessionManager: QwenSessionManager;
  // 【補足】接続・認証・セッション作成の手順をまとめたハンドラー
  private connectionHandler: QwenConnectionHandler;
  // 【補足】sessionUpdate 通知を種類ごとに UI 用コールバックへ振り分けるハンドラー
  private sessionUpdateHandler: QwenSessionUpdateHandler;
  private currentWorkingDir: string = process.cwd();
  // When loading a past session via ACP, the CLI replays history through
  // session/update notifications. We set this flag to route message chunks
  // (user/assistant) as discrete chat messages instead of live streaming.
  //
  // 日本語
  // ACP で過去のセッションを読み込むと、CLI は session/update 通知を使って履歴を再生（replay）する。
  // このフラグ（読み込み中のセッション ID）を設定しておくことで、メッセージの断片（user/assistant）を
  // ライブのストリーミングとしてではなく、独立したチャットメッセージとして UI に渡す。
  // 【補足】rehydrate は「保存されたデータから状態を再構築する」という意味の用語。
  private rehydratingSessionId: string | null = null;
  // CLI is now the single source of truth for authentication state
  // Deduplicate concurrent session/new attempts
  //
  // 日本語
  // 認証状態は CLI だけが正（single source of truth）として管理する。
  // 同時に発生した session/new の試行を 1 つにまとめる（重複排除）ための実行中 Promise。
  private sessionCreateInFlight: Promise<string | null> | null = null;

  // Callback storage
  // UI（Webview 側）から登録されたコールバックの保管場所
  private callbacks: QwenAgentCallbacks = {};
  // Baseline state from session/new (default/settings-backed), used to clear stale
  // UI mode/model when session/load response omits optional fields.
  //
  // 日本語
  // session/new で得た基準状態（既定値や設定に基づく値）。session/load の応答が省略可能な
  // フィールドを含まないときに、UI に残った古いモード・モデル表示をこの値でリセットするのに使う。
  private baselineModeId: ApprovalModeValue = 'default';
  private baselineAvailableModes:
    | Array<{
        id: ApprovalModeValue;
        name: string;
        description: string;
      }>
    | undefined;
  private baselineModelInfo: ModelInfo | null = null;
  private baselineAvailableModels: ModelInfo[] = [];

  // 【補足】コンストラクタでは各部品を生成し、AcpConnection のコールバック（onXxx）に
  // 「CLI からの通知を UI 用のコールバック（this.callbacks）へ変換して渡す」処理を設定する。
  // UI 側のコールバックは後から onXxx() メソッドで登録されるので、ここでは this.callbacks を
  // 呼び出し時点で参照する（`?.` で未登録なら何もしない）。
  constructor() {
    this.connection = new AcpConnection();
    this.sessionReader = new QwenSessionReader();
    this.sessionManager = new QwenSessionManager();
    this.connectionHandler = new QwenConnectionHandler();
    this.sessionUpdateHandler = new QwenSessionUpdateHandler({});

    // Set ACP connection callbacks
    // ACP 接続のコールバックを設定する
    this.connection.onSessionUpdate = (data: SessionNotification) => {
      // Forward the raw notification verbatim for consumers that reduce the
      // transcript themselves (WebShell transcript UI). This runs before the
      // rehydration branch so history replay and live streaming are both
      // captured with the same shape the daemon SSE envelope would carry.
      //
      // 日本語
      // トランスクリプト（会話記録）を自前で組み立てる利用側（WebShell のトランスクリプト UI）向けに、
      // 生の通知をそのまま転送する。これを下の再生（rehydration）用の分岐より前に行うことで、
      // 履歴の再生とライブのストリーミングの両方を、デーモンの SSE エンベロープと同じ形で受け取れる。
      this.callbacks.onTranscriptUpdate?.(data);
      // If we are rehydrating a loaded session, map message chunks into
      // discrete messages for the UI instead of streaming behavior.
      // During rehydration the webview is NOT in streaming mode, so
      // streaming-only callbacks (onStreamChunk, onThoughtChunk) would be
      // silently dropped by the UI.  Route all text-bearing updates through
      // onMessage which calls addMessage() regardless of streaming state.
      //
      // 日本語
      // 読み込んだセッションを再生中であれば、メッセージの断片をストリーミングとしてではなく
      // 独立したメッセージとして UI に渡す。再生中の Webview はストリーミングモードではないため、
      // ストリーミング専用のコールバック（onStreamChunk、onThoughtChunk）は UI 側で黙って捨てられてしまう。
      // そこで、テキストを含む更新はすべて、ストリーミング状態に関係なく addMessage() を呼ぶ onMessage を通す。
      // 【補足】処理の流れ: 通知が再生中のセッション宛てなら、種類（sessionUpdate）で分岐する。
      // - user_message_chunk → role 'user'、agent_message_chunk → 'assistant'、agent_thought_chunk → 'thinking'
      // - テキストが空で usage（トークン使用量）だけの agent_message_chunk → onUsageUpdate
      // - それ以外（ツール呼び出し・計画など）→ 下の通常処理へ
      // タイムスタンプは _meta.timestamp（記録時刻）があればそれを使い、なければ現在時刻。
      try {
        const targetId = this.rehydratingSessionId;
        if (
          targetId &&
          typeof data === 'object' &&
          data &&
          'update' in data &&
          (data as { sessionId?: string }).sessionId === targetId
        ) {
          const update = (
            data as unknown as {
              update: {
                sessionUpdate: string;
                content?: { text?: string };
                _meta?: Record<string, unknown>;
              };
            }
          ).update;
          const text = update?.content?.text || '';
          const metaObj = update?._meta ?? {};
          const timestamp =
            typeof metaObj['timestamp'] === 'number'
              ? (metaObj['timestamp'] as number)
              : Date.now();

          if (update?.sessionUpdate === 'user_message_chunk' && text) {
            this.callbacks.onMessage?.({
              role: 'user',
              content: text,
              timestamp,
            });
            return;
          }

          if (update?.sessionUpdate === 'agent_message_chunk' && text) {
            this.callbacks.onMessage?.({
              role: 'assistant',
              content: text,
              timestamp,
            });
            return;
          }

          if (update?.sessionUpdate === 'agent_thought_chunk' && text) {
            this.callbacks.onMessage?.({
              role: 'thinking',
              content: text,
              timestamp,
            });
            return;
          }

          // Usage-only agent_message_chunk (empty text): forward usage but
          // skip the empty stream chunk that would be discarded anyway.
          //
          // 日本語
          // 使用量だけを運ぶ agent_message_chunk（テキストが空）: 使用量は転送するが、
          // どうせ捨てられる空のストリーム断片は送らない。
          if (
            update?.sessionUpdate === 'agent_message_chunk' &&
            !text &&
            metaObj['usage']
          ) {
            if (this.callbacks.onUsageUpdate) {
              const raw = metaObj['usage'] as Record<string, unknown>;
              this.callbacks.onUsageUpdate({
                usage: {
                  inputTokens: raw['inputTokens'] as number | undefined,
                  outputTokens: raw['outputTokens'] as number | undefined,
                  totalTokens: raw['totalTokens'] as number | undefined,
                  thoughtTokens: raw['thoughtTokens'] as number | undefined,
                  cachedReadTokens: raw['cachedReadTokens'] as
                    | number
                    | undefined,
                },
                durationMs: metaObj['durationMs'] as number | undefined,
              });
            }
            return;
          }

          // Tool calls, plans, mode/model updates: fall through to the
          // normal handler which emits them via dedicated callbacks that
          // the webview can process independently of streaming state.
          //
          // 日本語
          // ツール呼び出し、計画（plan）、モード/モデルの更新: 下の通常のハンドラーに任せる。
          // それらは専用のコールバックで送られ、Webview はストリーミング状態に関係なく処理できる。
        }
      } catch (err) {
        logger.warn('[QwenAgentManager] Rehydration routing failed:', err);
      }

      // Default handling path
      // 通常の処理経路（qwenSessionUpdateHandler.ts が種類ごとにコールバックへ振り分ける）
      this.sessionUpdateHandler.handleSessionUpdate(data);
    };

    this.connection.onEndTurn = (reason?: string, source?: string) => {
      try {
        if (this.callbacks.onEndTurn) {
          this.callbacks.onEndTurn(reason, source);
        } else if (this.callbacks.onStreamChunk) {
          // Fallback: send a zero-length chunk then rely on streamEnd elsewhere
          // 代替手段: 長さ 0 の断片を送り、ストリーム終了の処理は別の場所（streamEnd）に任せる
          this.callbacks.onStreamChunk('');
        }
      } catch (err) {
        logger.warn('[QwenAgentManager] onEndTurn callback error:', err);
      }
    };

    this.connection.onAuthenticateUpdate = (
      data: AuthenticateUpdateNotification,
    ) => {
      try {
        // Handle authentication update notifications by showing VS Code notification
        // 認証の更新通知を、VS Code の通知（画面右下のメッセージ）として表示して処理する
        handleAuthenticateUpdate(data);
      } catch (err) {
        logger.warn(
          '[QwenAgentManager] onAuthenticateUpdate callback error:',
          err,
        );
      }
    };

    this.connection.onSlashCommandNotification = (
      data: SlashCommandNotification,
    ) => {
      this.callbacks.onSlashCommandNotification?.(data);
    };

    // Initialize callback to surface available modes and current mode to UI
    // initialize 応答を受けたときのコールバック。選択可能なモードと現在のモードを UI に伝える
    this.connection.onInitialized = (init: unknown) => {
      try {
        const obj = (init || {}) as Record<string, unknown>;
        const modes = obj['modes'] as
          | {
              currentModeId?: ApprovalModeValue;
              availableModes?: Array<{
                id: ApprovalModeValue;
                name: string;
                description: string;
              }>;
            }
          | undefined;
        if (modes && this.callbacks.onModeInfo) {
          this.callbacks.onModeInfo({
            currentModeId: modes.currentModeId,
            availableModes: modes.availableModes,
          });
        }
      } catch (err) {
        logger.warn('[QwenAgentManager] onInitialized parse error:', err);
      }
    };

    this.connection.onDisconnected = (
      code: number | null,
      signal: string | null,
    ) => {
      logger.log(
        `[QwenAgentManager] Process disconnected (code: ${code}, signal: ${signal})`,
      );
      this.callbacks.onDisconnected?.(code, signal);
    };
  }

  /**
   * Connect to Qwen service
   *
   * 日本語
   * Qwen サービスに接続する。
   * 【補足】接続処理は QwenConnectionHandler に任せ、その結果（モデル・モードの情報）を
   * 「基準状態（baseline）」として保存したうえで、UI のコールバックへ通知する。
   *
   * @param workingDir - Working directory （作業ディレクトリ）
   * @param cliEntryPath - Path to bundled CLI entrypoint (cli.js) （拡張に同梱された CLI のエントリーポイント（cli.js）のパス）
   */
  async connect(
    workingDir: string,
    cliEntryPath: string,
    options?: AgentConnectOptions,
  ): Promise<QwenConnectionResult> {
    this.currentWorkingDir = workingDir;
    const res = await this.connectionHandler.connect(
      this.connection,
      workingDir,
      cliEntryPath,
      options,
    );
    if (res.modelInfo && this.callbacks.onModelInfo) {
      this.baselineModelInfo = res.modelInfo;
      this.callbacks.onModelInfo(res.modelInfo);
    }
    // Emit available models from connect result
    // 接続結果に含まれる選択可能なモデル一覧を通知する
    if (res.availableModels && res.availableModels.length > 0) {
      this.baselineAvailableModels = res.availableModels;
      logger.log(
        '[QwenAgentManager] Emitting availableModels from connect():',
        res.availableModels.map((m) => m.modelId),
      );
      if (this.callbacks.onAvailableModels) {
        this.callbacks.onAvailableModels(res.availableModels);
      }
    }
    if (res.currentModeId) {
      this.baselineModeId = res.currentModeId;
      this.callbacks.onModeChanged?.(res.currentModeId);
    }
    if (res.availableModes) {
      this.baselineAvailableModes = res.availableModes;
      this.callbacks.onModeInfo?.({
        currentModeId: res.currentModeId ?? this.baselineModeId,
        availableModes: res.availableModes,
      });
    } else if (res.currentModeId) {
      this.callbacks.onModeInfo?.({
        currentModeId: res.currentModeId,
      });
    }
    return res;
  }

  /**
   * Reconnect after unexpected disconnect.
   * Re-spawns the ACP process and creates a new session.
   *
   * 日本語
   * 予期しない切断の後に再接続する。
   * ACP プロセスを起動し直し、新しいセッションを作成する（以前の作業ディレクトリを使う）。
   */
  async reconnect(
    cliEntryPath: string,
    options?: AgentConnectOptions,
  ): Promise<QwenConnectionResult> {
    logger.log('[QwenAgentManager] Attempting reconnection...');
    try {
      this.connection.disconnect();
    } catch (_e) {
      // Already disconnected
      // 既に切断済み（無視してよい）
    }
    return this.connect(this.currentWorkingDir, cliEntryPath, options);
  }

  /**
   * Send message
   *
   * 日本語
   * メッセージ（プロンプト）を送信する。ターンが終わるまで待つ。
   * 【補足】応答本文は戻り値ではなく、sessionUpdate 通知経由でストリーミングのコールバックに届く。
   *
   * @param message - Message content （メッセージの内容。文字列、または画像等を含む ContentBlock の配列）
   */
  async sendMessage(
    message: string | ContentBlock[],
    options?: PromptSubmissionOptions,
  ): Promise<void> {
    await this.connection.sendPrompt(message, options);
  }

  // 【補足】会話を指定のユーザーターンの直前まで巻き戻す / 次の restoreSessionHistory は巻き戻しを元に戻す。
  // どちらも AcpConnection の同名メソッドへの単純な委譲（発言の編集・再送信機能で使われる）。
  async rewindSession(
    targetTurnIndex: number,
  ): Promise<{ historyBeforeRewind?: unknown[] }> {
    return this.connection.rewindSession(targetTurnIndex);
  }

  async restoreSessionHistory(history: unknown[]): Promise<void> {
    await this.connection.restoreSessionHistory(history);
  }

  /**
   * Set approval mode from UI
   *
   * 日本語
   * UI からの操作で承認モード（ツール実行時に確認するか自動許可するか）を設定する。
   */
  async setApprovalModeFromUi(
    mode: ApprovalModeValue,
  ): Promise<ApprovalModeValue> {
    const modeId = mode;
    try {
      await this.connection.setMode(modeId);
      // set_mode response has no mode payload; use requested value.
      // set_mode の応答にはモードの値が含まれないので、要求した値をそのまま確定値として使う。
      const confirmed = modeId;
      this.callbacks.onModeChanged?.(confirmed);
      return confirmed;
    } catch (err) {
      logger.error('[QwenAgentManager] Failed to set mode:', err);
      throw err;
    }
  }

  /**
   * Set model from UI
   *
   * 日本語
   * UI からの操作でモデルを設定する。
   * 【補足】既知のモデル一覧（baselineAvailableModels）にあればその情報を、なければ ID だけの
   * 最小限の ModelInfo を作って UI に通知する。
   */
  async setModelFromUi(modelId: string): Promise<ModelInfo | null> {
    try {
      await this.connection.setModel(modelId);
      const confirmedModelId = modelId;
      const modelInfo = this.baselineAvailableModels.find(
        (model) => model.modelId === confirmedModelId,
      ) ?? {
        modelId: confirmedModelId,
        name: confirmedModelId,
      };
      this.baselineModelInfo = modelInfo;
      this.callbacks.onModelChanged?.(modelInfo);
      return modelInfo;
    } catch (err) {
      logger.error('[QwenAgentManager] Failed to set model:', err);
      throw err;
    }
  }

  // 【補足】認証方式・モデル・API の接続先などのアカウント情報を CLI から取得する（AcpConnection へ委譲）。
  async getAccountInfo(): Promise<{
    authType: string | null;
    model: string | null;
    baseUrl: string | null;
    apiKeyEnvKey: string | null;
  }> {
    return this.connection.getAccountInfo();
  }

  /**
   * Validate if current session is still active
   * This is a lightweight check to verify session validity
   *
   * 日本語
   * 現在のセッションがまだ有効かどうかを確認する。
   * セッションの有効性を確かめるための軽量なチェック。
   * 【注意: 実装との差異】「軽量」とあるが、実際にはセッション一覧全体を取得して探すため、
   * ACP が失敗した場合は全プロジェクトの履歴ファイルを読むフォールバックが走り、重くなりうる。
   *
   * @returns True if session is valid, false otherwise （有効なら true、そうでなければ false）
   */
  async validateCurrentSession(): Promise<boolean> {
    try {
      // If we don't have a current session, it's definitely not valid
      // 現在のセッションがなければ、当然有効ではない
      if (!this.connection.currentSessionId) {
        return false;
      }

      // Try to get session list to verify our session still exists
      // セッション一覧を取得して、現在のセッションがまだ存在するか確かめる
      const sessions = await this.getSessionList();
      const currentSessionId = this.connection.currentSessionId;

      // Check if our current session exists in the session list
      // 現在のセッションが一覧に含まれているかを調べる（id と sessionId のどちらでも一致を見る）
      const sessionExists = sessions.some(
        (session: Record<string, unknown>) =>
          session.id === currentSessionId ||
          session.sessionId === currentSessionId,
      );

      return sessionExists;
    } catch (error) {
      logger.warn('[QwenAgentManager] Session validation failed:', error);
      // If we can't validate, assume session is invalid
      // 確認できなければ、無効とみなす
      return false;
    }
  }

  /**
   * Get session list with version-aware strategy
   * First tries ACP method if CLI version supports it, falls back to file system method
   *
   * 日本語
   * CLI のバージョンに応じた方法でセッション一覧を取得する。
   * まず（CLI のバージョンが対応していれば）ACP のメソッドを試し、だめならファイルシステムから読む方法にフォールバックする。
   * 【補足】ACP 版は現在のプロジェクト（cwd）の一覧、ファイルシステム版は全プロジェクトの一覧を返す点が異なる。
   * どちらも UI 用に id / sessionId / title / name / lastUpdated などのキーを持つオブジェクトへ正規化する
   * （id と sessionId、title と name は同じ値。UI 側の新旧どちらの参照名でも読めるようにするため【推測】）。
   * ACP の応答が空配列だった場合もファイルシステム版にフォールバックする。
   *
   * @returns Session list （セッション一覧）
   */
  async getSessionList(): Promise<Array<Record<string, unknown>>> {
    logger.log(
      '[QwenAgentManager] Getting session list with version-aware strategy',
    );

    try {
      logger.log(
        '[QwenAgentManager] Attempting to get session list via ACP method',
      );
      const response = await this.connection.listSessions();

      const res: unknown = response;
      const items = extractSessionListItems(res);

      if (items.length > 0) {
        const sessions = items.map((item) => ({
          id: item.sessionId || item.id,
          sessionId: item.sessionId || item.id,
          title: item.title || item.name || item.prompt || 'Untitled Session',
          name: item.title || item.name || item.prompt || 'Untitled Session',
          startTime: item.startTime,
          lastUpdated: item.updatedAt || item.mtime || item.lastUpdated,
          messageCount: item.messageCount || 0,
          projectHash: item.projectHash,
          filePath: item.filePath,
          cwd: item.cwd,
        }));

        logger.log(
          '[QwenAgentManager] Sessions retrieved via ACP:',
          sessions.length,
        );
        return sessions;
      }
    } catch (error) {
      logger.warn(
        '[QwenAgentManager] ACP session list failed, falling back to file system method:',
        error,
      );
    }

    // Always fall back to file system method
    // （ACP で取得できなかった場合は）必ずファイルシステムから読む方法にフォールバックする
    try {
      logger.log('[QwenAgentManager] Getting session list from file system');
      const sessions = await this.sessionReader.getAllSessions(undefined, true);
      logger.log(
        '[QwenAgentManager] Session list from file system (all projects):',
        sessions.length,
      );

      const result = sessions.map(
        (session: QwenSession): Record<string, unknown> => ({
          id: session.sessionId,
          sessionId: session.sessionId,
          title: this.sessionReader.getSessionTitle(session),
          name: this.sessionReader.getSessionTitle(session),
          startTime: session.startTime,
          lastUpdated: session.lastUpdated,
          messageCount: session.messageCount ?? session.messages.length,
          projectHash: session.projectHash,
          filePath: session.filePath,
          cwd: session.cwd,
        }),
      );

      logger.log(
        '[QwenAgentManager] Sessions retrieved from file system:',
        result.length,
      );
      return result;
    } catch (error) {
      logger.error(
        '[QwenAgentManager] Failed to get session list from file system:',
        error,
      );
      return [];
    }
  }

  /**
   * Get session list (paged)
   * Uses ACP session/list with cursor-based pagination when available.
   * Falls back to file system scan with equivalent pagination semantics.
   *
   * 日本語
   * セッション一覧をページ単位で取得する。
   * 使える場合は、ACP の session/list をカーソル方式のページング（pagination）で使う。
   * 使えない場合は、同じページングの意味を保ったままファイルシステムを走査する方法にフォールバックする。
   * 【補足】カーソル方式: 前のページの最後の項目の位置（nextCursor）を次の要求に渡し、その続きを取得する。
   * 既定の 1 ページの件数は 20。戻り値の hasMore は「まだ次のページがあるか」。
   * チャット画面のセッション一覧で、スクロールに応じて追加読み込みするのに使われる【推測】。
   */
  async getSessionListPaged(params?: {
    cursor?: number | string;
    size?: number;
  }): Promise<{
    sessions: Array<Record<string, unknown>>;
    nextCursor?: number | string;
    hasMore: boolean;
  }> {
    const size = params?.size ?? 20;
    const cursor = params?.cursor;

    try {
      const response = await this.connection.listSessions({
        size,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      const res: unknown = response;
      const items = extractSessionListItems(res);

      const mapped = items.map((item) => ({
        id: item.sessionId || item.id,
        sessionId: item.sessionId || item.id,
        title: item.title || item.name || item.prompt || 'Untitled Session',
        name: item.title || item.name || item.prompt || 'Untitled Session',
        startTime: item.startTime,
        lastUpdated: item.updatedAt || item.mtime || item.lastUpdated,
        messageCount: item.messageCount || 0,
        projectHash: item.projectHash,
        filePath: item.filePath,
        cwd: item.cwd,
      }));

      // Keep the daemon's cursor verbatim: the composite "<mtime>|<name>" form
      // would become NaN under Number() and read as "no more pages".
      //
      // 日本語
      // デーモンが返すカーソルはそのまま保持する。"<mtime>|<name>" という複合形式は
      // Number() に通すと NaN になり、「もう次のページはない」と解釈されてしまうため。
      // 【補足】数値として解釈できる文字列だけ数値に変換し、それ以外は文字列のまま使う。
      let nextCursorValue: number | string | undefined;
      if (typeof res === 'object' && res !== null && 'nextCursor' in res) {
        const raw = (res as { nextCursor?: unknown }).nextCursor;
        if (typeof raw === 'number') {
          nextCursorValue = raw;
        } else if (typeof raw === 'string' && raw !== '') {
          const parsed = Number(raw);
          nextCursorValue = Number.isNaN(parsed) ? raw : parsed;
        }
      }
      const hasMore = nextCursorValue !== undefined;

      return { sessions: mapped, nextCursor: nextCursorValue, hasMore };
    } catch (error) {
      logger.warn('[QwenAgentManager] Paged ACP session list failed:', error);
      // fall through to file system
      // ファイルシステムからの取得へ進む
    }

    // Fallback: file system for current project only (to match ACP semantics)
    // 代替手段: ファイルシステムから現在のプロジェクト分だけを読む（ACP と同じ範囲に合わせるため）
    // 【補足】ページングの実現方法: 更新時刻（mtime）の新しい順に並んだ一覧から、
    // カーソル（前ページ最後の mtime）より古いものだけを残し、先頭から size 件を切り出す。
    // 次のカーソルはこのページの最後の項目の mtime。同じ mtime の項目が複数あると取りこぼす可能性がある。
    try {
      const all = await this.sessionReader.getAllSessions(
        this.currentWorkingDir,
        false,
      );
      // Sorted by lastUpdated desc already per reader
      // リーダーが既に lastUpdated の降順に並べている
      const allWithMtime = all.map((s) => ({
        raw: s,
        mtime: new Date(s.lastUpdated).getTime(),
      }));
      // A cursor may arrive in the composite "<mtime>|<name>" form the daemon
      // emits; only its mtime prefix can filter this file-system listing.
      //
      // 日本語
      // カーソルはデーモンが出力する "<mtime>|<name>" の複合形式で届くことがある。
      // このファイルシステム版の一覧で絞り込みに使えるのは、その先頭の mtime 部分だけ。
      const cursorMtime =
        typeof cursor === 'number' ? cursor : Number(cursor?.split('|')[0]);
      const filtered = Number.isFinite(cursorMtime)
        ? allWithMtime.filter((x) => x.mtime < cursorMtime)
        : allWithMtime;
      const page = filtered.slice(0, size);
      const sessions = page.map((x) => ({
        id: x.raw.sessionId,
        sessionId: x.raw.sessionId,
        title: this.sessionReader.getSessionTitle(x.raw),
        name: this.sessionReader.getSessionTitle(x.raw),
        startTime: x.raw.startTime,
        lastUpdated: x.raw.lastUpdated,
        messageCount: x.raw.messageCount ?? x.raw.messages.length,
        projectHash: x.raw.projectHash,
        filePath: x.raw.filePath,
        cwd: x.raw.cwd,
      }));
      const nextCursorVal =
        page.length > 0 ? page[page.length - 1].mtime : undefined;
      const hasMore = filtered.length > size;
      return { sessions, nextCursor: nextCursorVal, hasMore };
    } catch (error) {
      logger.error('[QwenAgentManager] File system paged list failed:', error);
      return { sessions: [], hasMore: false };
    }
  }

  /**
   * Get session messages (read from disk)
   *
   * 日本語
   * セッションのメッセージを取得する（ディスクから読む）。
   * 【補足】手順:
   * 1. セッション一覧からこの ID の項目を探し、filePath があれば JSONL として読む（readJsonlMessages）
   * 2. 見つからなければ、旧形式の JSON セッションファイルを QwenSessionReader で読む
   * エラー時は空配列を返す。
   *
   * @param sessionId - Session ID （セッション ID）
   * @returns Message list （メッセージ一覧）
   */
  async getSessionMessages(sessionId: string): Promise<ChatMessage[]> {
    try {
      try {
        const list = await this.getSessionList();
        const item = list.find(
          (s) => s.sessionId === sessionId || s.id === sessionId,
        );
        logger.log(
          '[QwenAgentManager] Session list item for filePath lookup:',
          item,
        );
        if (
          typeof item === 'object' &&
          item !== null &&
          'filePath' in item &&
          typeof item.filePath === 'string'
        ) {
          const messages = await this.readJsonlMessages(item.filePath);
          // Even if messages array is empty, we should return it rather than falling back
          // This ensures we don't accidentally show messages from a different session format
          //
          // 日本語
          // メッセージ配列が空でも、フォールバックせずにそれを返すべき。
          // こうすることで、別の形式のセッションのメッセージを誤って表示してしまうことを防ぐ。
          return messages;
        }
      } catch (e) {
        logger.warn('[QwenAgentManager] JSONL read path lookup failed:', e);
      }

      // Fallback: legacy JSON session files
      // 代替手段: 旧形式の JSON セッションファイルから読む
      const session = await this.sessionReader.getSession(
        sessionId,
        this.currentWorkingDir,
      );
      if (!session) {
        return [];
      }
      return session.messages.map(
        (msg: { type: string; content: string; timestamp: string }) => ({
          role: msg.type === 'user' ? 'user' : 'assistant',
          content: msg.content,
          timestamp: new Date(msg.timestamp).getTime(),
        }),
      );
    } catch (error) {
      logger.error('[QwenAgentManager] Failed to get session messages:', error);
      return [];
    }
  }

  /**
   * Delete a session by ID via ACP.
   *
   * 日本語
   * ACP 経由で、ID を指定してセッションを削除する。失敗時は例外にせず false を返す。
   */
  async deleteSession(sessionId: string): Promise<boolean> {
    try {
      const res = await this.connection.deleteSession(sessionId);
      return res.success;
    } catch (error) {
      logger.error('[QwenAgentManager] Failed to delete session:', error);
      return false;
    }
  }

  /**
   * Rename a session via ACP.
   *
   * 日本語
   * ACP 経由でセッション名を変更する。失敗時は例外にせず false を返す。
   */
  async renameSession(sessionId: string, title: string): Promise<boolean> {
    try {
      const res = await this.connection.renameSession(sessionId, title);
      return res.success;
    } catch (error) {
      logger.error('[QwenAgentManager] Failed to rename session:', error);
      return false;
    }
  }

  // Read CLI JSONL session file and convert to ChatMessage[] for UI
  // CLI の JSONL セッションファイルを読み、UI 用の ChatMessage[] に変換する
  // 【補足】処理の流れ:
  // 1. fs / readline を動的 import（`await import(...)`）し、ファイルを 1 行ずつ読んで JSON として解析（壊れた行は無視）
  // 2. type と timestamp を持つレコードだけに絞り、時刻順に並べる
  // 3. レコードの種類ごとに表示用メッセージへ変換する:
  //    user/assistant → 本文、tool_call(_update) → ツール内容の要約、tool_result → "Tool Result (...)"、
  //    system の ui_telemetry → "Tool Call: ..." / "API Response: ..." 等、plan → "Plan:" + 箇条書き
  private async readJsonlMessages(filePath: string): Promise<ChatMessage[]> {
    const fs = await import('fs');
    const readline = await import('readline');
    try {
      if (!fs.existsSync(filePath)) {
        return [];
      }
      const fileStream = fs.createReadStream(filePath, { encoding: 'utf-8' });
      const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity,
      });
      const records: unknown[] = [];
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const obj = JSON.parse(trimmed);
          records.push(obj);
        } catch {
          /* ignore */
          // （JSON として解析できない行は無視する）
        }
      }
      // Simple linear reconstruction: filter user/assistant and sort by timestamp
      // 単純な直線的再構築: user/assistant を抽出し、タイムスタンプ順に並べる
      // 【補足】parentUuid をたどる本来の履歴再構築（分岐の考慮）はしていない。
      logger.log(
        '[QwenAgentManager] JSONL records read:',
        records.length,
        filePath,
      );

      // Include all types of records, not just user/assistant
      // Narrow unknown JSONL rows into a minimal shape we can work with.
      //
      // 日本語
      // user/assistant だけでなく、すべての種類のレコードを対象にする。
      // 型の分からない JSONL の各行を、扱える最小限の形に絞り込む。
      // 【補足】関数内でローカルな型（type JsonlRecord）を定義できるのは TypeScript の特徴。
      // isJsonlRecord は型ガードで、filter に渡すと結果の配列が JsonlRecord[] 型として扱われる。
      type JsonlRecord = {
        type: string;
        timestamp: string;
        message?: unknown;
        toolCallResult?: { callId?: string; status?: string } | unknown;
        subtype?: string;
        systemPayload?: { uiEvent?: Record<string, unknown> } | unknown;
        plan?: { entries?: Array<Record<string, unknown>> } | unknown;
      };

      const isJsonlRecord = (x: unknown): x is JsonlRecord =>
        typeof x === 'object' &&
        x !== null &&
        typeof (x as Record<string, unknown>).type === 'string' &&
        typeof (x as Record<string, unknown>).timestamp === 'string';

      const allRecords = records
        .filter(isJsonlRecord)
        .sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
        );

      const msgs: ChatMessage[] = [];
      for (const r of allRecords) {
        // Handle user and assistant messages
        // ユーザーとアシスタントのメッセージを処理する
        if ((r.type === 'user' || r.type === 'assistant') && r.message) {
          msgs.push({
            role:
              r.type === 'user' ? ('user' as const) : ('assistant' as const),
            content:
              r.type === 'user'
                ? qwenRecordToText(r)
                : qwenContentToText(r.message),
            timestamp: new Date(r.timestamp).getTime(),
          });
        }
        // Handle tool call records that might have content we want to show
        // 表示したい内容を持っている可能性がある、ツール呼び出しのレコードを処理する
        else if (r.type === 'tool_call' || r.type === 'tool_call_update') {
          // Convert tool calls to messages if they have relevant content
          // 関連する内容があれば、ツール呼び出しをメッセージに変換する
          const toolContent = this.extractToolCallContent(r as unknown);
          if (toolContent) {
            msgs.push({
              role: 'assistant',
              content: toolContent,
              timestamp: new Date(r.timestamp).getTime(),
            });
          }
        }
        // Handle tool result records. Internal Code Mode results have no
        // model-emitted call partner, so rendering them adds rows for calls
        // the model never made.
        //
        // 日本語
        // ツール結果のレコードを処理する。内部の Code Mode の結果には、モデルが出力した対応する
        // 呼び出しが存在しないため、表示するとモデルが実際には行っていない呼び出しの行が増えてしまう（除外する）。
        else if (
          r.type === 'tool_result' &&
          !isInternalCodeModeToolResult(r) &&
          r.toolCallResult &&
          typeof r.toolCallResult === 'object'
        ) {
          const toolResult = r.toolCallResult as {
            callId?: string;
            status?: string;
          };
          const callId = toolResult.callId ?? 'unknown';
          const status = toolResult.status ?? 'unknown';
          const resultText = `Tool Result (${callId}): ${status}`;
          msgs.push({
            role: 'assistant',
            content: resultText,
            timestamp: new Date(r.timestamp).getTime(),
          });
        }
        // Handle system telemetry records
        // システムのテレメトリー（計測イベント）レコードを処理する
        // 【補足】request/tool/hook のライフサイクルイベントは表示しない（continue）。
        // 名前に tool_call を含むものはツール呼び出し、api_response を含むものは API 応答として要約する。
        else if (
          r.type === 'system' &&
          r.subtype === 'ui_telemetry' &&
          r.systemPayload &&
          typeof r.systemPayload === 'object' &&
          'uiEvent' in r.systemPayload &&
          (r.systemPayload as { uiEvent?: Record<string, unknown> }).uiEvent
        ) {
          const uiEvent = (
            r.systemPayload as {
              uiEvent?: Record<string, unknown>;
            }
          ).uiEvent as Record<string, unknown>;
          if (
            uiEvent['event.name'] === 'request_lifecycle' ||
            uiEvent['event.name'] === 'tool_lifecycle' ||
            uiEvent['event.name'] === 'hook_lifecycle'
          ) {
            continue;
          }
          let telemetryText = '';

          if (
            typeof uiEvent['event.name'] === 'string' &&
            (uiEvent['event.name'] as string).includes('tool_call')
          ) {
            const functionName =
              (uiEvent['function_name'] as string | undefined) ||
              'Unknown tool';
            const status =
              (uiEvent['status'] as string | undefined) || 'unknown';
            const duration =
              typeof uiEvent['duration_ms'] === 'number'
                ? ` (${uiEvent['duration_ms']}ms)`
                : '';
            telemetryText = `Tool Call: ${functionName} - ${status}${duration}`;
          } else if (
            typeof uiEvent['event.name'] === 'string' &&
            (uiEvent['event.name'] as string).includes('api_response')
          ) {
            const statusCode =
              (uiEvent['status_code'] as string | number | undefined) ||
              'unknown';
            const duration =
              typeof uiEvent['duration_ms'] === 'number'
                ? ` (${uiEvent['duration_ms']}ms)`
                : '';
            telemetryText = `API Response: Status ${statusCode}${duration}`;
          } else {
            // Generic system telemetry
            // その他の一般的なシステムテレメトリー
            const eventName =
              (uiEvent['event.name'] as string | undefined) || 'Unknown event';
            telemetryText = `System Event: ${eventName}`;
          }

          if (telemetryText) {
            msgs.push({
              role: 'assistant',
              content: telemetryText,
              timestamp: new Date(r.timestamp).getTime(),
            });
          }
        }
        // Handle plan entries
        // 計画（plan）のエントリを処理する（"Plan:" に続けて番号付きの手順一覧にする）
        else if (
          r.type === 'plan' &&
          r.plan &&
          typeof r.plan === 'object' &&
          'entries' in r.plan
        ) {
          const planEntries =
            ((r.plan as { entries?: Array<Record<string, unknown>> })
              .entries as Array<Record<string, unknown>> | undefined) || [];
          if (planEntries.length > 0) {
            const planText = planEntries
              .map(
                (entry: Record<string, unknown>, index: number) =>
                  `${index + 1}. ${
                    entry.description || entry.title || 'Unnamed step'
                  }`,
              )
              .join('\n');
            msgs.push({
              role: 'assistant',
              content: `Plan:\n${planText}`,
              timestamp: new Date(r.timestamp).getTime(),
            });
          }
        }
        // Handle other types if needed
        // 必要に応じて、その他の種類もここで処理する（現状は無視）
      }

      logger.log(
        '[QwenAgentManager] JSONL messages reconstructed:',
        msgs.length,
      );
      return msgs;
    } catch (err) {
      logger.warn('[QwenAgentManager] Failed to read JSONL messages:', err);
      return [];
    }
  }

  // Extract meaningful content from tool call records
  // ツール呼び出しのレコードから、意味のある内容を取り出す
  // 【補足】優先順位: 1) toolCallResult 2) content 3) title / name 4) toolCall 内の title・name・rawInput
  // 5) tool_call_update なら状態とタイトル。どれもなければ null（メッセージにしない）。
  private extractToolCallContent(record: unknown): string | null {
    try {
      // Type guard for record
      // レコードの型チェック（オブジェクトでなければ対象外）
      if (typeof record !== 'object' || record === null) {
        return null;
      }

      // Cast to a more specific type for easier handling
      // 扱いやすいよう、より具体的な型にキャストする
      const typedRecord = record as Record<string, unknown>;

      // If the tool call has a result or output, include it
      // ツール呼び出しに結果や出力があれば、それを含める
      if ('toolCallResult' in typedRecord && typedRecord.toolCallResult) {
        return `Tool result: ${this.formatValue(typedRecord.toolCallResult)}`;
      }

      // If the tool call has content, include it
      // ツール呼び出しに内容（content）があれば、それを含める
      if ('content' in typedRecord && typedRecord.content) {
        return this.formatValue(typedRecord.content);
      }

      // If the tool call has a title or name, include it
      // ツール呼び出しにタイトルか名前があれば、それを含める
      if (
        ('title' in typedRecord && typedRecord.title) ||
        ('name' in typedRecord && typedRecord.name)
      ) {
        return `Tool: ${typedRecord.title || typedRecord.name}`;
      }

      // Handle tool_call records with more details
      // より詳しい情報（toolCall）を持つ tool_call レコードを処理する
      if (
        typedRecord.type === 'tool_call' &&
        'toolCall' in typedRecord &&
        typedRecord.toolCall
      ) {
        const toolCall = typedRecord.toolCall as Record<string, unknown>;
        if (
          ('title' in toolCall && toolCall.title) ||
          ('name' in toolCall && toolCall.name)
        ) {
          return `Tool call: ${toolCall.title || toolCall.name}`;
        }
        if ('rawInput' in toolCall && toolCall.rawInput) {
          return `Tool input: ${this.formatValue(toolCall.rawInput)}`;
        }
      }

      // Handle tool_call_update records with status
      // 状態（status）を持つ tool_call_update レコードを処理する
      if (typedRecord.type === 'tool_call_update') {
        const status =
          ('status' in typedRecord && typedRecord.status) || 'unknown';
        const title =
          ('title' in typedRecord && typedRecord.title) ||
          ('name' in typedRecord && typedRecord.name) ||
          'Unknown tool';
        return `Tool ${status}: ${title}`;
      }

      return null;
    } catch {
      return null;
    }
  }

  // Format any value to a string for display
  // 任意の値を表示用の文字列に整形する（オブジェクトはインデント付き JSON、循環参照などで失敗したら String()）
  private formatValue(value: unknown): string {
    if (value === null || value === undefined) {
      return '';
    }
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'object') {
      try {
        return JSON.stringify(value, null, 2);
      } catch (_e) {
        return String(value);
      }
    }
    return String(value);
  }

  /**
   * Try to load session via ACP session/load method
   * This method will only be used if CLI version supports it
   *
   * 日本語
   * ACP の session/load メソッドでセッションの読み込みを試みる。
   * このメソッドは、CLI のバージョンが対応している場合にのみ使われる。
   * 【補足】処理の流れ:
   * 1. rehydratingSessionId を設定（以後、CLI が再生する履歴の通知を個別メッセージとして UI に流す）
   * 2. session/load を送る（応答が返るまでの間に履歴の通知が届く）
   * 3. 応答からモード・モデルの状態を UI に反映し、欠けている値は基準状態（baseline）に戻す
   * 4. 成否にかかわらず finally で rehydratingSessionId を解除する
   *
   * @param sessionId - Session ID （セッション ID）
   * @returns Load response or error （読み込みの応答。失敗時は例外を投げる）
   */
  async loadSessionViaAcp(
    sessionId: string,
    cwdOverride?: string,
  ): Promise<unknown> {
    try {
      // Route upcoming session/update messages as discrete messages for replay
      // これから届く session/update 通知を、再生用の個別メッセージとして振り分けるよう設定する
      this.rehydratingSessionId = sessionId;
      logger.log(
        '[QwenAgentManager] Rehydration start for session:',
        sessionId,
      );
      logger.log(
        '[QwenAgentManager] Attempting session/load via ACP for session:',
        sessionId,
      );
      const response = await this.connection.loadSession(
        sessionId,
        cwdOverride,
      );
      logger.log(
        '[QwenAgentManager] Session load succeeded for session:',
        sessionId,
      );
      this.applySessionStateFromResult(response);
      this.restoreBaselineSessionStateAfterLoad(response);

      return response;
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      logger.error(
        '[QwenAgentManager] Session load via ACP failed for session:',
        sessionId,
      );
      logger.error('[QwenAgentManager] Error type:', error?.constructor?.name);
      logger.error('[QwenAgentManager] Error message:', errorMessage);

      // Check if error is from ACP response
      // エラーが ACP の応答由来かどうかを調べる（詳細をログに出すため）
      if (error && typeof error === 'object') {
        // Safely check if 'error' property exists
        // 'error' プロパティが存在するかを安全に確認する
        if ('error' in error) {
          const acpError = error as {
            error?: { code?: number; message?: string };
          };
          if (acpError.error) {
            logger.error(
              '[QwenAgentManager] ACP error code:',
              acpError.error.code,
            );
            logger.error(
              '[QwenAgentManager] ACP error message:',
              acpError.error.message,
            );
          }
        } else {
          logger.error('[QwenAgentManager] Non-ACPIf error details:', error);
        }
      }

      throw error;
    } finally {
      // End rehydration routing regardless of outcome
      // 成否にかかわらず、再生用の振り分けを終了する
      logger.log('[QwenAgentManager] Rehydration end for session:', sessionId);
      this.rehydratingSessionId = null;
    }
  }

  /**
   * Load session with version-aware strategy
   * First tries ACP method if CLI version supports it, falls back to file system method
   *
   * 日本語
   * CLI のバージョンに応じた方法でセッションを読み込む。
   * まず（CLI のバージョンが対応していれば）ACP のメソッドを試し、だめならファイルシステムから読む方法にフォールバックする。
   * 【補足】実際には ACP での読み込みが成功しても失敗しても、戻り値のメッセージは常にファイルシステム
   * （QwenSessionManager の旧形式 session-<ID>.json）から読む。ACP の読み込みは CLI 側のセッションを
   * 切り替えて履歴を通知で再生させる目的で行われる。
   *
   * @param sessionId - Session ID to load （読み込むセッションの ID）
   * @returns Loaded session messages or null （読み込んだメッセージ。読めなければ null）
   */
  async loadSession(sessionId: string): Promise<ChatMessage[] | null> {
    logger.log(
      '[QwenAgentManager] Loading session with version-aware strategy:',
      sessionId,
    );

    try {
      logger.log(
        '[QwenAgentManager] Attempting to load session via ACP method',
      );
      await this.loadSessionViaAcp(sessionId);
      logger.log('[QwenAgentManager] Session loaded successfully via ACP');

      // After loading via ACP, we still need to get messages from file system
      // In future, we might get them directly from the ACP response
      //
      // 日本語
      // ACP で読み込んだ後も、メッセージはファイルシステムから取得する必要がある。
      // 将来は ACP の応答から直接取得できるようになるかもしれない。
    } catch (error) {
      logger.warn(
        '[QwenAgentManager] ACP session load failed, falling back to file system method:',
        error,
      );
    }

    // Always fall back to file system method
    // 常にファイルシステムから読む方法で（メッセージを）取得する
    try {
      logger.log(
        '[QwenAgentManager] Loading session messages from file system',
      );
      const messages = await this.loadSessionMessagesFromFile(sessionId);
      logger.log(
        '[QwenAgentManager] Session messages loaded successfully from file system',
      );
      return messages;
    } catch (error) {
      logger.error(
        '[QwenAgentManager] Failed to load session messages from file system:',
        error,
      );
      return null;
    }
  }

  /**
   * Load session messages from file system
   *
   * 日本語
   * ファイルシステムからセッションのメッセージを読み込む。
   * 【補足】QwenSessionManager で旧形式のファイルを読み、UI 用の ChatMessage に変換する。
   * ファイルがなければ null、読み込み中の例外はそのまま投げる。
   *
   * @param sessionId - Session ID to load （読み込むセッションの ID）
   * @returns Loaded session messages （読み込んだメッセージ）
   */
  private async loadSessionMessagesFromFile(
    sessionId: string,
  ): Promise<ChatMessage[] | null> {
    try {
      logger.log(
        '[QwenAgentManager] Loading session from file system:',
        sessionId,
      );

      // Load session from file system
      // ファイルシステムからセッションを読み込む
      const session = await this.sessionManager.loadSession(
        sessionId,
        this.currentWorkingDir,
      );

      if (!session) {
        logger.log(
          '[QwenAgentManager] Session not found in file system:',
          sessionId,
        );
        return null;
      }

      // Convert message format
      // メッセージの形式を変換する（'user' 以外はすべて 'assistant' 扱い、時刻はミリ秒の数値に）
      const messages: ChatMessage[] = session.messages.map((msg) => ({
        role: msg.type === 'user' ? 'user' : 'assistant',
        content: msg.content,
        timestamp: new Date(msg.timestamp).getTime(),
      }));

      return messages;
    } catch (error) {
      logger.error(
        '[QwenAgentManager] Session load from file system failed:',
        error,
      );
      throw error;
    }
  }

  /**
   * Create new session
   *
   * Note: Authentication should be done in connect() method, only create session here
   *
   * 日本語
   * 新しいセッションを作成する。
   *
   * 注意: 認証は connect() メソッドで行うべきで、ここではセッションの作成だけを行う。
   * 【補足】
   * - forceNew=false で既にセッションがあれば、それを再利用して ID を返す
   * - 作成処理が実行中なら、その Promise を共有して二重作成を防ぐ（sessionCreateInFlight）。
   *   ただし forceNew=true のときは、実行中の作成が終わるのを待ってから改めて新規作成する
   * - 認証が必要なエラーで autoAuthenticate=true なら、authenticate してから 1 回だけ再試行する
   * - 作成後はモード・モデルの状態を UI に反映し、基準状態（baseline）として保存する
   *
   * @param workingDir - Working directory （作業ディレクトリ）
   * @returns Newly created session ID （新しく作成したセッションの ID）
   */
  async createNewSession(
    workingDir: string,
    options?: AgentSessionOptions,
  ): Promise<string | null> {
    const autoAuthenticate = options?.autoAuthenticate ?? true;
    const forceNew = options?.forceNew ?? false;
    // Reuse the current session for implicit session bootstrap paths.
    // Explicit "new session" actions must bypass this and call session/new.
    //
    // 日本語
    // 暗黙的にセッションを用意する経路では、現在のセッションを再利用する。
    // ユーザーが明示的に「新しいセッション」を選んだ場合は、これを飛ばして session/new を呼ばなければならない（forceNew）。
    if (!forceNew && this.connection.currentSessionId) {
      logger.log(
        '[QwenAgentManager] createNewSession: reusing existing session',
        this.connection.currentSessionId,
      );
      return this.connection.currentSessionId;
    }
    // Deduplicate concurrent session/new attempts
    // 同時に発生した session/new の試行を 1 つにまとめる
    if (this.sessionCreateInFlight) {
      logger.log(
        '[QwenAgentManager] createNewSession: session creation already in flight',
      );
      if (!forceNew) {
        return this.sessionCreateInFlight;
      }
      await this.sessionCreateInFlight;
    }

    logger.log('[QwenAgentManager] Creating new session...');

    // 【補足】`(async () => { ... })()` は即時実行の非同期関数（IIFE）。実行を開始しつつ、その Promise を
    // sessionCreateInFlight に保存する。finally で必ずクリアするので、失敗しても次回は作り直せる。
    this.sessionCreateInFlight = (async () => {
      try {
        let newSessionResult: unknown;
        // Try to create a new ACP session. If Qwen asks for auth, let it handle authentication.
        // 新しい ACP セッションの作成を試みる。Qwen が認証を求めてきたら、認証処理は CLI に任せる。
        try {
          const createdSession = await this.connection.newSession(workingDir);
          newSessionResult = createdSession;
          logger.log(
            '[QwenAgentManager] newSession returned session:',
            createdSession.sessionId,
          );
        } catch (err) {
          const requiresAuth = isAuthenticationRequiredError(err);

          if (requiresAuth) {
            if (!autoAuthenticate) {
              logger.warn(
                '[QwenAgentManager] session/new requires authentication but auto-auth is disabled. Deferring until user logs in.',
              );
              throw err;
            }
            logger.warn(
              '[QwenAgentManager] session/new requires authentication. Retrying with authenticate...',
            );
            try {
              // Let CLI handle authentication - it's the single source of truth
              // 認証は CLI に任せる（認証状態の唯一の正は CLI）
              await this.connection.authenticate(authMethod);
              logger.log(
                '[QwenAgentManager] createNewSession Authentication successful. Retrying session/new...',
              );
              // Add a slight delay to ensure auth state is settled
              // 認証状態が確定するよう、わずかな遅延を入れる（qwenConnectionHandler.ts の FIXME と同じ理由）
              await new Promise((resolve) => setTimeout(resolve, 300));
              newSessionResult = await this.connection.newSession(workingDir);
            } catch (reauthErr) {
              logger.error(
                '[QwenAgentManager] Re-authentication failed:',
                reauthErr,
              );
              throw reauthErr;
            }
          } else {
            throw err;
          }
        }

        this.applySessionStateFromResult(newSessionResult);

        const newSessionId = this.connection.currentSessionId;
        logger.log(
          '[QwenAgentManager] New session created with ID:',
          newSessionId,
        );
        return newSessionId;
      } finally {
        this.sessionCreateInFlight = null;
      }
    })();

    return this.sessionCreateInFlight;
  }

  /**
   * Switch to specified session
   *
   * 日本語
   * 指定したセッションに切り替える（ローカルのセッション ID を変えるだけ。履歴の読み込みは loadSession 系で行う）。
   *
   * @param sessionId - Session ID （セッション ID）
   */
  async switchToSession(sessionId: string): Promise<void> {
    await this.connection.switchSession(sessionId);
  }

  /**
   * Cancel current prompt
   *
   * 日本語
   * 実行中のプロンプト（ターン）を中断する（チャット画面の停止ボタンなどから呼ばれる）。
   */
  async cancelCurrentPrompt(): Promise<void> {
    logger.log('[QwenAgentManager] Cancelling current prompt');
    await this.connection.cancelSession();
  }

  /**
   * Register message callback
   *
   * 日本語
   * メッセージ受信時のコールバックを登録する。
   * 【補足】以下の onXxx メソッドはすべて同じパターン: this.callbacks に保存し、
   * sessionUpdateHandler にも最新のコールバック一式を渡し直す（通知の振り分け先を更新するため）。
   * 登録できるのは各種類 1 つだけで、再登録すると上書きされる（Java のリスナー「リスト」とは異なる）。
   *
   * @param callback - Message callback function （メッセージを受け取るコールバック関数）
   */
  onMessage(callback: (message: ChatMessage) => void): void {
    this.callbacks.onMessage = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register stream chunk callback
   *
   * 日本語
   * ストリーミング出力の断片（chunk）を受け取るコールバックを登録する（応答本文が少しずつ届く）。
   *
   * @param callback - Stream chunk callback function （ストリームの断片を受け取るコールバック関数）
   */
  onStreamChunk(callback: (chunk: string) => void): void {
    this.callbacks.onStreamChunk = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register thought chunk callback
   *
   * 日本語
   * 思考（thinking。モデルの推論過程）の断片を受け取るコールバックを登録する。
   *
   * @param callback - Thought chunk callback function （思考の断片を受け取るコールバック関数）
   */
  onThoughtChunk(callback: (chunk: string) => void): void {
    this.callbacks.onThoughtChunk = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register tool call callback
   *
   * 日本語
   * ツール呼び出し（ファイル編集・シェル実行など）の開始・進捗・完了を受け取るコールバックを登録する。
   *
   * @param callback - Tool call callback function （ツール呼び出しの更新を受け取るコールバック関数）
   */
  onToolCall(callback: (update: ToolCallUpdateData) => void): void {
    this.callbacks.onToolCall = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register plan callback
   *
   * 日本語
   * エージェントの作業計画（plan。TODO リストのような手順一覧）を受け取るコールバックを登録する。
   *
   * @param callback - Plan callback function （計画を受け取るコールバック関数）
   */
  onPlan(callback: (entries: PlanEntry[]) => void): void {
    this.callbacks.onPlan = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register end-of-turn callback
   *
   * 日本語
   * ターン終了時のコールバックを登録する。
   *
   * @param callback - Called when ACP stopReason is reported （ACP の stopReason（ターン終了理由）が報告されたときに呼ばれる）
   */
  onEndTurn(callback: (reason?: string, source?: string) => void): void {
    this.callbacks.onEndTurn = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register initialize mode info callback
   *
   * 日本語
   * 承認モードの情報（現在のモードと選択肢）を受け取るコールバックを登録する（初期化時などに呼ばれる）。
   */
  onModeInfo(
    callback: (info: {
      currentModeId?: ApprovalModeValue;
      availableModes?: Array<{
        id: ApprovalModeValue;
        name: string;
        description: string;
      }>;
    }) => void,
  ): void {
    this.callbacks.onModeInfo = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register mode changed callback
   *
   * 日本語
   * 承認モードが変わったときのコールバックを登録する。
   */
  onModeChanged(callback: (modeId: ApprovalModeValue) => void): void {
    this.callbacks.onModeChanged = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register callback for usage metadata updates
   *
   * 日本語
   * 使用量のメタデータ（入出力トークン数・所要時間など）の更新を受け取るコールバックを登録する。
   */
  onUsageUpdate(callback: (stats: UsageStatsPayload) => void): void {
    this.callbacks.onUsageUpdate = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register callback for model info updates
   *
   * 日本語
   * 現在のモデル情報の更新を受け取るコールバックを登録する。
   */
  onModelInfo(callback: (info: ModelInfo) => void): void {
    this.callbacks.onModelInfo = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register callback for model changed updates.
   *
   * 日本語
   * モデルが切り替わったときのコールバックを登録する。
   */
  onModelChanged(callback: (model: ModelInfo) => void): void {
    this.callbacks.onModelChanged = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register callback for available commands updates (from ACP available_commands_update)
   *
   * 日本語
   * 利用可能なコマンド（スラッシュコマンド）一覧の更新を受け取るコールバックを登録する
   * （ACP の available_commands_update 通知から）。
   */
  onAvailableCommands(callback: (commands: AvailableCommand[]) => void): void {
    this.callbacks.onAvailableCommands = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register callback for available skills updates (from ACP available_skills_update)
   *
   * 日本語
   * 利用可能なスキル一覧の更新を受け取るコールバックを登録する（ACP の available_skills_update 通知から）。
   */
  onAvailableSkills(callback: (skills: string[]) => void): void {
    this.callbacks.onAvailableSkills = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register callback for available models updates (from session/new response)
   *
   * 日本語
   * 選択可能なモデル一覧の更新を受け取るコールバックを登録する（session/new の応答から）。
   */
  onAvailableModels(callback: (models: ModelInfo[]) => void): void {
    this.callbacks.onAvailableModels = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  // 【補足】スラッシュコマンド関連の通知（CLI の拡張通知 _qwencode/slash_command）を受け取るコールバックを登録する。
  onSlashCommandNotification(
    callback: (event: SlashCommandNotification) => void,
  ): void {
    this.callbacks.onSlashCommandNotification = callback;
    this.sessionUpdateHandler.updateCallbacks(this.callbacks);
  }

  /**
   * Register a handler for raw ACP session/update notifications. Unlike the
   * dedicated callbacks (onStreamChunk, onToolCall, ...) this is emitted
   * verbatim from {@link onSessionUpdate} before any rehydration/streaming
   * shaping, so transcript-reducing consumers see the same shape the daemon
   * SSE envelope would carry.
   *
   * 日本語
   * 生の ACP の session/update 通知を受け取るハンドラーを登録する。専用のコールバック
   * （onStreamChunk、onToolCall など）とは異なり、再生（rehydration）やストリーミング向けの加工の前に
   * {@link onSessionUpdate} からそのまま送られる。そのため、トランスクリプトを自前で組み立てる利用側は、
   * デーモンの SSE エンベロープと同じ形のデータを受け取れる。
   * 【補足】このコールバックは sessionUpdateHandler には渡さない（コンストラクタ内で直接呼ばれるため）。
   */
  onTranscriptUpdate(
    callback: (notification: SessionNotification) => void,
  ): void {
    this.callbacks.onTranscriptUpdate = callback;
  }

  /**
   * Register callback for unexpected process disconnection
   *
   * 日本語
   * CLI プロセスの予期しない切断を受け取るコールバックを登録する（UI で再接続を促すのに使う）。
   */
  onDisconnected(
    callback: (code: number | null, signal: string | null) => void,
  ): void {
    this.callbacks.onDisconnected = callback;
  }

  /**
   * Disconnect
   *
   * 日本語
   * 切断する（CLI プロセスを段階的に終了させる。AcpConnection.disconnect を参照）。
   */
  disconnect(): void {
    this.connection.disconnect();
  }

  /**
   * Check if connected
   *
   * 日本語
   * 接続中かどうか。
   */
  get isConnected(): boolean {
    return this.connection.isConnected;
  }

  /**
   * Get current session ID
   *
   * 日本語
   * 現在のセッション ID を取得する（なければ null）。
   */
  get currentSessionId(): string | null {
    return this.connection.currentSessionId;
  }

  // 【補足】session/new や session/load の応答から、モデル情報・選択可能なモデル・承認モードを取り出し、
  // 基準状態（baseline）を更新して UI のコールバックへ通知する。
  // 応答に含まれない項目は更新せず、モード情報の欠けた部分は保存済みの基準状態で補う。
  private applySessionStateFromResult(result: unknown): void {
    const modelInfo = extractModelInfoFromNewSessionResult(result);
    if (modelInfo) {
      this.baselineModelInfo = modelInfo;
      this.callbacks.onModelInfo?.(modelInfo);
    }

    const modelState = extractSessionModelState(result);
    if (modelState?.availableModels && modelState.availableModels.length > 0) {
      this.baselineAvailableModels = modelState.availableModels;
      this.callbacks.onAvailableModels?.(modelState.availableModels);
    }

    const modeState = extractSessionModeState(result);
    if (modeState?.currentModeId) {
      this.baselineModeId = modeState.currentModeId;
      this.callbacks.onModeChanged?.(modeState.currentModeId);
    }
    if (modeState?.availableModes && modeState.availableModes.length > 0) {
      this.baselineAvailableModes = modeState.availableModes;
    }
    if (modeState) {
      this.callbacks.onModeInfo?.({
        currentModeId: modeState.currentModeId ?? this.baselineModeId,
        availableModes: modeState.availableModes ?? this.baselineAvailableModes,
      });
    }
  }

  // 【補足】session/load の応答に modes / models が含まれていない場合、UI に前のセッションのモード・モデル表示が
  // 残ってしまわないよう、基準状態（baseline）の値を改めて UI に通知する。
  // 例: モード X のセッションから、モード情報を持たない古いセッションを読み込んだときに、X 表示のままになるのを防ぐ。
  private restoreBaselineSessionStateAfterLoad(result: unknown): void {
    const obj = (result || {}) as Record<string, unknown>;
    const hasModes = !!obj['modes'];
    const hasModels = !!obj['models'];

    if (!hasModes) {
      this.callbacks.onModeInfo?.({
        currentModeId: this.baselineModeId,
        availableModes: this.baselineAvailableModes,
      });
      this.callbacks.onModeChanged?.(this.baselineModeId);
    }

    if (!hasModels) {
      if (this.baselineModelInfo) {
        this.callbacks.onModelInfo?.(this.baselineModelInfo);
      }
      if (this.baselineAvailableModels.length > 0) {
        this.callbacks.onAvailableModels?.(this.baselineAvailableModels);
      }
    }
  }
}
