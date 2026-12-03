/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

// 【補足】このファイルの役割: スラッシュコマンド補完フック useSlashCompletion（./useSlashCompletion.ts）の単体テスト。
// - 入力欄に `/` から始まる文字列を打ったとき、どのコマンド・サブコマンド・引数候補を
//   どの順で出すか（または出さないか）を検証する。
// - 実際の呼び出し元は ./useCommandCompletion.tsx（入力欄の補完全体を束ねるフック）。
// - あいまい検索ライブラリ fzf の AsyncFzf を、下の simulateFuzzyMatching（簡易版の採点ロジック）で
//   置き換えている。本物の fzf を使った並び順の検証は useSlashCompletion.integration.test.ts が担う。
// - 構成: トップレベルコマンド / サブコマンド / 引数補完（command.completion）/
//   コマンド種別（MCP・ファイル由来など）/ 無効時のコールバック抑止 / isDirectory の受け渡し。

import { describe, it, expect, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useSlashCompletion } from './useSlashCompletion.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import { useState } from 'react';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

// Test utility type and helper function for creating test SlashCommands
//
// 日本語
// テスト用の SlashCommands を作るための型とヘルパー関数です。
type TestSlashCommand = Omit<SlashCommand, 'kind'> &
  Partial<Pick<SlashCommand, 'kind'>>;

function createTestCommand(command: TestSlashCommand): SlashCommand {
  return {
    kind: CommandKind.BUILT_IN, // default for tests （テスト用の既定値）
    ...command,
  };
}

// Track AsyncFzf constructor calls for cache testing
//
// 日本語
// キャッシュをテストするため、AsyncFzf のコンストラクター呼び出しを記録します。
let asyncFzfConstructorCalls = 0;
const resetConstructorCallCount = () => {
  asyncFzfConstructorCalls = 0;
};
const getConstructorCallCount = () => asyncFzfConstructorCalls;

// Centralized fuzzy matching simulation logic
// Note: This is a simplified reimplementation that may diverge from real fzf behavior.
// Integration tests in useSlashCompletion.integration.test.ts use the real fzf library
// to catch any behavioral differences and serve as our "canary in a coal mine."
//
// 日本語
// あいまい一致の採点ロジックを 1 箇所にまとめた模擬実装。
// 注意: これは本物の fzf の挙動と食い違う可能性がある簡略化した再実装である。
// useSlashCompletion.integration.test.ts の統合テストは本物の fzf ライブラリを使うので、
// 挙動の違いをそこで検出でき、いわば「炭鉱のカナリア」（異変を真っ先に知らせる役）になる。
// 【補足】採点: 完全一致 100 点 > 前方一致 80 点 > あいまい一致（先頭に近い位置で一致するほど高い）。
function simulateFuzzyMatching(items: readonly string[], query: string) {
  const results = [];
  if (query) {
    const lowerQuery = query.toLowerCase();
    for (const item of items) {
      const lowerItem = item.toLowerCase();

      // Exact match gets highest score
      //
      // 日本語
      // 完全一致には最高点を付けます。
      if (lowerItem === lowerQuery) {
        results.push({
          item,
          positions: [],
          score: 100,
          start: 0,
          end: item.length,
        });
        continue;
      }

      // Prefix match gets high score
      //
      // 日本語
      // 前方一致には高い点数を付けます。
      if (lowerItem.startsWith(lowerQuery)) {
        results.push({
          item,
          positions: [],
          score: 80,
          start: 0,
          end: query.length,
        });
        continue;
      }

      // Fuzzy matching: check if query chars appear in order
      //
      // 日本語
      // あいまい一致では、検索語の文字が同じ順序で現れるか確認します。
      let queryIndex = 0;
      let score = 0;
      for (
        let i = 0;
        i < lowerItem.length && queryIndex < lowerQuery.length;
        i++
      ) {
        if (lowerItem[i] === lowerQuery[queryIndex]) {
          queryIndex++;
          score += 10 - i; // Earlier matches get higher scores（一致位置が先頭に近いほど高い点数を付けます。）
        }
      }

      // If all query characters were found in order, include this item
      //
      // 日本語
      // 検索語の文字がすべて順番どおりに見つかったら、この項目を結果に含めます。
      if (queryIndex === lowerQuery.length) {
        results.push({
          item,
          positions: [],
          score,
          start: 0,
          end: query.length,
        });
      }
    }
  }

  // Sort by score descending (better matches first)
  //
  // 日本語
  // 点数の降順で並べ、一致の度合いが高いものを先にします。
  results.sort((a, b) => b.score - a.score);
  return Promise.resolve(results);
}

