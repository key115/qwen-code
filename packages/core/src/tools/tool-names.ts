/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool name constants to avoid circular dependencies.
 * These constants are used across multiple files and should be kept in sync
 * with the actual tool class names.
 *
 * Filesystem-path-bearing tools (whose inputs name actual project files)
 * also need to be added to `FS_PATH_TOOL_NAMES` in
 * `core/coreToolScheduler.ts` so conditional rules and path-conditional
 * skill activation see the touched paths. Forgetting that registration
 * silently skips the activation pipeline for that tool — there is no
 * compile-time guard. (TODO: replace the manual allowlist with a
 * per-declaration `pathFields?: string[]` annotation on the tool class.)
 *
 * 日本語
 * 循環依存（circular dependency）を避けるためのツール名定数。
 * これらの定数は複数ファイルで使われるので、実際のツールクラスの名前と
 * 同期させておく必要がある。
 *
 * ファイルシステムのパスを入力に持つツール（入力が実在するプロジェクトのファイルを指すもの）は、
 * `core/coreToolScheduler.ts` の `FS_PATH_TOOL_NAMES` にも追加する必要がある。そうすることで
 * 条件付きルールやパス条件付きのスキル有効化が、触られたパスを認識できる。登録を忘れると
 * そのツールでは有効化パイプラインが黙ってスキップされる — コンパイル時のガードは無い。
 * （TODO: この手動の許可リストを、ツールクラスの宣言ごとに付ける
 * `pathFields?: string[]` アノテーションに置き換える。）
 *
 * 【補足】このファイルの役割: 組み込みツールの正式名（モデルに見せる関数名）と表示名、
 * 旧名からの移行表、および名前解決関数（canonicalToolName / resolveRegisteredToolName /
 * resolveBuiltinToolName）をまとめた定数モジュール。他のモジュールを import しないので、
 * どこから import しても循環依存を起こさない。tool-utils.ts、tool-call.ts、tool-search.ts、
 * permissions/classifier-transcript.ts、cli/src/config/config.ts など広く参照される。
 *
 * 【補足】末尾の `as const` は、値を string ではなく 'exec' のような文字列リテラル型として
 * 推論させ、かつ全プロパティを readonly にする TypeScript 構文（Java の static final 定数群に近い）。
 */
