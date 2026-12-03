/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Generates a JSON Schema from the internal SETTINGS_SCHEMA definition.
 *
 * Usage: npx tsx scripts/generate-settings-schema.ts
 *
 * This reads the TypeScript settings schema and converts it to a standard
 * JSON Schema file that VS Code uses for IntelliSense in settings.json files.
 *
 * Prerequisites: npm run build (core package must be built first)
 *
 * 日本語
 * 内部の SETTINGS_SCHEMA 定義から JSON Schema を生成する。
 *
 * 使い方: npx tsx scripts/generate-settings-schema.ts
 *
 * TypeScript で書かれた設定スキーマを読み込み、標準の JSON Schema ファイルに変換する。
 * VS Code はこれを使って settings.json 編集時の入力補完（IntelliSense）や検証を行う。
 *
 * 前提条件: npm run build（core パッケージを先にビルドしておく必要がある）
 *
 * 【補足】このファイルの役割: `npm run generate:settings-schema`（ルート package.json）から実行される。
 * 入力は packages/cli/src/config/settingsSchema.ts の getSettingsSchema()（CLI の全設定項目の定義）、
 * 出力は packages/vscode-ide-companion/schemas/settings.schema.json（VS Code 拡張が同梱）。
 * 設定項目を追加・変更したら再実行して生成物をコミットする必要がある。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  SettingDefinition,
  SettingItemDefinition,
  SettingsSchema,
} from '../packages/cli/src/config/settingsSchema.js';
import { getSettingsSchema } from '../packages/cli/src/config/settingsSchema.js';
import { SETTINGS_VERSION } from '../packages/cli/src/config/settings.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 【補足】出力する JSON Schema（draft-07）の 1 ノードを表す型。必要なキーワードだけを定義している。
// `?:` はオプショナル（省略可能）なプロパティ。
interface JsonSchemaProperty {
  $schema?: string;
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchemaProperty>;
  items?: JsonSchemaProperty;
  enum?: (string | number)[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  not?: JsonSchemaProperty;
  additionalProperties?: boolean | JsonSchemaProperty;
  required?: string[];
  oneOf?: JsonSchemaProperty[];
  anyOf?: JsonSchemaProperty[];
  allOf?: JsonSchemaProperty[];
}

// 【補足】配列要素やオブジェクトの子要素の定義（SettingItemDefinition）を JSON Schema に再帰変換する。
// object なら properties と required、additionalProperties（未定義キーを許すか／その型）を、
// items があれば配列として要素スキーマを設定する。
function convertItemDefinitionToJsonSchema(
  itemDef: SettingItemDefinition,
): JsonSchemaProperty {
  const schema: JsonSchemaProperty = {};

  if (itemDef.description) {
    schema.description = itemDef.description;
  }

  schema.type = itemDef.type;

  if (itemDef.enum) {
    schema.enum = itemDef.enum;
  }

  if (itemDef.type === 'object' && itemDef.properties) {
    schema.properties = {};
    const requiredFields: string[] = [];

    for (const [key, childDef] of Object.entries(itemDef.properties)) {
      const childSchema = convertItemDefinitionToJsonSchema(childDef);
      schema.properties[key] = childSchema;
      if (childDef.required) {
        requiredFields.push(key);
      }
    }

    if (requiredFields.length > 0) {
      schema.required = requiredFields;
    }
  }

  if (itemDef.type === 'object' && itemDef.additionalProperties !== undefined) {
    if (typeof itemDef.additionalProperties === 'boolean') {
      schema.additionalProperties = itemDef.additionalProperties;
    } else {
      schema.additionalProperties = convertItemDefinitionToJsonSchema(
        itemDef.additionalProperties,
      );
    }
  }

  if (itemDef.items) {
    schema.type = 'array';
    schema.items = convertItemDefinitionToJsonSchema(itemDef.items);
  }

  return schema;
}

// 【補足】トップレベル（およびネストした）設定項目 SettingDefinition 1 件を JSON Schema に変換する。
// 処理順: (1) jsonSchemaOverride があればそれを優先 → (2) type ごとの変換 → (3) default の付与
// → (4) minimum / maximum / excludedValues（禁止値）→ (5) legacyTypes があれば anyOf で包む。
function convertSettingToJsonSchema(
  setting: SettingDefinition,
): JsonSchemaProperty {
  // Escape hatch: a SettingDefinition can supply a verbatim JSON Schema
  // fragment for cases the `type` field cannot express (most commonly
  // unions). The description is carried forward from the SettingDefinition
  // so we don't have to restate it in the override.
  //
  // 日本語
  // 逃げ道（escape hatch）: `type` フィールドでは表現できないケース（多くはユニオン型）のために、
  // SettingDefinition は JSON Schema の断片をそのまま指定できる。description は SettingDefinition から
  // 引き継ぐので、override 側で書き直す必要はない。
  if (setting.jsonSchemaOverride) {
    const override = { ...setting.jsonSchemaOverride } as JsonSchemaProperty;
    if (setting.description && override.description === undefined) {
      override.description = setting.description;
    }
    return override;
  }

  const schema: JsonSchemaProperty = {};

  if (setting.description) {
    schema.description = setting.description;
  }

  switch (setting.type) {
    case 'boolean':
      schema.type = 'boolean';
      break;
    case 'string':
      schema.type = 'string';
      break;
    case 'number':
      schema.type = 'number';
      break;
    case 'integer':
      schema.type = 'integer';
      break;
    case 'array':
      schema.type = 'array';
      if (setting.items) {
        schema.items = convertItemDefinitionToJsonSchema(setting.items);
      } else {
        schema.items = { type: 'string' };
      }
      break;
    case 'enum':
      if (setting.options && setting.options.length > 0) {
        schema.enum = setting.options.map((o) => o.value);
        const optionsText =
          'Options: ' + setting.options.map((o) => `${o.value}`).join(', ');
        schema.description = schema.description
          ? `${schema.description} ${optionsText}`
          : optionsText;
      } else {
        // Enum without predefined options - accept any string
        // 日本語: 選択肢が事前定義されていない enum は任意の文字列を受け付ける
        schema.type = 'string';
      }
      break;
    case 'object':
      schema.type = 'object';
      if (setting.properties) {
        schema.properties = {};
        for (const [key, childDef] of Object.entries(setting.properties)) {
          schema.properties[key] = convertSettingToJsonSchema(
            childDef as SettingDefinition,
          );
        }
      } else {
        schema.additionalProperties = true;
      }
      break;
  }

  // Add default value for simple and object types
  // 日本語: 単純型とオブジェクト型に既定値（default）を付ける
  // 【補足】空配列・空オブジェクト・null の既定値は出力しない（補完に出しても意味がないため）。
  if (setting.default !== undefined && setting.default !== null) {
    const defaultVal = setting.default;
    if (
      typeof defaultVal === 'boolean' ||
      typeof defaultVal === 'number' ||
      typeof defaultVal === 'string'
    ) {
      schema.default = defaultVal;
    } else if (Array.isArray(defaultVal) && defaultVal.length > 0) {
      schema.default = defaultVal;
    } else if (
      typeof defaultVal === 'object' &&
      !Array.isArray(defaultVal) &&
      Object.keys(defaultVal).length > 0
    ) {
      // Non-empty plain object — publish so IDE editors can surface the
      // default value (e.g. `{commit: true, pr: true}` for gitCoAuthor).
      // 日本語: 空でない素のオブジェクトは出力し、IDE のエディターが既定値を表示できるようにする
      // （例: gitCoAuthor の `{commit: true, pr: true}`）。
      schema.default = defaultVal;
    }
  }

  if (
    (setting.type === 'number' || setting.type === 'integer') &&
    setting.minimum !== undefined
  ) {
    schema.minimum = setting.minimum;
  }
  if (
    (setting.type === 'number' || setting.type === 'integer') &&
    setting.maximum !== undefined
  ) {
    schema.maximum = setting.maximum;
  }
  if (setting.excludedValues && setting.excludedValues.length > 0) {
    schema.not = { enum: [...setting.excludedValues] };
  }

  // If the field accepts a legacy primitive shape (e.g. a boolean that was
  // later expanded into an object), wrap with `anyOf` so existing values
  // in users' settings.json don't trip the IDE schema validator while
  // they wait for our migration to rewrite them on the next launch.
  //
  // Lift `description` and `default` to the outer (anyOf) level so IDE
  // editors that surface schema-driven defaults / descriptions still see
  // them — burying these behind `anyOf[N]` makes most validators ignore
  // the `default`, which loses the "enabled by default" hint for any
  // setting using `legacyTypes`.
  //
  // 日本語
  // フィールドが旧来のプリミティブ形（例: 後でオブジェクトに拡張された boolean）も受け付ける場合は、
  // `anyOf` で包む。こうすると、次回起動時にマイグレーションが書き換えるまでの間、ユーザーの
  // settings.json にある既存値が IDE のスキーマ検証に引っかからない。
  //
  // `description` と `default` は外側（anyOf と同じ階層）に持ち上げる。スキーマ由来の既定値・説明を
  // 表示する IDE エディターがそれらを見られるようにするため。`anyOf[N]` の奥に埋めると多くの
  // バリデーターが `default` を無視し、`legacyTypes` を使う設定で「既定で有効」というヒントが失われる。
  // 【補足】出力例: { description, default, anyOf: [{ type: 'boolean' }, { type: 'object', ... }] }
  if (setting.legacyTypes && setting.legacyTypes.length > 0) {
    const description = schema.description;
    const defaultVal = schema.default;
    delete schema.description;
    delete schema.default;
    return {
      ...(description ? { description } : {}),
      ...(defaultVal !== undefined ? { default: defaultVal } : {}),
      anyOf: [...setting.legacyTypes.map((t) => ({ type: t })), schema],
    };
  }

  return schema;
}

// 【補足】ルートの JSON Schema を組み立てる。全設定項目を properties に変換して並べ、
// 未知のキー（拡張や将来の設定）を許すため additionalProperties: true にする。
function generateJsonSchema(
  settingsSchema: SettingsSchema,
): JsonSchemaProperty {
  const jsonSchema: JsonSchemaProperty = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    description: 'Qwen Code settings configuration',
    properties: {},
    additionalProperties: true,
  };

