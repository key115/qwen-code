/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import stripJsonComments from 'strip-json-comments';
import {
  resolveEnvVarsInObject,
  toPlainJsonValue,
  type CustomProviderModelSetting,
  type CustomProviderSetting,
  type SettingsService,
} from '@qwen-code/resource';
import { Storage } from '../../config/storage.js';
import { parseCustomProviderSettings } from './parser.js';
import { checkCustomProviderConnection } from './check.js';
import {
  isAccountProviderId,
  supportsCustomProviderModelThinking,
  type CustomProviderRuntime,
} from './types.js';
import {
  addCredentialSecrets,
  customModelProviderConfigError,
  createConfigOperationLog,
  isCustomProviderConfigInput,
  parseOutputTokenPreference,
  persistModelPreference,
  requireBoolean,
  requireEnum,
  requireEnumArray,
  requirePositiveInteger,
  requireRecord,
  requireString,
  requireStringArray,
  rethrowConfigPersistFailure,
} from '../impl/customModelProviderConfigCommon.js';
import { CustomModelProviderConfigLog } from '../impl/customModelProviderConfigLog.js';

// 【補足】このファイルの役割: ユーザー設定ファイル（~/.qwen/settings.json 等のグローバル設定）の `providers` セクションに
// 対する CRUD（一覧・作成・更新・削除）と接続テストを提供する「管理面（control plane）」のクラス。
// UI（CLI のモデル設定画面など）や SDK からの設定変更要求を受け、入力を検証してから設定ファイルに書き込む。
// 呼び出し元の例: config/config.ts の getCustomProviderManager() 経由で
// packages/harness/cli/src/ui/utils/localCustomModels.ts や cli/src/interactiveProjectRuntime.ts が使う。
// 重要な設計:
// - 書き込みは mutateProviders() で「最新の設定を読み直して変更 → 書き戻す」をロック付きで行う（同時更新への備え）
// - 書き込む前に parser.ts の parseCustomProviderSettings で検証し、不正な設定を保存しない
// - API キーなどの秘密は、ログに出る前に addCredentialSecrets で伏せ字対象として登録する
// - 一覧などで返す情報（CustomModelProviderConfigInfo）には API キーを含めない

// 【補足】UI/API 上の protocol 名。内部のアダプター種別（types.ts の CustomProviderAdapterKind）とは名前が少し異なり、
// protocolFromAdapter() で相互に対応付ける（例: 'anthropic' ⇔ 'anthropic-compatible'）。
export type CustomModelProviderProtocol =
  | 'openai'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini';

// 【補足】一覧表示用のプロバイダー情報（API キーを含まない）。models の maxInputTokens はコンテキストウィンドウ長。
export interface CustomModelProviderConfigInfo {
  providerId: string;
  displayName: string;
  baseUrl: string;
  providerType: 'openai-compatible' | 'alibaba';
  protocol: CustomModelProviderProtocol;
  authType: 'bearer' | 'api-key' | 'google-api-key';
  defaultModelId: string;
  models: Array<{
    id: string;
    displayName: string;
    vision: boolean;
    reasoning: boolean;
    maxInputTokens: number;
    maxOutputTokens: number;
    reasoningEfforts?: string[];
  }>;
}

// 【補足】作成（create）・接続テスト（check）時の入力。providerId・baseUrl・apiKey は必須。
// 下の UpdateCustomModelProviderConfigInput は更新用で、providerId 以外はすべて省略可能（指定した項目だけ上書き）。
export interface CustomModelProviderConfigInput {
  providerId: string;
  baseUrl: string;
  /** For compatible providers, an empty value configures an unauthenticated endpoint. （互換プロバイダーでは、空の値にすると認証なしのエンドポイントとして設定される） */
  apiKey: string;
  type?: 'openai-compatible' | 'alibaba' | 'aliyun-bailian';
  protocol?: CustomModelProviderProtocol;
  authType?: 'bearer' | 'api-key' | 'google-api-key';
  displayName?: string;
  model?: string;
  models?: CustomProviderModelSetting[];
}

export interface UpdateCustomModelProviderConfigInput {
  providerId: string;
  baseUrl?: string;
  apiKey?: string;
  type?: 'openai-compatible' | 'alibaba' | 'aliyun-bailian';
  protocol?: CustomModelProviderProtocol;
  authType?: 'bearer' | 'api-key' | 'google-api-key';
  displayName?: string;
  model?: string;
  models?: CustomProviderModelSetting[];
}

