/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ToolSearchIndex } from '../../../codemode/tool-search.js';
import { McpListTool } from '../mcp-list-tool.js';
import { McpGetTool } from '../mcp-get-tool.js';

// 【補足】このファイルの役割: 遅延（lazy）MCP モードのメタツール mcp_list（ツール一覧・検索）と
// mcp_get（個別ツールのスキーマ取得）の単体テスト。LLM は mcp_list で目的のツールを探し、
// mcp_get で引数スキーマを確認してから mcp_call で呼ぶ。ここでは
//   - キーワード検索の順位付け、limit、server 指定による絞り込み
//   - 似た名前のサーバー（atlas_docs と atlas-docs）を混同しないこと
//   - 検索インデックス（ToolSearchIndex）の再利用（ツール一覧が変わらない限り作り直さない）
//   - OAuth 認証用の疑似ツール authenticate が一覧と取得の両方で見えること
//   - テレメトリ用メタデータ（result.data の mcp_* 項目）
// を検証する。実装は ../mcp-list-tool.ts と ../mcp-get-tool.ts。

// 【補足】修飾名 'mcp__<サーバー>__<ツール>' から遅延ツールのエントリを作るヘルパー。
// source='auth' は OAuth 認証用の疑似ツールを表す。
function fakeEntry(
  qualifiedName: string,
  description = '',
  source: 'client' | 'sdk' | 'auth' = 'client',
): {
  qualifiedName: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: unknown;
  tool: unknown;
  source: 'client' | 'sdk' | 'auth';
  alwaysLoad: boolean;
} {
  const [, server, tool] = qualifiedName.split('__');
  return {
    qualifiedName,
    serverName: server,
    toolName: tool,
    description,
    inputSchema: { type: 'object', properties: {} },
    tool: { name: qualifiedName, transportType: 'stdio' },
    source,
    alwaysLoad: false,
  };
}

// 【補足】Config の最小形。alwaysLoad のツールは常に LLM に直接宣言されるので、遅延一覧からは除外する
// （本物の SessionMcpManager と同じ振る舞いを再現）。
// `ReturnType<typeof fakeEntry>` は「fakeEntry 関数の戻り値の型」を取り出す TS の型演算。
function makeFakeConfig(entries: Array<ReturnType<typeof fakeEntry>>): {
  getMcpClientManager: () => {
    getLazyDiscoveredMcpTools: () => unknown[];
    getLazyDiscoveredMcpToolByQualifiedName: (
      name: string,
    ) => ReturnType<typeof fakeEntry> | undefined;
  };
  getSessionId: () => string;
} {
  return {
    getMcpClientManager: () => ({
      getLazyDiscoveredMcpTools: () =>
        entries.filter((entry) => !entry.alwaysLoad),
      getLazyDiscoveredMcpToolByQualifiedName: (name: string) =>
        entries.find(
          (entry) => !entry.alwaysLoad && entry.qualifiedName === name,
        ),
    }),
    getSessionId: () => 'session-1',
  };
}

