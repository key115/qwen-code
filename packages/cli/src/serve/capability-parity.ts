/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The capability parity matrix (issue #15075): which `qwen serve` capability
 * tags the Managed Agent path stands behind.
 *
 * Every legacy tag carries exactly one row, so a new tag cannot land without
 * a decision on the Managed side. `managed` names Managed evidence, which
 * `capability-parity.test.ts` checks against the code; `legacy` and `absent`
 * carry a reason instead. The matrix reports; it never requires a difference
 * to be closed.
 *
 * 日本語
 * 機能パリティ（同等性）の対応表（issue #15075）: `qwen serve` の機能タグのうち、
 * Managed Agent（マネージド実行基盤）側がどれを提供しているかを示す。
 *
 * 旧来（legacy）のタグはすべてちょうど 1 行を持つので、Managed 側での判断なしに新しい
 * タグを追加することはできない。`managed` は Managed 側の根拠（evidence）を挙げ、
 * `capability-parity.test.ts` がそれをコードと突き合わせて検証する。`legacy` と `absent`
 * は根拠の代わりに理由を持つ。この対応表は報告するだけで、差分を埋めることを要求はしない。
 */

// 【補足】このファイルの役割: 旧来のローカルデーモン（`qwen serve`）と Managed Agent
// （packages/managed-agent-server の Java 実装【推測】）の機能差を、データとして
// 一元管理する。`Record<ServeFeature, ParityRow>` 型にしているので、
// SERVE_CAPABILITY_REGISTRY に新しいタグが追加されると、ここに行を足さない限り
// 型エラーになる（追加漏れをコンパイル時に検出する仕組み）。
// 利用者は主に capability-parity.test.ts（根拠トークンの検証と対応表の固定）。

import {
  SERVE_CAPABILITY_REGISTRY,
  type ServeFeature,
} from './capabilities.js';

/**
 * The Managed route labels and templates a caller supplies, read from the
 * committed twin by the test. This module stays pure data and pure functions:
 * it ships in `dist`, where a path resolved from the source tree would be
 * wrong and the fixture, which lives in another package, is absent.
 *
 * 日本語
 * 呼び出し側が渡す、Managed 側のルートのラベルとテンプレート。テストがコミット済みの
 * 「双子（twin）」ファイルから読み取る。このモジュールは純粋なデータと純粋関数だけに
 * とどめる。`dist` に同梱されるため、ソースツリーから解決したパスは誤りになり、
 * 別パッケージにあるフィクスチャも存在しないから。
 */
export interface ManagedSurfaceSet {
  /** `SurfaceRegistry` capability of each route; a twin repeats its label. （各ルートの `SurfaceRegistry` の capability 名。双子のルートは同じラベルを繰り返す） */
  labels: ReadonlySet<string>;
  /** Every route template, as the twin records it. （双子ファイルに記録された全ルートのテンプレート） */
  routes: ReadonlySet<string>;
}

// 【補足】対応表の 3 列: 旧来のみ / 両方 / Managed のみ。`as const` で読み取り専用タプルにし、
// 次の行で要素のリテラル型ユニオンを ParityColumn として導出している。
export const PARITY_COLUMNS = ['legacy only', 'both', 'managed only'] as const;

export type ParityColumn = (typeof PARITY_COLUMNS)[number];

/**
 * `managed`: the Managed path stands behind the tag, naming its evidence.
 * `legacy`: a legacy-daemon concern the Managed control plane does not own.
 * `absent`: a Managed gap, with the reason it is deliberately absent.
 *
 * 日本語
 * `managed`: Managed 側がそのタグを提供しており、根拠を挙げる。
 * `legacy`: 旧来のデーモン固有の関心事で、Managed のコントロールプレーンは扱わない。
 * `absent`: Managed 側の欠落で、意図的に無い理由を付ける。
 */
export type ParityStanding = 'managed' | 'legacy' | 'absent';

export interface ParityRow {
  standing: ParityStanding;
  /** `managed` evidence tags, plus the row's reason for `legacy`/`absent`. （`managed` なら根拠トークン（カンマ区切り）、`legacy`/`absent` ならその行の理由） */
  evidence: string;
}

/**
 * Evidence tokens name Managed code; each kind is checked against the source
 * it points at:
 *
 * - `tool:<name>`: a Hosted Workspace profile declares the tool.
 * - `surface:<capability>`: a `SurfaceRegistry.Capability` has a mounted
 *   route in the committed twin.
 * - `docs:<path>`: the file exists (documented behavior with no route or
 *   tool to point at).
 *
 * 日本語
 * 根拠トークンは Managed 側のコードを指し、種類ごとに指し示す先と照合される:
 *
 * - `tool:<name>`: Hosted Workspace のプロファイルがそのツールを宣言している。
 * - `surface:<capability>`: `SurfaceRegistry.Capability` に、コミット済みの双子ファイル上で
 *   マウントされたルートがある。
 * - `docs:<path>`: そのファイルが存在する（指し示せるルートやツールが無い、文書化された
 *   振る舞い）。
 *
 * 【補足】下の LEGACY_ONLY / NO_MANAGED_EQUIVALENT は、理由文字列から `legacy` / `absent`
 * の行を作る小さなヘルパー（対応表を読みやすくするため）。
 */
const LEGACY_ONLY = (reason: string): ParityRow => ({
  standing: 'legacy',
  evidence: reason,
});
const NO_MANAGED_EQUIVALENT = (reason: string): ParityRow => ({
  standing: 'absent',
  evidence: reason,
});

/** The Managed standing of each legacy tag, keyed by the registry. （各旧来タグの Managed 側での立ち位置。キーはレジストリのタグ） */
export const CAPABILITY_PARITY: Record<ServeFeature, ParityRow> = {
  // --- transport and daemon discovery: only the Control plane serves these ---
  // （--- トランスポートとデーモン発見: これらはコントロールプレーンだけが提供する ---）
  health: LEGACY_ONLY('managed deploys behind its own probes, not /health'),
  daemon_status: LEGACY_ONLY('no daemon status document in Managed'),
  daemon_update: LEGACY_ONLY('Managed upgrades are deployments'),
  capabilities: NO_MANAGED_EQUIVALENT(
    'no Managed capability document; this matrix is the closest surface',
  ),
  session_create: { standing: 'managed', evidence: 'surface:SESSION_CREATE' },
  hosted_harness_private_v1: {
    standing: 'managed',
    evidence: 'docs:packages/cli/src/serve/hosted-harness-contract.ts',
  },
  managed_session_journal_delta_v1: {
    standing: 'managed',
    evidence:
      'docs:packages/cli/src/serve/hosted-harness-session/observation-routes.ts',
  },
  session_startup_config: LEGACY_ONLY(
    'a client startup config, not a Managed input',
  ),
  session_id_override: LEGACY_ONLY('clients do not choose Managed Session ids'),
  session_scope_override: LEGACY_ONLY(
    'Managed Session scope is workspace-bound',
  ),
  session_load: LEGACY_ONLY(
    'Managed loads a Session through its own harness load, not a tag',
  ),
  session_resume: LEGACY_ONLY(
    'Managed resume is host-owned, not legacy-shaped',
  ),
  unstable_session_resume: LEGACY_ONLY('deprecated alias of the legacy resume'),
  session_list: { standing: 'managed', evidence: 'surface:SESSION_LIST' },
  session_last_user_prompt_sort: LEGACY_ONLY(
    'no question-time sorting in Managed',
  ),
  session_catalog_batch: LEGACY_ONLY('no batched catalog route in Managed'),
  session_info: LEGACY_ONLY('aggregate counts are a legacy disk scan'),
  session_source_metadata: NO_MANAGED_EQUIVALENT(
    'no Managed session source metadata field',
  ),
  session_side_task: NO_MANAGED_EQUIVALENT('no Managed side-task surface'),
  session_sub_session_send: NO_MANAGED_EQUIVALENT(
    'no Managed sub-session send surface',
  ),
  session_prompt: { standing: 'managed', evidence: 'surface:TURN_SUBMIT' },
  session_retire_if_idle: NO_MANAGED_EQUIVALENT(
    'source-native retirement is available only on trusted local daemon sessions',
  ),
  turn_skill_session_effects_check: NO_MANAGED_EQUIVALENT(
    'Checks the captured native skill files before prompt enqueue',
  ),
  turn_extension_store_lease: NO_MANAGED_EQUIVALENT(
    'A local Serve child holds an installed extension generation through its turn.',
  ),
  turn_skill_file_snapshot: NO_MANAGED_EQUIVALENT(
    'optional snapshot support is restricted to trusted local daemon sessions',
  ),
  session_turn_status: NO_MANAGED_EQUIVALENT(
    'Managed reads Turns by list and get, not a status route',
  ),
  session_turn_feedback: NO_MANAGED_EQUIVALENT(
    'no Managed per-turn feedback telemetry surface',
  ),
  session_attachments: NO_MANAGED_EQUIVALENT(
    'Managed prompts carry no legacy attachment references',
  ),
  session_attachment_chunk_upload: NO_MANAGED_EQUIVALENT(
    'no Managed chunked attachment upload',
  ),
  session_attachment_list: NO_MANAGED_EQUIVALENT(
    'no Managed attachment listing',
  ),
  session_mid_turn_message_mutation: {
    standing: 'managed',
    evidence: 'surface:USER_MESSAGE_COMMAND',
  },
  session_mid_turn_message_query: {
    standing: 'managed',
    evidence: 'surface:USER_MESSAGE_QUERY',
  },
  session_mid_turn_send_now: NO_MANAGED_EQUIVALENT(
    'Managed consumes queued guidance automatically at safe model boundaries',
  ),
  session_cancel: { standing: 'managed', evidence: 'surface:TURN_CANCEL' },
  session_events: { standing: 'managed', evidence: 'surface:TAIL_EVENTS' },
  session_artifacts: { standing: 'managed', evidence: 'surface:ARTIFACT_LIST' },
  session_artifacts_persistence: {
    standing: 'managed',
    evidence: 'surface:ARTIFACT_CONTENT',
  },
  session_artifact_library: {
    standing: 'managed',
    evidence: 'surface:ARTIFACT_GET',
  },
  workspace_artifact_library: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_ARTIFACT_LIST',
  },
  workspace_artifact_library_stream: NO_MANAGED_EQUIVALENT(
    'Managed workspace artifact reads are JSON cursor pages without progressive streaming or session-summary updates',
  ),
  session_sources: NO_MANAGED_EQUIVALENT('no Managed session source list'),
  generated_ui_state: NO_MANAGED_EQUIVALENT(
    'no Managed Generated UI view state store',
  ),
  slow_client_warning: LEGACY_ONLY(
    'SSE backpressure is a legacy transport knob',
  ),
  typed_event_schema: {
    standing: 'managed',
    evidence:
      'docs:packages/cli/src/serve/hosted-harness-session/observation-routes.ts',
  },
  session_set_model: {
    standing: 'managed',
    evidence: 'surface:SESSION_MODEL_CHANGE',
  },
  client_identity: LEGACY_ONLY(
    'Managed admission is actor- and workspace-scoped',
  ),
  client_heartbeat: LEGACY_ONLY('no Managed client heartbeat'),
  session_permission_vote: {
    standing: 'managed',
    evidence: 'surface:ACTION_RESPOND',
  },
  permission_vote: { standing: 'managed', evidence: 'surface:ACTION_RESPOND' },
  workspace_mcp: { standing: 'managed', evidence: 'surface:MCP_CATALOG' },
  workspace_skills: { standing: 'managed', evidence: 'surface:SESSION_SKILLS' },
  workspace_skills_config_runtime: NO_MANAGED_EQUIVALENT(
    'no Managed skill settings mutation',
  ),
  workspace_providers: NO_MANAGED_EQUIVALENT('no Managed provider listing'),
  workspace_acp_preheat: LEGACY_ONLY('no ACP child to preheat in Managed'),
  workspace_acp_status: LEGACY_ONLY('no ACP child status in Managed'),
  auth_provider_install: NO_MANAGED_EQUIVALENT(
    'Managed auth is the Control plane bearer and signature scheme',
  ),
  workspace_memory: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_remember: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_remember_project_scope: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_remember_user_scope: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_forget: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_forget_scope: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_memory_dream: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  memory_import_v1: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  workspace_agents: NO_MANAGED_EQUIVALENT(
    'Managed agent definitions are tenant resources, not workspace files',
  ),
  workspace_agent_generate: NO_MANAGED_EQUIVALENT(
    'no Managed agent-definition generation',
  ),
  agent_collaboration_v1: {
    standing: 'managed',
    evidence: 'surface:AGENT_DEFINITION_CREATE',
  },
  workspace_env: NO_MANAGED_EQUIVALENT('no Managed workspace env route'),
  workspace_preflight: NO_MANAGED_EQUIVALENT('no Managed preflight route'),
  session_context: NO_MANAGED_EQUIVALENT('no Managed session context route'),
  session_context_usage: {
    standing: 'managed',
    evidence: 'surface:SESSION_CONTEXT_USAGE',
  },
  session_supported_commands: NO_MANAGED_EQUIVALENT(
    'no Managed supported-commands route',
  ),
  session_tasks: { standing: 'managed', evidence: 'surface:TASK_LIST' },
  session_agents: NO_MANAGED_EQUIVALENT('no Managed session agent listing'),
  session_agent_trace: {
    standing: 'managed',
    evidence: 'surface:SESSION_AGENT_TRACE',
  },
  scheduled_task_session_reuse: {
    standing: 'managed',
    evidence:
      'surface:AUTOMATION_RUN,surface:STORE_AUTOMATION_CREATE,surface:STORE_AUTOMATION_LIST,surface:STORE_AUTOMATION_RETIRE',
  },
  scheduled_task_owner_selection: NO_MANAGED_EQUIVALENT(
    'Managed automations do not accept daemon session-owner selectors',
  ),
  // Fixed-interval /loop: cron_create passes a gate through to the
  // definition, probed before each firing by the same gateCommandError the
  // daemon's scheduled-task gate uses, so a quiet watch spends no turn.
  // （固定間隔の /loop: cron_create はゲートを定義にそのまま渡し、デーモンの
  // スケジュールタスクのゲートと同じ gateCommandError で各発火の前に確認するので、
  // 変化の無い監視ではターンを消費しない）
  scheduled_task_gate: {
    standing: 'managed',
    evidence: 'tool:cron_create',
  },
  autofix_pr_watches: NO_MANAGED_EQUIVALENT(
    'no /autofix-pr watch in a Managed workspace',
  ),
  session_monitor_tool_correlation: {
    standing: 'managed',
    evidence: 'tool:monitor',
  },
  session_stats: {
    standing: 'managed',
    evidence: 'surface:SESSION_MODEL_STATISTICS',
  },
  session_lsp: NO_MANAGED_EQUIVALENT('no LSP in the Managed execution profile'),
  session_resources: {
    standing: 'managed',
    evidence: 'surface:SESSION_RESOURCES',
  },
  session_status: NO_MANAGED_EQUIVALENT(
    'Managed Sessions are read, not status-probed',
  ),
  session_close: { standing: 'managed', evidence: 'surface:SESSION_CLOSE' },
  session_archive: { standing: 'managed', evidence: 'surface:SESSION_ARCHIVE' },
  session_archive_idle_guard: {
    standing: 'managed',
    evidence: 'surface:SESSION_UNARCHIVE',
  },
  session_storage_conflict_repair: NO_MANAGED_EQUIVALENT(
    'durable store owns storage conflicts',
  ),
  session_metadata: NO_MANAGED_EQUIVALENT(
    'Managed renames a Session and has no metadata bag',
  ),
  session_organization: NO_MANAGED_EQUIVALENT(
    'no Managed session organization route',
  ),
  session_export: { standing: 'managed', evidence: 'surface:TRANSCRIPT_QUERY' },
  standalone_sessions_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no standalone lane',
  ),
  standalone_session_options_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no standalone lane',
  ),
  session_transcript: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  session_transcript_pagination: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  session_turn_navigation: {
    standing: 'managed',
    evidence: 'surface:TURN_GET',
  },
  mcp_guardrails: NO_MANAGED_EQUIVALENT('no Managed MCP client budget'),
  // Managed manages a Session's MCP servers through the Harness, revision
  // checked and idempotent (add, edit, remove, enable, disable, reload,
  // restart). Two differences: the daemon's routes mutate workspace-level
  // configuration, and Managed answers `supported: false` unless the Harness
  // advertises `session-mcp-management/1`. The routes are mounted either way,
  // so the row claims the surface and records both limits here.
  //
  // 日本語
  // Managed はセッションの MCP サーバーを Harness 経由で、リビジョン確認付き・冪等に
  // 管理する（追加・編集・削除・有効化・無効化・再読み込み・再起動）。違いは 2 つ:
  // デーモンのルートはワークスペース単位の設定を変更するのに対し、Managed は Harness が
  // `session-mcp-management/1` を広告しない限り `supported: false` を返す。どちらの場合も
  // ルートはマウントされているので、この行はその経路を提供していると主張し、両方の制限を
  // ここに記録する。
  workspace_mcp_manage: {
    standing: 'managed',
    evidence: 'surface:MCP_MANAGEMENT',
  },
  mcp_guardrail_events: NO_MANAGED_EQUIVALENT('no Managed MCP client budget'),
  external_tool_guard: NO_MANAGED_EQUIVALENT(
    'no external per-tool policy provider on the Managed execution boundary',
  ),
  mcp_server_runtime_mutation: {
    standing: 'managed',
    evidence: 'surface:MCP_MANAGEMENT',
  },
  workspace_file_read: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_FILES_READ',
  },
  workspace_file_bytes: NO_MANAGED_EQUIVALENT('no Managed raw byte read route'),
  workspace_file_read_cursor: NO_MANAGED_EQUIVALENT(
    'no Managed byte-cursor paging',
  ),
  workspace_file_write: {
    standing: 'managed',
    evidence: 'tool:write_file,tool:edit',
  },
  workspace_file_upload: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_FILES_UPLOAD',
  },
  workspace_file_delete: NO_MANAGED_EQUIVALENT('no Managed file delete route'),
  workspace_directory_create: NO_MANAGED_EQUIVALENT(
    'no Managed directory create route',
  ),
  workspace_directory_delete: NO_MANAGED_EQUIVALENT(
    'no Managed directory delete route',
  ),
  session_approval_mode_control: {
    standing: 'managed',
    evidence: 'surface:SESSION_APPROVAL_CHANGE',
  },
  workspace_tool_toggle: NO_MANAGED_EQUIVALENT('no Managed tool toggle route'),
  workspace_skill_settings_toggle: NO_MANAGED_EQUIVALENT(
    'no Managed skill settings mutation',
  ),
  workspace_skill_settings_batch_toggle: NO_MANAGED_EQUIVALENT(
    'no Managed skill settings mutation',
  ),
  user_skill_activation: NO_MANAGED_EQUIVALENT(
    'no Managed user skill settings mutation',
  ),
  workspace_session_refresh: NO_MANAGED_EQUIVALENT(
    'no Managed session refresh route',
  ),
  extension_batch_activation_v2: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_activation_explicit_refresh: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  workspace_skill_manage: NO_MANAGED_EQUIVALENT(
    'no Managed skill management route',
  ),
  skill_archive_install: NO_MANAGED_EQUIVALENT(
    'no Managed native Skill archive installation or receipt route',
  ),
  skill_zip_file_source: NO_MANAGED_EQUIVALENT(
    'no Managed daemon-local Skill ZIP source or receipt route',
  ),
  web_shell_brand: {
    standing: 'managed',
    evidence: 'docs:packages/web-shell/README.md',
  },
  workspace_settings: NO_MANAGED_EQUIVALENT('no Managed settings route'),
  workspace_model_preferences: NO_MANAGED_EQUIVALENT(
    'no Managed model preferences route',
  ),
  workspace_permissions: NO_MANAGED_EQUIVALENT('no Managed permissions route'),
  workspace_voice: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  workspace_voice_transcription: NO_MANAGED_EQUIVALENT(
    'no Managed voice route',
  ),
  workspace_trust: NO_MANAGED_EQUIVALENT(
    'Managed Workspace admission is grants and actors, not folder trust',
  ),
  workspace_trust_grant: NO_MANAGED_EQUIVALENT(
    'Managed Workspace admission is grants and actors, not folder trust',
  ),
  workspace_trust_hot_reload: NO_MANAGED_EQUIVALENT(
    'Managed Workspace admission is grants and actors, not folder trust',
  ),
  workspace_init: NO_MANAGED_EQUIVALENT('no Managed workspace init route'),
  workspace_github_setup: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub setup route',
  ),
  workspace_github_prs: NO_MANAGED_EQUIVALENT('no Managed GitHub PRs route'),
  workspace_github_pr_files: NO_MANAGED_EQUIVALENT(
    'no Managed GitHub PR files route',
  ),
  workspace_git_log_exclude_refs: NO_MANAGED_EQUIVALENT(
    'no Managed git log exclude-refs route',
  ),
  workspace_git_worktrees: NO_MANAGED_EQUIVALENT(
    'Managed lists, inspects and cleans up its own Session worktrees, not the repository-wide Git worktree set',
  ),
  workspace_git_check_ignore: NO_MANAGED_EQUIVALENT(
    'no Managed Git ignore query route',
  ),
  workspace_input_history: NO_MANAGED_EQUIVALENT(
    'no Managed input history route',
  ),
  workspace_mcp_restart: {
    standing: 'managed',
    evidence: 'surface:MCP_MANAGEMENT',
  },
  session_recap: {
    standing: 'managed',
    evidence: 'surface:SIDE_QUERY_CREATE',
  },
  session_mod_rows: NO_MANAGED_EQUIVALENT('no Managed Mod row route'),
  session_generation: NO_MANAGED_EQUIVALENT(
    'no Managed stateless generation route',
  ),
  workspace_generation: NO_MANAGED_EQUIVALENT(
    'no Managed stateless generation route',
  ),
  session_btw: {
    standing: 'managed',
    evidence: 'surface:SIDE_QUERY_CREATE',
  },
  session_btw_stream: {
    standing: 'managed',
    evidence: 'surface:SIDE_QUERY_STREAM',
  },
  session_shell_command: {
    standing: 'managed',
    evidence: 'tool:run_shell_command',
  },
  mcp_workspace_pool: NO_MANAGED_EQUIVALENT('no Managed MCP pool'),
  mcp_pool_restart: NO_MANAGED_EQUIVALENT('no Managed MCP pool'),
  require_auth: NO_MANAGED_EQUIVALENT(
    'every Managed route is authenticated; there is no loopback opt-out',
  ),
  allow_origin: LEGACY_ONLY('browser CORS opt-in belongs to the local daemon'),
  auth_device_flow: NO_MANAGED_EQUIVALENT(
    'Managed auth is the Control plane bearer and signature scheme',
  ),
  permission_mediation: {
    standing: 'managed',
    evidence: 'surface:ACTION_RESPOND,surface:SESSION_APPROVAL',
  },
  prompt_absolute_deadline: NO_MANAGED_EQUIVALENT(
    'no Managed prompt deadline knob',
  ),
  writer_idle_timeout: NO_MANAGED_EQUIVALENT(
    'a TUI writer timeout; Managed has no TUI writer',
  ),
  non_blocking_prompt: { standing: 'managed', evidence: 'surface:TURN_SUBMIT' },
  session_language: NO_MANAGED_EQUIVALENT('no Managed language route'),
  user_language_sync: NO_MANAGED_EQUIVALENT('no Managed language route'),
  session_message_deletion: NO_MANAGED_EQUIVALENT(
    'no Managed message deletion route',
  ),
  session_rewind: NO_MANAGED_EQUIVALENT('no Managed rewind route'),
  workspace_hooks: { standing: 'managed', evidence: 'surface:HOOK_CATALOG' },
  session_hooks: { standing: 'managed', evidence: 'surface:HOOK_CATALOG' },
  workspace_extensions: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  session_branch: NO_MANAGED_EQUIVALENT('no Managed branch route'),
  session_branch_worktree: NO_MANAGED_EQUIVALENT('no Managed branch route'),
  rate_limit: NO_MANAGED_EQUIVALENT('no Managed rate-limit knob'),
  workspace_reload: NO_MANAGED_EQUIVALENT('no Managed reload route'),
  workspace_model_reload: NO_MANAGED_EQUIVALENT(
    'the model is chosen per Session, not reloaded per workspace',
  ),
  channel_delivery: {
    standing: 'managed',
    evidence: 'surface:CHANNEL_DELIVERY_GET',
  },
  channel_reload: NO_MANAGED_EQUIVALENT('no Managed channel reload route'),
  channel_control: NO_MANAGED_EQUIVALENT('no Managed channel control route'),
  channel_management: { standing: 'managed', evidence: 'surface:CHANNEL_LIST' },
  channel_delete_config_loss_convergence: NO_MANAGED_EQUIVALENT(
    'no Managed channel delete route',
  ),
  workspace_channel_observed_contacts: NO_MANAGED_EQUIVALENT(
    'no Managed observed-contact route',
  ),
  multi_workspace_sessions: LEGACY_ONLY(
    'a daemon hosting several runtimes; Managed scopes by Workspace',
  ),
  multi_workspace_session_rewind: LEGACY_ONLY(
    'a daemon hosting several runtimes; Managed scopes by Workspace',
  ),
  multi_workspace_session_shell: LEGACY_ONLY(
    'a daemon hosting several runtimes; Managed scopes by Workspace',
  ),
  dynamic_workspace_registration: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_REGISTER',
  },
  persistent_workspace_registration: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_REGISTRATION_GET',
  },
  workspace_display_name: NO_MANAGED_EQUIVALENT(
    'Workspace identity is the registered directory',
  ),
  workspace_order: NO_MANAGED_EQUIVALENT(
    'daemon-local workspace presentation order',
  ),
  scratch_workspace_registration: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_CREATE',
  },
  git_workspace_clone: NO_MANAGED_EQUIVALENT(
    'the Managed workspace creation surface only creates empty directories',
  ),
  workspace_runtime_removal: NO_MANAGED_EQUIVALENT(
    'no Managed Workspace removal route',
  ),
  workspace_directories: NO_MANAGED_EQUIVALENT(
    'a Managed Workspace exposes one root; there is no extra-directory list',
  ),
  native_directory_picker: LEGACY_ONLY(
    'a daemon-host dialog; Managed has none',
  ),
  workspace_runtime: {
    standing: 'managed',
    evidence: 'surface:WORKSPACE_DIRECTORIES',
  },
  workspace_runtime_stop: NO_MANAGED_EQUIVALENT(
    'no Managed Workspace stop route',
  ),
  workspace_local_open: LEGACY_ONLY('a daemon-host open; Managed has none'),
  workspace_local_terminal: LEGACY_ONLY(
    'a daemon-host terminal; Managed has none',
  ),
  workspace_qualified_rest_core: NO_MANAGED_EQUIVALENT(
    'Managed routes already name their Workspace in the path',
  ),
  workspace_qualified_voice: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  workspace_qualified_memory: NO_MANAGED_EQUIVALENT(
    'issue #15075: no equivalent Workspace memory-file API; personal MemoryStores use explicit Session binding',
  ),
  extension_management_v2: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_list_details: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_state: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_git_credentials: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  extension_local_path_install: NO_MANAGED_EQUIVALENT(
    'Managed packages use a separate Session-pinned lifecycle contract',
  ),
  workspace_persisted_transcript: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  workspace_session_export: {
    standing: 'managed',
    evidence: 'surface:TRANSCRIPT_QUERY',
  },
  workspace_archived_session_export: {
    standing: 'managed',
    evidence: 'surface:ITEM_LIST',
  },
  workspace_session_live_state: NO_MANAGED_EQUIVALENT(
    'no Managed live-state snapshot',
  ),
  workspace_session_live_state_batch: NO_MANAGED_EQUIVALENT(
    'no Managed live-state snapshot',
  ),
  restart_recovery: NO_MANAGED_EQUIVALENT(
    'no Managed restart recovery surface',
  ),
  workspace_session_metadata: NO_MANAGED_EQUIVALENT(
    'Managed renames a Session and has no metadata bag',
  ),
  session_worktree_persistence_v1: NO_MANAGED_EQUIVALENT(
    'Managed persists Session-owned worktrees, but its descriptor has no per-response persisted-v1 attestation',
  ),
  session_worktree_reset_v1: NO_MANAGED_EQUIVALENT(
    'Managed worktree inspect and cleanup do not transfer checkout ownership to a fresh replacement Session',
  ),
  session_worktree_restore_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no retained-chat snapshot selector, Git reconstruction, and owner-attested restore session flow',
  ),
  session_worktree_branch_v1: NO_MANAGED_EQUIVALENT(
    'Managed allocates an initial branch during worktree creation, but has no post-create create-branch-here operation',
  ),
  session_worktree_handoff_v1: NO_MANAGED_EQUIVALENT(
    'Managed has no operation that moves a Session and its work between its worktree and the local checkout',
  ),
  workspace_qualified_acp: LEGACY_ONLY('no ACP in Managed'),
  client_mcp_over_ws: NO_MANAGED_EQUIVALENT(
    'no client-hosted MCP over the Managed transport',
  ),
  cdp_tunnel_over_ws: NO_MANAGED_EQUIVALENT('no Managed CDP tunnel'),
  browser_automation_mcp: NO_MANAGED_EQUIVALENT('no Managed CDP tunnel'),
  voice_transcribe: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  realtime_voice: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  realtime_voice_web: NO_MANAGED_EQUIVALENT('no Managed voice route'),
  // The Managed terminal is a WebSocket upgrade; its admission ticket is
  // minted over the labelled terminal-ticket route, with the design as
  // secondary evidence.
  // （Managed のターミナルは WebSocket のアップグレードで、その入場チケットはラベル付きの
  // terminal-ticket ルートで発行される。設計文書は補助的な根拠）
  web_terminal: {
    standing: 'managed',
    evidence:
      'surface:SESSION_TERMINAL_TICKET,docs:docs/design/2026-11-10-managed-web-terminal.md',
  },
};

