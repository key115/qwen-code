package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;

import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertAll;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: 正本 DDL（ManagedSchema.ddl()）の「時刻列の約束事（契約）」を静的に検査する。
// Managed スキーマでは、時刻をすべて BIGINT UNSIGNED のエポックミリ秒で保存し、DATETIME/TIMESTAMP 型は使わない。
// 理由: DATETIME はタイムゾーン解釈が DB 設定やドライバーで変わり、TIMESTAMP は 2038 年問題がある。
// 新しい時刻列を追加したときにこのテストで一覧の更新漏れや型の誤りを検出できる。
class ManagedSchemaTimeContractTest {
    // 【補足】"テーブル名=時刻列1,時刻列2,..." 形式の、時刻を保存する全列の一覧（合計 96 列）。
    // 列を追加・削除したら、この一覧と下の件数 96 の両方を更新する必要がある。
    private static final List<String> TIMESTAMPS = List.of(
            "ma_session=gmt_create,gmt_modified,deleted_at,retired_at,"
                    + "harness_claim_requested_at,harness_claim_reserved_until",
            "ma_turn=dispatch_lease_until,gmt_create,gmt_modified,completed_at,retry_after",
            "ma_session_head=writer_lease_until,gmt_create,gmt_modified,"
                    + "activation_expires_at,claim_lease_until,wake_retry_at",
            "ma_session_journal_tx=gmt_create",
            "ma_event_stream=gmt_modified",
            "ma_public_event=gmt_create",
            "ma_message=gmt_create,gmt_modified",
            "ma_session_record=gmt_create,started_at,settled_at",
            "ma_agent_definition=gmt_create",
            "ma_resource=gmt_create,last_verified_at,retention_until",
            "ma_resource_ref=gmt_create",
            "ma_output_capture=expires_at,collected_at,gmt_create,gmt_modified",
            "ma_request_receipt=gmt_create,gmt_modified",
            "ma_side_query=read_deadline_at,deadline_at,gmt_create,gmt_modified",
            "ma_operation=claim_until,available_at,deadline,recovery_deadline,"
                    + "verification_next_at,gmt_create,gmt_modified,completed_at",
            "ma_operation_work=gmt_create,gmt_modified",
            "ma_workspace=gmt_create,gmt_modified",
            "ma_storage=gmt_create,gmt_modified",
            "ma_runtime_binding=operation_lease_until,last_health_at,last_reconciled_at,last_active_at",
            "ma_runtime_session=last_active_at",
            "ma_tool_execution=dispatch_lease_until,settled_at,abandoned_at",
            "ma_read_lease=expires_at",
            "ma_channel_instance=gmt_create,gmt_modified",
            "ma_channel_binding=gmt_create",
            "ma_pr_watch_binding=gmt_create",
            "ma_delivery=claimed_at,claim_until,available_at,gmt_create,gmt_modified",
            "ma_channel_segment=gmt_create,gmt_modified",
            "ma_schedule=armed_at,watermark_slot,lease_until,gate_last_at,gmt_create,gmt_modified",
            "ma_schedule_occurrence=slot,next_retry_at,gmt_create,gmt_modified",
            "ma_client_files_binding=expires_at,gmt_create,gmt_modified",
            "ma_client_files_request=expires_at,gmt_create,gmt_modified",
            "ma_terminal_ticket=expires_at,gmt_create",
            "ma_harness_request=deadline,delivered_at,gmt_create,gmt_modified");

    // 【補足】作成・更新時刻の列名は gmt_create / gmt_modified に統一し、旧名 created_at / updated_at を DDL に残さないことを確認する。
    @Test
    void canonicalSchemaUsesCreationAndModificationNamesWithoutLegacyAliases() {
        assertFalse(Pattern.compile("\\b(?:created_at|updated_at)\\b")
                .matcher(ManagedSchema.ddl()).find());
    }

