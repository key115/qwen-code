/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/plugins/install.ts の handleInstall() / createInstallCommand()
// （`qwen plugins install <プラグイン>`）を検証するユニットテスト。
// 実際のインストール処理は core の installPluginForCommand（@qwen-code/core/plugin-management）に
// 委ねられており、ここではそれをモックして「CLI 層の出力形式とエラー処理」だけを確認する:
//   - --json 指定時: 成功/失敗を機械可読な JSON 1 行で出し、進捗メッセージは抑止する
//   - 通常時: 進捗と成功メッセージを stdout、エラーを stderr に出す
//   - 失敗時は終了コード 1 と、終了理由（sessionLogger.setExitContext）を記録する
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';

// 【補足】vi.hoisted で作ったモックを vi.mock ファクトリーとテスト本体で共有する。
// core は完全モック（importOriginal を使わない）で、このコマンドが使う 2 つだけを提供する。
const coreMocks = vi.hoisted(() => ({
  getErrorMessage: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
  sessionLogger: { setExitContext: vi.fn() },
}));

vi.mock('@qwen-code/core', () => ({
  getErrorMessage: coreMocks.getErrorMessage,
  sessionLogger: coreMocks.sessionLogger,
}));

// 【補足】プラグイン管理 API のモック。`true as const` はリテラル型 true として扱わせる指定
// （戻り値型が `runtimeReloadRequired: true` を要求するため）。
// inferPluginErrorCode はエラーから JSON 出力用のエラーコードを推定する関数。
const sharedMocks = vi.hoisted(() => ({
  installPluginForCommand: vi.fn(async () => ({
    message: 'Plugin installed successfully.',
    runtimeReloadRequired: true as const,
    pluginId: 'test-plugin',
    version: '1.0.0',
    installPath: '/tmp/plugins/test-plugin',
  })),
  inferPluginErrorCode: vi.fn(() => 'plugin_operation_failed'),
  normalizePluginScope: vi.fn((s: string) => s),
}));

vi.mock('@qwen-code/core/plugin-management', () => ({
  installPluginForCommand: sharedMocks.installPluginForCommand,
  inferPluginErrorCode: sharedMocks.inferPluginErrorCode,
  normalizePluginScope: sharedMocks.normalizePluginScope,
}));

vi.mock('../../config/createCliSettingsService.js', () => ({
  resolveCommandSettings: vi.fn(() => ({ merged: {} })),
}));

// 【補足】exitCli は何もしない非同期関数に置き換え、テストプロセスが終了しないようにする。
vi.mock('../../utils/exitCli.js', () => ({
  exitCli: vi.fn(async () => {}),
}));

import { handleInstall, createInstallCommand } from './install.js';

