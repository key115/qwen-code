package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ツール実行の「ディスパッチ許可（dispatch admission）」の単体テスト。
// ディスパッチ = Broker が記録済みのツール実行要求（ToolExecutionRecord）を実際にランタイムへ送り出すこと。
// 送り出す直前に RuntimeBindingRepository.authorizeDispatch() が、親であるバインディング・セッション・
// 実行記録の 3 つを同じ DB トランザクション内でロック（SELECT ... FOR UPDATE）して検査し、
// 条件を満たすときだけ実行記録を DISPATCHING → EXECUTING に進める。
// 許可しない例: 所有者（owner）や世代番号が違う、バインディングがドレイン（退避）中、セッションが解放中、キャンセル要求済み。
// 共通の準備（バインディング/セッション/実行記録の作成）は RuntimeRecoveryContract.Fixture を使う。
class RuntimeDispatchAdmissionTest {
    // 【補足】H2 上の JDBC 実装で verify()（許可・拒否の各シナリオ）を一通り検証する。
    @Test
    void jdbcAdmissionUsesTheSameParentSessionAndExecutionTransaction() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:dispatch-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        verify(new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source));
    }

    // 【補足】authorizeDispatch が発行する行ロック（FOR UPDATE）クエリが、
    // binding → session → tool_execution の順に 3 本だけで、それぞれクエリタイムアウト 10 秒が設定されていることを確認する。
    // 無いと困ること: タイムアウトが無いと、他トランザクションがロックを握ったままのとき無期限に待ち続けてしまう。
    // 順序が一定でないとデッドロックの原因になる。
    @Test
    void jdbcDispatchAdmissionCapsTheBindingSessionAndExecutionLockQueries() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:dispatch-timeout-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var queries = new ArrayList<String>();
        var timeouts = new ArrayList<Integer>();
        // 【補足】JDK の動的プロキシ（java.lang.reflect.Proxy）で DataSource → Connection → PreparedStatement を
        // 3 段に包み、" FOR UPDATE" で終わる SQL の executeQuery が呼ばれたときだけ、SQL 文とタイムアウト値を記録する。
        // それ以外の呼び出しは本物のオブジェクトへそのまま委譲する（Mockito 等を使わない軽量な盗聴）。
        var recording = (DataSource) Proxy.newProxyInstance(DataSource.class.getClassLoader(),
                new Class<?>[] {DataSource.class}, (proxy, method, arguments) -> {
                    Object result = invoke(source, method, arguments);
                    if (!(result instanceof Connection connection)) {
                        return result;
                    }
                    return Proxy.newProxyInstance(Connection.class.getClassLoader(),
                            new Class<?>[] {Connection.class}, (connectionProxy, operation, values) -> {
                                Object value = invoke(connection, operation, values);
                                if (!(value instanceof PreparedStatement statement)
                                        || !(values[0] instanceof String sql) || !sql.endsWith(" FOR UPDATE")) {
                                    return value;
                                }
                                return Proxy.newProxyInstance(PreparedStatement.class.getClassLoader(),
                                        new Class<?>[] {PreparedStatement.class}, (statementProxy, call, parameters) -> {
                                            if (call.getName().equals("executeQuery")) {
                                                queries.add(sql);
                                                timeouts.add(statement.getQueryTimeout());
                                            }
                                            return invoke(statement, call, parameters);
                                        });
                            });
                });
        var bindings = new JdbcRuntimeBindingRepository(recording, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(recording);
        var executions = new JdbcToolExecutionRepository(recording);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        var claimed = executions.claimDispatch(fixture.prepare("timeout").getExecutionCallId(), "owner", Duration.ofMinutes(1));
        // 【補足】準備段階（claimDispatch など）で記録されたクエリは対象外なので消し、authorizeDispatch の分だけを見る。
        queries.clear();
        timeouts.clear();
        assertEquals(ToolExecutionRecord.State.EXECUTING, bindings.authorizeDispatch(
                sessions, executions, claimed, "owner", claimed.getDispatchGeneration()).getState());
        assertEquals(3, queries.size());
        assertEquals(List.of("ma_runtime_binding", "ma_runtime_session", "ma_tool_execution"),
                queries.stream().map(sql -> sql.substring(sql.indexOf(" FROM ") + 6).split(" ")[0]).toList());
        assertEquals(List.of(10, 10, 10), timeouts);
    }

    // 【補足】リフレクション呼び出しのヘルパー。Method.invoke は対象メソッドの例外を InvocationTargetException に包むので、
    // 中身（getCause）を取り出して再送出し、プロキシ越しでも元の例外型が呼び出し元に見えるようにする。
    private static Object invoke(Object target, Method method, Object[] arguments) throws Throwable {
        try {
            return method.invoke(target, arguments);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }

    // 【補足】ディスパッチ許可の契約を検証する本体。リポジトリ実装を引数で受け取るので、別実装にも流用できる。
    private static void verify(RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            ToolExecutionRepository executions) {
        // 【補足】シナリオ 1（draining=false/true の 2 回）:
        // (1) 所有者違い（foreign）や世代番号違い（+1）は null（＝許可しない、例外ではない）
        // (2) 正しい所有者・世代なら EXECUTING に進む
        // (3) その後バインディングを「ドレイン要求済み」または「DRAINING 状態」に封印（seal）すると、
        //     遅れて来た実行（late）は runtime_admission_closed で拒否され、記録は DISPATCHING のまま・version も不変
        // (4) 既に許可済みの実行（executing）は封印後も正常に SETTLED まで完了できる（実行中の処理は止めない）
        for (boolean draining : new boolean[] {false, true}) {
            var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
            var prepared = fixture.prepare("call");
            var claimed = executions.claimDispatch(prepared.getExecutionCallId(), "owner", Duration.ofMinutes(1));
            assertNull(bindings.authorizeDispatch(sessions, executions, claimed, "foreign", claimed.getDispatchGeneration()));
            assertNull(bindings.authorizeDispatch(sessions, executions, claimed, "owner", claimed.getDispatchGeneration() + 1));
            var executing = bindings.authorizeDispatch(sessions, executions, claimed, "owner", claimed.getDispatchGeneration());
            assertEquals(ToolExecutionRecord.State.EXECUTING, executing.getState());
            var late = fixture.prepare("late");
            var sealed = draining
                    ? fixture.binding.withState(RuntimeBindingRecord.State.DRAINING, fixture.binding.getLease(), Instant.now())
                    : fixture.binding.withDrainRequested(true, Instant.now());
            assertNotNull(bindings.compareAndSet(fixture.binding, sealed));
            var lateClaim = executions.claimDispatch(late.getExecutionCallId(), "owner", Duration.ofMinutes(1));
            var refusal = assertThrows(RuntimeBrokerException.class, () -> bindings.authorizeDispatch(
                    sessions, executions, lateClaim, "owner", lateClaim.getDispatchGeneration()));
            assertEquals("runtime_admission_closed", refusal.getCode());
            assertEquals(lateClaim.getVersion(), executions.findByExecutionCallId(late.getExecutionCallId()).getVersion());
            assertEquals(ToolExecutionRecord.State.DISPATCHING, executions.findByExecutionCallId(late.getExecutionCallId()).getState());
            assertEquals(ToolExecutionRecord.State.SETTLED, executions.compareAndSet(executing,
                    executing.withResult(Map.of("executionStatus", "success"), 1, Instant.now()),
                    "owner", executing.getDispatchGeneration()).getState());
        }

        // 【補足】シナリオ 2: キャンセル要求済みの実行。古い claim では null（許可せず）、
        // キャンセル意図を持つ記録（intent）を渡すと IllegalArgumentException。状態は DISPATCHING のまま。
        var cancelled = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        var claim = executions.claimDispatch(cancelled.prepare("cancel").getExecutionCallId(), "owner", Duration.ofMinutes(1));
        var intent = executions.requestCancel(claim.getExecutionCallId(), claim.getVersion());
        assertNull(bindings.authorizeDispatch(sessions, executions, claim, "owner", claim.getDispatchGeneration()));
        assertThrows(IllegalArgumentException.class, () -> bindings.authorizeDispatch(
                sessions, executions, intent, "owner", intent.getDispatchGeneration()));
        assertEquals(ToolExecutionRecord.State.DISPATCHING, intent.getState());

        // 【補足】シナリオ 3: 親セッションが RELEASING（解放中）になったら、そのセッションの実行は runtime_admission_closed で拒否。
        var released = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        var old = executions.claimDispatch(released.prepare("session").getExecutionCallId(), "owner", Duration.ofMinutes(1));
        sessions.compareAndSet(released.session, released.session.withState(RuntimeSessionRecord.State.RELEASING, Instant.now()));
        assertEquals("runtime_admission_closed", assertThrows(RuntimeBrokerException.class, () -> bindings.authorizeDispatch(
                sessions, executions, old, "owner", old.getDispatchGeneration())).getCode());
    }
}
