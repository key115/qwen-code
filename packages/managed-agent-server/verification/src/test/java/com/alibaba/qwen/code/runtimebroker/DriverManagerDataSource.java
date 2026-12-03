package com.alibaba.qwen.code.runtimebroker;

import javax.sql.DataSource;

import java.io.PrintWriter;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.util.logging.Logger;

// 【補足】このファイルの役割: テスト用の最小限の javax.sql.DataSource 実装。
// 接続要求のたびに java.sql.DriverManager から新しい JDBC 接続を作るだけで、コネクションプールは持たない。
// Spring の同名クラス（org.springframework.jdbc.datasource.DriverManagerDataSource）に依存せずに、
// verification モジュールの MySQL 結合テスト（例: ManagedSchemaMySqlIT）から DataSource を渡すために使う。
// ログ出力・ログインタイムアウトの設定は DriverManager のグローバル設定にそのまま委譲している。
public final class DriverManagerDataSource implements DataSource {
    private final String url;
    private final String user;
    private final String password;

    public DriverManagerDataSource(String url, String user, String password) {
        this.url = url;
        this.user = user;
        this.password = password;
    }

    @Override
    public Connection getConnection() throws SQLException {
        return DriverManager.getConnection(url, user, password);
    }

    @Override
    public Connection getConnection(String username, String secret)
            throws SQLException {
        return DriverManager.getConnection(url, username, secret);
    }

    @Override
    public PrintWriter getLogWriter() throws SQLException {
        return DriverManager.getLogWriter();
    }

    @Override
    public void setLogWriter(PrintWriter writer) throws SQLException {
        DriverManager.setLogWriter(writer);
    }

    @Override
    public void setLoginTimeout(int seconds) throws SQLException {
        DriverManager.setLoginTimeout(seconds);
    }

    @Override
    public int getLoginTimeout() throws SQLException {
        return DriverManager.getLoginTimeout();
    }

    @Override
    public Logger getParentLogger() throws SQLFeatureNotSupportedException {
        return Logger.getLogger("java.sql");
    }

    @Override
    // 【補足】unwrap/isWrapperFor は JDBC のラッパー（Wrapper）インターフェースの要件。
    // この実装は何もラップしていないので、自分自身の型として扱える場合だけ成功する。
    public <T> T unwrap(Class<T> type) throws SQLException {
        if (type.isInstance(this)) {
            return type.cast(this);
        }
        throw new SQLException("DataSource does not wrap " + type.getName());
    }

    @Override
    public boolean isWrapperFor(Class<?> type) {
        return type.isInstance(this);
    }
}
