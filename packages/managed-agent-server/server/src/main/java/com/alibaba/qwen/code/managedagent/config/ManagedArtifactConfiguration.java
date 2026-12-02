package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ManagedArtifactPolicy;
import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.task.ThreadPoolTaskSchedulerBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.concurrent.ThreadPoolTaskExecutor;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

import java.util.concurrent.ScheduledFuture;

@Configuration
public class ManagedArtifactConfiguration {
    private static ThreadPoolTaskScheduler singleThreadScheduler(
            ThreadPoolTaskSchedulerBuilder builder, String threadNamePrefix) {
        return builder.poolSize(1).threadNamePrefix(threadNamePrefix).build();
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedAgentScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return builder.threadNamePrefix("managed-agent-").build();
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedArtifactScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "managed-artifact-");
    }

    /**
     * The automation scanner relays each fire to the Hosted Harness over
     * blocking HTTP (up to the Harness request timeout per call), so it must
     * not share the one-thread default pool with the message materializer
     * and the dispatch and lifecycle recovery ticks.
     *
     * 日本語
     * オートメーションスキャナーは実行のたびに同期 HTTP で Hosted Harness に中継し、
     * 各呼び出しは Harness のリクエストタイムアウトまで待ち得る。メッセージの具体化処理や、
     * ディスパッチ・ライフサイクルの定期復旧処理と、既定の単一スレッドのプールを共有しない。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler managedAutomationScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "managed-automation-");
    }

    /**
     * The automation scanner's row pool (#15418): a scan tick submits one
     * task per candidate row and joins them before returning, so the tick
     * holds the scheduler's thread for the whole pass. That is why this is
     * a second bean — scanning on its own `managedAutomationScheduler`
     * would deadlock the tick on the pool's only thread, and a bigger
     * scheduler pool would park a thread per pending join. Pool shutdown
     * never interrupts row tasks, but does not wait for their completion or
     * guarantee it before JVM exit. Claims are durable and later ticks
     * re-drive a lost answer. A tick caught mid-join is still bounded by the
     * application's shutdown phase.
     *
     * 日本語
     * オートメーションスキャナーがレコードを処理するためのプール（#15418）。各走査は候補レコードごとに
     * タスクを投入し、すべての完了を待ってから戻るため、スケジューラーのスレッドを走査中ずっと占有する。
     * このため別の Bean が必要になる。専用の `managedAutomationScheduler`
     * 自体にタスクを載せると、その唯一のスレッドが待ち続けてデッドロックする。スケジューラーのプールを増やしても、
     * 完了待ちごとにスレッドを占有してしまう。プールの終了時に各レコードのタスクを中断することはないが、
     * 完了は待たず、JVM の終了前に終わる保証もない。処理権は永続化されるため、応答を失っても次の走査で再処理する。
     * 完了待ちの途中で終了時刻を迎えた走査にも、アプリケーションのシャットダウン段階の期限を適用する。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskExecutor automationScannerExecutor(
            ManagedAgentProperties properties) {
        // With automation off the positive-count validation stays out, so a
        // dormant value must still boot: the JDK refuses a 0-size pool, and
        // the pool goes unused while the scanner is off.
        //
        // 日本語
        // オートメーション無効時には件数が正かを検証しないため、
        // 未使用の設定値でも起動できる必要がある。JDK はサイズ 0 の
        // プールを受け付けないが、スキャナー無効時にこのプールは使わない。
        int threads = Math.max(1, properties.getAutomation()
                .getScannerThreads());
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(threads);
        executor.setMaxPoolSize(threads);
        executor.setThreadNamePrefix("automation-scan-");
        executor.setWaitForTasksToCompleteOnShutdown(true);
        executor.setAwaitTerminationSeconds(0);
        return executor;
    }

    /**
     * The replay-floor pass's own tick: a first pass after an operator opts
     * in drains every Session with a Snapshot, which on a large deployment
     * takes minutes, and on the shared one-thread default taskScheduler it
     * would hold off the message materializer and every recovery tick for
     * that long.
     *
     * 日本語
     * 再生範囲の下限を進める処理専用の定期実行。運用者が有効にした直後の走査は Snapshot を
     * 持つ全 Session を処理し、大規模な環境では数分かかる。既定の単一スレッドの
     * taskScheduler を共有すると、その間メッセージの具体化とすべての定期復旧が待たされる。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler replayFloorScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "replay-floor-");
    }

    /**
     * The child result relay's own tick: the shared default taskScheduler
     * also runs every sibling recovery, and this page's sequential
     * harness calls would stall all of theirs behind one slow Session.
     * Unconditional — the @Scheduled wiring binds by name at context
     * refresh whether or not the broker lane is on.
     *
     * 日本語
     * 子の結果を中継する専用の定期実行。既定の共用 taskScheduler はほかの復旧処理もすべて動かすため、
     * このページの Harness 呼び出しを順番に行うと、遅い Session が 1 つあるだけですべてを待たせてしまう。
     * Broker 経路の有効・無効によらずコンテキスト更新時に @Scheduled が名前で参照するので、常に用意する。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler childRelayScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "child-relay-");
    }

    /**
     * The session message relay's own tick (H4d-b): like the child result
     * relay, its page runs sequential harness calls on two Sessions per
     * message, which must stall neither that relay nor the recoveries.
     *
     * 日本語
     * Session 間のメッセージ中継専用の定期実行（H4d-b）。子の結果を中継する処理と同様、1 ページ内のメッセージごとに
     * 2 つの Session に対して Harness を順に呼び出す。子の結果の中継や復旧処理まで待たせないようにする。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler messageRelayScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "message-relay-");
    }

    /**
     * The journal compaction sweep's own tick: building and publishing packs does blocking
     * object-storage IO (a PUT plus a verifying read-back per pack, then grace eviction and
     * orphan collection), which must not hold the shared one-thread default pool that drives
     * the message materializer and the dispatch and lifecycle recovery ticks. Unconditional —
     * the @Scheduled wiring binds by name at context refresh even when session-resource OSS
     * storage is off and every pass is a no-op.
     *
     * 日本語
     * ジャーナル圧縮の走査専用の定期実行。パックの作成と公開はオブジェクトストレージの同期 I/O を伴う。
     * パックごとに PUT と検証用の再読み取りを行い、その後で猶予期間を過ぎたデータの削除と孤立したデータの
     * 回収を行う。メッセージの具体化やディスパッチ・ライフサイクルの定期復旧を動かす既定の単一スレッドの
     * プールを占有してはならない。Session リソース用 OSS が無効ですべての走査が何もしない場合も、
     * コンテキスト更新時に @Scheduled が名前で参照するので、無条件で用意する。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler journalCompactionScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "journal-compaction-");
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler wakeRecoveryScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "wake-recovery-");
    }

    /**
     * The child Workspace scan's own tick (#13753 I1): its steps run Git
     * for up to the Git timeout each, which must stall neither the relay
     * nor the shared recoveries.
     *
     * 日本語
     * 子 Workspace の走査専用の定期実行（#13753 I1）。各ステップは
     * Git のタイムアウトまで実行され得るため、中継や共有の復旧処理を待たせないようにする。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler childWorkspaceScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "child-workspace-");
    }

    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler sessionWorktreeScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "session-worktree-");
    }

    /**
     * The 100 ms materialize pass runs sequential JDBC transactions; sharing
     * the one-thread default scheduler would delay turn recovery by a whole
     * pass whenever a materialization stalls.
     *
     * 日本語
     * 100 ms 間隔の具体化処理は JDBC トランザクションを順に実行する。既定の単一スレッドの
     * スケジューラーと共有すると、具体化が停滞するたびに走査 1 回分だけターンの復旧が遅れる。
     */
    @Bean(defaultCandidate = false)
    public ThreadPoolTaskScheduler messageMaterializerScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "message-materialize-");
    }

    // The cadence is the typed Events.materializeInterval field, bound from
    // qwen.managed-agent.events.materialize-interval (application.yml ships
    // '100ms') with a 100 ms field default for property-less boots — one
    // driving source, no annotation placeholder to drift from.
    //
    // 日本語
    // 間隔は qwen.managed-agent.events.materialize-interval を
    // バインドする型付きの Events.materializeInterval で決める。
    // application.yml の指定は '100ms'、プロパティを指定しない起動用のフィールドの
    // 既定値も 100 ms。この値だけを使い、アノテーションのプレースホルダーとのずれを防ぐ。
    @Bean(destroyMethod = "cancel")
    public ScheduledFuture<?> messageMaterializerTask(
            @Qualifier("messageMaterializerScheduler")
                    ThreadPoolTaskScheduler messageMaterializerScheduler,
            MessageMaterializer materializer,
            ManagedAgentProperties properties) {
        return messageMaterializerScheduler.scheduleWithFixedDelay(
                materializer::materialize,
                properties.getEvents().getMaterializeInterval());
    }

    /**
     * The recovery tick runs blocking JDBC, so it must never share the
     * one-thread default pool. Gated exactly like the Broker bean that carries
     * the tick: a deployment with the Broker off must not pay for an idle
     * scheduler thread.
     *
     * 日本語
     * 定期復旧は同期 JDBC を実行するため、既定の単一スレッドのプールと共有しない。定期処理を持つ Broker の
     * Bean とまったく同じ条件で生成し、Broker が無効な環境で待機するだけのスケジューラースレッドを作らない。
     */
    @Bean(defaultCandidate = false)
    @ConditionalOnProperty(prefix = "qwen.managed-agent.runtime-broker",
            name = "enabled", havingValue = "true")
    public ThreadPoolTaskScheduler runtimeRecoveryScheduler(ThreadPoolTaskSchedulerBuilder builder) {
        return singleThreadScheduler(builder, "runtime-recovery-");
    }

    @Bean
    @ConditionalOnMissingBean(ManagedArtifactPolicy.class)
    public ManagedArtifactPolicy managedArtifactPolicy(ManagedAgentProperties properties) {
        var settings = properties.getArtifacts();
        return new ManagedArtifactPolicy() {
            public String version() {
                return "o3-v1:" + settings.isEnabled() + ":" + settings.isPublishOriginal() + ":"
                        + settings.isPublishPreview();
            }

            public boolean publishOriginal(String tenantId, String workspaceId,
                    String sessionId) {
                return settings.isEnabled() && settings.isPublishOriginal();
            }

            public boolean publishPreview(String tenantId, String workspaceId,
                    String sessionId) {
                return publishOriginal(tenantId, workspaceId, sessionId)
                        && settings.isPublishPreview();
            }

            public boolean readOriginal(String tenantId, String actorId,
                    String workspaceId, String sessionId) {
                return StringUtils.isNotBlank(actorId)
                        && publishOriginal(tenantId, workspaceId, sessionId);
            }
        };
    }
}
