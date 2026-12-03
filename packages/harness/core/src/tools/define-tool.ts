/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Declares a tool from a plain config and returns its constructor.
 * Uses SimpleInvocation under the hood; `execute` returns the tool result.
 *
 * 日本語
 * 素のオブジェクト（設定）からツールを宣言し、そのコンストラクタ（クラス）を返す。
 * 内部では SimpleInvocation を使い、`execute` の戻り値がそのままツール結果になる。
 */

// 【補足】このファイルの役割:
// 通常ツールは BaseDeclarativeTool と BaseToolInvocation の 2 クラスを書く必要があるが、
// 小さなツールではその定型コードが冗長になる。defineDeclarativeTool() は「名前・スキーマ・
// execute 関数」などを 1 つのオブジェクトで受け取り、無名クラスを動的に生成して返す
// ファクトリ関数（Java でいえば匿名サブクラスを返すビルダーに近い）。
// 主な利用箇所: messaging/list-agents-tool.ts、agents/teams/agent-team-tools.ts。
// 生成されたクラスは `new XxxTool(config)` のように通常ツールと同じく ToolRegistry に登録できる。

import type { FunctionDeclaration } from '@google/genai';
import {
  type Kind,
  BaseDeclarativeTool,
  type ToolInvocation,
  type ToolResult,
  type ToolLocation,
} from './tools.js';
import type { InterruptBehavior, ToolUseContext } from './tool-types.js';
import { SimpleInvocation } from './simple-invocation.js';
import type {
  ProgrammaticContract,
  ToolExposureHints,
} from '../codemode/types.js';

/**
 * Configuration for defineDeclarativeTool().
 *
 * 日本語
 * defineDeclarativeTool() に渡す設定。
 * 【補足】省略可能（`?`）な項目は、省略すると BaseDeclarativeTool の既定実装が使われる。
 * ほとんどのコールバックが第 2 引数に deps（コンストラクタで注入した依存、例: Config）を受け取るので、
 * クロージャで外部状態を捕まえなくても依存を参照できる。
 *
 * @typeParam TParams - Validated parameter type
 * @typeParam TResult - Result type (defaults to ToolResult)
 * @typeParam TDeps - Dependencies injected at construction (e.g., Config)
 */
export interface DefineDeclarativeToolConfig<
  TParams extends object,
  TResult extends ToolResult = ToolResult,
  TDeps = unknown,
> {
  name: string;
  displayName: string;
  description: string;
  kind: Kind;
  parameterSchema: unknown;
  programmatic?: ProgrammaticContract;
  exposureHints?: ToolExposureHints;

  isOutputMarkdown?: boolean;
  canUpdateOutput?: boolean;

  isConcurrencySafe?: (input: TParams | undefined, deps: TDeps) => boolean;
  isDestructive?: (input: TParams | undefined, deps: TDeps) => boolean;
  interruptBehavior?: () => InterruptBehavior;
  /** What auto mode's classifier is shown for this call. （auto 権限モードの分類器に、この呼び出しの内容として何を見せるか） */
  toClassifierInput?: (input: TParams, deps: TDeps) => unknown;
  maxResultSizeChars?: number;

  validateParams?: (
    params: TParams,
    deps: TDeps,
    context?: ToolUseContext,
  ) => string | null;
  /** Add tool-specific recovery guidance without weakening schema validation. （スキーマ検証を緩めずに、ツール固有の「どう直せばよいか」の案内をエラーに付け足す） */
  formatParameterValidationError?: (
    message: string,
    params: TParams,
    deps: TDeps,
  ) => string;

  execute: (
    params: TParams,
    ctx: ToolUseContext,
    deps: TDeps,
  ) => Promise<TResult>;
  getDescription?: (params: TParams, deps: TDeps) => string;
  getDisplayTitle?: (params: TParams, deps: TDeps) => string;
  getExplanation?: (params: TParams, deps: TDeps) => string;
  toolLocations?: (params: TParams, deps: TDeps) => ToolLocation[];
  /** Override for model-specific schema resolution. （モデルごとに異なるスキーマを返したいときの上書き用） */
  getSchema?: (modelId: string | undefined, deps: TDeps) => FunctionDeclaration;
}

/**
 * Creates a DeclarativeTool subclass from a plain configuration object.
 * Returns a constructor accepting `(deps: TDeps)`.
 *
 * 日本語
 * 素の設定オブジェクトから DeclarativeTool のサブクラスを作る。
 * 戻り値は `(deps: TDeps)` を受け取るコンストラクタ。
 *
 * 【補足】戻り値型 `new (deps: TDeps) => BaseDeclarativeTool<...>` は「new で呼べる関数型」
 * （コンストラクタ型）。TypeScript ではクラス自体が値なので、関数の中でクラス式を作って返せる。
 * 生成クラスの各メソッドは「config に対応するコールバックがあればそれを呼び、無ければ super の既定実装」
 * という委譲パターンで統一されている。
 */
