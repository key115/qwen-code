/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Text } from 'ink';
import { MainContent } from './MainContent.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';
import { AppContext } from '../contexts/AppContext.js';
import { StreamingContext } from '../contexts/StreamingContext.js';
import {
  ThoughtExpandedProvider,
  type ThoughtExpandedValue,
} from '../contexts/ThoughtExpandedContext.js';
import { ToolCallStatus, StreamingState } from '../types.js';
import type { HistoryItem } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  renderWithProviders,
  withProviders,
  type RenderWithProvidersOptions,
} from '../../test-utils/render.js';
import { LoadedSettings, type Settings } from '../../config/settings.js';

// 【補足】このファイルの役割: MainContent.tsx（会話履歴を表示するメイン領域）のうち、
// 長いツール出力を切り詰めたときに出る「Press ctrl-s to show more lines」ヒントが
// 正直か（ctrl+s で本当に隠れた行が見えるときだけ出るか）を検証する（Issue #10640）。
// 行が隠れる原因は 2 種類あり、区別が重要:
//   A. 高さ予算（height budget）: 1 項目あたりの最大表示高さ（staticAreaMaxItemHeight）。
//      ctrl+s で constrainHeight=false にすると解除される → ヒントを出すべき。
//   B. シェル出力の上限（ui.shellOutputMaxLines、既定 5 行）: 設定値なので
//      ctrl+s では解除できない → ヒントを出してはいけない。
// 以前は B でもヒントが出て、押しても何も起きない「嘘のヒント」になっていた。
// MainContent.test.tsx とは別ファイルにして、本物のコンポーネント階層を通して描画している。

// Settings with a ui.shellOutputMaxLines override for budget-vs-cap tests.
// 日本語: 「高さ予算 vs シェル上限」のテスト用に、ui.shellOutputMaxLines を上書きした設定を作る。
// 【補足】LoadedSettings のコンストラクタ引数は順に
// system / systemDefaults / user / workspace の各設定ファイル、isTrusted（信頼済みフォルダか）、
// メモリー上で移行済みのスコープ集合。ここでは user 設定（3 番目）だけに値を入れている。
const settingsWithShellCap = (shellOutputMaxLines: number) =>
  new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    {
      path: '',
      // InferSettings narrows shellOutputMaxLines to its literal default;
      // the schema accepts any number at runtime.
      // 日本語: InferSettings（スキーマから推論した型）は shellOutputMaxLines を既定値の
      // リテラル型に絞り込んでしまうが、実行時のスキーマは任意の数値を受け付ける（そのため as Settings でキャストする）。
      settings: { ui: { shellOutputMaxLines } } as Settings,
      originalSettings: { ui: { shellOutputMaxLines } } as Settings,
    },
    { path: '', settings: {}, originalSettings: {} },
    true,
    new Set(),
  );

// Rebuilds the exact root structure renderWithProviders mounted (shared
// withProviders wrapper, no hand copy), so rerender() reconciles in place.
//
// 日本語
// renderWithProviders がマウントしたのとまったく同じルート構造を組み直す
// （手書きのコピーではなく共有の withProviders ラッパーを使う）。そのため rerender() は
// ツリーを作り直さず、その場で差分更新（reconcile）される。
// 【補足】構造が少しでも違うと React は別ツリーとみなして全体を再マウントし、
// 「ctrl+s を押した後の更新」ではなく「新規表示」のテストになってしまう。
const wrappedTree = (uiState: UIState, options?: RenderWithProvidersOptions) =>
  withProviders(appTree(uiState), { config: mockConfig, ...options });

// Input/measurement plumbing irrelevant to the overflow decision path.
// 日本語: 入力・サイズ計測まわりの配線は、はみ出し判定の経路とは無関係なのでモックで潰す。
vi.mock('../hooks/useMouseEvents.js', () => ({
  useMouseEvents: vi.fn(),
}));

vi.mock('../utils/measure-element-position.js', () => ({
  measureElementPosition: vi.fn(() => ({
    x: 0,
    y: 0,
    width: 120,
    height: 40,
  })),
  layoutRowForEvent: vi.fn(),
}));

