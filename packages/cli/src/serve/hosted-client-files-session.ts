/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FunctionDeclaration } from '@google/genai';

/**
 * Harness-local MCP client for one Session's client filesystem registration.
 * The relay is a pure Streamable HTTP endpoint fronting the browser's
 * directory grant; this client holds no local process and no Workspace file
 * access. It lives beside the Session authority because the worker's MCP
 * control admission is journal-grant-gated and an ephemeral registration has
 * no journal rows (design 2026-11-10, open question 1).
 *
 * 日本語
 * 1 つの Session のクライアントファイルシステム登録を扱う、ハーネスローカルな MCP クライアント。
 * リレーはブラウザーのディレクトリ許可（directory grant）の前段に立つ純粋な
 * Streamable HTTP エンドポイントであり、このクライアントはローカルプロセスも
 * Workspace のファイルアクセスも持たない。ワーカー側の MCP 制御の受け入れは
 * ジャーナル上の許可（journal grant）で制限されており、一時的な登録にはジャーナル行が
 * 無いため、このクラスは Session 権威の隣に置かれている（設計 2026-11-10、未解決の問い 1）。
 *
 * 【補足】このファイルの役割: ブラウザーが公開する「ローカルフォルダー操作ツール」を
 * MCP（Model Context Protocol）経由で取得し、モデルに見せる FunctionDeclaration に変換し、
 * ツール呼び出しをリレーへ転送する。
 * - 生成・登録: packages/cli/src/serve/hosted-harness-session/configuration-routes.ts
 *   （`session.clientFiles ??= new HostedClientFilesSession()` の後に register()）
 * - 利用: packages/cli/src/serve/hosted-workspace-tool-turn.ts（tools()/resolve()/invoke()）
 */

// 【補足】接続タイムアウト 25 秒、リクエストタイムアウト 10 分、ツール結果の上限 60 KiB。
export const CLIENT_FILES_CONNECT_TIMEOUT_MS = 25_000;
export const CLIENT_FILES_REQUEST_TIMEOUT_MS = 600_000;
export const CLIENT_FILES_MAX_RESULT_BYTES = 60 * 1024;
// Mirror the MCP client's catalog bounds so a browser-registered server cannot
// silently truncate a paginated tools/list or install an unbounded catalog that
// every Turn re-advertises to the model. The page cap matches core's
// MCP_MAX_TOOL_LIST_PAGES (tools/mcp-client.ts); the byte cap matches the durable
// MCP runtime's MAX_CATALOG_CATEGORY_BYTES.
//
// 日本語
// MCP クライアントのカタログ上限と揃える。これにより、ブラウザーが登録したサーバーが
// ページ分割された tools/list を黙って切り詰めたり、毎 Turn モデルに再提示される
// 無制限のカタログを導入したりできないようにする。ページ上限は core の
// MCP_MAX_TOOL_LIST_PAGES（tools/mcp-client.ts）と、バイト上限は永続 MCP ランタイムの
// MAX_CATALOG_CATEGORY_BYTES と一致させている。
export const CLIENT_FILES_MAX_CATALOG_PAGES = 100;
export const CLIENT_FILES_MAX_CATALOG_BYTES = 16 * 1024;

export interface HostedClientFilesRegistration {
  readonly serverId: string;
  readonly generation: number;
  readonly url: string;
  readonly token: string;
}

