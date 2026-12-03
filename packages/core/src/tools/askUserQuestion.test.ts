/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AskUserQuestionTool, type Question } from './askUserQuestion.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { InputFormat } from '../output/types.js';
import { ToolConfirmationOutcome } from './tools.js';

// 【補足】このファイルの役割: askUserQuestion.ts（LLM がユーザーに選択式の質問をする
// ask_user_question ツール）のユニットテスト。Config はモックで、対話モードかどうか・入力形式・
// SDK モード・ACP（Zed 連携）を切り替えて、次を検証する:
//   1. パラメータ検証（質問数 1〜4、選択肢 2〜4、multiSelect の型など）
//   2. 権限まわり: 既定で 'ask'（確認ダイアログ＝質問 UI を出す）、権限ルールで飛ばされないこと
//   3. 回答を集められない実行形態（ヘッドレス、stream-json ダイレクトモード）を正しく判定すること
//   4. execute() が回答をモデル向けテキストに整形すること、不正な回答キーを無視すること
// スケジューラーを通した結合テストは askUserQuestion.integration.test.ts にある。

/** A two-option question; `multiSelect` is present only when passed. （2 択の質問を作る。`multiSelect` は引数で渡したときだけ含まれる） */
const testQuestion = (fields: Partial<Question> = {}): Question => ({
  question: 'Test?',
  header: 'Test',
  options: [
    { label: 'A', description: 'Option A' },
    { label: 'B', description: 'Option B' },
  ],
  ...fields,
});

const frameworkQuestion = (fields: Partial<Question> = {}): Question => ({
  question: 'Pick a framework?',
  header: 'Framework',
  options: [
    { label: 'React', description: 'A JavaScript library' },
    { label: 'Vue', description: 'Progressive framework' },
  ],
  ...fields,
});

// 【補足】既定は「対話モード（isInteractive=true）、通常入力、SDK/ACP なし」の偽 Config。
// 各テストで mockReturnValue を上書きして実行形態を切り替える。
const makeConfig = () => ({
  isInteractive: vi.fn().mockReturnValue(true),
  getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
  getTargetDir: vi.fn().mockReturnValue('/mock/dir'),
  getChatRecordingService: vi.fn(),
  getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
  getInputFormat: vi.fn().mockReturnValue(undefined),
  getSdkMode: vi.fn().mockReturnValue(false),
});

