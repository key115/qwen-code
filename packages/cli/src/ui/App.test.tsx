/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Text, useIsScreenReaderEnabled } from 'ink';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { App } from './App.js';
import { SettingsCorruptedDialog } from './components/SettingsCorruptedDialog.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { UIStateContext, type UIState } from './contexts/UIStateContext.js';
import {
  UIActionsContext,
  type UIActions,
} from './contexts/UIActionsContext.js';
import { AgentViewProvider } from './contexts/AgentViewContext.js';
import { SettingsContext } from './contexts/SettingsContext.js';
import type { LoadedSettings } from '../config/settings.js';
import { StreamingState } from './types.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】このファイルの役割: CLI のルート UI コンポーネント App（./App.tsx）のテスト。
// 検証内容は大きく 2 つ:
//   1. 設定ファイル破損ダイアログで「終了（Exit）」を選んだとき、退避した <settings>.corrupted を
//      元の settings.json へ正しく書き戻す（または書き戻せない場合に安全に失敗する）こと。
//   2. UI 状態（終了中・ダイアログ表示中・Ctrl+C/D 1 回押下・スクリーンリーダー有効）に応じて
//      正しい子コンポーネントとレイアウトが描画されること。
// 子コンポーネントは vi.mock で名前を表示するだけのダミーに置き換え、App 自身の分岐だけを検証する。

// 【補足】ink の useIsScreenReaderEnabled だけをモック関数に差し替え（他は本物のまま）、
// スクリーンリーダー有効/無効のレイアウト切り替えをテストから制御できるようにする。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useIsScreenReaderEnabled: vi.fn(),
  };
});

vi.mock('./components/MainContent.js', () => ({
  MainContent: () => <Text>MainContent</Text>,
}));

vi.mock('./components/DialogManager.js', () => ({
  DialogManager: () => <Text>DialogManager</Text>,
}));

vi.mock('./components/Composer.js', () => ({
  Composer: () => <Text>Composer</Text>,
}));

vi.mock('./components/Notifications.js', () => ({
  Notifications: () => <Text>Notifications</Text>,
}));

vi.mock('./components/QuittingDisplay.js', () => ({
  QuittingDisplay: () => <Text>Quitting...</Text>,
}));

// 【補足】破損ダイアログは vi.fn で包み、App から渡された props（onExit など）をテストで取り出して呼べるようにする。
vi.mock('./components/SettingsCorruptedDialog.js', () => ({
  SettingsCorruptedDialog: vi.fn(() => <Text>Settings corrupted</Text>),
}));

// 【補足】stderr へのエラー出力を捕捉し、「復元失敗」メッセージが出たかを検証するためのモック。
vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

vi.mock('./components/Footer.js', () => ({
  Footer: () => <Text>Footer</Text>,
}));

vi.mock('./components/agent-view/AgentTabBar.js', () => ({
  AgentTabBar: () => null,
}));

