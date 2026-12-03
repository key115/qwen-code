/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderWithProviders } from '../../test-utils/render.js';
import { act } from '@testing-library/react';
import type { InputPromptProps } from './InputPrompt.js';
import { InputPrompt } from './InputPrompt.js';
import type { TextBuffer } from './shared/text-buffer.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as path from 'node:path';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { UseShellHistoryReturn } from '../hooks/useShellHistory.js';
import { useShellHistory } from '../hooks/useShellHistory.js';
import type { UseCommandCompletionReturn } from '../hooks/useCommandCompletion.js';
import {
  useCommandCompletion,
  CompletionMode,
} from '../hooks/useCommandCompletion.js';
import { useInputHistory } from '../hooks/useInputHistory.js';
import { useReverseSearchCompletion } from '../hooks/useReverseSearchCompletion.js';
import { useVoiceInput } from '../hooks/use-voice-input.js';
import {
  useExportCompletion,
  type ExportCompletionResult,
} from '../hooks/useExportCompletion.js';
import * as clipboardUtils from '../utils/clipboardUtils.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { VirtualViewportContext } from '../contexts/VirtualViewportContext.js';
import { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: InputPrompt（ユーザーがメッセージを入力する欄）のうち、
// 補完候補一覧（SuggestionsDisplay）でのマウス操作（ホバー・クリック・カテゴリ選択）が
// 正しい補完ソースへ振り分けられるかを検証する単体テスト。
// 補完ソースは複数ある: 既定（/ コマンドや @ファイルの補完: useCommandCompletion）、
// Ctrl+R の逆方向検索（useReverseSearchCompletion）、/export の形式補完（useExportCompletion）。
// どのモードかによって、マウス操作がどのソースに届くべきかが変わるのが検証の要点。
// InputPrompt 本体の他の挙動は InputPrompt.test.tsx 側で検証している【推測】。

// Capture the props handed to SuggestionsDisplay so we can drive the mouse
// hover/select callbacks directly, without simulating raw SGR mouse bytes.
//
// 日本語
// SuggestionsDisplay に渡された props を捕まえておき、生の SGR マウスバイト列を
// 模擬しなくても、マウスのホバー/選択コールバックを直接呼び出せるようにする。
// 【補足】vi.mock のファクトリから参照するので vi.hoisted() で作る。SuggestionsDisplay は
// props を記録して何も描画しない（null を返す）偽物に差し替える。
const captured = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}));

vi.mock('./SuggestionsDisplay.js', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    SuggestionsDisplay: (props: Record<string, unknown>) => {
      captured.props = props;
      return null;
    },
  };
});

// 【補足】InputPrompt が使う各種フック・Context をまとめてモック化する。
// 入力履歴・補完・音声入力・クリップボード・UI 状態・エージェント表示・バックグラウンドタスク
// などを固定値にして、テスト対象である「マウス操作の振り分け」だけに集中できるようにしている。
vi.mock('../hooks/useShellHistory.js');
vi.mock('../hooks/useCommandCompletion.js');
vi.mock('../hooks/useInputHistory.js');
vi.mock('../hooks/useReverseSearchCompletion.js');
vi.mock('../hooks/use-voice-input.js');
vi.mock('../hooks/useExportCompletion.js');
vi.mock('../utils/clipboardUtils.js');
vi.mock('../contexts/UIStateContext.js', () => ({
  useUIState: vi.fn(() => ({ isFeedbackDialogOpen: false, messageQueue: [] })),
}));
vi.mock('../contexts/UIActionsContext.js', () => ({
  useUIActions: vi.fn(() => ({
    handleRetryLastPrompt: vi.fn(),
    temporaryCloseFeedbackDialog: vi.fn(),
    popAllQueuedMessages: vi.fn(() => null),
    invalidateSubmittedPromptProvenance: vi.fn(),
  })),
}));
vi.mock('../contexts/AgentViewContext.js', () => ({
  useAgentViewState: vi.fn(() => ({
    activeView: 'main',
    agents: new Map(),
    agentShellFocused: false,
    agentInputBufferText: '',
    agentTabBarFocused: false,
    agentApprovalModes: new Map(),
  })),
  useAgentViewActions: vi.fn(() => ({ setAgentTabBarFocused: vi.fn() })),
}));
vi.mock('../contexts/BackgroundTaskViewContext.js', () => ({
  useBackgroundTaskViewState: vi.fn(() => ({
    entries: [],
    selectedIndex: 0,
    dialogMode: 'closed',
    dialogOpen: false,
    pillFocused: false,
  })),
  useBackgroundTaskViewActions: vi.fn(() => ({
    setPillFocused: vi.fn(),
    setLivePanelFocused: vi.fn(),
    setLivePanelSelectedIndex: vi.fn(),
  })),
}));

