/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  DeclarativeTool,
  hasCycleInSchema,
  isGlobResult,
  isGrepResult,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import { ReadFileTool } from './read-file.js';
import { makeFakeConfig } from '../test-utils/config.js';

// 【補足】このファイルの役割: tools.ts（全ツールの基底クラス群と共通ユーティリティ）のユニットテスト。
// 検証対象:
//   - DeclarativeTool / BaseDeclarativeTool: ツール定義の基底クラス。LLM から届いた引数（params）を検証し、
//     ToolInvocation（1 回分の実行オブジェクト）を build() し、execute() する流れ。
//   - パラメータ検証失敗時に返す診断データ（telemetry 用）に、引数の生の値（機密の可能性）が漏れないこと。
//   - isGlobResult / isGrepResult（結果オブジェクトの型ガード）、hasCycleInSchema（JSON Schema の循環参照検出）。
//   - isReadOnly の Kind からの導出、toJSON によるシリアライズ。
// 実際のツール（read-file.ts など）はすべてこれらの基底クラスを継承するため、ここが壊れると全ツールに影響する。

// 【補足】テスト用の最小 ToolInvocation 実装。execute() の中身をコンストラクタで差し替えられるようにし、
// 成功・失敗（reject）を自由に再現できるようにしている。
// `implements ToolInvocation<object, ToolResult>` はジェネリクス付きインターフェースの実装で Java と同じ感覚。
// コンストラクタ引数に `readonly` / `private readonly` を付けると、そのままフィールド宣言にもなる（TS のパラメータプロパティ）。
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

  execute(): Promise<ToolResult> {
    return this.executeFn();
  }
}

// 【補足】テスト用の DeclarativeTool。build() の挙動（成功して Invocation を返す / 例外を投げる）を
// 外から渡す関数 buildFn で決められる。validateBuildAndExecute のエラー分岐を検証するために使う。
class TestTool extends DeclarativeTool<object, ToolResult> {
  private readonly buildFn: (params: object) => TestToolInvocation;

  constructor(buildFn: (params: object) => TestToolInvocation) {
    super(
      'test-tool',
      'Test Tool',
      'A tool for testing',
      Kind.Other,
      {},
      true, // isOutputMarkdown （出力を Markdown として表示するか）
      false, // canUpdateOutput （実行中に出力を逐次更新できるか）
    );
    this.buildFn = buildFn;
  }

  build(params: object): ToolInvocation<object, ToolResult> {
    return this.buildFn(params);
  }
}

// 【補足】テスト用の BaseDeclarativeTool。BaseDeclarativeTool は build() 内で JSON Schema（AJV）による
// 引数検証を行い、通れば createInvocation() を呼ぶ。コンストラクタで任意のスキーマを渡せるようにして、
// 検証ロジックや診断データの内容を確かめる。
class TestBaseDeclarativeTool extends BaseDeclarativeTool<
  Record<string, unknown>,
  ToolResult
> {
  constructor(schema: unknown) {
    super('test-base-tool', 'Test Base Tool', 'A base tool for testing', Kind.Other, schema);
  }

  protected createInvocation(
    params: Record<string, unknown>,
  ): ToolInvocation<Record<string, unknown>, ToolResult> {
    return new TestToolInvocation(params, async () => ({
      llmContent: 'Success!',
      returnDisplay: 'Success!',
    })) as ToolInvocation<Record<string, unknown>, ToolResult>;
  }
}

