/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Model, ModelConfig } from '../model/model.js';
import { OPENAI_CHAT_COMPLETIONS } from '../transport/modelProtocol.js';
import { CustomModelSelector } from './customModelSelector.js';
import { CustomProviderConfig } from './customProviderConfig.js';

// 【補足】このファイルの役割:
// CustomModelSelector（カスタムプロバイダー内で「この用途（purpose）にはどのモデル・どの設定を使うか」を
// 決めるクラス、customModelSelector.ts）のテスト。select() には次のような文脈（ModelSelectContext）を渡す:
//   - purpose: 用途（main=通常の会話、title=セッションタイトル生成、auto_permission=権限の自動判定、
//     task=サブエージェント、compact=会話圧縮、suggestion=入力候補 など）
//   - mainModel: 現在のメインモデル（必須）
//   - parentSelection: 親（呼び出し元エージェント）が選んだモデルと設定。継承の元になる
//   - overrideSelection: 呼び出し側による明示的な上書き（model / key / config）
// プロバイダー設定の routing（例: { utility: 'helper' }）で補助用途を別モデルへ振り分けられる。
// 一部のテスト名・コメントは中国語なので、日本語の意味を併記している。

// 【補足】model(): テスト用のモデル定義を作る。setup(): main と helper の 2 モデルを持つプロバイダー設定と、
// Map を使ったメモリ上のユーザー設定（preferences。モデルごとの ModelConfig を保存）で selector を作る。
function model(key: string, source = 'local'): Model {
  return {
    key,
    source,
    displayName: key,
    capabilities: {
      tools: true,
      vision: false,
      reasoning: { supported: false, supportedEfforts: [] },
      contextWindows: [],
    },
    limits: { maxContextTokens: 32000, maxOutputTokens: 4096 },
  };
}

function setup(
  routing: CustomProviderConfig['routing'],
  providerId = 'local',
  helper: Model = model(`${providerId}/helper`, providerId),
) {
  const main = model(`${providerId}/main`, providerId);
  const configs = new Map<string, ModelConfig>();
  const preferences = {
    getModelConfig: (model: Model) => configs.get(model.key),
    setModelConfig: (model: Model, patch: ModelConfig) => {
      configs.set(model.key, patch);
      return true;
    },
  };
  const selector = new CustomModelSelector(
    new CustomProviderConfig({
      providerId,
      baseUrl: 'https://unused.invalid',
      protocol: OPENAI_CHAT_COMPLETIONS,
      models: [main, helper],
      routing,
    }),
    preferences,
  );
  return { selector, main, helper, preferences };
}

