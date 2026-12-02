// 【補足】このファイルの役割: チャネルのセッション内でエージェントが使える MCP（Model Context Protocol）
// ツールを提供する、プロセス内の小さな MCP サーバー（ChannelLoopMcpServer）。
// - 組み込みツール: channel_loop_create / channel_loop_list / channel_loop_cancel（定期プロンプトの予約管理）。
//   加えて、アダプターが登録した独自ツール（ChannelToolDefinition）も同じサーバーで公開する。
// - JSON-RPC 2.0 のメッセージ（initialize, tools/list, tools/call, ping）を handleMessage() で処理する。
//   ネットワークのサーバーではなく、ブリッジ（AcpBridge.ts / DaemonChannelBridge.ts）が
//   エージェント側から転送されてきた MCP フレームをこのクラスに渡して応答を返す（client MCP over WS）。
// - 生成: AcpBridge.ts と DaemonChannelBridge.ts の `this.channelLoopMcpServer ??= new ChannelLoopMcpServer(...)`。
//   ツールの実処理（handler）は ChannelBase 側のループコントローラーにつながる。
import type {
  ChannelLoopToolCreateInput,
  ChannelLoopToolHandler,
  ChannelLoopToolResult,
  ChannelToolDefinition,
} from './ChannelAgentBridge.js';

// 【補足】ブリッジとエージェント間の取り決めとなる名前・メソッド名の定数。
// - CHANNEL_LOOP_MCP_SERVER_NAME: エージェントに見える MCP サーバー名
// - CLIENT_MCP_MESSAGE_METHOD: エージェントからクライアント側 MCP サーバーへ JSON-RPC フレームを運ぶ拡張メソッド
// - SESSION_MCP_RUNTIME_ADD/REMOVE_METHOD: セッションに MCP サーバーを実行時に追加/削除する拡張メソッド
// - CLIENT_MCP_OVER_WS_CONFIG_FLAG: MCP サーバー設定に付ける印。「実体はクライアント側にあり、
//   フレームを接続経由で中継する」ことを示す（packages/cli/src/serve/acp-http/client-mcp-sender-registry.ts でも参照）
export const CHANNEL_LOOP_MCP_SERVER_NAME = 'channel_loop';
export const CLIENT_MCP_MESSAGE_METHOD = 'qwen/control/client_mcp/message';
export const SESSION_MCP_RUNTIME_ADD_METHOD =
  'qwen/control/session/mcp/runtime-add';
export const SESSION_MCP_RUNTIME_REMOVE_METHOD =
  'qwen/control/session/mcp/runtime-remove';
export const CLIENT_MCP_OVER_WS_CONFIG_FLAG = '__clientMcpOverWs';

// 【補足】JSON-RPC メッセージを緩く表す型（キーが文字列、値が任意のオブジェクト）。
export type JsonRpcMessage = Record<string, unknown>;

// 【補足】受け取ったフレームの文脈。sessionId はブリッジがフレームを結び付けたチャネルのセッション ID。
export interface ChannelLoopMcpContext {
  sessionId?: string;
  /**
   * Session id the frame named that the bridge could not bind to a channel
   * server. Present only when `sessionId` is absent, so the tool result can
   * name the failed binding instead of a missing id.
   *
   * 日本語
   * フレームが指定したものの、ブリッジがチャネルサーバーに結び付けられなかったセッション ID。
   * `sessionId` が無いときだけ存在し、ツール結果で「ID が無い」ではなく「結び付けに失敗した」ことを
   * 示せるようにする。
   */
  carriedSessionId?: string;
}

// 【補足】以下 3 つは MCP の tools/list で返すツール定義（名前・説明・入力の JSON Schema）。
// description や inputSchema の文言はそのまま LLM に渡り、ツールの使い方の説明になる。
// channel_loop_create: 現在のチャットに定期プロンプトを予約する（cron_create の代わりに使うよう指示している）。
const createTool = {
  name: 'channel_loop_create',
  description:
    'Create a recurring proactive reminder or scheduled prompt for the current channel chat. Use this in channel sessions instead of cron_create.',
  inputSchema: {
    type: 'object',
    properties: {
      cron: {
        type: 'string',
        description:
          'Standard 5-field cron expression in local time, for example "*/5 * * * *".',
      },
      prompt: {
        type: 'string',
        description:
          'The message or instruction to run and proactively push to this channel chat.',
      },
      recurring: {
        type: 'boolean',
        description: 'Whether the loop recurs. Defaults to true.',
      },
    },
    required: ['cron', 'prompt'],
  },
};

// 【補足】channel_loop_list: 現在のチャットのループ一覧。
const listTool = {
  name: 'channel_loop_list',
  description: 'List proactive loops for the current channel chat.',
  inputSchema: { type: 'object', properties: {} },
};

