/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolRegistry（ツール登録簿）。組み込みツールと MCP ツールをすべて保持し、
// 「どのツールを有効にするか（除外設定・権限・対話不能モードなど）」「LLM にどう見せるか（関数宣言 FunctionDeclaration の生成、
// CodeMode / mcp_call による一部ツールの隠蔽）」「名前からツールを引く（旧名エイリアス・MCP の公開名対応）」を担う。
// 主な生成元: config/config.ts（isMainRegistry=true のメインレジストリ）、agents/agent-setup.ts（サブエージェント用）、
// agents/fork-subagent.ts（フォーク用。schemaOverride でスキーマを固定）。
// 主な利用元: event-bus/llm/request-preparation.ts の getSchema()（LLM リクエストに載せるツール一覧）、
// codemode/scope.ts の getToolView()（CodeMode スクリプトから呼べるツール）、ツール実行時の getTool()。
// 重要な設計: ツール一覧の順序と内容を毎回同じにする（プロンプトキャッシュ prompt cache を効かせるため）ことと、
// 計算結果を配列の同一性（identity）をキーにした WeakMap でキャッシュすること。

import { ShellTool } from './shell.js';
import { PowerShellTool } from './powerShell.js';
import type { FunctionDeclaration } from '@google/genai';
import { type ScriptToolDescription } from '../codemode/types.js';
import {
  firstSentence,
  inputSchema,
  describeProgrammaticContract,
  describeProgrammaticResult,
  describeProgrammaticTool,
  renderToolCatalog,
} from '../codemode/tool-catalog.js';
import { buildCodeModeDescription } from '../codemode/description.js';
import { type CodeModeExposure } from '../codemode/settings.js';
import { type AnyDeclarativeTool } from './tools.js';
import type { Config } from '../config/config.js';
import { DiscoveredMCPTool, buildMcpToolName } from '../mcp/tools/mcp-tool.js';
import { mcpToolNameMatchesRule } from '../permissions/manager/decision/index.js';
import { McpAuthTool } from './mcp-auth-tool.js';
import { runLogger } from '../utils/runLogger.js';
import {
  ASK_USER_ASYNC_TOOL_NAME,
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  SLEEP_TOOL_NAME,
  TOOL_LEGACY_ALIASES,
  getToolAliases,
  UPDATE_TOPIC_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
} from './tool-names.js';
import { MCP_CALL_TOOL_NAME } from './mcp-lazy/constants.js';
import {
  ineffectiveDeferredNames,
  isScriptCallable,
  patternsMayDeferMcp,
  readDeferredToolPatterns,
  resolveExposure,
  resolveMcpRegistration,
  type ExposureContext,
  type McpRegistration,
  type ToolExposure,
} from './tool-exposure.js';
import { isWorkflowAuthoringAvailable } from '../workflows/workflow-authoring.js';
import { getWorkflowToolDescription } from '../workflows/workflow-prompts.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import { buildModelStreamTools } from '../qoder/tools/function-declarations.js';

export interface ToolRegistrySchemaOptions {
  /** Fixed schema list for fork cache alignment; skips MCP injection. （フォークのキャッシュを親と揃えるための固定スキーマ一覧。MCP ツールの注入を行わない） */
  // 【補足】フォーク（fork-subagent.ts）は親と完全に同じツール一覧を送ることで、親の会話のプロンプトキャッシュを再利用できる。
  schemaOverride?: readonly ModelStreamTool[];
  /** Host-side hide list applied after conversion (schema only). （変換後に適用されるホスト側の非表示フィルター。スキーマにだけ効く） */
  schemaFilter?: (tool: ModelStreamTool) => boolean;
}

/**
 * Partition rank used to order the tool table: built-ins first, then MCP tools.
 *
 * 日本語
 * ツール一覧の並び順に使う区分の順位。組み込みツールが先、MCP ツールが後。
 */
function getToolPriority(tool: AnyDeclarativeTool): number {
  if (tool instanceof DiscoveredMCPTool) return 2;
  return 0;
}

/**
 * Canonical tool ordering: by partition, then by server name for MCP tools,
 * then by tool name. Kept at module scope so sorting allocates no closures.
 *
 * 日本語
 * 正規のツール順序: まず区分、MCP ツールならサーバー名、最後にツール名で比較する。
 * ソートのたびにクロージャー（closure）を生成しないよう、モジュールのトップレベルに置いている。
 * 【補足】Java の Comparator と同じく、負なら A が先、正なら B が先。
 */
function compareTools(
  toolA: AnyDeclarativeTool,
  toolB: AnyDeclarativeTool,
): number {
  const priorityA = getToolPriority(toolA);
  const priorityB = getToolPriority(toolB);
  if (priorityA !== priorityB) {
    return priorityA - priorityB;
  }

  if (priorityA === 2) {
    const serverCmp = (toolA as DiscoveredMCPTool).serverName.localeCompare(
      (toolB as DiscoveredMCPTool).serverName,
    );
    if (serverCmp !== 0) return serverCmp;
  }

  return toolA.name.localeCompare(toolB.name);
}

/** How one agent sees its tools, computed once per declaration set. （1 つのエージェントから見たツールの見え方。宣言の集合ごとに 1 回だけ計算される） */
// 【補足】ツールの「公開（exposure）」の考え方: ツールは登録されていても LLM に直接宣言されるとは限らない。
// CodeMode（LLM がスクリプトを書いて複数ツールをまとめて呼ぶ仕組み）や mcp_call（MCP ツールを遅延呼び出しするメタツール）を
// 経由してのみ使えるツールは declared から外され、トークン消費を抑える。詳細は tool-exposure.ts を参照。
export interface ToolView {
  /** Undefined when CodeMode is not declared to this agent. （このエージェントに CodeMode が宣言されていなければ undefined） */
  codeMode?: CodeModeExposure;
  /** Declarations sent to the model. （モデルに送る関数宣言） */
  declared: FunctionDeclaration[];
  /** Tools this agent's CodeMode scripts may call. （このエージェントの CodeMode スクリプトが呼べるツール） */
  scriptTools: ReadonlyMap<string, AnyDeclarativeTool>;
  /** Filled only when the agent has CodeMode or mcp_call; otherwise every tool is declared. （CodeMode か mcp_call がある場合だけ埋まる。それ以外では全ツールが宣言される） */
  exposure: ReadonlyMap<string, ToolExposure>;
}

/** The view's description-independent part, shared by declaration arrays that differ only in descriptions. （ビューのうち説明文に依存しない部分。説明文だけが異なる宣言配列の間で共有される） */
// 【補足】`Omit<ToolView, 'declared'>` は ToolView から declared フィールドを除いた型を作るユーティリティ型。
interface ExposureResolution extends Omit<ToolView, 'declared'> {
  tools: ReadonlyMap<string, AnyDeclarativeTool>;
  /** Present when exposure may hide declarations; false hides the meta tools too. （公開設定が宣言を隠しうるときだけ存在する。false ならメタツールも隠す） */
  metaNeeded?: boolean;
}

/** Declared first so the model sees script orchestration before the direct tools. （先頭に宣言する。モデルが個別ツールより先にスクリプトによるまとめ実行を目にするように） */
const LEADING_DECLARATIONS: readonly string[] = [
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
];

/** Every other declaration keeps its relative order. （それ以外の宣言は相対的な順序を保つ） */
function withLeadingDeclarations(
  declarations: FunctionDeclaration[],
): FunctionDeclaration[] {
  const leading = LEADING_DECLARATIONS.flatMap((name) =>
    declarations.filter((item) => item.name === name),
  );
  return [
    ...leading,
    ...declarations.filter(
      (item) => !LEADING_DECLARATIONS.includes(item.name ?? ''),
    ),
  ];
}

