/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルがユーザーに選択式の質問をする AskUserQuestion ツール。
// 処理の流れ:
//   1. モデルが questions（質問と 2〜4 個の選択肢）を指定してツールを呼ぶ。
//   2. 権限パイプライン（permission pipeline）が「ユーザー対話が必要なツール」として扱い、
//      CLI のダイアログ（packages/harness/cli/src/ui/components/AskUserDialog.tsx）などで回答を集める。
//   3. 集めた回答は params.answers / params.annotations として引数に注入され、execute() が
//      それをモデル向けの文章に整形して返す。
// 重複チェック・正規化の関数は非同期版（ask-user-async.ts）からも使われる。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  type ToolResult,
  Kind,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import type {
  Question,
  QuestionAnnotation,
  QuestionAnswer,
} from './ask-user-types.js';
import { NOTES_ONLY_ANSWER } from './ask-user-types.js';
import { ASK_USER_TOOL_NAME, ASK_USER_DISPLAY_NAME } from './tool-names.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import {
  getAskUserDescription,
  getAskUserPlanPreferenceNote,
} from './definitions/tool-prompts/index.js';
import type { ToolUseContext } from './tool-types.js';
import { createToolParameterDiagnosticData } from './tool-parameter-diagnostics.js';
import type { FunctionDeclaration } from '@google/genai';
import type { Config } from '../config/config.js';

// 【補足】answers/annotations はモデルが渡すものではなく、承認 UI が回答後に注入する（キーは質問文）。
export interface AskUserParams {
  questions: Question[];
  answers?: Record<string, QuestionAnswer>;
  annotations?: Record<string, QuestionAnnotation>;
}

const NO_OPTION_SELECTED = '(no option selected)';
export const UNIQUENESS_ERROR =
  'Question texts must be unique, option labels must be unique within each question';

// 【補足】質問文が全体で一意、かつ各質問内で選択肢ラベルが一意かを検査する。回答が質問文/ラベルで
// 紐付けられるため、重複があると回答の対応が曖昧になる。問題なければ null。
export function findQuestionUniquenessError(
  questions: readonly Question[],
): string | null {
  return duplicateQuestionParameterPath(questions) === 'params.questions'
    ? null
    : UNIQUENESS_ERROR;
}

// 【補足】重複がある箇所のパラメータパスを返す（診断用）。重複がなければ 'params.questions' を返す。
// Set のサイズと配列長を比べるのは「重複があるか」を調べる JS の定番イディオム。
export function duplicateQuestionParameterPath(
  questions: readonly Question[],
): string {
  const questionTexts = questions.map((question) => question.question);
  if (new Set(questionTexts).size !== questionTexts.length) {
    return 'params.questions[].question';
  }

  for (const question of questions) {
    const labels = question.options.map((option) => option.label);
    if (new Set(labels).size !== labels.length) {
      return 'params.questions[].options[].label';
    }
  }

  return 'params.questions';
}

export function createQuestionUniquenessDiagnostic(
  questions: readonly Question[],
) {
  return createToolParameterDiagnosticData('custom_semantic', {
    validation_source: 'custom',
    parameter_path: duplicateQuestionParameterPath(questions),
    constraint_category: 'uniqueness',
    quality: 'precise',
    validation_phase: 'build',
  });
}

// 【補足】既知のフィールドだけを取り出した新しい配列を作る（プロジェクション）。
// `...(cond ? {} : { preview })` はスプレッド構文で「preview があるときだけプロパティを足す」書き方。
// multiSelect 未指定は false に揃える（?? は null/undefined のときだけ右辺を使う演算子）。
export function projectQuestions(questions: readonly Question[]): Question[] {
  return questions.map((question) => ({
    question: question.question,
    header: question.header,
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
      ...(option.preview === undefined ? {} : { preview: option.preview }),
    })),
    multiSelect: question.multiSelect ?? false,
  }));
}

// 【補足】ホストから文字列配列で返ってきた回答（複数選択）を「, 」区切りの 1 文字列に変換する。
// 引数オブジェクトをその場で書き換える点に注意。
function normalizeAnswerValues(params: AskUserParams): void {
  const { answers } = params;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return;
  }

  for (const [question, answer] of Object.entries(answers)) {
    if (
      Array.isArray(answer) &&
      answer.every((value) => typeof value === 'string')
    ) {
      answers[question] = answer.join(', ');
    }
  }
}

// 【補足】questions と annotations を既知フィールドのみに絞る（その場で書き換え）。
function projectKnownFields(params: AskUserParams): void {
  params.questions = projectQuestions(params.questions);

  if (params.annotations) {
    params.annotations = Object.fromEntries(
      Object.entries(params.annotations).map(([question, annotation]) => [
        question,
        {
          ...(annotation.preview === undefined
            ? {}
            : { preview: annotation.preview }),
          ...(annotation.notes === undefined ? {} : { notes: annotation.notes }),
        },
      ]),
    );
  }
}

