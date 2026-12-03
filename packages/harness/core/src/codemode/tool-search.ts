/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Tool discovery shared by CodeMode searchTools and mcp_list: Okapi BM25 over tool and server text. （CodeMode の searchTools と mcp_list が共有するツール探索: ツールとサーバーのテキストに対する Okapi BM25） */
// 【補足】このファイルの役割: ツール名・説明・入力スキーマ・MCP サーバー情報から全文検索インデックスを作り、
// クエリに対して関連度順にツールを返す。
// - スコアリングは Okapi BM25（情報検索で定番の、単語頻度 TF と逆文書頻度 IDF に文書長の補正を
//   加えた関連度計算）。K1=1.2, B=0.75 は一般的な既定値。
// - 主な呼び出し元: host.ts の searchIndex()（CodeMode の searchTools）、
//   tools/mcp-lazy/mcp-list-tool.ts（mcp_list）、mcp/sessionMcpManager/sessionMcpManager.ts。

import { isRecord } from '../utils/markdownUtils.js';
import { MCP_TOOL_PREFIX, parseMcpToolName } from '../mcp/tools/mcp-names.js';

// 【補足】インデックス対象の最小限の形。ScriptToolDescription などがこれを満たす（構造的型付け:
// Java と違い implements を書かなくても、形が合えば代入できる）。
export interface SearchableTool {
  name: string;
  description?: string;
  definition?: { description?: string; inputSchema: unknown };
  /** Owning MCP server. （所属する MCP サーバー） */
  namespace?: string;
}

export interface SearchableNamespace {
  name: string;
  description?: string;
  instructions?: string;
}

// 【補足】browseOnEmptyTerms: 検索語が空（またはストップワードのみ）のとき一覧を返すか。
// limit: 最大件数。namespace: MCP サーバーで絞り込む。
export interface ToolSearchOptions {
  browseOnEmptyTerms?: boolean;
  limit?: number;
  namespace?: string;
}

export const DEFAULT_SEARCH_LIMIT = 8;
// 【補足】K1: 単語頻度の飽和の度合い、B: 文書長による正規化の強さ（いずれも BM25 のパラメータ）。
// INSTRUCTION_CHARS / SCHEMA_TEXT_CHARS / SCHEMA_DEPTH: インデックス化するテキスト量の上限。
const K1 = 1.2;
const B = 0.75;
const INSTRUCTION_CHARS = 2000;
const SCHEMA_TEXT_CHARS = 4000;
const SCHEMA_DEPTH = 6;

// 【補足】検索で無視する英語の頻出語（ストップワード）。
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'with',
]);

/** Server names may be written as "docs", "mcp__docs" or with - and _ swapped. （サーバー名は "docs"、"mcp__docs"、あるいは - と _ を入れ替えた形で書かれることがある（それらを同一視する正規化キー）） */
export function namespaceKey(name: string): string {
  return withoutMcpPrefix(name).toLowerCase().replace(/-/g, '_');
}

function withoutMcpPrefix(name: string): string {
  return name.startsWith(MCP_TOOL_PREFIX)
    ? name.slice(MCP_TOOL_PREFIX.length)
    : name;
}

/** Prefer the configured spelling. A shorthand is usable only if it identifies one server. （設定どおりの表記を優先する。省略形は、それが 1 つのサーバーに特定できる場合だけ使える） */
export function resolveNamespaceName(
  names: Pick<ReadonlySet<string>, 'has' | 'keys'>,
  requested: string,
): string | undefined {
  if (names.has(requested)) return requested;
  const bare = withoutMcpPrefix(requested);
  if (names.has(bare)) return bare;
  const key = namespaceKey(requested);
  let match: string | undefined;
  for (const name of names.keys()) {
    if (namespaceKey(name) !== key) continue;
    if (match !== undefined) return undefined;
    match = name;
  }
  return match;
}

// 【補足】簡易的な英語の語幹化（ステミング）。複数形の語尾を取り除く（例: queries → query,
// matches → match, files → file）。
function stem(term: string): string {
  if (term.length > 4 && term.endsWith('ies')) return term.slice(0, -3) + 'y';
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term))
    return term.slice(0, -2);
  if (term.length > 3 && term.endsWith('s') && !term.endsWith('ss'))
    return term.slice(0, -1);
  return term;
}