const mockSlashCommands: SlashCommand[] = [];

describe('InputPrompt suggestion mouse routing', () => {
  let props: InputPromptProps;
  let mockBuffer: TextBuffer;
  let mockCommandCompletion: UseCommandCompletionReturn;

  // 【補足】入力欄のテキストバッファ（TextBuffer: 入力中の文字列・カーソル位置・編集操作を持つ）
  // の偽物を作るヘルパー。InputPrompt が呼ぶメソッドを vi.fn() で一通り用意している。
  const makeBuffer = (text: string): TextBuffer =>
    ({
      text,
      cursor: [0, text.length],
      lines: [text],
      setText: vi.fn(),
      replaceRangeByOffset: vi.fn(),
      viewportVisualLines: [text],
      allVisualLines: [text],
      visualCursor: [0, text.length],
      visualScrollRow: 0,
      handleInput: vi.fn(),
      move: vi.fn(),
      moveToOffset: vi.fn(),
      killLineRight: vi.fn(),
      killLineLeft: vi.fn(),
      openInExternalEditor: vi.fn(),
      newline: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      backspace: vi.fn(),
      preferredCol: null,
      selectionAnchor: null,
      insert: vi.fn(),
      del: vi.fn(),
      replaceRange: vi.fn(),
      deleteWordLeft: vi.fn(),
      deleteWordRight: vi.fn(),
      visualToLogicalMap: [[0, 0]],
    }) as unknown as TextBuffer;

  // 【補足】各テストの前に、捕まえた props とモックをリセットし、既定の状態を組み立てる。
  // 入力は '/sk'（スラッシュコマンド入力途中）で、既定の補完候補は 'skills'（選択すると
  // 即送信される submitOnAccept: true の末端コマンド）と 'stats'（サブコマンドを持つ想定の
  // 非末端コマンド）の 2 つ。逆方向検索と /export 補完は既定では非表示。
  beforeEach(() => {
    captured.props = null;
    vi.clearAllMocks();

    mockBuffer = makeBuffer('/sk');
    vi.mocked(useShellHistory).mockReturnValue({
      history: [],
      addCommandToHistory: vi.fn(),
      getPreviousCommand: vi.fn().mockReturnValue(null),
      getNextCommand: vi.fn().mockReturnValue(null),
      resetHistoryPosition: vi.fn(),
    } as UseShellHistoryReturn);

    mockCommandCompletion = {
      suggestions: [
        { label: 'skills', value: 'skills', submitOnAccept: true },
        { label: 'stats', value: 'stats' },
      ],
      activeSuggestionIndex: 0,
      isLoadingSuggestions: false,
      showSuggestions: true,
      visibleStartIndex: 0,
      isPerfectMatch: false,
      midInputGhostText: null,
      completionMode: CompletionMode.SLASH,
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      resetCompletionState: vi.fn(),
      dismissCompletion: vi.fn(),
      setActiveSuggestionIndex: vi.fn(),
      setShowSuggestions: vi.fn(),
      handleAutocomplete: vi.fn(),
      activeCategory: 'all',
      availableCategories: ['all', 'file', 'session'],
      switchCategory: vi.fn(),
      selectCategory: vi.fn(),
    } as unknown as UseCommandCompletionReturn;
    vi.mocked(useCommandCompletion).mockReturnValue(mockCommandCompletion);

    vi.mocked(useInputHistory).mockReturnValue({
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      handleSubmit: vi.fn(),
      resetHistoryNav: vi.fn(),
    });
    vi.mocked(useReverseSearchCompletion).mockReturnValue({
      suggestions: [],
      activeSuggestionIndex: -1,
      visibleStartIndex: 0,
      showSuggestions: false,
      isLoadingSuggestions: false,
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      handleAutocomplete: vi.fn(),
      resetCompletionState: vi.fn(),
      setActiveSuggestionIndex: vi.fn(),
    });
    vi.mocked(useVoiceInput).mockReturnValue({
      status: 'idle',
      interimText: '',
      audioLevel: 0,
      handleKeypress: vi.fn(() => false),
    });
    vi.mocked(useExportCompletion).mockReturnValue({
      shouldShowSuggestions: false,
      suggestionDisplayProps: null,
      handleExportInput: vi.fn(() => false),
      reset: vi.fn(),
      markNextTextChangeAsUserInput: vi.fn(),
      navigatedRef: { current: false },
      navigatedTextRef: { current: '' },
    } as ExportCompletionResult);

    props = {
      buffer: mockBuffer,
      onSubmit: vi.fn(),
      userMessages: [],
      onClearScreen: vi.fn(),
      config: {
        getProjectRoot: () => path.join('test', 'project'),
        getTargetDir: () => path.join('test', 'project', 'src'),
        getVimMode: () => false,
        getFastModel: () => undefined,
        getWorkspaceContext: () => ({
          getDirectories: () => ['/test/project/src'],
        }),
      } as unknown as Config,
      slashCommands: mockSlashCommands,
      commandContext: createMockCommandContext() as CommandContext,
      shellModeActive: false,
      setShellModeActive: vi.fn(),
      approvalMode: ApprovalMode.DEFAULT,
      inputWidth: 80,
      suggestionsWidth: 80,
      focus: true,
      placeholder: '  Type your message or @path/to/file',
    };
  });

  // 【補足】既定ソースの補完表示時、SuggestionsDisplay にクリック（onSelectIndex）と
  // ホバー（onHoverIndex）のハンドラー関数が渡されること。
  it('passes the default-source mouse handlers to SuggestionsDisplay', () => {
    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    expect(captured.props).not.toBeNull();
    expect(typeof captured.props!['onSelectIndex']).toBe('function');
    expect(typeof captured.props!['onHoverIndex']).toBe('function');
    unmount();
  });

  // 【補足】カテゴリ選択と、展開表示中の候補（長い候補を全文表示する状態: expandedIndex）の
  // 解除を検証する。手順:
  //   1. Ctrl+R（\x12）で逆方向検索に入る → 検索中はカテゴリ選択ハンドラーなし
  //   2. → キー（\u001B[C）で長い候補を展開 → expandedIndex が 0
  //   3. 候補 0 をクリック → 検索を確定・終了しても展開状態はまだ 0
  //   4. 既定ソースのカテゴリ 'session' を選択 → selectCategory が呼ばれ、展開が解除（-1）される
  // 展開が残ったままだと、カテゴリを切り替えた後の別の候補が意図せず全文表示されてしまう。
  it('routes category selection and clears an expanded suggestion', async () => {
    const selectCategory = vi.fn();
    (
      mockCommandCompletion as UseCommandCompletionReturn & {
        selectCategory: typeof selectCategory;
      }
    ).selectCategory = selectCategory;
    vi.mocked(useReverseSearchCompletion).mockReturnValue({
      suggestions: [
        {
          label: 'long search result',
          value: 'x'.repeat(200),
        },
      ],
      activeSuggestionIndex: 0,
      visibleStartIndex: 0,
      showSuggestions: true,
      isLoadingSuggestions: false,
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      handleAutocomplete: vi.fn(),
      resetCompletionState: vi.fn(),
      setActiveSuggestionIndex: vi.fn(),
    });

    const { stdin, unmount } = renderWithProviders(<InputPrompt {...props} />);
    expect(captured.props).not.toBeNull();

    await act(async () => {
      stdin.write('\x12');
      await Promise.resolve();
    });
    expect(captured.props!['onSelectCategory']).toBeUndefined();

    await act(async () => {
      stdin.write('\u001B[C');
      await Promise.resolve();
    });
    expect(captured.props!['expandedIndex']).toBe(0);

    act(() => {
      (captured.props!['onSelectIndex'] as (index: number) => void)(0);
    });
    expect(captured.props!['expandedIndex']).toBe(0);

    act(() => {
      (captured.props!['onSelectCategory'] as (category: 'session') => void)(
        'session',
      );
    });

    expect(selectCategory).toHaveBeenCalledWith('session');
    expect(captured.props!['expandedIndex']).toBe(-1);
    unmount();
  });

  // 【補足】非同期の競合（レースコンディション）の検証。手順:
  //   1. 貼り付けキー（Windows は Alt+V、それ以外は Ctrl+V = \x16）でクリップボード読み取りを開始。
  //      読み取りは resolveRead を呼ぶまで完了しない Promise にしてある
  //   2. Ctrl+R で逆方向検索に入り、候補をマウスでクリックして確定（バッファ全体が置き換わる）
  //   3. その後にクリップボード読み取りが完了しても、その内容をバッファに挿入しないこと
  // 挿入してしまうと、呼び出した過去のプロンプトに古い貼り付け内容が混ざってしまう。
  // `await Promise.resolve()` を act 内で重ねるのは、Promise の後続処理（マイクロタスク）を
  // 消化させて状態更新を反映するため。
  it('drops a clipboard read that resolves after a mouse suggestion accept', async () => {
    let resolveRead: (value: string | null) => void = () => {};
    vi.mocked(clipboardUtils.clipboardHasImage).mockResolvedValue(false);
    vi.mocked(clipboardUtils.readClipboardText).mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const reverseSearchCompletion = {
      suggestions: [{ label: 'recalled prompt', value: 'recalled prompt' }],
      activeSuggestionIndex: 0,
      visibleStartIndex: 0,
      showSuggestions: true,
      isLoadingSuggestions: false,
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      // The reverse-search accept replaces the buffer wholesale.
      // 逆方向検索で確定すると、バッファ全体が置き換えられる。
      handleAutocomplete: vi.fn(() => mockBuffer.setText('recalled prompt')),
      resetCompletionState: vi.fn(),
      setActiveSuggestionIndex: vi.fn(),
    };
    vi.mocked(useReverseSearchCompletion).mockReturnValue(
      reverseSearchCompletion,
    );

    const { stdin, unmount } = renderWithProviders(<InputPrompt {...props} />);
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      stdin.write(process.platform === 'win32' ? '\x1Bv' : '\x16');
      await Promise.resolve();
    });
    await act(async () => {
      stdin.write('\x12');
      await Promise.resolve();
    });
    expect(captured.props).not.toBeNull();

    act(() => {
      (captured.props!['onSelectIndex'] as (index: number) => void)(0);
    });
    expect(reverseSearchCompletion.handleAutocomplete).toHaveBeenCalledWith(0);

    await act(async () => {
      resolveRead('clipboard payload');
      await Promise.resolve();
      await Promise.resolve();
    });

    // The accept replaced the buffer, so the late read must not land in the
    // recalled entry.
    // 確定によってバッファが置き換わったので、遅れて届いた読み取り結果が
    // 呼び出した項目に入ってはいけない。
    expect(mockBuffer.insert).not.toHaveBeenCalledWith(
      'clipboard payload',
      expect.anything(),
    );
    unmount();
  });

  // 【補足】以下 2 件: 補完候補のマウス操作を有効にするか（mouseEnabled）の判定。
  // 設定が未指定なら起動時に確定した VP（仮想ビューポート）の有効/無効に従い、
  // VP が有効でも ui.mouseTracking: false ならマウスは無効にする。
  it('uses the startup VP decision for suggestion mouse when the raw setting is unset', () => {
    const { unmount } = renderWithProviders(
      <VirtualViewportContext.Provider value={true}>
        <InputPrompt {...props} />
      </VirtualViewportContext.Provider>,
    );
    expect(captured.props).not.toBeNull();
    expect(captured.props!['mouseEnabled']).toBe(true);
    unmount();
  });

  it('disables suggestion mouse when ui.mouseTracking is false despite VP being on', () => {
    const ui = { ui: { useTerminalBuffer: true, mouseTracking: false } };
    const settingsNoMouse = new LoadedSettings(
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: ui, originalSettings: ui },
      { path: '', settings: {}, originalSettings: {} },
      true,
      new Set(),
    );
    const { unmount } = renderWithProviders(<InputPrompt {...props} />, {
      settings: settingsNoMouse,
    });
    expect(captured.props).not.toBeNull();
    expect(captured.props!['mouseEnabled']).toBe(false);
    unmount();
  });

  // 【補足】候補にホバーすると、既定ソースの選択中インデックスが更新されること
  // （キーボードの↑↓と同じく、ハイライトが移動する）。
  it('hovering a suggestion updates the active index on the default source', () => {
    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    act(() => {
      (captured.props!['onHoverIndex'] as (i: number) => void)(1);
    });
    expect(mockCommandCompletion.setActiveSuggestionIndex).toHaveBeenCalledWith(
      1,
    );
    unmount();
  });

  // 【補足】末端コマンド（submitOnAccept: true の /skills）をクリックすると、Enter と同様に
  // 補完した上で即座に送信（onSubmit）されること。送信オプションの中身まで確認している。
  it('clicking a leaf command auto-submits it (submitOnAccept), matching Enter', () => {
    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    act(() => {
      (captured.props!['onSelectIndex'] as (i: number) => void)(0);
    });
    expect(mockCommandCompletion.handleAutocomplete).toHaveBeenCalledWith(0);
    expect(props.onSubmit).toHaveBeenCalledWith('/skills', {
      deferUntilIdle: false,
      submittedPrompt: '/skills',
      displayText: '/skills',
      humanInput: { text: '/skills' },
    });
    unmount();
  });

  // 【補足】非末端の候補（/stats）をクリックした場合は補完だけ行い、送信はしないこと
  // （続けてサブコマンドや引数を入力できるようにするため）。
  it('clicking a non-leaf suggestion accepts without submitting', () => {
    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    act(() => {
      (captured.props!['onSelectIndex'] as (i: number) => void)(1);
    });
    expect(mockCommandCompletion.handleAutocomplete).toHaveBeenCalledWith(1);
    expect(props.onSubmit).not.toHaveBeenCalled();
    unmount();
  });

  it('routes hover/select to the command-search source while command search is active', async () => {
    // Ctrl+R (not in shell mode) enters command search. The mouse handlers
    // must then drive the command-search completion (not the default
    // completion), and a click must accept + reset it and exit search mode.
    // シェルモードでないときの Ctrl+R はコマンド検索に入る。その間、マウスハンドラーは
    // 既定の補完ではなくコマンド検索の補完を操作しなければならず、クリックしたら
    // 確定・リセットした上で検索モードを抜けなければならない。
    const searchCompletion = {
      suggestions: [
        { label: 'first cmd', value: 'first cmd' },
        { label: 'second cmd', value: 'second cmd' },
      ],
      activeSuggestionIndex: 0,
      visibleStartIndex: 0,
      showSuggestions: true,
      isLoadingSuggestions: false,
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      handleAutocomplete: vi.fn(),
      resetCompletionState: vi.fn(),
      setActiveSuggestionIndex: vi.fn(),
    };
    vi.mocked(useReverseSearchCompletion).mockReturnValue(searchCompletion);

    const { stdin, unmount } = renderWithProviders(<InputPrompt {...props} />);
    // Enter command-search mode (Ctrl+R).
    // コマンド検索モードに入る（Ctrl+R）。
    await act(async () => {
      stdin.write('\x12');
      await Promise.resolve();
    });
    expect(captured.props!['onSelectCategory']).toBeUndefined();

    // Hover routes to the command-search source, not the default completion.
    // ホバーは既定の補完ではなく、コマンド検索のソースへ振り分けられる。
    act(() => {
      (captured.props!['onHoverIndex'] as (i: number) => void)(1);
    });
    expect(searchCompletion.setActiveSuggestionIndex).toHaveBeenCalledWith(1);
    expect(
      mockCommandCompletion.setActiveSuggestionIndex,
    ).not.toHaveBeenCalled();

    // Clicking accepts via the command-search source, resets it, and exits
    // search mode (so the UI can't get stuck in search after a click).
    // クリックするとコマンド検索のソースで確定し、それをリセットして検索モードを抜ける
    // （クリック後に UI が検索モードのまま抜けられなくなることを防ぐ）。
    act(() => {
      (captured.props!['onSelectIndex'] as (i: number) => void)(1);
    });
    expect(searchCompletion.handleAutocomplete).toHaveBeenCalledWith(1);
    expect(searchCompletion.resetCompletionState).toHaveBeenCalled();
    expect(mockCommandCompletion.handleAutocomplete).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】シェルモード（! で入る、シェルコマンドを直接打つモード）中の Ctrl+R は
  // シェル履歴の逆方向検索になる。その間はカテゴリ（all / file / session）の概念がないので、
  // カテゴリ選択ハンドラーを渡さないこと。
  it('omits category selection while shell reverse search is active', async () => {
    props.shellModeActive = true;
    vi.mocked(useReverseSearchCompletion).mockReturnValue({
      suggestions: [{ label: 'history', value: 'history' }],
      activeSuggestionIndex: 0,
      visibleStartIndex: 0,
      showSuggestions: true,
      isLoadingSuggestions: false,
      navigateUp: vi.fn(),
      navigateDown: vi.fn(),
      handleAutocomplete: vi.fn(),
      resetCompletionState: vi.fn(),
      setActiveSuggestionIndex: vi.fn(),
    });

    const { stdin, unmount } = renderWithProviders(<InputPrompt {...props} />);
    await act(async () => {
      stdin.write('\x12');
      await Promise.resolve();
    });

    expect(captured.props!['onSelectCategory']).toBeUndefined();
    unmount();
  });

  // 【補足】/export の形式補完（md 等）が表示中は、カテゴリ選択・ホバー・クリックの
  // いずれのマウスハンドラーも渡さないこと（この補完はマウス操作に対応していないため【推測】）。
  it('omits category mouse handlers while export completion is active', () => {
    vi.mocked(useExportCompletion).mockReturnValue({
      shouldShowSuggestions: true,
      suggestionDisplayProps: {
        suggestions: [{ label: 'md', value: 'md' }],
        activeIndex: 0,
        isLoading: false,
        scrollOffset: 0,
      },
      handleExportInput: vi.fn(() => false),
      reset: vi.fn(),
      markNextTextChangeAsUserInput: vi.fn(),
      navigatedRef: { current: false },
      navigatedTextRef: { current: '' },
    } as ExportCompletionResult);

    const { unmount } = renderWithProviders(<InputPrompt {...props} />);

    expect(captured.props!['onSelectCategory']).toBeUndefined();
    expect(captured.props!['onHoverIndex']).toBeUndefined();
    expect(captured.props!['onSelectIndex']).toBeUndefined();
    unmount();
  });

  it('clicking an @folder suggestion dismisses the completion so the dropdown stays closed', () => {
    // @-mention mode showing a directory suggestion: accepting a folder appends
    // no trailing space, so the @ pattern would re-match and re-open the
    // dropdown unless the completion is explicitly dismissed.
    // @メンション（ファイル参照）モードでディレクトリ候補を表示している場合。フォルダを
    // 確定しても末尾に空白が付かないので、明示的に補完を閉じない限り @ のパターンが
    // 再びマッチしてドロップダウンが開き直ってしまう。
    mockBuffer = makeBuffer('@src');
    props.buffer = mockBuffer;
    vi.mocked(useCommandCompletion).mockReturnValue({
      ...mockCommandCompletion,
      completionMode: CompletionMode.AT,
      suggestions: [{ label: 'src/', value: 'src/', isDirectory: true }],
    } as unknown as UseCommandCompletionReturn);

    const { unmount } = renderWithProviders(<InputPrompt {...props} />);
    act(() => {
      (captured.props!['onSelectIndex'] as (i: number) => void)(0);
    });
    expect(mockCommandCompletion.handleAutocomplete).toHaveBeenCalledWith(0);
    expect(mockCommandCompletion.dismissCompletion).toHaveBeenCalled();
    expect(props.onSubmit).not.toHaveBeenCalled();
    unmount();
  });
});
