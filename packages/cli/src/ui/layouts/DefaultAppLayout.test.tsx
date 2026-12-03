/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 通常（非スクリーンリーダー）モードの画面全体レイアウト
// DefaultAppLayout（packages/cli/src/ui/layouts/DefaultAppLayout.tsx）の単体テスト。
// 子コンポーネント（MainContent / Composer / DialogManager など）はすべて「名前だけを
// 表示する Text」にモック化し、描画結果の文字列に含まれる順序・有無だけを見ることで、
// 「どの状態で何をどの順に並べるか」というレイアウト判断のみを検証する。
// 主な検証対象: StickyTodoList（固定表示の TODO）の表示条件、/btw 回答の行数予算、
// ダイアログの高さ制限、更新通知の位置、エージェントタブ表示時の切り替え。
// ink-testing-library の render() は Ink（React で端末 UI を書くライブラリ）の
// コンポーネントを仮想端末に描画し、lastFrame() で最後に描画された画面文字列を返す。
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { DefaultAppLayout } from './DefaultAppLayout.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from '../contexts/UIActionsContext.js';
import { useAgentViewState } from '../contexts/AgentViewContext.js';
import { StreamingState } from '../types.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）られるため、通常の const をファクトリ内で
// 参照すると未初期化エラーになる。dialogManagerMockState はテストごとに
// DialogManager モックが出力する行数を変えるための可変状態、btwMessagePropsSpy は
// BtwMessage に渡された props を記録するスパイ。
const dialogManagerMockState = vi.hoisted(() => ({ lineCount: 1 }));
const btwMessagePropsSpy = vi.hoisted(() => vi.fn());

vi.mock('../components/MainContent.js', () => ({
  MainContent: () => <Text>MainContent</Text>,
}));

vi.mock('../components/UpdateNotification.js', () => ({
  UpdateNotification: ({ message }: { message: string }) => (
    <Text>{`UpdateNotification: ${message}`}</Text>
  ),
}));

// 【補足】DialogManager モックは lineCount 行（"DialogManager 1"〜"DialogManager N"）を出力する。
// 背の高いダイアログを再現し、レイアウト側の高さ制限で切り詰められるかを確認するため。
vi.mock('../components/DialogManager.js', () => ({
  DialogManager: () => (
    <Text>
      {Array.from(
        { length: dialogManagerMockState.lineCount },
        (_, i) => `DialogManager ${i + 1}`,
      ).join('\n')}
    </Text>
  ),
}));

vi.mock('../components/Composer.js', () => ({
  Composer: () => <Text>Composer</Text>,
}));

vi.mock('../components/ExitWarning.js', () => ({
  ExitWarning: () => <Text>ExitWarning</Text>,
}));

// 【補足】BtwMessage は受け取った props をスパイに記録する。/btw の回答表示に
// どの maxAnswerRows（回答の最大行数）が渡されたかをテストで検証するため。
vi.mock('../components/messages/BtwMessage.js', () => ({
  BtwMessage: (props: unknown) => {
    btwMessagePropsSpy(props);
    return <Text>BtwMessage</Text>;
  },
}));

vi.mock('../components/StickyTodoList.js', () => ({
  StickyTodoList: () => <Text>StickyTodoList</Text>,
}));

vi.mock('../components/agent-view/AgentTabBar.js', () => ({
  AgentTabBar: () => <Text>AgentTabBar</Text>,
}));

vi.mock('../components/agent-view/AgentChatView.js', () => ({
  AgentChatView: () => <Text>AgentChatView</Text>,
}));

vi.mock('../components/agent-view/AgentComposer.js', () => ({
  AgentComposer: () => <Text>AgentComposer</Text>,
}));

// 【補足】端末幅を 80 桁に固定し、実行環境の端末サイズにテスト結果が左右されないようにする。
vi.mock('../hooks/useTerminalSize.js', () => ({
  useTerminalSize: () => ({ columns: 80 }),
}));

// 【補足】useAgentViewState をモック化し、各テストで「メインビュー」か
// 「エージェントタブ（サブエージェントの会話ビュー）」かを切り替えられるようにする。
vi.mock('../contexts/AgentViewContext.js', () => ({
  useAgentViewState: vi.fn(),
}));

const mockedUseAgentViewState = useAgentViewState as Mock;

