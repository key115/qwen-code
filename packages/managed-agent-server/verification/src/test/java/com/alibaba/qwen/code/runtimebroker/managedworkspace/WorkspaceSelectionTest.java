package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import java.util.List;

import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.copy;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: WorkspaceSelection（Session 作成時などにクライアントが指定する「どの Workspace のどのディレクトリか」）の単体テスト。
// 指定には 2 種類ある:
// - omitted(): Workspace を指定しなかった（サーバー側で既定の Workspace を選ぶ）
// - explicit(workspaceId[, cwd]): 明示的に指定した。cwd は WorkspaceRelativePath で正規化される
// digestFields() は要求の同一性判定（冪等性キーのダイジェスト）に使う値の並びで、
// 表記ゆれは同じに、「未指定」と「明示指定」は必ず別になるように設計されている。
class WorkspaceSelectionTest {
    // 【補足】未指定の場合: isOmitted() が true、Workspace ID は空の Optional、cwd は "."、digestFields は ["omitted"]。
    @Test
    void describesAnOmittedSelection() {
        WorkspaceSelection omitted = WorkspaceSelection.omitted();

        assertTrue(omitted.isOmitted());
        assertTrue(omitted.getWorkspaceId().isEmpty());
        assertEquals(".", omitted.getCwdRelative());
        assertEquals(List.of("omitted"), omitted.digestFields());
    }

    // 【補足】明示指定の場合、cwd が正規化され（"./services//api/" → "services/api"）、digestFields が
    // ["explicit", ID, cwd] になること、cwd を省略すると "." になることを確認する。
    @Test
    void normalizesTheDirectoryOfAnExplicitSelection() {
        WorkspaceSelection selection = WorkspaceSelection.explicit("ws-a",
                "./services//api/");

        assertFalse(selection.isOmitted());
        assertEquals("ws-a", selection.getWorkspaceId().orElseThrow());
        assertEquals("services/api", selection.getCwdRelative());
        assertEquals(List.of("explicit", "ws-a", "services/api"),
                selection.digestFields());
        assertEquals(".", WorkspaceSelection.explicit("ws-a")
                .getCwdRelative());
    }

    // 【補足】同じディレクトリの別表記（"./a//b/." と "a/b"）は equals・hashCode・digestFields がすべて一致し、
    // ディレクトリや ID が違う場合（大文字小文字の違いを含む）は一致しないことを確認する。
    // 同じ要求の再送を表記の違いで「別の要求」と誤判定しないため。
    @Test
    void digestsSpellingsOfOneDirectoryAlike() {
        WorkspaceSelection spelled = WorkspaceSelection.explicit("ws-a",
                "./a//b/.");
        WorkspaceSelection plain = WorkspaceSelection.explicit("ws-a", "a/b");

        assertEquals(plain, spelled);
        assertEquals(plain.hashCode(), spelled.hashCode());
        assertEquals(plain.digestFields(), spelled.digestFields());
        assertNotEquals(plain, WorkspaceSelection.explicit("ws-a", "a/c"));
        assertNotEquals(plain, WorkspaceSelection.explicit("ws-b", "a/b"));
        assertEquals(plain, WorkspaceSelection.explicit(copy("ws-a"),
                "a/b"));
        assertNotEquals(plain, WorkspaceSelection.explicit("WS-A", "a/b"));
        assertNotEquals(plain, WorkspaceSelection.explicit("ws-a", "A/b"));
        assertFalse(plain.equals(null));
        assertFalse(plain.equals("ws-a"));
        assertFalse(WorkspaceSelection.omitted().equals(null));
    }

    // 【補足】ID が "omitted" という Workspace を明示指定しても、未指定（["omitted"]）とは別のダイジェストになることを確認する。
    // 先頭に "explicit" の区別があるので衝突しない。
    @Test
    void neverDigestsOmissionLikeAnExplicitChoice() {
        assertNotEquals(WorkspaceSelection.omitted().digestFields(),
                WorkspaceSelection.explicit("omitted").digestFields());
        assertNotEquals(WorkspaceSelection.omitted(),
                WorkspaceSelection.explicit("ws-a"));
    }

    // 【補足】不正な cwd（".." を含む）は生成時点で "invalid_cwd" の WorkspaceException になることを確認する。
    @Test
    void rejectsAnInvalidDirectoryWhenBuilt() {
        WorkspaceException error = assertThrows(WorkspaceException.class,
                () -> WorkspaceSelection.explicit("ws-a", "a/../b"));

        assertEquals("invalid_cwd", error.getCode());
    }

    // 【補足】Workspace ID はここでは検証せず、そのまま保持することを確認する。
    // 不正な ID の拒否は後段の解決処理（Workspace の検索・認可）の責務で、そこで「存在しない」等の適切なエラーを返す。
    @Test
    void keepsAnyWorkspaceIdForResolutionToReject() {
        assertEquals("../x", WorkspaceSelection.explicit("../x")
                .getWorkspaceId().orElseThrow());
        assertEquals(" ws-a", WorkspaceSelection.explicit(" ws-a")
                .getWorkspaceId().orElseThrow());
    }

    // 【補足】null の ID や cwd は呼び出し側のバグとして IllegalArgumentException にする。
    @Test
    void treatsMissingValuesAsProgrammingErrors() {
        assertThrows(IllegalArgumentException.class,
                () -> WorkspaceSelection.explicit(null));
        assertThrows(IllegalArgumentException.class,
                () -> WorkspaceSelection.explicit("ws-a", null));
    }
}
