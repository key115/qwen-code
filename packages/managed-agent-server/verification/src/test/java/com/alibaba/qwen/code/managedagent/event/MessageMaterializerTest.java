package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: MessageMaterializer（event パッケージ）のテスト。
// マテリアライズ（materialize）とは、ジャーナルに溜まったイベントを読み、API で返す会話メッセージ一覧
// （メッセージ投影 projection）へ 1 バッチ（200 件）ずつ反映する処理。
//   - materialize(): スケジューラから定期的に呼ばれる「走査（pass）」。findMaterializationTargets(33) で
//     対象セッションを最大 32 件（TARGET_LIMIT）+ 満杯判定用の 1 件読み、それぞれ materializeNextBatch() する
//   - materializeNotified(): MQ の通知（EventTransportConsumer 経由）で特定セッションだけを即時処理する
// 失敗し続けるセッション（テストでは "poison"。ジャーナルに欠番 gap がある等）が他の正常なセッションを
// 妨げないよう、次の仕組みがある:
//   1. 連続失敗回数（streak）に応じた指数バックオフ: streak が 0,1,2,4,8,... のときだけ再試行（上限 64 以降は 64 回ごと）
//   2. 失敗した対象は deferMaterializationTarget() でキューの末尾へ回す（rotation）
//   3. ログは指数段階ではスタック付き WARN、上限到達時に 1 回だけ目立つ報告、以後は 1 行の WARN
// AgentStateStore はモックで、materializeNextBatch が常に例外を投げるよう設定して失敗を再現する。
class MessageMaterializerTest {
    private static final MaterializationTarget POISON =
            new MaterializationTarget("tenant", "poison");

