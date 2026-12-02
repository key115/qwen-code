/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import stripAnsi from 'strip-ansi';
import {
  extensionConsentString,
  requestConsentOrFail,
  requestChoicePluginNonInteractive,
} from './consent.js';
import type {
  ExtensionConfig,
  ClaudeMarketplaceConfig,
} from '@qwen-code/qwen-code-core';
import prompts from 'prompts';

// 【補足】このファイルの役割: consent.ts（拡張機能のインストール・更新時に利用者へ同意を求める処理）のテスト。
// - extensionConsentString(): 同意画面に出す文面に、名前・説明・MCP サーバー・コマンド・コンテキストファイル・
//   スキル・サブエージェント・ワークフローが正しく（かつ ANSI エスケープを除去して）含まれるか。
// - requestConsentOrFail(): 前回インストール時から文面やワークフローのスクリプトが変わったときだけ同意を求め、
//   拒否されたら例外でインストールを中断するか。
// - requestChoicePluginNonInteractive(): マーケットプレイスのプラグイン一覧から prompts ライブラリで 1 つ選ばせるか。
// 呼び出し元は ./install.ts、./link.ts、./uninstall.ts、./utils.ts の getExtensionManager() など。

// 【補足】i18n の t() を「{{key}} をパラメータで置換するだけ」の簡易実装に差し替え、翻訳ファイルに依存せず
// 英語の原文で文字列比較できるようにしている。
vi.mock('../../i18n/index.js', () => ({
  t: vi.fn((str: string, params?: Record<string, string>) => {
    if (params) {
      return Object.entries(params).reduce(
        (acc, [key, value]) => acc.replace(`{{${key}}}`, value),
        str,
      );
    }
    return str;
  }),
}));

// 【補足】対話入力ライブラリ prompts を自動モック化（全関数が vi.fn() になる）。端末入力を待たずに戻り値を指定できる。
vi.mock('prompts');

// 【補足】同意文の生成テスト。拡張機能の設定（ExtensionConfig）から、利用者が判断するための情報を文章にまとめる。
describe('extensionConsentString', () => {
  it('should include extension name', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      commands: [],
    };

    const result = extensionConsentString(config);

    expect(result).toContain('Installing extension "test-extension".');
  });

  it('should include description when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      description: 'A helpful test extension',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('A helpful test extension');
  });

  // 【補足】説明文に色指定などの ANSI エスケープを埋め込まれると、警告を隠すなど画面を偽装されるおそれがあるため除去する。
  it('should strip ANSI escape codes from description', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      description: '\x1b[31mMalicious\x1b[0m description',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('Malicious description');
    expect(result).not.toContain('\x1b[31m');
  });

  // 【補足】設定ファイルは外部由来なので型どおりとは限らない。`as unknown as ExtensionConfig` で型検査を
  // 意図的に回避して数値の説明を渡し、例外にならず無視されることを確認する。
  it('should handle non-string description gracefully', () => {
    const config = {
      name: 'test-extension',
      version: '1.0.0',
      description: 123,
    } as unknown as ExtensionConfig;

    const result = extensionConsentString(config);

    expect(result).not.toContain('123');
  });

  it('should not include description when absent', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(config);

    const lines = result.split('\n');
    expect(lines[0]).toContain('Installing extension "test-extension".');
    expect(lines[1]).toContain('Extensions may introduce unexpected behavior');
  });

  it('should include warning message', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('Extensions may introduce unexpected behavior');
  });

  // 【補足】第 5 引数 originSource が 'AgentPlugins' の場合は、他形式（Claude 等）からの変換時に出す
  // 「一部機能が動かない可能性」の注意は出さないが、一般的な警告や MCP サーバー・スキルの一覧は表示する。
  it('treats Agent Plugins as a native format while keeping safety details', () => {
    const result = extensionConsentString(
      {
        name: 'portable-plugin',
        version: '1.0.0',
        mcpServers: { local: { command: 'node', args: ['server.js'] } },
      },
      [],
      [
        {
          name: 'direct',
          description: 'Direct skill',
          level: 'extension',
          filePath: '/test/direct/SKILL.md',
          body: 'Instructions',
        },
      ],
      [],
      'AgentPlugins',
    );

    expect(result).not.toContain('Some features may not work perfectly');
    expect(result).toContain('Extensions may introduce unexpected behavior');
    expect(result).toContain('local');
    expect(result).toContain('direct');
  });

  it('should include MCP servers when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      mcpServers: {
        'test-server': {
          command: 'node',
          args: ['server.js'],
        },
      },
    };

    const result = extensionConsentString(config);

    expect(result).toContain(
      'This extension will run the following MCP servers',
    );
    expect(result).toContain('test-server');
    expect(result).toContain('local');
    expect(result).toContain('node server.js');
  });

  it('should include remote MCP servers', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      mcpServers: {
        'remote-server': {
          httpUrl: 'https://example.com/mcp',
        },
      },
    };

    const result = extensionConsentString(config);

    expect(result).toContain('remote');
    expect(result).toContain('https://example.com/mcp');
  });

  it('should include commands when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(config, ['command1', 'command2']);

    expect(result).toContain('This extension will add the following commands');
    expect(result).toContain('command1, command2');
  });

  it('should include context file name when present (string)', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      contextFileName: 'CUSTOM.md',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('CUSTOM.md');
  });

  it('should include context file name when present (array)', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      contextFileName: ['FILE1.md', 'FILE2.md'],
    };

    const result = extensionConsentString(config);

    expect(result).toContain('FILE1.md, FILE2.md');
  });

  it('should include skills when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(
      config,
      [],
      [
        {
          name: 'skill1',
          description: 'Skill 1 description',
          level: 'extension',
          filePath: '/test/skill1',
          body: 'skill body',
        },
        {
          name: 'skill2',
          description: 'Skill 2 description',
          level: 'extension',
          filePath: '/test/skill2',
          body: 'skill body',
        },
      ],
    );

    expect(result).toContain(
      'This extension will install the following skills',
    );
    expect(result).toContain('skill1');
    expect(result).toContain('Skill 1 description');
  });

  it('should include subagents when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(
      config,
      [],
      [],
      [
        {
          name: 'agent1',
          description: 'Agent 1 description',
          systemPrompt: 'You are agent1',
          level: 'extension',
        },
      ],
    );

    expect(result).toContain(
      'This extension will install the following subagents',
    );
    expect(result).toContain('agent1');
    expect(result).toContain('Agent 1 description');
  });

  // 【補足】ワークフロー（サブエージェントを起動できる JavaScript スクリプト）の説明は、改行と ANSI エスケープを除いて
  // 1 行の平文として表示される。stripAnsi で色指定を除いた結果と比較している。
  it('should include workflows with their descriptions flattened to plain text', () => {
    const config: ExtensionConfig = {
      name: 'gcp',
      version: '1.0.0',
    };

    const result = extensionConsentString(config, [], [], [], 'QwenCode', [
      {
        name: 'gcp:audit',
        extensionName: 'gcp',
        scriptPath: '/ext/gcp/workflows/audit.js',
        contentDigest: '0123456789abcdef',
        description: 'Audits\n\u001b[31mthe project\u001b[0m',
      },
    ]);

    expect(result).toContain(
      'This extension will install the following workflows (JavaScript scripts that can start subagents):',
    );
    expect(stripAnsi(result)).toContain('  * gcp:audit: Audits the project');
    expect(result).not.toContain('\u001b[31m');
  });
});

