/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCP_MAX_TOOL_LIST_PAGES } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import {
  CLIENT_FILES_MAX_CATALOG_PAGES,
  CLIENT_FILES_MAX_RESULT_BYTES,
  HostedClientFilesSession,
} from './hosted-client-files-session.js';

// 【補足】このファイルの役割: hosted-client-files-session.ts の HostedClientFilesSession を検証する。
// HostedClientFilesSession は、ブラウザーが公開する「ローカルフォルダー操作ツール」を
// リレー（Java 側の Streamable HTTP の MCP エンドポイント）経由で取得し、モデル用のツール宣言に
// 変換して、呼び出しを転送する MCP クライアント（登録は hosted-harness-session/configuration-routes.ts、
// 利用は hosted-workspace-tool-turn.ts）。
// ここではリレーの代わりに、同一プロセス内で動く最小限の MCP サーバー（startPeer）を立て、
// Script で応答内容や障害を台本どおりに再現して、次の観点を確認する。
// - ツール一覧の取得（ページ送り・サイズ上限・ページ数上限・カーソル循環の検出）
// - ツール呼び出しの結果と失敗（結果サイズ上限・オフライン・認証拒否）
// - 登録の世代（generation）管理と、並行登録・切断（unregister）との競合

// 【補足】テスト用 MCP サーバーの台本。各プロパティで応答内容や障害の起こし方を指定する。
interface Script {
  tools?: Array<{ name: string; description?: string; inputSchema?: object }>;
  /** Paginated tools/list: one entry per page; the peer answers the page for the
   * request cursor and sets nextCursor to the following page index.
   *
   * 日本語
   * ページ分割された tools/list。配列の 1 要素が 1 ページ。サーバーはリクエストのカーソルに
   * 対応するページを返し、nextCursor に次のページ番号を設定する。 */
  listPages?: Array<{
    tools: Array<{ name: string; description?: string; inputSchema?: object }>;
  }>;
  /** When set, every tools/list page answers this nextCursor, manufacturing a
   * cursor cycle to exercise the discovery cycle guard.
   *
   * 日本語
   * 設定すると、すべての tools/list ページがこの nextCursor を返す。わざとカーソルの循環を作り、
   * ツール探索時の循環検出（無限ループ防止）を動かすためのもの。 */
  listCycleCursor?: string;
  resultText?: string;
  refuseInitialize?: boolean;
  /** JSON-RPC error answered to tools/call, e.g. the relay offline error. （tools/call に返す JSON-RPC エラー。例: リレーのオフラインエラー） */
  callError?: { code: number; message: string };
  /** HTTP status answered to tools/call, e.g. a revoked relay credential. （tools/call に返す HTTP ステータス。例: 失効したリレー認証情報） */
  callStatus?: number;
  /** Answer tools/list with the relay offline error during registration. （登録中の tools/list にリレーのオフラインエラーを返す） */
  listError?: boolean;
  /** Hold the tools/list response until this promise resolves (to exercise a
   * Disconnect landing while discovery is still in flight).
   *
   * 日本語
   * この Promise が解決するまで tools/list の応答を保留する（ツール探索の途中で
   * 切断（Disconnect）が起きるケースを再現するため）。 */
  listGate?: Promise<void>;
}