  for (const [key, setting] of Object.entries(settingsSchema)) {
    jsonSchema.properties![key] = convertSettingToJsonSchema(
      setting as SettingDefinition,
    );
  }

  // Add $version property — sourced from settings.ts so a SETTINGS_VERSION
  // bump propagates here instead of needing a parallel manual edit.
  // 日本語: $version プロパティを追加する。値は settings.ts から取るので、SETTINGS_VERSION を
  // 上げればここにも反映され、別途手作業で同じ修正をする必要がない。
  jsonSchema.properties!['$version'] = {
    type: 'number',
    description: 'Settings schema version for migration tracking.',
    default: SETTINGS_VERSION,
  };

  return jsonSchema;
}

// 【補足】スクリプト本体: スキーマ取得 → 変換 → 書き出し。`as unknown as` は TypeScript の
// 型を強制的に変換する二段キャスト（getSettingsSchema() の詳細な戻り値型を汎用型として扱うため）。
const schema = getSettingsSchema();
const jsonSchema = generateJsonSchema(schema as unknown as SettingsSchema);

const outputDir = path.resolve(
  __dirname,
  '../packages/vscode-ide-companion/schemas',
);
const outputPath = path.join(outputDir, 'settings.schema.json');

fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(jsonSchema, null, 2) + '\n');

console.log(`Generated settings JSON Schema at: ${outputPath}`);
