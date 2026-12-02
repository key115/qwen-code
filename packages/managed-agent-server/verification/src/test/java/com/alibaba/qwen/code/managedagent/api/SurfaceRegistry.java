package com.alibaba.qwen.code.managedagent.api;

import java.util.EnumSet;
import java.util.Set;

/**
 * The versioned surface registry (design D5, issue #13535 R2): one constant
 * per implemented route of this server — every public ({@code /v1/agents}),
 * WebShell ({@code /api/agent/web-shell/v1}) and internal ({@code /internal})
 * handler method of the module's controllers, with the route's capability and
 * the admission rule class that answers for it today. The Spring-mounted
 * handler set is kept in exact bijection with these constants by
 * {@code SurfaceRegistryGateTest}, and today's per-route admission is pinned
 * by {@code SurfaceAdmissionAcceptanceTest}; rule flips towards the actor
 * roles land with contract v1.37 in slice C and change this file with them.
 *
 * <p>Rule classes name today's admission as implemented, after the design's
 * D5 vocabulary. Where a route's behaviour splits by Session kind (bound vs
 * legacy), the registered class is the bound-Session class and the class
 * documents the legacy fallback. The design's {@code legacy_create} and
 * {@code legacy_tenant} names are kept here as the documented names of those
 * legacy arms rather than as separate classes, because a route carries
 * exactly one rule class.
 *
 * バージョン管理するインターフェースのレジストリ（設計 D5、#13535 R2）。
 * 本モジュールのコントローラーが実装する公開 /v1/agents、WebShell /api/agent/web-shell/v1、内部
 * /internal の各ルートに一つずつ定数を置き、その機能と現在の受け入れ規則のクラスを示す。
 * SurfaceRegistryGateTest は Spring が登録するハンドラー集合と定数の一対一対応を守り、
 * SurfaceAdmissionAcceptanceTest は各ルートの現行規則を検査する。アクターロールへの移行に伴う
 * 規則の変更はスライス C、契約 v1.37 でこのファイルと一緒に反映する。規則クラスは設計 D5
 * の用語で現在の実装を表す。紐付け済みの Session と旧形式の Session で動作が異なるルートは、
 * 紐付け済み側のクラスを登録し、旧形式の動作はそのクラス内に記述する。各ルートはちょうど一つの
 * 規則クラスを持つため、設計の legacy_create と legacy_tenant は別クラスにはせず、旧形式の分岐名
 * として記載する。
 */
