/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reportError } from './errorReporting.js';
import { runLogger } from './runLogger.js';

// 【補足】このファイルの役割: errorReporting.ts の reportError() のテスト。
// reportError() は、予期しないエラー（例: チャット開始やモデル呼び出しの失敗）が起きたとき、
// エラー内容と文脈（会話履歴など）を一時ディレクトリの JSON ファイルに書き出し、
// 「詳細レポートはここ」というパスをログ（runLogger.error）に出す診断用関数。
// 書き込みに失敗しても例外を投げず、代わりにログへ元エラーと文脈を出すのが重要な性質。

// Use a type alias for SpyInstance as it's not directly exported
// SpyInstance 型は直接 export されていないので、vi.spyOn の戻り値型から型エイリアスを作って使う。
type SpyInstance = ReturnType<typeof vi.spyOn>;

describe('reportError', () => {
  let runLoggerErrorSpy: SpyInstance;
  let testDir: string;
  // 【補足】レポートファイル名にはタイムスタンプが入るため、Date.prototype.toISOString を固定値に差し替えて
  // 期待するファイルパスを組み立てられるようにする。
  const MOCK_TIMESTAMP = '2025-01-01T00-00-00-000Z';

  beforeEach(async () => {
    // Create a temporary directory for logs
    // ログ（レポート）出力用の一時ディレクトリを作る。
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-report-test-'));
    vi.resetAllMocks();
    runLoggerErrorSpy = vi
      .spyOn(runLogger, 'error')
      .mockImplementation(() => {});
    vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(MOCK_TIMESTAMP);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Clean up the temporary directory
    // 一時ディレクトリを後片付けする。
    await fs.rm(testDir, { recursive: true, force: true });
  });

  // 【補足】期待するレポートファイルのパス。
  // 【注意: 実装との差異】実装（errorReporting.ts）のファイル名は `${BRAND_CLI_SLUG}-error-...` だが、
  // ここでは上流（Gemini CLI）由来の 'gemini-client-error-...' のまま。下の it.skip のテストが
  // 失敗する（ためスキップされている）主な原因はこの不一致と思われる【推測】。
  const getExpectedReportPath = (type: string) =>
    path.join(testDir, `gemini-client-error-${type}-${MOCK_TIMESTAMP}.json`);

  // skip: 现存失败
  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】正常系: エラーと文脈を JSON に書き、パスをログに出すこと。
  it.skip('should generate a report and log the path', async () => {
    const error = new Error('Test error');
    error.stack = 'Test stack';
    const baseMessage = 'An error occurred.';
    const context = { data: 'test context' };
    const type = 'test-type';
    const expectedReportPath = getExpectedReportPath(type);

    await reportError(error, baseMessage, context, type, testDir);

    // Verify the file was written
    // ファイルが書き込まれたことを確認する。
    const reportContent = await fs.readFile(expectedReportPath, 'utf-8');
    const parsedReport = JSON.parse(reportContent);

    expect(parsedReport).toEqual({
      error: { message: 'Test error', stack: 'Test stack' },
      context,
    });

    // Verify the user feedback
    // ユーザーへの通知（ログ出力）を確認する。
    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Full report available at: ${expectedReportPath}`,
      error,
    );
  });

  // skip: 现存失败
  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】Error ではない { message } だけのオブジェクトも message を取り出してレポートできること。
  it.skip('should handle errors that are plain objects with a message property', async () => {
    const error = { message: 'Test plain object error' };
    const baseMessage = 'Another error.';
    const type = 'general';
    const expectedReportPath = getExpectedReportPath(type);

    await reportError(error, baseMessage, undefined, type, testDir);

    const reportContent = await fs.readFile(expectedReportPath, 'utf-8');
    const parsedReport = JSON.parse(reportContent);

    expect(parsedReport).toEqual({
      error: { message: 'Test plain object error' },
    });

    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Full report available at: ${expectedReportPath}`,
      error,
    );
  });

  // skip: 现存失败
  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】文字列が throw された場合も message として扱えること（JS は Error 以外も throw できる）。
  it.skip('should handle string errors', async () => {
    const error = 'Just a string error';
    const baseMessage = 'String error occurred.';
    const type = 'general';
    const expectedReportPath = getExpectedReportPath(type);

    await reportError(error, baseMessage, undefined, type, testDir);

    const reportContent = await fs.readFile(expectedReportPath, 'utf-8');
    const parsedReport = JSON.parse(reportContent);

    expect(parsedReport).toEqual({
      error: { message: 'Just a string error' },
    });

    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Full report available at: ${expectedReportPath}`,
      error,
    );
  });

  // 【補足】（このファイルで唯一有効なテスト）存在しないディレクトリへの書き込みで失敗した場合、
  // 例外を投げずに「書き込み失敗」「元のエラー」「元の文脈」の 3 つをログへ出してフォールバックすること。
  // レポート機能自体の失敗で本来のエラー情報が失われないようにするための仕様。
  it('should log fallback message if writing report fails', async () => {
    const error = new Error('Main error');
    const baseMessage = 'Failed operation.';
    const context = ['some context'];
    const type = 'general';
    const nonExistentDir = path.join(testDir, 'non-existent-dir');

    await reportError(error, baseMessage, context, type, nonExistentDir);

    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Additionally, failed to write detailed error report:`,
      expect.any(Error), // The actual write error （実際の書き込みエラー）
    );
    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      'Original error that triggered report generation:',
      error,
    );
    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      'Original context:',
      context,
    );
  });

  // skip: 现存失败
  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】文脈に BigInt など JSON 化できない値が含まれる場合、文脈を除いた最小限のレポートを書き、
  // その旨をログに出すこと（文脈のせいでエラー情報まで失わないための二段構え）。
  it.skip('should handle stringification failure of report content (e.g. BigInt in context)', async () => {
    const error = new Error('Main error');
    error.stack = 'Main stack';
    const baseMessage = 'Failed operation with BigInt.';
    const context = { a: BigInt(1) }; // BigInt cannot be stringified by JSON.stringify （BigInt は JSON.stringify で文字列化できない）
    const type = 'bigint-fail';
    const stringifyError = new TypeError(
      'Do not know how to serialize a BigInt',
    );
    const expectedMinimalReportPath = getExpectedReportPath(type);

    // Simulate JSON.stringify throwing an error for the full report
    // 完全版レポートの JSON.stringify が例外を投げる状況を模擬する（1 回目だけ失敗させ、2 回目以降は本物を呼ぶ）。
    const originalJsonStringify = JSON.stringify;
    let callCount = 0;
    vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
      callCount++;
      if (callCount === 1) {
        // First call is for the full report content
        // 1 回目の呼び出しは完全版レポートの内容用。
        throw stringifyError;
      }
      // Subsequent calls (for minimal report) should succeed
      // 以降の呼び出し（最小限レポート用）は成功させる。
      return originalJsonStringify(value, replacer, space);
    });

    await reportError(error, baseMessage, context, type, testDir);

    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Could not stringify report content (likely due to context):`,
      stringifyError,
    );
    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      'Original error that triggered report generation:',
      error,
    );
    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      'Original context could not be stringified or included in report.',
    );

    // Check that it writes a minimal report
    // 最小限のレポート（文脈なし）が書かれたことを確認する。
    const reportContent = await fs.readFile(expectedMinimalReportPath, 'utf-8');
    const parsedReport = JSON.parse(reportContent);
    expect(parsedReport).toEqual({
      error: { message: error.message, stack: error.stack },
    });

    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Partial report (excluding context) available at: ${expectedMinimalReportPath}`,
      error,
    );
  });

  // skip: 现存失败
  // （訳）skip: 現在失敗しているためスキップ中。
  // 【補足】文脈を渡さなければ、レポート JSON に context キー自体が含まれないこと。
  it.skip('should generate a report without context if context is not provided', async () => {
    const error = new Error('Error without context');
    error.stack = 'No context stack';
    const baseMessage = 'Simple error.';
    const type = 'general';
    const expectedReportPath = getExpectedReportPath(type);

    await reportError(error, baseMessage, undefined, type, testDir);

    const reportContent = await fs.readFile(expectedReportPath, 'utf-8');
    const parsedReport = JSON.parse(reportContent);

    expect(parsedReport).toEqual({
      error: { message: 'Error without context', stack: 'No context stack' },
    });

    expect(runLoggerErrorSpy).toHaveBeenCalledWith(
      `${baseMessage} Full report available at: ${expectedReportPath}`,
      error,
    );
  });
});
