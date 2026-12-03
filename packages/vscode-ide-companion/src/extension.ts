/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code 拡張機能「Qwen Code Companion」のエントリポイント。
// package.json の "main"（esbuild で dist/extension.cjs にバンドル）として VS Code に読み込まれ、
// 拡張機能の起動時に activate()、終了時に deactivate() が呼ばれる（Java でいう main とシャットダウンフック）。
// activate() で行うこと:
//   1. ログ出力チャネルの作成、更新チェック、読み取り専用ファイルシステムの登録
//   2. チャット UI（Webview）のプロバイダー管理（ChatProviderRegistry）とビュー登録
//   3. 差分表示（DiffManager）と、承認/取り消しなどの各種コマンドの登録（commands/index.ts も参照）
//   4. IDEServer（ide-server.ts）の起動。ターミナルで動く qwen CLI がこのサーバーに接続し、
//      エディターの状態取得や差分表示を依頼する（CLI の「IDE モード」）
//   5. 統合ターミナルで CLI を起動する qwen-code.runQwenCode コマンドの登録
import * as vscode from 'vscode';
import { IDEServer } from './ide-server.js';
import semver from 'semver';
import { DiffContentProvider, DiffManager } from './diff-manager.js';
import { createLogger, logger, resetLoggerSink } from './utils/logger.js';
import {
  detectIdeFromEnv,
  IDE_DEFINITIONS,
  type IdeInfo,
} from '@qwen-code/qwen-code-core';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { WebViewProvider } from './webview/providers/WebViewProvider.js';
import { ChatProviderRegistry } from './webview/providers/ChatProviderRegistry.js';
import { registerChatViewProviders } from './webview/providers/chatViewRegistration.js';
import { registerNewCommands } from './commands/index.js';
import { ReadonlyFileSystemProvider } from './services/readonlyFileSystemProvider.js';
import { isWindows } from './utils/platform.js';

// Keep the dormant daemon IDE adapter on the VSIX bundle path without wiring it
// into the active extension flow yet.
// 休眠中の daemon 用 IDE アダプターを、まだ実際の拡張機能の処理には組み込まずに、VSIX のバンドル対象には含めておく。
// 【補足】export しておくことで esbuild のツリーシェイキング（未使用コードの削除）で消されないようにしている。
export { createSdkDaemonSessionFactory as __daemonIdeSessionFactoryForBundle } from './services/daemonIdeConnection.js';

// 【補足】マーケットプレイス上の拡張機能 ID（publisher.name 形式）。更新チェックとインストールに使う。
// INFO_MESSAGE_SHOWN_KEY は「インストール完了メッセージを表示済みか」を globalState に記録するキー。
// IDE_WORKSPACE_PATH_ENV_VAR は CLI に開いているワークスペースのパス一覧を伝える環境変数名。
// DIFF_SCHEME は差分表示用の仮想ドキュメントの URI スキーム（diff-manager.ts から import される）。
const CLI_IDE_COMPANION_IDENTIFIER = 'qwenlm.qwen-code-vscode-ide-companion';
const INFO_MESSAGE_SHOWN_KEY = 'qwenCodeInfoMessageShown';
const IDE_WORKSPACE_PATH_ENV_VAR = 'QWEN_CODE_IDE_WORKSPACE_PATH';
export const DIFF_SCHEME = 'qwen-diff';

/**
 * IDE environments where the installation greeting is hidden.  In these
 * environments we either are pre-installed and the installation message is
 * confusing or we just want to be quiet.
 *
 * 日本語
 * インストール時の挨拶メッセージを表示しない IDE 環境。これらの環境では拡張機能がプリインストール
 * されていてメッセージが紛らわしいか、単に静かにしておきたい。
 */
const HIDE_INSTALLATION_GREETING_IDES: ReadonlySet<IdeInfo['name']> = new Set([
  IDE_DEFINITIONS.firebasestudio.name,
  IDE_DEFINITIONS.cloudshell.name,
]);

// 【補足】モジュールレベルの変数。activate() で作られ、deactivate() で後片付けに使われる。
let ideServer: IDEServer;
let outputChannel: vscode.OutputChannel;
let chatProviderRegistry: ChatProviderRegistry<WebViewProvider> | null = null;

