/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: 各ツールを「エージェント（LLM）からどう見せるか（exposure）」を決める純粋関数群。
// - 背景: CodeMode（LLM が書いたスクリプトの中からツールを呼べる仕組み）が有効だと、全ツールを
//   モデルに直接宣言（declare）すると定義が多すぎてコンテキストを圧迫する。そこで一部のツールを
//   「スクリプトからだけ呼べる（deferred/inline）」扱いにし、モデルに送るツール定義を減らす。
// - 主な呼び出し元: packages/harness/core/src/tools/tool-registry.ts の resolveExposures()
//   （モデルに送るツール宣言の決定）、config/config.ts・hooks/hookRunner.ts の isKeptByAllowList()、
//   mcp/sessionMcpManager/sessionMcpManager.ts。
// - 判定材料は各ツールの exposureHints（codemode/types.ts の ToolExposureHints）と、
//   設定 codeMode.deferredTools のパターン、エージェントの CodeMode 設定（'on' | 'only'）。
import type { ToolExposureHints } from '../codemode/types.js';
import { MCP_TOOL_PREFIX } from '../mcp/tools/mcp-names.js';
import type { CodeModeExposure } from '../codemode/settings.js';

/**
 * How one agent sees a tool:
 * - declared: sent to the model;
 * - inline: callable only through CodeMode, signature inlined in its description;
 * - deferred: callable only through CodeMode, found by script discovery;
 * - meta: reached through mcp_call by an agent without CodeMode;
 * - hidden: neither declared nor callable by this agent.
 *
 * 日本語
 * 1 つのエージェントからツールがどう見えるか:
 * - declared: モデルにツール定義として送られる（通常のツール）。
 * - inline: CodeMode 経由でのみ呼べる。シグネチャは CodeMode ツールの説明文に埋め込まれる。
 * - deferred: CodeMode 経由でのみ呼べる。スクリプト内の探索（discovery）で見つける。
 * - meta: CodeMode を持たないエージェントが mcp_call 経由で到達する。
 * - hidden: このエージェントには宣言もされず、呼び出しもできない。
 */
export type ToolExposure = 'declared' | 'inline' | 'deferred' | 'meta' | 'hidden';

// 【補足】判定に必要な最小限のツール情報（ツール名と公開ヒント）。
// 本物のツールクラス全体に依存しないことで、テストや他モジュールから扱いやすくしている。
export interface ExposureTool {
  readonly name: string;
  readonly exposureHints: ToolExposureHints;
}

// 【補足】判定のための文脈（設定値やエージェントの能力）。
export interface ExposureContext {
  /** `codeMode.deferredTools`: names or `*` patterns; a leading `!` keeps a tool declared. */
  // （設定 `codeMode.deferredTools` の値: ツール名または `*` ワイルドカードのパターン。
  //   先頭に `!` を付けたパターンにマッチしたツールは宣言されたまま（遅延させない）。）
  patterns: readonly string[];
  /** CodeMode exposes MCP tools through script discovery by default. */
  // （CodeMode はデフォルトで MCP ツールをスクリプトの探索経由で公開する。）
  mcpViaCodeMode: boolean;
  /** This agent's CodeMode exposure; undefined when the agent has no CodeMode. */
  // （このエージェントの CodeMode 公開方式。エージェントが CodeMode を持たなければ undefined。）
  codeMode?: CodeModeExposure;
  /** This agent declares mcp_call, the path to deferred MCP tools without CodeMode. */
  // （このエージェントが mcp_call を宣言しているか。mcp_call は CodeMode なしで遅延 MCP ツールへ到達する経路。）
  metaCall: boolean;
}

interface CompiledPatterns {
  include: RegExp[];
  exclude: RegExp[];
}

// 【補足】パターン配列 → コンパイル済み正規表現のキャッシュ。WeakMap はキーの配列が
// 不要になると自動でエントリが消える（GC される）ため、メモリリークを起こさない。
// 同じ設定配列（同一参照）で何度も判定するので、毎回の正規表現生成を避ける目的。
const compiledPatterns = new WeakMap<readonly string[], CompiledPatterns>();

// 【補足】`*` だけをワイルドカードとして扱い、それ以外の正規表現特殊文字はエスケープする。
// 例: 'mcp__github__*' → /^mcp__github__.*$/ （完全一致のため ^ と $ で囲む）
function toRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

