/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookRegistry, HookRegistryEntry } from './hookRegistry.js';
import {
  getHookKey,
  type HookConfig,
  type HookExecutionPlan,
  type HookEventName,
} from './types.js';
import { runLogger } from '../utils/runLogger.js';
import { getToolAliases, resolveToolName } from '../tools/tool-names.js';
import { parseBashCommandDetails } from '../utils/shell-utils.js';
import {
  parsePermissionRule,
  matchWildcardPattern,
} from '../tools/shell-permissions/shellRuleMatching.js';

// 【補足】このファイルの役割:
// - あるフックイベント（PreToolUse など）が発生したとき、「登録済みフックのうちどれを・どう実行するか」
//   という実行計画（HookExecutionPlan）を作る。実行そのものは hookRunner.ts、
//   計画の作成依頼は hookEventHandler.ts の各 fireXxxEvent() から来る。
// - 絞り込みは 2 段階:
//   1. エントリ単位の matcher（例: "Bash"、"Edit|Write"、"manual|auto"）でツール名やトリガーと照合
//   2. 個々のフック設定の `if` 条件（例: "Bash(git push*)"）でツール名＋引数パターンと照合
// - その後、重複を除き、同期実行するフックと非同期（バックグラウンド）実行するフックに振り分ける。

/**
 * Parsed representation of an `if` condition string.
 * Format: "ToolName(arg_pattern)" or just "ToolName".
 *
 * 日本語
 * `if` 条件文字列を解析した結果。形式は "ToolName(arg_pattern)" または "ToolName" のみ。
 */
interface IfCondition {
  toolName: string;
  argPattern?: string;
}

/**
 * Hook planner that selects matching hooks and creates execution plans
 *
 * 日本語
 * 条件に合うフックを選び、実行計画を作るプランナー。
 */
export class HookPlanner {
  private readonly hookRegistry: HookRegistry;

  constructor(hookRegistry: HookRegistry) {
    this.hookRegistry = hookRegistry;
  }

