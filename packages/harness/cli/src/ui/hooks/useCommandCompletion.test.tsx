/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  vi,
  afterEach,
  type Mock,
} from 'vitest';
import { act, useEffect } from 'react';
import { renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import {
  useCommandCompletion,
  CompletionMode,
} from './useCommandCompletion.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import type { Config } from '@qwen-code/core';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import {
  useAtCompletion,
  type UseAtCompletionProps,
} from './useAtCompletion.js';
import {
  useSlashCompletion,
  type UseSlashCompletionProps,
} from './useSlashCompletion.js';
import { useShellCompletion } from './useShellCompletion.js';
import { CommandService } from '../../services/CommandService.js';

// 【補足】このファイルの役割: ./useCommandCompletion.tsx の単体テスト。
// useCommandCompletion は入力欄（ui/components/InputPrompt.tsx から呼ばれる）の補完機能をまとめる中核フック。
// カーソル位置のテキストから補完モード（CompletionMode）を判定し、モードごとの子フックに候補計算を任せる:
//   - AT    : `@パス` のファイル参照 → useAtCompletion
//   - SLASH : `/コマンド` → useSlashCompletion（コマンド一覧は CommandService.readCurrentCommands で最新化）
//   - SHELL : シェルモード（! で切り替え）でのコマンド補完 → useShellCompletion
//   - IDLE  : どれにも当たらない
// さらに、候補の上下移動（navigateUp/Down）、確定（handleAutocomplete）、入力欄に薄く表示する
// 「ゴーストテキスト（ghost text = 補完の先読みプレビュー。Tab で確定）」の算出も担当する。
// テストでは子フック 3 つと usePromptCompletion（LLM による入力予測）をモックにし、「どの候補を返すか」を
// 各テストで指定して、親フックの判定・状態管理・テキスト書き換えだけを検証している。
// 後半の describe('useCommandCompletion — inline command ghost') は、行の途中に書いた `/コマンド` に対する
// インラインのゴーストテキスト（useInlineCommandGhost）を、モックではない本物のコマンド一覧で検証する。

// 【補足】子フックのモック。vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に評価される。
// ここでは既定の空の戻り値だけを定義し、実際の振る舞いは下の setupMocks() で mockImplementation により差し込む。
vi.mock('./useAtCompletion', () => ({
  useAtCompletion: vi.fn(),
}));

vi.mock('./usePromptCompletion', () => ({
  usePromptCompletion: vi.fn(() => ({
    text: '',
    isLoading: false,
    isActive: false,
    accept: vi.fn(),
    clear: vi.fn(),
    markSelected: vi.fn(),
  })),
}));

vi.mock('./useSlashCompletion', () => ({
  useSlashCompletion: vi.fn(() => ({
    completionStart: 0,
    completionEnd: 0,
  })),
}));

vi.mock('./useShellCompletion', () => ({
  useShellCompletion: vi.fn(() => ({
    completionStart: 0,
    completionEnd: 0,
    query: '',
    activeStart: 0,
  })),
}));

// Helper to set up mocks in a consistent way for both child hooks
// 両方の子フックに対し、同じ方法でモックを設定する補助関数です。
// 【補足】各テストが「子フックがどんな候補を返すか」を宣言的に指定するための関数。
// モック版の子フックは本物と同じく、enabled（そのモードが有効）なときだけ useEffect 内で
// setSuggestions / setIsLoadingSuggestions を呼び、親フックの状態を更新する。
// slashCompletionRange / shellCompletionRange は、補完で置き換える文字範囲（completionStart〜completionEnd）など、
// 子フックが戻り値として親に返す情報。引数はすべて省略可能で、= の右辺が既定値（分割代入のデフォルト値）。
const setupMocks = ({
  atSuggestions = [],
  slashSuggestions = [],
  shellSuggestions = [],
  isLoading = false,
  isPerfectMatch = false,
  slashCompletionRange = {
    completionStart: 0,
    completionEnd: 0,
    getCommandFromSuggestion: () => undefined,
  },
  shellCompletionRange = {
    completionStart: 0,
    completionEnd: 0,
    query: '',
    activeStart: 0,
  },
}: {
  atSuggestions?: Suggestion[];
  slashSuggestions?: Suggestion[];
  shellSuggestions?: Suggestion[];
  isLoading?: boolean;
  isPerfectMatch?: boolean;
  slashCompletionRange?: {
    completionStart: number;
    completionEnd: number;
    getCommandFromSuggestion: (
      suggestion: Suggestion,
    ) => SlashCommand | undefined;
  };
  shellCompletionRange?: {
    completionStart: number;
    completionEnd: number;
    query: string;
    activeStart?: number;
  };
}) => {
  // Mock for @-completions
  // @ 補完のモックです。
  (useAtCompletion as Mock).mockImplementation(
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
  // / 補完のモックです。
  (useSlashCompletion as Mock).mockImplementation(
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
      // フックは範囲を返すので、単純なモックで表せます。
      return slashCompletionRange;
    },
  );

  // Mock for shell completions
  // シェル補完のモックです。
  (useShellCompletion as Mock).mockImplementation(
    ({ enabled, setSuggestions, setIsLoadingSuggestions }) => {
      useEffect(() => {
        if (enabled) {
          setIsLoadingSuggestions(isLoading);
          setSuggestions(shellSuggestions);
        }
      }, [enabled, setSuggestions, setIsLoadingSuggestions]);
      return {
        ...shellCompletionRange,
        activeStart: shellCompletionRange.activeStart ?? 0,
      };
    },
  );
};