const mockUIActions = {
  refreshStatic: vi.fn(),
} as unknown as UIActions;

// 【補足】テスト共通の UIState のひな形。Partial<UIState> は全プロパティを任意にした型
// （Java でいえば必要なフィールドだけ埋めたスタブ）。streamingState=Responding かつ
// stickyTodos があるので、デフォルトでは StickyTodoList が表示される条件を満たす。
const baseUIState: Partial<UIState> = {
  dialogsVisible: false,
  isFeedbackDialogOpen: false,
  mainControlsRef: { current: null },
  mainAreaWidth: 80,
  terminalWidth: 80,
  terminalHeight: 24,
  staticExtraHeight: 0,
  constrainHeight: true,
  auth: {} as UIState['auth'],
  streamingState: StreamingState.Responding,
  useTerminalBuffer: false,
  historyManager: {
    addItem: vi.fn(),
    history: [],
    updateItem: vi.fn(),
    clearItems: vi.fn(),
    loadHistory: vi.fn(),
    truncateToItem: vi.fn(),
    compactOldItems: vi.fn(),
  },
  stickyTodos: [
    {
      id: 'todo-1',
      content: 'Pinned task',
      status: 'pending',
    },
  ],
  btwItem: null,
};

// 【補足】Context Provider（React の依存注入の仕組み）で UI 状態とアクションを注入して描画する。
// `uiState as UIState` は不足プロパティを型上ごまかすキャスト（実行時の変換はない）。
const renderLayout = (uiState: Partial<UIState>) =>
  render(
    <UIActionsContext.Provider value={mockUIActions}>
      <UIStateContext.Provider value={uiState as UIState}>
        <DefaultAppLayout />
      </UIStateContext.Provider>
    </UIActionsContext.Provider>,
  );

// 【補足】描画結果の行数（＝画面上の高さ）を数える補助関数。
function frameHeight(frame: string): number {
  return frame.length === 0 ? 0 : frame.split('\n').length;
}

