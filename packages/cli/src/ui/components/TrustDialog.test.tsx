/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】下の三重スラッシュ指令（triple-slash directive）は vitest のグローバル API（describe など）の型定義を読み込む指定。
/// <reference types="vitest/globals" />

// 【補足】このファイルの役割: フォルダ信頼設定ダイアログ（TrustDialog.tsx、/permissions などから開く）のテスト。
// 「信頼済みフォルダ（trusted folder）」は、そのフォルダでプロジェクト設定や MCP サーバーなどを有効にしてよいかを決める
// セキュリティ機能で、信頼レベル（TRUST_FOLDER / TRUST_PARENT / DO_NOT_TRUST）を変更すると再起動が必要になる場合がある。
// ダイアログの状態管理は useTrustModify フック（../hooks/useTrustModify.ts）に任せているので、ここではフックをモックし、
// 表示内容とキー操作（Escape / 'r' で再起動）に対するダイアログの振る舞いを検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { TrustDialog } from './TrustDialog.js';
import { TrustLevel } from '../../config/trustedFolders.js';
import { waitFor, act } from '@testing-library/react';
import * as processUtils from '../../utils/processUtils.js';
import { useTrustModify } from '../hooks/useTrustModify.js';

// Hoist mocks for dependencies of the useTrustModify hook
// 訳: useTrustModify フックが依存するもののモックを巻き上げ（hoist）て用意する。
// 【補足】vi.mock のファクトリは import より先に実行されるため、ファクトリ内で使う値は vi.hoisted() で作る必要がある。
const mockedCwd = vi.hoisted(() => vi.fn());
const mockedLoadTrustedFolders = vi.hoisted(() => vi.fn());
const mockedIsWorkspaceTrusted = vi.hoisted(() => vi.fn());

// Mock the modules themselves
// 訳: モジュールそのものをモックする。
vi.mock('node:process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:process')>();
  return {
    ...actual,
    cwd: mockedCwd,
  };
});

vi.mock('../../config/trustedFolders.js', () => ({
  loadTrustedFolders: mockedLoadTrustedFolders,
  isWorkspaceTrusted: mockedIsWorkspaceTrusted,
  TrustLevel: {
    TRUST_FOLDER: 'TRUST_FOLDER',
    TRUST_PARENT: 'TRUST_PARENT',
    DO_NOT_TRUST: 'DO_NOT_TRUST',
  },
}));

// 【補足】引数なしの vi.mock は、モジュールのすべての export を自動モック（中身のない vi.fn()）に置き換える。
vi.mock('../hooks/useTrustModify.js');

