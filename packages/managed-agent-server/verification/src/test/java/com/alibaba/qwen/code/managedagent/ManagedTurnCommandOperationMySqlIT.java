package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;

/** The D7-1 operation behaviors on InnoDB, plus the snapshot race H2 cannot stage.
 * InnoDB 上での D7-1 の操作の振る舞いと、H2 では用意できないスナップショットの競合を確認する。
 *
 * 【補足】このファイルの役割: 親クラス ManagedTurnCommandOperationTest（ターン送信・キャンセル等の
 * コマンドを ma_operation / ma_turn テーブルへ記録する操作の単体テスト）を実 MySQL（InnoDB）上で
 * 再実行し、さらに MySQL 固有の並行性の問題を追加で検証する統合テスト（IT）。
 * 用語: Turn（ターン）＝ユーザー入力 1 回に対するエージェントの 1 往復の実行。settle（確定）＝ターン終了時に
 * そのターン宛ての保留中キャンセル等を最終状態（FAILED 等）にすること。
 * 追加検証の主眼は 2 つ:
 *   1. 行ロックの範囲（インデックス選択）が原因で、別セッション同士がお互いを待つデッドロック的な状況にならないこと。
 *   2. REPEATABLE READ の「トランザクション開始時点のスナップショット」が古い場合でも、
 *      ターン終了とキャンセルの競合で取りこぼしが起きないこと（H2 ではこのスナップショット挙動を再現できない）。
 */
