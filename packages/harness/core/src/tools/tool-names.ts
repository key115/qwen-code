/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: ツール名・パラメータ名の定数と、ツール名に関するユーティリティの集約点。
// - 名前の実体は ./definitions/coreTools.js で定義されており、ここで import → 再エクスポートして
//   「ツール名はこのファイルから import する」という窓口を一本化している。
// - さらに、用途別のツール名グループ（サブエージェントに渡さないツール、読み取り専用エージェントで
//   禁止するツール等）、旧名（legacy alias）の解決、--tools 指定の検証、Agent(name) 式の解析を提供する。
// - 主な利用元: agents/agent-setup.ts（サブエージェントのツール選別）、agents/builtin/explore-agent.ts /
//   plan-agent.ts（読み取り専用エージェント）、hooks/hookPlanner.ts・tools/tool-registry.ts（getToolAliases）、
//   permissions/settings/startup-rules.ts（ALL_BUILTIN_TOOL_NAMES）など。
import {
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  SKILL_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  SLEEP_TOOL_NAME,
  SLEEP_PARAM_DURATION_MS,
  SLEEP_MAX_DURATION_MS,
  EXIT_PLAN_MODE_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  // Shared parameter names
  // （共通のパラメータ名）
  PARAM_FILE_PATH,
  PARAM_DIR_PATH,
  PARAM_PATTERN,
  PARAM_CASE_SENSITIVE,
  PARAM_RESPECT_GIT_IGNORE,
  PARAM_RESPECT_GEMINI_IGNORE,
  PARAM_FILE_FILTERING_OPTIONS,
  PARAM_DESCRIPTION,
  // Tool-specific parameter names
  // （ツール固有のパラメータ名）
  READ_FILE_PARAM_OFFSET,
  READ_FILE_PARAM_LIMIT,
  READ_FILE_PARAM_PAGES,
  WRITE_FILE_PARAM_CONTENT,
  // Grep/glob parameter names (ripgrep variant)
  // （Grep/Glob のパラメータ名（ripgrep 版））
  GLOB_PARAM_PATH,
  GREP_PARAM_PATH,
  GREP_PARAM_GLOB,
  GREP_PARAM_OUTPUT_MODE,
  GREP_PARAM_MINUS_B,
  GREP_PARAM_MINUS_A,
  GREP_PARAM_MINUS_C,
  GREP_PARAM_CONTEXT,
  GREP_PARAM_MINUS_N,
  GREP_PARAM_MINUS_I,
  GREP_PARAM_TYPE,
  GREP_PARAM_HEAD_LIMIT,
  GREP_PARAM_OFFSET,
  GREP_PARAM_MULTILINE,
  // Legacy grep parameter names
  // （旧来の grep パラメータ名）
  GREP_PARAM_INCLUDE_PATTERN,
  GREP_PARAM_EXCLUDE_PATTERN,
  GREP_PARAM_NAMES_ONLY,
  GREP_PARAM_MAX_MATCHES_PER_FILE,
  GREP_PARAM_TOTAL_MAX_MATCHES,
  GREP_PARAM_FIXED_STRINGS,
  GREP_PARAM_AFTER,
  GREP_PARAM_BEFORE,
  GREP_PARAM_NO_IGNORE,
  EDIT_PARAM_OLD_STRING,
  EDIT_PARAM_NEW_STRING,
  EDIT_PARAM_REPLACE_ALL,
  SHELL_PARAM_COMMAND,
  SHELL_PARAM_RUN_IN_BACKGROUND,
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
  WEB_SEARCH_PARAM_QUERY,
  WEB_FETCH_PARAM_PROMPT,
  WEB_FETCH_PARAM_URL,
  WEB_SEARCH_PARAM_ALLOWED_DOMAINS,
  WEB_SEARCH_PARAM_BLOCKED_DOMAINS,
  TODOS_PARAM_TODOS,
  TODOS_ITEM_PARAM_DESCRIPTION,
  TODOS_ITEM_PARAM_STATUS,
  ASK_USER_PARAM_QUESTIONS,
  ASK_USER_QUESTION_PARAM_QUESTION,
  ASK_USER_QUESTION_PARAM_HEADER,
  ASK_USER_QUESTION_PARAM_OPTIONS,
  ASK_USER_QUESTION_PARAM_MULTI_SELECT,
  ASK_USER_OPTION_PARAM_LABEL,
  ASK_USER_OPTION_PARAM_DESCRIPTION,
  PLAN_MODE_PARAM_REASON,
  EXIT_PLAN_PARAM_PLAN_FILENAME,
  SKILL_PARAM_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  UPDATE_TOPIC_DISPLAY_NAME,
  COMPLETE_TASK_TOOL_NAME,
  COMPLETE_TASK_DISPLAY_NAME,
  AGENT_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  IMAGE_SEARCH_PARAM_QUERY,
  IMAGE_SEARCH_PARAM_COUNT,
  IMAGE_GEN_TOOL_NAME,
  IMAGE_GEN_PARAM_NAME,
  IMAGE_GEN_PARAM_PROMPT,
  IMAGE_GEN_PARAM_SIZE,
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_DISPLAY_NAME,
  VIDEO_GEN_PARAM_NAME,
  VIDEO_GEN_PARAM_MODE,
  VIDEO_GEN_PARAM_PROMPT,
  VIDEO_GEN_PARAM_MEDIA,
  VIDEO_GEN_PARAM_SIZE,
  VIDEO_GEN_PARAM_DURATION_SECONDS,
  VIDEO_GEN_PARAM_DELIVERY,
  VIDEO_GEN_RETRIEVE_TOOL_NAME,
  VIDEO_GEN_RETRIEVE_DISPLAY_NAME,
  VIDEO_GEN_RETRIEVE_PARAM_VIDEO_ID,
  TOPIC_PARAM_TITLE,
  TOPIC_PARAM_SUMMARY,
  TOPIC_PARAM_STRATEGIC_INTENT,
  CODEBASE_INVESTIGATOR_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  SCHEDULE_WAKEUP_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
} from './definitions/coreTools.js';

