/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Ajv, type ValidateFunction } from 'ajv';
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import autoRecallInstanceConfigSchema from '../schemas/auto-recall-instance-config.schema.json' with { type: 'json' };
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import dialectSchema from '../schemas/dialect.schema.json' with { type: 'json' };
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import instanceConfigSchema from '../schemas/instance-config.schema.json' with { type: 'json' };
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import writeInstanceConfigSchema from '../schemas/write-instance-config.schema.json' with { type: 'json' };
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import writeDialectSchema from '../schemas/write-dialect.schema.json' with { type: 'json' };
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import deleteInstanceConfigSchema from '../schemas/delete-instance-config.schema.json' with { type: 'json' };
// eslint-disable-next-line import/no-internal-modules -- bundle the canonical package schema
import deleteDialectSchema from '../schemas/delete-dialect.schema.json' with { type: 'json' };
import type {
  DialectV1,
  InstanceConfigV2,
  InstanceConfigV3,
  WriteInstanceConfigV4,
  WriteDialectV1,
  DeleteInstanceConfigV5,
  DeleteDialectV1,
} from './types.js';

// 【補足】このファイルの役割: 各設定ファイル（instance / dialect、検索・自動検索・書き込み・削除用）を
// JSON Schema で検証するパーサー群。スキーマ本体はパッケージ同梱の schemas/*.schema.json で、
// 上の `import ... with { type: 'json' }`（import attributes 構文）で JSON をモジュールとして読み込み、
// esbuild でバンドルに埋め込む。管理者向けドキュメント（README）と同じスキーマを正として使うのが狙い。
// ajv は JSON Schema バリデーター。compile() で検証関数を事前生成しておき、毎回のパース時に再利用する。
// strict: true はスキーマ自体の曖昧な記述をエラーにし、allErrors: true は最初のエラーで止めず全件を検査する。
// 呼び出し元: config.ts / write-config.ts / delete-config.ts。
const ajv = new Ajv({ allErrors: true, strict: true });
const validateInstance = ajv.compile(instanceConfigSchema);
const validateAutoRecallInstance = ajv.compile(autoRecallInstanceConfigSchema);
const validateDialect = ajv.compile(dialectSchema);
const validateWriteInstance = ajv.compile(writeInstanceConfigSchema);
const validateWriteDialect = ajv.compile(writeDialectSchema);
const validateDeleteInstance = ajv.compile(deleteInstanceConfigSchema);
const validateDeleteDialect = ajv.compile(deleteDialectSchema);

// 【補足】設定エラー。各エントリーポイント（main.ts など）はこの例外のメッセージだけを stderr に表示する。
export class ConfigurationError extends Error {}

// 【補足】以下の parse* 関数は「検証して、型付きの値として返す」関数。検証に失敗すると
// 中身（パスや値）を含まない固定メッセージの ConfigurationError を投げる。
export function parseInstanceConfig(value: unknown): InstanceConfigV2 {
  return parseInstance(
    validateInstance,
    value,
    'Mem0 extension instance configuration is invalid.',
  );
}

export function parseAutoRecallInstanceConfig(
  value: unknown,
): InstanceConfigV3 {
  return parseInstance(
    validateAutoRecallInstance,
    value,
    'Mem0 extension auto-recall configuration is invalid.',
  );
}

export function parseDialect(value: unknown): DialectV1 {
  requireValid(
    validateDialect,
    value,
    'Mem0 extension dialect configuration is invalid.',
  );
  return value as DialectV1;
}

export function parseWriteInstanceConfig(
  value: unknown,
): WriteInstanceConfigV4 {
  return parseInstance(
    validateWriteInstance,
    value,
    'Mem0 extension write configuration is invalid.',
  );
}

export function parseWriteDialect(value: unknown): WriteDialectV1 {
  requireValid(
    validateWriteDialect,
    value,
    'Mem0 extension write dialect is invalid.',
  );
  return value as WriteDialectV1;
}

export function parseDeleteInstanceConfig(
  value: unknown,
): DeleteInstanceConfigV5 {
  return parseInstance(
    validateDeleteInstance,
    value,
    'Mem0 extension delete configuration is invalid.',
  );
}

export function parseDeleteDialect(value: unknown): DeleteDialectV1 {
  requireValid(
    validateDeleteDialect,
    value,
    'Mem0 extension delete dialect is invalid.',
  );
  return value as DeleteDialectV1;
}

// 【補足】`asserts value is object` はアサーション関数（assertion function）の戻り値型。
// この関数が例外を投げずに戻れば、以降のコードで value を object として扱える（型の絞り込み）。
function requireValid(
  validate: ValidateFunction,
  value: unknown,
  message: string,
): asserts value is object {
  if (!validate(value)) {
    throw new ConfigurationError(message);
  }
}

// 【補足】インスタンス設定共通のパース処理。検証後、省略可能な endpoint.basePath（既定 ''）と
// endpoint.allowInsecureHttp（既定 false）を補完して返す。これにより後続コードは undefined を気にしなくてよい。
function parseInstance<
  T extends
    | InstanceConfigV2
    | InstanceConfigV3
    | WriteInstanceConfigV4
    | DeleteInstanceConfigV5,
>(validate: ValidateFunction, value: unknown, message: string): T {
  requireValid(validate, value, message);
  const parsed = value as T;
  return {
    ...parsed,
    endpoint: {
      ...parsed.endpoint,
      basePath: parsed.endpoint.basePath ?? '',
      allowInsecureHttp: parsed.endpoint.allowInsecureHttp ?? false,
    },
  };
}