export function defineDeclarativeTool<
  TParams extends object,
  TResult extends ToolResult = ToolResult,
  TDeps = unknown,
>(
  config: DefineDeclarativeToolConfig<TParams, TResult, TDeps>,
): new (deps: TDeps) => BaseDeclarativeTool<TParams, TResult> {
  const DefinedTool = class extends BaseDeclarativeTool<TParams, TResult> {
    static readonly Name = config.name;

    override get programmatic(): ProgrammaticContract {
      return config.programmatic ?? super.programmatic;
    }

    override get exposureHints(): ToolExposureHints {
      return config.exposureHints ?? super.exposureHints;
    }

    private readonly deps: TDeps;

    constructor(deps: TDeps) {
      super(
        config.name,
        config.displayName,
        config.description,
        config.kind,
        config.parameterSchema,
        // 【補足】Markdown 出力は既定で有効、途中経過更新は既定で無効。
        config.isOutputMarkdown ?? true,
        config.canUpdateOutput ?? false,
      );
      this.deps = deps;
    }

    override isConcurrencySafe(input?: TParams): boolean {
      return config.isConcurrencySafe
        ? config.isConcurrencySafe(input, this.deps)
        : super.isConcurrencySafe(input);
    }

    override isDestructive(input?: TParams): boolean {
      return config.isDestructive
        ? config.isDestructive(input, this.deps)
        : super.isDestructive(input);
    }

    override interruptBehavior(): InterruptBehavior {
      return config.interruptBehavior
        ? config.interruptBehavior()
        : super.interruptBehavior();
    }

    override toClassifierInput(input: TParams): unknown {
      return config.toClassifierInput
        ? config.toClassifierInput(input, this.deps)
        : super.toClassifierInput(input);
    }

    override get maxResultSizeChars(): number {
      return config.maxResultSizeChars ?? super.maxResultSizeChars;
    }

    override getSchema(modelId?: string): FunctionDeclaration {
      return config.getSchema
        ? config.getSchema(modelId, this.deps)
        : super.getSchema(modelId);
    }

    protected override validateToolParamValues(
      params: TParams,
      context?: ToolUseContext,
    ): string | null {
      return config.validateParams
        ? config.validateParams(params, this.deps, context)
        : null;
    }

    // 【補足】基底クラスの検証（JSON Schema 検証 + validateToolParamValues）でエラーが出たときだけ、
    // formatParameterValidationError でメッセージを加工する。検証自体は弱めない。
    override validateToolParams(
      params: TParams,
      context?: ToolUseContext,
    ): string | null {
      const error = super.validateToolParams(params, context);
      return error && config.formatParameterValidationError
        ? config.formatParameterValidationError(error, params, this.deps)
        : error;
    }

    protected createInvocation(
      params: TParams,
      toolName?: string,
      toolDisplayName?: string,
    ): ToolInvocation<TParams, TResult> {
      // 【補足】各コールバックを「deps を束縛した 1 引数関数」に包んで SimpleInvocation に渡す。
      // `!`（非 null アサーション）は、直前の三項演算子で存在確認済みであることを型検査器に伝えるもの。
      const deps = this.deps;
      return new SimpleInvocation<TParams, TResult>(
        params,
        {
          execute: (p, ctx) => config.execute(p, ctx, deps),
          getDescription: config.getDescription
            ? (p) => config.getDescription!(p, deps)
            : undefined,
          getDisplayTitle: config.getDisplayTitle
            ? (p) => config.getDisplayTitle!(p, deps)
            : undefined,
          getExplanation: config.getExplanation
            ? (p) => config.getExplanation!(p, deps)
            : undefined,
          toolLocations: config.toolLocations
            ? (p) => config.toolLocations!(p, deps)
            : undefined,
        },
        toolName,
        toolDisplayName,
      );
    }
  };

  // Meaningful class name for stack traces
  // スタックトレースで意味のあるクラス名が出るようにする
  // 【補足】無名クラス式の name は "DefinedTool" などになり区別がつかないため、
  // 例えば displayName が "ListAgents" なら "ListAgentsTool" に書き換える。
  Object.defineProperty(DefinedTool, 'name', {
    value: `${config.displayName}Tool`,
    writable: false,
  });

  return DefinedTool;
}
