package com.alibaba.qwen.code.runtimebroker;

import java.net.URI;

// 【補足】このファイルの役割: スケジューラー（RuntimeProvisioner 実装）が物理 Runtime の現状を調べた結果（観測）。
// Broker は保存済みのリソースハンドルを使って RuntimeProvisioner に「この Runtime は今どうなっている？」と問い合わせ
// （照合 = reconciliation）、その答えがこのクラス。Outcome に応じて、再接続・待機・作り直し・停止を決める。
// READY のときだけ接続情報（endpoint, runtimeInstanceId, leaseId, epoch）を持ち、それ以外は持たない。
// インスタンスはコンストラクタが private なので、ready()/starting()/notFound()/conflict()/unknown() の
// ファクトリメソッドで作る。

/** One scheduler reconciliation result for a physical Runtime. （物理 Runtime 1 台に対する、スケジューラーの照合結果 1 件） */
public final class RuntimeObservation {
    public enum Outcome {
        /** An identified Runtime is ready; the Broker must still attest its lease. （特定済みの Runtime が準備完了。ただし Broker は引き続きリースの attestation を行う必要がある） */
        READY,
        /** The original resource is starting; reconcile again without replacement. （元のリソースが起動中。作り直さずに再度照合する） */
        STARTING,
        /** The resource is absent; loss and stop evidence govern recovery authority. （リソースが存在しない。復旧してよいかは喪失証拠と停止証拠で決まる） */
        NOT_FOUND,
        /** Resource identity conflicts; automatic recovery must stop. （リソースの識別情報が食い違う。自動復旧は止めなければならない） */
        CONFLICT,
        /** No conclusive observation; retry without treating uncertainty as loss. （決定的な観測が得られない。不確かさを喪失とみなさずに再試行する） */
        UNKNOWN
    }

    private final Outcome outcome;
    private final RuntimeResourceHandle handle;
    private final URI endpoint;
    private final String runtimeInstanceId;
    private final String leaseId;
    private final long epoch;
    private final RuntimeRecoveryEvidence lossEvidence;
    private final RuntimeRecoveryEvidence stopEvidence;

    private RuntimeObservation(Outcome outcome,
            RuntimeResourceHandle handle, URI endpoint,
            String runtimeInstanceId, String leaseId, long epoch) {
        this(outcome, handle, endpoint, runtimeInstanceId, leaseId, epoch, null, null);
    }

    private RuntimeObservation(Outcome outcome, RuntimeResourceHandle handle,
            URI endpoint, String runtimeInstanceId, String leaseId, long epoch,
            RuntimeRecoveryEvidence lossEvidence, RuntimeRecoveryEvidence stopEvidence) {
        this.lossEvidence = lossEvidence;
        this.stopEvidence = stopEvidence;
        if (outcome == null) {
            throw new IllegalArgumentException("outcome is required");
        }
        if (outcome == Outcome.READY) {
            if (handle == null || endpoint == null
                    || runtimeInstanceId == null || leaseId == null
                    || epoch <= 0) {
                throw new IllegalArgumentException(
                        "ready observation is incomplete");
            }
            this.endpoint = BrokerValues.requireOrigin(endpoint, "endpoint");
            this.runtimeInstanceId = BrokerValues.requireId(
                    runtimeInstanceId, "runtimeInstanceId");
            this.leaseId = BrokerValues.requireId(leaseId, "leaseId");
        } else {
            if (endpoint != null || runtimeInstanceId != null
                    || leaseId != null || epoch != 0) {
                throw new IllegalArgumentException(
                        "non-ready observation contains a lease");
            }
            this.endpoint = null;
            this.runtimeInstanceId = null;
            this.leaseId = null;
        }
        this.outcome = outcome;
        this.handle = handle;
        this.epoch = epoch;
    }

    public static RuntimeObservation ready(RuntimeResourceHandle handle,
            URI endpoint, String runtimeInstanceId, String leaseId,
            long epoch) {
        return new RuntimeObservation(Outcome.READY, handle, endpoint,
                runtimeInstanceId, leaseId, epoch);
    }

    public static RuntimeObservation starting(RuntimeResourceHandle handle) {
        return new RuntimeObservation(Outcome.STARTING, handle, null, null,
                null, 0);
    }

    public static RuntimeObservation notFound() {
        return new RuntimeObservation(Outcome.NOT_FOUND, null, null, null,
                null, 0);
    }

    // 【補足】証拠付きの NOT_FOUND。loss は JOURNAL_LOST の証拠が必須、stop は任意だが渡すなら WRITERS_STOPPED であること。
    // 証拠があることで、Broker は「本当に消えた」と判断して作り直し等の復旧を進められる。
    public static RuntimeObservation notFound(RuntimeRecoveryEvidence loss,
            RuntimeRecoveryEvidence stop) {
        if (loss == null || loss.fact() != RuntimeRecoveryEvidence.Fact.JOURNAL_LOST
                || stop != null && stop.fact() != RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED) {
            throw new IllegalArgumentException("Loss evidence is required");
        }
        return new RuntimeObservation(Outcome.NOT_FOUND, loss.resourceHandle(),
                null, null, null, 0, loss, stop);
    }

    public RuntimeRecoveryEvidence getLossEvidence() {
        return lossEvidence;
    }

    public RuntimeRecoveryEvidence getStopEvidence() {
        return stopEvidence;
    }

    public static RuntimeObservation conflict(RuntimeResourceHandle handle) {
        return new RuntimeObservation(Outcome.CONFLICT, handle, null, null,
                null, 0);
    }

    public static RuntimeObservation unknown(RuntimeResourceHandle handle) {
        return new RuntimeObservation(Outcome.UNKNOWN, handle, null, null,
                null, 0);
    }

    public Outcome getOutcome() {
        return outcome;
    }

    public RuntimeResourceHandle getHandle() {
        return handle;
    }

    public URI getEndpoint() {
        return endpoint;
    }

    public String getRuntimeInstanceId() {
        return runtimeInstanceId;
    }

    public String getLeaseId() {
        return leaseId;
    }

    public long getEpoch() {
        return epoch;
    }

    /**
     * Whether this observation names the same physical Runtime as the saved
     * resource handle and lease. Identity only: the caller still judges the
     * outcome, and a READY observation is attested separately.
     *
     * 日本語
     * この観測が、保存済みのリソースハンドルおよびリースと同じ物理 Runtime を指しているか。
     * 判定するのは識別情報だけで、結果（outcome）の判断は呼び出し側が行い、READY の観測は別途 attestation される。
     */
    public boolean matchesRuntime(RuntimeResourceHandle handle, RuntimeLease lease) {
        return handle != null && lease != null
                && handle.equals(this.handle)
                && lease.getRuntimeInstanceId().equals(runtimeInstanceId)
                && lease.getLeaseId().equals(leaseId)
                && lease.getEpoch() == epoch
                && lease.getEndpoint().equals(endpoint);
    }
}
