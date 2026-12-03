package com.alibaba.qwen.code.managedagent.contracts.persistence;
import com.alibaba.qwen.code.managedagent.persistence.ExternalStorageRegistrationTest;
import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: 外部ストレージ登録のテスト（verification/.../persistence/ExternalStorageRegistrationTest、
// 既定は H2 などで実行）を、本物の MySQL 上でもう一度実行する統合テスト（IT = Integration Test。Maven failsafe で実行）。
// 親クラスのテストメソッドをそのまま継承し、DataSource の取得先だけを差し替える。
// H2 と MySQL で SQL の挙動が異なる部分（ロック、型、制約など）の違いを検出するのが目的。
class ExternalStorageRegistrationMySqlIT extends ExternalStorageRegistrationTest {
    private IsolatedManagedSchemaMySqlTestDatabase mysql;

    // 【補足】親クラスの setUp() から呼ばれる。テストごとに独立したスキーマを持つ MySQL テスト DB を用意して返す。
    @Override
    public DataSource source() {
        mysql = new IsolatedManagedSchemaMySqlTestDatabase();
        return mysql.source();
    }

    // 【補足】各テスト後に、作った分離スキーマ（テスト用 DB）を破棄して後片付けする。
    @AfterEach
    void closeDatabase() {
        if (mysql != null) {
            mysql.close();
        }
    }
}