describe('useCommandCompletion', () => {
  // 【補足】CommandContext と Config は中身を使わないので空のダミー。Config は LLM 予測補完（prompt completion）を
  // 無効にする getEnablePromptCompletion だけ持たせている。
  const mockCommandContext = {} as CommandContext;
  const mockConfig = {
    getEnablePromptCompletion: () => false,
  } as unknown as Config;
  const testRootDir = '/';

  // Helper to create real TextBuffer objects within renderHook
  // renderHook 内で実物の TextBuffer を作る補助関数です。
  function useTextBufferForTest(text: string, cursorOffset?: number) {
    return useTextBuffer({
      initialText: text,
      initialCursorOffset: cursorOffset ?? text.length,
      viewport: { width: 80, height: 20 },
      onChange: () => {},
    });
  }

  let hookResult: ReturnType<typeof useCommandCompletion> & {
    textBuffer: ReturnType<typeof useTextBuffer>;
  };

  // 【補足】本物の TextBuffer と useCommandCompletion を組み合わせ、戻り値を外側の hookResult に書き出すテスト用コンポーネント。
  // slashCommands は空配列（SLASH の候補はモックの setupMocks で直接与えるため）。
  function TestComponent({
    initialText,
    cursorOffset,
    shellModeActive,
    active,
  }: {
    initialText: string;
    cursorOffset?: number;
    shellModeActive: boolean;
    active: boolean;
  }) {
    const textBuffer = useTextBufferForTest(initialText, cursorOffset);
    const completion = useCommandCompletion({
      buffer: textBuffer,
      cwd: testRootDir,
      slashCommands: [],
      commandContext: mockCommandContext,
      reverseSearchActive: false,
      shellModeActive,
      config: mockConfig,
      active,
    });
    hookResult = { ...completion, textBuffer };
    return null;
  }

  const renderCommandCompletionHook = async (
    initialText: string,
    cursorOffset?: number,
    shellModeActive = false,
    active = true,
  ) => {
    const renderResult = await renderWithProviders(
      <TestComponent
        initialText={initialText}
        cursorOffset={cursorOffset}
        shellModeActive={shellModeActive}
        active={active}
      />,
    );
    return {
      result: {
        get current() {
          return hookResult;
        },
      },
      ...renderResult,
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset to default mocks before each test
    // 各テストの前にモックを既定の状態へ戻します。
    setupMocks({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】性能のための確認: 入力に '/' が含まれない普通の文章を打っている間は、コマンド一覧の再読み込み
  // （CommandService.readCurrentCommands）を呼ばず、'/' を含んだ時点で初めて呼ぶこと。
  // キー入力のたびにプラグインのコマンド定義を読み直すと入力が重くなるため。
  it('does not reread the command catalog while typing ordinary text', async () => {
    const read = vi.spyOn(CommandService, 'readCurrentCommands');
    const view = await renderCommandCompletionHook('hello');
    expect(read).not.toHaveBeenCalled();
    await act(async () => { view.result.current.textBuffer.setText('hello world'); });
    expect(read).not.toHaveBeenCalled();
    await act(async () => { view.result.current.textBuffer.setText('/help'); });
    await waitFor(() => expect(read).toHaveBeenCalled());
    view.unmount();
  });

  // 【補足】逆に '/' を含む入力が変わるたびにコマンド一覧を読み直し、プラグインが追加・変更したコマンドが
  // 再読み込みの通知なしでも補完候補（useSlashCompletion に渡す slashCommands）に反映されることを確認する。
  // mock.lastCall?.[0] は「最後の呼び出しの第 1 引数」。
  it('rereads plugin commands when input changes without a reload notification', async () => {
    let commands = [{ name: 'first', description: 'First' }] as SlashCommand[];
    vi.spyOn(CommandService, 'readCurrentCommands').mockImplementation(() => commands);
    const view = await renderCommandCompletionHook('/f');
    expect(vi.mocked(useSlashCompletion).mock.lastCall?.[0].slashCommands).toBe(commands);
    commands = [{ name: 'second', description: 'Second' }] as SlashCommand[];
    await act(async () => { view.result.current.textBuffer.setText('/s'); });
    await waitFor(() => expect(vi.mocked(useSlashCompletion).mock.lastCall?.[0].slashCommands).toBe(commands));
    view.unmount();
  });


  // 【補足】状態管理と候補移動という、補完フックの基本動作を確認するグループ。
  describe('Core Hook Behavior', () => {
    describe('State Management', () => {
        // 【補足】空入力では候補なし・選択位置 -1（未選択）・IDLE モードで始まること。
      it('should initialize with default state', async () => {
        const { result } = await renderCommandCompletionHook('');

        expect(result.current.suggestions).toEqual([]);
        expect(result.current.activeSuggestionIndex).toBe(-1);
        expect(result.current.visibleStartIndex).toBe(0);
        expect(result.current.showSuggestions).toBe(false);
        expect(result.current.isLoadingSuggestions).toBe(false);
        expect(result.current.completionMode).toBe(CompletionMode.IDLE);
      });

        // 【補足】@ 補完で候補が出ている状態から、テキストを @ を含まない内容に置き換えると
        // IDLE モードに戻り、候補表示が消えることを確認する。
      it('should reset state when completion mode becomes IDLE', async () => {
        setupMocks({
          atSuggestions: [{ label: 'src/file.txt', value: 'src/file.txt' }],
        });

        const { result } = await renderCommandCompletionHook('@file');

        await waitFor(() => {
          expect(result.current.suggestions).toHaveLength(1);
        });

        expect(result.current.showSuggestions).toBe(true);

        act(() => {
          result.current.textBuffer.replaceRangeByOffset(
            0,
            5,
            'just some text',
          );
        });

        await waitFor(() => {
          expect(result.current.showSuggestions).toBe(false);
        });
      });

        // 【補足】resetCompletionState() で選択位置・表示開始位置・表示フラグが初期値に戻ること。
      it('should reset all state to default values', async () => {
        const { result } = await renderCommandCompletionHook('@files');

        act(() => {
          result.current.setActiveSuggestionIndex(5);
        });

        act(() => {
          result.current.resetCompletionState();
        });

        expect(result.current.activeSuggestionIndex).toBe(-1);
        expect(result.current.visibleStartIndex).toBe(0);
        expect(result.current.showSuggestions).toBe(false);
      });

        // 【補足】パス中の空白をバックスラッシュでエスケープした `@src/a\ file.txt` を、空白で区切らず 1 つのパターンとして
        // useAtCompletion に渡すこと（ファイル名に空白を含むケースへの対応）。
      it('should call useAtCompletion with the correct query for an escaped space', async () => {
        const text = '@src/a\\ file.txt';
        const { result } = await renderCommandCompletionHook(text);

        await waitFor(() => {
          expect(useAtCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({
              enabled: true,
              pattern: 'src/a\\ file.txt',
            }),
          );
          expect(result.current.completionMode).toBe(CompletionMode.AT);
        });
      });

        // 【補足】@ が複数あるとき、カーソルがある方のトークン（file1）を補完対象にすること。
      it('should correctly identify the completion context with multiple @ symbols', async () => {
        const text = '@file1 @file2';
        const cursorOffset = 3; // @fi|le1 @file2（| がカーソル位置。1 つ目の @ トークンの途中）

        await renderCommandCompletionHook(text, cursorOffset);

        await waitFor(() => {
          expect(useAtCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({
              enabled: true,
              pattern: 'file1',
            }),
          );
        });
      });

        // 【補足】'/' 入力時、通常モードではスラッシュコマンドの候補を出し、シェルモードでは出さないことを
        // パラメータ化テストで確認する（シェルモードの '/' はパスの一部であってコマンドではないため）。
      it.each([
        {
          shellModeActive: false,
          expectedSuggestions: 1,
          expectedShowSuggestions: true,
          description:
            'should show slash command suggestions when shellModeActive is false',
        },
        {
          shellModeActive: true,
          expectedSuggestions: 0,
          expectedShowSuggestions: false,
          description:
            'should not show slash command suggestions when shellModeActive is true',
        },
      ])(
        '$description',
        async ({
          shellModeActive,
          expectedSuggestions,
          expectedShowSuggestions,
        }) => {
          setupMocks({
            slashSuggestions: [{ label: 'clear', value: 'clear' }],
          });

          const { result } = await renderCommandCompletionHook(
            '/',
            undefined,
            shellModeActive,
          );

          await waitFor(() => {
            expect(result.current.suggestions.length).toBe(expectedSuggestions);
            expect(result.current.showSuggestions).toBe(
              expectedShowSuggestions,
            );
            if (!shellModeActive) {
              expect(result.current.completionMode).toBe(CompletionMode.SLASH);
            }
          });
        },
      );
    });

    // 【補足】↑↓キーに相当する navigateUp / navigateDown の動作。端で反対側に回り込む（wrap-around）こと、
    // 候補が空なら何もしないこと、候補が出たら先頭が自動選択されることを確認する。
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

      it('should handle navigateUp with no suggestions', async () => {
        setupMocks({ slashSuggestions: [] });

        const { result } = await renderCommandCompletionHook('/');

        act(() => {
          result.current.navigateUp();
        });

        expect(result.current.activeSuggestionIndex).toBe(-1);
      });

      it('should handle navigateDown with no suggestions', async () => {
        setupMocks({ slashSuggestions: [] });
        const { result } = await renderCommandCompletionHook('/');

        act(() => {
          result.current.navigateDown();
        });

        expect(result.current.activeSuggestionIndex).toBe(-1);
      });

      it('should navigate up through suggestions with wrap-around', async () => {
        const { result } = await renderCommandCompletionHook('/');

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
        const { result } = await renderCommandCompletionHook('/');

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
        const { result } = await renderCommandCompletionHook('/');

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

        const { result } = await renderCommandCompletionHook('/');

        await waitFor(() => {
          expect(result.current.suggestions.length).toBe(
            mockSuggestions.length,
          );
          expect(result.current.activeSuggestionIndex).toBe(0);
        });
      });
    });
  });

  // 【補足】handleAutocomplete(index) は、選んだ候補で入力テキストの該当範囲を置き換える（Tab / Enter で確定）。
  // ここでは置き換え後のテキスト、特に末尾に空白を付けるかどうかの規則を確認する:
  //   - コマンド名・ファイル名の確定後は、続けて入力できるよう空白を付ける
  //   - ディレクトリ（/ や \ で終わる）は、さらに下の階層を補完できるよう空白を付けない
  //   - 候補に insertValue があれば表示用の label ではなくそちらを挿入する
  describe('handleAutocomplete', () => {
    // 【補足】/model の引数候補は表示名（label: Qwen3.8-Max）と実際の ID（value）が違う。確定時は ID を挿入すること。
    it('inserts the model ID when the selected suggestion displays a model name', async () => {
      setupMocks({
        slashSuggestions: [
          { label: 'Qwen3.8-Max', value: 'qmodel_38max' },
        ],
        slashCompletionRange: {
          completionStart: 7,
          completionEnd: 11,
          getCommandFromSuggestion: () =>
            ({ action: vi.fn() }) as unknown as SlashCommand,
        },
      });

      const { result } = await renderCommandCompletionHook('/model Qwen');

      await waitFor(() => {
        expect(result.current.suggestions).toEqual([
          { label: 'Qwen3.8-Max', value: 'qmodel_38max' },
        ]);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/model qmodel_38max ');
    });

    // 【補足】実行可能なアクションを持つコマンドでも、確定時は自動実行せず空白付きで補完するだけであること。
    it('should complete a partial command and ADD a space even if it has an action', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'memory', value: 'memory' }],
        slashCompletionRange: {
          completionStart: 1,
          completionEnd: 4,
          getCommandFromSuggestion: () =>
            ({ action: vi.fn() }) as unknown as SlashCommand,
        },
      });

      const { result } = await renderCommandCompletionHook('/mem');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/memory ');
    });

    it('should complete a partial command and ADD a space if it has NO action (e.g. just a parent)', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'chat', value: 'chat' }],
        slashCompletionRange: {
          completionStart: 1,
          completionEnd: 5,
          getCommandFromSuggestion: () => ({}) as unknown as SlashCommand, // No action（何もしません。）
        },
      });

      const { result } = await renderCommandCompletionHook('/chat');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/chat ');
    });

    it('should complete a file path', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/file1.txt', value: 'src/file1.txt' }],
        slashCompletionRange: {
          completionStart: 0,
          completionEnd: 0,
          getCommandFromSuggestion: () => undefined,
        },
      });

      const { result } = await renderCommandCompletionHook('@src/fi');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('@src/file1.txt ');
    });

    it('should insert canonical slash command text when suggestion provides insertValue', async () => {
      setupMocks({
        slashSuggestions: [
          {
            label: 'resume',
            value: 'resume',
            insertValue: 'resume',
          },
        ],
        slashCompletionRange: {
          completionStart: 1,
          completionEnd: 5,
          getCommandFromSuggestion: () => undefined,
        },
      });

      const { result } = await renderCommandCompletionHook('/resu');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/resume ');
    });

    // 【補足】カーソルが行の途中にあっても、カーソル位置のトークンだけを置き換え、後ろのテキストを壊さないこと。
    // 直後が既に空白なので、余分な空白も追加しない。
    it('should complete a file path when cursor is not at the end of the line', async () => {
      const text = '@src/fi is a good file';
      const cursorOffset = 7; // after "i"（"i" の直後です。）

      setupMocks({
        atSuggestions: [{ label: 'src/file1.txt', value: 'src/file1.txt' }],
        slashCompletionRange: {
          completionStart: 0,
          completionEnd: 0,
          getCommandFromSuggestion: () => undefined,
        },
      });

      const { result } = await renderCommandCompletionHook(text, cursorOffset);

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

    it('should complete a directory path ending with / without a trailing space', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/components/', value: 'src/components/' }],
        slashCompletionRange: {
          completionStart: 0,
          completionEnd: 0,
          getCommandFromSuggestion: () => undefined,
        },
      });

      const { result } = await renderCommandCompletionHook('@src/comp');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('@src/components/');
    });

    // 【補足】Windows 形式の区切り文字（\）で終わるディレクトリでも空白を付けないこと。
    it('should complete a directory path ending with \\ without a trailing space', async () => {
      setupMocks({
        atSuggestions: [
          { label: 'src\\components\\', value: 'src\\components\\' },
        ],
        slashCompletionRange: {
          completionStart: 0,
          completionEnd: 0,
          getCommandFromSuggestion: () => undefined,
        },
      });

      const { result } = await renderCommandCompletionHook('@src\\comp');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('@src\\components\\');
    });

    it('should ADD a space for AT completion even if name matches a command with an action', async () => {
      // Setup a mock where getCommandFromSuggestion WOULD return a command with an action
      // if it were in SLASH mode.
      // SLASH モードなら、getCommandFromSuggestion がアクション付きのコマンドを返すよう、モックを設定します。
      setupMocks({
        atSuggestions: [{ label: 'memory', value: 'memory' }],
        slashCompletionRange: {
          completionStart: 0,
          completionEnd: 0,
          getCommandFromSuggestion: () =>
            ({ action: vi.fn() }) as unknown as SlashCommand,
        },
      });

      const { result } = await renderCommandCompletionHook('@mem');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      // Should have a space because it's AT mode, not SLASH mode
      // AT モードなので、SLASH モードと異なり空白が付くはずです。
      expect(result.current.textBuffer.text).toBe('@memory ');
    });

    // 【補足】ここから数テストはシェルモードのゴーストテキスト（promptCompletion.text）の検証。
    // 候補が 1 つだけで、入力（'l'）がその前方一致なら、確定後の行全体（'ls '）をゴーストとして返す。
    it('should show ghost text for a single shell completion', async () => {
      const text = 'l';
      setupMocks({
        shellSuggestions: [{ label: 'ls', value: 'ls' }],
        shellCompletionRange: {
          completionStart: 0,
          completionEnd: 1,
          query: 'l',
          activeStart: 0,
        },
      });

      const { result } = await renderCommandCompletionHook(
        text,
        text.length,
        true, // shellModeActive（シェルモードを有効にする）
      );

      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      // Should show "ls " as ghost text (including trailing space)
      // 末尾の空白を含む "ls " を、補完のプレビューとして表示するはずです。
      expect(result.current.promptCompletion.text).toBe('ls ');
    });

    it('should not offer an acceptable completion the renderer cannot draw', async () => {
      // Trailing text makes the rewritten line a non-prefix of the buffer, so
      // no ghost is drawn — a truthy `text` here would let Tab silently accept
      // something the user never saw.
      // 後ろにテキストがあると、書き換え後の行はバッファーの接頭辞にならないため、補完のプレビューを表示しません。
      // ここで `text` が真と評価されると、ユーザーに見えなかった内容を Tab で気付かず確定できます。
      const text = 'l foo';
      setupMocks({
        shellSuggestions: [{ label: 'ls', value: 'ls' }],
        shellCompletionRange: {
          completionStart: 0,
          completionEnd: 1,
          query: 'l',
          activeStart: 0,
        },
      });

      const { result } = await renderCommandCompletionHook(
        text,
        1, // cursor sits right after the 'l'（カーソルは 'l' の直後です。）
        true, // shellModeActive（シェルモードを有効にする）
      );

      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      expect(result.current.promptCompletion.text).toBe('');
    });

    // 【補足】候補が複数（ls / ln）あるとどれを先読みすべきか決められないので、ゴーストは出さない。
    it('should not show ghost text if there are multiple completions', async () => {
      const text = 'l';
      setupMocks({
        shellSuggestions: [
          { label: 'ls', value: 'ls' },
          { label: 'ln', value: 'ln' },
        ],
        shellCompletionRange: {
          completionStart: 0,
          completionEnd: 1,
          query: 'l',
          activeStart: 0,
        },
      });

      const { result } = await renderCommandCompletionHook(
        text,
        text.length,
        true, // shellModeActive（シェルモードを有効にする）
      );

      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      expect(result.current.promptCompletion.text).toBe('');
    });

    it('should not show ghost text if the typed text extends past the completion', async () => {
      // "ls " is already typed.
      // "ls " はすでに入力済みです。
      const text = 'ls ';
      const cursorOffset = text.length;

      const { result } = await renderCommandCompletionHook(
        text,
        cursorOffset,
        true, // shellModeActive（シェルモードを有効にする）
      );

      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      expect(result.current.promptCompletion.text).toBe('');
    });

    it('should clear ghost text after user types a space when exact match ghost text was showing', async () => {
      const textWithoutSpace = 'ls';

      setupMocks({
        shellSuggestions: [{ label: 'ls', value: 'ls' }],
        shellCompletionRange: {
          completionStart: 0,
          completionEnd: 2,
          query: 'ls',
          activeStart: 0,
        },
      });

      const { result } = await renderCommandCompletionHook(
        textWithoutSpace,
        textWithoutSpace.length,
        true, // shellModeActive（シェルモードを有効にする）
      );

      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      // Initially no ghost text because "ls" perfectly matches "ls"
      // 最初は "ls" と "ls" が完全に一致するため、補完のプレビューは表示されません。
      expect(result.current.promptCompletion.text).toBe('');

      // Now simulate typing a space.
      // In the real app, shellCompletionRange.completionStart would change immediately to 3,
      // but suggestions (and activeStart) would still be from the previous token for a few ms.
      // ここで空白の入力を再現します。
      // 実際のアプリでは shellCompletionRange.completionStart がすぐに3へ変わりますが、候補と activeStart は数ミリ秒ほど以前のトークンの値のままです。
      setupMocks({
        shellSuggestions: [{ label: 'ls', value: 'ls' }], // Stale suggestions（古い補完候補）
        shellCompletionRange: {
          completionStart: 3, // New token position（新しいトークンの位置）
          completionEnd: 3,
          query: '',
          activeStart: 0, // Stale active start（古い activeStart）
        },
      });

      act(() => {
        result.current.textBuffer.setText('ls ', 'end');
      });

      await waitFor(() => {
        expect(result.current.isLoadingSuggestions).toBe(false);
      });

      // Should STILL be empty because completionStart (3) !== activeStart (0)
      // completionStart（3）と activeStart（0）が違うため、まだ空のはずです。
      expect(result.current.promptCompletion.text).toBe('');
    });
  });

  // 【補足】LLM による入力予測補完（prompt completion）を有効にした設定で、`//` や `/* */` のコメント形式の入力を
  // スラッシュコマンドと誤認したり、予測補完の対象にしたりしないことを確認するグループ。
  // 各テストで Config を差し替えたいので、外側とは別の TestComponent をテスト内で定義している。
  describe('prompt completion filtering', () => {
    it('should not trigger prompt completion for line comments', async () => {
      const mockConfig = {
        getEnablePromptCompletion: () => true,
      } as unknown as Config;

      let hookResult: ReturnType<typeof useCommandCompletion> & {
        textBuffer: ReturnType<typeof useTextBuffer>;
      };

      function TestComponent() {
        const textBuffer = useTextBufferForTest('// This is a line comment');
        const completion = useCommandCompletion({
          buffer: textBuffer,
          cwd: testRootDir,
          slashCommands: [],
          commandContext: mockCommandContext,
          reverseSearchActive: false,
          shellModeActive: false,
          config: mockConfig,
          active: true,
        });
        hookResult = { ...completion, textBuffer };
        return null;
      }
      await renderWithProviders(<TestComponent />);

      // Should not trigger prompt completion for comments
      // コメント部分ではプロンプト補完を起動しません。
      await waitFor(() => {
        expect(hookResult!.suggestions.length).toBe(0);
      });
    });

    it('should not trigger prompt completion for block comments', async () => {
      const mockConfig = {
        getEnablePromptCompletion: () => true,
      } as unknown as Config;

      let hookResult: ReturnType<typeof useCommandCompletion> & {
        textBuffer: ReturnType<typeof useTextBuffer>;
      };

      function TestComponent() {
        const textBuffer = useTextBufferForTest(
          '/* This is a block comment */',
        );
        const completion = useCommandCompletion({
          buffer: textBuffer,
          cwd: testRootDir,
          slashCommands: [],
          commandContext: mockCommandContext,
          reverseSearchActive: false,
          shellModeActive: false,
          config: mockConfig,
          active: true,
        });
        hookResult = { ...completion, textBuffer };
        return null;
      }
      await renderWithProviders(<TestComponent />);

      // Should not trigger prompt completion for comments
      // コメント部分ではプロンプト補完を起動しません。
      await waitFor(() => {
        expect(hookResult!.suggestions.length).toBe(0);
      });
    });

    it('should trigger prompt completion for regular text when enabled', async () => {
      const mockConfig = {
        getEnablePromptCompletion: () => true,
      } as unknown as Config;

      let hookResult: ReturnType<typeof useCommandCompletion> & {
        textBuffer: ReturnType<typeof useTextBuffer>;
      };

      function TestComponent() {
        const textBuffer = useTextBufferForTest(
          'This is regular text that should trigger completion',
        );
        const completion = useCommandCompletion({
          buffer: textBuffer,
          cwd: testRootDir,
          slashCommands: [],
          commandContext: mockCommandContext,
          reverseSearchActive: false,
          shellModeActive: false,
          config: mockConfig,
          active: true,
        });
        hookResult = { ...completion, textBuffer };
        return null;
      }
      await renderWithProviders(<TestComponent />);

      // This test verifies that comments are filtered out while regular text is not
      // コメントは除外し、通常のテキストは除外しないことを確認します。
      await waitFor(() => {
        expect(hookResult!.textBuffer.text).toBe(
          'This is regular text that should trigger completion',
        );
      });
    });
  });

  // 【補足】`/コマンド @ファイル` のように、スラッシュコマンドの引数としてファイル参照を書く場合の検証（issue #14420 の回帰テスト）。
  // カーソルが @ トークン上なら AT モード、コマンド名の上なら SLASH モードに切り替わる必要がある。
  describe('@ completion after slash commands (issue #14420)', () => {
    it('should show file suggestions when typing @path after a slash command', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/file.txt', value: 'src/file.txt' }],
      });

      const text = '/mycommand @src/fi';
      const cursorOffset = text.length;

      await renderCommandCompletionHook(text, cursorOffset);

      await waitFor(() => {
        expect(useAtCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            pattern: 'src/fi',
          }),
        );
      });
    });

    it('should show slash suggestions when cursor is on command part (no @)', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'mycommand', value: 'mycommand' }],
      });

      const text = '/mycom';
      const cursorOffset = text.length;

      const { result } = await renderCommandCompletionHook(text, cursorOffset);

      await waitFor(() => {
        expect(result.current.suggestions).toHaveLength(1);
        expect(result.current.suggestions[0]?.label).toBe('mycommand');
      });
    });

    it('should switch to @ completion when typing @ after slash command', async () => {
      setupMocks({
        atSuggestions: [{ label: 'file.txt', value: 'file.txt' }],
      });

      const text = '/command @';
      const cursorOffset = text.length;

      await renderCommandCompletionHook(text, cursorOffset);

      await waitFor(() => {
        expect(useAtCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            pattern: '',
          }),
        );
      });
    });

    it('should handle multiple @ references in a slash command', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/bar.ts', value: 'src/bar.ts' }],
      });

      const text = '/diff @src/foo.ts @src/ba';
      const cursorOffset = text.length;

      await renderCommandCompletionHook(text, cursorOffset);

      await waitFor(() => {
        expect(useAtCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
            pattern: 'src/ba',
          }),
        );
      });
    });

    it('should complete file path and add trailing space', async () => {
      setupMocks({
        atSuggestions: [{ label: 'src/file.txt', value: 'src/file.txt' }],
        slashCompletionRange: {
          completionStart: 0,
          completionEnd: 0,
          getCommandFromSuggestion: () => undefined,
        },
      });

      const { result } = await renderCommandCompletionHook('/cmd @src/fi');

      await waitFor(() => {
        expect(result.current.suggestions.length).toBe(1);
      });

      act(() => {
        result.current.handleAutocomplete(0);
      });

      expect(result.current.textBuffer.text).toBe('/cmd @src/file.txt ');
    });

    // 【補足】`/help ` のように @ を含まない引数位置では SLASH モードのまま（コマンドの引数補完を続ける）であること。
    it('should stay in slash mode when slash command has trailing space but no @', async () => {
      setupMocks({
        slashSuggestions: [{ label: 'help', value: 'help' }],
      });

      const text = '/help ';
      await renderCommandCompletionHook(text);

      await waitFor(() => {
        expect(useSlashCompletion).toHaveBeenLastCalledWith(
          expect.objectContaining({
            enabled: true,
          }),
        );
      });
    });
  });
});

