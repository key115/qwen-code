/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - Alibaba Cloud（百錬 / Model Studio）のサブスクリプション型プラン「Coding Plan」と「Token Plan」の
//   定義（表示名、API キーの環境変数名、地域別エンドポイント、ドキュメント URL など）をまとめた静的データと、
//   それを引くための関数群。
// - 主な利用者: packages/vscode-ide-companion/src/services/settingsWriter.ts
//   （Coding Plan の設定書き込み、既存設定がどのプランかの判定、認証クリア時のキー削除）。
// - モデル一覧（テンプレート）とバージョンは core のプロバイダープリセットから導出し、CLI と一致させる。
import {
  buildProviderTemplate,
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_ENV_KEY,
  CODING_PLAN_GLOBAL_BASE_URL,
  computeModelListVersion,
  findProviderByCredentials,
  TOKEN_PLAN_CHINA_BASE_URL,
  TOKEN_PLAN_ENV_KEY,
  TOKEN_PLAN_GLOBAL_BASE_URL,
} from '@qwen-code/qwen-code-core';

export { CODING_PLAN_ENV_KEY, TOKEN_PLAN_ENV_KEY };

// 【補足】TS の文字列 enum。値は実行時にも文字列 'china' / 'global' として存在する（settings.json にもこの値が入る）。
// china = 中国（北京）リージョン、global = シンガポール（国際）リージョン。
export enum CodingPlanRegion {
  CHINA = 'china',
  GLOBAL = 'global',
}

export type SubscriptionPlanId = 'coding' | 'token';
export type SubscriptionPlanRegion = CodingPlanRegion | string;

// 【補足】プランが提供するモデル 1 件分の設定（settings.json の modelProviders 配列の要素と同じ形）。

export interface SubscriptionPlanModelConfig {
  id: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  generationConfig?: Record<string, unknown>;
}

export type CodingPlanTemplate = SubscriptionPlanModelConfig[];

const TOKEN_PLAN_CHINA_DOC_URL =
  'https://bailian.console.aliyun.com/cn-beijing?tab=doc#/doc/?type=model&url=3028856';
const TOKEN_PLAN_GLOBAL_DOC_URL =
  'https://modelstudio.console.alibabacloud.com/ap-southeast-1?tab=doc#/doc/?type=model';

// 【補足】プランの地域別設定（エンドポイント URL など）。`TRegion extends string = ...` は
// ジェネリクスの型引数に上限とデフォルト値を付けたもの（Java の `<T extends ...>` + 既定型）。
interface SubscriptionPlanRegionConfig<
  TRegion extends string = SubscriptionPlanRegion,
> {
  id: TRegion;
  title: string;
  endpoint: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
}

// 【補足】プランの静的な定義（ソースに直書きされるマスタデータ）。
// - envKey: API キーを入れる環境変数名（settings.json の env.* のキー）
// - metadataKey: 旧形式で settings.json のトップレベルに書いていたメタデータのキー名（削除用に保持）
// - regions / defaultRegion: 地域ごとのエンドポイント。regions が無いプランは endpoint を直接使う
export interface SubscriptionPlanDefinition<
  TId extends string = SubscriptionPlanId,
  TRegion extends string = SubscriptionPlanRegion,
> {
  id: TId;
  option: string;
  title: string;
  description: string;
  envKey: string;
  authEventType: 'coding-plan';
  metadataKey: string;
  endpoint?: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
  usageDocumentationUrl?: string;
  defaultRegion?: TRegion;
  regions?: ReadonlyArray<SubscriptionPlanRegionConfig<TRegion>>;
}

// 【補足】定義に地域を当てはめて「解決」した結果。getSubscriptionPlanConfig() が返す。
// template（モデル一覧）・version・baseUrl はここで初めて確定する。
export interface SubscriptionPlanConfig {
  id: SubscriptionPlanId;
  option: string;
  displayName: string;
  title: string;
  description: string;
  authEventType: 'coding-plan';
  envKey: string;
  metadataKey: string;
  template: CodingPlanTemplate;
  version: string;
  baseUrl: string;
  region?: CodingPlanRegion;
  documentationUrl?: string;
  apiKeyUrl?: string;
  usageDocumentationUrl?: string;
}

