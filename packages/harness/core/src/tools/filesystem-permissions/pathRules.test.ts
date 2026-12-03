/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatform } from '../../utils/platform.js';
import { directoryPermissionPattern } from './pathRules.js';
import {
  checkReadPermissionForPath,
  checkWritePermissionForPath,
  matchingRuleForInput,
} from './filesystem.js';
import {
  createReadRuleSuggestion,
  type PathPermissionContext,
} from '../tool-checkers/checker-reasons.js';

// 【補足】このファイルの役割: pathRules.ts の directoryPermissionPattern（ディレクトリパス →
// 権限ルール用パターン文字列 `//<dir>/**` への変換）と、それを使った許可ルールが
// filesystem.ts の matchingRuleForInput で意図どおりに一致するかを検証する。
// 特に Windows のパス表記揺れ（C:\ / c:\ / C:/ / /c/ ）がすべて同じパターン `//c/...` に正規化されること、
// UNC（ネットワーク）パスは許可ルールがあっても必ず確認（ask）になることを確かめる。
// checker-reasons.ts の createReadRuleSuggestion（「常に許可」提案の生成）も同じ変換を共有している。

// 【補足】モジュールキャッシュをクリアして getPlatform のモックを確実に適用させる。
// getPlatform は vi.fn() にしておき、各テストで mockReturnValue により 'linux' / 'windows' を切り替える。
vi.hoisted(() => vi.resetModules());
vi.mock('../../utils/platform.js', () => ({ getPlatform: vi.fn() }));

// 【補足】指定ディレクトリ配下の Read と Edit をセッション単位で許可するコンテキストを作る。
function contextForDirectory(dirPath: string): PathPermissionContext {
  const pattern = directoryPermissionPattern(dirPath);
  return {
    rules: {
      allow: { session: ['Read(' + pattern + ')', 'Edit(' + pattern + ')'] },
      deny: {},
      ask: {},
    },
    additionalDirectories: [],
  };
}

beforeEach(() => vi.mocked(getPlatform).mockReturnValue('linux'));
afterEach(() => vi.unstubAllGlobals());

describe('directory permission rules', () => {
  // 【補足】末尾スラッシュの有無に関係なく、そのディレクトリと配下のみ許可。
  // `/tmp/memory-other` のような名前の前方一致は許可しない（単純な文字列 startsWith の誤りを防ぐ）。
  it.each(['/tmp/memory', '/tmp/memory/'])(
    'grants only the POSIX directory %s and its descendants',
    (root) => {
      const context = contextForDirectory(root);
      expect(
        matchingRuleForInput('/tmp/memory/MEMORY.md', context, 'edit', 'allow', '/repo'),
      ).not.toBeNull();
      expect(
        matchingRuleForInput('/tmp/memory/subdir/facts.md', context, 'read', 'allow', '/repo'),
      ).not.toBeNull();
      expect(
        matchingRuleForInput('/tmp/memory-other/MEMORY.md', context, 'edit', 'allow', '/repo'),
      ).toBeNull();
    },
  );

  it.each([
    'C:\\Users\\tester\\memory',
    'c:\\Users\\tester\\memory\\',
    'C:/Users/tester/memory',
    '/c/Users/tester/memory',
  ])('uses the Windows matcher path representation for %s', (root) => {
    vi.mocked(getPlatform).mockReturnValue('windows');
    const context = contextForDirectory(root);
    expect(directoryPermissionPattern(root)).toBe('//c/Users/tester/memory/**');
    expect(
      matchingRuleForInput(
        'C:\\Users\\tester\\memory\\MEMORY.md',
        context,
        'edit',
        'allow',
        'C:\\project',
      ),
    ).not.toBeNull();
    expect(
      matchingRuleForInput(
        'C:\\Users\\tester\\other\\MEMORY.md',
        context,
        'edit',
        'allow',
        'C:\\project',
      ),
    ).toBeNull();
  });

  // 【補足】相対パスは先頭 `/` を付けない（＝ルートなしパターンのまま）、空文字は `/**`（ルート全体）。
  it('preserves relative directory rule semantics', () => {
    expect(directoryPermissionPattern('docs')).toBe('docs/**');
    expect(directoryPermissionPattern('')).toBe('/**');
  });

  // 【補足】ファイルシステムのルート `/` を「常に許可」として提案すると全ファイル読み取り許可になるため提案しない。
  it('keeps the filesystem root out of interactive read suggestions', () => {
    expect(createReadRuleSuggestion('/')).toBeUndefined();
  });

  it('uses the shared path rules for native Windows read suggestions', () => {
    vi.mocked(getPlatform).mockReturnValue('windows');
    const suggestion = createReadRuleSuggestion('C:\\Users\\tester\\memory');
    expect(suggestion).toMatchObject({
      type: 'addRules',
      rules: [{ toolName: 'Read', ruleContent: '//c/Users/tester/memory/**' }],
    });
  });

  // 【補足】UNC パス `\\server\share\...` は `///server/share/...` というパターンになる。
  // ただし allow ルールがあっても、Windows 上では読み書きとも network_path.ask で必ず確認を求め、
  // 「常に許可」の提案も出さない（NTLM 認証情報の漏えいリスクがあるため）。
  // getPlatform のモックと process.platform の偽装の両方が必要（本番コードが両方を参照するため）。
  it('preserves network paths and their mandatory confirmation', () => {
    vi.mocked(getPlatform).mockReturnValue('windows');
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { get: () => 'win32' } }),
    );
    const root = '\\\\server\\share\\memory';
    const context = contextForDirectory(root);
    expect(directoryPermissionPattern(root)).toBe('///server/share/memory/**');
    for (const check of [checkReadPermissionForPath, checkWritePermissionForPath]) {
      const result = check(root + '\\MEMORY.md', context, 'C:\\project');
      expect(result.kind).toBe('ask');
      if (result.kind === 'ask') {
        expect(result.reason.decisionPoint).toContain('network_path.ask');
        expect(result.suggestions ?? []).toEqual([]);
      }
    }
  });
});
