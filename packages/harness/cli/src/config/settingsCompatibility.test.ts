/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./settingsCompatibility.ts にある「古い形式・壊れた設定を起動可能な形に直す」
// 互換処理のユニットテスト。これらの関数は ./settings.ts の設定読み込み経路から呼ばれ、
// ユーザーの settings.json に不正値が混ざっていても CLI 起動を失敗させず、該当箇所だけ無視して警告する。
// - normalizeLegacySettingsShape: 旧形式（例: model が文字列）を新形式（オブジェクト）へ変換する。
// - skipInvalidMcpServerConfigs: 不正な MCP サーバー定義だけを除外し、正しいものは残す。
// - sanitizeRecoverableSettingsValidationIssues: スキーマ検証エラーのうち「回復可能」なものを削除して
//   検証を通し、何を無視したか（ignoredIssues）を返す。
// いずれも引数のオブジェクトをその場で書き換える（破壊的変更）点に注意。Java の不変オブジェクト的な発想とは異なる。
import { describe, it, expect } from 'vitest';
import {
  normalizeLegacySettingsShape,
  sanitizeRecoverableSettingsValidationIssues,
  skipInvalidMcpServerConfigs,
} from './settingsCompatibility.js';

describe('normalizeLegacySettingsShape', () => {
  // 【補足】旧形式 { model: 'gpt-4' } が { model: { name: 'gpt-4' } } に変換され、変更履歴が 1 件返ることを確認。
  it('converts string model to object', () => {
    const s: Record<string, unknown> = { model: 'gpt-4' };
    const changes = normalizeLegacySettingsShape(s);
    expect(s['model']).toEqual({ name: 'gpt-4' });
    expect(changes).toHaveLength(1);
    expect(changes[0].path).toBe('model');
  });

  // 【補足】既に新形式なら何も変更せず、変更履歴も空であること（冪等性）を確認。
  it('leaves object model untouched', () => {
    const s: Record<string, unknown> = { model: { name: 'x' } };
    const changes = normalizeLegacySettingsShape(s);
    expect(s['model']).toEqual({ name: 'x' });
    expect(changes).toHaveLength(0);
  });
});

describe('skipInvalidMcpServerConfigs', () => {
  // スキップ理由: 現時点で失敗する既知の問題があるため（元コメントは中国語）。
  // 【補足】本来の意図: プロバイダー固有の未知フィールド（hostEndpoint）は剥がしつつ、サーバー自体は残すこと。
  // skip: 现存失败
  it.skip('keeps MCP servers after stripping unknown provider-specific metadata', () => {
    const linear = {
      hostEndpoint: 'https://mcp.example.com/api/v1/mcp/servers/mcp_srv_example',
      type: 'http',
      url: 'https://mcp.linear.app/mcp',
    };
    const s: Record<string, unknown> = {
      mcpServers: { Linear: linear },
    };

    const skippedServers = skipInvalidMcpServerConfigs(s);

    expect(skippedServers).toEqual([]);
    expect(s['mcpServers']).toEqual({
      Linear: {
        type: 'http',
        url: 'https://mcp.linear.app/mcp',
      },
    });
  });

  // 【補足】args が数値の不正なサーバー "bad" だけを除外し、理由メッセージ付きで報告する。
  // 正常な "clean" は残る。1 件の誤設定で全 MCP サーバーが使えなくなるのを防ぐための挙動。
  it('skips an invalid MCP server and keeps valid servers', () => {
    const s: Record<string, unknown> = {
      mcpServers: {
        bad: { args: 123, type: 'stdio', command: 'bar' },
        clean: { type: 'http', url: 'https://x' },
      },
    };

    const skippedServers = skipInvalidMcpServerConfigs(s);

    expect(skippedServers).toHaveLength(1);
    expect(skippedServers[0].serverName).toBe('bad');
    expect(skippedServers[0].reason).toContain(
      'Skipped invalid MCP server "bad"',
    );
    expect(s['mcpServers']).toEqual({
      clean: { type: 'http', url: 'https://x' },
    });
  });

  // 【補足】in_process / sdk は内部（SDK 経由）専用の転送種別で、settings.json からは指定できない。
  // ユーザー設定に書かれていた場合は除外されることを確認する。
  it('skips MCP transport types unsupported by the settings schema', () => {
    const s: Record<string, unknown> = {
      mcpServers: {
        internal: { type: 'in_process' },
        sdk: { type: 'sdk' },
      },
    };

    const skippedServers = skipInvalidMcpServerConfigs(s);

    expect(skippedServers.map((server) => server.serverName)).toEqual([
      'internal',
      'sdk',
    ]);
    expect(s['mcpServers']).toEqual({});
  });

  // 【補足】mcpServers 自体がオブジェクトでない（配列）場合は、この関数では手を付けない。
  // トップレベルの型エラーは別の検証処理に任せる、という責務分担の確認。
  it('does not rewrite the top-level mcpServers shape', () => {
    const s: Record<string, unknown> = { mcpServers: [] };

    const skippedServers = skipInvalidMcpServerConfigs(s);

    expect(skippedServers).toEqual([]);
    expect(s['mcpServers']).toEqual([]);
  });
});

