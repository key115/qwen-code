package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * The lookup cooldown shared by sequential execution observers.
 * A lookup that just ran is the freshest answer any sequential observer
 * can act on; without the cooldown every observation fans through to the
 * worker (issue #13183 saw hundreds of status calls per execution).
 *
 * <p>Extracted from {@link RuntimeBrokerService} as the first P1 internal
 * seam, now owned by RuntimeExecutionReconciler. The service owns the
 * scheduler this class schedules eviction on,
 * so the cooldown has no lifecycle of its own.
 *
 * 順次実行される実行状態の観測で共有する、照会の抑制期間。直前の照会結果は、続く観測で利用できる
 * 最も新しい応答である。抑制期間がなければ毎回ワーカーを呼び出すことになり、issue #13183 では 1
 * 実行につき数百回の状態照会が観測された。P1 の最初の内部的な分離箇所として
 * RuntimeBrokerService から抽出し、現在の所有者は RuntimeExecutionReconciler である。
 * キャッシュ削除を予約するスケジューラーはサービスが所有するため、このクラスは独立した
 * ライフサイクルを持たない。
 */
final class ExecutionObservationCooldown {
    // Sequential observations inside this window share one Runtime lookup.
    // この期間内に順次行われる観測では、Runtime への照会 1 回分の結果を共有する。
    static final Duration WINDOW = Duration.ofSeconds(1);

    private final ConcurrentMap<String, CooledObservation> entries =
            new ConcurrentHashMap<>();
    private final Clock clock;
    private final ScheduledExecutorService scheduler;

    ExecutionObservationCooldown(Clock clock, ScheduledExecutorService scheduler) {
        this.clock = clock;
        this.scheduler = scheduler;
    }

    /**
     * The cached answer to replay for a cooled execution, or null when the
     * caller must run a fresh lookup.
     *
     * 照会の抑制期間中に同じ実行について返すキャッシュ済みの応答。新たに照会する必要がある場合は
     * null。
     */
    ExecutionReconciliation cooled(String executionId, ToolExecutionRecord current) {
        CooledObservation cooledObservation = entries.get(executionId);
        if (cooledObservation != null
                && clock.instant().isBefore(cooledObservation.deadline())) {
            ExecutionReconciliation cached = cooledObservation.reconciliation();
            if (cached.getRecord().isTerminal()) {
                return cached;
            }
            // A cancel can land between observations; keep the newer row.
            // 各観測の間にキャンセルが入る可能性があるので、新しい方の行を残す。
            ToolExecutionRecord freshest =
                    cached.getRecord().getVersion() > current.getVersion()
                            ? cached.getRecord() : current;
            return new ExecutionReconciliation(freshest,
                    cached.getOutcome(),
                    cached.getRuntimeState());
        }
        return null;
    }

    void stamp(String executionId, ExecutionReconciliation reconciliation) {
        Instant deadline = clock.instant().plus(WINDOW);
        CooledObservation observation = new CooledObservation(reconciliation,
                deadline);
        entries.put(executionId, observation);
        try {
            // The eviction consults the same clock as the deadline check, so
            // a service clock that moves differently from the scheduler's
            // wall time can never evict an entry its reads still consider
            // fresh.
            // キャッシュ削除には期限判定と同じ時計を使う。サービスの時計とスケジューラーの実時間の進み方が
            // 異なっていても、照会側がまだ新鮮とみなす記録を早まって削除しない。
            scheduler.schedule(() -> {
                if (!clock.instant().isBefore(observation.deadline())) {
                    entries.remove(executionId, observation);
                }
            }, WINDOW.toMillis(), TimeUnit.MILLISECONDS);
        } catch (RuntimeException ignored) {
            // A closing service keeps no cooldown state.
            // 終了処理中のサービスは照会抑制の状態を保持しない。
            entries.remove(executionId, observation);
        }
    }

    private record CooledObservation(ExecutionReconciliation reconciliation,
            Instant deadline) {
    }
}