public enum SurfaceRegistry {
    PUBLIC_SIDE_QUERY_CREATE(Method.POST, "/v1/agents/sessions/{sessionId}/side-queries",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_OPERATOR, EnumSet.of(Capability.SIDE_QUERY_CREATE)),
    WEBSHELL_SIDE_QUERY_CREATE(Method.POST, "/api/agent/web-shell/v1/session-side-queries/create",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_OPERATOR, EnumSet.of(Capability.SIDE_QUERY_CREATE)),
    PUBLIC_SIDE_QUERY_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_LIST)),
    WEBSHELL_SIDE_QUERY_LIST(Method.POST, "/api/agent/web-shell/v1/session-side-queries/list",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_LIST)),
    PUBLIC_SIDE_QUERY_CONTEXT(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries/context",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CONTEXT)),
    WEBSHELL_SIDE_QUERY_CONTEXT(Method.POST, "/api/agent/web-shell/v1/session-side-queries/context",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CONTEXT)),
    PUBLIC_SIDE_QUERY_GET(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries/{queryId}",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_GET)),
    WEBSHELL_SIDE_QUERY_GET(Method.POST, "/api/agent/web-shell/v1/session-side-queries/get",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_GET)),
    PUBLIC_SIDE_QUERY_CANCEL(Method.POST, "/v1/agents/sessions/{sessionId}/side-queries/{queryId}/cancel",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CANCEL)),
    WEBSHELL_SIDE_QUERY_CANCEL(Method.POST, "/api/agent/web-shell/v1/session-side-queries/cancel",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_CANCEL)),
    PUBLIC_SIDE_QUERY_STREAM(Method.GET, "/v1/agents/sessions/{sessionId}/side-queries/{queryId}/events",
            Surface.PUBLIC, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_STREAM)),
    WEBSHELL_SIDE_QUERY_STREAM(Method.POST, "/api/agent/web-shell/v1/session-side-queries/stream",
            Surface.WEBSHELL, RuleClass.SIDE_QUERY_ACTOR, EnumSet.of(Capability.SIDE_QUERY_STREAM)),
    WEBSHELL_CLIENT_FILES_REGISTER(Method.POST, "/api/agent/web-shell/v1/client-files/register",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_OPERATOR, EnumSet.of(Capability.CLIENT_FILES_REGISTER)),
    WEBSHELL_CLIENT_FILES_UNREGISTER(Method.POST, "/api/agent/web-shell/v1/client-files/unregister",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_OPERATOR, EnumSet.of(Capability.CLIENT_FILES_UNREGISTER)),
    WEBSHELL_CLIENT_FILES_STATUS(Method.POST, "/api/agent/web-shell/v1/client-files/status",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_ACTOR, EnumSet.of(Capability.CLIENT_FILES_STATUS)),
    WEBSHELL_CLIENT_FILES_STREAM(Method.POST, "/api/agent/web-shell/v1/client-files/requests/stream",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_ACTOR, EnumSet.of(Capability.CLIENT_FILES_STREAM)),
    WEBSHELL_CLIENT_FILES_RESPOND(Method.POST, "/api/agent/web-shell/v1/client-files/responses",
            Surface.WEBSHELL, RuleClass.CLIENT_FILES_ACTOR, EnumSet.of(Capability.CLIENT_FILES_RESPOND)),
    INTERNAL_CLIENT_FILES_MCP(Method.POST, "/internal/managed-client-files/v1/sessions/{sessionId}/mcp",
            Surface.INTERNAL, RuleClass.INTERNAL_CLIENT_FILES, EnumSet.of(Capability.INTERNAL_CLIENT_FILES_MCP)),
    INTERNAL_HARNESS_WORK_POLL(Method.POST, "/internal/managed-harness-work/v1/poll",
            Surface.INTERNAL, RuleClass.INTERNAL_HARNESS_WORK, EnumSet.of(Capability.HARNESS_WORK_POLL)),
    INTERNAL_HARNESS_WORK_REPLY(Method.POST, "/internal/managed-harness-work/v1/requests/{requestId}:reply",
            Surface.INTERNAL, RuleClass.INTERNAL_HARNESS_WORK, EnumSet.of(Capability.HARNESS_WORK_REPLY)),
    INTERNAL_SIDE_QUERY_INPUT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/input",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_TRANSACTIONS(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/transactions",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RESOURCES_READ(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/resources/read",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_MODEL_CONFIG(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/model-config",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RESOURCES_STAGE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/resources/stage",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_INPUT_READY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/input-ready",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RUNNING(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/running",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_RESULT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/result",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    INTERNAL_SIDE_QUERY_HEARTBEAT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/side-queries/{queryId}/heartbeat",
            Surface.INTERNAL, RuleClass.INTERNAL_SIDE_QUERY, EnumSet.of(Capability.STORE_SIDE_QUERY)),
    PUBLIC_MEMORY_STORE_CREATE(Method.POST, "/v1/agents/memory-stores",
            Surface.PUBLIC, RuleClass.PERSONAL_MEMORY, EnumSet.of(Capability.MEMORY_STORE_CREATE)),
    PUBLIC_MEMORY_STORE_LIST(Method.GET, "/v1/agents/memory-stores",
            Surface.PUBLIC, RuleClass.PERSONAL_MEMORY, EnumSet.of(Capability.MEMORY_STORE_LIST)),
    INTERNAL_MEMORY_QUERY(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/memory:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_MEMORY_QUERY)),
    INTERNAL_AUTOMATION_CREATE(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/automations:create",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_AUTOMATION_CREATE)),
    INTERNAL_AUTOMATION_LIST(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/automations:list",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_AUTOMATION_LIST)),
    INTERNAL_AUTOMATION_RETIRE(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/automations:retire",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_AUTOMATION_RETIRE)),
    PUBLIC_SESSION_ACTIVITY_STATS(Method.GET, "/v1/agents/sessions/{sessionId}/activity-stats",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY_STATS)),
    WEBSHELL_SESSION_ACTIVITY_STATS(Method.POST, "/api/agent/web-shell/v1/session-activity-stats/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY_STATS)),
    PUBLIC_SESSION_ACTIVITY(Method.GET, "/v1/agents/sessions/{sessionId}/activity",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY)),
    WEBSHELL_SESSION_ACTIVITY(Method.POST, "/api/agent/web-shell/v1/session-activity/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_ACTIVITY)),
    PUBLIC_SESSION_CONTEXT_USAGE(Method.GET, "/v1/agents/sessions/{sessionId}/context-usage",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_CONTEXT_USAGE)),
    WEBSHELL_SESSION_CONTEXT_USAGE(Method.POST, "/api/agent/web-shell/v1/session-context-usage/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_CONTEXT_USAGE)),
    PUBLIC_SESSION_MODEL_STATISTICS(Method.GET, "/v1/agents/sessions/{sessionId}/stats",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_MODEL_STATISTICS)),
    WEBSHELL_SESSION_MODEL_STATISTICS(Method.POST, "/api/agent/web-shell/v1/session-stats/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_MODEL_STATISTICS)),
    PUBLIC_SESSION_RESOURCES(Method.GET, "/v1/agents/sessions/{sessionId}/resources",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_RESOURCES)),
    WEBSHELL_SESSION_RESOURCES(Method.POST, "/api/agent/web-shell/v1/session-resources/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_RESOURCES)),
    PUBLIC_SESSION_AGENT_TRACE(Method.GET, "/v1/agents/sessions/{sessionId}/agent-trace",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_AGENT_TRACE)),
    WEBSHELL_SESSION_AGENT_TRACE(Method.POST, "/api/agent/web-shell/v1/session-agent-trace/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_AGENT_TRACE)),
    WEBSHELL_WORKTREE_OPTIONS(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/options",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    WEBSHELL_WORKTREE_QUERY(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/query",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    WEBSHELL_WORKTREE_INSPECT(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/inspect",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    WEBSHELL_WORKTREE_CLEANUP(Method.POST, "/api/agent/web-shell/v1/workspaces/worktrees/cleanup",
            Surface.WEBSHELL, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_OPTIONS(Method.GET, "/v1/agents/workspaces/{workspaceId}/worktrees/options",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_QUERY(Method.GET, "/v1/agents/workspaces/{workspaceId}/worktrees",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_INSPECT(Method.GET, "/v1/agents/workspaces/{workspaceId}/worktrees/{worktreeId}",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_WORKTREE_CLEANUP(Method.POST, "/v1/agents/workspaces/{workspaceId}/worktrees/{worktreeId}/cleanup",
            Surface.PUBLIC, RuleClass.SESSION_WORKTREE, EnumSet.of(Capability.SESSION_WORKTREE)),
    PUBLIC_USER_MESSAGES_QUERY(Method.GET, "/v1/agents/sessions/{sessionId}/user-messages",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_QUERY)),
    PUBLIC_USER_MESSAGES_COMMAND(Method.POST, "/v1/agents/sessions/{sessionId}/user-messages",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_COMMAND)),
    WEBSHELL_USER_MESSAGES_QUERY(Method.POST, "/api/agent/web-shell/v1/user-messages/query",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_QUERY)),
    WEBSHELL_USER_MESSAGES_COMMAND(Method.POST, "/api/agent/web-shell/v1/user-messages/command",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.USER_MESSAGE_COMMAND)),
    INTERNAL_USER_MESSAGES_CLAIM(Method.POST, "/internal/managed-session-store/v1/sessions/{sessionId}/user-messages:claim",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_USER_MESSAGE_CLAIM)),
    // PublicAgentController: public Session surfaces.
    // PublicAgentController が公開する Session のインターフェース。
    PUBLIC_SESSION_CREATE(Method.POST, "/v1/agents/sessions",
            Surface.PUBLIC, RuleClass.WORKSPACE_CREATE,
            EnumSet.of(Capability.SESSION_CREATE)),
    PUBLIC_SESSION_LIST(Method.GET, "/v1/agents/sessions",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_LIST)),
    PUBLIC_SESSION_GET(Method.GET, "/v1/agents/sessions/{sessionId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_GET)),
    PUBLIC_SESSION_RECOVERY(Method.GET, "/v1/agents/sessions/{sessionId}/recovery",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_RECOVERY_QUERY)),
    PUBLIC_SESSION_RECOVERY_RECHECK(Method.POST, "/v1/agents/sessions/{sessionId}/recovery/recheck",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RECOVERY_RECHECK)),
    PUBLIC_SESSION_RENAME(Method.PATCH, "/v1/agents/sessions/{sessionId}",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RENAME)),
    PUBLIC_SESSION_CLOSE(Method.POST,
            "/v1/agents/sessions/{sessionId}/close",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_CLOSE)),
    PUBLIC_SESSION_ARCHIVE(Method.POST,
            "/v1/agents/sessions/{sessionId}/archive",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_ARCHIVE)),
    PUBLIC_SESSION_UNARCHIVE(Method.POST,
            "/v1/agents/sessions/{sessionId}/unarchive",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_UNARCHIVE)),
    PUBLIC_SESSION_DELETE(Method.DELETE, "/v1/agents/sessions/{sessionId}",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_DELETE)),
    PUBLIC_OPERATION_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/operations/{operationId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.SESSION_OPERATION_GET)),
    PUBLIC_CONTEXT_COMPRESSION(Method.POST, "/v1/agents/sessions/{sessionId}/compress",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.SESSION_CONTEXT_COMPRESSION)),
    PUBLIC_TURN_EVENTS(Method.POST, "/v1/agents/sessions/{sessionId}/events",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.TURN_SUBMIT, Capability.TURN_CANCEL)),
    PUBLIC_EVENT_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/events",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TAIL_EVENTS)),
    PUBLIC_ITEM_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/items",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.ITEM_LIST)),
    PUBLIC_TURN_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/turns",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TURN_LIST)),
    PUBLIC_TURN_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/turns/{turnId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TURN_GET)),
    PUBLIC_TASK_LIST(Method.GET, "/v1/agents/sessions/{sessionId}/tasks",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TASK_LIST)),
    PUBLIC_TASK_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/tasks/{taskId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TASK_GET)),
    PUBLIC_TASK_EVENT_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/tasks/{taskId}/events",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.TASK_EVENT_LIST)),
    PUBLIC_TASK_CANCEL(Method.POST,
            "/v1/agents/sessions/{sessionId}/tasks/{taskId}/cancel",
            Surface.PUBLIC, RuleClass.TASK_OPERATOR,
            EnumSet.of(Capability.TASK_CANCEL)),
    // ManagedActionController: Action read and respond routes.
    // ManagedActionController が提供する Action の読み取りと応答のルート。
    PUBLIC_ACTION_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/actions",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.ACTION_LIST)),
    PUBLIC_ACTION_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/actions/{actionId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.ACTION_GET)),
    PUBLIC_ACTION_RESPOND(Method.POST,
            "/v1/agents/sessions/{sessionId}/actions/{actionId}/responses",
            Surface.PUBLIC, RuleClass.OPERATOR,
            EnumSet.of(Capability.ACTION_RESPOND)),
    // ManagedArtifactController: tool-result and artifact routes.
    // ManagedArtifactController が提供するツール結果と成果物のルート。
    PUBLIC_TOOL_RESULT_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/items/{itemId}/tool-result",
            Surface.PUBLIC, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    PUBLIC_ARTIFACT_LIST(Method.GET,
            "/v1/agents/sessions/{sessionId}/artifacts",
            Surface.PUBLIC, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_LIST)),
    PUBLIC_ARTIFACT_GET(Method.GET,
            "/v1/agents/sessions/{sessionId}/artifacts/{artifactId}",
            Surface.PUBLIC, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_GET)),
    PUBLIC_ARTIFACT_CONTENT(Method.GET,
            "/v1/agents/sessions/{sessionId}/artifacts/{artifactId}/content",
            Surface.PUBLIC, RuleClass.READER_ACTOR_POLICY,
            EnumSet.of(Capability.ARTIFACT_CONTENT)),
    // ManagedHookController and ManagedMcpController: Session catalogs.
    // ManagedHookController と ManagedMcpController が提供する Session のカタログ。
    PUBLIC_HOOK_CATALOG(Method.GET,
            "/v1/agents/sessions/{sessionId}/hook-catalog",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.HOOK_CATALOG)),
    PUBLIC_MCP_CATALOG(Method.GET,
            "/v1/agents/sessions/{sessionId}/mcp-catalog",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.MCP_CATALOG)),
    PUBLIC_MCP_MANAGEMENT(Method.GET,
            "/v1/agents/sessions/{sessionId}/mcp-management",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    PUBLIC_MCP_MANAGEMENT_SUBMIT(Method.POST,
            "/v1/agents/sessions/{sessionId}/mcp-management/commands",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    PUBLIC_MCP_MANAGEMENT_OPERATION(Method.GET,
            "/v1/agents/sessions/{sessionId}/mcp-management/commands/{operationId}",
            Surface.PUBLIC, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    // WorkspaceDiscoveryController: Workspace discovery routes.
    // WorkspaceDiscoveryController が提供する Workspace の検出ルート。
    PUBLIC_WORKSPACE_LIST(Method.GET, "/v1/agents/workspaces",
            Surface.PUBLIC, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_LIST)),
    PUBLIC_WORKSPACE_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}",
            Surface.PUBLIC, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_GET)),
    PUBLIC_SESSION_EXTENSIONS_GET(Method.GET, "/v1/agents/sessions/{sessionId}/extensions",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    PUBLIC_SESSION_EXTENSIONS_LOOKUP(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/operations/lookup",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    WEBSHELL_SESSION_EXTENSIONS_LOOKUP(Method.POST, "/api/agent/web-shell/v1/session-extensions/operations/lookup",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    PUBLIC_EXTENSION_IMPORT(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/imports",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_RUNTIME_SKILL_CANDIDATES(Method.GET, "/v1/agents/sessions/{sessionId}/extensions/skills/candidates",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    PUBLIC_RUNTIME_SKILL_SNAPSHOT(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/skills/snapshot",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    PUBLIC_RUNTIME_SKILL_IMPORT(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/skills/imports",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    WEBSHELL_RUNTIME_SKILL_CANDIDATES(Method.POST, "/api/agent/web-shell/v1/session-extensions/skills/candidates/query",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    WEBSHELL_RUNTIME_SKILL_SNAPSHOT(Method.POST, "/api/agent/web-shell/v1/session-extensions/skills/snapshot",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    WEBSHELL_RUNTIME_SKILL_IMPORT(Method.POST, "/api/agent/web-shell/v1/session-extensions/skills/imports",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.RUNTIME_SKILL_IMPORT)),
    PUBLIC_EXTENSION_PREVIEW(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/imports/preview",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    WEBSHELL_EXTENSION_PREVIEW(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/imports/preview",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    WEBSHELL_EXTENSION_IMPORT(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/imports",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_INSPECTION(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageRevision}/inspection",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_INSPECTION)),
    WEBSHELL_EXTENSION_INSPECTION(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/inspection/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_INSPECTION)),
    PUBLIC_EXTENSION_LOOKUP(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/operations/lookup",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    WEBSHELL_EXTENSION_LOOKUP(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/operations/lookup",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    PUBLIC_SESSION_EXTENSIONS_APPLY(Method.POST, "/v1/agents/sessions/{sessionId}/extensions",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    PUBLIC_SESSION_EXTENSIONS_OPERATION(Method.GET, "/v1/agents/sessions/{sessionId}/extensions/operations/{operationId}",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    PUBLIC_SESSION_EXTENSIONS_CONTINUE(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/operations/{operationId}/continue",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    PUBLIC_SESSION_EXTENSIONS_RECOVER(Method.POST, "/v1/agents/sessions/{sessionId}/extensions/operations/{operationId}/recover-previous",
            Surface.PUBLIC, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    WEBSHELL_SESSION_EXTENSIONS_GET(Method.POST, "/api/agent/web-shell/v1/session-extensions/query",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_CONFIG_GET)),
    WEBSHELL_SESSION_EXTENSIONS_APPLY(Method.POST, "/api/agent/web-shell/v1/session-extensions/submit",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    WEBSHELL_SESSION_EXTENSIONS_CONTINUE(Method.POST, "/api/agent/web-shell/v1/session-extensions/continue",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    WEBSHELL_SESSION_EXTENSIONS_RECOVER(Method.POST, "/api/agent/web-shell/v1/session-extensions/recover-previous",
            Surface.WEBSHELL, RuleClass.SESSION_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_CONFIG_APPLY)),
    PUBLIC_EXTENSION_LIST(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_LIST)),
    PUBLIC_EXTENSION_CREATE(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_SOURCE_IMPORT(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/source-imports",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_SOURCE_RECEIPT(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/source-imports/{operationId}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    PUBLIC_EXTENSION_SOURCE_LOOKUP(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/source-imports",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    PUBLIC_EXTENSION_PUBLISH(Method.PUT, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageDigest}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    PUBLIC_EXTENSION_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageRevision}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_GET)),
    PUBLIC_EXTENSION_ARCHIVE(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/packages/{packageRevision}/archive",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_ARCHIVE)),
    PUBLIC_EXTENSION_SETTINGS_GET(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/settings",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_SETTINGS_GET)),
    PUBLIC_EXTENSION_SETTINGS_SET(Method.POST, "/v1/agents/workspaces/{workspaceId}/extensions/{extensionId}/settings",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_SETTINGS_SET)),
    PUBLIC_EXTENSION_OPERATION(Method.GET, "/v1/agents/workspaces/{workspaceId}/extensions/operations/{operationId}",
            Surface.PUBLIC, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    WEBSHELL_EXTENSION_LIST(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_LIST)),
    WEBSHELL_EXTENSION_PUBLISH(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/publish",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_PUBLISH)),
    WEBSHELL_EXTENSION_GET(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/packages/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_GET)),
    WEBSHELL_EXTENSION_SETTINGS_GET(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/settings/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_SETTINGS_GET)),
    WEBSHELL_EXTENSION_SETTINGS_SET(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/settings/submit",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_OPERATOR, EnumSet.of(Capability.EXTENSION_SETTINGS_SET)),
    WEBSHELL_EXTENSION_OPERATION(Method.POST, "/api/agent/web-shell/v1/workspace-extensions/operations/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_EXTENSION_READER, EnumSet.of(Capability.EXTENSION_OPERATION)),
    // ManagedChannelController: tenant-scoped channel resources (H5c), read
    // over the registered connections and filtered below the Workspace read
    // grant inside the service.
    // ManagedChannelController のテナント単位のチャネルリソース（H5c）。登録済み接続を読み取り、
    // Workspace の読み取り権限がない対象はサービス内で結果から除く。
    PUBLIC_CHANNEL_LIST(Method.GET, "/v1/agent-channels",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.CHANNEL_LIST)),
    PUBLIC_CHANNEL_DELIVERY_LIST(Method.GET,
            "/v1/agent-channels/{channelId}/deliveries",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.CHANNEL_DELIVERY_LIST)),
    PUBLIC_CHANNEL_DELIVERY_GET(Method.GET,
            "/v1/agent-channels/{channelId}/deliveries/{deliveryId}",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.CHANNEL_DELIVERY_GET)),
    // ManagedChannelAdapterController: the trusted adapter surface (H5b/H5c
    // and the PR-watch bound-session slice), mounted on the isolated internal
    // listener behind qwen.managed-agent.channels.enabled. The tenant header
    // is the whole per-request admission; the deployment boundary authorizes
    // the adapter, and the service validates the channel and its Workspace.
    // ManagedChannelAdapterController の信頼済みアダプター向けインターフェース（H5b/H5c および PR
    // 監視の紐付け済み Session 部分）。qwen.managed-agent.channels.enabled のもとで分離した内部
    // リスナーに登録する。リクエスト単位ではテナントヘッダーを確認し、アダプター自体の認可はデプロイ
    // 境界で行う。サービスはチャネルとその Workspace を検証する。
    INTERNAL_CHANNEL_ADAPTER_REGISTER(Method.PUT,
            "/internal/managed-channels/v1/channels/{channelId}",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_REGISTER)),
    INTERNAL_CHANNEL_ADAPTER_DISCONNECT(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/disconnect",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DISCONNECT)),
    INTERNAL_CHANNEL_ADAPTER_INBOUND(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/inbound",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_INBOUND)),
    INTERNAL_CHANNEL_ADAPTER_DELIVERY_CLAIM(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/deliveries:claim",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DELIVERY_CLAIM)),
    INTERNAL_CHANNEL_ADAPTER_DELIVERY_RECEIPT(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/deliveries/{deliveryId}:receipt",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DELIVERY_RECEIPT)),
    INTERNAL_CHANNEL_ADAPTER_DELIVERY_RESEND(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/deliveries/{deliveryId}:resend",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.CHANNEL_ADAPTER_DELIVERY_RESEND)),
    INTERNAL_PR_WATCH_BINDING_CREATE(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:create",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_BINDING_CREATE)),
    INTERNAL_PR_WATCH_BINDING_LIST(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:list",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_BINDING_LIST)),
    INTERNAL_PR_WATCH_BINDING_RETIRE(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:retire",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_BINDING_RETIRE)),
    INTERNAL_PR_WATCH_INJECT(Method.POST,
            "/internal/managed-channels/v1/channels/{channelId}/pr-watch:inject",
            Surface.INTERNAL, RuleClass.INTERNAL_CHANNEL_ADAPTER,
            EnumSet.of(Capability.PR_WATCH_INJECT)),
    // AgentDefinitionController: tenant-scoped agent definition routes.
    // AgentDefinitionController が提供するテナント単位のエージェント定義ルート。
    PUBLIC_AGENT_DEFINITION_CREATE(Method.POST, "/v1/agents",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.AGENT_DEFINITION_CREATE)),
    PUBLIC_AGENT_DEFINITION_GET(Method.GET, "/v1/agents/{agentId}",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.AGENT_DEFINITION_GET)),
    PUBLIC_AGENT_DEFINITION_UPDATE(Method.POST, "/v1/agents/{agentId}",
            Surface.PUBLIC, RuleClass.TENANT_SCOPED,
            EnumSet.of(Capability.AGENT_DEFINITION_UPDATE)),
    // ManagedAutomationController (H6b): definitions and occurrences of the
    // Workspace-bound Session their creator owns. Reads follow the Workspace
    // read grant (an unreadable definition answers 404 automation_not_found);
    // mutations are the creator's, with the owner family's refusal.
    // ManagedAutomationController（H6b）が扱うのは、作成者が所有する Workspace 紐付け済み Session
    // の定義と予定された実行である。読み取りには Workspace の読み取り権限が必要で、読めない定義には
    // 404 automation_not_found を返す。変更できるのは作成者であり、拒否時には所有者向けの操作群と同じ
    // 応答を返す。
    PUBLIC_AUTOMATION_CREATE(Method.POST, "/v1/agent-automations",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_CREATE)),
    PUBLIC_AUTOMATION_LIST(Method.GET, "/v1/agent-automations",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.AUTOMATION_LIST)),
    PUBLIC_AUTOMATION_GET(Method.GET, "/v1/agent-automations/{automationId}",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.AUTOMATION_GET)),
    PUBLIC_AUTOMATION_UPDATE(Method.POST,
            "/v1/agent-automations/{automationId}",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_UPDATE)),
    PUBLIC_AUTOMATION_RETIRE(Method.DELETE,
            "/v1/agent-automations/{automationId}",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_RETIRE)),
    PUBLIC_AUTOMATION_RUN(Method.POST,
            "/v1/agent-automations/{automationId}/runs",
            Surface.PUBLIC, RuleClass.OWNER,
            EnumSet.of(Capability.AUTOMATION_RUN)),
    PUBLIC_AUTOMATION_RUN_LIST(Method.GET,
            "/v1/agent-automations/{automationId}/runs",
            Surface.PUBLIC, RuleClass.READER,
            EnumSet.of(Capability.AUTOMATION_RUN_LIST)),
    // WebShellAgentController: WebShell Session surfaces.
    // WebShellAgentController が WebShell に公開する Session のインターフェース。
    WEBSHELL_TASK_LIST(Method.POST, "/api/agent/web-shell/v1/tasks/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TASK_LIST)),
    WEBSHELL_TASK_GET(Method.POST, "/api/agent/web-shell/v1/tasks/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TASK_GET)),
    WEBSHELL_TASK_EVENT_LIST(Method.POST,
            "/api/agent/web-shell/v1/tasks/events/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TASK_EVENT_LIST)),
    WEBSHELL_TASK_CANCEL(Method.POST, "/api/agent/web-shell/v1/tasks/cancel",
            Surface.WEBSHELL, RuleClass.TASK_OPERATOR,
            EnumSet.of(Capability.TASK_CANCEL)),
    WEBSHELL_SESSION_LIST(Method.POST, "/api/agent/web-shell/v1/sessions/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_LIST)),
    WEBSHELL_SESSION_GET(Method.POST, "/api/agent/web-shell/v1/sessions/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_GET)),
    WEBSHELL_SESSION_RECOVERY(Method.POST, "/api/agent/web-shell/v1/session-recovery/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_RECOVERY_QUERY)),
    WEBSHELL_SESSION_RECOVERY_RECHECK(Method.POST, "/api/agent/web-shell/v1/session-recovery/recheck",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RECOVERY_RECHECK)),
    WEBSHELL_SESSION_RENAME(Method.POST, "/api/agent/web-shell/v1/sessions/rename",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_RENAME)),
    WEBSHELL_SESSION_EXPORT(Method.POST, "/api/agent/web-shell/v1/sessions/export/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ITEM_LIST)),
    WEBSHELL_TRANSCRIPT(Method.POST,
            "/api/agent/web-shell/v1/transcript/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TRANSCRIPT_QUERY)),
    WEBSHELL_TRANSCRIPT_ITEMS(Method.POST,
            "/api/agent/web-shell/v1/transcript/items/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ITEM_LIST)),
    WEBSHELL_EVENT_STREAM(Method.POST, "/api/agent/web-shell/v1/events/stream",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.TAIL_EVENTS)),
    WEBSHELL_SESSION_CREATE(Method.POST,
            "/api/agent/web-shell/v1/sessions/create",
            Surface.WEBSHELL, RuleClass.WORKSPACE_CREATE,
            EnumSet.of(Capability.SESSION_CREATE)),
    WEBSHELL_SESSION_TERMINAL_TICKET(Method.POST,
            "/api/agent/web-shell/v1/sessions/terminal-ticket",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_TERMINAL_TICKET)),
    WEBSHELL_TURN_SUBMIT(Method.POST, "/api/agent/web-shell/v1/turns/submit",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.TURN_SUBMIT)),
    WEBSHELL_TURN_CANCEL(Method.POST, "/api/agent/web-shell/v1/turns/cancel",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.TURN_CANCEL)),
    WEBSHELL_SESSION_CLOSE(Method.POST, "/api/agent/web-shell/v1/sessions/close",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_CLOSE)),
    WEBSHELL_SESSION_ARCHIVE(Method.POST,
            "/api/agent/web-shell/v1/sessions/archive",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_ARCHIVE)),
    WEBSHELL_SESSION_DELETE(Method.POST,
            "/api/agent/web-shell/v1/sessions/delete",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_DELETE)),
    WEBSHELL_SESSION_UNARCHIVE(Method.POST,
            "/api/agent/web-shell/v1/sessions/unarchive",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_UNARCHIVE)),
    WEBSHELL_OPERATION_GET(Method.POST,
            "/api/agent/web-shell/v1/operations/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.SESSION_OPERATION_GET)),
    WEBSHELL_CONTEXT_COMPRESSION(Method.POST, "/api/agent/web-shell/v1/sessions/compress",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.SESSION_CONTEXT_COMPRESSION)),
    WEBSHELL_ACTION_LIST(Method.POST, "/api/agent/web-shell/v1/actions/query",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ACTION_LIST)),
    WEBSHELL_ACTION_GET(Method.POST, "/api/agent/web-shell/v1/actions/get",
            Surface.WEBSHELL, RuleClass.READER,
            EnumSet.of(Capability.ACTION_GET)),
    WEBSHELL_ACTION_RESPOND(Method.POST,
            "/api/agent/web-shell/v1/actions/respond",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.ACTION_RESPOND)),
    WEBSHELL_TOOL_DETAILS_GET(Method.POST,
            "/api/agent/web-shell/v1/tool-details/get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    WEBSHELL_TOOL_RESULT_GET(Method.POST,
            "/api/agent/web-shell/v1/tool-results/get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.TOOL_RESULT_GET)),
    WEBSHELL_ARTIFACT_GET(Method.POST, "/api/agent/web-shell/v1/artifacts/get",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_GET)),
    WEBSHELL_ARTIFACT_LIST(Method.POST,
            "/api/agent/web-shell/v1/artifacts/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.ARTIFACT_LIST)),
    WEBSHELL_WORKSPACE_ARTIFACT_LIST(Method.POST,
            "/api/agent/web-shell/v1/workspaces/artifacts/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_ARTIFACT,
            EnumSet.of(Capability.WORKSPACE_ARTIFACT_LIST)),
    WEBSHELL_WORKSPACE_LIST(Method.POST,
            "/api/agent/web-shell/v1/workspaces/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_LIST)),
    WEBSHELL_WORKSPACE_GET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/get",
            Surface.WEBSHELL, RuleClass.WORKSPACE_DISCOVERY,
            EnumSet.of(Capability.WORKSPACE_GET)),
    WEBSHELL_RUNTIME_NODE_LIST(Method.POST,
            "/api/agent/web-shell/v1/runtime-nodes/query",
            Surface.WEBSHELL, RuleClass.RUNTIME_NODE_ACCESS,
            EnumSet.of(Capability.RUNTIME_NODE_LIST)),
    WEBSHELL_WORKSPACE_DIRECTORY_CHECK(Method.POST,
            "/api/agent/web-shell/v1/workspaces/check-directory",
            Surface.WEBSHELL, RuleClass.RUNTIME_NODE_ACCESS,
            EnumSet.of(Capability.WORKSPACE_DIRECTORY_CHECK)),
    WEBSHELL_WORKSPACE_REGISTER(Method.POST,
            "/api/agent/web-shell/v1/workspaces/register",
            Surface.WEBSHELL, RuleClass.RUNTIME_NODE_ACCESS,
            EnumSet.of(Capability.WORKSPACE_REGISTER)),
    WEBSHELL_WORKSPACE_REGISTRATION_GET(Method.POST,
            "/api/agent/web-shell/v1/workspaces/operations/get",
            Surface.WEBSHELL, RuleClass.WORKSPACE_REGISTRATION_OWNER,
            EnumSet.of(Capability.WORKSPACE_REGISTRATION_GET)),
    WEBSHELL_WORKSPACE_CREATE(Method.POST,
            "/api/agent/web-shell/v1/workspaces/create",
            Surface.WEBSHELL, RuleClass.WORKSPACE_ALLOCATION,
            EnumSet.of(Capability.WORKSPACE_CREATE)),
    WEBSHELL_WORKSPACE_DIRECTORIES(Method.POST,
            "/api/agent/web-shell/v1/workspaces/directories/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_ALLOCATION,
            EnumSet.of(Capability.WORKSPACE_DIRECTORIES)),
    WEBSHELL_WORKSPACE_FILES_QUERY(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_QUERY)),
    WEBSHELL_WORKSPACE_FILES_READ(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/read",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_READ)),
    WEBSHELL_WORKSPACE_FILES_UPLOAD(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/upload",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_UPLOAD)),
    WEBSHELL_WORKSPACE_FILES_UPLOAD_QUERY(Method.POST,
            "/api/agent/web-shell/v1/workspaces/files/uploads/query",
            Surface.WEBSHELL, RuleClass.WORKSPACE_FILES,
            EnumSet.of(Capability.WORKSPACE_FILES_UPLOAD_QUERY)),
    WEBSHELL_SESSION_OPTIONS(Method.POST,
            "/api/agent/web-shell/v1/session-options/query",
            Surface.WEBSHELL, RuleClass.SESSION_OPTIONS,
            EnumSet.of(Capability.SESSION_OPTIONS)),
    WEBSHELL_SESSION_MODELS(Method.POST,
            "/api/agent/web-shell/v1/session-models/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_MODELS)),
    PUBLIC_SESSION_SKILLS(Method.GET,
            "/v1/agents/sessions/{sessionId}/skills",
            Surface.PUBLIC, RuleClass.READER_ACTOR, EnumSet.of(Capability.SESSION_SKILLS)),
    WEBSHELL_SESSION_SKILLS(Method.POST,
            "/api/agent/web-shell/v1/session-skills/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_SKILLS)),
    WEBSHELL_SESSION_MCP(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_MCP)),
    WEBSHELL_SESSION_MODEL_CHANGE(Method.POST,
            "/api/agent/web-shell/v1/session-models/change",
            Surface.WEBSHELL, RuleClass.OPERATOR,
            EnumSet.of(Capability.SESSION_MODEL_CHANGE)),
    WEBSHELL_MCP_MANAGEMENT(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/management/query",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    WEBSHELL_MCP_MANAGEMENT_SUBMIT(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/management/submit",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    WEBSHELL_MCP_MANAGEMENT_OPERATION(Method.POST,
            "/api/agent/web-shell/v1/session-mcp/management/operations/query",
            Surface.WEBSHELL, RuleClass.OPERATOR, EnumSet.of(Capability.MCP_MANAGEMENT)),
    WEBSHELL_SESSION_APPROVAL(Method.POST,
            "/api/agent/web-shell/v1/session-approval/query",
            Surface.WEBSHELL, RuleClass.READER_ACTOR,
            EnumSet.of(Capability.SESSION_APPROVAL)),
    WEBSHELL_SESSION_APPROVAL_CHANGE(Method.POST,
            "/api/agent/web-shell/v1/session-approval/change",
            Surface.WEBSHELL, RuleClass.OWNER,
            EnumSet.of(Capability.SESSION_APPROVAL_CHANGE)),
    // ManagedSessionStoreController: internal writer routes.
    // ManagedSessionStoreController が提供する内部書き込み用のルート。
    INTERNAL_EXTERNAL_STORAGE_REGISTER(Method.POST,
            "/internal/managed-workspaces/v1/storage:register-external",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_STORAGE_REGISTER)),
    INTERNAL_EXTERNAL_WORKSPACE_MATERIALIZE(Method.POST,
            "/internal/managed-workspaces/v1/workspace:materialize-external",
            Surface.INTERNAL, RuleClass.INTERNAL_OPERATOR,
            EnumSet.of(Capability.EXTERNAL_WORKSPACE_MATERIALIZE)),
    INTERNAL_APPROVAL_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/approval:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_APPROVAL_QUERY)),
    INTERNAL_MODEL_CONFIG_QUERY(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/model-config:query",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_MODEL_CONFIG_QUERY)),
    INTERNAL_EXECUTION_AUTHORIZE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/execution:authorize",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_EXECUTION_AUTHORIZE)),
    INTERNAL_LIFECYCLE_AUTHORIZE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/lifecycle:authorize",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_LIFECYCLE_AUTHORIZE)),
    INTERNAL_WRITER_ACQUIRE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/writers:acquire",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_WRITER_ACQUIRE)),
    INTERNAL_WRITER_RENEW(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/writers:renew",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_WRITER_RENEW)),
    INTERNAL_WRITER_SEAL(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/writers:seal",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_WRITER_SEAL)),
    INTERNAL_WRITER_QUIESCE_OWNERSHIP(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/writers:quiesce-ownership",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_WRITER_SEAL)),
    INTERNAL_WRITER_RELEASE_OWNERSHIP(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/writers:release-ownership",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_WRITER_SEAL)),
    INTERNAL_RECOVERY_BLOCK(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/recovery:block",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RECOVERY_BLOCK)),
    INTERNAL_EVENT_INGEST(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/events:ingest",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_EVENT_INGEST)),
    INTERNAL_TRANSACTION_COMMIT(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions:commit",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_COMMIT)),
    INTERNAL_TRANSACTION_COMMIT_V2(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions:commit-v2",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_COMMIT)),
    INTERNAL_RESTORE(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/restore",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESTORE)),
    INTERNAL_TOOL_RESULT_PUBLISH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/tool-results:publish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TOOL_RESULT_PUBLISH)),
    INTERNAL_TRANSACTION_LIST(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/transactions",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_LIST)),
    INTERNAL_TRANSACTION_RECENT(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/transactions:recent",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_LIST)),
    INTERNAL_TRANSACTION_LOOKUP(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/transactions:lookup",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_TRANSACTION_LIST)),
    INTERNAL_RESOURCE_GET(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/resources/{resourceId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_GET)),
    INTERNAL_RESOURCE_ALLOCATE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/resources:allocate",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_ALLOCATE)),
    INTERNAL_RESOURCE_UPLOAD(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/resources/{resourceId}:upload",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_UPLOAD)),
    INTERNAL_RESOURCE_FINALIZE(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}"
                    + "/resources/{resourceId}:finalize",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.STORE_RESOURCE_FINALIZE)),
    INTERNAL_SNAPSHOT_PUBLISH(Method.POST,
            "/internal/managed-session-store/v1/sessions/{sessionId}/journal-snapshots:publish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SNAPSHOT_PUBLISH)),
    INTERNAL_SNAPSHOT_GET(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/journal-snapshots/{snapshotId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SNAPSHOT_GET)),
    INTERNAL_SNAPSHOT_PAGES(Method.GET,
            "/internal/managed-session-store/v1/sessions/{sessionId}/journal-snapshots/{snapshotId}/pages",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER, EnumSet.of(Capability.STORE_SNAPSHOT_PAGES)),
    // ToolPublicationController: internal publication routes.
    // ToolPublicationController が提供する内部公開処理のルート。
    INTERNAL_PUB_GRANT(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/grants",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_GRANT)),
    INTERNAL_PUB_SEGMENT(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/segments"
                    + "/{streamId}/{ordinal}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_SEGMENT)),
    INTERNAL_PUB_RESOURCE(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/resources/{kind}/{slot}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RESOURCE)),
    INTERNAL_PUB_STREAM_SEAL(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/streams/{streamId}/seal",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_STREAM_SEAL)),
    INTERNAL_PUB_STREAM_PREFIX(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/streams/{streamId}"
                    + "/prefix",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_STREAM_PREFIX)),
    INTERNAL_PUB_FINISH(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/finish",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_FINISH)),
    INTERNAL_PUB_OPERATION_GET(Method.GET,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/operations"
                    + "/{operationId}",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_OPERATION_GET)),
    INTERNAL_PUB_OPERATION_RECOVER(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/operations"
                    + "/{operationId}/recover",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_OPERATION_RECOVER)),
    INTERNAL_PUB_FINISHED(Method.GET,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/finished",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_FINISHED)),
    INTERNAL_PUB_ADMISSION_PREPARE(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/admissions/prepare",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_ADMISSION_PREPARE)),
    INTERNAL_PUB_RECEIPT_VERIFY(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/receipts/verify",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RECEIPT_VERIFY)),
    INTERNAL_PUB_RECEIPT_COMMIT(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/receipts/commit",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RECEIPT_COMMIT)),
    INTERNAL_PUB_RANGE(Method.POST,
            "/internal/managed-tool-publications/v1/sessions/{sessionId}"
                    + "/publications/{publicationId}/range",
            Surface.INTERNAL, RuleClass.INTERNAL_WRITER,
            EnumSet.of(Capability.PUB_RANGE));

    private final String method;
    private final String template;
    private final Surface surface;
    private final RuleClass ruleClass;
    private final Set<Capability> capabilities;

    SurfaceRegistry(Method method, String template, Surface surface,
            RuleClass ruleClass, Set<Capability> capabilities) {
        this.method = method.value;
        this.template = template;
        this.surface = surface;
        this.ruleClass = ruleClass;
        // An EnumSet iterates in ordinal order and unmodifiableSet
        // preserves that backing order, so a multi-capability route's
        // first capability is its lowest-ordinal one (the dual-purpose
        // events route relies on TURN_SUBMIT first; the acceptance walk
        // keys bodies and expected statuses off it, and
        // SurfaceRegistryGateTest pins it). Set.copyOf has unspecified
        // iteration order and must stay off this path.
        // EnumSet は列挙定数の宣言順で反復し、unmodifiableSet は元の順序を保つ。複数機能を持つルートで
        // 先頭になるのは、宣言順が最も早い機能である。二つの用途を持つイベントルートは TURN_SUBMIT
        // が先頭にあることを前提とし、受け入れテストはこれに基づいて本体と期待ステータスを決める。
        // SurfaceRegistryGateTest が順序を検証する。Set.copyOf は反復順序を保証しないため、この経路では
        // 使わない。
        this.capabilities =
                java.util.Collections.unmodifiableSet(capabilities);
    }

    /** The HTTP method of the route, as the mapping declares it. （マッピングに宣言されたルートの HTTP メソッド。） */
    public String method() {
        return method;
    }

    /** The full path template, spelled as on the controller mapping. （コントローラーのマッピングと同じ表記の完全なパステンプレート。） */
    public String template() {
        return template;
    }

    public Surface surface() {
        return surface;
    }

    public RuleClass ruleClass() {
        return ruleClass;
    }

    /** One or more capabilities; a dual-purpose route carries its set. （一つ以上の機能。二つの用途を持つルートにはその機能集合を保持する。） */
    public Set<Capability> capabilities() {
        return capabilities;
    }

    /** The route key the gate matches against Spring handler mappings. （テストが Spring のハンドラーマッピングと照合するルートキー。） */
    public String routeKey() {
        return method + " " + template;
    }

    /** HTTP methods as the mapping annotations declare them. （マッピングのアノテーションに宣言される HTTP メソッド。） */
    private enum Method {
        GET("GET"), POST("POST"), PUT("PUT"), PATCH("PATCH"), DELETE("DELETE");

        private final String value;

        Method(String value) {
            this.value = value;
        }
    }

    /** The surface a route is served on. （ルートを公開するインターフェースの種類。） */
    public enum Surface {
        /** The public surface ({@code /v1/agents/**}). （/v1/agents/ 配下の公開インターフェース。） */
        PUBLIC,
        /** The WebShell surface ({@code /api/agent/web-shell/v1/**}).
         * /api/agent/web-shell/v1/ 配下の WebShell インターフェース。
         */
        WEBSHELL,
        /** The internal writer surface ({@code /internal/**}). （/internal/ 配下の内部書き込み用インターフェース。） */
        INTERNAL
    }

    /**
     * A capability id: the admission-stable unit a route belongs to. The
     * public and WebShell twins of one capability share its id; the
     * dual-purpose {@code POST /v1/agents/sessions/{sessionId}/events} route
     * carries both {@link #TURN_SUBMIT} and {@link #TURN_CANCEL}.
     *
     * ルートの受け入れ規則を共通に扱うための機能 ID。同じ機能の公開版と WebShell 版は ID
     * を共有する。二つの用途を持つ POST /v1/agents/sessions/{sessionId}/events は TURN_SUBMIT と
     * TURN_CANCEL の両方に属する。
     */
    public enum Capability {
        SIDE_QUERY_CREATE, SIDE_QUERY_LIST, SIDE_QUERY_CONTEXT, SIDE_QUERY_GET, SIDE_QUERY_CANCEL, SIDE_QUERY_STREAM,
        STORE_SIDE_QUERY,
        CLIENT_FILES_REGISTER, CLIENT_FILES_UNREGISTER, CLIENT_FILES_STATUS, CLIENT_FILES_STREAM, CLIENT_FILES_RESPOND,
        INTERNAL_CLIENT_FILES_MCP,
        HARNESS_WORK_POLL, HARNESS_WORK_REPLY,
        MEMORY_STORE_CREATE, MEMORY_STORE_LIST, STORE_MEMORY_QUERY,
        SESSION_CONTEXT_USAGE, SESSION_MODEL_STATISTICS, SESSION_RESOURCES, SESSION_AGENT_TRACE,
        SESSION_ACTIVITY_STATS, SESSION_ACTIVITY,
        SESSION_WORKTREE,
        EXTERNAL_STORAGE_REGISTER,
        EXTERNAL_WORKSPACE_MATERIALIZE,
        USER_MESSAGE_QUERY, USER_MESSAGE_COMMAND, STORE_USER_MESSAGE_CLAIM,
        SESSION_CREATE,
        SESSION_LIST,
        SESSION_GET,
        SESSION_RECOVERY_QUERY,
        SESSION_RECOVERY_RECHECK,
        SESSION_RENAME,
        SESSION_CLOSE,
        SESSION_ARCHIVE,
        SESSION_UNARCHIVE,
        SESSION_DELETE,
        SESSION_OPERATION_GET,
        SESSION_CONTEXT_COMPRESSION,
        SESSION_TERMINAL_TICKET,
        TURN_SUBMIT,
        TURN_CANCEL,
        TAIL_EVENTS,
        ITEM_LIST,
        TURN_LIST,
        TURN_GET,
        TASK_LIST,
        TASK_GET,
        TASK_EVENT_LIST,
        TASK_CANCEL,
        TRANSCRIPT_QUERY,
        ACTION_LIST,
        ACTION_GET,
        ACTION_RESPOND,
        HOOK_CATALOG,
        MCP_CATALOG,
        MCP_MANAGEMENT,
        TOOL_RESULT_GET,
        ARTIFACT_LIST,
        ARTIFACT_GET,
        ARTIFACT_CONTENT,
        WORKSPACE_ARTIFACT_LIST,
        WORKSPACE_CREATE,
        WORKSPACE_DIRECTORIES,
        WORKSPACE_FILES_QUERY,
        WORKSPACE_FILES_READ,
        WORKSPACE_FILES_UPLOAD,
        WORKSPACE_FILES_UPLOAD_QUERY,
        SESSION_OPTIONS,
        SESSION_APPROVAL,
        SESSION_APPROVAL_CHANGE,
        SESSION_MODELS,
        SESSION_SKILLS,
        SESSION_MCP,
        SESSION_MODEL_CHANGE,
        WORKSPACE_LIST,
        WORKSPACE_GET,
        EXTENSION_CONFIG_GET,
        EXTENSION_CONFIG_APPLY,
        EXTENSION_LIST,
        EXTENSION_PUBLISH,
        EXTENSION_GET,
        EXTENSION_INSPECTION,
        RUNTIME_SKILL_IMPORT,
        EXTENSION_ARCHIVE,
        EXTENSION_SETTINGS_GET,
        EXTENSION_SETTINGS_SET,
        EXTENSION_OPERATION,
        RUNTIME_NODE_LIST,
        WORKSPACE_DIRECTORY_CHECK,
        WORKSPACE_REGISTER,
        WORKSPACE_REGISTRATION_GET,
        CHANNEL_LIST,
        CHANNEL_DELIVERY_LIST,
        CHANNEL_DELIVERY_GET,
        CHANNEL_ADAPTER_REGISTER,
        CHANNEL_ADAPTER_DISCONNECT,
        CHANNEL_ADAPTER_INBOUND,
        CHANNEL_ADAPTER_DELIVERY_CLAIM,
        CHANNEL_ADAPTER_DELIVERY_RECEIPT,
        CHANNEL_ADAPTER_DELIVERY_RESEND,
        PR_WATCH_BINDING_CREATE,
        PR_WATCH_BINDING_LIST,
        PR_WATCH_BINDING_RETIRE,
        PR_WATCH_INJECT,
        AGENT_DEFINITION_CREATE,
        AGENT_DEFINITION_GET,
        AGENT_DEFINITION_UPDATE,
        AUTOMATION_CREATE,
        AUTOMATION_LIST,
        AUTOMATION_GET,
        AUTOMATION_UPDATE,
        AUTOMATION_RETIRE,
        AUTOMATION_RUN,
        AUTOMATION_RUN_LIST,
        STORE_AUTOMATION_CREATE,
        STORE_AUTOMATION_LIST,
        STORE_AUTOMATION_RETIRE,
        STORE_APPROVAL_QUERY,
        STORE_MODEL_CONFIG_QUERY,
        STORE_EXECUTION_AUTHORIZE,
        STORE_LIFECYCLE_AUTHORIZE,
        STORE_WRITER_ACQUIRE,
        STORE_WRITER_RENEW,
        STORE_WRITER_SEAL,
        STORE_RECOVERY_BLOCK,
        STORE_EVENT_INGEST,
        STORE_TRANSACTION_COMMIT,
        STORE_RESTORE,
        STORE_TOOL_RESULT_PUBLISH,
        STORE_TRANSACTION_LIST,
        STORE_SNAPSHOT_PUBLISH,
        STORE_SNAPSHOT_GET,
        STORE_SNAPSHOT_PAGES,
        STORE_RESOURCE_GET,
        STORE_RESOURCE_ALLOCATE,
        STORE_RESOURCE_UPLOAD,
        STORE_RESOURCE_FINALIZE,
        PUB_GRANT,
        PUB_SEGMENT,
        PUB_RESOURCE,
        PUB_STREAM_SEAL,
        PUB_STREAM_PREFIX,
        PUB_FINISH,
        PUB_OPERATION_GET,
        PUB_OPERATION_RECOVER,
        PUB_FINISHED,
        PUB_ADMISSION_PREPARE,
        PUB_RECEIPT_VERIFY,
        PUB_RECEIPT_COMMIT,
        PUB_RANGE
    }

    /**
     * The admission rule class a route follows today. Each class names
     * today's rule as implemented and states its slice-C destination; the
     * acceptance suite walks these classes to build its probe matrix.
     *
     * ルートが現在従う受け入れ規則のクラス。各クラスは実装済みの規則とスライス C での移行先を示す。
     * 受け入れテストはこれらのクラスを列挙して検査項目を組み立てる。
     */
    public enum RuleClass {
        /** Current execution authority; busy Turns and Runtime placement do not apply.
         * 現在の実行権限を確認する。実行中の Turn の有無と Runtime の配置は判定対象外である。
         */
        SIDE_QUERY_OPERATOR,
        /** Current Session visibility and exact actor-private query ownership.
         * 現在の Session の可視性と、アクター専用の問い合わせの所有者が厳密に一致することを確認する。
         */
        SIDE_QUERY_ACTOR,
        /** Query-scoped claim, boot and generation; never a Session writer grant.
         * 取得権、起動、世代はいずれも問い合わせの範囲に限定され、Session の書き込み権限は与えない。
         */
        INTERNAL_SIDE_QUERY,
        /**
         * Client files registration and teardown: the read grant ({@code 404
         * session_not_found} below it) plus current execution authority on the
         * bound ACTIVE Workspace ({@code 403 client_files_execution_forbidden}
         * below it). The {@code 503 client_files_disabled} refusal while the
         * deployment opt-in is off is a service-layer flag check
         * ({@code requireEnabled}), not an admission arm of this rule class, so
         * the anonymous admission probes never reach it.
         *
         * クライアントファイルの登録と終了処理には読み取り権限が必要であり、なければ 404
         * session_not_found を返す。さらに紐付け先である ACTIVE の Workspace で現在の実行権限が必要で
         * あり、なければ 403 client_files_execution_forbidden を返す。デプロイで機能が無効な場合の 503
         * client_files_disabled はサービス層の requireEnabled が返す。これはこの規則クラスの受け入れ分岐
         * ではなく、匿名の受け入れテストが到達することはない。
         */
        CLIENT_FILES_OPERATOR,
        /**
         * Client files reads and browser uplink: the read grant, then the
         * registering actor's own active binding ({@code 404
         * client_files_not_found} for any other actor or a closed binding,
         * {@code 409 client_files_generation_conflict} for a stale
         * generation). The status read answers an absent binding with an
         * empty 200.
         *
         * クライアントファイルの読み取りとブラウザーからのアップリンクでは、読み取り権限に続いて登録した
         * アクター自身の有効なバインディングを確認する。別アクターまたは閉じたバインディングには 404
         * client_files_not_found、古い世代には 409 client_files_generation_conflict を返す。
         * 状態の照会でバインディングがない場合は空の 200 を返す。
         */
        CLIENT_FILES_ACTOR,
        /**
         * The Runtime-facing MCP leg: no actor; the session relay credential
         * issued at registration is the only admission ({@code 403
         * client_files_credential_invalid} without it). On a dedicated
         * internal listener the routing filter answers a public-connector
         * caller {@code 404}.
         *
         * Runtime 向けの MCP 経路ではアクターを使わず、登録時に発行した Session リレーの認証情報で
         * 受け入れを判定する。これがなければ 403 client_files_credential_invalid を返す。
         * 専用の内部リスナーを使う構成では、公開コネクターからの呼び出しにルーティングフィルターが 404
         * を返す。
         */
        INTERNAL_CLIENT_FILES,
        /**
         * The Harness work poll and its request replies: no actor or tenant; the
         * Harness bearer token (with the capability digest and features for a poll)
         * is the only admission ({@code 403 harness_work_poller_refused} without it).
         *
         * Harness の作業ポーリングとそのリクエストへの応答は、アクターやテナントを使わず Harness の
         * Bearer トークンで受け入れを判定する。ポーリングには機能ダイジェストと対応機能も必要で、
         * 要件を満たさない場合は 403 harness_work_poller_refused を返す。
         */
        INTERNAL_HARNESS_WORK,
        /** Authenticated tenant actor, restricted to that actor's personal Store.
         * 認証済みテナントアクターに、自身の個人用 Store の範囲だけを許可する。
         */
        PERSONAL_MEMORY,
        SESSION_WORKTREE,
        /** Trusted actor with a read grant on the persisted Workspace; operation reads also retain actor ownership.
         * 永続化された Workspace の読み取り権限を持つ信頼済みアクター。操作の読み取りではアクター
         * による所有も引き続き確認する。
         */
        SESSION_EXTENSION_READER,
        SESSION_EXTENSION_OPERATOR,
        WORKSPACE_EXTENSION_READER,
        /** ACTIVE Workspace operator plus the explicit extension publication deployment allowlist.
         * ACTIVE な Workspace のオペレーターであることに加え、デプロイの拡張公開許可リストに明示的に含
         * まれることを要する。
         */
        WORKSPACE_EXTENSION_OPERATOR,
        /**
         * Bound-Session creation: a trusted actor ({@code 401
         * actor_required} without one) holding READER or above ({@code
         * 404 workspace_not_found} below) and OPERATOR or above ({@code
         * 403 workspace_forbidden} below) on an {@code ACTIVE} Workspace
         * ({@code 409 workspace_unavailable} otherwise) is admitted. The
         * legacy arm — the same route with no Workspace selection, the
         * design's {@code legacy_create} — admits any tenant caller,
         * actor or not.
         *
         * 紐付け済み Session の作成には信頼済みアクターが必要で、なければ 401 actor_required を返す。
         * Workspace で READER 未満なら 404 workspace_not_found、OPERATOR 未満なら 403
         * workspace_forbidden、Workspace が ACTIVE 以外なら 409 workspace_unavailable を返す。
         * すべて満たせば受け入れる。同じルートで Workspace を選択しない旧形式（設計の legacy_create）
         * は、アクターの有無にかかわらずテナントの呼び出し元を受け入れる。
         */
        WORKSPACE_CREATE,
        /**
         * Reads of a Session and its records (events, items, turns, tasks,
         * Actions and catalogs, JSON and SSE): the caller needs a read
         * grant on the bound Workspace and gets {@code 404
         * session_not_found} below it — this class holds the {@code
         * 404-below-read} contract of #12867. The two Session lists carry
         * the same predicate as a filter: they answer any tenant caller
         * with the rows that caller may read. The legacy arm (the design's
         * {@code legacy_tenant}) admits every tenant caller.
         *
         * Session とその記録（イベント、項目、ターン、タスク、Action、カタログの JSON と SSE）の読み取り
         * には紐付け先 Workspace の読み取り権限が必要である。権限がなければ 404 session_not_found
         * を返す。このクラスが #12867 の 404-below-read 契約を担う。二つの Session 一覧は同じ条件で行を
         * 絞り込み、どのテナント呼び出し元にもその主体が読める行だけを返す。旧形式の legacy_tenant
         * はそのテナントのすべての呼び出し元を受け入れる。
         */
        READER,
        /**
         * Tool-result and artifact metadata routes: like {@link #READER},
         * but the route requires a trusted actor even on the legacy arm
         * ({@code 401 actor_required} without one) and answers {@code 404
         * artifact_not_found} when the Session is not a live bound one or
         * the deployment's artifact reads are off.
         *
         * ツール結果と成果物メタデータのルートは READER と同様だが、旧形式でも信頼済みアクターを必須と
         * し、なければ 401 actor_required を返す。Session が存続中かつ紐付け済みという条件を満たさない
         * 場合や、デプロイで成果物の読み取りが無効な場合は 404 artifact_not_found を返す。
         */
        READER_ACTOR,
        /**
         * Artifact byte reads: {@link #READER_ACTOR} plus the deployment
         * content policy — with the policy off the readable actor gets
         * {@code 403 artifact_content_forbidden}.
         *
         * 成果物のバイト列の読み取りには READER_ACTOR に加えてデプロイのコンテンツポリシーを適用する。
         * ポリシーが無効なら、読み取り権限を持つアクターにも 403 artifact_content_forbidden を返す。
         */
        READER_ACTOR_POLICY,
        /**
         * Workspace-wide artifact metadata: a trusted actor ({@code 401
         * actor_required} without one) holding a READER grant on the
         * Workspace ({@code 404 workspace_not_found} below it, including
         * unknown Workspaces). The page filters each row by the Session's
         * current binding and owner-only visibility, and the deployment
         * artifact gate answers {@code 404 artifact_not_found} when reads
         * are off. No legacy arm: unbound Sessions never list.
         *
         * Workspace 全体の成果物メタデータには信頼済みアクターが必要で、なければ 401 actor_required
         * を返す。Workspace の READER 権限がなければ、未知の Workspace を含め 404 workspace_not_found
         * を返す。ページ内の各行を Session の現在のバインディングと所有者限定の可視性で絞り込む。
         * デプロイで読み取りを無効にしていれば成果物ゲートが 404 artifact_not_found を返す。
         * 旧形式の分岐はなく、紐付けのない Session は一覧に出ない。
         */
        WORKSPACE_ARTIFACT,
        /**
         * The OPERATOR families. Turn submit, Turn cancel, rename and cwd
         * change admit a caller holding OPERATOR or above on the bound
         * Workspace under the unchanged shape gates (a live, ACTIVE,
         * undeleted qwen-code Session on the frozen execution profile
         * behind the deployment files opt-in), and only while the
         * Session's creator-keyed execution facts hold — the Registry
         * still backs the binding exactly, it stays ACTIVE, and the
         * create-command actor keeps OPERATOR or above (the passive-
         * attachment subset the execution authority re-verifies). Cancel
         * admits on role and shape alone — its delivery reuses the
         * admitted attachment and re-checks no grants. Action respond
         * admits OPERATOR or above, or the Session's recorded owner,
         * under no submitter shape gate — only the read grant, an ACTIVE
         * Session ({@code 409 session_inactive} otherwise) and a pending
         * Action; every bound admission additionally certifies the
         * Session's creator-keyed execution facts, whichever arm
         * admitted the caller. Below the read
         * grant: {@code 404 session_not_found}; a readable actor below
         * OPERATOR gets {@code 403 session_operation_forbidden} on the
         * Session families and {@code 403 action_forbidden} on respond;
         * an admitted OPERATOR blocked by the shape gates or the
         * creator-keyed facts keeps the family's domain {@code 409
         * workspace_unavailable}. cwd additionally requires a trusted
         * actor ({@code 401 actor_required}). The legacy arm of the
         * submitter family is tenant-wide, respond stays owner-gated plus
         * the tenant-wide ownerless fall-through for unbound Sessions,
         * and cwd has no legacy arm ({@code 400 unsupported_feature}).
         *
         * OPERATOR の操作群。Turn の送信・キャンセル、改名、cwd 変更の呼び出し元には、紐付け先
         * Workspace で OPERATOR 以上が必要である。従来の対象条件（デプロイでファイル機能を有効にし、
         * 固定された実行プロファイルを使う、存続中・ACTIVE・未削除の qwen-code Session）も適用する。
         * 作成者に基づく実行条件では、Registry とバインディングが正確に対応して ACTIVE のままであり、
         * 作成コマンドのアクターが OPERATOR 以上であることを確認する。これは受動的な接続について実行権限
         * 側で再検証する範囲である。キャンセルの受け入れはロールと対象条件によって決まり、
         * 配送には受け入れ済みの接続を再利用し、権限を再確認しない。Action への応答は OPERATOR
         * 以上または記録された Session 所有者に許可する。送信元に関する対象条件は適用せず、
         * 読み取り権限、ACTIVE の Session（それ以外は 409 session_inactive）、保留中の Action
         * を確認する。紐付け済みの場合は、どの分岐で受け入れても作成者に基づく実行条件を追加で確認する。
         * 読み取り権限未満には 404 session_not_found、読み取れても OPERATOR 未満なら Session 操作で 403
         * session_operation_forbidden、応答で 403 action_forbidden を返す。OPERATOR でも対象条件または
         * 作成者に基づく条件を満たさなければ操作群の 409 workspace_unavailable を保つ。cwd には信頼済み
         * アクターも必要で、なければ 401 actor_required を返す。送信系操作の旧形式はテナント全体に適用
         * する。応答は所有者に限定しつつ、所有者のいない未紐付け Session ではテナント全体に許可する従来
         * の分岐がある。cwd に旧形式はない（400 unsupported_feature）。
         */
        OPERATOR,
        /**
         * Task cancel (H4f): the read grant ({@code 404 session_not_found}
         * below it), the task itself ({@code 404 task_not_found}), then
         * OPERATOR or above on the bound Workspace ({@code 403
         * task_forbidden} below it). No shape gate and no creator-keyed
         * facts: the delivery records a stop request on the parent's own
         * journal and runs no new work, so an admitted caller meets the
         * route's own new-request checks ({@code 409
         * session_not_active}, {@code task_action_unavailable} or {@code
         * session_operation_active}). The legacy arm admits every caller
         * that can read the Session.
         *
         * タスクのキャンセル（H4f）ではまず読み取り権限を確認し、なければ 404 session_not_found を返す。
         * 該当タスクがなければ 404 task_not_found、紐付け先 Workspace で OPERATOR 未満なら 403
         * task_forbidden を返す。配送が行うのは親自身のジャーナルへの停止要求の記録だけで、新しい作業を
         * 実行しないため、対象の形式や作成者に基づく実行条件は課さない。受け入れられた呼び出し元には、
         * このルート独自の新規要求の検査（409 session_not_active、task_action_unavailable、
         * session_operation_active）を適用する。旧形式では Session を読める呼び出し元をすべて
         * 受け入れる。
         */
        TASK_OPERATOR,
        /**
         * The lifecycle family (close, archive, unarchive and delete —
         * D4's OWNER): the Session's recorded owner ({@code
         * owner_actor_key}; with no owner record the create-command
         * actor — H4b child Sessions register the cascade's synthetic
         * one — and a command-less pre-V40 row its creator) with a
         * current read grant is admitted. Below the Workspace read
         * grant: {@code 404
         * session_not_found}; a readable non-owner gets {@code 403
         * session_operation_forbidden}. The legacy arm is tenant-wide.
         *
         * ライフサイクル操作群（クローズ、アーカイブ、アーカイブ解除、削除。設計 D4 の OWNER）は、
         * 読み取り権限を現在持つ Session の記録上の所有者に許可する。所有者は owner_actor_key で示す。
         * 所有者レコードがなければ作成コマンドのアクターを使い、H4b の子 Session では連鎖処理用の合成
         * アクターを登録する。コマンドのない V40 より前の行では作成者を使う。Workspace の読み取り権限
         * 未満なら 404 session_not_found、読めるが所有者でなければ 403 session_operation_forbidden
         * を返す。旧形式の分岐はテナント全体に適用する。
         */
        OWNER,
        /**
         * Workspace discovery lists and reads: a trusted actor is required
         * ({@code 401 actor_required} without one) and the answers are
         * filtered to the Workspaces the caller may read, so an ungranted
         * Workspace is invisible.
         *
         * Workspace の一覧と読み取りには信頼済みアクターを要求し、なければ 401 actor_required を返す。
         * 呼び出し元が読み取り可能な Workspace だけに結果を絞り、権限のない Workspace は見えない。
         */
        WORKSPACE_DISCOVERY,
        /** A trusted actor allocates an empty root, or selects an existing directory with source ROOT ownership.
         * 信頼済みアクターが空のルートを割り当てるか、元の所有権が ROOT の既存ディレクトリを選択する。
         */
        WORKSPACE_ALLOCATION,
        WORKSPACE_FILES,
        /** A trusted tenant actor may inspect effective creation policy for a tenant Agent.
         * テナントの信頼済みアクターは、そのテナントの Agent に実際に適用される作成ポリシーを照会
         * できる。
         */
        SESSION_OPTIONS,
        /**
         * SSH node discovery and fresh directory registration require a
         * trusted actor ({@code 401 actor_required} without one). The
         * catalog filters administrator-configured nodes by exact tenant
         * and actor grants; checks and fresh registration answer {@code
         * 403 runtime_node_forbidden} without a node grant. Disabled
         * registration returns an empty unsupported catalog and {@code
         * 404 ssh_runtime_disabled} for checks and fresh creates. A
         * retained create key replays only for its original actor before
         * checking current node admission. No Workspace role substitutes
         * for the node grant.
         *
         * SSH ノードの検出と新しいディレクトリの登録には信頼済みアクターが必要で、なければ 401
         * actor_required を返す。カタログは管理者が設定したノードを、テナントとアクターに厳密に対応する
         * 権限で絞り込む。ノード権限がなければ確認と新規登録は 403 runtime_node_forbidden になる。
         * 登録機能が無効ならカタログは空で未対応を示し、確認と新規作成は 404 ssh_runtime_disabled
         * を返す。既存の作成キーに対応する結果は、現在のノード受け入れ条件を確認する前に当初のアクターに
         * だけ再生する。Workspace のロールでノード権限を代替することはできない。
         */
        RUNTIME_NODE_ACCESS,
        /**
         * Workspace registration operations belong to the exact tenant
         * and actor that admitted them: {@code 401 actor_required}
         * without an actor and {@code 404 operation_not_found} for an
         * unknown operation or another actor, regardless of Workspace
         * role. The original actor may query while new registration is
         * disabled, including terminal blocked registrations.
         *
         * Workspace の登録操作は、受け入れ時のテナントとアクターに厳密に属する。アクターがなければ 401
         * actor_required、操作が未知または別アクターのものなら Workspace ロールにかかわらず 404
         * operation_not_found を返す。新規登録が無効な間でも元のアクターは照会でき、終端のブロック状態に
         * 達した登録も対象になる。
         */
        WORKSPACE_REGISTRATION_OWNER,
        /**
         * Tenant-scoped agent definitions: any caller of the tenant may
         * create, read and revise; no actor and no Workspace grant is
         * involved today.
         *
         * テナント単位のエージェント定義は、そのテナントのどの呼び出し元も作成・読み取り・改訂ができる。
         * 現行の規則ではアクターや Workspace 権限は関与しない。
         */
        TENANT_SCOPED,
        /**
         * Internal Session-store and tool-publication routes: no actor at
         * all. The nine Session-store routes plus the publication {@code
         * finished}, {@code admissions/prepare}, {@code receipts/verify},
         * {@code receipts/commit} and {@code range} routes gate on the
         * Session-scoped writer HMAC and answer a wrong token {@code 403
         * writer_credential_invalid}; the seven publication data and
         * operation routes gate on the publication token and operation id
         * and never see the writer HMAC. On the {@code grants} route —
         * and on {@code receipts/commit} when the body fails parse or
         * scope validation — payload parsing and publication-scope
         * validation run before the credential check, so the refusal
         * lands as a {@code 400} ({@code 404} on the operation-status
         * read). On a dedicated internal listener the routing filter
         * answers a public-connector caller {@code 404}.
         *
         * 内部の Session ストアとツール公開ルートは、アクターの代わりに専用の認証情報を使う。Session
         * ストアの 9 ルートに加え、公開側の finished、admissions/prepare、receipts/verify、
         * receipts/commit、range は Session 単位の書き込み HMAC を確認し、トークン不正なら 403
         * writer_credential_invalid を返す。公開データと操作の 7 ルートは公開トークンと操作 ID
         * で認証し、書き込み HMAC を受け取らない。grants、および本体の解析またはスコープが不正な
         * receipts/commit では、ペイロード解析と公開スコープの検証が認証情報の確認に先立つため、
         * 拒否応答は 400（操作状態の読み取りでは 404）になる。専用の内部リスナーを使う構成では、
         * 公開コネクターからの呼び出しにルーティングフィルターが 404 を返す。
         */
        INTERNAL_WRITER,
        /**
         * The trusted channel adapter surface: no actor and no per-request
         * credential. The tenant header is the whole request admission
         * ({@code 400 invalid_tenant} without it, {@code 403
         * actor_scope_mismatch} for a cross-tenant principal); the adapter
         * deployment on the isolated internal listener behind {@code
         * qwen.managed-agent.channels.enabled} is the trust boundary, and
         * the channel itself is the first domain gate ({@code 404
         * channel_not_found}). The PR-watch binding writes validate the
         * target Session against the channel instance's Workspace inside
         * the service; injection forces the bound Session as its target.
         *
         * 信頼済みチャネルアダプターのインターフェース。アクターやリクエストごとの個別認証情報は使わず、
         * アダプターの信頼境界は qwen.managed-agent.channels.enabled のもとで分離した内部リスナーに配置
         * することによって成立する。個々のリクエストではテナントヘッダーを確認し、なければ 400
         * invalid_tenant、別テナントの主体なら 403 actor_scope_mismatch を返す。最初のドメイン検査は
         * チャネルの確認で、存在しなければ 404 channel_not_found になる。PR 監視のバインディング書き込み
         * は、対象 Session をチャネルインスタンスの Workspace とサービス内で照合する。
         * 注入先には必ず紐付け済み Session を使う。
         */
        INTERNAL_CHANNEL_ADAPTER,
        INTERNAL_OPERATOR
    }
}
