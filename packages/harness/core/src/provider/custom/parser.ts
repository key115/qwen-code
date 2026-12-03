/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BUILTIN_ALIBABA_MODELS,
  createAlibabaThinkingCapabilities,
  DEFAULT_CUSTOM_PROVIDER_ANTHROPIC_CONFIG,
  DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_PROVIDER_FIRST_PAYLOAD_TIMEOUT_MS,
  DEFAULT_IMPLICIT_ALIBABA_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
  DEFAULT_IMPLICIT_CUSTOM_PROVIDER_CONTEXT_WINDOW,
} from './builtins.js';
import {
  ALIBABA_PROVIDER,
  ALIYUN_BAILIAN_PROVIDER_ALIAS,
  CUSTOM_PROVIDER_TYPES,
  CUSTOM_PROVIDER_REASONING_EFFORT_LEVELS,
  type CustomProviderAnthropicConfig,
  type CustomProviderModelCapabilities,
  type CustomProviderModelRuntime,
  type CustomProviderAdapterKind,
  type CustomProviderAuthType,
  type CustomProviderParseResult,
  type CustomProviderRoutingPurpose,
  type CustomProviderRuntime,
  type CustomProviderType,
  type CustomProviderValidationIssue,
  CUSTOM_PROVIDER_THINKING_WIRE_MODES,
  type CustomProviderThinkingCapabilities,
  isAccountProviderId,
  supportsCustomProviderModelThinking,
} from './types.js';
import {
  cloneLlmGenerationConfig,
  type LlmGenerationConfig,
} from '../../config/generation-config.js';
import { normalizeCustomProviderBaseUrl } from './baseUrl.js';

// 【補足】このファイルの役割: settings の providers（カスタムプロバイダー設定、型は unknown の生 JSON）を検証・正規化し、
// 実行時に使える CustomProviderRuntime の配列と、問題点（issues）の一覧に変換するパーサー。
// 主な呼び出し元は registry.ts の CustomProviderRegistry.replace()（→ config/config.ts が設定読み込み時に呼ぶ）。
// 設定例（イメージ）:
//   "providers": { "my-llm": { "baseUrl": "https://api.example.com/v1", "apiKey": "${MY_KEY}",
//                              "protocol": "openai", "model": "gpt-4o", "models": [{ "model": "gpt-4o", ... }] } }
// 方針:
// - 不正なプロバイダーは丸ごと無視し issue を記録する（1 つの設定ミスで他のプロバイダーまで使えなくしない）
// - 廃止されたフィールドは明示的に拒否し、移行先を案内するメッセージを出す
// - モデルの能力・容量が宣言されていなければ、控えめな既定値で「暗黙モデル（implicit）」を合成する
// 外部入力（ユーザーが書いた JSON）なので、すべての値を isRecord / readString 等で型を確かめてから使う。

// 【補足】プロバイダー ID の書式: 英数字で始まり、英数字・ドット・アンダースコア・ハイフンのみ。
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Anthropic beta tokens share the provider-id grammar; keep one source of truth.
// （訳）Anthropic の beta トークンはプロバイダー ID と同じ文法なので、定義を 1 か所にまとめる。
const ANTHROPIC_BETA_PATTERN = PROVIDER_ID_PATTERN;
// 【補足】`${VAR}` 形式の環境変数参照が展開されずに残っているかを検出する。設定読み込み時に環境変数が
// 未定義だと文字列がそのまま残るので、それを API キーとして送ってしまわないよう拒否するのに使う。
const UNRESOLVED_ENV_PATTERN = /\$\{[^}]+\}/;
const ROUTING_PURPOSES = new Set<CustomProviderRoutingPurpose>([
  'utility',
  'session_title',
  'summary',
  'compact',
  'subagent',
]);
// Generation params are no longer accepted inline on providers/models; they
// live under `model.preferences[provider/model]`. Both surfaces reject the same
// set of retired keys, differing only in the extra limit fields each carries.
// （訳）生成パラメータ（temperature 等）は、もうプロバイダー/モデルの設定内には書けない。
// `model.preferences[provider/model]` の下に書く。どちらの設定面も同じ廃止キーの集合を拒否し、
// 違いはそれぞれが追加で持つ上限系フィールドだけである。
export const REMOVED_GENERATION_FIELDS = [
  'temperature',
  'top_p',
  'topP',
  'top_k',
  'topK',
  'thinking',
  'reasoning',
  'preserve_thinking',
  'preserveThinking',
  'generation',
] as const;
// Model context capacity and output defaults belong on a
// `providers[provider].models[]` entry, not inline here.
// （訳）モデルのコンテキスト容量と出力の既定値は、ここ（プロバイダー直下）ではなく
// `providers[provider].models[]` の各エントリーに書く。
export const REMOVED_LIMIT_FIELDS = [
  'contextWindow',
  'maxOutputTokens',
] as const;
// 【補足】プロバイダー直下で拒否するフィールド（image・上限系・生成系）と、models[] の各モデル内で拒否するフィールド
// （生成系 + maxTokens）。配列のスプレッド `...X` で別の配列の要素を展開して連結している。
export const REMOVED_PROVIDER_MODEL_FIELDS = [
  'image',
  ...REMOVED_LIMIT_FIELDS,
  ...REMOVED_GENERATION_FIELDS,
] as const;
export const REMOVED_MODEL_GENERATION_FIELDS = [
  ...REMOVED_GENERATION_FIELDS,
  'maxTokens',
] as const;

