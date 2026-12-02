package com.alibaba.qwen.code.managedagent.persistence;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * Sweeper for journal compaction (S1b). Every pass is a no-op unless session-resource OSS
 * storage is enabled; pack building and grace deletion are additionally gated by their own
 * flags so a deployment can publish packs long before it deletes any SQL blob.
 *
 * ジャーナル圧縮の走査処理（S1b）。Session リソースの OSS ストレージが無効ならすべての周期で何も
 * しない。パックの構築と猶予期間経過後の削除にはそれぞれのフラグも適用し、SQL BLOB
 * を削除し始めるよりずっと前にパックを公開できるようにする。
 */
@Component
public class JournalCompactionCoordinator {
    private static final Logger LOG = LoggerFactory.getLogger(JournalCompactionCoordinator.class);
    private final JdbcJournalPacks packs;

    public JournalCompactionCoordinator(JdbcJournalPacks packs) {
        this.packs = packs;
    }

    @Scheduled(scheduler = "journalCompactionScheduler",
            fixedDelayString = "${qwen.managed-agent.session-resources.scan-delay:30s}")
    public void sweep() {
        try {
            packs.sweep();
        } catch (RuntimeException error) {
            // A failed sweep must not kill the scheduler; the next pass retries.
            // 走査の失敗でスケジューラーを停止しない。次の周期で再試行する。
            LOG.warn("Journal compaction sweep failed; the next scheduled pass retries", error);
        }
    }
}
