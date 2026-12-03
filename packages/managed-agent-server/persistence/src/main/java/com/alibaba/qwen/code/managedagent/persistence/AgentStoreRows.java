package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnSummary;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

// 【補足】このファイルの役割: ManagedAgentStore 系の各操作クラス（AgentLifecycleOperations, AgentSessionQueries,
// AgentExecutionOperations, AgentEventJournal など）が共有する「DB 行の読み書きヘルパー」。
// - ResultSet（JDBC の検索結果行）を SessionRecord / TurnRecord / TurnSummary に変換する RowMapper を持つ。
// - セッション・ターンの検索（find*）、存在しなければ 404 にする取得（require*）、行ロック付き取得（*ForUpdate）を提供する。
// - JSON の読み書き、スキーマの段階的アップグレード中に列が無い場合の安全な読み取り（additive*）などの小道具もここにある。
// 【補足】RowMapper は「1 行 → Java オブジェクト」の変換関数（Spring JDBC のインターフェース）で、ここではラムダで実装している。
final class AgentStoreRows {
    private final HarnessRules harnessRules;
    private final JdbcTemplate jdbc;
    private final ObjectMapper objectMapper;

    AgentStoreRows(HarnessRules harnessRules,
            JdbcTemplate jdbc,
            ObjectMapper objectMapper) {
        this.harnessRules = harnessRules;
        this.jdbc = jdbc;
        this.objectMapper = objectMapper;
        // 【補足】sessionMapper はイベントストリームの結合（LEFT JOIN）結果が必須。ストリーム行が無いセッションは
        // 壊れた状態とみなして例外にする。一覧用の sessionListMapper はこの検査をしない（一覧全体を失敗させないため）。
        this.sessionMapper = (result, row) -> {
            if (result.getObject("list_last_sequence") == null || result.getObject("list_floor_sequence") == null) {
                throw new IllegalStateException("Session stream is unavailable.");
            }
            return readSession(result, new StreamCounters(result.getLong("list_last_sequence"),
                    result.getLong("list_floor_sequence"), optionalLong(result, "list_last_activity")));
        };
        this.sessionListMapper = (result, row) ->
                        readSession(
                                result,
                                new StreamCounters(
                                        result.getLong("list_last_sequence"),
                                        result.getLong("list_floor_sequence"),
                                        optionalLong(result, "list_last_activity")));
        this.turnSummaryMapper = (result, row) ->
                        new TurnSummary(
                                result.getString("session_id"),
                                result.getString("turn_id"),
                                result.getString("status"),
                                result.getLong("gmt_create"),
                                nullableLong(result, "completed_at"),
                                result.getString("error_code"));
        this.turnMapper = (result, row) ->
                new TurnRecord(result.getString("tenant_id"),
                        result.getString("session_id"),
                        result.getString("turn_id"),
                        result.getString("prompt_id"),
                        readInput(result.getString("input_json")),
                        result.getString("payload_digest"),
                        result.getString("status"),
                        result.getBoolean("is_submission_attempted"),
                        result.getString("harness_event_epoch"),
                        nullableLong(result, "harness_last_event_id"),
                        result.getString("dispatch_owner"),
                        nullableLong(result, "dispatch_lease_until"),
                        result.getInt("retry_count"),
                        additiveInt(result, "consecutive_failures"),
                        additiveInt(result, "budget_exempt_failures"),
                        nullableLong(result, "retry_after"),
                        result.getString("error_code"),
                        result.getString("error_message"),
                        result.getLong("gmt_create"),
                        result.getLong("gmt_modified"),
                        nullableLong(result, "completed_at"),
                        result.getLong("version"));
    }

    static final Logger LOG = LoggerFactory.getLogger(
            ManagedAgentStore.class);

    static final TypeReference<List<Map<String, Object>>> INPUT_TYPE =
            new TypeReference<>() {
            };

    static final TypeReference<Map<String, Object>> MAP_TYPE =
            new TypeReference<>() {
            };

    static final List<String> ACTIVE_TURN_STATES = List.of(
            "ACCEPTED", "RUNNING", "CANCELLING");