    // 【補足】TIMESTAMPS の各列が DDL に存在し、宣言が "BIGINT UNSIGNED" で始まることを確認する。
    // assertAll() は全チェックを実行してから失敗をまとめて報告する（最初の失敗で止まらない）ので、違反列を一度に把握できる。
    // 件数 96 の確認は、一覧から列を誤って消してもテストが通ってしまうことを防ぐため。
    @Test
    void allPersistedTimestampsDeclareUnsignedIntegerMilliseconds() {
        Map<String, String> declarations = declarations();
        List<Executable> checks = new ArrayList<>();
        int count = 0;
        for (String table : TIMESTAMPS) {
            String[] parts = table.split("=", 2);
            for (String column : parts[1].split(",")) {
                count++;
                String key = parts[0] + "." + column;
                checks.add(() -> {
                    String declaration = declarations.get(key);
                    assertNotNull(declaration, "Missing timestamp column: " + key);
                    assertTrue(declaration.matches("BIGINT UNSIGNED(?:[ ,].*)?"),
                            () -> key + " must store unsigned epoch milliseconds: " + declaration);
                });
            }
        }
        assertEquals(96, count);
        assertAll(checks);
    }

    // 【補足】一覧に載っていない列も含め、DDL 全体に DATETIME / TIMESTAMP 型の列定義（4 スペースインデントの列行）が無いことを確認する。
    @Test
    void canonicalSchemaHasNoPersistedDatetimeOrTimestampColumns() {
        assertFalse(Pattern.compile("(?m)^    [a-z_]+ (?:DATETIME|TIMESTAMP)\\b")
                .matcher(ManagedSchema.ddl()).find());
    }

    // 【補足】実際に H2 上へスキーマを作り、ma_session_head.writer_lease_until に NULL・0・2040 年（2038 年問題より後）の
    // エポックミリ秒を書き込み、ManagedSchemaRows.read() で同じ long 値（NULL は null）として読み戻せることを確認する。
    // 列の JDBC 型が BIGINT であること、gmt_create / gmt_modified が変化しないことも確認する。
    // ManagedSchemaKeys.identity() は文字列の ID を DB 保存用のバイト列に変換するヘルパー。
    @Test
    void writerLeaseRoundTripsNullZeroAndPost2038EpochMilliseconds() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:time-contract-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        long epochMillis = 2_208_988_800_123L;
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var columns = statement.executeQuery(
                    "SELECT writer_lease_until FROM ma_session_head LIMIT 0")) {
                assertEquals(Types.BIGINT, columns.getMetaData().getColumnType(1));
            }
            try (var insert = connection.prepareStatement(
                    "INSERT INTO ma_session_head (tenant_id,session_id,"
                            + "harness_session_id,head_kind,gmt_create,gmt_modified)"
                            + " VALUES (?,?,?,'HARNESS',?,?)")) {
                insert.setBytes(1, ManagedSchemaKeys.identity("tenant"));
                insert.setBytes(2, ManagedSchemaKeys.identity("harness"));
                insert.setBytes(3, ManagedSchemaKeys.identity("harness"));
                insert.setLong(4, epochMillis);
                insert.setLong(5, epochMillis);
                assertEquals(1, insert.executeUpdate());
            }
            for (Long expected : Arrays.asList(null, 0L, epochMillis)) {
                try (var update = connection.prepareStatement(
                        "UPDATE ma_session_head SET writer_lease_until = ?")) {
                    if (expected == null) {
                        update.setNull(1, Types.BIGINT);
                    } else {
                        update.setLong(1, expected);
                    }
                    assertEquals(1, update.executeUpdate());
                }
                try (var result = statement.executeQuery(
                        "SELECT writer_lease_until,gmt_create,gmt_modified FROM ma_session_head")) {
                    assertTrue(result.next());
                    var row = ManagedSchemaRows.read(result);
                    assertEquals(expected, row.get("writer_lease_until"));
                    assertEquals(epochMillis, row.get("gmt_create"));
                    assertEquals(epochMillis, row.get("gmt_modified"));
                }
            }
        }
    }

    // 【補足】正本 DDL を正規表現で簡易解析し、"テーブル名.列名" → 列宣言（型以降の文字列）の Map を作る。
    // CREATE TABLE ma_xxx ( ... ) ENGINE=InnoDB の中で、行頭 4 スペースの行を列定義とみなす。
    private static Map<String, String> declarations() {
        Map<String, String> declarations = new LinkedHashMap<>();
        var tables = Pattern.compile("CREATE TABLE (ma_[a-z_]+) \\((.*?)\\) ENGINE=InnoDB",
                Pattern.DOTALL).matcher(ManagedSchema.ddl());
        while (tables.find()) {
            var columns = Pattern.compile("(?m)^    ([a-z0-9_]+) ([^\\n]+)")
                    .matcher(tables.group(2));
            while (columns.find()) {
                declarations.put(tables.group(1) + "." + columns.group(1), columns.group(2));
            }
        }
        return declarations;
    }
}
