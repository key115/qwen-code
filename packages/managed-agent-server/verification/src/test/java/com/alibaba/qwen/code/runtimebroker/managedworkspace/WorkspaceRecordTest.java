package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.function.Consumer;

import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.copy;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: WorkspaceRecord（DB に保存する Workspace 1 件分の値オブジェクト）の単体テスト。
// 8 つのフィールド（テナント ID・Workspace ID・世代・ストレージ ID・表示名・状態・ポリシー参照・設定参照）について、
// 値の保持、文字種と長さの上限（DB 列の長さに対応）、equals/hashCode を検証する。
// 上限: テナント ID 36 文字、Workspace ID 128 文字、ストレージ ID 256 文字、ポリシー/設定参照 512 文字（印字可能 ASCII のみ）、
// 表示名 512 コードポイント（制御文字なし。空白は保持する）。
// テスト末尾の Values は既定値を持つビルダーで、1 フィールドだけ変えて build() する。
class WorkspaceRecordTest {
    // 【補足】全フィールドが渡した値のまま取得できること、状態の通信用名称（wireName）が小文字（"draining" 等）になることを確認する。
    @Test
    void keepsEveryField() {
        WorkspaceRecord record = new WorkspaceRecord("tenant.a:1",
                "ws_project-a", 7, "pvc://ns/claim-a", "项目 A",
                WorkspaceState.DRAINING, "policy:strict", "config:bundle@3");

        assertEquals("tenant.a:1", record.getTenantId());
        assertEquals("ws_project-a", record.getWorkspaceId());
        assertEquals(7, record.getWorkspaceGeneration());
        assertEquals("pvc://ns/claim-a", record.getStorageId()); // 【補足】URI 形式のストレージ ID もそのまま保持
        assertEquals("项目 A", record.getDisplayName());
        assertEquals(WorkspaceState.DRAINING, record.getState());
        assertEquals("policy:strict", record.getPolicyRef());
        assertEquals("config:bundle@3", record.getConfigRef());
        assertEquals("draining", record.getState().wireName());
        assertEquals("active", WorkspaceState.ACTIVE.wireName());
        assertEquals("removed", WorkspaceState.REMOVED.wireName());
    }

    // 【補足】テナント ID / Workspace ID が null・空・"/" や空白・非 ASCII を含む場合、または上限超過の場合に拒否することを確認する。
    // ID はパスや URL の一部にもなり得るため、使える文字を限定している。
    @Test
    void rejectsInvalidIdentifiers() {
        for (String id : new String[] {null, "", "a/b", "a b", "é"}) {
            assertInvalid(values -> values.tenantId = id);
            assertInvalid(values -> values.workspaceId = id);
        }
        assertInvalid(values -> values.tenantId = "t".repeat(37));
        assertInvalid(values -> values.workspaceId = "w".repeat(129));
    }

    // 【補足】境界値テスト。上限ちょうど（テナント 36 文字・Workspace 128 文字）は受け付けることを確認する（上の上限+1 の拒否と対になる）。
    @Test
    void acceptsIdentifiersAtTheLengthLimit() {
        Values values = new Values();
        values.tenantId = "t".repeat(36);
        values.workspaceId = "w".repeat(128);
        WorkspaceRecord record = values.build();
        assertEquals(36, record.getTenantId().length());
        assertEquals(128, record.getWorkspaceId().length());
    }

    // 【補足】Workspace の世代（作り直すたびに増える番号）は 1 以上でなければならない。
    @Test
    void rejectsANonPositiveGeneration() {
        assertInvalid(values -> values.generation = 0);
        assertInvalid(values -> values.generation = -1);
    }

    // 【補足】ストレージ ID・ポリシー参照・設定参照は印字可能な ASCII（空白や DEL \u007f、é などを含まない）で、
    // 空でなく上限以内であることを確認する。表示名も null は不可。
    @Test
    void requiresPrintableAsciiReferences() {
        assertInvalid(values -> values.storageId = "storage a");
        assertInvalid(values -> values.storageId = "s".repeat(257));
        assertInvalid(values -> values.storageId = "");
        assertInvalid(values -> values.storageId = null);
        assertInvalid(values -> values.policyRef = "policy:é");
        assertInvalid(values -> values.policyRef = "p".repeat(513));
        assertInvalid(values -> values.policyRef = null);
        assertInvalid(values -> values.configRef = "config\u007f");
        assertInvalid(values -> values.configRef = "c".repeat(513));
        assertInvalid(values -> values.configRef = null);
        assertInvalid(values -> values.displayName = null);
    }

