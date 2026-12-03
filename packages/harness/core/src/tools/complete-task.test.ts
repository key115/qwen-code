/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: complete-task.ts の CompleteTaskTool（complete_task ツール）のテスト。
// complete_task はサブエージェントが「タスク完了」と最終結果を親に提出するためのツールで、
// agents/agent-setup.ts で new CompleteTaskTool(definition.outputConfig, definition.processOutput) として登録される。
// 2 つのモードを検証する:
// - outputConfig なし: 引数は文字列 result のみ。
// - outputConfig あり: zod スキーマから JSON Schema を生成し、構造化された出力（例: my_output オブジェクト）を受け取る。
import { describe, it, expect, beforeEach } from 'vitest';
import { CompleteTaskTool } from './complete-task.js';
import { z } from 'zod';
import { COMPLETE_TASK_TOOL_NAME } from './tool-names.js';

describe('CompleteTaskTool', () => {
  describe('Default Configuration (no outputConfig)', () => {
    let tool: CompleteTaskTool;

    beforeEach(() => {
      tool = new CompleteTaskTool();
    });

    it('should have correct metadata', () => {
      expect(tool.name).toBe(COMPLETE_TASK_TOOL_NAME);
      expect(tool.displayName).toBe('CompleteTask');
    });

    it('should generate correct schema', () => {
      const schema = tool.getSchema();
      const parameters = schema.parametersJsonSchema as Record<string, unknown>;
      const properties = parameters['properties'] as Record<string, unknown>;

      expect(properties).toHaveProperty('result');
      expect(parameters['required']).toContain('result');

      const resultProp = properties['result'] as Record<string, unknown>;
      expect(resultProp['type']).toBe('string');
    });

    it('should validate successfully with result', () => {
      const result = tool.validateToolParams({ result: 'Task done' });
      expect(result).toBeNull();
    });

    it('should fail validation if result is missing', () => {
      const result = tool.validateToolParams({});
      expect(result).toContain("must have required property 'result'");
    });

    // 【補足】JSON Schema 上は空白だけの文字列も「文字列」として通ってしまうため、
    // ツール側で追加チェックし、モデルに「結果を書いて呼び直せ」と伝えるエラーを返すことを確認する。
    it('should fail validation if result is only whitespace', () => {
      const result = tool.validateToolParams({ result: '   ' });
      expect(result).toContain(
        'Missing required "result" argument. You must provide your findings when calling complete_task.',
      );
    });

    // 【補足】build() で引数検証済みの呼び出し（invocation）を作り、execute() に中断シグナル（AbortSignal）を渡して実行する。
    // data は親エージェント側が読む結果、returnDisplay は UI 表示用の文字列。
    it('should execute and return correct data', async () => {
      const invocation = tool.build({ result: 'Success message' });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.data).toEqual({
        taskCompleted: true,
        submittedOutput: 'Success message',
      });
      expect(result.returnDisplay).toBe('Result submitted and task completed.');
    });

    // 【補足】巨大な結果（60,000 文字）を提出した場合:
    // - data.submittedOutput（親に渡す本体）は切り詰めずに全量を保持する。
    // - toolUseResult.payload（トランスクリプト記録や外部送信用の構造化ペイロード）は
    //   'output truncated' 付きで短く切り詰められる。
    // これが無いとセッション記録や SDK への送信が肥大化する。
    it('should bound structured payload while preserving submitted output data', async () => {
      const largeOutput = 'x'.repeat(60_000);
      const invocation = tool.build({ result: largeOutput });
      const result = await invocation.execute(new AbortController().signal);
      const toolUseResult = result.toolUseResult as {
        summary: string;
        payload: string;
      };

      expect(result.data?.['submittedOutput']).toBe(largeOutput);
      expect(toolUseResult.payload.length).toBeLessThan(largeOutput.length);
      expect(toolUseResult.payload).toContain('output truncated');
      expect(toolUseResult.payload).not.toContain('x'.repeat(55_000));
    });
  });

  // 【補足】outputConfig 指定時。zod（実行時バリデーション用のスキーマライブラリ）で出力の型を定義し、
  // それがツールの引数スキーマ（parametersJsonSchema）に変換されることを検証する。
  // CompleteTaskTool<typeof schema> はジェネリクスにスキーマの型を渡し、processOutput の引数型を推論させている。
  describe('Structured Configuration (with outputConfig)', () => {
    const schema = z.object({
      report: z.string(),
      score: z.number(),
    });
    const outputConfig = {
      outputName: 'my_output',
      description: 'The final report',
      schema,
    };
    let tool: CompleteTaskTool<typeof schema>;

    beforeEach(() => {
      tool = new CompleteTaskTool(outputConfig);
    });

    it('should generate schema based on outputConfig', () => {
      const toolSchema = tool.getSchema();

      expect(toolSchema.parametersJsonSchema).toHaveProperty(
        'properties.my_output',
      );
      expect(toolSchema.parametersJsonSchema).toHaveProperty(
        'properties.my_output.type',
        'object',
      );
      expect(toolSchema.parametersJsonSchema).toHaveProperty(
        'properties.my_output.properties.report',
      );
      expect(toolSchema.parametersJsonSchema).toHaveProperty(
        'properties.my_output.properties.score',
      );
      expect(toolSchema.parametersJsonSchema).toHaveProperty(
        'required',
        expect.arrayContaining(['my_output']),
      );
    });

    it('should validate successfully with correct structure', () => {
      const result = tool.validateToolParams({
        my_output: { report: 'All good', score: 100 },
      });
      expect(result).toBeNull();
    });

    it('should fail validation if output is missing', () => {
      const result = tool.validateToolParams({});
      expect(result).toContain("must have required property 'my_output'");
    });

    it('should fail validation if schema mismatch', () => {
      const result = tool.validateToolParams({
        my_output: { report: 'All good', score: 'not a number' },
      });
      expect(result).toContain('must be number');
    });

    // 【補足】processOutput が無い場合、構造化出力はインデント 2 の JSON 文字列に変換されて親に渡る。
    it('should execute and return structured data', async () => {
      const outputValue = { report: 'Final findings', score: 42 };
      const invocation = tool.build({ my_output: outputValue });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.data?.['taskCompleted']).toBe(true);
      expect(result.data?.['submittedOutput']).toBe(
        JSON.stringify(outputValue, null, 2),
      );
    });

    // 【補足】processOutput（出力を文字列に整形する任意の関数）があれば、JSON 化の代わりにその戻り値が使われる。
    // z.infer<typeof schema> は zod スキーマから TypeScript の型を取り出す書き方。
    it('should use processOutput if provided', async () => {
      const processOutput = (val: z.infer<typeof schema>) =>
        `Score was ${val.score}`;
      const toolWithProcess = new CompleteTaskTool(outputConfig, processOutput);

      const outputValue = { report: 'Final findings', score: 42 };
      const invocation = toolWithProcess.build({ my_output: outputValue });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.data?.['submittedOutput']).toBe('Score was 42');
    });
  });
});
