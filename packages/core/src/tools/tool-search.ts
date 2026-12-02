/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ToolSearch — discovery tool for reviewing deferred tool schemas on demand.
 *
 * Only a curated set of core tools are included in the initial
 * function-declaration list sent to the model; tools marked `shouldDefer=true`
 * (MCP tools, low-frequency built-ins) are hidden to keep the system prompt
 * small. The model uses this tool to look up those hidden tools by keyword or
 * exact name, which returns their full schemas for use with the ToolCall
 * bridge without changing the active function-declaration list.
 *
 * Two query modes:
 *   - `select:Name1,Name2` — exact lookup by tool name
 *   - free-text keywords — fuzzy match with scoring across name, description,
 *     and optional `searchHint`. MCP tools get a slight score boost since
 *     they are always deferred and thus always benefit from surfacing.
 *
 * 日本語
 * ToolSearch — 遅延ツール（deferred tool）のスキーマを必要に応じて確認するための発見用ツール。
 *
 * モデルに送る最初の関数宣言リストには、厳選したコアツールだけが含まれる。`shouldDefer=true` の
 * ツール（MCP ツール、使用頻度の低い組み込みツール）は、システムプロンプトを小さく保つため隠される。
 * モデルはこのツールを使って、それらの隠れたツールをキーワードまたは正確な名前で検索する。
 * 検索結果として完全なスキーマが返り、有効な関数宣言リストを変えずに ToolCall ブリッジで使える。
 *
 * 2 つのクエリモード:
 *   - `select:Name1,Name2` — ツール名による正確な検索
 *   - 自由記述のキーワード — 名前・説明・任意の `searchHint` を対象に、スコア付きで曖昧一致する。
 *     MCP ツールは常に遅延され、表に出すことが常に有益なので、スコアがわずかに加点される。
 *
 * 【補足】このファイルの役割: `tool_search` ツールの実装。生成は
 * packages/core/src/config/config.ts（ツールレジストリ構築時）で行われる。
 * 返したスキーマは registry.recordReviewedDeclaration() で「確認済み」として記録され、
 * 後で tool-call.ts の resolveDeferredToolCall() がその記録を照合する。
 * Code Mode（exec ツール内で JavaScript から tools.<jsName>() を呼ぶモード）では、
 * 結果に jsName とシグネチャを付けて返す。
 */

import type {
  AnyDeclarativeTool,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import {
  canonicalToolName,
  resolveRegisteredToolName,
  ToolNames,
  ToolDisplayNames,
} from './tool-names.js';
import type { Config } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { escapeJsonTagCharacters } from '../utils/formatters.js';
import {
  getExcludedToolUnavailableMessage,
  getLeaderOnlyToolUnavailableMessage,
  getSubagentPlanToolUnavailableMessage,
  isLeaderOnlyToolUnavailableInSubagent,
  isPlanLifecycleToolUnavailableInSubagent,
  isSubagentLikeExecutionContext,
  isToolExcludedForCurrentContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import { isMediaPolicyToolHiddenFromModel } from '../omni/policy/model-access.js';
import {
  describeCodeModeBinding,
  ToolMode,
  type CodeModeToolBinding,
} from './code-mode.js';
import { getToolCallRuntime } from '../code-mode/tool-call-runtime.js';

const debugLogger = createDebugLogger('TOOL_SEARCH');

// 【補足】tool_search の引数。query は検索文字列、max_results は返す最大件数（省略時 5、上限 20）。
export interface ToolSearchParams {
  query: string;
  max_results?: number;
}

const DEFAULT_MAX_RESULTS = 5;
const HARD_MAX_RESULTS = 20;

// Scoring weights mirror the Claude Code spec: MCP tools are weighted slightly
// higher because they are always deferred and discovery is the only way the
// model can reach them.
// スコアの重みは Claude Code の仕様に倣う: MCP ツールは常に遅延され、モデルが到達する
// 唯一の手段が発見なので、わずかに高く重み付けする。
const SCORE_NAME_EXACT_BUILTIN = 10;
const SCORE_NAME_SUBSTR_BUILTIN = 5;
const SCORE_HINT_BUILTIN = 4;
const SCORE_DESC_BUILTIN = 2;
const SCORE_NAME_EXACT_MCP = 12;
const SCORE_NAME_SUBSTR_MCP = 6;
const SCORE_ACTION_ALIAS_BUILTIN = 6;

// 【補足】キーワード検索で無視するストップワード（意味の薄い英単語）。
const TOOL_SEARCH_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'at',
  'be',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'me',
  'my',
  'of',
  'on',
  'or',
  'please',
  'should',
  'that',
  'the',
  'these',
  'this',
  'those',
  'to',
  'was',
  'were',
  'what',
  'which',
  'with',
  'would',
  'you',
]);

// 【補足】「削除・停止」系の動詞の同義語展開表。例えば 'cancel' で検索すると
// 'delete' / 'remove' / 'stop' / 'clear' を名前に含むツールにも一致させる。
const ACTION_TERM_ALIASES = new Map<string, string[]>([
  ['cancel', ['cancel', 'delete', 'remove', 'stop', 'clear']],
  ['clear', ['clear', 'delete', 'remove', 'cancel', 'stop']],
  ['delete', ['delete', 'remove', 'cancel', 'stop', 'clear']],
  ['remove', ['remove', 'delete', 'cancel', 'stop', 'clear']],
  ['stop', ['stop', 'cancel', 'delete', 'remove', 'clear']],
]);

