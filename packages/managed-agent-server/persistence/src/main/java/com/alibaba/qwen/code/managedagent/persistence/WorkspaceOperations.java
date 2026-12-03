package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: ワークスペース関連の長時間操作（復旧・移行・廃止・子ワークスペース・セッション worktree）を
// ma_operation（操作 1 件 = 1 行）と ma_operation_work（操作内の作業単位）に保存・更新する共通ヘルパー。
// 1 インスタンスは 1 テナントに固定され、全ての読み書きでテナントの一致を確認する。
// 主な利用元: WorkspaceRecoveryStore, WorkspaceMigrationStore, WorkspaceOperatorRecoveryStore,
// JdbcChildWorkspaceStore, JdbcSessionWorktreeStore, ExternalWorkspaceRetirementService, WorkspaceStorageGuard など。
// データ形式: 操作固有のデータは result_json / payload_json に {"schemaVersion":1,"data":{...}} の封筒（envelope）形式で保存。
// 状態遷移は requireTransition() で種類ごとに許可された遷移だけを受け付ける（不正な遷移は例外）。
final class WorkspaceOperations {
    // 【補足】操作の種類。名前がそのまま ma_operation.operation_kind 列の値になる。
    enum Kind {
        WORKSPACE_RECOVERY, WORKSPACE_OPERATOR_RECOVERY, STORAGE_MIGRATION, WORKSPACE_RETIREMENT, CHILD_WORKSPACE, SESSION_WORKTREE
    }

    private static final ObjectMapper JSON = new ObjectMapper();
    // 【補足】TypeReference は Jackson でジェネリック型（Map<String, Object>）へ変換するための型情報。
    // Java の型消去（実行時にジェネリクスの型引数が消える）を回避するため、匿名サブクラス `{ }` で型を保持する定石。
    private static final TypeReference<LinkedHashMap<String, Object>> MAP = new TypeReference<>() { };
    private final JdbcTemplate jdbc;
    private final String tenant;

    WorkspaceOperations(JdbcTemplate jdbc, String tenant) {
        this.jdbc = jdbc;
        this.tenant = tenant;
    }

    String key(Kind kind, String id) {
        return key(kind, tenant, id);
    }

    static String key(Kind kind, String tenant, String id) {
        return ManagedIdentityRefs.tenantOperationRef(kind.name(), tenant, id);
    }

    static String hash(String... fields) {
        return ManagedSchemaKeys.key(fields);
    }

    // 【補足】操作行を読み、result_json の data 部分に主要列（状態・作成時刻など）を足した Map を返す。無ければ null。
    // lock=true なら FOR UPDATE。保存されたテナント・ID が要求と違えば不整合として例外。
    Map<String, Object> find(Kind kind, String id, boolean lock) {
        List<Map<String, Object>> rows = jdbc.query("SELECT " + ManagedSchemaProjection.OPERATION.columns() + " FROM ma_operation WHERE operation_ref = ?"
                        + " AND operation_kind = ?" + (lock ? " FOR UPDATE" : ""),
                (row, index) -> operation(row), key(kind, id), kind.name());
        if (rows.isEmpty()) {
            return null;
        }
        Map<String, Object> row = rows.getFirst();
        if (!tenant.equals(row.get("tenant_id")) || !id.equals(row.get("operation_id"))) {
            throw new IllegalStateException("Workspace operation identity conflicts");
        }
        return row;
    }

