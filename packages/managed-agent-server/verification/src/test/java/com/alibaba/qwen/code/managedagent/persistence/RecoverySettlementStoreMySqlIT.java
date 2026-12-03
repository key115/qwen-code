package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.transaction.TransactionDefinition;

import javax.sql.DataSource;

import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: RecoverySettlementStoreTest を MySQL 上で再実行し、さらに MySQL の REPEATABLE READ
// （トランザクション開始後は同じスナップショットを読み続ける分離レベル）でしか起きない「古いスナップショット」問題を検証する。
// H2 ではスナップショット分離の挙動が MySQL と異なるため、これらのケースは MySQL 版にだけある。
class RecoverySettlementStoreMySqlIT extends RecoverySettlementStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }

    // 【補足】「ロック付きの事前読み取り（pre-read）を省いて UPDATE だけで判定すれば良いのでは？」という変更案が
    // 危険であることを示す回帰テスト。手順:
    // 1. 外側のトランザクションで担当者 OWNER をスナップショットとして読む。
    // 2. 別トランザクションで OWNER がリースを手放し、"replacement" が claim してコミットする。
    // 3. 外側のスナップショットでは担当者はまだ OWNER に見える。
    // 4. この状態で "replacement" として cancel / fail / recovery-blocked を呼んでも、現行実装（requireTurn のスナップショット判定）は
    //    何もしない（失敗イベント無し、RUNNING のまま）。
    // 5. 一方「UPDATE 先行」の案だと最新のコミット済み担当者が見えるので 1 行更新できてしまう（= 挙動が変わる）ことを示す。
    // 最後に rollback して、実際の状態は RUNNING・担当者 replacement のままであることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"cancel", "fail", "recovery-blocked"})
    void removingThePreReadWouldChangeAnOldSnapshotOwnerDecision(String route) {
        jdbc.update("UPDATE ma_turn SET harness_event_epoch = NULL, is_submission_attempted = FALSE"
                + " WHERE tenant_id = ? AND session_id = ? AND turn_id = ?", TENANT, sessionId, turnId);
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        transactions.executeWithoutResult(status -> {
            assertThat(turn().dispatchOwner()).isEqualTo(OWNER);
            CompletableFuture.runAsync(() -> transactions.executeWithoutResult(other -> {
                store.releaseTurnLease(TENANT, sessionId, turnId, OWNER);
                assertThat(store.claimTurn(TENANT, sessionId, turnId, "replacement", java.time.Duration.ofMinutes(1))).isPresent();
            })).orTimeout(10, TimeUnit.SECONDS).join();
            assertThat(turn().dispatchOwner()).isEqualTo(OWNER);
            switch (route) {
                case "cancel" -> store.cancelBeforeAdmission(TENANT, sessionId, turnId, "replacement");
                case "fail" -> store.failTurn(TENANT, sessionId, turnId, "replacement", "failure", "failure");
                case "recovery-blocked" -> assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, "replacement", "failure")).isFalse();
                default -> throw new IllegalArgumentException(route);
            }
            assertNoFailureEvent();
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ? AND turn_id = ? FOR UPDATE",
                    String.class, TENANT, sessionId, turnId)).isEqualTo("RUNNING");
            // The proposed UPDATE-first decision sees the committed owner, unlike requireTurn's snapshot.
            // 提案された UPDATE を先に行う判定では、requireTurn のスナップショットと違い、コミットされた
            // 所有者が見える。
            String predicates = route.equals("cancel")
                    ? " AND harness_event_epoch IS NULL AND is_submission_attempted = FALSE"
                    : " AND status IN ('ACCEPTED', 'RUNNING'" + (route.equals("fail") ? ", 'CANCELLING')" : ")");
            assertThat(jdbc.update("UPDATE ma_turn SET status = ? WHERE tenant_id = ? AND session_id = ? AND turn_id = ?"
                    + " AND dispatch_owner = ? AND dispatch_lease_until >= ?" + predicates,
                    route.equals("cancel") ? "CANCELLED" : "FAILED", TENANT, sessionId, turnId, "replacement", System.currentTimeMillis()))
                    .as("candidate would accept a call that the baseline refuses").isEqualTo(1);
            status.setRollbackOnly();
        });
        assertThat(turn().status()).isEqualTo("RUNNING");
        assertThat(turn().dispatchOwner()).isEqualTo("replacement");
    }

    // 【補足】外側のトランザクションのスナップショット取得後に、別スレッドでユーザーのキャンセルがコミットされるケース。
    // スナップショット上は RUNNING に見えても、失敗確定は拒否され、ハーネスからのネイティブなキャンセル終了イベントは
    // 正しく反映されて最終状態が CANCELLED になり、turn.failed は出ないことを確認する。
    // CountDownLatch pinned で「スナップショット確定 → キャンセル実行」の順序を保証している。
    @Test
    void aStaleSnapshotProjectsTheNativeCancellationCommittedMeanwhile() {
        mark();
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        CountDownLatch pinned = new CountDownLatch(1);
        CompletableFuture<Void> cancellation = CompletableFuture.runAsync(() -> {
            try {
                assertThat(pinned.await(10, TimeUnit.SECONDS)).isTrue();
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
            cancel();
        });
        transactions.executeWithoutResult(status -> {
            assertThat(turn().status()).isEqualTo("RUNNING");
            pinned.countDown();
            cancellation.orTimeout(10, TimeUnit.SECONDS).join();
            assertThat(turn().status()).as("the read snapshot predates cancellation").isEqualTo("RUNNING");
            assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, OWNER, "failure"))
                    .isFalse();
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                    List.of(terminal("turn.cancelled", "CANCELLED")));
        });

        assertThat(turn().status()).isEqualTo("CANCELLED");
        assertNoFailureEvent();
    }
}