// 【補足】VS Code Marketplace の公開 API に問い合わせ、より新しいバージョンがあれば通知を出す。
// ユーザーが「Update to latest version」を選ぶとインストールコマンドで更新する。
// 失敗してもログに出すだけで、拡張機能の起動は妨げない。
async function checkForUpdates(
  context: vscode.ExtensionContext,
  log: (message: string) => void,
) {
  try {
    const currentVersion = context.extension.packageJSON.version;

    // Fetch extension details from the VSCode Marketplace.
    // VS Code Marketplace から拡張機能の詳細を取得する。
    const response = await fetch(
      'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json;api-version=7.1-preview.1',
        },
        body: JSON.stringify({
          filters: [
            {
              criteria: [
                {
                  filterType: 7, // Corresponds to ExtensionName （拡張機能名での絞り込みに相当）
                  value: CLI_IDE_COMPANION_IDENTIFIER,
                },
              ],
            },
          ],
          // See: https://learn.microsoft.com/en-us/azure/devops/extend/gallery/apis/hyper-linking?view=azure-devops
          // 946 = IncludeVersions | IncludeFiles | IncludeCategoryAndTags |
          //       IncludeShortDescription | IncludePublisher | IncludeStatistics
          // 946 は取得する情報の種類を表すビットフラグの合計（バージョン一覧・ファイル・カテゴリとタグ・
          // 短い説明・発行者・統計情報を含める）。詳細は上記ドキュメントを参照。
          flags: 946,
        }),
      },
    );

    if (!response.ok) {
      log(
        `Failed to fetch latest version info from marketplace: ${response.statusText}`,
      );
      return;
    }

    const data = await response.json();
    const extension = data?.results?.[0]?.extensions?.[0];
    // The versions are sorted by date, so the first one is the latest.
    // バージョン一覧は日付順に並んでいるので、先頭が最新版。
    // 【補足】`?.` はオプショナルチェーン。途中が null/undefined なら例外にならず undefined を返す。
    const latestVersion = extension?.versions?.[0]?.version;

    if (latestVersion && semver.gt(latestVersion, currentVersion)) {
      const selection = await vscode.window.showInformationMessage(
        `A new version (${latestVersion}) of the Qwen Code Companion extension is available.`,
        'Update to latest version',
      );
      if (selection === 'Update to latest version') {
        // The install command will update the extension if a newer version is found.
        // インストールコマンドは、より新しいバージョンが見つかれば拡張機能を更新する。
        await vscode.commands.executeCommand(
          'workbench.extensions.installExtension',
          CLI_IDE_COMPANION_IDENTIFIER,
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Error checking for extension updates: ${message}`);
  }
}

// 【補足】拡張機能の起動処理。VS Code が package.json の activationEvents に従って呼ぶ。
// context.subscriptions に登録した Disposable は、拡張機能の終了時に VS Code が自動で破棄する。
export async function activate(context: vscode.ExtensionContext) {
  await vscode.commands.executeCommand(
    'setContext',
    'qwen-code.subscriptionEnabled',
    true,
  );
  outputChannel = vscode.window.createOutputChannel('Qwen Code Companion');
  createLogger(outputChannel, redactLogCredentials);
  logger.info('Extension activated');

  // 【補足】await していないのは意図的。ネットワーク待ちで起動を遅らせないよう、裏で実行させる。
  checkForUpdates(context, logger.info);

  // Create and register readonly file system provider
  // The provider registers itself as a singleton in the constructor
  // 読み取り専用ファイルシステムプロバイダーを作成して登録する。
  // このプロバイダーはコンストラクタ内で自身をシングルトンとして登録する。
  const readonlyProvider = new ReadonlyFileSystemProvider();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(
      ReadonlyFileSystemProvider.getScheme(),
      readonlyProvider,
      { isCaseSensitive: true, isReadonly: true },
    ),
    readonlyProvider,
  );
  logger.info('Readonly file system provider registered');

  // 【補足】チャット画面（エディタータブ版・サイドバー版）の WebViewProvider を生成・管理するレジストリ。
  // 渡しているのは新しいプロバイダーを作るファクトリ関数。
  chatProviderRegistry = new ChatProviderRegistry(
    () => new WebViewProvider(context, context.extensionUri),
  );

  const diffContentProvider = new DiffContentProvider();
  const diffManager = new DiffManager(
    logger.info,
    diffContentProvider,
    // Delay when any chat surface has a pending permission drawer
    // いずれかのチャット画面で権限確認ドロワーが保留中なら遅延させる
    // 【補足】diff-manager.ts の注記どおり、このフックは現状 DiffManager 内で呼ばれていない。
    () =>
      chatProviderRegistry
        ?.getPermissionAwareProviders()
        .some((p) => p.hasPendingPermission()) ?? false,
    // Suppress diffs when active mode is auto or yolo in any chat surface
    // いずれかのチャット画面のモードが auto または yolo なら差分を抑止する
    // 【注意: 実装との差異】コメントは「いずれか（any）」だが、実装は every() なので
    // 「対象のプロバイダーすべてが抑止を望むとき」に true になる。
    () => {
      const providers =
        chatProviderRegistry
          ?.getPermissionAwareProviders()
          .filter((p) => typeof p.shouldSuppressDiff === 'function') ?? [];
      if (providers.length === 0) {
        return false;
      }
      return providers.every((p) => p.shouldSuppressDiff());
    },
  );

  // Helper function to create a new WebView provider instance
  // 新しい WebView プロバイダーのインスタンスを作るヘルパー関数
  // 【補足】`!` は非 null アサーション。「ここでは null でない」とコンパイラに伝える（実行時チェックはない）。
  const createWebViewProvider = (): WebViewProvider =>
    chatProviderRegistry!.createEditorProvider();

  const createViewProvider = (): WebViewProvider =>
    chatProviderRegistry!.createViewProvider();

  registerChatViewProviders({
    context,
    createViewProvider,
  });

  // Register WebView panel serializer for persistence across reloads
  // ウィンドウ再読み込み後もチャットタブを復元できるよう、WebView パネルのシリアライザーを登録する
  // 【補足】VS Code は再起動時、前回開いていた 'qwenCode.chat' 型のパネルについて
  // deserializeWebviewPanel() を呼び、Webview 側で保存していた state（会話 ID など）を渡してくれる。
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('qwenCode.chat', {
      async deserializeWebviewPanel(
        webviewPanel: vscode.WebviewPanel,
        state: unknown,
      ) {
        logger.log(
          '[Extension] Deserializing WebView panel with state:',
          state,
        );

        // Create a new provider for the restored panel
        // 復元するパネル用に新しいプロバイダーを作る
        const provider = createWebViewProvider();
        logger.log('[Extension] Provider created for deserialization');

        // Restore state if available BEFORE restoring the panel
        // パネルを復元する「前に」、state があれば復元する
        if (state && typeof state === 'object') {
          logger.log('[Extension] Restoring state:', state);
          provider.restoreState(
            state as {
              conversationId: string | null;
              agentInitialized: boolean;
            },
          );
        } else {
          logger.log('[Extension] No state to restore or invalid state');
        }

        await provider.restorePanel(webviewPanel);
        logger.log('[Extension] Panel restore completed');

        logger.info('WebView panel restored from serialization');
      },
    }),
  );

  // Register newly added commands via commands module
  // 新しく追加されたコマンドを commands モジュール経由で登録する
  registerNewCommands(
    context,
    logger.info,
    diffManager,
    () => chatProviderRegistry?.getEditorProviders() ?? [],
    createWebViewProvider,
    outputChannel,
  );

  // Register copy commands for webview context menu
  // Only send to the first provider with an active webview (the one the user right-clicked)
  // Webview の右クリックメニュー用のコピーコマンドを登録する。
  // アクティブな Webview を持つ最初のプロバイダー（＝ユーザーが右クリックしたもの）にだけ送る。
  // 【補足】sendCopyCommand() は自分が対象なら true を返すので、そこで break する。
  const sendCopyToActive = (action: string) => {
    for (const provider of chatProviderRegistry?.getPermissionAwareProviders() ??
      []) {
      if (provider.sendCopyCommand(action)) {
        break;
      }
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('qwen-code.copyMessage', () =>
      sendCopyToActive('copyMessage'),
    ),
    vscode.commands.registerCommand('qwen-code.copyAllMessages', () =>
      sendCopyToActive('copyAllMessages'),
    ),
    vscode.commands.registerCommand('qwen-code.copyLastReply', () =>
      sendCopyToActive('copyLastReply'),
    ),
  );

  context.subscriptions.push(
    // 【補足】差分の仮想ドキュメントが閉じられたら（ユーザーがタブを閉じた等）、取り消し扱いにする。
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === DIFF_SCHEME) {
        diffManager.cancelDiff(doc.uri);
      }
    }),
    // Closing a permission diff by hand is not a vote. Tell every chat surface
    // so the one holding that request can show the edit again instead of
    // leaving the user to approve or reject something they can no longer look
    // at (#10557).
    // 権限確認用の差分を手で閉じても、それは投票（承認/拒否）ではない。すべてのチャット画面に知らせ、
    // そのリクエストを持つ画面が編集内容を再表示できるようにする。そうしないと、ユーザーはもう見えない
    // ものを承認か拒否するしかなくなる（#10557）。
    diffManager.onDidClosePermissionDiff(({ permissionRequestId }) => {
      try {
        const providers =
          chatProviderRegistry?.getPermissionAwareProviders() ?? [];
        if (providers.length === 0) {
          // The only silent drop on the dismissal chain with nothing below it:
          // no chat surface is listening, so the request's owner never learns
          // the diff is gone. Log it the way the open direction does (#10557).
          // 却下の通知経路の中で、下流に何も無いまま黙って捨てられる唯一の箇所:
          // 聞いているチャット画面が無いので、リクエストの持ち主は差分が消えたことを知らない。
          // 開く方向と同じようにログに残す（#10557）。
          logger.log(
            '[Extension] Permission diff closed, no permission-aware provider to notify',
          );
          return;
        }
        for (const provider of providers) {
          provider.notifyPermissionDiffClosed(permissionRequestId);
        }
      } catch (err) {
        // A disposed or half-torn-down surface must not take down the emitter
        // and with it every other surface's notification, the same way the
        // vote commands above guard their fan-out.
        // 破棄済み・片付け途中の画面がエミッターを道連れにし、他のすべての画面への通知まで
        // 止めてしまってはいけない。下の投票コマンドが一斉送信（fan-out）を守っているのと同じ方法で保護する。
        logger.warn('[Extension] Permission diff close fan-out failed:', err);
      }
    }),
    // 【補足】qwen-diff:// スキームの中身を DiffContentProvider から供給するよう登録する。
    vscode.workspace.registerTextDocumentContentProvider(
      DIFF_SCHEME,
      diffContentProvider,
    ),
    vscode.commands.registerCommand(
      'qwen.diff.accept',
      // 【補足】差分エディター上の「承認」ボタン/コマンド。対象 URI は引数、無ければアクティブなエディター。
      // - 権限リクエストに紐付かない差分（IDE モードの CLI が開いたもの）→ DiffManager.acceptDiff() で CLI に通知
      // - 紐付く差分（チャット画面の権限確認）→ 各チャット画面に 'allow' 応答を送る
      async (uri?: vscode.Uri) => {
        const docUri = uri ?? vscode.window.activeTextEditor?.document.uri;
        const isManagedDiff =
          docUri?.scheme === DIFF_SCHEME && diffManager.hasDiff(docUri);
        const permissionRequestId = isManagedDiff
          ? diffManager.getPermissionRequestId(docUri)
          : undefined;
        if (docUri && isManagedDiff && !permissionRequestId) {
          await diffManager.acceptDiff(docUri);
        }
        // If any chat surface is requesting permission, actively select allow (prefer once)
        // チャット画面が権限を求めていれば、積極的に「許可」を選ぶ（「今回のみ許可」を優先）
        try {
          if (permissionRequestId) {
            for (const provider of chatProviderRegistry?.getPermissionAwareProviders() ??
              []) {
              provider.respondToPendingPermission('allow', {
                fromDiffEditor: true,
                permissionRequestId,
              });
            }
          }
        } catch (err) {
          logger.warn('[Extension] Auto-allow on diff.accept failed:', err);
        }
        logger.log('[Extension] Diff accepted');
      },
    ),
    vscode.commands.registerCommand(
      'qwen.diff.cancel',
      // 【補足】qwen.diff.accept の取り消し版。紐付く差分ならチャット画面に 'cancel' 応答を送る。
      async (uri?: vscode.Uri) => {
        const docUri = uri ?? vscode.window.activeTextEditor?.document.uri;
        const isManagedDiff =
          docUri?.scheme === DIFF_SCHEME && diffManager.hasDiff(docUri);
        const permissionRequestId = isManagedDiff
          ? diffManager.getPermissionRequestId(docUri)
          : undefined;
        if (docUri && isManagedDiff && !permissionRequestId) {
          await diffManager.cancelDiff(docUri);
        }
        // If any chat surface is requesting permission, actively select reject/cancel
        // チャット画面が権限を求めていれば、積極的に「拒否/キャンセル」を選ぶ
        try {
          if (permissionRequestId) {
            for (const provider of chatProviderRegistry?.getPermissionAwareProviders() ??
              []) {
              provider.respondToPendingPermission('cancel', {
                fromDiffEditor: true,
                permissionRequestId,
              });
            }
          }
        } catch (err) {
          logger.warn('[Extension] Auto-reject on diff.cancel failed:', err);
        }
        logger.log('[Extension] Diff cancelled');
      },
    ),
    vscode.commands.registerCommand('qwen.diff.closeAll', async () => {
      try {
        await diffManager.closeAll();
      } catch (err) {
        logger.warn('[Extension] qwen.diff.closeAll failed:', err);
      }
    }),
    vscode.commands.registerCommand('qwen.diff.suppressBriefly', async () => {
      try {
        diffManager.suppressFor(1200);
      } catch (err) {
        logger.warn('[Extension] qwen.diff.suppressBriefly failed:', err);
      }
    }),
  );

  // 【補足】CLI からの接続を受け付ける IDE サーバーを起動する。失敗しても警告ログだけで、
  // チャット UI など他の機能は使えるようにする。
  ideServer = new IDEServer(logger.info, diffManager);
  try {
    await ideServer.start(context);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`Failed to start IDE server: ${message}`);
  }

  const infoMessageEnabled = !HIDE_INSTALLATION_GREETING_IDES.has(
    detectIdeFromEnv().name,
  );

  if (!context.globalState.get(INFO_MESSAGE_SHOWN_KEY) && infoMessageEnabled) {
    void vscode.window.showInformationMessage(
      'Qwen Code Companion extension successfully installed.',
    );
    context.globalState.update(INFO_MESSAGE_SHOWN_KEY, true);
  }

  // 【補足】ワークスペースフォルダーの増減や、ワークスペースの信頼（Workspace Trust）付与のたびに、
  // CLI 向けの環境変数（ワークスペースパスなど）を同期し直す。
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      ideServer.syncEnvVars();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      ideServer.syncEnvVars();
    }),
    vscode.commands.registerCommand(
      'qwen-code.runQwenCode',
      // 【補足】統合ターミナルを開き、拡張機能に同梱した CLI（dist/qwen-cli/cli.js）を起動するコマンド。
      // 1. フォルダーが 1 つならそれを、複数なら選択ダイアログで選ばせる
      // 2. 環境変数 QWEN_CODE_IDE_WORKSPACE_PATH に全ワークスペースのパスを JSON で渡す
      // 3. OS に応じたコマンド文字列を組み立て、ターミナルに送信（sendText）して実行する
      async (
        location?:
          | vscode.TerminalLocation
          | vscode.TerminalEditorLocationOptions,
      ) => {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
          vscode.window.showInformationMessage(
            'No folder open. Please open a folder to run Qwen Code.',
          );
          return;
        }

        let selectedFolder: vscode.WorkspaceFolder | undefined;
        if (workspaceFolders.length === 1) {
          selectedFolder = workspaceFolders[0];
        } else {
          selectedFolder = await vscode.window.showWorkspaceFolderPick({
            placeHolder: 'Select a folder to run Qwen Code in',
          });
        }

        if (selectedFolder) {
          const cliEntry = vscode.Uri.joinPath(
            context.extensionUri,
            'dist',
            'qwen-cli',
            'cli.js',
          ).fsPath;
          const execPath = process.execPath;

          const terminalOptions: vscode.TerminalOptions = {
            name: `Qwen Code (${selectedFolder.name})`,
            cwd: selectedFolder.uri.fsPath,
            env: {
              [IDE_WORKSPACE_PATH_ENV_VAR]: JSON.stringify(
                workspaceFolders.map((folder) => folder.uri.fsPath),
              ),
            },
            location,
          };

          let qwenCmd: string;

          if (isWindows) {
            // On Windows, try multiple strategies to find a Node.js runtime:
            // 1. Check if VSCode ships a standalone node.exe alongside Code.exe
            // 2. Check VSCode's internal Node.js in resources directory
            // 3. Fall back to using Code.exe with ELECTRON_RUN_AS_NODE=1
            // Windows では、Node.js ランタイムを見つけるため複数の方法を試す:
            // 1. VS Code が Code.exe と並べて単体の node.exe を同梱しているか確認する
            // 2. resources ディレクトリにある VS Code 内部の Node.js を確認する
            // 3. ELECTRON_RUN_AS_NODE=1 を付けて Code.exe を使う方法にフォールバックする
            // 【注意: 実装との差異】実際には上記の探索は行っておらず、下の TODO のとおり PATH 上の `node` で
            // 実行しているだけ（execPath も使っていない）。ユーザー環境に Node.js が必要。
            // quoteCmd は cmd.exe 向けに " を "" へエスケープしてダブルクォートで囲む関数。
            const quoteCmd = (s: string) => `"${s.replace(/"/g, '""')}"`;
            const cliQuoted = quoteCmd(cliEntry);
            // TODO: @yiliang114, temporarily run through node, and later hope to decouple from the local node
            // TODO: 一時的に node 経由で実行している。将来はローカルの node への依存をなくしたい。
            qwenCmd = `node ${cliQuoted}`;
            terminalOptions.shellPath = process.env.ComSpec;
          } else {
            // macOS/Linux: All VSCode-like IDEs (VSCode, Cursor, Windsurf, etc.)
            // are Electron-based, so we always need ELECTRON_RUN_AS_NODE=1
            // to run Node.js scripts using the IDE's bundled runtime.
            // macOS/Linux: VS Code 系の IDE（VS Code、Cursor、Windsurf など）はすべて Electron ベースなので、
            // IDE 同梱のランタイムで Node.js スクリプトを動かすには常に ELECTRON_RUN_AS_NODE=1 が必要。
            // 【補足】process.execPath は IDE（Electron）本体の実行ファイル。この環境変数を付けると
            // Electron がブラウザではなく素の Node.js として振る舞うので、ユーザーが Node.js を入れていなくても動く。
            const quotePosix = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
            const baseCmd = `${quotePosix(execPath)} ${quotePosix(cliEntry)}`;
            qwenCmd = `ELECTRON_RUN_AS_NODE=1 ${baseCmd}`;
          }

          const terminal = vscode.window.createTerminal(terminalOptions);
          terminal.show();
          terminal.sendText(qwenCmd);
        }
      },
    ),
    // 【補足】同梱しているサードパーティのライセンス表記（scripts/generate-notices.js で生成）を開く。
    vscode.commands.registerCommand('qwen-code.showNotices', async () => {
      const noticePath = vscode.Uri.joinPath(
        context.extensionUri,
        'NOTICES.txt',
      );
      await vscode.window.showTextDocument(noticePath);
    }),
  );
}

// 【補足】拡張機能の終了処理。IDE サーバーを停止し、チャット画面を破棄する。
// エラーが起きても finally で出力チャネルは必ず閉じる。
export async function deactivate(): Promise<void> {
  logger.info('Extension deactivated');
  try {
    if (ideServer) {
      await ideServer.stop();
    }
    chatProviderRegistry?.disposeAll();
    chatProviderRegistry = null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`Failed to stop IDE server during deactivation: ${message}`);
  } finally {
    if (outputChannel) {
      resetLoggerSink();
      outputChannel.dispose();
    }
  }
}
