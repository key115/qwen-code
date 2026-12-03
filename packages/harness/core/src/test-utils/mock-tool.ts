/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolLiveOutput,
  type ToolResult,
  type ExecuteOptions,
} from '../tools/tools.js';
// 【補足】このファイルの役割: テスト用の汎用モックツール MockTool を提供する。
// 本物のツールと同じ BaseDeclarativeTool（宣言 = ツール定義）と BaseToolInvocation（1 回分の呼び出し）
// の 2 層構造を守りつつ、execute の中身だけをテストから自由に差し替えられる。
// ツールスケジューラー（CoreToolScheduler）やエージェントループのテストで、実際のファイル操作などを
// 行わずに「ツールが呼ばれた／結果を返した」流れを検証するのに使う。index.ts から再公開されている。

// 【補足】MockTool のコンストラクタ引数。name 以外はすべて省略可能で、省略時は name などから既定値を作る。
interface MockToolOptions {
  name: string;
  displayName?: string;
  description?: string;
  canUpdateOutput?: boolean;
  isOutputMarkdown?: boolean;
  execute?: (
    params: { [key: string]: unknown },
    signal?: AbortSignal,
    updateOutput?: (output: string) => void,
    options?: ExecuteOptions,
  ) => Promise<ToolResult>;
  params?: object;
}

// 【補足】1 回分のツール呼び出し。execute は親の MockTool.execute に委譲するだけ。
// `private readonly tool: MockTool` はコンストラクタ引数に修飾子を付けると同名フィールドが自動で作られる
// TypeScript の「パラメータプロパティ」構文（Java ならフィールド宣言 + this.tool = tool を書く部分）。
class MockToolInvocation extends BaseToolInvocation<
  { [key: string]: unknown },
  ToolResult
> {
  constructor(
    private readonly tool: MockTool,
    params: { [key: string]: unknown },
  ) {
    super(params, tool.name, tool.displayName);
  }

  execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<ToolResult> {
    // 【補足】updateOutput は本来 ToolLiveOutput を受け取るが、テストでは文字列だけ扱えば十分なので型をキャストして渡す。
    return this.tool.execute(
      this.params,
      signal,
      updateOutput as ((output: string) => void) | undefined,
      options,
    );
  }

  getDescription(): string {
    return `A mock tool invocation for ${this.tool.name}`;
  }
}

/**
 * A highly configurable mock tool for testing purposes.
 *
 * 日本語
 * テスト用の、細かく設定できるモックツール。
 * 【補足】execute を渡さなければ「Tool <name> executed successfully.」を返す成功応答になる。
 * execute を vi.fn() にすれば、呼び出し回数や引数をテストで検証できる。
 * Kind.Other は「読み取り/編集/実行などのどれにも属さない」ツール種別で、権限判定上も特別扱いされない。
 */
export class MockTool extends BaseDeclarativeTool<
  { [key: string]: unknown },
  ToolResult
> {
  readonly execute: (
    params: { [key: string]: unknown },
    signal?: AbortSignal,
    updateOutput?: (output: string) => void,
    options?: ExecuteOptions,
  ) => Promise<ToolResult>;

  constructor(options: MockToolOptions) {
    super(
      options.name,
      options.displayName ?? options.name,
      options.description ?? options.name,
      Kind.Other,
      options.params,
      options.isOutputMarkdown ?? false,
      options.canUpdateOutput ?? false,
    );

    if (options.execute) {
      this.execute = options.execute;
    } else {
      this.execute = () =>
        Promise.resolve({
          llmContent: `Tool ${this.name} executed successfully.`,
          returnDisplay: `Tool ${this.name} executed successfully.`,
        });
    }
  }

  protected createInvocation(
    params: { [key: string]: unknown },
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<{ [key: string]: unknown }, ToolResult> {
    return new MockToolInvocation(this, params);
  }
}