    // 【補足】失敗し続ける対象が指数バックオフで試行間隔を広げ、失敗のたびに末尾へ回されることを検証する。
    @Test
    void backsOffAndRotatesAFailingTarget() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON));
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);

        // A hard-poisoned target used to head every pass at 10 Hz and starve
        // every healthy session behind it; now it retries on streaks
        // 1, 2, 4, 8, ... and a failed attempt rotates it to the back of
        // the queue. Nine passes attempt on streaks 1, 2, 4 and 8 plus the
        // first look and write one rotation each. The skipped passes write
        // nothing: this single-row window is below TARGET_LIMIT, so the row
        // would be selected again with or without the write.
        // 以前は失敗し続ける対象が毎秒10回の走査で毎回先頭に立ち、後続の正常なセッションが進まなかった。
        // 現在は連続回数が 1、2、4、8、… のときに再試行し、失敗した対象をキューの末尾に回す。
        // 9回の走査では最初の試行に加え、1、2、4、8のときに試行し、それぞれ1回ずつ順序の更新を書く。
        // この1行の範囲は TARGET_LIMIT 未満なので、書いても書かなくても再び選ばれる。
        // 試行を飛ばす走査では何も書かない。
        for (int pass = 0; pass < 9; pass++) {
            materializer.materialize();
        }

        verify(store, times(5)).materializeNextBatch("tenant", "poison",
                200);
        verify(store, times(5)).deferMaterializationTarget("tenant",
                "poison");
    }

    // 【補足】スタックトレース付きのログは指数バックオフの段階（7 回）だけで、上限到達後の定常的な再試行は
    // スタック無しの 1 行 WARN になることを検証する（ログが大量のスタックで埋まらないように）。
    @Test
    void warnsWithTheStackOnlyDuringTheExponentialPhase() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON));
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(MessageMaterializer.class);
        ch.qos.logback.core.read.ListAppender<
                ch.qos.logback.classic.spi.ILoggingEvent> logged =
                        new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        logger.addAppender(logged);
        try {
            // Attempts land on streaks 0, 1, 2, 4, 8, 16, 32, 64 and 128;
            // only the seven exponential ones keep the stack.
            // 試行する連続回数は 0、1、2、4、8、16、32、64、128 で、スタックを記録するのは指数的に間隔を
            // 広げる7回だけである。
            for (int pass = 0; pass < 129; pass++) {
                materializer.materialize();
            }
        } finally {
            logger.detachAppender(logged);
        }

        verify(store, times(9)).materializeNextBatch("tenant", "poison",
                200);
        long stacked = logged.list.stream()
                .filter(event -> event.getThrowableProxy() != null).count();
        assertThat(stacked).isEqualTo(7);
        // The two steady-state attempts still surface, as one-line WARNs.
        // 定常状態の2回の試行も1行の WARN として記録される。
        long steady = logged.list.stream()
                .filter(event -> event.getThrowableProxy() == null)
                .filter(event -> event.getFormattedMessage()
                        .contains("Failed to materialize"))
                .count();
        assertThat(steady).isEqualTo(2);
    }

    // 【補足】連続失敗回数が上限（64）に達した後は、倍々に間隔を広げ続けるのではなく
    // 64 回の走査ごとに 1 回再試行する（剰余による規則）ことを検証する。
    @Test
    void atTheCapRetriesOnceEveryMaxStreakPasses() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON));
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);

        // Attempts land on streaks 0, 1, 2, 4, 8, 16 and 32; the streak
        // reaches the 64 cap after 64 passes.
        // 連続回数 0、1、2、4、8、16、32 で試行し、走査64回で上限の連続回数64に達する。
        for (int pass = 0; pass < 64; pass++) {
            materializer.materialize();
        }
        verify(store, times(7)).materializeNextBatch("tenant", "poison",
                200);

        // At the cap the gate retries once every MAX_BACKOFF_STREAK passes
        // instead of attempting and warning on every pass.
        // 上限では毎回試行して警告を出さず、MAX_BACKOFF_STREAK 回の走査につき1回だけ再試行する。
        for (int pass = 0; pass < 64; pass++) {
            materializer.materialize();
        }
        verify(store, times(8)).materializeNextBatch("tenant", "poison",
                200);
        materializer.materialize();
        verify(store, times(9)).materializeNextBatch("tenant", "poison",
                200);

        // 192 is the first post-cap due streak that is not also a power of
        // two, so it separates the modulo rule from unbounded doubling.
        // 192は上限到達後、2のべき乗にならない最初の再試行対象の連続回数である。これで剰余による規則と
        // 上限なしの倍増を区別できる。
        for (int pass = 0; pass < 64; pass++) {
            materializer.materialize();
        }
        verify(store, times(10)).materializeNextBatch("tenant", "poison",
                200);
    }

    // 【補足】末尾へ回す処理（deferMaterializationTarget）自体が DB 障害（ロック待ち）で失敗しても、
    // 走査全体は中断せず、他の対象（healthy-*）は通常どおり処理されること、満杯判定用の 33 行目には一切触れないこと、
    // 失敗ログは 1 行（スタック無し）であることを検証する。
    @Test
    void aFailingDeferralDegradesOnlyItsOwnTarget() {
        AgentStateStore store = mock(AgentStateStore.class);
        // A saturated window — a 33rd row behind the TARGET_LIMIT rows —
        // with the poisoned row at its head: only then does the skip path
        // rotate, and the faulting first row is the one that must not abort
        // the pass.
        // TARGET_LIMIT 件の後ろに33行目があり、先頭に失敗し続ける対象がある、満杯の範囲を使う。
        // この場合にだけ試行を飛ばす経路でも順序を更新する。先頭行で障害が起きても走査全体を中断しては
        // ならない。
        List<MaterializationTarget> targets = new ArrayList<>();
        targets.add(POISON);
        for (int i = 1; i <= 31; i++) {
            targets.add(new MaterializationTarget("tenant", "healthy-" + i));
        }
        // Row 33 is the saturation probe: the pass derives `saturated` from
        // it but must never work on it — a write would move a row the
        // selection window was only peeking at.
        // 33行目は範囲が満杯か調べるためだけに読む。この行から saturated を求めるが、処理してはなら
        // ない。書き込むと、取得範囲を確認するためにのぞいただけの行を移動してしまう。
        targets.add(new MaterializationTarget("tenant", "probe-32"));
        when(store.findMaterializationTargets(33)).thenReturn(targets);
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        doThrow(new DataAccessResourceFailureException("lock wait"))
                .when(store)
                .deferMaterializationTarget(anyString(), anyString());
        MessageMaterializer materializer = new MessageMaterializer(store);
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(MessageMaterializer.class);
        ch.qos.logback.core.read.ListAppender<
                ch.qos.logback.classic.spi.ILoggingEvent> logged =
                        new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        logger.addAppender(logged);
        try {
            // Four passes: attempts land on streaks 0, 1 and 2, and streak
            // 3 is the first non-due streak, so pass four is the first that
            // exercises the skip-path deferral — under a fault, and in a
            // saturated window so the rotation actually fires. Catching the
            // escape keeps the verdict on the assertions below rather than
            // on which call threw.
            // 4回走査する。連続回数0、1、2が試行対象で、3は初めて試行しない回数なので、4回目の走査で初めて
            // スキップ時の延期を検証する。障害があり、順序の更新も実行される満杯の範囲で試す。
            // 外へ伝わった例外を捕捉し、どの呼び出しが例外を投げたかではなく後続のアサーションで判定する。
            try {
                for (int pass = 0; pass < 4; pass++) {
                    materializer.materialize();
                }
            } catch (RuntimeException escaped) {
                // An unguarded deferral lets the store fault escape the pass.
                // 延期処理を保護しないと、ストア障害の例外が走査の外に漏れる。
            }
        } finally {
            logger.detachAppender(logged);
        }

        // A store fault while deferring must not abort the pass: the tail
        // target is still attempted on every due pass and still rotated on
        // the skipped one — three catch-path rotations plus one skip-path
        // rotation, and the WARNs still name the failing sessions.
        // 延期時のストア障害で走査を中断してはならない。末尾の対象も期限に達した回は毎回試行し、
        // スキップする回は順序を更新する。例外処理からの更新3回とスキップ時の更新1回になり、WARN
        // には失敗したセッション名が残る。
        verify(store, times(3)).materializeNextBatch("tenant", "healthy-31",
                200);
        verify(store, times(4)).deferMaterializationTarget("tenant",
                "healthy-31");
        verify(store, never()).materializeNextBatch(eq("tenant"),
                eq("probe-32"), anyInt());
        verify(store, never()).deferMaterializationTarget("tenant",
                "probe-32");
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel())
                    .isEqualTo(ch.qos.logback.classic.Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("Failed to materialize Managed Agent session")
                    .contains("poison");
        });
        // The rotation failure is logged, and never with a stack: a
        // persistently faulting deferral must not bury the one-line signal
        // at scheduler rate.
        // 順序の更新失敗はスタックなしでログに出す。延期が継続的に失敗しても、スケジューラーの頻度で
        // スタックを出し、1行の診断を埋もれさせない。
        assertThat(logged.list).anySatisfy(event -> {
            assertThat(event.getLevel())
                    .isEqualTo(ch.qos.logback.classic.Level.WARN);
            assertThat(event.getFormattedMessage())
                    .contains("Failed to defer Managed Agent session")
                    .contains("poison");
        });
        assertThat(logged.list.stream()
                .filter(event -> event.getFormattedMessage()
                        .contains("Failed to defer")))
                .allSatisfy(event -> assertThat(event.getThrowableProxy())
                        .isNull());
    }

    // 【補足】候補がちょうど 32 件（後ろに待っている行が無い）場合は、試行を飛ばした走査で末尾へ回す書き込みをしないことを検証する。
    // 無駄な DB 書き込み（ロック）を避けるため。
    @Test
    void anExactlyFullWindowDoesNotRotateOnTheSkipPath() {
        AgentStateStore store = mock(AgentStateStore.class);
        // Exactly TARGET_LIMIT candidates: no row sits behind the window,
        // so the skipped pass's rotation write would move a row that is
        // selected again anyway. Only the failed attempts rotate.
        // 候補がちょうど TARGET_LIMIT 件の場合、範囲の後ろに行はない。スキップ時に順序を更新しても再び選
        // ばれる行が移動するだけなので、実際に失敗した試行のときだけ更新する。
        List<MaterializationTarget> targets = new ArrayList<>();
        targets.add(POISON);
        for (int i = 1; i < 32; i++) {
            targets.add(new MaterializationTarget("tenant", "healthy-" + i));
        }
        when(store.findMaterializationTargets(33)).thenReturn(targets);
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);

        // Four passes: attempts land on streaks 0, 1 and 2, and pass four
        // is the skipped one.
        // 走査は4回。連続回数0、1、2で試行し、4回目の走査では試行を飛ばす。
        for (int pass = 0; pass < 4; pass++) {
            materializer.materialize();
        }

        verify(store, times(3)).materializeNextBatch("tenant", "healthy-31",
                200);
        verify(store, times(3)).deferMaterializationTarget("tenant",
                "healthy-31");
    }

    // 【補足】一度成功したら連続失敗回数がリセットされ、次の失敗は最初からバックオフし直すことを検証する。
    @Test
    void clearsTheStreakAfterASuccess() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON));
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"))
                .thenThrow(new IllegalStateException("gap"))
                .thenThrow(new IllegalStateException("gap"))
                .thenReturn(new MaterializationResult(true, 1L))
                .thenThrow(new IllegalStateException("gap"))
                .thenReturn(new MaterializationResult(true, 2L));
        MessageMaterializer materializer = new MessageMaterializer(store);

        // Seven passes: fail on 1-3, pass 4 skips because streak 3 is not
        // due, pass 5 succeeds and must clear the streak, pass 6 fails and
        // pass 7 retries on streak 1 — six attempts. Without the reset
        // pass 7 would read streak 5, skip, and the count would be five.
        // 7回の走査のうち1～3回目で失敗する。4回目は連続回数3で期限外なので飛ばし、5回目は成功して回数を
        // リセットする。6回目で失敗して7回目には連続回数1で再試行するので、試行は計6回。
        // リセットがなければ7回目の連続回数は5で飛ばされ、試行は5回になる。
        for (int pass = 0; pass < 7; pass++) {
            materializer.materialize();
        }

        verify(store, times(6)).materializeNextBatch("tenant", "poison",
                200);
        // One rotation per failed attempt; the skipped pass 4 writes
        // nothing below TARGET_LIMIT, and a due retry does not write the
        // progress row ahead of the attempt.
        // 失敗した試行ごとに順序を1回更新する。4回目のスキップ時は TARGET_LIMIT 未満なので書き込まず、
        // 期限に達した再試行も、試行より先に進捗行を書くことはない。
        verify(store, times(4)).deferMaterializationTarget("tenant",
                "poison");
    }

    // 【補足】MQ 通知による即時処理（materializeNotified）は、定期走査と同じ materializeNextBatch を 1 回だけ呼び、
    // 成功時は末尾へ回す処理をしないことを検証する。
    @Test
    void aNotifiedSessionRunsOneBatchThroughTheSameStoreCall() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.materializeNextBatch("tenant", "notified", 200))
                .thenReturn(new MaterializationResult(true, 4L));
        MessageMaterializer materializer = new MessageMaterializer(store);

        assertThat(materializer.materializeNotified("tenant", "notified"))
                .isTrue();

        verify(store, times(1)).materializeNextBatch("tenant", "notified",
                200);
        verify(store, never()).deferMaterializationTarget(anyString(),
                anyString());
    }

    // A transport notice must never bypass the pass's backoff, or a poisoned
    // Session would warn at the event rate.
    // トランスポートの通知にも走査のバックオフを適用する。省略すると、失敗し続けるセッションの警告が
    // イベントと同じ頻度で出てしまう。
    @Test
    void aNotifiedFailureHandsTheSessionToThePassBackoff() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON));
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);

        assertThat(materializer.materializeNotified("tenant", "poison"))
                .isFalse();
        // Backing off now: further notices defer without touching the store.
        // 現在はバックオフ中なので、追加通知はストアに触れず延期する。
        assertThat(materializer.materializeNotified("tenant", "poison"))
                .isFalse();
        verify(store, times(1)).materializeNextBatch("tenant", "poison",
                200);

        // The pass then owns the cadence from streak 1: due at once, and
        // after its failure the notice still defers.
        // 以降は走査が連続回数1から周期を制御する。直ちに再試行の期限となり、その試行が失敗しても通知は
        // 引き続き延期する。
        materializer.materialize();
        verify(store, times(2)).materializeNextBatch("tenant", "poison",
                200);
        assertThat(materializer.materializeNotified("tenant", "poison"))
                .isFalse();
        verify(store, times(2)).materializeNextBatch("tenant", "poison",
                200);
    }

    // 【補足】投影の反映が詰まり続けている場合、上限到達時の 1 回だけログレベルを上げて報告し、
    // その後の再試行では同じ報告を繰り返さないことを検証する。
    @Test
    void aStuckProjectionSurfacesOnceAtTheCap() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON));
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(MessageMaterializer.class);
        ch.qos.logback.core.read.ListAppender<
                ch.qos.logback.classic.spi.ILoggingEvent> logged =
                        new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        logger.addAppender(logged);
        try {
            // Attempts land on streaks 0, 1, 2, 4, 8, 16, 32 and 64; the
            // cap attempt (streak 64, pass 65) is the once-only surface,
            // and the later due attempts (128, 192) must not repeat it.
            // 連続回数 0、1、2、4、8、16、32、64 で試行する。上限に達した試行（連続回数64、走査65回目）で
            // 一度だけ報告し、その後の再試行対象の回数128、192ではその報告を繰り返さない。
            for (int pass = 0; pass < 200; pass++) {
                materializer.materialize();
            }
        } finally {
            logger.detachAppender(logged);
        }

        var errors = logged.list.stream()
                .filter(event -> event.getLevel()
                        == ch.qos.logback.classic.Level.ERROR)
                .toList();
        // One line, no stack: the exponential phase already logged it seven
        // times, so the escalation is the level, not another stack dump.
        // スタックを付けず1行だけ出す。指数的に間隔を広げる間にスタックは7回記録済みなので、
        // 追加のスタック出力でなくログレベルを上げて知らせる。
        assertThat(errors).singleElement().satisfies(event -> {
            assertThat(event.getFormattedMessage())
                    .contains("projection is stuck");
            assertThat(event.getThrowableProxy()).isNull();
        });
    }

    // A saturated window is truncated: a session crowded out of this
    // pass's target list is not "gone", so its backoff must survive the
    // absence instead of restarting on its next appearance (review round
    // 12, R12-1).
    // 満杯の取得範囲は末尾で打ち切られる。今回ほかの行に押し出されて対象一覧に現れないだけでは、
    // セッションが消失したとは言えない。次に現れたときに最初からやり直さず、バックオフを維持する必要が
    // ある（レビュー第12回、R12-1）。
    @Test
    void aCrowdedOutFailingSessionKeepsItsBackoff() {
        AgentStateStore store = mock(AgentStateStore.class);
        // Two alternating halves of a pool twice the window size: the
        // poisoned session is absent every second pass while the window
        // stays saturated throughout, so a prune-on-absence would reset
        // its streak on every absence.
        // 範囲の2倍の大きさの候補群を半分ずつ交互に返す。範囲は常に満杯で、失敗し続けるセッションは2回に
        // 1回現れない。不在だけを理由に状態を削除すると、そのたびに連続回数がリセットされる。
        List<MaterializationTarget> pool = new ArrayList<>();
        pool.add(POISON);
        for (int i = 0; i < 65; i++) {
            pool.add(new MaterializationTarget("tenant", "healthy-" + i));
        }
        AtomicInteger pass = new AtomicInteger();
        when(store.findMaterializationTargets(33)).thenAnswer(
                invocation -> {
                    int from = pass.getAndIncrement() % 2 == 0 ? 0 : 33;
                    return new ArrayList<>(pool.subList(from, from + 33));
                });
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        MessageMaterializer materializer = new MessageMaterializer(store);
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(MessageMaterializer.class);
        ch.qos.logback.core.read.ListAppender<
                ch.qos.logback.classic.spi.ILoggingEvent> logged =
                        new ch.qos.logback.core.read.ListAppender<>();
        logged.start();
        logger.addAppender(logged);
        try {
            // 200 passes, 100 of them visible to the poisoned session.
            // 走査200回のうち、失敗し続けるセッションが対象に見えるのは100回である。
            for (int i = 0; i < 200; i++) {
                materializer.materialize();
            }
        } finally {
            logger.detachAppender(logged);
        }

        // The streak accumulates across the crowded-out passes, so the
        // attempts land only on the exponential-gate streaks 0, 1, 2, 4, 8,
        // 16, 32 and 64 of the 100 visible passes; a pruned streak would
        // re-attempt on every appearance instead.
        // 取得範囲から押し出された回をまたいでも連続回数は保持される。見えた100回のうち 0、1、2、4、8、
        // 16、32、64 でだけ試行する。不在時に回数を捨てていれば、現れるたびに試行することになる。
        verify(store, times(8)).materializeNextBatch("tenant", "poison",
                200);
        // The once-only surface rides the same streak: it must reach the
        // cap exactly once despite the absences (every saturated session
        // surfaces once here, so the count is scoped to the poison one).
        // 一度だけの報告も同じ連続回数に基づく。途中で一覧に現れない回があっても上限到達はちょうど1回で
        // ある。ここでは満杯の範囲の各セッションがそれぞれ1回報告されるので、失敗し続けたセッションだけ
        // を数える。
        var errors = logged.list.stream()
                .filter(event -> event.getLevel()
                        == ch.qos.logback.classic.Level.ERROR)
                .filter(event -> event.getFormattedMessage()
                        .contains("poison"))
                .toList();
        assertThat(errors).singleElement().satisfies(event -> {
            assertThat(event.getFormattedMessage())
                    .contains("projection is stuck");
            assertThat(event.getThrowableProxy()).isNull();
        });
    }

    // 【補足】範囲が満杯でないのに対象一覧から消えたセッション（処理が不要になった等）はバックオフ状態を破棄し、
    // 再び現れたときは直ちに試行することを検証する（前のテストの「押し出されただけ」とは逆のケース）。
    @Test
    void aSessionThatLeavesTheTargetListLosesItsBackoff() {
        AgentStateStore store = mock(AgentStateStore.class);
        when(store.materializeNextBatch(anyString(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("gap"));
        when(store.findMaterializationTargets(33))
                .thenReturn(List.of(POISON))
                .thenReturn(List.of(POISON))
                .thenReturn(List.of(POISON))
                .thenReturn(List.of())
                .thenReturn(List.of(POISON));
        MessageMaterializer materializer = new MessageMaterializer(store);

        // Three failures take the streak to 3, which is not a due streak;
        // the pass with the session gone prunes its entry, so its return
        // attempts immediately instead of skipping on the stale streak.
        // 3回失敗すると連続回数は3となり、まだ再試行の期限ではない。そのセッションが消えた走査でエントリ
        // を削除するため、戻った際は古い回数を理由に飛ばさず直ちに試行する。
        for (int pass = 0; pass < 5; pass++) {
            materializer.materialize();
        }

        verify(store, times(4)).materializeNextBatch("tenant", "poison",
                200);
    }
}
