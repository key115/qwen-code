package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: AgentLockContractTest（H2 インメモリ DB で実行される単体テスト）の
// テストケースをそのまま継承し、接続先だけを実 MySQL に差し替えて同じ契約を検証する結合テスト（IT）。
// - 名前が *IT で終わるクラスは Maven の failsafe プラグイン（統合テスト用）で実行される想定。
// - 実 MySQL では H2 と行ロック（SELECT ... FOR UPDATE 等）の挙動が異なり得るため、
//   「ロックの取得順序・範囲」という契約が本番相当の DB でも守られることを確認するのが目的。
// - 接続情報はシステムプロパティ mysql.url / mysql.user で与える
//   （IsolatedManagedSchemaMySqlTestDatabase を参照）。
class AgentLockContractMySqlIT extends AgentLockContractTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスのテンプレートメソッド dataSource() をオーバーライドする。
    // テストごとに新しい専用 DB を作成し、StoreLockTrace（発行された SQL とロックを記録する
    // DataSource のラッパー）で包んで返す。trace は親クラスの protected フィールドで、
    // 親のテストが「どの行をどの順でロックしたか」を検証するのに使う。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        trace = new StoreLockTrace(database.source());
        return trace;
    }

    // 【補足】各テストの後に専用 DB を DROP する。これがないとテスト用 DB が MySQL 上に溜まり続ける。
    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