// 【補足】廃止フィールドが書かれていたときの案内メッセージ（どこに書き直せばよいか）を返す。
// メッセージ文字列はユーザーに表示されるので英語のまま変更しないこと。
export function getRemovedCustomProviderFieldMessage(field: string): string {
  if ((REMOVED_LIMIT_FIELDS as readonly string[]).includes(field)) {
    return 'Model limits must be configured on a providers[provider].models[] entry.';
  }
  if (field === 'image') {
    return 'providers[provider].image has been removed; use tools.imageGen';
  }
  if (field === 'maxTokens') {
    return '`maxTokens` is a generation preference and must be configured under model.preferences[provider/model]. To configure the default output token count here, use `maxOutputTokens`.';
  }
  return 'Generation parameters must be configured under model.preferences[provider/model].';
}

// 【補足】パーサーの入口。providers オブジェクトの各エントリー（キー＝プロバイダー ID）を parseProvider で解析し、
// 成功したものを providers に、問題点はすべて issues に集める。未設定（null/undefined）なら空の結果。
// `value == null` は null と undefined の両方に一致する（=== ではなく == をあえて使う JS の慣用句）。
export function parseCustomProviderSettings(
  value: unknown,
): CustomProviderParseResult {
  if (value == null) return { providers: [], issues: [] };
  if (!isRecord(value)) {
    return {
      providers: [],
      issues: [
        {
          providerId: '*',
          message: 'providers must be an object',
        },
      ],
    };
  }

  const providers: CustomProviderRuntime[] = [];
  const issues: CustomProviderValidationIssue[] = [];
  for (const [providerId, rawProvider] of Object.entries(value)) {
    const parsed = parseProvider(providerId, rawProvider);
    issues.push(...parsed.issues);
    if (parsed.provider) {
      providers.push(parsed.provider);
    }
  }
  return { providers, issues };
}