// 【補足】パターン配列を include（遅延させる）と exclude（`!` 付き、遅延させない）に分けてコンパイルする。
// 空文字や `!` だけのパターンは無視する。
function compile(patterns: readonly string[]): CompiledPatterns {
  let compiled = compiledPatterns.get(patterns);
  if (compiled) return compiled;
  compiled = { include: [], exclude: [] };
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (pattern.startsWith('!')) {
      if (pattern.length > 1) compiled.exclude.push(toRegExp(pattern.slice(1)));
    } else if (pattern) compiled.include.push(toRegExp(pattern));
  }
  compiledPatterns.set(patterns, compiled);
  return compiled;
}

// 【補足】Pick<T, K> は型 T から指定プロパティだけを抜き出した型（Java にはない構造的型付けの機能）。
type DeferralContext = Pick<ExposureContext, 'patterns' | 'mcpViaCodeMode'>;

// 【補足】ツールを「遅延（deferred）」させるべきかの判定。優先順:
// 1. pinned ヒントがあれば常に遅延させない。
// 2. `!` パターンにマッチすれば遅延させない。
// 3. 通常パターンにマッチすれば遅延させる。
// 4. それ以外は「MCP ツールかつ mcpViaCodeMode」または defaultDeferred ヒントなら遅延させる。
function isDeferred(tool: ExposureTool, context: DeferralContext): boolean {
  const hints = tool.exposureHints;
  if (hints.pinned) return false;
  const { include, exclude } = compile(context.patterns);
  if (exclude.some((pattern) => pattern.test(tool.name))) return false;
  if (include.some((pattern) => pattern.test(tool.name))) return true;
  return (
    (hints.namespace?.kind === 'mcp' && context.mcpViaCodeMode) ||
    hints.defaultDeferred === true
  );
}

/** Whether CodeMode scripts may call the tool; meta tools only serve agents without CodeMode. */
// （CodeMode のスクリプトからそのツールを呼べるか。メタツールは CodeMode を持たないエージェント専用。）
export function isScriptCallable(
  tool: Pick<ExposureTool, 'exposureHints'>,
): boolean {
  return !tool.exposureHints.modelOnly && !tool.exposureHints.metaTool;
}

/**
 * Whether an MCP tool leaves the declarations for CodeMode scripts or mcp_call.
 * Model-only tools stay declared because scripts could not call them.
 * （MCP ツールが、宣言から外れて CodeMode スクリプトまたは mcp_call 経由に回されるか。
 *   スクリプトから呼べない modelOnly ツールは宣言されたまま残る。）
 */
export function isDeferredMcpTool(
  tool: ExposureTool,
  context: DeferralContext,
): boolean {
  return (
    isScriptCallable(tool) &&
    tool.exposureHints.namespace?.kind === 'mcp' &&
    isDeferred(tool, context)
  );
}

/** Whether a name allow-list keeps a tool; a companion follows the tool it serves. */
// （名前の許可リスト（allow-list）にツールが残るか。お供（companion）ツールは、
//   お供している本体ツールが許可されていれば一緒に残る。）
// 【補足】例: CodeModeWait は CodeMode の companion なので、許可リストに CodeMode があれば残る。
export function isKeptByAllowList(
  tool: Pick<ExposureTool, 'name' | 'exposureHints'>,
  allowed: ReadonlySet<string>,
): boolean {
  const primary = tool.exposureHints.companionOf;
  return (
    allowed.has(tool.name) || (primary !== undefined && allowed.has(primary))
  );
}

/** The single exposure decision; the first matching rule decides. */
// （唯一の公開方法の決定関数。上から順に、最初にマッチしたルールで決まる。）
// 【補足】ルールの順序:
// 1. メタツール（mcp_list 等）: CodeMode ありなら hidden、なしなら declared。
// 2. modelOnly: 常に declared（下の英語コメント参照）。
// 3. CodeMode='only': 遅延対象または名前空間付き（MCP）なら deferred、それ以外は inline。
// 4. CodeMode='on': 遅延対象なら deferred、それ以外は declared。
// 5. CodeMode なし: mcp_call を持ち遅延 MCP ツールなら meta、それ以外は declared。
export function resolveExposure(
  tool: ExposureTool,
  context: ExposureContext,
): ToolExposure {
  const hints = tool.exposureHints;
  if (hints.metaTool) return context.codeMode ? 'hidden' : 'declared';
  // Hiding a tool that scripts cannot call would make it unreachable.
  // （スクリプトから呼べないツールを隠すと、どこからも到達できなくなってしまうため。）
  if (hints.modelOnly) return 'declared';
  const deferred = isDeferred(tool, context);
  if (context.codeMode === 'only')
    return deferred || hints.namespace ? 'deferred' : 'inline';
  if (context.codeMode) return deferred ? 'deferred' : 'declared';
  return context.metaCall && isDeferredMcpTool(tool, context)
    ? 'meta'
    : 'declared';
}