describe('mcp_list tool', () => {
  // 【補足】返したツールの正確な件数（0 件と 3 件）は実行記録（rawRecord）にだけ書き、result.data には
  // 生の件数を入れない（data にはバケット化した値 mcp_list_result_count_bucket だけを入れる）。
  it.each([0, 3])('captures the exact %s returned tools only in the invocation raw record', async (count) => {
    const config = makeFakeConfig(Array.from({ length: count }, (_, i) => fakeEntry(`mcp__server__tool${i}`))) as never;
    const rawRecord = {};
    const result = await new McpListTool(config).build({}).executeWithContext!({
      signal: new AbortController().signal,
      extensionExecutionRawRecord: rawRecord,
    });
    expect(rawRecord).toMatchObject({ mcpListResultCount: count, mcpOperation: 'list' });
    expect(result.data).not.toHaveProperty('mcp_list_result_count');
  });
  it('returns all tools when called without a keyword', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the 7-day forecast'),
      fakeEntry('mcp__db__query', 'Run a SQL query'),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool.build({}).execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.total).toBe(2);
    expect(json.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'mcp__db__query',
      'mcp__weather__forecast',
    ]);
    // Description omitted by default
    // 既定では説明（description）を省く（ツール数が多いとき、LLM に返すトークン量を抑えるため）
    // 【補足】件数は '2_5'（2〜5 件）のようなバケットで記録する。
    expect(json.tools[0]).not.toHaveProperty('description');
    expect(result.data).toMatchObject({
      mcp_operation: 'list',
      mcp_invocation_path: 'lazy',
      mcp_operation_outcome: 'success',
      mcp_list_keyword_used: false,
      mcp_list_include_description: false,
      mcp_list_result_count_bucket: '2_5',
    });
  });

  // 【補足】キーワードは大文字小文字を区別せず、名前と説明の両方に対して照合・順位付けする。
  // キーワード自体はテレメトリに記録しない（ユーザーの入力内容を外部に出さないため）。
  it('ranks keyword matches against names and descriptions', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the 7-day forecast'),
      fakeEntry('mcp__db__query', 'Run a SQL query'),
      fakeEntry('mcp__notes__search', 'search notes by keyword'),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool
      .build({ keyword: 'SEARCH' })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.total).toBe(1);
    expect(json.tools[0].name).toBe('mcp__notes__search');
    expect(result.data).toMatchObject({
      mcp_list_keyword_used: true,
      mcp_list_result_count_bucket: '1',
    });
    expect(result.data).not.toHaveProperty('keyword');
  });

  // 【補足】複数語のクエリ（'github issue'）はサーバー名にも説明にも一致する create_issue を最上位にし、
  // limit で件数を絞れる。server 指定は大文字小文字を無視し、'mcp__docs' のような接頭辞付きでも受け付ける。
  it('ranks multi-word queries, honors limit and lists a whole server', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__github__create_issue', 'Open a new ticket'),
      fakeEntry('mcp__github__get_file', 'Read repository contents'),
      fakeEntry('mcp__docs__search', 'Search issue trackers and docs'),
    ]) as never;
    const list = async (params: Record<string, unknown>) =>
      JSON.parse(
        (await new McpListTool(config).build(params).execute(
          new AbortController().signal,
        )).llmContent as string,
      ).tools.map((t: { name: string }) => t.name);
    expect(await list({ keyword: 'github issue', limit: 1 })).toEqual([
      'mcp__github__create_issue',
    ]);
    expect(await list({ server: 'GitHub' })).toEqual([
      'mcp__github__create_issue',
      'mcp__github__get_file',
    ]);
    expect(await list({ server: 'mcp__docs', keyword: 'issue' })).toEqual([
      'mcp__docs__search',
    ]);
  });

  // 【補足】`atlas_docs` と `atlas-docs` は別サーバー。`_` と `-` を同一視して混ぜてはいけない。
  // また大文字の 'ATLAS-DOCS' はどちらにも一致しない（上のテストの 'GitHub' とは異なり、
  // 紛らわしい名前が並ぶ場合は厳密に一致させる）。【推測】曖昧一致は候補が一意な場合に限られる。
  it.each([{}, { keyword: 'lookup revision' }])(
    'keeps similarly spelled MCP servers separate when listing with %j',
    async (params) => {
      const config = makeFakeConfig([
        fakeEntry('mcp__atlas_docs__lookup_revision'),
        fakeEntry('mcp__atlas-docs__lookup_revision'),
      ]) as never;
      const tool = new McpListTool(config);
      const list = async (server: string) => {
        const result = await tool.build({ server, ...params }).execute(new AbortController().signal);
        return JSON.parse(result.llmContent as string).tools;
      };
      expect(await list('atlas-docs')).toEqual([{ name: 'mcp__atlas-docs__lookup_revision' }]);
      expect(await list('mcp__atlas_docs')).toEqual([{ name: 'mcp__atlas_docs__lookup_revision' }]);
      expect(await list('ATLAS-DOCS')).toEqual([]);
    },
  );

  // 【補足】検索インデックスの構築はツール数に比例して重いので、到達可能なツールが変わらない限り再利用する。
  // ToolSearchIndex.prototype.search を spy し、mock.contexts（各呼び出し時の this）を比べて
  // 同じインデックスのインスタンスが使われたかを判定する:
  //   1 回目と、配列だけ作り直した（中身は同じ）2 回目 → 同じインデックス
  //   中身のエントリオブジェクトが入れ替わった 3 回目 → 新しいインデックス
  it('reuses its search index until the reachable tools change', async () => {
    const entries = [
      fakeEntry('mcp__github__create_issue', 'Open a new ticket'),
      fakeEntry('mcp__docs__search', 'Search pages'),
    ];
    let current = entries;
    const manager = {
      getLazyDiscoveredMcpTools: () => current,
      getLazyDiscoveredMcpToolByQualifiedName: () => undefined,
    };
    const config = {
      getMcpClientManager: () => manager,
      getSessionId: () => 'session-1',
    } as never;
    const search = vi.spyOn(ToolSearchIndex.prototype, 'search');
    const list = () =>
      new McpListTool(config)
        .build({ keyword: 'issue' })
        .execute(new AbortController().signal);
    await list();
    current = [...entries];
    await list();
    current = [entries[0]!, fakeEntry('mcp__docs__search', 'Search pages')];
    await list();
    const [first, second, third] = search.mock.contexts;
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    search.mockRestore();
  });

  it('classifies a successful list with no matches as an empty result', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the forecast'),
    ]) as never;
    const result = await new McpListTool(config)
      .build({ keyword: 'database' })
      .execute(new AbortController().signal);

    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'empty_result',
      mcp_list_result_count_bucket: '0',
      mcp_list_keyword_used: true,
    });
  });

  it('includeDescription returns description field', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the 7-day forecast'),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool
      .build({ includeDescription: true })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.tools[0]).toEqual({
      name: 'mcp__weather__forecast',
      description: 'Get the 7-day forecast',
    });
  });

  // 【補足】MCP マネージャーが無い（MCP 未設定など）場合も例外にせず、空の一覧を返す。
  it('returns empty list when manager is missing', async () => {
    const config = {
      getMcpClientManager: () => undefined,
    } as never;
    const tool = new McpListTool(config);
    const result = await tool.build({}).execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json).toEqual({ tools: [], total: 0 });
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'manager_unavailable',
      mcp_list_result_count_bucket: '0',
    });
  });

  it('lists OAuth `authenticate` pseudo-tools alongside real MCP tools', async () => {
    // Lazy mode strips top-level `mcp__server__authenticate` tools from the
    // registry so the model only sees ONE invocation channel. The auth tool
    // MUST surface through mcp_list, otherwise the model can't discover that
    // a server needs OAuth — there's no other path to find it.
    //
    // 日本語
    // 遅延モードでは、モデルが見る呼び出し経路を 1 つに絞るため、トップレベルの
    // `mcp__server__authenticate` ツールをレジストリから外している。そのため認証ツールは
    // 必ず mcp_list に現れなければならない。そうでないと、モデルはサーバーが OAuth 認証を
    // 必要としていることに気付けない（他に知る手段が無い）。
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the forecast', 'client'),
      fakeEntry(
        'mcp__coop__authenticate',
        'The `coop` MCP server requires authentication.',
        'auth',
      ),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool.build({}).execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.total).toBe(2);
    expect(json.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'mcp__coop__authenticate',
      'mcp__weather__forecast',
    ]);
  });
});

