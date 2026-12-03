package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedAgentStore.findMessagePage()（セッションのメッセージ履歴をページ単位で返す処理。
// Web UI の履歴表示などで使われる【推測】）のページングを検証する。2 つの方向がある:
// - backward（新しい順に遡る。「最近の N 件」→「さらに古い N 件」）: カーソルだけで続きを取る
// - forward（afterSequence = 指定したイベントシーケンス番号より後の項目を古い順に取る）: 数値境界（numeric）で開始できる
// 重視している性質: (1) 履歴が 10 倍に増えても本文（ma_resource.inline_bytes）の読み取り回数が増えない、
// (2) ページ境界で重複・欠落がない、(3) 別方向のカーソルや壊れたカーソル、投影（projection）再構築後の古いカーソルを拒否する。
// 読み取り回数は CountingJdbc（JdbcTemplate のサブクラス）で SQL を数えて確認する。
class ManagedSnapshotNumericPagingTest {
    // 【補足】1000 件でも 10000 件でも、最新 2 件のページは本文読み取り 2 回、次の古い 2 件でも累計 4 回で済む
    // （件数に比例しない）こと。各ページ内は古い→新しいの時系列順で、coveredSequence（どこまでの投影を元にしたか）は
    // ページをまたいでも同じであることを確認する。
    @Test
    void recentItemsKeepReadsBoundedAndPageBackwardInChronologicalOrder() {
        for (int count : List.of(1000, 10000)) {
            try (Fixture fixture = new Fixture(count, false)) {
                fixture.jdbc.bodyReads = 0;
                var page = fixture.backward(null, 2);
                assertThat(page.items()).extracting(StoreModels.ItemRecord::itemId)
                        .containsExactly(id(count - 1), id(count));
                assertThat(page.hasMore()).isTrue();
                assertThat(fixture.jdbc.bodyReads).isEqualTo(2);
                var older = fixture.backward(page.nextCursor(), 2);
                assertThat(older.items()).extracting(StoreModels.ItemRecord::itemId)
                        .containsExactly(id(count - 3), id(count - 2));
                assertThat(older.coveredSequence()).isEqualTo(page.coveredSequence());
                assertThat(fixture.jdbc.bodyReads).isEqualTo(4);
            }
        }
    }

    // 【補足】205 件（シーケンス同値あり）を 37 件ずつ遡り、各ページを先頭に足していくと 1〜205 が重複・欠落なく
    // 並ぶこと、最後のページで nextCursor が null になり hasMore と一致することを確認する。
    @Test
    void recentItemsCrossPagesAndTerminateWithoutDuplicates() {
        try (Fixture fixture = new Fixture(205, true)) {
            List<String> ids = new ArrayList<>();
            String cursor = null;
            do {
                var page = fixture.backward(cursor, 37);
                assertThat(page.items()).hasSizeLessThanOrEqualTo(37);
                ids.addAll(0, page.items().stream().map(StoreModels.ItemRecord::itemId).toList());
                cursor = page.nextCursor();
                assertThat(page.hasMore()).isEqualTo(cursor != null);
            } while (cursor != null);
            assertThat(ids).containsExactlyElementsOf(java.util.stream.IntStream.rangeClosed(1, 205)
                    .mapToObj(ManagedSnapshotNumericPagingTest::id).toList());
        }
    }

    // 【補足】backward のカーソルを forward に渡す（またはその逆）、あるいは不正な文字列を渡すと
    // "cursor" を含むエラーになること。方向を取り違えたカーソルで誤ったページを返さないため。
    @Test
    void messageCursorRejectsAnotherDirectionAndMalformedData() {
        try (Fixture fixture = new Fixture(205, false)) {
            var page = fixture.backward(null, 1);
            assertThatThrownBy(() -> fixture.forward(page.nextCursor(), 0, 1)).hasMessageContaining("cursor");
            var forward = fixture.forward(null, 0, 1);
            assertThatThrownBy(() -> fixture.backward(forward.nextCursor(), 1)).hasMessageContaining("cursor");
            assertThatThrownBy(() -> fixture.backward("not-a-message-cursor", 1)).hasMessageContaining("cursor");
        }
    }

