package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import java.util.Objects;

/**
 * Authenticated caller identity. The embedding service builds it from its own
 * authentication; it never comes from a request body.
 *
 * 日本語
 * 認証済みの呼び出し元の識別情報（テナント ID＋actor ID）。組み込み側のサービスが自身の認証結果から組み立てる。
 * リクエストボディから受け取ることは決してない。
 *
 * 【補足】このファイルの役割: Workspace の権限判定で「誰が」を表す値オブジェクト。
 * リクエストボディの値を信用すると他人になりすませるため、必ずサーバー側の認証情報から作る設計になっている。
 * actor ID は DB の VARCHAR(36) 制約に合わせて WorkspaceValues.requireActor() で検証される。
 */
public final class WorkspaceActor {
    private final String tenantId;
    private final String actorId;

    public WorkspaceActor(String tenantId, String actorId) {
        this.tenantId = WorkspaceValues.requireTenantIdentifier(tenantId,
                "tenantId");
        this.actorId = WorkspaceValues.requireActor(actorId, "actorId");
    }

    public String getTenantId() {
        return tenantId;
    }

    public String getActorId() {
        return actorId;
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof WorkspaceActor)) {
            return false;
        }
        WorkspaceActor other = (WorkspaceActor) candidate;
        return tenantId.equals(other.tenantId)
                && actorId.equals(other.actorId);
    }

    @Override
    public int hashCode() {
        return Objects.hash(tenantId, actorId);
    }
}
