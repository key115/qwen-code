package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;

// 【補足】このファイルの役割: Runtime（ワーカープロセス）が「自分は確かにこの払い出し要求で作られた、
// このスコープ用の Runtime である」と名乗る証明（attestation）。永続化済みのエンドポイントを
// 再利用（復元）する前に Runtime から返され、Broker は RuntimeProvisionSeed 等と突き合わせて
// 取り違え（別テナントの Runtime に接続してしまう等）を防ぐ。
// - runtimeInstanceId / runtimeIncarnation: Runtime の ID と、その起動ごとの「生まれ変わり」識別子
//   （同じ ID でもプロセスが再起動すれば incarnation が変わる）
// - leaseId / epoch: RuntimeLease と同じフェンシング識別子
// - provisionRequestId: どの払い出し要求で作られたか、storageId: managed context 用のストレージ ID（任意）

/** Private Runtime proof returned before a restored endpoint is used. （復元したエンドポイントを使う前に返される、Runtime 内部向けの証明） */
public final class RuntimeAttestation {
    private final String runtimeInstanceId;
    private final String runtimeIncarnation;
    private final String leaseId;
    private final long epoch;
    private final RuntimeScope scope;
    private final String provisionRequestId;
    private final String storageId;

    // 【補足】storageId を持たない（managed context でない）場合の補助コンストラクタ。
    public RuntimeAttestation(String runtimeInstanceId,
            String runtimeIncarnation, String leaseId, long epoch,
            RuntimeScope scope, String provisionRequestId) {
        this(runtimeInstanceId, runtimeIncarnation, leaseId, epoch, scope,
                provisionRequestId, null);
    }

    public RuntimeAttestation(String runtimeInstanceId,
            String runtimeIncarnation, String leaseId, long epoch,
            RuntimeScope scope, String provisionRequestId, String storageId) {
        this.storageId = storageId == null ? null
                : ManagedContextProtocol.storageId(storageId);
        this.runtimeInstanceId = BrokerValues.requireId(runtimeInstanceId,
                "runtimeInstanceId");
        this.runtimeIncarnation = BrokerValues.requireId(runtimeIncarnation,
                "runtimeIncarnation");
        this.leaseId = BrokerValues.requireId(leaseId, "leaseId");
        if (epoch <= 0) {
            throw new IllegalArgumentException("epoch must be positive");
        }
        if (scope == null) {
            throw new IllegalArgumentException("scope is required");
        }
        this.epoch = epoch;
        this.scope = scope;
        this.provisionRequestId = BrokerValues.requireId(provisionRequestId,
                "provisionRequestId");
    }

    public String getStorageId() {
        return storageId;
    }

    public String getRuntimeInstanceId() {
        return runtimeInstanceId;
    }

    public String getRuntimeIncarnation() {
        return runtimeIncarnation;
    }

    public String getLeaseId() {
        return leaseId;
    }

    public long getEpoch() {
        return epoch;
    }

    public RuntimeScope getScope() {
        return scope;
    }

    public String getProvisionRequestId() {
        return provisionRequestId;
    }
}