// Skip the virtualization math: drive the real renderItem for every history
// item so each mounts through the real component stack, exactly as the
// visible window of the real VirtualizedList would render it.
//
// 日本語
// 仮想化（virtualization: 画面に見える範囲だけを描画する最適化）の計算は省略し、
// すべての履歴項目に対して本物の renderItem を呼ぶ。こうすると各項目は、本物の
// VirtualizedList が可視範囲を描画するときとまったく同じコンポーネント階層を通ってマウントされる。
// 【補足】vi.importActual で本物のモジュールを読み、ScrollableList だけを
// 「data を全部 map して renderItem する」単純な実装に差し替えている。
vi.mock('./shared/ScrollableList.js', async () => {
  const actual = await vi.importActual<
    typeof import('./shared/ScrollableList.js')
  >('./shared/ScrollableList.js');
  const { Fragment } = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    ScrollableList: (props: {
      data: Array<{ id: number }>;
      renderItem: (info: {
        item: { id: number };
        index: number;
      }) => React.ReactNode;
    }) => (
      <>
        {props.data.map((item, index) => (
          <Fragment key={index}>{props.renderItem({ item, index })}</Fragment>
        ))}
      </>
    ),
  };
});

// 【補足】ヘッダー・通知などは今回の検証と無関係なので、目印の文字列だけを出す
// 軽量なモックに置き換える。テキスト選択コントローラーは何も描画しない。
vi.mock('./AppHeader.js', () => ({
  AppHeader: ({ version }: { version: string }) => (
    <Text>{`APP_HEADER:${version}`}</Text>
  ),
}));

vi.mock('./Notifications.js', () => ({
  Notifications: () => <Text>NOTIFICATIONS</Text>,
}));

vi.mock('./DebugModeNotification.js', () => ({
  DebugModeNotification: () => <Text>DEBUG_NOTIFICATION</Text>,
}));

vi.mock('../selection/use-text-selection.js', () => ({
  TextSelectionController: () => null,
}));

// 【補足】モデルの思考（thought）表示の展開状態。ここではすべて折りたたみ。
const thoughtValue: ThoughtExpandedValue = {
  allExpanded: false,
  expandedHeadIds: new Set(),
  toggle: () => {},
};

// 【補足】検証対象のヒント文言。
const HINT = 'Press ctrl-s to show more lines';

// 【補足】Config は巨大なクラスなので、描画で実際に呼ばれるメソッドだけを持つ
// オブジェクトを作り、`as unknown as Config` で型を合わせる（テストでよく使う手法）。
const mockConfig = {
  getShouldUseNodePtyShell: () => false,
  getTargetDir: () => '/tmp',
} as unknown as Config;

// 【補足】UI 全体の状態（UIState）の既定値を作るファクトリー。MainContent は
// UIStateContext からこれを読む。テストごとに必要な項目だけを overrides で上書きする
// （Partial<UIState> は「全プロパティを省略可能にした型」）。
// このテストで効いてくる主な項目:
//   - history: 表示する会話履歴
//   - constrainHeight: true なら高さ予算を適用（ctrl+s で false になる）
//   - staticAreaMaxItemHeight: 1 項目あたりの高さ予算（行数）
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
    streamingState: StreamingState.Idle,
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
    isMcpApprovalDialogOpen: false,
    currentMcpApproval: undefined,
    pendingMcpApprovals: [],
    mcpApprovalRemaining: 0,
    isProjectHooksApprovalDialogOpen: false,
    pendingProjectHooks: undefined,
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
    currentModel: 'qwen3-test',
    contextFileNames: [],
    availableTerminalHeight: 40,
    useTerminalBuffer: true,
    mainAreaWidth: 100,
    staticAreaMaxItemHeight: 160,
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
    voiceMicWarnedStatusRef: { current: null },
    currentIDE: null,
    startupIdeConnectionStatus: {} as UIState['startupIdeConnectionStatus'],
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
    isSkillsManagerDialogOpen: false,
    isExtensionsManagerDialogOpen: false,
    isMcpDialogOpen: false,
    isHooksDialogOpen: false,
    isStatsDialogOpen: false,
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
    workflowKeywordActive: false,
    showWorktreeExitDialog: false,
    activeWorktree: null,
    ...overrides,
  }) as unknown as UIState;

const createUIActions = (): UIActions =>
  ({ refreshStatic: vi.fn() }) as unknown as UIActions;

// 【補足】MainContent が必要とする各 Context（アプリ情報・UI 操作・UI 状態・
// ストリーミング状態・思考の展開状態）を Provider で包んだツリー。
const appTree = (uiState: UIState) => (
  <AppContext.Provider value={{ version: '1.2.3', startupWarnings: [] }}>
    <UIActionsContext.Provider value={createUIActions()}>
      <UIStateContext.Provider value={uiState}>
        <StreamingContext.Provider value={StreamingState.Idle}>
          <ThoughtExpandedProvider value={thoughtValue}>
            <MainContent />
          </ThoughtExpandedProvider>
        </StreamingContext.Provider>
      </UIStateContext.Provider>
    </UIActionsContext.Provider>
  </AppContext.Provider>
);