describe('plugins install command', () => {
  let stdoutWriteSpy: MockInstance<typeof process.stdout.write>;
  let stderrWriteSpy: MockInstance<typeof process.stderr.write>;
  let exitSpy: MockInstance<typeof process.exit>;

  // 【補足】clearAllMocks は呼び出し履歴だけを消す（実装は残る）。installPluginForCommand の
  // 既定の成功結果を再設定し、stdout / stderr / process.exit をスパイで捕捉する。
  // process.exit は何もしないモックなので、呼ばれた終了コードだけを検証できる。
  beforeEach(() => {
    vi.clearAllMocks();
    sharedMocks.installPluginForCommand.mockResolvedValue({
      message: 'Plugin installed successfully.',
      runtimeReloadRequired: true,
      pluginId: 'test-plugin',
      version: '1.0.0',
      installPath: '/tmp/plugins/test-plugin',
    });
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    stderrWriteSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    stdoutWriteSpy.mockRestore();
    stderrWriteSpy.mockRestore();
    exitSpy.mockRestore();
  });

  // 【補足】コマンド名と、説明・ヘルプにリモート HTTPS .zip URL 対応が書かれていることを確認。
  it('has the expected command definition', () => {
    const cmd = createInstallCommand();
    expect(cmd.name()).toBe('install');
    expect(cmd.description()).toContain('remote HTTPS .zip URL');
    expect(cmd.helpInformation()).toContain('remote HTTPS .zip URL');
  });

  // 【補足】--json 指定時の出力契約。スクリプトや他ツールが結果をパースする前提なので形式を固定する。
  describe('--json flag', () => {
    // 【補足】成功時は { ok, pluginId, version, path } の JSON を出す（installPath は path という名前で出力）。
    it('outputs structured JSON on success', async () => {
      await handleInstall({ plugin: './my-plugin', scope: 'user', json: true });

      const jsonOutput = stdoutWriteSpy.mock.calls
        .map((c) => c[0])
        .find((s) => typeof s === 'string' && s.includes('"ok"'));
      expect(jsonOutput).toBeDefined();
      const parsed = JSON.parse(jsonOutput as string);
      expect(parsed).toEqual({
        ok: true,
        pluginId: 'test-plugin',
        version: '1.0.0',
        path: '/tmp/plugins/test-plugin',
      });
    });

    // 【補足】JSON モードで進捗文言が混ざると stdout をパースできなくなるため、出さないこと。
    it('suppresses progress message', async () => {
      await handleInstall({ plugin: './my-plugin', scope: 'user', json: true });

      const allWrites = stdoutWriteSpy.mock.calls.map((c) => String(c[0]));
      expect(allWrites.some((w) => w.includes('Installing plugin'))).toBe(
        false,
      );
    });

    // 【補足】失敗時は { error: true, code, message } の JSON を stdout に出し、終了コード 1 にすること。
    it('outputs structured JSON error on failure', async () => {
      sharedMocks.installPluginForCommand.mockRejectedValueOnce(
        new Error('Plugin directory not found'),
      );
      sharedMocks.inferPluginErrorCode.mockReturnValueOnce('plugin_not_found');

      await handleInstall({ plugin: 'nonexistent', scope: 'user', json: true });

      const jsonOutput = stdoutWriteSpy.mock.calls
        .map((c) => c[0])
        .find((s) => typeof s === 'string' && s.includes('"error"'));
      expect(jsonOutput).toBeDefined();
      const parsed = JSON.parse(jsonOutput as string);
      expect(parsed).toEqual({
        error: true,
        code: 'plugin_not_found',
        message: 'Plugin directory not found',
      });
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    // 【補足】失敗理由（エラー名・発生元 'plugins.install' など）を sessionLogger に記録すること。
    // セッションログで「なぜ異常終了したか」を後から追跡できるようにするため。
    it('sets exit context on error', async () => {
      const err = new Error('manifest invalid');
      err.name = 'PluginManifestError';
      sharedMocks.installPluginForCommand.mockRejectedValueOnce(err);

      await handleInstall({ plugin: './bad-plugin', scope: 'user', json: true });

      expect(coreMocks.sessionLogger.setExitContext).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'fatal_error',
          exit_code: 1,
          source: 'plugins.install',
          error_name: 'PluginManifestError',
        }),
      );
    });
  });

  // 【補足】--scope project のような user 以外のスコープもそのまま core に渡されること。
  it('accepts non-user scope', async () => {
    await handleInstall({ plugin: './my-plugin', scope: 'project', json: true });

    expect(sharedMocks.installPluginForCommand).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'project' }),
    );
  });

  // 【補足】人が読む通常モードの出力を確認する。
  describe('non-json mode (default)', () => {
    it('shows progress message before install', async () => {
      await handleInstall({ plugin: './my-plugin', scope: 'user' });

      const allWrites = stdoutWriteSpy.mock.calls.map((c) => String(c[0]));
      expect(
        allWrites.some((w) => w.includes('Installing plugin "./my-plugin"')),
      ).toBe(true);
    });

    // 【補足】成功メッセージを表示し、対話 UI 用の「/plugins reload」案内は出さないこと
    // （CLI のサブコマンドは毎回新しいプロセスで動くため、再読み込みの案内は不要）。
    it('writes success message to stdout', async () => {
      await handleInstall({ plugin: './my-plugin', scope: 'user' });

      expect(sharedMocks.installPluginForCommand).toHaveBeenCalled();
      const allWrites = stdoutWriteSpy.mock.calls.map((c) => String(c[0]));
      expect(allWrites.some((w) => w.includes('Plugin installed'))).toBe(true);
      expect(allWrites.some((w) => w.includes('/plugins reload'))).toBe(false);
    });

    // 【補足】失敗時のエラーメッセージは stderr に出し、終了コード 1 にすること。
    it('writes error to stderr on failure', async () => {
      sharedMocks.installPluginForCommand.mockRejectedValueOnce(
        new Error('something broke'),
      );

      await handleInstall({ plugin: './bad', scope: 'user' });

      const errWrites = stderrWriteSpy.mock.calls.map((c) => String(c[0]));
      expect(errWrites.some((w) => w.includes('something broke'))).toBe(true);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});
