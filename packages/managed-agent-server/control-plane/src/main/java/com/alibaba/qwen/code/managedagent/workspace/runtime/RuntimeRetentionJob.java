package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeRetention;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;

// 【補足】このファイルの役割: 古くなった Runtime 関連レコード（バインディング・ツール実行・セッション）を
// DB から定期的に少しずつ削除する「保持期間（retention）掃除」のジョブ。
// - Bean 化は server の config/RuntimeRetentionConfiguration.java（runtime-broker.enabled と
//   retention.enabled が true のときだけ。スレッド 1 本の専用スケジューラ runtimeRetentionScheduler で動く）。
// - 実際の削除処理は RuntimeRetention（実装は JdbcRuntimeRetention）の sweep()。
// - 1 回の実行では batchSize 件だけ処理し、続きの位置（cursor）をフィールドに覚えて次回に再開する。
//   一度に全件消すと DB に長いロックや大きな負荷がかかるため、このように分割している。
// @Service ではなく設定クラスから new されるため、クラス自体にはアノテーションが無い。
public final class RuntimeRetentionJob {
    private static final Logger LOG = LoggerFactory.getLogger(RuntimeRetentionJob.class);
    private final RuntimeRetention retention;
    private final ManagedAgentSettings.RuntimeBroker.Retention settings;
    // 【補足】前回の sweep が返した再開位置。null なら先頭から。メモリ上だけに持つので、再起動すると先頭からやり直す。
    private RuntimeRetention.Cursor cursor;

    public RuntimeRetentionJob(RuntimeRetention retention, ManagedAgentSettings properties) {
        this.retention = retention;
        this.settings = properties.getRuntimeBroker().getRetention();
    }

    // 【補足】前回の終了から一定間隔（既定 1 分）ごとに実行される。結果件数と所要時間をログに出す。
    // 失敗しても例外を外へ投げず警告ログだけ出し、次回の実行（tick）で cursor の位置から再試行する。
    @Scheduled(scheduler = "runtimeRetentionScheduler",
            fixedDelayString = "${qwen.managed-agent.runtime-broker.retention.scan-delay:1m}")
    public void tick() {
        long started = System.nanoTime();
        try {
            var result = runOnce();
            LOG.info("runtime_retention bindings_scanned={} children_scanned={} skipped={}"
                            + " executions_deleted={} sessions_deleted={} bindings_deleted={} duration_ms={}",
                    result.bindingsScanned(), result.childrenScanned(), result.skipped(),
                    result.executionsDeleted(), result.sessionsDeleted(), result.bindingsDeleted(),
                    (System.nanoTime() - started) / 1_000_000);
        } catch (RuntimeException error) {
            LOG.warn("Runtime retention failed; retrying on the next scheduled tick", error);
        }
    }

    // 【補足】1 バッチ分の掃除を実行し、次回用の cursor を保存する。synchronized により、
    // スケジュール実行とテスト等からの直接呼び出しが同時に走って cursor を壊すことを防ぐ。
    public synchronized RuntimeRetention.BatchResult runOnce() {
        var result = retention.sweep(settings.getMaxAge(), settings.getBatchSize(), cursor);
        cursor = result.cursor();
        return result;
    }
}
