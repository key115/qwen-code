package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes.KubernetesHttpRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.map;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ResidentWorkspaceRetirementStore（常駐ワークスペース退役の状態を DB に記録・管理するストア）と
// ResidentWorkspaceRetirementService（Kubernetes への Pod 削除・finalizer 操作・回収を進めるサービス）の振る舞いを確認するテスト群。
// 【補足】退役の状態遷移（ma_operation の state）:
//   NOT_STARTED → begin() → DRAINING（新規利用停止。「フェンス（fence）」を設置）
//   → prepareReclamation()（finalizer で Pod を保護）→ deletePod()（Pod 削除要求、試行を記録）
//   → reclaim() → PLATFORM_CLEANED（コンテナ・ボリュームの後始末を確認し受領記録を保存）→ RELEASED（ストレージ解放）
// 共通方針: 少しでも不確実な状況（権限喪失・別の所有者・Pod の入れ替わり・応答喪失など）では先へ進まず拒否し、
// 状態を壊さないこと。DB は既定で H2（MySQL 互換）、ResidentWorkspaceRetirementMySqlIT で MySQL でも実行される。
class ResidentWorkspaceRetirementStoreTest {
    private ResidentRetirementFixture fixture;

    // 【補足】DB 接続を返すフック。MySQL 版のサブクラスがオーバーライドする。
    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:resident-retirement-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】各テストの前に、稼働中の常駐ワークスペース（予約済みストレージ・Running の Pod）を用意する。
    @BeforeEach
    void setUp() {
        fixture = new ResidentRetirementFixture(dataSource());
        fixture.ready();
    }

