package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: セッション解放時の「物理ストレージのメンバー登録解除」を検証するテスト。
// 用語:
//   - 論理ストレージ（ma_storage）: テナント＋storage_id で登録された名前。複数のテナント/ID が同じ物理実体を指せる（別名＝alias）
//   - 物理ストレージ所有者（ma_storage_owner）: physical_id ごとの実体。member_count（使用中のセッション数）や mount_state を持つ
//   - セッションの execution_storage_id: そのセッションが実際に使っている物理ストレージ（＝メンバーであることの印）
// completeStoppedSessionRelease()（停止済みセッションの解放完了）が、
//   (a) 自分のセッションの execution_storage_id だけを消し、同じ物理ストレージを使う隣のセッションには触れない
//   (b) 物理所有者の行ロック（FOR UPDATE）を正しい順序で取り、他テナントの走査を妨げない
//   (c) 身元（物理 ID・テナント・所有者行）が一致しない/凍結中（FENCED）なら解放を拒否する
// ことを確認する。verify() は MySQL 版の persistence/JdbcRuntimeBrokerMySqlIT からも呼ばれる。
public class JdbcPhysicalStorageReleaseTest {
    // 【補足】H2 上で verify() の全シナリオを実行する。
    @Test
    void aliasesReleaseOnlyTheirMatchingExecutionMember() throws Exception {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:physical-release-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        verify(source);
    }

