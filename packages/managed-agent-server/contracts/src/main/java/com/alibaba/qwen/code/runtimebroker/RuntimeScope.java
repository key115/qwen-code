package com.alibaba.qwen.code.runtimebroker;

import java.util.Objects;

// 【補足】このファイルの役割: Runtime を「どこに・誰のために」配置するかを表すスコープ（不変オブジェクト）。
// Java 側（コントロールプレーン）が正とする値で、Harness（TypeScript 側）から送られた値をそのまま信用しない。
// - tenantId: テナント（利用組織）ID
// - workspaceId / workspaceGeneration: ワークスペース ID と、その世代（作り直されると変わる）
// - canonicalCwd: 正規化済みの作業ディレクトリ
// - capabilityDigest: 許可された機能・権限セットのダイジェスト（権限が違えば別の Runtime になる）
// - isolationClass: "workspace"（ワークスペース単位で Runtime を共有）か "session"（会話セッションごとに専用 Runtime）
// - lifecycleAuthority: リクエスト単位のライフサイクル権限（equals/hashCode には含めない＝識別情報ではない）
// RuntimeProvisionRequest や RuntimeSession が保持し、RuntimeRequestKeys でキー化される。

/** Java-authoritative tenant and workspace placement scope. （Java 側が正とする、テナントとワークスペースの配置スコープ） */
public final class RuntimeScope {
    private final String tenantId;
    private final String workspaceId;
    private final String workspaceGeneration;
    private final String canonicalCwd;
    private final String capabilityDigest;
    private final String isolationClass;
    private final RuntimeLifecycleAuthority lifecycleAuthority;

    public RuntimeLifecycleAuthority getLifecycleAuthority() {
        return lifecycleAuthority;
    }

    // 【補足】同じスコープにライフサイクル権限だけを付けたコピーを返す（不変オブジェクトなので新インスタンスを作る）。
    public RuntimeScope withLifecycleAuthority(RuntimeLifecycleAuthority authority) {
        return new RuntimeScope(tenantId, workspaceId, workspaceGeneration,
                canonicalCwd, capabilityDigest, isolationClass, authority);
    }

    public RuntimeScope(String tenantId, String workspaceId,
            String workspaceGeneration, String canonicalCwd,
            String capabilityDigest, String isolationClass) {
        this(tenantId, workspaceId, workspaceGeneration, canonicalCwd, capabilityDigest, isolationClass, null);
    }

    private RuntimeScope(String tenantId, String workspaceId, String workspaceGeneration,
            String canonicalCwd, String capabilityDigest, String isolationClass, RuntimeLifecycleAuthority authority) {
        this.lifecycleAuthority = authority;
        this.tenantId = BrokerValues.requireTenantId(tenantId, "tenantId");
        this.workspaceId = BrokerValues.requireWorkspaceId(workspaceId, "workspaceId");
        this.workspaceGeneration = BrokerValues.requireId(
                workspaceGeneration, "workspaceGeneration");
        this.canonicalCwd = BrokerValues.requireId(canonicalCwd,
                "canonicalCwd");
        this.capabilityDigest = BrokerValues.requireId(capabilityDigest,
                "capabilityDigest");
        if (!"workspace".equals(isolationClass)
                && !"session".equals(isolationClass)) {
            throw new IllegalArgumentException(
                    "isolationClass must be workspace or session");
        }
        this.isolationClass = isolationClass;
        // The canonical scope reference percent-encodes these components, so a
        // tuple the character validators admit can still overflow the column
        // budget. Refuse it here at admission rather than at a repository
        // INSERT or replay path.
        //
        // 日本語
        // 正規のスコープ参照文字列はこれらの要素をパーセントエンコードするため、文字種チェックを通った組み合わせでも
        // DB カラムの長さ上限を超えることがある。リポジトリの INSERT や再実行（replay）経路ではなく、
        // ここ（受け付け時点）で拒否する。
        // 【補足】戻り値は捨てており、scopeKey() が長さ超過で例外を投げるかどうかの検査だけが目的。
        RuntimeRequestKeys.scopeKey(this);
    }

    public String getTenantId() {
        return tenantId;
    }

    public String getWorkspaceId() {
        return workspaceId;
    }

    public String getWorkspaceGeneration() {
        return workspaceGeneration;
    }

    public String getCanonicalCwd() {
        return canonicalCwd;
    }

    public String getCapabilityDigest() {
        return capabilityDigest;
    }

    public String getIsolationClass() {
        return isolationClass;
    }

    // 【補足】equals/hashCode は 6 つの識別項目だけで比較し、lifecycleAuthority は無視する。
    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof RuntimeScope)) {
            return false;
        }
        RuntimeScope other = (RuntimeScope) candidate;
        return tenantId.equals(other.tenantId)
                && workspaceId.equals(other.workspaceId)
                && workspaceGeneration.equals(other.workspaceGeneration)
                && canonicalCwd.equals(other.canonicalCwd)
                && capabilityDigest.equals(other.capabilityDigest)
                && isolationClass.equals(other.isolationClass);
    }

    @Override
    public int hashCode() {
        return Objects.hash(tenantId, workspaceId, workspaceGeneration,
                canonicalCwd, capabilityDigest, isolationClass);
    }
}