describe('CustomModelSelector auto permission compatibility', () => {
  // 【補足】メインモデルが別プロバイダー（'other/main'）のものでも、このプロバイダー自身の方針で選ぶ。
  // task は親の選択をそのまま継承するが、title はルーティング設定に従って helper / main を選ぶ。
  // また select() が渡された context オブジェクトを書き換えない（overrideSelection を足さない）ことも確認。
  it.each([false, true])('uses its own policy with a foreign session anchor (title routing=%s)', async (routed) => {
    const { selector, main, helper } = setup(routed ? { session_title: 'helper' } : {});
    const parentSelection = { model: main, config: { sampling: { temperature: 0.3 } } };
    const context = {
      mainModel: { ...main, key: 'other/main', source: 'other' },
      parentSelection,
    };
    expect(await selector.select({ ...context, purpose: 'task' })).toMatchObject(parentSelection);
    // 同一个父选择不意味着每种用途都必须选父模型。
    // 同じ親の選択があっても、すべての用途で親のモデルを選ばなければならないわけではない。
    expect((await selector.select({ ...context, purpose: 'title' })).model).toBe(routed ? helper : main);
    expect(context).not.toHaveProperty('overrideSelection');
  });

  // 【補足】'qoder' と 'qwen-subscription' は既存の特別な ID で、従来の挙動を維持する:
  // main ではユーザー設定の maxOutputTokens（2048）を使うが、title/summary/auto_permission では使わない。
  // また main/hook_prompt/task/compact で親選択があれば、親の空の設定をそのまま継承する（設定を補わない）。
  it.each(['qoder', 'qwen-subscription'])(
    '%s keeps its existing preference and inheritance rules',
    async (providerId) => {
      const { selector, main, preferences } = setup({}, providerId);
      preferences.setModelConfig(main, { context: { maxOutputTokens: 2048 } });
      expect(
        (await selector.select({ purpose: 'main', mainModel: main })).config
          .context?.maxOutputTokens,
      ).toBe(2048);
      for (const purpose of ['title', 'summary', 'auto_permission'] as const) {
        const selected = await selector.select({ purpose, mainModel: main });
        expect(selected.config.context?.maxOutputTokens).toBeUndefined();
      }
      for (const purpose of ['main', 'hook_prompt', 'task', 'compact'] as const) {
        for (const overrideSelection of [undefined, { model: main, config: {} }]) {
          const selected = await selector.select({
            purpose,
            mainModel: main,
            parentSelection: { model: main, config: {} },
            overrideSelection,
          });
          expect(selected.config).toEqual({});
        }
      }
    },
  );

  // 【補足】auto_permission が routing.utility で helper に振られた場合、helper のユーザー設定のうち
  // 出力上限（maxOutputTokens）だけを読み、温度（sampling）など他の設定は持ち込まない。
  it('reads output preferences from the routed model without inheriting its other preferences', async () => {
    const { selector, main, helper, preferences } = setup({ utility: 'helper' });
    preferences.setModelConfig(main, { context: { maxOutputTokens: 2048 } });
    preferences.setModelConfig(helper, {
      context: { maxOutputTokens: 16384 },
      sampling: { temperature: 0.8 },
    });
    const result = await selector.select({
      purpose: 'auto_permission',
      mainModel: main,
    });
    expect(result.model).toBe(helper);
    expect(result.config.context?.maxOutputTokens).toBe(16384);
    expect(result.config.sampling).toBeUndefined();
  });

  // 【補足】親から継承した設定に maxOutputTokens が無ければユーザー設定（16384）で補い、
  // 親が明示的に値（1024）を持っていればそれを優先して残す。
  it.each(['task', 'compact', 'suggestion'] as const)(
    '%s fills a missing inherited output setting but preserves an explicit inherited value',
    async (purpose) => {
      const { selector, main, preferences } = setup({});
      preferences.setModelConfig(main, { context: { maxOutputTokens: 16384 } });
      for (const maxOutputTokens of [undefined, 1024]) {
        const result = await selector.select({
          purpose,
          mainModel: main,
          parentSelection: {
            model: main,
            config: { context: { maxOutputTokens } },
          },
          overrideSelection: { model: main, config: {} },
        });
        expect(result.config.context?.maxOutputTokens).toBe(maxOutputTokens ?? 16384);
      }
    },
  );

  // 【補足】overrideSelection が config だけ（model 指定なし）の場合、モデル選択は通常どおり行い
  // （main→main、title→helper、task→親の helper）、選ばれた設定に config を上書きマージする。
  // 最後の expect は、マージで親の設定オブジェクトを破壊的に書き換えていないことの確認。
  it('configuration-only overrides preserve default, auxiliary and parent model selection', async () => {
    const { selector, main, helper, preferences } = setup({
      utility: 'helper',
      session_title: 'helper',
    });
    preferences.setModelConfig(main, { sampling: { temperature: 0.2 } });
    const overrideSelection = { config: { context: { maxOutputTokens: 123 } } };
    const normal = await selector.select({
      mainModel: main,
      purpose: 'main',
      overrideSelection,
    });
    expect(normal.model).toBe(main);
    expect(normal.config).toMatchObject({
      sampling: { temperature: 0.2 },
      context: { maxOutputTokens: 123 },
    });
    expect(
      (
        await selector.select({
          mainModel: main,
          purpose: 'title',
          overrideSelection,
        })
      ).model,
    ).toBe(helper);
    const parentSelection = {
      model: helper,
      config: { sampling: { temperature: 0.8 } },
    };
    expect(
      await selector.select({
        mainModel: main,
        purpose: 'task',
        parentSelection,
        overrideSelection,
      }),
    ).toMatchObject({
      model: helper,
      config: {
        sampling: { temperature: 0.8 },
        context: { maxOutputTokens: 123 },
      },
    });
    expect(parentSelection.config).toEqual({ sampling: { temperature: 0.8 } });
  });

  // 【補足】テスト名の意味: main / hook_prompt は対象モデルのユーザー設定を内部で読み込むが、補助用途には影響しない。
  // 具体的には: 既定では main の温度 0.1、helper を上書き指定すれば helper の温度 0.8 を使う。
  // 一方 auto_permission（補助用途）にはどちらの温度設定も入らない。
  it.each(['main', 'hook_prompt'] as const)(
    '%s 从内部读取目标模型偏好，不影响辅助用途',
    async (purpose) => {
      const { selector, main, helper, preferences } = setup({
        utility: 'helper',
      });
      preferences.setModelConfig(main, { sampling: { temperature: 0.1 } });
      preferences.setModelConfig(helper, {
        sampling: { temperature: 0.8 },
      });
      expect(
        (await selector.select({ purpose, mainModel: main })).config.sampling
          ?.temperature,
      ).toBe(0.1);
      expect(
        (
          await selector.select({
            purpose,
            mainModel: main,
            overrideSelection: { model: helper, config: {} },
          })
        ).config.sampling?.temperature,
      ).toBe(0.8);
      expect(
        (await selector.select({ purpose: 'auto_permission', mainModel: main }))
          .config.sampling,
      ).toBeUndefined();
    },
  );

  // 【補足】フォークされた suggestion は親の設定（contextWindow）を保ったまま、上書き分（maxOutputTokens）を足す。
  it('preserves the parent configuration for a forked suggestion', async () => {
    const { selector, main } = setup({});
    const result = await selector.select({
      purpose: 'suggestion',
      mainModel: main,
      parentSelection: {
        model: main,
        config: { context: { contextWindow: 8192 } },
      },
      overrideSelection: {
        model: main,
        config: { context: { maxOutputTokens: 256 } },
      },
    });
    expect(result.config).toEqual({
      context: { contextWindow: 8192, maxOutputTokens: 256 },
    });
  });

  // 【補足】テスト名の意味: 補助用途の設定だけを上書きした場合、utility モデル（helper）を維持し、
  // メインモデルのユーザー設定（温度 0.8）は読み込まない。
  it('仅覆盖辅助用途配置时保留 utility 模型，不读主模型偏好', async () => {
    const { selector, main, helper, preferences } = setup({
      utility: 'helper',
    });
    preferences.setModelConfig(main, { sampling: { temperature: 0.8 } });
    const base = await selector.select({
      purpose: 'auto_permission',
      mainModel: main,
    });
    const result = await selector.select({
      purpose: 'auto_permission',
      mainModel: main,
      overrideSelection: {
        model: base.model,
        config: { context: { maxOutputTokens: 1024 } },
      },
    });
    expect(result.model).toBe(helper);
    expect(result.config.context?.maxOutputTokens).toBe(1024);
    expect(result.config.sampling).toBeUndefined();
  });

  // 【補足】key でモデルを明示指定した場合は enabled=false（一覧で無効化された）モデルでも受け付ける。
  // ただし存在しないキーは 'is unavailable' エラーで拒否する。
  it('accepts a key override regardless of its enabled flag and still rejects missing keys', async () => {
    const { selector, main, helper } = setup(
      {},
      'local',
      { ...model('local/helper'), enabled: false },
    );
    const selected = await selector.select({
      mainModel: main,
      purpose: 'task',
      overrideSelection: {
        key: helper.key,
        config: { context: { maxOutputTokens: 1234 } },
      },
    });
    expect(selected.model).toBe(helper);
    expect(selected.config.context?.maxOutputTokens).toBe(1234);
    await expect(
      selector.select({
        mainModel: main,
        purpose: 'main',
        overrideSelection: { key: 'local/missing' },
      }),
    ).rejects.toThrow('is unavailable');
  });

  // 【補足】テスト名の意味: context にメインモデルが無い場合は、モデル選択をそのまま拒否する（エラーにする）。
  it('context 缺少主模型时直接拒绝选模', async () => {
    const { selector } = setup({});
    await expect(selector.select({ purpose: 'main' })).rejects.toThrow(
      'requires a main model in context',
    );
  });

  // 【補足】テスト名の意味: 同じ Selector でも呼び出しごとの context のメインモデルで選び、
  // セッションの基準（anchor）を内部に保存しない（状態を持たないので複数セッションで共有できる）。
  it('同一 Selector 按每次 context 的主模型选模，不保存会话锚点', async () => {
    const { selector, main, helper } = setup({});
    expect(
      (await selector.select({ purpose: 'main', mainModel: main })).model,
    ).toBe(main);
    expect(
      (await selector.select({ purpose: 'main', mainModel: helper })).model,
    ).toBe(helper);
  });

  // 【補足】routing.utility はモデル名だけ（'helper'）でも完全なキー（'local/helper'）でも指定できる。
  // auto_permission では思考を無効化（effort: 'none'）し、コンテキストウィンドウはモデルの上限（32000）にする。
  it.each(['helper', 'local/helper'])(
    'uses the existing routing.utility target for auto_permission (%s)',
    async (target) => {
      const { selector, main, helper } = setup({ utility: target });
      expect(
        await selector.select({ purpose: 'auto_permission', mainModel: main }),
      ).toEqual({
        model: helper,
        config: {
          reasoning: { effort: 'none' },
          context: { contextWindow: 32000 },
        },
      });
    },
  );

  // 【補足】routing.utility が無い、または存在しないモデルを指している場合はメインモデルにフォールバックする。
  it.each([{}, { utility: 'missing' }])(
    'preserves the main-model fallback when routing.utility is absent or unavailable: %j',
    async (routing) => {
      const { selector, main } = setup(routing);
      const result = await selector.select({
        purpose: 'auto_permission',
        mainModel: main,
      });
      expect(result.model).toBe(main);
    },
  );
});
