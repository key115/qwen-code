package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.AfterEach;

import javax.sql.DataSource;

// 【補足】このファイルの役割: HarnessEventIngestTest（Harness から届くイベントを DB に取り込む
// HarnessEventIngest のテスト）を、H2 インメモリ DB ではなく本物の MySQL で再実行する結合テスト（IT）。
// 親クラスのテストメソッドをすべて継承し、DB の接続先を返す dataSource() だけを上書きする
// （テンプレートメソッドパターン）。H2 の MySQL 互換モードでは再現しないロック・照合順序・SQL 方言の
// 差を検出するのが目的。
// 実行には -Dmysql.url / -Dmysql.user（必要なら -Dmysql.password）のシステムプロパティが必要。
// ファイル名末尾の IT は、Maven では通常の単体テスト（surefire）ではなく結合テスト（maven-failsafe-plugin、
// verification/pom.xml 参照）として実行される命名規約。
class HarnessEventIngestMySqlIT extends HarnessEventIngestTest {
    // 【補足】テストごとに作る使い捨ての MySQL データベース。テスト同士が干渉しないよう、ランダムな名前の
    // スキーマを毎回 CREATE DATABASE する（IsolatedManagedSchemaMySqlTestDatabase のコンストラクタ参照）。
    private IsolatedManagedSchemaMySqlTestDatabase database;

    // 【補足】親クラスの @BeforeEach setUp() から呼ばれる。分離した MySQL データベースを作り、その
    // DataSource を返す。スキーマの初期化（ManagedSchema.initialize）は親の setUp() 側で行う。
    @Override
    protected DataSource dataSource() {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        return database.source();
    }

    // 【補足】各テストの後に使い捨てデータベースを片付ける（close() が DROP DATABASE する）。
    // dataSource() が呼ばれる前に失敗した場合に備え、null チェックしている。
    @AfterEach
    void cleanup() {
        if (database != null) {
            database.close();
        }
    }
}
