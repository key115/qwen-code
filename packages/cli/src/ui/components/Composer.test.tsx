/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <Composer />（Composer.tsx）のテスト。
// Composer は画面下部の「入力エリア一式」をまとめるコンテナで、処理中インジケーター（LoadingIndicator）、
// キュー済みメッセージ、フィードバックダイアログ、拡張機能（mod）のバンド表示、入力欄（InputPrompt）、
// フッター（Footer）を状態に応じて並べる。
// 子コンポーネントはすべて「名前だけを表示する」モックに置き換え、Composer が
// 「どの子を・どの順で・どの props で」描画するかだけを lastFrame() の文字列で検証する。
// 状態は UIStateContext / UIActionsContext / ConfigContext の Provider で注入する。
import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { Composer } from './Composer.js';
import { InputPrompt } from './InputPrompt.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
// Mock VimModeContext hook
// VimModeContext のフックをモックする。
vi.mock('../contexts/VimModeContext.js', () => ({
  useVimModeState: vi.fn(() => ({
    vimEnabled: false,
    vimMode: 'NORMAL',
  })),
  useVimModeActions: vi.fn(() => ({
    toggleVimEnabled: vi.fn(),
    setVimMode: vi.fn(),
  })),
  useVimMode: vi.fn(() => ({
    vimEnabled: false,
    vimMode: 'NORMAL',
    toggleVimEnabled: vi.fn(),
    setVimMode: vi.fn(),
  })),
}));
import { ApprovalMode, type Config } from '@qwen-code/qwen-code-core';
import { MessageType, StreamingState } from '../types.js';

// Mock child components
// 子コンポーネントをモックする。
// 【補足】LoadingIndicator のモックは受け取った props を文字列として表示するので、
// Composer が正しい値（読み込みフレーズ、トークン数など）を渡しているかを画面の文字列で確認できる。
vi.mock('./LoadingIndicator.js', () => ({
  LoadingIndicator: ({
    currentLoadingPhrase,
    candidatesTokens,
    taskStartTokens,
    taskStartStreamingChars,
    showResponseTokensPerSecond,
  }: {
    currentLoadingPhrase?: string;
    candidatesTokens?: number;
    taskStartTokens?: number;
    taskStartStreamingChars?: number;
    showResponseTokensPerSecond?: boolean;
  }) => (
    <Text>
      LoadingIndicator
      {currentLoadingPhrase ? `: ${currentLoadingPhrase}` : ''}
      {typeof candidatesTokens === 'number' ? `: ${candidatesTokens}` : ''}
      {typeof taskStartTokens === 'number' ? `: start ${taskStartTokens}` : ''}
      {typeof taskStartStreamingChars === 'number'
        ? `: chars ${taskStartStreamingChars}`
        : ''}
      {showResponseTokensPerSecond ? ': show t/s' : ''}
    </Text>
  ),
}));

vi.mock('./ContextSummaryDisplay.js', () => ({
  ContextSummaryDisplay: () => <Text>ContextSummaryDisplay</Text>,
}));

vi.mock('./AutoAcceptIndicator.js', () => ({
  AutoAcceptIndicator: () => <Text>AutoAcceptIndicator</Text>,
}));

vi.mock('./ShellModeIndicator.js', () => ({
  ShellModeIndicator: () => <Text>ShellModeIndicator</Text>,
}));

vi.mock('./InputPrompt.js', () => ({
  InputPrompt: vi.fn(() => <Text>InputPrompt</Text>),
  calculatePromptWidths: vi.fn(() => ({
    inputWidth: 80,
    suggestionsWidth: 40,
    containerWidth: 84,
  })),
}));

vi.mock('./Footer.js', () => ({
  Footer: () => <Text>Footer</Text>,
}));

vi.mock('./QueuedMessageDisplay.js', () => ({
  QueuedMessageDisplay: ({ messageQueue }: { messageQueue: string[] }) => {
    if (messageQueue.length === 0) {
      return null;
    }
    return (
      <>
        {messageQueue.map((message, index) => (
          <Text key={index}>{message}</Text>
        ))}
      </>
    );
  },
}));

