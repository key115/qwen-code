package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.DispatchTarget;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.time.Duration;
import java.util.List;

/** Hands an admitted Turn's dispatch lease to the Hosted Harness that pushes its events.
 * 受理済み Turn のディスパッチリースを、そのイベントをプッシュする Hosted Harness に引き渡す。
 */
final class AgentTurnHandOff {
    private static final String HARNESS_HELD = "dispatch_owner LIKE '"
            + AgentStateStore.HARNESS_DISPATCH_OWNER_PREFIX + "%'";
    // A pull holder is reached only through its poll, so the dispatcher cannot stream its Turns.
    // プル方式の保有者に到達できるのはそのポーリング経由だけなので、ディスパッチャーはその Turn
    // をストリーミングできない。
    private static final String PULL_HELD = "EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id = ma_turn.tenant_id"
            + " AND s.session_id = ma_turn.session_id AND s.is_harness_pull_held = 1"
            + " AND s.harness_placement_state <> 'RELEASED')";
    // The Harness renews the lease of a Turn it holds while it pushes, so
    // the cancel lane takes such a Turn back without waiting for a lapse.
    // A pull holder keeps its Turn instead and receives the cancel through its poll.
    // Harness がイベントをプッシュしている間は保持中の Turn のリースを更新するため、取消経路は失効を待
    // たずにその Turn を取り戻す。プル方式では保有者が Turn を保持したまま、ポーリングを通して取消を
    // 受け取る。
    static final String HARNESS_HELD_CANCEL = "(status = 'CANCELLING' AND " + HARNESS_HELD
            + " AND NOT " + PULL_HELD + ")";
    private final AgentTurnExecution turnExecution;
    private final JdbcTemplate jdbc;
    private final Clock clock;

    AgentTurnHandOff(AgentTurnExecution turnExecution, JdbcTemplate jdbc, Clock clock) {
        this.turnExecution = turnExecution;
        this.jdbc = jdbc;
        this.clock = clock;
    }

    boolean recordAdmissionHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long lastEventId,
            String harnessOwner, Duration leaseDuration) {
        turnExecution.recordAdmission(tenantId, sessionId, turnId, owner, eventEpoch, lastEventId);
        long now = clock.millis();
        // A cancelling Turn stays with the dispatcher, which delivers the cancel.
        // 取消処理中の Turn は、その取消を配送するディスパッチャーが引き続き保持する。
        return jdbc.update("UPDATE ma_turn SET dispatch_owner = ?, dispatch_lease_until = ?,"
                        + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND dispatch_owner = ?"
                        + " AND status = 'RUNNING'",
                harnessOwner, now + leaseDuration.toMillis(), now, tenantId, sessionId,
                turnId, owner) == 1;
    }

    boolean recordStreamHandOff(String tenantId, String sessionId, String turnId, String owner,
            String eventEpoch, String harnessOwner, Duration leaseDuration) {
        long now = clock.millis();
        return jdbc.update("UPDATE ma_turn SET dispatch_owner = ?, dispatch_lease_until = ?,"
                        + " gmt_modified = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND dispatch_owner = ?"
                        + " AND dispatch_lease_until >= ? AND harness_event_epoch = ?"
                        + " AND status IN ('RUNNING', 'CANCELLING')",
                harnessOwner, now + leaseDuration.toMillis(), now, tenantId, sessionId,
                turnId, owner, now, eventEpoch) == 1;
    }

    List<DispatchTarget> findPullHeldCancels(long now, int limit) {
        return jdbc.query("SELECT tenant_id, session_id, turn_id FROM ma_turn WHERE status = 'CANCELLING'"
                        + " AND " + HARNESS_HELD + " AND dispatch_lease_until >= ?"
                        + " AND (retry_after IS NULL OR retry_after <= ?) AND " + PULL_HELD
                        + " ORDER BY gmt_modified ASC LIMIT ?",
                (row, index) -> new DispatchTarget(row.getString(1), row.getString(2), row.getString(3)),
                now, now, limit);
    }

    /** One delivery per pace across every Java instance; the Harness's lease renewals leave retry_after alone.
     * すべての Java インスタンスを通じて、指定間隔につき配送は1回。Harness のリース更新では
     * retry_after を変更しない。
     */
    boolean paceHeldCancel(String tenantId, String sessionId, String turnId, Duration pace) {
        long now = clock.millis();
        return jdbc.update("UPDATE ma_turn SET retry_after = ?, version = version + 1 WHERE tenant_id = ?"
                        + " AND session_id = ? AND turn_id = ? AND status = 'CANCELLING' AND " + HARNESS_HELD
                        + " AND (retry_after IS NULL OR retry_after <= ?)",
                now + pace.toMillis(), tenantId, sessionId, turnId, now) == 1;
    }
}