// 【補足】requestConsentOrFail(requestConsent, options) のテスト。第 1 引数は実際に利用者へ尋ねる関数で、
// ここではモック（mockRequestConsent）を渡し、呼ばれたか・何の文面で呼ばれたかを確認する。
// previousExtensionConfig などの previous* は更新前の状態で、新旧の同意文が同じなら尋ねない。
describe('requestConsentOrFail', () => {
  let mockRequestConsent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockRequestConsent = vi.fn();
    vi.clearAllMocks();
  });

  it('should do nothing when options is undefined', async () => {
    await requestConsentOrFail(mockRequestConsent, undefined);

    expect(mockRequestConsent).not.toHaveBeenCalled();
  });

  it('should request consent for new extension', async () => {
    mockRequestConsent.mockResolvedValueOnce(true);

    await requestConsentOrFail(mockRequestConsent, {
      extensionConfig: { name: 'test-extension', version: '1.0.0' },
      originSource: 'QwenCode',
    });

    expect(mockRequestConsent).toHaveBeenCalled();
  });

  it('should throw error when user declines consent', async () => {
    mockRequestConsent.mockResolvedValueOnce(false);

    await expect(
      requestConsentOrFail(mockRequestConsent, {
        extensionConfig: { name: 'test-extension', version: '1.0.0' },
        originSource: 'QwenCode',
      }),
    ).rejects.toThrow('Installation cancelled for "test-extension".');
  });

  it('should skip consent when consent string is unchanged', async () => {
    const extensionConfig: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    await requestConsentOrFail(mockRequestConsent, {
      extensionConfig,
      previousExtensionConfig: extensionConfig,
      originSource: 'QwenCode',
    });

    expect(mockRequestConsent).not.toHaveBeenCalled();
  });

  it('should request consent when commands change', async () => {
    mockRequestConsent.mockResolvedValueOnce(true);

    await requestConsentOrFail(mockRequestConsent, {
      extensionConfig: { name: 'test-extension', version: '1.0.0' },
      commands: ['command1'],
      previousExtensionConfig: { name: 'test-extension', version: '1.0.0' },
      previousCommands: [],
      originSource: 'QwenCode',
    });

    expect(mockRequestConsent).toHaveBeenCalled();
  });

  // 【補足】ワークフロースクリプトは文面だけでは変更を検出できないため、contentDigest（内容のハッシュ値）も比較する。
  describe('workflows', () => {
    const extensionConfig: ExtensionConfig = { name: 'gcp', version: '1.0.0' };
    const audit = {
      name: 'gcp:audit',
      extensionName: 'gcp',
      scriptPath: '/ext/gcp/workflows/audit.js',
      contentDigest: '0123456789abcdef',
      description: 'Audits the project',
    };

    it('should request consent when an update adds a workflow', async () => {
      mockRequestConsent.mockResolvedValueOnce(true);

      await requestConsentOrFail(mockRequestConsent, {
        extensionConfig,
        workflows: [audit],
        previousExtensionConfig: extensionConfig,
        previousWorkflows: [],
        originSource: 'QwenCode',
      });

      expect(mockRequestConsent).toHaveBeenCalledWith(
        expect.stringContaining('gcp:audit'),
      );
      // A new workflow has no earlier script to have changed from.
      // 新しく追加したワークフローには、変更前のスクリプトが存在しない。
      expect(mockRequestConsent).not.toHaveBeenCalledWith(
        expect.stringContaining('changed since the installed version'),
      );
    });

    // The consent text lists names and descriptions, so a code-only update
    // produces identical text; the digest comparison is what asks again.
    // 同意画面に載るのは名前と説明なので、コードだけを変更しても表示文は同じ。
    // ダイジェストを比較して改めて同意を求める。
    it('should request consent naming the scripts whose code changed', async () => {
      mockRequestConsent.mockResolvedValueOnce(true);

      await requestConsentOrFail(mockRequestConsent, {
        extensionConfig,
        workflows: [{ ...audit, contentDigest: 'fedcba9876543210' }],
        previousExtensionConfig: extensionConfig,
        previousWorkflows: [audit],
        originSource: 'QwenCode',
      });

      expect(mockRequestConsent).toHaveBeenCalledWith(
        expect.stringContaining(
          'These workflow scripts changed since the installed version: gcp:audit.',
        ),
      );
    });

    it('should skip consent when the workflows are unchanged', async () => {
      await requestConsentOrFail(mockRequestConsent, {
        extensionConfig,
        workflows: [audit],
        previousExtensionConfig: extensionConfig,
        previousWorkflows: [audit],
        originSource: 'QwenCode',
      });

      expect(mockRequestConsent).not.toHaveBeenCalled();
    });
  });
});

