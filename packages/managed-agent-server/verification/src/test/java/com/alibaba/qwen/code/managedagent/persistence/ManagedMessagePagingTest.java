package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedAgentStore.findMessagePage()（セッションのメッセージ一覧 ma_message を
// カーソル方式で前後にページングして返す API）の単体テスト。
// 前提知識:
//   - メッセージは公開イベントから「射影（projection）」で作られる。ma_event_stream.covered_sequence は
//     射影済みのイベント番号、last_sequence は発行済みの最新番号。射影が追いついていない部分は読めない。
//   - カーソルは (シーケンス, item_id) の組を含む文字列（Base64）で、セッションのスコープや方向、射影バージョンも埋め込まれる。
//   - 読み取りは読み取り専用・REPEATABLE READ のトランザクション（view）で行い、1 回の一覧で一貫した状態を見る。
// CountingJdbc は ma_message から実際に読んだ行数（messageReads）を数え、必要な行だけ読んでいるかを検証するための部品。
// dataSource() は protected で、ManagedMessagePagingMySqlIT が実 MySQL に差し替える。
class ManagedMessagePagingTest {
    private CountingJdbc jdbc;
    private ManagedAgentStore store;
    private TransactionTemplate view;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:message-pages-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        return source;
    }

    @BeforeEach
    void setup() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new CountingJdbc(source);
        store = new ManagedAgentStore(jdbc, new ObjectMapper(), Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new SdkHarnessRules());
        view = new TransactionTemplate(new DataSourceTransactionManager(source));
        view.setReadOnly(true);
        view.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        jdbc.update("INSERT INTO ma_session(tenant_id,session_id,agent_id,gmt_create,gmt_modified)"
                        + " VALUES(?,?,?,0,0)",
                "tenant", "session", "qwen-code");
        jdbc.update("INSERT INTO ma_event_stream(tenant_id,session_id,stream_kind,stream_id,"
                + "last_sequence,covered_sequence,gmt_modified) VALUES(?,?,'SESSION','',0,0,0)", "tenant", "session");
    }

    // 【補足】seed(): count 件のメッセージを一括 INSERT し、射影の進捗を count まで進める。
    // ties=true なら 2 件ずつ同じシーケンス番号にして「同順位（タイ）」を作る（カーソルが item_id まで含む必要があることの検証用）。
    // progress(): 射影済み番号と最新番号を設定する。read(): 読み取り専用トランザクション内で 1 ページ取得する。
    private void seed(int count, boolean ties) {
        List<Object[]> rows = new ArrayList<>();
        for (int index = 1; index <= count; index++) {
            long sequence = ties ? (index + 1L) / 2 : index;
            rows.add(new Object[] {"tenant", "session", id(index), "turn", sequence, sequence});
        }
        jdbc.batchUpdate("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_role,"
                + "item_status,attributes_json,first_sequence,last_sequence,gmt_create,gmt_modified,parts_json)"
                + " VALUES(?,?,?,?,'message','assistant','completed','{}',?,?,0,0,'[]')", rows);
        progress(count);
    }

    private void progress(long sequence) {
        jdbc.update("UPDATE ma_event_stream SET covered_sequence=?,last_sequence=? WHERE tenant_id=?"
                + " AND session_id=? AND stream_kind='SESSION' AND stream_id=''", sequence, sequence, "tenant", "session");
    }

    private StoreModels.MessagePage read(String cursor, int limit, boolean backward) {
        return view.execute(status -> store.findMessagePage("tenant", "session", cursor, limit, backward));
    }

    // 【補足】1 万件あっても最新ページ（後ろ向き、2 件）は 2 行しか読まない（全件読み込みやスナップショット作成をしない）こと、
    // 返るリストは変更不可、次のページも 2 行だけ読むことを確認する。巨大セッションでも一覧が速いことの保証。
    @Test
    void latestPageReadsOnlySelectedMessagesWithoutAnySnapshot() {
        seed(10000, false);
        var page = read(null, 2, true);
        assertThat(page.items()).extracting(StoreModels.ItemRecord::itemId).containsExactly(id(9999), id(10000));
        assertThatThrownBy(() -> page.items().clear()).isInstanceOf(UnsupportedOperationException.class);
        assertThat(page.hasMore()).isTrue();
        assertThat(jdbc.messageReads).isEqualTo(2);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Long.class)).isZero();
        var older = read(page.nextCursor(), 2, true);
        assertThat(older.items()).extracting(StoreModels.ItemRecord::itemId).containsExactly(id(9997), id(9998));
        assertThat(jdbc.messageReads).isEqualTo(4);
    }

    // 【補足】同順位を含む 205 件を 7 件ずつ前向き・後ろ向きの両方でたどり、重複も欠落もなく全件が正しい順で得られること、
    // hasMore と nextCursor の有無が常に一致することを確認する。カーソルがシーケンスだけだと同順位の行を飛ばしてしまう。
    @Test
    void fullTupleCursorPagesTiesWithoutDuplicatesInBothDirections() {
        seed(205, true);
        for (boolean backward : List.of(true, false)) {
            List<String> ids = new ArrayList<>();
            String cursor = null;
            do {
                var page = read(cursor, 7, backward);
                assertThat(page.items()).hasSizeLessThanOrEqualTo(7);
                var next = page.items().stream().map(StoreModels.ItemRecord::itemId).toList();
                ids.addAll(backward ? 0 : ids.size(), next);
                assertThat(page.hasMore()).isEqualTo(page.nextCursor() != null);
                cursor = page.nextCursor();
            } while (cursor != null);
            assertThat(ids).containsExactlyElementsOf(java.util.stream.IntStream.rangeClosed(1, 205)
                    .mapToObj(ManagedMessagePagingTest::id).toList());
        }
    }

    // 【補足】最新番号（20）が射影済み番号（2）より先に進んでいるとき:
    // 後ろ向き（最新から）の読み取りは coveredSequence=2 を返し、クライアントは 3 以降をイベントストリームで受け取れる（引き継ぎ点）。
    // 前向きで最後まで読む場合は、未射影の部分があるので 503 message_projection_pending（後で再試行）にする。
    @Test
    void streamHandoffUsesProjectionProgressRatherThanUnprojectedHead() {
        seed(2, false);
        jdbc.update("UPDATE ma_event_stream SET last_sequence=20 WHERE tenant_id=? AND session_id=?",
                "tenant", "session");
        assertThat(read(null, 100, true).coveredSequence()).isEqualTo(2);
        assertThatThrownBy(() -> read(null, 100, false))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("message_projection_pending");
                }).hasMessageContaining("pending messages");
    }

    // 【補足】射影済み番号（2）がリプレイ下限（replay_floor_sequence=10: これより前のイベントはもう再送できない）より低いと、
    // 3〜9 の履歴がどこからも取得できず欠落する。黙って飛ばさず 503 で拒否することを確認する。
    @Test
    void refusesAProjectionBelowTheReplayFloorRatherThanSkippingHistory() {
        seed(2, false);
        jdbc.update("UPDATE ma_event_stream SET last_sequence=20,replay_floor_sequence=10"
                + " WHERE tenant_id=? AND session_id=?", "tenant", "session");
        assertThatThrownBy(() -> read(null, 100, true))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("message_projection_pending");
                }).hasMessageContaining("pending messages");
    }

    // 【補足】前向きのエクスポート中に、既存メッセージが更新され新メッセージ（item 4）が追加された場合:
    // 2 ページ目に含まれる「メンバー」は 1 ページ目時点の範囲（〜シーケンス 3）に固定され item 4 は含まれないが、
    // 含まれる item 2 の内容は最新（in_progress、lastSequence=4）を返す。スナップショットのコピーは作らない。
    @Test
    void exportPinsMembershipButReadsUpdatedBodiesWithoutPublishingSnapshot() {
        seed(3, false);
        var first = read(null, 1, false);
        jdbc.update("UPDATE ma_message SET item_status='in_progress',last_sequence=4 WHERE item_id=?",
                id(2));
        jdbc.update("INSERT INTO ma_message(tenant_id,session_id,item_id,turn_id,item_type,item_status,attributes_json,"
                + "first_sequence,last_sequence,gmt_create,gmt_modified,parts_json)"
                + " VALUES(?, ?, ?, 'turn','message','completed','{}',4,4,0,0,'[]')", "tenant", "session", id(4));
        progress(4);
        var second = read(first.nextCursor(), 2, false);
        assertThat(second.items()).extracting(StoreModels.ItemRecord::itemId).containsExactly(id(2), id(3));
        assertThat(second.items().getFirst().status()).isEqualTo("in_progress");
        assertThat(second.items().getFirst().lastSequence()).isEqualTo(4);
        assertThat(second.throughSequence()).isEqualTo(3);
        assertThat(second.hasMore()).isFalse();
    }

    // 【補足】不正なカーソルの拒否: 方向が違う、形式が壊れている、別セッションのスコープに改ざんされている、
    // 射影バージョンが変わった（射影が作り直された後の古いカーソル）。カーソルは利用者から来るので改ざんを前提に検証する。
    @Test
    void rejectsWrongScopeDirectionMalformedAndRebuiltCursors() {
        seed(3, false);
        String cursor = read(null, 1, true).nextCursor();
        assertThatThrownBy(() -> read(cursor, 1, false)).hasMessageContaining("cursor");
        assertThatThrownBy(() -> read("not-a-cursor", 1, true)).hasMessageContaining("cursor");
        String wrongScope = new String(java.util.Base64.getUrlDecoder().decode(cursor), java.nio.charset.StandardCharsets.UTF_8)
                .replace(ManagedSessionStore.sessionScopeKey("tenant", "session"), "other-scope");
        String changed = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(wrongScope.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThatThrownBy(() -> read(changed, 1, true)).hasMessageContaining("cursor");
        jdbc.update("UPDATE ma_event_stream SET projection_version=projection_version+1 WHERE tenant_id=? AND session_id=?",
                "tenant", "session");
        assertThatThrownBy(() -> read(cursor, 1, true)).hasMessageContaining("projection changed");
    }

    // 【補足】応答のバイト予算（8 MiB）を超える行は、本文を読み込む前に（サイズの先読みで）拒否し、ma_message の本文は 1 行も読まない。
    // あわせて limit は 1〜100 の範囲であること、別テナントからは not found になることを確認する。
    @Test
    void rejectsOversizedLookaheadBeforeLoadingBodyAndValidatesLimitsAndTenant() {
        seed(2, false);
        jdbc.update("UPDATE ma_message SET attributes_json=? WHERE item_id=?", "x".repeat(8 * 1024 * 1024 + 1), id(2));
        assertThatThrownBy(() -> read(null, 2, true)).hasMessageContaining("byte budget");
        assertThat(jdbc.messageReads).isZero();
        assertThatThrownBy(() -> read(null, 0, true)).hasMessageContaining("Limit");
        assertThatThrownBy(() -> read(null, 101, true)).hasMessageContaining("Limit");
        assertThatThrownBy(() -> view.execute(status -> store.findMessagePage("other", "session", null, 2, true)))
                .hasMessageContaining("not found");
    }

    // 【補足】本文が別リソース（ma_resource）に保存されたメッセージは、そのリソースを読んで内容を返す。
    // ダイジェスト（sha256）が違えば "digest differs"、リソースが別テナントに属していれば "unavailable" で拒否する。
    @Test
    void loadsSelectedResourcePartsWithTheirExistingScopeAndDigestChecks() throws Exception {
        seed(1, false);
        byte[] bytes = new ObjectMapper().writeValueAsBytes(List.of(
                new StoreModels.ItemPartRecord("text", "text", "resource body", 1, 1, 0, 0, 1)));
        String resource = resource(bytes);
        assertThat(read(null, 1, true).items().getFirst().content())
                .extracting(StoreModels.ItemPartRecord::text).containsExactly("resource body");
        jdbc.update("UPDATE ma_resource SET sha256=? WHERE tenant_id='tenant' AND session_id='session' AND resource_id=?",
                "0".repeat(64), resource);
        assertThatThrownBy(() -> read(null, 1, true)).hasMessageContaining("digest differs");
        jdbc.update("UPDATE ma_resource SET sha256=?,tenant_id=?,session_id=? WHERE tenant_id='tenant' AND session_id='session' AND resource_id=?",
                WorkspaceEvidenceResources.digest(bytes), "other", "session", resource);
        assertThatThrownBy(() -> read(null, 1, true)).hasMessageContaining("unavailable");
    }

    // 【補足】リソース行の byte_length が 1 と偽っていても、実際のバイト数で予算を判定して拒否する（申告値を信用しない）。
    @Test
    void budgetsActualResourceBytesBeforeLoadingASelectedBody() {
        seed(1, false);
        String resource = resource(new byte[8 * 1024 * 1024 + 1]);
        jdbc.update("UPDATE ma_resource SET byte_length=1 WHERE tenant_id='tenant' AND session_id='session' AND resource_id=?", resource);
        assertThatThrownBy(() -> read(null, 1, true)).hasMessageContaining("byte budget");
        assertThat(jdbc.messageReads).isZero();
    }

    private String resource(byte[] bytes) {
        jdbc.update("INSERT INTO ma_resource(tenant_id,session_id,resource_id,"
                        + "kind,schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create,last_verified_at)"
                        + " VALUES(?,?,'page-parts','managed-message-parts',1,?,?,'MYSQL_INLINE',?,'REFERENCED',0,0)",
                "tenant", "session", bytes.length, WorkspaceEvidenceResources.digest(bytes), bytes);
        jdbc.update("UPDATE ma_message SET body_resource_ref=? WHERE item_id=?",
                ManagedIdentityRefs.resourceRef("tenant", "session", "page-parts"), id(1));
        return "page-parts";
    }

    // 【補足】ページには、含まれるメッセージのターンについて最新の制御イベント（turn.completed 等の終端イベント）も添えて返す。
    // クライアントがメッセージ一覧だけからターンの完了状態を判断できるようにするため【推測】。
    @Test
    void includesOnlyLatestControlStatesOfTheSelectedTurns() {
        seed(3, false);
        jdbc.update("INSERT INTO ma_public_event(tenant_id,session_id,sequence_id,event_id,turn_id,event_type,data_json,"
                + "is_terminal,gmt_create) VALUES(?,?,3,'terminal','turn','turn.completed','{}',TRUE,0)", "tenant", "session");
        var page = read(null, 1, true);
        assertThat(page.events()).extracting(StoreModels.EventRecord::type).containsExactly("turn.completed");
        assertThat(page.events().getFirst().sequence()).isEqualTo(3);
    }

    private static String id(int value) {
        return "item" + String.format("%06d", value);
    }

    private static final class CountingJdbc extends ManagedSchemaJdbcTemplate {
        private int messageReads;

        private CountingJdbc(DataSource source) {
            super(source);
        }

        @Override
        public <T> List<T> query(String sql, RowMapper<T> mapper, Object... args) {
            return super.query(sql, (row, index) -> {
                if (sql.contains("FROM ma_message WHERE")) {
                    messageReads++;
                }
                return mapper.mapRow(row, index);
            }, args);
        }
    }
}
