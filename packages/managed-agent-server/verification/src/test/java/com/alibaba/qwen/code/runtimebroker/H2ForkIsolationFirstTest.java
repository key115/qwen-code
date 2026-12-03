package com.alibaba.qwen.code.runtimebroker;

import org.junit.jupiter.api.Test;

import java.sql.DriverManager;
import java.sql.SQLException;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

// 【補足】このファイルの役割: Maven Surefire が「テストクラスごとに別の JVM（fork）」で
// テストを実行していることを確かめる番兵テスト。H2ForkIsolationSecondTest と対になっており、中身は同一。
// 仕組み:
//   1. 両クラスとも同じ名前のインメモリ H2 DB（jdbc:h2:mem:test-class-isolation）に接続する。
//      DB_CLOSE_DELAY=-1 なので、同じ JVM 内なら接続を閉じても DB（とテーブル）は残り続ける。
//   2. まず CLASS_OWNER テーブルが「無い」ことを確認し、その後に自分で作成する。
//   3. もし 2 つのクラスが同じ JVM で動いていれば、後に走った方が先の方の作ったテーブルを見つけて失敗する。
// これにより、H2 を使う他のテストがクラス間で DB 状態を共有して汚染し合っていないことを保証する
// （verification/pom.xml の reuseForks=false 設定が前提）。
class H2ForkIsolationFirstTest {
    @Test
    void startsWithoutAnotherTestClassCatalog() throws SQLException {
        // 【補足】surefire.test.class.path は Surefire 経由で起動されたときだけ設定されるシステムプロパティ。
        // IDE から単体実行した場合は fork 境界がないので、検証自体をスキップ（assumeTrue）する。
        // ただし CI（GITHUB_ACTIONS=true）では Surefire 以外での実行を許さず、失敗させて見逃しを防ぐ。
        boolean surefire = System.getProperty("surefire.test.class.path") != null;
        if ("true".equals(System.getenv("GITHUB_ACTIONS"))) {
            assertTrue(surefire, "CI must run the H2 fork-isolation check through Surefire");
        }
        assumeTrue(surefire, "This checks Maven's test-class fork boundary");
        try (var connection = DriverManager.getConnection(
                "jdbc:h2:mem:test-class-isolation;DB_CLOSE_DELAY=-1")) {
            try (var tables = connection.getMetaData().getTables(null, "PUBLIC", "CLASS_OWNER", null)) {
                assertFalse(tables.next(), "Another test class retained its H2 catalog in this JVM");
            }
            try (var statement = connection.createStatement()) {
                statement.execute("CREATE TABLE class_owner (id INTEGER PRIMARY KEY)");
            }
        }
    }
}