export class ToolRegistry {
  // The tools keyed by tool name as seen by the LLM.
  // This includes tools which are currently not active, use `getActiveTools`
  // and `isActive` to get only the active tools.
  // Held in canonical `compareTools` order; `ensureToolOrder` restores the
  // invariant lazily after a registration disturbs it.
  //
  // 日本語
  // LLM から見たツール名をキーにしたツールの Map。
  // 現在アクティブでないツールも含む。アクティブなものだけが欲しいときは `getActiveTools` と
  // `isActive` を使う。
  // 正規の `compareTools` 順で保持する。登録によって順序が崩れたら `ensureToolOrder` が
  // 遅延的に（次に読むときに）不変条件を回復する。
  // 【補足】JavaScript の Map は挿入順を保つ（Java の LinkedHashMap に相当）。この性質を使い、Map 自体を並べ替えて保持する。
  private allKnownTools: Map<string, AnyDeclarativeTool> = new Map();
  private toolOrderDirty = false;
  // Model-facing MCP name -> canonical registry key. Internal registration,
  // permissions, and MCP dispatch continue to use the canonical key.
  //
  // 日本語
  // モデルに見せる MCP ツール名 → レジストリ内の正規キー の対応表。内部の登録・権限判定・
  // MCP への振り分けは引き続き正規キーを使う。
  // 【補足】MCP ツールの正規名は `mcp__<server>__<tool>` 形式だが、設定で短い公開名（exposedName）を付けられる。
  // 公開名が他の MCP ツールと重複したもの（mcpModelNameConflicts）や、組み込みツール名と衝突したもの
  // （mcpDirectNameConflicts）は記録され、該当 MCP ツールは隠される。
  private mcpModelNameIndex: Map<string, string> = new Map();
  private mcpModelNameConflicts = new Set<string>();
  private mcpDirectNameConflicts = new Set<string>();
  // In-process cache for declarations, keyed by modelId + prompt bundle so a
  // live remote-policy change cannot leave Full/Lean tool descriptions stale.
  // Cleared whenever the tool set changes (register/unregister/sort/remove).
  //
  // 日本語
  // 関数宣言のプロセス内キャッシュ。キーは modelId + プロンプトバンドルなので、実行中に
  // リモートポリシーが変わっても Full/Lean のツール説明文が古いまま残ることはない。
  // ツールの集合が変わるたび（登録／登録解除／ソート／削除）にクリアされる。
  private readonly schemaCache = new Map<string, FunctionDeclaration[]>();
  // 【補足】WeakMap はキー（ここでは宣言配列オブジェクト）が GC されると自動的にエントリも消える Map（Java の WeakHashMap 相当）。
  // 「同じ配列オブジェクトなら同じ計算結果」という同一性ベースのキャッシュに使っている。
  private readonly toolViews = new WeakMap<FunctionDeclaration[], ToolView>();
  private config: Config;
  private isMainRegistry: boolean;

  // 【補足】registeredMcpTools は applyMcpTools() がセッション MCP マネージャーから注入した MCP ツール名の集合。
  // 次回の注入時に「もう提供されなくなったツール」を登録解除するために覚えておく。
  private registeredMcpTools = new Set<string>();
  private unsubscribeMcp?: () => void;
  private readonly convertedSchemaCache = new WeakMap<
    object,
    ModelStreamTool[]
  >();

  constructor(
    config: Config,
    isMainRegistry: boolean = false,
    private readonly schemaOptions: ToolRegistrySchemaOptions = {},
  ) {
    this.config = config;
    this.isMainRegistry = isMainRegistry;
  }

  /**
   * Model-facing tool schemas for this registry, with MCP-injected tools
   * loaded on demand. Forks may substitute a fixed schema list.
   *
   * 日本語
   * このレジストリがモデルに見せるツールスキーマ。MCP から注入されるツールは必要時に読み込む。
   * フォークは固定のスキーマ一覧で置き換えてよい。
   *
   * 【補足】event-bus/llm/request-preparation.ts から LLM リクエストのたびに呼ばれる。処理の流れ:
   * 1. schemaOverride があればそのコピーを返す（フォーク用）。
   * 2. applyMcpTools() で最新の MCP ツールを登録に反映する。
   * 3. getModelFunctionDeclarations() で宣言（Gemini 形式の FunctionDeclaration）を得る。
   * 4. buildModelStreamTools() でプロバイダー共通形式 ModelStreamTool に変換し、schemaFilter を適用。
   * 5. 宣言配列の同一性をキーにキャッシュし、同じ宣言なら同じ配列を返す（下流のキャッシュも効くように）。
   */
  getSchema(modelKey?: string): ModelStreamTool[] {
    const override = this.schemaOptions.schemaOverride;
    if (override) return [...override];
    this.applyMcpTools();
    const effectiveModel = modelKey ?? this.config.getActiveModel() ?? '';
    const declarations = this.getModelFunctionDeclarations(effectiveModel);
    const cached = this.convertedSchemaCache.get(declarations);
    if (cached) return cached;
    const filter = this.schemaOptions.schemaFilter;
    const schemas = buildModelStreamTools(declarations);
    const visible = filter ? schemas.filter(filter) : schemas;
    this.convertedSchemaCache.set(declarations, visible);
    return visible;
  }

  /** Releases the MCP catalogue subscription, if one was established. （MCP カタログの購読を確立していれば解除する） */
  dispose(): void {
    this.unsubscribeMcp?.();
    this.unsubscribeMcp = undefined;
  }

  // 【補足】セッションの MCP マネージャーが「今注入すべき MCP ツール」の計画（plan）を返すので、それに登録内容を合わせる。
  // 1. 初回だけ onToolListChange を購読し、MCP サーバー側のツール一覧変化で自分自身を再実行する（`??=` は未設定時のみ代入）。
  // 2. 計画にあるツールのうち、登録済みのものと異なるインスタンスなら登録（上書き）する。
  // 3. 前回登録したが今回の計画にないツールは登録解除する。
  // 4. 計画がメタツール（mcp_list / mcp_get / mcp_call など）を要求していればそれも登録する。
  // 5. 並び順を再計算し、今回の集合を registeredMcpTools に記録する。
  private applyMcpTools(): void {
    const mcp = this.config.getSessionMcpManager?.();
    const plan = mcp?.getInjectedMcpTools();
    if (!mcp || !plan) return;
    this.unsubscribeMcp ??= mcp.onToolListChange(() => this.applyMcpTools());
    const next = new Set<string>();
    for (const entry of plan.tools) {
      next.add(entry.qualifiedName);
      if (this.getKnownTool(entry.qualifiedName) !== entry.tool) {
        this.registerTool(entry.tool);
      }
    }
    for (const name of this.registeredMcpTools) {
      if (!next.has(name)) this.unregisterTool(name);
    }
    if (plan.includeMetaTools) {
      this.config.registerLazyMetaTools(this);
    }
    this.sortTools();
    this.registeredMcpTools.clear();
    for (const name of next) this.registeredMcpTools.add(name);
  }

  /**
   * Creates a shallow clone of the registry and its current known tools.
   *
   * 日本語
   * レジストリと現在登録されているツールの浅いコピー（shallow clone）を作る。
   * 【補足】Map/Set は新しく作るが、中のツールインスタンスは共有される。isMainRegistry は引き継がれない（false になる）。
   */
  clone(): ToolRegistry {
    const clone = new ToolRegistry(this.config);
    clone.allKnownTools = new Map(this.allKnownTools);
    clone.toolOrderDirty = this.toolOrderDirty;
    clone.mcpModelNameIndex = new Map(this.mcpModelNameIndex);
    clone.mcpModelNameConflicts = new Set(this.mcpModelNameConflicts);
    clone.mcpDirectNameConflicts = new Set(this.mcpDirectNameConflicts);
    return clone;
  }

