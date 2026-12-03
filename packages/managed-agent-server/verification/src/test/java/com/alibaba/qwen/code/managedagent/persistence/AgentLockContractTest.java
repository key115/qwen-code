package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.annotation.AnnotationTransactionAttributeSource;
import org.springframework.transaction.interceptor.TransactionInterceptor;

import javax.sql.DataSource;

import java.time.Duration;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: AgentStateStore（セッション・ターン（turn）の状態を DB に保存するストア）の
// 各操作が「どのテーブルの行を、どの順番でロックするか」というロック契約を検証するテスト。
// 親クラス RecoverySettlementStoreTest がセッション 1 件・ターン 1 件を用意し、このクラスは
// StoreLockTrace で発行 SQL を記録して、次の不変条件を確認する:
// - ロック順序は必ず ma_session（root）→ ma_event_stream（stream）→ ma_turn（turn）。
//   全操作で順序を統一しないと、並行処理でデッドロック（deadlock）が起きる。
// - 関連する更新は 1 つのトランザクションにまとまっている。
// - 単一行の CAS（compare-and-swap、条件付き UPDATE）で済む操作は余計なロックを取らない。
// AgentLockContractMySqlIT がこのクラスを継承し、同じテストを実 MySQL で再実行する。
class AgentLockContractTest extends RecoverySettlementStoreTest {
    protected StoreLockTrace trace;
    private AgentStateStore proxy;

    @Override
    protected DataSource dataSource() {
        trace = new StoreLockTrace(super.dataSource());
        return trace;
    }

    // 【補足】親クラスの準備（@BeforeEach）が終わった後に、ストアをトランザクション付きプロキシで包み、
    // 準備段階で記録された SQL を消して、テスト本体の SQL だけを観測できるようにする。
    @BeforeEach
    void proxy() {
        proxy = transactional(store, trace);
        trace.clear();
    }

    // 【補足】Spring コンテナを起動せずに、@Transactional アノテーションを解釈する AOP プロキシを
    // 手組みする。本番では Spring が自動でやることをテスト内で再現し、メソッド呼び出し 1 回が
    // 1 トランザクションになる本番相当の境界でロック順序を検証するため。
    // setProxyTargetClass(true) はインターフェースではなくクラスを継承する CGLIB プロキシを使う指定。
    // <T> はジェネリクスメソッドで、どの型のストアでも包めるようにしている（他のテストからも利用）。
    static <T> T transactional(T target, DataSource source) {
        var beans = new DefaultListableBeanFactory();
        beans.registerSingleton("managedAgentTransactionManager", new DataSourceTransactionManager(source));
        var interceptor = new TransactionInterceptor();
        interceptor.setBeanFactory(beans);
        interceptor.setTransactionAttributeSource(new AnnotationTransactionAttributeSource());
        interceptor.setTransactionManagerBeanName("managedAgentTransactionManager");
        interceptor.afterPropertiesSet();
        var factory = new ProxyFactory(target);
        factory.setProxyTargetClass(true);
        factory.addAdvice(interceptor);
        @SuppressWarnings("unchecked")
        T result = (T) factory.getProxy();
        return result;
    }

