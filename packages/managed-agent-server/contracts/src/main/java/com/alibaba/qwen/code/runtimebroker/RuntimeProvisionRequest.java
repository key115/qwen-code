package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;

import java.util.Objects;

// 【補足】このファイルの役割: 「このスコープ用の Runtime を用意してほしい」という払い出し（provision）要求。
// RuntimeProvisioner（Runtime を実際に起動する実装: local / ssh / static / external など）に渡され、
// requestKey() は DB 上で同じ要求を見分けるキーになる（同じ要求なら既存 Runtime を再利用）。
// - isolationKey: isolationClass が "session" のときだけ必須で、Harness Session ID が入る
//   （セッションごとに専用 Runtime を作るため）。"workspace" のときは必ず null。
// - provisionerKind: どのプロビジョナーで作るか（"legacy", "static" など）
// - storageId: 非 null なら managed-context/1 形式（コントロールプレーン管理のストレージ付き）の要求

/** Immutable Runtime placement request including its isolation key. （隔離キーを含む、不変の Runtime 配置要求） */
public final class RuntimeProvisionRequest {
    private final RuntimeScope scope;
    private final String isolationKey;
    private final String provisionerKind;
    private final String storageId;

    public RuntimeProvisionRequest(RuntimeScope scope, String isolationKey) {
        this(scope, isolationKey, "legacy");
    }

    public RuntimeProvisionRequest(RuntimeScope scope, String isolationKey,
            String provisionerKind) {
        this(scope, isolationKey, provisionerKind, null);
    }

    /** A non-null storageId explicitly selects managed-context/1. （storageId が非 null なら、明示的に managed-context/1 を選んだことになる） */
    public RuntimeProvisionRequest(RuntimeScope scope, String isolationKey,
            String provisionerKind, String storageId) {
        if (scope == null) {
            throw new IllegalArgumentException("scope is required");
        }
        if ("session".equals(scope.getIsolationClass())) {
            // isolation_key is the Harness Session id (UUID36) in a
            // VARCHAR(64) column; the short-id bound keeps it fail-closed.
            // isolation_key には Harness Session ID（36 文字の UUID）が VARCHAR(64) カラムに入る。
            // 短い ID の上限で検査しておくことで、長すぎる値は安全側（拒否）に倒れる。
            this.isolationKey = BrokerValues.requireShortId(isolationKey,
                    "isolationKey");
        } else {
            if (isolationKey != null) {
                throw new IllegalArgumentException(
                        "workspace isolation must not have an isolationKey");
            }
            this.isolationKey = null;
        }
        this.scope = scope;
        this.provisionerKind = BrokerValues.requireId(provisionerKind,
                "provisionerKind");
        this.storageId = storageId == null ? null
                : ManagedContextProtocol.storageId(storageId);
        if (isManagedContext()) {
            if (!requiresDurableIdentity()) {
                throw new IllegalArgumentException(
                        "managed context requires durable provisioning");
            }
            ManagedContextProtocol.validateScope(this);
        }
        // Refuse an over-budget encoded request reference at admission, not at
        // the repository INSERT that would otherwise raise a raw data error.
        // 日本語: エンコード後の要求参照が長さ上限を超える場合は、受け付け時点で拒否する。
        // そうしないとリポジトリの INSERT で生の DB エラーが発生してしまう。
        requestKey();
    }

    public String getStorageId() {
        return storageId;
    }

    public String requestKey() {
        return RuntimeRequestKeys.requestKey(this);
    }

    public boolean isManagedContext() {
        return storageId != null;
    }

    public RuntimeScope getScope() {
        return scope;
    }

    public String getIsolationKey() {
        return isolationKey;
    }

    public String getProvisionerKind() {
        return provisionerKind;
    }

    /**
     * Legacy and static placements keep no recoverable identity, so a READY
     * binding for them is not required to carry seed, handle, and
     * attestation facts.
     *
     * 日本語
     * legacy と static の配置は復旧可能な識別情報を持たないので、それらの READY バインディングには
     * シード（seed）・ハンドル（handle）・attestation の情報を持たせる必要がない。
     * 【補足】逆にそれ以外（local / ssh / external など）は、Broker 再起動後も同じ Runtime を
     * 見つけ直して再接続できるよう、これらの情報を永続化する必要がある。
     */
    public boolean requiresDurableIdentity() {
        return !"legacy".equals(provisionerKind)
                && !"static".equals(provisionerKind);
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof RuntimeProvisionRequest)) {
            return false;
        }
        RuntimeProvisionRequest other = (RuntimeProvisionRequest) candidate;
        return scope.equals(other.scope)
                && Objects.equals(isolationKey, other.isolationKey)
                && provisionerKind.equals(other.provisionerKind)
                && Objects.equals(storageId, other.storageId);
    }

    @Override
    public int hashCode() {
        return Objects.hash(scope, isolationKey, provisionerKind, storageId);
    }
}
