package com.alibaba.qwen.code.managedagent;

import org.assertj.core.api.ThrowableAssert.ThrowingCallable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtensionContext;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.NullSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HostedMySqlIsolationExtension（テストクラス開始前に ma_* テーブルを TRUNCATE する
// JUnit 拡張）の安全装置と後片付けを、実 DB なしで検証する単体テスト。
// - 設定スイッチが無い / @Nested クラスのときは何もしないこと
// - URL・ユーザーが不正なら DB に触る前に拒否すること
// - TRUNCATE や外部キー検査の復元が失敗しても、どの例外を表に出すかとリソースのクローズ順が正しいこと
// mysql.url / mysql.user はシステムプロパティ（JVM 全体で共有されるグローバル値）なので、
// withMysql() で一時的に差し替え、必ず元に戻す。
class HostedMySqlIsolationExtensionTest {
    // Valid shape, closed port: a guard that fails to return reaches
    // DriverManager and throws instead of silently truncating a live catalog.
    // 形式は正しく、閉じたポートを使う。ガードが早期に戻らなくても DriverManager で例外となり、
    // 稼働中のカタログを誤って消去しないようにする。
    private static final String UNREACHABLE_URL =
            "jdbc:mysql://127.0.0.1:1/unreachable?connectTimeout=500&socketTimeout=500";
    private static final String REQUIRED =
            "Hosted isolation requires a disposable mysql.url and mysql.user";

    // 【補足】拡張は自動検出で全テストに付くが、qwen.hosted.mysql.isolation が無ければ何もしないことを確認する。
    // モックの getConfigurationParameter() は既定で null ではなく Optional.empty() を返す（Mockito の既定値）。
    @Test
    void remainsInactiveWhenOnlyServiceDiscoveryIsEnabled() throws Throwable {
        var context = mock(ExtensionContext.class);
        withMysql(UNREACHABLE_URL, "unreachable", () ->
                assertThatCode(() -> new HostedMySqlIsolationExtension().beforeAll(context))
                        .doesNotThrowAnyException());
    }

    // 【補足】親コンテキストにテストクラスがある（= @Nested の内側）場合、有効でも DB に接続しないことを確認する。
    // 接続しようとすれば到達不能 URL で例外になるので、「例外なし」で早期 return を証明できる。
    @Test
    void nestedClassSetupDoesNotRequireOrClearTheDatabase() throws Throwable {
        var context = mock(ExtensionContext.class);
        var parent = mock(ExtensionContext.class);
        when(context.getConfigurationParameter(HostedMySqlIsolationExtension.ENABLED))
                .thenReturn(Optional.of("true"));
        when(context.getParent()).thenReturn(Optional.of(parent));
        when(parent.getTestClass()).thenReturn(Optional.of(getClass()));
        withMysql(UNREACHABLE_URL, "unreachable", () ->
                assertThatCode(() -> new HostedMySqlIsolationExtension().beforeAll(context))
                        .doesNotThrowAnyException());
    }

    // 【補足】URL が無い・H2・"jdbc:mysql:replication:" のように "jdbc:mysql://" で始まらない場合は
    // 接続前に IllegalArgumentException で拒否することを、パラメーター化テストでまとめて確認する。
    @ParameterizedTest
    @NullSource
    @ValueSource(strings = {
            "jdbc:h2:mem:hosted-isolation",
            "jdbc:mysql:replication://127.0.0.1:1/unreachable"})
    void refusesMissingOrNonMySqlUrlWhenEnabled(String url) throws Throwable {
        var context = enabledContext();
        withMysql(url, "root", () ->
                assertThatThrownBy(() -> new HostedMySqlIsolationExtension().beforeAll(context))
                        .isInstanceOf(IllegalArgumentException.class)
                        .hasMessage(REQUIRED));
    }

    // 【補足】URL が正しくても mysql.user が無ければ同じく拒否することを確認する。
    @Test
    void refusesMissingUserWhenEnabled() throws Throwable {
        var context = enabledContext();
        withMysql(UNREACHABLE_URL, null, () ->
                assertThatThrownBy(() -> new HostedMySqlIsolationExtension().beforeAll(context))
                        .isInstanceOf(IllegalArgumentException.class)
                        .hasMessage(REQUIRED));
    }