// 【補足】拡張機能（mod）が入力欄の上に表示する帯（band）の内容を、テストごとに差し替えられるようにする。
// vi.hoisted で作るのは、巻き上げられる vi.mock ファクトリから参照するため。
const modBand = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../hooks/use-mod-band.js', () => ({
  useModBand: () => modBand.current,
}));

vi.mock('../FeedbackDialog.js', () => ({
  FeedbackDialog: () => <Text>FeedbackDialog</Text>,
}));

// Mock contexts
// コンテキストをモックする。
vi.mock('../contexts/OverflowContext.js', () => ({
  OverflowProvider: ({ children }: { children: React.ReactNode }) => children,
}));

// Create mock context providers
// モックのコンテキスト Provider に渡す値を作る。
// 【補足】UIState は画面全体の状態（ストリーミング状態、入力中か、履歴など）。テストに必要な既定値を並べ、
// overrides で個別に変える。
const createMockUIState = (overrides: Partial<UIState> = {}): UIState =>
  ({
    streamingState: null,
    contextFileNames: [],
    showAutoAcceptIndicator: ApprovalMode.DEFAULT,
    messageQueue: [],
    constrainHeight: false,
    isInputActive: true,
    isConfigInitialized: true,
    buffer: { text: '' },
    history: [],
    inputWidth: 80,
    suggestionsWidth: 40,
    userMessages: [],
    slashCommands: [],
    commandContext: null,
    shellModeActive: false,
    isFocused: true,
    thought: null,
    currentLoadingPhrase: '',
    elapsedTime: 0,
    ctrlCPressedOnce: false,
    ctrlDPressedOnce: false,
    showEscapePrompt: false,
    ideContextState: null,
    memoryFileCount: 0,
    showToolDescriptions: false,
    sessionStats: {
      lastPromptTokenCount: 0,
      sessionTokenCount: 0,
      totalPrompts: 0,
    },
    branchName: 'main',
    debugMessage: '',
    nightly: false,
    isTrustedFolder: true,
    taskStartTokens: 0,
    taskStartStreamingChars: 0,
    responseCandidateTokens: 0,
    streamingResponseLengthRef: { current: 0 },
    voiceMicWarnedStatusRef: { current: null },
    isReceivingContent: false,
    pendingLlmHistoryItems: [],
    terminalWidth: 80,
    ...overrides,
  }) as UIState;

