package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 実行中セッションに適用する拡張パッケージ（extension package: スキル・コマンド・
// MCP サーバー・フックなどをまとめた配布単位）の構成を、照会・変更（apply）・再開（resume）するサービス。
// 呼び出し元: server/.../api/ManagedExtensionManagementController。
// 実際のインストールはハーネスが行い（harness.applyExtensions() など）、その経過は「設定インストール記録」
// （config install record）として保存される。記録は previousRecordRef で前の記録を指す連結リストになっており、
// 本サービスはそれをたどって現在の状態や過去の操作を探す。
// 記録の phase（段階）の例: preparing → committed → active（有効化済み）、失敗時は recovery_required など。
// パッケージ自体の認可・公開可否は ManagedExtensionPackageService に委譲する。
@Service
public class ManagedExtensionManagementService {
    private final SessionPolicyStore store;
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;
    private final ManagedExtensionPackageService packages;
    private final ObjectMapper json;
    private final HarnessConnector harness;

    public ManagedExtensionManagementService(SessionPolicyStore store, ManagedAgentService sessions,
            ManagedExtensionRecordStore records, ManagedExtensionPackageService packages,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, HarnessConnector harness) {
        this.store = store;
        this.sessions = sessions;
        this.records = records;
        this.packages = packages;
        this.json = json;
        this.harness = harness;
    }

    // 【補足】拡張構成のスナップショットを返す。operationId を指定すると、その操作時点の記録を返す。
    //   1. ワークスペース未割り当てなら空の結果（operationId 指定時は 404）
    //   2. 最新の設定記録がパッケージ形式でなければ（拡張機能を一度も使っていない等）空の結果
    //   3. operationId 指定時は、最大 4096 件まで previousRecordRef をたどって該当記録を探す
    //   4. snapshot() で整形し、withSelfService() でセルフサービス可否の情報を付ける
    public JsonNode query(String tenant, String actor, String sessionId, String operationId) {
        SessionRecord session = sessions.requireReadableSession(tenant, actor, sessionId);
        if (session.workspace() == null) {
            if (operationId != null) {
                throw missing();
            }
            return empty(sessionId, false);
        }
        boolean supported = packages.supported()
                && harness.supportsSessionExtensions();
        JsonNode latest = records.currentMcpSettings(tenant, sessionId);
        if (!ManagedConfigInstall.isPackageConfig(latest)) {
            if (operationId != null) {
                throw missing();
            }
            return withSelfService(empty(sessionId, supported), tenant, actor, session, supported);
        }
        JsonNode selected = latest;
        if (operationId != null) {
            if (!ManagedConfigInstall.uuid(operationId)) {
                throw invalid();
            }
            for (int step = 0; !operationId.equals(selected.path("operationId").asText()); step++) {
                if (step >= 4096 || selected.path("previousRecordRef").isNull()) {
                    throw missing();
                }
                selected = read(tenant, sessionId, selected.get("previousRecordRef"));
                if (!ManagedConfigInstall.isPackageConfig(selected)) {
                    throw missing();
                }
            }
        }
        return withSelfService(snapshot(tenant, sessionId, selected, supported), tenant, actor, session, supported);
    }

    // 【補足】冪等性キー（idempotency key）から操作 ID を算出して照会する。submit() のレスポンスを
    // 取りこぼしたクライアントが、同じキーで結果を確認するための API。
    public JsonNode lookup(String tenant, String actor, String sessionId, String key) {
        ManagedAgentService.validateIdempotencyKey(key);
        return query(tenant, actor, sessionId, applyOperationId(tenant, actor, sessionId, key));
    }

    // 【補足】利用者自身が拡張構成を変更できるか（selfService）を結果に付ける。
    //   supported: 機能そのものが有効か / canApply: このセッション・この利用者で今すぐ適用できるか
    //   （ACTIVE 状態で、適用権限と公開権限があること）/ runtimeSkillImportSupported: 実行時スキル取り込みが可能か
    private JsonNode withSelfService(ObjectNode result, String tenant, String actor, SessionRecord session, boolean supported) {
        boolean enabled = supported && packages.selfServiceSupported();
        result.putObject("selfService").put("supported", enabled).put("canApply", enabled && store.canApplyExtensions(session)
                && "ACTIVE".equals(session.status()) && packages.canPublish(tenant, actor, session.workspace().getWorkspaceId()))
                .put("runtimeSkillImportSupported", packages.runtimeSkillImportEnabled() && harness.supportsRuntimeSkillImport());
        return result;
    }

