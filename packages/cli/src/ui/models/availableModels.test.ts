/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./availableModels.ts（/model 選択ダイアログなどで使う
// 「認証方式ごとに選べるモデル一覧」を返す関数群）の単体テスト。
// - getFilteredQwenModels: Qwen OAuth 用の固定モデル一覧（現在は coder-model のみ）
// - getOpenAIAvailableModelFromEnv: 環境変数 OPENAI_MODEL からモデルを 1 件作る
// - getAvailableModelsForAuthType: Config（モデルレジストリ）があればそれを優先し、
//   無ければ認証方式ごとの既定（固定一覧や環境変数）にフォールバックする
// 環境変数を書き換えるテストは process.env を毎回コピーして差し替え、後で元に戻す。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  getAvailableModelsForAuthType,
  getFilteredQwenModels,
  getOpenAIAvailableModelFromEnv,
} from './availableModels.js';
import { AuthType, type Config } from '@qwen-code/qwen-code-core';

describe('availableModels', () => {
  // 【補足】Qwen OAuth 用モデルが coder-model 1 件のみで、画像入力（vision）対応であることを検証。
  describe('Qwen models', () => {
    const qwenModels = getFilteredQwenModels();

    it('should include only coder-model', () => {
      expect(qwenModels.length).toBe(1);
      expect(qwenModels[0].id).toBe('coder-model');
    });

    it('should have coder-model with vision capability', () => {
      const coderModel = qwenModels[0];
      expect(coderModel.isVision).toBe(true);
    });
  });

  describe('getFilteredQwenModels', () => {
    it('should return coder-model with vision capability', () => {
      const models = getFilteredQwenModels();
      expect(models.length).toBe(1);
      expect(models[0].id).toBe('coder-model');
      expect(models[0].isVision).toBe(true);
    });
  });

  // 【補足】OPENAI_MODEL 環境変数からモデルを作る処理（未設定なら null、前後空白は除去）を検証。
  describe('getOpenAIAvailableModelFromEnv', () => {
    const originalEnv = process.env;

    // 【補足】各テストが環境変数を自由に変えられるよう、浅いコピーに差し替える。
    // afterEach で元のオブジェクトに戻し、他テストへの影響を防ぐ。
    beforeEach(() => {
      process.env = { ...originalEnv };
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    it('should return null when OPENAI_MODEL is not set', () => {
      delete process.env['OPENAI_MODEL'];
      expect(getOpenAIAvailableModelFromEnv()).toBeNull();
    });

    it('should return model from OPENAI_MODEL env var', () => {
      process.env['OPENAI_MODEL'] = 'gpt-4-turbo';
      const model = getOpenAIAvailableModelFromEnv();
      expect(model?.id).toBe('gpt-4-turbo');
      expect(model?.label).toBe('gpt-4-turbo');
    });

    it('should trim whitespace from env var', () => {
      process.env['OPENAI_MODEL'] = '  gpt-4  ';
      const model = getOpenAIAvailableModelFromEnv();
      expect(model?.id).toBe('gpt-4');
    });
  });

  describe('getAvailableModelsForAuthType', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = { ...originalEnv };
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    // 【補足】Config なしの qwen-oauth では固定一覧（coder-model）を返すことを検証。
    it('should return hard-coded qwen models for qwen-oauth', () => {
      const models = getAvailableModelsForAuthType(AuthType.QWEN_OAUTH);
      expect(models.length).toBe(1);
      expect(models[0].id).toBe('coder-model');
      expect(models[0].isVision).toBe(true);
    });

    // 【補足】Config があればレジストリの一覧を使い、画像生成専用（imageOnly）モデルは除外し、
    // CLI 用の形式（authType などを落とした形）に変換して返すことを検証。
    it('should use config models for qwen-oauth when config is provided', () => {
      const mockConfig = {
        getAvailableModelsForAuthType: vi.fn().mockReturnValue([
          {
            id: 'custom',
            label: 'Custom',
            description: 'Custom model',
            authType: AuthType.QWEN_OAUTH,
            isVision: false,
          },
          {
            id: 'image',
            label: 'Image',
            authType: AuthType.QWEN_OAUTH,
            imageOnly: true,
          },
        ]),
      } as unknown as Config;

      const models = getAvailableModelsForAuthType(
        AuthType.QWEN_OAUTH,
        mockConfig,
      );
      expect(models).toEqual([
        {
          id: 'custom',
          label: 'Custom',
          description: 'Custom model',
          isVision: false,
        },
      ]);
    });

    // 【補足】【注意】この it 内では、import した関数と同名のローカル変数
    // getAvailableModelsForAuthType（モック関数）を宣言しているため、下の呼び出しは
    // 実装ではなくモック自身を呼んでいる（変数のシャドーイング）。結果としてこのテストは
    // 実装の分岐を通っていない【推測: 意図しない書き方】。
    it('should use config.getAvailableModels for openai authType when available', () => {
      const mockModels = [
        {
          id: 'gpt-4',
          label: 'GPT-4',
          description: 'Test',
          authType: AuthType.USE_OPENAI,
          isVision: false,
        },
      ];
      const getAvailableModelsForAuthType = vi.fn().mockReturnValue(mockModels);
      const mockConfigWithMethod = {
        // Prefer the newer API when available.
        // 日本語: 新しい API があればそちらを優先する。
        getAvailableModelsForAuthType,
      };

      const models = getAvailableModelsForAuthType(
        AuthType.USE_OPENAI,
        mockConfigWithMethod as unknown as Config,
      );

      expect(getAvailableModelsForAuthType).toHaveBeenCalled();
      expect(models[0].id).toBe('gpt-4');
    });

    // 【補足】【注意: 実装との差異】テスト名は「Config が空を返したら環境変数にフォールバック」だが、
    // 実装は Config が渡されていれば（空でも例外でも）環境変数を見ずに [] を返し、
    // テストも [] を期待している。名前より期待値の方が現在の仕様を表している。
    it('should fallback to env var for openai when config returns empty', () => {
      process.env['OPENAI_MODEL'] = 'fallback-model';
      const mockConfig = {
        getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
      } as unknown as Config;

      const models = getAvailableModelsForAuthType(
        AuthType.USE_OPENAI,
        mockConfig,
      );

      expect(models).toEqual([]);
    });

    // 【補足】Config が例外を投げても（レジストリ未初期化など）落ちずに [] を返すことを検証。
    // テスト名の「env にフォールバック」は上と同様に実際の挙動とは異なる。
    it('should fallback to env var for openai when config throws', () => {
      process.env['OPENAI_MODEL'] = 'fallback-model';
      const mockConfig = {
        getAvailableModelsForAuthType: vi.fn().mockImplementation(() => {
          throw new Error('Registry not initialized');
        }),
      } as unknown as Config;

      const models = getAvailableModelsForAuthType(
        AuthType.USE_OPENAI,
        mockConfig,
      );

      expect(models).toEqual([]);
    });

    // 【補足】Config なしの OpenAI 系（Chat Completions / Responses API）は OPENAI_MODEL を使い、
    // 環境変数も無ければ空配列、対象外の認証方式（Gemini）も空配列になることを検証。
    it('should return env model for openai without config', () => {
      process.env['OPENAI_MODEL'] = 'gpt-4-turbo';
      const models = getAvailableModelsForAuthType(AuthType.USE_OPENAI);
      expect(models[0].id).toBe('gpt-4-turbo');
    });

    it('should return env model for openai responses without config', () => {
      process.env['OPENAI_MODEL'] = 'gpt-5';
      process.env['OPENAI_API_KEY'] = 'test-key';
      const models = getAvailableModelsForAuthType(
        AuthType.USE_OPENAI_RESPONSES,
      );
      expect(models[0].id).toBe('gpt-5');
    });

    it('should return empty array for openai without config or env', () => {
      delete process.env['OPENAI_MODEL'];
      const models = getAvailableModelsForAuthType(AuthType.USE_OPENAI);
      expect(models).toEqual([]);
    });

    it('should return empty array for other auth types', () => {
      const models = getAvailableModelsForAuthType(AuthType.USE_GEMINI);
      expect(models).toEqual([]);
    });
  });
});
