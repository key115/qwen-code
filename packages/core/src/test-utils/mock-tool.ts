/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用の偽ツール（MockTool / MockModifiableTool）を提供する。
// Qwen Code のツール（read_file、shell など）は「DeclarativeTool（ツール定義）→ build(params) で
// ToolInvocation（1 回分の呼び出し）を作る → 権限確認 → execute()」という 2 層構造になっている
// （packages/core/src/tools/tools.ts）。MockTool はこの構造を保ったまま、権限判定・確認ダイアログ・実行結果を
// コンストラクタのオプションで自由に差し替えられるようにしたもの。
// 主な利用元: packages/core/src/core/coreToolScheduler.test.ts（ツール実行スケジューラーのテスト）、
// packages/core/src/telemetry/uiTelemetry.test.ts、packages/core/src/agents/runtime/agent-core.skill-gate.test.ts など。
// test-utils/index.ts から再エクスポートされる。

import type {
  ModifiableDeclarativeTool,
  ModifyContext,
} from '../tools/modifiable-tool.js';
import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from '../tools/tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
} from '../tools/tools.js';

// 【補足】MockTool のコンストラクタ引数。name 以外はすべて省略可能（`?`）で、省略時は MockTool 側の既定値になる。
// - getDefaultPermission: 確認なしで実行してよいか（'allow'）、ユーザー確認が必要か（'ask'）などを返す。既定は 'allow'。
// - getConfirmationDetails: 'ask' のときに UI へ表示する確認内容。既定は呼ばれると例外。
// - execute: 実行時の振る舞い。既定は「成功しました」というテキストを返す。
// - maxOutputChars / truncateKeep: 出力が長すぎるときの切り詰め設定（スケジューラーのテスト用）。
// - shouldDefer / alwaysLoad / searchHint: ToolSearch による遅延読み込み関連の設定。
interface MockToolOptions {
  name: string;
  displayName?: string;
  description?: string;
  kind?: Kind;
  canUpdateOutput?: boolean;
  isOutputMarkdown?: boolean;
  shouldDefer?: boolean;
  alwaysLoad?: boolean;
  searchHint?: string;
  maxOutputChars?: number;
  truncateKeep?: 'head' | 'tail' | 'both';
  getDefaultPermission?: () => Promise<PermissionDecision>;
  requiresUserInteraction?: () => boolean;
  getConfirmationDetails?: (
    signal: AbortSignal,
  ) => Promise<ToolCallConfirmationDetails>;
  execute?: (
    params: { [key: string]: unknown },
    signal?: AbortSignal,
    updateOutput?: (output: string) => void,
  ) => Promise<ToolResult>;
  params?: object;
}

// 【補足】MockTool の 1 回分の呼び出し（invocation）。処理はすべて親の MockTool に委譲するだけ。
// テストが MockTool のプロパティ（execute 等）を vi.fn() に差し替えれば、その差し替えが invocation 経由でも反映される。
class MockToolInvocation extends BaseToolInvocation<
  { [key: string]: unknown },
  ToolResult
> {
  constructor(
    private readonly tool: MockTool,
    params: { [key: string]: unknown },
  ) {
    super(params);
  }

  execute(
    signal: AbortSignal,
    updateOutput?: (output: string) => void,
  ): Promise<ToolResult> {
    // 【補足】updateOutput（実行中に途中経過の出力を UI へ流すコールバック）があるときだけ signal と一緒に渡す。
    // 無いときは params だけで呼ぶので、テストの toHaveBeenCalledWith で引数を検証しやすい。
    if (updateOutput) {
      return this.tool.execute(this.params, signal, updateOutput);
    } else {
      return this.tool.execute(this.params);
    }
  }

  override getDefaultPermission(): Promise<PermissionDecision> {
    return this.tool.getDefaultPermission();
  }

  override requiresUserInteraction(): boolean {
    return this.tool.requiresUserInteraction();
  }

  override getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    return this.tool.getConfirmationDetails(abortSignal);
  }

  getDescription(): string {
    return `A mock tool invocation for ${this.tool.name}`;
  }
}