    // 【補足】メッセージ投影（ma_message。イベントから作られる読み取り用テーブル）を projection_version を上げて
    // 再構築すると、新しい問い合わせには変更（retracted）が反映され、再構築前に発行したカーソルは
    // message_projection_changed エラーで失効すること。古いカーソルで内容の食い違ったページを返さないため。
    @Test
    void recentCursorExpiresWhenTheMessageProjectionIsRebuilt() {
        try (Fixture fixture = new Fixture(205, false)) {
            var first = fixture.backward(null, 2);
            fixture.transaction.executeWithoutResult(status -> {
                fixture.jdbc.update("UPDATE ma_message SET item_status='retracted'"
                        + " WHERE tenant_id=? AND session_id=? AND item_id=?", "tenant", "session", id(203));
                fixture.jdbc.update("UPDATE ma_event_stream SET projection_version=projection_version+1"
                        + " WHERE tenant_id=? AND session_id=? AND stream_kind='SESSION' AND stream_id=''",
                        "tenant", "session");
                fixture.project();
            });
            assertThat(fixture.backward(null, 3).items().getFirst().status()).isEqualTo("retracted");
            assertThatThrownBy(() -> fixture.backward(first.nextCursor(), 2))
                    .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("message_projection_changed"));
        }
    }

    // 【補足】forward で末尾付近（count-1 より後）を取るとき、件数が 1000 でも 10000 でも本文読み取り 1 回・
    // 一覧（directory）SQL 1 回で済むこと。MySQL で実行した場合は verifyDirectoryPlan() で実行計画も確認する。
    @Test
    void tenfoldHistoryKeepsInitialNumericPageReadsBounded() {
        List<Integer> reads = new ArrayList<>();
        for (int count : List.of(1000, 10000)) {
            try (Fixture fixture = new Fixture(count, false)) {
                fixture.jdbc.bodyReads = 0;
                var page = fixture.forward(null, count - 1, 1);
                assertThat(page.items())
                        .extracting(StoreModels.ItemRecord::itemId)
                        .containsExactly(id(count));
                assertThat(page.hasMore()).isFalse();
                reads.add(fixture.jdbc.bodyReads);
                assertThat(fixture.jdbc.directoryReads).isEqualTo(1);
                fixture.verifyDirectoryPlan();
            }
        }
        assertThat(reads).containsExactly(1, 1);
    }

    // 【補足】ties=true のデータでは item100〜item105 がすべて同じシーケンス 100 を持つ（1 イベントで複数項目が
    // できるケースを模擬）。確認内容:
    // 1. afterSequence=99 → シーケンス 100 の項目から始まり、同値の途中でページが切れてもカーソルで続き（102, 103）が取れる。
    // 2. afterSequence=100 → シーケンス 100 の項目はすべて飛ばし、次の 101（= item106）から始まる。
    // 3. 最後のシーケンス 200 より後 → 空ページ、本文読み取り 0 回、coveredSequence は変わらない。
    @Test
    void numericBoundarySkipsAllEqualSequencesAcrossPageBoundaries() {
        try (Fixture fixture = new Fixture(205, true)) {
            var ties = fixture.forward(null, 99, 2);
            assertThat(ties.items())
                    .extracting(StoreModels.ItemRecord::itemId)
                    .containsExactly(id(100), id(101));
            assertThat(ties.hasMore()).isTrue();
            var remainingTies =
                    fixture.forward(ties.nextCursor(), 0, 2);
            assertThat(remainingTies.items())
                    .extracting(StoreModels.ItemRecord::itemId)
                    .containsExactly(id(102), id(103));
            var afterTies = fixture.forward(null, 100, 2);
            assertThat(afterTies.items())
                    .extracting(StoreModels.ItemRecord::itemId)
                    .containsExactly(id(106), id(107));
            fixture.jdbc.bodyReads = 0;
            var empty = fixture.forward(null, 200, 2);
            assertThat(empty.items()).isEmpty();
            assertThat(empty.hasMore()).isFalse();
            assertThat(empty.nextCursor()).isNull();
            assertThat(empty.coveredSequence()).isEqualTo(ties.coveredSequence());
            assertThat(fixture.jdbc.bodyReads).isZero();
        }
    }

    // 【補足】forward 方向でも、投影再構築後は新しい問い合わせに変更が反映され coveredSequence が進み、
    // 再構築前のカーソルは message_projection_changed で失効することを確認する。
    @Test
    void numericFirstPageCursorExpiresAfterProjectionRebuild() {
        try (Fixture fixture = new Fixture(205, false)) {
            var first = fixture.forward(null, 199, 2);
            fixture.transaction.executeWithoutResult(status -> {
                fixture.jdbc.update("UPDATE ma_message SET item_status='retracted' WHERE tenant_id=? AND session_id=? AND item_id=?",
                        "tenant", "session", id(203));
                fixture.jdbc.update("UPDATE ma_event_stream SET projection_version=projection_version+1"
                        + " WHERE tenant_id=? AND session_id=? AND stream_kind='SESSION' AND stream_id=''", "tenant", "session");
                fixture.project();
            });
            var changed = fixture.forward(null, 201, 2);
            assertThat(changed.items()).extracting(StoreModels.ItemRecord::itemId).containsExactly(id(202), id(203));
            assertThat(changed.items().getLast().status()).isEqualTo("retracted");
            assertThat(changed.coveredSequence()).isGreaterThan(first.coveredSequence());
            assertThatThrownBy(() -> fixture.forward(first.nextCursor(), 0, 2))
                    .isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("message_projection_changed"));
        }
    }

    // 【補足】"item000001" のようなゼロ埋め 6 桁の項目 ID を作る（文字列順と数値順を一致させるため）。
    private static String id(int value) {
        return "item" + String.format("%06d", value);
    }

    // 【補足】query() をオーバーライドして SQL 文字列を見分け、本文読み取り（ma_resource の inline_bytes）と
    // 一覧読み取り（ma_message の項目一覧）の回数を数えるテスト用 JdbcTemplate。一覧 SQL とその引数は
    // MySQL の EXPLAIN ANALYZE に再利用するため保存しておく。
    private static final class CountingJdbc extends ManagedSchemaJdbcTemplate {
        private int bodyReads;
        private int directoryReads;
        private String directorySql;
        private Object[] directoryArguments;

        CountingJdbc(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
            if (sql.contains("FROM ma_resource WHERE") && sql.contains("inline_bytes")) {
                bodyReads++;
            }
            if (sql.startsWith("SELECT m.item_id, m.first_sequence,")) {
                directoryReads++;
                directorySql = sql;
                directoryArguments = args.clone();
            }
            return super.query(sql, mapper, args);
        }
    }

    // 【補足】テストデータ一式を用意するフィクスチャ。手順:
    // 1. ConsolidatedStoreFixture で DB を開き、スキーマ作成。トランザクションは REPEATABLE READ。
    // 2. セッションとイベントストリームを作る（last/covered_sequence は最後の項目のシーケンス）。
    // 3. count 件のメッセージを batchUpdate で投入。ties=true のときは item100〜105 を同じシーケンス 100 にし、
    //    それ以降は 5 ずつ詰める（item205 → 200）。
    // 4. 末尾 4 件だけ本文リソース（"[]" の 2 バイト）を紐付ける。
    // 5. project() で投影を確定させる。
    private static final class Fixture implements AutoCloseable {
        private final ConsolidatedStoreFixture database;
        private final CountingJdbc jdbc;
        private final ManagedAgentStore store;
        private final TransactionTemplate transaction;
        private int projection;

        Fixture(int count, boolean ties) {
            database = ConsolidatedStoreFixture.open("snapshot_numeric");
            ManagedSchema.initialize(database.source());
            jdbc = new CountingJdbc(database.source());
            transaction =
                    new TransactionTemplate(new DataSourceTransactionManager(database.source()));
            transaction.setIsolationLevel(org.springframework.transaction.TransactionDefinition.ISOLATION_REPEATABLE_READ);
            store =
                    com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(
                            jdbc,
                            new ObjectMapper(),
                            Clock.systemUTC(),
                            ignored -> {},
                            new JdbcManagedWorkspaceRegistry(jdbc),
                            new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
            jdbc.update(
                    "INSERT INTO"
                        + " ma_session(tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                        + " VALUES(?,?,?,0,0)",
                    "tenant",
                    "session",
                    "qwen-code");
            int sequence = ties ? count - 5 : count;
            jdbc.update(
                    "INSERT INTO"
                        + " ma_event_stream(tenant_id,session_id,stream_kind,stream_id,last_sequence,covered_sequence,gmt_modified)"
                        + " VALUES(?,?,'SESSION',?,?,?,0)",
                    "tenant",
                    "session",
                    "",
                    sequence,
                    sequence);
            List<Object[]> rows = new ArrayList<>();
            for (int i = 1; i <= count; i++) {
                int first = ties && i >= 100 ? i <= 105 ? 100 : i - 5 : i;
                rows.add(new Object[] {"tenant", "session", id(i), "turn", first, first});
            }
            jdbc.batchUpdate(
                    "INSERT INTO"
                        + " ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_role,item_status,attributes_json,"
                        + "first_sequence,last_sequence,gmt_create,gmt_modified,revision,parts_json)"
                        + " VALUES(?,?,?,?,'message','assistant','completed','{}',?,?,0,0,1,'[]')",
                    rows);
            byte[] bytes = {91, 93};
            for (int index = Math.max(1, count - 3); index <= count; index++) {
                String resourceId = "numeric-parts-" + index;
                jdbc.update("INSERT INTO ma_resource(tenant_id,session_id,"
                                + "resource_id,kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                                + " VALUES('tenant','session',?,'managed-message-parts',1,2,?,'MYSQL_INLINE',?,'REFERENCED',0)",
                        resourceId, WorkspaceEvidenceResources.digest(bytes), bytes);
                jdbc.update("UPDATE ma_message SET body_resource_ref=? WHERE item_id=?",
                        ManagedIdentityRefs.resourceRef("tenant", "session", resourceId), id(index));
            }
            project();
        }

        // 【補足】古い→新しい方向（reverse=false）でページを取得する。
        StoreModels.MessagePage forward(String cursor, long afterSequence, int limit) {
            return transaction.execute(status -> store.findMessagePage("tenant", "session", cursor, limit, false, afterSequence));
        }

        // 【補足】新しい→古い方向（reverse=true）でページを取得する。
        StoreModels.MessagePage backward(String cursor, int limit) {
            return transaction.execute(status -> store.findMessagePage("tenant", "session", cursor, limit, true));
        }

        // 【補足】ダミーの公開イベントを追加し、materializeNextBatch で投影（ma_message などへの反映）を最大 100 件進める。
        // イベント ID を毎回変えて「既にあれば追加しない（IfAbsent）」に引っかからないようにしている。
        void project() {
            transaction.executeWithoutResult(
                    status -> {
                        store.appendPublicEventIfAbsent(
                                "tenant",
                                "session",
                                null,
                                "session.metadata.updated",
                                Map.of("title", "projection"),
                                false,
                                "projection-" + ++projection);
                        store.materializeNextBatch("tenant", "session", 100);
                    });
        }

        // 【補足】MySQL 実行時だけ（H2 では EXPLAIN ANALYZE が使えないためスキップ）、一覧 SQL の実行計画を確認する:
        // - インデックス idx_ma_message_history を使い、全表走査（Table scan）やソート（Sort:）が無いこと
        // - 正規表現で各ステップの rows × loops を合計し、実際に読んだ行数が 4 行以下であること
        void verifyDirectoryPlan() {
            if (System.getProperty("managed.schema.mysql.port") == null) {
                return;
            }
            String plan =
                    jdbc.queryForObject(
                            "EXPLAIN ANALYZE " + jdbc.directorySql,
                            String.class,
                            jdbc.directoryArguments);
            assertThat(plan)
                    .contains("idx_ma_message_history")
                    .doesNotContain("Table scan", "Sort:");
            var counts =
                    java.util.regex.Pattern.compile(
                                    "actual time=[^)]*?rows=([0-9.]+) loops=([0-9]+)")
                            .matcher(plan);
            long rows = 0;
            while (counts.find()) {
                rows +=
                        Math.round(
                                Double.parseDouble(counts.group(1))
                                        * Long.parseLong(counts.group(2)));
            }
            assertThat(rows).as(plan).isPositive().isLessThanOrEqualTo(4);
        }

        @Override
        public void close() {
            database.close();
        }
    }
}
