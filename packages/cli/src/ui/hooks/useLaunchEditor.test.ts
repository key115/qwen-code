/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: useLaunchEditor.ts（外部エディタを起動してユーザーの編集完了を待つフック）のテスト。
// エディタが端末を使っている間は「プログラム状態」（utils/program-status.ts が端末へ通知する OSC 7501 の状態）を
// 取り下げ（release）、終了後は成功・失敗にかかわらず必ず戻す（restore）ことを検証する。
// 戻し忘れると、エディタ終了後も端末側に誤った状態表示が残ってしまう。
//
// 【補足】vi.hoisted() はモック関数を vi.mock() のファクトリより先に作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// 通常の const で定義した変数はファクトリ内から参照できない。
const { mockSpawnSync, mockRelease, mockRestore, mockSetRawMode } = vi.hoisted(
  () => ({
    mockSpawnSync: vi.fn(),
    mockRelease: vi.fn(),
    mockRestore: vi.fn(),
    mockSetRawMode: vi.fn(),
  }),
);

// 【補足】実際にエディタを起動しないよう spawnSync をモック化する。ESM の名前付き import と
// default import の両方から参照され得るので、両方を差し替えている。
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    default: { ...actual, spawnSync: mockSpawnSync },
    spawnSync: mockSpawnSync,
  };
});

// 【補足】Ink の useStdin を差し替え、「現在 raw モード」（isRaw: true）の stdin と、
// setRawMode の呼び出しを記録できるモックを返す。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdin: () => ({ stdin: { isRaw: true }, setRawMode: mockSetRawMode }),
  };
});

// 【補足】preferredEditor 未設定の設定を返す（OS 既定のエディタが選ばれるが spawnSync はモックなので起動しない）。
vi.mock('../contexts/SettingsContext.js', () => ({
  useSettings: () => ({ merged: { general: {} } }),
}));

vi.mock('../../utils/program-status.js', () => ({
  releaseProgramStatus: mockRelease,
  restoreProgramStatus: mockRestore,
}));

import { useLaunchEditor } from './useLaunchEditor.js';

describe('useLaunchEditor', () => {
  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockRelease.mockClear();
    mockRestore.mockClear();
    mockSetRawMode.mockReset();
  });

  // 【補足】mock.invocationCallOrder（全モック共通の呼び出し通し番号）を比べて、
  // 「release → エディタ起動 → restore」の順序で呼ばれたことを確認する。
  it('releases the program status while the editor owns the terminal', async () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: null });
    const { result } = renderHook(() => useLaunchEditor());

    await result.current('/tmp/file.txt');

    const [released] = mockRelease.mock.invocationCallOrder;
    const [spawned] = mockSpawnSync.mock.invocationCallOrder;
    const [restored] = mockRestore.mock.invocationCallOrder;
    expect(released).toBeLessThan(spawned);
    expect(restored).toBeGreaterThan(spawned);
  });

  // 【補足】エディタが終了コード 1 で終わった場合、例外になっても finally で restore が 1 回呼ばれること。
  it('restores the program status when the editor fails', async () => {
    mockSpawnSync.mockReturnValue({ status: 1, error: null });
    const { result } = renderHook(() => useLaunchEditor());

    await expect(result.current('/tmp/file.txt')).rejects.toThrow(
      'Editor exited with status 1',
    );
    expect(mockRestore).toHaveBeenCalledTimes(1);
  });

  // 【補足】raw モードへの復帰（setRawMode(true)）自体が EIO で失敗しても、restore が先に呼ばれていること。
  // 実装は finally 内で restoreProgramStatus() を setRawMode より前に呼んでおり、その順序を固定するテスト。
  it('restores the program status when restoring raw mode throws', async () => {
    mockSpawnSync.mockReturnValue({ status: 0, error: null });
    mockSetRawMode.mockImplementation((raw: boolean) => {
      if (raw) throw new Error('EIO');
    });
    const { result } = renderHook(() => useLaunchEditor());

    await expect(result.current('/tmp/file.txt')).rejects.toThrow('EIO');
    expect(mockRestore).toHaveBeenCalledTimes(1);
  });
});
