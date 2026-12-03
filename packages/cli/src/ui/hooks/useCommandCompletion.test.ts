/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useCommandCompletion } from './useCommandCompletion.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import { useEffect } from 'react';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import type { UseAtCompletionProps } from './useAtCompletion.js';
import { useAtCompletion } from './useAtCompletion.js';
import type { UseSlashCompletionProps } from './useSlashCompletion.js';
import { useSlashCompletion } from './useSlashCompletion.js';

// 【補足】このファイルの役割: 入力欄の補完を統括するフック useCommandCompletion
// （./useCommandCompletion.tsx、呼び出し元は components/InputPrompt.tsx）の単体テスト。
// useCommandCompletion はカーソル位置の文字列から「いまどの補完モードか」を判定し、
//   - `@パス` → ファイル補完（子フック useAtCompletion）
//   - `/コマンド` → スラッシュコマンド補完（子フック useSlashCompletion）
// に処理を振り分ける。さらに候補の選択移動（↑↓）、確定時のテキスト置換（handleAutocomplete）、
// 引数ヒントのゴーストテキスト（入力欄に薄く表示される補助文字列）も担当する。
// 【補足】テスト方針: 2 つの子フックは vi.mock で差し替え、「どんな引数（enabled / pattern / query /
// slashCommands）で呼ばれたか」と「候補を流し込んだ後の振る舞い」を検証する。
// TextBuffer は本物（useTextBuffer）を使い、実際のテキスト置換結果を確認する。

vi.mock('./useAtCompletion', () => ({
  useAtCompletion: vi.fn(),
}));

vi.mock('./useSlashCompletion', () => ({
  useSlashCompletion: vi.fn(() => ({
    completionStart: 0,
    completionEnd: 0,
    isPerfectMatch: false,
  })),
}));

// Helper to set up mocks in a consistent way for both child hooks
//
// 日本語
// 両方の子フックに対し、同じ方法でモックを設定する補助関数です。
const setupMocks = ({
  atSuggestions = [],
  slashSuggestions = [],
  isLoading = false,
  isPerfectMatch = false,
  slashCompletionRange = {
    completionStart: 0,
    completionEnd: 0,
    isPerfectMatch,
  },
}: {
  atSuggestions?: Suggestion[];
  slashSuggestions?: Suggestion[];
  isLoading?: boolean;
  isPerfectMatch?: boolean;
  slashCompletionRange?: {
    completionStart: number;
    completionEnd: number;
    isPerfectMatch?: boolean;
  };
}) => {
  // Mock for @-completions
  // （@ ファイル補完のモック: enabled のときだけ、指定した候補とローディング状態を親に設定する）
  (useAtCompletion as vi.Mock).mockImplementation(
    ({
      enabled,
      setSuggestions,
      setIsLoadingSuggestions,
    }: UseAtCompletionProps) => {
      useEffect(() => {
        if (enabled) {
          setIsLoadingSuggestions(isLoading);
          setSuggestions(atSuggestions);
        }
      }, [enabled, setSuggestions, setIsLoadingSuggestions]);
    },
  );

  // Mock for /-completions
  // （/ コマンド補完のモック: 候補の設定に加え、置換範囲（completionStart/End）と完全一致フラグを返す）
  (useSlashCompletion as vi.Mock).mockImplementation(
    ({
      enabled,
      setSuggestions,
      setIsLoadingSuggestions,
      setIsPerfectMatch,
    }: UseSlashCompletionProps) => {
      useEffect(() => {
        if (enabled) {
          setIsLoadingSuggestions(isLoading);
          setSuggestions(slashSuggestions);
          setIsPerfectMatch(isPerfectMatch);
        }
      }, [enabled, setSuggestions, setIsLoadingSuggestions, setIsPerfectMatch]);
      // The hook returns a range, which we can mock simply
      //
      // 日本語
      // フックは範囲を返すので、単純なモックで表せます。
      return {
        ...slashCompletionRange,
        isPerfectMatch: slashCompletionRange.isPerfectMatch ?? isPerfectMatch,
      };
    },
  );
};

