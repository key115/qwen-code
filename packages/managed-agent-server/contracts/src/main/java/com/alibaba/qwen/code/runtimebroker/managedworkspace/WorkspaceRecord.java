package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import java.util.Objects;

/**
 * Immutable Registry record for one administrator-registered Workspace. The
 * workspace generation grows whenever the Workspace is replaced, for example
 * when its storage changes; Sessions pin the generation they were admitted
 * with.
 *
 * 日本語
 * 管理者が登録した 1 つの Workspace についての、不変（immutable）な Registry レコード。
 * Workspace が置き換えられる（例: ストレージが変わる）たびに workspace generation（世代番号）が増える。
 * 各 Session は受け付け時の世代番号を固定して保持する。
 *
 * 【補足】このファイルの役割: Workspace Registry（DB テーブル）の 1 行をそのまま表す値オブジェクト。
 * storageId（実体ストレージの ID）、policyRef / configRef（ポリシー・設定への参照）など内部情報を含むため、
 * 一般ユーザー向けの一覧表示には内部参照を除いた WorkspaceView を使う。
 * 世代番号は ContextBinding のダイジェストにも含まれ、Workspace の置き換え前に作られた Session を
 * 新しい Workspace と取り違えないための目印になる。
 */
public final class WorkspaceRecord {
    public static final int MAXIMUM_STORAGE_ID_LENGTH = 256;
    public static final int MAXIMUM_REFERENCE_LENGTH = 512;

    private final String tenantId;
    private final String workspaceId;
    private final long workspaceGeneration;
    private final String storageId;
    private final String displayName;
    private final WorkspaceState state;
    private final String policyRef;
    private final String configRef;

    public WorkspaceRecord(String tenantId, String workspaceId,
            long workspaceGeneration, String storageId, String displayName,
            WorkspaceState state, String policyRef, String configRef) {
        this.tenantId = WorkspaceValues.requireTenantIdentifier(tenantId,
                "tenantId");
        this.workspaceId = WorkspaceValues.requireIdentifier(workspaceId,
                "workspaceId");
        this.workspaceGeneration = WorkspaceValues.requirePositive(
                workspaceGeneration, "workspaceGeneration");
        this.storageId = WorkspaceValues.requirePrintableAscii(storageId,
                "storageId", MAXIMUM_STORAGE_ID_LENGTH);
        this.displayName = WorkspaceValues.requireText(displayName,
                "displayName");
        if (state == null) {
            throw new IllegalArgumentException("state is required");
        }
        this.state = state;
        this.policyRef = WorkspaceValues.requirePrintableAscii(policyRef,
                "policyRef", MAXIMUM_REFERENCE_LENGTH);
        this.configRef = WorkspaceValues.requirePrintableAscii(configRef,
                "configRef", MAXIMUM_REFERENCE_LENGTH);
    }

    public String getTenantId() {
        return tenantId;
    }

    public String getWorkspaceId() {
        return workspaceId;
    }

    public long getWorkspaceGeneration() {
        return workspaceGeneration;
    }

    public String getStorageId() {
        return storageId;
    }

    public String getDisplayName() {
        return displayName;
    }

    public WorkspaceState getState() {
        return state;
    }

    public String getPolicyRef() {
        return policyRef;
    }

    public String getConfigRef() {
        return configRef;
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof WorkspaceRecord)) {
            return false;
        }
        WorkspaceRecord other = (WorkspaceRecord) candidate;
        return tenantId.equals(other.tenantId)
                && workspaceId.equals(other.workspaceId)
                && workspaceGeneration == other.workspaceGeneration
                && storageId.equals(other.storageId)
                && displayName.equals(other.displayName)
                && state == other.state
                && policyRef.equals(other.policyRef)
                && configRef.equals(other.configRef);
    }

    @Override
    public int hashCode() {
        return Objects.hash(tenantId, workspaceId, workspaceGeneration,
                storageId, displayName, state, policyRef, configRef);
    }
}
