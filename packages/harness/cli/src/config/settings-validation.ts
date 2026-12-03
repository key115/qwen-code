/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json の内容を検証するための Zod スキーマを、
// 設定スキーマ定義（settingsSchema.ts / @qwen-code/resource の SETTINGS_SCHEMA）から自動生成する。
// Zod は TypeScript 向けの実行時バリデーションライブラリ（Java の Bean Validation に近い役割）。
// 主な利用箇所:
// - config/createCliSettingsService.ts・config/config.ts（createValidation: getSettingsZodSchema として登録）
// - config/settings.ts（読み込み時の検証と formatValidationError によるエラー表示）
// - config/settingsContentValidator.ts（ファイル内容の検証メッセージ生成）
// - config/settingsCompatibility.ts（validateSettings で互換性判定）
// 構成: 「定義 → Zod スキーマ」変換関数群（build*）と、生成結果のキャッシュ（getSettingsZodSchema）、
// エラー整形（formatValidationError）の 3 つに分かれる。

import { z } from 'zod';
import type {
  SettingsDefinition,
  SettingsSchemaReferences,
  SettingsService,
} from '@qwen-code/resource';
import { getRemovedCustomProviderFieldMessage } from '@qwen-code/core';
import {
  getSettingsSchema,
  type SettingDefinition,
  type SettingCollectionDefinition,
  type SettingsSchema,
  SETTINGS_SCHEMA_REFERENCES,
} from './settingsSchema.js';

// 【補足】SettingsService に設定規則（スキーマ・既定値・検証器）が登録済みであることを保証して
// その定義を返す。未設定のまま CLI の設定を解決しようとするのはプログラムの誤りなので例外にする。
// config/settings.ts や thread-manager の configurationHandlers.ts から呼ばれる。
export function requireSettingsDefinition(
  service: SettingsService,
): Readonly<SettingsDefinition> {
  const definition = service.getDefinition();
  if (!definition) {
    throw new Error(
      'SettingsService must be configured with settings rules before resolving CLI settings',
    );
  }
  return definition;
}

interface NumberConstraints {
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  exclusiveMaximum?: number;
}

// 【補足】JSON Schema 風の数値制約（minimum / exclusiveMinimum など）を Zod の
// .min() / .gt() などに対応付ける。integer が true なら整数のみ許可する。
// Zod のスキーマは不変（immutable）で、各メソッドは新しいスキーマを返すので再代入している。
function buildNumberSchema(
  source?: NumberConstraints,
  integer = false,
): z.ZodNumber {
  let schema = integer ? z.number().int() : z.number();
  if (typeof source?.exclusiveMinimum === 'number') {
    schema = schema.gt(source.exclusiveMinimum);
  }
  if (typeof source?.minimum === 'number') {
    schema = schema.min(source.minimum);
  }
  if (typeof source?.exclusiveMaximum === 'number') {
    schema = schema.lt(source.exclusiveMaximum);
  }
  if (typeof source?.maximum === 'number') {
    schema = schema.max(source.maximum);
  }
  return schema;
}

// 【補足】未知のキーの扱い。passthrough は未知キーをそのまま残し、strip は取り除く。
// ReferenceSchemas は「参照名（例: MCPServerConfig）→ Zod スキーマ」の登録表。
type UnknownKeysMode = 'passthrough' | 'strip';
type ReferenceSchemas = Map<string, z.ZodTypeAny>;

