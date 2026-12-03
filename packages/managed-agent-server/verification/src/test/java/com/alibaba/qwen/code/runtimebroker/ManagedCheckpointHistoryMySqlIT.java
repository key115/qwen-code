package com.alibaba.qwen.code.runtimebroker;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.runtimebroker.persistence.ManagedCheckpointHistorySqlTest;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: チェックポイント履歴の SQL テスト（persistence/ManagedCheckpointHistorySqlTest）を
// 実 MySQL 上で実行する統合テスト（IT = Integration Test。Maven の failsafe で通常の単体テストとは別に走る）。
// テスト本体は親クラスにあり、ここでは dataSource() をオーバーライドして接続先だけを MySQL に差し替える
// （Template Method パターン）。親クラスのデフォルトは H2 などの軽量 DB で動く。
class ManagedCheckpointHistoryMySqlIT extends ManagedCheckpointHistorySqlTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】テストごとに専用データベースを CREATE DATABASE で新規作成し、その DataSource を返す。
    // 他のテストと同じ DB を共有しないので、データの混入や順序依存が起きない。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】テスト終了後に専用データベースを DROP する（close() 内）。作成前に失敗した場合は null なので何もしない。
    @AfterEach
    void removeOwnedDatabase() {
        if (database != null) {
            database.close();
        }
    }
}
