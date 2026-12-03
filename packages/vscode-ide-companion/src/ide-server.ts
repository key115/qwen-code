/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import {
  CloseDiffRequestSchema,
  detectIdeFromEnv,
  IdeContextNotificationSchema,
  OpenDiffRequestSchema,
} from '@qwen-code/qwen-code-core';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, {
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import { type Server as HTTPServer } from 'node:http';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { z } from 'zod';
import type { DiffManager } from './diff-manager.js';
import { OpenFilesManager } from './open-files-manager.js';
import { ACP_ERROR_CODES } from './constants/acpSchema.js';
import { getGlobalQwenDir } from './utils/paths.js';

// 【補足】このファイルの役割: ターミナルで動く qwen CLI と VS Code 拡張機能をつなぐ「IDE サーバー」。
// - 127.0.0.1 の空きポートで HTTP サーバー（express）を立て、MCP（Model Context Protocol）の
//   Streamable HTTP トランスポートで CLI と通信する。CLI 側のクライアントは
//   packages/core/src/ide/ide-client.ts。
// - CLI はロックファイル（~/.qwen/ide/<port>.lock）または環境変数 QWEN_CODE_IDE_SERVER_PORT から
//   ポートと認証トークンを知り、接続してくる。
// - 提供する機能:
//     1. MCP ツール openDiff / closeDiff（CLI が提案した変更を VS Code の差分エディターで表示）
//     2. ide/contextUpdate 通知（開いているファイル・カーソル位置・選択範囲を CLI に送る）
//     3. ide/diffAccepted・ide/diffClosed 通知（diff-manager.ts から受け取り CLI へ転送）
// - セキュリティ: ローカルホストのみで待ち受け、Origin 付き（ブラウザ）リクエストの拒否、
//   Host ヘッダー検証（DNS リバインディング対策）、Bearer トークン認証の 3 段構えで守る。
// extension.ts の activate() で生成・start() され、deactivate() で stop() される。

// 【補足】CORS ポリシー違反を表す独自エラー。下のエラーハンドラーミドルウェアで 403 に変換する。
class CORSError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CORSError';
  }
}

// 【補足】MCP の Streamable HTTP でセッションを識別する HTTP ヘッダー名と、CLI に渡す環境変数名。
const MCP_SESSION_ID_HEADER = 'mcp-session-id';
const IDE_SERVER_PORT_ENV_VAR = 'QWEN_CODE_IDE_SERVER_PORT';
const IDE_WORKSPACE_PATH_ENV_VAR = 'QWEN_CODE_IDE_WORKSPACE_PATH';
const IDE_DIR = 'ide';

async function getGlobalIdeDir(): Promise<string> {
  // Anchored to the global Qwen dir (not the runtime base dir) so the CLI's
  // discovery path matches: the CLI can resolve runtime dirs from settings,
  // but this extension only sees env vars, so settings-based overrides would
  // silently desync the lock-file location.
  // CLI 側の探索パスと一致させるため、ランタイムのベースディレクトリではなくグローバルな Qwen ディレクトリ
  // （~/.qwen）を基準にする。CLI は設定ファイルからランタイムディレクトリを解決できるが、この拡張機能は
  // 環境変数しか見えないので、設定ベースの上書きを使うとロックファイルの場所が黙ってずれてしまう。
  const ideDir = path.join(getGlobalQwenDir(), IDE_DIR);
  await fs.mkdir(ideDir, { recursive: true });
  return ideDir;
}

interface WritePortAndWorkspaceArgs {
  context: vscode.ExtensionContext;
  port: number;
  lockFile: string;
  authToken: string;
  log: (message: string) => void;
}

