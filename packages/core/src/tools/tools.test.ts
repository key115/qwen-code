/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tools.ts の基盤部品の単体テスト。対象は次の 3 つ。
//   1. DeclarativeTool.validateBuildAndExecute(): ツールの「引数検証 → 実行オブジェクト生成（build）→ 実行（execute）」
//      を一括で行い、途中で例外が出たら例外を投げずに ToolResult（error 付き）へ変換するラッパー
//   2. hasCycleInSchema(): ツール引数の JSON Schema に $ref の循環参照があるかを判定する。
//      packages/core/src/core/llm-chat.ts がツール宣言を LLM に送る前の検査に使う
//   3. isTerminalImageDisplay(): ツール結果の表示データが「端末に画像を表示する」形式かを判定する型ガード
// ツールは「宣言（DeclarativeTool: 名前・説明・スキーマを持つ）」と「1 回分の呼び出し（ToolInvocation）」に
// 分かれた設計で、build() が引数を受け取って ToolInvocation を作り、その execute() が実際の処理を行う。
import { describe, it, expect, vi } from 'vitest';
import type { ToolInvocation, ToolResult } from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  DeclarativeTool,
  hasCycleInSchema,
  isTerminalImageDisplay,
  Kind,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】テスト用の最小の ToolInvocation 実装。execute() の中身はコンストラクタで渡す関数に委ね、
// 成功・失敗をテストごとに差し替えられるようにしている。
// `readonly params` / `private readonly executeFn` はコンストラクタ引数に修飾子を付けると
// 同名フィールドの宣言と代入を自動で行う TypeScript の構文（パラメータプロパティ）。
class TestToolInvocation implements ToolInvocation<object, ToolResult> {
  constructor(
    readonly params: object,
    private readonly executeFn: () => Promise<ToolResult>,
  ) {}

  getDescription(): string {
    return 'A test invocation';
  }

  toolLocations() {
    return [];
  }

  getDefaultPermission(): Promise<PermissionDecision> {
    return Promise.resolve('allow');
  }

  getConfirmationDetails(): Promise<never> {
    throw new Error('Not implemented');
  }

  execute(): Promise<ToolResult> {
    return this.executeFn();
  }
}

// 【補足】テスト用の DeclarativeTool。build() の挙動を外から渡せるので、
// 「build が例外を投げる」「build は成功し execute が失敗する」などの状況を作れる。
class TestTool extends DeclarativeTool<object, ToolResult> {
  private readonly buildFn: (params: object) => TestToolInvocation;

  constructor(buildFn: (params: object) => TestToolInvocation) {
    super('test-tool', 'Test Tool', 'A tool for testing', Kind.Other, {});
    this.buildFn = buildFn;
  }

  build(params: object): ToolInvocation<object, ToolResult> {
    return this.buildFn(params);
  }
}

