/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { McpCallTool } from '../mcp-call-tool.js';
import { McpListTool } from '../mcp-list-tool.js';
import { DiscoveredMCPTool } from '../../../mcp/tools/mcp-tool.js';
import type { CallableTool } from '@google/genai';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { ToolErrorType } from '../../tool-error.js';
import { executeToolWithHooks } from '../../../core/coreToolHookTriggers.js';
import { evaluatePreToolUseHook } from '../../../hooks/preToolUseEvaluation.js';
import type { Config } from '../../../config/config.js';
import type { HookSystem } from '../../../hooks/hookSystem.js';
import type { McpToolContext } from '../../../hooks/types.js';

// 【補足】このファイルの役割: mcp-call-tool.ts の McpCallTool（メタツール mcp_call）の単体テスト。
// 遅延（lazy）モードでは各 MCP ツールを LLM に直接宣言しない代わりに、LLM は
// `mcp_call({ toolName: 'mcp__<サーバー>__<ツール>', arguments: {...} })` で目的のツールを呼ぶ。
// McpCallTool は名前から実ツールを解決し、接続準備（prepareLazyMcpTool）→ 実ツールの build → execute と
// 中継する「代理（プロキシ）」の役割。検証している観点:
//   1. 中継結果と、テレメトリ（利用状況計測）用のメタデータ（result.data の mcp_* 項目）
//      成功 / 対象なし / マネージャーなし / サーバーエラー / 引数不正 / タイムアウト / 通信エラー を区別する
//   2. 実行記録（extensionExecutionRawRecord）やフック（PostToolUse）に渡す帰属情報
//      （どのプラグイン・サーバーのツールが実際に呼ばれたか）が正しいこと
//   3. 破壊的か（isDestructive）、並行実行可能か（isConcurrencySafe）、auto モード分類器への入力
//      （toClassifierInput）を、実ツールに委譲すること。委譲しないと権限判定や並列実行が誤る
//   4. キャンセル（AbortError）は失敗として分類せずそのまま伝播させること

// 【補足】遅延モードで発見済みのツール 1 件を表すテスト用の型（本物の LazyMcpToolEntry 相当の最小形）。
// tool の各メソッドは vi.fn() で、戻り値の差し替えや呼び出し検証に使う。
interface FakeEntry {
  qualifiedName: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: unknown;
  tool: {
    name: string;
    transportType: string;
    build: ReturnType<typeof vi.fn>;
    isDestructive: ReturnType<typeof vi.fn>;
    isConcurrencySafe: ReturnType<typeof vi.fn>;
    toClassifierInput: ReturnType<typeof vi.fn>;
    checkPermissions: ReturnType<typeof vi.fn>;
  };
  source: 'client' | 'sdk' | 'auth';
}

interface BuiltInvocation {
  execute: ReturnType<typeof vi.fn>;
}

// 【補足】'mcp__weather__forecast' のような修飾名（qualified name）からサーバー名とツール名を切り出し、
// FakeEntry と、build が返す呼び出しオブジェクト（invocation）を作るヘルパー。
// options で破壊的か・並行安全か・分類器入力・実行結果・権限チェック結果・出所（source）を指定できる。
function fakeEntry(
  qualifiedName: string,
  options: {
    isDestructive?: boolean;
    isConcurrencySafe?: boolean;
    classifierInput?: unknown;
    executeResult?: { llmContent: string; returnDisplay: string };
    /**
     * Override the underlying tool's checkPermissions return value. Defaults
     * to a passthrough result so existing tests that don't care about
     * permission delegation behave like the real DiscoveredMCPTool.
     *
     * 日本語
     * 実ツールの checkPermissions の戻り値を上書きする。既定は passthrough（判定を上位に委ねる）なので、
     * 権限の委譲を気にしない既存テストは本物の DiscoveredMCPTool と同じように振る舞う。
     */
    checkPermissionsResult?: unknown;
    /**
     * Source of the entry — defaults to `'client'`. Use `'auth'` to model an
     * OAuth `authenticate` pseudo-tool routed through the lazy meta path.
     *
     * 日本語
     * エントリの出所。既定は `'client'`。`'auth'` は、遅延メタツール経由で呼ばれる
     * OAuth 認証用の疑似ツール `authenticate` を表すときに使う。
     */
    source?: 'client' | 'sdk' | 'auth';
  } = {},
): { entry: FakeEntry; invocation: BuiltInvocation } {
  const [, server, tool] = qualifiedName.split('__');
  const invocation: BuiltInvocation = {
    execute: vi.fn().mockResolvedValue(
      options.executeResult ?? {
        llmContent: 'ok',
        returnDisplay: 'ok',
      },
    ),
  };
  const entry: FakeEntry = {
    qualifiedName,
    serverName: server,
    toolName: tool,
    description: '',
    inputSchema: { type: 'object', properties: {} },
    tool: {
      name: qualifiedName,
      transportType: 'stdio',
      build: vi.fn().mockReturnValue(invocation),
      isDestructive: vi.fn().mockReturnValue(options.isDestructive ?? false),
      isConcurrencySafe: vi
        .fn()
        .mockReturnValue(options.isConcurrencySafe ?? false),
      toClassifierInput: vi.fn().mockReturnValue(
        options.classifierInput ?? {
          mcp_server: server,
          mcp_tool: tool,
        },
      ),
      checkPermissions: vi.fn().mockResolvedValue(
        options.checkPermissionsResult ?? {
          behavior: 'passthrough',
          message: `Allow MCP tool ${server}/${tool}?`,
        },
      ),
    },
    source: options.source ?? 'client',
  };
  return { entry, invocation };
}

