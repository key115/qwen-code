package com.alibaba.qwen.code.managedagent.workspace;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ChildActorId;
import org.springframework.stereotype.Component;

import java.util.Map;

/**
 * H4b: the idempotent admission of a child Session's own lifecycle close.
 * The close cascade admits under a stable key re-derived from the child
 * run, so a contested admission replays its receipt instead of minting a
 * second operation, and a finished child (relay `done`) closes through the
 * exact same admission its parent's close would have taken. The child
 * close authority comes from the persisted child lineage and the original
 * creation identity; it survives a later revocation of execution grants.
 *
 * H4b。子 Session 自身をライフサイクル上で閉じる冪等な受け入れ処理。閉鎖の連鎖では子の実行から
 * 同じキーを導出する。競合時には2つ目の操作を作らず既存の受領記録を返し、完了した子（中継の
 * done）も親の閉鎖時とまったく同じ経路で閉じる。閉鎖の権限は永続化した子の系譜と元の作成主体から
 * 得られ、その後に実行権限が取り消されても維持される。
 */
@Component
public class ChildLifecycleAdmissions {
    private final SessionLifecycleStore store;
    private final RequestDigests digests;
    private final RuntimeWarmer runtimeWarmer;

    public ChildLifecycleAdmissions(SessionLifecycleStore store,
            RequestDigests digests, RuntimeWarmer runtimeWarmer) {
        this.store = store;
        this.digests = digests;
        this.runtimeWarmer = runtimeWarmer;
    }

    /** Whether this host can close a Workspace Session at all. Without it
     * no close is ever admitted, so a caller must not hold anything else
     * (a parent's settlement) hostage to one. The one exception is a
     * worktree run's merge (#13753 I2), which runs only once its child is
     *
     * このホストが Workspace の Session を閉じられるかどうか。閉じられないホストでは閉鎖は受理され
     * ないので、それを待って親の確定など他の処理を遅らせない。唯一の例外は worktree 実行のマージ
     * （#13753 I2）で、子が閉じてからに限り実行するため、閉鎖できるホストを待つ。
     * closed: that run waits for a host that can close it. */
    public boolean closeSupported() {
        return runtimeWarmer != null && runtimeWarmer.supportsWorkspaceClose();
    }

    /** Admits the child Session's idempotent close, or replays the
     * admission already in flight under this key. The caller's duty is
     * only to dispatch; an active Turn or an unavailable Runtime lane
     *
     * 子 Session を閉じる操作を冪等に受理するか、同一キーですでに進行中ならその受理結果を再生する。
     * 呼び出し元は配送だけを担う。アクティブな Turn がある場合や Runtime 経路が利用不能な場合は例外
     * を出し、推測で確定せず閉鎖を再試行できるようにする。
     * throws so the close re-arms instead of settling on suspicion. */
    public OperationAdmission admitChildClose(String tenantId,
            String parentSessionId, String childSessionId,
            String childRunId) {
        String actor = ChildActorId.of(parentSessionId);
        return store.beginChildClose(tenantId, parentSessionId, childSessionId, childRunId,
                digests.digest(Map.of("actorId", actor)),
                "child-close-" + childRunId,
                digests.digest(Map.of("sessionId", childSessionId,
                        "operation", "CLOSE_SESSION")),
                runtimeWarmer != null && runtimeWarmer.supportsWorkspaceClose());
    }
}
