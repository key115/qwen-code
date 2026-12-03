package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: 親クラス ManagedArtifactApiIntegrationTest のテスト群（ツール詳細・
// 成果物 API の結合テスト）を、H2 ではなく実際の MySQL（InnoDB）上でそのまま再実行するための IT。
// Java の継承を使い、dataSource() だけを差し替えることでテスト本体を重複させずに DB だけ切り替えている。
// クラス名末尾の "IT" は Maven Failsafe で実行される統合テスト（Integration Test）の命名規約で、
// MySQL が用意された環境（README のテストプロファイル参照）でのみ動く。
class ManagedToolDetailsMySqlIT extends ManagedArtifactApiIntegrationTest {
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】テストごとに専用スキーマを持つ使い捨て MySQL DB を作り、親クラスへ渡す。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】各テスト後に使い捨て DB を破棄する。dataSource() が呼ばれる前に失敗した場合に備えて null を確認する。
    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }
}