// 【補足】プロバイダー 1 件を解析する中心関数。手順:
// 1. ID の書式チェック（アカウント型の予約 ID も拒否）→ 失敗なら即終了
// 2. 廃止フィールドの拒否、baseUrl の正規化、apiKey の検証
//    （apiKey は空文字列なら「認証なし」を表すが、Alibaba では必須。`${VAR}` が未展開なら拒否）
// 3. type（openai-compatible / alibaba）・protocol（アダプター）・authType・Anthropic 設定を解決
// 4. モデル一覧を作る: Alibaba なら組み込みモデルを先に入れ、設定の models[] で上書き・追加
// 5. 既定モデル（model、無ければ先頭のモデル）と routing で参照されたモデルが一覧に無ければ補う
// 6. タイムアウト値を読み、issue が 1 つでもあれば provider を返さない（issues だけ返す）
// issue は「フィールド名とメッセージを issues 配列に積む」ローカル関数（クロージャ）。
function parseProvider(
  providerId: string,
  value: unknown,
): {
  provider?: CustomProviderRuntime;
  issues: CustomProviderValidationIssue[];
} {
  const issues: CustomProviderValidationIssue[] = [];
  const issue = (field: string | undefined, message: string) => {
    issues.push({ providerId, ...(field ? { field } : {}), message });
  };

  if (isAccountProviderId(providerId) || !PROVIDER_ID_PATTERN.test(providerId)) {
    issue(
      undefined,
      'provider id must start with an alphanumeric character, contain only alphanumeric characters, dot, underscore, or dash, and must not be qoder or qwen-subscription',
    );
    return { issues };
  }

  if (!isRecord(value)) {
    issue(undefined, 'provider configuration must be an object');
    return { issues };
  }

  rejectRemovedFields(value, REMOVED_PROVIDER_MODEL_FIELDS, issue);

  const baseUrl = normalizeCustomProviderBaseUrl(
    readString(value['baseUrl']),
  );
  if (!baseUrl)
    issue(
      'baseUrl',
      'baseUrl must be an http(s) URL without credentials, query, or fragment',
    );

  const apiKey = value['apiKey'] === '' ? '' : readString(value['apiKey']);
  const providerType = resolveProviderType(providerId, value['type'], issue);
  const isAlibaba = providerType === 'alibaba';
  if (
    apiKey === undefined ||
    (apiKey === '' && isAlibaba) ||
    (apiKey !== '' && isUnresolvedApiKey(apiKey))
  ) {
    issue('apiKey', 'apiKey is required and must resolve from the environment');
  }
  const adapter = resolveProviderAdapter(
    providerType,
    value['protocol'],
    issue,
  );
  const authType = resolveProviderAuthType(value['authType'], issue);
  const anthropic = parseAnthropicConfig(
    value['anthropic'],
    adapter === 'anthropic-compatible',
    issue,
  );
  const builtinModels = isAlibaba ? BUILTIN_ALIBABA_MODELS : [];
  const modelOverrides = parseModels(
    providerId,
    value['models'],
    builtinModels,
    issues,
  );
  const models = mergeModels(builtinModels, modelOverrides);

  const configuredDefaultModel = readString(value['model']);
  // Builtins are seeded first, so models[0] is also the provider's builtin
  // default (e.g. the first builtin model for alibaba).
  // （訳）組み込みモデルが最初に入っているので、models[0] はそのプロバイダーの組み込み既定モデルでもある
  // （例: alibaba なら最初の組み込みモデル）。
  const defaultModel = configuredDefaultModel ?? models[0]?.modelId;
  if (!defaultModel) {
    issue('model', 'model or models[0].model is required');
  } else if (!models.some((model) => model.modelId === defaultModel)) {
    // A concise custom-provider config may declare only `model`.
    // （訳）簡潔なカスタムプロバイダー設定では `model` だけを宣言することがある。
    // 【補足】models[] を書かずに model だけ書いた場合は createDefaultModel（通常の既定コンテキスト長）で、
    // models[] があるのに既定モデルが含まれていない場合や Alibaba の場合は createImplicitCustomProviderModel
    // （「暗黙モデル」用の容量。Alibaba なら 200K と思考能力付き）でモデルを補う。どちらも implicit 扱いの推定値。
    if (!isAlibaba && modelOverrides.length === 0) {
      models.push(createDefaultModel(defaultModel));
    } else {
      models.push(createImplicitCustomProviderModel(defaultModel, providerType));
    }
  }

  // 【補足】routing（用途別モデル指定）で参照されているがモデル一覧に無いモデルも、暗黙モデルとして補う。
  const routing = parseRouting(providerId, value['routing'], issues);
  const modelIds = new Set(models.map((model) => model.modelId));
  for (const modelId of Object.values(routing)) {
    if (!modelId) continue;
    if (!modelIds.has(modelId)) {
      models.push(createImplicitCustomProviderModel(modelId, providerType));
      modelIds.add(modelId);
    }
  }

  const firstPayloadTimeoutMs =
    readPositiveInteger(value['firstPayloadTimeoutMs']) ??
    DEFAULT_CUSTOM_PROVIDER_FIRST_PAYLOAD_TIMEOUT_MS;
  const streamIdleTimeoutMs = readNonNegativeInteger(
    value['streamIdleTimeoutMs'],
  );
  if (
    issues.length > 0 ||
    !baseUrl ||
    apiKey === undefined ||
    !defaultModel
  ) {
    return { issues };
  }

  return {
    provider: {
      providerId,
      type: providerType,
      displayName:
        readString(value['displayName']) ?? formatProviderName(providerId),
      adapter,
      authType,
      baseUrl,
      apiKey,
      defaultModel,
      routing,
      models: new Map(models.map((model) => [model.modelId, model])),
      timeouts: {
        firstPayloadTimeoutMs,
        ...(streamIdleTimeoutMs && streamIdleTimeoutMs > 0
          ? { streamIdleTimeoutMs }
          : {}),
      },
      ...(anthropic ? { anthropic } : {}),
    },
    issues,
  };
}

// 【補足】設定の protocol 値から通信アダプターを決める。未指定または 'openai' なら type と同じ
// （openai-compatible / alibaba）、それ以外は responses / anthropic / gemini に対応付ける。不正値は issue を積んで既定に戻す。
function resolveProviderAdapter(
  providerType: CustomProviderType,
  value: unknown,
  issue: (field: string | undefined, message: string) => void,
): CustomProviderAdapterKind {
  if (value === undefined || value === 'openai') {
    return providerType;
  }
  if (value === 'openai-responses') {
    return 'openai-responses';
  }
  if (value === 'anthropic') {
    return 'anthropic-compatible';
  }
  if (value === 'gemini') {
    return 'gemini';
  }
  issue(
    'protocol',
    'protocol must be openai, openai-responses, anthropic, or gemini',
  );
  return providerType;
}

// 【補足】認証方式。未指定なら 'bearer'（Authorization: Bearer ヘッダー）。
function resolveProviderAuthType(
  value: unknown,
  issue: (field: string | undefined, message: string) => void,
): CustomProviderAuthType {
  if (
    value === 'bearer' ||
    value === 'api-key' ||
    value === 'google-api-key'
  ) {
    return value;
  }
  if (value !== undefined) {
    issue(
      'authType',
      'authType must be bearer, api-key, or google-api-key',
    );
  }
  return 'bearer';
}

