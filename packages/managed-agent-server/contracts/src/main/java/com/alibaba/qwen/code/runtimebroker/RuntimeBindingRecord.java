package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.time.Instant;
import java.util.Objects;

// 【補足】このファイルの役割: 物理 Managed Runtime 1 台（の 1 世代）の割り当て状態を表す、DB に永続化される不変レコード。
// 「バインディング（binding）」= 払い出し要求（RuntimeProvisionRequest）と、実際に起動した Runtime（lease / resourceHandle）の対応付け。
// RuntimeBindingRepository（JDBC 実装）で保存され、runtime-broker の RuntimeBrokerService が状態遷移させる。
// 主なフィールド:
// - generation: 世代番号。Runtime を作り直すと増え、古い世代向けの操作を弾くのに使う
// - provisionSeed / lease / resourceHandle / attestationGeneration: 起動前に決めた識別情報、接続情報、
//   物理リソースのハンドル、attestation（正当性確認）に成功した回数
// - drainRequested / drainReceipt: ドレイン要求の有無と、ドレイン完了（停止）の証明
// - operationOwner / operationLeaseUntil / operationGeneration: 操作権（どの Broker が操作中か）とそのリース
// - lossEvidence / stopEvidence: 「ジャーナル喪失」「書き手停止」の復旧用証拠（RuntimeRecoveryEvidence）
// - version: 楽観的ロック用、last*At: ヘルスチェック・照合・最終アクティブの各時刻
// 不変オブジェクトなので、変更は with*() で新しいインスタンスを作る。コンストラクタが多くの整合性条件を検査するため、
// 不正な組み合わせのレコードはそもそも作れない（例: durable な READY なのに attestation されていない、など）。

/** Durable state for one physical Managed Runtime generation. （物理 Managed Runtime の 1 世代分の永続的な状態） */
public final class RuntimeBindingRecord {
    // 【補足】状態:
    // - PROVISIONING: 起動中 / READY: 利用可能 / DRAINING: ドレイン中（新規受け付け停止、既存作業の完了待ち）
    // - LOST: Runtime を見失った（復旧処理の対象） / RECOVERY_BLOCKED: 自動復旧できず停止中
    // - OPERATOR_RECOVERY: 運用者による手動復旧待ち / FAILED: 失敗 / RELEASED: 解放済み
    public enum State {
        PROVISIONING,
        READY,
        DRAINING,
        LOST,
        RECOVERY_BLOCKED,
        OPERATOR_RECOVERY,
        FAILED,
        RELEASED
    }

    private final String bindingId;
    private final RuntimeProvisionRequest request;
    private final RuntimeProvisionSeed provisionSeed;
    private final long generation;
    private final State state;
    private final RuntimeLease lease;
    private final RuntimeResourceHandle resourceHandle;
    private final long attestationGeneration;
    private final boolean drainRequested;
    private final String operationOwner;
    private final Instant operationLeaseUntil;
    private final long operationGeneration;
    private final long version;
    private final Instant lastHealthAt;
    private final Instant lastReconciledAt;
    private final Instant lastActiveAt;
    private final RuntimeRecoveryEvidence lossEvidence;
    private final RuntimeRecoveryEvidence stopEvidence;
    private final RuntimeDrainReceipt drainReceipt;

    // 【補足】以下 4 つのコンストラクタは、引数の少ない旧来の呼び出し向けに、足りない項目を null / 0 で補って
    // 最後の完全版コンストラクタに委譲する（テレスコーピング・コンストラクタ）。
    public RuntimeBindingRecord(String bindingId,
            RuntimeProvisionRequest request, long generation, State state,
            RuntimeLease lease, boolean drainRequested,
            String operationOwner, Instant operationLeaseUntil,
            long operationGeneration, long version, Instant lastHealthAt,
            Instant lastActiveAt) {
        this(bindingId, request, null, generation, state, lease, null, 0,
                drainRequested, operationOwner, operationLeaseUntil,
                operationGeneration, version, lastHealthAt, null,
                lastActiveAt);
    }

