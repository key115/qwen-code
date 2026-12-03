package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.SingleConnectionDataSource;

import javax.sql.DataSource;

import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.util.HashSet;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ManagedSchema（managedschema/ManagedSchema.java: 管理用テーブル群の DDL 適用 initialize() と
// 検証 validate()）を実 MySQL/MariaDB 上で確かめる統合テスト（IT）。接続情報はシステムプロパティ
// mysql.url / mysql.user / mysql.password で渡す（未設定なら required() が即失敗させる）。
// 主な確認点:
//   - システムカタログ（mysql, sys 等）や非 strict モードの接続には、DDL を実行する前に拒否する
//   - 既定のテーブル群・インデックス・CHECK 制約・列型（UNSIGNED 等）・ストレージエンジンが 1 つでも
//     期待と違えば initialize/validate が IllegalStateException で拒否する（＝スキーマ改ざん・ドリフトの検出）
//   - 実 DB でしか確かめられない挙動（PAD SPACE 照合順序、17MB の大きな BLOB、最大長キーでのインデックス利用）
/** Destructive schema checks use their own database; system catalogs remain untouched.
 * 変更を伴うスキーマ検査には専用のデータベースを使い、システムカタログには手を加えない。
 */
class ManagedSchemaMySqlIT {
    // 【補足】接続 URL のデータベース名部分を mysql / sys / information_schema / performance_schema に差し替えて接続し、
    // initialize も validate も拒否され、そのカタログのテーブル一覧が前後で変わっていないことを確認する。
    // 無いと困ること: 設定ミスでシステム DB を指したまま起動すると、システムテーブルを壊しかねない。
    @Test
    void refusesSystemCatalogsBeforeChangingAnyTables() throws Exception {
        String url = required("mysql.url");
        int path = url.indexOf('/', "jdbc:mysql://".length()); // 【補足】ホスト部の後ろの "/"（DB 名の直前）の位置
        int query = url.indexOf('?', path);
        for (String catalog :
                new String[] {"mysql", "sys", "information_schema", "performance_schema"}) {
            DataSource source =
                    new DriverManagerDataSource(
                            url.substring(0, path + 1)
                                    + catalog
                                    + (query < 0 ? "" : url.substring(query)),
                            required("mysql.user"),
                            System.getProperty("mysql.password", ""));
            var before = catalogTables(source, catalog);
            var error =
                    assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            assertTrue(error.getCause().getMessage().contains("refused before DDL"));
            assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
            assertEquals(before, catalogTables(source, catalog));
        }
    }

    // 【補足】指定スキーマのテーブル名と種別（BASE TABLE / VIEW 等）を集合で返す。変更前後の比較に使う。
    private static java.util.Set<String> catalogTables(DataSource source, String catalog)
            throws SQLException {
        var tables = new HashSet<String>();
        try (var connection = source.getConnection();
                var query =
                        connection.prepareStatement(
                                "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.tables"
                                        + " WHERE TABLE_SCHEMA=?")) {
            query.setString(1, catalog);
            try (var rows = query.executeQuery()) {
                while (rows.next()) {
                    tables.add(rows.getString(1) + ":" + rows.getString(2));
                }
            }
        }
        return tables;
    }