// 【補足】プロバイダー種別。type 未指定のときは ID が 'alibaba' / 'aliyun-bailian' なら alibaba、
// それ以外は openai-compatible。type に別名 'aliyun-bailian' を書いても alibaba として扱う。
function resolveProviderType(
  providerId: string,
  value: unknown,
  issue: (field: string | undefined, message: string) => void,
): CustomProviderType {
  if (value === undefined) {
    return providerId === ALIBABA_PROVIDER ||
      providerId === ALIYUN_BAILIAN_PROVIDER_ALIAS
      ? 'alibaba'
      : 'openai-compatible';
  }
  if (value === ALIYUN_BAILIAN_PROVIDER_ALIAS) return 'alibaba';
  const parsed = readEnum(value, CUSTOM_PROVIDER_TYPES);
  if (parsed) return parsed;
  issue(
    'type',
    'type must be openai-compatible, alibaba, or aliyun-bailian',
  );
  return 'openai-compatible';
}

// 【補足】Anthropic 互換プロバイダー用の追加設定（anthropic-version ヘッダー・beta ヘッダー・クエリパラメータ・キャッシュ）を解析する。
// protocol が anthropic でないのに anthropic 設定が書かれていればエラー。未指定の項目は builtins.ts の既定値を使う。
function parseAnthropicConfig(
  value: unknown,
  enabled: boolean,
  issue: (field: string | undefined, message: string) => void,
): CustomProviderAnthropicConfig | undefined {
  if (!enabled) {
    if (value !== undefined) {
      issue('anthropic', 'anthropic settings require protocol to be anthropic');
    }
    return undefined;
  }

  if (value !== undefined && !isRecord(value)) {
    issue('anthropic', 'anthropic must be an object');
  }
  const record = isRecord(value) ? value : {};

  let version: string | false = DEFAULT_CUSTOM_PROVIDER_ANTHROPIC_CONFIG.version;
  const rawVersion = record['version'];
  if (rawVersion === false) {
    version = false;
  } else if (typeof rawVersion === 'string') {
    const normalized = rawVersion.trim();
    if (!normalized || !hasNoControlCharacters(normalized)) {
      issue(
        'anthropic.version',
        'anthropic.version must be a non-empty HTTP header value or false',
      );
    } else {
      version = normalized;
    }
  } else if (rawVersion !== undefined) {
    issue(
      'anthropic.version',
      'anthropic.version must be a non-empty HTTP header value or false',
    );
  }

  // 【補足】HTTP ヘッダーやクエリに入る値は制御文字（改行など）を含まないか確認する。改行が混じると
  // ヘッダーインジェクション（任意のヘッダーを差し込まれる攻撃）につながるため。
  const betas = parseBetaList(record['betas'], 'anthropic.betas', issue);
  const queryParams: Record<string, string> = {};
  const rawQueryParams = record['queryParams'];
  if (rawQueryParams !== undefined && !isRecord(rawQueryParams)) {
    issue('anthropic.queryParams', 'anthropic.queryParams must be an object');
  } else if (isRecord(rawQueryParams)) {
    for (const [key, rawValue] of Object.entries(rawQueryParams)) {
      if (
        !key ||
        !hasNoControlCharacters(key) ||
        typeof rawValue !== 'string'
      ) {
        issue(
          `anthropic.queryParams.${key}`,
          'Anthropic query parameter names must be safe and values must be strings',
        );
        continue;
      }
      if (!hasNoControlCharacters(rawValue)) {
        issue(
          `anthropic.queryParams.${key}`,
          'Anthropic query parameter values must not contain control characters',
        );
        continue;
      }
      queryParams[key] = rawValue;
    }
  }

  const rawCache = record['cache'];
  if (rawCache !== undefined && !isRecord(rawCache)) {
    issue('anthropic.cache', 'anthropic.cache must be an object');
  }
  const cacheRecord = isRecord(rawCache) ? rawCache : {};
  const mode = parseEnumOption(
    cacheRecord['mode'],
    ['off', 'auto'] as const,
    DEFAULT_CUSTOM_PROVIDER_ANTHROPIC_CONFIG.cache.mode,
    'anthropic.cache.mode',
    'anthropic.cache.mode must be either off or auto',
    issue,
  );
  const ttl = parseEnumOption(
    cacheRecord['ttl'],
    ['5m', '1h'] as const,
    DEFAULT_CUSTOM_PROVIDER_ANTHROPIC_CONFIG.cache.ttl,
    'anthropic.cache.ttl',
    'anthropic.cache.ttl must be either 5m or 1h',
    issue,
  );

  return {
    version,
    betas,
    queryParams,
    cache: { mode, ttl },
  };
}

// 【補足】beta 識別子の配列を検証し、重複を除いて返す。不正な要素は issue を積んで読み飛ばす。
function parseBetaList(
  value: unknown,
  field: string,
  issue: (field: string | undefined, message: string) => void,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issue(field, `${field} must be an array of beta identifiers`);
    return [];
  }

  const betas: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const beta = readString(value[index]);
    if (!beta || !ANTHROPIC_BETA_PATTERN.test(beta)) {
      issue(
        `${field}[${index}]`,
        'Anthropic beta identifiers may contain only letters, digits, dot, underscore, and dash',
      );
      continue;
    }
    if (!seen.has(beta)) {
      seen.add(beta);
      betas.push(beta);
    }
  }
  return betas;
}

