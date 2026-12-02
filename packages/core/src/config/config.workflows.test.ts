/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config のワークフロー機能の有効化判定（isWorkflowsEnabled()）と、
// 保存済みワークフローを祖先ディレクトリから探すときの信頼判定関数（workflowAncestorTrustProvider）の受け渡しを検証する。
// 優先順位: QWEN_CODE_DISABLE_WORKFLOWS=1（最優先で無効）> QWEN_CODE_ENABLE_WORKFLOWS=1 / 設定 / ConfigParameters.workflowsEnabled > 既定（無効）。
// ツール登録側の確認は config.workflow-registration.test.ts、祖先探索の本体は
// packages/core/src/agents/runtime/workflow-ancestors.ts の getTrustedWorkflowAncestors()。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';

// Shared mocks needed by Config constructor.
//
// 日本語
// Config のコンストラクターで使う共通モック。
// 【補足】node:fs と node:fs/promises は自動モック（全関数を空のモック関数に置換）。必要な戻り値は beforeEach や各テストで設定する。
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
import * as path from 'node:path';
import { getTrustedWorkflowAncestors } from '../agents/runtime/workflow-ancestors.js';
import type { ConfigParameters } from './config.js';
import { Config } from './config.js';

const baseParams: ConfigParameters = {
  cwd: '/tmp',
  targetDir: '/tmp',
  debugMode: false,
  model: 'test-model',
  telemetry: { enabled: false },
  usageStatisticsEnabled: false,
  overrideExtensions: [],
};

describe('Config workflows feature gate', () => {
  const originalEnv = { ...process.env };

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
    // Restore env vars touched by tests
    //
    // 日本語
    // テストで変更した環境変数を元に戻す。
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

  // 【補足】以下は有効化判定の優先順位の確認（既定は無効、ENABLE=1 で有効、DISABLE=1 は ENABLE と設定の両方に勝つ）。
  it('defaults to disabled', () => {
    delete process.env['QWEN_CODE_ENABLE_WORKFLOWS'];
    delete process.env['QWEN_CODE_DISABLE_WORKFLOWS'];
    const cfg = new Config({ ...baseParams });
    expect(cfg.isWorkflowsEnabled()).toBe(false);
  });

  it('respects QWEN_CODE_ENABLE_WORKFLOWS=1', () => {
    delete process.env['QWEN_CODE_DISABLE_WORKFLOWS'];
    process.env['QWEN_CODE_ENABLE_WORKFLOWS'] = '1';
    const cfg = new Config({ ...baseParams });
    expect(cfg.isWorkflowsEnabled()).toBe(true);
  });

  // TST-I1: "respects setWorkflowsEnabled(true)" was deleted — it is a
  // getter/setter tautology that tests no logic.
  //
  // 日本語
  // TST-I1。「respects setWorkflowsEnabled(true)」は削除した。
  // ゲッターとセッターが同じ値を使うだけで、実際のロジックを検証しないため。

  it('QWEN_CODE_DISABLE_WORKFLOWS=1 overrides everything', () => {
    process.env['QWEN_CODE_DISABLE_WORKFLOWS'] = '1';
    process.env['QWEN_CODE_ENABLE_WORKFLOWS'] = '1';
    const cfg = new Config({ ...baseParams });
    cfg.setWorkflowsEnabled(true);
    expect(cfg.isWorkflowsEnabled()).toBe(false);
  });

  // 【補足】ConfigParameters で渡した信頼判定関数（provider）が getWorkflowAncestorTrustProvider() からそのまま取り出され、
  // 祖先探索に使われることを確認する。fs.promises.lstat をモックして「親ディレクトリ root に .git がある」状況を作ると、
  // 祖先は [root] で、provider は ([root], target) で 1 回だけ呼ばれる。
  // provider を渡さない通常の Config では祖先を一切使わず（空配列）、provider も呼ばれない（安全側の既定）。
  it('forwards actual Config provider state to ancestor decisions for its current target', async () => {
    const target = path.resolve('/tmp', 'dw01-config', 'pkg');
    const root = path.dirname(target);
    const provider = vi.fn(async (dirs: readonly string[]) =>
      dirs.map(() => true),
    );
    vi.mocked(fs.promises.lstat).mockImplementation((async (file) => {
      if (String(file) === path.join(root, '.git'))
        return {
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
        };
      throw Object.assign(new Error('fixture missing'), { code: 'ENOENT' });
    }) as typeof fs.promises.lstat);
    const cfg = new Config({
      ...baseParams,
      targetDir: target,
      cwd: target,
      workflowAncestorTrustProvider: provider,
    });
    expect(
      await getTrustedWorkflowAncestors(
        cfg.getTargetDir(),
        cfg.getWorkflowAncestorTrustProvider(),
      ),
    ).toEqual([root]);
    expect(provider).toHaveBeenCalledExactlyOnceWith([root], target);
    const ordinary = new Config({
      ...baseParams,
      targetDir: target,
      cwd: target,
    });
    provider.mockClear();
    expect(
      await getTrustedWorkflowAncestors(
        ordinary.getTargetDir(),
        ordinary.getWorkflowAncestorTrustProvider(),
      ),
    ).toEqual([]);
    expect(provider).not.toHaveBeenCalled();
  });

  it('honors workflowsEnabled passed via ConfigParameters', () => {
    const cfg = new Config({ ...baseParams, workflowsEnabled: true });
    expect(cfg.isWorkflowsEnabled()).toBe(true);
  });
});