// 【補足】ここで直接定義しているツール名（coreTools.js には無いもの）。CodeMode はスクリプト実行ツール、
// CodeModeWait は実行中スクリプトの完了待ち、Workflow はワークフロー実行ツール（RunWorkflow は旧名）。
export const CODE_MODE_TOOL_NAME = 'CodeMode';
export const CODE_MODE_WAIT_TOOL_NAME = 'CodeModeWait';
export const WORKFLOW_TOOL_NAME = 'Workflow';
export const RUN_WORKFLOW_TOOL_NAME = 'RunWorkflow';
/**
 * The result-return channel injected into a subagent when a workflow script
 * asks for structured output, and into hook-scoped agents. The name is the
 * permission registry's key, so all injectors share this spelling.
 *
 * 日本語
 * ワークフロースクリプトが構造化出力（structured output）を求めたときにサブエージェントへ、
 * またフックスコープのエージェントへ注入される「結果返却用の経路（ツール）」。
 * この名前は権限レジストリのキーになるため、注入するすべての箇所でこの綴りを共有する。
 */
export const STRUCTURED_OUTPUT_TOOL_NAME = 'StructuredOutput';

export const LIST_AGENTS_TOOL_NAME = 'ListAgents';
export const LIST_AGENTS_DISPLAY_NAME = 'ListAgents';
/** Pre-rename name, kept addressable for user policies and hooks. */
// （改名前の旧名。ユーザーのポリシーやフックから引き続き指定できるよう残している。）
export const LIST_AGENTS_LEGACY_ALIAS = 'ListPeers';