const renderMainContent = (
  uiState: UIState,
  options?: RenderWithProvidersOptions,
) => renderWithProviders(appTree(uiState), { config: mockConfig, ...options });

// Live shell output always arrives renderOutputAsMarkdown:false
// (ShellTool's isOutputMarkdown=false); resumed sessions omit the flag and
// hit ToolMessage's default true. Model both shapes explicitly instead of
// silently rendering every fixture with the resumed-session default.
//
// 日本語
// 実行中のシェル出力は必ず renderOutputAsMarkdown:false で届く（ShellTool の
// isOutputMarkdown=false のため）。一方、再開（resume）したセッションではこのフラグが省略され、
// ToolMessage の既定値 true が使われる。すべてのテストデータを黙って再開セッションの既定で
// 描画するのではなく、両方の形を明示的に作り分ける。
// 【補足】renderOutputAsMarkdown を省略すると、スプレッド `...{}` で
// プロパティ自体が存在しないオブジェクトになる（undefined を入れるのとは区別される）。
const toolCall = (
  name: string,
  output: string,
  renderOutputAsMarkdown?: boolean,
) => ({
  callId: 'call-1',
  name,
  displayName: name.toLowerCase(),
  description: 'a command',
  resultDisplay: output,
  status: ToolCallStatus.Success,
  confirmationDetails: undefined,
  ...(renderOutputAsMarkdown === undefined ? {} : { renderOutputAsMarkdown }),
});

// 【補足】1 ターン分の履歴（ユーザー入力 → ツール呼び出しグループ → モデル応答 'Done.'）を作る。
// type: 'gemini' はモデル応答を表す履歴種別（Gemini CLI からの名残の名前）。
const turnWithToolOutput = (
  toolName: string,
  output: string,
  renderOutputAsMarkdown?: boolean,
) => [
  { id: 1, type: 'user', text: 'run' } as HistoryItem,
  {
    id: 2,
    type: 'tool_group',
    tools: [toolCall(toolName, output, renderOutputAsMarkdown)],
  } as unknown as HistoryItem,
  { id: 3, type: 'gemini', text: 'Done.' } as HistoryItem,
];

// Overflow registration lands in a post-mount effect, and ink flushes the
// resulting re-render on its own throttle, which can take longer than any
// fixed sleep under load. Poll for the expected frame with a bounded
// timeout instead (repo convention; see AuthDialog.test.tsx).
//
// 日本語
// はみ出し（overflow）の登録はマウント後のエフェクト（useEffect）で行われ、それによる再描画を
// ink は独自の間引き（throttle）タイミングで反映する。負荷が高いとこれは固定の待ち時間より
// 長くかかることがある。そこで固定 sleep ではなく、上限時間付きで期待フレームをポーリングする
// （リポジトリの慣例。AuthDialog.test.tsx を参照）。
// 【補足】vi.waitFor はコールバック内の expect が通るまで interval ミリ秒ごとに再試行し、
// timeout を超えたら失敗させる。
const WAIT_FOR_OPTIONS = { timeout: 2000, interval: 10 };

