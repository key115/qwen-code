/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { reportError } from './errorReporting.js';
import { userText } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: errorReporting.ts の reportError の単体テスト。reportError は
// API 呼び出し失敗などのエラーを、型・メッセージ・スタック・文脈（context）付きのレポートとして
// デバッグログへ出力する（例: packages/core/src/agents/runtime/agent-core.ts から呼ばれる）。
// 特に重要なのは「プロンプト本文や API キーなどの生の context をログに残さず、要約
// （contextSummary: 種類・件数・キー名など）だけを記録する」というプライバシー/セキュリティ上の挙動。
// ログ出力先の debugLogger はモックに差し替え、呼ばれた引数を検査している。

// 【補足】vi.hoisted() で作った値は、ファイル先頭へ巻き上げ（hoist）される vi.mock() のファクトリ内から
// 参照できる。通常の const だと vi.mock 実行時点ではまだ初期化されていないため、この書き方が必要。
const debugLoggerSpy = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

// Mock the debugLogger
// （debugLogger をモック化する。createDebugLogger が返すロガーの各メソッドを上のスパイに差し替える。）
vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => ({
    error: debugLoggerSpy.error,
    warn: debugLoggerSpy.warn,
    info: debugLoggerSpy.info,
    debug: debugLoggerSpy.debug,
  }),
}));

describe('reportError', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】通常の Error を渡しても reportError 自体は例外を投げず、
  // 「基本メッセージ [種別]」とレポート文字列の 2 引数で debugLogger.error に記録することを確認する。
  // エラー報告処理がさらに例外を起こすと、本来のエラー処理を壊してしまうため。
  it('should not throw when called with a standard error', async () => {
    const error = new Error('Test error');
    error.stack = 'Test stack';
    const baseMessage = 'An error occurred.';
    const context = { data: 'test context' };
    const type = 'test-type';

    await expect(
      reportError(error, baseMessage, context, type),
    ).resolves.not.toThrow();
    expect(debugLoggerSpy.error).toHaveBeenCalled();
    expect(debugLoggerSpy.error).toHaveBeenCalledWith(
      `${baseMessage} [${type}]`,
      expect.any(String),
    );
  });

  // 【補足】context が会話配列の場合、プロンプト本文（'secret prompt'）はログに出さず、
  // "kind": "array" と件数 "itemCount" だけの要約になることを確認する。
  // mock.calls[0]?.[1] は「1 回目の呼び出しの第 2 引数」（レポート本文）を取り出している。
  it('summarizes context instead of logging raw prompt contents', async () => {
    const error = new Error('API failed');
    const baseMessage = 'Error generating text content via API.';
    const context = [
      userText('secret prompt that should not be in debug logs'),
    ];

    await reportError(error, baseMessage, context, 'generateText-api');

    const report = String(debugLoggerSpy.error.mock.calls[0]?.[1]);
    expect(report).not.toContain('secret prompt');
    expect(report).not.toContain('"context"');
    expect(report).toContain('"contextSummary"');
    expect(report).toContain('"kind": "array"');
    expect(report).toContain('"itemCount": 1');
  });

  // 【補足】context がオブジェクトの場合、キー名（requestContents / requestConfig）だけを記録し、
  // 値（プロンプトや API キー）は出さないことを確認する。認証情報の漏洩防止のための検証。
  it('summarizes object context without logging raw request contents', async () => {
    const error = new Error('API failed');
    const baseMessage = 'Error generating text content via API.';
    const context = {
      requestContents: [userText('secret object prompt')],
      requestConfig: { apiKey: 'secret-api-key' },
    };

    await reportError(error, baseMessage, context, 'generateText-api');

    const report = String(debugLoggerSpy.error.mock.calls[0]?.[1]);
    expect(report).not.toContain('secret object prompt');
    expect(report).not.toContain('secret-api-key');
    expect(report).not.toContain('"context"');
    expect(report).toContain('"contextSummary"');
    expect(report).toContain('"kind": "object"');
    expect(report).toContain('"requestContents"');
    expect(report).toContain('"requestConfig"');
  });

  // 【補足】呼び出し側がすでに安全な要約を作っている場合（contextAlreadySummarized: true）は、
  // 二重に要約せず（キー名だけの "keys" に潰さず）その内容をそのままログに残すことを確認する。
  it('preserves explicitly summarized context', async () => {
    const error = new Error('API failed');
    const context = {
      history: { rawLength: 12, tail: [] },
      request: { partCount: 1, textPreview: 'safe preview' },
    };

    await reportError(error, 'Error when talking to API', context, 'turn', {
      contextAlreadySummarized: true,
    });

    const report = String(debugLoggerSpy.error.mock.calls[0]?.[1]);
    expect(report).toContain('"rawLength": 12');
    expect(report).toContain('"textPreview": "safe preview"');
    expect(report).not.toContain('"keys"');
  });

  // 【補足】JavaScript では Error 以外（プレーンオブジェクトや文字列）も throw できるため、
  // そうした値を渡されても落ちずに記録できることを次の 2 テストで確認する。
  it('should handle errors that are plain objects with a message property', async () => {
    const error = { message: 'Test plain object error' };
    const baseMessage = 'Another error.';
    const type = 'general';

    await expect(
      reportError(error, baseMessage, undefined, type),
    ).resolves.not.toThrow();
    expect(debugLoggerSpy.error).toHaveBeenCalledWith(
      `${baseMessage} [${type}]`,
      expect.any(String),
    );
  });

  it('should handle string errors', async () => {
    const error = 'Just a string error';
    const baseMessage = 'String error occurred.';
    const type = 'general';

    await expect(
      reportError(error, baseMessage, undefined, type),
    ).resolves.not.toThrow();
    expect(debugLoggerSpy.error).toHaveBeenCalledWith(
      `${baseMessage} [${type}]`,
      expect.any(String),
    );
  });

  // 【補足】JSON.stringify できない値（BigInt）が context に含まれても、生の context を文字列化しようと
  // せず要約するので失敗しないことを確認する。
  it('should not stringify raw context when context contains unsupported values', async () => {
    const error = new Error('Main error');
    error.stack = 'Main stack';
    const baseMessage = 'Failed operation with BigInt.';
    const context = { a: BigInt(1) }; // BigInt cannot be stringified by JSON.stringify （BigInt は JSON.stringify で文字列化できない）

    await expect(
      reportError(error, baseMessage, context, 'bigint-fail'),
    ).resolves.not.toThrow();
    expect(debugLoggerSpy.error).toHaveBeenCalledWith(
      `${baseMessage} [bigint-fail]`,
      expect.stringContaining('"contextSummary"'),
    );
  });

  it('should generate a report without context if context is not provided', async () => {
    const error = new Error('Error without context');
    error.stack = 'No context stack';
    const baseMessage = 'Simple error.';
    const type = 'general';

    await expect(
      reportError(error, baseMessage, undefined, type),
    ).resolves.not.toThrow();
    expect(debugLoggerSpy.error).toHaveBeenCalledWith(
      `${baseMessage} [${type}]`,
      expect.any(String),
    );
  });
});
