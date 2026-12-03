package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ExternalWorkspaceMaterializationTest（外部ワークスペースの
// 「実体化（materialization）」= DB 上のレコード群を作る処理のテスト）を継承し、
// 接続先を H2 から実 MySQL に差し替えて同じテストを再実行する結合テスト（IT）。
// H2 の MySQL 互換モードでは再現しない制約違反・ロック・トランザクションの差異を検出するのが目的。
// *IT クラスは Maven failsafe プラグインで、mysql.url / mysql.user を指定したときに実行される想定。
class ExternalWorkspaceMaterializationMySqlIT extends ExternalWorkspaceMaterializationTest {
    private IsolatedManagedSchemaMySqlTestDatabase mysql;

    // 【補足】親クラスが DB 接続を取得するフック。テストごとに専用 DB を新規作成して返す。
    @Override
    DataSource source() {
        mysql = new IsolatedManagedSchemaMySqlTestDatabase();
        return mysql.source();
    }

    @AfterEach
    void closeDatabase() {
        if (mysql != null) {
            mysql.close();
        }
    }
}