// Mock the fzf module to provide a working fuzzy search implementation for tests
//
// 日本語
// テストであいまい検索を利用できるよう、動作する検索処理を持つモックに fzf モジュールを差し替えます。
vi.mock('fzf', async () => {
  const actual = await vi.importActual<typeof import('fzf')>('fzf');
  return {
    ...actual,
    AsyncFzf: vi.fn().mockImplementation((items, _options) => {
      asyncFzfConstructorCalls++;
      return {
        find: vi
          .fn()
          .mockImplementation((query: string) =>
            simulateFuzzyMatching(items, query),
          ),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any;
    }),
  };
});

// Default mock behavior helper - now uses centralized logic
//
// 日本語
// 共通の照合処理を使う、モックの既定動作用ヘルパーです。
const createDefaultAsyncFzfMock =
  () => (items: readonly string[], _options: unknown) => {
    asyncFzfConstructorCalls++;
    return {
      find: vi
        .fn()
        .mockImplementation((query: string) =>
          simulateFuzzyMatching(items, query),
        ),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  };

// Export test utilities
// テスト用ユーティリティを export する
// 【補足】他のテストファイルから AsyncFzf の生成回数（キャッシュが効いているか）を調べるために公開している。
export {
  resetConstructorCallCount,
  getConstructorCallCount,
  createDefaultAsyncFzfMock,
};

// Test harness to capture the state from the hook's callbacks.
// フックがコールバック経由で返す状態を受け取るためのテスト用ハーネス。
// 【補足】useSlashCompletion は候補などを戻り値ではなく setSuggestions 等のコールバックで返すので、
// ここで useState に受けて、renderHook の result.current から読めるようにしている。
function useTestHarnessForSlashCompletion(
  enabled: boolean,
  query: string | null,
  slashCommands: readonly SlashCommand[],
  commandContext: CommandContext,
  recentCommands?: ReadonlyMap<
    string,
    { name: string; usedAt: number; count: number }
  >,
) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [isPerfectMatch, setIsPerfectMatch] = useState(false);

  const { completionStart, completionEnd } = useSlashCompletion({
    enabled,
    query,
    slashCommands,
    commandContext,
    recentCommands,
    setSuggestions,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
  });

  return {
    suggestions,
    isLoadingSuggestions,
    isPerfectMatch,
    completionStart,
    completionEnd,
  };
}

describe('useSlashCompletion', () => {
  // A minimal mock is sufficient for these tests.
  //
  // 日本語
  // これらのテストには最小限のモックで十分です。
  const mockCommandContext = {} as CommandContext;

  // 【補足】トップレベルのコマンド補完。`/` だけなら全コマンド、`/me` などなら絞り込み、
  // エイリアス（altNames）の表示、優先度（completionPriority）と最近使ったコマンドによる並べ替え、
  // 完全に打ち終えたコマンドや未知のコマンド・非表示（hidden）コマンドでは候補を出さないことを検証する。
  describe('Top-Level Commands', () => {
    it('should suggest all top-level commands for the root slash', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'help',
          altNames: ['?'],
          description: 'Show help',
        }),
        createTestCommand({
          name: 'stats',
          altNames: ['usage'],
          description: 'check session stats. Usage: /stats [model|tools]',
        }),
        createTestCommand({
          name: 'clear',
          altNames: ['reset', 'new'],
          description: 'Clear the screen',
        }),
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
          ],
        }),
        createTestCommand({ name: 'chat', description: 'Manage chat history' }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions.length).toBe(slashCommands.length);
      expect(result.current.suggestions.map((s) => s.label)).toEqual(
        expect.arrayContaining([
          'help (?)',
          'clear (reset, new)',
          'memory',
          'chat',
          'stats (usage)',
        ]),
      );
    });

    it('should filter commands based on partial input', async () => {
      const slashCommands = [
        createTestCommand({ name: 'memory', description: 'Manage memory' }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/mem',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'memory',
            value: 'memory',
            description: 'Manage memory',
            commandKind: CommandKind.BUILT_IN,
          }),
        ]);
      });
    });

    // 【補足】コマンド名そのもので一致した場合は、label に「(?)」のようなエイリアスを付けず、
    // matchedAlias（どのエイリアスで一致したか）も設定しない。表示をすっきりさせるため。
    it('should not include alias noise for primary-name matches', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'help',
          altNames: ['?'],
          description: 'for help on Qwen Code',
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/he',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'help',
            value: 'help',
            matchedAlias: undefined,
          }),
        ]);
      });
    });

    // 【補足】引数のヒント（例: '[issue-number]'）は label には混ぜず、別プロパティ argumentHint で渡す。
    // 表示側（SuggestionsDisplay）で見た目を分けて描画するため。
    it('should keep argumentHint out of command suggestion labels', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'fix-issue',
          description: 'Fix GitHub issue',
          argumentHint: '[issue-number]',
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/fix',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'fix-issue',
            value: 'fix-issue',
            description: 'Fix GitHub issue',
            commandKind: CommandKind.BUILT_IN,
            argumentHint: '[issue-number]',
          }),
        ]);
      });
    });

    it('should prefer higher completionPriority when match quality ties', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'mock',
          description: 'Mock command',
        }),
        createTestCommand({
          name: 'model',
          description: 'Model command',
          completionPriority: 100,
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/mo',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.map((s) => s.value)).toEqual([
          'model',
          'mock',
        ]);
      });
    });

    it('should suggest commands based on partial altNames', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'stats',
          altNames: ['usage'],
          description: 'check session stats. Usage: /stats [model|tools]',
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/usag',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'stats (alias: usage)',
            value: 'stats',
            description: 'check session stats. Usage: /stats [model|tools]',
            matchedAlias: 'usage',
          }),
        ]);
      });
    });

    it('should include command metadata in slash suggestions', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'review',
          description: 'Review changed code',
          argumentHint: '[pr-number]',
          source: 'bundled-skill',
          sourceLabel: 'Skill',
          modelInvocable: true,
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/rev',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'review',
            value: 'review',
            argumentHint: '[pr-number]',
            source: 'bundled-skill',
            sourceLabel: 'Skill',
            sourceBadge: '[Skill]',
            modelInvocable: true,
          }),
        ]);
      });
    });

    // 【補足】以下 3 つは「最近使ったコマンド（recentCommands）」を上位に押し上げる動作の検証。
    // `/` だけの場合は、優先度の高いコマンドより最近使ったコマンドが先に来る。
    it('should boost recent commands for root slash suggestions', async () => {
      const now = Date.now();
      const slashCommands = [
        createTestCommand({
          name: 'alpha',
          description: 'Alpha command',
          completionPriority: 100,
        }),
        createTestCommand({ name: 'beta', description: 'Beta command' }),
      ];
      const recentCommands = new Map([
        ['beta', { name: 'beta', usedAt: now, count: 1 }],
      ]);

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
          recentCommands,
        ),
      );

      expect(
        result.current.suggestions.map((suggestion) => suggestion.value),
      ).toEqual(['beta', 'alpha']);
    });

    it('should boost recent help command above high-priority model for root slash suggestions', async () => {
      const now = Date.now();
      const slashCommands = [
        createTestCommand({
          name: 'model',
          description: 'Model command',
          completionPriority: 100,
        }),
        createTestCommand({
          name: 'help',
          altNames: ['?'],
          description: 'for help on Qwen Code',
        }),
      ];
      const recentCommands = new Map([
        ['help', { name: 'help', usedAt: now, count: 1 }],
      ]);

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
          recentCommands,
        ),
      );

      expect(
        result.current.suggestions.map((suggestion) => suggestion.value),
      ).toEqual(['help', 'model']);
    });

    it('should boost recent commands for non-root prefix suggestions', async () => {
      const now = Date.now();
      const slashCommands = [
        createTestCommand({
          name: 'model',
          description: 'Model command',
          completionPriority: 5,
        }),
        createTestCommand({
          name: 'memory',
          description: 'Memory command',
          completionPriority: 5,
        }),
      ];
      // Both commands have equal completionPriority; 'memory' used recently
      // should be ranked first for '/mo' via recentScore.
      // 両コマンドの completionPriority は同じ。最近使った 'memory' が recentScore によって
      // '/mo' の候補で先頭に来るべきである。
      // 【注意: 実装との差異】コメントでは '/mo' とあるが、実際のクエリは '/m'
      // （'/mo' だと 'memory' は一致しない）。
      const recentCommands = new Map([
        ['memory', { name: 'memory', usedAt: now, count: 1 }],
      ]);

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/m',
          slashCommands,
          mockCommandContext,
          recentCommands,
        ),
      );

      await waitFor(() => {
        const names = result.current.suggestions.map((s) => s.value);
        expect(names).toContain('memory');
        expect(names).toContain('model');
        expect(names.indexOf('memory')).toBeLessThan(names.indexOf('model'));
      });
    });

    // 【補足】サブコマンドも引数補完も持たないコマンド（葉ノード）を完全に打ち終えたら、
    // これ以上補完するものが無いので候補を出さない。エイリアスで打ち終えた場合も同様（次の it.each）。
    it('should NOT provide suggestions for a perfectly typed command that is a leaf node', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'clear',
          description: 'Clear the screen',
          action: vi.fn(),
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/clear',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toHaveLength(0);
    });

    it.each([['/?'], ['/usage']])(
      'should not suggest commands when altNames is fully typed',
      async (query) => {
        const mockSlashCommands = [
          createTestCommand({
            name: 'help',
            altNames: ['?'],
            description: 'Show help',
            action: vi.fn(),
          }),
          createTestCommand({
            name: 'stats',
            altNames: ['usage'],
            description: 'check session stats. Usage: /stats [model|tools]',
            action: vi.fn(),
          }),
        ];

        const { result } = renderHook(() =>
          useTestHarnessForSlashCompletion(
            true,
            query,
            mockSlashCommands,
            mockCommandContext,
          ),
        );

        expect(result.current.suggestions).toHaveLength(0);
      },
    );

    it('should not provide suggestions for a fully typed command that has no sub-commands or argument completion', async () => {
      const slashCommands = [
        createTestCommand({ name: 'clear', description: 'Clear the screen' }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/clear ',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toHaveLength(0);
    });

    it('should not provide suggestions for an unknown command', async () => {
      const slashCommands = [
        createTestCommand({ name: 'help', description: 'Show help' }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/unknown-command',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toHaveLength(0);
    });

    it('should not suggest hidden commands', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'visible',
          description: 'A visible command',
        }),
        createTestCommand({
          name: 'hidden',
          description: 'A hidden command',
          hidden: true,
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions.length).toBe(1);
      expect(result.current.suggestions[0].label).toBe('visible');
    });
  });

  // 【補足】サブコマンドの補完。`/memory` や `/memory ` で子コマンド一覧、
  // `/memory s` のような前方一致での絞り込み、存在しないサブコマンドでは候補無しを検証する。
  describe('Sub-Commands', () => {
    it('should suggest sub-commands for a parent command', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
            createTestCommand({ name: 'add', description: 'Add to memory' }),
          ],
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toHaveLength(2);
      expect(result.current.suggestions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: 'show',
            value: 'show',
            description: 'Show memory',
            commandKind: CommandKind.BUILT_IN,
          }),
          expect.objectContaining({
            label: 'add',
            value: 'add',
            description: 'Add to memory',
            commandKind: CommandKind.BUILT_IN,
          }),
        ]),
      );
    });

    it('should suggest all sub-commands when the query ends with the parent command and a space', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
            createTestCommand({ name: 'add', description: 'Add to memory' }),
          ],
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory ',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toHaveLength(2);
      expect(result.current.suggestions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: 'show',
            value: 'show',
            description: 'Show memory',
            commandKind: CommandKind.BUILT_IN,
          }),
          expect.objectContaining({
            label: 'add',
            value: 'add',
            description: 'Add to memory',
            commandKind: CommandKind.BUILT_IN,
          }),
        ]),
      );
    });

    it('should filter sub-commands by prefix', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
            createTestCommand({ name: 'add', description: 'Add to memory' }),
          ],
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory a',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'add',
            value: 'add',
            description: 'Add to memory',
            commandKind: CommandKind.BUILT_IN,
          }),
        ]);
      });
    });

    it('should provide no suggestions for an invalid sub-command', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
            createTestCommand({ name: 'add', description: 'Add to memory' }),
          ],
        }),
      ];
      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory dothisnow',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toHaveLength(0);
    });
  });

  // 【補足】引数の補完。コマンドが completion 関数を持つ場合、フックは
  // (CommandContext, 入力途中の引数) を渡してそれを呼び、返った値を候補に変換する。
  // invocation（raw / name / args）が正しく組み立てられること、説明付きの候補、
  // 引数が空のとき、completion が null を返したときの扱いを確認する。
  describe('Argument Completion', () => {
    it('should call the command.completion function for argument suggestions', async () => {
      const availableTags = ['--project', '--global'];
      const mockCompletionFn = vi
        .fn()
        .mockImplementation(
          async (_context: CommandContext, partialArg: string) =>
            availableTags.filter((tag) => tag.startsWith(partialArg)),
        );

      const slashCommands = [
        createTestCommand({
          name: 'config',
          description: 'Manage configuration',
          subCommands: [
            createTestCommand({
              name: 'set',
              description: 'Set configuration',
              completion: mockCompletionFn,
            }),
          ],
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/config set --project',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(mockCompletionFn).toHaveBeenCalledWith(
          expect.objectContaining({
            invocation: {
              raw: '/config set --project',
              name: 'set',
              args: '--project',
            },
          }),
          '--project',
        );
      });

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          { label: '--project', value: '--project' },
        ]);
      });
    });

    it('should map completion items with descriptions for argument suggestions', async () => {
      const mockCompletionFn = vi.fn().mockResolvedValue([
        { value: 'pdf', description: 'Create PDF documents' },
        { value: 'xlsx', description: 'Work with spreadsheets' },
      ]);

      const slashCommands = [
        createTestCommand({
          name: 'skills',
          description: 'List available skills',
          completion: mockCompletionFn,
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/skills ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          {
            label: 'pdf',
            value: 'pdf',
            description: 'Create PDF documents',
          },
          {
            label: 'xlsx',
            value: 'xlsx',
            description: 'Work with spreadsheets',
          },
        ]);
      });
    });

    // 【補足】コマンド名の直後に空白だけがある場合、引数は空文字列として completion に渡す。
    // invocation.raw は末尾の空白を取り除いた形（'/workspace switch'）になる点にも注意。
    it('should call command.completion with an empty string when args start with a space', async () => {
      const mockCompletionFn = vi
        .fn()
        .mockResolvedValue(['my-chat-tag-1', 'my-chat-tag-2', 'my-channel']);

      const slashCommands = [
        createTestCommand({
          name: 'workspace',
          description: 'Manage workspaces',
          subCommands: [
            createTestCommand({
              name: 'switch',
              description: 'Switch workspace',
              completion: mockCompletionFn,
            }),
          ],
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/workspace switch ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(mockCompletionFn).toHaveBeenCalledWith(
          expect.objectContaining({
            invocation: {
              raw: '/workspace switch',
              name: 'switch',
              args: '',
            },
          }),
          '',
        );
      });

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(3);
      });
    });

    it('should handle completion function that returns null', async () => {
      const completionFn = vi.fn().mockResolvedValue(null);
      const slashCommands = [
        createTestCommand({
          name: 'workspace',
          description: 'Manage workspaces',
          subCommands: [
            createTestCommand({
              name: 'switch',
              description: 'Switch workspace',
              completion: completionFn,
            }),
          ],
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/workspace switch ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(0);
      });
    });
  });

  // 【補足】候補に commandKind（組み込み / MCP プロンプト / ファイル定義など、コマンドの出どころ）が
  // 含まれることを確認する。表示側で種類ごとにラベルや色を変えるために使われる。
  describe('Command Kind Information', () => {
    it('should include commandKind for MCP commands in suggestions', async () => {
      const slashCommands = [
        {
          name: 'summarize',
          description: 'Summarize content',
          kind: CommandKind.MCP_PROMPT,
          action: vi.fn(),
        },
        {
          name: 'help',
          description: 'Show help',
          kind: CommandKind.BUILT_IN,
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: 'summarize',
            value: 'summarize',
            description: 'Summarize content',
            commandKind: CommandKind.MCP_PROMPT,
          }),
          expect.objectContaining({
            label: 'help',
            value: 'help',
            description: 'Show help',
            commandKind: CommandKind.BUILT_IN,
          }),
        ]),
      );
    });

    it('should include commandKind when filtering MCP commands by prefix', async () => {
      const slashCommands = [
        {
          name: 'summarize',
          description: 'Summarize content',
          kind: CommandKind.MCP_PROMPT,
          action: vi.fn(),
        },
        {
          name: 'settings',
          description: 'Open settings',
          kind: CommandKind.BUILT_IN,
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/summ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'summarize',
            value: 'summarize',
            description: 'Summarize content',
            commandKind: CommandKind.MCP_PROMPT,
          }),
        ]);
      });
    });

    it('should include commandKind for sub-commands', async () => {
      const slashCommands = [
        {
          name: 'memory',
          description: 'Manage memory',
          kind: CommandKind.BUILT_IN,
          subCommands: [
            {
              name: 'show',
              description: 'Show memory',
              kind: CommandKind.BUILT_IN,
              action: vi.fn(),
            },
            {
              name: 'add',
              description: 'Add to memory',
              kind: CommandKind.MCP_PROMPT,
              action: vi.fn(),
            },
          ],
        },
      ] as SlashCommand[];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.suggestions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: 'show',
            value: 'show',
            description: 'Show memory',
            commandKind: CommandKind.BUILT_IN,
          }),
          expect.objectContaining({
            label: 'add',
            value: 'add',
            description: 'Add to memory',
            commandKind: CommandKind.MCP_PROMPT,
          }),
        ]),
      );
    });

    it('should include commandKind for file commands', async () => {
      const slashCommands = [
        {
          name: 'custom-script',
          description: 'Run custom script',
          kind: CommandKind.FILE,
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/custom',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          expect.objectContaining({
            label: 'custom-script',
            value: 'custom-script',
            description: 'Run custom script',
            commandKind: CommandKind.FILE,
          }),
        ]);
      });
    });
  });

  // 【補足】enabled: false のときは、共有のコールバック（setSuggestions など）を一切呼ばないこと。
  // これらのコールバックは @ 補完（ファイルパス補完）など他の補完と共有されているため、
  // スラッシュ補完が無効なのに呼ぶと、他の補完の候補を上書きして消してしまう。
  it('should not call shared callbacks when disabled', () => {
    const mockSetSuggestions = vi.fn();
    const mockSetIsLoadingSuggestions = vi.fn();
    const mockSetIsPerfectMatch = vi.fn();

    const slashCommands = [
      createTestCommand({
        name: 'help',
        description: 'Show help',
      }),
    ];

    const { rerender } = renderHook(
      ({ enabled, query }) =>
        useSlashCompletion({
          enabled,
          query,
          slashCommands,
          commandContext: mockCommandContext,
          setSuggestions: mockSetSuggestions,
          setIsLoadingSuggestions: mockSetIsLoadingSuggestions,
          setIsPerfectMatch: mockSetIsPerfectMatch,
        }),
      {
        initialProps: { enabled: false, query: '@src/file' },
      },
    );

    // Clear any initial calls
    // 初回描画時の呼び出しがあれば消しておく
    mockSetSuggestions.mockClear();
    mockSetIsLoadingSuggestions.mockClear();
    mockSetIsPerfectMatch.mockClear();

    // Change query while disabled (simulating @ completion typing)
    //
    // 日本語
    // 無効な状態で query を変更し、@ 補完で入力している状況を再現します。
    rerender({ enabled: false, query: '@src/file.ts' });
    rerender({ enabled: false, query: '@src/file.tsx' });

    // Should not have called shared callbacks during @ completion typing
    //
    // 日本語
    // @ 補完の入力中は、共有コールバックを呼び出していないはずです。
    expect(mockSetSuggestions).not.toHaveBeenCalled();
    expect(mockSetIsLoadingSuggestions).not.toHaveBeenCalled();
    expect(mockSetIsPerfectMatch).not.toHaveBeenCalled();
  });

  // 【補足】completion が返す項目の isDirectory フラグが候補（Suggestion）にそのまま引き継がれることを確認する。
  // ./useCommandCompletion.tsx は、ディレクトリ候補を確定したときだけ末尾に空白を足さず、
  // そのまま配下のパスを続けて入力・補完できるようにしている。
  describe('isDirectory propagation', () => {
    it('should propagate isDirectory from CommandCompletionItem to Suggestion', async () => {
      const mockCompletionFn = vi
        .fn()
        .mockResolvedValue([
          { value: '/tmp/workspace/', isDirectory: true },
          { value: '/tmp/file.txt' },
        ]);

      const slashCommands = [
        createTestCommand({
          name: 'dir',
          description: 'test',
          completion: mockCompletionFn,
        }),
      ];

      const { result } = renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/dir ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(2);
      });

      // First suggestion (directory) should have isDirectory: true
      // 1 つ目の候補（ディレクトリ）は isDirectory: true を持つはず
      expect(result.current.suggestions[0].isDirectory).toBe(true);
      // Second suggestion (file) should NOT have isDirectory flag
      // 2 つ目の候補（ファイル）は isDirectory フラグを持たないはず
      expect(result.current.suggestions[1].isDirectory).toBeFalsy();
    });
  });
});
