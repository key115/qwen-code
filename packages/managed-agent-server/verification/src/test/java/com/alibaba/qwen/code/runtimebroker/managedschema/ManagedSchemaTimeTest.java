package com.alibaba.qwen.code.runtimebroker.managedschema;

import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.sql.SQLException;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ManagedSchemaTime（時刻列の読み取りと DB 側の現在時刻式）の検証。
// Managed スキーマでは時刻を DATETIME ではなく「エポックミリ秒の BIGINT」で保存する。
// タイムゾーン変換や秒⇔ミリ秒の取り違えが起きないことを確認する。
class ManagedSchemaTimeTest {
    // 【補足】ManagedSchemaTime.timestamp() が BIGINT 列を（列名でも列番号でも）ミリ秒としてそのまま Timestamp にすることを確認する。
    // NULL は null、0 は 1970-01-01、2040 年頃の値や Long.MAX_VALUE も変換なしで保持する。
    // 負の値（-1）は不正な時刻として SQLException。
    @Test
    void readsNullableEpochMillisecondsWithoutTimezoneOrSecondConversion() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:managed-time-" + UUID.randomUUID() + ";MODE=MySQL");
        try (var connection = source.getConnection(); var statement = connection.createStatement();
                var row = statement.executeQuery("SELECT CAST(NULL AS BIGINT) AS missing,"
                        + " CAST(0 AS BIGINT) AS epoch, CAST(2208988800123 AS BIGINT) AS future,"
                        + " CAST(-1 AS BIGINT) AS invalid, CAST(9223372036854775807 AS BIGINT) AS maximum")) {
            assertTrue(row.next());
            assertNull(ManagedSchemaTime.timestamp(row, "missing"));
            assertNull(ManagedSchemaTime.timestamp(row, 1));
            assertEquals(0, ManagedSchemaTime.timestamp(row, "epoch").getTime());
            assertEquals(2_208_988_800_123L, ManagedSchemaTime.timestamp(row, 3).getTime());
            assertEquals(Long.MAX_VALUE, ManagedSchemaTime.timestamp(row, "maximum").getTime());
            assertThrows(SQLException.class, () -> ManagedSchemaTime.timestamp(row, "invalid"));
            assertThrows(SQLException.class, () -> ManagedSchemaTime.timestamp(row, 4));
        }
    }

    // 【補足】SQL 内で「DB サーバーの現在時刻」を得るための式 ManagedSchemaTime.SQL_NOW が、
    // テスト前後の System.currentTimeMillis() の間に収まるエポックミリ秒を返し、小数部を持たない整数であることを確認する。
    // 【推測】DB 側の時計を使うのは、複数の Broker プロセス間でも時刻の基準を 1 つにそろえるため。
    @Test
    void databaseClockExpressionReturnsIntegerEpochMilliseconds() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:managed-time-clock-" + UUID.randomUUID() + ";MODE=MySQL");
        long before = System.currentTimeMillis();
        try (var connection = source.getConnection(); var statement = connection.createStatement();
                var row = statement.executeQuery("SELECT " + ManagedSchemaTime.SQL_NOW)) {
            assertTrue(row.next());
            long now = row.getLong(1);
            assertTrue(now >= before && now <= System.currentTimeMillis());
            assertEquals(0, java.math.BigDecimal.valueOf(now).compareTo(row.getBigDecimal(1)));
        }
    }
}