    // 【補足】検証シナリオ一覧:
    //   1. verifyCleanupOrdering: 通常/SSH/LOST の 3 パターンで、ロック待ちと後片付けの順序を確認
    //   2. shared: 同じ物理ストレージを隣のセッション（neighbor）と共有（member_count=2）→ 自分の分だけ解除される
    //   3. matched: 通常の解放。物理ストレージの別名登録（2 件）は削除されない
    //   4. frozen: 所有者が FENCED（移行中で凍結）→ 新規バインディング作成もセッション受付も workspace_migrating で拒否
    //   5. mismatched: セッションが別の物理 ID を指している → workspace_close_identity_unverified で拒否、何も消さない
    //   6. missing: 所有者行が無い → 拒否 / 7. wrongScope: 論理ストレージのテナントが違う → 拒否
    //   拒否時は unreleased() で、セッションが RELEASING のまま（解放完了扱いになっていない）ことも確認する。
    public static void verify(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        verifyCleanupOrdering(source, false, false);
        verifyCleanupOrdering(source, false, true);
        verifyCleanupOrdering(source, true, false);
        for (boolean ssh : new boolean[] {false, true}) {
            Fixture shared = new Fixture(source, ssh);
            shared.sessions.findOrCreate(new RuntimeSessionRecord(new RuntimeSession("harness", "neighbor", "bootstrap",
                    shared.binding.getRequest().getScope()), shared.binding.getBindingId(), shared.binding.getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
            shared.execute("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE binding_id = ?", shared.physical,
                    shared.binding.getBindingId().getBytes(StandardCharsets.UTF_8));
            shared.execute("UPDATE ma_storage_owner SET member_count = 2 WHERE physical_id = ?", shared.physical);
            assertEquals(RuntimeSessionRecord.State.RELEASED, shared.release().getState());
            assertNull(shared.text("SELECT execution_storage_id FROM ma_runtime_session WHERE binding_id = ? AND runtime_session_id = 'original'",
                    shared.binding.getBindingId().getBytes(StandardCharsets.UTF_8)));
            assertEquals(shared.physical, shared.text("SELECT execution_storage_id FROM ma_runtime_session WHERE binding_id = ? AND runtime_session_id = 'neighbor'",
                    shared.binding.getBindingId().getBytes(StandardCharsets.UTF_8)));
        }
        // 【補足】シナリオ 3〜7（各 Fixture は新しいテナント ID で独立したデータを作る）。
        Fixture matched = new Fixture(source);
        assertEquals(RuntimeSessionRecord.State.RELEASED, matched.release().getState());
        assertNull(matched.member());
        assertEquals(
                2L,
                matched.scalar(
                        "SELECT COUNT(*) FROM ma_storage WHERE physical_id=?", matched.physical));

        Fixture frozen = new Fixture(source);
        frozen.execute(
                "UPDATE ma_storage_owner SET mount_state='FENCED' WHERE physical_id=?",
                frozen.physical);
        assertEquals(
                "workspace_migrating",
                assertThrows(
                                RuntimeBrokerException.class,
                                () -> frozen.bindings.findOrCreate(frozen.binding.getRequest()))
                        .getCode());
        assertEquals(
                "workspace_migrating",
                assertThrows(
                                RuntimeBrokerException.class,
                                () ->
                                        frozen.bindings.admitSession(
                                                frozen.sessions,
                                                new RuntimeSessionRecord(
                                                        new RuntimeSession(
                                                                "harness",
                                                                "late",
                                                                "bootstrap",
                                                                frozen.binding
                                                                        .getRequest()
                                                                        .getScope()),
                                                        frozen.binding.getBindingId(),
                                                        frozen.binding.getGeneration(),
                                                        RuntimeSessionRecord.State.ACQUIRING,
                                                        0,
                                                        Instant.now())))
                        .getCode());
        assertEquals(
                "second",
                frozen.text(
                        "SELECT storage_id FROM ma_runtime_binding WHERE binding_id=?",
                        frozen.binding.getBindingId().getBytes(StandardCharsets.UTF_8)));
        assertEquals(
                frozen.tenant,
                frozen.text(
                        "SELECT tenant_id FROM ma_runtime_binding WHERE binding_id=?",
                        frozen.binding.getBindingId().getBytes(StandardCharsets.UTF_8)));

        Fixture mismatched = new Fixture(source);
        mismatched.execute("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE binding_id = ?",
                "f".repeat(64), mismatched.binding.getBindingId().getBytes(StandardCharsets.UTF_8));
        assertEquals(
                "workspace_close_identity_unverified",
                assertThrows(RuntimeBrokerException.class, mismatched::release).getCode());
        assertEquals("f".repeat(64), mismatched.member());
        mismatched.unreleased();

        Fixture missing = new Fixture(source);
        missing.execute("DELETE FROM ma_storage_owner WHERE physical_id=?", missing.physical);
        assertThrows(RuntimeBrokerException.class, missing::release);
        missing.unreleased();

        Fixture wrongScope = new Fixture(source);
        wrongScope.execute(
                "UPDATE ma_storage SET tenant_id=? WHERE tenant_id=? AND storage_id=?",
                "other-tenant",
                wrongScope.tenant,
                "second".getBytes(StandardCharsets.UTF_8));
        assertThrows(RuntimeBrokerException.class, wrongScope::release);
        assertEquals(wrongScope.physical, wrongScope.member());
        wrongScope.unreleased();
    }

    // 【補足】解放処理が物理所有者の行ロックを待つ間の振る舞いを検証する。
    // 手順:
    //   (1) lost=true なら、バインディングに喪失の証拠（ジャーナル喪失・書き込み停止）を付けて LOST 経路（releaseLost）を使う
    //   (2) 別接続 holder で所有者行を FOR UPDATE でロックし、トランザクションを開いたままにする
    //   (3) 別スレッドで解放処理を開始。CleanupDataSource が「所有者行のロック要求を発行した」瞬間を通知する
    //   (4) ロック待ちの間でも、holder 側はセッション行を FOR UPDATE NOWAIT（待たずに即ロック）で取得できる
    //       ＝解放処理は所有者行より先にセッション行をロックしていない（ロック順序が所有者→メンバーで統一されている）
    //   (5) 解放処理はまだ終わっていない。holder をコミットすると解放が完了し、execution_storage_id が null になる
    // 無いと困ること: ロック順序が逆だと、所有者を握った別テナントの処理とデッドロックする。
    private static void verifyCleanupOrdering(DataSource source, boolean ssh, boolean lost) throws Exception {
        var observing = new CleanupDataSource(source);
        var fixture = new Fixture(observing, ssh);
        RuntimeBindingRecord cleanup = fixture.binding;
        if (lost) {
            var seed = cleanup.getProvisionSeed();
            var loss = new RuntimeRecoveryEvidence("lost", RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                    "test-reboot", Instant.now(), "original-boot", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                    seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), cleanup.getResourceHandle());
            var stop = new RuntimeRecoveryEvidence("stopped", RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED,
                    "test-reboot", Instant.now(), "original-boot", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                    seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), cleanup.getResourceHandle());
            cleanup = fixture.bindings.compareAndSet(cleanup, cleanup.withRecoveryEvidence(loss, stop, Instant.now()));
            assertNotNull(cleanup);
        }
        var original = cleanup;
        try (var pool = Executors.newSingleThreadExecutor(); var holder = source.getConnection()) {
            holder.setAutoCommit(false);
            try (var lock = holder.prepareStatement("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ? FOR UPDATE")) {
                lock.setString(1, fixture.physical);
                try (var rows = lock.executeQuery()) {
                    assertTrue(rows.next());
                }
            }
            observing.armed = true;
            var pending = pool.submit(() -> {
                if (lost) {
                    com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new ManagedSchemaJdbcTemplate(observing),
                            new DataSourceTransactionManager(observing))).releaseLost(original);
                } else {
                    fixture.release();
                }
            });
            assertTrue(observing.ownerRequested.await(5, TimeUnit.SECONDS));
            // Another tenant holding this physical owner must still be able to scan its members.
            // この物理的な所有者を保持する別のテナントも、引き続き自分のメンバーを走査できる必要がある。
            try (var scan = holder.prepareStatement("SELECT execution_storage_id FROM ma_runtime_session WHERE binding_id = ?"
                    + " AND runtime_generation = ? AND runtime_session_id = ? FOR UPDATE NOWAIT")) {
                scan.setBytes(1, original.getBindingId().getBytes(StandardCharsets.UTF_8));
                scan.setLong(2, original.getGeneration());
                scan.setString(3, fixture.session.getRuntimeSessionId());
                try (var rows = scan.executeQuery()) {
                    assertTrue(rows.next());
                    assertEquals(fixture.physical, rows.getString(1));
                }
            }
            assertFalse(pending.isDone());
            holder.commit();
            pending.get(5, TimeUnit.SECONDS);
        }
        assertNull(fixture.text("SELECT execution_storage_id FROM ma_runtime_session WHERE binding_id = ?",
                original.getBindingId().getBytes(StandardCharsets.UTF_8)));
    }

    // 【補足】本物の DataSource に委譲しつつ、ma_storage_owner を physical_id で FOR UPDATE する SQL の実行を検知するラッパー。
    // armed=true の後にそのクエリが executeQuery されると ownerRequested（CountDownLatch: 待ち合わせ用カウンター）を 0 にし、
    // テストスレッドが「解放処理がロック待ちに入った」ことを知れるようにする。volatile はスレッド間で値を確実に見せるため。
    private static final class CleanupDataSource extends DelegatingDataSource {
        private final CountDownLatch ownerRequested = new CountDownLatch(1);
        private volatile boolean armed;

        public CleanupDataSource(DataSource source) {
            super(source);
        }

        @Override
        public Connection getConnection() throws SQLException {
            var actual = super.getConnection();
            return (Connection) Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {Connection.class},
                    (proxy, method, arguments) -> {
                        try {
                            Object result = method.invoke(actual, arguments);
                            if (result instanceof PreparedStatement statement && arguments[0] instanceof String sql
                                    && sql.contains("FROM ma_storage_owner") && sql.contains("physical_id = ?") && sql.contains("FOR UPDATE")) {
                                return Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {PreparedStatement.class},
                                        (unused, operation, values) -> {
                                            if (armed && operation.getName().equals("executeQuery")) {
                                                ownerRequested.countDown();
                                            }
                                            try {
                                                return operation.invoke(statement, values);
                                            } catch (InvocationTargetException failure) {
                                                throw failure.getCause();
                                            }
                                        });
                            }
                            return result;
                        } catch (InvocationTargetException failure) {
                            throw failure.getCause();
                        }
                    });
        }
    }

    // 【補足】テストデータ一式を作るヘルパー。コンストラクターで次の状態を作る:
    //   1. 同じ物理 ID を指す論理ストレージを 2 つ登録（"first" は別テナント名義、"second" は本テナント）
    //   2. 物理所有者行を READY で作る（名義は "first" 側のテナント）
    //   3. バインディング作成 → 実体検証済み（ssh なら ssh-process・ハンドル v1、それ以外は local-process・v2）
    //   4. セッション "original" を ACQUIRING → READY → RELEASING（解放中）へ
    //   5. バインディングを DRAINING にしてドレイン完了の受領書（drain receipt）を付ける＝「停止済み」状態
    //   6. セッションを物理ストレージのメンバーにし、member_count=1 にする
    // これで release()（completeStoppedSessionRelease）をすぐ呼べる状態になる。
    private static final class Fixture {
        private final DataSource source;
        private final String tenant = UUID.randomUUID().toString();
        private final String physical = WorkspaceTestStorage.key(tenant, "second");
        private final JdbcRuntimeBindingRepository bindings;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final RuntimeBindingRecord binding;
        private final RuntimeSessionRecord session;
        private final String storageKind;

        public Fixture(DataSource source) throws Exception {
            this(source, false);
        }

        public Fixture(DataSource source, boolean ssh) throws Exception {
            this.source = source;
            storageKind = ssh ? "SSH_LOCAL" : "LOCAL";
            bindings =
                    new JdbcRuntimeBindingRepository(
                            source, new AesGcmSecretProtector("release", new byte[32]));
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
            alias(tenant.substring(0, 30) + "-first", "first");
            alias(tenant, "second");
            execute(
                    "INSERT INTO"
                        + " ma_storage_owner(physical_id,storage_kind,tenant_id,storage_id,mount_state)"
                        + " VALUES(?,?,?,?,'READY')",
                    physical,
                    storageKind,
                    tenant.substring(0, 30) + "-first",
                    "first".getBytes(StandardCharsets.UTF_8));
            var scope =
                    new RuntimeScope(
                            tenant,
                            "workspace",
                            "1",
                            "/workspace",
                            WorkspaceExecutionProfile.CAPABILITY_DIGEST,
                            "session");
            var initial =
                    bindings.findOrCreate(
                            new RuntimeProvisionRequest(
                                    scope, "harness", ssh ? "ssh-process" : "local-process", "second"));
            var claim =
                    bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofMinutes(1));
            var seed = claim.getProvisionSeed();
            var lease =
                    new RuntimeLease(
                            seed.getProvisionalRuntimeId(),
                            URI.create("http://127.0.0.1:9999"),
                            seed.getToken(),
                            seed.getLeaseId(),
                            seed.getEpoch());
            var ready =
                    bindings.compareAndSet(
                            claim,
                            claim.withAttestation(
                                    lease,
                                    new RuntimeResourceHandle(
                                            ssh ? "ssh-process" : "local-process",
                                            ssh ? 1 : 2,
                                            Map.of("resource", initial.getBindingId())),
                                    Instant.now(),
                                    Instant.now()));
            ready =
                    bindings.releaseOperation(
                            ready.getBindingId(), "setup", ready.getOperationGeneration());
            var acquired =
                    bindings.admitSession(
                            sessions,
                            new RuntimeSessionRecord(
                                    new RuntimeSession("harness", "original", "bootstrap", scope),
                                    ready.getBindingId(),
                                    ready.getGeneration(),
                                    RuntimeSessionRecord.State.ACQUIRING,
                                    0,
                                    Instant.now()));
            var active =
                    sessions.compareAndSet(
                            acquired,
                            acquired.withState(RuntimeSessionRecord.State.READY, Instant.now()));
            session =
                    sessions.compareAndSet(
                            active,
                            active.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
            claim = bindings.claimOperation(ready.getBindingId(), "stop", Duration.ofMinutes(1));
            var draining =
                    bindings.compareAndSet(
                            claim,
                            claim.withDrainRequested(true, Instant.now())
                                    .withState(
                                            RuntimeBindingRecord.State.DRAINING,
                                            claim.getLease(),
                                            Instant.now()));
            binding =
                    bindings.compareAndSet(
                            draining,
                            draining.withDrainReceipt(
                                    new RuntimeDrainReceipt(
                                            draining.getBindingId(),
                                            draining.getGeneration(),
                                            draining.getProvisionSeed().getProvisionRequestId(),
                                            draining.getResourceHandle(),
                                            Instant.now())));
            execute("UPDATE ma_runtime_session SET execution_storage_id = ? WHERE binding_id = ?",
                    physical, binding.getBindingId().getBytes(StandardCharsets.UTF_8));
            execute("UPDATE ma_storage_owner SET member_count = 1 WHERE physical_id = ?", physical);
        }

        // 【補足】以下は SQL を直接実行する小さなヘルパー群（1 列目の文字列取得 / 件数取得 / 更新）。
        private String text(String sql, Object parameter) throws Exception {
            try (var connection = source.getConnection();
                    var statement = connection.prepareStatement(sql)) {
                statement.setObject(1, parameter);
                try (var rows = statement.executeQuery()) {
                    if (!rows.next()) {
                        throw new IllegalStateException("Missing fixture row");
                    }
                    return rows.getString(1);
                }
            }
        }

        private void alias(String aliasTenant, String storage) throws Exception {
            execute(
                    "INSERT INTO"
                        + " ma_storage(tenant_id,storage_id,physical_id,registration_state,storage_kind,registration_revision,registration_json)"
                        + " VALUES(?,?,?,'REGISTERED',?,1,'{}')",
                    aliasTenant,
                    storage,
                    physical, storageKind);
        }

        // 【補足】テスト対象の処理本体。停止済みバインディング上のセッション解放を完了させる。
        private RuntimeSessionRecord release() {
            return bindings.completeStoppedSessionRelease(sessions, executions, session, binding);
        }

        // 【補足】セッション "original" が現在メンバーになっている物理 ID（解除済みなら null）。
        private String member() throws Exception {
            return text("SELECT execution_storage_id FROM ma_runtime_session WHERE binding_id = ?"
                    + " AND runtime_session_id = 'original'", binding.getBindingId().getBytes(StandardCharsets.UTF_8));
        }

        // 【補足】解放が拒否された場合に、セッションが RELEASING のまま残っていることを確認する。
        private void unreleased() {
            assertEquals(
                    RuntimeSessionRecord.State.RELEASING,
                    sessions.findById(binding.getRequest().getScope(), "original").getState());
        }

        private long scalar(String sql, String key) throws Exception {
            try (var connection = source.getConnection();
                    var statement = connection.prepareStatement(sql)) {
                statement.setString(1, key);
                try (var row = statement.executeQuery()) {
                    assertEquals(true, row.next());
                    return row.getLong(1);
                }
            }
        }

        private void execute(String sql, Object... arguments) throws Exception {
            try (var connection = source.getConnection();
                    var statement = connection.prepareStatement(sql)) {
                for (int index = 0; index < arguments.length; index++) {
                    statement.setObject(index + 1, arguments[index]);
                }
                statement.executeUpdate();
            }
        }
    }
}
