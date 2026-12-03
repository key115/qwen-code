// 【補足】このファイルの役割: ChannelLoopTools.ts の単体テスト。
//   - ChannelLoopMcpServer: チャネルのセッション内でエージェントに channel_loop_create/list/cancel と
//     アダプター独自ツールを提供するプロセス内 MCP サーバー。handleMessage() に JSON-RPC 2.0 の
//     メッセージ（tools/list, tools/call, ping, 通知）を直接渡し、返る応答オブジェクトを検証する。
//   - selectChannelToolsForSession: owner（所有チャネル）に応じてセッションに見せるツールを選ぶ関数。
// ツールの実処理（handler の create/list/cancel）は vi.fn() のモックで、引数の受け渡しだけを確認する。
// 実運用では AcpBridge.ts / DaemonChannelBridge.ts がエージェントから届いた MCP フレームをこのサーバーに渡す。
import { describe, expect, it, vi } from 'vitest';
import {
  ChannelLoopMcpServer,
  selectChannelToolsForSession,
} from './ChannelLoopTools.js';

describe('ChannelLoopMcpServer', () => {
  // 【補足】セッション ID 付きの tools/list で、組み込みの 3 ツールが返ること。
  // arrayContaining + objectContaining なので、順序や他のプロパティ（description 等）は問わない。
  it('lists channel loop tools for a session', async () => {
    const server = new ChannelLoopMcpServer({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { sessionId: 's-1' },
    );

    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'channel_loop_create' }),
          expect.objectContaining({ name: 'channel_loop_list' }),
          expect.objectContaining({ name: 'channel_loop_cancel' }),
        ]),
      },
    });
  });

  // 【補足】セッション ID が解決できないフレーム（context が空）の tools/list では、ツールを 1 つも返さないこと。
  // どのチャットのものか分からない状態で、ループ作成などのツールを LLM に見せないため。
  it('exposes no tools without a resolved session', async () => {
    const server = new ChannelLoopMcpServer({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      {},
    );

    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [] },
    });
  });

  // 【補足】tools/call の channel_loop_create が、context のセッション ID と検証済みの引数で handler.create に
  // 委譲され、戻り値の文字列が MCP の結果形式（content: [{ type: 'text', text }]）に包まれて返ること。
  // recurring を省略した場合は引数にも含めない（既定値の決定は handler 側に任せる）。
  it('routes create calls with the current channel session id', async () => {
    const create = vi.fn().mockResolvedValue('Loop job-1: * * * * *');
    const server = new ChannelLoopMcpServer({
      create,
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: {
            cron: '* * * * *',
            prompt: 'drink water',
          },
        },
      },
      { sessionId: 's-1' },
    );

    expect(create).toHaveBeenCalledWith('s-1', {
      cron: '* * * * *',
      prompt: 'drink water',
    });
    expect(response).toMatchObject({
      result: {
        content: [{ type: 'text', text: 'Loop job-1: * * * * *' }],
      },
    });
  });

  // 【補足】LLM が recurring を boolean ではなく文字列 'false' や数値 0 で渡しても、false（単発）と解釈すること。
  // it.each は配列の各値で同じテストを繰り返す（%s がテスト名に値を埋め込む）。
  it.each(['false', 0])(
    'treats serialized false recurring value %s as one-shot',
    async (recurring) => {
      const create = vi.fn().mockResolvedValue('Loop job-1: * * * * *');
      const server = new ChannelLoopMcpServer({
        create,
        list: vi.fn(),
        cancel: vi.fn(),
      });

      await server.handleMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'channel_loop_create',
            arguments: {
              cron: '* * * * *',
              prompt: 'drink water',
              recurring,
            },
          },
        },
        { sessionId: 's-1' },
      );

      expect(create).toHaveBeenCalledWith('s-1', {
        cron: '* * * * *',
        prompt: 'drink water',
        recurring: false,
      });
    },
  );

  // 【補足】同様に文字列 'true' や数値 1 は true（繰り返し）と解釈すること。
  it.each(['true', 1])(
    'treats serialized true recurring value %s as recurring',
    async (recurring) => {
      const create = vi.fn().mockResolvedValue('Loop job-1: * * * * *');
      const server = new ChannelLoopMcpServer({
        create,
        list: vi.fn(),
        cancel: vi.fn(),
      });

      await server.handleMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'channel_loop_create',
            arguments: {
              cron: '* * * * *',
              prompt: 'drink water',
              recurring,
            },
          },
        },
        { sessionId: 's-1' },
      );

      expect(create).toHaveBeenCalledWith('s-1', {
        cron: '* * * * *',
        prompt: 'drink water',
        recurring: true,
      });
    },
  );

  // 【補足】channel_loop_list が arguments 無しでも handler.list(セッション ID) に委譲され、結果テキストを返すこと。
  it('routes list calls with the current channel session id', async () => {
    const list = vi.fn().mockResolvedValue('No loops.');
    const server = new ChannelLoopMcpServer({
      create: vi.fn(),
      list,
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'channel_loop_list' },
      },
      { sessionId: 's-1' },
    );

    expect(list).toHaveBeenCalledWith('s-1');
    expect(response).toMatchObject({
      result: {
        content: [{ type: 'text', text: 'No loops.' }],
      },
    });
  });

  // 【補足】handler が { text, isError: true } を返した場合、MCP のツール結果に isError: true が付くこと。
  // JSON-RPC のエラーではなく「ツールは呼べたが失敗した」結果として LLM に伝わり、LLM が内容を読んで対処できる。
  it('marks handler failure text as an MCP tool error', async () => {
    const server = new ChannelLoopMcpServer({
      create: vi.fn().mockResolvedValue({
        text: 'Channel loops are not configured.',
        isError: true,
      }),
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'channel_loop_create',
          arguments: { cron: '* * * * *', prompt: 'drink water' },
        },
      },
      { sessionId: 's-1' },
    );

    expect(response).toMatchObject({
      result: {
        content: [{ type: 'text', text: 'Channel loops are not configured.' }],
        isError: true,
      },
    });
  });

  // 【補足】セッション ID が無い tools/call は、JSON-RPC の error ではなく isError 付きのツール結果
  // （'Missing channel session id.'）を返し、ハンドラーを一切呼ばないこと。不明なチャットで何も実行しないため。
  it('returns an isError tool result when sessionId is missing', async () => {
    const create = vi.fn();
    const server = new ChannelLoopMcpServer({
      create,
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'channel_loop_list' },
      },
      {},
    );

    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 5,
      result: {
        content: [{ type: 'text', text: 'Missing channel session id.' }],
        isError: true,
      },
    });
    expect(response).not.toHaveProperty('error');
    expect(create).not.toHaveBeenCalled();
  });

  // 【補足】フレームにセッション ID はあったがブリッジがチャネルに結び付けられなかった場合（carriedSessionId のみ）、
  // 「ID が無い」ではなく「このセッションにはチャネルツールの結び付けが無い」という別のメッセージになること。
  // 運用者が原因（ID 欠落か、結び付け失敗か）を区別できるようにするため。
  it('names the failed binding when the frame carried an unbound session id', async () => {
    const create = vi.fn();
    const server = new ChannelLoopMcpServer({
      create,
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'channel_loop_list' },
      },
      { carriedSessionId: 's-skip' },
    );

    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      result: {
        content: [
          {
            type: 'text',
            text: 'No channel tool binding is active for this session.',
          },
        ],
        isError: true,
      },
    });
    expect(response).not.toHaveProperty('error');
    expect(create).not.toHaveBeenCalled();
  });

  // 【補足】id を持たない JSON-RPC 通知（notification、例: notifications/initialized）には応答しない（undefined）こと。
  // JSON-RPC 2.0 の仕様で、通知に応答を返してはならないため。
  it('does not respond to JSON-RPC notifications', async () => {
    const server = new ChannelLoopMcpServer({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });

    await expect(
      server.handleMessage(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {},
      ),
    ).resolves.toBeUndefined();
  });

  // 【補足】MCP の ping には、セッション ID が無くても空の result を返すこと（接続の生存確認用）。
  // toStrictEqual なので余分なプロパティが無いことまで確認している。
  it('responds to JSON-RPC ping requests', async () => {
    const server = new ChannelLoopMcpServer({
      create: vi.fn(),
      list: vi.fn(),
      cancel: vi.fn(),
    });

    const response = await server.handleMessage(
      { jsonrpc: '2.0', id: 7, method: 'ping' },
      {},
    );

    expect(response).toStrictEqual({ jsonrpc: '2.0', id: 7, result: {} });
  });

  // 【補足】channel_loop_cancel の id は前後の空白を除いてから handler.cancel に渡すこと。
  // LLM が空白付きで ID を渡しても取り消せるようにするため。
  it('trims cancel ids before dispatch', async () => {
    const cancel = vi.fn().mockResolvedValue('Cancelled loop job-1.');
    const server = new ChannelLoopMcpServer({
      create: vi.fn(),
      list: vi.fn(),
      cancel,
    });

    await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'channel_loop_cancel',
          arguments: { id: '  job-1  ' },
        },
      },
      { sessionId: 's-1' },
    );

    expect(cancel).toHaveBeenCalledWith('s-1', 'job-1');
  });
});

