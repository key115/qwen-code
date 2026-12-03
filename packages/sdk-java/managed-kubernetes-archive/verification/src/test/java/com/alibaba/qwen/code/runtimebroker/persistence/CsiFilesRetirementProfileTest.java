package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: CsiFilesRetirementProfile（contracts/.../CsiFilesRetirementProfile.java）の単体テスト。
// このプロファイルは「CSI ファイル退役用の非公開セッション」が使う Runtime 能力（read_file/write_file/edit と
// ファイル履歴）を、JSON マニフェストの SHA-256 ダイジェスト（capability digest）で識別する。
// プロファイルは 3 世代ある: /1（基本）、/2（diagnostics 付き）、/3（activityDiagnostics 付き）。
// - ダイジェスト値を文字列で固定（pin）し、マニフェストをうっかり変更すると既存 DB 行と一致しなくなる事故を検出する。
// - 各世代が受け付けるストレージ版（storage version 1/3/4）の対応表を確認する。
// - request() が受け付ける ID（セッション UUID、マウントルート）が正規形に限られることを確認する。
// DB は使わない純粋なロジックのテスト。
class CsiFilesRetirementProfileTest {
    // 【補足】共通のワークスペース束縛（ContextBinding）。cwd は "."、コンテキスト設定参照は本プロファイル専用値、世代 3。
    private final ContextBinding workspace = new ContextBinding("tenant", "workspace", 3,
            "storage", ".", CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1);

    // 【補足】/1 の capability digest とコンテキスト設定参照のハッシュ値を固定値で検証する（ゴールデン値テスト）。
    @Test
    void pinsTheReservedWorkerCapabilityDigest() {
        assertEquals("sha256:116dcd2afce7292bdf0bf4c76010964f7a7148ad512b2939e48e3d55ea91118d",
                CsiFilesRetirementProfile.CAPABILITY_DIGEST);
        assertEquals("sha256:c83c96362b4ce53b1a5e070c27212319102298d6aec02930b21a7e3509711902",
                CsiFilesRetirementProfile.CONTEXT_CONFIG_REF);
    }

    // 【補足】/2（diagnostics）は /1 とは別プロファイルであることを検証する:
    // - ダイジェストが異なり、同じセッションでもリクエストキー（requestKey）が別になる（＝別 Runtime として扱われる）。
    // - ストレージ版の対応: /1 は版 1 のみ、/2 は版 1 と 3（版 2 は不可）。
    // - /1 のプロファイル名と /2 のダイジェストの組は matches() で一致しない（名前と中身の取り違え防止）。
    @Test
    void diagnosticsAreAnIndependentProfileWithAnExactStorageFloor() {
        String session = UUID.randomUUID().toString();
        var legacy = CsiFilesRetirementProfile.request(workspace, "/workspace", session);
        var diagnostics = CsiFilesRetirementProfile.request(workspace, "/workspace", session,
                CsiFilesRetirementProfile.DIAGNOSTICS_PROFILE);
        assertEquals("sha256:e973d9401c00a917e8b3de2d8fd63a0d1b09e3c4407aecf64826cdfff6c1c321",
                diagnostics.getScope().getCapabilityDigest());
        assertNotEquals(legacy.requestKey(), diagnostics.requestKey());
        assertTrue(CsiFilesRetirementProfile.supportsStorage(legacy.getScope(), 1));
        assertFalse(CsiFilesRetirementProfile.supportsStorage(legacy.getScope(), 3));
        assertTrue(CsiFilesRetirementProfile.supportsStorage(diagnostics.getScope(), 1));
        assertTrue(CsiFilesRetirementProfile.supportsStorage(diagnostics.getScope(), 3));
        assertFalse(CsiFilesRetirementProfile.supportsStorage(diagnostics.getScope(), 2));
        assertFalse(CsiFilesRetirementProfile.matches(CsiFilesRetirementProfile.PROFILE,
                diagnostics.getScope().getCapabilityDigest()));
    }