    // 【補足】テナント・操作者・セッション・冪等性キーを NUL 文字（\0）区切りで連結し、名前ベース UUID を作る。
    // 区切り文字を入れることで、"ab"+"c" と "a"+"bc" のような連結の曖昧さによる衝突を防いでいる。
    private static String applyOperationId(String tenant, String actor, String sessionId, String key) {
        return UUID.nameUUIDFromBytes(("managed-extension-apply\0" + tenant + "\0" + actor + "\0" + sessionId + "\0" + key)
                .getBytes(StandardCharsets.UTF_8)).toString();
    }

    // 【補足】拡張構成の変更（apply）を投入する。手順:
    //   1. コマンドは {extensions, expectedConfigRevision} のちょうど 2 項目で、リビジョンが妥当な範囲か検証
    //   2. extensions（ピン一覧）の形式を検証
    //   3. 決定的な operationId を算出し、ストアで変更権限を確認（この時点ではまだ書き込み前のチェック）
    //   4. 過去の記録をさかのぼり、同じ operationId の記録があれば再送とみなす。
    //      内容が同じなら既存結果を返し、異なれば 409 idempotency_conflict
    //   5. 新規なら、権限を改めて確認（第 5 引数 true）、実行権限・ハーネス対応・各パッケージの利用認可を確認
    //   6. harness.applyExtensions() を invoke() 経由で呼ぶ
    public JsonNode submit(String tenant, String actor, String sessionId, String key, JsonNode command) {
        ManagedAgentService.validateIdempotencyKey(key);
        if (command == null || !command.isObject() || command.size() != 2 || !command.has("extensions")
                || !command.path("expectedConfigRevision").isIntegralNumber()
                || !command.path("expectedConfigRevision").canConvertToLong()
                || command.path("expectedConfigRevision").longValue() < 0
                || command.path("expectedConfigRevision").longValue() > 9_007_199_254_740_990L) {
            throw invalid();
        }
        try {
            ManagedConfigInstall.pins(command.get("extensions"));
        } catch (ManagedExtensionRecords.InvalidRecordException error) {
            throw invalid();
        }
        String operationId = applyOperationId(tenant, actor, sessionId, key);
        SessionRecord session = store.requireExtensionManagement(tenant, actor, sessionId, operationId, false);
        Map<String, Object> request = new LinkedHashMap<>();
        request.put("operationId", operationId);
        request.put("actorKey", DigestUtils.sha256Hex(actor));
        request.put("expectedRevision", command.get("expectedConfigRevision").asLong());
        request.put("extensions", json.convertValue(command.get("extensions"), List.class));
        JsonNode previous = records.currentMcpSettings(tenant, sessionId);
        for (int step = 0; ManagedConfigInstall.isPackageConfig(previous); step++) {
            if (operationId.equals(previous.path("operationId").asText())) {
                if (!sameCommand(request, previous.get("command"))) {
                    throw new ManagedAgentException(409, "idempotency_conflict", "The extension operation key was used for another request.");
                }
                return query(tenant, actor, sessionId, operationId);
            }
            if (step >= 4095 || previous.path("previousRecordRef").isNull()) {
                break;
            }
            previous = read(tenant, sessionId, previous.get("previousRecordRef"));
        }
        session = store.requireExtensionManagement(tenant, actor, sessionId, operationId, true);
        packages.requireExecutionAccess(tenant, actor, session.workspace().getWorkspaceId());
        if (!harness.supportsSessionExtensions()) {
            throw unsupported();
        }
        List<ManagedExtensionPackages.Pin> pins = json.convertValue(command.get("extensions"), json.getTypeFactory().constructCollectionType(
                List.class, ManagedExtensionPackages.Pin.class));
        packages.authorizeSelection(tenant, actor, session.workspace().getWorkspaceId(), pins);
        return invoke(() -> harness.applyExtensions(tenant, sessionId, request), sessionId, operationId);
    }