describe('mcp_get tool', () => {
  // 【補足】mcp_get は名前・説明・入力スキーマ・サーバー名・元のツール名（originalName）を JSON で返す。
  // LLM はこの inputSchema を見て mcp_call の arguments を組み立てる。
  it('returns the full tool metadata for a known qualified name', async () => {
    const entries = [fakeEntry('mcp__weather__forecast', 'Get forecast')];
    const config = makeFakeConfig(entries) as never;
    const tool = new McpGetTool(config);
    const result = await tool
      .build({ toolName: 'mcp__weather__forecast' })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json).toEqual({
      name: 'mcp__weather__forecast',
      description: 'Get forecast',
      inputSchema: { type: 'object', properties: {} },
      serverName: 'weather',
      originalName: 'forecast',
    });
    expect(result.data).toMatchObject({
      mcp_operation: 'get',
      mcp_invocation_path: 'lazy',
      mcp_operation_outcome: 'success',
      mcp_target_tool_name: 'mcp__weather__forecast',
      mcp_server_name: 'weather',
      mcp_transport: 'stdio',
    });
  });

  // 【補足】LLM が名前を打ち間違えた（forecasty）場合は「見つからない」と返し、
  // テレメトリには target_not_found と要求された名前を記録する。
  it('reports an error and suggestions when the tool is unknown', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast'),
      fakeEntry('mcp__weather__current'),
    ]) as never;
    const tool = new McpGetTool(config);
    const result = await tool
      .build({ toolName: 'mcp__weather__forecasty' })
      .execute(new AbortController().signal);
    expect(result.llmContent).toContain('not found');
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'target_not_found',
      mcp_target_tool_name: 'mcp__weather__forecasty',
    });
  });

  it('rejects empty toolName at build time', () => {
    const config = makeFakeConfig([]) as never;
    const tool = new McpGetTool(config);
    expect(() => tool.build({ toolName: '' })).toThrow(/toolName/);
  });

  it('returns the OAuth pseudo-tool schema when asked for an `authenticate` entry', async () => {
    // The auth pseudo-tool has an empty params schema by design (no inputs
    // needed to kick off OAuth). The model relies on mcp_get returning a
    // valid `{ type: 'object', properties: {} }` so it knows to call
    // mcp_call with `arguments: {}`.
    //
    // 日本語
    // 認証用の疑似ツールは設計上、空の引数スキーマを持つ（OAuth を開始するのに入力は不要）。
    // モデルは mcp_get が有効な `{ type: 'object', properties: {} }` を返すことを頼りに、
    // `arguments: {}` で mcp_call を呼べばよいと判断する。
    const entries = [
      fakeEntry(
        'mcp__coop__authenticate',
        'Call this tool to start the OAuth flow.',
        'auth',
      ),
    ];
    const config = makeFakeConfig(entries) as never;
    const tool = new McpGetTool(config);
    const result = await tool
      .build({ toolName: 'mcp__coop__authenticate' })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.name).toBe('mcp__coop__authenticate');
    expect(json.serverName).toBe('coop');
    expect(json.originalName).toBe('authenticate');
    expect(json.inputSchema).toEqual({ type: 'object', properties: {} });
  });
});
