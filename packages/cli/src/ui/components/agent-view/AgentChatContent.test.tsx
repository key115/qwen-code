/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Teammate-tab transcript scrolling (#9507).
 *
 * In Virtualized History mode (`ui.useTerminalBuffer`, the default) the
 * interactive UI takes over the whole terminal, so there is no
 * terminal-native scrollback. The main conversation view renders its
 * transcript in a scrollable virtual viewport (Page Up/Page Down + mouse
 * wheel), but the teammate tab used ink's `<Static>` directly — content
 * that scrolled off screen was unrecoverable. These tests pin the
 * viewport contract for the teammate tab:
 *
 *  - VP mode: the transcript lives in a scrollable viewport pinned to
 *    the tail; Page Up reveals earlier output (and the tail leaves the
 *    visible window).
 *  - Legacy mode (`useTerminalBuffer: false`): the transcript keeps
 *    flowing through `<Static>` into the terminal's native scrollback —
 *    every line is emitted and Page Up must not hide anything.
 *  - VP mode keeps the executing/confirming split: items from an
 *    executing tool group onward render through the pending (interactive)
 *    path so confirmation dialogs keep working inside the viewport.
 *
 * 日本語
 * チームメイトタブのトランスクリプトのスクロール（#9507）。
 *
 * 仮想化履歴モード（Virtualized History、`ui.useTerminalBuffer`。既定で有効）では対話 UI が端末全体を
 * 占有するので、端末本来のスクロールバック（scrollback）が存在しない。メインの会話ビューはトランスクリプトを
 * スクロール可能な仮想ビューポート（Page Up/Page Down とマウスホイール）に描画するが、チームメイトタブは
 * Ink の `<Static>` を直接使っていたため、画面外に流れた内容は二度と見られなかった。
 * これらのテストはチームメイトタブのビューポートの契約を固定する:
 *
 *  - VP（仮想ビューポート）モード: トランスクリプトは末尾に固定されたスクロール可能なビューポートに置かれ、
 *    Page Up で以前の出力が見える（そして末尾は表示範囲から外れる）。
 *  - レガシーモード（`useTerminalBuffer: false`）: トランスクリプトは引き続き `<Static>` を通って
 *    端末本来のスクロールバックに流れる。全行が出力され、Page Up で何かが隠れてはならない。
 *  - VP モードでも「実行中/確認待ち」の分割は維持する: 実行中のツールグループ以降の項目は pending
 *    （対話可能な）描画経路を通るので、ビューポート内でも確認ダイアログが動作し続ける。
 *
 * 【補足】チームメイト（agent team のメンバー）やサブエージェントは、メイン会話とは別のタブ（agent-view）で
 * 会話履歴を表示する。AgentChatContent.tsx がその描画本体で、AgentCore.getMessages() のメッセージを
 * 履歴アイテムに変換（agentHistoryAdapter.ts）して HistoryItemDisplay で描画する。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type React from 'react';
import { render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { Text } from 'ink';
import { AgentChatContent } from './AgentChatContent.js';
import { UIStateContext, type UIState } from '../../contexts/UIStateContext.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { ThoughtExpandedProvider } from '../../contexts/ThoughtExpandedContext.js';
import {
  ContextMenuProvider,
  useContextMenu,
  type ContextMenuContextValue,
} from '../../context-menu/ContextMenuContext.js';
import { AgentStatus } from '@qwen-code/qwen-code-core';
import type { AgentMessage } from '@qwen-code/qwen-code-core';

// 【補足】要素の位置・サイズ計測を固定値にする（テスト環境には実際の端末レイアウトがないため）。
vi.mock('../../utils/measure-element-position.js', () => ({
  measureElementPosition: () => ({ x: 0, y: 0, width: 80, height: 8 }),
}));

// ink-testing-library's fake stdout has no `isTTY`; ScrollableList's
// `useMouseEvents` gates SGR mouse mode on it. Report a TTY so the
// viewport arms as in a real terminal (mirrors ScrollableList.test).
//
// 日本語
// ink-testing-library の偽の stdout には `isTTY` が無い。ScrollableList の `useMouseEvents` はそれを見て
// SGR マウスモード（端末のマウスイベント報告方式）を有効にするかを決めるので、TTY だと報告して、
// 実際の端末と同じようにビューポートが準備されるようにする（ScrollableList.test と同じやり方）。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({
      stdout: { write: vi.fn(), isTTY: true },
      writeToStdout: vi.fn(),
    }),
  };
});