// 【補足】channel_loop_cancel: ID を指定してループを取り消す。
const cancelTool = {
  name: 'channel_loop_cancel',
  description: 'Cancel a proactive loop for the current channel chat.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Loop id to cancel.' },
    },
    required: ['id'],
  },
};

export const CHANNEL_LOOP_MCP_TOOLS = [createTool, listTool, cancelTool];

/**
 * Adapter tools one session may see. A tool with an owner is visible only to
 * that channel's sessions; an ownerless tool is visible to everyone except
 * where an owner declared the same name, so a session never sees two tools
 * under one name and the owning channel's handler always wins.
 *
 * 日本語
 * 1 つのセッションに見せてよいアダプターツールを選ぶ。owner（所有チャネル）付きのツールは
 * そのチャネルのセッションにだけ見える。owner 無しのツールは、同名のツールを owner が宣言している
 * 場合を除き全員に見える。こうして 1 つのセッションが同じ名前のツールを 2 つ見ることはなく、
 * 所有チャネルのハンドラーが常に優先される。
 * 【補足】呼び出し元: AcpBridge.ts / DaemonChannelBridge.ts（セッションのチャネル名を owner に渡す）。
 */
export function selectChannelToolsForSession(
  tools: ChannelToolDefinition[],
  owner: string | undefined,
): ChannelToolDefinition[] {
  const owned =
    owner === undefined ? [] : tools.filter((tool) => tool.owner === owner);
  const ownedNames = new Set(owned.map((tool) => tool.name));
  return [
    ...owned,
    ...tools.filter(
      (tool) => tool.owner === undefined && !ownedNames.has(tool.name),
    ),
  ];
}

export interface ChannelLoopMcpServerOptions {
  /**
   * Adapter-owned tools for one session. Session-aware because a bridge may
   * serve several channels, each registering its own tools under the same
   * names; the bridge filters by the session's channel.
   *
   * 日本語
   * 1 セッション分のアダプター所有ツール。セッションに応じて変わるのは、1 つのブリッジが複数の
   * チャネルを扱い、それぞれが同じ名前で独自ツールを登録し得るため。ブリッジがセッションのチャネルで
   * 絞り込む。
   */
  extraTools?: (sessionId: string) => ChannelToolDefinition[];
  /**
   * Whether the built-in channel_loop_* tools are available for a session.
   * Used by bridges that create the server for adapter tools while the loop
   * handler is absent, or that disable loops per session.
   *
   * 日本語
   * 組み込みの channel_loop_* ツールをそのセッションで使えるか。ループのハンドラーが無いまま
   * アダプターツールのためにサーバーを作るブリッジや、セッション単位でループを無効にするブリッジが使う。
   */
  loopToolsEnabled?: (sessionId: string) => boolean;
}

// 【補足】MCP サーバー本体。constructor の `private readonly handler` はパラメータプロパティ
// （引数宣言だけでフィールド定義と代入を兼ねる TS の構文）。handler が channel_loop_* の実処理を担う。
export class ChannelLoopMcpServer {
  constructor(
    private readonly handler: ChannelLoopToolHandler,
    private readonly options: ChannelLoopMcpServerOptions = {},
  ) {}

  private extraTools(sessionId: string): ChannelToolDefinition[] {
    return this.options.extraTools?.(sessionId) ?? [];
  }

  // 【補足】tools/list の中身。組み込みループツール（無効化されていなければ）+ アダプターツール。
  // アダプターツールは handler/owner など内部用のプロパティを除き、MCP の形（name/description/inputSchema）に変換する。
  private listTools(sessionId: string): unknown[] {
    const loopTools =
      this.options.loopToolsEnabled?.(sessionId) === false
        ? []
        : CHANNEL_LOOP_MCP_TOOLS;
    return [
      ...loopTools,
      ...this.extraTools(sessionId).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    ];
  }

