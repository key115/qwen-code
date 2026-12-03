/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getSettingsSchema } from './settingsSchema.js';

// 【補足】このファイルの役割: 設定スキーマ（settingsSchema.ts の getSettingsSchema()）と、
// ユーザー向けドキュメント docs/users/configuration/settings.md の設定一覧表が食い違っていないかを検証する。
// 手順:
//   1. settings.md の「### Available settings」〜「### Example `settings.json`」の範囲から Markdown の表を読み取る
//   2. スキーマを 'general.batchAutoCollect' のようなドット区切りのキーに平坦化する
//   3. 表の「型」列とスキーマの型、boolean 設定なら「既定値」列とスキーマの default を突き合わせる
// スキーマを変更してドキュメントの更新を忘れると、ここで不一致の行番号付きで失敗する。

type SchemaType = 'boolean' | 'string' | 'number' | 'array' | 'object';

interface SchemaNode {
  type?: string;
  default?: unknown;
  enum?: readonly unknown[];
  properties?: Record<string, SchemaNode>;
  anyOf?: readonly SchemaNode[];
  oneOf?: readonly SchemaNode[];
  jsonSchemaOverride?: SchemaNode;
}

interface DocumentedSetting {
  key: string;
  line: number;
  type: string;
  default: string;
}

// 【補足】ESM には CommonJS の __dirname が無いため、import.meta.url（このファイルの file:// URL）から
// ディレクトリを求め、4 階層上（packages/cli/src/config → リポジトリルート）をルートとする。
const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);