// 【補足】coreTools.js から import した定数を、このモジュールからも export する（再エクスポート）。
// 利用側は '.../tools/tool-names.js' だけを import すればよい。
export {
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  SKILL_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  SLEEP_TOOL_NAME,
  SLEEP_PARAM_DURATION_MS,
  SLEEP_MAX_DURATION_MS,
  EXIT_PLAN_MODE_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  UPDATE_TOPIC_DISPLAY_NAME,
  COMPLETE_TASK_TOOL_NAME,
  COMPLETE_TASK_DISPLAY_NAME,
  AGENT_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  IMAGE_GEN_TOOL_NAME,
  IMAGE_GEN_PARAM_NAME,
  IMAGE_GEN_PARAM_PROMPT,
  IMAGE_GEN_PARAM_SIZE,
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_DISPLAY_NAME,
  VIDEO_GEN_PARAM_NAME,
  VIDEO_GEN_PARAM_MODE,
  VIDEO_GEN_PARAM_PROMPT,
  VIDEO_GEN_PARAM_MEDIA,
  VIDEO_GEN_PARAM_SIZE,
  VIDEO_GEN_PARAM_DURATION_SECONDS,
  VIDEO_GEN_PARAM_DELIVERY,
  VIDEO_GEN_RETRIEVE_TOOL_NAME,
  VIDEO_GEN_RETRIEVE_DISPLAY_NAME,
  VIDEO_GEN_RETRIEVE_PARAM_VIDEO_ID,
  CODEBASE_INVESTIGATOR_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  SCHEDULE_WAKEUP_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  // Shared parameter names
  // （共通のパラメータ名）
  PARAM_FILE_PATH,
  PARAM_DIR_PATH,
  PARAM_PATTERN,
  PARAM_CASE_SENSITIVE,
  PARAM_RESPECT_GIT_IGNORE,
  PARAM_RESPECT_GEMINI_IGNORE,
  PARAM_FILE_FILTERING_OPTIONS,
  PARAM_DESCRIPTION,
  // Tool-specific parameter names
  // （ツール固有のパラメータ名）
  READ_FILE_PARAM_OFFSET,
  READ_FILE_PARAM_LIMIT,
  READ_FILE_PARAM_PAGES,
  WRITE_FILE_PARAM_CONTENT,
  // Grep/glob parameter names (ripgrep variant)
  // （Grep/Glob のパラメータ名（ripgrep 版））
  GLOB_PARAM_PATH,
  GREP_PARAM_PATH,
  GREP_PARAM_GLOB,
  GREP_PARAM_OUTPUT_MODE,
  GREP_PARAM_MINUS_B,
  GREP_PARAM_MINUS_A,
  GREP_PARAM_MINUS_C,
  GREP_PARAM_CONTEXT,
  GREP_PARAM_MINUS_N,
  GREP_PARAM_MINUS_I,
  GREP_PARAM_TYPE,
  GREP_PARAM_HEAD_LIMIT,
  GREP_PARAM_OFFSET,
  GREP_PARAM_MULTILINE,
  // Legacy grep parameter names
  // （旧来の grep パラメータ名）
  GREP_PARAM_INCLUDE_PATTERN,
  GREP_PARAM_EXCLUDE_PATTERN,
  GREP_PARAM_NAMES_ONLY,
  GREP_PARAM_MAX_MATCHES_PER_FILE,
  GREP_PARAM_TOTAL_MAX_MATCHES,
  GREP_PARAM_FIXED_STRINGS,
  GREP_PARAM_AFTER,
  GREP_PARAM_BEFORE,
  GREP_PARAM_NO_IGNORE,
  EDIT_PARAM_OLD_STRING,
  EDIT_PARAM_NEW_STRING,
  EDIT_PARAM_REPLACE_ALL,
  SHELL_PARAM_COMMAND,
  SHELL_PARAM_RUN_IN_BACKGROUND,
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
  WEB_SEARCH_PARAM_QUERY,
  IMAGE_SEARCH_PARAM_QUERY,
  IMAGE_SEARCH_PARAM_COUNT,
  WEB_FETCH_PARAM_PROMPT,
  WEB_FETCH_PARAM_URL,
  WEB_SEARCH_PARAM_ALLOWED_DOMAINS,
  WEB_SEARCH_PARAM_BLOCKED_DOMAINS,
  TODOS_PARAM_TODOS,
  TODOS_ITEM_PARAM_DESCRIPTION,
  TODOS_ITEM_PARAM_STATUS,
  ASK_USER_PARAM_QUESTIONS,
  ASK_USER_QUESTION_PARAM_QUESTION,
  ASK_USER_QUESTION_PARAM_HEADER,
  ASK_USER_QUESTION_PARAM_OPTIONS,
  ASK_USER_QUESTION_PARAM_MULTI_SELECT,
  ASK_USER_OPTION_PARAM_LABEL,
  ASK_USER_OPTION_PARAM_DESCRIPTION,
  PLAN_MODE_PARAM_REASON,
  EXIT_PLAN_PARAM_PLAN_FILENAME,
  SKILL_PARAM_NAME,
  TOPIC_PARAM_TITLE,
  TOPIC_PARAM_SUMMARY,
  TOPIC_PARAM_STRATEGIC_INTENT,
};

