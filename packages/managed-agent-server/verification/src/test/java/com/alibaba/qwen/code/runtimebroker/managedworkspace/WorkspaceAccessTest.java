package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: WorkspaceAccess（Workspace に対するアクセス権の列挙型）の単体テスト。
// 権限は OWNER > OPERATOR > READER > NONE の順に強く、atLeast(required) は「required 以上の権限か」を返す。
// 同じ権限同士は true（READER.atLeast(READER)）、null を渡すと IllegalArgumentException になることを確認する。
// この比較は Workspace の操作ごとの認可チェックで使われるため、順序を誤ると権限昇格の不具合につながる。
class WorkspaceAccessTest {
    @Test
    void ranksRolesInGrantOrder() {
        assertTrue(WorkspaceAccess.OWNER.atLeast(WorkspaceAccess.OPERATOR));
        assertTrue(WorkspaceAccess.OPERATOR.atLeast(WorkspaceAccess.READER));
        assertTrue(WorkspaceAccess.READER.atLeast(WorkspaceAccess.READER));
        assertFalse(WorkspaceAccess.OPERATOR.atLeast(WorkspaceAccess.OWNER));
        assertFalse(WorkspaceAccess.READER.atLeast(WorkspaceAccess.OPERATOR));
        assertFalse(WorkspaceAccess.NONE.atLeast(WorkspaceAccess.READER));
        assertThrows(IllegalArgumentException.class,
                () -> WorkspaceAccess.OWNER.atLeast(null));
    }
}