    // 【補足】操作行を新規作成する。data のキーで列を決める:
    // - storage_id: 対象ストレージ。LOCAL なら物理 ID（physical_id）も記録し、子ワークスペース/worktree 作成時は移行中でないことを確認。
    // - binding_id があれば対象種別は RUNTIME_BINDING、無ければ STORAGE。
    // - state（既定 PENDING）, phase, request_json, request_digest, available_at などは指定があれば使う。
    // その他の項目はすべて result_json の data に入る。
    void create(Kind kind, String id, Map<String, Object> data) {
        String storage = (String) data.get("storage_id");
        Object physical = null;
        if (storage != null) {
            var aliases = jdbc.queryForList("SELECT storage_kind FROM ma_storage WHERE tenant_id = ? AND storage_id = ?", String.class,
                    tenant, storage);
            if (aliases.size() == 1 && "LOCAL".equals(aliases.getFirst())) {
                physical = LocalStorageOwners.key(jdbc, tenant, storage);
                if (kind == Kind.CHILD_WORKSPACE || kind == Kind.SESSION_WORKTREE) {
                    WorkspaceMigrationAdmission.requireOpen(jdbc, tenant, storage);
                }
            }
        }
        String target = (String) data.getOrDefault("binding_id", storage == null ? id : storage);
        Object revision = data.get("runtime_generation");
        String request = (String) data.getOrDefault("request_json", encode(data));
        String state = (String) data.getOrDefault("state", "PENDING");
        requireState(kind, state);
        jdbc.update("INSERT INTO ma_operation (operation_ref, scope_kind, scope_id, operation_kind, operation_id, tenant_id, session_id, target_kind, target_id, target_revision, storage_id, physical_id, state, phase, delivery_state, request_digest, request_json, result_json, available_at, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                key(kind, id), "TENANT", tenant.getBytes(StandardCharsets.UTF_8), kind.name(), id,
                tenant, data.get("session_id"),
                data.containsKey("binding_id") ? "RUNTIME_BINDING" : "STORAGE", target.getBytes(StandardCharsets.UTF_8), revision,
                storage,
                physical, state, data.getOrDefault("phase", state), data.get("delivery_state"),
                data.getOrDefault("request_digest", hash(request)), request, envelope(data), data.getOrDefault("available_at", 0L));
    }

    // 【補足】行ロックして読み、状態遷移が許可されているか確認してから changes をマージして保存する。
    // state だけ変えて phase を指定しなかった場合は phase も同じ値にそろえる。
    void update(Kind kind, String id, Map<String, Object> changes) {
        Map<String, Object> row = find(kind, id, true);
        if (row == null) {
            throw new IllegalStateException("Workspace operation is missing");
        }
        Object desired = changes.getOrDefault("state", row.get("state"));
        requireTransition(kind, (String) row.get("state"), (String) desired);
        row.putAll(changes);
        if (changes.containsKey("state") && !changes.containsKey("phase")) {
            row.put("phase", row.get("state"));
        }
        jdbc.update("UPDATE ma_operation SET state = ?, phase = ?, result_json = ?, gmt_modified = " + ManagedSchemaTime.SQL_NOW + " WHERE operation_ref = ? AND operation_kind = ?",
                row.get("state"), row.get("phase") == null ? row.get("state") : row.get("phase"), envelope(row), key(kind, id), kind.name());
    }

    static List<Map<String, Object>> rows(JdbcTemplate jdbc, String sql, Object... arguments) {
        return jdbc.query(sql, (row, index) ->
                ManagedSchemaRows.read(row), arguments);
    }