// 【補足】ファイルを書き換える編集系ツールの名前集合。読み取り専用エージェントの禁止リスト等で使う。
export const EDIT_TOOL_NAMES = new Set([
  EDIT_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
]);

// 【補足】PTY（疑似端末）上の対話シェルを操作する補助ツール群（入力送信・出力取得・端末サイズ変更）。
export const BASH_PTY_TOOL_NAMES = new Set<string>([
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
]);

/** Persistent task tools that mutate task-list state (create/update). */
/** Task-orchestration tools, as a reusable group. */
// （1 行目: タスク一覧の状態を変更する（作成/更新）永続タスクツール。
//   【注意: 実装との差異】この JSDoc は直下の定数ではなく、下の TASK_MUTATION_TOOL_NAMES の説明と思われる。）
// （2 行目: タスクのオーケストレーション（管理）用ツールを再利用可能なグループにしたもの。）
export const TASK_ORCHESTRATION_TOOL_NAMES: readonly string[] = [
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
];

/** Cron-scheduling tools, as a reusable group. */
// （cron スケジュール系ツールを再利用可能なグループにしたもの。）
export const CRON_TOOL_NAMES: readonly string[] = [
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
];

// 【補足】タスク一覧を変更するツール（作成・更新）。attachments/generators/task-generators.ts で
// 「タスク一覧が変わったか」の判定に使われる。
export const TASK_MUTATION_TOOL_NAMES = new Set<string>([
  TASK_CREATE_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
]);

/**
 * Main-session control tools that must not flow into a fresh subagent through
 * wildcard/default inheritance. Fork agents deliberately bypass this filter
 * because their contract is to reuse the caller's exact tool surface.
 *
 * 日本語
 * メインセッションの制御用ツールで、ワイルドカード/デフォルト継承によって新規（fresh）サブエージェントに
 * 流れ込んではならないもの。フォーク（fork）エージェントは呼び出し元とまったく同じツール群を
 * 再利用することが契約なので、意図的にこのフィルターを通らない。
 * 【補足】例えばサブエージェントがプランモードの切り替えやユーザーへの質問をしてしまうと、
 * メインセッションの状態や UI と食い違うため除外する。agents/agent-setup.ts で使われる。
 */
export const FRESH_SUBAGENT_DISALLOWED_TOOLS: readonly string[] = [
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  SLEEP_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  RUN_WORKFLOW_TOOL_NAME,
  SCHEDULE_WAKEUP_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  ...BASH_PTY_TOOL_NAMES,
  // Costly media generation is main-session-only
  // （コストの高いメディア生成はメインセッション専用）
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_RETRIEVE_TOOL_NAME,
];

/**
 * Built-in work tools retained by background fresh agents. MCP tools are
 * handled separately and always remain eligible; contextual tools such as
 * StructuredOutput and teammate controls are appended after this filter.
 *
 * 日本語
 * バックグラウンドで動く新規エージェントが保持できる組み込み作業ツール。MCP ツールは別途扱われ
 * 常に利用対象となる。StructuredOutput やチームメイト制御のような文脈依存ツールは、
 * このフィルターの後で追加される。
 * 【補足】ブロックリストではなく許可リスト（allow-list）方式。ここに無い組み込みツールは除外される。
 */
