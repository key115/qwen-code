/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SettingsService } from '@qwen-code/resource';
import type { Config } from '../config/config.js';
import { readAgentSelectionDefaults } from '../agents/agentModelConfig.js';
import {
  createModelSelectionPolicy,
  type GetModelPolicyCallback,
} from '../core/model-policy.js';
import type { PrepareModelSelection } from '../provider/model/modelSelector.js';
import { SessionModelSelector } from '../provider/impl/sessionModelSelector.js';
import { createModelRequestGuard } from '../provider/session-model.js';
import type { ModelResolver } from '../provider/model/modelResolver.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { CustomProviderRegistry } from '../provider/custom/registry.js';
import { customProviderConfigFromRuntime } from '../provider/impl/customModelProviderFactory.js';
import { CustomModelSelector } from '../provider/impl/customModelSelector.js';
import { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import { ModelTransportManager } from '../provider/transport/modelTransportManager.js';
import type { ModelProvider } from '../provider/modelProvider.js';
import {
  testModelResolution,
  testProviderModel,
  testRequestConfig,
} from './model-resolution.js';

// 【補足】このファイルの役割: 「どのモデルでリクエストを送るか」を決めるモデル選択（model selection）を
// テスト用に差し替えるためのヘルパー群。
//   - fixedSelection: 固定モデルを返す最も単純な選択
//   - providerSelection: 本物の ModelProviderManager とカスタムプロバイダーの選択ロジックを使う選択
//   - policySelection / purposeSelection: モデルポリシーや用途別の切り替えを重ねる
//   - withTestSelection / withSessionSelection: 上記をテスト用 Config に組み込み、本物の SessionModelSelector で包む
// エージェントループ、サブエージェント、モデルポリシーまわりのテストで、ネットワークや認証なしに
// 「この入力ならこのモデルが選ばれる」ことを検証するために使う。

export { testProviderModel };

// 【補足】テスト用のモデル選択の入れ物。kind は選択の種類（固定 / SDK / ヘッドレス / TUI）のラベル、
// resolve は選択コンテキストを受けてモデルと設定を返す非同期関数。resolve には任意で getModelPolicy
// （モデルポリシーを返すコールバック）をプロパティとして生やせる（関数型 & オブジェクト型の交差型）。
export interface TestModelSelection {
  readonly kind: 'fixed' | 'sdk' | 'headless' | 'tui';
  resolve: ((input: ModelSelectContext) => Promise<ModelSelection>) & {
    getModelPolicy?: GetModelPolicyCallback;
  };
}

/** Data-only standalone selection fixture; production uses the session Provider. （データだけで完結する単体の選択フィクスチャ。本番ではセッションの Provider を使う） */
// 【補足】解決の優先順位:
//   1. 入力に overrideSelection（呼び出し側が明示したモデル）があれば、そのモデルを対象にする。
//   2. 無ければ parentSelection（親エージェントのモデル）、それも無ければ固定モデルのキーを使う。
//   3. 対象キーと一致する parent か固定値があれば、その config を引き継ぎ、overrideSelection の config を重ねる。
// 例: fixedSelection('model-a') に override { key: 'model-b' } を渡すと model-b が選ばれ、config は引き継がれない。
export function fixedSelection(
  selection: string | ModelSelection,
): TestModelSelection {
  return {
    kind: 'fixed',
    resolve: (input) => {
      const value =
        typeof selection === 'string'
          ? testModelResolution(selection)
          : selection;
      const override = input.overrideSelection;
      const target =
        override && 'model' in override
          ? override.model
          : override?.key !== undefined
            ? testProviderModel(override.key)
            : undefined;
      const key =
        target?.key ?? input.parentSelection?.model.key ?? value.model.key;
      const parent =
        input.parentSelection?.model.key === key
          ? input.parentSelection
          : value.model.key === key
            ? value
            : undefined;
      return Promise.resolve({
        model: target ?? parent?.model ?? testProviderModel(key),
        config: mergeModelConfig(
          parent?.config,
          input.overrideSelection?.config,
        ),
      });
    },
  };
}

/** Real manager and Custom selector, without a network or credential fixture. （本物のマネージャーとカスタムセレクターを使うが、ネットワークや認証情報のフィクスチャは不要） */
// 【補足】registry に登録されたカスタムプロバイダーごとに、選択だけ本物（CustomModelSelector）で、
// 推論（inference）を呼ぶと例外になる ModelProvider を作る。それらを本物の ModelProviderManager に登録し、
// key に対応するモデルをメインモデルに設定したうえで、manager.select() を resolve として返す。
// 「選択のテスト中に誤って推論まで走った」場合は 'Unexpected inference in selection fixture' で即座に失敗する。
export function providerSelection(
  registry: CustomProviderRegistry,
  key: string,
): TestModelSelection {
  const providers = registry
    .getPublicProviders()
    .map((entry): ModelProvider => {
      const runtime = registry.getProviderForModel(
        `${entry.providerId}/${entry.models[0]!.modelId}`,
      )!;
      const config = customProviderConfigFromRuntime(runtime);
      const selector = new CustomModelSelector(config, {
        getModelConfig: () => undefined,
        setModelConfig: () => true,
      });
      return {
        providerId: config.providerId,
        start: async () => {},
        stop: async () => {},
        listModels: async () => [...config.models],
        getModel: async (modelKey) =>
          config.models.find((model) => model.key === modelKey),
        getModelConfig: () => undefined,
        setModelConfig: () => true,
        select: (context) => selector.select(context),
        inference: async () => {
          throw new Error('Unexpected inference in selection fixture');
        },
      };
    });
  const manager = new ModelProviderManager({
    userProviders: providers,
    modelTransportManager: new ModelTransportManager([]),
    settingsService: new SettingsService(),
  });
  const model = registry.getProviderForModel(key);
  if (model)
    manager.setMainModel(
      customProviderConfigFromRuntime(model).models.find(
        (entry) => entry.key === key,
      )!,
      false,
    );
  return {
    kind: 'fixed',
    resolve: (input) => manager.select(input),
  };
}

// 【補足】ベースの選択に getModelPolicy を付けて、kind を 'sdk' にした選択を返す。
// withTestSelection() はこの getModelPolicy を Config に載せるので、モデルポリシー経由の切り替えを検証できる。
// 【補足】customProviderRegistry 引数は受け取るが、現在の実装では使われていない。
// また Object.assign は baseRouter.resolve 自体を書き換える（コピーしない）点に注意。
export function policySelection(options: {
  baseRouter: TestModelSelection;
  getModelPolicy: GetModelPolicyCallback;
  customProviderRegistry?: CustomProviderRegistry;
}): TestModelSelection {
  return {
    kind: 'sdk',
    resolve: Object.assign(options.baseRouter.resolve, {
      getModelPolicy: options.getModelPolicy,
    }),
  };
}

// 【補足】ベースの選択結果がカスタムプロバイダーのモデルだった場合だけ、providerSelection() で
// 本物のカスタム選択ロジックに通し直す（選ばれた結果を overrideSelection として渡す）。それ以外はそのまま返す。
export function purposeSelection(
  base: TestModelSelection,
  registry?: CustomProviderRegistry,
): TestModelSelection {
  return {
    kind: base.kind,
    resolve: async (input) => {
      const selected = await base.resolve(input);
      return registry?.isCustomProviderModel(selected.model.key)
        ? providerSelection(registry, selected.model.key).resolve({
            ...input,
            overrideSelection: selected,
          })
        : selected;
    },
  };
}

/** 在测试 Config 上装配 manager 端口，不拦截生产选模函数。 */
// （上の中国語の訳）テスト用 Config に manager の窓口（ポート）を組み込む。本番のモデル選択関数は横取りしない。
// 【補足】options から selectModel を取り除き、代わりにそれを使う Config を作って返す。手順:
//   1. selectModel が無い、または Config が既に本物の ModelProviderManager を持っていれば何もしない。
//   2. モデルキーを options.model → parent.model → config.getModel() → 'auto' の順で決める。
//   3. select / listModels / getModel などを持つ簡易 manager を作る。inference を呼ぶと例外
//      （中国語メッセージ「推論のテストでは inference ポートを明示的に組み込んでください」）。
//   4. 既存の Config（無ければ空オブジェクト）に、testRequestConfig() のメソッドのうち未定義のものだけを足す。
//   5. getSessionId / getModel / getModelProviderManager などを上書きし、最後に withSessionSelection() で
//      本物の SessionModelSelector に包んだ manager を返すよう差し替える。
// 【補足】Object.assign は既存の Config オブジェクトを直接書き換える（破壊的変更）ことに注意。
// `Omit<T, 'selectModel'>` は T から selectModel プロパティを除いた型。
export function withTestSelection<
  T extends { config?: Config; selectModel?: TestModelSelection['resolve'] },
>(options: T): Omit<T, 'selectModel'> {
  const { selectModel, ...rest } = options;
  if (!selectModel) return rest;
  if (options.config?.hasModelProviderManager?.()) return rest;
  const facts = options as {
    sessionId?: string;
    model?: string;
    parent?: { model?: string };
  };
  const modelKey =
    facts.model ??
    facts.parent?.model ??
    options.config?.getModel?.() ??
    'auto';
  const current = options.config;
  const preferenceManager = current?.getModelProviderManager?.();
  const manager = {
    getContextUsageSelectionRevision: () => 0,
    getModelConfig: preferenceManager?.getModelConfig?.bind(preferenceManager) ?? (() => undefined),
    select: async (input: ModelSelectContext) => {
      const selected = await selectModel(input);
      return {
        model: selected.model,
        config: mergeModelConfig(selected.config, input.overrideSelection?.config),
      };
    },
    listModels: async () => [testProviderModel(modelKey)],
    getModel: async (key: string) => testProviderModel(key),
    setMainModel: () => {},
    inference: async () => {
      throw new Error('请在推理测试中显式装配 inference 端口');
    },
  };
  const configBase = current ?? {};
  for (const [key, value] of Object.entries(testRequestConfig())) {
    if (!(key in configBase)) Object.assign(configBase, { [key]: value });
  }
  const config = Object.assign(configBase, {
    getSessionId:
      current?.getSessionId?.bind(current) ??
      (() => facts.sessionId ?? 'test-session'),
    getModel: current?.getModel?.bind(current) ?? (() => modelKey),
    hasModelProviderManager: () => true,
    getModelProviderManager: () => manager,
    ...(selectModel.getModelPolicy
      ? { getModelPolicy: selectModel.getModelPolicy }
      : {}),
  }) as unknown as Config;
  const sessionManager = withSessionSelection(manager, config);
  config.getModelProviderManager = () =>
    sessionManager as unknown as ModelProviderManager;
  return { ...rest, config };
}

/** 用真实会话 selector 包住测试的模型目录/基础规则端口。 */
// （上の中国語の訳）テストのモデル一覧 / 基本ルールの窓口を、本物のセッション用セレクターで包む。
// 【補足】SessionModelSelector は本番でセッションごとのモデル選択を担うクラスで、エージェント既定設定の読み込みや
// リクエストガード（利用可否の確認）、モデルポリシーの適用を行う。ここでは:
//   - モデルの検索は manager.getModel（= base.getModel）に、基本の選択は base.select に委ねる。
//   - select のたびに Config の getModelPolicy を読み直してポリシーを設定する（テスト途中の変更に追従するため）。
// resolver の getModel が後で宣言される manager を参照しているが、呼ばれるのは select 実行時なので問題ない
// （const の巻き上げと一時的デッドゾーン（TDZ）は、関数が実際に実行される時点で初期化済みなら影響しない）。
export function withSessionSelection<
  T extends Pick<ModelResolver, 'getModel'> & {
    getModelConfig?: (
      model: ModelSelection['model'],
    ) => ModelSelection['config'] | undefined;
    select: (input: ModelSelectContext) => Promise<ModelSelection>;
  },
>(
  base: T,
  config: Config,
): Omit<T, 'select'> & {
  select: SessionModelSelector['select'];
  setSelectionPreparation: (prepare: PrepareModelSelection) => void;
} {
  const selector = new SessionModelSelector({
    resolver: {
      getModel: (key) => manager.getModel(key),
      getModelConfig: (model) => base.getModelConfig?.(model),
    },
    selectBase: (input) => base.select(input),
    createRequestGuard: (signal) => createModelRequestGuard(config, signal),
    readAgentSelectionDefaults: (request, purpose) =>
      readAgentSelectionDefaults(config, request, purpose),
  });
  const manager: Omit<T, 'select'> & {
    select: SessionModelSelector['select'];
    setSelectionPreparation: (prepare: PrepareModelSelection) => void;
  } = {
    ...base,
    setSelectionPreparation: (prepare) => selector.setPreparation(prepare),
    select: (input) => {
      const policy = config.getModelPolicy;
      selector.setPolicy(
        policy ? createModelSelectionPolicy(policy) : undefined,
      );
      return selector.select(input);
    },
  };
  return manager;
}