  // 【補足】JSON-RPC メッセージ 1 件を処理して応答を返す（ブリッジから呼ばれる入口）。
  // - id が無いメッセージは通知（notification）なので応答しない（undefined を返す）
  // - 処理中の例外は JSON-RPC のエラー応答（-32603 = Internal error）に変換する
  async handleMessage(
    message: JsonRpcMessage,
    context: ChannelLoopMcpContext,
  ): Promise<JsonRpcMessage | undefined> {
    const id = message['id'];
    if (id === undefined || id === null) {
      return undefined;
    }

    try {
      const result = await this.dispatch(message, context);
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  // 【補足】メソッド名で振り分ける。initialize ではプロトコルバージョンと「tools 機能あり」を返す。
  private async dispatch(
    message: JsonRpcMessage,
    context: ChannelLoopMcpContext,
  ): Promise<unknown> {
    switch (message['method']) {
      case 'initialize':
        return {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: CHANNEL_LOOP_MCP_SERVER_NAME, version: '0.0.1' },
        };
      case 'tools/list':
        // A frame without a session cannot be resolved to a channel chat, so
        // it must not see any channel tool — the built-in loop tools included.
        // セッションの無いフレームはチャネルのチャットに解決できないため、組み込みのループツールを含め
        // どのチャネルツールも見せてはならない。
        return {
          tools: context.sessionId ? this.listTools(context.sessionId) : [],
        };
      case 'tools/call':
        return this.callTool(message['params'], context);
      case 'ping':
        return {};
      default:
        throw new Error(`Method not found: ${String(message['method'])}`);
    }
  }

  // 【補足】tools/call の処理。手順:
  //   1. セッション ID が無ければツールエラー（isError: true）として返す（何も実行しない）
  //   2. params から name と arguments を取り出す（arguments がオブジェクトでなければ空扱い）
  //   3. 同名のアダプターツールがあれば優先して実行（所有チャネルのハンドラーが勝つ）
  //   4. なければ組み込みの create/list/cancel を handler に委譲。未知の名前は例外 → JSON-RPC エラー
  private async callTool(
    rawParams: unknown,
    context: ChannelLoopMcpContext,
  ): Promise<unknown> {
    if (!context.sessionId) {
      // A tool call that resolves to no session must fail as a tool result,
      // not as a transport error: nothing may execute on an unknown chat. A
      // frame that named a known-but-unbound session failed to bind, which is
      // a different operator-facing problem from a frame with no id at all.
      // セッションに解決できないツール呼び出しは、転送エラーではなくツール結果として失敗させなければ
      // ならない: 不明なチャットに対しては何も実行してはならない。既知だが未結合のセッションを指定した
      // フレームは結び付けに失敗したのであり、ID がまったく無いフレームとは運用者にとって別の問題である。
      return this.toolErrorPayload(
        context.carriedSessionId
          ? 'No channel tool binding is active for this session.'
          : 'Missing channel session id.',
      );
    }
    if (typeof rawParams !== 'object' || rawParams === null) {
      throw new Error('Invalid tools/call params.');
    }
    const params = rawParams as Record<string, unknown>;
    const name = params['name'];
    const args =
      typeof params['arguments'] === 'object' && params['arguments'] !== null
        ? (params['arguments'] as Record<string, unknown>)
        : {};

    let toolResult: string | ChannelLoopToolResult;
    const extra = this.extraTools(context.sessionId).find(
      (tool) => tool.name === name,
    );
    if (extra) {
      toolResult = await extra.handler(args, { sessionId: context.sessionId });
      return this.toolResultPayload(toolResult);
    }
    switch (name) {
      case createTool.name:
        toolResult = await this.handler.create(
          context.sessionId,
          readCreateInput(args),
        );
        break;
      case listTool.name:
        toolResult = await this.handler.list(context.sessionId);
        break;
      case cancelTool.name:
        toolResult = await this.handler.cancel(context.sessionId, readId(args));
        break;
      default:
        throw new Error(`Unknown channel loop tool: ${String(name)}`);
    }
    return this.toolResultPayload(toolResult);
  }

  // 【補足】ハンドラーの戻り値（文字列 or { text, isError }）を MCP の CallToolResult 形式
  // （content: [{ type: 'text', text }]、失敗時は isError: true）に変換する。
  private toolResultPayload(
    toolResult: string | ChannelLoopToolResult,
  ): Record<string, unknown> {
    const result =
      typeof toolResult === 'string' ? { text: toolResult } : toolResult;
    return {
      content: [{ type: 'text', text: result.text }],
      ...(result.isError ? { isError: true } : {}),
    };
  }

  private toolErrorPayload(text: string): Record<string, unknown> {
    return { content: [{ type: 'text', text }], isError: true };
  }
}

// 【補足】LLM から渡された引数の検証。cron と prompt は空でない文字列必須（前後の空白は除去）。
// LLM は型を間違えることがあるので、recurring は文字列 'true'/'false' や 1/0 も受け付ける（readRecurring）。
// 解釈できない値は undefined として省略し、既定値（繰り返し）に任せる。
function readCreateInput(
  args: Record<string, unknown>,
): ChannelLoopToolCreateInput {
  const cron = args['cron'];
  const prompt = args['prompt'];
  if (typeof cron !== 'string' || cron.trim().length === 0) {
    throw new Error('cron must be a non-empty string.');
  }
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    throw new Error('prompt must be a non-empty string.');
  }
  const recurring = readRecurring(args['recurring']);
  return {
    cron: cron.trim(),
    prompt: prompt.trim(),
    ...(recurring !== undefined ? { recurring } : {}),
  };
}

function readRecurring(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'false' || value === 0) return false;
  if (value === 'true' || value === 1) return true;
  return undefined;
}

function readId(args: Record<string, unknown>): string {
  const id = args['id'];
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error('id must be a non-empty string.');
  }
  return id.trim();
}