  /** Known companion tools keyed by the tool they serve, resolved through overridable lookups. （登録済みのコンパニオンツールを、仕える主ツール名をキーにまとめたもの。オーバーライド可能な検索メソッド経由で解決する） */
  // 【補足】コンパニオン（companion）とは、主ツールとセットでないと意味をなさない補助ツール（例: CodeMode に対する
  // CodeModeWait）。exposureHints.companionOf に主ツール名が入っている。
  getCompanionsByPrimary(): Map<string, AnyDeclarativeTool[]> {
    const companions = new Map<string, AnyDeclarativeTool[]>();
    for (const name of this.getAllToolNames()) {
      const tool = this.getKnownTool(name);
      const primary = tool?.exposureHints.companionOf;
      if (primary === undefined) continue;
      const list = companions.get(primary);
      if (list) list.push(tool!);
      else companions.set(primary, [tool!]);
    }
    return companions;
  }

  /**
   * Registers a tool definition.
   *
   * Note that excluded tools are still registered to allow for enabling them
   * later in the session.
   *
   * 日本語
   * ツール定義を登録する。
   *
   * 除外対象のツールも、セッション中に後から有効化できるよう登録はされる点に注意。
   *
   * @param tool - The tool object containing schema and execution logic.（スキーマと実行ロジックを持つツールオブジェクト）
   */
  registerTool(tool: AnyDeclarativeTool): void {
    const replaced = this.allKnownTools.get(tool.name);
    // Unbound shell overrides inherit the host's availability and runtime edition.
    // Bind before scheduling: Bash concurrency checks also read session settings.
    // 日本語
    // Config に未バインドのシェルツールで上書きする場合は、既存ホストの可用性と実行エディションを引き継ぐ。
    // スケジューリング前にバインドする（Bash の並行実行チェックもセッション設定を読むため）。
    // 【補足】既存のシェルツールが無いのに未バインドのシェルツールを登録しようとした場合は、黙って登録しない（return）。
    if (tool instanceof ShellTool && !tool.isBoundToConfig) {
      if (!(replaced instanceof ShellTool)) return;
      tool = tool.bindToConfig(this.config);
    } else if (tool instanceof PowerShellTool && !tool.isBoundToConfig) {
      if (!(replaced instanceof PowerShellTool)) return;
      tool = tool.bindToConfig(this.config, replaced.edition);
    }
    if (replaced) {
      // Decide on behavior: throw error, log warning, or allow overwrite
      // （挙動を決める: エラーを投げる、警告ログ、上書きを許可、のいずれか。現状は警告して上書き）
      runLogger.warn(
        `Tool with name "${tool.name}" is already registered. Overwriting.`,
      );
    }
    this.allKnownTools.set(tool.name, tool);
    // A new key lands at the end of the Map's iteration order; re-sort lazily
    // on the next read rather than on every insert.
    // 新しいキーは Map の反復順の末尾に入る。挿入ごとではなく、次に読むときに遅延して並べ替える。
    this.toolOrderDirty = true;
    this.rebuildMcpModelNameIndex();
    this.invalidateSchemaCache();
  }

  /**
   * Unregisters a tool definition by name.
   *
   * 日本語
   * 名前を指定してツール定義の登録を解除する。
   *
   * @param name - The name of the tool to unregister.（登録解除するツール名）
   */
  unregisterTool(name: string): void {
    const removed = this.allKnownTools.get(name);
    if (this.allKnownTools.delete(name)) {
      // A tool and its companion are only usable together, so they leave together.
      // ツールとそのコンパニオンは一緒でないと使えないので、一緒に登録解除する。
      // 【補足】反復中に Map から削除するため、`[...values()]` で先にコピーした配列を回している。
      const partner = removed?.exposureHints.companionOf;
      for (const tool of [...this.allKnownTools.values()])
        if (tool.exposureHints.companionOf === name || tool.name === partner)
          this.allKnownTools.delete(tool.name);
      this.rebuildMcpModelNameIndex();
    }
    this.invalidateSchemaCache();
  }

  // 【補足】MCP ツールの公開名（exposedName）→ 正規名 の索引を全件から作り直す。
  // 1. 公開名ごとに、それを名乗る MCP ツールを集める。
  // 2. 1 つだけなら索引に登録。ただし同名の有効な組み込みツールがあれば「直接衝突」として記録し警告（MCP 側が隠れる）。
  // 3. 複数の MCP ツールが同じ公開名なら「重複衝突」として記録し、エラー診断を出す（全員隠れる）。
  // reportDiagnostics=false は getVisibleMcpTools() の試算用で、ログや診断を出さない。
  // 診断は前回すでに報告済みの名前には繰り返し出さない。
  private rebuildMcpModelNameIndex(reportDiagnostics = true): void {
    const candidates = new Map<string, DiscoveredMCPTool[]>();
    for (const tool of this.allKnownTools.values()) {
      if (!(tool instanceof DiscoveredMCPTool) || !tool.exposedName) continue;
      const tools = candidates.get(tool.exposedName) ?? [];
      tools.push(tool);
      candidates.set(tool.exposedName, tools);
    }

    const nextIndex = new Map<string, string>();
    const nextConflicts = new Set<string>();
    const nextDirectConflicts = new Set<string>();
    for (const [modelName, tools] of candidates) {
      if (tools.length === 1) {
        const tool = tools[0];
        nextIndex.set(modelName, tool.name);
        const directTool = this.allKnownTools.get(modelName);
        if (
          directTool &&
          directTool !== tool &&
          this.isToolEnabledByConfig(directTool)
        ) {
          nextDirectConflicts.add(modelName);
          if (
            reportDiagnostics &&
            !this.mcpDirectNameConflicts.has(modelName)
          ) {
            const message = `MCP exposed tool name "${modelName}" conflicts with active tool "${directTool.name}". Hiding "${tool.name}".`;
            runLogger.warn(message);
            this.config
              .getSessionMcpManager()
              ?.emitDiagnostic('warning', message, undefined, tool.serverName);
          }
        }
        continue;
      }

      nextConflicts.add(modelName);
      if (reportDiagnostics && !this.mcpModelNameConflicts.has(modelName)) {
        const canonicalNames = tools
          .map((tool) => tool.name)
          .sort()
          .join(', ');
        const message = `MCP exposed tool name "${modelName}" is configured by multiple tools (${canonicalNames}). All conflicting tools are hidden until the name is unique.`;
        runLogger.warn(message);
        this.config.getSessionMcpManager()?.emitDiagnostic('error', message);
      }
    }

    this.mcpModelNameIndex = nextIndex;
    this.mcpModelNameConflicts = nextConflicts;
    this.mcpDirectNameConflicts = nextDirectConflicts;
  }

  // 【補足】MCP ツールを公開名で LLM に見せてよいか。索引上で自分が公開名の持ち主であり、
  // かつ同名の組み込みツールが存在しないか無効化されている場合だけ true。
  private canExposeMcpModelName(
    tool: DiscoveredMCPTool,
    excludeTools?: Set<string>,
  ): boolean {
    if (
      !tool.exposedName ||
      this.mcpModelNameIndex.get(tool.exposedName) !== tool.name
    ) {
      return false;
    }

    const directTool = this.allKnownTools.get(tool.exposedName);
    return (
      !directTool ||
      directTool === tool ||
      !this.isToolEnabledByConfig(directTool, excludeTools)
    );
  }

