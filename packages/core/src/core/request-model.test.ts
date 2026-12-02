/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../utils/auth-type.js';
import { retryContext } from '../utils/retryContext.js';
import { getSystemPromptModel } from './request-model.js';

// 【補足】このファイルの役割: request-model.ts の getSystemPromptModel()（システムプロンプト選択に使う
// モデル名の決定）を認証方式ごとに検証するユニットテスト。
// getSystemPromptModel() は packages/core/src/core/client.ts・llm-chat.ts から呼ばれ、ここで返す名前によって
// モデル別のシステムプロンプトが選ばれる。上書き規則が崩れると、実際に送るモデルと異なるプロンプトが使われてしまう。
// 各ケースの入力の意味: model=設定上のモデル名、samplingParams.model / extra_body.model=送信時の上書き、
// 第 2 引数 'requested'=呼び出し側が要求したモデル名。

describe('getSystemPromptModel', () => {
  // 【補足】OpenAI 互換 / Qwen OAuth 認証では、実際に送るモデル名（getRequestModel と同じ規則）を使う。
  // samplingParams と extra_body の両方に model がある場合は extra_body（'wire'）が優先されることを確認する。
  // `it.each([...])` は配列の各要素でテストを繰り返す構文で、タイトルの %s に要素が埋め込まれる
  // （JUnit の @ParameterizedTest + @ValueSource に相当）。
  it.each([AuthType.USE_OPENAI, AuthType.QWEN_OAUTH])(
    'follows Chat override precedence for %s',
    (authType) => {
      expect(
        getSystemPromptModel(
          {
            authType,
            model: 'configured',
            samplingParams: { model: 'sampling' },
            extra_body: { model: 'wire' },
          },
          'requested',
        ),
      ).toBe('wire');
    },
  );

  // 【補足】Anthropic / OpenAI Responses 認証では、上書きや要求モデル名に関係なく設定上のモデル名を返すことを確認する。
  it.each([AuthType.USE_ANTHROPIC, AuthType.USE_OPENAI_RESPONSES])(
    'uses the configured wire model for %s',
    (authType) => {
      expect(
        getSystemPromptModel({ authType, model: 'configured' }, 'requested'),
      ).toBe('configured');
    },
  );

  // 【補足】Gemini / Vertex AI 認証では上書き機能が無効で、extra_body.model があっても
  // 呼び出し側が要求したモデル名（'requested'）をそのまま使うことを確認する。
  it.each([AuthType.USE_GEMINI, AuthType.USE_VERTEX_AI])(
    'preserves the request model for %s',
    (authType) => {
      expect(
        getSystemPromptModel(
          { authType, model: 'configured', extra_body: { model: 'ignored' } },
          'requested',
        ),
      ).toBe('requested');
    },
  );

  // 【補足】Qwen サブスクリプション認証の特殊規則を 3 段階で確認する。
  // 1. samplingParams.model だけでは上書きされない（'requested' のまま）
  // 2. extra_body.model があればそれ（'wire'）を使う
  // 3. retryContext.run() で singleAttempt=true の文脈（AsyncLocalStorage）内では上書きを適用しない
  //    （Mod の補完リクエストなど、呼び出し側の指定をそのまま使うべき場面を想定）
  it('follows subscription extra-body overrides without sampling overrides', () => {
    const generation = {
      authType: AuthType.QWEN_SUBSCRIPTION,
      model: 'configured',
      samplingParams: { model: 'sampling' },
    };
    expect(getSystemPromptModel(generation, 'requested')).toBe('requested');
    expect(
      getSystemPromptModel(
        { ...generation, extra_body: { model: 'wire' } },
        'requested',
      ),
    ).toBe('wire');
    expect(
      retryContext.run(
        {
          attempt: 1,
          retryTotalDelayMs: 0,
          requestSetupMs: 0,
          singleAttempt: true,
        },
        () =>
          getSystemPromptModel(
            { ...generation, extra_body: { model: 'wire' } },
            'requested',
          ),
      ),
    ).toBe('requested');
  });
});