    public RuntimeBindingRecord(String bindingId,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed provisionSeed, long generation, State state,
            RuntimeLease lease, boolean drainRequested,
            String operationOwner, Instant operationLeaseUntil,
            long operationGeneration, long version, Instant lastHealthAt,
            Instant lastActiveAt) {
        this(bindingId, request, provisionSeed, generation, state, lease,
                null, 0, drainRequested, operationOwner,
                operationLeaseUntil, operationGeneration, version,
                lastHealthAt, null, lastActiveAt);
    }

    public RuntimeBindingRecord(String bindingId,
            RuntimeProvisionRequest request,
            RuntimeProvisionSeed provisionSeed, long generation, State state,
            RuntimeLease lease, RuntimeResourceHandle resourceHandle,
            long attestationGeneration, boolean drainRequested,
            String operationOwner, Instant operationLeaseUntil,
            long operationGeneration, long version, Instant lastHealthAt,
            Instant lastReconciledAt, Instant lastActiveAt) {
        this(bindingId, request, provisionSeed, generation, state, lease,
                resourceHandle, attestationGeneration, drainRequested,
                operationOwner, operationLeaseUntil, operationGeneration,
                version, lastHealthAt, lastReconciledAt, lastActiveAt, null, null);
    }

    public RuntimeBindingRecord(String bindingId, RuntimeProvisionRequest request,
            RuntimeProvisionSeed provisionSeed, long generation, State state,
            RuntimeLease lease, RuntimeResourceHandle resourceHandle,
            long attestationGeneration, boolean drainRequested,
            String operationOwner, Instant operationLeaseUntil,
            long operationGeneration, long version, Instant lastHealthAt,
            Instant lastReconciledAt, Instant lastActiveAt,
            RuntimeRecoveryEvidence lossEvidence, RuntimeRecoveryEvidence stopEvidence) {
        this(bindingId, request, provisionSeed, generation, state, lease, resourceHandle,
                attestationGeneration, drainRequested, operationOwner, operationLeaseUntil,
                operationGeneration, version, lastHealthAt, lastReconciledAt, lastActiveAt,
                lossEvidence, stopEvidence, null);
    }