// 【補足】CLI が IDE サーバーを見つけるための情報を 2 つの経路で公開する:
//   1. environmentVariableCollection: VS Code の統合ターミナルで新しく開くシェルに自動で注入される環境変数
//      （QWEN_CODE_IDE_SERVER_PORT、QWEN_CODE_IDE_WORKSPACE_PATH）
//   2. ロックファイル: { port, workspacePath, ppid, authToken, ideName } の JSON。
//      認証トークンを含むため、パーミッション 0o600（所有者のみ読み書き可）にする。
// 複数ワークスペースのパスは OS のパス区切り文字（path.delimiter: Unix は ':'、Windows は ';'）で連結する。
// ppid（VS Code 側のプロセス ID）は、CLI が「自分の親の IDE」のロックファイルを選ぶ手掛かりになる【推測】。
async function writePortAndWorkspace({
  context,
  port,
  lockFile,
  authToken,
  log,
}: WritePortAndWorkspaceArgs): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  const workspacePath =
    workspaceFolders && workspaceFolders.length > 0
      ? workspaceFolders.map((folder) => folder.uri.fsPath).join(path.delimiter)
      : '';
  const persistedWorkspacePath =
    context.environmentVariableCollection.get(IDE_WORKSPACE_PATH_ENV_VAR)
      ?.value ?? '';
  const effectiveWorkspacePath = workspacePath || persistedWorkspacePath;

  context.environmentVariableCollection.replace(
    IDE_SERVER_PORT_ENV_VAR,
    port.toString(),
  );
  // The collection persists across activations, so on Remote-SSH it can
  // already hold a path before workspaceFolders resolves. Don't overwrite that
  // with an empty string; syncEnvVars rewrites it once the folders appear. A
  // window that never had folders has nothing to preserve, so the empty
  // sentinel is still written there.
  // この環境変数コレクションは起動をまたいで保持されるので、Remote-SSH では workspaceFolders が解決される前から
  // パスが入っていることがある。それを空文字で上書きしないこと。フォルダーが現れたら syncEnvVars が書き直す。
  // 一度もフォルダーを持たなかったウィンドウには守るべき値が無いので、その場合は空の目印（sentinel）を書く。
  if (workspacePath || !persistedWorkspacePath) {
    context.environmentVariableCollection.replace(
      IDE_WORKSPACE_PATH_ENV_VAR,
      workspacePath,
    );
  }

  const ideInfo = detectIdeFromEnv();
  const content = JSON.stringify({
    port,
    workspacePath: effectiveWorkspacePath,
    ppid: process.ppid,
    authToken,
    ideName: ideInfo.displayName,
  });

  log(`Writing IDE lock file to: ${lockFile}`);

  try {
    await fs.mkdir(path.dirname(lockFile), { recursive: true });
    await fs.writeFile(lockFile, content);
    await fs.chmod(lockFile, 0o600);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`Failed to write IDE lock file: ${message}`);
  }
}

// 【補足】OpenFilesManager が持つ「開いているファイル・カーソル・選択範囲」の状態を
// ide/contextUpdate 通知として 1 つのセッション（transport）に送る。
// zod スキーマの parse() で形式を検証してから送るので、不正な形のデータは例外になり送られない。
function sendIdeContextUpdateNotification(
  transport: StreamableHTTPServerTransport,
  log: (message: string) => void,
  openFilesManager: OpenFilesManager,
) {
  const ideContext = openFilesManager.state;

  const notification = IdeContextNotificationSchema.parse({
    jsonrpc: '2.0',
    method: 'ide/contextUpdate',
    params: ideContext,
  });

  log(
    `Sending IDE context update notification: ${JSON.stringify(
      notification,
      null,
      2,
    )}`,
  );
  transport.send(notification);
}

// 【補足】IDE サーバー本体。transports はセッション ID → トランスポートの対応表で、
// 複数の CLI（複数ターミナル）が同時に接続できる。
export class IDEServer {
  private server: HTTPServer | undefined;
  private context: vscode.ExtensionContext | undefined;
  private log: (message: string) => void;
  private lockFile: string | undefined;
  private port: number | undefined;
  private authToken: string | undefined;
  private transports: { [sessionId: string]: StreamableHTTPServerTransport } =
    {};
  private openFilesManager: OpenFilesManager | undefined;
  diffManager: DiffManager;

  constructor(log: (message: string) => void, diffManager: DiffManager) {
    this.log = log;
    this.diffManager = diffManager;
  }