/** 单模型配置的编辑快照；不包含凭据。 */
// （上の中国語 JSDoc の訳）1 モデルだけを持つプロバイダー設定の編集用スナップショット。資格情報は含まない。
// 【補足】revision は取得時点の設定内容のハッシュ。updateModel() で保存するときに再計算して比較し、
// 編集中に他から設定が変更されていたら保存を拒否する（楽観的ロック: optimistic locking）。
// hasApiKey は「API キーが設定済みか」だけを示し、キーそのものは渡さない。
export interface CustomProviderModelEdit {
  providerId: string;
  modelKey: string;
  revision: string;
  protocol: CustomModelProviderProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  model: CustomProviderModelSetting;
}

/**
 * user settings 里 `providers` 的控制面增删改查；只接受 providerId 形状的入参。
 * 不含任何账号或运行时准入判定，调用方负责在写入前自行过门。
 *
 * 日本語（上の中国語の訳）
 * user settings の `providers` に対する管理面の CRUD（追加・削除・変更・参照）。providerId 形式の入力だけを受け付ける。
 * アカウントや実行環境に関する利用可否の判定は一切含まないので、書き込み前のチェックは呼び出し側が自分で行う。
 *
 * 【補足】settingsService はユーザー設定ファイルの読み書きを担うサービス（@qwen-code/resource パッケージ）。
 * `constructor(private readonly x: T)` は「引数を同名の private readonly フィールドとして自動で保持する」
 * TypeScript のパラメータプロパティ構文（Java でフィールド宣言＋代入を書くのと同じ効果）。
 */
export class CustomProviderManager {
  constructor(private readonly settingsService: SettingsService) {}

  list(requestId?: string): Promise<CustomModelProviderConfigInfo[]> {
    return this.readProviders(requestId);
  }

  /** 只返回本地配置摘要；列出配置不授予执行权限，实际推理仍经过权限校验。 */
  // （上の中国語 JSDoc の訳）ローカル設定の概要だけを返す。設定を一覧できても実行権限が与えられるわけではなく、
  // 実際の推論は引き続き権限チェックを通る。
  // 【補足】uid（ユーザー ID）が空なら拒否する以外は list() と同じ処理。
  async listCached(
    uid: string,
    requestId?: string,
  ): Promise<CustomModelProviderConfigInfo[]> {
    if (!uid.trim())
      throw customModelProviderConfigError(
        'invalid',
        'Cached provider listing requires uid',
      );
    return this.readProviders(requestId);
  }

  // 【補足】プロバイダーを新規作成する。流れ:
  // 1. 操作ログ（createConfigOperationLog）を作り、log.run() の中で処理（失敗時の記録や例外の整形をまとめて行う）
  // 2. 入力を検証して設定形式に変換 → parser で検証（不正なら 'invalid' エラー）
  // 3. 設定ファイルを読み直したうえで、同じ ID が既にあれば 'alreadyExists' エラー、無ければ追加して保存
  // log.context({ stage: ... }) は、どの段階で失敗したかをログに残すための目印。
  async create(
    input: unknown,
    requestId?: string,
  ): Promise<{ providerId: string }> {
    const log = createConfigOperationLog('create', input, requestId);
    return log.run(async () => {
      const parsed = parseCustomCreate(requireCustomProviderRecord(input));
      log.context({ stage: 'validation' });
      const setting = toCustomProviderSetting(parsed);
      validateCustomProvider(parsed.providerId, setting);
      await this.mutateProviders((providers) => {
        log.context({ stage: 'lookup' });
        if (Object.hasOwn(providers, parsed.providerId)) {
          throw customModelProviderConfigError(
            'alreadyExists',
            'Custom Provider already exists',
          );
        }
        providers[parsed.providerId] = setting;
      }, log);
      log.context({ provider_id: parsed.providerId });
      return { providerId: parsed.providerId };
    });
  }