// 【補足】models[] 配列を解析する。各要素について:
// 1. オブジェクトか・model（ID）があるか・プロバイダー内で重複していないかを確認
// 2. 廃止された生成系フィールド（temperature 等）を拒否
// 3. 同じ ID の組み込みモデル（builtin）があれば、未指定の項目はその値を引き継ぐ
// 4. 優先順位は「設定の値 → 組み込みモデルの値 → 既定値」（`a ?? b ?? c` で表現）
// contextWindow を宣言せず組み込みにも無い場合は contextWindowEstimated（推定値）の印を付ける。
function parseModels(
  providerId: string,
  value: unknown,
  builtins: readonly CustomProviderModelRuntime[],
  issues: CustomProviderValidationIssue[],
): CustomProviderModelRuntime[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    issues.push({
      providerId,
      field: 'models',
      message: 'models must be an array',
    });
    return [];
  }

  const models: CustomProviderModelRuntime[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const rawModel = value[index];
    const field = `models[${index}]`;
    if (!isRecord(rawModel)) {
      issues.push({
        providerId,
        field,
        message: 'model configuration must be an object',
      });
      continue;
    }
    const modelId = readString(rawModel['model']);
    if (!modelId) {
      issues.push({
        providerId,
        field: `${field}.model`,
        message: 'model is required',
      });
      continue;
    }
    if (seen.has(modelId)) {
      issues.push({
        providerId,
        field: `${field}.model`,
        message: 'model must be unique within a provider',
      });
      continue;
    }
    seen.add(modelId);
    rejectRemovedFields(
      rawModel,
      REMOVED_MODEL_GENERATION_FIELDS,
      (removedField, message) => {
        issues.push({
          providerId,
          field: `${field}.${removedField}`,
          message,
        });
      },
    );

    const builtin = builtins.find((model) => model.modelId === modelId);
    const capabilities = parseCapabilities(
      providerId,
      `${field}.capabilities`,
      rawModel['capabilities'],
      builtin?.capabilities,
      issues,
    );
    const generationDefaults = generationDefaultsForCapabilities(
      builtin?.generationDefaults,
      capabilities,
    );
    const declaredContext = readPositiveInteger(rawModel['contextWindow']);
    models.push({
      modelId,
      displayName:
        readString(rawModel['displayName']) ?? builtin?.displayName ?? modelId,
      contextWindow:
        declaredContext ??
        builtin?.contextWindow ??
        DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW,
      ...(declaredContext === undefined && !builtin
        ? { contextWindowEstimated: true as const }
        : {}),
      maxOutputTokens:
        readPositiveInteger(rawModel['maxOutputTokens']) ??
        builtin?.maxOutputTokens ??
        DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
      capabilities,
      ...(generationDefaults ? { generationDefaults } : {}),
      maxTokensField:
        readEnum(rawModel['maxTokensField'], [
          'max_tokens',
          'max_completion_tokens',
        ]) ??
        builtin?.maxTokensField ??
        'max_tokens',
    });
  }
  return models;
}

function createDefaultModel(modelId: string): CustomProviderModelRuntime {
  return createFallbackModel(modelId, DEFAULT_CUSTOM_PROVIDER_CONTEXT_WINDOW);
}

/**
 * Creates a conservative runtime descriptor for a provider-native model that
 * was referenced without a matching `models` metadata entry.
 *
 * 日本語
 * 対応する `models` のメタデータ項目が無いまま参照された、プロバイダー固有モデルのための控えめな実行時記述子を作る。
 *
 * 【補足】registry.ts の replace()（好み設定などで参照済みのモデルを補う）からも呼ばれる。
 * 能力は「ツール使用可・画像不可・思考なし」（Alibaba は思考ありで容量 200K）という安全側の推定値。
 */
export function createImplicitCustomProviderModel(
  modelId: string,
  providerType: CustomProviderType,
): CustomProviderModelRuntime {
  if (providerType === 'alibaba') {
    return createFallbackModel(
      modelId,
      DEFAULT_IMPLICIT_ALIBABA_CONTEXT_WINDOW,
      createAlibabaThinkingCapabilities(),
    );
  }
  return createFallbackModel(
    modelId,
    DEFAULT_IMPLICIT_CUSTOM_PROVIDER_CONTEXT_WINDOW,
  );
}

function createFallbackModel(
  modelId: string,
  contextWindow: number,
  thinking: CustomProviderThinkingCapabilities = disabledThinkingCapabilities(),
): CustomProviderModelRuntime {
  return {
    modelId,
    displayName: modelId,
    contextWindow,
    contextWindowEstimated: true,
    maxOutputTokens: DEFAULT_CUSTOM_PROVIDER_MAX_OUTPUT_TOKENS,
    implicit: true,
    capabilities: {
      tools: true,
      vision: false,
      thinking,
    },
    maxTokensField: 'max_tokens',
  };
}