// 【補足】Markdown の表の 1 行（| a | b | c |）をセルの配列に分割する。セル内の `\|`（エスケープされた縦棒）は
// 区切りとみなさず、最後に通常の '|' に戻す。単純な split('|') では型の列 `string \| number` が壊れるため。
function splitMarkdownRow(line: string): string[] {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cell = '';
  let escaped = false;

  for (const char of body) {
    if (escaped) {
      cell += char;
      escaped = false;
    } else if (char === '\\') {
      cell += char;
      escaped = true;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());

  return cells.map((value) => value.replace(/\\\|/g, '|'));
}

// 【補足】入れ子のスキーマ（properties）を再帰的にたどり、'親.子' 形式のキー → スキーマノードの Map を作る。
// jsonSchemaOverride に properties がある場合もそちらをたどる。
function flattenSchema(
  schema: Record<string, SchemaNode>,
  prefix = '',
  result = new Map<string, SchemaNode>(),
): Map<string, SchemaNode> {
  for (const [key, value] of Object.entries(schema)) {
    const node = value as SchemaNode;
    const path = prefix ? `${prefix}.${key}` : key;
    result.set(path, node);

    const nestedProperties =
      node.properties ?? node.jsonSchemaOverride?.properties;
    if (nestedProperties) {
      flattenSchema(nestedProperties, path, result);
    }
  }
  return result;
}

// 【補足】スキーマノードの型を、ドキュメントで比較できる粗い型集合（boolean/string/number/array/object）に変換する。
// 優先順: jsonSchemaOverride → anyOf/oneOf（ユニオン型は各メンバーの型の和集合）→ enum → type。
// integer は number、enum は string として扱う。判定できなければ空集合（呼び出し側で不一致扱い）。
function schemaTypes(node: SchemaNode): Set<SchemaType> {
  const overrideTypes = node.jsonSchemaOverride
    ? schemaTypes(node.jsonSchemaOverride)
    : new Set<SchemaType>();
  if (overrideTypes.size > 0) {
    return overrideTypes;
  }

  for (const union of [node.anyOf, node.oneOf]) {
    if (union) {
      return new Set(union.flatMap((member) => [...schemaTypes(member)]));
    }
  }

  if (node.enum) {
    return node.enum.every((value) => typeof value === 'string')
      ? new Set<SchemaType>(['string'])
      : new Set<SchemaType>();
  }

  switch (node.type) {
    case 'boolean':
    case 'string':
    case 'number':
    case 'object':
      return new Set([node.type]);
    case 'integer':
      return new Set(['number']);
    case 'array':
      return new Set(['array']);
    case 'enum':
      return new Set(['string']);
    default:
      return new Set();
  }
}

// 【補足】ドキュメントの「型」列の自由記述（例: "`string` \| `number`", "array of strings", "boolean or object"）を
// 同じ粗い型集合に変換する。'|' や ' or ' で区切って各部分をキーワードで判定する。
function documentedTypes(value: string): Set<SchemaType> {
  const normalized = value
    .replace(/`/g, '')
    .replace(/\\\|/g, '|')
    .toLowerCase();
  const types = new Set<SchemaType>();

  for (const part of normalized.split(/\s*\|\s*|\s+or\s+/)) {
    if (/\bboolean\b/.test(part)) {
      types.add('boolean');
    }
    if (/(array of strings|string\[\]|array)/.test(part)) {
      types.add('array');
    } else if (/\b(string|enum)\b/.test(part)) {
      types.add('string');
    }
    if (/\bobject\b/.test(part)) {
      types.add('object');
    }
    if (/\b(integer|number)\b/.test(part)) {
      types.add('number');
    }
  }

  return types;
}

// 【補足】既定値列の文字列を boolean に変換する。null は「解釈できない（比較しない）」を表し、
// undefined は文字通り 'undefined' と書かれている場合を表す。3 状態を区別するため戻り値型が boolean | undefined | null になっている。
function booleanDefault(value: string): boolean | undefined | null {
  const normalized = value.replace(/`/g, '').trim();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  if (normalized === 'undefined') return undefined;
  return null;
}

// 【補足】settings.md から、ヘッダーが「Setting（または Property）| Type | ...」の表だけを対象に、
// スキーマに存在するキーの行を集める。line は失敗メッセージ用に settings.md 全体での行番号を計算している。
// 列の並びは [キー, 型, 説明, 既定値] を前提とする（cells[3] が既定値）。
function documentedSettings(): Map<string, DocumentedSetting> {
  const markdown = readFileSync(
    join(repoRoot, 'docs', 'users', 'configuration', 'settings.md'),
    'utf8',
  );
  const sectionStart = markdown.indexOf('### Available settings');
  const sectionEnd = markdown.indexOf(
    '### Example `settings.json`',
    sectionStart,
  );
  if (sectionStart < 0 || sectionEnd < 0) {
    throw new Error('Could not locate the settings reference tables');
  }

  const schema = flattenSchema(
    getSettingsSchema() as unknown as Record<string, SchemaNode>,
  );
  const result = new Map<string, DocumentedSetting>();
  const section = markdown.slice(sectionStart, sectionEnd);
  let inSettingsTable = false;

  section.split('\n').forEach((line, index) => {
    if (!line.startsWith('|')) {
      inSettingsTable = false;
      return;
    }
    const cells = splitMarkdownRow(line);
    if (/^(Setting|Property)$/.test(cells[0] ?? '') && cells[1] === 'Type') {
      inSettingsTable = true;
      return;
    }
    if (!inSettingsTable) return;

    const keyMatch = /^`([^`]+)`$/.exec(cells[0] ?? '');
    const key = keyMatch?.[1];
    if (!key || !schema.has(key)) return;

    result.set(key, {
      key,
      line: markdown.slice(0, sectionStart).split('\n').length + index,
      type: cells[1] ?? '',
      default: cells[3] ?? '',
    });
  });

  return result;
}

// 【補足】1 つ目の it が全設定の一括チェック。型が一致しない、または boolean の既定値が食い違う行を
// mismatches に集め、最後に空であることを確認する（1 件ずつ失敗させず、全不一致を一度に表示するため）。
// 残りの it は、特定の設定がドキュメントから消えたり表の外へ移ったりしていないことを個別に固定している。
describe('settings reference schema sync', () => {
  it('keeps documented types and boolean defaults aligned', () => {
    const schema = flattenSchema(
      getSettingsSchema() as unknown as Record<string, SchemaNode>,
    );
    const documented = documentedSettings();
    const mismatches: string[] = [];

    for (const [key, row] of documented) {
      const node = schema.get(key);
      if (!node) continue;

      const expectedTypes = schemaTypes(node);
      const actualTypes = documentedTypes(row.type);
      if (
        expectedTypes.size === 0 ||
        actualTypes.size === 0 ||
        [...actualTypes].some((type) => !expectedTypes.has(type)) ||
        [...expectedTypes].some((type) => !actualTypes.has(type))
      ) {
        mismatches.push(
          `${row.line}: ${key} documents ${
            row.type || '(missing type)'
          }; schema has ${[...expectedTypes].join(' or ')}`,
        );
        continue;
      }

      if (expectedTypes.size === 1 && expectedTypes.has('boolean')) {
        const expectedDefault = booleanDefault(row.default);
        if (expectedDefault !== null && node.default !== expectedDefault) {
          mismatches.push(
            `${row.line}: ${key} documents default ${
              row.default || '(missing)'
            }; schema default is ${String(node.default)}`,
          );
        }
      }
    }

    expect(mismatches).toEqual([]);
  });

  it('keeps general.batchAutoCollect explicitly documented', () => {
    const documented = documentedSettings().get('general.batchAutoCollect');
    const schema = getSettingsSchema().general.properties.batchAutoCollect;

    expect(documented).toMatchObject({
      type: 'boolean',
      default: '`true`',
    });
    expect(schema).toMatchObject({
      type: 'boolean',
      default: true,
    });
  });

  it('keeps experimental.modelAvailabilityTracking explicitly documented', () => {
    const documented = documentedSettings().get(
      'experimental.modelAvailabilityTracking',
    );

    expect(documented).toMatchObject({
      type: 'boolean',
      default: '`false`',
    });
    expect(
      getSettingsSchema().experimental.properties.modelAvailabilityTracking,
    ).toMatchObject({
      type: 'boolean',
      default: false,
    });
  });
});
