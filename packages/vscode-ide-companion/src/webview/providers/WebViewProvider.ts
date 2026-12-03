/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { runNativeSubscriptionAction } from '../handlers/native-subscription-auth.js';
import { execFile } from 'child_process';
import { existsSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { QwenAgentManager } from '../../services/qwenAgentManager.js';
import { ConversationStore } from '../../services/conversationStore.js';
import type { AvailableCommand, ModelInfo } from '@agentclientprotocol/sdk';
import { PanelManager, getLocalResourceRoots } from './PanelManager.js';
import { MessageHandler } from './MessageHandler.js';
import { WebViewContent } from './WebViewContent.js';
import { getFileName } from '../utils/webviewUtils.js';
import { truncatePanelTitle } from '../utils/panelTitleUtils.js';
import { createImagePathResolver } from '../utils/imageHandler.js';
import { isDiscontinuedModel } from '../utils/discontinuedModel.js';
import { type ApprovalModeValue } from '../../types/approvalModeValueTypes.js';
import { isAuthenticationRequiredError } from '../../utils/authErrors.js';
import { getErrorMessage } from '../../utils/errorMessage.js';
import {
  applyProviderInstallPlanToFile,
  snapshotSettingsForRollback,
  resolveProviderSettings,
  restoreSettingsSnapshot,
  writeCodingPlanConfig,
  readQwenSettingsForVSCode,
  clearPersistedAuth,
} from '../../services/settingsWriter.js';
import {
  buildInstallPlan,
  getModelsForProviderProtocol,
  type ProviderProtocolConfig,
  parseInsightMessage,
  type ModelProvidersConfig,
} from '@qwen-code/qwen-code-core';
import { isLogLevel, logger } from '../../utils/logger.js';
import {
  QwenDaemonProcess,
  type QwenDaemonListenerHandle,
} from '../../services/qwenDaemonProcess.js';
import { isLoopbackHostname } from '../../services/daemonIdeConnection.js';
import { probePreAuthHostGateRejection } from './preAuthHostGateProbe.js';
//
// 【補足】このファイルの役割:
// - VS Code 拡張側（Node.js で動く「拡張ホスト」）で、チャット画面（Webview）1 つ分のすべてを司る中心クラス WebViewProvider を定義する。
//   エディタータブ版（WebviewPanel）とサイドバー版（WebviewView）の両方で同じクラスを使う（isViewHost で区別）。
// - 主な責務:
//   1. Webview の HTML 設定と、Webview ⇔ 拡張ホスト間のメッセージ送受信（postMessage / onDidReceiveMessage）。
//   2. エージェント（qwen CLI）との接続管理。QwenAgentManager 経由の ACP（Agent Client Protocol）接続と、
//      ローカルのデーモン（QwenDaemonProcess / DaemonClient）経由の Web Shell 接続の 2 系統がある。
//   3. 認証（API キー・Coding Plan・サブスクリプション）の対話フローと設定ファイルへの書き込み。
//   4. 権限確認（ツール実行の承認）の状態、タブのアイコン（完了ドット）や長時間タスク完了の通知。
// - 生成元: packages/vscode-ide-companion/src/extension.ts の ChatProviderRegistry（`new WebViewProvider(context, extensionUri)`）。
//   サイドバー版は ChatWebviewViewProvider.resolveWebviewView() から attachToView() が呼ばれる。
// - Webview から届くメッセージの大半は MessageHandler（→ handlers/MessageRouter.ts）に委譲される。

/** Threshold (ms) before a completed task triggers a notification. （この時間（ミリ秒）以上かかったタスクが完了したら通知を出す） */
const LONG_TASK_THRESHOLD_MS = 20_000;
// 【補足】Webview から転送されたログ 1 件の最大文字数。巨大なログで出力パネルが埋まるのを防ぐ。
const MAX_WEBVIEW_LOG_LENGTH = 10_000;

// 【補足】拡張コンテキストごとに 1 つだけデーモンプロセス管理オブジェクトを共有するためのキャッシュ。
// WeakMap はキーへの参照を弱く持つ Map で、キー（context）が不要になれば値ごと GC される。
// 複数のチャット画面（WebViewProvider）があっても、デーモンは 1 つを使い回す。
const daemonProcesses = new WeakMap<
  vscode.ExtensionContext,
  QwenDaemonProcess
>();

// 【補足】デーモンプロセス管理オブジェクトを取得（無ければ生成）する。context.subscriptions に積むことで、
// 拡張の無効化時にデーモンも自動的に破棄（dispose）される。
function getDaemonProcess(context: vscode.ExtensionContext): QwenDaemonProcess {
  const current = daemonProcesses.get(context);
  if (current) return current;
  const daemon = new QwenDaemonProcess();
  daemonProcesses.set(context, daemon);
  context.subscriptions.push(daemon);
  return daemon;
}

/** Possible tab-dot colours. （タブのアイコンに付けるドットの色の候補） */
const DotColor = {
  /** Task completed while tab was not active. （タブが非アクティブの間にタスクが完了した） */
  Orange: 'orange',
} as const;
// 【補足】`as const` のオブジェクトから値のユニオン型（ここでは 'orange'）を作る定番イディオム。
// Java の enum の代わりに使われる。値（const DotColor）と型（type DotColor）は同名でも別の名前空間にある。
type DotColor = (typeof DotColor)[keyof typeof DotColor];

/** Asset file names for tab dot icon states. （ドットの状態ごとのアイコン画像ファイル名） */
const DOT_ICON: Record<DotColor | 'default', string> = {
  orange: 'icon-orange.png',
  default: 'icon.png',
};

// 【補足】認証に関係する VS Code 設定キー。これらが変更されたら qwen の設定ファイルへ同期し、再接続する
// （コンストラクタ内の onDidChangeConfiguration で使用）。
const AUTH_RELATED_QWEN_SETTINGS = [
  'qwen-code.provider',
  'qwen-code.apiKey',
  'qwen-code.codingPlanRegion',
] as const;

// 【補足】エージェントとして起動する qwen CLI のエントリーファイルのパスを返す。
// - 開発モード（F5 でデバッグ起動した拡張）では、リポジトリの scripts/dev.js があればそれを使う（TypeScript ソースから直接実行）。
// - それ以外は拡張に同梱された dist/qwen-cli/cli.js を使う。
export function resolveQwenCliEntryPath(
  extensionUri: vscode.Uri,
  extensionMode: vscode.ExtensionMode | undefined,
): string {
  if (extensionMode === vscode.ExtensionMode.Development) {
    const devCliEntry = path.resolve(
      extensionUri.fsPath,
      '..',
      '..',
      'scripts',
      'dev.js',
    );
    if (existsSync(devCliEntry)) {
      return devCliEntry;
    }
  }

  return vscode.Uri.joinPath(extensionUri, 'dist', 'qwen-cli', 'cli.js').fsPath;
}

// 【補足】スラッシュコマンドの先頭トークンが `/insight`（先頭の / は何個でも可）かを判定する。
// insight コマンドの進捗・完了通知を専用メッセージに変換するために使う。
function isInsightCommand(command: string): boolean {
  const [firstToken = ''] = command.trim().split(/\s+/, 1);
  return firstToken.replace(/^\/+/, '') === 'insight';
}

// 【補足】Web Shell のセッション ID をワークスペースごとに保存するときのキーの接頭辞（workspaceState 等に保存する）。
const WEB_SHELL_SESSION_STATE_PREFIX = 'qwenCode.webShellSessionId:';

// 【補足】保存されていた値が、デーモンで復元可能なセッション ID かを判定して返す。
// 文字列でないもの・空文字・旧形式の会話 ID（conv_ で始まる）・一時 ID（temp, temp-xxx, temp_xxx）は復元できないので undefined。
function getRestorableDaemonSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sessionId = value.trim();
  if (
    !sessionId ||
    /^conv_/i.test(sessionId) ||
    /^temp(?:$|[-_])/i.test(sessionId)
  ) {
    return undefined;
  }
  return sessionId;
}

function webShellSessionStateKey(workspaceCwd: string): string {
  return `${WEB_SHELL_SESSION_STATE_PREFIX}${workspaceCwd}`;
}

// 【補足】チャット画面 1 つ分の拡張ホスト側コントローラー。ファイル冒頭の説明を参照。
// フィールドの多くは「接続状態」「キャッシュ」「多重実行の防止フラグ」で、メソッド間で共有される状態を表す。
export class WebViewProvider {
  private panelManager: PanelManager;
  private messageHandler: MessageHandler;
  private agentManager: QwenAgentManager;
  private conversationStore: ConversationStore;
  private daemonProcess: QwenDaemonProcess;
  // 【補足】デーモン経由の Web Shell 接続の実体（DaemonClient、ワークスペースのパス、セッション ID）。
  // `?:` はオプショナルプロパティ（未設定なら undefined）。
  private subscriptionRuntime?: {
    client: DaemonClient;
    workspaceCwd: string;
    sessionId?: string;
  };
  // 【補足】進行中のサブスクリプション認証フローを中断するためのコントローラー。AbortController.abort() を呼ぶと、
  // 対応する AbortSignal を受け取った非同期処理がキャンセルされる（Java の Future.cancel に近い）。
  private subscriptionAuth?: AbortController;
  private subscriptionModelKey?: string;
  // 【補足】サイドバーでのサブスクリプション（購読/ログイン状態の監視）処理の状態。
  // `WebViewProvider['subscriptionRuntime']` はインデックスアクセス型でフィールドの型を参照し、
  // NonNullable で undefined を除いている。
  private sidebarSubscription?: {
    id: string;
    owner: NonNullable<WebViewProvider['subscriptionRuntime']>;
    controller: AbortController;
    activating?: boolean;
  };
  // 【補足】subscriptionRuntime の準備完了を待っている呼び出し元のコールバック集合。
  // settleSubscriptionRuntime() でまとめて解決（成功）またはエラー通知される。
  private readonly subscriptionRuntimeWaiters = new Set<
    (error?: Error) => void
  >();
  /** Daemon subscriptions held by the most recent successful bootstrap. （直近の起動処理（bootstrap）が成功したときに保持しているデーモンのリスナー登録） */
  private daemonListenerHandles: QwenDaemonListenerHandle[] = [];
  /**
   * Daemon client identity for this host. The daemon uses it to attribute
   * session-scoped requests, so it has to stay stable across webview reloads
   * (a reload re-runs the bootstrap) while staying distinct per chat host.
   *
   * 日本語
   * このホストを表すデーモン用クライアント ID。デーモンはこれでセッション単位のリクエストの送信元を識別するため、
   * Webview の再読み込み（再読み込みすると起動処理が再実行される）をまたいでも変わらず、かつチャット画面ごとに異なる必要がある。
   * 【補足】そのためインスタンス生成時に 1 度だけ randomUUID() で作り、readonly で固定している。
   */
  private readonly daemonClientId = `vscode-${randomUUID()}`;
  private disposables: vscode.Disposable[] = [];
  private agentInitialized = false; // Track if agent has been initialized （エージェント接続が初期化済みかを記録）
  private isSyncingToVSCode = false; // Guard to prevent config change loop （設定変更の無限ループを防ぐフラグ）
  // 【補足】Webview ごとに、権限確認（ツール実行承認）を受け持つ所有者 ID を記録するマップ。
  private readonly webShellPermissionOwners = new Map<vscode.Webview, string>();
  // Track current ACP mode id to influence permission/diff behavior
  // 現在の ACP モード ID（承認モード）を記録し、権限確認や差分表示の振る舞いに反映する
  // 【補足】例: auto / yolo モードでは差分表示を抑止する（extension.ts の DiffManager 生成部を参照）。
  private currentModeId: ApprovalModeValue | null = null;
  // 【補足】認証状態。true=認証済み、false=未認証、null=まだ分からない（三値）。
  private authState: boolean | null = null;
  /** Global tracker: the provider whose webview most recently received a contextmenu event （全インスタンス共通: 直近に右クリックメニューのイベントを受けた Webview のプロバイダー） */
  private static lastContextMenuProvider: WebViewProvider | null = null;
  /** Cached available commands for re-sending on webview ready （Webview の準備完了時に再送するための、利用可能なコマンドのキャッシュ） */
  private cachedAvailableCommands: AvailableCommand[] | null = null;
  /** Cached available skills for re-sending on webview ready （同じく再送用の、利用可能なスキルのキャッシュ） */
  private cachedAvailableSkills: string[] | null = null;
  /** Cached available models for re-sending on webview ready （同じく再送用の、利用可能なモデルのキャッシュ） */
  private cachedAvailableModels: ModelInfo[] | null = null;
  /** Model to apply once a new editor-tab session is initialized （新しいエディタータブのセッションが初期化されたら適用するモデル） */
  private initialModelId: string | null = null;
  /** Reference to a WebviewView webview when attached via attachToView （attachToView で接続されたサイドバー（WebviewView）の Webview への参照） */
  private attachedWebview: vscode.Webview | null = null;
  /**
   * Whether this provider is hosted inside the Activity Bar sidebar.
   * When true, "New Session" resets the conversation in-place instead of opening
   * a new editor tab.
   *
   * 日本語
   * このプロバイダーがアクティビティバーのサイドバー内でホストされているかどうか。
   * true のとき「新しいセッション」は新しいエディタータブを開かず、その場で会話をリセットする。
   */
  private isViewHost = false;
  /** Guards against concurrent auth-restore / connection init （認証の復元・接続初期化が同時に走らないようにするためのガード。実行中の Promise を共有する） */
  private initializationPromise: Promise<void> | null = null;
  private isReconnecting = false;
  /** Timer for the deferred auto-auth launch inside doInitializeAgentConnection （doInitializeAgentConnection 内で遅延起動する自動認証のタイマー） */
  private autoAuthTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether an explicit interactive auth flow is currently active （ユーザー操作による対話型の認証フローが進行中か） */
  private authFlowActive = false;
  /** Timestamp (ms) when the current agent task started (first stream chunk) （現在のエージェントのタスクが始まった時刻（ミリ秒）。最初のストリーム断片の受信時に記録） */
  private agentStartTime: number | null = null;
  /** Current tab-dot state: null = no dot, 'orange' = task done. （現在のタブのドット状態。null=ドットなし、'orange'=タスク完了） */
  private dotState: DotColor | null = null;
  /** Guard: idle notification already sent for the current task (prevents multi-turn duplicates) （ガード: 現在のタスクについて完了通知を送信済みか。複数ターンでの重複通知を防ぐ） */
  private idleNotificationSent = false;

