/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useThemeCommand フック（useThemeCommand.ts）のうち「設定の保存とテーマ適用の順序」を検証するテスト。
// useThemeCommand は /theme で開くテーマ選択ダイアログの状態管理と、選んだテーマの保存・適用を担当し、ui/AppContainer.tsx から使われる。
// ここで確認したいのは「設定ファイルへの保存に失敗したら、テーマを適用せずダイアログも閉じない」こと。
// 保存できていないのに見た目だけ変わると、次回起動時に元に戻ってユーザーが混乱するため。
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '../../test-utils/render.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';

// 【補足】vi.hoisted() で作った値は、ファイル先頭へ巻き上げられる vi.mock() のファクトリ内からも参照できる。
// 通常の const だと vi.mock 実行時にはまだ初期化されておらず参照エラーになるため、この書き方が必要。
const mocks = vi.hoisted(() => ({
  queryTerminalBackground: vi.fn().mockResolvedValue(undefined),
  findThemeByName: vi.fn(),
  resolveThemeSetting: vi.fn((theme: string | undefined) => theme),
  setActiveTheme: vi.fn().mockReturnValue(true),
  loadCustomThemes: vi.fn(),
}));

// 【補足】端末の背景色問い合わせ（実端末とのやり取り）は不要なのでモックにする。
vi.mock('../contexts/TerminalContext.js', () => ({
  useTerminalContext: () => ({
    queryTerminalBackground: mocks.queryTerminalBackground,
  }),
}));

// 【補足】テーマ管理（themeManager）をモックにし、setActiveTheme（テーマの実適用）が呼ばれたかどうかを観測できるようにする。
vi.mock('../themes/theme-manager.js', () => ({
  AUTO_THEME_SETTING: 'auto',
  themeManager: {
    findThemeByName: mocks.findThemeByName,
    resolveThemeSetting: mocks.resolveThemeSetting,
    setActiveTheme: mocks.setActiveTheme,
    loadCustomThemes: mocks.loadCustomThemes,
    getTerminalBackground: () => 'dark',
  },
}));

import { useThemeCommand } from './useThemeCommand.js';

describe('useThemeCommand persistence ordering', () => {
  let result: ReturnType<typeof useThemeCommand>;
  let settings: LoadedSettings;
  const setThemeError = vi.fn();
  const addItem = vi.fn();
  const requestRender = vi.fn();

  // 【補足】フックを動かすだけの最小コンポーネント。戻り値を外側の変数 result に入れて、テストから参照する。
  function TestComponent() {
    result = useThemeCommand(
      settings,
      setThemeError,
      addItem,
      null,
      requestRender,
    );
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findThemeByName.mockReturnValue({ name: 'Known' });
    settings = {
      user: { settings: { ui: {} } },
      project: { settings: { ui: {} } },
      merged: { ui: { theme: 'Known' } },
      // 【補足】setValue が false を返す＝設定の保存に失敗した状況を作る。
      setValue: vi.fn().mockReturnValue(false),
    } as unknown as LoadedSettings;
  });

  // 【補足】ダイアログを開いてテーマを選択 → 保存は試みられる（setValue は呼ばれる）が失敗するので、
  // ダイアログは開いたまま、テーマ適用（setActiveTheme）も再描画要求（requestRender）も行われないことを確認する。
  it('keeps the dialog open and does not apply a theme when saving fails', async () => {
    const view = await render(<TestComponent />);
    await act(async () => {
      await result.openThemeDialog();
    });
    expect(result.isThemeDialogOpen).toBe(true);

    await act(async () => {
      await result.handleThemeSelect('Known', SettingScope.User);
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'ui.theme',
      'Known',
    );
    expect(result.isThemeDialogOpen).toBe(true);
    expect(mocks.setActiveTheme).not.toHaveBeenCalled();
    expect(requestRender).not.toHaveBeenCalled();
    view.unmount();
  });
});
