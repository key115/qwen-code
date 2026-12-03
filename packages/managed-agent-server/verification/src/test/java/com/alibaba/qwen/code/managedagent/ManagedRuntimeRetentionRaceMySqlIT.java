package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: ManagedRuntimeRetentionRaceTest（Runtime バインディングの掃除＝retention sweep と、
// 同時に参照を追加する書き込みとの競合を検証するテスト）を本物の MySQL で実行する結合テスト。
// H2 と MySQL（InnoDB）では行ロックやトランザクション分離の挙動が異なるため、競合条件は MySQL で確認する必要がある。
// 継承ではなく、DataSource を差し替えた匿名サブクラスのインスタンス（contract）を持ち、各テストを委譲で呼び出す。

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import javax.sql.DataSource;

import java.util.UUID;

class ManagedRuntimeRetentionRaceMySqlIT {
    private JdbcTemplate admin;
    private String schema;
    private ManagedRuntimeRetentionRaceTest contract;

    // 【補足】準備:
    // 1. -Dmysql.url が jdbc:mysql://ホスト/DB名[?オプション] の形かを正規表現で確認（違えば即失敗）。
    // 2. 管理用接続でランダム名のデータベース retention_race_<UUID> を CREATE する。
    // 3. URL の DB 名部分だけをその名前に置き換えた DataSource を作り、匿名サブクラスで dataSource() を上書きする
    //    （dataSource() はパッケージプライベートなので、同じパッケージのこのクラスから上書きできる）。
    @BeforeEach
    void setup() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "retention_race_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        var source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
        contract = new ManagedRuntimeRetentionRaceTest() {
            @Override
            DataSource dataSource() { return source; }
        };
    }

    // 【補足】@ParameterizedTest + @EnumSource: Reference 列挙の値ごとに同じテストを 1 回ずつ実行する（JUnit 5 のパラメータ化テスト）。
    // 掃除トランザクションの開始後にコミットされた参照も、掃除側が見落とさないことを確認する。
    @ParameterizedTest
    @EnumSource(ManagedRuntimeRetentionRaceTest.Reference.class)
    void seesReferencesCommittedAfterTheSweepTransactionStarted(ManagedRuntimeRetentionRaceTest.Reference reference) throws Exception {
        contract.seesReferencesCommittedAfterTheSweepTransactionStarted(reference);
    }

    // 【補足】掃除側が退役（retired）バインディングをロックした後は、書き込み側が宙に浮いた参照（dangling reference）を作れないことを確認する。
    @ParameterizedTest
    @EnumSource(ManagedRuntimeRetentionRaceTest.Reference.class)
    void writersCannotCreateDanglingReferencesAfterTheSweepLocksTheRetiredBinding(
            ManagedRuntimeRetentionRaceTest.Reference reference) throws Exception {
        contract.writersCannotCreateDanglingReferencesAfterTheSweepLocksTheRetiredBinding(reference);
    }

    // 【補足】テストごとに作ったデータベースを削除する（失敗時も実行される）。
    @AfterEach
    void removeTestSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }
}
