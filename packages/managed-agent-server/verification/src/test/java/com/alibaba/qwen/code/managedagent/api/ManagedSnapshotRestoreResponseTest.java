package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RestoreHead;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ManagedSessionStoreController.RestoreResponse の JSON 形式のテスト。
// RestoreResponse はセッション復元時に返す応答で、従来の RestoreHead の項目に加えて、
// 任意項目 nativeSnapshot（ネイティブジャーナルのスナップショット記述子）を同じ階層に追加したもの。
// 古いクライアントとの後方互換性（従来の JSON 形式を崩さないこと）を Jackson でシリアライズして比較・検証する。
class ManagedSnapshotRestoreResponseTest {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】スナップショットが無い（null）場合、JSON は RestoreHead 単体と完全に同じ形（nativeSnapshot キー自体が出ない）であることを検証する。
    @Test
    void absentSnapshotPreservesTheExactLegacyHeadShape() throws Exception {
        var head = head();
        var response = new ManagedSessionStoreController.RestoreResponse(head, null);
        assertThat(json.readTree(json.writeValueAsBytes(response)))
                .isEqualTo(json.readTree(json.writeValueAsBytes(head)));
    }

    // 【補足】スナップショットがある場合、nativeSnapshot は "head" のようなラッパーで包まず、従来の項目と同じ階層に追加されることを検証する。
    // nativeSnapshot を取り除けば従来の RestoreHead の JSON と一致する、という比較で「追加だけで既存項目は不変」を確かめている。
    @Test
    void snapshotIsAnOptionalSiblingOfTheOriginalHeadFields() throws Exception {
        var manifest = new ManagedNativeJournalSnapshots.Manifest("qwen-managed-native-session-snapshot/1",
                "committed-prefix-v1", "tenant", "workspace", "session", "snapshot", 1, 0, null,
                0, null, 1, 0, "a".repeat(64));
        var descriptor = new ManagedNativeJournalSnapshots.Descriptor(manifest,
                new ToolResultResourceRef("manifest", "managed-native-journal-snapshot", 1, 100, "b".repeat(64)), false);
        var response = json.readTree(json.writeValueAsBytes(new ManagedSessionStoreController.RestoreResponse(head(), descriptor)));
        assertThat(response.path("nativeSnapshot").path("snapshot").path("snapshotId").asText()).isEqualTo("snapshot");
        assertThat(response.has("head")).isFalse();
        ((com.fasterxml.jackson.databind.node.ObjectNode) response).remove("nativeSnapshot");
        assertThat(response).isEqualTo(json.readTree(json.writeValueAsBytes(head())));
    }

    // 【補足】テスト用の固定値の RestoreHead（状態 ACTIVE / READY など）を作る。
    private RestoreHead head() {
        return new RestoreHead("ACTIVE", false, 1, 1, 0, null, 0, null, 0, "READY", null);
    }
}