const createMockUIActions = (): UIActions =>
  ({
    handleFinalSubmit: vi.fn(),
    handleRetryLastPrompt: vi.fn(),
    handleClearScreen: vi.fn(),
    setShellModeActive: vi.fn(),
    onEscapePromptChange: vi.fn(),
    vimHandleInput: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

// 【補足】Composer が参照する Config のメソッドだけを持つモック。
const createMockConfig = (overrides = {}) => ({
  getAuthType: vi.fn(() => 'openai'),
  getModel: vi.fn(() => 'gemini-1.5-pro'),
  getTargetDir: vi.fn(() => '/test/dir'),
  getDebugMode: vi.fn(() => false),
  getAccessibility: vi.fn(() => ({})),
  getShowResponseTokensPerSecond: vi.fn(() => false),
  getMcpServers: vi.fn(() => ({})),
  getBlockedMcpServers: vi.fn(() => []),
  ...overrides,
});

// 【補足】3 つの Context Provider で Composer を包むラッパー。showComposer=false のときは代わりに
// 認証ダイアログ風のテキストを出す（再描画で Composer がアンマウントされる状況を作るため）。
function ComposerOwner({
  uiState,
  config,
  uiActions,
  showComposer,
}: {
  uiState: UIState;
  config: ReturnType<typeof createMockConfig>;
  uiActions: UIActions;
  showComposer: boolean;
}) {
  return (
    <ConfigContext.Provider value={config as unknown as Config}>
      <UIStateContext.Provider value={uiState}>
        <UIActionsContext.Provider value={uiActions}>
          {showComposer ? <Composer /> : <Text>Auth dialog</Text>}
        </UIActionsContext.Provider>
      </UIStateContext.Provider>
    </ConfigContext.Provider>
  );
}

// 【補足】JSX 要素を作るだけの関数と、それを render する関数。rerender で同じ要素を再描画するテストのために分けている。
const composerElement = (
  uiState: UIState,
  config = createMockConfig(),
  uiActions = createMockUIActions(),
  showComposer = true,
) => (
  <ComposerOwner
    uiState={uiState}
    config={config}
    uiActions={uiActions}
    showComposer={showComposer}
  />
);

const renderComposer = (
  uiState: UIState,
  config = createMockConfig(),
  uiActions = createMockUIActions(),
) => render(composerElement(uiState, config, uiActions));

describe('Composer', () => {
  // 【補足】フッターの表示条件のテスト。
  describe('Footer Display', () => {
    it('renders Footer by default', () => {
      const uiState = createMockUIState();

      const { lastFrame } = renderComposer(uiState);

      // Smoke check that the Footer renders
      // Footer が描画されることの簡易確認（スモークチェック）。
      expect(lastFrame()).toContain('Footer');
    });

    it('renders the startup footer while config initialization is pending', () => {
      // Footer is the sole production consumer of useConfigInitMessage, which
      // returns a message only while isConfigInitialized is false. Gating the
      // footer on isInputActive alone makes the two windows disjoint, so
      // startup would show no progress feedback at all.
      // 日本語
      // 本番コードで useConfigInitMessage を使うのは Footer だけで、このフックは isConfigInitialized が false の
      // 間だけメッセージを返す。Footer の表示条件を isInputActive だけにすると、2 つの期間が重ならなくなり、
      // 起動中に進捗表示が一切出なくなってしまう。
      const uiState = createMockUIState({
        isInputActive: false,
        isConfigInitialized: false,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).toContain('Footer');
      // The race this change closes must stay closed: no input before init.
      // この変更で塞いだ競合は塞がったままであること: 初期化完了前に入力欄を出さない。
      expect(lastFrame()).not.toContain('InputPrompt');
    });

    it('keeps the footer hidden when input is inactive and initialization is done', () => {
      const uiState = createMockUIState({
        isInputActive: false,
        isConfigInitialized: true,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).not.toContain('Footer');
    });
  });

  // 【補足】LLM 応答中などに表示される処理中インジケーターのテスト。
  describe('Loading Indicator', () => {
    it('renders LoadingIndicator without phrase when none is set', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        currentLoadingPhrase: undefined,
        elapsedTime: 1500,
      });

      const { lastFrame } = renderComposer(uiState);

      const output = lastFrame();
      expect(output).toContain('LoadingIndicator: 0: start 0: chars 0');
    });

    // 【補足】「ユーザー確認待ち」のような状態を示すフレーズは、古いアクセシビリティ設定（読み込みフレーズ無効）
    // に関係なく必ず渡す。ユーザーが操作すべきことを伝える重要な情報だから。
    it('forwards explicit status phrases like waiting confirmation regardless of legacy accessibility flags', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.WaitingForConfirmation,
        currentLoadingPhrase: 'Waiting for user confirmation...',
        elapsedTime: 1500,
      });
      const config = createMockConfig({
        getAccessibility: vi.fn(() => ({ enableLoadingPhrases: false })),
      });

      const { lastFrame } = renderComposer(uiState, config);

      expect(lastFrame()).toContain(
        'LoadingIndicator: Waiting for user confirmation...',
      );
    });

    // 【補足】応答トークン数・開始時トークン数・文字数と、トークン/秒表示の設定が LoadingIndicator にそのまま渡ること。
    it('passes the response token rate setting to LoadingIndicator', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        currentLoadingPhrase: undefined,
        responseCandidateTokens: 550,
        taskStartTokens: 500,
        taskStartStreamingChars: 200,
      });
      const config = createMockConfig({
        getShowResponseTokensPerSecond: vi.fn(() => true),
      });

      const { lastFrame } = renderComposer(uiState, config);

      expect(lastFrame()).toContain('LoadingIndicator');
      expect(lastFrame()).toContain(': 550: start 500: chars 200');
      expect(lastFrame()).toContain(': show t/s');
    });

    // ─── Narrow-terminal suppression (suppressBottomLoadingIndicator) ───
    // The indicator is hidden only when actively Responding on a terminal
    // ≤ 30 cols wide. WaitingForConfirmation must NEVER be suppressed.
    // 日本語
    // ─── 狭い端末での非表示（suppressBottomLoadingIndicator）───
    // インジケーターを隠すのは、幅 30 列以下の端末で応答中（Responding）のときだけ。
    // 確認待ち（WaitingForConfirmation）は決して隠してはいけない。

    it('hides LoadingIndicator when Responding on a 30-col terminal', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        terminalWidth: 30,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).not.toContain('LoadingIndicator');
    });

    it('hides LoadingIndicator when Responding on a 25-col terminal', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        terminalWidth: 25,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).not.toContain('LoadingIndicator');
    });

    it('preserves "esc to cancel" fallback when LoadingIndicator is suppressed', () => {
      // Even when the full LoadingIndicator is hidden on ultra-narrow
      // terminals, the cancel affordance must remain so users can abort.
      // 日本語
      // 極端に狭い端末で LoadingIndicator 全体を隠す場合でも、ユーザーが中断できるよう
      // キャンセルの案内（Esc to cancel）は残さなければならない。
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        terminalWidth: 25,
      });

      const { lastFrame } = renderComposer(uiState);

      const output = lastFrame();
      expect(output).not.toContain('LoadingIndicator');
      expect(output).toContain('Esc to cancel');
    });

    it('does not render the esc fallback once the full indicator is visible', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        terminalWidth: 31,
      });

      const { lastFrame } = renderComposer(uiState);

      const output = lastFrame();
      expect(output).toContain('LoadingIndicator');
      // The minimal fallback string only appears when the full indicator is
      // suppressed — when LoadingIndicator renders, it owns the cancel hint.
      // 日本語
      // 最小限の代替文字列は、インジケーター全体が隠されたときだけ現れる。LoadingIndicator が描画されるときは
      // キャンセルの案内はそちらが担当する。
      expect(output).not.toContain('Esc to cancel');
    });

    // 【補足】コマンドのキャンセルが禁止されている間は、狭い端末用の「Esc to cancel」も出さない（できない操作を案内しない）。
    it('hides the narrow cancel hint while command cancellation is blocked', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        terminalWidth: 25,
        commandCancellationBlocked: true,
      });

      expect(renderComposer(uiState).lastFrame()).not.toContain(
        'Esc to cancel',
      );
    });

    it('shows LoadingIndicator when Responding on a 31-col terminal', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.Responding,
        terminalWidth: 31,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).toContain('LoadingIndicator');
    });

    it('shows LoadingIndicator when WaitingForConfirmation even on a 25-col terminal', () => {
      // Confirmation prompts must remain visible regardless of width — the
      // user needs to see something is awaiting their input.
      // 日本語
      // 確認プロンプトは幅に関係なく見えていなければならない。ユーザーは何かが自分の入力を待っていると知る必要がある。
      const uiState = createMockUIState({
        streamingState: StreamingState.WaitingForConfirmation,
        terminalWidth: 25,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).toContain('LoadingIndicator');
    });

    it('renders LoadingIndicator during WaitingForConfirmation', () => {
      const uiState = createMockUIState({
        streamingState: StreamingState.WaitingForConfirmation,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).toContain('LoadingIndicator');
    });
  });

  // 【補足】応答中に入力されて送信待ちになっているメッセージ（キュー）の表示テスト。
  describe('Message Queue Display', () => {
    it('displays queued messages when present', () => {
      const uiState = createMockUIState({
        messageQueue: [
          'First queued message',
          'Second queued message',
          'Third queued message',
        ],
      });

      const { lastFrame } = renderComposer(uiState);

      const output = lastFrame();
      expect(output).toContain('First queued message');
      expect(output).toContain('Second queued message');
      expect(output).toContain('Third queued message');
    });

    it('renders QueuedMessageDisplay with empty message queue', () => {
      const uiState = createMockUIState({
        messageQueue: [],
      });

      const { lastFrame } = renderComposer(uiState);

      // The component should render but return null for empty queue
      // This test verifies that the component receives the correct prop
      // 日本語
      // キューが空のときコンポーネントは null を返すはず。このテストはコンポーネントが正しい props を
      // 受け取ることを確認する。
      const output = lastFrame();
      expect(output).toContain('InputPrompt'); // Verify basic Composer rendering （Composer の基本描画を確認）
    });
  });

  // 【補足】mod バンドはフィードバックダイアログと入力欄の間に表示され、入力欄が非表示のときは出さない。
  // finally でモックの値を戻し、他テストへの影響を防ぐ。
  describe('Mod band', () => {
    it('draws the band between the survey and the prompt, only while the input shows', () => {
      modBand.current = {
        tree: { type: 'Text', children: ['☀ Clear 12%'] },
        owner: 'token-weather',
        revision: 1,
      };
      try {
        const { lastFrame } = renderComposer(
          createMockUIState({ isFeedbackDialogOpen: true, terminalHeight: 24 }),
        );
        const output = lastFrame()!;
        expect(output.indexOf('FeedbackDialog')).toBeLessThan(
          output.indexOf('☀ Clear 12%'),
        );
        expect(output.indexOf('☀ Clear 12%')).toBeLessThan(
          output.indexOf('InputPrompt'),
        );
        expect(
          renderComposer(createMockUIState({ isInputActive: false }))
            .lastFrame()!
            .includes('☀'),
        ).toBe(false);
      } finally {
        modBand.current = undefined;
      }
    });
  });

  describe('Context and Status Display', () => {
    // Note: ContextSummaryDisplay and status prompts are now rendered in Footer, not Composer
    // 注意: ContextSummaryDisplay と状態表示のプロンプトは、今は Composer ではなく Footer で描画される。
    it('shows empty space in normal state (ContextSummaryDisplay moved to Footer)', () => {
      const uiState = createMockUIState({
        ctrlCPressedOnce: false,
        ctrlDPressedOnce: false,
        showEscapePrompt: false,
      });

      const { lastFrame } = renderComposer(uiState);

      // ContextSummaryDisplay is now in Footer, so we just verify normal state renders
      // ContextSummaryDisplay は Footer に移ったので、ここでは通常状態が描画されることだけを確認する。
      expect(lastFrame()).toBeDefined();
    });

    // Note: Ctrl+C, Ctrl+D, and Escape prompts are now rendered in Footer component
    // These are tested in Footer.test.tsx
    // 日本語
    // 注意: Ctrl+C、Ctrl+D、Escape のプロンプトは今は Footer コンポーネントで描画される。
    // それらは Footer.test.tsx でテストしている。
    it('renders Footer which handles Ctrl+C exit prompt', () => {
      const uiState = createMockUIState({
        ctrlCPressedOnce: true,
      });

      const { lastFrame } = renderComposer(uiState);

      // Ctrl+C prompt is now inside Footer, verify Footer renders
      // Ctrl+C のプロンプトは Footer の中にあるので、Footer が描画されることを確認する。
      expect(lastFrame()).toContain('Footer');
    });

    it('renders Footer which handles Ctrl+D exit prompt', () => {
      const uiState = createMockUIState({
        ctrlDPressedOnce: true,
      });

      const { lastFrame } = renderComposer(uiState);

      // Ctrl+D prompt is now inside Footer, verify Footer renders
      // Ctrl+D のプロンプトは Footer の中にあるので、Footer が描画されることを確認する。
      expect(lastFrame()).toContain('Footer');
    });

    it('renders Footer which handles escape prompt', () => {
      const uiState = createMockUIState({
        showEscapePrompt: true,
      });

      const { lastFrame } = renderComposer(uiState);

      // Escape prompt is now inside Footer, verify Footer renders
      // Escape のプロンプトは Footer の中にあるので、Footer が描画されることを確認する。
      expect(lastFrame()).toContain('Footer');
    });
  });

  describe('Input and Indicators', () => {
    it('renders InputPrompt when input is active', () => {
      const uiState = createMockUIState({
        isInputActive: true,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).toContain('InputPrompt');
    });

    it('does not render InputPrompt when input is inactive', () => {
      const uiState = createMockUIState({
        isInputActive: false,
      });

      const { lastFrame } = renderComposer(uiState);

      expect(lastFrame()).not.toContain('InputPrompt');
    });

    // 【補足】voiceMicWarnedStatusRef は「マイク権限の警告をこのセッションで既に出したか」を覚える ref。
    // 入力欄がアンマウント→再マウントされても同じ ref オブジェクトが渡され、警告が何度も出ないことを確認する。
    it('forwards the session voice permission ref across input-active toggles', () => {
      const mockedInputPrompt = vi.mocked(InputPrompt);
      mockedInputPrompt.mockClear();
      const voiceMicWarnedStatusRef = { current: null };
      const config = createMockConfig();
      const uiActions = createMockUIActions();
      const activeState = createMockUIState({ voiceMicWarnedStatusRef });
      const inactiveState = createMockUIState({
        voiceMicWarnedStatusRef,
        isInputActive: false,
      });

      const { rerender } = render(
        composerElement(activeState, config, uiActions),
      );
      expect(mockedInputPrompt).toHaveBeenCalled();
      expect(
        mockedInputPrompt.mock.calls.at(-1)![0].voiceMicWarnedStatusRef,
      ).toBe(voiceMicWarnedStatusRef);

      // Input goes inactive (InputPrompt unmounts), then active again — the
      // remounted InputPrompt must receive the same ref object, not a new one.
      // 日本語
      // 入力が非アクティブになり（InputPrompt がアンマウントされ）、再びアクティブになる。再マウントされた
      // InputPrompt は新しいオブジェクトではなく、同じ ref オブジェクトを受け取らなければならない。
      rerender(composerElement(inactiveState, config, uiActions));
      mockedInputPrompt.mockClear();
      rerender(composerElement(activeState, config, uiActions));
      expect(mockedInputPrompt).toHaveBeenCalled();
      expect(
        mockedInputPrompt.mock.calls.at(-1)![0].voiceMicWarnedStatusRef,
      ).toBe(voiceMicWarnedStatusRef);
    });

    // Note: AutoAcceptIndicator and ShellModeIndicator are now rendered inside Footer component
    // These are tested in Footer.test.tsx
    // 日本語
    // 注意: AutoAcceptIndicator と ShellModeIndicator は今は Footer コンポーネントの中で描画される。
    // それらは Footer.test.tsx でテストしている。
    it('renders Footer which contains AutoAcceptIndicator when approval mode is not default', () => {
      const uiState = createMockUIState({
        showAutoAcceptIndicator: ApprovalMode.YOLO,
        shellModeActive: false,
      });

      const { lastFrame } = renderComposer(uiState);

      // AutoAcceptIndicator is now inside Footer, verify Footer renders
      // AutoAcceptIndicator は Footer の中にあるので、Footer が描画されることを確認する。
      expect(lastFrame()).toContain('Footer');
    });

    it('renders Footer which contains ShellModeIndicator when shell mode is active', () => {
      const uiState = createMockUIState({
        shellModeActive: true,
      });

      const { lastFrame } = renderComposer(uiState);

      // ShellModeIndicator is now inside Footer, verify Footer renders
      // ShellModeIndicator は Footer の中にあるので、Footer が描画されることを確認する。
      expect(lastFrame()).toContain('Footer');
    });
  });
});

