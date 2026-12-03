/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/// <reference types="vitest/globals" />

// 【補足】このファイルの役割: useTrustModify.ts（/trust コマンドで開くフォルダー信頼ダイアログ
// ui/components/TrustDialog.tsx の状態管理フック）の単体テスト。
// 検証の中心は次の 3 点:
//   1. 現在の信頼レベルと「親フォルダー / IDE から継承された信頼か」の判定
//   2. 実効的な信頼状態が変わる変更は再起動が必要なので保存を保留（needsRestart）し、
//      変わらない変更はその場で保存してダイアログを閉じる（onExit）こと
//   3. 信頼設定ファイルへの書き込み失敗時にエラーを履歴へ出し、ダイアログを閉じないこと
// 実ファイル（trustedFolders.json）や process.cwd() には触れず、すべて vi.mock で差し替えている。
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTrustModify } from './useTrustModify.js';
import { TrustLevel } from '../../config/trustedFolders.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { LoadedTrustedFolders } from '../../config/trustedFolders.js';

// Hoist mocks （モックを巻き上げる）
// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られ import より先に実行されるため、
// そこで参照するモック関数も vi.hoisted() で先に作っておく必要がある（普通の const だと未初期化エラー）。
const mockedCwd = vi.hoisted(() => vi.fn());
const mockedLoadTrustedFolders = vi.hoisted(() => vi.fn());
const mockedIsWorkspaceTrusted = vi.hoisted(() => vi.fn());
const mockedUseSettings = vi.hoisted(() => vi.fn());

// Mock modules （モジュールをモック化）
// 【補足】カレントディレクトリを '/test/dir' に固定するため node:process の cwd をモックする。
vi.mock('node:process', () => ({
  cwd: mockedCwd,
}));

// 【補足】信頼設定の読み込み（loadTrustedFolders）と実効的な信頼判定（isWorkspaceTrusted）を
// テストごとに戻り値を変えられるモックにする。TrustLevel は実物の enum の代わりに同じ値の
// 文字列を持つオブジェクトで置き換えている。
vi.mock('../../config/trustedFolders.js', () => ({
  loadTrustedFolders: mockedLoadTrustedFolders,
  isWorkspaceTrusted: mockedIsWorkspaceTrusted,
  TrustLevel: {
    TRUST_FOLDER: 'TRUST_FOLDER',
    TRUST_PARENT: 'TRUST_PARENT',
    DO_NOT_TRUST: 'DO_NOT_TRUST',
  },
}));

// 【補足】React コンテキスト経由の設定取得をモック化（フォルダー信頼機能を有効にした設定を返す）。
vi.mock('../contexts/SettingsContext.js', () => ({
  useSettings: mockedUseSettings,
}));