// 【補足】組み込みモデル（コピー）を先に並べ、同じ ID の設定モデルで置き換え、新しい ID は末尾に追加する。
// Map は挿入順を保つので、組み込みモデルの順序（先頭が既定モデル）が維持される。
function mergeModels(
  builtins: readonly CustomProviderModelRuntime[],
  overrides: readonly CustomProviderModelRuntime[],
): CustomProviderModelRuntime[] {
  const merged = new Map(
    builtins.map((model) => [model.modelId, cloneCustomProviderModel(model)]),
  );
  for (const model of overrides) merged.set(model.modelId, model);
  return [...merged.values()];
}

/** Deep-clones a runtime model so callers can mutate copies independently. （実行時モデルを深くコピーし、呼び出し側がコピーを独立して変更できるようにする） */
// 【補足】スプレッド `{ ...model }` は浅いコピーなので、ネストした配列（thinking の modes 等）や
// generationDefaults は個別にコピーし直している。
export function cloneCustomProviderModel(
  model: CustomProviderModelRuntime,
): CustomProviderModelRuntime {
  return {
    ...model,
    capabilities: {
      ...model.capabilities,
      thinking: cloneThinkingCapabilities(model.capabilities.thinking),
    },
    ...(model.generationDefaults
      ? {
          generationDefaults: cloneLlmGenerationConfig(
            model.generationDefaults,
          ),
        }
      : {}),
  };
}

// 【補足】routing（用途 → モデル ID）を解析する。対応していない用途名や空のモデル ID は issue にする。
// 例: { "session_title": "small-model", "compact": "long-context-model" }
// `purpose as CustomProviderRoutingPurpose` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
// 直前の ROUTING_PURPOSES.has() で値を確認済みなので安全。
function parseRouting(
  providerId: string,
  value: unknown,
  issues: CustomProviderValidationIssue[],
): Partial<Record<CustomProviderRoutingPurpose, string>> {
  if (value == null) return {};
  if (!isRecord(value)) {
    issues.push({
      providerId,
      field: 'routing',
      message: 'routing must be an object',
    });
    return {};
  }
  const routing: Partial<Record<CustomProviderRoutingPurpose, string>> = {};
  for (const [purpose, rawModel] of Object.entries(value)) {
    if (!ROUTING_PURPOSES.has(purpose as CustomProviderRoutingPurpose)) {
      issues.push({
        providerId,
        field: `routing.${purpose}`,
        message: 'unsupported routing purpose',
      });
      continue;
    }
    const modelId = readString(rawModel);
    if (!modelId) {
      issues.push({
        providerId,
        field: `routing.${purpose}`,
        message: 'routing target must be a non-empty model id',
      });
      continue;
    }
    routing[purpose as CustomProviderRoutingPurpose] = modelId;
  }
  return routing;
}

// 【補足】モデルの能力（ツール使用・画像入力・キャッシュ制御・思考）を解析する。
// 未指定の項目は fallback（組み込みモデルの能力）→ 既定値（tools=true, vision=false）の順で補う。
function parseCapabilities(
  providerId: string,
  field: string,
  value: unknown,
  fallback: CustomProviderModelCapabilities | undefined,
  issues: CustomProviderValidationIssue[],
): CustomProviderModelCapabilities {
  const record = isRecord(value) ? value : {};
  const cacheControl =
    readBoolean(record['cacheControl']) ?? fallback?.cacheControl;
  return {
    tools: readBoolean(record['tools']) ?? fallback?.tools ?? true,
    vision: readBoolean(record['vision']) ?? fallback?.vision ?? false,
    ...(cacheControl !== undefined ? { cacheControl } : {}),
    thinking: parseThinkingCapabilities(
      providerId,
      `${field}.thinking`,
      record['thinking'],
      fallback?.thinking,
      issues,
    ),
  };
}