  // 【補足】LLM に見せるツール名を決める。MCP ツールは公開名が使えれば公開名、そうでなければ
  // 完全修飾名（mcp__server__tool）。組み込みツールは登録名そのまま。
  private getModelFacingName(tool: AnyDeclarativeTool): string {
    if (tool instanceof DiscoveredMCPTool && this.canExposeMcpModelName(tool)) {
      return tool.exposedName ?? tool.getFullyQualifiedName();
    }
    return tool instanceof DiscoveredMCPTool
      ? tool.getFullyQualifiedName()
      : tool.name;
  }

  /**
   * Sorts tools as:
   * 1. Built-in tools, sorted by name.
   * 2. MCP tools ordered by server name then tool name.
   *
   * Stable ordering within each partition ensures the tool list sent to the
   * server is deterministic, which is a prerequisite for prompt-cache reuse.
   *
   * 日本語
   * ツールを次の順に並べる:
   * 1. 組み込みツール（名前順）。
   * 2. MCP ツール（サーバー名順、次にツール名順）。
   *
   * 各区分内で順序が安定していると、サーバーに送るツール一覧が決定的（deterministic）になる。
   * これはプロンプトキャッシュを再利用するための前提条件。
   * 【補足】実際の並べ替えは行わず、dirty フラグを立ててキャッシュを捨てるだけ（並べ替えは ensureToolOrder() で遅延実行）。
   */
  sortTools(): void {
    this.toolOrderDirty = true;
    this.invalidateSchemaCache();
  }

  /**
   * Restores the canonical order of `allKnownTools` if a registration disturbed
   * it. Registration can finish in a different order in independent CLI
   * processes (for example Skill discovery racing MCP startup), so the ordering
   * invariant is enforced on the map itself instead of at each read site — a
   * caller cannot serialize insertion order into the prompt-cache key, and no
   * read pays for a sort unless the tool set actually changed.
   *
   * 日本語
   * 登録によって `allKnownTools` の正規の順序が崩れていれば元に戻す。独立した CLI プロセス間では
   * 登録の完了順が異なりうる（例: Skill の検出と MCP の起動が競合する）ため、順序の不変条件は
   * 各読み出し箇所ではなく Map 自体に対して保証する。呼び出し側は挿入順をプロンプトキャッシュの
   * キーに直列化できないし、ツールの集合が実際に変わらない限りどの読み出しもソートのコストを払わない。
   */
  private ensureToolOrder(): void {
    if (!this.toolOrderDirty) return;
    this.toolOrderDirty = false;
    this.allKnownTools = new Map(
      Array.from(this.allKnownTools.entries()).sort((a, b) =>
        compareTools(a[1], b[1]),
      ),
    );
  }

  /**
   * Removes all tools from a specific MCP server.
   * @param serverName The name of the server to remove tools from.（ツールを削除する対象の MCP サーバー名）
   *
   * 日本語
   * 指定した MCP サーバーのツールをすべて削除する（そのサーバーの認証用ツール McpAuthTool も含む）。
   */
  removeMcpToolsByServer(serverName: string): void {
    let removed = false;
    for (const [name, tool] of this.allKnownTools.entries()) {
      if (
        (tool instanceof DiscoveredMCPTool && tool.serverName === serverName) ||
        (tool instanceof McpAuthTool && tool.serverName === serverName)
      ) {
        this.allKnownTools.delete(name);
        removed = true;
      }
    }
    if (removed) this.rebuildMcpModelNameIndex();
    this.invalidateSchemaCache();
  }

  invalidateSchemaCache(): void {
    this.schemaCache.clear();
  }

  // 【補足】除外設定（config.getExcludeTools）の評価に渡すため、ツール名 → 注釈（toolAnnotations 等）のメタデータ表を作る。
  // 例: 「読み取り専用ではない MCP ツールを除外する」といったルールの判定に使われる【推測】。
  private buildToolMetadata(): Map<string, Record<string, unknown>> {
    const toolMetadata = new Map<string, Record<string, unknown>>();
    for (const [name, tool] of this.allKnownTools) {
      const metadata: Record<string, unknown> = tool.toolAnnotations
        ? { ...tool.toolAnnotations }
        : {};
      // Include server name so the permission pipeline can resolve composite
      // wildcard patterns (e.g. "*__*") against unqualified tool names.
      // 権限パイプラインが、修飾されていないツール名に対して複合ワイルドカードパターン（例: "*__*"）を
      // 解決できるよう、サーバー名を含めておく。
      if (tool instanceof DiscoveredMCPTool) {
        metadata['_serverName'] = tool.serverName;
      }
      if (Object.keys(metadata).length > 0) {
        toolMetadata.set(name, metadata);
      }
    }
    return toolMetadata;
  }

  /**
   * @returns All the tools that are not excluded.（除外されていないすべてのツール）
   *
   * 【補足】除外設定はメインレジストリにだけ適用する（サブエージェント用レジストリは作成時点で既に絞り込まれている）。
   * さらにヘッドレスモード等で対話不能な場合は、ユーザー操作が必要なツールも外す。
   */
  private getActiveTools(): AnyDeclarativeTool[] {
    this.ensureToolOrder();
    const toolMetadata = this.buildToolMetadata();
    const allKnownNames = new Set(this.allKnownTools.keys());
    const excludedTools = this.isMainRegistry
      ? (this.expandExcludeToolsWithAliases(
          this.config.getExcludeTools(toolMetadata, allKnownNames),
        ) ?? new Set([]))
      : new Set<string>();
    // In plain headless mode, hide tools that require user interaction. This
    // covers the plan lifecycle tools too: plan mode is meaningless without a
    // user to approve the plan, and both tools are bypass-immune.
    // 素のヘッドレスモード（非対話モード）では、ユーザー操作が必要なツールを隠す。これには
    // プランモードのライフサイクル用ツールも含まれる: プランを承認するユーザーがいなければ
    // プランモードは無意味であり、どちらのツールも権限バイパスの対象外（bypass-immune）だから。
    const shouldHideInteractiveTools =
      this.isMainRegistry &&
      this.config.shouldHideInteractiveTools?.() === true;
    const activeTools: AnyDeclarativeTool[] = [];
    for (const tool of this.allKnownTools.values()) {
      if (!this.isActiveTool(tool, excludedTools)) continue;
      if (shouldHideInteractiveTools && tool.requiresUserInteraction()) {
        continue;
      }
      activeTools.push(tool);
    }
    // Already in canonical order: `ensureToolOrder` above guarantees the
    // iteration order of `allKnownTools`, and filtering preserves it.
    // すでに正規の順序になっている: 上の `ensureToolOrder` が `allKnownTools` の反復順を保証し、
    // フィルタリングはその順序を保つ。
    return activeTools;
  }

  /**
   * Expands an excludeTools set to include all legacy aliases.
   * For example, if 'search_file_content' is excluded and it's an alias for
   * 'Grep', both names will be in the returned set.
   *
   * 日本語
   * excludeTools の集合を、すべての旧名エイリアス（legacy alias）を含むように展開する。
   * 例: 'search_file_content' が除外されていてそれが 'Grep' のエイリアスなら、
   * 返す集合には両方の名前が入る。
   */
  private expandExcludeToolsWithAliases(
    excludeTools: Set<string> | undefined,
  ): Set<string> | undefined {
    if (!excludeTools || excludeTools.size === 0) {
      return excludeTools;
    }
    const expanded = new Set<string>();
    for (const name of excludeTools) {
      for (const alias of getToolAliases(name)) {
        expanded.add(alias);
      }
    }
    return expanded;
  }

