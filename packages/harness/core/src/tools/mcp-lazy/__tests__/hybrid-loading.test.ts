/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODE_MODE_FEATURE_ENV } from '../../../config-service/features/codeMode.js';
import type { Config } from '../../../config/config.js';
import { DiscoveredMCPTool } from '../../../mcp/tools/mcp-tool.js';
import { SessionMcpManager } from '../../../mcp/sessionMcpManager/index.js';
import type { McpManager } from '../../../mcp/mcpManager.js';
import { McpSettingsGate } from '../../../mcp/gate.js';
import { ToolRegistry } from '../../tool-registry.js';
import { CodeModeTool } from '../../code-mode.js';
import { defineDeclarativeTool } from '../../define-tool.js';
import { Kind, type ToolResult } from '../../tools.js';
import type { ToolExposureHints } from '../../../codemode/types.js';
import { makeFakeConfig } from '../../../test-utils/config.js';
import {
  MCP_CALL_TOOL_NAME,
  MCP_GET_TOOL_NAME,
  MCP_LIST_TOOL_NAME,
} from '../index.js';

// 【補足】このファイルの役割: MCP ツールの「ハイブリッド遅延読み込み」の結合テスト。
// MCP サーバーのツールが多いと、全ツールのスキーマを毎回 LLM に送るだけでコンテキスト
// （トークン）を大量に消費する。そこで次のような公開方式を切り替える:
//   - eager（即時）: 各 MCP ツールを通常のツールとしてそのまま LLM に宣言する
//   - lazy（遅延）: 個別ツールは宣言せず、mcp_list / mcp_get / mcp_call の 3 つのメタツールで
//     「一覧を見る → スキーマを取る → 呼ぶ」を LLM にさせる
//   - deferred（後回し登録）: CodeMode（LLM がスクリプトを書いてツールを呼ぶ機能）が使える場合、
//     ツールはレジストリに登録するが LLM への宣言は省き、CodeMode のスクリプトから呼ばせる
// CodeMode の設定（mode: 'on' / 'only' / 'off'、deferredTools パターン）や alwaysLoad 指定により、
// 「LLM に宣言されるツール」「CodeMode から呼べるツール（programmatic catalog）」
// 「サブエージェント（CodeMode なし）から見えるツール」がどう変わるかを検証する。
// 関連: mcp/sessionMcpManager/sessionMcpManager.ts（登録方式の決定）、tools/tool-registry.ts、tools/code-mode.ts。

// 【補足】テスト用の DiscoveredMCPTool（MCP サーバーから発見されたツール）を作る。サーバー名は 'ide' 固定。
// コンストラクタ引数が多いので、関係ないものは undefined で埋め、最後の extension で
// exposedName（公開名）や alwaysLoad（常に LLM に宣言する）を指定できるようにしている。
// `{} as never` はこのテストで使わない MCP クライアントのダミー。
function createTool(
  rawName: string,
  extension?: { exposedName?: string; alwaysLoad?: boolean },
): DiscoveredMCPTool {
  return new DiscoveredMCPTool(
    {} as never,
    'ide',
    rawName,
    `${rawName} description`,
    { type: 'object', properties: {} },
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    extension,
  );
}

// 【補足】本物の SessionMcpManager を作り、config にレジストリとマネージャーを直接差し込む。
// 実際の MCP 接続は行わず、getAllDiscoveredMcpTools を spy で差し替えて、戻り値の discovered（Map）を
// 書き換えるだけで「サーバーから発見されたツール」を自由に変えられるようにしている。
// config.mcpToolListChange() は「ツール一覧が変わった」通知で、マネージャーがレジストリへ再公開する契機になる。
function createManager(config: Config, registry: ToolRegistry) {
  const manager = new SessionMcpManager(
    config,
    {} as McpManager,
    new McpSettingsGate(),
    {
      lazyMode: config.getMcpLazyLoad(),
    },
  );
  Object.assign(config, { _toolRegistry: registry, mcpClientManager: manager });
  const discovered = new Map<string, DiscoveredMCPTool[]>();
  vi.spyOn(manager, 'getAllDiscoveredMcpTools').mockImplementation(() =>
    [...discovered].flatMap(([serverName, tools]) =>
      tools.map((tool) => ({
        qualifiedName: tool.name,
        serverName,
        toolName: tool.serverToolName,
        description: tool.description,
        inputSchema: tool.parameterSchema,
        tool,
        alwaysLoad: tool.alwaysLoad,
        source: 'sdk' as const,
      })),
    ),
  );
  config.mcpToolListChange();
  return { manager, discovered };
}

