#!/usr/bin/env node
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer, getAgentVersion } from './server';
import { error } from './logger';
import express from 'express';
import { program } from 'commander';

// 【補足】このファイルの役割: mobile-mcp（iOS/Android 端末を LLM エージェントから操作する MCP サーバー。
// upstream の mobile-next/mobile-mcp を qwen-code 向けにフォークしたもの）の CLI エントリーポイント。
// 起動引数で 2 種類のトランスポート（MCP の通信路）を選ぶ:
//   - 既定（--stdio）: 標準入出力で MCP クライアント（qwen-code 本体など）と通信する。
//   - --listen [host:]port: HTTP の SSE（Server-Sent Events）サーバーとして待ち受ける。
// ツール定義の本体は ./server.ts の createMcpServer()。ログは ./logger.ts（stdout は MCP 通信に
// 使うため、ログはすべて stderr に出す）。
// 1 行目の `#!/usr/bin/env node`（shebang）は、ビルド後の lib/index.js を直接実行可能にするためのもの。

// 【補足】SSE サーバーを起動する。セキュリティ対策として:
//   1. 環境変数 MOBILEMCP_AUTH があれば `Authorization: Bearer <token>` を必須にする（無ければ警告のみ）。
//   2. Origin ヘッダー付き（＝ブラウザ発）のリクエストと CORS プリフライト（OPTIONS）を 403 で拒否し、
//      悪意あるウェブページからローカルの端末操作サーバーを叩かれる攻撃（DNS rebinding 等）を防ぐ。
//   3. 同時接続は 1 クライアントのみ（transport が既にあれば 409）。
// GET /mcp で SSE ストリームを開き、クライアント→サーバーの送信は POST /mcp で受ける（MCP の旧 SSE 方式）。
// express の app.use((req, res, next) => ...) はミドルウェアで、next() を呼ぶと次の処理へ進む
// （Java の Servlet Filter の chain.doFilter に相当）。

const startSseServer = async (host: string, port: number) => {
  const app = express();
  const server = createMcpServer();

  const authToken = process.env.MOBILEMCP_AUTH;
  if (!authToken) {
    error(
      'WARNING: MOBILEMCP_AUTH is not set. The SSE server will accept unauthenticated connections. Set MOBILEMCP_AUTH to require Bearer token authentication.',
    );
  }

  if (authToken) {
    app.use((req, res, next) => {
      if (req.headers.authorization !== `Bearer ${authToken}`) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      next();
    });
  }

  // Block cross-origin requests — MCP clients are not browsers
  // クロスオリジンのリクエストを拒否する — MCP クライアントはブラウザではないため
  app.use((req, res, next) => {
    if (req.headers.origin) {
      res.status(403).json({ error: 'Cross-origin requests are not allowed' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.status(403).end();
      return;
    }

    next();
  });

  // 【補足】現在接続中のクライアントのトランスポート。切断（onclose）で null に戻し、次の接続を受け付ける。
  let transport: SSEServerTransport | null = null;

  app.post('/mcp', (req, res) => {
    if (transport) {
      transport.handlePostMessage(req, res);
    }
  });

  app.get('/mcp', (req, res) => {
    if (transport) {
      res.status(409).json({
        error:
          'Another client is already connected. Disconnect the existing client first.',
      });
      return;
    }

    transport = new SSEServerTransport('/mcp', res);

    transport.onclose = () => {
      transport = null;
    };

    server.connect(transport);
  });

  app.listen(port, host, () => {
    error(
      `mobile-mcp ${getAgentVersion()} sse server listening on http://${host}:${port}/mcp`,
    );
  });
};

// 【補足】stdio トランスポートで MCP サーバーを起動する（既定）。親プロセス（MCP クライアント）が
// このプロセスを子プロセスとして起動し、stdin/stdout で JSON-RPC をやり取りする。
const startStdioServer = async () => {
  try {
    const transport = new StdioServerTransport();

    const server = createMcpServer();
    await server.connect(transport);

    // Exit cleanly on termination signals so node flushes pending work
    // (including NODE_V8_COVERAGE output). Node's default SIGINT/SIGTERM
    // handling terminates the process without writing the coverage file,
    // which makes the `test:mcp` report come back all zeros.
    //
    // 日本語
    // 終了シグナルを受けたら正常終了し、Node に保留中の処理
    // （NODE_V8_COVERAGE の出力を含む）を書き出させる。Node 既定の SIGINT/SIGTERM
    // 処理はカバレッジファイルを書かずにプロセスを終了させるため、
    // `test:mcp` のレポートがすべて 0 になってしまう。
    const shutdown = () => {
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    error('mobile-mcp server running on stdio');
  } catch (err: any) {
    console.error('Fatal error in main():', err);
    error('Fatal error in main(): ' + JSON.stringify(err.stack));
    process.exit(1);
  }
};

// 【補足】commander で起動引数を解析し、--listen があれば SSE、無ければ stdio で起動する。
// --listen の値は "host:port" または "port"。lastIndexOf(':') で区切るのは、host 側に
// コロンを含む値（IPv6 アドレス等）でも最後のコロンをポート区切りとみなすため【推測】。
const main = async () => {
  program
    .version(getAgentVersion())
    .option('--listen <listen>', 'Start SSE server on [host:]port')
    .option('--stdio', 'Start stdio server (default)')
    .parse(process.argv);

  const options = program.opts();

  if (options.listen) {
    const listen = (options.listen as string).trim();
    const lastColon = listen.lastIndexOf(':');
    let host = 'localhost';
    let rawPort: string;

    if (lastColon > 0) {
      host = listen.substring(0, lastColon);
      rawPort = listen.substring(lastColon + 1);
    } else {
      rawPort = listen;
    }

    const port = Number.parseInt(rawPort, 10);
    if (
      !host ||
      !rawPort ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      error(
        `Invalid --listen value "${listen}". Expected [host:]port with port 1-65535.`,
      );
      process.exit(1);
    }

    await startSseServer(host, port);
  } else {
    await startStdioServer();
  }
};

// 【補足】トップレベルで非同期関数を起動する（戻り値の Promise は待たない）。
main().then();
