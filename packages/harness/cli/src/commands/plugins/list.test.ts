/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/plugins/list.ts の handleList() / createListCommand()
// （`qwen plugins list`）を検証するユニットテスト。一覧文字列の生成は core の
// listPluginsForCommand に任せており、CLI 層は「解決済み設定を渡して結果を stdout に出す」だけ。
// その薄い層の配線（正しい設定読み込み経路を使うこと・出力の末尾改行）を確認する。
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';

// 【補足】vi.hoisted で vi.mock より先に作られるモック。core は使う関数だけを持つ完全モックにする。
const coreMocks = vi.hoisted(() => ({
  getErrorMessage: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
  sessionLogger: { setExitContext: vi.fn() },
}));

vi.mock('@qwen-code/core', () => ({
  getErrorMessage: coreMocks.getErrorMessage,
  sessionLogger: coreMocks.sessionLogger,
  runLogger: { warn: vi.fn() },
}));

// 【補足】プラグイン一覧を返す core 関数のモック。既定値は「インストール済みなし」。
const sharedMocks = vi.hoisted(() => ({
  listPluginsForCommand: vi.fn(async () => 'No plugins installed.'),
}));

vi.mock('@qwen-code/core/plugin-management', () => ({
  listPluginsForCommand: sharedMocks.listPluginsForCommand,
}));

// 【補足】旧来の loadSettings が呼ばれたら例外を投げるガード。一覧表示は
// createCliSettingsService の resolve()（解決済み設定）を使うべき、という設計を固定する。
vi.mock('../../config/settings.js', () => ({
  loadSettings: vi.fn(() => {
    throw new Error('Legacy loader must not be used');
  }),
  getFlagSettingsInput: vi.fn(),
  restoreLoadedEnvironment: vi.fn(),
}));

// 【補足】空の解決済み設定を返す設定サービスのモック。
vi.mock('../../config/createCliSettingsService.js', () => ({
  createCliSettingsService: async () => ({
    resolve: () => ({ merged: {}, errors: [] }),
  }),
}));

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(async () => {}),
}));

import { handleList, createListCommand } from './list.js';

describe('plugins list command', () => {
  let stdoutWriteSpy: MockInstance<typeof process.stdout.write>;

  // 【補足】呼び出し履歴をクリアし、既定戻り値を再設定、stdout をスパイで捕捉する。
  beforeEach(() => {
    vi.clearAllMocks();
    sharedMocks.listPluginsForCommand.mockResolvedValue(
      'No plugins installed.',
    );
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWriteSpy.mockRestore();
  });

  it('has the expected command definition', () => {
    const cmd = createListCommand();
    expect(cmd.name()).toBe('list');
  });

  // 【補足】core が返した一覧文字列が、末尾に改行を付けてそのまま stdout に出ること。
  it('writes the listing produced by listPluginsForCommand', async () => {
    sharedMocks.listPluginsForCommand.mockResolvedValueOnce('<listing output>');

    await handleList();

    expect(sharedMocks.listPluginsForCommand).toHaveBeenCalled();
    expect(stdoutWriteSpy).toHaveBeenCalledWith('<listing output>\n');
  });
});
