package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.AuthenticatedTenantActor;
import com.alibaba.qwen.code.managedagent.api.SurfaceRegistry;
import com.alibaba.qwen.code.managedagent.api.SurfaceRegistry.Capability;
import com.alibaba.qwen.code.managedagent.api.SurfaceRegistry.RuleClass;
import com.alibaba.qwen.code.managedagent.api.SurfaceRegistry.Surface;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketController;
import com.alibaba.qwen.code.managedagent.api.TerminalTicketStore;
import com.alibaba.qwen.code.managedagent.api.ToolPublicationController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceTerminalRelayService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.transaction.PlatformTransactionManager;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * The D6 acceptance probes: the test walks {@link SurfaceRegistry} and fires the standard refusal
 * probes per rule class on every route — wrong tenant (403 {@code actor_scope_mismatch}), missing
 * actor, below-read (404 without a Workspace grant), read-below-OPERATE (403 {@code
 * session_operation_forbidden} on the Session mutation families, 403 {@code action_forbidden} on
 * Action respond, 403 {@code artifact_content_forbidden} on artifact content with the policy off) —
 * plus one admitted-shape probe per rule class proving the request reached business logic, fired by
 * a non-owner OPERATOR on the OPERATOR families and by the recorded owner on lifecycle. Twin
 * public/WebShell routes of one capability sit in the same rule class, so the shared expectation
 * table makes twin drift fail. The refusal expectations pinned here are the post-v1.37 matrix.
 *
 * <p>The internal probes run two different credentials: the Session-store routes carry the
 * broker-issued writer HMAC (a wrong token is refused at the credential check with 403 {@code
 * writer_credential_invalid}), the tool-publication routes pass through either that same check or
 * the publication-grant redaction, so their exact wrong-token shapes are pinned per route where the
 * code falls.
 *
 * <p>SSE arms ({@code GET …/events?stream=true} and {@code events/stream}) are probed below the
 * read grant, where the refusal is synchronous before the stream opens; the admitted stream shape
 * is pinned by the pre-existing stream suites.
 *
 * D6 の受付検証では、SurfaceRegistry を走査して各ルートに規則の分類別の標準拒否ケースを送る。
 * テナント不一致は 403 actor_scope_mismatch、実行主体がない場合、Workspace の読み取り許可がない
 * 場合は 404 を検査する。読み取り権限だけで操作権限に満たない場合は、セッション変更で 403
 * session_operation_forbidden、Action への回答で 403 action_forbidden、ポリシーが無効な成果物の
 * 内容取得で 403 artifact_content_forbidden を確認する。分類ごとに、受理可能な要求が業務処理まで
 * 進むことも検査する。OPERATOR 系列には所有者でない OPERATOR、ライフサイクルには記録済みの所有者
 * を使う。同一機能の公開ルートと WebShell ルートは同じ分類なので、共通の期待値表で両者のずれを
 * 検出する。拒否の期待値は v1.37 以降の表に基づく。内部の確認では 2 種類の認証情報を使う。
 * セッションストアルートではブローカー発行の書き込み用 HMAC を使い、異なるトークンは 403
 * writer_credential_invalid で拒否する。ツール公開ルートは同じ検査を通る場合と公開許可を秘匿する
 * 処理を通る場合があるので、トークン不一致時の正確な応答をルートごとに確認する。SSE の GET の
 * events?stream=true と events/stream は、ストリームを開く前に同期的な拒否を受け取れるよう、
 * 読み取り権限未満の主体で調べる。正常なストリームの形式は既存のストリームテストで検証する。
 */
@SpringBootTest(
        properties = {
            "spring.datasource.url=jdbc:h2:mem:surface-acceptance;MODE=MySQL;"
                    + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
            "spring.datasource.driver-class-name=org.h2.Driver",
            "spring.datasource.username=sa",
            "spring.datasource.password=",
            "qwen.managed-agent.harness.enabled=false",
            "qwen.managed-agent.dispatch.scan-delay=50ms",
            "qwen.managed-agent.events.poll-interval=10ms",
            "qwen.managed-agent.events.materialize-interval=10ms",
            "qwen.managed-agent.session-store.enabled=true",
            "qwen.managed-agent.session-store.binding-key=" + "0123456789abcdef0123456789abcdef",
            "qwen.managed-agent.client-files.enabled=true",
            "qwen.managed-agent.harness.pool.enabled=true",
            "qwen.managed-agent.harness-pull.enabled=true",
            "qwen.managed-agent.runtime-broker.ssh.enabled=false",
            "qwen.managed-agent.runtime-broker.web-terminal=true",
            "qwen.managed-agent.tool-publication.entry-concurrency=4",
            "qwen.managed-agent.artifacts.enabled=true",
            // The scheduled projector would race the publication-chain fixture
            // as it installs the artifact rows; the routes this test drives
            // only read the projected tables.
            // 定期実行のプロジェクターは、公開経路のフィクスチャが成果物行を配置する処理と競合する。
            // このテストで使うルートは投影済みのテーブルを読むだけである。
            "qwen.managed-agent.artifacts.projection-interval=86400000"
        })