  /**
   * @param tool
   * @param excludeTools (optional, helps performance for repeated calls)（省略可。繰り返し呼ぶ場合に事前計算した集合を渡すと速い）
   * @returns Whether or not the `tool` is not excluded.（`tool` が除外されていないかどうか）
   *
   * 【補足】isToolEnabledByConfig() の判定に加え、公開名を持つ MCP ツールが名前衝突で隠されていないかも確認する。
   * `excludeTools ??= ...` は「undefined/null のときだけ右辺を代入する」演算子。
   */
  private isActiveTool(
    tool: AnyDeclarativeTool,
    excludeTools?: Set<string>,
  ): boolean {
    excludeTools ??=
      this.expandExcludeToolsWithAliases(
        this.config.getExcludeTools(
          this.buildToolMetadata(),
          new Set(this.allKnownTools.keys()),
        ),
      ) ?? new Set([]);

    if (
      tool instanceof DiscoveredMCPTool &&
      tool.exposedName &&
      !this.canExposeMcpModelName(tool, excludeTools)
    ) {
      return false;
    }

    return this.isToolEnabledByConfig(tool, excludeTools);
  }

  // 【補足】設定上そのツールが有効かどうか。判定順:
  // 1. UpdateTopic はトピック更新ナレーション機能が有効な場合のみ。
  // 2. 非同期のユーザー質問ツールと Sleep はメインレジストリかつ非同期対話機能が有効な場合のみ。
  // 3. MCP ツールは完全修飾名だけで除外判定する。
  // 4. 組み込みツールは登録名か設定名（configurationName、無ければクラス名から先頭の `_` を除いたもの）で除外判定する。
  private isToolEnabledByConfig(
    tool: AnyDeclarativeTool,
    excludeTools?: Set<string>,
  ): boolean {
    excludeTools ??=
      this.expandExcludeToolsWithAliases(
        this.config.getExcludeTools(
          this.buildToolMetadata(),
          new Set(this.allKnownTools.keys()),
        ),
      ) ?? new Set([]);

    if (tool.name === UPDATE_TOPIC_TOOL_NAME) {
      if (!this.config.isTopicUpdateNarrationEnabled()) {
        return false;
      }
    }

    if (tool.name === ASK_USER_ASYNC_TOOL_NAME || tool.name === SLEEP_TOOL_NAME) {
      if (
        !this.isMainRegistry ||
        !this.config.isAsyncUserInteractionEnabled()
      ) {
        return false;
      }
    }

    // MCP tools have a canonical permission identity independent of their raw
    // or model-facing name. Built-in narrowing such as `tools: []` must not
    // exclude an MCP tool merely because its server-side name is `Read`.
    // MCP ツールは、生の名前やモデル向けの名前とは独立した正規の権限 ID を持つ。`tools: []` のような
    // 組み込みツールの絞り込みが、サーバー側の名前がたまたま `Read` だというだけで MCP ツールを除外してはならない。
    if (tool instanceof DiscoveredMCPTool) {
      return !excludeTools.has(tool.getFullyQualifiedName());
    }

    const normalizedClassName = (
      tool.configurationName ?? tool.constructor.name
    ).replace(/^_+/, '');
    const possibleNames = [tool.name, normalizedClassName];
    return !possibleNames.some((name) => excludeTools.has(name));
  }

  /**
   * Retrieves the complete callable tool view, including CodeMode-only tools.
   * Extracts the declarations from the ToolListUnion structure.
   * Includes every active tool.
   * @param modelId Optional model identifier to get model-specific schemas.（モデル固有のスキーマを得るための任意のモデル ID）
   * @returns An array of FunctionDeclarations.（FunctionDeclaration の配列）
   *
   * 日本語
   * CodeMode 専用のツールも含む、呼び出し可能なツールの完全なビューを取得する。
   * ToolListUnion 構造から宣言を取り出す。アクティブなツールはすべて含む。
   *
   * 【補足】処理の流れ:
   * 1. モデル ID・プロンプトバンドル・CodeMode 設定・非同期対話設定からキャッシュキーを作り、ヒットすれば
   *    Workflow ツールの説明だけ最新化して返す。
   * 2. アクティブなツールを正規順に走査し、メインエージェントの tools 設定で許可されたものだけ宣言を作る
   *    （MCP ツールは name をモデル向けの名前に差し替える）。
   * 3. 主ツールが無いコンパニオンを除き、finalizeToolDescriptions() で CodeMode / Workflow の説明文を仕上げる。
   * 注意: ここでは「隠す（deferred / meta）」処理はしない。モデルに実際に送るのは getModelFunctionDeclarations()。
   */
  getFunctionDeclarations(modelId?: string): FunctionDeclaration[] {
    const cacheKey = JSON.stringify([
      modelId ?? null,
      resolvePromptBundleForModel(modelId),
      this.getTool(CODE_MODE_TOOL_NAME)
        ? this.config.getCodeModeExposure()
        : undefined,
      this.config.isAsyncUserInteractionEnabled(),
    ]);
    const cached = this.schemaCache.get(cacheKey);
    if (cached) {
      const finalized = this.finalizeWorkflowDescription(cached);
      if (finalized !== cached) this.schemaCache.set(cacheKey, finalized);
      return finalized;
    }

    const declarations: FunctionDeclaration[] = [];
    const seenNames = new Set<string>();

    this.getActiveTools().forEach((tool) => {
      const toolName = this.getModelFacingName(tool);

      if (seenNames.has(toolName) || !this.allowedForMainAgent(tool)) {
        return;
      }

      seenNames.add(toolName);

      let schema = tool.getSchema(modelId);

      // Ensure the schema name matches the qualified name for MCP tools
      // MCP ツールでは、スキーマの name が修飾名（モデル向けの名前）と一致するようにする
      if (tool instanceof DiscoveredMCPTool) {
        schema = {
          ...schema,
          name: toolName,
        };
      }

      declarations.push(schema);
    });

    const finalized = this.finalizeToolDescriptions(
      this.withoutOrphanedCompanions(declarations),
    );
    this.schemaCache.set(cacheKey, finalized);
    return finalized;
  }

  /** A companion is declared only beside the tool it serves. （コンパニオンは、仕える主ツールと一緒のときだけ宣言される） */
  // 【補足】何も除かなかった場合は元の配列をそのまま返し、配列の同一性（identity）を保つ（同一性ベースのキャッシュのため）。
  private withoutOrphanedCompanions(
    declarations: FunctionDeclaration[],
  ): FunctionDeclaration[] {
    const names = new Set(declarations.map((item) => item.name));
    const kept = declarations.filter((item) => {
      const primary = item.name
        ? this.allKnownTools.get(item.name)?.exposureHints.companionOf
        : undefined;
      return primary === undefined || names.has(primary);
    });
    return kept.length === declarations.length ? declarations : kept;
  }