    // 【補足】セッション行に、SESSION 種別イベントストリームの最終シーケンス番号・再生可能な下限・最終更新時刻を
    // 結合して取る SELECT 文の先頭部分。呼び出し側が WHERE 句を後ろに連結して使う（findSession() など）。
    static final String SESSION_WITH_STREAM =
            "SELECT " + ManagedSchemaProjection.SESSION.columns("ma_session") + ", es.last_sequence AS list_last_sequence, es.replay_floor_sequence AS list_floor_sequence, es.gmt_modified AS list_last_activity FROM ma_session LEFT JOIN ma_event_stream es ON es.tenant_id = ma_session.tenant_id AND es.session_id = ma_session.session_id AND es.stream_kind = 'SESSION' AND es.stream_id = ''";

    final RowMapper<SessionRecord> sessionMapper;

    final RowMapper<SessionRecord> sessionListMapper;

    SessionRecord readSession(ResultSet result, StreamCounters counters) throws SQLException {
        return new SessionRecord(
                result.getString("tenant_id"),
                result.getString("session_id"),
                result.getString("agent_id"),
                result.getString("agent_revision"),
                result.getString("title"),
                result.getString("status"),
                result.getString("harness_boot_id"),
                result.getString("harness_event_epoch"),
                result.getLong("harness_last_event_id"),
                counters.lastSequence(),
                counters.floorSequence(),
                result.getLong("gmt_create"),
                result.getLong("gmt_modified"),
                nullableLong(result, "deleted_at"),
                result.getLong("version"),
                readBinding(result),
                result.getString("approval_mode"),
                result.getString("tool_profile"),
                result.getString("agent_definition_digest"), result.getInt("public_child_agents_version"),
                result.getString("model_config_digest"), result.getString("memory_store_id"), result.getBoolean("owner_only"),
                result.getString("preview"), counters.lastActivity());
    }

    // 【補足】結果セットに列が含まれていればその値（NULL 可）、列自体が無ければ null を返す。
    // SELECT 文によって list_last_activity 列を含まない場合があるため、列の有無をメタデータで確認している。
    private static Long optionalLong(ResultSet result, String column)
            throws SQLException {
        ResultSetMetaData meta = result.getMetaData();
        for (int index = 1; index <= meta.getColumnCount(); index++) {
            if (meta.getColumnLabel(index).equalsIgnoreCase(column)) {
                return nullableLong(result, column);
            }
        }
        return null;
    }

    final RowMapper<TurnSummary> turnSummaryMapper;

    final RowMapper<TurnRecord> turnMapper;

    // 【補足】セッション単位で扱う操作（Operation）の種類。SQL の IN 句にそのまま埋め込む文字列。
    static final String SESSION_OPERATION_KINDS =
            "('CLOSE', 'ARCHIVE', 'DELETE', 'ACTION_RESPONSE', 'CWD_CHANGE', 'TASK_CANCEL', 'CONTEXT_COMPRESSION')";

    static String sessionOperationTarget(String sessionId) {
        return sessionId;
    }

    // 【補足】操作の一意キー（冪等性の判定に使う参照文字列）を ManagedIdentityRefs で組み立てる。
    static String sessionOperationKey(String tenantId, String sessionId, OperationKind kind, String operationId) {
        return ManagedIdentityRefs.operationRef(
                kind.name(), tenantId, "SESSION", sessionId, sessionId, operationId);
    }

    // 【補足】DB サーバーの現在時刻をミリ秒で取得する（秒 × 1000 + マイクロ秒 / 1000）。
    // アプリサーバー間の時計のずれに影響されないよう、ライフサイクルの時刻は DB の時計を基準にしている【推測】。
    // Math.addExact / multiplyExact は桁あふれ時に例外を投げる安全な演算。
    long lifecycleDatabaseTime() {
        return jdbc.queryForObject(
                "SELECT UNIX_TIMESTAMP(), EXTRACT(MICROSECOND FROM CURRENT_TIMESTAMP(6))",
                (row, index) ->
                        Math.addExact(
                                Math.multiplyExact(row.getLong(1), 1000), row.getLong(2) / 1000));
    }

