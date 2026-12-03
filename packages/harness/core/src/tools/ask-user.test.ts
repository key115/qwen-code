/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AskUserQuestion ツール（AskUserTool, ask-user.ts）の単体テスト。
// AskUserQuestion は、LLM が作業途中でユーザーに選択式の質問（1〜4 問、各 2〜4 択）を出し、回答を受け取るためのツール。
// 実際の回答は UI（ホスト）側がダイアログで集め、params.answers に書き込んでからツールが実行される。
// 非同期ユーザー対話（AskUserQuestionAsync）が有効な環境では、この同期版は Plan モード中だけに制限される。
// このファイルでは次を検証する:
//   - モードによる利用制限（Plan モード以外では権限確認より前に拒否する）
//   - 引数の検証（JSON スキーマ + 独自の一意性チェック、文字列化された JSON の救済、型の自動変換）
//   - 実行結果の形式（LLM へ返す文章、UI 向けの toolUseResult、エラー時の表示）
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AskUserTool } from './ask-user.js';
import type { Question } from './ask-user-types.js';
import { ToolErrorType } from './tool-error.js';
import { ASK_USER_TOOL_NAME } from './tool-names.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { runToolUseLifecycle } from './tool-execution-lifecycle.js';
import type { ToolUseContext } from './tool-types.js';

// 【補足】同期版の質問ツールに対する「モードによる関門」を検証するテスト群。
describe('synchronous question mode gate', () => {
  const questions: Question[] = [{
    question: 'Which approach?',
    header: 'Approach',
    options: [{ label: 'A', description: 'First' }, { label: 'B', description: 'Second' }],
  }];

  // 【補足】非同期対話が有効なとき、Plan モード外では権限ゲート（preExecutionGate）に到達する前の検証段階（validation）で
  // ポリシー違反として拒否し「AskUserQuestionAsync を使え」と案内すること、Plan モード中は通常どおり回答を返すこと、
  // そして Plan モードを抜けた後は再び拒否されることを、false → true → false の順に確認する。
  // 権限ゲートより前で拒否するのは、使えないツールのためにユーザーへ確認ダイアログを出さないため。
  it('rejects before the host permission gate, allows Plan, then rejects after leaving Plan', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    const tool = new AskUserTool(config);
    const params = { questions, answers: { 'Which approach?': 'A' } };
    const invocation = tool.build(params);
    const ctx: ToolUseContext = { config, signal: new AbortController().signal };
    const gate = vi.fn(async () => ({ status: 'proceed' as const }));
    for (const plan of [false, true, false]) {
      if (plan) config.planStateManager.enter();
      else config.planStateManager.exit();
      gate.mockClear();
      const result = await runToolUseLifecycle({
        tool, invocation, signal: ctx.signal, toolUseContext: ctx,
        request: { callId: 'ask-mode', name: tool.name, args: params, prompt_id: 'mode-test' },
        preExecutionGate: gate,
        execute: () => invocation.executeWithContext!(ctx),
      });
      if (plan) {
        expect(gate).toHaveBeenCalledOnce();
        expect(result.error).toBeUndefined();
        expect(result.result?.data).toMatchObject({ answers: { 'Which approach?': 'A' } });
      } else {
        expect(gate).not.toHaveBeenCalled();
        expect(result.stage).toBe('validation');
        expect(result.result?.error?.message).toContain('Use AskUserQuestionAsync instead');
        expect(result.result?.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);
        expect(result.result?.data).toBeUndefined();
      }
    }
  });

  // 【補足】非同期対話が無効な（従来の）環境では、Plan モード外でも従来どおり使え、回答がなければ
  // 「ユーザーは質問に答えなかった」と返すこと、スキーマも Config なしの場合と同じであることを確認する。
  it('preserves legacy non-Plan questions and empty answers when async is disabled', async () => {
    const config = makeFakeConfig();
    const invocation = new AskUserTool(config).build({ questions });
    const ctx: ToolUseContext = { config, signal: new AbortController().signal };
    expect(await invocation.validateBeforePermission?.(ctx)).toBeUndefined();
    expect((await invocation.executeWithContext!(ctx)).llmContent).toBe('The user did not answer the questions.');
    expect(new AskUserTool(config).getSchema()).toEqual(new AskUserTool().getSchema());
  });

  // 【補足】メインセッション限定の制約は、子エージェント（agentId 付き）の呼び出しには適用しないことを確認する【推測: 子では別の経路で制御されるため】。
  it('keeps the main-session restriction out of child invocations', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    const invocation = new AskUserTool(config).build({ questions });
    expect(await invocation.validateBeforePermission?.({ config, agentId: 'child', signal: new AbortController().signal })).toBeUndefined();
  });

  // 【補足】実行前検証の時点では Plan モードでも、ホストが回答を渡す前にモードを抜けた場合は、
  // 実行時にもう一度モードを確認して拒否することを確認する（検証と実行の間の状態変化への対策）。
  it('rechecks the current mode before consuming host answers', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    config.planStateManager.enter();
    const invocation = new AskUserTool(config).build({ questions });
    const ctx: ToolUseContext = { config, signal: new AbortController().signal };
    expect(await invocation.validateBeforePermission?.(ctx)).toBeUndefined();
    config.planStateManager.exit();
    const result = await invocation.executeWithContext!(ctx);
    expect(result.error?.message).toContain('only available in Plan mode');
    expect(result.error?.type).toBe(ToolErrorType.POLICY_VIOLATION);
  });
});

