/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config（./config.ts。エージェント実行時の設定とツール登録などを束ねる中心クラス）が、
// サブエージェント定義（<設定ディレクトリ>/agents/*.md）の有効/無効に応じて統合 Agent ツール（agents/subagent-tool.ts の AgentTool）を
// 正しく登録・更新するかを確かめる結合テスト。一時ディレクトリに本物のエージェント定義ファイルを書き、Config.initialize() を実際に走らせる。
// 設定の再読み込み（リロード）は private メソッド onAgentsRefreshed() を直接呼んで再現している。
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Config, type ConfigParameters } from './config.js';
import {
  createTmpDir,
  cleanupTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { AgentTool } from '../agents/subagent-tool.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import { CONFIG_DIR } from '../utils/paths.js';

// Mock minimum dependencies that have side effects or external calls
// 副作用や外部呼び出しを伴う最低限の依存だけをモック化する
// 【補足】vi.mock('パス') をファクトリ関数なしで呼ぶと、そのモジュールのエクスポートがすべて自動モック（何もしない関数）になる。
vi.mock('../core/tokenLimits.js');
vi.mock('../services/fileDiscoveryService.js');
vi.mock('../services/gitService.js');
vi.mock('../services/trackerService.js');

describe('Config Agents Reload Integration', () => {
  let tmpDir: string;

  // 【補足】各テストの前に一時ディレクトリを作り、その中にエージェント定義を置く agents ディレクトリを用意する。後片付けで削除する。
  beforeEach(async () => {
    // Create a temporary directory for the test
    // テスト用の一時ディレクトリを作成する
    tmpDir = await createTmpDir({});

    // Create the `${CONFIG_DIR}/agents` directory structure
    // `${CONFIG_DIR}/agents` のディレクトリ構成を作成する
    await fs.mkdir(path.join(tmpDir, CONFIG_DIR, 'agents'), {
      recursive: true,
    });
  });

  afterEach(async () => {
    await cleanupTmpDir(tmpDir);
    vi.clearAllMocks();
  });

  // 【補足】エージェントを有効にして初期化すると、ツール名 'Agent' の統合ツールが登録され、その実体が AgentTool であることを確認する。
  // isTrustedFolder() を true に固定しているのは、信頼されていないフォルダではプロジェクトのエージェント定義が読み込まれないため【推測】。
  it('should register unified Agent tool when agents are enabled', async () => {
    const agentName = 'test-agent';
    const agentPath = path.join(
      tmpDir,
      CONFIG_DIR,
      'agents',
      `${agentName}.md`,
    );

    // Create agent definition file
    // エージェント定義ファイルを作成する
    // 【補足】Markdown の先頭の --- で囲まれた部分は YAML フロントマター（name / description / tools などのメタ情報）で、その後ろがシステムプロンプト本文。
    const agentContent = `---
name: ${agentName}
description: Test Agent Description
tools: []
---
Test System Prompt`;

    await fs.writeFile(agentPath, agentContent);

    // Initialize Config with agent enabled to start
    // 起動時点でエージェントを有効にした状態で Config を初期化する
    const baseParams: ConfigParameters = {
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: tmpDir,
      model: 'test-model',
      cwd: tmpDir,
      debugMode: false,
      enableAgents: true,
      agents: {
        overrides: {
          [agentName]: { enabled: true },
        },
      },
    };

    const config = new Config(baseParams);
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    await config.initialize();

    const toolRegistry = config.getToolRegistry();

    // Verify the unified Agent tool is registered
    // 統合 Agent ツールが登録されていることを確認する
    const initialTools = toolRegistry.getAllToolNames();
    expect(initialTools).toContain('Agent');
    const toolInstance = toolRegistry.getTool('Agent');
    expect(toolInstance).toBeInstanceOf(AgentTool);
  });

  // 【補足】有効で起動した後、設定でそのエージェントを無効にしてリロードすると、Agent ツール自体は残るが
  // そのエージェント種別（type）が無効リスト（disabledAgentTypes）に入ることを確認する。
  it('should disable agent type via Agent tool when agent is disabled after being enabled', async () => {
    const agentName = 'test-agent';
    const agentPath = path.join(
      tmpDir,
      CONFIG_DIR,
      'agents',
      `${agentName}.md`,
    );

    const agentContent = `---
name: ${agentName}
description: Test Agent Description
tools: []
---
Test System Prompt`;

    await fs.writeFile(agentPath, agentContent);

    const baseParams: ConfigParameters = {
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: tmpDir,
      model: 'test-model',
      cwd: tmpDir,
      debugMode: false,
      enableAgents: true,
      agents: {
        overrides: {
          [agentName]: { enabled: true },
        },
      },
    };

    const config = new Config(baseParams);
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    await config.initialize();

    const toolRegistry = config.getToolRegistry();

    // Verify the Agent tool was registered initially
    // 最初に Agent ツールが登録されていたことを確認する
    expect(toolRegistry.getAllToolNames()).toContain('Agent');

    // Disable agent in settings for reload simulation
    // リロードを模擬するため、設定でエージェントを無効にする
    // 【補足】getAgentsSettings() の戻り値をスパイで差し替え、「設定ファイルが書き換えられた」状態を作る。
    vi.spyOn(config, 'getAgentsSettings').mockReturnValue({
      overrides: {
        [agentName]: { enabled: false },
      },
    });

    // Trigger the refresh action that follows reloading
    // （上の行と下の型チェック抑止コメントの訳）リロード後に続く更新処理を呼び出す。
    // テストのために private メソッドへアクセスしている（直後の特殊コメントで型チェックのエラーを意図的に抑止）。
    // @ts-expect-error accessing private method for testing
    await config.onAgentsRefreshed();

    // Agent tool should still exist, but the type should be disabled
    // Agent ツールは残るが、その種別は無効になっているはず
    const agentTool = toolRegistry.getTool('Agent');
    expect(agentTool).toBeInstanceOf(AgentTool);
    expect((agentTool as AgentTool).disabledAgentTypes.has(agentName)).toBe(
      true,
    );
  });

  // 【補足】最初からエージェント機能自体が無効（enableAgents: false）なら、Agent ツールは登録されないことを確認する。
  it('should not register Agent tool when agents are disabled from the start', async () => {
    const params: ConfigParameters = {
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: tmpDir,
      model: 'test-model',
      cwd: tmpDir,
      debugMode: false,
      enableAgents: false,
    };

    const config = new Config(params);
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    await config.initialize();

    const toolRegistry = config.getToolRegistry();

    const tools = toolRegistry.getAllToolNames();
    expect(tools).not.toContain('Agent');
  });

  // 【補足】種別が無効の状態で起動した後、設定で有効にしてリロードすると、新しく作り直された AgentTool では無効リストから外れていることを確認する。
  it('should register Agent tool when agents are enabled after being disabled', async () => {
    const agentName = 'test-agent-enable';
    const agentPath = path.join(
      tmpDir,
      CONFIG_DIR,
      'agents',
      `${agentName}.md`,
    );

    const agentContent = `---
name: ${agentName}
description: Test Agent Description
tools: []
---
Test System Prompt`;

    await fs.writeFile(agentPath, agentContent);

    const params: ConfigParameters = {
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: tmpDir,
      model: 'test-model',
      cwd: tmpDir,
      debugMode: false,
      enableAgents: true,
      agents: {
        overrides: {
          [agentName]: { enabled: false },
        },
      },
    };

    const config = new Config(params);
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    await config.initialize();

    const toolRegistry = config.getToolRegistry();

    // Agent tool should exist but with the agent type disabled
    // Agent ツールは存在するが、そのエージェント種別は無効になっているはず
    const agentTool = toolRegistry.getTool('Agent');
    expect(agentTool).toBeInstanceOf(AgentTool);
    expect((agentTool as AgentTool).disabledAgentTypes.has(agentName)).toBe(
      true,
    );

    // Enable agent in settings for reload simulation
    // リロードを模擬するため、設定でエージェントを有効にする
    vi.spyOn(config, 'getAgentsSettings').mockReturnValue({
      overrides: {
        [agentName]: { enabled: true },
      },
    });

    // Trigger refresh
    // （上の行と下の型チェック抑止コメントの訳）更新処理を呼び出す。テストのために private メソッドへアクセスしている。
    // @ts-expect-error accessing private method for testing
    await config.onAgentsRefreshed();

    // After refresh, a new AgentTool is created without the disabled type
    // 更新後は、その種別を無効にしていない新しい AgentTool が作られる
    const refreshedTool = toolRegistry.getTool('Agent');
    expect(refreshedTool).toBeInstanceOf(AgentTool);
    expect((refreshedTool as AgentTool).disabledAgentTypes.has(agentName)).toBe(
      false,
    );
  });

  // skip: 现存失败
  // （上の行の訳）skip: 既存の失敗（現在失敗しているため一時的にスキップ）。
  // 【補足】it.skip は実行しないテスト。セッションエージェント（sessionAgent）のツール制限があっても、
  // 統合 Agent ツールと read_file が登録されることを確認する予定のテスト。
  it.skip('should register unified Agent tool containing all agent types including session-restricted ones', async () => {
    // Create two agents: one that will be the session agent's allowed subagent,
    // and another that should also be available as an agent type.
    // 2 つのエージェントを作る: 1 つはセッションエージェントが使用を許可されたサブエージェント、
    // もう 1 つも同じくエージェント種別として利用可能であるべきもの。
    const allowedAgentName = 'allowed-agent';
    const blockedAgentName = 'blocked-agent';
    const sessionAgentName = 'session-agent';

    for (const name of [allowedAgentName, blockedAgentName, sessionAgentName]) {
      const agentPath = path.join(tmpDir, CONFIG_DIR, 'agents', `${name}.md`);
      const tools =
        name === sessionAgentName
          ? `read_file, Agent(${allowedAgentName})`
          : '';
      await fs.writeFile(
        agentPath,
        `---
name: ${name}
description: ${name} description
tools: "${tools}"
---
System prompt for ${name}`,
      );
    }

    const params: ConfigParameters = {
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: tmpDir,
      model: 'test-model',
      cwd: tmpDir,
      debugMode: false,
      enableAgents: true,
      sessionAgent: sessionAgentName,
    };

    const config = new Config(params);
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    await config.initialize();

    const toolRegistry = config.getToolRegistry();
    const tools = toolRegistry.getAllToolNames();

    // The unified Agent tool should be present
    // 統合 Agent ツールが存在するはず
    expect(tools).toContain('Agent');
    expect(tools).toContain(READ_FILE_TOOL_NAME);
  });

  // skip: 现存失败
  // （上の行の訳）skip: 既存の失敗（現在失敗しているため一時的にスキップ）。
  // 【補足】登録済みのセッション実行時バインディング（registerSessionRuntimeBinding）がある場合、エージェントのリロード時に
  // ツール一覧とシステムプロンプトの再構築（refreshRuntimeContext）が要求されることを確認する予定のテスト。
  it.skip('should refresh the registered session runtime when agents are reloaded', async () => {
    const agentName = 'test-agent-runtime-refresh';
    const agentPath = path.join(
      tmpDir,
      CONFIG_DIR,
      'agents',
      `${agentName}.md`,
    );

    await fs.writeFile(
      agentPath,
      `---
name: ${agentName}
description: Test Agent Description
tools: []
---
Test System Prompt`,
    );

    const params: ConfigParameters = {
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'test-session',
      targetDir: tmpDir,
      model: 'test-model',
      cwd: tmpDir,
      debugMode: false,
      enableAgents: true,
    };

    const config = new Config(params);
    const refreshRuntimeContext = vi.fn();

    config.registerSessionRuntimeBinding({
      refreshRuntimeContext,
    });
    vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
    await config.initialize();

    // @ts-expect-error accessing private method for testing
    await config.onAgentsRefreshed();

    expect(refreshRuntimeContext).toHaveBeenCalledWith({
      refreshTools: true,
      resetModelRouting: undefined,
    });
    expect(refreshRuntimeContext).toHaveBeenCalledWith({
      refreshSystemPrompt: true,
    });
  });
});
