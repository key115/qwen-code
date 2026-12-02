package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.AcceptanceEvidence;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;

/**
 * D7-2 of #14122: the one rule for an operation whose command's acceptance
 * is unknown. Such an operation is parked {@code recovery_blocked}; no claim
 * takes it and nothing sends it again. This reconciler alone settles it, and
 * only from its kind's {@link AcceptanceEvidence}: committed evidence
 * completes it, evidence that the command can no longer land fails it with
 * the proven code, and anything else parks it for another
 * {@link #RECHECK}. A lifecycle operation's {@code recovery_blocked} is a
 * different thing, a published wait the lifecycle coordinator re-drives, and
 * never reaches this scan. Session kinds come from one Session-scoped scan; a
 * kind outside any Session, such as an SSH Workspace registration, lists its
 * own parked rows. The scan runs on the shared recovery scheduler, so it only
 * lists due rows and hands each to the executor: evidence may block (an SSH
 * probe waits on its node), and it must never hold up another coordinator's
 * recovery tick. A row still being reconciled is not handed out again.
 *
 * #14122 の D7-2。コマンドの受理結果が不明な操作には1つの規則を適用する。
 * 操作を recovery_blocked で保留し、誰にも処理権を渡さず再送しない。この照合処理だけが種別固有
 * の AcceptanceEvidence により確定する。コミットの証拠があれば完了、もはや成立し得ない証拠があれ
 * ば確認済みのコードで失敗、それ以外は次の RECHECK まで保留する。ライフサイクル操作の
 * recovery_blocked は、ライフサイクルコーディネーターが再実行する公開の待機状態であり、
 * この走査の対象外である。Session に属する種類は共通の Session 単位の走査で取得し、SSH
 * Workspace 登録など Session 外の種類は自身の保留行を列挙する。共有の復旧スケジューラーでは期限
 * に達した行だけを列挙して実行器へ渡す。SSH プローブがノードを待つ場合など、証拠の取得で別の
 * コーディネーターの復旧周期を止めないためである。照合中の行は再配布しない。
 */
@Component
public class OperationReconciler {
    private static final Logger LOG = LoggerFactory.getLogger(
            OperationReconciler.class);
    private static final int SCAN_LIMIT = 50;
    /** How often a parked operation reads its evidence again. （保留中の操作が証拠を読み直す間隔。） */
    static final Duration RECHECK = Duration.ofMinutes(5);

    private final SessionLifecycleStore store;
    private final Map<String, AcceptanceEvidence> evidence;
    private final ExecutorService executor;
    private final Clock clock;
    private final Set<String> active = ConcurrentHashMap.newKeySet();

    public OperationReconciler(SessionLifecycleStore store,
            List<AcceptanceEvidence> evidence, @Qualifier("managedAgentExecutor") ExecutorService executor,
            @Qualifier("managedAgentClock") Clock clock) {
        this.store = store;
        this.executor = executor;
        this.evidence = new LinkedHashMap<>();
        for (AcceptanceEvidence source : evidence) {
            if (this.evidence.put(source.kind(), source) != null) {
                throw new IllegalStateException(
                        "Two evidence sources for " + source.kind());
            }
        }
        this.clock = clock;
    }

    @Scheduled(scheduler = "managedAgentScheduler", fixedDelayString =
            "${qwen.managed-agent.dispatch.scan-delay:1s}")
    public void reconcile() {
        for (ParkedOperation parked : store.findParkedOperations(
                SCAN_LIMIT)) {
            dispatch(parked);
        }
        for (AcceptanceEvidence source : evidence.values()) {
            for (ParkedOperation parked : source.parked(SCAN_LIMIT)) {
                dispatch(parked);
            }
        }
    }

    private void dispatch(ParkedOperation parked) {
        String key = parked.kind() + "\n" + parked.tenantId() + "\n"
                + parked.sessionId() + "\n" + parked.operationId();
        if (!active.add(key)) {
            return;
        }
        try {
            executor.execute(() -> {
                try {
                    reconcile(parked);
                } finally {
                    active.remove(key);
                }
            });
        } catch (RejectedExecutionException closed) {
            active.remove(key);
        }
    }

    private void reconcile(ParkedOperation parked) {
        AcceptanceEvidence source = evidence.get(parked.kind());
        try {
            AcceptanceVerdict verdict = source == null
                    ? AcceptanceVerdict.unknown()
                    : source.read(parked).orElse(null);
            // Empty is a row that left the parked state since the scan; the
            // settle itself applies only to a row that is still parked.
            // 空の結果は、走査後に行が保留状態を離れたことを意味する。確定処理は現在も保留中の行だけに適用
            // する。
            if (verdict != null) {
                settle(source, parked, verdict);
            }
        } catch (RuntimeException error) {
            // Unreadable evidence must not pin the row at the head of the
            // page: it waits a whole recheck like any unproven one.
            // 証拠が読めない行をページの先頭に留めない。他の未確定の行と同じく再検査の間隔を1回分待つ。
            LOG.warn("Parked operation reconciliation failed tenant={}"
                            + " session={} operation={} kind={} failure={}",
                    parked.tenantId(), parked.sessionId(),
                    parked.operationId(), parked.kind(), error.getMessage());
            try {
                settle(source, parked, AcceptanceVerdict.unknown());
            } catch (RuntimeException ignored) {
                // The next scan retries the whole reconciliation.
                // 次の走査で照合全体を再試行する。
            }
        }
    }

    private void settle(AcceptanceEvidence source, ParkedOperation parked,
            AcceptanceVerdict verdict) {
        if (source == null) {
            store.settleParkedOperation(parked, verdict, recheckAt());
        } else {
            source.settle(store, parked, verdict, recheckAt());
        }
    }

    private long recheckAt() {
        return Math.addExact(clock.millis(), RECHECK.toMillis());
    }
}
