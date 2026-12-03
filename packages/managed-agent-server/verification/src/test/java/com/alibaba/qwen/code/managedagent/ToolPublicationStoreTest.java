package com.alibaba.qwen.code.managedagent;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedToolResultProjector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRef;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.ALLOCATION;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.CAPTURE_BYTES;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.COMMIT_MARKER;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.WRITER_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.checkpointPayload;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.digest;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.ref;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.resource;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ツール実行結果の「公開（publication）」まわりを H2 上で網羅的に検証する
// 単体〜結合テスト。対象は主に次のクラス（persistence モジュール）。
// - ToolPublicationStore: 公開容量の予約と許可の管理。apply() の operation で
//   reserve（予約）/ renew（延長）/ fence（以後の書き込みを遮断）/ close_not_started（未開始で閉じる）を処理する
// - ToolPublicationDataStore: 出力本体の書き込み。publishSegment（stdout/stderr の断片）、seal（ストリーム封印）、
//   prefix（検証済みの先頭部分の確認）、publishResource（page/manifest などのメタデータ）、
//   finish（終端の結果エンベロープ）、prepareAdmission（ツール結果の受付）、readRange（範囲読み取り）
// - ToolPublicationAdmissionStore: セッションのジャーナルへ tool.receipt（受領記録）をコミットする
// - ManagedToolResultProjector / JdbcManagedToolResultStore: 受領記録を公開 API 向けの成果物（artifact）・
//   公開イベントへ投影（projection）する
// 用語の目安:
// - 生成側（producer）＝ツールを実行するワーカー。公開トークン（PUBLICATION_TOKEN）で認可される
// - 書き込み元（writer）＝セッションのジャーナルを書くエージェント。WRITER_TOKEN で認可される
// - オブジェクトストア（OSS 等）にバイト列、DB（ma_output_capture / ma_resource / ma_operation）に
//   カタログとして長さ・ダイジェスト・状態を保存し、読み出し時に再検証して破損を検知したら隔離（quarantine）する
// 前提データ（セッション、ジャーナル、実行記録、ランタイムの束縛など）は PublicationJournalFixture.java が作る。
// また apiFixture() / largeApiFixture() は他のテスト（ManagedArtifactApiIntegrationTest 等）からも
// 共有フィクスチャとして呼ばれる。
class ToolPublicationStoreTest {
    private static final String MARKER = COMMIT_MARKER;
    private static final String OTHER_SCOPE =
            ManagedIdentityRefs.publicationScopeRef("tenant-1", "workspace-1", "session-2");
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final ToolPublicationDataStore.VerificationBudget VERIFICATION_BUDGET =
            new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25));
    private PublicationJournalFixture journal;
    private JdbcTemplate jdbc;
    private DataSourceTransactionManager manager;
    private JdbcManagedSessionStore sessions;
    private JdbcManagedToolResultStore publicResults;
    private ManagedAgentStore publicSessions;
    private ManagedAgentProperties projectionProperties;
    private JdbcManagedWorkspaceRegistry publicWorkspaces;
    private ToolPublicationArtifactReader apiReader;
    private Map<String, byte[]> apiObjects;
    private String apiFailNextObject;
    private ToolPublicationDataStore apiPublications;
    private boolean keepApiFixture;
    private boolean quarantineBeforeProjection;
    private JdbcRuntimeBindingRepository bindings;
    private JdbcToolExecutionRepository executions;
    private ToolPublicationStore store;
    private ObjectNode binding;
    private JsonNode checkpoint;

    // 【補足】各テストの前に、テストごとに一意なインメモリ H2 DB を作って全ストアを初期化する。
    @BeforeEach
    void setup() {
        initialize(publicationDataSource());
    }

    private void initialize(javax.sql.DataSource source) {
        initialize(source, null, false);
    }

    // 【補足】スキーマ作成 → 公開 API 側の投影に使うストア群（publicSessions / publicResults）を作成 →
    // PublicationJournalFixture でセッション・ジャーナル・ツール実行などの前提データを作り、
    // そのフィールドをこのテストクラスのフィールドへコピーする。diagnostics=true なら実行診断付きの版を使う。
    // ワークスペースレジストリは Mockito のモック（このテストでは中身を使わない）。
    private void initialize(javax.sql.DataSource source,
            ToolPublicationObjectStore objects, boolean diagnostics) {
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        projectionProperties = new ManagedAgentProperties();
        projectionProperties.getArtifacts().setEnabled(true);
        publicWorkspaces = org.mockito.Mockito.mock(JdbcManagedWorkspaceRegistry.class);
        publicSessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, java.time.Clock.systemUTC(), events -> {},
                publicWorkspaces, projectionProperties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        publicResults = new JdbcManagedToolResultStore(jdbc, manager, publicSessions);
        journal = diagnostics ? PublicationJournalFixture.createWithExecutionDiagnostics(source, objects, publicResults)
                : PublicationJournalFixture.create(source, objects, publicResults);
        jdbc = journal.jdbc;
        manager = journal.manager;
        sessions = journal.sessions;
        bindings = journal.bindings;
        executions = journal.executions;
        store = journal.store;
        binding = journal.binding;
        checkpoint = journal.checkpoint;
    }

    // 【補足】MySQL 互換モードの H2。LOCK_TIMEOUT=10000 は、並行テストでロック待ちを観測するために
    // 待ち時間を十分長く（10 秒）している。
    javax.sql.DataSource publicationDataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:publication-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        return source;
    }

    // 【補足】別トランザクションがテナント単位のガード（配置ロック runtime_placement と公開ガード
    // output_publication）を FOR UPDATE で握っていても、通常の reserve はそれを待たずに 3 秒以内に完了する
    // ことを検証する。通常の公開はセッション単位のロックだけで済み、テナント全体を直列化しないことの確認。
    @Test
    void localReservationDoesNotWaitForLifecyclePlacementOrThePublicationGuard() throws Exception {
        // An ordinary original publishes below its Session root, without either
        // tenant guard (design 2026-11-04-managed-publication-placement).
        // 通常の原本は自身のセッションルートの下で公開し、どちらのテナントガードも使わない（設計
        // 2026-11-04-managed-publication-placement）。
        try (var pool = Executors.newSingleThreadExecutor()) {
            new TransactionTemplate(manager).executeWithoutResult(status -> {
                JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, "tenant-1");
                jdbc.update("INSERT INTO ma_tenant_guard (tenant_id, guard_domain) VALUES (?, 'output_publication')"
                        + " ON DUPLICATE KEY UPDATE tenant_id = tenant_id", "tenant-1");
                jdbc.queryForList("SELECT tenant_id FROM ma_tenant_guard WHERE guard_domain = 'output_publication' AND tenant_id = ? FOR UPDATE",
                        "tenant-1");
                try {
                    assertThat(pool.submit(() -> reserve()).get(3, java.util.concurrent.TimeUnit.SECONDS)
                            .path("publicationId").asText()).isEqualTo("pub-1");
                } catch (Exception error) {
                    throw new AssertionError("The reservation waited for a tenant guard", error);
                }
            });
        }
    }

    // 【補足】reserve を含むトランザクションがコミットされるまで、Broker 側の 2 行（ランタイム束縛
    // ma_runtime_binding とツール実行 ma_tool_execution）の行ロックを保持し続けることを検証する。
    // 別スレッドの FOR UPDATE が 250ms 待っても取れず、コミット後に取れる。予約の途中で束縛や実行が
    // 変更（解放など）されないようにするためのロック。
    @Test
    void localReservationHoldsBothBrokerRowsUntilThePublicationCommits() throws Exception {
        var reserved = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(3)) {
            var publisher = pool.submit(() -> new TransactionTemplate(manager).execute(status -> {
                JsonNode grant = reserve();
                reserved.countDown();
                try {
                    assertThat(release.await(5, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
                return grant;
            }));
            try {
                assertThat(reserved.await(3, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                var bindingLock = pool.submit(() -> jdbc.queryForList(
                        "SELECT binding_id FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE", "binding-1"));
                var executionLock = pool.submit(() -> jdbc.queryForList(
                        "SELECT execution_call_id FROM ma_tool_execution WHERE execution_call_id = ? FOR UPDATE", "execution-1"));
                for (var contender : List.of(bindingLock, executionLock)) {
                    assertThatThrownBy(() -> contender.get(250, java.util.concurrent.TimeUnit.MILLISECONDS))
                            .isInstanceOf(java.util.concurrent.TimeoutException.class);
                }
                release.countDown();
                assertThat(publisher.get(3, java.util.concurrent.TimeUnit.SECONDS).path("publicationId").asText())
                        .isEqualTo("pub-1");
                assertThat(bindingLock.get(3, java.util.concurrent.TimeUnit.SECONDS)).hasSize(1);
                assertThat(executionLock.get(3, java.util.concurrent.TimeUnit.SECONDS)).hasSize(1);
            } finally {
                release.countDown();
            }
        }
    }

    // 【補足】ランタイム束縛の行ロックを別接続が握っている間 reserve は待たされ、その間に束縛が RELEASED
    // （退役）に変わってコミットされた場合、reserve はロック取得後に束縛を読み直して
    // "Runtime cannot authorize publication" で拒否することを検証する。待つ前に読んだ古い値で許可しないため。
    // キャプチャ行（ma_output_capture）も作られない。
    @Test
    void localReservationRechecksBindingAfterWaitingForRetirement() throws Exception {
        try (var connection = jdbc.getDataSource().getConnection(); var pool = Executors.newSingleThreadExecutor()) {
            connection.setAutoCommit(false);
            bindings.findByIdForUpdate(connection, "binding-1");
            var entered = new CountDownLatch(1);
            var publisher = pool.submit(() -> {
                entered.countDown();
                return reserve();
            });
            try {
                assertThat(entered.await(3, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                assertThatThrownBy(() -> publisher.get(250, java.util.concurrent.TimeUnit.MILLISECONDS))
                        .isInstanceOf(java.util.concurrent.TimeoutException.class);
                try (var statement = connection.prepareStatement("UPDATE ma_runtime_binding"
                        + " SET binding_state = 'RELEASED' WHERE binding_id = ?")) {
                    statement.setBytes(1, "binding-1".getBytes(StandardCharsets.UTF_8));
                    statement.executeUpdate();
                }
                connection.commit();
                assertThatThrownBy(() -> publisher.get(3, java.util.concurrent.TimeUnit.SECONDS))
                        .hasRootCauseMessage("Runtime cannot authorize publication");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isZero();
            } finally {
                connection.rollback();
            }
        }
    }

    // 【補足】以下はテスト用ヘルパー:
    // - memoryData: Map をオブジェクトストア代わりにした ToolPublicationDataStore を作る
    //   （openRange は guard.run() で権限チェックのコールバックを呼んでから範囲を返す）
    // - blockedTerminal / blockedOutcome: キャプチャ失敗（storage_failed）で配信が blocked になる結果の雛形
    // - producerTables: 生成側が触る主要テーブルの全行スナップショット（失敗時に何も変わっていないことの比較用）
    private ToolPublicationDataStore memoryData(Map<String, byte[]> objects) {
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) { objects.putIfAbsent(key, bytes.clone()); }
            @Override
            public InputStream open(String key) { return new ByteArrayInputStream(objects.get(key)); }
            @Override
            public void validateConfiguration() { }
        };
        return new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
    }

    private static JsonNode blockedTerminal() {
        ObjectNode result = JSON.createObjectNode().put("executionStatus", "success");
        result.putArray("responseParts").addObject().put("score", 0.5);
        result.set("capture", JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest"));
        return result;
    }

    private static JsonNode blockedOutcome(JsonNode terminal) {
        ObjectNode outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "blocked").putNull("manifestRef");
        outcome.set("envelope", terminal);
        ObjectNode history = JSON.createObjectNode().put("messageId", UUID.randomUUID().toString())
                .put("timestamp", Instant.now().toString()).put("model", "fixture");
        history.putArray("parts");
        outcome.set("history", history);
        return outcome;
    }

    private Map<String, List<Map<String, Object>>> producerTables() {
        var result = new java.util.TreeMap<String, List<Map<String, Object>>>();
        for (String table : List.of("ma_tenant_guard", "ma_session_head",
                "ma_output_capture", "ma_resource", "ma_operation",
                "ma_resource_ref")) {
            result.put(table, jdbc.queryForList("SELECT * FROM " + table));
        }
        return result;
    }

    // 【補足】予約済みの公開対象（キャプチャ行・束縛 JSON・ランタイム束縛）を 1 項目ずつ改ざんし、fence（apply）と
    // 受付準備（prepareAdmission）が配置ロックを取る前に IllegalArgumentException で拒否することを検証する。
    // @CsvSource の各行は「改ざん内容, 操作」の組で、改ざん内容ごとに期待するエラーメッセージが異なる。
    // 拒否時には配置ガード行が作られず、producerTables() のスナップショットが一切変わらないことも確認する
    // （不正な要求で副作用を残さない）。runtime-* の場合は束縛リポジトリをモックにし、発見時点の束縛を返させる。
    @ParameterizedTest
    @CsvSource({"row-scope,apply", "row-scope,prepare", "binding-key,apply", "binding-key,prepare",
            "binding-id,apply", "binding-id,prepare", "binding-generation,apply", "binding-generation,prepare",
            "digest,apply", "digest,prepare",
            "runtime-tenant,apply", "runtime-tenant,prepare", "runtime-workspace,apply", "runtime-workspace,prepare",
            "runtime-generation,apply", "runtime-generation,prepare",
            "runtime-provisioner,apply", "runtime-provisioner,prepare"})
    void publicationTargetConflictRefusesBeforeChoosingPlacement(String conflict, String operation) {
        reserve();
        if (conflict.startsWith("runtime-")) {
            var discovered = bindings.findById("binding-1");
            var repository = org.mockito.Mockito.mock(JdbcRuntimeBindingRepository.class);
            org.mockito.Mockito.when(repository.findById("binding-1")).thenReturn(discovered);
            org.mockito.Mockito.when(repository.usesDataSource(jdbc.getDataSource())).thenReturn(true);
            store = new ToolPublicationStore(jdbc, manager, sessions, executions, repository,
                    new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        }
        switch (conflict) {
            case "row-scope" -> jdbc.update("UPDATE ma_output_capture SET tenant_id = 'other-tenant'");
            case "binding-key", "binding-id", "binding-generation" -> {
                ObjectNode changed = binding.deepCopy();
                if ("binding-key".equals(conflict)) {
                    ((ObjectNode) changed.path("sessionKey")).put("tenantId", "other-tenant");
                } else if ("binding-id".equals(conflict)) {
                    changed.put("publicationId", "other-publication");
                } else {
                    changed.put("bindingGeneration", "2");
                }
                jdbc.update("UPDATE ma_output_capture SET binding_json = ?, binding_digest = ?",
                        changed.toString(), ToolPublicationContract.bindingDigest(changed));
            }
            case "digest" -> jdbc.update("UPDATE ma_output_capture SET binding_digest = ?", "b".repeat(64));
            case "runtime-tenant" -> jdbc.update(
                            "UPDATE ma_runtime_binding SET tenant_id ="
                                    + " 'other-tenant'");
            case "runtime-workspace" -> jdbc.update(
                            "UPDATE ma_runtime_binding SET workspace_id ="
                                    + " 'other-workspace'");
            case "runtime-generation" -> jdbc.update("UPDATE ma_runtime_binding SET runtime_generation = 2");
            case "runtime-provisioner" -> jdbc.update("UPDATE ma_runtime_binding SET provisioner_kind = ?",
                    "ssh-process");
            default -> throw new AssertionError("Unexpected target conflict");
        }
        jdbc.update("DELETE FROM ma_tenant_guard WHERE guard_domain = 'runtime_placement'");
        var before = producerTables();
        assertThatThrownBy(() -> new TransactionTemplate(manager).execute(status -> {
            try {
                if ("apply".equals(operation)) {
                    return store.apply(request("fence"), WRITER_TOKEN, null);
                }
                return memoryData(new java.util.HashMap<>()).prepareAdmission(binding.path("sessionKey"), "pub-1",
                        "writer-1", 1, WRITER_TOKEN, JSON.createObjectNode().put("schemaVersion", 1));
            } catch (RuntimeException failure) {
                assertThat(jdbc.queryForList(
                                                                                "SELECT " + ManagedSchemaProjection.TENANT_GUARD.columns() + " FROM ma_tenant_guard WHERE guard_domain = 'runtime_placement'")).isEmpty();
                assertThat(producerTables()).usingRecursiveComparison().isEqualTo(before);
                throw failure;
            }
        })).isInstanceOf(IllegalArgumentException.class)
                .hasMessage("digest".equals(conflict) ? "Stored binding is corrupt"
                        : conflict.startsWith("runtime-") ? "Original persisted Runtime scope conflicts"
                        : "binding-generation".equals(conflict) ? "Broker execution identity conflicts"
                        : "Publication scope conflicts");
        assertThat(jdbc.queryForList(
                                "SELECT " + ManagedSchemaProjection.TENANT_GUARD.columns() + " FROM ma_tenant_guard WHERE guard_domain = 'runtime_placement'")).isEmpty();
        assertThat(producerTables()).usingRecursiveComparison().isEqualTo(before);
    }

    // 【補足】配置ガード行を削除し公開セッションも無い状態で reserve しても、配置ガード行を再作成せずに
    // OPEN で予約できる（2 回目も同じ）ことを検証する。
    @Test
    void newOrdinaryReservationDoesNotRecreatePlacementWhenPublicSessionIsMissing() {
        // An ordinary original publishes below its Session root, without
        // placement (design 2026-11-04-managed-publication-placement).
        // 通常の原本は自身のセッションルートの下で公開し、配置ロックを使わない（設計
        // 2026-11-04-managed-publication-placement）。
        jdbc.update("DELETE FROM ma_tenant_guard WHERE guard_domain = 'runtime_placement'");
        assertThat(jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION.columns() + " FROM ma_session WHERE session_kind = 'PUBLIC'")).isEmpty();
        assertThat(reserve().path("state").asText()).isEqualTo("OPEN");
        assertThat(jdbc.queryForList(
                                "SELECT tenant_id FROM ma_tenant_guard WHERE guard_domain ="
                                        + " 'runtime_placement'")).isEmpty();
        assertThat(reserve().path("state").asText()).isEqualTo("OPEN");
    }

    // 【補足】finish に渡した終端エンベロープのバイト列が、Jackson で再シリアライズされた形ではなく送信された
    // そのままの形でダイジェスト計算されることを検証する。例: 制御文字のエスケープ \u000b（小文字）は Jackson では
    // \u000B（大文字）になる。バイト列が変わるとダイジェスト照合が壊れるため、送信バイトを保存する必要がある。
    // このテストではオブジェクトストアへの読み書きが起きない（小さい結果は DB に直接保存される【推測】）。
    @Test
    void finishPreservesTheSubmittedTerminalBytes() {
        reserve();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) { throw new AssertionError("Unexpected OSS write"); }

            @Override
            public InputStream open(String key) { throw new AssertionError("Unexpected OSS read"); }

            @Override
            public void validateConfiguration() { }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest");
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts").add("\b\u000b\u001f");
        envelope.set("capture", capture);
        String jackson = envelope.toString();
        String submitted = jackson.replace("\\u000B", "\\u000b").replace("\\u001F", "\\u001f");
        assertThat(submitted).isNotEqualTo(jackson);
        byte[] bytes = submitted.getBytes(StandardCharsets.UTF_8);
        JsonNode receipt = verified(data).finish(binding.get("sessionKey"), "pub-1", PUBLICATION_TOKEN,
                "finish-raw", bytes);
        assertThat(receipt.path("terminal").path("digest").asText()).isEqualTo(digest(submitted));
        assertThat(data.finished(binding.get("sessionKey"), "pub-1", WRITER_TOKEN).path("result"))
                .isEqualTo(envelope);
    }

    // 【補足】オブジェクトストアへの最初の書き込みが失敗すると、元の操作が RETRYABLE として観測できることを検証する。
    // 同じ操作 ID で再送しても「元のオブジェクト書き込みが未解決」として拒否され、書き込みは 1 回のまま。
    // OBJECT_PUT 操作の状態は UNKNOWN（書けたかどうか不明）になる。結果不明の書き込みを二重に行わないため。
    @Test
    void failedObjectWriteExposesRetryableOriginalOperation() {
        reserve();
        Map<String, byte[]> objects = new java.util.HashMap<>();
        java.util.concurrent.atomic.AtomicInteger writes = new java.util.concurrent.atomic.AtomicInteger();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                if (writes.incrementAndGet() == 1) {
                    throw new IllegalStateException("temporary object-store failure");
                }
                objects.putIfAbsent(key, bytes.clone());
            }

            @Override
            public InputStream open(String key) {
                return new ByteArrayInputStream(objects.get(key));
            }

            @Override
            public void validateConfiguration() { }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        byte[] bytes = "retry".getBytes(StandardCharsets.UTF_8);
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "original-operation", "stdout", 0, bytes, digest("retry")))
                .hasMessageContaining("temporary object-store failure");
        assertThat(data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "original-operation")
                .path("state").asText()).isEqualTo("RETRYABLE");
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "original-operation", "stdout", 0, bytes, digest("retry")))
                .hasMessageContaining("original object write is unresolved");
        assertThat(writes.get()).isEqualTo(1);
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'OBJECT_PUT'", String.class))
                .isEqualTo("UNKNOWN");
    }

    // 【補足】書き込み中に期限切れになった操作を、別インスタンス（replacement）が回復（recoverOperation）できることを
    // 検証する。terminal=true は finish、false は publishSegment の場合。
    // 1. 1 つ目のインスタンスでオブジェクト書き込みを途中で止め、DB 上で期限を過去にする → EXPIRED
    // 2. replacement が回復すると RETRYABLE になり、回復期限はサイズに応じた猶予付きで一度だけ設定される
    // 3. 別の操作 ID や異なるバイト列での再送は拒否、同じ内容なら完了し OBJECT_PUT は RETURNED
    // 4. 止めていた元の書き込みを再開させると ManagedAgentException で失敗（古い処理者は結果を確定できない）
    // 5. バイト数・リソース行・元の期限・使用量（quota）は回復の前後で変わらず、オブジェクトも 1 個だけ
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void recoversExpiredCandidatesWithoutChangingBytesQuotaOrOriginalDeadline(boolean terminal) throws Exception {
        reserve();
        Map<String, byte[]> objects = new java.util.concurrent.ConcurrentHashMap<>();
        CountDownLatch written = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        var writes = new java.util.concurrent.atomic.AtomicInteger();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                objects.putIfAbsent(key, bytes.clone());
                if (writes.incrementAndGet() == 1) {
                    written.countDown();
                    try {
                        if (!release.await(10, java.util.concurrent.TimeUnit.SECONDS)) {
                            throw new IllegalStateException("Test writer did not resume");
                        }
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(error);
                    }
                }
            }

            @Override
            public InputStream open(String key) { return new ByteArrayInputStream(objects.get(key)); }

            @Override
            public void validateConfiguration() { }
        };
        var recoveryBudget = new ToolPublicationDataStore.VerificationBudget(256, Duration.ofMinutes(25));
        var first = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), recoveryBudget);
        var replacement = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), recoveryBudget);
        JsonNode key = binding.get("sessionKey");
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest");
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts").add("x".repeat(100_000));
        envelope.set("capture", capture);
        byte[] bytes = terminal ? envelope.toString().getBytes(StandardCharsets.UTF_8)
                : "abc".getBytes(StandardCharsets.UTF_8);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var old = pool.submit(() -> terminal
                    ? first.finish(key, "pub-1", PUBLICATION_TOKEN, "original", bytes)
                    : first.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "original", "stdout", 0, bytes, null));
            try {
                assertThat(written.await(10, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                jdbc.update(
                        "UPDATE ma_operation SET deadline = (" + ManagedSchemaTime.SQL_NOW + " + -1000) WHERE operation_id = 'original'");
                var originalDeadline = jdbc.queryForObject(
                                "SELECT deadline FROM ma_operation WHERE operation_kind IN"
                                        + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND"
                                        + " operation_id = 'original'", java.sql.Timestamp.class);
                var before = jdbc.queryForMap(
                                "SELECT capture_object_key AS object_key, resource_id, byte_length,"
                                    + " sha256, operation_id FROM ma_resource WHERE publication_id"
                                    + " = 'pub-1'");
                assertThat(replacement.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "original")
                        .path("state").asText()).isEqualTo("EXPIRED");
                JsonNode expiredReplay = terminal
                        ? replacement.finish(key, "pub-1", PUBLICATION_TOKEN, "original", bytes)
                        : replacement.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "original", "stdout", 0, bytes, null);
                assertThat(expiredReplay.path("state").asText()).isEqualTo("EXPIRED");
                var recoveryStarted = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW + "", java.sql.Timestamp.class);
                assertThat(replacement.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "original")
                        .path("state").asText()).isEqualTo("RETRYABLE");
                var recoveryFinished = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, java.sql.Timestamp.class);
                var recoveryDeadline = jdbc.queryForObject(
                                "SELECT recovery_deadline FROM ma_operation WHERE operation_kind IN"
                                        + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND"
                                        + " operation_id = 'original'", java.sql.Timestamp.class);
                long recoveryWindowMillis = Duration.ofMinutes(2)
                        .plusSeconds(terminal ? (bytes.length + 255L) / 256 : 0).toMillis();
                assertThat(recoveryDeadline.getTime()).isBetween(
                        recoveryStarted.getTime() / 1000 * 1000 + recoveryWindowMillis,
                        recoveryFinished.getTime() + recoveryWindowMillis);
                replacement.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "original");
                assertThat(jdbc.queryForObject(
                                        "SELECT recovery_deadline FROM ma_operation WHERE"
                                            + " operation_kind IN ('OUTPUT_UPLOAD',"
                                            + " 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND operation_id"
                                            + " = 'original'", java.sql.Timestamp.class)).isEqualTo(recoveryDeadline);
                assertThatThrownBy(() -> {
                    if (terminal) {
                        verified(replacement).finish(key, "pub-1", PUBLICATION_TOKEN, "other", bytes);
                    } else {
                        verified(replacement).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "other", "stdout", 0, bytes, null);
                    }
                }).isInstanceOf(IllegalArgumentException.class);
                byte[] changed = bytes.clone();
                changed[changed.length - 2] = 'y';
                assertThatThrownBy(() -> {
                    if (terminal) {
                        ObjectNode other = envelope.deepCopy().put("executionStatus", "error");
                        verified(replacement).finish(key, "pub-1", PUBLICATION_TOKEN, "original",
                                other.toString().getBytes(StandardCharsets.UTF_8));
                    } else {
                        verified(replacement).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "original", "stdout", 0, changed, null);
                    }
                }).isInstanceOf(IllegalArgumentException.class);
                JsonNode recovered = terminal
                        ? verified(replacement).finish(key, "pub-1", PUBLICATION_TOKEN, "original", bytes)
                        : verified(replacement).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "original", "stdout", 0, bytes, null);
                assertThat(writes).hasValue(1);
                assertThat(jdbc.queryForObject(
                                        "SELECT state FROM ma_operation WHERE operation_kind ="
                                                + " 'OBJECT_PUT'",
                        String.class)).isEqualTo("RETURNED");
                release.countDown();
                assertThatThrownBy(() -> old.get(10, java.util.concurrent.TimeUnit.SECONDS))
                        .hasCauseInstanceOf(ManagedAgentException.class);
                JsonNode receipt = terminal
                        ? verified(replacement).finish(key, "pub-1", PUBLICATION_TOKEN, "original", bytes)
                        : verified(replacement).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "original", "stdout", 0, bytes, null);
                assertThat(receipt).isEqualTo(recovered);
                assertThat(writes).hasValue(1);
                assertThat(replacement.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "original")
                        .path("receipt")).isEqualTo(receipt);
                assertThat(jdbc.queryForMap(
                                        "SELECT capture_object_key AS object_key, resource_id,"
                                            + " byte_length, sha256, operation_id FROM ma_resource"
                                            + " WHERE publication_id = 'pub-1'")).isEqualTo(before);
                assertThat(jdbc.queryForObject(
                                        "SELECT deadline FROM ma_operation WHERE operation_kind IN"
                                            + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH')"
                                            + " AND operation_id = 'original'", java.sql.Timestamp.class)).isEqualTo(originalDeadline);
                assertThat(objects).hasSize(1);
                String category = terminal ? "producer" : "capture";
                assertThat(jdbc.queryForObject("SELECT " + category + "_used_bytes FROM ma_output_capture"
                        + " WHERE publication_id = 'pub-1'", Long.class)).isEqualTo((long) bytes.length);
                if (terminal) {
                    assertThat(replacement.finished(key, "pub-1", WRITER_TOKEN).path("result")).isEqualTo(envelope);
                } else {
                    verified(replacement).seal(key, "pub-1", PUBLICATION_TOKEN, "seal-after-recovery", "stdout", 1,
                            bytes.length, ToolPublicationContract.sha256(bytes));
                }
            } finally {
                release.countDown();
            }
        }
    }

    // 【補足】オブジェクト書き込みが止まっている間に、操作の期限（deadline、expired=true）または処理権の期限
    // （claim_until、expired=false）が切れた場合の扱いを検証する。前者は EXPIRED（回復が必要）、後者は RETRYABLE。
    // 止めていた書き込みは対応するエラーコードで失敗し、リソースは CANDIDATE（候補）のまま残る。
    // その後、同じ操作を再実行すると候補を再利用して完了し、バイト数・使用量・オブジェクト数は増えない。
    @ParameterizedTest
    @CsvSource({"false,false", "false,true", "true,false", "true,true"})
    void resumesHeldWriteAfterDeadlineOrClaimExpiry(boolean terminal, boolean expired) throws Exception {
        reserve();
        var objects = new java.util.concurrent.ConcurrentHashMap<String, byte[]>();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                objects.putIfAbsent(key, bytes.clone());
                entered.countDown();
                try {
                    if (!release.await(10, java.util.concurrent.TimeUnit.SECONDS)) {
                        throw new IllegalStateException("Held writer timed out");
                    }
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }

            @Override
            public InputStream open(String key) {
                return new ByteArrayInputStream(objects.get(key));
            }

            @Override
            public void validateConfiguration() { }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest");
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts").add("x".repeat(100_000));
        envelope.set("capture", capture);
        byte[] bytes = terminal ? envelope.toString().getBytes(StandardCharsets.UTF_8)
                : "abc".getBytes(StandardCharsets.UTF_8);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var old = pool.submit(() -> terminal
                    ? data.finish(key, "pub-1", PUBLICATION_TOKEN, "held", bytes)
                    : data.publishSegment(key, "pub-1", PUBLICATION_TOKEN, "held", "stdout", 0, bytes, null));
            try {
                assertThat(entered.await(10, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                String column = expired ? "deadline" : "claim_until";
                jdbc.update("UPDATE ma_operation SET " + column
                        + " = (" + ManagedSchemaTime.SQL_NOW + " + -1000) WHERE operation_id = 'held'");
                assertThat(data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "held").path("state").asText())
                        .isEqualTo(expired ? "EXPIRED" : "RETRYABLE");
                var candidate = jdbc.queryForMap(
                                "SELECT capture_object_key AS object_key, resource_id, byte_length,"
                                        + " sha256 FROM ma_resource WHERE publication_id ="
                                        + " 'pub-1'");
                release.countDown();
                assertThatThrownBy(() -> old.get(10, java.util.concurrent.TimeUnit.SECONDS))
                        .satisfies(error -> {
                            assertThat(error.getCause()).isInstanceOf(ManagedAgentException.class);
                            assertThat(((ManagedAgentException) error.getCause()).getCode()).isEqualTo(expired
                                    ? "managed_tool_publication_operation_expired"
                                    : "managed_tool_publication_claim_expired");
                        });
                assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource"
                        + " WHERE publication_id = 'pub-1'", String.class)).isEqualTo("CANDIDATE");
                if (expired) {
                    data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "held");
                }
                JsonNode receipt = terminal ? verified(data).finish(key, "pub-1", PUBLICATION_TOKEN, "held", bytes)
                        : verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "held", "stdout", 0, bytes, null);
                assertThat(data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "held").path("receipt"))
                        .isEqualTo(receipt);
                assertThat(jdbc.queryForMap(
                                        "SELECT capture_object_key AS object_key, resource_id,"
                                                + " byte_length, sha256 FROM ma_resource WHERE"
                                                + " publication_id = 'pub-1'")).isEqualTo(candidate);
                String category = terminal ? "producer" : "capture";
                assertThat(jdbc.queryForObject("SELECT " + category + "_used_bytes FROM ma_output_capture"
                        + " WHERE publication_id = 'pub-1'", Long.class)).isEqualTo((long) bytes.length);
                assertThat(objects).hasSize(1);
            } finally {
                release.countDown();
            }
        }
    }

    // 【補足】回復できない場合を検証する。
    // - prefix（読み取り専用の確認操作）は期限切れになっても回復できない
    // - 誤ったトークンでは回復できない
    // - fence 済みの公開では候補の回復もできず、状態は EXPIRED のまま
    // fence は生成側の書き込みを以後すべて遮断する操作なので、回復で書き込みを再開させてはならない。
    @Test
    void expiredPrefixRemainsExpiredAndFencedPublicationCannotRecover() {
        reserve();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) { throw new IllegalStateException("lost PUT reply"); }

            @Override
            public InputStream open(String key) { throw new AssertionError("Unexpected read"); }

            @Override
            public void validateConfiguration() { }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "candidate", "stdout", 0, new byte[] {1}, null)).hasMessageContaining("lost PUT reply");
        verified(data).prefix(key, "pub-1", PUBLICATION_TOKEN, "prefix", "stderr");
        jdbc.update("UPDATE ma_operation SET deadline = (" + ManagedSchemaTime.SQL_NOW + " + -1000), state = 'PENDING'");
        assertThatThrownBy(() -> data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "prefix"))
                .hasMessageContaining("prefix cannot be recovered");
        assertThatThrownBy(() -> data.recoverOperation(key, "pub-1", "wrong-token", "candidate"))
                .isInstanceOf(RuntimeException.class);
        store.apply(request("fence"), WRITER_TOKEN, null);
        assertThatThrownBy(() -> data.recoverOperation(key, "pub-1", PUBLICATION_TOKEN, "candidate"))
                .isInstanceOf(RuntimeException.class);
        assertThat(data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "candidate")
                .path("state").asText()).isEqualTo("EXPIRED");
    }

    // 【補足】64KiB を超える大きなツール結果（blocked）が、DB にインラインで持たずオブジェクトストア上の検証済み
    // オブジェクトとして受付・コミットされることを検証する。ambient=true は外側のトランザクション内で呼ぶ場合。
    // - JDBC 接続を動的プロキシ（java.lang.reflect.Proxy）で包み、実行 SQL からテナントガード取得を記録する。
    //   外側トランザクション内でも通常の受領記録はガードを取らない（lockOrder が空）
    // - 統計（activity statistics）がセッションレコード削除後の再構築でも同じになり、その際オブジェクトを読み直さない
    // - 同じ内容の再送は同じ受領記録を返し、内容が違えば拒否
    // - 公開側の投影は execution_status=error、delivery_status=blocked 等になる
    // - オブジェクトを破損させると読み取りが verification で失敗し、キャプチャ全体が隔離される
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void commitsLargeBlockedOutcomeThroughVerifiedCatalogObject(boolean ambient) {
        List<String> lockOrder = new java.util.ArrayList<>();
        Map<String, byte[]> objects = new java.util.HashMap<>();
        var objectReads = new java.util.concurrent.atomic.AtomicInteger();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                objects.putIfAbsent(key, bytes.clone());
            }

            @Override
            public InputStream open(String key) {
                objectReads.incrementAndGet();
                return new ByteArrayInputStream(objects.get(key));
            }

            @Override
            public void validateConfiguration() {
            }
        };
        initialize(new DelegatingDataSource(publicationDataSource()) {
            @Override
            public Connection getConnection() throws SQLException {
                Connection connection = super.getConnection();
                return (Connection) Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {Connection.class},
                        (proxy, method, args) -> {
                            try {
                                Object result = method.invoke(connection, args);
                                if (!method.getName().equals("prepareStatement")
                                        || !(result instanceof PreparedStatement statement)) {
                                    return result;
                                }
                                String sql = (String) args[0];
                                return Proxy.newProxyInstance(getClass().getClassLoader(),
                                        new Class<?>[] {PreparedStatement.class}, (prepared, call, values) -> {
                                            if (call.getName().startsWith("execute")) {
                                                if (sql.startsWith(
                                                                                "INSERT INTO"
                                                                                    + " ma_tenant_guard") && sql.contains("'runtime_placement'")) {
                                                    lockOrder.add("placement");
                                                } else if (sql.startsWith(
                                                                                "INSERT INTO"
                                                                                    + " ma_tenant_guard") && sql.contains("'output_publication'")) {
                                                    lockOrder.add("retention");
                                                }
                                            }
                                            try {
                                                return call.invoke(statement, values);
                                            } catch (InvocationTargetException failure) {
                                                throw failure.getCause();
                                            }
                                        });
                            } catch (InvocationTargetException failure) {
                                throw failure.getCause();
                            }
                        });
            }
        }, bucket, true);
        reserve();
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest");
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "error");
        envelope.putArray("responseParts").add("x".repeat(100_000));
        envelope.set("capture", capture);
        verified(data).finish(key, "pub-1", PUBLICATION_TOKEN, "large-finish",
                envelope.toString().getBytes(StandardCharsets.UTF_8));
        ObjectNode outcome = JSON.createObjectNode().put("schemaVersion", 1)
                .put("decision", "blocked").putNull("manifestRef");
        outcome.set("envelope", envelope);
        ObjectNode history = JSON.createObjectNode()
                .put("messageId", "11111111-1111-4111-8111-111111111111")
                .put("timestamp", "2026-09-28T00:00:00Z").put("model", "test");
        history.putArray("parts").addObject().put("text", "Shell capture unavailable");
        outcome.set("history", history);
        JsonNode admission = data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome);
        assertThat(admission.path("byteLength").asLong()).isGreaterThan(64 * 1024);
        ObjectNode receiptPayload = JSON.createObjectNode().put("executionCallId", "execution-1")
                .put("historyRevision", journal.sequence + 1).putNull("resultRef");
        receiptPayload.set("toolOutcomeRef", admission);
        receiptPayload.putArray("resources");
        String records = event(journal.sequence + 1, "tool.receipt", receiptPayload) + MARKER;
        var commit = new ManagedSessionStoreModels.CommitTransactionRequest("workspace-1", "writer-1", 1,
                journal.revision, journal.sequence, "transaction-large", "recordToolResult", "execution-1",
                admission.path("digest").asText(), journal.sequence + 1, journal.sequence + 1, 1,
                digest(records), journal.commitDigest, digest(records), 1, null, 2,
                Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)),
                digest(records), List.of(new ManagedSessionStoreModels.CommitResource(
                        admission.path("resourceId").asText(), "managed-tool-outcome", 1,
                        admission.path("byteLength").asLong(), admission.path("digest").asText(), null)));
        var admissions = new ToolPublicationAdmissionStore(jdbc, manager, sessions, data);
        lockOrder.clear();
        JsonNode receipt = ambient ? new TransactionTemplate(manager).execute(status ->
                admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit))
                : admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit);
        assertThat(receipt.path("decision").asText()).isEqualTo("blocked");
        if (ambient) {
            // An ordinary receipt takes neither tenant guard (designs
            // 2026-11-04-managed-publication-tenant-guards and -placement).
            // 通常の受領記録はどちらのテナントガードも取得しない（設計
            // 2026-11-04-managed-publication-tenant-guards および -placement）。
            assertThat(lockOrder).isEmpty();
        }
        var diagnostics = new JdbcManagedExtensionRecordStore(jdbc);
        JsonNode statistics = diagnostics.findActivityStatistics("tenant-1", "session-1").deepCopy();
        assertThat(statistics.path("tools").path("requested").asLong()).isEqualTo(1);
        assertThat(statistics.path("coverageReasons")).contains(JSON.getNodeFactory().textNode("receipt_outcome_not_inline"));
        assertThat(jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", byte[].class,
                "tenant-1", "session-1", admission.path("resourceId").asText())).isNull();
        int readsBeforeRebuild = objectReads.get();
        new TransactionTemplate(manager).executeWithoutResult(status -> {
            jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'SESSION_RECORD' AND tenant_id = ? AND session_id = ?", "tenant-1", "session-1");
            jdbc.update("DELETE FROM ma_session_record WHERE tenant_id = ? AND session_id = ?", "tenant-1", "session-1");
        });
        sessions.acquireWriter("tenant-1", "session-1", WRITER_TOKEN,
                new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer-1", 300000L));
        assertThat(diagnostics.findActivityStatistics("tenant-1", "session-1")).isEqualTo(statistics);
        assertThat(objectReads.get()).isEqualTo(readsBeforeRebuild);
        var changedReplay = new ManagedSessionStoreModels.CommitTransactionRequest("workspace-1", "writer-1", 1,
                journal.revision, journal.sequence, "different-transaction", "recordToolResult", "execution-1",
                admission.path("digest").asText(), journal.sequence + 1, journal.sequence + 1, 1,
                digest(records), journal.commitDigest, digest(records), 1, null, 2,
                Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)),
                digest(records), commit.resources());
        assertThatThrownBy(() -> admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, changedReplay))
                .hasMessageContaining("different content");
        JsonNode replay = ambient ? new TransactionTemplate(manager).execute(status ->
                admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit))
                : admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit);
        assertThat(replay).isEqualTo(receipt);
        assertThat(sessions.readResource("tenant-1", "workspace-1", "session-1",
                admission.path("resourceId").asText(), WRITER_TOKEN).bytes())
                .isEqualTo(outcome.toString().getBytes(StandardCharsets.UTF_8));
        JsonNode blockedPublic = projectPublicReceipt(data);
        assertThat(blockedPublic.path("execution_status").asText()).isEqualTo("error");
        assertThat(blockedPublic.path("capture_status").asText()).isEqualTo("unavailable");
        assertThat(blockedPublic.path("delivery_status").asText()).isEqualTo("blocked");
        assertThat(blockedPublic.path("reason_code").asText()).isEqualTo("storage_failed");
        assertThat(blockedPublic.path("upstream_truncated").isNull()).isTrue();
        assertThat(blockedPublic.path("artifacts")).isEmpty();
        String objectKey = jdbc.queryForObject("SELECT capture_object_key FROM ma_resource"
                + " WHERE slot_key = 'admission'", String.class);
        assertThat(objectKey).isEqualTo("managed-tool-results/tenant-1/workspace-1/session-1/pub-1/admission");
        String terminalObjectKey = jdbc.queryForObject("SELECT capture_object_key FROM ma_resource"
                + " WHERE slot_key = 'terminal'", String.class);
        assertThat(terminalObjectKey).isEqualTo("managed-tool-results/tenant-1/workspace-1/session-1/pub-1/terminal");
        objects.get(objectKey)[0] = 'z';
        assertThatThrownBy(() -> sessions.readResource("tenant-1", "workspace-1", "session-1",
                admission.path("resourceId").asText(), WRITER_TOKEN)).hasMessageContaining("verification");
        assertThat(jdbc.queryForObject("SELECT is_quarantined FROM ma_output_capture"
                + " WHERE publication_id = 'pub-1'", Boolean.class)).isTrue();
        assertThatThrownBy(() -> sessions.readResource("tenant-1", "workspace-1", "session-1",
                admission.path("resourceId").asText(), WRITER_TOKEN)).hasMessageContaining("verification");
    }

    // 【補足】出力公開の一連の流れ（このファイルで最も大きいテスト）を、@ValueSource の damage ごとに検証する。
    // 1. publishSegment で stdout の断片を公開。同じ操作の再送は同じ結果（入力配列を後から書き換えても保存済みは不変）
    // 2. prefix / seal（封印）。封印後の追加や、同じ位置への異なる内容は拒否
    // 3. page（断片一覧）と manifest（結果全体の目録）を publishResource で公開し、finish で終端結果を記録
    // 4. fence 後も finished() で結果を読める。prepareAdmission → commitReceipt でジャーナルに tool.receipt を記録
    // 5. verifyReceipt でトークン・シーケンス・実行 ID の不一致を拒否
    // 6. damage に応じてページ/断片/封印情報を欠落・破損させ、受領記録の検証が失敗することを確認
    // 7. intact の場合は readRange の範囲チェック、公開側の投影（preview・artifact 一覧のページング）、
    //    公開読み取りの途中で権限が取り消された場合の中断、破損検知時の QUARANTINED 化を確認
    // keepApiFixture=true のときは途中で return し、作った状態を apiFixture() 経由で他テストに提供する。
    // large-segment / large-content は数 MB の大きな出力、partial は一部欠損（blocked）の場合。
    @ParameterizedTest
    @ValueSource(strings = {"intact", "large-segment", "large-content", "partial", "missing-page", "corrupt-page", "missing-segment",
            "corrupt-segment", "missing-empty-seal"})
    void publishesImmutableSegmentAndResourceUnderOriginalAuthorization(String damage) {
        boolean partial = "partial".equals(damage);
        boolean contentBody = "large-content".equals(damage);
        boolean large = "large-segment".equals(damage) || contentBody;
        String segmentText = contentBody ? "abc".repeat(700_000) : large ? "abc".repeat(1024 * 1024) : "abc";
        int segmentLength = segmentText.length();
        if (large) {
            store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                    new ToolPublicationStore.Capacity(16 * 1024 * 1024, 64 * 1024 * 1024, 64 * 1024 * 1024, 10));
            store.apply(request("reserve").put("captureBytes", segmentLength), WRITER_TOKEN, PUBLICATION_TOKEN);
        } else {
            reserve();
        }
        Map<String, byte[]> objects = new java.util.HashMap<>();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                objects.putIfAbsent(key, bytes.clone());
            }

            @Override
            public InputStream open(String key) {
                if (key.equals(apiFailNextObject)) {
                    apiFailNextObject = null;
                    throw new IllegalStateException("storage temporarily unavailable");
                }
                return new ByteArrayInputStream(objects.get(key));
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        String firstSegment = large ? segmentText : "ab";
        byte[] segment = firstSegment.getBytes(StandardCharsets.UTF_8);
        JsonNode first = verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "operation-1", "stdout", 0, segment, digest(firstSegment));
        segment[0] = 'x';
        assertThat(verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "operation-1", "stdout", 0, firstSegment.getBytes(StandardCharsets.UTF_8), digest(firstSegment)))
                .isEqualTo(first);
        assertThat(data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "operation-1")
                .path("receipt")).isEqualTo(first);
        assertThat(objects.values()).singleElement().satisfies(bytes ->
                assertThat(bytes).isEqualTo(firstSegment.getBytes(StandardCharsets.UTF_8)));
        assertThat(verified(data).prefix(key, "pub-1", PUBLICATION_TOKEN, "operation-prefix", "stdout")
                .path("byteLength").asLong()).isEqualTo(firstSegment.length());
        if (!large) {
            verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "operation-second", "stdout", 1,
                    "c".getBytes(StandardCharsets.UTF_8), digest("c"));
        }
        if (!contentBody) {
            assertThat(verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "operation-seal", "stdout", large ? 1 : 2,
                    segmentLength, digest(segmentText)).path("segmentCount").asInt()).isEqualTo(large ? 1 : 2);
        }
        if (!partial) {
            verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "operation-seal-empty", "stderr", 0,
                    0, digest(""));
        }
        assertThat(verified(data).prefix(key, "pub-1", PUBLICATION_TOKEN, "operation-prefix-2", "stdout")
                .path("sealed").asBoolean()).isEqualTo(!contentBody);
        if (!contentBody) {
            assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                    "operation-extra", "stdout", large ? 1 : 2, "x".getBytes(StandardCharsets.UTF_8), null))
                    .hasMessageContaining("sealed");
        }
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "operation-2", "stdout", 0, "abd".getBytes(StandardCharsets.UTF_8), null))
                .hasMessageContaining("conflicts");
        ObjectNode page = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                .put("type", "page").put("captureId", "capture-1")
                .put("streamId", "stdout").put("firstOrdinal", 0).put("offset", 0);
        var pageSegments = page.putArray("segments");
        pageSegments.add(JSON.createObjectNode().put("byteLength", firstSegment.length()).put("digest", digest(firstSegment)));
        if (!large) {
            pageSegments.add(JSON.createObjectNode().put("byteLength", 1).put("digest", digest("c")));
        }
        assertThatThrownBy(() -> verified(data).publishResource(key, "pub-1", PUBLICATION_TOKEN,
                "wrong-page-slot", "page:stdout:1", "managed-tool-result-page",
                page.toString().getBytes(StandardCharsets.UTF_8)))
                .hasMessageContaining("slot conflicts");
        JsonNode ref = verified(data).publishResource(key, "pub-1", PUBLICATION_TOKEN,
                "operation-3", "page:stdout:0", "managed-tool-result-page",
                page.toString().getBytes(StandardCharsets.UTF_8));
        assertThat(data.readResource(key, "pub-1", ref.path("resourceId").asText()))
                .isEqualTo(page.toString().getBytes(StandardCharsets.UTF_8));
        assertThat(jdbc.queryForObject("SELECT capture_used_bytes FROM ma_output_capture",
                Long.class)).isEqualTo((long) segmentLength);
        assertThat(jdbc.queryForObject("SELECT producer_used_bytes FROM ma_output_capture",
                Long.class)).isEqualTo(page.toString().getBytes(StandardCharsets.UTF_8).length);
        ObjectNode manifest = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                .put("type", "manifest").put("tenantId", "tenant-1").put("sessionId", "session-1")
                .put("turnId", "turn-1").put("executionCallId", "execution-1")
                .put("callId", "runtime-call-1")
                .put("invocationDigest", binding.path("reference").path("argsDigest").asText())
                .put("bindingGeneration", "1").put("captureId", "capture-1")
                .put("revision", 1).put("executionStatus", "success").put("exitCode", 0)
                .putNull("signal").put("captureScope", "process_pipes")
                .put("capturePolicy", "complete_required").put("captureStatus", partial ? "partial" : "complete")
                .put("captureReason", partial ? "storage_failed" : null).put("upstreamTruncated", false);
        ObjectNode content = JSON.createObjectNode().put("streamId", "stdout")
                .put("role", "stdout").put("mimeType", "application/octet-stream")
                .put("state", "sealed").put("byteLength", segmentLength).put("digest", digest(segmentText));
        content.putArray("missingRanges");
        ObjectNode body = JSON.createObjectNode();
        ObjectNode pageLink = JSON.createObjectNode().put("segmentCount", large ? 1 : 2).put("byteLength", segmentLength);
        pageLink.set("ref", ref);
        if (contentBody) {
            body.set("ref", verified(data).publishResource(key, "pub-1", PUBLICATION_TOKEN, "operation-content", "content:stdout",
                    "managed-tool-result-content", segmentText.getBytes(StandardCharsets.UTF_8)));
        } else {
            body.putArray("pages").add(pageLink);
        }
        content.set("body", body);
        manifest.putArray("contents").add(content);
        ObjectNode stderr = JSON.createObjectNode().put("streamId", "stderr")
                .put("role", "stderr").put("mimeType", "application/octet-stream")
                .put("state", partial ? "incomplete" : "sealed").put("byteLength", 0).put("digest", digest(""));
        stderr.putArray("missingRanges");
        ObjectNode emptyBody = JSON.createObjectNode();
        emptyBody.putArray("pages");
        stderr.set("body", emptyBody);
        ((com.fasterxml.jackson.databind.node.ArrayNode) manifest.path("contents")).add(stderr);
        JsonNode manifestRef = verified(data).publishResource(key, "pub-1", PUBLICATION_TOKEN,
                "operation-manifest", "manifest:1", "managed-tool-result-manifest",
                manifest.toString().getBytes(StandardCharsets.UTF_8));
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", partial ? "partial" : "complete")
                .put("captureReason", partial ? "storage_failed" : null).put("previewTruncated", false)
                .put("deliveryStatus", "pending");
        capture.set("manifest", manifestRef);
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts");
        envelope.set("capture", capture);
        assertThat(verified(data).finish(key, "pub-1", PUBLICATION_TOKEN,
                "operation-finish", envelope.toString().getBytes(StandardCharsets.UTF_8))
                .path("producerPhase").asText()).isEqualTo("FINISHED");
        assertThat(data.finished(key, "pub-1", WRITER_TOKEN).path("result")).isEqualTo(envelope);
        store.apply(request("fence"), WRITER_TOKEN, null);
        var held = jdbc.queryForMap("SELECT admission_held_bytes, admission_bytes"
                + " FROM ma_output_capture WHERE publication_id = 'pub-1'");
        assertThat(((Number) held.get("admission_held_bytes")).longValue())
                .isEqualTo(((Number) held.get("admission_bytes")).longValue());
        assertThat(data.finished(key, "pub-1", WRITER_TOKEN).path("result")).isEqualTo(envelope);
        ObjectNode outcome = JSON.createObjectNode().put("schemaVersion", 1)
                .put("decision", partial ? "blocked" : "committed");
        outcome.set("envelope", envelope);
        outcome.set("manifestRef", manifestRef);
        ObjectNode history = JSON.createObjectNode()
                .put("messageId", "22222222-2222-4222-8222-222222222222")
                .put("timestamp", "2026-09-28T00:00:00Z").put("model", "test");
        history.putArray("parts").addObject().put("text", "done");
        outcome.set("history", history);
        JsonNode admission = data.prepareAdmission(key, "pub-1", "writer-1", 1,
                WRITER_TOKEN, outcome);
        assertThat(data.readResource(key, "pub-1", admission.path("resourceId").asText()))
                .isEqualTo(outcome.toString().getBytes(StandardCharsets.UTF_8));
        ObjectNode receiptPayload = JSON.createObjectNode().put("executionCallId", "execution-1")
                .put("historyRevision", journal.sequence + 1);
        receiptPayload.set("toolOutcomeRef", admission);
        receiptPayload.set("resultRef", partial ? JSON.nullNode() : manifestRef);
        receiptPayload.putArray("resources").add(manifestRef);
        String recordBytes = event(journal.sequence + 1, "tool.receipt", receiptPayload) + MARKER;
        long receiptSequence = journal.sequence + 1;
        var commit = new ManagedSessionStoreModels.CommitTransactionRequest("workspace-1", "writer-1", 1,
                journal.revision, journal.sequence, "transaction-receipt", "recordToolResult", "execution-1",
                admission.path("digest").asText(), receiptSequence, receiptSequence, 1,
                digest(recordBytes), journal.commitDigest, digest(recordBytes), 1, null, 2,
                Base64.getEncoder().encodeToString(recordBytes.getBytes(StandardCharsets.UTF_8)),
                digest(recordBytes), List.of(
                        new ManagedSessionStoreModels.CommitResource(admission.path("resourceId").asText(),
                                "managed-tool-outcome", 1, admission.path("byteLength").asLong(),
                                admission.path("digest").asText(), null),
                        new ManagedSessionStoreModels.CommitResource(manifestRef.path("resourceId").asText(),
                                "managed-tool-result-manifest", 1, manifestRef.path("byteLength").asLong(),
                                manifestRef.path("digest").asText(), null)));
        var admissions = new ToolPublicationAdmissionStore(jdbc, manager, sessions, data);
        JsonNode committed = admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit);
        assertThat(committed.path("historyRevision").asLong()).isEqualTo(receiptSequence);
        assertThat(admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit)).isEqualTo(committed);
        JsonNode brokerReceipt = data.receiptForBroker(executions.findByExecutionCallId("execution-1"));
        assertThat(brokerReceipt.path("deliveryStatus").asText()).isEqualTo(partial ? "blocked" : "committed");
        if (!partial) {
            assertThat(brokerReceipt.path("historyRevision").asLong()).isEqualTo(receiptSequence);
        }
        assertThat(sessions.readResource("tenant-1", "workspace-1", "session-1",
                admission.path("resourceId").asText(), WRITER_TOKEN).bytes())
                .isEqualTo(outcome.toString().getBytes(StandardCharsets.UTF_8));
        ObjectNode verification = JSON.createObjectNode().put("executionCallId", "execution-1")
                .put("historyRevision", receiptSequence);
        verification.set("toolOutcomeRef", admission);
        verification.set("manifestRef", manifestRef);
        assertThat(admissions.verifyReceipt(key, WRITER_TOKEN,
                ToolPublicationContract.readJson(verification.toString().getBytes(StandardCharsets.UTF_8))))
                .isEqualTo(committed);
        assertThatThrownBy(() -> admissions.verifyReceipt(key, "wrong-writer-token", verification))
                .isInstanceOf(ManagedAgentException.class);
        ObjectNode wrongSequence = verification.deepCopy().put("historyRevision", receiptSequence + 1);
        assertThatThrownBy(() -> admissions.verifyReceipt(key, WRITER_TOKEN, wrongSequence))
                .hasMessageContaining("sequence conflicts");
        ObjectNode wrongExecution = verification.deepCopy().put("executionCallId", "another-execution");
        assertThatThrownBy(() -> admissions.verifyReceipt(key, WRITER_TOKEN, wrongExecution))
                .hasMessageContaining("receipt conflicts");
        if (partial) {
            return;
        }
        if ("intact".equals(damage) || large) {
            com.alibaba.qwen.code.managedagent.persistence.WorkspaceRecoveryReaderAssertions.verifyOriginalPublication(
                    jdbc, bucket, key, admission, manifestRef, receiptSequence, firstSegment.getBytes(StandardCharsets.UTF_8));
        }
        if (!"intact".equals(damage) && !large) {
            switch (damage) {
                case "missing-page" -> deleteCapturedSlot("page:stdout:0");
                case "corrupt-page" -> jdbc.update("UPDATE ma_resource SET inline_bytes = ?"
                        + " WHERE slot_key = 'page:stdout:0'", new byte[]{1});
                case "missing-segment" -> deleteCapturedSlot("segment:stdout:0");
                case "corrupt-segment" -> objects.values().iterator().next()[0] = 'z';
                case "missing-empty-seal" -> jdbc.update(
                                "UPDATE ma_output_capture SET seal_manifest_resource_ref = NULL,"
                                        + " seal_manifest_sha256 = NULL");
                default -> throw new AssertionError(damage);
            }
            assertThatThrownBy(() -> admissions.verifyReceipt(key, WRITER_TOKEN, verification))
                    .isInstanceOf(IllegalArgumentException.class);
            return;
        }
        ObjectNode identity = manifest.deepCopy();
        assertThat(data.readRange(key, "pub-1", WRITER_TOKEN, manifestRef, identity,
                "stdout", 1, 2)).isEqualTo("bc".getBytes(StandardCharsets.UTF_8));
        assertThat(data.readRange(key, "pub-1", WRITER_TOKEN, manifestRef, identity,
                "stdout", segmentLength, 0)).isEmpty();
        assertThatThrownBy(() -> data.readRange(key, "pub-1", WRITER_TOKEN, manifestRef,
                identity, "stdout", segmentLength - 1, 2)).hasMessageContaining("Invalid publication range");
        var absentManifest = manifestRef.deepCopy();
        ((ObjectNode) absentManifest).put("resourceId", "absent-manifest");
        for (long[] range : new long[][] {{-1, 1}, {0, -1}, {0, 16 * 1024 * 1024 + 1}}) {
            assertThatThrownBy(() -> data.readRange(key, "pub-1", WRITER_TOKEN, absentManifest,
                    identity, "stdout", range[0], (int) range[1])).hasMessageContaining("Invalid publication range");
        }
        if (!large) {
            if (quarantineBeforeProjection) {
                jdbc.update(
                        "UPDATE ma_output_capture SET is_quarantined = TRUE WHERE publication_id ="
                                + " 'pub-1'");
            }
            JsonNode projected = projectPublicReceipt(data);
            if (quarantineBeforeProjection) {
                assertThat(projected.path("execution_status").asText()).isEqualTo("success");
                assertThat(projected.path("capture_status").asText()).isEqualTo("complete");
                assertThat(projected.path("delivery_status").asText()).isEqualTo("committed");
                assertThat(projected.has("preview")).isFalse();
                assertThat(projected.path("artifacts")).isEmpty();
                apiPublications = data;
                apiReader = new ToolPublicationArtifactReader(publicationProvider(data));
                return;
            }
            assertThat(projected.path("preview").path("text").asText()).isEqualTo("abc");
            var artifacts = publicResults.listArtifacts("tenant-1", "session-1", null, null, null, 1);
            assertThat(artifacts.hasMore()).isTrue();
            assertThat(artifacts.artifacts()).hasSize(1);
            var last = artifacts.artifacts().getFirst();
            var remaining = publicResults.listArtifacts("tenant-1", "session-1", artifacts.watermark(),
                    last.creationSequence(), last.descriptor().path("id").asText(), 1);
            assertThat(remaining.artifacts()).hasSize(1);
            assertThat(remaining.hasMore()).isFalse();
            assertThat(publicResults.findArtifact("other-tenant", "session-1", last.descriptor().path("id").asText())).isEmpty();
            var provider = publicationProvider(data);
            var publicReader = new ToolPublicationArtifactReader(provider);
            var stdout = publicResults.listArtifacts("tenant-1", "session-1", null, null, null, 100).artifacts()
                    .stream().filter(artifact -> artifact.streamId().equals("stdout")).findFirst().orElseThrow();
            jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                    java.time.Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
            assertThat(publicReader.readRange(stdout, 1, 2)).isEqualTo("bc".getBytes(StandardCharsets.UTF_8));
            var guardCalls = new java.util.concurrent.atomic.AtomicInteger();
            assertThatThrownBy(() -> publicReader.readRange(stdout, 1, 2, () -> {
                if (guardCalls.incrementAndGet() == 2) {
                    throw new IllegalStateException("revoked mid-range");
                }
            })).hasMessage("revoked mid-range");
            // Restore the lease only for the existing private-reader corruption checks.
            // 既存の非公開読み取り元の破損検査を行うためだけにリースを元に戻す。
            jdbc.update("UPDATE ma_session_head SET writer_lease_until = ?",
                    java.time.Instant.parse("2037-01-01T00:00:00Z").toEpochMilli());
            if (keepApiFixture) {
                apiPublications = data;
                apiReader = publicReader;
                apiObjects = objects;
                return;
            }
        }
        String damagedSlot = contentBody ? "content:stdout" : "segment:stdout:0";
        String damagedKey = jdbc.queryForObject("SELECT capture_object_key FROM ma_resource WHERE slot_key = ?",
                String.class, damagedSlot);
        assertThat(damagedKey).isEqualTo(
                "managed-tool-results/tenant-1/workspace-1/session-1/pub-1/" + damagedSlot);
        objects.get(damagedKey)[0] = 'z';
        assertThatThrownBy(() -> data.readRange(key, "pub-1", WRITER_TOKEN, manifestRef,
                identity, "stdout", 0, 1)).hasMessageContaining("digest changed");
        assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource"
                + " WHERE slot_key = ?", String.class, damagedSlot)).isEqualTo("QUARANTINED");
        assertThatThrownBy(() -> sessions.readResource("tenant-1", "workspace-1", "session-1",
                admission.path("resourceId").asText(), WRITER_TOKEN)).hasMessageContaining("verification");
    }

    // 【補足】公開 API の読み取りストリームが、次の断片に進む前に毎回アクセス権を確認し、取り消されていれば
    // SecurityException で止まり、出力先バッファに 1 バイトも書かないことを検証する。
    @Test
    void publicReaderStopsBeforeNextSegmentWhenAccessIsRevoked() throws Exception {
        var artifact = preparePublicReader();
        var allowed = new java.util.concurrent.atomic.AtomicBoolean(true);
        try (var stream = apiReader.open(artifact, () -> {
            if (!allowed.get()) {
                throw new SecurityException("access revoked");
            }
        })) {
            assertThat(stream.readNBytes(2)).isEqualTo("ab".getBytes(StandardCharsets.UTF_8));
            allowed.set(false);
            byte[] target = new byte[] {'?'};
            assertThatThrownBy(() -> stream.read(target)).isInstanceOf(SecurityException.class);
            assertThat(target).containsExactly((byte) '?');
        }
    }

    // 【補足】読み取り途中で公開が隔離（is_quarantined=TRUE）されたら、次の断片を読む前に止まることを検証する。
    @Test
    void publicReaderStopsBeforeNextSegmentWhenPublicationIsQuarantined() throws Exception {
        var artifact = preparePublicReader();
        try (var stream = apiReader.open(artifact)) {
            assertThat(stream.readNBytes(2)).isEqualTo("ab".getBytes(StandardCharsets.UTF_8));
            jdbc.update(
                    "UPDATE ma_output_capture SET is_quarantined = TRUE WHERE publication_id ="
                            + " 'pub-1'");
            byte[] target = new byte[] {'?'};
            assertThatThrownBy(() -> stream.read(target)).hasMessageContaining("receipt is unavailable");
            assertThat(target).containsExactly((byte) '?');
        }
    }

    // 【補足】2 つ目の断片のオブジェクトを破損させると、ダイジェスト不一致で読み取りが失敗し、破損したバイトは
    // 一切返さないことを検証する。再試行しても（隔離済みのため）返さず、その断片は QUARANTINED になる。
    @Test
    void publicReaderNeverExposesBytesFromCorruptSegmentEvenWhenRetried() throws Exception {
        var artifact = preparePublicReader();
        try (var stream = apiReader.open(artifact)) {
            assertThat(stream.readNBytes(2)).isEqualTo("ab".getBytes(StandardCharsets.UTF_8));
            String secondObject = jdbc.queryForObject("SELECT capture_object_key FROM ma_resource"
                    + " WHERE slot_key = 'segment:stdout:1'", String.class);
            apiObjects.get(secondObject)[0] = 'x';
            byte[] target = new byte[] {'?'};
            assertThatThrownBy(() -> stream.read(target)).hasMessageContaining("digest changed");
            assertThat(target).containsExactly((byte) '?');
            assertThatThrownBy(() -> stream.read(target)).hasMessageContaining("receipt is unavailable");
            assertThat(target).containsExactly((byte) '?');
            assertThat(jdbc.queryForObject(
                                    "SELECT capture_state FROM ma_resource WHERE slot_key ="
                                            + " 'segment:stdout:1'", String.class)).isEqualTo("QUARANTINED");
        }
    }

    // 【補足】ストレージの一時的な読み取り失敗では、読み取り位置を進めずに例外を返し、再試行すると同じ位置から
    // 正しいバイト（'c'）を返して最後に EOF（-1）になることを検証する。一時障害でデータを読み飛ばさないため。
    @Test
    void publicReaderDoesNotAdvancePastSegmentWhenStorageReadFails() throws Exception {
        var artifact = preparePublicReader();
        try (var stream = apiReader.open(artifact)) {
            assertThat(stream.readNBytes(2)).isEqualTo("ab".getBytes(StandardCharsets.UTF_8));
            apiFailNextObject = jdbc.queryForObject("SELECT capture_object_key FROM ma_resource"
                    + " WHERE slot_key = 'segment:stdout:1'", String.class);
            byte[] target = new byte[] {'?'};
            assertThatThrownBy(() -> stream.read(target)).hasMessageContaining("storage temporarily unavailable");
            assertThat(target).containsExactly((byte) '?');
            assertThat(stream.read(target)).isEqualTo(1);
            assertThat(target).containsExactly((byte) 'c');
            assertThat(stream.read()).isEqualTo(-1);
        }
    }

    // 【補足】公開読み取り系テストの準備。intact の公開を作って fixture を残し、stdout の artifact を返す。
    private JdbcManagedToolResultStore.Artifact preparePublicReader() {
        keepApiFixture = true;
        publishesImmutableSegmentAndResourceUnderOriginalAuthorization("intact");
        return publicResults.listArtifacts("tenant-1", "session-1", null, null, null, 100).artifacts().stream()
                .filter(artifact -> artifact.streamId().equals("stdout")).findFirst().orElseThrow();
    }

    // 【補足】書き込み直後の検証で破損が見つかった断片だけを隔離（QUARANTINED）し、公開全体は隔離しない
    // （is_quarantined=false）ことを検証する。検証済みの先頭部分（prefix、3 バイト）は引き続き使え、
    // 破損した断片の再送は quarantined で拒否される。
    @Test
    void isolatesCorruptCandidateWithoutBlockingVerifiedPrefix() {
        reserve();
        Map<String, byte[]> objects = new java.util.HashMap<>();
        boolean[] corruptNext = {false};
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                byte[] stored = bytes.clone();
                if (corruptNext[0]) {
                    stored[0] ^= 1;
                    corruptNext[0] = false;
                }
                objects.putIfAbsent(key, stored);
            }

            @Override
            public InputStream open(String key) {
                return new ByteArrayInputStream(objects.get(key));
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "good-segment",
                "stdout", 0, "abc".getBytes(StandardCharsets.UTF_8), digest("abc"));
        corruptNext[0] = true;
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "bad-segment", "stdout", 1, "def".getBytes(StandardCharsets.UTF_8), digest("def")))
                .hasMessageContaining("invalid_request");
        assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource"
                + " WHERE slot_key = 'segment:stdout:1'", String.class)).isEqualTo("QUARANTINED");
        assertThat(jdbc.queryForObject("SELECT is_quarantined FROM ma_output_capture"
                + " WHERE publication_id = 'pub-1'", Boolean.class)).isFalse();
        assertThat(verified(data).prefix(key, "pub-1", PUBLICATION_TOKEN, "good-prefix", "stdout")
                .path("byteLength").asLong()).isEqualTo(3);
        assertThatThrownBy(() -> data.publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "bad-segment-retry", "stdout", 1, "def".getBytes(StandardCharsets.UTF_8), digest("def")))
                .hasMessageContaining("quarantined");
    }

    // 【補足】断片公開と封印の拒否理由が、適切なエラーコードで返ることを検証する。
    // - ダイジェスト不一致 → managed_tool_result_digest_mismatch
    // - 同じ操作 ID を別の内容に使う → operation conflicts
    // - 同じ位置に異なる内容 / 存在しない断片数での封印 / 封印内容の変更 → managed_tool_result_conflict
    // - 封印時の長さの不一致 → managed_tool_result_digest_mismatch
    @Test
    void preservesSegmentAndSealRefusalCodesAcrossCatalogOperations() {
        reserve();
        Map<String, byte[]> objects = new java.util.HashMap<>();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                objects.putIfAbsent(key, bytes.clone());
            }

            @Override
            public InputStream open(String key) {
                return new ByteArrayInputStream(objects.get(key));
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        byte[] abc = "abc".getBytes(StandardCharsets.UTF_8);
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "bad-digest", "stdout", 0, abc, digest("other")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_tool_result_digest_mismatch"));
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "segment-0", "stdout", 0, abc, digest("abc"));
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "segment-1", "stderr", 0, abc, digest("abc"));
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "segment-1", "stdout", 0, abc, digest("abc")))
                .hasMessageContaining("operation conflicts");
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN,
                "other-segment", "stdout", 0, "abd".getBytes(StandardCharsets.UTF_8), null))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_tool_result_conflict"));
        assertThatThrownBy(() -> verified(data).seal(key, "pub-1", PUBLICATION_TOKEN,
                "missing-segment", "stdout", 2, 3, digest("abc")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_tool_result_conflict"));
        assertThatThrownBy(() -> verified(data).seal(key, "pub-1", PUBLICATION_TOKEN,
                "wrong-length", "stdout", 1, 4, digest("abc")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_tool_result_digest_mismatch"));
        verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "seal-correct", "stdout", 1, 3, digest("abc"));
        assertThatThrownBy(() -> verified(data).seal(key, "pub-1", PUBLICATION_TOKEN,
                "seal-conflict", "stdout", 1, 3, digest("abd")))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("managed_tool_result_conflict"));
    }

    // 【補足】封印時のオブジェクト再検証が遅い（1 バイトごとに 45ms）場合でも、処理権（claim、90ms）を
    // 読み取り中に延長し続けて封印を完了できることを検証する。延長しないと検証中に処理権が切れて失敗する。
    @Test
    void renewsTheOriginalClaimWhileScanningSlowObjectBytes() {
        reserve();
        byte[] segment = "abc".getBytes(StandardCharsets.UTF_8);
        boolean[] slow = {false};
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
            }

            @Override
            public InputStream open(String key) {
                return new ByteArrayInputStream(segment) {
                    @Override
                    public synchronized int read(byte[] target, int offset, int length) {
                        if (available() == 0) {
                            return -1;
                        }
                        if (slow[0]) {
                            try {
                                Thread.sleep(45);
                            } catch (InterruptedException error) {
                                Thread.currentThread().interrupt();
                                throw new IllegalStateException(error);
                            }
                        }
                        return super.read(target, offset, Math.min(length, 1));
                    }
                };
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofSeconds(2), Duration.ofMillis(90), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "slow-segment",
                "stdout", 0, segment, digest("abc"));
        slow[0] = true;
        assertThat(verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "slow-seal", "stdout",
                1, segment.length, digest("abc")).path("segmentCount").asInt()).isEqualTo(1);
    }

    // 【補足】書き込み結果不明のまま残っている候補断片（512 バイト）がある場合、finish の期限計算にその検証時間
    // （512 バイト ÷ 256 バイト/秒 = 2 秒）を含めることを検証する。基本 1 秒 + 2 秒 = 3 秒になる。
    @Test
    void finishBudgetIncludesRetainedUnconfirmedCandidate() {
        reserve();
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                throw new IllegalStateException("Lost candidate PUT reply");
            }

            @Override
            public InputStream open(String key) { throw new AssertionError("Unexpected object read"); }

            @Override
            public void validateConfiguration() { }
        };
        var data = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofSeconds(1), Duration.ofMillis(500),
                new ToolPublicationDataStore.VerificationBudget(512, Duration.ofSeconds(5)));
        JsonNode key = binding.get("sessionKey");
        assertThatThrownBy(() -> verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "candidate",
                "stdout", 0, new byte[512], null)).hasMessageContaining("Lost candidate PUT reply");
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest");
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts");
        envelope.set("capture", capture);
        verified(data).finish(key, "pub-1", PUBLICATION_TOKEN, "finish", envelope.toString().getBytes(StandardCharsets.UTF_8));
        var deadline = jdbc.queryForObject(
                        "SELECT deadline FROM ma_operation WHERE operation_kind IN"
                                + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND"
                                + " operation_id = 'finish'", java.sql.Timestamp.class);
        var created = jdbc.queryForObject(
                        "SELECT gmt_create FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND operation_id = 'finish'", Long.class);
        assertThat(deadline.getTime() - created).isEqualTo(3000);
        assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource"
                + " WHERE slot_key = 'segment:stdout:0'", String.class)).isEqualTo("CANDIDATE");
    }

    // 【補足】封印時の検証に時間がかかる場合、期限をカタログ上のバイト数から計算して基本期限より延長することを
    // 検証する。DB 時刻（SQL_NOW）の取得を差し替えて、読み取りに応じて時刻を進める擬似時計にしている。
    // 1024 バイト ÷ 256 バイト/秒 = 4 秒の検証時間 + 基本 3 秒 = 7 秒が期限になり、封印は SUCCEEDED。
    @Test
    void sealUsesCatalogBytesToFinishBeyondTheBaseDeadline() {
        reserve();
        byte[] segment = "z".repeat(1024).getBytes(StandardCharsets.UTF_8);
        boolean[] slow = {false};
        long[] verificationTime = {0};
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String key, byte[] bytes) { }

            @Override
            public InputStream open(String key) {
                return new ByteArrayInputStream(segment) {
                    @Override
                    public synchronized int read(byte[] target, int offset, int length) {
                        if (available() == 0) {
                            return -1;
                        }
                        if (slow[0]) {
                            try {
                                Thread.sleep(250);
                                verificationTime[0] += 250;
                            } catch (InterruptedException error) {
                                Thread.currentThread().interrupt();
                                throw new IllegalStateException(error);
                            }
                        }
                        return super.read(target, offset, Math.min(length, 64));
                    }
                };
            }

            @Override
            public void validateConfiguration() { }
        };
        var publisher = new ToolPublicationDataStore(jdbc, manager, store, sessions, bucket,
                Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        String digest = ToolPublicationContract.sha256(segment);
        verified(publisher).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "segment", "stdout", 0, segment, digest);
        verificationTime[0] = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW + "", java.sql.Timestamp.class)
                .getTime() / 1000 * 1000;
        // Advance verification time with fixture reads, excluding JDBC latency.
        // JDBC の遅延を除くため、フィクスチャを読むタイミングで検証用の時刻を進める。
        JdbcTemplate verificationJdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> T queryForObject(String sql, Class<T> type) {
                if (("SELECT " + ManagedSchemaTime.SQL_NOW).equals(sql) && type == java.sql.Timestamp.class) {
                    return type.cast(new java.sql.Timestamp(verificationTime[0]));
                }
                return super.queryForObject(sql, type);
            }
        };
        // Keep renewal margin when a JDBC driver truncates fractional timestamps.
        // JDBC ドライバーがタイムスタンプの秒未満を切り捨てても、リース更新の余裕を保つ。
        var data = new ToolPublicationDataStore(verificationJdbc, manager, store, sessions, bucket,
                Duration.ofSeconds(3), Duration.ofSeconds(2),
                new ToolPublicationDataStore.VerificationBudget(256, Duration.ofSeconds(10)));
        slow[0] = true;
        assertThat(verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "seal", "stdout", 1, segment.length, digest)
                .path("digest").asText()).isEqualTo(digest);
        var deadline = jdbc.queryForObject(
                        "SELECT deadline FROM ma_operation WHERE operation_kind IN"
                                + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND"
                                + " operation_id = 'seal'", java.sql.Timestamp.class);
        var created = jdbc.queryForObject(
                        "SELECT gmt_create FROM ma_operation WHERE operation_kind IN ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND operation_id = 'seal'", Long.class);
        assertThat(verificationTime[0] - created).isEqualTo(4000);
        assertThat(deadline.getTime() - created).isEqualTo(7000);
        assertThat(data.operationStatus(key, "pub-1", PUBLICATION_TOKEN, "seal").path("state").asText())
                .isEqualTo("SUCCEEDED");
        assertThat(jdbc.queryForObject(
                                "SELECT deadline FROM ma_operation WHERE operation_kind IN"
                                        + " ('OUTPUT_UPLOAD', 'OUTPUT_VERIFY', 'OUTPUT_FINISH') AND"
                                        + " operation_id = 'seal'", java.sql.Timestamp.class)).isEqualTo(deadline);
    }

    // 【補足】大きな出力（既定 100MiB、環境変数 O2_STRESS=1 なら 1GiB）を 1MiB 単位の断片で公開し、
    // 512 断片ごとに page を作り、封印・manifest・finish まで行う。その後、新しく作り直したストア（プロセス再起動の
    // 模擬）から末尾 64 バイトを読めることを検証する。オブジェクトストアは @TempDir の一時ディレクトリ上のファイルで、
    // 封印時のメタデータ問い合わせ回数が断片数以上であること（断片ごとに検証すること）も確認する。
    @Test
    void streamsLargeOutputAndReadsItsTailAfterStoreReplacement(@TempDir Path root) throws Exception {
        int segments = "1".equals(System.getenv("O2_STRESS")) ? 1024 : 100;
        long captureBytes = (long) segments * 1024 * 1024;
        long allocated = captureBytes + ToolPublicationContract.PRODUCER_BYTES
                + ToolPublicationContract.ADMISSION_BYTES;
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(captureBytes, allocated, allocated, 1));
        store.apply(request("reserve").put("captureBytes", captureBytes), WRITER_TOKEN, PUBLICATION_TOKEN);
        boolean[] slow = {false};
        int[] metadataQueries = {0};
        JdbcTemplate metadataJdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> List<T> query(String sql, org.springframework.jdbc.core.RowMapper<T> mapper,
                    Object... arguments) {
                if (slow[0] && sql.startsWith("SELECT slot_key, resource_id, byte_length")
                        && arguments.length == 3 && arguments[2].toString().startsWith("segment:")) {
                    metadataQueries[0]++;
                    try {
                        Thread.sleep(15);
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(error);
                    }
                }
                return super.query(sql, mapper, arguments);
            }
        };
        ToolPublicationObjectStore bucket = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            private Path file(String key) { return root.resolve(digest(key)); }

            @Override
            public void putIfAbsent(String key, byte[] bytes) {
                try {
                    Files.write(file(key), bytes, StandardOpenOption.CREATE_NEW);
                } catch (java.nio.file.FileAlreadyExistsException ignored) {
                } catch (java.io.IOException error) {
                    throw new java.io.UncheckedIOException(error);
                }
            }

            @Override
            public InputStream open(String key) {
                try {
                    return new java.io.FilterInputStream(Files.newInputStream(file(key))) {
                        @Override
                        public int read(byte[] target, int offset, int length) throws java.io.IOException {
                            if (slow[0]) {
                                try {
                                    Thread.sleep(1);
                                } catch (InterruptedException error) {
                                    Thread.currentThread().interrupt();
                                    throw new java.io.IOException(error);
                                }
                            }
                            return super.read(target, offset, length);
                        }
                    };
                } catch (java.io.IOException error) {
                    throw new java.io.UncheckedIOException(error);
                }
            }

            @Override
            public void validateConfiguration() {
            }
        };
        ToolPublicationDataStore data = new ToolPublicationDataStore(metadataJdbc, manager, store, sessions,
                bucket, Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        byte[] unit = new byte[1024 * 1024];
        java.util.Arrays.fill(unit, (byte) 0x91);
        java.security.MessageDigest hash = java.security.MessageDigest.getInstance("SHA-256");
        ObjectNode page = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                .put("type", "page").put("captureId", "capture-1")
                .put("streamId", "stdout").put("firstOrdinal", 0).put("offset", 0);
        var descriptors = page.putArray("segments");
        var pageLinks = JSON.createArrayNode();
        String unitDigest = ToolPublicationContract.sha256(unit);
        for (int ordinal = 0; ordinal < segments; ordinal++) {
            verified(data).publishSegment(key, "pub-1", PUBLICATION_TOKEN, "segment-" + ordinal,
                    "stdout", ordinal, unit, unitDigest);
            hash.update(unit);
            descriptors.add(JSON.createObjectNode().put("byteLength", unit.length)
                    .put("digest", unitDigest));
            if (descriptors.size() == 512 || ordinal == segments - 1) {
                int pageIndex = pageLinks.size();
                JsonNode pageRef = verified(data).publishResource(key, "pub-1", PUBLICATION_TOKEN,
                        "page-stdout-" + pageIndex, "page:stdout:" + page.path("firstOrdinal").asInt(),
                        "managed-tool-result-page", page.toString().getBytes(StandardCharsets.UTF_8));
                ObjectNode pageLink = JSON.createObjectNode().put("segmentCount", descriptors.size())
                        .put("byteLength", (long) descriptors.size() * unit.length);
                pageLink.set("ref", pageRef);
                pageLinks.add(pageLink);
                page = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                        .put("type", "page").put("captureId", "capture-1")
                        .put("streamId", "stdout").put("firstOrdinal", ordinal + 1)
                        .put("offset", (long) (ordinal + 1) * unit.length);
                descriptors = page.putArray("segments");
            }
        }
        String outputDigest = HexFormat.of().formatHex(hash.digest());
        slow[0] = true;
        verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "seal-stdout", "stdout",
                segments, captureBytes, outputDigest);
        verified(data).seal(key, "pub-1", PUBLICATION_TOKEN, "seal-stderr", "stderr", 0,
                0, digest(""));
        ObjectNode manifest = JSON.createObjectNode().put("toolResult", "managed-tool-result/1")
                .put("type", "manifest").put("tenantId", "tenant-1")
                .put("sessionId", "session-1").put("turnId", "turn-1")
                .put("executionCallId", "execution-1").put("callId", "runtime-call-1")
                .put("invocationDigest", binding.path("reference").path("argsDigest").asText())
                .put("bindingGeneration", "1").put("captureId", "capture-1")
                .put("revision", 1).put("executionStatus", "success")
                .put("exitCode", 0).putNull("signal").put("captureScope", "process_pipes")
                .put("capturePolicy", "complete_required").put("captureStatus", "complete")
                .putNull("captureReason").put("upstreamTruncated", false);
        ObjectNode stdout = JSON.createObjectNode().put("streamId", "stdout")
                .put("role", "stdout").put("mimeType", "application/octet-stream")
                .put("state", "sealed").put("byteLength", captureBytes).put("digest", outputDigest);
        stdout.putArray("missingRanges");
        ObjectNode stdoutBody = JSON.createObjectNode();
        stdoutBody.set("pages", pageLinks);
        stdout.set("body", stdoutBody);
        ObjectNode stderr = JSON.createObjectNode().put("streamId", "stderr")
                .put("role", "stderr").put("mimeType", "application/octet-stream")
                .put("state", "sealed").put("byteLength", 0).put("digest", digest(""));
        stderr.putArray("missingRanges");
        stderr.set("body", JSON.createObjectNode().set("pages", JSON.createArrayNode()));
        manifest.putArray("contents").add(stdout).add(stderr);
        JsonNode manifestRef = verified(data).publishResource(key, "pub-1", PUBLICATION_TOKEN,
                "manifest-1", "manifest:1", "managed-tool-result-manifest",
                manifest.toString().getBytes(StandardCharsets.UTF_8));
        ObjectNode capture = JSON.createObjectNode().put("captureStatus", "complete")
                .putNull("captureReason").put("previewTruncated", true)
                .put("deliveryStatus", "pending");
        capture.set("manifest", manifestRef);
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts");
        envelope.set("capture", capture);
        verified(data).finish(key, "pub-1", PUBLICATION_TOKEN, "finish-1",
                envelope.toString().getBytes(StandardCharsets.UTF_8));
        assertThat(metadataQueries[0]).isGreaterThanOrEqualTo(segments);
        ToolPublicationDataStore reopened = new ToolPublicationDataStore(jdbc, manager, store, sessions,
                bucket, Duration.ofMinutes(2), Duration.ofSeconds(30), VERIFICATION_BUDGET);
        assertThat(reopened.readRange(key, "pub-1", WRITER_TOKEN, manifestRef,
                manifest, "stdout", captureBytes - 64, 64))
                .isEqualTo(java.util.Arrays.copyOf(unit, 64));
    }

    // 【補足】同じ reserve 要求は、ストアを作り直しても、JSON のキー順が違っても同じ結果を返す（冪等）ことを検証する。
    // 応答にトークンが含まれず、DB にはトークンのハッシュだけが保存されることも確認する（秘密情報の漏えい防止）。
    @Test
    void replaysAcrossRepositoryReplacementAndKeyOrderWithoutLeakingSecret() {
        JsonNode first = reserve();
        ObjectNode reordered = request("reserve");
        ObjectNode key = JSON.createObjectNode().put("sessionId", "session-1").put("workspaceId", "workspace-1")
                .put("tenantId", "tenant-1");
        reordered.set("sessionKey", key);
        ((ObjectNode) reordered.get("binding")).set("sessionKey", key);
        assertThat(newStore(10 * ALLOCATION, 10).apply(reordered, WRITER_TOKEN, PUBLICATION_TOKEN)).isEqualTo(first);
        assertThat(first.toString()).doesNotContain(PUBLICATION_TOKEN).doesNotContain("writerToken");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT token_hash FROM ma_output_capture", String.class))
                .isEqualTo(ToolPublicationContract.tokenHash(PUBLICATION_TOKEN));
    }

    // 【補足】予約済みの公開に対し、異なるトークン・異なる容量・異なる公開 ID の束縛で reserve すると拒否され、
    // キャプチャ行が 1 件のまま増えないことを検証する。
    @Test
    void rejectsConflictingTokenCapacityAndRebinding() {
        reserve();
        assertThatThrownBy(() -> store.apply(request("reserve"), WRITER_TOKEN,
                Base64.getUrlEncoder().withoutPadding().encodeToString(new byte[32]).replaceFirst("A", "B")))
                .isInstanceOf(IllegalArgumentException.class);
        ObjectNode capacityChange = request("reserve").put("captureBytes", CAPTURE_BYTES + 1);
        assertThatThrownBy(() -> store.apply(capacityChange, WRITER_TOKEN, PUBLICATION_TOKEN)).hasMessageContaining("replay");
        ObjectNode changed = request("reserve");
        ((ObjectNode) changed.get("binding")).put("publicationId", "pub-2");
        ObjectNode duplicate = changed;
        assertThatThrownBy(() -> store.apply(duplicate, WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("Broker execution identity conflicts");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isEqualTo(1);
    }

    // 【補足】予約の根拠となる正本の証拠（チェックポイント上のモデル呼び出し ID、Broker 上の束縛世代、引数リソース）
    // が一致しない・破損している場合、reserve を拒否することを検証する。
    @Test
    void refusesMissingChangedAndCorruptAuthoritativeEvidence() {
        binding.put("modelCallId", "other-model");
        assertThatThrownBy(this::reserve).hasMessageContaining("Checkpoint execution");
        binding.put("modelCallId", "model-1");
        binding.put("bindingGeneration", "2");
        assertThatThrownBy(this::reserve).hasMessageContaining("Broker execution");
        binding.put("bindingGeneration", "1");
        jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE resource_id = 'args-1'",
                "{}".getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(this::reserve).isInstanceOf(RuntimeException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isZero();
    }

    // 【補足】セッションの回復が保留中（BLOCKED_EXECUTION）の間は reserve / renew を拒否するが、fence（遮断）は
    // できることを検証する。安全側に倒す操作は常に許す設計。
    @Test
    void blockedRecoveryMayFenceButCannotReserveOrRenew() {
        reserve();
        jdbc.update("UPDATE ma_session_head SET recovery_status = 'BLOCKED_EXECUTION'");
        assertThatThrownBy(this::reserve).hasMessageContaining("recovery is blocked");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("recovery is blocked");
        assertThat(store.apply(request("fence"), WRITER_TOKEN, null).path("state").asText()).isEqualTo("FENCED");
    }

    // 【補足】同じアクティベーション期間内に released（解放）イベントがジャーナルに記録されたら、reserve / renew を
    // "Activation is not active" で拒否することを検証する。
    @Test
    void sameEpochReleasePreventsReserveAndRenew() {
        store = newStore(10 * ALLOCATION, 10);
        reserve();
        append("activation.release", event(3, "activation.changed", activation("released")) + MARKER, 1,
                List.of(resource(binding.get("checkpointRef"), checkpoint)), "checkpoint-1");
        assertThatThrownBy(this::reserve).hasMessageContaining("Activation is not active");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("Activation is not active");
    }

    // Two tool.intent lines sharing one sequence are refused by the
    // commit-side full-envelope validation: the second line's position is
    // refused at commit, before the pair can enter a journal.
    // シーケンスを共有する 2 本の tool.intent 行は、コミット時にエンベロープ全体を検証して拒否する。
    // 2 行がジャーナルに入る前に、2 行目の位置が不正と判定される。
    @Test
    void duplicateIntentLinesAtOneSequenceAreRejectedAtCommit() {
        store = newStore(10 * ALLOCATION, 10);
        ObjectNode intentA = JSON.createObjectNode().put("executionCallId", "execution-2")
                .put("outcomeSource", "runtime");
        intentA.set("argsRef", binding.get("argsRef"));
        ObjectNode intentB = intentA.deepCopy();
        assertThatThrownBy(() -> addSecondExecutionWith(
                event(3, "tool.intent", intentA)
                        + event(3, "tool.intent", intentB) + MARKER, 2))
                .hasMessageContaining(
                        "event.sequence must be an integer from 4 to 4.");
    }

    // Corrupted committed evidence must never resolve duplicate intent positions.
    // コミット済みの証拠が破損している場合、重複する intent の位置を正当なものとして解決してはなら
    // ない。
    @Test
    void duplicateIntentLinesInAPreExistingJournalAreFenced() {
        store = newStore(10 * ALLOCATION, 10);
        reserve();
        // Corrupt committed bytes with a duplicate intent position. The
        // commit validator refuses this pair, so inject it directly.
        // コミット済みのバイト列を、intent の位置が重複した状態に破損させる。コミット時の検証では
        // この 2 行は拒否されるため、DB に直接書き込んで再現する。
        byte[] record = jdbc.queryForObject(
                        "SELECT record_bytes FROM ma_session_journal_tx WHERE tenant_id ="
                                + " 'tenant-1' AND session_id = 'session-1' AND"
                                + " journal_revision = 2",
                byte[].class);
        String intentLine = null;
        StringBuilder poisoned = new StringBuilder();
        for (String line : new String(record, StandardCharsets.UTF_8)
                .split("\n")) {
            if (line.contains("tool.intent")) {
                intentLine = line;
            }
        }
        for (String line : new String(record, StandardCharsets.UTF_8)
                .split("\n")) {
            poisoned.append(line.contains("activation.changed")
                    ? intentLine : line).append("\n");
        }
        byte[] poisonedBytes = poisoned.toString()
                .getBytes(StandardCharsets.UTF_8);
        jdbc.update(
                "UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = ?, record_digest"
                        + " = ? WHERE tenant_id = 'tenant-1' AND session_id ="
                        + " 'session-1' AND journal_revision = 2",
                poisonedBytes, poisonedBytes.length,
                ExtensionRecordJournal.sha256(poisonedBytes));
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN,
                PUBLICATION_TOKEN))
                .hasMessageContaining("Intent sequence conflicts");
    }

    // A journal line scoped to another Session (or a version the reader
    // does not know) must not serve as publication evidence; the commit
    // side refuses to write it in the first place.
    // 別のセッションを指すジャーナル行や、読み取り元が知らないバージョンの行を公開の証拠に使ってはなら
    // ない。コミット側でもそのような行は書き込み前に拒否する。
    @Test
    void foreignScopedIntentLinesAreRejectedAtCommit() {
        ObjectNode intent = JSON.createObjectNode().put("executionCallId", "execution-2")
                .put("outcomeSource", "runtime");
        intent.set("argsRef", binding.get("argsRef"));
        JsonNode foreignKey = JSON.createObjectNode().put("tenantId", "tenant-1")
                .put("workspaceId", "workspace-1").put("sessionId", "session-9");
        assertThatThrownBy(() -> addSecondExecutionWith(
                event(3, "tool.intent", intent, foreignKey, 1) + MARKER))
                .hasMessageContaining("The event names another Session.");
    }

    // 【補足】イベントのバージョン v が未知（2）の intent 行はコミット時に拒否されることを検証する。
    @Test
    void unknownVersionIntentLinesAreRejectedAtCommit() {
        ObjectNode intent = JSON.createObjectNode().put("executionCallId", "execution-2")
                .put("outcomeSource", "runtime");
        intent.set("argsRef", binding.get("argsRef"));
        assertThatThrownBy(() -> addSecondExecutionWith(
                event(3, "tool.intent", intent, binding.get("sessionKey"), 2) + MARKER))
                .hasMessageContaining("event.v must be an integer from 1 to 1.");
    }

    // A misscoped domain.committed line is refused by the commit-side
    // envelope scope check before any domain check runs.
    // スコープを誤った domain.committed 行は、ドメイン固有の検査より先にコミット時のエンベロープの
    // スコープ検査で拒否する。
    @Test
    void unknownDomainLinesAreRejectedAtCommit() {
        ObjectNode payload = JSON.createObjectNode()
                .put("domain", "no.such.domain");
        JsonNode foreignKey = JSON.createObjectNode().put("tenantId", "tenant-1")
                .put("workspaceId", "workspace-1").put("sessionId", "session-9");
        assertThatThrownBy(() -> addSecondExecutionWith(
                event(3, "domain.committed", payload, foreignKey, 1) + MARKER))
                .hasMessageContaining("The event names another Session.");
    }

    // A binding naming a never-committed intent sequence is a client fault
    // (400) — the 500 corruption fault is reserved for a
    // journal damaged inside the committed span.
    // 一度もコミットされていない intent シーケンスを指定したバインディングはクライアント側の不正で
    // 400 とする。破損を表す 500 は、コミット済み範囲内でジャーナルが損傷している場合に限る。
    @Test
    void aNeverCommittedIntentSequenceIsAClientFault() {
        store = newStore(10 * ALLOCATION, 10);
        ObjectNode candidate = request("reserve");
        ((ObjectNode) candidate.get("binding")).put("intentSequence", 99);
        assertThatThrownBy(() -> store.apply(candidate, WRITER_TOKEN,
                PUBLICATION_TOKEN))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Committed publication evidence is missing");
    }

    // 【補足】intent より後のジャーナルのリビジョンが欠けている（穴がある）場合、証拠として使わず拒否することを検証する。
    @Test
    void aJournalHoleAboveTheIntentFencesTheHeadPath() {
        store = newStore(10 * ALLOCATION, 10);
        reserve();
        append("tool.wait", event(3, "checkpoint.committed",
                checkpointPayload("checkpoint-1")) + MARKER, 1,
                List.of(), null);
        // A revision vanishes between the intent's and the locked head.
        // intent のリビジョンとロック済みの先頭の間で 1 つのリビジョンが消失する。
        jdbc.update("DELETE FROM ma_session_journal_tx WHERE tenant_id = 'tenant-1'"
                + " AND session_id = 'session-1' AND journal_revision = 3");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode())
                            .isEqualTo("managed_session_journal_corrupt");
                    assertThat(error.getStatus() >= 500 && error.getStatus() < 600).isTrue();
                });
    }

    // 【補足】intent より後のジャーナル行が破損している場合、500 相当のジャーナル破損として許可を拒否することを検証する。
    @Test
    void aCorruptedJournalRowAboveTheIntentFencesAuthorization() {
        store = newStore(10 * ALLOCATION, 10);
        reserve();
        append("tool.wait", event(3, "checkpoint.committed",
                checkpointPayload("checkpoint-1")) + MARKER, 1,
                List.of(), null);
        // A damaged write zeroed a revision's byte_length between the
        // intent's and the head must refuse the evidence with
        // the journal-corruption fault (500), not a client request fault.
        // 書き込みの破損で intent と先頭の間のリビジョンの byte_length が 0 になった場合、クライアント
        // 要求の不備ではなくジャーナル破損の 500 として証拠を拒否しなければならない。
        byte[] zeroed = new byte[0];
        jdbc.update(
                "UPDATE ma_session_journal_tx SET record_bytes = ?, byte_length = 0, record_digest = ?"
                        + " WHERE tenant_id = 'tenant-1' AND session_id = 'session-1' AND"
                        + " journal_revision = 3",
                zeroed, ExtensionRecordJournal.sha256(zeroed));
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode())
                            .isEqualTo("managed_session_journal_corrupt");
                    assertThat(error.getStatus() >= 500 && error.getStatus() < 600).isTrue();
                });
    }

    // 【補足】ジャーナルのシーケンス範囲が重複している場合、どちらの行か決められないため拒否することを検証する。
    @Test
    void anOverlappingJournalRangeFencesTheHeadPath() {
        store = newStore(10 * ALLOCATION, 10);
        reserve();
        // The intent's sequence suddenly matches two revisions.
        // intent のシーケンスが突然 2 つのリビジョンに一致する。
        jdbc.update(
                "UPDATE ma_session_journal_tx SET last_sequence = 2 WHERE tenant_id ="
                        + " 'tenant-1' AND session_id = 'session-1' AND"
                        + " journal_revision = 1");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getCode())
                            .isEqualTo("managed_session_journal_corrupt");
                    assertThat(error.getStatus() >= 500 && error.getStatus() < 600).isTrue();
                });
    }

    // 【補足】1 回のコミットに含まれる複数のアクティベーション変更のうち、最後の変更が先頭（ma_session_head）に
    // 反映されることを検証する。
    @Test
    void oneCommitKeepsTheLastActivationChange() {
        reserve();
        // Two activation changes in one transaction: the head must record
        // the last one. The two payloads differ in
        // every column, so all four discriminate last from first.
        // 1 トランザクションにアクティベーションの変更が 2 つあれば、先頭に記録するのは後の変更である。
        // 両ペイロードはすべての列が異なり、4 列すべてで後の値か先の値かを識別できる。
        ObjectNode firstActive = activation("active");
        firstActive.put("expiresAt", System.currentTimeMillis() + 180_000);
        ObjectNode lastReleased = activation("released");
        lastReleased.put("activationId", "activation-2").put("epoch", 2);
        lastReleased.put("expiresAt", System.currentTimeMillis() + 60_000);
        append("activation.rotate",
                event(3, "activation.changed", firstActive)
                        + event(4, "activation.changed", lastReleased) + MARKER,
                2, List.of(resource(binding.get("checkpointRef"), checkpoint)), "checkpoint-1");
        var rotated = jdbc.queryForMap("SELECT activation_id,"
                + " activation_phase, activation_event_epoch,"
                + " activation_expires_at FROM ma_session_head");
        assertThat(rotated.get("activation_id")).isEqualTo("activation-2");
        assertThat(rotated.get("activation_phase")).isEqualTo("released");
        assertThat(rotated.get("activation_event_epoch")).isEqualTo(2L);
        assertThat(rotated.get("activation_expires_at"))
                .isEqualTo(lastReleased.get("expiresAt").asLong());
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("Activation is not active");
        // Missing authoritative head columns must never revive an activation.
        // 正本の先頭の列が欠けても、アクティベーションを復活させてはならない。
        jdbc.update("UPDATE ma_session_head SET"
                + " activation_id = NULL, activation_phase = NULL,"
                + " activation_event_epoch = NULL,"
                + " activation_expires_at = NULL,"
                + " activation_head_revision = NULL");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("Activation is not active");
        jdbc.update("UPDATE ma_session_head SET"
                + " activation_id = NULL, activation_phase = NULL,"
                + " activation_event_epoch = NULL,"
                + " activation_expires_at = NULL,"
                + " activation_head_revision = NULL");
        assertThatThrownBy(() -> store.verifyDispatch(
                executions.findByExecutionCallId("execution-1"), "pub-1",
                PUBLICATION_TOKEN))
                .hasMessageContaining("Original activation is fenced");
    }

    // 【補足】アクティベーションの phase が active でも期限（expiresAt）が過ぎていれば、reserve / renew /
    // ディスパッチ前の検証（verifyDispatch）をすべて拒否することを検証する。
    @Test
    void activePhaseWithExpiredDeadlinePreventsReserveRenewAndDispatch() {
        reserve();
        var execution = executions.findByExecutionCallId("execution-1");
        assertThat(store.verifyDispatch(execution, "pub-1", PUBLICATION_TOKEN)).isNotNull();
        ObjectNode expired = activation("active").put("expiresAt", System.currentTimeMillis() - 1_000);
        append("activation.expire", event(3, "activation.changed", expired) + MARKER, 1,
                List.of(resource(binding.get("checkpointRef"), checkpoint)), "checkpoint-1");
        assertThatThrownBy(this::reserve).hasMessageContaining("Activation is not active");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("Activation is not active");
        assertThatThrownBy(() -> store.verifyDispatch(execution, "pub-1", PUBLICATION_TOKEN))
                .hasMessageContaining("Original activation is fenced");
    }

    // 【補足】activationId / phase に不正な値（空文字、長すぎる文字列、数値、null）を持つ activation.changed は
    // "must fit the journal head" で拒否され、先頭の値が変わらず、既存の許可も有効なままであることを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"activationId", "phase"})
    void invalidActivationFieldsAreRejectedWithoutChangingTheHead(String field) {
        reserve();
        var before = jdbc.queryForMap("SELECT activation_id, activation_phase, journal_revision"
                + " FROM ma_session_head");
        for (JsonNode invalid : List.of(JSON.getNodeFactory().textNode(""),
                JSON.getNodeFactory().textNode("x".repeat("activationId".equals(field) ? 513 : 33)),
                JSON.getNodeFactory().numberNode(1), JSON.getNodeFactory().nullNode())) {
            ObjectNode changed = activation("active");
            changed.set(field, invalid);
            assertThatThrownBy(() -> append("activation.invalid",
                    event(3, "activation.changed", changed)
                            + event(4, "activation.changed", activation("active")) + MARKER,
                    2, List.of(), null))
                    .hasMessageContaining("must fit the journal head");
        }
        assertThat(jdbc.queryForMap("SELECT activation_id, activation_phase, journal_revision"
                + " FROM ma_session_head")).isEqualTo(before);
        assertThat(store.verifyDispatch(executions.findByExecutionCallId("execution-1"),
                "pub-1", PUBLICATION_TOKEN)).isNotNull();
    }

    // 【補足】書き込み元のリースが切れただけで、ディスパッチ前の検証が "Original Session owner is fenced" で
    // 拒否されることを検証する。
    @Test
    void expiredWriterLeaseAloneFencesDispatch() {
        reserve();
        var execution = executions.findByExecutionCallId("execution-1");
        assertThat(store.verifyDispatch(execution, "pub-1", PUBLICATION_TOKEN)).isNotNull();
        // Expire the head lease only. acquireWriter would also rewrite writer identity and
        // reinstate a live lease, so the fence would trip on identity, never on writer_live.
        // 失効させるのは先頭のリースだけとする。acquireWriter を使うと書き込み元の識別情報も変わり、
        // 有効なリースが再設定される。そうなるとフェンスが writer_live でなく識別情報で作動してしまう。
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 946684800000");
        assertThatThrownBy(() -> store.verifyDispatch(execution, "pub-1", PUBLICATION_TOKEN))
                .hasMessageContaining("Original Session owner is fenced");
    }

    // 【補足】fence 後は renew できず、未開始で閉じる（close_not_started）には実行がキャンセル要求済みであるという
    // 永続的な証拠が必要なことを検証する。証拠があれば NOT_STARTED になり、以後の再送・fence も同じ結果を返す。
    @Test
    void fencesUnusedCapacityAndRequiresDurableNoStartForFullRelease() {
        reserve();
        assertThat(store.apply(request("fence"), WRITER_TOKEN, null).path("state").asText()).isEqualTo("FENCED");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN)).hasMessageContaining("fenced");
        assertThatThrownBy(() -> store.apply(request("close_not_started"), WRITER_TOKEN, null))
                .hasMessageContaining("not-started proof");
        var original = executions.findByExecutionCallId("execution-1");
        executions.requestCancel(original.getExecutionCallId(), original.getVersion());
        JsonNode closed = store.apply(request("close_not_started"), WRITER_TOKEN, null);
        assertThat(closed.path("state").asText()).isEqualTo("NOT_STARTED");
        assertThat(store.apply(request("close_not_started"), WRITER_TOKEN, null)).isEqualTo(closed);
        assertThat(store.apply(request("fence"), WRITER_TOKEN, null)).isEqualTo(closed);
        assertThatThrownBy(this::reserve).hasMessageContaining("fenced");
    }

    // 【補足】fence 済みのキャプチャは同時キャプチャ数（active captures、上限 1）に数えず、2 つ目を予約できることを検証する。
    @Test
    void fencedProducerDoesNotOccupyAnActiveCaptureSlot() {
        ObjectNode second = addSecondExecution();
        store = newStore(2 * ALLOCATION, 1);
        reserve();
        store.apply(request("fence"), WRITER_TOKEN, null);
        ObjectNode next = request("reserve");
        next.set("binding", second);
        assertThat(store.apply(next, WRITER_TOKEN, PUBLICATION_TOKEN)
                .path("state").asText()).isEqualTo("OPEN");
    }

    // 【補足】期限切れで未使用の予約は、次の reserve 時に FENCED にされ、確保していたバイト（held）が 0 に戻り、
    // その容量で新しい予約ができることを検証する（遅延解放）。
    @Test
    void expiredUnusedReservationReleasesCapacityOnTheNextReserve() {
        ObjectNode second = addSecondExecution();
        store = newStore(ALLOCATION, 1);
        reserve();
        jdbc.update("UPDATE ma_output_capture SET expires_at = 1 WHERE publication_id = 'pub-1'");
        ObjectNode next = request("reserve");
        next.set("binding", second);
        assertThat(store.apply(next, WRITER_TOKEN, PUBLICATION_TOKEN)
                .path("state").asText()).isEqualTo("OPEN");
        var expired = jdbc.queryForMap("SELECT state, capture_held_bytes, producer_held_bytes,"
                + " admission_held_bytes FROM ma_output_capture WHERE publication_id ="
                            + " 'pub-1'");
        assertThat(expired.get("state")).isEqualTo("FENCED");
        assertThat(((Number) expired.get("capture_held_bytes")).longValue()).isZero();
        assertThat(((Number) expired.get("producer_held_bytes")).longValue()).isZero();
        assertThat(((Number) expired.get("admission_held_bytes")).longValue()).isZero();
    }

    // 【補足】書き込み元が交代した後、新しい書き込み元（writer-2）は元の公開を renew できないが fence はできることを
    // 検証する。元の書き込み元のトークンも使えない。
    @Test
    void replacementWriterMayFenceButCannotRenewOriginalPublication() {
        reserve();
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 946684800000");
        new TransactionTemplate(manager).executeWithoutResult(status -> sessions.acquireWriter("tenant-1", "session-1",
                "b".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer-2", 300000L)));
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN)).isInstanceOf(RuntimeException.class);
        ObjectNode replacement = request("renew");
        replacement.set("owner", JSON.createObjectNode().put("writerId", "writer-2").put("writerGeneration", 2));
        assertThatThrownBy(() -> store.apply(replacement, "b".repeat(32), PUBLICATION_TOKEN)).hasMessageContaining("Original writer");
        replacement.put("operation", "fence");
        assertThat(store.apply(replacement, "b".repeat(32), null).path("state").asText()).isEqualTo("FENCED");
    }

    // 【補足】同じ reserve を 2 スレッドで同時に送っても結果は同じで、容量は 1 回分だけ計上されることを検証する。
    // また、容量計算には出力本体だけでなくメタデータ分（ALLOCATION に含まれる producer / admission の枠）も含むため、
    // ALLOCATION - 1 では拒否されることを確認する。
    @Test
    void concurrentReplayChargesOnceAndCapacityIncludesMetadata() throws Exception {
        store = newStore(ALLOCATION, 1);
        CountDownLatch start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var one = pool.submit(() -> {
                start.await();
                return reserve();
            });
            var two = pool.submit(() -> {
                start.await();
                return reserve();
            });
            start.countDown();
            assertThat(one.get()).isEqualTo(two.get());
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isEqualTo(1);
        jdbc.update("DELETE FROM ma_output_capture");
        store = newStore(ALLOCATION - 1, 1);
        assertRefused(this::reserve, true, "tenant_bytes");
        store = newStore(ALLOCATION, 1);
        assertThat(reserve().path("captureBytes").asLong()).isEqualTo(CAPTURE_BYTES);
    }

    // 【補足】容量不足で拒否する際、集計クエリ（SUM）がテナント単位とセッション単位で 1 回ずつ、計 2 回だけ
    // 実行されることを検証する。JdbcTemplate をサブクラス化して実行 SQL を記録している。
    @Test
    void capacityRefusalReadsEachScopeAggregateOnce() {
        ObjectNode second = addSecondExecution();
        List<String> aggregates = new java.util.ArrayList<>();
        JdbcTemplate observed = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(jdbc.getDataSource()) {
            @Override
            public <T> T query(String sql, org.springframework.jdbc.core.PreparedStatementSetter setter,
                    org.springframework.jdbc.core.ResultSetExtractor<T> extractor) {
                if (sql.startsWith("SELECT COALESCE(SUM(")) {
                    aggregates.add(sql);
                }
                return super.query(sql, setter, extractor);
            }
        };
        store = new ToolPublicationStore(observed, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        aggregates.clear();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "session_bytes");
        assertThat(aggregates).hasSize(2);
        assertThat(aggregates.getFirst()).contains("tenant_id = ?", "AS used");
        assertThat(aggregates.getLast()).contains("scope_ref = ?", "AS retained", "producer_phase <> 'FINISHING'");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isEqualTo(1);
    }

    // 【補足】テナントのバイト数・セッションのバイト数・同時キャプチャ数の各上限を超えたとき、それぞれの
    // 上限名（tenant_bytes / session_bytes / active_captures）で拒否されることを検証する。
    @Test
    void refusesEachExhaustedLimitWithItsOwnCode() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, ALLOCATION - 1, 10));
        assertRefused(this::reserve, true, "tenant_bytes");
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION - 1, 10 * ALLOCATION, 10));
        assertRefused(this::reserve, true, "session_bytes");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isZero();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 1));
        reserve();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "active_captures");
        // A fenced capture stops counting, so the refused reservation now fits.
        // フェンスで切り離したキャプチャは計上されなくなるため、先ほど拒否された予約が上限内に収まる。
        store.apply(request("fence"), WRITER_TOKEN, null);
        assertThat(store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN).path("state").asText())
                .isEqualTo("OPEN");
    }

    // 【補足】バイト上限とスロット上限が同時に埋まっている場合、拒否理由にはバイト上限を示し、再試行可能（429）と
    // することを検証する。
    @Test
    void namesTheByteLimitWhenTheCaptureSlotsAreFullToo() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION, 10 * ALLOCATION, 1));
        reserve();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        // The Session's bytes and its one slot are both taken by an open
        // capture: the byte limit is named, and it is retryable, because the
        // capture gives both back when it ends.
        // 開いているキャプチャがセッションのバイト枠と唯一のスロットの両方を使用している。
        // 拒否理由にはバイト上限を示す。終了時には両方の枠が戻るため、再試行できる。
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "session_bytes");
        store.apply(request("fence"), WRITER_TOKEN, null);
        assertThat(store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN).path("state").asText())
                .isEqualTo("OPEN");
    }

    // 【補足】使用済みバイト（解放されない分）だけで上限が埋まる場合に限り、再試行不可（409 retention_exhausted）と
    // することを検証する。開いているキャプチャの確保分は終了時に戻るので、それが原因なら再試行可能（429）。
    @Test
    void refusesWithoutRetryOnlyWhenUsedBytesAloneFillTheLimit() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        // One byte of the open capture is used: only that byte outlives it.
        // 開いているキャプチャのうち、使用済みなのは 1 バイト。キャプチャ終了後も残るのはその 1
        // バイトだけである。
        jdbc.update("UPDATE ma_output_capture SET capture_used_bytes = 1");
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION + 1, 10 * ALLOCATION, 10));
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "session_bytes");
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION, 10 * ALLOCATION, 10));
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), true, "session_bytes");
        // A finished capture keeps everything it used until its Session is
        // collected: nothing about it frees on its own.
        // 終了済みのキャプチャで使用した分は、セッションが回収されるまで保持される。終了しただけで解放さ
        // れるものはない。
        jdbc.update("UPDATE ma_output_capture SET state = 'FENCED', expires_at = NULL,"
                + " capture_used_bytes = capture_held_bytes, producer_used_bytes = producer_held_bytes,"
                + " admission_used_bytes = admission_held_bytes");
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 2 * ALLOCATION - 1, 10 * ALLOCATION, 10));
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), true, "session_bytes");
    }

    // 【補足】同じテナントの別セッションの開いているキャプチャが終了してもこのセッションの使用済みバイトは減らないため、
    // セッション上限で再試行不可と判断することを検証する。
    @Test
    void anotherSessionsOpenCaptureDoesNotFreeThisSessionsRetainedBytes() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN);
        // The first capture finished here with everything used; the second
        // is still open but now belongs to another Session of the tenant.
        // 最初のキャプチャはこのセッションで全割り当てを使い切って終了した。2 番目は開いたままだが、
        // 現在は同じテナントの別のセッションに属する。
        jdbc.update("UPDATE ma_output_capture SET state = 'FENCED', expires_at = NULL,"
                + " capture_used_bytes = capture_held_bytes, producer_used_bytes = producer_held_bytes,"
                + " admission_used_bytes = admission_held_bytes WHERE publication_id = ?",
                "pub-1".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_output_capture SET scope_ref = ? WHERE publication_id = ?", OTHER_SCOPE,
                "pub-2".getBytes(StandardCharsets.UTF_8));
        // The tenant fails first, and its open capture could make room
        // there; the Session's used bytes still leave none.
        // テナントの制限に先にかかり、そのテナントの開いているキャプチャが終了すればテナント内に空きが
        // できる可能性はある。しかし、このセッションの使用済みバイトを差し引くと空きはない。
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 2 * ALLOCATION - 1, 3 * ALLOCATION - 1, 10));
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), true, "session_bytes");
    }

    // 【補足】別セッションの使用済みバイトはこのセッションの上限計算に含めないことを検証する（再試行可能の 429）。
    @Test
    void anotherSessionsUsedBytesDoNotFillThisSessionsLimit() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        ObjectNode firstRequest = request("reserve");
        reserve();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN);
        // The first capture finished with everything used, in another Session
        // of the tenant; this Session holds only the second, still open.
        // 最初のキャプチャは同じテナントの別のセッションで全割り当てを使い切って終了した。
        // このセッションに属するのは、まだ開いている 2 番目のキャプチャだけである。
        jdbc.update("UPDATE ma_output_capture SET state = 'FENCED', expires_at = NULL, scope_ref = ?,"
                + " capture_used_bytes = capture_held_bytes, producer_used_bytes = producer_held_bytes,"
                + " admission_used_bytes = admission_held_bytes WHERE publication_id = ?", OTHER_SCOPE,
                "pub-1".getBytes(StandardCharsets.UTF_8));
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 2 * ALLOCATION - 1, 10 * ALLOCATION, 10));
        assertRefused(() -> store.apply(firstRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "session_bytes");
    }

    // 【補足】終了済みだが受領記録からまだ参照されていない（producer_phase=FINISHED）キャプチャは、未使用の受付分を
    // 返す可能性があるので使用済み（retained）とみなさず再試行可能とし、REFERENCED になって受付分が確定すれば
    // 空きができて予約できることを検証する。
    @Test
    void anUnreferencedAdmissionDoesNotCountAsRetained() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        // Finished and fenced with its output fully used, but not yet
        // referenced: the receipt still gives back the admission it did not use.
        // 終了済みでフェンスがかかり、出力をすべて使用したが、まだ参照されていない。受領記録は受付時に
        // 確保して未使用だった分を返す。
        jdbc.update("UPDATE ma_output_capture SET state = 'FENCED', expires_at = NULL, producer_phase = 'FINISHED',"
                + " capture_used_bytes = capture_held_bytes, producer_used_bytes = producer_held_bytes,"
                + " admission_used_bytes = 100");
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 2 * ALLOCATION - 1, 10 * ALLOCATION, 10));
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "session_bytes");
        jdbc.update("UPDATE ma_output_capture SET producer_phase = 'REFERENCED',"
                + " admission_held_bytes = admission_used_bytes");
        assertThat(store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN).path("state").asText())
                .isEqualTo("OPEN");
    }

    // 【補足】容量不足で拒否するたびに、判断材料（上限名、retained、テナント/スコープ、保持量 held・使用量 used・
    // 要求量 requested・許容量 allowed・受理可能件数 admits）を WARN ログに出すことを検証する。
    // Logback の ListAppender を一時的に付けてログ出力を捕捉する。
    @Test
    void logsEachRefusalWithWhatItWeighed() {
        Logger log = (Logger) LoggerFactory.getLogger(ToolPublicationStore.class);
        ListAppender<ILoggingEvent> logged = new ListAppender<>();
        logged.start();
        log.addAppender(logged);
        try {
            ObjectNode second = addSecondExecution();
            store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                    new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
            reserve();
            Map<String, Object> keys = jdbc.queryForMap("SELECT scope_ref FROM ma_output_capture");
            // Distinct numbers: the capture holds 10 bytes less than an
            // allocation, has used 3, and now belongs to another Session.
            // 区別できる値を使う。キャプチャの保持量は割当量より 10 バイト少なく、使用済みは 3 バイトで、
            // 現在は別のセッションに属する。
            jdbc.update("UPDATE ma_output_capture SET capture_held_bytes = capture_held_bytes - 10,"
                    + " capture_used_bytes = 3, scope_ref = ?", OTHER_SCOPE);
            ObjectNode secondRequest = request("reserve");
            secondRequest.set("binding", second);
            store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                    new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, ALLOCATION + 5, 10));
            assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "tenant_bytes");
            store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                    new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, ALLOCATION + 2, 10));
            assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), true, "tenant_bytes");
            store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                    new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 1));
            assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "active_captures");
            String identity = " tenant=" + com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys.key("tenant-1")
                    + " scope=" + keys.get("scope_ref");
            String held = " held=" + (ALLOCATION - 10) + " used=3 requested=" + ALLOCATION;
            assertThat(logged.list).extracting(ILoggingEvent::getFormattedMessage).containsExactly(
                    "Tool publication reservation refused limit=tenant_bytes retained=false" + identity + held
                            + " allowed=" + (ALLOCATION + 5) + " admits=1",
                    "Tool publication reservation refused limit=tenant_bytes retained=true" + identity + held
                            + " allowed=" + (ALLOCATION + 2) + " admits=1",
                    "Tool publication reservation refused limit=active_captures retained=false" + identity
                            + " held=1 used=0 requested=1 allowed=1 admits=1");
            assertThat(logged.list).extracting(ILoggingEvent::getLevel).containsOnly(Level.WARN);
        } finally {
            log.detachAppender(logged);
        }
    }

    // 【補足】テナント上限とセッション上限は、それぞれ自分の範囲の合計で判定することを検証する。
    // 別セッションに移したキャプチャはテナント上限には効くが、セッション上限には効かない。
    @Test
    void eachByteLimitChargesItsOwnSum() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        // Hand the first capture to another Session of the same tenant: the
        // tenant still carries its bytes, this Session no longer does.
        // 最初のキャプチャを同一テナントの別セッションに移す。このテナント分のバイトとしては計上され
        // 続けるが、このセッションの計上からは外れる。
        jdbc.update("UPDATE ma_output_capture SET scope_ref = ?", OTHER_SCOPE);
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, ALLOCATION, 10));
        assertRefused(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN), false, "tenant_bytes");
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION, 10 * ALLOCATION, 10));
        assertThat(store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN).path("state").asText())
                .isEqualTo("OPEN");
    }

    private static void assertRefused(ThrowingCallable reservation, boolean retained, String limit) {
        assertThatThrownBy(reservation).isInstanceOfSatisfying(ManagedAgentException.class,
                error -> assertRefusal(error, retained, limit));
    }

    // A refusal that used bytes alone cause is a 409; any other is a 429.
    // 使用済みバイトだけが拒否の原因なら 409、ほかの要因があれば 429 を返す。
    private static void assertRefusal(ManagedAgentException error, boolean retained, String limit) {
        assertThat(error.getStatus()).isEqualTo(retained ? 409 : 429);
        assertThat(error.getCode()).isEqualTo(retained ? "managed_tool_publication_retention_exhausted"
                : "managed_tool_publication_capacity_exhausted");
        assertThat(error.getMessage()).isEqualTo("Tool publication reservation refused at the " + limit + " limit");
        assertThat(error.getDetails()).containsEntry("limit", limit).containsOnlyKeys("limit", "admits");
    }

    // 【補足】拒否応答の details.admits に「このセッションが同時に保持できる予約件数」を返すことを検証する（#14518）。
    // クライアントが一括処理（batch）の件数を調整するための情報。最も厳しい上限で決まり、自セッションの使用済み
    // バイトは差し引くが別セッションの使用済み分は差し引かず、値は負にならない。
    @Test
    void saysHowManyReservationsTheSessionCouldEverHoldAtOnce() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        // Three open captures of this Session hold three allocations.
        // このセッションの開いているキャプチャ 3 件が、割り当て 3 件分を保持する。
        copyCapture("pub-1", "pub-3");
        copyCapture("pub-1", "pub-4");
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        // Open captures end, so what they hold does not count against a
        // batch: each limit admits as many as it could hold (#14518).
        // 開いているキャプチャはいずれ終了するため、それらが現在保持する分はバッチの上限計算に算入
        // しない。各制限で本来保持できる件数まで受理する（#14518）。
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION,
                4 * ALLOCATION - 1, 10), "tenant_bytes", 3);
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 4 * ALLOCATION - 1,
                10 * ALLOCATION, 10), "session_bytes", 3);
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION,
                10 * ALLOCATION, 3), "active_captures", 3);
        // The tightest limit decides, whichever one refused.
        // どの制限が拒否の契機でも、最も厳しい制限が上限を決める。
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 5 * ALLOCATION / 2,
                39 * ALLOCATION / 10, 10), "tenant_bytes", 2);
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION,
                39 * ALLOCATION / 10, 2), "tenant_bytes", 2);
        // This Session's used bytes stay charged while it lives, so they
        // come off what it could hold.
        // このセッションが存在する間は使用済みバイトが計上されるので、保持できる量からその分を差し引く。
        jdbc.update("UPDATE ma_output_capture SET capture_used_bytes = capture_held_bytes,"
                + " producer_used_bytes = producer_held_bytes, admission_used_bytes = admission_held_bytes"
                + " WHERE publication_id = ?", "pub-1".getBytes(StandardCharsets.UTF_8));
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 4 * ALLOCATION - 1,
                10 * ALLOCATION, 10), "session_bytes", 2);
        // A refusal that used bytes alone cause says it too.
        // 使用済みバイトだけが拒否の原因なら、応答にもそう示す。
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 2 * ALLOCATION - 1, 10 * ALLOCATION, 10));
        assertThatThrownBy(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertRefusal(error, true, "session_bytes");
                    assertThat(error.getDetails()).containsEntry("admits", 0L);
                });
        // Used bytes past the limit still leave none, not fewer than none.
        // 使用済みバイトが上限を超えても、残りは 0 であって負の値にはならない。
        jdbc.update("UPDATE ma_output_capture SET capture_used_bytes = capture_held_bytes,"
                + " producer_used_bytes = producer_held_bytes, admission_used_bytes = admission_held_bytes"
                + " WHERE publication_id = ?", "pub-3".getBytes(StandardCharsets.UTF_8));
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, ALLOCATION, 10 * ALLOCATION, 10));
        assertThatThrownBy(() -> store.apply(secondRequest, WRITER_TOKEN, PUBLICATION_TOKEN))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertRefusal(error, true, "session_bytes");
                    assertThat(error.getDetails()).containsEntry("admits", 0L);
                });
        // Another Session's used bytes free when it retires, so they do not.
        // 別のセッションの使用済みバイトはそのセッションの退役時に解放されるため、差し引かない。
        jdbc.update("UPDATE ma_output_capture SET scope_ref = ? WHERE publication_id = ?", OTHER_SCOPE,
                "pub-1".getBytes(StandardCharsets.UTF_8));
        assertAdmits(secondRequest, new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION,
                4 * ALLOCATION - 1, 10), "tenant_bytes", 2);
    }

    // 【補足】スロット上限で拒否したときの admits 計算で、差し引くのは自セッションの使用済みバイトだけであり、
    // 開いているキャプチャの確保分・別セッションの使用量・終了処理中（FINISHING）の分は差し引かないことを検証する。
    @Test
    void countsOnlyTheSessionsOwnRetainedOutputWhenTheCaptureSlotsRefuse() {
        ObjectNode second = addSecondExecution();
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings,
                new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2, 10 * ALLOCATION, 10 * ALLOCATION, 10));
        reserve();
        copyCapture("pub-1", "pub-3");
        copyCapture("pub-1", "pub-4");
        copyCapture("pub-1", "pub-5");
        // This Session keeps one finished, fully used capture and one open,
        // unused one; another Session has two open captures, one fully used.
        // The three open captures take every slot.
        // このセッションは全量使用済みで終了したキャプチャと、開いている未使用のキャプチャを各 1
        // 件持つ。別セッションには開いているものが 2 件あり、そのうち片方は全量使用済みである。
        // 開いている 3 件ですべてのスロットを占める。
        jdbc.update("UPDATE ma_output_capture SET state = 'FENCED', expires_at = NULL,"
                + " capture_used_bytes = capture_held_bytes, producer_used_bytes = producer_held_bytes,"
                + " admission_used_bytes = admission_held_bytes WHERE publication_id = ?",
                "pub-1".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_output_capture SET scope_ref = ? WHERE publication_id IN (?, ?)", OTHER_SCOPE,
                "pub-3".getBytes(StandardCharsets.UTF_8), "pub-4".getBytes(StandardCharsets.UTF_8));
        jdbc.update("UPDATE ma_output_capture SET capture_used_bytes = capture_held_bytes,"
                + " producer_used_bytes = producer_held_bytes, admission_used_bytes = admission_held_bytes"
                + " WHERE publication_id = ?", "pub-3".getBytes(StandardCharsets.UTF_8));
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        ToolPublicationStore.Capacity capacity = new ToolPublicationStore.Capacity(CAPTURE_BYTES * 2,
                3 * ALLOCATION, 10 * ALLOCATION, 3);
        // Only this Session's used bytes come off: not what its open capture
        // holds, nor what the other Session used.
        // 差し引くのはこのセッションの使用済みバイトだけである。開いているキャプチャが確保した量も、
        // 別セッションの使用量も含めない。
        assertAdmits(secondRequest, capacity, "active_captures", 2);
        // A pending finish can still give its terminal back, so its used
        // bytes do not come off either.
        // 終了処理が保留中なら終端分を返せる可能性が残るので、その使用済みバイトも差し引かない。
        jdbc.update("UPDATE ma_output_capture SET producer_phase = 'FINISHING',"
                + " capture_used_bytes = capture_held_bytes, producer_used_bytes = producer_held_bytes,"
                + " admission_used_bytes = admission_held_bytes WHERE publication_id = ?",
                "pub-5".getBytes(StandardCharsets.UTF_8));
        assertAdmits(secondRequest, capacity, "active_captures", 2);
    }

    private void assertAdmits(ObjectNode request, ToolPublicationStore.Capacity capacity, String limit,
            long admits) {
        store = new ToolPublicationStore(jdbc, manager, sessions, executions, bindings, capacity);
        assertThatThrownBy(() -> store.apply(request, WRITER_TOKEN, PUBLICATION_TOKEN)).isInstanceOfSatisfying(
                ManagedAgentException.class, error -> {
                    assertRefusal(error, false, limit);
                    assertThat(error.getDetails()).containsEntry("admits", admits);
                });
    }

    // Another open capture of the same Session, as a reservation leaves it.
    // 予約が成立した直後の状態にある、同じセッションの別の未終了キャプチャ。
    private void copyCapture(String from, String to) {
        jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                + " publication_id, execution_call_id, capture_id, binding_json, binding_digest, token_hash, state,"
                + " expires_at, capture_bytes, producer_bytes, admission_bytes, capture_held_bytes,"
                + " producer_held_bytes, admission_held_bytes, is_write_evidence) SELECT scope_ref,"
                + " tenant_id, workspace_id, session_id, ?, ?, ?, binding_json, binding_digest, token_hash, state,"
                + " expires_at, capture_bytes, producer_bytes, admission_bytes, capture_held_bytes,"
                + " producer_held_bytes, admission_held_bytes, is_write_evidence FROM ma_output_capture"
                + " WHERE publication_id = ?", to.getBytes(StandardCharsets.UTF_8), digest(to),
                to.getBytes(StandardCharsets.UTF_8), from.getBytes(StandardCharsets.UTF_8));
    }

    // 【補足】実行のディスパッチ（ワーカーへの送出）が処理権取得済みになった後の最初の reserve は "before dispatch" で
    // 拒否されることを検証する。予約はディスパッチ前に済ませる必要がある。
    @Test
    void refusesFirstReservationAfterDispatchHasBeenClaimed() {
        var execution = executions.claimDispatch("execution-1", "dispatcher", java.time.Duration.ofMinutes(1));
        assertThat(execution).isNotNull();
        assertThatThrownBy(this::reserve).hasMessageContaining("before dispatch");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Integer.class)).isZero();
    }

    // 【補足】ディスパッチ前に作った予約は、実行中（EXECUTING）や状態不明（unknown）になっても再送・renew で
    // 同じ束縛を返し続けることを検証する。
    @Test
    void originalReservationRemainsUsableWhileExecutionIsRunning() {
        JsonNode original = reserve();
        var execution = executions.claimDispatch("execution-1", "dispatcher", java.time.Duration.ofMinutes(1));
        assertThat(executions.compareAndSet(execution, execution.withState(ToolExecutionRecord.State.EXECUTING, false),
                "dispatcher", execution.getDispatchGeneration())).isNotNull();
        assertThat(reserve()).isEqualTo(original);
        assertThat(store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN).path("bindingDigest"))
                .isEqualTo(original.path("bindingDigest"));
        var running = executions.findByExecutionCallId("execution-1");
        assertThat(executions.compareAndSet(running, running.withUnknown(),
                "dispatcher", running.getDispatchGeneration())).isNotNull();
        assertThat(reserve()).isEqualTo(original);
        assertThat(store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN).path("bindingDigest"))
                .isEqualTo(original.path("bindingDigest"));
    }

    // 【補足】ツール 400 件を含む大きなチェックポイント（64KiB 超〜1MiB）が最新でも、新旧どちらの束縛でも
    // 予約できることを検証する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void acceptsLargeCurrentCheckpointsWithFreshOrOriginalBindings(boolean freshBinding) {
        ObjectNode next = checkpoint.deepCopy();
        var items = (com.fasterxml.jackson.databind.node.ArrayNode) next.path("tools").path("items");
        ObjectNode first = (ObjectNode) items.get(0);
        for (int i = 2; i <= 400; i++) {
            items.add(first.deepCopy().put("executionCallId", "execution-" + i)
                    .put("functionCallId", "model-" + i));
        }
        JsonNode nextRef = ref("checkpoint-2", "managed-checkpoint", next);
        assertThat(nextRef.path("byteLength").asLong()).isBetween(65_537L, 1_048_576L);
        ObjectNode payload = checkpointPayload("checkpoint-2");
        payload.put("previousCheckpointId", "checkpoint-1");
        payload.set("stateRef", nextRef);
        append("checkpoint.commit", event(3, "checkpoint.committed", payload) + MARKER, 1,
                List.of(resource(nextRef, next)), "checkpoint-2");
        if (freshBinding) {
            binding.set("checkpointRef", nextRef);
        }
        assertThat(reserve().path("state").asText()).isEqualTo("OPEN");
    }

    // 【補足】別のツールの追加でチェックポイントが進んでも、元の束縛で renew / 再送ができることを検証する。
    // ただし自分のツールの状態が settled（決着済み）になったチェックポイントの後は renew を拒否する。
    @Test
    void renewsOriginalBindingWhenAnotherToolAdvancesTheWaitCheckpoint() {
        JsonNode original = reserve();
        ObjectNode originalBinding = binding.deepCopy();
        addSecondExecution();
        JsonNode renewed = store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN);
        assertThat(renewed.path("bindingDigest")).isEqualTo(original.path("bindingDigest"));
        ObjectNode replay = request("reserve");
        replay.set("binding", originalBinding);
        assertThat(store.apply(replay, WRITER_TOKEN, PUBLICATION_TOKEN).path("bindingDigest"))
                .isEqualTo(original.path("bindingDigest"));
        ObjectNode next = checkpoint.deepCopy();
        ((ObjectNode) next.path("tools").path("items").get(0)).put("state", "settled");
        JsonNode nextRef = ref("checkpoint-3", "managed-checkpoint", next);
        append("tool.wait", event(4, "checkpoint.committed",
                checkpointPayload("checkpoint-3")) + MARKER, 1,
                List.of(resource(nextRef, next)), "checkpoint-3");
        assertThatThrownBy(() -> store.apply(request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN))
                .hasMessageContaining("Checkpoint execution");
    }

    // 【補足】以前の書き込み元が作った未予約の intent を、新しい書き込み元（writer-2）が自分のものとして予約することは
    // できないことを検証する。
    @Test
    void cannotAdoptAnUnreservedIntentFromAnEarlierWriter() {
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 946684800000");
        new TransactionTemplate(manager).executeWithoutResult(status -> sessions.acquireWriter("tenant-1", "session-1",
                "b".repeat(32), new ManagedSessionStoreModels.AcquireWriterRequest("workspace-1", "writer-2", 300000L)));
        ObjectNode candidate = request("reserve");
        ((ObjectNode) candidate.get("binding")).put("writerId", "writer-2").put("writerGeneration", 2);
        candidate.set("owner", JSON.createObjectNode().put("writerId", "writer-2").put("writerGeneration", 2));
        assertThatThrownBy(() -> store.apply(candidate, "b".repeat(32), PUBLICATION_TOKEN))
                .hasMessageContaining("Original intent writer");
    }

    // 【補足】容量 1 件分のところへ異なる 2 件の reserve を同時に送ると、1 件だけ成功し、もう一方は tenant_bytes で
    // 拒否されること（過剰割り当てしない）を検証する。勝った方を fence すると未使用容量が戻り負けた方が予約でき、
    // close_not_started を 2 回送っても容量が二重に解放されないことも確認する。
    @Test
    void concurrentDistinctReservationsCannotOversubscribeAndFenceReleasesUnusedCapacity() throws Exception {
        ObjectNode second = addSecondExecution();
        store = newStore(ALLOCATION, 10);
        ObjectNode firstRequest = request("reserve");
        ObjectNode secondRequest = request("reserve");
        secondRequest.set("binding", second);
        CountDownLatch start = new CountDownLatch(1);
        List<Object> outcomes;
        try (var pool = Executors.newFixedThreadPool(2)) {
            var one = pool.submit(() -> attempt(start, firstRequest));
            var two = pool.submit(() -> attempt(start, secondRequest));
            start.countDown();
            outcomes = List.of(one.get(), two.get());
        }
        assertThat(outcomes.stream().filter(JsonNode.class::isInstance).count()).isEqualTo(1);
        assertThat(outcomes).filteredOn(ManagedAgentException.class::isInstance).singleElement()
                .satisfies(error -> assertRefusal((ManagedAgentException) error, false, "tenant_bytes"));
        String winner = jdbc.queryForObject("SELECT publication_id FROM ma_output_capture", String.class);
        ObjectNode loser = "pub-1".equals(winner) ? secondRequest : firstRequest;
        ObjectNode fence = request("fence").put("publicationId", winner);
        store.apply(fence, WRITER_TOKEN, null);
        assertThat(store.apply(loser, WRITER_TOKEN, PUBLICATION_TOKEN).path("state").asText()).isEqualTo("OPEN");
        String executionId = "pub-1".equals(winner) ? "execution-1" : "execution-2";
        var execution = executions.findByExecutionCallId(executionId);
        executions.requestCancel(executionId, execution.getVersion());
        fence.put("operation", "close_not_started");
        store.apply(fence, WRITER_TOKEN, null);
        store.apply(fence, WRITER_TOKEN, null);
        assertThat(store.apply(loser, WRITER_TOKEN, PUBLICATION_TOKEN).path("state").asText()).isEqualTo("OPEN");
    }

    private Object attempt(CountDownLatch start, JsonNode request) throws InterruptedException {
        start.await();
        try {
            return store.apply(request, WRITER_TOKEN, PUBLICATION_TOKEN);
        } catch (ManagedAgentException error) {
            return error;
        }
    }

    // 【補足】2 つ目のツール実行（execution-2 / pub-2）を用意するヘルパー。tool.intent をジャーナルに追加し、
    // チェックポイントに 2 件目のツールを加え、Broker 側の実行記録も作る。戻り値は 2 件目用の束縛 JSON。
    private ObjectNode addSecondExecution() {
        ObjectNode intent = JSON.createObjectNode().put("executionCallId", "execution-2").put("outcomeSource", "runtime");
        intent.set("argsRef", binding.get("argsRef"));
        return addSecondExecutionWith(event(3, "tool.intent", intent) + MARKER);
    }

    private ObjectNode addSecondExecutionWith(String intentRecords) {
        return addSecondExecutionWith(intentRecords, 1);
    }

    private ObjectNode addSecondExecutionWith(String intentRecords,
            int eventCount) {
        ObjectNode second = binding.deepCopy().put("publicationId", "pub-2").put("executionCallId", "execution-2")
                .put("captureId", "capture-2").put("modelCallId", "model-2").put("intentSequence", 3);
        ((ObjectNode) second.get("reference")).put("callId", "runtime-call-2");
        ObjectNode nextCheckpoint = checkpoint.deepCopy();
        ((ObjectNode) nextCheckpoint.get("identity")).put("coveredSequence", 3);
        ObjectNode item = nextCheckpoint.path("tools").path("items").get(0).deepCopy();
        item.put("executionCallId", "execution-2").put("functionCallId", "model-2");
        ((com.fasterxml.jackson.databind.node.ArrayNode) nextCheckpoint.path("tools").path("items")).add(item);
        checkpoint = nextCheckpoint;
        binding.set("checkpointRef", ref("checkpoint-2", "managed-checkpoint", checkpoint));
        second.set("checkpointRef", binding.get("checkpointRef"));
        append("tool.dispatch", intentRecords, eventCount,
                List.of(resource(binding.get("checkpointRef"), checkpoint)), "checkpoint-2");
        String digest = binding.path("requestDigest").asText();
        executions.findOrCreate(ToolExecutionRecord.prepared("execution-2", "idempotency-2", "binding-1", 1,
                "session-1", "runtime-1", "runtime-prompt-1", "runtime-call-2", digest,
                Map.of("sessionId", "runtime-1", "promptId", "runtime-prompt-1", "callId", "runtime-call-2",
                        "argsDigest", second.path("reference").path("argsDigest").asText(),
                        "payloadDigest", digest, "dispatchMode", "deferred_v3", "publicationId", "pub-2")));
        return second;
    }

    // 【補足】PublicationJournalFixture への薄い委譲ヘルパー群（容量指定のストア作成、reserve、要求 JSON、イベント行の生成）。
    private ToolPublicationStore newStore(long bytes, long count) {
        return journal.newStore(bytes, count);
    }

    private JsonNode reserve() {
        return store.apply(request("reserve"), WRITER_TOKEN, PUBLICATION_TOKEN);
    }

    private ObjectNode request(String operation) {
        return journal.request(operation);
    }

    private ObjectNode activation(String phase) {
        return PublicationJournalFixture.activation(phase);
    }

    private String event(long number, String kind, JsonNode payload) {
        return journal.event(number, kind, payload);
    }

    private String event(long number, String kind, JsonNode payload,
            JsonNode sessionKey, int v) {
        return PublicationJournalFixture.event(number, kind, payload,
                sessionKey, v);
    }

    // 【補足】ApiFixture は公開 API 系テストに渡す依存一式（Java の record で値をまとめたもの）。
    // largeApiFixture は total バイトの出力を 2 断片で公開・封印・finish・受領記録まで行い、投影済みの状態を返す。
    // maxRead で 1 回の read が返すバイト数を制限でき、分割読み取りの検証に使える。
    // 他テストクラス（ManagedArtifactReadIntegrationTest 等）から static メソッドとして呼ばれる。
    record ApiFixture(JdbcTemplate jdbc, DataSourceTransactionManager manager, JdbcManagedToolResultStore results,
            ManagedAgentStore sessions, ToolPublicationArtifactReader reader, ManagedAgentProperties properties,
            ManagedArtifactPolicy policy, JdbcManagedWorkspaceRegistry workspaces,
            ToolPublicationDataStore publications) {}

    static ApiFixture largeApiFixture(int total) throws Exception {
        var fixture = new ToolPublicationStoreTest();
        fixture.setup();
        return largeApiFixture(total, fixture);
    }

    static ApiFixture largeApiFixture(int total, javax.sql.DataSource source) throws Exception {
        return largeApiFixture(total, source, Integer.MAX_VALUE);
    }

    static ApiFixture largeApiFixture(int total, javax.sql.DataSource source, int maxRead) throws Exception {
        var fixture = new ToolPublicationStoreTest();
        fixture.initialize(source);
        return largeApiFixture(total, fixture, maxRead);
    }

    private static ApiFixture largeApiFixture(int total, ToolPublicationStoreTest fixture) throws Exception {
        return largeApiFixture(total, fixture, Integer.MAX_VALUE);
    }

    private static ApiFixture largeApiFixture(int total, ToolPublicationStoreTest fixture, int maxRead) throws Exception {
        var jdbc = fixture.jdbc;
        var manager = fixture.manager;
        var sessions = fixture.sessions;
        var executions = fixture.executions;
        var bindings = fixture.bindings;
        var binding = fixture.binding;
        var revision = fixture.journal.revision;
        var sequence = fixture.journal.sequence;
        var commitDigest = fixture.journal.commitDigest;
        long allocation =
                total
                        + ToolPublicationContract.PRODUCER_BYTES
                        + ToolPublicationContract.ADMISSION_BYTES;
        var store =
                new ToolPublicationStore(
                        jdbc,
                        manager,
                        sessions,
                        executions,
                        bindings,
                        new ToolPublicationStore.Capacity(total, allocation, allocation, 1));
        store.apply(
                fixture.request("reserve").put("captureBytes", total),
                WRITER_TOKEN,
                PUBLICATION_TOKEN);
        Map<String, byte[]> objects = new java.util.HashMap<>();
        ToolPublicationObjectStore bucket =
                new ToolPublicationObjectStore() {
                    @Override
                    public InputStream openRange(String key, long offset, long length, Runnable guard) {
                        guard.run();
                        try (InputStream full = open(key)) {
                            byte[] bytes = full.readAllBytes();
                            return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                        } catch (java.io.IOException error) {
                            throw new IllegalStateException(error);
                        }
                    }
                    @Override
                    public void putIfAbsent(String key, byte[] bytes) {
                        objects.putIfAbsent(key, bytes.clone());
                    }

                    @Override
                    public InputStream open(String key) {
                        return new java.io.FilterInputStream(new ByteArrayInputStream(objects.get(key))) {
                            @Override
                            public int read(byte[] bytes, int offset, int length) throws java.io.IOException {
                                return in.read(bytes, offset, Math.min(length, maxRead));
                            }
                        };
                    }

                    @Override
                    public void validateConfiguration() {}
                };
        var data =
                new ToolPublicationDataStore(
                        jdbc,
                        manager,
                        store,
                        sessions,
                        bucket,
                        Duration.ofMinutes(2),
                        Duration.ofSeconds(30),
                        VERIFICATION_BUDGET);
        JsonNode key = binding.get("sessionKey");
        byte[] segment = "A".repeat(total / 2).getBytes(StandardCharsets.UTF_8);
        verified(data).publishSegment(
                key,
                "pub-1",
                PUBLICATION_TOKEN,
                "operation-1",
                "stdout",
                0,
                segment,
                digest("A".repeat(total / 2)));

        verified(data).publishSegment(
                key,
                "pub-1",
                PUBLICATION_TOKEN,
                "operation-second",
                "stdout",
                1,
                "A".repeat(total / 2).getBytes(StandardCharsets.UTF_8),
                digest("A".repeat(total / 2)));
        verified(data).seal(
                        key,
                        "pub-1",
                        PUBLICATION_TOKEN,
                        "operation-seal",
                        "stdout",
                        2,
                        total,
                        digest("A".repeat(total)))
                .path("segmentCount")
                .asInt();
        verified(data).seal(
                key,
                "pub-1",
                PUBLICATION_TOKEN,
                "operation-seal-empty",
                "stderr",
                0,
                0,
                digest(""));

        ObjectNode page =
                JSON.createObjectNode()
                        .put("toolResult", "managed-tool-result/1")
                        .put("type", "page")
                        .put("captureId", "capture-1")
                        .put("streamId", "stdout")
                        .put("firstOrdinal", 0)
                        .put("offset", 0);
        page.putArray("segments")
                .add(
                        JSON.createObjectNode()
                                .put("byteLength", total / 2)
                                .put("digest", digest("A".repeat(total / 2))))
                .add(
                        JSON.createObjectNode()
                                .put("byteLength", total / 2)
                                .put("digest", digest("A".repeat(total / 2))));

        JsonNode ref =
                verified(data).publishResource(
                        key,
                        "pub-1",
                        PUBLICATION_TOKEN,
                        "operation-3",
                        "page:stdout:0",
                        "managed-tool-result-page",
                        page.toString().getBytes(StandardCharsets.UTF_8));

        ObjectNode manifest =
                JSON.createObjectNode()
                        .put("toolResult", "managed-tool-result/1")
                        .put("type", "manifest")
                        .put("tenantId", "tenant-1")
                        .put("sessionId", "session-1")
                        .put("turnId", "turn-1")
                        .put("executionCallId", "execution-1")
                        .put("callId", "runtime-call-1")
                        .put(
                                "invocationDigest",
                                binding.path("reference").path("argsDigest").asText())
                        .put("bindingGeneration", "1")
                        .put("captureId", "capture-1")
                        .put("revision", 1)
                        .put("executionStatus", "success")
                        .put("exitCode", 0)
                        .putNull("signal")
                        .put("captureScope", "process_pipes")
                        .put("capturePolicy", "complete_required")
                        .put("captureStatus", "complete")
                        .putNull("captureReason")
                        .put("upstreamTruncated", false);
        ObjectNode content =
                JSON.createObjectNode()
                        .put("streamId", "stdout")
                        .put("role", "stdout")
                        .put("mimeType", "application/octet-stream")
                        .put("state", "sealed")
                        .put("byteLength", total)
                        .put("digest", digest("A".repeat(total)));
        content.putArray("missingRanges");
        ObjectNode body = JSON.createObjectNode();
        ObjectNode pageLink =
                JSON.createObjectNode().put("segmentCount", 2).put("byteLength", total);
        pageLink.set("ref", ref);
        body.putArray("pages").add(pageLink);
        content.set("body", body);
        manifest.putArray("contents").add(content);
        ObjectNode stderr =
                JSON.createObjectNode()
                        .put("streamId", "stderr")
                        .put("role", "stderr")
                        .put("mimeType", "application/octet-stream")
                        .put("state", "sealed")
                        .put("byteLength", 0)
                        .put("digest", digest(""));
        stderr.putArray("missingRanges");
        ObjectNode emptyBody = JSON.createObjectNode();
        emptyBody.putArray("pages");
        stderr.set("body", emptyBody);
        ((com.fasterxml.jackson.databind.node.ArrayNode) manifest.path("contents")).add(stderr);
        JsonNode manifestRef =
                verified(data).publishResource(
                        key,
                        "pub-1",
                        PUBLICATION_TOKEN,
                        "operation-manifest",
                        "manifest:1",
                        "managed-tool-result-manifest",
                        manifest.toString().getBytes(StandardCharsets.UTF_8));
        ObjectNode capture =
                JSON.createObjectNode()
                        .put("captureStatus", "complete")
                        .putNull("captureReason")
                        .put("previewTruncated", false)
                        .put("deliveryStatus", "pending");
        capture.set("manifest", manifestRef);
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "success");
        envelope.putArray("responseParts");
        envelope.set("capture", capture);
        verified(data).finish(
                        key,
                        "pub-1",
                        PUBLICATION_TOKEN,
                        "operation-finish",
                        envelope.toString().getBytes(StandardCharsets.UTF_8))
                .path("producerPhase")
                .asText();

        store.apply(fixture.request("fence"), WRITER_TOKEN, null);

        ObjectNode outcome =
                JSON.createObjectNode().put("schemaVersion", 1).put("decision", "committed");
        outcome.set("envelope", envelope);
        outcome.set("manifestRef", manifestRef);
        ObjectNode history =
                JSON.createObjectNode()
                        .put("messageId", "22222222-2222-4222-8222-222222222222")
                        .put("timestamp", "2026-09-28T00:00:00Z")
                        .put("model", "test");
        history.putArray("parts").addObject().put("text", "done");
        outcome.set("history", history);
        JsonNode admission =
                data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome);

        ObjectNode receiptPayload =
                JSON.createObjectNode()
                        .put("executionCallId", "execution-1")
                        .put("historyRevision", sequence + 1);
        receiptPayload.set("toolOutcomeRef", admission);
        receiptPayload.set("resultRef", manifestRef);
        receiptPayload.putArray("resources").add(manifestRef);
        String recordBytes = fixture.event(sequence + 1, "tool.receipt", receiptPayload) + MARKER;
        long receiptSequence = sequence + 1;
        var commit =
                new ManagedSessionStoreModels.CommitTransactionRequest(
                        "workspace-1",
                        "writer-1",
                        1,
                        revision,
                        sequence,
                        "transaction-receipt",
                        "recordToolResult",
                        "execution-1",
                        admission.path("digest").asText(),
                        receiptSequence,
                        receiptSequence,
                        1,
                        digest(recordBytes),
                        commitDigest,
                        digest(recordBytes),
                        1,
                        null,
                        2,
                        Base64.getEncoder()
                                .encodeToString(recordBytes.getBytes(StandardCharsets.UTF_8)),
                        digest(recordBytes),
                        List.of(
                                new ManagedSessionStoreModels.CommitResource(
                                        admission.path("resourceId").asText(),
                                        "managed-tool-outcome",
                                        1,
                                        admission.path("byteLength").asLong(),
                                        admission.path("digest").asText(),
                                        null),
                                new ManagedSessionStoreModels.CommitResource(
                                        manifestRef.path("resourceId").asText(),
                                        "managed-tool-result-manifest",
                                        1,
                                        manifestRef.path("byteLength").asLong(),
                                        manifestRef.path("digest").asText(),
                                        null)));
        var admissions = new ToolPublicationAdmissionStore(jdbc, manager, sessions, data);
        admissions.commitReceipt(key, "pub-1", WRITER_TOKEN, commit);

        fixture.insertPublicSession();
        var results = fixture.publicResults;
        var properties = fixture.projectionProperties;
        var beans = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        beans.addBean("publication", data);
        var provider = beans.getBeanProvider(ToolPublicationDataStore.class);
        var policy = publicationPolicy();
        new ManagedToolResultProjector(
                        results,
                        jdbc,
                        provider,
                        new ToolPublicationArtifactReader(provider),
                        policy,
                        properties)
                .project(results.claim().orElseThrow());
        return new ApiFixture(
                jdbc,
                manager,
                results,
                fixture.publicSessions,
                new ToolPublicationArtifactReader(provider),
                properties,
                policy,
                fixture.publicWorkspaces,
                data);
    }

    // 【補足】intact の公開を作った状態の ApiFixture を返す（publishesImmutableSegment... を
    // keepApiFixture=true で途中まで流用する）。quarantinedApiFixture は投影前に隔離した版。
    // ManagedArtifactApiIntegrationTest などから共有フィクスチャとして呼ばれる。
    static ApiFixture apiFixture() {
        var fixture = new ToolPublicationStoreTest();
        fixture.setup();
        return apiFixture(fixture);
    }

    static ApiFixture quarantinedApiFixture() {
        var fixture = new ToolPublicationStoreTest();
        fixture.setup();
        fixture.quarantineBeforeProjection = true;
        return apiFixture(fixture);
    }

    static ApiFixture apiFixture(javax.sql.DataSource source) {
        var fixture = new ToolPublicationStoreTest();
        fixture.initialize(source);
        return apiFixture(fixture);
    }

    private static ApiFixture apiFixture(ToolPublicationStoreTest fixture) {
        fixture.keepApiFixture = true;
        fixture.publishesImmutableSegmentAndResourceUnderOriginalAuthorization("intact");
        return new ApiFixture(fixture.jdbc, fixture.manager, fixture.publicResults, fixture.publicSessions,
                fixture.apiReader, fixture.projectionProperties, publicationPolicy(), fixture.publicWorkspaces,
                fixture.apiPublications);
    }

    // 【補足】完了した公開が書き込み証拠（is_write_evidence かつ is_accepted_complete）として記録され、セッション退役時の
    // 保持ストア（ToolPublicationRetentionStore）の判定材料になることを検証する。
    @Test
    void acceptedProducerEvidenceFeedsRetirementEligibility() {
        var fixture = apiFixture();
        assertThat(fixture.jdbc().queryForObject(
                                        "SELECT is_write_evidence AND is_accepted_complete FROM"
                                                + " ma_output_capture",
                Boolean.class)).isTrue();
        fixture.jdbc().update(
                        "UPDATE ma_session SET retirement_operation_id = 'delete-1',"
                                + " retirement_generation = 1, retired_at = 1, is_recovery_protected ="
                                + " FALSE WHERE tenant_id = 'tenant-1' AND session_id ="
                                + " 'session-1'");
        fixture.jdbc().update("UPDATE ma_output_capture SET retention_state = 'RETIRING'");
        var retention = new com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore(fixture.jdbc(), fixture.manager());
        assertThat(retention.observe(Duration.ZERO)).singleElement()
                .extracting(com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore.Candidate::blocker).isEqualTo("resource_referenced");
    }

    // 【補足】すでに決着（SUPPRESSED）した投影操作を complete しようとしても、古い request_json（空）を解析せず
    // false を返し、操作・成果物・公開イベントの各テーブルを一切変えないことを検証する。
    @Test
    void settledProjectionDoesNotParseObsoleteSourceJson() {
        var fixture = apiFixture();
        fixture.jdbc()
                .update(
                        "UPDATE ma_operation SET state = 'PENDING', available_at = 0 WHERE"
                            + " operation_kind = 'TOOL_RESULT_PROJECTION'");
        var claim = fixture.results().claim().orElseThrow();
        fixture.jdbc()
                .update(
                        "UPDATE ma_operation SET state = 'SUPPRESSED', claim_until = NULL,"
                            + " request_json = '{}' WHERE operation_kind ="
                            + " 'TOOL_RESULT_PROJECTION'");
        var before =
                fixture.jdbc()
                        .queryForMap(
                                "SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'");
        var artifacts = fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.ARTIFACT.columns() + " FROM ma_artifact");
        var events = fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event");
        var projection =
                new JdbcManagedToolResultStore.Projection(
                        JSON.createObjectNode(),
                        "pub-1",
                        JSON.createObjectNode(),
                        JSON.createObjectNode(),
                        List.of(),
                        fixture.policy().version());
        assertThat(fixture.results().complete(claim, projection, fixture.policy().version()))
                .isFalse();
        assertThat(
                        fixture.jdbc()
                                .queryForMap(
                                        "SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'"))
                .usingRecursiveComparison()
                .isEqualTo(before);
        assertThat(fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.ARTIFACT.columns() + " FROM ma_artifact"))
                .usingRecursiveComparison()
                .isEqualTo(artifacts);
        assertThat(fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event"))
                .usingRecursiveComparison()
                .isEqualTo(events);
    }

    // 【補足】投影の完了時には DB に保存された所有者（テナント）を使い、別テナントを名乗る処理権では
    // "Claimed projection source conflicts" で拒否し、何も変更しないことを検証する。
    @Test
    void projectionUsesPersistedOwnerAndRejectsForeignActiveClaims() {
        var fixture = apiFixture();
        fixture.jdbc()
                .update(
                        "UPDATE ma_operation SET state = 'PENDING', available_at = 0 WHERE"
                            + " operation_kind = 'TOOL_RESULT_PROJECTION'");
        var claim = fixture.results().claim().orElseThrow();
        var source = claim.source();
        var foreign =
                new JdbcManagedToolResultStore.Claim(
                        new JdbcManagedToolResultStore.Source(
                                source.id(),
                                "foreign",
                                source.workspaceId(),
                                source.sessionId(),
                                source.executionCallId(),
                                source.journalRevision(),
                                source.receiptSequence(),
                                source.outcomeRef(),
                                source.resultRef(),
                                source.resources(),
                                source.sourceDigest()),
                        claim.generation());
        var before =
                fixture.jdbc()
                        .queryForMap(
                                "SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'");
        var artifacts = fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.ARTIFACT.columns() + " FROM ma_artifact");
        var events = fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event");
        var projection =
                new JdbcManagedToolResultStore.Projection(
                        JSON.createObjectNode(),
                        "pub-1",
                        JSON.createObjectNode(),
                        JSON.createObjectNode(),
                        List.of(),
                        fixture.policy().version());
        assertThatThrownBy(
                        () ->
                                fixture.results()
                                        .complete(
                                                foreign,
                                                projection,
                                                fixture.policy().version()))
                .hasMessage("Claimed projection source conflicts");
        assertThat(
                        fixture.jdbc()
                                .queryForMap(
                                        "SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'"))
                .usingRecursiveComparison()
                .isEqualTo(before);
        assertThat(fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.ARTIFACT.columns() + " FROM ma_artifact"))
                .usingRecursiveComparison()
                .isEqualTo(artifacts);
        assertThat(fixture.jdbc().queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event"))
                .usingRecursiveComparison()
                .isEqualTo(events);
    }

    // 【補足】セッションが退役（retired）していれば、公開セッションがまだ読める状態でも投影を行わず、
    // SUPPRESSED / session_retired にして成果物・イベントを作らないことを検証する。
    @Test
    void retiredRootRejectsProjectionWhilePublicSessionIsStillReadable() {
        var fixture = apiFixture();
        var artifact = fixture.results().listArtifacts("tenant-1", "session-1", null, null, null, 100)
                .artifacts().getFirst();
        releaseArtifacts(fixture.jdbc(), fixture.manager());
        fixture.jdbc().update("DELETE FROM ma_public_event");
        fixture.jdbc().update(
                        "UPDATE ma_operation SET state = 'PENDING', available_at = 0 WHERE"
                                + " operation_kind = 'TOOL_RESULT_PROJECTION'");
        var claim = fixture.results().claim().orElseThrow();
        fixture.jdbc().update(
                        "UPDATE ma_session SET retirement_operation_id = 'delete-1',"
                                + " retirement_generation = 1, retired_at = 1, is_recovery_protected ="
                                + " FALSE WHERE tenant_id = 'tenant-1' AND session_id ="
                                + " 'session-1'");
        var projection = new JdbcManagedToolResultStore.Projection(JSON.createObjectNode(), "pub-1",
                artifact.binding(), artifact.manifestRef(), List.of(artifact), fixture.policy().version());
        assertThat(fixture.results().complete(claim, projection, fixture.policy().version())).isFalse();
        assertThat(fixture.jdbc().queryForMap(
                                        "SELECT state, claim_until, failure_code FROM ma_operation"
                                            + " WHERE operation_kind = 'TOOL_RESULT_PROJECTION'"))
                .containsEntry("state", "SUPPRESSED").containsEntry("claim_until", null)
                .containsEntry("failure_code", "session_retired");
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_artifact", Long.class)).isZero();
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isZero();
        assertThat(fixture.sessions().requireSession("tenant-1", "session-1").status()).isNotEqualTo("DELETED");
    }

    // 【補足】プレビュー用に検証が必要な断片が 1MiB を超える場合、自動プレビューを省略して成果物だけを公開する
    // ことを検証する（投影のコストを抑えるため）。
    @Test
    void skipsAutomaticPreviewWhenItsSegmentVerificationExceedsOneMiB() throws Exception {
        var fixture = largeApiFixture(2 * 1024 * 1024 + 2);
        var row = fixture.jdbc().queryForMap(
                                "SELECT state, result_json FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'");
        assertThat(row.get("state")).isEqualTo("READY");
        var descriptor = JSON.readTree((String) row.get("result_json"));
        assertThat(descriptor.has("preview")).isFalse();
        assertThat(descriptor.path("artifacts")).hasSize(2);
    }

    // 【補足】投影時に各成果物の検証付き読み取り（openReferencedStream）が 1 回ずつ（計 2 回）だけで、プレビュー読み取り
    // のために重複して検証しないことを検証する。Mockito の spy で呼び出し回数を数えている。
    @Test
    void verifiesEachArtifactOnceIncludingItsPreviewRead() {
        var fixture = apiFixture();
        var data = org.mockito.Mockito.spy(fixture.publications());
        var beans = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        beans.addBean("publication", data);
        var provider = beans.getBeanProvider(ToolPublicationDataStore.class);
        releaseArtifacts(fixture.jdbc(), fixture.manager());
        fixture.jdbc().update(
                        "UPDATE ma_operation SET state='PENDING', available_at=0 WHERE"
                                + " operation_kind = 'TOOL_RESULT_PROJECTION'");
        new ManagedToolResultProjector(fixture.results(), fixture.jdbc(), provider,
                new ToolPublicationArtifactReader(provider), fixture.policy(), fixture.properties())
                .project(fixture.results().claim().orElseThrow());
        assertThat(fixture.jdbc().queryForObject(
                                        "SELECT state FROM ma_operation WHERE operation_kind ="
                                                + " 'TOOL_RESULT_PROJECTION'", String.class))
                .isEqualTo("READY");
        assertThat(org.mockito.Mockito.mockingDetails(data).getInvocations().stream()
                .filter(call -> call.getMethod().getName().equals("openReferencedStream")).count()).isEqualTo(2);
    }

    // 【補足】DB の時刻が ±8 時間ずれていても（タイムゾーン設定の誤り等を想定）、成果物の作成時刻は公開用の基準時刻
    // （アプリの現在時刻）で記録され、公開イベントの時刻と矛盾しないことを検証する。
    @ParameterizedTest
    @ValueSource(longs = {-28_800_000, 28_800_000})
    void artifactCreationTimeUsesPublicEpochDespiteJdbcWallClockOffset(long offset) throws Exception {
        var fixture = apiFixture();
        releaseArtifacts(fixture.jdbc(), fixture.manager());
        fixture.jdbc().update("DELETE FROM ma_public_event");
        fixture.jdbc().update(
                        "UPDATE ma_operation SET state='PENDING', available_at=0 WHERE"
                                + " operation_kind = 'TOOL_RESULT_PROJECTION'");
        JdbcTemplate projectionJdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(fixture.jdbc().getDataSource()) {
            @Override
            public <T> T queryForObject(String sql, Class<T> type) {
                if (("SELECT " + ManagedSchemaTime.SQL_NOW).equals(sql) && type == java.sql.Timestamp.class) {
                    return type.cast(new java.sql.Timestamp(System.currentTimeMillis() + offset));
                }
                return super.queryForObject(sql, type);
            }
        };
        long before = System.currentTimeMillis();
        new ManagedToolResultProjector(fixture.results(), projectionJdbc,
                publicationProvider(fixture.publications()), fixture.reader(), fixture.policy(), fixture.properties())
                .project(fixture.results().claim().orElseThrow());
        long after = System.currentTimeMillis();
        var row = fixture.jdbc().queryForMap(
                                "SELECT state, result_json FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'");
        assertThat(row.get("state")).isEqualTo("READY");
        var descriptor = JSON.readTree((String) row.get("result_json"));
        long eventCreatedAt = fixture.jdbc().queryForObject("SELECT MAX(gmt_create) FROM ma_public_event", Long.class);
        assertThat(descriptor.path("artifacts")).hasSize(2);
        for (JsonNode artifact : descriptor.path("artifacts")) {
            long createdAt = artifact.path("created_at").asLong();
            assertThat(createdAt).isBetween(before, after);
            assertThat(eventCreatedAt).isBetween(createdAt, after);
        }
    }

    // 【補足】投影のコミット直前に公開が隔離されたら RETRYABLE（tool_result_source_unavailable）にして何も公開せず、
    // 再試行時には成果物もプレビューも含まないメタデータだけを公開することを検証する。
    // policy.version() の 2 回目の呼び出しを隔離のタイミングとして利用している。
    @Test
    void quarantineDuringCommitRetriesThenPublishesOnlyMetadata() throws Exception {
        var fixture = apiFixture();
        releaseArtifacts(fixture.jdbc(), fixture.manager());
        fixture.jdbc().update("DELETE FROM ma_public_event");
        fixture.jdbc().update(
                        "UPDATE ma_operation SET state='PENDING', available_at=0 WHERE"
                                + " operation_kind = 'TOOL_RESULT_PROJECTION'");
        var policy = org.mockito.Mockito.spy(fixture.policy());
        var calls = new java.util.concurrent.atomic.AtomicInteger();
        org.mockito.Mockito.doAnswer(call -> {
            if (calls.incrementAndGet() == 2) {
                fixture.jdbc().update("UPDATE ma_output_capture SET is_quarantined=TRUE");
            }
            return fixture.policy().version();
        }).when(policy).version();
        var beans = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        beans.addBean("publication", fixture.publications());
        var provider = beans.getBeanProvider(ToolPublicationDataStore.class);
        new ManagedToolResultProjector(fixture.results(), fixture.jdbc(), provider, fixture.reader(), policy,
                fixture.properties()).project(fixture.results().claim().orElseThrow());
        assertThat(fixture.jdbc().queryForMap(
                                        "SELECT state, failure_code FROM ma_operation WHERE"
                                                + " operation_kind = 'TOOL_RESULT_PROJECTION'"))
                .containsEntry("state", "RETRYABLE").containsEntry("failure_code", "tool_result_source_unavailable");
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_artifact", Long.class)).isZero();
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isZero();
        fixture.jdbc().update(
                        "UPDATE ma_operation SET available_at=0 WHERE operation_kind ="
                                + " 'TOOL_RESULT_PROJECTION'");
        new ManagedToolResultProjector(fixture.results(), fixture.jdbc(), provider, fixture.reader(), fixture.policy(),
                fixture.properties()).project(fixture.results().claim().orElseThrow());
        var row = fixture.jdbc().queryForMap(
                                "SELECT state, result_json FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'");
        assertThat(row.get("state")).isEqualTo("READY");
        var descriptor = JSON.readTree((String) row.get("result_json"));
        assertThat(descriptor.path("artifacts")).isEmpty();
        assertThat(descriptor.has("preview")).isFalse();
    }

    // 【補足】投影中に公開ポリシーのバージョンが変わったら、公開せずに RETRYABLE（publication_policy_changed）にする
    // ことを検証する。古いポリシーで判断した結果を公開しないため。
    @Test
    void policyChangeDuringCommitRetriesWithoutPublishing() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        var policy = org.mockito.Mockito.spy(publicationPolicy());
        org.mockito.Mockito.doReturn("policy-before", "policy-after").when(policy).version();
        var provider = publicationProvider(null);
        new ManagedToolResultProjector(publicResults, jdbc, provider, new ToolPublicationArtifactReader(provider), policy,
                projectionProperties).project(publicResults.claim().orElseThrow());
        assertThat(jdbc.queryForMap(
                                "SELECT state, failure_code FROM ma_operation WHERE operation_kind"
                                        + " = 'TOOL_RESULT_PROJECTION'"))
                .containsEntry("state", "RETRYABLE").containsEntry("failure_code", "publication_policy_changed");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_artifact", Long.class)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isZero();
    }

    // 【補足】公開（キャプチャ行）が存在しない受領記録は、対応していない生成側として UNSUPPORTED にすることを検証する。
    @Test
    void missingPublicationIsAnUnsupportedProducer() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        jdbc.update("DELETE FROM ma_output_capture");
        var provider = publicationProvider(null);
        new ManagedToolResultProjector(publicResults, jdbc, provider, new ToolPublicationArtifactReader(provider),
                publicationPolicy(), projectionProperties).project(publicResults.claim().orElseThrow());
        assertThat(jdbc.queryForMap(
                                "SELECT state, failure_code FROM ma_operation WHERE operation_kind"
                                        + " = 'TOOL_RESULT_PROJECTION'"))
                .containsEntry("state", "UNSUPPORTED").containsEntry("failure_code", "unsupported_receipt_producer");
    }

    // 【補足】6KiB の出力は途中で切り詰めず、全体をプレビュー（truncated=false）として公開することを検証する。
    @Test
    void publishesASixKiBPreviewWithoutPrematureTruncation() throws Exception {
        var fixture = largeApiFixture(6144);
        var result =
                JSON.readTree(
                        fixture.jdbc()
                                .queryForObject(
                                        "SELECT result_json FROM ma_operation WHERE operation_kind"
                                                + " = 'TOOL_RESULT_PROJECTION'",
                                        String.class));
        assertThat(result.path("preview").path("text").asText()).isEqualTo("A".repeat(6144));
        assertThat(result.path("preview").path("source_end").asInt()).isEqualTo(6144);
        assertThat(result.path("preview").path("truncated").asBoolean()).isFalse();
    }

    // 【補足】未開始（not_started）で閉じたツールの受領記録が、キャプチャ情報なし・成果物なしで投影されることを検証する。
    // その後に遅れて届いたツール更新イベントがあっても、メッセージ一覧上の結果は投影済みのものが保たれる。
    @Test
    void projectsOrdinaryNotStartedReceipt() {
        ordinaryNotStartedReceipt();
        assertThat(jdbc.queryForObject("SELECT producer_phase FROM ma_output_capture", String.class)).isEqualTo("OPEN");
        assertThat(jdbc.queryForObject("SELECT receipt_sequence FROM ma_output_capture", Long.class)).isNull();
        assertThat(jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", Long.class)).isEqualTo(1);
        JsonNode result = projectPublicReceipt(null);
        assertThat(result.path("execution_status").asText()).isEqualTo("not_started");
        assertThat(result.path("capture_status").isNull()).isTrue();
        assertThat(result.path("capture_scope").isNull()).isTrue();
        assertThat(result.path("upstream_truncated").isNull()).isTrue();
        assertThat(result.path("artifacts").isArray()).isTrue();
        assertThat(result.path("artifacts")).isEmpty();
        publicSessions.appendPublicEventIfAbsent("tenant-1", "session-1", "turn_public_1", "item.tool_call.updated",
                Map.of("toolCallId", "model-1", "status", "in_progress"), false, "late-tool-update");
        new TransactionTemplate(manager).executeWithoutResult(status -> publicSessions.materializeNextBatch("tenant-1", "session-1", 100));
        assertThat(publicSessions.findMessagePage("tenant-1", "session-1", null, 100, false).items()).singleElement()
                .satisfies(item -> {
                    assertThat(item.status()).isEqualTo("failed");
                    assertThat(JSON.valueToTree(item.attributes()).path("result")).isEqualTo(result);
                });
    }

    // 【補足】投影前にセッションが削除中（DELETING）なら、公開データの読み取りもポリシー判定もせずに SUPPRESSED に
    // することを検証する（モックとのやり取りが無いことを verifyNoInteractions で確認）。
    @Test
    void deletionBeforeProjectionSkipsPublicationReads() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        jdbc.update("UPDATE ma_session SET status = 'DELETING'");
        var provider = publicationProvider(null);
        var reader = org.mockito.Mockito.mock(ToolPublicationArtifactReader.class);
        var policy = org.mockito.Mockito.mock(ManagedArtifactPolicy.class);
        new ManagedToolResultProjector(publicResults, jdbc, provider, reader, policy,
                projectionProperties).project(publicResults.claim().orElseThrow());
        org.mockito.Mockito.verifyNoInteractions(reader, policy);
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class)).isEqualTo("SUPPRESSED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isZero();
    }

    // 【補足】投影の読み取り後、コミット前にセッションが削除中になったら、公開イベントをコミットせず SUPPRESSED にする
    // ことを検証する。ポリシーの publishOriginal 呼び出し中に状態を変えてタイミングを作っている。
    @Test
    void deletionAfterProjectionReadSuppressesPublicCommit() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        var original = publicationPolicy();
        var policy = new ManagedArtifactPolicy() {
            public String version() { return original.version(); }
            public boolean publishOriginal(String tenant, String workspace, String session) {
                jdbc.update("UPDATE ma_session SET status = 'DELETING'");
                return true;
            }
            public boolean publishPreview(String tenant, String workspace, String session) { return false; }
            public boolean readOriginal(String tenant, String actor, String workspace, String session) { return true; }
        };
        var provider = publicationProvider(null);
        new ManagedToolResultProjector(publicResults, jdbc, provider, new ToolPublicationArtifactReader(provider), policy,
                projectionProperties).project(publicResults.claim().orElseThrow());
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class)).isEqualTo("SUPPRESSED");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isZero();
    }

    // 【補足】受領記録をジャーナルに追加したトランザクションがロールバックされたら、同時に作られた投影操作も
    // 消えることを検証する（同一トランザクションで作られるため）。
    @Test
    void journalRollbackAlsoRollsBackPendingProjectionSource() {
        reserve();
        var ref = ref("rollback-outcome", "managed-tool-outcome", JSON.createObjectNode());
        ObjectNode receipt = JSON.createObjectNode().put("executionCallId", "execution-1").putNull("resultRef");
        receipt.set("toolOutcomeRef", ref);
        receipt.putArray("resources");
        new TransactionTemplate(manager).executeWithoutResult(status -> {
            append("recordToolResult", event(journal.sequence + 1, "tool.receipt", receipt) + MARKER, 1,
                    List.of(resource(ref, JSON.createObjectNode())), null);
            assertThat(jdbc.queryForObject(
                                                    "SELECT COUNT(*) FROM ma_operation WHERE"
                                                            + " operation_kind ="
                                                            + " 'TOOL_RESULT_PROJECTION'", Long.class)).isEqualTo(1);
            status.setRollbackOnly();
        });
        assertThat(jdbc.queryForObject(
                                "SELECT COUNT(*) FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", Long.class)).isZero();
    }

    // 【補足】投影の処理権が切れていたら公開せず、RETRYABLE（projection_claim_lapsed）にして available_at を未来に
    // ずらす（バックオフ）ことを検証する。
    @Test
    void lapsedCurrentClaimBacksOffWithoutPublishing() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        var provider = publicationProvider(null);
        var claim = publicResults.claim().orElseThrow();
        jdbc.update("UPDATE ma_operation SET claim_until = 1000");
        new ManagedToolResultProjector(
                        publicResults,
                        jdbc,
                        provider,
                        new ToolPublicationArtifactReader(provider),
                        publicationPolicy(),
                        projectionProperties)
                .project(claim);
        var row =
                jdbc.queryForMap(
                        "SELECT state, failure_code, available_at FROM"
                            + " ma_operation");
        assertThat(row.get("state")).isEqualTo("RETRYABLE");
        assertThat(row.get("failure_code")).isEqualTo("projection_claim_lapsed");
        assertThat(((Number) row.get("available_at")).longValue())
                .isGreaterThan(System.currentTimeMillis());
        assertThat(publicResults.claim()).isEmpty();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class))
                .isZero();
    }

    // 【補足】公開ターンとの対応が見つからない場合は、未対応の生成側とは別の失敗コード public_turn_mapping_missing に
    // なることを検証する（原因を区別できるようにするため）。
    @Test
    void missingPublicTurnIsDistinctFromAnUnsupportedProducer() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        jdbc.update("DELETE FROM ma_turn");
        var provider = publicationProvider(null);
        new ManagedToolResultProjector(
                        publicResults,
                        jdbc,
                        provider,
                        new ToolPublicationArtifactReader(provider),
                        publicationPolicy(),
                        projectionProperties)
                .project(publicResults.claim().orElseThrow());
        assertThat(
                        jdbc.queryForObject(
                                "SELECT failure_code FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class))
                .isEqualTo("public_turn_mapping_missing");
    }

    // 【補足】定期実行（tick）は成果物機能が有効なときだけ投影を行うことを検証する。無効時は PENDING のまま処理権も
    // 取らず、有効にすると READY になり公開イベントが 1 件作られる。
    @Test
    void tickPublishesOneReceiptOnlyWhenEnabled() {
        ordinaryNotStartedReceipt();
        insertPublicSession();
        var provider = publicationProvider(null);
        var projector = new ManagedToolResultProjector(publicResults, jdbc, provider,
                new ToolPublicationArtifactReader(provider), publicationPolicy(), projectionProperties);
        projectionProperties.getArtifacts().setEnabled(false);
        projector.tick();
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class)).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject(
                                "SELECT claim_generation FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", Long.class)).isZero();
        projectionProperties.getArtifacts().setEnabled(true);
        projector.tick();
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class)).isEqualTo("READY");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isEqualTo(1);
    }

    // 【補足】以下はテスト用ヘルパー:
    // - ordinaryNotStartedReceipt: 予約 → キャンセル要求 → close_not_started → not_started の受領記録をジャーナルに追加
    // - projectPublicReceipt: 投影を実行して結果を返す。途中でクラッシュした処理権（crashedClaim）と引き継いだ処理権
    //   （replacement）を作り、古い処理権では公開されず新しい処理権だけが 1 回公開することも併せて確認する
    // - insertPublicSession: セッションを公開セッション化し、公開ターンとイベントストリームを用意する
    private void ordinaryNotStartedReceipt() {
        reserve();
        var execution = executions.findByExecutionCallId("execution-1");
        executions.requestCancel(execution.getExecutionCallId(), execution.getVersion());
        store.apply(request("close_not_started"), WRITER_TOKEN, null);
        ObjectNode envelope = JSON.createObjectNode().put("executionStatus", "not_started").putNull("capture");
        envelope.putArray("responseParts");
        ObjectNode outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "blocked").putNull("manifestRef");
        outcome.set("envelope", envelope);
        JsonNode ref = ref("unstarted-outcome", "managed-tool-outcome", outcome);
        ObjectNode receipt = JSON.createObjectNode().put("executionCallId", "execution-1")
                .put("historyRevision", journal.sequence + 1).putNull("resultRef");
        receipt.set("toolOutcomeRef", ref);
        receipt.putArray("resources");
        append("recordToolResult", event(journal.sequence + 1, "tool.receipt", receipt) + MARKER, 1,
                List.of(resource(ref, outcome)), null);
    }

    private JsonNode projectPublicReceipt(ToolPublicationDataStore data) {
        insertPublicSession();
        var provider = publicationProvider(data);
        var projector = new ManagedToolResultProjector(publicResults, jdbc, provider, new ToolPublicationArtifactReader(provider),
                publicationPolicy(), projectionProperties);
        var crashedClaim = publicResults.claim().orElseThrow();
        jdbc.update("UPDATE ma_operation SET claim_until = 1000 WHERE operation_id = ?", crashedClaim.source().id());
        var replacement = publicResults.claim().orElseThrow();
        projector.project(crashedClaim);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class))
                .isEqualTo("LEASED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT claim_generation FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'",
                                Long.class))
                .isEqualTo(replacement.generation());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class))
                .isZero();
        projector.project(replacement);
        projector.project(crashedClaim);
        assertThat(jdbc.queryForObject(
                                "SELECT state FROM ma_operation WHERE operation_kind ="
                                        + " 'TOOL_RESULT_PROJECTION'", String.class)).isEqualTo("READY");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event", Long.class)).isEqualTo(1);
        var result = JSON.valueToTree(jdbc.queryForObject("SELECT data_json FROM ma_public_event", String.class));
        JsonNode event = ToolPublicationContract.readJson(result.asText().getBytes(StandardCharsets.UTF_8));
        JsonNode descriptor = event.path("result");
        assertThat(descriptor.path("turn_id").asText()).isEqualTo("turn_public_1");
        assertThat(event.path("toolCallId").asText()).isEqualTo("model-1");
        assertThat(publicResults.findResult("tenant-1", "session-1", descriptor.path("item_id").asText()))
                .contains(descriptor);
        assertThat(publicResults.findResult("tenant-1", "other-session", descriptor.path("item_id").asText())).isEmpty();
        new TransactionTemplate(manager).executeWithoutResult(status -> publicSessions.materializeNextBatch("tenant-1", "session-1", 100));
        assertThat(publicSessions.findMessagePage("tenant-1", "session-1", null, 100, false).items()).singleElement()
                .satisfies(item -> assertThat(JSON.valueToTree(item.attributes()).path("result")).isEqualTo(descriptor));
        assertThat(publicSessions.findControlEvents("tenant-1", "session-1", 1)).isEmpty();
        assertThat(jdbc.queryForObject("SELECT status FROM ma_turn", String.class)).isEqualTo("COMPLETED");
        return descriptor;
    }

    private void insertPublicSession() {
        jdbc.update(
                "UPDATE ma_session SET session_kind = 'PUBLIC', agent_id = 'qwen-code', status ="
                    + " 'CLOSED', workspace_id = ?, workspace_generation = 1, workspace_storage_id"
                    + " = ?, cwd_relative = ?, context_config_ref = ?, context_revision = 1,"
                    + " workspace_config_ref = ?, workspace_policy_ref = ? WHERE tenant_id = ? AND"
                    + " session_id = ?",
                "workspace-1", "storage-1", ".", "sha256:" + digest("config\u0000policy"), "config", "policy", "tenant-1", "session-1");
        jdbc.update(
                "INSERT INTO ma_turn (tenant_id, session_id, turn_id, prompt_id, input_json, payload_digest, status, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, '[]', 'sha256:a', 'COMPLETED', 1, 1)",
                "tenant-1", "session-1", "turn_public_1", "turn-1");
        jdbc.update(
                "INSERT IGNORE INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, covered_sequence, gmt_modified) VALUES (?, ?, 'SESSION', ?, 0, 1)", "tenant-1", "session-1", "");
    }

    // 【補足】投影済みの成果物（ma_artifact と参照 ma_resource_ref）を削除し、投影を再実行できる状態に戻す。
    // 他テストクラスからも呼ばれる共有ヘルパー。
    static void releaseArtifacts(JdbcTemplate jdbc, DataSourceTransactionManager manager) {
        new TransactionTemplate(manager).executeWithoutResult(status -> {
            var rows = jdbc.query("SELECT scope_ref, artifact_id FROM ma_artifact",
                    (row, index) -> new String[] {row.getString(1), row.getString(2)});
            for (var row : rows) {
                List<String> scope = ManagedIdentityRef.decode(row[0].getBytes(StandardCharsets.US_ASCII));
                jdbc.update(
                                        "DELETE FROM ma_resource_ref WHERE"
                                                + " owner_kind = 'ARTIFACT' AND owner_ref = ?",
                        ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES,
                                scope.get(0), scope.get(1), row[1]));
                jdbc.update(
                                        "DELETE FROM ma_artifact WHERE scope_ref = ? AND"
                                                + " artifact_id = ?", row[0], row[1]);
            }
        });
    }

    private void deleteCapturedSlot(String slot) {
        new TransactionTemplate(manager).executeWithoutResult(status -> {
            jdbc.update(
                                    "DELETE FROM ma_resource_ref WHERE EXISTS (SELECT 1 FROM ma_resource r"
                                            + " WHERE r.slot_key = ? AND r.tenant_id = ma_resource_ref.tenant_id"
                                            + " AND r.session_id = ma_resource_ref.session_id"
                                            + " AND r.resource_id = ma_resource_ref.resource_id)", slot);
            jdbc.update("DELETE FROM ma_resource WHERE slot_key = ?", slot);
        });
    }

    private static org.springframework.beans.factory.ObjectProvider<ToolPublicationDataStore> publicationProvider(ToolPublicationDataStore data) {
        var beans = new org.springframework.beans.factory.support.StaticListableBeanFactory();
        if (data != null) {
            beans.addBean("publication", data);
        }
        return beans.getBeanProvider(ToolPublicationDataStore.class);
    }

    // 【補足】テスト用の公開ポリシー。publishOriginal はトランザクション外で呼ばれることも検証する
    // （外部判定をトランザクション内で行うとロック保持が長引くため【推測】）。
    private static ManagedArtifactPolicy publicationPolicy() {
        return new ManagedArtifactPolicy() {
            public String version() { return "test-v1"; }
            public boolean publishOriginal(String tenant, String workspace, String session) {
                assertThat(org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
                return true;
            }
            public boolean publishPreview(String tenant, String workspace, String session) { return true; }
            public boolean readOriginal(String tenant, String actor, String workspace, String session) { return true; }
        };
    }

    private void append(String operation, String records, int events,
            List<ManagedSessionStoreModels.CommitResource> resources, String checkpointId) {
        journal.append(operation, records, events, resources, checkpointId);
    }
}