  /**
   * Create execution plan for a hook event.
   * @param canConsumeRewake When true, asyncRewake hooks can run in background
   *   (a persistent consumer exists to process rewake notifications).
   *   False only for one-shot headless mode where no next turn exists.
   *
   * 日本語
   * フックイベントの実行計画を作る。
   * - canConsumeRewake: true のとき、asyncRewake フックをバックグラウンドで実行できる
   *   （rewake 通知を処理する常駐の消費者が存在する）。次のターンが存在しない
   *   単発のヘッドレスモードでのみ false になる。
   *
   * 【補足】asyncRewake フックとは、バックグラウンドで実行し、終わったらエージェントを
   * 「再起動（rewake）」させて結果を伝えるコマンドフック。次のターンが無い環境では
   * 結果を受け取る相手がいないため、同期実行に格下げする。
   *
   * 【補足】処理手順:
   *   1. レジストリから通常のフック＋セッションフック（サブエージェント用/インラインスキル用）を集める。
   *   2. matcher で絞り込む（matchesContext）。
   *   3. 同一フックを重複除去する（deduplicateHooks）。
   *   4. `if` 条件で絞り込む（matchesHookConfigIf）。
   *   5. 同期/非同期に振り分ける。
   *   6. 同期フックに 1 つでも sequential=true があれば全同期フックを順次実行、なければ並列実行とする。
   *   どの段階でも 0 件になれば null（＝実行するフックなし）を返す。
   */
  createExecutionPlan(
    eventName: HookEventName,
    context?: HookEventContext,
    canConsumeRewake: boolean = true,
  ): HookExecutionPlan | null {
    const hookEntries = this.hookRegistry.getHooksForEvent(eventName);

    // Merge session hooks: for subagents use their agentId; for the main agent
    // (no agentId) include inline skill hooks registered under "skill:<name>".
    // Subagents do NOT inherit inline skill hooks (matching upstream semantics).
    // セッションフックをマージする。サブエージェントならその agentId で登録されたものを、
    // メインエージェント（agentId なし）なら "skill:<name>" で登録されたインラインスキルのフックを含める。
    // サブエージェントはインラインスキルのフックを継承しない（上流の仕様に合わせている）。
    const agentId = context?.agentId;
    const sessionEntries = agentId
      ? this.hookRegistry.getSessionHooksForEvent(agentId, eventName)
      : this.hookRegistry.getInlineSkillSessionHooksForEvent(eventName);

    const allEntries =
      sessionEntries.length > 0
        ? [...hookEntries, ...sessionEntries]
        : hookEntries;

    if (allEntries.length === 0) {
      return null;
    }

    // Filter hooks by matcher (entry-level)
    // matcher（エントリ単位）でフックを絞り込む
    const matchingEntries = allEntries.filter((entry) =>
      this.matchesContext(entry, context),
    );

    if (matchingEntries.length === 0) {
      return null;
    }

    // Deduplicate identical hooks
    // 同一のフックを重複除去する（例: ユーザー設定とプロジェクト設定に同じコマンドがある場合）
    const deduplicatedEntries = this.deduplicateHooks(matchingEntries);

    // Second-level filter: per-hook-config `if` condition
    // 2 段目のフィルタ: 個々のフック設定の `if` 条件
    const ifFilteredEntries = deduplicatedEntries.filter((entry) =>
      this.matchesHookConfigIf(entry.config, context),
    );

    if (ifFilteredEntries.length === 0) {
      return null;
    }

    // Split into sync and async hooks (single pass).
    // asyncRewake hooks downgrade to sync when !canConsumeRewake (no persistent consumer).
    // 同期フックと非同期フックに振り分ける（1 回のループで）。
    // canConsumeRewake が false（常駐の消費者がいない）の場合、asyncRewake フックは同期実行に格下げする。
    // 【補足】`!!x` は値を boolean に変換するイディオム（undefined → false）。
    const syncEntries: HookRegistryEntry[] = [];
    const asyncEntries: HookRegistryEntry[] = [];
    for (const entry of ifFilteredEntries) {
      const isRewake =
        entry.config.type === 'command' && !!entry.config.asyncRewake;
      const isAsync =
        isRewake
          ? canConsumeRewake // rewake → async only when a consumer exists （rewake は消費者がいる場合だけ非同期）
          : !!entry.async; // non-rewake → respect definition-level async （rewake 以外は定義側の async 指定に従う）
      if (isAsync) {
        asyncEntries.push(entry);
      } else {
        syncEntries.push(entry);
      }
    }

    // Extract hook configs
    // フック設定（HookConfig）だけを取り出す
    const hookConfigs = syncEntries.map((entry) => entry.config);
    const asyncHookConfigs = asyncEntries.map((entry) => entry.config);

    if (hookConfigs.length === 0 && asyncHookConfigs.length === 0) {
      return null;
    }

    // Determine execution strategy - if ANY sync hook definition has sequential=true, run all sequentially
    // 実行戦略を決める。同期フック定義のどれか 1 つでも sequential=true なら、すべてを順次実行する。
    // 【補足】matchQuery は添付の hookName（"PreToolUse:Bash" など）に使われる（hookAttachmentHelpers.ts）。
    // `||` は左辺が falsy（空文字含む）なら右辺を使う点で `??` と異なる。
    const sequential = syncEntries.some((entry) => entry.sequential === true);

    const plan: HookExecutionPlan = {
      eventName,
      hookConfigs,
      sequential,
      asyncHookConfigs,
      matchQuery: context?.toolName || context?.trigger,
    };

    runLogger.debug(
      `Created execution plan for ${eventName}: ${hookConfigs.length} sync hook(s) ${sequential ? 'sequentially' : 'in parallel'}` +
        (asyncHookConfigs.length > 0
          ? `, ${asyncHookConfigs.length} async hook(s)`
          : ''),
    );

    return plan;
  }

  /**
   * Check if a hook entry matches the given context (entry-level `matcher`)
   *
   * 日本語
   * フックエントリが与えられたコンテキストに合致するかを調べる（エントリ単位の `matcher`）。
   */
  private matchesContext(
    entry: HookRegistryEntry,
    context?: HookEventContext,
  ): boolean {
    if (!entry.matcher || !context) {
      return true; // No matcher means match all （matcher なしは全件に合致）
    }

    const matcher = entry.matcher.trim();

    if (matcher === '' || matcher === '*') {
      return true; // Empty string or wildcard matches all （空文字または * は全件に合致）
    }

    // For tool events, match against tool name
    // ツール系イベントではツール名と照合する
    if (context.toolName) {
      return this.matchesToolName(matcher, context.toolName);
    }

    // For other events, match against trigger/source
    // それ以外のイベントではトリガー／ソース（例: SessionStart の "startup"、PreCompact の "manual"）と照合する
    if (context.trigger) {
      return this.matchesTrigger(matcher, context.trigger);
    }

    return true;
  }

