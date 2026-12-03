package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.ManagedHookRecordContractTest;
import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.parallel.ResourceLock;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.DefaultTransactionDefinition;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertAll;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ワークスペースのライフサイクル操作（CLOSE / DELETE など）の MySQL 結合テスト（IT）。
// 親クラス WorkspaceLifecycleStoreTest（H2 で動く単体テスト群）を継承し、fixture() だけを実 MySQL 版に差し替えることで、
// 親の全テストを MySQL 上でも再実行する（JUnit は継承したテストメソッドも実行する）。
// さらに、H2 では再現できない MySQL 固有の挙動（行ロックの待ち合わせ、REPEATABLE READ のスナップショット、
// タイムゾーン変換、トリガーによる障害注入）に依存するテストをこのクラスに追加している。
// 実行には -Dmysql.url（jdbc:mysql://host/db 形式）が必要で、テストごとに使い捨てのデータベース（l3_<UUID>）を作って消す。
class WorkspaceLifecycleMySqlIT extends WorkspaceLifecycleStoreTest {
    private DriverManagerDataSource source;
    private JdbcTemplate admin;
    private String schema;

    // 【補足】テストごとに専用のデータベース（スキーマ）を作成し、接続 URL のデータベース名部分をそれに置き換える。
    // 並列実行や前回の残骸の影響を受けないようにするため。URL が指定されていなければ即座に失敗させる。
    @BeforeEach
    void openSchema() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user", "root");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "l3_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
    }

    // 【補足】テスト後に使い捨てデータベースを削除する（失敗時も実行される）。
    @AfterEach
    void removeSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }

    // 【補足】親クラスのテスト群が使う Fixture（DB 接続・ストア一式）を MySQL 版で返す。
    @Override
    Fixture fixture() {
        return new Fixture(source);
    }

    // 【補足】テナント分離のロック検証。
    // 1. スレッド A のトランザクション内で、ライフサイクル（DELETE）の副作用処理を実行し、コミットせずに待機する。
    //    （親クラスのテストを匿名サブクラス経由で同じ fixture 上で呼び出して処理を再利用している）
    // 2. その間にスレッド B が別テナント（neighbor）の ma_session_record 行を更新し、2 秒以内に完了することを確認。
    // 行ロックが広すぎる（テナント全体や表全体をロックする）と B が待たされてタイムアウトする。
    // CountDownLatch はスレッド間の「合図」に使う同期部品（Java 標準）。
    @Test
    void lifecycleEffectsKeepOtherTenantExtensionRecordsUnlocked() throws Exception {
        var fixture = fixture();
        fixture.jdbc.update("INSERT INTO ma_session_record (tenant_id, workspace_id,"
                + " session_id, domain, record_id, operation_id, revision, record_resource_id, gmt_create, first_sequence)"
                + " VALUES ('neighbor', 'other-workspace', 'other-session', 'hook_execution', 'other-hook', ?, 1, 'other-resource', 1, 1)", "a".repeat(64));
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var workers = Executors.newFixedThreadPool(2)) {
            var held = workers.submit(() -> fixture.transactions.execute(ignored -> {
                try {
                    new WorkspaceLifecycleStoreTest() {
                        @Override
                        Fixture fixture() {
                            return fixture;
                        }
                    }.hookReceiptsUseCompactProtocolIdentitiesWithAnIndentedApplicationMapper(OperationKind.DELETE, true);
                    entered.countDown();
                    if (!release.await(10, TimeUnit.SECONDS)) {
                        throw new AssertionError("Lifecycle hold was not released");
                    }
                    return null;
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            }));
            try {
                assertThat(entered.await(10, TimeUnit.SECONDS)).isTrue();
                var neighbor = workers.submit(() -> new JdbcTemplate(source).update(
                        "UPDATE ma_session_record SET revision = revision + 1 WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?",
                        "neighbor", "other-session", "hook_execution", "other-hook"));
                assertThat(neighbor.get(2, TimeUnit.SECONDS)).isEqualTo(1);
            } finally {
                release.countDown();
            }
            held.get(10, TimeUnit.SECONDS);
        }
        assertThat(fixture.jdbc.queryForObject("SELECT revision FROM ma_session_record"
                + " WHERE tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?", Long.class,
                "neighbor", "other-session", "hook_execution", "other-hook")).isEqualTo(2);
    }

    // 【補足】旧プロトコルの CLOSE（legacy close）が「操作の担当期限（claim_until）」を判定する時刻として、
    // JVM の時刻ではなく DB のエポック時刻（ManagedSchemaTime.SQL_NOW）を使うことを、JVM・DB・接続のタイムゾーンを
    // 組み合わせて検証する。期限内なら legacyClose が true を返して旧方式の認可が通り、通常の認可は lifecycle_active で拒否。
    // claim_until を DB 時刻で過去にすると legacyClose は false になり、旧方式の認可も拒否される。
    // TimeZone.setDefault は JVM 全体に影響するため、@ResourceLock で並列実行中の他テストとの競合を防ぎ、finally で元に戻す。
    @ParameterizedTest
    @MethodSource("legacyCloseClockZones")
    @ResourceLock("java.util.TimeZone")
    void legacyCloseUsesTheDatabaseEpochAcrossTimeZones(String jvmZone, String databaseZone, String connectionZone) {
        TimeZone previous = TimeZone.getDefault();
        try {
            TimeZone.setDefault(TimeZone.getTimeZone(jvmZone));
            String url = source.getUrl();
            source.setUrl(url + (url.contains("?") ? "&" : "?")
                    + "connectionTimeZone=" + URLEncoder.encode(connectionZone, StandardCharsets.UTF_8)
                    + "&sessionVariables=" + URLEncoder.encode("time_zone='" + databaseZone + "'", StandardCharsets.UTF_8));
            var fixture = fixture();
            var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
            var writer = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                    "w".repeat(32), new AcquireWriterRequest("workspace", "original", 60_000L)));
            String id = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle("tenant", fixture.session,
                    OperationKind.CLOSE, "owner", "a".repeat(64), "legacy", "digest", true).operation().operationId());
            var operation = fixture.transactions.execute(ignored -> fixture.store.claimOperation("tenant", fixture.session,
                    id, "worker", Duration.ofMinutes(1)).orElseThrow());
            fixture.bindings.requestHarnessDrain("tenant", fixture.session);
            var legacy = new AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration(), "legacy-close");
            var ordinary = new AuthorizeLifecycleRequest("workspace", "original", writer.writerGeneration());
            var execution = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(fixture.jdbc, new DataSourceTransactionManager(source)));
            assertThat(operation.lifecycleProtocolVersion()).isZero();
            assertThat(fixture.transactions.<Boolean>execute(ignored -> JdbcWorkspaceLifecycleStore.legacyClose(fixture.jdbc, "tenant", fixture.session)))
                    .isTrue();
            fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary("tenant", fixture.session, "w".repeat(32), legacy));
            execution.authorizeLegacyClose(fixture.store.requireSession("tenant", fixture.session));
            assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary(
                    "tenant", fixture.session, "w".repeat(32), ordinary))).isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("managed_session_lifecycle_active"));
            fixture.jdbc.update("UPDATE ma_operation SET claim_until = " + ManagedSchemaTime.SQL_NOW + " - 1000 WHERE operation_id = ?", id);
            assertThat(fixture.transactions.<Boolean>execute(ignored -> JdbcWorkspaceLifecycleStore.legacyClose(fixture.jdbc, "tenant", fixture.session)))
                    .isFalse();
            assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored -> journal.authorizeOrdinary(
                    "tenant", fixture.session, "w".repeat(32), legacy))).isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("managed_session_lifecycle_active"));
            assertThatThrownBy(() -> execution.authorizeLegacyClose(fixture.store.requireSession("tenant", fixture.session)))
                    .hasMessageContaining("unavailable");
        } finally {
            TimeZone.setDefault(previous);
        }
    }

    // 【補足】上のパラメータ化テストの入力。(JVM ゾーン, DB ゾーン) の 2 組 × 接続ゾーン 4 種 = 8 通りを生成する。
    static Stream<Arguments> legacyCloseClockZones() {
        return Stream.of(new String[]{"Asia/Shanghai", "+00:00"}, new String[]{"UTC", "+08:00"})
                .flatMap(zones -> List.of("LOCAL", "UTC", "+08:00", "Asia/Shanghai").stream()
                        .map(connection -> Arguments.of(zones[0], zones[1], connection)));
    }

    // 【補足】ライフサイクル受付（admission）と通常の書き込み者（writer）取得の直列化を検証する。
    // 1. トランザクション内でテナントの配置ロック（lockPlacement）を取る。
    // 2. 別スレッドで writer 取得を試みると、ロック待ちでブロックされる（100ms で TimeoutException になる）ことを確認。
    // 3. 同じトランザクションで DELETE を受付けてコミットすると、待っていた writer 取得は ManagedAgentException で失敗する。
    // これにより「削除受付と同時に新しい writer が割り込む」競合が起きないことを保証する。
    @Test
    void admissionSerializesAnOrdinaryWriterOnThePlacementFence() throws Exception {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var entered = new CountDownLatch(1);
            var queued = new java.util.concurrent.atomic.AtomicReference<java.util.concurrent.Future<Throwable>>();
            fixture.transactions.execute(ignored -> {
                JdbcWorkspaceLifecycleStore.lockPlacement(fixture.jdbc, "tenant");
                queued.set(pool.submit(() -> {
                    entered.countDown();
                    try {
                        fixture.transactions.execute(transaction -> journal.acquireWriter("tenant", fixture.session,
                                "w".repeat(32), new AcquireWriterRequest("workspace", "late-writer", 60_000L)));
                        return null;
                    } catch (RuntimeException error) {
                        return error;
                    }
                }));
                try {
                    assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                    assertThrows(TimeoutException.class, () -> queued.get().get(100, TimeUnit.MILLISECONDS));
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
                return fixture.admit(OperationKind.DELETE);
            });
            assertThat(queued.get().get(5, TimeUnit.SECONDS)).isInstanceOf(ManagedAgentException.class);
        }
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'", Integer.class)).isZero();
    }

    // 【補足】通常の認可（authorizeOrdinary）のロック範囲がセッション単位に限られることを検証する。
    // 同じテナントの別セッション・別テナントのセッションは待たされず、同じセッションの 2 件目だけが待つ。
    // MySqlLockProbe で MySQL のロック待ち件数を観測し、「待っている」ことを確実に確認している。
    @Test
    void ordinaryAuthorizationFencesOnlyWithinOneSession() throws Exception {
        var fixture = fixture();
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        String token = "w".repeat(32);
        String otherTenant = "other-tenant";
        String otherSession = "other-session";
        var original = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", fixture.session,
                token, new AcquireWriterRequest("workspace", "writer", 60_000L)));
        var neighbor = fixture.transactions.execute(ignored -> journal.acquireWriter("tenant", "neighbor-session",
                token, new AcquireWriterRequest("workspace", "writer", 60_000L)));
        var other = fixture.transactions.execute(ignored -> journal.acquireWriter(otherTenant, otherSession,
                token, new AcquireWriterRequest("workspace", "writer", 60_000L)));
        fixture.bindings.requestHarnessDrain("unrelated-tenant", "unrelated-session");
        var originalRequest = new AuthorizeLifecycleRequest("workspace", "writer", original.writerGeneration());
        var neighborRequest = new AuthorizeLifecycleRequest("workspace", "writer", neighbor.writerGeneration());
        var otherRequest = new AuthorizeLifecycleRequest("workspace", "writer", other.writerGeneration());
        var sameSession = new java.util.concurrent.atomic.AtomicReference<java.util.concurrent.Future<?>>();
        try (var pool = Executors.newFixedThreadPool(3)) {
            var entered = new CountDownLatch(2);
            var sameTenant = new java.util.concurrent.atomic.AtomicReference<java.util.concurrent.Future<?>>();
            fixture.transactions.executeWithoutResult(ignored -> {
                journal.authorizeOrdinary("tenant", fixture.session, token, originalRequest);
                sameTenant.set(pool.submit(() -> {
                    entered.countDown();
                    fixture.transactions.executeWithoutResult(transaction ->
                            journal.authorizeOrdinary("tenant", "neighbor-session", token, neighborRequest));
                }));
                var differentTenant = pool.submit(() -> {
                    entered.countDown();
                    fixture.transactions.executeWithoutResult(transaction ->
                            journal.authorizeOrdinary(otherTenant, otherSession, token, otherRequest));
                });
                try {
                    assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
                    // Ordinary admissions fence per Session (drain + head) and
                    // never queue on tenant-wide rows: neither the sibling
                    // session of the same tenant nor another tenant's session
                    // waits on the in-flight authorisation above (#13800).
                    // 通常の受付はセッションごとのドレインと先頭行でフェンスを設け、テナント全体の行では待機
                    // しない。上の認可が処理中でも、同じテナントの別セッションも他テナントのセッションも待た
                    // ない（#13800）。
                    sameTenant.get().get(5, TimeUnit.SECONDS);
                    differentTenant.get(5, TimeUnit.SECONDS);
                    // The fence that stays is per Session: a second ordinary
                    // authorisation of this same Session queues behind the
                    // open one until it commits.
                    // 残すフェンスはセッション単位である。同じセッションに対する2件目の通常の認可は、
                    // 先のトランザクションがコミットするまで待つ。
                    sameSession.set(pool.submit(() -> fixture.transactions.executeWithoutResult(transaction ->
                            journal.authorizeOrdinary("tenant", fixture.session, token, originalRequest))));
                    MySqlLockProbe.awaitLockWaits(fixture.jdbc, schema, 1, "the same-Session authorisation");
                    assertThat(sameSession.get()).isNotDone();
                } catch (Exception error) {
                    throw new IllegalStateException(MySqlLockProbe.describeLockWaits(fixture.jdbc, schema), error);
                }
            });
            sameSession.get().get(10, TimeUnit.SECONDS);
        }
    }

    // 【補足】DELETE 完了処理の原子性（全部成功か全部取り消しか）を検証する。
    // MySQL トリガーで「status を DELETED に更新した瞬間に失敗」を注入し、completeOperation がエラーになったとき、
    // セッションは DELETING のまま・retirement_operation_id も receiptId も未設定（＝途中までの更新がロールバック）であることを確認。
    // トリガー削除後の再試行では、recoverEffects が前回と同一の副作用を返し（再計算で別物にならない）、完了できることを確認する。
    @Test
    void aFailureAfterRetirementRollsBackTheEntireDeleteAndRetryReusesEffects() {
        var fixture = fixture();
        var operation = fixture.admit(OperationKind.DELETE);
        var effects = fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(operation));
        fixture.jdbc.execute("CREATE TRIGGER l3_delete_failure BEFORE UPDATE ON ma_session FOR EACH ROW"
                + " BEGIN IF NEW.status = 'DELETED' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'l3 injected crash'; END IF; END");
        assertThatThrownBy(() -> fixture.transactions.execute(ignored -> fixture.store.completeOperation("tenant", fixture.session,
                operation.operationId(), "worker", operation.claimGeneration(), true))).hasMessageContaining("l3 injected crash");
        assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("DELETING");
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retirement_operation_id IS NOT NULL", Integer.class)).isZero();
        assertThat(fixture.store.findOperation("tenant", fixture.session, operation.operationId()).orElseThrow().receiptId()).isNull();
        fixture.jdbc.execute("DROP TRIGGER l3_delete_failure");
        assertThat(fixture.transactions.<com.fasterxml.jackson.databind.JsonNode>execute(ignored -> fixture.lifecycle.recoverEffects(operation)))
                .isEqualTo(effects);
        assertThat(fixture.transactions.<Boolean>execute(ignored -> fixture.store.completeOperation("tenant", fixture.session,
                operation.operationId(), "worker", operation.claimGeneration(), true))).isTrue();
        assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retirement_operation_id IS NOT NULL", Integer.class)).isOne();
    }

    /**
     * The lifecycle admission's composition (#13800 R2-3): its plain reads
     * pin the REPEATABLE READ snapshot before the head lock is granted, and
     * a writer commits a revision in between. The idle check must decide on
     * that revision (here a still-pending Turn, so turn_active), never
     * refuse an admission it could have read as workspace_lifecycle_journal_unverified,
     * and never admit over it. Removing the locking rescan turns the direct
     * arm into journal_unverified; removing the head re-verification turns
     * it into a silent admission.
     *
     * 日本語
     * ライフサイクル受付の組み立て（#13800 R2-3）を検証する。受付処理の通常読み取りは、先頭行（head）のロックを
     * 取得する前に REPEATABLE READ のスナップショットを固定してしまい、その間に書き込み側が新しいリビジョンを
     * コミットする。アイドル確認はそのリビジョン（ここではまだ保留中のターンなので turn_active）に基づいて判定
     * しなければならない。workspace_lifecycle_journal_unverified として拒否してもいけないし、無視して受付けてもいけない。
     * ロック付きの再スキャンを外すと直接呼び出し側が journal_unverified になり、先頭行の再検証を外すと
     * 黙って受付けてしまう。
     * 【補足】throughAdmission=true は beginWorkspaceLifecycle 経由、false は requireIdleJournal を直接呼ぶ経路。
     */
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void idleJournalCheckReadsARevisionItsSnapshotCannotSee(boolean throughAdmission) throws Exception {
        var fixture = fixture();
        fixture.jdbc.update("UPDATE ma_session SET tool_profile = ?", WorkspaceToolProfiles.SHELL);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var journal = fixture.transactions.execute(ignored ->
                new ExtensionRecordJournal(store, "tenant", "workspace", fixture.session).open());
        var txManager = new DataSourceTransactionManager(source);
        // Declared rather than inherited: under a server defaulted to READ
        // COMMITTED every statement gets a fresh read view and the snapshot
        // below would see the late revision anyway.
        // 分離レベルは継承せず明示する。サーバーの既定が READ COMMITTED なら各文が新しい読み取りビューを
        // 取得し、下のスナップショットでも遅れて追加したリビジョンが見えてしまう。
        var definition = new DefaultTransactionDefinition();
        definition.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        var snapshot = txManager.getTransaction(definition);
        try {
            // Pin this REPEATABLE READ transaction's read view with a plain
            // consistent read, as the admission's replay and open-operation
            // reads do, before the writer appends behind the head's lock.
            // 書き込み側が先頭行ロックの先で追加する前に、受付の再送・未完了操作の読み取りと同じ通常の
            // 一貫性読み取りで、この REPEATABLE READ トランザクションのビューを固定する。
            fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head"
                    + " WHERE tenant_id = ? AND session_id = ?", Long.class, "tenant", fixture.session);
            commitPendingTurn(fixture, journal);
            // The head's revision is ahead of this transaction's read view.
            // 先頭行のリビジョンは、このトランザクションの読み取りビューより先に進んでいる。
            assertThatThrownBy(() -> {
                if (throughAdmission) {
                    fixture.store.beginWorkspaceLifecycle("tenant", fixture.session, OperationKind.DELETE, "owner",
                            "a".repeat(64), "operation", "digest", true, 2);
                } else {
                    JdbcWorkspaceLifecycleStore.requireIdleJournal(fixture.jdbc, fixture.json,
                            "tenant", fixture.session);
                }
            }).isInstanceOfSatisfying(ManagedAgentException.class, error ->
                    assertThat(error.getCode()).isEqualTo("turn_active"));
        } finally {
            txManager.rollback(snapshot);
        }
    }

    /** A journal that falls short of its own head even when read as committed now fails closed.
     * 現時点のコミット済み状態として読んでも自身の先頭に届かないジャーナルは、安全側で失敗させる。
     */
    @Test
    void idleJournalCheckFailsClosedOnAJournalShortOfItsHead() throws Exception {
        var fixture = fixture();
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        var journal = fixture.transactions.execute(ignored ->
                new ExtensionRecordJournal(store, "tenant", "workspace", fixture.session).open());
        commitPendingTurn(fixture, journal);
        fixture.jdbc.update("UPDATE ma_session_head SET journal_revision = journal_revision + 1"
                + " WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                "tenant", fixture.session);
        assertThatThrownBy(() -> fixture.transactions.executeWithoutResult(ignored ->
                JdbcWorkspaceLifecycleStore.requireIdleJournal(fixture.jdbc, fixture.json, "tenant", fixture.session)))
                .isInstanceOfSatisfying(ManagedAgentException.class, error ->
                        assertThat(error.getCode()).isEqualTo("workspace_lifecycle_journal_unverified"));
    }

    // 【補足】まだ受付されていない（unadmitted）ターンのキャンセル判定が、フェンス済みのジャーナルのスナップショットを使うことを検証する。
    // 送信試行済みのターンに対し、別スレッドがプロンプトのコミットを書き込んだ後でキャンセルを判定する。cut の意味:
    // - accepted-settled: そのターンのプロンプトが受理・確定済み → キャンセル不可（CANCELLING のまま）。
    // - other-settled: 別プロンプトが確定しただけ → このターンは未受理なので CANCELLED になり turn.cancelled イベントが 1 件出る。
    // - accepted-pending: そのターンのプロンプトが受理済みだが保留中 → キャンセル不可。
    // 古いスナップショットのまま判定すると、受理済みのターンを誤ってキャンセル済み扱いにしてしまう危険がある。
    @ParameterizedTest
    @ValueSource(strings = {"accepted-settled", "other-settled", "accepted-pending"})
    void unadmittedCancellationUsesTheFencedJournalSnapshot(String cut) throws Exception {
        var fixture = fixture();
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(fixture.jdbc);
        fixture.transactions.executeWithoutResult(ignored ->
                new ExtensionRecordJournal(store, "tenant", "workspace", fixture.session).open());
        String turn = fixture.transactions.execute(ignored -> fixture.store.insertTurnCommand("tenant", "SUBMIT_TURN",
                "ambiguous-prompt", "digest", fixture.session, List.of(), "payload", "owner").turnId());
        fixture.transactions.execute(ignored -> fixture.store.claimTurn("tenant", fixture.session, turn,
                "dispatch-owner", Duration.ofMinutes(1)));
        fixture.transactions.executeWithoutResult(ignored -> fixture.store.markSubmissionAttempted("tenant", fixture.session,
                turn, "dispatch-owner"));
        fixture.transactions.execute(ignored -> fixture.store.insertCancelCommand("tenant", "CANCEL_TURN",
                "cancel-ambiguous", "digest", fixture.session, turn, "owner"));
        String prompt = "other-settled".equals(cut) ? "other-prompt"
                : fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow().promptId();
        var request = fixture.promptCommit(prompt, !"accepted-pending".equals(cut));
        var manager = new DataSourceTransactionManager(source);
        var definition = new DefaultTransactionDefinition();
        definition.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        var snapshot = manager.getTransaction(definition);
        boolean cancelled;
        try {
            // Match the plain Turn read that pins the cancellation transaction before its head fence.
            // キャンセルのトランザクションが先頭行のフェンスより前にスナップショットを固定する、
            // 通常のターン読み取りに合わせる。
            fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow();
            try (var writer = Executors.newSingleThreadExecutor()) {
                writer.submit(() -> fixture.transactions.executeWithoutResult(ignored -> {
                    store.commit("tenant", fixture.session, "extension-writer-token-0123456789", request);
                    store.sealWriter("tenant", fixture.session, "extension-writer-token-0123456789",
                            new ManagedSessionStoreModels.SealWriterRequest("workspace", "writer-extension", 1));
                })).get(30, TimeUnit.SECONDS);
            }
            assertThat(fixture.jdbc.queryForObject("SELECT MAX(journal_revision) FROM ma_session_journal_tx"
                    + " WHERE tenant_id = ? AND session_id = ?", Long.class, "tenant", fixture.session)).isEqualTo(1L);
            cancelled = fixture.store.cancelUnadmittedTurn("tenant", fixture.session, turn, "dispatch-owner");
            manager.commit(snapshot);
        } catch (Exception | AssertionError failure) {
            if (!snapshot.isCompleted()) {
                manager.rollback(snapshot);
            }
            throw failure;
        }
        boolean expected = "other-settled".equals(cut);
        var result = fixture.store.findTurn("tenant", fixture.session, turn).orElseThrow();
        assertAll(cut,
                () -> assertThat(cancelled).as("cancellation decision").isEqualTo(expected),
                () -> assertThat(result.status()).isEqualTo(expected ? "CANCELLED" : "CANCELLING"),
                () -> assertThat(result.submissionAttempted()).as("submission attempted").isEqualTo(!expected),
                () -> assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE event_type = 'turn.cancelled'",
                        Integer.class)).as("durable cancellation events").isEqualTo(expected ? 1 : 0));
    }

    /** Commits, from another thread and transaction, a revision that leaves a Turn's input pending.
     * 別スレッドの別トランザクションで、ターンの入力を保留状態にするリビジョンをコミットする。
     */
    private static void commitPendingTurn(Fixture fixture, ExtensionRecordJournal journal) throws Exception {
        var templates = ManagedHookRecordContractTest.fixtures().get("templates");
        var data = new ManagedSessionStoreModels.CommitResource("hook-data", "hook-data", 1, 2, sha256("{}"), "e30=");
        ObjectNode registration = templates.get("hook_registration").deepCopy();
        registration.withObject("/catalogRef").put("digest", data.digest());
        var input = new ManagedSessionStoreModels.CommitResource("witness-input", "managed-input", 1, 2,
                sha256("{}"), "e30=");
        var request = journal.requestDomainWithInput("witness-input", "hook_registration", registration,
                List.of(data), "witness-turn", input, "user");
        try (var writer = Executors.newSingleThreadExecutor()) {
            writer.submit(() -> fixture.transactions.executeWithoutResult(ignored -> journal.commit(request)))
                    .get(30, TimeUnit.SECONDS);
        }
    }

    private static String sha256(String value) throws NoSuchAlgorithmException {
        return HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
    }
}
