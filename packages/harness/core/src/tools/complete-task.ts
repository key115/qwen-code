/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェントが「タスク完了」を宣言し、最終結果を親（オーケストレーター）へ
// 返すための complete_task ツール。agents/agent-setup.ts でサブエージェントのツール一覧に追加される。
// - outputConfig あり: Zod スキーマで型付けされた構造化出力（outputName という名前の引数）を要求する。
// - outputConfig なし: 自由記述の文字列 result を要求する。
// サブエージェントのループはこのツールが呼ばれた（data.taskCompleted が true）ことで終了を判断する。
// Zod は TypeScript のスキーマ検証ライブラリで、Java の Bean Validation に近い役割を持つ。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  type PayloadResult,
  type ToolResult,
  Kind,
} from './tools.js';
import {
  COMPLETE_TASK_TOOL_NAME,
  COMPLETE_TASK_DISPLAY_NAME,
} from './definitions/base-declarations.js';
import { type OutputConfig } from '../agents/types.js';
import { type z } from 'zod';
import { zodToToolPropertyJsonSchema } from '../utils/zodToolJsonSchema.js';
import { boundedProducerPayload } from './producer-result-bounds.js';

/**
 * Tool for signaling task completion and optionally returning structured output.
 * This tool is specifically designed for use in subagent loops.
 *
 * 日本語
 * タスク完了を通知し、必要に応じて構造化出力を返すためのツール。
 * サブエージェントのループ専用に設計されている。
 * 【補足】ジェネリクス TOutput は出力スキーマ（Zod 型）。`= z.ZodTypeAny` は既定の型引数（Java にはない機能）。
 */
export class CompleteTaskTool<
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> extends BaseDeclarativeTool<Record<string, unknown>, ToolResult> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = COMPLETE_TASK_TOOL_NAME;

  constructor(
    private readonly outputConfig?: OutputConfig<TOutput>,
    private readonly processOutput?: (output: z.infer<TOutput>) => string,
  ) {
    super(
      CompleteTaskTool.Name,
      COMPLETE_TASK_DISPLAY_NAME,
      outputConfig
        ? 'Call this tool to submit your final answer and complete the task. This is the ONLY way to finish.'
        : 'Call this tool to submit your final findings and complete the task. This is the ONLY way to finish.',
      Kind.Other,
      CompleteTaskTool.buildParameterSchema(outputConfig),
    );
  }

  // 【補足】ツールの引数 JSON スキーマを作る。outputConfig があれば Zod スキーマから変換し、
  // なければ必須の文字列プロパティ result を 1 つ持つスキーマを返す。
  private static buildParameterSchema(
    outputConfig?: OutputConfig<z.ZodTypeAny>,
  ): unknown {
    if (outputConfig) {
      return zodToToolPropertyJsonSchema(
        outputConfig.outputName,
        outputConfig.schema,
      );
    }
    return {
      type: 'object',
      properties: {
        result: {
          type: 'string',
          description:
            'Your final results or findings to return to the orchestrator. ' +
            'Ensure this is comprehensive and follows any formatting requested in your instructions.',
        },
      },
      required: ['result'],
    };
  }

  // 【補足】引数の検証。構造化出力は Zod の safeParse（例外を投げずに結果を返す検証）で確認し、
  // 失敗時はエラー内容をモデルへ返して再試行させる。result 方式では空文字も不可。
  protected override validateToolParamValues(
    params: Record<string, unknown>,
  ): string | null {
    if (this.outputConfig) {
      const outputName = this.outputConfig.outputName;
      if (params[outputName] === undefined) {
        return `Missing required argument '${outputName}' for completion.`;
      }

      const validationResult = this.outputConfig.schema.safeParse(
        params[outputName],
      );
      if (!validationResult.success) {
        return `Output validation failed: ${JSON.stringify(validationResult.error.flatten())}`;
      }
    } else {
      const resultArg = params['result'];
      if (
        resultArg === undefined ||
        resultArg === null ||
        (typeof resultArg === 'string' && resultArg.trim() === '')
      ) {
        return 'Missing required "result" argument. You must provide your findings when calling complete_task.';
      }
    }
    return null;
  }

  protected createInvocation(
    params: Record<string, unknown>,
    toolName: string,
    toolDisplayName: string,
  ): CompleteTaskInvocation<TOutput> {
    return new CompleteTaskInvocation(
      params,
      toolName,
      toolDisplayName,
      this.outputConfig,
      this.processOutput,
    );
  }
}

export class CompleteTaskInvocation<
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> extends BaseToolInvocation<Record<string, unknown>, ToolResult> {
  constructor(
    params: Record<string, unknown>,
    toolName: string,
    toolDisplayName: string,
    private readonly outputConfig?: OutputConfig<TOutput>,
    private readonly processOutput?: (output: z.infer<TOutput>) => string,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return 'Completing task and submitting results.';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    let submittedOutput: string | null = null;
    let outputValue: unknown;

    if (this.outputConfig) {
      outputValue = this.params[this.outputConfig.outputName];
      if (this.processOutput) {
        // We validated the params in validateToolParamValues, so safe to cast
        // validateToolParamValues で検証済みなので、この型キャストは安全
        submittedOutput = this.processOutput(outputValue as z.infer<TOutput>);
      } else {
        submittedOutput =
          typeof outputValue === 'string'
            ? outputValue
            : JSON.stringify(outputValue, null, 2);
      }
    } else {
      outputValue = this.params['result'];
      submittedOutput =
        typeof outputValue === 'string'
          ? outputValue
          : JSON.stringify(outputValue, null, 2);
    }

    // 【補足】モデルへは短い完了文だけを返し、提出内容本体は data.submittedOutput（親エージェントへの受け渡し用）と
    // toolUseResult.payload（サイズ上限付き: boundedProducerPayload）に入れる。
    // `satisfies PayloadResult` は「型に適合するか検査するが、推論される型は変えない」TypeScript の構文。
    const returnDisplay = this.outputConfig
      ? 'Output submitted and task completed.'
      : 'Result submitted and task completed.';

    return {
      llmContent: returnDisplay,
      returnDisplay,
      toolUseResult: {
        summary: returnDisplay,
        payload: boundedProducerPayload(submittedOutput),
      } satisfies PayloadResult,
      data: {
        taskCompleted: true,
        submittedOutput,
      },
    };
  }
}
