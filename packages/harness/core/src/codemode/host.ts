/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ランタイム（runtime.ts）から見た「ホスト」= ScriptHost の実装
// CodeModeHost を提供する。
// - 子ツール呼び出しは scope.ts の ToolExecutionScope に委譲（権限チェック・フック・並行実行を含む）。
// - スクリプトの store（session.ts / store.ts）の読み込みとコミット。
// - ツール探索（discovery.ts / tool-search.ts）と、その利用統計（テレメトリ用の検索順位など）。
// - スクリプト開始前に、参照している MCP サーバーの接続完了を一定時間待つ waitForScriptMcpServers()。
// 主な呼び出し元: tools/code-mode.ts の execute()（new CodeModeHost(...)、host.describeTools()、
// host.close()、host.progress()）。
import type { ToolUseContext } from '../tools/tool-types.js';
import type { Config } from '../config/config.js';
import type { CellProgress } from './cells.js';
import {
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
} from '../tools/tool-names.js';
import type { ScopeSummary, ToolExecutionScope } from './scope.js';
import { loadStore } from './session.js';
import { StoreRestoreError, type CodeModeStore } from './store.js';
import { ToolSearchIndex } from './tool-search.js';
import { ScriptToolDiscovery } from './discovery.js';
import { BoundedLruMap } from '../utils/boundedLruMap.js';
import {
  recordSearchResults,
  searchRank,
  takeFirstMcpSuccess,
} from '../tools/discovery-stats.js';
import { bucketMcpListResultCount } from '../tools/mcp-lazy/result-buckets.js';
import {
  MCP_QUALIFIED_NAME_SEPARATOR,
  MCP_TOOL_PREFIX,
} from '../mcp/tools/mcp-names.js';
import type {
  JsonObject,
  JsonValue,
  ScriptHost,
  ScriptImage,
  ScriptDiscoveryRequest,
  ScriptNamespace,
  ScriptSearchRequest,
  ScriptSearchStats,
  ScriptStatus,
  ScriptToolDescription,
  ScriptToolSet,
  StoreWrite,
  ToolDiscoveryResult,
} from './types.js';

/** How long a starting script waits for the MCP servers it needs to finish connecting. （開始するスクリプトが、必要な MCP サーバーの接続完了を待つ最大時間） */
export const MCP_DISCOVERY_WAIT_MS = 30_000;
// 【補足】DISCOVERY_GLOBALS: コードが探索系グローバルを使っているかの判定用正規表現（使っていれば全サーバーを待つ）。
// MCP_REFERENCE: コード中の MCP ツール名（mcp__<server>__<tool> 形式）からサーバー名を抜き出す正規表現。
const DISCOVERY_GLOBALS = /\b(?:searchTools|describeNamespace|describeTool|ALL_TOOLS)\b/;
const MCP_REFERENCE = new RegExp(
  `${MCP_TOOL_PREFIX}([A-Za-z0-9_-]+?)${MCP_QUALIFIED_NAME_SEPARATOR}`,
  'g',
);

/**
 * A script binds its callable tools when it starts, so it first gives the MCP
 * servers it references (every server when it uses discovery) a bounded chance
 * to finish connecting.
 *
 * 日本語
 * スクリプトは開始時に呼び出し可能なツールを確定させる。そのため事前に、参照している MCP サーバー
 * （探索を使う場合は全サーバー）に対し、時間制限付きで接続完了の猶予を与える。
 * 【補足】servers が undefined なら「全サーバー」を、空配列なら待つ必要なしを意味する。
 * whenDiscovered・タイムアウト（30 秒）・中断のどれかが先に来たら進む（接続失敗でも例外にはしない）。
 * tools/code-mode.ts の execute() から、ToolExecutionScope の生成前に呼ばれる。
 */
