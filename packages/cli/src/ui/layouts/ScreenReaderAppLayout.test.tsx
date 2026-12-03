/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリーンリーダー（画面読み上げソフト）利用時の
// 画面レイアウト ScreenReaderAppLayout（./ScreenReaderAppLayout.tsx）の単体テスト。
// 読み上げ向けレイアウトは装飾を減らした縦一列構成で、通常版 DefaultAppLayout
// （DefaultAppLayout.test.tsx が対応）と同じ表示条件（StickyTodoList の表示可否、
// ダイアログの高さ制限、認証画面は切り詰めない等）を守っているかを確認する。
// 子コンポーネントは名前だけを出す Text にモック化し、出力文字列の有無と順序で判定する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { ScreenReaderAppLayout } from './ScreenReaderAppLayout.js';
import { UIStateContext, type UIState } from '../contexts/UIStateContext.js';
import { StreamingState } from '../types.js';

// 【補足】vi.hoisted() で vi.mock() ファクトリより先に初期化される可変状態を作る。
// テストごとに DialogManager モックの出力行数を変えるために使う。
const dialogManagerMockState = vi.hoisted(() => ({ lineCount: 1 }));

vi.mock('../components/Notifications.js', () => ({
  Notifications: () => <Text>Notifications</Text>,
}));

vi.mock('../components/MainContent.js', () => ({
  MainContent: () => <Text>MainContent</Text>,
}));

vi.mock('../components/UpdateNotification.js', () => ({
  UpdateNotification: ({ message }: { message: string }) => (
    <Text>{`UpdateNotification: ${message}`}</Text>
  ),
}));

// 【補足】DialogManager モックは lineCount 行を出力し、背の高いダイアログを再現する。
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

vi.mock('../components/Footer.js', () => ({
  Footer: () => <Text>Footer</Text>,
}));

vi.mock('../components/ExitWarning.js', () => ({
  ExitWarning: () => <Text>ExitWarning</Text>,
}));

vi.mock('../components/messages/BtwMessage.js', () => ({
  BtwMessage: () => <Text>BtwMessage</Text>,
}));

vi.mock('../components/StickyTodoList.js', () => ({
  StickyTodoList: () => <Text>StickyTodoList</Text>,
}));

// 【補足】テスト共通の UIState ひな形。Responding 中で stickyTodos があるため、
// 既定では StickyTodoList が表示される条件を満たしている。
const baseUIState: Partial<UIState> = {
  dialogsVisible: false,
  isFeedbackDialogOpen: false,
  mainAreaWidth: 80,
  terminalWidth: 80,
  terminalHeight: 24,
  staticExtraHeight: 0,
  constrainHeight: true,
  auth: {} as UIState['auth'],
  streamingState: StreamingState.Responding,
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

const renderLayout = (uiState: Partial<UIState>) =>
  render(
    <UIStateContext.Provider value={uiState as UIState}>
      <ScreenReaderAppLayout />
    </UIStateContext.Provider>,
  );

// 【補足】描画結果の行数（画面上の高さ）を数える補助関数。
function frameHeight(frame: string): number {
  return frame.length === 0 ? 0 : frame.split('\n').length;
}

describe('ScreenReaderAppLayout', () => {
  beforeEach(() => {
    dialogManagerMockState.lineCount = 1;
  });

  // 【補足】MainContent → StickyTodoList → Composer の順に並ぶことを、出現位置の大小で検証。
  it('renders sticky todo list before the composer', () => {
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

  // 【補足】ダイアログ表示中は StickyTodoList を隠しダイアログを出すことを検証。
  it('does not render sticky todo list when dialogs are visible', () => {
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('DialogManager 1');
  });

  // 【補足】ダイアログが無いときは更新通知を表示し、ダイアログ表示中は出さない
  // （読み上げが割り込まないようにするためと【推測】）ことを次の 2 テストで検証。
  it('renders update notifications when no dialog is visible', () => {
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

    expect(lastFrame() ?? '').toContain(
      'UpdateNotification: Update successful!',
    );
  });

  it('does not render update notifications when dialogs are visible', () => {
    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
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

    expect(lastFrame() ?? '').not.toContain('UpdateNotification');
  });

  // 【補足】高さ制限が有効なら、20 行のダイアログでも画面全体が端末高さ 8 以内に収まることを検証。
  it('keeps a tall dialog within the terminal frame when constrained', () => {
    dialogManagerMockState.lineCount = 20;
    const terminalHeight = 8;

    const { lastFrame } = renderLayout({
      ...baseUIState,
      dialogsVisible: true,
      terminalHeight,
      staticExtraHeight: 3,
    });

    const output = lastFrame() ?? '';
    expect(frameHeight(output)).toBeLessThanOrEqual(terminalHeight);
    expect(output).toContain('DialogManager 1');
    expect(output).not.toContain('DialogManager 20');
  });

  // 【補足】constrainHeight=false のときは切り詰めないことを検証。
  it('does not cap a tall dialog when height constraints are disabled', () => {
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

  // 【補足】認証ダイアログ／認証エラー表示中は高さ制限を外し全行を表示することを検証。
  // it.each で 2 パターンを同じ本体で実行する（%j は引数の JSON 表記）。
  it.each<Partial<UIState['auth']>>([
    { isAuthDialogOpen: true },
    { authError: 'Authentication failed' },
  ])('does not clip authentication content for %j', (auth) => {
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

  // 【補足】以下 3 つ: 承認待ち・アイドル・フィードバックダイアログ表示中は
  // StickyTodoList を出さず、Composer だけは常に出すことを検証。
  it('does not render sticky todo list while waiting for confirmation', () => {
    const { lastFrame } = renderLayout({
      ...baseUIState,
      streamingState: StreamingState.WaitingForConfirmation,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when agent is idle', () => {
    const { lastFrame } = renderLayout({
      ...baseUIState,
      streamingState: StreamingState.Idle,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });

  it('does not render sticky todo list when feedback dialog is open', () => {
    const { lastFrame } = renderLayout({
      ...baseUIState,
      isFeedbackDialogOpen: true,
    });

    const output = lastFrame() ?? '';
    expect(output).not.toContain('StickyTodoList');
    expect(output).toContain('Composer');
  });
});