describe('useCommandCompletion', () => {
  const mockCommandContext = {} as CommandContext;
  const mockConfig = {} as Config;
  const testRootDir = '/';

  // Helper to create real TextBuffer objects within renderHook
  //
  // 日本語
  // renderHook 内で実物の TextBuffer を作る補助関数です。
  function useTextBufferForTest(text: string, cursorOffset?: number) {
    return useTextBuffer({
      initialText: text,
      initialCursorOffset: cursorOffset ?? text.length,
      viewport: { width: 80, height: 20 },
      isValidPath: () => false,
      onChange: () => {},
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset to default mocks before each test
    //
    // 日本語
    // 各テストの前にモックを既定の状態へ戻します。
    setupMocks({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】基本動作: 初期状態、リセット、@ 補完の起動条件（直前が空白か、エスケープされた空白、
  // メールアドレスのような文字列の除外、複数 @ のうちカーソル位置のものを選ぶ）、選択移動を検証する。
  describe('Core Hook Behavior', () => {
    describe('State Management', () => {
      it('should initialize with default state', () => {
        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(''),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        expect(result.current.suggestions).toEqual([]);
        expect(result.current.activeSuggestionIndex).toBe(-1);
        expect(result.current.visibleStartIndex).toBe(0);
        expect(result.current.showSuggestions).toBe(false);
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      // 【補足】子フックが返した最新の完全一致フラグ（isPerfectMatch: true）を、state への反映
      // （再描画）を待たずに使うこと。待つと Enter 押下時に 1 テンポ遅れた判定になる。
      it('uses the current slash perfect match before published state catches up', () => {
        setupMocks({
          isPerfectMatch: false,
          slashCompletionRange: {
            completionStart: 1,
            completionEnd: 5,
            isPerfectMatch: true,
          },
        });

        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/quit'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        expect(result.current.isPerfectMatch).toBe(true);
      });

      // 【補足】テキストが補完対象外（IDLE モード）に変わったら候補表示を閉じること。
      it('should reset state when completion mode becomes IDLE', async () => {
        setupMocks({
          atSuggestions: [{ label: 'src/file.txt', value: 'src/file.txt' }],
        });

        const { result } = renderHook(() => {
          const textBuffer = useTextBufferForTest('@file');
          const completion = useCommandCompletion(
            textBuffer,
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          );
          return { completion, textBuffer };
        });

        await waitFor(() => {
          expect(result.current.completion.suggestions).toHaveLength(1);
        });

        expect(result.current.completion.showSuggestions).toBe(true);

        act(() => {
          result.current.textBuffer.replaceRangeByOffset(
            0,
            5,
            'just some text',
          );
        });

        await waitFor(() => {
          expect(result.current.completion.showSuggestions).toBe(false);
        });
      });

      it('should reset all state to default values', () => {
        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('@files'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        act(() => {
          result.current.setActiveSuggestionIndex(5);
          result.current.setShowSuggestions(true);
        });

        act(() => {
          result.current.resetCompletionState();
        });

        expect(result.current.activeSuggestionIndex).toBe(-1);
        expect(result.current.visibleStartIndex).toBe(0);
        expect(result.current.showSuggestions).toBe(false);
      });

      // 【補足】`\ ` でエスケープされた空白はパスの一部として扱い、そこで @ の範囲を切らないこと。
      it('should call useAtCompletion with the correct query for an escaped space', async () => {
        const text = '@src/a\\ file.txt';
        renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(text),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(useAtCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({
              enabled: true,
              pattern: 'src/a\\ file.txt',
            }),
          );
        });
      });

      // 【補足】以下 2 件: `user@host` や メールアドレスのように @ の直前が空白でない場合は
      // ファイル補完を起動しない（誤ってポップアップが出るのを防ぐ）。
      it('should not trigger AT completion when @ is not preceded by whitespace', async () => {
        const text = 'cici@192.168.0.160';
        renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(text),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(useAtCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({
              enabled: false,
            }),
          );
        });
      });

      it('should not trigger AT completion for email-like patterns', async () => {
        const text = 'user@example.com';
        renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(text),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(useAtCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({
              enabled: false,
            }),
          );
        });
      });

      it('should correctly identify the completion context with multiple @ symbols', async () => {
        const text = '@file1 @file2';
        const cursorOffset = 3; // @fi|le1 @file2 （| がカーソル位置。カーソルのある @file1 が補完対象になる）

        renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(text, cursorOffset),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(useAtCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({
              enabled: true,
              pattern: 'file1',
            }),
          );
        });
      });
    });

    // 【補足】↑↓ による候補の選択移動。候補が無ければ何もせず、端では反対側へ折り返す。
    describe('Navigation', () => {
      const mockSuggestions = [
        { label: 'cmd1', value: 'cmd1' },
        { label: 'cmd2', value: 'cmd2' },
        { label: 'cmd3', value: 'cmd3' },
        { label: 'cmd4', value: 'cmd4' },
        { label: 'cmd5', value: 'cmd5' },
      ];

      beforeEach(() => {
        setupMocks({ slashSuggestions: mockSuggestions });
      });

      it('should handle navigateUp with no suggestions', () => {
        setupMocks({ slashSuggestions: [] });

        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        act(() => {
          result.current.navigateUp();
        });

        expect(result.current.activeSuggestionIndex).toBe(-1);
      });

      it('should handle navigateDown with no suggestions', () => {
        setupMocks({ slashSuggestions: [] });
        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        act(() => {
          result.current.navigateDown();
        });

        expect(result.current.activeSuggestionIndex).toBe(-1);
      });

      it('should navigate up through suggestions with wrap-around', async () => {
        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(result.current.suggestions.length).toBe(5);
        });

        expect(result.current.activeSuggestionIndex).toBe(0);

        act(() => {
          result.current.navigateUp();
        });

        expect(result.current.activeSuggestionIndex).toBe(4);
      });

      it('should navigate down through suggestions with wrap-around', async () => {
        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(result.current.suggestions.length).toBe(5);
        });

        act(() => {
          result.current.setActiveSuggestionIndex(4);
        });
        expect(result.current.activeSuggestionIndex).toBe(4);

        act(() => {
          result.current.navigateDown();
        });

        expect(result.current.activeSuggestionIndex).toBe(0);
      });

      it('should handle navigation with multiple suggestions', async () => {
        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(result.current.suggestions.length).toBe(5);
        });

        expect(result.current.activeSuggestionIndex).toBe(0);

        act(() => result.current.navigateDown());
        expect(result.current.activeSuggestionIndex).toBe(1);

        act(() => result.current.navigateDown());
        expect(result.current.activeSuggestionIndex).toBe(2);

        act(() => result.current.navigateUp());
        expect(result.current.activeSuggestionIndex).toBe(1);

        act(() => result.current.navigateUp());
        expect(result.current.activeSuggestionIndex).toBe(0);

        act(() => result.current.navigateUp());
        expect(result.current.activeSuggestionIndex).toBe(4);
      });

      it('should automatically select the first item when suggestions are available', async () => {
        setupMocks({ slashSuggestions: mockSuggestions });

        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest('/'),
            testRootDir,
            [],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(result.current.suggestions.length).toBe(
            mockSuggestions.length,
          );
          expect(result.current.activeSuggestionIndex).toBe(0);
        });
      });
    });
  });

  // 【補足】補完モードの判定と、子フックへ渡す引数のテスト。特に「入力の途中に出てくる /コマンド
  // （mid-input）」の扱いが細かい: 文の途中の `/xxx` ではモデルが呼び出せる（modelInvocable）
  // コマンド（主にスキル）だけを候補にし、行頭の `/xxx` では全コマンドを候補にする。
  describe('Completion mode detection', () => {
    // 【補足】日本語・中国語・絵文字・サロゲートペア（𠮷 など 2 つの UTF-16 単位で表される文字）を
    // 含んでも、@ 以降のパス全体が正しく切り出されること。カーソル位置は Array.from(text).length
    // （コードポイント数）で指定している。JS の string.length は UTF-16 単位なので絵文字で数がずれる。
    it.each([
      ['hello @README.md', 'README.md'],
      ['中文 @文件.ts', '文件.ts'],
      ['😀 @README.md', 'README.md'],
      ['@😀file.ts', '😀file.ts'],
      ['😀😀 @src/𠮷file.ts', 'src/𠮷file.ts'],
      ['😀 @src/😀file.ts', 'src/😀file.ts'],
    ])('uses the complete file query from %s', (text, pattern) => {
      renderHook(() =>
        useCommandCompletion(
          useTextBufferForTest(text, Array.from(text).length),
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        ),
      );

      expect(useAtCompletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabled: true, pattern }),
      );
    });

    // 【補足】カーソルが絵文字入りパスの途中にあっても、置換範囲をコードポイント単位で正しく計算し、
    // パス全体（src/😀file.ts）だけを候補で置き換え、後ろの " tail" は残すこと。
    it('keeps code-point replacement bounds with the cursor inside a Unicode path', async () => {
      setupMocks({
        atSuggestions: [{ label: '😀done.ts', value: '😀done.ts' }],
      });
      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('😀 @src/😀file.ts tail', 7);
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      expect(useAtCompletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabled: true, pattern: 'src/😀file.ts' }),
      );
      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('😀 @😀done.ts tail');
    });

    // 【補足】スラッシュコマンドの引数部分で @ を打ったら、ファイル補完に切り替わること（Issue #2518）。
    it('should switch to AT mode when typing @ after a slash command (#2518)', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/file.txt', value: 'src/file.txt' }],
      });

      const text = '/qc:create-issue @file';
      renderHook(() =>
        useCommandCompletion(
          useTextBufferForTest(text),
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        ),
      );

      await waitFor(() => {
        expect(useAtCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            pattern: 'file',
          }),
        );
      });
    });

    it('should remain in SLASH mode when no @ is typed after slash command', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'help', value: 'help' }],
      });

      const text = '/help';
      renderHook(() =>
        useCommandCompletion(
          useTextBufferForTest(text),
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        ),
      );

      await waitFor(() => {
        expect(useSlashCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            query: '/help',
          }),
        );
      });
    });

    // 【補足】文の途中の "/store" では、modelInvocable なスキル（SKILL）とファイルコマンド（FILE）だけが
    // 候補の母集合になり、ユーザー専用の組み込みコマンド（/clear など）は除外されること。
    it('should use slash completion for mid-input model-invocable commands', async () => {
      const skillCommand: SlashCommand = {
        name: 'front-end-store-rules',
        description: 'Store rules',
        kind: CommandKind.SKILL,
        modelInvocable: true,
      };
      const builtInCommand: SlashCommand = {
        name: 'clear',
        description: 'Clear conversation',
        kind: CommandKind.BUILT_IN,
        modelInvocable: false,
      };
      const fileCommand: SlashCommand = {
        name: 'store-notes',
        description: 'Store notes',
        kind: CommandKind.FILE,
        modelInvocable: true,
      };

      setupMocks({
        slashSuggestions: [
          { label: 'front-end-store-rules', value: 'front-end-store-rules' },
        ],
      });

      const { result } = renderHook(() =>
        useCommandCompletion(
          useTextBufferForTest('please /store'),
          testRootDir,
          [skillCommand, builtInCommand, fileCommand],
          mockCommandContext,
          false,
          mockConfig,
        ),
      );

      await waitFor(() => {
        expect(result.current.showSuggestions).toBe(true);
      });

      expect(useSlashCompletion).toHaveBeenLastCalledWith(
        expect.objectContaining({
          enabled: true,
          query: '/store',
          slashCommands: [skillCommand, fileCommand],
        }),
      );
    });

    it.each([
      {
        input: '/review /sto',
        expected: '/review /front-end-store-rules ',
      },
      {
        input: '/review\n/sto',
        expected: '/review\n/front-end-store-rules ',
      },
    ])(
      // 【補足】"/review /sto" のように行頭のスキルの後ろにもう 1 つスキルを重ねる（stacked）場合。
      // 候補の母集合はスキルだけ（FILE コマンドは除く。modelInvocable: false のスキルも含む）になり、
      // 確定するとカーソル位置のトークンだけが置換されて末尾に空白が付くこと。
      // 【補足】$input は it.each にオブジェクトを渡したときのプレースホルダ。
      'should complete a repeated skill in $input',
      async ({ input, expected }) => {
        const firstSkill: SlashCommand = {
          name: 'review',
          description: 'Review changes',
          kind: CommandKind.SKILL,
          modelInvocable: true,
        };
        const secondSkill: SlashCommand = {
          name: 'front-end-store-rules',
          description: 'Store rules',
          kind: CommandKind.SKILL,
          modelInvocable: true,
        };
        const userOnlySkill: SlashCommand = {
          name: 'store-locally',
          description: 'Store locally',
          kind: CommandKind.SKILL,
          modelInvocable: false,
        };
        const fileCommand: SlashCommand = {
          name: 'store-notes',
          description: 'Store notes',
          kind: CommandKind.FILE,
          modelInvocable: true,
        };

        setupMocks({
          slashSuggestions: [
            { label: 'front-end-store-rules', value: 'front-end-store-rules' },
          ],
          slashCompletionRange: { completionStart: 1, completionEnd: 4 },
        });

        const { result } = renderHook(() => {
          const textBuffer = useTextBufferForTest(input);
          const completion = useCommandCompletion(
            textBuffer,
            testRootDir,
            [firstSkill, secondSkill, userOnlySkill, fileCommand],
            mockCommandContext,
            false,
            mockConfig,
          );
          return { ...completion, textBuffer };
        });

        await waitFor(() => {
          expect(result.current.showSuggestions).toBe(true);
        });

        expect(useSlashCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            query: '/sto',
            slashCommands: [firstSkill, secondSkill, userOnlySkill],
          }),
        );

        act(() => {
          result.current.handleAutocomplete(0);
        });

        expect(result.current.textBuffer.text).toBe(expected);
      },
    );

    // 【補足】重ねたスキルの候補から、hidden（非表示）や userInvocable: false（ユーザーが直接呼べない）の
    // スキルは除外されること。
    it('should exclude hidden and non-user-invocable skills from stacked skill completion candidates', async () => {
      const firstSkill: SlashCommand = {
        name: 'review',
        description: 'Review changes',
        kind: CommandKind.SKILL,
        modelInvocable: true,
      };
      const visibleSkill: SlashCommand = {
        name: 'store-locally',
        description: 'Store locally',
        kind: CommandKind.SKILL,
        modelInvocable: false,
      };
      const hiddenSkill: SlashCommand = {
        name: 'store-secret',
        description: 'Hidden store skill',
        kind: CommandKind.SKILL,
        modelInvocable: false,
        hidden: true,
      };
      const nonUserInvocableSkill: SlashCommand = {
        name: 'store-internal',
        description: 'Internal store skill',
        kind: CommandKind.SKILL,
        modelInvocable: false,
        userInvocable: false,
      };
      const fileCommand: SlashCommand = {
        name: 'store-notes',
        description: 'Store notes',
        kind: CommandKind.FILE,
        modelInvocable: true,
      };

      renderHook(() =>
        useCommandCompletion(
          useTextBufferForTest('/review /sto'),
          testRootDir,
          [
            firstSkill,
            visibleSkill,
            hiddenSkill,
            nonUserInvocableSkill,
            fileCommand,
          ],
          mockCommandContext,
          false,
          mockConfig,
        ),
      );

      await waitFor(() => {
        expect(useSlashCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            query: '/sto',
            slashCommands: [firstSkill, visibleSkill],
          }),
        );
      });
    });

    it.each(['/stats /sto', '/unknown /sto', '/unknown\n/sto'])(
      // 【補足】行頭がスキルではない（/stats は組み込みコマンド、/unknown は存在しない）場合は、
      // 2 つ目の "/sto" を重ねたスキルとして扱わない。1 行ならテキスト全体を通常の行頭補完に回し、
      // 改行を含む場合は補完自体を無効にする。ゴーストテキストも出さない。
      'should not treat an invalid stacked prefix as mid-input completion: %s',
      async (input) => {
        const skillCommand: SlashCommand = {
          name: 'store-rules',
          description: 'Store rules',
          kind: CommandKind.SKILL,
          modelInvocable: true,
        };
        const builtInCommand: SlashCommand = {
          name: 'stats',
          description: 'Show stats',
          kind: CommandKind.BUILT_IN,
          modelInvocable: false,
        };

        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(input),
            testRootDir,
            [skillCommand, builtInCommand],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        expect(result.current.midInputGhostText).toBeNull();

        await waitFor(() => {
          if (input.includes('\n')) {
            expect(useSlashCompletion).toHaveBeenLastCalledWith(
              expect.objectContaining({ enabled: false }),
            );
          } else {
            expect(useSlashCompletion).toHaveBeenLastCalledWith(
              expect.objectContaining({
                enabled: true,
                query: input,
                slashCommands: [skillCommand, builtInCommand],
              }),
            );
          }
        });
      },
    );

    it.each(['/tmp/foo.txt please /sto', '// note /sto'])(
      // 【補足】"/tmp/foo.txt" のようなパスや "//" コメントのように、/ で始まるがコマンドではない
      // 前置きは、普通の文の途中扱い（mid-input）として末尾の "/sto" を補完すること。
      'should treat non-command slash-led prefixes as regular mid-input completion: %s',
      async (input) => {
        const skillCommand: SlashCommand = {
          name: 'store-rules',
          description: 'Store rules',
          kind: CommandKind.SKILL,
          modelInvocable: true,
        };

        setupMocks({
          slashSuggestions: [{ label: 'store-rules', value: 'store-rules' }],
        });

        const { result } = renderHook(() =>
          useCommandCompletion(
            useTextBufferForTest(input),
            testRootDir,
            [skillCommand],
            mockCommandContext,
            false,
            mockConfig,
          ),
        );

        await waitFor(() => {
          expect(result.current.showSuggestions).toBe(true);
        });

        expect(useSlashCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            query: '/sto',
            slashCommands: [skillCommand],
          }),
        );
      },
    );

    // 【補足】先頭に空白があるだけのコマンド "  /sto" は、文の途中ではなく行頭のコマンド補完として扱うこと。
    it('should keep an indented first command in line-start completion', async () => {
      const skillCommand: SlashCommand = {
        name: 'front-end-store-rules',
        description: 'Store rules',
        kind: CommandKind.SKILL,
        modelInvocable: true,
      };
      const builtInCommand: SlashCommand = {
        name: 'stats',
        description: 'Show stats',
        kind: CommandKind.BUILT_IN,
        modelInvocable: false,
      };

      renderHook(() =>
        useCommandCompletion(
          useTextBufferForTest('  /sto'),
          testRootDir,
          [skillCommand, builtInCommand],
          mockCommandContext,
          false,
          mockConfig,
        ),
      );

      await waitFor(() => {
        // This pins routing to the existing line-start path. The real slash
        // completion may still decide whether an indented query has candidates.
        // （これは既存の行頭補完の経路へ振り分けることを固定するもの。インデント付きのクエリに候補があるか
        // どうかは、本物のスラッシュ補完の側で判断してよい）
        expect(useSlashCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            query: '  /sto',
            slashCommands: [skillCommand, builtInCommand],
          }),
        );
      });
    });

    it('should complete a file path when @ appears after a slash command', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/index.ts', value: 'src/index.ts' }],
      });

      const text = '/review @src/ind';
      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest(text);
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/review @src/index.ts ');
    });
  });

  // 【補足】候補の確定（handleAutocomplete）によるテキスト置換のテスト。
  // 原則: コマンドやファイルの確定後は末尾に空白を付けて次の入力に移れるようにする。ただしディレクトリは
  // 続けて中のファイルを選べるよう空白を付けない。カーソルが行の途中でも、補完対象のトークンだけを置換する。
  describe('handleAutocomplete', () => {
    it('should complete a partial command', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'memory', value: 'memory' }],
        slashCompletionRange: { completionStart: 1, completionEnd: 4 },
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('/mem');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/memory ');
    });

    it('should complete the mid-input slash token at the cursor', async () => {
      setupMocks({
        slashSuggestions: [
          { label: 'front-end-store-rules', value: 'front-end-store-rules' },
        ],
        slashCompletionRange: { completionStart: 1, completionEnd: 4 },
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('please /review /sto');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [
            {
              name: 'front-end-store-rules',
              description: 'Store rules',
              kind: CommandKind.SKILL,
              modelInvocable: true,
            },
          ],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe(
        'please /review /front-end-store-rules ',
      );
    });

    it('should complete a bare mid-input slash without inserting a space', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'review', value: 'review' }],
        slashCompletionRange: { completionStart: 1, completionEnd: 1 },
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('please /');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [
            {
              name: 'review',
              description: 'Review PR',
              kind: CommandKind.BUILT_IN,
              modelInvocable: true,
            },
          ],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('please /review ');
    });

    it('should complete a file path', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/file1.txt', value: 'src/file1.txt' }],
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('@src/fi');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('@src/file1.txt ');
    });

    it('should not append trailing space for directory completions', async () => {
      setupMocks({
        atSuggestions: [
          {
            label: 'src/components/',
            value: 'src/components/',
            isDirectory: true,
          },
        ],
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('@src/com');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('@src/components/');
    });

    it('should complete a file path when cursor is not at the end of the line', async () => {
      const text = '@src/fi is a good file';
      const cursorOffset = 7; // after "i" （"i" の直後）

      setupMocks({
        atSuggestions: [{ label: 'src/file1.txt', value: 'src/file1.txt' }],
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest(text, cursorOffset);
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe(
        '@src/file1.txt is a good file',
      );
    });

    it('should preserve existing space after directory completions at mid-line cursor', async () => {
      const text = '@src/com is a dir';
      const cursorOffset = 8; // after "m" （"m" の直後）

      setupMocks({
        atSuggestions: [
          {
            label: 'src/components/',
            value: 'src/components/',
            isDirectory: true,
          },
        ],
      });

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest(text, cursorOffset);
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          [],
          mockCommandContext,
          false,
          mockConfig,
        );
        return { ...completion, textBuffer };
      });

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('@src/components/ is a dir');
    });
  });

  // 【補足】引数ヒントのゴーストテキスト（midInputGhostText）のテスト。コマンド名を入力し終えると、
  // そのコマンドの argumentHint（例: "[issue-number]"）を入力欄に薄く表示する。
  // 引数を入力し始めた後や、候補ドロップダウンが出ている途中入力の間は表示しない。
  describe('argument hint ghost text', () => {
    it('shows argumentHint as inline ghost text for a complete slash command', () => {
      const slashCommands: SlashCommand[] = [
        {
          name: 'fix-issue',
          description: 'Fix GitHub issue',
          argumentHint: '[issue-number]',
          kind: CommandKind.FILE,
        },
      ];

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('/fix-issue');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          slashCommands,
          mockCommandContext,
          false,
          mockConfig,
        );
        return completion;
      });

      expect(result.current.midInputGhostText).toEqual({
        text: '[issue-number]',
        insertPosition: '/fix-issue'.length,
        showCursorBeforeText: true,
      });
    });

    it('does not show ghost text while dropdown handles partial mid-input commands', () => {
      const slashCommands: SlashCommand[] = [
        {
          name: 'review',
          description: 'Review changed code',
          kind: CommandKind.SKILL,
          modelInvocable: true,
        },
        {
          name: 'rewind',
          description: 'Rewind conversation',
          kind: CommandKind.BUILT_IN,
          modelInvocable: false,
        },
      ];

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('please /rev');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          slashCommands,
          mockCommandContext,
          false,
          mockConfig,
        );
        return completion;
      });

      expect(result.current.midInputGhostText).toBeNull();
    });

    it('shows argumentHint for a complete mid-input model-invocable command', () => {
      const slashCommands: SlashCommand[] = [
        {
          name: 'review',
          description: 'Review changed code',
          kind: CommandKind.SKILL,
          modelInvocable: true,
          argumentHint: '[pr-number]',
        },
      ];

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('please /review');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          slashCommands,
          mockCommandContext,
          false,
          mockConfig,
        );
        return completion;
      });

      expect(result.current.midInputGhostText).toEqual({
        text: '[pr-number]',
        insertPosition: 'please /review'.length,
        acceptText: undefined,
        showCursorBeforeText: true,
      });
    });

    it('does not show argumentHint after arguments have started', () => {
      const slashCommands: SlashCommand[] = [
        {
          name: 'fix-issue',
          description: 'Fix GitHub issue',
          argumentHint: '[issue-number]',
          kind: CommandKind.FILE,
        },
      ];

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('/fix-issue 123');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          slashCommands,
          mockCommandContext,
          false,
          mockConfig,
        );
        return completion;
      });

      expect(result.current.midInputGhostText).toBeNull();
    });

    it('returns null midInputGhostText when only non-modelInvocable commands match', () => {
      const slashCommands: SlashCommand[] = [
        {
          name: 'clear',
          description: 'Clear conversation',
          kind: CommandKind.BUILT_IN,
          modelInvocable: false,
        },
        {
          name: 'compress',
          description: 'Compress context',
          kind: CommandKind.BUILT_IN,
          modelInvocable: false,
        },
      ];

      const { result } = renderHook(() => {
        const textBuffer = useTextBufferForTest('please /cl');
        const completion = useCommandCompletion(
          textBuffer,
          testRootDir,
          slashCommands,
          mockCommandContext,
          false,
          mockConfig,
        );
        return completion;
      });

      // '/cl' matches 'clear' but it is not modelInvocable, so no ghost text
      // （'/cl' は 'clear' に一致するが modelInvocable ではないので、ゴーストテキストは出ない）
      expect(result.current.midInputGhostText).toBeNull();
    });
  });
});