    // 【補足】各参照が上限ちょうど（256 / 512 / 512 文字）なら受け付けることを確認する境界値テスト。
    @Test
    void acceptsEachReferenceAtItsLimit() {
        Values values = new Values();
        values.storageId = "s".repeat(256);
        values.policyRef = "p".repeat(512);
        values.configRef = "c".repeat(512);
        WorkspaceRecord record = values.build();

        assertEquals(256, record.getStorageId().length());
        assertEquals(512, record.getPolicyRef().length());
        assertEquals(512, record.getConfigRef().length());
    }

    // 【補足】表示名の検証。空・改行・C1 制御文字・不正サロゲート・513 文字以上は拒否する。
    // 長さは UTF-16 の単位ではなくコードポイント数で数えるので、補助面の文字（2 単位）512 個＝ length() 1024 でも受け付ける。
    // 空白も 1 文字として数えて保持する（空白だけの名前や末尾空白も可）。末尾空白を含めて 513 文字になれば上限超過で拒否される。
    @Test
    void requiresBoundedDisplayTextWithoutControls() {
        assertInvalid(values -> values.displayName = "");
        assertInvalid(values -> values.displayName = "a\nb");
        assertInvalid(values -> values.displayName = "a\u009bb");
        assertInvalid(values -> values.displayName = "a\ud800");
        assertInvalid(values -> values.displayName = "x".repeat(513));

        Values values = new Values();
        values.displayName = "\uD834\uDD1E".repeat(512);
        assertEquals(1024, values.build().getDisplayName().length());
        // Spaces count and are kept.
        // 空白も数に含め、そのまま保持する。
        values.displayName = " ";
        assertEquals(" ", values.build().getDisplayName());
        values.displayName = "x".repeat(511) + " ";
        assertEquals(512, values.build().getDisplayName().length());
        assertInvalid(changed -> changed.displayName = "x".repeat(512) + " ");
    }

    @Test
    void requiresAState() {
        assertInvalid(values -> values.state = null);
    }

    // 【補足】equals/hashCode が全フィールドを大文字小文字まで区別して比較すること、
    // copy() による別インスタンスの文字列でも等しいこと、null や別の型とは等しくないことを確認する。
    @Test
    void comparesByEveryField() {
        assertEquals(new Values().build(), new Values().build());
        assertEquals(new Values().build().hashCode(),
                new Values().build().hashCode());
        List<Consumer<Values>> changes = List.of(
                values -> values.tenantId = "tenant-b",
                values -> values.workspaceId = "ws-b",
                values -> values.generation = 2,
                values -> values.storageId = "storage-b",
                values -> values.displayName = "Workspace B",
                values -> values.state = WorkspaceState.DRAINING,
                values -> values.policyRef = "policy:b",
                values -> values.configRef = "config:b",
                values -> values.tenantId = "TENANT-A",
                values -> values.workspaceId = "WS-A",
                values -> values.storageId = "Storage-a",
                values -> values.displayName = "workspace a",
                values -> values.policyRef = "Policy:a",
                values -> values.configRef = "Config:a");
        for (Consumer<Values> change : changes) {
            Values changed = new Values();
            change.accept(changed);
            assertNotEquals(new Values().build(), changed.build());
        }
        Values copied = new Values();
        copied.tenantId = copy(copied.tenantId);
        copied.workspaceId = copy(copied.workspaceId);
        copied.storageId = copy(copied.storageId);
        copied.displayName = copy(copied.displayName);
        copied.policyRef = copy(copied.policyRef);
        copied.configRef = copy(copied.configRef);
        assertEquals(new Values().build(), copied.build());
        WorkspaceRecord record = new Values().build();
        assertFalse(record.equals(null));
        assertFalse(record.equals(record.getWorkspaceId()));
    }

    private static void assertInvalid(Consumer<Values> change) {
        Values values = new Values();
        change.accept(values);
        assertThrows(IllegalArgumentException.class, values::build);
    }

    private static final class Values {
        private String tenantId = "tenant-a";
        private String workspaceId = "ws-a";
        private long generation = 1;
        private String storageId = "storage-a";
        private String displayName = "Workspace A";
        private WorkspaceState state = WorkspaceState.ACTIVE;
        private String policyRef = "policy:a";
        private String configRef = "config:a";

        WorkspaceRecord build() {
            return new WorkspaceRecord(tenantId, workspaceId, generation,
                    storageId, displayName, state, policyRef, configRef);
        }
    }
}
