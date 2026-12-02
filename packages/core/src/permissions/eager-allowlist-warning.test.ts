/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeFakeConfig } from '../test-utils/config.js';
import type { Config } from '../config/config.js';
import { PermissionManager } from './permission-manager.js';
import { ToolRegistry, type ToolFactory } from '../tools/tool-registry.js';
import {
  MCPServerStatus,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from '../tools/mcp-status.js';

/**
 * The coverage check only reads names, so a factory that is ever invoked
 * means the check started warming tools it has no business warming.
 *
 * 日本語
 * 網羅性の確認が参照するのは名前だけです。ファクトリーが一度でも実行されたら、確認処理が本来初期化すべきでないツールまで初期化したことになります。
 */
const neverCalledFactory: ToolFactory = async () => {
  throw new Error('tool factory must not be invoked by the eager check');
};

/**
 * A real `Config` + `PermissionManager` + `ToolRegistry`, wired the way
 * `Config.initialize()` wires them (permission manager first), without the
 * irrelevant rest of `initialize()` (skills, memory, telemetry). The prompt and
 * resource registries come from `initializeInternal`, so tests drive MCP
 * discovery through the client manager instead of `discoverAllTools()`.
 *
 * 日本語
 * 実物の `Config`、`PermissionManager`、`ToolRegistry` を、`Config.initialize()` と同じ順序（権限マネージャーが先）で接続します。スキル、メモリ、テレメトリーなど関係のない初期処理は省きます。プロンプトとリソースのレジストリは initializeInternal から得られるため、テストでは `discoverAllTools()` ではなくクライアントマネージャーから MCP を検出します。
 */
function makeSession(opts: {
  eagerTools: string[];
  registered?: string[];
  mcpServers?: Record<string, { command: string; args?: string[] }>;
}) {
  const config = makeFakeConfig({
    eagerTools: opts.eagerTools,
    trustedFolder: true,
    ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
  });
  const permissionManager = new PermissionManager(config);
  permissionManager.initialize();
  const registry = new ToolRegistry(config);
  for (const name of opts.registered ?? []) {
    registry.registerFactory(name, neverCalledFactory);
  }
  // Same two assignments `Config.initialize()` / `createToolRegistry()` make.
  //
  // 日本語
  // `Config.initialize()` と `createToolRegistry()` が行うのと同じ2つの代入です。
  Object.assign(config, { permissionManager, toolRegistry: registry });
  return { config, permissionManager, registry };
}

/**
 * Runs a real MCP discovery pass to its COMPLETED boundary: incremental is the
 * default startup path (`Config.startMcpDiscoveryInBackground()`), bulk the
 * legacy blocking path behind `ToolRegistry.discoverAllTools()`.
 *
 * 日本語
 * 実物の MCP 検出処理を COMPLETED まで実行します。増分方式は `Config.startMcpDiscoveryInBackground()` による既定の起動経路、一括方式は `ToolRegistry.discoverAllTools()` の従来のブロッキング経路です。
 */
async function runDiscoveryPass(
  registry: ToolRegistry,
  config: Config,
  mode: 'incremental' | 'bulk' = 'incremental',
): Promise<void> {
  const manager = registry.getMcpClientManager();
  await (mode === 'incremental'
    ? manager.discoverAllMcpToolsIncremental(config)
    : manager.discoverAllMcpTools(config));
}

describe('tools.eager entries that match no discovered tool (#12435)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  const touchedServers: string[] = [];

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    while (touchedServers.length > 0) {
      removeMCPServerStatus(touchedServers.pop() as string);
    }
    vi.restoreAllMocks();
  });

  function eagerWarnings(marker = 'tools.eager'): string[] {
    return warnSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.includes(marker));
  }

  /** Builds a session, runs one discovery pass, returns the eager warnings. （セッションを組み立て、検出を1回実行し、先行登録設定に関する警告を返します。） */
  async function warningsAfterPass(
    opts: Parameters<typeof makeSession>[0],
    mode?: 'incremental' | 'bulk',
  ): Promise<string[]> {
    const { config, registry } = makeSession(opts);
    await runDiscoveryPass(registry, config, mode);
    return eagerWarnings();
  }

  /** Direct calls, so the server-status branch runs without spawning a server. （サーバーを起動せずにサーバー状態の分岐を動かすため、直接呼び出します。） */
  async function check(
    session: ReturnType<typeof makeSession>,
  ): Promise<string[]> {
    const { warnOnUnmatchedEagerToolEntries } = await import(
      './eager-allowlist-coverage.js'
    );
    warnOnUnmatchedEagerToolEntries(session.config);
    return eagerWarnings();
  }

  function setStatus(server: string, status: MCPServerStatus): void {
    touchedServers.push(server);
    updateMCPServerStatus(server, status);
  }

  it('keeps a shape-valid dynamic typo silent about existence: the allowlist activates and defers built-ins', async () => {
    // The reported bug: `mcp__githb__create_issue` parses fine, so
    // `initialize()` keeps it and does NOT count it among the dropped entries
    // it warns about; nothing else checked whether it names a real tool.
    //
    // 日本語
    // 報告された不具合です。`mcp__githb__create_issue` は正常に解析できるため、
    // `initialize()` は設定を残し、警告する除外項目に含めません。
    // ほかに、その名前が実在するツールを指すかを確かめる処理はありませんでした。
    const { config, permissionManager, registry } = makeSession({
      eagerTools: ['mcp__githb__create_issue'],
      registered: ['read_file', 'run_shell_command'],
    });

    expect(permissionManager.isEagerToolAllowListActive()).toBe(true);
    await expect(
      permissionManager.getToolRegistrationStatus('read_file'),
    ).resolves.toBe('deferred');
    // MCP tools stay exempt, so the typo'd entry buys nothing at all.
    //
    // 日本語
    // MCP ツールは引き続き対象外なので、入力を誤ったこの項目には何の効果もありません。
    await expect(
      permissionManager.getToolRegistrationStatus('mcp__github__create_issue'),
    ).resolves.toBe('registered');

    await runDiscoveryPass(registry, config);

    // It was not dropped (that path has its own warning) ...
    //
    // 日本語
    // 項目は除外されていません。除外時には別の警告があります。
    expect(eagerWarnings('unusable entr')).toEqual([]);
    // ... and discovery completion adds the existence warning.
    //
    // 日本語
    // 検出完了時に、実在するツール名でないという警告が追加されます。
    expect(eagerWarnings()).toHaveLength(1);
    expect(eagerWarnings()[0]).toContain('mcp__githb__create_issue');
  });

  it('warns once when a dynamic entry matches no discovered tool', async () => {
    const warnings = await warningsAfterPass({
      eagerTools: ['mcp__githb__create_issue'],
      registered: ['read_file'],
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('mcp__githb__create_issue');
  });

  it('warns on the legacy blocking discovery pass too', async () => {
    const warnings = await warningsAfterPass(
      { eagerTools: ['mcp__githb__create_issue'], registered: ['read_file'] },
      'bulk',
    );

    expect(warnings).toHaveLength(1);
  });

  it('warns about a misspelt built-in entry as well', async () => {
    // Same registry-aware check, no `mcp__`-specific branch: a built-in typo
    // is silent on main for the same reason.
    //
    // 日本語
    // レジストリを使って同じように確認し、`mcp__` 専用の分岐は設けません。
    // 組み込みツールの入力間違いも、同じ理由で main では警告されません。
    const warnings = await warningsAfterPass({
      eagerTools: ['read_flie'],
      registered: ['read_file', 'run_shell_command'],
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('read_flie');
  });

  it('stays quiet when every entry names a registered tool', async () => {
    const { config, registry } = makeSession({
      eagerTools: ['ReadFile', 'mcp__github__create_issue'],
      registered: ['read_file', 'mcp__github__create_issue'],
    });
    setStatus('github', MCPServerStatus.CONNECTED);

    await runDiscoveryPass(registry, config);

    expect(eagerWarnings()).toEqual([]);
  });

  it('stays quiet for meta-category and alias entries', async () => {
    // `Read` / `Bash` normalise to `read_file` / `run_shell_command` in
    // `initialize()`, and `toolMatchesRuleToolName` expands them over their
    // family (`Read` covers `grep_search` even without `read_file`, `Bash`
    // covers `monitor`). Name equality would report all three as typos.
    //
    // 日本語
    // `Read` と `Bash` は `initialize()` で `read_file` と
    // `run_shell_command` に正規化され、`toolMatchesRuleToolName` が
    // それぞれの系統に展開します。`Read` は `read_file` がなくても `grep_search` に、
    // `Bash` は `monitor` に及びます。名前だけの完全一致では3件とも入力間違いと判定します。
    const warnings = await warningsAfterPass({
      eagerTools: ['Read', 'Bash', 'ListFiles'],
      registered: ['grep_search', 'monitor', 'list_directory'],
    });

    expect(warnings).toEqual([]);
  });

  it('matches a tool that is only a lazy factory (not warmed yet)', async () => {
    // Built-ins are registered as factories and warmed on first use, so the
    // candidate set has to come from names, not from instantiated tools —
    // otherwise every built-in entry warns before anything is warmed.
    //
    // 日本語
    // 組み込みツールはファクトリーとして登録され、初回利用時に初期化されます。
    // 候補はインスタンス化済みのツールではなく登録名から取る必要があります。
    // そうしないと、何も初期化されていない間は組み込みの項目すべてに警告が出ます。
    const { config, registry } = makeSession({
      eagerTools: ['ReadFile'],
      registered: ['read_file'],
    });
    // The factory is still unwarmed, so `read_file` exists by name only.
    //
    // 日本語
    // この時点ではファクトリーが未初期化なので、`read_file` は名前だけが登録されています。
    expect(registry.getAllToolNames()).toContain('read_file');

    await runDiscoveryPass(registry, config);

    expect(eagerWarnings()).toEqual([]);
  });

  it('warns each unmatched entry only once across re-discovery', async () => {
    const { config, registry } = makeSession({
      eagerTools: ['mcp__githb__create_issue', 'read_flie'],
      registered: ['read_file'],
    });

    await runDiscoveryPass(registry, config);
    await runDiscoveryPass(registry, config);
    await runDiscoveryPass(registry, config, 'bulk');

    const messages = eagerWarnings();
    expect(
      messages.filter((m) => m.includes('mcp__githb__create_issue')),
    ).toHaveLength(1);
    expect(messages.filter((m) => m.includes('read_flie'))).toHaveLength(1);
  });

  it('does not re-report entries initialize() already dropped', async () => {
    const warnings = await warningsAfterPass({
      eagerTools: ['Bash(unbalanced', ''],
      registered: ['read_file'],
    });

    // The dropped-entry warning is the only `tools.eager` output.
    //
    // 日本語
    // 除外項目の警告が、`tools.eager` に関する唯一の出力です。
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('unusable entr');
  });

  it('says nothing when no eager allowlist is active', async () => {
    // An explicitly empty list IS active but names nothing, so there is
    // nothing to be unmatched.
    //
    // 日本語
    // 明示的な空リストは有効です。名前を指定していないため、
    // 一致しない項目もありません。
    const warnings = await warningsAfterPass({
      eagerTools: [],
      registered: ['read_file'],
    });
    expect(warnings).toEqual([]);
  });

  describe('entries whose MCP server never connected', () => {
    it('does not blame the operator for a correctly spelled tool on an unconnected server', async () => {
      const session = makeSession({
        eagerTools: ['mcp__github__create_issue'],
        registered: ['read_file'],
        mcpServers: { github: { command: 'node', args: ['stub-server.js'] } },
      });
      setStatus('github', MCPServerStatus.CONNECTING);

      expect(await check(session)).toEqual([]);
    });

    it('does not blame the operator for a server the client budget refused', async () => {
      const session = makeSession({
        eagerTools: ['mcp__github__create_issue'],
        registered: ['read_file'],
        mcpServers: { github: { command: 'node', args: ['stub-server.js'] } },
      });
      setStatus('github', MCPServerStatus.DISCONNECTED);

      expect(await check(session)).toEqual([]);
    });

    it('still warns when the connected server simply has no such tool', async () => {
      const session = makeSession({
        eagerTools: ['mcp__github__create_isue'],
        registered: ['read_file', 'mcp__github__create_issue'],
        mcpServers: { github: { command: 'node', args: ['stub-server.js'] } },
      });
      setStatus('github', MCPServerStatus.CONNECTED);

      const messages = await check(session);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('mcp__github__create_isue');
    });

    it('warns for an unknown server name — that is a typo, not an outage', async () => {
      const session = makeSession({
        eagerTools: ['mcp__githb__create_issue'],
        registered: ['read_file', 'mcp__github__create_issue'],
        mcpServers: { github: { command: 'node', args: ['stub-server.js'] } },
      });
      setStatus('github', MCPServerStatus.CONNECTED);

      const messages = await check(session);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('mcp__githb__create_issue');
    });

    it('re-checks a suppressed entry on a later pass instead of remembering it as warned', async () => {
      const session = makeSession({
        eagerTools: ['mcp__github__create_isue'],
        registered: ['read_file', 'mcp__github__create_issue'],
        mcpServers: { github: { command: 'node', args: ['stub-server.js'] } },
      });
      setStatus('github', MCPServerStatus.DISCONNECTED);
      expect(await check(session)).toEqual([]);

      // Server comes up on a later pass: the entry is still wrong, so it is
      // reported then — exactly once.
      //
      // 日本語
      // 後の検出でサーバーが起動しても項目は誤りのままなので、
      // その時点で1回だけ報告します。
      setStatus('github', MCPServerStatus.CONNECTED);
      expect(await check(session)).toHaveLength(1);
      expect(await check(session)).toHaveLength(1);
    });
  });

  describe('computer_use__* entries', () => {
    it('are left alone: their registration does not share the MCP discovery boundary', async () => {
      const session = makeSession({
        eagerTools: ['computer_use__screenshot'],
        registered: ['read_file'],
      });

      expect(await check(session)).toEqual([]);
    });
  });
});