export const BACKGROUND_SUBAGENT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  POWERSHELL_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  SHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  SKILL_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  IMAGE_GEN_TOOL_NAME,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  AGENT_TOOL_NAME,
]);

/** Extra orchestration tools retained only by background teammates. */
// （バックグラウンドのチームメイトにだけ追加で許可されるオーケストレーション用ツール。）
// 【補足】[...a, ...b] はスプレッド構文で、2 つの配列を連結した新しい配列を作る。
export const BACKGROUND_TEAMMATE_ADDITIONAL_ALLOWED_TOOLS: ReadonlySet<string> =
  new Set([...TASK_ORCHESTRATION_TOOL_NAMES, ...CRON_TOOL_NAMES]);

/**
 * Tools disallowed for read-only subagents (Explore, Plan) that inherit
 * all parent tools via full-inheritance (no toolConfig) and then blacklist
 * write/control/non-search tools.
 *
 * See docs/design/subagent-tool-allocation.md
 *
 * 日本語
 * 読み取り専用サブエージェント（Explore, Plan）で禁止されるツール。これらのエージェントは
 * toolConfig なしの完全継承で親のツールをすべて受け継ぎ、その後に書き込み・制御・検索以外の
 * ツールをブラックリストで除外する。
 *
 * docs/design/subagent-tool-allocation.md を参照。
 */
export const READ_ONLY_SUBAGENT_DISALLOWED_TOOLS: readonly string[] = [
  // Every main-session control tool a fresh subagent already loses, so the two
  // policies cannot drift apart.
  // （新規サブエージェントが既に失うメインセッション制御ツールをすべて含める。
  //   こうすることで 2 つのポリシーが食い違っていくことを防ぐ。）
  ...FRESH_SUBAGENT_DISALLOWED_TOOLS,
  // Write tools
  // （書き込み系ツール）
  ...EDIT_TOOL_NAMES,
  // Control/coordination beyond the fresh-agent filter
  // （新規エージェント用フィルター以上の制御・連携系ツール）
  AGENT_TOOL_NAME,
  // Non-search CLI-specific tools
  // （検索以外の CLI 固有ツール）
  IMAGE_GEN_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  ...CRON_TOOL_NAMES,
  ...TASK_ORCHESTRATION_TOOL_NAMES,
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  CODEBASE_INVESTIGATOR_TOOL_NAME,
];

/**
 * Tools that require mandatory argument narrowing (e.g., file paths, command prefixes)
 * when granting persistent or session-wide approval.
 *
 * 日本語
 * 永続的またはセッション全体の承認を与えるときに、引数の絞り込み（例: ファイルパス、
 * コマンドのプレフィックス）が必須となるツール。
 * 【補足】例えば Shell を「常に許可」する場合、`Shell(git status)` のように対象を絞らずに
 * 全コマンドを許可してしまうのは危険なため。
 */
export const TOOLS_REQUIRING_NARROWING = new Set([
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
]);

// Tool Display Names
// （ツールの表示名。UI 上でユーザーに見せる名前）
export const WRITE_FILE_DISPLAY_NAME = 'Write';
export const EDIT_DISPLAY_NAME = 'Edit';
export const ASK_USER_DISPLAY_NAME = 'AskUserQuestion';
export const ASK_USER_ASYNC_DISPLAY_NAME = 'AskUserQuestionAsync';
export const SLEEP_DISPLAY_NAME = 'Sleep';
export const READ_FILE_DISPLAY_NAME = 'Read';
export const GLOB_DISPLAY_NAME = 'Glob';
export const GREP_DISPLAY_NAME = 'Grep';
export const WEB_SEARCH_DISPLAY_NAME = 'WebSearch';
export const IMAGE_SEARCH_DISPLAY_NAME = 'ImageSearch';
export const WEB_FETCH_DISPLAY_NAME = 'WebFetch';
export const IMAGE_GEN_DISPLAY_NAME = 'ImageGen';
export const NOTEBOOK_EDIT_DISPLAY_NAME = 'NotebookEdit';
export const CRON_CREATE_DISPLAY_NAME = 'CronCreate';
export const CRON_DELETE_DISPLAY_NAME = 'CronDelete';
export const CRON_LIST_DISPLAY_NAME = 'CronList';
export const SCHEDULE_WAKEUP_DISPLAY_NAME = 'ScheduleWakeup';

