/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツールの JSON Schema を「TypeScript 風の型シグネチャ文字列」に変換し、
// モデル向けのツールカタログ（`declare const tools: {...}`）や探索結果を作る。
// - モデルはスクリプトを書くので、引数・戻り値を TS の型として見せた方が正しく呼びやすい。
// - 主な呼び出し元: packages/harness/core/src/tools/tool-registry.ts（getProgrammaticToolCatalog や
//   CodeMode 宣言の組み立てで describeProgrammaticTool / describeProgrammaticContract /
//   describeProgrammaticResult / renderToolCatalog / firstSentence を使う）、discovery.ts
//   （compactToolMatch）、scope.ts（不正引数時の describeProgrammaticInput）。
import type { FunctionDeclaration } from '@google/genai';
import { estimateTextTokens } from '../utils/tokenCalculation.js';
import { truncateString } from '../utils/textUtils.js';
import { isRecord } from '../utils/markdownUtils.js';
import type { CompactToolMatch, ScriptToolDescription } from './types.js';

// 【補足】IDENTIFIER: JS の識別子として書ける名前か（tools.Read と書けるか）の判定。
// MAX_DEPTH: スキーマ変換の最大ネスト。MAX_DOC_CHARS: 説明コメントの最大文字数。
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MAX_DEPTH = 6;
const MAX_DOC_CHARS = 300;


/** A one-line purpose for deferred listings and compact search matches. （遅延ツール一覧や compact 検索結果に使う、1 行の目的説明（説明文の最初の 1 文、160 文字まで）） */
export function firstSentence(description: string): string {
  const line = description.trim().split('\n', 1)[0] ?? '';
  const end = line.search(/[.!?。！？](\s|$)/);
  const sentence = end === -1 ? line : line.slice(0, end + 1);
  return truncateString(sentence, 160, '…');
}

// 【補足】compact 表現のキャッシュ。エントリオブジェクトをキーにした WeakMap なので、カタログが
// 作り直されれば自動的に破棄される。
const compactToolCache = new WeakMap<
  ScriptToolDescription,
  { about: string; input: string }
>();

// 【補足】探索結果 1 件を {name, about, input} 形式にする（discovery.ts から呼ばれる）。
export function compactToolMatch(entry: ScriptToolDescription): CompactToolMatch {
  let compact = compactToolCache.get(entry);
  if (!compact) {
    const { definition } = entry;
    compact = {
      about: firstSentence(definition?.description ?? entry.description),
      input: inlineTs(definition?.inputSchema),
    };
    compactToolCache.set(entry, compact);
  }
  return { name: entry.name, ...compact };
}

// 【補足】スキーマを説明コメント無しの 1 行の TS 型文字列にする。
function inlineTs(schema: unknown): string {
  return schemaToTs(schema, { docs: false }).replace(/\n\s*/g, ' ');
}