  // 【補足】既存プロバイダーを部分更新する。指定された項目だけを現在の設定に上書きし（patchCustomProviderSetting）、
  // 検証を通ったら保存する。存在しなければ 'notFound'。設定ファイル内の未知の拡張フィールドは保持される。
  async update(input: unknown, requestId?: string): Promise<void> {
    const log = createConfigOperationLog('update', input, requestId);
    return log.run(async () => {
      const parsed = parseCustomUpdate(requireCustomProviderRecord(input));
      await this.mutateProviders((providers) => {
        log.context({ stage: 'lookup' });
        const current = providers[parsed.providerId];
        if (!isRecord(current)) {
          throw customModelProviderConfigError(
            'notFound',
            'Custom Provider was not found',
          );
        }
        const next = patchCustomProviderSetting(current, parsed);
        log.context({ stage: 'validation' });
        validateCustomProvider(parsed.providerId, next);
        providers[parsed.providerId] = next;
      }, log);
    });
  }

  async delete(input: unknown, requestId?: string): Promise<void> {
    const log = createConfigOperationLog('delete', input, requestId);
    return log.run(async () => {
      const providerId = requireString(
        requireCustomProviderRecord(input, 'target')['providerId'],
        'providerId',
      );
      await this.mutateProviders((providers) => {
        log.context({ stage: 'lookup' });
        if (!Object.hasOwn(providers, providerId)) {
          throw customModelProviderConfigError(
            'notFound',
            'Custom Provider was not found',
          );
        }
        delete providers[providerId];
      }, log);
    });
  }

  // 【補足】モデルごとの好み設定（主に出力トークン数）を `model.preferences["provider/model"]` に保存する。
  // 変更内容（patch）が無ければ何もしない。
  async setModelPreferences(input: unknown, requestId?: string): Promise<void> {
    const log = createConfigOperationLog(
      'set_model_preferences',
      input,
      requestId,
    );
    return log.run(async () => {
      const { providerId, model, patch } = this.parseModelPreferences(input);
      if (!patch) return;
      persistModelPreference(
        this.settingsService,
        providerId,
        `${providerId}/${model}`,
        patch,
      );
    });
  }

  // 【補足】好み設定の入力を検証する。アカウント型プロバイダー（Qoder 等）は対象外。
  // 対象モデルがユーザー設定内のそのプロバイダーに実在することも確認する（環境変数を展開してから解析）。
  private parseModelPreferences(input: unknown) {
    const record = requireCustomProviderRecord(input);
    const providerId = requireString(record['providerId'], 'providerId');
    if (isAccountProviderId(providerId)) {
      throw customModelProviderConfigError(
        'invalid',
        'Only Custom Provider models support this operation',
      );
    }
    const model = requireString(record['model'], 'model');
    const patch = parseOutputTokenPreference(record, ['providerId', 'model']);
    const setting = this.readUserProviders()[providerId];
    const parsed = parseCustomProviderSettings(
      resolveEnvVarsInObject({ [providerId]: setting }),
    );
    if (!parsed.providers[0]?.models.has(model)) {
      throw customModelProviderConfigError(
        'notFound',
        'Custom Provider model was not found in user settings',
      );
    }
    return { providerId, model, patch };
  }

  // 【補足】保存せずに接続テストだけを行う（設定ウィザードの「接続確認」ボタンなど）。
  // 入力を検証して実行時設定に変換し、check.ts の checkCustomProviderConnection で実際に推論を 1 回試す。
  // signal を log.run にも渡し、ユーザーがキャンセルした場合の扱いを揃える。
  async check(
    input: unknown,
    signal?: AbortSignal,
    requestId?: string,
  ): Promise<void> {
    const log = createConfigOperationLog('check', input, requestId);
    return log.run(async () => {
      const parsed = parseCustomCreate(requireCustomProviderRecord(input));
      log.context({ stage: 'validation' });
      const provider = validateCustomProvider(
        parsed.providerId,
        toCustomProviderSetting(parsed),
      );
      log.context({ stage: 'upstream_check', model: provider.defaultModel });
      await checkCustomProviderConnection(
        provider,
        this.settingsService,
        signal,
      );
    }, signal);
  }

