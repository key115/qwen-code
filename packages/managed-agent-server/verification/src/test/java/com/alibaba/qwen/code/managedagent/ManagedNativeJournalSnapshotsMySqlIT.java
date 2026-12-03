package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: ネイティブジャーナルスナップショット（ManagedNativeJournalSnapshots。Session ジャーナルの
// コミット済み部分を、Harness が再生（replay）に使える不変イメージ＝マニフェスト＋複数ページとして公開する仕組み）を、
// 本物の MySQL（InnoDB）で検証する結合テスト。
// - 親クラス ManagedNativeJournalSnapshotsTest の H2 向けテストをすべて継承して MySQL で再実行し、さらに
//   InnoDB 固有の行ロック・ネクストキーロック（next-key lock）・デッドロックが絡む並行公開のケースを追加している。
// - 親クラスの FaultJdbc（jdbc フィールド）に用意されたフック（afterPage / afterClaim / afterClaimLock）で、
//   処理の途中にラッチやバリアを差し込み、実行順序を強制して競合を再現する。
// - snapshotPins(): スナップショットが保持するリソース参照（owner_kind='NATIVE_SNAPSHOT'）の件数。公開成功で 2（マニフェスト＋ページ）。
// 実行には -Dmysql.url / -Dmysql.user が必要（IsolatedManagedSchemaMySqlTestDatabase がテストごとに専用 DB を作る）。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class ManagedNativeJournalSnapshotsMySqlIT extends ManagedNativeJournalSnapshotsTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】スナップショット構築（ページ読み出し）を 1 ページ目の後で一時停止させ、その間に
    // (1) Writer のリース更新（renewWriter）、(2) 別 Session のジャーナル作成、(3) 同じ Session への新しいコミット が
    // ブロックされずに完了することを確認する（長時間ロックを握らない設計）。
    // 再開後、構築中にジャーナルの先頭（head）が進んでいたので公開は ManagedAgentException で拒否され、参照も残らない。
    @Test
    void buildingAPrefixDoesNotBlockRenewalOrOtherCommitsAndRejectsAChangedHead() throws Exception {
        commitMonitor();
        var request = request("live-build");
        var paused = new java.util.concurrent.CountDownLatch(1);
        var release = new java.util.concurrent.CountDownLatch(1);
        jdbc.pagesBeforePause = 1;
        jdbc.afterPage = () -> {
            paused.countDown();
            try {
                if (!release.await(15, java.util.concurrent.TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Snapshot test was not released");
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(interrupted);
            }
        };
        try (var executor = Executors.newSingleThreadExecutor()) {
            var pending = executor.submit(() -> snapshots.publish("snapshot-tenant", "snapshot-session",
                    "extension-writer-token-0123456789", request));
            try {
                assertThat(paused.await(10, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                var renewed = tx.execute(status -> sessions.renewWriter("snapshot-tenant", "snapshot-session",
                        "extension-writer-token-0123456789", new ManagedSessionStoreModels
                                .RenewWriterRequest("snapshot-workspace", "writer-extension", 1, 60_000L)));
                assertThat(renewed.writerGeneration()).isEqualTo(1);
                tx.executeWithoutResult(status -> new ExtensionRecordJournal(sessions, "snapshot-tenant",
                        "snapshot-workspace", "other-session").open());
                commitNextMonitor();
            } finally {
                release.countDown();
            }
            assertThatThrownBy(() -> pending.get(15, java.util.concurrent.TimeUnit.SECONDS))
                    .hasCauseInstanceOf(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class);
        }
        assertThat(snapshotPins()).isZero();
    }

    // 【補足】CyclicBarrier で 2 スレッドを同時に走らせ、同じスナップショットを同時に公開する。
    // 片方は新規公開（replayed=false）、もう片方は再生（replayed=true）となり、参照は 2 件だけ（二重に作られない）。
    @Test
    void concurrentPublicationOfTheSameIdentityCommitsOnce() throws Exception {
        var request = request("concurrent");
        var start = new CyclicBarrier(2);
        try (var executor = Executors.newFixedThreadPool(2)) {
            java.util.concurrent.Callable<Boolean> publish = () -> {
                start.await(5, java.util.concurrent.TimeUnit.SECONDS);
                return tx.execute(status -> snapshots.publish("snapshot-tenant", "snapshot-session",
                        "extension-writer-token-0123456789", request)).replayed();
            };
            var first = executor.submit(publish);
            var second = executor.submit(publish);
            assertThat(java.util.List.of(first.get(15, java.util.concurrent.TimeUnit.SECONDS),
                    second.get(15, java.util.concurrent.TimeUnit.SECONDS))).containsExactlyInAnyOrder(false, true);
        }
        assertThat(snapshotPins()).isEqualTo(2);
    }

    // 【補足】1 件目がマニフェスト行を取得（claim）した直後に 2 件目が届くケース（lateSecondPublication 参照）。
    // 公開は 1 回だけで、ページがマニフェスト ID の直下に並ぶ前提（requirePagesJustBelowTheManifest）も確認する。
    @Test
    void aSecondPublicationWaitsForTheFirstWithoutLosingADeadlock() throws Exception {
        lateSecondPublication(request("concurrent"));
        assertThat(snapshotPins()).isEqualTo(2);
        requirePagesJustBelowTheManifest(1);
    }

    @Test
    void aLateSecondPublicationOfALongJournalIsNeverRolledBack() throws Exception {
        // Each page the first Build inserts into the gap below the manifest
        // would roll a queued upsert back again, often more times than publish
        // retries. These page keys differ from run to run, so this case shows
        // the realistic shape; the single-page cases are the deterministic
        // witnesses of the cycle.
        // 最初の Build がマニフェストの直下の隙間（gap）にページを挿入するたびに、待機中の upsert がまたロールバック
        // されてしまい、その回数は publish の再試行回数を超えることも多い。ページのキーは実行ごとに変わるので、
        // このケースは現実的な形を示すものであり、この循環を決定的に再現する証拠は 1 ページのケースの方である。
        // 【補足】監視レコードを 30 件コミットして長いジャーナル（ページ多数）を作り、遅れて届いた 2 件目の公開が
        // ロールバックされ続けずに完了することを確認する。
        commitMonitors(30);
        lateSecondPublication(request("long-journal"));
    }

    /**
     * The second publication arrives after the first has claimed the manifest
     * row and before it writes any page; one publishes, the other replays
     * without upserting the row, and no claim is rolled back.
     *
     * 最初の公開がマニフェスト行の処理権を取得してからページを書き込むまでの間に、2 番目の公開が
     * 届く。一方が公開し、もう一方は行を upsert せず再生する。どちらの処理権取得もロールバック
     * しない。
     *
     * 【補足】手順: (1) afterClaim フックで 1 件目を claim 直後に停止し、その時点の分離レベルを記録する。
     * (2) 2 件目を開始し、performance_schema でマニフェスト行のロック待ちに入ったことを確認する。
     * (3) 1 件目を再開 → 1 件目は新規公開、2 件目は再生。デッドロック 0 回、ロック付き読み取り 2 回、upsert 1 回。
     */
    private void lateSecondPublication(ManagedNativeJournalSnapshots.PublishRequest request) throws Exception {
        var claimed = new java.util.concurrent.CountDownLatch(1);
        var release = new java.util.concurrent.CountDownLatch(1);
        var isolation = new java.util.concurrent.atomic.AtomicReference<String>();
        jdbc.afterClaim = () -> {
            claimed.countDown();
            isolation.set(jdbc.queryForObject("SELECT @@transaction_isolation", String.class));
            await(release);
        };
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> publish(request));
            try {
                assertThat(claimed.await(10, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
                var second = executor.submit(() -> publish(request));
                awaitAClaimQueued("the second publication");
                release.countDown();
                assertThat(java.util.List.of(first.get(30, java.util.concurrent.TimeUnit.SECONDS),
                        second.get(30, java.util.concurrent.TimeUnit.SECONDS))).containsExactly(false, true);
            } finally {
                release.countDown();
            }
        }
        assertThat(jdbc.claimDeadlocks).as("claims rolled back by InnoDB").hasValue(0);
        // The level the claim's comment relies on; these outcomes would also
        // hold at REPEATABLE READ, so only this check notices a change to it.
        // 処理権取得についてのコメントが前提とする分離レベルを確認する。これらの結果は REPEATABLE READ
        // でも同じになるため、分離レベルの変更そのものを検出するのはこの検査だけである。
        assertThat(isolation).as("the publication's isolation level").hasValue("READ-COMMITTED");
        assertThat(jdbc.claimReads).as("claim locking reads").hasValue(2);
        assertThat(jdbc.claimUpserts).as("claim upserts").hasValue(1);
    }

    // 【補足】1 件目が claim 直後にクラッシュ（SimulatedCrash）しても、待っていた 2 件目が自分で claim して公開する
    // （replayed=false）。1 件目の失敗に巻き込まれて公開が失われないことの確認。upsert は計 2 回、デッドロック 0 回。
    @Test
    void aPublicationQueuedOnAClaimThatRollsBackPublishesTheSnapshotItself() throws Exception {
        // The first publication fails right after its claim while the second
        // waits on the manifest row; the second's locking read then finds no
        // row, so it claims the snapshot and publishes it.
        // 最初の公開が処理権取得直後に失敗する間、2 番目はマニフェスト行を待つ。その後のロック付き
        // 読み取りで行がないことを確認し、スナップショットの処理権を取得して公開する。
        var request = request("concurrent");
        var claimed = new java.util.concurrent.CountDownLatch(1);
        jdbc.afterClaim = () -> {
            claimed.countDown();
            try {
                awaitAClaimQueued("the second publication");
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(interrupted);
            }
            throw new SimulatedCrash();
        };
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> publish(request));
            assertThat(claimed.await(10, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
            var second = executor.submit(() -> publish(request));
            assertThatThrownBy(() -> first.get(15, java.util.concurrent.TimeUnit.SECONDS))
                    .hasCauseInstanceOf(SimulatedCrash.class);
            assertThat(second.get(15, java.util.concurrent.TimeUnit.SECONDS)).as("whether the second publication replayed")
                    .isFalse();
        }
        assertThat(jdbc.claimReads).as("claim locking reads").hasValue(2);
        assertThat(jdbc.claimUpserts).as("claim upserts").hasValue(2);
        assertThat(jdbc.claimDeadlocks).as("claims rolled back by InnoDB").hasValue(0);
        assertThat(snapshotPins()).isEqualTo(2);
    }

    @Test
    void publicationsThatClaimAtOnceRetryTheOneThatLosesTheDeadlock() throws Exception {
        // Both pass the claim's locking read before either row exists. The
        // first to upsert waits after its claim until the other queues behind
        // it with a next-key lock; its page insert then closes the cycle, and
        // the retried loser waits on the row instead.
        // どちらの行もまだ存在しないうちに、両方が処理権取得のロック付き読み取りを通過する。先に upsert した方は、
        // 処理権取得の後、もう一方がネクストキーロックでその後ろに並ぶまで待つ。続くページ挿入で待ちの循環
        // （デッドロック）が閉じ、負けた方は再試行で今度は行の解放を待つ。
        // 【補足】InnoDB はデッドロックを検出すると片方のトランザクションをロールバックする。
        // 実装はそれを捕まえて再試行するので、最終的に「1 件公開・1 件再生」に収まることを確認する。
        var request = request("concurrent");
        var together = new CyclicBarrier(2);
        jdbc.afterClaim = () -> {
            try {
                awaitAClaimQueued("the other publication's upsert");
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(interrupted);
            }
        };
        jdbc.claimLocksToHook.set(2);
        jdbc.afterClaimLock = () -> {
            try {
                together.await(5, java.util.concurrent.TimeUnit.SECONDS);
            } catch (Exception interrupted) {
                throw new IllegalStateException(interrupted);
            }
        };
        try (var executor = Executors.newFixedThreadPool(2)) {
            var first = executor.submit(() -> publish(request));
            var second = executor.submit(() -> publish(request));
            assertThat(java.util.List.of(first.get(15, java.util.concurrent.TimeUnit.SECONDS),
                    second.get(15, java.util.concurrent.TimeUnit.SECONDS))).containsExactlyInAnyOrder(false, true);
        }
        // Checked first: without the barrier hook on both first reads, or
        // without the page in the manifest's gap, this case is a plain race
        // and the counts below mean nothing. Then only the retried loser's
        // read found the row and skipped the upsert.
        // 最初にこれを確認する。両方の最初の読み取りにバリアのフックが掛かっていないか、マニフェストの隙間に
        // ページが無ければ、このケースはただの競争になり、以下の件数は意味を持たない。そのうえで、再試行した
        // 負けた側の読み取りだけが行を見つけ、upsert を省略したことを確認する。
        assertThat(jdbc.claimReads.get()).as("claim locking reads").isGreaterThanOrEqualTo(2);
        requirePagesJustBelowTheManifest(1);
        assertThat(jdbc.claimReads).as("claim locking reads").hasValue(3);
        assertThat(jdbc.claimUpserts).as("claim upserts").hasValue(2);
        assertThat(jdbc.claimDeadlocks).as("claims rolled back by InnoDB").hasValue(1);
        assertThat(snapshotPins()).isEqualTo(2);
    }

    /**
     * These cases rely on pages falling in the gap just below the manifest id
     * in uk_ma_resource_id: those are the inserts a queued next-key
     * lock blocks. The ids are digests of fixed content, so a change to the
     * fixture or the snapshot id can move them apart.
     *
     * これらのケースは、uk_ma_resource_id 上でページがマニフェスト ID のすぐ下の隙間に入ることを前提にしている。
     * 待機中のネクストキーロックがブロックするのはまさにその挿入である。ID は固定内容のダイジェストなので、
     * フィクスチャやスナップショット ID を変えると両者の位置が離れることがある。
     * 【補足】resource_id 順に並べたとき、マニフェストの直前 count 件がすべてページであることを確認する。
     */
    private void requirePagesJustBelowTheManifest(int count) {
        var kinds = jdbc.queryForList("SELECT kind FROM ma_resource ORDER BY resource_id", String.class);
        int manifest = kinds.indexOf("managed-native-journal-snapshot");
        assertThat(manifest).as("resources below the manifest in key order: %s", kinds).isGreaterThanOrEqualTo(count);
        assertThat(kinds.subList(manifest - count, manifest)).as("the resources just below the manifest: %s", kinds)
                .containsOnly("managed-native-journal-snapshot-page");
    }

    /**
     * Waits until a transaction of this schema queues for a record of the
     * manifest's index, read live from performance_schema rather than from
     * INNODB_TRX, which InnoDB refreshes only every ~100 ms.
     *
     * このスキーマのトランザクションが、マニフェストのインデックス上のレコードを待つ列に並ぶまで待機する。
     * 状態は performance_schema からリアルタイムに読む（INNODB_TRX は約 100ms ごとにしか更新されないため）。
     * 【補足】20ms 間隔でポーリングし、10 秒で諦めて MySqlLockProbe のロック待ち情報付きで失敗させる。
     */
    private void awaitAClaimQueued(String what) throws InterruptedException {
        long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(10);
        while (jdbc.queryForObject("SELECT COUNT(*) FROM performance_schema.data_lock_waits waits"
                + " JOIN performance_schema.data_locks requested ON requested.ENGINE = waits.ENGINE"
                + " AND requested.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID"
                + " WHERE requested.OBJECT_SCHEMA = DATABASE() AND requested.OBJECT_NAME = 'ma_resource'"
                + " AND requested.INDEX_NAME = 'uk_ma_resource_id'", Integer.class) == 0) {
            if (System.nanoTime() > deadline) {
                throw new AssertionError("Timed out waiting for " + what + " to queue on the manifest row; "
                        + MySqlLockProbe.describeLockWaits(jdbc, jdbc.queryForObject("SELECT DATABASE()", String.class)));
            }
            Thread.sleep(20);
        }
    }

    // 【補足】トランザクション内で公開し、再生扱い（既に公開済み）だったかを返す補助メソッド。
    private boolean publish(ManagedNativeJournalSnapshots.PublishRequest request) {
        return tx.execute(status -> snapshots.publish("snapshot-tenant", "snapshot-session",
                "extension-writer-token-0123456789", request)).replayed();
    }

    private static void await(java.util.concurrent.CountDownLatch latch) {
        try {
            if (!latch.await(15, java.util.concurrent.TimeUnit.SECONDS)) {
                throw new IllegalStateException("Snapshot test was not released");
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(interrupted);
        }
    }

    // 【補足】親クラスの DB フックを上書きして、テストごとの使い捨て MySQL データベースを使う。終了後は cleanup() で DROP する。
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
}