    // 【補足】検証内容: begin() で退役を開始すると、
    // - 状態は DRAINING、binding も DRAINING（drain 要求あり、操作の所有者なし）になり、ワークスペースも DRAINING になる。
    // - begin / inspect の再実行は同じ結果を返し、binding のバージョンも変わらない（冪等）。
    // - 退役操作の記録は 1 件だけで、ストレージ予約は変わらない。
    // - 以後このワークスペースで新しいセッションは作れない。
    @Test
    void beginPersistsOneFenceAndInspectReplaysItWithoutChangingStorageOrBinding() {
        var before = fixture.storage.inspect(fixture.mapping.registration());
        assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("NOT_STARTED");
        var first = fixture.store().begin(fixture.request);
        var sealed = fixture.bindings.findById(first.bindingId());
        assertThat(first.state()).isEqualTo("DRAINING");
        assertThat(first.bindingId()).isEqualTo(fixture.original.getBindingId());
        assertThat(first.runtimeGeneration()).isEqualTo(1);
        assertThat(first.attempts()).isEmpty();
        assertThat(sealed.getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
        assertThat(sealed.isDrainRequested()).isTrue();
        assertThat(sealed.getOperationOwner()).isNull();
        assertThat(fixture.store().begin(fixture.request)).isEqualTo(first);
        assertThat(fixture.store().inspect(fixture.request)).isEqualTo(first);
        assertThat(fixture.bindings.findById(first.bindingId()).getVersion()).isEqualTo(sealed.getVersion());
        assertThat(fixture.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("DRAINING");
        assertThat(fixture.jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot", String.class)).isEqualTo(first.bindingId());
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'",
                Long.class)).isEqualTo(1);
        assertThat(fixture.storage.inspect(fixture.mapping.registration())).isEqualTo(before);
        assertThatThrownBy(() -> fixture.create("after-retirement")).isInstanceOf(RuntimeException.class);
    }

    // 【補足】検証内容: begin() のトランザクション開始直前（2 回目の doBegin）に、別のブローカー "new-broker" が
    // binding の操作権（claim）を奪った場合、begin は失敗し、フェンスは設置されないこと。
    // binding は READY のまま新しい所有者の claim が保たれ、ワークスペース・操作記録・予約・runtime slot も変化しない。
    // 古い claim を根拠に退役を進めると、新しい所有者の作業と衝突するため。
    @Test
    void aMaintenanceClaimReplacedBeforeTheTransactionCannotInstallAFence() {
        var starts = new AtomicInteger();
        var replacement = new AtomicReference<RuntimeBindingRecord>();
        var reservation = fixture.storage.inspect(fixture.mapping.registration());
        var manager = new DataSourceTransactionManager(fixture.source) {
            @Override
            protected void doBegin(Object transaction, TransactionDefinition definition) {
                if (starts.incrementAndGet() == 2) {
                    fixture.jdbc.update("UPDATE ma_runtime_binding SET operation_lease_until = 0 WHERE binding_id = ?",
                            fixture.original.getBindingId());
                    replacement.set(fixture.bindings.claimOperation(fixture.original.getBindingId(), "new-broker", Duration.ofMinutes(1)));
                    assertThat(replacement.get()).isNotNull();
                }
                super.doBegin(transaction, definition);
            }
        };
        var store = new ResidentWorkspaceRetirementStore(fixture.jdbc, manager, fixture.bindings,
                List.of(fixture.mapping), new ObjectMapper());
        assertThatThrownBy(() -> store.begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        var current = fixture.bindings.findById(fixture.original.getBindingId());
        assertThat(current.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(current.isDrainRequested()).isFalse();
        assertThat(current.getOperationOwner()).isEqualTo("new-broker");
        assertThat(current.getOperationGeneration()).isEqualTo(replacement.get().getOperationGeneration());
        assertThat(current.getOperationLeaseUntil()).isEqualTo(replacement.get().getOperationLeaseUntil());
        assertThat(current.getVersion()).isEqualTo(replacement.get().getVersion());
        assertThat(fixture.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'",
                Long.class)).isZero();
        assertThat(fixture.storage.inspect(fixture.mapping.registration())).isEqualTo(reservation);
        assertThat(fixture.jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot", String.class))
                .isEqualTo(fixture.original.getBindingId());
    }

    // 【補足】検証内容: 別テナント・別世代・別アクターの要求、OWNER 以外（OPERATOR）の権限では begin できないこと。
    // また一度 begin した後は、別の retirementId での begin（計画の差し替え）や、別のオーナーによる inspect も拒否されること。
    @Test
    void foreignIdentityAndNonOwnerCannotBeginOrReplaceAPlan() {
        for (var request : List.of(request("foreign", "workspace", 1, "owner", fixture.request.retirementId()),
                request("tenant", "workspace", 2, "owner", fixture.request.retirementId()),
                request("tenant", "workspace", 1, "foreign", fixture.request.retirementId()))) {
            assertThatThrownBy(() -> fixture.store().begin(request)).isInstanceOf(RuntimeBrokerException.class);
        }
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = 'OPERATOR'");
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = 'OWNER'");
        var status = fixture.store().begin(fixture.request);
        assertThatThrownBy(() -> fixture.store().begin(request("tenant", "workspace", 1, "owner", UUID.randomUUID().toString())))
                .isInstanceOf(RuntimeBrokerException.class);
        fixture.jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', 'workspace', ?, 'OWNER')", ManagedWorkspaceRegistry.actorKey("tenant", "other-owner"));
        assertThatThrownBy(() -> fixture.store().inspect(request("tenant", "workspace", 1, "other-owner", fixture.request.retirementId())))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.store().inspect(fixture.request)).isEqualTo(status);
    }

    // 【補足】検証内容: ワークスペース上に終わっていない公開セッション（ACTIVE / CLOSING / DELETING）があれば
    // 退役を拒否し、フェンスも設置しない（assertOpen）。CLOSED になれば begin できる。
    @Test
    void anUnfinishedPublicSessionRefusesRetirementWithoutInstallingAFence() {
        var session = fixture.create("active").sessionId();
        for (String state : List.of("ACTIVE", "CLOSING", "DELETING")) {
            fixture.jdbc.update("UPDATE ma_session SET status = ? WHERE session_id = ?", state, session);
            assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
            assertOpen();
        }
        fixture.jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id = ?", session);
        assertThat(fixture.store().begin(fixture.request).state()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: runtime slot が別の binding を指している、またはストレージ所有者の登録リビジョンが変わっている場合、
    // 退役計画を保存せずに拒否すること（前提となる「元のランタイム・元の予約」が既に変わっているため）。
    @Test
    void changedOriginalSlotOrReservationRefusesRetirementWithoutSavingAPlan() {
        fixture.jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = 'foreign'");
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(IllegalStateException.class);
        fixture.jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = ?", fixture.original.getBindingId());
        fixture.jdbc.update("UPDATE ma_storage_owner SET csi_registration_revision = 2");
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        assertOpen();
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'",
                Long.class)).isZero();
        assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
    }

    // 【補足】検証内容: DB に保存された退役計画（request_json）が壊れている場合、inspect も deletePod も拒否し、
    // Kubernetes への DELETE を一切送らないこと。改ざん・破損したデータを根拠に破壊的操作をしないための防御。
    @Test
    void malformedSavedPlanCannotAuthorizeInspectionOrDelete() {
        fixture.store().begin(fixture.request);
        fixture.jdbc.update("UPDATE ma_operation SET request_json = '{}' WHERE operation_kind = 'WORKSPACE_RETIREMENT'");
        assertThatThrownBy(() -> fixture.store().inspect(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        var api = fixture.api();
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api)).isInstanceOf(RuntimeBrokerException.class);
        verify(api, never()).deletePod(anyString(), anyString(), any(byte[].class));
    }

    // 【補足】検証内容: セッション自体は CLOSED でも、セッションヘッド（ma_session_head）が SEALED になっていない、
    // または書き込みリース（writer_lease_until）がまだ有効なら退役を拒否すること。リースが無くなれば begin できる。
    @Test
    void aTerminalPublicSessionWithAnUnsealedOrLiveWriterStillRefusesRetirement() {
        var session = fixture.create("writer").sessionId();
        fixture.jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id = ?", session);
        fixture.jdbc.update("INSERT INTO ma_session_head (tenant_key, harness_key, tenant_id, workspace_id, session_id,"
                + " harness_session_id, head_kind, storage_version, journal_revision, committed_sequence, writer_generation,"
                + " activation_epoch, state, gmt_create, gmt_modified) VALUES (?, ?, 'tenant', 'workspace', ?, ?,"
                + " 'MANAGED_SESSION', 1, 0, 0, 1, 0, NULL, 0, 0)", ManagedSchemaKeys.key("tenant"), ManagedSchemaKeys.key(session), session, session);
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        fixture.jdbc.update("UPDATE ma_session_head SET state = 'SEALED', writer_lease_until = ?", System.currentTimeMillis() + 300_000);
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        fixture.jdbc.update("UPDATE ma_session_head SET writer_lease_until = NULL");
        assertThat(fixture.store().begin(fixture.request).state()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: 完全に削除済み（DELETED）のセッション履歴は、アイドルなワークスペースを「使用中」扱いにしないこと。
    // ただし削除済みでも writer_id が残っている、または writer_lease_until が設定されている（0 でも未来でも）場合は拒否する。
    @Test
    void aPermanentlyDeletedJournalDoesNotKeepAnIdleWorkspaceBusy() {
        var session = fixture.create("deleted-history").sessionId();
        fixture.jdbc.update("UPDATE ma_session SET status = 'CLOSED' WHERE session_id = ?", session);
        fixture.jdbc.update("INSERT INTO ma_session_head (tenant_key, harness_key, tenant_id, workspace_id, session_id,"
                + " harness_session_id, head_kind, storage_version, journal_revision, committed_sequence, writer_generation,"
                + " activation_epoch, state, recovery_status, gmt_create, gmt_modified) VALUES (?, ?, 'tenant', 'workspace', ?, ?,"
                + " 'MANAGED_SESSION', 1, 0, 0, 1, 0, 'SEALED', 'READY', 0, 0)",
                ManagedSchemaKeys.key("tenant"), ManagedSchemaKeys.key(session), session, session);
        new TransactionTemplate(fixture.manager).executeWithoutResult(status -> {
            ToolPublicationRetentionStore.lockDeletion(fixture.jdbc, "tenant", session);
            ToolPublicationRetentionStore.retire(fixture.jdbc, "tenant", session, "delete-history");
            fixture.jdbc.update("UPDATE ma_session SET status = 'DELETED' WHERE session_id = ?", session);
        });
        assertThat(fixture.jdbc.queryForObject("SELECT state FROM ma_session_head", String.class)).isEqualTo("DELETED");
        assertThat(fixture.jdbc.queryForMap("SELECT writer_id, writer_lease_until FROM ma_session_head"))
                .containsEntry("writer_id", null).containsEntry("writer_lease_until", null);
        fixture.jdbc.update("UPDATE ma_session_head SET writer_id = 'unknown-writer'");
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        fixture.jdbc.update("UPDATE ma_session_head SET writer_id = NULL");
        for (long lease : List.of(0L, System.currentTimeMillis() + 300_000)) {
            fixture.jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?", lease);
            assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        }
        fixture.jdbc.update("UPDATE ma_session_head SET writer_lease_until = NULL");
        assertThat(fixture.store().begin(fixture.request).state()).isEqualTo("DRAINING");
        assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
    }

    // 【補足】検証内容: 解放されていないランタイムセッション（ACQUIRING など）や、完了していないツール実行
    // （prepared 状態）が残っている場合は退役を拒否すること。実行中の処理を途中で壊さないため。
    @Test
    void anUnreleasedRuntimeSessionAndUnsettledExecutionRefuseRetirement() {
        var sessions = new JdbcRuntimeSessionRepository(fixture.source);
        var session = sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession("harness", "runtime", "bootstrap",
                fixture.runtimeRequest.getScope()), fixture.original.getBindingId(), 1, RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        sessions.compareAndSet(session, session.withState(RuntimeSessionRecord.State.RELEASED, Instant.now()));
        var executions = new JdbcToolExecutionRepository(fixture.source, fixture.bindings);
        executions.findOrCreate(ToolExecutionRecord.prepared("execution", "execution-key", fixture.original.getBindingId(), 1,
                "harness", "runtime", "turn", "call", "digest", Map.of("sessionId", "runtime", "promptId", "turn",
                        "callId", "call", "argsDigest", "digest")));
        assertThatThrownBy(() -> fixture.store().begin(fixture.request)).isInstanceOf(RuntimeBrokerException.class);
        assertOpen();
    }

    // 【補足】検証内容: 公開セッションの作成と退役の開始を CyclicBarrier で同時に走らせても、
    // 受け付けられるのはちょうど片方だけ（true と false が 1 つずつ）であること。
    // 退役が勝てば公開セッションは 0 件、作成が勝てばワークスペースは ACTIVE のまま 1 件。
    @Test
    @Timeout(30)
    void publicCreationAndRetirementHaveExactlyOneAdmissionWinner() throws Exception {
        var barrier = new CyclicBarrier(2);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var creating = pool.submit(() -> race(barrier, () -> fixture.create("race")));
            var retiring = pool.submit(() -> race(barrier, () -> fixture.store().begin(fixture.request)));
            assertThat(List.of(creating.get(15, TimeUnit.SECONDS), retiring.get(15, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(true, false);
        }
        long publicSessions = fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE session_kind = 'PUBLIC'", Long.class);
        String state = fixture.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class);
        assertThat(publicSessions).isEqualTo("ACTIVE".equals(state) ? 1 : 0);
        assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
    }

    // 【補足】検証内容: deletePod の応答（200 / 202 / 404 / 409 / 503）は、成功・失敗に関係なく実際の HTTP 状態と本文、
    // その SHA-256 をそのまま記録すること（試行状態は RETURNED）。送信する削除オプションは、猶予 30 秒・Background 伝播・
    // uid と resourceVersion の前提条件（preconditions）を正確に含むこと。ストレージ予約は変わらない。
    @Test
    void deleteRetainsActualRepliesAndExactNormalDeletePreconditions() throws Exception {
        fixture.store().begin(fixture.request);
        var before = fixture.storage.inspect(fixture.mapping.registration());
        var api = fixture.api();
        for (int code : List.of(200, 202, 404, 409, 503)) {
            String version = "version-" + code;
            fixture.resourceVersion(version);
            byte[] reply = ("{\"code\":" + code + "}").getBytes(StandardCharsets.UTF_8);
            when(api.deletePod(anyString(), anyString(), any(byte[].class))).thenReturn(
                    CompletableFuture.completedFuture(new KubernetesHttpRuntimeClient.DeleteResponse(code, reply, true)));
            var status = new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, version, api);
            assertThat(status.attempts().getLast().httpStatus()).isEqualTo(code);
            assertThat(status.attempts().getLast().state()).isEqualTo("RETURNED");
            var saved = fixture.attempts().stream().filter(value -> version.equals(value.get("resourceVersion"))).findFirst().orElseThrow();
            assertThat(Base64.getDecoder().decode((String) saved.get("responseBase64"))).isEqualTo(reply);
            assertThat(saved.get("responseSha256")).isEqualTo(org.apache.commons.codec.digest.DigestUtils.sha256Hex(reply));
        }
        var sent = ArgumentCaptor.forClass(byte[].class);
        verify(api, times(5)).deletePod(anyString(), anyString(), sent.capture());
        var options = new ObjectMapper().readTree(sent.getValue());
        assertThat(options.path("gracePeriodSeconds").asInt()).isEqualTo(30);
        assertThat(options.path("propagationPolicy").asText()).isEqualTo("Background");
        assertThat(options.path("preconditions").path("uid").asText())
                .isEqualTo(map(fixture.objects.get("pods").get("metadata")).get("uid"));
        assertThat(options.path("preconditions").path("resourceVersion").asText()).isEqualTo("version-503");
        assertThat(fixture.storage.inspect(fixture.mapping.registration())).isEqualTo(before);
    }

    // 【補足】検証内容: DELETE の応答が失われた（IOException）場合は試行を UNKNOWN として記録し、
    // 同じ resourceVersion での再実行では再送しないこと。resourceVersion が変われば（Pod が更新されたことを確認できれば）新しい試行として送る。
    // 応答不明のまま同じ要求を再送すると、意図しない二重削除につながる恐れがあるため。
    @Test
    void aLostReplyStaysUnknownAcrossRestartAndTheSameVersionIsNeverResent() {
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        when(api.deletePod(anyString(), anyString(), any(byte[].class))).thenReturn(CompletableFuture.failedFuture(new IOException("reply lost")));
        assertThat(new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api).attempts().getFirst().state()).isEqualTo("UNKNOWN");
        assertThat(new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api).attempts()).hasSize(1);
        verify(api, times(1)).deletePod(anyString(), anyString(), any(byte[].class));
        fixture.resourceVersion("11");
        assertThat(new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "11", api).attempts()).hasSize(2);
        verify(api, times(2)).deletePod(anyString(), anyString(), any(byte[].class));
        assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
    }

    // 【補足】検証内容: Pod 削除の試行は永続化され、ストアのインスタンスを作り直しても通算で最大 8 回まで。
    // 9 回目は拒否され、実際の DELETE 送信も 8 回で止まること（無限リトライの防止）。
    @Test
    void eightDurableAttemptsExhaustTheBudgetAcrossStoreInstances() {
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        for (int ordinal = 1; ordinal <= 8; ordinal++) {
            String version = "version-" + ordinal;
            fixture.resourceVersion(version);
            assertThat(new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, version, api).attempts()).hasSize(ordinal);
        }
        fixture.resourceVersion("version-9");
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "version-9", api)).isInstanceOf(RuntimeBrokerException.class);
        verify(api, times(8)).deletePod(anyString(), anyString(), any(byte[].class));
        assertThat(fixture.store().inspect(fixture.request).attempts()).hasSize(8);
    }

    // 【補足】検証内容: DELETE 送信中に別の所有者が操作の claim を引き継いだ（claim_generation が進んだ）場合、
    // 古い送信者は応答を書き込めず失敗し、試行は UNKNOWN のまま、新しい claim も消さないこと。
    @Test
    void aSupersededSenderCannotWriteAReplyOrClearTheNewClaim() {
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        when(api.deletePod(anyString(), anyString(), any(byte[].class))).thenAnswer(call -> {
            fixture.jdbc.update("UPDATE ma_operation SET claim_generation = claim_generation + 1, claim_owner = 'new-owner'"
                    + " WHERE operation_kind = 'WORKSPACE_RETIREMENT'");
            return CompletableFuture.completedFuture(new KubernetesHttpRuntimeClient.DeleteResponse(200, new byte[] {1, 2}, true));
        });
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.store().inspect(fixture.request).attempts().getFirst().state()).isEqualTo("UNKNOWN");
        assertThat(fixture.attempts().getFirst()).doesNotContainKey("responseBase64");
        assertThat(fixture.jdbc.queryForObject("SELECT claim_owner FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'",
                String.class)).isEqualTo("new-owner");
    }

    // 【補足】検証内容: オーナー権限が取り消された（READER になった）、Pod の uid が変わった（別の Pod に置き換わった）、
    // Pod が存在しない、のいずれの場合も DELETE を送らず、試行も記録しないこと。
    @Test
    void revokedOwnerChangedPodAndMissingPodCannotSendDelete() {
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = 'READER'");
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api)).isInstanceOf(RuntimeBrokerException.class);
        fixture.jdbc.update("UPDATE ma_workspace_access SET role = 'OWNER'");
        var pod = fixture.objects.get("pods");
        map(pod.get("metadata")).put("uid", UUID.randomUUID().toString());
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api)).isInstanceOf(RuntimeBrokerException.class);
        fixture.objects.remove("pods");
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "10", api)).isInstanceOf(RuntimeBrokerException.class);
        verify(api, never()).deletePod(anyString(), anyString(), any(byte[].class));
        assertThat(fixture.store().inspect(fixture.request).attempts()).isEmpty();
    }

    // 【補足】退役が始まっていない（フェンスが設置されていない）ことの共通確認: ワークスペース ACTIVE、binding READY・drain 要求なし・所有者なし。
    private void assertOpen() {
        assertThat(fixture.jdbc.queryForObject("SELECT state FROM ma_workspace", String.class)).isEqualTo("ACTIVE");
        var original = fixture.bindings.findById(fixture.original.getBindingId());
        assertThat(original.getState()).isEqualTo(RuntimeBindingRecord.State.READY);
        assertThat(original.isDrainRequested()).isFalse();
        assertThat(original.getOperationOwner()).isNull();
    }

    // 【補足】検証内容: 退役→再予約→退役…という引き継ぎ（handoff）を 3 サイクル繰り返し、
    // - 後始末が完了する前の reclaim は拒否され、完了後は RELEASED になること（解放リビジョンは 2, 4, 6）。
    // - 解放後は元の binding も RELEASED、runtime slot は空、元の runtimeRequest で binding を作り直せないこと。
    // - 物理ディスクの所有テナントは変わらないこと。
    // - 後のサイクルのストアからも、過去の退役の完了記録（completion）を同じ内容で読み戻せること。
    // 最後のリビジョンは 7（3 回解放した後の 4 回目の予約）。
    @Test
    void originalCleanupAtomicallyReleasesAndThreeHandoffsKeepTerminalReadback() {
        var current = fixture;
        var historical = new java.util.ArrayList<ResidentWorkspaceRetirementStore.Request>();
        var receipts = new java.util.ArrayList<ResidentWorkspaceRetirementStore.Completion>();
        for (int cycle = 0; cycle < 3; cycle++) {
            var cycleFixture = current;
            assertThat(current.storage.inspect(current.mapping.registration()).revision()).isEqualTo(cycle * 2L + 1);
            var api = prepared(current);
            assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(cycleFixture.store()).reclaim(cycleFixture.request, api)).isInstanceOf(RuntimeBrokerException.class);
            current.completePlatform();
            var terminal = new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(current.store()).reclaim(current.request, api);
            assertThat(terminal.state()).isEqualTo("RELEASED");
            assertThat(terminal.completion().releasedRevision()).isEqualTo(cycle * 2L + 2);
            assertThat(terminal.completion().dataPolicy()).isEqualTo(com.alibaba.qwen.code.managedagent.contracts.workspace.ResidentReclamation.DATA_POLICY);
            historical.add(current.request);
            receipts.add(terminal.completion());
            assertThat(current.bindings.findById(current.original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.RELEASED);
            assertThat(current.jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot WHERE request_key = ?",
                    String.class, current.runtimeRequest.requestKey())).isNull();
            assertThat(current.jdbc.queryForObject("SELECT tenant_id FROM ma_storage_owner", String.class)).isEqualTo("tenant");
            assertThatThrownBy(() -> cycleFixture.bindings.findOrCreate(cycleFixture.runtimeRequest))
                    .isInstanceOf(RuntimeBrokerException.class);
            var next = new ResidentRetirementFixture(fixture.source, "next-" + cycle);
            next.ready();
            var reader = new ResidentWorkspaceRetirementStore(next.jdbc, next.manager, next.bindings,
                    List.of(next.mapping), new ObjectMapper());
            for (int index = 0; index < historical.size(); index++) {
                assertThat(reader.inspect(historical.get(index)).completion()).isEqualTo(receipts.get(index));
            }
            current = next;
        }
        assertThat(current.storage.inspect(current.mapping.registration()).revision()).isEqualTo(7);
    }

    // 【補足】検証内容: 物理的に解放された後でも、物理ディスクの所有テナントは保持され、
    // 別テナントによる同じ物理ディスクの別名登録は拒否されること（ma_storage の行も 1 件のまま）。
    @Test
    void physicalReleasePreservesTenantAndRefusesAForeignAlias() {
        var api = prepared(fixture);
        fixture.completePlatform();
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api);
        var original = fixture.mapping.registration();
        var foreign = new WorkspaceCsiRegistration("foreign", "foreign-storage", original.clusterDomain(), original.namespace(),
                original.pvcName(), original.pvcUid(), original.pvName(), original.pvUid(), original.driver(), original.volumeHandle(),
                original.backendDomain(), original.diskSerial(), original.mountRoot(), original.revision());
        var before = fixture.storage.inspect(original);
        assertThatThrownBy(() -> fixture.storage.register(foreign)).isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.storage.inspect(original)).isEqualTo(before);
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Long.class)).isEqualTo(1);
    }

    // 【補足】検証内容: 旧形式（version 1、mapping なし）の「Pod 削除のみ」の退役計画は inspect で読めるが、
    // 回収準備（prepareReclamation）や解放（reclaim）の権限は持たないこと。旧データに新しい権限を与えないため。
    @Test
    void aLegacyDeletionOnlyPlanStaysReadableWithoutGainingReleaseAuthority() throws Exception {
        fixture.store().begin(fixture.request);
        var json = new ObjectMapper();
        var plan = (com.fasterxml.jackson.databind.node.ObjectNode) json.readTree(fixture.jdbc.queryForObject(
                "SELECT request_json FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'", String.class));
        plan.put("version", 1);
        plan.remove("mapping");
        fixture.jdbc.update("UPDATE ma_operation SET request_json = ?, request_digest = ? WHERE operation_kind = 'WORKSPACE_RETIREMENT'",
                json.writeValueAsString(plan), com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.digest(plan));
        assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("DRAINING");
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).prepareReclamation(fixture.request, "10", fixture.api())).isInstanceOf(RuntimeBrokerException.class);
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, fixture.api())).isInstanceOf(RuntimeBrokerException.class);
        assertThat(fixture.storage.inspect(fixture.mapping.registration()).phase()).isEqualTo("RESERVED");
    }

    // 【補足】検証内容: 後始末が完了したように見えても、次のどれか 1 つでも不確実な点があれば解放しないこと:
    // Pod が見つからない / ノード UID が変わった / ノードが再起動した（bootID 変化）/ ノード Lease が古い / Lease の所有者が不明 /
    // ハートビートが古い / コンテナが別物 / ボリュームがまだアタッチされている / 同じボリュームを指す PV が複数ある /
    // 他の Pod がいる / API が利用不能 / 他者の finalizer が付いている。
    // いずれの場合も予約・binding・退役状態は DRAINING のまま変わらない。データを誤って解放・再利用させないための重要な防御。
    @ParameterizedTest
    @ValueSource(strings = {"missing-pod", "node-uid", "node-boot", "stale-lease", "lease-owner", "stale-heartbeat",
            "container", "attachment", "pv-alias", "other-pod", "api-unavailable", "foreign-finalizer"})
    void uncertainPlatformCompletionNeverReleases(String defect) {
        var api = prepared(fixture);
        var attachment = fixture.attachments.getFirst();
        fixture.completePlatform();
        switch (defect) {
            case "missing-pod" -> fixture.objects.remove("pods");
            case "node-uid" -> map(fixture.objects.get("nodes").get("metadata")).put("uid", "replacement");
            case "node-boot" -> map(map(fixture.objects.get("nodes").get("status")).get("nodeInfo")).put("bootID", "new-boot");
            case "stale-lease" -> map(fixture.objects.get("leases").get("spec")).put("renewTime", Instant.now().minusSeconds(120).toString());
            case "lease-owner" -> map(fixture.objects.get("leases").get("metadata")).put("ownerReferences", List.of());
            case "stale-heartbeat" -> map(fixture.objects.get("nodes").get("status")).put("conditions", List.of(
                    Map.of("type", "Ready", "status", "True", "lastHeartbeatTime", Instant.now().minusSeconds(120).toString())));
            case "container" -> map(((List<?>) map(fixture.objects.get("pods").get("status")).get("containerStatuses")).getFirst())
                    .put("containerID", "replacement");
            case "attachment" -> fixture.attachments.add(attachment);
            case "pv-alias" -> when(api.listPersistentVolumes()).thenReturn(CompletableFuture.completedFuture(
                    List.of(fixture.objects.get("persistentvolumes"), fixture.objects.get("persistentvolumes"))));
            case "other-pod" -> when(api.listPods(anyString())).thenReturn(CompletableFuture.completedFuture(
                    List.of(fixture.objects.get("pods"), fixture.objects.get("pods"))));
            case "api-unavailable" -> when(api.getCluster(org.mockito.ArgumentMatchers.eq("nodes"), anyString()))
                    .thenReturn(CompletableFuture.failedFuture(new IOException("unavailable")));
            case "foreign-finalizer" -> map(fixture.objects.get("pods").get("metadata")).put("finalizers", List.of("foreign/finalizer"));
            default -> throw new AssertionError(defect);
        }
        var held = fixture.storage.inspect(fixture.mapping.registration());
        assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api)).isInstanceOf(RuntimeException.class);
        assertThat(fixture.storage.inspect(fixture.mapping.registration())).isEqualTo(held);
        assertThat(fixture.bindings.findById(fixture.original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
        assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("DRAINING");
    }

    // 【補足】検証内容: finalizer の PATCH 応答が失われた場合、最新状態を読み直した上で同じ resourceVersion でも
    // 1 回だけ再試行でき（試行は UNKNOWN → RETURNED の 2 件）、最初の UNKNOWN 記録は消さないこと。
    // 再試行が成功した後は、さらに PATCH を送らないこと（合計 2 回）。
    @Test
    void freshReadAllowsBoundedMetadataRetryWithoutErasingUnknown() {
        fixture.preparePlatform();
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        var patches = new AtomicInteger();
        var delegate = fixture.api();
        when(api.patchPodFinalizers(anyString(), anyString(), any(byte[].class))).thenAnswer(call -> patches.incrementAndGet() == 1
                ? CompletableFuture.failedFuture(new IOException("reply lost before effect"))
                : delegate.patchPodFinalizers(call.getArgument(0), call.getArgument(1), call.getArgument(2)));
        var first = new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).prepareReclamation(fixture.request, "10", api);
        assertThat(first.finalizerAttempts().getFirst().state()).isEqualTo("UNKNOWN");
        var second = new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).prepareReclamation(fixture.request, "10", api);
        assertThat(second.finalizerAttempts()).hasSize(2);
        assertThat(second.finalizerAttempts().getFirst().state()).isEqualTo("UNKNOWN");
        assertThat(second.finalizerAttempts().getLast().state()).isEqualTo("RETURNED");
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).prepareReclamation(fixture.request, "11", api);
        assertThat(patches).hasValue(2);
    }

    // 【補足】検証内容: DELETE の応答が失われ UNKNOWN になっていても、後始末の完了を独立に確認できれば RELEASED まで進めること。
    // その際、UNKNOWN の試行記録を書き換えず、DELETE も再送しない（1 回のみ）。
    @Test
    void independentCleanupReceiptDoesNotRewriteALostDeleteResponse() {
        fixture.preparePlatform();
        fixture.store().begin(fixture.request);
        var api = fixture.api();
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).prepareReclamation(fixture.request, "10", api);
        when(api.deletePod(anyString(), anyString(), any(byte[].class)))
                .thenReturn(CompletableFuture.failedFuture(new IOException("reply lost")));
        assertThat(new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).deletePod(fixture.request, "11", api).attempts().getFirst().state()).isEqualTo("UNKNOWN");
        fixture.completePlatform();
        var result = new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api);
        assertThat(result.state()).isEqualTo("RELEASED");
        assertThat(result.attempts().getFirst().state()).isEqualTo("UNKNOWN");
        verify(api, times(1)).deletePod(anyString(), anyString(), any(byte[].class));
    }

    // 【補足】検証内容: 解放処理の 3 つの更新（ストレージ所有者の RELEASED 化 / 操作状態の RELEASED 化 / claim の解除）のどれで
    // 失敗しても、すべてがまとめてロールバックされ（トランザクションの原子性）、PLATFORM_CLEANED の状態から再開できること。
    // 失敗を注入するため、特定の SQL で例外を投げる JdbcTemplate のサブクラスを使う。最後に正常に解放し、再実行が同じ結果を返すことも確認する。
    @Test
    void everyReleaseWriteRollsBackTogetherAndCanResumeAfterPodCleanup() {
        var api = prepared(fixture);
        fixture.completePlatform();
        var held = fixture.storage.inspect(fixture.mapping.registration());
        for (String cut : List.of("owner", "operation", "claim")) {
            var failing = new ManagedSchemaJdbcTemplate(fixture.source) {
                @Override
                public int update(String sql, Object... args) {
                    if (cut.equals("owner") && sql.startsWith("UPDATE ma_storage_owner SET csi_phase = 'RELEASED'")
                            || cut.equals("operation") && sql.startsWith("UPDATE ma_operation SET state") && "RELEASED".equals(args[0])
                            || cut.equals("claim") && sql.startsWith("UPDATE ma_operation SET claim_owner = NULL, claim_until = NULL, claim_generation")) {
                        throw new IllegalStateException("release cut");
                    }
                    return super.update(sql, args);
                }
            };
            var store = new ResidentWorkspaceRetirementStore(failing, fixture.manager, fixture.bindings,
                    List.of(fixture.mapping), new ObjectMapper());
            assertThatThrownBy(() -> new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(store).reclaim(fixture.request, api)).isInstanceOf(IllegalStateException.class).hasMessage("release cut");
            assertThat(fixture.storage.inspect(fixture.mapping.registration())).isEqualTo(held);
            assertThat(fixture.bindings.findById(fixture.original.getBindingId()).getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
            assertThat(fixture.jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot", String.class)).isEqualTo(fixture.original.getBindingId());
            assertThat(fixture.store().inspect(fixture.request).state()).isEqualTo("PLATFORM_CLEANED");
        }
        var released = new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api);
        assertThat(new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(fixture.store()).reclaim(fixture.request, api)).isEqualTo(released);
    }

    // 【補足】回収前の状態（退役開始・回収準備・Pod 削除要求済み）を作る共通手順。戻り値は Kubernetes API モック。
    private static KubernetesHttpRuntimeClient prepared(ResidentRetirementFixture current) {
        current.preparePlatform();
        current.store().begin(current.request);
        var api = current.api();
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(current.store()).prepareReclamation(current.request, "10", api);
        new com.alibaba.qwen.code.managedagent.workspace.runtime.ResidentWorkspaceRetirementService(current.store()).deletePod(current.request, "11", api);
        return api;
    }

    // 【補足】バリアで同時スタートさせて操作を実行し、成功なら true、想定どおりの拒否例外なら false を返す。
    private static boolean race(CyclicBarrier barrier, Runnable operation) throws Exception {
        barrier.await(10, TimeUnit.SECONDS);
        try {
            operation.run();
            return true;
        } catch (RuntimeException refusal) {
            assertThat(refusal).isInstanceOfAny(RuntimeBrokerException.class,
                    com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
            return false;
        }
    }

    // 【補足】退役要求（Request）を作る短縮ヘルパー。
    private static ResidentWorkspaceRetirementStore.Request request(String tenant, String workspace, long generation,
            String actor, String id) {
        return new ResidentWorkspaceRetirementStore.Request(tenant, workspace, generation, actor, id);
    }
}
