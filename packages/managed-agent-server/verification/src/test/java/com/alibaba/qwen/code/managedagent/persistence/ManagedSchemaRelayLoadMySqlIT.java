package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;

import javax.sql.DataSource;

import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: 「配信待ち」を探すポーリングクエリが、履歴（配信済みの行）が増えても遅くならないことを
// 実 MySQL の実行計画で検証する負荷・性能テスト。対象は 2 つ:
//   - JdbcSessionMessageRelayStore.findPendingMessages（セッション間メッセージの未受理分を探す）
//   - JdbcChannelInstanceStore.findPendingDeliveries（チャネル配信の未配信分を探す）
// 手順: 配信待ちの行を少数作る → 処理済みの履歴を 1,000 件、さらに 10,000 件まで増やす → それぞれでクエリを実行し、
// QueryRecorder で横取りした実際の SQL を ExecutedQueryPlan で EXPLAIN して、使われるインデックスと走査行数を確認する。
// 履歴が 10 倍になっても走査行数が変わらない＝インデックスで配信待ちだけを直接引けている、という保証になる。
// ポーリングは頻繁に実行されるので、ここが履歴に比例して遅くなると DB 全体の負荷が増え続ける。
class ManagedSchemaRelayLoadMySqlIT {
    // 【補足】配信待ち 3 状態（planned / accepting / unknown）の行が必ず返り、idx_ma_record_delivery インデックスを使い、
    // 走査行数は 30 以下で、履歴 1,000 件と 10,000 件で同じであることを確認する。
    @Test
    void tenfoldAcceptedHistoryDoesNotIncreaseMessageHandoverScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var relay = new JdbcSessionMessageRelayStore(jdbc);
            for (String state : List.of("planned", "accepting", "unknown")) {
                record(jdbc, "session_message", "pending-" + state, state, 20_000);
            }
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "session_message", "accepted", first, history);
                jdbc.recorded.clear();
                assertThat(relay.findPendingMessages("worker", 30_000, 50))
                        .extracting(JdbcSessionMessageRelayStore.PendingMessage::messageId)
                        .containsExactly("pending-accepting", "pending-planned", "pending-unknown");
                var plan = explain(database.source(), jdbc.recorded.getFirst());
                assertThat(plan.usesIndex("idx_ma_record_delivery")).as(plan.text()).isTrue();
                long scanned = plan.scannedRows();
                assertThat(scanned).as(plan.text()).isPositive().isLessThanOrEqualTo(30);
                if (previousScan >= 0) {
                    assertThat(scanned).as(plan.text()).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }
        }
    }

    // 【補足】チャネル配信版。idx_ma_record_session_delivery インデックスを使い、走査行数は 10 以下で履歴量に依存しないこと。
    @Test
    void tenfoldDeliveredHistoryDoesNotIncreaseChannelDeliveryScans() {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            ManagedSchema.initialize(database.source());
            var jdbc = new QueryRecorder(database.source());
            var channels = new JdbcChannelInstanceStore(jdbc);
            record(jdbc, "channel_delivery", "pending", "planned", 20_000);
            long previousScan = -1;
            int first = 0;
            for (int history : List.of(1000, 10_000)) {
                history(jdbc, "channel_delivery", "delivered", first, history);
                jdbc.recorded.clear();
                assertThat(channels.findPendingDeliveries("tenant", "sender", 50))
                        .extracting(JdbcChannelInstanceStore.PendingDelivery::deliveryId).containsExactly("pending");
                var plan = explain(database.source(), jdbc.recorded.getFirst());
                assertThat(plan.usesIndex("idx_ma_record_session_delivery")).as(plan.text()).isTrue();
                long scanned = plan.scannedRows();
                assertThat(scanned).as(plan.text()).isPositive().isLessThanOrEqualTo(10);
                if (previousScan >= 0) {
                    assertThat(scanned).as(plan.text()).isEqualTo(previousScan);
                }
                previousScan = scanned;
                first = history;
            }
        }
    }

    // 【補足】ヘルパー: explain() は記録した SQL と引数で実行計画を取得、record() は 1 行、history() は
    // [first, last) の範囲の履歴行をバッチ INSERT する（同じセッションの ma_session_record に積む）。
    // QueryRecorder は query() をオーバーライドして、発行された SQL と引数を記録する JdbcTemplate。
    private static ExecutedQueryPlan.Plan explain(DataSource source, Statement statement) {
        return ExecutedQueryPlan.explain(new JdbcTemplate(source), statement.sql(), statement.arguments());
    }

    private static void record(JdbcTemplate jdbc, String domain, String id, String state, long createdAt) {
        jdbc.update(INSERT, row(domain, id, state, createdAt));
    }

    private static void history(JdbcTemplate jdbc, String domain, String state, int first, int last) {
        List<Object[]> rows = new ArrayList<>();
        for (int index = first; index < last; index++) {
            rows.add(row(domain, "history-" + index, state, index));
        }
        jdbc.batchUpdate(INSERT, rows);
    }

    private static Object[] row(String domain, String id, String state, long createdAt) {
        return new Object[] {domain, id, state, createdAt};
    }

    private static final String INSERT = "INSERT INTO ma_session_record (tenant_id,"
            + " workspace_id, session_id, domain, record_id, revision, record_resource_id, delivery_state, gmt_create)"
            + " VALUES ('tenant', 'workspace', 'sender', ?, ?, 1, 'resource', ?, ?)";

    private record Statement(String sql, Object[] arguments) {}

    private static final class QueryRecorder extends ManagedSchemaJdbcTemplate {
        private final List<Statement> recorded = new ArrayList<>();

        private QueryRecorder(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
            recorded.add(new Statement(sql, arguments.clone()));
            return super.query(sql, mapper, arguments);
        }
    }
}
