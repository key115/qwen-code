package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: ExternalWorkspaceOwnershipTest（外部ワークスペースの所有権＝
// どのランタイム/操作が「保持者（holder）」としてワークスペースを握っているか、その取得・停止・
// 解放の整合性テスト）を継承し、
// 接続先を実 MySQL に差し替えて同じテストを再実行する結合テスト（IT）。
// テストロジックは親クラスにあり、ここは「DB の用意と後片付け」だけを担当する。
class ExternalWorkspaceOwnershipMySqlIT extends ExternalWorkspaceOwnershipTest {
    private IsolatedManagedSchemaMySqlTestDatabase mysql;

    // 【補足】テストごとに専用の MySQL データベースを作成して親クラスに渡す（@AfterEach で DROP）。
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
