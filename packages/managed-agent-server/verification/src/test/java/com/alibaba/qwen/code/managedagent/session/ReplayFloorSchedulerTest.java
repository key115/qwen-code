package com.alibaba.qwen.code.managedagent.session;

import org.junit.jupiter.api.Test;
import org.springframework.scheduling.annotation.Scheduled;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The first pass after an operator opts in drains every Session with a
 * Snapshot, which on a large deployment takes minutes; the pass must run on
 * its own scheduler so the shared one-thread default pool keeps serving the
 * message materializer and the recovery ticks meanwhile.
 *
 * 運用者が有効にした後の初回走査は Snapshot を持つ全セッションを処理し、大規模環境では数分
 * かかる。専用スケジューラーで実行し、その間も共用の既定の単一スレッドがメッセージの具体化と復旧
 * の定期処理を続けられるようにする。
 */
class ReplayFloorSchedulerTest {
    @Test
    void thePassDoesNotShareTheDefaultScheduler() throws Exception {
        Scheduled scheduled = ReplayFloorAdvancer.class.getMethod("advance")
                .getAnnotation(Scheduled.class);
        assertThat(scheduled.scheduler()).isEqualTo("replayFloorScheduler");
    }
}
