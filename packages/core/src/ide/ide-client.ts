/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as dns from 'node:dns';
import * as fs from 'node:fs';
import { isSubpath } from '../utils/paths.js';
import { detectIde, type IdeInfo } from '../ide/detect-ide.js';
import { ideContextStore } from './ideContext.js';
import { Storage } from '../config/storage.js';
import {
  IdeContextNotificationSchema,
  IdeDiffAcceptedNotificationSchema,
  IdeDiffClosedNotificationSchema,
  IdeDiffRejectedNotificationSchema,
} from './types.js';
import { getIdeProcessInfo } from './process-utils.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { IDE_REQUEST_TIMEOUT_MS } from './constants.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { loadUndici } from '../utils/runtimeFetchOptions.js';

// 【補足】このファイルの役割: CLI 側から IDE コンパニオン拡張（packages/vscode-ide-companion）へ接続する
// クライアント IdeClient を実装する。通信は MCP（Model Context Protocol）で、HTTP（Streamable HTTP）または
// stdio トランスポートを使う。主な機能:
//  - 接続先の発見: IDE 拡張が一時ディレクトリに書き出す「接続ロックファイル」（ポート番号・認証トークン・
//    ワークスペースパス）や環境変数から接続情報を得る。
//  - IDE からの通知受信: ide/contextUpdate（開いているファイル等 → ideContextStore へ保存）、
//    ide/diffAccepted / diffRejected / diffClosed（diff 表示へのユーザーの回答）。
//  - IDE への要求: openDiff / closeDiff ツールの呼び出し（ファイル編集の提案を IDE の diff ビューで見せる）。
// 主な呼び出し元: packages/cli/src/ui/commands/ideCommand.ts（/ide enable 等）、packages/cli/src/ui/AppContainer.tsx、
// packages/cli/src/startup/startup-prefetch.ts、core/coreToolScheduler.ts（IDE モードで編集内容を openDiff で確認させる）。
// シングルトン（getInstance()）で使う。

const debugLogger = createDebugLogger('IDE');

// 【補足】diff 表示の結果。判別可能なユニオン型（discriminated union）で、status が 'accepted' なら
// content（ユーザーが手動編集した最終内容を含みうる）を持ち、'rejected' なら content は必ず undefined。
export type DiffUpdateResult =
  | {
      status: 'accepted';
      content?: string;
    }
  | {
      status: 'rejected';
      content: undefined;
    };

export type IDEConnectionState = {
  status: IDEConnectionStatus;
  details?: string; // User-facing （ユーザー向けの説明文）
};

export enum IDEConnectionStatus {
  Connected = 'connected',
  Disconnected = 'disconnected',
  Connecting = 'connecting',
}

// 【補足】以下は接続設定の内部型。
//  - StdioConfig: 拡張を子プロセスとして起動して stdio で MCP 通信する場合のコマンドと引数。
//  - ConnectionConfig: HTTP のポート番号・認証トークン、または stdio 設定。
//  - IdeConnectionConfig: 上記に、IDE が開いているワークスペースパス・IDE 情報・IDE の PID（ppid）を加えたもの
//    （接続ロックファイルの JSON の形）。`&` は交差型（intersection type）で、両方のプロパティを併せ持つ型を作る。
//  - ParsedConnectionLockFile: 読み込んだロックファイル 1 件（ファイル名・フルパス・更新時刻・解析結果）。
//  - LegacyConnectionConfigResult: 旧方式（PID 名のファイル / 環境変数のポート）で得た設定とその出どころ。
type StdioConfig = {
  command: string;
  args: string[];
};

type ConnectionConfig = {
  port?: string;
  authToken?: string;
  stdio?: StdioConfig;
};

type IdeConnectionConfig = ConnectionConfig & {
  workspacePath?: string;
  ideInfo?: IdeInfo;
  ppid?: number;
};

type ParsedConnectionLockFile = {
  file: string;
  fullPath: string;
  mtimeMs: number;
  parsed: IdeConnectionConfig;
};

type LegacyConnectionConfigResult = {
  config: IdeConnectionConfig;
  source: 'pid' | 'env-port';
};

// 【補足】シンボリックリンクを解決した実パスを返す。解決に失敗（パスが存在しない等）したら元のパスを返す。
function getRealPath(path: string): string {
  try {
    return fs.realpathSync(path);
  } catch (_e) {
    return path;
  }
}

/**
 * Manages the connection to and interaction with the IDE server.
 *
 * 日本語
 * IDE サーバー（コンパニオン拡張が立てる MCP サーバー）との接続とやり取りを管理する。
 * 【補足】主なフィールド:
 *  - instancePromise: シングルトンの生成 Promise（同時に複数回 getInstance() されても 1 つだけ作る）。
 *  - client: MCP SDK のクライアント。接続中のみ値を持つ。
 *  - state: 接続状態（Connected / Disconnected / Connecting）とユーザー向け説明。
 *  - workspaceRejectedPorts: ワークスペース不一致で接続を拒否したポート（同じポートへ再試行しないため）。
 *  - diffResponses: ファイルパス → diff 結果を待っている Promise の resolve 関数（IDE からの通知で解決する）。
 *  - statusListeners / trustChangeListeners: 状態変化・ワークスペース信頼変化の購読者。
 */
export class IdeClient {
  private static instancePromise: Promise<IdeClient> | null = null;
  private client: Client | undefined = undefined;
  private state: IDEConnectionState = {
    status: IDEConnectionStatus.Disconnected,
    details:
      'IDE integration is currently disabled. To enable it, run /ide enable.',
  };
  private currentIde: IdeInfo | undefined;
  private ideProcessInfo: { pid: number; command: string } | undefined;
  private connectionConfig: IdeConnectionConfig | undefined;
  private workspaceRejectedPorts = new Set<string>();
  private authToken: string | undefined;
  private diffResponses = new Map<string, (result: DiffUpdateResult) => void>();
  private statusListeners = new Set<(state: IDEConnectionState) => void>();
  private trustChangeListeners = new Set<(isTrusted: boolean) => void>();
  private availableTools: string[] = [];
  /**
   * A mutex to ensure that only one diff view is open in the IDE at a time.
   * This prevents race conditions and UI issues in IDEs like VSCode that
   * can't handle multiple diff views being opened simultaneously.
   *
   * 日本語
   * IDE で同時に開く diff ビューを 1 つに限定するためのミューテックス（相互排他）。
   * 複数の diff ビューを同時に開くとうまく扱えない VS Code のような IDE で、競合状態や UI の不具合を防ぐ。
   * 【補足】JavaScript はシングルスレッドだが、await を挟む非同期処理は交互に進むため、
   * Promise の連鎖で「前の処理が終わるまで待つ」キューを作っている（acquireMutex() 参照）。
   */
  private diffMutex = Promise.resolve();

