package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: コネクションプール（Druid）の最大接続数を 1 にした状態で、
// メッセージページの読み取りやツール出力の読み取りリース（ma_read_lease）の更新が「2 本目の接続を借りに行かない」
// ことを検証する。読み取りトランザクションの中で別接続を要求すると、プール枯渇でデッドロック（待ち続けて
// maxWait でタイムアウト）するため、その回帰を防ぐテスト。
class ManagedSnapshotPoolTest {
    private DruidDataSource source;
    private ManagedSchemaJdbcTemplate jdbc;

    // 【補足】H2（MySQL 互換）に Druid プールをかぶせ、maxActive=1（同時に貸し出せる接続は 1 本）にする。
    @BeforeEach
    void setup() throws Exception {
        source = new DruidDataSource();
        source.setUrl("jdbc:h2:mem:snapshot-pool-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        source.setMaxActive(1);
        // Creating the first connection runs the schema DDL, which can exceed a
        // short lease on a loaded runner and fails setup with
        // "Fresh Managed schema initialization failed".
        // 最初の接続の作成時にスキーマの DDL が実行される。負荷の高い環境では短いリース期間を超え、
        // 「Fresh Managed schema initialization failed」でセットアップが失敗しうる。
        source.setMaxWait(3_000L);
        source.setInitialSize(1);
        source.init();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, gmt_create, gmt_modified) VALUES ('tenant', 'session', 'qwen-code', 0, 0)");
        jdbc.update("INSERT INTO ma_event_stream (tenant_id, session_id, stream_kind, stream_id, last_sequence, covered_sequence, gmt_modified) VALUES ('tenant', 'session', 'SESSION', '', 1, 1, 0)");
    }

    @AfterEach
    void close() {
        source.close();
    }

    // 【補足】読み取り専用・REPEATABLE READ のトランザクション内で findMessagePage を呼んでも 1 接続で完結し、
    // 読み取りリースも残らない（ma_read_lease が 0 件）ことを確認する。
    @Test
    void readsMessagePagesWithOneConnection() {
        jdbc.update("INSERT INTO ma_message (tenant_id,session_id,item_id,turn_id,item_type,item_role,item_status,attributes_json,"
                + "first_sequence,last_sequence,gmt_create,gmt_modified,parts_json)"
                + " VALUES ('tenant','session','item','turn','message','assistant','completed','{}',1,1,0,0,'[]')");
        var store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(),
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var view = new TransactionTemplate(new DataSourceTransactionManager(source));
        view.setReadOnly(true);
        view.setIsolationLevel(org.springframework.transaction.TransactionDefinition.ISOLATION_REPEATABLE_READ);
        assertThat(view.execute(status -> store.findMessagePage("tenant", "session", null, 20, true)).items())
                .singleElement().satisfies(item -> assertThat(item.itemId()).isEqualTo("item"));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease", Integer.class)).isZero();
    }

    // 【補足】トランザクション外でのセッション検索（findSession / findSessionById）も 1 接続で完了することを確認する。
    @Test
    void readsSessionAndStreamCountersWithOneConnection() {
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        assertThat(store.findSession("tenant", "session").orElseThrow().lastSequence()).isEqualTo(1);
        assertThat(store.findSessionById("session")).isPresent();
    }

    // 【補足】ToolPublicationRetentionStore.read() で取った読み取りリースについて:
    // - 読み取りビュー（トランザクション）の中の checkReadView() はリースを延長しない（延長には書き込み用の接続が要るため、
    //   中で借りるとプール枯渇になる）→ expires_at は変わらない。
    // - トランザクションの外で check() を呼ぶと延長され、expires_at が deadline より大きくなる。
    @Test
    void renewsBeforeReturningFromAReadViewWithoutBorrowingInsideIt() {
        var manager = new DataSourceTransactionManager(source);
        var retention = new ToolPublicationRetentionStore(jdbc, manager);
        try (var lease = retention.read("tenant", "session")) {
            long deadline = ToolPublicationRetentionStore.now(jdbc) + 60_000;
            jdbc.update("UPDATE ma_read_lease SET expires_at = ?", deadline);
            var view = new TransactionTemplate(manager);
            view.setReadOnly(true);
            view.executeWithoutResult(status -> {
                lease.checkReadView();
                assertThat(jdbc.queryForObject("SELECT expires_at FROM ma_read_lease", Long.class))
                        .isEqualTo(deadline);
            });
            lease.check();
            assertThat(jdbc.queryForObject("SELECT expires_at FROM ma_read_lease", Long.class))
                    .isGreaterThan(deadline);
        }
    }

    // 【補足】期限切れ（expires_at=0）のリースは読み取りビュー内で延長されず、tool_output_read_expired エラーで
    // 読み取りを止めることを確認する（期限切れ後に回収済みのデータを読んでしまうのを防ぐ）。
    @Test
    void expiredLeaseStopsTheReadViewWithoutRenewingIt() {
        var manager = new DataSourceTransactionManager(source);
        var retention = new ToolPublicationRetentionStore(jdbc, manager);
        try (var lease = retention.read("tenant", "session")) {
            jdbc.update("UPDATE ma_read_lease SET expires_at = 0");
            var view = new TransactionTemplate(manager);
            view.setReadOnly(true);
            assertThatThrownBy(() -> view.executeWithoutResult(status -> lease.checkReadView()))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("tool_output_read_expired"));
        }
    }
}
