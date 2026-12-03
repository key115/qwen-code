package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: セッションで使える MCP（Model Context Protocol）サーバーごとの
// 機能一覧（tools / resources / prompts）と、その発見（discovery）状態を JSON で返す読み取り専用サービス。
// 呼び出し元: server/.../api/ManagedMcpController（MCP カタログ取得エンドポイント）。
// MCP サーバー設定の追加・削除などの変更系は ManagedMcpManagementService が担当する。
@Service
public class ManagedMcpCatalogService {
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;

    public ManagedMcpCatalogService(ManagedAgentService sessions, ManagedExtensionRecordStore records) {
        this.sessions = sessions;
        this.records = records;
    }

    // 【補足】処理の流れ:
    //   1. セッション閲覧権限を確認
    //   2. "mcp_configuration" 種別の記録を全件読み、serverId ごとに代表 1 件を選ぶ（latest マップ）。
    //      Map.merge() は同じキーが既にあれば第 3 引数の関数で「どちらを残すか」を決める。ここでの規則は:
    //        - カタログ公開済み（catalogRef あり）の記録を、未公開の記録より優先する
    //        - どちらも同じ公開状態なら configRevision（設定の版番号）が大きい方を残す
    //      LinkedHashMap なので、出力順は最初に現れた serverId の順で安定する。
    //   3. 代表記録ごとにカタログ本体を読み（未公開なら空オブジェクト）、tools/resources/prompts を
    //      API 向けの snake_case（input_schema, mime_type など）に詰め替える
    //   4. discovery（各機能の発見状態）を付ける。releaseState が "active" かつ既知の状態値のときだけ
    //      その値を使い、それ以外はすべて "stale"（古い・信頼できない）として返す
    public JsonNode get(String tenantId, String actorId, String sessionId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        Map<String, JsonNode> latest = new LinkedHashMap<>();
        for (JsonNode record : records.listRecords(tenantId, sessionId, "mcp_configuration")) {
            latest.merge(record.get("serverId").textValue(), record, (previous, next) -> {
                boolean published = previous.hasNonNull("catalogRef");
                if (published != next.hasNonNull("catalogRef")) {
                    return published ? previous : next;
                }
                return previous.get("configRevision").longValue() >= next.get("configRevision").longValue()
                        ? previous : next;
            });
        }
        ObjectNode result = JsonNodeFactory.instance.objectNode()
                .put("object", "agent.mcp_catalog").put("session_id", sessionId);
        ArrayNode servers = result.putArray("servers");
        for (JsonNode record : latest.values()) {
            JsonNode catalog = record.hasNonNull("catalogRef")
                    ? records.readRecordResource(tenantId, sessionId, record.get("catalogRef"))
                    : JsonNodeFactory.instance.objectNode();
            ObjectNode server = servers.addObject().put("server_id", record.get("serverId").textValue());
            server.set("server_revision", record.get("serverRevision"));
            server.set("catalog_revision", record.get("catalogRevision"));
            for (String kind : new String[] {"tools", "resources", "prompts"}) {
                ArrayNode capabilities = server.putArray(kind);
                for (JsonNode capability : catalog.path(kind)) {
                    ObjectNode item = capabilities.addObject();
                    copy(capability, item, "name", "description");
                    if ("tools".equals(kind)) {
                        item.set("input_schema", capability.path("inputSchema").deepCopy());
                    } else if ("resources".equals(kind)) {
                        copy(capability, item, "uri");
                        if (capability.has("mimeType")) {
                            item.set("mime_type", capability.get("mimeType").deepCopy());
                        }
                    } else if (capability.has("arguments")) {
                        ArrayNode arguments = item.putArray("arguments");
                        for (JsonNode argument : capability.get("arguments")) {
                            copy(argument, arguments.addObject(), "name", "description", "required");
                        }
                    }
                }
            }
            ObjectNode discovery = server.putObject("discovery");
            boolean active = "active".equals(record.path("releaseState").asText());
            for (String kind : new String[] {"tools", "resources", "prompts"}) {
                String state = catalog.path("discovery").path(kind).asText("stale");
                discovery.put(kind, active && Set.of("complete", "partial", "failed", "stale").contains(state)
                        ? state : "stale");
            }
        }
        return result;
    }

    // 【補足】source に存在するフィールドだけを target へ深いコピー（deepCopy）する補助関数。
    // 存在しないフィールドは出力に含めない（null として出さない）。
    private static void copy(JsonNode source, ObjectNode target, String... fields) {
        for (String field : fields) {
            if (source.has(field)) {
                target.set(field, source.get(field).deepCopy());
            }
        }
    }
}
