package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHookRecords;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskPage;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskTarget;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;

// 【補足】このファイルの役割: JdbcManagedExtensionRecordStore（Session の拡張レコード = タスク・子エージェント・
// フック登録・MCP 設定などのドメインレコードの保存庫）が使う読み取り系 SQL をまとめた static ヘルパー。
// 対象テーブルは主に ma_session_record（record_kind = 'DOMAIN' の行）で、レコード本文は別テーブルの
// リソース（record_resource_id）に JSON として保存されている。本文を読むときは store.readResource() で
// 取得し、ドメインごとの検証（RECORD_BODIES の require）を通してから返す。
final class ManagedExtensionQueries {
    private ManagedExtensionQueries() { }

    // 【補足】指定ドメインの全レコード本文を作成順に返す。未知のドメイン名は拒否する。
    static List<JsonNode> records(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore store, String tenant, String session, String domain) {
        var body = ManagedExtensionProjection.RECORD_BODIES.get(domain);
        JdbcManagedExtensionRecordStore.require(body != null, "Unknown extension record domain.");
        List<String> ids = jdbc.query("SELECT record_resource_id FROM"
                        + " ma_session_record WHERE record_kind = 'DOMAIN' AND"
                        + " tenant_id = ?"
                        + " AND session_id = ? AND domain = ? ORDER BY gmt_create, record_id",
                (result, row) -> result.getString("record_resource_id"),
                tenant, session, domain);
        return ids.stream().map(id -> {
            JsonNode record = JdbcManagedExtensionRecordStore.readBody(store.readResource(tenant, session, id));
            body.require().accept(record);
            return record;
        }).toList();
    }

    // 【補足】確定済み（settled）のフック登録レコードのうち最新の 1 件を返す。
    // 行の settled_at だけでなく、本文の run.state が "settled" であることも確認する。
    static Optional<JsonNode> latestHook(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore store, String tenant, String session) {
        return jdbc.query("SELECT record_resource_id FROM ma_session_record WHERE record_kind ="
                        + " 'DOMAIN' AND tenant_id = ? AND session_id"
                        + " = ? AND domain = 'hook_registration' AND settled_at IS NOT NULL ORDER BY first_sequence DESC",
                (result, row) -> result.getString("record_resource_id"),
                tenant, session)
                .stream().map(id -> {
                    JsonNode record = JdbcManagedExtensionRecordStore.readBody(store.readResource(tenant, session, id));
                    ManagedHookRecords.requireRegistration(record);
                    return record;
                }).filter(record -> "settled".equals(record.path("run").path("state").textValue())).findFirst();
    }

    // 【補足】Session ジャーナルの現在リビジョン（無ければ null）。
    static String readRevision(JdbcTemplate jdbc, String tenant, String session) {
        return jdbc.query("SELECT journal_revision FROM ma_session_head WHERE tenant_id = ? AND"
                        + " harness_session_id = ? AND head_kind = 'MANAGED_SESSION'",
                (row, index) -> row.getString("journal_revision"), tenant, session).stream().findFirst().orElse(null);
    }

    // 【補足】configRef: ホスト型 MCP 設定レコードのリソース参照（resourceId/kind/schemaVersion/byteLength/digest）。
    // mcpRefs: 未配信（delivery_state IS NULL）の MCP 設定レコード参照を新しい順に最大 limit 件（診断用、上限 257）。
    static Optional<JsonNode> configRef(JdbcTemplate jdbc, String tenant, String session) {
        return refs(jdbc, tenant, session, " AND r.domain = ? AND r.record_id = ?",
                List.of(ManagedMcpSettings.DOMAIN, ManagedMcpSettings.RECORD_ID))
                .stream().findFirst();
    }

    static List<JsonNode> mcpRefs(JdbcTemplate jdbc, String tenant, String session, int limit) {
        if (limit < 1 || limit > 257) {
            throw new IllegalArgumentException("MCP diagnostic limit is invalid");
        }
        return refs(jdbc, tenant, session,
                " AND r.domain = 'mcp_configuration' AND r.delivery_state IS NULL"
                        + " ORDER BY r.gmt_create DESC, r.record_id DESC LIMIT ?", List.of(limit));
    }

    // 【補足】suffix に追加の WHERE/ORDER/LIMIT 句、extra にそのバインド値を受け取る共通クエリ。
    // suffix は呼び出し元の固定文字列だけで、外部入力は必ず ? プレースホルダー経由にしている（SQL インジェクション対策）。
    // リソース行が無い場合（LEFT JOIN で NULL）でも参照は返るため、整合性検証は呼び出し側で行う。
    private static List<JsonNode> refs(JdbcTemplate jdbc, String tenant, String session, String suffix, List<?> extra) {
        List<Object> arguments = new ArrayList<>();
        arguments.add(tenant);
        arguments.add(session);
        arguments.addAll(extra);
        return jdbc.query("SELECT r.record_resource_id, u.kind, u.schema_version, u.byte_length, u.sha256"
                        + " FROM ma_session_record r LEFT JOIN ma_resource u ON"
                        + " u.resource_id = r.record_resource_id AND u.tenant_id = r.tenant_id AND u.session_id = r.session_id"
                        + " AND u.workspace_id = r.workspace_id WHERE r.record_kind = 'DOMAIN'"
                        + " AND r.tenant_id = ? AND r.session_id = ?" + suffix,
                (row, index) -> (JsonNode) JsonNodeFactory.instance.objectNode().put("resourceId", row.getString("record_resource_id"))
                        .put("kind", row.getString("kind")).put("schemaVersion", row.getInt("schema_version"))
                        .put("byteLength", row.getLong("byte_length")).put("digest", row.getString("sha256")), arguments.toArray());
    }

