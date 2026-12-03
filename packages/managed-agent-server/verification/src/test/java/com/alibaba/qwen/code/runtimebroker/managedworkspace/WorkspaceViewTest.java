package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.TENANT;
import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.copy;
import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.workspace;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: WorkspaceView（API でクライアントに返す Workspace の表示用ビュー）の単体テスト。
// WorkspaceView は WorkspaceRecord（内部の全情報）と、閲覧者のアクセス権 WorkspaceAccess を組み合わせ、
// 公開してよい項目（ID・表示名・状態）と「この閲覧者が Session を作れるか」だけを提供する。
// ストレージ ID やポリシー参照などの内部情報を外に出さないための境界となるクラス。
class WorkspaceViewTest {
    // 【補足】テスト用の Workspace（TestWorkspaces.workspace() が既定値を補って作る）。
    private static final WorkspaceRecord ALPHA = workspace(TENANT, "alpha",
            WorkspaceState.ACTIVE);

    // 【補足】ID・表示名・状態が取得できること、OPERATOR は Session を作成でき、READER は作成できないことを確認する。
    @Test
    void showsOnlyTheListedFields() {
        WorkspaceView view = new WorkspaceView(ALPHA, WorkspaceAccess.OPERATOR);

        assertEquals("alpha", view.getWorkspaceId());
        assertEquals("Workspace alpha", view.getDisplayName());
        assertEquals(WorkspaceState.ACTIVE, view.getState());
        assertTrue(view.canCreateSession());
        assertFalse(new WorkspaceView(ALPHA, WorkspaceAccess.READER)
                .canCreateSession());
    }

    // 【補足】equals/hashCode の確認。同じ Workspace とアクセス権なら（文字列が別インスタンスでも）等しく、
    // アクセス権・ID・状態・表示名（大文字小文字含む）のいずれかが違えば等しくない。null や文字列とは等しくない。
    @Test
    void comparesByEveryField() {
        WorkspaceView view = new WorkspaceView(ALPHA, WorkspaceAccess.OPERATOR);

        assertEquals(new WorkspaceView(ALPHA, WorkspaceAccess.OPERATOR), view);
        assertEquals(new WorkspaceView(new WorkspaceRecord(copy(TENANT),
                copy("alpha"), 1, "storage-alpha",
                copy("Workspace alpha"), WorkspaceState.ACTIVE,
                "policy:default", "config:alpha"), WorkspaceAccess.OPERATOR),
                view);
        assertEquals(new WorkspaceView(ALPHA, WorkspaceAccess.OPERATOR)
                .hashCode(), view.hashCode());
        assertNotEquals(new WorkspaceView(ALPHA, WorkspaceAccess.READER), view);
        assertNotEquals(new WorkspaceView(new WorkspaceRecord(TENANT, "beta",
                1, "storage-alpha", "Workspace alpha", WorkspaceState.ACTIVE,
                "policy:default", "config:alpha"), WorkspaceAccess.OPERATOR),
                view);
        assertNotEquals(new WorkspaceView(workspace(TENANT, "beta",
                WorkspaceState.ACTIVE), WorkspaceAccess.OPERATOR), view);
        assertNotEquals(new WorkspaceView(workspace(TENANT, "alpha",
                WorkspaceState.DRAINING), WorkspaceAccess.OPERATOR), view);
        assertNotEquals(new WorkspaceView(new WorkspaceRecord(TENANT, "alpha",
                1, "storage-alpha", "Renamed", WorkspaceState.ACTIVE,
                "policy:default", "config:alpha"), WorkspaceAccess.OPERATOR),
                view);
        assertNotEquals(new WorkspaceView(new WorkspaceRecord(TENANT, "Alpha",
                1, "storage-alpha", "Workspace alpha", WorkspaceState.ACTIVE,
                "policy:default", "config:alpha"), WorkspaceAccess.OPERATOR),
                view);
        assertNotEquals(new WorkspaceView(new WorkspaceRecord(TENANT, "alpha",
                1, "storage-alpha", "workspace alpha", WorkspaceState.ACTIVE,
                "policy:default", "config:alpha"), WorkspaceAccess.OPERATOR),
                view);
        assertFalse(view.equals(null));
        assertFalse(view.equals("alpha"));
    }
}
