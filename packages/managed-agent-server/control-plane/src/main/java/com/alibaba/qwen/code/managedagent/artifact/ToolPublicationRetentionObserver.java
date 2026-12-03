package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationRetention;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;

import java.util.HashMap;
import java.util.Map;

// 【補足】このファイルの役割: ツール出力の公開物（tool publication）の保持状況を定期的に「観測してログに出すだけ」の
// クラス。実際の削除は行わない。@Service ではなく、server/.../config/ToolPublicationConfiguration で
// Bean として登録される（設定に応じて有効化するため【推測】）。
// 観測ロジック本体は contracts/.../artifact/ToolPublicationRetention（実装は persistence 側のストア）。
public final class ToolPublicationRetentionObserver {
    private static final Logger LOG = LoggerFactory.getLogger(ToolPublicationRetentionObserver.class);
    private final ToolPublicationRetention retention;
    private final ManagedAgentSettings properties;

    public ToolPublicationRetentionObserver(ToolPublicationRetention retention, ManagedAgentSettings properties) {
        this.retention = retention;
        this.properties = properties;
    }

    // 【補足】前回の実行終了から 60 秒（fixedDelay）ごとに、"managedToolOutputScheduler" という専用スケジューラ上で動く。
    // 処理内容:
    //   1. 削除猶予期間（deletionGrace）を過ぎた削除候補を取得
    //   2. 候補ごとに「削除を妨げている理由（blocker）」別の件数を集計（blocker が null なら "eligible" = 削除可能）
    //   3. 削除可能な候補の合計バイト数を計算し、1 行のログ（tool_output_retention ...）に出力
    // 例外はログ（warn）に出すだけで握りつぶす。スケジュールタスクで例外を投げても次回実行には影響しないが、
    // 観測は補助機能なので失敗しても警告に留める設計。
    @Scheduled(fixedDelay = 60_000, scheduler = "managedToolOutputScheduler")
    public void tick() {
        try {
            var sample = retention.observe(properties.getToolPublication().getDeletionGrace());
            Map<String, Long> blockers = new HashMap<>();
            long eligibleBytes = 0;
            for (var candidate : sample) {
                blockers.merge(candidate.blocker() == null ? "eligible" : candidate.blocker(), 1L, Long::sum);
                if (candidate.blocker() == null) {
                    eligibleBytes += candidate.bytes();
                }
            }
            LOG.info("tool_output_retention sample={} eligible_bytes={} reasons={}", sample.size(), eligibleBytes, blockers);
        } catch (RuntimeException error) {
            LOG.warn("Tool output retention observation failed", error);
        }
    }
}
