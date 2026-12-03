package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.maintenance.WorkspaceCsiRuntimeMain;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.CsiNativeActivationProof;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeRequestKeys;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcCsiFilesRetirementGuard;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.managedprobes.PublicationProbeWiring;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInfo;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** Native SQL proof tests require built Node producer modules. （ネイティブ SQL の証明を検証するテストには、ビルド済みの Node の生成側モジュールが必要である。） */
// 【補足】このファイルの役割: CSI プライベートセッションの「ネイティブアクティベーション」ゲートを検証するテスト。
// 元のワーカー（Node 側の生成モジュール）が作ったセッションジャーナルのコミット要求を、Java 側の
// JdbcManagedSessionStore.commit() がどこまで受け入れ、どこで拒否するかを確認する。
// 【補足】用語:
// - ジャーナル（journal）: セッションのイベント履歴。1 回のコミットが ma_session_journal_tx の 1 行になる。
// - アクティベーション（activation）: 元のワーカーがセッションを処理し始めたことの記録。最初のアクティベーションを
//   含むジャーナルリビジョンが binding の first_activation_journal_revision に「pin」として記録される（pin() で取得）。
// - ネイティブ証明（native proof）: コミット要求の記録バイト・各リソースのダイジェスト・イベント内容が
//   Node 側の生成物と意味的に一致していること。ダイジェストを付け直しても（resign）、意味が違えば拒否される。
// 【補足】フィクスチャ生成: setUp で generate() が Node のスクリプト（テストリソースの csi-native-activation-generator.mjs）を
// 子プロセスで実行し、実際の生成コードが出力したコミット要求列（nativeFixture.commits）を作る。
// そのため実行にはビルド済みの Node モジュールが必要（クラスの JavaDoc 参照）。
// テストメソッド名に含まれる語（textConversation / hostedTextConversation / LegacyProfile / Diagnostics など）で
// 生成するフィクスチャの種類を切り替えている点に注意。
// MySQL 版は WorkspaceCsiNativeActivationRenewalMySqlIT が dataSource() を上書きして同じテストを実行する。
class WorkspaceCsiNativeActivationGateTest {
    private static final ObjectMapper JSON = new ObjectMapper()
            .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);
    private JdbcTemplate jdbc;
    private StoreLockTrace trace;
    private TransactionTemplate transaction;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcRuntimeSessionRepository sessions;
    private JdbcToolExecutionRepository executions;
    private JdbcManagedSessionStore journal;
    private RuntimeProvisionRequest request;
    private RuntimeBindingRecord binding;
    private WorkspaceCsiReservationStore reservations;
    private WorkspaceCsiReservationStore.Reservation reservation;
    private WorkspaceCsiRegistration registration;
    private String sessionId;
    private JsonNode nativeFixture;
    private String writerId;
    private String token;
    private boolean activityDiagnostics;
    @TempDir
    Path directory;

    // 【補足】準備手順:
    // 1. StoreLockTrace（SQL とロック順序を記録するラッパー）付きの DB に Flyway でスキーマを作成し、トランザクションのタイムアウトを 10 秒にする。
    // 2. CSI ストレージ・ワークスペース（世代 3）・OPERATOR 権限を用意し、PrivateCsiFixture でプライベートセッションを作成する。
    // 3. テスト名に LegacyProfile を含む場合は、セッションを旧プロファイルのランタイム要求キーに差し替える。
    // 4. binding を作って claim し、ストレージを予約し、attestation で稼働状態にする。
    // 5. generate() で Node の生成スクリプトを実行してフィクスチャを作り、その書き込み者 ID・トークンで書き込み権を取得する。
    @BeforeEach
    void setUp(TestInfo info) throws Exception {
        String method = info.getTestMethod().orElseThrow().getName();
        var source = new StoreLockTrace(dataSource());
        trace = source;
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        transaction = new TransactionTemplate(manager);
        transaction.setTimeout(10);
        registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "ns", "pvc", "pvc-uid",
                "pv", "pv-uid", "disk.csi.example.com", "volume", "backend", "disk-serial", "/workspace", 7);
        reservations = new WorkspaceCsiReservationStore(jdbc, manager, JSON);
        reservations.register(registration);
        jdbc.update(
                "INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES"
                + " ('tenant', 'workspace', 3, 'storage', 'CSI', ?, ?, 'ACTIVE')",
                CsiFilesRetirementProfile.CONFIG_REF, CsiFilesRetirementProfile.POLICY_REF);
        jdbc.update(
                "INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES ('tenant', 'workspace', ?, 'OPERATOR')", ManagedWorkspaceRegistry.actorKey("tenant", "actor"));
        var properties = new ManagedAgentProperties();
        properties.setAgentRevision("reviewed-agent/1");
        sessionId = com.alibaba.qwen.code.managedagent.persistence.PrivateCsiFixture.create(jdbc, manager, JSON, properties,
                new com.alibaba.qwen.code.managedagent.contracts.workspace.PrivateCsiSession.Request(registration, "actor", "create", null, null,
                        new WorkspaceSelection("workspace", "."))).sessionId();
        var managed = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        request = transaction.execute(status -> managed.requireCsiRequest(registration, sessionId));
        if (method.contains("LegacyProfile")) {
            var legacy = CsiFilesRetirementProfile.request(new com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding(
                    "tenant", "workspace", 3, "storage", ".", CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1),
                    "/workspace", sessionId, CsiFilesRetirementProfile.PROFILE);
            jdbc.update("UPDATE ma_session SET tool_profile=?, runtime_request_key=? WHERE tenant_id=? AND session_id=?",
                    CsiFilesRetirementProfile.PROFILE, legacy.requestKey(),
                    ManagedSchemaKeys.identity("tenant"), ManagedSchemaKeys.identity(sessionId));
            request = transaction.execute(status -> managed.requireCsiRequest(registration, sessionId));
        }
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source, bindings);
        journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        binding = bindings.findOrCreate(request);
        binding = bindings.claimOperation(binding.getBindingId(), "operator", Duration.ofSeconds(120));
        reservation = reservations.reserve(registration, bindings, binding, UUID.randomUUID().toString());
        var seed = binding.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("https://original.example.invalid"), // 【補足】接続されないダミー URL
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        binding = bindings.compareAndSet(binding, binding.withAttestation(lease,
                new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("podUid", "fixture-original")),
                Instant.now(), Instant.now()));
        activityDiagnostics = method.contains("ActivityDiagnostics");
        boolean extracted = method.startsWith("hostedTextConversation");
        generate(method.startsWith("textConversation") || extracted, extracted, method.contains("LegacyTerminal"), method.contains("Diagnostics"));
        writerId = nativeFixture.path("writerId").textValue();
        token = nativeFixture.path("writerToken").textValue();
        transaction.execute(status -> journal.acquireWriter("tenant", sessionId, token,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace", writerId, 300_000L)));
    }

    // 【補足】既定は H2（MySQL 互換）。MySQL 版のサブクラスが上書きする。
    protected DataSource dataSource() {
        return new DriverManagerDataSource("jdbc:h2:mem:csi-native-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
    }

    // 【補足】検証内容: 最初の 2 コミット（ready）はそれぞれ別トランザクションでルート→ヘッドの順にロックすること。
    // コミット 1 の再実行（replay）は 1 トランザクション内で、マップ済みヘッドのロックは 1 回だけ、チェックポイント参照の読み取りと
    // harness_session_id 付きの FOR UPDATE を決まった順序で行い、ルート行の読み取りも 1 回であること。
    @Test
    void csiCommitAndReplayKeepOneJournalHeadAndOrderedAuthorityChecks() throws Exception {
        trace.clear();
        ready();
        trace.assertRootBeforeHead("tenant", sessionId);
        var heads = trace.successful("tenant", sessionId).stream().filter(StoreLockTrace.Event::mappedHead).toList();
        assertThat(heads).hasSize(2);
        assertThat(heads.stream().map(event -> event.connection() + ":" + event.transaction()).distinct()).hasSize(2);
        trace.clear();
        assertThat(commit(1).replayed()).isTrue();
        trace.assertRootBeforeHead("tenant", sessionId);
        trace.assertOneTransaction("tenant", sessionId);
        var replayHeads = trace.successful("tenant", sessionId).stream().filter(StoreLockTrace.Event::head).toList();
        assertThat(replayHeads).hasSize(4);
        assertThat(replayHeads.getFirst().mappedHead()).isTrue();
        assertThat(replayHeads.stream().filter(StoreLockTrace.Event::mappedHead)).hasSize(1);
        assertThat(replayHeads.get(1).sql()).isEqualTo(replayHeads.getLast().sql())
                .startsWith("select latest_checkpoint_resource_id, harness_session_id from ma_session_head ");
        assertThat(replayHeads.get(2).sql()).contains("and harness_session_id = ? for update");
        assertThat(trace.successful("tenant", sessionId).stream().filter(event -> event.sql()
                .startsWith("select tenant_id, session_id, is_csi_guard from ma_session "))).hasSize(1);
    }

    // 【補足】検証内容: アイドル中のアクティベーション更新（renewWriter）を 100 回繰り返しても、ジャーナルには行が増えず
    // （2 行のまま、記録バイトも不変）、ヘッドの有効期限と更新通番だけが進むこと（コンパクト化）。
    // 同じ通番 100 の再送は同じ結果、古い 99 や飛んだ 102 は拒否される。その後の通常コミットは成功する。
    @Test
    void textConversationCompactsIdleActivationRenewalsAndKeepsNativeProof() throws Exception {
        ready();
        var before = journal.restore("tenant", "workspace", sessionId, token);
        byte[] original = jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = 2", byte[].class);
        String activationId = jdbc.queryForObject("SELECT activation_id FROM ma_session_head", String.class);
        long initialExpiry = jdbc.queryForObject("SELECT activation_expires_at FROM ma_session_head", Long.class);
        ManagedSessionStoreModels.WriterGrant grant = null;
        for (int index = 1; index <= 100; index++) {
            int sequence = index;
            grant = transaction.execute(status -> journal.renewWriter("tenant", sessionId, token,
                    new ManagedSessionStoreModels.RenewWriterRequest("workspace", writerId, 1, 300_000L,
                            new ManagedSessionStoreModels.ActivationRenewal(activationId, 1, sequence, 300_000))));
        }
        assertThat(grant.activationLeaseRenewal()).isTrue();
        assertThat(grant.activationLease().renewalSeq()).isEqualTo(100);
        assertThat(grant.journalRevision()).isEqualTo(before.journalRevision());
        assertThat(grant.committedSequence()).isEqualTo(before.committedSequence());
        assertThat(grant.lastCommitDigest()).isEqualTo(before.lastCommitDigest());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT record_bytes FROM ma_session_journal_tx WHERE journal_revision = 2", byte[].class)).isEqualTo(original);
        var lease = grant.activationLease();
        assertThat(lease.expiresAt()).isGreaterThan(initialExpiry);
        assertThat(jdbc.queryForObject("SELECT activation_expires_at FROM ma_session_head", Long.class)).isEqualTo(lease.expiresAt());
        assertThat(journal.restore("tenant", "workspace", sessionId, token).activationLease()).isEqualTo(lease);
        transaction.executeWithoutResult(status -> jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<Void>) connection -> {
            var head = com.alibaba.qwen.code.runtimebroker.persistence.JdbcCsiActivationAdmission.lockNativeHead(connection,
                    JdbcCsiFilesRetirementGuard.lockBindingControl(connection, binding.getBindingId()), null);
            assertThat(head.activation().expiresAt()).isEqualTo(lease.expiresAt());
            assertThat(head.activation().renewalSequence()).isEqualTo(100);
            return null;
        }));
        var duplicate = transaction.execute(status -> journal.renewWriter("tenant", sessionId, token,
                new ManagedSessionStoreModels.RenewWriterRequest("workspace", writerId, 1, 300_000L,
                        new ManagedSessionStoreModels.ActivationRenewal(activationId, 1, 100, 300_000))));
        assertThat(duplicate.activationLease()).isEqualTo(lease);
        for (long sequence : new long[] {99, 102}) {
            assertThatThrownBy(() -> transaction.execute(status -> journal.renewWriter("tenant", sessionId, token,
                    new ManagedSessionStoreModels.RenewWriterRequest("workspace", writerId, 1, 300_000L,
                            new ManagedSessionStoreModels.ActivationRenewal(activationId, 1, sequence, 300_000)))))
                    .isInstanceOf(ManagedAgentException.class);
        }
        assertThat(commit(2).replayed()).isFalse();
        assertThat(journal.restore("tenant", "workspace", sessionId, token).activationLease()).isEqualTo(lease);
    }

    // 【補足】検証内容: ネイティブの書き込み者は、従来のツール公開用の書き込みロック（lockPublicationWriter）を取得できず
    // 409 csi_managed_mutation_unavailable になること。全テーブルは変わらず、既存コミットの再実行は可能。
    @Test
    void privateNativeWriterCannotAuthorizeLegacyPublicationMutation() throws Exception {
        ready();
        var before = allRows();
        assertThatThrownBy(() -> transaction.execute(status -> journal.lockPublicationWriter(
                "tenant", "workspace", sessionId, writerId, 1, token)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(org.springframework.http.HttpStatus.CONFLICT.value());
                    assertThat(error.getCode()).isEqualTo("csi_managed_mutation_unavailable");
                });
        assertThat(allRows()).isEqualTo(before);
        assertThat(commit(0).replayed()).isTrue();
        assertThat(commit(1).replayed()).isTrue();
        assertThat(allRows()).isEqualTo(before);
    }

    // 【補足】検証内容: テキスト会話のフィクスチャ（33 コミット）のうち 0〜31 を順に受け入れ、途中の再実行（8）は何も変えない。
    // pin はリビジョン 2、コミット済み通番は 41。全コミットの再実行は replayed=true で全テーブル不変。
    // 最後の 32 番（新しい入力を解放する終端コミット）は拒否され、ライブのツール実行受け入れも csi_native_resources_required で拒否される。
    @Test
    void textConversationAcceptsFiveOriginalTurnsAndReplaysOldSettlementWithoutReleasingNewInput() throws Exception {
        ready();
        assertThat(nativeFixture.path("commits").size()).isEqualTo(33);
        for (int index = 2; index <= 9; index++) {
            assertThat(commit(index).replayed()).isFalse();
        }
        var before = allRows();
        assertThat(commit(8).replayed()).isTrue();
        assertThat(allRows()).isEqualTo(before);
        assertThat(commit(10).replayed()).isFalse();
        for (int index = 11; index < 32; index++) {
            assertThat(commit(index).replayed()).isFalse();
        }
        assertThat(pin()).isEqualTo(2);
        assertThat(jdbc.queryForObject(
                                "SELECT committed_sequence FROM ma_session_head", Long.class))
                .isEqualTo(41);
        before = allRows();
        for (int index = 0; index < 32; index++) {
            assertThat(commit(index).replayed()).isTrue();
        }
        assertThat(allRows()).isEqualTo(before);
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(32).path("request"));
        assertThat(allRows()).isEqualTo(before);
        assertThat(nativeFixture.path("observations").get(3).path("result").path("parts").get(0).path("thought").booleanValue())
                .isTrue();
        rejected(() -> admit("conversation-live"), "csi_native_resources_required");
    }

    // 【補足】検証内容: 会話のリソース本文（contentRef / routeRef / usageRef / resultRef / stateRef）の項目を書き換え、
    // ダイジェストを正しく付け直しても（整合性は有効）、意味が元と違えば拒否され、全テーブルが元に戻ること（ロールバック）。
    // 各段階で正しいコミットを挟みながら、段階ごとに違う項目を検証している。
    @Test
    void textConversationDigestValidSemanticRefusalsRollbackAllTables() throws Exception {
        ready();
        commit(2);
        commit(3);
        var before = allRows();
        for (String field : List.of("daemonPromptId", "parentUuid", "cwd", "version", "type")) {
            rejectedCommit(changedConversationBody(4, "contentRef", body -> body.put(field, "foreign")));
            assertThat(allRows()).as(field).isEqualTo(before);
        }
        commit(4);
        before = allRows();
        rejectedCommit(changedConversationBody(5, "routeRef", body -> body.put("turnId", "foreign")));
        assertThat(allRows()).isEqualTo(before);
        commit(5);
        before = allRows();
        rejectedCommit(changedConversationBody(6, "usageRef", body -> body.put("model", "foreign")));
        assertThat(allRows()).isEqualTo(before);
        commit(6);
        before = allRows();
        rejectedCommit(changedConversationBody(7, "contentRef", body -> body.put("model", "foreign")));
        assertThat(allRows()).isEqualTo(before);
        commit(7);
        before = allRows();
        rejectedCommit(changedConversationBody(8, "resultRef", body -> ((ObjectNode) body.path("systemPayload"))
                .put("promptId", "foreign")));
        assertThat(allRows()).isEqualTo(before);
        for (String field : List.of("coveredSequence", "previousCheckpointId", "inputDigest")) {
            rejectedCommit(changedConversationBody(8, "stateRef", body -> ((ObjectNode) body.path("identity"))
                    .put(field, "foreign")));
            assertThat(allRows()).as(field).isEqualTo(before);
        }
        rejectedCommit(changedConversationBody(8, "stateRef", body -> ((ObjectNode) body.path("resume").path("recording"))
                .put("lastCompletedUuid", "invented")));
        assertThat(allRows()).isEqualTo(before);
        assertThat(commit(8).replayed()).isFalse();
    }

    // 【補足】検証内容: 会話履歴のメッセージパーツ参照を古いリビジョンに付け替えて履歴の閉包（closure）を壊すと、
    // 古いコミットの再実行もライブ実行の受け入れも拒否され、テーブルは変わらないこと。
    @Test
    void textConversationHistoryClosureCorruptionBlocksOldReplayAndLiveAdmission() throws Exception {
        ready();
        for (int index = 2; index < 32; index++) {
            commit(index);
        }
        JsonNode part = nativeFixture.path("commits").get(27).path("request").path("resources").get(1);
        String id = part.path("resourceId").textValue();
        assertThat(part.path("kind").textValue()).isEqualTo("managed-message-part");
        assertThat(jdbc.update(
                                "UPDATE ma_resource_ref SET journal_revision = 1 WHERE resource_id"
                                        + " = ?",
                id)).isEqualTo(1);
        var before = allRows();
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(8).path("request"));
        assertThat(allRows()).isEqualTo(before);
        rejected(() -> admit("conversation-corrupt"), "csi_original_activation_unavailable");
        assertThat(allRows()).isEqualTo(before);
    }

    // 【補足】全テーブル（47 個）の全行を、列名順の JSON 文字列のソート済みリストにして返す（変更前後の比較用）。
    private Map<String, List<String>> allRows() {
        Map<String, List<String>> rows = new TreeMap<>();
        String schema = jdbc.execute((org.springframework.jdbc.core.ConnectionCallback<String>) connection -> {
            String current = connection.getSchema();
            return current == null ? connection.getCatalog() : current;
        });
        for (String table : jdbc.queryForList(
                        "SELECT table_name FROM information_schema.tables WHERE table_schema ="
                                + " ? AND table_type = 'BASE TABLE' ORDER BY table_name", String.class, schema)) {
            rows.put(table, jdbc.queryForList("SELECT * FROM `" + table + "`").stream()
                    .map(row -> JSON.valueToTree(new TreeMap<>(row)).toString()).sorted().toList());
        }
        assertThat(rows).containsKeys("ma_delivery", "ma_session", "ma_session_head", "ma_request_receipt");
        assertThat(rows).hasSize(47);
        return rows;
    }

    // 【補足】指定コミットの、指定参照（field）が指すリソース本文を change で書き換え、長さとダイジェストを付け直した
    // コミット要求を返す。routeRef / resultRef の場合は contentDigest も更新し、最後に resign() で全体を署名し直す。
    private ObjectNode changedConversationBody(int index, String field,
            java.util.function.Consumer<ObjectNode> change) throws Exception {
        ObjectNode request = nativeFixture.path("commits").get(index).path("request").deepCopy();
        var records = CsiNativeActivationProof.records(Base64.getDecoder().decode(request.path("recordBytesBase64").textValue()));
        ObjectNode ref = (ObjectNode) records.get(field.equals("stateRef") ? 1 : 0).path("managedSession").path("payload").path(field);
        ObjectNode resource = null;
        for (JsonNode candidate : request.path("resources")) {
            if (candidate.path("resourceId").equals(ref.path("resourceId"))) {
                resource = (ObjectNode) candidate;
            }
        }
        assertThat(resource).isNotNull();
        ObjectNode body = (ObjectNode) JSON.readTree(Base64.getDecoder().decode(resource.path("bytesBase64").textValue()));
        change.accept(body);
        byte[] bytes = JSON.writeValueAsBytes(body);
        String digest = CsiNativeActivationProof.sha256(bytes);
        resource.put("bytesBase64", Base64.getEncoder().encodeToString(bytes)).put("byteLength", bytes.length).put("digest", digest);
        ref.put("byteLength", bytes.length).put("digest", digest);
        if (field.equals("routeRef") || field.equals("resultRef")) {
            request.put("contentDigest", digest);
        }
        return resign(request, records);
    }

    // 【補足】検証内容: 入力受け入れコミット（5）の再実行は権限関連テーブルを変えず、チェックポイント参照と pin も保持されること。
    // 未決着の入力がある間（入力フェンス）は次の入力コミット（7）を拒否する。退役後も既存コミット 5 の再実行は可能だが、
    // 新しいコミットは runtime_admission_closed で拒否される。
    @Test
    void nativeInputReplayAndRenewalRetainCheckpointAndUnsettledInputFence() throws Exception {
        ready();
        commit(2);
        commit(3);
        commit(4);
        String checkpoint = nativeFixture.path("commits").get(3).path("request")
                .path("latestCheckpointResourceId").textValue();
        assertThat(commit(5).replayed()).isFalse();
        var before = authorityRows();
        assertThat(commit(5).replayed()).isTrue();
        assertThat(authorityRows()).isEqualTo(before);
        commit(6);
        assertThat(pin()).isEqualTo(2);
        assertThat(jdbc.queryForObject(
                                "SELECT latest_checkpoint_resource_id FROM ma_session_head",
                String.class)).isEqualTo(checkpoint);
        before = authorityRows();
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(7).path("request"));
        assertThat(authorityRows()).isEqualTo(before);
        retire();
        before = authorityRows();
        assertThat(commit(5).replayed()).isTrue();
        assertThat(authorityRows()).isEqualTo(before);
        var second = JSON.treeToValue(nativeFixture.path("commits").get(7).path("request"),
                ManagedSessionStoreModels.CommitTransactionRequest.class);
        rejected(() -> transaction.execute(status -> journal.commit("tenant", sessionId, token, second)),
                "runtime_admission_closed");
        assertThat(authorityRows()).isEqualTo(before);
    }

    // 【補足】検証内容: 入力本文（プロンプト）と受け入れ記録（admission）のバイト列が、決められた閉じた形式でなければ拒否すること:
    // 空配列 / 空テキスト / 画像型 / 余分なキー / キー重複 / 末尾の余分な JSON / admission の promptId・digest・余分な項目の改変 / 不正 UTF-8。
    // 64 KiB を超える本文は、無効化された OSS 経路が必要だとして拒否される。最後に正しいコミット 5 は受け入れられる。
    @Test
    void nativeInputRequiresClosedOriginalPromptAndAdmissionBytes() throws Exception {
        ready();
        commit(2);
        commit(3);
        commit(4);
        var before = authorityRows();
        for (String input : List.of("[]", "[{\"type\":\"text\",\"text\":\"\"}]",
                "[{\"type\":\"image\",\"text\":\"value\"}]", "[{\"type\":\"text\",\"text\":\"value\",\"extra\":true}]",
                "[{\"type\":\"text\",\"text\":\"a\",\"text\":\"b\"}]", "[] []")) {
            rejectedCommit(changedInputBytes(input.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                    admission -> {}));
            assertThat(authorityRows()).as(input.substring(0, Math.min(input.length(), 60))).isEqualTo(before);
        }
        byte[] original = Base64.getDecoder().decode(nativeFixture.path("commits").get(5)
                .path("request").path("resources").get(0).path("bytesBase64").textValue());
        for (String field : List.of("promptId", "digest", "extra")) {
            rejectedCommit(changedInputBytes(original, admission -> admission.put(field, "foreign")));
            assertThat(authorityRows()).as(field).isEqualTo(before);
        }
        rejectedCommit(changedInputBytes(new byte[] {(byte) 0xff}, admission -> {}));
        assertThat(authorityRows()).isEqualTo(before);
        var oversized = JSON.treeToValue(changedInputBytes(
                ("[{\"type\":\"text\",\"text\":\"" + "a".repeat(64 * 1024) + "\"}]")
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8), admission -> {}),
                ManagedSessionStoreModels.CommitTransactionRequest.class);
        assertThatThrownBy(() -> transaction.execute(status -> journal.commit("tenant", sessionId, token, oversized)))
                .isInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class)
                .hasMessage("Resources larger than 64 KiB require the disabled OSS storage path.");
        assertThat(authorityRows()).isEqualTo(before);
        assertThat(commit(5).replayed()).isFalse();
    }

    // 【補足】検証内容: 入力受け入れイベントと起床（wake）イベントの各項目（inputId / turnId / source / wakeId / reason /
    // sourceEventId / subject / requiredSequence / occurredAt / deadline / 余分な項目）を書き換えると、トランザクションの整合性
    // （ダイジェスト）が正しくても意味の不一致として拒否されること。
    @Test
    void nativeInputRefusesSemanticMismatchesEvenWithValidTransactionIntegrity() throws Exception {
        ready();
        commit(2);
        commit(3);
        commit(4);
        var before = authorityRows();
        for (String field : List.of("inputId", "turnId", "source")) {
            rejectedCommit(changedInput(event -> ((ObjectNode) event.path("payload")).put(field, "foreign"),
                    event -> {}));
            assertThat(authorityRows()).as(field).isEqualTo(before);
        }
        for (String field : List.of("wakeId", "reason", "sourceEventId")) {
            rejectedCommit(changedInput(event -> {},
                    event -> ((ObjectNode) event.path("payload")).put(field, "foreign")));
            assertThat(authorityRows()).as(field).isEqualTo(before);
        }
        rejectedCommit(changedInput(event -> event.putObject("subject"), event -> {}));
        rejectedCommit(changedInput(event -> {}, event -> ((ObjectNode) event.path("payload"))
                .put("requiredSequence", 1)));
        rejectedCommit(changedInput(event -> {}, event -> ((ObjectNode) event.path("payload").path("subject"))
                .put("turnId", UUID.randomUUID().toString())));
        rejectedCommit(changedInput(event -> {}, event -> event.put("occurredAt", 1)));
        rejectedCommit(changedInput(event -> ((ObjectNode) event.path("payload"))
                .put("deadline", -1), event -> {}));
        rejectedCommit(changedInput(event -> ((ObjectNode) event.path("payload"))
                .put("extra", true), event -> {}));
        assertThat(authorityRows()).isEqualTo(before);
        assertThat(commit(5).replayed()).isFalse();
    }

    // 【補足】検証内容: 入力リソースの参照を古いリビジョンに付け替えると、入力コミットの再実行・次のコミット・
    // ツール実行の受け入れのすべてが拒否され、権限関連テーブルは変わらないこと。
    @Test
    void corruptInputRevisionClosureRefusesReplayRenewalAndExecution() throws Exception {
        ready();
        commit(2);
        commit(3);
        commit(4);
        commit(5);
        String resource = nativeFixture.path("commits").get(5).path("request").path("resources").get(0)
                .path("resourceId").textValue();
        jdbc.update(
                "UPDATE ma_resource_ref SET journal_revision = 1 WHERE resource_id = ?", resource);
        var before = authorityRows();
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(5).path("request"));
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(6).path("request"));
        rejected(() -> admit("corrupt-input-resource"), "csi_original_activation_unavailable");
        assertThat(authorityRows()).isEqualTo(before);
    }

    // 【補足】検証内容: 最初のチェックポイント（コミット 3）の状態が「空の初期状態」と違えば、ダイジェストが正しくても拒否すること。
    // JSON Pointer（/identity/... など）で指定した各項目を、文字列・数値の改変、配列への要素追加、オブジェクトの追加・削除、
    // continuation の phase 変更、余分な項目、イベント側の activationId / coveredSequence 改変の各パターンで確認する。
    @Test
    void initialCheckpointRefusesNonemptyOrMismatchedStateWithValidIntegrity() throws Exception {
        ready();
        commit(2);
        var before = authorityRows();
        for (String pointer : List.of("/identity/definitionRevision", "/identity/configRevision", "/identity/inputDigest",
                "/identity/sessionKey/sessionId", "/identity/activationId", "/identity/turnId", "/identity/promptId",
                "/identity/previousCheckpointId", "/resume/recording/lastCompletedUuid", "/resume/apiHistoryRef",
                "/output/physicalStatus", "/followUp/stopBudgetRemaining")) {
            ObjectNode request = changedCheckpoint(state -> {
                int slash = pointer.lastIndexOf('/');
                ((ObjectNode) state.at(pointer.substring(0, slash))).put(pointer.substring(slash + 1), "foreign");
            }, event -> {});
            rejectedCommit(request);
            assertThat(authorityRows()).as(pointer).isEqualTo(before);
        }
        for (String pointer : List.of("/identity/coveredSequence", "/identity/schemaVersion", "/resume/throughSequence",
                "/resume/initialTurn")) {
            rejectedCommit(changedCheckpoint(state -> {
                int slash = pointer.lastIndexOf('/');
                ((ObjectNode) state.at(pointer.substring(0, slash))).put(pointer.substring(slash + 1), 99);
            }, event -> {}));
            assertThat(authorityRows()).as(pointer).isEqualTo(before);
        }
        for (String pointer : List.of("/continuation/pendingEventIds", "/resume/consumedNotificationIds",
                "/resume/recording/turnParentUuids", "/followUp/childRunIds", "/output/mediaRefs")) {
            rejectedCommit(changedCheckpoint(state -> ((com.fasterxml.jackson.databind.node.ArrayNode) state.at(pointer))
                    .add("pending"), event -> {}));
            assertThat(authorityRows()).as(pointer).isEqualTo(before);
        }
        for (String field : List.of("attempt", "tools", "runtime", "approval", "agentWait", "commandWait", "commandLock")) {
            rejectedCommit(changedCheckpoint(state -> state.putObject(field), event -> {}));
            assertThat(authorityRows()).as(field).isEqualTo(before);
        }
        for (String field : List.of("agentWait", "commandWait", "commandLock")) {
            rejectedCommit(changedCheckpoint(state -> state.remove(field), event -> {}));
            assertThat(authorityRows()).as(field).isEqualTo(before);
        }
        rejectedCommit(changedCheckpoint(state -> ((ObjectNode) state.path("continuation"))
                .put("phase", "results_ready"), event -> {}));
        rejectedCommit(changedCheckpoint(state -> state.put("extra", true), event -> {}));
        rejectedCommit(changedCheckpoint(state -> {}, event -> ((ObjectNode) event.path("subject"))
                .put("activationId", "foreign")));
        rejectedCommit(changedCheckpoint(state -> {}, event -> ((ObjectNode) event.path("payload"))
                .put("coveredSequence", 99)));
        assertThat(authorityRows()).isEqualTo(before);
        assertThat(commit(3).replayed()).isFalse();
    }

    // 【補足】検証内容: 退役でシールされた後は、最初のチェックポイントのコミットも runtime_admission_closed で拒否され、リソースは保持されること。
    @Test
    void sealedOriginalRefusesInitialCheckpointAndPreservesResources() throws Exception {
        ready();
        commit(2);
        retire();
        var before = authorityRows();
        var value = JSON.treeToValue(nativeFixture.path("commits").get(3).path("request"),
                ManagedSessionStoreModels.CommitTransactionRequest.class);
        rejected(() -> transaction.execute(status -> journal.commit("tenant", sessionId, token, value)),
                "runtime_admission_closed");
        assertThat(authorityRows()).isEqualTo(before);
    }

    // 【補足】検証内容: ヘッドの最新チェックポイント参照（導出値）が消えて壊れている場合、次のコミット・再実行・
    // ツール実行の受け入れがすべて拒否されること。
    @Test
    void corruptedDerivedCheckpointHeadRefusesRenewalReplayAndExecution() throws Exception {
        ready();
        commit(2);
        commit(3);
        jdbc.update("UPDATE ma_session_head SET latest_checkpoint_resource_id = NULL");
        var before = authorityRows();
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(4).path("request"));
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(3).path("request"));
        rejected(() -> admit("corrupt-checkpoint-head"), "csi_original_activation_unavailable");
        assertThat(authorityRows()).isEqualTo(before);
    }

    // 【補足】検証内容: コミット 0 では pin はまだ無く binding のバージョンも変わらない。コミット 1（最初のアクティベーション）で
    // pin=2 が設定され binding のバージョンが 1 つ上がる（同一トランザクションで原子的に）。再実行は読み取り専用でヘッドも
    // バージョンも変えず、古い binding での CAS（compareAndSet）は失敗する（null）。以降のコミットでも pin は変わらない。
    @Test
    void firstPinAndOriginalRenewalAreAtomicReplayIsReadonlyAndStaleBindingCasFails() throws Exception {
        commit(0);
        assertThat(pin()).isNull();
        assertThat(bindings.findById(binding.getBindingId()).getVersion()).isEqualTo(binding.getVersion());
        commit(1);
        assertThat(pin()).isEqualTo(2);
        long pinnedVersion = binding.getVersion() + 1;
        assertThat(bindings.findById(binding.getBindingId()).getVersion()).isEqualTo(pinnedVersion);
        var before = head();
        assertThat(commit(1).replayed()).isTrue();
        assertThat(head()).isEqualTo(before);
        assertThat(bindings.findById(binding.getBindingId()).getVersion()).isEqualTo(pinnedVersion);
        assertThat(bindings.compareAndSet(binding, binding)).isNull();
        commit(2);
        assertThat(pin()).isEqualTo(2);
        assertThat(bindings.findById(binding.getBindingId()).getVersion()).isEqualTo(pinnedVersion);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref", Integer.class)).isEqualTo(4);
    }

    // 【補足】検証内容: コミット 1 の最後（ジャーナル行の挿入）で失敗させると、pin・binding バージョン・ヘッド・
    // 元のリソース参照がすべてロールバックされること。CHECK 制約をテスト中に追加して失敗を注入している。
    @Test
    void lateJournalFailureRollsBackPinVersionHeadAndOriginalResourceReference() throws Exception {
        commit(0);
        var before = head();
        jdbc.execute(
                "ALTER TABLE ma_session_journal_tx ADD CONSTRAINT owned_reject_install CHECK"
                        + " (journal_revision < 2)");
        assertThatThrownBy(() -> commit(1))
                .isInstanceOf(org.springframework.dao.DataAccessException.class)
                .hasRootCauseInstanceOf(java.sql.SQLException.class)
                .satisfies(error -> assertThat(error.getMessage()).containsIgnoringCase("owned_reject_install"));
        assertThat(pin()).isNull();
        assertThat(head()).isEqualTo(before);
        assertThat(bindings.findById(binding.getBindingId()).getVersion()).isEqualTo(binding.getVersion());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref", Integer.class)).isEqualTo(2);
    }

    // 【補足】検証内容: pin されたリビジョンのリソース参照が削除されていると、ツール実行の受け入れは拒否され、
    // 実行行は作られず、pin はそのまま残ること。
    @Test
    void missingPinnedOriginalReferenceBlocksSelectedAdmissionWithoutNewExecution() throws Exception {
        commit(0);
        commit(1);
        jdbc.update("DELETE FROM ma_resource_ref WHERE journal_revision = 2");
        var candidate = ToolExecutionRecord.prepared("missing-ref-call", "missing-ref-key", binding.getBindingId(), 1,
                sessionId, sessionId, "turn", "call", "sha256:" + "b".repeat(64), Map.of("dispatchMode", "deferred", "sessionId", sessionId,
                        "promptId", "turn", "callId", "call", "argsDigest", "sha256:" + "b".repeat(64)));
        rejected(() -> bindings.admitExecution(sessions, executions, candidate), "csi_original_activation_unavailable");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution", Integer.class)).isZero();
        assertThat(pin()).isEqualTo(2);
    }

    // 【補足】ランタイムセッションを READY にし、最初の 2 コミット（セッション開始と最初のアクティベーション）を適用する共通準備。
    private void ready() throws Exception {
        var runtime = bindings.admitSession(sessions, new RuntimeSessionRecord(
                new RuntimeSession(sessionId, sessionId, "bootstrap", request.getScope()), binding.getBindingId(), 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
        sessions.compareAndSet(runtime, runtime.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        commit(0);
        commit(1);
    }

    // 【補足】ツール実行の受け入れを試みる短縮ヘルパー（引数 3 つの版はリポジトリを差し替えて使う）。
    private ToolExecutionRecord admit(String id) {
        return admit(id, bindings, executions);
    }

    private ToolExecutionRecord admit(String id, JdbcRuntimeBindingRepository via, JdbcToolExecutionRepository ledger) {
        return via.admitExecution(sessions, ledger, ToolExecutionRecord.prepared(id, id + "-key", binding.getBindingId(), 1,
                sessionId, sessionId, id + "-turn", id + "-tool", "sha256:" + "a".repeat(64),
                Map.of("dispatchMode", "deferred", "sessionId", sessionId, "promptId", id + "-turn", "callId", id + "-tool", "argsDigest", "sha256:" + "a".repeat(64))));
    }

    /**
     * B2' regression: once the journal prefix is packed and its SQL blobs are deleted, the live
     * broker repositories must resolve the evicted record_bytes through their JdbcJournalPacks
     * bundle. Each read below fails closed with csi_original_activation_unavailable without the
     * bundle, and with the bundle reaches the same journal-independent gate it would reach on a
     * SQL-hot journal (native-resources 501, reservation conflict, legacy-reference continuation
     * refusal, legacy dispatch refusal). The dispatchCheckpoint/requireRecoveryTail tails need a
     * pending-batch/cold-recovery fixture this harness does not build; they share the wired
     * resolver covered here and in CsiPackRecordsTest.
     *
     * B2' の回帰テスト。ジャーナルの先頭部分をパック化して SQL の BLOB を削除した
     * 後、稼働中のブローカーのリポジトリは JdbcJournalPacks バンドルを通じて、
     * 削除済みの record_bytes を取得する必要がある。以下の各読み取りは、バンドルが
     * なければ csi_original_activation_unavailable で拒否され、バンドルがあればジャーナルが SQL 上に
     * 残っているときと同じ、ジャーナルに依存しない判定に到達する（native-resources の 501、
     * 予約の競合、従来形式の参照による続行の拒否、従来形式のディスパッチの拒否）。
     * dispatchCheckpoint と requireRecoveryTail の末尾の経路には保留中のバッチまたは
     * コールドリカバリー用のテストデータが要るため、このハーネスでは作らない。これらの
     * 経路にも、ここと CsiPackRecordsTest で検証する同じ読み取り処理が組み込まれている。
     */
    // 【補足】手順: (1) 従来形式の遅延実行行を入れる → (2) ジャーナル先頭をパック化して SQL 上の記録バイトを削除（2 行が NULL）→
    // (3) パック非対応のリポジトリでは 4 種の読み取りがすべて csi_original_activation_unavailable、
    // (4) パック対応のリポジトリではジャーナルに依存しない本来の判定（resources_required / reservation_conflict /
    // continuation_unavailable / file_dispatch_unavailable）に到達することを確認する。
    @Test
    void brokerRepositoriesResolveEvictedJournalBytesFromThePack() throws Exception {
        ready();
        insertDeferredExecution("pack-continuation");
        var packs = new JdbcJournalPacks(jdbc, new PublicationProbeWiring.InMemoryObjectStore(), packSettings());
        assertThat(packs.compactOnce("tenant", "workspace", sessionId)).isTrue();
        assertThat(packs.deleteCoveredBlobs()).isGreaterThan(0);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE record_bytes IS NULL",
                Integer.class)).isEqualTo(2);
        var packBindings = new JdbcRuntimeBindingRepository(jdbc.getDataSource(),
                new AesGcmSecretProtector("test", new byte[32]), packs);
        var packExecutions = new JdbcToolExecutionRepository(jdbc.getDataSource(), packBindings);
        var expected = ToolExecutionRecord.prepared("pack-continuation", "pack-continuation-key",
                binding.getBindingId(), 1, sessionId, sessionId, "pack-continuation-turn", "pack-continuation-tool",
                "sha256:" + "a".repeat(64),
                Map.of("dispatchMode", "deferred", "sessionId", sessionId, "promptId", "pack-continuation-turn",
                        "callId", "pack-continuation-tool", "argsDigest", "sha256:" + "a".repeat(64)))
                .withDispatch("owner", Instant.now().plusSeconds(60), 1, ToolExecutionRecord.State.DISPATCHING);

        rejected(() -> admit("evicted-admission"), "csi_original_activation_unavailable");
        rejected(() -> bindings.readCsiBatch(sessions, executions, binding, "prompt", "batch"),
                "csi_original_activation_unavailable");
        rejected(() -> executions.claimDispatch("pack-continuation", "owner", Duration.ofSeconds(30)),
                "csi_original_activation_unavailable");
        rejected(() -> bindings.authorizeDispatch(sessions, executions, expected, "owner", 1),
                "csi_original_activation_unavailable");

        rejected(() -> admit("evicted-admission-packed", packBindings, packExecutions), "csi_native_resources_required");
        rejected(() -> packBindings.readCsiBatch(sessions, packExecutions, binding, "prompt", "batch"),
                "csi_native_reservation_conflict");
        rejected(() -> packExecutions.claimDispatch("pack-continuation", "owner", Duration.ofSeconds(30)),
                "csi_execution_continuation_unavailable");
        rejected(() -> packBindings.authorizeDispatch(sessions, packExecutions, expected, "owner", 1),
                "csi_file_dispatch_unavailable");
    }

    /**
     * R1-1 regression: the graph is built through {@link WorkspaceCsiRuntimeMain#csiRuntimeGraph},
     * the exact construction {@code serve()} uses (not a hand-built pack-aware repository). Once the
     * prefix is packed and its SQL blobs deleted, admission through that graph must resolve the
     * evicted record_bytes via activeHistoryThrough and reach the same journal-independent gate it
     * reaches on a SQL-hot journal; with a null object store (the pre-fix serve() wiring, or OSS not
     * configured) the same read fails closed. This exercises the extracted serve() construction with
     * an in-memory store, not the full Kubernetes serve() loop.
     *
     * R1-1 の回帰テスト。依存関係の組み立てには、パック対応のリポジトリをテスト用に手で
     * 作らず、実際の serve() と同じ WorkspaceCsiRuntimeMain#csiRuntimeGraph を使う。
     * ジャーナルの先頭部分をパックにして SQL の BLOB を削除した後、この構成で受け入れを
     * 判定する際は activeHistoryThrough を通じて削除済みの record_bytes を取得し、
     * SQL にジャーナルが残る場合と同じ、ジャーナルとは独立の判定に到達する必要がある。
     * 修正前の serve() の構成や OSS 未設定時のようにオブジェクトストアが null なら、
     * 同じ読み取りは拒否される。ここではメモリ上のストアで serve() から切り出した
     * 組み立て処理を検証する。Kubernetes での serve() のループ全体は対象にしない。
     */
    // 【補足】手順: パック化と BLOB 削除の後、serve() と同じ組み立て（csiRuntimeGraph）でオブジェクトストアありの場合は
    // 本来の判定（csi_native_resources_required）に到達し、オブジェクトストアが null の場合は拒否されることを確認する。
    @Test
    void serveStyleGraphResolvesEvictedJournalBytesFromThePack() throws Exception {
        ready();
        var objects = new PublicationProbeWiring.InMemoryObjectStore();
        var source = jdbc.getDataSource();
        var manager = new DataSourceTransactionManager(source);
        var protector = new AesGcmSecretProtector("test", new byte[32]);
        var properties = new ManagedAgentProperties();
        properties.setAgentRevision("reviewed-agent/1");
        var sweeper = new JdbcJournalPacks(jdbc, objects, packSettings());
        assertThat(sweeper.compactOnce("tenant", "workspace", sessionId)).isTrue();
        assertThat(sweeper.deleteCoveredBlobs()).isGreaterThan(0);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx WHERE record_bytes IS NULL",
                Integer.class)).isEqualTo(2);
        var graph = WorkspaceCsiRuntimeMain.csiRuntimeGraph(source, jdbc, manager, protector, JSON, properties,
                registration, sessionId, request.requestKey(), objects);
        var graphExecutions = new JdbcToolExecutionRepository(source, graph.bindings());
        rejected(() -> admit("serve-packed", graph.bindings(), graphExecutions), "csi_native_resources_required");
        var nullGraph = WorkspaceCsiRuntimeMain.csiRuntimeGraph(source, jdbc, manager, protector, JSON, properties,
                registration, sessionId, request.requestKey(), null);
        var nullExecutions = new JdbcToolExecutionRepository(source, nullGraph.bindings());
        rejected(() -> admit("serve-null", nullGraph.bindings(), nullExecutions), "csi_original_activation_unavailable");
    }

    // A legacy-shape deferred execution row inserted directly: CSI admitExecution refuses native
    // writers before insert, and the native batch flow that creates qualified rows is not part of
    // this harness. The row only needs to parse and carry the legacy reference for the
    // continuation/dispatch gates above.
    //
    // 日本語
    // 従来形式（legacy）の遅延実行（deferred execution）行を直接 INSERT する。CSI の admitExecution はネイティブの書き込み者を
    // 挿入前に拒否し、条件を満たす行を作るネイティブのバッチ処理はこのテストハーネスに含まれていないため。
    // この行は、パースでき、上記の続行（continuation）/ ディスパッチ判定のための従来形式の参照を持っていれば十分である。
    private void insertDeferredExecution(String id) throws Exception {
        jdbc.update("INSERT INTO ma_tool_execution (execution_call_id_hash, execution_call_id,"
                + " idempotency_key_hash, idempotency_key, binding_id, runtime_generation,"
                + " harness_session_id, runtime_session_id, runtime_session_key, turn_id, tool_call_id,"
                + " request_digest, reference_json, execution_state, last_sequence, is_cancel_requested,"
                + " dispatch_owner, dispatch_lease_until, dispatch_generation, record_version)"
                + " VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'DISPATCHING', 0, 0, 'owner', ?, 1, 1)",
                RuntimeRequestKeys.valueKey(id), id, RuntimeRequestKeys.valueKey(id + "-key"), id + "-key",
                binding.getBindingId(), sessionId, sessionId, RuntimeRequestKeys.valueKey(sessionId),
                id + "-turn", id + "-tool", "sha256:" + "a".repeat(64),
                JSON.writeValueAsString(Map.of("dispatchMode", "deferred", "sessionId", sessionId,
                        "promptId", id + "-turn", "callId", id + "-tool", "argsDigest", "sha256:" + "a".repeat(64))),
                Instant.now().plusSeconds(60).toEpochMilli());
    }

    // 【補足】パック化ジョブ用の設定を動的プロキシで作る。getSessionResources() だけが有効な設定（パック有効・削除有効・
    // 猶予 0 など）を返し、他のメソッドは null を返す。
    private ManagedAgentSettings packSettings() {
        return (ManagedAgentSettings) Proxy.newProxyInstance(getClass().getClassLoader(),
                new Class<?>[] {ManagedAgentSettings.class},
                (proxy, method, args) -> method.getName().equals("getSessionResources")
                        ? new ManagedAgentSettings.SessionResources() {
                            @Override public boolean isEnabled() { return true; }
                            @Override public String getOssKeyPrefix() { return "gate-pack-resources/"; }
                            @Override public boolean isPackJobEnabled() { return true; }
                            @Override public boolean isDeletionEnabled() { return true; }
                            @Override public long getPackTargetBytes() { return 16L * 1024 * 1024; }
                            @Override public int getPackMaxTransactions() { return 4096; }
                            @Override public Duration getDeletionGrace() { return Duration.ZERO; }
                        } : null);
    }

    // 【補足】ストレージ予約の退役を開始して、セッションをシールする。
    private WorkspaceCsiReservationStore.Retirement retire() {
        return reservations.beginRetirement(registration, bindings, bindings.findById(binding.getBindingId()), reservation, UUID.randomUUID().toString());
    }

    // 【補足】フィクスチャの index 番目のコミット要求をそのままジャーナルにコミットする。
    private ManagedSessionStoreModels.CommitReceipt commit(int index) throws Exception {
        var value = JSON.treeToValue(nativeFixture.path("commits").get(index).path("request"),
                ManagedSessionStoreModels.CommitTransactionRequest.class);
        return transaction.execute(status -> journal.commit("tenant", sessionId, token, value));
    }

    // 【補足】コミット要求が csi_original_activation_unavailable で拒否されることを確認する。
    private void rejectedCommit(ObjectNode request) throws Exception {
        var value = JSON.treeToValue(request, ManagedSessionStoreModels.CommitTransactionRequest.class);
        rejected(() -> transaction.execute(status -> journal.commit("tenant", sessionId, token, value)),
                "csi_original_activation_unavailable");
    }

    // 【補足】最初のチェックポイントのコミット（3）を複製し、状態（state）とイベントを書き換え、ダイジェストを付け直して
    // resign() で再署名した要求を返す。「整合性は正しいが意味が違う」要求を作るためのヘルパー。
    private ObjectNode changedCheckpoint(java.util.function.Consumer<ObjectNode> changeState,
            java.util.function.Consumer<ObjectNode> changeEvent) throws Exception {
        ObjectNode request = nativeFixture.path("commits").get(3).path("request").deepCopy();
        ObjectNode resource = (ObjectNode) request.path("resources").get(0);
        ObjectNode state = (ObjectNode) JSON.readTree(Base64.getDecoder().decode(resource.path("bytesBase64").textValue()));
        var records = CsiNativeActivationProof.records(Base64.getDecoder().decode(request.path("recordBytesBase64").textValue()));
        ObjectNode event = (ObjectNode) records.getFirst().path("managedSession");
        changeState.accept(state);
        byte[] stateBytes = JSON.writeValueAsBytes(state);
        String digest = CsiNativeActivationProof.sha256(stateBytes);
        resource.put("bytesBase64", Base64.getEncoder().encodeToString(stateBytes))
                .put("byteLength", stateBytes.length).put("digest", digest);
        ((ObjectNode) event.path("payload").path("stateRef")).put("byteLength", stateBytes.length).put("digest", digest);
        changeEvent.accept(event);
        request.put("contentDigest", digest);
        return resign(request, records);
    }

    // 【補足】入力受け入れコミット（5）の受け入れイベントと起床イベントを書き換えて再署名した要求を返す。
    private ObjectNode changedInput(java.util.function.Consumer<ObjectNode> changeAccepted,
            java.util.function.Consumer<ObjectNode> changeWake) throws Exception {
        ObjectNode request = nativeFixture.path("commits").get(5).path("request").deepCopy();
        var records = CsiNativeActivationProof.records(Base64.getDecoder().decode(request.path("recordBytesBase64").textValue()));
        changeAccepted.accept((ObjectNode) records.get(0).path("managedSession"));
        changeWake.accept((ObjectNode) records.get(1).path("managedSession"));
        return resign(request, records);
    }

    // 【補足】書き換えた記録に合わせて、イベントダイジェスト・コミットマーカー・コミットダイジェスト・記録バイトとそのダイジェストを
    // 計算し直す（キーをソートした正規形で SHA-256 を取る）。最後に CsiNativeActivationProof.transaction() で、
    // 整合性としては正しい要求になっていることを確認する。U+D800 の置換は、単独のサロゲート文字をエスケープ表記の文字列に揃えるため。
    private ObjectNode resign(ObjectNode request, List<JsonNode> records) throws Exception {
        var events = records.subList(0, records.size() - 1).stream()
                .map(record -> sorted(record.path("managedSession"))).toList();
        request.put("eventsDigest", CsiNativeActivationProof.sha256(JSON.writeValueAsString(events)
                .replace("\ud800", "\\ud800").getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        ObjectNode marker = (ObjectNode) records.getLast().path("managedSession");
        marker.put("contentDigest", request.path("contentDigest").textValue())
                .put("eventsDigest", request.path("eventsDigest").textValue());
        request.put("commitDigest", CsiNativeActivationProof.sha256(JSON.writeValueAsBytes(sorted(marker))));
        StringBuilder text = new StringBuilder();
        for (JsonNode record : records) {
            text.append(JSON.writeValueAsString(record).replace("\ud800", "\\ud800")).append('\n');
        }
        byte[] bytes = text.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
        request.put("recordBytesBase64", Base64.getEncoder().encodeToString(bytes))
                .put("recordDigest", CsiNativeActivationProof.sha256(bytes));
        CsiNativeActivationProof.transaction(records, request, this.request,
                records.getFirst().path("parentUuid").textValue());
        return request;
    }

    // 【補足】入力コミット（5）の入力本文と受け入れ記録（admission）のバイト列を差し替え、リソースと参照の長さ・ダイジェスト、
    // contentDigest を付け直して再署名した要求を返す。
    private ObjectNode changedInputBytes(byte[] input, java.util.function.Consumer<ObjectNode> changeAdmission)
            throws Exception {
        ObjectNode request = nativeFixture.path("commits").get(5).path("request").deepCopy();
        var records = CsiNativeActivationProof.records(Base64.getDecoder().decode(request.path("recordBytesBase64").textValue()));
        ObjectNode payload = (ObjectNode) records.getFirst().path("managedSession").path("payload");
        String digest = CsiNativeActivationProof.sha256(input);
        ObjectNode admission = JSON.createObjectNode().put("promptId", payload.path("inputId").textValue())
                .put("digest", "sha256:" + digest);
        changeAdmission.accept(admission);
        byte[][] bytes = {input, JSON.writeValueAsBytes(admission)};
        String[] refs = {"contentRef", "admissionRef"};
        for (int index = 0; index < bytes.length; index++) {
            ((ObjectNode) request.path("resources").get(index))
                    .put("bytesBase64", Base64.getEncoder().encodeToString(bytes[index]))
                    .put("byteLength", bytes[index].length).put("digest", CsiNativeActivationProof.sha256(bytes[index]));
            ((ObjectNode) payload.path(refs[index])).put("byteLength", bytes[index].length)
                    .put("digest", CsiNativeActivationProof.sha256(bytes[index]));
        }
        request.put("contentDigest", digest);
        return resign(request, records);
    }

    // 【補足】JSON をキー順にソートした Map / List に変換する（ダイジェスト計算用の正規化）。
    private static Object sorted(JsonNode node) {
        if (node.isObject()) {
            Map<String, Object> result = new TreeMap<>();
            node.fields().forEachRemaining(field -> result.put(field.getKey(), sorted(field.getValue())));
            return result;
        }
        if (node.isArray()) {
            var result = new java.util.ArrayList<>();
            node.forEach(child -> result.add(sorted(child)));
            return result;
        }
        return JSON.convertValue(node, Object.class);
    }

    // 【補足】権限・ジャーナル関連の 10 テーブルの全行を比較用に取得する（allRows より対象を絞った版）。
    private Map<String, List<String>> authorityRows() {
        Map<String, List<String>> rows = new TreeMap<>();
        for (String table : List.of(
                        "ma_session_head",
                        "ma_session_journal_tx",
                        "ma_resource",
                        "ma_resource_ref",
                        "ma_runtime_binding",
                        "ma_session",
                        "ma_runtime_session",
                        "ma_tool_execution",
                        "ma_storage_owner",
                        "ma_operation")) {
            rows.put(table, jdbc.queryForList("SELECT * FROM " + table).stream()
                    .map(row -> JSON.valueToTree(new TreeMap<>(row)).toString()).sorted().toList());
        }
        return rows;
    }

    // 【補足】検証内容: アクティベーション履歴がコミット済みなのに pin が NULL に消されている場合、更新コミットで
    // pin を「修復」することはできず拒否され、ヘッド・ジャーナル・参照は変わらないこと。
    @Test
    void pinNullWithCommittedActivationHistoryCannotBeRepairedByRenewal() throws Exception {
        commit(0);
        commit(1);
        jdbc.update("UPDATE ma_runtime_binding SET first_activation_journal_revision = NULL");
        var before = head();
        assertThatThrownBy(() -> commit(2)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("csi_original_activation_unavailable"));
        assertThat(pin()).isNull();
        assertThat(head()).isEqualTo(before);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref", Integer.class)).isEqualTo(3);
    }

    // 【補足】検証内容: 最初のアクティベーションより前に、この binding で既に完了（SETTLED）・認可済みのツール実行が存在する場合、
    // 最初の pin は拒否され、インストール用リソースもロールバックされること（想定外の過去の実行がある状態を信用しない）。
    @Test
    void priorTerminalAuthorizationRefusesFirstPinAndRollsBackInstallResource() throws Exception {
        commit(0);
        var historical = ToolExecutionRecord.prepared("prior-call", "prior-key", "owned-legacy-binding", 1,
                sessionId, sessionId, "prior-turn", "prior-tool", "sha256:" + "c".repeat(64), Map.of("dispatchMode", "deferred", "sessionId", sessionId,
                        "promptId", "prior-turn", "callId", "prior-tool", "argsDigest", "sha256:" + "c".repeat(64)));
        executions.findOrCreate(historical);
        jdbc.update(
                "UPDATE ma_tool_execution SET binding_id = ?, execution_state = 'SETTLED',"
                        + " execution_status = 'success', dispatch_generation = 1,"
                        + " authorized_dispatch_generation = 1, authorized_binding_version = ?", binding.getBindingId(), binding.getVersion());
        var before = head();
        assertThatThrownBy(() -> commit(1)).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("csi_original_activation_unavailable"));
        assertThat(pin()).isNull();
        assertThat(head()).isEqualTo(before);
        assertThat(bindings.findById(binding.getBindingId()).getVersion()).isEqualTo(binding.getVersion());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref", Integer.class)).isEqualTo(2);
    }

    // 【補足】binding の pin（最初のアクティベーションを含むジャーナルリビジョン）を返す。未設定なら null。
    private Long pin() {
        return jdbc.queryForObject(
                "SELECT first_activation_journal_revision FROM ma_runtime_binding WHERE binding_id"
                        + " = ?",
                Long.class, binding.getBindingId());
    }

    // 【補足】セッションヘッドの全行（比較用）。
    private List<Map<String, Object>> head() {
        return jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head");
    }

    // 【補足】検証内容: Hosted 版の実際の生成コード（extracted producer）が出力したバイト列を、終端の解放コミット以外すべて受け入れ、
    // 再実行は全テーブルを変えないこと。各観測の終端状態は completed で、旧形式の daemonPromptId を含まない。終端の解放コミットは拒否される。
    @Test
    void hostedTextConversationAcceptsActualExtractedProducerBytesAndExactReplay() throws Exception {
        ready();
        int terminalRelease = nativeFixture.path("commits").size() - 1;
        for (int index = 2; index < terminalRelease; index++) {
            assertThat(commit(index).replayed()).isFalse();
        }
        var before = allRows();
        for (int index = 0; index < terminalRelease; index++) {
            assertThat(commit(index).replayed()).isTrue();
        }
        assertThat(allRows()).isEqualTo(before);
        for (JsonNode observation : nativeFixture.path("observations")) {
            assertThat(observation.path("terminal").path("systemPayload").path("state").textValue()).isEqualTo("completed");
            assertThat(observation.path("terminal").has("daemonPromptId")).isFalse();
        }
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(terminalRelease).path("request"));
    }

    // 【補足】検証内容: 診断情報（モデルのリクエスト統計など）を含むコミットを受け入れると、ヘッドの storage_version が 3 に上がり、
    // 診断の統計（リクエスト総数 2）が読み出せること。再実行は全テーブルを変えない。
    @Test
    void hostedTextConversationDiagnosticsCommitsPromoteStorageAndKeepExactReplay() throws Exception {
        ready();
        int terminalRelease = nativeFixture.path("commits").size() - 1;
        for (int index = 2; index < terminalRelease; index++) {
            assertThat(commit(index).replayed()).isFalse();
        }
        assertThat(jdbc.queryForObject("SELECT storage_version FROM ma_session_head", Integer.class)).isEqualTo(3);
        var diagnostics = new JdbcManagedExtensionRecordStore(jdbc).findModelDiagnostics("tenant", sessionId);
        assertThat(diagnostics.statistics()).isNotNull();
        assertThat(diagnostics.statistics().at("/totals/requests/total").asInt()).isEqualTo(2);
        var before = allRows();
        for (int index = 0; index < terminalRelease; index++) {
            assertThat(commit(index).replayed()).isTrue();
        }
        assertThat(allRows()).isEqualTo(before);
    }

    // 【補足】検証内容: 旧プロファイルのセッションでは、診断情報を含む最初のコミットで storage_version の引き上げが拒否され、
    // 全テーブルが変わらないこと。生成物に診断情報が 1 つも無ければ、それ自体をテスト失敗とする。
    @Test
    void textConversationLegacyProfileRefusesDiagnosticsStoragePromotion() throws Exception {
        ready();
        for (int index = 2; index < nativeFixture.path("commits").size() - 1; index++) {
            JsonNode candidate = nativeFixture.path("commits").get(index).path("request");
            boolean diagnostics = false;
            for (JsonNode resource : candidate.path("resources")) {
                diagnostics |= com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics.KINDS
                        .contains(resource.path("kind").asText());
            }
            if (!diagnostics) {
                commit(index);
                continue;
            }
            assertThat(jdbc.queryForObject("SELECT storage_version FROM ma_session_head", Integer.class)).isEqualTo(1);
            var before = allRows();
            var value = JSON.treeToValue(candidate, ManagedSessionStoreModels.CommitTransactionRequest.class);
            assertThatThrownBy(() -> transaction.execute(status -> journal.commit("tenant", sessionId, token, value)))
                    .isInstanceOf(ManagedAgentException.class).hasMessageContaining("does not admit the requested storage format");
            assertThat(allRows()).isEqualTo(before);
            return;
        }
        throw new AssertionError("The native producer must emit a diagnostics carrier");
    }

    // 【補足】検証内容: 旧形式の終端フィールドを持つ生成物では、ターン決着（settleTurn）のコミットが、
    // リソースのダイジェストが正しくても拒否されること。
    @Test
    void hostedTextConversationRejectsLegacyTerminalFieldsWithValidResourceDigests() throws Exception {
        ready();
        int settlement = 2;
        while (!nativeFixture.path("commits").get(settlement).path("request").path("operation").asText()
                .equals("settleTurn")) {
            assertThat(commit(settlement++).replayed()).isFalse();
        }
        var before = allRows();
        rejectedCommit((ObjectNode) nativeFixture.path("commits").get(settlement).path("request"));
        assertThat(allRows()).isEqualTo(before);
    }

    // 【補足】Node の生成スクリプトを子プロセスで実行し、ネイティブのコミット要求列（native-fixture.json）を作る。
    // 1. 入力 JSON（作業ディレクトリ、能力ダイジェスト、ツールプロファイル、診断の有無、会話モードかなど）を書き出す。
    // 2. テストリソースから生成スクリプト（と会話用モジュール）を一時ディレクトリにコピーする。
    // 3. 会話モードでは設定ファイルや Qwen/OpenAI 関連の環境変数をダミー値で用意し、実在の API に接続しないようにする（OPENAI_BASE_URL は削除）。
    // 4. リポジトリのルートを作業ディレクトリにして node を起動し、30 秒以内に正常終了することを確認する。
    // 5. 生成結果を読み込み、ワーカー ID と書き込み者 ID、セッション ID が想定どおりかを確認する。
    private void generate(boolean conversation, boolean extracted, boolean legacyTerminal, boolean diagnostics) throws Exception {
        Path root = VerificationFixtures.repositoryRoot().toRealPath();
        Path input = directory.resolve("input.json");
        var value = JSON.createObjectNode().put("cwd", request.getScope().getCanonicalCwd())
                .put("capabilityDigest", request.getScope().getCapabilityDigest())
                .put("toolProfile", CsiFilesRetirementProfile.profile(request.getScope())).put("diagnostics", diagnostics);
        value.put("activityDiagnostics", activityDiagnostics);
        if (conversation) {
            value.put("conversation", true);
        }
        if (extracted) {
            value.put("extractedProducer", true);
            value.put("legacyTerminalShape", legacyTerminal);
        }
        value.putObject("sessionKey").put("tenantId", "tenant").put("workspaceId", "workspace").put("sessionId", sessionId);
        JSON.writeValue(input.toFile(), value);
        Path generator = directory.resolve("generator.mjs");
        try (var stream = getClass().getResourceAsStream("/csi-native-activation-generator.mjs")) {
            assertThat(stream).isNotNull();
            Files.copy(stream, generator);
        }
        if (conversation) {
            try (var stream = getClass().getResourceAsStream("/csi-native-text-turns.mjs")) {
                assertThat(stream).isNotNull();
                Files.copy(stream, directory.resolve("csi-native-text-turns.mjs"));
            }
        }
        Path log = directory.resolve("generator.log");
        var builder = new ProcessBuilder("node", generator.toString(), input.toString(), directory.toString())
                .directory(root.toFile()).redirectErrorStream(true).redirectOutput(log.toFile());
        if (conversation) {
            Path settings = directory.resolve("settings");
            Files.createDirectories(settings);
            Files.writeString(directory.resolve("system.json"), "{\"$version\":4}");
            Files.writeString(directory.resolve("defaults.json"), "{\"$version\":4}");
            var env = builder.environment();
            env.put("QWEN_HOME", settings.toString());
            env.put("QWEN_RUNTIME_DIR", directory.resolve("runtime").toString());
            env.put("QWEN_CODE_SYSTEM_SETTINGS_PATH", directory.resolve("system.json").toString());
            env.put("QWEN_CODE_SYSTEM_DEFAULTS_PATH", directory.resolve("defaults.json").toString());
            env.put("OPENAI_API_KEY", "owned-dummy-key");
            env.put("OPENAI_MODEL", "owned-model");
            env.remove("OPENAI_BASE_URL");
        }
        Process process = builder.start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).as("native generator must finish").isTrue();
            assertThat(process.exitValue()).as(Files.readString(log)).isZero();
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            }
        }
        nativeFixture = JSON.readTree(directory.resolve("native-fixture.json").toFile());
        assertThat(nativeFixture.path("workerId").textValue()).isEqualTo(nativeFixture.path("writerId").textValue());
        assertThat(nativeFixture.path("input").path("sessionKey").path("sessionId").textValue()).isEqualTo(sessionId);
    }

    // 【補足】RuntimeBrokerException が指定のエラーコードで投げられることを確認する。
    private static void rejected(Runnable action, String code) {
        assertThatThrownBy(action::run).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo(code));
    }
}