// 【補足】normalizeAnswerValues と同じ変換を、書き換えずに新しいオブジェクトとして返す版。
function normalizedAnswers(
  answers: Record<string, QuestionAnswer> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(answers ?? {}).map(([question, answer]) => [
      question,
      Array.isArray(answer) ? answer.join(', ') : answer,
    ]),
  );
}

export class AskUserTool extends BaseDeclarativeTool<
  AskUserParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = ASK_USER_TOOL_NAME;

  constructor(private readonly config?: Config) {
    super(
      AskUserTool.Name,
      ASK_USER_DISPLAY_NAME,
      CORE_TOOL_SET.AskUserQuestion.description!,
      Kind.Communicate,
      CORE_TOOL_SET.AskUserQuestion.parametersJsonSchema,
    );
  }

  // 【補足】非同期対話が有効な場合、説明文を差し替えて「Plan モード時のみ使う/通常は非同期版を使う」旨を伝える。
  override getSchema(modelId?: string): FunctionDeclaration {
    const schema = super.getSchema(modelId);
    if (!this.config?.isAsyncUserInteractionEnabled()) {
      return schema;
    }
    return {
      ...schema,
      description: `${getAskUserDescription(true)}${getAskUserPlanPreferenceNote()}`,
    };
  }

  override validateToolParams(params: AskUserParams): string | null {
    // Native accepts all-string arrays from permission hosts, then exposes a
    // consistently string-valued record to the rest of the tool lifecycle.
    // ネイティブ実装は権限ホストからの「文字列だけの配列」も受け付け、以降のツールの
    // ライフサイクルには常に文字列値のレコードとして見せる。
    normalizeAnswerValues(params);
    return super.validateToolParams(params);
  }

  protected override validateToolParamValues(
    params: AskUserParams,
  ): string | null {
    const uniquenessError = findQuestionUniquenessError(params.questions);
    if (uniquenessError) {
      return uniquenessError;
    }

    projectKnownFields(params);
    return null;
  }

  protected override createCustomParameterValidationDiagnostic(
    params: AskUserParams,
    validationError: string,
  ) {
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

  // 【補足】自動承認の分類器（classifier）に渡す入力を 1 行の文字列に要約する。
  // 例: "どれにしますか" [header: 方針] options: (1) "A" — 説明 (2) "B"
  override toClassifierInput(input: AskUserParams): unknown {
    return input.questions
      .map((question) => {
        const header = question.header ? ` [header: ${question.header}]` : '';
        const multiSelect = question.multiSelect ? ' [multiSelect]' : '';
        const options = question.options
          .map((option, index) => {
            const parts = [`(${index + 1}) "${option.label}"`];
            if (option.description) parts.push(`— ${option.description}`);
            if (option.preview) parts.push(`[preview: ${option.preview}]`);
            return parts.join(' ');
          })
          .join(' ');
        return `"${question.question}"${header}${multiSelect} options: ${options}`;
      })
      .join(' | ');
  }

  protected createInvocation(
    params: AskUserParams,
    toolName: string,
    toolDisplayName: string,
  ): AskUserInvocation {
    return new AskUserInvocation(params, toolName, toolDisplayName);
  }

  // 【補足】引数不正エラーのときは UI 表示（returnDisplay）を空にする。【推測】モデル向けのエラーは残しつつ、
  // ユーザー画面に検証エラーの詳細を出さないため。
  override async validateBuildAndExecute(
    params: AskUserParams,
    abortSignal: AbortSignal,
  ): Promise<ToolResult> {
    const result = await super.validateBuildAndExecute(params, abortSignal);
    if (
      result.error &&
      result.error.type === ToolErrorType.INVALID_TOOL_PARAMS
    ) {
      return {
        ...result,
        returnDisplay: '',
      };
    }
    return result;
  }

  // === Permission Pipeline methods ===
  // （権限パイプライン関連のメソッド）


  // 【補足】true を返すと権限パイプラインが必ずユーザーへ質問を表示し、自動承認されない。
  override requiresUserInteraction(): boolean {
    return true;
  }
}

export class AskUserInvocation extends BaseToolInvocation<
  AskUserParams,
  ToolResult
