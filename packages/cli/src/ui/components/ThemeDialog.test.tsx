/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /theme で開くテーマ選択ダイアログ（ThemeDialog.tsx）のスナップショットテスト。
// スナップショット（toMatchSnapshot）は描画結果を __snapshots__ に保存し、次回以降の差分を検出する仕組み。
// 意図した UI 変更なら `npx vitest run <file> --update` でスナップショットを更新する。
import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ThemeDialog } from './ThemeDialog.js';
import { LoadedSettings } from '../../config/settings.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { DEFAULT_THEME, themeManager } from '../themes/theme-manager.js';
import { act } from 'react';

// 【補足】system / system-defaults / user / workspace の 4 層を持つ LoadedSettings を作るヘルパー。
// 各層に ui.customThemes（ユーザー定義テーマ）の空オブジェクトを入れておき、引数で任意の設定を上書きできる。
// パスは実在しないダミー（このテストでは保存処理まで走らせないため）。
const createMockSettings = (
  userSettings = {},
  workspaceSettings = {},
  systemSettings = {},
): LoadedSettings =>
  new LoadedSettings(
    {
      settings: { ui: { customThemes: {} }, ...systemSettings },
      originalSettings: { ui: { customThemes: {} }, ...systemSettings },
      path: '/system/settings.json',
    },
    {
      settings: {},
      originalSettings: {},
      path: '/system/system-defaults.json',
    },
    {
      settings: {
        ui: { customThemes: {} },
        ...userSettings,
      },
      originalSettings: {
        ui: { customThemes: {} },
        ...userSettings,
      },
      path: '/user/settings.json',
    },
    {
      settings: {
        ui: { customThemes: {} },
        ...workspaceSettings,
      },
      originalSettings: {
        ui: { customThemes: {} },
        ...workspaceSettings,
      },
      path: '/workspace/settings.json',
    },
    true,
    new Set(),
  );

describe('ThemeDialog Snapshots', () => {
  // 【補足】全テスト共通の props。onSelect（テーマ確定）/ onHighlight（カーソル移動でのプレビュー）はモック関数。
  const baseProps = {
    onSelect: vi.fn(),
    onHighlight: vi.fn(),
    availableTerminalHeight: 40,
    terminalWidth: 120,
  };

  beforeEach(() => {
    // Reset theme manager to a known state
    //
    // 日本語
    // テーママネージャーをテストの起点となる既知の状態に戻す。
    themeManager.setActiveTheme(DEFAULT_THEME.name);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】初期状態（テーマ一覧の選択モード）の描画をスナップショットで確認。
  it('should render correctly in theme selection mode', () => {
    const settings = createMockSettings();
    const { lastFrame } = render(
      <SettingsContext.Provider value={settings}>
        <KeypressProvider kittyProtocolEnabled={false}>
          <ThemeDialog {...baseProps} settings={settings} />
        </KeypressProvider>
      </SettingsContext.Provider>,
    );

    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】Tab キーで「保存先スコープ（User / Workspace）選択モード」に切り替えた後の描画をスナップショットで確認。
  it('should render correctly in scope selector mode', async () => {
    const settings = createMockSettings();
    const { lastFrame, stdin } = render(
      <SettingsContext.Provider value={settings}>
        <KeypressProvider kittyProtocolEnabled={false}>
          <ThemeDialog {...baseProps} settings={settings} />
        </KeypressProvider>
      </SettingsContext.Provider>,
    );

    // Press Tab to switch to scope selector mode
    // 訳: Tab キーを押してスコープ選択モードに切り替える。
    act(() => {
      stdin.write('\t');
    });

    // Need to wait for the state update to propagate
    //
    // 日本語
    // 状態の更新が画面に反映されるまで待つ。
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(lastFrame()).toMatchSnapshot();
  });
});