    // 【補足】可変長引数をキーと値の交互の並びとして受け取り、順序付き Map にする小道具。
    // 例: values("state", "READY", "storage_id", "s1") → {state=READY, storage_id=s1}。
    static Map<String, Object> values(Object... fields) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (int index = 0; index < fields.length; index += 2) {
            result.put((String) fields[index], fields[index + 1]);
        }
        return result;
    }

    // 【補足】操作配下の作業単位（ma_operation_work）を追加・検索・更新する。target は作業対象（セッション ID 等）。
    // payload_json には workKey（= target_id）も埋め込み、読み出し時に列と一致するか確認して取り違えを検出する。
    void insertWork(Kind kind, String id, String workKind, String target,
            String session, Map<String, Object> data, String state) {
        jdbc.update("INSERT INTO ma_operation_work (operation_ref, work_kind, target_id, tenant_id, session_id, storage_id, state, payload_json, evidence_resource_ref, evidence_sha256, gmt_create, gmt_modified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")",
                key(kind, id), workKind, target.getBytes(StandardCharsets.UTF_8), tenant, session,
                data.get("storage_id"), state, workEnvelope(target, data), data.get("evidence_resource_ref"), data.get("evidence_sha256"));
    }

    Map<String, Object> findWork(Kind kind, String id, String workKind, String target, boolean lock) {
        List<Map<String, Object>> rows = jdbc.query("SELECT " + ManagedSchemaProjection.OPERATION_WORK.columns() + " FROM ma_operation_work WHERE operation_ref = ?"
                        + " AND work_kind = ? AND target_id = ?" + (lock ? " FOR UPDATE" : ""),
                (row, index) -> {
                    if (!tenant.equals(row.getString("tenant_id"))) {
                        throw new IllegalStateException("Workspace work tenant conflicts");
                    }
                    return work(row);
                }, key(kind, id), workKind, target);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    void updateWork(Kind kind, String id, String workKind, String target, Map<String, Object> changes) {
        Map<String, Object> row = findWork(kind, id, workKind, target, true);
        if (row == null) {
            throw new IllegalStateException("Workspace operation work is missing");
        }
        row.putAll(changes);
        jdbc.update("UPDATE ma_operation_work SET state = ?, payload_json = ?, gmt_modified = " + ManagedSchemaTime.SQL_NOW + " WHERE operation_ref = ? AND work_kind = ? AND target_id = ?",
                row.get("state"), workEnvelope((String) row.get("work_key"), row), key(kind, id), workKind, target);
    }

    static Map<String, Object> operation(ResultSet row) throws SQLException {
        Map<String, Object> data = decode(row.getString("result_json"));
        data.put("operation_id", row.getString("operation_id"));
        data.put("tenant_id", row.getString("tenant_id"));
        data.put("request_digest", row.getString("request_digest"));
        data.put("request_json", row.getString("request_json"));
        data.put("state", row.getString("state"));
        data.put("phase", row.getString("phase"));
        data.put("created_at", row.getLong("gmt_create"));
        data.put("updated_at", row.getLong("gmt_modified"));
        return data;
    }

    static Map<String, Object> work(ResultSet row) throws SQLException {
        Map<String, Object> data = decode(row.getString("payload_json"));
        String rawKey = row.getString("target_id");
        if (!rawKey.equals(decodeKey(row.getString("payload_json")))) {
            throw new IllegalStateException("Workspace work identity conflicts");
        }
        data.put("work_key", rawKey);
        data.put("session_id", row.getString("session_id"));
        data.put("state", row.getString("state"));
        data.put("evidence_resource_ref", ManagedSchemaRows.identity(row, "evidence_resource_ref"));
        data.put("evidence_sha256", row.getString("evidence_sha256"));
        return data;
    }

    // 【補足】操作の種類ごとに許される状態の一覧。switch 式（Java 14+）で種類 → 状態集合を返している。
    static void requireState(Kind kind, String state) {
        Set<String> allowed = switch (kind) {
            case WORKSPACE_RECOVERY -> Set.of("CAPTURING", "VERIFYING", "SEALED", "VERIFIED", "INVALIDATED");
            case WORKSPACE_OPERATOR_RECOVERY -> Set.of("PREPARED", "ATTESTED", "COMPLETED");
            case STORAGE_MIGRATION -> Set.of("RETIRING", "RETIRED", "PREPARING", "PREPARED", "COMPLETED", "ABORTED", "INVALIDATED");
            case WORKSPACE_RETIREMENT -> Set.of("DRAINING", "PLATFORM_CLEANED", "RELEASED");
            case CHILD_WORKSPACE -> Set.of(JdbcChildWorkspaceStore.PREPARING, JdbcChildWorkspaceStore.READY,
                    JdbcChildWorkspaceStore.MERGING, JdbcChildWorkspaceStore.APPLYING, JdbcChildWorkspaceStore.APPLIED,
                    JdbcChildWorkspaceStore.MERGED, JdbcChildWorkspaceStore.CONFLICTED, JdbcChildWorkspaceStore.DISCARDING,
                    JdbcChildWorkspaceStore.DISCARDED, JdbcChildWorkspaceStore.FAILED, JdbcChildWorkspaceStore.BLOCKED);
            case SESSION_WORKTREE -> Set.of("PREPARING", "READY", "FAILED", "BLOCKED", "REMOVING", "REMOVED");
        };
        if (!allowed.contains(state)) {
            throw new IllegalArgumentException("Unknown state for Workspace operation " + kind);
        }
    }

    // 【補足】許可される状態遷移（同じ状態への更新は常に可）:
    // - WORKSPACE_RECOVERY: CAPTURING → SEALED / INVALIDATED、VERIFYING → VERIFIED
    // - WORKSPACE_OPERATOR_RECOVERY: PREPARED → ATTESTED → COMPLETED
    // - STORAGE_MIGRATION: RETIRING → RETIRED → PREPARING → PREPARED → COMPLETED。完了/中止前ならいつでも ABORTED / INVALIDATED へ
    // - WORKSPACE_RETIREMENT: DRAINING → PLATFORM_CLEANED → RELEASED
    // - CHILD_WORKSPACE / SESSION_WORKTREE: このヘルパー経由の状態変更は不可（各専用ストアが直接管理する）【推測】
    private static void requireTransition(Kind kind, String from, String to) {
        requireState(kind, from);
        requireState(kind, to);
        boolean allowed = from.equals(to) || switch (kind) {
            case WORKSPACE_RECOVERY -> "CAPTURING".equals(from) && Set.of("SEALED", "INVALIDATED").contains(to)
                    || "VERIFYING".equals(from) && "VERIFIED".equals(to);
            case WORKSPACE_OPERATOR_RECOVERY -> "PREPARED".equals(from) && "ATTESTED".equals(to)
                    || "ATTESTED".equals(from) && "COMPLETED".equals(to);
            case STORAGE_MIGRATION -> !Set.of("COMPLETED", "ABORTED").contains(from)
                    && (Set.of("ABORTED", "INVALIDATED").contains(to)
                    || "RETIRING".equals(from) && "RETIRED".equals(to)
                    || "RETIRED".equals(from) && "PREPARING".equals(to)
                    || "PREPARING".equals(from) && "PREPARED".equals(to)
                    || "PREPARED".equals(from) && "COMPLETED".equals(to));
            case WORKSPACE_RETIREMENT -> "DRAINING".equals(from) && "PLATFORM_CLEANED".equals(to)
                    || "PLATFORM_CLEANED".equals(from) && "RELEASED".equals(to);
            case CHILD_WORKSPACE, SESSION_WORKTREE -> false;
        };
        if (!allowed) {
            throw new IllegalStateException("Workspace operation transition conflicts");
        }
    }

    private static Map<String, Object> decode(String value) {
        try {
            JsonNode document = JSON.readTree(value);
            if (document.path("schemaVersion").asInt() != 1 || !document.path("data").isObject()) {
                throw new IllegalStateException("Workspace operation payload version is invalid");
            }
            return JSON.convertValue(document.path("data"), MAP);
        } catch (IOException error) {
            throw new IllegalStateException("Workspace operation payload is invalid", error);
        }
    }

    private static String decodeKey(String value) {
        try {
            return JSON.readTree(value).path("workKey").asText();
        } catch (IOException error) {
            throw new IllegalStateException("Workspace work identity is invalid", error);
        }
    }

    // 【補足】result_json 用に、列として別に保存される項目（状態・時刻・ID など）を除いて封筒形式に包む。
    private static String envelope(Map<String, Object> value) {
        Map<String, Object> data = new LinkedHashMap<>(value);
        data.remove("created_at");
        data.remove("updated_at");
        data.remove("request_json");
        data.remove("request_digest");
        data.remove("operation_id");
        data.remove("tenant_id");
        data.remove("state");
        data.remove("phase");
        return encode(Map.of("schemaVersion", 1, "data", data));
    }

    private static String workEnvelope(String key, Map<String, Object> value) {
        return encode(Map.of("schemaVersion", 1, "workKey", key, "data", value));
    }

    private static String encode(Object value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (IOException error) {
            throw new IllegalStateException("Workspace operation payload cannot be encoded", error);
        }
    }
}
