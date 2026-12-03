package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.COMMIT_MARKER;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.WRITER_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.digest;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: 「ツール実行結果の受領記録（receipt）のコミット」と「同じテナントの
// ワークスペースセッションのライフサイクル完了（CLOSE）」が MySQL 上で同時に走ってもデッドロックしないことを
// 確かめる結合テスト。
// - 両者はどちらもテナント単位のガード行（ma_tenant_guard）やセッション行をロックするため、ロックを取る
//   順序が食い違うとデッドロックになる。ここでは独自の DataSource（ScheduledDataSource）で SQL の実行を
//   横取りし、「ライフサイクル側がロックを取った直後で一時停止 → その間に受領記録側を走らせる」という
//   危険なタイミングを意図的に作り出す。
// - H2 ではロックの挙動が MySQL（InnoDB）と違うため、本物の MySQL が必要（-Dmysql.url 等）。
// - 関連: persistence の ToolPublicationAdmissionStore.commitReceipt()、JdbcWorkspaceLifecycleStore、
//   ToolPublicationLockOrderMySqlIT（ロック順序の別観点のテスト）。
class ToolPublicationLifecycleMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】replay=false: 受領記録の初回コミットがライフサイクル完了と競合するケース。
    // replay=true: 事前に一度コミット済みで、同じ要求の再送（リプレイ。冪等に同じ結果を返すべき）が競合するケース。
    // 全体の流れ:
    //   1. テスト専用 DB を作り Flyway で本番スキーマを適用、PublicationJournalFixture で公開の前提データを用意。
    //   2. ツール実行結果（失敗扱いのエンベロープ）を finish し、受領記録のコミット要求を組み立てる。
    //   3. 同じテナントに別ワークスペース "neighbor" のセッションを作り、CLOSE 操作を開始・クレームする。
    //   4. 2 スレッドで「CLOSE の完了」と「受領記録のコミット」を、上記の危険なタイミングで同時実行する。
    //   5. 両方が 10 秒以内に成功し、セッションが CLOSED・受領記録が 1 件だけ・再送も同じ結果であることを確認。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void receiptAndReplayDoNotDeadlockWithSameTenantLifecycleCompletion(boolean replay) throws Exception {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        var admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        String schema = "publication_lifecycle_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        // 【補足】以降で失敗しても finally で必ず専用 DB を DROP する。
        try {
            var source = new ScheduledDataSource(new DriverManagerDataSource(
                    url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password));
            Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
            var journal = PublicationJournalFixture.create(source);
            journal.reserve();
            var jdbc = journal.jdbc;
            var transaction = new TransactionTemplate(new DataSourceTransactionManager(source));
            // 【補足】オブジェクトストア（OSS など）のテスト用スタブ。このテストの成果物はすべて DB 内に
            // インラインで保存される想定なので、putIfAbsent/open が呼ばれたら AssertionError で即失敗させる
            // （想定外の経路に入ったことを検出するため）。
            ToolPublicationObjectStore objects = new ToolPublicationObjectStore() {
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
                    throw new AssertionError("Inline fixture expected");
                }
                @Override
                public InputStream open(String key) {
                    throw new AssertionError("Inline fixture expected");
                }
                @Override
                public void validateConfiguration() {}
            };
            var data = new ToolPublicationDataStore(jdbc, journal.manager, journal.store, journal.sessions,
                    objects, Duration.ofMinutes(2), Duration.ofSeconds(30),
                    new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
            // 【補足】ここから、シェルの出力取得に失敗した（executionStatus=error、capture unavailable）ツール実行の
            // 結果エンベロープを作って finish し、prepareAdmission で受領記録のルート（toolOutcomeRef）を得る。
            // その後、ジャーナルへの "tool.receipt" イベントのコミット要求（CommitTransactionRequest）を組み立てる。
            var key = journal.binding.get("sessionKey");
            var envelope = JSON.createObjectNode().put("executionStatus", "error");
            envelope.putArray("responseParts");
            envelope.set("capture", JSON.createObjectNode().put("captureStatus", "unavailable")
                    .put("captureReason", "storage_failed").put("previewTruncated", false)
                    .put("deliveryStatus", "pending").putNull("manifest"));
            verified(data).finish(key, "pub-1", PUBLICATION_TOKEN, "finish", envelope.toString().getBytes(StandardCharsets.UTF_8));
            var outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "blocked").putNull("manifestRef");
            outcome.set("envelope", envelope);
            var history = JSON.createObjectNode().put("messageId", "11111111-1111-4111-8111-111111111111")
                    .put("timestamp", "2026-10-06T00:00:00Z").put("model", "test");
            history.putArray("parts").addObject().put("text", "Shell capture unavailable");
            outcome.set("history", history);
            var root = data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome);
            long sequence = journal.sequence + 1;
            var payload = JSON.createObjectNode().put("executionCallId", "execution-1")
                    .put("historyRevision", sequence).putNull("resultRef");
            payload.set("toolOutcomeRef", root);
            payload.putArray("resources");
            String records = journal.event(sequence, "tool.receipt", payload) + COMMIT_MARKER;
            var request = new CommitTransactionRequest("workspace-1", "writer-1", 1, journal.revision,
                    journal.sequence, "receipt", "recordToolResult", "execution-1", root.path("digest").asText(),
                    sequence, sequence, 1, digest(records), journal.commitDigest, digest(records), 1, null, 2,
                    Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)), digest(records),
                    List.of(new CommitResource(root.path("resourceId").asText(), "managed-tool-outcome", 1,
                            root.path("byteLength").asLong(), root.path("digest").asText(), null)));
            var admission = new ToolPublicationAdmissionStore(jdbc, journal.manager, journal.sessions, data);
            // 【補足】リプレイのケースでは、競合させる前に一度コミットしておく。
            if (replay) {
                admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request);
            }

            var properties = new ManagedAgentProperties();
            properties.getHarness().setWorkspaceFilesEnabled(true);

            // 【補足】JdbcWorkspaceLifecycleStore は RuntimeBindingRepository を ObjectProvider 経由で受け取るため、
            // 最小の Bean ファクトリーにフィクスチャのバインディングを登録して渡している。
            // その後、同一テナント（tenant-1）の別ワークスペース "neighbor" と、その OPERATOR 権限、セッションを作る。
            var beans = new DefaultListableBeanFactory();
            beans.registerSingleton("bindings", journal.bindings);
            var lifecycle = new JdbcWorkspaceLifecycleStore(jdbc, JSON, beans.getBeanProvider(RuntimeBindingRepository.class));
            var agents = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), ignored -> {},
                    new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), null, lifecycle);
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                    + " storage_id, display_name, config_ref, policy_ref, state)"
                    + " VALUES ('tenant-1', 'neighbor', 1, 'storage', 'Neighbor', ?, ?, 'ACTIVE')",
                    WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES ('tenant-1', 'neighbor', ?, 'OPERATOR')", "owner".getBytes(StandardCharsets.UTF_8));
            String session = transaction.execute(ignored -> agents.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId("tenant-1")
                    .actorId("owner")
                    .idempotencyKey("create")
                    .requestDigest("digest")
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection("neighbor", "."))
                    .build()).sessionId());
            // Keep the v1 lifecycle witness on external-files: files moved to protocol 2,
            // which requires a WorkspaceProfileLifecycleVerifier this hand-built store
            // cannot inject (setProfiles is package-private to the persistence package).
            // v1 のライフサイクル検証には external-files を使う。files はプロトコル 2 に移行し、
            // WorkspaceProfileLifecycleVerifier が必要である。setProfiles は persistence パッケージ内限定
            // のため、手動で作るこのストアには注入できない。
            jdbc.update("UPDATE ma_session SET tool_profile = ? WHERE tenant_id = ? AND session_id = ?",
                    WorkspaceToolProfiles.EXTERNAL_FILES, "tenant-1", session);
            // 【補足】セッションの CLOSE 操作を開始し、ワーカー "worker" としてクレーム（処理権を取得）する。
            // recoverEffects の結果 neverInitialized=true は「ランタイムが一度も起動していない」ことを示す。
            String operationId = transaction.execute(ignored -> agents.beginWorkspaceLifecycle("tenant-1", session,
                    OperationKind.CLOSE, "owner", "a".repeat(64), "close", "digest", true, 1).operation().operationId());
            var operation = transaction.execute(ignored -> agents.claimOperation("tenant-1", session, operationId,
                    "worker", Duration.ofMinutes(5)).orElseThrow());
            assertThat(transaction.execute(ignored -> lifecycle.recoverEffects(operation)).path("neverInitialized").asBoolean()).isTrue();
            // 【補足】ここから SQL の横取りを有効にし、2 スレッドで競合させる。手順:
            //   1. "lifecycle" スレッドが CLOSE 完了を実行 → runtime_placement のガード行を SELECT した直後で一時停止。
            //   2. それを確認（lifecyclePlacement）してから "receipt" スレッドで受領記録をコミット。
            //   3. receipt がセッションルートの SELECT に到達（receiptPlacement）したら lifecycle を再開させる。
            //   4. 両方が 10 秒以内に終われば、デッドロックやロック待ちタイムアウトは起きていない。
            // スレッド名（setName）は ScheduledDataSource がどちらの処理かを判別するために使う。
            source.enabled = true;
            try (var workers = Executors.newFixedThreadPool(2)) {
                var completion = workers.submit(() -> {
                    Thread.currentThread().setName("lifecycle");
                    return transaction.execute(ignored -> agents.completeOperation("tenant-1", session, operationId,
                            "worker", operation.claimGeneration(), true));
                });
                try {
                    assertThat(source.lifecyclePlacement.await(10, TimeUnit.SECONDS)).isTrue();
                    var receipt = workers.submit(() -> {
                        Thread.currentThread().setName("receipt");
                        return admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request);
                    });
                    assertThat(source.receiptPlacement.await(10, TimeUnit.SECONDS)).isTrue();
                    source.releaseLifecycle.countDown();
                    assertThat(completion.get(10, TimeUnit.SECONDS)).isTrue();
                    assertThat(receipt.get(10, TimeUnit.SECONDS).path("historyRevision").asLong()).isEqualTo(sequence);
                } finally {
                    // 【補足】途中で失敗しても lifecycle スレッドを解放し、スレッドプールの終了待ちで固まらないようにする。
                    source.releaseLifecycle.countDown();
                }
            }
            source.enabled = false;
            // 【補足】結果確認: セッションは CLOSED、操作の配信状態は CONFIRMED、受領記録のジャーナル行はちょうど 1 件
            // （リプレイでも二重に書かれない）、さらにもう一度送っても同じ historyRevision が返る（冪等）。
            assertThat(agents.requireSession("tenant-1", session).status()).isEqualTo("CLOSED");
            assertThat(agents.findOperation("tenant-1", session, operationId).orElseThrow().deliveryState()).isEqualTo("CONFIRMED");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                    + " WHERE tenant_id = 'tenant-1' AND session_id = 'session-1' AND operation = 'recordToolResult'", Integer.class)).isOne();
            assertThat(admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request).path("historyRevision").asLong()).isEqualTo(sequence);
        } finally {
            admin.execute("DROP DATABASE " + schema);
        }
    }

    // 【補足】テスト用の DataSource ラッパー。返す Connection と PreparedStatement を JDK の動的プロキシ
    // （java.lang.reflect.Proxy）で包み、特定の SQL が特定のスレッドで実行された瞬間を検知・一時停止する。
    // - lifecyclePlacement: lifecycle スレッドがガード行を取った合図
    // - receiptPlacement:   receipt スレッドがセッションルートの SELECT に到達した合図
    // - releaseLifecycle:   lifecycle スレッドの一時停止を解除する合図
    // - paused:             一時停止を 1 回だけにするためのフラグ（compareAndSet で原子的に切り替え）
    // - enabled:            横取りの有効/無効。準備段階の SQL には影響させない（volatile で別スレッドから見える）
    private static final class ScheduledDataSource extends DelegatingDataSource {
        private final CountDownLatch lifecyclePlacement = new CountDownLatch(1);
        private final CountDownLatch receiptPlacement = new CountDownLatch(1);
        private final CountDownLatch releaseLifecycle = new CountDownLatch(1);
        private final AtomicBoolean paused = new AtomicBoolean();
        private volatile boolean enabled;

        private ScheduledDataSource(DataSource source) {
            super(source);
        }

        @Override
        public Connection getConnection() throws SQLException {
            return wrap(super.getConnection());
        }

        @Override
        public Connection getConnection(String user, String password) throws SQLException {
            return wrap(super.getConnection(user, password));
        }

        // 【補足】Connection の全メソッド呼び出しを本物に委譲しつつ、prepareStatement の戻り値だけをさらに
        // プロキシで包む。PreparedStatement 側では execute* 系の呼び出し時に SQL とスレッド名を見て合図・停止する。
        // 本物のメソッドが投げた例外は InvocationTargetException に包まれるので、getCause() で元の例外に戻して投げ直す。
        private Connection wrap(Connection connection) {
            return (Connection) Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        try {
                            Object result = method.invoke(connection, args);
                            if (!method.getName().equals("prepareStatement") || !(result instanceof PreparedStatement statement)) {
                                return result;
                            }
                            String sql = (String) args[0];
                            return Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {PreparedStatement.class},
                                    (prepared, call, values) -> {
                                        boolean execute = enabled && call.getName().startsWith("execute");
                                        String role = Thread.currentThread().getName();
                                        // An ordinary publication lane enters on the
                                        // Session root, not the placement guard
                                        // (#16354), so the receipt parks on the root
                                        // statement its lane actually runs.
                                        // 通常の公開経路は配置ガードでなくセッションルートから始まる（#16354）。
                                        // そのため、受領記録はその経路が実際に実行するルートのステートメントで待機する。
                                        if (execute && "receipt".equals(role)
                                                && sql.startsWith("SELECT tenant_id, session_id FROM ma_session")) {
                                            receiptPlacement.countDown();
                                        }
                                        try {
                                            // 【補足】SQL を実行した「後」で止めるので、lifecycle はガード行のロックを保持したまま待つ。
                                            Object value = call.invoke(statement, values);
                                            if (execute && "lifecycle".equals(role)
                                                    && sql.startsWith("SELECT tenant_id FROM ma_tenant_guard") && sql.contains("'runtime_placement'")
                                                    && paused.compareAndSet(false, true)) {
                                                lifecyclePlacement.countDown();
                                                if (!releaseLifecycle.await(10, TimeUnit.SECONDS)) {
                                                    throw new AssertionError("Lifecycle hold timed out");
                                                }
                                            }
                                            return value;
                                        } catch (InvocationTargetException error) {
                                            throw error.getCause();
                                        }
                                    });
                        } catch (InvocationTargetException error) {
                            throw error.getCause();
                        }
                    });
        }
    }
}
