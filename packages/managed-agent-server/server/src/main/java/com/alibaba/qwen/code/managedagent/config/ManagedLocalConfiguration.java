package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.druid.pool.DruidDataSource;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.autoconfigure.web.ServerProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.core.env.Environment;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Set;

// 【補足】このファイルの役割: 開発者の PC 1 台で Managed Agent サーバーを動かす
// 「managed-local」プロファイル専用の設定。MySQL の代わりに、ファイルベースの
// H2 データベース（MySQL 互換モード）を使う managedAgentDataSource を定義する。
// ManagedAgentServerApplication.java が @Import しており、通常（!managed-local）時は
// 同ファイルの standaloneDataSource() が代わりに使われる。
// ローカル実行でも安全側に倒すため、DataSource を作る前に次をすべて検証し、1 つでも
// 満たさなければ起動を失敗させる:
// 1. データディレクトリが「絶対パス・シンボリックリンクなし・本人所有・権限 700」である
// 2. JDBC URL がこのディレクトリ専用の H2 ファイル DB を指している（H2 Web コンソールは無効）
// 3. 待ち受けアドレスや Harness / Session Store の URL がすべてループバック（127.0.0.1 等）
// 4. 署名認証（signed）・ローカルプロセス実行・SSH 無効など、ローカル用の構成になっている
// 5. database / runtime / workspaces / legacy のサブディレクトリを 700 で用意する
// 目的は、同じマシンの他ユーザーやネットワーク越しにデータ・API を触られないようにすること。
@Configuration
@Profile("managed-local")
public class ManagedLocalConfiguration {
    @Bean(name = "managedAgentDataSource", destroyMethod = "close")
    DruidDataSource managedLocalDataSource(DataSourceProperties source,
            ServerProperties server, ManagedAgentProperties properties,
            Environment environment) throws IOException {
        Path directory = Path.of(environment.getRequiredProperty(
                "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY"));
        requirePrivateDirectory(directory);
        // 【補足】H2 の JDBC URL では ';' がオプション区切りなので、パスに含まれると
        // URL に任意のオプションを注入できてしまう。それを防ぐため拒否する。
        if (directory.toString().contains(";")) {
            throw new IllegalStateException("Managed local data directory cannot contain ';'");
        }
        if (!jdbcUrl(directory).equals(source.getUrl())) {
            throw new IllegalStateException("Managed local requires its private file H2 database");
        }
        if (environment.getProperty("spring.h2.console.enabled", Boolean.class, false)) {
            throw new IllegalStateException("Managed local does not expose an H2 Web console");
        }
        if (server.getAddress() == null || !server.getAddress().isLoopbackAddress()
                || !BrokerSecurity.isLoopback(properties.getInternalServer().getAddress())) {
            throw new IllegalStateException("Managed local listeners must use loopback addresses");
        }
        requireLoopbackUrl(properties.getHarness().getBaseUrl());
        requireLoopbackUrl(properties.getSessionStore().getBaseUrl());
        var broker = properties.getRuntimeBroker();
        if (!"signed".equals(properties.getAuth().getMode())
                || !"local-process".equals(broker.getProvisioner())
                || !broker.isDurableLocalProcess() || !broker.isVerifiedWorkspaceRecoveryEnabled()
                || broker.getSsh().isEnabled() || !broker.getSsh().getNodes().isEmpty()
                || !broker.getWorkspaceMounts().isEmpty()
                || !directory.resolve("runtime").toString().equals(broker.getStateDirectory())
                || !directory.resolve("legacy").toString().equals(broker.getWorkspaceCwd())
                || !directory.resolve("workspaces").toString().equals(broker.getWorkspaceCreationRoot())) {
            throw new IllegalStateException("Managed local requires signed authentication and private local Workspaces");
        }
        // 【補足】サブディレクトリを所有者のみ（rwx------）の権限で作成し、既存なら権限を検証する。
        // その後、DB ファイルがシンボリックリンクにすり替えられていないことも確認する。
        for (String name : new String[] {"database", "runtime", "workspaces", "legacy"}) {
            Path child = directory.resolve(name);
            if (!Files.exists(child, LinkOption.NOFOLLOW_LINKS)) {
                Files.createDirectory(child, PosixFilePermissions.asFileAttribute(
                        PosixFilePermissions.fromString("rwx------")));
            }
            requirePrivateDirectory(child);
        }
        try (var files = Files.list(directory.resolve("database"))) {
            if (files.anyMatch(Files::isSymbolicLink)) {
                throw new IllegalStateException("Managed local database files cannot be symbolic links");
            }
        }
        DruidDataSource dataSource = new DruidDataSource();
        dataSource.setDriverClassName("org.h2.Driver");
        dataSource.setUrl(source.getUrl());
        dataSource.setUsername(source.getUsername());
        dataSource.setPassword(source.getPassword());
        dataSource.setInitialSize(1);
        dataSource.setMinIdle(1);
        dataSource.setMaxActive(20);
        dataSource.setMaxWait(30_000);
        dataSource.setKeepAlive(true);
        dataSource.setValidationQuery("SELECT 1");
        return dataSource;
    }

    // 【補足】期待する H2 の JDBC URL を組み立てる。MODE=MySQL で MySQL 互換 SQL を使い、
    // DATABASE_TO_LOWER で識別子を小文字に揃え、DB_CLOSE_ON_EXIT=FALSE で終了処理を
    // Spring 側に任せ、WRITE_DELAY=0 で書き込みを即時ディスクに反映する。
    static String jdbcUrl(Path directory) {
        return "jdbc:h2:file:" + directory.resolve("database/managed")
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_ON_EXIT=FALSE;WRITE_DELAY=0";
    }

    // 【補足】「正規化済みの絶対パス（toRealPath と一致＝シンボリックリンクを含まない）」
    // 「実在するディレクトリ」「実行ユーザー本人の所有」「パーミッション 700」をすべて満たすか検査する。
    private static void requirePrivateDirectory(Path directory) throws IOException {
        if (!directory.isAbsolute() || !directory.equals(directory.toRealPath())
                || !Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)
                || !Files.getOwner(directory).getName().equals(System.getProperty("user.name"))
                || !Files.getPosixFilePermissions(directory).equals(
                        PosixFilePermissions.fromString("rwx------"))) {
            throw new IllegalStateException("Managed local data directories must be canonical owner-only directories");
        }
    }

    // 【補足】URL が「http://（127.0.0.1 | localhost | [::1]）:ポート」だけで構成されているか検査する。
    // ユーザー情報・クエリ・フラグメント・パス付きの URL は、意図しない宛先や混乱の元になるので拒否する。
    private static void requireLoopbackUrl(String value) {
        URI uri = URI.create(value);
        if (!"http".equals(uri.getScheme())
                || uri.getHost() == null
                || !Set.of("127.0.0.1", "localhost", "[::1]").contains(uri.getHost())
                || uri.getPort() < 1 || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null
                || !(uri.getPath().isEmpty() || "/".equals(uri.getPath()))) {
            throw new IllegalStateException("Managed local service URLs must use loopback HTTP endpoints");
        }
    }
}
