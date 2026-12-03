package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.JdbcChildWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceOperatorRecoveryStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.workspace.runtime.WorkspaceRecoveryContract.Fixture;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.DefaultTransactionStatus;

import javax.sql.DataSource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.sql.Connection;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 本物の MySQL（テストごとに隔離されたスキーマ）上で、JdbcWorkspaceExecutionStore の
// 「ワークスペース実行メンバーシップ（membership）」の排他制御・ロック挙動を検証する統合テスト。
// 用語:
// - メンバーシップ: ランタイムセッション（ma_runtime_session.execution_storage_id）が物理ストレージを使用中であることの記録。
//   物理ストレージごとの所有者行 ma_storage_owner.member_count がその人数を数える。
// - claim / release: メンバーへの参加・離脱。beginRewind / endRewind: ファイルを巻き戻す（rewind）書き込み作業の開始・終了。
// - フェンス（fence）/ 保守（holdForMaintenance）: ストレージ全体を排他的に使う「物理的な操作」。メンバーが居る間は拒否される。
// 検証の観点は主に MySQL InnoDB の行ロックで、performance_schema.data_locks / data_lock_waits を読み、
// 「どのロックで誰が待っているか」「デッドロックが起きないか」を直接確認する（H2 では再現できないため MySQL 専用）。
// 各テストの最後の checkMembers() は、member_count と実際のメンバー数が一致する不変条件（invariant）の確認。
// @Timeout(30): 各テストは 30 秒以内に終わらなければ失敗（ロック待ちで固まった場合の保険）。
@Timeout(30)
class WorkspaceExecutionMembershipMySqlIT {
    private IsolatedManagedSchemaMySqlTestDatabase database;
    private DataSource source;
    private ManagedSchemaJdbcTemplate jdbc;
    private ManagedAgentStore store;
    private JdbcWorkspaceExecutionStore authority;
    private String schema;
    @TempDir
    private Path temp;

    // 【補足】隔離された MySQL スキーマを作り、本番と同じスキーマ定義を流し込み、ストアと実行権限ストア（authority）を組み立てる。
    @BeforeEach
    void setUp() throws Exception {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        source = database.source();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        store = VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        authority = authority(new DataSourceTransactionManager(source));
        schema = jdbc.queryForObject("SELECT DATABASE()", String.class);
    }