    // 【補足】公開（PUBLIC）セッションを 1 件探す。見つからなければ空の Optional（Java の Optional と同じ）。
    Optional<SessionRecord> findSession(String tenantId,
            String sessionId) {
        List<SessionRecord> rows =
                jdbc.query(
                        SESSION_WITH_STREAM + " WHERE ma_session.session_kind = 'PUBLIC' AND"
                                + " ma_session.tenant_id = ? AND ma_session.session_id = ?",
                        sessionMapper,
                        tenantId,
                        sessionId);
        return rows.stream().findFirst();
    }

    Optional<TurnRecord> findTurn(String tenantId, String sessionId,
            String turnId) {
        List<TurnRecord> rows = jdbc.query(
                "SELECT " + ManagedSchemaProjection.TURN.columns() + " FROM ma_turn WHERE tenant_id = ? AND"
                        + " session_id = ? AND turn_id = ?",
                turnMapper, tenantId, sessionId, turnId);
        return rows.stream().findFirst();
    }

    Map<String, List<String>> readPermissionRules(String json) {
        return json == null ? null : harnessRules.nonEmptyPermissionRules(harnessRules.permissionRules(readMap(json)));
    }

    SessionRecord requireSession(String tenantId, String sessionId) {
        return findSession(tenantId, sessionId).orElseThrow(() ->
                new ManagedAgentException(404, "session_not_found",
                        "The Session was not found."));
    }

    // 【補足】SELECT ... FOR UPDATE でセッション行に排他ロックをかけて取得する（トランザクション内で使う前提）。
    // 同じセッションへの同時更新（ターン投入とクローズの競合など）を直列化するのが目的。
    // ストリーム行も FOR UPDATE で別に読み直している理由は下の英語コメントのとおり（H2 の挙動対策）。
    SessionRecord requireSessionForUpdate(String tenantId, String sessionId) {
        try {
            return jdbc.queryForObject(
                    "SELECT " + ManagedSchemaProjection.SESSION.columns("ma_session")
                            + " FROM ma_session WHERE ma_session.session_kind = 'PUBLIC' AND ma_session.tenant_id ="
                            + " ? AND ma_session.session_id = ? FOR UPDATE",
                    (rows, rowNumber) -> {
                        // H2 can retain pre-wait outer-join values after locking the Session.
                        // Read its stream only after acquiring that lock.
                        // H2 は Session ロック取得後も、ロック待ち前の外部結合の値を保持し得る。
                        // ストリームはそのロックを取得してから読み取る。
                        List<StreamCounters> streams = jdbc.query(
                                "SELECT last_sequence, replay_floor_sequence, gmt_modified FROM ma_event_stream"
                                        + " WHERE tenant_id = ? AND session_id = ? AND stream_kind ="
                                        + " 'SESSION' AND stream_id = '' FOR UPDATE",
                                (stream, index) -> new StreamCounters(stream.getLong("last_sequence"),
                                        stream.getLong("replay_floor_sequence"),
                                        nullableLong(stream, "gmt_modified")),
                                tenantId, sessionId);
                        if (streams.isEmpty()) {
                            throw new IllegalStateException("Session stream is unavailable.");
                        }
                        return readSession(rows, streams.getFirst());
                    },
                    tenantId,
                    sessionId);
        } catch (EmptyResultDataAccessException error) {
            throw new ManagedAgentException(404,
                    "session_not_found", "The Session was not found.");
        }
    }

    record LockedSessionTurn(SessionRecord session, TurnRecord turn) {
    }

    // 【補足】セッション → ターンの順にロックを取る。ロック順序を固定することでデッドロックを避ける【推測】。
    LockedSessionTurn requireSessionTurnForUpdate(String tenantId, String sessionId, String turnId) {
        return new LockedSessionTurn(requireSessionForUpdate(tenantId, sessionId),
                requireTurnForUpdate(tenantId, sessionId, turnId));
    }

    TurnRecord requireTurn(String tenantId, String sessionId,
            String turnId) {
        return findTurn(tenantId, sessionId, turnId).orElseThrow(() ->
                new ManagedAgentException(404, "turn_not_found",
                        "The Turn was not found."));
    }

