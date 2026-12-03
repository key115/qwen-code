package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Service;

// 【補足】このファイルの役割: セッションに登録されているフック（hook: ツール実行前後などのイベントで
// 自動実行される処理）の一覧（hook catalog）を JSON で返す読み取り専用サービス。
// 呼び出し元: server/.../api/ManagedHookController（GET /v1/agents/sessions/{sessionId}/hook-catalog）。
// データ元: ManagedExtensionRecordStore に記録された最新のフック登録（hook registration）と、
// そこから参照されるカタログ本体（catalogRef が指すリソース）。
@Service
public class ManagedHookCatalogService {
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;

    public ManagedHookCatalogService(ManagedAgentService sessions, ManagedExtensionRecordStore records) {
        this.sessions = sessions;
        this.records = records;
    }

    // 【補足】処理の流れ:
    //   1. セッションの閲覧権限を確認（読めなければ例外）
    //   2. {"object":"agent.hook_catalog","session_id":...,"catalogs":[]} の骨組みを作る
    //   3. 最新のフック登録があれば、カタログ本体を読み、各フック記述子（descriptor）を
    //      API 向けの snake_case キー（hook_id, event_name, fail_closed など）に詰め替えて追加する
    // 登録が無ければ catalogs は空配列のまま返る。内部表現は camelCase、外部 API は snake_case という変換を
    // ここで行っている点に注意。
    // 【補足】"once" は onceKey の有無から算出（1 回だけ実行するフックかどうか）。
    // "fail_closed" は、フックが失敗したときに処理全体を止める（安全側に倒す）かどうかのフラグ。
    public JsonNode get(String tenantId, String actorId, String sessionId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        ObjectNode result = JsonNodeFactory.instance.objectNode()
                .put("object", "agent.hook_catalog").put("session_id", sessionId);
        ArrayNode catalogs = result.putArray("catalogs");
        records.latestHookRegistration(tenantId, sessionId).ifPresent(registration -> {
            JsonNode catalog = records.readRecordResource(tenantId, sessionId, registration.get("catalogRef"));
            ObjectNode published = catalogs.addObject().put("catalog_id", registration.get("catalogId").textValue());
            published.set("catalog_revision", registration.get("catalogRevision"));
            ArrayNode hooks = published.putArray("hooks");
            for (JsonNode descriptor : catalog.path("hooks")) {
                ObjectNode hook = hooks.addObject()
                        .put("hook_id", descriptor.path("hookId").asText())
                        .put("event_name", descriptor.path("eventName").asText())
                        .put("type", descriptor.path("config").path("type").asText())
                        .put("sequential", descriptor.path("sequential").asBoolean())
                        .put("async", descriptor.path("async").asBoolean())
                        .put("fail_closed", descriptor.path("failClosed").asBoolean())
                        .put("once", descriptor.hasNonNull("onceKey"));
                if (descriptor.path("matcher").isTextual()) {
                    hook.put("matcher", descriptor.get("matcher").textValue());
                }
            }
        });
        return result;
    }
}
