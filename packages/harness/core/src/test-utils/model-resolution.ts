/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { CustomProviderAccess } from '../config/custom-provider-access.js';
import type { ReasoningEffortLevel } from '../config/model-values.js';
import { CronManager } from '../cron/cronManager.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { Model } from '../provider/model/model.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import {
  mergeModelConfig,
  type ModelConfig,
} from '../provider/model/modelConfig.js';
import { CustomProviderRegistry } from '../provider/custom/registry.js';

// 【補足】このファイルの役割: モデル選択（ModelSelection）や、モデル解決・リクエスト送信に必要な
// Config の一部だけを持つテスト用オブジェクトを作るヘルパー群。
// エージェントループやプロバイダー周りのテストで、重い Config 全体を起動せずに済ませるために使う。

/** Minimal provider model for selections that never reach a Provider. （実際の Provider には届かない選択用の最小限のモデル定義） */
// 【補足】ツール対応あり・画像なし・推論（reasoning）非対応・最大 200,000 トークンの固定値。
// source: 'qoder' はモデルの出所を表す識別子で、テストではどの値でも動作に影響しない前提。
export function testProviderModel(key: string): Model {
  return {
    source: 'qoder',
    key,
    displayName: key,
    capabilities: {
      tools: true,
      vision: false,
      reasoning: { supported: false, supportedEfforts: [] },
      contextWindows: [],
    },
    limits: { maxContextTokens: 200_000 },
  };
}

// 【補足】テスト用の ModelSelection（「どのモデルを、どの設定で使うか」の組）を作る。
// model に文字列を渡すと testProviderModel() で最小モデルに変換し、Model オブジェクトならそのまま使う。
// overrides の reasoningEffort / contextWindow は指定されたときだけ設定に含める
// （`...(条件 ? {...} : {})` は条件付きでプロパティを追加するスプレッドの定番パターン）。
// 最後に overrides.config を mergeModelConfig() で重ねる。
export function testModelResolution(
  model: string | Model,
  overrides: {
    reasoningEffort?: ReasoningEffortLevel;
    contextWindow?: number;
    config?: ModelConfig;
  } = {},
): ModelSelection {
  return {
    model: typeof model === 'string' ? testProviderModel(model) : model,
    config: mergeModelConfig(
      {
        ...(overrides.reasoningEffort !== undefined
          ? { reasoning: { effort: overrides.reasoningEffort } }
          : {}),
        ...(overrides.contextWindow !== undefined
          ? { context: { contextWindow: overrides.contextWindow } }
          : {}),
      },
      overrides.config,
    ),
  };
}

/**
 * Real registry/access behavior, without unrelated Config startup dependencies.
 *
 * `getCronManager` belongs here even though it is not about model resolution:
 * the agent loop reaches the session's parked-fire registry, prompt-cache clock
 * and user-presence clock through it, and most tests hand the loop an object
 * literal cast to `Config`. A real manager is the cheapest correct answer —
 * constructing one schedules nothing, so the loop's calls behave as they do in
 * production, and no defensive `?.` is needed in the loop. One instance per
 * call, because the loop asks more than once per turn and a fresh manager each
 * time would have forgotten the fire the previous call claimed.
 *
 * 日本語
 * 本物のレジストリ／アクセス判定の振る舞いを持ちつつ、無関係な Config 起動時の依存は持たないオブジェクト。
 *
 * `getCronManager` はモデル解決とは関係ないがここに含めている。エージェントループは、セッションの
 * 保留中発火レジストリ（parked-fire registry）、プロンプトキャッシュ用の時計、ユーザー在席状況の時計に
 * これ経由でアクセスし、しかも多くのテストはオブジェクトリテラルを `Config` にキャストしてループに渡すからだ。
 * 本物のマネージャーを使うのが最も安価で正しい答えである。生成しても何もスケジュールされないので、
 * ループからの呼び出しは本番と同じように振る舞い、ループ側で防御的な `?.` を書く必要もない。
 * 呼び出し 1 回につきインスタンスは 1 つにしている。ループは 1 ターンに複数回問い合わせるため、
 * 毎回新しいマネージャーを返すと、前回の呼び出しで確保した発火を忘れてしまうからだ。
 *
 * 【補足】戻り値の型 Pick<Config, ...> は Config のうち列挙したメソッドだけを持つ型。テストはこれを
 * `as Config` などでキャストして使う。registry を引数で渡せば、カスタムプロバイダーのモデルを登録済みの状態を作れる。
 * CustomProviderAccess の check は常に true（許可）を返すので、カスタムプロバイダーは常に利用可能扱いになる。
 */
export function testRequestConfig(
  registry = new CustomProviderRegistry(),
): Pick<
  Config,
  | 'getModelRequestIdentity'
  | 'getEffectiveContextWindow'
  | 'getCustomProviderRegistry'
  | 'canUseCustomProviders'
  | 'isConfiguredCustomProviderModelKey'
  | 'waitForCustomProviderAccess'
  | 'assertCustomProviderAccess'
  | 'getCronManager'
  | 'getRetryFetchErrors'
  | 'getWorkspaceContext'
  | 'getBuiltinSessionContext'
> {
  const getModelRequestIdentity = () => 'test-account';
  const access = new CustomProviderAccess({
    getIdentity: getModelRequestIdentity,
    isEnabled: () => true,
    check: async () => true,
  });
  const cronManager = new CronManager({ getSessionId: () => 'test-session' });
  const builtinSessionContext = {} as ReturnType<
    Config['getBuiltinSessionContext']
  >;
  return {
    getBuiltinSessionContext: () => builtinSessionContext,
    getModelRequestIdentity,
    getEffectiveContextWindow: (model) => model?.limits.maxContextTokens ?? 1_000_000,
    getCronManager: () => cronManager,
    getRetryFetchErrors: () => true,
    getWorkspaceContext: () => ({ getDirectories: () => [] }) as unknown as WorkspaceContext,
    getCustomProviderRegistry: () => registry,
    isConfiguredCustomProviderModelKey: (model) =>
      !!model && registry.isCustomProviderModel(model),
    canUseCustomProviders: () => access.state === 'allowed',
    waitForCustomProviderAccess: access.waitUntilReady.bind(access),
    assertCustomProviderAccess: access.assertReady.bind(access),
  };
}
