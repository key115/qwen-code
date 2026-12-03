/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリプトから呼ばれるツール探索 API
// （searchTools / describeTool(name, {format:"schema"}) / describeNamespace）に、
// スクリプト開始時に確定した「受け入れ済みツール集合」から回答する。
// - 主な呼び出し元: host.ts の CodeModeHost.discover()（Worker からの 'discover' メッセージを
//   runtime.ts が受けて ScriptHost.discover() を呼ぶ）。
// - 全文検索インデックス（tool-search.ts の ToolSearchIndex）は重いので、最初の search 要求時に
//   初めて構築する（遅延初期化）。
import { compactToolMatch } from './tool-catalog.js';
import { resolveNamespaceName, type ToolSearchIndex } from './tool-search.js';
import {
  emptyDiscoveryResult,
  type ScriptDiscoveryRequest,
  type ScriptNamespace,
  type ScriptToolDescription,
  type ToolDiscoveryResult,
} from './types.js';

/** searchTools, describeTool({format:"schema"}) and describeNamespace over one admitted tool set. （受け入れ済みの 1 つのツール集合に対する searchTools・describeTool({format:"schema"})・describeNamespace の実装） */
export class ScriptToolDiscovery {
  private readonly tools: ReadonlyMap<string, ScriptToolDescription>;
  private readonly namespaces: ReadonlyMap<string, ScriptNamespace>;
  private index?: ToolSearchIndex<ScriptToolDescription>;

  /** `buildIndex` runs on the first search; schema and namespace lookups never need it. （`buildIndex` は最初の検索時に実行される。スキーマ参照や名前空間参照では不要） */
  constructor(
    tools: readonly ScriptToolDescription[],
    namespaces: readonly ScriptNamespace[],
    private readonly buildIndex: () => ToolSearchIndex<ScriptToolDescription>,
  ) {
    // 【補足】名前 → 情報の Map を作っておき、tool / namespace 参照を O(1) にする。
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
    this.namespaces = new Map(namespaces.map((entry) => [entry.name, entry]));
  }

  /** `onSearch` receives the ranked entries before they are formatted for the script. （`onSearch` は、スクリプト向けに整形される前の順位付け済みエントリを受け取る（host.ts で検索統計の記録に使う）） */
  discover(
    request: ScriptDiscoveryRequest,
    onSearch?: (matches: readonly ScriptToolDescription[]) => void,
  ): ToolDiscoveryResult {
    // 【補足】kind ごとに分岐する。
    // 1. tool: 定義（説明 + 入力スキーマ）があれば返し、無ければ { error } を返す。
    // 2. namespace: 表記ゆれを resolveNamespaceName() で吸収してからサーバー情報を返す。
    // 3. search: インデックスを（必要なら構築して）検索し、compact 形式なら
    //    {name, about, input}、そうでなければ名前の配列を返す。
    if (request.kind === 'tool') {
      const definition = this.tools.get(request.name)?.definition;
      return definition
        ? { name: request.name, ...definition }
        : emptyDiscoveryResult(request);
    }
    if (request.kind === 'namespace') {
      const name = resolveNamespaceName(this.namespaces, request.name);
      return name === undefined ? null : this.namespaces.get(name)!;
    }
    // 【補足】`??=` は左辺が null/undefined のときだけ代入する（遅延初期化の定番の書き方）。
    // browseOnEmptyTerms: compact 以外では、検索語が空でも一覧として返す。
    this.index ??= this.buildIndex();
    const matches = this.index.search(request.query, {
      limit: request.limit,
      namespace: request.namespace,
      browseOnEmptyTerms: request.format !== 'compact',
    });
    onSearch?.(matches);
    return request.format === 'compact'
      ? matches.map((tool) => compactToolMatch(tool))
      : matches.map((tool) => tool.name);
  }
}