describe('DefaultAppLayout', () => {
  beforeEach(() => {
    dialogManagerMockState.lineCount = 1;
  });

  // 【補足】メインビューでは MainContent → StickyTodoList → Composer の順に並ぶことを検証。
  // 文字列内の出現位置（indexOf）の大小で縦方向の並び順を判定している。
  it('renders sticky todo list before the composer in the main view', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout(baseUIState);
    const output = lastFrame() ?? '';

    expect(output).toContain('StickyTodoList');
    expect(output.indexOf('StickyTodoList')).toBeGreaterThan(
      output.indexOf('MainContent'),
    );
    expect(output.indexOf('StickyTodoList')).toBeLessThan(
      output.indexOf('Composer'),
    );
  });

  // 【補足】VP モード（useTerminalBuffer=true）では /btw の回答表示に行数上限が渡されることを検証。
  // 端末高さ 24 から getBtwAnswerMaxRows() で計算した値が 12 になる想定。
  it('budgets the /btw answer viewport from the terminal height', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    btwMessagePropsSpy.mockClear();

    renderLayout({
      ...baseUIState,
      useTerminalBuffer: true,
      terminalHeight: 24,
      btwItem: {
        type: 'btw',
        btw: { question: 'side', answer: 'long answer', isPending: false },
      },
    });

    expect(btwMessagePropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ maxAnswerRows: 12 }),
    );
  });

  // 【補足】非 VP モードでは maxAnswerRows が undefined（上限なし）で渡ることを検証。
  it('renders the whole /btw answer outside VP mode', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    btwMessagePropsSpy.mockClear();

    renderLayout({
      ...baseUIState,
      useTerminalBuffer: false,
      terminalHeight: 24,
      btwItem: {
        type: 'btw',
        btw: { question: 'side', answer: 'long answer', isPending: false },
      },
    });

    // A row budget would mount the panel's ScrollableList, which arms SGR
    // mouse tracking (bypassVpGate) on the non-VP main screen.
    // 日本語
    // 行数上限を渡すとパネルの ScrollableList がマウントされ、非 VP のメイン画面で
    // SGR マウストラッキング（bypassVpGate）が有効になってしまう（端末本来の
    // スクロールバックが使えなくなる）。そのため非 VP では undefined でなければならない。
    expect(btwMessagePropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ maxAnswerRows: undefined }),
    );
  });

  // 【補足】起動後に届いた更新通知（updateInfo）が Composer より上に表示されることを検証。
  it('renders an update that arrives after startup above the composer', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      updateInfo: {
        message: 'Update successful!',
        update: {
          latest: '0.20.0',
          current: '0.19.12',
          type: 'latest',
          name: '@qwen-code/qwen-code',
        },
      },
    });
    const output = lastFrame() ?? '';

    expect(output).toContain('UpdateNotification: Update successful!');
    expect(output.indexOf('UpdateNotification')).toBeLessThan(
      output.indexOf('Composer'),
    );
  });

  // 【補足】ダイアログ表示中は StickyTodoList を隠し、代わりに DialogManager を出すことを検証。
  it('does not render sticky todo list when dialogs are visible', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('DialogManager 1');
  });

  // 【補足】端末高さ 8 に対し 20 行のダイアログを出しても、画面全体が端末高さを超えない
  // （ダイアログが切り詰められる）ことを検証。はみ出すと Ink の再描画が崩れるため。
  it('keeps a tall dialog within the terminal frame when it appears', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 20;
    const terminalHeight = 8;

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight,
    });

    const output = lastFrame() ?? '';
    expect(frameHeight(output)).toBeLessThanOrEqual(terminalHeight);
    expect(output).toContain('DialogManager 1');
    expect(output).not.toContain('DialogManager 20');
  });

  // 【補足】constrainHeight=false（高さ制限オフ）なら切り詰めず全 20 行を出すことを検証。
  it('does not cap a tall dialog when height constraints are disabled', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 20;
    const terminalHeight = 8;

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight,
      constrainHeight: false,
    });

    const output = lastFrame() ?? '';
    expect(frameHeight(output)).toBeGreaterThan(terminalHeight);
    expect(output).toContain('DialogManager 20');
  });

  // 【補足】認証ダイアログ表示中・認証エラー時は高さを制限しない（全行表示）ことを検証。
  // 認証画面が切り詰められるとユーザーが操作できなくなるため。it.each は同じテストを
  // 引数を変えて複数回実行する（%j は引数を JSON 表記でテスト名に埋め込む）。
  it.each<Partial<UIState['auth']>>([
    { isAuthDialogOpen: true },
    { authError: 'Authentication failed' },
  ])('does not clip authentication content for %j', (auth) => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });
    dialogManagerMockState.lineCount = 25;
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight: 24,
      staticExtraHeight: 3,
      auth: auth as UIState['auth'],
    });

    expect(lastFrame()).toContain('DialogManager 1');
    expect(lastFrame()).toContain('DialogManager 25');
  });

  // 【補足】以下 3 つ: ツール実行の承認待ち・アイドル・フィードバックダイアログ表示中は
  // StickyTodoList を出さない（Responding 中のみ表示）ことを検証。Composer は常に表示される。
  it('does not render sticky todo list while waiting for confirmation', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      streamingState: StreamingState.WaitingForConfirmation,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when agent is idle', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      streamingState: StreamingState.Idle,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when feedback dialog is open', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'main',
      agents: new Map(),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      isFeedbackDialogOpen: true,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  // 【補足】エージェントタブ表示中はメイン用の StickyTodoList を出さず、
  // AgentChatView と AgentComposer に切り替わることを検証。
  it('does not render sticky todo list in an agent tab view', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'agent-1',
      agents: new Map([['agent-1', {}]]),
    });

    const { lastFrame } = renderLayout(baseUIState);

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('AgentChatView');
    expect(output).toContain('AgentComposer');
  });

  // 【補足】エージェントタブ表示中でも更新通知は表示され、AgentComposer より上に並ぶことを検証。
  it('renders update notifications in an agent tab view', () => {
    mockedUseAgentViewState.mockReturnValue({
      activeView: 'agent-1',
      agents: new Map([['agent-1', {}]]),
    });

    const { lastFrame } = renderLayout({
      ...baseUIState,
      updateInfo: {
        message: 'Update successful!',
        update: {
          latest: '0.20.0',
          current: '0.19.12',
          type: 'latest',
          name: '@qwen-code/qwen-code',
        },
      },
    });
    const output = lastFrame() ?? '';

    expect(output).toContain('UpdateNotification: Update successful!');
    expect(output.indexOf('UpdateNotification')).toBeLessThan(
      output.indexOf('AgentComposer'),
    );
  });
});
