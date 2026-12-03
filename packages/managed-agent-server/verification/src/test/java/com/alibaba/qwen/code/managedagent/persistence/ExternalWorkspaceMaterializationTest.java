package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ExternalStorageRegistrationController;
import com.alibaba.qwen.code.managedagent.api.RequestIdFilter;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.api.WorkspaceDiscoveryController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ExternalStorageRegistration;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.ApiModels.InputBlock;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.workspace.WorkspaceDiscoveryService;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.net.InetAddress;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: 外部ワークスペースの「実体化（materialization）」のテスト。
// 実体化 = ExternalStorageRegistrationTest で登録済みの外部ストレージ別名を、テナントの「ワークスペース」
// （ma_workspace 行 + 所有者の権限 ma_workspace_access + 冪等受付票）として DB 上に作ること。
// 対象 API: POST /internal/managed-workspaces/v1/workspace:materialize-external（運用者専用）と
// ExternalWorkspaceMaterializationStore.materialize()。
// 重要な設計: 実体化はメタデータを作るだけで、ランタイム（実行環境）やセッションは起動しない。
// 実際に Session を作れるか（canCreateSession）は、Harness と外部プロバイダーの設定・能力が揃ったときだけ true になる。
// 主な検証:
// - 受付票による再生（replay）と、再生で取り消し済みの状態を復活させないこと。
// - 失敗時のロールバック、運用者境界（ループバック + トークン）、入力の厳密な検証。
// - 本番相当の Spring 配線での能力交渉（supportsLifecycle 等）と、壊れた登録データへの耐性。
// ExternalWorkspaceMaterializationMySqlIT が source() を差し替えて実 MySQL でも同じテストを実行する。
class ExternalWorkspaceMaterializationTest {
    private static final String ROUTE = "/internal/managed-workspaces/v1/workspace:materialize-external";
    private final ObjectMapper json = new ObjectMapper();
    private ManagedSchemaJdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private ExternalStorageRegistrationStore registrations;
    private ExternalWorkspaceMaterializationStore store;
    private JdbcManagedWorkspaceRegistry registry;
    private ManagedAgentProperties properties;
    private ServerProperties server;
    private MockMvc mvc;

    // 【補足】DB 取得フック（MySQL 版 IT がオーバーライドする）。
    DataSource source() {
        return new DriverManagerDataSource("jdbc:h2:mem:external-workspace-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】準備: スキーマ・各ストア・運用者トークン付き設定・MockMvc を用意し、
    // テナント "tenant" に外部ストレージ別名 "workspace" を登録しておく（まだワークスペースは無い）。
    @BeforeEach
    void setUp() throws Exception {
        var source = source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        registrations = new ExternalStorageRegistrationStore(jdbc, manager);
        store = new ExternalWorkspaceMaterializationStore(jdbc, manager);
        registry = new JdbcManagedWorkspaceRegistry(jdbc);
        properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setToken("operator-secret");
        server = new ServerProperties();
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        mvc = MockMvcBuilders.standaloneSetup(new ExternalStorageRegistrationController(
                registrations, store, properties, server)).setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new RequestIdFilter(), new TenantContextFilter(json)).build();
        register("tenant", "workspace");
    }

    // 【補足】手順:
    // 1. API で実体化 → ワークスペース行（世代 1, ACTIVE, ROOT, 既定ではない, 標準の設定/ポリシー参照）と
    //    所有者 owner の OWNER 権限ができる。ストレージ行・物理所有者行は一切変わらない（マウントも未確認のまま）。
    // 2. 権限を削除し、名前変更 + REMOVED にする（＝後から取り消された状態）。
    // 3. 再起動を模してから同じキーで再実行 → 最初の応答 JSON がそのまま返る（受付票の再生）が、
    //    取り消された権限や状態は復活しない。受付票は 1 件で、秘密やリクエスト ID を含まない。
    // 4. セッション・ターン・ランタイム紐付けは作られない（assertNoExecution）。
    @Test
    void materializesOnlyMetadataAndReplaysOriginalReceiptWithoutRestoringRevokedState() throws Exception {
        var storage = jdbc.queryForMap("SELECT * FROM ma_storage");
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        String first = mvc.perform(operator().content(body("workspace", "Name", "owner", "key", "first")))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("X-Request-Id", "first"))
                .andExpect(jsonPath("$.workspaceId").value("workspace"))
                .andExpect(jsonPath("$.ownerActorId").value("owner"))
                .andReturn().getResponse().getContentAsString();
        assertThat(jdbc.queryForMap("SELECT workspace_generation, state, workspace_kind FROM ma_workspace"))
                .containsEntry("workspace_generation", 1L).containsEntry("state", "ACTIVE")
                .containsEntry("workspace_kind", "ROOT");
        assertThat(jdbc.queryForObject("SELECT is_default FROM ma_workspace", Boolean.class)).isFalse();
        assertThat(jdbc.queryForObject("SELECT config_ref FROM ma_workspace", String.class))
                .isEqualTo(WorkspaceExecutionProfile.CONFIG_REF);
        assertThat(jdbc.queryForObject("SELECT policy_ref FROM ma_workspace", String.class))
                .isEqualTo(WorkspaceExecutionProfile.POLICY_REF);
        assertThat(registry.accessOf("tenant", "owner", "workspace").name()).isEqualTo("OWNER");
        assertThat(registry.canRead("tenant", "not-owner", "workspace")).isFalse();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage")).isEqualTo(storage);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(owner.get("mount_state")).isEqualTo("UNVERIFIED");
        jdbc.update("DELETE FROM ma_workspace_access");
        jdbc.update("UPDATE ma_workspace SET display_name = 'Renamed', state = 'REMOVED'");
        ManagedSchema.initialize(jdbc.getDataSource());
        var replay = new ExternalWorkspaceMaterializationStore(jdbc, manager)
                .materialize("tenant", "workspace", "Name", "owner", "key");
        assertThat(json.writeValueAsString(replay)).isEqualTo(first);
        mvc.perform(operator().content(body("workspace", "Name", "owner", "key", "second")))
                .andExpect(status().isOk()).andExpect(header().string("X-Request-Id", "second"))
                .andExpect(jsonPath("$.state").value("ACTIVE"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForMap("SELECT display_name, state FROM ma_workspace"))
                .containsEntry("display_name", "Renamed").containsEntry("state", "REMOVED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT result_json FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", String.class))
                .doesNotContain("operator-secret", "first", "second");
        assertNoExecution();
    }