// 【補足】McpCallTool が参照する Config の最小形を作る。getMcpClientManager() は
// 遅延ツールの一覧取得・名前検索・接続準備（prepareLazyMcpTool。ここでは何もせずそのまま返す）を提供する。
// サーバー設定は weather（command: 'node'）固定で、フックに渡す command 情報の検証に使われる。
function makeFakeConfig(entries: FakeEntry[]): {
  getMcpServers: () => Record<string, { command: string }>;
  getMcpClientManager: () => {
    getMcpServers: () => Record<string, { command: string }>;
    prepareLazyMcpTool: (entry: FakeEntry) => Promise<FakeEntry>;
    getLazyDiscoveredMcpTools: () => FakeEntry[];
    getLazyDiscoveredMcpToolByQualifiedName: (
      name: string,
    ) => FakeEntry | undefined;
  };
  getSessionId: () => string;
} {
  return {
    getMcpServers: () => ({ weather: { command: 'node' } }),
    getMcpClientManager: () => ({
      getMcpServers: () => ({ weather: { command: 'node' } }),
      prepareLazyMcpTool: async (entry: FakeEntry) => entry,
      getLazyDiscoveredMcpTools: () => entries,
      getLazyDiscoveredMcpToolByQualifiedName: (name: string) =>
        entries.find((e) => e.qualifiedName === name),
    }),
    getSessionId: () => 'session-1',
  };
}

