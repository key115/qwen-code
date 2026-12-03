/**
 * The browser side of the local-files bridge: a minimal MCP server that answers
 * the daemon's reverse-channel JSON-RPC and executes every call against the
 * user-granted directory.
 *
 * Hand-rolled rather than the MCP SDK — the daemon's client only drives
 * initialize / tools/list / tools/call (plus prompts/resources probes, which
 * get empty answers), and pulling the SDK into the browser bundle for four
 * methods is not a trade worth making.
 *
 * The handshake must be idempotent: one `mcp_register` drives a full discovery
 * pass per registration target, so a session-bound bridge is initialized more
 * than once (measured: 2 handshakes for one session).
 *
 * 日本語
 * ローカルファイルブリッジのブラウザ側: デーモンから逆方向チャネル（reverse channel）で届く
 * JSON-RPC に応答し、すべての呼び出しをユーザーが許可したディレクトリに対して実行する、
 * 最小限の MCP サーバー。
 *
 * MCP SDK を使わず手書きしている — デーモン側のクライアントが送ってくるのは
 * initialize / tools/list / tools/call だけ（加えて prompts/resources の存在確認があるが、
 * 空の応答で済む）なので、4 つのメソッドのために SDK をブラウザバンドルに含めるのは割に合わない。
 *
 * ハンドシェイクは冪等（idempotent: 何度実行しても同じ結果）でなければならない:
 * 1 回の `mcp_register` が登録対象ごとに完全な探索（discovery）を 1 回ずつ行うので、
 * セッションに紐づいたブリッジは複数回 initialize される（実測: 1 セッションで 2 回）。
 *
 * 【補足】このファイルの役割:
 * 通常の MCP サーバーは「AI 側（クライアント）がサーバープロセスに接続する」形だが、
 * ここでは逆に、ブラウザ上の Web Shell が MCP サーバーとして振る舞い、デーモン（qwen serve）の
 * MCP クライアントからの要求に答える。通信路は bridge-client.ts（WebSocket /acp）または
 * managed-client-files-bridge.ts（HTTP + SSE）が担い、このクラスは「JSON-RPC メッセージ 1 件 → 応答 1 件」
 * の変換だけを行う。実際のファイル操作は local-directory.ts の LocalDirectory に委譲する。
 * 公開するツール: list_directory / read_file / write_file / search_files。
 * 生成元: useLocalFilesBridge.ts / useManagedLocalFilesBridge.ts で
 * `new LocalFilesMcpServer(new LocalDirectory(handle))` として作られる。
 */

import type {
  LocalListResult,
  LocalReadResult,
  LocalSearchResult,
  LocalWriteResult,
} from './local-directory.js';
import { LocalDirectoryError } from './local-directory.js';

// 【補足】デーモンに登録する MCP サーバー名。エージェント側からはこの名前のサーバーの
// ツールとして見える。bridge-client.ts の mcp_register フレームでも使われる。
export const LOCAL_FILES_SERVER_NAME = 'local-files';
export const LOCAL_FILES_SERVER_VERSION = '1.0.0';
/** Fallback when the client does not state one; we echo whatever it sends. */
// （上の JSDoc の訳）クライアントがプロトコルバージョンを指定しない場合のフォールバック。指定があればそのまま返す。
export const LOCAL_FILES_PROTOCOL_VERSION = '2024-11-05';

// 【補足】JSON-RPC 2.0 のリクエスト/通知。id が無い（または null）ものは通知（notification）で、
// 応答を返してはいけない。外部から来る値なので全フィールドを optional にして、実行時に検証する。
export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
}

// 【補足】JSON-RPC 2.0 の応答。成功時は result、失敗時は error のどちらか一方を持つ。
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

/** The slice of {@link LocalDirectory} this server drives. */
// （上の JSDoc の訳）このサーバーが使う LocalDirectory の機能の一部分。
// 【補足】インターフェースに切り出すことで、テストではメモリ上の偽ファイルシステムを渡せる。
export interface LocalFilesFs {
  readonly name: string;
  list(path: string, limit?: number): Promise<LocalListResult>;
  read(path: string, offset?: number, limit?: number): Promise<LocalReadResult>;
  write(path: string, content: string): Promise<LocalWriteResult>;
  search(
    pattern: string,
    options?: { path?: string; maxFiles?: number; maxBytes?: number },
  ): Promise<LocalSearchResult>;
}