  // 【補足】サーバーを起動する。返す Promise は listen 完了（ロックファイル書き込み後）で解決する。
  // express のミドルウェアは登録順に実行される（Java サーブレットのフィルターチェーンに近い）:
  //   JSON パース → CORS チェック → Host ヘッダーチェック → 認証トークンチェック → 各ルート
  start(context: vscode.ExtensionContext): Promise<void> {
    return new Promise((resolve) => {
      this.context = context;
      this.authToken = randomUUID();
      // 【補足】起動ごとにランダムな認証トークンを作る。ロックファイル経由で CLI に渡される。
      // sessionsWithInitialNotification は「初回の IDE コンテキストを送信済みのセッション」の集合。
      const sessionsWithInitialNotification = new Set<string>();

      const app = express();
      app.use(express.json({ limit: '10mb' }));

      app.use(
        cors({
          origin: (origin, callback) => {
            // Only allow non-browser requests with no origin.
            // Origin ヘッダーの無い、ブラウザ以外からのリクエストだけを許可する。
            // 【補足】ブラウザは他サイトへのリクエストに必ず Origin を付けるので、悪意ある Web ページから
            // このローカルサーバーを叩かれる攻撃を防げる。
            if (!origin) {
              return callback(null, true);
            }
            return callback(
              new CORSError('Request denied by CORS policy.'),
              false,
            );
          },
        }),
      );

      // 【補足】Host ヘッダーがローカルホスト（またはサンドボックス用 Docker コンテナからのアクセスに使う
      // host.docker.internal）でなければ拒否する。DNS リバインディング攻撃対策。
      app.use((req, res, next) => {
        const host = req.headers.host || '';
        const allowedHosts = [
          `localhost:${this.port}`,
          `127.0.0.1:${this.port}`,
          `host.docker.internal:${this.port}`, // Add Docker support （Docker からの接続に対応）
        ];
        if (!allowedHosts.includes(host)) {
          return res.status(403).json({ error: 'Invalid Host header' });
        }
        next();
      });

      // 【補足】`Authorization: Bearer <token>` を検証する。トークンが一致しなければ 401。
      app.use((req, res, next) => {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
          this.log('Missing Authorization header. Rejecting request.');
          res.status(401).send('Unauthorized');
          return;
        }

        const parts = authHeader.split(' ');
        if (parts.length !== 2 || parts[0] !== 'Bearer') {
          this.log('Malformed Authorization header. Rejecting request.');
          res.status(401).send('Unauthorized');
          return;
        }

        const token = parts[1];
        if (token !== this.authToken) {
          this.log('Invalid auth token provided. Rejecting request.');
          res.status(401).send('Unauthorized');
          return;
        }
        next();
      });

      // 【補足】エディターの状態が変わったら全セッションへ ide/contextUpdate を送り、
      // 差分の結果（accepted/closed）が出たら全セッションへそのまま転送する。
      this.openFilesManager = new OpenFilesManager(context);
      const onDidChangeSubscription = this.openFilesManager.onDidChange(() => {
        this.broadcastIdeContextUpdate();
      });
      context.subscriptions.push(onDidChangeSubscription);
      const onDidChangeDiffSubscription = this.diffManager.onDidChange(
        (notification) => {
          for (const transport of Object.values(this.transports)) {
            transport.send(notification);
          }
        },
      );
      context.subscriptions.push(onDidChangeDiffSubscription);

      // 【補足】MCP のリクエスト受け口（POST /mcp）。分岐:
      //   1. 既知のセッション ID 付き → 既存のトランスポートで処理
      //   2. セッション ID なし かつ initialize リクエスト → 新しいトランスポートと MCP サーバーを作成。
      //      セッション ID はトランスポートが生成し、onsessioninitialized で transports に登録される。
      //      30 秒ごとに ping を送って接続を維持（keep-alive）し、切断時に後片付けする。
      //   3. それ以外 → 400 エラー
      app.post('/mcp', async (req: Request, res: Response) => {
        const sessionId = req.headers[MCP_SESSION_ID_HEADER] as
          | string
          | undefined;
        let transport: StreamableHTTPServerTransport;

        if (sessionId && this.transports[sessionId]) {
          transport = this.transports[sessionId];
        } else if (!sessionId && isInitializeRequest(req.body)) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSessionId) => {
              this.log(`New session initialized: ${newSessionId}`);
              this.transports[newSessionId] = transport;
            },
          });
          const keepAlive = setInterval(() => {
            try {
              transport.send({ jsonrpc: '2.0', method: 'ping' });
            } catch (e) {
              this.log(
                'Failed to send keep-alive ping, cleaning up interval.' + e,
              );
              clearInterval(keepAlive);
            }
          }, 30000); // 30 sec （30 秒）

          const mcpServer = createMcpServer(this.diffManager);

          transport.onclose = () => {
            clearInterval(keepAlive);
            if (transport.sessionId) {
              this.log(`Session closed: ${transport.sessionId}`);
              sessionsWithInitialNotification.delete(transport.sessionId);
              delete this.transports[transport.sessionId];
            }
          };
          await mcpServer.connect(transport);
        } else {
          this.log(
            'Bad Request: No valid session ID provided for non-initialize request.',
          );
          res.status(400).json({
            jsonrpc: '2.0',
            error: {
              code: ACP_ERROR_CODES.AUTH_REQUIRED,
              message:
                'Bad Request: No valid session ID provided for non-initialize request.',
            },
            id: null,
          });
          return;
        }

