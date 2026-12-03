package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Runtime バインディング（Session を実際に動かす実行環境＝Runtime との結び付き）の
// 保持期間掃除（retention sweep, JdbcRuntimeRetention.sweep）と、同時にそのバインディングへの「参照」を新規作成する
// 書き込み処理との競合（race condition）を検証するテスト。
// - 掃除は古く使われていないバインディングを削除するが、削除と同時に参照が作られると、存在しないバインディングを
//   指す「宙に浮いた参照（dangling reference）」ができてしまう。これを防ぐのが ManagedRuntimeRetentionGuard。
// - 参照の種類（Reference）ごとに、別スレッドとラッチ（CountDownLatch）で実行順序を強制して競合を再現する。
// 既定は H2。ManagedRuntimeRetentionRaceMySqlIT が dataSource() を差し替えて MySQL でも同じ検証を行う。

import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedRuntimeRetentionGuard;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceOperatorRecoveryStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeRetention;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedRuntimeRetentionRaceTest {
    private static final Instant OLD = Instant.parse("2000-01-01T00:00:00Z");
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】バインディングを参照する 3 種類の書き込みと、その参照が入るテーブル:
    // - PUBLICATION: 出力キャプチャ（ma_output_capture）の公開予約。
    // - HOLDER: ワークスペース実行権の保持者（ma_runtime_session の execution_storage_id）。
    // - OPERATOR: オペレーターによる Hosted Shell 復旧操作（ma_operation の WORKSPACE_OPERATOR_RECOVERY）。
    // Java の enum はコンストラクタとフィールドを持てる（ここでは参照先テーブル名）。
    enum Reference {
        PUBLICATION("ma_output_capture"), HOLDER("ma_runtime_session"),
        OPERATOR("ma_operation");
        final String table;
        Reference(String table) { this.table = table; }
    }

    // 【補足】「掃除トランザクションの開始後にコミットされた参照」を掃除が見落とさないことを検証する。
    // 1. DelegatingDataSource と動的プロキシ（java.lang.reflect.Proxy）で Connection を包み、掃除側が最初に
    //    setAutoCommit(false)（＝トランザクション開始）した直後に割り込む。
    // 2. その時点で分離レベルが READ_COMMITTED であることを確認し、参照テーブルを実際に読んで 0 件のスナップショットを作る。
    //    （REPEATABLE_READ だと後から来たコミットが見えず、参照を見落として削除してしまう。）
    // 3. started を解除 → メインスレッドで参照を書き込み（1 件）、バインディングを退役状態にしてから committed を解除。
    // 4. 掃除は 1 件走査するが、新しい参照が見えるので何も削除しない（バインディングも参照も残る）。
    // try-with-resources の ExecutorService は Java 19+ で AutoCloseable になり、close() で完了を待つ。
    @ParameterizedTest
    @EnumSource(Reference.class)
    void seesReferencesCommittedAfterTheSweepTransactionStarted(Reference reference) throws Exception {
        var fixture = new Fixture(dataSource(), reference);
        var started = new CountDownLatch(1);
        var committed = new CountDownLatch(1);
        var first = new AtomicBoolean(true);
        DataSource observed = new DelegatingDataSource(fixture.source) {
            @Override
            public Connection getConnection() throws SQLException {
                Connection connection = super.getConnection();
                return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(),
                        new Class<?>[] {Connection.class}, (proxy, method, arguments) -> {
                            try {
                                Object result = method.invoke(connection, arguments);
                                if (method.getName().equals("setAutoCommit") && Boolean.FALSE.equals(arguments[0])
                                        && first.compareAndSet(true, false)) {
                                    assertThat(connection.getTransactionIsolation()).isEqualTo(Connection.TRANSACTION_READ_COMMITTED);
                                    // Establish a real table-read snapshot before the writer commits.
                                    // 書き込み側がコミットする前に、実際にテーブルを読み取ってスナップショットを確立
                                    // する。
                                    try (var query = connection.prepareStatement("SELECT COUNT(*) FROM " + reference.table
                                            + (reference == Reference.HOLDER ? " WHERE execution_storage_id IS NOT NULL" : ""));
                                            var rows = query.executeQuery()) {
                                        assertThat(rows.next()).isTrue();
                                        assertThat(rows.getInt(1)).isZero();
                                    }
                                    started.countDown();
                                    await(committed);
                                }
                                return result;
                            } catch (InvocationTargetException error) {
                                throw error.getCause();
                            }
                        });
            }
        };
        try (var pool = Executors.newSingleThreadExecutor()) {
            var sweep = pool.submit(() -> retention(observed, new ManagedRuntimeRetentionGuard()).sweep(Duration.ofDays(30), 100, null));
            try {
                await(started);
                fixture.write.run();
                assertThat(fixture.count(reference.table)).isEqualTo(1);
                // New references are authorized only while live; retirement follows creation.
                // 新しい参照は有効な期間だけ許可される。廃止は作成後に行う。
                fixture.retire();
            } finally {
                committed.countDown();
            }
            var result = sweep.get(5, TimeUnit.SECONDS);
            assertThat(result.bindingsScanned()).isEqualTo(1);
            assertThat(result.bindingsDeleted() + result.sessionsDeleted() + result.executionsDeleted()).isZero();
            assertThat(fixture.bindings.findById(fixture.binding.getBindingId())).isNotNull();
            assertThat(fixture.count(reference.table)).isEqualTo(1);
        }
    }

    // 【補足】逆順のケース: 掃除が先に退役バインディングをロックした後に書き込みが来た場合を検証する。
    // 1. バインディングを退役させ、既存の保持者・参照を外して「削除してよい」状態にする。
    // 2. ReferenceGuard を包み、掃除が bindingReferenced() を呼んだ時点（＝行ロック取得後）で release まで停止させる。
    // 3. その間に別スレッドで書き込みを開始 → 150ms 以内には終わらない（ロック待ちでブロックされる）ことと、
    //    参照がまだ 0 件であることを確認する。
    // 4. 掃除を再開するとバインディングが 1 件削除され、書き込みは参照種別ごとの決まったメッセージで失敗する。
    //    結果としてバインディングも参照も残らない（宙に浮いた参照が作られない）。
    @ParameterizedTest
    @EnumSource(Reference.class)
    void writersCannotCreateDanglingReferencesAfterTheSweepLocksTheRetiredBinding(Reference reference) throws Exception {
        var fixture = new Fixture(dataSource(), reference);
        fixture.retire();
        fixture.jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL, binding_id = NULL,"
                + " runtime_generation = NULL, runtime_session_id = NULL");
        fixture.jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL, is_rewind_pending = FALSE");
        var locked = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var first = new AtomicBoolean(true);
        var guard = new JdbcRuntimeRetention.ReferenceGuard() {
            private final ManagedRuntimeRetentionGuard delegate = new ManagedRuntimeRetentionGuard();
            public boolean bindingReferenced(Connection connection, RuntimeBindingRecord binding) throws SQLException {
                assertThat(connection.getTransactionIsolation()).isEqualTo(Connection.TRANSACTION_READ_COMMITTED);
                if (first.compareAndSet(true, false)) {
                    locked.countDown();
                    await(release);
                }
                return delegate.bindingReferenced(connection, binding);
            }
            public boolean executionReferenced(Connection connection, String call) throws SQLException {
                return delegate.executionReferenced(connection, call);
            }
        };
        try (var pool = Executors.newFixedThreadPool(2)) {
            var sweep = pool.submit(() -> retention(fixture.source, guard).sweep(Duration.ofDays(30), 100, null));
            var entered = new CountDownLatch(1);
            await(locked);
            var writer = pool.submit(() -> {
                entered.countDown();
                try {
                    fixture.write.run();
                    return null;
                } catch (RuntimeException failure) {
                    return failure;
                }
            });
            try {
                await(entered);
                assertThatThrownBy(() -> writer.get(150, TimeUnit.MILLISECONDS)).isInstanceOf(TimeoutException.class);
                assertThat(fixture.count(reference.table)).isZero();
            } finally {
                release.countDown();
            }
            assertThat(sweep.get(5, TimeUnit.SECONDS).bindingsDeleted()).isEqualTo(1);
            String expectedMessage = switch (reference) {
                case PUBLICATION -> "Original Runtime binding is missing";
                case HOLDER -> "Workspace execution authority is unavailable.";
                case OPERATOR -> "Exact Hosted Shell operator recovery is unavailable.";
            };
            assertThat(writer.get(5, TimeUnit.SECONDS)).hasMessage(expectedMessage);
            assertThat(fixture.bindings.findById(fixture.binding.getBindingId())).isNull();
            assertThat(fixture.count(reference.table)).isZero();
        } finally {
            release.countDown();
        }
    }

    // 【補足】既定の DB（H2・MySQL 互換モード）。LOCK_TIMEOUT=10000 でロック待ちを 10 秒まで許し、
    // 2 番目のテストで書き込みが即座に失敗せず「待たされる」ようにしている。MySQL 版 IT がこのメソッドを上書きする。
    DataSource dataSource() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:retention-race-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000");
        return source;
    }

    private static JdbcRuntimeRetention retention(DataSource source, JdbcRuntimeRetention.ReferenceGuard guard) {
        return new JdbcRuntimeRetention(source,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("key", new byte[32])), guard);
    }

    // 【補足】ラッチを最大 5 秒待つ補助メソッド。タイムアウトしたらテスト失敗にしてデッドロックで止まらないようにする。
    private static void await(CountDownLatch latch) {
        try {
            assertThat(latch.await(5, TimeUnit.SECONDS)).isTrue();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(error);
        }
    }

    // 【補足】テスト用の初期データ一式を作るクラス。参照種別ごとに、生きたバインディング（binding）と、
    // そのバインディングへの参照を作る本番コードの書き込み処理（write）を用意する。
    // - PUBLICATION: PublicationJournalFixture で出力公開用のバインディングを作り、write は reserve()。
    // - HOLDER: バインディング → Runtime Session を作り、write はワークスペース実行権の claim()。
    // - OPERATOR: 実行権を claim し、ツール実行（キャプチャが producer_lost で部分的）を終わらせた上で、
    //   write はオペレーター復旧の prepare()。
    private static final class Fixture {
        final DataSource source;
        final JdbcTemplate jdbc;
        final JdbcRuntimeBindingRepository bindings;
        final RuntimeBindingRecord binding;
        final Runnable write;
        final Reference reference;

        Fixture(DataSource source, Reference reference) {
            this.source = source;
            this.reference = reference;
            Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
            jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
            WorkspaceTestStorage.register(jdbc, "tenant", "storage");
            var manager = new DataSourceTransactionManager(source);
            if (reference == Reference.PUBLICATION) {
                var publication = PublicationJournalFixture.create(source);
                bindings = publication.bindings;
                binding = bindings.findById("binding-1");
                write = publication::reserve;
                return;
            }
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("key", new byte[32]));
            var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", "sha256:" + "a".repeat(64), "session");
            var initial = bindings.findOrCreate(new RuntimeProvisionRequest(scope, "harness", "local-process", "storage"));
            var claim = bindings.claimOperation(initial.getBindingId(), "fixture", Duration.ofMinutes(1));
            var seed = claim.getProvisionSeed();
            binding = bindings.compareAndSet(claim, claim.withAttestation(new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:9"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()), // 【補足】接続しないダミー URL（9 番は discard ポート）
                    new RuntimeResourceHandle("local-process", 2, Map.of("fixture", "retention")), Instant.now(), Instant.now()));
            var sessions = new JdbcRuntimeSessionRepository(source);
            var session = bindings.admitSession(sessions, new RuntimeSessionRecord(
                    new RuntimeSession("harness", "session", "bootstrap", scope), binding.getBindingId(), binding.getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now()));
            var context = new ContextBinding("tenant", "workspace", 1, "storage", ".", "context", 1);
            var holders = com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(jdbc, manager));
            if (reference == Reference.HOLDER) {
                write = () -> holders.claim(context, session);
                return;
            }
            holders.claim(context, session);
            var executions = new JdbcToolExecutionRepository(source);
            var execution = executions.findOrCreate(ToolExecutionRecord.prepared("execution", "idempotency", binding.getBindingId(),
                    binding.getGeneration(), "harness", "session", "turn", "call", "digest", Map.of("toolName", "run_shell_command",
                            "sessionId", "session", "promptId", "turn", "callId", "call", "argsDigest", "digest")));
            var dispatch = executions.claimDispatch(execution.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
            executions.compareAndSet(dispatch, dispatch.withResult(Map.of("executionStatus", "success",
                    "capture", Map.of("captureStatus", "partial", "captureReason", "producer_lost")), 1, Instant.now()),
                    "dispatcher", dispatch.getDispatchGeneration());
            var recovery = new WorkspaceOperatorRecoveryStore(jdbc, manager, bindings, JSON);
            String holder = recovery.inspect(binding.getBindingId(), binding.getGeneration()).holderKey();
            write = () -> recovery.prepare(binding.getBindingId(), binding.getGeneration(), holder, "operator", "incident");
        }

        // 【補足】バインディングを「退役済み・十分古い」状態にする: 未完了のツール実行を not_started で確定し、
        // バインディング・スロット・Runtime Session・ツール実行の各行を RELEASED／2000 年の日時に書き換える。
        // これで掃除（保持期間 30 日）の削除対象になる。
        void retire() {
            var executions = new JdbcToolExecutionRepository(source);
            for (var execution : executions.findByBinding(binding.getBindingId(), binding.getGeneration(), null, 100)) {
                if (!execution.isTerminal()) {
                    assertThat(executions.settlePrepared(execution, Map.of("executionStatus", "not_started"), OLD)).isNotNull();
                }
            }
            String receipt = binding.getRequest().isManagedContext() ? JSON.valueToTree(Map.of(
                    "version", 1, "bindingId", binding.getBindingId(), "generation", binding.getGeneration(),
                    "provisionRequestId", binding.getProvisionSeed().getProvisionRequestId(),
                    "handleKind", binding.getResourceHandle().getKind(), "handleVersion", binding.getResourceHandle().getVersion(),
                    "handle", JSON.valueToTree(binding.getResourceHandle().getValue()).toString(), "stoppedAt", OLD.toString())).toString() : null;
            // Age a completed lifecycle; production writers above still perform every reference admission check.
            // 完了済みのライフサイクルを過去のものとして扱う。参照の受付検査はいずれも上記の本番の書き込み
            // 処理で実施する。
            jdbc.update("UPDATE ma_runtime_binding SET binding_state = 'RELEASED', last_active_at = ?, is_drain_requested = TRUE,"
                    + " drain_receipt_json = ?, operation_owner = NULL, operation_lease_until = NULL", Timestamp.from(OLD), receipt);
            jdbc.update("UPDATE ma_runtime_slot SET active_binding_id = NULL");
            jdbc.update("UPDATE ma_runtime_session SET session_state = 'RELEASED', last_active_at = ?", Timestamp.from(OLD));
            jdbc.update("UPDATE ma_tool_execution SET settled_at = ?,"
                    + " dispatch_owner = NULL, dispatch_lease_until = NULL", Timestamp.from(OLD));
            if (reference == Reference.OPERATOR) {
                jdbc.update("UPDATE ma_storage_owner SET holder_id = NULL, binding_id = NULL,"
                        + " runtime_generation = NULL, runtime_session_id = NULL");
                jdbc.update("UPDATE ma_runtime_session SET execution_storage_id = NULL, is_rewind_pending = FALSE");
            }
        }

        // 【補足】参照テーブルの「有効な参照」の件数を数える。テーブルごとに参照ありとみなす条件（WHERE）が異なる。
        long count(String table) {
            String where = switch (table) {
                case "ma_storage_owner" -> " WHERE binding_id IS NOT NULL";
                case "ma_runtime_session" -> " WHERE execution_storage_id IS NOT NULL";
                case "ma_operation" -> " WHERE operation_kind = 'WORKSPACE_OPERATOR_RECOVERY'";
                default -> "";
            };
            return jdbc.queryForObject("SELECT COUNT(*) FROM " + table + where, Long.class);
        }
    }
}