// 【補足】AskUserTool 本体の振る舞い（メタデータ・引数検証・実行結果）を検証するテスト群。
describe('AskUserTool', () => {
  let tool: AskUserTool;

  beforeEach(() => {
    tool = new AskUserTool();
  });

  // 【補足】ツール名・表示名・読み取り専用・並列実行可・結果サイズ上限などのメタデータと、
  // auto モードの安全性分類器へ渡す要約文字列（toClassifierInput）の形式を確認する。
  it('should have correct metadata', () => {
    expect(tool.name).toBe(ASK_USER_TOOL_NAME);
    expect(tool.displayName).toBe('AskUserQuestion');
    expect(tool.isReadOnly).toBe(true);
    expect(tool.isConcurrencySafe()).toBe(true);
    expect(tool.maxResultSizeChars).toBe(100_000);
    expect(
      tool.toClassifierInput({
        questions: [
          {
            question: 'First?',
            header: 'First',
            options: [
              { label: 'A', description: 'A' },
              { label: 'B', description: 'B' },
            ],
          },
          {
            question: 'Second?',
            header: 'Second',
            multiSelect: true,
            options: [
              { label: 'C', description: 'only the redacted report' },
              { label: 'D', description: 'D', preview: 'diff' },
            ],
          },
        ],
      }),
    ).toBe(
      '"First?" [header: First] options: (1) "A" — A (2) "B" — B | ' +
        '"Second?" [header: Second] [multiSelect] options: ' +
        '(1) "C" — only the redacted report (2) "D" — D [preview: diff]',
    );
  });

  // 【補足】validateToolParams（引数検証）のテスト群。多くは JSON スキーマ（AJV ライブラリで検証）由来のエラーメッセージを確認している。
  describe('validateToolParams', () => {
    it('should return error if questions is missing', () => {
      // @ts-expect-error - Intentionally invalid params
      const result = tool.validateToolParams({});
      expect(result).toContain("must have required property 'questions'");
    });

    it('should return error if questions array is empty', () => {
      const result = tool.validateToolParams({ questions: [] });
      expect(result).toContain('must NOT have fewer than 1 items');
    });

    it('should return error if questions array exceeds max', () => {
      const questions = Array(5).fill({
        question: 'Test?',
        header: 'Test',
        options: [
          { label: 'A', description: 'A' },
          { label: 'B', description: 'B' },
        ],
        multiSelect: false,
      });
      const result = tool.validateToolParams({ questions });
      expect(result).toContain('must NOT have more than 4 items');
    });

    it('should return error if question field is missing', () => {
      const result = tool.validateToolParams({
        questions: [{ header: 'Test' } as unknown as Question],
      });
      expect(result).toContain("must have required property 'question'");
    });

    it('should return error if header field is missing', () => {
      const result = tool.validateToolParams({
        questions: [{ question: 'Test?' } as unknown as Question],
      });
      expect(result).toContain("must have required property 'header'");
    });

    it('should return error if options has fewer than 2 items', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Test?',
            header: 'Test',
            options: [{ label: 'A', description: 'A' }],
            multiSelect: false,
          },
        ],
      });
      expect(result).toContain('must NOT have fewer than 2 items');
    });

    it('should return error if options has more than 4 items', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Test?',
            header: 'Test',
            options: [
              { label: 'A', description: 'A' },
              { label: 'B', description: 'B' },
              { label: 'C', description: 'C' },
              { label: 'D', description: 'D' },
              { label: 'E', description: 'E' },
            ],
            multiSelect: false,
          },
        ],
      });
      expect(result).toContain('must NOT have more than 4 items');
    });

    it('should return null for valid params', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Which approach?',
            header: 'Approach',
            options: [
              { label: 'A', description: 'Option A' },
              { label: 'B', description: 'Option B' },
            ],
            multiSelect: false,
          },
        ],
      });
      expect(result).toBeNull();
    });

    // 【補足】LLM が questions を配列ではなく「改行で囲まれた JSON 文字列」として送ってきた場合でも、
    // パースして配列に書き戻し、受け付けることを確認する（モデルの出力の揺れへの救済措置）。
    it('should accept newline-wrapped JSON string questions and write back an array', () => {
      const params = {
        questions:
          '\n' +
          JSON.stringify([
            {
              question: 'Which approach?',
              header: 'Approach',
              options: [
                { label: 'A', description: 'Option A' },
                { label: 'B', description: 'Option B' },
              ],
              multiSelect: false,
            },
          ]) +
          '\n',
      } as unknown as Parameters<AskUserTool['validateToolParams']>[0];

      const result = tool.validateToolParams(params);

      expect(result).toBeNull();
      expect(Array.isArray(params.questions)).toBe(true);
      expect(params.questions[0].question).toBe('Which approach?');
    });

    // 【補足】整形（pretty-print）された JSON 文字列も受け付け、入れ子の 'true' のような文字列が
    // AJV の型変換（coercion）で boolean の true に変換されることを確認する。
    it('should accept pretty-print JSON array string questions and coerce nested scalar values through AJV', () => {
      const params = {
        questions: JSON.stringify(
          [
            {
              question: 'Which features?',
              header: 'Features',
              options: [
                { label: 'TypeScript', description: 'Add static typing' },
                { label: 'ESLint', description: 'Add linting' },
              ],
              multiSelect: 'true',
            },
          ],
          null,
          2,
        ),
      } as unknown as Parameters<AskUserTool['validateToolParams']>[0];

      const result = tool.validateToolParams(params);

      expect(result).toBeNull();
      expect(params.questions[0].multiSelect).toBe(true);
      expect(params.questions[0].options).toEqual([
        { label: 'TypeScript', description: 'Add static typing' },
        { label: 'ESLint', description: 'Add linting' },
      ]);
    });

    // 【補足】配列ではなく単一オブジェクトの JSON 文字列は救済せず、型エラー（must be array）にすることを確認する。
    it('should reject a single JSON object string for questions', () => {
      const params = {
        questions: JSON.stringify({
          question: 'Which approach?',
          header: 'Approach',
          options: [
            { label: 'A', description: 'Option A' },
            { label: 'B', description: 'Option B' },
          ],
          multiSelect: false,
        }),
      } as unknown as Parameters<AskUserTool['validateToolParams']>[0];

      const result = tool.validateToolParams(params);

      expect(result).toContain('must be array');
    });

    // 【補足】build() 経由でも文字列化された questions がパースされ、invocation の params には配列が入ることを確認する。
    it('should build an invocation with parsed stringified questions', () => {
      const params = {
        questions: JSON.stringify([
          {
            question: 'Which approach?',
            header: 'Approach',
            options: [
              { label: 'A', description: 'Option A' },
              { label: 'B', description: 'Option B' },
            ],
            multiSelect: false,
          },
        ]),
      } as unknown as Parameters<AskUserTool['build']>[0];

      const invocation = tool.build(params);

      expect(Array.isArray(invocation.params.questions)).toBe(true);
      expect(invocation.params.questions[0].question).toBe('Which approach?');
    });

    it('should return error if options is missing', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            multiSelect: false,
          } as unknown as Question,
        ],
      });
      expect(result).toContain("must have required property 'options'");
    });

    // 【補足】multiSelect が省略された場合、既定値 false が書き込まれることを確認する。
    it('should default multiSelect to false when it is missing', () => {
      const params: { questions: Question[] } = {
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            options: [
              { label: 'A', description: 'Option A' },
              { label: 'B', description: 'Option B' },
            ],
          },
        ],
      };

      const result = tool.validateToolParams(params);

      expect(result).toBeNull();
      expect(params.questions[0].multiSelect).toBe(false);
    });

    it('should return null for valid multiSelect params', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Which features?',
            header: 'Features',
            options: [
              { label: 'TypeScript', description: 'Add static typing' },
              { label: 'ESLint', description: 'Add linting' },
            ],
            multiSelect: true,
          },
        ],
      });
      expect(result).toBeNull();
    });

    // 【補足】スキーマは label に文字列であることしか要求しないため、空ラベルも受け付けることを確認する。
    it('should accept an empty option label because the schema only requires a string', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            options: [
              { label: '', description: 'Empty label' },
              { label: 'B', description: 'Option B' },
            ],
            multiSelect: false,
          },
        ],
      });
      expect(result).toBeNull();
    });

    it('should return error if option is missing description', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            options: [
              { label: 'A' } as { label: string; description: string },
              { label: 'B', description: 'Option B' },
            ],
            multiSelect: false,
          },
        ],
      });
      expect(result).toContain("must have required property 'description'");
    });

    // 【補足】同じ質問文が重複している場合は独自の一意性チェックで拒否することを確認する（回答は質問文をキーに保存されるため、重複すると区別できない）。
    it('should reject duplicate question texts', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Pick one?',
            header: 'First',
            options: [
              { label: 'A', description: 'A' },
              { label: 'B', description: 'B' },
            ],
          },
          {
            question: 'Pick one?',
            header: 'Second',
            options: [
              { label: 'C', description: 'C' },
              { label: 'D', description: 'D' },
            ],
          },
        ],
      });

      expect(result).toBe(
        'Question texts must be unique, option labels must be unique within each question',
      );
    });

    // 【補足】一意性エラーの分類メタデータ（テレメトリ用）には、質問文や選択肢の文言を含めないことを確認する（プライバシー保護）。
    // 例外オブジェクトの data プロパティに分類情報が付いている。
    it('classifies duplicate questions without reporting question or option text', () => {
      const privateQuestion = 'Private deployment choice?';
      let thrown: unknown;
      try {
        tool.build({
          questions: [
            {
              question: privateQuestion,
              header: 'Private header',
              options: [
                { label: 'Private A', description: 'Private description A' },
                { label: 'Private B', description: 'Private description B' },
              ],
            },
            {
              question: privateQuestion,
              header: 'Another private header',
              options: [
                { label: 'Private C', description: 'Private description C' },
                { label: 'Private D', description: 'Private description D' },
              ],
            },
          ],
        });
      } catch (error) {
        thrown = error;
      }

      const data = (thrown as Error & { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({
        tool_error_stage: 'parameter_validation',
        tool_error_subtype: 'custom_semantic',
      });
      expect(JSON.parse(data['tool_error_details_json'] as string)).toEqual({
        schema_version: 1,
        validation_source: 'custom',
        parameter_path: 'params.questions[].question',
        constraint_category: 'uniqueness',
        quality: 'precise',
        validation_phase: 'build',
      });
      expect(JSON.stringify(data)).not.toContain('Private');
    });

    // 【補足】1 つの質問の中で選択肢ラベルが重複している場合も拒否することを確認する。
    it('should reject duplicate option labels within one question', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            options: [
              { label: 'Same', description: 'First' },
              { label: 'Same', description: 'Second' },
            ],
          },
        ],
      });

      expect(result).toBe(
        'Question texts must be unique, option labels must be unique within each question',
      );
    });

    // 【補足】選択肢ラベル重複のエラー分類では、パラメータのパスが選択肢ラベルを指し、ラベル文言は含まれないことを確認する。
    it('classifies duplicate option labels at the option label path', () => {
      const privateLabel = 'Private duplicate label';
      let thrown: unknown;
      try {
        tool.build({
          questions: [
            {
              question: 'Private question?',
              header: 'Private header',
              options: [
                { label: privateLabel, description: 'First private option' },
                { label: privateLabel, description: 'Second private option' },
              ],
            },
          ],
        });
      } catch (error) {
        thrown = error;
      }

      const data = (thrown as Error & { data: Record<string, unknown> }).data;
      expect(JSON.parse(data['tool_error_details_json'] as string)).toEqual({
        schema_version: 1,
        validation_source: 'custom',
        parameter_path: 'params.questions[].options[].label',
        constraint_category: 'uniqueness',
        quality: 'precise',
        validation_phase: 'build',
      });
      expect(JSON.stringify(data)).not.toContain(privateLabel);
    });

    // 【補足】一意性の比較は大文字小文字や末尾空白を区別した元の文字列で行う（'Same' と 'same'、'Pick one?' と 'Pick one? ' は別物）ことを確認する。
    it('should compare uniqueness using the original case-sensitive strings', () => {
      const result = tool.validateToolParams({
        questions: [
          {
            question: 'Pick one?',
            header: 'First',
            options: [
              { label: 'Same', description: 'First' },
              { label: 'same', description: 'Second' },
            ],
          },
          {
            question: 'Pick one? ',
            header: 'Second',
            options: [
              { label: 'Same', description: 'First' },
              { label: 'Other', description: 'Second' },
            ],
          },
        ],
      });

      expect(result).toBeNull();
    });

    // 【補足】複数選択の回答が文字列配列で渡された場合、スキーマ検証の前に 'A, B' というカンマ区切り文字列へ正規化されることを確認する。
    it('should normalize all-string answer arrays before schema validation', () => {
      const params = {
        questions: [
          {
            question: 'Which features?',
            header: 'Features',
            options: [
              { label: 'A', description: 'A' },
              { label: 'B', description: 'B' },
            ],
            multiSelect: true,
          },
        ],
        answers: { 'Which features?': ['A', 'B'] },
      };

      const result = tool.validateToolParams(params);

      expect(result).toBeNull();
      expect(params.answers['Which features?']).toBe('A, B');
    });

    // 【補足】スキーマにない余分なフィールドは入れ子の中も含めて取り除かれ、既知のフィールド（preview / notes など）は残ることを確認する。
    it('should strip unknown nested fields while retaining known fields', () => {
      const params = {
        questions: [
          {
            question: 'Pick one?',
            header: 'Choice',
            ignoredQuestionField: true,
            options: [
              {
                label: 'A',
                description: 'A',
                preview: 'preview A',
                ignoredOptionField: true,
              },
              { label: 'B', description: 'B' },
            ],
          },
        ],
        annotations: {
          'Pick one?': {
            preview: 'preview A',
            notes: 'note',
            ignoredAnnotationField: true,
          },
        },
      } as unknown as Parameters<AskUserTool['validateToolParams']>[0];

      const result = tool.validateToolParams(params);

      expect(result).toBeNull();
      expect(params.questions).toEqual([
        {
          question: 'Pick one?',
          header: 'Choice',
          options: [
            { label: 'A', description: 'A', preview: 'preview A' },
            { label: 'B', description: 'B' },
          ],
          multiSelect: false,
        },
      ]);
      expect(params.annotations).toEqual({
        'Pick one?': { preview: 'preview A', notes: 'note' },
      });
    });
  });

  // 【補足】validateBuildAndExecute（検証 → build → 実行をまとめて行う）の結果形式を検証するテスト群。
  describe('validateBuildAndExecute', () => {
    // 【補足】引数検証エラーはエラーとして返すが、UI 表示（returnDisplay）には出さないことを確認する
    // （LLM が引数を直して再試行するのが前提で、ユーザーに内部的な検証エラーを見せないため【推測】）。
    it('should hide validation errors from returnDisplay', async () => {
      const params = {
        questions: [],
      };

      const result = await tool.validateBuildAndExecute(
        params,
        new AbortController().signal,
      );

      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
      expect(result.returnDisplay).toBe('');
    });

    // 【補足】検証以外のエラー（実行時エラー）は隠さず、UI 表示にもエラーメッセージを出すことを確認する。
    // validateToolParams と build を spyOn で差し替え、execute が例外を投げる状況を作っている。
    it('should NOT hide non-validation errors (if any were to occur)', async () => {
      const validateParamsSpy = vi
        .spyOn(tool, 'validateToolParams')
        .mockReturnValue(null);

      const params = {
        questions: [
          {
            question: 'Valid?',
            header: 'Valid',
            options: [
              { label: 'Yes', description: 'Confirm' },
              { label: 'No', description: 'Deny' },
            ],
            multiSelect: false,
          },
        ],
      };

      const mockInvocation = {
        execute: vi.fn().mockRejectedValue(new Error('Some execution error')),
        params,
        getDescription: vi.fn().mockReturnValue(''),
        toolLocations: vi.fn().mockReturnValue([]),
      };

      const buildSpy = vi.spyOn(tool, 'build').mockReturnValue(mockInvocation);

      const result = await tool.validateBuildAndExecute(
        params,
        new AbortController().signal,
      );

      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
      expect(result.returnDisplay).toBe('Some execution error');

      buildSpy.mockRestore();
      validateParamsSpy.mockRestore();
    });

    // 【補足】UI で回答を描画するために、質問と回答を構造化した toolUseResult が返ることを確認する。
    it('should return structured toolUseResult for answer rendering', async () => {
      const question = {
        question: 'Which approach?',
        header: 'Approach',
        options: [
          { label: 'A', description: 'Option A' },
          { label: 'B', description: 'Option B' },
        ],
        multiSelect: false,
      };
      const params = {
        questions: [question],
        answers: {
          'Which approach?': 'A',
        },
      };

      const result = await tool.validateBuildAndExecute(
        params,
        new AbortController().signal,
      );

      expect(result.toolUseResult).toEqual({
        questions: [question],
        answers: {
          'Which approach?': 'A',
        },
      });
    });

    // 【補足】LLM へ返す文章では、回答が質問の順序で並び、質問にないキーは無視されることを確認する。
    it('should serialize answers in question order and ignore extra keys', async () => {
      const result = await tool.validateBuildAndExecute(
        {
          questions: [
            {
              question: 'First?',
              header: 'First',
              options: [
                { label: 'A', description: 'A' },
                { label: 'B', description: 'B' },
              ],
            },
            {
              question: 'Second?',
              header: 'Second',
              options: [
                { label: 'C', description: 'C' },
                { label: 'D', description: 'D' },
              ],
            },
          ],
          answers: {
            'Second?': 'D',
            'Not asked?': 'ignored',
            'First?': 'A',
          },
        },
        new AbortController().signal,
      );

      expect(result.llmContent).toBe(
        'Your questions have been answered: "First?"="A", "Second?"="D". You can now continue with these answers in mind.',
      );
    });

    // 【補足】プレビュー付き選択肢の注記（選択したプレビュー内容・メモ）や、メモのみの回答（'(notes only)'）が文章に反映されることを確認する。
    it('should preserve preview annotations and notes-only answers', async () => {
      const result = await tool.validateBuildAndExecute(
        {
          questions: [
            {
              question: 'Which layout?',
              header: 'Layout',
              options: [
                { label: 'A', description: 'A', preview: 'layout A' },
                { label: 'B', description: 'B', preview: 'layout B' },
              ],
            },
          ],
          answers: { 'Which layout?': '(notes only)' },
          annotations: {
            'Which layout?': {
              preview: 'layout A',
              notes: 'Use denser spacing',
            },
          },
        },
        new AbortController().signal,
      );

      expect(result.llmContent).toBe(
        'Your questions have been answered: "Which layout?"=(no option selected) selected preview:\nlayout A notes: Use denser spacing. You can now continue with these answers in mind.',
      );
    });

    // 【補足】回答なしで送信された場合、「ダイアログを閉じた（dismissal）」ではなく通常の「回答なしで送信した」として報告することを確認する。
    it('should report a normal empty submission without calling it a dismissal', async () => {
      const result = await tool.validateBuildAndExecute(
        {
          questions: [
            {
              question: 'Pick one?',
              header: 'Choice',
              options: [
                { label: 'A', description: 'A' },
                { label: 'B', description: 'B' },
              ],
            },
          ],
        },
        new AbortController().signal,
      );

      expect(result.llmContent).toBe('The user did not answer the questions.');
      expect(result.returnDisplay).toBe(
        'User submitted without answering questions.',
      );
    });
  });
});
