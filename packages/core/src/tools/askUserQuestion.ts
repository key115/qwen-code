/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolAskUserQuestionConfirmationDetails,
  ToolConfirmationPayload,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import type { FunctionDeclaration } from '@google/genai';
import type { Config } from '../config/config.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { resolveInteractionMode } from '../core/prompts.js';
import { InputFormat } from '../output/types.js';
import { parseAnswerQuestionIndex } from '../permissions/trusted-user-answers.js';

// 【補足】このファイルの役割: LLM が実行中にユーザーへ選択式の質問（1〜4 問、各 2〜4 択 +「その他」）を
// 投げる ask_user_question ツールの実装。仕組みとしては「ツールの確認ダイアログ（confirmation）」を
// 質問 UI として流用し、ユーザーの回答を onConfirm の payload.answers で受け取って、execute() で
// モデル向けのテキストに整形して返す。
// 登録は packages/core/src/config/config.ts（動的 import で生成）。UI 側は CLI の AskUserQuestionDialog など。
// 回答を集められない環境（ヘッドレス等）では確認をスキップし、execute() でその旨を返す。
// なお、フォークサブエージェントではこのツールは実行不可（tools/agent/fork-subagent.ts 参照）。
const debugLogger = createDebugLogger('ASK_USER_QUESTION');

// 【補足】選択肢 1 つ（表示ラベルと説明）。
export interface QuestionOption {
  label: string;
  description: string;
}

// 【補足】質問 1 つ。header は UI のチップ/タブに出す短い見出し、multiSelect は複数選択可否。
export interface Question {
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

// 【補足】ツール引数全体。metadata.source は分析（analytics）用の識別子（例: /remember コマンド由来なら "remember"）。
// metadata は getConfirmationDetails() でそのまま UI 側の確認詳細にも渡される。
export interface AskUserQuestionParams {
  questions: Question[];
  metadata?: {
    source?: string;
  };
}

// 【補足】モデルに提示するツール説明（プロンプト）。使いどころと、plan モードで
// 「計画承認」には使わず ExitPlanMode を使うよう指示している。
const askUserQuestionToolDescription = `Use this tool when you need to ask the user questions during execution. This allows you to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take.

Usage notes:
- Users will always be able to select "Other" to provide custom text input
- Use multiSelect: true to allow multiple answers to be selected for a question
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label

Plan mode note: In plan mode, use this tool to clarify requirements or choose between approaches BEFORE finalizing your plan. Do NOT use this tool to ask "Is this plan ready?" or "Should I proceed?" - use ExitPlanMode for plan approval.
`;

// 【補足】モデルに渡す関数宣言（JSON Schema）。minItems/maxItems で質問数・選択肢数の範囲を示すが、
// モデルが守るとは限らないため、同じ制約を AskUserQuestionTool.validateToolParams() でも検査する。
// 実際に BaseDeclarativeTool へ渡すのは parametersJsonSchema の部分のみ（name/description は別途指定）。
const askUserQuestionToolSchemaData: FunctionDeclaration = {
  name: 'ask_user_question',
  description: askUserQuestionToolDescription,
  parametersJsonSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      questions: {
        description: 'Questions to ask the user (1-4 questions)',
        minItems: 1,
        maxItems: 4,
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: {
              description:
                'The complete question to ask the user. Should be clear, specific, and end with a question mark. Example: "Which library should we use for date formatting?" If multiSelect is true, phrase it accordingly, e.g. "Which features do you want to enable?"',
              type: 'string',
            },
            header: {
              description:
                'Very short label displayed as a chip/tag (max 12 chars). Examples: "Auth method", "Library", "Approach".',
              type: 'string',
            },
            options: {
              description:
                "The available choices for this question. Must have 2-4 options. Each option should be a distinct, mutually exclusive choice (unless multiSelect is enabled). There should be no 'Other' option, that will be provided automatically.",
              minItems: 2,
              maxItems: 4,
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: {
                    description:
                      'The display text for this option that the user will see and select. Should be concise (1-5 words) and clearly describe the choice.',
                    type: 'string',
                  },
                  description: {
                    description:
                      'Explanation of what this option means or what will happen if chosen. Useful for providing context about trade-offs or implications.',
                    type: 'string',
                  },
                },
                required: ['label', 'description'],
                additionalProperties: false,
              },
            },
            multiSelect: {
              description:
                'Set to true to allow the user to select multiple options instead of just one. Use when choices are not mutually exclusive.',
              default: false,
              type: 'boolean',
            },
          },
          required: ['question', 'header', 'options'],
          additionalProperties: false,
        },
      },
      metadata: {
        description:
          'Optional metadata for tracking and analytics purposes. Not displayed to user.',
        type: 'object',
        properties: {
          source: {
            description:
              'Optional identifier for the source of this question (e.g., "remember" for /remember command). Used for analytics tracking.',
            type: 'string',
          },
        },
        additionalProperties: false,
      },
    },
    required: ['questions'],
    additionalProperties: false,
  },
};