/**
 * Mapping of legacy tool names to their current canonical names.
 * Add entries here when renaming tools after production release to maintain
 * backward compatibility for user-defined policies, skills, and hooks.
 *
 * 日本語
 * 旧ツール名 → 現在の正式（canonical）名の対応表。
 * 本番リリース後にツールを改名する場合はここにエントリを追加し、ユーザー定義のポリシー・
 * スキル・フックとの後方互換性を保つ。
 * 【補足】Record<string, string> は Java の Map<String, String> に相当する（実体は普通のオブジェクト）。
 */
export const TOOL_LEGACY_ALIASES: Record<string, string> = {};
TOOL_LEGACY_ALIASES[RUN_WORKFLOW_TOOL_NAME] = WORKFLOW_TOOL_NAME;
TOOL_LEGACY_ALIASES[LIST_AGENTS_LEGACY_ALIAS] = LIST_AGENTS_TOOL_NAME;

/**
 * Resolve a tool name to its canonical name.
 * Always resolves legacy aliases.
 * （ツール名を正式名に解決する。旧名のエイリアスは常に解決される。）
 */
export function resolveToolName(name: string): string {
  // Legacy aliases always apply
  // （旧名エイリアスは常に適用する）
  if (TOOL_LEGACY_ALIASES[name]) return TOOL_LEGACY_ALIASES[name];
  return name;
}

/**
 * Returns all associated names for a tool (including legacy aliases and current name).
 * This ensures that if multiple legacy names point to the same tool, we consider all of them
 * for policy application.
 *
 * 日本語
 * あるツールに関連するすべての名前（旧名エイリアスと現在の名前を含む）を返す。
 * 複数の旧名が同じツールを指している場合でも、ポリシー適用時にそれらすべてを考慮できるようにする。
 * 【補足】例: getToolAliases('ListPeers') → ['ListPeers', 'ListAgents']。
 * hooks/hookPlanner.ts や tools/tool-registry.ts から、ルールのマッチングで使われる。
 */
export function getToolAliases(name: string): string[] {
  const aliases = new Set<string>([name]);

  // Determine the canonical (current) name
  // （正式（現在の）名前を決める）
  const canonicalName = resolveToolName(name);
  aliases.add(canonicalName);

  // Find all other legacy aliases that point to the same canonical name
  // （同じ正式名を指している他の旧名エイリアスもすべて集める）
  for (const [legacyName, currentName] of Object.entries(TOOL_LEGACY_ALIASES)) {
    if (currentName === canonicalName) {
      aliases.add(legacyName);
    }
  }

  return Array.from(aliases);
}

/**
 * List of all built-in tool names.
 * （すべての組み込みツール名の一覧。
 *   【補足】この JSDoc の直後にある import は ESM の仕様上ファイル先頭に巻き上げ（hoist）られて
 *   評価されるため、位置が途中でも動作に問題はない。実際の一覧は下の ALL_BUILTIN_TOOL_NAMES。）
 */
import {
  isMcpToolName,
  parseMcpToolName,
  MCP_TOOL_PREFIX,
} from '../mcp/tools/mcp-names.js';