    // 【補足】今回のリクエストと保存済みコマンドを JSON 木として比較する（キー順や数値表現の差を吸収するため
    // 一度バイト列にして読み直している）。
    private boolean sameCommand(Map<String, Object> request, JsonNode saved) {
        try {
            return json.readTree(json.writeValueAsBytes(request)).equals(saved);
        } catch (IOException error) {
            throw corrupt();
        }
    }

    // 【補足】途中で止まった拡張操作を再開する。最新記録がその operationId のものでなければ 404。
    // recoverPrevious=true なら、新しい構成の適用ではなく前の構成への復旧を依頼する【推測】。
    public JsonNode resume(String tenant, String actor, String sessionId, String operationId, boolean recoverPrevious) {
        if (!ManagedConfigInstall.uuid(operationId)) {
            throw invalid();
        }
        SessionRecord session = store.requireExtensionManagement(tenant, actor, sessionId, operationId, true);
        JsonNode current = records.currentMcpSettings(tenant, sessionId);
        if (!ManagedConfigInstall.isPackageConfig(current) || !operationId.equals(current.path("operationId").asText())) {
            throw missing();
        }
        if (!harness.supportsSessionExtensions() || session.workspace() == null) {
            throw unsupported();
        }
        packages.requireExecutionAccess(tenant, actor, session.workspace().getWorkspaceId());
        return invoke(() -> harness.continueExtensionOperation(tenant, sessionId, operationId, recoverPrevious), sessionId, operationId);
    }

    // 【補足】設定インストール記録を API 応答に整形する。
    //   - revision: 確定済み段階なら新しい configRevision、未確定なら変更前のリビジョン
    //   - requestedExtensions: 要求されたピン一覧（復旧モードの準備中は復元先のバンドル）
    //   - extensions: 記録をさかのぼって最初に見つかった active なバンドルのピン一覧（現在実際に有効なもの）
    //   - degradedComponents: 一部の機能（mcp / hooks）が劣化状態のパッケージ
    //   - operation: この記録の操作 ID・状態・モード・エラー
    private ObjectNode snapshot(String tenant, String sessionId, JsonNode body, boolean supported) {
        String phase = body.path("phase").asText();
        boolean committed = Set.of("committed", "active", "recovery_required").contains(phase);
        ObjectNode result = empty(sessionId, supported);
        result.put("revision", body.path(committed ? "configRevision" : "previousConfigRevision").asLong());
        JsonNode requestedRef = "recoverPrevious".equals(body.path("mode").asText()) && "preparing".equals(phase)
                ? body.path("restoresBundleRef") : body.path("bundleRef");
        result.set("requestedExtensions", requestedRef.isNull() ? body.path("command").get("extensions") : bundlePins(tenant, sessionId, requestedRef));
        JsonNode active = body;
        for (int step = 0; step < 4096; step++) {
            if ("active".equals(active.path("phase").asText())) {
                JsonNode bundle = bundlePackages(tenant, sessionId, active.get("bundleRef"));
                result.set("extensions", pinsOf(bundle));
                ObjectNode degraded = degradedComponents(bundle);
                if (degraded.size() > 0) {
                    result.set("degradedComponents", degraded);
                }
                break;
            }
            if (active.path("previousRecordRef").isNull()) {
                break;
            }
            active = read(tenant, sessionId, active.get("previousRecordRef"));
            if (!ManagedConfigInstall.isPackageConfig(active)) {
                break;
            }
        }
        ObjectNode operation = result.putObject("operation").put("operationId", body.path("operationId").asText())
                .put("state", phase).put("mode", body.path("mode").asText()).put("revision", body.path("configRevision").asLong());
        if (!body.path("error").isNull()) {
            operation.set("error", body.get("error"));
        }
        return result;
    }

    private ArrayNode bundlePins(String tenant, String sessionId, JsonNode ref) {
        return pinsOf(bundlePackages(tenant, sessionId, ref));
    }

    private JsonNode bundlePackages(String tenant, String sessionId, JsonNode ref) {
        JsonNode bundle = read(tenant, sessionId, ref);
        if (!"managed-extension-config-bundle".equals(bundle.path("kind").asText()) || !bundle.path("packages").isArray()) {
            throw corrupt();
        }
        return bundle;
    }