// 【補足】思考（thinking）能力の設定を解析する。設定例:
//   "thinking": { "modes": ["enabled"], "requiresBudgetForEnabled": false,
//                 "supportsEffort": true, "supportedEffortLevels": ["low", "high"] }
// 主なルール:
// - thinking 未指定なら fallback（組み込みモデル）のコピー、それも無ければ「思考なし」
// - オブジェクトで書くなら modes は必須。preferredMode は modes に含まれる値でなければならない
// - 旧フィールド mode / supportsBudget は廃止として拒否
// - requiresBudgetForEnabled は modes に enabled があるときだけ意味を持ち、既定は fallback → true
// - effort 対応は supportsEffort（真偽値）か supportedEffortLevels（明示リスト）で宣言。
//   最終的には「対応レベルの一覧」1 つにまとめる（対応なし → []、リスト指定なし → 全レベル）
// - requiredBetasForEffort / supportedEffortLevels を書くなら supportsEffort が true であること
// addIssue はフィールドパスに "thinking." 等の接頭辞を付けて issue を積むローカル関数。
function parseThinkingCapabilities(
  providerId: string,
  field: string,
  value: unknown,
  fallback: CustomProviderThinkingCapabilities | undefined,
  issues: CustomProviderValidationIssue[],
): CustomProviderThinkingCapabilities {
  const addIssue = (suffix: string, message: string) => {
    issues.push({
      providerId,
      field: suffix ? `${field}.${suffix}` : field,
      message,
    });
  };

  if (value === undefined) {
    return fallback
      ? cloneThinkingCapabilities(fallback)
      : disabledThinkingCapabilities();
  }
  if (!isRecord(value)) {
    addIssue('', 'thinking capability must be an object');
    return fallback
      ? cloneThinkingCapabilities(fallback)
      : disabledThinkingCapabilities();
  }

  const rawModes = value['modes'];
  if (rawModes === undefined) {
    addIssue('modes', 'thinking.modes is required for object configuration');
  }
  const modes = parseEnumList(
    rawModes,
    CUSTOM_PROVIDER_THINKING_WIRE_MODES,
    'modes',
    'thinking modes must be enabled or adaptive',
    addIssue,
  );

  const rawPreferredMode = value['preferredMode'];
  const preferredMode = readEnum(
    rawPreferredMode,
    CUSTOM_PROVIDER_THINKING_WIRE_MODES,
  );
  if (rawPreferredMode !== undefined && preferredMode === undefined) {
    addIssue(
      'preferredMode',
      'thinking.preferredMode must be enabled or adaptive',
    );
  } else if (preferredMode && !modes.includes(preferredMode)) {
    addIssue(
      'preferredMode',
      'thinking.preferredMode must be included in thinking.modes',
    );
  }

  if ('mode' in value) {
    addIssue('mode', 'thinking.mode has been removed; use thinking.modes');
  }
  if ('supportsBudget' in value) {
    addIssue(
      'supportsBudget',
      'thinking.supportsBudget has been removed; budget support is derived from thinking.modes',
    );
  }
  const rawRequiresBudgetForEnabled = value['requiresBudgetForEnabled'];
  const configuredRequiresBudgetForEnabled = readBoolean(
    rawRequiresBudgetForEnabled,
  );
  if (
    rawRequiresBudgetForEnabled !== undefined &&
    configuredRequiresBudgetForEnabled === undefined
  ) {
    addIssue(
      'requiresBudgetForEnabled',
      'thinking.requiresBudgetForEnabled must be a boolean',
    );
  } else if (
    configuredRequiresBudgetForEnabled !== undefined &&
    !modes.includes('enabled')
  ) {
    addIssue(
      'requiresBudgetForEnabled',
      'thinking.requiresBudgetForEnabled requires thinking.modes to include enabled',
    );
  }
  const requiresBudgetForEnabled = modes.includes('enabled')
    ? (configuredRequiresBudgetForEnabled ??
      fallback?.requiresBudgetForEnabled ??
      true)
    : undefined;
  const rawSupportsEffort = value['supportsEffort'];
  if (
    rawSupportsEffort !== undefined &&
    readBoolean(rawSupportsEffort) === undefined
  ) {
    addIssue('supportsEffort', 'thinking.supportsEffort must be a boolean');
  }
  const explicitEffortLevels = parseEnumList(
    value['supportedEffortLevels'],
    CUSTOM_PROVIDER_REASONING_EFFORT_LEVELS,
    'supportedEffortLevels',
    'thinking effort levels must be low, medium, high, xhigh, or max',
    addIssue,
  );
  const supportsEffort =
    readBoolean(rawSupportsEffort) ??
    (value['supportedEffortLevels'] !== undefined
      ? explicitEffortLevels.length > 0
      : undefined) ??
    false;
  const requiredBetasForEffort =
    value['requiredBetasForEffort'] === undefined
      ? []
      : parseBetaList(
          value['requiredBetasForEffort'],
          `${field}.requiredBetasForEffort`,
          (issueField, message) =>
            issues.push({
              providerId,
              ...(issueField ? { field: issueField } : {}),
              message,
            }),
        );

  if (requiredBetasForEffort.length > 0 && !supportsEffort) {
    addIssue(
      'requiredBetasForEffort',
      'requiredBetasForEffort requires supportsEffort to be true',
    );
  }
  if (explicitEffortLevels.length > 0 && !supportsEffort) {
    addIssue(
      'supportedEffortLevels',
      'supportedEffortLevels requires supportsEffort to be true',
    );
  }
  // Settings declare effort support either coarsely (`supportsEffort`) or as an
  // explicit level list. Both collapse into one resolved list here so no
  // consumer has to re-derive "omitted means every level".
  // （訳）設定では effort 対応を大まかに（`supportsEffort`）宣言することも、明示的なレベル一覧で宣言することもできる。
  // ここで両者を 1 つの解決済みリストにまとめるので、利用側が「省略＝全レベル」を自分で導き直す必要はない。
  return {
    modes,
    ...(preferredMode ? { preferredMode } : {}),
    ...(requiresBudgetForEnabled !== undefined
      ? { requiresBudgetForEnabled }
      : {}),
    supportedEffortLevels: !supportsEffort
      ? []
      : explicitEffortLevels.length > 0
        ? explicitEffortLevels
        : [...CUSTOM_PROVIDER_REASONING_EFFORT_LEVELS],
    requiredBetasForEffort,
  };
}