const CODING_PLAN: SubscriptionPlanDefinition<'coding'> = {
  id: 'coding',
  option: 'CODING_PLAN',
  title: 'Coding Plan',
  description: 'For individual developers · Weekly quota included',
  envKey: CODING_PLAN_ENV_KEY,
  authEventType: 'coding-plan',
  metadataKey: 'codingPlan',
  defaultRegion: CodingPlanRegion.CHINA,
  regions: [
    {
      id: CodingPlanRegion.CHINA,
      title: 'China (Beijing)',
      endpoint: CODING_PLAN_CHINA_BASE_URL,
      documentationUrl: 'https://help.aliyun.com/zh/model-studio/coding-plan',
    },
    {
      id: CodingPlanRegion.GLOBAL,
      title: 'Singapore (International)',
      endpoint: CODING_PLAN_GLOBAL_BASE_URL,
      documentationUrl:
        'https://www.alibabacloud.com/help/en/model-studio/coding-plan',
    },
  ],
};

const TOKEN_PLAN: SubscriptionPlanDefinition<'token'> = {
  id: 'token',
  option: 'TOKEN_PLAN',
  title: 'Token Plan',
  description:
    'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)',
  envKey: TOKEN_PLAN_ENV_KEY,
  authEventType: 'coding-plan',
  metadataKey: 'tokenPlan',
  defaultRegion: CodingPlanRegion.CHINA,
  regions: [
    {
      id: CodingPlanRegion.CHINA,
      title: 'China (Beijing)',
      endpoint: TOKEN_PLAN_CHINA_BASE_URL,
      documentationUrl: TOKEN_PLAN_CHINA_DOC_URL,
      apiKeyUrl: TOKEN_PLAN_CHINA_DOC_URL,
    },
    {
      id: CodingPlanRegion.GLOBAL,
      title: 'Singapore (International)',
      endpoint: TOKEN_PLAN_GLOBAL_BASE_URL,
      documentationUrl: TOKEN_PLAN_GLOBAL_DOC_URL,
      apiKeyUrl: TOKEN_PLAN_GLOBAL_DOC_URL,
    },
  ],
  usageDocumentationUrl: TOKEN_PLAN_CHINA_DOC_URL,
};

// 【補足】`as const satisfies 型` は、「値はリテラルのまま固定（as const）しつつ、
// 型 Record<SubscriptionPlanId, ...> を満たすかコンパイル時に検査する（satisfies）」という書き方。
// これにより 'coding' / 'token' のどちらかの定義を書き忘れるとコンパイルエラーになる。
const SUBSCRIPTION_PLANS = {
  coding: CODING_PLAN,
  token: TOKEN_PLAN,
} as const satisfies Record<SubscriptionPlanId, SubscriptionPlanDefinition>;

export const SUBSCRIPTION_PLAN_OPTIONS: SubscriptionPlanDefinition[] =
  Object.values(SUBSCRIPTION_PLANS);

// 【補足】地域の決定順: 指定された地域 → プランの既定地域 → 先頭の地域。regions が無いプランは undefined。
function resolveSubscriptionPlanRegion(
  plan: SubscriptionPlanDefinition,
  region?: SubscriptionPlanRegion,
): SubscriptionPlanRegionConfig | undefined {
  if (!plan.regions) {
    return undefined;
  }

  return (
    plan.regions.find((candidate) => candidate.id === region) ||
    plan.regions.find((candidate) => candidate.id === plan.defaultRegion) ||
    plan.regions[0]
  );
}

function getSubscriptionPlanEndpoint(
  plan: SubscriptionPlanDefinition,
  region?: SubscriptionPlanRegion,
): string {
  return (
    resolveSubscriptionPlanRegion(plan, region)?.endpoint || plan.endpoint || ''
  );
}

