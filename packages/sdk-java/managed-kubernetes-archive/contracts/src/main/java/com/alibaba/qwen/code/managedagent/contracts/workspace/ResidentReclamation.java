package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.time.Instant;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.digest;

// 【補足】このファイルの役割: 常駐（Resident）ワークスペースの Pod を回収（reclamation）したとき、
// 元のプラットフォーム側の後片付けが本当に完了したかを検証する。
// - Baseline: 回収前に記録した基準状態（ノードの bootId、Lease の更新時刻など）
// - Receipt: 回収後に観測した結果（Pod 削除時刻、終了時刻、観測時刻など）
// verifyReceipt() は「受領証が元のリソースに対応し、基準状態のダイジェストが一致し、データ方針が想定どおりで、
// 観測時刻が終了時刻以降である」ことを確認し、満たさなければ 409（resident_reclamation_incomplete）を投げる。
// runtime-kubernetes の ResidentWorkspaceReclamation や persistence の ResidentWorkspaceRetirementStore から使われる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public final class ResidentReclamation {
    private ResidentReclamation() { }
    // 【補足】データの扱い方針の識別子。「同一テナントの管理者に引き渡すためデータは保持する」の第 1 版を表す。
    public static final String DATA_POLICY = "retain-same-tenant-admin-handoff/1";

    public record Baseline(String finalizer, String bootId, String nodeResourceVersion, String nodeHeartbeat,
            String leaseUid, String leaseResourceVersion, String leaseRenewTime, String attachmentUid) { }

    public record Receipt(String resourceIdentity, String baselineDigest, String podResourceVersion,
            String deletionTimestamp, String finishedAt, String nodeResourceVersion, String nodeHeartbeat,
            String leaseResourceVersion, String leaseRenewTime, String observedAt, String dataPolicy) { }

    public static void verifyReceipt(RuntimeBindingRecord original, Baseline baseline, Receipt receipt) {
        require(receipt != null && receipt.resourceIdentity().equals(original.getResourceHandle().getValue().get("identity"))
                && receipt.baselineDigest().equals(digest(baseline)) && DATA_POLICY.equals(receipt.dataPolicy())
                && receipt.observedAt() != null && receipt.finishedAt() != null && receipt.deletionTimestamp() != null
                && !Instant.parse(receipt.observedAt()).isBefore(Instant.parse(receipt.finishedAt())));
        // 【補足】戻り値は使わず、削除時刻が ISO 8601 として解釈できるか（不正なら例外）だけを確認している。
        Instant.parse(receipt.deletionTimestamp());
    }
    private static void require(boolean valid) {
        if (!valid) {
            throw unavailable();
        }
    }
    private static RuntimeBrokerException unavailable() {
        return new RuntimeBrokerException(409, "resident_reclamation_incomplete", "Original platform cleanup is incomplete.", false);
    }
}
