/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'ink-testing-library';
import { Text } from 'ink';
import { MainContent } from './MainContent.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';
import { AppContext } from '../contexts/AppContext.js';
import { OverflowProvider } from '../contexts/OverflowContext.js';
import { ThoughtExpandedProvider } from '../contexts/ThoughtExpandedContext.js';
import { ToolCallStatus, StreamingState } from '../types.js';

// 【補足】このファイルの役割: MainContent.tsx（会話トランスクリプト領域）の単体テスト。
// MainContent には描画方式が 2 つあり、両方を検証している:
//   - Static 経路（useTerminalBuffer=false）: Ink の <Static>（一度描いたら再描画しない
//     追記専用の領域）に確定済み履歴を流し、処理中（pending）項目だけを再描画する。
//     長い履歴は段階的リプレイ（progressive replay）で 50 件ずつ <Static> に渡す。
//   - VP 経路（useTerminalBuffer=true、仮想スクロール / viewport）: ScrollableList で
//     見えている範囲だけを描画する。
// 子コンポーネント（HistoryItemDisplay など）は軽量なモックに差し替え、spy で
// 「どんな props が渡されたか」「<Static> に何件渡されたか」を記録して検証する。
// 実際の描画まで通す ctrl+s ヒントの検証は MainContent.show-more-lines.test.tsx にある。

// 【補足】各テスト後に ink-testing-library の描画をアンマウントして片付ける。
afterEach(cleanup);

// Global compact mode was removed (#5666); type-based tool rendering no longer
// consumes a compact-mode context.
//
// 日本語
// グローバルなコンパクトモードは削除された（#5666）。ツールの種類ごとの描画は、
// もうコンパクトモード用の Context を参照しない。

// 【補足】以下はモック内から呼ばれる記録用の spy（vi.fn()）。
// - staticPropsSpy / staticItemsSpy: <Static> に渡された props と items（件数の検証に使う）
// - historyItemDisplayPropsSpy: 各履歴項目の描画に渡された props
// - appHeaderSpy: ヘッダーが何回描画されたか
// - scrollableListPropsSpy: VP 経路で ScrollableList に渡された props
const staticPropsSpy = vi.fn();
const staticItemsSpy = vi.fn();
const historyItemDisplayPropsSpy = vi.fn();
const appHeaderSpy = vi.fn();
const scrollableListPropsSpy = vi.fn();
// Records every <Box> render's props so tests can assert layout props
// (e.g. the pending-region maxHeight backstop) without coupling to ink's
// Yoga internals.
//
// 日本語
// すべての <Box> 描画の props を記録し、ink 内部のレイアウトエンジン Yoga に依存せずに
// レイアウト用 props（例: 処理中領域の maxHeight による最終防衛線）を検証できるようにする。
const boxPropsSpy = vi.fn();

// 【補足】ink モジュールを部分的に差し替える。
// - Box: props を記録してから本物の Box を描く（見た目は変えない）。
// - Static: 本物は「一度描いた項目を再描画しない」特殊な挙動を持つため、テストでは
//   items を毎回すべて children で描く単純な実装にし、items を spy に記録する。
vi.mock('ink', async () => {
  const actual = await vi.importActual<typeof import('ink')>('ink');

  return {
    ...actual,
    Box: (props: React.ComponentProps<typeof actual.Box>) => {
      boxPropsSpy(props);
      return <actual.Box {...props} />;
    },
    Static: ({
      children,
      items,
      ...props
    }: React.ComponentProps<typeof actual.Static>) => {
      staticPropsSpy(props);
      staticItemsSpy(items);
      return <>{items.map((item, index) => children(item, index))}</>;
    },
  };
});

// 【補足】ヘッダーと履歴項目は「目印の文字列 + spy 記録」だけのモックにする。
// 例: 履歴 id 3 は画面上に「HISTORY:3」と出るので、出力文字列で並び順も確認できる。
vi.mock('./AppHeader.js', () => ({
  AppHeader: ({ version }: { version: string }) => {
    appHeaderSpy(version);
    return <Text>{`APP_HEADER:${version}`}</Text>;
  },
}));

vi.mock('./HistoryItemDisplay.js', () => ({
  HistoryItemDisplay: (props: { item: { id: number } }) => {
    historyItemDisplayPropsSpy(props);
    return <Text>{`HISTORY:${props.item.id}`}</Text>;
  },
}));

// Context-aware mock — `useOverflowState()` returns undefined when the
// component is not nested under <OverflowProvider>. We render different
// markers for the two outcomes so the VP-mode "ShowMoreLines reachable"
// test can distinguish between "mounted but disconnected from overflow
// state" and "mounted with a live overflow context".
//
// 日本語
// Context を意識したモック。`useOverflowState()` は、コンポーネントが <OverflowProvider>
// の内側に置かれていないと undefined を返す。2 つの結果で別々の目印を描くことで、
// VP モードの「ShowMoreLines に到達できる」テストが「マウントはされたが overflow 状態と
// つながっていない」場合と「生きた overflow Context と一緒にマウントされた」場合を区別できる。
vi.mock('./ShowMoreLines.js', async () => {
  const { useOverflowState } = await vi.importActual<
    typeof import('../contexts/OverflowContext.js')
  >('../contexts/OverflowContext.js');
  return {
    ShowMoreLines: () => {
      const overflow = useOverflowState();
      // Non-overlapping markers so a `toContain('SHOW_MORE')` substring
      // assertion can't accidentally match the disconnected case.
      // 日本語: 互いに部分一致しない目印にしておき、`toContain('SHOW_MORE')` の部分文字列判定が
      // 未接続のケースに誤って一致しないようにする。
      return (
        <Text>
          {overflow === undefined ? 'OVERFLOW_DISCONNECTED' : 'SHOW_MORE'}
        </Text>
      );
    },
  };
});

// 【補足】通知・デバッグ通知は目印文字列だけ、テキスト選択とマウス操作の
// コントローラーは何も描かないモックにする（今回の検証と無関係なため）。
vi.mock('./Notifications.js', () => ({
  Notifications: () => <Text>NOTIFICATIONS</Text>,
}));

vi.mock('./DebugModeNotification.js', () => ({
  DebugModeNotification: () => <Text>DEBUG_NOTIFICATION</Text>,
}));

vi.mock('../selection/use-text-selection.js', () => ({
  TextSelectionController: () => null,
}));

vi.mock('../context-menu/ContentMouseController.js', () => ({
  ContentMouseController: () => null,
}));

// 【補足】VP 経路で使う ScrollableList のモック。本物は仮想スクロールで見えている分だけ
// 描くが、モックは props を記録し、全項目について
//   1. 「VP_ITEM:<id>」という目印（どの項目が VP リストに入ったかの確認用）
//   2. 本物の renderItem の結果（HistoryItemDisplay モックが呼ばれ props が記録される）
// の両方を描画する。
vi.mock('./shared/ScrollableList.js', async () => {
  const actual = await vi.importActual<
    typeof import('./shared/ScrollableList.js')
  >('./shared/ScrollableList.js');
  return {
    ...actual,
    ScrollableList: (props: {
      data: Array<{ id: number }>;
      renderItem: (info: { item: { id: number }; index: number }) => unknown;
    }) => {
      scrollableListPropsSpy(props);
      // Drive renderItem once per item so historyItemDisplayPropsSpy fires —
      // mirrors what the real VirtualizedList does for the visible window.
      // 日本語: 項目ごとに renderItem を 1 回呼び、historyItemDisplayPropsSpy が発火するようにする。
      // 本物の VirtualizedList が可視範囲に対して行う処理を模している。
      return (
        <>
          {props.data.map((item) => (
            <Text key={item.id}>{`VP_ITEM:${item.id}`}</Text>
          ))}
          {props.data.map((item, index) => props.renderItem({ item, index }))}
        </>
      );
    },
  };
});

// 【補足】UIState（UI 全体の状態）の既定値を作るファクトリー。MainContent は
// UIStateContext からこれを読む。各テストは overrides で必要な項目だけ上書きする。
// このファイルでよく使う項目:
//   - history: 確定済み履歴 / pendingHistoryItems: 処理中（ストリーミング中など）の項目
//   - useTerminalBuffer: true で VP（仮想スクロール）経路、未指定/false で Static 経路
//   - historyRemountKey: 値が変わると <Static> を作り直す（refreshStatic() で増える）
//   - constrainHeight / availableTerminalHeight: 処理中領域の高さ制限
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
    memoryFileCount: 0,
    streamingState: {} as UIState['streamingState'],
    initError: null,
    pendingLlmHistoryItems: [],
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
    constrainHeight: false,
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
    currentModel: 'gpt-5.5',
    contextFileNames: [],
    availableTerminalHeight: undefined,
    mainAreaWidth: 100,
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
    terminalWidth: 120,
    terminalHeight: 40,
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
    ...overrides,
  }) as UIState;

