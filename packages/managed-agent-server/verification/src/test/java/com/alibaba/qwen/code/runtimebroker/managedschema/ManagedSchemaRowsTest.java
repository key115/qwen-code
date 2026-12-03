package com.alibaba.qwen.code.runtimebroker.managedschema;

import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Timestamp;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ManagedSchemaRows（JDBC の ResultSet の 1 行を Map<列名, 値> に変換する共通処理）の検証。
// ManagedSchemaRows は JDBC ドライバー（MySQL Connector/J・MariaDB・H2 など）ごとの型の違いを吸収し、
// - 宣言済みの識別子列（tenant_id, actor_id 等）は UTF-8 文字列にデコード
// - is_ で始まる宣言済みの真偽値列は Boolean に
// - それ以外（BLOB 等）はバイト列のまま保持
// といった、ドライバーに依存しない値を返す。テストではドライバー差を再現するため、Proxy で ResultSet を包んで
// getObject() の戻り値の型を変えたり、getTimestamp() を禁止したりしている。
class ManagedSchemaRowsTest {
    // 【補足】DATETIME 列は「壁時計の時刻（タイムゾーンなしの日時）」としてそのまま読むことを確認する。
    // ResultSet.getTimestamp() は接続のタイムゾーン設定で値がずれることがあるため、プロキシで呼ぶと例外になるようにし、
    // それでも正しい Timestamp が得られる（＝getTimestamp に頼っていない）こと、NULL は null のままであることを検証する。
    @Test
    void keepsDatetimeWallClockValuesIndependentOfDriverTimestampZone() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:datetime-wall-clock;MODE=MySQL");
        try (var connection = source.getConnection(); var statement = connection.createStatement();
                var result = statement.executeQuery("SELECT TIMESTAMP '2026-10-14 01:02:03.123456'"
                        + " AS observed_at, CAST(NULL AS TIMESTAMP) AS missing_at")) {
            result.next();
            var metadata = result.getMetaData();
            var datetime = (ResultSetMetaData) Proxy.newProxyInstance(getClass().getClassLoader(),
                    new Class<?>[] {ResultSetMetaData.class}, (proxy, method, args) ->
                            method.getName().equals("getColumnTypeName") ? "DATETIME" : method.invoke(metadata, args));
            var driver = (ResultSet) Proxy.newProxyInstance(getClass().getClassLoader(),
                    new Class<?>[] {ResultSet.class}, (proxy, method, args) -> {
                        if (method.getName().equals("getMetaData")) {
                            return datetime;
                        }
                        if (method.getName().equals("getTimestamp")) {
                            throw new SQLException("Driver timestamp depends on its connection time zone");
                        }
                        try {
                            return method.invoke(result, args);
                        } catch (InvocationTargetException exception) {
                            throw exception.getCause();
                        }
                    });
            var row = ManagedSchemaRows.read(driver);
            assertEquals(Timestamp.valueOf("2026-10-14 01:02:03.123456"), row.get("observed_at"));
            assertNull(row.get("missing_at"));
        }
    }

    // 【補足】ドライバーごとに異なる getObject() の型に左右されないことを確認する。
    // differentObjectTypes() で、getObject() が Long の代わりに BigInteger、Boolean の代わりに byte(0/1) を返す
    // 「別のドライバー」を模擬する。ManagedSchemaRows.read() は列の JDBC 型（Types.BIGINT 等）を見て
    // getLong()/getBoolean() などの型付きメソッドで読むため、getObject() の違いは結果に影響しない。
    // - tenant_id / actor_id: VARBINARY の UTF-8 バイトを文字列に戻す（末尾スペースや漢字も保持）
    // - record_bytes: バイト列をそのまま保持（0x00 や 0xfe を壊さない）
    // - revision: 2^53+1 のような JavaScript の安全な整数範囲を超える値も long で正確に保持
    // - is_enabled / is_rewind_pending: TINYINT 型かつ宣言済み真偽値列なので Boolean.TRUE
    // - is_quarantined: 名前は真偽値列だが CASE 式の結果は INTEGER 型なので、変換されず整数 1 のまま
    // - NULL はどの型でも null、gmt_create（BIGINT UNSIGNED）はエポックミリ秒の long
    @Test
    void mapsDriverIndependentScalarsDecodingActorIdentityAndPreservingPayloadBytes() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:row-types;MODE=MySQL");
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE TABLE fixture (tenant_id VARBINARY(64), actor_id VARBINARY(64),"
                    + " record_bytes BLOB, revision BIGINT, is_enabled TINYINT, is_workspace_bound BOOLEAN,"
                    + " committed_sequence BIGINT, gmt_create BIGINT UNSIGNED,"
                    + " is_rewind_pending TINYINT)");
            byte[] actor = "actor-用户".getBytes(StandardCharsets.UTF_8);
            byte[] payload = {0, (byte) 0xfe, 10};
            long timestamp = java.time.Instant.parse("2026-10-14T01:02:03.123Z").toEpochMilli();
            try (var insert = connection.prepareStatement("INSERT INTO fixture VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")) {
                insert.setBytes(1, "tenant-用户 ".getBytes(StandardCharsets.UTF_8));
                insert.setBytes(2, actor);
                insert.setBytes(3, payload);
                insert.setLong(4, 9_007_199_254_740_993L);
                insert.setInt(5, 1);
                insert.setObject(6, null);
                insert.setObject(7, null);
                insert.setLong(8, timestamp);
                insert.setInt(9, 1);
                insert.executeUpdate();
            }
            try (var result = statement.executeQuery("SELECT tenant_id, actor_id, record_bytes,"
                    + " revision, is_enabled, is_workspace_bound, committed_sequence, gmt_create, is_rewind_pending,"
                    + " CASE WHEN is_enabled = 1 THEN 1 ELSE 0 END AS is_quarantined FROM fixture")) {
                result.next();
                ResultSet driver = differentObjectTypes(result);
                var row = ManagedSchemaRows.read(driver);
                assertEquals("tenant-用户 ", row.get("tenant_id"));
                assertEquals("actor-用户", row.get("actor_id"));
                assertArrayEquals(payload, (byte[]) row.get("record_bytes"));
                assertEquals(9_007_199_254_740_993L, row.get("revision"));
                assertEquals(Boolean.TRUE, row.get("is_enabled"));
                assertEquals(Boolean.TRUE, row.get("is_rewind_pending"));
                assertEquals(1, row.get("is_quarantined"));
                assertNull(row.get("is_workspace_bound"));
                assertNull(row.get("committed_sequence"));
                assertEquals(timestamp, row.get("gmt_create"));
            }
        }
    }

    // 【補足】識別子列の値が UTF-8 として不正（0xff 単独）なら SQLException で拒否し、
    // 文字化けした ID を黙って使わないこと、NULL の識別子は null のまま返すことを確認する。
    @Test
    void rejectsInvalidIdentityBytesAndPreservesNullIdentities() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:invalid-row-identity;MODE=MySQL");
        try (var connection = source.getConnection(); var statement = connection.createStatement();
                var result = statement.executeQuery("SELECT X'ff' AS tenant_id, NULL AS session_id")) {
            result.next();
            assertThrows(SQLException.class, () -> ManagedSchemaRows.identity(result, "tenant_id"));
            assertNull(ManagedSchemaRows.identity(result, "session_id"));
        }
    }

    // 【補足】H2 の ResultSet を包み、getObject() が Long なら BigInteger、Boolean なら byte(1/0) を返すように変える。
    // H2 とは異なる型を返す JDBC ドライバー（例: UNSIGNED 列に BigInteger を返すもの）の振る舞いを再現するため。
    private static ResultSet differentObjectTypes(ResultSet result) {
        return (ResultSet) Proxy.newProxyInstance(ManagedSchemaRowsTest.class.getClassLoader(),
                new Class<?>[] {ResultSet.class}, (proxy, method, arguments) -> {
                    try {
                        Object value = method.invoke(result, arguments);
                        if (method.getName().equals("getObject") && value instanceof Long number) {
                            return BigInteger.valueOf(number);
                        }
                        if (method.getName().equals("getObject") && value instanceof Boolean flag) {
                            return flag ? (byte) 1 : (byte) 0;
                        }
                        return value;
                    } catch (InvocationTargetException exception) {
                        throw exception.getCause();
                    }
                });
    }
}