  // 【補足】コンストラクタの処理の流れ:
  //   1. デーモン・エージェント管理・会話ストア・パネル管理・メッセージハンドラーを生成する。
  //   2. 認証ハンドラーを MessageHandler に登録する。
  //   3. VS Code 設定の変更監視とファイル監視を開始する。
  //   4. エージェントからのイベント（メッセージ、ストリーム断片、思考、モード、コマンド等）を Webview へ転送するコールバックを登録する。
  constructor(
    private context: vscode.ExtensionContext,
    private extensionUri: vscode.Uri,
  ) {
    this.daemonProcess = getDaemonProcess(context);
    this.agentManager = new QwenAgentManager();
    this.conversationStore = new ConversationStore(context);
    // 【補足】第 2 引数はエディタータブが閉じられたときの後始末。サイドバー以外の権限所有者を消し、
    // 認証・接続待ちを中断し、エージェントプロセスを切断して、登録済みのリスナーを解除する。
    this.panelManager = new PanelManager(extensionUri, () => {
      for (const webview of this.webShellPermissionOwners.keys()) {
        if (webview !== this.attachedWebview) {
          this.webShellPermissionOwners.delete(webview);
        }
      }
      this.subscriptionAuth?.abort();
      this.subscriptionRuntime = undefined;
      this.settleSubscriptionRuntime(new Error('Qwen Code view closed.'));
      // Disconnect the ACP agent process to prevent orphan processes
      // 孤児プロセス（親が居なくなったまま残るプロセス）を防ぐため、ACP エージェントのプロセスを切断する
      this.agentManager.disconnect();
      this.disposables.forEach((d) => d.dispose());
    });
    this.messageHandler = new MessageHandler(
      this.agentManager,
      this.conversationStore,
      null,
      (message) => this.sendMessageToWebView(message),
    );

    this.messageHandler.setSubscriptionAuthHandler((action) =>
      this.handleSubscriptionAuth(action),
    );

    // Set auth interactive handler — interactive auth flow (QuickPick → InputBox → write settings → reconnect)
    // 対話型認証ハンドラーを設定する。流れ: QuickPick（選択リスト）→ InputBox（入力欄）→ 設定の書き込み → 再接続
    this.messageHandler.setAuthInteractiveHandler(
      async (providerConfig, inputs) => {
        await this.handleAuthInteractive(providerConfig, inputs);
      },
    );

    // Watch for auth-related VSCode settings changes — auto-sync and reconnect.
    // The isSyncingToVSCode guard prevents a loop when we programmatically populate VSCode settings.
    // 認証関係の VS Code 設定の変更を監視し、自動で同期・再接続する。
    // 拡張自身がプログラムから VS Code 設定を書き込んだときに無限ループにならないよう、isSyncingToVSCode で防いでいる。
    const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(
      async (e) => {
        const authSettingsChanged = AUTH_RELATED_QWEN_SETTINGS.some((setting) =>
          e.affectsConfiguration(setting),
        );

        if (authSettingsChanged && !this.isSyncingToVSCode) {
          logger.log(
            '[WebViewProvider] Auth-related qwen-code settings changed by user, syncing...',
          );
          const synced = await this.syncVSCodeSettingsToQwenConfig();
          if (synced && this.agentInitialized) {
            // Settings changed and we have an active connection — reconnect
            // 設定が変わり、かつ接続中なので再接続する
            // 【補足】切断後 300ms 待ってから再接続する（プロセス終了を待つための猶予【推測】）。
            try {
              this.agentManager.disconnect();
              this.agentInitialized = false;
              await new Promise((resolve) => setTimeout(resolve, 300));
              await this.doInitializeAgentConnection({
                autoAuthenticate: false,
              });
            } catch (e) {
              logger.error(
                '[WebViewProvider] Reconnect after settings change failed:',
                e,
              );
            }
          } else if (
            !synced &&
            this.agentInitialized &&
            e.affectsConfiguration('qwen-code.apiKey')
          ) {
            // Only de-auth when qwen-code.apiKey itself was cleared.
            // Other auth-related settings (provider, codingPlanRegion) returning
            // synced=false is normal for api-key providers — those are managed by
            // the interactive auth flow, not VS Code Settings sync.
            // qwen-code.apiKey 自体が消されたときだけ認証を解除する。
            // 他の認証関連設定（provider、codingPlanRegion）で synced=false になるのは API キー型のプロバイダーでは通常のこと。
            // それらは VS Code 設定の同期ではなく、対話型認証フローで管理されている。
            const apiKey = vscode.workspace
              .getConfiguration('qwen-code')
              .get<string>('apiKey', '');
            if (!apiKey) {
              logger.log(
                '[WebViewProvider] apiKey cleared — de-authenticating and clearing persisted credentials',
              );
              clearPersistedAuth();
              this.agentManager.disconnect();
              this.agentInitialized = false;
              this.authState = false;
              this.sendMessageToWebView({
                type: 'authState',
                data: { authenticated: false },
              });
            }
          }
        }
      },
    );
    this.disposables.push(configChangeDisposable);

    // Setup file watchers for cache invalidation
    // キャッシュを無効化するためのファイル監視を設定する
    const fileWatcherDisposable = this.messageHandler.setupFileWatchers();
    this.disposables.push(fileWatcherDisposable);

    // Setup agent callbacks
    // エージェントからのイベントを受けるコールバックを設定する
    this.agentManager.onMessage((message) => {
      // Do not suppress messages during checkpoint saves.
      // Checkpoint persistence now writes directly to disk and should not
      // generate ACP session/update traffic. Suppressing here could drop
      // legitimate history replay messages (e.g., session/load) or
      // assistant replies when a new prompt starts while an async save is
      // still finishing.
      // チェックポイント保存中でもメッセージを抑止しない。
      // チェックポイントの永続化は現在ディスクへ直接書き込むので、ACP の session/update 通信は発生しないはず。
      // ここで抑止すると、正当な履歴の再生メッセージ（session/load など）や、非同期保存が終わりきらないうちに
      // 新しいプロンプトを開始したときのアシスタントの返答を取りこぼす恐れがある。
      if (message.source?.startsWith('background_notification')) {
        // Prefer the originating ACP session id (forwarded on the message)
        // over the currently active conversation. The notification was
        // generated using the originating conversation's full chat history
        // as context; persisting it under whichever conversation is active
        // *now* would leak that context into an unrelated conversation if
        // the user switched panels between triggering the background task
        // and the notification being delivered.
        // （バックグラウンド処理の通知の場合）現在アクティブな会話ではなく、通知を発生させた元の ACP セッション ID
        // （メッセージに付いて転送されてくる）を優先する。通知は元の会話の全履歴を文脈として生成されているため、
        // 「今」アクティブな会話に保存すると、バックグラウンドタスクの開始から通知の到着までの間にユーザーがパネルを
        // 切り替えていた場合に、その文脈が無関係な会話へ漏れてしまう。
        const conversationId =
          message.sessionId ??
          this.conversationStore.getCurrentConversationId();
        if (conversationId) {
          void this.conversationStore
            .addMessage(conversationId, message)
            .catch((error) => {
              logger.warn(
                '[WebViewProvider] Failed to persist background notification:',
                error,
              );
            });
        }
      }
      this.sendMessageToWebView({
        type: 'message',
        data: message,
      });
    });

    this.agentManager.onStreamChunk((chunk: string) => {
      // Always forward stream chunks; do not gate on checkpoint saves.
      // See note in onMessage() above.
      // ストリーム断片は常に転送し、チェックポイント保存の有無で止めない。
      // 上の onMessage() の注記を参照。
      // 【補足】最初の断片を受けた時刻をタスク開始時刻として記録する（長時間タスクの完了通知の判定に使う）。
      if (this.agentStartTime === null) {
        this.agentStartTime = Date.now();
      }
      this.messageHandler.appendStreamContent(chunk);
      this.sendMessageToWebView({
        type: 'streamChunk',
        data: { chunk },
      });
    });

    // Setup thought chunk handler
    // 思考（thought: モデルの推論過程）の断片を受けるハンドラーを設定する
    this.agentManager.onThoughtChunk((chunk: string) => {
      // Always forward thought chunks; do not gate on checkpoint saves.
      // 思考の断片も常に転送し、チェックポイント保存の有無で止めない。
      this.messageHandler.appendStreamContent(chunk);
      this.sendMessageToWebView({
        type: 'thoughtChunk',
        data: { chunk },
      });
    });

    // 【補足】スラッシュコマンドの実行結果の通知。/insight の進捗・完了は専用メッセージに変換し、
    // それ以外は通常のストリーム断片（末尾に改行を補う）として Webview に流す。
    this.agentManager.onSlashCommandNotification((event) => {
      if (isInsightCommand(event.command) && event.messageType === 'error') {
        this.sendMessageToWebView({
          type: 'insightProgressCleared',
          data: {},
        });
      }

      // Try to parse as structured insight message
      // 構造化された insight メッセージとして解析を試みる
      if (isInsightCommand(event.command) && event.messageType === 'info') {
        const parsed = parseInsightMessage(event.message);
        if (parsed?.type === 'insight_progress') {
          this.sendMessageToWebView({
            type: 'insightProgress',
            data: {
              stage: parsed.stage,
              progress: parsed.progress,
              detail: parsed.detail,
            },
          });
          return;
        }

        if (parsed?.type === 'insight_ready') {
          this.sendMessageToWebView({
            type: 'insightReportReady',
            data: {
              path: parsed.path,
            },
          });
          return;
        }
      }

      const chunk = event.message.endsWith('\n')
        ? event.message
        : `${event.message}\n`;
      this.messageHandler.appendStreamContent(chunk);
      this.sendMessageToWebView({
        type: 'streamChunk',
        data: { chunk },
      });
    });

    // Forward raw ACP session/update notifications for the WebShell transcript UI.
    // WebShell の会話表示（transcript）UI 用に、ACP の session/update 通知を加工せずそのまま転送する。
    this.agentManager.onTranscriptUpdate((notification) => {
      this.sendMessageToWebView({
        type: 'transcriptUpdate',
        data: notification,
      });
    });

    // Surface available modes and current mode (from ACP initialize)
    // 利用可能なモードと現在のモード（ACP の initialize 応答から得る）を反映する
    this.agentManager.onModeInfo((info) => {
      try {
        const current = info?.currentModeId ?? null;
        this.currentModeId = current;
      } catch (_error) {
        // Ignore error when parsing mode info
        // モード情報の解析時のエラーは無視する
      }
      this.sendMessageToWebView({
        type: 'modeInfo',
        data: info || {},
      });
    });

    // Surface mode changes (from ACP or immediate set_mode response)
    // モードの変更を反映する（ACP からの通知、または set_mode の即時応答から）
    this.agentManager.onModeChanged((modeId) => {
      try {
        this.currentModeId = modeId;
      } catch (_error) {
        // Ignore error when setting mode id
        // モード ID の設定時のエラーは無視する
      }
      this.sendMessageToWebView({
        type: 'modeChanged',
        data: { modeId },
      });
    });

    // 【補足】トークン使用量などの統計を Webview に送る（コンテキスト使用率の表示などに使われる【推測】）。
    this.agentManager.onUsageUpdate((stats) => {
      this.sendMessageToWebView({
        type: 'usageStats',
        data: stats,
      });
    });

    this.agentManager.onModelInfo((info) => {
      this.sendMessageToWebView({
        type: 'modelInfo',
        data: info,
      });
    });

    // Surface model changes (primarily from set_model response path)
    // モデルの変更を反映する（主に set_model の応答経由）
    this.agentManager.onModelChanged((model) => {
      this.sendMessageToWebView({
        type: 'modelChanged',
        data: { model },
      });
    });

    // Surface available commands (from ACP available_commands_update)
    // 利用可能なコマンドを反映する（ACP の available_commands_update 通知から）
    // 【補足】Webview が後から準備完了（webviewReady）したときに再送できるよう、キャッシュにも保存する。
    this.agentManager.onAvailableCommands((commands) => {
      this.cachedAvailableCommands = commands;
      this.sendMessageToWebView({
        type: 'availableCommands',
        data: { commands },
      });
    });

    // Surface available skills for the /skills secondary picker
    // /skills の二段目の選択リスト用に、利用可能なスキルを反映する
    this.agentManager.onAvailableSkills((skills) => {
      this.cachedAvailableSkills = skills;
      this.sendMessageToWebView({
        type: 'availableSkills',
        data: { skills },
      });
    });

    // Surface available models (from session/new response)
    // 利用可能なモデルを反映する（session/new の応答から）
    this.agentManager.onAvailableModels((models) => {
      logger.log(
        '[WebViewProvider] onAvailableModels received, sending to webview:',
        models,
      );
      // Cache models for re-sending when webview becomes ready
      // Webview の準備完了時に再送できるよう、モデル一覧をキャッシュする
      this.cachedAvailableModels = models;
      this.sendMessageToWebView({
        type: 'availableModels',
        data: { models },
      });
    });

    // Setup end-turn handler from ACP stopReason notifications
    // ACP の stopReason（応答の終了理由）通知を受けて、ターン終了のハンドラーを設定する
    this.agentManager.onEndTurn((reason, source) => {
      // Ensure WebView exits streaming state even if no explicit streamEnd was emitted elsewhere
      // 他の箇所で明示的な streamEnd が送られていなくても、Webview が確実にストリーミング中の状態を抜けるようにする
      const data: {
        timestamp: number;
        reason: string;
        source?: string;
      } = {
        timestamp: Date.now(),
        reason: reason || 'end_turn',
      };
      if (source) {
        data.source = source;
      }
      this.sendMessageToWebView({
        type: 'streamEnd',
        data,
      });
      // Fire the idle notification from here (authoritative "task done" event) rather
      // than relying on the webview's isStreaming transition, which fires on every
      // intermediate streamEnd in multi-tool-call sequences and on cancellation.
      // 完了通知はここ（「タスク完了」を確実に表すイベント）から出す。Webview 側の isStreaming の変化に頼ると、
      // ツール呼び出しが連続する途中の streamEnd やキャンセル時にも発火してしまうため。
      if (source !== 'background_notification') {
        this.handleAgentIdle();
      }
    });

    // Note: Tool call updates are handled in handleSessionUpdate within QwenAgentManager
    // and sent via onStreamChunk callback
    // 注: ツール呼び出しの更新は QwenAgentManager 内の handleSessionUpdate で処理され、
    // onStreamChunk コールバック経由で送られる
    // 【注意: 実装との差異】すぐ下では onToolCall でもツール呼び出しを Webview に送っている。
    this.agentManager.onToolCall((update) => {
      // Always surface tool calls; they are part of the live assistant flow.
      // Cast update to access sessionUpdate property
      // ツール呼び出しは常に Webview に表示する（進行中のアシスタントの応答の一部であるため）。
      // sessionUpdate プロパティにアクセスするため update をキャストする
      const updateData = update as unknown as Record<string, unknown>;

      // Determine message type from sessionUpdate field
      // If sessionUpdate is missing, infer from content:
      // - If has kind/title/rawInput, it's likely initial tool_call
      // - If only has status/content updates, it's tool_call_update
      // sessionUpdate フィールドからメッセージの種類を決める。
      // sessionUpdate が無ければ内容から推測する:
      // - kind / title / rawInput があれば、おそらく最初の tool_call
      // - status / content の更新だけなら tool_call_update
      let messageType = updateData.sessionUpdate as string | undefined;
      if (!messageType) {
        // Infer type: if has kind or title, assume initial call; otherwise update
        // 種類を推測する: kind か title があれば最初の呼び出し、なければ更新とみなす
        if (updateData.kind || updateData.title || updateData.rawInput) {
          messageType = 'tool_call';
        } else {
          messageType = 'tool_call_update';
        }
      }

      this.sendMessageToWebView({
        type: 'toolCall',
        data: {
          type: messageType,
          ...updateData,
        },
      });
    });

    // Setup plan handler
    // 計画（plan: エージェントが立てた TODO 一覧）のハンドラーを設定する
    this.agentManager.onPlan((entries) => {
      this.sendMessageToWebView({
        type: 'plan',
        data: { entries },
      });
    });

    // 【補足】エージェントのプロセスが終了・切断されたときの処理。code はプロセスの終了コード、signal は終了シグナル（SIGTERM 等）。
    this.agentManager.onDisconnected((code, signal) => {
      logger.log(
        `[WebViewProvider] Agent disconnected (code: ${code}, signal: ${signal})`,
      );
      // Reset task timing to prevent phantom notifications after reconnect.
      // 再接続後に実体のない完了通知が出ないよう、タスクの計時をリセットする。
      this.agentStartTime = null;
      this.idleNotificationSent = false;
      // Only auto-reconnect for unexpected disconnects
      // 想定外の切断のときだけ自動で再接続する
      // 【補足】意図的な切断（再接続処理中や未初期化）では isReconnecting / agentInitialized によって再接続しない。
      if (this.agentInitialized && !this.isReconnecting) {
        this.attemptAutoReconnect();
      }
    });
  }