  /** 主动读取最新 user 配置，生成不含凭据的单模型编辑快照。 */
  // （上の中国語 JSDoc の訳）最新の user 設定を能動的に読み直し、資格情報を含まない 1 モデル分の編集スナップショットを作る。
  // 【補足】編集できるのは「1 プロバイダーに 1 モデルだけ」の単純な設定に限る（UI の簡易編集向け）。
  // 次のいずれかなら undefined（編集不可）を返す: 設定が無い・検証エラーがある・モデルが 1 つでない・
  // キーが一致しない・未対応のアダプター。戻り値の model には、解析後の値（既定値で補完済み）と
  // 元の設定の未知フィールドを合わせて入れる。contextWindow は推定値なら含めない（ユーザーが書いた値だけ出す）。
  // modelKey.slice(0, indexOf('/')) で "provider/model" からプロバイダー ID を取り出している。
  getModelEdit(modelKey: string): CustomProviderModelEdit | undefined {
    const providerId = modelKey.slice(0, modelKey.indexOf('/'));
    const providers = this.readUserProviders();
    const own = providers[providerId];
    const parsed = parseCustomProviderSettings(
      resolveEnvVarsInObject({ [providerId]: own }),
    );
    const provider = parsed.providers[0];
    const descriptor = provider?.models.values().next().value;
    if (
      !isRecord(own) ||
      parsed.issues.length ||
      provider?.models.size !== 1 ||
      !descriptor ||
      `${providerId}/${descriptor.modelId}` !== modelKey ||
      ![
        'openai-compatible',
        'openai-responses',
        'anthropic-compatible',
        'gemini',
      ].includes(provider.adapter)
    )
      return undefined;
    const setting = own as unknown as CustomProviderSetting;
    const raw = setting.models?.find(
      (model) => model.model === descriptor.modelId,
    );
    return {
      providerId,
      modelKey,
      revision: providerRevision(own),
      protocol: protocolFromAdapter(provider.adapter),
      baseUrl: provider.baseUrl,
      hasApiKey: Boolean(provider.apiKey),
      model: {
        ...raw,
        model: descriptor.modelId,
        displayName: raw?.displayName ?? descriptor.displayName,
        ...(!descriptor.contextWindowEstimated
          ? { contextWindow: descriptor.contextWindow }
          : {}),
        maxOutputTokens: descriptor.maxOutputTokens,
        capabilities: {
          ...raw?.capabilities,
          tools: descriptor.capabilities.tools,
          vision: descriptor.capabilities.vision,
          thinking: {
            ...descriptor.capabilities.thinking,
            modes: [...descriptor.capabilities.thinking.modes],
            supportedEffortLevels: [
              ...descriptor.capabilities.thinking.supportedEffortLevels,
            ],
            requiredBetasForEffort: [
              ...descriptor.capabilities.thinking.requiredBetasForEffort,
            ],
          },
        },
      },
    };
  }

  /** 修改单模型配置；在持久化事务内校验版本并保留原始凭据和扩展字段。 */
  // （上の中国語 JSDoc の訳）1 モデル分の設定を変更する。永続化トランザクションの中で版（revision）を検証し、
  // 元の資格情報と拡張フィールドを保持する。
  // 【補足】getModelEdit() で取得した original と比べ、設定が変わっていた・モデル ID が変えられていた場合は
  // 'accessDenied' で拒否する。apiKey は入力で指定されたときだけ上書きし、省略時は既存のキーをそのまま使う。
  async updateModel(
    original: CustomProviderModelEdit,
    input: {
      baseUrl: string;
      apiKey?: string;
      model: CustomProviderModelSetting;
    },
    requestId?: string,
  ): Promise<void> {
    const log = createConfigOperationLog('update_model', input, requestId);
    await log.run(async () => {
      await this.mutateProviders((providers) => {
        const previous = requireSingleModelSetting(
          providers,
          original.modelKey,
        );
        if (
          providerRevision(previous) !== original.revision ||
          original.modelKey !== `${original.providerId}/${input.model.model}` ||
          input.model.model !== original.model.model
        ) {
          throw customModelProviderConfigError(
            'accessDenied',
            'Configuration changed or is not editable',
          );
        }
        const updated: CustomProviderSetting = {
          ...previous,
          baseUrl: input.baseUrl,
          ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
          displayName: input.model.displayName || input.model.model,
          models: [
            {
              ...previous.models?.find(
                (model) => model.model === input.model.model,
              ),
              ...input.model,
            },
          ],
        };
        validateCustomProvider(original.providerId, updated);
        providers[original.providerId] = updated;
      }, log);
    });
  }