  // 【補足】private コンストラクタで外部からの new を禁止し、getInstance() 経由でのみ生成させる（シングルトン）。
  private constructor() {}

  // 【補足】シングルトンを非同期に取得する。初回のみ次を行う:
  //  1. VS Code の統合ターミナル内なら、親プロセスを辿って IDE の PID とコマンドを得る（process-utils.ts）。
  //  2. 接続ロックファイルから接続設定を読む。
  //  3. detectIde() で IDE を判定する（未対応環境なら currentIde は undefined）。
  // Promise 自体をキャッシュするので、初期化中に並行して呼ばれても同じ Promise を共有する。
  static getInstance(): Promise<IdeClient> {
    if (!IdeClient.instancePromise) {
      IdeClient.instancePromise = (async () => {
        const client = new IdeClient();
        // The process walk spawns `ps` per ancestor. Only VS Code terminals
        // need it (detectIde and legacy pid-file discovery), so skip it elsewhere.
        // プロセスの探索は祖先ごとに `ps` を起動する。必要なのは VS Code のターミナル内だけ
        // （detectIde と旧方式の PID ファイルによる発見）なので、それ以外では省略する。
        if (process.env['TERM_PROGRAM'] === 'vscode') {
          client.ideProcessInfo = await getIdeProcessInfo();
        }
        client.connectionConfig = await client.getConnectionConfigFromFile();
        client.currentIde = detectIde(
          client.ideProcessInfo ?? { pid: 0, command: '' },
          client.connectionConfig?.ideInfo,
        );
        return client;
      })();
    }
    return IdeClient.instancePromise;
  }

  // 【補足】接続状態・ワークスペース信頼状態の変化を購読/解除する。UI（packages/cli の useIdeTrustListener.ts 等）が使う。
  addStatusChangeListener(listener: (state: IDEConnectionState) => void) {
    this.statusListeners.add(listener);
  }

  removeStatusChangeListener(listener: (state: IDEConnectionState) => void) {
    this.statusListeners.delete(listener);
  }

  addTrustChangeListener(listener: (isTrusted: boolean) => void) {
    this.trustChangeListeners.add(listener);
  }

  removeTrustChangeListener(listener: (isTrusted: boolean) => void) {
    this.trustChangeListeners.delete(listener);
  }

  // 【補足】IDE への接続を試みる。試行順序:
  //  1. 未対応環境（currentIde 無し）なら Disconnected にして終了。
  //  2. ロックファイルを再読み込みし、認証トークンとワークスペースパスを得る（ワークスペースパスが無ければ
  //     環境変数 QWEN_CODE_IDE_WORKSPACE_PATH）。それが現在の cwd を含まなければ（validateWorkspacePath）接続しない。
  //  3. ロックファイルにポートがあれば HTTP 接続 → 失敗時は他のロックファイルのポートを試す（tryFallbackPorts）。
  //     stdio 設定があれば stdio 接続。
  //  4. 環境変数のポート（QWEN_CODE_IDE_SERVER_PORT 等）→ 環境変数の stdio 設定を試す。
  //  5. すべて失敗したら、ワークスペース不一致で拒否したポートがあればその旨を、なければ一般的な失敗を表示する。
  // 成功・失敗は例外ではなく setState() による状態で呼び出し元へ伝える。
  async connect(): Promise<void> {
    if (!this.currentIde) {
      this.setState(
        IDEConnectionStatus.Disconnected,
        `IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks`,
        false,
      );
      return;
    }

    this.setState(IDEConnectionStatus.Connecting);

    this.connectionConfig = await this.getConnectionConfigFromFile();
    if (this.connectionConfig?.authToken) {
      this.authToken = this.connectionConfig.authToken;
    }
    const envWorkspacePath = process.env['QWEN_CODE_IDE_WORKSPACE_PATH'];
    const workspacePath =
      this.connectionConfig?.workspacePath ?? envWorkspacePath;

    const { isValid, error } = IdeClient.validateWorkspacePath(
      workspacePath,
      process.cwd(),
    );

    if (!isValid) {
      this.setState(IDEConnectionStatus.Disconnected, error, true);
      return;
    }

    if (this.connectionConfig) {
      if (this.connectionConfig.port) {
        const connected = await this.establishHttpConnection(
          this.connectionConfig.port,
          workspacePath,
        );
        if (connected) {
          return;
        }
        const fallbackConnected = await this.tryFallbackPorts();
        if (fallbackConnected) {
          return;
        }
      }
      if (this.connectionConfig.stdio) {
        const connected = await this.establishStdioConnection(
          this.connectionConfig.stdio,
          workspacePath,
        );
        if (connected) {
          return;
        }
      }
    }

    const envConnectionWorkspacePath = IdeClient.validateWorkspacePath(
      envWorkspacePath,
      process.cwd(),
    ).isValid
      ? envWorkspacePath
      : undefined;
    const portFromEnv = this.getPortFromEnv();
    if (portFromEnv && !this.workspaceRejectedPorts.has(portFromEnv)) {
      const connected = await this.establishHttpConnection(
        portFromEnv,
        envConnectionWorkspacePath,
      );
      if (connected) {
        return;
      }
    }

    const stdioConfigFromEnv = this.getStdioConfigFromEnv();
    if (stdioConfigFromEnv) {
      const connected = await this.establishStdioConnection(
        stdioConfigFromEnv,
        envConnectionWorkspacePath,
      );
      if (connected) {
        return;
      }
    }

    if (this.workspaceRejectedPorts.size > 0) {
      this.setState(
        IDEConnectionStatus.Disconnected,
        `Found IDE companion extension, but its workspace does not match the current directory. Run Qwen Code from the workspace open in your IDE, or switch the IDE to this project.`,
        true,
      );
      return;
    }

    this.setState(
      IDEConnectionStatus.Disconnected,
      `Failed to connect to IDE companion extension in ${this.currentIde.displayName}. Please ensure the extension is running. To install the extension, run /ide install.`,
      true,
    );
  }