> {
  getDescription(): string {
    return `Asking user: ${this.params.questions.map((q) => q.question).join(', ')}`;
  }

  // Keep the schema visible for cache reuse, but reject before the host opens a question.
  // スキーマはキャッシュ再利用のため見せたままにし、ホストが質問を開く前に拒否する。
  // 【補足】非同期対話が有効なメインエージェントでは、Plan モード以外での同期版利用を禁止して
  // AskUserQuestionAsync を使わせる（ツール一覧から消すとプロンプトキャッシュが無効になるため、拒否で対応）。
  async validateBeforePermission(
    ctx: ToolUseContext,
  ): Promise<ToolResult | undefined> {
    if (
      ctx.agentId === undefined &&
      ctx.config?.isAsyncUserInteractionEnabled() &&
      !ctx.config.isPlanMode()
    ) {
      const message =
        'AskUserQuestion is only available in Plan mode when async user interaction is enabled. Use AskUserQuestionAsync instead.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.POLICY_VIOLATION },
      };
    }
    return undefined;
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return (
      (await this.validateBeforePermission(ctx)) ?? super.executeWithContext(ctx)
    );
  }

  /** Reads answers injected by the permission pipeline and returns them. （権限パイプラインが注入した回答を読み取り、モデル向けに返す） */
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const { questions, annotations } = this.params;
    const answers = normalizedAnswers(this.params.answers);

    const data = {
      questions,
      answers,
      ...(annotations && { annotations }),
    };

    // 【補足】質問ごとに次のように処理し、モデル向けの文字列 answersText を作る:
    //   1. 有効な回答（NOTES_ONLY_ANSWER 以外）もメモも無い質問はスキップ（null → filter で除去）。
    //   2. 回答が無くメモだけなら回答を "(no option selected)" と表示する。
    //   3. "質問"="回答" に、選択したプレビュー・メモを続けて連結する。
    // answerEntries は UI 表示用（formatReturnDisplay）に別途集める。
    const answerEntries: Array<[string, string]> = [];
    const answersText = questions
      .map(({ question: questionText }) => {
        const answer = answers[questionText];
        const annotation = annotations?.[questionText];
        const hasAnswer = Boolean(answer && answer !== NOTES_ONLY_ANSWER);
        if (!hasAnswer && !annotation?.notes) {
          return null;
        }

        const displayAnswer = hasAnswer ? answer : NO_OPTION_SELECTED;
        answerEntries.push([questionText, displayAnswer]);

        const parts = [
          `"${questionText}"=${hasAnswer ? `"${displayAnswer}"` : displayAnswer}`,
        ];
        if (annotation?.preview) {
          parts.push(`selected preview:\n${annotation.preview}`);
        }
        if (annotation?.notes) {
          parts.push(`notes: ${annotation.notes}`);
        }
        return parts.join(' ');
      })
      .filter((entry): entry is string => entry !== null)
      .join(', ');

    if (!answersText) {
      return {
        llmContent: 'The user did not answer the questions.',
        returnDisplay: 'User submitted without answering questions.',
        data,
        toolUseResult: data,
      };
    }

    return {
      llmContent: `Your questions have been answered: ${answersText}. You can now continue with these answers in mind.`,
      returnDisplay: this.formatReturnDisplay(answerEntries),
      data,
      toolUseResult: data,
    };
  }

  /** Format answer entries into a human-readable display string. （回答一覧を人が読みやすい表示用文字列に整形する。複数行の回答は字下げを揃える） */
  private formatReturnDisplay(answerEntries: Array<[string, string]>): string {
    if (answerEntries.length === 0) {
      return 'User submitted without answering questions.';
    }
    const blocks = answerEntries.map(([questionText, answer]) => {
      const question = this.params.questions.find(
        (q) => q.question === questionText,
      );
      const category = question?.header ?? questionText;
      const prefix = `  ${category} → `;
      const indent = ' '.repeat(prefix.length);
      const lines = answer.split('\n');
      const answerLine = prefix + lines.join('\n' + indent);
      return `  Q: ${questionText}\n${answerLine}`;
    });
    return `**User answered:**\n${blocks.join('\n\n')}`;
  }
}

/**
 * Returns true if the tool name and status correspond to a completed 'Ask User' tool call.
 *
 * @deprecated Import from `packages/cli/src/ui/utils/toolConfirmationUtils` instead.
 * This export is retained for backward compatibility with external consumers.
 *
 * 日本語
 * ツール名とステータスが「完了した Ask User ツール呼び出し」に該当すれば true を返す。
 * 非推奨: 代わりに `packages/cli/src/ui/utils/toolConfirmationUtils` から import すること。
 * 外部の利用者との後方互換のために残しているエクスポート。
 */
export function isCompletedAskUserTool(name: string, status: string): boolean {
  return (
    name === ASK_USER_DISPLAY_NAME &&
    ['Success', 'Error', 'Canceled'].includes(status)
  );
}