  /** 只删除独占一个模型的 user 配置；事务内重读，避免误删并发新增的模型。 */
  // （上の中国語 JSDoc の訳）モデルを 1 つだけ持つ user 設定だけを削除する。トランザクション内で読み直し、
  // 並行して追加されたモデルを誤って消さないようにする。
  // 【補足】モデル単位の削除だが、実際にはそのモデルだけを持つプロバイダー設定ごと削除している。
  async deleteModel(modelKey: string, requestId?: string): Promise<void> {
    const log = createConfigOperationLog(
      'delete_model',
      { key: modelKey },
      requestId,
    );
    await log.run(async () => {
      await this.mutateProviders((providers) => {
        requireSingleModelSetting(providers, modelKey);
        delete providers[modelKey.slice(0, modelKey.indexOf('/'))];
      }, log);
    });
  }

  // 【補足】設定ファイルの providers を安全に書き換える共通処理（読み直し → 変更 → 書き戻し）。手順:
  // 1. グローバル（ユーザー）設定ファイルの書き込み元（source）を取得。無ければ書き込み不可としてエラー
  // 2. source.mutate() のコールバックに最新の設定内容（latest）が渡される。providers をプレーンな JSON にコピー
  // 3. 既存の各プロバイダーの API キーをログ伏せ字対象に登録（エラーメッセージ等に紛れても出力されないように）
  // 4. 呼び出し側の mutate() で変更。例外が出たら覚えておき、false を返して書き込みを中止
  // 5. 成功なら latest['providers'] を差し替えて true を返す → 設定ファイルに保存される
  // 6. コールバックの外で、覚えておいた例外を改めて投げる（mutate のコールバック内で投げると
  //    設定サービス側の処理を壊しうるので、いったん外に持ち出している【推測】）
  // JSON の構文エラー（SyntaxError）なら stage を 'parse' として記録し、rethrowConfigPersistFailure で
  // 利用者向けのエラーに変換して投げ直す。
  private async mutateProviders(
    mutate: (providers: Record<string, unknown>) => void,
    log: CustomModelProviderConfigLog,
  ): Promise<void> {
    try {
      log.context({ stage: 'lock', storage: 'settings.providers' });
      const source = this.settingsService.peekUserSettingsSource(
        Storage.getGlobalSettingsPath(),
      );
      if (!source) throw new Error('User settings are not writable');
      let mutationError: unknown;
      source.mutate((latest) => {
        const current = latest['providers'];
        const providers = isRecord(current)
          ? toPlainJsonValue<Record<string, unknown>>(current)
          : {};
        for (const provider of Object.values(providers))
          addCredentialSecrets(log, provider);
        try {
          mutate(providers);
        } catch (error) {
          mutationError = error;
          return false;
        }
        log.context({
          stage: 'persist',
          storage: 'settings.providers',
          storage_step: 'write',
        });
        latest['providers'] = providers;
        return true;
      });
      if (mutationError) throw mutationError;
      log.context({ persisted: true, storage_step: 'complete' });
    } catch (error) {
      if (error instanceof SyntaxError) log.context({ stage: 'parse' });
      rethrowConfigPersistFailure(error);
    }
  }

  // 【補足】ユーザー設定ファイルを（キャッシュを無効化して）ディスクから読み直し、providers を返す。
  // settings.json はコメント付き JSON（JSONC）を許すので、strip-json-comments でコメントを取り除いてから JSON.parse する。
  // ここでは環境変数（`${VAR}`）は展開しない。展開は検証・投影の直前に resolveEnvVarsInObject で行う。
  private readUserProviders(): Record<string, unknown> {
    const source = this.settingsService.peekUserSettingsSource(
      Storage.getGlobalSettingsPath(),
    );
    if (!source) throw new Error('User settings source is unavailable');
    source.invalidate();
    const text = source.read();
    const settings = requireRecord(
      text === undefined ? {} : JSON.parse(stripJsonComments(text)),
      'settings',
    );
    return isRecord(settings['providers']) ? settings['providers'] : {};
  }

  // 【補足】list() / listCached() の実体。設定を読み、秘密をログ伏せ字対象に登録し、
  // 解析して公開用の CustomModelProviderConfigInfo[] に変換する（不正なプロバイダーは警告ログを出して除外）。
  private async readProviders(
    requestId: string | undefined,
  ): Promise<CustomModelProviderConfigInfo[]> {
    const log = new CustomModelProviderConfigLog('list', requestId);
    return log.run(async () => {
      log.context({ storage: 'settings.providers', stage: 'read' });
      log.context({ stage: 'parse' });
      const stored = this.readUserProviders();
      for (const provider of Object.values(stored))
        addCredentialSecrets(log, provider);
      log.context({ stage: 'validation' });
      const providers = projectCustomProviders(stored, log);
      log.context({
        stage: 'list',
        custom_provider_count: providers.length,
      });
      return providers;
    });
  }
}

