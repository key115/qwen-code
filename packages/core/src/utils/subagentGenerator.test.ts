/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  type Mock,
  afterEach,
} from 'vitest';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import type { Config } from '../config/config.js';
import {
  subagentGenerator,
  type SubagentGeneratedContent,
} from './subagentGenerator.js';

// 【補足】このファイルの役割: subagentGenerator.ts の subagentGenerator()（ユーザーが自然言語で書いた
// 「こういうサブエージェントが欲しい」という説明から、LLM に name / description / systemPrompt を
// JSON で生成させる関数。/agents 作成ウィザード等から呼ばれる）の単体テスト。
// LLM には接続せず、BaseLlmClient.generateJson をモックして次を検証する:
//   - 空の説明は LLM を呼ぶ前に拒否する
//   - プロンプト（ユーザー説明の埋め込み、システム指示、スキーマ、モデル）が正しく渡る
//   - 必須項目の欠落・空文字・null/undefined 応答をエラーにする（不完全な定義を保存させないため）
//   - API エラーはそのまま伝播する

describe('subagentGenerator', () => {
  let mockClient: BaseLlmClient;
  let mockConfig: Config;
  const abortSignal = new AbortController().signal;

  beforeEach(() => {
    // Create a mock client with generateJson method
    // generateJson メソッドだけを持つモッククライアントを作る
    mockClient = {
      generateJson: vi.fn(),
    } as unknown as BaseLlmClient;

    // Create a mock config that returns the mock client and model
    // モッククライアントとモデル名を返すモック Config を作る
    // 【補足】`as unknown as Config` は必要なメソッドだけの部分オブジェクトを Config 型として扱うためのキャスト。
    mockConfig = {
      getBaseLlmClient: vi.fn().mockReturnValue(mockClient),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
    } as unknown as Config;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】空文字・空白のみの説明は無駄な API 呼び出しを避けるため事前に弾き、
  // generateJson が一度も呼ばれないことまで確認する。
  it('should throw error for empty user description', async () => {
    await expect(
      subagentGenerator('', mockConfig, abortSignal),
    ).rejects.toThrow('User description cannot be empty');

    await expect(
      subagentGenerator('   ', mockConfig, abortSignal),
    ).rejects.toThrow('User description cannot be empty');

    expect(mockClient.generateJson).not.toHaveBeenCalled();
  });

  it('should successfully generate content with valid LLM response', async () => {
    const userDescription = 'help with code reviews and suggestions';
    const mockApiResponse: SubagentGeneratedContent = {
      name: 'code-review-assistant',
      description:
        'A specialized subagent that helps with code reviews and provides improvement suggestions.',
      systemPrompt:
        'You are a code review expert. Analyze code for best practices, bugs, and improvements.',
    };

    (mockClient.generateJson as Mock).mockResolvedValue(mockApiResponse);

    const result = await subagentGenerator(
      userDescription,
      mockConfig,
      abortSignal,
    );

    expect(result).toEqual(mockApiResponse);
    expect(mockClient.generateJson).toHaveBeenCalledTimes(1);

    // Verify the call parameters - now it's a single object parameter
    // 呼び出し引数を検証する（現在は 1 つのオブジェクト引数にまとめられている）
    // 【補足】mock.calls[0] は 1 回目の呼び出しの引数配列、その [0] が第 1 引数。
    const generateJsonCall = (mockClient.generateJson as Mock).mock.calls[0];
    const callParams = generateJsonCall[0];

    // Check the contents
    // contents（LLM へ送るメッセージ列）を確認する
    expect(callParams.contents).toHaveLength(1);
    expect(callParams.contents[0]?.role).toBe('user');
    expect(callParams.contents[0]?.parts?.[0]?.text).toContain(
      `Create an agent configuration based on this request: "${userDescription}"`,
    );

    // Check other parameters
    // その他の引数を確認する
    expect(callParams.abortSignal).toBe(abortSignal);
    expect(callParams.model).toBe('qwen3-coder-plus');
    expect(callParams.systemInstruction).toContain(
      'You are an elite AI agent architect',
    );
  });

  // 【補足】LLM がスキーマを守らず必須項目を省いた場合でも、壊れたサブエージェント定義を
  // 返さずエラーにすることを確認する。
  it('should throw error when LLM response is missing required fields', async () => {
    const userDescription = 'help with documentation';
    const incompleteResponse = {
      name: 'doc-helper',
      description: 'Helps with documentation',
      // Missing systemPrompt
      // systemPrompt が欠けている
    };

    (mockClient.generateJson as Mock).mockResolvedValue(incompleteResponse);

    await expect(
      subagentGenerator(userDescription, mockConfig, abortSignal),
    ).rejects.toThrow('Invalid response from LLM: missing required fields');

    expect(mockClient.generateJson).toHaveBeenCalledTimes(1);
  });

  it('should throw error when LLM response has empty fields', async () => {
    const userDescription = 'database optimization';
    const emptyFieldsResponse = {
      name: '',
      description: 'Helps with database optimization',
      systemPrompt: 'You are a database expert.',
    };

    (mockClient.generateJson as Mock).mockResolvedValue(emptyFieldsResponse);

    await expect(
      subagentGenerator(userDescription, mockConfig, abortSignal),
    ).rejects.toThrow('Invalid response from LLM: missing required fields');
  });

  it('should throw error when generateJson throws an error', async () => {
    const userDescription = 'testing automation';
    (mockClient.generateJson as Mock).mockRejectedValue(new Error('API Error'));

    await expect(
      subagentGenerator(userDescription, mockConfig, abortSignal),
    ).rejects.toThrow('API Error');
  });

  it('should call generateJson with correct schema and model', async () => {
    const userDescription = 'data analysis';
    const mockResponse: SubagentGeneratedContent = {
      name: 'data-analyst',
      description: 'Analyzes data and provides insights.',
      systemPrompt: 'You are a data analysis expert.',
    };

    (mockClient.generateJson as Mock).mockResolvedValue(mockResponse);

    await subagentGenerator(userDescription, mockConfig, abortSignal);

    expect(mockClient.generateJson).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'qwen3-coder-plus',
        contents: expect.any(Object),
        schema: expect.objectContaining({
          type: 'object',
          properties: expect.objectContaining({
            name: expect.objectContaining({ type: 'string' }),
            description: expect.objectContaining({ type: 'string' }),
            systemPrompt: expect.objectContaining({ type: 'string' }),
          }),
          required: ['name', 'description', 'systemPrompt'],
        }),
        abortSignal,
        systemInstruction: expect.stringContaining(
          'You are an elite AI agent architect',
        ),
      }),
    );
  });

  it('should include user description in the prompt', async () => {
    const userDescription = 'machine learning model training';
    const mockResponse: SubagentGeneratedContent = {
      name: 'ml-trainer',
      description: 'Trains machine learning models.',
      systemPrompt: 'You are an ML expert.',
    };

    (mockClient.generateJson as Mock).mockResolvedValue(mockResponse);

    await subagentGenerator(userDescription, mockConfig, abortSignal);

    const generateJsonCall = (mockClient.generateJson as Mock).mock.calls[0];
    const callParams = generateJsonCall[0];

    // Check user query (only message)
    // ユーザーの問い合わせ（唯一のメッセージ）を確認する
    expect(callParams.contents).toHaveLength(1);
    const userQueryContent = callParams.contents[0]?.parts?.[0]?.text;
    expect(userQueryContent).toContain(userDescription);
    expect(userQueryContent).toContain(
      'Create an agent configuration based on this request:',
    );

    // Check that system prompt is passed correctly
    // システムプロンプトが正しく渡されていることを確認する
    expect(callParams.systemInstruction).toContain(
      'You are an elite AI agent architect',
    );
  });

  // 【補足】以下 2 件は応答そのものが null / undefined の場合でも TypeError で落ちず、
  // 分かりやすいエラーメッセージになることを確認する。
  it('should throw error for null response from generateJson', async () => {
    const userDescription = 'security auditing';
    (mockClient.generateJson as Mock).mockResolvedValue(null);

    await expect(
      subagentGenerator(userDescription, mockConfig, abortSignal),
    ).rejects.toThrow('Invalid response from LLM: missing required fields');
  });

  it('should throw error for undefined response from generateJson', async () => {
    const userDescription = 'api documentation';
    (mockClient.generateJson as Mock).mockResolvedValue(undefined);

    await expect(
      subagentGenerator(userDescription, mockConfig, abortSignal),
    ).rejects.toThrow('Invalid response from LLM: missing required fields');
  });
});
