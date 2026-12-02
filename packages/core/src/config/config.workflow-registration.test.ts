/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー機能のツール（WorkflowTool）の登録条件と、
// サブエージェントに渡さないツール一覧（EXCLUDED_TOOLS_FOR_SUBAGENTS、
// packages/core/src/agents/runtime/agent-core.ts）の回帰テスト。
// Config.createToolRegistry() は isWorkflowsEnabled() が true のときだけ WORKFLOW ツールを登録する。
// 有効化は環境変数 QWEN_CODE_ENABLE_WORKFLOWS / 設定（setWorkflowsEnabled）で、QWEN_CODE_DISABLE_WORKFLOWS=1 が最優先で無効化する。
// 同じモック構成で Config の判定そのものを確認するのは config.workflows.test.ts。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';

// Shared mocks needed by Config constructor.
//
// 日本語
// Config のコンストラクターで使う共通モック。
// 【補足】引数なしの vi.mock('node:fs') は自動モック（全エクスポートを空のモック関数に置換）。
// 戻り値は下の beforeEach で必要な分だけ設定する。テレメトリ・LLM 生成器・スキル・サブエージェント・IDE 連携なども
// 外部に触れないスタブに差し替え、Config の生成とツールレジストリ作成だけを動かす。
vi.mock('node:fs');
vi.mock('node:fs/promises');
vi.mock('../telemetry/index.js', () => ({
  QwenLogger: vi.fn().mockImplementation(() => ({
    logStartSessionEvent: vi.fn().mockResolvedValue(undefined),
    logEndSessionEvent: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
  DEFAULT_TELEMETRY_TARGET: 'none',
  DEFAULT_OTLP_ENDPOINT: '',
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT: 100 * 1024 * 1024,
  isTelemetrySdkInitialized: vi.fn().mockReturnValue(false),
  shutdownTelemetry: vi.fn().mockResolvedValue(undefined),
  refreshSessionContext: vi.fn(),
}));
vi.mock('../core/contentGenerator.js', () => ({
  resolveContentGeneratorConfigWithSources: vi.fn().mockReturnValue({
    config: { model: 'test-model', apiKey: 'test-key' },
    sources: {},
  }),
  createContentGeneratorConfig: vi.fn().mockReturnValue({}),
  createContentGenerator: vi.fn().mockReturnValue({}),
  AuthType: { API_KEY: 'apiKey' },
}));
vi.mock('../core/baseLlmClient.js');
vi.mock('../core/toolHookTriggers.js', () => ({
  fireNotificationHook: vi.fn().mockResolvedValue({}),
}));
vi.mock('../services/skillManager.js', () => {
  const SkillManagerMock = vi.fn();
  SkillManagerMock.prototype.startWatching = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.refreshCache = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.stopWatching = vi.fn();
  SkillManagerMock.prototype.listSkills = vi.fn().mockResolvedValue([]);
  SkillManagerMock.prototype.addChangeListener = vi.fn();
  SkillManagerMock.prototype.removeChangeListener = vi.fn();
  SkillManagerMock.prototype.matchAndActivateByPath = vi
    .fn()
    .mockResolvedValue([]);
  SkillManagerMock.prototype.matchAndActivateByPaths = vi
    .fn()
    .mockResolvedValue([]);
  return { SkillManager: SkillManagerMock };
});
vi.mock('../subagents/subagent-manager.js', () => {
  const SubagentManagerMock = vi.fn();
  SubagentManagerMock.prototype.loadSessionSubagents = vi.fn();
  SubagentManagerMock.prototype.addChangeListener = vi
    .fn()
    .mockReturnValue(() => {});
  SubagentManagerMock.prototype.listSubagents = vi.fn().mockResolvedValue([]);
  return { SubagentManager: SubagentManagerMock };
});
vi.mock('../ide/ide-client.js', () => ({
  IdeClient: {
    getInstance: vi.fn().mockResolvedValue({
      getConnectionStatus: vi.fn(),
      initialize: vi.fn(),
      shutdown: vi.fn(),
    }),
  },
}));
vi.mock('../utils/memory-constants.js', () => ({
  setMemoryFilename: vi.fn(),
}));

import * as fs from 'node:fs';
import type { ConfigParameters } from './config.js';
import { Config } from './config.js';
import { ToolNames } from '../tools/tool-names.js';

const baseParams: ConfigParameters = {
  cwd: '/tmp',
  targetDir: '/tmp',
  debugMode: false,
  model: 'test-model',
  telemetry: { enabled: false },
  usageStatisticsEnabled: false,
  overrideExtensions: [],
};

describe('WorkflowTool registration', () => {
  const originalEnv = { ...process.env };

  // 【補足】自動モックされた fs の各関数に、ディレクトリが存在し中身は空、書き込みは何もしない、という振る舞いを設定する。
  // afterEach ではテストで触った 2 つの環境変数だけを元の値（未設定なら削除）に戻す。
  beforeEach(() => {
    (fs.existsSync as Mock).mockReturnValue(true);
    (fs.readdirSync as Mock).mockReturnValue([]);
    (fs.statSync as Mock).mockReturnValue({
      isDirectory: vi.fn().mockReturnValue(true),
    });
    vi.mocked(fs.realpathSync).mockImplementation((p) => String(p));
    (fs.mkdirSync as Mock).mockImplementation(() => undefined);
    (fs.writeFileSync as Mock).mockImplementation(() => undefined);
    (fs.renameSync as Mock).mockImplementation(() => undefined);
    (fs.copyFileSync as Mock).mockImplementation(() => undefined);
    (fs.unlinkSync as Mock).mockImplementation(() => undefined);
    (fs.readFileSync as Mock).mockImplementation(() => undefined);
  });

  afterEach(() => {
    for (const key of [
      'QWEN_CODE_ENABLE_WORKFLOWS',
      'QWEN_CODE_DISABLE_WORKFLOWS',
    ]) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  // 【補足】既定（環境変数なし）では登録されない／ENABLE=1 で登録される／DISABLE=1 は設定で有効にしても登録させない、の 3 通り。
  // skipDiscovery: true で MCP 等の外部ツール探索を省く。
  it('is NOT registered when isWorkflowsEnabled() is false', async () => {
    delete process.env['QWEN_CODE_ENABLE_WORKFLOWS'];
    delete process.env['QWEN_CODE_DISABLE_WORKFLOWS'];
    const cfg = new Config({ ...baseParams });
    const registry = await cfg.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(registry.getAllToolNames()).not.toContain(ToolNames.WORKFLOW);
  });

  it('is registered when isWorkflowsEnabled() is true', async () => {
    delete process.env['QWEN_CODE_DISABLE_WORKFLOWS'];
    process.env['QWEN_CODE_ENABLE_WORKFLOWS'] = '1';
    const cfg = new Config({ ...baseParams });
    const registry = await cfg.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(registry.getAllToolNames()).toContain(ToolNames.WORKFLOW);
  });

  it('QWEN_CODE_DISABLE_WORKFLOWS=1 overrides enable-via-settings', async () => {
    process.env['QWEN_CODE_DISABLE_WORKFLOWS'] = '1';
    delete process.env['QWEN_CODE_ENABLE_WORKFLOWS'];
    const cfg = new Config({ ...baseParams });
    cfg.setWorkflowsEnabled(true);
    const registry = await cfg.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    expect(registry.getAllToolNames()).not.toContain(ToolNames.WORKFLOW);
  });
});

// FIX-G (Round 4 test Important): regression test for the FIX-8 anti-recursion
// guard. A subagent spawned BY a workflow must not be able to call the
// Workflow tool again — that would create unbounded O(k^n) fan-out. Without
// this assertion, a rename of `ToolNames.WORKFLOW` or accidental deletion of
// the exclusion entry would silently open the recursion.
//
// 日本語
// FIX-G（ラウンド4で重要とされたテスト）。FIX-8 の再帰防止の回帰検証。
// ワークフローが起動したサブエージェントは、
// Workflow ツールを再び呼べてはならない。無制限に O(k^n) で展開するため。
// この検証がなければ、`ToolNames.WORKFLOW` の改名や除外項目の誤削除で
// 再帰が知らないうちに可能になる。
// 【補足】下の各テストは agent-core.js を動的 import（await import(...)）して、除外集合に特定のツールが含まれることを確認する。
// Workflow 以外にも、成果物（artifact）ツール、TodoWrite（親セッションの TODO を子が書き換えないため【推測】）、
// メモリの検索・管理ツールがサブエージェントから除外されていることを固定している。
describe('Workflow anti-recursion guard', () => {
  it('ToolNames.WORKFLOW is in EXCLUDED_TOOLS_FOR_SUBAGENTS', async () => {
    const { EXCLUDED_TOOLS_FOR_SUBAGENTS } = await import(
      '../agents/runtime/agent-core.js'
    );
    expect(EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.WORKFLOW)).toBe(true);
  });

  it('artifact tools are in EXCLUDED_TOOLS_FOR_SUBAGENTS', async () => {
    const { EXCLUDED_TOOLS_FOR_SUBAGENTS } = await import(
      '../agents/runtime/agent-core.js'
    );
    expect(EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.ARTIFACT)).toBe(true);
    expect(EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.RECORD_ARTIFACT)).toBe(
      true,
    );
  });

  it('TodoWrite is in EXCLUDED_TOOLS_FOR_SUBAGENTS', async () => {
    const { EXCLUDED_TOOLS_FOR_SUBAGENTS } = await import(
      '../agents/runtime/agent-core.js'
    );
    expect(EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.TODO_WRITE)).toBe(true);
  });

  it('memory recall tools are in EXCLUDED_TOOLS_FOR_SUBAGENTS', async () => {
    const { EXCLUDED_TOOLS_FOR_SUBAGENTS } = await import(
      '../agents/runtime/agent-core.js'
    );
    expect(EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.SEARCH_MEMORY)).toBe(
      true,
    );
    expect(EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.MANAGE_MEMORY)).toBe(
      true,
    );
  });
});
