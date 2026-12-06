/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/plugins/validate.ts の handleValidate() / createValidateCommand()
// （`qwen plugins validate <パス>`）を検証するユニットテスト。プラグインの構成（マニフェスト等）を
// 検査して診断レポートを出すコマンドで、検査そのものは core の validatePluginReportForCommand に任せる。
// ここでは CLI 層の契約、特に「終了コードの意味」を固定する:
//   0 = 検証成功 / 1 = 検証は実行できたがプラグインが不正（--strict なら警告でも 1）/
//   2 = 検証処理そのものが失敗（例外）
// --json 時の出力は { schemaVersion, ok, report } または { schemaVersion, ok: false, error } の封筒（envelope）形式。
// ok は「検証処理が動いたか」を表し、プラグインの正否は report.valid で表す点に注意。
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';

// 【補足】core を最小限の完全モックに差し替える（vi.mock のファクトリーが coreMocks をそのまま返す）。
const coreMocks = vi.hoisted(() => ({
  getErrorMessage: (error: unknown) =>
    error instanceof Error ? error.message : String(error),
  sessionLogger: { setExitContext: vi.fn() },
}));

vi.mock('@qwen-code/core', () => coreMocks);

// 【補足】正常なプラグインの検証レポートのテスト用データ（fixture）。
// `1 as const` で schemaVersion をリテラル型 1 に固定し、レポートの型定義と一致させる。
const validReport = {
  schemaVersion: 1 as const,
  validator: { name: 'fixture-cli', version: '1.2.3' },
  valid: true,
  target: { inputPath: './plugin', resolvedPath: '/tmp/plugin' },
  plugin: { name: 'plugin', version: '1.0.0' },
  diagnostics: [],
  summary: { errorCount: 0, warningCount: 0, componentCount: 1 },
};

// 【補足】レポート生成関数と、人向けの整形関数のモック。
const sharedMocks = vi.hoisted(() => ({
  formatPluginValidationReport: vi.fn(() => 'Plugin is valid.'),
  validatePluginReportForCommand: vi.fn(),
}));

vi.mock('@qwen-code/core/plugin-management', () => sharedMocks);
vi.mock('../../utils/exitCli.js', () => ({ exitCli: vi.fn(async () => {}) }));

import { createValidateCommand, handleValidate } from './validate.js';

describe('plugins validate command', () => {
  let stdoutWriteSpy: MockInstance<typeof process.stdout.write>;
  let stderrWriteSpy: MockInstance<typeof process.stderr.write>;

  // 【補足】既定で「正常」レポートを返すようにし、stdout / stderr をスパイで捕捉する。
  beforeEach(() => {
    vi.clearAllMocks();
    sharedMocks.validatePluginReportForCommand.mockResolvedValue(validReport);
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    stderrWriteSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWriteSpy.mockRestore();
    stderrWriteSpy.mockRestore();
  });

  // 【補足】ヘルプに --json と --strict（警告も失敗扱いにする）が載っていることを確認。
  it('declares json and strict options', () => {
    const help = createValidateCommand().helpInformation();
    expect(help).toContain('--json');
    expect(help).toContain('--strict');
  });

  // 【補足】handleValidate は終了コードを戻り値で返す設計（テストしやすいよう exit を呼び出し側に任せる）。
  it('emits a report envelope and exits zero for valid JSON output', async () => {
    const exitCode = await handleValidate({ path: './plugin', json: true });

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(String(stdoutWriteSpy.mock.calls[0]?.[0]));
    expect(parsed).toEqual({ schemaVersion: 1, ok: true, report: validReport });
  });

  // 【補足】エラー診断を含むレポートでは終了コード 1。ただし検証処理自体は成功しているので ok は true のまま。
  it('returns an invalid report with exit code one', async () => {
    sharedMocks.validatePluginReportForCommand.mockResolvedValueOnce({
      ...validReport,
      valid: false,
      diagnostics: [
        {
          severity: 'error',
          code: 'plugin.manifest.invalid_json',
          message: 'Invalid JSON',
          phase: 'manifest',
        },
      ],
      summary: { errorCount: 1, warningCount: 0, componentCount: 0 },
    });

    const exitCode = await handleValidate({ path: './broken', json: true });

    expect(exitCode).toBe(1);
    const parsed = JSON.parse(String(stdoutWriteSpy.mock.calls[0]?.[0]));
    expect(parsed.ok).toBe(true);
    expect(parsed.report.valid).toBe(false);
  });

  // 【補足】警告 1 件のレポートで、strict: false なら 0、strict: true なら 1 になること。
  // さらに 2 回分の出力レポートが同一であること（--strict は終了コードの判定だけを変え、内容は変えない）。
  it('strict changes only the exit policy, not the report', async () => {
    const warningReport = {
      ...validReport,
      diagnostics: [
        {
          severity: 'warning',
          code: 'plugin.manifest.version_missing',
          message: 'No version specified.',
          phase: 'manifest',
        },
      ],
      summary: { errorCount: 0, warningCount: 1, componentCount: 1 },
    };
    sharedMocks.validatePluginReportForCommand.mockResolvedValue(warningReport);

    expect(
      await handleValidate({ path: './plugin', json: true, strict: false }),
    ).toBe(0);
    expect(
      await handleValidate({ path: './plugin', json: true, strict: true }),
    ).toBe(1);
    const reports = stdoutWriteSpy.mock.calls.map((call) =>
      JSON.parse(String(call[0])),
    );
    expect(reports[0].report).toEqual(reports[1].report);
  });

  // 【補足】検証処理が例外を投げたら終了コード 2 とし、ok: false と error（コードとメッセージ）を出す。
  // 「プラグインが不正（1）」と「ツールが壊れた（2）」を CI などの呼び出し側が区別できるようにするため。
  it('uses an operational error envelope and exit code two on exceptions', async () => {
    sharedMocks.validatePluginReportForCommand.mockRejectedValueOnce(
      new Error('validator crashed'),
    );

    const exitCode = await handleValidate({ path: './plugin', json: true });

    expect(exitCode).toBe(2);
    const parsed = JSON.parse(String(stdoutWriteSpy.mock.calls[0]?.[0]));
    expect(parsed).toEqual({
      schemaVersion: 1,
      ok: false,
      error: {
        code: 'plugin_validation_failed',
        message: 'validator crashed',
      },
    });
  });
});