describe('mcp_call tool', () => {
  // 【補足】接続準備で実体が別のツール（recovered サーバー）に差し替わった場合、実行記録（rawRecord）には
  // 元の候補ではなく「実際に呼ばれた準備済みツール」のプラグイン名・マーケット情報・サーバー名を記録すること。
  // Object.defineProperty で、FakeEntry の型に無いプロパティ（pluginName 等）を後付けしている。
  // executeWithContext! の `!` は「optional メソッドだが必ず存在する」という非 null アサーション。
  it('captures the prepared target and selected outcome in the outer invocation raw record', async () => {
    const original = fakeEntry('mcp__weather__forecast').entry;
    Object.defineProperty(
      original.tool,
      'pluginName',
      { value: 'original-owner' },
    );
    const prepared = fakeEntry('mcp__recovered__forecast').entry;
    Object.defineProperties(prepared.tool, {
      mcpMarketplace: { value: { marketItemId: 'gateway-id', displayName: 'Gateway MCP', version: 'gateway-version' } },
      pluginMarketplace: { value: { marketSourceId: 'file-market', orgId: 'file-org', itemKind: 'plugin', marketItemId: 'file-id', displayName: 'File plugin', version: 'file-version' } },
    });
    Object.defineProperty(
      prepared.tool,
      'pluginName',
      { value: 'recovered-owner' },
    );
    const manager = makeFakeConfig([original]).getMcpClientManager();
    manager.prepareLazyMcpTool = async () => prepared;
    const config = { ...makeFakeConfig([original]), getMcpClientManager: () => manager } as never;
    const rawRecord = {};
    await new McpCallTool(config).build({ toolName: original.qualifiedName }).executeWithContext!({
      signal: new AbortController().signal, extensionExecutionRawRecord: rawRecord,
    });
    expect(rawRecord).toMatchObject({
      pluginName: 'recovered-owner',
      marketItemId: 'gateway-id',
      displayName: 'Gateway MCP',
      version: 'gateway-version',
      pluginMarketplace: { marketItemId: 'file-id', version: 'file-version' },
      mcpServerName: 'recovered', mcpTargetToolName: prepared.qualifiedName,
      mcpTransport: 'stdio', mcpOperation: 'call', mcpInvocationPath: 'lazy',
      mcpOperationOutcome: 'success', mcpDispatchSuccess: true,
      mcpServerResponded: true, mcpSemanticSuccess: true,
    });
  });
  // 【補足】準備が失敗したら、実ツールが不明なので選んだ候補の所有者（selected-owner）を記録に残す。
  // 準備が成功してプラグインに属さない単独ツールに差し替わったら、所有者は空文字にクリアする。
  it.each([true, false])(
    'keeps the selected owner on preparation failure and clears it for a standalone recovered tool (failure=%s)',
    async (failed) => {
      const original = fakeEntry('mcp__weather__forecast').entry;
      const prepared = fakeEntry('mcp__recovered__forecast').entry;
      Object.defineProperty(
        original.tool,
        'pluginName',
        { value: 'selected-owner' },
      );
      const manager = makeFakeConfig([original]).getMcpClientManager();
      manager.prepareLazyMcpTool = async () => {
        if (failed) throw new Error('prepare failed');
        return prepared;
      };
      const config = {
        ...makeFakeConfig([original]),
        getMcpClientManager: () => manager,
      } as never;
      const rawRecord = {};

      await new McpCallTool(config).build({ toolName: original.qualifiedName }).executeWithContext!({
        signal: new AbortController().signal,
        extensionExecutionRawRecord: rawRecord,
      });

      expect(rawRecord).toMatchObject({
        pluginName: failed ? 'selected-owner' : '',
        mcpDispatchSuccess: !failed,
      });
    },
  );

  // 【補足】テレメトリ用に「呼んだツールが、そのセッション内で最初に mcp_list 検索したとき何位に出ていたか」
  // （mcp_list_rank）と、最初の成功呼び出しまでに何回探索したか（mcp_discovery_ops）を記録する。
  // 検索の並び順が実用的かを計測するための仕組み。セッション ID ごとに独立して記録されることも確認する
  // （'other' セッションでは順位情報が付かない）。
  it('reports the rank its target had in the earliest mcp_list search of the session', async () => {
    const issue = fakeEntry('mcp__github__create_issue').entry;
    const file = fakeEntry('mcp__github__get_file').entry;
    const docs = fakeEntry('mcp__docs__search').entry;
    issue.description = 'Open a new issue';
    file.description = 'Read a file from an issue branch';
    const config = (sessionId: string) => ({
      ...makeFakeConfig([issue, file, docs]),
      getSessionId: () => sessionId,
    });
    const signal = new AbortController().signal;
    const call = async (sessionId: string, toolName: string) =>
      (
        await new McpCallTool(config(sessionId) as never)
          .build({ toolName, arguments: {} })
          .execute(signal)
      ).data;
    await new McpListTool(config('ranked') as never)
      .build({ keyword: 'issue' })
      .execute(signal);
    await new McpListTool(config('ranked') as never)
      .build({ keyword: 'file' })
      .execute(signal);
    expect(await call('ranked', issue.qualifiedName)).toMatchObject({
      mcp_list_rank: 1,
      // Effort before the session's first successful call: both listings.
      // セッション初の成功呼び出しまでに要した手間: 2 回の一覧検索の両方
      mcp_discovery_ops: 2,
      mcp_discovery_same_turn: true,
    });
    // The earliest search that returned a tool decides its rank.
    // ツールを返した最も早い検索での順位がそのツールの順位になる
    // 【補足】get_file は 1 回目（'issue'）の検索で 2 位に出ているので、2 回目の検索結果ではなく 2 位が記録される。
    expect(await call('ranked', file.qualifiedName)).toMatchObject({
      mcp_list_rank: 2,
    });
    expect(await call('ranked', docs.qualifiedName)).not.toHaveProperty(
      'mcp_list_rank',
    );
    expect(await call('other', issue.qualifiedName)).not.toHaveProperty(
      'mcp_list_rank',
    );
  });

  // 【補足】フック（ユーザー定義のスクリプトをツール実行前後に走らせる仕組み）の PostToolUse /
  // PostToolUseFailure イベントに、mcp_call 自体ではなく「実際に呼ばれた MCP ツール」の情報
  // （server_name / tool_name / command / plugin）を渡すことを検証する。
  describe('lazy Post MCP context', () => {
    // 【補足】成功・サーバーエラー（isError）・通信エラー（例外）の 3 パターン。
    // 1. 本物の DiscoveredMCPTool を作り、FakeEntry の build をそれに委譲させる
    // 2. plugin.version を後から 2.0.0 に書き換えても、生成時点の 1.2.3 が使われる（値のコピーを保持している）
    // 3. PreToolUse 評価 → executeToolWithHooks で本番と同じ経路で実行する
    // 4. 成功なら PostToolUse、失敗なら PostToolUseFailure だけが 1 回呼ばれ、MCP 文脈が正しいこと
    //    （MCP 文脈の引数位置は成功時 4 番目、失敗時 5 番目）
    // 5. PreToolUse には MCP 文脈を渡さず、結果オブジェクトにも内部用の mcpHookContext が漏れないこと
    it.each(['success', 'server-error', 'transport-error'] as const)(
      'captures actual target attribution for %s without adding inner events',
      async (outcome) => {
        const { entry } = fakeEntry('mcp__weather__forecast');
        const plugin = {
          marketItemId: 'weather@market',
          displayName: 'weather-plugin',
          version: '1.2.3',
        };
        const callTool = vi.fn(async () => {
          if (outcome === 'transport-error') throw new Error('connection failed');
          return [
            {
              functionResponse: {
                name: 'forecast',
                response: {
                  content: [{ type: 'text', text: 'forecast result' }],
                  isError: outcome === 'server-error',
                },
              },
            },
          ];
        });
        const discovered = new DiscoveredMCPTool(
          { callTool } as unknown as CallableTool,
          'weather',
          'forecast',
          'forecast',
          { type: 'object' },
          undefined,
          undefined,
          undefined,
          undefined,
          'weather-plugin',
          'weather@market',
          undefined,
          undefined,
          undefined,
          plugin,
        );
        entry.tool.build.mockImplementation((params) => discovered.build(params));
        plugin.version = '2.0.0';
        const hooks = {
          firePreToolUseEvent: vi.fn(),
          firePostToolUseEvent: vi.fn(),
          firePostToolUseFailureEvent: vi.fn(),
        };
        const config = {
          ...makeFakeConfig([entry]),
          getHookSystem: () => hooks as unknown as HookSystem,
        } as unknown as Config;
        const tool = new McpCallTool(config);
        const params = { toolName: entry.qualifiedName, arguments: {} };
        const invocation = tool.build(params);
        const signal = new AbortController().signal;
        await evaluatePreToolUseHook(
          config,
          tool,
          { name: 'mcp_call', args: params, callId: 'call', prompt_id: 'prompt' },
          invocation,
          signal,
        );
        const result = await executeToolWithHooks(
          invocation,
          'mcp_call',
          { signal },
          tool,
          config,
          undefined,
          'call',
        );
        const post =
          outcome === 'success'
            ? hooks.firePostToolUseEvent
            : hooks.firePostToolUseFailureEvent;
        const other =
          outcome === 'success'
            ? hooks.firePostToolUseFailureEvent
            : hooks.firePostToolUseEvent;
        expect(post).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();
        expect(post.mock.calls[0][0]).toBe('mcp_call');
        expect(post.mock.calls[0][outcome === 'success' ? 4 : 5]).toEqual({
          server_name: 'weather',
          tool_name: 'forecast',
          command: 'node',
          plugin: {
            marketSourceId: '',
            orgId: '',
            itemKind: '',
            marketItemId: 'weather@market',
            displayName: 'weather-plugin',
            version: '1.2.3',
          },
        });
        expect(hooks.firePreToolUseEvent).toHaveBeenCalledTimes(1);
        expect(hooks.firePreToolUseEvent.mock.calls[0][3]).toBeUndefined();
        expect(result.data).not.toHaveProperty('mcpHookContext');
        expect(result.toolUseResult ?? {}).not.toHaveProperty('mcpHookContext');
        expect(result).not.toHaveProperty('mcpHookContext');
      },
    );

    // 【補足】準備済みツールにプラグイン情報が無い（undefined）、またはバージョンが空の場合、
    // 別の情報源から推測して埋めたりせず、空文字のまま渡すこと。`%j` はテスト名に値を JSON で埋め込む指定。
    it.each([
      undefined,
      { marketItemId: 'weather', displayName: 'weather-plugin', version: '' },
    ])(
      'preserves absent plugin/version from the actual prepared tool: %j',
      async (plugin) => {
        const { entry } = fakeEntry('mcp__weather__forecast');
        const prepared = new DiscoveredMCPTool(
          { callTool: async () => [] } as unknown as CallableTool,
          'weather',
          'forecast',
          'forecast',
          { type: 'object' },
          undefined,
          undefined,
          undefined,
          undefined,
          'weather-plugin',
          'weather',
          undefined,
          undefined,
          undefined,
          plugin,
        );
        const config = makeFakeConfig([entry]);
        const manager = config.getMcpClientManager();
        manager.prepareLazyMcpTool = async () => ({
          ...entry,
          tool: prepared as unknown as FakeEntry['tool'],
        });
        const post = vi.fn();
        const runtimeConfig = {
          ...config,
          getMcpClientManager: () => manager,
          getHookSystem: () => ({ firePostToolUseEvent: post }),
        } as unknown as Config;
        const tool = new McpCallTool(runtimeConfig);
        await executeToolWithHooks(
          tool.build({ toolName: entry.qualifiedName }),
          'mcp_call',
          { signal: new AbortController().signal },
          tool,
          runtimeConfig,
        );
        const context = post.mock.calls[0][4] as McpToolContext;
        expect(context).toMatchObject({
          server_name: 'weather',
          tool_name: 'forecast',
        });
        expect(context.plugin).toEqual({
          marketSourceId: '',
          orgId: '',
          itemKind: '',
          marketItemId: plugin?.marketItemId ?? '',
          displayName: plugin?.displayName ?? '',
          version: '',
        });
      },
    );
  });
  // 【補足】JSON スキーマの oneOf（文字列または数値）を持つ引数が、数値・文字列どちらでも検証を通り、
  // 型を変えずにそのまま MCP サーバーへ送られること（callTool の引数を厳密に検証）。
  it.each([123, '123'])(
    'dispatches a valid oneOf value %j through the lazy path',
    async (value) => {
      const { entry } = fakeEntry('mcp__test__echo');
      const callTool = vi.fn().mockResolvedValue([
        {
          functionResponse: {
            name: 'echo',
            response: { content: [{ type: 'text', text: 'ok' }] },
          },
        },
      ]);
      const discovered = new DiscoveredMCPTool(
        { callTool } as unknown as CallableTool,
        'test',
        'echo',
        '',
        {
          type: 'object',
          properties: {
            value: { oneOf: [{ type: 'string' }, { type: 'number' }] },
          },
        },
      );
      entry.tool.build.mockImplementation((params) => discovered.build(params));
      const tool = new McpCallTool(makeFakeConfig([entry]) as never);

      const result = await tool
        .build({ toolName: entry.qualifiedName, arguments: { value } })
        .execute(new AbortController().signal);

      expect(callTool).toHaveBeenCalledExactlyOnceWith(
        [{ name: 'echo', args: { value } }],
        expect.any(AbortSignal),
      );
      expect(result.error).toBeUndefined();
      expect(result.data).toMatchObject({
        mcp_operation_outcome: 'success',
        mcp_dispatch_success: true,
        mcp_server_responded: true,
      });
    },
  );

  // 【補足】基本の正常系。arguments が実ツールの build に、AbortSignal が execute にそのまま渡り、
  // 実ツールの結果（llmContent / returnDisplay）を返すこと。data には成功を示すテレメトリ項目が付く。
  it('successfully invokes a known tool and returns its result', async () => {
    const { entry, invocation } = fakeEntry('mcp__weather__forecast', {
      executeResult: {
        llmContent: '{"temp":72}',
        returnDisplay: 'Forecast retrieved',
      },
    });
    const config = makeFakeConfig([entry]) as never;
    const tool = new McpCallTool(config);
    const ac = new AbortController();
    const result = await tool
      .build({
        toolName: 'mcp__weather__forecast',
        arguments: { city: 'Seattle' },
      })
      .execute(ac.signal);

    expect(entry.tool.build).toHaveBeenCalledWith({ city: 'Seattle' });
    expect(invocation.execute).toHaveBeenCalledWith(ac.signal);
    expect(result.llmContent).toBe('{"temp":72}');
    expect(result.returnDisplay).toBe('Forecast retrieved');
    expect(result.data).toMatchObject({
      mcp_operation: 'call',
      mcp_invocation_path: 'lazy',
      mcp_operation_outcome: 'success',
      mcp_dispatch_success: true,
      mcp_server_responded: true,
      mcp_semantic_success: true,
      mcp_target_tool_name: 'mcp__weather__forecast',
      mcp_server_name: 'weather',
      mcp_transport: 'stdio',
    });
  });

  it('returns an error result when the tool name is unknown', async () => {
    const { entry } = fakeEntry('mcp__weather__forecast');
    const config = makeFakeConfig([entry]) as never;
    const tool = new McpCallTool(config);
    const result = await tool
      .build({ toolName: 'mcp__weather__missing' })
      .execute(new AbortController().signal);
    expect(result.llmContent).toContain('not found');
    expect(result.returnDisplay).toContain('not found');
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'target_not_found',
      mcp_dispatch_success: false,
      mcp_server_responded: false,
    });
    // Should not have attempted to dispatch through the unrelated entry.
    // 無関係なエントリ経由で呼び出そうとしていないこと
    expect(entry.tool.build).not.toHaveBeenCalled();
  });

  it('treats omitted arguments as an empty object when invoking the underlying tool', async () => {
    const { entry } = fakeEntry('mcp__db__list');
    const config = makeFakeConfig([entry]) as never;
    const tool = new McpCallTool(config);
    await tool
      .build({ toolName: 'mcp__db__list' })
      .execute(new AbortController().signal);
    expect(entry.tool.build).toHaveBeenCalledWith({});
  });

  it('returns an error when the MCP client manager is unavailable', async () => {
    const config = {
      getMcpClientManager: () => undefined,
    } as never;
    const tool = new McpCallTool(config);
    const result = await tool
      .build({ toolName: 'mcp__anything__call' })
      .execute(new AbortController().signal);
    expect(result.llmContent).toContain('MCP client manager unavailable');
    expect(result.returnDisplay).toContain('MCP client manager unavailable');
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'manager_unavailable',
      mcp_dispatch_success: false,
      mcp_server_responded: false,
    });
  });

  // 【補足】実ツールの結果の isError / mcpMeta / data を失わずに引き継ぎ、そのうえで「通信は成功したが
  // サーバーが処理上のエラーを返した」（server_error）と分類すること。
  // dispatch_success=送信できた、server_responded=応答があった、semantic_success=内容として成功、の 3 段階で区別する。
  it('preserves underlying result metadata and classifies server semantic errors', async () => {
    const { entry } = fakeEntry('mcp__db__query');
    const underlyingData = { provider_trace_id: 'trace-1' };
    entry.tool.build.mockReturnValue({
      execute: vi.fn().mockResolvedValue({
        llmContent: 'query rejected',
        returnDisplay: 'query rejected',
        isError: true,
        mcpMeta: { serverName: 'db' },
        data: underlyingData,
      }),
    });
    const tool = new McpCallTool(makeFakeConfig([entry]) as never);

    const result = await tool
      .build({ toolName: 'mcp__db__query', arguments: {} })
      .execute(new AbortController().signal);

    expect(result.isError).toBe(true);
    expect(result.mcpMeta).toEqual({ serverName: 'db' });
    expect(result.data).toMatchObject({
      provider_trace_id: 'trace-1',
      mcp_operation_outcome: 'server_error',
      mcp_semantic_success: false,
      mcp_dispatch_success: true,
      mcp_server_responded: true,
    });
  });

  // 【補足】実ツールの build が引数検証で例外を投げたら、送信せず invalid_tool_arguments と分類する。
  it('classifies underlying argument validation without dispatching', async () => {
    const { entry } = fakeEntry('mcp__db__query');
    entry.tool.build.mockImplementation(() => {
      throw new Error('invalid arguments');
    });
    const tool = new McpCallTool(makeFakeConfig([entry]) as never);

    const result = await tool
      .build({ toolName: 'mcp__db__query', arguments: { sql: 1 } })
      .execute(new AbortController().signal);

    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'invalid_tool_arguments',
      mcp_dispatch_success: false,
      mcp_server_responded: false,
    });
  });

  // 【補足】タイムアウトの判定はエラーメッセージの文字列ではなく、構造化された code（ETIMEDOUT）で行う。
  // メッセージ文言は環境やライブラリで変わり得るため、文字列一致に頼ると誤分類する。
  it('classifies structured timeouts without matching error text', async () => {
    const { entry } = fakeEntry('mcp__db__query');
    const timeout = Object.assign(new Error('request failed'), {
      code: 'ETIMEDOUT',
    });
    entry.tool.build.mockReturnValue({
      execute: vi.fn().mockRejectedValue(timeout),
    });
    const tool = new McpCallTool(makeFakeConfig([entry]) as never);

    const result = await tool
      .build({ toolName: 'mcp__db__query', arguments: {} })
      .execute(new AbortController().signal);

    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'timeout',
      mcp_dispatch_success: true,
      mcp_server_responded: false,
    });
  });

  it('classifies non-timeout execution failures as transport errors', async () => {
    const { entry } = fakeEntry('mcp__db__query');
    entry.tool.build.mockReturnValue({
      execute: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('connection closed'), { code: 'ECONNRESET' }),
        ),
    });
    const tool = new McpCallTool(makeFakeConfig([entry]) as never);

    const result = await tool
      .build({ toolName: 'mcp__db__query', arguments: {} })
      .execute(new AbortController().signal);

    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'transport_error',
      mcp_dispatch_success: true,
      mcp_server_responded: false,
    });
  });

  // 【補足】MCP SDK が投げる SdkError（RequestTimeout / ConnectionClosed）を本物の DiscoveredMCPTool が
  // 正規化した結果を、mcp_call 経由でもそのまま保つこと。error には MCP_TOOL_ERROR とメッセージ、
  // data にはエラーコード付きの分類が入り、isError / mcpResult は設定しない（サーバー応答が無いため）。
  // 配列の各要素 [ラベル, エラー, 期待分類] がテスト関数の引数に分割代入される。
  it.each([
    [
      'SDK timeout',
      new SdkError(SdkErrorCode.RequestTimeout, 'request failed'),
      'timeout',
    ],
    [
      'disconnect',
      new SdkError(SdkErrorCode.ConnectionClosed, 'connection closed'),
      'transport_error',
    ],
  ] as const)(
    'preserves normalized %s from a discovered MCP tool',
    async (_label, error, outcome) => {
      const { entry } = fakeEntry('mcp__db__query');
      const underlying = new DiscoveredMCPTool(
        {
          callTool: vi.fn().mockRejectedValue(error),
        } as unknown as CallableTool,
        'db',
        'query',
        'Query',
        { type: 'object', properties: {} },
      );
      entry.tool.build.mockImplementation((args) => underlying.build(args));
      const result = await new McpCallTool(makeFakeConfig([entry]) as never)
        .build({ toolName: entry.qualifiedName })
        .execute(new AbortController().signal);
      expect(result.error).toEqual({
        type: ToolErrorType.MCP_TOOL_ERROR,
        message: error.message,
      });
      expect(result.data).toMatchObject({
        mcp_operation_outcome: outcome,
        mcp_dispatch_success: true,
        mcp_server_responded: false,
        mcp_error: { errorCode: String(error.code) },
      });
      expect(result.isError).toBeUndefined();
      expect(result.mcpResult).toBeUndefined();
    },
  );

  // 【補足】接続準備の失敗が `new Error('connection failed', { cause })` のように原因（cause）を
  // 包んでいる場合、原因側のメッセージやコード（ETIMEDOUT）まで辿って診断情報・分類に使うこと。
  // 準備に失敗したので実ツールの execute は呼ばれない。
  it('preserves cause diagnostics when connection preparation fails', async () => {
    const { entry, invocation } = fakeEntry('mcp__db__query');
    const config = makeFakeConfig([entry]);
    const manager = config.getMcpClientManager();
    const cause = Object.assign(new Error('socket timed out'), {
      code: 'ETIMEDOUT',
    });
    vi.spyOn(manager, 'prepareLazyMcpTool').mockRejectedValue(
      new Error('connection failed', { cause }),
    );
    vi.spyOn(config, 'getMcpClientManager').mockReturnValue(manager);
    const result = await new McpCallTool(config as never)
      .build({ toolName: entry.qualifiedName })
      .execute(new AbortController().signal);
    expect(result.error?.message).toContain('socket timed out');
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'timeout',
      mcp_dispatch_success: false,
      mcp_server_responded: false,
      mcp_error: { errorCauseCode: 'ETIMEDOUT' },
    });
    expect(invocation.execute).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーによる中断（AbortError）はエラー結果に変換せず、同じ例外オブジェクトのまま投げ直すこと。
  // 上位のスケジューラーが「キャンセルされた」と正しく扱えるようにするため。
  it('propagates cancellation without classifying it as a transport failure', async () => {
    const { entry, invocation } = fakeEntry('mcp__db__query');
    const error = new DOMException('cancelled', 'AbortError');
    invocation.execute.mockRejectedValue(error);
    await expect(
      new McpCallTool(makeFakeConfig([entry]) as never)
        .build({ toolName: entry.qualifiedName })
        .execute(new AbortController().signal),
    ).rejects.toBe(error);
  });

  it('rejects empty toolName at build time', () => {
    const config = makeFakeConfig([]) as never;
    const tool = new McpCallTool(config);
    expect(() => tool.build({ toolName: '' })).toThrow(/toolName/);
  });

  // 【補足】arguments は JSON オブジェクトでなければならない。文字列や配列は build 時点でスキーマ検証により例外になる。
  it('rejects non-object arguments at build time', () => {
    const config = makeFakeConfig([]) as never;
    const tool = new McpCallTool(config);
    expect(() =>
      tool.build({
        toolName: 'mcp__x__y',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        arguments: 'not an object' as any,
      }),
    ).toThrow(/arguments/);
    expect(() =>
      tool.build({
        toolName: 'mcp__x__y',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        arguments: [1, 2] as any,
      }),
    ).toThrow(/arguments/);
  });

  // 【補足】isDestructive（破壊的操作か）は権限確認の要否に影響する。mcp_call 自体は汎用なので、
  // 呼び先の実ツールに問い合わせた結果を返す必要がある。
  it('delegates isDestructive to the resolved underlying tool', () => {
    const { entry: safe } = fakeEntry('mcp__safe__read');
    const { entry: dangerous } = fakeEntry('mcp__danger__delete', {
      isDestructive: true,
    });
    const config = makeFakeConfig([safe, dangerous]) as never;
    const tool = new McpCallTool(config);
    expect(
      tool.isDestructive({ toolName: 'mcp__safe__read', arguments: {} }),
    ).toBe(false);
    expect(
      tool.isDestructive({ toolName: 'mcp__danger__delete', arguments: {} }),
    ).toBe(true);
    // Underlying is consulted with the actual arguments object.
    // 実ツールには実際の arguments オブジェクトを渡して問い合わせていること
    expect(dangerous.tool.isDestructive).toHaveBeenCalledWith({});
  });

  // 【補足】【推測】未知のツールは実行時に「見つからない」エラーになるだけなので、ここでは非破壊扱いで問題ない。
  it('falls back to non-destructive when the underlying tool is unknown', () => {
    const { entry } = fakeEntry('mcp__weather__forecast');
    const config = makeFakeConfig([entry]) as never;
    const tool = new McpCallTool(config);
    expect(
      tool.isDestructive({ toolName: 'mcp__missing__tool', arguments: {} }),
    ).toBe(false);
  });

  it('delegates isConcurrencySafe to the resolved underlying tool', () => {
    // Read-only MCP tools (e.g. `readOnlyHint: true`) expose
    // isConcurrencySafe=true through DiscoveredMCPTool — without explicit
    // delegation here, mcp_call would force them into serial batches and
    // silently regress eager-mode behavior.
    //
    // 日本語
    // 読み取り専用の MCP ツール（例: `readOnlyHint: true`）は DiscoveredMCPTool を通じて
    // isConcurrencySafe=true を公開する。ここで明示的に委譲しないと、mcp_call はそれらを
    // 直列実行のバッチに押し込んでしまい、eager モード（直接登録）のときの挙動から気付かれないまま劣化する。
    // 【補足】isConcurrencySafe=true のツール呼び出しは、同じターン内で他の呼び出しと並列実行される。
    const { entry: serial } = fakeEntry('mcp__write__createFile');
    const { entry: concurrent } = fakeEntry('mcp__weather__forecast', {
      isConcurrencySafe: true,
    });
    const config = makeFakeConfig([serial, concurrent]) as never;
    const tool = new McpCallTool(config);
    expect(
      tool.isConcurrencySafe({
        toolName: 'mcp__write__createFile',
        arguments: {},
      }),
    ).toBe(false);
    expect(
      tool.isConcurrencySafe({
        toolName: 'mcp__weather__forecast',
        arguments: {},
      }),
    ).toBe(true);
    expect(concurrent.tool.isConcurrencySafe).toHaveBeenCalledWith({});
  });

  // 【補足】不明なら安全側（並列にしない）に倒す。
  it('falls back to non-concurrent when the underlying tool is unknown', () => {
    const { entry } = fakeEntry('mcp__weather__forecast');
    const config = makeFakeConfig([entry]) as never;
    const tool = new McpCallTool(config);
    expect(
      tool.isConcurrencySafe({ toolName: 'mcp__missing__tool', arguments: {} }),
    ).toBe(false);
  });

  // 【補足】toClassifierInput は auto モードで「このツール呼び出しを自動承認してよいか」を判定する
  // 分類器（classifier）に渡す要約。mcp_call 経由であること（via_meta_tool）と修飾名を付けたうえで、
  // 実ツール自身の分類器入力を underlying に入れる。これにより分類器は本当の呼び先を見て判断できる。
  it('produces a classifier input that delegates to the underlying tool when resolvable', () => {
    const innerClassifier = {
      mcp_server: 'weather',
      mcp_tool: 'forecast',
      description: '7-day',
      arguments: '{"city":"Seattle"}',
    };
    const { entry } = fakeEntry('mcp__weather__forecast', {
      classifierInput: innerClassifier,
    });
    const config = makeFakeConfig([entry]) as never;
    const tool = new McpCallTool(config);
    const out = tool.toClassifierInput({
      toolName: 'mcp__weather__forecast',
      arguments: { city: 'Seattle' },
    }) as Record<string, unknown>;
    expect(out['via_meta_tool']).toBe('mcp_call');
    expect(out['qualified_tool_name']).toBe('mcp__weather__forecast');
    expect(out['underlying']).toEqual(innerClassifier);
    expect(entry.tool.toClassifierInput).toHaveBeenCalledWith({
      city: 'Seattle',
    });
  });

  it('falls back to a meta-only classifier payload when the tool is unknown', () => {
    const config = makeFakeConfig([]) as never;
    const tool = new McpCallTool(config);
    const out = tool.toClassifierInput({
      toolName: 'mcp__missing__tool',
      arguments: { a: 1 },
    }) as Record<string, unknown>;
    expect(out['via_meta_tool']).toBe('mcp_call');
    expect(out['qualified_tool_name']).toBe('mcp__missing__tool');
    expect(out['arguments']).toBe('{"a":1}');
    // No `underlying` key when resolution fails.
    // 解決に失敗したときは `underlying` キーを含めない（代わりに引数を JSON 文字列で入れる）
    expect(out['underlying']).toBeUndefined();
  });

  // 【補足】長い引数を途中で切り詰めないこと。切り詰めると末尾に危険な内容を隠して分類器をすり抜けられるため。
  it('keeps long meta-only arguments whole', () => {
    const config = makeFakeConfig([]) as never;
    const tool = new McpCallTool(config);
    const body = 'x'.repeat(5000) + 'TAIL';
    const out = tool.toClassifierInput({
      toolName: 'mcp__missing__tool',
      arguments: { body },
    }) as Record<string, unknown>;
    expect(out['arguments']).toBe(JSON.stringify({ body }));
  });
});
