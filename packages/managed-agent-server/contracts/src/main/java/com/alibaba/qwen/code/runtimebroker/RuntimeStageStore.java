package com.alibaba.qwen.code.runtimebroker;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/**
 * Durable Broker staging ledger and single-puller binding claims for Phase 3b
 * runtime-owned background observation.
 *
 * 日本語
 * Phase 3b の「Runtime が所有するバックグラウンド観測」のための、Broker 側の永続的なステージング台帳
 * （staging ledger）と、バインディングごとに 1 つだけの取得者（puller）を決める claim の契約。
 *
 * 【補足】背景: Runtime 上で動くバックグラウンド実行（例: 長時間の Shell）の出力（observation）を、
 * Broker が定期的に Runtime から pull し、DB に一時保存（stage）してから Harness に配信する。
 * 複数の Broker インスタンスが同じ Runtime から重複して pull しないよう、PullerClaim（リース付きの担当権）で
 * 1 バインディング＝1 puller に制限する。
 * 実装は persistence の managedagent/persistence/JdbcRuntimeStageStore.java。
 * 下の default 実装群（と NOOP）は、DB を使わない構成向けの「何もしない／最低限の」振る舞い。
 */
public interface RuntimeStageStore {
    // 【補足】puller 担当権。pullerGeneration は担当が替わるたびに増える世代番号、leaseUntil は担当権の期限。
    public record PullerClaim(
            String bindingId,
            long runtimeGeneration,
            String ownerId,
            long pullerGeneration,
            Instant leaseUntil) {
    }

    // 【補足】pull 対象となる実行 1 件（どのテナント・ワークスペース・セッション・Runtime 上の、どの実行か）。
    public record PullableRun(
            String tenantId,
            String workspaceId,
            String harnessSessionId,
            String runtimeSessionId,
            String bindingId,
            long runtimeGeneration,
            String executionCallId) {
    }

    // 【補足】pull してきた観測エントリ群を保存する要求。claim を添えて、自分がまだ担当者であることを示す。
    public record StageBatchRequest(
            PullerClaim claim,
            String tenantId,
            String workspaceId,
            String harnessSessionId,
            String executionCallId,
            List<Map<String, Object>> entries) {
    }

    // 【補足】保存結果。committed: 保存できたか、stagedThrough: どの配信連番まで保存済みか、
    // terminalSettled: 実行が終了まで届いたか、wakeMarked: Harness を起こす印を付けたか、
    // hardCapReached: セッションの保存上限に達したか。
    public record StageOutcome(
            boolean committed,
            long stagedThrough,
            boolean terminalSettled,
            boolean wakeMarked,
            boolean hardCapReached) {
    }

    // 【補足】すべて default 実装のままの無名クラス。インターフェースのフィールドは暗黙に public static final。
    RuntimeStageStore NOOP = new RuntimeStageStore() {
    };

    public default List<PullableRun> findPullableRuns() {
        return List.of();
    }

    public default PullerClaim claimBindingPuller(
            String bindingId,
            long runtimeGeneration,
            String ownerId,
            Duration leaseDuration) {
        return new PullerClaim(
                bindingId,
                runtimeGeneration,
                ownerId,
                1L,
                Instant.now().plus(leaseDuration));
    }

    public default PullerClaim renewBindingPuller(
            PullerClaim claim,
            Duration leaseDuration) {
        return new PullerClaim(
                claim.bindingId(),
                claim.runtimeGeneration(),
                claim.ownerId(),
                claim.pullerGeneration(),
                Instant.now().plus(leaseDuration));
    }

    public default void releaseBindingPuller(PullerClaim claim) {
    }

    public default long highestStagedSequence(String executionCallId) {
        return 0L;
    }

    public default boolean isSessionAtHardCap(String tenantId, String harnessSessionId) {
        return false;
    }

    // 【補足】default 実装は保存せず、エントリ中の最大 deliverySeq を「保存済み」として返すだけ。
    public default StageOutcome stageBatch(StageBatchRequest request) {
        long max = 0L;
        for (Map<String, Object> entry : request.entries()) {
            Object seq = entry.get("deliverySeq");
            if (seq instanceof Number number && number.longValue() > max) {
                max = number.longValue();
            }
        }
        return new StageOutcome(true, max, false, false, false);
    }

    // 【補足】以下は、ステージ済みの配信を書き手（writerId / writerGeneration）単位で列挙し、
    // 受信確認（acknowledge）で消し込むための操作。acknowledgeOnDetach は publisher 取り外し時に
    // 実行ごとの適用済み連番（appliedThrough）までをまとめて消し込む。
    public default List<Map<String, Object>> listStagedDeliveries(
            String tenantId,
            String harnessSessionId,
            String writerId,
            long writerGeneration) {
        return List.of();
    }

    public default void acknowledgeStagedDeliveries(
            String tenantId,
            String harnessSessionId,
            String writerId,
            long writerGeneration,
            String executionCallId,
            long throughSeq) {
    }

    public default void acknowledgeOnDetach(
            String tenantId,
            String harnessSessionId,
            long writerGeneration,
            Map<String, Long> appliedThrough) {
    }
}