// 【補足】capabilityParityMatrix() の戻り値。プロパティ名に空白を含むので引用符付きの
// キーになっている。'managed only' は旧来タグを持たないので ServeFeature ではなく string。
export interface CapabilityParityMatrix {
  'legacy only': ServeFeature[];
  both: ServeFeature[];
  'managed only': string[];
}

/**
 * Managed route labels with no legacy tag behind them, and why each is not a
 * parity claim. These are Managed operations the daemon models differently
 * rather than capabilities the daemon lacks; the two-column reading above
 * already accounts for them, so listing them as "managed only" would only
 * restate that.
 *
 * 日本語
 * 旧来のタグが背後に無い Managed のルートラベルと、それぞれがパリティの主張ではない理由。
 * これらはデーモンに欠けている機能ではなく、デーモンが別の形でモデル化している
 * Managed の操作である。上の 2 列での読み方で既に説明がついているので、
 * 「managed only」として列挙しても同じことを言い直すだけになる。
 * 【補足】managedOnlyLabels() はこの集合に含まれるラベルを「Managed のみ」列から除外する。
 */
export const MANAGED_ONLY_NOT_A_GAP = new Set([
  // Covered by a legacy tag the row maps at a different granularity.
  // （行が別の粒度で対応付けている旧来タグでカバーされているもの）
  'SESSION_GET',
  'SESSION_RENAME',
  'SESSION_DELETE',
  'SESSION_OPERATION_GET',
  'SESSION_MODELS',
  'SESSION_MCP',
  'SESSION_OPTIONS',
  'ITEM_LIST',
  'TOOL_RESULT_GET',
  'TURN_LIST',
  'TASK_GET',
  'TASK_CANCEL',
  'TASK_EVENT_LIST',
  'ACTION_GET',
  'ACTION_LIST',
  'WORKSPACE_GET',
  'WORKSPACE_LIST',
  'WORKSPACE_DIRECTORY_CHECK',
  'WORKSPACE_FILES_QUERY',
  'WORKSPACE_FILES_READ',
  'WORKSPACE_FILES_UPLOAD_QUERY',
  // Tenant resources and admission the daemon has no counterpart for.
  // （デーモンに対応物の無い、テナントのリソースと入場制御）
  'AGENT_DEFINITION_GET',
  'AGENT_DEFINITION_UPDATE',
  'AUTOMATION_CREATE',
  'AUTOMATION_GET',
  'AUTOMATION_LIST',
  'AUTOMATION_RETIRE',
  'AUTOMATION_RUN_LIST',
  'AUTOMATION_UPDATE',
  'CHANNEL_DELIVERY_LIST',
  'RUNTIME_NODE_LIST',
  // Loopback operator registration has no client capability.
  // （ループバック（ローカル）の運用者向け登録で、クライアント向けの機能ではない）
  'EXTERNAL_STORAGE_REGISTER',
  'EXTERNAL_WORKSPACE_MATERIALIZE',
  // Internal relay MCP leg the Hosted Harness connects back to, behind the
  // relay credential, never a client capability.
  // （Hosted Harness が中継用の資格情報を使って接続し返す内部の中継 MCP 区間。
  // クライアント向けの機能ではない）
  'INTERNAL_CLIENT_FILES_MCP',
  // Internal work poll and request replies the Hosted Harness calls with its
  // bearer token to claim released Sessions and answer requests for the ones
  // it holds, never a client capability.
  // （Hosted Harness が自身のベアラートークンで呼ぶ内部の作業ポーリングとリクエスト応答。
  // 解放されたセッションを引き取り、保持中のセッションへのリクエストに答えるためのもので、
  // クライアント向けの機能ではない）
  'HARNESS_WORK_POLL',
  'HARNESS_WORK_REPLY',
  // Internal writer and publication routes: between the control plane and its
  // own stores, behind writer credentials, never a client capability.
  // （内部の書き込み・公開ルート: コントロールプレーンと自身のストアの間のもので、
  // 書き込み用資格情報の背後にあり、クライアント向けの機能ではない）
  'PUB_ADMISSION_PREPARE',
  'PUB_FINISH',
  'PUB_FINISHED',
  'PUB_GRANT',
  'PUB_OPERATION_GET',
  'PUB_OPERATION_RECOVER',
  'PUB_RANGE',
  'PUB_RECEIPT_COMMIT',
  'PUB_RECEIPT_VERIFY',
  'PUB_RESOURCE',
  'PUB_SEGMENT',
  'PUB_STREAM_PREFIX',
  'PUB_STREAM_SEAL',
  'STORE_APPROVAL_QUERY',
  'STORE_MODEL_CONFIG_QUERY',
  'STORE_MEMORY_QUERY',
  'STORE_USER_MESSAGE_CLAIM',
  'STORE_EVENT_INGEST',
  'STORE_EXECUTION_AUTHORIZE',
  'STORE_LIFECYCLE_AUTHORIZE',
  'STORE_RECOVERY_BLOCK',
  'STORE_RESOURCE_GET',
  'STORE_RESOURCE_ALLOCATE',
  'STORE_RESOURCE_UPLOAD',
  'STORE_RESOURCE_FINALIZE',
  'STORE_RESTORE',
  'STORE_SIDE_QUERY',
  'STORE_SNAPSHOT_GET',
  'STORE_SNAPSHOT_PAGES',
  'STORE_SNAPSHOT_PUBLISH',
  'STORE_TOOL_RESULT_PUBLISH',
  'STORE_TRANSACTION_COMMIT',
  'STORE_TRANSACTION_LIST',
  'STORE_WRITER_ACQUIRE',
  'STORE_WRITER_RENEW',
  'STORE_WRITER_SEAL',
  // Internal channel-adapter surface: between the control plane and its trusted
  // adapter deployment (tenant header + isolated internal listener), never a
  // client capability. The PR-watch binding/injection routes are the same
  // trusted-adapter surface for bound-session proactive delivery.
  // （内部のチャネルアダプター経路: コントロールプレーンと信頼されたアダプターの
  // デプロイ（テナントヘッダー + 隔離された内部リスナー）の間のもので、クライアント向けの
  // 機能ではない。PR 監視のバインド / 注入ルートも、紐付けられたセッションへの能動的な
  // 配信のための同じ信頼済みアダプター経路）
  'CHANNEL_ADAPTER_REGISTER',
  'CHANNEL_ADAPTER_DISCONNECT',
  'CHANNEL_ADAPTER_INBOUND',
  'CHANNEL_ADAPTER_DELIVERY_CLAIM',
  'CHANNEL_ADAPTER_DELIVERY_RECEIPT',
  'CHANNEL_ADAPTER_DELIVERY_RESEND',
  'PR_WATCH_BINDING_CREATE',
  'PR_WATCH_BINDING_LIST',
  'PR_WATCH_BINDING_RETIRE',
  'PR_WATCH_INJECT',
]);