describe('MCP hybrid lazy loading', () => {
  // 【補足】CodeMode 機能はフィーチャーフラグ（環境変数）で有効化される。vi.stubEnv で一時的に有効にし、
  // afterEach の vi.unstubAllEnvs() で元に戻す。
  beforeEach(() => vi.stubEnv(CODE_MODE_FEATURE_ENV, '1'));
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】CodeMode が使えるなら、lazy 設定（mcpLazyLoad: true）でも lazy ではなく deferred になることを、
  // 設定を何度も切り替えながら検証するシナリオテスト。流れ:
  //   1. mode='only'（LLM には CodeMode だけを宣言）で状態を確認（assertOnlyMode）
  //   2. lazy 設定を再適用しても同じ状態のまま
  //   3. mode='on'（CodeMode と通常ツールを併用）に変えると、宣言は CodeMode ＋ alwaysLoad のツール
  //   4. lazy 設定を false にしても deferred のまま（CodeMode があれば lazy 設定は無関係）
  //   5. 'only' に戻して再確認し、最後にツール一覧から Write を消すと登録からも消える
  // mode は let 変数で、getSetting のクロージャ（関数が外側の変数を参照し続ける仕組み）から毎回読まれるため、
  // 代入するだけで設定変更を表現できる。
  it('replaces lazy loading with deferred registration when CodeMode is available', () => {
    let mode = 'only';
    const config = makeFakeConfig({
      mcpLazyLoad: true,
      getSetting: (section) =>
        section === 'codeMode' ? { mode } : undefined,
    });
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new CodeModeTool(config));
    const { manager, discovered } = createManager(config, registry);
    const read = createTool('Read');
    const write = createTool('Write');
    const pinned = createTool('Pinned', { alwaysLoad: true });
    discovered.set('ide', [read, write, pinned]);
    config.mcpToolListChange();

    // An agent without CodeMode inherits the main registry's tools.
    // CodeMode を持たないエージェント（サブエージェントなど）は、メインレジストリのツールを引き継ぐ。
    // 【補足】CodeMode 以外の全ツールをコピーした子レジストリを作り、その見え方を確認するためのヘルパー。
    const withoutCodeMode = () => {
      const child = new ToolRegistry(config);
      for (const tool of registry.getAllKnownTools())
        if (tool.name !== 'CodeMode') child.registerTool(tool);
      return child;
    };
    // 【補足】mode='only' のときに成り立つべき状態をまとめて検証するヘルパー:
    // - lazy ではなく deferred。MCP ツール本体もメタツール 3 つもレジストリには登録済み
    // - LLM に宣言されるのは CodeMode だけ。CodeMode から呼べるカタログには全 MCP ツール
    // - CodeMode なしの子エージェントには、alwaysLoad の Pinned ＋ メタツール 3 つが宣言される
    // - 遅延扱い（lazy discovered）なのは alwaysLoad でない Read / Write だけ
    const assertOnlyMode = () => {
      expect(manager.peekLazyMode()).toBe(false);
      expect(manager.peekRegistrationMode()).toBe('deferred');
      expect(registry.getTool(read.name)).toBe(read);
      expect(registry.getTool(write.name)).toBe(write);
      for (const name of [
        MCP_CALL_TOOL_NAME,
        MCP_GET_TOOL_NAME,
        MCP_LIST_TOOL_NAME,
      ]) {
        expect(registry.getKnownTool(name)).toBeDefined();
      }
      // CodeMode reaches every MCP tool through script discovery.
      // CodeMode はスクリプト内のツール探索を通じて、すべての MCP ツールに到達できる。
      expect(
        registry.getModelFunctionDeclarations().map((tool) => tool.name),
      ).toEqual(['CodeMode']);
      expect(registry.getToolView().codeMode).toBe('only');
      expect(
        registry
          .getProgrammaticToolCatalog()
          .map((tool) => tool.name)
          .sort(),
      ).toEqual([pinned.name, read.name, write.name].sort());
      // Other agents keep the meta tools; only alwaysLoad stays declared.
      // 他のエージェントはメタツールを使い続け、個別ツールで宣言されたままなのは alwaysLoad のものだけ。
      const child = withoutCodeMode();
      expect(
        child
          .getModelFunctionDeclarations()
          .map((tool) => tool.name)
          .sort(),
      ).toEqual(
        [pinned.name, MCP_CALL_TOOL_NAME, MCP_GET_TOOL_NAME, MCP_LIST_TOOL_NAME].sort(),
      );
      expect(child.getToolView().codeMode).toBeUndefined();
      expect(
        manager.getLazyDiscoveredMcpTools().map((entry) => entry.qualifiedName),
      ).toEqual([read.name, write.name]);
      expect(
        manager.getLazyMcpServerSnapshot()?.map((server) => server.toolNames),
      ).toEqual([[read.name, write.name]]);
    };
    assertOnlyMode();

    config.setMcpLazyLoad(true);
    manager.syncLazyMode();
    assertOnlyMode();

    // In on mode CodeMode scripts also reach every MCP tool.
    // on モードでも、CodeMode のスクリプトからはすべての MCP ツールに到達できる。
    mode = 'on';
    manager.syncLazyMode();
    expect(manager.peekRegistrationMode()).toBe('deferred');
    expect(registry.getTool(read.name)).toBe(read);
    expect(
      registry.getModelFunctionDeclarations().map((tool) => tool.name),
    ).toEqual(['CodeMode', pinned.name]);
    // The lazy preference does not matter once CodeMode is available.
    // CodeMode が使える以上、lazy の設定値は結果に影響しない。
    config.setMcpLazyLoad(false);
    manager.syncLazyMode();
    expect(manager.peekRegistrationMode()).toBe('deferred');
    expect(
      registry.getModelFunctionDeclarations().map((tool) => tool.name),
    ).toEqual(['CodeMode', pinned.name]);
    config.setMcpLazyLoad(true);
    manager.syncLazyMode();
    mode = 'only';
    manager.syncLazyMode();
    assertOnlyMode();

    // 【補足】サーバー側で Write ツールが消えた状況を再現。通知後、レジストリとカタログからも消えること。
    discovered.set('ide', [read, pinned]);
    config.mcpToolListChange();
    expect(registry.getKnownTool(write.name)).toBeUndefined();
    expect(
      registry
        .getProgrammaticToolCatalog()
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([pinned.name, read.name].sort());
  });

  // 【補足】MCP ではない組み込みツールの後回し（deferral）。ツール定義の exposureHints で
  //   - defaultDeferred: CodeMode があるときは既定で LLM に宣言せず CodeMode 経由で呼ばせる
  //   - longRunning: 長時間かかる（説明文に「status=running になるので CodeModeWait で待つ」旨が付く）
  //   - modelOnly: LLM が直接呼ぶ専用（CodeMode のカタログには入らず、後回しにもされない）
  // を指定できる。3 つのテスト用ツール Slow / Plain / Direct でこれらの組み合わせを試す。
  describe('built-in deferral', () => {
    // 【補足】defineDeclarativeTool で最小限のツールクラスを作るヘルパー。実行しても空結果を返すだけ。
    const define = (name: string, exposureHints?: ToolExposureHints) =>
      defineDeclarativeTool<Record<string, never>, ToolResult, Config>({
        name,
        displayName: name,
        description: `${name} does a thing. Second sentence is omitted.`,
        kind: Kind.Read,
        parameterSchema: { type: 'object', properties: {} },
        exposureHints,
        execute: async () => ({ llmContent: '', returnDisplay: '' }),
      });
    const Slow = define('Slow', { defaultDeferred: true, longRunning: true });
    const Plain = define('Plain');
    const Direct = define('Direct', { modelOnly: true });
    // 【補足】setup: codeMode 設定を与えて 3 ツール（＋必要なら CodeMode）を登録したレジストリを返す。
    // visible: LLM に宣言されるツール名（ソート済み）。codeModeDescription: CodeMode ツールの説明文。
    // 後回しにされたツールは CodeMode の説明文の中に「- 名前: 1 文目の説明」として列挙される。
    const setup = (codeMode: Record<string, unknown>, withCodeMode: boolean) => {
      const config = makeFakeConfig({
        getSetting: (section) =>
          section === 'codeMode' ? codeMode : undefined,
      });
      const registry = new ToolRegistry(config);
      for (const Tool of [Slow, Plain, Direct]) registry.registerTool(new Tool(config));
      if (withCodeMode) registry.registerTool(new CodeModeTool(config));
      return registry;
    };
    const visible = (registry: ToolRegistry) =>
      registry
        .getModelFunctionDeclarations()
        .map((tool) => tool.name)
        .sort();
    const codeModeDescription = (registry: ToolRegistry) =>
      registry
        .getFunctionDeclarations()
        .find((tool) => tool.name === 'CodeMode')!.description!;

    it.each(['on', 'only'])(
      'hides default-deferred tools from CodeMode agents in %s mode and lists them by name',
      (mode) => {
        const registry = setup({ mode }, true);
        expect(visible(registry)).toEqual(
          mode === 'on'
            ? ['CodeMode', 'Direct', 'Plain']
            : ['CodeMode', 'Direct'],
        );
        const description = codeModeDescription(registry);
        expect(description).toContain(
          '- Slow: Slow does a thing. May take minutes; expect status=running and continue with CodeModeWait.',
        );
        expect(description).not.toContain('Slow does a thing. Second');
        // Deferred signatures are never inlined, even in only mode.
        // 後回しツールの呼び出しシグネチャ（引数の形）は、only モードでも説明文に埋め込まれない。
        // 【補足】only モードでは Plain も宣言から消えるが、こちらは後回しではなくカタログ経由で扱われる。
        expect(description).not.toContain('Slow(args');
        expect(
          registry
            .getProgrammaticToolCatalog()
            .map((tool) => tool.name)
            .sort(),
        ).toEqual(['Plain', 'Slow']);
      },
    );

    // 【補足】CodeMode が無いエージェントでは後回しにすると呼ぶ手段が無くなるため、全ツールを宣言する。
    it('keeps deferred built-ins declared for agents without CodeMode', () => {
      expect(visible(setup({ mode: 'on' }, false))).toEqual([
        'Direct',
        'Plain',
        'Slow',
      ]);
    });

    // 【補足】設定 deferredTools のパターン: 'Pl*' は後回しに追加（opt-in）、'!Slow' は後回しから除外、
    // 'Direct' は modelOnly なので指定しても無視される。結果として Plain だけが後回しになる。
    it('applies settings patterns: opt-in, !exclusion and ignored model-only tools', () => {
      const registry = setup(
        { mode: 'on', deferredTools: ['Pl*', '!Slow', 'Direct'] },
        true,
      );
      expect(visible(registry)).toEqual(['CodeMode', 'Direct', 'Slow']);
      expect(codeModeDescription(registry)).toContain('- Plain: Plain does a thing.');
      expect(codeModeDescription(registry)).not.toContain('- Slow:');
    });
  });

  // 【補足】MCP ツールにも deferredTools パターンが効く。`mcp__ide__*` で ide サーバーの全ツールを後回しにし、
  // `!mcp__ide__Keep` で Keep だけ宣言に残す。CodeMode があるのでメタツール（mcp_list 等）は宣言されない。
  it('defers MCP tools named by codeMode.deferredTools and keeps exclusions declared', () => {
    const config = makeFakeConfig({
      getSetting: (section) =>
        section === 'codeMode'
          ? { mode: 'on', deferredTools: ['mcp__ide__*', '!mcp__ide__Keep'] }
          : undefined,
    });
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new CodeModeTool(config));
    const { manager, discovered } = createManager(config, registry);
    const hidden = createTool('Hide');
    const kept = createTool('Keep');
    discovered.set('ide', [hidden, kept]);
    config.mcpToolListChange();

    expect(manager.peekRegistrationMode()).toBe('deferred');
    const names = registry.getModelFunctionDeclarations().map((t) => t.name);
    expect(names).toContain(kept.name);
    expect(names).not.toContain(hidden.name);
    expect(names).not.toContain(MCP_LIST_TOOL_NAME);
    expect(
      manager.getLazyDiscoveredMcpTools().map((entry) => entry.qualifiedName),
    ).toEqual([hidden.name]);
  });

  // 【補足】サーバー設定側で deferred: true が付いた docs サーバーのツールは on モードで後回しになり、
  // `!mcp__ide__*` で除外された ide サーバーのツールは宣言に残る。CodeMode の説明文には
  // 「省略したツールは CodeMode 内でのみ呼べる」旨が入り、mcp.call（メタツール経由の呼び方）の案内は入らない。
  it('defers MCP servers in on mode unless a pattern keeps them declared', () => {
    const config = makeFakeConfig({
      getSetting: (section) =>
        section === 'codeMode'
          ? { mode: 'on', deferredTools: ['!mcp__ide__*'] }
          : undefined,
    });
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new CodeModeTool(config));
    const { manager, discovered } = createManager(config, registry);
    const direct = createTool('Read');
    const deferred = new DiscoveredMCPTool(
      {} as never,
      'docs',
      'search',
      'search docs',
      { type: 'object', properties: {} },
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { deferred: true },
    );
    discovered.set('ide', [direct]);
    discovered.set('docs', [deferred]);
    config.mcpToolListChange();

    expect(manager.peekRegistrationMode()).toBe('deferred');
    expect(
      registry.getModelFunctionDeclarations().map((tool) => tool.name),
    ).toEqual(expect.arrayContaining(['CodeMode', direct.name]));
    expect(
      registry.getModelFunctionDeclarations().map((tool) => tool.name),
    ).not.toContain(deferred.name);
    expect(
      registry.getModelFunctionDeclarations().map((tool) => tool.name),
    ).not.toContain(MCP_CALL_TOOL_NAME);
    expect(
      registry.getProgrammaticToolCatalog().map((tool) => tool.name),
    ).toContain(deferred.name);
    expect(
      manager.getLazyDiscoveredMcpTools().map((entry) => entry.qualifiedName),
    ).toEqual([deferred.name]);
    const description = registry
      .getFunctionDeclarations()
      .find((tool) => tool.name === 'CodeMode')?.description;
    expect(description).toContain(
      'Omitted tools are callable only inside CodeMode.',
    );
    expect(description).not.toContain('mcp.call');
  });

  // 【補足】CodeMode off・lazy off なら eager。メタツールはレジストリに登録されている（後から lazy に
  // 切り替えても使えるよう）が、遅延対象が無いので LLM には宣言されない（無駄なトークン消費を避ける）。
  it('keeps the meta tools registered but undeclared while nothing is deferred', () => {
    const config = makeFakeConfig({
      mcpLazyLoad: false,
      getSetting: (section) => section === 'codeMode' ? { mode: 'off' } : undefined,
    });
    const registry = new ToolRegistry(config, true);
    const { manager, discovered } = createManager(config, registry);
    const read = createTool('Read');
    discovered.set('ide', [read]);
    config.mcpToolListChange();

    expect(manager.peekRegistrationMode()).toBe('eager');
    expect(registry.getKnownTool(MCP_CALL_TOOL_NAME)).toBeDefined();
    expect(
      registry.getModelFunctionDeclarations().map((tool) => tool.name),
    ).toEqual([read.name]);
    expect(manager.getLazyMcpServerSnapshot()).toEqual([]);
  });

});