export const ToolNames = {
  EXEC: 'exec',
  EDIT: 'edit',
  WRITE_FILE: 'write_file',
  READ_FILE: 'read_file',
  ZOOM_IMAGE: 'zoom_image',
  GREP: 'grep_search',
  GLOB: 'glob',
  SHELL: 'run_shell_command',
  TODO_WRITE: 'todo_write',
  MEMORY: 'save_memory',
  MANAGE_MEMORY: 'manage_memory',
  SEARCH_MEMORY: 'search_memory',
  AGENT: 'agent',
  SKILL: 'skill',
  EXIT_PLAN_MODE: 'exit_plan_mode',
  ENTER_PLAN_MODE: 'enter_plan_mode',
  WEB_FETCH: 'web_fetch',
  WEB_SEARCH: 'web_search',
  IMAGE_GEN: 'image_gen',
  LS: 'list_directory',
  LSP: 'lsp',
  ASK_USER_QUESTION: 'ask_user_question',
  CRON_CREATE: 'cron_create',
  CRON_LIST: 'cron_list',
  CRON_DELETE: 'cron_delete',
  AUTOFIX_PR: 'autofix_pr',
  LOOP_WAKEUP: 'loop_wakeup',
  CREATE_SUB_SESSION: 'create_sub_session',
  LIST_AGENTS: 'list_agents',
  TASK_STOP: 'task_stop',
  TASK_CREATE: 'task_create',
  TASK_UPDATE: 'task_update',
  TASK_LIST: 'task_list',
  TEAM_CREATE: 'team_create',
  TEAM_DELETE: 'team_delete',
  TEAM_PLAN_APPROVAL: 'team_plan_approval',
  REQUEST_SHUTDOWN: 'request_shutdown',
  SEND_MESSAGE: 'send_message',
  STRUCTURED_OUTPUT: 'structured_output',
  MONITOR: 'monitor',
  NOTEBOOK_EDIT: 'notebook_edit',
  TOOL_CALL: 'tool_call',
  TOOL_SEARCH: 'tool_search',
  READ_MCP_RESOURCE: 'read_mcp_resource',
  ADVISOR: 'advisor',
  ENTER_WORKTREE: 'enter_worktree',
  EXIT_WORKTREE: 'exit_worktree',
  WORKFLOW: 'workflow',
  ARTIFACT: 'artifact',
  RECORD_ARTIFACT: 'record_artifact',
  RECORD_SOURCE: 'record_source',
  REPORT_FINDINGS: 'report_findings',
  GET_GOAL: 'get_goal',
  UPDATE_GOAL: 'update_goal',
  // Omni media-policy tools (fixed-policy-only by default; modelAccess
  // config can open them to the model).
  // Omni のメディアポリシー系ツール（既定では固定ポリシーでのみ使用。
  // modelAccess 設定でモデルから呼べるように開放できる）。
  OMNI_DOWNSAMPLE_IMAGE: 'omni_downsample_image',
  OMNI_DOWNSCALE_VIDEO: 'omni_downscale_video',
  OMNI_DOWNSAMPLE_AUDIO: 'omni_downsample_audio',
  OMNI_EXTRACT_KEYFRAMES: 'omni_extract_keyframes',
  OMNI_EXTRACT_AUDIO: 'omni_extract_audio',
  OMNI_CLIP_VIDEO: 'omni_clip_video',
  OMNI_CONVERT_IMAGE: 'omni_convert_image',
  OMNI_TRANSCRIBE_AUDIO: 'omni_transcribe_audio',
  OMNI_CLIP_IMAGE: 'omni_clip_image',
  OMNI_CLIP_AUDIO: 'omni_clip_audio',
  OMNI_CAPTION_IMAGE: 'omni_caption_image',
  OMNI_CAPTION_AUDIO: 'omni_caption_audio',
  OMNI_OCR_IMAGE: 'omni_ocr_image',
  OMNI_UNDERSTAND_VIDEO_SEGMENTS: 'omni_understand_video_segments',
  // Omni memory recall (registered only when omni is enabled AND
  // `omni.memory.recall.mode === 'active'` — D10 mutual exclusion).
  // Omni のメディア記憶の想起（omni が有効で、かつ
  // `omni.memory.recall.mode === 'active'` の場合にだけ登録される — 設計上の D10 相互排他）。
  OMNI_RECALL_MEDIA_MEMORY: 'omni_recall_media_memory',
  PROPOSE_GOAL: 'propose_goal',
  DISPLAY_IMAGE: 'display_image',
} as const;

/**
 * The only tools an agent-host session declares and runs. The Host is
 * read-only and auto-rejects permission prompts, so anything outside this
 * set would be advertised to the model yet fail every invocation.
 *
 * 日本語
 * エージェントホスト（agent-host）セッションが宣言・実行するツールはこれだけ。ホストは
 * 読み取り専用で、権限確認のプロンプトを自動的に拒否するので、この集合以外のツールは
 * モデルに提示されても毎回の呼び出しが失敗してしまう。
 *
 * 【補足】packages/cli/src/config/config.ts でエージェントホスト起動時に
 * coreTools（許可リスト）としてこの一覧が設定される。
 */
export const AGENT_HOST_TOOL_NAMES: readonly string[] = [
  ToolNames.READ_FILE,
  ToolNames.GREP,
  ToolNames.LS,
];

/**
 * Tool display name constants to avoid circular dependencies.
 * These constants are used across multiple files and should be kept in sync
 * with the actual tool display names.
 *
 * 日本語
 * 循環依存を避けるためのツール表示名定数。
 * これらの定数は複数ファイルで使われるので、実際のツール表示名と同期させておく必要がある。
 * 【補足】キーは ToolNames と共通で、同じキー同士が同じツールを指す（tool-utils.ts の別名表や
 * 下の BUILTIN_TOOL_NAMES はこの対応関係を前提にしている）。
 */
