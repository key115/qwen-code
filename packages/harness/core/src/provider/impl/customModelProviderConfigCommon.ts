/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Custom Provider 配置操作共用的 wire 常量、错误码、入参校验器和日志工具。
 *
 * 日本語（上の中国語コメントの訳）
 * カスタムプロバイダー設定の操作（一覧・作成・更新・削除・接続確認）で共通に使う、通信用（wire）定数、
 * エラーコード、入力値の検証関数、ログ補助。
 */

// 【補足】このファイルの役割: BYOK（Bring Your Own Key: 利用者自身の API キーを持ち込む）設定を
// SDK / IDE などの外部クライアントから CRUD するための共通部品。
// - 主な利用者: provider/custom/customProviderManager.ts（list/create/update/delete/check の実処理）。
// - 入力は外部から届く JSON（unknown 型）なので、require* 系の関数で型と値を実行時に検証し、
//   不正なら field 名付きの CustomModelProviderConfigError（code=BYOK_CONFIG_INVALID）を投げる。
// - ログには API キーなどの秘密情報が出ないよう、CustomModelProviderConfigLog にマスク対象を登録する。

import {
  resolveEnvVarsInObject,
  type SettingsService,
} from '@qwen-code/resource';
import type { ModelConfig } from '../model/model.js';
import { CustomModelProviderConfigLog } from './customModelProviderConfigLog.js';
import { ModelConfigStore } from './modelConfigStore.js';

/** 对外协议字符串：SDK 已依赖这些值，只能新增不能改值。 */
// （上の中国語コメントの訳）外部向けプロトコル文字列。SDK がこれらの値に依存しているため、追加はできるが値の変更は不可。
// 【補足】`as const` を付けると各値が string ではなく 'list_byok_configs' のようなリテラル型になり、
// オブジェクト全体も readonly になる（Java の enum 定数に近い使い方）。
export const CUSTOM_MODEL_PROVIDER_CONFIG_WIRE = {
  subtype: {
    list: 'list_byok_configs',
    create: 'create_byok_config',
    update: 'update_byok_config',
    delete: 'delete_byok_config',
    check: 'check_byok_config',
  },
  capability: {
    management: 'byok_config_management_v1',
    read: 'byok_config_read_v1',
  },
  checkError: {
    failed: 'BYOK_CHECK_FAILED',
    cancelled: 'BYOK_CHECK_CANCELLED',
  },
} as const;

// 【補足】設定操作のエラーコード一覧。クライアント（SDK）へそのまま返される。
export const CUSTOM_MODEL_PROVIDER_CONFIG_ERROR = {
  notFound: 'BYOK_CONFIG_NOT_FOUND',
  alreadyExists: 'BYOK_CONFIG_ALREADY_EXISTS',
  invalid: 'BYOK_CONFIG_INVALID',
  authRequired: 'BYOK_CONFIG_AUTH_REQUIRED',
  accessDenied: 'BYOK_CONFIG_ACCESS_DENIED',
  persistFailed: 'BYOK_CONFIG_PERSIST_FAILED',
} as const;

// 【補足】code の型 `(typeof X)[keyof typeof X]` は「X の値のどれか」というユニオン型
// （'BYOK_CONFIG_NOT_FOUND' | 'BYOK_CONFIG_ALREADY_EXISTS' | ...）。コンストラクタ引数の
// `readonly code` はパラメータプロパティで、宣言と同時にフィールドとして保持される。
export class CustomModelProviderConfigError extends Error {
  constructor(
    readonly code: (typeof CUSTOM_MODEL_PROVIDER_CONFIG_ERROR)[keyof typeof CUSTOM_MODEL_PROVIDER_CONFIG_ERROR],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CustomModelProviderConfigError';
  }
}

// 【補足】更新・削除対象の指定方法。設定キー（key）またはプロバイダー ID（providerId）のどちらかで参照する。
export type CustomModelProviderConfigReference =
  | { key: string }
  | { providerId: string };

