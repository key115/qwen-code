/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AuthType, type Config } from '@qwen-code/qwen-code-core';
import { checkAdvisorModelAvailability } from './advisor-model.js';

// 【補足】このファイルの役割: advisor-model.ts の checkAdvisorModelAvailability() の単体テスト。
// アドバイザー（advisor）モデル = 実行役（executor）とは別に助言を返すモデル。指定されたモデルが
// 「設定済みで、用途制限（voiceOnly など）に引っかからず、実行役の継承でもない」かを判定する関数で、
// config.ts の起動時検証、`/advisor` コマンド、ModelDialog.tsx などのモデル選択 UI から呼ばれる。
// Config は必要なメソッドだけを持つオブジェクトを `as unknown as Config` で型を偽装して渡している
// （Java で言えば必要なメソッドだけ実装したスタブ。TypeScript では型チェックを二段キャストで回避する）。
describe('checkAdvisorModelAvailability', () => {
  // 【補足】同じ ID 'advisor' のモデルがエンドポイント（registryBaseUrl）違いで複数登録されているケース。
  // 指定子 'openai:advisor\0<baseUrl>' の `\0` 以降はエンドポイント識別子で、次を確認する:
  // 1. b.example（通常モデル）を指定 → 利用可
  // 2. a.example は voiceOnly（音声専用）なので → 利用不可（同名の b に勝手にフォールバックしない）
  // 3. 登録されていない missing.example → 利用不可
  // 4. `\0` の後が空（baseUrl 無しの登録を指す）だが、baseUrl 無しのモデルは実行時モデル（isRuntimeModel）だけ → 利用不可
  // 5. baseUrl 無しの通常モデルを登録し直すと、同じ指定が利用可になる
  it('validates the selected endpoint without falling back to a same-name model', () => {
    const config = {
      getModel: () => 'advisor',
      getContentGeneratorConfig: () => ({
        authType: AuthType.USE_OPENAI,
        model: 'advisor',
      }),
      getAllConfiguredModels: () => [
        {
          id: 'advisor',
          authType: AuthType.USE_OPENAI,
          registryBaseUrl: 'https://a.example/v1',
          voiceOnly: true,
        },
        {
          id: 'advisor',
          authType: AuthType.USE_OPENAI,
          registryBaseUrl: 'https://b.example/v1',
        },
        { id: 'advisor', authType: AuthType.USE_OPENAI, isRuntimeModel: true },
      ],
    } as unknown as Config;
    expect(
      checkAdvisorModelAvailability(
        config,
        'openai:advisor\0https://b.example/v1',
      ).available,
    ).toBe(true);
    expect(
      checkAdvisorModelAvailability(
        config,
        'openai:advisor\0https://a.example/v1',
      ).available,
    ).toBe(false);
    expect(
      checkAdvisorModelAvailability(
        config,
        'openai:advisor\0https://missing.example/v1',
      ).available,
    ).toBe(false);
    expect(
      checkAdvisorModelAvailability(config, 'openai:advisor\0').available,
    ).toBe(false);
    config.getAllConfiguredModels = () => [
      { id: 'advisor', authType: AuthType.USE_OPENAI, label: 'Advisor' },
    ];
    expect(
      checkAdvisorModelAvailability(config, 'openai:advisor\0').available,
    ).toBe(true);
  });

  // 【補足】'inherit'（実行役と同じモデルを使う）はアドバイザーとして意味がないため拒否されることを確認する。
  it('rejects inheriting the executor model', () => {
    const config = {
      getModel: vi.fn(() => 'executor-model'),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'executor-model',
      })),
      getAllConfiguredModels: vi.fn(() => [
        { id: 'executor-model', authType: AuthType.USE_OPENAI },
      ]),
    } as unknown as Config;

    expect(checkAdvisorModelAvailability(config, 'inherit').available).toBe(
      false,
    );
  });

  // 【補足】設定ファイル由来ではなく実行時に指定された（isRuntimeModel）現在のモデルも、
  // エンドポイント指定なしなら利用可能として扱い、利用可能 ID 一覧にも含まれることを確認する。
  it('allows the active runtime model', () => {
    const config = {
      getModel: vi.fn(() => 'runtime-advisor'),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'runtime-advisor',
      })),
      getAllConfiguredModels: vi.fn(() => [
        {
          id: 'runtime-advisor',
          authType: AuthType.USE_OPENAI,
          isRuntimeModel: true,
        },
      ]),
    } as unknown as Config;

    expect(checkAdvisorModelAvailability(config, 'runtime-advisor')).toEqual({
      available: true,
      availableModelIds: ['runtime-advisor'],
    });
  });

  // 【補足】fastOnly（高速モデル専用）のモデルは通常アドバイザーにできないが、設定済みの fastModel と
  // 同じモデルを具体的な指定子（'openai:fast-advisor-model'）で保存した場合は許されることを確認する。
  // getAllConfiguredModels のモックは authTypes 引数による絞り込みも再現している。
  it('allows the configured fast model after it is persisted as a concrete selector', () => {
    const configuredModels = [
      {
        id: 'fast-advisor-model',
        label: 'Fast Advisor Model',
        authType: AuthType.USE_OPENAI,
        fastOnly: true,
      },
    ];
    const config = {
      getModel: vi.fn(() => 'executor-model'),
      getFastModel: vi.fn(() => `${AuthType.USE_OPENAI}:fast-advisor-model`),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
        model: 'executor-model',
      })),
      getAllConfiguredModels: vi.fn((authTypes?: AuthType[]) =>
        authTypes
          ? configuredModels.filter((model) =>
              authTypes.includes(model.authType),
            )
          : configuredModels,
      ),
    } as unknown as Config;

    expect(
      checkAdvisorModelAvailability(
        config,
        `${AuthType.USE_OPENAI}:fast-advisor-model`,
      ),
    ).toEqual({
      available: true,
      availableModelIds: ['fast-advisor-model'],
    });
  });
});
