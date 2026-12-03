/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SimpleInvocation — lightweight ToolInvocation for stateless tools.
 *
 * Wraps plain callback functions into the ToolInvocation protocol, eliminating
 * boilerplate invocation classes for tools with zero per-call state (Glob, Grep,
 * WebSearch, etc.). For tools with load-bearing state (Shell, Edit), use
 * BaseToolInvocation subclasses instead.
 *
 * 日本語
 * SimpleInvocation — 状態を持たない（stateless）ツール向けの軽量な ToolInvocation 実装。
 *
 * ただのコールバック関数群を ToolInvocation のプロトコルに包み込むことで、呼び出しごとの
 * 状態を一切持たないツール（Glob、Grep、WebSearch など）のために、毎回 Invocation クラスを
 * 書く定型コード（boilerplate）を不要にする。呼び出し中に重要な状態を持つツール
 * （Shell、Edit など）は、代わりに BaseToolInvocation のサブクラスを使うこと。
 */

// 【補足】このファイルの役割:
// - ツールは「Tool（宣言: 名前・スキーマ）」と「Invocation（1 回の呼び出し: 引数を保持して実行）」の
//   2 層で表現される。Invocation を毎回クラスで書くのは冗長なので、関数を渡すだけで済むようにする。
// - 主な利用元: ./define-tool.ts（defineTool() ヘルパーが内部でこのクラスを生成する）、
//   型は ./tool-types.ts の ToolUseContext を使う。
// - Java で言えば「ラムダを受け取る final なアダプタークラス」に相当する。

import {
  BaseToolInvocation,
  type ExecuteOptions,
  type ToolLiveOutput,
  type ToolLocation,
  type ToolResult,
} from './tools.js';
import type { ToolUseContext } from './tool-types.js';

// 【補足】実行本体の関数型。引数（params）と実行コンテキスト（中断シグナル・途中出力コールバック等）を
// 受け取り、ツール結果を Promise で返す。`TParams extends object` は Java の
// `<TParams extends Object>` のような型パラメータの上限指定。
export type SimpleExecuteFn<
  TParams extends object,
  TResult extends ToolResult,
> = (params: TParams, ctx: ToolUseContext) => Promise<TResult>;

// 【補足】SimpleInvocation に渡す設定。必須は execute のみで、他は省略時に既定動作になる
// （`?:` は省略可能プロパティ）。getDescription は確認ダイアログや UI 表示用の説明文、
// toolLocations は操作対象のファイルパス（IDE 連携などで使う）を返す。
export interface SimpleInvocationConfig<
  TParams extends object,
  TResult extends ToolResult,
> {
  execute: SimpleExecuteFn<TParams, TResult>;
  getDescription?: (params: TParams) => string;
  getDisplayTitle?: (params: TParams) => string;
  getExplanation?: (params: TParams) => string;
  toolLocations?: (params: TParams) => ToolLocation[];
}

/**
 * Adapts a set of callbacks into the ToolInvocation protocol.
 * Not meant to be subclassed — it's a final wrapper.
 *
 * 日本語
 * コールバックの集合を ToolInvocation プロトコルに適合させるアダプター。
 * サブクラス化は想定していない（final なラッパーとして扱う）。
 * 【補足】TypeScript には Java の `final class` に当たる修飾子がないため、コメントで意図を示している。
 */
export class SimpleInvocation<
  TParams extends object,
  TResult extends ToolResult,
> extends BaseToolInvocation<TParams, TResult> {
  private readonly config: SimpleInvocationConfig<TParams, TResult>;

  constructor(
    params: TParams,
    config: SimpleInvocationConfig<TParams, TResult>,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
    this.config = config;
  }

  // 【補足】説明文。コールバックが無ければ「<表示名> execution」を既定値として返す。
  getDescription(): string {
    return this.config.getDescription
      ? this.config.getDescription(this.params)
      : `${this._toolDisplayName || this._toolName || 'Tool'} execution`;
  }

  override getDisplayTitle(): string {
    return this.config.getDisplayTitle
      ? this.config.getDisplayTitle(this.params)
      : this.getDescription();
  }

  override getExplanation(): string {
    return this.config.getExplanation
      ? this.config.getExplanation(this.params)
      : '';
  }

  override toolLocations(): ToolLocation[] {
    return this.config.toolLocations
      ? this.config.toolLocations(this.params)
      : [];
  }

  // 【補足】旧来の実行入口。個別の引数（中断シグナル・途中出力コールバック・オプション）を
  // ToolUseContext にまとめ直してからコールバックを呼ぶ。この経路では callId などの
  // 追加情報は ctx に含まれない（下の executeWithContext が推奨経路）。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: ExecuteOptions,
  ): Promise<TResult> {
    const ctx: ToolUseContext = { signal, updateOutput, options };
    return this.config.execute(this.params, ctx);
  }

  /**
   * Override executeWithContext to pass the full upstream ctx directly to the
   * callback, preserving all fields (callId, toolCallScopeId, config, etc.)
   * without the lossy decompose-then-recompose round-trip through execute().
   *
   * 日本語
   * executeWithContext をオーバーライドし、上流から渡された ctx 全体をそのままコールバックへ渡す。
   * これにより callId・toolCallScopeId・config などの全フィールドが保たれる。execute() を経由すると
   * 「いったん分解してから組み立て直す」過程で情報が欠落してしまうため、それを避けている。
   */
  override executeWithContext(ctx: ToolUseContext): Promise<TResult> {
    return this.config.execute(this.params, ctx);
  }
}