const createUIActions = (): UIActions =>
  ({
    refreshStatic: vi.fn(),
  }) as unknown as UIActions;

// 【補足】MainContent を必要な Context Provider で包んで描画するヘルパー。
// OverflowProvider は「切り詰められた項目があるか」を集計する Context（ctrl+s ヒント用）。
const renderMainContent = (uiState: UIState) =>
  render(
    <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
      <UIActionsContext.Provider value={createUIActions()}>
        <UIStateContext.Provider value={uiState}>
          <OverflowProvider>
            <MainContent />
          </OverflowProvider>
        </UIStateContext.Provider>
      </UIActionsContext.Provider>
    </AppContext.Provider>,
  );

describe('<MainContent />', () => {
  // 【補足】処理中領域にある「完了済みの思考（thought）」の状態が保たれることを、
  // Static / VP の両経路で確認する。思考の要約（gemini_thought）と続き
  // （gemini_thought_content）は同じ thoughtGroupId（-7）で 1 グループを成す。
  // 両方とも isPending=true（処理中領域で描画）かつ isStreaming=false（生成完了）のまま
  // HistoryItemDisplay に渡されること、つまりグループの同一性と完了状態が失われないことを検証する。
  it.each([false, true])(
    'preserves completed summary state and group identity in pending rows (VP: %s)',
    (useTerminalBuffer) => {
      historyItemDisplayPropsSpy.mockClear();
      renderMainContent(
        createUIState({
          useTerminalBuffer,
          pendingHistoryItems: [
            { type: 'gemini', text: 'before' },
            {
              type: 'gemini_thought',
              text: 'summary',
              thoughtGroupId: -7,
              isStreaming: false,
            },
            {
              type: 'gemini_thought_content',
              text: 'continuation',
              thoughtGroupId: -7,
              isStreaming: false,
            },
            { type: 'gemini_content', text: 'after' },
          ],
        }),
      );
      const thoughtProps = historyItemDisplayPropsSpy.mock.calls
        .map(([props]) => props)
        .filter((props) => props.item.thoughtGroupId === -7);
      expect(thoughtProps).toHaveLength(2);
      for (const props of thoughtProps) {
        expect(props.isPending).toBe(true);
        expect(props.item.isStreaming).toBe(false);
      }
    },
  );

  // 【補足】ヘッダー・デバッグ通知・通知の 3 つが <Static> の先頭項目
  // （プレフィックス項目）として入ることを確認する。さらにモデルを変えて rerender すると、
  // <Static> の key（historyRemountKey とモデル名から作る）が変わって作り直されるので
  // ヘッダーがもう一度描かれる（呼び出し 2 回目）ことも確認する。
  // ヘッダーにはモデル名が表示されるため、モデル変更時に描き直されないと古い表示が残る。
  it('renders AppHeader inside Static at the top of the static content', () => {
    staticPropsSpy.mockClear();
    staticItemsSpy.mockClear();
    historyItemDisplayPropsSpy.mockClear();
    appHeaderSpy.mockClear();

    const { lastFrame, rerender } = renderMainContent(
      createUIState({ currentModel: 'gpt-5.5', historyRemountKey: 7 }),
    );

    expect(lastFrame()).toContain('APP_HEADER:1.2.3');
    expect(lastFrame()).toContain('DEBUG_NOTIFICATION');
    expect(lastFrame()).toContain('NOTIFICATIONS');
    expect(staticPropsSpy).toHaveBeenCalled();
    expect(staticItemsSpy).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ key: 'app-header' }),
        expect.objectContaining({ key: 'debug-notification' }),
        expect.objectContaining({ key: 'notifications' }),
      ]),
    );
    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(3);
    expect(appHeaderSpy).toHaveBeenCalledTimes(1);

    rerender(
      <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
        <UIActionsContext.Provider value={createUIActions()}>
          <UIStateContext.Provider
            value={createUIState({
              currentModel: 'gpt-5.4',
              historyRemountKey: 7,
            })}
          >
            <OverflowProvider>
              <MainContent />
            </OverflowProvider>
          </UIStateContext.Provider>
        </UIActionsContext.Provider>
      </AppContext.Provider>,
    );

    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(3);
    expect(appHeaderSpy).toHaveBeenCalledTimes(2);
  });

  // 【補足】「ソースコピー番号」の引き継ぎを確認する。応答中のコードブロック（言語別）や
  // 数式ブロック（$$...$$）には、コピー操作で指定するための通し番号が振られる。
  // 確定済み履歴に mermaid ブロック 1 個・数式 1 個があるので、処理中の項目には
  // 「既に mermaid 1 個、数式 1 個ある」というオフセット（sourceCopyIndexOffsets）が
  // 渡されなければならない。渡されないと番号が重複し、別のブロックがコピーされてしまう。
  it('continues source copy numbering from static history into pending chunks', () => {
    historyItemDisplayPropsSpy.mockClear();

    renderMainContent(
      createUIState({
        history: [
          {
            id: 1,
            type: 'gemini_content',
            text: [
              '```mermaid',
              'flowchart TD',
              '  A --> B',
              '```',
              '$$',
              '\\alpha',
              '$$',
            ].join('\n'),
          },
        ],
        pendingHistoryItems: [
          {
            type: 'gemini_content',
            text: [
              '```mermaid',
              'sequenceDiagram',
              '  A->>B: hi',
              '```',
              '$$',
              '\\beta',
              '$$',
            ].join('\n'),
          },
        ],
      }),
    );

    const pendingProps = historyItemDisplayPropsSpy.mock.calls
      .map((call) => call[0])
      .find((props) => props.isPending);

    expect(pendingProps?.sourceCopyIndexOffsets).toMatchObject({
      mathBlockCount: 1,
    });
    expect(
      pendingProps?.sourceCopyIndexOffsets?.codeBlockLanguageCounts.get(
        'mermaid',
      ),
    ).toBe(1);
  });

  // 【補足】ソースコピー番号はユーザーの新しいターンでリセットされるが、ターン途中の
  // 「steer」（応答中にユーザーが追加指示を差し込むこと。sentToModel: false の user 項目）
  // ではリセットしないことを確認する。
  it('does not reset source copy numbering on a mid-turn steer item', () => {
    historyItemDisplayPropsSpy.mockClear();

    const mathBlock = ['$$', '\\alpha', '$$'].join('\n');

    renderMainContent(
      createUIState({
        history: [
          { id: 1, type: 'gemini_content', text: mathBlock },
          // Steer injection: typed 'user' but not a real turn boundary.
          // 日本語: steer の差し込み。type は 'user' だが本当のターン境界ではない。
          { id: 2, type: 'user', text: 'steer', sentToModel: false },
          { id: 3, type: 'gemini_content', text: mathBlock },
        ],
      }),
    );

    const calls = historyItemDisplayPropsSpy.mock.calls.map((c) => c[0]);
    const item3 = calls.find((c) => c?.item?.id === 3);
    expect(item3).toBeDefined();
    // The steer must NOT reset the counter: item 3's math block continues
    // numbering from item 1 (offset 1) rather than restarting at 0.
    // 日本語: steer でカウンターをリセットしてはならない。項目 3 の数式ブロックは 0 から
    // 数え直すのではなく、項目 1 の続き（オフセット 1）から番号を振る。
    expect(item3.sourceCopyIndexOffsets?.mathBlockCount).toBe(1);
  });

  // 【補足】前のテストの対になるケース。本物のユーザーターン（sentToModel: true）では
  // ソースコピー番号がリセットされることを確認する。
  it('still resets source copy numbering on a real user turn', () => {
    historyItemDisplayPropsSpy.mockClear();

    const mathBlock = ['$$', '\\alpha', '$$'].join('\n');

    renderMainContent(
      createUIState({
        history: [
          { id: 1, type: 'gemini_content', text: mathBlock },
          { id: 2, type: 'user', text: 'real prompt', sentToModel: true },
          { id: 3, type: 'gemini_content', text: mathBlock },
        ],
      }),
    );

    const calls = historyItemDisplayPropsSpy.mock.calls.map((c) => c[0]);
    const item3 = calls.find((c) => c?.item?.id === 3);
    expect(item3).toBeDefined();
    // A real user turn resets the counter: item 3 starts fresh (offset 0).
    // 日本語: 本物のユーザーターンではカウンターがリセットされる。項目 3 は 0 から数え直す。
    expect(item3.sourceCopyIndexOffsets?.mathBlockCount).toBe(0);
  });

  // 【補足】ここから段階的リプレイ（progressive replay）のテスト群（Issue #3899）。
  // 背景: セッション再開などで数百件の履歴を一度に <Static> へ渡すと、Ink が全件を同期的に
  // レイアウトして入力が固まる。そこで履歴が閾値（100 件）を超える場合は、最初に 50 件だけ渡し、
  // 残りを setImmediate（イベントループの次の周回）で 50 件ずつ追加していく。
  // このテストは閾値以下（50 件）なら最初から全件を渡すことを確認する。
  it('passes the full history to Static in one render when below the progressive replay threshold', () => {
    staticItemsSpy.mockClear();
    const history = Array.from({ length: 50 }, (_, i) => ({
      type: 'user' as const,
      id: i,
      text: `msg ${i}`,
    }));

    renderMainContent(createUIState({ history }));

    // 3 prefix items (header / debug / notifications) + 50 history items
    // 日本語: 先頭項目 3 つ（ヘッダー / デバッグ / 通知）+ 履歴 50 件
    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(53);
  });

  // 【補足】200 件の履歴で段階的リプレイが動くことを確認する。
  //   1. 初回描画では先頭 3 + 最初の 50 件 = 53 件だけ
  //   2. setImmediate を 1 回ずつ待つたびに件数が増え、途中で減ることはない（単調増加）
  //   3. 最終的に 203 件すべてがそろう
  it('progressively replays Static items when history exceeds the threshold (issue #3899)', async () => {
    staticItemsSpy.mockClear();
    const history = Array.from({ length: 200 }, (_, i) => ({
      type: 'user' as const,
      id: i,
      text: `msg ${i}`,
    }));

    renderMainContent(createUIState({ history }));

    const lengthAtLastCall = () =>
      staticItemsSpy.mock.calls.at(-1)?.[0].length ?? 0;

    // Initial render: only the first chunk (50) plus the 3 prefix items
    // should be in Static — long history must not block the input thread.
    // 日本語: 初回描画では、最初のチャンク（50 件）と先頭項目 3 つだけが Static に入っているべき。
    // 長い履歴が入力処理のスレッドを塞いではならない。
    const TOTAL = 203; // 200 history + 3 prefix items （履歴 200 件 + 先頭項目 3 つ）
    expect(lengthAtLastCall()).toBe(53);
    expect(lengthAtLastCall()).toBeLessThan(TOTAL);

    // Drain setImmediate ticks. Each iteration must not regress the visible
    // count (monotonic) and we must reach TOTAL inside the loop budget — a
    // silent regression that stops advancing will fail the final assert
    // rather than spuriously time out.
    //
    // 日本語
    // setImmediate の周回を消化していく。各周回で表示件数が後退してはならず（単調増加）、
    // ループの上限回数内で TOTAL に達しなければならない。途中で進まなくなる気づきにくい退行は、
    // 紛らわしいタイムアウトではなく最後のアサーションの失敗として現れる。
    // 【補足】`new Promise(resolve => setImmediate(resolve))` を await すると、
    // コンポーネントが予約した setImmediate コールバックが先に実行される。
    let prev = lengthAtLastCall();
    for (let i = 0; i < 50; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const curr = lengthAtLastCall();
      expect(curr).toBeGreaterThanOrEqual(prev); // never shrinks mid-replay （リプレイ途中で減らない）
      prev = curr;
      if (curr === TOTAL) break;
    }

    // After catch-up the full history must be present.
    // 日本語: 追いついた後は履歴全体がそろっていなければならない。
    expect(lengthAtLastCall()).toBe(TOTAL);
  });

  it('renders newly finalized item without a disappear frame when gap is within CHUNK_SIZE (issue #3899)', () => {
    // Regression: when a pending item finalizes, it is removed from
    // pendingHistoryItems immediately. If replayCount still lags behind
    // mergedHistory.length by ≤ PROGRESSIVE_REPLAY_CHUNK_SIZE, the item
    // would be absent from BOTH areas for one render frame. The gap-based
    // condition must render the full list synchronously in that case.
    //
    // Setup: 100 items = exactly the replay threshold, so initialReplayCount
    // returns 100 (fully shown, no chunking). The component state is stable
    // at replayCount=100 with no pending effects.
    //
    // 日本語
    // 退行防止: 処理中の項目が確定すると、その項目は pendingHistoryItems から即座に消える。
    // このとき replayCount（<Static> に渡す件数）がまだ mergedHistory.length より
    // PROGRESSIVE_REPLAY_CHUNK_SIZE 以下だけ遅れていると、その項目が 1 フレームの間
    // どちらの領域にも存在しなくなる（一瞬消える）。差分に基づく条件により、その場合は
    // 全件を同期的に描画しなければならない。
    //
    // 準備: 100 件 = ちょうど閾値なので initialReplayCount は 100 を返す（全件表示、分割なし）。
    // コンポーネントの状態は replayCount=100 で安定しており、保留中のエフェクトはない。
    staticItemsSpy.mockClear();
    const history = Array.from({ length: 100 }, (_, i) => ({
      type: 'user' as const,
      id: i,
      text: `msg ${i}`,
    }));

    const { rerender } = renderMainContent(
      createUIState({ history, historyRemountKey: 1 }),
    );
    // All 100 + 3 prefix items rendered immediately (below/at threshold).
    // 日本語: 100 件 + 先頭項目 3 つがすぐに描画される（閾値以下のため）。
    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(103);

    // Simulate a pending item finalizing: history grows by 1, same remount key.
    // replayCount is 100; new length is 101; gap = 1 ≤ PROGRESSIVE_REPLAY_CHUNK_SIZE (50).
    // 日本語: 処理中項目の確定を模す: 履歴が 1 件増え、remount key は同じ。
    // replayCount は 100、新しい件数は 101、差は 1 ≤ PROGRESSIVE_REPLAY_CHUNK_SIZE（50）。
    staticItemsSpy.mockClear();
    rerender(
      <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
        <UIActionsContext.Provider value={createUIActions()}>
          <UIStateContext.Provider
            value={createUIState({
              history: [
                ...history,
                { type: 'user' as const, id: 100, text: 'new msg' },
              ],
              historyRemountKey: 1,
            })}
          >
            <OverflowProvider>
              <MainContent />
            </OverflowProvider>
          </UIStateContext.Provider>
        </UIActionsContext.Provider>
      </AppContext.Provider>,
    );

    // The first render after the append must show all 104 items — no frame
    // where the 101st item disappears (which would register as 103 here).
    // 日本語: 追加後の最初の描画で 104 件すべてが出ていなければならない。101 件目が消える
    // フレーム（ここでは 103 件として観測される）があってはならない。
    // 【補足】mock.calls[0] は mockClear 後の「最初の」呼び出し = 追加直後のフレーム。
    expect(staticItemsSpy.mock.calls[0]?.[0]).toHaveLength(104);
  });

  it('synchronously resets to the first chunk on historyRemountKey change after a full catch-up (Ctrl+O regression, issue #3899)', async () => {
    // Wenshao's review: with the previous useEffect-based reset, the FIRST
    // render after a Ctrl+O-induced historyRemountKey bump would still feed
    // <Static> the full (pre-reset) replayCount, causing the synchronous
    // remount blocking the input thread that the PR is trying to fix. This
    // test pins the synchronous-reset behavior.
    //
    // 日本語
    // Wenshao 氏のレビュー指摘: 以前の useEffect ベースのリセットでは、Ctrl+O によって
    // historyRemountKey が増えた後の「最初の」描画で、まだリセット前の全件分の replayCount を
    // <Static> に渡してしまい、この PR が直そうとしている「同期的な再マウントによる入力スレッドの
    // ブロック」を引き起こしていた。このテストは同期的にリセットする挙動を固定する。
    // 【補足】useEffect は描画（コミット）の「後」に走るため、エフェクトでリセットすると
    // 1 回分は古い値で描画されてしまう。描画フェーズ中にリセットする必要がある。
    staticItemsSpy.mockClear();
    const history = Array.from({ length: 200 }, (_, i) => ({
      type: 'user' as const,
      id: i,
      text: `msg ${i}`,
    }));
    const TOTAL = 203;

    const { rerender } = renderMainContent(
      createUIState({ history, historyRemountKey: 1 }),
    );

    // Drive the chunked replay to completion.
    // 日本語: 分割リプレイを最後まで進める。
    for (let i = 0; i < 50; i++) {
      const len = staticItemsSpy.mock.calls.at(-1)?.[0].length ?? 0;
      if (len === TOTAL) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(TOTAL);

    // Re-render with a bumped key — analogous to refreshStatic() firing.
    // The very next render must immediately drop back to the first chunk;
    // if reset were deferred to useEffect, <Static> would receive 203 items
    // first and Ink would do the synchronous full-history layout the PR is
    // meant to avoid.
    //
    // 日本語
    // key を増やして再描画する（refreshStatic() が発火したのと同等）。直後の描画で
    // ただちに最初のチャンクまで戻らなければならない。リセットが useEffect まで遅れると、
    // <Static> がまず 203 件を受け取り、この PR が避けたい全履歴の同期レイアウトを Ink が行ってしまう。
    rerender(
      <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
        <UIActionsContext.Provider value={createUIActions()}>
          <UIStateContext.Provider
            value={createUIState({ history, historyRemountKey: 2 })}
          >
            <OverflowProvider>
              <MainContent />
            </OverflowProvider>
          </UIStateContext.Provider>
        </UIActionsContext.Provider>
      </AppContext.Provider>,
    );

    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(53);
  });

  // 【補足】display.suppressOnRestore が付いた履歴（セッション復元時に表示しない項目）は
  // 描画されず、履歴折りたたみの要約（collapse-summary）は描画されることを確認する。
  it('filters out suppressed history items from rendering', async () => {
    staticItemsSpy.mockClear();
    historyItemDisplayPropsSpy.mockClear();
    const history = [
      { type: 'user' as const, id: 1, text: 'hello' },
      {
        type: 'gemini' as const,
        id: 2,
        text: 'hi',
        display: { suppressOnRestore: true },
      },
      {
        type: 'info' as const,
        id: 3,
        text: 'History collapsed: 1 messages hidden.',
        display: { kind: 'collapse-summary' as const },
      },
    ];
    const uiState = createUIState({ history });
    renderMainContent(uiState);
    expect(historyItemDisplayPropsSpy).toHaveBeenCalled();
    const renderedHistoryItems = historyItemDisplayPropsSpy.mock.calls.map(
      (c) => c[0].item,
    );
    // Unsuppressed user message and collapse-summary should render (summary has no suppressOnRestore)
    // 日本語: 抑制されていないユーザーメッセージと折りたたみ要約は描画される（要約には suppressOnRestore がない）。
    expect(renderedHistoryItems).toHaveLength(2);
    expect(renderedHistoryItems.find((i) => i.id === 1)).toMatchObject({
      id: 1,
    });
    expect(renderedHistoryItems.find((i) => i.id === 3)).toMatchObject({
      id: 3,
    });
    // Suppressed gemini item should NOT render
    // 日本語: 抑制されたモデル応答（gemini）項目は描画されない。
    expect(renderedHistoryItems.find((i) => i.id === 2)).toBeUndefined();
  });

  it('does NOT reset progressive replay when only currentModel changes (PR #4119 regression guard)', async () => {
    // Wenshao's review on PR #4119: if AppContainer splits the model-change
    // wiring into two separate effects (setCurrentModel first, refreshStatic
    // -> historyRemountKey bump second), there is a render where currentModel
    // is new but historyRemountKey is still the old value. <Static>'s key is
    // `${historyRemountKey}-${currentModel}`, so the key changes (Ink remounts
    // Static), but the render-phase reset (lastRemountKey !== historyRemountKey)
    // does NOT fire — so the new <Static> is mounted with the full pre-catch-up
    // replayCount, and Ink does the synchronous full-history layout the PR is
    // meant to avoid.
    //
    // This test reproduces only the dangerous half of that interleaving:
    // currentModel flips while historyRemountKey is held constant. Under the
    // correct (single-batch) AppContainer wiring this combination never
    // appears in practice, but the test pins the MainContent invariant —
    // currentModel alone must not trigger progressive-replay reset, which
    // makes any future "two-effect" regression visible here as a freeze.
    //
    // 日本語
    // PR #4119 での Wenshao 氏のレビュー指摘: AppContainer がモデル変更の処理を 2 つの別々の
    // エフェクトに分けた場合（先に setCurrentModel、次に refreshStatic → historyRemountKey 増加）、
    // currentModel は新しいのに historyRemountKey はまだ古い値、という描画が 1 回生じる。
    // <Static> の key は `${historyRemountKey}-${currentModel}` なので key は変わり（Ink は Static を
    // 再マウントする）、しかし描画フェーズのリセット（lastRemountKey !== historyRemountKey）は
    // 発火しない。その結果、新しい <Static> が追いつき前の全件分の replayCount でマウントされ、
    // この PR が避けたい全履歴の同期レイアウトを Ink が行ってしまう。
    //
    // このテストは、その交互実行のうち危険な半分だけを再現する: historyRemountKey を固定したまま
    // currentModel だけを切り替える。正しい（1 回にまとめた）AppContainer の配線では実際には
    // この組み合わせは起きないが、このテストは MainContent の不変条件「currentModel 単独では
    // 段階的リプレイをリセットしない」を固定する。これにより、将来「2 エフェクト」型の退行が
    // 起きたときに、ここでフリーズとして検出できる。
    staticItemsSpy.mockClear();
    const history = Array.from({ length: 200 }, (_, i) => ({
      type: 'user' as const,
      id: i,
      text: `msg ${i}`,
    }));
    const TOTAL = 203;

    const { rerender } = renderMainContent(
      createUIState({
        history,
        historyRemountKey: 1,
        currentModel: 'model-a',
      }),
    );

    // Drive the chunked replay to completion (replayCount === TOTAL).
    // 日本語: 分割リプレイを最後まで進める（replayCount === TOTAL になるまで）。
    for (let i = 0; i < 50; i++) {
      const len = staticItemsSpy.mock.calls.at(-1)?.[0].length ?? 0;
      if (len === TOTAL) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(TOTAL);

    // Re-render with a NEW currentModel but the SAME historyRemountKey.
    // <Static>'s key will change (Ink remounts), but replayCount must stay
    // at TOTAL — i.e. progressive replay must NOT re-trigger. Any future
    // refactor that re-introduces a one-render gap between setCurrentModel
    // and the historyRemountKey bump will trip this assertion the moment
    // someone correctly drives the reset off the model dimension instead.
    //
    // 日本語
    // currentModel だけを新しくし、historyRemountKey は同じまま再描画する。<Static> の key は
    // 変わる（Ink が再マウントする）が、replayCount は TOTAL のままでなければならない。つまり
    // 段階的リプレイを再発動してはならない。将来のリファクタリングで setCurrentModel と
    // historyRemountKey 増加の間に描画 1 回分の隙間が再び入り込み、誰かが正しくモデル側の変化で
    // リセットを駆動するようにした瞬間に、このアサーションが引っかかる。
    rerender(
      <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
        <UIActionsContext.Provider value={createUIActions()}>
          <UIStateContext.Provider
            value={createUIState({
              history,
              historyRemountKey: 1,
              currentModel: 'model-b',
            })}
          >
            <OverflowProvider>
              <MainContent />
            </OverflowProvider>
          </UIStateContext.Provider>
        </UIActionsContext.Provider>
      </AppContext.Provider>,
    );

    // No reset means the LAST staticItemsSpy call still received TOTAL.
    // 日本語: リセットされていなければ、staticItemsSpy の最後の呼び出しは依然として TOTAL 件を受け取っている。
    expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(TOTAL);
  });

  // 【補足】詳細表示トグル（Ctrl+O / Alt+T）の配線テスト。ThoughtExpandedContext の
  // allExpanded（全展開フラグ）が、各 HistoryItemDisplay に fullDetail として渡ることを確認する。
  // fullDetail が true だとツール呼び出しなどが省略なしの詳細表示になる。
  describe('fullDetail wiring (Ctrl+O / Alt+T full-detail toggle)', () => {
    const toolGroupHistory = [
      {
        id: 1,
        type: 'tool_group' as const,
        tools: [
          {
            callId: 'a1',
            name: 'bash',
            description: 'run ls',
            status: ToolCallStatus.Success,
            resultDisplay: undefined,
            confirmationDetails: undefined,
          },
        ],
      },
    ];

    const renderWithThoughtExpanded = (
      history: UIState['history'],
      allExpanded: boolean,
    ) =>
      render(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider value={createUIState({ history })}>
              <OverflowProvider>
                <ThoughtExpandedProvider
                  value={{
                    allExpanded,
                    expandedHeadIds: new Set<number>(),
                    toggle: () => {},
                  }}
                >
                  <MainContent />
                </ThoughtExpandedProvider>
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

    it('forwards allExpanded=true from ThoughtExpandedContext as fullDetail', () => {
      historyItemDisplayPropsSpy.mockClear();

      renderWithThoughtExpanded(toolGroupHistory, true);

      const calls = historyItemDisplayPropsSpy.mock.calls.map((c) => c[0]);
      const toolGroup = calls.find((c) => c?.item?.id === 1);
      expect(toolGroup).toBeDefined();
      // MainContent reads allExpanded from context and must forward it to
      // every HistoryItemDisplay as fullDetail — the wiring the deleted
      // TranscriptView used to be the sole producer of.
      // 日本語: MainContent は Context から allExpanded を読み、すべての HistoryItemDisplay に
      // fullDetail として渡さなければならない。この配線は、以前は（削除済みの）TranscriptView だけが担っていた。
      expect(toolGroup.fullDetail).toBe(true);
    });

    it('forwards fullDetail=false when the full-detail toggle is off', () => {
      historyItemDisplayPropsSpy.mockClear();

      renderWithThoughtExpanded(toolGroupHistory, false);

      const calls = historyItemDisplayPropsSpy.mock.calls.map((c) => c[0]);
      const toolGroup = calls.find((c) => c?.item?.id === 1);
      expect(toolGroup).toBeDefined();
      expect(toolGroup.fullDetail).toBe(false);
    });
  });

  // 【補足】Static 経路での「ツールグループの結合」の扱いを検証するテスト群。
  // VP 経路では連続するツールグループ（tool_group）を 1 つにまとめて表示するが、
  // Static 経路では結合しない（理由は各テストのコメント参照）。
  describe('compact mode + Static path (useTerminalBuffer=false)', () => {
    it('skips cross-group merge in Static mode to avoid screen flash (issue #4794)', () => {
      staticItemsSpy.mockClear();
      historyItemDisplayPropsSpy.mockClear();

      // Two consecutive tool_groups that mergeCompactToolGroups would normally
      // consolidate into a single item. In Static mode this merge MUST be
      // skipped because Ink's <Static> is append-only and cannot handle
      // item-count changes without a full clearTerminal + remount (flash).
      //
      // 日本語
      // 連続する 2 つの tool_group。通常なら mergeCompactToolGroups が 1 項目にまとめる。
      // しかし Static モードではこの結合を必ず省かなければならない。Ink の <Static> は
      // 追記専用で、項目数の変化（2 件 → 1 件）には画面全体のクリア（clearTerminal）と
      // 再マウントでしか対応できず、画面がちらつく（flash）ため。
      const history = [
        {
          id: 1,
          type: 'tool_group' as const,
          tools: [
            {
              callId: 'a1',
              name: 'bash',
              description: 'run ls',
              status: ToolCallStatus.Success,
              resultDisplay: undefined,
              confirmationDetails: undefined,
            },
          ],
        },
        {
          id: 2,
          type: 'tool_group' as const,
          tools: [
            {
              callId: 'b1',
              name: 'bash',
              description: 'run wc',
              status: ToolCallStatus.Success,
              resultDisplay: undefined,
              confirmationDetails: undefined,
            },
          ],
        },
      ];

      // Render with compactMode=true and useTerminalBuffer=false (default Static path).
      // 日本語: compactMode=true・useTerminalBuffer=false（既定の Static 経路）で描画する。
      // 【注意: 実装との差異】compactMode は #5666 で削除済みで、ここでは実際には何も設定していない
      // （useTerminalBuffer も未指定 = Static 経路）。コメントは削除前の名残。
      render(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider value={createUIState({ history })}>
              <OverflowProvider>
                <MainContent />
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

      // 3 prefix items (header / debug / notifications) + 2 raw history items
      // The 2 tool_groups should NOT be merged into 1.
      // 日本語: 先頭項目 3 つ（ヘッダー / デバッグ / 通知）+ 未加工の履歴 2 件。
      // 2 つの tool_group が 1 つに結合されていてはならない。
      expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(5);
      // Verify both tool_group ids are present via historyItemDisplayPropsSpy.
      // 日本語: historyItemDisplayPropsSpy を使って、両方の tool_group の id があることを確かめる。
      const renderedIds = historyItemDisplayPropsSpy.mock.calls
        .map((call) => call[0].item.id)
        .filter((id) => id === 1 || id === 2);
      expect(renderedIds).toEqual([1, 2]);
    });

    it('preserves tool_use_summary as standalone line when merge is skipped (Static mode)', () => {
      staticItemsSpy.mockClear();
      historyItemDisplayPropsSpy.mockClear();

      // History with a tool_group followed by its tool_use_summary, then another tool_group.
      // When merge is skipped (Static mode), absorbedCallIds returns EMPTY_ABSORBED_CALL_IDS
      // so isSummaryAbsorbed returns false — the summary MUST pass through as a standalone
      // item and render as `● <label>` line in HistoryItemDisplay.
      //
      // 日本語
      // tool_group、その後に続く tool_use_summary（直前のツール呼び出しを 1 行で要約した項目）、
      // さらに別の tool_group という履歴。結合が省かれる（Static モード）場合、absorbedCallIds は
      // EMPTY_ABSORBED_CALL_IDS を返すので isSummaryAbsorbed は false になる。したがって要約は
      // 単独の項目としてそのまま通り、HistoryItemDisplay で `● <ラベル>` の行として描画されなければならない。
      // 【補足】要約がツールグループに吸収された扱いのまま結合が省かれると、要約がどこにも表示されなくなる。
      const history = [
        {
          id: 1,
          type: 'tool_group' as const,
          tools: [
            {
              callId: 'a1',
              name: 'bash',
              description: 'run ls',
              status: ToolCallStatus.Success,
              resultDisplay: undefined,
              confirmationDetails: undefined,
            },
          ],
        },
        {
          id: 2,
          type: 'tool_use_summary' as const,
          precedingToolUseIds: ['a1'],
          summary: 'Searched in auth/',
        },
        {
          id: 3,
          type: 'tool_group' as const,
          tools: [
            {
              callId: 'b1',
              name: 'bash',
              description: 'run wc',
              status: ToolCallStatus.Success,
              resultDisplay: undefined,
              confirmationDetails: undefined,
            },
          ],
        },
      ];

      render(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider value={createUIState({ history })}>
              <OverflowProvider>
                <MainContent />
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

      // 3 prefix items (header / debug / notifications) + 3 raw history items
      // (tool_group + tool_use_summary + tool_group). The summary must NOT be dropped.
      // 日本語: 先頭項目 3 つ（ヘッダー / デバッグ / 通知）+ 未加工の履歴 3 件
      // （tool_group + tool_use_summary + tool_group）。要約が落とされてはならない。
      expect(staticItemsSpy.mock.calls.at(-1)?.[0]).toHaveLength(6);
      // Verify all three history item ids are present.
      // 日本語: 3 つの履歴項目の id がすべてそろっていることを確かめる。
      const renderedIds = historyItemDisplayPropsSpy.mock.calls
        .map((call) => call[0].item.id)
        .filter((id) => id === 1 || id === 2 || id === 3);
      expect(renderedIds).toEqual([1, 2, 3]);
    });
  });

  // 【補足】VP（仮想ビューポート / 仮想スクロール）経路のテスト群。設定 ui.useTerminalBuffer が
  // true のとき、MainContent は <Static> を使わず ScrollableList に全項目を渡す。
  // ScrollableList に渡す data の id の規則（lastVpDataIds() で検証する値）:
  //   - Number.MIN_SAFE_INTEGER: 先頭に必ず入るバナー（ヘッダー）用の番兵項目
  //   - 正の数: 確定済み履歴の id
  //   - 負の数: 処理中項目の位置（-1 = 1 番目、-2 = 2 番目 …）
  describe('virtual viewport path (ui.useTerminalBuffer)', () => {
    // 【補足】VP 経路では ScrollableList が使われ、<Static> は一切使われないこと、
    // 履歴項目が順番どおりにリストへ入ることを確認する。
    it('renders ScrollableList and skips <Static> entirely when useTerminalBuffer is true', () => {
      staticPropsSpy.mockClear();
      scrollableListPropsSpy.mockClear();

      const { lastFrame } = renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [
            { id: 1, type: 'user', text: 'hello' },
            { id: 2, type: 'gemini', text: 'world' },
          ],
        }),
      );

      expect(scrollableListPropsSpy).toHaveBeenCalled();
      expect(staticPropsSpy).not.toHaveBeenCalled();
      expect(lastFrame()).toContain('APP_HEADER:1.2.3');
      // Items reach VP via renderItem
      // 日本語: 項目は renderItem を通じて VP（仮想スクロールのリスト）に届く。
      expect(lastFrame()).toMatch(/VP_ITEM:1[\s\S]*VP_ITEM:2/);
    });

    // 【補足】`/btw`（本筋の会話とは別に横から質問するコマンド）の回答パネルとの
    // スクロール操作の取り合いを確認する。hasFocus はキーボード・ホイールのスクロールを
    // 会話リスト（ScrollableList）が受け取るかどうか。
    //   1. /btw なし → 会話リストがフォーカスを持つ（true）
    //   2. 回答待ち（isPending）→ パネルにまだスクロール領域がないので会話リストが保持（true）
    //   3. 回答が届いた → パネル側にスクロールを渡す（false）
    it('hands keyboard and wheel scrolling to the /btw answer panel once its viewport exists', () => {
      scrollableListPropsSpy.mockClear();
      renderMainContent(createUIState({ useTerminalBuffer: true }));

      expect(scrollableListPropsSpy.mock.calls.at(-1)?.[0].hasFocus).toBe(true);

      // A pending answer has no scroller yet, so the transcript keeps the keys
      // instead of leaving the pending window with no scroll owner at all.
      // 日本語: 回答待ちの間はまだスクローラーが無いので、会話側がキー操作を保持する。
      // そうしないと、待機中の画面にスクロールを担当するものが誰もいなくなってしまう。
      scrollableListPropsSpy.mockClear();
      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          btwItem: {
            type: 'btw',
            btw: { question: 'side', answer: '', isPending: true },
          },
        }),
      );

      expect(scrollableListPropsSpy.mock.calls.at(-1)?.[0].hasFocus).toBe(true);

      scrollableListPropsSpy.mockClear();
      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          btwItem: {
            type: 'btw',
            btw: { question: 'side', answer: 'long answer', isPending: false },
          },
        }),
      );

      expect(scrollableListPropsSpy.mock.calls.at(-1)?.[0].hasFocus).toBe(
        false,
      );
    });

    // Shared fixtures for the #9420 collapse tests. A tool batch renders
    // twice transiently — the committed history copy plus the live pending
    // copy — and both copies carry the same scheduler-minted `batchId`.
    // The collapse matches on that identity, never on callIds: callIds are
    // not globally unique (deterministic ids re-minted after core-history
    // compaction, provider wire-id reuse).
    //
    // 日本語
    // #9420 の重複解消（collapse）テスト用の共通データ。ツール実行の 1 バッチは一時的に 2 回
    // 描画される — 確定済み履歴に入ったコピーと、処理中領域の生きたコピー — そして両方とも
    // スケジューラーが発行した同じ `batchId` を持つ。重複解消はこの識別子で照合し、callId では
    // 決して照合しない。callId は全体で一意ではないため（コア履歴の圧縮後に決定的な id が
    // 振り直される、プロバイダーの通信上の id が再利用される、など）。
    // 【補足】
    // - toolGroupFixture: 指定した callId のツール（実行中）を持つ tool_group を作る（batchId なし）
    // - batched: それに batchId を付けたもの
    // - lastVpDataIds: 最後に ScrollableList へ渡された data の id 一覧を返す
    const toolGroupFixture = (...callIds: string[]) => ({
      type: 'tool_group' as const,
      tools: callIds.map((callId) => ({
        callId,
        name: 'read_file',
        description: `read ${callId}`,
        status: ToolCallStatus.Executing,
        resultDisplay: undefined,
        confirmationDetails: undefined,
      })),
    });
    const batched = (batchId: string, ...callIds: string[]) => ({
      ...toolGroupFixture(...callIds),
      batchId,
    });
    const lastVpDataIds = () =>
      scrollableListPropsSpy.mock.calls
        .at(-1)?.[0]
        .data.map((item: { id: number }) => item.id);

    it('collapses a tool_group duplicated across history and pending (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [{ id: 1, ...batched('batch-1', 'call-A', 'call-B') }],
          pendingHistoryItems: [batched('batch-1', 'call-A', 'call-B')],
        }),
      );

      // The same in-flight tool batch must render once (the live pending
      // copy, negative id), not twice (history id 1 + pending id -1). The
      // exact list data is pinned so a duplicate that both replaces and
      // appends is caught (a substring check passes with two -1 rows).
      //
      // 日本語
      // 同じ実行中のツールバッチは 2 回（履歴の id 1 + 処理中の id -1）ではなく、1 回
      // （生きている処理中のコピー、負の id）だけ描画されなければならない。リストの data を
      // 完全一致で固定しているので、「置き換え」と「追加」を両方してしまう重複も検出できる
      // （部分一致の検査だと -1 の行が 2 つあっても通ってしまう）。
      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, -1]);
    });

    it('collapses a duplicated tool_group separated by pending items (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [{ id: 1, ...batched('batch-1', 'dup-call') }],
          // The real lifecycle: onComplete commits the batch to history, then
          // the continuation stream appends thought/content pending items
          // before the scheduler clears the stale live copy — so the two
          // copies are not adjacent in the combined list.
          //
          // 日本語
          // 実際のライフサイクル: onComplete がバッチを履歴に確定し、続いてストリームの続きが
          // 思考・本文の処理中項目を追加し、その後でスケジューラーが古い生きたコピーを消す。
          // そのため 2 つのコピーは結合後のリスト上で隣り合っていない。
          pendingHistoryItems: [
            { type: 'gemini_thought' as const, text: 'thinking' },
            batched('batch-1', 'dup-call'),
          ],
        }),
      );

      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, -1, -2]);
    });

    it('collapses a tool_group duplicated within the pending list (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          pendingHistoryItems: [
            batched('batch-1', 'dup-call'),
            batched('batch-1', 'dup-call'),
          ],
        }),
      );

      // Only the later (more current) copy survives.
      // 日本語: 後ろにある（より新しい）コピーだけが残る。
      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, -2]);
    });

    it('collapses pending duplicates separated by other pending items (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          pendingHistoryItems: [
            batched('batch-1', 'dup-call'),
            { type: 'gemini_thought' as const, text: 'between' },
            batched('batch-1', 'dup-call'),
          ],
        }),
      );

      // The later (more current) copy survives even though the copies are
      // not adjacent; it keeps its original positional id (-3).
      // 日本語: コピーが隣り合っていなくても、後ろの（より新しい）コピーが残る。
      // その項目は元の位置に基づく id（-3）を保つ。
      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, -2, -3]);
    });

    // 【補足】ここから「消してはいけない」ケース。batchId が異なる無関係のバッチは
    // 重複とみなさず、すべて並べて表示する。
    it('keeps tool_groups of unrelated batches side by side (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [
            { id: 1, ...batched('batch-1', 'call-A') },
            { id: 2, ...batched('batch-2', 'call-B') },
          ],
          pendingHistoryItems: [batched('batch-3', 'call-C')],
        }),
      );

      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, 1, 2, -1]);
    });

    it('keeps committed tool_groups sharing callIds when no pending copy is live (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          // Two committed batches with identical callIds (e.g. accepted-
          // speculation runs whose synthetic callIds collide) and no live
          // pending copy: nothing is duplicated, both rows must survive.
          // Restored-session groups carry no batchId and take this shape.
          //
          // 日本語
          // 同一の callId を持つ確定済みバッチが 2 つ（例: 採用された投機実行（speculation）で
          // 合成された callId が衝突した場合）あり、生きた処理中コピーはない。何も重複していない
          // ので、両方の行が残らなければならない。復元したセッションのグループは batchId を
          // 持たず、この形になる。
          history: [
            { id: 1, ...toolGroupFixture('dup-call') },
            { id: 2, type: 'gemini_thought' as const, text: 'between' },
            { id: 3, ...toolGroupFixture('dup-call') },
          ],
        }),
      );

      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, 1, 2, 3]);
    });

    it('keeps an unrelated committed batch that collides with a live batch before it commits (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          // Pre-commit shape: the live batch ('batch-new') has not been
          // committed yet, so it has no stale copy in history. The
          // committed row belongs to an unrelated earlier batch whose
          // callIds merely collide (ids re-minted after core-history
          // compaction, provider wire-id reuse) and must keep rendering
          // for the whole execution window of the new batch.
          //
          // 日本語
          // 確定前の形: 生きたバッチ（'batch-new'）はまだ確定されていないので、履歴に古いコピーは無い。
          // 確定済みの行は、callId がたまたま衝突しただけの（コア履歴の圧縮後の id 振り直し、
          // プロバイダーの id 再利用）無関係な以前のバッチのもので、新しいバッチの実行中ずっと
          // 表示され続けなければならない。
          history: [{ id: 1, ...batched('batch-old', 'dup-call') }],
          pendingHistoryItems: [batched('batch-new', 'dup-call')],
        }),
      );

      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, 1, -1]);
    });

    it('keeps earlier committed batches whose callIds collide with the live pending batch (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          // The unrelated earlier batch ('batch-old') sharing the live
          // batch's callIds must keep rendering; only the stale committed
          // copy of the live batch itself (id 3, 'batch-live') collapses
          // against the pending copy.
          //
          // 日本語
          // 生きたバッチと同じ callId を持つ、無関係な以前のバッチ（'batch-old'）は表示され続けなければ
          // ならない。処理中コピーとの重複として消えるのは、生きたバッチ自身の古い確定済みコピー
          // （id 3、'batch-live'）だけ。
          history: [
            { id: 1, ...batched('batch-old', 'dup-call') },
            { id: 2, type: 'gemini_thought' as const, text: 'between' },
            { id: 3, ...batched('batch-live', 'dup-call') },
          ],
          pendingHistoryItems: [batched('batch-live', 'dup-call')],
        }),
      );

      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, 1, 2, -1]);
    });

    it('collapses two distinct duplicated tool_groups pending at once (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [
            { id: 1, ...batched('batch-A', 'call-A') },
            { id: 2, ...batched('batch-B', 'call-B') },
          ],
          pendingHistoryItems: [
            batched('batch-A', 'call-A'),
            batched('batch-B', 'call-B'),
          ],
        }),
      );

      // Each live batch collapses exactly its own committed copy — the
      // bookkeeping must key per batch, not collapse into one shared slot.
      // 日本語: 生きた各バッチは、ちょうど自分自身の確定済みコピーだけを消す。記録はバッチごとに
      // キーを分けて持つ必要があり、1 つの共有スロットにまとめてはならない。
      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, -1, -2]);
    });

    // 【補足】古い確定済みコピーが履歴の末尾でなくても（後ろに思考項目があっても）消えることを確認する。
    it('collapses a stale committed copy that is not the last history item (#9420)', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [
            { id: 1, ...batched('batch-1', 'dup-call') },
            { id: 2, type: 'gemini_thought' as const, text: 'after' },
          ],
          pendingHistoryItems: [batched('batch-1', 'dup-call')],
        }),
      );

      expect(lastVpDataIds()).toEqual([Number.MIN_SAFE_INTEGER, 2, -1]);
    });

    // 【補足】measureAtFullHeight（高さ制限なしで項目の全高を測る指示）を ScrollableList に
    // 出すのは、処理中の承認待ちが「プロンプトをプレーンテキストでそのまま見せる info 型」の
    // ときだけであることを確認する。例: メモリーへ書き込む内容を一字一句確認させる場合、
    // 途中で切り詰めるとユーザーが内容を確認できないまま承認してしまう。
    // MCP ツールの承認のような通常の確認では false のまま。
    it('requests a full-height measurement only for pending plain-text confirmations', () => {
      scrollableListPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          pendingHistoryItems: [
            {
              type: 'tool_group',
              tools: [
                {
                  callId: 'write-memory',
                  name: 'context_remember',
                  description: 'remember content',
                  status: ToolCallStatus.Confirming,
                  resultDisplay: undefined,
                  confirmationDetails: {
                    type: 'info',
                    title: 'Confirm exact content',
                    prompt: 'literal content',
                    renderPromptAsPlainText: true,
                    onConfirm: vi.fn(async () => {}),
                  },
                },
              ],
            },
          ],
        }),
      );

      expect(
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].measureAtFullHeight,
      ).toBe(true);

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          pendingHistoryItems: [
            {
              type: 'tool_group',
              tools: [
                {
                  callId: 'search-memory',
                  name: 'context_search',
                  description: 'search context',
                  status: ToolCallStatus.Confirming,
                  resultDisplay: undefined,
                  confirmationDetails: {
                    type: 'mcp',
                    title: 'Confirm MCP tool',
                    serverName: 'external-context',
                    toolName: 'context_search',
                    toolDisplayName: 'context_search',
                    onConfirm: vi.fn(async () => {}),
                  },
                },
              ],
            },
          ],
        }),
      );

      expect(
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].measureAtFullHeight,
      ).toBe(false);
    });

    // 【補足】VP モードでも ShowMoreLines（ctrl+s ヒント）が OverflowProvider の内側で
    // マウントされることを確認する。以前 OverflowProvider の配置を誤り、VP モードでは
    // ヒントが一切出なくなる不具合があったための回帰テスト。
    it('keeps ShowMoreLines reachable in VP mode (regression of OverflowProvider misplacement)', () => {
      const { lastFrame } = renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          constrainHeight: true,
          // Build pending content tall enough that ShowMoreLines would announce
          // hidden lines if it sees the overflow context. We don't assert the
          // hidden-line count here (depends on OverflowContext internals); the
          // smoke check is that <ShowMoreLines> mounts at all, which the
          // previous OverflowProvider-misplacement bug suppressed.
          //
          // 日本語
          // ShowMoreLines が overflow Context を見られれば隠れた行を案内するくらい背の高い
          // 処理中コンテンツを作る。隠れた行数はここでは検証しない（OverflowContext の内部実装に
          // 依存するため）。最低限の確認は <ShowMoreLines> がそもそもマウントされることで、
          // これは以前の OverflowProvider 配置ミスの不具合で妨げられていた。
          pendingHistoryItems: [
            {
              type: 'gemini',
              text: Array.from({ length: 200 }, (_, i) => `line ${i}`).join(
                '\n',
              ),
            },
          ],
        }),
      );

      // SHOW_MORE = live overflow context; OVERFLOW_DISCONNECTED = mounted
      // but the OverflowProvider does not wrap it (the previous bug).
      // 日本語: SHOW_MORE = 生きた overflow Context とつながっている。OVERFLOW_DISCONNECTED =
      // マウントはされたが OverflowProvider に包まれていない（以前の不具合の状態）。
      expect(lastFrame()).toContain('SHOW_MORE');
      expect(lastFrame()).not.toContain('OVERFLOW_DISCONNECTED');
    });

    // 【補足】VP 経路でも、確定済み履歴の各項目にソースコピー番号のオフセットが
    // renderItem 経由で渡されることを確認する（Static 経路で既にあった約束を VP にも適用）。
    it('threads source-copy index offsets into renderItem for static history', () => {
      historyItemDisplayPropsSpy.mockClear();

      renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          history: [
            {
              id: 1,
              type: 'gemini_content',
              text: ['```mermaid', 'flowchart TD', '  A --> B', '```'].join(
                '\n',
              ),
            },
            {
              id: 2,
              type: 'gemini_content',
              text: ['```mermaid', 'flowchart TD', '  C --> D', '```'].join(
                '\n',
              ),
            },
          ],
        }),
      );

      // Both items routed through renderItem; the SECOND one's offsets must
      // include the mermaid block from item #1 — i.e. mermaidBlockCount > 0
      // for the second call. This is the legacy contract; VP path was missing
      // it until the audit follow-up.
      //
      // 日本語
      // 両方の項目が renderItem を通る。2 番目の項目のオフセットには項目 #1 の mermaid ブロックが
      // 含まれていなければならない — つまり 2 回目の呼び出しでは mermaidBlockCount > 0。
      // これは従来（Static 経路）からの約束で、VP 経路では監査の追加対応までこれが抜けていた。
      // 【注意: 実装との差異】実際のアサーションは sourceCopyIndexOffsets が定義されていることだけを
      // 確認しており、件数（> 0）までは検証していない。また実際のフィールド名は
      // mermaidBlockCount ではなく codeBlockLanguageCounts（言語ごとの Map）。
      const calls = historyItemDisplayPropsSpy.mock.calls.map((c) => c[0]);
      const item2Call = calls.find((p) => p?.item?.id === 2);
      expect(item2Call).toBeDefined();
      expect(item2Call.sourceCopyIndexOffsets).toBeDefined();
    });

    // 【補足】性能のためのテスト。renderItem（各項目を描く関数）の参照が変わると、
    // ScrollableList は全項目を描き直す。activePtyId（実行中のシェル疑似端末の ID）は
    // シェル実行中に頻繁に変わるが処理中項目にしか関係しないので、MainContent は
    // useCallback の依存配列に入れず ref（useRef: 再描画を起こさずに最新値を保持する箱）経由で読む。
    // その結果、activePtyId が変わっても renderItem が同一参照（toBe）のままであることを確認する。
    it('reads pending-only UI state via refs (renderItem callback identity stable across activePtyId flips)', () => {
      scrollableListPropsSpy.mockClear();

      // History / pending / slashCommands arrays MUST be reused across the two
      // renders — otherwise their new references invalidate
      // `mergedHistory` / `allVirtualItems` / renderItem's own slashCommands
      // dep and cascade independently of the activePtyId field we're testing.
      // The test fixture defaults create fresh `[]` literals on each call;
      // pin them to stable refs here to isolate the flip.
      //
      // 日本語
      // history / pending / slashCommands の配列は 2 回の描画で同じものを使い回さなければならない。
      // そうしないと新しい参照によって `mergedHistory` / `allVirtualItems` / renderItem 自身の
      // slashCommands 依存が無効化され、検証したい activePtyId とは無関係に連鎖的に作り直されてしまう。
      // テスト用の既定値は呼び出しごとに新しい `[]` リテラルを作るので、ここで安定した参照に
      // 固定して、切り替えの影響だけを切り出す。
      // 【補足】JavaScript では `[] !== []`（中身が同じでも別オブジェクト）なので、
      // React のメモ化は「変わった」と判断する。
      const stableHistory: UIState['history'] = [
        { id: 1, type: 'user', text: 'hello' },
      ];
      const stablePending: UIState['pendingHistoryItems'] = [];
      const stableSlashCommands: UIState['slashCommands'] = [];

      // Render once without an active shell.
      // 日本語: まず実行中のシェルが無い状態で 1 回描画する。
      const { rerender } = renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          activePtyId: undefined,
          history: stableHistory,
          pendingHistoryItems: stablePending,
          slashCommands: stableSlashCommands,
        }),
      );

      const firstRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;

      // Flip activePtyId; identical re-render except this one streaming-state field.
      // 日本語: activePtyId を切り替える。このストリーミング状態のフィールド 1 つ以外は同一の再描画。
      rerender(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider
              value={createUIState({
                useTerminalBuffer: true,
                activePtyId: 1,
                history: stableHistory,
                pendingHistoryItems: stablePending,
                slashCommands: stableSlashCommands,
              })}
            >
              <OverflowProvider>
                <MainContent />
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

      const secondRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;

      // If activePtyId were still a useCallback dep, the identity would
      // change here and static items would re-render on every shell tick.
      // The ref-based read keeps identity stable.
      // 日本語: もし activePtyId がまだ useCallback の依存に入っていたら、ここで参照が変わり、
      // シェルの更新のたびに確定済み項目が再描画されてしまう。ref 経由で読むことで参照が安定する。
      expect(secondRenderItem).toBe(firstRenderItem);
    });

    // 【補足】処理中項目が無いときに表示領域の高さ（availableTerminalHeight）だけが
    // 変わっても、renderItem の参照は変わらない（確定済み項目を無駄に描き直さない）ことを確認する。
    // 高さ制限は処理中項目にだけ効くため。端末のリサイズ時などに効いてくる。
    it('keeps renderItem stable when the viewport height changes without pending content', () => {
      scrollableListPropsSpy.mockClear();

      const stableHistory: UIState['history'] = [
        { id: 1, type: 'user', text: 'hello' },
      ];
      const stablePending: UIState['pendingHistoryItems'] = [];
      const stableSlashCommands: UIState['slashCommands'] = [];
      const { rerender } = renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          availableTerminalHeight: 12,
          constrainHeight: true,
          history: stableHistory,
          pendingHistoryItems: stablePending,
          slashCommands: stableSlashCommands,
        }),
      );

      const firstRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;

      rerender(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider
              value={createUIState({
                useTerminalBuffer: true,
                availableTerminalHeight: 10,
                constrainHeight: true,
                history: stableHistory,
                pendingHistoryItems: stablePending,
                slashCommands: stableSlashCommands,
              })}
            >
              <OverflowProvider>
                <MainContent />
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

      const secondRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;
      expect(secondRenderItem).toBe(firstRenderItem);
    });

    // 【補足】show-more モード（ctrl+s で constrainHeight=false）になったら、確定済み項目の
    // 高さ上限を外すことを確認する。
    //   - 制限中: availableTerminalHeight = staticAreaMaxItemHeight（既定値 100）、
    //     LLM 応答の上限 availableTerminalHeightLlm = 65536（MAX_GEMINI_MESSAGE_LINES）
    //   - 解除後: 両方 undefined（上限なし）。renderItem の参照も変わり、全項目が描き直される。
    it('releases static item height caps when show-more mode is enabled', () => {
      scrollableListPropsSpy.mockClear();
      historyItemDisplayPropsSpy.mockClear();

      const stableHistory: UIState['history'] = [
        { id: 1, type: 'gemini_content', text: 'long output' },
      ];
      const stablePending: UIState['pendingHistoryItems'] = [];
      const stableSlashCommands: UIState['slashCommands'] = [];
      const { rerender } = renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          constrainHeight: true,
          history: stableHistory,
          pendingHistoryItems: stablePending,
          slashCommands: stableSlashCommands,
        }),
      );

      const firstRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;
      expect(historyItemDisplayPropsSpy.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          availableTerminalHeight: 100,
          availableTerminalHeightLlm: 65536,
        }),
      );

      rerender(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider
              value={createUIState({
                useTerminalBuffer: true,
                constrainHeight: false,
                history: stableHistory,
                pendingHistoryItems: stablePending,
                slashCommands: stableSlashCommands,
              })}
            >
              <OverflowProvider>
                <MainContent />
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

      const secondRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;
      expect(secondRenderItem).not.toBe(firstRenderItem);
      expect(historyItemDisplayPropsSpy.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          availableTerminalHeight: undefined,
          availableTerminalHeightLlm: undefined,
        }),
      );
    });

    // 【補足】処理中項目がある場合は、高さ制限の解除（constrainHeight=false）に合わせて
    // renderItem が作り直され、処理中項目の高さ上限（12）が外れて undefined になることを確認する。
    // 作り直されないと、ctrl+s を押しても処理中の出力が切り詰められたままになる。
    it('re-renders pending items when virtual viewport height constraints change', () => {
      scrollableListPropsSpy.mockClear();
      historyItemDisplayPropsSpy.mockClear();

      const stableHistory: UIState['history'] = [];
      const stablePending: UIState['pendingHistoryItems'] = [
        { type: 'gemini_content', text: 'pending' },
      ];
      const stableSlashCommands: UIState['slashCommands'] = [];
      const { rerender } = renderMainContent(
        createUIState({
          useTerminalBuffer: true,
          availableTerminalHeight: 12,
          constrainHeight: true,
          history: stableHistory,
          pendingHistoryItems: stablePending,
          slashCommands: stableSlashCommands,
        }),
      );

      const firstRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;
      expect(historyItemDisplayPropsSpy.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ availableTerminalHeight: 12 }),
      );

      rerender(
        <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
          <UIActionsContext.Provider value={createUIActions()}>
            <UIStateContext.Provider
              value={createUIState({
                useTerminalBuffer: true,
                availableTerminalHeight: 12,
                constrainHeight: false,
                history: stableHistory,
                pendingHistoryItems: stablePending,
                slashCommands: stableSlashCommands,
              })}
            >
              <OverflowProvider>
                <MainContent />
              </OverflowProvider>
            </UIStateContext.Provider>
          </UIActionsContext.Provider>
        </AppContext.Provider>,
      );

      const secondRenderItem =
        scrollableListPropsSpy.mock.calls.at(-1)?.[0].renderItem;
      expect(secondRenderItem).not.toBe(firstRenderItem);
      expect(historyItemDisplayPropsSpy.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({ availableTerminalHeight: undefined }),
      );
    });
  });

  // #6809: the pending-region maxHeight backstop must stay ON while streaming
  // (Responding) so streaming tables don't yank the viewport to the top
  // (#6421), but drop in show-more mode once streaming has settled to a static
  // confirmation (WaitingForConfirmation) so a tall diff renders every row.
  //
  // 日本語
  // #6809: 処理中領域の maxHeight による最終防衛線（backstop）は、ストリーミング中（Responding）は
  // 有効のままにしておく必要がある。そうしないとストリーミング中の表がビューポートを先頭まで
  // 引っ張り上げてしまう（#6421）。一方、show-more モードでストリーミングが落ち着いて静的な確認画面
  // （WaitingForConfirmation）になったら外し、背の高い diff でも全行を描画できるようにする。
  // 【補足】3 つのケースを順に確認する:
  //   1. constrainHeight=false + Responding → maxHeight=5（防衛線あり）
  //   2. constrainHeight=false + WaitingForConfirmation → maxHeight=undefined（防衛線なし）
  //   3. constrainHeight=true + Idle → maxHeight=5（制限モードでは常に防衛線あり）
  it('gates the pending-region maxHeight backstop on streamingState (#6809)', () => {
    // 【補足】記録した Box の props から、処理中領域を囲むラッパー
    // （flexShrink: 0 かつ overflow: 'hidden' の Box）だけを抜き出す。
    const wrapperProps = () =>
      boxPropsSpy.mock.calls
        .map((c) => c[0])
        .filter(
          (p: { flexShrink?: number; overflow?: string }) =>
            p.flexShrink === 0 && p.overflow === 'hidden',
        );

    boxPropsSpy.mockClear();
    renderMainContent(
      createUIState({
        pendingHistoryItems: [{ type: 'gemini_content', text: 'x' }],
        availableTerminalHeight: 5,
        constrainHeight: false,
        streamingState: StreamingState.Responding,
      }),
    );
    expect(
      wrapperProps().some((p: { maxHeight?: number }) => p.maxHeight === 5),
    ).toBe(true);

    boxPropsSpy.mockClear();
    renderMainContent(
      createUIState({
        pendingHistoryItems: [{ type: 'gemini_content', text: 'x' }],
        availableTerminalHeight: 5,
        constrainHeight: false,
        streamingState: StreamingState.WaitingForConfirmation,
      }),
    );
    expect(
      wrapperProps().some(
        (p: { maxHeight?: number }) => p.maxHeight === undefined,
      ),
    ).toBe(true);

    // Constrained mode (#6421): constrainHeight alone must engage the
    // backstop even when not streaming, so streaming tables don't yank
    // the viewport to the top.
    // 日本語: 制限モード（#6421）: ストリーミング中でなくても constrainHeight だけで防衛線を
    // 有効にしなければならない。ストリーミング中の表がビューポートを先頭まで引っ張り上げないように。
    boxPropsSpy.mockClear();
    renderMainContent(
      createUIState({
        pendingHistoryItems: [{ type: 'gemini_content', text: 'x' }],
        availableTerminalHeight: 5,
        constrainHeight: true,
        streamingState: StreamingState.Idle,
      }),
    );
    expect(
      wrapperProps().some((p: { maxHeight?: number }) => p.maxHeight === 5),
    ).toBe(true);
  });
});