describe('DeclarativeTool', () => {
  // 【補足】toClassifierInput: ツール引数を「分類器（classifier）」へ渡す形に変換するメソッド。
  // 【推測】権限判定などで引数を分類器に見せる用途。長い入力でも切り詰めず、シリアライズ不能なら代替値を返す。
  describe('toClassifierInput', () => {
    const tool = new TestTool(() => new TestToolInvocation({}, vi.fn()));

    // 【補足】5000 文字超の入力でも切り詰めず、同じオブジェクト参照をそのまま返すこと（toBe は参照比較）。
    it('returns long input whole', () => {
      const input = { content: 'x'.repeat(5000) + 'TAIL' };
      expect(tool.toClassifierInput(input)).toBe(input);
    });

    // 【補足】自分自身を参照する循環オブジェクトは JSON.stringify で例外になるため、
    // 例外を外に漏らさず { _error: 'input not serializable' } を返すことを確認。
    it('returns a placeholder for unserializable input', () => {
      const circular: Record<string, unknown> = {};
      circular['self'] = circular;
      expect(tool.toClassifierInput(circular)).toEqual({
        _error: 'input not serializable',
      });
    });
  });

  // 【補足】validateBuildAndExecute: 「引数検証＋Invocation 生成（build）→ 実行（execute）」を一括で行い、
  // どの段階で失敗しても例外を投げずに ToolResult（error 付き）を返すメソッド。
  // エージェントループ側は例外処理なしで結果を LLM に返せる。
  describe('validateBuildAndExecute', () => {
    // 【補足】中断シグナル（AbortSignal）。ここでは中断しないダミーとして渡すだけ。
    const abortSignal = new AbortController().signal;

    // 【補足】build() が例外を投げたら INVALID_TOOL_PARAMS（引数不正）として扱い、
    // llmContent に理由を含め、telemetry 用の data（どの段階で何の検証に失敗したか）も付くこと。
    // vi.fn().mockImplementation(...) は Mockito の when(...).thenThrow(...) に相当するモック。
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
        data: {
          tool_error_stage: 'parameter_validation',
          tool_error_subtype: 'unknown_build_validation',
          tool_error_details_json: JSON.stringify({
            schema_version: 1,
            validation_source: 'build',
            constraint_category: 'unknown',
            quality: 'fallback',
            validation_phase: 'build',
          }),
        },
      });
    });

    // 【補足】execute() が reject（非同期の例外）したら EXECUTION_FAILED として結果に変換されること。
    // mockRejectedValue は「呼ぶと reject される Promise を返す」モック。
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

    // 【補足】成功時は execute() の結果がそのまま返ること。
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