// Helper to build Zod schema from the JSON-schema-like definitions
// JSON Schema に似た定義から Zod スキーマを作る補助関数。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildZodSchemaFromJsonSchema(
  // 【補足】def は JSON Schema 風の任意構造なので any で受ける（下の行は lint 抑止の特殊コメント）。
  // oxlint-disable-next-line typescript/no-explicit-any
  def: any,
  refs: ReferenceSchemas,
  unknownKeysMode: UnknownKeysMode = 'passthrough',
): z.ZodTypeAny {
  // Lazy so a nested ref resolves regardless of declaration order in
  // this validator's registry, which is still being populated.
  // 検証器のレジストリはまだ構築中なので、遅延解決にする。
  // これにより、宣言順にかかわらず入れ子の参照を解決できる。
  // 【補足】z.lazy() は「スキーマを使う瞬間に初めて関数を呼ぶ」遅延評価。参照先が
  // 後から refs に登録されても、検証時点で引けるので問題ない（相互参照・再帰型にも対応できる）。
  if (typeof def.ref === 'string') {
    const ref: string = def.ref;
    return z.lazy(() => {
      const schema = refs.get(ref);
      if (!schema) throw new Error(`Unknown settings schema ref: ${ref}`);
      return schema;
    });
  }
  if (def.anyOf) {
    return z.union(
      // 【補足】anyOf は「いずれかに一致すればよい」なので z.union に変換する（次の 2 行は lint 抑止）。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // oxlint-disable-next-line typescript/no-explicit-any
      def.anyOf.map((d: any) =>
        buildZodSchemaFromJsonSchema(d, refs, unknownKeysMode),
      ),
    );
  }

  if (def.type === 'string') {
    if (def.enum) return z.enum(def.enum as [string, ...string[]]);
    return z.string();
  }
  if (def.type === 'number') return buildNumberSchema(def);
  if (def.type === 'integer') return buildNumberSchema(def, true);
  if (def.type === 'boolean') {
    if (Array.isArray(def.enum) && def.enum.length === 1) {
      return z.literal(def.enum[0]);
    }
    return z.boolean();
  }

  if (def.type === 'array') {
    if (def.items) {
      return z.array(
        buildZodSchemaFromJsonSchema(def.items, refs, unknownKeysMode),
      );
    }
    return z.array(z.unknown());
  }

  if (def.type === 'object') {
    let schema;
    if (def.properties) {
      const shape: Record<string, z.ZodTypeAny> = {};
      // 【補足】各プロパティを再帰的に変換し、required に含まれないものは optional にする（次の 2 行は lint 抑止）。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // oxlint-disable-next-line typescript/no-explicit-any
      for (const [key, propDef] of Object.entries(def.properties) as any) {
        let propSchema = buildZodSchemaFromJsonSchema(
          propDef,
          refs,
          unknownKeysMode,
        );
        if (
          def.required &&
          Array.isArray(def.required) &&
          def.required.includes(key)
        ) {
          // keep it required
          // 必須のままにする。
        } else {
          propSchema = propSchema.optional();
        }
        shape[key] = propSchema;
      }
      schema =
        unknownKeysMode === 'strip'
          ? z.object(shape).strip()
          : z.object(shape).passthrough();
    } else {
      schema = z.object({}).passthrough();
    }

    // 【補足】additionalProperties が false なら未知キーをエラーにし（strict）、
    // オブジェクトなら未知キーの値をそのスキーマで検証する（catchall）。
    if (def.additionalProperties === false) {
      schema = schema.strict();
    } else if (typeof def.additionalProperties === 'object') {
      schema = schema.catchall(
        buildZodSchemaFromJsonSchema(
          def.additionalProperties,
          refs,
          unknownKeysMode,
        ),
      );
    }

    return schema;
  }

  return z.unknown();
}

/**
 * Builds a Zod enum schema from options array
 */
// 選択肢の配列から Zod の列挙スキーマを作る。
function buildEnumSchema(
  options: ReadonlyArray<{ value: string | number | boolean; label: string }>,
): z.ZodTypeAny {
  if (!options || options.length === 0) {
    throw new Error(
      `Enum type must have options defined. Check your settings schema definition.`,
    );
  }
  const values = options.map((opt) => opt.value);
  if (values.every((v) => typeof v === 'string')) {
    return z.enum(values as [string, ...string[]]);
  } else if (values.every((v) => typeof v === 'number')) {
    return z.union(
      values.map((v) => z.literal(v)) as [
        z.ZodLiteral<number>,
        z.ZodLiteral<number>,
        ...Array<z.ZodLiteral<number>>,
      ],
    );
  } else {
    return z.union(
      values.map((v) => z.literal(v)) as [
        z.ZodLiteral<string | number | boolean>,
        z.ZodLiteral<string | number | boolean>,
        ...Array<z.ZodLiteral<string | number | boolean>>,
      ],
    );
  }
}

/**
 * Builds a Zod object shape from properties record
 */
// プロパティの対応表から Zod オブジェクトの構造を作る。
function buildObjectShapeFromProperties(
  properties: Record<string, SettingDefinition>,
  refs: ReferenceSchemas,
): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, childDef] of Object.entries(properties)) {
    shape[key] = buildZodSchemaFromDefinition(childDef, refs);
  }
  return shape;
}

/**
 * Builds a Zod schema for primitive types (string, number, boolean)
 */
// プリミティブ型（string、number、boolean）に対応する Zod スキーマを作る。
function buildPrimitiveSchema(
  type: 'string' | 'number' | 'boolean',
  constraints?: NumberConstraints,
): z.ZodTypeAny {
  switch (type) {
    case 'string':
      return z.string();
    case 'number':
      return buildNumberSchema(constraints);
    case 'boolean':
      return z.boolean();
    default:
      return z.unknown();
  }
}