    private ArrayNode pinsOf(JsonNode bundle) {
        ArrayNode pins = json.createArrayNode();
        for (JsonNode entry : bundle.get("packages")) {
            pins.add(entry.get("pin"));
        }
        try {
            ManagedConfigInstall.pins(pins);
        } catch (ManagedExtensionRecords.InvalidRecordException error) {
            throw corrupt();
        }
        return pins;
    }

    // 【補足】パッケージごとの劣化コンポーネント一覧を {拡張ID: ["mcp","hooks"]} 形式で返す。
    // 値は最大 2 件・重複なし・既知の値のみで、違反すれば記録破損（409）とみなす。出力順は mcp, hooks に固定。
    private ObjectNode degradedComponents(JsonNode bundle) {
        ObjectNode degraded = json.createObjectNode();
        for (JsonNode entry : bundle.get("packages")) {
            JsonNode components = entry.get("degradedComponents");
            if (components == null) {
                continue;
            }
            if (!components.isArray() || components.size() > 2) {
                throw corrupt();
            }
            if (components.isEmpty()) {
                continue;
            }
            Set<String> seen = new HashSet<>();
            for (JsonNode component : components) {
                if (!component.isTextual() || !Set.of("mcp", "hooks").contains(component.asText())
                        || !seen.add(component.asText())) {
                    throw corrupt();
                }
            }
            ArrayNode list = degraded.putArray(entry.path("pin").path("extensionId").asText());
            for (String component : List.of("mcp", "hooks")) {
                if (seen.contains(component)) {
                    list.add(component);
                }
            }
        }
        return degraded;
    }

    // 【補足】コミット済みの記録リソースを読み JSON として解析する。解析できなければ記録破損（409）。
    private JsonNode read(String tenant, String sessionId, JsonNode ref) {
        var resource = records.readCommittedResource(tenant, sessionId, ref);
        JsonNode value = ManagedExtensionRecordStore.parse(new String(resource.bytes(), StandardCharsets.UTF_8));
        if (value == null) {
            throw corrupt();
        }
        return value;
    }

    private ObjectNode empty(String sessionId, boolean supported) {
        ObjectNode result = json.createObjectNode().put("sessionId", sessionId).put("supported", supported).put("revision", 0);
        result.putArray("extensions");
        result.putArray("requestedExtensions");
        return result;
    }

    // 【補足】ハーネス呼び出しの共通ラッパー。応答の sessionId / operationId が要求と一致するか確認し、
    // ハーネスの 4xx 拒否は安全な形式のエラーコードならそのまま伝え、それ以外の失敗は 503
    // （session_config_outcome_unknown: 結果不明なので照会か再開をしてほしい）に変換する。
    private JsonNode invoke(Supplier<Map<String, Object>> request, String sessionId, String operationId) {
        try {
            JsonNode result = json.valueToTree(request.get());
            if (!sessionId.equals(result.path("sessionId").asText()) || !operationId.equals(result.path("operation").path("operationId").asText())) {
                throw corrupt();
            }
            return result;
        } catch (HarnessHttpFailure error) {
            HttpStatus status = HttpStatus.resolve(error.getStatusCode());
            if (status != null && status.is4xxClientError() && error.getErrorCode() != null
                    && error.getErrorCode().matches("[a-z][a-z0-9_]{0,127}")) {
                throw new ManagedAgentException(status.value(), error.getErrorCode(), "Extension configuration was refused.");
            }
            throw unavailable();
        } catch (HarnessFailure error) {
            throw unavailable();
        }
    }

    // 【補足】このサービスで使うエラー応答の生成関数（ステータス・コード・メッセージを固定）。
    private static ManagedAgentException invalid() { return new ManagedAgentException(400, "invalid_request", "Invalid extension configuration."); }
    private static ManagedAgentException missing() { return new ManagedAgentException(404, "extension_operation_not_found", "The extension operation was not found."); }
    private static ManagedAgentException corrupt() { return new ManagedAgentException(409, "session_config_corrupt", "The saved configuration cannot be verified."); }
    private static ManagedAgentException unsupported() { return new ManagedAgentException(409, "unsupported_feature", "Extension configuration is unavailable."); }
    private static ManagedAgentException unavailable() { return new ManagedAgentException(503, "session_config_outcome_unknown", "Query or continue the original extension operation."); }
}