export const ToolDisplayNames = {
  EXEC: 'Exec',
  EDIT: 'Edit',
  WRITE_FILE: 'WriteFile',
  READ_FILE: 'ReadFile',
  ZOOM_IMAGE: 'ZoomImage',
  GREP: 'Grep',
  GLOB: 'Glob',
  SHELL: 'Shell',
  TODO_WRITE: 'TodoList',
  MEMORY: 'SaveMemory',
  MANAGE_MEMORY: 'ManageMemory',
  SEARCH_MEMORY: 'SearchMemory',
  AGENT: 'Agent',
  SKILL: 'Skill',
  EXIT_PLAN_MODE: 'ExitPlanMode',
  ENTER_PLAN_MODE: 'EnterPlanMode',
  WEB_FETCH: 'WebFetch',
  WEB_SEARCH: 'WebSearch',
  IMAGE_GEN: 'ImageGen',
  LS: 'ListFiles',
  LSP: 'Lsp',
  ASK_USER_QUESTION: 'AskUserQuestion',
  CRON_CREATE: 'CronCreate',
  CRON_LIST: 'CronList',
  CRON_DELETE: 'CronDelete',
  AUTOFIX_PR: 'AutofixPr',
  LOOP_WAKEUP: 'LoopWakeup',
  CREATE_SUB_SESSION: 'CreateSubSession',
  LIST_AGENTS: 'ListAgents',
  TASK_STOP: 'TaskStop',
  TASK_CREATE: 'TaskCreate',
  TASK_UPDATE: 'TaskUpdate',
  TASK_LIST: 'TaskList',
  TEAM_CREATE: 'TeamCreate',
  TEAM_DELETE: 'TeamDelete',
  TEAM_PLAN_APPROVAL: 'TeamPlanApproval',
  REQUEST_SHUTDOWN: 'RequestShutdown',
  SEND_MESSAGE: 'SendMessage',
  STRUCTURED_OUTPUT: 'StructuredOutput',
  MONITOR: 'Monitor',
  NOTEBOOK_EDIT: 'NotebookEdit',
  TOOL_CALL: 'ToolCall',
  TOOL_SEARCH: 'ToolSearch',
  READ_MCP_RESOURCE: 'ReadMcpResource',
  ADVISOR: 'Advisor',
  ENTER_WORKTREE: 'EnterWorktree',
  EXIT_WORKTREE: 'ExitWorktree',
  WORKFLOW: 'Workflow',
  ARTIFACT: 'Artifact',
  RECORD_ARTIFACT: 'RecordArtifact',
  RECORD_SOURCE: 'RecordSource',
  REPORT_FINDINGS: 'ReportFindings',
  GET_GOAL: 'Goal',
  UPDATE_GOAL: 'UpdateGoal',
  OMNI_DOWNSAMPLE_IMAGE: 'DownsampleImage',
  OMNI_DOWNSCALE_VIDEO: 'DownscaleVideo',
  OMNI_DOWNSAMPLE_AUDIO: 'DownsampleAudio',
  OMNI_EXTRACT_KEYFRAMES: 'ExtractKeyframes',
  OMNI_EXTRACT_AUDIO: 'ExtractAudio',
  OMNI_CLIP_VIDEO: 'ClipVideo',
  OMNI_CONVERT_IMAGE: 'ConvertImage',
  OMNI_TRANSCRIBE_AUDIO: 'TranscribeAudio',
  OMNI_CLIP_IMAGE: 'ClipImage',
  OMNI_CLIP_AUDIO: 'ClipAudio',
  OMNI_CAPTION_IMAGE: 'CaptionImage',
  OMNI_CAPTION_AUDIO: 'CaptionAudio',
  OMNI_OCR_IMAGE: 'OcrImage',
  OMNI_UNDERSTAND_VIDEO_SEGMENTS: 'UnderstandVideoSegments',
  OMNI_RECALL_MEDIA_MEMORY: 'RecallMediaMemory',
  PROPOSE_GOAL: 'ProposeGoal',
  DISPLAY_IMAGE: 'DisplayImage',
} as const;

