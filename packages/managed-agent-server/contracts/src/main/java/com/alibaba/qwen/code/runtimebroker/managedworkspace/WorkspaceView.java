package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import java.util.Objects;

/**
 * What a Workspace list shows about one entry. It carries no storage,
 * policy or configuration reference.
 *
 * 日本語
 * Workspace 一覧に表示する 1 件分の情報。ストレージ・ポリシー・設定への参照は含まない。
 *
 * 【補足】このファイルの役割: WorkspaceRecord（内部情報を含む）から、利用者に見せてよい項目だけを抜き出した
 * 公開用ビュー。storageId などをクライアントへ漏らさないために分けている。WorkspacePage の要素として返される。
 */
public final class WorkspaceView {
    private final String workspaceId;
    private final String displayName;
    private final WorkspaceState state;
    private final boolean canCreateSession;

    WorkspaceView(WorkspaceRecord workspace, WorkspaceAccess access) {
        this.workspaceId = workspace.getWorkspaceId();
        this.displayName = workspace.getDisplayName();
        this.state = workspace.getState();
        this.canCreateSession = access.canCreate();
    }

    public String getWorkspaceId() {
        return workspaceId;
    }

    public String getDisplayName() {
        return displayName;
    }

    public WorkspaceState getState() {
        return state;
    }

    /**
     * Permission hint only: whether the actor may create Sessions here. The
     * state is separate, and creation checks both again.
     *
     * 日本語
     * 権限についてのヒントにすぎない（UI でボタンを出すか等の判断用）。主体がここに Session を作れるかを示す。
     * 状態（state）は別項目で、実際の作成時には権限と状態の両方を改めて検査する。
     */
    public boolean canCreateSession() {
        return canCreateSession;
    }

    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof WorkspaceView)) {
            return false;
        }
        WorkspaceView other = (WorkspaceView) candidate;
        return workspaceId.equals(other.workspaceId)
                && displayName.equals(other.displayName)
                && state == other.state
                && canCreateSession == other.canCreateSession;
    }

    @Override
    public int hashCode() {
        return Objects.hash(workspaceId, displayName, state,
                canCreateSession);
    }
}