describe('AskUserQuestionTool', () => {
  let mockConfig: ReturnType<typeof makeConfig>;
  let tool: AskUserQuestionTool;

  beforeEach(() => {
    mockConfig = makeConfig();
    tool = new AskUserQuestionTool(mockConfig as unknown as Config);
  });

  // 【補足】1 問だけの呼び出しを作り requiresUserInteraction() の結果を返すヘルパー。
  // `?.()` はメソッドが未定義なら呼ばずに undefined を返すオプショナル呼び出し（任意実装のメソッドのため）。
  const requiresInteraction = () =>
    tool.build({ questions: [testQuestion()] }).requiresUserInteraction?.();

  /** Builds, answers the confirmation dialog with `outcome`, then executes. （呼び出しを作り、確認ダイアログに `outcome` で応答してから実行する） */
  // 【補足】UI がユーザー操作後に onConfirm(outcome, { answers }) を呼ぶ流れを再現している。
  // answers のキーは質問のインデックス文字列（'0', '1', ...）、値は回答テキスト。
  const answerAndRun = async (
    questions: Question[],
    outcome: ToolConfirmationOutcome,
    answers?: Record<string, string>,
    signal: AbortSignal = new AbortController().signal,
  ) => {
    const invocation = tool.build({ questions });
    const confirmation = await invocation.getConfirmationDetails(signal);
    await confirmation.onConfirm(outcome, answers && { answers });
    return invocation.execute(signal);
  };

  describe('tool registration flags', () => {
    it('is not deferred — must remain visible in the initial tool list', () => {
      // shouldDefer=true hides the schema behind the deferred-tool bridge; the
      // model then tends to skip the structured UX and ask in plain prose.
      // shouldDefer=true にするとスキーマが遅延ツールの橋渡し（tool_search 等）の裏に隠れ、
      // モデルは構造化された質問 UI を使わずに普通の文章で質問しがちになる。
      expect(tool.shouldDefer).toBe(false);
    });
  });

  // 【補足】LLM が渡すツール引数の検証。問題なければ null、問題があればモデルに返すエラーメッセージ文字列。
  describe('validateToolParams', () => {
    it('should accept valid params with single question', () => {
      const params = {
        questions: [
          {
            question: 'What is your favorite color?',
            header: 'Color',
            options: [
              { label: 'Red', description: 'The color red' },
              { label: 'Blue', description: 'The color blue' },
            ],
            multiSelect: false,
          },
        ],
      };

      const result = tool.validateToolParams(params);
      expect(result).toBeNull();
    });

    it('should reject params with too many questions', () => {
      const params = {
        questions: Array(5).fill(testQuestion({ multiSelect: false })),
      };

      const result = tool.validateToolParams(params);
      expect(result).toContain('between 1 and 4 questions');
    });

    it('should accept a header longer than 12 characters', () => {
      // The 12-char limit is schema guidance, not a hard constraint: a 13-char
      // header must pass instead of bouncing the call back to the model; the
      // TUI truncates over-length headers for the chip/tab layout.
      // 12 文字制限はスキーマ上の目安であって厳密な制約ではない。13 文字のヘッダーで呼び出しを
      // モデルに差し戻すのではなく通すべきで、長すぎるヘッダーは TUI 側がチップ/タブ表示用に切り詰める。
      const params = {
        questions: [
          testQuestion({
            question: 'Test question?',
            header: 'Target config',
            multiSelect: false,
          }),
        ],
      };

      const result = tool.validateToolParams(params);
      expect(result).toBeNull();
    });

    it('should reject question with too few options', () => {
      const params = {
        questions: [
          testQuestion({
            question: 'Test question?',
            options: [{ label: 'A', description: 'Only one option' }],
            multiSelect: false,
          }),
        ],
      };

      const result = tool.validateToolParams(params);
      expect(result).toContain('between 2 and 4 options');
    });

    it('should accept params with multiSelect omitted', () => {
      const params = { questions: [frameworkQuestion()] };

      expect(tool.validateToolParams(params)).toBeNull();
      expect(() => tool.build(params)).not.toThrow();
    });

    // 【補足】multiSelect は省略可能だが、指定する場合は boolean でなければならない。
    // LLM は 'yes' のような文字列を渡すことがあるため、型を実行時に検査する必要がある。
    it('should reject params where multiSelect is not a boolean', () => {
      const params = {
        questions: [
          frameworkQuestion({ multiSelect: 'yes' as unknown as boolean }),
        ],
      };

      const result = tool.validateToolParams(params);
      expect(result).toBe('Question 1: "multiSelect" must be a boolean.');
    });
  });

  // 【補足】このツールでは「確認ダイアログ」がそのまま質問 UI になる。対話モードでは 'ask' を返して
  // ダイアログ（type: 'ask_user_question'）を出し、回答できない非対話モードでは 'allow' で素通りさせ、
  // execute() 側で「質問できない」と報告する。
  describe('getDefaultPermission and getConfirmationDetails', () => {
    it('should return ask permission and confirmation details in interactive mode', async () => {
      const params = { questions: [frameworkQuestion({ multiSelect: false })] };

      const invocation = tool.build(params);
      const permission = await invocation.getDefaultPermission();
      expect(permission).toBe('ask');

      const confirmation = await invocation.getConfirmationDetails(
        new AbortController().signal,
      );
      expect(confirmation.type).toBe('ask_user_question');
      if (confirmation.type === 'ask_user_question') {
        expect(confirmation.questions).toEqual(params.questions);
        expect(confirmation.onConfirm).toBeDefined();
      }
    });

    // 【補足】requiresUserInteraction=true かつ canAutoApproveOnAllow=false で、
    // 自動承認や許可ルールでダイアログを省略できないことを示す。
    it('should require explicit user interaction', () => {
      const invocation = tool.build({ questions: [testQuestion()] });

      expect(invocation.requiresUserInteraction?.()).toBe(true);
      expect(invocation.canAutoApproveOnAllow?.()).toBe(false);
    });

    it('should not require unavailable interaction in plain non-interactive mode', () => {
      mockConfig.isInteractive.mockReturnValue(false);
      expect(requiresInteraction()).toBe(false);
    });

    it('should require interaction through the stream-json host', () => {
      mockConfig.isInteractive.mockReturnValue(false);
      mockConfig.getInputFormat.mockReturnValue(InputFormat.STREAM_JSON);
      // Only the SDK control system can answer; direct stream-json has no
      // responder, so the host arm has to say so explicitly.
      // 応答できるのは SDK の制御システムだけ。stream-json のダイレクトモードには応答者がいないので、
      // このホスト経路のテストでは（SDK モードであることを）明示的に指定する必要がある。
      mockConfig.getSdkMode.mockReturnValue(true);
      expect(requiresInteraction()).toBe(true);
    });

    // 【補足】ACP（Agent Client Protocol: Zed などのエディタと連携するプロトコル）経由なら、
    // エディタ側が質問 UI を出せるので対話が必要と判定される。
    it('should require interaction through an ACP host', () => {
      mockConfig.isInteractive.mockReturnValue(false);
      mockConfig.getExperimentalZedIntegration.mockReturnValue(true);
      expect(requiresInteraction()).toBe(true);
    });

    it('should return allow permission in non-interactive mode', async () => {
      mockConfig.isInteractive.mockReturnValue(false);

      const invocation = tool.build({
        questions: [testQuestion({ multiSelect: false })],
      });
      const permission = await invocation.getDefaultPermission();
      expect(permission).toBe('allow');
    });
  });

  // 【補足】requiresUserInteraction() は「この呼び出しは人間の操作が必須か」をスケジューラーや
  // 自動承認モード（permissions/autoMode.ts）に伝えるフラグ。true にすべき場面で false だと
  // 質問がスキップされ、false にすべき場面で true だと応答者のいない承認待ちで永遠に止まる。
  describe('requiresUserInteraction', () => {
    const params = { questions: [frameworkQuestion({ multiSelect: false })] };

    it('requires the dialog in interactive mode so allow rules cannot skip it', () => {
      // A bare `ask_user_question` allow rule (a skill's `allowedTools`
      // grant, permissions.allow, "always allow") overrides the 'ask'
      // default at L4. Without this flag the scheduler would then run the
      // tool with no dialog and execute() would report "declined".
      // 素の `ask_user_question` 許可ルール（スキルの `allowedTools` による付与、permissions.allow、
      // 「常に許可」）は L4 で既定の 'ask' を上書きする。このフラグが無ければ、スケジューラーは
      // ダイアログなしでツールを実行し、execute() は「回答拒否」と報告してしまう。
      const invocation = tool.build(params);
      expect(invocation.requiresUserInteraction?.()).toBe(true);
    });

    it('requires the dialog for ACP hosts that run non-interactively', () => {
      // stream-json only has a responder once the SDK control system is up,
      // so this arm has to say so explicitly — without getSdkMode() the case
      // reads as "ACP" but actually pins direct mode.
      // stream-json に応答者がいるのは SDK の制御システムが起動した後だけなので、このケースでは
      // 明示的にそう指定する必要がある。getSdkMode() が無いと、見た目は「ACP」でも
      // 実際にはダイレクトモードを固定したテストになってしまう。
      // 【補足】後半は stream-json ではなく Zed 連携（ACP）経由のケース。
      mockConfig.isInteractive.mockReturnValue(false);
      mockConfig.getInputFormat.mockReturnValue('stream-json');
      mockConfig.getSdkMode.mockReturnValue(true);
      expect(tool.build(params).requiresUserInteraction?.()).toBe(true);

      mockConfig.getSdkMode.mockReturnValue(false);
      mockConfig.getInputFormat.mockReturnValue(undefined);
      mockConfig.getExperimentalZedIntegration.mockReturnValue(true);
      expect(tool.build(params).requiresUserInteraction?.()).toBe(true);
    });

    it('does not require a dialog in stream-json direct mode, which has no responder', () => {
      // No control system is built for a plain first stdin frame, so nothing
      // can answer a confirmation round. Claiming a host here parks the turn
      // in awaiting_approval forever.
      // 標準入力の最初のフレームが普通のメッセージなら制御システムは構築されないので、
      // 確認のやり取りに答えられるものは何もない。ここでホストがあると主張すると、
      // ターンは awaiting_approval（承認待ち）で永遠に止まってしまう。
      mockConfig.isInteractive.mockReturnValue(false);
      mockConfig.getInputFormat.mockReturnValue('stream-json');
      mockConfig.getSdkMode.mockReturnValue(false);
      expect(tool.build(params).requiresUserInteraction?.()).toBe(false);
    });

    it('does not require a dialog in headless mode, where nothing can prompt', () => {
      mockConfig.isInteractive.mockReturnValue(false);
      const invocation = tool.build(params);
      expect(invocation.requiresUserInteraction?.()).toBe(false);
    });
  });

  // 【補足】execute() は onConfirm で受け取った回答を「**ヘッダー**: 回答」形式のテキスト（llmContent）と、
  // UI 表示用の構造化データ（returnDisplay）に整形して返す。
  describe('execute', () => {
    // 【補足】2 問中 1 問だけ回答し、その回答文に別の質問ヘッダー（**B**:）に見える文字列を含めた場合でも、
    // 構造化データでは回答 1 件として正しく区別されること。不正なキー 'invalid' は無視される。
    // llmContent は単純なテキストなので見分けが付かないが、returnDisplay の answers 配列で判別できる。
    it('distinguishes partial answers containing another question header', async () => {
      const questions = ['A', 'B'].map((header) => ({
        header,
        question: `Question ${header}?`,
        options: [
          { label: 'Yes', description: 'Continue' },
          { label: 'No', description: 'Stop' },
        ],
      }));
      const result = await answerAndRun(
        questions,
        ToolConfirmationOutcome.ProceedOnce,
        { '0': 'first\n**B**: embedded', invalid: 'ignored' },
      );

      expect(result.returnDisplay).toEqual({
        type: 'ask_user_question_answers',
        text: result.llmContent,
        answers: [
          { question: 'Question A?', answer: 'first\n**B**: embedded' },
        ],
      });
      expect(result.llmContent).toBe(
        'User has provided the following answers:\n\n**A**: first\n**B**: embedded',
      );
    });

    it('should return error in non-interactive mode', async () => {
      mockConfig.isInteractive.mockReturnValue(false);

      const invocation = tool.build({
        questions: [testQuestion({ multiSelect: false })],
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('non-interactive mode');
      expect(result.returnDisplay).toContain('non-interactive mode');
    });

    it('should return cancellation message when user declines', async () => {
      const result = await answerAndRun(
        [testQuestion({ multiSelect: false })],
        ToolConfirmationOutcome.Cancel,
      );
      expect(result.llmContent).toContain('declined to answer');
      // A decline is a completed decision, not interrupted work.
      // 回答拒否は「完了した意思決定」であって、中断された作業ではない。
      expect(result.interruptedBeforeCompletion).toBeUndefined();
    });

    // 【補足】ターン自体が中断（abort）された場合は、ユーザーの拒否とは区別して
    // interruptedBeforeCompletion=true を付ける（会話再開時に「未完了だった」と扱えるようにするため【推測】）。
    it('marks the unanswered questions as interrupted when the turn is aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      const result = await answerAndRun(
        [testQuestion({ multiSelect: false })],
        ToolConfirmationOutcome.Cancel,
        undefined,
        controller.signal,
      );
      expect(result.llmContent).toContain('declined to answer');
      expect(result.interruptedBeforeCompletion).toBe(true);
    });

    it('should return formatted answers when user provides them', async () => {
      const questions = [
        frameworkQuestion({ multiSelect: false }),
        {
          question: 'Pick a language?',
          header: 'Language',
          options: [
            { label: 'TypeScript', description: 'Typed JavaScript' },
            { label: 'JavaScript', description: 'Plain JS' },
          ],
          multiSelect: false,
        },
      ];
      const result = await answerAndRun(
        questions,
        ToolConfirmationOutcome.ProceedOnce,
        { '0': 'React', '1': 'TypeScript' },
      );

      expect(result.llmContent).toContain('Framework**: React');
      expect(result.llmContent).toContain('Language**: TypeScript');
      expect(result.returnDisplay).toEqual({
        type: 'ask_user_question_answers',
        text: result.llmContent,
        answers: [
          { question: 'Pick a framework?', answer: 'React' },
          { question: 'Pick a language?', answer: 'TypeScript' },
        ],
      });
    });

    // 【補足】回答キーの厳格な検査。'0junk'（数字以外を含む）・'01'（先頭ゼロの非正規表記）・
    // '1'（質問が 1 問しかないのに範囲外）はすべて無視され、有効な回答なしと報告されること。
    // parseInt のような緩い解釈で別の質問に回答が紐付く事故を防ぐ。
    // 4 番目の要素（rejected）は「出力に含まれてはならない文字列」。
    it.each<[string, Question[], Record<string, string>, string]>([
      [
        'should ignore answers with malformed question indexes',
        [frameworkQuestion({ multiSelect: false })],
        { '0junk': 'React' },
        'Framework**: React',
      ],
      [
        'should ignore non-canonical decimal answer indexes',
        [
          frameworkQuestion({ multiSelect: false }),
          {
            question: 'Pick a language?',
            header: 'Language',
            options: [
              { label: 'TypeScript', description: 'Typed JavaScript' },
              { label: 'Python', description: 'General purpose language' },
            ],
            multiSelect: false,
          },
        ],
        { '01': 'TypeScript' },
        'Language**: TypeScript',
      ],
      [
        'should ignore answers with out-of-range question indexes',
        [frameworkQuestion({ multiSelect: false })],
        { '1': 'TypeScript' },
        'Question 2**: TypeScript',
      ],
    ])('%s', async (_title, questions, answers, rejected) => {
      const result = await answerAndRun(
        questions,
        ToolConfirmationOutcome.ProceedOnce,
        answers,
      );

      expect(result.llmContent).not.toContain(rejected);
      expect(result.llmContent).toContain('No valid answers were provided.');
    });
  });
});