export interface HostedClientFilesTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface HostedClientFilesCatalog {
  readonly serverId: string;
  readonly generation: number;
  readonly tools: readonly HostedClientFilesTool[];
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class HostedClientFilesSession {
  private client?: Client;
  private registration?: HostedClientFilesRegistration;
  private catalog: HostedClientFilesCatalog = {
    serverId: '',
    generation: 0,
    tools: [],
  };
  private closed = false;
  // 【補足】register() を直列化するための Promise チェーン（重なった登録を 1 件ずつ処理する）。
  private registering: Promise<unknown> = Promise.resolve();
  // Bumped by unregister/close so a discovery still in flight cannot install
  // its client/catalog after a Disconnect; a later explicit registration
  // captures the new epoch and proceeds normally.
  // （unregister/close でインクリメントされる。これにより、実行中の探索（discovery）が
  // Disconnect 後にクライアントやカタログを設置できないようにする。後から明示的に行う
  // 登録は新しい epoch を取得して通常どおり進む。）
  private epoch = 0;

  get active(): boolean {
    return this.client !== undefined && !this.closed;
  }

  get generation(): number {
    return this.registration?.generation ?? 0;
  }

  /**
   * Connects to the relay and discovers the browser's tools. Overlapping
   * registrations are serialized so no loser's transport is orphaned, and the
   * previous client is dropped only after the new one has discovered its
   * tools — a refused dispatch leaves the working registration intact.
   *
   * 日本語
   * リレーに接続し、ブラウザーのツールを探索する。重なった登録は直列化されるため、
   * 負けた側のトランスポートが孤立することはない。また、以前のクライアントは新しい
   * クライアントがツール探索を終えた後にのみ破棄される — 拒否されたディスパッチは
   * 動作中の登録をそのまま残す。
   *
   * 【補足】戻り値は登録されたツール数。
   */
  async register(registration: HostedClientFilesRegistration): Promise<number> {
    // Capture the epoch at request time, not when the queued registration
    // starts executing: a Disconnect that lands while this registration is
    // still queued must invalidate it, which a later read would miss.
    // （epoch はキューに入った登録が実行を開始した時点ではなく、要求時点で取得する。
    // この登録がまだキュー内にある間に Disconnect が来たら無効化すべきであり、
    // 後で読むとそれを見逃してしまう。）
    const epoch = this.epoch;
    const run = this.registering.then(() =>
      this.registerSerial(registration, epoch),
    );
    this.registering = run.catch(() => {});
    return run;
  }

  private async registerSerial(
    registration: HostedClientFilesRegistration,
    epoch: number,
  ): Promise<number> {
    if (this.closed) throw new Error('Client files session is closed.');
    const transport = new StreamableHTTPClientTransport(
      new URL(registration.url),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${registration.token}` },
        },
      },
    );
    const client = new Client(
      { name: 'qwen-hosted-client-files', version: '1.0.0' },
      { capabilities: {} },
    );
    try {
      await client.connect(transport, {
        timeout: CLIENT_FILES_CONNECT_TIMEOUT_MS,
      });
      // Follow nextCursor up to the house page cap and enforce a catalog byte
      // cap before installing, mirroring the durable MCP runtime: a paginated
      // tools/list must not be silently truncated, and an oversized catalog
      // fails the registration closed instead of inflating every Turn.
      //
      // 日本語
      // nextCursor をこのコードベース共通のページ上限まで追いかけ、設置前にカタログのバイト上限を
      // 強制する（永続 MCP ランタイムと同じ）。ページ分割された tools/list を黙って
      // 切り詰めてはならず、大きすぎるカタログは毎 Turn を膨らませる代わりに
      // 登録を安全側（fail closed）で失敗させる。
      //
      // 【補足】cursors セットは同じカーソルが再び返る循環（cursor cycle）を検出して
      // 無限ループを防ぐためのもの。
      const tools: HostedClientFilesTool[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        if (cursors.size >= CLIENT_FILES_MAX_CATALOG_PAGES) {
          throw new Error('Client files catalog exceeds the page bound.');
        }
        const listed = await client.listTools(cursor ? { cursor } : undefined, {
          timeout: CLIENT_FILES_REQUEST_TIMEOUT_MS,
        });
        for (const tool of listed.tools) {
          const mapped: HostedClientFilesTool = {
            name: tool.name,
            ...(tool.description !== undefined
              ? { description: tool.description }
              : {}),
            inputSchema: (tool.inputSchema ?? {}) as Record<string, unknown>,
          };
          if (
            Buffer.byteLength(JSON.stringify([...tools, mapped])) >
            CLIENT_FILES_MAX_CATALOG_BYTES
          ) {
            throw new Error('Client files catalog exceeds the size bound.');
          }
          tools.push(mapped);
        }
        cursor = listed.nextCursor;
        if (cursor && cursors.has(cursor)) {
          throw new Error('Client files catalog cursor cycle.');
        }
        if (cursor) cursors.add(cursor);
      } while (cursor);
      // A close()/unregister() or a newer generation may have landed while
      // discovery was in flight; never install a client the session no longer
      // owns. The epoch check invalidates a registration that was already
      // awaiting discovery when Disconnect completed.
      //
      // 日本語
      // 探索中に close()/unregister() や新しい世代（generation）の登録が完了している
      // 可能性がある。セッションがもう所有していないクライアントは決して設置しない。
      // epoch チェックは、Disconnect 完了時点ですでに探索待ちだった登録を無効化する。
      if (this.closed || epoch !== this.epoch) {
        await client.close().catch(() => {});
        throw new Error('Client files session is closed.');
      }
      // 【補足】より新しい世代がすでに有効なら、古い登録は捨てて現行カタログのツール数を返す
      // （エラーにはしない）。
      if (this.active && this.generation > registration.generation) {
        await client.close().catch(() => {});
        return this.catalog.tools.length;
      }
      const previous = this.client;
      this.client = client;
      this.registration = registration;
      this.catalog = {
        serverId: registration.serverId,
        generation: registration.generation,
        tools,
      };
      if (previous) await previous.close().catch(() => {});
      return tools.length;
    } catch (cause) {
      await client.close().catch(() => {});
      throw cause;
    }
  }

  /** Drops the connection and catalog; idempotent. Invalidates any discovery
   * still in flight so it cannot reinstall the catalog after Disconnect.
   * （接続とカタログを破棄する。冪等。実行中の探索を無効化し、Disconnect 後に
   * カタログが再設置されないようにする。） */
  async unregister(): Promise<void> {
    this.epoch += 1;
    const client = this.client;
    this.client = undefined;
    this.registration = undefined;
    this.catalog = { serverId: '', generation: 0, tools: [] };
    if (client) await client.close().catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.unregister();
  }

  catalogs(): readonly HostedClientFilesCatalog[] {
    return this.active ? [this.catalog] : [];
  }

  // 【補足】モデルへ提示するツール宣言（Gemini 形式の FunctionDeclaration）を返す。
  // 名前は toolName() でハッシュ化された名前空間付きの名前になり、説明文の先頭に
  // MCP サーバー ID と元のツール名が付く。
  tools(): FunctionDeclaration[] {
    if (!this.active) return [];
    return this.catalog.tools.map((tool) => ({
      name: this.toolName(tool.name),
      description: `MCP server: ${JSON.stringify(this.catalog.serverId)}\nMCP tool: ${JSON.stringify(tool.name)}${tool.description ? `\n${tool.description}` : ''}`,
      parametersJsonSchema: tool.inputSchema,
    }));
  }

  /** Resolves a namespaced tool name to the browser's own tool name. （名前空間付きのツール名を、ブラウザー側の元のツール名へ解決する） */
  resolve(name: string): HostedClientFilesTool | undefined {
    if (!this.active) return undefined;
    return this.catalog.tools.find(
      (candidate) => this.toolName(candidate.name) === name,
    );
  }

  /** Calls one browser tool; the result is bounded like the worker MCP cap. （ブラウザーのツールを 1 つ呼び出す。結果サイズはワーカー MCP の上限と同様に制限される） */
  // 【補足】signal（AbortSignal）を渡すと、Turn の中断時に MCP 呼び出しもキャンセルされる。
  async invoke(
    tool: HostedClientFilesTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.client;
    if (!client || !this.active)
      throw new Error('Client files session is not connected.');
    const result = await client.callTool(
      { name: tool.name, arguments: args },
      undefined,
      { timeout: CLIENT_FILES_REQUEST_TIMEOUT_MS, signal },
    );
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (bytes > CLIENT_FILES_MAX_RESULT_BYTES)
      throw new Error('Client files tool result exceeds the byte cap.');
    return result;
  }

  // 【補足】serverId・世代・元のツール名から SHA-256 を取り、先頭 32 文字で `mcp_...` という名前を作る。
  // 世代が変わると名前も変わるため、古い登録のツール呼び出しが新しい登録に誤って届かない。
  private toolName(name: string): string {
    return `mcp_${digest([this.catalog.serverId, this.catalog.generation, name]).slice(0, 32)}`;
  }
}