class ManagedTurnCommandOperationMySqlIT extends ManagedTurnCommandOperationTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスが使う DataSource を、テストごとの使い捨て MySQL スキーマに差し替える。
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

    /**
     * Two Sessions' settles must not lock each other's pending cancels. With
     * a long settled history on each ended Turn and few pending rows in the
     * table, an unpinned scan prefers a (kind, state) index whose range holds
     * both Sessions' rows, so each settle waits on the other's new cancel.
     *
     * 2 つのセッションの確定処理（settle）が、互いの保留中キャンセルをロックし合ってはならない。
     * 終了済みターンごとに確定済み履歴が大量にあり、テーブル内の保留行が少ないと、インデックスを
     * 固定しない（unpinned）走査は (kind, state) インデックスを選びがちで、その範囲に両セッションの行が
     * 含まれるため、各確定処理が相手の新しいキャンセルを待ってしまう。
     *
     * 【補足】手順:
     *   1. 2 セッションそれぞれに「失敗で終了したターン（確定済みキャンセル 1000 件付き）」と
     *      「実行中のターン」を用意し、ANALYZE TABLE で統計を更新して上記のインデックス選択を誘発する。
     *   2. 各セッションの別スレッドのトランザクションで、実行中ターンへのキャンセル（保留のまま行ロックを保持）を
     *      挿入し、CyclicBarrier で両者が揃うまで待つ。
     *   3. 続けて終了済みターンへのキャンセルを挿入する。これは即座に "turn_already_settled" で確定する
     *      べきで、相手側のロックを待ち続ければ 60 秒のタイムアウトで失敗する。
     */
    @Test
    void settlesInTwoSessionsDoNotLockEachOthersPendingCancels() throws Exception {
        String other = store.insertSessionCommand(TENANT, "CREATE_SESSION",
                "create-other", "digest-other", "qwen-code", null, null,
                List.of(), null).sessionId();
        Map<String, Admission> ended = new HashMap<>();
        Map<String, Admission> running = new HashMap<>();
        for (String session : List.of(sessionId, other)) {
            Admission turn = store.insertTurnCommand(TENANT, "SUBMIT_TURN",
                    session + "-ended", "digest-ended", session, INPUT,
                    "sha256:" + "c".repeat(64), "actor");
            assertThat(store.claimTurn(TENANT, session, turn.turnId(), OWNER,
                    Duration.ofMinutes(1))).isPresent();
            store.failTurn(TENANT, session, turn.turnId(), OWNER,
                    "hosted_harness_unavailable", "gone");
            settledCancels(session, turn.turnId(), 1000);
            ended.put(session, turn);
            running.put(session, store.insertTurnCommand(TENANT,
                    "SUBMIT_TURN", session + "-running", "digest-running",
                    session, INPUT, "sha256:" + "c".repeat(64), "actor"));
        }
        jdbc.execute("ANALYZE TABLE ma_operation");
        var transactions = transactions();
        var pending = new CyclicBarrier(2);
        List<CompletableFuture<Admission>> late = new ArrayList<>();
        for (String session : List.of(sessionId, other)) {
            late.add(CompletableFuture.supplyAsync(() -> transactions.execute(
                    status -> {
                        // A cancel of the running Turn stays pending and
                        // holds its new row until this transaction ends.
                        // 実行中のターンを対象とするキャンセルは保留状態のままで、このトランザクションの終了まで
                        // 新しい行を保持する。
                        assertThat(store.insertCancelCommand(TENANT,
                                "CANCEL_TURN", session + "-cancel-running",
                                "cancel-digest", session,
                                running.get(session).turnId(), "actor")
                                .commandEffect()).isTrue();
                        await(pending);
                        return store.insertCancelCommand(TENANT, "CANCEL_TURN",
                                session + "-cancel-ended", "cancel-digest",
                                session, ended.get(session).turnId(), "actor");
                    })));
        }
        // 【補足】どちらも効果なし（commandEffect=false）で受理され、失敗コードが turn_already_settled であること。
        for (var cancel : late) {
            Admission admission = cancel.orTimeout(60, TimeUnit.SECONDS).join();
            assertThat(admission.commandEffect()).isFalse();
        }
        for (int index = 0; index < late.size(); index++) {
            String session = index == 0 ? sessionId : other;
            assertThat(store.findOperation(TENANT, session,
                    late.get(index).get().operationId()).orElseThrow()
                    .failureCode()).isEqualTo("turn_already_settled");
        }
    }

    /**
     * A Turn's terminal transaction can pin its REPEATABLE READ snapshot
     * before it locks the Session, so a cancel committed in between is
     * invisible to a plain read; the settle must still find and end it.
     *
     * ターンの終端トランザクションがセッションをロックする前に REPEATABLE READ のスナップショットを
     * 確立する場合がある。その間にコミットされたキャンセルは通常の読み取りでは見えないが、
     * 確定処理ではそれを見つけて終了させる必要がある。
     *
     * 【補足】手順: ターン終了側のトランザクションで先に SELECT してスナップショットを固定（pinned）
     * → 別スレッドがキャンセルをコミット → 終了側の通常 SELECT ではキャンセルが見えない（0 件）ことを確認
     * → それでも failTurn がキャンセルを見つけて FAILED / turn_already_settled / 配送 BLOCKED にすることを検証する。
     * 【推測】実装側はロック付き読み取り（current read）で最新行を見る必要があり、それを怠ると
     * キャンセルが永久に保留のまま残る。
     */
    @Test
    void aTurnEndingOnAStaleSnapshotSettlesTheCancelCommittedMeanwhile()
            throws Exception {
        Admission turn = admit("submit-1");
        claim(turn);
        var transactions = transactions();
        var pinned = new CountDownLatch(1);
        CompletableFuture<Admission> cancel = CompletableFuture.supplyAsync(
                () -> {
                    try {
                        assertThat(pinned.await(10, TimeUnit.SECONDS)).isTrue();
                    } catch (InterruptedException error) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(error);
                    }
                    return transactions.execute(status -> cancel("cancel-1",
                            "cancel-digest-1", turn));
                });
        transactions.executeWithoutResult(status -> {
            jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation",
                    Integer.class);
            pinned.countDown();
            cancel.orTimeout(10, TimeUnit.SECONDS).join();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                    + " WHERE operation_kind = 'CANCEL'", Integer.class))
                    .as("the snapshot predates the cancel").isZero();
            store.failTurn(TENANT, sessionId, turn.turnId(), OWNER,
                    "hosted_harness_unavailable", "gone");
        });
        OperationRecord settled = operation(cancel.get().operationId());
        assertThat(settled.state()).isEqualTo("FAILED");
        assertThat(settled.failureCode()).isEqualTo("turn_already_settled");
        assertThat(settled.deliveryState()).isEqualTo("BLOCKED");
    }

    /**
     * The mirror race: a cancel whose snapshot still shows the Turn running
     * after it ended must settle at admission, from the Turn as committed.
     *
     * 逆の競合も検証する。ターンの終了後もキャンセル側のスナップショットには実行中と見えている場合、
     * コミット済みのターンに基づいて受付時に確定しなければならない。
     *
     * 【補足】手順: キャンセル側のトランザクションで先にスナップショットを固定 → 別スレッドがターンを
     * 失敗終了させてコミット → スナップショット上ではまだ RUNNING に見える → その状態でキャンセルを受け付けても、
     * コミット済みの最新状態（終了済み）に基づき受付時点で FAILED / turn_already_settled になることを検証する。
     */
    @Test
    void aCancelAdmittedOnAStaleSnapshotOfAnEndedTurnSettlesAtAdmission() {
        Admission turn = admit("submit-1");
        claim(turn);
        var transactions = transactions();
        Admission cancel = transactions.execute(status -> {
            jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn", Integer.class);
            CompletableFuture.runAsync(() -> transactions.executeWithoutResult(
                    ended -> store.failTurn(TENANT, sessionId, turn.turnId(),
                            OWNER, "hosted_harness_unavailable", "gone")))
                    .orTimeout(10, TimeUnit.SECONDS).join();
            assertThat(jdbc.queryForObject("SELECT status FROM ma_turn"
                    + " WHERE turn_id = ?", String.class, turn.turnId()))
                    .as("the snapshot predates the Turn's end")
                    .isEqualTo("RUNNING");
            return cancel("cancel-1", "cancel-digest-1", turn);
        });
        assertThat(cancel.commandEffect()).isFalse();
        OperationRecord settled = operation(cancel.operationId());
        assertThat(settled.state()).isEqualTo("FAILED");
        assertThat(settled.failureCode()).isEqualTo("turn_already_settled");
    }

    // 【補足】「アクション待ちでターンを一時停止（park）する処理」と「キャンセル」を同時に走らせ、
    // どちらが先にロックを取っても最終状態が CANCELLING（エラーコード・再試行時刻なし）に収束することを検証する。
    // 競合のタイミングは毎回変わるため、新しいセッションで 4 回繰り返して取りこぼしを見つけやすくしている。
    @Test
    void actionParkAndCancelConvergeUnderSessionTurnLocks() throws Exception {
        for (int index = 0; index < 4; index++) {
            sessionId = store.insertSessionCommand(TENANT, "CREATE_SESSION",
                    "create-action-race-" + index, "digest-action-race-" + index,
                    "qwen-code", null, null, List.of(), null).sessionId();
            String raceId = "action-race-" + index;
            Admission turn = actionParkableTurn(raceId);
            String racingSession = sessionId;
            var start = new CyclicBarrier(2);
            var transactions = transactions();
            var parked = CompletableFuture.supplyAsync(() -> {
                await(start);
                return transactions.execute(status -> store.parkTurnForAction(
                        TENANT, racingSession, turn.turnId(), OWNER));
            });
            var cancelled = CompletableFuture.supplyAsync(() -> {
                await(start);
                return transactions.execute(status -> cancel("cancel-" + raceId,
                        "digest-cancel-" + raceId, turn));
            });

            // Either side may win; convergence is the post-state below.
            // どちらが先に成功してもよく、以下の事後状態に収束すればよい。
            parked.orTimeout(30, TimeUnit.SECONDS).join();
            cancelled.orTimeout(30, TimeUnit.SECONDS).join();
            var current = store.findTurn(TENANT, sessionId, turn.turnId()).orElseThrow();
            assertThat(current.status()).isEqualTo("CANCELLING");
            assertThat(current.errorCode()).isNull();
            assertThat(current.retryAfter()).isNull();
        }
    }

    // Snapshot witnesses: the server default must not decide the isolation.
    // スナップショットの検証。分離レベルをサーバーのデフォルト設定に左右されないようにする。
    private TransactionTemplate transactions() {
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(dataSource));
        transactions.setIsolationLevel(
                TransactionDefinition.ISOLATION_REPEATABLE_READ);
        return transactions;
    }

    // 【補足】確定済み（FAILED / turn_already_settled）のキャンセル操作行を count 件まとめて直接 INSERT する。
    // 「確定済み履歴が大量にある」状況を作り、オプティマイザーに問題のインデックスを選ばせるためのデータ準備。
    private void settledCancels(String session, String turnId, int count) {
        jdbc.batchUpdate("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id,"
                        + " operation_id, operation_kind,"
                        + " tenant_id, session_id, target_kind, target_id,"
                        + " request_digest, request_json, state,"
                        + " phase, admission_stage, delivery_state,"
                        + " failure_code, gmt_create, gmt_modified) VALUES"
                        + " (?, 'SESSION', ?, ?, 'CANCEL', ?, ?, 'TURN', ?,"
                        + " 'digest', '{}', 'FAILED', 'FAILED', 'JAVA_DURABLE',"
                        + " 'BLOCKED', 'turn_already_settled', 1, 1)",
                IntStream.range(0, count)
                        .mapToObj(index -> new Object[] {
                                ManagedIdentityRefs.operationRef("CANCEL", TENANT,
                                        "SESSION", session, turnId,
                                        "op_settled_" + index),
                                session, "op_settled_" + index, TENANT,
                                session, turnId})
                        .toList());
    }

    // 【補足】CyclicBarrier.await のチェック例外をラムダ内で扱えるよう非チェック例外に包むヘルパー。
    // 30 秒待っても相手が来なければ失敗させ、テストが無限に止まるのを防ぐ。
    private static void await(CyclicBarrier barrier) {
        try {
            barrier.await(30, TimeUnit.SECONDS);
        } catch (Exception error) {
            throw new IllegalStateException(error);
        }
    }
}