/** 无 providerId 的入参属于宿主扩展的配置形状，不归本管理器处理。 */
// （上の中国語 JSDoc の訳）providerId を持たない入力は、ホスト側が拡張した別形式の設定なので、このマネージャーでは扱わない。
// 【補足】入力がオブジェクトで、かつ文字列の providerId を持つことを確認する。満たさなければ 'accessDenied'。
function requireCustomProviderRecord(
  input: unknown,
  field = 'config',
): Record<string, unknown> {
  const record = requireRecord(input, field);
  if (!isCustomProviderConfigInput(record)) {
    throw customModelProviderConfigError(
      'accessDenied',
      'Only Custom Provider configurations are available in this runtime',
    );
  }
  return record;
}

// 【補足】「投影（project）」= 内部表現から外部に見せる形へ変換すること。環境変数を展開して解析し、
// 問題点は警告ログに記録したうえで、有効なプロバイダーだけを公開用の形に変換する。
function projectCustomProviders(
  value: unknown,
  log: CustomModelProviderConfigLog,
): CustomModelProviderConfigInfo[] {
  const resolved = resolveEnvVarsInObject(value);
  const parsed = parseCustomProviderSettings(resolved);
  for (const issue of parsed.issues) {
    log.warning('invalid_custom_provider_field', new Error(issue.message), {
      stage: 'validation',
      provider_id: issue.providerId,
      field: issue.field ?? 'provider',
    });
  }
  log.context({ custom_provider_issue_count: parsed.issues.length });
  return parsed.providers.map(projectCustomProvider);
}

function projectCustomProvider(
  provider: CustomProviderRuntime,
): CustomModelProviderConfigInfo {
  const protocol = protocolFromAdapter(provider.adapter);
  return {
    providerId: provider.providerId,
    displayName: provider.displayName,
    baseUrl: provider.baseUrl,
    defaultModelId: provider.defaultModel,
    providerType: provider.type,
    protocol,
    authType: provider.authType,
    models: [...provider.models.values()].map((model) => ({
      id: model.modelId,
      displayName: model.displayName,
      vision: model.capabilities.vision,
      reasoning: supportsCustomProviderModelThinking(model.capabilities),
      maxInputTokens: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      ...(model.capabilities.thinking.supportedEffortLevels.length > 0
        ? {
            reasoningEfforts: [
              ...model.capabilities.thinking.supportedEffortLevels,
            ],
          }
        : {}),
    })),
  };
}

function protocolFromAdapter(adapter: string): CustomModelProviderProtocol {
  if (adapter === 'openai-responses') return 'openai-responses';
  if (adapter === 'anthropic-compatible') return 'anthropic';
  if (adapter === 'gemini') return 'gemini';
  return 'openai';
}

// 【補足】作成用入力を settings.json に保存する形（CustomProviderSetting）に変換する。providerId はキーになるので含めない。
// 省略された項目はキーごと出さない（`...(x !== undefined ? { x } : {})`）ので、設定ファイルに undefined が残らない。
function toCustomProviderSetting(
  input: CustomModelProviderConfigInput,
): CustomProviderSetting {
  return {
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    ...(input.type !== undefined ? { type: input.type } : {}),
    ...(input.protocol !== undefined ? { protocol: input.protocol } : {}),
    ...(input.authType !== undefined ? { authType: input.authType } : {}),
    ...(input.displayName !== undefined
      ? { displayName: input.displayName }
      : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.models !== undefined
      ? { models: structuredClone(input.models) }
      : {}),
  };
}

// 【補足】現在の設定を深くコピーし、更新入力で指定された既知のキーだけを上書きする。
// 未知のキー（拡張フィールド）はそのまま残る。
function patchCustomProviderSetting(
  current: Record<string, unknown>,
  input: UpdateCustomModelProviderConfigInput,
): Record<string, unknown> {
  const next = structuredClone(current);
  for (const key of [
    'baseUrl',
    'apiKey',
    'type',
    'protocol',
    'authType',
    'displayName',
    'model',
    'models',
  ] as const) {
    if (input[key] !== undefined) next[key] = structuredClone(input[key]);
  }
  return next;
}