// 【補足】BaseDeclarativeTool.build() の引数検証（JSON Schema / AJV）まわりを検証する。
describe('BaseDeclarativeTool', () => {
  // 【補足】LLM は配列やオブジェクト引数を JSON 文字列（'["1", "2"]'）で送ってくることがある。
  // スキーマ検証の前にそれをパースし、さらに要素を integer へ型変換（AJV の coerceTypes）して受け入れること。
  // 元の params オブジェクト自体も書き換えられる（2 つ目の expect）点に注意。
  it('should parse container string params before schema validation and invocation creation', () => {
    const tool = new TestBaseDeclarativeTool({
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'integer' } },
      },
      required: ['items'],
    });
    const params = { items: '["1", "2"]' };

    const invocation = tool.build(params);

    expect(invocation.params).toEqual({ items: [1, 2] });
    expect(params).toEqual({ items: [1, 2] });
  });

  // 【補足】'1abc' のような数値として不正な文字列は勝手に変換せず、AJV に検証エラーを出させること。
  it('should leave invalid scalar number strings for AJV to reject', () => {
    const tool = new TestBaseDeclarativeTool({
      type: 'object',
      properties: {
        count: { type: 'number' },
      },
      required: ['count'],
    });

    expect(() => tool.build({ count: '1abc' })).toThrow(
      'params/count must be number',
    );
  });

  // 【補足】検証エラー時に付く診断データ（error.data）の中身を確認する。
  //   1. 型の診断は「変換前の元の形」（ここでは JSON オブジェクト文字列 → actual_shape_bucket: 'string_json_object'）で報告する。
  //   2. 診断データに引数の生の値（rawSecret / 'privateValue'）を含めない。
  // 診断データは telemetry 等へ送られうるため、ユーザーの機密情報が漏れないことを保証するのが目的。
  // `(thrown as Error & { data?: ... })` は交差型（&）へのキャスト。Error に data プロパティを足した型として扱う。
  it('reports schema diagnostics from the original shape before container coercion', () => {
    const tool = new TestBaseDeclarativeTool({
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'number' } },
      },
      required: ['items'],
    });
    const rawSecret = '{"privateValue":1}';

    let thrown: unknown;
    try {
      tool.build({ items: rawSecret });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const diagnosticData = (thrown as Error & {
      data?: Record<string, unknown>;
    }).data;
    expect(diagnosticData).toMatchObject({
      tool_error_stage: 'parameter_validation',
      tool_error_subtype: 'json_schema',
    });
    const details = JSON.parse(
      diagnosticData?.['tool_error_details_json'] as string,
    );
    expect(details).toEqual({
      schema_version: 1,
      validation_source: 'json_schema',
      parameter_path: 'params.items',
      validation_keyword: 'type',
      expected_type: 'array',
      actual_type: 'string',
      actual_shape_bucket: 'string_json_object',
      constraint_category: 'type',
      quality: 'precise',
      validation_phase: 'build',
    });
    expect(JSON.stringify(diagnosticData)).not.toContain(rawSecret);
    expect(JSON.stringify(diagnosticData)).not.toContain('privateValue');
  });

  // 【補足】配列のインデックスを含むパス（params.items[1].count）を 'params.items[].count' に正規化し、
  // 不正値自体は含めないこと。インデックスを落とすのは集計しやすくするため【推測】。
  it('normalizes numeric schema paths without including invalid values', () => {
    const tool = new TestBaseDeclarativeTool({
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { count: { type: 'number' } },
            required: ['count'],
          },
        },
      },
      required: ['items'],
    });
    const rawSecret = 'not-a-number-private';

    let thrown: unknown;
    try {
      tool.build({ items: [{ count: 1 }, { count: rawSecret }] });
    } catch (error) {
      thrown = error;
    }

    const diagnosticData = (thrown as Error & {
      data?: Record<string, unknown>;
    }).data;
    const details = JSON.parse(
      diagnosticData?.['tool_error_details_json'] as string,
    );
    expect(details.parameter_path).toBe('params.items[].count');
    expect(JSON.stringify(diagnosticData)).not.toContain(rawSecret);
  });

  // 【補足】必須プロパティが欠けている場合も、スキーマから期待型（array）を導出して診断に入れ、
  // 実際の型は 'missing' と報告すること。
  it('derives the expected type for a missing required property', () => {
    const tool = new TestBaseDeclarativeTool({
      type: 'object',
      properties: { items: { type: 'array' } },
      required: ['items'],
    });

    let thrown: unknown;
    try {
      tool.build({});
    } catch (error) {
      thrown = error;
    }

    const data = (thrown as Error & { data: Record<string, unknown> }).data;
    expect(JSON.parse(data['tool_error_details_json'] as string)).toMatchObject({
      parameter_path: 'params.items',
      validation_keyword: 'required',
      expected_type: 'array',
      actual_type: 'missing',
      actual_shape_bucket: 'missing',
    });
  });
});

// 【補足】型ガード（戻り値が `x is T` の関数。true なら呼び出し側で x が T 型に絞り込まれる）の判定を確認。
// Glob と Grep の結果はどちらも numFiles / filenames を持つため、取り違えないことが重要。
describe('tool result type guards', () => {
  // 【補足】mode を持たない Glob 結果は Grep 結果と判定されないこと。
  it('does not classify GlobResult as GrepResult', () => {
    const globResult = {
      durationMs: 1,
      numFiles: 1,
      filenames: ['src/a.ts'],
      truncated: false,
    };

    expect(isGlobResult(globResult)).toBe(true);
    expect(isGrepResult(globResult)).toBe(false);
  });

  // 【補足】現行形式（mode 付き）と旧形式（summary + matches）の両方を Grep 結果として認識すること（後方互換）。
  it('classifies current and legacy GrepResult shapes', () => {
    expect(
      isGrepResult({
        mode: 'files_with_matches',
        numFiles: 1,
        filenames: ['src/a.ts'],
      }),
    ).toBe(true);

    expect(
      isGrepResult({
        summary: 'Found 1 match',
        matches: [
          {
            filePath: 'src/a.ts',
            absolutePath: '/workspace/src/a.ts',
            lineNumber: 1,
            line: 'match',
          },
        ],
      }),
    ).toBe(true);
  });
});

