/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-names.ts のテスト。ツール名の妥当性判定（isValidToolName）と、
// 旧名（legacy alias）を含む別名一覧の取得（getToolAliases）を検証する。
// ツール名は設定ファイルの許可/拒否ルールや --allowed-tools 等で使われるため、
// 組み込みツール名・MCP ツールの完全修飾名（mcp__サーバー__ツール）・ワイルドカードを正しく判定する必要がある。
import { describe, it, expect, vi } from 'vitest';
import {
  isValidToolName,
  getToolAliases,
  ALL_BUILTIN_TOOL_NAMES,
} from './tool-names.js';

// 【補足】MCP ツール名の判定・分解関数を簡易実装に差し替えるモック。MCP 本体の依存を読み込まずに済ませる。
vi.mock('../mcp/tools/mcp-tool.js', () => ({
  MCP_TOOL_PREFIX: 'mcp__',
  isMcpToolName: (name: string) => name.startsWith('mcp__'),
  parseMcpToolName: (name: string) => {
    const [serverName, toolName] = name.slice('mcp__'.length).split('__');
    return { serverName, toolName };
  },
}));

// （訳）tool-names をモックして、テスト専用の旧名（legacy alias）を注入する。
// 【補足】importOriginal() で本物のモジュールを読み込み、TOOL_LEGACY_ALIASES / isValidToolName /
// getToolAliases だけを差し替える。実在の旧名に依存せず、別名の解決ロジックを検証するため。
// 【注意: 実装との差異】getToolAliases はモック内で再実装されているため、下の getToolAliases の
// テストは本物の実装ではなくこのモックの挙動を検証している点に留意。
// Mock tool-names to inject test-only legacy aliases
vi.mock('./tool-names.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tool-names.js')>();
  const mockedAliases: Record<string, string> = {
    legacy_test_tool: 'current_test_tool',
    another_legacy_test_tool: 'current_test_tool',
  };
  return {
    ...actual,
    TOOL_LEGACY_ALIASES: mockedAliases,
    isValidToolName: vi.fn().mockImplementation((name: string, options) => {
      if (Object.prototype.hasOwnProperty.call(mockedAliases, name))
        return true;
      return actual.isValidToolName(name, options);
    }),
    getToolAliases: vi.fn().mockImplementation((name: string) => {
      const aliases = new Set<string>([name]);
      const canonicalName = mockedAliases[name] ?? name;
      aliases.add(canonicalName);
      for (const [legacyName, currentName] of Object.entries(mockedAliases)) {
        if (currentName === canonicalName) {
          aliases.add(legacyName);
        }
      }
      return Array.from(aliases);
    }),
  };
});

describe('tool-names', () => {
  describe('isValidToolName', () => {
    it('should validate built-in tool names', () => {
      for (const name of ALL_BUILTIN_TOOL_NAMES) {
        expect(isValidToolName(name)).toBe(true);
      }
    });

    // 【補足】廃止された Terminal* 系ツール名は、もはや組み込みツールとして有効ではない。
    it('should not validate retired Terminal* tool names as built-ins', () => {
      for (const name of [
        'TerminalOpen',
        'TerminalWrite',
        'TerminalSnapshot',
        'TerminalResize',
        'TerminalClose',
        'TerminalList',
      ]) {
        expect(isValidToolName(name)).toBe(false);
      }
    });

    it('should validate modern MCP FQNs (mcp__server__tool)', () => {
      expect(isValidToolName('mcp__server__tool')).toBe(true);
      expect(isValidToolName('mcp__my-server__my-tool')).toBe(true);
    });

    it('should validate legacy tool aliases via mock', () => {
      // （訳）モックが legacy_test_tool → current_test_tool の対応を注入している
      // The mock injects legacy_test_tool → current_test_tool
      expect(isValidToolName('legacy_test_tool')).toBe(true);
    });

    it('should return false for invalid tool names', () => {
      expect(isValidToolName('invalid-tool-name')).toBe(false);
      // （訳）アンダースコア 1 つの旧形式は、もう MCP の接頭辞に一致しない。
      // Legacy single-underscore form no longer matches the MCP prefix.
      expect(isValidToolName('mcp_server_tool')).toBe(false);
      expect(isValidToolName('mcp__server')).toBe(false);
      expect(isValidToolName('mcp____tool')).toBe(false);
      expect(isValidToolName('mcp__invalid server__tool')).toBe(false);
      expect(isValidToolName('mcp__server__invalid tool')).toBe(false);
      expect(isValidToolName('mcp__server__')).toBe(false);
    });

    it('should handle wildcards when allowed', () => {
      // （訳）既定ではワイルドカードは許可しない
      // Default: not allowed
      expect(isValidToolName('*')).toBe(false);
      expect(isValidToolName('mcp__*')).toBe(false);
      expect(isValidToolName('mcp__server__*')).toBe(false);

      // （訳）明示的に許可した場合
      // Explicitly allowed
      expect(isValidToolName('*', { allowWildcards: true })).toBe(true);
      expect(isValidToolName('mcp__*', { allowWildcards: true })).toBe(true);
      expect(isValidToolName('mcp__server__*', { allowWildcards: true })).toBe(
        true,
      );

      // （訳）不正なワイルドカード（サーバー名が空、ツール名の途中に * など）
      // Invalid wildcards
      expect(isValidToolName('mcp____*', { allowWildcards: true })).toBe(false);
      expect(
        isValidToolName('mcp__server__tool*', { allowWildcards: true }),
      ).toBe(false);
    });
  });

  // 【補足】現行名・旧名のどちらから引いても、同じツールのすべての名前が返ることを確認する。
  // 旧名で書かれた権限ルールを現行ツールにも適用するために使われる【推測】。
  describe('getToolAliases', () => {
    it('should return all associated names for a current tool', () => {
      const aliases = getToolAliases('current_test_tool');
      expect(aliases).toContain('current_test_tool');
      expect(aliases).toContain('legacy_test_tool');
      expect(aliases).toContain('another_legacy_test_tool');
    });

    it('should return all associated names for a legacy tool', () => {
      const aliases = getToolAliases('legacy_test_tool');
      expect(aliases).toContain('current_test_tool');
      expect(aliases).toContain('legacy_test_tool');
      expect(aliases).toContain('another_legacy_test_tool');
    });

    it('should return only the name itself if no aliases exist', () => {
      const aliases = getToolAliases('unknown_tool');
      expect(aliases).toEqual(['unknown_tool']);
    });
  });
});