  /**
   * Opens a diff view in the IDE, allowing the user to review and accept or
   * reject changes.
   *
   * This method sends a request to the IDE to display a diff between the
   * current content of a file and the new content provided. It then waits for
   * a notification from the IDE indicating that the user has either accepted
   * (potentially with manual edits) or rejected the diff.
   *
   * A mutex ensures that only one diff view can be open at a time to prevent
   * race conditions.
   *
   * 日本語
   * IDE で diff ビューを開き、ユーザーが変更を確認して承認/却下できるようにする。
   *
   * このメソッドは、ファイルの現在の内容と渡された新しい内容の diff を表示するよう IDE に要求する。
   * その後、ユーザーが diff を承認した（手動編集を含む場合あり）か却下したかを知らせる IDE からの通知を待つ。
   *
   * ミューテックスにより同時に開ける diff ビューは 1 つだけになり、競合状態を防ぐ。
   * 【補足】仕組み: resolve 関数を diffResponses にファイルパスをキーとして登録し、MCP の tools/call で openDiff を呼ぶ。
   * 結果は tools/call の戻り値ではなく、後で届く ide/diffAccepted 等の通知ハンドラ（registerClientHandlers）が
   * resolve を呼ぶことで確定する。tools/call 自体がエラーなら reject する。
   *
   * @param filePath The absolute path to the file to be diffed. （diff 対象ファイルの絶対パス）
   * @param newContent The proposed new content for the file. （ファイルに対して提案する新しい内容）
   * @returns A promise that resolves with a `DiffUpdateResult`, indicating
   *   whether the diff was 'accepted' or 'rejected' and including the final
   *   content if accepted.
   *   （`DiffUpdateResult` に解決される Promise。diff が 'accepted' か 'rejected' かを示し、承認時は最終内容を含む）
   */
  async openDiff(
    filePath: string,
    newContent: string,
  ): Promise<DiffUpdateResult> {
    const release = await this.acquireMutex();

    const promise = new Promise<DiffUpdateResult>((resolve, reject) => {
      if (!this.client) {
        // The promise will be rejected, and the finally block below will release the mutex.
        // Promise は reject され、下の finally でミューテックスが解放される。
        return reject(new Error('IDE client is not connected.'));
      }
      this.diffResponses.set(filePath, resolve);
      this.client
        .request(
          {
            method: 'tools/call',
            params: {
              name: `openDiff`,
              arguments: {
                filePath,
                newContent,
              },
            },
          },
          CallToolResultSchema,
          { timeout: IDE_REQUEST_TIMEOUT_MS },
        )
        .then((parsedResultData) => {
          if (parsedResultData.isError) {
            const textPart = parsedResultData.content.find(
              (part) => part.type === 'text',
            );
            const errorMessage =
              textPart?.text ?? `Tool 'openDiff' reported an error.`;
            debugLogger.debug(
              `Request for openDiff ${filePath} failed with isError:`,
              errorMessage,
            );
            this.diffResponses.delete(filePath);
            reject(new Error(errorMessage));
          }
        })
        .catch((err) => {
          debugLogger.debug(`Request for openDiff ${filePath} failed:`, err);
          this.diffResponses.delete(filePath);
          reject(err);
        });
    });

    // Ensure the mutex is released only after the diff interaction is complete.
    // diff のやり取りが完了してからミューテックスを解放するようにする。
    // 【補足】finally の戻り値は使っていないため、reject 時にこの派生 Promise が未処理拒否になりうるが、
    // 呼び出し元は元の promise を受け取って処理する。
    promise.finally(release);

    return promise;
  }

  /**
   * Acquires a lock to ensure sequential execution of critical sections.
   *
   * This method implements a promise-based mutex. It works by chaining promises.
   * Each call to `acquireMutex` gets the current `diffMutex` promise. It then
   * creates a *new* promise (`newMutex`) that will be resolved when the caller
   * invokes the returned `release` function. The `diffMutex` is immediately
   * updated to this `newMutex`.
   *
   * The method returns a promise that resolves with the `release` function only
   * *after* the *previous* `diffMutex` promise has resolved. This creates a
   * queue where each subsequent operation must wait for the previous one to release
   * the lock.
   *
   * 日本語
   * クリティカルセクションを順番に実行させるためのロックを取得する。
   *
   * Promise ベースのミューテックスで、Promise の連鎖で動作する。`acquireMutex` を呼ぶたびに現在の `diffMutex`
   * を取得し、呼び出し側が返された `release` 関数を呼んだときに解決される「新しい」Promise（`newMutex`）を作る。
   * `diffMutex` はすぐにこの `newMutex` に更新される。
   *
   * このメソッドは、「前の」`diffMutex` が解決された「後で」だけ `release` 関数に解決される Promise を返す。
   * これにより、後続の操作は前の操作がロックを解放するまで待つ、というキューができる。
   * 【補足】例: A が取得 → B が取得（A の newMutex を待つ）→ A が release() → B に release が渡る。
   *
   * @returns A promise that resolves to a function that must be called to
   *   release the lock.
   *   （ロック解放のために必ず呼ぶべき関数に解決される Promise）
   */
  private acquireMutex(): Promise<() => void> {
    let release: () => void;
    const newMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    const oldMutex = this.diffMutex;
    this.diffMutex = newMutex;
    return oldMutex.then(() => release);
  }

  // 【補足】IDE 側の diff ビューを閉じ（MCP ツール closeDiff）、閉じた時点のファイル内容を返す。
  // 拡張は結果を JSON 文字列 {"content": ...} のテキスト part で返すので、それを解析する。
  // 失敗やエラー応答時は例外を投げず undefined を返す（diff を閉じるのはベストエフォート）。
  async closeDiff(
    filePath: string,
    options?: { suppressNotification?: boolean },
  ): Promise<string | undefined> {
    try {
      if (!this.client) {
        return undefined;
      }
      const resultData = await this.client.request(
        {
          method: 'tools/call',
          params: {
            name: `closeDiff`,
            arguments: {
              filePath,
              suppressNotification: options?.suppressNotification,
            },
          },
        },
        CallToolResultSchema,
        { timeout: IDE_REQUEST_TIMEOUT_MS },
      );

      if (!resultData) {
        return undefined;
      }

      if (resultData.isError) {
        const textPart = resultData.content.find(
          (part) => part.type === 'text',
        );
        const errorMessage =
          textPart?.text ?? `Tool 'closeDiff' reported an error.`;
        debugLogger.debug(
          `Request for closeDiff ${filePath} failed with isError:`,
          errorMessage,
        );
        return undefined;
      }

      const textPart = resultData.content.find((part) => part.type === 'text');

      if (textPart?.text) {
        try {
          const parsedJson = JSON.parse(textPart.text);
          if (parsedJson && typeof parsedJson.content === 'string') {
            return parsedJson.content;
          }
          if (parsedJson && parsedJson.content === null) {
            return undefined;
          }
        } catch (_e) {
          debugLogger.debug(
            `Invalid JSON in closeDiff response for ${filePath}:`,
            textPart.text,
          );
        }
      }
    } catch (err) {
      debugLogger.debug(`Request for closeDiff ${filePath} failed:`, err);
    }
    return undefined;
  }

  // Closes the diff. Instead of waiting for a notification,
  // manually resolves the diff resolver as the desired outcome.
  // diff を閉じる。IDE からの通知を待つのではなく、diff の resolver を望む結果で手動で解決する。
  // 【補足】ユーザーが IDE ではなく CLI 側（ターミナルの確認ダイアログ）で承認/却下したときに使う。
  async resolveDiffFromCli(filePath: string, outcome: 'accepted' | 'rejected') {
    const resolver = this.diffResponses.get(filePath);
    const content = await this.closeDiff(filePath, {
      // Suppress notification to avoid race where closing the diff rejects the
      // request.
      // diff を閉じたことで要求が却下扱いになる競合を避けるため、通知を抑制する。
      suppressNotification: true,
    });

    if (resolver) {
      if (outcome === 'accepted') {
        resolver({ status: 'accepted', content });
      } else {
        resolver({ status: 'rejected', content: undefined });
      }
      this.diffResponses.delete(filePath);
    }
  }

