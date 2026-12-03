package com.alibaba.qwen.code.managedagent.persistence;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ToolPublicationObjectKeys.forSlot() が、ツール実行結果（tool publication）を
// オブジェクトストレージ（OSS などの外部ストレージ）に置くときのオブジェクトキー（パス）を
// 正しく組み立てることを検証する単体テスト。
// キーは「managed-tool-results/テナント/ワークスペース/セッション/公開ID/スロット名」という階層になり、
// テナント・ワークスペース・セッション単位で一括削除や権限分離ができる構造になっている。
class ToolPublicationObjectKeysTest {
    // 【補足】識別キー（tenantId/workspaceId/sessionId を持つ JSON ノード）と公開 ID・スロット名から、
    // 暗号化やハッシュ化をしない平文（plaintext）のパスが作られることを確認する。
    // スロット名 "segment:stdout:0" は「標準出力の 0 番目のセグメント」を表し、コロンもそのまま残る。
    @Test
    void buildsPlaintextIdentityKeyForSlot() {
        var key = new ObjectMapper().createObjectNode()
                .put("tenantId", "tenant-a")
                .put("workspaceId", "workspace-b")
                .put("sessionId", "session-c");

        assertThat(ToolPublicationObjectKeys.forSlot(key, "publication-1", "segment:stdout:0"))
                .isEqualTo("managed-tool-results/tenant-a/workspace-b/session-c/"
                        + "publication-1/segment:stdout:0");
    }
}