// 【補足】Qwen サブスクリプション認証時は、入力欄のプレースホルダーを「/usage」案内付きにし、
// コマンドのヒント行（Try: ...）は出さない。履歴が空でも /auth 実行直後でも同じ。
// さらに、InputPrompt に渡された onSubmit を呼ぶと、オプションごと handleFinalSubmit に転送されることも確認する。
it.each<{ history: UIState['history'] }>([
  { history: [] },
  { history: [{ id: 1, type: MessageType.USER, text: '/auth' }] },
])(
  'keeps the subscription placeholder without the command hint row (%j)',
  ({ history }) => {
    const actions = createMockUIActions();
    const ui = renderComposer(
      createMockUIState({ history }),
      createMockConfig({ getAuthType: () => 'qwen-subscription' }),
      actions,
    );
    try {
      expect(ui.lastFrame()).not.toContain('Try:');
      expect(ui.lastFrame()).not.toContain(
        '/usage  /status  /upgrade  /logout',
      );
      expect(ui.lastFrame()).toContain('Footer');
      const props = vi.mocked(InputPrompt).mock.calls.at(-1)![0];
      expect(props.placeholder).toBe('  Type your request, or /usage');
      const options = { deferUntilIdle: true, submittedPrompt: '/usage' };
      props.onSubmit('/usage', options);
      expect(actions.handleFinalSubmit).toHaveBeenCalledWith('/usage', options);
    } finally {
      ui.unmount();
    }
  },
);
