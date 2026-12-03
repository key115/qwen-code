/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { FolderTrustDialog, FolderTrustChoice } from './FolderTrustDialog.js';
import * as processUtils from '../../utils/processUtils.js';

// 【補足】このファイルの役割: FolderTrustDialog（フォルダ信頼ダイアログ）の単体テスト。
// Qwen Code は初めて開くフォルダで「このフォルダを信頼するか」を尋ね、信頼しない場合は
// コマンド実行などの危険な機能を制限する（悪意あるリポジトリの設定ファイル対策）。
// ここでは表示文言、Esc キーの挙動、信頼設定変更後の再起動（relaunchApp）、
// 選択肢に出るフォルダ名（cwd とその親）を検証する。
// renderWithProviders は設定などの React Context を注入した上で描画するテスト用ヘルパー。

// 【補足】relaunchApp は CLI プロセスを再起動する関数。テスト中に本当に再起動されては
// 困るのでモックに差し替え、呼ばれたかどうかだけを確認できるようにしている。

vi.mock('../../utils/processUtils.js', () => ({
  relaunchApp: vi.fn(),
}));

// 【補足】vi.hoisted() で作った値は、巻き上げ（hoisting）される vi.mock() のファクトリ内から
// 参照できる。process.exit（テストランナーごと終了してしまう）と process.cwd（表示される
// フォルダ名を決める）を、テストごとに制御できるモックに置き換えるために使う。
const mockedExit = vi.hoisted(() => vi.fn());
const mockedCwd = vi.hoisted(() => vi.fn());

vi.mock('node:process', async () => {
  const actual =
    await vi.importActual<typeof import('node:process')>('node:process');
  return {
    ...actual,
    exit: mockedExit,
    cwd: mockedCwd,
  };
});

describe('FolderTrustDialog', () => {
  // 【補足】各テストの前にモックの呼び出し履歴を消し、cwd を既定の /home/user/project に戻す。
  beforeEach(() => {
    vi.clearAllMocks();
    mockedCwd.mockReturnValue('/home/user/project');
  });

  it('should render the dialog with title and description', () => {
    const { lastFrame } = renderWithProviders(
      <FolderTrustDialog onSelect={vi.fn()} />,
    );

    expect(lastFrame()).toContain('Do you trust this folder?');
    expect(lastFrame()).toContain(
      'Trusting a folder allows Qwen Code to execute commands it suggests.',
    );
  });

  // 【補足】Esc は「信頼しない（DO_NOT_TRUST）」として扱われることを確認する。
  // stdin.write('\x1b') は ESC キーの押下を疑似的に入力している。
  it('should call onSelect with DO_NOT_TRUST when escape is pressed and not restarting', async () => {
    const onSelect = vi.fn();
    const { stdin } = renderWithProviders(
      <FolderTrustDialog onSelect={onSelect} isRestarting={false} />,
    );

    stdin.write('\x1b'); // escape key （Esc キー）

    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith(FolderTrustChoice.DO_NOT_TRUST);
    });
  });

  // 【補足】再起動中（isRestarting=true）は選択が確定済みなので、Esc を押しても
  // onSelect が再度呼ばれないことを確認する。
  it('should not call onSelect when escape is pressed and is restarting', async () => {
    const onSelect = vi.fn();
    const { stdin } = renderWithProviders(
      <FolderTrustDialog onSelect={onSelect} isRestarting={true} />,
    );

    stdin.write('\x1b'); // escape key （Esc キー）

    await waitFor(() => {
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  it('should display restart message when isRestarting is true', () => {
    const { lastFrame } = renderWithProviders(
      <FolderTrustDialog onSelect={vi.fn()} isRestarting={true} />,
    );

    expect(lastFrame()).toContain(' Qwen Code is restarting');
  });

  // 【補足】再起動中は一定時間後に relaunchApp が呼ばれることを確認する。
  // vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTimeAsync(1000) で
  // 1 秒を一瞬で進めている（実時間を待たずにタイマー処理を検証する定番手法）。
  it('should call relaunchApp when isRestarting is true', async () => {
    vi.useFakeTimers();
    const relaunchApp = vi.spyOn(processUtils, 'relaunchApp');
    renderWithProviders(
      <FolderTrustDialog onSelect={vi.fn()} isRestarting={true} />,
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(relaunchApp).toHaveBeenCalled();
    vi.useRealTimers();
  });

  // 【補足】再起動中でなければ「r」キーで終了・再起動しないこと（誤操作防止）を確認する。
  it('should not call process.exit when "r" is pressed and isRestarting is false', async () => {
    const { stdin } = renderWithProviders(
      <FolderTrustDialog onSelect={vi.fn()} isRestarting={false} />,
    );

    stdin.write('r');

    await waitFor(() => {
      expect(mockedExit).not.toHaveBeenCalled();
    });
  });

  // 【補足】選択肢に表示されるフォルダ名の検証。cwd が /home/user/project なら
  // 「Trust folder (project)」「Trust parent folder (user)」となる。
  // ルート直下（/project）では親フォルダ名が空になり「()」と表示される境界ケースも確認する。
  describe('directory display', () => {
    it('should correctly display the folder name for a nested directory', () => {
      mockedCwd.mockReturnValue('/home/user/project');
      const { lastFrame } = renderWithProviders(
        <FolderTrustDialog onSelect={vi.fn()} />,
      );
      expect(lastFrame()).toContain('Trust folder (project)');
    });

    it('should correctly display the parent folder name for a nested directory', () => {
      mockedCwd.mockReturnValue('/home/user/project');
      const { lastFrame } = renderWithProviders(
        <FolderTrustDialog onSelect={vi.fn()} />,
      );
      expect(lastFrame()).toContain('Trust parent folder (user)');
    });

    it('should correctly display an empty parent folder name for a directory directly under root', () => {
      mockedCwd.mockReturnValue('/project');
      const { lastFrame } = renderWithProviders(
        <FolderTrustDialog onSelect={vi.fn()} />,
      );
      expect(lastFrame()).toContain('Trust parent folder ()');
    });
  });
});