        try {
          await transport.handleRequest(req, res, req.body);
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : 'Unknown error';
          this.log(`Error handling MCP request: ${errorMessage}`);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: '2.0' as const,
              error: {
                code: ACP_ERROR_CODES.INTERNAL_ERROR,
                message: 'Internal server error',
              },
              id: null,
            });
          }
        }
      });

      // 【補足】GET /mcp: サーバーから CLI への通知を流す SSE（Server-Sent Events）ストリーム用。
      // セッションごとに最初の 1 回だけ、現在の IDE コンテキストを送って CLI の状態を初期化する。
      const handleSessionRequest = async (req: Request, res: Response) => {
        const sessionId = req.headers[MCP_SESSION_ID_HEADER] as
          | string
          | undefined;
        if (!sessionId || !this.transports[sessionId]) {
          this.log('Invalid or missing session ID');
          res.status(400).send('Invalid or missing session ID');
          return;
        }

        const transport = this.transports[sessionId];
        try {
          await transport.handleRequest(req, res);
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : 'Unknown error';
          this.log(`Error handling session request: ${errorMessage}`);
          if (!res.headersSent) {
            res.status(400).send('Bad Request');
          }
        }

        if (
          this.openFilesManager &&
          !sessionsWithInitialNotification.has(sessionId)
        ) {
          sendIdeContextUpdateNotification(
            transport,
            this.log.bind(this),
            this.openFilesManager,
          );
          sessionsWithInitialNotification.add(sessionId);
        }
      };

      app.get('/mcp', handleSessionRequest);

      // 【補足】引数が 4 つのミドルウェアは express のエラーハンドラー。CORSError だけ 403 に変換する。
      app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
        if (err instanceof CORSError) {
          res.status(403).json({ error: 'Request denied by CORS policy.' });
        } else {
          next(err);
        }
      });

      // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。listen 完了後に実際のポート番号を取得し、
      // ロックファイルと環境変数に書き出してから start() の Promise を解決する。
      this.server = app.listen(0, '127.0.0.1', async () => {
        const address = (this.server as HTTPServer).address();
        if (address && typeof address !== 'string') {
          this.port = address.port;
          try {
            const ideDir = await getGlobalIdeDir();
            // Name the lock file by port to support multiple server instances.
            // 複数のサーバーインスタンス（複数の VS Code ウィンドウ）に対応するため、ロックファイル名をポート番号にする。
            this.lockFile = path.join(ideDir, `${this.port}.lock`);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.log(`Failed to determine IDE lock directory: ${message}`);
          }
          this.log(`IDE server listening on http://127.0.0.1:${this.port}`);

          if (this.authToken && this.lockFile) {
            await writePortAndWorkspace({
              context,
              port: this.port,
              lockFile: this.lockFile,
              authToken: this.authToken,
              log: this.log,
            });
          }
        }
        resolve();
      });
    });
  }

  // 【補足】接続中のすべての CLI セッションに現在の IDE コンテキストを送る。
  broadcastIdeContextUpdate() {
    if (!this.openFilesManager) {
      return;
    }
    for (const transport of Object.values(this.transports)) {
      sendIdeContextUpdateNotification(
        transport,
        this.log.bind(this),
        this.openFilesManager,
      );
    }
  }

  // 【補足】ワークスペースフォルダー変更時などに extension.ts から呼ばれ、環境変数とロックファイルを
  // 最新のワークスペースで書き直し、CLI にもコンテキスト更新を送る。サーバー起動前なら何もしない。
  async syncEnvVars(): Promise<void> {
    if (
      this.context &&
      this.server &&
      this.port &&
      this.lockFile &&
      this.authToken
    ) {
      await writePortAndWorkspace({
        context: this.context,
        port: this.port,
        lockFile: this.lockFile,
        authToken: this.authToken,
        log: this.log,
      });
      this.broadcastIdeContextUpdate();
    }
  }

  // 【補足】サーバーを止め、注入していた環境変数をクリアし、ロックファイルを削除する。
  // ロックファイルが残ると CLI が存在しないサーバーに接続しようとしてしまうため。
  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve, reject) => {
        this.server!.close((err?: Error) => {
          if (err) {
            this.log(`Error shutting down IDE server: ${err.message}`);
            return reject(err);
          }
          this.log(`IDE server shut down`);
          resolve();
        });
      });
      this.server = undefined;
    }

    if (this.context) {
      this.context.environmentVariableCollection.clear();
    }
    if (this.lockFile) {
      try {
        await fs.unlink(this.lockFile);
      } catch (_err) {
        // Ignore errors if the file doesn't exist.
        // ファイルが存在しない場合のエラーは無視する。
      }
    }
  }
}

