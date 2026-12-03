package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedToolResultStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceLifecycleStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationRetentionStore;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.DefaultTransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.COMMIT_MARKER;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.PUBLICATION_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.WRITER_TOKEN;
import static com.alibaba.qwen.code.managedagent.PublicationJournalFixture.digest;
import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ツール成果物公開（tool publication）まわりの処理が、MySQL 上で正しい順序で
// 行ロックを取り、ほかの処理とデッドロック・不要なロック待ちを起こさないことを検証する結合テスト。
// 用語:
//   - テナントガード（ma_tenant_guard）: テナント単位の排他用の行。guard_domain で用途が分かれる
//     （'runtime_placement' = ランタイム配置、'output_publication' = 成果物公開／保持（retention）の CAS 行）。
//   - セッションルート（ma_session の行）: セッション単位の排他の起点。
//   - 「所有者（owner）」スレッド: ガード行を握ったまま一時停止させる側。「対象（subject）」スレッド: 検証したい処理。
// デッドロックは「A が X→Y、B が Y→X の順でロックを取る」と起きる。ここでは OwnerPauseDataSource で
// owner をロック取得直後に止め、その間に subject が待たされず完了することで、ロック順序が安全なことを示す。
// 実行には本物の MySQL（-Dmysql.url 等）が必要。テストごとに専用 DB を作り、最後に DROP する。
class ToolPublicationLockOrderMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】ツール結果の投影（TOOL_RESULT_PROJECTION 操作）の完了処理が、成果物公開用のテナントガード
    // （'output_publication'）を取らないことの確認。
    //   1. API フィクスチャを MySQL 上に作り、投影操作をやり直し可能な状態（PENDING）に戻してクレームする。
    //   2. 別トランザクション（hold）で 'output_publication' のガード行を SELECT ... FOR UPDATE で握る。
    //   3. その間に complete() を別スレッドで実行し、15 秒以内に終わる（＝ガード待ちしない）ことを確認。
    //   4. 操作は READY、更新イベント 1 件、成果物の件数も元どおりであることを確認。
    @Test
    void projectionCompletionSkipsTheTenantGuard() throws Exception {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        var admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        String schema = "projection_guard_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        try {
            var source = new DriverManagerDataSource(
                    url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
            var fixture = ToolPublicationStoreTest.apiFixture(source);
            var jdbc = fixture.jdbc();
            var artifacts = fixture.results().listArtifacts("tenant-1", "session-1", null, null, null, 100).artifacts();
            var descriptor = JSON.readTree(jdbc.queryForObject(
                    "SELECT result_json FROM ma_operation WHERE operation_kind = 'TOOL_RESULT_PROJECTION'", String.class));
            var projection = new JdbcManagedToolResultStore.Projection(descriptor, "pub-1",
                    artifacts.getFirst().binding(), artifacts.getFirst().manifestRef(), artifacts, fixture.policy().version());
            ToolPublicationStoreTest.releaseArtifacts(jdbc, fixture.manager());
            jdbc.update("DELETE FROM ma_public_event WHERE event_type = 'item.tool_result.updated'");
            jdbc.update("UPDATE ma_operation SET state = 'PENDING', available_at = 0"
                    + " WHERE operation_kind = 'TOOL_RESULT_PROJECTION'");
            var claim = fixture.results().claim().orElseThrow();
            jdbc.update("INSERT INTO ma_tenant_guard (tenant_id, guard_domain)"
                            + " VALUES (?, 'output_publication') ON DUPLICATE KEY UPDATE tenant_id = tenant_id",
                    "tenant-1");
            var pool = Executors.newSingleThreadExecutor();
            var hold = fixture.manager().getTransaction(new DefaultTransactionDefinition());
            try {
                assertThat(jdbc.queryForObject("SELECT tenant_id FROM ma_tenant_guard"
                                + " WHERE guard_domain = 'output_publication' AND tenant_id = ? FOR UPDATE",
                        String.class, "tenant-1"))
                        .isEqualTo("tenant-1");
                long before = System.nanoTime();
                assertThat(pool.submit(() -> fixture.results().complete(claim, projection, fixture.policy().version()))
                        .get(15, TimeUnit.SECONDS)).isTrue();
                assertThat((System.nanoTime() - before) / 1_000_000).isLessThan(15_000);
            } finally {
                fixture.manager().rollback(hold);
                pool.shutdownNow();
                assertThat(pool.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
            }
            assertThat(jdbc.queryForObject("SELECT state FROM ma_operation"
                            + " WHERE operation_kind = 'TOOL_RESULT_PROJECTION'", String.class))
                    .isEqualTo("READY");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event"
                            + " WHERE event_type = 'item.tool_result.updated'", Integer.class))
                    .isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_artifact", Integer.class))
                    .isEqualTo(artifacts.size());
        } finally {
            admin.execute("DROP DATABASE " + schema);
        }
    }

    // 【補足】公開の予約（reserve）/更新（renew）処理が、途中で別スレッドがコミットしたジャーナルの変更を
    // 正しく見ることの確認。OwnerPauseDataSource.afterSnapshot で、ma_output_capture のスナップショット読み取り
    // （FOR UPDATE なし）の直後に、別スレッドで activation 更新をジャーナルへ追記・コミットさせる。
    // それでも結果は OPEN で、ma_session_head の journal_revision がフィクスチャの想定値と一致することを確かめる
    // （古いスナップショットのまま判断して不整合を起こさないこと）。
    @ParameterizedTest
    @ValueSource(strings = {"reserve", "renew"})
    void publicationSeesJournalCommittedAfterPlacementDiscovery(String operation) throws Exception {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        var admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        String schema = "publication_snapshot_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        try {
            var source = new OwnerPauseDataSource(new DriverManagerDataSource(
                    url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password));
            Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
            var journal = PublicationJournalFixture.create(source);
            if ("renew".equals(operation)) {
                journal.reserve();
            }
            try (var writer = Executors.newSingleThreadExecutor()) {
                source.afterSnapshot = () -> {
                    try {
                        writer.submit(() -> journal.append("renewActivation", journal.event(journal.sequence + 1,
                                "activation.changed", PublicationJournalFixture.activation("active")) + COMMIT_MARKER,
                                1, List.of(), null)).get(30, TimeUnit.SECONDS);
                    } catch (Exception failure) {
                        throw new AssertionError("Concurrent activation renewal failed", failure);
                    }
                };
                JsonNode granted = journal.store.apply(journal.request(operation), WRITER_TOKEN, PUBLICATION_TOKEN);
                assertThat(source.snapshotRead).isTrue();
                assertThat(granted.path("state").asText()).isEqualTo("OPEN");
                assertThat(journal.jdbc.queryForObject("SELECT journal_revision FROM ma_session_head"
                        + " WHERE tenant_id = 'tenant-1' AND harness_session_id = 'session-1'", Long.class))
                        .isEqualTo(journal.revision);
            }
        } finally {
            admin.execute("DROP DATABASE " + schema);
        }
    }

    /**
     * A placement owner pauses after the tenant placement guard. An ordinary publication path takes the
     * Session root instead and never requests placement, so it completes while the owner holds it; a
     * placement request after its root would close a cycle with every owner that locks this root behind
     * placement (design 2026-11-04-managed-publication-placement). Standalone admission and renew are the
     * shapes the HTTP controller uses.
     *
     * 日本語
     * 配置の所有者（placement owner）はテナントの配置ガードを取った後で一時停止する。通常の公開経路は
     * 代わりにセッションルートを取り、配置を一切要求しないため、所有者がガードを保持している間でも完了する。
     * もしルートを取った後に配置を要求すると、配置の後ろでこのルートをロックするすべての所有者と循環待ち
     * （デッドロック）になる（設計 2026-11-04-managed-publication-placement）。単独の受付（admission）と
     * 更新（renew）は、HTTP コントローラーが使う呼び出し形である。
     *
     * 【補足】パラメータの意味:
     *   - receipt: 受領記録のコミットのみ / admission-and-receipt: 同じトランザクションで受付準備と受領記録
     *   - admission: 受付準備（prepareAdmission）のみ / renew: 単独の更新 / ambient-renew: 外側のトランザクション内での更新
     * どれも contend() の中で「owner が配置ガードを保持中」に実行され、10 秒以内に終わり、配置ロックを要求しないことを確認する。
     */
    @ParameterizedTest
    @ValueSource(strings = {"receipt", "admission-and-receipt", "admission", "renew", "ambient-renew"})
    void ordinaryPublicationDoesNotWaitForAPlacementOwner(String operation) throws Exception {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        var admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        String schema = "publication_lock_order_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        try {
            var source = new OwnerPauseDataSource(new DriverManagerDataSource(
                    url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password));
            Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
            var journal = PublicationJournalFixture.create(source);
            JsonNode reserved = journal.reserve();
            var transaction = new TransactionTemplate(journal.manager);
            // 【補足】renew 系はここで完結する（ambient なら既存トランザクション内で apply を呼ぶ）。
            if (operation.endsWith("renew")) {
                boolean ambient = operation.startsWith("ambient");
                JsonNode renewed = contend(source, admin, schema, journal, () -> ambient
                        ? transaction.execute(status -> journal.store.apply(journal.request("renew"),
                                WRITER_TOKEN, PUBLICATION_TOKEN))
                        : journal.store.apply(journal.request("renew"), WRITER_TOKEN, PUBLICATION_TOKEN));
                assertThat(renewed.path("state").asText()).isEqualTo(reserved.path("state").asText());
                return;
            }
            boolean prepareInSameTransaction = "admission-and-receipt".equals(operation);
            var jdbc = journal.jdbc;
            // 【補足】成果物はすべて DB 内にインライン保存される想定のため、外部オブジェクトストアへの
            // 書き込み・読み込みが呼ばれたら AssertionError で失敗させるスタブ。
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
                    .put("timestamp", "2026-10-11T00:00:00Z").put("model", "test");
            history.putArray("parts").addObject().put("text", "Shell capture unavailable");
            outcome.set("history", history);
            // 【補足】admission のみのケース: 競合下で受付準備をし、もう一度呼んでも同じ結果（冪等）であることを確認。
            if ("admission".equals(operation)) {
                JsonNode admitted = contend(source, admin, schema, journal,
                        () -> data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome));
                assertThat(data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome))
                        .isEqualTo(admitted);
                return;
            }
            // Admission roots are deterministic, so a rolled-back preparation recreates the same reference.
            // 受付ルートは決定的に決まるので、準備をロールバックしてやり直しても同じ参照が生成される。
            JsonNode root = transaction.execute(status -> {
                JsonNode prepared = data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome);
                if (prepareInSameTransaction) {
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
            var admission = new ToolPublicationAdmissionStore(jdbc, journal.manager, journal.sessions, data);
            // 【補足】競合下で受領記録をコミットし、決定は "blocked"、再送も同じ結果、保存されたリソースの中身が
            // 元の outcome と一致することを確認する。
            JsonNode receipt = contend(source, admin, schema, journal, () -> transaction.execute(status -> {
                if (prepareInSameTransaction) {
                    assertThat(data.prepareAdmission(key, "pub-1", "writer-1", 1, WRITER_TOKEN, outcome))
                            .isEqualTo(root);
                }
                return admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request);
            }));
            assertThat(receipt.path("decision").asText()).isEqualTo("blocked");
            JsonNode replay = admission.commitReceipt(key, "pub-1", WRITER_TOKEN, request);
            assertThat(replay).isEqualTo(receipt);
            assertThat(journal.sessions.readResource("tenant-1", "workspace-1", "session-1",
                    root.path("resourceId").asText(), WRITER_TOKEN).bytes())
                    .isEqualTo(outcome.toString().getBytes(StandardCharsets.UTF_8));
        } finally {
            admin.execute("DROP DATABASE " + schema);
        }
    }

    /**
     * On an ordinary Session every lane that holds the tenant CAS row
     * reaches the Session root only after it, and the ordinary apply lane
     * (reserve, renew) no longer takes the CAS row at all: a renew takes
     * placement → root → head, including the read lease it takes for its
     * evidence, and the retention lane takes CAS → root. Taking the CAS row
     * after the root on either side (an earlier answer to #13800 R1-1, or a
     * read lease that relocks the CAS row) closes a cycle. Here the renew
     * completes while the retention owner holds the CAS row, and neither
     * side deadlocks.
     *
     * 日本語
     * 通常のセッションでは、テナントの CAS 行を保持するすべての経路が、その後でのみセッションルートに到達する。
     * また通常の適用経路（reserve、renew）は CAS 行をもう取らない。renew は根拠として取る読み取りリース
     * （read lease）も含めて「配置 → ルート → ヘッド」の順にロックし、保持（retention）経路は「CAS → ルート」の
     * 順にロックする。どちらかの側でルートの後に CAS 行を取ると（#13800 R1-1 への以前の対応や、CAS 行を
     * ロックし直す読み取りリースのように）循環待ちになる。このテストでは、保持処理の所有者が CAS 行を保持して
     * いる間に renew が完了し、どちらの側もデッドロックしないことを確認する。
     *
     * 【補足】判定には MySqlLockProbe.innodbDeadlocks()（InnoDB のデッドロック発生回数）の前後差を使い、
     * 0 であることを確認する。owner は最初の INSERT（CAS 行）の直後で一時停止させる（pauseOwnerOnFirstInsert）。
     */
    @Test
    void ordinaryPublicationBesideARetentionOwnerDoesNotDeadlock() throws Exception {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        var admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        String schema = "retention_lock_order_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        try {
            var source = new OwnerPauseDataSource(new DriverManagerDataSource(
                    url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password));
            Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
            var journal = PublicationJournalFixture.create(source);
            JsonNode reserved = journal.reserve();
            var transaction = new TransactionTemplate(journal.manager);
            long deadlocksBefore = MySqlLockProbe.innodbDeadlocks(admin);
            var owners = Executors.newSingleThreadExecutor(task -> new Thread(task, "owner"));
            var subjects = Executors.newSingleThreadExecutor(task -> new Thread(task, "subject"));
            try {
                source.enabled = true;
                source.pauseOwnerOnFirstInsert = true;
                var owner = owners.submit(() -> transaction.executeWithoutResult(
                        status -> lockSessionHead(journal.jdbc, "tenant-1", "session-1")));
                assertThat(source.ownerFirstLock.await(10, TimeUnit.SECONDS))
                        .as("Retention owner holds its first row").isTrue();
                var subject = subjects.submit(() -> journal.store.apply(journal.request("renew"),
                        WRITER_TOKEN, PUBLICATION_TOKEN));
                JsonNode renewed = subject.get(30, TimeUnit.SECONDS);
                assertThat(renewed.path("state").asText()).isEqualTo(reserved.path("state").asText());
                assertThat(owner.isDone()).as("The retention owner still holds the CAS row").isFalse();
                source.releaseOwner.countDown();
                owner.get(30, TimeUnit.SECONDS);
                assertThat(MySqlLockProbe.innodbDeadlocks(admin) - deadlocksBefore)
                        .as("The renew never takes the CAS row after the root").isZero();
            } finally {
                source.releaseOwner.countDown();
                source.enabled = false;
                owners.shutdown();
                subjects.shutdown();
                assertThat(owners.awaitTermination(60, TimeUnit.SECONDS)
                        && subjects.awaitTermination(60, TimeUnit.SECONDS)).isTrue();
            }
        } finally {
            admin.execute("DROP DATABASE " + schema);
        }
    }

    /**
     * {@code lockSessionHead} is the package-scoped retention entry
     * point; the arm drives the production geometry through it directly
     * rather than through a test-only API.
     *
     * lockSessionHead はパッケージ内から使う保持処理の入口で、テスト専用 API を設けず、この入口を
     * 直接使って本番と同じロック関係を検証する。
     */
    private static void lockSessionHead(JdbcTemplate jdbc, String tenant, String session) {
        try {
            var method = ToolPublicationRetentionStore.class.getDeclaredMethod(
                    "lockSessionHead", JdbcTemplate.class, String.class, String.class);
            method.setAccessible(true);
            method.invoke(null, jdbc, tenant, session);
        } catch (InvocationTargetException error) {
            if (error.getCause() instanceof RuntimeException runtime) {
                throw runtime;
            }
            throw new AssertionError(error.getCause());
        } catch (ReflectiveOperationException error) {
            throw new AssertionError(error);
        }
    }

    // 【補足】contend() の手順:
    //   1. "owner" スレッドで JdbcWorkspaceLifecycleStore.lockPlacement() を実行し、配置ガード取得直後で停止させる。
    //   2. ownerPlacement で停止を確認したら、"subject" スレッドで検証対象を実行する。
    //   3. 10 秒以内に終わらなければ、MySqlLockProbe.describeLockWaits() で現在のロック待ち状況を添えて失敗させる。
    //   4. subject が配置ロックを要求していない（subjectPlacementLocks が null）ことを確認し、owner を解放する。
    // スレッド名 "owner"/"subject" は OwnerPauseDataSource がどちらのスレッドの SQL かを判別するのに使う。
    /** Runs the subject while a placement holder holds the tenant guard by name, then releases it.
     *
     * 指定されたテナントガードを配置の所有者が保持している間に検証対象を実行し、その後解放する。
     * 対象処理は配置を要求せず、行が保持されている間に完了する必要がある。
     *  The subject must complete while the row is held, without requesting placement. */
    private static JsonNode contend(OwnerPauseDataSource source, JdbcTemplate admin, String schema,
            PublicationJournalFixture journal, Callable<JsonNode> subject) throws Exception {
        var transaction = new TransactionTemplate(journal.manager);
        var owners = Executors.newSingleThreadExecutor(task -> new Thread(task, "owner"));
        var subjects = Executors.newSingleThreadExecutor(task -> new Thread(task, "subject"));
        try {
            source.enabled = true;
            var owner = owners.submit(() -> transaction.executeWithoutResult(status ->
                    JdbcWorkspaceLifecycleStore.lockPlacement(journal.jdbc, "tenant-1")));
            assertThat(source.ownerPlacement.await(10, TimeUnit.SECONDS)).isTrue();
            var result = subjects.submit(subject);
            JsonNode value;
            try {
                value = result.get(10, TimeUnit.SECONDS);
            } catch (java.util.concurrent.TimeoutException waiting) {
                throw new AssertionError("Ordinary publication waited for the placement owner; "
                        + MySqlLockProbe.describeLockWaits(admin, schema), waiting);
            }
            assertThat(source.subjectPlacementLocks.get()).as("An ordinary lane never requests placement").isNull();
            source.releaseOwner.countDown();
            owner.get(30, TimeUnit.SECONDS);
            return value;
        } finally {
            source.releaseOwner.countDown();
            source.enabled = false;
            // Let both transactions end before the schema is dropped.
            // スキーマを削除する前に、両方のトランザクションが終了するのを待つ。
            owners.shutdown();
            subjects.shutdown();
            assertThat(owners.awaitTermination(60, TimeUnit.SECONDS)
                    && subjects.awaitTermination(60, TimeUnit.SECONDS)).isTrue();
        }
    }

    // 【補足】テスト用の DataSource ラッパー。Connection / PreparedStatement を JDK の動的プロキシで包み、
    // 実行される SQL とスレッド名を見て次のことを行う:
    //   - subject スレッドが取ろうとしたロックの種類（root / placement / retention）を順に記録する。
    //     placement を要求した時点で subjectPlacementLocks に記録（通常経路では null のままであるべき）。
    //   - afterSnapshot が設定されていれば、ma_output_capture のスナップショット読み取り直後に 1 回だけ実行する。
    //   - owner スレッドが配置ガードを SELECT した直後（または pauseOwnerOnFirstInsert 時は最初の INSERT 直後）に
    //     合図（ownerPlacement / ownerFirstLock）を出し、releaseOwner まで最大 30 秒停止する。
    // paused / snapshotRead は AtomicBoolean.compareAndSet で「1 回だけ」を保証するフラグ。
    private static final class OwnerPauseDataSource extends DelegatingDataSource {
        private final CountDownLatch ownerPlacement = new CountDownLatch(1);
        private final CountDownLatch ownerFirstLock = new CountDownLatch(1);
        private final CountDownLatch releaseOwner = new CountDownLatch(1);
        private final AtomicBoolean paused = new AtomicBoolean();
        private final AtomicBoolean snapshotRead = new AtomicBoolean();
        private final AtomicReference<List<String>> subjectPlacementLocks = new AtomicReference<>();
        private volatile boolean enabled;
        private volatile boolean pauseOwnerOnFirstInsert;
        private volatile Runnable afterSnapshot;

        private OwnerPauseDataSource(DataSource source) {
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

        private Connection wrap(Connection connection) {
            // Standalone preflight releases locks on other connections before contention.
            // 単独の事前検査は競合が始まる前に、ほかの接続上のロックを解放する。
            List<String> requestedLocks = new ArrayList<>();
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
                                        try {
                                            if (enabled && call.getName().startsWith("execute")
                                                    && "subject".equals(Thread.currentThread().getName())) {
                                                if (sql.startsWith("INSERT INTO ma_session") && sql.contains("ON DUPLICATE KEY UPDATE")) {
                                                    requestedLocks.add("root");
                                                } else if (sql.startsWith("INSERT INTO ma_tenant_guard") && sql.contains("'runtime_placement'")) {
                                                    requestedLocks.add("placement");
                                                    subjectPlacementLocks.set(List.copyOf(requestedLocks));
                                                } else if (sql.startsWith("INSERT INTO ma_tenant_guard") && sql.contains("'output_publication'")) {
                                                    requestedLocks.add("retention");
                                                }
                                            }
                                            Object value = call.invoke(statement, values);
                                            if (afterSnapshot != null && call.getName().startsWith("execute")
                                                    && sql.contains(" FROM ma_output_capture WHERE scope_ref = ?")
                                                    && !sql.contains("FOR UPDATE") && snapshotRead.compareAndSet(false, true)) {
                                                afterSnapshot.run();
                                            }
                                            if (enabled && call.getName().startsWith("execute")
                                                    && "owner".equals(Thread.currentThread().getName())
                                                    && sql.startsWith("SELECT tenant_id FROM ma_tenant_guard") && sql.contains("'runtime_placement'")
                                                    && paused.compareAndSet(false, true)) {
                                                ownerPlacement.countDown();
                                                if (!releaseOwner.await(30, TimeUnit.SECONDS)) {
                                                    throw new AssertionError("Owner hold timed out");
                                                }
                                            }
                                            if (enabled && pauseOwnerOnFirstInsert && call.getName().startsWith("execute")
                                                    && "owner".equals(Thread.currentThread().getName())
                                                    && sql.startsWith("INSERT INTO")
                                                    && paused.compareAndSet(false, true)) {
                                                ownerFirstLock.countDown();
                                                if (!releaseOwner.await(30, TimeUnit.SECONDS)) {
                                                    throw new AssertionError("Owner hold timed out");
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