// 【補足】1 プロバイダー分の設定を parser.ts で検証し、成功なら実行時設定を返す。
// 失敗なら問題点を "field: message; ..." 形式にまとめた 'invalid' エラーを投げる（最後の引数は問題のあったフィールド名一覧）。
function validateCustomProvider(
  providerId: string,
  setting: unknown,
): CustomProviderRuntime {
  const parsed = parseCustomProviderSettings(
    resolveEnvVarsInObject({ [providerId]: setting }),
  );
  const provider = parsed.providers[0];
  if (provider) return provider;
  const message = parsed.issues
    .filter((issue) => issue.providerId === providerId)
    .map((issue) => `${issue.field ? `${issue.field}: ` : ''}${issue.message}`)
    .join('; ');
  throw customModelProviderConfigError(
    'invalid',
    message || 'Invalid Custom Provider',
    undefined,
    parsed.issues
      .filter((issue) => issue.providerId === providerId)
      .map((issue) => issue.field ?? 'provider')
      .join(','),
  );
}

// 【補足】設定内容（環境変数展開後）の SHA-256 ハッシュを版（revision）として使う。内容が 1 文字でも変われば値が変わる。
function providerRevision(provider: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(resolveEnvVarsInObject(provider)))
    .digest('hex');
}

// 【補足】modelKey のプロバイダー設定が「検証エラーなし・モデルが 1 つだけ・そのモデルが modelKey と一致」で
// あることを確認して返す。条件を満たさなければ編集不可として 'accessDenied'。
// `own as unknown as X` は二段階の型アサーション。互換性の無い型どうしでも強制的に X として扱わせる書き方。
function requireSingleModelSetting(
  providers: Record<string, unknown>,
  modelKey: string,
): CustomProviderSetting {
  const providerId = modelKey.slice(0, modelKey.indexOf('/'));
  const own = providers[providerId];
  const parsed = parseCustomProviderSettings(
    resolveEnvVarsInObject({ [providerId]: own }),
  );
  const models = parsed.providers[0]?.models;
  if (
    !isRecord(own) ||
    parsed.issues.length ||
    models?.size !== 1 ||
    `${providerId}/${models.keys().next().value}` !== modelKey
  ) {
    throw customModelProviderConfigError(
      'accessDenied',
      'Configuration changed or is not editable',
    );
  }
  return own as unknown as CustomProviderSetting;
}

// 【補足】以下は外部入力（unknown）を型付きの入力オブジェクトに変換する検証関数群。
// require* ヘルパー（impl/customModelProviderConfigCommon.ts）が型・値を確認し、不正なら 'invalid' エラーを投げる。
// parser.ts の検証（設定全体の意味的な整合性）とは別に、まず「入力の形」をここで確かめる二段構え。
function parseCustomCreate(
  record: Record<string, unknown>,
): CustomModelProviderConfigInput {
  return {
    providerId: requireString(record['providerId'], 'providerId'),
    baseUrl: requireString(record['baseUrl'], 'baseUrl'),
    apiKey: requireApiKey(record['apiKey']),
    ...readOptionalCustomProviderFields(record),
  };
}

function parseCustomUpdate(
  record: Record<string, unknown>,
): UpdateCustomModelProviderConfigInput {
  return {
    providerId: requireString(record['providerId'], 'providerId'),
    ...readOptionalCustomProviderFields(record),
    ...(record['baseUrl'] !== undefined
      ? { baseUrl: requireString(record['baseUrl'], 'baseUrl') }
      : {}),
    ...(record['apiKey'] !== undefined
      ? { apiKey: requireApiKey(record['apiKey']) }
      : {}),
  };
}

function readOptionalCustomProviderFields(record: Record<string, unknown>) {
  const type = record['type'];
  const protocol = record['protocol'];
  const authType = record['authType'];
  return {
    ...(type !== undefined
      ? {
          type: requireEnum(
            type,
            ['openai-compatible', 'alibaba', 'aliyun-bailian'] as const,
            'type',
          ),
        }
      : {}),
    ...(protocol !== undefined
      ? {
          protocol: requireEnum(
            protocol,
            ['openai', 'openai-responses', 'anthropic', 'gemini'] as const,
            'protocol',
          ),
        }
      : {}),
    ...(authType !== undefined
      ? {
          authType: requireEnum(
            authType,
            ['bearer', 'api-key', 'google-api-key'] as const,
            'authType',
          ),
        }
      : {}),
    ...(record['displayName'] !== undefined
      ? { displayName: requireString(record['displayName'], 'displayName') }
      : {}),
    ...(record['model'] !== undefined
      ? { model: requireString(record['model'], 'model') }
      : {}),
    ...(record['models'] !== undefined
      ? { models: parseCustomProviderModels(record['models']) }
      : {}),
  };
}