  /** The main agent's `tools` setting; other registries are already scoped to their agent. （メインエージェントの `tools` 設定による許可判定。他のレジストリは既に自分のエージェント用に絞り込まれている） */
  // 【補足】tools 設定が無ければ全許可。ある場合は、モデル向けの名前・登録名・設定名のいずれか、
  // または `Bash(git *)` のような「設定名(…)」形式のルールに一致すれば許可。管理対象の MCP サーバーは
  // 権限用の別名（alias）で組み立てた名前に対してもルール一致を確認する。
  private allowedForMainAgent(tool: AnyDeclarativeTool): boolean {
    const mainAgentTools = this.isMainRegistry
      ? this.config.getMainAgentTools()
      : undefined;
    if (!mainAgentTools) return true;
    // Companions follow the tool they serve, via withoutOrphanedCompanions().
    // コンパニオンは withoutOrphanedCompanions() を通じて主ツールの判定に従う。
    if (tool.exposureHints.companionOf !== undefined) return true;
    const toolName = this.getModelFacingName(tool);
    const configurationName = tool.configurationName ?? tool.constructor.name;
    if (
      tool instanceof DiscoveredMCPTool &&
      this.config.getManagedMcpServer(tool.serverName)
    ) {
      const names = this.config
        .getMcpServerPermissionAliases(tool.serverName)
        .map((name) => buildMcpToolName(name, tool.serverToolName));
      if (
        mainAgentTools.some((rule) =>
          names.some((name) => mcpToolNameMatchesRule(name, rule)),
        )
      )
        return true;
    }
    return (
      mainAgentTools.includes(toolName) ||
      mainAgentTools.includes(tool.name) ||
      mainAgentTools.includes(configurationName) ||
      mainAgentTools.some((t) => t.startsWith(`${configurationName}(`))
    );
  }

  /** This agent's CodeMode exposure. Declared names do not vary by model, so no model ID is needed. （このエージェントの CodeMode 公開設定。宣言される名前はモデルによって変わらないので、モデル ID は不要） */
  getCodeModeExposure(): CodeModeExposure | undefined {
    const tool = this.getTool(CODE_MODE_TOOL_NAME);
    return tool && this.allowedForMainAgent(tool)
      ? this.config.getCodeModeExposure()
      : undefined;
  }

  /** Model declarations; tools hidden from them keep normal dispatch and permissions. （モデルに送る宣言。ここから隠されたツールも、通常の振り分けと権限判定はそのまま維持される） */
  getModelFunctionDeclarations(modelId?: string): FunctionDeclaration[] {
    return this.getToolView(modelId).declared;
  }

  /** How this agent sees each tool; every exposure consumer reads this view. （このエージェントから各ツールがどう見えるか。公開設定を使う側はすべてこのビューを読む） */
  getToolView(modelId?: string): ToolView {
    return this.viewOf(this.getFunctionDeclarations(modelId));
  }

  // 【補足】宣言配列（の同一性）ごとに ToolView を 1 回だけ計算してキャッシュする。
  private viewOf(declarations: FunctionDeclaration[]): ToolView {
    const cached = this.toolViews.get(declarations);
    if (cached) return cached;
    const view = this.viewFrom(
      declarations,
      this.resolveExposures(declarations),
    );
    this.toolViews.set(declarations, view);
    return view;
  }

  /** Depends on declared names, configuration and the applied MCP registration, never on descriptions. （宣言された名前・設定・適用済みの MCP 登録方式だけに依存し、説明文には決して依存しない） */
  // 【補足】各ツールの公開方式（ToolExposure: 'declared' / 'inline' / 'deferred' / 'meta' など。詳細は tool-exposure.ts）を決める。
  // 1. 宣言に CodeMode があれば CodeMode の公開設定を、mcp_call があればメタ呼び出しありとみなす。
  // 2. どちらかがあれば MCP の登録方式（full / lazy）を取得し、公開判定用のコンテキストを作る。
  // 3. 宣言ごとにツールを引き、スクリプトから呼べるものを scriptTools に、公開方式を exposure に記録する。
  // 4. full 登録では、メタツールが必要なのは何かの MCP ツールが 'meta' 公開のときだけ（metaNeeded）。
  private resolveExposures(
    declarations: readonly FunctionDeclaration[],
  ): ExposureResolution {
    const names = new Set(declarations.map((item) => item.name));
    const codeMode = names.has(CODE_MODE_TOOL_NAME)
      ? this.config.getCodeModeExposure()
      : undefined;
    const metaCall = names.has(MCP_CALL_TOOL_NAME);
    // Without CodeMode, only full registration can hide tools behind mcp_call;
    // under lazy registration every registered tool is declared as is.
    // CodeMode が無い場合、mcp_call の裏にツールを隠せるのは full 登録のときだけ。
    // lazy 登録では、登録されたツールはすべてそのまま宣言される。
    const registration =
      codeMode || metaCall ? this.mcpRegistration() : undefined;
    const context: ExposureContext | undefined =
      registration && (codeMode || registration.mode === 'full')
        ? {
            patterns: this.deferredToolPatterns(),
            mcpViaCodeMode: registration.mcpViaCodeMode,
            codeMode,
            metaCall,
          }
        : undefined;
    const tools = new Map<string, AnyDeclarativeTool>();
    const exposure = new Map<string, ToolExposure>();
    // Scripts reach MCP only through tools[name], never through the meta tools.
    // スクリプトは MCP に tools[name] 経由でだけ到達し、メタツール経由では決して到達しない。
    const scriptTools = new Map<string, AnyDeclarativeTool>();
    for (const { name } of declarations) {
      const tool = name ? this.getTool(name) : undefined;
      if (!name || !tool) continue;
      tools.set(name, tool);
      if (isScriptCallable(tool)) scriptTools.set(name, tool);
      if (context) exposure.set(name, resolveExposure(tool, context));
    }
    return {
      codeMode,
      scriptTools,
      exposure,
      tools,
      // Under full registration the meta tools matter only while they reach some MCP tool.
      // full 登録では、メタツールは何らかの MCP ツールに到達する間だけ意味を持つ。
      // 【補足】`...(条件 ? { metaNeeded } : {})` は条件付きでプロパティを追加する定番のスプレッド構文。
      ...(registration && context
        ? {
            metaNeeded:
              registration.mode === 'lazy' ||
              [...exposure.values()].includes('meta'),
          }
        : {}),
    };
  }

  // 【補足】公開方式の解決結果から実際にモデルへ送る宣言（declared）を絞り込む。
  // exposure が未設定のものは残し、'declared' 以外（CodeMode 内でのみ使う等）は隠す。
  // メタツール（mcp_list 等）は metaNeeded が false なら隠す。
  private viewFrom(
    declarations: FunctionDeclaration[],
    resolution: ExposureResolution,
  ): ToolView {
    const { codeMode, scriptTools, exposure, tools, metaNeeded } = resolution;
    let declared = declarations;
    if (metaNeeded !== undefined) {
      const visible = declarations.filter((item) => {
        const value = item.name ? exposure.get(item.name) : undefined;
        if (value === undefined) return true;
        if (value !== 'declared') return false;
        return metaNeeded || !tools.get(item.name!)?.exposureHints.metaTool;
      });
      // Preserve identity when nothing is hidden; request caches key on it.
      // 何も隠さないときは配列の同一性を保つ。リクエスト側のキャッシュがそれをキーにしているため。
      if (visible.length !== declarations.length) declared = visible;
    }
    return {
      ...(codeMode ? { codeMode } : {}),
      declared,
      scriptTools,
      exposure,
    };
  }

  /** The manager's applied registration decides what is registered; config only predicts it before attachment. （何が登録されるかは MCP マネージャーが実際に適用した登録方式で決まる。設定値はマネージャー接続前の予測にすぎない） */
  private mcpRegistration(): McpRegistration {
    return (
      this.config.getMcpClientManager?.()?.peekAppliedRegistration?.() ??
      resolveMcpRegistration(
        this.config.getCodeModeExposure(),
        this.config.getMcpLazyLoad(),
      )
    );
  }

  // 【補足】設定 codeMode.deferredTools に書かれた、「直接宣言せず CodeMode 経由で使わせる」ツール名パターン。
  private deferredToolPatterns(): readonly string[] {
    return readDeferredToolPatterns(this.config.getSetting('codeMode'));
  }

