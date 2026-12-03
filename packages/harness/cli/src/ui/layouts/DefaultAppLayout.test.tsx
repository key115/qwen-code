/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, vi, beforeEach, it, expect } from 'vitest';
import { useInputState } from '../contexts/InputContext.js';

// 【補足】このファイルの役割: DefaultAppLayout.tsx（対話モードのメイン画面の骨組み）が、UIState に応じて
// 「全画面ダイアログ / 会話履歴＋ダイアログ / 入力欄（Composer） / 終了表示 / 詳細トランスクリプト」を
// 正しく出し分けることを検証する。子コンポーネントはほぼすべて固定文字列を出すだけのモックに置き換え、
// 出力フレームにどの名前が現れるかで「何が描画されたか」を判定する。
// なお MainControls（components/MainControls.tsx）は実物のままで、入力欄に戻るときに
// ink の useApp().requestViewportReset() を呼ぶ挙動もここで検証している。

// 【補足】vi.mock はファイル先頭へ自動的に巻き上げ（hoist）られ、import より先に実行される。
// そのためモック工場（factory）内で使う変数は vi.hoisted() で作る必要がある（通常の const だと未初期化）。
// 以下 4 つはテスト中に値を書き換えたり呼び出しを検査したりするための共有オブジェクト。
// - keyboardContextMocks: キーボードコンテキスト登録（'Dialog' など）の呼び出しを記録
// - inkAppMocks: 画面バッファの再構築要求 requestViewportReset の呼び出しを記録
// - permissionQueueMocks: 権限確認キュー（ツール実行の許可待ち）の項目
// - dialogManagerMocks: DialogManager モックが自前で上余白を持つかどうか
vi.mock('../contexts/InputContext.js');
import { StreamingState } from '../types.js';
import { Box, Text } from 'ink';
import type { UIState } from '../contexts/UIStateContext.js';
import { renderWithI18n as render } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';

const keyboardContextMocks = vi.hoisted(() => ({
  useRegisterKeyboardContext: vi.fn(),
}));
const inkAppMocks = vi.hoisted(() => ({
  requestViewportReset: vi.fn(),
}));
const permissionQueueMocks = vi.hoisted(() => ({
  items: [] as unknown[],
}));
const dialogManagerMocks = vi.hoisted(() => ({
  hasOwnTopSpacing: false,
}));

// 【補足】ink は本物を使いつつ、useApp だけを差し替える部分モック（importOriginal で元のモジュールを取得）。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useApp: () => inkAppMocks,
  };
});

vi.mock('../contexts/KeyboardContextRegistry.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../contexts/KeyboardContextRegistry.js')
    >();
  return {
    ...actual,
    useRegisterKeyboardContext: keyboardContextMocks.useRegisterKeyboardContext,
  };
});

// Mock dependencies
// 依存先をモックに置き換える。
const createMockUIState = (): UIState =>
  ({
    rootUiRef: { current: null },
    terminalHeight: 24,
    terminalWidth: 80,
    mainAreaWidth: 80,
    dialogsVisible: false,
    streamingState: StreamingState.Idle,
    mainControlsRef: vi.fn(),
    customDialog: null,
    fullScreenDialog: null,
    historyManager: { addItem: vi.fn() },
    history: [],
    pendingHistoryItems: [],
    slashCommands: [],
    constrainHeight: false,
    conversationScreen: 'prompt',
    availableTerminalHeight: 20,
    activeShellId: null,
  }) as unknown as UIState;

// 【補足】useUIState() が返す値。各テストで書き換えて画面状態を作り、beforeEach で初期値に戻す。
let mockUIState = createMockUIState();

vi.mock('../contexts/UIStateContext.js', () => ({
  useUIState: () => mockUIState,
}));

vi.mock('../hooks/useFlickerDetector.js', () => ({
  useFlickerDetector: vi.fn(),
}));

vi.mock('../hooks/useAlternateBuffer.js', () => ({
  useAlternateBuffer: vi.fn(() => false),
}));

vi.mock('../contexts/ConfigContext.js', () => ({
  useConfig: () => ({}),
}));

// Mock child components to simplify output
// 出力を簡潔にするため、子コンポーネントをモックにする。
vi.mock('../components/LoadingIndicator.js', () => ({
  LoadingIndicator: () => <Text>LoadingIndicator</Text>,
}));
vi.mock('../components/MainContent.js', () => ({
  MainContent: () => <Text>MainContent</Text>,
}));
vi.mock('../components/DialogManager.js', () => ({
  DialogManager: () => (
    <Box marginTop={dialogManagerMocks.hasOwnTopSpacing ? 1 : 0}>
      <Text>DialogManager</Text>
    </Box>
  ),
}));
vi.mock('../components/Composer.js', () => ({
  Composer: () => <Text>Composer</Text>,
}));
vi.mock('../components/ExitWarning.js', () => ({
  ExitWarning: () => null,
}));
vi.mock('../components/QuittingDisplay.js', () => ({
  QuittingDisplay: () => <Text>QuittingDisplay</Text>,
}));
vi.mock('../permissions/usePermissionQueue.js', () => ({
  usePermissionQueueItems: () => permissionQueueMocks.items,
}));
vi.mock('../permissions/PermissionQueue.js', () => ({
  PermissionQueue: () => null,
}));

import { DefaultAppLayout } from './DefaultAppLayout.js';