  // 【補足】/insight が生成したレポートファイルを OS の既定アプリ（ブラウザ等）で開く。
  private async openInsightReport(path: string): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.file(path));
  }

  // 【補足】Webview からの 'openInsightReport' メッセージを処理する。処理したら true、対象外なら false を返す
  // （呼び出し側は true なら以降の振り分けをスキップする）。
  private async handleOpenInsightReportMessage(message: {
    type: string;
    data?: unknown;
  }): Promise<boolean> {
    if (message.type !== 'openInsightReport') {
      return false;
    }

    const path = (message.data as { path?: unknown } | undefined)?.path;
    if (typeof path === 'string' && path.length > 0) {
      await this.openInsightReport(path);
    }
    return true;
  }

  /**
   * Attach the provider to a WebviewView.
   * Called from ChatWebviewViewProvider.resolveWebviewView when VS Code opens
   * the view for the first time.
   *
   * @param webviewView - The WebviewView provided by VS Code
   * @param viewType - The view identifier
   *
   * 日本語
   * このプロバイダーを WebviewView（サイドバー）に接続する。
   * VS Code が初めてビューを開いたとき、ChatWebviewViewProvider.resolveWebviewView から呼ばれる。
   * webviewView は VS Code が渡す WebviewView、viewType はビューの識別子。
   * 【補足】処理の流れ:
   *   1. Webview のオプション（スクリプト許可・読み込み許可フォルダー）と HTML を設定する。
   *   2. Webview からのメッセージ受信ハンドラーを登録する。
   *   3. アクティブなエディターと選択範囲の変化を監視して Webview に通知する（チャットの文脈として使われる）。
   *   4. 表示状態の変化と破棄時の後始末を登録し、最後に認証状態の復元を試みる。
   */
  async attachToView(
    webviewView: vscode.WebviewView,
    viewType: string,
  ): Promise<void> {
    logger.log(
      `[WebViewProvider] Attaching to WebviewView (viewType=${viewType})`,
    );

    const webview = webviewView.webview;

    // Configure webview options
    // Webview のオプションを設定する
    webview.options = {
      enableScripts: true,
      localResourceRoots: getLocalResourceRoots(
        this.extensionUri,
        vscode.workspace.workspaceFolders,
      ),
    };

    // Store reference so sendMessageToWebView can reach it
    // sendMessageToWebView から送信できるよう、参照を保持しておく
    this.attachedWebview = webview;
    // Mark this provider as a view host.
    // このプロバイダーをビュー（サイドバー）のホストとして印を付ける。
    this.isViewHost = true;

    // Generate HTML content
    // HTML コンテンツを生成する
    webview.html = WebViewContent.generate(webview, this.extensionUri);

    // Handle messages from WebView
    // Webview からのメッセージを処理する
    // 【補足】まず共通処理（handleCommonWebviewMessage）、次に「新しいチャット」系の処理を試し、
    // どちらでもなければ MessageHandler に振り分ける。
    webview.onDidReceiveMessage(
      async (message: { type: string; data?: unknown }) => {
        if (await this.handleCommonWebviewMessage(message, webview)) {
          return;
        }
        if (this.handleNewChatByContext(message)) {
          return;
        }
        await this.messageHandler.route(message);
      },
      null,
      this.disposables,
    );

    // Listen for active editor changes and notify WebView
    // アクティブなエディターの変更を監視し、Webview に通知する
    // 【補足】Webview 側はこれを使って「現在開いているファイル・選択行」をチャットの文脈候補として表示する。
    // 行番号は VS Code 内部の 0 始まりから、人が読む 1 始まりに変換している。
    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        if (!editor) {
          return;
        }
        const filePath = editor.document.uri.fsPath || null;
        const fileName = filePath ? getFileName(filePath) : null;

        let selectionInfo = null;
        if (editor && !editor.selection.isEmpty) {
          const selection = editor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        this.sendMessageToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      },
    );
    this.disposables.push(editorChangeDisposable);

    // Listen for text selection changes
    // テキストの選択範囲の変更を監視する
    const selectionChangeDisposable =
      vscode.window.onDidChangeTextEditorSelection((event) => {
        const editor = event.textEditor;
        if (editor === vscode.window.activeTextEditor) {
          const filePath = editor.document.uri.fsPath || null;
          const fileName = filePath ? getFileName(filePath) : null;

          let selectionInfo = null;
          if (!event.selections[0].isEmpty) {
            const selection = event.selections[0];
            selectionInfo = {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            };
          }

          this.sendMessageToWebView({
            type: 'activeEditorChanged',
            data: { fileName, filePath, selection: selectionInfo },
          });
        }
      });
    this.disposables.push(selectionChangeDisposable);

    // Send initial active editor state
    // 初期状態のアクティブエディター情報を送る
    const initialEditor = vscode.window.activeTextEditor;
    if (initialEditor) {
      const filePath = initialEditor.document.uri.fsPath || null;
      const fileName = filePath ? getFileName(filePath) : null;

      let selectionInfo = null;
      if (!initialEditor.selection.isEmpty) {
        const selection = initialEditor.selection;
        selectionInfo = {
          startLine: selection.start.line + 1,
          endLine: selection.end.line + 1,
        };
      }

      this.sendMessageToWebView({
        type: 'activeEditorChanged',
        data: { fileName, filePath, selection: selectionInfo },
      });
    }

    // Re-check authentication when the view becomes visible in case the
    // initial connection was never established.
    // 最初の接続が確立できていなかった場合に備え、ビューが表示されたときに認証を再確認する。
    // 【補足】表示された時点でタブのドット（完了表示）も消す。
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.dotState = null;
      }
      if (webviewView.visible && !this.agentInitialized) {
        void this.attemptAuthStateRestoration();
      }
    });

    // Clean up when the view is disposed
    // ビューが破棄されたときに後始末をする
    webviewView.onDidDispose(() => {
      this.subscriptionAuth?.abort();
      this.subscriptionRuntime = undefined;
      this.settleSubscriptionRuntime(new Error('Qwen Code view closed.'));
      this.webShellPermissionOwners.delete(webview);
      this.attachedWebview = null;
      // Disconnect the ACP agent process to prevent orphan processes
      // 孤児プロセスを防ぐため、ACP エージェントのプロセスを切断する
      this.agentManager.disconnect();
      this.disposables.forEach((d) => d.dispose());
    });

    await this.attemptAuthStateRestoration();
  }

  // 【補足】チャットをエディタータブ（WebviewPanel）として表示する。既にパネルがあれば前面に出すだけ。
  // 無ければパネルを作り、HTML・メッセージ受信・エディター監視・破棄時処理を設定して、最後にエージェント接続を初期化する。
  // extension.ts のコマンド（チャットを開く等）から呼ばれる。
  async show(): Promise<void> {
    const panel = this.panelManager.getPanel();

    if (panel) {
      // Reveal the existing panel
      // 既存のパネルを前面に出す
      this.panelManager.revealPanel(true);
      this.panelManager.captureTab();
      return;
    }

    // Create new panel — reset stale dot state from a previous sidebar interaction.
    // 新しいパネルを作る。以前のサイドバー操作で残った古いドット状態をリセットする。
    this.dotState = null;

    // Create new panel
    // 新しいパネルを作る
    const isNewPanel = await this.panelManager.createPanel();

    if (!isNewPanel) {
      return; // Failed to create panel （パネルの作成に失敗した）
    }

    const newPanel = this.panelManager.getPanel();
    if (!newPanel) {
      return;
    }

    // Set up state serialization
    // 状態のシリアライズ（再起動時の復元用）を設定する
    // 【補足】ここではログを出すだけ。実際の状態保存は Webview 側の setState() と extension.ts のシリアライザーが行う【推測】。
    newPanel.onDidChangeViewState(
      () => {
        logger.log(
          '[WebViewProvider] Panel view state changed, triggering serialization check',
        );
      },
      null,
      this.disposables,
    );

    // Capture the Tab that corresponds to our WebviewPanel
    // この WebviewPanel に対応する Tab を取得しておく
    this.panelManager.captureTab();

    // Auto-lock editor group when opened in new column
    // 新しい列で開いたときはエディターグループを自動でロックする
    await this.panelManager.autoLockEditorGroup();

    newPanel.webview.html = WebViewContent.generate(
      newPanel.webview,
      this.extensionUri,
    );

    // Handle messages from WebView
    // Webview からのメッセージを処理する
    newPanel.webview.onDidReceiveMessage(
      async (message: { type: string; data?: unknown }) => {
        if (await this.handleCommonWebviewMessage(message, newPanel.webview)) {
          return;
        }
        // Allow webview to request updating the VS Code tab title
        // Webview から VS Code のタブタイトル更新を要求できるようにする（会話のタイトルをタブ名にする）
        if (message.type === 'updatePanelTitle') {
          const title = String(
            (message.data as { title?: unknown } | undefined)?.title ?? '',
          ).trim();
          const panelRef = this.panelManager.getPanel();
          if (panelRef) {
            panelRef.title = title ? truncatePanelTitle(title) : 'Qwen Code';
          }
          return;
        }
        if (this.handleNewChatByContext(message)) {
          return;
        }
        await this.messageHandler.route(message);
      },
      null,
      this.disposables,
    );

    // Clear the tab dot when the user switches to this panel.
    // ユーザーがこのパネルに切り替えたら、タブのドットを消す。
    newPanel.onDidChangeViewState(
      () => {
        if (newPanel.visible) {
          this.clearTabDot();
        }
      },
      null,
      this.disposables,
    );

    // Listen for view state changes (no pin/lock; just keep tab reference fresh)
    // ビュー状態の変更を監視する（ピン留めやロックはせず、Tab の参照を最新に保つだけ）
    this.panelManager.registerViewStateChangeHandler(this.disposables);

    // Register panel dispose handler
    // パネル破棄時のハンドラーを登録する
    this.panelManager.registerDisposeHandler(this.disposables);

    // Listen for active editor changes and notify WebView
    // アクティブなエディターの変更を監視し、Webview に通知する
    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        // If switching to a non-text editor (like webview), keep the last state
        // テキスト以外のエディター（Webview など）に切り替えた場合は、直前の状態を保持する
        if (!editor) {
          // Don't update - keep previous state
          // 更新しない（前の状態を保持する）
          return;
        }

        const filePath = editor.document.uri.fsPath || null;
        const fileName = filePath ? getFileName(filePath) : null;

        // Get selection info if there is any selected text
        // 選択中のテキストがあれば、選択範囲の情報を取得する
        let selectionInfo = null;
        if (editor && !editor.selection.isEmpty) {
          const selection = editor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        // Update last known state
        // 最後に確認した状態を更新する
        // 【注意: 実装との差異】ここでは状態を保存せず、Webview へ送信するだけ。

        this.sendMessageToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      },
    );
    this.disposables.push(editorChangeDisposable);

    // Listen for text selection changes
    // テキストの選択範囲の変更を監視する
    const selectionChangeDisposable =
      vscode.window.onDidChangeTextEditorSelection((event) => {
        const editor = event.textEditor;
        if (editor === vscode.window.activeTextEditor) {
          const filePath = editor.document.uri.fsPath || null;
          const fileName = filePath ? getFileName(filePath) : null;

          // Get selection info if there is any selected text
          // 選択中のテキストがあれば、選択範囲の情報を取得する
          let selectionInfo = null;
          if (!event.selections[0].isEmpty) {
            const selection = event.selections[0];
            selectionInfo = {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            };
          }

          // Update last known state
          // 最後に確認した状態を更新する（実際には Webview へ送るだけ）

          this.sendMessageToWebView({
            type: 'activeEditorChanged',
            data: { fileName, filePath, selection: selectionInfo },
          });

          // Mode callbacks are registered in constructor; no-op here
          // モード関連のコールバックはコンストラクタで登録済みなので、ここでは何もしない
        }
      });
    this.disposables.push(selectionChangeDisposable);

    // Send initial active editor state to WebView
    // 初期状態のアクティブエディター情報を Webview に送る
    const initialEditor = vscode.window.activeTextEditor;
    if (initialEditor) {
      const filePath = initialEditor.document.uri.fsPath || null;
      const fileName = filePath ? getFileName(filePath) : null;

      let selectionInfo = null;
      if (!initialEditor.selection.isEmpty) {
        const selection = initialEditor.selection;
        selectionInfo = {
          startLine: selection.start.line + 1,
          endLine: selection.end.line + 1,
        };
      }

      this.sendMessageToWebView({
        type: 'activeEditorChanged',
        data: { fileName, filePath, selection: selectionInfo },
      });
    }

    await this.attemptAuthStateRestoration();
  }

  /**
   * Launch the interactive auth flow (QuickPick → InputBox → write settings → reconnect).
   * Guards against concurrent launches: if auto-auth was scheduled by
   * doInitializeAgentConnection's deferred timeout, it is cancelled first.
   *
   * 日本語
   * 対話型の認証フローを開始する（QuickPick → InputBox → 設定の書き込み → 再接続）。
   * 同時起動を防ぐ: doInitializeAgentConnection の遅延タイマーで自動認証が予約されていれば、先にそれを取り消す。
   * 【補足】サイドバーのサブスクリプション処理が進行中なら中断し、authFlowActive フラグで二重起動を防ぐ。
   * 実際の認証処理は MessageHandler に { type: 'auth' } を流して handlers 側に任せる。
   */
  async startInteractiveAuth(): Promise<void> {
    this.sidebarSubscription?.controller.abort();
    // Cancel any pending auto-auth from doInitializeAgentConnection so we
    // don't end up with two overlapping auth flows.
    // 認証フローが 2 つ重なって動かないよう、doInitializeAgentConnection で予約された自動認証を取り消す。
    if (this.autoAuthTimer) {
      clearTimeout(this.autoAuthTimer);
      this.autoAuthTimer = null;
    }
    if (this.authFlowActive) {
      return;
    }
    this.authFlowActive = true;
    try {
      await this.messageHandler.route({
        type: 'auth',
        data: {
          subscriptionEnabled: true,
        },
      });
    } finally {
      this.authFlowActive = false;
    }
  }

  // 【補足】subscriptionRuntime の準備完了を待っている全員に結果を知らせる（error ありなら失敗、なしなら成功）。
  // コピー（[...set]）を回すのは、コールバック内で自分自身を Set から削除するため（走査中の変更を避ける）。
  private settleSubscriptionRuntime(error?: Error): void {
    for (const complete of [...this.subscriptionRuntimeWaiters])
      complete(error);
  }

  // 【補足】サブスクリプションのログアウト/アップグレード操作を開始する（extension.ts のコマンド等から呼ばれる【推測】）。
  // デーモン接続（subscriptionRuntime）がまだ無ければ、準備完了を最大 30 秒待ってから handleSubscriptionAuth() を実行する。
  // 待ち方: Promise の resolve/reject を complete 関数に包んで待機者 Set に登録し、settleSubscriptionRuntime() かタイムアウトで呼ばれる。
  async startSubscriptionAction(action: 'logout' | 'upgrade'): Promise<void> {
    if (this.autoAuthTimer) {
      clearTimeout(this.autoAuthTimer);
      this.autoAuthTimer = null;
    }
    if (!this.subscriptionRuntime) {
      await new Promise<void>((resolve, reject) => {
        const complete = (error?: Error) => {
          clearTimeout(timeout);
          this.subscriptionRuntimeWaiters.delete(complete);
          if (error) reject(error);
          else resolve();
        };
        const timeout = setTimeout(
          () =>
            complete(
              new Error(
                'Qwen Code did not finish starting. Reload the window and retry.',
              ),
            ),
          30000,
        );
        this.subscriptionRuntimeWaiters.add(complete);
      });
    }
    await this.handleSubscriptionAuth(action);
  }

  // 【補足】Qwen アカウント（サブスクリプション）の操作を処理する。
  // - action なし: サイドバー内でのログインフローを開始する。フロー ID を発行して Webview に 'qwenSubscriptionAuth' を送り、
  //   中断（abort）されたら 'qwenSubscriptionClosed' を送る。
  // - action あり（logout / upgrade）: runNativeSubscriptionAction() でネイティブの処理を実行し、結果を Webview に通知する。
  //   途中でワークスペースやセッションが切り替わった場合は assertOwner() が例外を投げて結果を捨てる（古い操作の結果で画面を汚さないため）。
  private async handleSubscriptionAuth(
    action?: 'logout' | 'upgrade',
  ): Promise<void> {
    const owner = this.subscriptionRuntime;
    if (!owner)
      throw new Error('Open a folder and wait for Qwen Code to connect.');
    if (this.subscriptionAuth && !this.subscriptionAuth.signal.aborted) {
      void vscode.window.showInformationMessage(
        'A Qwen account operation is still running. Try again when it finishes.',
      );
      return;
    }
    const controller = new AbortController();
    this.subscriptionAuth = controller;
    if (!action) {
      const id = randomUUID();
      this.sidebarSubscription = { id, owner, controller };
      controller.signal.addEventListener(
        'abort',
        () => {
          if (this.sidebarSubscription?.id === id)
            this.sidebarSubscription = undefined;
          if (this.subscriptionAuth === controller)
            this.subscriptionAuth = undefined;
          this.sendMessageToWebView({
            type: 'qwenSubscriptionClosed',
            data: { flowId: id },
          });
        },
        { once: true },
      );
      this.sendMessageToWebView({
        type: 'qwenSubscriptionAuth',
        data: { flowId: id },
      });
      return;
    }
    const assertOwner = () => {
      controller.signal.throwIfAborted();
      if (this.subscriptionRuntime !== owner)
        throw new Error('Workspace or session changed.');
    };
    try {
      const result = await runNativeSubscriptionAction({
        transport: owner.client,
        action,
        signal: controller.signal,
        isSubscriptionModel: async () => {
          const authType = owner.sessionId
            ? (
                await owner.client.sessionContext(
                  owner.sessionId,
                  this.daemonClientId,
                )
              ).state._meta?.['authType']
            : (
                await owner.client
                  .workspaceByCwd(owner.workspaceCwd)
                  .workspaceProviders()
              ).current?.authType;
          assertOwner();
          return authType === 'qwen-subscription';
        },
      });
      assertOwner();
      if (result.kind === 'signed-out') {
        this.sendMessageToWebView({ type: 'authSignedOut' });
      } else {
        this.sendMessageToWebView({ type: 'authCancelled' });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (this.subscriptionAuth === controller)
        this.subscriptionAuth = undefined;
    }
  }

  // 【補足】新しいエディタータブのセッションに、初期化後に適用するモデル ID を設定する。空文字や空白だけなら null 扱い。
  setInitialModelId(modelId: string | null | undefined): void {
    this.initialModelId =
      typeof modelId === 'string' && modelId.trim().length > 0
        ? modelId.trim()
        : null;
  }

  /**
   * Sync VSCode extension settings (qwen-code.*) to ~/.qwen/settings.json
   * if an API key is configured. This enables auto-connect on startup
   * without requiring the user to click "Connect" each time.
   *
   * @returns true if settings were synced (apiKey is configured), false otherwise
   *
   * 日本語
   * API キーが設定されていれば、VS Code 拡張の設定（qwen-code.*）を ~/.qwen/settings.json に同期する。
   * これにより、ユーザーが毎回「接続」を押さなくても起動時に自動接続できる。
   * 戻り値は、同期した（apiKey が設定済み）なら true、それ以外は false。
   * 【補足】同期するのは provider が 'coding-plan' のときだけ。他のプロバイダーの詳細は対話型認証フローが管理する。
   */
  private async syncVSCodeSettingsToQwenConfig(): Promise<boolean> {
    const config = vscode.workspace.getConfiguration('qwen-code');
    const apiKey = config.get<string>('apiKey', '');

    if (!apiKey) {
      return false;
    }

    try {
      const provider = config.get<string>('provider', 'coding-plan');

      if (provider !== 'coding-plan') {
        logger.log(
          '[WebViewProvider] Skipping VSCode settings sync for api-key provider; interactive auth owns provider details',
        );
        return false;
      }

      const region = config.get<'china' | 'global'>(
        'codingPlanRegion',
        'china',
      );
      writeCodingPlanConfig(region, apiKey);

      logger.log(
        `[WebViewProvider] Synced VSCode settings → ~/.qwen/settings.json (provider=${provider})`,
      );
      return true;
    } catch (error) {
      logger.error('[WebViewProvider] Failed to sync VSCode settings:', error);
      return false;
    }
  }

  /**
   * Sync ~/.qwen/settings.json values back to VSCode Settings UI.
   * This makes existing CLI-configured non-secret metadata visible in the
   * VSCode Settings page without mirroring credentials into settings.json.
   *
   * 日本語
   * ~/.qwen/settings.json の値を VS Code の設定画面へ書き戻す（逆方向の同期）。
   * CLI で設定済みの機密でないメタ情報（プロバイダー、リージョン）を VS Code の設定ページでも見られるようにする。
   * ただし認証情報（API キー等）は VS Code の settings.json には複製しない。
   */
  private async syncQwenConfigToVSCodeSettings(): Promise<void> {
    try {
      const qwenSettings = readQwenSettingsForVSCode();
      if (!qwenSettings) {
        return;
      }

      logger.log(
        '[WebViewProvider] Syncing ~/.qwen/settings.json → VSCode settings',
      );

      // Set guard to prevent onDidChangeConfiguration from triggering a write-back
      // onDidChangeConfiguration が（この書き込みに反応して）逆方向の書き戻しを起こさないよう、ガードを設定する
      // 【補足】実際にフラグを立てるのは、更新内容が確定した下の `this.isSyncingToVSCode = true` の箇所。
      const config = vscode.workspace.getConfiguration('qwen-code');
      const target = vscode.ConfigurationTarget.Global;
      const updates: Array<Thenable<void>> = [];

      if (
        config.get<string>('provider', 'coding-plan') !== qwenSettings.provider
      ) {
        updates.push(config.update('provider', qwenSettings.provider, target));
      }
      if (
        config.get<'china' | 'global'>('codingPlanRegion', 'china') !==
        qwenSettings.codingPlanRegion
      ) {
        updates.push(
          config.update(
            'codingPlanRegion',
            qwenSettings.codingPlanRegion,
            target,
          ),
        );
      }

      if (updates.length === 0) {
        logger.log(
          '[WebViewProvider] VSCode settings already match ~/.qwen/settings.json',
        );
        return;
      }

      this.isSyncingToVSCode = true;

      try {
        await Promise.all(updates);
      } finally {
        this.isSyncingToVSCode = false;
      }
    } catch (error) {
      logger.error(
        '[WebViewProvider] Failed to sync qwen config to VSCode settings:',
        error,
      );
    }
  }

  /**
   * Attempt to restore authentication state and initialize connection.
   * On startup, sync ~/.qwen/settings.json → VSCode settings so the Settings UI
   * reflects existing non-secret CLI config, then attempt a connection.
   * Writing back to ~/.qwen/settings.json happens through the auth flow and
   * auth-related VSCode setting changes.
   *
   * 日本語
   * 認証状態の復元と接続の初期化を試みる。
   * 起動時は ~/.qwen/settings.json → VS Code 設定の同期を行い、設定画面に既存の（機密でない）CLI 設定を反映してから接続を試みる。
   * ~/.qwen/settings.json への書き戻しは、認証フローと認証関連の VS Code 設定の変更を通じて行われる。
   */
  private async attemptAuthStateRestoration(): Promise<void> {
    // Prevent concurrent initialization attempts (e.g. visibility toggle + webviewReady race)
    // 初期化が同時に走るのを防ぐ（例: 表示切り替えと webviewReady がほぼ同時に起きる競合）
    // 【補足】実行中の Promise をフィールドに保持し、2 回目以降の呼び出しには同じ Promise を返す（シングルフライト）。
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    this.initializationPromise = (async () => {
      try {
        await this.syncQwenConfigToVSCodeSettings();

        logger.log('[WebViewProvider] Attempting connection...');
        // Attempt a connection to detect prior auth without forcing login
        // ログインを強制せずに接続を試み、以前の認証が残っているかを調べる
        await this.initializeAgentConnection({ autoAuthenticate: false });
      } catch (error) {
        logger.error(
          '[WebViewProvider] Error in attemptAuthStateRestoration:',
          error,
        );
        await this.initializeEmptyConversation();
      } finally {
        this.initializationPromise = null;
      }
    })();

    return this.initializationPromise;
  }

  /**
   * Initialize agent connection and session
   * Can be called from show() or via /auth command
   *
   * 日本語
   * エージェントとの接続とセッションを初期化する。
   * show() から、または /auth コマンド経由で呼ばれる。
   */
  async initializeAgentConnection(options?: {
    autoAuthenticate?: boolean;
  }): Promise<void> {
    return this.doInitializeAgentConnection(options);
  }

  /**
   * Internal: perform actual connection/initialization (no auth locking).
   *
   * 日本語
   * 内部用: 実際の接続・初期化を行う（認証の排他制御はしない）。
   * 【補足】処理の流れ:
   *   1. 作業ディレクトリ（最初のワークスペースフォルダー）と qwen CLI のパスを決め、agentManager.connect() で CLI を起動・接続する。
   *   2. 認証が必要で autoAuthenticate=false なら、未認証を通知して空の会話を用意し、100ms 後に対話型認証を自動起動して終了する。
   *   3. 認証済みなら現在のセッションのメッセージを読み込み、成功したら 'agentConnected' を送る。
   *   4. 接続失敗時は警告を出し、空の会話にフォールバックして 'agentConnectionError' を送る（チャット UI 自体は使える）。
   */
  private async doInitializeAgentConnection(options?: {
    autoAuthenticate?: boolean;
  }): Promise<void> {
    const autoAuthenticate = options?.autoAuthenticate ?? true;
    const run = async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      logger.log(
        '[WebViewProvider] Starting initialization, workingDir:',
        workingDir,
      );
      logger.log(
        `[WebViewProvider] Using CLI-managed authentication (autoAuth=${autoAuthenticate})`,
      );

      const cliEntry = resolveQwenCliEntryPath(
        this.extensionUri,
        this.context.extensionMode,
      );

      try {
        logger.log('[WebViewProvider] Connecting to agent...');

        // Pass the detected CLI path to ensure we use the correct installation
        // 正しいインストール先の CLI を使うよう、検出した CLI のパスを渡す
        const connectResult = await this.agentManager.connect(
          workingDir,
          cliEntry,
          options,
        );
        logger.log('[WebViewProvider] Agent connected successfully');
        this.agentInitialized = true;

        // If authentication is required and autoAuthenticate is false,
        // send authState message and return without creating session
        // 認証が必要で autoAuthenticate が false なら、authState メッセージを送り、セッションを作らずに戻る
        if (connectResult.requiresAuth && !autoAuthenticate) {
          logger.log(
            '[WebViewProvider] Authentication required, launching auth flow...',
          );
          this.sendMessageToWebView({
            type: 'authState',
            data: { authenticated: false },
          });
          // Initialize empty conversation to allow browsing history
          // 履歴を閲覧できるよう、空の会話を初期化する
          await this.initializeEmptyConversation();

          // Auto-launch the interactive auth flow (QuickPick → InputBox)
          // so the user is immediately guided to configure their provider,
          // mirroring CLI's behavior of showing AuthDialog on first run.
          // Deferred to avoid conflicting with the current connection init.
          // The timer is stored so startInteractiveAuth() can cancel it
          // to prevent two overlapping auth flows.
          // 対話型認証フロー（QuickPick → InputBox）を自動で起動し、ユーザーがすぐにプロバイダーを設定できるよう案内する。
          // 初回起動時に AuthDialog を表示する CLI の振る舞いに合わせたもの。
          // 現在の接続初期化と衝突しないよう遅延実行する。
          // 認証フローが 2 つ重ならないよう、startInteractiveAuth() から取り消せるようにタイマーを保持しておく。
          this.autoAuthTimer = setTimeout(() => {
            this.autoAuthTimer = null;
            if (!this.authFlowActive) {
              this.authFlowActive = true;
              void this.messageHandler
                .route({
                  type: 'auth',
                  data: {
                    subscriptionEnabled: true,
                  },
                })
                .finally(() => {
                  this.authFlowActive = false;
                });
            }
          }, 100);
          return;
        }

        if (connectResult.requiresAuth) {
          this.sendMessageToWebView({
            type: 'authState',
            data: { authenticated: false },
          });
        }

        // Load messages from the current Qwen session
        // 現在の Qwen セッションのメッセージを読み込む
        const sessionReady = await this.loadCurrentSessionMessages(options);

        if (sessionReady) {
          // Notify webview that agent is connected
          // エージェントに接続したことを Webview に通知する
          this.sendMessageToWebView({
            type: 'agentConnected',
            data: {},
          });
        } else {
          logger.log(
            '[WebViewProvider] Session creation deferred until user logs in.',
          );
        }
      } catch (_error) {
        const errorMsg = getErrorMessage(_error);
        logger.error('[WebViewProvider] Agent connection error:', _error);
        vscode.window.showWarningMessage(
          `Failed to connect to Qwen CLI: ${errorMsg}\nYou can still use the chat UI, but messages won't be sent to AI.`,
        );
        // Fallback to empty conversation
        // 空の会話にフォールバックする
        await this.initializeEmptyConversation();

        // Notify webview that agent connection failed
        // エージェントへの接続に失敗したことを Webview に通知する
        this.sendMessageToWebView({
          type: 'agentConnectionError',
          data: {
            message: errorMsg,
          },
        });
      }
    };

    return run();
  }

  /**
   * Handle auth interactive — interactive auth flow result.
   * Writes provider config to ~/.qwen/settings.json and reconnects.
   * Mirrors the CLI's `qwen auth coding-plan` / `qwen auth` flow.
   *
   * 日本語
   * 対話型認証フローの結果を処理する。
   * プロバイダー設定を ~/.qwen/settings.json に書き込み、再接続する。
   * CLI の `qwen auth coding-plan` / `qwen auth` のフローに合わせている。
   * 【補足】処理の流れ:
   *   1. API キーが空ならエラーを返す。
   *   2. 書き込み前の設定をスナップショットとして保存する（失敗時のロールバック用）。
   *   3. core の buildInstallPlan() でインストール計画を作り、設定ファイルに適用する。
   *   4. エージェントを切断・再接続し、認証できたら 'authSuccess'、できなければ設定を元に戻して 'authError' を送る。
   * providerConfig は選ばれたプロバイダーの定義、inputs はユーザー入力（API キー、ベース URL、プロトコル等）。
   */
  private async handleAuthInteractive(
    providerConfig: import('@qwen-code/qwen-code-core').ProviderConfig,
    inputs: import('@qwen-code/qwen-code-core').ProviderSetupInputs,
  ): Promise<void> {
    this.sidebarSubscription?.controller.abort();
    if (!inputs.apiKey) {
      this.sendMessageToWebView({
        type: 'authError',
        data: { message: 'API key is required.' },
      });
      return;
    }

    // Log only the host so we don't leak credentials embedded in user-info
    // (`https://user:sk-secret@host/v1`) or query strings into extension-host
    // logs / diagnostic bundles.
    // ユーザー情報部分（`https://user:sk-secret@host/v1`）やクエリ文字列に埋め込まれた認証情報が、
    // 拡張ホストのログや診断用バンドルに漏れないよう、ホスト名だけをログに出す。
    const baseUrlHost = (() => {
      try {
        return new URL(inputs.baseUrl).hostname;
      } catch {
        return '[invalid]';
      }
    })();
    logger.log(
      `[WebViewProvider] authInteractive: provider=${providerConfig.id}, host=${baseUrlHost}`,
    );

    // Snapshot the pre-write settings so we can roll back bad credentials if
    // the reconnect below rejects them. applyProviderInstallPlanToFile's own
    // backup/restore only covers failures *inside* the plan; the
    // disconnect/reconnect runs after the plan commits (cleanupBackup), so
    // without this a rejected key would persist and every VS Code restart
    // would keep retrying it.
    // 書き込み前の設定をスナップショットとして保存し、下の再接続で認証情報が拒否されたときにロールバックできるようにする。
    // applyProviderInstallPlanToFile 自身のバックアップ/復元は、計画の「適用中」の失敗しか扱わない。
    // 切断・再接続は計画の確定（cleanupBackup）後に行われるため、これがないと拒否されたキーが残り続け、
    // VS Code を再起動するたびにそのキーで再試行し続けてしまう。
    const rollbackSnapshot = snapshotSettingsForRollback();
    // restoreSettingsSnapshot → writeSettings can itself throw (EPERM on
    // Windows renameSync, disk full, EACCES). Never let a rollback failure
    // mask the original auth error or skip the user-facing error message.
    // restoreSettingsSnapshot → writeSettings 自体も例外を投げることがある（Windows の renameSync での EPERM、
    // ディスク容量不足、EACCES など）。ロールバックの失敗が元の認証エラーを覆い隠したり、ユーザー向けのエラー表示を
    // 飛ばしたりしないようにする。
    const safeRollback = () => {
      try {
        restoreSettingsSnapshot(rollbackSnapshot);
      } catch (rollbackErr) {
        logger.error(
          '[WebViewProvider] settings rollback failed:',
          rollbackErr,
        );
      }
    };
    // Tear down an agent left holding rejected/partial credentials in memory
    // so a subsequent chat message doesn't hit a stale-credential error that
    // looks unrelated to this auth failure; the next /auth reconnects clean.
    // 拒否された/不完全な認証情報をメモリに保持したままのエージェントを停止する。
    // そうしないと、次のチャットメッセージが「今回の認証失敗とは無関係に見える」古い認証情報のエラーに当たってしまう。
    // 次の /auth ではクリーンな状態から再接続される。
    const disconnectStaleAgent = () => {
      if (!this.agentInitialized) return;
      try {
        this.agentManager.disconnect();
      } catch (e) {
        logger.warn('[WebViewProvider] Error disconnecting after rollback:', e);
      }
      this.agentInitialized = false;
    };
    try {
      // Use core's buildInstallPlan to create a standardized install plan,
      // then apply it via the VSCode settings adapter.
      // core の buildInstallPlan で標準化されたインストール計画を作り、VS Code 用の設定アダプターで適用する。
      // 【補足】既存の設定（同じプロトコルの既存モデル一覧、保存済みのモデル名・ベース URL・認証種別）を渡し、
      // 既存設定を壊さずにマージした計画を作る。
      const resolvedSnapshot = rollbackSnapshot
        ? resolveProviderSettings(rollbackSnapshot)
        : null;
      const existingProviders = resolvedSnapshot?.['modelProviders'] as
        | ModelProvidersConfig
        | undefined;
      const protocol = inputs.protocol ?? providerConfig.protocol;
      const existingModelsForProtocol = getModelsForProviderProtocol(
        existingProviders,
        protocol,
        resolvedSnapshot?.['providerProtocol'] as
          | ProviderProtocolConfig
          | undefined,
      );
      const saved = resolvedSnapshot as {
        model?: { name?: string; baseUrl?: string };
        security?: { auth?: { selectedType?: string } };
      } | null;
      const plan = buildInstallPlan(
        providerConfig,
        inputs,
        existingModelsForProtocol,
        {
          authType: saved?.security?.auth?.selectedType,
          id: saved?.model?.name,
          baseUrl: saved?.model?.baseUrl,
        },
      );
      await applyProviderInstallPlanToFile(plan);

      // 【補足】会話用モデルが選ばれていない（サービス用モデルだけ保存した）かつ未認証なら、再接続せずに案内だけ出して終わる。
      if (!plan.modelSelection && !this.authState) {
        this.sendMessageToWebView({
          type: 'authState',
          data: { authenticated: false },
        });
        void vscode.window.showInformationMessage(
          'Service models saved. Configure a conversation model to start chatting.',
        );
        return;
      }

      // Disconnect + reconnect
      // 切断して再接続する
      if (this.agentInitialized) {
        try {
          this.agentManager.disconnect();
        } catch (e) {
          logger.warn('[WebViewProvider] Error disconnecting:', e);
        }
        this.agentInitialized = false;
      }

      await new Promise((resolve) => setTimeout(resolve, 300));
      await this.doInitializeAgentConnection({ autoAuthenticate: false });

      // Only emit authSuccess when the reconnection actually authenticated.
      // doInitializeAgentConnection sets this.authState via sendMessageToWebView
      // — when credentials are rejected (wrong key / bad endpoint) it stays
      // false, and showing a success toast then would mislead the user.
      // 再接続で実際に認証できたときだけ authSuccess を送る。
      // doInitializeAgentConnection は sendMessageToWebView 経由で this.authState を設定する
      // （updateAuthStateFromMessage を参照）。認証情報が拒否された場合（キーの誤りやエンドポイントの不正）は false のままで、
      // そこで成功の通知を出すとユーザーを誤解させてしまう。
      if (this.authState === true) {
        this.sendMessageToWebView({
          type: 'authSuccess',
          data: {
            message: 'Provider configured successfully!',
            ...(plan.modelSelection ? { chatProviderConfigured: true } : {}),
          },
        });
      } else {
        // Auth failed against the live backend — roll the bad credentials
        // back off disk so a restart doesn't keep retrying them, and tear
        // down the agent still holding the rejected key in memory.
        // 実際のバックエンドで認証に失敗した。再起動のたびに再試行しないよう、誤った認証情報をディスクから
        // ロールバックし、拒否されたキーをメモリに保持したままのエージェントも停止する。
        safeRollback();
        disconnectStaleAgent();
        this.sendMessageToWebView({
          type: 'authError',
          data: {
            message:
              'Connection established but authentication failed. Please check your credentials.',
          },
        });
      }
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.error('[WebViewProvider] authInteractive failed:', error);
      // A throw can land here after the plan committed but before/while
      // reconnecting — restore the snapshot so partial/bad state doesn't
      // linger. (Redundant but harmless if the plan's own rollback already
      // ran: it just rewrites the same pre-state.) safeRollback swallows a
      // rollback throw so it can't pre-empt the authError message below.
      // doInitializeAgentConnection may have partially initialized the agent
      // (agentInitialized=true) before throwing, so disconnect it too —
      // mirrors the else-branch so a half-connected stale-credential agent
      // doesn't linger.
      // 計画の確定後、再接続の前または途中で例外が出るとここに来る。不完全/誤った状態が残らないよう、
      // スナップショットを復元する（計画自身のロールバックが既に実行済みでも、同じ書き込み前の状態を書き直すだけなので無害）。
      // safeRollback はロールバックの例外を握りつぶすので、下の authError メッセージの送信が妨げられることはない。
      // doInitializeAgentConnection が例外を投げる前に一部初期化（agentInitialized=true）している可能性もあるため、
      // else 分岐と同様にエージェントも切断し、古い認証情報を持った半端な接続が残らないようにする。
      safeRollback();
      disconnectStaleAgent();
      this.sendMessageToWebView({
        type: 'authError',
        data: { message: `Configuration failed: ${errorMsg}` },
      });
    }
  }

  /**
   * Attempt to automatically reconnect after unexpected ACP process death.
   * Uses exponential backoff with a maximum number of attempts.
   *
   * 日本語
   * ACP プロセスが想定外に終了した後、自動で再接続を試みる。
   * 最大試行回数付きの指数バックオフ（exponential backoff）を使う。
   * 【補足】待ち時間は 1 秒 → 2 秒 → 4 秒（上限 5 秒）で、最大 3 回。onDisconnected のコールバックから呼ばれる。
   * 【注意: 実装との差異】doInitializeAgentConnection() は接続エラーを内部で catch して例外を投げないため、
   * 実際には 1 回目の試行で「成功」扱いとなり、2 回目以降の再試行はほぼ行われない。
   */
  private async attemptAutoReconnect(): Promise<void> {
    if (this.isReconnecting) {
      return;
    }
    this.isReconnecting = true;
    this.agentInitialized = false;

    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      logger.log(
        `[WebViewProvider] Auto-reconnect attempt ${attempt}/${maxAttempts}`,
      );

      const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
      await new Promise((resolve) => setTimeout(resolve, delay));

      try {
        await this.doInitializeAgentConnection();
        logger.log('[WebViewProvider] Auto-reconnect succeeded');
        this.isReconnecting = false;
        return;
      } catch (error) {
        logger.error(
          `[WebViewProvider] Auto-reconnect attempt ${attempt} failed:`,
          error,
        );
      }
    }

    // All attempts exhausted
    // すべての試行を使い切った
    this.isReconnecting = false;
    logger.error('[WebViewProvider] Auto-reconnect failed after all attempts');

    this.sendMessageToWebView({
      type: 'agentConnectionError',
      data: {
        message:
          'Lost connection to Qwen agent and auto-reconnect failed. Please use the refresh button to try again.',
      },
    });
  }

  /**
   * Refresh connection without clearing auth cache
   * Called when restoring WebView after VSCode restart
   *
   * 日本語
   * 認証のキャッシュを消さずに接続をリフレッシュする。
   * VS Code 再起動後に WebView を復元するときに呼ばれる。
   */
  async refreshConnection(): Promise<void> {
    logger.log('[WebViewProvider] Refresh connection requested');

    // Disconnect existing connection if any
    // 既存の接続があれば切断する
    if (this.agentInitialized) {
      try {
        this.agentManager.disconnect();
        logger.log('[WebViewProvider] Existing connection disconnected');
      } catch (_error) {
        logger.warn('[WebViewProvider] Error disconnecting:', _error);
      }
      this.agentInitialized = false;
    }

    // Wait a moment for cleanup to complete
    // 後始末が終わるまで少し（500ms）待つ
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Reinitialize connection (will use cached auth if available)
    // 接続を再初期化する（キャッシュされた認証があればそれを使う）
    try {
      await this.initializeAgentConnection();
      logger.log('[WebViewProvider] Connection refresh completed successfully');

      // Notify webview that agent is connected after refresh
      // リフレッシュ後にエージェントへ接続したことを Webview に通知する
      this.sendMessageToWebView({
        type: 'agentConnected',
        data: {},
      });
    } catch (_error) {
      const errorMsg = getErrorMessage(_error);
      logger.error('[WebViewProvider] Connection refresh failed:', _error);

      // Notify webview that agent connection failed after refresh
      // リフレッシュ後のエージェント接続に失敗したことを Webview に通知する
      this.sendMessageToWebView({
        type: 'agentConnectionError',
        data: {
          message: errorMsg,
        },
      });

      throw _error;
    }
  }

  /**
   * Load messages from current Qwen session
   * Skips session restoration and creates a new session directly
   *
   * 日本語
   * 現在の Qwen セッションのメッセージを読み込む。
   * セッションの復元は行わず、直接新しいセッションを作る。
   * 戻り値は、ACP セッションが使える状態になったかどうか。
   * 【補足】autoAuthenticate=false のときは、ログインするまで ACP セッションを作らず未認証を通知する。
   */
  private async loadCurrentSessionMessages(options?: {
    autoAuthenticate?: boolean;
  }): Promise<boolean> {
    const autoAuthenticate = options?.autoAuthenticate ?? true;
    let sessionReady = false;
    try {
      logger.log(
        '[WebViewProvider] Initializing with new session (skipping restoration)',
      );

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      // avoid creating another session if connect() already created one.
      // connect() が既にセッションを作っていれば、別のセッションを作らないようにする。
      if (!this.agentManager.currentSessionId) {
        if (!autoAuthenticate) {
          logger.log(
            '[WebViewProvider] Skipping ACP session creation until user logs in.',
          );
          this.sendMessageToWebView({
            type: 'authState',
            data: { authenticated: false },
          });
        } else {
          try {
            await this.agentManager.createNewSession(workingDir, {
              autoAuthenticate,
            });
            logger.log('[WebViewProvider] ACP session created successfully');
            sessionReady = true;
          } catch (sessionError) {
            const requiresAuth = isAuthenticationRequiredError(sessionError);
            if (requiresAuth && !autoAuthenticate) {
              logger.log(
                '[WebViewProvider] ACP session requires authentication; waiting for explicit login.',
              );
              this.sendMessageToWebView({
                type: 'authState',
                data: { authenticated: false },
              });
            } else {
              const errorMsg = getErrorMessage(sessionError);
              logger.error(
                '[WebViewProvider] Failed to create ACP session:',
                sessionError,
              );
              vscode.window.showWarningMessage(
                `Failed to create ACP session: ${errorMsg}. You may need to authenticate first.`,
              );
            }
          }
        }
      } else {
        logger.log(
          '[WebViewProvider] Existing ACP session detected, skipping new session creation',
        );
        sessionReady = true;
      }

      if (sessionReady) {
        await this.applyInitialModelSelection();
      }

      await this.initializeEmptyConversation();
    } catch (_error) {
      const errorMsg = getErrorMessage(_error);
      logger.error(
        '[WebViewProvider] Failed to load session messages:',
        _error,
      );
      vscode.window.showErrorMessage(
        `Failed to load session messages: ${errorMsg}`,
      );
      await this.initializeEmptyConversation();
      return false;
    }

    return sessionReady;
  }

  // 【補足】setInitialModelId() で予約されたモデルを、セッション準備後に 1 回だけ適用する（適用後は null に戻す）。
  private async applyInitialModelSelection(): Promise<void> {
    if (!this.initialModelId) {
      return;
    }

    const modelId = this.initialModelId;
    this.initialModelId = null;

    // The discontinued Qwen OAuth free tier must not be re-applied to a
    // fresh session through the initial-model route; the legacy setModel
    // guard in SessionMessageHandler does not cover this path.
    // 提供終了した Qwen OAuth の無料枠モデルを、初期モデル指定の経路で新しいセッションに再適用してはならない。
    // SessionMessageHandler にある従来の setModel のガードは、この経路をカバーしていないため、ここで弾く。
    if (isDiscontinuedModel(modelId)) {
      logger.warn(
        '[WebViewProvider] Skipping discontinued initial model:',
        modelId,
      );
      return;
    }

    try {
      await this.agentManager.setModelFromUi(modelId);
    } catch (error) {
      logger.warn(
        '[WebViewProvider] Failed to apply initial model selection:',
        error,
      );
    }
  }

  /**
   * Initialize an empty conversation
   * Creates a new conversation and notifies WebView
   *
   * 日本語
   * 空の会話を初期化する。
   * 新しい会話を作り、WebView に通知する。
   * 【補足】会話はローカルの ConversationStore に保存されるもので、エージェント側のセッションとは別物。
   */
  private async initializeEmptyConversation(): Promise<void> {
    try {
      logger.log('[WebViewProvider] Initializing empty conversation');
      const newConv = await this.conversationStore.createConversation();
      this.messageHandler.setCurrentConversationId(newConv.id);
      this.sendMessageToWebView({
        type: 'conversationLoaded',
        data: newConv,
      });
      logger.log(
        '[WebViewProvider] Empty conversation initialized:',
        this.messageHandler.getCurrentConversationId(),
      );
    } catch (_error) {
      logger.error(
        '[WebViewProvider] Failed to initialize conversation:',
        _error,
      );
      // Send empty state to WebView as fallback
      // フォールバックとして、空の状態（ID 'temp'）を WebView に送る
      this.sendMessageToWebView({
        type: 'conversationLoaded',
        data: { id: 'temp', messages: [] },
      });
    }
  }

  /**
   * Track authentication state based on outbound messages to the webview.
   *
   * 日本語
   * Webview へ送るメッセージの内容から、認証状態を追跡する。
   * 【補足】sendMessageToWebView() から毎回呼ばれ、送信するメッセージの種類を見て authState を更新する。
   * 認証状態を個別に管理する代わりに「Webview に何を伝えたか」を真実の情報源にしている。
   */
  private updateAuthStateFromMessage(message: unknown): void {
    if (!message || typeof message !== 'object') {
      return;
    }
    const msg = message as {
      type?: string;
      data?: { authenticated?: boolean | null };
    };

    switch (msg.type) {
      case 'authState':
        if (typeof msg.data?.authenticated === 'boolean') {
          this.authState = msg.data.authenticated;
        } else {
          this.authState = null;
        }
        break;
      case 'agentConnected':
      case 'authSuccess':
        this.authState = true;
        break;
      case 'agentConnectionError':
      case 'authError':
      case 'authSignedOut':
        this.authState = false;
        break;
      case 'authCancelled':
        if (this.authState === null) {
          this.authState = false;
        }
        break;
      default:
        break;
    }
  }

  /**
   * Sync important initialization state when the webview signals readiness.
   *
   * 日本語
   * Webview が準備完了を通知してきたとき（webviewReady）、重要な初期化状態を同期する。
   * 【補足】Webview（React アプリ）の起動は拡張ホストより遅いことがあり、その間にエージェントから届いたモード・コマンド・
   * スキル・モデル・認証状態の通知を取りこぼしている可能性がある。そのためキャッシュしておいた値をここでまとめて再送する。
   */
  private handleWebviewReady(): void {
    if (this.currentModeId) {
      this.sendMessageToWebView({
        type: 'modeChanged',
        data: { modeId: this.currentModeId },
      });
    }

    if (this.cachedAvailableCommands) {
      this.sendMessageToWebView({
        type: 'availableCommands',
        data: { commands: this.cachedAvailableCommands },
      });
    }

    if (this.cachedAvailableSkills !== null) {
      this.sendMessageToWebView({
        type: 'availableSkills',
        data: { skills: this.cachedAvailableSkills },
      });
    }

    // Send cached available models to webview
    // キャッシュしておいた利用可能なモデル一覧を Webview に送る
    if (this.cachedAvailableModels && this.cachedAvailableModels.length > 0) {
      logger.log(
        '[WebViewProvider] Sending cached availableModels on webviewReady:',
        this.cachedAvailableModels.map((m) => m.modelId),
      );
      this.sendMessageToWebView({
        type: 'availableModels',
        data: { models: this.cachedAvailableModels },
      });
    }

    if (typeof this.authState === 'boolean') {
      this.sendMessageToWebView({
        type: 'authState',
        data: { authenticated: this.authState },
      });
      return;
    }

    if (this.agentInitialized) {
      const authenticated = Boolean(this.agentManager.currentSessionId);
      this.sendMessageToWebView({
        type: 'authState',
        data: { authenticated },
      });
    }
  }

  // 【補足】特定の Webview に、現在分かっている認証状態を送り直す。状態が不明（null）なら何も送らない。
  // 三項演算子の入れ子: authState が確定していればそれ、未確定でエージェント初期化済みならセッションの有無で判定する。
  private async replayAuthState(webview: vscode.Webview): Promise<void> {
    const authenticated =
      typeof this.authState === 'boolean'
        ? this.authState
        : this.agentInitialized
          ? Boolean(this.agentManager.currentSessionId)
          : null;
    if (authenticated === null) return;
    await webview.postMessage({
      type: 'authState',
      data: { authenticated },
    });
  }

  /**
   * Context-aware handler for the "New Chat" action (openNewChatTab message).
   *
   * - View host: resets the conversation in-place by
   *   routing to the newQwenSession handler (includes auth checks and UI clearing).
   * - Editor tab: returns false so the message falls through to
   *   SessionMessageHandler which opens a brand-new editor tab.
   *
   * @returns true if the message was handled, false otherwise.
   *
   * 日本語
   * 「新しいチャット」操作（openNewChatTab メッセージ）を、ホストの種類に応じて処理するハンドラー。
   * - ビュー（サイドバー）のホスト: newQwenSession ハンドラーへ振り分けて、その場で会話をリセットする
   *   （認証チェックと UI のクリアを含む）。
   * - エディタータブ: false を返してメッセージを素通しし、SessionMessageHandler が新しいエディタータブを開く。
   * 戻り値は、メッセージを処理した場合 true、それ以外は false。
   */
  private handleNewChatByContext(message: {
    type: string;
    data?: unknown;
  }): boolean {
    if (message.type !== 'openNewChatTab' || !this.isViewHost) {
      return false;
    }
    void this.messageHandler.route({ type: 'newQwenSession', data: {} });
    return true;
  }

  /**
   * Send a copy command to the webview (triggered by native context menu).
   * The webview resolves the content and posts back a 'copyToClipboard' message.
   *
   * 日本語
   * Webview にコピーコマンドを送る（VS Code ネイティブの右クリックメニューから起動される）。
   * Webview 側がコピー対象の内容を決め、'copyToClipboard' メッセージを返送してくる。
   * 【補足】複数のチャット画面がある場合、直近に右クリックされた画面（lastContextMenuProvider）だけが反応する。
   */
  sendCopyCommand(action: string): boolean {
    if (WebViewProvider.lastContextMenuProvider !== this) {
      return false;
    }
    const webview = this.getActiveWebview();
    if (!webview) {
      return false;
    }
    webview.postMessage({ type: 'copyCommand', data: { action } });
    return true;
  }

  /**
   * Translate the daemon URL into one the webview can actually reach.
   *
   * The daemon binds the loopback of the machine hosting this extension
   * process. In a remote window (SSH, Dev Container, WSL) that machine is not
   * the one rendering the webview, so the raw address points the shell at the
   * client's own loopback and every request fails with a connection refusal.
   * `asExternalUri` asks VS Code to forward the port and returns the address
   * on the client side. A local window needs no translation, and the result is
   * never cached: a restarted extension host forwards to a fresh port.
   *
   * Only the webview-facing payload goes through this: the extension host is
   * co-located with the daemon and must keep the loopback URL, which is also
   * all `validateDaemonBaseUrl()` accepts.
   *
   * 日本語
   * デーモンの URL を、Webview から実際に到達できる URL に変換する。
   *
   * デーモンは、この拡張プロセスが動いているマシンのループバック（127.0.0.1）で待ち受ける。リモートウィンドウ
   * （SSH、Dev Container、WSL）では、そのマシンは Webview を描画しているマシンとは別なので、生のアドレスのままだと
   * Shell はクライアント自身のループバックを向いてしまい、全リクエストが接続拒否で失敗する。
   * `asExternalUri` は VS Code にポート転送を依頼し、クライアント側のアドレスを返す。ローカルウィンドウでは変換不要で、
   * 結果はキャッシュしない（拡張ホストが再起動すると、新しいポートへ転送されるため）。
   *
   * これを通すのは Webview 向けのデータだけ。拡張ホストはデーモンと同じマシンにあるのでループバックの URL を使い続ける
   * 必要があり、`validateDaemonBaseUrl()` が受け付けるのもループバックの URL だけである。
   */
  private async resolveWebviewDaemonBaseUrl(baseUrl: string): Promise<string> {
    if (!vscode.env.remoteName) return baseUrl;
    const externalUri = await vscode.env.asExternalUri(
      vscode.Uri.parse(baseUrl),
    );
    const externalUrl = externalUri.toString();
    const hostname = new URL(externalUrl).hostname;
    if (hostname.startsWith('[')) {
      throw new Error(
        `Qwen Code cannot reach its daemon from this window: VS Code resolved it to "${externalUrl}", but the webview cannot connect to an IPv6 literal under its content security policy.`,
      );
    }
    // This URL shares its payload with the daemon's bearer token. A
    // browser-based remote resolves to a relay origin rather than a forwarded
    // loopback one, and the webview CSP would then be the only thing keeping
    // that token away from a third-party host — so refuse here instead.
    // この URL は、デーモンの bearer トークンと一緒に Webview へ渡される。ブラウザベースのリモート（vscode.dev 等）では、
    // 転送されたループバックではなく中継サーバー（relay）のオリジンに解決されるため、トークンを第三者のホストから守るものが
    // Webview の CSP だけになってしまう。そこで、ここで拒否する。
    if (!isLoopbackHostname(hostname)) {
      throw new Error(
        `Qwen Code cannot reach its daemon from this window: VS Code resolved it to "${externalUrl}", which is not a forwarded loopback address.`,
      );
    }
    return externalUrl;
  }

  /**
   * Handle common webview message types shared across all host contexts
   * (sidebar, new panel, restored panel). Returns true if the message was
   * fully handled and the caller should skip further processing.
   *
   * Note: the `sendMessage` branch resets notification timers as a
   * side effect but returns false so the message is still routed to
   * handlers. This avoids duplicating the reset across 3 call sites.
   *
   * 日本語
   * すべてのホスト（サイドバー、新規パネル、復元されたパネル）で共通のメッセージを処理する。
   * メッセージを完全に処理し終え、呼び出し側がそれ以上処理しなくてよい場合は true を返す。
   *
   * 注: `sendMessage` の分岐は副作用として通知用のタイマーをリセットするが、ハンドラーへも振り分けられるよう false を返す。
   * これにより 3 か所の呼び出し元でリセット処理を重複させずに済む。
   * 【補足】主に扱うメッセージ:
   * - qwenSubscription*: サイドバー内のサブスクリプション（Qwen アカウント）ログインフローの各段階。
   * - webShellPermissionState / webShellModelChanged / webShellSessionChanged: Web Shell の状態変化の通知。
   * - webShellReady: Web Shell の起動要求。デーモンを起動し、接続情報（bootstrap）を Webview に渡す。
   * - その他、ログ転送、右クリック、webviewReady など（後続の分岐を参照）。
   */
  private async handleCommonWebviewMessage(
    message: { type: string; data?: unknown },
    webview: vscode.Webview,
  ): Promise<boolean> {
    if (message.type === 'auth') this.sidebarSubscription?.controller.abort();
    // 【補足】サブスクリプションのログインフロー用メッセージ。flowId が現在のフローと一致しないもの（古いフローの残り）は無視する。
    if (message.type.startsWith('qwenSubscription')) {
      const data = message.data as
        | {
            flowId?: string;
            requestId?: string;
            message?: string;
          }
        | undefined;
      const flow = this.sidebarSubscription;
      if (!flow || flow.id !== data?.flowId) return true;
      // 【補足】サブスクリプションの有効化。二重実行を activating フラグで防ぎ、デーモンに activateSubscription を依頼する。
      // セッションがあればそのモデルをサブスクリプションのモデルに切り替え、結果を Webview に返す。
      // 各 await の後で assertOwner() を呼び、途中でフローが中断されたりワークスペースが変わったりしていないかを確認する。
      if (message.type === 'qwenSubscriptionActivate') {
        if (typeof data.requestId !== 'string' || flow.activating) return true;
        flow.activating = true;
        const { owner, controller } = flow;
        const signal = controller.signal;
        const assertOwner = () => {
          signal.throwIfAborted();
          if (this.subscriptionRuntime !== owner)
            throw new Error('Workspace or session changed.');
        };
        try {
          assertOwner();
          const result = await owner.client
            .workspaceByCwd(owner.workspaceCwd)
            .activateSubscription({
              signal,
              settingsScope: 'user',
            });
          assertOwner();
          if (result.runtimeSync.status === 'failed')
            throw new Error('Subscription runtime activation failed.');
          if (owner.sessionId) {
            await owner.client.setSessionModel(
              owner.sessionId,
              `${result.modelId}(qwen-subscription)`,
              undefined,
              { persistDefault: false },
            );
            assertOwner();
          }
          this.sendMessageToWebView({
            type: 'qwenSubscriptionActivationResult',
            data: {
              flowId: flow.id,
              requestId: data.requestId,
              modelId: result.modelId,
              draft: !owner.sessionId,
            },
          });
        } catch (error) {
          if (!signal.aborted && this.subscriptionRuntime === owner) {
            const body = (
              error as {
                status?: number;
                body?: {
                  code?: string;
                  message?: string;
                  errorStage?: string;
                  errorStatus?: number;
                  retryAfterMs?: number;
                };
              } | null
            )?.body;
            // 【補足】サブスクリプション用モデルが使えない場合は、フローを閉じて「認証済み」として扱う（既存のプロバイダーで続行させる【推測】）。
            if (
              body?.code === 'subscription_models_unavailable' ||
              body?.code === 'subscription_model_unavailable'
            ) {
              controller.abort();
              this.sendMessageToWebView({
                type: 'authState',
                data: { authenticated: true },
              });
              return true;
            }
            this.sendMessageToWebView({
              type: 'qwenSubscriptionActivationResult',
              data: {
                flowId: flow.id,
                requestId: data.requestId,
                error: true,
                body: body
                  ? {
                      code: body.code,
                      message: body.message,
                      errorStage: body.errorStage,
                      errorStatus:
                        body.errorStatus ??
                        (error as { status?: number }).status,
                      retryAfterMs: body.retryAfterMs,
                    }
                  : undefined,
              },
            });
          }
        } finally {
          flow.activating = false;
        }
      } else if (message.type === 'qwenSubscriptionComplete') {
        flow.controller.abort();
        this.sendMessageToWebView({
          type: 'authSuccess',
          data: { message: data.message },
        });
      } else if (message.type === 'qwenSubscriptionError') {
        flow.controller.abort();
        this.sendMessageToWebView({
          type: 'authError',
          data: {
            message:
              typeof data.message === 'string'
                ? data.message
                : 'Qwen sign-in failed.',
          },
        });
      } else if (message.type === 'qwenSubscriptionSignedOut') {
        flow.controller.abort();
        this.sendMessageToWebView({ type: 'authSignedOut' });
      } else if (
        message.type === 'qwenSubscriptionCancel' ||
        message.type === 'qwenSubscriptionOtherProviders'
      ) {
        flow.controller.abort();
        this.sendMessageToWebView({ type: 'authCancelled' });
        if (message.type === 'qwenSubscriptionOtherProviders')
          await this.messageHandler.route({
            type: 'auth',
            data: { subscriptionEnabled: true },
          });
      }
      return true;
    }
    // 【補足】Web Shell で権限確認が保留中かどうかの通知。保留中ならその requestId を記録する（hasPendingPermission() 等で参照）。
    if (message.type === 'webShellPermissionState') {
      const data = message.data as
        | { pending?: unknown; requestId?: unknown }
        | undefined;
      if (data?.pending === true && typeof data.requestId === 'string') {
        this.webShellPermissionOwners.set(webview, data.requestId);
      } else {
        this.webShellPermissionOwners.delete(webview);
      }
      return true;
    }
    // 【補足】Web Shell で使用モデルが変わった通知。現在のワークスペースのものだけを扱い、モデルが実際に変わったら
    // （サイドバーのログインフロー中でなければ）進行中のアカウント操作を中断する。
    if (message.type === 'webShellModelChanged') {
      const data = message.data as
        | { workspaceCwd?: unknown; modelId?: unknown; authType?: unknown }
        | undefined;
      if (data?.workspaceCwd !== this.subscriptionRuntime?.workspaceCwd)
        return true;
      const key = JSON.stringify([data?.modelId, data?.authType]);
      if (key !== this.subscriptionModelKey) {
        this.subscriptionModelKey = key;
        if (!this.sidebarSubscription) this.subscriptionAuth?.abort();
      }
      return true;
    }
    // 【補足】Web Shell のセッションが切り替わった通知。現在のセッション ID を更新し、サイドバーならワークスペースごとに
    // セッション ID を workspaceState に保存する（次回起動時に同じ会話を復元するため）。
    if (message.type === 'webShellSessionChanged') {
      this.webShellPermissionOwners.delete(webview);
      const data = message.data as
        | {
            sessionId?: unknown;
            workspaceCwd?: unknown;
          }
        | undefined;
      const sessionId = getRestorableDaemonSessionId(data?.sessionId) ?? null;
      this.messageHandler.setCurrentConversationId(sessionId);
      const currentRuntime = this.subscriptionRuntime;
      if (
        currentRuntime &&
        currentRuntime.workspaceCwd === data?.workspaceCwd &&
        currentRuntime.sessionId !== (sessionId ?? undefined)
      ) {
        this.subscriptionAuth?.abort();
        this.subscriptionRuntime = {
          ...currentRuntime,
          sessionId: sessionId ?? undefined,
        };
      }
      if (this.isViewHost && typeof data?.workspaceCwd === 'string') {
        await this.context.workspaceState.update(
          webShellSessionStateKey(data.workspaceCwd),
          sessionId ?? undefined,
        );
      }
      return true;
    }
    // 【補足】Web Shell の起動要求（bootstrap）。処理の流れ:
    //   1. 対象のワークスペース（アクティブなエディターのフォルダー、無ければ最初のフォルダー）を決める。無ければエラーを返す。
    //   2. 以前のデーモンのリスナー登録を解除する。
    //   3. パスを正規化（シンボリックリンクを解決）し、daemonProcess.start() でデーモンを起動（または再利用）する。
    //   4. 復元するセッション ID を決める（サイドバーは workspaceState、エディタータブはシリアライズされた状態から）。
    //   5. Webview 向けのデーモン URL を求め、リモート環境なら Host ゲートで拒否されないかを事前確認する。
    //   6. DaemonClient を作って subscriptionRuntime に設定し、'webShellBootstrap' で接続情報を Webview に送る。
    if (message.type === 'webShellReady') {
      this.webShellPermissionOwners.delete(webview);
      const workspaceCwd =
        (vscode.window.activeTextEditor
          ? vscode.workspace.getWorkspaceFolder(
              vscode.window.activeTextEditor.document.uri,
            )?.uri.fsPath
          : undefined) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      this.subscriptionAuth?.abort();
      this.subscriptionRuntime = undefined;
      if (!workspaceCwd) {
        this.settleSubscriptionRuntime(
          new Error('Open a folder to use Qwen Code.'),
        );
        await webview.postMessage({
          type: 'webShellBootstrapError',
          data: { message: 'Open a folder to use Qwen Code.' },
        });
        return true;
      }
      // Re-bootstrap replaces this host's previous daemon subscriptions; a
      // workspace switch this host itself triggers must not notify its own
      // stale listener.
      // 再 bootstrap では、このホストの以前のデーモン購読を置き換える。このホスト自身が起こしたワークスペースの切り替えで、
      // 自分の古いリスナーに通知が届いてはならない。
      // 【補足】splice(0) は配列の全要素を取り出して空にする（取り出しとクリアを同時に行う書き方）。
      for (const handle of this.daemonListenerHandles.splice(0)) {
        handle.dispose();
      }
      try {
        // 【補足】realpathSync.native() でシンボリックリンクを解決した正規のパスにする。同じフォルダーを別の綴りで開いても、
        // 同じセッションの保存キーになるようにするため。
        const canonicalWorkspaceCwd = existsSync(workspaceCwd)
          ? realpathSync.native(workspaceCwd)
          : workspaceCwd;
        const runtime = await this.daemonProcess.start(
          resolveQwenCliEntryPath(
            this.extensionUri,
            this.context.extensionMode,
          ),
          canonicalWorkspaceCwd,
        );
        const serializedSessionId = getRestorableDaemonSessionId(
          this.messageHandler.getCurrentConversationId(),
        );
        let viewSessionId: string | undefined;
        if (this.isViewHost) {
          // Ids persisted before this canonicalization are keyed by the
          // folder's raw (symlinked) spelling. Read that entry once so
          // upgrading does not silently start a fresh sidebar conversation —
          // and retire it in the same bootstrap. The only writer
          // (`webShellSessionChanged`) keys off the canonical spelling the
          // payload below carries, so an alias entry left behind is never
          // overwritten or cleared: a session the user has since cleared would
          // be resurrected by the fallback on every later bootstrap, with no
          // action able to clear it again.
          // この正規化より前に保存された ID は、フォルダーの生の（シンボリックリンクのままの）綴りをキーにしている。
          // アップグレード後にサイドバーの会話が黙って新規になってしまわないよう、その古いエントリを 1 度だけ読み、
          // 同じ bootstrap の中で廃止する。唯一の書き込み元（`webShellSessionChanged`）は、下のデータに載せる正規の綴りを
          // キーにするため、別名のエントリが残ると決して上書きも削除もされない。そうなると、ユーザーが既にクリアしたセッションが
          // 以後の bootstrap のたびにフォールバックで復活し、それを消す手段も無くなってしまう。
          const canonicalKey = webShellSessionStateKey(canonicalWorkspaceCwd);
          const canonicalSessionId =
            this.context.workspaceState.get<string>(canonicalKey);
          const legacyKey = webShellSessionStateKey(workspaceCwd);
          const legacySessionId =
            canonicalWorkspaceCwd !== workspaceCwd
              ? this.context.workspaceState.get<string>(legacyKey)
              : undefined;
          if (legacySessionId !== undefined) {
            // Move the id rather than dropping it: the canonical key's only
            // other writer (`webShellSessionChanged`) does not run until the
            // shell has attached, so retiring the alias first would lose the
            // binding for good if this bootstrap is interrupted before the
            // echo. Both writes are best-effort — neither is needed for this
            // bootstrap, whose id comes from the fallback below, and a
            // rejecting `Memento.update` (locked `state.vscdb`, full disk,
            // read-only profile) must not abort a bootstrap whose daemon has
            // already started. Leaving the alias entry behind is safe because
            // the next bootstrap reads it and retries the migration.
            // ID は捨てずに移し替える。正規キーへのもう 1 つの書き込み元（`webShellSessionChanged`）は Shell が接続するまで動かないため、
            // 先に別名のエントリを廃止すると、この bootstrap がその応答の前に中断された場合に対応付けが永久に失われる。
            // どちらの書き込みもベストエフォート（失敗しても続行）である。今回の bootstrap では、ID は下のフォールバックから得るので
            // どちらも必須ではなく、`Memento.update` が失敗（`state.vscdb` のロック、ディスク容量不足、読み取り専用プロファイル）しても、
            // 既にデーモンが起動している bootstrap を中断してはならない。別名のエントリが残っても、次回の bootstrap がそれを読んで
            // 移行を再試行するので安全である。
            // 【補足】手順: (1) 正規キーが空で旧キーに有効な ID があれば正規キーへ書き込む → (2) 書き込みが成功（または不要）なら旧キーを消す。
            // `.then(成功時, 失敗時)` で Promise の失敗を値（false）に変換し、await しても例外にならないようにしている。
            const migrated = getRestorableDaemonSessionId(legacySessionId);
            const migrationSettled =
              canonicalSessionId === undefined && migrated !== undefined
                ? await this.context.workspaceState
                    .update(canonicalKey, migrated)
                    .then(
                      () => true,
                      (error: unknown) => {
                        logger.warn(
                          '[WebViewProvider] Failed to migrate legacy web-shell session key:',
                          error,
                        );
                        return false;
                      },
                    )
                : true;
            if (migrationSettled) {
              await this.context.workspaceState
                .update(legacyKey, undefined)
                .then(
                  () => undefined,
                  (error: unknown) => {
                    logger.warn(
                      '[WebViewProvider] Failed to retire legacy web-shell session key:',
                      error,
                    );
                  },
                );
            }
          }
          // The fallback binds an id to a folder's *spelling* rather than to
          // folder identity, so it is only sound as this one-shot migration.
          // このフォールバックは ID をフォルダーの実体ではなく「綴り」に結び付けるので、今回限りの移行処理としてのみ妥当である。
          viewSessionId = getRestorableDaemonSessionId(
            canonicalSessionId ?? legacySessionId,
          );
        }
        // 【補足】復元するセッション ID: サイドバーはワークスペースごとの保存値、エディタータブはパネルのシリアライズ状態
        // （MessageHandler に設定された現在の会話 ID）から得る。
        const restoredSessionId = this.isViewHost
          ? viewSessionId
          : serializedSessionId;
        const webviewBaseUrl = await this.resolveWebviewDaemonBaseUrl(
          runtime.baseUrl,
        );
        // A remote window whose client-side forwarded port differs from the
        // daemon's bound port gets a pre-auth 403 from the Host gate on every
        // daemon call — bootstrapping would hand the shell a baseUrl whose
        // every request fails opaquely. That is deterministic config
        // breakage, so fail fast with guidance instead. The gate sits ahead
        // of the CORS middleware (DNS-rebinding defense), so the webview's
        // browser can never read the 403; the extension host can, and the
        // probe never rejects.
        // 転送されたクライアント側のポート番号がデーモンの待受ポートと異なるリモートウィンドウでは、デーモンへの呼び出しがすべて
        // Host ゲートで認証前に 403 となる。そのまま bootstrap すると、全リクエストが原因不明のまま失敗する baseUrl を Shell に
        // 渡すことになる。これは確実に再現する設定上の不具合なので、案内付きで即座に失敗させる。ゲートは CORS ミドルウェアより
        // 手前にある（DNS リバインディング対策）ため、Webview のブラウザは 403 を読めないが、拡張ホストなら読める。
        // この確認処理（probe）は決して reject しない。
        if (
          vscode.env.remoteName &&
          (await probePreAuthHostGateRejection(
            runtime.baseUrl,
            new URL(webviewBaseUrl).host,
          ))
        ) {
          this.settleSubscriptionRuntime(
            new Error(
              'The daemon rejected the forwarded connection. Check the remote connection settings.',
            ),
          );
          await webview.postMessage({
            type: 'webShellBootstrapError',
            data: { reason: 'daemonPreAuthHostGate' },
          });
          return true;
        }
        this.subscriptionRuntime = {
          client: new DaemonClient({
            ...runtime,
            subscriptionPaywallScene: 'plugin',
          }),
          workspaceCwd: canonicalWorkspaceCwd,
          sessionId: restoredSessionId,
        };
        this.settleSubscriptionRuntime();
        await webview.postMessage({
          type: 'webShellBootstrap',
          data: {
            ...runtime,
            baseUrl: webviewBaseUrl,
            clientId: this.daemonClientId,
            subscriptionEnabled: true,
            workspaceCwd: canonicalWorkspaceCwd,
            // The daemon matches workspaces by canonical path, but every
            // `activeEditorChanged` sender posts VS Code's raw
            // `editor.document.uri.fsPath`, which keeps the folder's symlinked
            // spelling. The webview needs both to relativize the active file:
            // with only the canonical one the prefix strip misses and the
            // prompt silently degrades from `@src/foo.ts` to `@foo.ts`.
            // デーモンはワークスペースを正規化済みのパスで照合するが、`activeEditorChanged` の送信元はどれも VS Code の生の
            // `editor.document.uri.fsPath`（フォルダーのシンボリックリンクの綴りのまま）を送ってくる。Webview がアクティブな
            // ファイルを相対パスに変換するには両方が必要で、正規パスだけだと接頭辞の除去が一致せず、プロンプトが
            // `@src/foo.ts` ではなく `@foo.ts` へと黙って劣化してしまう。
            // 【補足】`...(条件 ? {...} : {})` は「条件を満たすときだけプロパティを追加する」スプレッド構文の定番パターン。
            ...(canonicalWorkspaceCwd !== workspaceCwd
              ? { editorWorkspaceCwd: workspaceCwd }
              : {}),
            hostKind: this.isViewHost ? 'view' : 'panel',
            ...(restoredSessionId ? { sessionId: restoredSessionId } : {}),
          },
        });
        // A daemon that dies after a successful start — or that gets
        // replaced by another host's workspace switch — leaves this webview
        // making requests against a dead port with no way to know; surface
        // it so the panel can show the failure instead of silently hanging.
        // The daemon is shared by every chat host, so each host holds its own
        // subscription: a single overwritable slot only ever reached the
        // last webview that bootstrapped.
        // 起動に成功した後でデーモンが終了したり、別のホストのワークスペース切り替えで置き換えられたりすると、この Webview は
        // それを知る手段がないまま死んだポートへリクエストを送り続ける。黙って固まる代わりにパネルが失敗を表示できるよう通知する。
        // デーモンはすべてのチャット画面で共有されるので、各ホストが自分専用の購読を持つ。上書き可能な 1 つの枠だけだと、
        // 最後に bootstrap した Webview にしか届かなかった。
        const postDaemonFailure = (message: string) => {
          this.subscriptionAuth?.abort();
          this.subscriptionRuntime = undefined;
          this.settleSubscriptionRuntime(new Error(message));
          void webview.postMessage({
            type: 'webShellBootstrapError',
            data: { message },
          });
        };
        this.daemonListenerHandles.push(
          this.daemonProcess.addExitListener(() =>
            postDaemonFailure(
              'Qwen Code stopped unexpectedly. Reload the panel to restart it.',
            ),
          ),
          this.daemonProcess.addSupersededListener(() =>
            postDaemonFailure(
              'Qwen Code restarted against a different folder. Reload the panel to reconnect.',
            ),
          ),
        );
        // 【補足】bootstrap 後、認証状態と現在のアクティブエディター情報をこの Webview に送り、初期表示を整える。
        await this.replayAuthState(webview);
        const editor = vscode.window.activeTextEditor;
        if (editor) {
          const filePath = editor.document.uri.fsPath || null;
          await webview.postMessage({
            type: 'activeEditorChanged',
            data: {
              fileName: filePath ? getFileName(filePath) : null,
              filePath,
              selection: editor.selection.isEmpty
                ? null
                : {
                    startLine: editor.selection.start.line + 1,
                    endLine: editor.selection.end.line + 1,
                  },
            },
          });
        }
      } catch (error) {
        this.settleSubscriptionRuntime(
          new Error('Qwen Code could not start. Reload the window and retry.'),
        );
        logger.error(
          '[WebViewProvider] Failed to start WebShell daemon:',
          error,
        );
        await webview.postMessage({
          type: 'webShellBootstrapError',
          data: {
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }
    // 【補足】Webview の console 出力の転送（hooks/useVSCode.ts の initializeWebviewLogger() が送る）。
    // 長すぎるものは切り詰め、改行は `\n` という文字列に置き換えて 1 行のログにする（ログの偽装・改ざんを防ぐ目的もある【推測】）。
    // `logger[data.level](...)` はレベル名でメソッドを動的に選ぶブラケット記法。isLogLevel() の型ガードにより型安全になっている。
    if (message.type === 'log') {
      const data = message.data as
        | { level?: unknown; message?: unknown }
        | undefined;
      if (isLogLevel(data?.level) && typeof data.message === 'string') {
        const logMessage =
          data.message.length > MAX_WEBVIEW_LOG_LENGTH
            ? `${data.message.slice(0, MAX_WEBVIEW_LOG_LENGTH)}...[truncated]`
            : data.message;
        logger[data.level](
          '[Webview]',
          logMessage.replace(/\r\n|\r|\n/g, '\\n'),
        );
      }
      return true;
    }
    // 【補足】auto-edit / yolo モードでは差分表示を開かない（Web Shell 由来のものだけは後続の処理に流す）。
    if (message.type === 'openDiff' && this.isAutoMode()) {
      const source = (message.data as { source?: unknown } | undefined)?.source;
      if (source !== 'web-shell') return true;
    }
    if (message.type === 'webviewReady') {
      this.handleWebviewReady();
      return true;
    }
    // 【補足】右クリックされた画面を記録する（sendCopyCommand() でどの画面にコピー指示を送るかの判定に使う）。
    if (message.type === 'contextMenuTriggered') {
      WebViewProvider.lastContextMenuProvider = this;
      return true;
    }
    // 【補足】Webview が決めたテキストをクリップボードに書き込む。requestId があれば成否を Webview に返し、
    // 無ければ失敗時に例外をそのまま投げる。
    if (message.type === 'copyToClipboard') {
      const { text, requestId } = message.data as {
        text: string;
        requestId?: string;
      };
      try {
        await vscode.env.clipboard.writeText(text);
        if (requestId) {
          await webview.postMessage({
            type: 'copyToClipboardResult',
            data: { requestId, success: true },
          });
        }
      } catch (error) {
        if (requestId) {
          await webview.postMessage({
            type: 'copyToClipboardResult',
            data: {
              requestId,
              success: false,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        if (!requestId) {
          throw error;
        }
      }
      return true;
    }
    if (message.type === 'resolveImagePaths') {
      this.handleResolveImagePaths(message.data, webview);
      return true;
    }
    if (await this.handleOpenInsightReportMessage(message)) {
      return true;
    }
    // Reset task timer and notification guard when user sends a new message.
    // Falls through (returns false) so the message is still routed to handlers.
    // ユーザーが新しいメッセージを送ったら、タスクの計時と通知のガードをリセットする。
    // false を返して素通しするので、メッセージは引き続きハンドラーへ振り分けられる。
    if (message.type === 'sendMessage' || message.type === 'editMessage') {
      this.agentStartTime = null;
      this.idleNotificationSent = false;
    }
    return false;
  }

  /** Update the tab-dot icon. （タブのドット付きアイコンに更新する。設定 qwen-code.dotIndicator が無効なら何もしない） */
  private setTabDot(color: DotColor): void {
    const config = vscode.workspace.getConfiguration('qwen-code');
    if (!config.get<boolean>('dotIndicator', true)) {
      return;
    }
    this.dotState = color;
    const panel = this.panelManager.getPanel();
    if (!panel) {
      // No-op in sidebar mode: WebviewView has no iconPath property.
      // サイドバーでは何もしない（WebviewView には iconPath プロパティが無い）。
      return;
    }
    panel.iconPath = vscode.Uri.joinPath(
      this.extensionUri,
      'assets',
      DOT_ICON[color],
    );
  }

  /** Clear the tab-dot icon, restoring the default icon. （タブのドットを消し、既定のアイコンに戻す） */
  private clearTabDot(): void {
    if (this.dotState === null) {
      return;
    }
    this.dotState = null;
    const panel = this.panelManager.getPanel();
    if (!panel) {
      return;
    }
    panel.iconPath = vscode.Uri.joinPath(
      this.extensionUri,
      'assets',
      DOT_ICON.default,
    );
  }

  /**
   * Play the user's system alert / notification sound.
   *
   * SECURITY: all arguments to execFile are hardcoded string literals.
   * Never interpolate user-supplied data into these arguments — execFile
   * bypasses the shell but PowerShell still interprets its -c argument.
   *
   * 日本語
   * ユーザーのシステムの通知音を鳴らす。
   *
   * セキュリティ: execFile の引数はすべてハードコードされた文字列リテラルである。
   * ユーザー由来のデータをこれらの引数に埋め込んではならない。execFile はシェルを経由しないが、
   * PowerShell は -c 引数の中身を（コマンドとして）解釈するため。
   * 【補足】OS ごとの再生方法: macOS は afplay、Windows は PowerShell の SystemSounds、Linux は canberra-gtk-play、
   * 失敗したら paplay。いずれも失敗はログに警告を出すだけで処理は止めない。
   */
  private playNotificationSound(): void {
    const onError = (err: Error | null) => {
      if (err) {
        logger.warn(
          '[WebViewProvider] Notification sound failed:',
          err.message,
        );
      }
    };
    if (process.platform === 'darwin') {
      execFile('afplay', ['/System/Library/Sounds/Glass.aiff'], onError);
    } else if (process.platform === 'win32') {
      execFile(
        'powershell',
        ['-c', '[System.Media.SystemSounds]::Asterisk.Play()'],
        onError,
      );
    } else {
      // canberra-gtk-play is the most "native" option; fall back to paplay.
      // canberra-gtk-play が最も「ネイティブ」な手段。失敗したら paplay にフォールバックする。
      execFile('canberra-gtk-play', ['--id=bell'], (err) => {
        if (err) {
          execFile(
            'paplay',
            ['/usr/share/sounds/freedesktop/stereo/complete.oga'],
            (paErr) => {
              if (paErr) {
                logger.warn(
                  '[WebViewProvider] paplay fallback failed:',
                  paErr.message,
                );
              }
            },
          );
        }
      });
    }
  }

  /**
   * Show a VS Code notification with sound and a "Show" button that focuses
   * the Qwen Code panel (or sidebar view) when clicked.
   *
   * 日本語
   * VS Code の通知を音付きで表示する。「Show」ボタンを押すと Qwen Code のパネル（またはサイドバーのビュー）にフォーカスする。
   */
  private notifyUser(message: string): void {
    void vscode.window
      .showInformationMessage(`Qwen Code: ${message}`, 'Show')
      .then((action) => {
        if (action === 'Show') {
          const panel = this.panelManager.getPanel();
          if (panel) {
            panel.reveal();
          } else if (this.isViewHost) {
            // Sidebar view host: focus the view via its command.
            // サイドバーのホスト: コマンド経由でビューにフォーカスする。
            void vscode.commands.executeCommand('qwen-code.focusChat');
          }
        }
      });
    this.playNotificationSound();
  }

  /**
   * Whether the user can currently see the Qwen Code panel.
   * Only true when VS Code is the foreground app AND the panel tab is visible.
   * If either condition is false the user needs a notification.
   *
   * 日本語
   * ユーザーが今 Qwen Code のパネルを見られる状態かどうか。
   * VS Code が前面のアプリで、かつパネルのタブが表示されているときだけ true。
   * どちらかが false なら、ユーザーへの通知が必要。
   * 【補足】サイドバー版ではパネルが無いので常に false になる。
   */
  private isUserWatchingPanel(): boolean {
    const panel = this.panelManager.getPanel();
    const panelVisible = panel?.visible ?? false;
    const windowFocused = vscode.window.state.focused;
    return windowFocused && panelVisible;
  }

  /** Whether the qwen-code.notifications setting is enabled. （設定 qwen-code.notifications が有効かどうか） */
  private isNotificationsEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('qwen-code')
      .get<boolean>('notifications', true);
  }

  /** Called when the agent finishes a turn (authoritative end-of-task event). （エージェントがターンを終えたときに呼ばれる。「タスク完了」を確実に表すイベント） */
  private handleAgentIdle(): void {
    // Read agentStartTime but do NOT reset it here — multi-turn tasks fire
    // onEndTurn multiple times and resetting would lose the true start time.
    // It is reset when the user sends the next message (see onDidReceiveMessage).
    // agentStartTime は読むだけで、ここではリセットしない。複数ターンのタスクでは onEndTurn が何度も発火するため、
    // リセットすると本当の開始時刻が失われる。
    // ユーザーが次のメッセージを送ったときにリセットされる（onDidReceiveMessage を参照）。
    // 【補足】実際のリセット箇所は handleCommonWebviewMessage() の sendMessage / editMessage の分岐。
    const startTime = this.agentStartTime;
    const panel = this.panelManager.getPanel();
    const panelActive = panel?.active ?? false;

    // Show orange dot when the tab is not the active/focused editor.
    // タブがアクティブ（フォーカス中）のエディターでなければ、オレンジのドットを表示する。
    if (!panelActive) {
      this.setTabDot(DotColor.Orange);
    }

    // System notification.
    // システム通知。
    // 【補足】ユーザーがパネルを見ておらず、タスクが 20 秒以上かかり、まだ通知していない場合だけ通知する。
    if (!this.isNotificationsEnabled()) {
      return;
    }

    const userWatching = this.isUserWatchingPanel();
    const taskDurationMs = startTime !== null ? Date.now() - startTime : 0;

    if (
      !userWatching &&
      taskDurationMs >= LONG_TASK_THRESHOLD_MS &&
      !this.idleNotificationSent
    ) {
      this.idleNotificationSent = true;
      this.notifyUser('Waiting for your input.');
    }
  }

  /**
   * Send message to WebView
   *
   * 日本語
   * WebView にメッセージを送る
   * 【補足】送信前に updateAuthStateFromMessage() で認証状態を更新する。送り先はエディタータブのパネル、無ければサイドバーの Webview。
   * Webview が無い場合（`?.`）は何もしない。
   */
  private sendMessageToWebView(message: unknown): void {
    this.updateAuthStateFromMessage(message);
    this.getActiveWebview()?.postMessage(message);
  }

  // 【補足】Webview から届いた画像パスの一覧を、Webview で表示できる URI（asWebviewUri）に変換して返す。
  // ワークスペース外のパスの扱いなどは utils/imageHandler.ts の createImagePathResolver() が担う。
  private handleResolveImagePaths(
    data: unknown,
    targetWebview?: vscode.Webview,
  ): void {
    const webview = targetWebview ?? this.getActiveWebview();
    if (!webview) {
      return;
    }

    const payload = data as
      | { paths?: string[]; requestId?: number }
      | undefined;
    const paths = Array.isArray(payload?.paths) ? (payload?.paths ?? []) : [];

    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    const workspaceRoots = workspaceFolders.map((folder) => folder.uri.fsPath);

    const resolveImagePaths = createImagePathResolver({
      workspaceRoots,
      toWebviewUri: (filePath: string) =>
        webview.asWebviewUri(vscode.Uri.file(filePath)).toString(),
    });

    const resolved = resolveImagePaths(paths);

    webview.postMessage({
      type: 'imagePathsResolved',
      data: { resolved, requestId: payload?.requestId },
    });
  }

  // 【補足】メッセージの送り先となる Webview。エディタータブのパネルを優先し、無ければサイドバーの Webview を返す。
  private getActiveWebview(): vscode.Webview | null {
    return this.panelManager.getPanel()?.webview ?? this.attachedWebview;
  }

  /**
   * Whether there is a pending permission decision awaiting an option.
   *
   * 日本語
   * 選択待ちの権限確認（ツール実行の承認）が保留中かどうか。
   * 【補足】extension.ts の DiffManager 生成時のフックから参照される。
   */
  hasPendingPermission(): boolean {
    return this.webShellPermissionOwners.size > 0;
  }

  /**
   * Tell the web shell that a diff it asked the host to open was closed
   * without a vote, so it can take the edit preview back (#10557).
   *
   * 日本語
   * ホストに開くよう依頼した差分（diff）が、承認/拒否の選択なしに閉じられたことを Web Shell に伝え、
   * 編集のプレビューを Web Shell 側に戻せるようにする（#10557）。
   */
  notifyPermissionDiffClosed(permissionRequestId: string): void {
    if (!this.getActiveWebview()) {
      // A dismissal with no attached webview is the drop point a field report
      // ("closed the tab, row stayed locked") cannot otherwise be triaged
      // from; the open direction logs at this level, so mirror it here (#10557).
      // Webview が接続されていない状態での差分の破棄は、現場からの報告（「タブを閉じたら行がロックされたまま」）を
      // 他の手段では切り分けられない取りこぼし地点である。開く方向はこのログレベルで記録しているので、ここでも同様に記録する（#10557）。
      logger.log(
        '[Extension] Permission diff closed, no active webview to notify',
      );
      return;
    }
    this.sendMessageToWebView({
      type: 'permissionDiffClosed',
      data: { requestId: permissionRequestId },
    });
  }

  /** Get current ACP mode id (if known). （現在の ACP モード ID を返す（分かっていれば）） */
  getCurrentModeId(): ApprovalModeValue | null {
    return this.currentModeId;
  }

  /** True if diffs/permissions should be auto-handled without prompting. （差分や権限確認を、ユーザーに尋ねず自動処理すべきなら true） */
  isAutoMode(): boolean {
    return this.currentModeId === 'auto-edit' || this.currentModeId === 'yolo';
  }

  /** Used by extension to decide if diffs should be suppressed. （差分表示を抑止すべきかを、拡張（extension.ts）が判断するために使う） */
  shouldSuppressDiff(): boolean {
    return this.isAutoMode();
  }

  /**
   * Forward a permission decision from a managed diff to its owning web shell.
   *
   * 日本語
   * 管理下の差分エディターで行われた権限の判断（許可/取り消し）を、その差分を所有する Web Shell に転送する。
   * 【補足】差分エディターのボタン（extension.ts のコマンド）から呼ばれる。'cancel' は Web Shell には 'reject' として送られる。
   */
  respondToPendingPermission(
    choice: 'allow' | 'cancel',
    context?: { fromDiffEditor?: boolean; permissionRequestId?: string },
  ): void {
    // Web-shell approvals are bound to the request id stored on the managed
    // diff. The target web shell validates that exact id again before voting,
    // so an original file or a stale/stacked diff cannot resolve another
    // session's approval.
    // Web Shell の承認は、管理下の差分に保存されたリクエスト ID に結び付いている。送り先の Web Shell は投票の前にその ID を
    // もう一度検証するので、元ファイルや古い/重なった差分から、別のセッションの承認を確定させてしまうことはない。
    // 【補足】webShellPermissionOwners（Webview → 保留中の requestId）から、ID が一致する Webview を探して送る。
    if (!context?.fromDiffEditor || !context.permissionRequestId) {
      return;
    }
    const webview = Array.from(this.webShellPermissionOwners).find(
      ([, requestId]) => requestId === context.permissionRequestId,
    )?.[0];
    if (!webview) {
      return;
    }
    void webview.postMessage({
      type: 'webShellPermissionDecision',
      data: {
        decision: choice === 'allow' ? 'allow' : 'reject',
        requestId: context.permissionRequestId,
      },
    });
  }

  /**
   * Reset agent initialization state
   * Call this when auth cache is cleared to force re-authentication
   *
   * 日本語
   * エージェントの初期化状態をリセットする。
   * 認証キャッシュを消したときに呼び、再認証を強制する。
   */
  resetAgentState(): void {
    logger.log('[WebViewProvider] Resetting agent state');
    this.agentInitialized = false;
    this.authState = null;
    // Disconnect existing connection
    // 既存の接続を切断する
    this.agentManager.disconnect();
  }

  /**
   * Restore an existing WebView panel (called during VSCode restart)
   * This sets up the panel with all event listeners
   *
   * 日本語
   * 既存の WebView パネルを復元する（VS Code の再起動時に呼ばれる）。
   * すべてのイベントリスナーを付けてパネルを設定する。
   * 【補足】extension.ts の registerWebviewPanelSerializer の deserializeWebviewPanel() から呼ばれる。
   * 処理内容は show() の新規パネル作成時とほぼ同じ（パネルは VS Code から渡される）。
   */
  async restorePanel(panel: vscode.WebviewPanel): Promise<void> {
    logger.log('[WebViewProvider] Restoring WebView panel');
    logger.log('[WebViewProvider] Using CLI-managed authentication in restore');
    this.panelManager.setPanel(panel);

    // Ensure restored tab starts from default label and icon
    // 復元したタブが既定のタイトルとアイコンから始まるようにする
    this.dotState = null;
    try {
      panel.title = 'Qwen Code';
      panel.iconPath = vscode.Uri.joinPath(
        this.extensionUri,
        'assets',
        DOT_ICON.default,
      );
    } catch (e) {
      logger.warn(
        '[WebViewProvider] Failed to reset restored panel title/icon:',
        e,
      );
    }

    panel.webview.html = WebViewContent.generate(
      panel.webview,
      this.extensionUri,
    );

    // Handle messages from WebView (restored panel)
    // WebView からのメッセージを処理する（復元したパネル）
    panel.webview.onDidReceiveMessage(
      async (message: { type: string; data?: unknown }) => {
        if (await this.handleCommonWebviewMessage(message, panel.webview)) {
          return;
        }
        if (message.type === 'updatePanelTitle') {
          const title = String(
            (message.data as { title?: unknown } | undefined)?.title ?? '',
          ).trim();
          const panelRef = this.panelManager.getPanel();
          if (panelRef) {
            panelRef.title = title ? truncatePanelTitle(title) : 'Qwen Code';
          }
          return;
        }
        if (this.handleNewChatByContext(message)) {
          return;
        }
        await this.messageHandler.route(message);
      },
      null,
      this.disposables,
    );

    // Clear the tab dot when the user switches to this restored panel.
    // ユーザーがこの復元したパネルに切り替えたら、タブのドットを消す。
    panel.onDidChangeViewState(
      () => {
        if (panel.visible) {
          this.clearTabDot();
        }
      },
      null,
      this.disposables,
    );

    // Register view state change handler
    // ビュー状態の変更ハンドラーを登録する
    this.panelManager.registerViewStateChangeHandler(this.disposables);

    // Register dispose handler
    // 破棄時のハンドラーを登録する
    this.panelManager.registerDisposeHandler(this.disposables);

    // Listen for active editor changes and notify WebView
    // アクティブなエディターの変更を監視し、WebView に通知する
    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        // If switching to a non-text editor (like webview), keep the last state
        // テキスト以外のエディター（Webview など）に切り替えた場合は、直前の状態を保持する
        if (!editor) {
          // Don't update - keep previous state
          // 更新しない（前の状態を保持する）
          return;
        }

        const filePath = editor.document.uri.fsPath || null;
        const fileName = filePath ? getFileName(filePath) : null;

        // Get selection info if there is any selected text
        // 選択中のテキストがあれば、選択範囲の情報を取得する
        let selectionInfo = null;
        if (editor && !editor.selection.isEmpty) {
          const selection = editor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        // Update last known state
        // 最後に確認した状態を更新する（実際には WebView へ送るだけ）

        this.sendMessageToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      },
    );
    this.disposables.push(editorChangeDisposable);

    // Send initial active editor state to WebView
    // 初期状態のアクティブエディター情報を WebView に送る
    const initialEditor = vscode.window.activeTextEditor;
    if (initialEditor) {
      const filePath = initialEditor.document.uri.fsPath || null;
      const fileName = filePath ? getFileName(filePath) : null;

      let selectionInfo = null;
      if (!initialEditor.selection.isEmpty) {
        const selection = initialEditor.selection;
        selectionInfo = {
          startLine: selection.start.line + 1,
          endLine: selection.end.line + 1,
        };
      }

      this.sendMessageToWebView({
        type: 'activeEditorChanged',
        data: { fileName, filePath, selection: selectionInfo },
      });
    }

    // Listen for text selection changes (restore path)
    // テキストの選択範囲の変更を監視する（復元時の経路）
    const selectionChangeDisposableRestore =
      vscode.window.onDidChangeTextEditorSelection((event) => {
        const editor = event.textEditor;
        if (editor === vscode.window.activeTextEditor) {
          const filePath = editor.document.uri.fsPath || null;
          const fileName = filePath ? getFileName(filePath) : null;

          // Get selection info if there is any selected text
          // 選択中のテキストがあれば、選択範囲の情報を取得する
          let selectionInfo = null;
          if (!event.selections[0].isEmpty) {
            const selection = event.selections[0];
            selectionInfo = {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            };
          }

          // Update last known state
          // 最後に確認した状態を更新する（実際には WebView へ送るだけ）

          this.sendMessageToWebView({
            type: 'activeEditorChanged',
            data: { fileName, filePath, selection: selectionInfo },
          });
        }
      });
    this.disposables.push(selectionChangeDisposableRestore);

    // Capture the tab reference on restore
    // 復元時に Tab への参照を取得する
    this.panelManager.captureTab();

    logger.log('[WebViewProvider] Panel restored successfully');

    await this.attemptAuthStateRestoration();
  }

  /**
   * Get the current state for serialization
   * This is used when VSCode restarts to restore the WebView
   *
   * 日本語
   * シリアライズ用に現在の状態を取得する。
   * VS Code の再起動時に WebView を復元するために使われる。
   */
  getState(): {
    conversationId: string | null;
    agentInitialized: boolean;
  } {
    logger.log('[WebViewProvider] Getting state for serialization');
    logger.log(
      '[WebViewProvider] Current conversationId:',
      this.messageHandler.getCurrentConversationId(),
    );
    logger.log(
      '[WebViewProvider] Current agentInitialized:',
      this.agentInitialized,
    );
    const state = {
      conversationId: this.messageHandler.getCurrentConversationId(),
      agentInitialized: this.agentInitialized,
    };
    logger.log('[WebViewProvider] Returning state:', state);
    return state;
  }

  /**
   * Get the current panel
   *
   * 日本語
   * 現在のパネルを取得する
   */
  getPanel(): vscode.WebviewPanel | null {
    return this.panelManager.getPanel();
  }

  /**
   * Restore state after VSCode restart
   *
   * 日本語
   * VS Code の再起動後に状態を復元する
   * 【補足】会話 ID と初期化済みフラグを戻し、認証状態は不明（null）に戻してから HTML を再設定する（Webview を読み込み直す）。
   */
  restoreState(state: {
    conversationId: string | null;
    agentInitialized: boolean;
  }): void {
    logger.log('[WebViewProvider] Restoring state:', state);
    this.messageHandler.setCurrentConversationId(state.conversationId);
    this.agentInitialized = state.agentInitialized;
    this.authState = null;
    logger.log(
      '[WebViewProvider] State restored. agentInitialized:',
      this.agentInitialized,
    );

    // Reload content after restore
    // 復元後にコンテンツを読み込み直す
    const panel = this.panelManager.getPanel();
    if (panel) {
      panel.webview.html = WebViewContent.generate(
        panel.webview,
        this.extensionUri,
      );
    }
  }

  /**
   * Create a new session in the current panel
   * This is called when the user clicks the "New Session" button
   *
   * 日本語
   * 現在のパネルで新しいセッションを作る。
   * ユーザーが「新しいセッション」ボタンを押したときに呼ばれる。
   */
  async createNewSession(): Promise<void> {
    // WebView mode - create new session via agent manager
    // WebView モード: エージェントマネージャー経由で新しいセッションを作る
    try {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      // Create new Qwen session via agent manager
      // エージェントマネージャー経由で新しい Qwen セッションを作る（forceNew: 既存セッションがあっても新規作成）
      await this.agentManager.createNewSession(workingDir, { forceNew: true });
      this.messageHandler.setCurrentConversationId(null);

      // Clear current conversation UI. Publish the fresh ACP session id so
      // the transcript guard drops trailing frames from the abandoned
      // session (which may still be streaming) instead of adopting them
      // into the new conversation.
      // 現在の会話の UI をクリアする。新しい ACP セッション ID を通知することで、会話表示のガードが、
      // 放棄したセッション（まだストリーミング中かもしれない）から遅れて届くフレームを新しい会話に取り込まず破棄できるようにする。
      this.sendMessageToWebView({
        type: 'conversationCleared',
        data: {
          ...(this.agentManager.currentSessionId
            ? { sessionId: this.agentManager.currentSessionId }
            : {}),
        },
      });
    } catch (_error) {
      logger.error('[WebViewProvider] Failed to create new session:', _error);
      vscode.window.showErrorMessage(
        `Failed to create new session: ${getErrorMessage(_error)}`,
      );
    }
  }

  /**
   * Dispose the WebView provider and clean up resources
   *
   * 日本語
   * WebView プロバイダーを破棄し、リソースを解放する。
   * 【補足】ChatProviderRegistry.disposeAll()（拡張の終了時）から呼ばれる。認証フローの中断、デーモンのリスナー解除、
   * パネルの破棄、エージェントの切断、登録済みイベントの解除をまとめて行う。
   */
  dispose(): void {
    this.subscriptionAuth?.abort();
    this.subscriptionRuntime = undefined;
    this.settleSubscriptionRuntime(new Error('Qwen Code view closed.'));
    if (WebViewProvider.lastContextMenuProvider === this) {
      WebViewProvider.lastContextMenuProvider = null;
    }
    for (const handle of this.daemonListenerHandles.splice(0)) {
      handle.dispose();
    }
    this.panelManager.dispose();
    this.agentManager.disconnect();
    this.disposables.forEach((d) => d.dispose());
  }
}