    // 【補足】タスク一覧をカーソル方式でページングして返す（新しい順）。
    // 並び順は「作成時刻 gmt_create の降順 → 同時刻なら公開 taskId（レコードハッシュ）の降順」。
    // ところが DB 側では taskId で並べられない（ハッシュは列に無い）ため、次の手順で正しいページを作る:
    //   1. カーソル（beforeCreatedAt + beforeRecordKey）があれば、同時刻グループを全件読み、taskId がカーソルより
    //      小さいものだけ残す。
    //   2. カーソル時刻より古い行を limit + 1 件読む（+1 は「次ページがあるか」の判定用）。
    //   3. ページ末尾が同時刻グループの途中で切れていたら、その時刻のグループを全件読み直して差し替える。
    //   4. メモリ上で（時刻, taskId）の降順に並べ、先頭 limit 件を返す。
    // childrenOnly = true なら子エージェント（task_kind = 'child_agent'）だけに絞る。
    static TaskPage tasks(JdbcTemplate jdbc, String tenant, String session, Long beforeCreatedAt,
            String beforeRecordKey, int limit, boolean childrenOnly, RowMapper<TaskRow> mapper) {
        String select = "SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns() + " FROM"
                + " ma_session_record WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND "
                + (childrenOnly ? "task_kind = 'child_agent'" : "task_kind IS NOT NULL");
        RowMapper<TimedTask> timed = (result, row) ->
                new TimedTask(mapper.mapRow(result, row), result.getLong("gmt_create"));
        List<TimedTask> rows = new ArrayList<>();
        if (beforeCreatedAt != null && beforeRecordKey != null) {
            // The public tie-break is the record hash inside taskId, not a stored
            // column: read the cursor timestamp's whole tie group and filter it here.
            // 同一時刻の項目の公開上の順序を決めるのは、保存されている列ではなく taskId
            // 内のレコードハッシュである。カーソルと同じタイムスタンプを持つグループ全体を読んでから、
            // ここで絞り込む。
            String beforeTaskId = ManagedExtensionProjection.taskId(beforeRecordKey);
            jdbc.query(select + " AND gmt_create = ?", timed, tenant, session, beforeCreatedAt)
                    .stream().filter(row -> row.row().taskId().compareTo(beforeTaskId) < 0)
                    .forEach(rows::add);
        }
        List<Object> arguments = new ArrayList<>(List.of(tenant, session));
        String younger = "";
        if (beforeCreatedAt != null) {
            younger = " AND gmt_create < ?";
            arguments.add(beforeCreatedAt);
        }
        arguments.add(limit + 1);
        List<TimedTask> window = jdbc.query(select + younger
                + " ORDER BY gmt_create DESC, record_id DESC LIMIT ?", timed, arguments.toArray());
        // A page boundary inside a timestamp tie must see the whole group, or the
        // hash order could drop or duplicate rows across pages.
        // 同じタイムスタンプの途中にページ境界があれば、グループ全体を確認する必要がある。
        // そうしないとハッシュ順に並べた際、ページをまたいで行が欠落または重複し得る。
        if (window.size() > limit && window.get(limit - 1).createdAt() == window.get(limit).createdAt()) {
            long boundary = window.get(limit).createdAt();
            List<TimedTask> merged = window.stream().filter(row -> row.createdAt() > boundary)
                    .collect(Collectors.toCollection(ArrayList::new));
            merged.addAll(jdbc.query(select + " AND gmt_create = ?", timed, tenant, session, boundary));
            window = merged;
        }
        rows.addAll(window);
        rows.sort(Comparator.comparingLong(TimedTask::createdAt).reversed()
                .thenComparing(row -> row.row().taskId(), Comparator.reverseOrder()));
        boolean hasMore = rows.size() > limit;
        return new TaskPage(rows.stream().limit(limit).map(TimedTask::row).toList(), hasMore);
    }

    // 【補足】TaskRow に並べ替え用の作成時刻を添えるだけの内部用レコード（Java 16+ の record）。
    private record TimedTask(TaskRow row, long createdAt) { }