    public RuntimeBindingRecord(String bindingId, RuntimeProvisionRequest request,
            RuntimeProvisionSeed provisionSeed, long generation, State state,
            RuntimeLease lease, RuntimeResourceHandle resourceHandle,
            long attestationGeneration, boolean drainRequested,
            String operationOwner, Instant operationLeaseUntil,
            long operationGeneration, long version, Instant lastHealthAt,
            Instant lastReconciledAt, Instant lastActiveAt,
            RuntimeRecoveryEvidence lossEvidence, RuntimeRecoveryEvidence stopEvidence,
            RuntimeDrainReceipt drainReceipt) {
        // 【補足】完全版コンストラクタ。主な検査:
        // 1. 必須項目と数値の範囲（generation は 1 以上など）
        // 2. 操作権の owner とリース期限は「両方あり」か「両方なし」のどちらか
        // 3. lease は provisionSeed から作られたものであること、resourceHandle の種類はプロビジョナー種別と一致すること
        // 4. 永続的な識別情報が必要な配置（requiresDurableIdentity）の READY は、seed・lease・handle・attestation・照合時刻が揃っていること
        // 5. 復旧用証拠は種類と識別情報が一致し、喪失証拠はフェンスされた状態（LOST / RELEASED / OPERATOR_RECOVERY）でのみ、
        //    停止証拠は同じホストドメインの喪失証拠がある場合のみ持てる
        // 6. ドレイン受領証は、ドレイン要求済みで、かつこのバインディングに一致する場合のみ持てる
        this.bindingId = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (request == null) {
            throw new IllegalArgumentException("request is required");
        }
        if (generation <= 0) {
            throw new IllegalArgumentException("generation must be positive");
        }
        if (state == null) {
            throw new IllegalArgumentException("state is required");
        }
        if ((operationOwner == null) != (operationLeaseUntil == null)) {
            throw new IllegalArgumentException(
                    "operation owner and lease must be set together");
        }
        if (operationOwner != null) {
            BrokerValues.requireId(operationOwner, "operationOwner");
            if (operationGeneration <= 0) {
                throw new IllegalArgumentException(
                        "claimed operation generation must be positive");
            }
        } else if (operationGeneration < 0) {
            throw new IllegalArgumentException(
                    "operationGeneration must be non-negative");
        }
        if (version < 0) {
            throw new IllegalArgumentException("version must be non-negative");
        }
        if (attestationGeneration < 0) {
            throw new IllegalArgumentException(
                    "attestationGeneration must be non-negative");
        }
        if (lastActiveAt == null) {
            throw new IllegalArgumentException("lastActiveAt is required");
        }
        if (provisionSeed != null && lease != null
                && !provisionSeed.matches(lease)) {
            throw new IllegalArgumentException(
                    "lease must preserve provision credentials");
        }
        if (resourceHandle != null && !request.getProvisionerKind().equals(
                resourceHandle.getKind())) {
            throw new IllegalArgumentException(
                    "resource handle kind must match the provisioner");
        }
        if (request.requiresDurableIdentity() && state == State.READY
                && (provisionSeed == null || lease == null
                        || resourceHandle == null
                        || attestationGeneration <= 0
                        || lastReconciledAt == null)) {
            throw new IllegalArgumentException(
                    "durable ready binding is not attested");
        }
        this.request = request;
        this.provisionSeed = provisionSeed;
        this.generation = generation;
        this.state = state;
        this.lease = lease;
        this.resourceHandle = resourceHandle;
        this.attestationGeneration = attestationGeneration;
        this.drainRequested = drainRequested;
        this.operationOwner = operationOwner;
        this.operationLeaseUntil = operationLeaseUntil;
        this.operationGeneration = operationGeneration;
        this.version = version;
        this.lastHealthAt = lastHealthAt;
        this.lastReconciledAt = lastReconciledAt;
        this.lastActiveAt = lastActiveAt;
        requireEvidence(lossEvidence, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        requireEvidence(stopEvidence, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED);
        if (lossEvidence != null && state != State.LOST && state != State.RELEASED
                && state != State.OPERATOR_RECOVERY) {
            throw new IllegalArgumentException("Loss evidence requires a fenced binding");
        }
        if (stopEvidence != null && (lossEvidence == null
                || !stopEvidence.hostDomain().equals(lossEvidence.hostDomain()))) {
            throw new IllegalArgumentException("Stop evidence must prove the original writer domain");
        }
        this.lossEvidence = lossEvidence;
        this.stopEvidence = stopEvidence;
        if (drainReceipt != null && (!drainRequested || !drainReceipt.matches(this))) {
            throw new IllegalArgumentException("Drain receipt identity differs");
        }
        this.drainReceipt = drainReceipt;
    }

    private void requireEvidence(RuntimeRecoveryEvidence evidence,
            RuntimeRecoveryEvidence.Fact fact) {
        if (evidence != null && (evidence.fact() != fact
                || !evidence.matches(provisionSeed, resourceHandle, lease))) {
            throw new IllegalArgumentException("Recovery evidence identity differs");
        }
    }

    public RuntimeRecoveryEvidence getLossEvidence() {
        return lossEvidence;
    }

    public RuntimeRecoveryEvidence getStopEvidence() {
        return stopEvidence;
    }

    // 【補足】喪失証拠と停止証拠の両方がある＝元の Runtime の書き手が確実に止まっている。安全に作り直せる条件の 1 つ。
    public boolean hasStoppedWriters() {
        return lossEvidence != null && stopEvidence != null;
    }

    // 【補足】復旧用証拠を付けて LOST 状態にしたコピーを返す。既に持っている証拠は上書きせずに維持する。
    public RuntimeBindingRecord withRecoveryEvidence(RuntimeRecoveryEvidence loss,
            RuntimeRecoveryEvidence stop, Instant activeAt) {
        requireEvidence(loss, RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        requireEvidence(stop, RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED);
        return new RuntimeBindingRecord(bindingId, request, provisionSeed,
                generation, State.LOST, lease, resourceHandle,
                attestationGeneration, drainRequested, operationOwner,
                operationLeaseUntil, operationGeneration, version,
                lastHealthAt, lastReconciledAt, activeAt,
                lossEvidence == null ? loss : lossEvidence,
                stopEvidence == null ? stop : stopEvidence, drainReceipt);
    }

    public RuntimeDrainReceipt getDrainReceipt() {
        return drainReceipt;
    }

    // 【補足】ドレイン受領証を付けたコピーを返す。受領証のリソースハンドルでこのレコードのハンドルも更新する。
    public RuntimeBindingRecord withDrainReceipt(RuntimeDrainReceipt receipt) {
        if (!drainRequested || receipt == null || !receipt.matches(this)) {
            throw new IllegalArgumentException("Drain receipt identity differs");
        }
        return new RuntimeBindingRecord(bindingId, request, provisionSeed, generation, state,
                lease, receipt.resourceHandle(), attestationGeneration, drainRequested,
                operationOwner, operationLeaseUntil, operationGeneration, version, lastHealthAt,
                lastReconciledAt, lastActiveAt, lossEvidence, stopEvidence, receipt);
    }

    public String getBindingId() {
        return bindingId;
    }

    public RuntimeProvisionRequest getRequest() {
        return request;
    }

    // 【補足】要求のスコープにライフサイクル権限（RuntimeLifecycleAuthority）を付けたコピーを返す。
    // 権限は識別情報ではないので、DB に保存される内容は変わらない（リクエスト処理中だけの情報）。
    public RuntimeBindingRecord withLifecycleAuthority(RuntimeLifecycleAuthority authority) {
        RuntimeProvisionRequest scoped = new RuntimeProvisionRequest(request.getScope().withLifecycleAuthority(authority),
                request.getIsolationKey(), request.getProvisionerKind(), request.getStorageId());
        return new RuntimeBindingRecord(bindingId, scoped, provisionSeed, generation, state, lease,
                resourceHandle, attestationGeneration, drainRequested, operationOwner, operationLeaseUntil,
                operationGeneration, version, lastHealthAt, lastReconciledAt, lastActiveAt,
                lossEvidence, stopEvidence, drainReceipt);
    }

    public RuntimeProvisionSeed getProvisionSeed() {
        return provisionSeed;
    }

    public long getGeneration() {
        return generation;
    }

    public State getState() {
        return state;
    }

    public RuntimeLease getLease() {
        return lease;
    }

    public RuntimeResourceHandle getResourceHandle() {
        return resourceHandle;
    }

    public long getAttestationGeneration() {
        return attestationGeneration;
    }

    public boolean isDrainRequested() {
        return drainRequested;
    }

    public String getOperationOwner() {
        return operationOwner;
    }

    public Instant getOperationLeaseUntil() {
        return operationLeaseUntil;
    }

    public long getOperationGeneration() {
        return operationGeneration;
    }

    public long getVersion() {
        return version;
    }

    public Instant getLastHealthAt() {
        return lastHealthAt;
    }

    public Instant getLastReconciledAt() {
        return lastReconciledAt;
    }

    public Instant getLastActiveAt() {
        return lastActiveAt;
    }

    public boolean isActive() {
        return state != State.FAILED && state != State.RELEASED;
    }

    public RuntimeBindingRecord withState(State nextState,
            RuntimeLease nextLease, Instant activeAt) {
        return copy(nextState, nextLease, resourceHandle,
                attestationGeneration, drainRequested, operationOwner,
                operationLeaseUntil, operationGeneration, version,
                lastHealthAt, lastReconciledAt, activeAt);
    }

    public RuntimeBindingRecord withResourceHandle(
            RuntimeResourceHandle nextHandle, Instant activeAt) {
        return copy(state, lease, nextHandle, attestationGeneration,
                drainRequested, operationOwner, operationLeaseUntil,
                operationGeneration, version, lastHealthAt,
                lastReconciledAt, activeAt);
    }

    // 【補足】attestation（正当性確認）に成功したときに使う。READY にし、attestationGeneration を 1 増やし、
    // ヘルスチェック時刻と照合時刻を reconciledAt に更新する。
    public RuntimeBindingRecord withAttestation(RuntimeLease nextLease,
            RuntimeResourceHandle nextHandle, Instant reconciledAt,
            Instant activeAt) {
        if (reconciledAt == null) {
            throw new IllegalArgumentException("reconciledAt is required");
        }
        return copy(State.READY, nextLease, nextHandle,
                attestationGeneration + 1, drainRequested, operationOwner,
                operationLeaseUntil, operationGeneration, version,
                reconciledAt, reconciledAt, activeAt);
    }

    public RuntimeBindingRecord withDrainRequested(boolean requested,
            Instant activeAt) {
        return copy(state, lease, resourceHandle, attestationGeneration,
                requested, operationOwner, operationLeaseUntil,
                operationGeneration, version, lastHealthAt,
                lastReconciledAt, activeAt);
    }

    public RuntimeBindingRecord withLastHealthAt(Instant healthAt,
            Instant activeAt) {
        return copy(state, lease, resourceHandle, attestationGeneration,
                drainRequested, operationOwner, operationLeaseUntil,
                operationGeneration, version, healthAt, lastReconciledAt,
                activeAt);
    }

    public RuntimeBindingRecord withOperation(String owner, Instant leaseUntil,
            long nextOperationGeneration) {
        return copy(state, lease, resourceHandle, attestationGeneration,
                drainRequested, owner, leaseUntil, nextOperationGeneration,
                version, lastHealthAt, lastReconciledAt, lastActiveAt);
    }

    public RuntimeBindingRecord withVersion(long nextVersion) {
        return copy(state, lease, resourceHandle, attestationGeneration,
                drainRequested, operationOwner, operationLeaseUntil,
                operationGeneration, nextVersion, lastHealthAt,
                lastReconciledAt, lastActiveAt);
    }

    // 【補足】このバインディングが「まだ片付いていない」ために、candidate の新しい配置を妨げるか判定する。
    // 古い Runtime の書き手がまだ生きているかもしれない状態で同じ場所に新しい Runtime を作ると、
    // ワークスペースへの書き込みが衝突する恐れがあるため。
    // 1. unreclaimed（未回収）: LOST / DRAINING / OPERATOR_RECOVERY、または条件付きの RECOVERY_BLOCKED、
    //    または seed を持つ FAILED（起動しかけた可能性がある）
    // 2. かつ同じテナントで、次のいずれか:
    //    - managed context でない要求である
    //    - 上記の状態で、ストレージ ID か作業ディレクトリが candidate と同じ
    //    - ワークスペース ID が candidate と同じ
    // （Java の演算子優先順位では && が || より先に結合する点に注意）
    public boolean blocksPlacement(RuntimeProvisionRequest candidate) {
        // A local worker without a lease or attested generation never
        // admitted a Session; failed startup still blocks its own slot.
        // 日本語: リースも attestation 済みの世代も持たないローカルワーカーは、一度も Session を受け付けていない
        // （ので RECOVERY_BLOCKED でも妨げない）。起動に失敗したものは、それでも自分自身の枠はふさぐ。
        boolean unreclaimed = state == State.LOST
                || state == State.DRAINING
                || state == State.OPERATOR_RECOVERY
                || state == State.RECOVERY_BLOCKED
                        && (!RuntimeProviderKinds.LOCAL_PROCESS.equals(
                                        request.getProvisionerKind())
                                || lease != null
                                || attestationGeneration > 0)
                || state == State.FAILED && provisionSeed != null;
        return unreclaimed
                && request.getScope().getTenantId().equals(candidate.getScope().getTenantId())
                && (!request.isManagedContext()
                        || (state == State.OPERATOR_RECOVERY || state == State.LOST || state == State.DRAINING
                                || state == State.RECOVERY_BLOCKED || state == State.FAILED)
                                && (request.getStorageId().equals(candidate.getStorageId())
                                        || request.getScope().getCanonicalCwd().equals(
                                                candidate.getScope().getCanonicalCwd()))
                        || request.getScope().getWorkspaceId().equals(
                                candidate.getScope().getWorkspaceId()));
    }

    // 【補足】リースの全項目（Runtime ID・エンドポイント・トークン・リース ID・epoch）が一致するか。両方 null でも true。
    public boolean hasSameLease(RuntimeLease other) {
        return lease == other || lease != null && other != null
                && lease.getRuntimeInstanceId().equals(other.getRuntimeInstanceId())
                && lease.getEndpoint().equals(other.getEndpoint())
                && lease.getToken().equals(other.getToken())
                && lease.getLeaseId().equals(other.getLeaseId())
                && lease.getEpoch() == other.getEpoch();
    }

    // 【補足】このレコードを replacement で置き換えて（compareAndSet で更新して）よいかを検査し、危険なら例外を投げる。
    // 1. 保存済みのドレイン証明や復旧用証拠は上書き・消去できない
    // 2. LOST からは、LOST のまま／ドレイン証明付きの RELEASED／条件を満たす DRAINING 以外に遷移できない
    //    （原子的な復旧処理 recoverLost 等を経由させるため）。OPERATOR_RECOVERY からは OPERATOR_RECOVERY か LOST のみ
    // 3. OPERATOR_RECOVERY → LOST には「書き手停止」の証拠が必要
    // 4. READY / RECOVERY_BLOCKED / DRAINING から FAILED へは直接遷移できない
    //    （喪失が証明されていないのに配置枠を空けてしまうと、古い Runtime と新しい Runtime が同時に書き込む恐れがある）
    public void requireSafeReplacement(RuntimeBindingRecord replacement) {
        if (drainReceipt != null && !drainReceipt.equals(replacement.drainReceipt)) {
            throw new IllegalArgumentException("Drain proof cannot be overwritten");
        }
        if (!Objects.equals(lossEvidence, replacement.lossEvidence)
                        && lossEvidence != null
                || !Objects.equals(stopEvidence, replacement.stopEvidence)
                        && stopEvidence != null) {
            throw new IllegalArgumentException("Recovery evidence cannot be overwritten");
        }
        if ((state == State.LOST && replacement.state != State.LOST
                && !(replacement.state == State.RELEASED && replacement.drainReceipt != null)
                && !(replacement.state == State.DRAINING && drainRequested
                        && replacement.request.getScope().getLifecycleAuthority() != null
                        && replacement.drainReceipt != null && replacement.drainReceipt.matches(this)
                        && hasSameLease(replacement.lease)
                        && Objects.equals(resourceHandle, replacement.resourceHandle)))
                || state == State.OPERATOR_RECOVERY
                        && replacement.state != State.OPERATOR_RECOVERY
                        && replacement.state != State.LOST) {
            throw new IllegalArgumentException("Lost binding requires atomic recovery");
        }
        if (state == State.OPERATOR_RECOVERY && replacement.state == State.LOST
                && !replacement.hasStoppedWriters()) {
            throw new IllegalArgumentException("Operator recovery requires stopped-writer evidence");
        }
        if ((state == State.READY || state == State.RECOVERY_BLOCKED
                || state == State.DRAINING) && replacement.state == State.FAILED) {
            throw new IllegalArgumentException("Unproved runtime loss cannot free a placement");
        }
    }

    // 【補足】同じバインディング（ID・要求・シード・世代が同じ）か。状態やリースの違いは無視する。
    public boolean sameIdentity(RuntimeBindingRecord other) {
        return other != null && bindingId.equals(other.bindingId)
                && request.equals(other.request)
                && Objects.equals(provisionSeed, other.provisionSeed)
                && generation == other.generation;
    }

    // 【補足】操作権（owner・リース期限・世代）が同じか。hasLiveOperationAt は now 時点で有効な操作権があるか。
    public boolean sameOperation(RuntimeBindingRecord other) {
        return other != null
                && Objects.equals(operationOwner, other.operationOwner)
                && Objects.equals(operationLeaseUntil,
                        other.operationLeaseUntil)
                && operationGeneration == other.operationGeneration;
    }

    public boolean hasLiveOperationAt(Instant now) {
        return operationOwner != null && operationLeaseUntil.isAfter(now);
    }

    private RuntimeBindingRecord copy(State nextState, RuntimeLease nextLease,
            RuntimeResourceHandle nextHandle, long nextAttestationGeneration,
            boolean requested, String owner, Instant leaseUntil,
            long nextOperationGeneration, long nextVersion,
            Instant healthAt, Instant reconciledAt, Instant activeAt) {
        return new RuntimeBindingRecord(bindingId, request, provisionSeed,
                generation, nextState, nextLease, nextHandle,
                nextAttestationGeneration, requested, owner, leaseUntil,
                nextOperationGeneration, nextVersion, healthAt,
                reconciledAt, activeAt, lossEvidence, stopEvidence, drainReceipt);
    }
}