export const ALL_BUILTIN_TOOL_NAMES = [
  // Include dynamically enabled tools so an explicit --tools allowlist still applies.
  // （動的に有効化されるツールも含める。こうすることで明示的な --tools 許可リストがそれらにも適用される。）
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  EDIT_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  MONITOR_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SKILL_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  ASK_USER_ASYNC_TOOL_NAME,
  SLEEP_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
  GET_GOAL_TOOL_NAME,
  CREATE_GOAL_TOOL_NAME,
  UPDATE_GOAL_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  UPDATE_TOPIC_TOOL_NAME,
  COMPLETE_TASK_TOOL_NAME,
  IMAGE_GEN_TOOL_NAME,
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_RETRIEVE_TOOL_NAME,
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  SCHEDULE_WAKEUP_TOOL_NAME,
  // The unified Agent tool (dispatches to explore, plan, general-purpose, etc. via subagent_type).
  // Individual agent names (explore, plan) are NOT standalone tools — they are agent
  // definitions dispatched through the unified Agent tool's subagent_type parameter.
  // （統合 Agent ツール（subagent_type で explore, plan, general-purpose などに振り分ける）。
  //   個々のエージェント名（explore, plan）は単独のツールではない。統合 Agent ツールの
  //   subagent_type パラメータ経由で振り分けられるエージェント定義である。）
  AGENT_TOOL_NAME,
  // Worktree isolation tools — gated by isWorktreeEnabled()
  // （ワークツリー分離用ツール — isWorktreeEnabled() で有効/無効が切り替わる）
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
  // Messaging. Listed so `--tools` narrows them like any other built-in: left
  // out, an empty `--tools` still handed a headless run these two and nothing
  // else, and with nothing else to do the model went and messaged sessions.
  // （メッセージ送信系。他の組み込みツールと同様に `--tools` で絞り込めるよう一覧に含める。
  //   以前は含まれていなかったため、空の `--tools` を指定したヘッドレス実行でもこの 2 つだけが渡され、
  //   他にすることがないモデルがセッションへメッセージを送ってしまっていた。）
  SEND_MESSAGE_TOOL_NAME,
  LIST_AGENTS_TOOL_NAME,
] as const;
// 【補足】`as const` を付けると配列が readonly のタプル型になり、要素の型も文字列リテラル型として保持される。

/**
 * Recognized preset names for the --tools flag.
 * "default" expands to all built-in tools (i.e. no restriction).
 * （--tools フラグで認識されるプリセット名。"default" はすべての組み込みツールに展開される（＝制限なし）。）
 */
export const TOOL_PRESETS = ['default'] as const;
export type ToolPreset = (typeof TOOL_PRESETS)[number];
// 【補足】(typeof TOOL_PRESETS)[number] は「配列要素の型」を取り出す書き方。ここでは 'default' 型になる。

/**
 * Validates if a tool name is syntactically valid.
 * Checks against built-in tools, discovered tools, and MCP naming conventions.
 * （ツール名が構文的に有効かを検証する。組み込みツール、発見済みツール、MCP の命名規則と照合する。
 *   allowWildcards が true のときは '*' や 'mcp__*' などのワイルドカードも許す（権限ポリシー用）。）
 */