describe('App', () => {
  const mockUIState: Partial<UIState> = {
    streamingState: StreamingState.Idle,
    quittingMessages: null,
    dialogsVisible: false,
    stickyTodos: null,
    mainControlsRef: { current: null },
    historyManager: {
      addItem: vi.fn(),
      history: [],
      updateItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
      truncateToItem: vi.fn(),
    },
  };

  const mockSettings = {
    merged: {},
    corruptedPath: undefined,
    wasRecovered: false,
  } as LoadedSettings;

  const mockUIActions = {
    refreshStatic: vi.fn(),
  } as unknown as UIActions;

  // 【補足】App が参照する Context（UI 操作・エージェントビュー・UI 状態・設定）を与えて描画するローカルヘルパー。
  const renderWithProviders = (
    uiState: UIState,
    settings: LoadedSettings = mockSettings,
  ) =>
    render(
      <UIActionsContext.Provider value={mockUIActions}>
        <AgentViewProvider>
          <UIStateContext.Provider value={uiState}>
            <SettingsContext.Provider value={settings}>
              <App />
            </SettingsContext.Provider>
          </UIStateContext.Provider>
        </AgentViewProvider>
      </UIActionsContext.Provider>,
    );

  // 【補足】破損ダイアログで「終了」を選んだときの復元処理を、元ファイルの権限と内容の組み合わせごとに検証する。
  // 権限ビット（chmod）が効かない環境（Windows・root）では EACCES を起こせないのでスキップする。
  // 各ケースの意味（.corrupted 側は常に内容 '{broken'・権限 0444）:
  //   - identical 0400/0444: 元ファイルが読み取り専用でコピーは失敗するが、内容が既に同一なので復元済みとみなし成功（failed: false）。
  //   - different read-only: 読み取り専用で内容も違う → 書き戻せず失敗。EACCES を出力し、.corrupted は残す。
  //   - unreadable (0000): 読めないので比較もできず失敗。
  //   - different writable (0600): 普通に上書きでき成功。コピーでコピー元の権限 0444 が移る。
  // どのケースでも inode が変わらない（ファイルを作り直さず中身だけ書き換える）ことと、終了コード 1 を確認する。
  it.skipIf(!arePermissionBitsEnforced()).each([
    {
      name: 'identical 0400 original',
      mode: 0o400,
      original: '{broken',
      failed: false,
    },
    {
      name: 'identical 0444 original',
      mode: 0o444,
      original: '{broken',
      failed: false,
    },
    {
      name: 'different read-only original',
      mode: 0o444,
      original: '{changed',
      failed: true,
    },
    {
      name: 'unreadable original',
      mode: 0o000,
      original: '{broken',
      failed: true,
    },
    {
      name: 'different writable original',
      mode: 0o600,
      original: '{changed',
      failed: false,
    },
  ])('handles Exit/restore for $name', ({ mode, original, failed }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-recovery-'));
    const settingsPath = path.join(root, 'settings.json');
    const corruptedPath = `${settingsPath}.corrupted`;
    fs.writeFileSync(settingsPath, original, { mode });
    fs.writeFileSync(corruptedPath, '{broken', { mode: 0o444 });
    const originalInode = fs.statSync(settingsPath).ino;
    // 【補足】process.exit を本当に呼ぶとテストランナーごと終了するので、何もしない実装に差し替える。
    // `undefined as never` は exit の戻り値型 never に合わせるための型アサーション。
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    vi.mocked(writeStderrLine).mockClear();
    vi.mocked(SettingsCorruptedDialog).mockClear();
    const { unmount } = renderWithProviders(
      mockUIState as UIState,
      {
        ...mockSettings,
        corruptedPath,
      } as LoadedSettings,
    );

    try {
      // 【補足】ダイアログに渡された props（呼び出しの第 1 引数）から onExit を取り出し、「終了」選択を再現する。
      vi.mocked(SettingsCorruptedDialog).mock.calls[0][0].onExit();

      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(fs.statSync(settingsPath).mode & 0o777).toBe(
        mode === 0o600 ? 0o444 : mode,
      );
      expect(fs.statSync(settingsPath).ino).toBe(originalInode);
      if (failed) {
        expect(writeStderrLine).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('Failed to restore corrupted file: EACCES'),
        );
        expect(fs.readFileSync(corruptedPath, 'utf8')).toBe('{broken');
        expect(fs.statSync(corruptedPath).mode & 0o777).toBe(0o444);
      } else {
        expect(writeStderrLine).not.toHaveBeenCalled();
        expect(fs.existsSync(corruptedPath)).toBe(false);
      }
      // 【補足】権限 000 のケースは中身を読んで検証できないので、先に読めるようにしてから確認する。
      if (mode === 0) fs.chmodSync(settingsPath, 0o600);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(
        failed ? original : '{broken',
      );
    } finally {
      unmount();
      exit.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('should render main content and composer when not quitting', () => {
    const { lastFrame } = renderWithProviders(mockUIState as UIState);

    expect(lastFrame()).toContain('MainContent');
    expect(lastFrame()).toContain('Composer');
  });

  it('should render quitting display when quittingMessages is set', () => {
    const quittingUIState = {
      ...mockUIState,
      quittingMessages: [{ id: 1, type: 'user', text: 'test' }],
    } as UIState;

    const { lastFrame } = renderWithProviders(quittingUIState);

    expect(lastFrame()).toContain('Quitting...');
  });

  it('should render dialog manager when dialogs are visible', () => {
    const dialogUIState = {
      ...mockUIState,
      dialogsVisible: true,
    } as UIState;

    const { lastFrame } = renderWithProviders(dialogUIState);

    expect(lastFrame()).toContain('MainContent');
    expect(lastFrame()).toContain('DialogManager');
  });

  // 【補足】ダイアログ表示中に Ctrl+C / Ctrl+D を 1 回押した状態では、もう一度押せば終了する旨の案内が出ること。
  it('should show Ctrl+C exit prompt when dialogs are visible and ctrlCPressedOnce is true', () => {
    const ctrlCUIState = {
      ...mockUIState,
      dialogsVisible: true,
      ctrlCPressedOnce: true,
    } as UIState;

    const { lastFrame } = renderWithProviders(ctrlCUIState);

    expect(lastFrame()).toContain('Press Ctrl+C again to exit.');
  });

  it('should show Ctrl+D exit prompt when dialogs are visible and ctrlDPressedOnce is true', () => {
    const ctrlDUIState = {
      ...mockUIState,
      dialogsVisible: true,
      ctrlDPressedOnce: true,
    } as UIState;

    const { lastFrame } = renderWithProviders(ctrlDUIState);

    expect(lastFrame()).toContain('Press Ctrl+D again to exit.');
  });

  // 【補足】スクリーンリーダー有効時は、通知・フッターを先頭に置く読み上げ向けの順序で描画されること。
  it('should render ScreenReaderAppLayout when screen reader is enabled', () => {
    (useIsScreenReaderEnabled as vi.Mock).mockReturnValue(true);

    const { lastFrame } = renderWithProviders(mockUIState as UIState);

    expect(lastFrame()).toContain(
      'Notifications\nFooter\nMainContent\nComposer',
    );
  });

  it('should render DefaultAppLayout when screen reader is not enabled', () => {
    (useIsScreenReaderEnabled as vi.Mock).mockReturnValue(false);

    const { lastFrame } = renderWithProviders(mockUIState as UIState);

    expect(lastFrame()).toContain('MainContent\nComposer');
  });
});
