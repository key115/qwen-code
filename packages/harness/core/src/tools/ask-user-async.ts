/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非同期版の質問ツール AskUserQuestionAsync を定義する。
// 同期版（tools/ask-user.ts の AskUserTool）は回答が来るまでツール実行がブロックされるが、
// この非同期版は質問を「公開（publish）」するだけで即座に完了し、ユーザーの返答は後から
// 通常のユーザーメッセージとして届く。リモート/バックグラウンド運用でエージェントを止めないための仕組み。
// - 有効化条件: config.isAsyncUserInteractionEnabled()（getSchema で計画用の注記を追加）。
// - メインセッション専用で、サブエージェント内から呼ばれるとエラーを返す。
// - 質問の重複チェックと正規化は ask-user.ts の関数を共用する。

import type { FunctionDeclaration } from '@google/genai';
import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import type { Config } from '../config/config.js';
import { getAgentContext } from '../utils/agentContext.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import type { Question } from './ask-user-types.js';
import {
  createQuestionUniquenessDiagnostic,
  findQuestionUniquenessError,
  projectQuestions,
  UNIQUENESS_ERROR,
} from './ask-user.js';
import {
  ASK_USER_ASYNC_DISPLAY_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
} from './tool-names.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { getAskUserAsyncPlanNote } from './definitions/tool-prompts/index.js';

export interface AskUserAsyncParams {
  questions: Question[];
}

export type AskUserAsyncPublished = {
  status: 'published';
  questions: Question[];
};

// 【補足】公開成功時にモデルへ返す文: 「質問を公開した。まだ回答は受け取っていない。返答は新しい
// ユーザーメッセージとして届く」。モデルが回答を待ったり捏造したりしないようにするための文言。
export const ASK_USER_ASYNC_PUBLISHED_LLM_CONTENT =
  'Questions published. No user answer has been received. Replies will arrive as new user messages.';
export const ASK_USER_ASYNC_PUBLISHED_DISPLAY = 'Questions published.';
export const MAIN_SESSION_ONLY_ERROR = 'is only available in the main session.';

// 【補足】Invocation は「検証済み引数でツールを 1 回実行する」オブジェクト（tools/tools.ts の BaseToolInvocation を継承）。
class AskUserAsyncInvocation extends BaseToolInvocation<
  AskUserAsyncParams,
  ToolResult
> {
  getDescription(): string {
    return `Publishing questions: ${this.params.questions.map((q) => q.question).join(', ')}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    // 【補足】getAgentContext() はサブエージェント実行中のみ値を返す（AsyncLocalStorage 由来）。
    // サブエージェントからはユーザーに直接質問を届けられないため、エラーにする。
    if (getAgentContext() !== undefined) {
      const message = `${ASK_USER_ASYNC_TOOL_NAME} ${MAIN_SESSION_ONLY_ERROR}`;
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: message,
        error: { message, type: ToolErrorType.EXECUTION_FAILED },
      };
    }
    // 【補足】実際の質問の表示はホスト（UI 側）が toolUseResult/data を見て行う。ここでは結果を組み立てるだけ。
    const published: AskUserAsyncPublished = {
      status: 'published',
      questions: this.params.questions,
    };
    return {
      llmContent: ASK_USER_ASYNC_PUBLISHED_LLM_CONTENT,
      returnDisplay: ASK_USER_ASYNC_PUBLISHED_DISPLAY,
      data: published,
      toolUseResult: published,
    };
  }
}

// 【補足】ツール本体（DeclarativeTool）。名前・説明・JSON スキーマを持ち、検証後に Invocation を生成する。
export class AskUserAsyncTool extends BaseDeclarativeTool<
  AskUserAsyncParams,
  ToolResult
> {
  // 【補足】MODEL_ONLY_HINTS: モデルからの直接呼び出し専用で、CodeMode のプログラムからは使わせない指定。
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = ASK_USER_ASYNC_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      AskUserAsyncTool.Name,
      ASK_USER_ASYNC_DISPLAY_NAME,
      CORE_TOOL_SET.AskUserQuestionAsync.description!,
      Kind.Communicate,
      CORE_TOOL_SET.AskUserQuestionAsync.parametersJsonSchema,
    );
  }

  // 【補足】非同期対話が有効なときだけ、ツール説明に計画（Plan）向けの注記を追記する。
  override getSchema(modelId?: string): FunctionDeclaration {
    const schema = super.getSchema(modelId);
    if (!this.config.isAsyncUserInteractionEnabled()) {
      return schema;
    }
    return {
      ...schema,
      description: `${schema.description}${getAskUserAsyncPlanNote()}`,
    };
  }

  protected override validateToolParamValues(
    params: AskUserAsyncParams,
  ): string | null {
    const uniquenessError = findQuestionUniquenessError(params.questions);
    if (uniquenessError) {
      return uniquenessError;
    }
    // 【補足】既知のフィールドだけを残すよう引数を正規化（モデルが余計なキーを付けても落とす）。
    params.questions = projectQuestions(params.questions);
    return null;
  }

  protected override createCustomParameterValidationDiagnostic(
    params: AskUserAsyncParams,
    validationError: string,
  ) {
    // 【補足】重複エラーの場合だけ、どのパスが重複したかを示す詳細な診断情報を作る。
    if (validationError === UNIQUENESS_ERROR) {
      return createQuestionUniquenessDiagnostic(params.questions);
    }
    return super.createCustomParameterValidationDiagnostic(
      params,
      validationError,
    );
  }

  override get isReadOnly(): boolean {
    return true;
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override get maxResultSizeChars(): number {
    return 100_000;
  }

  // A publishing host must render questions and route replies as user messages.
  // 公開先のホストは質問を表示し、返答をユーザーメッセージとして届ける必要があるため、ユーザー対話が必須。
  override requiresUserInteraction(): boolean {
    return true;
  }

  protected createInvocation(
    params: AskUserAsyncParams,
    toolName: string,
    toolDisplayName: string,
  ): AskUserAsyncInvocation {
    return new AskUserAsyncInvocation(params, toolName, toolDisplayName);
  }
}
