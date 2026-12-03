package com.alibaba.qwen.code.runtimebroker;
import com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.util.List;

import static com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig.HARNESS;
import static com.alibaba.qwen.code.runtimebroker.persistence.FaultGateRig.SESSION;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** FG4: two Brokers on one database, and a database that goes away.
 * FG4。一つのデータベースを使う二つの Broker と、途中で利用できなくなるデータベースを扱う。
 *
 * 【補足】このファイルの役割: 「fault-gate」タグの障害注入テスト（FG4）。FaultGateRig が実際の Broker を
 * 別プロセス（BrokerProcess）として起動し、Runtime との通信は FaultProxy、DB との通信は TcpRelay を経由させる。
 * これにより「応答を保留する」「DB 接続を切断する」「プロセスを SIGSTOP で凍結する」といった障害を外から注入し、
 * ツール実行記録（ToolExecutionRecord）が二重実行・上書き・誤報告を起こさないことを確かめる。
 * 用語: dispatch lease / claim（操作権）= どの Broker がその実行を担当中かを示す期限付きの所有権。
 * settle（確定）= 実行結果を最終状態として記録すること。
 */
@Tag("fault-gate")
class ConcurrencyStorageFaultGateTest {
    private FaultGateRig rig;

    @BeforeEach
    void openRig() throws Exception {
        rig = FaultGateRig.open();
    }

    // 【補足】各テストごとに新しい障害注入環境（DB・プロキシ・Broker プロセス群）を作り、終了時に破棄する。
    @AfterEach
    void closeRig() throws Exception {
        if (rig != null) {
            rig.close();
        }
    }

