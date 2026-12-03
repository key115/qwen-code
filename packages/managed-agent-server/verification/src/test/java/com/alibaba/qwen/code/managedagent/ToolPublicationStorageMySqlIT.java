package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;
import org.springframework.transaction.support.DefaultTransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.COMMIT_MARKER;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.WRITER_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.digest;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;

// 【補足】このファイルの役割: ツール成果物公開（tool publication）の通常処理が、ワークスペースのストレージ
// メタデータ行（ma_storage = テナントから見たストレージの別名（alias）行、ma_storage_owner = 物理ストレージの
// 所有者（owner）行）をロックせずに参照し、ストレージ管理側の処理と互いに待ち合わないことを MySQL 上で検証する。
// - なぜ重要か: 公開処理がストレージ行をロックすると、メンバー数更新やマウント状態変更などのストレージ管理
//   処理と待ち合い、スループット低下やデッドロックの原因になる。一方で、既に「利用不可」とコミットされた
//   ストレージ（RETIRED / FENCED）に対しては公開を拒否しなければならない。
// - 待ちの検出: MySqlLockProbe.lockWaits() で MySQL のロック待ち件数を調べ、1 件でもあれば「ブロックされた」と判定。
// - DB は IsolatedManagedSchemaMySqlTestDatabase でテストごとに作る専用 DB。@Timeout(30) で各テストを 30 秒で打ち切る。
@Timeout(30)
class ToolPublicationStorageMySqlIT {
    // 【補足】下の PHYSICAL はテスト用の物理ストレージ ID（64 文字のダミーハッシュ）。
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String PHYSICAL = "d".repeat(64);
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private PublicationJournalFixture journal;
    private String schema;