// 【補足】インラインコマンドゴーストの検証。行頭以外（文章の途中など）に `/ext` と打つと、一致するコマンド名の残り
// （'ract-approach'）を薄く先読み表示し、Tab で確定できる機能。行頭の `/` はドロップダウン候補が担当するので出さない。
// ghostCommands は実際の不具合報告に近いコマンド一覧（同じ接頭辞を持つもの、引数補完を持つもの等）。
describe('useCommandCompletion — inline command ghost', () => {
  const mockCommandContext = {} as CommandContext;
  const ghostCommands = [
    { name: 'extract-approach', description: 'extract', kind: 'skill' },
    { name: 'exit', description: 'exit', kind: 'built-in' },
    // A line-start command that owns no argument list — the reported shape.
    // 行頭にあり、引数リストを持たないコマンドです。
    // 報告されたケースに対応します。
    { name: 'note', description: 'note', kind: 'skill' },
    // A line-start command whose arguments are supplied by the dropdown.
    // 行頭にあり、ドロップダウンから引数を取得するコマンドです。
    {
      name: 'add-dir',
      description: 'add dir',
      kind: 'built-in',
      completion: () => [],
    },
    // Same-prefix siblings, the catalog shape from the bug report.
    // 接頭辞が同じコマンドを複数用意し、不具合報告と同じカタログにします。
    { name: 'wcs-engine', description: 'engine', kind: 'skill' },
    { name: 'wcs-engine-mock', description: 'mock', kind: 'skill' },
  ] as unknown as SlashCommand[];

  let ghostResult: ReturnType<typeof useCommandCompletion> & {
    textBuffer: ReturnType<typeof useTextBuffer>;
  };

  // 【補足】ゴースト検証用のテストコンポーネント。上の TestComponent と違い、本物のコマンド一覧（ghostCommands）を渡し、
  // コマンド検索中（commandSearchActive）などのオプションも切り替えられる。
  function GhostTestComponent({
    initialText,
    cursorOffset,
    shellModeActive = false,
    commandSearchActive = false,
    active = true,
  }: {
    initialText: string;
    cursorOffset?: number;
    shellModeActive?: boolean;
    commandSearchActive?: boolean;
    active?: boolean;
  }) {
    const textBuffer = useTextBuffer({
      initialText,
      initialCursorOffset: cursorOffset ?? initialText.length,
      viewport: { width: 80, height: 20 },
      onChange: () => {},
    });
    const completion = useCommandCompletion({
      buffer: textBuffer,
      cwd: '/',
      slashCommands: ghostCommands,
      commandContext: mockCommandContext,
      reverseSearchActive: false,
      commandSearchActive,
      shellModeActive,
      active,
    });
    ghostResult = { ...completion, textBuffer };
    return null;
  }

  const renderGhost = async (
    initialText: string,
    options: {
      cursorOffset?: number;
      shellModeActive?: boolean;
      commandSearchActive?: boolean;
      active?: boolean;
    } = {},
  ) => {
    await renderWithProviders(
      <GhostTestComponent initialText={initialText} {...options} />,
    );
    return {
      get current() {
        return ghostResult;
      },
    };
  };

  /** The ghost suffix as InputPrompt derives it for rendering. */
  // InputPrompt が描画用に求める、補完プレビューの接尾部分です。
  const ghostSuffix = (
    result: ReturnType<typeof useCommandCompletion> & {
      textBuffer: ReturnType<typeof useTextBuffer>;
    },
  ) => {
    const { text } = result.promptCompletion;
    const bufferText = result.textBuffer.text;
    if (!text || !bufferText || !text.startsWith(bufferText)) {
      return '';
    }
    return text.slice(bufferText.length);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】文中の `/extra` に対し、extract-approach の残り 'ct-approach' をゴーストとして出す基本ケース。
  it('offers the remaining command name for a mid-input slash token', async () => {
    const result = await renderGhost('hello /extra');
    expect(ghostSuffix(result.current)).toBe('ct-approach');
  });

  // 【補足】行頭の `/extra` はドロップダウン（SLASH モードの候補一覧）の担当なので、ゴーストは出さない。
  it('leaves a line-start slash to the dropdown', async () => {
    const result = await renderGhost('/extra');
    expect(result.current.completionMode).toBe(CompletionMode.SLASH);
    expect(ghostSuffix(result.current)).toBe('');
  });

  // 【補足】行頭コマンド（/note、引数補完を持たない）の後ろに書いた 2 つ目の `/extra` にはゴーストを出す。
  it('offers a ghost for a second slash token on a command line', async () => {
    const result = await renderGhost('/note /extra');
    expect(result.current.completionMode).toBe(CompletionMode.SLASH);
    expect(ghostSuffix(result.current)).toBe('ct-approach');
  });

  // 【補足】2 つ目のトークンを確定しても、先頭の /note 部分は書き換えないこと。
  it('accepts the second token without disturbing the first command', async () => {
    const result = await renderGhost('/note /extra');

    act(() => {
      result.current.promptCompletion.accept();
    });

    expect(result.current.textBuffer.text).toBe('/note /extract-approach ');
  });

  // 【補足】行頭コマンド（/add-dir）が自分で引数補完を持つ場合、その引数位置の `/extra` はパスかもしれないので
  // ゴーストを出さない（ドロップダウンの引数補完と Tab の取り合いを避ける）。
  it.each([
    ['at the argument position', '/add-dir /extra'],
    ['at argument depth two', '/add-dir ~/proj /extra'],
  ])(
    'shows no ghost when the line-start command owns its arguments %s',
    async (_label, text) => {
      const result = await renderGhost(text);
      expect(result.current.completionMode).toBe(CompletionMode.SLASH);
      expect(ghostSuffix(result.current)).toBe('');
    },
  );

  it('shows no ghost while the dropdown still has rows on screen', async () => {
    // Suggestions land through effects, so last keystroke's rows outlive the
    // synchronous ghost by a render. The dropdown owns Tab in that window.
    // 候補は副作用を通じて更新するため、前のキー入力の候補行は、同期的に更新するプレビューより1回分長く残ります。
    // その間はドロップダウンが Tab を受け取ります。
    setupMocks({
      slashSuggestions: [{ label: '/note copy', value: 'copy' }],
    });
    const result = await renderGhost('/note /extra');

    expect(result.current.showSuggestions).toBe(true);
    expect(ghostSuffix(result.current)).toBe('');
  });

  // 【補足】ドロップダウンの候補を読み込み中の間もゴーストを出さない（後から候補が出て Tab の意味が変わるのを防ぐ）。
  it('shows no ghost while the dropdown is still loading', async () => {
    setupMocks({ isLoading: true });
    const result = await renderGhost('/note /extra');

    expect(ghostSuffix(result.current)).toBe('');
  });

  it('accepts a shared prefix without a trailing space', async () => {
    // wcs-engine-mock still shares the prefix, so the token is not finished.
    // wcs-engine-mock も同じ接頭辞を持つので、トークンはまだ終わっていません。
    const result = await renderGhost('hello /wcs-e');
    expect(ghostSuffix(result.current)).toBe('ngine');

    act(() => {
      result.current.promptCompletion.accept();
    });

    expect(result.current.textBuffer.text).toBe('hello /wcs-engine');
  });

  // 【補足】複数行入力の 2 行目が `/` で始まる場合、それは入力全体の先頭ではないのでゴースト対象になる。
  it('offers a ghost on a continuation line that starts with a slash', async () => {
    const result = await renderGhost('hello\n/extra');
    expect(ghostSuffix(result.current)).toBe('ct-approach');
  });

  // 【補足】確定時はコマンド名の後ろに空白を足し、カーソルをその空白の後ろ（[行, 列]）に移動すること。
  it('accepts into the buffer with a trailing space and the cursor after it', async () => {
    const result = await renderGhost('hello /extra');

    act(() => {
      result.current.promptCompletion.accept();
    });

    expect(result.current.textBuffer.text).toBe('hello /extract-approach ');
    expect(result.current.textBuffer.cursor).toEqual([
      0,
      'hello /extract-approach '.length,
    ]);
  });

  // 【補足】トークンが 2 行目にあっても、正しい位置を置き換えること（行・列とオフセットの変換の確認）。
  it('accepts correctly when the token is on a later line', async () => {
    const result = await renderGhost('hi\nsee /extra');

    act(() => {
      result.current.promptCompletion.accept();
    });

    expect(result.current.textBuffer.text).toBe('hi\nsee /extract-approach ');
  });

  // 【補足】clear()（Esc などでゴーストを消す操作）の後は同じトークンに対して再表示しないが、
  // ユーザーが続けて入力してトークンが変わったら再び表示すること。
  it('hides the ghost after clear() and restores it once the token changes', async () => {
    const result = await renderGhost('hello /extra');
    expect(ghostSuffix(result.current)).toBe('ct-approach');

    act(() => {
      result.current.promptCompletion.clear();
    });
    await waitFor(() => {
      expect(ghostSuffix(result.current)).toBe('');
    });

    act(() => {
      result.current.textBuffer.setText('hello /extrac');
    });
    await waitFor(() => {
      expect(ghostSuffix(result.current)).toBe('t-approach');
    });
  });

  // 【補足】消したトークンを一度削ってから同じ内容を打ち直した場合は、新しい入力とみなしてゴーストを再表示すること。
  it('restores the ghost when the dismissed token is deleted and retyped', async () => {
    const result = await renderGhost('hello /extra');

    act(() => {
      result.current.promptCompletion.clear();
    });
    act(() => {
      result.current.textBuffer.setText('hello /extr');
    });
    act(() => {
      result.current.textBuffer.setText('hello /extra');
    });

    await waitFor(() => {
      expect(ghostSuffix(result.current)).toBe('ct-approach');
    });
  });

  // 【補足】ゴーストを出さない条件の一覧: 一致なし、すでに完全な名前、`/` だけ、直前が区切り文字でない（パスの一部）、
  // シェルモード、コマンド検索中、補完自体が無効。
  it.each([
    ['no prefix match', 'hello /zzz', {}],
    ['an already complete name', 'hello /exit', {}],
    ['a bare slash', 'hello / ', {}],
    ['a slash with no leading separator', 'src/extra', {}],
    ['shell mode', 'hello /extra', { shellModeActive: true }],
    ['command search', 'hello /extra', { commandSearchActive: true }],
    ['completion disabled', 'hello /extra', { active: false }],
  ])('shows no ghost for %s', async (_label, text, options) => {
    const result = await renderGhost(text, options);
    expect(ghostSuffix(result.current)).toBe('');
  });

  it('shows no ghost when the cursor is not at the end of the line', async () => {
    // Cursor sits between "extra" and " world".
    // カーソルは "extra" と " world" の間です。
    const result = await renderGhost('hello /extra world', {
      cursorOffset: 'hello /extra'.length,
    });
    expect(ghostSuffix(result.current)).toBe('');
  });

  // 【補足】行内に @ 補完中のトークンがあり AT モードになっているときは、そちらを優先してゴーストを出さない。
  it('shows no ghost while @ completion owns the input', async () => {
    const result = await renderGhost('hello /extra @src');
    expect(result.current.completionMode).toBe(CompletionMode.AT);
    expect(ghostSuffix(result.current)).toBe('');
  });

  // 【補足】ゴーストはあくまで表示上のプレビューで、確定するまで入力テキスト自体は変わらないこと。
  it('never mutates the buffer before the ghost is accepted', async () => {
    const result = await renderGhost('hello /extra');
    expect(ghostSuffix(result.current)).toBe('ct-approach');
    expect(result.current.textBuffer.text).toBe('hello /extra');
  });
});