// 【補足】セッションごとに作る MCP サーバー。CLI から呼べるツールを 2 つ登録する:
//   - openDiff: 差分エディターを開く。結果（承認/取り消し）はツールの戻り値ではなく、
//     後から ide/diffAccepted・ide/diffClosed 通知として非同期に届く。
//   - closeDiff: 差分エディターを閉じ、閉じる直前の右側の内容を JSON テキストで返す。
// 入力スキーマは core パッケージの zod スキーマを共有しており、CLI と拡張機能で形式が揃う。
// `z.infer<typeof Schema>` は zod スキーマから TypeScript の型を導出する書き方。
const createMcpServer = (diffManager: DiffManager) => {
  const server = new McpServer(
    {
      name: 'qwen-code-companion-mcp-server',
      version: '1.0.0',
    },
    { capabilities: { logging: {} }, maxToolInputElements: 100_000 },
  );
  server.registerTool(
    'openDiff',
    {
      description:
        '(IDE Tool) Open a diff view to create or modify a file. Returns a notification once the diff has been accepted or rejected.',
      inputSchema: OpenDiffRequestSchema.shape,
    },
    async ({ filePath, newContent }: z.infer<typeof OpenDiffRequestSchema>) => {
      // Minimal call site: only pass newContent; DiffManager reads old content itself
      // 最小限の呼び出し: newContent だけを渡す。変更前の内容は DiffManager が自分で読む。
      await diffManager.showDiff(filePath, newContent);
      return { content: [] };
    },
  );
  server.registerTool(
    'closeDiff',
    {
      description: '(IDE Tool) Close an open diff view for a specific file.',
      inputSchema: CloseDiffRequestSchema.shape,
    },
    async ({
      filePath,
      suppressNotification,
    }: z.infer<typeof CloseDiffRequestSchema>) => {
      const content = await diffManager.closeDiff(
        filePath,
        suppressNotification,
      );
      const response = { content: content ?? undefined };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response),
          },
        ],
      };
    },
  );
  return server;
};
