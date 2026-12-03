/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Content } from '@google/genai';
import { BaseLlmClient } from '../core/baseLlmClient.js';
import type { ContentGenerator } from '../core/contentGenerator.js';
import type { Config } from '../config/config.js';
import type { NextSpeakerResponse } from './nextSpeakerChecker.js';
import { checkNextSpeaker } from './nextSpeakerChecker.js';
import { LlmChat } from '../core/llm-chat.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: nextSpeakerChecker.ts の checkNextSpeaker()（モデルの応答後に
// 「次に話すのはユーザーかモデルか」を判定する関数）の単体テスト。
// 本番では packages/core/src/core/client.ts の sendMessageStream() から呼ばれ、結果が 'model' なら
// 自動で「続けて」と送って次ターンを開始する。判定を誤るとエージェントが勝手に話し続けたり、
// 逆に途中で止まったりするため、以下を検証する:
//   - LLM に問い合わせずに結論を出せるケース（履歴が空・最後がユーザー・最後がツール結果）
//   - LLM（サイドクエリ）の回答をそのまま返すケースと、不正な回答・例外時に null を返すケース
//   - 履歴全体をコピーせず、最後の 1 メッセージだけを送る（トークン・性能の節約）こと
// LLM 呼び出しは BaseLlmClient.generateJson を vi.fn() に差し替えて、応答を自由に制御している。

// Mock fs module to prevent actual file system operations during tests
// テスト中に実際のファイルシステム操作が起きないよう、fs モジュールをモックする。
// 【補足】書き込み内容はメモリ上の Map（mockFileSystem）に保存され、読み込みもそこから返す。
// default export と名前付き export の両方を返すのは、`import fs from 'node:fs'` と
// `import { readFileSync } from 'node:fs'` のどちらの書き方にも対応するため（ESM のモック特有の注意点）。
const mockFileSystem = new Map<string, string>();

vi.mock('node:fs', () => {
  const fsModule = {
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn((path: string, data: string) => {
      mockFileSystem.set(path, data);
    }),
    readFileSync: vi.fn((path: string) => {
      if (mockFileSystem.has(path)) {
        return mockFileSystem.get(path);
      }
      throw Object.assign(new Error('ENOENT: no such file or directory'), {
        code: 'ENOENT',
      });
    }),
    existsSync: vi.fn((path: string) => mockFileSystem.has(path)),
    appendFileSync: vi.fn(),
  };

  return {
    default: fsModule,
    ...fsModule,
  };
});

// Mock LlmClient and Config constructor
// LlmClient と Config のコンストラクタをモックする。
// 【補足】vi.mock() はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
// 引数なしの vi.mock は、モジュールの全 export を自動モック（中身が空の vi.fn()）に置き換える。
vi.mock('../core/baseLlmClient.js');
vi.mock('../config/config.js');