function parseCustomProviderModels(
  value: unknown,
): CustomProviderModelSetting[] {
  if (!Array.isArray(value))
    throw customModelProviderConfigError('invalid', 'models must be an array');
  return value.map((item, index) => {
    const model = requireRecord(item, `models[${index}]`);
    return {
      model: requireString(model['model'], `models[${index}].model`),
      ...(model['displayName'] !== undefined
        ? {
            displayName: requireString(
              model['displayName'],
              `models[${index}].displayName`,
            ),
          }
        : {}),
      ...(model['contextWindow'] !== undefined
        ? {
            contextWindow: requirePositiveInteger(
              model['contextWindow'],
              `models[${index}].contextWindow`,
            ),
          }
        : {}),
      ...(model['maxOutputTokens'] !== undefined
        ? {
            maxOutputTokens: requirePositiveInteger(
              model['maxOutputTokens'],
              `models[${index}].maxOutputTokens`,
            ),
          }
        : {}),
      ...(model['capabilities'] !== undefined
        ? {
            capabilities: parseCustomProviderCapabilities(
              model['capabilities'],
              `models[${index}].capabilities`,
            ),
          }
        : {}),
    };
  });
}

function parseCustomProviderCapabilities(
  value: unknown,
  field: string,
): NonNullable<CustomProviderModelSetting['capabilities']> {
  const capabilities = requireRecord(value, field);
  return {
    ...(capabilities['tools'] !== undefined
      ? { tools: requireBoolean(capabilities['tools'], `${field}.tools`) }
      : {}),
    ...(capabilities['vision'] !== undefined
      ? { vision: requireBoolean(capabilities['vision'], `${field}.vision`) }
      : {}),
    ...(capabilities['cacheControl'] !== undefined
      ? {
          cacheControl: requireBoolean(
            capabilities['cacheControl'],
            `${field}.cacheControl`,
          ),
        }
      : {}),
    ...(capabilities['thinking'] !== undefined
      ? {
          thinking: parseCustomProviderThinkingCapabilities(
            capabilities['thinking'],
            `${field}.thinking`,
          ),
        }
      : {}),
  };
}

function parseCustomProviderThinkingCapabilities(
  value: unknown,
  field: string,
): NonNullable<
  NonNullable<CustomProviderModelSetting['capabilities']>['thinking']
> {
  const thinking = requireRecord(value, field);
  return {
    modes: requireEnumArray(
      thinking['modes'],
      ['enabled', 'adaptive'] as const,
      `${field}.modes`,
    ),
    ...(thinking['preferredMode'] !== undefined
      ? {
          preferredMode: requireEnum(
            thinking['preferredMode'],
            ['enabled', 'adaptive'] as const,
            `${field}.preferredMode`,
          ),
        }
      : {}),
    ...(thinking['requiresBudgetForEnabled'] !== undefined
      ? {
          requiresBudgetForEnabled: requireBoolean(
            thinking['requiresBudgetForEnabled'],
            `${field}.requiresBudgetForEnabled`,
          ),
        }
      : {}),
    ...(thinking['supportsEffort'] !== undefined
      ? {
          supportsEffort: requireBoolean(
            thinking['supportsEffort'],
            `${field}.supportsEffort`,
          ),
        }
      : {}),
    ...(thinking['supportedEffortLevels'] !== undefined
      ? {
          supportedEffortLevels: requireEnumArray(
            thinking['supportedEffortLevels'],
            ['low', 'medium', 'high', 'xhigh', 'max'] as const,
            `${field}.supportedEffortLevels`,
          ),
        }
      : {}),
    ...(thinking['requiredBetasForEffort'] !== undefined
      ? {
          requiredBetasForEffort: requireStringArray(
            thinking['requiredBetasForEffort'],
            `${field}.requiredBetasForEffort`,
          ),
        }
      : {}),
  };
}

// 【補足】API キーは空文字列（認証なし）を許す。それ以外は空でない文字列でなければならない。
function requireApiKey(value: unknown): string {
  return value === '' ? '' : requireString(value, 'apiKey');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