// 【補足】アダプター（各チャネル実装、例: QQ）が登録する独自ツール（extraTools）を、組み込みのループツールと
// 同じ MCP サーバーで公開・実行する機能のテスト。
describe('ChannelLoopMcpServer adapter tools', () => {
  // 【補足】handler は組み込みツール用のダミー。tool() はアダプターツール定義（ChannelToolDefinition 相当）を作る
  // ヘルパーで、`as never` は型チェックを回避してテスト用の任意関数を handler として渡すためのキャスト。
  const handler = { create: vi.fn(), list: vi.fn(), cancel: vi.fn() };
  const tool = (name: string, run: (...args: never[]) => unknown) => ({
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {} },
    handler: run as never,
  });

  // 【補足】tools/list に組み込みツールとアダプターツールの両方が並び、アダプターツールは
  // name/description/inputSchema の MCP 形式で公開されること。
  it('merges adapter tools into tools/list', async () => {
    const server = new ChannelLoopMcpServer(handler, {
      extraTools: () => [
        tool('qq_recall_message', vi.fn()),
        tool('adapter_tool', vi.fn()),
      ],
    });

    const response = await server.handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { sessionId: 's-1' },
    );

    expect(response).toMatchObject({
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'channel_loop_create' }),
          expect.objectContaining({
            name: 'qq_recall_message',
            description: 'qq_recall_message description',
            inputSchema: { type: 'object', properties: {} },
          }),
          expect.objectContaining({ name: 'adapter_tool' }),
        ]),
      },
    });
  });

  // 【補足】アダプターツールの tools/call が、そのツールの handler に (arguments, { sessionId }) で渡され、
  // 戻り値の文字列がツール結果として返ること。
  it('dispatches adapter tools with the channel session id', async () => {
    const run = vi.fn().mockResolvedValue('Message recalled.');
    const server = new ChannelLoopMcpServer(handler, {
      extraTools: () => [tool('qq_recall_message', run)],
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'qq_recall_message',
          arguments: { message_id: 'M1' },
        },
      },
      { sessionId: 's-7' },
    );

    expect(run).toHaveBeenCalledWith(
      { message_id: 'M1' },
      { sessionId: 's-7' },
    );
    expect(response).toMatchObject({
      result: { content: [{ type: 'text', text: 'Message recalled.' }] },
    });
  });

  // 【補足】アダプターツールが { text, isError: true } を返した場合も、ツール結果に isError: true が付くこと。
  it('marks adapter tool failures as isError', async () => {
    const server = new ChannelLoopMcpServer(handler, {
      extraTools: () => [
        tool(
          'adapter_tool',
          vi.fn().mockResolvedValue({ text: 'allowlist-only', isError: true }),
        ),
      ],
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'adapter_tool', arguments: {} },
      },
      { sessionId: 's-1' },
    );

    expect(response).toMatchObject({
      result: {
        content: [{ type: 'text', text: 'allowlist-only' }],
        isError: true,
      },
    });
  });

  // 【補足】loopToolsEnabled が false を返すと組み込みの channel_loop_* は隠され、アダプターツールだけが残ること。
  // ループ機能が無い（handler 未設定の）ブリッジでもアダプターツール用にサーバーを使えるようにするため。
  it('hides loop tools while keeping adapter tools available', async () => {
    const server = new ChannelLoopMcpServer(handler, {
      extraTools: () => [tool('qq_recall_message', vi.fn())],
      loopToolsEnabled: () => false,
    });

    const response = await server.handleMessage(
      { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      { sessionId: 's-1' },
    );

    const tools = (response as { result: { tools: Array<{ name: string }> } })
      .result.tools;
    expect(tools.map((entry) => entry.name)).toEqual(['qq_recall_message']);
  });

  // 【補足】loopToolsEnabled はセッション ID ごとに判定されること。'no-loops' セッションだけ
  // ループツールが見えず、アダプターツールはどちらのセッションでも見える。
  it('tells loops-enabled intent apart per session', async () => {
    const server = new ChannelLoopMcpServer(handler, {
      extraTools: () => [tool('qq_recall_message', vi.fn())],
      loopToolsEnabled: (sessionId) => sessionId !== 'no-loops',
    });

    const list = async (sessionId: string) => {
      const response = await server.handleMessage(
        { jsonrpc: '2.0', id: 5, method: 'tools/list' },
        { sessionId },
      );
      return (
        response as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((entry) => entry.name);
    };

    expect(await list('s-1')).toContain('channel_loop_create');
    expect(await list('no-loops')).not.toContain('channel_loop_create');
    expect(await list('no-loops')).toContain('qq_recall_message');
  });

  // 【補足】組み込みにもアダプターにも無いツール名の呼び出しは、ツール結果ではなく JSON-RPC の error になること
  // （dispatch で投げた例外が handleMessage で -32603 のエラー応答に変換される）。
  it('reports unknown tool names as JSON-RPC errors', async () => {
    const server = new ChannelLoopMcpServer(handler, {
      extraTools: () => [],
    });

    const response = await server.handleMessage(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'nope', arguments: {} },
      },
      { sessionId: 's-1' },
    );

    expect(response).toMatchObject({
      error: { message: 'Unknown channel loop tool: nope' },
    });
  });
});