// 【補足】tools/list で返す MCP ツール定義。inputSchema は JSON Schema で、
// LLM はこれを見て引数を組み立てる。
interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// 【補足】各ツールで共通の path 引数のスキーマ。description は LLM へのプロンプトの一部になる。
const PATH_PROPERTY = {
  type: 'string',
  description:
    'Path relative to the granted directory. Absolute paths, ".." and backslashes are rejected.',
};

// 【補足】公開する 4 つのツール定義を作る。rootName（許可されたフォルダ名）を説明文に埋め込み、
// 「これはデーモンのワークスペースではなくユーザー自身のマシン上のファイルだ」と LLM に明示する。
// これが無いと、モデルが組み込みの read_file 等（デーモン側ファイル）と混同する恐れがある。
// write_file は部分編集ができず全体上書きなので、「先に読んでから全内容を書く」よう説明で誘導している。
function buildTools(rootName: string): ToolDefinition[] {
  const where = `These files live on the USER'S OWN MACHINE (the browser side of the bridge), not in the daemon workspace. The granted directory is "${rootName}".`;
  return [
    {
      name: 'list_directory',
      description: `List one directory of the user's local filesystem. ${where}`,
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            ...PATH_PROPERTY,
            description: `${PATH_PROPERTY.description} Empty or "." lists the granted root.`,
          },
          limit: {
            type: 'number',
            description: 'Maximum entries to return (capped by the bridge).',
          },
        },
      },
    },
    {
      name: 'read_file',
      description: `Read a text file from the user's local filesystem. ${where}`,
      inputSchema: {
        type: 'object',
        properties: {
          path: PATH_PROPERTY,
          offset: {
            type: 'number',
            description: '0-based first line to return.',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of lines to return.',
          },
        },
        required: ['path'],
      },
    },
    {
      name: 'write_file',
      description: `Overwrite (or create) one text file on the user's local filesystem. Intermediate directories are created. There is no partial-edit tool: read the file first, then write its full new content. ${where}`,
      inputSchema: {
        type: 'object',
        properties: {
          path: PATH_PROPERTY,
          content: {
            type: 'string',
            description: 'Full new content of the file.',
          },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'search_files',
      description: `Case-sensitive literal substring search across text files of the user's local filesystem (not a regex). Reports the scan budget it used, and says so when it stopped early. ${where}`,
      inputSchema: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Literal substring to look for.',
          },
          path: {
            ...PATH_PROPERTY,
            description: `${PATH_PROPERTY.description} Empty searches the whole granted directory.`,
          },
          maxFiles: { type: 'number' },
          maxBytes: { type: 'number' },
        },
        required: ['pattern'],
      },
    },
  ];
}

// 【補足】MCP の tools/call 成功結果（テキスト 1 件）を作る。
function textResult(text: string): { content: Array<Record<string, unknown>> } {
  return { content: [{ type: 'text', text }] };
}

// 【補足】MCP のツールエラー結果。isError: true を付けると、プロトコルエラーではなく
// 「ツールは実行されたが失敗した」として LLM に理由が見える。
function errorResult(message: string): {
  content: Array<Record<string, unknown>>;
  isError: true;
} {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Keeps the -32601 mapping in one place instead of a bare throw. */
// （上の JSDoc の訳）-32601（Method not found）への対応付けを、素の throw ではなく 1 か所にまとめるための例外クラス。
class MethodNotFound extends Error {}

// 【補足】以下は外部入力（unknown）を安全に取り出すための小さなヘルパー群。
// オブジェクトでなければ空オブジェクト、型が違えば undefined を返し、例外を投げない。
function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function paramsOf(message: JsonRpcRequest): Record<string, unknown> {
  return recordOf(message.params);
}

function stringParam(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key];
  return typeof value === 'string' ? value : undefined;
}