/**
 * A highly configurable mock tool for testing purposes.
 *
 * 日本語
 * テスト用の、細かく設定可能なモックツール。
 * 【補足】getDefaultPermission / requiresUserInteraction / getConfirmationDetails / execute を
 * メソッドではなく「関数型のプロパティ」として持つのがポイント。こうするとテストから
 * `tool.execute = vi.fn()...` のように後から差し替えられる（Java ならインターフェースを匿名クラスで実装し直す感覚）。
 */
export class MockTool extends BaseDeclarativeTool<
  { [key: string]: unknown },
  ToolResult
> {
  getDefaultPermission: () => Promise<PermissionDecision>;
  requiresUserInteraction: () => boolean;
  getConfirmationDetails: (
    signal: AbortSignal,
  ) => Promise<ToolCallConfirmationDetails>;
  execute: (
    params: { [key: string]: unknown },
    signal?: AbortSignal,
    updateOutput?: (output: string) => void,
  ) => Promise<ToolResult>;

  private readonly _maxOutputChars?: number;
  private readonly _truncateKeep: 'head' | 'tail' | 'both';

  override get maxOutputChars(): number | undefined {
    return this._maxOutputChars;
  }

  override get truncateKeep(): 'head' | 'tail' | 'both' {
    return this._truncateKeep;
  }

  // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子。オプションの既定値をここで埋めて親クラスへ渡す。
  // 既定値: 表示名と説明は name と同じ、種類は Kind.Other、Markdown 出力でない、途中出力の更新なし、遅延読み込みなし。
  constructor(options: MockToolOptions) {
    super(
      options.name,
      options.displayName ?? options.name,
      options.description ?? options.name,
      options.kind ?? Kind.Other,
      options.params,
      options.isOutputMarkdown ?? false,
      options.canUpdateOutput ?? false,
      options.shouldDefer ?? false,
      options.alwaysLoad ?? false,
      options.searchHint,
    );

    this._maxOutputChars = options.maxOutputChars;
    this._truncateKeep = options.truncateKeep ?? 'both';

    if (options.getDefaultPermission) {
      this.getDefaultPermission = options.getDefaultPermission;
    } else {
      this.getDefaultPermission = () =>
        Promise.resolve('allow' as PermissionDecision);
    }

    this.requiresUserInteraction =
      options.requiresUserInteraction ?? (() => false);

    if (options.getConfirmationDetails) {
      this.getConfirmationDetails = options.getConfirmationDetails;
    } else {
      // 【補足】確認内容を用意していないのに 'ask' を返す設定にしたテストの誤りを、分かりやすいエラーで知らせる。
      this.getConfirmationDetails = () => {
        throw new Error(
          `${this.name} returned 'ask' from getDefaultPermission() ` +
            `but does not implement getConfirmationDetails().`,
        );
      };
    }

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

  protected createInvocation(params: {
    [key: string]: unknown;
  }): ToolInvocation<{ [key: string]: unknown }, ToolResult> {
    return new MockToolInvocation(this, params);
  }
}

// 【補足】「ユーザー確認が必要なツール」を作るための定番セット。MockTool のオプションに
// getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION, getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS
// と渡すと、常に 'ask' を返し、シェルコマンド実行型（type: 'exec'）の確認ダイアログ内容を返すツールになる。
// `as const` はリテラル型 'exec' のまま固定する指定（付けないと string 型に広がり、確認詳細のユニオン型に合わない）。
export const MOCK_TOOL_GET_DEFAULT_PERMISSION = () =>
  Promise.resolve('ask' as PermissionDecision);

export const MOCK_TOOL_GET_CONFIRMATION_DETAILS = () =>
  Promise.resolve({
    type: 'exec' as const,
    title: 'Confirm mockTool',
    command: 'mockTool',
    rootCommand: 'mockTool',
    onConfirm: async () => {},
  });

// 【補足】MockModifiableTool の 1 回分の呼び出し。
// - execute: ツールの executeFn の戻り値を使い、undefined なら既定の成功結果を返す。
// - getDefaultPermission: tool.shouldConfirm が true なら 'ask'（ユーザー確認）、false なら 'allow'。
// - getConfirmationDetails: ファイル編集型（type: 'edit'）の固定の確認内容（差分付き）を返す。
export class MockModifiableToolInvocation extends BaseToolInvocation<
  Record<string, unknown>,
  ToolResult
> {
  constructor(
    private readonly tool: MockModifiableTool,
    params: Record<string, unknown>,
  ) {
    super(params);
  }

  async execute(_abortSignal: AbortSignal): Promise<ToolResult> {
    const result = this.tool.executeFn(this.params);
    return (
      result ?? {
        llmContent: `Tool ${this.tool.name} executed successfully.`,
        returnDisplay: `Tool ${this.tool.name} executed successfully.`,
      }
    );
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    return this.tool.shouldConfirm ? 'ask' : 'allow';
  }

  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    return {
      type: 'edit',
      title: 'Confirm Mock Tool',
      fileName: 'test.txt',
      filePath: 'test.txt',
      fileDiff: 'diff',
      originalContent: 'originalContent',
      newContent: 'newContent',
      onConfirm: async () => {},
    };
  }

  getDescription(): string {
    return `A mock modifiable tool invocation for ${this.tool.name}`;
  }
}