// 【補足】HistoryItemDisplay の描画ごとに props（id / isPending / fullDetail）を記録するスパイ。
const historyItemDisplaySpy = vi.hoisted(() => vi.fn());
// 【補足】記録する props の型。isPending=true は「ライブ（対話可能）領域で描画された」ことを示す。
type HistoryItemDisplayProps = {
  id: number;
  isPending?: boolean;
  fullDetail?: boolean;
};
/** （訳）これまでに記録された HistoryItemDisplay の全描画の props。 */
/** Props of every HistoryItemDisplay render recorded so far. */
const historyItemDisplayCalls = (): HistoryItemDisplayProps[] =>
  historyItemDisplaySpy.mock.calls.map(
    (args: unknown[]) => args[0] as HistoryItemDisplayProps,
  );
// 【補足】HistoryItemDisplay を、項目の種類に応じて "TOOLGROUP:<id>" や本文テキストを描画するだけの偽物に置き換える。
// pending 経路で描画されたときは末尾に ":pending" を付けるので、画面文字列から描画経路を判別できる。
vi.mock('../HistoryItemDisplay.js', () => ({
  HistoryItemDisplay: ({
    item,
    isPending,
    fullDetail,
  }: {
    item: { id: number; type: string; text?: string };
    isPending?: boolean;
    fullDetail?: boolean;
  }) => {
    historyItemDisplaySpy({ id: item.id, isPending, fullDetail });
    return (
      <Text>
        {item.type === 'tool_group'
          ? `TOOLGROUP:${item.id}`
          : (item.text ?? `ITEM:${item.id}`)}
        {isPending ? ':pending' : ''}
      </Text>
    );
  },
}));

// 【補足】ヘッダーとスピナーは検証対象外なので、目印の文字列だけを描画する偽物にする。
vi.mock('./AgentHeader.js', () => ({
  AgentHeader: () => <Text>AGENT_HEADER</Text>,
}));

vi.mock('../RespondingSpinner.js', () => ({
  RespondingSpinner: () => <Text>SPINNER</Text>,
}));

// Props spy that still renders the real viewport: the scrolling cases need
// genuine Page Up behavior, the context-menu case needs the wiring.
//
// 日本語
// props を記録しつつ本物のビューポートを描画するスパイ。スクロールのテストケースには本物の Page Up の
// 振る舞いが必要で、コンテキストメニューのケースには配線（props の受け渡し）が必要なため。
// 【補足】forwardRef で ref も本物の ScrollableList へ転送する（親が ref 経由でスクロール操作するため）。
const scrollableListSpy = vi.hoisted(() => vi.fn());
vi.mock('../shared/ScrollableList.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../shared/ScrollableList.js')>();
  const { createElement, forwardRef } = await import('react');
  const RealList = actual.ScrollableList as unknown as React.ComponentType<
    Record<string, unknown>
  >;
  const ScrollableListSpy = forwardRef(
    (props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      scrollableListSpy(props);
      return createElement(RealList, { ...props, ref });
    },
  );
  return { ...actual, ScrollableList: ScrollableListSpy };
});

/** （訳）最も新しい ScrollableList の描画で渡された props。 */
/** Props of the most recent ScrollableList render. */
const latestScrollableListProps = (): { hasFocus?: boolean } =>
  scrollableListSpy.mock.calls.at(-1)![0] as { hasFocus?: boolean };

// 【補足】テキスト選択コントローラ（マウスドラッグによる範囲選択）を、props を記録するだけの偽物にする。
const textSelectionControllerSpy = vi.hoisted(() => vi.fn());
vi.mock('../../selection/use-text-selection.js', () => ({
  TextSelectionController: (props: {
    isActive: boolean;
    eventsPaused?: boolean;
  }) => {
    textSelectionControllerSpy(props);
    return null;
  },
}));