  /** Decided by configuration, so the CodeMode description does not change as servers connect. （設定だけで決まるので、MCP サーバーが接続されるたびに CodeMode の説明文が変わることはない） */
  // 【補足】説明文が変わるとツール宣言が変わり、プロンプトキャッシュが無効になるため、接続状況に依存させない。
  private mcpMayDefer(): boolean {
    return (
      this.mcpRegistration().mcpViaCodeMode ||
      patternsMayDeferMcp(this.deferredToolPatterns()) ||
      Object.values(this.config.getMcpServers?.() ?? {}).some(
        (server) => server.deferred === true,
      )
    );
  }

  private readonly warnedDeferredNames = new Set<string>();

  /** A listed model-only tool stays declared; say so once per name. （deferredTools に列挙されてもモデル専用のツールは宣言されたままになる。その旨を名前ごとに 1 回だけ警告する） */
  private warnIneffectiveDeferredTools(): void {
    const patterns = this.deferredToolPatterns();
    if (!patterns.length) return;
    for (const name of ineffectiveDeferredNames(
      patterns,
      this.getAllKnownTools(),
    )) {
      if (this.warnedDeferredNames.has(name)) continue;
      this.warnedDeferredNames.add(name);
      runLogger.warn(
        `[CodeMode] codeMode.deferredTools lists ${name}, which CodeMode scripts cannot call; it stays declared.`,
      );
    }
  }

  private readonly programmaticCatalogCache = new WeakMap<
    FunctionDeclaration[],
    readonly ScriptToolDescription[]
  >();

  // 【補足】CodeMode スクリプトから呼べるツールのカタログ（名前・説明・入力スキーマ・MCP なら名前空間）を作る。
  // スクリプト実行環境にツール API を提供するために使われる【推測】。宣言配列の同一性でキャッシュする。
  getProgrammaticToolCatalog(
    modelId?: string,
  ): readonly ScriptToolDescription[] {
    const declarations = this.getFunctionDeclarations(modelId);
    const cached = this.programmaticCatalogCache.get(declarations);
    if (cached) return cached;
    const catalog = [...this.viewOf(declarations).scriptTools].map(
      ([name, tool]) => {
        const schema = { ...tool.getSchema(modelId), name };
        return {
          name,
          description: describeProgrammaticTool(
            schema,
            tool.programmatic.outputSchema,
            tool.programmatic.note,
          ),
          definition: {
            description: schema.description ?? '',
            inputSchema: inputSchema(schema),
          },
          ...(tool.exposureHints.namespace
            ? { namespace: tool.exposureHints.namespace.server }
            : {}),
        };
      },
    );
    this.programmaticCatalogCache.set(declarations, catalog);
    return catalog;
  }

  /**
   * Retrieves a filtered list of tool schemas based on a list of tool names.
   * @param toolNames - An array of tool names to include.（含めるツール名の配列）
   * @param modelId Optional model identifier to get model-specific schemas.（モデル固有のスキーマを得るための任意のモデル ID）
   * @returns An array of FunctionDeclarations for the specified tools.（指定ツールの FunctionDeclaration 配列）
   *
   * 日本語
   * ツール名の一覧に基づいて、絞り込んだツールスキーマの一覧を取得する。
   */
  getFunctionDeclarationsFiltered(
    toolNames: string[],
    modelId?: string,
  ): FunctionDeclaration[] {
    const declarations: FunctionDeclaration[] = [];
    for (const name of toolNames) {
      const tool = this.getTool(name);
      if (tool) {
        let schema = tool.getSchema(modelId);

        // Ensure the schema name matches the qualified name for MCP tools
        // MCP ツールでは、スキーマの name が修飾名（モデル向けの名前）と一致するようにする
        if (tool instanceof DiscoveredMCPTool) {
          schema = {
            ...schema,
            name: this.getModelFacingName(tool),
          };
        }

        declarations.push(schema);
      }
    }
    return this.finalizeToolDescriptions(declarations);
  }

  // 【補足】CodeMode が宣言に含まれる場合に、各ツールの説明文を仕上げる。手順:
  // 1. CodeMode が無ければ Workflow の説明だけ仕上げて終わり。
  // 2. 公開方式を解決し、'deferred'（宣言せず CodeMode 内で後から参照）の組み込みツールの要約一覧を作る。
  // 3. 'inline'（CodeMode の説明文にカタログとして埋め込む）ツールの呼び出し契約を作る。
  // 4. それらから CodeMode ツール自身の説明文を buildCodeModeDescription() で生成して差し替える。
  // 5. 'declared' のままスクリプトからも呼べるツールには、スクリプトから呼んだときの戻り値の説明を追記する。
  // 6. CodeMode を先頭に並べ替え、Workflow の説明を仕上げ、ビューをキャッシュしておく。
  private finalizeToolDescriptions(
    declarations: FunctionDeclaration[],
  ): FunctionDeclaration[] {
    const codeIndex = declarations.findIndex(
      (item) => item.name === CODE_MODE_TOOL_NAME,
    );
    if (codeIndex === -1) return this.finalizeWorkflowDescription(declarations);
    const resolution = this.resolveExposures(declarations);
    const only = resolution.codeMode === 'only';
    const exposureOf = (item: FunctionDeclaration) =>
      item.name ? resolution.exposure.get(item.name) : undefined;
    const toolOf = (item: FunctionDeclaration) =>
      item.name ? resolution.scriptTools.get(item.name) : undefined;
    const deferredBuiltins = declarations.flatMap((item) => {
      const tool = toolOf(item);
      return tool &&
        !tool.exposureHints.namespace &&
        exposureOf(item) === 'deferred'
        ? [
            {
              name: item.name!,
              summary: firstSentence(item.description ?? ''),
              longRunning: tool.exposureHints.longRunning === true,
            },
          ]
        : [];
    });
    this.warnIneffectiveDeferredTools();
    const members = declarations.flatMap((item) => {
      const tool = toolOf(item);
      return tool && exposureOf(item) === 'inline'
        ? [
            describeProgrammaticContract(
              item,
              tool.programmatic.outputSchema,
              only,
              tool.programmatic.note,
            ),
          ]
        : [];
    });
    const description = buildCodeModeDescription({
      only,
      deferred: deferredBuiltins.length > 0 || this.mcpMayDefer(),
      deferredTools: deferredBuiltins,
      catalog: only ? renderToolCatalog(members) : '',
    });
    declarations = declarations.map((item, index) => {
      if (index === codeIndex) return { ...item, description };
      const tool = toolOf(item);
      if (
        !tool ||
        tool.exposureHints.namespace ||
        exposureOf(item) !== 'declared'
      )
        return item;
      return {
        ...item,
        description: `${item.description ?? ''}\n${describeProgrammaticResult(item.name!, tool.programmatic.outputSchema, tool.programmatic.note)}`,
      };
    });
    const finalized = this.finalizeWorkflowDescription(
      withLeadingDeclarations(declarations),
    );
    // The resolution is keyed by name, so reordering and rewriting keep it valid.
    // 解決結果は名前をキーにしているので、並べ替えや説明文の書き換えをしても有効なまま。
    this.toolViews.set(finalized, this.viewFrom(finalized, resolution));
    return finalized;
  }