describe('sanitizeRecoverableSettingsValidationIssues', () => {
  // 【補足】廃止されたプロバイダー設定 providers.*.image を削除し、移行先（tools.imageGen）を案内する
  // 警告を ignoredIssues に積むことを確認する。他のフィールド（baseUrl / apiKey / model）は残る。
  it('removes the retired provider image field with a migration warning', () => {
    const settings: Record<string, unknown> = {
      providers: {
        gateway: {
          baseUrl: 'https://models.example.test/v1',
          apiKey: 'chat-secret',
          model: 'chat-model',
          image: {
            type: 'openai-compatible',
            model: 'image-model',
            baseUrl: 42,
            apiKey: 'image-secret',
          },
        },
      },
    };

    const result = sanitizeRecoverableSettingsValidationIssues(settings);

    expect(result.validationResult.success).toBe(true);
    expect(settings).toEqual({
      providers: {
        gateway: {
          baseUrl: 'https://models.example.test/v1',
          apiKey: 'chat-secret',
          model: 'chat-model',
        },
      },
    });
    expect(result.ignoredIssues).toContainEqual(
      expect.objectContaining({
        path: 'providers.gateway.image',
        reason: expect.stringContaining('tools.imageGen'),
      }),
    );
  });

  // 【補足】複数のトップレベル（ui / statusLine / modelConfigs / tools）にまたがる不正値を一度にまとめて除去し、
  // 正しい値（ui.showMemoryUsage、model など）は残ることを確認する。
  // tools.core[1] のように配列要素単位で除去される点もここで確認している。
  it('ignores invalid settings across roots', () => {
    const s: Record<string, unknown> = {
      ui: { theme: 123, showMemoryUsage: true, maxTurns: 50 },
      statusLine: 'not an object',
      model: { name: 'qwen' },
      modelConfigs: { customOverrides: { bad: true } },
      tools: { core: ['read_file', 123] },
    };

    const result = sanitizeRecoverableSettingsValidationIssues(s);

    expect(result.ignoredIssues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        'ui.theme',
        'ui.maxTurns',
        'statusLine',
        'modelConfigs.customOverrides',
        'tools.core[1]',
      ]),
    );
    expect(s['ui']).toEqual({ showMemoryUsage: true });
    expect(s['statusLine']).toBeUndefined();
    expect(s['model']).toEqual({ name: 'qwen' });
    expect(s['modelConfigs']).toEqual({});
    expect(s['tools']).toEqual({ core: ['read_file'] });
    expect(result.validationResult.success).toBe(true);
  });

  // 【補足】未対応の UI 言語（fr）は削除ではなく、英語（en）へ置き換えて起動できるようにする。
  it('uses an English runtime fallback for an invalid UI language', () => {
    const settings: Record<string, unknown> = {
      ui: { language: 'fr' },
    };

    const result = sanitizeRecoverableSettingsValidationIssues(settings);

    expect(result.validationResult.success).toBe(true);
    expect(settings).toEqual({ ui: { language: 'en' } });
    expect(result.ignoredIssues).toEqual([
      expect.objectContaining({
        path: 'ui.language',
        reason: expect.stringContaining(
          'Ignored invalid setting "ui.language"',
        ),
      }),
    ]);
  });

  // 【補足】配列中の不正な要素（数値 123）だけを取り除き、他の文字列要素は残すことを確認。
  it('drops invalid items from recoverable arrays', () => {
    const s: Record<string, unknown> = {
      agentsMdExcludes: ['keep', 123, 'also-keep'],
    };

    const result = sanitizeRecoverableSettingsValidationIssues(s);

    expect(result.validationResult.success).toBe(true);
    expect(s['agentsMdExcludes']).toEqual(['keep', 'also-keep']);
    expect(result.ignoredIssues).toEqual([
      expect.objectContaining({
        path: 'agentsMdExcludes[1]',
        reason: expect.stringContaining('agentsMdExcludes[1]'),
      }),
    ]);
  });

  // 【補足】配列から要素を消すとインデックスがずれる。そこで 1 件消すごとに再検証する実装になっている。
  // 例: ['keep', 123, false, 'also-keep'] → 123 を消すと false が [1] に繰り上がる → 再検証で [1] を再度削除。
  // そのため ignoredIssues のパスが 2 回とも 'agentsMdExcludes[1]' になる。
  // 一括で元のインデックスを消すと、正しい 'also-keep' を誤って消すおそれがある。
  it('revalidates between array item removals so valid items are preserved', () => {
    const s: Record<string, unknown> = {
      agentsMdExcludes: ['keep', 123, false, 'also-keep'],
    };

    const result = sanitizeRecoverableSettingsValidationIssues(s);

    expect(result.validationResult.success).toBe(true);
    expect(s['agentsMdExcludes']).toEqual(['keep', 'also-keep']);
    expect(result.ignoredIssues.map((issue) => issue.path)).toEqual([
      'agentsMdExcludes[1]',
      'agentsMdExcludes[1]',
    ]);
  });

  // 【補足】customThemes のようなマップ（キー → オブジェクト）では、必須項目（type / name）が欠けた
  // エントリだけを丸ごと削除し、正しいエントリは残すことを確認する。
  it('drops invalid recoverable map entries when required fields are missing', () => {
    const s: Record<string, unknown> = {
      ui: {
        customThemes: {
          missingType: { name: 'Missing Type' },
          missingName: { type: 'custom' },
          good: { type: 'custom', name: 'Good' },
        },
      },
    };

    const result = sanitizeRecoverableSettingsValidationIssues(s);

    expect(result.validationResult.success).toBe(true);
    expect(s['ui']).toEqual({
      customThemes: {
        good: { type: 'custom', name: 'Good' },
      },
    });
    expect(result.ignoredIssues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        'ui.customThemes.missingType',
        'ui.customThemes.missingName',
      ]),
    );
  });

  // 【補足】未知キーを許さない厳格（strict）なスキーマのオブジェクトでは、未知キー（unexpected）だけを除去する。
  it('removes unrecognized keys from recoverable strict objects', () => {
    const s: Record<string, unknown> = {
      ui: {
        customThemes: {
          custom: {
            type: 'custom',
            name: 'Custom',
            unexpected: true,
          },
        },
      },
    };

    const result = sanitizeRecoverableSettingsValidationIssues(s);

    expect(result.validationResult.success).toBe(true);
    expect(s['ui']).toEqual({
      customThemes: {
        custom: {
          type: 'custom',
          name: 'Custom',
        },
      },
    });
    expect(result.ignoredIssues[0]).toEqual(
      expect.objectContaining({
        path: 'ui.customThemes.custom.unexpected',
      }),
    );
  });

  // 【補足】権限設定の不正値（additionalDirectories が配列でなくオブジェクト）でも起動失敗にせず、
  // その項目だけを捨てて起動を続けることを確認する。
  it('drops invalid permission settings instead of forcing startup failure', () => {
    const s: Record<string, unknown> = {
      permissions: { additionalDirectories: {} },
    };

    const result = sanitizeRecoverableSettingsValidationIssues(s);

    expect(result.ignoredIssues).toEqual([
      expect.objectContaining({
        path: 'permissions.additionalDirectories',
      }),
    ]);
    expect(s['permissions']).toEqual({});
    expect(result.validationResult.success).toBe(true);
  });
});