    @BeforeEach
    void setUp() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        ManagedSchema.initialize(database.source());
    }

    @AfterEach
    void close() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】メインの検証。CSV の各列は (sessionIsolated, row, operation, ambient):
    //   - sessionIsolated: セッション単位で隔離されたフィクスチャを使うか
    //   - row:       別接続で FOR UPDATE ロックしておく行（alias = ma_storage、owner = ma_storage_owner）
    //   - operation: 実行する公開処理（reserve / renew / admission / receipt / replay / admission-and-receipt）
    //   - ambient:   REPEATABLE READ の外側トランザクション内で実行するか（transaction() 参照）
    // 手順: 行をロック → 別スレッドで公開処理 → ロック待ちが発生したかを記録 → ロック解放 → 結果を確認。
    // 最後に「ブロックされなかった（blocked == false）」ことを確認する。System.out の行は CI ログでの診断用。
    @ParameterizedTest
    @CsvSource({"false, alias, reserve, false", "true, owner, reserve, false",
        "false, owner, renew, true", "true, alias, renew, true",
        "false, alias, admission, false", "true, owner, admission, true",
        "false, owner, receipt, false", "true, alias, receipt, true",
        "false, alias, replay, true", "true, owner, replay, false",
        "false, owner, admission-and-receipt, true", "true, alias, admission-and-receipt, true"})
    void ordinaryPublicationDoesNotWaitForStorageMetadata(boolean sessionIsolated, String row, String operation, boolean ambient)
            throws Exception {
        fixture(sessionIsolated);
        var work = work(operation, ambient);
        try (var reader = database.source().getConnection(); var executor = Executors.newSingleThreadExecutor()) {
            reader.setAutoCommit(false);
            lock(reader, row);
            var publication = executor.submit(work);
            boolean blocked;
            try {
                blocked = waits(publication);
                System.out.println("PUBLICATION_STORAGE_NONLOCKING isolation=" + sessionIsolated + " row=" + row
                        + " operation=" + operation + " ambient=" + ambient + " blocked=" + blocked + " "
                        + MySqlLockProbe.describeLockWaits(journal.jdbc, schema));
            } finally {
                reader.rollback();
            }
            JsonNode result = publication.get(5, TimeUnit.SECONDS);
            if ("reserve".equals(operation) || "renew".equals(operation)) {
                assertThat(result.path("state").asText()).isEqualTo("OPEN");
            } else if ("admission".equals(operation)) {
                assertThat(result.path("resourceId").asText()).isNotBlank();
            } else {
                assertThat(result.path("decision").asText()).isEqualTo("blocked");
            }
            assertThat(blocked).as("ordinary %s does not lock %s metadata", operation, row).isFalse();
        }
    }

    // 【補足】上のパラメータ化テストの代表ケース（owner 行ロック中の reserve）を単独テストとして固定したもの。
    @Test
    void ordinaryReserveDoesNotWaitForExclusiveOwner() throws Exception {
        ordinaryPublicationDoesNotWaitForStorageMetadata(false, "owner", "reserve", false);
    }

    // 【補足】ストレージを事前に「利用不可」へ更新・コミット（alias 行は RETIRED、owner 行は FENCED）した上で
    // 公開処理を実行すると、"workspace_unavailable" エラーで拒否され、ma_output_capture の内容が
    // 一切変わらない（途中まで書かれない）ことを確認する。ロックしなくても、確定済みの状態はきちんと見ている証拠。
    @ParameterizedTest
    @CsvSource({"alias, reserve", "owner, reserve", "alias, admission", "owner, admission", "alias, receipt", "owner, receipt"})
    void publicationRejectsAlreadyCommittedUnavailableStorage(String row, String operation) throws Exception {
        fixture(false);
        var work = work(operation, false);
        var before = journal.jdbc.queryForList("SELECT publication_id, producer_phase, receipt_revision, admission_resource_id FROM ma_output_capture");
        assertThat(journal.jdbc.update(mutationSql(row))).isEqualTo(1);
        assertThatThrownBy(work::call).isInstanceOfSatisfying(RuntimeBrokerException.class,
                error -> assertThat(error.getCode()).isEqualTo("workspace_unavailable"));
        assertThat(journal.jdbc.queryForList("SELECT publication_id, producer_phase, receipt_revision, admission_resource_id FROM ma_output_capture"))
                .isEqualTo(before);
    }

    // 【補足】逆方向の確認: 公開の予約（reserve）をしたトランザクションを開いたまま、ストレージ側の
    // メンバー数更新（ma_storage_owner の UPDATE）を実行しても待たされないこと。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void membershipUpdateDoesNotWaitForPublicationTransaction(boolean sessionIsolated) throws Exception {
        fixture(sessionIsolated);
        try (var executor = Executors.newSingleThreadExecutor()) {
            var publication = journal.manager.getTransaction(new DefaultTransactionDefinition());
            Future<Integer> mutation;
            boolean blocked;
            try {
                assertThat(journal.reserve().path("state").asText()).isEqualTo("OPEN");
                mutation = executor.submit(() -> journal.jdbc.update("UPDATE ma_storage_owner SET member_count = member_count + 1 WHERE physical_id = ?", PHYSICAL));
                blocked = waits(mutation);
            } finally {
                journal.manager.commit(publication);
            }
            assertThat(mutation.get(5, TimeUnit.SECONDS)).isEqualTo(1);
            assertThat(blocked).as("membership bookkeeping does not wait for publication").isFalse();
            assertThat(journal.jdbc.queryForObject("SELECT COUNT(*) FROM ma_output_capture", Long.class)).isEqualTo(1);
        }
    }

    // 【補足】受付（admission）を経由せず、汎用のセッションジャーナルコミット（JdbcManagedSessionStore.commit）で
    // 受領記録を直接書こうとした場合の確認:
    //   - owner 行がロックされていても待たずに処理が進む（ストレージ確認はロックなし）。
    //   - 受付で登録されるはずのリソースが無いので "managed_session_resource_corrupt" で拒否される。
    //   - ma_session_head（ジャーナルの版数・シーケンス）は変わらない。
    @Test
    void genericJournalRejectsMissingPublicationResourceWithoutStorageLock() throws Exception {
        fixture(false);
        var generic = work("generic-receipt", false);
        var before = journal.jdbc.queryForList("SELECT journal_revision, committed_sequence FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'");
        try (var blocker = database.source().getConnection(); var executor = Executors.newSingleThreadExecutor()) {
            blocker.setAutoCommit(false);
            lock(blocker, "owner");
            var commit = executor.submit(generic);
            boolean blocked;
            try {
                blocked = waits(commit);
                System.out.println("GENERIC_PUBLICATION_STORAGE blocked=" + blocked + " "
                        + MySqlLockProbe.describeLockWaits(journal.jdbc, schema));
            } finally {
                blocker.rollback();
            }
            // Bypassing admission leaves the capture resource uninstalled in the Session journal.
            // 受付を経由しないと、キャプチャリソースはセッションジャーナルに登録されない。
            assertThatThrownBy(() -> commit.get(5, TimeUnit.SECONDS))
                    .cause().isInstanceOfSatisfying(ManagedAgentException.class, error ->
                            assertThat(error.getCode()).isEqualTo("managed_session_resource_corrupt"));
            assertThat(journal.jdbc.queryForList("SELECT journal_revision, committed_sequence FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'"))
                    .isEqualTo(before);
            assertThat(blocked).as("ordinary generic commits check storage without locking").isFalse();
        }
    }

    // 【補足】operation 名に応じて「後で別スレッドで実行する公開処理」を Callable として組み立てる。
    // 準備（reserve、finish、受付準備など）はこのメソッド内で同期的に済ませ、ロック競合を見たい最後の一手だけを
    // Callable に入れて返す。
    //   - reserve: 予約そのもの / renew: 予約済みの公開の更新
    //   - admission: 受付準備（prepareAdmission）
    //   - receipt: 受領記録のコミット / replay: 一度コミットした受領記録の再送（同じ結果が返るか）
    //   - admission-and-receipt: 同一トランザクションで受付準備と受領記録（事前の準備はロールバックしておく）
    //   - generic-receipt: 受付を経由しない汎用コミット（拒否されるべき経路）
    private Callable<JsonNode> work(String operation, boolean ambient) {
        if ("reserve".equals(operation)) {
            return transaction(ambient, journal::reserve);
        }
        journal.reserve();
        if ("renew".equals(operation)) {
            return transaction(ambient, () -> journal.store.apply(journal.request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN));
        }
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
            public void validateConfiguration() { }
        };
        var data = new ToolPublicationDataStore(journal.jdbc, journal.manager, journal.store, journal.sessions,
                objects, Duration.ofMinutes(2), Duration.ofSeconds(30),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024, Duration.ofMinutes(25)));
        JsonNode key = journal.binding.get("sessionKey");
        var envelope = JSON.createObjectNode().put("executionStatus", "error");
        envelope.putArray("responseParts");
        envelope.set("capture", JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest"));
        verified(data).finish(key, "pub-1", PUBLICATION_TOKEN, "finish", envelope.toString().getBytes(StandardCharsets.UTF_8));
        var outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "blocked").putNull("manifestRef");
        outcome.set("envelope", envelope);
        var history = JSON.createObjectNode().put("messageId", "11111111-1111-4111-8111-111111111111")
                .put("timestamp", "2026-10-11T00:00:00Z").put("model", "test");
        history.putArray("parts").addObject().put("text", "Shell capture unavailable");
        outcome.set("history", history);
        if ("admission".equals(operation)) {
            return transaction(ambient, () -> data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome));
        }
        boolean combined = "admission-and-receipt".equals(operation);
        JsonNode root = new TransactionTemplate(journal.manager).execute(status -> {
            JsonNode prepared = data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome);
            if (combined) {
                status.setRollbackOnly();
            }
            return prepared;
        });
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
        var sessions = transactionalSessions();
        if ("generic-receipt".equals(operation)) {
            return () -> JSON.valueToTree(sessions.commit("tenant-1", "session-1", WRITER_TOKEN, request));
        }
        var admission = new ToolPublicationAdmissionStore(journal.jdbc, journal.manager, sessions, data);
        JsonNode previous = "replay".equals(operation) ? admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request) : null;
        return transaction(ambient, () -> {
            if (combined) {
                assertThat(data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome)).isEqualTo(root);
            }
            JsonNode receipt = admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request);
            if (previous != null) {
                assertThat(receipt).isEqualTo(previous);
            }
            assertThat(journal.sessions.readResource("tenant-1", "workspace-1", "session-1",
                    root.path("resourceId").asText(), WRITER_TOKEN).bytes()).isEqualTo(outcome.toString().getBytes(StandardCharsets.UTF_8));
            return receipt;
        });
    }

    // 【補足】ambient=true のとき、work を REPEATABLE READ（MySQL の既定分離レベル）の外側トランザクション内で
    // 実行する。先に ma_storage を普通に SELECT してスナップショット（一貫性読み取りの基準時点）を確定させ、
    // 「既に開いているトランザクションの中から公開処理が呼ばれる」本番の形を再現する。
    // チェック例外は AssertionError に包んで投げる（TransactionTemplate のコールバックはチェック例外を投げられないため）。
    private Callable<JsonNode> transaction(boolean ambient, Callable<JsonNode> work) {
        return () -> {
            if (!ambient) {
                return work.call();
            }
            var transactions = new TransactionTemplate(journal.manager);
            transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
            return transactions.execute(status -> {
                journal.jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage", Long.class);
                try {
                    return work.call();
                } catch (RuntimeException error) {
                    throw error;
                } catch (Exception error) {
                    throw new AssertionError(error);
                }
            });
        };
    }

    // 【補足】JdbcManagedSessionStore を、Spring の @Transactional が効く AOP プロキシ（CGLIB によるサブクラス方式）で
    // 包んで返す。Spring コンテキストを起動せず、TransactionInterceptor を手動で組み立てている。
    // こうしないと commit() などに付いた @Transactional が無視され、本番とトランザクション境界が変わってしまう。
    private JdbcManagedSessionStore transactionalSessions() {
        var beans = new DefaultListableBeanFactory();
        beans.registerSingleton("managedAgentTransactionManager", journal.manager);
        var interceptor = new TransactionInterceptor();
        interceptor.setBeanFactory(beans);
        interceptor.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        interceptor.setTransactionManagerBeanName("managedAgentTransactionManager");
        interceptor.afterPropertiesSet();
        var factory = new ProxyFactory(journal.sessions);
        factory.setProxyTargetClass(true);
        factory.addAdvice(interceptor);
        var result = (JdbcManagedSessionStore) factory.getProxy();
        assertThat(AopUtils.isCglibProxy(result)).isTrue();
        return result;
    }

    // 【補足】公開の前提データ（PublicationJournalFixture）を作り、さらにストレージの alias 行・owner 行を登録して
    // セッションをそのストレージに紐付ける。schema（現在の DB 名）はロック待ちの調査対象を絞るために使う。
    private void fixture(boolean sessionIsolated) {
        journal = sessionIsolated ? PublicationJournalFixture.createSessionIsolated(database.source())
                : PublicationJournalFixture.create(database.source());
        schema = journal.jdbc.queryForObject("SELECT DATABASE()", String.class);
        journal.jdbc.update("INSERT INTO ma_storage (tenant_id, storage_id, physical_id,"
                        + " storage_kind, registration_state, registration_revision, registration_json)"
                        + " VALUES ('tenant-1', 'storage', ?, 'LOCAL', 'REGISTERED', 1, '{}')",
                PHYSICAL);
        journal.jdbc.update("INSERT INTO ma_storage_owner (physical_id, storage_kind, tenant_id, storage_id, mount_state)"
                + " VALUES (?, 'LOCAL', 'tenant-1', 'storage', 'READY')", PHYSICAL);
        journal.jdbc.update("UPDATE ma_session SET workspace_storage_id = 'storage' WHERE tenant_id = 'tenant-1'");
    }

    // 【補足】渡された接続（autoCommit=false）で alias 行または owner 行を SELECT ... FOR UPDATE し、
    // ちょうど 1 行ロックできたことを確認する。ロックは呼び出し元が rollback() するまで保持される。
    private void lock(Connection connection, String row) throws Exception {
        boolean alias = "alias".equals(row);
        String sql = alias
                ? "SELECT tenant_id, storage_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ? FOR UPDATE"
                : "SELECT physical_id FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE";
        try (var statement = connection.prepareStatement(sql)) {
            if (alias) {
                statement.setString(1, "tenant-1");
                statement.setString(2, "storage");
            } else {
                statement.setString(1, PHYSICAL);
            }
            try (var result = statement.executeQuery()) {
                assertThat(result.next()).isTrue();
                assertThat(result.next()).isFalse();
            }
        }
    }

    // 【補足】最大 5 秒、処理が終わるかロック待ちが発生するまで Awaitility でポーリングし、
    // ロック待ちが発生していれば true を返す。
    private boolean waits(Future<?> future) {
        await().atMost(Duration.ofSeconds(5)).until(() -> future.isDone() || MySqlLockProbe.lockWaits(journal.jdbc, schema) > 0);
        return MySqlLockProbe.lockWaits(journal.jdbc, schema) > 0;
    }

    // 【補足】ストレージを「利用不可」にする更新 SQL（alias 行は退役 RETIRED、owner 行は隔離 FENCED）。
    private static String mutationSql(String row) {
        return "alias".equals(row)
                ? "UPDATE ma_storage SET registration_state = 'RETIRED' WHERE storage_id = 'storage'"
                : "UPDATE ma_storage_owner SET mount_state = 'FENCED' WHERE physical_id = '" + PHYSICAL + "'";
    }
}