interface ScoredTool {
  tool: AnyDeclarativeTool;
  score: number;
}

// 【補足】遅延ツールの橋渡しの両側（tool_search と tool_call）がレジストリに登録されているか。
// goals/goal-continuation-prompt.ts などでモデル向け案内文を出すかの判定に使われる。
export function isDeferredToolBridgeAvailable(registry: ToolRegistry): boolean {
  const toolNames = registry.getAllToolNames();
  return (
    toolNames.includes(ToolNames.TOOL_SEARCH) &&
    toolNames.includes(ToolNames.TOOL_CALL)
  );
}

/**
 * Whether model-facing prose may offer the Direct-mode route (`tool_search`,
 * then `tool_call`): the bridge is registered and the session is not
 * CodeModeOnly, which hides and refuses `tool_call` even though both halves
 * stay registered there.
 *
 * 日本語
 * モデル向けの文章で、Direct モードの経路（`tool_search` の後に `tool_call`）を案内してよいか:
 * 橋渡しが登録されていて、かつセッションが CodeModeOnly でないこと。CodeModeOnly では
 * 両方の片割れが登録されたままでも、`tool_call` は隠され、拒否される。
 * 【補足】tools/agent/agent.ts、tools/send-message.ts、agents/background-agent-resume.ts から呼ばれる。
 */
export function isDirectToolBridgeAvailable(registry: ToolRegistry): boolean {
  return (
    !registry.isCodeModeOnly?.() && isDeferredToolBridgeAvailable(registry)
  );
}

// 【補足】モデルに見せる tool_search の説明文（Direct モード用）。下の codeModeSearchDescription は
// CodeModeOnly 用で、コンストラクターでどちらを使うかを切り替える。文字列はプロンプトの一部なので変更しない。
const toolSearchDescription = `Reviews function declarations for deferred tools without changing the active tool list.

Deferred tools appear by name in the deferred-tools startup reminder. This tool takes a query, matches it against the deferred tool list, and returns the matched tools' function declarations (name + description + parameter schema) inside a <functions> block.

The returned <functions> block is informational. After reviewing a hidden deferred tool's schema, invoke it through tool_call with its exact name and schema-shaped arguments. Do not call a hidden deferred tool directly: its declaration remains hidden so the model-facing tool list and prompt-cache prefix stay stable (a tool-set refresh may still re-declare it when the live history contains a direct call to it). If select: returns a tool that is already declared, call that tool directly; tool_call accepts hidden deferred tools only.

Query forms:
- "select:ToolA,ToolB" — fetch these exact tools by name
- "keyword phrase" — keyword search, up to max_results best matches
- "+must-word other" — require "must-word" in the name, rank remaining terms
`;

const codeModeSearchDescription = `Find tools whose descriptions and parameter schemas are deferred from the exec declaration. Invoke this as a separate top-level tool call, outside exec; tool_search is not a JavaScript global or a tools binding. Search by keywords when the registered name is unknown. Use "select:<name>,<name>" with exact registered names, including the full mcp__<server>__<tool> name for MCP tools. Prefix a required keyword with "+". Keyword results are limited by max_results.

Results contain each tool's description, full parameter schema, normalized JavaScript name (jsName), and signature. Read the results, then call tools.<jsName>(args) inside a later exec call using the returned jsName exactly. Supply all required parameters according to the returned schema. Reuse schemas already in the current context; search again if a schema is missing, including after context compression. Tools remain callable through exec; searching does not change the active tool declarations. Only tools callable in your current execution scope are returned.`;