// Migration from old tool names to new tool names
// These legacy tool names were used in earlier versions and need to be supported
// for backward compatibility with existing user configurations
// 旧ツール名から新ツール名への移行表。
// これらの旧名は以前のバージョンで使われていたもので、既存のユーザー設定との
// 後方互換性のためにサポートし続ける必要がある。
export const ToolNamesMigration = {
  search_file_content: ToolNames.GREP, // Legacy name from grep tool （grep ツールの旧名）
  replace: ToolNames.EDIT, // Legacy name from edit tool （edit ツールの旧名）
  task: ToolNames.AGENT, // Legacy name from agent tool (renamed from task) （agent ツールの旧名。task から改名）
} as const;

/**
 * Resolve a tool name through the legacy-alias migration map (e.g.
 * `search_file_content` → `grep_search`) to its canonical form. The single
 * alias-resolution site: every caller that classifies or keys tool calls by
 * name — the scheduler, loop detection, plan redaction, memory refresh, the
 * headless partitioner in nonInteractiveCli, the daemon/ACP session — must
 * use this so an aliased call is treated identically everywhere.
 *
 * 日本語
 * ツール名を旧名の移行表（例: `search_file_content` → `grep_search`）で引いて正式名に解決する。
 * 別名解決を行う唯一の場所: 名前でツール呼び出しを分類したりキーにしたりする呼び出し側 —
 * スケジューラー、ループ検出、プランの秘匿化（plan redaction）、メモリの再読み込み、
 * nonInteractiveCli のヘッドレス用パーティショナー、daemon/ACP セッション — はすべてこれを使い、
 * 別名での呼び出しがどこでも同一に扱われるようにしなければならない。
 *
 * 【補足】hasOwnProperty で判定しているのは、'toString' や 'constructor' のような
 * プロトタイプ上のプロパティ名を誤って移行表の項目とみなさないため。
 */
export function canonicalToolName(toolName: string): string {
  if (!Object.prototype.hasOwnProperty.call(ToolNamesMigration, toolName)) {
    return toolName;
  }
  return (ToolNamesMigration as Record<string, string>)[toolName] ?? toolName;
}

/**
 * Resolve a model-supplied tool name against the registered names the way
 * both halves of the deferred-tool bridge must agree on: an exact match wins,
 * otherwise a single case-insensitive match. Returns the registered name,
 * the candidate list when several registered names differ from the request
 * only by case, or `undefined` when nothing matches.
 *
 * Returning the candidates instead of picking one keeps the answer
 * independent of registration order, which `ensureTool` changes when it
 * moves a lazily-built tool from the factory map into the tool map (#11321).
 *
 * 日本語
 * モデルが指定したツール名を、登録済みの名前に照らして解決する。遅延ツール（deferred-tool）
 * ブリッジの両側（tool_search と tool_call）が一致させなければならない規則で行う:
 * 完全一致があればそれを優先し、なければ大文字小文字を無視した一致が 1 件だけの場合に採用する。
 * 戻り値は登録名、または大文字小文字だけが異なる登録名が複数ある場合はその候補一覧、
 * 何も一致しなければ `undefined`。
 *
 * 1 つを選ぶ代わりに候補一覧を返すことで、答えが登録順序に依存しなくなる。
 * 登録順序は、`ensureTool` が遅延構築したツールをファクトリーマップからツールマップへ
 * 移すときに変わってしまう（#11321）。
 *
 * 【補足】戻り値は `string | string[] | undefined` のユニオン型なので、呼び出し側は
 * typeof / Array.isArray で分岐して扱う（tool-call.ts、tool-search.ts、
 * permissions/classifier-transcript.ts）。候補は Set で重複除去し、sort で順序を固定している。
 */
