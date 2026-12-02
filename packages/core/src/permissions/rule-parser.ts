/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import picomatch from 'picomatch';
import { parse } from 'shell-quote';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  generateLegacyMcpToolName,
  normalizeMcpToolName,
} from '../utils/tool-name-utils.js';
import { isNodeError } from '../utils/errors.js';

const debugLogger = createDebugLogger('PERMISSIONS');

/**
 * Normalize a filesystem path to use POSIX-style forward slashes.
 *
 * On Windows, `path.join()` produces backslash-separated paths, but the
 * permission rule system and picomatch both work with forward slashes.
 * This helper ensures consistent path separators across all platforms.
 *
 * Examples:
 *   toPosixPath('C:\\Users\\foo\\bar') → 'C:/Users/foo/bar'
 *   toPosixPath('/home/user/project') → '/home/user/project' (no-op on POSIX)
 *
 * 日本語
 * ファイルシステムのパスを POSIX 形式のスラッシュ区切りに正規化します。Windows では `path.join()` の結果がバックスラッシュ区切りになります。一方、権限ルールの仕組みと picomatch はどちらもスラッシュを使うため、この関数でプラットフォーム間の区切り文字を統一します。上の例では Windows のパスを変換し、POSIX のパスはそのまま返します。
 */
function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * A Windows absolute path in rule-specifier spelling: a drive letter
 * (`D:/dir`, `D:\dir`) or a UNC root (`\\server\share`).
 *
 * Detected lexically rather than through `path.isAbsolute`, whose verdict
 * follows the host platform: the same settings.json must resolve identically
 * on Windows and POSIX.
 *
 * 日本語
 * ルールの指定子で記述する Windows の絶対パスです。ドライブ文字で始まるパスか、UNC のルートを指します。
 * `path.isAbsolute` は実行ホストに応じて結果が変わるため、ここでは文字列の形から判定します。同じ settings.json を Windows と POSIX で同じように解釈するためです。
 */
function isWindowsAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
}

/**
 * No Windows file path starts with `/D:/` — drive paths begin at the drive
 * letter — so the separator the `//` grammar prefix leaves in front of one has
 * to go as well. POSIX roots (`/Users/alice`) are returned unchanged.
 *
 * 日本語
 * Windows のドライブ付きパスはドライブ文字から始まるため、`/D:/` の形にはなりません。ルール構文の接頭辞 `//` がドライブ文字の前に残す区切り文字も取り除きます。`/Users/alice` などの POSIX のルートはそのまま返します。
 */
function dropSlashBeforeDriveLetter(absolute: string): string {
  const drive = absolute.match(/^\/+([A-Za-z]:\/.*)$/);
  return drive ? drive[1] : absolute;
}
import type {
  PermissionCheckContext,
  PermissionRule,
  SpecifierKind,
} from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Tool name aliases & categories
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ツール名の別名と分類

/**
 * Map of known tool name aliases to their canonical names.
 * Covers all built-in tools plus common aliases (including Claude Code's "Bash").
 *
 * 日本語
 * 既知のツール名の別名を正規名に対応付けます。すべての組み込みツールに加え、Claude Code の "Bash" を含む一般的な別名も登録します。
 */
export const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  // Exec tool
  //
  // 日本語
  // Exec ツールの名前
  exec: 'exec',
  Exec: 'exec',
  ExecTool: 'exec',

  // Shell tool
  //
  // 日本語
  // Shell ツールの名前
  run_shell_command: 'run_shell_command',
  Shell: 'run_shell_command',
  ShellTool: 'run_shell_command',
  Bash: 'run_shell_command', // Claude Code compatibility（Claude Code との互換性のための名前）

  // Edit tool — "Edit" is also a meta-category covering edit + write_file
  //
  // 日本語
  // Edit ツールの名前。"Edit" は edit と write_file を含む上位分類でもあります。
  edit: 'edit',
  Edit: 'edit',
  EditTool: 'edit',

  // Notebook Edit tool — also matched by "Edit" meta-category rules
  //
  // 日本語
  // Notebook Edit ツールの名前。"Edit" の上位分類のルールにも一致します。
  notebook_edit: 'notebook_edit',
  NotebookEdit: 'notebook_edit',
  NotebookEditTool: 'notebook_edit',

  // Write File tool — also matched by "Edit" meta-category rules
  //
  // 日本語
  // Write File ツールの名前。"Edit" の上位分類のルールにも一致します。
  write_file: 'write_file',
  WriteFile: 'write_file',
  WriteFileTool: 'write_file',
  Write: 'write_file',

  // Read File tool — "Read" is also a meta-category covering read_file + grep + glob + list_directory
  //
  // 日本語
  // Read File ツールの名前。"Read" は read_file、grep、glob、list_directory を含む上位分類でもあります。
  read_file: 'read_file',
  ReadFile: 'read_file',
  ReadFileTool: 'read_file',
  Read: 'read_file',

  // Zoom Image tool — also matched by "Read" meta-category rules
  //
  // 日本語
  // Zoom Image ツールの名前。"Read" の上位分類のルールにも一致します。
  zoom_image: 'zoom_image',
  ZoomImage: 'zoom_image',
  ZoomImageTool: 'zoom_image',

  // Grep tool — also matched by "Read" meta-category rules
  //
  // 日本語
  // Grep ツールの名前。"Read" の上位分類のルールにも一致します。
  grep_search: 'grep_search',
  Grep: 'grep_search',
  GrepTool: 'grep_search',
  search_file_content: 'grep_search', // legacy（旧形式）
  SearchFiles: 'grep_search', // legacy display name（以前の表示名）

  // Glob tool — also matched by "Read" meta-category rules
  //
  // 日本語
  // Glob ツールの名前。"Read" の上位分類のルールにも一致します。
  glob: 'glob',
  Glob: 'glob',
  GlobTool: 'glob',
  FindFiles: 'glob', // legacy display name（以前の表示名）

  // List Directory tool — also matched by "Read" meta-category rules
  //
  // 日本語
  // List Directory ツールの名前。"Read" の上位分類のルールにも一致します。
  list_directory: 'list_directory',
  ListFiles: 'list_directory',
  ListFilesTool: 'list_directory',
  ReadFolder: 'list_directory', // legacy display name（以前の表示名）

  // TodoList tool (wire name todo_write; class TodoWriteTool)
  //
  // 日本語
  // TodoList ツールの名前（通信上は todo_write、クラスは TodoWriteTool）。
  todo_write: 'todo_write',
  TodoList: 'todo_write',
  // Legacy display name (renamed from "TodoWrite")
  //
  // 日本語
  // 旧表示名（"TodoWrite" から改名）。
  TodoWrite: 'todo_write',
  TodoWriteTool: 'todo_write',

  // WebFetch tool
  //
  // 日本語
  // WebFetch ツールの名前
  web_fetch: 'web_fetch',
  WebFetch: 'web_fetch',
  WebFetchTool: 'web_fetch',

  // WebSearch tool
  //
  // 日本語
  // WebSearch ツールの名前
  web_search: 'web_search',
  WebSearch: 'web_search',
  WebSearchTool: 'web_search',

  // ReadMcpResource tool
  //
  // 日本語
  // ReadMcpResource ツールの名前
  read_mcp_resource: 'read_mcp_resource',
  ReadMcpResource: 'read_mcp_resource',
  ReadMcpResourceTool: 'read_mcp_resource',

  // Advisor tool
  //
  // 日本語
  // Advisor ツールの名前
  advisor: 'advisor',
  Advisor: 'advisor',

  // Agent (subagent) tool
  //
  // 日本語
  // Agent（サブエージェント）ツールの名前
  agent: 'agent',
  Agent: 'agent',
  AgentTool: 'agent',

  // Legacy aliases for the agent tool (renamed from "task")
  //
  // 日本語
  // Agent ツールの旧別名。"task" から改名しました。
  task: 'agent',
  Task: 'agent',
  TaskTool: 'agent',

  // Skill tool
  //
  // 日本語
  // Skill ツールの名前
  skill: 'skill',
  Skill: 'skill',
  SkillTool: 'skill',

  // ExitPlanMode tool
  //
  // 日本語
  // ExitPlanMode ツールの名前
  exit_plan_mode: 'exit_plan_mode',
  ExitPlanMode: 'exit_plan_mode',
  ExitPlanModeTool: 'exit_plan_mode',

  // EnterPlanMode tool
  //
  // 日本語
  // EnterPlanMode ツールの名前
  enter_plan_mode: 'enter_plan_mode',
  EnterPlanMode: 'enter_plan_mode',
  EnterPlanModeTool: 'enter_plan_mode',

  // LSP tool
  //
  // 日本語
  // LSP ツールの名前
  lsp: 'lsp',
  Lsp: 'lsp',
  LspTool: 'lsp',

  // Monitor tool
  //
  // 日本語
  // Monitor ツールの名前
  monitor: 'monitor',
  Monitor: 'monitor',
  MonitorTool: 'monitor',

  // Send Message tool (teams)
  //
  // 日本語
  // Send Message ツールの名前（チーム用）。
  send_message: 'send_message',
  SendMessage: 'send_message',
  SendMessageTool: 'send_message',

  // Goal tools — the display name of get_goal is "Goal" (see ToolDisplayNames)
  //
  // 日本語
  // ゴール操作ツールの名前。get_goal の表示名は "Goal" です（ToolDisplayNames を参照）。
  get_goal: 'get_goal',
  Goal: 'get_goal',
  GetGoal: 'get_goal',
  update_goal: 'update_goal',
  UpdateGoal: 'update_goal',
  UpdateGoalTool: 'update_goal',
  propose_goal: 'propose_goal',
  ProposeGoal: 'propose_goal',
  ProposeGoalTool: 'propose_goal',

  // Save Memory tool
  //
  // 日本語
  // Save Memory ツールの名前
  save_memory: 'save_memory',
  SaveMemory: 'save_memory',
  SaveMemoryTool: 'save_memory',

  // Managed memory tools
  //
  // 日本語
  // 管理対象のメモリを操作するツール
  manage_memory: 'manage_memory',
  ManageMemory: 'manage_memory',
  ManageMemoryTool: 'manage_memory',
  search_memory: 'search_memory',
  SearchMemory: 'search_memory',
  SearchMemoryTool: 'search_memory',

  // Ask User Question tool
  //
  // 日本語
  // Ask User Question ツールの名前
  ask_user_question: 'ask_user_question',
  AskUserQuestion: 'ask_user_question',
  AskUserQuestionTool: 'ask_user_question',

  // Cron tools
  //
  // 日本語
  // Cron 関連のツール
  cron_create: 'cron_create',
  CronCreate: 'cron_create',
  cron_list: 'cron_list',
  CronList: 'cron_list',
  cron_delete: 'cron_delete',
  CronDelete: 'cron_delete',

  // /autofix-pr helper tool
  //
  // 日本語
  // /autofix-pr の補助ツール
  autofix_pr: 'autofix_pr',
  AutofixPr: 'autofix_pr',

  // Loop wakeup tool
  //
  // 日本語
  // ループを再開するツール
  loop_wakeup: 'loop_wakeup',
  LoopWakeup: 'loop_wakeup',
  LoopWakeupTool: 'loop_wakeup',

  // Create Sub Session tool
  //
  // 日本語
  // Create Sub Session ツールの名前
  create_sub_session: 'create_sub_session',
  CreateSubSession: 'create_sub_session',
  CreateSubSessionTool: 'create_sub_session',

  // List Agents tool
  //
  // 日本語
  // タスクのライフサイクルを扱うツール（チーム用）。
  list_agents: 'list_agents',
  ListAgents: 'list_agents',
  ListAgentsTool: 'list_agents',

  // Task lifecycle tools (teams)
  //
  // 日本語
  // チーム用ツール
  task_stop: 'task_stop',
  TaskStop: 'task_stop',
  task_create: 'task_create',
  TaskCreate: 'task_create',
  task_update: 'task_update',
  TaskUpdate: 'task_update',
  task_list: 'task_list',
  TaskList: 'task_list',

  // Team tools
  //
  // 日本語
  // 画像生成ツールの名前
  team_create: 'team_create',
  TeamCreate: 'team_create',
  team_delete: 'team_delete',
  TeamDelete: 'team_delete',
  team_plan_approval: 'team_plan_approval',
  TeamPlanApproval: 'team_plan_approval',

  // Image generation tool
  //
  // 日本語
  // Omni のメディアツール
  image_gen: 'image_gen',
  ImageGen: 'image_gen',
  ImageGenTool: 'image_gen',

  // Omni media tools
  //
  // 日本語
  // Omni のメディアツール
  omni_downsample_image: 'omni_downsample_image',
  DownsampleImage: 'omni_downsample_image',
  omni_downscale_video: 'omni_downscale_video',
  DownscaleVideo: 'omni_downscale_video',
  omni_downsample_audio: 'omni_downsample_audio',
  DownsampleAudio: 'omni_downsample_audio',
  omni_extract_keyframes: 'omni_extract_keyframes',
  ExtractKeyframes: 'omni_extract_keyframes',
  omni_extract_audio: 'omni_extract_audio',
  ExtractAudio: 'omni_extract_audio',
  omni_clip_video: 'omni_clip_video',
  ClipVideo: 'omni_clip_video',
  omni_convert_image: 'omni_convert_image',
  ConvertImage: 'omni_convert_image',
  omni_transcribe_audio: 'omni_transcribe_audio',
  TranscribeAudio: 'omni_transcribe_audio',
  omni_clip_image: 'omni_clip_image',
  ClipImage: 'omni_clip_image',
  omni_clip_audio: 'omni_clip_audio',
  ClipAudio: 'omni_clip_audio',
  omni_caption_image: 'omni_caption_image',
  CaptionImage: 'omni_caption_image',
  omni_caption_audio: 'omni_caption_audio',
  CaptionAudio: 'omni_caption_audio',
  omni_ocr_image: 'omni_ocr_image',
  OcrImage: 'omni_ocr_image',
  omni_understand_video_segments: 'omni_understand_video_segments',
  UnderstandVideoSegments: 'omni_understand_video_segments',
  omni_recall_media_memory: 'omni_recall_media_memory',
  RecallMediaMemory: 'omni_recall_media_memory',

  // Tool search tool
  //
  // 日本語
  // ツールを検索するツール
  tool_search: 'tool_search',
  ToolSearch: 'tool_search',
  ToolSearchTool: 'tool_search',

  // Deferred-tool invocation bridge
  //
  // 日本語
  // 遅延読み込みツールを呼び出すためのブリッジ
  tool_call: 'tool_call',
  ToolCall: 'tool_call',
  ToolCallTool: 'tool_call',

  // Structured output (synthetic --json-schema contract)
  //
  // 日本語
  // 構造化出力（`--json-schema` の契約を表す合成ツール）。
  structured_output: 'structured_output',
  StructuredOutput: 'structured_output',

  // Worktree tools
  //
  // 日本語
  // Git ワークツリーを扱うツール
  enter_worktree: 'enter_worktree',
  EnterWorktree: 'enter_worktree',
  exit_worktree: 'exit_worktree',
  ExitWorktree: 'exit_worktree',

  // Workflow / artifact tools
  //
  // 日本語
  // ワークフローと成果物を扱うツール
  workflow: 'workflow',
  Workflow: 'workflow',
  artifact: 'artifact',
  Artifact: 'artifact',
  record_artifact: 'record_artifact',
  record_source: 'record_source',
  RecordSource: 'record_source',
  RecordArtifact: 'record_artifact',

  // Report Findings tool
  //
  // 日本語
  // Report Findings ツールの名前
  report_findings: 'report_findings',
  ReportFindings: 'report_findings',

  request_shutdown: 'request_shutdown',
  RequestShutdown: 'request_shutdown',

  // Display image tool
  //
  // 日本語
  // 画像表示ツールの名前
  display_image: 'display_image',
  DisplayImage: 'display_image',

  // Legacy edit tool name
  //
  // 日本語
  // 編集ツールの旧名
  replace: 'edit',
};