  /**
   * Check if a hook config's `if` condition matches the current context.
   * Format: "ToolName(arg_pattern)" or "ToolName".
   * Hooks without an `if` field always match.
   *
   * 日本語
   * フック設定の `if` 条件が現在のコンテキストに合致するかを調べる。
   * 形式は "ToolName(arg_pattern)" または "ToolName"。`if` フィールドが無いフックは常に合致する。
   */
  private matchesHookConfigIf(
    config: HookConfig,
    context?: HookEventContext,
  ): boolean {
    // Only command, http, prompt, agent configs can have `if`
    // `if` を持てるのは command / http / prompt / agent 型の設定だけ
    // 【補足】`'if' in config` は HookConfig ユニオンのうち if プロパティを持つ型に絞り込む型ガードとしても働く。
    if (!('if' in config) || !config.if || !context) {
      return true;
    }

    const condition = this.parseIfCondition(config.if);
    return this.matchesIfCondition(condition, context);
  }

  /**
   * Parse an `if` condition string.
   * Examples:
   *   "Bash"            → { toolName: "Bash" }
   *   "Bash(git *)"     → { toolName: "Bash", argPattern: "git *" }
   *   "Edit(*.ts)"      → { toolName: "Edit", argPattern: "*.ts" }
   *
   * 日本語
   * `if` 条件文字列を解析する（例は上記の通り）。最初の "(" より前をツール名、
   * それ以降（末尾の ")" を除く）を引数パターンとする。
   */
  private parseIfCondition(ifString: string): IfCondition {
    const parenIdx = ifString.indexOf('(');
    if (parenIdx === -1) {
      return { toolName: ifString.trim() };
    }

    const toolName = ifString.slice(0, parenIdx).trim();
    let argPattern = ifString.slice(parenIdx + 1).trim();

    // Remove trailing ')' if present
    // 末尾に ')' があれば取り除く
    if (argPattern.endsWith(')')) {
      argPattern = argPattern.slice(0, -1).trim();
    }

    return { toolName, argPattern: argPattern || undefined };
  }

  /**
   * Check if a parsed `if` condition matches the current event context.
   *
   * 日本語
   * 解析済みの `if` 条件が現在のイベントコンテキストに合致するかを調べる。
   */
  private matchesIfCondition(
    condition: IfCondition,
    context: HookEventContext,
  ): boolean {
    // Match tool name
    // ツール名を照合する
    if (context.toolName) {
      if (!this.matchesToolName(condition.toolName, context.toolName)) {
        return false;
      }
    } else {
      // If the condition specifies a tool name but context has none, no match
      // 条件はツール名を指定しているのにコンテキストにツール名が無い場合は不一致
      // 【補足】つまり `if` はツール系イベント以外では常に不一致となり、そのフックは実行されない。
      return false;
    }

    // Match argument pattern (if specified)
    // 引数パターンが指定されていれば照合する
    if (condition.argPattern && context.toolInput) {
      return this.matchesArgPattern(condition.argPattern, context.toolInput);
    }

    // If there's an arg pattern but no toolInput in context, skip the arg check
    // (match on tool name alone)
    // 引数パターンはあるがコンテキストに toolInput が無い場合は、引数チェックを省略する（ツール名だけで合致とする）
    return true;
  }

  /**
   * Match a glob-like argument pattern against tool input.
   * Extracts the primary argument value (e.g. `command` for Bash, `file_path`
   * for file tools) and tests it against the pattern using simple glob matching.
   *
   * 日本語
   * glob 風の引数パターンをツール入力と照合する。
   * 主となる引数の値（例: Bash なら `command`、ファイル系ツールなら `file_path`）を取り出し、
   * 単純な glob マッチでパターンと比較する。
   */
  private matchesArgPattern(
    pattern: string,
    toolInput: Record<string, unknown>,
  ): boolean {
    // Extract the primary argument value to match against
    // 照合対象となる主引数の値を取り出す
    const primaryValue = this.extractPrimaryArg(toolInput);
    if (!primaryValue) {
      return false;
    }

    // For shell commands, use tree-sitter parsing to handle variable assignments
    // and compound commands (e.g., "VAR=1 git push" or "ls && git push")
    // シェルコマンドの場合は tree-sitter による構文解析を使い、変数代入や複合コマンド
    // （例: "VAR=1 git push" や "ls && git push"）を扱えるようにする。
    // 【補足】例: if が "Bash(git push*)"、command が "ls && git push origin" のとき、
    // 解析結果の各コマンド ["ls", "git push origin"] のどれか 1 つでも合致すれば true。
    if ('command' in toolInput) {
      const parseResult = parseBashCommandDetails(primaryValue);
      if (parseResult && parseResult.details.length > 0) {
        return parseResult.details.some((detail) => {
          const argv = detail.args
            ? `${detail.name} ${detail.args.join(' ')}`
            : detail.name;
          return this.matchPermissionPattern(pattern, argv);
        });
      }
      // Fall through to raw match if parsing fails
      // 構文解析に失敗した場合は、下の生文字列での照合にフォールスルーする
    }

    return this.matchPermissionPattern(pattern, primaryValue);
  }

