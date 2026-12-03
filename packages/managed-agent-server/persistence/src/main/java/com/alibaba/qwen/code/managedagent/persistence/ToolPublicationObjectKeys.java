package com.alibaba.qwen.code.managedagent.persistence;

import com.fasterxml.jackson.databind.JsonNode;

import static com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract.ossScope;

// 【補足】このファイルの役割: ツール出力の公開データをオブジェクトストレージ（OSS）に置くときのオブジェクトキーを作る。
// 形式: managed-tool-results/<Session のスコープ>/<publicationId>/<slot>（slot 例: admission, terminal, segment:stdout:0）。
// 呼び出し元: ToolPublicationDataStore。キーの形式は ToolPublicationObjectKeysTest で固定されている。
final class ToolPublicationObjectKeys {
    private ToolPublicationObjectKeys() {
    }

    static String forSlot(JsonNode key, String publicationId, String slot) {
        return "managed-tool-results/" + ossScope(key) + "/" + publicationId + "/" + slot;
    }
}