// 【補足】識別子でないキー（例: "-n"）は引用符付きにする。
export function propertyKey(key: string): string {
  return IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

/** `tools.Read` for identifiers, `tools["mcp__a__b"]` otherwise. （識別子なら `tools.Read`、そうでなければ `tools["mcp__a__b"]` の形にする） */
export function toolAccessor(name: string): string {
  return IDENTIFIER.test(name)
    ? `tools.${name}`
    : `tools[${JSON.stringify(name)}]`;
}

// 【補足】説明文を 1 行に整え、`*/` をエスケープする（生成する /** */ コメントが途中で閉じないように）。
function docLine(text: unknown): string {
  if (typeof text !== 'string' || !text.trim()) return '';
  return text.replace(/\s+/g, ' ').trim().replace(/\*\//g, '*\\/');
}

// 【補足】説明文（と note）から、生成コード用の `/** ... */` 行を作る。
function doc(text: unknown, indent: string, note?: string): string {
  const body = [truncateString(docLine(text), MAX_DOC_CHARS, '…'), docLine(note)]
    .filter(Boolean)
    .join(' ');
  return body ? `${indent}/** ${body} */\n` : '';
}

/** Bounded JSON Schema → TypeScript type rendering for model-facing signatures. （モデル向けシグネチャ用の、深さ制限付き JSON Schema → TypeScript 型の変換） */
export function schemaToTs(
  schema: unknown,
  options: { docs: boolean; indent?: string; depth?: number },
): string {
  const indent = options.indent ?? '';
  const depth = options.depth ?? 0;
  if (!isRecord(schema) || depth > MAX_DEPTH) return 'unknown';
  // 【補足】変換規則の優先順: const → enum（リテラルのユニオン）→ anyOf/oneOf（ユニオン）→
  // allOf（交差型 &）→ type 配列（各型のユニオン）→ プリミティブ型 → array → object。
  // object はプロパティごとに `key?: 型;` を並べ（required にないものは ?）、
  // additionalProperties がスキーマならインデックスシグネチャ `[key: string]: 型` を加える。
  const next = (value: unknown, extra = '') =>
    schemaToTs(value, { ...options, indent: indent + extra, depth: depth + 1 });
  if ('const' in schema) return JSON.stringify(schema['const']) ?? 'unknown';
  if (Array.isArray(schema['enum']))
    return (
      schema['enum'].map((item) => JSON.stringify(item)).join(' | ') || 'never'
    );
  for (const key of ['anyOf', 'oneOf'] as const) {
    const variants = schema[key];
    if (Array.isArray(variants) && variants.length)
      return [...new Set(variants.map((item) => next(item)))].join(' | ');
  }
  if (Array.isArray(schema['allOf']) && schema['allOf'].length)
    return schema['allOf'].map((item) => next(item)).join(' & ');
  const type = schema['type'];
  if (Array.isArray(type))
    return [
      ...new Set(type.map((item) => next({ ...schema, type: item }))),
    ].join(' | ');
  switch (type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const item = next(schema['items']);
      return /^[\w"]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
    case 'object':
    case undefined:
      break;
    default:
      return 'unknown';
  }
  const properties = isRecord(schema['properties']) ? schema['properties'] : {};
  const keys = Object.keys(properties);
  const additional = schema['additionalProperties'];
  if (!keys.length) {
    if (type === undefined && !('additionalProperties' in schema))
      return 'unknown';
    return isRecord(additional)
      ? `Record<string, ${next(additional)}>`
      : 'Record<string, unknown>';
  }
  const required = new Set(
    Array.isArray(schema['required']) ? schema['required'] : [],
  );
  const inner = `${indent}  `;
  const lines = keys.map((key) => {
    const value = properties[key];
    const optional = required.has(key) ? '' : '?';
    return `${options.docs && isRecord(value) ? doc(value['description'], inner) : ''}${inner}${propertyKey(key)}${optional}: ${next(value, '  ')};`;
  });
  if (isRecord(additional))
    lines.push(`${inner}[key: string]: ${next(additional, '  ')};`);
  return `{\n${lines.join('\n')}\n${indent}}`;
}

// 【補足】ツール宣言から入力スキーマを取り出す（JSON Schema 形式を優先）。
export function inputSchema(tool: FunctionDeclaration): unknown {
  return tool.parametersJsonSchema ?? tool.parameters ?? {};
}

/** Input-only signature, shared by the catalog and invalid-argument repair hints. （入力だけのシグネチャ。カタログと、不正引数時の修正ヒントで共有する） */
export function describeProgrammaticInput(tool: FunctionDeclaration): string {
  return `${toolAccessor(tool.name ?? '')}(args: ${schemaToTs(inputSchema(tool), { docs: false })})`;
}

/** The direct declaration already describes arguments; put the resolved type beside them. （直接ツールの宣言が既に引数を説明しているので、その横に解決される（戻り値の）型を添える） */
export function describeProgrammaticResult(
  name: string,
  outputSchema: Record<string, unknown>,
  note?: string,
): string {
  return `CodeMode: ${toolAccessor(name)}(args) resolves to ${inlineTs(outputSchema)}.${note ? ` ${note}` : ''}`;
}

/** Full description for runtime lookup, using the same schemas as the prompt catalog. （実行時の参照（describeTool 等）用の完全な説明。プロンプトのカタログと同じスキーマを使う） */
export function describeProgrammaticTool(
  tool: FunctionDeclaration,
  outputSchema: Record<string, unknown>,
  note?: string,
): string {
  return [
    tool.description,
    `${describeProgrammaticInput(tool)}: Promise<${schemaToTs(outputSchema, { docs: false })}>`,
    note,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * One `declare const tools` member. With `docs`, the tool and property
 * descriptions are inlined because the direct declaration is hidden.
 *
 * 日本語
 * `declare const tools` の 1 メンバー分。`docs` を指定すると、直接の宣言が隠されているため、
 * ツールとプロパティの説明をインラインで埋め込む。
 */
export function describeProgrammaticContract(
  tool: FunctionDeclaration,
  outputSchema: Record<string, unknown>,
  docs: boolean,
  note?: string,
): string {
  const indent = '  ';
  const input = schemaToTs(inputSchema(tool), { docs, indent });
  const output = schemaToTs(outputSchema, { docs: false, indent });
  return `${docs ? doc(tool.description, indent, note) : ''}${indent}${propertyKey(tool.name ?? '')}(args: ${input}): Promise<${output}>;`;
}

/** Whole signatures only: omitted tools remain discoverable at runtime. （シグネチャは丸ごとだけ載せる（途中で切らない）。省いたツールも実行時に探索できる） */
// 【補足】トークン予算（既定 4000）に収まる分だけメンバーを先頭から採用し、
// 省いたものがあれば「他にもツールがある」と案内文を付ける。
export function renderToolCatalog(members: string[], maxTokens = 4000): string {
  if (!members.length) return 'declare const tools: {};';
  const omitted =
    '\nAdditional tools are available. Use ALL_TOOLS, describeTool(name), or searchTools(query) for their complete signatures.';
  const render = (selected: string[]) =>
    `declare const tools: {\n${selected.join('\n')}\n};`;
  // Token estimates are per character, so each member adds its own cost plus one separator.
  // トークン見積もりは文字単位なので、各メンバーは自分のコストと区切り（改行）1 つ分を加える。
  let tokens =
    estimateTextTokens(render([]) + omitted) - estimateTextTokens('\n');
  const selected = members.filter((member) => {
    const cost = estimateTextTokens(`${member}\n`);
    if (tokens + cost > maxTokens) return false;
    tokens += cost;
    return true;
  });
  return render(selected) + (selected.length < members.length ? omitted : '');
}