// 【補足】MCP ツールの登録方式（lazy=必要なものだけ / full=全部）の決定結果。
export interface McpRegistration {
  /** lazy registers only alwaysLoad tools; full registers every MCP tool. */
  // （lazy は alwaysLoad 指定のツールだけを登録し、full はすべての MCP ツールを登録する。）
  readonly mode: 'lazy' | 'full';
  readonly mcpViaCodeMode: boolean;
}

/** With CodeMode, scripts discover and call every MCP tool; the lazy preference applies only without it. */
// （CodeMode がある場合は、スクリプトがすべての MCP ツールを探索・呼び出しするため full 登録になる。
//   lazy（遅延読み込み）の設定は CodeMode がない場合にだけ適用される。）
export function resolveMcpRegistration(
  codeMode: CodeModeExposure | undefined,
  lazyLoad: boolean,
): McpRegistration {
  const mcpViaCodeMode = codeMode !== undefined;
  return {
    mode: lazyLoad && !mcpViaCodeMode ? 'lazy' : 'full',
    mcpViaCodeMode,
  };
}

/** Reads `codeMode.deferredTools`, ignoring malformed entries. */
// （設定 `codeMode.deferredTools` を読み取る。不正な形式の要素は無視する。）
// 【補足】設定値は unknown（型不明）で受け取り、オブジェクトか・配列か・各要素が文字列かを
// 実行時に確認する。全要素が文字列なら元の配列をそのまま返す（参照が同じなので
// 上の compiledPatterns キャッシュが効く）。`(item): item is string` は型ガード（type guard）で、
// filter 後の配列の型を string[] に絞り込むための TS の書き方。
export function readDeferredToolPatterns(codeMode: unknown): readonly string[] {
  if (!codeMode || typeof codeMode !== 'object') return NO_PATTERNS;
  const value = (codeMode as { deferredTools?: unknown }).deferredTools;
  if (!Array.isArray(value)) return NO_PATTERNS;
  const patterns = value.filter(
    (item): item is string => typeof item === 'string',
  );
  return patterns.length === value.length ? value : patterns;
}

// 【補足】パターンが無いときに返す共有の空配列（凍結済み）。毎回 [] を作ると参照が変わり
// WeakMap キャッシュが効かないため、同一インスタンスを使い回す。
const NO_PATTERNS: readonly string[] = Object.freeze([]);

/** Whether a pattern may defer MCP tools; decides wording before servers connect. */
// （パターンが MCP ツールを遅延させる可能性があるか。MCP サーバー接続前に説明文の言い回しを決めるのに使う。）
// 【補足】`*` より前の固定部分が 'mcp__' と前方一致の関係にあれば「可能性あり」とみなす。
// 例: 'mcp__*' や '*'（固定部分が空文字）は true、'read_file' は false。
export function patternsMayDeferMcp(patterns: readonly string[]): boolean {
  return patterns.some((raw) => {
    const pattern = raw.trim();
    if (!pattern || pattern.startsWith('!')) return false;
    const literal = pattern.split('*')[0];
    return (
      MCP_TOOL_PREFIX.startsWith(literal) || literal.startsWith(MCP_TOOL_PREFIX)
    );
  });
}

/** Exact names in the settings that resolve to registered model-only tools. */
// （設定に書かれた完全一致の名前のうち、登録済みの modelOnly ツールを指すもの。）
// 【補足】modelOnly ツールは遅延できない（resolveExposure で常に declared）ので、
// 設定に書いても効果がない名前を検出して警告などに使う（tool-registry.ts から呼ばれる）。
export function ineffectiveDeferredNames(
  patterns: readonly string[],
  tools: readonly ExposureTool[],
): string[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return patterns.filter((pattern) => {
    if (pattern.includes('*') || pattern.startsWith('!')) return false;
    const tool = byName.get(pattern.trim());
    return !!tool?.exposureHints.modelOnly;
  });
}
