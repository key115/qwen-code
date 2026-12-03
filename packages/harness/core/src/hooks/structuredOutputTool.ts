/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * StructuredOutput tool definition for agent hooks.
 *
 * The agent hook calls this tool exactly once to report its verification result:
 *   - `ok: true`  → condition met   → outcome 'success'
 *   - `ok: false` → condition unmet → outcome 'blocking'
 *
 * StructuredOutputDeclarativeTool 在 ToolRegistry 注册，
 * 结构化输出通过完整 Scheduler 流水线执行。
 *
 * 日本語
 * エージェントフック（agent hook）用の StructuredOutput ツール定義。
 *
 * エージェントフックは検証結果を報告するために、このツールをちょうど 1 回呼ぶ:
 *   - `ok: true`  → 条件を満たした   → 結果 'success'
 *   - `ok: false` → 条件を満たさない → 結果 'blocking'（元の操作をブロックする）
 *
 * （中国語部分の訳）StructuredOutputDeclarativeTool は ToolRegistry に登録され、
 * 構造化出力は通常のツールと同じく Scheduler の全パイプラインを通って実行される。
 *
 * 【補足】このファイルの役割:
 * 「エージェントフック」とは、フック発火時に小さな LLM エージェントを起動して
 * 「この操作は条件を満たすか？」を判断させる仕組み。LLM の自由文回答はパースしにくいので、
 * 最後に必ずこのツールを呼ばせ、引数 { ok, reason } として結果を受け取る（Tool Calling を
 * 構造化出力の受け口として使うテクニック）。
 * 主な呼び出し元: hooks/hookRunner.ts のエージェントフック実行処理が
 * StructuredOutputResultHolder を作り、StructuredOutputDeclarativeTool をスコープ付き
 * ToolRegistry に注入してサブエージェントを回し、終了後にホルダーから結果を読む。
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import type { ToolResult } from '../tools/tools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
} from '../tools/tools.js';

import { STRUCTURED_OUTPUT_TOOL_NAME } from '../tools/tool-names.js';

/** Tool name used for structured output from agent hooks （エージェントフックの構造化出力に使うツール名） */
export { STRUCTURED_OUTPUT_TOOL_NAME };

/**
 * JSON Schema for agent hook structured output: { ok: boolean, reason?: string }
 *
 * 日本語
 * エージェントフックの構造化出力の JSON Schema: { ok: boolean, reason?: string }
 * 【補足】これがツールの引数スキーマとして LLM に渡される。additionalProperties: false で
 * 余計なキーを禁止している。末尾の `as const` はリテラル型を保持させる TS の指定で、
 * 'object' などが単なる string ではなく正確な値の型として扱われる。
 */
export const HOOK_RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    ok: {
      type: 'boolean',
      description: 'Whether the condition was met',
    },
    reason: {
      type: 'string',
      description: 'Reason, if the condition was not met',
    },
  },
  required: ['ok'],
  additionalProperties: false,
} as const;

const STRUCTURED_OUTPUT_DESCRIPTION =
  'Return structured output in the requested format. ' +
  'You MUST call this tool exactly once at the end to provide your verification result.';

/** Parsed result type （パース済みの結果の型。ok=条件を満たしたか、reason=満たさなかった理由） */
export interface HookAgentResult {
  ok: boolean;
  reason?: string;
}

// ---------------------------------------------------------------------------
// DeclarativeTool implementation — registrable in ToolRegistry
// DeclarativeTool としての実装 — ToolRegistry に登録できる
// ---------------------------------------------------------------------------

/**
 * Shared mutable holder for the StructuredOutput result.
 * Created per-hook-execution; the DeclarativeTool writes, the caller reads.
 *
 * 日本語
 * StructuredOutput の結果を受け渡すための、共有される可変の入れ物。
 * フック実行ごとに 1 つ作られ、DeclarativeTool が書き込み、呼び出し元が読む。
 * 【補足】ツールの実行結果（ToolResult）は LLM に返すためのもので、呼び出し元が直接受け取れない。
 * そこでツールのインスタンスとホルダーを共有し、副作用で値を渡している。null のままなら
 * 「LLM がツールを呼ばなかった」と判定できる。
 */
export class StructuredOutputResultHolder {
  result: HookAgentResult | null = null;
}

/**
 * ToolInvocation that captures the hook agent's structured result into the
 * shared ResultHolder, then returns a success ToolResult.
 *
 * 日本語
 * フックエージェントの構造化結果を共有 ResultHolder に記録し、成功の ToolResult を返す
 * ToolInvocation（1 回分のツール呼び出しを表すオブジェクト）。
 */
class StructuredOutputInvocation extends BaseToolInvocation<
  HookAgentResult,
  ToolResult
> {
  private readonly resultHolder: StructuredOutputResultHolder;

  constructor(
    params: HookAgentResult,
    resultHolder: StructuredOutputResultHolder,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
    this.resultHolder = resultHolder;
  }

  getDescription(): string {
    return 'Record structured hook output';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    this.resultHolder.result = this.params;
    return {
      llmContent: 'Structured output recorded successfully.',
      returnDisplay: 'Structured output recorded.',
    };
  }
}

/**
 * A real DeclarativeTool for StructuredOutput, registrable in ToolRegistry.
 * Goes through the full Scheduler pipeline (hooks, policy, execution).
 *
 * 日本語
 * ToolRegistry に登録できる、StructuredOutput 用の本物の DeclarativeTool。
 * Scheduler の全パイプライン（フック、ポリシー判定、実行）を通る。
 * 【補足】exposureHints に MODEL_ONLY_HINTS（modelOnly: true）を返すことで、
 * このツールはモデルにだけ宣言され、CodeMode のスクリプトからは呼べないようにしている。
 */
export class StructuredOutputDeclarativeTool extends BaseDeclarativeTool<
  HookAgentResult,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  private readonly resultHolder: StructuredOutputResultHolder;

  constructor(resultHolder: StructuredOutputResultHolder) {
    super(
      STRUCTURED_OUTPUT_TOOL_NAME,
      'StructuredOutput',
      STRUCTURED_OUTPUT_DESCRIPTION,
      Kind.Other,
      HOOK_RESPONSE_JSON_SCHEMA,
      false, // isOutputMarkdown （出力を Markdown として表示しない）
      false, // canUpdateOutput （実行中の途中経過を出さない）
    );
    this.resultHolder = resultHolder;
  }

  protected createInvocation(
    params: HookAgentResult,
    toolName?: string,
    toolDisplayName?: string,
  ): StructuredOutputInvocation {
    return new StructuredOutputInvocation(
      params,
      this.resultHolder,
      toolName,
      toolDisplayName,
    );
  }
}