  // 【補足】IDE との接続を切る。開いている diff をすべて閉じ、状態を Disconnected にして MCP クライアントを閉じる。
  // setState(Disconnected) の中で ideContextStore もクリアされる。
  async disconnect() {
    if (this.state.status === IDEConnectionStatus.Disconnected) {
      return;
    }
    for (const filePath of this.diffResponses.keys()) {
      await this.closeDiff(filePath);
    }
    this.diffResponses.clear();
    this.setState(
      IDEConnectionStatus.Disconnected,
      'IDE integration disabled. To enable it again, run /ide enable.',
    );
    this.client?.close();
  }

  getCurrentIde(): IdeInfo | undefined {
    return this.currentIde;
  }

  getConnectionStatus(): IDEConnectionState {
    return this.state;
  }

  getDetectedIdeDisplayName(): string | undefined {
    return this.currentIde?.displayName;
  }

  // 【補足】IDE で diff 表示が使えるか。接続済みで、かつ IDE が openDiff / closeDiff の両ツールを公開している場合のみ true。
  isDiffingEnabled(): boolean {
    return (
      !!this.client &&
      this.state.status === IDEConnectionStatus.Connected &&
      this.availableTools.includes('openDiff') &&
      this.availableTools.includes('closeDiff')
    );
  }