    /**
     * A process-level takeover in the spirit of #12477: the dispatching
     * Broker freezes (SIGSTOP) past its dispatch lease, a second Broker
     * adopts the worker and settles the call from evidence, and the stale Broker is then
     * thawed and handed the worker's answer it was still waiting for. That
     * late answer must not overwrite the settled record, and nothing the stale
     * Broker is asked afterwards may reach the Runtime. The unit test for
     * #12477 covers the narrower window between claim and execute, which a
     * signal cannot hit reliably.
     *
     * 日本語
     * #12477 の趣旨に沿った、プロセス単位の引き継ぎ（takeover）の検証。ディスパッチ中の Broker が
     * ディスパッチのリース期限を過ぎても凍結（SIGSTOP）されたままになり、2 つ目の Broker がワーカーを
     * 引き取って証拠（evidence）から呼び出しを確定させる。その後、古い Broker を解凍し、まだ待っていた
     * ワーカーの応答を渡す。この遅れて届いた応答が確定済みの記録を上書きしてはならず、その後古い Broker に
     * 何を要求しても Runtime に到達してはならない。#12477 の単体テストは、claim から execute までの
     * より狭い時間帯を対象とする（シグナルでは確実に狙えない区間のため）。
     *
     * 【補足】手順:
     *   1. stale（古い）と takeover（引き継ぎ）の 2 つの Broker を同じ DB に向けて起動する。
     *   2. stale でツール呼び出しを作成し、Runtime からの execute 応答をプロキシで保留する
     *      （コマンド自体は実行済みで marker ファイルに "ran" が書かれている）。
     *   3. stale を DB 呼び出しの合間で凍結し、ディスパッチリースの失効を待つ。
     *   4. takeover が acquire すると、ワーカーの識別を 2 回検証したうえで記録を SETTLED にする。
     *   5. stale を解凍して保留していた応答を渡しても、記録は SETTLED のまま・バージョンも変わらない。
     *   6. stale への再要求はすべて確定記録から答え、Runtime への通信は 0 回、execute は全体で 1 回だけ。
     */
    @Test
    void aStaleBrokerStaysSilentAfterADispatchTakeover() throws Exception {
        FaultProxy staleProxy = rig.proxy();
        FaultProxy takeoverProxy = rig.proxy();
        TcpRelay staleDatabase = rig.databaseRelay();
        // The held answer must reach the stale Broker as an answer, not as a
        // request timeout, however long the takeover takes on a slow host.
        // 遅いホストで引き継ぎにどれだけ時間がかかっても、保留中の応答は古い Broker
        // にリクエストタイムアウトではなく応答として届く必要がある。
        BrokerProcess stale = rig.broker("stale", staleProxy,
                FaultGateRig.Provisioner.RECOVERABLE, staleDatabase,
                FaultGateRig.WAIT.multipliedBy(2));
        BrokerProcess takeover = rig.broker("takeover", takeoverProxy,
                FaultGateRig.Provisioner.RECOVERABLE);
        assertEquals("READY", stale.warm(HARNESS).object()
                .getString("state"), rig.logs());
        stale.acquire(HARNESS, SESSION).requireOk();
        FaultProxy.Fault answer = staleProxy.schedule("execute",
                FaultProxy.Action.HOLD_RESPONSE);
        FaultGateRig.ToolCall reference = FaultGateRig.shell("call-1",
                "echo ran >> marker");
        String execution = stale.create(HARNESS, SESSION, "key-1", reference)
                .object().getString("executionCallId");
        answer.awaitHeld(FaultGateRig.WAIT);
        assertEquals(List.of("ran"), rig.marker("marker"));

        freezeBetweenDatabaseCalls(stale, staleDatabase);
        rig.awaitDispatchLapse(execution);
        ToolExecutionRecord beforeTakeover = rig.execution(execution);
        takeover.acquire(HARNESS, SESSION).requireOk();
        // Before reuse, the takeover Broker re-proves the worker's identity:
        // once as the provisioner observes it, once as the service adopts it.
        // 引き継ぎ側の Broker は再利用前にワーカーの識別情報を改めて確認する。プロビジョナーによる観測時
        // と、サービスによる引き継ぎ時の 2 回である。
        assertEquals(2, takeoverProxy.count("attest"));
        ToolExecutionRecord settled = rig.execution(execution);
        assertEquals(ToolExecutionRecord.State.SETTLED, settled.getState());
        assertEquals(beforeTakeover.getVersion() + 1, settled.getVersion());
        assertEquals(beforeTakeover.getDispatchOwner(), settled.getDispatchOwner());
        assertEquals(beforeTakeover.getDispatchGeneration(), settled.getDispatchGeneration());
        assertEquals("SETTLED", takeover.create(HARNESS, SESSION, "key-1",
                reference).object().getString("state"));
        long thawed = System.nanoTime();
        stale.resume();

        // The stale Broker gets the answer it was waiting for only now. Its
        // claim cannot overwrite the result committed by the takeover scan.
        // 古い Broker が待っていた応答を受け取るのはこの時点である。古い操作権によって、引き継ぎ時の走査
        // がコミットした結果を上書きすることはできない。
        answer.release(FaultProxy.Action.PASS);
        answer.awaitDelivered(FaultGateRig.WAIT);
        FaultGateRig.hold(() -> rig.execution(execution).getState(),
                ToolExecutionRecord.State.SETTLED::equals,
                Duration.ofSeconds(2), "the settled record");
        assertEquals("ALREADY_SETTLED", takeover.reconcile(HARNESS, SESSION,
                execution).object().getString("outcome"));
        assertEquals("success", settled.getExecutionStatus());

        // Asked again by the same key, to cancel, or to reconcile, the stale
        // Broker answers from the settled record alone.
        // 同じキーで再度要求された場合、キャンセル、照合のいずれについても、古い Broker は確定済みの記録
        // だけに基づいて応答する。
        for (BrokerProcess.Reply reply : List.of(
                stale.create(HARNESS, SESSION, "key-1", reference),
                stale.cancel(HARNESS, SESSION, execution),
                stale.get(HARNESS, SESSION, execution))) {
            assertEquals("SETTLED", reply.object().getString("state"));
        }
        assertEquals("ALREADY_SETTLED", stale.reconcile(HARNESS, SESSION,
                execution).object().getString("outcome"));
        assertEquals(0, staleProxy.countSince(thawed),
                "the stale Broker called its Runtime after the takeover: "
                        + staleProxy.exchanges());
        assertEquals(settled.getVersion(),
                rig.execution(execution).getVersion());
        assertEquals(List.of("ran"), rig.marker("marker"));
        assertEquals(1, staleProxy.count("execute"));
        assertEquals(0, takeoverProxy.count("execute"));
    }