// The VP path arms SGR mouse capture through ScrollableList, which takes the
// mouse away from the terminal. ContentMouseController is what hands back
// OSC 8 link clicks and the right-click menu, so pin that it is mounted.
//
// 日本語
// VP 経路は ScrollableList 経由で SGR マウスキャプチャを有効にし、端末からマウス操作を奪う。
// OSC 8 リンク（端末のハイパーリンク）のクリックと右クリックメニューを取り戻すのが ContentMouseController
// なので、それがマウントされていることを固定する。
const contentMouseControllerSpy = vi.hoisted(() => vi.fn());
vi.mock('../../context-menu/ContentMouseController.js', () => ({
  ContentMouseController: (props: { isActive: boolean }) => {
    contentMouseControllerSpy(props);
    return null;
  },
}));

// 【補足】埋め込みシェルのフォーカス設定関数をスパイにしたエージェントビュー操作のモック。
const setAgentShellFocusedSpy = vi.hoisted(() => vi.fn());
vi.mock('../../contexts/AgentViewContext.js', () => ({
  useAgentViewActions: () => ({
    setAgentShellFocused: setAgentShellFocusedSpy,
  }),
}));

// 【補足】UIStateContext に渡す UIState 全体のスタブ。項目数が多いのは UIState 型の必須プロパティを
// すべて埋めるため。テストで重要なのは useTerminalBuffer（true = VP モード）と availableTerminalHeight（8 行）程度で、
// overrides で個別に上書きする。
const createUIState = (overrides: Partial<UIState> = {}): UIState =>
  ({
    history: [],
    historyManager: {} as UIState['historyManager'],
    isThemeDialogOpen: false,
    themeError: null,
    auth: {
      authError: null,
      isAuthDialogOpen: false,
      isAuthDialogDismissible: false,
      isAuthenticating: false,
      pendingAuthType: undefined,
      externalAuthState: null,
      qwenAuthState: {
        deviceAuth: null,
        authStatus: 'idle',
        authMessage: null,
      },
    },
    isConfigInitialized: true,
    editorError: null,
    isEditorDialogOpen: false,
    debugMessage: '',
    quittingMessages: null,
    isSettingsDialogOpen: false,
    isStatusLineDialogOpen: false,
    isMemoryDialogOpen: false,
    isModelDialogOpen: false,
    isFastModelMode: false,
    isTrustDialogOpen: false,
    activeArenaDialog: null,
    isPermissionsDialogOpen: false,
    isApprovalModeDialogOpen: false,
    isResumeDialogOpen: false,
    resumeMatchedSessions: undefined,
    isDeleteDialogOpen: false,
    slashCommands: [],
    pendingSlashCommandHistoryItems: [],
    commandContext: {} as UIState['commandContext'],
    shellConfirmationRequest: null,
    confirmationRequest: null,
    confirmUpdateExtensionRequests: [],
    providerUpdateRequest: undefined,
    settingInputRequests: [],
    pluginChoiceRequests: [],
    geminiMdFileCount: 0,
    streamingState: {} as UIState['streamingState'],
    initError: null,
    pendingGeminiHistoryItems: [],
    thought: null,
    shellModeActive: false,
    userMessages: [],
    buffer: {} as UIState['buffer'],
    inputWidth: 80,
    suggestionsWidth: 80,
    isInputActive: true,
    shouldShowIdePrompt: false,
    shouldShowCommandMigrationNudge: false,
    commandMigrationTomlFiles: [],
    isFolderTrustDialogOpen: false,
    isTrustedFolder: true,
    constrainHeight: true,
    ideContextState: undefined,
    showToolDescriptions: false,
    ctrlCPressedOnce: false,
    ctrlDPressedOnce: false,
    showEscapePrompt: false,
    elapsedTime: 0,
    currentLoadingPhrase: '',
    historyRemountKey: 1,
    messageQueue: [],
    showAutoAcceptIndicator: {} as UIState['showAutoAcceptIndicator'],
    currentModel: 'test-model',
    contextFileNames: [],
    availableTerminalHeight: 8,
    mainAreaWidth: 76,
    staticAreaMaxItemHeight: 100,
    staticExtraHeight: 0,
    dialogsVisible: false,
    pendingHistoryItems: [],
    stickyTodos: null,
    btwItem: null,
    setBtwItem: vi.fn(),
    cancelBtw: vi.fn(),
    nightly: false,
    branchName: 'main',
    sessionStats: { lastPromptTokenCount: 0 } as UIState['sessionStats'],
    terminalWidth: 80,
    terminalHeight: 24,
    mainControlsRef: { current: null },
    currentIDE: null,
    updateInfo: null,
    showIdeRestartPrompt: false,
    ideTrustRestartReason: {} as UIState['ideTrustRestartReason'],
    isRestarting: false,
    extensionsUpdateState: new Map(),
    activePtyId: undefined,
    embeddedShellFocused: false,
    showWelcomeBackDialog: false,
    welcomeBackInfo: null,
    welcomeBackChoice: null,
    isSubagentCreateDialogOpen: false,
    isAgentsManagerDialogOpen: false,
    isExtensionsManagerDialogOpen: false,
    isMcpDialogOpen: false,
    isHooksDialogOpen: false,
    isFeedbackDialogOpen: false,
    taskStartTokens: 0,
    taskStartStreamingChars: 0,
    responseCandidateTokens: 0,
    streamingResponseLengthRef: { current: 0 },
    isReceivingContent: false,
    sessionName: null,
    setSessionName: vi.fn(),
    promptSuggestion: null,
    abortPromptSuggestion: vi.fn(),
    isRewindSelectorOpen: false,
    rewindEscPending: false,
    useTerminalBuffer: true,
    showScrollbar: false,
    ...overrides,
  }) as UIState;