    // 【補足】受付票の INSERT を CHECK 制約でわざと失敗させ、同じトランザクションで作ったワークスペースと権限も
    // ロールバックされること（中途半端な状態が残らないこと）を確認する。ストレージ登録の受付票は残る。
    @Test
    void receiptInsertFailureRollsBackWorkspaceAndGrant() {
        var storage = jdbc.queryForMap("SELECT * FROM ma_storage");
        var owner = jdbc.queryForMap("SELECT * FROM ma_storage_owner");
        jdbc.execute("ALTER TABLE ma_request_receipt ADD CONSTRAINT reject_test_materialization"
                + " CHECK(namespace <> 'EXTERNAL_WORKSPACE')");
        assertThatThrownBy(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"))
                .isInstanceOfSatisfying(org.springframework.dao.DataAccessException.class, error -> {
                    assertThat(error.getMostSpecificCause()).isInstanceOf(java.sql.SQLException.class);
                    assertThat(error.getMostSpecificCause().getMessage()).containsIgnoringCase("reject_test_materialization");
                });
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isZero();
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage")).isEqualTo(storage);
        assertThat(jdbc.queryForMap("SELECT * FROM ma_storage_owner")).isEqualTo(owner);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_STORAGE'", Integer.class)).isEqualTo(1);
    }

    // 【補足】Harness 等の設定が無い状態（＝外部実行の能力なし）では、所有者はワークスペースを一覧で見つけられるが、
    // canCreateSession / canSelectDirectory は false。空入力でもプロンプト付きでもセッション作成は
    // workspace_unavailable で拒否され、Harness コーディネーターには一切触れない（verifyNoInteractions）。
    // ローカル実行用のガードも通らない。
    @Test
    void ownerCanDiscoverInertWorkspaceButNeitherEmptyNorPromptSessionCanStart() {
        store.materialize("tenant", "workspace", "Name", "owner", "key");
        var summary = registry.findReadable("tenant", "owner", "workspace");
        assertThat(summary.canCreateSession()).isFalse();
        assertThat(summary.canSelectDirectory()).isFalse();
        assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isFalse();
        var discovery = new WorkspaceDiscoveryController(new WorkspaceDiscoveryService(registry, json), mock(WorkspaceCreationStore.class), properties,
                mock(com.alibaba.qwen.code.managedagent.repository.ManagedArtifactReader.class));
        var tenant = new TenantContext("tenant", "owner");
        assertThat(discovery.publicList(tenant, null, null).getBody().data()).singleElement()
                .satisfies(item -> assertThat(item.canCreateSession()).isFalse());
        assertThat(discovery.webShellList(tenant, new WorkspaceDiscoveryController.QueryRequest(null, null)).getBody().data())
                .singleElement().satisfies(item -> {
                    assertThat(item.canCreateSession()).isFalse();
                    assertThat(item.canSelectDirectory()).isFalse();
                });
        assertThat(registry.readableDefault("tenant", "owner")).isNull();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var harness = mock(HarnessConnector.class);
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        var coordinator = mock(HarnessCoordinator.class);
        var service = new ManagedAgentService(sessions, new RequestDigests(), coordinator, harness, registry,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        for (List<InputBlock> input : List.of(List.<InputBlock>of(), List.of(new InputBlock("input_text", "Read a file")))) {
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> service.createWorkspaceSession(
                    "tenant", "owner", "session-" + input.size(), "qwen-code", null, null, null,
                    input, new WorkspaceSelection("workspace", "."))))
                    .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        }
        verifyNoInteractions(coordinator);
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireLocalAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> WorkspaceStorageKindGuard.requireExecutionAlias(jdbc, "tenant", "workspace"))
                .isInstanceOf(RuntimeBrokerException.class);
        assertNoExecution();
    }

    // 【補足】本番に近い Spring 配線（AnnotationConfigApplicationContext に必要な Bean を手で登録）で、
    // セッション作成可否の判定と作成結果を総合的に検証する長いテスト。主な流れ:
    // 1. Harness が外部ファイル用ツールプロファイル hosted-workspace-external-files/1 に対応したときだけ作成可。
    //    外部プロバイダー ID が登録と一致しない間は作成不可。
    // 2. 移行フェンス（fence_operation_id）や保守中（maintenance_id）の間は受付不可。
    // 3. 空入力・プロンプト付きの両方でセッションを作成し、ツールプロファイルが正確に保存されること、
    //    書き込み権（writer）の世代・ワークスペースが一致しないと承認設定を読めないこと、承認モードが yolo（自動承認）になること。
    // 4. Harness の能力喪失、ワークスペース閉鎖非対応、機能フラグ無効、権限が READER、登録リビジョン不一致、
    //    退役済み、のいずれでも作成不可になること。
    @Test
    void productionWiringNegotiatesBeforeRegisteredRootCreationAndPersistsExactProfile() {
        store.materialize("tenant", "workspace", "Name", "owner", "key");
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid"); // ダミー URL（.invalid は名前解決されない予約 TLD）
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        String profile = "hosted-workspace-external-files/1";
        when(warmer.supportsWorkspaceClose(profile)).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.class, () -> new JdbcWorkspaceExecutionStore(jdbc, manager));
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class,
                    () -> mock(com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles.class));
            context.refresh();
            var execution = context.getBean(com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore.class);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            when(harness.supportsLifecycle(profile)).thenReturn(true);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            assertThat(registry.listReadable("tenant", "owner", null, 10)).singleElement()
                    .satisfies(row -> {
                        assertThat(row.canCreateSession()).isTrue();
                        assertThat(row.canSelectDirectory()).isFalse();
                    });
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isTrue();
            properties.getRuntimeBroker().setExternalProviderId("other-provider");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isFalse();
            assertThat(store.materialize("tenant", "workspace", "Name", "owner", "key").workspaceId()).isEqualTo("workspace");
            properties.getRuntimeBroker().setExternalProviderId("provider");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var transaction = new TransactionTemplate(manager);
            transaction.executeWithoutResult(status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace"));
            jdbc.update("UPDATE ma_storage SET fence_operation_id='migration-fence'");
            assertThatThrownBy(() -> transaction.executeWithoutResult(status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace")))
                    .isInstanceOf(RuntimeBrokerException.class);
            jdbc.update("UPDATE ma_storage SET fence_operation_id=NULL");
            jdbc.update("UPDATE ma_storage_owner SET maintenance_id='maintenance', maintenance_generation=1");
            assertThatThrownBy(() -> transaction.executeWithoutResult(status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace")))
                    .isInstanceOf(RuntimeBrokerException.class);
            jdbc.update("UPDATE ma_storage_owner SET maintenance_id=NULL, maintenance_generation=NULL");
            for (var input : List.of(List.<java.util.Map<String, Object>>of(),
                    List.of(java.util.Map.<String, Object>of("type", "input_text", "text", "Read README")))) {
                var admitted = transaction.execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder()
                                .tenantId("tenant")
                                .actorId("owner")
                                .idempotencyKey("create-" + input.size())
                                .requestDigest("digest-" + input.size())
                                .agentId("qwen-code")
                                .title("Files")
                                .input(input)
                                .payloadDigest(input.isEmpty() ? null : "input-digest")
                                .selection(new WorkspaceSelection("workspace", "."))
                                .build()));
                var saved = sessions.requireSession("tenant", admitted.sessionId());
                assertThat(saved.toolProfile()).isEqualTo(profile);
                var privateStore = new JdbcManagedSessionStore(jdbc);
                String writerToken = "external-approval-writer-token-0123456789";
                var writer = transaction.execute(status -> privateStore.acquireWriter("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L)));
                var query = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration());
                var liveApproval = transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken, query));
                assertThat(liveApproval).containsExactlyInAnyOrderEntriesOf(java.util.Map.of("mode", "yolo", "revision", 0L));
                assertThatThrownBy(() -> transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration() + 1))))
                        .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
                assertThatThrownBy(() -> transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AuthorizeLifecycleRequest("foreign", "writer", writer.writerGeneration()))))
                        .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
                execution.authorize(saved);
                when(harness.supportsLifecycle(profile)).thenReturn(false);
                assertThatThrownBy(() -> execution.authorize(saved)).isInstanceOf(RuntimeBrokerException.class);
                when(harness.supportsLifecycle(profile)).thenReturn(true);
                if (!input.isEmpty()) {
                    var turn = sessions.findTurn("tenant", admitted.sessionId(), admitted.turnId()).orElseThrow();
                    assertThat(sessions.findTurnApprovalSelection("tenant", admitted.sessionId(), turn.promptId()))
                            .isEqualTo(new com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalSelection("yolo", 0));
                    assertThat(jdbc.queryForObject("SELECT approval_mode FROM ma_turn WHERE session_id=?", String.class, admitted.sessionId()))
                            .isEqualTo("yolo");
                    assertThat(jdbc.queryForObject("SELECT is_plan_enabled FROM ma_turn WHERE session_id=?", Boolean.class, admitted.sessionId())).isFalse();
                }
            }
            when(harness.supportsLifecycle(profile)).thenReturn(false);
            assertThatThrownBy(() -> transaction.execute(status -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant").actorId("owner")
                        .idempotencyKey("old-harness").requestDigest("digest")
                        .agentId("qwen-code").title("Files")
                        .input(List.of())
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())))
                    .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
            when(harness.supportsLifecycle(profile)).thenReturn(true);
            when(warmer.supportsWorkspaceClose(profile)).thenReturn(false);
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            when(warmer.supportsWorkspaceClose(profile)).thenReturn(true);
            properties.getHarness().setWorkspaceFilesEnabled(false);
            assertThatThrownBy(() -> transaction.execute(status -> sessions.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant").actorId("owner")
                        .idempotencyKey("disabled").requestDigest("digest")
                        .agentId("qwen-code").title("Files")
                        .input(List.of())
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())))
                    .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
            properties.getHarness().setWorkspaceFilesEnabled(true);
            jdbc.update("UPDATE ma_workspace_access SET role='READER'");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            jdbc.update("UPDATE ma_workspace_access SET role='OWNER'");
            jdbc.update("UPDATE ma_storage SET registration_revision=2");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            assertThat(registry.listReadable("tenant", "owner", null, 10)).singleElement()
                    .satisfies(row -> assertThat(row.canCreateSession()).isFalse());
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace")).get("workspace").canCreateSession()).isFalse();
            var binding = new ContextBinding(
                    "tenant", "workspace", 1, "workspace", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            assertThatThrownBy(() -> registry.externalFilesAllowed(binding))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch"));
            assertThatThrownBy(() -> execution.requireExternalExecution(binding))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class,
                            error -> assertThat(error.getCode()).isEqualTo("external_storage_registration_mismatch"));
            jdbc.update("UPDATE ma_storage SET registration_revision=1");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            // version-1 external-files: the read must accept the widened shape, and still refuse
            // a version-1 child (parent set) — both directions of the widened predicate.
            // バージョン1の external-files。読み取りは拡張した形式を受け付ける一方、親を設定したバージョン
            // 1の子は引き続き拒否する。広げた条件を両方向で検証する。
            {
                var admitted = transaction.execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder()
                                .tenantId("tenant")
                                .actorId("owner")
                                .idempotencyKey("create-v1")
                                .requestDigest("digest-v1")
                                .agentId("qwen-code")
                                .title("Files")
                                .input(List.<java.util.Map<String, Object>>of())
                                .selection(new WorkspaceSelection("workspace", "."))
                                .build()));
                jdbc.update("UPDATE ma_session SET public_child_agents_version=1 WHERE tenant_id=? AND session_id=?",
                        "tenant", admitted.sessionId());
                var privateStore = new JdbcManagedSessionStore(jdbc);
                String writerToken = "external-approval-writer-token-0123456789";
                var writer = transaction.execute(status -> privateStore.acquireWriter("tenant", admitted.sessionId(), writerToken,
                        new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60_000L)));
                var query = new ManagedSessionStoreModels.AuthorizeLifecycleRequest("workspace", "writer", writer.writerGeneration());
                var liveApproval = transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken, query));
                assertThat(liveApproval).containsExactlyInAnyOrderEntriesOf(java.util.Map.of("mode", "yolo", "revision", 0L));
                jdbc.update("UPDATE ma_session SET parent_session_id=? WHERE tenant_id=? AND session_id=?",
                        admitted.sessionId(), "tenant", admitted.sessionId());
                var nullApproval = transaction.execute(status -> privateStore.approvalSelection("tenant", admitted.sessionId(), writerToken, query));
                assertThat(nullApproval).isNull();
            }
            jdbc.update("UPDATE ma_storage SET registration_state='RETIRED'");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
        }
    }

    // 【補足】運用者境界: トークン無し・接続元/待受先がループバック以外・内部ポート設定あり・0.0.0.0 待受・
    // トークン不一致・トークン未設定はすべて 403。テナントヘッダーが無い/不正なら 400。
    // 利用者（actor）の認証は不要で、正しい運用者リクエストなら成功する。
    @Test
    void exactOperatorBoundaryAndTenantAreRequiredWithoutActorAuthentication() throws Exception {
        String body = body("workspace", "Name", "owner", "key", null);
        mvc.perform(post(ROUTE).header("X-Qwen-Tenant-Id", "tenant").contentType("application/json").content(body))
                .andExpect(status().isForbidden());
        mvc.perform(operator().content(body).with(request -> {
            request.setRemoteAddr("192.0.2.1");
            return request;
        }).header("X-Forwarded-For", "127.0.0.1")).andExpect(status().isForbidden());
        mvc.perform(operator().content(body).with(request -> {
            request.setLocalAddr("192.0.2.1");
            return request;
        })).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(9091);
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getInternalServer().setPort(0);
        server.setAddress(InetAddress.getByName("0.0.0.0"));
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        server.setAddress(InetAddress.getByName("127.0.0.1"));
        properties.getRuntimeBroker().setToken("different-secret");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getRuntimeBroker().setToken("");
        mvc.perform(operator().content(body)).andExpect(status().isForbidden());
        properties.getRuntimeBroker().setToken("operator-secret");
        mvc.perform(operator().content(body).with(request -> {
            request.removeHeader("X-Qwen-Tenant-Id");
            return request;
        })).andExpect(status().isBadRequest());
        mvc.perform(operator().content(body).with(request -> {
            request.removeHeader("X-Qwen-Tenant-Id");
            request.addHeader("X-Qwen-Tenant-Id", "bad/tenant");
            return request;
        })).andExpect(status().isBadRequest());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        mvc.perform(operator().content(body)).andExpect(status().isOk());
        assertThat(registry.canRead("tenant", "owner", "workspace")).isTrue();
    }

    // 【補足】保存済みの登録 JSON が壊れている（JSON でない / 空 / 型違い）場合、移行受付もセッション作成も
    // 409 workspace_unavailable の「再試行不可」エラーで拒否する（再試行しても直らないため）。
    @Test
    void malformedExternalRegistrationIsANonRetryableWorkspaceAdmissionRefusal() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid"); // ダミー URL（.invalid は名前解決されない予約 TLD）
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key");
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isTrue();
            String registered = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            for (String malformed : List.of("not-json", "{}",
                    registered.replace("\"registrationRevision\":1", "\"registrationRevision\":\"1\""))) {
                jdbc.update("UPDATE ma_storage SET registration_json = ?", malformed);
                assertThatThrownBy(() -> new TransactionTemplate(manager).executeWithoutResult(
                        status -> WorkspaceMigrationAdmission.requireOpen(jdbc, "tenant", "workspace")))
                        .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                            assertThat(error.getStatusCode()).isEqualTo(409);
                            assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                            assertThat(error.isRetryable()).isFalse();
                        });
                assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                        SessionCreationCommand.builder()
                                .tenantId("tenant").actorId("owner")
                                .idempotencyKey("malformed-" + malformed.hashCode()).requestDigest("digest")
                                .agentId("qwen-code").title("Files")
                                .input(List.of())
                                .selection(new WorkspaceSelection("workspace", "."))
                                .build())))
                        .isInstanceOfSatisfying(
                                com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class, error -> {
                                    assertThat(error.getStatus()).isEqualTo(409);
                                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                                });
            }
        }
    }

    // 【補足】外部ファイルのワークスペースでは、メモリーストア（memoryStoreId）を紐付けたセッション作成は拒否する。
    // 紐付けなしなら作成でき、外部ファイル用プロファイルになる（対照実験）。
    @Test
    void externalFilesCreationRefusesMemoryStoreBinding() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid"); // ダミー URL（.invalid は名前解決されない予約 TLD）
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key");
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId("tenant").actorId("owner")
                            .idempotencyKey("memory-refused").requestDigest("digest")
                            .agentId("qwen-code").title("Files")
                            .input(List.of())
                            .selection(new WorkspaceSelection("workspace", "."))
                            .memoryStoreId("memory-1")
                            .build())))
                    .isInstanceOfSatisfying(
                            com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                            });
            var admitted = new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId("tenant").actorId("owner")
                            .idempotencyKey("memory-control").requestDigest("digest")
                            .agentId("qwen-code").title("Files")
                            .input(List.of())
                            .selection(new WorkspaceSelection("workspace", "."))
                            .build()));
            assertThat(sessions.requireSession("tenant", admitted.sessionId()).toolProfile())
                    .isEqualTo("hosted-workspace-external-files/1");
        }
    }

    // 【補足】作成済みセッションの承認モード変更も、登録 JSON が壊れていたら 409 unsupported_feature で拒否する。
    @Test
    void malformedExternalRegistrationIsANonRetryableApprovalChangeRefusal() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid"); // ダミー URL（.invalid は名前解決されない予約 TLD）
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key");
            var sessions = new ManagedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, registry, properties,
                    new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            var admitted = new TransactionTemplate(manager).execute(status -> sessions.insertWorkspaceSessionCommand(
                    SessionCreationCommand.builder()
                            .tenantId("tenant").actorId("owner")
                            .idempotencyKey("approval-lane").requestDigest("digest")
                            .agentId("qwen-code").title("Files")
                            .input(List.of())
                            .selection(new WorkspaceSelection("workspace", "."))
                            .build()));
            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json'");
            assertThatThrownBy(() -> new TransactionTemplate(manager).executeWithoutResult(status ->
                    sessions.changeSessionApproval("tenant", "owner", admitted.sessionId(),
                            "approval", "digest", "default", 0, true, true)))
                    .isInstanceOfSatisfying(
                            com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class, error -> {
                                assertThat(error.getStatus()).isEqualTo(409);
                                assertThat(error.getCode()).isEqualTo("unsupported_feature");
                            });
        }
    }

    // 【補足】一覧取得では、登録が壊れたワークスペースだけが作成不可になり、健全な "healthy" は影響を受けない。
    @Test
    void malformedExternalRegistrationOnlyDisablesItsWorkspaceInBatchDiscovery() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid"); // ダミー URL（.invalid は名前解決されない予約 TLD）
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            store.materialize("tenant", "workspace", "Name", "owner", "key");
            register("tenant", "healthy");
            store.materialize("tenant", "healthy", "Healthy", "owner", "healthy-key");
            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE storage_id = ?",
                    "workspace");

            assertThat(registry.listReadable("tenant", "owner", null, 10))
                    .hasSize(2)
                    .anySatisfy(row -> {
                        assertThat(row.workspaceId()).isEqualTo("workspace");
                        assertThat(row.canCreateSession()).isFalse();
                    })
                    .anySatisfy(row -> {
                        assertThat(row.workspaceId()).isEqualTo("healthy");
                        assertThat(row.canCreateSession()).isTrue();
                    });
            assertThat(registry.findReadable("tenant", "owner", "workspace").canCreateSession()).isFalse();
            assertThat(registry.findReadable("tenant", "owner", List.of("workspace", "healthy")))
                    .containsEntry("workspace", new com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ReadableGrant(
                            "workspace", 1, "workspace", false))
                    .containsEntry("healthy", new com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry.ReadableGrant(
                            "healthy", 1, "healthy", true));
        }
    }

    // 【補足】一時的（ephemeral）な外部ワークスペースはファイル操作のみ許可し、フォアグラウンドのシェル実行は許可しない。
    // 永続（durable）な外部ワークスペースはシェルも許可される。一時ワークスペースも登録が壊れれば作成不可になる。
    @Test
    void ephemeralWorkspaceAdmitsFilesAndRefusesForegroundShell() {
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setExternalWorkspaceShellEnabled(true);
        properties.getHarness().setApprovalMode("default");
        properties.getToolPublication().setEnabled(true);
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        properties.getRuntimeBroker().setExternalProviderUrl("http://provider.invalid"); // ダミー URL（.invalid は名前解決されない予約 TLD）
        properties.getRuntimeBroker().setProvisioner("external-workspace");
        properties.getRuntimeBroker().setExternalProviderToken("provider-token-for-tests");
        properties.getRuntimeBroker().setExternalProviderId("provider");
        properties.getRuntimeBroker().setWorkspaceCwd("/worker/workspace");
        properties.getRuntimeBroker().setWorkspaceId("workspace");
        var harness = mock(HarnessConnector.class);
        when(harness.supportsLifecycle("hosted-workspace-external-files/1")).thenReturn(true);
        when(harness.supportsLifecycle("hosted-workspace-external-shell/1")).thenReturn(true);
        var warmer = mock(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-files/1")).thenReturn(true);
        when(warmer.supportsWorkspaceClose("hosted-workspace-external-shell/1")).thenReturn(true);
        try (var context = new org.springframework.context.annotation.AnnotationConfigApplicationContext()) {
            context.registerBean(ManagedAgentProperties.class, () -> properties);
            context.registerBean(ExternalStorageRegistrationStore.class, () -> registrations);
            context.registerBean(HarnessConnector.class, () -> harness);
            context.registerBean(com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer.class, () -> warmer);
            context.registerBean(ManagedWorkspaceRegistry.class, () -> registry);
            context.refresh();
            new ExternalWorkspaceRegistrationService(registrations, store).ensureEphemeralRegistered(
                    "tenant", "owner", "ephemeral",
                    new EphemeralWorkspaceRegistration(
                            properties.getRuntimeBroker().getExternalProviderId(),
                            "ephemeral-workspace", "/worker/ephemeral", 1),
                    "Ephemeral");

            assertThat(registry.findReadable("tenant", "owner", "ephemeral-workspace").canCreateSession())
                    .isTrue();
            assertThat(registry.findReadable("tenant", "owner", List.of("ephemeral-workspace"))
                    .get("ephemeral-workspace").canCreateSession()).isTrue();
            var ephemeral = new ContextBinding("tenant", "ephemeral-workspace", 1, "ephemeral-workspace",
                    ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            assertThat(registry.externalFilesAllowed(ephemeral)).isTrue();
            assertThat(registry.externalShellAllowed(ephemeral)).isFalse();
            store.materialize("tenant", "workspace", "Name", "owner", "key");
            var durable = new ContextBinding("tenant", "workspace", 1, "workspace",
                    ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
            assertThat(registry.externalShellAllowed(durable)).isTrue();

            jdbc.update("UPDATE ma_storage SET registration_json = 'not-json' WHERE storage_id = ?",
                    "ephemeral-workspace".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            assertThat(registry.findReadable("tenant", "owner", "ephemeral-workspace").canCreateSession())
                    .isFalse();
            assertThat(registry.findReadable("tenant", "owner", List.of("ephemeral-workspace"))
                    .get("ephemeral-workspace").canCreateSession()).isFalse();
        }
    }

    // 【補足】リクエスト本文の厳密な検証: 所有者が空/null/改行入り/513 文字超、キーの重複、未知のキー、
    // JSON の後ろに余分なデータ、はすべて 400。16 KiB 超の本文は 413（Payload Too Large）。
    @Test
    void closedBoundedRequestRejectsUnknownDuplicateTrailingAndInvalidOwner() throws Exception {
        String valid = body("workspace", "Name", "owner", "key", null);
        for (String invalid : List.of(valid.replace("\"owner\"", "\"\""),
                valid.replace("\"owner\"", "null"), valid.replace("\"owner\"", "\"a\\nb\""),
                valid.replace("\"owner\"", "\"" + "a".repeat(513) + "\""),
                valid.replace("\"ownerActorId\":", "\"ownerActorId\":\"other\",\"ownerActorId\":"),
                valid.replace("\"registeredAliasId\":", "\"identity\":{},\"registeredAliasId\":"), valid + "{}")) {
            mvc.perform(operator().content(invalid)).andExpect(status().isBadRequest())
                    .andExpect(header().string("Cache-Control", "no-store"));
        }
        mvc.perform(operator().content(" ".repeat(16385))).andExpect(status().isPayloadTooLarge());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
    }

    // 【補足】同じ冪等キーで名前・所有者・別名を変えると idempotency_conflict。冪等キーはテナント単位なので、
    // 別テナントは同じキーを使えるが、そのテナントに別名が登録されていなければ external_workspace_conflict。
    @Test
    void receiptIdentityIsTenantScopedAndChangedContentConflicts() {
        store.materialize("tenant", "workspace", "Name", "owner", "key");
        for (var changed : List.of(List.of("workspace", "Other", "owner"), List.of("workspace", "Name", "other"),
                List.of("other", "Name", "owner"))) {
            conflict(() -> store.materialize("tenant", changed.get(0), changed.get(1), changed.get(2), "key"), "idempotency_conflict");
        }
        conflict(() -> store.materialize("other-tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
        register("other-tenant", "workspace");
        store.materialize("other-tenant", "workspace", "Other", "other-owner", "key");
        assertThat(registry.canRead("other-tenant", "owner", "workspace")).isFalse();
        assertThat(registry.canRead("other-tenant", "other-owner", "workspace")).isTrue();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isEqualTo(2);
    }

    // 【補足】登録データの不整合（種別が LOCAL、退役処理中、リビジョン違い、物理 ID 違い、JSON の別名違い・型違い・
    // 破損）や、物理所有者が使用中（マウント先・リビジョンの変更、保持者あり、保守中）の場合は実体化を拒否し、
    // 部分的な行を一切残さないこと。外側に既存トランザクションがある場合は workspace_unavailable。
    @Test
    void rejectsPersistedTupleDriftAndBusyOwnersWithoutPartialMaterialization() {
        String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage", String.class);
        for (String mutation : List.of("storage_kind = 'LOCAL'", "registration_state = 'RETIRING'",
                "registration_revision = 2", "physical_id = 'wrong'")) {
            jdbc.update("UPDATE ma_storage SET " + mutation);
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
            jdbc.update("UPDATE ma_storage SET storage_kind = 'EXTERNAL', registration_state = 'REGISTERED',"
                    + " registration_revision = 1, physical_id = ?", physical);
        }
        String registration = jdbc.queryForObject("SELECT registration_json FROM ma_storage", String.class);
        jdbc.update("UPDATE ma_storage SET registration_json = ?", registration.replace("\"tenantWorkspaceId\":\"workspace\"",
                "\"tenantWorkspaceId\":\"other\""));
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
        // R23-1: a field-type drift the strict shared decoder refuses must not
        // be scalar-coerced into a committed ACTIVE Workspace here.
        // R23-1。厳密な共通デコーダーが拒否するフィールド型の不一致をスカラー型に強制変換し、ここで
        // ACTIVE な Workspace としてコミットしてはならない。
        for (String drifted : List.of("\"registrationRevision\":\"1\"", "\"registrationRevision\":1.0")) {
            jdbc.update("UPDATE ma_storage SET registration_json = ?",
                    registration.replace("\"registrationRevision\":1", drifted));
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
        }
        jdbc.update("UPDATE ma_storage SET registration_json = ?", registration);
        // An unreadable stored registration is a permanent ownership refusal
        // (409), not a malformed-request 400 from the decode exception.
        // 保存済みの登録を読めない場合は永続的な所有権の拒否（409）とする。復号例外に由来する不正
        // リクエストの 400 にはしない。
        for (String malformed : List.of("not-json", "{\"kind\":\"ephemeral\"}")) {
            jdbc.update("UPDATE ma_storage SET registration_json = ?", malformed);
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
        }
        jdbc.update("UPDATE ma_storage SET registration_json = ?", registration);
        new TransactionTemplate(manager).executeWithoutResult(status ->
                conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "workspace_unavailable"));
        for (String mutation : List.of("mount_root = '/other'", "mount_revision = 2", "holder_id = 'held'", "maintenance_id = 'maintenance'")) {
            jdbc.update("UPDATE ma_storage_owner SET " + mutation);
            conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
            jdbc.update("UPDATE ma_storage_owner SET mount_root = '/worker/workspace', mount_revision = 1, holder_id = NULL, maintenance_id = NULL");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isZero();
    }

    // 【補足】同じストレージを使う既存ワークスペース（REMOVED でも）や、既存のランタイム紐付けがある場合は、
    // それらを「引き取る（adopt）」ことはせず拒否する。
    @Test
    void refusesExistingWorkspaceAndRuntimeWithoutAdoptingThem() {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES ('tenant', 'existing', 2, 'workspace',"
                + " 'Existing', ?, ?, 'REMOVED')", WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        conflict(() -> store.materialize("tenant", "workspace", "Name", "owner", "key"), "external_workspace_conflict");
        register("tenant", "second");
        jdbc.update("INSERT INTO ma_runtime_binding (binding_id, request_id, scope_id, tenant_id, workspace_id,"
                + " workspace_generation, canonical_cwd, capability_digest, isolation_class, provisioner_kind,"
                + " storage_id, runtime_generation, binding_state, attestation_generation, is_drain_requested,"
                + " operation_generation, record_version, last_active_at)"
                + " VALUES ('binding', ?, ?, 'tenant', 'second', '1', '/workspace', 'digest', 'session',"
                + " 'external', 'second', 1, 'READY', 1, FALSE, 0, 1, 0)", "a".repeat(64), "b".repeat(64));
        conflict(() -> store.materialize("tenant", "second", "Name", "owner", "other-key"), "external_workspace_conflict");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isZero();
    }

    // 【補足】並行実行: 同じキーの同時実行は同じ結果（片方は再生）。違うキーで同じ別名を同時に実体化したら
    // 勝者は 1 つだけで、もう一方は external_workspace_conflict。
    @Test
    void concurrentSameKeyReplaysAndDifferentKeysHaveOnlyOneWinner() throws Exception {
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var attempts = List.of(1, 2).stream().map(index -> pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                return store.materialize("tenant", "workspace", "Name", "owner", "key");
            })).toList();
            start.countDown();
            assertThat(attempts.get(0).get(15, TimeUnit.SECONDS)).isEqualTo(attempts.get(1).get(15, TimeUnit.SECONDS));
        }
        register("tenant", "second");
        var secondStart = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var attempts = List.of("one", "two").stream().map(key -> pool.submit(() -> {
                secondStart.await(5, TimeUnit.SECONDS);
                try {
                    store.materialize("tenant", "second", "Name", "owner", key);
                    return "created";
                } catch (RuntimeBrokerException error) {
                    return error.getCode();
                }
            })).toList();
            secondStart.countDown();
            assertThat(List.of(attempts.get(0).get(15, TimeUnit.SECONDS), attempts.get(1).get(15, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder("created", "external_workspace_conflict");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace_access", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE namespace = 'EXTERNAL_WORKSPACE'", Integer.class)).isEqualTo(2);
    }

    // 【補足】テスト前提として外部ストレージ別名を登録するヘルパー（物理キーはテナント名-ワークスペース名で一意にする）。
    private void register(String tenant, String workspace) {
        registrations.registerExternalStorage(tenant, "registration-" + workspace,
                new ExternalStorageRegistration(new ExternalStorageRegistration.ExternalStorageIdentity("provider", tenant + "-" + workspace, 1),
                        new ExternalStorageRegistration.StorageAlias(workspace, "/aliases/" + tenant + "/" + workspace, "/worker/workspace")));
    }

    private MockHttpServletRequestBuilder operator() {
        return post(ROUTE).contentType("application/json").header("X-Qwen-Tenant-Id", "tenant")
                .header("Authorization", "Bearer operator-secret").with(request -> {
                    request.setLocalAddr("127.0.0.1");
                    request.setRemoteAddr("127.0.0.1");
                    return request;
                });
    }

    private String body(String alias, String name, String owner, String key, String requestId) throws Exception {
        return json.writeValueAsString(new ExternalStorageRegistrationController.MaterializeRequest(alias, name, owner, key, requestId));
    }

    // 【補足】セッション・ターン・ランタイム紐付けが 1 件も作られていない（＝実行が始まっていない）ことの確認。
    private void assertNoExecution() {
        for (String table : List.of("ma_session", "ma_turn", "ma_runtime_binding")) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table, Integer.class)).isZero();
        }
    }

    private static void conflict(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