export function isValidToolName(
  name: string,
  options: { allowWildcards?: boolean } = {},
): boolean {
  // Built-in tools
  // （組み込みツール）
  if ((ALL_BUILTIN_TOOL_NAMES as readonly string[]).includes(name)) {
    return true;
  }

  // Legacy aliases
  // （旧名エイリアス）
  if (TOOL_LEGACY_ALIASES[name]) {
    return true;
  }

  // Policy wildcards
  // （ポリシー用のワイルドカード）
  if (options.allowWildcards && name === '*') {
    return true;
  }

  // Handle standard MCP FQNs (mcp__server__tool or wildcards mcp__*, mcp__server__*)
  // （標準の MCP 完全修飾名（mcp__server__tool、またはワイルドカード mcp__* / mcp__server__*）を扱う）
  if (isMcpToolName(name)) {
    // Global wildcard: mcp__*
    // （全体ワイルドカード: mcp__*）
    if (name === `${MCP_TOOL_PREFIX}*` && options.allowWildcards) {
      return true;
    }

    const parsed = parseMcpToolName(name);
    if (parsed.serverName && parsed.toolName) {
      // Segments must match the normalized MCP charset (no consecutive _,
      // no leading/trailing _), see normalizeMcpSegment.
      // （各セグメントは正規化された MCP の文字集合に一致しなければならない（_ の連続や
      //   先頭/末尾の _ は不可）。normalizeMcpSegment を参照。）
      const slugRegex = /^[a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*$/;

      if (!slugRegex.test(parsed.serverName)) {
        return false;
      }

      if (parsed.toolName === '*') {
        return options.allowWildcards === true;
      }

      return slugRegex.test(parsed.toolName);
    }

    return false;
  }

  // Agent(name) or Agent(name1, name2) syntax for subagent references
  // （サブエージェント参照用の Agent(name) または Agent(name1, name2) 構文）
  const agentNames = parseAgentToolExpression(name);
  if (agentNames) {
    return agentNames.every((n) => /^[a-zA-Z0-9_-]+$/.test(n));
  }

  return false;
}

/**
 * Parses an `Agent(name1, name2, ...)` expression and returns the list of
 * agent names inside. Returns `undefined` if the string is not an Agent(...)
 * expression.
 *
 * 日本語
 * `Agent(name1, name2, ...)` 式を解析し、中に書かれたエージェント名の一覧を返す。
 * 文字列が Agent(...) 式でなければ `undefined` を返す。
 * 【補足】例: 'Agent(explore, plan)' → ['explore', 'plan']、'Shell' → undefined。
 * filter(Boolean) は空文字などの偽値（falsy）を取り除く JS の定番イディオム。
 */
export function parseAgentToolExpression(expr: string): string[] | undefined {
  const match = expr.match(/^Agent\(([^)]+)\)$/);
  if (!match) return undefined;
  return match[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Collects agent type names from an iterable of tool spec strings by
 * extracting names from `Agent(name1, name2)` expressions.
 * （ツール指定文字列の集合から、`Agent(name1, name2)` 式に含まれるエージェント種別名を集める。）
 */
export function collectAgentNamesFromToolSpecs(
  specs: Iterable<string>,
): Set<string> {
  const names = new Set<string>();
  for (const spec of specs) {
    const agentNames = parseAgentToolExpression(spec);
    if (agentNames) {
      for (const name of agentNames) names.add(name);
    }
  }
  return names;
}

/**
 * Unregisters tools from a registry, handling `Agent(name1, name2)` expressions
 * by either unregistering individual agent names (legacy) or disabling agent
 * types on the unified Agent tool.
 *
 * 日本語
 * レジストリからツールを登録解除する。`Agent(name1, name2)` 式については、個々のエージェント名を
 * 登録解除する（旧方式）か、統合 Agent ツール上でそのエージェント種別を無効化するかのどちらかで扱う。
 *
 *
 * @param disallowedTools - List of tool names or Agent() expressions to disable
 *   （無効化するツール名または Agent() 式の一覧）
 * @param unregister - Callback to unregister a tool by name
 *   （名前を指定してツールを登録解除するコールバック）
 * @param disableAgentType - Optional callback to disable a specific agent type
 *   on the unified Agent tool. When provided, Agent() expressions disable
 *   types instead of unregistering by name.
 *   （統合 Agent ツール上で特定のエージェント種別を無効化する任意のコールバック。
 *   指定された場合、Agent() 式は名前による登録解除ではなく種別の無効化になる。）
 * 【補足】呼び出し元: agents/agent-setup.ts、agents/subagent-tool.ts、config/config.ts。
 * 設定の disallowedTools（例: ['Shell', 'Agent(explore)']）をレジストリに反映する。
 */
export function applyDisallowedTools(
  disallowedTools: string[],
  unregister: (name: string) => void,
  disableAgentType?: (name: string) => void,
): void {
  for (const toolName of disallowedTools) {
    const agentNames = parseAgentToolExpression(toolName);
    if (agentNames) {
      if (disableAgentType) {
        // Unified Agent tool: disable specific agent types
        // （統合 Agent ツール: 特定のエージェント種別を無効化する）
        for (const agentName of agentNames) {
          disableAgentType(agentName);
        }
      } else {
        // Legacy fallback: unregister by name
        // （旧方式のフォールバック: 名前で登録解除する）
        for (const agentName of agentNames) {
          unregister(agentName);
        }
      }
    } else {
      unregister(toolName);
    }
  }
}
