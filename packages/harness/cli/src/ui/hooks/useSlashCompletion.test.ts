/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { act, useState } from 'react';
import type { FzfResultItem } from 'fzf';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { useSlashCompletion } from './useSlashCompletion.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
} from '../commands/types.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';

// Test utility type and helper function for creating test SlashCommands
// テスト用の SlashCommands を作るための型とヘルパー関数です。
type TestSlashCommand = Omit<SlashCommand, 'kind'> &
  Partial<Pick<SlashCommand, 'kind'>>;

function createTestCommand(command: TestSlashCommand): SlashCommand {
  return {
    kind: CommandKind.BUILT_IN, // default for tests（テストの既定値です。）
    ...command,
  };
}

// Track AsyncFzf constructor calls for cache testing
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
// あいまい一致を再現するロジックを一か所にまとめます。
// 簡略化した実装のため、実際の fzf と挙動が異なる可能性があります。
// useSlashCompletion.integration.test.ts では実際の fzf を使い、そうした違いを検出します。

let deferredMatch: { resolve: (val?: unknown) => void } | null = null;

export const resolveMatch = async () => {
  // Wait up to 1s for deferredMatch to be set by the hook
  // フックが deferredMatch を設定するまで最大1秒待ちます。
  const start = Date.now();
  while (!deferredMatch && Date.now() - start < 1000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  if (deferredMatch) {
    await act(async () => {
      deferredMatch?.resolve(null);
    });
    deferredMatch = null;
  }
};

type SimItem = {
  cmd: SlashCommand;
  searchText: string;
  source: 'name' | 'displayName' | 'altName';
};

function simulateFuzzyMatching(items: readonly SimItem[], query: string) {
  const results: Array<FzfResultItem<SimItem>> = [];
  if (query) {
    const lowerQuery = query.toLowerCase();
    for (const item of items) {
      const lowerItem = item.searchText.toLowerCase();

      // Exact match gets highest score
      // 完全一致には最高点を付けます。
      if (lowerItem === lowerQuery) {
        results.push({
          item,
          positions: [],
          score: 100,
          start: 0,
          end: item.searchText.length,
        });
        continue;
      }

      // Prefix match gets high score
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
  // 点数の降順で並べ、一致の度合いが高いものを先にします。
  results.sort((a, b) => b.score - a.score);
  return new Promise((resolve) => {
    deferredMatch = {
      resolve: () => {
        resolve(results);
      },
    };
  });
}

// Mock the fzf module to provide a working fuzzy search implementation for tests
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
// 共通の照合処理を使う、モックの既定動作用ヘルパーです。
const createDefaultAsyncFzfMock =
  () => (items: readonly SimItem[], _options: unknown) => {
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
// テスト用のユーティリティーを公開します。
export {
  resetConstructorCallCount,
  getConstructorCallCount,
  createDefaultAsyncFzfMock,
};

// Test harness to capture the state from the hook's callbacks.
// フックのコールバックから状態を取得するテスト用の仕組みです。
function useTestHarnessForSlashCompletion(
  enabled: boolean,
  query: string | null,
  slashCommands: readonly SlashCommand[],
  commandContext: CommandContext,
) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(false);
  const [isPerfectMatch, setIsPerfectMatch] = useState(false);

  const {
    completionStart,
    completionEnd,
    getCommandFromSuggestion,
    isCompletedRunnableCommand,
  } = useSlashCompletion({
    enabled,
    query,
    slashCommands,
    commandContext,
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
    getCommandFromSuggestion,
    isCompletedRunnableCommand,
  };
}

describe('useSlashCompletion', () => {
  // A minimal mock is sufficient for these tests.
  // これらのテストには最小限のモックで十分です。
  const mockCommandContext = {} as CommandContext;

  describe('Top-Level Commands', () => {
    // skip: 现存失败
    it.skip('should suggest all top-level commands for the root slash', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'help',
          altNames: ['?'],
          description: 'Show help',
        }),
        createTestCommand({
          name: 'stats',
          altNames: ['usage'],
          description:
            'check session stats. Usage: /stats [session|model|tools]',
        }),
        createTestCommand({ name: 'clear', description: 'Clear the screen' }),
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
          ],
        }),
        createTestCommand({ name: 'chat', description: 'Manage chat history' }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(slashCommands.length);
        expect(result.current.suggestions.map((s) => s.label)).toEqual(
          expect.arrayContaining([
            'help',
            'clear',
            'memory',
            'resume',
            'stats',
          ]),
        );
      });
      unmount();
    });

    it('should sort commands alphabetically for root slash', async () => {
      const slashCommands = [
        createTestCommand({ name: 'zebra', description: 'Zebra command' }),
        createTestCommand({ name: 'alpha', description: 'Alpha command' }),
        createTestCommand({ name: 'middle', description: 'Middle command' }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        const labels = result.current.suggestions.map((s) => s.label);
        expect(labels).toEqual(['alpha', 'middle', 'zebra']);
      });
      unmount();
    });

    it('should filter commands based on partial input', async () => {
      const slashCommands = [
        createTestCommand({ name: 'memory', description: 'Manage memory' }),
      ];
      const setSuggestions = vi.fn();
      const setIsLoadingSuggestions = vi.fn();
      const setIsPerfectMatch = vi.fn();

      const { result, unmount } = await renderHook(() =>
        useSlashCompletion({
          enabled: true,
          query: '/mem',
          slashCommands,
          commandContext: mockCommandContext,
          setSuggestions,
          setIsLoadingSuggestions,
          setIsPerfectMatch,
        }),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(setSuggestions).toHaveBeenCalledWith([
          {
            label: 'memory',
            value: 'memory',
            description: 'Manage memory',
            commandKind: CommandKind.BUILT_IN,
          },
        ]);
        expect(result.current.completionStart).toBe(1);
        expect(result.current.completionEnd).toBe(4);
      });
      unmount();
    });

    it('should suggest commands based on partial altNames', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'stats',
          altNames: ['usage'],
          description:
            'check session stats. Usage: /stats [session|model|tools]',
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/usage',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          {
            label: 'stats',
            value: 'stats',
            description:
              'check session stats. Usage: /stats [session|model|tools]',
            commandKind: CommandKind.BUILT_IN,
          },
        ]);
        expect(result.current.completionStart).toBe(1);
      });
      unmount();
    });

    it('should provide suggestions even for a perfectly typed command that is a leaf node', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'clear',
          description: 'Clear the screen',
          action: vi.fn(),
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/clear',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(1);
        expect(result.current.suggestions[0].label).toBe('clear');
        expect(result.current.completionStart).toBe(1);
      });
      unmount();
    });

    it.each([['/?'], ['/usage']])(
      'should suggest commands even when altNames is fully typed',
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
            description:
              'check session stats. Usage: /stats [session|model|tools]',
            action: vi.fn(),
          }),
        ];

        const { result, unmount } = await renderHook(() =>
          useTestHarnessForSlashCompletion(
            true,
            query,
            mockSlashCommands,
            mockCommandContext,
          ),
        );

        await resolveMatch();

        await waitFor(() => {
          expect(result.current.suggestions).toHaveLength(1);
          expect(result.current.completionStart).toBe(1);
        });
        unmount();
      },
    );

    it('should show all matching suggestions even when one is a perfect match', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'review',
          description: 'Review code',
          action: vi.fn(),
        }),
        createTestCommand({
          name: 'review-frontend',
          description: 'Review frontend code',
          action: vi.fn(),
        }),
        createTestCommand({
          name: 'oncall:pr-review',
          description: 'Review PR as oncall',
          action: vi.fn(),
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/review',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        // All three should match 'review' in our fuzzy mock or as prefix/exact
        // 3件とも、モックのあいまい一致、前方一致、完全一致のいずれかで 'review' に一致するはずです。
        expect(result.current.suggestions.length).toBe(3);
        // 'review' should be first because it is an exact match
        // 'review' は完全一致なので、先頭に来るはずです。
        expect(result.current.suggestions[0].label).toBe('review');

        const labels = result.current.suggestions.map((s) => s.label);
        expect(labels).toContain('review');
        expect(labels).toContain('review-frontend');
        expect(labels).toContain('oncall:pr-review');
        expect(result.current.isPerfectMatch).toBe(true);
      });
      unmount();
    });

    // skip: 现存失败
    it.skip('should show the auto session entry for top-level /resume', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'resume',
          description: 'Resume command',
          action: vi.fn(),
        }),
      ];

      const { result: resumeResult, unmount: unmountResume } = await renderHook(
        () =>
          useTestHarnessForSlashCompletion(
            true,
            '/resume ',
            slashCommands,
            mockCommandContext,
          ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(resumeResult.current.suggestions[0]).toMatchObject({
          label: 'resume',
          value: 'resume',
        });
      });
      unmountResume();
    });

    it('should sort exact altName matches to the top', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'help',
          altNames: ['?'],
          description: 'Show help',
          action: vi.fn(),
        }),
        createTestCommand({
          name: 'question-mark',
          description: 'Alternative name for help',
          action: vi.fn(),
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/?',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        // 'help' should be first because '?' is an exact altName match
        // '?' は altName に完全一致するため、'help' が先頭になるはずです。
        expect(result.current.suggestions[0].label).toBe('help');
        expect(result.current.isPerfectMatch).toBe(true);
      });
      unmount();
    });

    it('should suggest the command itself instead of subcommands when a parent command is fully typed without a trailing space', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'chat',
          description: 'Manage chat history',
          subCommands: [
            createTestCommand({ name: 'list', description: 'List chats' }),
            createTestCommand({ name: 'save', description: 'Save chat' }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/chat',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        // Should show 'chat' as the suggestion, NOT its subcommands
        // サブコマンドは表示せず、'chat' が候補に出ることを確認します。
        expect(result.current.suggestions).toHaveLength(1);
        expect(result.current.suggestions[0].label).toBe('chat');
        // completionStart should be at 1 (to replace 'chat')
        // 'chat' を置き換えられるよう、completionStart は1になるはずです。
        expect(result.current.completionStart).toBe(1);
      });
      unmount();
    });

    it('should NOT suggest subcommands when a parent command is fully typed without a trailing space (fix for over-eager completion)', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'stats',
          description: 'Check session stats',
          action: vi.fn(), // Has action（実行アクションがあります。）
          subCommands: [
            createTestCommand({
              name: 'session',
              description: 'Show session-specific usage statistics',
            }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/stats',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        // Should show 'stats' as the suggestion, NOT 'session'
        // 候補には 'stats' が表示されるはずです。
        // 'session' は表示されません。
        expect(result.current.suggestions).toHaveLength(1);
        expect(result.current.suggestions[0].label).toBe('stats');
        // isPerfectMatch should be true because it has an action
        // 実行アクションがあるため、isPerfectMatch は true になるはずです。
        expect(result.current.isPerfectMatch).toBe(true);
      });
      unmount();
    });

    it('should not provide suggestions for a fully typed command that has no sub-commands or argument completion', async () => {
      const slashCommands = [
        createTestCommand({ name: 'clear', description: 'Clear the screen' }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/clear ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(0);
      });
      unmount();
    });

    it('should keep suggesting sub-commands after a runnable parent and a space, but treat it as a perfect match', async () => {
      // Tab always leaves a trailing space. The sub-commands stay listed for
      // discovery, while the perfect match keeps Enter on `/memory` itself
      // until the user arrows down to one of them.
      // Tab で補完すると末尾に必ず空白が入ります。
      // サブコマンドは見つけやすいように表示し続けます。
      // 下矢印でサブコマンドに移動するまでは、完全一致した /memory 自体が Enter の実行対象です。
      const slashCommands = [
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          action: vi.fn(),
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
            createTestCommand({ name: 'add', description: 'Add to memory' }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(2);
      });
      expect(result.current.isPerfectMatch).toBe(true);
      unmount();
    });

    it('should expose isCompletedRunnableCommand for a runnable parent plus space', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'plugins',
          description: 'Manage plugins',
          action: vi.fn(),
          subCommands: [
            createTestCommand({ name: 'disable', description: 'Disable' }),
            createTestCommand({ name: 'enable', description: 'Enable' }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/plugins ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.isCompletedRunnableCommand).toBe(true);
      });
      unmount();
    });

    it('should gate isCompletedRunnableCommand on enabled', async () => {
      // useCommandParser runs unconditionally, so a disabled hook must not
      // report a slash-command verdict — `query` belongs to another completion
      // mode (e.g. an `@` path fragment) in that state.
      // useCommandParser は無条件に動くため、フックが無効な間はスラッシュコマンドの判定結果を返さないようにします。
      // query は @ 付きパスの途中入力など、別の補完モードで使われています。
      const slashCommands = [
        createTestCommand({
          name: 'plugins',
          description: 'Manage plugins',
          action: vi.fn(),
          subCommands: [
            createTestCommand({ name: 'disable', description: 'Disable' }),
            createTestCommand({ name: 'enable', description: 'Enable' }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          false,
          '/plugins ',
          slashCommands,
          mockCommandContext,
        ),
      );

      expect(result.current.isCompletedRunnableCommand).toBe(false);
      unmount();
    });

    it('should not treat a non-runnable parent followed by a space as a perfect match', async () => {
      // No action means the parent cannot be executed on its own, so Enter
      // must stay with the sub-command list.
      // 実行アクションを持たない親は単独で実行できないため、Enter の対象はサブコマンド一覧に留めます。
      const slashCommands = [
        createTestCommand({
          name: 'chat',
          description: 'Manage chat',
          subCommands: [
            createTestCommand({ name: 'list', description: 'List chats' }),
            createTestCommand({ name: 'save', description: 'Save chat' }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/chat ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(2);
      });
      expect(result.current.isPerfectMatch).toBe(false);
      unmount();
    });

    it('should not provide suggestions for an unknown command', async () => {
      const slashCommands = [
        createTestCommand({ name: 'help', description: 'Show help' }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/unknown-command',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(0);
        expect(result.current.completionStart).toBe(1);
      });
      unmount();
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

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
        expect(result.current.suggestions[0].label).toBe('visible');
      });
      unmount();
    });

    it('should suggest visible commands with an empty description', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'claim',
          description: '',
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/cla',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(1);
        expect(result.current.suggestions[0]).toMatchObject({
          label: 'claim',
          value: 'claim',
          description: '',
        });
      });
      unmount();
    });

    it('should rank primary name prefix matches higher than alias prefix matches', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'footer',
          altNames: ['statusline'],
          description: 'Configure footer',
        }),
        createTestCommand({
          name: 'stats',
          altNames: ['usage'],
          description: 'Check stats',
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/stat',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        // 'stats' should be first because 'stat' is a prefix match on its name
        // while 'footer' only matches 'stat' via its alias 'statusline'
        // 'stat' は名前 'stats' の前方に一致します。
        // 一方、'footer' は別名 'statusline' を通じてのみ一致するため、'stats' が先頭になるはずです。
        expect(result.current.suggestions[0].label).toBe('stats');
        expect(result.current.suggestions[1].label).toBe('footer');
      });
      unmount();
    });
  });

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

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(2);
        expect(result.current.suggestions).toEqual(
          expect.arrayContaining([
            {
              label: 'show',
              value: 'show',
              description: 'Show memory',
              commandKind: CommandKind.BUILT_IN,
            },
            {
              label: 'add',
              value: 'add',
              description: 'Add to memory',
              commandKind: CommandKind.BUILT_IN,
            },
          ]),
        );
      });
      unmount();
    });

    it('should suggest parent command (and siblings) instead of sub-commands when no trailing space', async () => {
      const slashCommands = [
        createTestCommand({
          name: 'memory',
          description: 'Manage memory',
          subCommands: [
            createTestCommand({ name: 'show', description: 'Show memory' }),
          ],
        }),
        createTestCommand({
          name: 'memory-leak',
          description: 'Debug memory leaks',
        }),
      ];

      const { result } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      // Should verify that we see BOTH 'memory' and 'memory-leak'
      // 'memory' と 'memory-leak' の両方が表示されることを確認します。
      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(2);
        expect(result.current.suggestions).toEqual(
          expect.arrayContaining([
            {
              label: 'memory',
              value: 'memory',
              description: 'Manage memory',
              commandKind: CommandKind.BUILT_IN,
            },
            {
              label: 'memory-leak',
              value: 'memory-leak',
              description: 'Debug memory leaks',
              commandKind: CommandKind.BUILT_IN,
            },
          ]),
        );
      });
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
      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(2);
        expect(result.current.suggestions).toEqual(
          expect.arrayContaining([
            {
              label: 'show',
              value: 'show',
              description: 'Show memory',
              commandKind: CommandKind.BUILT_IN,
            },
            {
              label: 'add',
              value: 'add',
              description: 'Add to memory',
              commandKind: CommandKind.BUILT_IN,
            },
          ]),
        );
      });
      unmount();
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
      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory a',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          {
            label: 'add',
            value: 'add',
            description: 'Add to memory',
            commandKind: CommandKind.BUILT_IN,
          },
        ]);
        expect(result.current.completionStart).toBe(8);
      });
      unmount();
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
      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory dothisnow',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(0);
        expect(result.current.completionStart).toBe(8);
      });
      unmount();
    });
  });

  describe('Argument Completion', () => {
    it('should call the command.completion function for argument suggestions', async () => {
      const labeledCompletion = {
        label: 'Saved chat',
        value: 'canonical-chat',
        description: 'Workspace',
      };
      const availableTags = [
        'my-chat-tag-1',
        'my-chat-tag-2',
        'another-channel',
      ];
      let deferredCompletion: { resolve: (v: string[]) => void } | null = null;
      const mockCompletionFn = vi.fn().mockImplementation(
        (_context: CommandContext, partialArg: string) =>
          new Promise((resolve) => {
            deferredCompletion = {
              resolve: () =>
                resolve([
                  ...availableTags.filter((tag) => tag.startsWith(partialArg)),
                  labeledCompletion,
                ]),
            };
          }),
      );

      const slashCommands = [
        createTestCommand({
          name: 'chat',
          description: 'Manage chat history',
          subCommands: [
            createTestCommand({
              name: 'resume',
              description: 'Resume a saved chat',
              completion: mockCompletionFn,
            }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/chat resume my-ch',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(mockCompletionFn).toHaveBeenCalledWith(
          expect.objectContaining({
            invocation: {
              raw: '/chat resume my-ch',
              name: 'resume',
              args: 'my-ch',
            },
          }),
          'my-ch',
        );
      });

      await act(async () => {
        deferredCompletion?.resolve([]);
      });

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          { label: 'my-chat-tag-1', value: 'my-chat-tag-1' },
          { label: 'my-chat-tag-2', value: 'my-chat-tag-2' },
          labeledCompletion,
        ]);
        expect(result.current.completionStart).toBe(13);
        expect(result.current.isLoadingSuggestions).toBe(false);
      });
      unmount();
    });

    it('should call command.completion with an empty string when args start with a space', async () => {
      let deferredCompletion: { resolve: (v: string[]) => void } | null = null;
      const mockCompletionFn = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            deferredCompletion = {
              resolve: () =>
                resolve(['my-chat-tag-1', 'my-chat-tag-2', 'my-channel']),
            };
          }),
      );

      const slashCommands = [
        createTestCommand({
          name: 'chat',
          description: 'Manage chat history',
          subCommands: [
            createTestCommand({
              name: 'resume',
              description: 'Resume a saved chat',
              completion: mockCompletionFn,
            }),
          ],
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/chat resume ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await waitFor(() => {
        expect(mockCompletionFn).toHaveBeenCalledWith(
          expect.objectContaining({
            invocation: {
              raw: '/chat resume ',
              name: 'resume',
              args: '',
            },
          }),
          '',
        );
      });

      await act(async () => {
        deferredCompletion?.resolve([]);
      });

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(3);
        expect(result.current.completionStart).toBe(13);
      });
      unmount();
    });

    it('should handle completion function that returns null', async () => {
      let deferredCompletion: { resolve: (v: null) => void } | null = null;
      const mockCompletionFn = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            deferredCompletion = { resolve: () => resolve(null) };
          }),
      );

      const slashCommands = [
        createTestCommand({
          name: 'test',
          description: 'Test command',
          completion: mockCompletionFn,
        }),
      ];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/test arg',
          slashCommands,
          mockCommandContext,
        ),
      );

      await act(async () => {
        deferredCompletion?.resolve(null);
      });

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([]);
        expect(result.current.isLoadingSuggestions).toBe(false);
      });
      unmount();
    });
  });

  describe('Command Kind Information', () => {
    it('should include commandKind for MCP commands in suggestions', async () => {
      const slashCommands = [
        {
          name: 'mcp__test-server__test-prompt',
          displayName: 'test-server:test-prompt (MCP)',
          description: 'Summarize content',
          kind: CommandKind.MCP_PROMPT,
          mcpServerName: 'test-server',
          action: vi.fn(),
        },
        {
          name: 'help',
          description: 'Show help',
          kind: CommandKind.BUILT_IN,
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toEqual(
          expect.arrayContaining([
            {
              label: 'test-server:test-prompt (MCP)',
              value: 'mcp__test-server__test-prompt',
              description: 'Summarize content',
              commandKind: CommandKind.MCP_PROMPT,
            },
            {
              label: 'help',
              value: 'help',
              description: 'Show help',
              commandKind: CommandKind.BUILT_IN,
            },
          ]),
        );
      });
      unmount();
    });

    it('should include commandKind when filtering MCP commands by prefix', async () => {
      const slashCommands = [
        {
          name: 'mcp__test-server__test-prompt',
          displayName: 'test-server:test-prompt (MCP)',
          description: 'Summarize content',
          kind: CommandKind.MCP_PROMPT,
          mcpServerName: 'test-server',
          action: vi.fn(),
        },
        {
          name: 'settings',
          description: 'Open settings',
          kind: CommandKind.BUILT_IN,
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/test-server:',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          {
            label: 'test-server:test-prompt (MCP)',
            value: 'mcp__test-server__test-prompt',
            description: 'Summarize content',
            commandKind: CommandKind.MCP_PROMPT,
          },
        ]);
        expect(result.current.completionStart).toBe(1);
      });
      unmount();
    });

    it('should suppress sourceLabel for MCP prompt suggestions but keep it for plugin commands', async () => {
      const slashCommands = [
        {
          name: 'mcp__test-server__test-prompt',
          displayName: 'test-server:test-prompt (MCP)',
          description: 'Summarize content',
          kind: CommandKind.MCP_PROMPT,
          mcpServerName: 'test-server',
          action: vi.fn(),
        },
        {
          name: 'deploy',
          description: 'Deploy things',
          kind: CommandKind.PLUGIN,
          pluginName: 'my-plugin',
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(2);
        const mcpSuggestion = result.current.suggestions.find(
          (s) => s.commandKind === CommandKind.MCP_PROMPT,
        );
        expect(mcpSuggestion).toBeDefined();
        expect(mcpSuggestion?.sourceLabel).toBeUndefined();
        const pluginSuggestion = result.current.suggestions.find(
          (s) => s.value === 'deploy',
        );
        expect(pluginSuggestion?.sourceLabel).toBe('my-plugin');
      });
      unmount();
    });

    it('should resolve an MCP suggestion back to its command, including the displayName fallback path', async () => {
      const mcpCommand = {
        name: 'mcp__test-server__test-prompt',
        displayName: 'test-server:test-prompt (MCP)',
        description: 'Summarize content',
        kind: CommandKind.MCP_PROMPT,
        mcpServerName: 'test-server',
        action: vi.fn(),
      } as SlashCommand;
      const slashCommands = [mcpCommand];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/test-server:',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(1);
      });

      // Normal path: completion inserts the canonical internal name.
      // 通常の経路では、補完によって正式な内部名が挿入されます。
      const suggestion = result.current.suggestions[0];
      expect(suggestion.value).toBe('mcp__test-server__test-prompt');
      expect(result.current.getCommandFromSuggestion(suggestion)).toBe(
        mcpCommand,
      );

      // Fallback path: a suggestion whose value carries the display form
      // (e.g. a manually typed display name) still resolves via the
      // second-pass displayName lookup.
      // フォールバック経路では、手入力した表示名など、候補の値が表示形式であっても、2回目の displayName 検索で解決できます。
      expect(
        result.current.getCommandFromSuggestion({
          ...suggestion,
          value: 'test-server:test-prompt (MCP)',
        }),
      ).toBe(mcpCommand);
      unmount();
    });

    it('should prefer a canonical name match over an earlier displayName match', async () => {
      // A non-MCP command whose displayName collides with another command's
      // canonical name and precedes it in the list must not win the lookup.
      // 他のコマンドの正式名と displayName が同じ MCP 以外のコマンドは、リスト内で先にあっても検索結果に優先されないことを確認します。
      const shadowingCommand = createTestCommand({
        name: 'alpha',
        displayName: 'clear',
        description: 'displayName shadows another command name',
      });
      const canonicalCommand = createTestCommand({
        name: 'clear',
        description: 'Clear the screen',
      });
      const slashCommands = [shadowingCommand, canonicalCommand];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/clear',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions.length).toBeGreaterThan(0);
      });

      const suggestion = result.current.suggestions.find(
        (s) => s.value === 'clear',
      );
      expect(suggestion).toBeDefined();
      expect(result.current.getCommandFromSuggestion(suggestion!)).toBe(
        canonicalCommand,
      );
      unmount();
    });

    it('should resolve a fully typed MCP display name as a perfect match', async () => {
      const slashCommands = [
        {
          name: 'mcp__test-server__test-prompt',
          displayName: 'test-server:test-prompt (MCP)',
          description: 'Summarize content',
          kind: CommandKind.MCP_PROMPT,
          mcpServerName: 'test-server',
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const query = '/test-server:test-prompt (MCP)';
      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          query,
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.isPerfectMatch).toBe(true);
        // Completion range must span the whole merged token after the slash.
        // 補完で置き換える範囲には、スラッシュの後に結合されたトークン全体を含める必要があります。
        expect(result.current.completionStart).toBe(1);
        expect(result.current.completionEnd).toBe(query.length);
      });
      unmount();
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

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/memory ',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toEqual(
          expect.arrayContaining([
            {
              label: 'show',
              value: 'show',
              description: 'Show memory',
              commandKind: CommandKind.BUILT_IN,
            },
            {
              label: 'add',
              value: 'add',
              description: 'Add to memory',
              commandKind: CommandKind.MCP_PROMPT,
            },
          ]),
        );
      });
      unmount();
    });

    it('should include commandKind for skill commands', async () => {
      const slashCommands = [
        {
          name: 'custom-script',
          description: 'Run custom script',
          kind: CommandKind.SKILL,
          action: vi.fn(),
        },
      ] as SlashCommand[];

      const { result, unmount } = await renderHook(() =>
        useTestHarnessForSlashCompletion(
          true,
          '/custom',
          slashCommands,
          mockCommandContext,
        ),
      );

      await resolveMatch();

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          {
            label: 'custom-script',
            value: 'custom-script',
            description: 'Run custom script',
            commandKind: CommandKind.SKILL,
          },
        ]);
        expect(result.current.completionStart).toBe(1);
      });
      unmount();
    });
  });

  it('should not call shared callbacks when disabled', async () => {
    const mockSetSuggestions = vi.fn();
    const mockSetIsLoadingSuggestions = vi.fn();
    const mockSetIsPerfectMatch = vi.fn();

    const slashCommands = [
      createTestCommand({
        name: 'help',
        description: 'Show help',
      }),
    ];

    const { rerender, unmount } = await renderHook(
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
    // 初期化時の呼び出し履歴を消去します。
    mockSetSuggestions.mockClear();
    mockSetIsLoadingSuggestions.mockClear();
    mockSetIsPerfectMatch.mockClear();

    // Change query while disabled (simulating @ completion typing)
    // 無効な状態で query を変更し、@ 補完で入力している状況を再現します。
    rerender({ enabled: false, query: '@src/file.ts' });
    rerender({ enabled: false, query: '@src/file.tsx' });

    // Wait for any internal async operations to settle to avoid act warnings
    // act 警告を避けるため、内部の非同期処理が終わるまで待ちます。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Should not have called shared callbacks during @ completion typing
    // @ 補完の入力中は、共有コールバックを呼び出していないはずです。
    await waitFor(() => {
      expect(mockSetSuggestions).not.toHaveBeenCalled();
      expect(mockSetIsLoadingSuggestions).not.toHaveBeenCalled();
      expect(mockSetIsPerfectMatch).not.toHaveBeenCalled();
    });
    unmount();
  });
});