// 【補足】selectChannelToolsForSession のテスト。1 つのブリッジが複数チャネル（bot-a, bot-b など）を扱うとき、
// 各セッションに見せるアダプターツールを owner で選び分けるロジックを検証する。
describe('selectChannelToolsForSession', () => {
  // 【補足】テスト用ツール定義を作るヘルパー。owner が undefined なら owner プロパティ自体を付けない
  // （`...(cond ? {} : { owner })` は条件付きでプロパティを追加するスプレッド構文の定番パターン）。
  // description に owner を含め、どちらの定義が選ばれたかを判別できるようにしている。
  const tool = (name: string, owner: string | undefined) => ({
    name,
    description: owner ? `${name} owned by ${owner}` : `${name} global`,
    inputSchema: { type: 'object', properties: {} },
    ...(owner === undefined ? {} : { owner }),
    handler: async () => name,
  });

  // 【補足】owner 付きツールはそのチャネルのセッションにだけ見え、owner 無しのツール（c）は全員に見えること。
  it('offers owned tools only to their channel', () => {
    const tools = [
      tool('a', 'bot-a'),
      tool('b', 'bot-b'),
      tool('c', undefined),
    ];
    expect(
      selectChannelToolsForSession(tools, 'bot-a').map((entry) => entry.name),
    ).toEqual(['a', 'c']);
    expect(
      selectChannelToolsForSession(tools, 'bot-b').map((entry) => entry.name),
    ).toEqual(['b', 'c']);
  });

  // 【補足】owner（チャネル名）が分からないセッションには、owner 付きのツールを一切見せないこと。
  it('hides owned tools from a session with no owner', () => {
    const tools = [tool('a', 'bot-a'), tool('c', undefined)];
    expect(
      selectChannelToolsForSession(tools, undefined).map((entry) => entry.name),
    ).toEqual(['c']);
  });

  // 【補足】同名の owner 無しツールと owner 付きツールがある場合、所有チャネル（bot-a）には owner 付き版だけ、
  // 他チャネル（bot-b）には owner 無し版だけが見え、どちらのセッションでも同名ツールが 2 つ並ばないこと。
  it('lets the owning channel shadow an ownerless tool of the same name', () => {
    const ownerless = tool('shared', undefined);
    const owned = tool('shared', 'bot-a');
    const forOwner = selectChannelToolsForSession([ownerless, owned], 'bot-a');
    expect(forOwner).toHaveLength(1);
    expect(forOwner[0]?.description).toBe('shared owned by bot-a');

    const forOther = selectChannelToolsForSession([ownerless, owned], 'bot-b');
    expect(forOther).toHaveLength(1);
    expect(forOther[0]?.description).toBe('shared global');
  });
});