describe('useTrustModify', () => {
  let mockOnExit: Mock;
  let mockAddItem: Mock;

  // 【補足】既定ではフォルダー信頼が有効、信頼状態は未決定（undefined）という初期状態にする。
  beforeEach(() => {
    mockAddItem = vi.fn();
    mockOnExit = vi.fn();

    mockedCwd.mockReturnValue('/test/dir');
    mockedUseSettings.mockReturnValue({
      merged: {
        security: {
          folderTrust: {
            enabled: true,
          },
        },
      },
    } as LoadedSettings);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: undefined,
      source: undefined,
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】設定ファイルに '/test/dir' が TRUST_FOLDER として明示されていれば、その値が現在のレベルになる。
  it('should initialize with the correct trust level', () => {
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: { '/test/dir': TrustLevel.TRUST_FOLDER } },
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    expect(result.current.currentTrustLevel).toBe(TrustLevel.TRUST_FOLDER);
  });

  // 【補足】明示設定が無いのに信頼されていて、判定元（source）が 'file' なら「親フォルダーから継承」と判断する。
  it('should detect inherited trust from parent', () => {
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: vi.fn(),
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    expect(result.current.isInheritedTrustFromParent).toBe(true);
    expect(result.current.isInheritedTrustFromIde).toBe(false);
  });

  // 【補足】明示設定が無く、判定元が 'ide' なら「接続中の IDE ワークスペースから継承」と判断する。
  it('should detect inherited trust from IDE', () => {
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} }, // No explicit trust （明示的な信頼設定なし）
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    expect(result.current.isInheritedTrustFromIde).toBe(true);
    expect(result.current.isInheritedTrustFromParent).toBe(false);
  });

  // 【補足】mockReturnValueOnce を 2 回つなげ、変更前は非信頼・変更後は信頼と判定させる。
  // 実効状態が変わるため、保存は保留され（setValue 未呼び出し）、再起動が必要（needsRestart）になる。
  it('should set needsRestart but not save when trust changes', () => {
    const mockSetValue = vi.fn();
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: mockSetValue,
    } as unknown as LoadedTrustedFolders);

    mockedIsWorkspaceTrusted
      .mockReturnValueOnce({ isTrusted: false, source: 'file' })
      .mockReturnValueOnce({ isTrusted: true, source: 'file' });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.TRUST_FOLDER);
    });

    expect(result.current.needsRestart).toBe(true);
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  // 【補足】変更前後とも信頼状態が同じ（true のまま）なら再起動不要なので、すぐ保存してダイアログを閉じる。
  it('should save immediately if trust does not change', () => {
    const mockSetValue = vi.fn();
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: mockSetValue,
    } as unknown as LoadedTrustedFolders);

    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.TRUST_PARENT);
    });

    expect(result.current.needsRestart).toBe(false);
    expect(mockSetValue).toHaveBeenCalledWith(
      '/test/dir',
      TrustLevel.TRUST_PARENT,
    );
    expect(mockOnExit).toHaveBeenCalled();
  });

  // 【補足】即時保存で setValue が例外（設定ファイルが壊れている等）を投げたら、エラーメッセージを履歴に
  // 追加し、ダイアログは閉じない（onExit を呼ばない）こと。
  it('should report an immediate trust write failure without closing', () => {
    const mockSetValue = vi.fn(() => {
      throw new Error('invalid trusted folders file');
    });
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: mockSetValue,
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.TRUST_PARENT);
    });

    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'error',
        text: 'Could not update workspace trust: invalid trusted folders file',
      },
      expect.any(Number),
    );
    expect(mockOnExit).not.toHaveBeenCalled();
  });

  // 【補足】次の手順で「古い保留が残らない」ことを確認する:
  //   1. TRUST_FOLDER を選ぶ → 信頼状態が変わるので保留（needsRestart=true）
  //   2. 続けて DO_NOT_TRUST を選ぶ → 元の状態（非信頼）と同じなので即時保存を試み、
  //      その時点で 1 の保留はクリアされる。ただし書き込みは 'disk full' で失敗する
  //   3. commitTrustLevelChange() は保留が無いので false を返し、1 の値が後から保存されることはない
  // mockImplementation で「渡された設定に TRUST_FOLDER があるときだけ信頼」と判定させている。
  it('should clear a superseded pending trust change when a later write fails', () => {
    const mockSetValue = vi.fn(() => {
      throw new Error('disk full');
    });
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: mockSetValue,
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockImplementation(
      (_settings: unknown, trustConfig?: Record<string, TrustLevel>) => ({
        isTrusted:
          trustConfig?.['/test/dir'] === TrustLevel.TRUST_FOLDER ? true : false,
        source: 'file',
      }),
    );

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.TRUST_FOLDER);
    });
    expect(result.current.needsRestart).toBe(true);

    act(() => {
      result.current.updateTrustLevel(TrustLevel.DO_NOT_TRUST);
    });

    expect(result.current.needsRestart).toBe(false);
    expect(result.current.commitTrustLevelChange()).toBe(false);
    expect(mockSetValue).toHaveBeenCalledTimes(1);
    expect(mockOnExit).not.toHaveBeenCalled();
  });

  // 【補足】保留中の変更を commitTrustLevelChange() で確定すると、その値が設定ファイルへ保存されること
  // （ダイアログで再起動を確認した後に呼ばれる経路）。
  it('should commit the pending trust level change', () => {
    const mockSetValue = vi.fn();
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: mockSetValue,
    } as unknown as LoadedTrustedFolders);

    mockedIsWorkspaceTrusted
      .mockReturnValueOnce({ isTrusted: false, source: 'file' })
      .mockReturnValueOnce({ isTrusted: true, source: 'file' });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.TRUST_FOLDER);
    });

    expect(result.current.needsRestart).toBe(true);

    act(() => {
      result.current.commitTrustLevelChange();
    });

    expect(mockSetValue).toHaveBeenCalledWith(
      '/test/dir',
      TrustLevel.TRUST_FOLDER,
    );
  });

  // 【補足】保留の確定時に書き込みが失敗したら false を返し、エラーを履歴に表示すること。
  // false が返ると呼び出し側は再起動へ進まない。
  it('should report a pending trust write failure', () => {
    const mockSetValue = vi.fn(() => {
      throw new Error('invalid trusted folders file');
    });
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: mockSetValue,
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted
      .mockReturnValueOnce({ isTrusted: false, source: 'file' })
      .mockReturnValueOnce({ isTrusted: true, source: 'file' });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.TRUST_FOLDER);
    });

    let committed = true;
    act(() => {
      committed = result.current.commitTrustLevelChange();
    });

    expect(committed).toBe(false);
    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'error',
        text: 'Could not update workspace trust: invalid trusted folders file',
      },
      expect.any(Number),
    );
  });

  // 【補足】「信頼しない」を選んでも親フォルダーが信頼されているため実際には信頼のままになる場合、
  // その旨の警告を出すこと（ユーザーの誤解を防ぐ）。
  it('should add warning when setting DO_NOT_TRUST but still trusted by parent', () => {
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: vi.fn(),
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'file',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.DO_NOT_TRUST);
    });

    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'warning',
        text: 'Note: This folder is still trusted because a parent folder is trusted.',
      },
      expect.any(Number),
    );
  });

  // 【補足】同様に、接続中の IDE ワークスペースが信頼されていて信頼のままになる場合の警告。
  it('should add warning when setting DO_NOT_TRUST but still trusted by IDE', () => {
    mockedLoadTrustedFolders.mockReturnValue({
      user: { config: {} },
      setValue: vi.fn(),
    } as unknown as LoadedTrustedFolders);
    mockedIsWorkspaceTrusted.mockReturnValue({
      isTrusted: true,
      source: 'ide',
    });

    const { result } = renderHook(() =>
      useTrustModify(mockOnExit, mockAddItem),
    );

    act(() => {
      result.current.updateTrustLevel(TrustLevel.DO_NOT_TRUST);
    });

    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'warning',
        text: 'Note: This folder is still trusted because the connected IDE workspace is trusted.',
      },
      expect.any(Number),
    );
  });
});
