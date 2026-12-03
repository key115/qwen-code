package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.session.UserMessagePolicy;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.session.UserMessageDispatcher;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: 親クラス ManagedUserMessageStoreTest（ユーザーメッセージのキュー保存の
// テスト）を、Spring Boot のアプリコンテキストごと実 MySQL に接続して再実行し、加えて MySQL でしか
// 再現できない「閉じたセッションのキュー済みメッセージを撤回する一括処理（sweep）」の並行性を検証する IT。
// 接続先は Maven から渡すシステムプロパティ ${mysql.url} 等で指定し、ハーネス（実行環境）連携は無効化している。
// 撤回処理の本体は persistence モジュールの JdbcManagedUserMessageStore.retireClosed()。
@SpringBootTest(properties = {
        "spring.datasource.url=${mysql.url}",
        "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
        "spring.datasource.username=${mysql.user}",
        "spring.datasource.password=${mysql.password:}",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedUserMessageMySqlIT extends ManagedUserMessageStoreTest {
    // Only the explicit sweep may retire these committed concurrency fixtures.
    // このコミット済みの並行処理用フィクスチャを退役できるのは明示的な一括処理だけである。
    @MockitoBean
    private UserMessageDispatcher dispatcher;

    @Autowired
    @Qualifier("managedJdbcTemplate")
    private JdbcTemplate mysqlJdbc;

    // 【補足】retireClosed() は ma_user_message_queue を id 順に 32 件ずつ走査し、セッションが ACTIVE でない
    // キューのメッセージを queued → withdrawn にする。1 周（round）の終端は周回開始時の MAX(id) で固定される。
    // このテストで確かめること:
    //   1. "busy"（CLOSED だが別トランザクションが FOR UPDATE で行ロック中）は SKIP LOCKED で読み飛ばされ、
    //      その周回では queued のまま残る（ロック待ちで止まらない）。
    //   2. "stale-snapshot" は走査中にスナップショット取得後の更新で CLOSING になるが、最新状態を読むため撤回される。
    //   3. 走査中に新しい行が 32 件ずつ追加されても、周回の終端は固定された MAX(id) のまま（無限に伸びない）。
    //   4. 周回が終わるとカーソルが 0 に戻り、新しい MAX(id) で次の周回を始め、ロック解放済みの "busy" も撤回される。
    //   5. queue_revision と message の revision は撤回したセッションだけ 1 つ進み、他は変わらない。
    // 補助として ManagedSchemaJdbcTemplate を匿名サブクラスで上書きし、発行された SQL・範囲・ページサイズを記録している。
    @Test
    void compensationRevisitsLockedRowsAfterFixedRoundDespiteInserts() throws Exception {
        String tenant = UUID.randomUUID().toString();
        // 【補足】テナント ID を UUID にしてテスト間のデータ混在を防ぎ、最後の finally で自分の行だけ削除する。
        // REQUIRES_NEW で毎回独立したトランザクションを開始し、実際の別トランザクション間の競合を再現する。
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(mysqlJdbc.getDataSource()));
        transactions.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        var ids = transactions.execute(transaction -> {
            for (int index = 0; index < 64; index++) {
                String session = index == 0 ? "busy" : index == 1 ? "stale-snapshot" : "filler-" + index;
                mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                        + " VALUES (?, ?, 'agent', ?, 0, 0)", tenant, session, "busy".equals(session) ? "CLOSED" : "ACTIVE");
                mysqlJdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, session);
                if (index < 2) {
                    mysqlJdbc.update("INSERT INTO ma_user_message (tenant_id, session_id, message_id, sequence_number, revision, actor_id, input_json, state)"
                            + " VALUES (?, ?, ?, 1, 1, 'actor', '[]', 'queued')", tenant, session, "umsg_" + session);
                }
            }
            return mysqlJdbc.queryForList("SELECT id FROM ma_user_message_queue ORDER BY id", Long.class);
        });
        try {
            assertThat(ids).hasSize(64);
            // 【補足】MAX(id) がインデックスだけで即答される（"Select tables optimized away"）ことを確認し、
            // 周回終端の取得がテーブル走査やロックを伴わない前提を保証する。
            transactions.executeWithoutResult(transaction -> assertThat(mysqlJdbc.queryForList(
                    "EXPLAIN SELECT MAX(id) FROM ma_user_message_queue")).singleElement()
                    .satisfies(row -> assertThat(row.get("extra")).isEqualTo("Select tables optimized away")));
            AtomicBoolean changedAfterSnapshot = new AtomicBoolean();
            var maxima = new ArrayList<Long>();
            var bounds = new ArrayList<List<Object>>();
            var pageSizes = new ArrayList<Integer>();
            var observed = new ManagedSchemaJdbcTemplate(mysqlJdbc.getDataSource()) {
                @Override
                public <T> T queryForObject(String sql, Class<T> type) {
                    assertThat(sql).isEqualTo("SELECT MAX(id) FROM ma_user_message_queue");
                    T value = super.queryForObject(sql, type);
                    maxima.add(((Number) value).longValue());
                    return value;
                }

                // 【補足】"stale-snapshot" セッションの状態を読む直前に一度だけ、別トランザクションで CLOSING に更新する。
                // これにより「周回開始後に閉じられたセッション」を決定的に再現する。キュー走査クエリについては
                // 範囲引数と取得件数を記録する。
                @Override
                public <T> List<T> query(String sql, RowMapper<T> mapper, Object... arguments) {
                    if (sql.startsWith("SELECT status FROM ma_session") && tenant.equals(arguments[0])
                            && "stale-snapshot".equals(arguments[1]) && changedAfterSnapshot.compareAndSet(false, true)) {
                        transactions.executeWithoutResult(transaction -> mysqlJdbc.update(
                                "UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?", tenant, "stale-snapshot"));
                    }
                    var rows = super.query(sql, mapper, arguments);
                    if (sql.startsWith("SELECT id, tenant_id, session_id FROM ma_user_message_queue")) {
                        assertThat(sql).contains("WHERE id > ? AND id <= ? ORDER BY id LIMIT 32");
                        bounds.add(List.of(arguments));
                        pageSizes.add(rows.size());
                    }
                    return rows;
                }
            };
            var sweep = new JdbcManagedUserMessageStore(observed, new ObjectMapper(), new RequestDigests(), mock(UserMessagePolicy.class));
            // 【補足】holder は自動コミットを切った生の JDBC 接続で、"busy" セッション行を FOR UPDATE で保持し続ける
            // （＝他のライフサイクル処理が作業中の状態を模擬）。最後に rollback してロックを解放する。
            try (var holder = mysqlJdbc.getDataSource().getConnection()) {
                holder.setAutoCommit(false);
                try (var lock = holder.prepareStatement("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ? FOR UPDATE")) {
                    lock.setBytes(1, ManagedSchemaKeys.identity(tenant));
                    lock.setBytes(2, ManagedSchemaKeys.identity("busy"));
                    try (var rows = lock.executeQuery()) {
                        assertThat(rows.next()).isTrue();
                    }
                    transactions.executeWithoutResult(transaction -> sweep.retireClosed());
                    assertThat(changedAfterSnapshot).isTrue();
                    transactions.executeWithoutResult(transaction -> {
                        assertThat(mysqlJdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, "busy")).isEqualTo("queued");
                        assertThat(mysqlJdbc.queryForObject("SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, "stale-snapshot")).isEqualTo("withdrawn");
                    });
                } finally {
                    holder.rollback();
                }
            }
            assertThat(bounds).containsExactly(List.of(0L, ids.getLast()));
            // 【補足】2 回目・3 回目の走査の前にそれぞれ 32 セッションを追加する。1 回目の追加後の走査は同じ周回の
            // 続き（固定終端のまま）で、"busy" はまだ queued。2 回目の追加後の走査で新しい周回が始まる。
            for (int scan = 1; scan <= 2; scan++) {
                int page = scan;
                transactions.executeWithoutResult(transaction -> {
                    for (int index = 0; index < 32; index++) {
                        String added = "new-" + page + "-" + index;
                        mysqlJdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, 'agent', 'ACTIVE', 0, 0)", tenant, added);
                        mysqlJdbc.update("INSERT INTO ma_user_message_queue (tenant_id, session_id) VALUES (?, ?)", tenant, added);
                    }
                });
                assertThat(maxima).containsExactly(ids.getLast());
                transactions.executeWithoutResult(transaction -> sweep.retireClosed());
                if (scan == 1) {
                    assertThat(maxima).containsExactly(ids.getLast());
                    assertThat(bounds.getLast()).containsExactly(ids.get(31), ids.getLast());
                    transactions.executeWithoutResult(transaction -> assertThat(mysqlJdbc.queryForObject(
                            "SELECT state FROM ma_user_message WHERE tenant_id = ? AND session_id = ?",
                            String.class, tenant, "busy")).isEqualTo("queued"));
                }
            }
            transactions.executeWithoutResult(transaction -> {
                long latest = mysqlJdbc.queryForObject("SELECT MAX(id) FROM ma_user_message_queue", Long.class);
                assertThat(maxima).containsExactly(ids.getLast(), latest);
                assertThat(bounds.getLast()).containsExactly(0L, latest);
                assertThat(pageSizes).containsExactly(32, 32, 32);
                assertThat(mysqlJdbc.queryForList("SELECT state FROM ma_user_message WHERE tenant_id = ?", String.class, tenant))
                        .containsOnly("withdrawn").hasSize(2);
                assertThat(mysqlJdbc.queryForList("SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ?"
                        + " AND session_id IN (?, ?)", Long.class, tenant, "busy", "stale-snapshot"))
                        .containsOnly(1L).hasSize(2);
                assertThat(mysqlJdbc.queryForList("SELECT queue_revision FROM ma_user_message_queue WHERE tenant_id = ?"
                        + " AND session_id NOT IN (?, ?)", Long.class, tenant, "busy", "stale-snapshot"))
                        .containsOnly(0L).hasSize(126);
                assertThat(mysqlJdbc.queryForList("SELECT revision FROM ma_user_message WHERE tenant_id = ?", Long.class, tenant))
                        .containsOnly(1L).hasSize(2);
            });
        } finally {
            transactions.executeWithoutResult(transaction -> {
                mysqlJdbc.update("DELETE FROM ma_user_message WHERE tenant_id = ?", tenant);
                mysqlJdbc.update("DELETE FROM ma_user_message_queue WHERE tenant_id = ?", tenant);
                mysqlJdbc.update("DELETE FROM ma_session WHERE tenant_id = ?", tenant);
            });
        }
    }
}