describe('DeclarativeTool', () => {
  describe('validateBuildAndExecute', () => {
    const abortSignal = new AbortController().signal;

    // 【補足】build() が例外を投げた（= 引数が不正）場合、例外は外に漏れず INVALID_TOOL_PARAMS の
    // エラー結果になることを確認する。llmContent は LLM 向けの文、returnDisplay は UI 表示用の文。
    it('should return INVALID_TOOL_PARAMS error if build fails', async () => {
      const buildError = new Error('Invalid build parameters');
      const buildFn = vi.fn().mockImplementation(() => {
        throw buildError;
      });
      const tool = new TestTool(buildFn);
      const params = { foo: 'bar' };

      const result = await tool.validateBuildAndExecute(params, abortSignal);

      expect(buildFn).toHaveBeenCalledWith(params);
      expect(result).toEqual({
        llmContent: `Error: Invalid parameters provided. Reason: ${buildError.message}`,
        returnDisplay: buildError.message,
        error: {
          message: buildError.message,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
      });
    });

    // 【補足】execute() が reject（非同期の例外）した場合は EXECUTION_FAILED のエラー結果に変換されることを確認する。
    // ツールの失敗でエージェントのループ全体が落ちず、LLM に失敗理由を返して次の手を考えさせるため。
    it('should return EXECUTION_FAILED error if execute fails', async () => {
      const executeError = new Error('Execution failed');
      const executeFn = vi.fn().mockRejectedValue(executeError);
      const invocation = new TestToolInvocation({}, executeFn);
      const buildFn = vi.fn().mockReturnValue(invocation);
      const tool = new TestTool(buildFn);
      const params = { foo: 'bar' };

      const result = await tool.validateBuildAndExecute(params, abortSignal);

      expect(buildFn).toHaveBeenCalledWith(params);
      expect(executeFn).toHaveBeenCalled();
      expect(result).toEqual({
        llmContent: `Error: Tool call execution failed. Reason: ${executeError.message}`,
        returnDisplay: executeError.message,
        error: {
          message: executeError.message,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      });
    });

    // 【補足】正常時は execute() の結果がそのまま返ることを確認する。
    it('should return the result of execute on success', async () => {
      const successResult: ToolResult = {
        llmContent: 'Success!',
        returnDisplay: 'Success!',
      };
      const executeFn = vi.fn().mockResolvedValue(successResult);
      const invocation = new TestToolInvocation({}, executeFn);
      const buildFn = vi.fn().mockReturnValue(invocation);
      const tool = new TestTool(buildFn);
      const params = { foo: 'bar' };

      const result = await tool.validateBuildAndExecute(params, abortSignal);

      expect(buildFn).toHaveBeenCalledWith(params);
      expect(executeFn).toHaveBeenCalled();
      expect(result).toEqual(successResult);
    });
  });
});

// 【補足】$ref（スキーマ内の別の場所への参照）を辿って自分自身に戻ってくる経路があれば循環とみなす。
// 循環したスキーマはプロバイダーへの送信や展開処理で無限ループ・エラーの原因になるため、事前に検出する。
describe('hasCycleInSchema', () => {
  it('should detect a simple direct cycle', () => {
    const schema = {
      properties: {
        data: {
          $ref: '#/properties/data',
        },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(true);
  });

  it('should detect a cycle from object properties referencing parent properties', () => {
    const schema = {
      type: 'object',
      properties: {
        data: {
          type: 'object',
          properties: {
            child: { $ref: '#/properties/data' },
          },
        },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(true);
  });

  it('should detect a cycle from array items referencing parent properties', () => {
    const schema = {
      type: 'object',
      properties: {
        data: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              child: { $ref: '#/properties/data/items' },
            },
          },
        },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(true);
  });

  it('should detect a cycle between sibling properties', () => {
    const schema = {
      type: 'object',
      properties: {
        a: {
          type: 'object',
          properties: {
            child: { $ref: '#/properties/b' },
          },
        },
        b: {
          type: 'object',
          properties: {
            child: { $ref: '#/properties/a' },
          },
        },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(true);
  });

  // 【補足】ここから下は循環が無いケース: 同じ定義を複数箇所から参照する・参照が入れ子になるだけでは循環ではない。
  it('should not detect a cycle in a valid schema', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string' },
        address: { $ref: '#/definitions/address' },
      },
      definitions: {
        address: {
          type: 'object',
          properties: {
            street: { type: 'string' },
            city: { type: 'string' },
          },
        },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(false);
  });

  it('should handle non-cyclic sibling refs', () => {
    const schema = {
      properties: {
        a: { $ref: '#/definitions/stringDef' },
        b: { $ref: '#/definitions/stringDef' },
      },
      definitions: {
        stringDef: { type: 'string' },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(false);
  });

  it('should handle nested but not cyclic refs', () => {
    const schema = {
      properties: {
        a: { $ref: '#/definitions/defA' },
      },
      definitions: {
        defA: { properties: { b: { $ref: '#/definitions/defB' } } },
        defB: { type: 'string' },
      },
    };
    expect(hasCycleInSchema(schema)).toBe(false);
  });

  it('should return false for an empty schema', () => {
    expect(hasCycleInSchema({})).toBe(false);
  });
});

// 【補足】isTerminalImageDisplay は unknown な値を受け取って「type が 'terminal_image'、filePath が文字列、
// mimeType が 'image/png'」の場合だけ true を返す型ガード（戻り値型が `x is T` の関数。
// true のとき TypeScript がその値の型を絞り込む。Java の instanceof + キャストを 1 つにしたようなもの）。
describe('isTerminalImageDisplay', () => {
  it('accepts a well-formed terminal image display', () => {
    expect(
      isTerminalImageDisplay({
        type: 'terminal_image',
        filePath: '/workspace/chart.png',
        mimeType: 'image/png',
      }),
    ).toBe(true);
  });

  // 【補足】null・文字列・空オブジェクト・type 違い・filePath が数値・mimeType 欠落・PNG 以外の画像を
  // すべて拒否することを確認する。外部（ツール結果）から来るデータなので形を厳密に検査する。
  it('rejects null, wrong type, non-string filePath, and wrong mimeType', () => {
    expect(isTerminalImageDisplay(null)).toBe(false);
    expect(isTerminalImageDisplay(undefined)).toBe(false);
    expect(isTerminalImageDisplay('terminal_image')).toBe(false);
    expect(isTerminalImageDisplay({})).toBe(false);
    expect(
      isTerminalImageDisplay({
        type: 'something_else',
        filePath: '/workspace/chart.png',
        mimeType: 'image/png',
      }),
    ).toBe(false);
    expect(
      isTerminalImageDisplay({
        type: 'terminal_image',
        filePath: 123,
        mimeType: 'image/png',
      }),
    ).toBe(false);
    expect(
      isTerminalImageDisplay({
        type: 'terminal_image',
        filePath: '/workspace/chart.png',
      }),
    ).toBe(false);
    expect(
      isTerminalImageDisplay({
        type: 'terminal_image',
        filePath: '/workspace/chart.png',
        mimeType: 'image/jpeg',
      }),
    ).toBe(false);
  });
});