// 【補足】"user-msg-0" 〜 "user-msg-<n-1>" という本文を持つユーザーメッセージを n 件作る。
const makeMessages = (n: number): AgentMessage[] =>
  Array.from({ length: n }, (_, i) => ({
    role: 'user' as const,
    content: `user-msg-${i}`,
    timestamp: Date.now(),
  }));

// 【補足】AgentCore のスタブ。pendingApprovals は「ユーザーの承認待ちツール呼び出し」の Map で、
// テスト中に外から set() して承認待ちが発生した状況を再現できるよう、参照を受け取れるようにしている。
const makeCore = (
  messages: AgentMessage[],
  pendingApprovals: ReadonlyMap<string, unknown> = new Map(),
) => {
  const emitter = { on: vi.fn(), off: vi.fn() };
  return {
    getEventEmitter: () => emitter,
    getMessages: () => messages,
    getPendingApprovals: () => pendingApprovals,
    getLiveOutputs: () => new Map(),
    getShellPids: () => new Map(),
    runtimeContext: { getTargetDir: () => '' },
    modelConfig: { model: 'test-model' },
  } as never;
};

// 【補足】完了済み状態を返す対話エージェントのスタブ。
const makeInteractiveAgent = () =>
  ({
    getStatus: () => AgentStatus.COMPLETED,
    getExecutionStartTimes: () => new Map(),
  }) as never;

// `allExpanded` is the app-wide Ctrl+O/Alt+T full-detail switch that
// AppContainer flips and HistoryItemDisplay consumes as `fullDetail`.
// Default it to ON so the forwarded value is observable (a dropped prop
// reads as `undefined`, not `false`).
//
// The tree is wrapped in the real ContextMenuProvider (as DefaultAppLayout
// does in the app) and `MenuProbe` captures its API so a case can open the
// menu the way ContentMouseController does on a right-click.
//
// 日本語
// `allExpanded` はアプリ全体の Ctrl+O/Alt+T 詳細表示スイッチで、AppContainer が切り替え、
// HistoryItemDisplay が `fullDetail` として受け取る。既定を ON にして、受け渡された値を観測できるようにする
// （prop が落ちると `false` ではなく `undefined` になる）。
//
// ツリーは本物の ContextMenuProvider で包み（アプリでは DefaultAppLayout がそうしている）、`MenuProbe` が
// その API を捕まえておくことで、ContentMouseController が右クリック時に行うのと同じ方法でテストケースから
// メニューを開けるようにしている。
let menuApi: ContextMenuContextValue | null = null;
const MenuProbe = () => {
  menuApi = useContextMenu();
  return null;
};