    // 【補足】MySQL の sql_mode が strict でない接続を拒否することと、strict モードで UNSIGNED 列への負数書き込みが
    // エラー（1264: Out of range）になり値が変わらないことを確認する。
    // 背景: 非 strict モードでは範囲外の値が黙って丸められ（例: -1 → 0）、世代番号などが壊れても気付けない。
    // SingleConnectionDataSource で 1 本の接続を使い回し、SET SESSION した sql_mode を ManagedSchema にも見せている。
    // finally で元の sql_mode に戻す（接続プールに戻った後の他テストへの影響を防ぐ）。
    @Test
    void refusesNonStrictConnectionsAndRejectsNegativeUnsignedWrites() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase();
                var connection = database.source().getConnection();
                var statement = connection.createStatement()) {
            var source = new SingleConnectionDataSource(connection, true);
            String originalMode;
            try (var result = statement.executeQuery("SELECT @@SESSION.sql_mode")) {
                assertTrue(result.next());
                originalMode = result.getString(1);
            }
            try {
                statement.execute("SET SESSION sql_mode = ''");
                var freshError = assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                assertTrue(freshError.getCause().getMessage().contains("requires strict SQL mode"));
                assertTrue(catalogTables(database.source(), connection.getCatalog()).isEmpty());
                for (String mode : new String[] {"STRICT_TRANS_TABLES", "STRICT_ALL_TABLES"}) {
                    statement.execute("SET SESSION sql_mode = '" + mode + "'");
                    ManagedSchema.initialize(source);
                    statement.execute("INSERT INTO ma_read_lease"
                            + " (lease_id, tenant_id, session_id, retirement_generation, expires_at)"
                            + " VALUES ('" + mode + "', REPEAT('a',36), REPEAT('b',64), 7, 1)");
                    var rangeError = assertThrows(SQLException.class, () -> statement.execute(
                            "UPDATE ma_read_lease SET retirement_generation = -1 WHERE lease_id = '" + mode + "'"));
                    assertEquals(1264, rangeError.getErrorCode());
                    try (var result = statement.executeQuery(
                            "SELECT retirement_generation FROM ma_read_lease WHERE lease_id = '" + mode + "'")) {
                        assertTrue(result.next());
                        assertEquals(7, result.getLong(1));
                    }
                }
                var before = catalogTables(database.source(), connection.getCatalog());
                statement.execute("SET SESSION sql_mode = ''");
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                var validationError = assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
                assertTrue(validationError.getCause().getMessage().contains("requires strict SQL mode"));
                assertEquals(before, catalogTables(database.source(), connection.getCatalog()));
            } finally {
                try (var restore = connection.prepareStatement("SET SESSION sql_mode = ?")) {
                    restore.setString(1, originalMode);
                    restore.execute();
                }
            }
        }
    }

    // 【補足】専用 DB 上でスキーマ全体の基本形と制約の検出を検証する（本体は verifyBaselineAndConstraints）。
    @Test
    void baselineAndConstraintsWorkOnRealMySql() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            verifyBaselineAndConstraints(database.source());
        }
    }

    // 【補足】検証の流れ:
    //   1. initialize を 2 回（冪等性）→ validate。テーブル集合が ManagedSchemaContract.TABLES と一致
    //   2. 最大長キー・取得時刻の既定値を補助メソッドで確認
    //   3. 「スキーマを 1 か所壊す → initialize/validate が拒否 → finally で正しい DDL に戻す」を繰り返す
    //      対象: インデックス欠落/列順違い、生成列の式、UNSIGNED 有無、CHECK 制約の無効化・内容違い、エンジン（MyISAM）
    //   4. 値の読み書き: 範囲外の時刻、負の時刻、PAD SPACE の主キー重複、17MB の BLOB 保存
    //   5. 管理外のテーブルが存在する DB では initialize を拒否し、そのテーブルの中身も変えない
    // MySQL と MariaDB で CHECK 制約の削除構文が違う（DROP CHECK / DROP CONSTRAINT）ので dropCheck で切り替える。
    private static void verifyBaselineAndConstraints(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        ManagedSchema.initialize(source);
        ManagedSchema.validate(source);
        String prefix = "schema-it-" + java.util.UUID.randomUUID();
        String tenant = prefix.substring(0, 36);
        try (var connection = source.getConnection();
                var statement = connection.createStatement()) {
            boolean mariaDb = connection.getMetaData().getDatabaseProductVersion()
                    .contains("MariaDB");
            String dropCheck = mariaDb ? "DROP CONSTRAINT " : "DROP CHECK ";
            var tables = new HashSet<String>();
            try (var rows =
                    connection
                            .getMetaData()
                            .getTables(
                                    connection.getCatalog(), null, "%", new String[] {"TABLE"})) {
                while (rows.next()) {
                    if (!"flyway_schema_history".equals(rows.getString("TABLE_NAME"))) {
                        tables.add(rows.getString("TABLE_NAME"));
                    }
                }
            }
            assertEquals(ManagedSchemaContract.TABLES, tables);
            verifyMaximumStorageScopeKeys(connection, prefix);
            verifyCaptureTimestampDefaults(connection, prefix);
            // 【補足】インデックスを削除すると initialize が拒否する（足りないものを勝手に作り直さない）。
            // finally では ManagedSchema.ddl() の該当行をそのまま実行して元に戻す。
            statement.execute("DROP INDEX idx_ma_storage_owner_binding ON ma_storage_owner");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        ManagedSchema.ddl()
                                .lines()
                                .filter(
                                        line ->
                                                line.startsWith(
                                                        "CREATE INDEX idx_ma_storage_owner_binding "))
                                .findFirst()
                                .orElseThrow());
            }
            ManagedSchema.initialize(source);
            // 【補足】同名でも列の順序が違うインデックスは validate で検出される。
            statement.execute("DROP INDEX idx_ma_storage_owner_host ON ma_storage_owner");
            statement.execute("CREATE INDEX idx_ma_storage_owner_host ON ma_storage_owner (mount_host_id, storage_kind)");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
            } finally {
                statement.execute("DROP INDEX idx_ma_storage_owner_host ON ma_storage_owner");
                statement.execute(ManagedSchema.ddl().lines()
                        .filter(line -> line.startsWith("CREATE INDEX idx_ma_storage_owner_host "))
                        .findFirst().orElseThrow());
            }
            ManagedSchema.validate(source);
            // 【補足】UNSIGNED BIGINT の最大値は Java の long に収まらないので、時刻として読むと SQLException になること、
            // 負の時刻（gmt_create=-1）の INSERT も拒否されることを確認する。
            try (var row = statement.executeQuery("SELECT CAST(18446744073709551615 AS UNSIGNED) AS invalid_time")) {
                assertTrue(row.next());
                assertThrows(SQLException.class, () -> ManagedSchemaTime.timestamp(row, "invalid_time"));
            }
            assertThrows(SQLException.class, () -> statement.execute(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                            + " VALUES ('" + tenant + "','session','agent',-1,0)"));
            // 【補足】ManagedSchemaRows.read() が DB の型を Java の型へ正しく変換すること（時刻→Timestamp、
            // BINARY の文字列→末尾空白を保った String、バイト列→byte[]）を確認する。
            try (var row =
                    statement.executeQuery(
                            "SELECT CURRENT_TIMESTAMP(6) AS observed_at, CAST('tenant ' AS BINARY) AS tenant_id, X'0102' AS inline_bytes, X'0304' AS record_bytes")) {
                assertTrue(row.next());
                var values = ManagedSchemaRows.read(row);
                assertTrue(values.get("observed_at") instanceof java.sql.Timestamp);
                assertEquals("tenant ", values.get("tenant_id"));
                org.junit.jupiter.api.Assertions.assertArrayEquals(
                        new byte[] {1, 2}, (byte[]) values.get("inline_bytes"));
                org.junit.jupiter.api.Assertions.assertArrayEquals(
                        new byte[] {3, 4}, (byte[]) values.get("record_bytes"));
            }
            try (var row = statement.executeQuery("SELECT VERSION()")) {
                assertTrue(row.next());
                System.out.println("Managed schema MySQL DDL server version: " + row.getString(1));
            }
            statement.execute(
                    "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                            + " VALUES ('"
                            + tenant
                            + "','"
                            + prefix
                            + "session','agent',0,0)");
            assertThrows(SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET child_depth=-1"));
            assertThrows(SQLException.class,
                    () -> statement.execute("UPDATE ma_session SET is_recovery_protected=2"));
            try (var rows = statement.executeQuery("SELECT id FROM ma_session")) {
                assertTrue(rows.next());
                assertTrue(rows.getLong(1) > 0);
            }
            // utf8mb4_bin is PAD SPACE, so a trailing-space variant of an
            // existing session_id is the same primary key: the insert folds
            // to a duplicate-key error rather than storing a second row.
            // utf8mb4_bin は PAD SPACE なので、既存の session_id の末尾に空白を加えても同じ主キーとして
            // 扱う。2 行目を保存せず、挿入時にキー重複エラーになる。
            assertThrows(SQLException.class,
                    () -> statement.execute(
                            "INSERT INTO ma_session (tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                                    + " VALUES ('"
                                    + tenant
                                    + "','"
                                    + prefix
                                    + "session ','agent',0,0)"));
            assertThrows(
                    SQLException.class,
                    () ->
                            statement.execute(
                                    "INSERT INTO ma_operation"
                                        + " (operation_ref,scope_kind,scope_id,operation_id,operation_kind,tenant_id,target_kind,target_id,request_digest,request_json,state,phase,gmt_create,gmt_modified)"
                                        + " VALUES ('invalid','SESSION','scope','invalid','CLOSE"
                                        + " ','tenant','SESSION','target','digest','{}','PENDING','ADMITTED',0,0)"));
            statement.execute(
                    "INSERT INTO ma_resource_ref"
                        + " (owner_kind,owner_ref,owner_revision,resource_id,tenant_id,session_id,gmt_create)"
                        + " VALUES"
                        + " ('JOURNAL','scope',1,'missing','tenant','session'," + ManagedSchemaTime.SQL_NOW + ")");
            // 【補足】17MB のメッセージ本文を DB 内（MYSQL_INLINE）に保存して読み戻せることを確認する。
            // MySQL の max_allowed_packet や BLOB 型（LONGBLOB 等）の設定が小さいとここで失敗する。
            byte[] largeBody = new byte[17 * 1024 * 1024];
            largeBody[0] = 1;
            largeBody[largeBody.length - 1] = 2;
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO ma_resource ("
                                + "tenant_id,session_id,resource_id,kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                                + " VALUES"
                                + " (?,?,?,'message-body/1',1,?,?,'MYSQL_INLINE',?,'PUBLISHED'," + ManagedSchemaTime.SQL_NOW + ")")) {
                insert.setString(1, tenant);
                insert.setString(2, prefix + "session");
                insert.setString(3, "large-message");
                insert.setLong(4, largeBody.length);
                insert.setString(
                        5,
                        java.util.HexFormat.of()
                                .formatHex(
                                        java.security.MessageDigest.getInstance("SHA-256")
                                                .digest(largeBody)));
                insert.setBytes(6, largeBody);
                insert.executeUpdate();
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT byte_length,OCTET_LENGTH(inline_bytes) FROM ma_resource WHERE"
                                    + " tenant_id=? AND session_id=? AND resource_id=?")) {
                read.setString(1, tenant);
                read.setString(2, prefix + "session");
                read.setString(3, "large-message");
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(largeBody.length, row.getLong(1));
                    assertEquals(largeBody.length, row.getLong(2));
                }
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id=?")) {
                remove.setString(1, tenant);
                remove.setString(2, prefix + "session");
                remove.setString(3, "large-message");
                remove.executeUpdate();
            }
            // 【補足】管理対象外の「証人（witness）」テーブルがある DB では initialize を拒否し、そのデータ（42）を壊さない。
            statement.execute("CREATE TABLE managed_schema_foreign_witness (value INT NOT NULL)");
            try {
                statement.execute("INSERT INTO managed_schema_foreign_witness VALUES (42)");
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                try (var row =
                        statement.executeQuery(
                                "SELECT value FROM managed_schema_foreign_witness")) {
                    assertTrue(row.next());
                    assertEquals(42, row.getInt(1));
                }
            } finally {
                statement.execute("DROP TABLE managed_schema_foreign_witness");
            }
            ManagedSchema.initialize(source);
            statement.execute(
                    "ALTER TABLE ma_runtime_binding MODIFY is_provision_seeded TINYINT UNSIGNED GENERATED"
                            + " ALWAYS AS (provision_seed_ciphertext IS NULL)");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        "ALTER TABLE ma_runtime_binding MODIFY is_provision_seeded TINYINT UNSIGNED GENERATED"
                                + " ALWAYS AS (provision_seed_ciphertext IS NOT NULL)");
            }
            ManagedSchema.initialize(source);
            statement.execute(
                    "ALTER TABLE ma_session_head MODIFY writer_lease_until BIGINT NULL");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        "ALTER TABLE ma_session_head MODIFY writer_lease_until BIGINT UNSIGNED NULL");
            }
            ManagedSchema.initialize(source);
            for (String[] column : new String[][] {
                {"is_plan_enabled", "TINYINT NOT NULL DEFAULT 0", "TINYINT UNSIGNED NOT NULL DEFAULT 0"},
                {"child_depth", "INT NULL", "INT UNSIGNED NULL"}
            }) {
                statement.execute("ALTER TABLE ma_session MODIFY " + column[0] + " " + column[1]);
                try {
                    assertThrows(IllegalStateException.class, () -> ManagedSchema.validate(source));
                } finally {
                    statement.execute("ALTER TABLE ma_session MODIFY " + column[0] + " " + column[2]);
                }
                ManagedSchema.validate(source);
            }
            // 【補足】CHECK 制約が実際には効かない状態（MariaDB はセッション変数で無効化、MySQL は NOT ENFORCED）を検出して拒否する。
            if (mariaDb) {
                String url = connection.getMetaData().getURL();
                DataSource disabledChecks = new DriverManagerDataSource(
                        url + (url.contains("?") ? "&" : "?")
                                + "sessionVariables=check_constraint_checks=0",
                        required("mysql.user"), System.getProperty("mysql.password", ""));
                assertThrows(IllegalStateException.class,
                        () -> ManagedSchema.initialize(disabledChecks));
            } else {
                statement.execute(
                        "ALTER TABLE ma_operation ALTER CHECK ck_ma_operation_kind NOT ENFORCED");
                try {
                    assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
                } finally {
                    statement.execute(
                            "ALTER TABLE ma_operation ALTER CHECK ck_ma_operation_kind ENFORCED");
                }
            }
            // 【補足】以下 3 つは CHECK 制約の「内容」をわずかに書き換えて（許可値・下限・括弧の位置）、検出されることを確認する。
            // ck_ma_head_counters は括弧の位置だけが違い、AND/OR の結合順が変わって制約の意味が緩くなる例。
            String operationCheck = ManagedSchema.ddl().lines()
                    .filter(line -> line.contains("CONSTRAINT ck_ma_operation_kind CHECK"))
                    .findFirst().orElseThrow().trim().replaceFirst(",$", "");
            statement.execute("ALTER TABLE ma_operation " + dropCheck + "ck_ma_operation_kind");
            statement.execute("ALTER TABLE ma_operation ADD "
                    + operationCheck.replace("'CLOSE'", "'BROKE'"));
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute("ALTER TABLE ma_operation " + dropCheck + "ck_ma_operation_kind");
                statement.execute("ALTER TABLE ma_operation ADD " + operationCheck);
            }
            String resourceCheck =
                    ManagedSchema.ddl()
                            .lines()
                            .filter(
                                    line ->
                                            line.contains(
                                                    "CONSTRAINT ck_ma_resource_length"
                                                            + " CHECK"))
                            .findFirst()
                            .orElseThrow()
                            .trim()
                            .replaceFirst(",$", "");
            statement.execute("ALTER TABLE ma_resource " + dropCheck + "ck_ma_resource_length");
            statement.execute(
                    "ALTER TABLE ma_resource ADD "
                            + resourceCheck.replace("byte_length >= 0", "byte_length >= -1"));
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute(
                        "ALTER TABLE ma_resource " + dropCheck + "ck_ma_resource_length");
                statement.execute("ALTER TABLE ma_resource ADD " + resourceCheck);
            }
            statement.execute("ALTER TABLE ma_session_head " + dropCheck + "ck_ma_head_counters");
            statement.execute(
                    "ALTER TABLE ma_session_head ADD CONSTRAINT ck_ma_head_counters CHECK"
                            + " ((claim_generation >= 0 AND writer_generation IS NULL OR"
                            + " writer_generation >= 0) AND (activation_epoch IS NULL OR"
                            + " activation_epoch >= 0))");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute("ALTER TABLE ma_session_head " + dropCheck + "ck_ma_head_counters");
                statement.execute(
                        "ALTER TABLE ma_session_head ADD CONSTRAINT ck_ma_head_counters CHECK"
                                + " (claim_generation >= 0 AND (writer_generation IS NULL OR"
                                + " writer_generation >= 0) AND (activation_epoch IS NULL OR"
                                + " activation_epoch >= 0))");
            }
            // 【補足】トランザクション非対応の MyISAM エンジンに変えられたテーブルも拒否する（行ロック・ロールバックが効かなくなるため）。
            statement.execute("ALTER TABLE ma_tenant_guard ENGINE=MyISAM");
            try {
                assertThrows(IllegalStateException.class, () -> ManagedSchema.initialize(source));
            } finally {
                statement.execute("ALTER TABLE ma_tenant_guard ENGINE=InnoDB");
            }
            ManagedSchema.initialize(source);
            try (var rs = statement.executeQuery(
                    "SELECT CHARACTER_MAXIMUM_LENGTH, COLLATION_NAME FROM information_schema.columns"
                            + " WHERE table_schema = DATABASE() AND table_name = 'ma_tenant_guard'"
                            + " AND column_name = 'tenant_id'")) {
                org.junit.jupiter.api.Assertions.assertTrue(rs.next());
                org.junit.jupiter.api.Assertions.assertEquals(96L, rs.getLong(1));
                org.junit.jupiter.api.Assertions.assertEquals("utf8mb4_bin", rs.getString(2));
            }
        }
    }

    // 【補足】ma_output_capture の gmt_create / gmt_modified が INSERT 時に DB 側の既定値で自動設定され、
    // 両者が同じ値で、INSERT 前後の DB 時刻の範囲内に収まることを確認する。最後に行を削除して後片付けする。
    private static void verifyCaptureTimestampDefaults(java.sql.Connection connection, String prefix)
            throws SQLException {
        String tenant = prefix.substring(0, 36);
        String scope = ManagedIdentityRefs.publicationScopeRef(tenant, "workspace", "session");
        try (var statement = connection.createStatement()) {
            long before;
            try (var row = statement.executeQuery("SELECT " + ManagedSchemaTime.SQL_NOW)) {
                assertTrue(row.next());
                before = row.getLong(1);
            }
            try (var insert = connection.prepareStatement(
                    "INSERT INTO ma_output_capture (scope_ref,tenant_id,workspace_id,session_id,"
                            + "publication_id,execution_call_id,capture_id,binding_json,binding_digest,token_hash,state,"
                            + "capture_bytes,producer_bytes,admission_bytes) VALUES (?,?,?,?,?,?,?,'{}',?,?,'OPEN',1,1,1)")) {
                insert.setString(1, scope);
                insert.setString(2, tenant);
                insert.setString(3, "workspace");
                insert.setString(4, "session");
                insert.setString(5, "publication");
                insert.setString(6, "execution");
                insert.setString(7, "capture");
                insert.setString(8, ManagedSchemaKeys.key(prefix, "binding"));
                insert.setString(9, ManagedSchemaKeys.key(prefix, "token"));
                assertEquals(1, insert.executeUpdate());
            }
            try (var query = connection.prepareStatement("SELECT gmt_create,gmt_modified,"
                    + ManagedSchemaTime.SQL_NOW + " AS db_now FROM ma_output_capture WHERE scope_ref=?")) {
                query.setString(1, scope);
                try (var row = query.executeQuery()) {
                    assertTrue(row.next());
                    long created = row.getLong("gmt_create");
                    assertEquals(created, row.getLong("gmt_modified"));
                    assertTrue(created >= before && created <= row.getLong("db_now"));
                    assertEquals(created, ManagedSchemaTime.timestamp(row, "gmt_create").getTime());
                }
            } finally {
                try (var remove = connection.prepareStatement("DELETE FROM ma_output_capture WHERE scope_ref=?")) {
                    remove.setString(1, scope);
                    remove.executeUpdate();
                }
            }
        }
    }

    // 【補足】各キー列を定義上の最大長まで埋めた値で INSERT し、FORCE INDEX で指定したインデックス経由の検索が
    // 正しく 1 行を返すことを確認する。MySQL にはインデックスキー長の上限（InnoDB で 3072 バイト等）があり、
    // 列定義やインデックス構成が変わって上限を超えると作成時や検索時に問題が出るため、最大幅で実際に試している。
    private static void verifyMaximumStorageScopeKeys(java.sql.Connection connection, String prefix)
            throws Exception {
        // Opaque identities padded to each column's budget: the probe exercises
        // indexed access at maximum width, not reference shape.
        // 各列の長さ上限まで埋めた不透明な識別子。参照形式の検査ではなく、最大幅でのインデックスアクセス
        // を検証する。
        String tenant = prefix.substring(0, 36);
        String session = prefix + "s".repeat(64 - prefix.length());
        String storage = "v".repeat(256);
        String bindingStorage = "v".repeat(256);
        String workspace = prefix + "w".repeat(512 - prefix.length());
        byte[] binding =
                (prefix + "b".repeat(128 - prefix.length())).getBytes(StandardCharsets.UTF_8);
        String request = "r".repeat(3000);
        String scope = "c".repeat(2048);
        String physical = "p".repeat(512);
        try (var insert =
                connection.prepareStatement(
                        "INSERT INTO"
                            + " ma_session(tenant_id,session_id,session_kind,workspace_storage_id,gmt_create,gmt_modified)"
                            + " VALUES(?,?,'CONTROL',?,0,0)")) {
            insert.setString(1, tenant);
            insert.setString(2, session);
            insert.setString(3, storage);
            insert.executeUpdate();
        }
        try {
            try (var invalid =
                    connection.prepareStatement(
                            "UPDATE ma_session SET is_resource_gc_completed=2 WHERE tenant_id=? AND"
                                    + " session_id=?")) {
                invalid.setString(1, tenant);
                invalid.setString(2, session);
                assertThrows(SQLException.class, invalid::executeUpdate);
            }
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO"
                                + " ma_session_head(tenant_id,session_id,workspace_id,"
                                + "harness_session_id,head_kind,state,"
                                + "writer_generation,journal_revision,committed_sequence,activation_epoch,gmt_create,gmt_modified)"
                                + " VALUES(?,?,?,?,'MANAGED_SESSION','OPEN',"
                                + "0,0,0,0," + ManagedSchemaTime.SQL_NOW + "," + ManagedSchemaTime.SQL_NOW + ")")) {
                insert.setString(1, tenant);
                insert.setString(2, session);
                insert.setString(3, workspace);
                insert.setString(4, session);
                insert.executeUpdate();
            }
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO"
                                + " ma_runtime_binding(binding_id,request_id,scope_id,tenant_id,"
                                + "workspace_id,workspace_generation,canonical_cwd,capability_digest,"
                                + "isolation_class,provisioner_kind,storage_id,runtime_generation,"
                                + "binding_state,attestation_generation,is_drain_requested,operation_generation,record_version,last_active_at)"
                                + " VALUES(?,?,?,?,?,?,'cwd',?,'WORKSPACE',"
                                + "'schema-test',?,1,'ACTIVE',0,FALSE,0,0," + ManagedSchemaTime.SQL_NOW + ")")) {
                insert.setBytes(1, binding);
                insert.setString(2, request);
                insert.setString(3, scope);
                insert.setString(4, tenant);
                insert.setString(5, session);
                insert.setBytes(6, new byte[] {'1'});
                insert.setBytes(7, new byte[] {'c'});
                insert.setString(8, bindingStorage);
                insert.executeUpdate();
            }
            try (var insert =
                    connection.prepareStatement(
                            "INSERT INTO ma_storage_owner(physical_id,binding_id,runtime_generation)"
                                    + " VALUES(?,?,1)")) {
                insert.setString(1, physical);
                insert.setBytes(2, binding);
                insert.executeUpdate();
            }
            // binding_id is VARCHAR(128): a 129-byte value must be refused,
            // pinning 128 as the ceiling rather than the old 2048-byte budget.
            // A distinct physical_id keeps the unconditional unique key out of
            // the way, so the refusal can only come from the column width.
            // binding_id は VARCHAR(128) である。129 バイトの値を拒否することにより、以前の 2048
            // バイトではなく 128 が上限であることを検証する。無条件の一意キーの影響を避けるため
            // physical_id は別の値にし、列幅だけが拒否の原因になるようにする。
            try (var overflow =
                    connection.prepareStatement(
                            "INSERT INTO ma_storage_owner(physical_id,binding_id,runtime_generation)"
                                    + " VALUES(?,?,1)")) {
                overflow.setString(1, physical + "-overflow");
                overflow.setBytes(2,
                        (prefix + "b".repeat(129 - prefix.length())).getBytes(StandardCharsets.UTF_8));
                assertThrows(SQLException.class, overflow::executeUpdate);
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT physical_id FROM ma_storage_owner FORCE"
                                    + " INDEX(idx_ma_storage_owner_binding) WHERE binding_id=? AND"
                                    + " runtime_generation=1")) {
                read.setBytes(1, binding);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(physical, row.getString(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT session_id FROM ma_session_head FORCE"
                                    + " INDEX(idx_ma_head_workspace) WHERE tenant_id=? AND"
                                    + " workspace_id=?")) {
                read.setString(1, tenant);
                read.setString(2, workspace);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(session, row.getString(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT session_id FROM ma_session FORCE"
                                    + " INDEX(idx_ma_session_storage_scope) WHERE tenant_id=? AND"
                                    + " workspace_storage_id=? AND is_resource_gc_completed=0")) {
                read.setString(1, tenant);
                read.setString(2, storage);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    assertEquals(session, row.getString(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT binding_id FROM ma_runtime_binding FORCE"
                                    + " INDEX(idx_ma_runtime_storage_alias_state) WHERE"
                                    + " tenant_id=? AND storage_id=? AND binding_state='ACTIVE' AND"
                                    + " is_provision_seeded=FALSE")) {
                read.setString(1, tenant);
                read.setString(2, bindingStorage);
                try (var row = read.executeQuery()) {
                    assertTrue(row.next());
                    org.junit.jupiter.api.Assertions.assertArrayEquals(binding, row.getBytes(1));
                    assertFalse(row.next());
                }
            }
            try (var read =
                    connection.prepareStatement(
                            "SELECT runtime_session_id FROM ma_runtime_session FORCE"
                                    + " INDEX(idx_ma_runtime_session_harness) WHERE"
                                    + " harness_session_id=? AND tenant_id=?")) {
                read.setString(1, session);
                read.setString(2, tenant);
                try (var row = read.executeQuery()) {
                    assertFalse(row.next());
                }
            }
        } finally {
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_storage_owner WHERE physical_id=?")) {
                remove.setString(1, physical);
                remove.executeUpdate();
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_runtime_binding WHERE binding_id=?")) {
                remove.setBytes(1, binding);
                remove.executeUpdate();
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_session_head WHERE tenant_id=? AND harness_session_id=?")) {
                remove.setString(1, tenant);
                remove.setString(2, session);
                remove.executeUpdate();
            }
            try (var remove =
                    connection.prepareStatement(
                            "DELETE FROM ma_session WHERE tenant_id=? AND session_id=?")) {
                remove.setString(1, tenant);
                remove.setString(2, session);
                remove.executeUpdate();
            }
        }
    }

    // 【補足】必須のシステムプロパティを取得する。未設定ならスキップではなく失敗させる（設定漏れを見逃さないため）。
    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(
                    name + " is required for the isolated MySQL schema test");
        }
        return value;
    }
}