describe('<DefaultAppLayout />', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useInputState).mockReturnValue(
      {} as unknown as ReturnType<typeof useInputState>,
    );
    // Reset mock state defaults
    // モック状態を既定値に戻す。
    mockUIState = createMockUIState();
    permissionQueueMocks.items = [];
    dialogManagerMocks.hasOwnTopSpacing = false;
  });

  // 【補足】全画面ダイアログ表示中は 'Dialog' キーボードコンテキストが有効化され、Esc などが
  // ダイアログ側で処理されることを検証（ui/key/contextResolver.ts の判定に効く）。
  it('activates Dialog keyboard context for full-screen dialogs', async () => {
    mockUIState.fullScreenDialog = <Text>Fullscreen panel</Text>;

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('Fullscreen panel');
    expect(
      keyboardContextMocks.useRegisterKeyboardContext,
    ).toHaveBeenCalledWith('Dialog', true);
    unmount();
  });

  // 【補足】権限確認 UI（ダイアログ）から入力欄（Composer）に戻ったときに、ちょうど 1 回だけ
  // 画面の再構築を要求することを検証。大きなダイアログが消えた後に端末上の描画残りが出ないようにするため。
  // rerender は同じコンポーネントを新しい状態で再描画するテスト API。
  it('requests a viewport rebuild when permission controls collapse to composer', async () => {
    mockUIState.dialogsVisible = true;
    permissionQueueMocks.items = [{ id: 'permission' }];

    const { rerender, unmount } = await render(<DefaultAppLayout />);

    expect(inkAppMocks.requestViewportReset).not.toHaveBeenCalled();

    mockUIState = {
      ...mockUIState,
      dialogsVisible: false,
    } as UIState;
    permissionQueueMocks.items = [];
    rerender(<DefaultAppLayout />);

    expect(inkAppMocks.requestViewportReset).toHaveBeenCalledTimes(1);
    unmount();
  });

  // 【補足】ずっと入力欄のままの再描画では再構築を要求しない（無駄なちらつきを防ぐ）。
  it('does not request a viewport rebuild for steady composer renders', async () => {
    const { rerender, unmount } = await render(<DefaultAppLayout />);

    rerender(<DefaultAppLayout />);

    expect(inkAppMocks.requestViewportReset).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】以下 3 つは会話履歴とダイアログの間の余白を検証する。ちょうど空行 1 つ
  // （'\n\n' = 改行 2 つ）で区切られ、ダイアログ側が自前で上余白を持つ場合も 2 行空かないこと。
  it('separates custom dialogs from main content by one blank line', async () => {
    mockUIState.customDialog = <Text>CustomDialog</Text>;

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('MainContent\n\nCustomDialog');
    unmount();
  });

  it('separates managed dialogs from main content by one blank line', async () => {
    mockUIState.dialogsVisible = true;

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('MainContent\n\nDialogManager');
    unmount();
  });

  it('does not double-space managed dialogs that own their top margin', async () => {
    mockUIState.dialogsVisible = true;
    mockUIState.isFolderTrustDialogOpen = true;
    dialogManagerMocks.hasOwnTopSpacing = true;

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('MainContent\n\nDialogManager');
    expect(lastFrame()).not.toContain('MainContent\n\n\nDialogManager');
    unmount();
  });

  // 【補足】/quit などで終了中は、会話履歴を残したまま入力欄だけを終了表示に差し替える。
  it('keeps main content mounted while replacing controls with the quitting display', async () => {
    mockUIState.quittingMessages = [{ id: 1, type: 'user', text: '/quit' }];

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('MainContent');
    expect(lastFrame()).toContain('QuittingDisplay');
    expect(lastFrame()).not.toContain('Composer');
    unmount();
  });

  // 【補足】詳細トランスクリプト表示（Ctrl+O で切り替え）中は入力欄を隠し、戻り方の案内を表示する。
  it('replaces the composer with a return hint in detailed transcript mode', async () => {
    mockUIState.conversationScreen = 'transcript';

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('MainContent');
    expect(lastFrame()).toContain(
      'Showing detailed transcript · Ctrl+O to return',
    );
    expect(lastFrame()).not.toContain('Composer');
    unmount();
  });

  // 【補足】全画面ダイアログはトランスクリプト表示より優先され、レイアウト全体を置き換える。
  it('keeps full-screen dialogs above detailed transcript mode', async () => {
    mockUIState.conversationScreen = 'transcript';
    mockUIState.fullScreenDialog = <Text>Fullscreen panel</Text>;

    const { lastFrame, unmount } = await render(<DefaultAppLayout />);

    expect(lastFrame()).toContain('Fullscreen panel');
    expect(lastFrame()).not.toContain('Showing detailed transcript');
    expect(lastFrame()).not.toContain('MainContent');
    unmount();
  });

  // 【補足】案内文が UI 言語設定（zh-CN）に従って翻訳されることを検証。
  // renderWithI18n の第 4 引数に設定を渡して、その設定に基づく i18n サービスで描画している。
  it('localizes the detailed transcript return hint', async () => {
    mockUIState.conversationScreen = 'transcript';
    const settings = createMockSettings({
      user: {
        path: '/read-only/settings.json',
        settings: { ui: { language: 'zh-CN' } },
        originalSettings: { ui: { language: 'zh-CN' } },
        readOnly: true,
      },
    });

    const { lastFrame, unmount } = await render(
      <DefaultAppLayout />,
      undefined,
      1000,
      settings,
    );

    expect(lastFrame()).toContain('正在显示详细记录 · 按 Ctrl+O 返回');
    unmount();
  });
});
