/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FolderTrustDiscoveryService（./FolderTrustDiscoveryService.ts）のテスト。
// 「フォルダ信頼（folder trust）」は、初めて開くプロジェクトのローカル設定（.qwen/ 配下）を
// 実行してよいかユーザーに確認する仕組み。このサービスは信頼する前に、プロジェクトの
// .qwen ディレクトリを読み取り専用で走査し、カスタムコマンド・スキル・エージェント・MCP サーバー・
// フック・設定項目・セキュリティ上の警告を一覧化する。結果は CLI の信頼確認ダイアログ
// （packages/harness/cli/src/ui/hooks/useFolderTrust.ts）でユーザーに提示される。
// テストは一時ディレクトリに実際のファイル構成を作って discover() を呼ぶ（fs はモックしない）。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { FolderTrustDiscoveryService } from './FolderTrustDiscoveryService.js';
import { CONFIG_DIR } from '../utils/paths.js';

describe('FolderTrustDiscoveryService', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'gemini-discovery-test-'),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】commands/*.toml、skills/<名前>/SKILL.md、agents/*.md、settings.json の mcpServers・hooks を
  // それぞれ検出できることを確認する。settings は「その他の設定のトップレベルキー」の一覧で、
  // 別枠で表示される mcpServers と hooks は含めない（二重表示を避ける）。
  it('should discover commands, skills, mcps, and hooks', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });

    // Mock commands
    // コマンド定義のダミーを用意する
    const commandsDir = path.join(configDir, 'commands');
    await fs.mkdir(commandsDir);
    await fs.writeFile(
      path.join(commandsDir, 'test-cmd.toml'),
      'prompt = "test"',
    );

    // Mock skills
    // スキル定義のダミーを用意する
    const skillsDir = path.join(configDir, 'skills');
    await fs.mkdir(path.join(skillsDir, 'test-skill'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'test-skill', 'SKILL.md'), 'body');

    // Mock agents
    // エージェント定義のダミーを用意する
    const agentsDir = path.join(configDir, 'agents');
    await fs.mkdir(agentsDir);
    await fs.writeFile(path.join(agentsDir, 'test-agent.md'), 'body');

    // Mock settings (MCPs, Hooks, and general settings)
    // 設定ファイルのダミー（MCP サーバー、フック、一般設定を含む）を用意する
    const settings = {
      mcpServers: {
        'test-mcp': { command: 'node', args: ['test.js'] },
      },
      hooks: {
        PreToolUse: [{ command: 'test-hook' }],
      },
      general: { vimMode: true },
      ui: { theme: 'Dark' },
    };
    await fs.writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify(settings),
    );

    const results = await FolderTrustDiscoveryService.discover(tempDir);

    expect(results.commands).toContain('test-cmd');
    expect(results.skills).toContain('test-skill');
    expect(results.agents).toContain('test-agent');
    expect(results.mcps).toContain('test-mcp');
    expect(results.hooks).toContain('test-hook');
    expect(results.settings).toContain('general');
    expect(results.settings).toContain('ui');
    expect(results.settings).not.toContain('mcpServers');
    expect(results.settings).not.toContain('hooks');
  });

  // 【補足】プロジェクト設定がフォルダ信頼自体を無効化しようとしている場合に警告が出ることを確認する。
  // 悪意あるリポジトリが安全機構を切ろうとするのをユーザーに気付かせるため。
  // 一方 tools.sandbox: false については現在の実装は警告を出さず、テストもそれを固定している
  // （collectSecurityWarnings には folderTrust の条件しかない）。
  it('should flag security warnings for sensitive settings', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });

    const settings = {
      tools: {
        sandbox: false,
      },
      security: {
        folderTrust: {
          enabled: false,
        },
      },
    };
    await fs.writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify(settings),
    );

    const results = await FolderTrustDiscoveryService.discover(tempDir);

    expect(results.securityWarnings).toContain(
      'This project attempts to disable folder trust (security.folderTrust.enabled).',
    );
    expect(results.securityWarnings).not.toContain(
      'This project disables the security sandbox (tools.sandbox).',
    );
  });

  // 【補足】設定ディレクトリが存在しないプロジェクトでは、例外ではなく全項目が空の結果を返す。
  // （テスト名の ${CONFIG_DIR} は通常の文字列リテラル内なので展開されず、そのまま表示される）
  it('should handle missing ${CONFIG_DIR} directory', async () => {
    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.commands).toHaveLength(0);
    expect(results.skills).toHaveLength(0);
    expect(results.mcps).toHaveLength(0);
    expect(results.hooks).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  // 【補足】settings.json が壊れた JSON なら、例外で止めずに discoveryErrors にエラー内容を記録する。
  // 以下 3 つのテスト（null / 配列 / 文字列）は「JSON としては正しいがオブジェクトではない」ケースで、
  // エラーにもせず設定 0 件として扱うことを確認する。
  it('should handle malformed settings.json', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'settings.json'), 'invalid json');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors[0]).toContain(
      'Failed to discover settings: Unexpected token',
    );
  });

  it('should handle null settings.json', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'settings.json'), 'null');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  it('should handle array settings.json', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'settings.json'), '[]');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  it('should handle string settings.json', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'settings.json'), '"string"');

    const results = await FolderTrustDiscoveryService.discover(tempDir);
    expect(results.discoveryErrors).toHaveLength(0);
    expect(results.settings).toHaveLength(0);
  });

  // 【補足】カスタムエージェントは独自のシステムプロンプトやツール権限を持ち得るため、
  // 存在するだけでセキュリティ警告を出すことを確認する。
  it('should flag security warning for custom agents', async () => {
    const configDir = path.join(tempDir, CONFIG_DIR);
    await fs.mkdir(configDir, { recursive: true });

    const agentsDir = path.join(configDir, 'agents');
    await fs.mkdir(agentsDir);
    await fs.writeFile(path.join(agentsDir, 'test-agent.md'), 'body');

    const results = await FolderTrustDiscoveryService.discover(tempDir);

    expect(results.agents).toContain('test-agent');
    expect(results.securityWarnings).toContain(
      'This project contains custom agents.',
    );
  });
});