describe('TrustDialog', () => {
  let mockUpdateTrustLevel: Mock;
  let mockCommitTrustLevelChange: Mock;

  // 【補足】既定では「現在 DO_NOT_TRUST・継承なし・再起動不要」の状態をフックが返すようにする。
  // commitTrustLevelChange は設定保存の成否を返す関数で、既定は成功（true）。
  beforeEach(() => {
    mockUpdateTrustLevel = vi.fn();
    mockCommitTrustLevelChange = vi.fn(() => true);
    vi.mocked(useTrustModify).mockReturnValue({
      cwd: '/test/dir',
      currentTrustLevel: TrustLevel.DO_NOT_TRUST,
      isInheritedTrustFromParent: false,
      isInheritedTrustFromIde: false,
      needsRestart: false,
      updateTrustLevel: mockUpdateTrustLevel,
      commitTrustLevelChange: mockCommitTrustLevelChange,
      isFolderTrustEnabled: true,
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】ダイアログのタイトル、対象フォルダ、現在の信頼レベルが表示されることを確認。
  it('should render the main dialog with current trust level', async () => {
    const { lastFrame } = renderWithProviders(
      <TrustDialog onExit={vi.fn()} addItem={vi.fn()} />,
    );

    await waitFor(() => {
      expect(lastFrame()).toContain('Modify Trust Level');
      expect(lastFrame()).toContain('Folder: /test/dir');
      expect(lastFrame()).toContain('Current Level: DO_NOT_TRUST');
    });
  });

  // 【補足】親フォルダの信頼設定を継承している場合、その旨の注記が表示されることを確認。
  it('should display the inherited trust note from parent', async () => {
    vi.mocked(useTrustModify).mockReturnValue({
      cwd: '/test/dir',
      currentTrustLevel: TrustLevel.DO_NOT_TRUST,
      isInheritedTrustFromParent: true,
      isInheritedTrustFromIde: false,
      needsRestart: false,
      updateTrustLevel: mockUpdateTrustLevel,
      commitTrustLevelChange: mockCommitTrustLevelChange,
      isFolderTrustEnabled: true,
    });
    const { lastFrame } = renderWithProviders(
      <TrustDialog onExit={vi.fn()} addItem={vi.fn()} />,
    );

    await waitFor(() => {
      expect(lastFrame()).toContain(
        'currently inherits trust from a parent folder',
      );
    });
  });

  // 【補足】接続中の IDE のワークスペースが信頼済みのため信頼扱いになっている場合、その注記が表示されることを確認。
  it('should display the inherited trust note from IDE', async () => {
    vi.mocked(useTrustModify).mockReturnValue({
      cwd: '/test/dir',
      currentTrustLevel: TrustLevel.DO_NOT_TRUST,
      isInheritedTrustFromParent: false,
      isInheritedTrustFromIde: true,
      needsRestart: false,
      updateTrustLevel: mockUpdateTrustLevel,
      commitTrustLevelChange: mockCommitTrustLevelChange,
      isFolderTrustEnabled: true,
    });
    const { lastFrame } = renderWithProviders(
      <TrustDialog onExit={vi.fn()} addItem={vi.fn()} />,
    );

    await waitFor(() => {
      expect(lastFrame()).toContain(
        'Note: This folder behaves as a trusted folder because the connected IDE workspace is trusted.',
      );
    });
  });

  // 【補足】Escape キーでダイアログを閉じる（onExit が呼ばれる）ことを確認。読み込み表示が消えるのを待ってからキーを送る。
  it('should call onExit when escape is pressed', async () => {
    const onExit = vi.fn();
    const { stdin, lastFrame } = renderWithProviders(
      <TrustDialog onExit={onExit} addItem={vi.fn()} />,
    );

    await waitFor(() => expect(lastFrame()).not.toContain('Loading...'));

    act(() => {
      stdin.write('\x1b'); // escape key （Escape キー）
    });

    await waitFor(() => {
      expect(onExit).toHaveBeenCalled();
    });
  });

  // 【補足】再起動が必要な状態（needsRestart: true）で 'r' を押すと、(1) 信頼レベルの変更を確定・保存し、
  // (2) アプリを再起動（relaunchApp）し、(3) ダイアログを閉じる、の 3 つが行われることを確認。
  // vi.spyOn で本物の relaunchApp を差し替え、実際にプロセスが再起動しないようにしている。最後に mockRestore で元に戻す。
  it('should commit, restart, and exit on `r` keypress', async () => {
    const mockRelaunchApp = vi
      .spyOn(processUtils, 'relaunchApp')
      .mockResolvedValue(undefined);
    vi.mocked(useTrustModify).mockReturnValue({
      cwd: '/test/dir',
      currentTrustLevel: TrustLevel.DO_NOT_TRUST,
      isInheritedTrustFromParent: false,
      isInheritedTrustFromIde: false,
      needsRestart: true,
      updateTrustLevel: mockUpdateTrustLevel,
      commitTrustLevelChange: mockCommitTrustLevelChange,
      isFolderTrustEnabled: true,
    });

    const onExit = vi.fn();
    const { stdin, lastFrame } = renderWithProviders(
      <TrustDialog onExit={onExit} addItem={vi.fn()} />,
    );

    await waitFor(() => expect(lastFrame()).not.toContain('Loading...'));

    act(() => stdin.write('r')); // Press 'r' to restart （'r' を押して再起動）

    await waitFor(() => {
      expect(mockCommitTrustLevelChange).toHaveBeenCalled();
      expect(mockRelaunchApp).toHaveBeenCalled();
      expect(onExit).toHaveBeenCalled();
    });

    mockRelaunchApp.mockRestore();
  });

  // 【補足】設定の保存（commitTrustLevelChange）が失敗（false）した場合は、再起動もダイアログ終了もしないことを確認。
  // 保存に失敗したまま再起動すると、ユーザーが変更したつもりの信頼レベルが反映されないまま起動してしまうため。
  it('should not restart or exit when committing the trust change fails', async () => {
    const mockRelaunchApp = vi
      .spyOn(processUtils, 'relaunchApp')
      .mockResolvedValue(undefined);
    mockCommitTrustLevelChange.mockReturnValue(false);
    vi.mocked(useTrustModify).mockReturnValue({
      cwd: '/test/dir',
      currentTrustLevel: TrustLevel.DO_NOT_TRUST,
      isInheritedTrustFromParent: false,
      isInheritedTrustFromIde: false,
      needsRestart: true,
      updateTrustLevel: mockUpdateTrustLevel,
      commitTrustLevelChange: mockCommitTrustLevelChange,
      isFolderTrustEnabled: true,
    });

    const onExit = vi.fn();
    const { stdin, lastFrame } = renderWithProviders(
      <TrustDialog onExit={onExit} addItem={vi.fn()} />,
    );

    await waitFor(() => expect(lastFrame()).not.toContain('Loading...'));

    act(() => stdin.write('r'));

    await waitFor(() => {
      expect(mockCommitTrustLevelChange).toHaveBeenCalled();
    });
    expect(mockRelaunchApp).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();

    mockRelaunchApp.mockRestore();
  });

  // 【補足】再起動の確認中に Escape を押した場合は、変更を確定（保存）せずにダイアログを閉じることを確認。
  it('should not commit when escape is pressed during restart prompt', async () => {
    vi.mocked(useTrustModify).mockReturnValue({
      cwd: '/test/dir',
      currentTrustLevel: TrustLevel.DO_NOT_TRUST,
      isInheritedTrustFromParent: false,
      isInheritedTrustFromIde: false,
      needsRestart: true,
      updateTrustLevel: mockUpdateTrustLevel,
      commitTrustLevelChange: mockCommitTrustLevelChange,
      isFolderTrustEnabled: true,
    });

    const onExit = vi.fn();
    const { stdin, lastFrame } = renderWithProviders(
      <TrustDialog onExit={onExit} addItem={vi.fn()} />,
    );

    await waitFor(() => expect(lastFrame()).not.toContain('Loading...'));

    act(() => stdin.write('\x1b')); // Press escape （Escape を押す）

    await waitFor(() => {
      expect(mockCommitTrustLevelChange).not.toHaveBeenCalled();
      expect(onExit).toHaveBeenCalled();
    });
  });
});
