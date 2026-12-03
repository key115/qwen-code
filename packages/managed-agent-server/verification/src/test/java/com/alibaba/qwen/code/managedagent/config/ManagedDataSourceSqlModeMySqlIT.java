package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.HashSet;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: 本物の MySQL を使う結合テスト（クラス名末尾の IT = Integration Test。
// Maven の failsafe プラグインで通常の単体テストとは別に実行される）。
// ManagedAgentPersistenceConfiguration.managedAgentDataSource() が作る Druid 接続プールが、
// 物理接続を張るたびに MySQL のセッション単位の sql_mode を厳格モード（STRICT_TRANS_TABLES）に設定し、
// サーバー全体（GLOBAL）の sql_mode は変えないことを確認する。
// 厳格モードでないと、範囲外の値を書き込んでもエラーにならず黙って切り詰められ、データが壊れる。
// IsolatedManagedSchemaMySqlTestDatabase はテスト専用の隔離された DB を用意するヘルパー
// （接続情報はシステムプロパティ mysql.user / mysql.password から取る）。
class ManagedDataSourceSqlModeMySqlIT {
    // 【補足】検証の流れ:
    // 1. URL のパラメーターで、あえて緩い sql_mode（NO_ENGINE_SUBSTITUTION のみ）と切り詰め許容を指定する。
    //    素の JDBC 接続ではその緩いモードのままで、requireApplicationCatalog()（厳格モードを要求する検査）が失敗する。
    // 2. 同じ URL で管理用プールを作ると、プールから得た接続は厳格モードになっている（GLOBAL は不変）。
    // 3. KILL CONNECTION で物理接続を強制切断し、プールが張り直した新しい接続も厳格モードであること
    //    （最初の接続だけでなく「毎回」設定されること）を確認する。
    // 4. 符号なし列に -1 を書く UPDATE がエラー 1264（範囲外）で拒否され、値が 7 のまま残る = 厳格モードが効いている。
    // 5. 接続上で sql_mode を空に戻すと、検査は再び失敗する（検査自体が正しく働くことの確認）。
    @Test
    void initializesEveryPhysicalConnectionWithoutChangingGlobalMode() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            String url = database.url() + (database.url().contains("?") ? "&" : "?")
                    + "jdbcCompliantTruncation=false&sessionVariables=sql_mode='NO_ENGINE_SUBSTITUTION'";
            String user = System.getProperty("mysql.user");
            String password = System.getProperty("mysql.password", "");
            String global;
            try (var raw = DriverManager.getConnection(url, user, password)) {
                global = mode(raw, "GLOBAL");
                assertEquals("NO_ENGINE_SUBSTITUTION", mode(raw, "SESSION"));
                assertThrows(SQLException.class, () -> ManagedSchema.requireApplicationCatalog(raw));
            }
            var environment = new MockEnvironment()
                    .withProperty("qwen.managed-agent.datasource.url", url)
                    .withProperty("qwen.managed-agent.datasource.username", user)
                    .withProperty("qwen.managed-agent.datasource.password", password)
                    .withProperty("qwen.managed-agent.datasource.max-active", "2");
            try (DruidDataSource source = new ManagedAgentPersistenceConfiguration().managedAgentDataSource(environment)) {
                source.setTestOnBorrow(true);
                source.setMaxWait(5_000);
                ManagedSchema.initialize(source);
                ManagedSchema.validate(source);
                Set<Long> retired = strictConnectionIds(source, global);
                try (var admin = database.source().getConnection(); var statement = admin.createStatement()) {
                    for (long id : retired) {
                        statement.execute("KILL CONNECTION " + id);
                    }
                }
                Set<Long> replacements = strictConnectionIds(source, global);
                assertTrue(retired.stream().noneMatch(replacements::contains));
                try (var connection = source.getConnection(); var statement = connection.createStatement()) {
                    statement.execute("INSERT INTO ma_read_lease"
                            + " (lease_id, tenant_id, session_id, retirement_generation, expires_at)"
                            + " VALUES ('session-mode-probe', REPEAT('a',36), REPEAT('b',64), 7, 1)");
                    var error = assertThrows(SQLException.class, () -> statement.execute(
                            "UPDATE ma_read_lease SET retirement_generation=-1 WHERE lease_id='session-mode-probe'"));
                    assertEquals(1264, error.getErrorCode());
                    try (var rows = statement.executeQuery("SELECT retirement_generation FROM ma_read_lease")) {
                        assertTrue(rows.next());
                        assertEquals(7, rows.getLong(1));
                    }
                    assertEquals(global, mode(connection, "GLOBAL"));
                    statement.execute("SET SESSION sql_mode=''");
                    assertThrows(SQLException.class, () -> ManagedSchema.requireApplicationCatalog(connection));
                }
            }
        }
    }

    // 【補足】プールから同時に 2 本の接続を借り（max-active=2 なのでプール全体）、それぞれが厳格モードで
    // GLOBAL は元のままであることを確認し、MySQL の接続 ID（CONNECTION_ID()）の集合を返す。
    // 2 本を同時に保持するので、異なる 2 つの物理接続を必ず検査できる。
    private static Set<Long> strictConnectionIds(DruidDataSource source, String global) throws SQLException {
        var ids = new HashSet<Long>();
        try (var first = source.getConnection(); var second = source.getConnection()) {
            for (var connection : new Connection[] {first, second}) {
                ManagedSchema.requireApplicationCatalog(connection);
                String session = mode(connection, "SESSION");
                assertTrue(Set.of(session.split(",")).contains("STRICT_TRANS_TABLES"));
                assertTrue(Set.of(session.split(",")).contains("NO_ENGINE_SUBSTITUTION"));
                assertEquals(global, mode(connection, "GLOBAL"));
                try (var statement = connection.createStatement(); var rows = statement.executeQuery("SELECT CONNECTION_ID()")) {
                    assertTrue(rows.next());
                    assertTrue(ids.add(rows.getLong(1)));
                }
            }
        }
        assertEquals(2, ids.size());
        assertFalse(ids.contains(0L));
        return ids;
    }

    // 【補足】scope（"GLOBAL" または "SESSION"）の sql_mode を SELECT @@GLOBAL.sql_mode のように読み出す。
    private static String mode(Connection connection, String scope) throws SQLException {
        try (var statement = connection.createStatement(); var rows = statement.executeQuery("SELECT @@" + scope + ".sql_mode")) {
            assertTrue(rows.next());
            return rows.getString(1);
        }
    }
}