    // 【補足】task: 公開レコードキーから 1 件の TaskRow を引く。target: 同様に引き、本文 JSON まで読んだ
    // TaskTarget（操作対象としての詳細）を返す。どちらもキーが見つからなければ Optional.empty()。
    static Optional<TaskRow> task(JdbcTemplate jdbc, String tenant, String session, String recordKey, RowMapper<TaskRow> mapper) {
        String[] identity = recordIdentity(jdbc, tenant, session, recordKey);
        if (identity == null) {
            return Optional.empty();
        }
        return jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns()
                        + " FROM ma_session_record WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?"
                        + " AND task_kind IS NOT NULL",
                mapper, tenant, session, identity[0], identity[1])
                .stream().findFirst();
    }

    static Optional<TaskTarget> target(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore store,
            String tenant, String session, String recordKey, RowMapper<TaskRow> mapper) {
        String[] identity = recordIdentity(jdbc, tenant, session, recordKey);
        if (identity == null) {
            return Optional.empty();
        }
        return targetByRecord(jdbc, store, tenant, session, identity[0], identity[1], mapper);
    }

    // Queries the raw (domain, record_id) business key directly, so a caller
    // that already holds the row does not pay a Session-wide scan to re-resolve
    // the public task id hash.
    // (domain, record_id) の生の業務キーを直接検索する。すでに行を保持している呼び出し元が、
    // 公開タスク ID のハッシュを再解決するために Session 全体を走査せずに済む。
    static Optional<TaskTarget> targetByRecord(JdbcTemplate jdbc, JdbcManagedExtensionRecordStore store,
            String tenant, String session, String domain, String recordId, RowMapper<TaskRow> mapper) {
        return jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns()
                        + " FROM ma_session_record WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = ? AND record_id = ?"
                        + " AND task_kind IS NOT NULL",
                (result, row) -> {
                    mapper.mapRow(result, row);
                    return new String[] {result.getString("domain"), result.getString("record_id"),
                            result.getString("task_kind"), result.getString("task_state"),
                            Long.toString(result.getLong("revision")), result.getString("record_resource_id")};
                }, tenant, session, domain, recordId)
                .stream().findFirst().map(row -> {
                    JsonNode body = JdbcManagedExtensionRecordStore.readBody(store.readResource(tenant, session, row[5]));
                    ManagedExtensionProjection.RECORD_BODIES.get(row[0]).require().accept(body);
                    return new TaskTarget(row[0], row[1], row[2], row[3], Long.parseLong(row[4]), body);
                });
    }

    // A public task id carries the record hash, but rows are keyed by the raw
    // (domain, record_id) tuple, so the hash is matched over the Session's tasks.
    // Package-private so a locking admission can resolve the tuple with a
    // non-locking read before taking FOR UPDATE on the single resolved row.
    // 公開タスク ID はレコードハッシュを含むが、行のキーは生の (domain, record_id) の組なので、
    // Session 内のタスクからハッシュが一致するものを探す。受け入れ処理がロックなしで組を特定し、その
    // 1 行だけに FOR UPDATE をかけられるよう、パッケージ内から利用可能にしている。
    static String[] recordIdentity(JdbcTemplate jdbc, String tenant, String session, String recordKey) {
        if (recordKey == null) {
            return null;
        }
        return jdbc.query("SELECT domain, record_id FROM ma_session_record WHERE record_kind = 'DOMAIN'"
                        + " AND tenant_id = ? AND session_id = ? AND task_kind IS NOT NULL",
                (row, index) -> new String[] {row.getString("domain"), row.getString("record_id")}, tenant, session)
                .stream()
                .filter(identity -> recordKey.equals(
                        ManagedExtensionProjection.recordKey(session, identity[0], identity[1])))
                .findFirst().orElse(null);
    }

    // Resolves many record keys in one Session-wide task scan instead of one
    // scan per key, so a page of activity items costs O(tasks) rather than
    // O(page x tasks). Keys absent from the Session are simply not returned.
    // 一つのキーごとに走査せず、Session 内のタスクを一度走査して複数のレコードキーを解決する。
    // こうしてアクティビティ 1 ページ分の計算量は O(page x tasks) から O(tasks) になる。Session
    // にないキーは結果に含めない。
    static Map<String, TaskRow> tasksByRecordKeys(JdbcTemplate jdbc, String tenant, String session,
            Set<String> recordKeys, RowMapper<TaskRow> mapper) {
        if (recordKeys.isEmpty()) {
            return Map.of();
        }
        Map<String, TaskRow> found = new HashMap<>();
        // 【補足】RowMapper を「行ごとのコールバック」として使い、一致した行だけ found に詰める。
        // 戻り値（null のリスト）は使わない。
        jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_RECORD.columns()
                        + " FROM ma_session_record WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ?"
                        + " AND task_kind IS NOT NULL",
                (result, row) -> {
                    String key = ManagedExtensionProjection.recordKey(session,
                            result.getString("domain"), result.getString("record_id"));
                    if (recordKeys.contains(key)) {
                        found.put(key, mapper.mapRow(result, row));
                    }
                    return null;
                }, tenant, session);
        return found;
    }
}