/**
 * Configurable mock modifiable tool for testing.
 *
 * 日本語
 * テスト用の、設定可能な「修正可能（modifiable）ツール」のモック。
 * 【補足】ModifiableDeclarativeTool は、edit/write_file のように「ユーザーが確認ダイアログで提案内容を
 * 外部エディタで修正してから実行できる」ツールを表すインターフェース（packages/core/src/tools/modifiable-tool.ts）。
 * getModifyContext() で「対象ファイル・現在の内容・提案内容・修正後のパラメータの作り方」を返す。
 * 主な利用元: packages/core/src/core/coreToolScheduler.test.ts（「修正して実行」フローの検証）。
 */
export class MockModifiableTool
  extends BaseDeclarativeTool<Record<string, unknown>, ToolResult>
  implements ModifiableDeclarativeTool<Record<string, unknown>>
{
  // Should be overridden in test file. Functionality will be updated in follow
  // up PR which has MockModifiableTool expect MockTool
  // テストファイル側で上書きすること。MockModifiableTool が MockTool を前提とするように
  // 変更する後続 PR で機能が更新される予定。
  executeFn: (params: Record<string, unknown>) => ToolResult | undefined = () =>
    undefined;
  shouldConfirm = true;

  constructor(name = 'mockModifiableTool') {
    super(name, name, 'A mock modifiable tool for testing.', Kind.Other, {
      type: 'object',
      properties: { param: { type: 'string' } },
    });
  }

  // 【補足】固定値の ModifyContext を返す。createUpdatedParams は、ユーザーがエディタで修正した内容を
  // `{ newContent }` としてツールの新しいパラメータにする（引数名の先頭 `_` は「未使用」を示す慣習）。
  getModifyContext(
    _abortSignal: AbortSignal,
  ): ModifyContext<Record<string, unknown>> {
    return {
      getFilePath: () => 'test.txt',
      getCurrentContent: async () => 'old content',
      getProposedContent: async () => 'new content',
      createUpdatedParams: (
        _oldContent: string,
        modifiedProposedContent: string,
        _originalParams: Record<string, unknown>,
      ) => ({ newContent: modifiedProposedContent }),
    };
  }

  protected createInvocation(
    params: Record<string, unknown>,
  ): ToolInvocation<Record<string, unknown>, ToolResult> {
    return new MockModifiableToolInvocation(this, params);
  }
}
