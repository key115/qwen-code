package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 公開イベント（ma_public_event）と、それを集約した「メッセージ」表示（投影 projection）の
// 間で、同じテキスト出力に同じ識別子（item_id / content_part_id）が付くことを検証するテスト。
// ストリーミング出力は細かな差分イベント（item.output_text.delta）として大量に記録され、後でバッチ処理
// （materializeNextBatch）によってメッセージ単位にまとめられる。両者の ID がずれると、クライアントがイベントと
// メッセージを突き合わせられず、表示が重複・欠落する。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedEventIdentityMigrationTest {
    // 【補足】手順:
    // 1. H2 に ManagedSchema.initialize() でスキーマを作り、Session を 1 つ作成する。
    // 2. 同じ Turn に 1 文字ずつの delta イベントを 1200 件追記する（source-i は重複防止用の発生元キー）。
    // 3. materializeNextBatch(…, 200) を advanced=false になるまで繰り返し（200 件ずつ複数バッチに分かれる）、
    //    さらに 1 回余分に呼んで「進むものが無いときに何も壊さない」ことも確かめる。
    // 4. delta イベントに付いた (item_id, content_part_id) が 1 種類だけであること＝バッチをまたいでも ID が安定していること。
    // 5. メッセージ一覧の項目がその ID を持ち、1200 文字が 1 つのパートに連結されていること。
    // 6. lastSequence は 1201（【推測】Session 作成時のイベント 1 件 + delta 1200 件）、リプレイ窓の下限は 0（まだ何も切り捨てていない）。
    @Test
    void freshEventsAndBatchedMessageProjectionKeepTheSameStablePartIdentity() {
        var source = new JdbcDataSource();
        source.setURL(
                "jdbc:h2:mem:event-identity32-"
                        + UUID.randomUUID()
                        + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        var store =
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                        jdbc,
                        new ObjectMapper(),
                        Clock.systemUTC(),
                        ignored -> {},
                        new JdbcManagedWorkspaceRegistry(jdbc),
                        new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String tenant = "tenant";
        String session =
                transactions
                        .execute(
                                status ->
                                        store.insertSessionCommand(
                                                tenant,
                                                "CREATE_SESSION",
                                                "key",
                                                "digest",
                                                "qwen-code",
                                                null,
                                                null,
                                                List.of(),
                                                null))
                        .sessionId();
        transactions.executeWithoutResult(
                status -> {
                    for (int i = 0; i < 1200; i++) {
                        store.appendPublicEventIfAbsent(
                                tenant,
                                session,
                                "turn",
                                "item.output_text.delta",
                                Map.of("text", "x"),
                                false,
                                "source-" + i);
                    }
                });
        boolean advanced;
        do {
            advanced = transactions.execute(status -> store.materializeNextBatch(tenant, session, 200)).advanced();
        }
        while (advanced);
        transactions.executeWithoutResult(status -> store.materializeNextBatch(tenant, session, 200));
        var identities =
                jdbc.queryForList(
                        "SELECT DISTINCT item_id, content_part_id FROM ma_public_event WHERE"
                            + " tenant_id = ? AND session_id = ? AND event_type ="
                            + " 'item.output_text.delta'",
                        tenant,
                        session);
        assertThat(identities).hasSize(1);
        var identity = identities.getFirst();
        var item = store.findMessagePage(tenant, session, null, 100, false).items().getFirst();
        assertThat(item.itemId()).isEqualTo(identity.get("item_id"));
        assertThat(item.content()).hasSize(1);
        assertThat(item.content().getFirst().partId()).isEqualTo(identity.get("content_part_id"));
        assertThat(item.content().getFirst().text().length()).isEqualTo(1200);
        assertThat(store.requireSession(tenant, session).lastSequence()).isEqualTo(1201);
        assertThat(store.findReplayWindow(tenant, session).floorSequence()).isZero();
    }
}