// 【補足】tool_search の 1 回分の実行を表すクラス。execute() が検索の本体。
class ToolSearchInvocation extends BaseToolInvocation<
  ToolSearchParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ToolSearchParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return this.params.query;
  }

  // 【補足】処理の流れ:
  // 1. Code Mode なら、現在のエージェントに許可されたツールの binding（jsName 等）一覧を作る。
  // 2. クエリが空ならエラー。max_results を 1〜20 に丸める。
  // 3. `select:` で始まれば名前指定モード（モード 1）、それ以外はキーワード検索（モード 2）。
  // 4. どちらも最終的に returnSchemas() でスキーマを <functions> ブロックとして返す。
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const codeMode = this.config.getToolMode?.() === ToolMode.CodeModeOnly;
    const allowedNames = getToolCallRuntime()?.allowedToolNames;
    const bindings = codeMode
      ? new Map(
          this.config
            .getToolRegistry()
            .getCodeModeBindingPlan(
              allowedNames ? new Set(allowedNames) : undefined,
            )
            .bindings.map((binding) => [binding.name, binding]),
        )
      : undefined;
    const query = (this.params.query ?? '').trim();
    if (!query) {
      return {
        llmContent:
          'Error: query is empty. Use `select:ToolName` or free-text keywords.',
        returnDisplay: 'Empty query',
        error: { message: 'Empty query' },
      };
    }

    const maxResults = clamp(
      this.params.max_results ?? DEFAULT_MAX_RESULTS,
      1,
      HARD_MAX_RESULTS,
    );

    // Mode 1: exact lookup via `select:Name1,Name2`. Dedupe so the same tool
    // isn't returned multiple times when the model writes the same name twice.
    // Cap at maxResults — without a cap, `select:a,b,c,...` would return
    // an unbounded number of full schemas (token bloat). When truncation
    // happens, surface the dropped names in the result so the model knows
    // to re-issue another ToolSearch for them instead of silently
    // assuming they were reviewed.
    //
    // 日本語
    // モード 1: `select:Name1,Name2` による正確な検索。モデルが同じ名前を 2 回書いても同じツールを
    // 複数回返さないよう重複を除く。件数は maxResults で上限をかける — 上限がないと
    // `select:a,b,c,...` が無制限の数の完全なスキーマを返してしまう（トークンの肥大化）。
    // 切り捨てが起きたときは、落とした名前を結果に示し、モデルがそれらを確認済みだと
    // 黙って思い込まずに、もう一度 ToolSearch を発行すべきだと分かるようにする。
    if (query.toLowerCase().startsWith('select:')) {
      const knownNames = bindings
        ? [...bindings.keys()]
        : this.config.getToolRegistry().getAllToolNames();
      const seen = new Set<string>();
      const names: string[] = [];
      const truncated: string[] = [];
      for (const raw of query.slice('select:'.length).split(',')) {
        // The deferred-tools startup reminder renders names as JSON string
        // literals ("cron_list"), so models often paste them back
        // verbatim with surrounding quotes. Strip a single layer of
        // matching `"…"` or `'…'` so `select:"foo"` and `select:foo`
        // resolve to the same tool. Without this the lookup would search
        // for a tool literally named `"foo"` (with quotes) and miss.
        //
        // 日本語
        // 起動時の遅延ツール一覧のリマインダーは名前を JSON 文字列リテラル（"cron_list"）として
        // 表示するので、モデルは前後の引用符ごとそのまま貼り付けてくることが多い。対応する
        // `"…"` または `'…'` を 1 層だけ取り除き、`select:"foo"` と `select:foo` が同じツールに
        // 解決されるようにする。これが無いと、文字どおり `"foo"`（引用符付き）という名前の
        // ツールを探して見つからない。
        const stripped = stripMatchingQuotes(raw.trim());
        if (!stripped) continue;
        // Key on the RESOLVED tool, not the raw lowercase spelling: two names
        // differing only by case can be two genuinely different tools, and
        // collapsing them would silently drop one from every report list. A
        // name that resolves to nothing keys on the requested spelling, so two
        // unresolvable spellings of one alias (`task`/`agent`) are both
        // reported instead of collapsing into one.
        //
        // 日本語
        // 重複判定のキーは生の小文字の綴りではなく「解決後の」ツールにする: 大文字小文字だけが異なる
        // 2 つの名前が本当に別々のツールである場合があり、まとめてしまうと報告一覧から一方が
        // 黙って消える。何にも解決されない名前は要求された綴りをキーにするので、1 つの別名の
        // 解決できない 2 つの綴り（`task`/`agent`）は 1 つにまとめられず両方とも報告される。
        // 【補足】`\u0000`（NUL 文字）は通常のツール名に現れない区切り文字として使っている。
        const aliased = canonicalToolName(stripped);
        const resolved = resolveRegisteredToolName(aliased, knownNames);
        const key = Array.isArray(resolved)
          ? `ambiguous\u0000${resolved.join('\u0000')}`
          : (resolved ?? `unresolved\u0000${stripped.toLowerCase()}`);
        if (seen.has(key)) continue;
        seen.add(key);
        if (names.length >= maxResults) {
          truncated.push(stripped);
          continue;
        }
        names.push(stripped);
      }
      return this.returnSchemas(names, truncated, bindings);
    }

    // Mode 2: keyword search. Require-word prefix with "+" boosts mandatory
    // terms; any tool missing a required term is excluded before scoring.
    // モード 2: キーワード検索。"+" を前置した語は必須語として扱い、必須語を名前に
    // 含まないツールはスコア計算の前に除外する。
    const terms = tokenize(query);
    const requiredTerms = terms
      .filter((t) => t.startsWith('+'))
      .map((t) => t.slice(1))
      .filter((t) => t.length > 0);
    const searchTerms = terms
      .map((t) => (t.startsWith('+') ? t.slice(1) : t))
      .filter((t) => t.length > 0);

    if (searchTerms.length === 0) {
      return {
        llmContent:
          'Error: no search terms extracted from query. Use `select:ToolName` or include keywords.',
        returnDisplay: 'No search terms',
        error: { message: 'No search terms' },
      };
    }

    if (
      !codeMode &&
      !isDeferredToolBridgeAvailable(this.config.getToolRegistry())
    ) {
      const message =
        'The deferred-tool bridge is unavailable in this session, so hidden tool schemas cannot be reviewed or invoked.';
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: 'Deferred-tool bridge unavailable',
        error: { message },
      };
    }

    // 【補足】候補を集め、必須語チェック → スコア計算 → スコア降順（同点は名前順）で並べ、
    // 上位 maxResults 件の名前を returnSchemas() に渡す。
    const candidates = this.collectCandidates(bindings);
    const scored: ScoredTool[] = [];
    for (const tool of candidates) {
      if (!candidateMatchesRequired(tool, requiredTerms)) continue;
      const score = scoreTool(tool, searchTerms);
      if (score > 0) scored.push({ tool, score });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.tool.name.localeCompare(b.tool.name);
    });

    const matches = scored.slice(0, maxResults).map((s) => s.tool.name);
    if (matches.length === 0) {
      return {
        llmContent: `No tools found matching '${escapeJsonTagCharacters(query)}'. Try broader keywords or use \`select:ToolName\`.`,
        returnDisplay: `No matches for '${query}'`,
      };
    }
    return this.returnSchemas(matches, [], bindings);
  }

  /**
   * Candidates for keyword search: only deferred tools that are currently
   * hidden. Eager core, preloaded, and explicitly visible tools
   * are in the model's tool-declaration list already, so surfacing them here
   * would be noise.
   *
   * `select:<name>` mode is unrestricted — the model may legitimately
   * want to re-inspect the schema of a visible tool — and handles its
   * own lookup via {@link returnSchemas}.
   *
   * 日本語
   * キーワード検索の候補: 現在隠れている遅延ツールだけ。最初から読み込まれるコアツール、
   * 事前読み込み（preload）されたツール、明示的に表示されているツールは、すでにモデルの
   * ツール宣言リストにあるので、ここで表に出してもノイズになるだけ。
   *
   * `select:<name>` モードには制限がなく — モデルが表示中のツールのスキーマを改めて確認したい
   * 正当な場合がある — 自分自身の検索を {@link returnSchemas} で行う。
   */
  private collectCandidates(
    bindings?: ReadonlyMap<string, CodeModeToolBinding>,
  ): AnyDeclarativeTool[] {
    const registry = this.config.getToolRegistry();
    // Mirror the invocation side (resolveDeferredToolCall): a subagent or
    // teammate must not even be SHOWN the schema of a tool the exclusion set
    // forbids it to invoke. Without this filter `select:`/keyword search
    // advertises the full schema of control-plane tools (team_delete,
    // workflow, send_message, ...) into exactly the context the set exists to
    // keep clean, and the follow-up tool_call is denied anyway — a wasted
    // round plus a schema leak (round-5 review, R5-1). The predicate is
    // context-gated: it returns false for the leader, whose re-inspection of
    // visible/hidden tools stays unrestricted.
    //
    // 日本語
    // 呼び出し側（resolveDeferredToolCall）と揃える: サブエージェントやチームメンバーには、
    // 除外集合が呼び出しを禁じているツールのスキーマを「見せる」ことすらしてはならない。この
    // フィルターが無いと、`select:` やキーワード検索が制御系ツール（team_delete、workflow、
    // send_message など）の完全なスキーマを、まさにその集合がきれいに保とうとしている
    // コンテキストに流し込み、しかも続く tool_call はどのみち拒否される — 1 往復の無駄と
    // スキーマ漏洩（round-5 レビュー、R5-1）。この判定はコンテキスト依存で、リーダー
    // （最上位のエージェント）では false を返すので、リーダーによる表示中／隠れたツールの
    // 再確認は制限されない。
    const maxSubagentDepth = this.config.getMaxSubagentDepth();
    return registry.getAllTools().filter(
      (t) =>
        registry.isDeferredAndHidden(t.name) &&
        registry.isToolDeclared(t.name) &&
        (!bindings || bindings.has(t.name)) &&
        // Context-gated: the leader's discovery stays unrestricted (the
        // predicate itself is ungated so prepareTools can fail closed).
        // コンテキスト依存: リーダーの発見は制限されないままにする（判定関数自体は
        // コンテキストに依存しないので、prepareTools は安全側に倒せる）。
        !(
          isSubagentLikeExecutionContext() &&
          isToolExcludedForCurrentContext(t.name, maxSubagentDepth)
        ) &&
        // Media-policy tools without modelAccess.enabled must never be
        // surfaced to the model — not even via keyword discovery.
        // modelAccess.enabled でないメディアポリシー系ツールは、キーワード発見経由であっても
        // 決してモデルに見せてはならない。
        !isMediaPolicyToolHiddenFromModel(this.config, t),
    );
  }

  // 【補足】指定された名前のツールについてスキーマを集め、モデル向けの結果テキストを組み立てる。
  // 各名前は次のいずれかに振り分けられる:
  // - reviewed: スキーマを返す（確認済みとして記録）
  // - missing: 見つからない／宣言されていない／ensureTool に失敗
  // - ambiguous: 大文字小文字違いで複数候補
  // - blocked: サブエージェント等のポリシーやメディアポリシーで利用不可
  // - bridgeUnavailable: 隠れたツールだが橋渡しが不完全
  // truncated は max_results を超えて切り捨てた名前（execute から渡される）。
  private async returnSchemas(
    names: string[],
    truncated: string[] = [],
    bindings?: ReadonlyMap<string, CodeModeToolBinding>,
  ): Promise<ToolResult> {
    if (names.length === 0) {
      return {
        llmContent: 'Error: no tool names provided.',
        returnDisplay: 'No tool names',
        error: { message: 'No tool names' },
      };
    }

    const registry = this.config.getToolRegistry();
    const reviewed: AnyDeclarativeTool[] = [];
    const missing: string[] = [];
    const blocked: string[] = [];
    const bridgeUnavailable: string[] = [];
    const bridgeAvailable =
      !!bindings || isDeferredToolBridgeAvailable(registry);

    // Resolve across all known names (instance names + factory names) with
    // the rule tool_call applies, so the schema reviewed here is the tool
    // that call invokes. Preserve the user-supplied casing in the error list
    // so the response matches what the model asked for. In Code Mode the
    // binding names are the only resolvable names, which is what keeps lookup
    // inside the current agent's allowed tools.
    //
    // 日本語
    // 既知のすべての名前（インスタンス名 + ファクトリー名）を対象に、tool_call が適用するのと
    // 同じ規則で解決する。そうすればここで確認したスキーマが、その呼び出しで実行されるツールになる。
    // エラー一覧ではユーザーが指定した大文字小文字を保ち、応答がモデルの要求と一致するようにする。
    // Code Mode では binding 名だけが解決可能な名前であり、それによって検索が現在のエージェントの
    // 許可されたツールの範囲内に収まる。
    const knownNames = bindings
      ? [...bindings.keys()]
      : registry.getAllToolNames();
    const ambiguous: Array<{ requested: string; candidates: string[] }> = [];

    for (const requested of names) {
      // Canonicalize the legacy alias first, exactly as tool_call does, so the
      // two halves answer identically for `replace`/`task`/`search_file_content`:
      // without it `select:replace` reports "Not found" while `tool_call{replace}`
      // resolves and invokes `edit`, and the invocation then takes the
      // never-reviewed pass-through. `resolveBuiltinToolName` is deliberately not
      // used: it also maps display names, which tool_call does not, so discovery
      // would become broader than invocation instead of identical.
      //
      // 日本語
      // tool_call と全く同じように、まず旧名の別名を正式名にする。そうすれば
      // `replace`/`task`/`search_file_content` について両方の片割れが同じ答えを返す:
      // これが無いと `select:replace` は「Not found」と報告するのに `tool_call{replace}` は
      // `edit` に解決して実行し、その呼び出しは一度も確認されていない素通り経路を通ってしまう。
      // `resolveBuiltinToolName` は意図的に使わない: それは表示名も対応付けるが tool_call は
      // そうしないので、発見が呼び出しと同一ではなく、より広くなってしまう。
      const canonical = resolveRegisteredToolName(
        canonicalToolName(requested),
        knownNames,
      );
      if (Array.isArray(canonical)) {
        ambiguous.push({ requested, candidates: canonical });
        continue;
      }
      if (!canonical) {
        missing.push(requested);
        continue;
      }
      if (!registry.isToolDeclared(canonical)) {
        const tool = registry.getTool(canonical);
        if (tool && isMediaPolicyToolHiddenFromModel(this.config, tool)) {
          blocked.push(canonical);
        } else {
          missing.push(requested);
        }
        continue;
      }
      if (
        isPlanLifecycleToolUnavailableInSubagent(canonical) ||
        isLeaderOnlyToolUnavailableInSubagent(canonical) ||
        // Same mirror as collectCandidates: `select:` must not hand a
        // subagent/teammate the schema of an exclusion-set tool. Order
        // matters — plan-lifecycle/leader-only keep their specific messages.
        // Context-gated here (the predicate itself is ungated so
        // prepareTools can fail closed); the plan/leader-only checks above
        // gate internally.
        //
        // 日本語
        // collectCandidates と同じ揃え方: `select:` でも、サブエージェント／チームメンバーに
        // 除外集合のツールのスキーマを渡してはならない。順序が重要 — plan ライフサイクル系／
        // リーダー専用のツールはそれぞれ専用のメッセージを保つ。ここではコンテキスト依存で判定する
        // （判定関数自体はコンテキストに依存しないので prepareTools は安全側に倒せる）。上の
        // plan／リーダー専用のチェックは内部でコンテキストを判定している。
        (isSubagentLikeExecutionContext() &&
          isToolExcludedForCurrentContext(
            canonical,
            this.config.getMaxSubagentDepth(),
          ))
      ) {
        blocked.push(canonical);
        continue;
      }
      // Treat ensureTool throws the same as a null return: log the factory
      // failure, report this entry as missing, and keep reviewing the rest of
      // the batch.
      // ensureTool の例外は null が返った場合と同じに扱う: ファクトリーの失敗をログに出し、
      // この項目を missing として報告し、残りの項目の確認を続ける。
      // 【補足】ensureTool は遅延構築（lazy）のツールをここで初めて生成する（tool-registry.ts）。
      let tool: AnyDeclarativeTool | undefined;
      try {
        tool = await registry.ensureTool(canonical);
      } catch (err) {
        // Surface to stderr in production: debugLogger.warn is a no-op
        // unless DEBUG is set, so without a stderr write, factory
        // failures (network, missing module, etc.) would be invisible
        // to operators running headless and the agent would just see
        // a "missing" entry with no diagnosis. Use process.stderr.write
        // directly; the package-level eslint config bans console.* in
        // core src and there's no shared logger that surfaces in prod.
        //
        // 日本語
        // 本番環境では stderr に出す: debugLogger.warn は DEBUG が設定されていない限り何もしないので、
        // stderr に書かなければ、ファクトリーの失敗（ネットワーク、モジュール欠落など）が
        // ヘッドレスで動かす運用者に見えず、エージェントは診断情報なしの「missing」項目を見るだけに
        // なる。process.stderr.write を直接使う。パッケージレベルの eslint 設定が core の src で
        // console.* を禁止しており、本番で表に出る共有ロガーも無いため。
        debugLogger.warn(`ensureTool failed for ${canonical}:`, err);
        process.stderr.write(
          `[ToolSearch] ensureTool failed for "${canonical}": ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
      }
      if (!tool) {
        missing.push(requested);
        continue;
      }
      // Hidden media-policy tools cannot be reviewed by exact-name lookup
      // either: modelAccess.enabled is the only switch that exposes them.
      // 隠れたメディアポリシー系ツールは、正確な名前による検索でも確認できない:
      // それらを公開する唯一のスイッチは modelAccess.enabled。
      if (isMediaPolicyToolHiddenFromModel(this.config, tool)) {
        blocked.push(canonical);
        continue;
      }
      // A visible tool remains safe to re-inspect and can be called directly.
      // Hidden deferred tools require both discovery and invocation halves of
      // the bridge; withholding their schemas keeps discovery consistent with
      // the reminder/preload/invocation gates when tool_call is disabled.
      // 表示中のツールは再確認しても安全で、直接呼び出せる。隠れた遅延ツールには、
      // 橋渡しの発見側と呼び出し側の両方が必要。tool_call が無効なときにそのスキーマを返さない
      // ことで、発見をリマインダー／事前読み込み／呼び出しの各ゲートと整合させる。
      if (registry.isDeferredAndHidden(tool.name) && !bridgeAvailable) {
        bridgeUnavailable.push(tool.name);
        continue;
      }
      reviewed.push(tool);
    }

    // Record every tool this returned, not only the currently hidden ones: a
    // tool revealed here can be hidden again later (session restore, preload
    // budget), and gating the record on the reveal state at review time made
    // tool_call's comparison depend on state the model neither controls nor
    // observes (#11321).
    //
    // 日本語
    // 現在隠れているものだけでなく、ここで返したすべてのツールを記録する: ここで表に出した
    // ツールが後で再び隠されることがあり（セッション復元、事前読み込みの予算）、確認時点の
    // 表示状態で記録を条件付けると、tool_call の比較がモデルの制御も観測もできない状態に
    // 依存してしまっていた（#11321）。
    for (const tool of reviewed) {
      registry.recordReviewedDeclaration(tool);
    }

    // Escape tag boundary characters in the JSON-stringified schema so any
    // `</function>`
    // (or `</functions>`) substring inside a tool's description / enum
    // / examples can't prematurely close the pseudo-XML wrapper. The
    // JSON unicode escapes decode back to their original characters when the
    // model interprets the JSON, but as raw text inside the wrapper they are
    // no longer tag delimiters.
    //
    // 日本語
    // JSON 文字列化したスキーマ内のタグ境界文字をエスケープし、ツールの説明・enum・例の中に
    // `</function>`（や `</functions>`）という部分文字列があっても、疑似 XML のラッパーを早まって
    // 閉じられないようにする。JSON の unicode エスケープは、モデルが JSON として解釈すると
    // 元の文字に戻るが、ラッパー内の生テキストとしてはもはやタグの区切りではない。
    // 【補足】MCP ツールなら serverName を、Code Mode なら jsName とシグネチャを宣言に足す。
    const schemaBlocks = reviewed.map((tool) => {
      const binding = bindings?.get(tool.name);
      const declaration = {
        ...tool.schema,
        ...(tool instanceof DiscoveredMCPTool
          ? { serverName: tool.serverName }
          : {}),
        ...(binding
          ? {
              jsName: binding.jsName,
              signature: describeCodeModeBinding(binding),
            }
          : {}),
      };
      return `<function>${escapeJsonTagCharacters(JSON.stringify(declaration))}</function>`;
    });
    let llmContent = '';
    if (schemaBlocks.length > 0) {
      llmContent += `<functions>\n${schemaBlocks.join('\n')}\n</functions>`;
      if (bindings) {
        llmContent +=
          '\n\nCall these tools through exec using tools.<jsName>(args) and the required parameters above.';
      }
    }
    if (missing.length > 0) {
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Not found: ${escapeJsonTagCharacters(missing.join(', '))}`;
      if (bindings) {
        llmContent +=
          '\nselect: requires the registered name, including mcp__<server>__<tool> for MCP tools. Search with keywords without select: to discover the full name and schema, then use the returned jsName in exec.';
      }
    }
    if (ambiguous.length > 0) {
      const header = llmContent ? '\n\n' : '';
      // Mirror the twin refusal on the invocation half (tool-call.ts): quote
      // the rejected spelling so the response still echoes what the model
      // asked for, but keep the actionable slot holding names that actually
      // resolve. Presenting the rejected spelling AS "the exact name" invited a
      // byte-identical re-issue of the same select:, which loop detection
      // counts as a duplicate call and can end the turn as a loop.
      //
      // 日本語
      // 呼び出し側（tool-call.ts）の対になる拒否と揃える: 拒否した綴りは引用して、応答が
      // モデルの要求をそのまま反映するようにしつつ、対処方法の部分には実際に解決できる名前を置く。
      // 拒否した綴りを「正確な名前」として示すと、同じ select: をバイト単位で同一のまま再発行する
      // よう誘導してしまい、それをループ検出が重複呼び出しと数えてターンをループとして
      // 終わらせることがある。
      const entries = ambiguous.map(
        ({ requested, candidates }) =>
          `"${escapeJsonTagCharacters(requested)}" matches more than one registered tool by case. Re-run tool_search with one exact name, e.g. ${candidates
            .map((name) => `select:${name}`)
            .join(' or ')}.`,
      );
      llmContent += `${header}Ambiguous — ${entries.join('\n')}`;
    }
    let blockedErrorMessage: string | undefined;
    if (blocked.length > 0) {
      const blockedMessages = blocked.map((name) => {
        if (isLeaderOnlyToolUnavailableInSubagent(name)) {
          return getLeaderOnlyToolUnavailableMessage(name);
        }
        if (isPlanLifecycleToolUnavailableInSubagent(name)) {
          return getSubagentPlanToolUnavailableMessage(name);
        }
        const tool = registry.getTool(name);
        if (tool && isMediaPolicyToolHiddenFromModel(this.config, tool)) {
          return `Tool "${name}" is a media policy tool and is not available to the model.`;
        }
        return getExcludedToolUnavailableMessage(name);
      });
      blockedErrorMessage = blockedMessages.join('\n');
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Unavailable: ${blockedErrorMessage}`;
    }
    let bridgeUnavailableErrorMessage: string | undefined;
    if (bridgeUnavailable.length > 0) {
      bridgeUnavailableErrorMessage = `The deferred-tool bridge is incomplete in this session; hidden schemas were not returned for: ${bridgeUnavailable.join(', ')}`;
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Unavailable: ${bridgeUnavailableErrorMessage}`;
    }
    if (truncated.length > 0) {
      // Surface the dropped names so the model knows it must re-issue
      // another ToolSearch for them — without this, the model would
      // assume every requested name was reviewed and later receive an
      // "unknown tool" API error.
      // 落とした名前を示し、モデルがそれらのためにもう一度 ToolSearch を発行しなければならないと
      // 分かるようにする — これが無いと、モデルは要求した名前がすべて確認済みだと思い込み、
      // 後で「unknown tool」の API エラーを受け取ることになる。
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Truncated by max_results — request these in a follow-up call: ${escapeJsonTagCharacters(truncated.join(', '))}`;
    }

    const displayParts: string[] = [];
    if (reviewed.length > 0)
      displayParts.push(`Reviewed ${reviewed.length} tool(s)`);
    if (missing.length > 0) displayParts.push(`${missing.length} missing`);
    if (ambiguous.length > 0)
      displayParts.push(`${ambiguous.length} ambiguous`);
    if (blocked.length > 0) displayParts.push(`${blocked.length} unavailable`);
    if (bridgeUnavailable.length > 0)
      displayParts.push(`${bridgeUnavailable.length} bridge unavailable`);
    if (truncated.length > 0)
      displayParts.push(`${truncated.length} truncated`);
    const returnDisplay = displayParts.join(', ') || 'No tools reviewed';

    // 【補足】1 件もスキーマを返せず、かつ blocked／bridgeUnavailable がある場合だけ
    // error を付けて失敗扱いにする（missing だけならエラーにはしない）。
    const result: ToolResult = { llmContent, returnDisplay };
    if (reviewed.length === 0) {
      const errorMessage = [blockedErrorMessage, bridgeUnavailableErrorMessage]
        .filter((message): message is string => message !== undefined)
        .join('\n');
      if (errorMessage) result.error = { message: errorMessage };
    }
    return result;
  }
}

// 【補足】`tool_search` ツール本体の宣言。config.ts でツールレジストリに登録される。
export class ToolSearchTool extends BaseDeclarativeTool<
  ToolSearchParams,
  ToolResult
> {
  static readonly Name = ToolNames.TOOL_SEARCH;

  override get maxOutputChars(): number {
    // The bridge requires complete schema blocks; max_results bounds their count.
    // 橋渡しには完全なスキーマブロックが必要なので（出力を切り詰めない）、件数は max_results で抑える。
    return Number.POSITIVE_INFINITY;
  }

  constructor(private readonly config: Config) {
    super(
      ToolSearchTool.Name,
      ToolDisplayNames.TOOL_SEARCH,
      config.getToolMode?.() === ToolMode.CodeModeOnly
        ? codeModeSearchDescription
        : toolSearchDescription,
      Kind.Other,
      {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Query to find deferred tools. Use "select:<tool_name>" for direct selection, or keywords to search.',
            // Reject empty queries at validation time so the model
            // doesn't waste a tool call to discover the runtime error
            // (`Error: query is empty`). The runtime guard stays as a
            // safety net for whitespace-only inputs that pass minLength.
            // 空のクエリは検証時に拒否し、モデルが実行時エラー（`Error: query is empty`）を
            // 知るためだけにツール呼び出しを無駄にしないようにする。実行時のガードは、
            // minLength を通過してしまう空白だけの入力に対する安全網として残す。
            minLength: 1,
          },
          max_results: {
            type: 'integer',
            description: 'Maximum number of results to return (default: 5)',
            minimum: 1,
            maximum: HARD_MAX_RESULTS,
            default: DEFAULT_MAX_RESULTS,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      false, // shouldDefer — this tool itself must always be visible （このツール自体は常に表示されていなければならない）
      true, // alwaysLoad — core discovery tool, never hidden （中核の発見用ツールなので決して隠さない）
      'tool search discover find schema',
    );
  }

  protected createInvocation(
    params: ToolSearchParams,
  ): ToolInvocation<ToolSearchParams, ToolResult> {
    return new ToolSearchInvocation(this.config, params);
  }
}

// ---------- pure helpers (exported for tests) ----------
// ---------- 純粋なヘルパー関数（テスト用に export している） ----------

// 【補足】クエリを小文字化して空白で分割し、各語を正規化する（短すぎる語やストップワードは除外）。

export function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/g)
    .map(normalizeSearchTerm)
    .filter((t): t is string => t !== null);
}

// 【補足】1 語を正規化する。先頭の '+'（必須語の印）は保ったまま、前後の記号を取り除く。
// 正規表現の `\p{L}`（文字）`\p{N}`（数字）は Unicode プロパティで、`u` フラグが必要。
// 2 文字未満の語とストップワードは null（除外）を返す。
function normalizeSearchTerm(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const required = trimmed.startsWith('+');
  const body = required ? trimmed.slice(1) : trimmed;
  const normalized = body.replace(
    /^[^\p{L}\p{N}_.+#-]+|[^\p{L}\p{N}_.+#-]+$/gu,
    '',
  );
  if (normalized.length < 2 || TOOL_SEARCH_STOP_WORDS.has(normalized)) {
    return null;
  }
  return required ? `+${normalized}` : normalized;
}

// 【補足】n を整数に切り捨てて [lo, hi] に収める。NaN や Infinity なら lo を返す。
function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

/**
 * Strip a single layer of surrounding `"…"` or `'…'` if present.
 * Used to normalize `select:"foo"` → `foo` so models that paste tool
 * names back as JSON-quoted literals (the form they appear in the
 * deferred-tools startup reminder) resolve correctly.
 * Mismatched / unbalanced quotes are returned unchanged.
 *
 * 日本語
 * 前後を囲む `"…"` または `'…'` があれば 1 層だけ取り除く。
 * `select:"foo"` → `foo` と正規化し、ツール名を JSON の引用符付きリテラル（起動時の
 * 遅延ツール一覧のリマインダーに現れる形）のまま貼り付けてくるモデルでも正しく解決されるようにする。
 * 引用符が対応していない／釣り合っていないものはそのまま返す。
 */
function stripMatchingQuotes(s: string): string {
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return s.slice(1, -1);
  }
  return s;
}

// 【補足】必須語（"+" 付き）がすべてツール名に含まれるか（同義語展開も考慮）を判定する。
function candidateMatchesRequired(
  tool: AnyDeclarativeTool,
  requiredTerms: string[],
): boolean {
  if (requiredTerms.length === 0) return true;
  const nameLower = tool.name.toLowerCase();
  return requiredTerms.every((t) =>
    getSearchTermVariants(t).some((variant) => nameLower.includes(variant)),
  );
}

/**
 * Score a tool against the search terms. Returns 0 if no signal matched; the
 * caller filters by `> 0`.
 *
 * 日本語
 * 検索語に対してツールのスコアを計算する。何の手がかりにも一致しなければ 0 を返し、
 * 呼び出し側は `> 0` で絞り込む。
 *
 * 【補足】語ごとの加点（同義語展開した各バリアントで判定）:
 * - 名前が完全一致、または `_語` / `.語` で終わる: 組み込み 10 点 / MCP 12 点
 * - 名前に部分一致: 組み込み 5 点 / MCP 6 点（名前の点は上記の最大値のみ）
 * - searchHint の単語に一致: +4 点、説明文に部分一致: +2 点
 * - 削除・停止系の同義語が名前かヒントに一致: +6 点
 */
export function scoreTool(tool: AnyDeclarativeTool, terms: string[]): number {
  const isMcp = tool instanceof DiscoveredMCPTool;
  const nameLower = tool.name.toLowerCase();
  const descLower = (tool.description ?? '').toLowerCase();
  const hintLower = (tool.searchHint ?? '').toLowerCase();
  const hintParts = hintLower ? hintLower.split(/\s+/g).filter(Boolean) : [];

  let total = 0;
  for (const term of terms) {
    if (term.length === 0) continue;
    const variants = getSearchTermVariants(term);
    let nameScore = 0;
    for (const variant of variants) {
      if (
        nameLower === variant ||
        nameLower.endsWith('_' + variant) ||
        nameLower.endsWith('.' + variant)
      ) {
        nameScore = Math.max(
          nameScore,
          isMcp ? SCORE_NAME_EXACT_MCP : SCORE_NAME_EXACT_BUILTIN,
        );
      } else if (nameLower.includes(variant)) {
        nameScore = Math.max(
          nameScore,
          isMcp ? SCORE_NAME_SUBSTR_MCP : SCORE_NAME_SUBSTR_BUILTIN,
        );
      }
    }
    total += nameScore;
    // Hint matches are per-word, mirroring Claude's "word boundary" rule.
    // ヒントの一致は単語単位で判定する。Claude の「単語境界」ルールに倣っている。
    if (hintParts.some((p) => variants.includes(p))) {
      total += SCORE_HINT_BUILTIN;
    }
    if (variants.some((variant) => descLower.includes(variant))) {
      total += SCORE_DESC_BUILTIN;
    }
    if (
      ACTION_TERM_ALIASES.has(term) &&
      variants
        .filter((variant) => variant !== term)
        .some(
          (variant) =>
            nameLower.includes(variant) || hintParts.some((p) => p === variant),
        )
    ) {
      total += SCORE_ACTION_ALIAS_BUILTIN;
    }
  }
  return total;
}

// 【補足】語の同義語バリアント一覧を返す（ACTION_TERM_ALIASES に無ければ語そのものだけ）。
function getSearchTermVariants(term: string): string[] {
  return ACTION_TERM_ALIASES.get(term) ?? [term];
}