// 【補足】SETTINGS_SCHEMA_REFERENCES.definitions に宣言された共有型（MCPServerConfig など）を
// Zod スキーマに変換して登録表を作る。fieldValidators があれば superRefine で
// フィールド単位の独自検証を追加し、投げられた例外を Zod の issue（エラー項目）に変換する。
// MCPServerConfig だけ 'strip' にしているのは、未宣言のフィールドを MCP クライアントへ渡さないため。
function buildReferenceSchemas(
  references: SettingsSchemaReferences,
): ReferenceSchemas {
  const refs: ReferenceSchemas = new Map();
  for (const [name, def] of Object.entries(references.definitions)) {
    // Only declared fields should reach the runtime MCP client.
    // 実行時の MCP クライアントに渡すのは、宣言されているフィールドだけ。
    let schema = buildZodSchemaFromJsonSchema(
      def,
      refs,
      name === 'MCPServerConfig' ? 'strip' : 'passthrough',
    );
    const validators = references.fieldValidators?.[name];
    if (validators) {
      schema = schema.superRefine((value, context) => {
        for (const [key, validate] of Object.entries(validators)) {
          const field = (value as Record<string, unknown>)[key];
          if (field === undefined) continue;
          try {
            validate(field);
          } catch (error) {
            context.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      });
    }
    refs.set(name, schema);
  }
  return refs;
}

/**
 * Recursively builds a Zod schema from a SettingDefinition
 */
// SettingDefinition から再帰的に Zod スキーマを作る。
function buildZodSchemaFromDefinition(
  definition: SettingDefinition,
  refs: ReferenceSchemas,
): z.ZodTypeAny {
  let baseSchema: z.ZodTypeAny;

  // Handle refs using registry
  // レジストリで参照を解決する。
  // 【補足】`a && b` は a が偽なら a、真なら b を返す（Java の && と違い boolean 以外も返る）。
  const reference = definition.ref && refs.get(definition.ref);
  if (reference) return reference.optional();

  switch (definition.type) {
    case 'string':
    case 'number':
    case 'boolean':
      baseSchema = buildPrimitiveSchema(definition.type, definition);
      break;

    case 'enum': {
      baseSchema = buildEnumSchema(definition.options!);
      break;
    }

    case 'array':
      if (definition.items) {
        const itemSchema = buildZodSchemaFromCollection(definition.items, refs);
        baseSchema = z.array(itemSchema);
      } else {
        baseSchema = z.array(z.unknown());
      }
      break;

    case 'object':
      if (definition.properties) {
        const shape = buildObjectShapeFromProperties(
          definition.properties,
          refs,
        );
        baseSchema = z.object(shape).passthrough();

        if (definition.additionalProperties) {
          const additionalSchema = buildZodSchemaFromCollection(
            definition.additionalProperties,
            refs,
          );
          baseSchema = z.object(shape).catchall(additionalSchema);
        }
      } else if (definition.additionalProperties) {
        const valueSchema = buildZodSchemaFromCollection(
          definition.additionalProperties,
          refs,
        );
        baseSchema = z.record(z.string(), valueSchema);
      } else {
        baseSchema = z.record(z.string(), z.unknown());
      }
      break;

    default:
      baseSchema = z.unknown();
  }

  // Make all fields optional since settings are partial
  // 設定は部分指定できるので、すべてのフィールドを省略可能にする。
  return baseSchema.optional();
}

/**
 * Builds a Zod schema from a SettingCollectionDefinition
 */
// SettingCollectionDefinition から Zod スキーマを作る。
function buildZodSchemaFromCollection(
  collection: SettingCollectionDefinition,
  refs: ReferenceSchemas,
): z.ZodTypeAny {
  const reference = collection.ref && refs.get(collection.ref);
  if (reference) return reference;

  switch (collection.type) {
    case 'string':
    case 'number':
    case 'boolean':
      return buildPrimitiveSchema(collection.type, collection);

    case 'enum': {
      return buildEnumSchema(collection.options!);
    }

    case 'array':
      if (collection.properties) {
        const shape = buildObjectShapeFromProperties(
          collection.properties,
          refs,
        );
        return z.array(z.object(shape));
      }
      return z.array(z.unknown());

    case 'object':
      if (collection.properties) {
        const shape = buildObjectShapeFromProperties(
          collection.properties,
          refs,
        );
        const schema = z.object(shape).passthrough();
        // 【補足】forbiddenProperties は削除済みになった旧フィールド（カスタムプロバイダー設定の旧項目）。
        // 書かれていたら、移行方法を案内する専用メッセージで検証エラーにする。
        const forbiddenProperties = collection.forbiddenProperties;
        if (!forbiddenProperties?.length) return schema;
        return schema.superRefine((value, context) => {
          for (const key of forbiddenProperties) {
            if (!(key in value)) continue;
            context.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: getRemovedCustomProviderFieldMessage(key),
            });
          }
        });
      }
      return z.record(z.string(), z.unknown());

    default:
      return z.unknown();
  }
}