// 【補足】1 回の質問呼び出し。状態として回答（userAnswers: 質問インデックス文字列 → 回答文字列）と
// 回答済みフラグ（wasAnswered）を持ち、確認ダイアログ（onConfirm）で埋めて execute() で読む。
// つまり「確認 → 実行」の順序に依存したステートフルな設計。
class AskUserQuestionToolInvocation extends BaseToolInvocation<
  AskUserQuestionParams,
  ToolResult
> {
  private userAnswers: Record<string, string> = {};
  private wasAnswered = false;

  constructor(
    private readonly _config: Config,
    params: AskUserQuestionParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const questionCount = this.params.questions.length;
    return `Ask user ${questionCount} question${questionCount > 1 ? 's' : ''}`;
  }

  // 【補足】「許可」ルールによる自動承認を受け付けない。自動承認されるとダイアログが出ず回答を集められないため
  // （下の requiresUserInteraction() の JSDoc も参照）。
  override canAutoApproveOnAllow(): boolean {
    return false;
  }

  /**
   * Whether a host is present that can put the questions in front of the
   * user *and* answer them. ACP hosts (VSCode extension, Zed, stream-json
   * clients) run in non-interactive mode but still collect answers through
   * the confirmation channel.
   *
   * The modality half is `resolveInteractionMode()`. The responder half is
   * what that helper cannot know: a stream-json session only has something
   * to answer a confirmation round once the SDK control system is up. In
   * stream-json *direct* mode the first stdin frame is a plain user message,
   * so `Session.handleFirstMessage()` leaves the control system off, no
   * `PermissionController` is built and `onToolCallsUpdate` is never wired
   * (`nonInteractiveCli.ts`, gated on `options.controlService`). Claiming a
   * host there parks the call in `awaiting_approval` forever: the scheduler's
   * non-interactive auto-deny carries `getInputFormat() !== STREAM_JSON` as a
   * required conjunct, so it does not fire either.
   *
   * 日本語
   * 質問をユーザーに提示し、かつ回答を返せるホストが存在するかどうか。ACP ホスト（VSCode 拡張、Zed、
   * stream-json クライアント）は非対話モードで動くが、確認チャネルを通じて回答を収集できる。
   *
   * 「提示できるか（モダリティ）」の判定は `resolveInteractionMode()` が担う。「回答者がいるか」は
   * そのヘルパーには分からない部分である: stream-json セッションが確認ラウンドに応答できるのは、
   * SDK のコントロールシステムが立ち上がった後だけだ。stream-json の *direct* モードでは最初の stdin
   * フレームが単なるユーザーメッセージなので、`Session.handleFirstMessage()` はコントロールシステムを
   * 起動せず、`PermissionController` も作られず、`onToolCallsUpdate` も配線されない
   * （`nonInteractiveCli.ts` で `options.controlService` を条件にしている）。そこで「ホストあり」と
   * 主張すると、呼び出しは `awaiting_approval` のまま永遠に止まる: スケジューラの非対話用の自動拒否は
   * `getInputFormat() !== STREAM_JSON` を必須条件（AND 条件）に含むので、それも発火しないためである。
   *
   * 【補足】判定のまとめ: ヘッドレスなら false。それ以外は、対話モード / Zed 連携 /
   * 入力形式が stream-json 以外 / SDK モード のいずれかなら true。
   * つまり「stream-json だが SDK モードではない（direct モード）」場合だけが false になる。
   */
  private canCollectAnswers(): boolean {
    if (resolveInteractionMode(this._config) === 'headless') {
      return false;
    }
    return (
      this._config.isInteractive() ||
      this._config.getExperimentalZedIntegration() ||
      this._config.getInputFormat() !== InputFormat.STREAM_JSON ||
      this._config.getSdkMode()
    );
  }

  /**
   * ask_user_question always requires user confirmation so the user can
   * provide answers. In non-interactive mode without ACP support, we skip
   * confirmation (and subsequently skip execution).
   *
   * 日本語
   * ask_user_question は、ユーザーが回答を入力できるよう常にユーザー確認を必要とする。
   * ACP サポートのない非対話モードでは確認をスキップする（そしてその後の実行内容もスキップする）。
   *
   * 【補足】'allow' を返すと確認ダイアログを出さずに execute() へ進み、そこで
   * 「非対話モードでは質問できない」というメッセージを返す。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (!this.canCollectAnswers()) {
      // Non-interactive + no ACP: skip entirely
      // 非対話かつ ACP なし: 全体をスキップする
      return 'allow';
    }
    return 'ask';
  }

  /**
   * The confirmation dialog IS this tool: the answers are collected through
   * `onConfirm`, so an approval that skips the dialog does not "allow" the
   * tool, it silently answers "declined" on the user's behalf. Permission
   * rules and automatic approval modes must therefore never satisfy it —
   * a bare `ask_user_question` allow rule (a skill's `allowedTools` grant,
   * `permissions.allow`, an "always allow" answer) would otherwise override
   * the 'ask' default at L4 and the scheduler would run the tool with no
   * dialog ever shown. Headless runs stay as they were: nothing can prompt
   * there, and `execute()` reports that instead.
   *
   * 日本語
   * 確認ダイアログこそがこのツールそのものである: 回答は `onConfirm` を通じて集めるので、ダイアログを
   * 飛ばす承認はツールを「許可」したことにはならず、ユーザーに代わって黙って「回答拒否」したことになる。
   * したがって権限ルールや自動承認モードで満たしてはならない。そうしないと、素の
   * `ask_user_question` 許可ルール（スキルの `allowedTools` による付与、`permissions.allow`、
   * 「常に許可」の回答）が L4 で既定の 'ask' を上書きし、スケジューラはダイアログを一度も出さずに
   * ツールを実行してしまう。ヘッドレス実行は従来どおり: そこでは何も提示できないので、
   * 代わりに `execute()` がその旨を報告する。
   *
   * 【補足】この値は permissions/autoMode.ts（'requires-human' 判定）や
   * tools/managed-tool-runtime.ts から参照される。
   */
  override requiresUserInteraction(): boolean {
    return this.canCollectAnswers();
  }

  // 【補足】UI に渡す確認詳細。type: 'ask_user_question' により、UI は通常の承認ダイアログではなく
  // 質問ダイアログを描画する。onConfirm は UI がユーザー操作後に呼ぶコールバックで、
  // Cancel 以外（ProceedOnce/ProceedAlways/その他）は回答ありとして payload.answers を保存する。
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolAskUserQuestionConfirmationDetails> {
    const details: ToolAskUserQuestionConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Please answer the following question(s):',
      questions: this.params.questions,
      metadata: this.params.metadata,
      onConfirm: async (
        outcome: ToolConfirmationOutcome,
        payload?: ToolConfirmationPayload,
      ) => {
        switch (outcome) {
          case ToolConfirmationOutcome.ProceedOnce:
          case ToolConfirmationOutcome.ProceedAlways:
            this.wasAnswered = true;
            this.userAnswers = payload?.answers ?? {};
            break;
          case ToolConfirmationOutcome.Cancel:
            this.wasAnswered = false;
            break;
          default:
            this.wasAnswered = true;
            this.userAnswers = payload?.answers ?? {};
            break;
        }
      },
    };

    return details;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // In non-interactive mode without ACP support, we cannot collect user input
      // ACP サポートのない非対話モードでは、ユーザー入力を集められない
      if (!this.canCollectAnswers()) {
        const errorMessage =
          'Cannot ask user questions in non-interactive mode without ACP support. Please run in interactive mode or enable ACP mode to use this tool.';
        return {
          llmContent: errorMessage,
          returnDisplay: errorMessage,
        };
      }

      if (!this.wasAnswered) {
        const cancellationMessage = 'User declined to answer the questions.';
        return {
          llmContent: cancellationMessage,
          returnDisplay: cancellationMessage,
          // Only a cancelled turn leaves the questions unanswered; a plain
          // decline is a completed decision, not interrupted work.
          // 質問が未回答のまま残るのはターンがキャンセルされた場合だけ。単なる回答拒否は
          // 完了した意思決定であって、中断された作業ではない。
          // 【補足】中断シグナルが立っているときだけ interruptedBeforeCompletion を付ける。
          ...(signal.aborted ? { interruptedBeforeCompletion: true } : {}),
        };
      }

      // Format the answers for LLM consumption
      // LLM が読めるよう回答を整形する
      // 【補足】キーは質問のインデックスを表す文字列（"0", "1", …）。parseAnswerQuestionIndex() で
      // 範囲外や "01" のような不正なキーを除外し、"**<header>**: <回答>" の行に変換する。
      // 同時に UI 表示用の構造化データ（answers 配列）も組み立てる。
      const answers: Array<{ question: string; answer: string }> = [];
      const answersContent = Object.entries(this.userAnswers)
        .flatMap(([key, value]) => {
          const questionIndex = parseAnswerQuestionIndex(
            key,
            this.params.questions.length,
          );
          if (questionIndex === undefined) return [];
          const question = this.params.questions[questionIndex]!;
          answers.push({ question: question.question, answer: value });
          return `**${question.header || `Question ${questionIndex + 1}`}**: ${value}`;
        })
        .join('\n');

      const messageBody =
        answersContent.length > 0
          ? answersContent
          : 'No valid answers were provided.';
      const message = `User has provided the following answers:\n\n${messageBody}`;

      return {
        llmContent: message,
        returnDisplay: {
          type: 'ask_user_question_answers',
          text: message,
          answers,
        },
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[AskUserQuestionTool] Error executing ask_user_question: ${errorMessage}`,
      );

      const errorLlmContent = `Failed to process user answers: ${errorMessage}`;

      return {
        llmContent: errorLlmContent,
        returnDisplay: `Error processing answers: ${errorMessage}`,
      };
    }
  }
}

// 【補足】ask_user_question ツールの定義クラス。Kind.Think（読み書きをしない思考系のツール種別）として登録する。
export class AskUserQuestionTool extends BaseDeclarativeTool<
  AskUserQuestionParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.ASK_USER_QUESTION;

  constructor(private readonly config: Config) {
    super(
      AskUserQuestionTool.Name,
      ToolDisplayNames.ASK_USER_QUESTION,
      askUserQuestionToolDescription,
      Kind.Think,
      askUserQuestionToolSchemaData.parametersJsonSchema as Record<
        string,
        unknown
      >,
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      false, // shouldDefer — kept always-visible so the model reaches for the structured clarification UX instead of asking in plain prose （遅延ロードしない。常に見えるようにしておくことで、モデルが平文で質問する代わりに構造化された確認 UX を使うようにする）
    );
  }

  // 【補足】スキーマの制約（質問 1〜4 個、各質問の question/header が空でない、選択肢 2〜4 個、
  // 各選択肢の label/description が空でない、multiSelect は boolean）を実行時に検査する。
  // 不正ならエラー文字列を返し、モデルにツールエラーとして返される（null は合格）。
  override validateToolParams(params: AskUserQuestionParams): string | null {
    // Validate questions array
    // questions 配列を検証する
    if (!Array.isArray(params.questions)) {
      return 'Parameter "questions" must be an array.';
    }

    if (params.questions.length < 1 || params.questions.length > 4) {
      return 'Parameter "questions" must contain between 1 and 4 questions.';
    }

    // Validate individual questions
    // 個々の質問を検証する
    for (let i = 0; i < params.questions.length; i++) {
      const question = params.questions[i];

      if (
        !question.question ||
        typeof question.question !== 'string' ||
        question.question.trim() === ''
      ) {
        return `Question ${i + 1}: "question" must be a non-empty string.`;
      }

      if (
        !question.header ||
        typeof question.header !== 'string' ||
        question.header.trim() === ''
      ) {
        return `Question ${i + 1}: "header" must be a non-empty string.`;
      }

      // The schema advertises "max 12 chars" so the model keeps headers short
      // enough for the chip/tab layout, but we deliberately do NOT hard-reject
      // longer headers here: bouncing a slightly over-length label (e.g.
      // "Target config", 13 chars) back to the model as a tool error is far
      // worse UX than simply showing it. The TUI truncates over-length headers
      // in the compact tab/chip contexts (see AskUserQuestionDialog).
      //
      // 日本語
      // スキーマでは「最大 12 文字」と示して、モデルがチップ/タブのレイアウトに収まる短い見出しにするよう
      // 促しているが、ここでは意図的に長い見出しを厳格に拒否しない: 少しだけ長いラベル
      // （例: "Target config" は 13 文字）をツールエラーとしてモデルに突き返すのは、そのまま表示するより
      // はるかに悪い UX だからである。TUI はコンパクトなタブ/チップ表示で長すぎる見出しを切り詰める
      // （AskUserQuestionDialog 参照）。

      if (!Array.isArray(question.options)) {
        return `Question ${i + 1}: "options" must be an array.`;
      }

      if (question.options.length < 2 || question.options.length > 4) {
        return `Question ${i + 1}: "options" must contain between 2 and 4 options.`;
      }

      // Validate options
      // 選択肢を検証する
      for (let j = 0; j < question.options.length; j++) {
        const option = question.options[j];

        if (
          !option.label ||
          typeof option.label !== 'string' ||
          option.label.trim() === ''
        ) {
          return `Question ${i + 1}, Option ${j + 1}: "label" must be a non-empty string.`;
        }

        if (
          !option.description ||
          typeof option.description !== 'string' ||
          option.description.trim() === ''
        ) {
          return `Question ${i + 1}, Option ${j + 1}: "description" must be a non-empty string.`;
        }
      }

      if (
        question.multiSelect !== undefined &&
        typeof question.multiSelect !== 'boolean'
      ) {
        return `Question ${i + 1}: "multiSelect" must be a boolean.`;
      }
    }

    return null;
  }

  protected createInvocation(params: AskUserQuestionParams) {
    return new AskUserQuestionToolInvocation(this.config, params);
  }
}
