package com.alibaba.qwen.code.managedagent.contracts.extensions;

import com.fasterxml.jackson.annotation.JsonAnySetter;
import com.fasterxml.jackson.databind.JsonNode;

// 【補足】このファイルの役割: 実行中のセッション（ランタイム）内で作られたスキル（Skill）を
// 管理対象の拡張機能として取り込む「Runtime Skill」API のリクエスト型をまとめたクラス。
// 利用元: server/.../api/ManagedRuntimeSkillController
//   （/v1/agents/sessions/{sessionId}/extensions/skills/snapshot と /imports など）→
//   control-plane/.../extensions/ManagedRuntimeSkillImportService。
// 各 record の @JsonAnySetter は、JSON に未知のフィールドがあると呼ばれて例外を投げる。
// これで想定外のフィールド（タイプミスや悪意ある追加項目）を黙って無視せず、リクエストを拒否できる。
public final class ManagedRuntimeSkills {
    private ManagedRuntimeSkills() { }

    // 【補足】要求元ランタイムの識別（バインディング ID と世代）。古い世代のランタイムからの要求を
    // 見分けるために使う【推測】。
    public record Owner(String bindingId, String generation) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) { throw new IllegalArgumentException("Unknown Runtime owner field"); }
    }

    // 【補足】ランタイム内のスキル（path）を、digest で示す内容のスナップショットとして固定する要求。
    public record SnapshotRequest(Owner owner, String path, String digest, ManagedExtensionPackages.Target target) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) { throw new IllegalArgumentException("Unknown Runtime Skill snapshot field"); }
    }

    // 【補足】スナップショット済みのスキルを拡張機能パッケージとして取り込む要求。
    // operationId / preparationId で冪等に再試行でき、sourceDigest と byteLength で内容を検証する【推測】。
    public record ImportRequest(Owner owner, String operationId, String preparationId, String sourceDigest, long byteLength,
            ManagedExtensionPackages.Target target, String extensionId) {
        @JsonAnySetter
        public void rejectUnknown(String name, JsonNode value) { throw new IllegalArgumentException("Unknown Runtime Skill import field"); }
    }
}
