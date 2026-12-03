package com.alibaba.qwen.code.runtimebroker.managedschema;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ManagedSchemaCatalog（persistence モジュールの managedschema パッケージ）の単体テスト。
// ManagedSchemaCatalog は、正本の DDL（db/managed-schema/V1__managed_schema.sql）と実際の DB カタログ
// （INFORMATION_SCHEMA の CHECK 制約・生成列・テーブルエンジン等）を突き合わせ、スキーマが期待どおりかを検証する。
// ManagedSchema.initialize()/validate() から呼ばれ、起動時に「DB が想定と違えば起動を拒否する」ために使われる。
// MySQL/MariaDB は保存時に式を書き換える（FALSE→0、括弧の省略、OCTET_LENGTH→length 等）ため、
// 「表記ゆれは許容し、意味の変化（ドリフト）は拒否する」ことを多数のパターンで確認している。
// テスト手法: 本物の MySQL の代わりに H2 インメモリ DB を使い、catalog_fixture スキーマに INFORMATION_SCHEMA を模した表を作る。
// さらに java.lang.reflect.Proxy で Connection/DatabaseMetaData を包み、製品名・バージョン・SQL を書き換えて
// MySQL や MariaDB に見せかける（adapted() 参照）。
class ManagedSchemaCatalogTest {
    // 【補足】検証対象の DDL 断片（CHECK 制約 1 個）。fixture() が用意する保存済み制約 '(state = ''OK'')' と一致する。
    private static final String BODY = "\n    CONSTRAINT ck_probe CHECK (state = 'OK')\n";