/**
 * Model template and version for a plan, taken from the matching core provider
 * preset.
 *
 * The CLI recomputes the version from that preset on every launch to decide
 * whether a provider update is pending. Deriving both the template and the
 * version here from the same preset keeps this writer from recording a version
 * the CLI can never reproduce — which would surface as an update prompt right
 * after signing in from the IDE — and keeps the persisted model entries from
 * dropping fields the preset carries (modalities, for one).
 *
 * 日本語
 * プランのモデルテンプレートとバージョンを、対応する core のプロバイダープリセットから取得する。
 *
 * CLI は起動のたびにそのプリセットからバージョンを再計算し、プロバイダーの更新が保留中かどうかを
 * 判定する。ここでテンプレートとバージョンの両方を同じプリセットから導出することで、この書き込み処理が
 * CLI では決して再現できないバージョンを記録してしまうのを防ぐ（そうなると、IDE からサインインした
 * 直後に更新を促すプロンプトが出てしまう）。また、保存されるモデルエントリから、プリセットが持つ
 * フィールド（例えば modalities）が抜け落ちるのも防ぐ。
 * 【補足】endpoint と envKey の組でプリセットが見つからない場合は、IDE と CLI のモデル一覧がずれる
 * 危険があるため、黙って続行せずエラーにする。
 */
function resolvePlanTemplate(
  plan: SubscriptionPlanDefinition,
  region?: SubscriptionPlanRegion,
): { template: CodingPlanTemplate; version: string } {
  const endpoint = getSubscriptionPlanEndpoint(plan, region);
  const provider = findProviderByCredentials(endpoint, plan.envKey);
  if (!provider) {
    throw new Error(
      `No core provider preset matches plan "${plan.id}" (baseUrl ${endpoint}, envKey ${plan.envKey}). ` +
        `The IDE and CLI model lists must come from the same preset.`,
    );
  }
  const template = buildProviderTemplate(provider, endpoint);
  return {
    template,
    version: computeModelListVersion(template),
  };
}

// 【補足】プラン ID と地域から、書き込みに必要な情報一式（SubscriptionPlanConfig）を組み立てる。
// settingsWriter.ts の writeCodingPlanConfig() から呼ばれる。ドキュメント URL は地域別の値を優先する。
export function getSubscriptionPlanConfig(
  planId: SubscriptionPlanId,
  region?: SubscriptionPlanRegion,
): SubscriptionPlanConfig {
  const plan: SubscriptionPlanDefinition = SUBSCRIPTION_PLANS[planId];
  const resolvedRegion = resolveSubscriptionPlanRegion(plan, region);
  const { template, version } = resolvePlanTemplate(plan, resolvedRegion?.id);

  return {
    id: plan.id,
    option: plan.option,
    displayName: plan.title,
    title: plan.title,
    description: plan.description,
    authEventType: plan.authEventType,
    envKey: plan.envKey,
    metadataKey: plan.metadataKey,
    template,
    version,
    baseUrl: getSubscriptionPlanEndpoint(plan, resolvedRegion?.id),
    ...(resolvedRegion
      ? { region: resolvedRegion.id as CodingPlanRegion }
      : {}),
    documentationUrl: resolvedRegion?.documentationUrl || plan.documentationUrl,
    apiKeyUrl: resolvedRegion?.apiKeyUrl || plan.apiKeyUrl,
    usageDocumentationUrl: plan.usageDocumentationUrl,
  };
}

// 【補足】逆引き: settings.json にあるモデルエントリの baseUrl と envKey から、どのプラン・どの地域の
// ものかを特定する。envKey が一致し、かつ地域のエンドポイントと baseUrl が完全一致した場合のみヒットする。
// settingsWriter.ts で「既存設定が Coding Plan か」の判定に使われる。
export function findSubscriptionPlanByConfig(
  baseUrl: string | undefined,
  envKey: string | undefined,
):
  | { plan: SubscriptionPlanDefinition; region?: SubscriptionPlanRegion }
  | undefined {
  if (!baseUrl || !envKey) {
    return undefined;
  }

  for (const plan of SUBSCRIPTION_PLAN_OPTIONS) {
    if (plan.envKey !== envKey) {
      continue;
    }

    if (plan.regions) {
      const region = plan.regions.find(
        (candidate) => candidate.endpoint === baseUrl,
      );
      if (region) {
        return { plan, region: region.id };
      }
      continue;
    }

    if (plan.endpoint === baseUrl) {
      return { plan };
    }
  }

  return undefined;
}

// 【補足】findSubscriptionPlanByConfig() の真偽値版（いずれかのサブスクリプションプランのエントリか）。
export function isSubscriptionPlanConfig(
  baseUrl: string | undefined,
  envKey: string | undefined,
): boolean {
  return findSubscriptionPlanByConfig(baseUrl, envKey) !== undefined;
}