/**
 * The Managed capabilities the matrix reports with no legacy counterpart.
 * Each entry is a real gap, not an exclusion: the Managed path serves it and
 * `SERVE_CAPABILITY_REGISTRY` has no tag for it. Pinning the list makes the
 * column checked — a route added or removed without a decision fails the
 * suite — while the signal stays visible to whoever reads the matrix.
 *
 * The extension labels describe the Managed package lifecycle, whose
 * Session-pinned contract differs from the daemon's extension APIs.
 * `SESSION_CONTEXT_COMPRESSION` compresses a Session's context,
 * `SESSION_RECOVERY_QUERY` reads a Session's recovery state and
 * `SESSION_RECOVERY_RECHECK` re-runs its recovery checks.
 * Personal MemoryStore create/list differs from Workspace memory-file CRUD.
 *
 * 日本語
 * 対応表が「旧来側に対応物なし」として報告する Managed の機能。各エントリーは除外ではなく
 * 本物の差分で、Managed 側は提供しているが `SERVE_CAPABILITY_REGISTRY` にはタグが無い。
 * このリストを固定することで列がチェックされる（判断なしにルートが追加・削除されると
 * テストスイートが失敗する）一方、対応表を読む人にはそのシグナルが見えたまま残る。
 *
 * extension 系のラベルは Managed のパッケージのライフサイクルを表し、その
 * セッション固定（Session-pinned）の契約はデーモンの拡張 API とは異なる。
 * `SESSION_CONTEXT_COMPRESSION` はセッションのコンテキストを圧縮し、
 * `SESSION_RECOVERY_QUERY` はセッションの復旧状態を読み、
 * `SESSION_RECOVERY_RECHECK` は復旧チェックを再実行する。
 * 個人用 MemoryStore の作成・一覧は、ワークスペースのメモリーファイルの CRUD とは異なる。
 */
