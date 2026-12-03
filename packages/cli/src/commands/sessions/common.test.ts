/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';

// 【補足】このファイルの役割: packages/cli/src/commands/sessions/common.ts の
// initSessionService()（`qwen sessions list` などが使う SessionService の生成関数）の単体テスト。
// 検証するのは次の 2 点:
// 1. 設定 advanced.runtimeOutputDir がそのまま Storage.setRuntimeBaseDir() に渡ること
//    （渡し忘れると、ユーザーが保存先を変えていても既定の場所のセッションを一覧してしまう）。
// 2. カレントディレクトリ（process.cwd()）を対象に SessionService が作られ、それが返ること。
// 設定ファイルや実ディスクに触れないよう、設定読み込みと core のクラスはすべてモックにする。

// 【補足】vi.hoisted() は vi.mock() のファクトリより前に評価される値を作る仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// 普通の const で作ったモック関数はまだ未定義で参照できない。Java の Mockito と違い、
// 「モジュール（import 先）そのものを差し替える」点が Vitest のモックの特徴。

const mockLoadSettings = vi.hoisted(() => vi.fn());
const mockSetRuntimeBaseDir = vi.hoisted(() => vi.fn());
const mockSessionServiceConstructor = vi.hoisted(() => vi.fn());

// 【補足】settings.json の読み込みを差し替え、テストごとに merged 設定を自由に返せるようにする。
vi.mock('../../config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));

// 【補足】core パッケージ全体を、テストで使う 2 つ（Storage と SessionService）だけのモックに置き換える。
// SessionService はコンストラクタ（new で呼ばれる関数）としてモックし、渡された引数と戻り値を確認する。
vi.mock('@qwen-code/qwen-code-core', () => ({
  Storage: {
    setRuntimeBaseDir: mockSetRuntimeBaseDir,
  },
  SessionService: mockSessionServiceConstructor,
}));

import { initSessionService } from './common.js';

const mockedLoadSettings = mockLoadSettings as Mock;
const mockedSetRuntimeBaseDir = mockSetRuntimeBaseDir as Mock;

describe('common', () => {
  // 【補足】各テストの前にモックの呼び出し履歴と戻り値設定をリセットし、テスト間の影響をなくす。
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】runtimeOutputDir が設定されている場合、その値と cwd が Storage に渡ることを確認する。
  it('should call Storage.setRuntimeBaseDir with correct args', () => {
    mockedLoadSettings.mockReturnValue({
      merged: { advanced: { runtimeOutputDir: '/custom/runtime' } },
    });
    mockSessionServiceConstructor.mockReturnValue({});

    initSessionService();

    expect(mockedSetRuntimeBaseDir).toHaveBeenCalledWith(
      '/custom/runtime',
      process.cwd(),
    );
  });

  // 【補足】未設定時は undefined を渡す（= Storage 側で既定の保存先を使う）ことを確認する。
  // 空文字などに変換してしまうと既定値への切り替えが働かなくなるため、undefined のままであることが重要。
  it('should pass undefined when runtimeOutputDir is not configured', () => {
    mockedLoadSettings.mockReturnValue({
      merged: { advanced: {} },
    });
    mockSessionServiceConstructor.mockReturnValue({});

    initSessionService();

    expect(mockedSetRuntimeBaseDir).toHaveBeenCalledWith(
      undefined,
      process.cwd(),
    );
  });

  // 【補足】new SessionService(cwd) で作ったインスタンスをそのまま返すことを確認する。
  // toBe は参照の同一性（Java の ==）を比べるので、別オブジェクトに包み直していないことも保証される。
  it('should return a SessionService instance', () => {
    const mockInstance = { listSessions: vi.fn() };
    mockedLoadSettings.mockReturnValue({
      merged: { advanced: {} },
    });
    mockSessionServiceConstructor.mockReturnValue(mockInstance);

    const result = initSessionService();

    expect(result).toBe(mockInstance);
    expect(mockSessionServiceConstructor).toHaveBeenCalledWith(process.cwd());
  });
});