// 【補足】CJK（漢字・ひらがな・カタカナ・ハングル）の文字クラス。日本語などは空白で単語が
// 区切られないため、連続する CJK 文字列を 2 文字ずつ（バイグラム）に分けて索引化する。
const CJK = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}`;
const CJK_RUN = new RegExp(`^[${CJK}]`, 'u');
const SEGMENTS = new RegExp(`[${CJK}]+|(?:(?![${CJK}])[\\p{L}\\p{N}])+`, 'gu');

/** Words split at camelCase and punctuation; CJK runs become character bigrams. （camelCase と句読点で単語に分割する。CJK の連続部分は文字バイグラムになる（例: 「ファイル」→「ファ」「ァイ」「イル」）） */
export function tokenize(value: string): string[] {
  const terms: string[] = [];
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  for (const segment of spaced.match(SEGMENTS) ?? []) {
    if (!CJK_RUN.test(segment)) {
      if (!STOP_WORDS.has(segment))
        terms.push(/^[a-z0-9]+$/.test(segment) ? stem(segment) : segment);
    } else if (segment.length === 1) terms.push(segment);
    else
      for (let i = 0; i + 1 < segment.length; i++)
        terms.push(segment.slice(i, i + 2));
  }
  return terms;
}

// 【補足】スキーマ要素の description（文字列なら）を返す。
function descriptionOf(value: unknown): string {
  const description = isRecord(value) ? value['description'] : undefined;
  return typeof description === 'string' ? description : '';
}

/** Property names and descriptions of an input schema, nested objects included. （入力スキーマのプロパティ名と説明を集めたテキスト（ネストしたオブジェクトも含む）） */
export function schemaSearchText(schema: unknown): string {
  const parts: string[] = [];
  let length = 0;
  const visit = (node: unknown, depth: number) => {
    if (!isRecord(node) || depth > SCHEMA_DEPTH || length > SCHEMA_TEXT_CHARS)
      return;
    if (isRecord(node['properties']))
      for (const [key, value] of Object.entries(node['properties'])) {
        const part = `${key} ${descriptionOf(value)}`;
        parts.push(part);
        length += part.length + 1;
        visit(value, depth + 1);
      }
    visit(node['items'], depth + 1);
    for (const key of ['anyOf', 'oneOf', 'allOf'])
      if (Array.isArray(node[key]))
        for (const item of node[key]) visit(item, depth + 1);
  };
  visit(schema, 0);
  return parts.join(' ').slice(0, SCHEMA_TEXT_CHARS);
}

// 【補足】インデックス内の 1 文書（ツール）。counts=単語 → 重み付き出現数、serverTerms=所属サーバーの
// 単語集合、length=総単語数（BM25 の文書長）。
interface IndexedTool<T> {
  tool: T;
  counts: Map<string, number>;
  serverTerms: ReadonlySet<string>;
  length: number;
  namespace?: string;
}

type DocumentFrequency = Map<string, number>;

// 【補足】BM25 検索インデックス。ジェネリクス `<T extends SearchableTool>` で、検索結果を元の型 T の
// まま返せる（Java の `<T extends SearchableTool>` と同じ意味の上限境界）。
// frequency: 単語ごとの文書頻度（全体）、frequencyByNamespace: サーバー別の文書頻度。
export class ToolSearchIndex<T extends SearchableTool> {
  private readonly documents: Array<IndexedTool<T>>;
  private readonly averageLength: number;
  private readonly frequency: DocumentFrequency = new Map();
  private readonly frequencyByNamespace = new Map<string, DocumentFrequency>();

  constructor(
    tools: readonly T[],
    namespaces: readonly SearchableNamespace[] = [],
  ) {
    const sharedTerms = new Map<string, Set<string>>();
    for (const server of namespaces) {
      const text = [server.name, server.description, server.instructions?.slice(0, INSTRUCTION_CHARS)];
      sharedTerms.set(server.name, new Set(tokenize(text.join(' '))));
    }
    this.documents = tools.map((tool) => {
      const parsed = parseMcpToolName(tool.name);
      const serverName = tool.namespace ?? parsed.serverName;
      const serverKey = serverName ?? '';
      let serverTerms = sharedTerms.get(serverKey);
      if (!serverTerms) {
        serverTerms = new Set(tokenize(serverKey));
        sharedTerms.set(serverKey, serverTerms);
      }
      const counts = new Map<string, number>();
      let length = 0;
      const indexField = (text: string, weight: number) => {
        const terms = tokenize(text);
        length += terms.length;
        for (const term of terms)
          counts.set(term, (counts.get(term) ?? 0) + weight);
      };
      // Weighted term frequency: the tool's action and purpose distinguish
      // siblings that share parameters and every word in the server description.
      // 重み付きの単語頻度: パラメータやサーバー説明の単語を共有する兄弟ツール同士は、ツールの
      // 動作（名前）と目的（説明）で区別する。
      // 【補足】重みはツール名 5、説明 2、スキーマのテキスト 1。
      indexField(parsed.toolName ?? tool.name, 5);
      indexField(tool.definition?.description ?? tool.description ?? '', 2);
      indexField(schemaSearchText(tool.definition?.inputSchema), 1);
      return { tool, counts, serverTerms, length, namespace: serverName };
    });
    this.averageLength =
      this.documents.reduce((sum, item) => sum + item.length, 0) /
        (this.documents.length || 1) || 1;
    const bump = (map: DocumentFrequency, term: string) =>
      map.set(term, (map.get(term) ?? 0) + 1);
    for (const item of this.documents) {
      let scoped: DocumentFrequency | undefined;
      if (item.namespace !== undefined) {
        scoped = this.frequencyByNamespace.get(item.namespace);
        if (!scoped)
          this.frequencyByNamespace.set(item.namespace, (scoped = new Map()));
      }
      for (const term of new Set([...item.counts.keys(), ...item.serverTerms])) {
        bump(this.frequency, term);
        if (scoped) bump(scoped, term);
      }
    }
  }

  /** Exact callable name first, then relevance; ties preserve catalog order. （呼び出し名の完全一致を最優先し、次に関連度順。同点ならカタログの順序を保つ） */
  search(query: string, options: ToolSearchOptions = {}): T[] {
    const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
    const wanted =
      options.namespace === undefined
        ? undefined
        : resolveNamespaceName(this.frequencyByNamespace, options.namespace);
    if (options.namespace !== undefined && wanted === undefined) return [];
    const documents =
      wanted === undefined
        ? this.documents
        : this.documents.filter((item) => item.namespace === wanted);
    const exactName = query.trim();
    const terms = [...new Set(tokenize(exactName))];
    if (!terms.length) {
      const exact = exactName && documents.find(({ tool }) => tool.name === exactName);
      if (exact) return [exact.tool].slice(0, limit);
      return options.browseOnEmptyTerms === false
        ? []
        : documents.slice(0, limit).map(({ tool }) => tool);
    }
    // 【補足】BM25 の計算:
    // idf(t) = log(1 + (N - df + 0.5) / (df + 0.5))  … N=文書数, df=単語 t を含む文書数
    // score += idf(t) * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * 文書長 / 平均文書長))
    // ツール自身に無くサーバー情報にだけ含まれる単語は、idf の 0.15 倍だけ加点する。
    const frequencies =
      wanted === undefined
        ? this.frequency
        : this.frequencyByNamespace.get(wanted)!;
    const idf = new Map(
      terms.map((term) => {
        const frequency = frequencies.get(term) ?? 0;
        return [
          term,
          Math.log(
            1 + (documents.length - frequency + 0.5) / (frequency + 0.5),
          ),
        ];
      }),
    );
    const matches: Array<{ tool: T; score: number; order: number }> = [];
    documents.forEach((item, order) => {
      if (item.tool.name === exactName) {
        matches.push({ tool: item.tool, score: Infinity, order });
        return;
      }
      let score = 0;
      const norm = K1 * (1 - B + (B * item.length) / this.averageLength);
      for (const term of terms) {
        const count = item.counts.get(term);
        if (count)
          score += idf.get(term)! * ((count * (K1 + 1)) / (count + norm));
        else if (item.serverTerms.has(term))
          score += idf.get(term)! * 0.15;
      }
      if (score > 0) matches.push({ tool: item.tool, score, order });
    });
    return matches
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, limit)
      .map((match) => match.tool);
  }
}