export const MANAGED_ONLY_REPORTED: readonly string[] = [
  'CLIENT_FILES_REGISTER',
  'CLIENT_FILES_RESPOND',
  'CLIENT_FILES_STATUS',
  'CLIENT_FILES_STREAM',
  'CLIENT_FILES_UNREGISTER',
  'EXTENSION_ARCHIVE',
  'EXTENSION_CONFIG_APPLY',
  'EXTENSION_CONFIG_GET',
  'EXTENSION_GET',
  'EXTENSION_INSPECTION',
  'EXTENSION_LIST',
  'EXTENSION_OPERATION',
  'EXTENSION_PUBLISH',
  'EXTENSION_SETTINGS_GET',
  'EXTENSION_SETTINGS_SET',
  'MEMORY_STORE_CREATE',
  'MEMORY_STORE_LIST',
  'RUNTIME_SKILL_IMPORT',
  'SESSION_ACTIVITY',
  'SESSION_ACTIVITY_STATS',
  'SESSION_CONTEXT_COMPRESSION',
  'SESSION_RECOVERY_QUERY',
  'SESSION_RECOVERY_RECHECK',
  'SESSION_WORKTREE',
  'SIDE_QUERY_CANCEL',
  'SIDE_QUERY_CONTEXT',
  'SIDE_QUERY_GET',
  'SIDE_QUERY_LIST',
];