// 【補足】エラー生成のヘルパー。key（'invalid' 等）からコードを引き、cause（元エラー）と field（不正だった
// 入力項目名。UI でどの欄が悪いかを示すため）を必要なときだけ付ける。
export function customModelProviderConfigError(
  key: keyof typeof CUSTOM_MODEL_PROVIDER_CONFIG_ERROR,
  message: string,
  cause?: unknown,
  field?: string,
): CustomModelProviderConfigError {
  return Object.assign(
    new CustomModelProviderConfigError(
      CUSTOM_MODEL_PROVIDER_CONFIG_ERROR[key],
      message,
      {
        ...(cause !== undefined ? { cause } : {}),
      },
    ),
    field ? { field } : {},
  );
}

// 【補足】settings 保存時の例外を、既知の設定エラーならそのまま、それ以外は persistFailed に包んで投げ直す。
// 戻り値型 never は「必ず例外を投げて正常には戻らない」ことを表す。
export function rethrowConfigPersistFailure(error: unknown): never {
  if (error instanceof CustomModelProviderConfigError) throw error;
  throw customModelProviderConfigError(
    'persistFailed',
    'Failed to persist model provider configuration',
    error,
  );
}

// 【補足】入力中の apiKey と parameters の各文字列値を、ログのマスク対象として登録する。
// 生の値・前後空白を除いた値・環境変数（$VAR 形式）を展開した値の 3 通りを登録し、どの形でログに出ても隠す。
export function addCredentialSecrets(
  log: CustomModelProviderConfigLog,
  input: unknown,
): void {
  if (!isRecord(input)) return;
  const values = [
    input['apiKey'],
    ...(isRecord(input['parameters'])
      ? Object.values(input['parameters'])
      : []),
  ];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    log.addSecrets(value, value.trim(), resolveEnvVarsInObject(value).trim());
  }
}

// 【補足】設定操作 1 回分のログオブジェクトを作る。秘密情報のマスク登録に加え、providerId や model などの
// 識別用フィールドをログ文脈に入れ、update 操作では「どの項目が変更されたか」（changed_fields）も記録する。
export function createConfigOperationLog(
  operation: string,
  input: unknown,
  requestId?: string,
): CustomModelProviderConfigLog {
  const log = new CustomModelProviderConfigLog(operation, requestId);
  if (!isRecord(input)) return log;
  addCredentialSecrets(log, input);
  const fields = {
    providerId: 'provider_id',
    key: 'config_key',
    provider: 'provider',
    model: 'model',
    protocol: 'protocol',
    baseUrl: 'base_url',
  };
  for (const [key, field] of Object.entries(fields)) {
    if (typeof input[key] === 'string') log.context({ [field]: input[key] });
  }
  if (operation === 'update') {
    const mutableFields = [
      'baseUrl',
      'apiKey',
      'parameters',
      'type',
      'protocol',
      'authType',
      'displayName',
      'model',
      'models',
      'style',
      'reasoningEffort',
      'contextWindow',
    ];
    log.context({
      changed_fields: mutableFields
        .filter((field) => input[field] !== undefined)
        .join(','),
    });
  }
  return log;
}

/** Custom Provider 入参以 providerId 判别；其余形状由宿主扩展实现处理。 */
// （上の中国語コメントの訳）カスタムプロバイダーの入力は providerId の有無で判別する。それ以外の形は
// ホスト側の拡張実装が処理する。
// 【補足】戻り値型 `input is ...` は型ガード。true を返した後の呼び出し側では input がその型として扱われる
// （Java の instanceof パターンマッチに近い）。
export function isCustomProviderConfigInput(
  input: unknown,
): input is Record<string, unknown> & { providerId: string } {
  return isRecord(input) && hasStringProperty(input, 'providerId');
}

// 【補足】以下 require* / validate* 系は入力検証ヘルパー。条件を満たさなければ field 名付きの
// 'invalid' エラーを投げ、満たせば正規化した値（文字列は trim 済み）を返す。
export function validateOptionalPositiveInteger(
  value: number | undefined,
  field: string,
): void {
  if (value !== undefined) requirePositiveInteger(value, field);
}

