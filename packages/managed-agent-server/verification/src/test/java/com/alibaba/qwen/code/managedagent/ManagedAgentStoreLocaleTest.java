package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: ManagedAgentStore（セッション・ターン・イベントを DB に保存する中核クラス）が、
// JVM のデフォルトロケールに左右されずにステータス文字列を正規化できることを検証する回帰テスト。
// Java の String.toLowerCase() は引数なしだとデフォルトロケールを使うため、トルコ語では
// 「I」が点なしの「ı」になる、という有名な落とし穴（Turkish I problem）を対象にしている。
class ManagedAgentStoreLocaleTest {
    // Under a Turkish/Azeri default locale the default-locale fold turns
    // "FAILED" into "faıled", missing the switch arms and persisting the
    // item as still in_progress. Protocol tokens must fold with Locale.ROOT.
    // デフォルトロケールがトルコ語やアゼルバイジャン語だと、そのロケールで小文字化した FAILED は
    // faıled となる。switch のどの分岐にも一致せず、項目が in_progress のまま保存される。
    // プロトコルトークンの大小文字変換には Locale.ROOT を使う必要がある。
    @Test
    void foldsHarnessStatusesWithTheRootLocaleUnderATurkishDefault() {
        // 【補足】手順:
        // 1. MySQL 互換モードの H2 インメモリ DB を毎回ユニーク名で作り、本番と同じスキーマを初期化する。
        // 2. セッション作成コマンドとターン投入（SUBMIT）コマンドを登録する。
        // 3. デフォルトロケールを tr_TR に切り替えた状態で、status=FAILED（大文字）のツール呼び出し更新イベントを
        //    追加し、materializeNextBatch でイベントを ma_message テーブルへ反映（具体化）させる。
        // 4. ロケールは finally で必ず元に戻す（他テストへの影響防止）。
        // 5. 保存された item_status が "failed"（ASCII の小文字）になっていることを確認する。
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:locale-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"
                + ";LOCK_TIMEOUT=10000");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        ManagedAgentStore store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc,
                new ObjectMapper(), Clock.systemUTC(), events -> {},
                mock(JdbcManagedWorkspaceRegistry.class),
                new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());

        Admission session = store.insertSessionCommand("tenant-locale",
                "CREATE_SESSION", "create-key", "digest-create", "qwen-code",
                "1", null, List.of(), null);
        Admission turn = store.insertTurnCommand("tenant-locale", "SUBMIT",
                "submit-key", "digest-submit", session.sessionId(),
                List.of(Map.of("type", "text", "text", "hi")), "payload");

        Locale previous = Locale.getDefault();
        Locale.setDefault(new Locale("tr", "TR"));
        try {
            store.appendPublicEventIfAbsent("tenant-locale",
                    session.sessionId(), turn.turnId(),
                    "item.tool_call.updated",
                    Map.of("itemId", "item-tool-1", "status", "FAILED"),
                    false, "src-locale");
            store.materializeNextBatch("tenant-locale", session.sessionId(),
                    32);
        } finally {
            Locale.setDefault(previous);
        }

        String itemStatus = jdbc.queryForObject(
                "SELECT item_status FROM ma_message WHERE tenant_id"
                        + " = ? AND session_id = ? AND item_id = ?",
                String.class, "tenant-locale", session.sessionId(),
                "item-tool-1");
        assertThat(itemStatus).isEqualTo("failed");
    }
}