// 【補足】テスト対象のツリー（キー入力・メニュー・UI 状態・展開状態の各 Provider で AgentChatContent を包む）を作る。
// rerender でも同じ構造を使えるよう、描画（render）とは別関数にしている。
const contentElement = (
  uiState: UIState,
  core: unknown,
  { allExpanded = true }: { allExpanded?: boolean } = {},
) => (
  <KeypressProvider kittyProtocolEnabled={false}>
    <ContextMenuProvider>
      <UIStateContext.Provider value={uiState}>
        <ThoughtExpandedProvider
          value={{
            allExpanded,
            expandedHeadIds: new Set<number>(),
            toggle: () => {},
          }}
        >
          <AgentChatContent
            core={core as never}
            interactiveAgent={makeInteractiveAgent()}
            instanceKey="teammate@team"
            modelName="teammate"
          />
          <MenuProbe />
        </ThoughtExpandedProvider>
      </UIStateContext.Provider>
    </ContextMenuProvider>
  </KeypressProvider>
);

const renderContent = (
  uiState: UIState,
  core: unknown,
  options?: { allExpanded?: boolean },
) => render(contentElement(uiState, core, options));

// 【補足】Page Up キーのエスケープシーケンス。settle() は保留中の React 更新・effect を流し切るための空の act()。
const PAGE_UP = '\x1b[5~';
const settle = () => act(async () => {});

// Page Ups one at a time with a settle between them. Each press moves
// roughly one viewport page, but newly revealed items shrink from their
// estimated height to their measured height as they render, so a single
// press advances fewer items than `containerHeight` — keep pressing
// until the head is guaranteed to be in view.
//
// 日本語
// Page Up を 1 回ずつ、間に settle を挟みながら押す。1 回押すとおおよそビューポート 1 ページ分動くが、
// 新しく表示された項目は描画されると推定の高さから実測の高さへ縮むため、1 回で進む項目数は
// `containerHeight` より少なくなる。先頭が確実に表示されるまで押し続ける（ここでは 20 回）。
const pageUpToTop = async (view: { stdin: { write: (s: string) => void } }) => {
  for (let i = 0; i < 20; i++) {
    await act(async () => {
      view.stdin.write(PAGE_UP);
    });
    await settle();
  }
};