export function requireRecord(
  value: unknown,
  field: string,
): Record<string, unknown> {
  if (!isRecord(value))
    throw customModelProviderConfigError(
      'invalid',
      `${field} must be an object`,
      undefined,
      field,
    );
  return value;
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw customModelProviderConfigError(
      'invalid',
      `${field} must be a non-empty string`,
      undefined,
      field,
    );
  }
  return value.trim();
}

export function requireStringRecord(
  value: unknown,
  field: string,
): Record<string, string> {
  const record = requireRecord(value, field);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item !== 'string') {
      throw customModelProviderConfigError(
        'invalid',
        `${field}.${key} must be a string`,
        undefined,
        `${field}.${key}`,
      );
    }
    result[key] = item;
  }
  return result;
}

export function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw customModelProviderConfigError(
      'invalid',
      `${field} must be a positive integer`,
      undefined,
      field,
    );
  }
  return value;
}

/** `maxTokens: null` clears the saved preference; omitting it is a no-op. （`maxTokens: null` は保存済み設定を消去し、省略した場合は何もしない） */
// 【補足】出力トークン上限の設定変更リクエストを解析する。identityFields（対象を特定するキー）と
// preferences.maxTokens 以外の項目が含まれていたらエラーにする（未対応項目を黙って無視しないため）。
// 戻り値: undefined=変更なし、{ context: { maxOutputTokens } }=設定パッチ（undefined なら削除）。
export function parseOutputTokenPreference(
  record: Record<string, unknown>,
  identityFields: readonly string[],
): ModelConfig | undefined {
  const preferences = requireRecord(record['preferences'], 'preferences');
  if (
    Object.keys(record).some(
      (key) => key !== 'preferences' && !identityFields.includes(key),
    ) ||
    Object.keys(preferences).some((key) => key !== 'maxTokens')
  ) {
    throw customModelProviderConfigError(
      'invalid',
      'Only preferences.maxTokens is supported',
    );
  }
  const maxTokens = preferences['maxTokens'];
  if (maxTokens === undefined) return undefined;
  return {
    context: {
      maxOutputTokens:
        maxTokens === null
          ? undefined
          : requirePositiveInteger(maxTokens, 'preferences.maxTokens'),
    },
  };
}

// 【補足】モデル設定パッチをユーザースコープの settings に直接書き込む（プロバイダーインスタンスを介さない静的保存）。
// 失敗したら persistFailed エラーにする。
export function persistModelPreference(
  settingsService: SettingsService,
  providerId: string,
  key: string,
  patch: ModelConfig,
): void {
  if (
    !ModelConfigStore.persist(
      { providerId, settingsService, scope: 'user' },
      key,
      patch,
    )
  ) {
    throw customModelProviderConfigError(
      'persistFailed',
      'Failed to persist model output preference',
    );
  }
}

export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw customModelProviderConfigError(
      'invalid',
      `${field} must be a boolean`,
      undefined,
      field,
    );
  }
  return value;
}

export function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw customModelProviderConfigError(
      'invalid',
      `${field} must be an array`,
      undefined,
      field,
    );
  }
  return value.map((item, index) => requireString(item, `${field}[${index}]`));
}

// 【補足】`<const T extends readonly string[]>` は const 型パラメータ。allowed に ['a','b'] を渡すと
// T が readonly ['a','b'] と推論され、戻り値 `T[number]` が 'a' | 'b' という具体的なユニオン型になる。
export function requireEnumArray<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  field: string,
): Array<T[number]> {
  if (!Array.isArray(value)) {
    throw customModelProviderConfigError(
      'invalid',
      `${field} must be an array`,
      undefined,
      field,
    );
  }
  return value.map((item, index) =>
    requireEnum(item, allowed, `${field}[${index}]`),
  );
}

export function requireEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  field: string,
): T[number] {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw customModelProviderConfigError(
      'invalid',
      `${field} has an unsupported value`,
      undefined,
      field,
    );
  }
  return value as T[number];
}

// 【補足】「配列でも null でもない普通のオブジェクト」かを判定する型ガード（typeof null === 'object' に注意）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasStringProperty<Key extends string>(
  record: Record<string, unknown>,
  key: Key,
): record is Record<string, unknown> & Record<Key, string> {
  return typeof record[key] === 'string';
}