describe('ctrl+s hint honesty for capped shell output (#10640)', () => {
  // 【補足】シェル上限（B）だけで行が隠れている場合はヒントを出さないことを確認する。
  it('does not show the hint when the only hidden lines come from the ui.shellOutputMaxLines cap', async () => {
    // 10-line shell result in the live shape (renderOutputAsMarkdown:false);
    // the default cap (5) hides the first lines and ctrl+s cannot lift that
    // cap — the hint must not advertise them.
    //
    // 日本語
    // 実行中の形（renderOutputAsMarkdown:false）の 10 行のシェル結果。既定の上限（5 行）で
    // 先頭の行が隠れるが、ctrl+s ではこの上限を解除できないので、ヒントで案内してはいけない。
    const output = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join(
      '\n',
    );
    const { lastFrame } = renderMainContent(
      createUIState({
        history: turnWithToolOutput('Shell', output, false),
      }),
    );
    await vi.waitFor(() => {
      const current = lastFrame() ?? '';
      expect(current).toContain('... first 5 lines hidden ...');
      expect(current).toContain('line 10');
    }, WAIT_FOR_OPTIONS);
    // Negative assertion: the hint must never appear for shell-capped
    // lines, and waitFor-toContain cannot prove an absence (it passes
    // trivially while the content stays missing). Poll a bounded window
    // instead, failing fast if the hint surfaces, then assert it stayed
    // absent.
    //
    // 日本語
    // 否定のアサーション: シェル上限で隠れた行に対してヒントは決して出てはならない。
    // しかし waitFor + toContain では「無いこと」を証明できない（内容がまだ現れていない間も
    // 簡単に通ってしまう）。そこで一定時間（300ms）ポーリングし、ヒントが出たら即失敗させ、
    // 最後に出ないままだったことを確認する。
    const deadline = Date.now() + 300;
    while (Date.now() < deadline) {
      expect(lastFrame() ?? '').not.toContain(HINT);
      await new Promise((resolve) =>
        setTimeout(resolve, WAIT_FOR_OPTIONS.interval),
      );
    }
    const frame = lastFrame() ?? '';
    // The cap itself is unchanged: marker plus the last five lines.
    // 日本語: 上限そのものの動きは変わらない: 省略マーカーと末尾 5 行が表示される。
    expect(frame).toContain('... first 5 lines hidden ...');
    expect(frame).toContain('line 10');
    expect(frame).not.toContain('line 1\n');
    // But the hint no longer promises lines ctrl+s cannot reveal.
    // 日本語: ただしヒントは、ctrl+s で表示できない行を見せられるかのような約束をもうしない。
    expect(frame).not.toContain(HINT);
  });

  // 【補足】高さ予算（A）で隠れている場合は、従来どおりヒントを出すことを確認する。
  it('still shows the hint when hidden lines respond to ctrl+s', async () => {
    // A non-shell tool has no shellOutputMaxLines cap: its truncation comes
    // from the item height budget, which constrainHeight=false lifts.
    //
    // 日本語
    // シェル以外のツール（ここでは read_file）には shellOutputMaxLines の上限がない。
    // 切り詰めは項目の高さ予算によるもので、constrainHeight=false で解除される。
    const output = Array.from({ length: 80 }, (_, i) => `row ${i + 1}`).join(
      '\n',
    );
    const { lastFrame } = renderMainContent(
      createUIState({
        history: turnWithToolOutput('read_file', output),
        staticAreaMaxItemHeight: 30,
      }),
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('hidden ...');
    }, WAIT_FOR_OPTIONS);
    // The hint is driven by the post-mount overflow registration, which
    // ink flushes one tick after the truncation marker itself.
    // 日本語: ヒントはマウント後のはみ出し登録によって出るため、ink が反映するのは
    // 切り詰めマーカーより 1 tick 遅い。そのため別の waitFor で待つ。
    await vi.waitFor(() => {
      expect(lastFrame()).toContain(HINT);
    }, WAIT_FOR_OPTIONS);
  });

  // 【補足】実際に ctrl+s を押した後の状態（constrainHeight=false）へ rerender し、
  // 隠れていた先頭行（row 1）が現れ、省略マーカーとヒントが消えることを確認する。
  // ヒントが約束どおりに機能することの裏付け。
  it('reveals height-budget-capped lines when constrainHeight is lifted', async () => {
    const output = Array.from({ length: 80 }, (_, i) => `row ${i + 1}`).join(
      '\n',
    );
    const history = turnWithToolOutput('read_file', output);
    const { lastFrame, rerender } = renderMainContent(
      createUIState({ history, staticAreaMaxItemHeight: 30 }),
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('hidden ...');
    }, WAIT_FOR_OPTIONS);
    await vi.waitFor(() => {
      expect(lastFrame()).toContain(HINT);
    }, WAIT_FOR_OPTIONS);
    expect(lastFrame()).not.toContain('row 1\n');

    // ctrl+s: constrainHeight off -> static items get no height budget.
    // 日本語: ctrl+s を押した状態: constrainHeight が off → 確定済み項目に高さ予算がかからない。
    rerender(
      wrappedTree(
        createUIState({
          history,
          staticAreaMaxItemHeight: 30,
          constrainHeight: false,
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('row 1');
    }, WAIT_FOR_OPTIONS);
    // The overflow unregistration lands in a post-commit effect, so the
    // hint can survive one more ink flush than the expanded content; poll
    // for its disappearance instead of asserting on the first expanded
    // frame.
    //
    // 日本語
    // はみ出しの登録解除はコミット後のエフェクトで行われるので、ヒントは展開済みの内容より
    // ink の反映 1 回分長く残ることがある。最初の展開フレームで判定せず、消えるまでポーリングする。
    await vi.waitFor(() => {
      expect(lastFrame() ?? '').not.toContain(HINT);
    }, WAIT_FOR_OPTIONS);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('row 1');
    expect(frame).not.toContain('hidden ...');
    expect(frame).not.toContain(HINT);
  });

  // 【補足】再開セッション由来のシェル出力（Markdown 描画経路）でも、ctrl+s 後に
  // シェル上限が効き続けることを確認する（上限の抜け道が無いことの回帰テスト）。
  it('keeps resumed-session shell output capped when ctrl+s lifts the height budget', async () => {
    // Resumed sessions rebuild tool displays without renderOutputAsMarkdown
    // (ToolMessage default true). Pressing ctrl+s then drops the height
    // budget (constrainHeight=false), but the ui.shellOutputMaxLines cap must
    // still bind — the output must not escape through the markdown branch,
    // which MaxSizedBox does not contain (#10640).
    //
    // 日本語
    // 再開セッションでは renderOutputAsMarkdown なしでツール表示を組み立て直す
    // （ToolMessage の既定値は true）。そこで ctrl+s を押すと高さ予算が外れる
    // （constrainHeight=false）が、ui.shellOutputMaxLines の上限は引き続き効かなければならない。
    // MaxSizedBox（高さ制限付きの箱）で囲まれていない Markdown 描画の分岐から、
    // 出力が上限をすり抜けてはならない（#10640）。
    const output = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join(
      '\n',
    );
    // renderOutputAsMarkdown omitted on purpose: the resumed-session shape.
    // 日本語: renderOutputAsMarkdown は意図的に省略している（再開セッションの形）。
    const { lastFrame } = renderMainContent(
      createUIState({
        history: turnWithToolOutput('Shell', output),
        constrainHeight: false,
      }),
    );
    await vi.waitFor(() => {
      const current = lastFrame() ?? '';
      expect(current).toContain('... first 5 lines hidden ...');
      expect(current).toContain('line 10');
    }, WAIT_FOR_OPTIONS);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('... first 5 lines hidden ...');
    expect(frame).not.toContain('line 1\n');
    expect(frame).not.toContain(HINT);
  });

  // 【補足】シェル上限（50 行）より高さ予算（12 行）のほうが厳しい場合は、隠れた原因が
  // 高さ予算（A）なのでヒントを出し、ctrl+s 後は 20 行すべてが表示されることを確認する。
  it('keeps the hint when the height budget binds tighter than the shell cap', async () => {
    // ui.shellOutputMaxLines=50 with a small per-item height budget: the
    // hidden lines come from the budget, which ctrl+s CAN lift — the hint
    // must stay until the budget is lifted, and the expanded output stops at
    // the (larger) shell cap rather than ignoring it.
    //
    // 日本語
    // ui.shellOutputMaxLines=50 で、項目ごとの高さ予算は小さい。隠れた行は予算によるもので、
    // ctrl+s で解除できる。よって予算が外れるまではヒントを出し続け、展開後の出力は上限を
    // 無視するのではなく（より大きい）シェル上限で止まらなければならない。
    const output = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join(
      '\n',
    );
    const history = turnWithToolOutput('Shell', output, false);
    const options = { settings: settingsWithShellCap(50) };
    const { lastFrame, rerender } = renderMainContent(
      createUIState({ history, staticAreaMaxItemHeight: 12 }),
      options,
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('hidden ...');
    }, WAIT_FOR_OPTIONS);
    await vi.waitFor(() => {
      expect(lastFrame()).toContain(HINT);
    }, WAIT_FOR_OPTIONS);

    // ctrl+s lifts the budget; the output expands and the hint disappears
    // once the overflow unregisters.
    // 日本語: ctrl+s で予算が外れる。出力が展開され、はみ出しの登録が解除されるとヒントが消える。
    rerender(
      wrappedTree(
        createUIState({
          history,
          staticAreaMaxItemHeight: 12,
          constrainHeight: false,
        }),
        options,
      ),
    );
    await vi.waitFor(() => {
      expect(lastFrame()).toContain('row 1');
    }, WAIT_FOR_OPTIONS);
    await vi.waitFor(() => {
      expect(lastFrame() ?? '').not.toContain(HINT);
    }, WAIT_FOR_OPTIONS);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('row 20');
    expect(frame).not.toContain('hidden ...');
  });
});