/**
 * Every `surface:` target a row cites, so a claim is one place only.
 * （いずれかの行が引用している `surface:` の対象すべて。主張が 1 か所だけになるようにする）
 * 【補足】`managed` 行の evidence をカンマで分割し、`surface:XXX` の XXX を集める。 */
function citedLabels(): Set<string> {
  const cited = new Set<string>();
  for (const row of Object.values(CAPABILITY_PARITY)) {
    if (row.standing !== 'managed') continue;
    for (const token of row.evidence.split(',')) {
      const match = /^surface:(.+)$/.exec(token.trim());
      if (match) cited.add(match[1]!);
    }
  }
  return cited;
}

/**
 * The Managed route labels no row cites: a route the Managed control plane
 * serves with no legacy tag behind it. Derived from the twin, so a newly
 * mounted route shows up here instead of needing a hand edit.
 *
 * 日本語
 * どの行からも引用されていない Managed のルートラベル: Managed のコントロールプレーンが
 * 提供しているが、背後に旧来のタグが無いルート。双子ファイルから導出するので、
 * 新たにマウントされたルートは手作業の編集なしにここに現れる
 * （MANAGED_ONLY_NOT_A_GAP に含まれるものは除き、名前順にソートして返す）。
 */
export function managedOnlyLabels(surface: ManagedSurfaceSet): string[] {
  const cited = citedLabels();
  return [...surface.labels]
    .filter((label) => !cited.has(label))
    .filter((label) => !MANAGED_ONLY_NOT_A_GAP.has(label))
    .sort();
}

// 【補足】3 列の対応表を組み立てる。レジストリの各タグを、managed なら「both」、
// legacy / absent なら「legacy only」に振り分け、「managed only」は managedOnlyLabels()
// の結果を使う。
export function capabilityParityMatrix(
  surface: ManagedSurfaceSet,
): CapabilityParityMatrix {
  const legacyOnly: ServeFeature[] = [];
  const both: ServeFeature[] = [];
  for (const tag of Object.keys(SERVE_CAPABILITY_REGISTRY) as ServeFeature[]) {
    const row = CAPABILITY_PARITY[tag];
    (row.standing === 'managed' ? both : legacyOnly).push(tag);
  }
  return {
    'legacy only': legacyOnly,
    both,
    'managed only': managedOnlyLabels(surface),
  };
}