describe('checkNextSpeaker', () => {
  let chatInstance: LlmChat;
  let mockConfig: Config;
  let mockBaseLlmClient: BaseLlmClient;
  const abortSignal = new AbortController().signal;
  const promptId = 'test-prompt-id';

  beforeEach(() => {
    vi.resetAllMocks();

    mockBaseLlmClient = new BaseLlmClient(
      {
        generateContent: vi.fn(),
        generateContentStream: vi.fn(),
        embedContent: vi.fn(),
      } as ContentGenerator,
      {} as Config,
    );
    mockBaseLlmClient.generateJson = vi.fn();

    mockConfig = {
      getProjectRoot: vi.fn().mockReturnValue('/test/project/root'),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getModel: () => 'test-model',
      getBaseLlmClient: vi.fn().mockReturnValue(mockBaseLlmClient),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/test/temp'),
      },
    } as unknown as Config;

    // LlmChat will receive the mocked instances via the mocked GoogleGenAI constructor
    // LlmChat は、モック化された GoogleGenAI コンストラクタ経由でモックのインスタンスを受け取る。
    // 【補足】LlmChat 自体は本物を使い、履歴取得メソッド 3 つだけを spyOn で監視・差し替えする。
    // これにより「どの履歴取得メソッドが何回呼ばれたか」を後のテストで検証できる。
    // 【補足】第 3 引数の /* initial history */ は「初期履歴（ここでは空配列）」という意味。
    chatInstance = new LlmChat(mockConfig, {}, [] /* initial history */);

    vi.spyOn(chatInstance, 'getHistory');
    vi.spyOn(chatInstance, 'getHistoryTail');
    vi.spyOn(chatInstance, 'getLastHistoryEntry');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】テスト用の会話履歴をセットするヘルパー。3 つの履歴取得メソッドが同じ履歴に基づく
  // 値を返すようにする。structuredClone で深いコピーを返すのは、本物の実装も複製を返すため。
  function mockChatHistory(history: Content[]): void {
    vi.mocked(chatInstance.getHistory).mockReturnValue(history);
    vi.mocked(chatInstance.getHistoryTail).mockReturnValue(
      history.length > 0 ? [structuredClone(history[history.length - 1]!)] : [],
    );
    vi.mocked(chatInstance.getLastHistoryEntry).mockReturnValue(
      history.length > 0
        ? structuredClone(history[history.length - 1]!)
        : undefined,
    );
  }

  const check = () =>
    checkNextSpeaker(chatInstance, mockConfig, abortSignal, promptId);
  const generateJson = () => mockBaseLlmClient.generateJson as Mock;
  const statementResponse = (): NextSpeakerResponse => ({
    reasoning: 'Model made a statement, awaiting user input.',
    next_speaker: 'user',
  });

  /** The last history entry is a model `text`; the side query resolves `response`. （履歴の最後をモデルの発言 `text` にし、サイドクエリ（generateJson）が `response` を返すよう設定する） */
  function modelSaid(text: string, response: unknown): void {
    mockChatHistory([modelText(text)]);
    generateJson().mockResolvedValue(response);
  }

  // 【補足】履歴が空、または最後がユーザー発言なら、判定するまでもなく null（LLM を呼ばない）。
  it('should return null if history is empty', async () => {
    mockChatHistory([]);
    expect(await check()).toBeNull();
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  it('should return null if the last speaker was the user', async () => {
    mockChatHistory([userText('Hello')]);
    expect(await check()).toBeNull();
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  // 【補足】以下 3 件は、LLM の判定結果がそのまま呼び出し元へ返ることを確認する。
  it("should return { next_speaker: 'model' } when model intends to continue", async () => {
    const mockApiResponse: NextSpeakerResponse = {
      reasoning: 'Model stated it will do something.',
      next_speaker: 'model',
    };
    modelSaid('I will now do something.', mockApiResponse);

    expect(await check()).toEqual(mockApiResponse);
    expect(mockBaseLlmClient.generateJson).toHaveBeenCalledTimes(1);
  });

  it("should return { next_speaker: 'user' } when model asks a question", async () => {
    const mockApiResponse: NextSpeakerResponse = {
      reasoning: 'Model asked a question.',
      next_speaker: 'user',
    };
    modelSaid('What would you like to do?', mockApiResponse);

    expect(await check()).toEqual(mockApiResponse);
  });

  it("should return { next_speaker: 'user' } when model makes a statement", async () => {
    modelSaid('This is a statement.', statementResponse());
    expect(await check()).toEqual(statementResponse());
  });

  // 【補足】LLM 呼び出しが失敗しても例外を外へ投げず null を返す（= 自動続行しない安全側）。
  // console.warn はテスト出力を汚さないよう黙らせている。
  it('should return null if baseLlmClient.generateJson throws an error', async () => {
    const consoleWarnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    mockChatHistory([modelText('Some model output.')]);
    generateJson().mockRejectedValue(new Error('API Error'));

    expect(await check()).toBeNull();
    consoleWarnSpy.mockRestore();
  });

  // 【補足】LLM が返した JSON の形が不正（項目欠落・型違い・想定外の値）なら null。
  // LLM の出力は信用できないため、呼び出し側へ渡す前に検証していることを確認する。
  it('should return null if baseLlmClient.generateJson returns invalid JSON (missing next_speaker)', async () => {
    modelSaid('Some model output.', { reasoning: 'This is incomplete.' });
    expect(await check()).toBeNull();
  });

  it('should return null if baseLlmClient.generateJson returns a non-string next_speaker', async () => {
    modelSaid('Some model output.', {
      reasoning: 'Model made a statement, awaiting user input.',
      next_speaker: 123, // Invalid type （不正な型）
    });
    expect(await check()).toBeNull();
  });

  it('should return null if baseLlmClient.generateJson returns an invalid next_speaker string value', async () => {
    modelSaid('Some model output.', {
      reasoning: 'Model made a statement, awaiting user input.',
      next_speaker: 'neither', // Invalid enum value （列挙値として不正）
    });
    expect(await check()).toBeNull();
  });

  // 【補足】サイドクエリに設定上のモデル名と promptId（ログ・テレメトリの紐付け用）が渡ることを確認。
  it('should call generateJson with the correct parameters', async () => {
    modelSaid('Some model output.', statementResponse());

    await check();

    expect(mockBaseLlmClient.generateJson).toHaveBeenCalled();
    const generateJsonCall = generateJson().mock.calls[0];
    expect(generateJsonCall[0].model).toBe('test-model');
    expect(generateJsonCall[0].promptId).toBe(promptId);
  });

  // 【補足】古い長大な履歴があっても、送るのは「最後のモデル発言 + 判定プロンプト（user）」の 2 件だけ。
  // 履歴全体を送るとトークンを浪費するため。getHistoryTail(1, true) は「整理済み（curated）履歴の末尾 1 件」の意。
  it('should send only the last curated model message to the side query', async () => {
    const oldHistory: Content[] = [
      userText('old user context'.repeat(1000)),
      modelText('old model context'.repeat(1000)),
    ];
    const lastModelMessage: Content = modelText('Some model output.');
    mockChatHistory([...oldHistory, lastModelMessage]);
    generateJson().mockResolvedValue(statementResponse());

    await check();

    const generateJsonCall = generateJson().mock.calls[0];
    expect(generateJsonCall[0].contents).toHaveLength(2);
    expect(generateJsonCall[0].contents[0]).toEqual(lastModelMessage);
    expect(generateJsonCall[0].contents[1]).toMatchObject({
      role: 'user',
    });
    expect(chatInstance.getHistory).not.toHaveBeenCalled();
    expect(chatInstance.getHistoryTail).toHaveBeenCalledWith(1, true);
  });

  // 【補足】ツール結果（functionResponse）は整理済み履歴からは除かれ得るため、加工前（raw）の
  // 最後のエントリ（getLastHistoryEntry）で判定する。ツール結果の直後はモデルが話す番なので、
  // LLM を呼ばずに即 'model' を返すことを検証する。
  it('should use raw last history entry to detect function responses', async () => {
    vi.mocked(chatInstance.getHistoryTail).mockReturnValue([
      content('model', fnCall('read_file', {})),
    ] as Content[]);
    vi.mocked(chatInstance.getLastHistoryEntry).mockReturnValue(
      content(
        'user',
        fnResponse('read_file', { result: 'file content' }),
      ) as Content,
    );

    expect(await check()).toEqual({
      reasoning:
        'The last message was a function response, so the model should speak next.',
      next_speaker: 'model',
    });
    expect(chatInstance.getHistory).not.toHaveBeenCalled();
    expect(chatInstance.getHistoryTail).not.toHaveBeenCalled();
    expect(chatInstance.getLastHistoryEntry).toHaveBeenCalledTimes(1);
    expect(mockBaseLlmClient.generateJson).not.toHaveBeenCalled();
  });

  // 【補足】最後の 1 件を見るためだけに履歴全体（getHistory）を複製しない＝性能上の回帰防止テスト。
  it('should avoid cloning comprehensive history just to inspect the last message', async () => {
    mockChatHistory([userText('Hello'), modelText('Some model output.')]);
    generateJson().mockResolvedValue(statementResponse());

    await check();

    expect(chatInstance.getHistory).not.toHaveBeenCalled();
    expect(chatInstance.getHistoryTail).toHaveBeenCalledTimes(1);
    expect(chatInstance.getHistoryTail).toHaveBeenCalledWith(1, true);
    expect(chatInstance.getLastHistoryEntry).toHaveBeenCalledTimes(1);
  });
});
