package com.alibaba.qwen.code.managedagent.event;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.TestContext;
import org.springframework.test.context.TestExecutionListeners;
import org.springframework.test.context.support.AbstractTestExecutionListener;
import org.springframework.test.context.support.DirtiesContextTestExecutionListener;

// 【補足】このファイルの役割: EventTransportConsumerSqlTest（イベント転送のコンシューマが DB に記録する処理の SQL テスト）を、
// 本物の MySQL 上で再実行する統合テスト（IT）。親クラスのテストをそのまま継承し、接続先 DB だけを差し替える。
//   - @DynamicPropertySource: Spring コンテキスト起動前に、テスト専用 MySQL の URL 等を spring.datasource.* に設定する
//   - @DirtiesContext(AFTER_CLASS): このクラス終了後に Spring コンテキストを破棄し、他のテストに使い回させない
//   - OwnedDatabaseCleanup: クラス終了後にテスト用 DB を削除するリスナー（Spring 停止の後に動くよう順序を調整）
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@TestExecutionListeners(listeners = EventTransportConsumerMySqlIT.OwnedDatabaseCleanup.class,
        mergeMode = TestExecutionListeners.MergeMode.MERGE_WITH_DEFAULTS)
class EventTransportConsumerMySqlIT extends EventTransportConsumerSqlTest {
    private static IsolatedManagedSchemaMySqlTestDatabase database;

    @DynamicPropertySource
    static void nativeDatabase(DynamicPropertyRegistry registry) {
        database = new IsolatedManagedSchemaMySqlTestDatabase();
        var source = (DriverManagerDataSource) database.source();
        registry.add("spring.datasource.url", source::getUrl);
        registry.add("spring.datasource.username", source::getUsername);
        registry.add("spring.datasource.password", source::getPassword);
        registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
    }

    // 【補足】このクラス専用に作った MySQL テスト DB を、テストクラス終了後に close（削除）する TestExecutionListener。
    static class OwnedDatabaseCleanup extends AbstractTestExecutionListener {
        @Override
        public int getOrder() {
            // After-class listeners run in reverse order: stop Spring before dropping its database.
            // クラス終了後のリスナーは逆順に動く。データベースを削除する前に Spring を停止する。
            return DirtiesContextTestExecutionListener.ORDER - 1;
        }

        @Override
        public void afterTestClass(TestContext testContext) {
            if (database != null) {
                database.close();
            }
        }
    }
}
