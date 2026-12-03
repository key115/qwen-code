package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiReservationStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: WorkspaceCsiSessionMain（オペレーターが CSI 専用の「プライベート」セッションを作成する
// 保守コマンド。create() で DB にセッションを作り、そのセッションを特定のランタイム要求キー（runtime_request_key）に
// 固定（pin）する）と、作られたプライベートセッションが通常の API 経由の変更から守られていることを確認するテスト。
// 【補足】主な検証観点:
// - 作成は冪等（同じ冪等キーなら同じ結果を返し、DB を変えない）で、並行実行しても 1 件だけ作られる。
// - 作成時点ではワーカー・ターン・ランタイム binding などを一切作らず、物理ストレージの所有者も変えない。
// - ワークスペースの設定・権限・ストレージ登録が想定と違えば、何も残さずに拒否する（部分的な作成をしない）。
// - 作成済みのプライベートセッションに対する従来の変更系メソッド（ターン追加など）はすべて
//   csi_managed_mutation_unavailable（409）で拒否され、どのテーブルも変わらない。
// DB は H2（MySQL 互換）に Flyway でスキーマを作成。
class WorkspaceCsiSessionMainTest {
    // 【補足】本番と同じ厳格な JSON 設定（キー重複・未知プロパティ・末尾トークンを拒否）。
    private final ObjectMapper json = JsonMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
    private DriverManagerDataSource source;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private WorkspaceCsiRegistration registration;
    private ManagedAgentProperties properties;
    @TempDir Path temporary;

    // 【補足】CSI ストレージを登録し、ワークスペース（世代 3、CSI 退役用の設定・ポリシー参照）と
    // actor の OPERATOR 権限を用意する。エージェントのリビジョンは reviewed-agent/1 に固定。
    @BeforeEach
    void setUp() {
        source = new DriverManagerDataSource("jdbc:h2:mem:csi-create-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        properties = new ManagedAgentProperties();
        properties.setAgentRevision("reviewed-agent/1");
        registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "ns", "pvc", "pvc-uid",
                "pv", "pv-uid", "disk.csi.example.com", "volume", "backend", "disk-serial", "/workspace", 7);
        new WorkspaceCsiReservationStore(jdbc, manager, json).register(registration);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES"
                + " ('tenant', 'workspace', 3, 'storage', 'CSI', ?, ?, 'ACTIVE')",
                CsiFilesRetirementProfile.CONFIG_REF, CsiFilesRetirementProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant', 'workspace', ?, 'OPERATOR')", ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
    }

