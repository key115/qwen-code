package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;
import org.springframework.jdbc.core.JdbcTemplate;

import javax.sql.DataSource;

import java.time.Duration;
import java.util.ArrayList;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;

// 【補足】このファイルの役割: ExecutionControlTenantGuardsTest（H2 で動く親クラス）のテスト群を、
// 本物の MySQL（IsolatedManagedSchemaMySqlTestDatabase が用意する隔離スキーマ）上で再実行する結合テスト（*IT）。
// dataSource() をオーバーライドして DB だけを差し替えるので、親クラスの全テストがそのまま MySQL で走る。
// さらに MySQL 固有の検証として、InnoDB の行ロック順序が原因のデッドロックが起きないことを、
// MySqlLockProbe.innodbDeadlocks()（InnoDB のデッドロック発生カウンター）の前後差分で確かめる 2 本を追加している。
class ExecutionControlTenantGuardsMySqlIT extends ExecutionControlTenantGuardsTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(database.source());
        return database.source();
    }

    @AfterEach
    void close() {
        if (database != null) {
            database.close();
        }
    }

    /**
     * Dispatch locks the Session root and then its binding. Binding control of
     * the same session-class binding takes placement, the publication guard,
     * the root and then the binding rows. Both lock the root before the
     * binding, so they never close a cycle on one Session. Without a root,
     * a locking read takes only a gap lock and orders nothing, so dispatch
     * keeps the guarded path: their two lookups lock the binding's primary and
     * unique indexes in opposite orders.
     *
     * 日本語
     * ディスパッチは Session のルート行、次にそのバインディング行の順でロックする。同じ session クラスの
     * バインディングに対するバインディング制御は、配置（placement）、公開ガード（publication guard）、
     * ルート、バインディングの各行の順にロックする。どちらもバインディングより先にルートをロックするので、
     * 1 つの Session 上で待機の循環（デッドロック）が生じることはない。ルート行が無い場合、ロック付き読み取りは
     * ギャップロックしか取らず順序付けの役に立たないため、ディスパッチはガード付きの経路を使い続ける。
     * そうしないと、2 つの検索がバインディングの主キーとユニークインデックスを逆の順序でロックしてしまう。
     *
     * 【補足】パラメーター root=true/false でルート行がある場合・無い場合の両方を検証する。
     * CyclicBarrier で 2 スレッドを同時にスタートさせ、片方はディスパッチ許可（authorizeDispatch）を 25 回、
     * もう片方はバインディング操作権の取得・更新・解放を 25 回繰り返す。両方が全回成功し、かつ
     * InnoDB のデッドロック数が増えていないことを確認する。
     */
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {true, false})
    void dispatchBesideBindingControlOfTheSameSessionDoesNotDeadlock(boolean root) throws Exception {
        var fixture = sessionFixture(root);
        int rounds = 25;
        var claims = new ArrayList<ToolExecutionRecord>();
        for (int index = 0; index < rounds; index++) {
            claims.add(executions.claimDispatch(fixture.prepare("call-" + index).getExecutionCallId(), "owner",
                    Duration.ofMinutes(1)));
        }
        // The fixture keeps its provisioning claim; release it so control can claim.
        // テスト環境がプロビジョニングの操作権を保持しているので、制御側が取得できるよう解放する。
        bindings.releaseOperation(fixture.binding.getBindingId(), "recovery", fixture.binding.getOperationGeneration());
        var admin = new JdbcTemplate(source);
        long deadlocks = MySqlLockProbe.innodbDeadlocks(admin);
        var start = new CyclicBarrier(2);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var dispatch = pool.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                int executing = 0;
                for (var claim : claims) {
                    if (bindings.authorizeDispatch(sessions, executions, claim, "owner",
                            claim.getDispatchGeneration()).getState() == ToolExecutionRecord.State.EXECUTING) {
                        executing++;
                    }
                }
                return executing;
            });
            var control = pool.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                int controlled = 0;
                for (int index = 0; index < rounds; index++) {
                    var claimed = bindings.claimOperation(fixture.binding.getBindingId(), "control",
                            Duration.ofMinutes(1));
                    if (claimed != null) {
                        bindings.renewOperation(claimed.getBindingId(), "control",
                                claimed.getOperationGeneration(), Duration.ofMinutes(1));
                        bindings.releaseOperation(claimed.getBindingId(), "control",
                                claimed.getOperationGeneration());
                        controlled++;
                    }
                }
                return controlled;
            });
            assertEquals(rounds, dispatch.get(120, TimeUnit.SECONDS));
            assertEquals(rounds, control.get(120, TimeUnit.SECONDS));
        }
        assertEquals(0, MySqlLockProbe.innodbDeadlocks(admin) - deadlocks);
    }

    /**
     * Placement-free admission locks the Session root, then the binding.
     * Binding control takes the root before the binding behind both guards,
     * and the drain takes the root behind placement, so the three never close
     * a cycle. Once the drain commits, every later admission is refused.
     *
     * 配置ロックを使わない受付はセッションルートからバインディングの順にロックする。
     * バインディング制御は両方のガードを取ってからルート、バインディングと進み、ドレインは配置、
     * ルートの順に取るため、3 者の間に待機の循環はできない。ドレインのコミット後は、その後のすべての
     * 受付を拒否する。
     *
     * 【補足】3 スレッド（受付 / ドレイン / バインディング制御）を同時に走らせる。受付側は 40 回のうち
     * 1/4 の時点でドレイン開始の合図（drainNow）を送る。検証内容:
     *   1. デッドロックが 1 件も増えないこと。
     *   2. 受付結果のリストで、最初の "runtime_admission_closed" より後はすべて拒否であること
     *      （ドレイン後に受付が再開されてしまう抜け穴がないこと）。最初の何回かは受け付けられている（> 0）。
     *   3. 最後に Harness がドレイン中の状態になっていること。
     */
    @org.junit.jupiter.api.Test
    void admissionBesideDrainAndBindingControlOfTheSameSessionDoesNotDeadlock() throws Exception {
        var fixture = sessionFixture(true);
        bindings.releaseOperation(fixture.binding.getBindingId(), "recovery", fixture.binding.getOperationGeneration());
        var admin = new JdbcTemplate(source);
        long deadlocks = MySqlLockProbe.innodbDeadlocks(admin);
        int rounds = 40;
        var start = new CyclicBarrier(3);
        var drainNow = new java.util.concurrent.CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(3)) {
            var admission = pool.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                var outcomes = new ArrayList<String>();
                for (int index = 0; index < rounds; index++) {
                    if (index == rounds / 4) {
                        drainNow.countDown();
                    }
                    try {
                        fixture.prepare("call-" + index);
                        outcomes.add("admitted");
                    } catch (RuntimeBrokerException refused) {
                        outcomes.add(refused.getCode());
                    }
                }
                return outcomes;
            });
            var drain = pool.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                drainNow.await(60, TimeUnit.SECONDS);
                bindings.requestHarnessDrain(fixture.id, fixture.id + "-harness");
                return null;
            });
            var control = pool.submit(() -> {
                start.await(10, TimeUnit.SECONDS);
                for (int index = 0; index < rounds; index++) {
                    var claimed = bindings.claimOperation(fixture.binding.getBindingId(), "control",
                            Duration.ofMinutes(1));
                    if (claimed != null) {
                        bindings.renewOperation(claimed.getBindingId(), "control",
                                claimed.getOperationGeneration(), Duration.ofMinutes(1));
                        bindings.releaseOperation(claimed.getBindingId(), "control",
                                claimed.getOperationGeneration());
                    }
                }
                return null;
            });
            drain.get(120, TimeUnit.SECONDS);
            control.get(120, TimeUnit.SECONDS);
            var outcomes = admission.get(120, TimeUnit.SECONDS);
            int firstClosed = outcomes.indexOf("runtime_admission_closed");
            org.junit.jupiter.api.Assertions.assertTrue(firstClosed > 0, outcomes.toString());
            org.junit.jupiter.api.Assertions.assertTrue(outcomes.subList(firstClosed, rounds).stream()
                    .allMatch("runtime_admission_closed"::equals), outcomes.toString());
        }
        assertEquals(0, MySqlLockProbe.innodbDeadlocks(admin) - deadlocks);
        org.junit.jupiter.api.Assertions.assertTrue(bindings.isHarnessDraining(fixture.id, fixture.id + "-harness"));
    }
}