  /**
   * Extract the primary argument string from tool input for `if` matching.
   * Convention: `command` field for shell tools, `file_path` for
   * file tools, or the first string value.
   *
   * 日本語
   * `if` 照合のために、ツール入力から主引数の文字列を取り出す。
   * 慣例として、シェル系ツールは `command`、ファイル系ツールは `file_path`、それ以外は最初の文字列値を使う。
   * 【注意: 実装との差異】この JSDoc は extractPrimaryArg() の説明だが、間に PRIMARY_ARG_KEYS の
   * 定義が挟まっているため、実際には下の定数に付いた位置にある（動作には影響しない）。
   */
  /** Priority order of known primary argument fields for `if` matching （`if` 照合で使う既知の主引数フィールドの優先順） */
  private static readonly PRIMARY_ARG_KEYS = [
    'command',
    'file_path',
    'filePath',
    'path',
    'url',
    'query',
    'pattern',
  ];

  private extractPrimaryArg(toolInput: Record<string, unknown>): string | null {
    const knownKeys = HookPlanner.PRIMARY_ARG_KEYS;

    for (const key of knownKeys) {
      if (key in toolInput && typeof toolInput[key] === 'string') {
        return toolInput[key];
      }
    }

    // Fallback: first string value
    // フォールバック: 最初に見つかった文字列値
    for (const value of Object.values(toolInput)) {
      if (typeof value === 'string') {
        return value;
      }
    }

    return null;
  }

  // 【補足】権限ルールと同じ記法（tools/shell-permissions/shellRuleMatching.ts の parsePermissionRule）で
  // パターンを解釈して値と照合する。ルールの種類:
  // - prefix: "git:*" のような前方一致（値がプレフィックスそのもの、または "プレフィックス + 空白" で始まる）
  // - wildcard: "git push *" のような * を含むパターン
  // - exact: 完全一致。フックの `if` では追加で `?`（任意の 1 文字）も使える。
  private matchPermissionPattern(pattern: string, value: string): boolean {
    const rule = parsePermissionRule(pattern);
    switch (rule.type) {
      case 'prefix':
        return value === rule.prefix || value.startsWith(`${rule.prefix} `);
      case 'wildcard':
        return matchWildcardPattern(rule.pattern, value);
      case 'exact': {
        // Hook `if` conditions also support `?` as single-char wildcard.
        // フックの `if` 条件では `?` も 1 文字のワイルドカードとして使える。
        // 【補足】正規表現の特殊文字をエスケープしてから `?` を `.` に置き換え、全体一致の正規表現を作る。
        // フラグ 's'（dotAll）で `.` が改行にもマッチするようにしている。
        if (rule.command.includes('?')) {
          const escaped = rule.command.replace(/[.+^${}()|[\]\\*]/g, '\\$&');
          const regexStr = '^' + escaped.replace(/\?/g, '.') + '$';
          try {
            return new RegExp(regexStr, 's').test(value);
          } catch {
            return rule.command === value;
          }
        }
        // Un-escape `\*` and `\\` for exact matching.
        // 完全一致のために `\*` と `\\` のエスケープを元に戻す。
        const literal = rule.command
          .replace(/\\\*/g, '*')
          .replace(/\\\\/g, '\\');
        return literal === value;
      }
      default:
        return pattern === value;
    }
  }

  /**
   * Match tool name against matcher pattern
   *
   * 日本語
   * ツール名を matcher パターンと照合する。
   */
  private matchesToolName(matcher: string, toolName: string): boolean {
    try {
      // Attempt to treat the matcher as a regular expression.
      // Uses partial matching so patterns like "Edit|Write" can match
      // tool names like "EditTool" or "WriteTool".
      // matcher を正規表現として扱ってみる。部分一致を使うので、"Edit|Write" のようなパターンが
      // "EditTool" や "WriteTool" のようなツール名にもマッチする。
      // 【補足】部分一致なので "Bash" は "BashOutput" のような名前にもマッチしうる点に注意（完全一致にしたい場合は "^Bash$"）。
      const regex = new RegExp(matcher);
      // Test against all aliases of the tool name (CC compat)
      // ツール名のすべての別名（エイリアス）に対して試す（Claude Code 互換のため）。
      // 【補足】別名とは tools/tool-names.ts の TOOL_LEGACY_ALIASES に登録された旧名のこと。
      // 旧名で書かれた matcher でも、改名後のツールにマッチさせるために使う。
      const allNames = getToolAliases(toolName);
      return allNames.some((alias) => regex.test(alias));
    } catch {
      // If it's not a valid regex, resolve both sides to canonical names.
      // 正しい正規表現でなければ、両方を正規のツール名に解決して比較する。
      return resolveToolName(matcher) === resolveToolName(toolName);
    }
  }