    // 【補足】セッションの sql_mode に STRICT_ALL_TABLES か STRICT_TRANS_TABLES が含まれることを要求する検証。
    // strict でないと、範囲外の値などが警告だけで切り詰められて保存され、データが静かに壊れるため。
    // 空文字や、名前が似ているだけの "NO_STRICT_TRANS_TABLES" / "STRICT_ALL_TABLES_DISABLED" は拒否する
    // （部分一致ではなく、カンマ区切りの要素として完全一致で判定していることの確認）。
    // また adapted() は @@GLOBAL.sql_mode を読もうとすると AssertionError を投げるので、グローバル設定を読まないことも保証される。
    @Test
    void requiresStrictSessionSqlModeWithoutReadingGlobalDefaults() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            try (var data = fixture(false)) {
                ManagedSchemaCatalog.requireApplicationCatalog(adapted(data, product, "8.4.11", 1, 1,
                        "STRICT_ALL_TABLES"));
                ManagedSchemaCatalog.requireApplicationCatalog(adapted(data, product, "8.4.11", 1, 1,
                        "NO_ENGINE_SUBSTITUTION,STRICT_TRANS_TABLES"));
                for (String mode : new String[] {"", "NO_STRICT_TRANS_TABLES", "STRICT_ALL_TABLES_DISABLED"}) {
                    var connection = adapted(data, product, "8.4.11", 1, 1, mode);
                    var error = assertThrows(SQLException.class,
                            () -> ManagedSchemaCatalog.requireApplicationCatalog(connection));
                    assertTrue(error.getMessage().contains("requires strict SQL mode"));
                }
            }
        }
    }

    // 【補足】MariaDB のサーバーに MySQL 用 JDBC ドライバーで接続すると製品名が "MySQL" と報告されることがある。
    // バージョン文字列（"10.11.18-MariaDB"）で MariaDB と判定し、製品名がどちらでも受け入れることを確認する。
    @Test
    void acceptsMariaDbMetadataWithEitherDriverProductName() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            try (var data = fixture(false)) {
                Connection connection = mariaDb(data, product, 1, 1);
                ManagedSchemaCatalog.requireApplicationCatalog(connection);
                ManagedSchemaCatalog.validateChecks(connection, "ma_operation", BODY);
            }
        }
    }

    // 【補足】DDL では "WHEN FALSE ... WHEN TRUE" と書いた CASE 式が、DB には "WHEN 0 ... WHEN 1" と保存される。
    // この数値表記は同じ意味として受け入れ、値・比較演算子・文字列 'FALSE'/'TRUE' への変更は「ドリフト」として拒否することを確認する。
    // 保存済みの式は catalog_fixture.check_constraints を UPDATE して差し替える。
    @Test
    void acceptsNumericBooleanCaseWithoutAcceptingConstraintDrift() throws Exception {
        String body = "\n    CONSTRAINT ck_probe CHECK (CASE is_resource_gc_completed"
                + " WHEN FALSE THEN 1 WHEN TRUE THEN 1 ELSE 0 END = 1)\n";
        String numeric = "CASE is_resource_gc_completed WHEN 0 THEN 1 WHEN 1 THEN 1 ELSE 0 END = 1";
        try (var data = fixture(false); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            Connection connection = mariaDb(data, "MySQL", 1, 1);
            update.setString(1, numeric);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(connection, "ma_operation", body);
            for (String changed : new String[] {
                    numeric.replace("WHEN 1", "WHEN 2"),
                    numeric.replace("WHEN 0", "WHEN 2"),
                    numeric.replace("ELSE 0", "ELSE 1"),
                    numeric.replace("THEN 1", "THEN 0"),
                    numeric.replace("= 1", "<> 1"),
                    numeric.replace("WHEN 0", "WHEN 'FALSE'"),
                    numeric.replace("WHEN 1", "WHEN 'TRUE'")}) {
                update.setString(1, changed);
                update.executeUpdate();
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateChecks(connection, "ma_operation", body),
                        changed);
            }
        }
    }

    @Test
    void acceptsMariaDbNumericBooleansInPlanChecksWithoutAcceptingDrift() throws Exception {
        // MariaDB stores a bare FALSE as 0 and drops the grouping parentheses
        // it can infer from precedence; both V10 plan checks hit this shape.
        // MariaDB は単独の FALSE を 0 で保存し、優先順位から推測できるグループ化の括弧を削除する。
        // V10 の計画を検査する 2 件がこの形になる。
        // 【補足】セッション用とターン用の 2 つの CHECK 制約について、MariaDB 形式の保存表記は受け入れ、
        // 数値や IS NULL/IS NOT NULL、FALSE(0)→1 などの意味の変化（drift 配列の各要素）は拒否することを確認する。
        // drift の各要素は {DDL 側の式, DB に保存されている（改変された）式} の組。
        String sessionBody = "\n    CONSTRAINT ck_probe CHECK (is_plan_enabled = FALSE"
                + " OR (selected_approval_mode IS NOT NULL AND approval_revision >= 1))\n";
        String sessionStored = "`is_plan_enabled` = 0 or `selected_approval_mode` is not null"
                + " and `approval_revision` >= 1";
        String turnBody = "\n    CONSTRAINT ck_probe CHECK (is_plan_enabled IS NULL"
                + " OR (approval_mode IS NOT NULL AND approval_revision IS NOT NULL"
                + " AND (is_plan_enabled = FALSE OR approval_revision >= 1)))\n";
        String turnStored = "`is_plan_enabled` is null or `approval_mode` is not null"
                + " and `approval_revision` is not null and (`is_plan_enabled` = 0"
                + " or `approval_revision` >= 1)";
        try (var data = fixture(false); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            Connection connection = mariaDb(data, "MySQL", 1, 1);
            update.setString(1, sessionStored);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(connection, "ma_operation", sessionBody);
            update.setString(1, turnStored);
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(connection, "ma_operation", turnBody);
            String[][] drift = {
                    {sessionBody, sessionStored.replace(">= 1", ">= 2")},
                    {sessionBody, sessionStored.replace("`is_plan_enabled` = 0", "`is_plan_enabled` = 1")},
                    {turnBody, turnStored.replace(" is null or", " is not null or")},
                    {turnBody, turnStored.replace("`is_plan_enabled` = 0", "`is_plan_enabled` = 1")}};
            for (String[] arm : drift) {
                update.setString(1, arm[1]);
                update.executeUpdate();
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateChecks(connection, "ma_operation", arm[0]),
                        arm[1]);
            }
        }
    }

    // 【補足】MySQL は OCTET_LENGTH（バイト長）を同義の length() に書き換えて保存する。これは受け入れるが、
    // 文字数を返す char_length() への変更や、上限値・比較演算子・NULL 条件の変更は拒否することを確認する。
    // バイト長と文字長は多バイト文字で値が変わるため、取り違えると JSON のサイズ上限が実質的に緩む。
    @Test
    void acceptsMySqlByteLengthAliasWithoutAcceptingConstraintDrift() throws Exception {
        for (String mode : new String[] {"selected_approval_mode", "approval_mode"}) {
            String body = "\n    CONSTRAINT ck_probe CHECK (permission_rules_json IS NULL OR ("
                    + mode + " IS NOT NULL AND approval_revision >= 1"
                    + " AND OCTET_LENGTH(permission_rules_json) <= 8192))\n";
            String stored = "`permission_rules_json` is null or (`" + mode + "` is not null"
                    + " and `approval_revision` >= 1 and length(`permission_rules_json`) <= 8192)";
            try (var data = fixture(true); var update = data.prepareStatement(
                    "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
                update.setString(1, stored);
                update.executeUpdate();
                ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
                for (String changed : new String[] {
                        stored.replace("length(", "char_length("),
                        stored.replace("8192", "8193"),
                        stored.replace("<=", "<"),
                        stored.replace(">= 1", ">= 0"),
                        stored.replace(" is null or", " is not null or")}) {
                    update.setString(1, changed);
                    update.executeUpdate();
                    assertThrows(SQLException.class,
                            () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body),
                            changed);
                }
            }
        }
    }

    // 【補足】上の OCTET_LENGTH→length の正規化は関数名にだけ適用し、文字列リテラル 'octet_length' の中身は変えないことを確認する。
    // リテラルまで置換すると 'octet_length' と 'length' が同一視され、値の違いを見逃してしまう。
    @Test
    void doesNotNormalizeByteLengthNamesInsideStringLiterals() throws Exception {
        String body = "\n    CONSTRAINT ck_probe CHECK (state = 'octet_length')\n";
        try (var data = fixture(true); var update = data.prepareStatement(
                "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            update.setString(1, "state = 'octet_length'");
            update.executeUpdate();
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
            update.setString(1, "state = 'length'");
            update.executeUpdate();
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", body));
        }
    }

    // 【補足】CHECK 制約と同様に、生成列（GENERATED ALWAYS AS）の式も検証する。
    // COALESCE(..., FALSE) が "...,0)" と保存されるのは許容し、",1)"、文字列 'FALSE'、"=" → "<>" への変更は拒否する。
    @Test
    void acceptsNumericGeneratedBooleansWithoutAcceptingExpressionDrift() throws Exception {
        String body = "\n    is_probe_pending BOOLEAN GENERATED ALWAYS AS (COALESCE("
                + "probe_kind = 'probe/1' OR probe_key IS NOT NULL, FALSE))\n";
        String numeric = "coalesce(`probe_kind` = 'probe/1'"
                + " or `probe_key` is not null,0)";
        try (var data = fixture(false); var update = data.prepareStatement(
                "UPDATE catalog_fixture.columns SET generation_expression=?")) {
            Connection connection = mariaDb(data, "MySQL", 1, 1);
            update.setString(1, numeric);
            update.executeUpdate();
            ManagedSchemaCatalog.validateGeneratedColumns(connection, "ma_generated_probe", body);
            for (String changed : new String[] {
                    numeric.replace(",0)", ",1)"),
                    numeric.replace(",0)", ",'FALSE')"),
                    numeric.replace(" = ", " <> ")}) {
                update.setString(1, changed);
                update.executeUpdate();
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validateGeneratedColumns(connection, "ma_generated_probe", body),
                        changed);
            }
        }
    }

    // 【補足】全テーブルを作成したうえで、adapted() が MA_TENANT_GUARD だけエンジンを MyISAM と報告するように細工し、
    // validate() が "requires InnoDB: MA_TENANT_GUARD" で拒否することを確認する。
    // MyISAM はトランザクションや外部キーを持たないため、ロールバックや整合性の前提が崩れる。
    @Test
    void rejectsNonTransactionalTablesWithEitherMariaDbDriverProductName() throws Exception {
        for (String product : new String[] {"MySQL", "MariaDB"}) {
            try (var data = fixture(false); var statement = data.createStatement()) {
                for (String table : ManagedSchemaContract.TABLES) {
                    statement.execute("CREATE TABLE " + table + " (witness INT)");
                }
                Connection connection = mariaDb(data, product, 1, 1);
                SQLException error = assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.validate(connection, ManagedSchema.ddl()));
                assertTrue(error.getMessage().contains("requires InnoDB: MA_TENANT_GUARD"),
                        error.getMessage());
            }
        }
    }

    // 【補足】MariaDB では check_constraint_checks 変数で CHECK 制約の強制を無効化できる。
    // グローバルかセッションのどちらか一方でも 0（無効）なら拒否することを確認する（{global, session} の組で試す）。
    @Test
    void rejectsDisabledMariaDbGlobalOrSessionChecks() throws Exception {
        for (int[] settings : new int[][] {{0, 1}, {1, 0}}) {
            try (var data = fixture(false)) {
                Connection connection = mariaDb(data, "MySQL", settings[0], settings[1]);
                assertThrows(SQLException.class,
                        () -> ManagedSchemaCatalog.requireApplicationCatalog(connection));
            }
        }
    }

    // 【補足】MySQL では制約ごとに ENFORCED 列がある。enforced='NO'（定義はあるが強制されない）を拒否すること、
    // および式自体が変わった場合（state <> 'OK'）は MySQL 扱いでも MariaDB 扱いでも拒否することを確認する。
    @Test
    void stillRejectsMySqlNotEnforcedAndBothEnginesExpressionDrift() throws Exception {
        try (var data = fixture(true); var statement = data.createStatement()) {
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", BODY);
            statement.execute("UPDATE catalog_fixture.table_constraints SET enforced='NO'");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", BODY));
            statement.execute("UPDATE catalog_fixture.table_constraints SET enforced='YES'");
            statement.execute("UPDATE catalog_fixture.check_constraints SET check_clause='state <> ''OK''' ");
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(data, "ma_operation", BODY));
            assertThrows(SQLException.class,
                    () -> ManagedSchemaCatalog.validateChecks(mariaDb(data, "MySQL", 1, 1),
                            "ma_operation", BODY));
        }
    }

    // 【補足】DDL パーサー（ManagedSchemaDdlParser）が書式に左右されないことを確認する。
    // 1. インデントなし・複数行に分かれた列定義や CHECK 制約、コメント内のセミコロン・括弧・"--" があっても正しく解釈できる
    // 2. 文字列リテラル内のセミコロン（'semi;colon'）で文を分割しない（splitStatements の結果が 1 文）
    // 3. 正本 DDL の 4 スペースインデントをタブに置き換えても、parse() の結果が同一になる
    @Test
    void parsesUnindentedMultiLineAndQuotedSemicolonDdlWithoutFormattingSensitivity() throws Exception {
        String body = """
            -- unindented column with same-line generated comment and semicolons/parens in comments
            is_probe_pending
                BOOLEAN
                GENERATED ALWAYS AS (
                    COALESCE(probe_kind = 'probe/1' OR probe_key IS NOT NULL, FALSE)
                ) COMMENT 'same-line comment; with (parentheses), commas, and -- dashes',
            CONSTRAINT
                ck_probe
                CHECK (
                    state = 'OK'
                )
            """;
        String numeric = "coalesce(`probe_kind` = 'probe/1' or `probe_key` is not null,0)";
        try (var data = fixture(true);
                var updateGen = data.prepareStatement(
                        "UPDATE catalog_fixture.columns SET generation_expression=?");
                var updateChk = data.prepareStatement(
                        "UPDATE catalog_fixture.check_constraints SET check_clause=?")) {
            updateGen.setString(1, numeric);
            updateGen.executeUpdate();
            updateChk.setString(1, "(state = 'OK')");
            updateChk.executeUpdate();
            ManagedSchemaCatalog.validateGeneratedColumns(
                    mariaDb(data, "MySQL", 1, 1), "ma_generated_probe", body);
            ManagedSchemaCatalog.validateChecks(data, "ma_operation", body);
        }

        // Canonical V1 DDL remains valid when arbitrary 4-space indentation is collapsed or tabs are used.
        // 正本の V1 DDL は、任意の 4 スペースインデントを詰めたりタブに置き換えたりしても有効である。
        String unindentedDdl = ManagedSchema.ddl().replaceAll("(?m)^    ", "\t");
        var statements = ManagedSchemaDdlParser.splitStatements(
                "CREATE TABLE ma_probe (id BIGINT COMMENT 'semi;colon') ENGINE=InnoDB;\n-- trailing\n");
        assertTrue(statements.size() == 1 && statements.getFirst().contains("semi;colon"));
        var parsedCanonical = ManagedSchemaDdlParser.parse(ManagedSchema.ddl());
        var parsedTabIndented = ManagedSchemaDdlParser.parse(unindentedDdl);
        org.junit.jupiter.api.Assertions.assertEquals(parsedCanonical, parsedTabIndented);
    }

    // 【補足】テストごとに独立した H2 インメモリ DB（名前に UUID を付けて衝突を防ぐ）を作り、
    // INFORMATION_SCHEMA の代わりとなる catalog_fixture.columns / table_constraints / check_constraints を用意する。
    // 生成列 is_probe_pending と CHECK 制約 ck_probe（state = 'OK'）を 1 件ずつ登録する。
    // enforcedColumn=true なら MySQL 8 系にある ENFORCED 列も作る（MariaDB には無い列）。
    // 戻り値は MySQL 8.4.11・strict モードに見せかけた Connection。
    private static Connection fixture(boolean enforcedColumn) throws SQLException {
        Connection data = DriverManager.getConnection("jdbc:h2:mem:catalog-" + UUID.randomUUID());
        try (var statement = data.createStatement()) {
            statement.execute("CREATE SCHEMA catalog_fixture");
            statement.execute("CREATE TABLE catalog_fixture.columns"
                    + " (column_name VARCHAR, generation_expression VARCHAR, table_schema VARCHAR, table_name VARCHAR)");
            statement.execute("INSERT INTO catalog_fixture.columns"
                    + " VALUES ('is_probe_pending',NULL,'PUBLIC','MA_GENERATED_PROBE')");
            statement.execute("CREATE TABLE catalog_fixture.table_constraints"
                    + " (constraint_name VARCHAR, constraint_schema VARCHAR, table_schema VARCHAR,"
                    + " table_name VARCHAR, constraint_type VARCHAR"
                    + (enforcedColumn ? ", enforced VARCHAR DEFAULT 'YES'" : "") + ")");
            statement.execute("CREATE TABLE catalog_fixture.check_constraints"
                    + " (constraint_name VARCHAR, constraint_schema VARCHAR, check_clause VARCHAR)");
            statement.execute("INSERT INTO catalog_fixture.table_constraints"
                    + " VALUES ('ck_probe','PUBLIC','PUBLIC','MA_OPERATION','CHECK'"
                    + (enforcedColumn ? ",'YES'" : "") + ")");
            statement.execute("INSERT INTO catalog_fixture.check_constraints"
                    + " VALUES ('ck_probe','PUBLIC','(state = ''OK'')')");
        }
        return adapted(data, "MySQL", "8.4.11", 1, 1, "STRICT_TRANS_TABLES");
    }

    // 【補足】MariaDB 10.11 に見せかけた Connection を返す。global/session は check_constraint_checks の値。
    private static Connection mariaDb(Connection data, String product, int global, int session) {
        return adapted(data, product, "10.11.18-MariaDB", global, session,
                "STRICT_TRANS_TABLES");
    }

    // 【補足】H2 の Connection を動的プロキシ（java.lang.reflect.Proxy）で包み、MySQL/MariaDB のように振る舞わせる。
    // - getMetaData(): 製品名とバージョンだけ差し替えたメタデータを返す
    // - prepareStatement(sql) の SQL を次のように書き換えてから H2 に渡す:
    //   * @@GLOBAL.sql_mode を読もうとしたら AssertionError（グローバル設定に依存しないことの保証）
    //   * SELECT @@SESSION.sql_mode → 指定した sessionMode を返す定数 SELECT
    //   * @@GLOBAL.check_constraint_checks → 指定した global/session を返す定数 SELECT
    //   * テーブルエンジン取得 → MA_TENANT_GUARD だけ MyISAM、他は InnoDB と返す SELECT
    //   * それ以外 → INFORMATION_SCHEMA の表名を catalog_fixture の模擬表に置換
    // - その他のメソッドは元の Connection にそのまま委譲する
    private static Connection adapted(Connection data, String product, String version,
            int global, int session, String sessionMode) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
                ManagedSchemaCatalogTest.class.getClassLoader(), new Class<?>[] {DatabaseMetaData.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "getDatabaseProductName" -> product;
                    case "getDatabaseProductVersion" -> version;
                    default -> invoke(method, data.getMetaData(), args);
                });
        return (Connection) Proxy.newProxyInstance(ManagedSchemaCatalogTest.class.getClassLoader(),
                new Class<?>[] {Connection.class}, (proxy, method, args) -> {
                    if ("getMetaData".equals(method.getName())) {
                        return metadata;
                    }
                    if ("prepareStatement".equals(method.getName())) {
                        String sql = (String) args[0];
                        if (sql.contains("@@GLOBAL.sql_mode")) {
                            throw new AssertionError("Schema admission must not require global SQL defaults");
                        } else if (sql.equals("SELECT @@SESSION.sql_mode")) {
                            args[0] = "SELECT '" + sessionMode + "'";
                        } else {
                            args[0] = sql.contains("@@GLOBAL.check_constraint_checks")
                                    ? "SELECT " + global + ", " + session
                                    : sql.startsWith("SELECT TABLE_NAME, ENGINE")
                                            ? "SELECT TABLE_NAME, CASE WHEN TABLE_NAME='MA_TENANT_GUARD'"
                                                    + " THEN 'MyISAM' ELSE 'InnoDB' END AS ENGINE FROM"
                                                    + " INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ?"
                                            : sql.replace("INFORMATION_SCHEMA.TABLE_CONSTRAINTS", "catalog_fixture.table_constraints")
                                            .replace("INFORMATION_SCHEMA.CHECK_CONSTRAINTS", "catalog_fixture.check_constraints")
                                            .replace("INFORMATION_SCHEMA.COLUMNS", "catalog_fixture.columns");
                        }
                    }
                    return invoke(method, data, args);
                });
    }

    // 【補足】リフレクション呼び出しで発生した例外は InvocationTargetException に包まれるため、
    // 中身（SQLException 等）を取り出して投げ直し、テストが本来の例外型で判定できるようにする。
    private static Object invoke(java.lang.reflect.Method method, Object target, Object[] args)
            throws Throwable {
        try {
            return method.invoke(target, args);
        } catch (InvocationTargetException error) {
            throw error.getCause();
        }
    }
}