    // 【補足】検証内容:
    // 1. 初回作成で、出力公開用のテナントガード行が作られ、セッション ID は UUID、セッション行には CSI 用ツールプロファイル・
    //    ランタイム要求キー・ワークスペース世代・ストレージ ID・設定参照・作成者/所有者が記録される。
    // 2. 保存された情報から元の CSI ランタイム要求を復元でき、分離キー＝セッション ID、作業ディレクトリ＝/workspace になる。
    // 3. その後エージェントのリビジョンやワークスペースの設定を変えても、同じ冪等キーの再実行は replayed=true で同じ結果を返し、
    //    セッション行もテナントガードも物理所有者も変わらない（作成時の値に固定されている）。
    // 4. ターン・binding・ランタイムセッション・ツール実行・セッションヘッドは作られず、受領記録・イベントストリーム・
    //    session.created イベントがそれぞれ 1 件だけ作られる。
    @Test
    void createsAnOriginalPinBeforeAnyWorkerOrTurnAndReplaysWithoutChangingIt() {
        assertThat(count("ma_tenant_guard")).isZero();
        var physicalBefore = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner");
        var first = create(request("create"));
        var retention = jdbc.queryForMap(
                        "SELECT " + ManagedSchemaProjection.TENANT_GUARD.columns() + " FROM ma_tenant_guard WHERE guard_domain = 'output_publication'");
        assertThat(retention.get("tenant_id")).isEqualTo("tenant");
        assertThat(retention.get("tenant_key")).isEqualTo(
                        com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("tenant"));
        assertThat(first.replayed()).isFalse();
        assertThat(UUID.fromString(first.sessionId()).toString()).isEqualTo(first.sessionId());
        var row = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session");
        assertThat(row.get("tool_profile")).isEqualTo(CsiFilesRetirementProfile.ACTIVITY_PROFILE);
        assertThat(row.get("runtime_request_key")).isEqualTo(first.runtimeRequestKey());
        assertThat(row.get("workspace_generation")).isEqualTo(3L);
        assertThat(row.get("workspace_storage_id")).isEqualTo("storage");
        assertThat(row.get("context_config_ref")).isEqualTo(com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.descriptorRef(
                CsiFilesRetirementProfile.CONFIG_REF, CsiFilesRetirementProfile.POLICY_REF));
        assertThat(row.get("creator_actor_key")).isEqualTo(ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
        assertThat(row.get("owner_actor_key")).isEqualTo(row.get("creator_actor_key"));
        var sessions = store();
        var original = new TransactionTemplate(manager).execute(status -> com.alibaba.qwen.code.managedagent.persistence.PersistenceTestAccess.requireCsiRequest(sessions, registration,
                first.sessionId()));
        assertThat(original.getIsolationKey()).isEqualTo(first.sessionId());
        assertThat(original.requestKey()).isEqualTo(first.runtimeRequestKey());
        assertThat(original.getScope().getCanonicalCwd()).isEqualTo("/workspace");
        properties.setAgentRevision("later-agent/2");
        jdbc.update(
                "UPDATE ma_workspace SET workspace_generation = 4, storage_id = 'changed',"
                        + " config_ref = 'changed', policy_ref = 'changed'");
        var replay = create(request("create"));
        assertThat(jdbc.queryForMap(
                                "SELECT " + ManagedSchemaProjection.TENANT_GUARD.columns() + " FROM ma_tenant_guard WHERE guard_domain = 'output_publication'")).isEqualTo(retention);
        assertThat(replay).isEqualTo(new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Created(first.sessionId(), first.runtimeRequestKey(), true));
        assertThat(json.<com.fasterxml.jackson.databind.JsonNode>valueToTree(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session"))).isEqualTo(json.<com.fasterxml.jackson.databind.JsonNode>valueToTree(row));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns() + " FROM ma_storage_owner")).isEqualTo(physicalBefore);
        assertEmpty(
                "ma_turn",
                "ma_runtime_binding",
                "ma_runtime_session",
                "ma_tool_execution",
                "ma_session_head");
        assertThat(count("ma_request_receipt")).isEqualTo(1);
        assertThat(count("ma_event_stream")).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT event_type FROM ma_public_event", String.class)).isEqualTo("session.created");
    }

    // 【補足】検証内容: プライベート CSI セッションを親にして子セッションを作成（insert / replay）しようとすると
    // child_parent_unavailable で拒否され、セッション・受領記録・イベント・ターンのいずれも変化しないこと。
    // pin されていない子セッション経由で CSI ストレージに触れられてしまう抜け道を塞ぐため。
    @Test
    void privateCsiParentCannotCreateAnUnpinnedChildSession() {
        var original = create(request("parent"));
        var before = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session");
        var commands = jdbc.queryForList(
                        "SELECT " + ManagedSchemaProjection.REQUEST_RECEIPT.columns() + " FROM ma_request_receipt WHERE namespace = 'SESSION_CREATE_ACTOR'");
        var events = jdbc.queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event");
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> store()
                .insertChildSessionCommand("tenant", original.sessionId(), "child", "digest", "child",
                        List.of(), null, new StoreModels.SessionLineage(original.sessionId(),
                                original.sessionId(), "child-run", 1))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("child_parent_unavailable"));
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> store()
                .replayChildSessionCommand("tenant", original.sessionId(), "child", "digest")))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("child_parent_unavailable"));
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session"))
                .usingRecursiveComparison().isEqualTo(before);
        assertThat(jdbc.queryForList(
                                "SELECT " + ManagedSchemaProjection.REQUEST_RECEIPT.columns() + " FROM ma_request_receipt WHERE namespace = 'SESSION_CREATE_ACTOR'"))
                .usingRecursiveComparison().isEqualTo(commands);
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event"))
                .usingRecursiveComparison().isEqualTo(events);
        assertEmpty("ma_turn");
    }

    // 【補足】検証内容: サービス層（ManagedAgentService.createChildSession）でも、プライベート親は
    // ハーネスへの問い合わせ（isWorkspaceFilesAvailable）や子セッションの挿入より前に拒否されること。
    // ストアとハーネスはモックで、呼ばれていないことを verify(never()) で確認する。
    @Test
    void privateCsiParentIsRefusedBeforePublicChildAdmissionOrHarnessLookup() {
        var original = create(request("parent"));
        var childStore = mock(AgentStateStore.class);
        var harness = mock(HarnessConnector.class);
        when(childStore.requireSession("tenant", original.sessionId()))
                .thenReturn(store().requireSession("tenant", original.sessionId()));
        when(harness.isWorkspaceFilesAvailable()).thenReturn(true);
        when(childStore.insertChildSessionCommand(anyString(),
                anyString(), anyString(),
                anyString(), anyString(),
                anyList(), anyString(),
                any()))
                .thenReturn(new StoreModels.Admission("child", null, false, false));
        var service = new ManagedAgentService(childStore,
                new RequestDigests(),
                mock(HarnessCoordinator.class),
                harness, new JdbcManagedWorkspaceRegistry(jdbc), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThatThrownBy(() -> service.createChildSession("tenant", original.sessionId(), "child-run",
                "audit", "inspect"))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                        .isEqualTo("child_parent_unavailable"));
        verify(harness, never()).isWorkspaceFilesAvailable();
        verify(childStore, never())
                .insertChildSessionCommand(anyString(), anyString(),
                        anyString(), anyString(),
                        anyString(), anyList(),
                        anyString(), any());
    }

    // 【補足】検証内容: 同じ冪等キーで 2 スレッドが同時に作成しても、同じセッション ID・ランタイム要求キーを受け取り、
    // 片方だけが新規（replayed=false）、もう片方は再実行扱いになること。セッション・受領記録・イベントは 1 件ずつ。
    @Test
    void concurrentCreatorsCommitOneOriginalSession() throws Exception {
        var gate = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            var one = executor.submit(() -> {
                gate.await();
                return create(request("race"));
            });
            var two = executor.submit(() -> {
                gate.await();
                return create(request("race"));
            });
            var first = one.get(10, TimeUnit.SECONDS);
            var second = two.get(10, TimeUnit.SECONDS);
            assertThat(first.sessionId()).isEqualTo(second.sessionId());
            assertThat(first.runtimeRequestKey()).isEqualTo(second.runtimeRequestKey());
            assertThat(first.replayed()).isNotEqualTo(second.replayed());
        }
        assertThat(count("ma_session")).isEqualTo(1);
        assertThat(count("ma_request_receipt")).isEqualTo(1);
        assertThat(count("ma_public_event")).isEqualTo(1);
    }

    // 【補足】検証内容: 冪等キーが違えば別のセッションになり、ランタイム要求キー（＝ランタイムの権限範囲）も別になること。
    @Test
    void differentIdempotencyKeysProduceDifferentSessionAuthority() {
        assertThat(create(request("first")).runtimeRequestKey()).isNotEqualTo(create(request("second")).runtimeRequestKey());
        assertThat(count("ma_session")).isEqualTo(2);
    }

    // 【補足】検証内容: ストレージ ID・設定参照・ポリシー参照・状態・権限ロール・アクター・ストレージ登録リビジョンの
    // いずれかが想定と違えば作成を拒否し、セッション・受領記録・イベントを一切残さないこと（毎回元に戻して次のケースを試す）。
    // X'6f74686572' は "other" の 16 進表記。最後に、未対応のリビジョン指定（unsupported）も unsupported_feature で拒否されることを確認する。
    @Test
    void refusesRegistrationStoragePolicyPermissionAndRevisionChangesWithoutPartialCreate() {
        String[] changes = {
            "UPDATE ma_workspace SET storage_id = 'other'",
            "UPDATE ma_workspace SET config_ref = 'legacy'",
            "UPDATE ma_workspace SET policy_ref = 'other'",
            "UPDATE ma_workspace SET state = 'DRAINING'",
            "UPDATE ma_workspace_access SET role = 'READER'",
            "UPDATE ma_workspace_access SET actor_id = X'6f74686572'",
            "UPDATE ma_storage SET registration_revision = 8"
        };
        for (String change : changes) {
            jdbc.update(change);
            if (change.contains("ma_storage")) {
                assertThatThrownBy(() -> create(request("rejected"))).isInstanceOf(RuntimeBrokerException.class)
                        .hasMessage("Workspace CSI admission is unavailable.");
            } else {
                assertThatThrownBy(() -> create(request("rejected"))).isInstanceOf(ManagedAgentException.class)
                        .satisfies(error -> assertThat(((ManagedAgentException) error).getCode())
                                .isIn("workspace_unavailable", "workspace_not_found", "workspace_forbidden"));
            }
            assertEmpty(
                    "ma_session",
                    "ma_request_receipt",
                    "ma_public_event",
                    "ma_event_stream",
                    "ma_request_receipt");
            jdbc.update(
                    "UPDATE ma_workspace SET storage_id = 'storage', config_ref = ?, policy_ref ="
                            + " ?, state = 'ACTIVE'", CsiFilesRetirementProfile.CONFIG_REF, CsiFilesRetirementProfile.POLICY_REF);
            jdbc.update(
                    "UPDATE ma_workspace_access SET role = 'OPERATOR', actor_id = ?",
                    ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
            jdbc.update("UPDATE ma_storage SET registration_revision = 7");
        }
        var wrongRevision = new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request(registration, "actor", "rejected", "unsupported", null,
                new WorkspaceSelection("workspace", "."));
        assertThatThrownBy(() -> create(wrongRevision)).isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode()).isEqualTo("unsupported_feature"));
        assertEmpty("ma_session", "ma_request_receipt");
    }

    // 【補足】検証内容: 同じ冪等キーで内容の違う要求は idempotency_conflict で拒否されること。
    // また保存済みのランタイム要求キー（pin）が改ざんされていれば、再実行は workspace_unavailable で拒否されること。
    @Test
    void refusesChangedRequestAndCorruptedPinOnReplay() {
        var first = create(request("replay"));
        var before = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session");
        var changed = new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request(registration, "actor", "replay", null, "different",
                new WorkspaceSelection("workspace", "."));
        assertThatThrownBy(() -> create(changed)).isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode()).isEqualTo("idempotency_conflict"));
        assertThat(json.<com.fasterxml.jackson.databind.JsonNode>valueToTree(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session"))).isEqualTo(json.<com.fasterxml.jackson.databind.JsonNode>valueToTree(before));
        jdbc.update("UPDATE ma_session SET runtime_request_key = ?", "a".repeat(64));
        assertThatThrownBy(() -> create(request("replay"))).isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode()).isEqualTo("workspace_unavailable"));
        assertThat(count("ma_session")).isEqualTo(1);
        assertThat(count("ma_public_event")).isEqualTo(1);
        assertThat(first.sessionId()).isEqualTo(jdbc.queryForObject("SELECT session_id FROM ma_session", String.class));
    }

    // 【補足】検証内容: セッション挿入が DB 制約違反で失敗した場合、受領記録・イベントなど作成コマンド全体がロールバックされること。
    // CHECK 制約をテスト中に追加して、title が reject の行の挿入を失敗させている。
    @Test
    void failedInsertRollsBackTheCompleteCreationCommand() {
        jdbc.execute(
                "ALTER TABLE ma_session ADD CONSTRAINT refuse_test_create CHECK (title <>"
                        + " 'reject')");
        var refused = new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request(registration, "actor", "reject", null, "reject",
                new WorkspaceSelection("workspace", "."));
        assertThatThrownBy(() -> create(refused)).isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);
        assertEmpty(
                "ma_session",
                "ma_request_receipt",
                "ma_request_receipt",
                "ma_public_event",
                "ma_event_stream");
    }

    // 【補足】検証内容: 同じ冪等キーで既に通常の（pin なしの）作成コマンドが存在すれば idempotency_conflict で拒否されること。
    // また呼び出し側のトランザクション内では実行できず、新しいトランザクションを要求すること。
    @Test
    void cannotJoinAnUnboundCommandOrCallerTransaction() {
        new TransactionTemplate(manager).executeWithoutResult(status -> store().insertSessionCommand("tenant", "actor",
                "CREATE_SESSION", "unbound", "sha256:" + "a".repeat(64), "qwen-code", null, null, List.of(), null));
        assertThatThrownBy(() -> create(request("unbound"))).isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> assertThat(((ManagedAgentException) error).getCode()).isEqualTo("idempotency_conflict"));
        assertThat(count("ma_session")).isEqualTo(1);
        new TransactionTemplate(manager).executeWithoutResult(status -> assertThatThrownBy(() -> create(request("new")))
                .isInstanceOf(IllegalStateException.class).hasMessage("Private CSI CREATE requires a fresh transaction"));
    }

    // 【補足】検証内容: CSI 用ワークスペースで通常の公開セッション作成を行うと 409 workspace_unavailable で拒否され、
    // どのテーブルにも行が増えず、ストレージ所有者も変わらないこと（CSI ストレージを通常セッションに流用させない）。
    @Test
    void ordinaryWorkspaceCreationCannotBorrowUnselectedCsiStorage() {
        var owner = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns()
                + " FROM ma_storage_owner");
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> store()
                .insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("actor")
                        .idempotencyKey("old")
                        .requestDigest("sha256:" + "b".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                    assertThat(error.getStatusCode()).isEqualTo(409);
                    assertThat(error.getCode()).isEqualTo("workspace_unavailable");
                });
        assertEmpty("ma_session", "ma_request_receipt", "ma_public_event", "ma_event_stream",
                "ma_turn", "ma_runtime_binding", "ma_runtime_session", "ma_tool_execution", "ma_session_head");
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns()
                + " FROM ma_storage_owner")).isEqualTo(owner);
    }

    // 【補足】検証内容: CSI ではない通常のワークスペースでは、従来どおり hosted-workspace-files/1 プロファイルで、
    // ランタイム要求キーなし（pin なし）のセッションが作成されること（既存動作への影響がないことの確認）。
    @Test
    void ordinaryLocalCreationKeepsTheExistingProfileWithoutARequestPin() {
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES ('tenant', 'local-workspace', 1,"
                + " 'local-storage', 'Local', ?, ?, 'ACTIVE')", WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'local-workspace', ?, 'OPERATOR')",
                ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
        var legacy = new TransactionTemplate(manager).execute(status -> store().insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("actor")
                .idempotencyKey("old")
                .requestDigest("sha256:" + "b".repeat(64))
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("local-workspace", "."))
                .build()));
        assertThat(legacy).isNotNull();
        assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session", String.class))
                .isEqualTo("hosted-workspace-files/1");
        assertThat(jdbc.queryForObject("SELECT runtime_request_key FROM ma_session", String.class)).isNull();
    }

    // 【補足】検証内容: 別 DataSource のトランザクションマネージャーを渡すと拒否され、何も作られないこと。
    @Test
    void cannotBorrowAnotherDatasourceTransaction() {
        var other = new DriverManagerDataSource("jdbc:h2:mem:csi-other-" + UUID.randomUUID(), "sa", "");
        assertThatThrownBy(() -> WorkspaceCsiSessionMain.create(jdbc, new DataSourceTransactionManager(other),
                json, properties, request("other-transaction"))).isInstanceOf(IllegalStateException.class)
                .hasMessage("Private CSI CREATE requires its original transaction connection");
        assertEmpty("ma_session", "ma_request_receipt", "ma_public_event");
    }

    // 【補足】検証内容: 作業ディレクトリにサブディレクトリ（subdir）を指定した要求ファイルは、読み込みの段階で拒否されること。
    @Test
    void refusesSubdirectoriesBeforeCreation() throws Exception {
        String encoded = json.writeValueAsString(request("subdirectory"));
        Path path = temporary.resolve("subdirectory.json");
        Files.writeString(path, encoded.replace("\"cwdRelative\":\".\"", "\"cwdRelative\":\"subdir\""));
        assertThatThrownBy(() -> WorkspaceCsiSessionMain.readRequest(path, json))
                .isInstanceOf(IllegalArgumentException.class).hasMessage("CSI Session request could not be read");
        assertEmpty(
                "ma_session",
                "ma_request_receipt",
                "ma_public_event",
                "ma_event_stream",
                "ma_request_receipt");
    }

    // 【補足】検証内容: 要求ファイルの読み込みは、正しい内容なら元の Request と一致し、余分なフィールド・キー重複・
    // 末尾の余分な JSON・null・32 KiB 超のいずれも固定メッセージで拒否すること。
    @Test
    void strictInputReaderRejectsAddedFieldsDuplicateKeysTrailingTokensAndSizeOverflow() throws Exception {
        String encoded = json.writeValueAsString(request("reader"));
        Path path = temporary.resolve("reviewed.json");
        Files.writeString(path, encoded);
        assertThat(WorkspaceCsiSessionMain.readRequest(path, json)).isEqualTo(request("reader"));
        for (String invalid : new String[] {encoded.substring(0, encoded.length() - 1) + ",\"input\":[]}",
                "{\"actorId\":\"other\"," + encoded.substring(1), encoded + " {}", "null", " ".repeat(32 * 1024 + 1)}) {
            Files.writeString(path, invalid);
            assertThatThrownBy(() -> WorkspaceCsiSessionMain.readRequest(path, json))
                    .isInstanceOf(IllegalArgumentException.class).hasMessage("CSI Session request could not be read");
        }
        assertEmpty("ma_session");
    }

    // 【補足】検証内容: プライベートセッションに従来形式の操作を 1 件残した状態で、ManagedAgentStore の変更系メソッドを
    // 1 つずつ呼び、すべて csi_managed_mutation_unavailable（409）で拒否され、全テーブルの内容が変わらないこと。
    // @TestFactory は JUnit 5 の動的テスト機能で、メソッドごとに独立したテストケースとして結果が表示される。
    @TestFactory
    Stream<DynamicTest> refusesEveryLegacyMutationWithoutChangingAnyPersistedTable() {
        var original = create(request("legacy-boundary"));
        // 【補足】ManagedAgentStore の変更系メソッド名の一覧。下の assert で「この一覧が実際に存在するメソッドと一致する」ことを
        // 確認しているので、メソッドが追加・改名されたらこのテストが失敗して一覧の見直しを促す。
        // その後、各メソッドを DynamicTest（実行時に生成されるテストケース）としてリフレクションで呼び、拒否されることを確認する。
        // A leftover legacy operation is an unsupported fact, not CSI retirement authority.
        // 残っている従来形式の操作はサポート対象外の状態を
        // 示すだけで、CSI の廃止を許可する根拠にはならない。
        insertLegacyOperation(original.sessionId());
        var before = allTables();
        var names = List.of("insertTurnCommand", "insertCancelCommand", "beginSessionMutation",
                "completeSessionMutation", "abandonSessionMutation", "beginOperation", "beginWorkspaceClose",
                "beginWorkspaceLifecycle", "unarchiveWorkspaceSession",
                "completeCwdChangeOperation", "failCwdChangeOperation", "claimOperation", "completeOperation",
                "renewLifecycleOperation", "blockLifecycleOperation", "retryOperation", "advanceReplayFloor",
                "materializeNextBatch", "claimTurn", "renewTurn", "releaseTurnLease", "scheduleTurnRetry",
                "bindHarness", "bindRecoveredHarness", "markSubmissionAttempted", "withdrawSubmissionAttempted",
                "recordAdmission", "recordRecoveryAdmission", "retractContinuationOutput", "retractHarnessTurnOutput",
                "recordHarnessEvents", "cancelBeforeAdmission", "failTurn", "appendPublicEventIfAbsent",
                "appendLiveSessionEventIfAbsent", "beginTaskCancelOperation", "deferMaterializationTarget",
                "settleRenameSync");
        assertThat(Arrays.stream(ManagedAgentStore.class.getMethods()).map(Method::getName).distinct()
                .filter(names::contains).sorted().toList())
                .containsExactlyElementsOf(names.stream().sorted().toList());
        return Arrays.stream(ManagedAgentStore.class.getMethods()).filter(method -> names.contains(method.getName()))
                .map(method -> DynamicTest.dynamicTest(method.toString(), () -> {
                    assertPrivateRefusal(() -> new TransactionTemplate(manager).executeWithoutResult(status ->
                            invokeMutation(method, original.sessionId())));
                    assertThat(allTables()).as(method.toString())
                                                    .isEqualTo(before);
                }));
    }

    // 【補足】検証内容: 汎用のツール公開保持ストアは、プライベートセッションに対して読み取りリースの確保も
    // オブジェクトストレージへの書き込みも行えないこと（putIfAbsent が呼ばれない、テーブルも不変）。
    @Test
    void genericPublicationCannotAllocatePrivateReadLeasesOrPhysicalPuts() {
        var original = create(request("publication-boundary"));
        var retention = new ToolPublicationRetentionStore(jdbc, manager);
        var key = json.createObjectNode().put("tenantId", "tenant").put("sessionId", original.sessionId());
        var objects = mock(ToolPublicationObjectStore.class);
        var before = allTables();
        assertPrivateRefusal(() -> retention.read(key));
        assertPrivateRefusal(() -> retention.put(key, "scope", "publication", "object", new byte[] {1}, objects));
        verify(objects, never()).putIfAbsent(anyString(), any());
        assertThat(allTables()).isEqualTo(before);
    }

    // 【補足】検証内容: 通常のエージェント指示（instructions）の公開処理は、プライベートセッションのリソースに書き込めないこと。
    @Test
    void ordinaryAgentInstructionPublisherCannotWritePrivateResources() {
        var original = create(request("agent-instructions"));
        var before = allTables();
        assertPrivateRefusal(() -> new TransactionTemplate(manager).executeWithoutResult(status ->
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).publishAgentInstructions("tenant", "workspace", original.sessionId(), "instructions")));
        assertThat(allTables()).isEqualTo(before);
    }

    // 【補足】検証内容: セッションのツールプロファイルが後から通常用に書き換えられても、is_csi_guard（CSI ガードフラグ）と pin は残っており、
    // 公開イベントの追加や子セッション作成は引き続き拒否されること。プロファイル列だけで判断しない設計の確認。
    @Test
    void retainedRequestPinStillRefusesAfterAConflictingProfileChange() {
        var original = create(request("retained-pin"));
        jdbc.update("UPDATE ma_session SET tool_profile = 'hosted-workspace-files/1'");
        assertThat(jdbc.queryForObject("SELECT is_csi_guard FROM ma_session", Boolean.class)).isTrue();
        var before = allTables();
        assertPrivateRefusal(() -> new TransactionTemplate(manager).executeWithoutResult(status ->
                store().appendPublicEventIfAbsent("tenant", original.sessionId(), null, "session.environment",
                        Map.of(), false, "late-warmup")));
        assertPrivateRefusal(() -> new TransactionTemplate(manager).executeWithoutResult(status -> store()
                .insertChildSessionCommand("tenant", original.sessionId(), "child", "digest", "child",
                        List.of(), null, new StoreModels.SessionLineage(original.sessionId(),
                                original.sessionId(), "child-run", 1))));
        assertThat(allTables()).isEqualTo(before);
    }

    // 【補足】検証内容: プロファイルを workspace-files/1 に書き換えても、セッションストアの書き込み権の直接取得（acquireWriter）は
    // 409 csi_original_binding_unavailable で拒否され、テーブルも変わらないこと。
    @Test
    void retainedPinRefusesDirectWriterAllocationAfterAnOrdinaryProfileChange() {
        var original = create(request("direct-retained-pin"));
        jdbc.update("UPDATE ma_session SET tool_profile = 'workspace-files/1'");
        var before = allTables();
        assertThatThrownBy(() -> com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc).acquireWriter("tenant", original.sessionId(),
                "a".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace", "writer", 60000L)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, refusal -> {
                    assertThat(refusal.getStatusCode()).isEqualTo(409);
                    assertThat(refusal.getCode()).isEqualTo("csi_original_binding_unavailable");
                });
        assertThat(allTables()).isEqualTo(before);
    }

    // 【補足】検証内容: 処理待ちのプライベートセッション（従来操作やイベント、ターン）が溜まっていても、
    // 通常セッションの投影（materialize）・リプレイ下限の前進・ターンの dispatch・操作の配信が、プライベート分に邪魔されず
    // （飢餓状態: starvation にならず）通常セッションを対象に進むこと。各検索は件数上限 1 で呼び、通常セッションが先頭に来ることを確認する。
    @Test
    void privateBacklogDoesNotStarveOrdinaryProjectionDispatchOrOperationWork() {
        for (int index = 0; index < 3; index++) {
            var original = create(request("backlog-" + index));
            insertLegacyOperation(original.sessionId());
            jdbc.update(
                    "UPDATE ma_event_stream SET covered_sequence = 1"
                        + " WHERE tenant_id = X'74656e616e74' AND session_id ="
                        + " ?",
                    original.sessionId());
        }
        var tx = new TransactionTemplate(manager);
        var ordinary = tx.execute(status -> store().insertSessionCommand("tenant", "actor", "CREATE_SESSION",
                "ordinary-turn", "digest", "qwen-code", null, null,
                List.of(Map.of("type", "text", "text", "hello")), "payload"));
        var idle = tx.execute(status -> store().insertSessionCommand("tenant", "actor", "CREATE_SESSION",
                "ordinary-operation", "other-digest", "qwen-code", null, null, List.of(), null));
        var operation = tx.execute(status -> store().beginOperation("tenant", idle.sessionId(),
                StoreModels.OperationKind.CLOSE, "", "close", "close-digest"));
        assertThat(store().findMaterializationTargets(1)).extracting(StoreModels.MaterializationTarget::sessionId)
                .containsExactly(ordinary.sessionId());
        assertThat(tx.execute(status -> store().materializeNextBatch("tenant", ordinary.sessionId(), 100)).advanced())
                .isTrue();
        assertThat(store().findReplayFloorTargets(1)).extracting(StoreModels.ReplayFloorTarget::sessionId)
                .containsExactly(ordinary.sessionId());
        assertThat(tx.execute(status -> store().advanceReplayFloor("tenant", ordinary.sessionId(), 100)).floorSequence())
                .isGreaterThan(0);
        var ordinaryTurn = jdbc.queryForMap(
                        "SELECT " + ManagedSchemaProjection.TURN.columns() + " FROM ma_turn WHERE session_id = ?", ordinary.sessionId());
        var privateTurn = new java.util.LinkedHashMap<>(ordinaryTurn);
        privateTurn.put("session_id", jdbc.queryForObject(
                        "SELECT session_id FROM ma_session"
                                + " WHERE is_csi_guard = TRUE ORDER BY session_id LIMIT 1", String.class));
        privateTurn.put("turn_id", "private-legacy-turn");
        privateTurn.put("prompt_id", UUID.randomUUID().toString());
        privateTurn.put("gmt_modified", 0L);
        jdbc.update(
                "INSERT INTO ma_turn ("
                        + String.join(",", privateTurn.keySet()) + ") VALUES ("
                + String.join(",", java.util.Collections.nCopies(privateTurn.size(), "?")) + ")",
                privateTurn.values().toArray());
        assertThat(store().findDispatchable(System.currentTimeMillis(), 1))
                .extracting(StoreModels.DispatchTarget::sessionId).containsExactly(ordinary.sessionId());
        assertThat(store().findDeliverableOperations(0, 1)).extracting(StoreModels.OperationTarget::sessionId)
                .containsExactly(idle.sessionId());
        var claimedOperation = tx.execute(status -> store().claimOperation("tenant", idle.sessionId(),
                operation.operation().operationId(), "owner", Duration.ofMinutes(1)));
        assertThat(claimedOperation).isPresent();
        var claimedTurn = tx.execute(status -> store().claimTurn("tenant", ordinary.sessionId(), ordinary.turnId(),
                "owner", Duration.ofMinutes(1)));
        assertThat(claimedTurn).isPresent();
        var renewedTurn = tx.execute(status -> store().renewTurn("tenant", ordinary.sessionId(), ordinary.turnId(),
                "owner", Duration.ofMinutes(1)));
        assertThat(renewedTurn).isTrue();
        tx.executeWithoutResult(status -> store().scheduleTurnRetry("tenant", ordinary.sessionId(),
                ordinary.turnId(), "owner", 0, false));
        assertThat(store().findTurn("tenant", ordinary.sessionId(), ordinary.turnId()).orElseThrow().dispatchOwner())
                .isNull();
        var reclaimedTurn = tx.execute(status -> store().claimTurn("tenant", ordinary.sessionId(), ordinary.turnId(),
                "owner", Duration.ofMinutes(1)));
        assertThat(reclaimedTurn).isPresent();
        tx.executeWithoutResult(status -> store().releaseTurnLease("tenant", ordinary.sessionId(),
                ordinary.turnId(), "owner"));
        assertThat(store().findTurn("tenant", ordinary.sessionId(), ordinary.turnId()).orElseThrow().dispatchOwner())
                .isNull();
    }

    // 【補足】リフレクションで ManagedAgentStore のメソッドを呼ぶ。引数は型ごとのダミー値で埋め、第 1 引数をテナント、
    // メソッドごとに決まった位置（多くは 2 番目）にセッション ID を入れる。リフレクションの例外はほどいて元の例外を投げる。
    private void invokeMutation(Method method, String sessionId) {
        Object[] arguments = Arrays.stream(method.getParameterTypes()).map(type -> {
            if (type == String.class) {
                return (Object) "unused";
            }
            if (type == long.class || type == Long.class) {
                return 1L;
            }
            if (type == int.class) {
                return 1;
            }
            if (type == boolean.class) {
                return true;
            }
            if (type == Duration.class) {
                return Duration.ofMinutes(1);
            }
            if (type.isEnum()) {
                return type.getEnumConstants()[0];
            }
            if (type == List.class) {
                return List.of();
            }
            if (type == Map.class) {
                return Map.of();
            }
            throw new IllegalStateException("Unsupported mutation parameter " + type);
        }).toArray();
        if (method.getParameterTypes()[0] == String.class) {
            arguments[0] = "tenant";
        }
        int sessionIndex = switch (method.getName()) {
            case "insertTurnCommand", "insertCancelCommand", "beginSessionMutation" -> 4;
            case "completeSessionMutation", "abandonSessionMutation", "settleRenameSync" -> 3;
            default -> 1;
        };
        if (method.getParameterTypes()[0] == String.class) {
            arguments[sessionIndex] = sessionId;
        }
        try {
            method.invoke(store(), arguments);
        } catch (InvocationTargetException error) {
            if (error.getCause() instanceof RuntimeException runtime) {
                throw runtime;
            }
            throw new IllegalStateException(error.getCause());
        } catch (ReflectiveOperationException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】従来形式の CLOSE 操作（PENDING）を ma_operation に直接挿入し、「残っている古い操作」を再現する。
    private void insertLegacyOperation(String session) {
        String id = count("ma_operation") == 0 ? "unused" : UUID.randomUUID().toString();
        String scope = ManagedSessionStore.sessionScopeKey("tenant", session);
        String target =
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(session);
        jdbc.update(
                "INSERT INTO ma_operation (operation_key, scope_key, session_scope_key, target_kind, target_key, request_json, phase, tenant_id, session_id, operation_id, operation_kind, actor_digest, idempotency_key, request_digest, state, admission_stage, delivery_state, session_status_before, available_at, gmt_create, gmt_modified) VALUES (?, ?, ?, 'SESSION', ?, '{}', 'ADMITTED', 'tenant', ?, ?, 'CLOSE', '', 'unused', 'digest', 'PENDING', 'JAVA_DURABLE', 'PENDING', 'ACTIVE', 0, 0, 0)",
                com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key(
                        "CLOSE", scope, target, id),
                scope,
                scope,
                target,
                session,
                id);
    }

    // 【補足】全テーブル（47 個）の全行を JSON に変換し、行を文字列順にソートした Map を返す。
    // 変更前後でこれを比較し、「どこにも何も書かれていない」ことを確認するためのスナップショット。CLOB は文字列に変換する。
    private Map<String, JsonNode> allTables() {
        var result = new TreeMap<String, JsonNode>();
        for (String table : jdbc.queryForList(
                        "SELECT table_name FROM information_schema.tables WHERE table_schema ="
                                + " 'public' AND table_type = 'BASE TABLE' ORDER BY table_name", String.class)) {
            var rows = jdbc.queryForList("SELECT * FROM " + table).stream().map(row -> {
                row.replaceAll((column, value) -> {
                    if (value instanceof java.sql.Clob clob) {
                        try {
                            return clob.getSubString(1, Math.toIntExact(clob.length()));
                        } catch (java.sql.SQLException error) {
                            throw new IllegalStateException(error);
                        }
                    }
                    return value;
                });
                return json.<JsonNode>valueToTree(row);
            })
                    .sorted(Comparator.comparing(JsonNode::toString)).toList();
            result.put(table, json.valueToTree(rows));
        }
        assertThat(result).hasSize(47);
        return result;
    }

    // 【補足】プライベートセッションへの変更が 409 csi_managed_mutation_unavailable で拒否されることを確認する共通処理。
    private static void assertPrivateRefusal(org.assertj.core.api.ThrowableAssert.ThrowingCallable operation) {
        assertThatThrownBy(operation).isInstanceOf(ManagedAgentException.class).satisfies(error -> {
            var refusal = (ManagedAgentException) error;
            assertThat(refusal.getCode()).isEqualTo("csi_managed_mutation_unavailable");
            assertThat(refusal.getStatus()).isEqualTo(org.springframework.http.HttpStatus.CONFLICT.value());
        });
    }

    // 【補足】指定の冪等キーでプライベート CSI セッション作成要求を作る（ワークスペース直下を作業ディレクトリにする）。
    private com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request request(String idempotencyKey) {
        return new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request(registration, "actor", idempotencyKey, null, null,
                new WorkspaceSelection("workspace", "."));
    }

    // 【補足】テスト対象の WorkspaceCsiSessionMain.create() を呼ぶ短縮ヘルパー。
    private com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Created create(com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request request) {
        return WorkspaceCsiSessionMain.create(jdbc, manager, json, properties, request);
    }

    // 【補足】同じ DB を使う ManagedAgentStore を作る（イベント発行は何もしないラムダ）。
    private ManagedAgentStore store() {
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, json, Clock.systemUTC(), ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】指定テーブルがすべて空であることを確認する。
    private void assertEmpty(String... tables) {
        for (String table : tables) {
            assertThat(count(table)).as(table).isZero();
        }
    }

    // 【補足】テーブルの行数。受領記録はセッション作成分、テナントガードは出力公開用のものだけを数える。
    private int count(String table) {
        return jdbc.queryForObject("SELECT COUNT(*) FROM " + table
                        + ("ma_request_receipt".equals(table)
                                ? " WHERE namespace = 'SESSION_CREATE_ACTOR'"
                                : "ma_tenant_guard".equals(table)
                                        ? " WHERE guard_domain = 'output_publication'"
                                        : ""), Integer.class);
    }
}
