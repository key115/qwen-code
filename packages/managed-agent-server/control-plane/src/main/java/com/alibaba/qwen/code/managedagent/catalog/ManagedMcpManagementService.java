package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels.ManagedMcpManagementCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 実行中セッションの MCP（Model Context Protocol）サーバー構成を管理する
// （一覧取得・追加/編集/削除/有効化/無効化/再読み込み/再起動・操作状態の照会）サービス。
// 呼び出し元: server/.../api/ManagedMcpController。
// 実際の変更はコントロールプレーンでは行わず、HarnessConnector 経由でハーネス（Hosted Harness: エージェント本体の
// 実行環境）に依頼する。ここでは主に次を担う:
//   - 権限・機能サポートの確認（SessionPolicyStore.requireMcpManagement()、harness.supportsMcpManagement()）
//   - 入力の厳密な検証と、冪等性キーから決定的な operationId を生成
//   - ハーネスから返ったスナップショット（snapshot）の形式を厳密に検証し、不正なら 503 に変換
// 読み取り専用のカタログ表示は ManagedMcpCatalogService を参照。
@Service
public class ManagedMcpManagementService {
    private static final Set<String> ACTIONS = Set.of("add", "edit", "remove", "enable", "disable", "reload", "restart");
    private final ManagedAgentService sessions;
    private final SessionPolicyStore store;
    private final HarnessConnector harness;
    private final ObjectMapper json;

    public ManagedMcpManagementService(ManagedAgentService sessions, SessionPolicyStore store,
            HarnessConnector harness, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.store = store;
        this.harness = harness;
        this.json = json;
    }

    // 【補足】現在の MCP 管理スナップショットを取得する。
    // 機能非対応（ストアが unsupported_feature を返す、またはハーネス/ツールプロファイルが非対応）の場合は
    // エラーにせず supported=false の空スナップショットを返す。UI が「この環境では MCP 管理不可」と表示できるようにするため。
    public JsonNode get(String tenantId, String actorId, String sessionId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        SessionRecord session;
        try {
            session = store.requireMcpManagement(tenantId, actorId, sessionId, null);
        } catch (ManagedAgentException unsupported) {
            if (!"unsupported_feature".equals(unsupported.getCode())) {
                throw unsupported;
            }
            return unsupported(sessionId);
        }
        if (!harness.supportsMcpManagement() || !harness.supportsLifecycle(session.toolProfile())) {
            return unsupported(sessionId);
        }
        return invoke(() -> harness.mcpManagement(tenantId, sessionId));
    }