  /**
   * Match trigger/source against matcher pattern.
   * Supports pipe-separated literals (e.g. "manual|auto"),
   * regex patterns (when the string contains regex metacharacters beyond |),
   * and plain exact matching as fallback.
   *
   * 日本語
   * トリガー／ソースを matcher パターンと照合する。
   * パイプ区切りのリテラル（例: "manual|auto"）、正規表現パターン（`|` 以外の正規表現メタ文字を
   * 含む場合）、フォールバックとしての単純な完全一致に対応する。
   * 【補足】ツール名の照合（部分一致の正規表現）と違い、こちらは基本的に完全一致で判定する。
   */
  private matchesTrigger(matcher: string, trigger: string): boolean {
    // Pipe-separated literal values (e.g. "manual|auto") — only when no
    // other regex metacharacters are present besides `|`.
    // パイプ区切りのリテラル値（例: "manual|auto"）。`|` 以外の正規表現メタ文字が無い場合だけ。
    if (matcher.includes('|')) {
      const hasRegexMeta = /[.*+?^${}()[\]\\]/.test(matcher);
      if (!hasRegexMeta) {
        const options = matcher.split('|').map((s) => s.trim());
        return options.includes(trigger);
      }
      // Has `|` plus other metacharacters — treat entire string as regex
      // `|` に加えて他のメタ文字もある場合は、文字列全体を正規表現として扱う（下の処理へ）
    }

    // Treat as regex if any metacharacters are present (including `|`)
    // （`|` を含め）メタ文字があれば正規表現として扱う。不正な正規表現なら完全一致にフォールバック。
    if (/[.*+?^${}()|[\]\\]/.test(matcher)) {
      try {
        return new RegExp(matcher).test(trigger);
      } catch {
        return matcher === trigger;
      }
    }

    // Plain exact match
    // 単純な完全一致
    return matcher === trigger;
  }

  /**
   * Deduplicate identical hook configurations
   *
   * 日本語
   * 同一のフック設定を重複除去する（最初に出現したものを残す）。
   */
  private deduplicateHooks(entries: HookRegistryEntry[]): HookRegistryEntry[] {
    const seen = new Set<string>();
    const deduplicated: HookRegistryEntry[] = [];

    for (const entry of entries) {
      // Namespace by pluginRoot so different plugins sharing the same
      // command template don't collapse (aligned with reference hookDedupKey).
      // pluginRoot で名前空間を分け、同じコマンドテンプレートを使う別々のプラグインが
      // 1 つにまとめられてしまわないようにする（参照実装の hookDedupKey に合わせている）。
      // 【補足】キーは「pluginRoot + NUL 文字（\0）+ getHookKey()」。\0 は通常の文字列に現れないため区切り文字として安全。
      const prefix =
        entry.config.type === 'command' && entry.config.pluginRoot
          ? entry.config.pluginRoot
          : '';
      const key = `${prefix}\0${getHookKey(entry.config)}`;

      if (!seen.has(key)) {
        seen.add(key);
        deduplicated.push(entry);
      } else {
        runLogger.debug(`Deduplicated hook: ${key}`);
      }
    }

    return deduplicated;
  }
}

/**
 * Context information for hook event matching
 *
 * 日本語
 * フックイベントの照合に使うコンテキスト情報。
 * 【補足】toolName はツール系イベント（PreToolUse 等）、trigger はそれ以外のイベント
 * （SessionStart の source、PreCompact の trigger など）で設定される。
 */
export interface HookEventContext {
  toolName?: string;
  trigger?: string;
  /** Tool input parameters, used for `if` field argument matching （ツール入力パラメータ。`if` フィールドの引数照合に使う） */
  toolInput?: Record<string, unknown>;
  /** When set, session hooks registered for this agent are merged into the plan. （設定されている場合、このエージェント用に登録されたセッションフックを計画にマージする） */
  agentId?: string;
}
