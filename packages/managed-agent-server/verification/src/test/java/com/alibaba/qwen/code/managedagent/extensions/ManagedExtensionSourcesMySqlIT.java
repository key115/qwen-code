package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

// 【補足】このファイルの役割: ManagedExtensionPackageServiceTest の全テストを、本物の MySQL 上で再実行する結合テスト（IT）。
// 親クラスの dataSource() をオーバーライドし、テストごとに隔離されたスキーマ（IsolatedManagedSchemaMySqlTestDatabase）を
// 用意して返すだけで、テスト本体は親クラスのものをそのまま継承する（JUnit 5 は継承した @Test も実行する）。
// 親クラスのデフォルトはインメモリの H2 データベースなので、MySQL 固有の SQL 方言や制約の挙動差をここで検出する。
// ファイル名末尾の IT は Maven Failsafe で実行される結合テストの命名規約。
class ManagedExtensionSourcesMySqlIT extends ManagedExtensionPackageServiceTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    @Override
    protected javax.sql.DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】各テスト後に隔離スキーマを破棄し、テスト間でデータが混ざらないようにする。
    @AfterEach
    void closeDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