    // 【補足】/3（activity）は /2 の diagnostics を含みつつ activity 診断を追加し、ストレージ版 4 にも対応することを検証する。
    // ツール構成（実行能力）は変えず、証跡（evidence）の記録だけを増やすプロファイルという位置付け。
    @Test
    void activityProfileAddsEvidenceWithoutChangingExecutionCapabilities() {
        String session = UUID.randomUUID().toString();
        var previous = CsiFilesRetirementProfile.request(workspace, "/workspace", session, CsiFilesRetirementProfile.DIAGNOSTICS_PROFILE);
        var activity = CsiFilesRetirementProfile.request(workspace, "/workspace", session, CsiFilesRetirementProfile.ACTIVITY_PROFILE);
        assertTrue(CsiFilesRetirementProfile.hasActivityDiagnostics(activity.getScope()));
        assertTrue(CsiFilesRetirementProfile.hasDiagnostics(activity.getScope()));
        assertTrue(CsiFilesRetirementProfile.supportsStorage(activity.getScope(), 4));
        assertFalse(CsiFilesRetirementProfile.supportsStorage(previous.getScope(), 4));
        assertFalse(CsiFilesRetirementProfile.hasActivityDiagnostics(previous.getScope()));
        assertEquals("csi-files-retirement/3", CsiFilesRetirementProfile.profile(activity.getScope()));
        assertNotEquals(previous.requestKey(), activity.requestKey());
    }

    // 【補足】request() が作る RuntimeProvisionRequest の中身を検証する。分離単位は "session"、分離キーはセッション UUID、
    // プロビジョナーは kubernetes-workspace。通常のワークスペース実行プロファイルとはダイジェストが異なり、
    // セッション ID やマウントルートが違えば JdbcRepositorySupport.requestKey()（DB 上の重複排除キー）も変わる。
    @Test
    void pinsExactSessionAndUsesTheExistingManagedRequestEncoding() {
        String id = UUID.randomUUID().toString();
        var request = CsiFilesRetirementProfile.request(workspace, "/workspace", id);
        assertEquals("session", request.getScope().getIsolationClass());
        assertEquals(id, request.getIsolationKey());
        assertEquals("3", request.getScope().getWorkspaceGeneration());
        assertEquals("storage", request.getStorageId());
        assertEquals("kubernetes-workspace", request.getProvisionerKind());
        assertEquals(CsiFilesRetirementProfile.CAPABILITY_DIGEST, request.getScope().getCapabilityDigest());
        assertNotEquals(WorkspaceExecutionProfile.CAPABILITY_DIGEST, request.getScope().getCapabilityDigest());
        assertNotEquals(JdbcRepositorySupport.requestKey(request), JdbcRepositorySupport.requestKey(CsiFilesRetirementProfile.request(workspace,
                "/workspace", UUID.randomUUID().toString())));
        assertNotEquals(JdbcRepositorySupport.requestKey(request), JdbcRepositorySupport.requestKey(CsiFilesRetirementProfile.request(workspace,
                "/another", id)));
    }

    // 【補足】正規形でない ID を拒否することを検証する:
    // - cwd がサブディレクトリ、または別プロファイルの設定参照を持つワークスペース → 拒否。
    // - マウントルートがルート "/"、相対パス、末尾スラッシュ、".."・"//"・"." を含む、バックスラッシュを含む → 拒否。
    // - セッション ID が UUID でない、UUID 形式でも正規化表記（小文字・ハイフン位置）でない → 拒否。
    // 同じ実体を別表記で表せると、重複排除キーがずれて同一セッションに Runtime が二重に作られるおそれがあるため。
    @Test
    void rejectsNoncanonicalOriginalIdentity() {
        String id = UUID.randomUUID().toString();
        var subdirectory = new ContextBinding("tenant", "workspace", 3,
                "storage", "subdir", CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1);
        assertThrows(IllegalArgumentException.class,
                () -> CsiFilesRetirementProfile.request(subdirectory, "/workspace", id));
        var foreign = new ContextBinding("tenant", "workspace", 3,
                "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        assertThrows(IllegalArgumentException.class,
                () -> CsiFilesRetirementProfile.request(foreign, "/workspace", id));
        for (String path : new String[] {"/", "workspace", "/workspace/", "/a/../b", "/a//b", "/a/./b", "/a\\b"}) {
            assertThrows(IllegalArgumentException.class, () -> CsiFilesRetirementProfile.request(workspace, path, id));
        }
        for (String other : new String[] {"prompt", "1-1-1-1-1", id.toUpperCase(java.util.Locale.ROOT)}) {
            assertThrows(IllegalArgumentException.class,
                    () -> CsiFilesRetirementProfile.request(workspace, "/workspace", other));
        }
    }
}