/**
 * Shell tool canonical names. These use command-style rule specifiers.
 *
 * 日本語
 * シェル系ツールの正規名です。コマンド形式のルール指定子を使います。
 */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'run_shell_command',
  'monitor',
]);

/**
 * File-reading tools — "Read" rules apply to all of these (best-effort).
 *
 * Per Claude Code docs: "Claude makes a best-effort attempt to apply Read rules
 * to all built-in tools that read files like Grep and Glob."
 *
 * 日本語
 * ファイルを読み取るツールです。"Read" ルールはこれらすべてに可能な範囲で適用されます。Claude Code の文書によると、Grep や Glob など、ファイルを読み取るすべての組み込みツールに Read ルールの適用を試みます。
 */
const READ_TOOLS = new Set([
  'read_file',
  'zoom_image',
  'grep_search',
  'glob',
  'list_directory',
]);

/**
 * File-editing tools — "Edit" rules apply to all of these.
 *
 * Per Claude Code docs: "Edit rules apply to all built-in tools that edit files."
 *
 * 日本語
 * ファイルを編集するツールです。"Edit" ルールはこれらすべてに適用されます。Claude Code の文書でも、Edit ルールはファイルを編集するすべての組み込みツールに適用されるとされています。
 */
const EDIT_TOOLS = new Set(['edit', 'write_file', 'notebook_edit']);

/**
 * WebFetch tools.
 *
 * 日本語
 * WebFetch 系のツール
 */
const WEBFETCH_TOOLS = new Set(['web_fetch']);

// ─────────────────────────────────────────────────────────────────────────────
// Tool name resolution & categorization
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ツール名の解決と分類

/**
 * Resolve a raw tool name or alias to its canonical name.
 * Returns the input unchanged if it is not in the alias map
 * (e.g. MCP tool names are kept as-is).
 *
 * 日本語
 * ツール名や別名を正規名に変換します。別名の対応表にない名前（MCP ツール名など）はそのまま返します。
 */
export function resolveToolName(rawName: string): string {
  return Object.hasOwn(TOOL_NAME_ALIASES, rawName)
    ? TOOL_NAME_ALIASES[rawName]!
    : rawName;
}

const TOOL_NAME_ALIASES_BY_CANONICAL: ReadonlyMap<string, readonly string[]> =
  (() => {
    const byCanonical = new Map<string, string[]>();
    for (const [alias, canonical] of Object.entries(TOOL_NAME_ALIASES)) {
      const aliases = byCanonical.get(canonical);
      if (aliases) {
        aliases.push(alias);
      } else {
        byCanonical.set(canonical, [alias]);
      }
    }
    return byCanonical;
  })();

/**
 * Every name that {@link resolveToolName} resolves to the given canonical tool
 * name, including Claude Code's names (`Bash`, `Read`, `Write`). Exact names
 * only: the meta-categories applied by {@link toolMatchesRuleToolName} (a
 * `Read` rule also covering `grep_search`, a `Bash` rule also covering
 * `monitor`) are not expanded here. Empty for a name the table does not know,
 * such as an MCP tool.
 *
 * 日本語
 * {@link resolveToolName} が指定の正規名に解決する名前をすべて返します。Claude Code の名前（`Bash`、`Read`、`Write`）も含みます。完全に一致する名前だけを返し、{@link toolMatchesRuleToolName} が適用する上位分類（`Read` が `grep_search` も含む、`Bash` が `monitor` も含むなど）の展開は行いません。MCP ツールなど対応表にない名前では空になります。
 */
export function getToolNameAliases(canonicalName: string): readonly string[] {
  return TOOL_NAME_ALIASES_BY_CANONICAL.get(canonicalName) ?? [];
}

/**
 * Determine the specifier kind for a given canonical tool name.
 * This tells the matching engine which algorithm to use for the specifier.
 *
 * 日本語
 * 正規化済みのツール名から指定子の種類を判定します。照合エンジンはこれに従ってアルゴリズムを選びます。
 */
export function getSpecifierKind(canonicalToolName: string): SpecifierKind {
  if (SHELL_TOOL_NAMES.has(canonicalToolName)) {
    return 'command';
  }
  if (READ_TOOLS.has(canonicalToolName) || EDIT_TOOLS.has(canonicalToolName)) {
    return 'path';
  }
  if (WEBFETCH_TOOLS.has(canonicalToolName)) {
    return 'domain';
  }
  return 'literal';
}

/**
 * Check whether a given tool (by canonical name) is covered by a rule's tool name,
 * taking meta-categories into account.
 *
 * "Read" → resolves to "read_file", but also covers zoom_image, grep_search,
 * glob, and list_directory
 * "Edit" → resolves to "edit", but also covers write_file
 * "Bash" → resolves to "run_shell_command", but also covers monitor
 * "Monitor" → resolves to "monitor" only; it does not cover shell
 *
 * 日本語
 * ツールの正規名がルールに記載されたツール名の範囲に入るかを、上位分類も考慮して確認します。
 * "Read" は "read_file" に解決し、zoom_image、grep_search、glob、list_directory も含みます。
 * "Edit" は "edit" に解決し、write_file も含みます。
 * "Bash" は "run_shell_command" に解決し、monitor も含みます。
 * "Monitor" は "monitor" のみに解決し、シェルは含みません。
 */