@AutoConfigureMockMvc
@Import({
    ManagedAgentServerIntegrationTest.FixtureConfiguration.class,
    SurfaceAdmissionAcceptanceTest.TestBeans.class
})
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
public class SurfaceAdmissionAcceptanceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String OWNER = "owner";
    private static final String READER = "reader";
    private static final String OPERATOR = "operator";
    // A caller holding the vocabulary's top rank: the role-literal SQL
    // arms must admit OWNER wherever they admit OPERATOR.
    // ロールで最上位に位置する呼び出し元。ロールをリテラルで指定する SQL 分岐では OPERATOR
    // を認めるすべての場所で OWNER も認める必要がある。
    private static final String OWNER_RANK = "owner-rank";
    private static final String STRANGER = "stranger";
    private static final String FOREIGN = "foreign-tenant";
    private static final String WRONG_TOKEN = "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
    private static final String WRITER_TOKEN = "X-Qwen-Managed-Writer-Token";
    private static final String ARTIFACT_TENANT = "tenant-1";
    private static final String ARTIFACT_WORKSPACE = "workspace-1";
    private static final String ARTIFACT_SESSION = "session-1";
    private static final Set<String> ADMISSION_REFUSALS = Set.of(
            "actor_required", "actor_scope_mismatch", "session_not_found",
            "workspace_not_found", "workspace_forbidden",
            "workspace_unavailable", "session_operation_forbidden",
            "action_forbidden", "artifact_content_forbidden",
            "automation_not_found", "task_forbidden");

    @Autowired
    private MockMvc mvc;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate jdbc;

    @Autowired
    private DataSource dataSource;

    @Autowired
    private WriterCredentialPolicy credentials;

    private static final String RESPOND_BODY =
            "{\"kind\":\"permission\",\"input_revision\":1,"
                    + "\"policy_revision\":\"policy\",\"option_id\":\"allow\"}";

    @Autowired
    private AgentStateStore store;

    @Autowired
    private JdbcSshWorkspaceStore sshWorkspaces;

    private final String tenant = UUID.randomUUID().toString();
    private final AtomicInteger keys = new AtomicInteger();
    private String bound;
    private String legacy;
    private String strangerOwned;
    private String actorless;
    private String pendingAction;
    private String pendingActionPublic;
    private String pendingActionWeb;
    private String pendingActionPublicRank;
    private String pendingActionWebRank;
    private String pendingActionLegacy;
    private String artifactId;
    private String artifactItemId;
    private String automation;
    private String settledTask;
    private String registrationOperation;

    @BeforeAll
    public void graph() throws Exception {
        // The artifact family reuses the publication-chain fixture. It
        // projects one tool result with artifacts onto the shared schema
        // and asserts while doing so, so it builds before this graph's own
        // sessions write their events. Afterwards the test adds the
        // registry and grant rows the read paths join on.
        // 成果物のルート群は公開経路のフィクスチャを再利用する。成果物を含むツール結果 1
        // 件を共有スキーマに投影しながら検証するため、このテストのセッション群がイベントを書く前に構築
        // する。その後、読み取り経路が結合するレジストリ行と許可行を加える。
        var fixture = ToolPublicationStoreTest.apiFixture(dataSource);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                + " workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES"
                + " (?, ?, 1, 'storage-1', 'Artifacts', 'config', 'policy',"
                + " 'ACTIVE')", ARTIFACT_TENANT, ARTIFACT_WORKSPACE);
        for (String actor : List.of(READER, OWNER)) {
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                    + " workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'READER')", ARTIFACT_TENANT,
                    ARTIFACT_WORKSPACE, actor.getBytes(StandardCharsets.UTF_8));
        }
        var artifacts = fixture.results()
                .listArtifacts(ARTIFACT_TENANT, ARTIFACT_SESSION, null, null,
                        null, 100).artifacts();
        assertThat(artifacts).isNotEmpty();
        artifactId = artifacts.getFirst().descriptor().path("id").asText();
        artifactItemId = fixture.sessions()
                .findMessagePage(ARTIFACT_TENANT, ARTIFACT_SESSION, null, 100, false)
                .items().getFirst().itemId();
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                + " workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES"
                + " (?, 'ws', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                tenant, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        // A registered Workspace nobody may read: the discovery get must
        // hide it through the grant filter, not through absence.
        // 登録済みだが誰も読めないワークスペース。ディスカバリーの取得は、不在だからではなく許可
        // フィルターによってこれを隠す必要がある。
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                + " workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES"
                + " (?, 'ws-hidden', 1, 'storage-h', 'Hidden', ?, ?,"
                + " 'ACTIVE')", tenant, WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        grant(tenant, OWNER, true);
        grant(tenant, READER, false);
        grant(tenant, OPERATOR, true);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES (?, 'ws', ?,"
                + " 'OWNER')", tenant, OWNER_RANK.getBytes(
                StandardCharsets.UTF_8));
        bound = createSession(tenant, OWNER, true);
        legacy = createSession(tenant, OWNER, false);
        // Exercise both an owned Session and a historical shared Session.
        // 所有者のいるセッションと、従来の共有セッションの両方を検証する。
        strangerOwned = createSession(tenant, STRANGER, false);
        actorless = createLegacySession(tenant);
        pendingAction = insertAction(tenant, bound);
        // An accepted answer consumes its Action, and the accepted probe
        // parks an ACTION_RESPONSE operation nothing else may shadow: the
        // admitted respond arms run on per-surface Actions of their own.
        // 受理した回答は Action を消費し、受理ケースでは ACTION_RESPONSE 操作が保留され、ほかのケースを
        // 隠してはならない。そのため回答が受理されるケースはインターフェースごとに独立した Action
        // を使う。
        pendingActionPublic = insertAction(tenant, bound);
        pendingActionWeb = insertAction(tenant, bound);
        pendingActionPublicRank = insertAction(tenant, bound);
        pendingActionWebRank = insertAction(tenant, bound);
        pendingActionLegacy = insertAction(tenant, legacy);
        automation = insertAutomation(tenant, bound);
        settledTask = insertSettledTask(tenant, bound);
        var registration = sshWorkspaces.begin(tenant, OWNER,
                "surface-registration", "node-probe", "/work/project", "Project");
        var claim = sshWorkspaces.claim(tenant, OWNER,
                registration.operationId(), "fixture");
        assertThat(claim).isNotNull();
        // D7-2: only a reserved registration may have reached its node, so
        // only a reserved one parks recovery_blocked.
        // D7-2。ノードまで届いた可能性があるのは予約済みの登録だけなので、recovery_blocked として保留
        // するのも予約済みのものだけである。
        sshWorkspaces.reserve(claim, "fixture", reservedRegistration(claim, tenant));
        sshWorkspaces.fail(claim, "fixture", "ssh_runtime_identity_mismatch", false);
        registrationOperation = registration.operationId();
    }

    // A6: a retained key replays only while current access holds — a
    // caller who lost the role or the Session gets 403 or 404, never the
    // replay of their own admitted cancel.
    // A6。保持したキーでの再生は現在もアクセス権がある場合に限る。ロールまたはセッションへのアクセスを
    // 失った呼び出し元は 403 または 404 を受け、自身が以前受理されたキャンセルも再生できない。
    @Test
    public void aRetainedCancelKeyNeverBypassesCurrentAccess() throws Exception {
        String session = createSession(tenant, OWNER, true);
        String recordKey = com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection
                .recordKey(session, "child_run", "run-retained");
        jdbc.update("INSERT INTO ma_session_record"
                        + " (tenant_id,"
                        + " workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id,"
                        + " task_kind, task_state, delivery_target,"
                        + " delivery_state, gmt_create)"
                        + " VALUES (?, 'ws', ?, 'child_run',"
                        + " 'run-retained', ?, 1, 'resource-retained',"
                        + " 'child_agent', 'running', 'session', 'planned', 1)",
                tenant, session, "f".repeat(64));
        String key = nextKey();
        java.util.function.Supplier<MockHttpServletRequestBuilder> cancel =
                () -> post("/v1/agents/sessions/{session}/tasks/{task}/cancel",
                        session, "task_" + recordKey)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", key)
                        .principal(actor(tenant, OPERATOR));
        String admitted = JSON.readTree(mvc.perform(cancel.get())
                .andExpect(status().isAccepted()).andReturn().getResponse()
                .getContentAsString()).path("id").asText();
        assertThat(JSON.readTree(mvc.perform(cancel.get())
                .andExpect(status().isAccepted()).andReturn().getResponse()
                .getContentAsString()).path("id").asText())
                .isEqualTo(admitted);
        byte[] operator = OPERATOR.getBytes(StandardCharsets.UTF_8);
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                + " AND actor_id = ?", tenant, operator);
        try {
            assertThat(mvc.perform(cancel.get())
                    .andExpect(status().isForbidden()).andReturn()
                    .getResponse().getContentAsString())
                    .contains("task_forbidden");
        } finally {
            jdbc.update("UPDATE ma_workspace_access SET role ="
                    + " 'OPERATOR' WHERE tenant_id = ? AND workspace_id ="
                    + " 'ws' AND actor_id = ?", tenant, operator);
        }
        jdbc.update("UPDATE ma_session SET status = 'DELETED'"
                + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        assertThat(mvc.perform(cancel.get())
                .andExpect(status().isNotFound()).andReturn().getResponse()
                .getContentAsString()).contains("session_not_found");
    }

    /** A settled child-agent task of the bound Session: the cancel probes
     *
     * 関連付け済みセッションの、確定済みの子エージェントタスク。キャンセルの試験要求はすべての受付
     * 規則を通り、タスク自体の状態判定で止まる。
     * pass every admission rule and stop at the task's own state. */
    private String insertSettledTask(String tenant, String session) {
        String recordKey = com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection
                .recordKey(session, "child_run", "run-settled");
        jdbc.update("INSERT INTO ma_session_record"
                        + " (tenant_id,"
                        + " workspace_id, session_id, domain, record_id,"
                        + " operation_id, revision, record_resource_id,"
                        + " task_kind, task_state, delivery_target,"
                        + " delivery_state, gmt_create, settled_at)"
                        + " VALUES (?, 'ws', ?, 'child_run',"
                        + " 'run-settled', ?, 1, 'resource-settled',"
                        + " 'child_agent', 'completed', 'session',"
                        + " 'consumed', 1, 2)",
                tenant, session, "b".repeat(64));
        // The task view reads a child task's committed body for its child
        // Session link (#13746 F2), so the list probes need one.
        // タスク表示は子セッションへのリンクを子タスクのコミット済み本体から読むため（#13746 F2）、
        // 一覧の検証にその本体が必要となる。
        byte[] body = "{\"childSessionId\":null}".getBytes(
                StandardCharsets.UTF_8);
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id,"
                        + " session_id, resource_id, kind, schema_version,"
                        + " byte_length, sha256, storage_kind, inline_bytes,"
                        + " publish_command_id, state, gmt_create) VALUES ("
                        + " ?, 'ws', ?, 'resource-settled',"
                        + " 'managed-child_run', 1, ?, ?, 'MYSQL_INLINE', ?,"
                        + " 'command', 'REFERENCED', 1)",
                tenant, session, body.length,
                org.apache.commons.codec.digest.DigestUtils.sha256Hex(body),
                body);
        return "task_" + recordKey;
    }

    public static Stream<SurfaceRegistry> everyRoute() {
        // The client-files MCP leg and the Harness work routes carry no tenant
        // context by design: the relay credential or the Harness token is
        // their only admission (probed in the rule-class matrix), so a
        // cross-tenant principal is not a meaningful probe.
        // クライアントのファイル用 MCP 経路と Harness 作業ルートは、設計上テナントコンテキストを持た
        // ない。受付の根拠はそれぞれリレー認証情報と Harness トークンだけで、規則分類の表で検証する
        // ため、別テナントの主体を使っても意味のある検査にならない。
        return Stream.of(SurfaceRegistry.values())
                .filter(entry -> entry != SurfaceRegistry.INTERNAL_CLIENT_FILES_MCP
                        && entry != SurfaceRegistry.INTERNAL_HARNESS_WORK_POLL
                        && entry != SurfaceRegistry.INTERNAL_HARNESS_WORK_REPLY);
    }

    public static Stream<SurfaceRegistry> refusalProbedRoutes() {
        return Stream.of(SurfaceRegistry.values()).filter(entry ->
                entry.ruleClass() != RuleClass.TENANT_SCOPED);
    }

    @ParameterizedTest
    @MethodSource("everyRoute")
    public void wrongTenantIsRefusedOnEveryRoute(
            SurfaceRegistry entry) throws Exception {
        MvcResult result = mvc.perform(requestFor(entry, FOREIGN, tenant))
                .andReturn();
        assertThat(result.getResponse().getStatus())
                .as("%s answered %d for a cross-tenant principal",
                        entry.routeKey(), result.getResponse().getStatus())
                .isEqualTo(403);
        assertThat(result.getResponse().getContentAsString())
                .contains("actor_scope_mismatch");
    }

    @ParameterizedTest
    @MethodSource("refusalProbedRoutes")
    public void
            belowReadAndBelowFamilyProbesFollowTheRuleClass(SurfaceRegistry entry)
                    throws Exception {
        switch (entry.ruleClass()) {
            case SIDE_QUERY_OPERATOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                expect(entry, READER, 403, "side_query_execution_forbidden");
            }
            case SIDE_QUERY_ACTOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                if (entry.capabilities().contains(Capability.SIDE_QUERY_LIST)
                        || entry.capabilities().contains(Capability.SIDE_QUERY_CONTEXT)) {
                    expect(entry, READER, 200, null);
                } else {
                    expect(entry, READER, 404, "side_query_not_found");
                }
            }
            case INTERNAL_SIDE_QUERY -> expect(entry, null, 404, "side_query_not_found");
            case CLIENT_FILES_OPERATOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                expect(entry, READER, 403, "client_files_execution_forbidden");
            }
            case CLIENT_FILES_ACTOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                if (entry.capabilities().contains(Capability.CLIENT_FILES_STATUS)) {
                    expect(entry, READER, 200, null);
                } else {
                    expect(entry, READER, 404, "client_files_not_found");
                }
            }
            case INTERNAL_CLIENT_FILES -> expect(entry, null, 403, "client_files_credential_invalid");
            case INTERNAL_HARNESS_WORK -> expect(entry, null, 403, "harness_work_poller_refused");
            case PERSONAL_MEMORY -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 503, "memory_disabled");
            }
            case SESSION_WORKTREE -> {
                expect(entry, null, 401, "actor_required");
                if (entry.template().endsWith("/options")) {
                    expect(entry, STRANGER, 404, "workspace_not_found");
                    expect(entry, READER, 403, "workspace_forbidden");
                } else {
                    expect(entry, STRANGER, 404, "worktree_not_found");
                }
            }
            case SESSION_EXTENSION_READER -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                expectAdmitted(entry, READER);
            }
            case SESSION_EXTENSION_OPERATOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                expect(entry, READER, 403, "session_operation_forbidden");
                expect(entry, OPERATOR, 409, "unsupported_feature");
                expect(entry, OWNER_RANK, 409, "unsupported_feature");
            }
            case WORKSPACE_EXTENSION_READER -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "extension_package_not_found");
                expectAdmitted(entry, READER);
            }
            case WORKSPACE_EXTENSION_OPERATOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "extension_package_not_found");
                expect(entry, READER, 403, "extension_management_forbidden");
                expect(entry, OPERATOR, 403, "extension_management_forbidden");
            }
            case WORKSPACE_CREATE -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "workspace_not_found");
                expect(entry, READER, 403, "workspace_forbidden");
            }
            case READER -> {
                if (entry.capabilities().contains(
                        Capability.AUTOMATION_LIST)) {
                    // The definition list is a tenant-scoped set filtered
                    // below the Workspace read grant, like the Session
                    // lists: the reader's page holds the bound Session's
                    // definition, a stranger's or anonymous page does not.
                    // 定義一覧はセッション一覧と同様、テナントをスコープとし、Workspace の読み取り許可で
                    // 絞り込む。読み取り権を持つ主体のページには関連付けたセッションの定義が含まれ、
                    // 無関係または匿名の主体のページには含まれない。
                    expectAutomationListed(entry, STRANGER, false);
                    expectAutomationListed(entry, null, false);
                    expectAutomationListed(entry, READER, true);
                } else if (automationEntry(entry)) {
                    // A definition below the grant is invisible under its
                    // own family's code; the reader is admitted.
                    // 許可に満たなければ、定義はそのルート系列固有のコードで見えないものとして扱う。
                    // 読み取り権を持つ主体は受け付ける。
                    expect(entry, STRANGER, 404, "automation_not_found");
                    expect(entry, null, 404, "automation_not_found");
                    expectAdmitted(entry, READER);
                } else if (entry.capabilities().contains(Capability.SESSION_LIST)) {
                    MvcResult strangers = expect(entry, STRANGER, 200, null);
                    MvcResult anonymous = expect(entry, null, 200, null);
                    assertThat(strangers.getResponse().getContentAsString())
                            .as("%s leaks the bound Session to a stranger",
                                    entry.routeKey())
                            .doesNotContain(bound)
                            .as("%s leaks the owner's unbound row to a stranger",
                                    entry.routeKey())
                            .doesNotContain(legacy)
                            .as("%s drops the stranger's own row",
                                    entry.routeKey())
                            .contains(strangerOwned)
                            .as("%s drops the tenant-wide legacy row",
                                    entry.routeKey())
                            .contains(actorless);
                    assertThat(anonymous.getResponse().getContentAsString())
                            .as("%s leaks the bound Session anonymously",
                                    entry.routeKey())
                            .doesNotContain(bound)
                            .as("%s leaks the owner's unbound row anonymously",
                                    entry.routeKey())
                            .doesNotContain(legacy)
                            .as("%s leaks a stranger's row anonymously",
                                    entry.routeKey())
                            .doesNotContain(strangerOwned)
                            .as("%s drops the tenant-wide legacy row anonymously",
                                    entry.routeKey())
                            .contains(actorless);
                } else {
                    // Every other reader family entry hides a bound
                    // Session below the grant and admits the reader. The
                    // stream would stay open; its public twin carries the
                    // admitted arm.
                    // ほかの読み取り系列も、許可に満たない場合は関連付け済みセッションを隠し、読み取り権を持つ
                    // 主体は受け付ける。ストリームは開いたままになるため、受理ケースは対応する公開ルートで検証
                    // する。
                    expect(entry, STRANGER, 404, "session_not_found");
                    expect(entry, null, 404, "session_not_found");
                    if (entry != SurfaceRegistry.WEBSHELL_EVENT_STREAM) {
                        expectAdmitted(entry, READER);
                    }
                }
            }
            case READER_ACTOR -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
            }
            case READER_ACTOR_POLICY -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "session_not_found");
                expect(entry, READER, 403, "artifact_content_forbidden");
            }
            case WORKSPACE_ARTIFACT -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, "workspace_not_found");
                expect(entry, READER, 200, null);
            }
            case OPERATOR -> {
                expect(entry, STRANGER, 404, "session_not_found");
                String code = entry.capabilities().contains(
                        Capability.ACTION_RESPOND) ? "action_forbidden"
                        : "session_operation_forbidden";
                expect(entry, READER, 403, code);
                // The admitted arm fires as an OPERATOR who is not the
                // Session's owner: respond answers the pending Action,
                // the Session families reach the files-opt-in domain 409.
                // The OWNER rank meets the same answers on the literal
                // role arms.
                // 受理ケースでは、セッションの所有者ではない OPERATOR を使う。回答は保留中の Action
                // を処理し、セッション系列は files オプトインに関するドメインの 409 に到達する。
                // ロールをリテラルで扱う分岐では OWNER も同じ応答となる。
                if (entry.capabilities().contains(Capability.ACTION_RESPOND)) {
                    expect(entry, OPERATOR, 202, "action_response");
                    expect(entry, OWNER_RANK, 202, "action_response");
                } else if (entry.capabilities().contains(Capability.MCP_MANAGEMENT)) {
                    if (entry == SurfaceRegistry.PUBLIC_MCP_MANAGEMENT || entry == SurfaceRegistry.WEBSHELL_MCP_MANAGEMENT) {
                        expectAdmitted(entry, OPERATOR);
                        expectAdmitted(entry, OWNER_RANK);
                    } else {
                        expect(entry, OPERATOR, 409, "unsupported_feature");
                        expect(entry, OWNER_RANK, 409, "unsupported_feature");
                    }
                } else if (entry.capabilities().contains(Capability.SESSION_MODEL_CHANGE)
                        || entry.capabilities().contains(Capability.SESSION_CONTEXT_COMPRESSION)) {
                    expect(entry, OPERATOR, 409, "unsupported_feature");
                    expect(entry, OWNER_RANK, 409, "unsupported_feature");
                } else {
                    expect(entry, OPERATOR, 409, "workspace_unavailable");
                    expect(entry, OWNER_RANK, 409, "workspace_unavailable");
                }
                // Anonymous requests follow each operation family's
                // declared identity and visibility rules.
                // 匿名要求は各操作系列が定める本人確認と可視性の規則に従う。
                boolean actorRequired = entry.capabilities().contains(Capability.MCP_MANAGEMENT)
                        || entry.capabilities().contains(Capability.SESSION_MODEL_CHANGE)
                        || entry.capabilities().contains(Capability.SESSION_CONTEXT_COMPRESSION)
                        || entry.capabilities().contains(Capability.USER_MESSAGE_QUERY)
                        || entry.capabilities().contains(Capability.USER_MESSAGE_COMMAND);
                expect(entry, null, actorRequired ? 401 : 404,
                        actorRequired
                                ? "actor_required" : "session_not_found");
            }
            case TASK_OPERATOR -> {
                // The seeded task has settled, so an admitted caller meets
                // the new-request check of the route itself, never a role.
                // 用意したタスクは確定済みなので、受理された呼び出し元はロール判定ではなくルート固有の新規
                // 要求の検査で止まる。
                expect(entry, STRANGER, 404, "session_not_found");
                expect(entry, null, 404, "session_not_found");
                expect(entry, READER, 403, "task_forbidden");
                expect(entry, OPERATOR, 409, "task_action_unavailable");
                expect(entry, OWNER_RANK, 409, "task_action_unavailable");
            }
            case OWNER -> {
                // A stranger sees neither the Session nor, for the routes
                // addressed by a definition, the definition.
                // 無関係の主体からはセッションが見えず、定義を指定するルートではその定義も見えない。
                expect(entry, STRANGER, 404, automationEntry(entry)
                        && !entry.capabilities().contains(
                                Capability.AUTOMATION_CREATE)
                        ? "automation_not_found" : "session_not_found");
                expect(entry, READER, 403, "session_operation_forbidden");
                expect(entry, OPERATOR, 403, "session_operation_forbidden");
                // An anonymous mutation needs an actor: the automation
                // mutations name it up front (401), while the lifecycle
                // family stays invisible (404).
                // 匿名の変更要求には実行主体が必要である。自動化の変更は初めにこれを明示する 401 を返し、
                // ライフサイクル系列は存在を明かさず 404 を返す。
                expect(entry, null, (automationEntry(entry) || entry.capabilities().contains(Capability.SESSION_APPROVAL_CHANGE)) ? 401 : 404,
                        (automationEntry(entry) || entry.capabilities().contains(Capability.SESSION_APPROVAL_CHANGE)) ? "actor_required"
                                : "session_not_found");
            }
            case WORKSPACE_FILES -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 404, entry.capabilities().contains(
                        Capability.WORKSPACE_FILES_UPLOAD_QUERY)
                        ? "workspace_upload_not_found" : "workspace_not_found");
            }
            case WORKSPACE_ALLOCATION -> {
                expect(entry, null, 401, "actor_required");
                expect(entry, STRANGER, 409, "workspace_creation_unavailable");
            }
            case WORKSPACE_DISCOVERY ->
                expect(entry, null, 401, "actor_required");
            case RUNTIME_NODE_ACCESS -> {
                expect(entry, null, 401, "actor_required");
                for (String actor : List.of(STRANGER, READER, OPERATOR,
                        OWNER_RANK, OWNER)) {
                    if (entry.capabilities().contains(Capability.RUNTIME_NODE_LIST)) {
                        var catalog = JSON.readTree(expect(entry, actor, 200, null)
                                .getResponse().getContentAsString());
                        assertThat(catalog.path("supported").asBoolean()).isFalse();
                        assertThat(catalog.path("data").isArray()).isTrue();
                        assertThat(catalog.path("data")).isEmpty();
                    } else {
                        expect(entry, actor, 404, "ssh_runtime_disabled");
                    }
                }
            }
            case WORKSPACE_REGISTRATION_OWNER -> {
                expect(entry, null, 401, "actor_required");
                for (String actor : List.of(STRANGER, READER, OPERATOR,
                        OWNER_RANK)) {
                    expect(entry, actor, 404, "operation_not_found");
                }
                var operation = JSON.readTree(expect(entry, OWNER, 200, null)
                        .getResponse().getContentAsString());
                assertThat(operation.path("operationId").asText())
                        .isEqualTo(registrationOperation);
                assertThat(operation.path("status").asText()).isEqualTo("recovery_blocked");
                assertThat(operation.path("replayed").asBoolean()).isTrue();
            }
            case SESSION_OPTIONS ->
                expect(entry, null, 401, "actor_required");
            case INTERNAL_OPERATOR -> expect(entry, null, 403, "operator_credential_required");
            case INTERNAL_CHANNEL_ADAPTER -> {
                // The tenant header admits the trusted adapter; the channel
                // is the first domain gate. Registration is the one route
                // that creates its own subject, so it answers admitted.
                // テナントヘッダーで信頼済みアダプターを受け付け、チャネルが最初のドメイン判定となる。
                // 登録だけはルート自身が対象を作成するため受理される。
                if (entry.capabilities().contains(
                        Capability.CHANNEL_ADAPTER_REGISTER)) {
                    expectAdmitted(entry, null);
                } else {
                    expect(entry, null, 404, "channel_not_found");
                }
            }
            case INTERNAL_WRITER ->
                expectInternal(entry);
            default -> throw new AssertionError(
                    "unexpected class " + entry.ruleClass());
        }
    }

    @Test
    public void workspaceCreateAdmitsItsGrantHolderAcrossBothSurfaces() throws Exception {
        String createBody = "{\"agent_id\":\"qwen-code\",\"input\":[],"
                + "\"workspace\":{\"workspace_id\":\"ws\"}}";
        MvcResult created = mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(createBody))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.workspace.workspace_id").value("ws"))
                .andReturn();
        String session = JSON.readTree(created.getResponse()
                .getContentAsString()).path("id").asText();
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"" + nextKey()
                                + "\",\"agentId\":\"qwen-code\",\"input\":[],"
                                + "\"workspace\":{\"workspaceId\":\"ws\"}}"))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.sessionId").exists());
        assertThat(session).isNotBlank();
        // The state gate fires after the grants: a non-ACTIVE Workspace is
        // a domain refusal on the same family.
        // 状態検査は許可の検査後に行う。同じ系列でも ACTIVE でない Workspace はドメイン側で拒否する。
        jdbc.update("UPDATE ma_workspace SET state = 'DRAINING'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'", tenant);
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(createBody))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        jdbc.update("UPDATE ma_workspace SET state = 'ACTIVE'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'", tenant);
        // The legacy creation arm now requires a trusted actor: the
        // ownership row is mandatory on every fresh Session, so a
        // tenant-header-only create answers 401 instead of writing a
        // row-less Session. Pre-existing row-less Sessions keep their
        // tenant-wide reads (pinned by the actorless fixture).
        // 従来の作成経路も現在は信頼済みの実行主体を要求する。新規セッションには所有者行が必須で、
        // テナントヘッダーだけの作成は、行のないセッションを書き込まず 401 を返す。
        // 以前から存在する所有者行のないセッションはテナント内の読み取りを維持し、実行主体のない
        // フィクスチャで検証する。
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"agent_id\":\"qwen-code\",\"input\":[]}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"" + nextKey()
                                + "\",\"agentId\":\"qwen-code\",\"input\":[]}"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error.code").value("actor_required"));
    }

    // The walk's pr-watch probes name a missing channel, so a swapped
    // (tenantId, channelId) argument pair still 404s there. These arms
    // register their own channel and Session and pin the service's own
    // domain answers, so each handler is reached with the arguments in
    // order.
    // 走査の pr-watch 検査は存在しないチャネルを指定するため、tenantId と channelId の引数を取り違えて
    // も 404 になる。ここでは専用のチャネルとセッションを登録してサービス自身のドメイン応答を確認し、
    // 各ハンドラーに引数が正しい順で届いたことを示す。
    @Test
    public void prWatchRoutesAnswerTheirOwnDomainOverARegisteredChannel()
            throws Exception {
        String channel = "channel-prwatch-admitted";
        String session = createSession(tenant, OWNER, true);
        registerPrWatchChannel(channel);
        MvcResult created = mvc.perform(post(
                        "/internal/managed-channels/v1/channels/" + channel
                                + "/pr-watch:create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + session + "\","
                                + "\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":42,"
                                + "\"events\":[\"ci_failure\"]}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.sessionId").value(session))
                .andExpect(jsonPath("$.prNumber").value(42))
                .andReturn();
        String bindingId = JSON.readTree(created.getResponse()
                .getContentAsString()).path("bindingId").asText();
        assertThat(bindingId).isNotBlank();
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:list")
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.bindings[0].bindingId")
                        .value(bindingId));
        // A transition the binding does not enable is the service's own
        // domain refusal — reached only when the channel resolved under the
        // caller's tenant, never a missing-channel 404.
        // バインディングで許可していない遷移はサービス自身がドメイン規則で拒否する。この判定には呼び出し
        // 元のテナントでチャネルを解決できた場合だけ到達し、チャネル未検出の 404 にはならない。
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:inject")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":42,"
                                + "\"transition\":\"merge_conflict\","
                                + "\"headSha\":\"" + digest() + "\","
                                + "\"episode\":1,\"evidence\":\"\","
                                + "\"text\":\"probe\"}"))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("pr_watch_transition_not_enabled"));
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:retire")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":42}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.bindingId").value(bindingId));
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:list")
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.bindings").isEmpty());
    }

    @Test
    public void prWatchRoutesRefuseFractionalIntegerTokens() throws Exception {
        // The TS contract refuses a fractional prNumber/episode; the MVC
        // converter must refuse it too (ACCEPT_FLOAT_AS_INT disabled) with
        // a 400, never truncate 1.5 into 1. The channel and binding exist,
        // so a silently truncated token would answer admitted instead.
        // TypeScript の契約は小数の prNumber と episode を拒否する。MVC コンバーターも
        // ACCEPT_FLOAT_AS_INT を無効にして 400 とし、1.5 を 1 に切り捨ててはならない。
        // チャネルとバインディングは存在するため、黙って切り捨てれば要求が受理されてしまう。
        String channel = "channel-prwatch-fractional";
        String session = createSession(tenant, OWNER, true);
        registerPrWatchChannel(channel);
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + session + "\","
                                + "\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":42,"
                                + "\"events\":[\"ci_failure\"]}"))
                .andExpect(status().isOk());
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:create")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + session + "\","
                                + "\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":1.5,"
                                + "\"events\":[\"ci_failure\"]}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:inject")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":42,"
                                + "\"transition\":\"ci_failure\","
                                + "\"headSha\":\"" + digest() + "\","
                                + "\"episode\":1.5,\"evidence\":\"\","
                                + "\"text\":\"probe\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:inject")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":1.5,"
                                + "\"transition\":\"ci_failure\","
                                + "\"headSha\":\"" + digest() + "\","
                                + "\"episode\":1,\"evidence\":\"\","
                                + "\"text\":\"probe\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
        mvc.perform(post("/internal/managed-channels/v1/channels/" + channel
                        + "/pr-watch:retire")
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"owner\":\"octocat\","
                                + "\"repo\":\"hello-world\",\"prNumber\":1.5}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    private void registerPrWatchChannel(String channel) throws Exception {
        mvc.perform(put("/internal/managed-channels/v1/channels/" + channel)
                        .header(TenantContextFilter.HEADER, tenant)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"platform\":\"github\","
                                + "\"accountId\":\"bot-account\","
                                + "\"accountGeneration\":1,"
                                + "\"actorId\":\"" + OWNER + "\","
                                + "\"workspaceId\":\"ws\","
                                + "\"cwdRelative\":\".\","
                                + "\"policy\":{\"adapter\":\"github\","
                                + "\"senderPolicy\":\"allowlist\","
                                + "\"allowedSenders\":[\"maintainer\"],"
                                + "\"dispatchMode\":\"followup\"}}"))
                .andExpect(status().isOk());
    }

    // The admitted list probes only prove "not refused": pin that a
    // reader's task list really serves the child task whose committed body
    // the view reads for its child Session link (#13746 F2).
    // 一覧の受理ケースは拒否されなかったことしか示さない。読み取り権を持つ主体に返る一覧に、
    // コミット済み本体から子セッションへのリンクを読む子タスクが実際に含まれることを確認する（#13746
    // F2）。
    @Test
    public void aReadersTaskListServesTheChildTaskThroughItsBody() throws Exception {
        mvc.perform(get("/v1/agents/sessions/" + bound + "/tasks")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, READER)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[?(@.id == '" + settledTask
                        + "')].kind").value("child_agent"))
                .andExpect(jsonPath("$.data[?(@.id == '" + settledTask
                        + "')].child_session_id").isEmpty());
    }

    @Test
    public void readerRoutesAnswerTheBoundGrantHolderAndTheLegacyArm() throws Exception {
        mvc.perform(get("/v1/agents/sessions/" + bound)
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, READER)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(bound));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + bound + "\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.sessionId").value(bound));
        mvc.perform(get("/v1/agents/sessions/" + bound + "/events")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, READER)))
                .andExpect(status().isOk());
        mvc.perform(post("/api/agent/web-shell/v1/transcript/query")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + bound + "\"}"))
                .andExpect(status().isOk());
        // A historical shared Session remains tenant-wide. A new private
        // Session hides its existence from an anonymous caller.
        // 従来の共有セッションはテナント全体から見える。新たな非公開セッションは匿名の呼び出し元に存在を
        // 明かさない。
        mvc.perform(get("/v1/agents/sessions/" + legacy)
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
        mvc.perform(get("/v1/agents/sessions/" + actorless)
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(actorless));
    }

    @Test
    public void submitterRoutesAdmitTheLegacyArmAndAnOperatorHitsDomainRefusal()
            throws Exception {
        // Each mutation uses a separate historical shared Session.
        // 各変更操作にはそれぞれ別の従来の共有セッションを使う。
        String renamed = createLegacySession(tenant);
        mvc.perform(patch("/v1/agents/sessions/" + renamed)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"title\":\"renamed\"}"))
                .andExpect(status().isOk());
        String receiving = createLegacySession(tenant);
        String second = createLegacySession(tenant);
        String message = "\"input\":[{\"type\":\"text\",\"text\":\"hi\"}]";
        MvcResult submitted = mvc.perform(post("/v1/agents/sessions/"
                        + receiving + "/events")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"type\":\"agent.session.input.message\","
                                + message + "}"))
                .andExpect(status().isAccepted())
                .andReturn();
        assertThat(JSON.readTree(submitted.getResponse().getContentAsString())
                .path("turn_id").asText()).startsWith("turn_");
        mvc.perform(post("/api/agent/web-shell/v1/turns/submit")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"" + nextKey()
                                + "\",\"sessionId\":\"" + second + "\","
                                + message + "}"))
                .andExpect(status().isAccepted());
        // Cancellation with an unknown Turn reaches the family logic: a
        // domain 404, not an admission refusal.
        // 未知のターンへのキャンセルは操作系列の処理まで進んでドメインの 404 を返す。
        // 受付時の拒否ではない。
        mvc.perform(post("/api/agent/web-shell/v1/turns/cancel")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"idempotencyKey\":\"" + nextKey()
                                + "\",\"sessionId\":\"" + receiving
                                + "\",\"turnId\":\"turn_missing\"}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("turn_not_found"));
        // The bound arm: an admitted OPERATOR — the owner here, a
        // non-owner OPERATOR alongside — meets the files gate, a domain 409
        // after the role admission passes.
        // 関連付け済みのケースでは、受理済みの OPERATOR がロール検査を通った後、files のドメイン判定で
        // 409 を受ける。ここでは所有者と、別に用意した所有者以外の OPERATOR を確認する。
        for (String caller : List.of(OWNER, OPERATOR)) {
            mvc.perform(post("/v1/agents/sessions/" + bound + "/events")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", nextKey())
                            .principal(actor(tenant, caller))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"type\":\"agent.session.input.message\","
                                    + message + "}"))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code")
                            .value("workspace_unavailable"));
        }
    }

    @Test
    public void ownerRoutesAdmitTheRecordedOwnerAndTheLegacyArmWithDomainProofs()
            throws Exception {
        // Lifecycle admission keys on the owner record, not the Workspace
        // role: an owner holding only READER on the Workspace still
        // reaches the files gate's domain 409 rather than the role
        // family's 403.
        // ライフサイクルの受付は Workspace ロールでなく所有者の記録で決める。Workspace では READER
        // にすぎない所有者も、ロール系列の 403 で止まらず、files のドメイン判定の 409 まで進む。
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                + " AND actor_id = ?", tenant,
                OWNER.getBytes(StandardCharsets.UTF_8));
        mvc.perform(post("/v1/agents/sessions/" + bound + "/close")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER)))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                + " AND actor_id = ?", tenant,
                OWNER.getBytes(StandardCharsets.UTF_8));
        // Action respond by the recorded owner is admitted.
        // 記録済みの所有者による Action への回答は受理する。
        mvc.perform(post("/v1/agents/sessions/" + bound + "/actions/"
                        + pendingAction + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"kind\":\"permission\",\"input_revision\":1,"
                                + "\"policy_revision\":\"policy\","
                                + "\"option_id\":\"allow\"}"))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.type").value("action_response"));
        // The legacy arm of lifecycle is tenant-wide: a genuine no-row Session
        // closes for any caller in the tenant, even a stranger.
        // 従来のライフサイクル経路はテナント全体が対象である。実際に所有者行のないセッションは、
        // 同じテナントなら無関係の主体を含むどの呼び出し元もクローズできる。
        String extra = createLegacySession(tenant);
        mvc.perform(post("/api/agent/web-shell/v1/sessions/close")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, STRANGER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + extra
                                + "\",\"idempotencyKey\":\"" + nextKey()
                                + "\"}"))
                .andExpect(status().isAccepted());
        // The legacy arm of respond: this no-row Session still carries the
        // raw creator key, so its unbound Action gate is owner-only and a
        // stranger is refused 403 (pinned by
        // actionRespondOnLegacyRefusesTheNonOwnerWithTheFamilyCode). The
        // carrying Session is fresh: an accepted response parks an
        // ACTION_RESPONSE operation that must not shadow later probes.
        // 従来の回答経路では、この所有者行のないセッションにも元の作成者キーが残るため、未関連付けの
        // Action の判定では所有者だけを受け付け、無関係の主体には 403 を返す。
        // これは actionRespondOnLegacyRefusesTheNonOwnerWithTheFamilyCode で確認する。受理した回答は
        // ACTION_RESPONSE 操作を保留するため、後続の検査に干渉しないよう新しいセッションを使う。
        String answered = createLegacySession(tenant);
        String action = insertAction(tenant, answered);
        String body = "{\"sessionId\":\"" + answered + "\",\"actionId\":\""
                + action + "\",\"idempotencyKey\":\"" + nextKey()
                + "\",\"response\":{\"kind\":\"permission\","
                + "\"inputRevision\":1,\"policyRevision\":\"policy\","
                + "\"optionId\":\"allow\"}}";
        mvc.perform(post("/api/agent/web-shell/v1/actions/respond")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.type").value("action_response"));
    }

    // R1's blocked approval handoff: a Workspace OPERATOR who is not the
    // Session's owner answers a pending approval on both surfaces, and the
    // READER below keeps the refusal.
    // R1 の承認引き継ぎで進行が止まったケース。セッション所有者ではない Workspace の OPERATOR
    // が両インターフェースで保留中の承認に回答でき、下位の READER は引き続き拒否される。
    @Test
    public void secondOperatorAnswersPendingApprovalsOnBothSurfaces() throws Exception {
        String publicAction = insertAction(tenant, bound);
        String webAction = insertAction(tenant, bound);
        mvc.perform(post("/v1/agents/sessions/" + bound + "/actions/"
                        + publicAction + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"kind\":\"permission\",\"input_revision\":1,"
                                + "\"policy_revision\":\"policy\","
                                + "\"option_id\":\"allow\"}"))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.type").value("action_response"));
        mvc.perform(post("/api/agent/web-shell/v1/actions/respond")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + bound
                                + "\",\"actionId\":\"" + webAction
                                + "\",\"idempotencyKey\":\"" + nextKey()
                                + "\",\"response\":{\"kind\":\"permission\","
                                + "\"inputRevision\":1,\"policyRevision\":"
                                + "\"policy\",\"optionId\":\"allow\"}}"))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.type").value("action_response"));
        mvc.perform(post("/api/agent/web-shell/v1/actions/respond")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + bound
                                + "\",\"actionId\":\"" + webAction
                                + "\",\"idempotencyKey\":\"" + nextKey()
                                + "\",\"response\":{\"kind\":\"permission\","
                                + "\"inputRevision\":1,\"policyRevision\":"
                                + "\"policy\",\"optionId\":\"deny\"}}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("action_forbidden"));
    }

    // Both bound admission arms certify delivery: a demoted creator moves
    // an answer to the family's domain 409 at admission instead of a
    // response queued where the arbiter can never reach — for the role
    // caller and the recorded create-command actor alike — and the
    // restored creator unblocks a fresh pending Action for 202.
    // 関連付け済みのどちらの受付経路も配送可能性を確認する。作成者が降格した場合、権限を持つ呼び出し元
    // と、作成コマンドに記録された主体のどちらの回答も、裁定側が取り出せないキューに入れず受付時にその
    // 系列の 409 を返す。作成者の権限を戻すと、新しい保留中の Action には 202 を返せる。
    @Test
    public void respondCertifiesTheCreatorsExecutionFacts() throws Exception {
        String body = "{\"kind\":\"permission\",\"input_revision\":1,"
                + "\"policy_revision\":\"policy\",\"option_id\":\"allow\"}";
        for (String caller : List.of(OPERATOR, OWNER)) {
            String action = insertAction(tenant, bound);
            jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                    + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                    + " AND actor_id = ?", tenant,
                    OWNER.getBytes(StandardCharsets.UTF_8));
            mvc.perform(post("/v1/agents/sessions/" + bound + "/actions/"
                            + action + "/responses")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", nextKey())
                            .principal(actor(tenant, caller))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(body))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.error.code")
                            .value("workspace_unavailable"));
            jdbc.update("UPDATE ma_workspace_access"
                    + " SET role = 'OPERATOR'"
                    + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                    + " AND actor_id = ?", tenant,
                    OWNER.getBytes(StandardCharsets.UTF_8));
            mvc.perform(post("/v1/agents/sessions/" + bound + "/actions/"
                            + action + "/responses")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", nextKey())
                            .principal(actor(tenant, caller))
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(body))
                    .andExpect(status().isAccepted())
                    .andExpect(jsonPath("$.type").value("action_response"));
        }
    }

    // The Action-response replay is actor-scoped: a responder whose grant
    // drops between admission and a retry still resolves the recorded
    // answer, while a fresh key meets the ordinary 403.
    // Action 回答の再生は実行主体ごとのスコープとなる。受付後に許可を失った回答者も再試行で記録済みの
    // 回答を取得できるが、新しいキーでは通常どおり 403 を返す。
    @Test
    public void aDemotedResponderStillReplaysTheirAdmittedAnswer() throws Exception {
        String action = insertAction(tenant, bound);
        String key = "respond-replay-1";
        String body = "{\"kind\":\"permission\",\"input_revision\":1,"
                + "\"policy_revision\":\"policy\",\"option_id\":\"allow\"}";
        var first = mvc.perform(post("/v1/agents/sessions/" + bound
                        + "/actions/" + action + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", key)
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted()).andReturn();
        String operationId = JSON.readTree(first.getResponse()
                .getContentAsString()).path("id").asText();
        jdbc.update("UPDATE ma_workspace_access SET role = 'READER'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                + " AND actor_id = ?", tenant,
                OPERATOR.getBytes(StandardCharsets.UTF_8));
        mvc.perform(post("/v1/agents/sessions/" + bound + "/actions/"
                        + action + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", key)
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.replayed").value(true))
                .andExpect(jsonPath("$.id").value(operationId));
        mvc.perform(post("/v1/agents/sessions/" + bound + "/actions/"
                        + action + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("action_forbidden"));
        jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'"
                + " WHERE tenant_id = ? AND workspace_id = 'ws'"
                + " AND actor_id = ?", tenant,
                OPERATOR.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void actionRespondOnLegacyRefusesTheNonOwnerWithTheFamilyCode() throws Exception {
        // The family code belongs to the genuine row-less arm: a legacy
        // Session wrote no ownership row, so its unbound Action gate — never
        // the read — refuses the non-owner with 403.
        // この操作系列のコードは実際に所有者行のない従来経路に属する。従来のセッションは所有者行を書か
        // なかったため、読み取りの段階ではなく未関連付け Action の判定で非所有者に 403 を返す。
        String rowless = createLegacySession(tenant);
        String rowlessAction = insertAction(tenant, rowless);
        mvc.perform(post("/api/agent/web-shell/v1/actions/respond")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, STRANGER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + rowless
                                + "\",\"actionId\":\"" + rowlessAction
                                + "\",\"idempotencyKey\":\"" + nextKey()
                                + "\",\"response\":{\"kind\":\"permission\","
                                + "\"inputRevision\":1,\"policyRevision\":"
                                + "\"policy\",\"optionId\":\"allow\"}}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("action_forbidden"));
        // A row-bearing Session stays closed at the read, so answering it is
        // as invisible as its by-id read: one unified answer, not two.
        // 所有者行のあるセッションは読み取りの時点で閉じているため、回答時も ID を指定した読み取りと同様
        // に存在が見えず、共通の応答になる。
        mvc.perform(post("/api/agent/web-shell/v1/actions/respond")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, STRANGER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + legacy
                                + "\",\"actionId\":\"" + pendingActionLegacy
                                + "\",\"idempotencyKey\":\"" + nextKey()
                                + "\",\"response\":{\"kind\":\"permission\","
                                + "\"inputRevision\":1,\"policyRevision\":"
                                + "\"policy\",\"optionId\":\"allow\"}}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code")
                        .value("session_not_found"));
    }

    @Test
    public void discoveryRequiresAnActorAndFiltersToTheCallersReadableRows()
            throws Exception {
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].id").value("ws"));
        mvc.perform(get("/v1/agents/workspaces")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, STRANGER)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data").isEmpty());
        mvc.perform(get("/v1/agents/workspaces/ungranted")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER)))
                .andExpect(status().isNotFound());
        // ws-hidden is registered but ungranted: both get routes must hide
        // it through the grant filter, so removing the filter turns these
        // red instead of returning a summary.
        // ws-hidden は登録済みだがアクセス許可がない。両方の取得ルートで許可フィルターがこれを隠す必要が
        // あり、フィルターを外して概要を返すと検査が失敗する。
        mvc.perform(get("/v1/agents/workspaces/ws-hidden")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER)))
                .andExpect(status().isNotFound());
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"ws\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.workspaceId").value("ws"));
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/get")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"ws-hidden\"}"))
                .andExpect(status().isNotFound());
    }

    @Test
    public void definitionsStayTenantWideAcrossTheArmSplit() throws Exception {
        String body = "{\"model\":{\"id\":\"qwen3-coder-plus\"},"
                + "\"instructions\":\"Review code.\",\"tools\":[],"
                + "\"permission_policy\":{\"mode\":\"default\"}}";
        MvcResult created = mvc.perform(post("/v1/agents")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andReturn();
        String agent = JSON.readTree(created.getResponse()
                .getContentAsString()).path("id").asText();
        mvc.perform(get("/v1/agents/agent-missing")
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code")
                        .value("agent_not_found"));
        mvc.perform(post("/v1/agents/" + agent)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.id").value(agent));
        mvc.perform(get("/v1/agents/" + agent)
                        .header(TenantContextFilter.HEADER, tenant))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value(agent));
    }

    @Test
    public void artifactContentIsPolicyGatedBeyondTheWorkspaceReadGrant() throws Exception {
        // Metadata routes admit the readable actor, including the access
        // flag the deployment policy computes.
        // メタデータのルートは読み取り権を持つ主体を受け付け、デプロイポリシーから算出したアクセスフラグ
        // も返す。
        mvc.perform(get("/v1/agents/sessions/" + ARTIFACT_SESSION
                        + "/artifacts")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, READER)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.data[0].access.can_read_content")
                        .value(false));
        mvc.perform(post("/api/agent/web-shell/v1/artifacts/query")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + ARTIFACT_SESSION
                                + "\"}"))
                .andExpect(status().isOk());
        mvc.perform(post("/api/agent/web-shell/v1/tool-results/get")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"sessionId\":\"" + ARTIFACT_SESSION
                                + "\",\"itemId\":\"" + artifactItemId
                                + "\"}"))
                .andExpect(status().isOk());
        // Content: the policy denies the reader (403 below the actor's own
        // read grant); the admitted owner reaches the revision check, a
        // domain 400.
        // 内容取得では、読み取り権を持つ主体でもポリシーで拒否されると 403 を返す。受理された所有者は
        // リビジョン検査に到達してドメインの 400 を受ける。
        mvc.perform(get("/v1/agents/sessions/" + ARTIFACT_SESSION
                        + "/artifacts/" + artifactId + "/content")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, READER)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("artifact_content_forbidden"));
        mvc.perform(get("/v1/agents/sessions/" + ARTIFACT_SESSION
                        + "/artifacts/" + artifactId + "/content")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, OWNER)))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("revision_required"));
        // The legacy arm has no artifact capability at all: a 404 rather
        // than a refusal.
        // 従来の経路には成果物機能自体がないため、権限による拒否ではなく 404 を返す。
        mvc.perform(get("/v1/agents/sessions/" + legacy
                        + "/items/item/tool-result")
                        .header(TenantContextFilter.HEADER, tenant)
                        .principal(actor(tenant, OWNER)))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code")
                        .value("artifact_not_found"));
    }

    // The workspace page filters rows by each Session's current visibility:
    // owner-only hides a non-owner's rows, deleting statuses hide them, and
    // archived Sessions keep theirs. The grant stays the outer gate.
    // ワークスペースのページは各セッションの現在の可視性で行を絞る。所有者限定では非所有者に行を見せ
    // ず、削除中の状態でも隠すが、アーカイブ済みのセッションの行は残す。これらの外側で引き続きアクセス
    // 許可を検査する。
    @Test
    public void workspaceArtifactListFiltersRowsBySessionVisibility() throws Exception {
        java.util.function.Function<String, MockHttpServletRequestBuilder> query = actor ->
                post("/api/agent/web-shell/v1/workspaces/artifacts/query")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, actor))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"" + ARTIFACT_WORKSPACE + "\"}");
        var listed = mvc.perform(query.apply(READER))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.hasMore").value(false))
                .andReturn();
        assertThat(listed.getResponse().getContentAsString()).contains(artifactId);
        assertThat(JSON.readTree(listed.getResponse().getContentAsString())
                .path("data").get(0).path("artifact").path("session_id").asText())
                .isEqualTo(ARTIFACT_SESSION);
        var original = jdbc.queryForMap("SELECT owner_only, owner_actor_key, status"
                + " FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                ARTIFACT_TENANT, ARTIFACT_SESSION);
        try {
            jdbc.update("UPDATE ma_session SET owner_only = 1, owner_actor_key = ?"
                    + " WHERE tenant_id = ? AND session_id = ?",
                    new com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor(
                            ARTIFACT_TENANT, OWNER).getActorId(),
                    ARTIFACT_TENANT, ARTIFACT_SESSION);
            mvc.perform(query.apply(READER))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data").isEmpty());
            assertThat(mvc.perform(query.apply(OWNER))
                    .andExpect(status().isOk())
                    .andReturn().getResponse().getContentAsString())
                    .contains(artifactId);
            jdbc.update("UPDATE ma_session SET owner_only = 0, owner_actor_key = NULL,"
                    + " status = 'DELETING' WHERE tenant_id = ? AND session_id = ?",
                    ARTIFACT_TENANT, ARTIFACT_SESSION);
            mvc.perform(query.apply(OWNER))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data").isEmpty());
            jdbc.update("UPDATE ma_session SET status = 'DELETED'"
                    + " WHERE tenant_id = ? AND session_id = ?",
                    ARTIFACT_TENANT, ARTIFACT_SESSION);
            mvc.perform(query.apply(OWNER))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.data").isEmpty());
            jdbc.update("UPDATE ma_session SET status = 'ARCHIVED'"
                    + " WHERE tenant_id = ? AND session_id = ?",
                    ARTIFACT_TENANT, ARTIFACT_SESSION);
            assertThat(mvc.perform(query.apply(OWNER))
                    .andExpect(status().isOk())
                    .andReturn().getResponse().getContentAsString())
                    .contains(artifactId);
        } finally {
            jdbc.update("UPDATE ma_session SET owner_only = ?, owner_actor_key = ?,"
                    + " status = ? WHERE tenant_id = ? AND session_id = ?",
                    original.get("owner_only"), original.get("owner_actor_key"),
                    original.get("status"), ARTIFACT_TENANT, ARTIFACT_SESSION);
        }
        mvc.perform(post("/api/agent/web-shell/v1/workspaces/artifacts/query")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .principal(actor(ARTIFACT_TENANT, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"workspace-missing\"}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("workspace_not_found"));
    }

    // The owner column, not the creator column, decides: with the two
    // deliberately different for once, lifecycle and respond both follow
    // owner_actor_key, and the original creator is refused.
    // 判定に使うのは作成者列でなく所有者列である。両者を意図的に異なる値にすると、ライフサイクルと回答
    // はいずれも owner_actor_key に従い、元の作成者を拒否する。
    @Test
    public void theOwnerColumnTakesPrecedenceOverTheCreator() throws Exception {
        String scratch = createSession(tenant, OWNER, true);
        jdbc.update("UPDATE ma_session SET owner_actor_key = ?"
                + " WHERE tenant_id = ? AND session_id = ?",
                new com.alibaba.qwen.code.runtimebroker.managedworkspace
                        .WorkspaceActor(tenant, OWNER_RANK).getActorId(),
                tenant, scratch);
        assertThat(store.hasExecutionRegistryFacts(tenant, scratch)).isTrue();
        mvc.perform(post("/v1/agents/sessions/" + scratch + "/actions/"
                        + insertAction(tenant, scratch) + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER_RANK))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(RESPOND_BODY))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.type").value("action_response"));
        mvc.perform(post("/v1/agents/sessions/" + scratch + "/close")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OWNER)))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("session_operation_forbidden"));
    }

    // Execution uses the Session's recorded creator. A missing owner alone
    // retains that authority; a missing creator is a corrupt binding and
    // historical request receipts cannot replace its execution identity.
    // 実行には記録済みのセッション作成者を使う。所有者だけが欠けてもその権限は残る。作成者が欠けていれ
    // ば関連付けが破損しており、過去の要求の受領記録で実行主体を代用することはできない。
    @Test
    public void aBoundSessionKeepsItsCreatorAuthorityAndRefusesAMissingCreator()
            throws Exception {
        String withCommand = createSession(tenant, OWNER, true);
        jdbc.update("UPDATE ma_session SET owner_actor_key ="
                + " NULL WHERE tenant_id = ? AND"
                + " session_id = ?", tenant, withCommand);
        mvc.perform(post("/v1/agents/sessions/" + withCommand + "/actions/"
                        + insertAction(tenant, withCommand) + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(RESPOND_BODY))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("action_forbidden"));
        mvc.perform(post("/v1/agents/sessions/" + withCommand + "/actions/"
                        + insertAction(tenant, withCommand) + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(RESPOND_BODY))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.type").value("action_response"));

        jdbc.update("UPDATE ma_session SET creator_actor_key = NULL WHERE tenant_id = ? AND session_id = ?",
                tenant, withCommand);
        mvc.perform(post("/v1/agents/sessions/" + withCommand + "/actions/"
                        + insertAction(tenant, withCommand) + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON).content(RESPOND_BODY))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"));

        String noCommand = createSession(tenant, OWNER, true);
        String action = insertAction(tenant, noCommand);
        jdbc.update("UPDATE ma_session SET owner_actor_key ="
                + " NULL, creator_actor_key = NULL WHERE tenant_id = ? AND"
                + " session_id = ?", tenant, noCommand);
        jdbc.update("DELETE FROM ma_request_receipt"
                + " WHERE namespace = 'SESSION_CREATE_ACTOR' AND tenant_id = ? AND session_id = ?", tenant, noCommand);
        mvc.perform(post("/v1/agents/sessions/" + noCommand + "/actions/"
                        + action + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, READER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(RESPOND_BODY))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("action_forbidden"));
        mvc.perform(post("/v1/agents/sessions/" + noCommand + "/actions/"
                        + action + "/responses")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", nextKey())
                        .principal(actor(tenant, OPERATOR))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(RESPOND_BODY))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("workspace_unavailable"));
    }

    // The OWNER rank satisfies the creator-keyed destination conjunct of a
    // Session it created — the opposite direction of the caller-rank arm.
    // The walk's HTTP cells cannot reach the facts (no files opt-in), so
    // the store is the witness.
    // 自身が作成したセッションについて、OWNER は作成者を基準とする宛先側の条件を満たす。
    // これは呼び出し元ロールを調べる場合と逆方向の検証である。HTTP の走査ケースは files のオプトインが
    // なく事実確認まで進まないため、ストアで確認する。
    @Test
    public void anOwnerRankCreatorSatisfiesTheExecutionFacts() throws Exception {
        String boundRank = createSession(tenant, OWNER_RANK, true);
        assertThat(store.sessionsWithExecutionRegistryFacts(tenant,
                        List.of(boundRank)))
                .contains(boundRank);
    }

    @Test
    public void internalWriterRoutesEnforceTheSessionCredential() throws Exception {
        String session = createSession(tenant, OWNER, true);
        String token = credentials.issue(tenant, "ws", session);
        String base = "/internal/managed-session-store/v1/sessions/"
                + session;
        // The publication probes run before the writer acquire: without a
        // journal head the admitted finished read has the pinned domain
        // answer, while a real journal session would push the missing
        // publication onto the unhandled EmptyResult 500 window.
        // A publication route carrying the writer credential refuses the
        // wrong token through the same policy.
        mvc.perform(get("/internal/managed-tool-publications/v1/sessions/"
                        + session + "/publications/pub/finished")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header(WRITER_TOKEN, WRONG_TOKEN)
                        .param("workspaceId", "ws"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("writer_credential_invalid"));
        // A credential issued for another Session of the same Workspace is
        // still not this Session's credential.
        // 同じワークスペースでも、別のセッション用に発行した認証情報はこのセッションの認証情報にはなら
        // ない。
        String other = createSession(tenant, OWNER, true);
        mvc.perform(get("/internal/managed-tool-publications/v1/sessions/"
                        + session + "/publications/pub/finished")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header(WRITER_TOKEN,
                                credentials.issue(tenant, "ws", other))
                        .param("workspaceId", "ws"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("writer_credential_invalid"));
        // With the credential the same route reaches the store and answers
        // the pinned domain refusal — nothing in the 4xx window (and a 403
        // in particular) may satisfy it.
        // 正規の認証情報を使えば同じルートがストアまで進み、所定のドメイン拒否を返す。任意の 4xx、特に
        // 403 を返しただけではこの条件を満たさない。
        mvc.perform(get("/internal/managed-tool-publications/v1/sessions/"
                        + session + "/publications/pub/finished")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header(WRITER_TOKEN, token)
                        .param("workspaceId", "ws"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_not_found"));
        mvc.perform(post(base + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header(WRITER_TOKEN, WRONG_TOKEN)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"ws\","
                                + "\"writerId\":\"writer\",\"leaseMillis\""
                                + ":60000}"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("writer_credential_invalid"));
        mvc.perform(post(base + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header(WRITER_TOKEN, token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"workspaceId\":\"ws\","
                                + "\"writerId\":\"writer\",\"leaseMillis\""
                                + ":60000}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.writerGeneration").value(1));
        // The receipts/commit read parses and scope-validates before the
        // credential, so a contract-valid body makes the credential the
        // deciding gate on this family too.
        // receipts/commit の読み取りは、認証情報より先に解析とスコープ検証を行う。契約を満たす本文を渡す
        // ことで、この系列でも認証情報が受付の決め手になるようにする。
        String commitBody = "{\"workspaceId\":\"workspace-1\",\"writerId\":"
                + "\"writer-probe\",\"writerGeneration\":1,"
                + "\"expectedJournalRevision\":0,"
                + "\"expectedCommittedSequence\":0,\"transactionId\":"
                + "\"tx-probe\",\"operation\":\"probe\",\"commandId\":"
                + "\"cmd-probe\",\"contentDigest\":\"" + digest()
                + "\",\"firstSequence\":0,\"lastSequence\":0,"
                + "\"eventCount\":0,\"eventsDigest\":\"" + digest()
                + "\",\"activationEpoch\":0,\"recordCount\":1,"
                + "\"recordBytesBase64\":\"eA==\",\"recordDigest\":\""
                + digest() + "\"}";
        mvc.perform(post("/internal/managed-tool-publications/v1/sessions/"
                        + ARTIFACT_SESSION
                        + "/publications/pub-1/receipts/commit")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .header(WRITER_TOKEN, WRONG_TOKEN)
                        .param("workspaceId", ARTIFACT_WORKSPACE)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(commitBody))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code")
                        .value("writer_credential_invalid"));
    }

    // The stream-data family answers every credential failure with the
    // same 400 envelope, so the envelope cannot name the deciding gate;
    // the resolved exception does: a well-formed token the publication was
    // not issued for fails on the stored grant comparison, proving the
    // token is what decides. A malformed one ("Invalid publication token")
    // or a removed check (a later domain error) both fail this pin.
    // ストリームデータの系列では認証情報の失敗をすべて同じ 400 のエンベロープで返すため、実際の拒否
    // 箇所は解決済みの例外で確認する。形式は正しいがこの公開に発行されていないトークンは、保存済み許可
    // との比較で拒否される。これにより、トークンが判定の決め手だと示せる。形式不正を表す「Invalid
    // publication token」でも、検査を外した結果の後続のドメインエラーでも、この検証は通らない。
    @Test
    public void publicationTokenDecidesThroughTheStoredGrantComparison() throws Exception {
        String real = PublicationJournalFixture.PUBLICATION_TOKEN;
        // "BBBB" because the fixture token is forty-three "A"s — a probe
        // must actually differ.
        // フィクスチャのトークンが 43 個の A なので、検査用には実際に異なる値となる BBBB を使う。
        String bogus = real.substring(0, 8) + "BBBB" + real.substring(12);
        // An OPEN clone of pub-1's row so only the grant-token comparison
        // can fail this call — the fenced original's state term absorbs
        // every token.
        var row = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.OUTPUT_CAPTURE.columns() + " FROM ma_output_capture WHERE publication_id = ? AND session_id = ?", "pub-1", ARTIFACT_SESSION);
        List<String> publicationColumns = new ArrayList<>(row.keySet());
        Object[] values = publicationColumns.stream().map(col ->
                        "publication_id".equals(col) ? "pub-open"
                                : "state".equals(col) ? "OPEN"
                                : "execution_call_id".equals(col)
                                        ? "b".repeat(64)
                                : "capture_id".equals(col) ? "pub-open-cap"
                                                        : row.get(col))
                .toArray();
        jdbc.update("INSERT INTO ma_output_capture ("
                        + String.join(", ", publicationColumns) + ") VALUES ("
                        + String.join(", ", java.util.Collections.nCopies(
                                publicationColumns.size(), "?")) + ")",
                values);
        MvcResult result = mvc.perform(post(
                        "/internal/managed-tool-publications/v1/sessions/"
                                + ARTIFACT_SESSION
                                + "/publications/pub-open/segments/stdout/0")
                        .header(TenantContextFilter.HEADER, ARTIFACT_TENANT)
                        .header("X-Qwen-Tool-Publication-Token", bogus)
                        .header("X-Qwen-Tool-Publication-Operation", "op-x")
                        .param("workspaceId", ARTIFACT_WORKSPACE)
                        .contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content("ab".getBytes(StandardCharsets.UTF_8)))
                .andReturn();
        assertThat(result.getResponse().getStatus()).isEqualTo(400);
        assertThat(result.getResolvedException())
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Publication grant conflicts");
    }

    /**
     * The wrong-credential refusal the walk pins per internal route. The
     * Session-store routes and the writer-token-carrying publication routes
     * reach the credential policy first and answer 403
     * {@code writer_credential_invalid}; the publication-grant routes
     * validate the payload and publication scope before consulting the
     * credential, so their wrong-token refusal lands as a 400
     * domain-validation answer (404 for the operation status read). Every
     * value is pinned by observation, so the walk names the first route to
     * drift.
     *
     * <p>Credential-deciding shapes the 400 envelope cannot show the walk
     * are pinned beside it: the publication token's grant comparison by
     * {@link #publicationTokenDecidesThroughTheStoredGrantComparison}, and
     * the writer credential on the finished and receipts/commit routes by
     * {@link #internalWriterRoutesEnforceTheSessionCredential}. The grant
     * and operation-recover routes cannot surface a credential-first
     * refusal here: {@code applyLocked} re-reads the saved binding and
     * locks the original Runtime binding before it ever checks the writer
     * token, so no payload this fixture can carry makes the credential the
     * first failure.
     *
     * 内部ルートごとに誤った認証情報への応答を固定する。セッションストアのルートと書き込み用トークン
     * を受ける公開ルートはまず認証情報のポリシーを通り、403 writer_credential_invalid を返す。
     * 公開許可のルートは、認証情報の確認前にペイロードと公開スコープを検証するため、誤ったトークンに
     * はドメイン検証の 400（操作状態の読み取りは 404）を返す。各値は実測に基づいており、走査により
     * 最初にずれたルートが分かる。400 のエンベロープから判別できない認証の条件は別途確認する。
     * 公開トークンと保存済み許可の比較は publicationTokenDecidesThroughTheStoredGrantComparison、
     * finished と receipts/commit の書き込み認証は internalWriterRoutesEnforceTheSessionCredential
     * で検証する。grant と operation-recover はこの構成では認証情報を最初の拒否理由にできない。
     * applyLocked は書き込み元トークンの検査前に保存済みの関連付けを読み直し、元の Runtime
     * の関連付けをロックするため、このフィクスチャのどのペイロードでも先に別の判定が起きる。
     */
    private void expectInternal(SurfaceRegistry entry) throws Exception {
        int status = switch (entry.capabilities().iterator().next()) {
            case STORE_MEMORY_QUERY, STORE_USER_MESSAGE_CLAIM, STORE_WRITER_ACQUIRE, STORE_WRITER_RENEW, STORE_WRITER_SEAL,
                    STORE_RECOVERY_BLOCK, STORE_EVENT_INGEST, STORE_TRANSACTION_COMMIT,
                    STORE_RESTORE, STORE_TOOL_RESULT_PUBLISH,
                    STORE_TRANSACTION_LIST, STORE_RESOURCE_GET, STORE_SNAPSHOT_PUBLISH,
                    STORE_SNAPSHOT_GET, STORE_SNAPSHOT_PAGES, PUB_FINISHED,
                    PUB_ADMISSION_PREPARE, PUB_RECEIPT_VERIFY,
                    PUB_RANGE -> 403;
            case PUB_OPERATION_GET -> 404;
            default -> 400;
        };
        MvcResult result =
                mvc.perform(requestFor(entry, WRONG_TOKEN, tenant)).andReturn();
        assertThat(result.getResponse().getStatus())
                .as("%s answered %d for a wrong credential", entry.routeKey(),
                        result.getResponse().getStatus())
                .isEqualTo(status);
    }

    /**
     * The caller the route's class names as enough gets an answer outside
     * the admission refusals: success or a domain refusal of its own. This
     * is what makes demoting a whole capability family to a weaker class
     * fail, since the probes of the stronger class are no longer fired.
     *
     * ルートの分類上必要な条件を満たす呼び出し元には、受付拒否以外の結果、すなわち成功またはルート
     * 自身のドメイン拒否を返す。機能系列全体を弱い分類に変えてしまうと、強い分類の試験要求が送られ
     * なくなるため、この検査で検出できる。
     */
    private void expectAdmitted(SurfaceRegistry entry, String actor)
            throws Exception {
        String caller = actor == null ? "anonymous" : actor;
        MvcResult result = mvc.perform(requestFor(entry, actor, tenant))
                .andReturn();
        int status = result.getResponse().getStatus();
        String body = result.getResponse().getContentAsString();
        String code = body.isEmpty() ? ""
                : JSON.readTree(body).path("error").path("code").asText();
        assertThat(status).as("%s answered %d (%s): %s", entry.routeKey(),
                status, caller, body).isNotIn(401, 403).isLessThan(500);
        assertThat(code).as("%s refused %s", entry.routeKey(), caller)
                .isNotIn(ADMISSION_REFUSALS);
    }

    private static boolean automationEntry(SurfaceRegistry entry) {
        return entry.capabilities().stream()
                .anyMatch(capability -> capability.name()
                        .startsWith("AUTOMATION_"));
    }

    /** The definition list probe: the seeded definition is listed exactly
     *
     * 定義一覧を検証する。用意した定義が表示されるのは、関連付け済みセッションの Workspace
     * 読み取り許可を持つ主体だけである。
     * for a holder of the bound Session's Workspace read grant. */
    private void expectAutomationListed(SurfaceRegistry entry, String actor,
            boolean listed) throws Exception {
        String caller = actor == null ? "anonymous" : actor;
        MvcResult result = mvc.perform(requestFor(entry, actor, tenant))
                .andReturn();
        assertThat(result.getResponse().getStatus())
                .as("%s answered %d (%s)", entry.routeKey(),
                        result.getResponse().getStatus(), caller)
                .isEqualTo(200);
        List<String> ids = new ArrayList<>();
        JSON.readTree(result.getResponse().getContentAsString())
                .path("data").forEach(each -> ids.add(each.path("id").asText()));
        assertThat(ids.contains(automation))
                .as("%s lists the bound definition for %s", entry.routeKey(),
                        caller)
                .isEqualTo(listed);
    }

    /** One live automation definition of a Session, as the control plane
     *
     * Harness がリビジョン 1 をコミットした後、コントロールプレーンが反映した状態の、セッションで
     * 有効な自動化定義 1 件。
     * mirrors it after the Harness committed revision 1. */
    private String insertAutomation(String tenant, String sessionId) {
        String id = "asch_" + UUID.randomUUID().toString().replace("-", "");
        long now = System.currentTimeMillis();
        jdbc.update("INSERT INTO ma_schedule (tenant_id,"
                + " schedule_id, session_id, workspace_id, actor_id,"
                + " record_revision, definition_revision, definition_digest,"
                + " goal, cron, timezone, session_mode, overlap, catch_up,"
                + " catch_up_limit, is_enabled, state, blocked_reason, armed_at,"
                + " watermark_slot, lease_owner, lease_until, fence,"
                + " gmt_create, gmt_modified) VALUES (?, ?, ?, 'ws', ?, 1, 1, ?,"
                + " 'probe', '0 2 * * *', 'UTC', 'persistent', 'skip', 'none',"
                + " NULL, TRUE, 'live', NULL, ?, NULL, NULL, NULL, 0, ?, ?)",
                tenant, id, sessionId, OWNER, "0".repeat(64), now, now, now);
        return id;
    }

    private MvcResult expect(SurfaceRegistry entry, String actor,
            int status, String code) throws Exception {
        String headerTenant = entry.ruleClass() == RuleClass.READER_ACTOR
                || entry.ruleClass() == RuleClass.READER_ACTOR_POLICY
                || entry.ruleClass() == RuleClass.WORKSPACE_ARTIFACT
                        ? ARTIFACT_TENANT : tenant;
        MockHttpServletRequestBuilder request = requestFor(entry, actor,
                headerTenant);
        MvcResult result = mvc.perform(request).andReturn();
        assertThat(result.getResponse().getStatus())
                .as("%s answered %d, expected %d (%s)", entry.routeKey(),
                        result.getResponse().getStatus(), status,
                        actor == null ? "anonymous" : actor)
                .isEqualTo(status);
        if (code != null) {
            assertThat(result.getResponse().getContentAsString())
                    .as("%s body (%s)", entry.routeKey(),
                            actor == null ? "anonymous" : actor)
                    .contains(code);
        }
        return result;
    }

    /**
     * The request the walk fires for a registry entry: path variables
     * substituted from the fixture graph, the probe actor's principal (null
     * for anonymous, FOREIGN for a principal of another tenant), the
     * caller's own tenant header and the smallest body the route's argument
     * binding accepts, so the refusal comes from the admission path rather
     * than from argument validation. Actor == WRONG_TOKEN is the
     * internal-arm probe: no principal, the value is the writer token.
     *
     * レジストリの各項目で送る試験要求。パス変数はフィクスチャの関係から埋め、検証対象の主体（匿名
     * なら null、他テナントなら FOREIGN）、呼び出し元自身のテナントヘッダー、引数バインドが受理
     * できる最小の本文を用いる。これにより引数検証でなく受付経路の拒否を観測できる。WRONG_TOKEN
     * は内部経路用で、主体はなく、指定値を書き込み用トークンとして扱う。
     */
    private MockHttpServletRequestBuilder requestFor(SurfaceRegistry entry,
            String actor, String headerTenant) {
        boolean artifactArm = entry.ruleClass() == RuleClass.READER_ACTOR
                || entry.ruleClass() == RuleClass.READER_ACTOR_POLICY
                || entry.ruleClass() == RuleClass.WORKSPACE_ARTIFACT;
        String session = artifactArm ? ARTIFACT_SESSION : bound;
        Map<String, String> variables = new LinkedHashMap<>();
        variables.put("sessionId", session);
        variables.put("queryId", "11111111-1111-4111-8111-111111111111");
        variables.put("operationId", (entry.capabilities().contains(Capability.MCP_MANAGEMENT) || entry.capabilities().contains(Capability.EXTENSION_CONFIG_GET)
                || entry.capabilities().contains(Capability.EXTENSION_CONFIG_APPLY))
                ? "11111111-1111-4111-8111-111111111111" : "op_0000000000000000");
        variables.put("taskId", entry.capabilities().contains(
                Capability.TASK_CANCEL) ? settledTask
                : "task_0000000000000000");
        variables.put("turnId", "turn_0000000000000000");
        // An accepted respond consumes its Action: each surface's admitted
        // probe runs on its own, the OPERATOR and OWNER-rank arms on their
        // own again; the read probes keep a shared pending one.
        // 受理した回答は Action を消費する。両インターフェースの受理ケースで別々の Action を用い、
        // OPERATOR と OWNER のケースも分ける。読み取り用の検査だけが共通の保留中 Action を使う。
        variables.put("actionId", entry.capabilities().contains(
                Capability.ACTION_RESPOND)
                ? OWNER_RANK.equals(actor)
                        ? entry.surface() == Surface.PUBLIC
                                ? pendingActionPublicRank
                                : pendingActionWebRank
                        : entry.surface() == Surface.PUBLIC
                                ? pendingActionPublic : pendingActionWeb
                : pendingAction);
        variables.put("workspaceId", entry.ruleClass() == RuleClass.WORKSPACE_ARTIFACT
                ? ARTIFACT_WORKSPACE : "ws");
        variables.put("worktreeId", "worktree-probe");
        variables.put("extensionId", "ext_11111111-1111-4111-8111-111111111111");
        variables.put("packageRevision", "1");
        variables.put("packageDigest", digest());
        variables.put("agentId", "agent-missing");
        variables.put("automationId", automation);
        // The register probe creates its subject: give it a channel id no
        // other probe names, so the channel_not_found arms keep their gate.
        // 登録の検証は自分で対象を作成する。ほかの試験要求が使わないチャネル ID を与え、
        // channel_not_found の検査条件を維持する。
        variables.put("channelId",
                entry.capabilities().contains(Capability.CHANNEL_ADAPTER_REGISTER)
                        ? "channel-register-probe" : "channel-missing");
        variables.put("deliveryId", "delivery-missing");
        variables.put("itemId", artifactItemId);
        variables.put("artifactId", artifactId);
        variables.put("resourceId", "resource-0000000000000000");
        variables.put("snapshotId", "snapshot-probe");
        variables.put("publicationId", "publication-0000000000000000");
        variables.put("streamId", "stdout");
        variables.put("kind", "stdout.raw");
        variables.put("slot", "0");
        variables.put("ordinal", "0");
        variables.put("requestId", "request-probe");
        String path = entry.template();
        for (Map.Entry<String, String> variable : variables.entrySet()) {
            String placeholder = "{" + variable.getKey() + "}";
            if (path.contains(placeholder)) {
                path = path.replace(placeholder, variable.getValue());
            }
        }
        List<String> query = new ArrayList<>();
        if (entry.surface() == Surface.PUBLIC && entry.capabilities().contains(Capability.SESSION_ACTIVITY)) {
            query.add("kind=tools");
        }
        if (entry.capabilities().contains(Capability.WORKSPACE_FILES_UPLOAD)) {
            query.add("workspaceId=workspace");
            query.add("cwdRelative=.");
            query.add("path=file.txt");
            query.add("expectedScopeRevision=" + digest());
            query.add("uploadId=11111111-1111-4111-8111-111111111111");
        }
        if (entry.capabilities().contains(Capability.EXTENSION_PUBLISH)
                && entry != SurfaceRegistry.PUBLIC_EXTENSION_SOURCE_IMPORT) {
            if (entry.template().contains("/imports")) {
                String metadata = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
                        ("{\"sourceKind\":\"skill\",\"sourceDigest\":\"" + digest() + "\",\"compilerVersion\":1,"
                                + "\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}")
                                .getBytes(java.nio.charset.StandardCharsets.UTF_8));
                query.add("metadata=" + metadata);
            } else {
                String manifest = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
                        ("{\"schemaVersion\":1,\"compilerVersion\":1,\"name\":\"example\",\"version\":\"1\","
                                + "\"target\":{\"platform\":\"linux\",\"arch\":\"any\"},\"components\":[]}")
                                .getBytes(java.nio.charset.StandardCharsets.UTF_8));
                query.add("manifest=" + manifest);
                if ("POST".equals(entry.method())) {
                    query.add("packageDigest=" + digest());
                }
            }
            if (entry.surface() == Surface.WEBSHELL) {
                query.add("workspaceId=ws");
            }
        } else if (entry.surface() == Surface.PUBLIC
                && (entry.capabilities().contains(Capability.EXTENSION_GET)
                || entry.capabilities().contains(Capability.EXTENSION_ARCHIVE)
                || entry.capabilities().contains(Capability.EXTENSION_INSPECTION))) {
            query.add("packageDigest=" + digest());
        }
        if (path.startsWith("/internal/managed-tool-publications/")
                && !path.endsWith("/grants")) {
            query.add("workspaceId=ws");
        }
        if (path.startsWith("/internal/managed-session-store/")
                && "GET".equals(entry.method())) {
            query.add("workspaceId=ws");
        }
        if (path.endsWith("/transactions:lookup")) {
            query.add("operation=session.create");
            query.add("commandId=command-genesis");
        }
        if (!query.isEmpty()) {
            path += "?" + String.join("&", query);
        }
        MockHttpServletRequestBuilder request = switch (entry.method()) {
            case "GET" -> get(path);
            case "PATCH" -> patch(path);
            case "PUT" -> put(path);
            case "DELETE" -> delete(path);
            default -> post(path);
        };
        request.header(TenantContextFilter.HEADER, headerTenant);
        if (entry == SurfaceRegistry.PUBLIC_EXTENSION_SOURCE_LOOKUP) {
            request.header("Idempotency-Key", nextKey());
        }
        if ("POST".equals(entry.method()) || "PATCH".equals(entry.method()) || "PUT".equals(entry.method())) {
            boolean octets = entry.capabilities().contains(
                    Capability.PUB_SEGMENT) || entry.capabilities().contains(
                    Capability.PUB_RESOURCE) || (entry.capabilities().contains(Capability.EXTENSION_PUBLISH)
                    && entry != SurfaceRegistry.PUBLIC_EXTENSION_SOURCE_IMPORT)
                    || entry.capabilities().contains(Capability.WORKSPACE_FILES_UPLOAD);
            request.contentType(octets ? MediaType.APPLICATION_OCTET_STREAM
                    : MediaType.APPLICATION_JSON);
            request.content(bodyFor(entry, headerTenant, session));
        }
        if (WRONG_TOKEN.equals(actor)) {
            if (path.startsWith("/internal/managed-tool-publications/")) {
                request.header("X-Qwen-Tool-Publication-Token", WRONG_TOKEN);
                request.header("X-Qwen-Tool-Publication-Operation",
                        "op-probe");
            }
            if (entry.capabilities().contains(
                    Capability.PUB_ADMISSION_PREPARE)) {
                request.header("X-Qwen-Managed-Writer-Id", "writer-probe");
                request.header("X-Qwen-Managed-Writer-Generation", "1");
            }
            return request.header(WRITER_TOKEN, WRONG_TOKEN);
        }
        if (FOREIGN.equals(actor)) {
            return request.principal(actor(FOREIGN, FOREIGN));
        }
        if (actor != null) {
            request.principal(actor(headerTenant, actor));
        }
        if (!"GET".equals(entry.method())
                && (entry.surface() == Surface.PUBLIC || entry.capabilities().contains(Capability.EXTENSION_PUBLISH))) {
            request.header("Idempotency-Key", nextKey());
        }
        return request;
    }

    private String bodyFor(SurfaceRegistry entry, String tenant,
            String session) {
        if (entry == SurfaceRegistry.PUBLIC_EXTENSION_SOURCE_IMPORT) {
            return "{\"reference\":{\"providerId\":\"test\",\"kind\":\"skill\",\"resourceId\":\"source\",\"revision\":\"1\"},"
                    + "\"target\":{\"platform\":\"linux\",\"arch\":\"any\"}}";
        }
        if (entry == SurfaceRegistry.INTERNAL_WRITER_QUIESCE_OWNERSHIP
                || entry == SurfaceRegistry.INTERNAL_WRITER_RELEASE_OWNERSHIP) {
            String scope = "\"workspaceId\":\"ws\",\"writerId\":\"boot-probe\",\"writerGeneration\":1,"
                    + "\"instanceId\":\"pod-probe\",\"bootId\":\"boot-probe\",\"placementEpoch\":1";
            return "{" + scope + (entry == SurfaceRegistry.INTERNAL_WRITER_RELEASE_OWNERSHIP
                    ? ",\"operationId\":\"release-probe\",\"journalRevision\":1,\"commitProof\":{\"lastCommitSequence\":1,"
                            + "\"committedPrefixHash\":\"" + "a".repeat(64) + "\"}" : "") + "}";
        }
        Capability capability = entry.capabilities().iterator().next();
        boolean publicSurface = entry.surface() == Surface.PUBLIC;
        return switch (capability) {
            case SIDE_QUERY_CREATE -> publicSurface ? "{\"kind\":\"btw\",\"question\":\"probe\"}"
                    : "{\"sessionId\":\"" + session + "\",\"kind\":\"btw\",\"question\":\"probe\",\"idempotencyKey\":\"" + nextKey() + "\"}";
            case SIDE_QUERY_LIST, SIDE_QUERY_CONTEXT -> "{\"sessionId\":\"" + session + "\"}";
            case CLIENT_FILES_REGISTER ->
                    "{\"sessionId\":\"" + session + "\",\"connectionId\":\"conn-probe\"}";
            case CLIENT_FILES_UNREGISTER, CLIENT_FILES_STATUS ->
                    "{\"sessionId\":\"" + session + "\"}";
            case CLIENT_FILES_STREAM ->
                    "{\"sessionId\":\"" + session + "\",\"generation\":1,\"connectionId\":\"conn-probe\"}";
            case CLIENT_FILES_RESPOND -> "{\"sessionId\":\"" + session
                    + "\",\"generation\":1,\"rpcRequestId\":\"probe\",\"responseJson\":\"{}\"}";
            case INTERNAL_CLIENT_FILES_MCP -> "{\"jsonrpc\":\"2.0\",\"id\":\"probe\",\"method\":\"tools/list\"}";
            case HARNESS_WORK_POLL, HARNESS_WORK_REPLY -> "{}";
            case SIDE_QUERY_GET, SIDE_QUERY_STREAM, SIDE_QUERY_CANCEL -> "{\"sessionId\":\"" + session
                    + "\",\"queryId\":\"11111111-1111-4111-8111-111111111111\"}";
            case STORE_SIDE_QUERY -> {
                String claim = "\"claim\":{\"instanceId\":\"missing\",\"bootId\":\"missing\",\"generation\":1,\"token\":\"wrong\"}";
                String path = entry.template();
                yield "{" + claim + (path.endsWith("/resources/stage") ? ",\"resource\":{\"resourceId\":\"missing\",\"kind\":\"managed-side-query-input\",\"schemaVersion\":1,\"byteLength\":1,\"digest\":\"" + "a".repeat(64) + "\",\"bytesBase64\":\"eA==\"}"
                        : path.endsWith("/input-ready") ? ",\"publication\":{\"resourceId\":\"missing\",\"digest\":\"" + "a".repeat(64) + "\",\"resourceIds\":[]}"
                        : path.endsWith("/result") ? ",\"update\":{\"status\":\"failed\",\"outcome\":\"error\",\"text\":\"\",\"usage\":{},\"errorCode\":\"failed\"}"
                        : path.endsWith("/transactions") ? ",\"afterRevision\":0,\"limit\":1"
                        : path.endsWith("/resources/read") ? ",\"resourceId\":\"missing\"" : "") + "}";
            }
            case MEMORY_STORE_CREATE, MEMORY_STORE_LIST -> "{}";
            case STORE_MEMORY_QUERY -> "{\"workspaceId\":\"ws\",\"writerId\":\"writer-probe\",\"writerGeneration\":1,\"operation\":\"binding\"}";
            case SESSION_WORKTREE -> "{\"workspaceId\":\"ws\",\"cwdRelative\":\".\",\"worktreeId\":\"worktree-probe\",\"idempotencyKey\":\"cleanup-probe\"}";
            case STORE_SNAPSHOT_PUBLISH -> "{\"workspaceId\":\"ws\",\"writerId\":\"writer-probe\","
                    + "\"writerGeneration\":1,\"snapshotId\":\"snapshot-probe\",\"expectedJournalRevision\":1,"
                    + "\"expectedCommittedSequence\":0}";
            case STORE_USER_MESSAGE_CLAIM -> "{\"workspaceId\":\"ws\",\"writerId\":\"writer-probe\",\"writerGeneration\":1,\"promptId\":\"prompt-probe\",\"initialOnly\":false}";
            case EXTENSION_CONFIG_GET -> entry.template().endsWith("/operations/lookup")
                    ? (publicSurface ? "{" : "{\"sessionId\":\"" + session + "\",")
                            + "\"idempotencyKey\":\"extensions-probe\"}"
                    : "{\"sessionId\":\"" + session + "\"}";
            case EXTENSION_CONFIG_APPLY -> {
                if (entry == SurfaceRegistry.PUBLIC_SESSION_EXTENSIONS_APPLY) {
                    yield "{\"expectedConfigRevision\":0,\"extensions\":[]}";
                }
                if (entry == SurfaceRegistry.WEBSHELL_SESSION_EXTENSIONS_APPLY) {
                    yield "{\"sessionId\":\"" + session + "\",\"idempotencyKey\":\"extensions-probe\",\"command\":{\"expectedConfigRevision\":0,\"extensions\":[]}}";
                }
                yield "{\"sessionId\":\"" + session + "\",\"operationId\":\"11111111-1111-4111-8111-111111111111\"}";
            }
            case EXTENSION_LIST -> "{\"workspaceId\":\"ws\"}";
            case EXTENSION_GET, EXTENSION_INSPECTION -> "{\"workspaceId\":\"ws\",\"pin\":{\"extensionId\":\"ext_11111111-1111-4111-8111-111111111111\",\"packageRevision\":1,\"packageDigest\":\"" + digest() + "\"}}";
            case RUNTIME_SKILL_IMPORT -> publicSurface ? "{}" : "{\"sessionId\":\"" + session + "\""
                    + (entry.template().endsWith("/imports") ? ",\"idempotencyKey\":\"skills-probe\"" : "") + "}";
            case EXTENSION_SETTINGS_GET -> "{\"workspaceId\":\"ws\",\"extensionId\":\"ext_11111111-1111-4111-8111-111111111111\"}";
            case EXTENSION_SETTINGS_SET -> publicSurface ? "{\"expectedRevision\":0,\"values\":{}}"
                    : "{\"workspaceId\":\"ws\",\"extensionId\":\"ext_11111111-1111-4111-8111-111111111111\",\"idempotencyKey\":\"settings-probe\",\"expectedRevision\":0,\"values\":{}}";
            case EXTENSION_OPERATION -> entry.template().endsWith("/lookup")
                    ? (publicSurface ? "{" : "{\"workspaceId\":\"ws\",")
                            + "\"kind\":\"publish\",\"idempotencyKey\":\"publish-probe\"}"
                    : "{\"workspaceId\":\"ws\",\"operationId\":\"operation-probe\"}";
            case SESSION_CREATE -> publicSurface
                    ? "{\"agent_id\":\"qwen-code\",\"input\":[],"
                            + "\"workspace\":{\"workspace_id\":\"ws\"}}"
                    : "{\"idempotencyKey\":\"" + nextKey()
                            + "\",\"agentId\":\"qwen-code\",\"input\":[],"
                            + "\"workspace\":{\"workspaceId\":\"ws\"}}";
            case TURN_SUBMIT -> publicSurface
                    ? "{\"type\":\"agent.session.input.message\",\"input\":"
                            + "[{\"type\":\"text\",\"text\":\"probe\"}]}"
                    : "{\"idempotencyKey\":\"" + nextKey()
                            + "\",\"sessionId\":\"" + session
                            + "\",\"input\":[{\"type\":\"text\","
                            + "\"text\":\"probe\"}]}";
            case SESSION_RENAME -> publicSurface ? "{\"title\":\"probe\"}"
                    : "{\"sessionId\":\"" + session + "\",\"title\":\"probe\","
                            + "\"idempotencyKey\":\"" + nextKey() + "\"}";
            case SESSION_TERMINAL_TICKET -> "{\"sessionId\":\"" + session
                    + "\",\"terminalId\":\"terminal-probe\"}";
            case SESSION_CONTEXT_COMPRESSION -> publicSurface
                    ? "{\"expected_compaction_revision\":0}"
                    : "{\"sessionId\":\"" + session + "\",\"idempotencyKey\":\""
                            + nextKey() + "\",\"expectedCompactionRevision\":0}";
            case SESSION_LIST -> "{}";
            case SESSION_GET -> "{\"sessionId\":\"" + session + "\"}";
            case USER_MESSAGE_QUERY -> "{\"sessionId\":\"" + session + "\"}";
            case USER_MESSAGE_COMMAND -> publicSurface
                    ? "{\"action\":\"resume\"}"
                    : "{\"sessionId\":\"" + session + "\",\"idempotencyKey\":\"" + nextKey()
                            + "\",\"command\":{\"action\":\"resume\"}}";
            case SESSION_RECOVERY_QUERY -> "{\"sessionId\":\"" + session + "\"}";
            case SESSION_RECOVERY_RECHECK -> publicSurface
                    ? "{\"turnId\":\"turn_0000000000000000\"}"
                    : "{\"sessionId\":\"" + session + "\",\"turnId\":\"turn_0000000000000000\"}";
            case TRANSCRIPT_QUERY, ITEM_LIST, SESSION_RESOURCES, SESSION_AGENT_TRACE -> "{\"sessionId\":\"" + session + "\"}";
            case TAIL_EVENTS -> "{\"sessionId\":\"" + session
                    + "\",\"afterSequence\":0}";
            case TASK_LIST -> "{\"sessionId\":\"" + session + "\"}";
            case TASK_GET -> "{\"sessionId\":\"" + session
                    + "\",\"taskId\":\"task_0000000000000000\"}";
            case TASK_EVENT_LIST -> "{\"sessionId\":\"" + session
                    + "\",\"taskId\":\"task_0000000000000000\"}";
            case TASK_CANCEL -> publicSurface ? "{}"
                    : "{\"sessionId\":\"" + session + "\",\"taskId\":\""
                            + settledTask + "\",\"idempotencyKey\":\""
                            + nextKey() + "\"}";
            case TURN_CANCEL -> "{\"idempotencyKey\":\"" + nextKey()
                    + "\",\"sessionId\":\"" + session
                    + "\",\"turnId\":\"turn_0000000000000000\"}";
            case SESSION_CLOSE, SESSION_ARCHIVE, SESSION_DELETE,
                    SESSION_UNARCHIVE -> "{\"sessionId\":\"" + session
                    + "\",\"idempotencyKey\":\"" + nextKey() + "\"}";
            case SESSION_OPERATION_GET -> "{\"sessionId\":\"" + session
                    + "\",\"operationId\":\"op_0000000000000000\"}";
            case ACTION_LIST -> "{\"sessionId\":\"" + session + "\"}";
            case ACTION_GET -> "{\"sessionId\":\"" + session
                    + "\",\"actionId\":\"" + pendingAction + "\"}";
            case ACTION_RESPOND -> {
                String respondAction = entry.surface() == Surface.PUBLIC
                        ? pendingActionPublic : pendingActionWeb;
                yield publicSurface
                    ? "{\"kind\":\"permission\",\"input_revision\":1,"
                            + "\"policy_revision\":\"policy\","
                            + "\"option_id\":\"allow\"}"
                    : "{\"sessionId\":\"" + session + "\",\"actionId\":\""
                            + respondAction + "\",\"idempotencyKey\":\""
                            + nextKey() + "\",\"response\":{\"kind\":"
                            + "\"permission\",\"inputRevision\":1,"
                            + "\"policyRevision\":\"policy\","
                            + "\"optionId\":\"allow\"}}";
            }
            case TOOL_RESULT_GET -> "{\"sessionId\":\"" + session
                    + "\",\"itemId\":\"" + artifactItemId + "\"}";
            case ARTIFACT_GET -> "{\"sessionId\":\"" + session
                    + "\",\"artifactId\":\"" + artifactId + "\"}";
            case ARTIFACT_LIST -> "{\"sessionId\":\"" + session + "\"}";
            case WORKSPACE_ARTIFACT_LIST -> "{\"workspaceId\":\"" + ARTIFACT_WORKSPACE + "\"}";
            case WORKSPACE_CREATE -> "{\"displayName\":\"New workspace\",\"idempotencyKey\":\"create-key\"}";
            case WORKSPACE_FILES_QUERY -> "{\"workspaceId\":\"workspace\",\"cwdRelative\":\".\",\"directory\":\".\"}";
            case WORKSPACE_FILES_READ -> "{\"workspaceId\":\"workspace\",\"cwdRelative\":\".\",\"path\":\"file.txt\",\"expectedScopeRevision\":\"revision\"}";
            case WORKSPACE_FILES_UPLOAD_QUERY -> "{\"uploadId\":\"11111111-1111-4111-8111-111111111111\"}";
            case WORKSPACE_DIRECTORIES -> "{\"workspaceId\":\"workspace\",\"cwdRelative\":\".\"}";
            case SESSION_OPTIONS -> "{\"agentId\":\"qwen-code\"}";
            case SESSION_APPROVAL, SESSION_MODELS, SESSION_SKILLS, SESSION_MCP,
                    SESSION_CONTEXT_USAGE, SESSION_MODEL_STATISTICS, SESSION_ACTIVITY_STATS ->
                    "{\"sessionId\":\"" + session + "\"}";
            case SESSION_ACTIVITY -> "{\"sessionId\":\"" + session + "\",\"kind\":\"tools\"}";
            case MCP_MANAGEMENT -> {
                if (entry == SurfaceRegistry.WEBSHELL_MCP_MANAGEMENT) {
                    yield "{\"sessionId\":\"" + session + "\"}";
                }
                if (entry == SurfaceRegistry.WEBSHELL_MCP_MANAGEMENT_OPERATION) {
                    yield "{\"sessionId\":\"" + session + "\",\"operationId\":\"11111111-1111-4111-8111-111111111111\"}";
                }
                yield "{" + (publicSurface ? "" : "\"sessionId\":\"" + session + "\",\"idempotencyKey\":\"mcp-management\",")
                        + "\"action\":\"restart\",\"serverId\":\"docs\",\"expectedRevision\":0}";
            }
            case SESSION_APPROVAL_CHANGE -> "{\"sessionId\":\"" + session
                    + "\",\"idempotencyKey\":\"approval-change\",\"approvalMode\":\"yolo\",\"expectedRevision\":0}";
            case SESSION_MODEL_CHANGE -> "{\"sessionId\":\"" + session
                    + "\",\"idempotencyKey\":\"model-change\",\"modelId\":\"model-a\",\"expectedRevision\":0}";
            case WORKSPACE_LIST -> "{}";
            case WORKSPACE_GET -> "{\"workspaceId\":\"ws\"}";
            case RUNTIME_NODE_LIST -> "{}";
            case WORKSPACE_DIRECTORY_CHECK ->
                "{\"nodeId\":\"node-probe\",\"path\":\"/work/project\"}";
            case WORKSPACE_REGISTER -> "{\"nodeId\":\"node-probe\",\"path\":\"/work/project\","
                    + "\"displayName\":\"Project\",\"idempotencyKey\":\"" + nextKey() + "\"}";
            case WORKSPACE_REGISTRATION_GET ->
                "{\"operationId\":\"" + registrationOperation + "\"}";
            case AUTOMATION_CREATE -> "{\"session_id\":\"" + session
                    + "\",\"goal\":\"probe\",\"cron\":\"0 2 * * *\","
                    + "\"timezone\":\"UTC\",\"prompt\":\"probe\"}";
            case AUTOMATION_UPDATE -> "{\"goal\":\"probe\"}";
            case AGENT_DEFINITION_CREATE, AGENT_DEFINITION_UPDATE ->
                "{\"model\":{\"id\":\"qwen3-coder-plus\"},\"instructions\":"
                        + "\"Review code.\",\"tools\":[],"
                        + "\"permission_policy\":{\"mode\":\"default\"}}";
            case STORE_WRITER_ACQUIRE -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"leaseMillis\":60000}";
            case STORE_WRITER_RENEW -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"writerGeneration\":1,"
                    + "\"leaseMillis\":60000}";
            case STORE_WRITER_SEAL -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"writerGeneration\":1}";
            case STORE_RECOVERY_BLOCK -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"writerGeneration\":1,"
                    + "\"recoveryStatus\":\"BLOCKED_WORKSPACE\","
                    + "\"recoveryDetailCode\":\"probe\"}";
            case STORE_EVENT_INGEST -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"writerGeneration\":1,"
                    + "\"eventEpoch\":\"epoch\",\"turnId\":\"turn\","
                    + "\"promptId\":\"prompt\",\"afterSequence\":0,"
                    + "\"throughSequence\":0,\"events\":[]}";
            case STORE_TRANSACTION_COMMIT -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"writerGeneration\":1,"
                    + "\"expectedJournalRevision\":0,"
                    + "\"expectedCommittedSequence\":0,\"transactionId\":"
                    + "\"tx-probe\",\"operation\":\"probe\",\"commandId\":"
                    + "\"cmd-probe\",\"contentDigest\":\"" + digest()
                    + "\",\"firstSequence\":0,\"lastSequence\":0,"
                    + "\"eventCount\":0,\"eventsDigest\":\"" + digest()
                    + "\",\"activationEpoch\":0,\"recordCount\":1,"
                    + "\"recordBytesBase64\":\"eA==\",\"recordDigest\":\""
                    + digest() + "\"}";
            case STORE_TOOL_RESULT_PUBLISH -> "{\"workspaceId\":\"ws\","
                    + "\"writerId\":\"writer-probe\",\"writerGeneration\":1,"
                    + "\"resourceId\":\"resource-probe\",\"kind\":\"k\","
                    + "\"schemaVersion\":1,\"byteLength\":1,\"digest\":\""
                    + digest() + "\",\"bytesBase64\":\"eA==\"}";
            case PUB_GRANT -> "{\"sessionKey\":{\"tenantId\":\"" + tenant
                    + "\",\"workspaceId\":\"ws\",\"sessionId\":\"" + session
                    + "\"},\"operation\":\"release\",\"publicationId\":"
                    + "\"publication-0000000000000000\"}";
            case PUB_STREAM_SEAL -> "{\"segmentCount\":0,\"byteLength\":0,"
                    + "\"digest\":\"" + digest() + "\"}";
            case PUB_STREAM_PREFIX, PUB_OPERATION_GET,
                    PUB_OPERATION_RECOVER -> "{}";
            case PUB_FINISH -> "{\"result\":{}}";
            case PUB_ADMISSION_PREPARE -> "{\"schemaVersion\":1}";
            case PUB_RECEIPT_VERIFY -> "{\"receipt\":{}}";
            case PUB_RECEIPT_COMMIT -> "{\"workspaceId\":\"ws\",\"writerId\":"
                    + "\"writer-probe\",\"writerGeneration\":1,"
                    + "\"expectedJournalRevision\":0,"
                    + "\"expectedCommittedSequence\":0,\"transactionId\":"
                    + "\"tx-probe\",\"operation\":\"probe\",\"commandId\":"
                    + "\"cmd-probe\",\"contentDigest\":\"" + digest()
                    + "\",\"firstSequence\":0,\"lastSequence\":0,"
                    + "\"eventCount\":0,\"eventsDigest\":\"" + digest()
                    + "\",\"activationEpoch\":0,\"recordCount\":1,"
                    + "\"recordBytesBase64\":\"eA==\",\"recordDigest\":\""
                    + digest() + "\"}";
            case PUB_RANGE -> "{\"manifestRef\":{},\"expectedIdentity\":{},"
                    + "\"streamId\":\"stdout\",\"offset\":0,\"length\":1}";
            case CHANNEL_ADAPTER_REGISTER -> "{\"platform\":\"email\","
                    + "\"accountId\":\"probe@example.com\",\"accountGeneration\":1,"
                    + "\"actorId\":\"owner\",\"workspaceId\":\"ws\","
                    + "\"cwdRelative\":\".\",\"policy\":{\"adapter\":\"email\","
                    + "\"senderPolicy\":\"allowlist\",\"allowedSenders\":"
                    + "[\"alice@example.com\"],\"dispatchMode\":\"followup\"}}";
            case CHANNEL_ADAPTER_INBOUND -> "{\"accountGeneration\":1,"
                    + "\"platformEventId\":\"probe\",\"semanticRevision\":1,"
                    + "\"scope\":{\"kind\":\"single\"},\"senderId\":\"alice\","
                    + "\"text\":\"probe\"}";
            case CHANNEL_ADAPTER_DELIVERY_RECEIPT -> "{\"outcome\":\"accepted\","
                    + "\"ordinal\":0,\"providerMessageId\":\"probe\"}";
            case PR_WATCH_BINDING_CREATE -> "{\"sessionId\":\"" + session
                    + "\",\"owner\":\"octocat\",\"repo\":\"hello-world\","
                    + "\"prNumber\":42,\"events\":[\"ci_failure\"]}";
            case PR_WATCH_BINDING_RETIRE -> "{\"owner\":\"octocat\","
                    + "\"repo\":\"hello-world\",\"prNumber\":42}";
            case PR_WATCH_INJECT -> "{\"owner\":\"octocat\","
                    + "\"repo\":\"hello-world\",\"prNumber\":42,"
                    + "\"transition\":\"ci_failure\",\"headSha\":\"" + digest()
                    + "\",\"episode\":1,\"evidence\":\"\",\"text\":\"probe\"}";
            default -> "{}";
        };
    }

    private static String digest() {
        // The store models pin digests to ^[0-9a-f]{64}$ (no prefix).
        // ストアのモデルが求めるダイジェストは接頭辞を持たず、正規表現 ^[0-9a-f]{64}$ に一致する。
        return "0".repeat(64);
    }

    @Test
    void unboundSessionCreationAndReplayStayWithTheAuthenticatedOwner() throws Exception {
        String key = nextKey();
        String create = "{\"agent_id\":\"qwen-code\",\"input\":[]}";
        String sessionId = JSON.readTree(mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", key).principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON).content(create))
                .andExpect(status().isAccepted()).andReturn().getResponse().getContentAsString())
                .path("id").asText();
        mvc.perform(post("/v1/agents/sessions")
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", key).principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON).content(create))
                .andExpect(status().isAccepted())
                .andExpect(jsonPath("$.id").value(sessionId));
        for (String body : List.of(create, "{\"agent_id\":\"qwen-code\",\"metadata\":{\"title\":\"changed\"}}")) {
            mvc.perform(post("/v1/agents/sessions")
                            .header(TenantContextFilter.HEADER, tenant)
                            .header("Idempotency-Key", key).principal(actor(tenant, STRANGER))
                            .contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.error.code").value("session_not_found"));
        }
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of("sessionId", sessionId))))
                .andExpect(status().isOk()).andExpect(jsonPath("$.sessionId").value(sessionId));
        mvc.perform(post("/api/agent/web-shell/v1/sessions/get")
                        .header(TenantContextFilter.HEADER, tenant).principal(actor(tenant, STRANGER))
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(JSON.writeValueAsString(Map.of("sessionId", sessionId))))
                .andExpect(status().isNotFound());
        String renameKey = nextKey();
        mvc.perform(patch("/v1/agents/sessions/{id}", sessionId)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", renameKey).principal(actor(tenant, OWNER))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"owner title\"}"))
                .andExpect(status().isOk());
        mvc.perform(patch("/v1/agents/sessions/{id}", strangerOwned)
                        .header(TenantContextFilter.HEADER, tenant)
                        .header("Idempotency-Key", renameKey).principal(actor(tenant, STRANGER))
                        .contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"other title\"}"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("session_not_found"));
    }

    private String createSession(String tenant, String actor, boolean workspace)
            throws Exception {
        MockHttpServletRequestBuilder create = post("/v1/agents/sessions")
                .header(TenantContextFilter.HEADER, tenant)
                .header("Idempotency-Key", nextKey())
                .contentType(MediaType.APPLICATION_JSON)
                .content(workspace ? "{\"agent_id\":\"qwen-code\",\"input\":[],"
                        + "\"workspace\":{\"workspace_id\":\"ws\"}}"
                        : "{\"agent_id\":\"qwen-code\",\"input\":[]}");
        if (actor != null) {
            create.principal(actor(tenant, actor));
        }
        return JSON.readTree(mvc.perform(create)
                .andExpect(status().isAccepted()).andReturn().getResponse()
                .getContentAsString()).path("id").asText();
    }

    private String createLegacySession(String tenant) {
        String session = store.insertSessionCommand(tenant,
                "CREATE_SESSION", UUID.randomUUID().toString(), "legacy-fixture",
                "qwen-code", null, "Legacy", List.of(), null).sessionId();
        jdbc.update("UPDATE ma_session SET creator_actor_key = ?, owner_actor_key = ?"
                + " WHERE tenant_id = ? AND session_id = ?", OWNER, OWNER, tenant, session);
        return session;
    }

    private void grant(String tenant, String actor, boolean canCreate) {
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES"
                + " (?, 'ws', ?, ?)", tenant,
                actor.getBytes(StandardCharsets.UTF_8),
                canCreate ? "OPERATOR" : "READER");
    }

    private String insertAction(String tenant, String session)
            throws Exception {
        String action = "tool_approval_"
                + UUID.randomUUID().toString().replace("-", "");
        jdbc.update("INSERT INTO ma_session_record (record_kind, domain, record_id, revision, tenant_id,"
                + " session_id, action_id, action_version, state, options_json, gmt_create)"
                + " VALUES ('ACTION', 'action', ?, 1, ?, ?, ?, 1, 'requested', ?, 0)",
                action, tenant, session, action, JSON.writeValueAsString(Map.of("expiresAt",
                        System.currentTimeMillis() + 3_600_000L,
                        "inputRevision", 1, "policyRevision", "policy",
                        "createdAt", 0L,
                        "options", List.of(Map.of("id", "allow"),
                                Map.of("id", "deny")))));
        return action;
    }

    private String nextKey() {
        return "probe-" + keys.incrementAndGet();
    }

    private static AuthenticatedTenantActor actor(String tenant,
            String actorId) {
        return new AuthenticatedTenantActor() {
            @Override
            public String getName() {
                return actorId;
            }

            @Override
            public String tenantId() {
                return tenant;
            }

            @Override
            public String actorId() {
                return actorId;
            }
        };
    }

    @TestConfiguration
    public static class TestBeans {
        /**
         * The artifact reader's backing store: publication object bytes never leave the fixture
         * database in this boot.
         *
         * 成果物読み取り元の背後のストア。この起動構成では公開オブジェクトのバイト列がフィクスチャの
         * データベース外に出ることはない。
         */
        @Bean
        public ToolPublicationObjectStore acceptanceObjects() {
            return mock(ToolPublicationObjectStore.class);
        }

        /** The content policy admits "owner" only, so the gate is visible. （内容のポリシーは owner だけを認めるので、どこで受付を止めたかが分かる。） */
        @Bean
        @Primary
        public ManagedArtifactPolicy acceptancePolicy() {
            return new ManagedArtifactPolicy() {
                @Override
                public String version() {
                    return "acceptance-policy/1";
                }

                @Override
                public boolean publishOriginal(String tenantId,
                        String workspaceId, String sessionId) {
                    return true;
                }

                @Override
                public boolean publishPreview(String tenantId,
                        String workspaceId, String sessionId) {
                    return true;
                }

                @Override
                public boolean readOriginal(String tenantId, String actorId,
                        String workspaceId, String sessionId) {
                    return OWNER.equals(actorId);
                }
            };
        }

        /**
         * The scheduled projector with its tick removed: it would race the publication-chain
         * fixture as it installs the artifact rows, and the routes this test drives only read the
         * projected tables.
         *
         * 定期実行のプロジェクターのタイマーを外す。公開経路のフィクスチャによる成果物行の配置と競合する
         * ためで、このテストで使うルートは投影済みテーブルを読むだけである。
         */
        @Bean
        @Primary
        public com.alibaba.qwen.code.managedagent.persistence
                        .ManagedToolResultProjector
                acceptanceProjector(
                        JdbcManagedToolResultStore store,
                        @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
                        org.springframework.beans.factory.ObjectProvider<ToolPublicationDataStore>
                                publications,
                        ToolPublicationArtifactReader reader,
                        ManagedArtifactPolicy acceptancePolicy,
                        ManagedAgentProperties properties) {
            return new com.alibaba.qwen.code.managedagent.persistence.ManagedToolResultProjector(store, jdbc, publications,
                            reader, acceptancePolicy, properties) {
                @Override
                public void tick() {
                }
            };
        }

        /**
         * The publication grant store, real over the fixture H2, so the writer credential flows
         * through the same code the service mounts.
         *
         * フィクスチャの H2 を使う実際の公開許可ストア。書き込み用認証情報が、サービスに組み込まれたもの
         * と同じコードを通るようにする。
         */
        @Bean
        public ToolPublicationStore acceptancePublicationGrants(
                @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
                @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
                JdbcManagedSessionStore sessions) {
            return new ToolPublicationStore(jdbc, manager, sessions,
                    mock(ToolExecutionRepository.class),
                    mock(RuntimeBindingRepository.class),
                    new ToolPublicationStore.Capacity(1024L * 1024 * 1024,
                            1024L * 1024 * 1024, 1024L * 1024 * 1024, 4));
        }

        /**
         * The publication data store as a bean: it is also what makes the artifact reader's {@code
         * supported()} — and with it the whole artifact route family — live in this boot.
         *
         * 公開データストアを Bean として提供する。この Bean により成果物読み取り元の supported()
         * が有効となり、この起動構成で成果物ルート群全体が使えるようになる。
         */
        @Bean
        public ToolPublicationDataStore acceptancePublicationData(
                @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
                @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
                ToolPublicationStore acceptancePublicationGrants,
                JdbcManagedSessionStore sessions,
                ToolPublicationObjectStore acceptanceObjects) {
            return new ToolPublicationDataStore(jdbc, manager,
                    acceptancePublicationGrants, sessions, acceptanceObjects,
                    Duration.ofSeconds(10), Duration.ofSeconds(5),
                    new ToolPublicationDataStore.VerificationBudget(
                            1024 * 1024, Duration.ofMinutes(25)));
        }

        /**
         * The internal publication controller, registered directly for the reason the gate names:
         * the {@code tool-publication.enabled} chain requires a provisioned OSS client and Runtime
         * Broker store beans.
         *
         * 内部公開コントローラーを直接登録する。tool-publication.enabled の有効化経路には、準備済みの
         * OSS クライアントと Runtime Broker ストアの Bean が必要なためである。
         */
        @Bean
        public ToolPublicationController acceptanceToolPublication(
                @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
                @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager,
                ToolPublicationStore acceptancePublicationGrants,
                ToolPublicationDataStore acceptancePublicationData,
                JdbcManagedSessionStore sessions,
                ManagedAgentProperties properties) {
            return new ToolPublicationController(
                    acceptancePublicationGrants, acceptancePublicationData,
                    new ToolPublicationAdmissionStore(jdbc, manager, sessions,
                            acceptancePublicationData),
                    properties);
        }

        // The channel adapter controller is conditional on
        // qwen.managed-agent.channels.enabled, whose isolated-listener guard
        // this boot does not provision; mount it over the real services so
        // the admission probes reach the tenant-header admission and the
        // channel's own domain gates.
        // チャネルアダプターのコントローラーは qwen.managed-agent.channels.enabled を条件とし、
        // その分離リスナーのガードをこの起動構成では用意していない。実際のサービス上にコントローラーを
        // マウントし、受付の検証がテナントヘッダー判定とチャネル自身のドメイン判定まで届くようにする。
        @Bean
        public com.alibaba.qwen.code.managedagent.api.ManagedChannelAdapterController
                acceptanceChannelAdapter(
                com.alibaba.qwen.code.managedagent.channel.ManagedChannelService channels,
                com.alibaba.qwen.code.managedagent.channel.ManagedPrWatchService prWatch) {
            return new com.alibaba.qwen.code.managedagent.api.ManagedChannelAdapterController(
                    channels, prWatch);
        }

        // The terminal ticket route is broker-gated; mount it here so the
        // admission probes reach a real handler instead of a 404. The relay
        // runs the real Session admission (read/Shell/OPERATOR); only the
        // binding lookup is mocked, which answers the admitted arm with the
        // workspace_unavailable refusal the OPERATOR probes expect.
        // ターミナルチケットルートはブローカーに依存するため、ここでは明示的にマウントして 404
        // で終わらず実際のハンドラーに到達させる。リレーは読み取り、Shell、OPERATOR を確認する本物の
        // セッション受付を実行する。モックにするのはバインディング検索だけで、受理ケースには OPERATOR
        // の検査が期待する workspace_unavailable を返す。
        @Bean
        public TerminalTicketController acceptanceTerminalTicket(
                com.alibaba.qwen.code.managedagent.session.ManagedAgentService sessions,
                com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings settings) {
            return new TerminalTicketController(
                    new WorkspaceTerminalRelayService(sessions,
                            mock(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations.class),
                            settings),
                    mock(TerminalTicketStore.class));
        }
    }

    public static java.util.Map<String, Object> reservedRegistration(
            SshWorkspaceStore.Intent intent, String tenant) {
        java.util.Map<String, Object> identity = java.util.Map.of("root", "/work/project",
                "hostId", "host-" + tenant, "device", "1", "inode", "2", "birthTime", "3");
        var marker = new java.util.LinkedHashMap<String, Object>(identity);
        marker.put("version", 2);
        marker.put("tenantId", intent.tenantId());
        marker.put("storageId", intent.storageId());
        marker.put("registrationId", intent.registrationId());
        return java.util.Map.of("nodeId", intent.nodeId(), "identity", identity, "marker", marker,
                "qwenVersion", "0.25.1");
    }
}
