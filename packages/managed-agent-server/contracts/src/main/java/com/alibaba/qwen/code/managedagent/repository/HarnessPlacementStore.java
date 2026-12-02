package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;

import java.util.List;
import java.util.Map;
import java.util.Set;

public interface HarnessPlacementStore {
    public static final String RELEASE_DOMAIN = "hosted_harness_release";

    public record Placement(String tenantId, String sessionId, String workspaceId,
            String instanceId, String bootId, long epoch, String state) {
    }

    /** {@code hasHead}: whether the Session has a managed head to load; without one the claim is placement-only. （{@code hasHead} は、Session に読み込み対象のマネージドな先頭行があるかを示す。ない場合は配置の処理権だけを取得する。） */
    public record Claim(Placement placement, long reservedUntil, boolean hasHead) {
    }

    /** A claim candidate; its placement has no instance when the Session has never been placed. （処理権の取得候補。Session が一度も配置されていない場合、その配置にはインスタンスがない。） */
    public record Candidate(Placement placement, boolean hasHead) {
    }

    /**
     * A placement with whether a work poller holds it, reached only through its poll, and whether that holder
     * still counts as live: inside its claim reservation, or holding a live writer lease once it acquired.
     *
     * 日本語
     * 配置に加え、自身のポーリングでしか到達できない作業取得側がその配置を保持するか、さらにその保持者が
     * まだ有効かを示す。処理権の予約期間内、または書き手として取得した有効なリースの保持中なら有効。
     */
    public record Holder(Placement placement, boolean pullHeld, boolean live) {
    }

    public Placement get(String tenant, String session);

    /** The placement with its pull-held state; a null placement when the Session has none. （配置と、プル側が保持しているかどうか。Session に配置がない場合、配置は null。） */
    public Holder holder(String tenant, String session);

    /** This holder process's placement of the Session with this id, or null when it has none or the id is ambiguous. （この保持プロセスに属し、指定 ID の Session に対応する配置。該当するものがないか ID が曖昧な場合は null。） */
    public Placement placementOf(String instance, String boot, String session);

    public boolean hasUnreleasedOwnership(String instance, String boot);

    /** Finds expired clean suspensions whose owners are not protected from background reclamation. （所有者がバックグラウンド回収の保護対象でなく、期限を過ぎた正常な一時停止を検索する。） */
    public List<Placement> findExpiredSuspensions(Set<String> excludedInstanceIds, int limit);

    public Map<String, Object> releaseReceipt(String tenant, String session, long epoch, String operationId);

    public Placement assign(String tenant, String session, String instance, String boot);

    public Placement assignForLifecycle(OperationRecord operation, String instance, String boot);

    public boolean quiesce(String tenant, String session, Placement expected);

    public Placement takeover(String tenant, String session, Placement expected, String instance, String boot);

    public Placement takeoverForLifecycle(OperationRecord operation, Placement expected, String instance, String boot);

    /** Records claim demand once and returns its age in database milliseconds. （処理権の要求を一度だけ記録し、要求からの経過時間をデータベース時刻基準のミリ秒で返す。） */
    public long recordDemand(String tenant, String session);

    /**
     * Takes over the placement, or places a Session never placed, for a poller and reserves the new placement for
     * that poller alone; a pull-held claim is then reached only through the poller's own poll.
     *
     * 日本語
     * 作業取得側のために配置を引き継ぐか、一度も配置されていない Session を配置する。新しい配置は
     * その取得側だけに予約し、その後プル側が保持する処理権には当該取得側自身のポーリングからのみ到達できる。
     */
    public Claim claim(String tenant, String session, Placement expected, String instance, String boot,
            boolean pullHeld);

    /** Whether this instance and boot hold a pull-held placement that has not been released. （このインスタンスと起動 ID が、まだ解放していないプル側の配置を保持するかを返す。） */
    public boolean holdsPullHeld(String instance, String boot);

    /** Placed Sessions with claim demand, no live reservation and no live writer, oldest demand first. （処理権の要求があり、有効な予約も書き手もいない配置済み Session を、要求が古い順に返す。） */
    public List<Placement> findClaimCandidates(int limit);

    /** The candidates of a poller that can take a placement-only claim: also Sessions never placed. （配置だけの処理権を取得できる取得側の候補。一度も配置されていない Session も含む。） */
    public List<Candidate> findFirstPlacementCandidates(int limit);

    /** Live claims that this instance and boot have not yet consumed by acquiring a writer. （このインスタンスと起動 ID がまだ書き手を取得しておらず、消費していない有効な処理権。） */
    public List<Claim> findReservedClaims(String instance, String boot, int limit);

    public static String releaseId(long epoch) {
        return "placement:" + epoch;
    }
}