  // 【補足】MCP の tools/list で IDE が提供するツール名一覧を取得し、availableTools に保存する。
  // 接続確立時（tryHttpConnect / establishStdioConnection）に呼ばれる。
  private async discoverTools(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      debugLogger.debug('Discovering tools from IDE...');
      const response = await this.client.request(
        { method: 'tools/list', params: {} },
        ListToolsResultSchema,
      );

      this.availableTools = response.tools.map((tool) => tool.name);

      if (this.availableTools.length > 0) {
        debugLogger.debug(
          `Discovered ${this.availableTools.length} tools from IDE: ${this.availableTools.join(', ')}`,
        );
      } else {
        debugLogger.debug(
          'IDE supports tool discovery, but no tools are available.',
        );
      }
    } catch (error) {
      // "Method not found" is expected for IDEs that don't support tool discovery.
      // ツール発見に対応していない IDE では "Method not found" になるのが想定どおり。
      if (
        error instanceof Error &&
        !error.message?.includes('Method not found')
      ) {
        debugLogger.error(`Error discovering tools from IDE: ${error.message}`);
      } else {
        debugLogger.debug('IDE does not support tool discovery.');
      }
      this.availableTools = [];
    }
  }

  // 【補足】接続状態を更新し、購読者へ通知する。logToConsole が true なら詳細をエラーログに、false ならデバッグログに出す。
  // Disconnected になったら IDE コンテキストをクリアする（古いファイル情報を LLM に送らないため）。
  private setState(
    status: IDEConnectionStatus,
    details?: string,
    logToConsole = false,
  ) {
    const isAlreadyDisconnected =
      this.state.status === IDEConnectionStatus.Disconnected &&
      status === IDEConnectionStatus.Disconnected;

    // Only update details & log to console if the state wasn't already
    // disconnected, so that the first detail message is preserved.
    // 既に切断状態だった場合は詳細の更新もログ出力もしない。最初の詳細メッセージ（根本原因）を残すため。
    if (!isAlreadyDisconnected) {
      this.state = { status, details };
      for (const listener of this.statusListeners) {
        listener(this.state);
      }
      if (details) {
        if (logToConsole) {
          debugLogger.error(details);
        } else {
          // We only want to log disconnect messages to debug
          // if they are not already being logged to the console.
          // コンソールに出していない場合に限り、切断メッセージをデバッグログに出す。
          debugLogger.debug(details);
        }
      }
    }

    if (status === IDEConnectionStatus.Disconnected) {
      ideContextStore.clear();
    }
  }

  // 【補足】IDE のワークスペースパスと CLI の cwd が整合するかを検証する（static: インスタンス不要）。
  //  - undefined: 接続情報が無い（拡張が動いていない）→ 無効
  //  - 空文字: IDE でフォルダを開いていない → 無効
  //  - それ以外: 複数ワークスペースを解析し、いずれかのルート配下に cwd（実パス）があれば有効
  // 別プロジェクトを開いている IDE に誤って接続し、その IDE のファイル情報を使ってしまうのを防ぐ。
  static validateWorkspacePath(
    ideWorkspacePath: string | undefined,
    cwd: string,
  ): { isValid: boolean; error?: string } {
    if (ideWorkspacePath === undefined) {
      return {
        isValid: false,
        error: `Failed to connect to IDE companion extension. Please ensure the extension is running. To install the extension, run /ide install.`,
      };
    }

    if (ideWorkspacePath === '') {
      return {
        isValid: false,
        error: `To use this feature, please open a workspace folder in your IDE and try again.`,
      };
    }

    const ideWorkspacePaths = IdeClient.parseWorkspacePathEnv(ideWorkspacePath);
    const realCwd = getRealPath(cwd);
    const isWithinWorkspace = ideWorkspacePaths.some((workspacePath) => {
      const idePath = getRealPath(workspacePath);
      return isSubpath(idePath, realCwd);
    });

    if (!isWithinWorkspace) {
      return {
        isValid: false,
        error: `Directory mismatch. Qwen Code is running in a different location than the open workspace in the IDE. Please run the CLI from one of the following directories: ${ideWorkspacePaths.join(
          ', ',
        )}`,
      };
    }
    return { isValid: true };
  }

  // 【補足】ワークスペースパス文字列を配列に分解する。新形式は JSON 配列（'[' で始まる）、旧形式は
  // OS のパス区切り文字（Unix は ':'、Windows は ';'。path.delimiter）で連結した文字列。
  // 空文字や相対パスは除外する。
  private static parseWorkspacePathEnv(value: string): string[] {
    if (value.trimStart().startsWith('[')) {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (
          Array.isArray(parsed) &&
          parsed.every((item) => typeof item === 'string')
        ) {
          return parsed.filter(
            (item) => item.length > 0 && path.isAbsolute(item),
          );
        }
      } catch {
        // Fall through to the legacy delimiter parser below.
        // 下の旧形式（区切り文字）の解析へフォールスルーする。
      }
    }
    return value
      .split(path.delimiter)
      .filter((item) => item.length > 0 && path.isAbsolute(item));
  }

  // 【補足】接続設定が現在のワークスペースに合うか。workspacePath が無い設定（旧拡張など）は合うものとみなす。
  private static matchesCurrentWorkspace(
    config: IdeConnectionConfig,
    cwd: string,
  ): boolean {
    return (
      config.workspacePath === undefined ||
      IdeClient.validateWorkspacePath(config.workspacePath, cwd).isValid
    );
  }

  // 【補足】環境変数 QWEN_CODE_IDE_SERVER_PORT（拡張が統合ターミナルに注入する）からポートを得る。
  // 数字のみかつ 1〜65535 の範囲でなければ undefined。
  private getPortFromEnv(): string | undefined {
    const port = process.env['QWEN_CODE_IDE_SERVER_PORT'];
    if (!port || !/^\d+$/.test(port)) {
      return undefined;
    }

    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      return undefined;
    }

    return port;
  }

  // 【補足】環境変数から stdio 接続設定を得る。コマンドは QWEN_CODE_IDE_SERVER_STDIO_COMMAND、
  // 引数は QWEN_CODE_IDE_SERVER_STDIO_ARGS（JSON 配列文字列）。引数の解析に失敗したらエラーログを出し、引数なしで続行する。
  private getStdioConfigFromEnv(): StdioConfig | undefined {
    const command = process.env['QWEN_CODE_IDE_SERVER_STDIO_COMMAND'];
    if (!command) {
      return undefined;
    }

    const argsStr = process.env['QWEN_CODE_IDE_SERVER_STDIO_ARGS'];
    let args: string[] = [];
    if (argsStr) {
      try {
        const parsedArgs = JSON.parse(argsStr);
        if (Array.isArray(parsedArgs)) {
          args = parsedArgs;
        } else {
          debugLogger.error(
            'QWEN_CODE_IDE_SERVER_STDIO_ARGS must be a JSON array string.',
          );
        }
      } catch (e) {
        debugLogger.error(
          'Failed to parse QWEN_CODE_IDE_SERVER_STDIO_ARGS:',
          e,
        );
      }
    }

    return { command, args };
  }

  // 【補足】接続設定ファイル（ロックファイル）を探して読む。探索順:
  //  1. 環境変数のポートがあれば、グローバル IDE ディレクトリ（Storage.getGlobalIdeDir()）の `<port>.lock` を読む。
  //  2. 旧方式（拡張 v0.5.1 未満）: OS の一時ディレクトリの `qwen-code-ide-server-<pid|port>.json`。
  //  3. IDE ディレクトリ内の全ロックファイル（新しい順）から、ワークスペースが cwd を含む最初のものを採用する。
  // ワークスペースが合わなかったファイルのポートは workspaceRejectedPorts に記録し、後で
  // 「拡張は見つかったがワークスペースが違う」というエラー表示や、フォールバック時の除外に使う。
  private async getConnectionConfigFromFile(): Promise<
    IdeConnectionConfig | undefined
  > {
    this.workspaceRejectedPorts.clear();
    const portFromEnv = this.getPortFromEnv();
    const cwd = process.cwd();

    if (portFromEnv) {
      try {
        const ideDir = Storage.getGlobalIdeDir();
        const lockFile = path.join(ideDir, `${portFromEnv}.lock`);
        const lockFileContents = await fs.promises.readFile(lockFile, 'utf8');
        const config = JSON.parse(lockFileContents) as IdeConnectionConfig;
        if (IdeClient.matchesCurrentWorkspace(config, cwd)) {
          return config;
        }
        this.workspaceRejectedPorts.add(config.port ?? portFromEnv);
        debugLogger.debug(
          `Ignoring IDE env lock file: workspace "${config.workspacePath}" does not match cwd "${cwd}".`,
        );
      } catch (_) {
        // Fall through to legacy discovery.
        // 旧方式の発見処理へフォールスルーする。
      }
    }

    // Legacy discovery for VSCode extension < v0.5.1.
    // VS Code 拡張 v0.5.1 未満向けの旧方式の発見処理。
    const legacyResult = await this.getLegacyConnectionConfig(portFromEnv);
    if (legacyResult) {
      const legacyConfig = legacyResult.config;
      if (IdeClient.matchesCurrentWorkspace(legacyConfig, cwd)) {
        return legacyConfig;
      }
      if (legacyConfig.port) {
        this.workspaceRejectedPorts.add(legacyConfig.port);
      }
      if (legacyResult.source === 'env-port' && portFromEnv) {
        this.workspaceRejectedPorts.add(portFromEnv);
      }
      debugLogger.debug(
        `Ignoring legacy IDE connection config: workspace "${legacyConfig.workspacePath}" does not match cwd "${cwd}".`,
      );
    }

    const ideDir = Storage.getGlobalIdeDir();
    const configs = await this.getAllConnectionConfigs(ideDir);
    for (const config of configs) {
      if (config.workspacePath === undefined) {
        continue;
      }
      if (IdeClient.validateWorkspacePath(config.workspacePath, cwd).isValid) {
        return config;
      }
      if (config.port) {
        this.workspaceRejectedPorts.add(config.port);
      }
    }
    return undefined;
  }

  // Legacy connection files were written in the global temp directory.
  // 旧方式の接続ファイルは、グローバルな一時ディレクトリ（os.tmpdir()）に書かれていた。
  // 【補足】まず IDE の PID 名のファイル、次に環境変数のポート名のファイルを試す。source で出どころを返す。
  private async getLegacyConnectionConfig(
    portFromEnv?: string,
  ): Promise<LegacyConnectionConfigResult | undefined> {
    if (this.ideProcessInfo) {
      try {
        const portFile = path.join(
          os.tmpdir(),
          `qwen-code-ide-server-${this.ideProcessInfo.pid}.json`,
        );
        const portFileContents = await fs.promises.readFile(portFile, 'utf8');
        return {
          config: JSON.parse(portFileContents) as IdeConnectionConfig,
          source: 'pid',
        };
      } catch (_) {
        // For older/newer extension versions, the file name matches the pattern
        // /^qwen-code-ide-server-${pid}-\d+\.json$/. If multiple IDE
        // windows are open, multiple files matching the pattern are expected to
        // exist.
        // 拡張の古い/新しいバージョンでは、ファイル名がパターン /^qwen-code-ide-server-${pid}-\d+\.json$/ に一致する。
        // IDE のウィンドウが複数開いていれば、パターンに一致するファイルも複数存在するはず。
        // 【補足】ここではそのパターンの探索は行わず、例外を握りつぶして次の方法へ進むだけ。
      }
    }

    if (portFromEnv) {
      try {
        const portFile = path.join(
          os.tmpdir(),
          `qwen-code-ide-server-${portFromEnv}.json`,
        );
        const portFileContents = await fs.promises.readFile(portFile, 'utf8');
        return {
          config: JSON.parse(portFileContents) as IdeConnectionConfig,
          source: 'env-port',
        };
      } catch (_) {
        // Ignore and fall through.
        // 無視してフォールスルーする。
      }
    }

    return undefined;
  }

  // 【補足】IDE ディレクトリ内の `<数字>.lock` 形式のロックファイルをすべて読み込み、有効なものを新しい順に返す。
  // 手順: (1) ディレクトリ一覧を取得 → (2) 各ファイルを並行に stat/読み込み/JSON 解析（Promise.all）→
  // (3) 古い（stale）ロックファイルを検出して削除 → (4) 残りを更新時刻の降順に並べる。
  // protected なのはテストでサブクラスから差し替えられるようにするため【推測】。
  protected async getAllConnectionConfigs(
    ideDir: string,
  ): Promise<IdeConnectionConfig[]> {
    const fileRegex = /^\d+\.lock$/;
    let lockFiles: string[];
    try {
      lockFiles = (await fs.promises.readdir(ideDir))
        .map((file) => file.toString())
        .filter((file) => fileRegex.test(file));
    } catch (e) {
      // Silently return empty when the directory simply doesn't exist
      // (common in CLI-only setups without an IDE companion extension).
      // ディレクトリが単に存在しないだけなら、何も言わずに空配列を返す
      // （IDE コンパニオン拡張を使わない CLI 単体の環境ではよくある）。
      if (
        e instanceof Error &&
        (e as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return [];
      }
      debugLogger.debug('Failed to read IDE connection directory:', e);
      return [];
    }

    const fileContents = await Promise.all(
      lockFiles.map(async (file) => {
        const fullPath = path.join(ideDir, file);
        try {
          const stat = await fs.promises.stat(fullPath);
          const content = await fs.promises.readFile(fullPath, 'utf8');
          try {
            return {
              file,
              fullPath,
              mtimeMs: stat.mtimeMs,
              parsed: JSON.parse(content) as IdeConnectionConfig,
            };
          } catch (error) {
            debugLogger.debug('Failed to parse JSON from lock file: ', error);
            return undefined;
          }
        } catch (error) {
          debugLogger.debug('Failed to read/stat IDE lock file:', error);
          return undefined;
        }
      }),
    );

    // 【補足】`(x): x is T =>` は型ガード付きのアロー関数。filter 後の配列から undefined を型レベルでも除ける。
    const parsedLockFiles = fileContents.filter(
      (lockFile): lockFile is ParsedConnectionLockFile =>
        lockFile !== undefined,
    );
    const activeLockFiles = await Promise.all(
      parsedLockFiles.map(async (lockFile) => ({
        lockFile,
        isStale: await this.cleanupStaleLockFile(lockFile),
      })),
    );

    const staleCount = activeLockFiles.filter(({ isStale }) => isStale).length;
    if (staleCount > 0) {
      debugLogger.debug(
        `[cleanupStaleLockFiles] Cleaned up ${staleCount} stale lock file(s)`,
      );
    }

    return activeLockFiles
      .filter(({ isStale }) => !isStale)
      .map(({ lockFile }) => lockFile)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map(({ parsed }) => parsed);
  }

  // 【補足】ロックファイルが古い（書いた IDE がもう存在しない）かを判定し、古ければ削除して true を返す。
  //  - ppid（IDE の PID）があれば process.kill(pid, 0) で生存確認する。シグナル 0 は実際には何も送らず、
  //    プロセスが存在しなければ例外になる、という存在確認の定石。
  //  - ppid が無く workspacePath があれば、そのディレクトリが存在するかで判定する。
  //  - どちらも無い、または判定中にエラーが起きたら古くないものとして残す（安全側）。
  // 引数は分割代入（destructuring）で必要なプロパティだけを受け取っている。
  private async cleanupStaleLockFile({
    file,
    fullPath,
    parsed,
  }: ParsedConnectionLockFile): Promise<boolean> {
    try {
      if (parsed.ppid) {
        try {
          process.kill(parsed.ppid, 0);
          return false;
        } catch {
          debugLogger.debug(
            `[cleanupStaleLockFiles] Removing lock file "${file}" - ppid ${parsed.ppid} no longer exists`,
          );
          await fs.promises.unlink(fullPath);
          return true;
        }
      }

      if (parsed.workspacePath) {
        if (fs.existsSync(parsed.workspacePath)) {
          return false;
        }

        debugLogger.debug(
          `[cleanupStaleLockFiles] Removing lock file "${file}" - workspace doesn't exist`,
        );
        await fs.promises.unlink(fullPath);
        return true;
      }

      return false;
    } catch (error) {
      debugLogger.debug(
        `[cleanupStaleLockFiles] Error checking lock file "${file}":`,
        error,
      );
      return false;
    }
  }

  // 【補足】ロックファイルのポートへの接続が失敗したとき、他のロックファイルのポートを順に試す。
  // ワークスペースが一致する設定を優先し、次に workspacePath を持たない旧形式の設定を試す。
  // ワークスペースが一致しない設定は試さない。成功したら connectionConfig をその設定に置き換える。
  private async tryFallbackPorts(): Promise<boolean> {
    const cwd = process.cwd();
    const currentPort = this.connectionConfig?.port;
    const configs = await this.getAllConnectionConfigs(
      Storage.getGlobalIdeDir(),
    );
    const workspaceMatches: IdeConnectionConfig[] = [];
    const otherConfigs: IdeConnectionConfig[] = [];

    for (const config of configs) {
      if (!config.port || config.port === currentPort) {
        continue;
      }

      if (config.workspacePath === undefined) {
        // Fallback keeps old extension locks usable after a stale primary port fails.
        // 主のポートが古くて失敗した後でも、旧拡張のロックファイルを使えるようにするためのフォールバック。
        otherConfigs.push(config);
      } else if (
        IdeClient.validateWorkspacePath(config.workspacePath, cwd).isValid
      ) {
        workspaceMatches.push(config);
      }
    }

    for (const config of [...workspaceMatches, ...otherConfigs]) {
      const port = config.port;
      if (!port) {
        continue;
      }
      if (config.authToken) {
        this.authToken = config.authToken;
      }
      const connected = await this.establishHttpConnection(
        port,
        config.workspacePath,
      );
      if (connected) {
        this.connectionConfig = config;
        return true;
      }
    }

    return false;
  }

  // 【補足】MCP の HTTP トランスポートに渡す fetch 関数を作る。ユーザーが HTTP_PROXY 等を設定していても、
  // IDE サーバー（ローカルホスト等）への通信はプロキシを経由させない（NO_PROXY に IDE ホストを追加）。
  // undici（Node.js の HTTP クライアント実装）の EnvHttpProxyAgent を dispatcher として指定して fetch する。
  private createProxyAwareFetch(ideHost: string) {
    // Ignore proxy for IDE server host to allow connecting to the ide mcp
    // server even when HTTP_PROXY is set
    // HTTP_PROXY が設定されていても IDE の MCP サーバーへ接続できるよう、IDE サーバーのホストではプロキシを無視する
    const existingNoProxy = process.env['NO_PROXY'] || '';
    const noProxyHosts = [existingNoProxy, ideHost];
    // undici loads behind a dynamic import to keep it out of the eager
    // startup closure (issue #7264); the agent is built once on first use.
    // 起動時に即座に読み込まれるモジュール群から undici を外すため、動的 import の背後で読み込む（issue #7264）。
    // エージェントは最初に使うときに一度だけ作られる。
    const undiciReady = loadUndici().then(
      ({ EnvHttpProxyAgent, fetch: undiciFetch }) => ({
        agent: new EnvHttpProxyAgent({
          noProxy: noProxyHosts.filter(Boolean).join(','),
        }),
        undiciFetch,
      }),
    );
    // Swallow an early rejection so it cannot become an unhandledRejection
    // before the first fetch call awaits (and surfaces) it.
    // 最初の fetch 呼び出しが await して（エラーとして表面化させる）前に、早期の reject が
    // unhandledRejection（未処理の Promise 拒否）にならないよう握りつぶしておく。
    // 【補足】元の undiciReady 自体は変わらないので、後で await すれば同じエラーが改めて投げられる。
    undiciReady.catch(() => {});
    return async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const { agent, undiciFetch } = await undiciReady;
      const fetchOptions: RequestInit & { dispatcher?: unknown } = {
        ...init,
        dispatcher: agent,
      };
      const options = fetchOptions as unknown as import('undici').RequestInit;
      const response = await undiciFetch(url, options);
      // Convert undici Headers to standard Headers for compatibility
      // 互換性のため、undici の Headers を標準の Headers に変換する
      // 【注意: 実装との差異】作成した standardHeaders は実際には使われておらず、Response にはヘッダーの
      // エントリ配列（[...response.headers.entries()]）を直接渡している。
      const standardHeaders = new Headers();
      for (const [key, value] of response.headers.entries()) {
        standardHeaders.set(key, value);
      }

      return new Response(response.body as ReadableStream<unknown> | null, {
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers.entries()],
      });
    };
  }

  // 【補足】MCP クライアントに通知ハンドラとエラー/クローズ時のコールバックを登録する。
  //  - ide/contextUpdate: ideContextStore に保存し、信頼状態が含まれていれば trustChangeListeners に通知する。
  //    workspaceRoots は IDE ワークスペースの実パス一覧（ideContext.ts の信頼判定で使う）。
  //  - onerror / onclose: 接続が失われたら Disconnected にしてユーザーに再接続方法を示す。
  //  - ide/diffAccepted / diffRejected / diffClosed: openDiff() で登録した resolver を呼んで結果を確定させる。
  // setNotificationHandler は同じスキーマ（メソッド）に再登録すると上書きされるので、複数回呼んでも二重登録にならない。
  private registerClientHandlers(workspacePath: string | undefined) {
    if (!this.client) {
      return;
    }

    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    const workspaceRoots =
      workspacePath === undefined
        ? undefined
        : IdeClient.parseWorkspacePathEnv(workspacePath).flatMap((root) => {
            try {
              return [realpath(root)];
            } catch {
              return [];
            }
          });
    this.client.setNotificationHandler(
      IdeContextNotificationSchema,
      (notification) => {
        ideContextStore.set(notification.params, workspaceRoots);
        const isTrusted = notification.params.workspaceState?.isTrusted;
        if (isTrusted !== undefined) {
          for (const listener of this.trustChangeListeners) {
            listener(isTrusted);
          }
        }
      },
    );
    this.client.onerror = (_error) => {
      // 【補足】Error 以外の場合は文字列 '_error' そのものになる（テンプレートリテラル内に ${} が無いため）。
      const errorMessage = _error instanceof Error ? _error.message : `_error`;
      this.setState(
        IDEConnectionStatus.Disconnected,
        `IDE connection error. The connection was lost unexpectedly. Please try reconnecting by running /ide enable\n${errorMessage}`,
        true,
      );
    };
    this.client.onclose = () => {
      this.setState(
        IDEConnectionStatus.Disconnected,
        `IDE connection closed. To reconnect, run /ide enable.`,
        true,
      );
    };
    this.client.setNotificationHandler(
      IdeDiffAcceptedNotificationSchema,
      (notification) => {
        const { filePath, content } = notification.params;
        const resolver = this.diffResponses.get(filePath);
        if (resolver) {
          resolver({ status: 'accepted', content });
          this.diffResponses.delete(filePath);
        } else {
          debugLogger.debug(`No resolver found for ${filePath}`);
        }
      },
    );

    this.client.setNotificationHandler(
      IdeDiffRejectedNotificationSchema,
      (notification) => {
        const { filePath } = notification.params;
        const resolver = this.diffResponses.get(filePath);
        if (resolver) {
          resolver({ status: 'rejected', content: undefined });
          this.diffResponses.delete(filePath);
        } else {
          debugLogger.debug(`No resolver found for ${filePath}`);
        }
      },
    );

    // For backwards compatibility. Newer extension versions will only send
    // IdeDiffRejectedNotificationSchema.
    // 後方互換のため。新しいバージョンの拡張は IdeDiffRejectedNotificationSchema のみを送る。
    // 【補足】ide/diffClosed は却下（rejected）として扱う。
    this.client.setNotificationHandler(
      IdeDiffClosedNotificationSchema,
      (notification) => {
        const { filePath } = notification.params;
        const resolver = this.diffResponses.get(filePath);
        if (resolver) {
          resolver({ status: 'rejected', content: undefined });
          this.diffResponses.delete(filePath);
        } else {
          debugLogger.debug(`No resolver found for ${filePath}`);
        }
      },
    );
  }

  // 【補足】HTTP（Streamable HTTP）で IDE の MCP サーバーへ接続する。まず 127.0.0.1、
  // コンテナ内で失敗した場合は host.docker.internal を試す。
  private async establishHttpConnection(
    port: string,
    workspacePath: string | undefined,
  ): Promise<boolean> {
    // Always try localhost first. This covers the most common scenarios:
    // non-container environments, and code-server where the extension runs
    // inside the same container as the CLI.
    // 常にまず localhost を試す。これで最も一般的なケースをカバーできる:
    // コンテナ外の環境と、拡張が CLI と同じコンテナ内で動く code-server。
    const connected = await this.tryHttpConnect(
      port,
      LOCAL_HOST,
      workspacePath,
    );
    if (connected) {
      return true;
    }

    // If localhost failed and we are inside a container, the IDE server may
    // be running on the host machine (e.g. VS Code Dev Containers). Try
    // host.docker.internal as a fallback when it is DNS-resolvable.
    // localhost で失敗し、かつコンテナ内にいる場合、IDE サーバーはホストマシン上で動いている可能性がある
    // （例: VS Code Dev Containers）。host.docker.internal が DNS 解決できればフォールバックとして試す。
    const ideHost = await getIdeServerHost();
    if (ideHost === CONTAINER_HOST) {
      debugLogger.debug(
        `Connection to ${LOCAL_HOST}:${port} failed, retrying with ${CONTAINER_HOST}`,
      );
      return this.tryHttpConnect(port, CONTAINER_HOST, workspacePath);
    }

    return false;
  }

  // 【補足】指定ホスト・ポートへの HTTP 接続を 1 回試す。
  // 手順: MCP Client を作成 → http://host:port/mcp 向けトランスポートを作成（認証トークンを Bearer ヘッダーに付与）→
  // ハンドラ登録 → connect → ハンドラ再登録 → ツール発見 → Connected。失敗時はトランスポートを閉じて false。
  // 【推測】connect 前後で registerClientHandlers を 2 回呼ぶのは、接続処理中に届く通知も取りこぼさないため。
  private async tryHttpConnect(
    port: string,
    host: string,
    workspacePath: string | undefined,
  ): Promise<boolean> {
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      debugLogger.debug(
        `Attempting to connect to IDE via HTTP at ${host}:${port}`,
      );
      this.client = new Client({
        name: 'streamable-http-client',
        // TODO(#3487): use the CLI version here.
        // TODO(#3487): ここでは CLI のバージョンを使う。
        version: '1.0.0',
      });

      transport = new StreamableHTTPClientTransport(
        new URL(`http://${host}:${port}/mcp`),
        {
          fetch: this.createProxyAwareFetch(host),
          requestInit: {
            headers: this.authToken
              ? { Authorization: `Bearer ${this.authToken}` }
              : {},
          },
        },
      );

      this.registerClientHandlers(workspacePath);

      await this.client.connect(transport);
      this.registerClientHandlers(workspacePath);
      await this.discoverTools();
      this.setState(IDEConnectionStatus.Connected);
      return true;
    } catch (error) {
      debugLogger.debug(`HTTP connection to ${host}:${port} failed:`, error);
      if (transport) {
        try {
          await transport.close();
        } catch (closeError) {
          debugLogger.debug('Failed to close transport:', closeError);
        }
      }
      return false;
    }
  }

  // 【補足】stdio で IDE の MCP サーバーへ接続する。指定コマンドを子プロセスとして起動し、
  // その標準入出力で MCP の JSON-RPC メッセージをやり取りする。
  private async establishStdioConnection(
    { command, args }: StdioConfig,
    workspacePath: string | undefined,
  ): Promise<boolean> {
    let transport: StdioClientTransport | undefined;
    try {
      debugLogger.debug('Attempting to connect to IDE via stdio');
      this.client = new Client({
        name: 'stdio-client',
        // TODO(#3487): use the CLI version here.
        // TODO(#3487): ここでは CLI のバージョンを使う。
        version: '1.0.0',
      });

      transport = new StdioClientTransport({
        command,
        args,
      });
      await this.client.connect(transport);
      this.registerClientHandlers(workspacePath);
      await this.discoverTools();
      this.setState(IDEConnectionStatus.Connected);
      return true;
    } catch (_error) {
      if (transport) {
        try {
          await transport.close();
        } catch (closeError) {
          debugLogger.debug('Failed to close transport:', closeError);
        }
      }
      return false;
    }
  }
}