/** A minimal in-process Streamable HTTP MCP peer standing in for the relay. （リレーの代わりに同一プロセス内で動く、最小限の Streamable HTTP MCP サーバー） */
// 【補足】Node.js 標準の http.createServer で JSON-RPC over HTTP POST を処理する。
// initialize / tools/list / tools/call に台本どおり応答し、id の無いメッセージ（通知）には 202 を返す。
// listen(0) で空いているポートを OS に選ばせ、その URL を返す。
function startPeer(script: Script): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    // The SDK opens a GET SSE stream and sends DELETE on close; this peer
    // only speaks POST JSON-RPC, so refuse the stream and accept the close.
    //
    // 日本語
    // MCP SDK は GET で SSE（Server-Sent Events）ストリームを開き、終了時に DELETE を送る。
    // このテスト用サーバーは POST の JSON-RPC しか扱わないので、ストリームは 405 で拒否し、
    // 終了（DELETE）は 200 で受け入れる。
    if (req.method === 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200);
      res.end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      if (body === '') {
        res.writeHead(400);
        res.end();
        return;
      }
      const message = JSON.parse(body) as {
        id?: string | number;
        method?: string;
        params?: { name?: string };
      };
      const reply = (result: unknown) => {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'scripted-session',
        });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      };
      const replyError = (error: { code: number; message: string }) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error }));
      };
      if (message.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === 'initialize') {
        if (script.refuseInitialize) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32000, message: 'refused' },
            }),
          );
          return;
        }
        reply({
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'scripted-relay', version: '1.0.0' },
        });
        return;
      }
      if (message.method === 'tools/list') {
        if (script.listGate) await script.listGate;
        if (script.listError) {
          replyError({ code: -32000, message: 'client_files_offline' });
          return;
        }
        if (script.listPages) {
          const cursor = (message.params as { cursor?: string } | undefined)
            ?.cursor;
          const pageIndex = cursor ? Number.parseInt(cursor, 10) : 0;
          const page = script.listPages[pageIndex];
          const nextCursor =
            script.listCycleCursor !== undefined
              ? script.listCycleCursor
              : pageIndex + 1 < script.listPages.length
                ? String(pageIndex + 1)
                : undefined;
          reply({
            tools: (page?.tools ?? []).map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema ?? { type: 'object' },
            })),
            ...(nextCursor !== undefined ? { nextCursor } : {}),
          });
          return;
        }
        reply({
          tools: (script.tools ?? []).map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema ?? { type: 'object' },
          })),
        });
        return;
      }
      if (message.method === 'tools/call') {
        if (script.callStatus !== undefined) {
          res.writeHead(script.callStatus, {
            'Content-Type': 'application/json',
          });
          res.end(
            JSON.stringify({
              error: { code: 'client_files_credential_invalid' },
            }),
          );
          return;
        }
        if (script.callError) {
          replyError(script.callError);
          return;
        }
        reply({
          content: [{ type: 'text', text: script.resultText ?? 'ok' }],
        });
        return;
      }
      reply({});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}/mcp` });
    });
  });
}

describe('HostedClientFilesSession', () => {
  const servers: Server[] = [];
  const sessions: HostedClientFilesSession[] = [];

  // 【補足】各テストで作ったセッションとサーバーを全て閉じる（ポートや接続を残さないため）。
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  async function peer(script: Script) {
    const { server, url } = await startPeer(script);
    servers.push(server);
    return url;
  }

  function session() {
    const created = new HostedClientFilesSession();
    sessions.push(created);
    return created;
  }

  // The loser's transport must be terminated, not orphaned. Spy on the
  // transport close directly: the SDK's DELETE is async and absent in
  // POST-only fallback, so a network count is not a reliable signal.
  //
  // 日本語
  // 競合に負けた登録の通信路（transport）は、放置せずに終了させなければならない。
  // SDK の DELETE は非同期で、POST のみのフォールバック時には送られないため、
  // ネットワーク上の回数は信頼できる指標にならない。そこで transport の close を直接 spy する。
  function spyTransportCloses() {
    return vi.spyOn(StreamableHTTPClientTransport.prototype, 'close');
  }

  // 【補足】基本の登録。ツール名はモデル向けに 'mcp_<32 桁の 16 進>' という名前空間付きの名前に変換され
  // （他のツール名と衝突しないように）、説明には元の名前が含まれ、resolve() で元のツールに戻せることを確認する。
  it('discovers tools and exposes namespaced declarations', async () => {
    const url = await peer({
      tools: [{ name: 'read_file', description: 'Read a client file' }],
    });
    const files = session();
    const count = await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 'token-1',
    });
    expect(count).toBe(1);
    expect(files.active).toBe(true);
    const declarations = files.tools();
    expect(declarations).toHaveLength(1);
    expect(declarations[0].name).toMatch(/^mcp_[0-9a-f]{32}$/);
    expect(declarations[0].description).toContain('read_file');
    expect(files.resolve(declarations[0]!.name!)?.name).toBe('read_file');
    expect(files.catalogs()[0].serverId).toBe('local-files');
  });

  // 【補足】tools/list が複数ページに分かれていても全ページをたどり、途中で切り捨てないことを確認する。
  it('follows tools/list pagination instead of truncating the catalog', async () => {
    const url = await peer({
      listPages: [
        { tools: [{ name: 'read_file' }] },
        { tools: [{ name: 'write_file' }] },
      ],
    });
    const files = session();
    const count = await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    expect(count).toBe(2);
    expect(files.catalogs()[0].tools.map((tool) => tool.name)).toEqual([
      'read_file',
      'write_file',
    ]);
  });

  // 【補足】ツール一覧が大きすぎる（説明文 2 万文字）場合は登録自体を拒否し、無効のままにすることを確認する。
  // モデルのコンテキストを圧迫するカタログを取り込まないため。
  it('refuses a catalog over the size bound instead of installing it', async () => {
    const url = await peer({
      tools: [{ name: 'read_file', description: 'x'.repeat(20_000) }],
    });
    const files = session();
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 1,
        url,
        token: 't',
      }),
    ).rejects.toThrow('size bound');
    expect(files.active).toBe(false);
  });

  // 【補足】ページ数が上限を 1 つ超える場合は、切り詰めて登録するのではなく拒否することを確認する。
  it('refuses a catalog over the page bound instead of truncating it', async () => {
    const url = await peer({
      listPages: Array.from(
        { length: CLIENT_FILES_MAX_CATALOG_PAGES + 1 },
        (_, i) => ({
          tools: [{ name: `tool_${i}` }],
        }),
      ),
    });
    const files = session();
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 1,
        url,
        token: 't',
      }),
    ).rejects.toThrow('page bound');
    expect(files.active).toBe(false);
  });

  it('pins the catalog page cap to core’s tools/list page bound', () => {
    // The page-bound fixture above scales with the constant, so it proves a
    // bound exists but not its value. Hold the cap to the producer it mirrors:
    // drifting it to 50 (or any other number) must red here.
    //
    // 日本語
    // 上のページ上限テストは定数に合わせてページ数を作るので、上限が「存在する」ことは
    // 証明できても「値」は証明できない。そこで、元にしている core 側の上限値と一致させる。
    // 値が 50 などにずれたらここで失敗させる。
    expect(CLIENT_FILES_MAX_CATALOG_PAGES).toBe(MCP_MAX_TOOL_LIST_PAGES);
  });

  // 【補足】サーバーが同じカーソルを返し続けても無限ループせず、'cursor cycle' で拒否することを確認する。
  it('refuses a tools/list cursor cycle instead of looping', async () => {
    const url = await peer({
      listPages: [{ tools: [{ name: 'read_file' }] }],
      listCycleCursor: '0',
    });
    const files = session();
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 1,
        url,
        token: 't',
      }),
    ).rejects.toThrow('cursor cycle');
    expect(files.active).toBe(false);
  });

  // 【補足】ツール呼び出しがリレーへ転送され、その結果がそのまま返ることを確認する。
  it('invokes a browser tool and returns its result', async () => {
    const url = await peer({
      tools: [{ name: 'read_file' }],
      resultText: 'file content',
    });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    const tool = files.resolve(files.tools()[0]!.name!)!;
    const result = (await files.invoke(tool, { path: 'a.txt' })) as {
      content: Array<{ text: string }>;
    };
    expect(result.content[0].text).toBe('file content');
  });

  // 【補足】結果が上限（CLIENT_FILES_MAX_RESULT_BYTES）以上なら 'byte cap' エラーにすることを確認する。
  it('refuses an oversize tool result', async () => {
    const url = await peer({
      tools: [{ name: 'read_file' }],
      resultText: 'x'.repeat(CLIENT_FILES_MAX_RESULT_BYTES),
    });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    const tool = files.resolve(files.tools()[0]!.name!)!;
    await expect(files.invoke(tool, {})).rejects.toThrow(/byte cap/);
  });

  // 【補足】ブラウザーがオフラインのときのリレーのエラーが、ツール呼び出しの失敗として伝わることを確認する。
  it('surfaces the relay offline error as a call failure', async () => {
    const url = await peer({
      tools: [{ name: 'read_file' }],
      // The exact shape the Java relay answers once the browser queue TTL
      // expires (ClientFilesRelayService.offlineError).
      //
      // 日本語
      // ブラウザー側のキューの有効期限（TTL）が切れたときに Java のリレーが返す、そのままの形
      // （ClientFilesRelayService.offlineError）。
      callError: { code: -32000, message: 'client_files_offline' },
    });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    const tool = files.resolve(files.tools()[0]!.name!)!;
    await expect(files.invoke(tool, {})).rejects.toThrow(
      /client_files_offline/,
    );
  });

  // 【補足】リレーが認証情報を拒否（HTTP 403）した場合も、ツール呼び出しの失敗になることを確認する。
  it('surfaces a relay credential refusal as a call failure', async () => {
    const url = await peer({
      tools: [{ name: 'read_file' }],
      callStatus: 403,
    });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    const tool = files.resolve(files.tools()[0]!.name!)!;
    await expect(files.invoke(tool, {})).rejects.toThrow();
  });

  // 【補足】登録中に tools/list が失敗したら、中途半端なクライアントを残さず無効のままにすることを確認する。
  it('a failed tools/list leaves no active client', async () => {
    const url = await peer({ tools: [{ name: 'read_file' }], listError: true });
    const files = session();
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 1,
        url,
        token: 't',
      }),
    ).rejects.toThrow(/client_files_offline/);
    expect(files.active).toBe(false);
    expect(files.tools()).toEqual([]);
  });

  // 【補足】登録解除でツールとカタログが消え、2 回呼んでもエラーにならない（冪等）ことを確認する。
  it('unregister drops the catalog and is idempotent', async () => {
    const url = await peer({ tools: [{ name: 'read_file' }] });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    await files.unregister();
    expect(files.active).toBe(false);
    expect(files.tools()).toEqual([]);
    expect(files.catalogs()).toEqual([]);
    await files.unregister();
  });

  // 【補足】新しい世代で再登録すると世代番号が進み、ツールが新しいサーバーのものに置き換わることを確認する。
  // 名前空間付きのツール名も変わる（古い名前で新しいツールを呼んでしまわないように）。
  it('re-register advances the generation and replaces tools', async () => {
    const first = await peer({ tools: [{ name: 'read_file' }] });
    const second = await peer({ tools: [{ name: 'write_file' }] });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url: first,
      token: 't',
    });
    const before = files.tools()[0].name;
    await files.register({
      serverId: 'local-files',
      generation: 2,
      url: second,
      token: 't2',
    });
    expect(files.generation).toBe(2);
    expect(files.tools()[0].name).not.toBe(before);
    expect(files.resolve(files.tools()[0]!.name!)?.name).toBe('write_file');
  });

  // 【補足】再登録が失敗しても、動いていた既存の登録（世代 1）はそのまま使えることを確認する。
  it('a refused re-registration keeps the working client', async () => {
    const first = await peer({ tools: [{ name: 'read_file' }] });
    const second = await peer({
      tools: [{ name: 'write_file' }],
      listError: true,
    });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 1,
      url: first,
      token: 't',
    });
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 2,
        url: second,
        token: 't2',
      }),
    ).rejects.toThrow(/client_files_offline/);
    expect(files.active).toBe(true);
    expect(files.generation).toBe(1);
    expect(files.resolve(files.tools()[0]!.name!)?.name).toBe('read_file');
  });

  // 【補足】古い世代（1）の登録が後から届いても、新しい世代（2）の登録を上書きしないことを確認する。
  // 古い登録用に開いた通信路は close され、新しい側の通信路は閉じられない（close はちょうど 1 回）。
  it('a stale generation cannot replace a newer registration', async () => {
    const older = await peer({ tools: [{ name: 'read_file' }] });
    const newer = await peer({ tools: [{ name: 'write_file' }] });
    const files = session();
    await files.register({
      serverId: 'local-files',
      generation: 2,
      url: newer,
      token: 't2',
    });
    const closes = spyTransportCloses();
    const count = await files.register({
      serverId: 'local-files',
      generation: 1,
      url: older,
      token: 't',
    });
    expect(files.generation).toBe(2);
    expect(files.resolve(files.tools()[0]!.name!)?.name).toBe('write_file');
    expect(count).toBe(1);
    // The stale registration's transport was terminated, not orphaned — and
    // exactly one close: the surviving newer transport must not be closed too.
    //
    // 日本語
    // 古い登録の通信路は放置されずに終了された。close はちょうど 1 回で、
    // 生き残った新しい通信路まで閉じてはいけない。
    expect(closes).toHaveBeenCalledTimes(1);
    closes.mockRestore();
  });

  // 【補足】2 つの登録を同時に開始しても内部で直列化され、最終的に新しい世代（2）が有効になることを確認する。
  it('overlapping registrations serialize to the newer generation', async () => {
    const first = await peer({ tools: [{ name: 'read_file' }] });
    const second = await peer({ tools: [{ name: 'write_file' }] });
    const files = session();
    const closes = spyTransportCloses();
    await Promise.all([
      files.register({
        serverId: 'local-files',
        generation: 1,
        url: first,
        token: 't',
      }),
      files.register({
        serverId: 'local-files',
        generation: 2,
        url: second,
        token: 't2',
      }),
    ]);
    expect(files.generation).toBe(2);
    expect(files.resolve(files.tools()[0]!.name!)?.name).toBe('write_file');
    // The first registration's transport was terminated when the second won —
    // exactly one close: the winning transport must not be closed too.
    //
    // 日本語
    // 2 つ目が勝った時点で 1 つ目の登録の通信路は終了された。close はちょうど 1 回で、
    // 勝った側の通信路まで閉じてはいけない。
    expect(closes).toHaveBeenCalledTimes(1);
    closes.mockRestore();
  });

  // 【補足】MCP の初期化（initialize）が拒否されたら、クライアントは無効のままになることを確認する。
  it('a refused initialize leaves no active client', async () => {
    const url = await peer({ refuseInitialize: true });
    const files = session();
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 1,
        url,
        token: 't',
      }),
    ).rejects.toThrow();
    expect(files.active).toBe(false);
    expect(files.tools()).toEqual([]);
  });

  // 【補足】close() 後のセッションには再登録できない（'closed' エラー）ことを確認する。
  it('close prevents re-registration', async () => {
    const url = await peer({ tools: [{ name: 'read_file' }] });
    const files = session();
    await files.close();
    await expect(
      files.register({
        serverId: 'local-files',
        generation: 1,
        url,
        token: 't',
      }),
    ).rejects.toThrow(/closed/);
  });

  // 【補足】ツール探索（tools/list）の応答待ちの間に登録解除すると、遅れて届いた応答で
  // カタログが復活しないこと、そしてその後の明示的な登録は通常どおり成功することを確認する。
  // gate（未解決の Promise）で tools/list の応答を意図的に止めて、競合のタイミングを作っている。
  it('unregister invalidates a discovery still in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const url = await peer({ tools: [{ name: 'read_file' }], listGate: gate });
    const files = session();
    const registering = files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    registering.catch(() => {});
    // Let discovery reach the held tools/list, then Disconnect before it
    // answers; the delayed response must not reinstall the catalog.
    //
    // 日本語
    // 探索が保留中の tools/list に到達するまで待ち、応答前に切断する。
    // 遅れて届いた応答でカタログが再登録されてはいけない。
    await new Promise((resolve) => setTimeout(resolve, 100));
    await files.unregister();
    release();
    await expect(registering).rejects.toThrow();
    expect(files.active).toBe(false);
    expect(files.tools()).toEqual([]);
    // A later explicit registration still proceeds normally.
    // その後の明示的な登録は通常どおり進む。
    const next = await peer({ tools: [{ name: 'write_file' }] });
    const count = await files.register({
      serverId: 'local-files',
      generation: 2,
      url: next,
      token: 't2',
    });
    expect(count).toBe(1);
    expect(files.active).toBe(true);
  });

  // 【補足】切断より前に要求され、直列化の待ち行列に入っていた登録も無効になることを確認する。
  it('a registration queued before Disconnect is invalidated too', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const url = await peer({ tools: [{ name: 'read_file' }], listGate: gate });
    const files = session();
    // gen 1 parks at tools/list; gen 2 queues behind it. Disconnect lands
    // while gen 2 is still queued — its epoch was captured at request time,
    // so it must not install itself once it finally runs.
    //
    // 日本語
    // 世代 1 は tools/list で止まり、世代 2 はその後ろで待ち行列に入る。世代 2 が待っている間に
    // 切断が起きる。世代 2 のエポック（epoch: 切断のたびに進む番号）は要求時点で記録されているので、
    // 後で実行されても自分を登録してはいけない。
    const first = files.register({
      serverId: 'local-files',
      generation: 1,
      url,
      token: 't',
    });
    first.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = files.register({
      serverId: 'local-files',
      generation: 2,
      url,
      token: 't2',
    });
    second.catch(() => {});
    await files.unregister();
    release();
    await expect(first).rejects.toThrow();
    await expect(second).rejects.toThrow();
    expect(files.active).toBe(false);
    expect(files.tools()).toEqual([]);
  });
});