function numberParam(
  params: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = params[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

// 【補足】list_directory の結果を LLM が読みやすいテキストにする。
// 例: "dir   src/" / "file  1234  README.md"。上限で打ち切った場合は注記を付ける。
function formatListing(result: LocalListResult): string {
  if (result.entries.length === 0) return '(empty directory)';
  const lines = result.entries.map((entry) =>
    entry.kind === 'directory'
      ? `dir   ${entry.path}/`
      : `file  ${entry.size === undefined ? '?' : entry.size}  ${entry.path}`,
  );
  if (result.truncated) {
    lines.push(
      `(listing stopped at ${result.limit} entries; narrow the path to see the rest)`,
    );
  }
  return lines.join('\n');
}

// 【補足】search_files の結果をテキスト化する。ヒット行（"パス:行番号: 内容"）に加え、
// どれだけ走査したか（ファイル数・バイト数・スキップ数）と、途中打ち切りの理由を必ず添える。
function formatHits(result: LocalSearchResult): string {
  const lines = result.hits.map(
    (hit) => `${hit.path}:${hit.line}: ${hit.text.trim()}`,
  );
  // Naming the skips matters most when there are no hits: otherwise "no match"
  // hides that part of the tree was never opened.
  // 日本語
  // スキップしたファイル数を明示することは、ヒットが 0 件のときに最も重要: そうしないと
  // 「一致なし」が、ツリーの一部を開いてすらいない事実を隠してしまう。
  const skipped =
    result.filesSkipped > 0
      ? `, skipped ${result.filesSkipped} (binary or over the read limit)`
      : '';
  const dirs = result.dirsScanned > 0 ? `, ${result.dirsScanned} dir(s)` : '';
  const budget = `scanned ${result.filesScanned} file(s), ${result.bytesScanned} bytes${dirs}${skipped}`;
  const note = result.truncated
    ? `\n(stopped early: hit the ${result.truncatedBy} budget after ${budget})`
    : '';
  if (result.hits.length === 0) {
    // A truncated scan with zero hits is not "the pattern does not exist":
    // without the note the model would act on a false negative.
    // 日本語
    // 打ち切られた走査でヒット 0 件は「パターンが存在しない」ことを意味しない:
    // 注記が無いと、モデルは偽陰性（false negative）を信じて行動してしまう。
    return `No match for "${result.pattern}" (${budget}).${note}`;
  }
  return `${lines.join('\n')}\n\n${result.hits.length} hit(s), ${budget}.${note}`;
}

// 【補足】MCP サーバー本体。コンストラクタ引数の `private readonly fs` は TypeScript の
// パラメータプロパティ（引数宣言と同時にフィールド定義・代入を行う省略記法）。
export class LocalFilesMcpServer {
  constructor(private readonly fs: LocalFilesFs) {}

  /**
   * Answer one inbound JSON-RPC message. Returns `undefined` for notifications,
   * which must not be replied to.
   *
   * 日本語
   * 受信した JSON-RPC メッセージ 1 件に応答する。通知（notification）には応答してはいけないので
   * `undefined` を返す。
   *
   * 【補足】呼び出し元: bridge-client.ts の LocalFilesBridge.answerRpc()、
   * managed-client-files-bridge.ts。エラーの扱い:
   * - LocalDirectoryError（ファイルが無い等）→ 正常応答の中のツールエラー（isError: true）
   * - 未知のメソッド → JSON-RPC エラー -32601
   * - それ以外の想定外エラー → JSON-RPC エラー -32603（Internal error）
   */
  async handle(message: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    const id = message.id === undefined ? null : message.id;
    const isNotification = message.id === undefined || message.id === null;
    const method = message.method;

    if (isNotification) {
      // `notifications/initialized` and friends need no reply.
      // `notifications/initialized` などの通知には応答不要。
      return undefined;
    }

    try {
      const result = await this.dispatch(method, paramsOf(message));
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (err instanceof LocalDirectoryError) {
        // A filesystem problem is a TOOL result, not a protocol error, so the
        // model sees the reason and can act on it.
        // 日本語
        // ファイルシステムの問題はプロトコルエラーではなく「ツールの結果」として返す。
        // そうすればモデルが理由を読んで対処できる。
        return { jsonrpc: '2.0', id, result: errorResult(err.message) };
      }
      if (err instanceof MethodNotFound) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${err.message}` },
        };
      }
      const unknown = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: unknown },
      };
    }
  }

  // 【補足】メソッド名ごとに処理を振り分ける。prompts/resources 系は機能を持たないので空リストを返す
  // （デーモンの MCP クライアントが探索時に問い合わせてくるため、エラーにすると登録が失敗しうる）。
  private async dispatch(
    method: string | undefined,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      // 【補足】MCP の初期化ハンドシェイク。クライアントが要求したプロトコルバージョンをそのまま返し、
      // tools 機能だけを持つことを宣言する。instructions はモデル向けの説明文。
      case 'initialize': {
        const requested = stringParam(params, 'protocolVersion');
        return {
          protocolVersion: requested ?? LOCAL_FILES_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: LOCAL_FILES_SERVER_NAME,
            version: LOCAL_FILES_SERVER_VERSION,
          },
          instructions: `The "${this.fs.name}" directory is on the user's own machine, reachable only through these tools. Paths are relative to that directory.`,
        };
      }
      case 'tools/list':
        return { tools: buildTools(this.fs.name) };
      case 'tools/call':
        return this.callTool(
          stringParam(params, 'name') ?? '',
          recordOf(params['arguments']),
        );
      case 'prompts/list':
        return { prompts: [] };
      case 'resources/list':
        return { resources: [] };
      case 'resources/templates/list':
        return { resourceTemplates: [] };
      case 'ping':
        return {};
      default:
        throw new MethodNotFound(String(method ?? '(none)'));
    }
  }

  // 【補足】tools/call の実体。ツール名で分岐し、引数を検証してから LocalDirectory を呼ぶ。
  // 必須引数が欠けている場合は例外ではなく errorResult で LLM に理由を返す。
  private async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      switch (name) {
        case 'list_directory': {
          const listing = await this.fs.list(
            stringParam(args, 'path') ?? '',
            numberParam(args, 'limit'),
          );
          return textResult(formatListing(listing));
        }
        case 'read_file': {
          const path = stringParam(args, 'path');
          if (path === undefined) {
            return errorResult('`path` is required.');
          }
          const result = await this.fs.read(
            path,
            numberParam(args, 'offset') ?? 0,
            numberParam(args, 'limit'),
          );
          const note = result.truncated
            ? `\n\n(showing ${result.returnedLines} of ${result.totalLines} lines; pass ` +
              '`offset`/`limit` to page further)'
            : '';
          return textResult(`${result.content}${note}`);
        }
        case 'write_file': {
          const path = stringParam(args, 'path');
          const content = stringParam(args, 'content');
          if (path === undefined) {
            return errorResult('`path` is required.');
          }
          if (content === undefined) {
            return errorResult(
              '`content` is required. write_file replaces the whole file, so pass its complete new content.',
            );
          }
          const result: LocalWriteResult = await this.fs.write(path, content);
          return textResult(
            `${result.created ? 'Created' : 'Wrote'} ${result.path} (${result.bytes} bytes) on the user's machine.`,
          );
        }
        // 【補足】`...(cond ? {} : { key })` はスプレッド構文で「値があるときだけプロパティを含める」書き方。
        // undefined のプロパティを明示的に入れないことで、search() 側の既定値（`??`）が効くようにしている。
        case 'search_files': {
          const pattern = stringParam(args, 'pattern');
          if (pattern === undefined || pattern === '') {
            return errorResult('`pattern` is required and must not be empty.');
          }
          const path = stringParam(args, 'path');
          const result = await this.fs.search(pattern, {
            ...(path === undefined ? {} : { path }),
            ...(numberParam(args, 'maxFiles') === undefined
              ? {}
              : { maxFiles: numberParam(args, 'maxFiles') }),
            ...(numberParam(args, 'maxBytes') === undefined
              ? {}
              : { maxBytes: numberParam(args, 'maxBytes') }),
          });
          return textResult(formatHits(result));
        }
        default:
          return errorResult(`Unknown tool "${name}".`);
      }
    } catch (err) {
      if (err instanceof LocalDirectoryError) return errorResult(err.message);
      throw err;
    }
  }
}
