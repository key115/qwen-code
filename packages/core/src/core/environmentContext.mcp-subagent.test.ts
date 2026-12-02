/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { Config } from '../config/config.js';
import type { MCPServerConfig } from '../config/config.js';
import { buildMcpServerInstructionsReminder } from './environmentContext.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { CallableTool } from '@google/genai';
import {
  rebuildToolRegistryOnOverride,
  hasRebuiltToolRegistry,
} from '../tools/agent/agent.js';

// 【補足】このファイルの役割: サブエージェント用のツールレジストリ（ToolRegistry）には MCP サーバーの
// instructions（サーバーが提供する利用上の指示文）が引き継がれず、そのため
// environmentContext.ts の buildMcpServerInstructionsReminder() がサブエージェントでは null を返す、
// という前提を固定（pin）する回帰テスト。実際の Config / ToolRegistry を生成して検証する（モックは最小限）。
// 関連: tools/agent/agent.ts の rebuildToolRegistryOnOverride()（サブエージェント起動時に呼ばれ、
// subagents/subagent-manager.ts や agents/backends/InProcessBackend.ts からも使われる）。

// Why this exists.
//
// `getInitialChatHistory` gates three of its four reminder parts and leaves
// `buildMcpServerInstructionsReminder` ungated, which reads as an oversight:
// the skills and deferred-tools reminders are both suppressed for subagents
// precisely because announcing something the agent cannot use wastes a turn.
//
// The MCP part needs no gate, and this pins the reason so the asymmetry is not
// "fixed" into a behaviour change. Server instructions live on the
// `McpClientManager` that each `ToolRegistry` constructs for itself, and they
// are populated only by discovery. A subagent's registry is built with
// `skipDiscovery: true`, and `copyDiscoveredToolsFrom` copies TOOLS from the
// parent — not instructions. So the map is empty and the reminder is already
// null, without a flag.
//
// The failure this guards against is a future change that shares the parent's
// manager, or copies instructions along with the tools: the reminder would
// start riding into every subagent's first message silently, since nothing
// else asserts it does not.
//
// 日本語
// このテストが存在する理由。
//
// `getInitialChatHistory` は 4 つあるリマインダー部品のうち 3 つに条件（ゲート）をかけているが、
// `buildMcpServerInstructionsReminder` にはかけていない。これは見落としのように見える:
// スキルのリマインダーと遅延ツール（deferred tools）のリマインダーは、エージェントが使えないものを
// 告知してもターンを無駄にするだけなので、まさにその理由でサブエージェントでは抑止されているからだ。
//
// MCP の部品にはゲートが不要であり、このテストはその理由を固定して、この非対称性が「修正」されて
// 挙動変更につながらないようにする。サーバーの instructions は、各 `ToolRegistry` が自前で生成する
// `McpClientManager` 上に保持され、ディスカバリー（discovery）によってのみ設定される。
// サブエージェントのレジストリは `skipDiscovery: true` で構築され、`copyDiscoveredToolsFrom` は親から
// ツールをコピーするだけで instructions はコピーしない。したがってマップは空で、フラグなしでも
// リマインダーは既に null になる。
//
// このテストが防ぐ失敗は、将来の変更で親のマネージャーを共有したり、ツールと一緒に instructions も
// コピーしたりするケースだ。そうなるとリマインダーがすべてのサブエージェントの最初のメッセージに
// 黙って紛れ込むようになる。それが起きていないことを確認しているのは、ここ以外に無いからだ。
describe('MCP server instructions and subagent registries', () => {
  // 【補足】テストごとに生成した Config を貯め、afterEach で shutdown() して後始末する（リソースリーク防止）。
  const configs: Config[] = [];

  afterEach(async () => {
    while (configs.length) {
      await configs.pop()?.shutdown();
    }
  });

  function makeConfig(mcpServers: Record<string, MCPServerConfig>): Config {
    const config = new Config({
      sessionId: `mcp-subagent-${configs.length}`,
      targetDir: process.cwd(),
      cwd: process.cwd(),
      debugMode: false,
      model: 'test-model',
      mcpServers,
    });
    configs.push(config);
    return config;
  }

  // 【補足】skipDiscovery で作ったサブエージェント用レジストリには instructions が 0 件で、
  // リマインダーが null になることを確認する。initialize の skip* オプションは LLM・フック・MCP 接続などの
  // 重い初期化を省き、テストを外部依存なしで動かすためのもの。
  it('leaves a skipDiscovery registry with no server instructions', async () => {
    const config = makeConfig({ 'server-a': { command: 'a' } });
    await config.initialize({
      skipLlmInitialization: true,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipFileCheckpointing: true,
    });

    // The shape `AgentTool` builds for every subagent launch.
    // `AgentTool` がサブエージェント起動のたびに構築するのと同じ形。
    const subagentRegistry = await config.createToolRegistry(undefined, {
      skipDiscovery: true,
      forSubAgent: true,
    });

    expect(subagentRegistry.getMcpServerInstructions().size).toBe(0);
    expect(buildMcpServerInstructionsReminder(subagentRegistry)).toBeNull();
  });

  it('leaves a long-lived override unmarked when asked', async () => {
    // The marker means "a descendant may skip its own rebuild", and
    // `hasRebuiltToolRegistry` reads it through the PROTOTYPE CHAIN. On a
    // short-lived per-launch override that is the point; on a config an agent
    // keeps — `InProcessBackend`'s per-agent config — it hands that permission
    // to every wrapper built on it later.
    //
    // The one that matters is a dir-scoped workflow dispatch: its wrapper
    // rebinds only the dir getters, so the rebuild it would otherwise run is
    // the sole re-anchoring that lifts the subagent's tools above the wrapper.
    // Skipped, relative paths resolve against the parent's working directory
    // instead of the provisioned worktree.
    //
    // 日本語
    // このマーカーは「子孫は自分の再構築（rebuild）を省略してよい」という意味で、
    // `hasRebuiltToolRegistry` はそれをプロトタイプチェーン経由で読む。起動ごとの短命なオーバーライドでは
    // それこそが狙いだが、エージェントが保持し続ける config（`InProcessBackend` のエージェント単位の config）
    // に付けると、後でその上に作られるすべてのラッパーへその許可を渡してしまう。
    //
    // 問題になるのはディレクトリスコープのワークフローディスパッチだ。そのラッパーはディレクトリ系の
    // getter だけを差し替えるため、本来実行されるはずの再構築が、サブエージェントのツールをラッパーより
    // 上に再アンカーする唯一の手段になる。それが省略されると、相対パスは用意されたワークツリーではなく
    // 親の作業ディレクトリ基準で解決されてしまう。
    //
    // 【補足】`Object.create(config)` は config をプロトタイプに持つ新オブジェクトを作る
    // （Java の継承ではなく、JavaScript のプロトタイプ委譲で「一部だけ上書きした派生 config」を作る手法）。
    // markRebuilt: false を渡すと長寿命オーバーライドにマーカーが付かないことを確認している。
    const config = makeConfig({ 'server-a': { command: 'a' } });
    await config.initialize({
      skipLlmInitialization: true,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipFileCheckpointing: true,
    });

    const longLived = Object.create(config) as typeof config;
    await rebuildToolRegistryOnOverride(longLived, config, {
      markRebuilt: false,
    });
    expect(hasRebuiltToolRegistry(longLived)).toBe(false);
    // …and a wrapper on it still owes its own rebuild.
    // …そしてその上のラッパーは、依然として自分自身の再構築を行う必要がある。
    const dirScoped = Object.create(longLived) as typeof config;
    expect(hasRebuiltToolRegistry(dirScoped)).toBe(false);

    // The default is unchanged for the per-launch callers that want it.
    // それを望む起動ごとの呼び出し元に対しては、デフォルト（マーカーを付ける）挙動は変わらない。
    const perLaunch = Object.create(config) as typeof config;
    await rebuildToolRegistryOnOverride(perLaunch, config);
    expect(hasRebuiltToolRegistry(perLaunch)).toBe(true);
  });

  it('does not carry instructions across a tool copy from the parent', async () => {
    // Drives `rebuildToolRegistryOnOverride` itself — the function the spawn
    // path uses — rather than re-enacting its two steps. Re-enacting them
    // pins `copyDiscoveredToolsFrom`'s contract only, and a change that
    // propagated instructions inside the rebuild would survive.
    // 2 つの手順を再現するのではなく、`rebuildToolRegistryOnOverride` そのもの — 起動（spawn）経路が使う関数 — を
    // 駆動する。手順を再現するだけでは `copyDiscoveredToolsFrom` の契約しか固定できず、再構築の内部で
    // instructions を伝播させる変更が入っても見逃してしまう。
    const config = makeConfig({ 'server-a': { command: 'a' } });
    await config.initialize({
      skipLlmInitialization: true,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipFileCheckpointing: true,
    });

    // The parent must actually HOLD instructions, or this asserts nothing:
    // discovery is skipped in tests, so an un-stubbed parent reports an empty
    // map and the copy below would be trivially empty either way. (Measured:
    // without this stub a mutation that propagates instructions still passes.)
    //
    // Stubbed on the MANAGER, not on the registry getter. Instructions live on
    // `McpClientManager`; the registry method only delegates. A subagent
    // registry that SHARED the parent's manager would read the real manager
    // and never touch a registry-level stub — measured: with the stub one
    // layer up, `this.mcpClientManager = source.mcpClientManager` in the copy
    // survives green, while in production that shares live connected clients.
    //
    // 日本語
    // 親が実際に instructions を「保持して」いなければ、このテストは何も検証しないことになる:
    // テストではディスカバリーを省略しているので、スタブ化しない親は空のマップを返し、下のコピーは
    // どのみち空になる。（実測: このスタブが無いと、instructions を伝播させる変異（mutation）でもテストが通ってしまう。）
    //
    // スタブはレジストリの getter ではなくマネージャー（MANAGER）に対してかける。instructions は
    // `McpClientManager` 上にあり、レジストリのメソッドは委譲しているだけだ。親のマネージャーを共有する
    // サブエージェントレジストリは本物のマネージャーを読むので、レジストリ層のスタブには触れない。
    // 実測: スタブを 1 層上に置くと、コピー処理中の `this.mcpClientManager = source.mcpClientManager` が
    // 緑のまま残ってしまうが、本番ではそれは接続中のクライアントを共有することになる。
    //
    // 【補足】vi.spyOn(...).mockReturnValue(...) は既存オブジェクトのメソッドを監視しつつ戻り値だけ差し替える
    // （Mockito の spy + when().thenReturn() に相当）。
    const parent = config.getToolRegistry();
    vi.spyOn(
      parent.getMcpClientManager(),
      'getServerInstructions',
    ).mockReturnValue(new Map([['server-a', 'Prefer concise replies.']]));
    expect(parent.getMcpServerInstructions().size).toBe(1);

    // …and the parent must hold a discovered TOOL, or the copy below iterates
    // an empty map and its body never runs. A change that propagated a copied
    // tool's server instructions — a shape closer to this method's tools-only
    // design than a whole-map copy — would then copy nothing and leave the
    // assertions green, blessing the regression this file exists to catch.
    //
    // 日本語
    // …さらに親はディスカバリー済みのツールを保持していなければならない。そうでないと下のコピーは
    // 空のマップを反復するだけで本体が一度も実行されない。コピーしたツールのサーバー instructions を
    // 伝播させる変更（マップ全体のコピーより、このメソッドのツールのみという設計に近い形）は、
    // その場合何もコピーせずアサーションを緑のままにし、このファイルが捕まえるべき退行を見逃してしまう。
    parent.registerTool(
      new DiscoveredMCPTool(
        {} as CallableTool,
        'server-a',
        'do_thing',
        'A discovered tool from server-a.',
        { type: 'object', properties: {} },
      ),
    );

    const override = Object.create(config) as typeof config;
    await rebuildToolRegistryOnOverride(override, config);
    const subagentRegistry = override.getToolRegistry();

    // The rebuild really produced a different registry that took the copy.
    // 再構築によって、コピーを受け取った別のレジストリが実際に作られたこと。
    // 【補足】MCP ツールの登録名は `mcp__<サーバー名>__<ツール名>` 形式。
    expect(subagentRegistry).not.toBe(parent);
    expect(subagentRegistry.getTool('mcp__server-a__do_thing')).toBeDefined();

    expect(subagentRegistry.getMcpServerInstructions().size).toBe(0);
    expect(buildMcpServerInstructionsReminder(subagentRegistry)).toBeNull();
    // The structural half: sharing the manager is the other way instructions
    // could arrive, and it would defeat any assertion phrased on contents
    // alone once the parent's manager holds real clients.
    // 構造面の検証: マネージャーの共有は instructions が届きうるもう一つの経路であり、親のマネージャーが
    // 本物のクライアントを保持するようになると、内容だけを見るアサーションでは検出できなくなる。
    expect(subagentRegistry.getMcpClientManager()).not.toBe(
      parent.getMcpClientManager(),
    );
  });
});