// 【補足】コンテナからホストマシンを指す特別なホスト名（Docker Desktop 等が提供）、ローカルホスト、DNS 解決のタイムアウト（3 秒）。
const CONTAINER_HOST = 'host.docker.internal';
const LOCAL_HOST = '127.0.0.1';
const DNS_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * Cached promise for IDE server host. Caching the promise itself handles both
 * result caching and concurrent-call deduplication in one mechanism: a resolved
 * promise returns instantly, and a pending promise is shared across callers.
 *
 * 日本語
 * IDE サーバーのホストを求める Promise のキャッシュ。Promise 自体をキャッシュすることで、結果のキャッシュと
 * 同時呼び出しの重複排除を 1 つの仕組みで実現する: 解決済みの Promise は即座に値を返し、
 * 処理中の Promise は呼び出し元の間で共有される。
 */
let hostPromise: Promise<string> | undefined;

/**
 * Reset the cached host promise. Exported for testing only.
 *
 * 日本語
 * キャッシュしたホストの Promise をリセットする。テスト専用のエクスポート。
 * @internal
 */
export function _resetCachedIdeServerHost(): void {
  hostPromise = undefined;
}

/**
 * Check if a hostname is DNS-resolvable, with a timeout guard.
 * Uses callback-based dns.lookup() for better compatibility across
 * different Node.js environments (e.g., VSCode, Cursor).
 *
 * 日本語
 * ホスト名が DNS 解決できるかを、タイムアウト付きで確認する。
 * さまざまな Node.js 環境（例: VSCode、Cursor）での互換性を高めるため、コールバック形式の dns.lookup() を使う。
 * 【補足】settled フラグで「タイムアウトと DNS 応答のうち先に来た方だけ」が resolve するようにしている。
 * timeout.unref?.() はこのタイマーがプロセス終了を妨げないようにする指定（?.() は unref が存在すれば呼ぶ）。
 */
