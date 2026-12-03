package com.alibaba.qwen.code.runtimebroker;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositoryContract;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.util.UUID;

// 【補足】このファイルの役割: Runtime Broker の JDBC リポジトリ（永続化層）を、組み込み DB の H2 を
// MySQL 互換モードで動かして検証する単体テスト。
// - 検証項目の本体は persistence/JdbcRepositoryContract.verify() にまとまっており、ここでは H2 を渡すだけ。
//   同じ契約テストを実 MySQL でも流せるよう、DB 依存部分（DataSource の作り方）だけを差し替える構成。
// - もう 1 件は、ManagedSchema.initialize() が「古い（レガシー）テーブルが既にある DB」を
//   勝手に作り変えずに拒否することを確認する安全性テスト。
class JdbcRepositoryTest {
    // 【補足】リポジトリ群の契約（保存→別インスタンスで読み直しても同じ値が得られる、不正値は拒否する等）を
    // H2 上で一括検証する。第 2 引数 "h2" は ID 等の接頭辞で、他 DB での実行結果と衝突させないためのもの。
    @Test
    void repositoriesPreserveTheirContractsAcrossInstances()
            throws Exception {
        JdbcRepositoryContract.verify(dataSource(), "h2");
    }

    // 【補足】旧スキーマのテーブル（qwen_runtime_binding）が既に存在する DB に対して初期化を呼ぶと、
    // IllegalStateException で拒否され、既存の行も一切変更されないことを確認する。
    // 無いと困ること: 初期化処理が旧テーブルを DROP/ALTER してしまうと、本番データを黙って壊す恐れがある。
    // 手順: (1) 旧テーブルと 1 行を作る → (2) 初期化が例外になる → (3) 行が 'original' の 1 行のまま残っている。
    @Test
    void freshInitializerRefusesLegacyTablesWithoutChangingExistingRows() throws Exception {
        DataSource source = dataSource();
        // 【補足】try-with-resources（Java 7 以降の構文）で Connection/Statement を確実に close する。
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE TABLE qwen_runtime_binding (binding_id VARCHAR(128) PRIMARY KEY)");
            statement.execute("INSERT INTO qwen_runtime_binding VALUES ('original')");
        }
        org.junit.jupiter.api.Assertions.assertThrows(IllegalStateException.class,
                () -> com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source));
        try (var connection = source.getConnection(); var statement = connection.createStatement();
                var rows = statement.executeQuery("SELECT binding_id FROM qwen_runtime_binding")) {
            org.junit.jupiter.api.Assertions.assertTrue(rows.next());
            org.junit.jupiter.api.Assertions.assertEquals("original", rows.getString(1));
            org.junit.jupiter.api.Assertions.assertFalse(rows.next());
        }
    }

    // 【補足】テストごとに独立したインメモリ H2 DB を作る。
    // - URL に UUID を入れるので、テスト間で DB が共有されず状態が混ざらない。
    // - MODE=MySQL: 本番の MySQL に近い SQL 方言で動かす。
    // - DB_CLOSE_DELAY=-1: 最後の接続を閉じても DB を破棄しない（接続を開き直して中身を確認するため）。
    // - DATABASE_TO_LOWER=TRUE: 識別子を小文字扱いにし、MySQL と同じテーブル名で参照できるようにする。
    private static DataSource dataSource() {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:runtime-broker-"
                + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return dataSource;
    }
}
