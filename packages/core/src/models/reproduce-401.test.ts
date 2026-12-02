/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reproduction and regression tests for persistent 401 after API key change.
 *
 * Issues: #5979, #6129, #3417, #6283
 *
 * Scenarios:
 * 1. `.env` file shadows settings.env new key after restart
 * 2. Model switch changes envKey → apiKey becomes undefined
 * 3. Empty-string env var blocks settings.env (fixed: settings.env now
 *    overrides empty-string values)
 *
 * 日本語
 * API キーを変更した後も 401 エラーが続く事象の再現と回帰テストです。関連する課題は #5979、#6129、#3417、#6283 です。
 * 1. 再起動後、.env ファイルの値が settings.env の新しいキーより優先される。
 * 2. モデル切り替えで envKey が変わり、apiKey が undefined になる。
 * 3. 空文字列の環境変数が settings.env の適用を妨げる。修正後、settings.env は空文字列を上書きします。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ModelsConfig } from './modelsConfig.js';
import { AuthType } from '../core/contentGenerator.js';
import type { ModelProvidersConfig } from './types.js';

const debugLoggerDebug = vi.hoisted(() => vi.fn());

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: debugLoggerDebug,
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}));

describe('Persistent 401 reproduction — issue #5979 / #6129 / #6283', () => {
  const ENV_KEY_DASHSCOPE = 'TEST_DASHSCOPE_API_KEY_REPRO';
  const ENV_KEY_TOKEN_PLAN = 'TEST_TOKEN_PLAN_API_KEY_REPRO';

  beforeEach(() => {
    debugLoggerDebug.mockClear();
    delete process.env[ENV_KEY_DASHSCOPE];
    delete process.env[ENV_KEY_TOKEN_PLAN];
  });

  afterEach(() => {
    delete process.env[ENV_KEY_DASHSCOPE];
    delete process.env[ENV_KEY_TOKEN_PLAN];
  });

  /**
   * Scenario 1: `.env` file stale key shadows settings.env new key.
   *
   * This scenario is a loadEnvironment-layer issue (tested separately in
   * settings.test.ts). At the ModelsConfig layer, we verify that
   * applyResolvedModelDefaults reads whatever is in process.env — if
   * process.env has the old key, that's what gets used.
   *
   * 日本語
   * シナリオ1。古いキーを持つ `.env` ファイルが settings.env の新しいキーより優先されます。
   * これは loadEnvironment 層の問題で、settings.test.ts で別にテストします。ModelsConfig の層では、applyResolvedModelDefaults が process.env にある値をそのまま読むことを確認します。process.env に古いキーがあれば、それが使われます。
   */
  it('uses the value from process.env even when it differs from settings.env', async () => {
    const OLD_KEY = 'sk-old-expired-key';

    // Simulate .env file loading old value into process.env before
    // settings.env had a chance to override it
    //
    // 日本語
    // settings.env が上書きする前に、
    // .env ファイルから古い値を process.env に読み込む状態を再現します。
    process.env[ENV_KEY_DASHSCOPE] = OLD_KEY;

    const modelProvidersConfig: ModelProvidersConfig = {
      openai: [
        {
          id: 'qwen3-coder',
          name: 'Qwen3 Coder',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          envKey: ENV_KEY_DASHSCOPE,
        },
      ],
    };

    const modelsConfig = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig,
    });

    await modelsConfig.switchModel(AuthType.USE_OPENAI, 'qwen3-coder');

    const gc = modelsConfig.getGenerationConfig();
    // ModelsConfig always reads from process.env — if the env var layer
    // let a stale key through, it propagates here.
    //
    // 日本語
    // ModelsConfig は常に process.env から読み取ります。
    // 環境変数の層で古いキーが通れば、ここまで伝わります。
    expect(gc.apiKey).toBe(OLD_KEY);
    expect(debugLoggerDebug).not.toHaveBeenCalled();
  });

  /**
   * Scenario 2: Model switch changes envKey → apiKey becomes undefined.
   *
   * This is by-design behavior (different providers need different keys),
   * but the debug log added in the fix now tells users WHICH envKey is
   * expected.
   *
   * 日本語
   * シナリオ2。モデル切り替えで envKey が変わり、apiKey が undefined になります。
   * プロバイダーごとに異なるキーが必要なため、仕様どおりの挙動です。ただし、修正で追加したデバッグログが、期待する envKey をユーザーに示します。
   */
  it('loses apiKey when switching to model with different envKey', async () => {
    process.env[ENV_KEY_DASHSCOPE] = 'sk-dashscope-valid';

    const modelProvidersConfig: ModelProvidersConfig = {
      openai: [
        {
          id: 'qwen3-coder',
          name: 'Qwen3 Coder (DashScope)',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          envKey: ENV_KEY_DASHSCOPE,
        },
        {
          id: 'qwen3-coder-tp',
          name: 'Qwen3 Coder (Token Plan)',
          baseUrl:
            'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          envKey: ENV_KEY_TOKEN_PLAN,
        },
      ],
    };

    const modelsConfig = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig,
    });

    await modelsConfig.switchModel(AuthType.USE_OPENAI, 'qwen3-coder');
    expect(modelsConfig.getGenerationConfig().apiKey).toBe(
      'sk-dashscope-valid',
    );

    await modelsConfig.switchModel(AuthType.USE_OPENAI, 'qwen3-coder-tp');

    const gc = modelsConfig.getGenerationConfig();
    expect(gc.apiKey).toBeUndefined();
    expect(gc.model).toBe('qwen3-coder-tp');
    expect(debugLoggerDebug).toHaveBeenCalledWith(
      expect.stringContaining(
        `process.env["${ENV_KEY_TOKEN_PLAN}"] is not set`,
      ),
    );
  });

  /**
   * Scenario 3 (FIXED): Empty-string env var no longer blocks apiKey.
   *
   * Before fix: empty string in process.env → Object.hasOwn returns true →
   *   settings.env skipped → apiKey undefined → 401.
   * After fix: loadEnvironment treats empty-string as unset → settings.env
   *   fills the gap. At the ModelsConfig layer, empty-string is still
   *   falsy and applyResolvedModelDefaults correctly skips it.
   *
   * 日本語
   * シナリオ3（修正済み）。空文字列の環境変数で apiKey の設定が阻まれなくなりました。
   * 修正前は process.env の空文字列に対して Object.hasOwn が true となり、settings.env を飛ばして apiKey が undefined になり、401 が返りました。
   * 修正後は loadEnvironment が空文字列を未設定として扱い、settings.env で補います。ModelsConfig の層では空文字列は引き続き偽として扱われ、applyResolvedModelDefaults は正しく飛ばします。
   */
  it('treats empty-string env var as unset (apiKey stays undefined at model layer)', async () => {
    process.env[ENV_KEY_DASHSCOPE] = '';

    const modelProvidersConfig: ModelProvidersConfig = {
      openai: [
        {
          id: 'qwen3-coder',
          name: 'Qwen3 Coder',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          envKey: ENV_KEY_DASHSCOPE,
        },
      ],
    };

    const modelsConfig = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig,
    });

    await modelsConfig.switchModel(AuthType.USE_OPENAI, 'qwen3-coder');

    const gc = modelsConfig.getGenerationConfig();
    // Empty string is falsy → applyResolvedModelDefaults `if (apiKey)` skips it.
    // With the loadEnvironment fix, settings.env would have filled process.env
    // before we get here, but at the ModelsConfig layer this test only sees
    // what process.env contains right now (empty string).
    //
    // 日本語
    // 空文字列は偽として評価されるため、applyResolvedModelDefaults の `if (apiKey)` では読み飛ばします。
    // loadEnvironment の修正が適用されると、この時点までに settings.env が process.env の値を補います。
    // ここでは ModelsConfig の層をテストするため、
    // 現在 process.env にある値（空文字列）だけを参照します。
    expect(gc.apiKey).toBeUndefined();
    expect(debugLoggerDebug).toHaveBeenCalledWith(
      expect.stringContaining(
        `process.env["${ENV_KEY_DASHSCOPE}"] is empty string`,
      ),
    );
  });
});
