/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import type { Config } from '../config/config.js';
import { runSideQuery } from './sideQuery.js';

// 【補足】このファイルの役割: sideQuery.ts の runSideQuery()（メイン会話とは別に、セッションタイトル生成・
// 履歴圧縮・権限分類などの補助目的で LLM を 1 回だけ呼ぶ共通ヘルパー）の単体テスト。
// 実際の LLM には接続せず、BaseLlmClient と Config をモックに差し替えて
// 「runSideQuery が下位クライアントへ正しい引数を渡すか」「応答を正しく検証・返却するか」を見る。
// 2 つのモードを分けて検証している:
//   - JSON モード（schema あり）: generateJson を呼び、応答をスキーマ検証する
//   - テキストモード（schema なし）: generateText を呼び、{ text, usage } を返す
// 共通して確認する仕様: 高速モデル（fastModel）優先、思考出力（thinking）の既定 OFF、
// 出力言語設定ファイルの内容を systemInstruction へ追記、maxAttempts 等の任意項目は
// 指定されたときだけ渡す、下位クライアントの例外はそのまま伝播させる。

describe('runSideQuery', () => {
  let mockBaseLlmClient: BaseLlmClient;
  let mockConfig: Config;
  let abortController: AbortController;

  // 【補足】各テストの前にモックを作り直す。`as unknown as BaseLlmClient` は、必要なメソッドだけ持つ
  // オブジェクトを型チェックを迂回して本物の型として扱うための TypeScript のキャスト
  // （Java と違い構造的型付けなので、テストでは部分的なオブジェクトで十分）。
  // 既定では getFastModel は undefined（高速モデル未設定）、出力言語ファイルも無しにしておく。
  beforeEach(() => {
    abortController = new AbortController();
    mockBaseLlmClient = {
      generateJson: vi.fn(),
      generateText: vi.fn(),
    } as unknown as BaseLlmClient;
    mockConfig = {
      getBaseLlmClient: vi.fn().mockReturnValue(mockBaseLlmClient),
      getModel: vi.fn().mockReturnValue('main-model'),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;
  });

  // 【補足】JSON モード: 構造化出力を期待する呼び出し（例: 次の発話者判定、権限分類）。
  describe('JSON mode (schema present)', () => {
    // 【補足】既定ポリシーの確認: 高速モデル未設定ならメインモデルを使い、promptId は
    // 'side-query:<purpose>' 形式で自動生成され、思考出力は includeThoughts:false で無効化される。
    // expect.objectContaining は「指定したキーだけ一致すればよい」部分一致の matcher。
    it('routes through BaseLlmClient.generateJson with default policy', async () => {
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        decision: 'user',
      });

      const result = await runSideQuery<{ decision: string }>(mockConfig, {
        purpose: 'next-speaker',
        contents: [{ role: 'user', parts: [{ text: 'Who speaks next?' }] }],
        schema: {
          type: 'object',
          properties: { decision: { type: 'string' } },
          required: ['decision'],
        },
        abortSignal: abortController.signal,
      });

      expect(result).toEqual({ decision: 'user' });
      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'main-model',
          promptId: 'side-query:next-speaker',
          abortSignal: abortController.signal,
          config: expect.objectContaining({
            thinkingConfig: { includeThoughts: false },
          }),
        }),
      );
    });

    // 【補足】補助的な問い合わせは速さ・コスト優先なので、高速モデルが設定されていればそちらを使う。
    it('prefers fastModel when available', async () => {
      vi.mocked(mockConfig.getFastModel).mockReturnValue('fast-model');
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({ ok: true });

      await runSideQuery<{ ok: boolean }>(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        abortSignal: abortController.signal,
      });

      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'fast-model' }),
      );
    });

    // 【補足】優先順位: 呼び出し元の明示指定 model > fastModel > メインモデル。
    it('explicit model override beats fastModel', async () => {
      vi.mocked(mockConfig.getFastModel).mockReturnValue('fast-model');
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({ ok: true });

      await runSideQuery<{ ok: boolean }>(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        abortSignal: abortController.signal,
        model: 'override-model',
      });

      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'override-model' }),
      );
    });

    it('explicit thinkingConfig overrides the helper default', async () => {
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({ ok: true });

      await runSideQuery<{ ok: boolean }>(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        abortSignal: abortController.signal,
        config: { thinkingConfig: { includeThoughts: true } },
      });

      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            thinkingConfig: { includeThoughts: true },
          }),
        }),
      );
    });

    // 【補足】promptId はログやテレメトリで呼び出しを識別するための ID。指定があれば上書きしない。
    it('preserves caller-supplied promptId when provided', async () => {
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({ ok: true });

      await runSideQuery<{ ok: boolean }>(mockConfig, {
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        abortSignal: abortController.signal,
        promptId: 'legacy-id',
      });

      expect(mockBaseLlmClient.generateJson).toHaveBeenCalledWith(
        expect.objectContaining({ promptId: 'legacy-id' }),
      );
    });

    // 【補足】ユーザーが出力言語（例: 中国語）を設定している場合、その指示ファイルの中身が
    // systemInstruction に追記されることを、実際に一時ディレクトリへファイルを書いて確認する。
    // これがないとセッションタイトルなどユーザーに見える文字列が設定言語にならない。
    // finally で一時ディレクトリを必ず削除する（Java の try-finally と同じ）。
    it('adds the configured output language to JSON side queries', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'qwen-side-query-'));
      try {
        const outputLanguagePath = path.join(dir, 'output-language.md');
        await writeFile(outputLanguagePath, '请始终用中文回答用户可见文本。');
        vi.mocked(mockConfig.getOutputLanguageFilePath).mockReturnValue(
          outputLanguagePath,
        );
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          title: '测试标题',
        });

        await runSideQuery<{ title: string }>(mockConfig, {
          purpose: 'session-title',
          contents: [{ role: 'user', parts: [{ text: 'title please' }] }],
          schema: {
            type: 'object',
            properties: { title: { type: 'string' } },
            required: ['title'],
          },
          abortSignal: abortController.signal,
          systemInstruction: 'Generate a short title.',
        });

        const callArg = vi.mocked(mockBaseLlmClient.generateJson).mock
          .calls[0][0];
        expect(callArg.systemInstruction).toContain('Generate a short title.');
        expect(callArg.systemInstruction).toContain(
          '请始终用中文回答用户可见文本。',
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    // 【補足】権限分類のような内部判定用の呼び出しでは、言語指示が判定結果に影響しないよう
    // skipOutputLanguagePreference で追記を止められる。systemInstruction が元のまま（toBe）であることを見る。
    it('skips output language when skipOutputLanguagePreference is true', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'qwen-side-query-'));
      try {
        const outputLanguagePath = path.join(dir, 'output-language.md');
        await writeFile(outputLanguagePath, '请始终用中文回答用户可见文本。');
        vi.mocked(mockConfig.getOutputLanguageFilePath).mockReturnValue(
          outputLanguagePath,
        );
        vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
          title: '测试标题',
        });

        await runSideQuery<{ title: string }>(mockConfig, {
          purpose: 'permission_classifier_stage1',
          contents: [{ role: 'user', parts: [{ text: 'classify' }] }],
          schema: {
            type: 'object',
            properties: { title: { type: 'string' } },
            required: ['title'],
          },
          abortSignal: abortController.signal,
          systemInstruction: 'Classify this request.',
          skipOutputLanguagePreference: true,
        });

        const callArg = vi.mocked(mockBaseLlmClient.generateJson).mock
          .calls[0][0];
        expect(callArg.systemInstruction).toBe('Classify this request.');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    // 【補足】LLM の応答は必ずしもスキーマどおりとは限らない（ここでは必須の decision が欠落）。
    // 型パラメータは実行時に検証されないため、SchemaValidator で検証して例外にすることを確認する。
    it('throws when the response does not satisfy the schema', async () => {
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        status: 'ok',
      });

      await expect(
        runSideQuery<{ status: string; decision: string }>(mockConfig, {
          contents: [{ role: 'user', parts: [{ text: 'q' }] }],
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              decision: { type: 'string' },
            },
            required: ['status', 'decision'],
          },
          abortSignal: abortController.signal,
        }),
      ).rejects.toThrow('Invalid side query response:');
    });

    // 【補足】スキーマでは表せない条件（空文字禁止など）は validate コールバックで追加検証できる。
    // null を返せば合格、文字列を返せばそれがエラーメッセージになる。
    it('throws when custom validation fails', async () => {
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({
        status: '',
      });

      await expect(
        runSideQuery<{ status: string }>(mockConfig, {
          contents: [{ role: 'user', parts: [{ text: 'q' }] }],
          schema: {
            type: 'object',
            properties: { status: { type: 'string' } },
            required: ['status'],
          },
          abortSignal: abortController.signal,
          validate: (response) =>
            response.status.trim().length === 0
              ? 'Status must be non-empty'
              : null,
        }),
      ).rejects.toThrow('Status must be non-empty');
    });

    // 【補足】リトライ回数などの任意項目は、指定時のみ渡し、未指定時はキー自体を渡さない
    // （undefined を明示的に渡すと下位クライアントの既定値を上書きしてしまう恐れがあるため）。
    // mock.calls.at(-1) は最後の呼び出しの引数を取る（at(-1) は配列末尾の要素）。
    it('forwards maxAttempts when provided, omits it otherwise', async () => {
      vi.mocked(mockBaseLlmClient.generateJson).mockResolvedValue({ ok: true });
      const baseOptions = {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        abortSignal: abortController.signal,
      };

      await runSideQuery<{ ok: boolean }>(mockConfig, {
        ...baseOptions,
        maxAttempts: 1,
        boundedRetries: true,
      });
      expect(mockBaseLlmClient.generateJson).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxAttempts: 1, boundedRetries: true }),
      );

      await runSideQuery<{ ok: boolean }>(mockConfig, baseOptions);
      const lastCall = vi
        .mocked(mockBaseLlmClient.generateJson)
        .mock.calls.at(-1)?.[0];
      expect(lastCall).toBeDefined();
      expect(lastCall as object).not.toHaveProperty('maxAttempts');
      expect(lastCall as object).not.toHaveProperty('boundedRetries');
    });

    // 【補足】API エラー（例: 503）は握りつぶさず同じ Error オブジェクトのまま呼び出し元へ伝わる
    // （toBe は参照の同一性を比較する。Java の == に相当）。
    it('propagates rejections from generateJson', async () => {
      const apiError = new Error('upstream 503');
      vi.mocked(mockBaseLlmClient.generateJson).mockRejectedValue(apiError);

      await expect(
        runSideQuery<{ ok: boolean }>(mockConfig, {
          contents: [{ role: 'user', parts: [{ text: 'q' }] }],
          schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
          abortSignal: abortController.signal,
        }),
      ).rejects.toBe(apiError);
    });
  });

  // 【補足】テキストモード: 自由文を返す呼び出し（例: セッション要約、履歴圧縮、ツール使用の要約）。
  describe('text mode (no schema)', () => {
    // 【補足】generateText の戻り値（本文とトークン使用量）を設定するヘルパー。
    // withUsage=false で使用量メタデータが無い応答も再現できる。
    function mockTextResult(text: string, withUsage = true) {
      vi.mocked(mockBaseLlmClient.generateText).mockResolvedValue({
        text,
        usage: withUsage
          ? {
              promptTokenCount: 10,
              candidatesTokenCount: 5,
              totalTokenCount: 15,
            }
          : undefined,
      });
    }

    it('routes through BaseLlmClient.generateText and returns { text, usage }', async () => {
      mockTextResult('hello world');

      const result = await runSideQuery(mockConfig, {
        purpose: 'session-recap',
        contents: [{ role: 'user', parts: [{ text: 'recap please' }] }],
        systemInstruction: 'You are a recap generator.',
        abortSignal: abortController.signal,
      });

      expect(result).toEqual({
        text: 'hello world',
        usage: expect.objectContaining({ totalTokenCount: 15 }),
      });
      expect(mockBaseLlmClient.generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          contents: [{ role: 'user', parts: [{ text: 'recap please' }] }],
          model: 'main-model',
          systemInstruction: 'You are a recap generator.',
          abortSignal: abortController.signal,
          promptId: 'side-query:session-recap',
          config: expect.objectContaining({
            thinkingConfig: { includeThoughts: false },
          }),
        }),
      );
    });

    // 【補足】履歴圧縮のような長い出力ではストリーミング受信を選べる。指定時のみ stream:true が渡る。
    it('forwards stream:true to generateText when opted in', async () => {
      mockTextResult('streamed');

      await runSideQuery(mockConfig, {
        purpose: 'chat-compression',
        contents: [{ role: 'user', parts: [{ text: 'summarize' }] }],
        abortSignal: abortController.signal,
        stream: true,
      });

      expect(mockBaseLlmClient.generateText).toHaveBeenCalledWith(
        expect.objectContaining({ stream: true }),
      );
    });

    // 【補足】未指定時は stream キー自体を渡さない（既存の呼び出し方との後方互換性のため）。
    it('omits stream from the generateText call when not set (backward-compat)', async () => {
      mockTextResult('ok');

      await runSideQuery(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
      });

      const callArg = vi.mocked(mockBaseLlmClient.generateText).mock
        .calls[0][0];
      expect(callArg).not.toHaveProperty('stream');
    });

    it('prefers fastModel when available', async () => {
      vi.mocked(mockConfig.getFastModel).mockReturnValue('fast-model');
      mockTextResult('ok');

      await runSideQuery(mockConfig, {
        purpose: 'recap',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
      });

      expect(mockBaseLlmClient.generateText).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'fast-model' }),
      );
    });

    it('exposes usageMetadata even when undefined', async () => {
      mockTextResult('no usage', false);

      const result = await runSideQuery(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
      });

      expect(result.usage).toBeUndefined();
    });

    // 【補足】テキストモードの validate には応答本文が渡され、エラー文字列を返すと例外になる。
    it('passes validate the text and throws on failure', async () => {
      mockTextResult('too short');

      const validate = vi.fn((text: string): string | null =>
        text.length < 20 ? 'too short' : null,
      );

      await expect(
        runSideQuery(mockConfig, {
          purpose: 'p',
          contents: [{ role: 'user', parts: [{ text: 'q' }] }],
          abortSignal: abortController.signal,
          validate,
        }),
      ).rejects.toThrow('too short');
      expect(validate).toHaveBeenCalledWith('too short');
    });

    it('explicit thinkingConfig.includeThoughts:true overrides default', async () => {
      mockTextResult('reasoning enabled');

      await runSideQuery(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
        config: { thinkingConfig: { includeThoughts: true } },
      });

      expect(mockBaseLlmClient.generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            thinkingConfig: { includeThoughts: true },
          }),
        }),
      );
    });

    // 【補足】サイドクエリはメイン会話のシステムプロンプトを流用しない。渡された指示がそのまま使われる。
    it('passes systemInstruction through unchanged (no main-prompt fallback)', async () => {
      mockTextResult('ok');

      await runSideQuery(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
        systemInstruction: 'custom side query prompt',
      });

      expect(mockBaseLlmClient.generateText).toHaveBeenCalledWith(
        expect.objectContaining({
          systemInstruction: 'custom side query prompt',
        }),
      );
    });

    it('adds the configured output language to text side queries', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'qwen-side-query-'));
      try {
        const outputLanguagePath = path.join(dir, 'output-language.md');
        await writeFile(outputLanguagePath, 'Respond in Spanish.');
        vi.mocked(mockConfig.getOutputLanguageFilePath).mockReturnValue(
          outputLanguagePath,
        );
        mockTextResult('ok');

        await runSideQuery(mockConfig, {
          purpose: 'tool-use-summary',
          contents: [{ role: 'user', parts: [{ text: 'summarize tool use' }] }],
          abortSignal: abortController.signal,
          systemInstruction: 'Summarize the tool batch.',
        });

        const callArg = vi.mocked(mockBaseLlmClient.generateText).mock
          .calls[0][0];
        expect(callArg.systemInstruction).toContain(
          'Summarize the tool batch.',
        );
        expect(callArg.systemInstruction).toContain('Respond in Spanish.');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('omits systemInstruction when caller does not provide one', async () => {
      mockTextResult('ok');

      await runSideQuery(mockConfig, {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
      });

      const callArg = vi.mocked(mockBaseLlmClient.generateText).mock
        .calls[0][0];
      expect(callArg.systemInstruction).toBeUndefined();
    });

    it('forwards maxAttempts when provided, omits it otherwise', async () => {
      mockTextResult('ok');
      const baseOptions = {
        purpose: 'p',
        contents: [{ role: 'user', parts: [{ text: 'q' }] }],
        abortSignal: abortController.signal,
      };

      await runSideQuery(mockConfig, { ...baseOptions, maxAttempts: 1 });
      expect(mockBaseLlmClient.generateText).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxAttempts: 1 }),
      );

      await runSideQuery(mockConfig, baseOptions);
      const lastCall = vi
        .mocked(mockBaseLlmClient.generateText)
        .mock.calls.at(-1)?.[0];
      expect(lastCall).toBeDefined();
      expect(lastCall as object).not.toHaveProperty('maxAttempts');
    });

    it('propagates rejections from generateText', async () => {
      const apiError = new Error('upstream 503');
      vi.mocked(mockBaseLlmClient.generateText).mockRejectedValue(apiError);

      await expect(
        runSideQuery(mockConfig, {
          purpose: 'p',
          contents: [{ role: 'user', parts: [{ text: 'q' }] }],
          abortSignal: abortController.signal,
        }),
      ).rejects.toBe(apiError);
    });
  });
});