    // 【補足】MCP 管理コマンドを投入する。手順:
    //   1. 閲覧権限と冪等性キーの形式を確認
    //   2. コマンド検証（どれかに違反すれば 400）:
    //      - action が ACTIONS に含まれる / serverId が英数字と ._:- の 1〜128 文字
    //      - expectedRevision（楽観的ロック用の期待リビジョン）が 0 以上、JS の安全な整数上限未満
    //      - add/edit のときだけ server（サーバー定義）が必須で、それ以外では指定不可
    //      - server が指定されたら、その serverId がコマンドの serverId と一致
    //   3. operationId を UUID.nameUUIDFromBytes()（名前ベースの UUID v3）で生成。
    //      テナント・操作者・セッション・冪等性キーから決まるので、同じリクエストを再送しても同じ ID になり、
    //      ハーネス側で二重実行を防げる
    //   4. ストアで MCP 管理の可否を確認し、ハーネス非対応なら 409
    //   5. 操作者 ID は SHA-256 ハッシュ（actorKey）にしてからハーネスへ渡す（生の ID を外に出さない）
    //   6. harness.manageMcp() を invoke() 経由で呼び、結果を検証して返す
    public JsonNode submit(String tenantId, String actorId, String sessionId, String idempotencyKey,
            ManagedMcpManagementCommand command) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        if (!ACTIONS.contains(command.action()) || !command.serverId().matches("[A-Za-z0-9._:-]{1,128}")
                || command.expectedRevision() == null || command.expectedRevision() < 0
                || command.expectedRevision() >= 9_007_199_254_740_991L
                || Set.of("add", "edit").contains(command.action()) != (command.server() != null)
                || command.server() != null && !command.serverId().equals(command.server().serverId())) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid MCP management command.");
        }
        Map<String, Object> request = new LinkedHashMap<>();
        try {
            request.put("operationId", UUID.nameUUIDFromBytes(json.writeValueAsBytes(
                    List.of("managed-mcp-command", tenantId, actorId, sessionId, idempotencyKey))).toString());
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot encode MCP command identity", error);
        }
        SessionRecord session = store.requireMcpManagement(tenantId, actorId, sessionId, (String) request.get("operationId"));
        if (!harness.supportsMcpManagement() || !harness.supportsLifecycle(session.toolProfile())) {
            throw new ManagedAgentException(409, "unsupported_feature", "MCP management is unavailable.");
        }
        request.put("actorKey", DigestUtils.sha256Hex(actorId));
        request.put("action", command.action());
        request.put("serverId", command.serverId());
        request.put("expectedRevision", command.expectedRevision());
        if (command.server() != null) {
            request.put("server", Map.of("serverId", command.server().serverId(),
                    "serverRevision", command.server().serverRevision(), "definitionDigest", command.server().definitionDigest()));
        }
        return invoke(() -> harness.manageMcp(tenantId, sessionId, request));
    }

    // 【補足】submit() で投入した操作（operationId）の状態を照会する。
    // operationId は UUID 形式（バージョン 1〜5、variant 8/9/a/b）であることを正規表現で検証する。
    public JsonNode operation(String tenantId, String actorId, String sessionId, String operationId) {
        sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (operationId == null || !operationId.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")) {
            throw new ManagedAgentException(400, "invalid_request", "Invalid MCP operation identity.");
        }
        SessionRecord session = store.requireMcpManagement(tenantId, actorId, sessionId, null);
        if (!harness.supportsMcpManagement() || !harness.supportsLifecycle(session.toolProfile())) {
            throw new ManagedAgentException(409, "unsupported_feature", "MCP management is unavailable.");
        }
        return invoke(() -> harness.mcpManagementOperation(tenantId, sessionId, operationId));
    }

    // 【補足】MCP 管理が使えない場合に返す空スナップショット（supported=false, revision=0, 空配列）。
    private JsonNode unsupported(String sessionId) {
        var result = json.createObjectNode().put("sessionId", sessionId).put("revision", 0).put("supported", false);
        result.putArray("servers");
        result.putArray("availableServers");
        return result;
    }

    // 【補足】ハーネス呼び出しの共通ラッパー。Supplier（引数なしで値を返す関数、Java 8 の関数型インターフェース）で
    // 呼び出しを受け取り、例外を API エラーに変換する:
    //   - 成功: Map を JsonNode に変換し、requireSnapshot() で形式検証。不正なら HarnessFailure → 503
    //   - HarnessHttpFailure（ハーネスが HTTP エラーで拒否）:
    //       4xx かつエラーコードが安全な形式（小文字英数字と _）なら、そのステータスとコードを利用者に伝える。
    //       それ以外（5xx や不明な形式）は「元の操作が成功したか確認できない」として 503
    //   - その他の HarnessFailure（通信失敗など）も 503
    // 【補足】catch の順序は重要。HarnessHttpFailure は HarnessFailure のサブクラス【推測】なので先に捕捉している。
    private JsonNode invoke(Supplier<Map<String, Object>> request) {
        try {
            JsonNode result = json.valueToTree(request.get());
            requireSnapshot(result);
            return result;
        } catch (HarnessHttpFailure refusal) {
            HttpStatus status = HttpStatus.resolve(refusal.getStatusCode());
            String code = refusal.getErrorCode();
            if (status == null || !status.is4xxClientError() || code == null || !code.matches("[a-z][a-z0-9_]{0,127}")) {
                throw new ManagedAgentException(503, "managed_mcp_management_unavailable",
                        "The original MCP operation cannot be confirmed.");
            }
            throw new ManagedAgentException(status.value(), code, "hosted_mcp_session_load_required".equals(code)
                    ? "Continue or recover the Session before managing MCP servers." : "MCP management was refused.");
        } catch (HarnessFailure unavailable) {
            throw new ManagedAgentException(503, "managed_mcp_management_unavailable",
                    "The original MCP operation cannot be confirmed.");
        }
    }

    // 【補足】ハーネスから返ったスナップショットの形式を厳密に検証する（信頼境界をまたぐ入力の防御）。
    // 期待する形:
    //   { sessionId, supported, revision, servers[], availableServers[], (operation) }
    //   ※ フィールド数を厳密に確認（operation があれば 6、なければ 5）し、余計なフィールドも拒否する
    //   - servers: セッションで選択済みのサーバー。各要素は serverId/serverRevision/definitionDigest/state の 4 項目。
    //     removed 以外の件数が 32 を超えたら容量超過
    //   - availableServers: 追加可能な公開サーバー。state の代わりに transport（stdio / streamable-http / sse）を持つ
    //   - operation: 直近の操作。state は pending / settled / failed / recovery_required、error は code のみ
    // 1 つでも違反があれば HarnessFailure を投げ、invoke() で 503 に変換される。
    private static void requireSnapshot(JsonNode body) {
        if (!body.isObject() || body.size() != (body.has("operation") ? 6 : 5)
                || !body.path("sessionId").isTextual() || !body.path("supported").isBoolean()
                || !counter(body.path("revision"), 0) || !body.path("servers").isArray()
                || body.path("servers").size() > ManagedExtensionRecords.MAX_MCP_SELECTION_ENTRIES
                || !body.path("availableServers").isArray()) {
            throw new HarnessFailure("Invalid MCP management snapshot");
        }
        for (String field : List.of("servers", "availableServers")) {
            boolean published = "availableServers".equals(field);
            int selected = 0;
            for (JsonNode server : body.get(field)) {
                if (!server.isObject() || server.size() != 4 || !server.path("serverId").isTextual()
                        || !server.path("serverId").asText().matches("[A-Za-z0-9._:-]{1,128}")
                        || !counter(server.path("serverRevision"), 1) || !server.path("definitionDigest").isTextual()
                        || !server.path("definitionDigest").asText().matches("[a-f0-9]{64}")
                        || !(published ? Set.of("stdio", "streamable-http", "sse").contains(server.path("transport").asText())
                                : Set.of("enabled", "disabled", "removed").contains(server.path("state").asText()))) {
                    throw new HarnessFailure("Invalid MCP management server");
                }
                if (!published && !"removed".equals(server.path("state").asText())) {
                    selected++;
                }
            }
            if (!published && selected > 32) {
                throw new HarnessFailure("MCP management selection capacity exceeded");
            }
        }
        if (body.has("operation")) {
            JsonNode operation = body.get("operation");
            if (!operation.isObject() || operation.size() != (operation.has("error") ? 6 : 5)
                    || !operation.path("operationId").asText().matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
                    || !ACTIONS.contains(operation.path("action").asText())
                    || !operation.path("serverId").isTextual() || !operation.path("serverId").asText().matches("[A-Za-z0-9._:-]{1,128}")
                    || !counter(operation.path("revision"), 1)
                    || !Set.of("pending", "settled", "failed", "recovery_required").contains(operation.path("state").asText())
                    || operation.has("error") && (!operation.path("error").isObject() || operation.path("error").size() != 1
                            || !operation.path("error").path("code").isTextual()
                            || !operation.path("error").path("code").asText().matches("[a-z][a-z0-9_]{0,127}"))) {
                throw new HarnessFailure("Invalid MCP management operation");
            }
        }
    }

    // 【補足】整数カウンター（リビジョン等）の検証: 整数で long に収まり、minimum 以上かつ
    // JS の安全な整数上限（2^53-1）以下であること。
    private static boolean counter(JsonNode value, long minimum) {
        return value.isIntegralNumber() && value.canConvertToLong()
                && value.longValue() >= minimum && value.longValue() <= 9_007_199_254_740_991L;
    }
}