/**
 * Validates a `thinking.<property>` array of enum strings, dropping duplicates
 * and reporting one issue per rejected entry. `undefined` yields an empty list
 * without an issue so callers own the "required" rule.
 *
 * 日本語
 * `thinking.<property>` の列挙文字列配列を検証する。重複は取り除き、拒否した要素ごとに issue を 1 つ報告する。
 * `undefined` は issue なしで空リストを返すので、「必須かどうか」のルールは呼び出し側が受け持つ。
 * 【補足】`<T extends string>` はジェネリクス（Java の `<T extends String>` に相当）。allowed の要素型がそのまま戻り値の型になる。
 */
function parseEnumList<T extends string>(
  value: unknown,
  allowed: readonly T[],
  property: string,
  itemMessage: string,
  addIssue: (suffix: string, message: string) => void,
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    addIssue(property, `thinking.${property} must be an array`);
    return [];
  }

  const parsed: T[] = [];
  for (let index = 0; index < value.length; index++) {
    const candidate = readEnum(value[index], allowed);
    if (candidate === undefined) {
      addIssue(`${property}[${index}]`, itemMessage);
    } else if (!parsed.includes(candidate)) {
      parsed.push(candidate);
    }
  }
  return parsed;
}

function disabledThinkingCapabilities(): CustomProviderThinkingCapabilities {
  return {
    modes: [],
    supportedEffortLevels: [],
    requiredBetasForEffort: [],
  };
}

function cloneThinkingCapabilities(
  capabilities: CustomProviderThinkingCapabilities,
): CustomProviderThinkingCapabilities {
  return {
    ...capabilities,
    modes: [...capabilities.modes],
    supportedEffortLevels: [...capabilities.supportedEffortLevels],
    requiredBetasForEffort: [...capabilities.requiredBetasForEffort],
  };
}

// 【補足】組み込みモデルの既定生成設定を、ユーザーが上書きした能力に合わせて調整する。
// ユーザーが思考を無効にした（modes が空）なら reasoning 設定を取り除く。ただし preserve（過去の思考内容を
// 保持するか）の指定だけは残す。結果が空オブジェクトなら undefined を返す。
function generationDefaultsForCapabilities(
  defaults: LlmGenerationConfig | undefined,
  capabilities: CustomProviderModelCapabilities,
): LlmGenerationConfig | undefined {
  if (!defaults) return undefined;
  const cloned = cloneLlmGenerationConfig(defaults);
  if (supportsCustomProviderModelThinking(capabilities)) return cloned;

  const preserve = cloned.reasoning?.preserve;
  if (preserve === undefined) delete cloned.reasoning;
  else cloned.reasoning = { preserve };
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}

function rejectRemovedFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  issue: (field: string, message: string) => void,
): void {
  for (const field of fields) {
    if (!(field in value)) continue;
    issue(field, getRemovedCustomProviderFieldMessage(field));
  }
}

/** An API key is unusable when absent or still an unexpanded env reference. （API キーが無いか、環境変数参照が展開されないまま残っている場合は使えない） */
function isUnresolvedApiKey(value: string | undefined): boolean {
  return !value || UNRESOLVED_ENV_PATTERN.test(value);
}

// 【補足】以下は unknown 型の値を安全に読み取る小さなヘルパー群。期待した型でなければ undefined を返す。
// readString は前後の空白を除き、空文字列なら undefined。
function readString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function hasNoControlCharacters(value: string): boolean {
  // Hand-rolled rather than a regex: `no-control-regex` rejects the
  // equivalent character class.
  // （訳）正規表現ではなく手書きにしている。ESLint の `no-control-regex` ルールが同等の文字クラスを拒否するため。
  // 【補足】0x00〜0x1F（改行・タブ等）と 0x7F（DEL）を制御文字として扱う。
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

// Undefined falls back to the default; any other unexpected value is reported.
// （訳）undefined なら既定値に戻す。それ以外の想定外の値は issue として報告する。
function parseEnumOption<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
  path: string,
  message: string,
  issue: (path: string, message: string) => void,
): T {
  const parsed = readEnum(raw, allowed);
  if (parsed !== undefined) return parsed;
  if (raw !== undefined) issue(path, message);
  return fallback;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return allowed.includes(value as T) ? (value as T) : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

// 【補足】「null でも配列でもない普通のオブジェクト」か判定する型ガード。戻り値の型 `value is X` により、
// true を返した分岐では TypeScript が value を Record<string, unknown> として扱える。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】displayName 未指定時の表示名を ID から作る。例: "my-local_llm" → "My Local Llm"。
function formatProviderName(providerId: string): string {
  return providerId
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