    TurnRecord requireTurnForUpdate(String tenantId,
            String sessionId, String turnId) {
        try {
            return jdbc.queryForObject("SELECT " + ManagedSchemaProjection.TURN.columns() + " FROM ma_turn"
                            + " WHERE tenant_id = ? AND session_id = ? AND"
                            + " turn_id = ? FOR UPDATE",
                    turnMapper, tenantId, sessionId, turnId);
        } catch (EmptyResultDataAccessException error) {
            throw new ManagedAgentException(404, "turn_not_found",
                    "The Turn was not found.");
        }
    }

    String writeJson(Object value) {
        try {
            return objectMapper.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Value is not valid JSON",
                    error);
        }
    }

    List<Map<String, Object>> readInput(String value) {
        try {
            return objectMapper.readValue(value, INPUT_TYPE);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Stored input is invalid", error);
        }
    }

    Map<String, Object> readMap(String value) {
        try {
            return objectMapper.readValue(value, MAP_TYPE);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Stored event is invalid", error);
        }
    }

    // 【補足】セッション行からワークスペースとの結び付き（ContextBinding）を復元する。workspace_id が NULL なら
    // ワークスペースに属さないセッションなので null。保存済みの context_config_ref が、設定参照とポリシー参照から
    // 再計算した値と一致しない場合は、DB の内容が想定外に変わったとみなして例外にする（整合性チェック）。
    static ContextBinding readBinding(ResultSet result)
            throws SQLException {
        String workspaceId = result.getString("workspace_id");
        if (workspaceId == null) {
            return null;
        }
        String configRef = result.getString("workspace_config_ref");
        String policyRef = result.getString("workspace_policy_ref");
        String contextConfigRef = result.getString("context_config_ref");
        if (!JdbcManagedWorkspaceRegistry.descriptorRef(configRef, policyRef)
                .equals(contextConfigRef)) {
            throw new IllegalStateException(
                    "Persisted Workspace configuration descriptor changed for session "
                            + result.getString("session_id") + " of tenant "
                            + result.getString("tenant_id"));
        }
        return new ContextBinding(result.getString("tenant_id"), workspaceId,
                result.getLong("workspace_generation"),
                result.getString("workspace_storage_id"),
                result.getString("cwd_relative"), contextConfigRef,
                result.getLong("context_revision"));
    }

    // 【補足】JDBC の getLong() は NULL を 0 として返すため、wasNull() で本当に NULL だったかを確かめて null を返す。
    static Long nullableLong(ResultSet result, String name)
            throws SQLException {
        long value = result.getLong(name);
        return result.wasNull() ? null : value;
    }

    // The cwd columns arrive with V46; an operation read against an
    // additive-upgrade schema that predates them must treat the columns as
    // absent instead of erroring the whole query.
    // cwd の列は V46 で導入される。追加型アップグレードの途中でこれらの列がまだないスキーマから操作を
    // 読むときは、クエリ全体をエラーにせず、列が存在しないものとして扱う。
    static String additiveString(ResultSet result,
            String name) throws SQLException {
        return hasColumn(result, name) ? result.getString(name) : null;
    }

    static Long additiveLong(ResultSet result, String name)
            throws SQLException {
        return hasColumn(result, name) ? nullableLong(result, name) : null;
    }

    static int additiveInt(ResultSet result, String name)
            throws SQLException {
        return hasColumn(result, name) ? result.getInt(name) : 0;
    }

    static boolean hasColumn(ResultSet result, String name)
            throws SQLException {
        var meta = result.getMetaData();
        for (int column = 1; column <= meta.getColumnCount(); column++) {
            if (name.equalsIgnoreCase(meta.getColumnLabel(column))) {
                return true;
            }
        }
        return false;
    }

    // 【補足】外部公開用の ID を生成する（例: "sess_" + ハイフン無しの UUID）。
    static String publicId(String prefix) {
        return prefix + "_" + UUID.randomUUID().toString()
                .replace("-", "");
    }

    record StreamCounters(long lastSequence, long floorSequence, Long lastActivity) {}

    // 【補足】SQL の IN 句用に "?, ?, ?" のようなプレースホルダー列を count 個分作る。
    static String placeholders(int count) {
        return String.join(", ", Collections.nCopies(count, "?"));
    }
}
