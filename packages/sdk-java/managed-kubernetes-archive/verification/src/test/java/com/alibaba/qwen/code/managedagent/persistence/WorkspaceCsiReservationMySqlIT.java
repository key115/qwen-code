package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

// 【補足】このファイルの役割: WorkspaceCsiReservationStoreTest のテストケースを、そのまま実際の MySQL 上で再実行する
// 結合テスト（IT = Integration Test。Maven Failsafe などで *IT として別実行される想定）。
// 親クラスは dataSource() で DB 接続を差し替えられるテンプレートメソッド構造になっており、
// 単体テスト側は組み込み DB（H2 等【推測】）、こちらは IsolatedManagedSchemaMySqlTestDatabase
// （テストごとに分離されたスキーマを MySQL に作るヘルパー。実体は
// packages/managed-agent-server/verification 側にある）を使う。
// 【補足】H2 などでは再現しない MySQL 固有のロック・トランザクション挙動まで確認するのが目的。
class WorkspaceCsiReservationMySqlIT extends WorkspaceCsiReservationStoreTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスのフックを上書きし、テストごとに新しい分離スキーマの MySQL を用意して返す。
    @Override
    protected DriverManagerDataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return (DriverManagerDataSource) database.source();
    }

    // 【補足】各テスト後に分離スキーマを破棄する。生成前に失敗した場合に備えて null チェックしている。
    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