describe('AgentChatContent teammate-tab scrolling (#9507)', () => {
  // 【補足】各スパイの記録とメニュー API の参照をテストごとにリセットする。
  beforeEach(() => {
    setAgentShellFocusedSpy.mockClear();
    textSelectionControllerSpy.mockClear();
    contentMouseControllerSpy.mockClear();
    historyItemDisplaySpy.mockClear();
    scrollableListSpy.mockClear();
    menuApi = null;
  });

  // 【補足】VP モードでは、最初は末尾（最新メッセージ）が表示され、Page Up を繰り返すと先頭の古い出力が見えることを確認。
  it('VP mode: Page Up scrolls the teammate transcript back to earlier output', async () => {
    const messages = makeMessages(40);
    const view = renderContent(createUIState(), makeCore(messages));
    await settle();

    expect(textSelectionControllerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true }),
    );

    // The viewport starts pinned to the tail, like the main view.
    // 訳: ビューポートはメインビューと同じく、最初は末尾に固定されている。
    expect(view.lastFrame()).toContain('user-msg-39');
    // Earlier output must NOT be on screen before scrolling — this is
    // what fails with the old always-`<Static>` renderer, which emits
    // every line unconditionally and has no viewport to scroll.
    //
    // 日本語
    // スクロールする前は古い出力が画面に出ていてはならない。常に `<Static>` を使う旧来の描画方式では
    // 全行が無条件に出力され、スクロールするビューポートが無いため、ここで失敗する。
    expect(view.lastFrame()).not.toContain('user-msg-0');

    // Page Up until the head of the transcript is back in view.
    // 訳: トランスクリプトの先頭が再び見えるまで Page Up する。
    await pageUpToTop(view);

    expect(view.lastFrame()).toContain('user-msg-0');
    // Scrolled away from the tail: the newest line left the viewport.
    // 訳: 末尾から離れたので、最新の行はビューポートの外に出ている。
    expect(view.lastFrame()).not.toContain('user-msg-39');
  });

  // 【補足】レガシーモードでは全行が端末のスクロールバックへ流れ、Page Up しても何も消えないことを確認。
  it('legacy mode: transcript still flows to terminal scrollback and Page Up hides nothing', async () => {
    const messages = makeMessages(40);
    const view = renderContent(
      createUIState({ useTerminalBuffer: false }),
      makeCore(messages),
    );
    await settle();

    // `<Static>` emits everything — native terminal scrollback works here.
    // 訳: `<Static>` はすべてを出力するので、ここでは端末本来のスクロールバックが機能する。
    expect(view.lastFrame()).toContain('user-msg-0');
    expect(view.lastFrame()).toContain('user-msg-39');

    await pageUpToTop(view);

    // No in-app viewport exists in legacy mode; nothing may disappear.
    // 訳: レガシーモードにはアプリ内のビューポートが無いので、何も消えてはならない。
    expect(view.lastFrame()).toContain('user-msg-0');
    expect(view.lastFrame()).toContain('user-msg-39');
  });

  // 【補足】VP モードでも、実行中のツールグループは pending（対話可能）経路で描画され、スクロールで行き来しても
  // その扱いが変わらないことを確認。
  it('VP mode: executing tool groups stay on the interactive (pending) render path', async () => {
    // tool_call without a matching tool_result → Executing → must render
    // through the pending path so confirmation dialogs remain input-
    // capable inside the viewport (mirrors the `<Static>`-mode split).
    //
    // 日本語
    // 対応する tool_result の無い tool_call → 実行中（Executing）→ pending 経路で描画しなければならない。
    // そうすることでビューポート内でも確認ダイアログが入力を受け付けられる（`<Static>` モードでの分割と同じ）。
    const messages: AgentMessage[] = [
      ...makeMessages(20),
      {
        role: 'tool_call',
        content: '',
        timestamp: Date.now(),
        metadata: { callId: 'call-1', toolName: 'run_shell_command' },
      },
    ];
    const view = renderContent(createUIState(), makeCore(messages));
    await settle();

    // The viewport is pinned to the tail, where the executing tool group
    // lives: it must render through the pending (interactive) path.
    //
    // 日本語
    // ビューポートは末尾に固定されており、そこに実行中のツールグループがある。これは pending（対話可能）経路で
    // 描画されなければならない。
    expect(view.lastFrame()).toContain('TOOLGROUP:20:pending');

    // Scrolling away must not flip it to the committed path when it
    // re-enters the window: scroll to the head and back to the tail.
    //
    // 日本語
    // スクロールで離れても、再び表示範囲に入ったときに確定済み経路へ切り替わってはならない。先頭までスクロールしてから末尾に戻す。
    await pageUpToTop(view);
    expect(view.lastFrame()).toContain('user-msg-0');
  });

  // 【補足】VP モードの確定済み経路・pending 経路の両方に、Ctrl+O の詳細表示フラグ（fullDetail）が渡ることを確認。
  it('VP mode: forwards the Ctrl+O full-detail toggle on both render paths', async () => {
    // Truncated tool rows advertise "… +N chars (ctrl+o)", so the toggle has
    // to reach HistoryItemDisplay through the virtual viewport too — on the
    // committed branch AND the pending branch, or the key does nothing here.
    //
    // 日本語
    // 切り詰められたツール行は「… +N chars (ctrl+o)」と案内するので、このトグルは仮想ビューポート経由でも
    // HistoryItemDisplay に届かなければならない。確定済みの分岐と pending の分岐の両方に、である。
    // そうでないと、このタブではキーが何もしないことになる。
    const messages: AgentMessage[] = [
      ...makeMessages(20),
      {
        role: 'tool_call',
        content: '',
        timestamp: Date.now(),
        metadata: { callId: 'call-1', toolName: 'run_shell_command' },
      },
    ];
    renderContent(createUIState(), makeCore(messages));
    await settle();

    const calls = historyItemDisplayCalls();
    expect(calls.length).toBeGreaterThan(0);

    // Both branches rendered, and neither dropped the prop. A VP path that
    // forgets `fullDetail` reports `undefined` here, not `false`.
    //
    // 日本語
    // 両方の分岐が描画され、どちらも prop を落としていないこと。`fullDetail` を渡し忘れた VP 経路はここで
    // `false` ではなく `undefined` を報告する。
    expect(calls.some((c) => c.isPending === true)).toBe(true);
    expect(calls.some((c) => c.isPending === false)).toBe(true);
    expect(calls.every((c) => c.fullDetail === true)).toBe(true);
  });

  // 【補足】fullDetail が true 固定（ハードコード）ではなく、トグルの値（ここでは false）に追従することを確認。
  it('VP mode: full-detail forwarding tracks the toggle instead of being hardcoded', async () => {
    renderContent(createUIState(), makeCore(makeMessages(20)), {
      allExpanded: false,
    });
    await settle();

    const calls = historyItemDisplayCalls();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.fullDetail === false)).toBe(true);
  });

  // 【補足】VP モードでは ContentMouseController がマウントされ、SGR マウスキャプチャ中でもリンククリックや
  // 右クリックメニューが機能することを確認。
  it('VP mode: mounts ContentMouseController so link clicks and the right-click menu survive SGR capture', async () => {
    // ScrollableList arms SGR mouse tracking (bypassVpGate), which makes the
    // terminal stop handling the mouse natively. Without this controller OSC 8
    // link clicks and the right-click menu silently do nothing on this tab —
    // MainContent mounts it for exactly this reason.
    //
    // 日本語
    // ScrollableList は SGR マウストラッキングを有効にする（bypassVpGate）ため、端末自身はマウスを処理しなくなる。
    // このコントローラが無いと、このタブでは OSC 8 リンクのクリックや右クリックメニューが黙って何もしなくなる。
    // MainContent がこれをマウントしているのもまさにこの理由による。
    renderContent(createUIState(), makeCore(makeMessages(40)));
    await settle();

    expect(contentMouseControllerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true }),
    );
  });

  // 【補足】コンテキストメニューを開いている間は、ビューポートがキー入力を受け取らず（hasFocus=false）、
  // テキスト選択はイベントを一時停止する（無効化ではない）ことを確認。
  it('VP mode: an open context menu quiets the viewport and pauses selection', async () => {
    // Mounting ContentMouseController makes the right-click menu openable on
    // this tab for the first time, so the menu's quiescence has to come with
    // it (MainContent's VP path gates both). Without it Page Up slides the
    // transcript under a pinned menu — the highlight row then labels content
    // the user is not looking at — and a press/drag on a menu item anchors or
    // clears a transcript selection under the overlay.
    //
    // 日本語
    // ContentMouseController をマウントしたことで、このタブで初めて右クリックメニューが開けるようになったので、
    // メニュー表示中の静止（quiescence）も一緒に導入する必要がある（MainContent の VP 経路は両方を制御している）。
    // これが無いと、Page Up でメニューの下のトランスクリプトがずれてしまい、ハイライト行がユーザーの見ていない
    // 内容を指すことになる。また、メニュー項目上でのクリック/ドラッグが、オーバーレイの下のトランスクリプトの
    // 選択を開始したり消したりしてしまう。
    renderContent(createUIState(), makeCore(makeMessages(40)));
    await settle();

    // Baseline: the viewport owns the keys and selection handling is live.
    // 訳: 基準状態: ビューポートがキー入力を持ち、選択処理が有効になっている。
    expect(latestScrollableListProps().hasFocus).toBe(true);
    expect(textSelectionControllerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true, eventsPaused: false }),
    );

    // 【補足】MenuProbe で捕まえた API を使い、右クリックと同じようにメニューを開く。
    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'copy-link', label: 'Copy Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    await settle();
    expect(menuApi?.menu).not.toBeNull();

    expect(latestScrollableListProps().hasFocus).toBe(false);
    // Paused, not deactivated: deactivating clears the selection the menu's
    // Copy Selection offers.
    //
    // 日本語
    // 無効化ではなく一時停止であること。無効化すると、メニューの「Copy Selection」が対象とする選択範囲が消えてしまう。
    expect(textSelectionControllerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true, eventsPaused: true }),
    );
    // The mouse controller owns the open menu's pointer interaction and its
    // deactivate effect closes the menu, so it must stay active here.
    //
    // 日本語
    // 開いているメニューのポインタ操作はマウスコントローラが担当し、その無効化 effect はメニューを閉じてしまうので、
    // ここでは有効のままでなければならない。
    expect(contentMouseControllerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true }),
    );
  });

  // 【補足】チームメイトが承認待ちになったら、ビューポートを末尾に引き戻し、その後スクロールできないようにすることを確認。
  it('VP mode: a pending teammate approval pulls the tail back and keeps the viewport quiet', async () => {
    // On the VP path a teammate's pending approval is a tail item inside the
    // windowed list, and `dialogsVisible` is derived from main-app dialog state
    // only — a scheduler approval never reaches it. Scrolling that tail out of
    // the render range unmounts the confirmation dialog together with its key
    // handler, which blocks the agent round with nothing on screen to answer
    // and no timeout to recover it. The legacy `<Static>` path renders pending
    // items outside `<Static>`, so they cannot scroll away there.
    //
    // 日本語
    // VP 経路では、チームメイトの承認待ちは窓表示（windowed）リスト内の末尾項目であり、`dialogsVisible` は
    // メインアプリのダイアログ状態だけから導出される。スケジューラの承認要求がそこに届くことはない。
    // 末尾が描画範囲の外へスクロールされると、確認ダイアログがキーハンドラごとアンマウントされ、画面に応答手段が
    // 何も無いままエージェントの処理が止まり、タイムアウトによる回復も無い。レガシーの `<Static>` 経路では
    // pending 項目を `<Static>` の外に描画するので、スクロールで消えることはない。
    const approvals = new Map<string, unknown>();
    const core = makeCore(makeMessages(40), approvals);
    const uiState = createUIState();
    const view = render(contentElement(uiState, core));
    await settle();

    // Control: with nothing pending the viewport owns the scroll keys.
    // 訳: 対照: 承認待ちが無いときは、ビューポートがスクロールキーを持っている。
    expect(latestScrollableListProps().hasFocus).toBe(true);
    await pageUpToTop(view);
    expect(view.lastFrame()).not.toContain('user-msg-39');

    // The teammate now needs an approval while the user is scrolled up.
    // 訳: ユーザーが上へスクロールしている最中に、チームメイトに承認が必要になる。
    approvals.set('call-1', {});
    view.rerender(contentElement(uiState, core));
    await settle();

    // Half one: the tail is pulled back into view, so the dialog is mounted
    // before the keys are taken away. Without this a user who scrolled up
    // BEFORE the approval arrived would be locked out of ever scrolling back.
    //
    // 日本語
    // 前半: 末尾が表示範囲に引き戻されるので、キーを取り上げる前にダイアログがマウントされる。これが無いと、
    // 承認が来る「前に」上へスクロールしていたユーザーは、二度とスクロールで戻れなくなってしまう。
    expect(view.lastFrame()).toContain('user-msg-39');
    // Half two: the viewport goes quiet, so the tail cannot be scrolled away.
    // 訳: 後半: ビューポートが静止するので、末尾をスクロールで追い出すことはできない。
    expect(latestScrollableListProps().hasFocus).toBe(false);

    await pageUpToTop(view);
    expect(view.lastFrame()).toContain('user-msg-39');
  });

  // 【補足】レガシーモードでは ContentMouseController をマウントしないことを確認（端末がマウスを処理しているため）。
  it('legacy mode: does not mount ContentMouseController (terminal still owns the mouse)', async () => {
    // No SGR tracking is armed on the `<Static>` path, so the terminal handles
    // clicks itself; mounting the controller here would double-handle them.
    //
    // 日本語
    // `<Static>` 経路では SGR トラッキングを有効にしないので、クリックは端末自身が処理する。
    // ここでコントローラをマウントすると、クリックを二重に処理してしまう。
    renderContent(
      createUIState({ useTerminalBuffer: false }),
      makeCore(makeMessages(40)),
    );
    await settle();

    expect(contentMouseControllerSpy).not.toHaveBeenCalled();
  });
});