    @AfterEach
    void close() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】別トランザクションがテナントの配置ガード行（ma_tenant_guard, runtime_placement）を FOR UPDATE でロックしていても、
    // claim / rewind / release（2 回ずつ呼んで冪等性も確認）が待たされずに 5 秒以内で完了することを検証する。
    // メンバーシップ操作がテナント全体のロックに依存すると、配置処理と互いに詰まってしまうため。
    @Test
    void heldTenantGuardDoesNotBlockMembershipOrRewind() throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var runtime = fixture.runtime("held-guard");
        try (var pool = Executors.newSingleThreadExecutor(); var blocker = lock(
                "SELECT tenant_id FROM ma_tenant_guard WHERE tenant_id = ?"
                        + " AND guard_domain = 'runtime_placement' FOR UPDATE",
                fixture.tenant)) {
            try {
                pool.submit(() -> {
                    authority.claim(fixture.session.workspace(), runtime.session());
                    checkMembers(fixture);
                    authority.claim(fixture.session.workspace(), runtime.session());
                    checkMembers(fixture);
                    authority.beginRewind(fixture.session.workspace(), runtime.session());
                    checkMembers(fixture);
                    authority.endRewind(fixture.session.workspace(), runtime.session());
                    checkMembers(fixture);
                    authority.release(fixture.session.workspace(), runtime.session());
                    authority.release(fixture.session.workspace(), runtime.session());
                    checkMembers(fixture);
                }).get(5, TimeUnit.SECONDS);
            } finally {
                blocker.rollback();
            }
        }
    }

    // 【補足】別々のディレクトリ（同一テナント / 別テナントの両方）への claim を、コミット直前で一時停止（CommitPause）させた状態で
    // ロックを観察する。インデックス idx_ma_runtime_execution_storage へのロックは REC_NOT_GAP（行だけのロック、
    // 範囲ロック gap lock ではない）で、ロック待ちが 0 件であること＝互いに無関係なディレクトリが干渉しないことを確認する。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void distinctDirectoriesDoNotTakeMembershipRangeLocks(boolean sameTenant) throws Exception {
        var first = new Fixture(source, jdbc, store);
        var second = new Fixture(source, jdbc, store, sameTenant ? first.tenant : UUID.randomUUID().toString(),
                "other-workspace", "other-storage");
        var a = first.runtime("a");
        var b = second.runtime("b");
        var pause = new CommitPause(2);
        var paused = authority(pause);
        try (var pool = Executors.newFixedThreadPool(2)) {
            try {
                var left = pool.submit(() -> paused.claim(first.session.workspace(), a.session()));
                var right = pool.submit(() -> paused.claim(second.session.workspace(), b.session()));
                assertThat(pause.reached.await(5, TimeUnit.SECONDS)).isTrue();
                var locks = jdbc.queryForList("SELECT OBJECT_NAME, INDEX_NAME, LOCK_MODE, LOCK_DATA"
                        + " FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = ? AND LOCK_TYPE = 'RECORD'", schema);
                assertThat(locks.stream().filter(row -> "ma_storage_owner".equals(row.get("object_name"))))
                        .hasSizeGreaterThanOrEqualTo(2);
                assertThat(locks.stream().filter(row -> "idx_ma_runtime_execution_storage".equals(row.get("index_name"))))
                        .allSatisfy(row -> assertThat(row.get("lock_mode").toString()).contains("REC_NOT_GAP"));
                assertThat(MySqlLockProbe.lockWaits(jdbc, schema)).isZero();
                org.slf4j.LoggerFactory.getLogger(getClass()).info("Active membership locks: {}", locks);
                pause.resume.countDown();
                left.get(5, TimeUnit.SECONDS);
                right.get(5, TimeUnit.SECONDS);
            } finally {
                pause.resume.countDown();
            }
        }
        checkMembers(first);
        checkMembers(second);
        authority.release(first.session.workspace(), a.session());
        authority.release(second.session.workspace(), b.session());
        checkMembers(first);
        checkMembers(second);
    }

    // 【補足】運用者の復旧準備（WorkspaceOperatorRecoveryStore.prepare）のロック順序を検証する:
    //   1. 別接続で束縛行（ma_runtime_binding）をロックしておく
    //   2. prepare は先にディレクトリ（ma_storage_owner）のロックを取得してから、束縛行の待ちに入る
    //   3. 同時に来た claim は、prepare の後ろでディレクトリのロック待ちになる
    //   4. 束縛行のロックを放すと prepare が成功し、claim は拒否される（OPERATOR_RECOVERY 状態のため）
    // ロック順序が「ディレクトリ → 束縛」で統一されているのでデッドロックは 0 件のまま。
    @Test
    void operatorPreparationLocksTheDirectoryBeforeTheBinding() throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var runtime = fixture.runtime("operator");
        authority.claim(fixture.session.workspace(), runtime.session());
        var prepared = fixture.executions.findOrCreate(ToolExecutionRecord.prepared(UUID.randomUUID().toString(),
                UUID.randomUUID().toString(), runtime.binding().getBindingId(), runtime.binding().getGeneration(),
                fixture.session.sessionId(), runtime.session().getRuntimeSessionId(), "turn", "call", "digest",
                Map.of("sessionId", runtime.session().getRuntimeSessionId(), "promptId", "turn", "callId", "call",
                        "argsDigest", "digest", "runtimeProtocol", 3, "inputDigest", "digest", "dispatchMode", "deferred")));
        var dispatch = fixture.executions.claimDispatch(prepared.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
        assertThat(fixture.executions.compareAndSet(dispatch,
                dispatch.withResult(Map.of("executionStatus", "success", "responseParts", List.of(),
                        "capture", Map.of("captureStatus", "partial", "captureReason", "producer_lost")), 1, Instant.now()),
                "dispatcher", dispatch.getDispatchGeneration())).isNotNull();
        var recovery = new WorkspaceOperatorRecoveryStore(jdbc, new DataSourceTransactionManager(source),
                fixture.bindings, new ObjectMapper());
        var inspection = recovery.inspect(runtime.binding().getBindingId(), runtime.binding().getGeneration());
        long deadlocks = MySqlLockProbe.innodbDeadlocks(jdbc);
        try (var pool = Executors.newFixedThreadPool(2); var blocker = lock(
                "SELECT binding_id FROM ma_runtime_binding WHERE binding_id = ? FOR UPDATE", runtime.binding().getBindingId())) {
            try {
                var prepare = pool.submit(() -> recovery.prepare(runtime.binding().getBindingId(), runtime.binding().getGeneration(),
                        inspection.holderKey(), "operator", "membership-test"));
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "prepare waiting on binding");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM performance_schema.data_locks held"
                        + " JOIN performance_schema.data_lock_waits waits ON held.ENGINE = waits.ENGINE"
                        + " AND held.ENGINE_TRANSACTION_ID = waits.REQUESTING_ENGINE_TRANSACTION_ID"
                        + " WHERE held.OBJECT_SCHEMA = ? AND held.OBJECT_NAME = 'ma_storage_owner'"
                        + " AND held.LOCK_TYPE = 'RECORD' AND held.LOCK_STATUS = 'GRANTED'", Long.class, schema)).isPositive();
                var claim = pool.submit(() -> authority.claim(fixture.session.workspace(), runtime.session()));
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 2, "claim waiting behind prepare");
                org.slf4j.LoggerFactory.getLogger(getClass()).info("{}", MySqlLockProbe.describeLockWaits(jdbc, schema));
                blocker.rollback();
                assertThat(prepare.get(5, TimeUnit.SECONDS)).isNotBlank();
                assertRefused(claim);
            } finally {
                blocker.rollback();
            }
        }
        assertThat(fixture.bindings.findById(runtime.binding().getBindingId()).getState())
                .isEqualTo(RuntimeBindingRecord.State.OPERATOR_RECOVERY);
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc) - deadlocks).isZero();
        checkMembers(fixture);
    }

    // 【補足】コミット直前の claim と、同じストレージへのフェンス / 保守確保が競合した場合、物理的な操作はメンバーシップの
    // コミットを待った上で拒否される。rewind 中も拒否され、release でメンバーが居なくなって初めて成功する。
    @ParameterizedTest
    @ValueSource(strings = {"fence", "maintenance"})
    void committedMembershipRefusesACompetingPhysicalStep(String kind) throws Exception {
        String tenant = UUID.randomUUID().toString();
        Path root = Files.createDirectory(temp.resolve("root")).toRealPath();
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        settings.getRuntimeBroker().setWorkspaceMounts(List.of(new WorkspaceMount(tenant, "storage", root.toString())));
        var guard = new WorkspaceStorageGuard(jdbc, new DataSourceTransactionManager(source), settings, path -> {
            var attributes = Files.readAttributes(path, BasicFileAttributes.class);
            return new StorageIdentityReader.Identity(path.toString(), "test-host", "test-device",
                    attributes.fileKey().toString(), attributes.creationTime().toInstant().toString());
        });
        guard.register(tenant, "storage", UUID.randomUUID().toString());
        var fixture = new Fixture(source, jdbc, store, tenant, "workspace", "storage");
        var runtime = fixture.runtime("physical");
        var children = new JdbcChildWorkspaceStore(jdbc, new DataSourceTransactionManager(source));
        var child = children.claim(children.admit(tenant, fixture.session.sessionId(), UUID.randomUUID().toString(),
                fixture.session.workspace(), System.currentTimeMillis()), "maintenance", System.currentTimeMillis(), 60_000);
        java.util.concurrent.Callable<String> physical = () -> {
            if (kind.equals("fence")) {
                guard.fence(tenant, "storage", 1, UUID.randomUUID().toString());
                return "fenced";
            }
            return authority.holdForMaintenance(fixture.session.workspace(), child.childWorkspaceId(), 1);
        };
        var pause = new CommitPause(1);
        var paused = authority(pause);
        try (var pool = Executors.newFixedThreadPool(2)) {
            try {
                var claim = pool.submit(() -> paused.claim(fixture.session.workspace(), runtime.session()));
                assertThat(pause.reached.await(5, TimeUnit.SECONDS)).isTrue();
                var competing = pool.submit(physical);
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, kind + " waiting for membership");
                pause.resume.countDown();
                claim.get(5, TimeUnit.SECONDS);
                assertRefused(competing);
            } finally {
                pause.resume.countDown();
            }
        }
        checkMembers(fixture);
        authority.beginRewind(fixture.session.workspace(), runtime.session());
        assertThatThrownBy(physical::call).isInstanceOf(RuntimeBrokerException.class);
        authority.release(fixture.session.workspace(), runtime.session());
        checkMembers(fixture);
        assertThat(physical.call()).isNotBlank();
        checkMembers(fixture);
    }

    // 【補足】所有者の beginRewind のトランザクションは短く、その間だけ隣のセッション（同じワークスペースの別セッション）の
    // claim を待たせる。コミット後は隣も参加できる。各セッションの rewind 中フラグは独立して管理され、
    // 片方の endRewind / release が他方のフラグに影響しないことを確認する。
    @Test
    void pendingRewindAllowsANeighborAfterItsShortAdmissionTransaction() throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var owner = fixture.runtime("owner");
        var neighbor = fixture.runtime("neighbor", neighbor(fixture));
        authority.claim(fixture.session.workspace(), owner.session());
        checkMembers(fixture);
        var pause = new CommitPause(1);
        var paused = authority(pause);
        try (var pool = Executors.newFixedThreadPool(2)) {
            try {
                var rewind = pool.submit(() -> paused.beginRewind(fixture.session.workspace(), owner.session()));
                assertThat(pause.reached.await(5, TimeUnit.SECONDS)).isTrue();
                var claim = pool.submit(() -> authority.claim(fixture.session.workspace(), neighbor.session()));
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "claim waiting for rewind");
                pause.resume.countDown();
                rewind.get(5, TimeUnit.SECONDS);
                claim.get(5, TimeUnit.SECONDS);
            } finally {
                pause.resume.countDown();
            }
        }
        checkMembers(fixture);
        authority.assertHeld(fixture.session.workspace(), neighbor.session());
        assertThat(authority.hasPendingRewind(owner.session())).isTrue();
        authority.beginRewind(fixture.session.workspace(), neighbor.session());
        checkMembers(fixture);
        authority.endRewind(fixture.session.workspace(), owner.session());
        assertThat(authority.hasPendingRewind(owner.session())).isFalse();
        assertThat(authority.hasPendingRewind(neighbor.session())).isTrue();
        checkMembers(fixture);
        authority.release(fixture.session.workspace(), owner.session());
        assertThat(authority.hasPendingRewind(neighbor.session())).isTrue();
        authority.release(fixture.session.workspace(), neighbor.session());
        checkMembers(fixture);
    }

    // 【補足】beginRewind と releaseMount（マウントの返却）が同時に起きた場合、必ずどちらか一方だけが勝つ（原子的な調停）。
    // rewind が先なら返却は workspace_writer_unproven で拒否され保持が続く。返却が先なら rewind は workspace_unavailable で拒否される。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void rewindAdmissionAndMountHandbackHaveOneAtomicWinner(boolean rewindFirst) throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var runtime = fixture.runtime("rewind-handback");
        authority.claim(fixture.session.workspace(), runtime.session());
        var pause = new CommitPause(1);
        var paused = authority(pause);
        try (var pool = Executors.newFixedThreadPool(2)) {
            try {
                var first = pool.submit(() -> {
                    if (rewindFirst) {
                        paused.beginRewind(fixture.session.workspace(), runtime.session());
                    } else {
                        paused.releaseMount(fixture.session.workspace(), runtime.session());
                    }
                });
                assertThat(pause.reached.await(5, TimeUnit.SECONDS)).isTrue();
                var second = pool.submit(() -> {
                    if (rewindFirst) {
                        authority.releaseMount(fixture.session.workspace(), runtime.session());
                    } else {
                        authority.beginRewind(fixture.session.workspace(), runtime.session());
                    }
                });
                MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "rewind and handback arbitration");
                pause.resume.countDown();
                first.get(5, TimeUnit.SECONDS);
                assertThatThrownBy(() -> second.get(5, TimeUnit.SECONDS))
                        .hasCauseInstanceOf(RuntimeBrokerException.class)
                        .satisfies(error -> assertThat(((RuntimeBrokerException) error.getCause()).getCode())
                                .isEqualTo(rewindFirst ? "workspace_writer_unproven" : "workspace_unavailable"));
            } finally {
                pause.resume.countDown();
            }
        }
        assertThat(authority.hasPendingRewind(runtime.session())).isEqualTo(rewindFirst);
        assertThat(authority.isHeld(fixture.session.workspace(), runtime.session())).isEqualTo(rewindFirst);
        checkMembers(fixture);
        authority.release(fixture.session.workspace(), runtime.session());
        checkMembers(fixture);
    }

    // 【補足】LOST になった束縛を復旧（recoverLost → releaseLost）すると、その束縛に属するメンバー（original と second）の
    // 保持と rewind 中フラグがすべて解除される一方、別の束縛に属する隣のセッションの状態は保たれることを検証する。
    @Test
    void lostRecoveryClearsAllItsPendingMembersAndPreservesANeighbor() throws Exception {
        var fixture = new Fixture(source, jdbc, store);
        var original = fixture.runtime("original");
        var acquiring = fixture.bindings.admitSession(fixture.sessions, new RuntimeSessionRecord(
                new RuntimeSession(fixture.session.sessionId(), "second-original", "bootstrap", original.session().getSession().getScope()),
                original.binding().getBindingId(), original.binding().getGeneration(), RuntimeSessionRecord.State.ACQUIRING,
                0, Instant.now()));
        var second = fixture.sessions.compareAndSet(acquiring, acquiring.withState(RuntimeSessionRecord.State.READY, Instant.now()));
        var neighbor = fixture.runtime("neighbor", neighbor(fixture));
        for (var member : List.of(original.session(), second, neighbor.session())) {
            authority.claim(fixture.session.workspace(), member);
            authority.beginRewind(fixture.session.workspace(), member);
        }
        checkMembers(fixture);
        var lost = fixture.lose(original.binding());
        var recovered = fixture.bindings.recoverLost(fixture.sessions, fixture.executions, lost);
        authority.releaseLost(recovered);
        for (var member : List.of(original.session(), second)) {
            assertThat(authority.hasPendingRewind(member)).isFalse();
            assertThat(authority.isHeld(fixture.session.workspace(), member)).isFalse();
        }
        assertThat(authority.hasPendingRewind(neighbor.session())).isTrue();
        assertThat(authority.isHeld(fixture.session.workspace(), neighbor.session())).isTrue();
        checkMembers(fixture);
        authority.release(fixture.session.workspace(), neighbor.session());
        checkMembers(fixture);
    }

    // 【補足】同じテナント・ワークスペースに別のセッション（隣人 neighbor）を作成し、そのセッション ID を返す。
    private String neighbor(Fixture fixture) {
        return new org.springframework.transaction.support.TransactionTemplate(new DataSourceTransactionManager(source))
                .execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(fixture.tenant).actorId("actor").idempotencyKey(UUID.randomUUID().toString())
                        .requestDigest("sha256:" + "b".repeat(64)).agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", ".")).build()).sessionId());
    }

    private JdbcWorkspaceExecutionStore authority(DataSourceTransactionManager manager) {
        return VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
    }

    // 【補足】別の DB 接続でトランザクションを開始し、指定した SELECT ... FOR UPDATE で行ロックを保持したまま接続を返す。
    // 呼び出し側は rollback() でロックを解放する。行が見つからなければ接続を閉じて失敗。
    private Connection lock(String sql, String value) throws Exception {
        var connection = source.getConnection();
        try {
            connection.setAutoCommit(false);
            try (var statement = connection.prepareStatement(sql)) {
                statement.setString(1, value);
                try (var rows = statement.executeQuery()) {
                    assertThat(rows.next()).isTrue();
                }
            }
            return connection;
        } catch (Exception | AssertionError error) {
            connection.close();
            throw error;
        }
    }

    // 【補足】不変条件の確認: (1) 所有者行の member_count = 実際にそのストレージを使用中のランタイムセッション数、
    // (2) ストレージを使っていないのに rewind 中のセッションは存在しない。
    private void checkMembers(Fixture fixture) {
        String key = jdbc.queryForObject("SELECT physical_id FROM ma_storage WHERE tenant_id = ? AND storage_id = ?", String.class,
                fixture.tenant, fixture.session.workspace().getStorageId());
        long members = jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE execution_storage_id = ?", Long.class, key);
        assertThat(jdbc.queryForObject("SELECT member_count FROM ma_storage_owner WHERE physical_id = ?", Long.class, key))
                .isEqualTo(members);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_runtime_session WHERE execution_storage_id IS NULL"
                + " AND is_rewind_pending = TRUE", Long.class)).isZero();
    }

    private static void assertRefused(Future<?> result) {
        assertThatThrownBy(() -> result.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(RuntimeBrokerException.class);
    }

    // 【補足】コミット直前で一時停止するトランザクションマネージャー。指定数（writers）のトランザクションが doCommit に到達すると
    // reached が 0 になり、テストが resume を下げるまでコミットを止める。これで「ロックを取ったがまだコミットしていない」
    // 瞬間を作り、他トランザクションがどう待つかを観察できる。
    private final class CommitPause extends DataSourceTransactionManager {
        private final CountDownLatch reached;
        private final CountDownLatch resume = new CountDownLatch(1);

        private CommitPause(int writers) {
            super(WorkspaceExecutionMembershipMySqlIT.this.source);
            reached = new CountDownLatch(writers);
        }

        @Override
        protected void doCommit(DefaultTransactionStatus status) {
            reached.countDown();
            try {
                assertThat(resume.await(5, TimeUnit.SECONDS)).isTrue();
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
            super.doCommit(status);
        }
    }
}
