package com.alibaba.qwen.code.managedagent;

import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.util.UUID;

/**
 * Runs the shared H5 channel persistence contract against the Flyway schema
 * on H2 in MySQL mode; a MySQL gate runs the same contract elsewhere.
 *
 * 共有の H5 チャネル永続化契約を H2 の MySQL モードで Flyway スキーマに対して実行する。
 * 別の MySQL ゲートでも同じ契約を実行する。
 */
class ManagedChannelJdbcContractTest {
    @Test
    void channelPersistenceKeepsItsContractOnTheFlywaySchema()
            throws Exception {
        JdbcDataSource dataSource = new JdbcDataSource();
        dataSource.setURL("jdbc:h2:mem:channel-contract-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure().dataSource(dataSource)
                .locations(com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.FLYWAY_LOCATION).load().migrate();
        // tenant_id is VARCHAR(36) and the contract appends suffixes up to
        // "-delivery-pages" (15 chars), so the namespacing prefix must stay
        // short enough that every tenant it builds fits the column budget.
        // tenant_id は VARCHAR(36) で、契約テストが付ける接尾辞は最長で -delivery-pages の 15
        // 文字となる。生成するすべてのテナント名が列に収まるよう、名前空間を表す接頭辞は短く保つ。
        ManagedChannelJdbcContract.verify(dataSource,
                "h2-" + UUID.randomUUID().toString().substring(0, 8));
    }
}