export function resolveRegisteredToolName(
  requested: string,
  registered: readonly string[],
): string | string[] | undefined {
  if (registered.includes(requested)) return requested;
  const lower = requested.toLowerCase();
  const candidates = [
    ...new Set(registered.filter((name) => name.toLowerCase() === lower)),
  ].sort();
  if (candidates.length === 1) return candidates[0];
  return candidates.length > 1 ? candidates : undefined;
}

// Migration from old tool display names to new tool display names
// These legacy display names were used before the tool naming standardization
// 旧ツール表示名から新表示名への移行表。
// これらの旧表示名は、ツール名の標準化以前に使われていたもの。
export const ToolDisplayNamesMigration = {
  SearchFiles: ToolDisplayNames.GREP, // Old display name for Grep （Grep の旧表示名）
  FindFiles: ToolDisplayNames.GLOB, // Old display name for Glob （Glob の旧表示名）
  ReadFolder: ToolDisplayNames.LS, // Old display name for ListFiles （ListFiles の旧表示名）
  Task: ToolDisplayNames.AGENT, // Old display name for Agent (renamed from Task) （Agent の旧表示名。Task から改名）
  TodoWrite: ToolDisplayNames.TODO_WRITE, // Old display name for TodoList (renamed from TodoWrite) （TodoList の旧表示名。TodoWrite から改名）
} as const;

/**
 * Every spelling of a built-in tool, mapped to the name it is registered
 * under: the tool name itself, its display name, and the legacy aliases of
 * either. Built at module end so every table above is initialised.
 *
 * 日本語
 * 組み込みツールのあらゆる綴り（ツール名そのもの、表示名、およびそれぞれの旧名）を、
 * 登録名へ対応付けたもの。上のすべての表が初期化済みになるよう、モジュールの末尾で構築する。
 *
 * 【補足】`!lookup.has(...)` で既存キーを上書きしないので、正式名 → 表示名 → 旧名 →
 * 旧表示名 の順に優先される。
 */
const BUILTIN_TOOL_NAMES: ReadonlyMap<string, string> = (() => {
  const lookup = new Map<string, string>();
  const displayNames = ToolDisplayNames as Record<string, string>;
  for (const name of Object.values(ToolNames)) {
    lookup.set(name, name);
  }
  for (const [key, name] of Object.entries(ToolNames)) {
    const display = displayNames[key];
    if (display !== undefined && !lookup.has(display)) {
      lookup.set(display, name);
    }
  }
  for (const [legacy, name] of Object.entries(ToolNamesMigration)) {
    if (!lookup.has(legacy)) lookup.set(legacy, name);
  }
  for (const [legacyDisplay, display] of Object.entries(
    ToolDisplayNamesMigration,
  )) {
    const name = lookup.get(display);
    if (name !== undefined && !lookup.has(legacyDisplay)) {
      lookup.set(legacyDisplay, name);
    }
  }
  return lookup;
})();

/**
 * The tool name a built-in tool is registered under, given its tool name, its
 * display name, or a legacy alias of either; `undefined` for anything that is
 * not a built-in tool (an MCP tool, a discovered tool, a typo). Static, so the
 * answer does not depend on whether the tool is registered in this session.
 *
 * 日本語
 * 組み込みツールの登録名を、そのツール名・表示名・それらの旧名のいずれかから求める。
 * 組み込みツールでないもの（MCP ツール、discovered ツール、タイプミス）には `undefined` を返す。
 * 静的な表なので、そのツールがこのセッションで登録されているかどうかに答えは左右されない。
 *
 * 【補足】subagents/subagent-manager.ts、agents/runtime/workflow-orchestrator.ts、
 * permissions/classifier-transcript.ts などで、ユーザーやエージェント定義が書いたツール名の
 * 正規化に使われる。
 */
export function resolveBuiltinToolName(name: string): string | undefined {
  return BUILTIN_TOOL_NAMES.get(name);
}