export function toolMatchesRuleToolName(
  ruleToolName: string,
  contextToolName: string,
): boolean {
  if (ruleToolName === contextToolName) {
    return true;
  }
  // "Read" → covers all READ_TOOLS
  //
  // 日本語
  // "Read" は READ_TOOLS の全ツールに適用されます。
  if (ruleToolName === 'read_file' && READ_TOOLS.has(contextToolName)) {
    return true;
  }
  // "Edit" → covers all EDIT_TOOLS
  //
  // 日本語
  // "Edit" は EDIT_TOOLS の全ツールに適用されます。
  if (ruleToolName === 'edit' && EDIT_TOOLS.has(contextToolName)) {
    return true;
  }
  // "Bash" (run_shell_command) → also covers monitor so that existing
  // `Bash(...)` allow rules are not silently bypassed by switching to
  // the monitor tool.  Monitor-only rules do NOT cover shell.
  //
  // 日本語
  // "Bash"（run_shell_command）は monitor も含めます。
  // monitor ツールに切り替えても、既存の `Bash(...)` の許可ルールが
  // 気付かないうちに適用外にならないようにするためです。Monitor 専用のルールにはシェルを含めません。
  if (ruleToolName === 'run_shell_command' && contextToolName === 'monitor') {
    return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule parsing
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ルールの解析

/**
 * Parse a raw permission rule string into a PermissionRule object.
 *
 * Supported formats:
 *   "ToolName"            → matches all invocations of the tool
 *   "ToolName(specifier)" → fine-grained matching via specifier
 *
 * Tool-specific specifier semantics:
 *   "Bash(git *)"               → shell command glob
 *   "Read(./secrets/**)"        → gitignore-style path match
 *   "Edit(/src/**\/*.ts)"        → gitignore-style path match
 *   "WebFetch(domain:x.com)"    → domain match
 *   "Agent(Explore)"            → subagent type literal match (alias for Task)
 *   "mcp__server__tool"         → MCP tool (no specifier needed)
 *
 * 日本語
 * 加工前の権限ルール文字列を PermissionRule オブジェクトに解析します。
 * 対応形式は、ツールの全呼び出しに一致する "ToolName" と、指定子で細かく照合する "ToolName(specifier)" です。
 * 上の例の指定子は、Bash ならシェルコマンドのグロブ、Read と Edit なら gitignore 形式のパス、WebFetch ならドメイン、Agent（Task の別名）ならサブエージェントの種類の文字列に一致させます。MCP ツールには指定子が不要です。
 */
export function parseRule(raw: string): PermissionRule {
  const trimmed = raw.trim();

  const openParen = trimmed.indexOf('(');

  if (openParen === -1) {
    // Simple tool name rule (no specifier)
    //
    // 日本語
    // ツール名だけで指定子を含まないルールです。
    const canonicalName = resolveToolName(trimmed);
    return {
      raw: trimmed,
      toolName: canonicalName,
    };
  }

  const toolPart = trimmed.substring(0, openParen).trim();

  if (!trimmed.endsWith(')')) {
    // Malformed: unbalanced parentheses — mark as invalid so it never matches.
    //
    // 日本語
    // 括弧の対応が取れていない不正な形式です。どの入力にも一致しないよう、無効とマークします。
    return { raw: trimmed, toolName: resolveToolName(toolPart), invalid: true };
  }

  let rawSpecifier = trimmed.substring(openParen + 1, trimmed.length - 1);
  const canonicalName = resolveToolName(toolPart);

  // Handle legacy `:*` suffix for command specifiers (deprecated, equivalent to ` *`)
  // e.g. "Bash(git:*)" → specifier becomes "git *"
  // Only applies to command-type specifiers to avoid interfering with key:value syntax
  //
  // 日本語
  // コマンド指定子の旧形式の接尾辞 `:*` を扱います。この形式は非推奨で、` *` と同等です。
  // たとえば "Bash(git:*)" の指定子は "git *" になります。
  // key:value 構文と干渉しないよう、コマンド型の指定子に限って適用します。
  const specifierKind = rawSpecifier
    ? getSpecifierKind(canonicalName)
    : undefined;
  if (specifierKind === 'command') {
    rawSpecifier = rawSpecifier.replace(/:(\*)/g, ' $1');
  }

  // For literal specifier kind, extract `key:value` param matchers.
  // Comma-separated: `Agent(coder,model:opus,type:*)` →
  //   specifier = "coder", toolParamMatchers = [{model,opus},{type,*}]
  //
  // 日本語
  // 文字列を完全一致させる種類の指定子から、`key:value` のパラメーター照合条件を取り出します。
  // `Agent(coder,model:opus,type:*)` のようにカンマ区切りで指定できます。
  // この例では指定子が "coder"、toolParamMatchers が [{model,opus},{type,*}] になります。
  let specifier: string | undefined = rawSpecifier;
  let toolParamMatchers:
    | Array<{ key: string; valuePattern: string }>
    | undefined;

  if (
    specifierKind === 'literal' &&
    !canonicalName.startsWith('mcp__') &&
    rawSpecifier.includes(':')
  ) {
    const parts = rawSpecifier.split(',').map((p) => p.trim());
    const plainParts: string[] = [];
    const matchers: Array<{ key: string; valuePattern: string }> = [];

    for (const part of parts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        const key = part.substring(0, colonIdx).trim();
        const valuePattern = part.substring(colonIdx + 1).trim();
        if (key && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
          if (valuePattern === '') {
            debugLogger.warn(
              `Empty valuePattern in rule "${trimmed}": key="${key}" will only match empty strings. Use "*" to match any value.`,
            );
          }
          matchers.push({ key, valuePattern });
          continue;
        } else if (key && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
          debugLogger.warn(
            `Invalid key "${key}" in rule "${trimmed}": keys must match /^[a-zA-Z_][a-zA-Z0-9_]*$/. Hyphens and dots are not supported.`,
          );
        }
      }
      plainParts.push(part);
    }

    if (matchers.length > 0) {
      toolParamMatchers = matchers;
      specifier = plainParts.join(',').trim() || undefined;
    }
  } else if (
    specifierKind !== 'literal' &&
    rawSpecifier.includes(':') &&
    !rawSpecifier.startsWith('domain:')
  ) {
    debugLogger.warn(
      `key:value syntax is only supported for literal-specifier tools (got ${specifierKind} for "${canonicalName}")`,
    );
  }

  return {
    raw: trimmed,
    toolName: canonicalName,
    specifier,
    specifierKind,
    toolParamMatchers,
  };
}

/**
 * Report a rule that parsed but will never match.
 *
 * Every consumer drops `invalid` rules, so a malformed `deny` or `ask` entry
 * protects nothing: the control the operator believes exists is absent. The
 * asymmetry is what makes this worth a terminal warning — a malformed `allow`
 * rule merely fails closed. `debugLogger.warn` reaches a file that is off in
 * default runs, so the same reason `tools.eager` reports its unusable entries
 * applies here.
 *
 * 日本語
 * 解析できても、どの入力にも一致しないルールを報告します。
 * すべての利用側が `invalid` のルールを除外するため、不正な `deny` や `ask` では、運用者が設定したつもりの保護が効きません。不正な `allow` の場合は許可が成立せず、安全側に倒れます。この非対称性があるため、端末への警告が必要です。`debugLogger.warn` のログファイルは既定では有効でないため、`tools.eager` が利用できない項目を端末で報告するのと同じ理由が当てはまります。
 */
export function warnDroppedPermissionRule(raw: string, kind?: string): void {
  // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where a dropped rule would otherwise be invisible
  console.warn(
    `[permissions] ignoring malformed ${kind ? `${kind} ` : ''}rule ` +
      `(unbalanced parentheses): ${raw} — it matches nothing, so it ` +
      `protects nothing. Balance the parentheses to make it take effect.`,
  );
}

/**
 * Parse an array of raw rule strings into PermissionRule objects,
 * silently skipping any empty entries.
 *
 * 日本語
 * 加工前のルール文字列の配列を PermissionRule オブジェクトの配列に解析します。空の項目は通知せずにスキップします。
 */
export function parseRules(raws: string[]): PermissionRule[] {
  return raws
    .filter((r) => r && r.trim())
    .map(parseRule)
    .map((r) => {
      if (r.invalid) {
        debugLogger.warn(
          `Ignoring malformed rule (unbalanced parentheses): ${r.raw}`,
        );
        warnDroppedPermissionRule(r.raw);
      }
      return r;
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// Minimum-scope rule generation
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// 適用範囲を最小にしたルールの生成

/**
 * Map from canonical tool names to the preferred display names used in
 * permission rule strings.
 *
 * Read tools all map to "Read" (meta-category) so a single rule covers the
 * entire family (read_file, zoom_image, grep_search, glob, list_directory).
 * Edit tools map to "Edit" (meta-category) covering edit + write_file.
 * Other tools use their individual display alias.
 *
 * 日本語
 * 正規ツール名を、権限ルールの文字列で優先して使う表示名に対応付けます。
 * 読み取り系はすべて上位分類の "Read" に対応付け、1つのルールで read_file、zoom_image、grep_search、glob、list_directory を対象にします。編集系は edit と write_file を含む上位分類の "Edit" に対応付けます。他のツールにはそれぞれの表示用別名を使います。
 */
const CANONICAL_TO_RULE_DISPLAY: Readonly<Record<string, string>> = {
  // Read meta-category
  //
  // 日本語
  // 読み取り系の上位分類
  read_file: 'Read',
  zoom_image: 'Read',
  grep_search: 'Read',
  glob: 'Read',
  list_directory: 'Read',
  // Edit meta-category
  //
  // 日本語
  // 編集系の上位分類
  edit: 'Edit',
  write_file: 'Edit',
  notebook_edit: 'Edit',
  // Shell
  //
  // 日本語
  // シェル系
  run_shell_command: 'Bash',
  // Monitor
  //
  // 日本語
  // モニター系
  monitor: 'Monitor',
  // Web
  //
  // 日本語
  // ウェブ系
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  read_mcp_resource: 'ReadMcpResource',
  // Agent / Skill
  //
  // 日本語
  // エージェントとスキル
  agent: 'Agent',
  skill: 'Skill',
  // Others
  //
  // 日本語
  // その他のツール
  save_memory: 'SaveMemory',
  todo_write: 'TodoList',
  lsp: 'Lsp',
  exit_plan_mode: 'ExitPlanMode',
  enter_plan_mode: 'EnterPlanMode',
};

/**
 * Get the human-friendly display name to use in a permission rule string
 * for a given canonical tool name.
 *
 * Falls back to the canonical name itself for unknown tools (e.g. MCP tools).
 *
 * 日本語
 * 権限ルールの文字列に使う、人が読みやすい表示名を正規ツール名から取得します。MCP ツールなど未知のツールでは、正規名をそのまま返します。
 */
export function getRuleDisplayName(canonicalToolName: string): string {
  return CANONICAL_TO_RULE_DISPLAY[canonicalToolName] ?? canonicalToolName;
}

/**
 * Tools whose parameter path points to a **file** (as opposed to a directory).
 *
 * For these tools the minimum-scope rule uses `path.dirname()` so the rule
 * covers the containing directory rather than a single file — e.g.
 *   zoom_image("/Users/alice/chart.png") → `Read(//Users/alice)`
 *
 * Directory-targeted tools (list_directory, grep_search, glob) already receive
 * a directory path, so they use it as-is.
 *
 * 日本語
 * パラメーターのパスがディレクトリではなくファイルを指すツールです。
 * 最小範囲のルールを作るときは `path.dirname()` を使い、ファイル個別ではなく、その親ディレクトリを対象にします。たとえば zoom_image("/Users/alice/chart.png") は `Read(//Users/alice)` になります。
 * ディレクトリを対象とする list_directory、grep_search、glob は最初からディレクトリのパスを受け取り、そのパスをそのまま使います。
 */
const FILE_TARGETED_TOOLS = new Set([
  'read_file',
  'zoom_image',
  'edit',
  'write_file',
  'notebook_edit',
]);

/**
 * Build minimum-scope permission rule strings from a permission check context.
 *
 * This is the **single, centralised** function for generating rules to be
 * persisted when a user selects "Always Allow".  Rules follow the format
 * `DisplayName(specifier)` where the specifier narrows the rule to the
 * minimum scope required by the current invocation.
 *
 * Specifier selection by tool category:
 *   - **path** tools (Read/Edit):
 *       File-targeted tools (read_file, zoom_image, edit, write_file) use the
 *       **parent directory** so the rule covers the whole directory, not a
 *       single file.
 *       Directory-targeted tools (grep, glob, ls) use the directory as-is.
 *       The `//` prefix denotes an absolute filesystem path in the rule grammar.
 *   - **domain** tools (WebFetch): `WebFetch(example.com)`
 *   - **command** tools (Bash): `Bash(command)` — note: Shell already generates
 *     its own fine-grained rules via `extractCommandRules`; this is a fallback.
 *   - **literal** tools (Skill/Task): `Skill(name)` / `Task(type)`
 *
 * If no specifier is available the rule falls back to the bare display name
 * (e.g. `Read`), which matches **all** invocations of that tool category.
 *
 *
 * 日本語
 * 権限判定のコンテキストから、適用範囲を最小にした権限ルール文字列を組み立てます。
 * ユーザーが「常に許可」を選んだ場合に保存するルールは、すべてこの関数で生成します。ルールは `DisplayName(specifier)` 形式で、指定子によって今回の呼び出しに必要な最小範囲に絞ります。
 * - パス（Read/Edit）。ファイルを対象とするツール（read_file、zoom_image、edit、write_file）には、ファイルを含むディレクトリ全体を許可範囲として使います。ディレクトリを対象とするツール（grep、glob、ls）は、そのパスをそのまま使います。ルール構文の接頭辞 `//` はファイルシステム上の絶対パスを示します。
 * - ドメイン（WebFetch）。`WebFetch(example.com)` の形式です。
 * - コマンド（Bash）。`Bash(command)` の形式です。Shell は通常 `extractCommandRules` で独自の細かいルールを生成し、ここではそのフォールバックとして扱います。
 * - 文字列の完全一致（Skill/Task）。`Skill(name)` または `Task(type)` の形式です。
 * 指定子が得られない場合は `Read` のように表示名だけを使い、その分類のツール呼び出しすべてに一致します。
 * @param ctx - The permission check context (built in coreToolScheduler L4).
 *
 * 権限判定のコンテキスト（coreToolScheduler の L4 で作成）
 * @returns Array of rule strings (usually a single element).
 *
 * ルール文字列の配列（通常は1件）
 */
export function buildPermissionRules(ctx: PermissionCheckContext): string[] {
  const canonicalName = resolveToolName(ctx.toolName);
  const displayName = getRuleDisplayName(canonicalName);
  const kind = getSpecifierKind(canonicalName);

  switch (kind) {
    case 'command':
      // Shell commands — fallback only; shell.ts provides its own rules via
      // extractCommandRules which are more granular (per-simple-command).
      //
      // 日本語
      // シェルコマンドの場合、ここはフォールバック専用です。shell.ts は
      // extractCommandRules で、単純コマンド単位のより細かいルールを生成します。
      if (ctx.command) {
        return [`${displayName}(${ctx.command})`];
      }
      return [displayName];

    case 'path':
      if (ctx.filePath) {
        // For file-targeted tools, scope to the containing directory;
        // for directory-targeted tools the path is already a directory.
        //
        // 日本語
        // ファイルを対象とするツールは、その親ディレクトリを範囲にします。
        // ディレクトリを対象とするツールでは、渡されたパスがすでにディレクトリです。
        const dirPath = FILE_TARGETED_TOOLS.has(canonicalName)
          ? path.dirname(ctx.filePath)
          : ctx.filePath;
        // Use the `//` prefix for absolute filesystem paths in rule grammar.
        // Append `/**` so the gitignore-style glob matches all files in the
        // directory recursively (picomatch uses `**` for recursive descent).
        // resolvePathPattern("//foo/**") → "/foo/**" — round-trips correctly.
        // A Windows dirPath carries no leading separator, so it needs both
        // slashes: persisting the bare `D:\proj/**` form left every "Always
        // Allow" rule unmatchable and re-prompted for the same directory
        // forever (#17802).
        //
        // 日本語
        // ルール構文では、ファイルシステム上の絶対パスに接頭辞 `//` を使います。
        // 末尾に `/**` を加え、gitignore 形式のグロブがディレクトリ内の
        // 全ファイルに再帰的に一致するようにします。picomatch は `**` で下位のディレクトリも照合します。
        // resolvePathPattern("//foo/**") は "/foo/**" を返すので、この形式で保存して元に戻せます。
        // Windows の dirPath には先頭の区切り文字がないため、
        // スラッシュが2つ必要です。接頭辞なしの `D:\proj/**` 形式で保存したときは、
        // 「常に許可」のルールが一つも一致せず、同じディレクトリについて
        // 確認が繰り返されていました（#17802）。
        const posixDir = toPosixPath(dirPath);
        const specifier =
          posixDir.startsWith('/') || isWindowsAbsolutePath(dirPath)
            ? `//${posixDir.replace(/^\/+/, '')}/**`
            : `${posixDir}/**`;
        return [`${displayName}(${specifier})`];
      }
      return [displayName];

    case 'domain':
      if (ctx.domain) {
        return [`${displayName}(${ctx.domain})`];
      }
      return [displayName];

    case 'literal':
    default: {
      // MCP tool names already encode server + tool identity.
      // Don't add specifiers or params — matchesRule rejects MCP rules
      // with specifiers, and existing MCP rules in user configs should
      // remain backward compatible.
      //
      // 日本語
      // MCP ツール名には、サーバーとツールの識別情報がすでに含まれています。
      // 指定子もパラメーターも追加しません。matchesRule は指定子付きの
      // MCP ルールを拒否し、既存のユーザー設定にある MCP ルールとの
      // 後方互換性を保つ必要があるためです。
      if (canonicalName.startsWith('mcp__')) {
        return [displayName];
      }

      const parts: string[] = [];
      if (ctx.specifier) parts.push(ctx.specifier);
      // Only serialize stable, identity-bearing params — not volatile content
      // like `prompt` or `query`, which would make rules invocation-specific
      // and could leak sensitive data into settings.json.
      //
      // 日本語
      // 変わらない識別用パラメーターだけを文字列化します。
      // `prompt` や `query` のように内容が変わる値を含めるとルールが呼び出しごとに変わり、
      // 機密データが settings.json に漏れるおそれもあります。
      const stableParamKeys = new Set(['model', 'subagent_type', 'skill']);
      if (ctx.toolParams) {
        for (const key of stableParamKeys) {
          const v = ctx.toolParams[key];
          if (typeof v === 'string' || typeof v === 'number') {
            // Skip values already represented by ctx.specifier
            //
            // 日本語
            // ctx.specifier ですでに表している値は飛ばします。
            if (ctx.specifier && String(v) === ctx.specifier) continue;
            parts.push(`${key}:${v}`);
          }
        }
      }
      if (parts.length > 0) return [`${displayName}(${parts.join(',')})`];
      return [displayName];
    }
  }
}

/**
 * Human-readable display names for permission rule categories.
 * Maps display name → verb phrase for use in "Always allow [verb phrase] in this project".
 *
 * 日本語
 * 権限ルールの分類ごとに、ユーザーに表示する読みやすい表記を定義します。「このプロジェクトでは［動作］を常に許可」で使うため、表示名を動詞句に対応付けます。
 */
const DISPLAY_NAME_TO_VERB: Readonly<Record<string, string>> = {
  Read: 'read files',
  Edit: 'edit files',
  Bash: 'run commands',
  Monitor: 'monitor commands',
  WebFetch: 'fetch from',
  WebSearch: 'search the web',
  Agent: 'use agent',
  Skill: 'use skill',
  SaveMemory: 'save memory',
  TodoList: 'write todos',
  Lsp: 'use LSP',
  ExitPlanMode: 'exit plan mode',
  EnterPlanMode: 'enter plan mode',
};

/**
 * Strip the glob suffix (e.g. `/**`) and the leading `//` from an absolute
 * path specifier so it reads cleanly in a UI label.
 *
 * `//Users/mochi/.qwen/**` → `/Users/mochi/.qwen/`
 * `/src/**`                → `src/`
 *
 * 日本語
 * UI のラベルで読みやすいよう、絶対パスを表す指定子から末尾のグロブ（`/**` など）と先頭の `//` を取り除きます。例のように、ディレクトリを示す末尾のスラッシュは残します。
 */
function cleanPathSpecifier(specifier: string): string {
  let cleaned = specifier;
  // Remove trailing glob patterns like /** or /*
  //
  // 日本語
  // 末尾のグロブパターン（/** や /* など）を取り除きます。
  cleaned = cleaned.replace(/\/\*\*$/, '/').replace(/\/\*$/, '/');
  // Convert rule grammar `//absolute` → `/absolute`
  //
  // 日本語
  // ルール構文の `//absolute` を `/absolute` に変換します。
  if (cleaned.startsWith('//')) {
    cleaned = cleaned.substring(1);
  }
  // Ensure trailing slash for directories
  //
  // 日本語
  // ディレクトリには末尾にスラッシュを付けます。
  if (!cleaned.endsWith('/')) {
    cleaned += '/';
  }
  return cleaned;
}

/**
 * Build a human-readable label describing what a set of permission rules allow.
 *
 * Used in "Always Allow" UI options to give users a clear, natural-language
 * description instead of raw rule syntax.
 *
 * Examples:
 *   `["Read(//Users/mochi/.qwen/**)"]`  → `"read files in /Users/mochi/.qwen/"`
 *   `["Bash(git *)"]`                    → `"run 'git *' commands"`
 *   `["WebFetch(github.com)"]`            → `"fetch from github.com"`
 *   `["Read"]`                            → `"read files"`
 *
 *
 * 日本語
 * 一連の権限ルールが許可する操作を、読みやすいラベルにします。「常に許可」の UI オプションで、ルールの構文をそのまま表示する代わりに、許可する操作を自然な言葉で伝えます。上の例は、ディレクトリのファイルを読む、対象のコマンドを実行する、ドメインから取得する、またはファイルを読む、という表示になります。
 * @param rules - Array of rule strings from buildPermissionRules()
 *
 * buildPermissionRules() が返したルール文字列の配列
 * @returns A human-readable description string
 *
 * 読みやすい説明文字列
 */
export function buildHumanReadableRuleLabel(rules: string[]): string {
  if (!rules.length) return '';

  const parts: string[] = [];
  for (const rule of rules) {
    // Parse "DisplayName(specifier)" or bare "DisplayName"
    //
    // 日本語
    // "DisplayName(specifier)" または表示名だけの "DisplayName" を解析します。
    const parenIdx = rule.indexOf('(');
    if (parenIdx === -1) {
      // Bare rule like "Read" or "Bash"
      //
      // 日本語
      // "Read" や "Bash" のように、指定子のないルールです。
      const verb = DISPLAY_NAME_TO_VERB[rule] ?? rule.toLowerCase();
      parts.push(verb);
      continue;
    }

    const displayName = rule.substring(0, parenIdx);
    const specifier = rule.substring(parenIdx + 1, rule.length - 1); // strip parens（括弧を取り除きます。）
    const verb = DISPLAY_NAME_TO_VERB[displayName] ?? displayName.toLowerCase();

    const canonicalName = Object.entries(CANONICAL_TO_RULE_DISPLAY).find(
      ([, v]) => v === displayName,
    )?.[0];
    const kind = canonicalName ? getSpecifierKind(canonicalName) : 'literal';

    switch (kind) {
      case 'path': {
        const cleanPath = cleanPathSpecifier(specifier);
        parts.push(`${verb} in ${cleanPath}`);
        break;
      }
      case 'command': {
        const cmdVerb = DISPLAY_NAME_TO_VERB[displayName] ?? 'run';
        // Extract just the verb word (e.g. "run commands" → "run", "monitor commands" → "monitor")
        //
        // 日本語
        // 動詞の部分だけを抽出します。たとえば "run commands" なら "run"、"monitor commands" なら "monitor" です。
        const verbWord = cmdVerb.split(' ')[0]!;
        parts.push(`${verbWord} '${specifier}' commands`);
        break;
      }
      case 'domain':
        parts.push(`${verb} ${specifier}`);
        break;
      case 'literal':
      default:
        parts.push(`${verb} "${specifier}"`);
        break;
    }
  }

  return parts.join(', ');
}

// ─────────────────────────────────────────────────────────────────────────────
// Shell command matching
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// シェルコマンドの照合

/**
 * Shell operator tokens that act as command boundaries.
 * Ordered by length (longest first) for correct multi-char operator detection.
 *
 * 日本語
 * コマンドの境界として扱うシェル演算子のトークンです。複数文字の演算子を正しく検出できるよう、長い順に並べています。
 */
const SHELL_OPERATORS = ['&&', '||', ';;', '|&', '|', ';', '&', '\n'];

/**
 * The characters bash's lexer treats as whitespace (space, tab and newline —
 * `whitespace(c)` in bash's `parse.y`). These coincide with bash's default
 * `IFS`, but `IFS` is not what matters here: operator adjacency is decided by
 * the lexer, so this list must not be widened to follow a custom `IFS` —
 * doing so re-joins `>\r&`-style payloads into one segment.
 *
 * JavaScript's `\s` also matches `\r`, `\v`, `\f`, `\u00a0` and other
 * Unicode whitespace, none of which bash treats as separators — bash takes
 * such a character as part of the neighbouring word instead.
 *
 * 日本語
 * Bash の字句解析器が空白と見なす文字（スペース、タブ、改行）です。Bash の `parse.y` の `whitespace(c)` に対応します。これらは Bash の既定の `IFS` と同じですが、演算子同士の隣接は字句解析器が判定します。変更された `IFS` に合わせて対象を広げると、上の例のような入力が再び1つの区間にまとめられてしまいます。
 * JavaScript の `\s` には `\r`、`\v`、`\f`、`\u00a0` などの Unicode の空白も含まれます。Bash はこれらを区切り文字として扱わず、隣接する単語の一部と見なします。
 */
const BASH_WORD_SEPARATORS = [' ', '\t', '\n'];

/**
 * Trim only the whitespace bash's lexer discards, leaving characters bash
 * treats as ordinary word characters in place.
 *
 * `String.prototype.trim` also strips `\r`, `\v`, `\f` and `\u00a0`, so
 * trimming a segment with it deletes a redirection target (or the tail of one)
 * made of those characters, and the virtual write op disappears from a verdict
 * that was a `deny` (#11865).
 *
 * 日本語
 * Bash の字句解析器が取り除く空白だけを除去し、通常の単語に含まれる文字は残します。
 * `String.prototype.trim` は `\r`、`\v`、`\f`、`\u00a0` も取り除くため、区間の整形に使うと、そうした文字で構成されたリダイレクト先やその末尾が消えます。その結果、`deny` になるはずの判定から仮想の書き込み操作が消えてしまいます（#11865）。
 */
function trimBashWordSeparators(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && BASH_WORD_SEPARATORS.includes(text[start]!)) {
    start++;
  }
  while (end > start && BASH_WORD_SEPARATORS.includes(text[end - 1]!)) {
    end--;
  }
  return text.slice(start, end);
}

/**
 * Count the consecutive backslashes immediately before `index`.
 *
 * An odd count means the character at `index` is itself escaped, so it is a
 * literal rather than a shell metacharacter.
 *
 * 日本語
 * `index` の直前に連続するバックスラッシュの数を数えます。奇数なら `index` の文字はエスケープされ、シェルの特殊文字ではなくリテラルとして扱われます。
 */
function precedingBackslashCount(command: string, index: number): number {
  let count = 0;
  for (let k = index - 1; k >= 0 && command[k] === '\\'; k--) {
    count++;
  }
  return count;
}

/**
 * Whether the `&` at `index` is the async (background) operator rather than
 * part of a redirection.
 *
 * `&&` and `|&` never reach here — they are longer, so they match first — which
 * leaves three forms to exclude: `&>` and `&>>` redirect both streams, and
 * `>&` / `<&` duplicate a descriptor (`2>&1`, `>&2`). Confirmed against bash:
 * `echo hi &> out` writes the file and backgrounds nothing, while
 * `echo one & echo two` really does run two commands.
 *
 * The backward scan is escape-aware, and has to be: `\>` is a literal `>`
 * argument, not a redirection, so `echo a \> & rm -rf /` really does background
 * the `echo` and then run the `rm`. Reading that `\>` as a redirection would
 * keep both halves in one segment and let the `echo`'s allow rule cover the
 * `rm`.
 *
 * The scan skips only {@link BASH_WORD_SEPARATORS}: with `\s` it also skipped
 * `\r`/`\v`/`\f`/`\u00a0`, which bash treats as ordinary word characters, so
 * `echo x >\r& rm -rf /` collapsed into one segment whose `echo x` allow rule
 * covered the `rm` (#11851).
 *
 * 日本語
 * `index` の `&` がリダイレクトの一部か、非同期（バックグラウンド）演算子かを判定します。
 * `&&` と `|&` は長い方から先に照合するため、ここには到達しません。除外すべき残りの形は、両方のストリームをリダイレクトする `&>` と `&>>`、記述子を複製する `>&` と `<&` です。上の例を Bash で確認すると、リダイレクトはファイルに書き込み何もバックグラウンドに移さず、非同期演算子ではコマンドが2つ実行されます。
 * 逆向きの走査ではエスケープを考慮します。`\>` はリテラルの `>` 引数なので、例にある `&` は echo をバックグラウンドで実行し、次のコマンドも実行されます。ここで誤ってリダイレクトと判断すると、両側が同じ区間に残り、echo の許可ルールが次のコマンドにも及びます。
 * 走査で飛ばすのは {@link BASH_WORD_SEPARATORS} のみです。`\s` は Bash が通常の単語の文字として扱う `\r`、`\v`、`\f`、`\u00a0` まで飛ばすため、最後の例では区間が1つになり、`echo x` の許可ルールが後続のコマンドにも及んでいました（#11851）。
 */
function isAsyncOperator(command: string, index: number): boolean {
  if (command[index + 1] === '>') {
    return false;
  }
  for (let j = index - 1; j >= 0; j--) {
    const ch = command[j]!;
    if (BASH_WORD_SEPARATORS.includes(ch)) {
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Escaped, so a literal argument and the `&` still backgrounds.
      //
      // 日本語
      // エスケープされているためリテラルの引数となり、`&` はバックグラウンド実行の演算子のままです。
      return precedingBackslashCount(command, j) % 2 === 1;
    }
    return true;
  }
  return true;
}

/**
 * A trailing CR that is the *whole* redirection target of the segment, as in
 * the `>\r` of `cat >\r\necho hi`. The operator list mirrors the one the op
 * extractor uses (`shell-semantics.ts`).
 *
 * Such a CR is not a line-ending artefact: bash names the file `\r`, so
 * dropping it with the CRLF loses the write and leaves the bare operator in the
 * positional args, where `looksLikePath('>')` turns it into a spurious
 * `read_file '<cwd>/>'`. A CR after a real word (`echo x >out\r\n`) is not this
 * shape and is still dropped as a line ending.
 *
 * 日本語
 * 上の例のように、区間末尾の CR がリダイレクト先の全体を構成する場合を扱います。演算子の一覧は shell-semantics.ts の操作抽出処理と揃えています。
 * この CR は改行コードの一部ではありません。Bash はファイル名を `\r` として扱うため、CRLF と一緒に削除すると書き込み先が消え、位置引数に演算子だけが残ります。その結果、`looksLikePath('>')` が誤って `read_file '<cwd>/>'` を作ります。実際の単語の後にある CR はこの形に該当しないため、これまでどおり改行の一部として除去します。
 */
const CR_IS_WHOLE_REDIRECT_TARGET =
  // `>|` / `N>|` before the bare `>` alternatives: `cat >|\r\necho hi` names the
  // file `\r` exactly as `>` does, and missing it dropped the target while
  // leaving `>|` behind as a positional, which became a pseudo-operation.
  //
  // 日本語
  // `>|` と `N>|` は単独の `>` の候補より先に調べます。上の `>|` を使ったコマンドは、
  // `>` と同様に正確に `\r` というファイル名を指定しています。これを見落とすと対象を削除し、
  // 位置引数に残った `>|` から架空の操作を作ってしまいます。
  /(^|[ \t])(?:<<-?|[12]?>\||1>>|1>|>>|>|2>>|2>|&>>|&>|<)\r$/;

/**
 * One segment of a compound command, together with the operator that ended it.
 *
 * 日本語
 * 複合コマンドの1区間と、その区間を終わらせた演算子です。
 */
export interface CompoundCommandSegment {
  /** The trimmed simple command. （前後の空白を取り除いた単純コマンドです。） */
  command: string;
  /**
   * The operator that terminated this segment, or `''` when the segment ran to
   * the end of the input. Lets callers tell a foreground segment from one the
   * shell runs in a subshell (`&`).
   *
   * 日本語
   * 区間を終わらせた演算子です。入力の末尾まで続いた場合は `''` です。呼び出し元は、フォアグラウンドで実行する区間と、シェルがサブシェルで実行する区間（`&`）を区別できます。
   */
  terminator: string;
}

/**
 * Split a compound shell command into its individual simple commands, keeping
 * the operator that terminated each one.
 *
 * See {@link splitCompoundCommand} for the string-only form and for examples;
 * this is the same split, and that function is a projection of this one.
 *
 * Scanned twice and split wherever either scan finds an operator: comments,
 * backtick bodies and heredocs are not modelled, and quotes inside them can
 * fool bash's backslash reading where the pre-fix reading still splits.
 *
 * 日本語
 * 複合シェルコマンドを個々の単純コマンドに分割し、それぞれを終わらせた演算子を保持します。
 * コマンド文字列だけを返す形式と例は {@link splitCompoundCommand} を参照してください。分割の結果は同じで、その関数はここで得た区間から文字列だけを返します。
 * 2通りの方法で走査し、いずれかが演算子を見つけた箇所で分割します。コメント、バッククォートの中身、ヒアドキュメントは解析対象外なので、その内部の引用符が Bash 式のバックスラッシュ解釈に影響し、修正前の読み方でしか分割できない場合があります。
 */
export function splitCompoundCommandSegments(
  command: string,
): CompoundCommandSegment[] {
  // The two readings differ only at a backslash, so one scan is enough without.
  //
  // 日本語
  // 2通りの読み方の差はバックスラッシュだけです。含まれていなければ走査は 1 回で済みます。
  const boundaries = command.includes('\\')
    ? [
        ...findOperatorBoundaries(command, 'bash'),
        ...findOperatorBoundaries(command, 'escape-everywhere'),
      ].sort((a, b) => a.start - b.start)
    : findOperatorBoundaries(command, 'bash');

  const segments: CompoundCommandSegment[] = [];
  let lastSplit = 0;
  for (const { start, end, operator } of boundaries) {
    if (start < lastSplit) {
      continue;
    }
    // bash reads a CRLF's `\r` as part of the last word, but it is dropped here
    // as a line ending unless it is the whole redirection target of the line.
    // A lone `\r` is a bash word character and stays.
    //
    // 日本語
    // Bash は CRLF の `\r` を最後の単語の一部として読みますが、ここでは
    // 行のリダイレクト先がその文字だけの場合を除き、改行として取り除きます。
    // 単独の `\r` は Bash では単語の一部なので、そのまま残します。
    const raw = command.substring(lastSplit, start);
    const dropsLineEndingCR =
      operator === '\n' && !CR_IS_WHOLE_REDIRECT_TARGET.test(raw);
    const segment = trimBashWordSeparators(
      dropsLineEndingCR ? raw.replace(/\r$/, '') : raw,
    );
    if (segment) {
      segments.push({ command: segment, terminator: operator });
    }
    lastSplit = end;
  }

  // Add the last segment
  //
  // 日本語
  // 最後の区間を追加します。
  const lastSegment = trimBashWordSeparators(command.substring(lastSplit));
  if (lastSegment) {
    segments.push({ command: lastSegment, terminator: '' });
  }

  return segments;
}

interface OperatorBoundary {
  start: number;
  end: number;
  operator: string;
}

type BackslashReading = 'bash' | 'escape-everywhere';

function findOperatorBoundaries(
  command: string,
  reading: BackslashReading,
): OperatorBoundary[] {
  const boundaries: OperatorBoundary[] = [];
  let inSingle = false;
  let inDouble = false;
  let inAnsiC = false;
  let dollarPending = false;
  let escaped = false;
  // Nesting depth of `$(( … ))` / `(( … ))`. Inside arithmetic a bare `&` is
  // bitwise AND, not the async operator, so `$(( FLAGS & MASK ))` is one word.
  //
  // 日本語
  // `$(( … ))` または `(( … ))` の入れ子の深さです。算術式の中の単独の `&` は
  // ビット単位の論理積なので、`$(( FLAGS & MASK ))` は1つの単語です。
  let arithmeticDepth = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const ansiCIntroducer: boolean = dollarPending;
    dollarPending = false;

    if (escaped) {
      escaped = false;
      continue;
    }
    // In bash a backslash is literal inside a plain `'…'` (so `'a\'` closes)
    // but escapes inside ANSI-C `$'…'` (so `$'a\''` closes at the third quote).
    //
    // 日本語
    // Bash の通常の単一引用符 `'…'` ではバックスラッシュはリテラルです。上の最初の例はそのまま閉じます。
    // ANSI-C 形式の `$'…'` ではエスケープに使われ、例では3つ目の引用符で閉じます。
    if (
      ch === '\\' &&
      (reading === 'escape-everywhere' || !(inSingle && !inAnsiC))
    ) {
      // `$\⏎'…'` is still ANSI-C, so the pending `$` survives a continuation.
      //
      // 日本語
      // 上の行継続を含む形式も ANSI-C 形式なので、保留中の `$` を行継続の先まで持ち越します。
      if (command[i + 1] === '\n') {
        dollarPending = ansiCIntroducer;
        i++;
        continue;
      }
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inAnsiC = inSingle ? false : ansiCIntroducer;
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) {
      continue;
    }
    if (ch === '$') {
      // The second `$` of `$$` (the PID) cannot open `$'…'`.
      //
      // 日本語
      // `$$`（PID）の2つ目の `$` は `$'…'` の開始に使えません。
      dollarPending = !ansiCIntroducer;
      continue;
    }

    if (ch === '(' && command[i + 1] === '(') {
      arithmeticDepth++;
      i++;
      continue;
    }
    if (arithmeticDepth > 0 && ch === ')' && command[i + 1] === ')') {
      arithmeticDepth--;
      i++;
      continue;
    }

    // Check for shell operators (longest match first)
    //
    // 日本語
    // 最も長い候補から順にシェル演算子を探します。
    for (const op of SHELL_OPERATORS) {
      if (command.substring(i, i + op.length) !== op) {
        continue;
      }
      // A bare `&` bounds a command only when it is the async operator; its
      // other spellings belong to a redirection or to arithmetic, and stay in
      // the segment.
      //
      // 日本語
      // 単独の `&` がコマンドの境界になるのは非同期演算子の場合だけです。
      // 他の書き方ではリダイレクトか算術式に属し、
      // 同じ区間の中に残します。
      if (op === '&' && (arithmeticDepth > 0 || !isAsyncOperator(command, i))) {
        continue;
      }
      // `>|` is the clobber override, not a pipe: bash runs
      // `echo '{}' >| .qwen/settings.json` as ONE command that writes the
      // file. Splitting it here handed the permission path two segments and
      // neither carried the write, so a protected-path write went unseen.
      // An escaped `\>` is a literal argument, so the `|` after it still pipes.
      //
      // 日本語
      // `>|` は上書き禁止を無視するリダイレクト演算子です。
      // Bash は上の例を、指定ファイルに書き込む1つの
      // コマンドとして実行します。ここで分割すると権限判定に2つの区間が渡り、
      // どちらにも書き込みが現れず、保護対象のパスへの書き込みを見落とします。
      // エスケープした `\>` はリテラルの引数なので、その後の `|` はパイプとして働きます。
      if (
        (op === '|' || op === '|&') &&
        command[i - 1] === '>' &&
        precedingBackslashCount(command, i - 1) % 2 === 0
      ) {
        continue;
      }
      boundaries.push({ start: i, end: i + op.length, operator: op });
      i += op.length - 1; // -1 because the loop will i++（ループで i++ されるため、1 を引きます。）
      break;
    }
  }

  return boundaries;
}

/**
 * Split a compound shell command into its individual simple commands
 * by splitting on unquoted shell operators (&&, ||, ;, |, etc.).
 *
 * Returns an array of trimmed simple command strings.
 * For simple commands (no operators), returns a single-element array.
 *
 * Examples:
 *   "git status && rm -rf /"  → ["git status", "rm -rf /"]
 *   "ls -la | grep foo"      → ["ls -la", "grep foo"]
 *   "echo 'a && b'"          → ["echo 'a && b'"]  (inside quotes)
 *   "a && b || c"            → ["a", "b", "c"]
 *   "git status & rm -rf /"  → ["git status", "rm -rf /"]  (async operator)
 *   "build &> log.txt"       → ["build &> log.txt"]  (redirection, not async)
 *   "x=$(( a & b ))"         → ["x=$(( a & b ))"]  (arithmetic, not async)
 *
 * 日本語
 * 引用符の外にある `&&`、`||`、`;`、`|` などのシェル演算子で複合コマンドを分割し、個々の単純コマンドの前後の空白を取り除いた配列を返します。演算子のない単純コマンドでは、要素が1つの配列を返します。上の例では、引用符の内側の演算子や、リダイレクトまたは算術式の一部である `&` の位置では分割しません。非同期演算子の `&` の位置では分割します。
 */
export function splitCompoundCommand(command: string): string[] {
  const commands = splitCompoundCommandSegments(command).map(
    (segment) => segment.command,
  );
  return commands.length > 0 ? commands : [command];
}

/**
 * Match a shell command against a glob pattern.
 *
 * Key semantics (from Claude Code docs):
 *
 * 1. `*` wildcard can appear at any position (head, middle, tail).
 *
 * 2. **Word boundary rule**: A space before `*` enforces a word boundary.
 *    - `Bash(ls *)` matches `ls -la` but NOT `lsof`
 *    - `Bash(ls*)` matches both `ls -la` and `lsof`
 *
 * 3. **Shell operator awareness**: Patterns don't match across operator
 *    boundaries. We extract only the first simple command before matching.
 *
 * 4. Without `*`, uses prefix matching for backward compatibility.
 *    `Bash(git commit)` matches `git commit -m "test"`.
 *
 * 5. `Bash(*)` is equivalent to `Bash` and matches any command.
 *
 * 日本語
 * シェルコマンドをグロブパターンと照合します。Claude Code の文書に基づく規則は次のとおりです。
 * 1. ワイルドカード `*` は先頭、途中、末尾のどこにでも置けます。
 * 2. `*` の直前にスペースがあると、単語の境界に一致します。`Bash(ls *)` は `ls -la` に一致しますが、`lsof` には一致しません。`Bash(ls*)` は両方に一致します。
 * 3. パターンをシェル演算子の境界を越えて照合しません。先頭の単純コマンドだけを取り出して照合します。
 * 4. `*` がない場合は後方互換性のため、接頭辞一致を使います。`Bash(git commit)` は `git commit -m "test"` に一致します。
 * 5. `Bash(*)` は `Bash` と同等で、任意のコマンドに一致します。
 */
export function matchesCommandPattern(
  pattern: string,
  command: string,
): boolean {
  // This function matches a single pattern against a single simple command.
  // Compound command splitting is handled by the caller (PermissionManager).
  //
  // 日本語
  // この関数は1つのパターンを1つの単純コマンドと照合します。
  // 複合コマンドの分割は呼び出し元の PermissionManager が扱います。
  const normalizedCommand = stripLeadingVariableAssignments(command);

  // Special case: lone `*` matches any single command
  //
  // 日本語
  // `*` だけの場合は特別扱いし、任意の単純コマンドに一致させます。
  if (pattern === '*') {
    return true;
  }

  if (!pattern.includes('*')) {
    // No wildcards: prefix matching (backward compat).
    // "git commit" matches "git commit" and "git commit -m test"
    // but NOT "gitcommit".
    //
    // 日本語
    // ワイルドカードがなければ、後方互換性のため接頭辞で照合します。
    // "git commit" は "git commit" と "git commit -m test" に一致しますが、
    // "gitcommit" には一致しません。
    return (
      normalizedCommand === pattern ||
      normalizedCommand.startsWith(pattern + ' ')
    );
  }

  // Build regex from glob pattern with word-boundary semantics.
  //
  // We walk through the pattern character by character, building a regex.
  // When we encounter `*`:
  //   - If preceded by a space: the space acts as a word boundary before `.*`
  //   - If preceded by non-space (or at start): `.*` with no boundary constraint
  //
  // 日本語
  // グロブパターンから、単語境界の規則を反映した正規表現を組み立てます。
  //
  // パターンを1文字ずつ調べて正規表現を構成します。
  // `*` に達したときの処理は、直前の文字で決まります。
  // - 直前がスペースなら、`.*` の手前のスペースを単語境界として扱います。
  // - 直前がスペース以外か先頭なら、境界の制約を付けずに `.*` を使います。

  let regex = '^';
  let pos = 0;

  while (pos < pattern.length) {
    const starIdx = pattern.indexOf('*', pos);
    if (starIdx === -1) {
      // No more wildcards; rest is literal, then allow trailing args
      //
      // 日本語
      // 残りにワイルドカードがなければ、リテラルとして扱い、その後に引数が続くことを許可します。
      regex += escapeRegex(pattern.substring(pos));
      break;
    }

    // Add literal part before the `*`
    //
    // 日本語
    // `*` より前のリテラル部分を追加します。
    const literalBefore = pattern.substring(pos, starIdx);

    if (starIdx > 0 && pattern[starIdx - 1] === ' ') {
      // Word-boundary wildcard: "ls *"
      // The literal includes the trailing space. The `*` matches
      // anything after that space (including empty = just "ls").
      // But the key insight: "ls " was already committed, so
      // `ls` alone without a trailing space should also match.
      //
      // Rewrite: literal without trailing space + (space + anything | end)
      //
      // 日本語
      // 単語境界のあるワイルドカードの例は "ls *" です。
      // リテラルには末尾のスペースが含まれます。`*` は
      // スペース以降の任意の内容に一致し、空の場合は "ls" だけでも一致します。
      // すでに "ls " を正規表現に加えている点に注意します。
      // 末尾のスペースを持たない `ls` 単体も一致させる必要があります。
      //
      // 末尾のスペースを除いたリテラルに、スペースと任意の文字列、または文字列の末尾を続ける形式に書き換えます。
      const literalWithoutTrailingSpace = literalBefore.slice(0, -1);
      regex += escapeRegex(literalWithoutTrailingSpace);
      regex += '( .*)?';
    } else {
      // No word boundary: "ls*" → `ls` followed by anything
      //
      // 日本語
      // 単語境界がない "ls*" は、`ls` の後に任意の文字列が続く形に一致します。
      regex += escapeRegex(literalBefore);
      regex += '.*';
    }

    pos = starIdx + 1;
  }

  // If the pattern does NOT end with `*`, the regex already matches exactly.
  // If it does end with `*`, the trailing `.*` handles it.
  //
  // 日本語
  // パターンの末尾が `*` でなければ、組み立てた正規表現がすでに完全一致を表します。
  // 末尾が `*` なら、末尾の `.*` で処理します。
  regex += '$';

  try {
    return new RegExp(regex, 's').test(normalizedCommand);
  } catch {
    return normalizedCommand === pattern;
  }
}

/**
 * Match a glob pattern against a value using linear-time greedy matching.
 * `*` matches any substring (including empty). Case-insensitive to match
 * the convention used by matchesDomainPattern. No regex involved — avoids
 * ReDoS risk from catastrophic backtracking on multi-wildcard patterns.
 *
 * 日本語
 * グロブパターンと値を線形時間の貪欲法で照合します。`*` は空の文字列を含む任意の部分文字列に一致します。matchesDomainPattern の慣例に合わせ、大文字と小文字は区別しません。正規表現を使わず、複数のワイルドカードを含むパターンでの極端なバックトラッキングによる ReDoS のリスクを避けます。
 */
function matchesParamValuePattern(pattern: string, value: string): boolean {
  const normalizedPattern = pattern.toLowerCase();
  const normalizedValue = value.toLowerCase();

  if (normalizedPattern === '*') {
    return true;
  }
  if (!normalizedPattern.includes('*')) {
    return normalizedValue === normalizedPattern;
  }

  const segments = normalizedPattern.split('*');
  let pos = 0;

  // First segment must match at the start
  //
  // 日本語
  // 最初の区間は文字列の先頭に一致する必要があります。
  if (segments[0]!.length > 0) {
    if (!normalizedValue.startsWith(segments[0]!)) {
      return false;
    }
    pos = segments[0]!.length;
  }

  // Middle segments: find next occurrence greedily
  //
  // 日本語
  // 中間の区間は、次に合う箇所を貪欲法で探します。
  for (let i = 1; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (seg.length === 0) continue;
    const idx = normalizedValue.indexOf(seg, pos);
    if (idx === -1) {
      return false;
    }
    pos = idx + seg.length;
  }

  // Last segment must match at the end
  //
  // 日本語
  // 最後の区間は文字列の末尾に一致する必要があります。
  const last = segments[segments.length - 1]!;
  if (last.length > 0) {
    if (normalizedValue.length - pos < last.length) {
      return false;
    }
    return normalizedValue.endsWith(last);
  }

  return true;
}

/**
 * Evaluate all param matchers against the given toolParams.
 * Returns true if all matchers pass, false otherwise.
 * Shared between MCP and standard matching branches.
 *
 * 日本語
 * 渡された toolParams に対して、すべてのパラメーター照合条件を評価します。すべてを満たすなら true、そうでなければ false を返します。MCP 用と標準の照合処理で共用します。
 */
function evaluateParamMatchers(
  matchers: Array<{ key: string; valuePattern: string }>,
  toolParams: Record<string, unknown> | undefined,
  ruleRaw: string,
): boolean {
  if (!toolParams) {
    debugLogger.debug(`Param matcher rule "${ruleRaw}" skipped: no toolParams`);
    return false;
  }
  for (const matcher of matchers) {
    if (!Object.hasOwn(toolParams, matcher.key)) {
      debugLogger.debug(
        `Param matcher failed: rule="${ruleRaw}" key=${matcher.key} expected="${matcher.valuePattern}" actual=missing`,
      );
      return false;
    }
    const actualValue = toolParams[matcher.key];
    if (actualValue === undefined || actualValue === null) {
      debugLogger.debug(
        `Param matcher failed: rule="${ruleRaw}" key=${matcher.key} expected="${matcher.valuePattern}" actual=null/undefined`,
      );
      return false;
    }
    if (typeof actualValue !== 'string' && typeof actualValue !== 'number') {
      debugLogger.debug(
        `Param matcher skipped: rule="${ruleRaw}" key=${matcher.key} value is ${typeof actualValue}`,
      );
      return false;
    }
    const actualStr = String(actualValue);
    if (!matchesParamValuePattern(matcher.valuePattern, actualStr)) {
      debugLogger.debug(
        `Param matcher failed: rule="${ruleRaw}" key=${matcher.key} expected="${matcher.valuePattern}" actual="${actualStr}"`,
      );
      return false;
    }
  }
  return true;
}

/**
 * Escape special regex characters.
 *
 * 日本語
 * 正規表現の特殊文字をエスケープします。
 */
function escapeRegex(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

const ENV_ASSIGNMENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripLeadingVariableAssignments(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return trimmed;
  }

  try {
    const tokens: string[] = [];

    for (const token of parse(trimmed)) {
      if (typeof token === 'string') {
        tokens.push(token);
      } else if (
        token &&
        typeof token === 'object' &&
        'op' in token &&
        typeof token.op === 'string'
      ) {
        tokens.push(token.op);
      }
    }

    let firstCommandToken = 0;
    while (
      firstCommandToken < tokens.length &&
      ENV_ASSIGNMENT_REGEX.test(tokens[firstCommandToken]!)
    ) {
      firstCommandToken++;
    }

    return tokens.slice(firstCommandToken).join(' ');
  } catch {
    return trimmed;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// File path matching (gitignore-style)
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ファイルパスの照合（gitignore 形式）

/**
 * Resolve a path pattern from a permission rule specifier to an absolute
 * glob pattern for matching.
 *
 * Path pattern prefixes (from Claude Code docs):
 *
 * | Prefix    | Meaning                           | Example                      |
 * |-----------|-----------------------------------|------------------------------|
 * | `//path`  | Absolute from filesystem root      | `//Users/alice/secrets/**`   |
 * | `~/path`  | Relative to home directory         | `~/Documents/*.pdf`          |
 * | `/path`   | Relative to project root           | `/src/**\/*.ts`               |
 * | `./path`  | Relative to current working dir    | `./secrets/**`               |
 * | `path`    | Relative to current working dir    | `*.env`                      |
 *
 * WARNING: `/Users/alice/file` is NOT an absolute path — it's relative to
 * the project root. Use `//Users/alice/file` for absolute paths.
 *
 * On Windows an absolute path keeps its drive letter: `D:/dir/**`,
 * `D:\dir/**` and `//D:/dir/**` all resolve to `D:/dir/**`.
 *
 * 日本語
 * 権限ルールの指定子からパスのパターンを解決し、照合に使う絶対グロブにします。
 * Claude Code の文書に基づき、`//path` はファイルシステムのルートからの絶対パス、`~/path` はホームディレクトリからの相対パス、`/path` はプロジェクトルートからの相対パスです。`./path` と `path` は現在の作業ディレクトリからの相対パスです。
 * `/Users/alice/file` はプロジェクトルートからの相対パスです。ファイルシステム上の絶対パスには `//Users/alice/file` を使います。
 * Windows の絶対パスではドライブ文字を保持し、上の3つの表記はいずれも `D:/dir/**` に解決します。
 */
export function resolvePathPattern(
  specifier: string,
  projectRoot: string,
  cwd: string,
): string {
  if (specifier.startsWith('//')) {
    // Absolute path from filesystem root: `//path` → `/path`
    // `//D:/dir/**` → `D:/dir/**`, not `/D:/dir/**` (#17802).
    //
    // 日本語
    // ファイルシステムのルートからの絶対パスです。`//path` を `/path` に変換します。
    // `//D:/dir/**` は `D:/dir/**` に解決し、ドライブ文字の前のスラッシュは取り除きます（#17802）。
    return dropSlashBeforeDriveLetter(toPosixPath(specifier.substring(1)));
  }

  if (specifier.startsWith('~/')) {
    // Relative to home directory
    // Normalize homedir to forward slashes for cross-platform picomatch compatibility
    //
    // 日本語
    // ホームディレクトリからの相対パスです。
    // picomatch がどのプラットフォームでも扱えるよう、ホームディレクトリの区切りをスラッシュに正規化します。
    return toPosixPath(path.join(os.homedir(), specifier.substring(2)));
  }

  if (specifier.startsWith('/')) {
    // Relative to project root (NOT absolute!)
    //
    // 日本語
    // プロジェクトルートからの相対パスです。
    return toPosixPath(path.join(projectRoot, specifier.substring(1)));
  }

  if (specifier.startsWith('./')) {
    // Relative to current working directory
    //
    // 日本語
    // 現在の作業ディレクトリからの相対パスです。
    return toPosixPath(path.join(cwd, specifier.substring(2)));
  }

  // Already rooted: joining it onto cwd would yield `<cwd>/D:/dir/**`, which
  // matches no file (#17802).
  //
  // 日本語
  // すでにルートを含むパスです。cwd を結合すると `<cwd>/D:/dir/**` になり、
  // どのファイルにも一致しません（#17802）。
  if (isWindowsAbsolutePath(specifier)) {
    return toPosixPath(specifier);
  }

  // No prefix: relative to current working directory
  //
  // 日本語
  // 接頭辞がなければ、現在の作業ディレクトリからの相対パスです。
  return toPosixPath(path.join(cwd, specifier));
}

/**
 * Placeholder for the characters JavaScript's `.` does not match, substituted
 * before a string reaches picomatch. See {@link neutralizeLineTerminators}.
 *
 * 日本語
 * JavaScript の `.` に一致しない文字の置換に使う記号です。文字列を picomatch に渡す前に差し替えます。{@link neutralizeLineTerminators} を参照してください。
 */
const LINE_TERMINATOR_PLACEHOLDER = '\u0001';

/**
 * Substitute the four JS line terminators — `\r`, `\n`, `\u2028` and `\u2029` —
 * with a length-preserving placeholder before handing a string to picomatch.
 *
 * picomatch compiles `**` to a `.`-based body, so without this a path ending in
 * a line terminator misses every `**` pattern: `/project/out\r` does not match
 * `/project/**`. Bash keeps a lone CR as an ordinary word character, so a
 * redirection target can legitimately end in one (`printf 'echo x >out\r' >
 * s.sh && bash s.sh` creates a file named `out\r`), and the miss silently
 * turned a `deny` into an `allow` (#11865).
 *
 * It is applied to the pattern and to the candidate alike, so the matcher stays
 * symmetric: `matchesPathPattern` has exactly one non-test caller,
 * `matchesRule`, which the permission manager consults for deny, ask and allow
 * rules alike, and a one-sided substitution would turn every allow rule into a
 * grant for line-terminator-bearing paths. The placeholder is not `/`, so `*`
 * still cannot cross a directory boundary.
 *
 * 日本語
 * picomatch に文字列を渡す前に、JavaScript の4種類の改行文字（`\r`、`\n`、`\u2028`、`\u2029`）を、文字列長を変えない代替記号に置き換えます。
 * picomatch は `**` を `.` に基づくパターンへ変換します。これを行わないと、`/project/out\r` が `/project/**` に一致しないように、改行文字で終わるパスはすべての `**` パターンから外れます。Bash は単独の CR を普通の単語の文字として残すので、そのようなリダイレクト先も有効です。この照合漏れにより、`deny` のはずが気付かないうちに `allow` になりました（#11865）。
 * パターンと候補の両方に適用し、照合の対称性を保ちます。`matchesPathPattern` のテスト以外の呼び出し元は `matchesRule` だけであり、権限管理は拒否、確認、許可のいずれのルールにもこれを使用します。片側だけで置換すると、改行文字を含むパスに対してどの許可ルールも許可を与えることになります。代替記号は `/` ではないため、`*` は引き続きディレクトリの境界を越えません。
 */
function neutralizeLineTerminators(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]/g, LINE_TERMINATOR_PLACEHOLDER);
}

/**
 * Match a file path against a gitignore-style path pattern.
 *
 * Uses picomatch for the actual glob matching, following gitignore semantics:
 *   - `*` matches files in a single directory (does not cross `/`)
 *   - `**` matches recursively across directories
 * When `matchMode` is `'canonical'`, both the lexical absolute path and its
 * canonical filesystem destination are considered. For new files, the closest
 * existing ancestor is canonicalized.
 *
 *
 * 日本語
 * ファイルパスを gitignore 形式のパスパターンと照合します。
 * グロブの照合には picomatch を使い、gitignore の規則に従います。`*` は1つのディレクトリ内のファイルに一致し、`/` を越えません。`**` はディレクトリをまたいで再帰的に一致します。`matchMode` が `'canonical'` の場合は、表記上の絶対パスとファイルシステム上の正規化された参照先の両方を調べます。新規ファイルでは、最も近い既存の祖先のパスを正規化します。
 * @param specifier - The raw specifier from the rule (e.g. "./secrets/**")
 *
 * ルールに記述された元の指定子（例 "./secrets/**"）
 * @param filePath - The absolute path of the file being accessed
 *
 * アクセスするファイルの絶対パス
 * @param projectRoot - The project root directory (absolute)
 *
 * プロジェクトルートの絶対パス
 * @param cwd - The current working directory (absolute)
 *
 * 現在の作業ディレクトリの絶対パス
 * @param matchMode - Whether to also match the canonical filesystem destination
 *
 * ファイルシステム上の正規化した参照先にも照合するかどうか
 * @returns True if the file path matches the pattern
 *
 * ファイルパスがパターンに一致すれば true
 */
export function matchesPathPattern(
  specifier: string,
  filePath: string,
  projectRoot: string,
  cwd: string,
  matchMode: 'lexical' | 'canonical' = 'lexical',
): boolean {
  const resolvedPattern = resolvePathPattern(specifier, projectRoot, cwd);
  const patterns =
    matchMode === 'canonical'
      ? getCanonicalPatternCandidates(resolvedPattern)
      : [resolvedPattern];
  const matchers = patterns.map((pattern) =>
    picomatch(neutralizeLineTerminators(pattern), {
      dot: true,
      nocase: false,
    }),
  );
  const paths =
    matchMode === 'canonical'
      ? getCanonicalPathMatchCandidates(filePath, cwd)
      : [toPosixPath(filePath)];

  return paths.some((candidate) =>
    matchers.some((isMatch) => isMatch(neutralizeLineTerminators(candidate))),
  );
}

function getCanonicalPatternCandidates(resolvedPattern: string): string[] {
  const candidates = new Set([resolvedPattern]);
  const { base } = picomatch.scan(resolvedPattern);
  const canonicalBase = realpathNearestExisting(base);
  if (canonicalBase !== undefined) {
    candidates.add(
      `${toPosixPath(canonicalBase)}${resolvedPattern.slice(base.length)}`,
    );
  }
  return [...candidates];
}

function getCanonicalPathMatchCandidates(
  filePath: string,
  cwd: string,
): string[] {
  const candidates = new Set([toPosixPath(filePath)]);
  const absolutePath = resolveWithoutNormalizing(cwd, filePath);
  const canonicalPath = realpathNearestExisting(absolutePath);
  if (canonicalPath !== undefined) {
    candidates.add(toPosixPath(canonicalPath));
  }
  return [...candidates];
}

function resolveWithoutNormalizing(base: string, filePath: string): string {
  // Preserve `..` until realpathNearestExisting resolves symlinks on disk.
  //
  // 日本語
  // realpathNearestExisting がディスク上のシンボリックリンクを解決するまで `..` を保持します。
  return path.isAbsolute(filePath)
    ? filePath
    : `${base}${/[\\/]$/.test(base) ? '' : path.sep}${filePath}`;
}

function realpathNearestExisting(filePath: string): string | undefined {
  let current = filePath;
  const missingSegments: string[] = [];
  let symlinkHops = 0;
  const maxSymlinkHops = 40;

  while (true) {
    try {
      // Joining deliberately normalizes traversal in the unresolved suffix.
      //
      // 日本語
      // パスの結合によって、未解決の末尾部分に含まれるディレクトリ移動を意図的に正規化します。
      return path.join(fs.realpathSync.native(current), ...missingSegments);
    } catch (error: unknown) {
      if (
        !isNodeError(error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      ) {
        return undefined;
      }
    }

    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        if (symlinkHops++ >= maxSymlinkHops) {
          return undefined;
        }
        const target = fs.readlinkSync(current);
        const parent = fs.realpathSync.native(path.dirname(current));
        current = resolveWithoutNormalizing(parent, target);
        continue;
      }
    } catch (error: unknown) {
      if (
        !isNodeError(error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      ) {
        return undefined;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Domain matching (for WebFetch)
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ドメインの照合（WebFetch 用）

/**
 * Match a domain against a WebFetch domain specifier.
 *
 * Specifier format: `domain:example.com`
 * Matches the exact domain or any subdomain.
 *
 * Examples:
 *   matchesDomainPattern("domain:example.com", "example.com")      → true
 *   matchesDomainPattern("domain:example.com", "sub.example.com")  → true
 *   matchesDomainPattern("domain:example.com", "notexample.com")   → false
 *
 * 日本語
 * ドメインを WebFetch のドメイン指定子と照合します。指定子は `domain:example.com` 形式で、同じドメインまたは任意のサブドメインに一致します。上の例では `example.com` と `sub.example.com` が一致し、`notexample.com` は一致しません。
 */
export function matchesDomainPattern(
  specifier: string,
  domain: string,
): boolean {
  // Strip the "domain:" prefix if present
  //
  // 日本語
  // "domain:" の接頭辞があれば取り除きます。
  const pattern = specifier.startsWith('domain:')
    ? specifier.substring(7).trim()
    : specifier.trim();

  if (!pattern || !domain) {
    return false;
  }

  const normalizedDomain = domain.toLowerCase();
  const normalizedPattern = pattern.toLowerCase();

  // Exact match
  //
  // 日本語
  // 完全一致を確認します。
  if (normalizedDomain === normalizedPattern) {
    return true;
  }

  // Subdomain match: "sub.example.com" matches "example.com"
  //
  // 日本語
  // サブドメインも一致します。"sub.example.com" は "example.com" に一致します。
  if (normalizedDomain.endsWith('.' + normalizedPattern)) {
    return true;
  }

  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP tool wildcard matching
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// MCP ツールのワイルドカード照合

/** Preserve producer boundaries that flattened underscore spellings lose. （アンダースコアで連結した表記では失われる提供元の区切りを保持します。） */
export interface McpToolIdentity {
  serverName: string;
  serverToolName: string;
}

/** Raw, provider-safe and legacy character spellings of a producer segment. （提供元を表す区間の元の表記、プロバイダーで使える文字に変換した表記、旧表記です。） */
function mcpSegmentSpellings(serverName: string): string[] {
  return [
    serverName,
    serverName.replace(/[^A-Za-z0-9_-]/g, '_'),
    serverName.replace(/[^A-Za-z0-9_.-]/g, '_'),
  ];
}

/**
 * Match an MCP tool name against a pattern that may contain wildcards.
 *
 * Per Claude Code docs:
 *   "mcp__puppeteer" matches any tool provided by the puppeteer server
 *   "mcp__puppeteer__*" wildcard syntax, also matches all tools from the server
 *   "mcp__puppeteer__puppeteer_navigate" matches only that exact tool
 *
 * Compare registered/raw spellings literally; do not normalize the rule.
 * Published legacy spellings preserve saved restrictions. Grants also require
 * the live registry ambiguity guard; producer identity pins server boundaries.
 *
 * 日本語
 * MCP ツール名を、ワイルドカードを含められるパターンと照合します。
 * Claude Code の文書によると、"mcp__puppeteer" と "mcp__puppeteer__*" は puppeteer サーバーのすべてのツールに一致し、"mcp__puppeteer__puppeteer_navigate" はそのツールだけに一致します。
 * 登録名と元の表記を文字列のまま比較し、ルールは正規化しません。公開済みの旧表記は、保存済みルールの制限を維持します。許可には稼働中のレジストリによる曖昧性の確認も必要です。提供元の識別情報によってサーバー名の境界が確定します。
 */
export function matchesMcpPattern(
  pattern: string,
  toolName: string,
  rawToolName?: string,
  toolAliases?: readonly string[],
  mcpIdentity?: McpToolIdentity,
): boolean {
  if (pattern === toolName) {
    return true;
  }

  // Raw exact identities retain pre-normalization rules.
  //
  // 日本語
  // 正規化前のルールを、有効な元の識別情報との完全一致で維持します。
  if (
    !pattern.endsWith('*') &&
    pattern.split('__').length >= 3 &&
    rawToolName !== undefined &&
    pattern === rawToolName
  ) {
    return true;
  }

  // Keep raw and published legacy spellings for saved-rule compatibility.
  //
  // 日本語
  // 保存済みルールとの互換性を保つため、元の表記と公開済みの旧表記を保持します。
  const spellings =
    rawToolName === undefined || rawToolName === toolName
      ? [toolName]
      : [toolName, rawToolName];
  const legacySpelling = resolveLegacyMcpSpelling(rawToolName, toolAliases);
  if (legacySpelling !== undefined && !spellings.includes(legacySpelling)) {
    spellings.push(legacySpelling);
  }
  // The untruncated legacy rendering already contains the faithful head of
  // a truncated alias, without treating its injected `___` as a separator.
  //
  // 日本語
  // 切り詰める前の旧表記には、切り詰めた別名の先頭部分がそのまま含まれます。
  // 挿入された `___` を区切りとして扱う必要はありません。
  const prefixSpellings =
    legacySpelling === undefined || rawToolName === undefined
      ? spellings
      : [toolName, rawToolName, rawToolName.replace(/[^A-Za-z0-9_.-]/g, '_')];
  const matchesPrefixLiterally = (prefix: string): boolean =>
    prefixSpellings.some((spelling) => spelling.startsWith(prefix));

  // Wildcard: patterns ending with "*" match by prefix.
  // e.g. "mcp__server__*" matches all tools from that server,
  //      "mcp__chrome__use_*" matches all "use_*" tools from chrome.
  //
  // 日本語
  // ワイルドカードの場合、"*" で終わるパターンは接頭辞で照合します。
  // たとえば "mcp__server__*" はそのサーバーのすべてのツールに、
  // "mcp__chrome__use_*" は chrome の "use_*" に当たるすべてのツールに一致します。
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    // An empty prefix must not turn a bare `*` into an MCP grant.
    //
    // 日本語
    // 接頭辞が空のとき、単独の `*` が MCP ツールへの許可にならないようにします。
    if (prefix === '') {
      return false;
    }
    if (mcpIdentity !== undefined) {
      // Leading tool underscores can imitate a sibling server separator.
      // Read boundaries from the producer rather than splitting the tool name.
      //
      // 日本語
      // ツール名の先頭のアンダースコアが、別のサーバー名の区切りに見えることがあります。
      // ツール名を分割せず、提供元から区切りの位置を取得します。
      const serverSpellings = mcpSegmentSpellings(mcpIdentity.serverName);
      const boundary = serverSpellings
        .map((spelling) => `mcp__${spelling}__`)
        .find((serverPrefix) => prefix.startsWith(serverPrefix));
      if (boundary === undefined) {
        // Coarse prefixes may stop inside this key; an overrun names a sibling.
        //
        // 日本語
        // 大まかな接頭辞はこのキーの途中で終わる場合があります。このキーを越えると別のサーバーを指します。
        const namesThisKey = serverSpellings.some((spelling) =>
          `mcp__${spelling}`.startsWith(prefix),
        );
        return namesThisKey ? matchesPrefixLiterally(prefix) : false;
      }
      const toolPrefix = prefix.slice(boundary.length);
      // Use the registered server boundary to retain hash/truncation suffixes.
      //
      // 日本語
      // ハッシュや切り詰め時の接尾辞を保持するため、登録情報に基づくサーバー名の区切りを使います。
      const registeredBoundary = `mcp__${mcpIdentity.serverName.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
      const registeredToolSegment = toolName.startsWith(registeredBoundary)
        ? toolName.slice(registeredBoundary.length)
        : toolName.startsWith(boundary)
          ? toolName.slice(boundary.length)
          : undefined;
      return (
        toolPrefix === '' ||
        (registeredToolSegment !== undefined &&
          registeredToolSegment.startsWith(toolPrefix)) ||
        mcpSegmentSpellings(mcpIdentity.serverToolName).some((spelling) =>
          spelling.startsWith(toolPrefix),
        )
      );
    }
    return matchesPrefixLiterally(prefix);
  }

  // Server-level match: "mcp__puppeteer" matches "mcp__puppeteer__anything"
  //
  // 日本語
  // サーバー単位の照合です。"mcp__puppeteer" は "mcp__puppeteer__anything" に一致します。
  if (mcpIdentity !== undefined) {
    return mcpSegmentSpellings(mcpIdentity.serverName).some(
      (server) => pattern === `mcp__${server}`,
    );
  }
  // Without producer identity, only MCP names may use the split fallback.
  //
  // 日本語
  // 提供元の識別情報がない場合に名前の分割へフォールバックできるのは、MCP ツール名に限ります。
  const patternParts = pattern.split('__');
  if (patternParts.length === 2 && patternParts[0] === 'mcp') {
    return spellings.some((spelling) => {
      const spellingParts = spelling.split('__');
      return (
        spellingParts.length >= 3 &&
        spellingParts[0] === 'mcp' &&
        spellingParts[1] === patternParts[1]
      );
    });
  }

  return false;
}

/** A lossy spelling may restrict every claimant, but must not grant to them. （情報が失われた表記は、それに該当するすべての対象を制限できますが、許可には使えません。） */
export function hasAmbiguousMcpGrant(
  pattern: string,
  identity: McpToolIdentity,
  registeredIdentities: readonly McpToolIdentity[],
): boolean {
  const rawName = `mcp__${identity.serverName}__${identity.serverToolName}`;
  const registeredName = normalizeMcpToolName(rawName);
  const others = registeredIdentities.filter(
    (other) =>
      other.serverName !== identity.serverName ||
      other.serverToolName !== identity.serverToolName,
  );
  const spellings = (other: McpToolIdentity): string[] => {
    const raw = `mcp__${other.serverName}__${other.serverToolName}`;
    return [raw, normalizeMcpToolName(raw), generateLegacyMcpToolName(raw)];
  };
  // Exact registered and raw names retain their own authority.
  //
  // 日本語
  // 登録名と元の名前が完全一致する場合は、それぞれ自身の権限を維持します。
  if (pattern === registeredName) {
    return others.some((other) => spellings(other)[1] === pattern);
  }
  if (pattern === rawName) return false;
  if (pattern === `mcp__${identity.serverName}`) {
    return others.some((other) => spellings(other).includes(pattern));
  }
  if (!pattern.endsWith('*')) {
    return others.some(
      (other) =>
        spellings(other).includes(pattern) ||
        (other.serverName !== identity.serverName &&
          mcpSegmentSpellings(other.serverName).some(
            (server) => pattern === `mcp__${server}`,
          )),
    );
  }

  const prefix = pattern.slice(0, -1);
  const claims = registeredIdentities.flatMap((other) =>
    mcpSegmentSpellings(other.serverName)
      .map((server) => `mcp__${server}__`)
      .filter((boundary) => prefix.startsWith(boundary))
      .map((boundary) => ({ serverName: other.serverName, boundary })),
  );
  const wholeServer = registeredIdentities.find(
    (other) => prefix === `mcp__${other.serverName}__`,
  );
  if (wholeServer !== undefined) {
    return wholeServer.serverName !== identity.serverName;
  }
  // Offsets within one underscore run share a separator; distinct runs
  // leave the rule ambiguous between a server key and a tool-name prefix.
  //
  // 日本語
  // 連続するアンダースコアの同じ並びに収まる位置は、同じ区切りを共有します。
  // 別の並びに位置が分かれると、ルールがサーバーキーを指すのかツール名の先頭を指すのか曖昧になります。
  if (
    new Set(claims.map(({ boundary }) => boundary.replace(/_+$/, ''))).size > 1
  ) {
    return true;
  }
  const rawOwner = claims.find(
    ({ serverName }) => serverName === prefix.split('__')[1],
  );
  if (
    rawOwner !== undefined
      ? rawOwner.serverName !== identity.serverName
      : claims.some(({ serverName }) => serverName !== identity.serverName)
  ) {
    return true;
  }
  // Deliberate coarse raw prefixes remain broad. A cut or lossy head must
  // instead have a unique live claimant, including App-only registrations.
  //
  // 日本語
  // 意図的に範囲を広く取った元の表記の接頭辞は、その範囲を保ちます。切り詰めや情報の欠落がある名前の先頭部分は、
  // App 専用の登録も含め、稼働中のレジストリで該当する登録が1つに決まる必要があります。
  if (rawName.startsWith(prefix)) return false;
  const ownSpellings = spellings(identity);
  return others.some((other) =>
    spellings(other).some(
      (spelling) =>
        spelling.startsWith(prefix) &&
        (other.serverName !== identity.serverName ||
          claims.length === 0 ||
          ownSpellings.includes(spelling)),
    ),
  );
}

/**
 * Raw aliases must normalize to the registered name. A truncated or foreign
 * legacy spelling cannot supply the producer identity.
 *
 * 日本語
 * 元の別名は登録された名前に正規化できる必要があります。切り詰めた名や他の提供元の旧表記から、提供元の識別情報は得られません。
 */
function resolveRawMcpIdentity(
  canonicalCtxToolName: string,
  toolAliases: readonly string[] | undefined,
): string | undefined {
  return toolAliases?.find(
    (alias) => normalizeMcpToolName(alias) === canonicalCtxToolName,
  );
}

/**
 * Read only the producer's published legacy spelling: a flattened reduction
 * cannot establish its own server boundary. Grants also need the registry guard.
 *
 * 日本語
 * 提供元が公開した旧表記だけを使います。区切りをなくした単純化した表記から、そのサーバー名の区切りを確定することはできません。許可にはレジストリでの確認も必要です。
 */
function resolveLegacyMcpSpelling(
  rawToolName: string | undefined,
  toolAliases: readonly string[] | undefined,
): string | undefined {
  if (rawToolName === undefined || !rawToolName.startsWith('mcp__')) {
    return undefined;
  }
  const legacy = generateLegacyMcpToolName(rawToolName);
  if (legacy === rawToolName) {
    return undefined;
  }
  return toolAliases?.includes(legacy) ? legacy : undefined;
}

/** Match published spellings; restrictive-only fallback stays at the caller. （公開済みの表記を照合します。制限にのみ適用するフォールバックは呼び出し元に委ねます。） */
function matchesMcpName(
  pattern: string,
  toolName: string,
  toolAliases: readonly string[] | undefined,
  identity: McpToolIdentity | undefined,
): boolean {
  const rawName = resolveRawMcpIdentity(toolName, toolAliases);
  return (
    matchesMcpPattern(pattern, toolName, rawName, toolAliases, identity) ||
    (!pattern.endsWith('*') &&
      pattern.split('__').length >= 3 &&
      pattern === resolveLegacyMcpSpelling(rawName, toolAliases))
  );
}

// Producer-owned legacy spellings and registered cuts retain restrictions.
// This fallback belongs only to deny/ask/blocklist matching, never grants.
//
// 日本語
// 提供元自身の旧表記と短縮して登録した名前は、設定済みの制限を維持します。
// このフォールバックは deny、ask、ブロックリストの照合専用です。許可には使いません。
function matchesRestrictiveMcpName(
  pattern: string,
  toolName: string,
  identity: McpToolIdentity | undefined,
): boolean {
  if (identity === undefined) return false;
  const rawName = `mcp__${identity.serverName}__${identity.serverToolName}`;
  if (
    matchesMcpName(
      pattern,
      toolName,
      [rawName, generateLegacyMcpToolName(rawName)],
      identity,
    )
  ) {
    return true;
  }
  if (!pattern.startsWith('mcp__') || !pattern.endsWith('*')) return false;
  const prefix = pattern.slice(0, -1);
  const registeredServerPrefix = `mcp__${identity.serverName.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
  return (
    (toolName.startsWith(prefix) &&
      (!toolName.startsWith(registeredServerPrefix) ||
        prefix.startsWith(registeredServerPrefix))) ||
    // A prefix that stops at or inside this key's own separator names the
    // key in that spelling, whatever the tool segment starts with.
    //
    // 日本語
    // このキー自身の区切りの位置かその途中で終わる接頭辞は、
    // ツール名の先頭部分にかかわらず、その表記のキーを指します。
    mcpSegmentSpellings(identity.serverName).some((server) =>
      `mcp__${server}__`.startsWith(prefix),
    )
  );
}

/**
 * Whether a deny entry covers a tool name, as a subagent's tool filter judges
 * it: an MCP tool matches server-level, wildcard and exact MCP patterns (see
 * {@link matchesMcpPattern}); every other tool matches only its exact name.
 * One predicate for every place that applies a deny list to a tool pool, so the
 * declaration filter and the callers that predict it cannot disagree.
 *
 * `toolAliases` is the tool's own advertised `permissionAliases`; deny lists
 * are fail-open on a lost match, so every enforcement gate resolves them from
 * the registry rather than matching on the registered name alone. The one
 * caller that cannot is `narrowAgentTools`: it is synchronous and receives
 * only already-resolved name lists, so a legacy-spelled entry it cannot match
 * loses the up-front "every requested tool is denied" message, not
 * enforcement — the declaration filter, the invocation re-check and the
 * scheduler's enablement gate all thread the channel.
 *
 * 日本語
 * サブエージェントのツールフィルターと同じ規則で、deny の項目がツール名を対象にするかを判定します。MCP ツールはサーバー単位、ワイルドカード、完全一致の MCP パターンと照合します（{@link matchesMcpPattern} を参照）。それ以外のツールには名前の完全一致だけを使います。ツール集合に拒否リストを適用するすべての箇所で、この判定を共用し、宣言時のフィルターと同じ結果を予測する呼び出し元が食い違わないようにします。
 * `toolAliases` にはツール自身が提示する `permissionAliases` を渡します。拒否リストの照合漏れは拒否されない結果になるため、各制御箇所は登録名だけで照合せず、レジストリから別名を解決します。`narrowAgentTools` だけは同期処理で、解決済みの名前一覧しか受け取りません。照合できない旧表記がある場合は「要求したツールがすべて拒否されています」という事前メッセージが出なくなります。宣言時のフィルター、呼び出し時の再確認、スケジューラーの有効化判定ではいずれも別名を渡すため、拒否は適用されます。
 */
export function matchesToolPattern(
  pattern: string,
  toolName: string,
  toolAliases?: readonly string[],
  mcpIdentity?: McpToolIdentity,
): boolean {
  if (!toolName.startsWith('mcp__')) {
    return pattern === toolName;
  }
  return (
    matchesMcpName(pattern, toolName, toolAliases, mcpIdentity) ||
    matchesRestrictiveMcpName(pattern, toolName, mcpIdentity)
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified rule matching
// ─────────────────────────────────────────────────────────────────────────────
//
// 日本語
// ルール照合の共通処理

/**
 * Options for path-based matching, providing the directory context needed
 * to resolve relative path patterns.
 *
 * 日本語
 * パスに基づく照合のオプションです。相対パスのパターンの解決に使うディレクトリ情報を渡します。
 */
export interface PathMatchContext {
  /** The project root directory (absolute path). （プロジェクトルートディレクトリの絶対パスです。） */
  projectRoot: string;
  /** The current working directory (absolute path). （現在の作業ディレクトリの絶対パスです。） */
  cwd: string;
}

/**
 * Check whether a parsed PermissionRule matches a given context.
 *
 * Matching logic depends on the tool and specifier type:
 *
 * 1. **Tool name matching**:
 *    - "Read" rules also match grep_search, glob, list_directory (meta-category).
 *    - "Edit" rules also match write_file (meta-category).
 *    - MCP tools support wildcard patterns (e.g. "mcp__server__*").
 *
 * 2. **No specifier**: matches any invocation of the tool.
 *
 * 3. **With specifier** (depends on specifierKind):
 *    - `command`: Shell glob matching with word boundary & operator awareness
 *    - `path`: Gitignore-style file path matching (*, **)
 *    - `domain`: Domain matching for WebFetch
 *    - `literal`: Exact string match (for Agent subagent names, etc.)
 *
 *
 * 日本語
 * 解析済みの PermissionRule が与えられたコンテキストに一致するか確認します。照合方法はツールと指定子の種類で決まります。
 * 1. ツール名の照合。"Read" は上位分類として grep_search、glob、list_directory にも一致し、"Edit" は write_file にも一致します。MCP ツールは "mcp__server__*" などのワイルドカードパターンに対応します。
 * 2. 指定子がなければ、ツールのすべての呼び出しに一致します。
 * 3. 指定子がある場合は specifierKind で方法を選びます。`command` は単語境界と演算子を考慮したシェルのグロブ、`path` は `*` と `**` を使う gitignore 形式のパス照合、`domain` は WebFetch のドメイン照合、`literal` は Agent のサブエージェント名などの文字列の完全一致です。
 * @param rule - The parsed permission rule
 *
 * 解析済みの権限ルール
 * @param toolName - The canonical tool name being checked
 *
 * チェック対象の正規ツール名
 * @param command - Shell command (for Bash rules)
 *
 * シェルコマンド（Bash のルール用）
 * @param filePath - Absolute file path (for Read/Edit rules)
 *
 * ファイルの絶対パス（Read/Edit のルール用）
 * @param domain - Domain (for WebFetch rules)
 *
 * ドメイン（WebFetch のルール用）
 * @param pathContext - Project root and cwd for resolving relative path patterns
 *
 * 相対パスパターンの解決に使うプロジェクトルートと現在の作業ディレクトリ
 * @param pathMatchMode - Whether path rules also match canonical destinations
 *
 * パスのルールを正規化した参照先にも照合するかどうか
 */
export function matchesRule(
  rule: PermissionRule,
  toolName: string,
  command?: string,
  filePath?: string,
  domain?: string,
  pathContext?: PathMatchContext,
  specifier?: string,
  toolParams?: Record<string, unknown>,
  toolAliases?: readonly string[],
  pathMatchMode: 'lexical' | 'canonical' = 'lexical',
  mcpIdentity?: McpToolIdentity,
  restrictive = false,
): boolean {
  const canonicalCtxToolName = resolveToolName(toolName);

  // ── Invalid (malformed) rules never match anything ──────────────────
  //
  // 日本語
  // 形式が不正な無効ルールは、どの入力にも一致しません。
  if (rule.invalid) {
    return false;
  }

  // ── MCP tool matching ────────────────────────────────────────────────
  //
  // 日本語
  // MCP ツールの照合
  if (
    rule.toolName.startsWith('mcp__') ||
    canonicalCtxToolName.startsWith('mcp__')
  ) {
    const matchedMcpName =
      restrictive && canonicalCtxToolName.startsWith('mcp__')
        ? matchesToolPattern(
            rule.toolName,
            canonicalCtxToolName,
            toolAliases,
            mcpIdentity,
          )
        : matchesMcpName(
            rule.toolName,
            canonicalCtxToolName,
            toolAliases,
            mcpIdentity,
          );
    if (!matchedMcpName) {
      return false;
    }

    // MCP rules should not carry an unexpected specifier — the tool name
    // already encodes server + tool identity. If a specifier was somehow
    // parsed (e.g. user wrote `mcp__srv__tool(XXX)`), reject the match
    // rather than silently ignoring the constraint.
    //
    // 日本語
    // MCP ツール名にはサーバーとツールの識別情報がすでに含まれるため、
    // MCP ルールに想定外の指定子を含めるべきではありません。
    // ユーザーが `mcp__srv__tool(XXX)` と書くなどして指定子が解析された場合は、
    // 制約を黙って無視せず、不一致として扱います。
    if (rule.specifier) {
      debugLogger.debug(
        `MCP rule "${rule.raw}" has specifier "${rule.specifier}" — MCP tool names already encode server identity; specifier not supported`,
      );
      return false;
    }

    // MCP tools matched by name; now check param matchers if present
    //
    // 日本語
    // MCP ツールの名前が一致したので、パラメーターの照合条件があれば確認します。
    if (rule.toolParamMatchers?.length) {
      if (
        !evaluateParamMatchers(rule.toolParamMatchers, toolParams, rule.raw)
      ) {
        return false;
      }
    }
    return true;
  }

  // ── Standard tool name matching (with meta-category support) ─────────
  //
  // 日本語
  // 標準ツール名の照合（上位分類を含む）
  if (!toolMatchesRuleToolName(rule.toolName, canonicalCtxToolName)) {
    return false;
  }

  // ── No specifier and no param matchers → match any invocation ────────
  //
  // 日本語
  // 指定子もパラメーターの照合条件もなければ、すべての呼び出しに一致します。
  if (!rule.specifier && !rule.toolParamMatchers?.length) {
    return true;
  }

  // ── Specifier matching (kind-dependent) ──────────────────────────────
  //
  // 日本語
  // 種類に応じた指定子の照合
  const kind = rule.specifierKind ?? getSpecifierKind(rule.toolName);

  let specifierMatched = true;

  if (rule.specifier) {
    switch (kind) {
      case 'command': {
        if (command === undefined) {
          return false;
        }
        specifierMatched = matchesCommandPattern(rule.specifier, command);
        break;
      }

      case 'path': {
        if (filePath === undefined) {
          return false;
        }
        const ctx = pathContext ?? {
          projectRoot: process.cwd(),
          cwd: process.cwd(),
        };
        specifierMatched = matchesPathPattern(
          rule.specifier,
          filePath,
          ctx.projectRoot,
          ctx.cwd,
          pathMatchMode,
        );
        break;
      }

      case 'domain': {
        if (domain === undefined) {
          return false;
        }
        specifierMatched = matchesDomainPattern(rule.specifier, domain);
        break;
      }

      case 'literal':
      default: {
        const value = command ?? specifier;
        specifierMatched = value !== undefined && value === rule.specifier;
        break;
      }
    }
  }

  if (!specifierMatched) {
    return false;
  }

  // ── Tool param matching (key:value syntax) ───────────────────────────
  //
  // 日本語
  // ツールのパラメーターの照合（key:value 構文）
  if (rule.toolParamMatchers?.length) {
    if (!evaluateParamMatchers(rule.toolParamMatchers, toolParams, rule.raw)) {
      return false;
    }
  }

  return true;
}