async function isHostResolvable(hostname: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, DNS_LOOKUP_TIMEOUT_MS);
    timeout.unref?.();

    dns.lookup(hostname, (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(!err);
    });
  });
}

/**
 * Determine the IDE server host to connect to.
 *
 * In container environments (`/.dockerenv` or `/run/.containerenv`), verify
 * `host.docker.internal` is DNS-resolvable and use it if reachable.
 * Otherwise fall back to `127.0.0.1`.
 *
 * Results are cached; concurrent calls share a single lookup.
 *
 * 日本語
 * 接続先の IDE サーバーのホストを決める。
 *
 * コンテナ環境（`/.dockerenv`（Docker）または `/run/.containerenv`（Podman）が存在）では、
 * `host.docker.internal` が DNS 解決できるかを確認し、到達可能ならそれを使う。そうでなければ `127.0.0.1` に戻す。
 *
 * 結果はキャッシュされ、同時呼び出しは 1 回の検索を共有する。
 * 【補足】キャッシュ自体はこの関数ではなく、下の getIdeServerHost() が hostPromise で行っている。
 */
async function resolveIdeServerHost(): Promise<string> {
  const isInContainer =
    fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');

  if (!isInContainer) {
    return LOCAL_HOST;
  }

  const reachable = await isHostResolvable(CONTAINER_HOST);
  if (reachable) {
    debugLogger.debug('Container detected, host.docker.internal is reachable');
    return CONTAINER_HOST;
  }

  debugLogger.debug(
    'Container detected, but host.docker.internal is NOT reachable, falling back to 127.0.0.1',
  );
  return LOCAL_HOST;
}

// 【補足】IDE サーバーのホストを返す公開関数（キャッシュ付き）。establishHttpConnection() から呼ばれる。
export async function getIdeServerHost(): Promise<string> {
  if (!hostPromise) {
    hostPromise = resolveIdeServerHost();
  }
  return hostPromise;
}