    // 【補足】セッションとターンを両方更新する 7 種類の操作（route）それぞれについて、
    // 正しい所有者で呼んだとき「root → stream → turn」の順で FOR UPDATE ロックを取り、
    // 1 トランザクションでコミットされることを検証する。@ParameterizedTest は同じテストを
    // @ValueSource の値ごとに繰り返し実行する JUnit 5 の仕組み。
    @ParameterizedTest
    @ValueSource(strings = {"failure", "bind", "rebind", "recovery", "continuation", "retract", "events"})
    void pairedEntriesKeepTheirExecutedOrder(String route) {
        invoke(route, OWNER);
        trace.assertSessionBeforeTurn(TENANT, sessionId);
        trace.assertOneTransaction(TENANT, sessionId);
        var locks = trace.successful(TENANT, sessionId).stream()
                .filter(event -> event.sql().contains("for update"))
                .map(event -> event.root() ? "root" : event.turn() ? "turn" : "stream").toList();
        assertThat(locks.subList(0, 3)).containsExactly("root", "stream", "turn");
        assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.COMMIT);
    }

    @ParameterizedTest
    @ValueSource(strings = {"failure", "bind", "rebind", "recovery", "continuation", "retract", "events"})
    // 【補足】所有者が違う（リース喪失）ため拒否される場合でも、判定のために同じ順序でロックを取ることを確認する。
    // 拒否経路だけ順序が違うと、成功経路との間でデッドロックが起き得るため。
    void refusalsStillAcquireThePair(String route) {
        try {
            invoke(route, "wrong-owner");
        } catch (IllegalStateException refused) {
            assertThat(refused).hasMessageContaining("lease was lost");
        }
        trace.assertSessionBeforeTurn(TENANT, sessionId);
        trace.assertOneTransaction(TENANT, sessionId);
    }

    private void invoke(String route, String owner) {
        switch (route) {
            case "failure" -> proxy.markTurnFailureRecovery(TENANT, sessionId, turnId, owner, "failure");
            case "bind" -> proxy.bindHarness(TENANT, sessionId, turnId, owner, "boot");
            case "rebind" -> proxy.bindRecoveredHarness(TENANT, sessionId, turnId, owner, null, "boot");
            case "recovery" -> proxy.recordRecoveryAdmission(TENANT, sessionId, turnId, owner,
                    "epoch-original", "epoch-original", "recovered", 2);
            case "continuation" -> proxy.retractContinuationOutput(TENANT, sessionId, turnId, owner, "boot", "epoch-original");
            case "retract" -> proxy.retractHarnessTurnOutput(TENANT, sessionId, turnId, owner, "epoch-original", 1, 2);
            case "events" -> proxy.recordHarnessEvents(TENANT, sessionId, turnId, owner, "epoch-original",
                    List.of(terminal("turn.completed", "COMPLETED")));
            default -> throw new IllegalArgumentException(route);
        }
    }

    // 【補足】記録するイベントが 0 件なら、セッション/ターンの行ロックを一切取らずに即座に返ること。
    @Test
    void emptyBatchNeverReachesThePair() {
        proxy.recordHarnessEvents(TENANT, sessionId, "missing", OWNER, "epoch-original", List.of());
        assertThat(trace.successful(TENANT, sessionId)).noneMatch(event -> event.turn() || event.root());
    }

    @ParameterizedTest
    @ValueSource(strings = {"claim", "renew", "release", "retry", "submission"})
    // 【補足】ターンのリース取得・延長・解放などは ma_turn の 1 行を条件付き UPDATE するだけで完結し、
    // セッション行やイベントストリームをロックしないこと（不要なロック競合を避けるため）。
    void singleRowCasDoesNotAcquirePublicSessionOrStream(String route) {
        jdbc.update("UPDATE ma_turn SET harness_event_epoch = NULL WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", TENANT, sessionId, turnId);
        trace.clear();
        switch (route) {
            case "claim" -> proxy.claimTurn(TENANT, sessionId, turnId, OWNER, Duration.ofMinutes(1));
            case "renew" -> proxy.renewTurn(TENANT, sessionId, turnId, OWNER, Duration.ofMinutes(1));
            case "release" -> proxy.releaseTurnLease(TENANT, sessionId, turnId, OWNER);
            case "retry" -> proxy.scheduleTurnRetry(TENANT, sessionId, turnId, OWNER, 0, false);
            case "submission" -> proxy.markSubmissionAttempted(TENANT, sessionId, turnId, OWNER);
            default -> throw new IllegalArgumentException(route);
        }
        assertThat(trace.successful(TENANT, sessionId)).noneMatch(StoreLockTrace.Event::root)
                .noneMatch(event -> event.sql().contains("ma_event_stream"));
        assertThat(trace.successful(TENANT, sessionId).stream().filter(event -> event.sql().startsWith("update ma_turn ")))
                .hasSize(1);
    }

    @ParameterizedTest
    @ValueSource(strings = {"cancel", "fail", "recovery-blocked"})
    // 【補足】キャンセル/失敗処理が所有者不一致で拒否されるときは、ターン行をロックなしの SELECT で
    // 1 回読むだけで、UPDATE は発行しないこと。
    void terminalCasRejectionsKeepOneSnapshotReadAndNoUpdate(String route) {
        switch (route) {
            case "cancel" -> proxy.cancelBeforeAdmission(TENANT, sessionId, turnId, "wrong-owner");
            case "fail" -> proxy.failTurn(TENANT, sessionId, turnId, "wrong-owner", "failure", "failure");
            case "recovery-blocked" -> assertThat(proxy.failRecoveryBlockedTurn(TENANT, sessionId, turnId, "wrong-owner", "failure")).isFalse();
            default -> throw new IllegalArgumentException(route);
        }
        trace.assertSessionBeforeTurn(TENANT, sessionId);
        assertThat(trace.successful(TENANT, sessionId).stream().filter(StoreLockTrace.Event::turn)).hasSize(1)
                .allMatch(event -> event.sql().startsWith("select ") && !event.sql().contains("for update"));
    }

    // 【補足】対象が存在しないときのエラーの優先順位を検証する:
    // セッションが無い → session_not_found、ターンが無い → turn_not_found、
    // イベントストリームが無い → ターン行に触れる前に "Session stream is unavailable." で失敗する。
    @Test
    void missingRowsAndStreamKeepTheirFailurePriority() {
        assertThatThrownBy(() -> proxy.bindHarness(TENANT, "missing", "missing", OWNER, "boot"))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("session_not_found"));
        assertThatThrownBy(() -> proxy.bindHarness(TENANT, sessionId, "missing", OWNER, "boot"))
                .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("turn_not_found"));
        jdbc.update("DELETE FROM ma_public_event WHERE tenant_id = ? AND session_id = ?", TENANT, sessionId);
        jdbc.update("DELETE FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?", TENANT, sessionId);
        trace.clear();
        assertThatThrownBy(() -> proxy.bindHarness(TENANT, sessionId, "missing", OWNER, "boot"))
                .isInstanceOf(IllegalStateException.class).hasMessage("Session stream is unavailable.");
        assertThat(trace.successful(TENANT, sessionId)).noneMatch(StoreLockTrace.Event::turn);
    }

    // 【補足】呼び出し側が外側でトランザクションを開いている場合、ストアの各操作はそれに参加して
    // 同じ接続を使い、外側のロールバックで一緒に取り消されること（harnessBootId が null のまま）。
    @Test
    void externalRollbackAndInterfaceDefaultCreationUseTheSameConnection() {
        transactions.executeWithoutResult(status -> {
            proxy.insertSessionCommand(TENANT, "CREATE_SESSION", "second", "second", "qwen-code", "1", null, List.of(), null);
            proxy.bindHarness(TENANT, sessionId, turnId, OWNER, "rolled-back");
            status.setRollbackOnly();
        });
        trace.assertSessionBeforeTurn(TENANT, sessionId);
        trace.assertOneTransaction(TENANT, sessionId);
        assertThat(trace.events()).anyMatch(event -> event.phase() == StoreLockTrace.Phase.ROLLBACK);
        assertThat(store.findSession(TENANT, sessionId).orElseThrow().harnessBootId()).isNull();
    }
}