    @ParameterizedTest(name = "truncateFails={0}, restoreFails={1}")
    @CsvSource({"true, true", "true, false", "false, true", "false, false"})
    void preservesCleanupFailureAndClosesResources(boolean truncateFails, boolean restoreFails)
            throws Throwable {
        // 【補足】TRUNCATE 失敗 / 復元（SET FOREIGN_KEY_CHECKS = 1）失敗の 4 通りの組み合わせで、
        // 1. TRUNCATE が失敗したら、その例外がそのまま投げられ、復元の失敗は suppressed（付随例外）に入る
        // 2. 復元だけ失敗したら、その例外が投げられる
        // 3. どちらも成功なら例外なし
        // を検証し、さらにどの場合でも ResultSet → Statement → Connection が正しい順で close されることを確かめる。
        // JDBC の各オブジェクトは Mockito のモックで、DriverManager.getConnection() は mockStatic で差し替える。
        // sql_mode の問い合わせ（modeQuery / modes）は ManagedSchema.requireApplicationCatalog() 内の確認に応答するためのもの。
        // テーブル一覧には ma_sessions と unrelated_table を返し、ma_ で始まるものだけが TRUNCATE されることも確認する。
        var connection = mock(Connection.class);
        var metadata = mock(DatabaseMetaData.class);
        var modeQuery = mock(PreparedStatement.class);
        var modes = mock(ResultSet.class);
        var tables = mock(Statement.class);
        var cleanup = mock(Statement.class);
        var rows = mock(ResultSet.class);
        when(connection.getMetaData()).thenReturn(metadata);
        when(metadata.getDatabaseProductName()).thenReturn("MySQL");
        when(connection.getCatalog()).thenReturn("hosted_isolation_test");
        when(connection.prepareStatement("SELECT @@SESSION.sql_mode"))
                .thenReturn(modeQuery);
        when(modeQuery.executeQuery()).thenReturn(modes);
        when(modes.next()).thenReturn(true, false);
        when(modes.getString(1)).thenReturn("STRICT_TRANS_TABLES");
        when(connection.createStatement()).thenReturn(tables, cleanup);
        when(tables.executeQuery(anyString())).thenReturn(rows);
        when(rows.next()).thenReturn(true, true, false);
        when(rows.getString(1)).thenReturn("ma_sessions", "unrelated_table");
        var truncateFailure = new SQLException("truncate failed", "42000", 1234);
        var restoreFailure = new SQLException("restore failed", "08000", 5678);
        if (truncateFails) {
            when(cleanup.execute("TRUNCATE TABLE `ma_sessions`")).thenThrow(truncateFailure);
        }
        if (restoreFails) {
            when(cleanup.execute("SET FOREIGN_KEY_CHECKS = 1")).thenThrow(restoreFailure);
        }

        withMysql(UNREACHABLE_URL, "unreachable", () -> {
            try (var drivers = mockStatic(DriverManager.class)) {
                drivers.when(() -> DriverManager.getConnection(UNREACHABLE_URL,
                        "unreachable", System.getProperty("mysql.password", "")))
                        .thenReturn(connection);

                Throwable failure = catchThrowable(() ->
                        new HostedMySqlIsolationExtension().beforeAll(enabledContext()));

                if (truncateFails) {
                    assertThat(failure).isSameAs(truncateFailure);
                    assertThat(failure.getSuppressed()).containsExactly(
                            restoreFails ? new Throwable[] {restoreFailure} : new Throwable[0]);
                } else if (restoreFails) {
                    assertThat(failure).isSameAs(restoreFailure);
                    assertThat(failure.getSuppressed()).isEmpty();
                } else {
                    assertThat(failure).isNull();
                }
                drivers.verify(() -> DriverManager.getConnection(UNREACHABLE_URL,
                        "unreachable", System.getProperty("mysql.password", "")));
                drivers.verifyNoMoreInteractions();
            }
        });

        var order = inOrder(modes, modeQuery, rows, tables, cleanup, connection);
        order.verify(modes).close();
        order.verify(modeQuery).close();
        order.verify(rows).close();
        order.verify(tables).close();
        order.verify(cleanup).execute("SET FOREIGN_KEY_CHECKS = 0");
        order.verify(cleanup).execute("TRUNCATE TABLE `ma_sessions`");
        order.verify(cleanup).execute("SET FOREIGN_KEY_CHECKS = 1");
        order.verify(cleanup).close();
        order.verify(connection).close();
        verify(connection, times(2)).createStatement();
        verifyNoMoreInteractions(cleanup);
    }

    private static ExtensionContext enabledContext() {
        var context = mock(ExtensionContext.class);
        when(context.getConfigurationParameter(HostedMySqlIsolationExtension.ENABLED))
                .thenReturn(Optional.of("true"));
        return context;
    }

    // 【補足】mysql.url / mysql.user を指定値（null なら削除）に差し替えて body を実行し、finally で元に戻すヘルパー。
    private static void withMysql(String url, String user, ThrowingCallable body) throws Throwable {
        String originalUrl = System.getProperty("mysql.url");
        String originalUser = System.getProperty("mysql.user");
        try {
            setOrClear("mysql.url", url);
            setOrClear("mysql.user", user);
            body.call();
        } finally {
            setOrClear("mysql.url", originalUrl);
            setOrClear("mysql.user", originalUser);
        }
    }

    private static void setOrClear(String key, String value) {
        if (value == null) {
            System.clearProperty(key);
        } else {
            System.setProperty(key, value);
        }
    }
}