  // 【補足】Workflow ツールの説明文を、ワークフロー作成（authoring）が今使えるかどうかに合わせて差し替える。
  // 使えるかどうかは他に宣言されているツールの名前で変わるため、キャッシュ命中時にも毎回確認する。
  private finalizeWorkflowDescription(
    declarations: FunctionDeclaration[],
  ): FunctionDeclaration[] {
    const index = declarations.findIndex((d) => d.name === WORKFLOW_TOOL_NAME);
    if (index === -1) return declarations;
    const description = getWorkflowToolDescription({
      authoringAvailable: isWorkflowAuthoringAvailable(
        this.config,
        declarations.flatMap((d) => (d.name ? [d.name] : [])),
      ),
    });
    if (declarations[index].description === description) return declarations;
    // The schema registry caches by array identity. Preserve it on ordinary
    // turns, and never mutate a schema already used by an earlier request.
    // スキーマのレジストリは配列の同一性でキャッシュしている。通常のターンではそれを保ち、
    // 以前のリクエストで使ったスキーマは決して書き換えない（変更時は新しい配列と新しいオブジェクトを作る）。
    const updated = [...declarations];
    updated[index] = { ...declarations[index], description };
    return updated;
  }

  /**
   * Returns an array of names for all active tools.
   * For MCP tools, this returns the configured model-facing name.
   * The list is deduplicated.
   *
   * 日本語
   * アクティブなすべてのツールの名前の配列を返す。
   * MCP ツールについては、設定されたモデル向けの名前を返す。
   * 一覧は重複が除かれている。
   */
  getAllToolNames(): string[] {
    const names = new Set<string>();
    for (const tool of this.getActiveTools()) {
      names.add(this.getModelFacingName(tool));
    }
    return Array.from(names);
  }

  /**
   * Returns names for all known tools, including tools excluded from the main
   * session by permission rules. Subagent setup uses this so a child agent's
   * default tool table is controlled by its own AgentDefinition.
   *
   * 日本語
   * 権限ルールでメインセッションから除外されたツールも含め、登録済みの全ツールの名前を返す。
   * サブエージェントのセットアップがこれを使うので、子エージェントのデフォルトのツール表は
   * 子自身の AgentDefinition で制御される。
   */
  getAllKnownToolNames(): string[] {
    this.ensureToolOrder();
    const names = new Set<string>();
    for (const tool of this.allKnownTools.values()) {
      names.add(this.getModelFacingName(tool));
    }
    return Array.from(names);
  }

  /**
   * Returns true if a tool with the given name is currently active.
   * More efficient than `getAllToolNames().includes(name)` — short-circuits
   * on first match without allocating an intermediate array.
   *
   * 日本語
   * 指定した名前のツールが現在アクティブなら true を返す。
   * `getAllToolNames().includes(name)` より効率的で、中間配列を作らず最初の一致で打ち切る。
   */
  hasToolEnabled(name: string): boolean {
    return this.getTool(name) !== undefined;
  }

  /**
   * Returns an array of all active tool instances.
   *
   * 日本語
   * アクティブなすべてのツールインスタンスの配列を返す。
   * 【補足】こちらは表示名（displayName）順に並べ、モデル向けの名前で重複を除く。UI 一覧表示向け【推測】。
   */
  getAllTools(): AnyDeclarativeTool[] {
    const seen = new Set<string>();
    const tools: AnyDeclarativeTool[] = [];

    for (const tool of this.getActiveTools().sort((a, b) =>
      a.displayName.localeCompare(b.displayName),
    )) {
      const name = this.getModelFacingName(tool);
      if (!seen.has(name)) {
        seen.add(name);
        tools.push(tool);
      }
    }
    return tools;
  }

  /**
   * Filters discovered MCP tools using the registry's existing visibility
   * rules, without changing live registrations or publishing diagnostics.
   *
   * 日本語
   * 検出された MCP ツールを、レジストリの既存の可視性ルールで絞り込む。稼働中の登録内容は
   * 変更せず、診断も発行しない。
   * 【補足】一時的なレジストリ（view）に現在のツールと候補を入れて名前衝突を試算し、見えるものだけを返す。
   */
  getVisibleMcpTools(tools: readonly DiscoveredMCPTool[]): DiscoveredMCPTool[] {
    if (tools.length === 0) return [];
    const view = new ToolRegistry(this.config, this.isMainRegistry);
    view.allKnownTools = new Map(this.allKnownTools);
    for (const tool of tools) view.allKnownTools.set(tool.name, tool);
    view.toolOrderDirty = true;
    view.rebuildMcpModelNameIndex(false);
    const candidates = new Set(tools);
    return view
      .getAllTools()
      .filter(
        (tool): tool is DiscoveredMCPTool =>
          tool instanceof DiscoveredMCPTool && candidates.has(tool),
      );
  }

  /**
   * Returns all registered tool instances, including tools
   * currently excluded from the main session by permission rules.
   *
   * 日本語
   * 現在権限ルールでメインセッションから除外されているツールも含め、登録済みの全ツールインスタンスを返す。
   */
  getAllKnownTools(): AnyDeclarativeTool[] {
    const seen = new Set<string>();
    const tools: AnyDeclarativeTool[] = [];

    for (const tool of Array.from(this.allKnownTools.values()).sort((a, b) =>
      a.displayName.localeCompare(b.displayName),
    )) {
      const name = this.getModelFacingName(tool);
      if (!seen.has(name)) {
        seen.add(name);
        tools.push(tool);
      }
    }
    return tools;
  }

  /**
   * Returns an array of tools registered from a specific MCP server.
   *
   * 日本語
   * 指定した MCP サーバーから登録された（アクティブな）ツールの配列を、名前順で返す。
   */
  getToolsByServer(serverName: string): AnyDeclarativeTool[] {
    const serverTools: AnyDeclarativeTool[] = [];
    for (const tool of this.getActiveTools()) {
      if ((tool as DiscoveredMCPTool)?.serverName === serverName) {
        serverTools.push(tool);
      }
    }
    return serverTools.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get a registered tool by name without applying active/excluded filtering.
   * This is intended for isolated child registries that should decide their
   * own tool surface after cloning from the main registry.
   *
   * 日本語
   * アクティブ／除外のフィルタリングをせずに、登録済みのツールを名前で取得する。
   * メインレジストリから複製した後に自分でツールの範囲を決める、独立した子レジストリ向け。
   * 【補足】登録名で見つからなければ旧名エイリアス（TOOL_LEGACY_ALIASES）で現在の名前に読み替えて探す。
   * 例: 古い会話記録に残った旧ツール名でも現在のツールに解決できる。
   */
  getKnownTool(name: string): AnyDeclarativeTool | undefined {
    let tool = this.allKnownTools.get(name);

    if (!tool && TOOL_LEGACY_ALIASES[name]) {
      const currentName = TOOL_LEGACY_ALIASES[name];
      tool = this.allKnownTools.get(currentName);
      if (tool) {
        runLogger.debug(
          `Resolved legacy tool name "${name}" to current name "${currentName}"`,
        );
      }
    }

    return tool;
  }

  /**
   * Get the definition of a specific tool.
   *
   * 日本語
   * 特定のツールの定義を取得する。
   * 【補足】ツール実行時に LLM が指定した名前からツールを引く入口。手順:
   * 1. 登録名（または旧名エイリアス）で引き、アクティブならそれを返す。
   * 2. 見つからなければ MCP の公開名として索引を引き、正規名のツールがアクティブならそれを返す。
   * 3. どちらでもなければ undefined（呼び出し側で「ツールが見つからない」エラーになる）。
   */
  getTool(name: string): AnyDeclarativeTool | undefined {
    const tool = this.getKnownTool(name);

    if (tool && this.isActiveTool(tool)) {
      return tool;
    }

    const canonicalName = this.mcpModelNameIndex.get(name);
    if (canonicalName) {
      const aliasedTool = this.allKnownTools.get(canonicalName);
      if (aliasedTool && this.isActiveTool(aliasedTool)) {
        return aliasedTool;
      }
    }
    return;
  }
}