// 【補足】hasCycleInSchema: JSON Schema 内の $ref（'#/properties/...' のような JSON Pointer 参照）が
// 循環しているかを判定する。循環スキーマは展開時に無限ループや一部 LLM API の拒否を招くため、
// 事前に検出する必要がある【推測】。前半は循環あり（true）、後半は循環なし（false）のケース。
describe('hasCycleInSchema', () => {
  // 【補足】自分自身を直接参照するケース。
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

  // 【補足】a → b → a のように兄弟プロパティ間で相互参照するケース。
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

  // 【補足】同じ定義を複数箇所から参照しても（ダイヤモンド型）循環ではないと判定すること。
  // 「一度訪れた $ref」ではなく「現在の参照経路上にある $ref」で判定している必要がある。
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

// 【補足】isReadOnly は、ツールが副作用（ファイル書き換え等）を持たないかを示す。
// 読み取り専用ツールは確認なしで実行・並列実行できるなど、権限判定や実行スケジューリングに影響する【推測】。
describe('Tools Read-Only property', () => {
  it('should have isReadOnly true for ReadFileTool', () => {
    const config = makeFakeConfig();
    const tool = new ReadFileTool(config);
    expect(tool.isReadOnly).toBe(true);
  });

  // 【補足】isReadOnly は個別指定ではなく Kind（ツール種別）から導出される: Edit は false、Read / Search は true。
  it('should derive isReadOnly from Kind', () => {
    class MyTool extends DeclarativeTool<object, ToolResult> {
      build(_params: object): ToolInvocation<object, ToolResult> {
        throw new Error('Not implemented');
      }
    }

    const mutator = new MyTool('m', 'M', 'd', Kind.Edit, {});
    expect(mutator.isReadOnly).toBe(false);

    const reader = new MyTool('r', 'R', 'd', Kind.Read, {});
    expect(reader.isReadOnly).toBe(true);

    const searcher = new MyTool('s', 'S', 'd', Kind.Search, {});
    expect(searcher.isReadOnly).toBe(true);
  });
});

// 【補足】toJSON は JSON.stringify 時に自動で呼ばれるメソッド（Java の toString に近いが JSON 用）。
// ツールやその実行オブジェクトをログ等にシリアライズしたとき、config などの巨大・循環しうる内部状態を
// 含めず、必要なメタデータだけを出すことを確認する。
describe('toJSON serialization', () => {
  it('DeclarativeTool.toJSON should return essential metadata', () => {
    class MyTool extends DeclarativeTool<object, ToolResult> {
      build(_params: object): ToolInvocation<object, ToolResult> {
        throw new Error('Not implemented');
      }
    }
    const tool = new MyTool('name', 'display', 'desc', Kind.Read, {
      type: 'object',
    });
    const json = tool.toJSON();

    expect(json).toEqual({
      name: 'name',
      displayName: 'display',
      description: 'desc',
      kind: Kind.Read,
      parameterSchema: { type: 'object' },
    });
    expect(JSON.stringify(tool)).toContain('"name":"name"');
  });

  it('BaseToolInvocation.toJSON should return only params', () => {
    const params = { foo: 'bar' };
    class MyInvocation extends BaseToolInvocation<object, ToolResult> {
      getDescription() {
        return 'desc';
      }
      async execute() {
        return { llmContent: '', returnDisplay: '' };
      }
    }
    const invocation = new MyInvocation(params, 'tool');
    const json = invocation.toJSON();

    expect(json).toEqual({ params });
    expect(JSON.stringify(invocation)).toBe('{"params":{"foo":"bar"}}');
  });
});
