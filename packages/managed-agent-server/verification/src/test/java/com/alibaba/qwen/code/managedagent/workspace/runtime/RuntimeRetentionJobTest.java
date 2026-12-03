package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.RuntimeRetentionConfiguration;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeRetention;
import org.junit.jupiter.api.Test;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: RuntimeRetentionJob（古いランタイム関連レコードを少しずつ DB から削除する保持期間
// retention 掃除ジョブ）の単体テスト。検証する性質は 2 つ:
//   1. 途中で失敗しても再開位置（cursor）を失わず、次の実行で同じ位置から再試行する。
//   2. 掃除が DB 待ちで詰まっても、専用スケジューラ（スレッド 1 本）の中で止まるだけで、
//      Spring の既定スケジューラや復旧用スケジューラ（runtimeRecoveryScheduler）の定期処理を巻き込まない。
// 既定設定: 保持期間 maxAge=30 日、batchSize=100（ManagedAgentProperties の既定値）。
class RuntimeRetentionJobTest {
    // 【補足】手順:
    //   1. runOnce() → cursor=null で 1 ページ目（page）を取得し、cursor を保存
    //   2. tick() → cursor から続きを読もうとして例外。tick() は例外を握りつぶしてログだけ出す
    //   3. runOnce() → 同じ cursor で再試行して成功（end。cursor は null に戻る）
    //   4. runOnce() → 先頭（null）からまた 1 ページ目
    // 失敗時に cursor を進めたり null に戻したりしないことを、sweep の呼び出し回数で確認する。
    @Test
    void failureKeepsTheContinuationAndNextTickRetriesIt() {
        var retention = mock(JdbcRuntimeRetention.class);
        var cursor = mock(JdbcRuntimeRetention.Cursor.class);
        var page = mock(JdbcRuntimeRetention.BatchResult.class);
        when(page.cursor()).thenReturn(cursor);
        var end = mock(JdbcRuntimeRetention.BatchResult.class);
        when(retention.sweep(eq(Duration.ofDays(30)), eq(100), isNull())).thenReturn(page);
        when(retention.sweep(Duration.ofDays(30), 100, cursor))
                .thenThrow(new IllegalStateException("database unavailable")).thenReturn(end);
        var job = new RuntimeRetentionJob(retention, new ManagedAgentProperties());
        assertThat(job.runOnce()).isSameAs(page);
        assertThatCode(job::tick).doesNotThrowAnyException();
        assertThat(job.runOnce()).isSameAs(end);
        assertThat(job.runOnce()).isSameAs(page);
        verify(retention, times(2)).sweep(Duration.ofDays(30), 100, cursor);
        verify(retention, times(2)).sweep(Duration.ofDays(30), 100, null);
    }

    // 【補足】実際の Spring コンテキストを最小構成で組み立て、@Scheduled を本当に動かすテスト。
    // sweep() のモックは release ラッチが外れるまで待ち続ける（＝DB が詰まった状況の再現）。
    // その間に Probe の ordinary()（既定 taskScheduler）と recovery()（runtimeRecoveryScheduler）が
    // 実行されれば、掃除ジョブが専用スケジューラに隔離されていると言える。
    // CountDownLatch は Java の同期用カウンタで、await() はカウントが 0 になるかタイムアウトまで待つ。
    @Test
    void blockedRetentionDoesNotStallRecoveryOrDefaultScheduledWork() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var ordinary = new CountDownLatch(1);
        var recovery = new CountDownLatch(1);
        var retention = mock(JdbcRuntimeRetention.class);
        when(retention.sweep(any(), anyInt(), any())).thenAnswer(invocation -> {
            entered.countDown();
            assertThat(release.await(5, TimeUnit.SECONDS)).isTrue();
            return mock(JdbcRuntimeRetention.BatchResult.class);
        });
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(Scheduling.class);
            context.registerBean("runtimeRetentionScheduler", ThreadPoolTaskScheduler.class,
                    () -> new RuntimeRetentionConfiguration().runtimeRetentionScheduler(new ThreadPoolTaskSchedulerBuilder()));
            context.registerBean("taskScheduler", ThreadPoolTaskScheduler.class,
                    () -> new ThreadPoolTaskSchedulerBuilder().poolSize(1).build());
            context.registerBean("runtimeRecoveryScheduler", ThreadPoolTaskScheduler.class,
                    () -> new ThreadPoolTaskSchedulerBuilder().poolSize(1).build());
            context.registerBean(RuntimeRetentionJob.class, () -> new RuntimeRetentionJob(retention, new ManagedAgentProperties()));
            context.registerBean(Probe.class, () -> new Probe(entered, ordinary, recovery));
            try {
                context.refresh();
                assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
                assertThat(ordinary.await(2, TimeUnit.SECONDS)).isTrue();
                assertThat(recovery.await(2, TimeUnit.SECONDS)).isTrue();
            } finally {
                release.countDown();
            }
        }
    }

    // 【補足】@Scheduled メソッドを有効化するためだけの最小設定クラス。
    @Configuration(proxyBeanMethods = false)
    @EnableScheduling
    static class Scheduling { }

    // 【補足】各スケジューラが動いているかを調べる観測用 Bean。掃除ジョブが詰まった（entered が 0 になった）
    // 後に呼ばれたときだけ、対応するラッチを下げる。
    static class Probe {
        private final CountDownLatch entered;
        private final CountDownLatch ordinary;
        private final CountDownLatch recovery;

        Probe(CountDownLatch entered, CountDownLatch ordinary, CountDownLatch recovery) {
            this.entered = entered;
            this.ordinary = ordinary;
            this.recovery = recovery;
        }

        @Scheduled(fixedDelay = 10)
        public void ordinary() {
            if (entered.getCount() == 0) {
                ordinary.countDown();
            }
        }

        @Scheduled(fixedDelay = 10, scheduler = "runtimeRecoveryScheduler")
        public void recovery() {
            if (entered.getCount() == 0) {
                recovery.countDown();
            }
        }
    }
}