    // 【補足】実行結果をコミットする瞬間に DB が落ちた場合の検証。
    //   1. execute 応答を保留した状態で DB への中継を切断（cut）し、その後で応答を通す。
    //   2. Broker のコミット試行は数回（4 回以下）で止まり、無限リトライしないこと。
    //   3. コミットできなかった結果を「成功」として報告しないこと（get が失敗する）。
    //   4. DB 復旧後も記録は EXECUTING のまま残る（現状は自動再試行がない仕様）。
    //   5. 操作権が失効した後、同じキーの要求で UNKNOWN → reconcile で RESOLVED となり、
    //      Runtime 側の証拠から success で確定する。コマンドは再実行されない（execute 1 回）。
    @Test
    void aDatabaseOutageDuringTheResultCommitNeverSettles()
            throws Exception {
        TcpRelay database = rig.databaseRelay();
        FaultProxy proxy = rig.proxy();
        BrokerProcess broker = rig.broker("broker", proxy,
                FaultGateRig.Provisioner.LOCAL_PROCESS, database);
        assertEquals("READY", broker.warm(HARNESS).object()
                .getString("state"), rig.logs());
        broker.acquire(HARNESS, SESSION).requireOk();
        FaultProxy.Fault answer = proxy.schedule("execute",
                FaultProxy.Action.HOLD_RESPONSE);
        FaultGateRig.ToolCall reference = FaultGateRig.shell("call-1",
                "echo ran >> marker");
        String execution = broker.create(HARNESS, SESSION, "key-1", reference)
                .object().getString("executionCallId");
        answer.awaitHeld(FaultGateRig.WAIT);
        assertEquals(List.of("ran"), rig.marker("marker"));

        database.cut();
        answer.release(FaultProxy.Action.PASS);
        FaultGateRig.await(database::refused, attempts -> attempts > 0,
                "the Broker to try committing the result");
        // The failed commit ends after a few attempts; nothing keeps
        // retrying it in a loop.
        // コミットの失敗は数回の試行で終わり、繰り返し再試行する処理は残らない。
        int attempts = FaultGateRig.settle(database::refused,
                Duration.ofSeconds(3), "commit attempts during the outage");
        assertTrue(attempts <= 4, attempts + " commit attempts");
        // Nor does the Broker report an outcome it could not commit.
        // Broker がコミットできなかった結果を報告することもない。
        assertFalse(broker.get(HARNESS, SESSION, execution).ok());
        database.restore();

        // Today nothing retries the commit once the database is back, so
        // the record waits for the claim to lapse.
        // 現在はデータベースが復旧してもコミットを再試行しないため、記録は操作権の失効を待つ。
        ToolExecutionRecord uncommitted = rig.execution(execution);
        assertEquals(ToolExecutionRecord.State.EXECUTING,
                uncommitted.getState());
        assertNull(uncommitted.getResult());
        assertEquals("EXECUTING", broker.get(HARNESS, SESSION, execution)
                .object().getString("state"));

        // Once the claim lapses, the same key fences the call and the
        // Runtime's evidence settles it; nothing runs it again.
        // 操作権が失効すると、同じキーを使った要求が呼び出しをフェンスし、Runtime の証拠によって確定
        // する。再実行は行わない。
        rig.awaitDispatchLapse(execution);
        assertEquals("UNKNOWN", broker.create(HARNESS, SESSION, "key-1",
                reference).object().getString("state"));
        assertEquals("RESOLVED", broker.reconcile(HARNESS, SESSION,
                execution).object().getString("outcome"));
        ToolExecutionRecord settled = rig.execution(execution);
        assertTrue(settled.isSettled());
        assertEquals("success", settled.getExecutionStatus());
        assertEquals(List.of("ran"), rig.marker("marker"));
        assertEquals(1, proxy.count("execute"));
    }

    /**
     * A Broker frozen inside a database transaction would hold its row locks
     * and wedge the takeover on them, which is not the fault under test.
     * Each repository call opens its own connection, so a relay with no open
     * connection means the Broker is between calls.
     *
     * 日本語
     * DB トランザクションの途中で凍結された Broker は行ロックを保持したままになり、引き継ぎ側がそのロックで
     * 止まってしまう。それは今回検証したい障害ではない。リポジトリ呼び出しはそれぞれ専用の接続を開くので、
     * 中継（relay）に開いた接続が 1 つもなければ、Broker は呼び出しと呼び出しの合間にいると判断できる。
     *
     * 【補足】凍結 → 接続がアイドルか確認 → ダメなら解凍して少し待ち再挑戦、を最大 100 回繰り返す。
     */
    private static void freezeBetweenDatabaseCalls(BrokerProcess broker,
            TcpRelay database) throws InterruptedException {
        for (int attempt = 0; attempt < 100; attempt++) {
            broker.pause();
            if (database.idle()) {
                return;
            }
            broker.resume();
            Thread.sleep(37);
        }
        throw new AssertionError("the Broker never paused between database"
                + " calls");
    }
}