/**
 * Builds the complete Zod schema for Settings from SETTINGS_SCHEMA
 */
// SETTINGS_SCHEMA から Settings 全体の Zod スキーマを作る。
function buildSettingsZodSchema(
  schema: SettingsSchema,
  references: SettingsSchemaReferences,
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape: Record<string, z.ZodTypeAny> = {};
  const refs = buildReferenceSchemas(references);

  for (const [key, definition] of Object.entries(schema)) {
    shape[key] = buildZodSchemaFromDefinition(definition, refs);
  }

  return z.object(shape).passthrough();
}

// 【補足】スキーマ → 参照定義 → 生成済み Zod スキーマ の 2 段 WeakMap キャッシュ。
// Zod スキーマの生成は設定項目数に比例して重いので、同じ組み合わせでは 1 度だけ作る。
// キーにオブジェクトそのものを使うので、異なるサービス（テスト用スキーマなど）が混ざらない。
const validationSchemas = new WeakMap<
  SettingsSchema,
  WeakMap<SettingsSchemaReferences, z.ZodObject<Record<string, z.ZodTypeAny>>>
>();

/** Cache validators independently for each service schema. */
// サービスのスキーマごとに検証器を別々にキャッシュする。
export function getSettingsZodSchema(
  schema: SettingsSchema = getSettingsSchema(),
  references: SettingsSchemaReferences = SETTINGS_SCHEMA_REFERENCES,
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  let validators = validationSchemas.get(schema);
  if (!validators) {
    validators = new WeakMap();
    validationSchemas.set(schema, validators);
  }
  let validation = validators.get(references);
  if (!validation) {
    validation = buildSettingsZodSchema(schema, references);
    validators.set(references, validation);
  }
  return validation;
}

/**
 * Validates settings data against the Zod schema
 */
// Zod スキーマに照らして設定データを検証する。
export function validateSettings(
  data: unknown,
  schema: SettingsSchema = getSettingsSchema(),
): {
  success: boolean;
  data?: unknown;
  error?: z.ZodError;
} {
  const result = getSettingsZodSchema(schema).safeParse(data);
  return result;
}

/** Names the JSON type of a settings value, as shown in validation errors. */
// 検証エラーで表示する設定値の JSON 型名。
function describeReceivedType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && Number.isNaN(value)) return 'nan';
  return typeof value;
}

function getIssueInput(data: unknown, path: readonly PropertyKey[]): unknown {
  let current = data;
  for (const part of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<PropertyKey, unknown>)[part];
  }
  return current;
}

/**
 * Format a Zod error into a helpful error message. `data` is the validated
 * input; it supplies the received type of `invalid_type` issues.
 */
// Zod エラーを対処しやすいメッセージに整形する。`data` は検証対象の入力で、
// `invalid_type` が受け取った実際の型を調べるために使う。
export function formatValidationError(
  error: z.ZodError,
  filePath: string,
  data?: unknown,
): string {
  // 【補足】出力例:
  //   Invalid configuration in ~/.qwen/settings.json:
  //
  //   Error in: ui.theme
  //       Expected string, received number
  //   Expected: string, but received: number
  // issue.path（例: ['mcpServers', 'foo', 'args', 0]）を "mcpServers.foo.args[0]" に整形し、
  // 表示件数は最大 5 件に抑える。
  const lines: string[] = [];
  lines.push(`Invalid configuration in ${filePath}:`);
  lines.push('');

  const MAX_ERRORS_TO_DISPLAY = 5;
  const displayedIssues = error.issues.slice(0, MAX_ERRORS_TO_DISPLAY);

  for (const issue of displayedIssues) {
    const path = issue.path.reduce<string>(
      (acc, curr) =>
        typeof curr === 'number'
          ? `${acc}[${curr}]`
          : `${acc ? acc + '.' : ''}${String(curr)}`,
      '',
    );
    lines.push(`Error in: ${path || '(root)'}`);
    lines.push(`    ${issue.message}`);

    if (issue.code === 'invalid_type') {
      const expected = issue.expected;
      const received = describeReceivedType(getIssueInput(data, issue.path));
      lines.push(`Expected: ${expected}, but received: ${received}`);
    }
    lines.push('');
  }

  if (error.issues.length > MAX_ERRORS_TO_DISPLAY) {
    lines.push(
      `...and ${error.issues.length - MAX_ERRORS_TO_DISPLAY} more errors.`,
    );
    lines.push('');
  }

  lines.push('Please fix the configuration.');
  lines.push('See the settings documentation for details.');

  return lines.join('\n');
}
