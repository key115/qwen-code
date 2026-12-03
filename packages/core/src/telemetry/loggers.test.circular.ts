/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test to verify circular reference handling in telemetry logging
 *
 * 日本語
 * テレメトリのログ出力で循環参照（circular reference）を正しく扱えるかを検証するテスト。
 */

// 【補足】このファイルの役割: loggers.ts の logToolCall() に、引数（args）が循環参照を含むツール呼び出しを
// 渡しても例外にならないことを確認する回帰テスト。
// ツール引数はログ出力時に JSON 文字列化されるため、JSON.stringify() が「Converting circular structure to JSON」
// で落ちるとツール実行のログ記録全体が失敗する。実際に HttpsProxyAgent のような
// 自己参照を持つオブジェクトが引数に混入したケースがきっかけ【推測】。
// ファイル名が *.test.circular.ts なのは通常の loggers.test.ts とは独立して（モック無しで）実行するため【推測】。

import { describe, it, expect } from 'vitest';
import { logToolCall } from './loggers.js';
import { ToolCallEvent } from './types.js';
import type { Config } from '../config/config.js';
import type { CompletedToolCall } from '../core/coreToolScheduler.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '../core/turn.js';
import { MockTool } from '../test-utils/mock-tool.js';

describe('Circular Reference Handling', () => {
  it('should handle circular references in tool function arguments', () => {
    // Create a mock config
    // モックの Config を作る（logToolCall が参照するメソッドだけを用意し、as unknown as Config で型を合わせる）
    const mockConfig = {
      getTelemetryEnabled: () => true,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session',
      getModel: () => 'test-model',
      getEmbeddingModel: () => 'test-embedding',
      getDebugMode: () => false,
    } as unknown as Config;

    // 【補足】説明は eslint-disable 行より上に置く（特殊コメント直後にはコメントを挟まない）。
    // Create an object with circular references (similar to HttpsProxyAgent)
    // 循環参照を持つオブジェクトを作る（HttpsProxyAgent と似た構造: agent が自分自身を指し、
    // sockets 配下の _httpMessage.agent からも自分自身を参照する）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const circularObject: any = {
      sockets: {},
      agent: null,
    };
    circularObject.agent = circularObject; // Create circular reference （循環参照を作る）
    circularObject.sockets['test-host'] = [
      { _httpMessage: { agent: circularObject } },
    ];

    // Create a mock CompletedToolCall with circular references in function_args
    // function_args（ツール引数）に循環参照を含む、完了済みツール呼び出し（CompletedToolCall）のモックを作る
    const mockRequest: ToolCallRequestInfo = {
      callId: 'test-call-id',
      name: 'ReadFile',
      args: circularObject, // This would cause the original error （修正前はここで元のエラーが発生していた）
      isClientInitiated: false,
      prompt_id: 'test-prompt-id',
    };

    const mockResponse: ToolCallResponseInfo = {
      callId: 'test-call-id',
      responseParts: [{ text: 'test result' }],
      resultDisplay: undefined,
      error: undefined, // undefined means success （undefined は成功を意味する）
      errorType: undefined,
    };

    const tool = new MockTool({ name: 'mock-tool' });
    const mockCompletedToolCall: CompletedToolCall = {
      status: 'success',
      request: mockRequest,
      response: mockResponse,
      tool,
      invocation: tool.build({}),
      durationMs: 100,
    };

    // Create a tool call event with circular references in function_args
    // function_args に循環参照を含むツール呼び出しイベントを生成する
    const event = new ToolCallEvent(mockCompletedToolCall);

    // This should not throw an error
    // ここで例外が投げられないこと
    expect(() => {
      logToolCall(mockConfig, event);
    }).not.toThrow();
  });

  // 【補足】対照群: 循環参照の無い通常オブジェクトでも従来どおり問題なくログ出力できること（修正で通常ケースを壊していないかの確認）。
  it('should handle normal objects without circular references', () => {
    const mockConfig = {
      getTelemetryEnabled: () => true,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session',
      getModel: () => 'test-model',
      getEmbeddingModel: () => 'test-embedding',
      getDebugMode: () => false,
    } as unknown as Config;

    const normalObject = {
      filePath: '/test/path',
      options: { encoding: 'utf8' },
    };

    const mockRequest: ToolCallRequestInfo = {
      callId: 'test-call-id',
      name: 'ReadFile',
      args: normalObject,
      isClientInitiated: false,
      prompt_id: 'test-prompt-id',
    };

    const mockResponse: ToolCallResponseInfo = {
      callId: 'test-call-id',
      responseParts: [{ text: 'test result' }],
      resultDisplay: undefined,
      error: undefined, // undefined means success （undefined は成功を意味する）
      errorType: undefined,
    };

    const tool = new MockTool({ name: 'mock-tool' });
    const mockCompletedToolCall: CompletedToolCall = {
      status: 'success',
      request: mockRequest,
      response: mockResponse,
      tool,
      invocation: tool.build({}),
      durationMs: 100,
    };

    const event = new ToolCallEvent(mockCompletedToolCall);

    expect(() => {
      logToolCall(mockConfig, event);
    }).not.toThrow();
  });
});