// 【補足】マーケットプレイス（複数プラグインをまとめた配布元）からプラグインを選ぶ非対話コマンド用の UI。
// prompts の select 型の質問を出し、選ばれた値（plugin 名）を返す。空一覧・キャンセル時は例外。
describe('requestChoicePluginNonInteractive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should throw error when plugins array is empty', async () => {
    const marketplace: ClaudeMarketplaceConfig = {
      name: 'test-marketplace',
      owner: { name: 'Test Owner', email: 'test@example.com' },
      plugins: [],
    };

    await expect(
      requestChoicePluginNonInteractive(marketplace),
    ).rejects.toThrow('No plugins available in this marketplace.');
  });

  it('should return selected plugin name', async () => {
    const marketplace: ClaudeMarketplaceConfig = {
      name: 'test-marketplace',
      owner: { name: 'Test Owner', email: 'test@example.com' },
      plugins: [
        {
          name: 'plugin1',
          description: 'Plugin 1',
          version: '1.0.0',
          source: 'src1',
        },
        {
          name: 'plugin2',
          description: 'Plugin 2',
          version: '1.0.0',
          source: 'src2',
        },
      ],
    };

    vi.mocked(prompts).mockResolvedValueOnce({ plugin: 'plugin2' });

    const result = await requestChoicePluginNonInteractive(marketplace);

    expect(result).toBe('plugin2');
    expect(prompts).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'select',
        name: 'plugin',
        choices: expect.arrayContaining([
          expect.objectContaining({ value: 'plugin1' }),
          expect.objectContaining({ value: 'plugin2' }),
        ]),
      }),
    );
  });

  it('should throw error when selection is cancelled', async () => {
    const marketplace: ClaudeMarketplaceConfig = {
      name: 'test-marketplace',
      owner: { name: 'Test Owner', email: 'test@example.com' },
      plugins: [{ name: 'plugin1', version: '1.0.0', source: 'src1' }],
    };

    vi.mocked(prompts).mockResolvedValueOnce({ plugin: undefined });

    await expect(
      requestChoicePluginNonInteractive(marketplace),
    ).rejects.toThrow('Plugin selection cancelled.');
  });
});