export async function waitForScriptMcpServers(
  config: Config,
  code: string,
  signal: AbortSignal,
): Promise<void> {
  const manager = config.getMcpClientManager?.();
  if (!manager) return;
  const servers = DISCOVERY_GLOBALS.test(code)
    ? undefined
    : [...new Set([...code.matchAll(MCP_REFERENCE)].map((match) => match[1]!))];
  if (servers?.length === 0 || signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      manager.whenDiscovered(servers),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, MCP_DISCOVERY_WAIT_MS);
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// 【補足】スクリプト終了時の要約。ScopeSummary（呼び出し一覧・停止理由など）に、store・探索関連の
// 情報を加えたもの。result.ts がレポートとツール結果の組み立てに使う。
export interface CodeModeSummary extends ScopeSummary {
  storeError?: string;
  search?: ScriptSearchStats;
  /** Set only for a cleanly completed script that searched but called no tool. （検索はしたがツールを 1 つも呼ばずに正常完了したスクリプトのときだけ設定される） */
  discovery?: {
    /** Distinct candidates in search order. （検索順に並んだ重複なしの候補ツール） */
    tools: ScriptToolDescription[];
    /** Search results as the script received them, rendered like script output. （スクリプトが受け取ったままの検索結果（スクリプト出力と同じ形式で文字列化したもの）） */
    outputs: ReadonlySet<string>;
  };
  /** Writes committed to the store; recorded in the CodeMode result so they follow the conversation. （store にコミットされた書き込み。CodeMode の結果に記録され、会話と一緒に引き継がれる） */
  storeWrites?: StoreWrite[];
}

/** Each registry catalog snapshot keeps the indexes of the tool sets scripts searched. （レジストリのカタログのスナップショットごとに、スクリプトが検索したツール集合のインデックスを保持する） */
const searchIndexes = new WeakMap<
  readonly ScriptToolDescription[],
  BoundedLruMap<string, ToolSearchIndex<ScriptToolDescription>>
>();
// 【補足】カタログ配列オブジェクトをキーにした WeakMap なので、カタログが作り直されれば古い
// インデックス群は GC される。1 カタログあたり最大 8 個まで LRU で保持する。
const MAX_INDEXES_PER_CATALOG = 8;

/** Reuses the index of an identical tool set; it changes only when tools or servers do. （同一のツール集合ならインデックスを再利用する。ツールやサーバーが変わったときだけ作り直される） */
function searchIndex(
  catalog: readonly ScriptToolDescription[],
  tools: readonly ScriptToolDescription[],
  namespaces: readonly ScriptNamespace[],
): ToolSearchIndex<ScriptToolDescription> {
  const key = JSON.stringify([
    tools.map((tool) => tool.name),
    namespaces.map((item) => [item.name, item.description, item.instructions]),
  ]);
  let indexes = searchIndexes.get(catalog);
  if (!indexes) {
    indexes = new BoundedLruMap(MAX_INDEXES_PER_CATALOG);
    searchIndexes.set(catalog, indexes);
  }
  let index = indexes.get(key);
  if (!index) {
    index = new ToolSearchIndex(tools, namespaces);
    indexes.set(key, index);
  }
  return index;
}

/** The runtime's view of the host: child tool calls through the scope plus the agent's script state. （ランタイムから見たホスト: スコープ経由の子ツール呼び出しと、エージェントのスクリプト状態（store 等）） */
export class CodeModeHost implements ScriptHost {
  private store?: CodeModeStore;
  private storeError?: string;
  private searchable?: {
    catalog: readonly ScriptToolDescription[];
    tools: ScriptToolDescription[];
    namespaces: ScriptNamespace[];
  };
  private discovery?: ScriptToolDiscovery;
  private readonly searchStats: ScriptSearchStats = {
    calls: 0,
    resultBuckets: [],
    namespaceCalls: 0,
    calledRanks: [],
  };
  // 【補足】rankedCalls: 検索順位を記録済みのツール名。searchMatches: 検索でヒットしたツール。
  // searchOutputs: スクリプトに返した検索結果（文字列化）。いずれも close() 時の要約に使う。
  private readonly rankedCalls = new Set<string>();
  private readonly searchMatches = new Map<string, ScriptToolDescription>();
  private readonly searchOutputs = new Set<string>();

  constructor(
    private readonly ctx: ToolUseContext,
    private readonly scope: ToolExecutionScope,
    private readonly sessionId: string,
    private readonly agentId: string | undefined,
  ) {}

  get signal(): AbortSignal {
    return this.scope.signal;
  }

  // 【補足】実行途中の進捗（呼び出し要約と子の表示）。cells.ts の getProgress から使われる。
  progress(): CellProgress {
    return {
      calls: this.scope.callSummaries,
      children: this.scope.displayChildren,
      storeError: this.storeError,
    };
  }

  // 【補足】子ツール呼び出し。初回だけ「そのツールが過去の検索で何位だったか」を記録し、
  // MCP ツールの呼び出しが成功したら「セッション初の MCP 成功」までの探索コストを取得する。
  async call(name: string, args: JsonObject): Promise<JsonValue> {
    if (!this.rankedCalls.has(name)) {
      this.rankedCalls.add(name);
      const rank = searchRank(this.sessionId, name);
      if (rank !== undefined) this.searchStats.calledRanks.push(rank);
    }
    const value = await this.scope.call(name, args);
    if (this.scope.tools.get(name)?.exposureHints.namespace?.kind === 'mcp') {
      const first = takeFirstMcpSuccess(this.sessionId, this.ctx.promptId);
      if (first) this.searchStats.firstMcpSuccess = first;
    }
    return value;
  }

  // 【補足】VM に届かなかった結果を、スコープ側で「結果未配送」扱いに変える。
  discardResult(value: JsonValue): void {
    this.scope.discardResult(value);
  }

  // 【補足】image({path}) 用。Read ツールを hostImageRead モードで呼び、画像データを受け取る
  // （contracts.ts の readImageContract で射影される）。
  async readImage(path: string): Promise<ScriptImage> {
    const value = await this.scope.call(
      READ_FILE_TOOL_NAME,
      { file_path: path },
      { hostImageRead: true },
    );
    const { mimeType, data } = value as { mimeType: string; data: string };
    return { mimeType, data };
  }

  subscribeApprovalWait(listener: (waiting: boolean) => void): () => void {
    return this.scope.subscribeApprovalWait(listener);
  }

  /** The state visible to this script; persistence is read once per conversation revision. （このスクリプトから見える store の状態。永続データの読み込みは会話の revision ごとに 1 回） */
  async storeSnapshot(): Promise<JsonObject> {
    const context = this.ctx.agentLoopContext!;
    try {
      this.store = await loadStore(
        context.config,
        this.sessionId,
        this.agentId,
        context.config.getActiveConversation(),
        this.scope.signal,
      );
    } catch (error) {
      if (error instanceof StoreRestoreError) this.storeError = error.message;
      throw error;
    }
    return this.store.snapshot();
  }

  /** Store writes commit only after the scope settled cleanly. （store への書き込みは、スコープがきれいに決着した後にだけコミットされる） */
  async close(
    status: ScriptStatus,
    storeWrites: readonly StoreWrite[] = [],
  ): Promise<CodeModeSummary> {
    // 【補足】手順:
    // 1. スコープを閉じて呼び出し要約を得る（未決着の子呼び出しは取り消される）。
    // 2. 検索統計があれば付ける。
    // 3. completed・停止理由なし・未中断・store 正常のときだけ書き込みをコミット
    //    （コミット失敗は stopReason にする）。
    // 4. 検索だけしてツールを呼ばなかった場合は discovery 情報を付ける（result.ts でヒント表示に使う）。
    const summary: CodeModeSummary = await this.scope.close(status);
    if (this.storeError) summary.storeError = this.storeError;
    const { calls, calledRanks, firstMcpSuccess } = this.searchStats;
    if (calls || calledRanks.length || firstMcpSuccess)
      summary.search = this.searchStats;
    if (
      status === 'completed' &&
      !summary.stopReason &&
      !this.scope.signal.aborted &&
      this.store &&
      !this.storeError &&
      storeWrites.length
    ) {
      try {
        this.store.commit(storeWrites);
        summary.storeWrites = [...storeWrites];
      } catch (error) {
        summary.stopReason =
          error instanceof Error
            ? error.message
            : 'Unable to commit script state';
      }
    }
    if (
      calls &&
      !summary.calls.length &&
      status === 'completed' &&
      !summary.stopReason &&
      !this.storeError
    ) {
      summary.discovery = {
        tools: [...this.searchMatches.values()],
        outputs: this.searchOutputs,
      };
    }
    return summary;
  }

  /** Callable names and discovery data for this scope's admitted tools. （このスコープで受け入れたツールの呼び出し可能名と探索用データ） */
  describeTools(): ScriptToolSet {
    const registry = this.ctx.agentLoopContext!.toolRegistry;
    const admitted = this.scope.tools;
    const catalog = registry.getProgrammaticToolCatalog(this.ctx.modelKey);
    const searchable = catalog.filter((entry) => admitted.has(entry.name));
    const namespaces = this.namespaces(searchable);
    this.searchable = { catalog, tools: searchable, namespaces };
    return {
      tools: [...admitted.keys()],
      // Only advertise escape hatches that are actually exposed to this model.
      // このモデルに実際に公開されている「抜け道」（直接呼べるツール）だけを知らせる。
      directTools: registry
        .getModelFunctionDeclarations(this.ctx.modelKey)
        .flatMap(({ name }) =>
          name &&
          name !== CODE_MODE_TOOL_NAME &&
          name !== CODE_MODE_WAIT_TOOL_NAME
            ? [name]
            : [],
        ),
      toolCatalog: searchable.map(({ name, description }) => ({
        name,
        description,
      })),
    };
  }

  // 【補足】ツール探索。ScriptToolDiscovery を初回に生成（describeTools() で記録した対象を使う）し、
  // search のときは検索統計を記録してから結果を返す。
  discover(request: ScriptDiscoveryRequest): ToolDiscoveryResult {
    if (!this.discovery) {
      const { catalog, tools, namespaces } = this.searchable ?? {
        catalog: [],
        tools: [],
        namespaces: [],
      };
      this.discovery = new ScriptToolDiscovery(tools, namespaces, () =>
        searchIndex(catalog, tools, namespaces),
      );
    }
    if (request.kind !== 'search') return this.discovery.discover(request);
    const result = this.discovery.discover(request, (matches) =>
      this.recordSearch(request, matches),
    );
    this.searchOutputs.add(JSON.stringify(result));
    return result;
  }

  // 【補足】検索 1 回分の統計を記録する（スクリプト単位の統計と、セッション単位の discovery-stats）。
  private recordSearch(
    request: ScriptSearchRequest,
    matches: readonly ScriptToolDescription[],
  ): void {
    const found = matches.map((tool) => tool.name);
    for (const tool of matches) this.searchMatches.set(tool.name, tool);
    const stats = this.searchStats;
    stats.calls++;
    if (request.namespace !== undefined) stats.namespaceCalls++;
    stats.resultBuckets.push(bucketMcpListResultCount(found.length));
    recordSearchResults(this.sessionId, found, this.ctx.promptId);
  }

  /** MCP servers of the admitted tools, with the metadata describeNamespace() returns. （受け入れたツールが属する MCP サーバーの一覧。describeNamespace() が返すメタデータ付き） */
  private namespaces(
    catalog: readonly ScriptToolDescription[],
  ): ScriptNamespace[] {
    const byServer = new Map<string, string[]>();
    for (const entry of catalog) {
      if (!entry.namespace) continue;
      const tools = byServer.get(entry.namespace);
      if (tools) tools.push(entry.name);
      else byServer.set(entry.namespace, [entry.name]);
    }
    if (!byServer.size) return [];
    const manager = this.ctx.agentLoopContext!.config.getMcpClientManager?.();
    const servers = manager?.getMcpServers?.() ?? {};
    return [...byServer].map(([name, tools]) => {
      const description = servers[name]?.description?.trim();
      const instructions = manager?.getClientByName?.(name)?.getInstructions();
      return {
        name,
        ...(description ? { description } : {}),
        ...(instructions ? { instructions } : {}),
        tools,
      };
    });
  }
}
