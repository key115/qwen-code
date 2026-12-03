package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: ManagedArtifactConfiguration が登録する定期実行タスク（@Scheduled 相当）の
// スレッド割り当てを検証するテスト。特に MessageMaterializer（公開イベントをメッセージ単位にまとめる定期処理）が、
// 他の遅いタスク（ツール結果の公開データ読み出し＝ManagedToolResultProjector など）に巻き込まれて止まらないことを確認する。
// - Spring のスケジューラーは既定ではスレッド 1 本を共有するため、1 つのタスクが長時間ブロックすると
//   他の全タスクが止まる。そこで各処理に専用のスケジューラー（スレッドプール）を割り当てる設計になっている。
// - 各テストは最小限の Spring コンテキスト（AnnotationConfigApplicationContext）を手で組み立てて実際にタイマーを動かす。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedArtifactConfiguration;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationTarget;
import com.alibaba.qwen.code.managedagent.persistence.ManagedToolResultProjector;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationArtifactReader;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.StaticListableBeanFactory;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ManagedArtifactSchedulingTest {
    // 【補足】@EnableScheduling を有効にするだけの空の設定クラス。コンテキストに登録すると @Scheduled が動き出す。
    @Configuration
    @EnableScheduling
    static class SchedulingHarness {}

    // 【補足】ツール結果の投影処理が「元の公開データの読み出し（readResource）」で止まっている間も、
    // MessageMaterializer は動き続けることを検証する。
    // 1. 公開データストアを Mockito の spy 相当（spiedInstance + defaultAnswer）で包み、readResource が呼ばれたら
    //    entered を解除して release まで最大 5 秒ブロックさせる（遅いストレージの再現）。
    // 2. 投影待ちの操作（TOOL_RESULT_PROJECTION）を PENDING に戻して、投影タスクがすぐ readResource に到達するようにする。
    // 3. AgentStateStore をモックにし、MessageMaterializer が materializeNextBatch を呼んだ回数を数える。
    // 4. コンテキストを起動し、投影がブロックした後 450ms の間に materialized の回数が増えていれば合格。
    @Test
    void slowOriginalPublicationReadDoesNotStallMessageMaterializer() throws Exception {
        var fixture = ToolPublicationStoreTest.apiFixture();
        CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
        var data = mock(ToolPublicationDataStore.class, org.mockito.Mockito.withSettings()
                .spiedInstance(fixture.publications()).defaultAnswer(invocation -> {
                    if ("readResource".equals(invocation.getMethod().getName())) {
                        entered.countDown();
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("fixture release timeout");
                        }
                    }
                    return invocation.callRealMethod();
                }));
        var beans = new StaticListableBeanFactory();
        beans.addBean("publication", data);
        var provider = beans.getBeanProvider(ToolPublicationDataStore.class);
        ToolPublicationStoreTest.releaseArtifacts(fixture.jdbc(), fixture.manager());
        fixture.jdbc()
                .update(
                        "UPDATE ma_operation SET state='PENDING',"
                            + " available_at=0 WHERE operation_kind='TOOL_RESULT_PROJECTION'");
        var state = mock(AgentStateStore.class);
        AtomicInteger materialized = new AtomicInteger();
        when(state.findMaterializationTargets(anyInt()))
                .thenReturn(List.of(new MaterializationTarget("tenant-1", "other-live-session")));
        doAnswer(
                        invocation -> {
                            materialized.incrementAndGet();
                            return null;
                        })
                .when(state)
                .materializeNextBatch(eq("tenant-1"), eq("other-live-session"), anyInt());
        var context = new AnnotationConfigApplicationContext();
        context.register(
                SchedulingHarness.class,
                TaskSchedulingAutoConfiguration.class,
                ManagedArtifactConfiguration.class);
        context.registerBean(
                ManagedAgentProperties.class,
                fixture::properties);
        context.registerBean(
                com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy.class,
                fixture::policy);
        context.registerBean(
                "materializer", MessageMaterializer.class,
                () -> new MessageMaterializer(state));
        context.registerBean(
                "projector",
                ManagedToolResultProjector.class,
                () ->
                        new ManagedToolResultProjector(
                                fixture.results(),
                                fixture.jdbc(),
                                provider,
                                new ToolPublicationArtifactReader(provider),
                                fixture.policy(),
                                fixture.properties()));
        try {
            context.refresh();
            assertThat(entered.await(3, TimeUnit.SECONDS)).isTrue();
            int before = materialized.get();
            Thread.sleep(450);
            int after = materialized.get();
            release.countDown();
            assertThat(after).isGreaterThan(before);
        } finally {
            release.countDown();
            context.close();
        }
    }

    // 【補足】ThreadPoolTaskScheduler をモックにして、scheduleWithFixedDelay に設定値（events.materializeInterval＝10ms）が
    // そのまま渡されることを verify で確認する。
    @Test
    void messageMaterializerTaskSchedulesAtTheTypedInterval() {
        // The typed property, not a hardcoded constant, is the cadence:
        // mutating messageMaterializerTask to schedule with a literal
        // Duration turns this red.
        // 間隔を決めるのは型付きプロパティである。messageMaterializerTask のスケジュールを固定の
        // Duration に変えると、このテストは失敗する。
        var properties = new ManagedAgentProperties();
        properties.getEvents().setMaterializeInterval(
                java.time.Duration.ofMillis(10));
        ThreadPoolTaskScheduler scheduler = mock(ThreadPoolTaskScheduler.class);
        new ManagedArtifactConfiguration().messageMaterializerTask(
                scheduler,
                new MessageMaterializer(mock(AgentStateStore.class)),
                properties);
        verify(scheduler).scheduleWithFixedDelay(any(Runnable.class),
                eq(java.time.Duration.ofMillis(10)));
    }

    // Parks Boot's shared one-thread scheduler with a long-running
    // @Scheduled sibling: the materialize pass must keep firing on its own
    // pool. This is the arm the publication/preview parking tests cannot
    // see — their slow sibling lives on another dedicated scheduler.
    // 別の長時間実行の @Scheduled タスクで Spring Boot 共有の単一スレッドスケジューラーを占有する。
    // その間もマテリアライズ処理が専用プールで繰り返し動く必要がある。公開とプレビューの保留テスト
    // では、遅いタスクは別の専用スケジューラーにいるため、このケースは検証できない。
    // 【補足】手順: DefaultPoolHog（既定の共有スケジューラー上で動く @Scheduled タスク）が共有スレッドを占有した状態で
    // 500ms 待ち、その間も materialize の回数が増えること、かつ実行スレッド名が専用プールの接頭辞
    // "message-materialize-" で始まることを確認する。
    @Test
    void materializerKeepsPassingWhileTheSharedDefaultPoolIsParked()
            throws Exception {
        var state = mock(AgentStateStore.class);
        AtomicInteger materialized = new AtomicInteger();
        AtomicReference<String> materializeThread = new AtomicReference<>();
        when(state.findMaterializationTargets(anyInt()))
                .thenReturn(List.of(new MaterializationTarget("tenant-1",
                        "session-1")));
        doAnswer(invocation -> {
            materialized.incrementAndGet();
            materializeThread.set(Thread.currentThread().getName());
            return null;
        }).when(state).materializeNextBatch(eq("tenant-1"), eq("session-1"),
                anyInt());
        DefaultPoolHog.parked = new CountDownLatch(1);
        DefaultPoolHog.release = new CountDownLatch(1);
        var context = new AnnotationConfigApplicationContext();
        context.register(SchedulingHarness.class,
                TaskSchedulingAutoConfiguration.class,
                ManagedArtifactConfiguration.class);
        context.registerBean(ManagedAgentProperties.class,
                ManagedAgentProperties::new);
        context.registerBean("materializer", MessageMaterializer.class,
                () -> new MessageMaterializer(state));
        context.registerBean("defaultPoolHog", DefaultPoolHog.class,
                DefaultPoolHog::new);
        try {
            context.refresh();
            assertThat(DefaultPoolHog.parked.await(5, TimeUnit.SECONDS))
                    .isTrue();
            int before = materialized.get();
            Thread.sleep(500);
            // Sample while the hog still parks the shared pool: reading
            // after the release races with the freed thread running the
            // overdue pass.
            // 共有プールがまだ占有されている間に観測する。解放後に読むと、空いたスレッドが遅延した処理を
            // 実行する動きと競合する。
            int after = materialized.get();
            DefaultPoolHog.release.countDown();
            assertThat(after).isGreaterThan(before);
            // The qualifier is the pool's only discriminating property:
            // every sibling dedicated scheduler is poolSize(1) too, so a
            // retargeted @Qualifier leaves the count assertion green.
            // プールをほかと区別できるのは修飾子だけである。ほかの専用スケジューラーもすべて poolSize(1)
            // なので、@Qualifier が別のプールを指していても件数のアサーションは通る。
            assertThat(materializeThread.get())
                    .startsWith("message-materialize-");
        } finally {
            DefaultPoolHog.release.countDown();
            context.close();
        }
    }

    // 【補足】共有スケジューラーを占有するためのテスト用 Bean。50ms 間隔で起動され、parked を解除した後
    // release されるまで（最大 30 秒）スレッドを握り続ける。ラッチは static volatile にして、
    // Spring が生成するインスタンスとテストコードの間で共有・可視化している。
    static class DefaultPoolHog {
        static volatile CountDownLatch parked;
        static volatile CountDownLatch release;

        @org.springframework.scheduling.annotation.Scheduled(
                fixedDelay = 50)
        void hog() throws InterruptedException {
            parked.countDown();
            release.await(30, TimeUnit.SECONDS);
        }
    }
}
