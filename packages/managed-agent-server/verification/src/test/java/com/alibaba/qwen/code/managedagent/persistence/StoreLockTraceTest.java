package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static com.alibaba.qwen.code.managedagent.persistence.StoreLockTrace.Phase.*;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: テスト用ユーティリティ StoreLockTrace 自体のテスト（テストのテスト）。
// StoreLockTrace は DataSource をラップ（DelegatingDataSource）して、実行された SQL・バインド値・
// 接続番号・トランザクション番号・成否を Event として記録し、
// 「同じトランザクション内で、ma_session（セッションの親行＝root）を先に FOR UPDATE でロックしてから
// ma_turn や ma_session_head（従属行）に触っているか」というロック順序を検証する（assertOrder）。
// ロック順序が処理ごとに違うとデッドロックの原因になるため、各ストアのテストがこの検査を使う。
// ここでは、その検査が「誤った順序を見逃さない」「正しい順序を誤って拒否しない」ことを確かめる。
class StoreLockTraceTest {
    // 【補足】tenant_id / session_id で 1 行を FOR UPDATE ロックする SELECT を表す Event を手作りするヘルパー。
    // connection / tx は接続番号とトランザクション番号（同じ組なら同じトランザクション）。
    private static StoreLockTrace.Event event(StoreLockTrace.Phase phase, long connection, long tx, String table, String session) {
        return new StoreLockTrace.Event(phase, connection, tx, false,
                "select * from " + table + " where tenant_id = ? and session_id = ? for update",
                Map.of(1, "tenant", 2, session));
    }

    // 【補足】手作りの Event 列で、assertOrder が不正なロック順序の「偽の証明」を拒否することを検証する
    // （@ParameterizedTest + @ValueSource で、壊し方ごとに同じテストを 8 回実行する）。壊し方:
    // - missing: root のロックが無い / reverse: turn を root より先に触る / connection: root を別接続でロック
    // - commit, rollback: root のロック後にトランザクションが終わり、ロックが外れている
    // - session: 別セッションの root をロック / attempt, failed: 実行が成功していない（試行のみ・失敗）
    // 最後に、正しい順序（root → turn）なら例外にならないことも確認する。
    @ParameterizedTest
    @ValueSource(strings = {"missing", "reverse", "connection", "commit", "rollback", "session", "attempt", "failed"})
    void refusesFalseLockProofs(String damage) {
        var root = event(SUCCEEDED, 1, 1, "ma_session", "session");
        var turn = event(SUCCEEDED, 1, 1, "ma_turn", "session");
        var events = new ArrayList<StoreLockTrace.Event>();
        switch (damage) {
            case "missing" -> events.add(event(BEGIN, 1, 1, "", "session"));
            case "reverse" -> events.add(turn);
            case "connection" -> events.add(event(SUCCEEDED, 2, 1, "ma_session", "session"));
            case "commit", "rollback" -> {
                events.add(root);
                events.add(event(damage.equals("commit") ? COMMIT : ROLLBACK, 1, 1, "", "session"));
            }
            case "session" -> events.add(event(SUCCEEDED, 1, 1, "ma_session", "another-session"));
            case "attempt" -> events.add(event(ATTEMPT, 1, 1, "ma_session", "session"));
            case "failed" -> events.add(event(FAILED, 1, 1, "ma_session", "session"));
            default -> throw new IllegalArgumentException(damage);
        }
        events.add(turn);
        assertThatThrownBy(() -> StoreLockTrace.assertOrder(events, "tenant", "session", false)).isInstanceOf(AssertionError.class);
        StoreLockTrace.assertOrder(List.of(root, turn), "tenant", "session", false);
    }

    // 【補足】手作りの Event ではなく、実際に H2 へ JDBC で SQL を流し、StoreLockTrace が記録した結果から
    // 順序違反を検出できることを検証する（記録側の実装も含めた確認）。
    // 2 本の接続 first / second を使い、damage に応じて root のロックを省く・逆順にする・別接続で取る・
    // 途中でコミットする・別セッションをロックする、のいずれかを再現する。
    @ParameterizedTest
    @ValueSource(strings = {"missing", "reverse", "connection", "commit", "session"})
    void recordsAndRejectsActualJdbcOrderViolations(String damage) throws Exception {
        var trace = new StoreLockTrace(new DriverManagerDataSource("jdbc:h2:mem:bad-order-"
                + java.util.UUID.randomUUID() + ";DB_CLOSE_DELAY=-1", "sa", ""));
        try (var setup = trace.getConnection(); var statement = setup.createStatement()) {
            statement.execute("CREATE TABLE ma_session (tenant_id VARCHAR, session_id VARCHAR)");
            statement.execute("CREATE TABLE ma_turn (tenant_id VARCHAR, session_id VARCHAR)");
            statement.execute("INSERT INTO ma_session VALUES ('tenant', 'session'), ('tenant', 'another-session')");
            statement.execute("INSERT INTO ma_turn VALUES ('tenant', 'session')");
        }
        trace.clear();
        try (var first = trace.getConnection(); var second = trace.getConnection()) {
            first.setAutoCommit(false);
            second.setAutoCommit(false);
            if (damage.equals("reverse")) {
                read(first, "ma_turn", "session");
            }
            if (!damage.equals("missing")) {
                read(damage.equals("connection") ? second : first, "ma_session",
                        damage.equals("session") ? "another-session" : "session");
            }
            if (damage.equals("commit")) {
                first.commit();
            }
            read(first, "ma_turn", "session");
        }
        assertThatThrownBy(() -> trace.assertSessionBeforeTurn("tenant", "session")).isInstanceOf(AssertionError.class);
    }

    // 【補足】指定テーブルの 1 行を SELECT ... FOR UPDATE で読み、行があることを確認するヘルパー。
    private static void read(java.sql.Connection connection, String table, String session) throws Exception {
        try (var statement = connection.prepareStatement("select * from " + table
                + " where tenant_id = ? and session_id = ? for update")) {
            statement.setString(1, "tenant");
            statement.setString(2, session);
            try (var rows = statement.executeQuery()) {
                assertThat(rows.next()).isTrue();
            }
        }
    }

    // 【補足】ma_session_head（セッションヘッド）への FOR UPDATE の分類を検証する。
    // - mappedHead(): ジャーナル読み取り用に最適化された決まった形の SELECT だけが true。
    // - head(): ヘッド行を FOR UPDATE する SQL 全般（列や WHERE の順序が違っても）が true。
    // どの形のヘッドロックも root（ma_session）より後でなければならず、root より先に来ると拒否される。
    @Test
    void replayAuthorityHeadKeepsItsLockOrderButIsNotAnOptimizedJournalRead() {
        String select = "select " + ManagedSchemaProjection.SESSION_HEAD.columns().toLowerCase(java.util.Locale.ROOT)
                + " from ma_session_head where ";
        var journal = new StoreLockTrace.Event(SUCCEEDED, 1, 1, false,
                select + "tenant_id = ? and harness_session_id = ?"
                        + " and head_kind = 'managed_session' for update",
                Map.of(1, "tenant", 2, "session"));
        var authority = new StoreLockTrace.Event(SUCCEEDED, 1, 1, false,
                select + "head_kind = 'managed_session' and tenant_id = ? and harness_session_id = ? for update",
                Map.of(1, "tenant", 2, "session"));
        var checkpoint = new StoreLockTrace.Event(SUCCEEDED, 1, 1, false,
                "select latest_checkpoint_resource_id, harness_session_id from ma_session_head where"
                        + " tenant_id = ? and harness_session_id = ?"
                        + " and head_kind = 'managed_session' for update", journal.arguments());
        assertThat(journal.mappedHead()).isTrue();
        assertThat(authority.mappedHead()).isFalse();
        assertThat(authority.head()).isTrue();
        assertThat(checkpoint.mappedHead()).isFalse();
        assertThat(checkpoint.head()).isTrue();
        var root = event(SUCCEEDED, 1, 1, "ma_session", "session");
        StoreLockTrace.assertOrder(List.of(root, journal, checkpoint, authority, checkpoint), "tenant", "session", true);
        assertThatThrownBy(() -> StoreLockTrace.assertOrder(List.of(authority, root, journal),
                "tenant", "session", true)).isInstanceOf(AssertionError.class);
        assertThatThrownBy(() -> StoreLockTrace.assertOrder(List.of(checkpoint, root, journal),
                "tenant", "session", true)).isInstanceOf(AssertionError.class);
    }

    // 【補足】JDBC のバッチ実行（addBatch → executeBatch）で、バインド値が addBatch の時点でコピーされること
    // （後の setInt で上書きされない）、および executeBatch するまでは何も記録されないことを検証する。
    @Test
    void batchBindsAreCopiedAtAddAndRecordedOnlyAtExecution() throws Exception {
        var trace = new StoreLockTrace(new DriverManagerDataSource("jdbc:h2:mem:trace-batch", "sa", ""));
        try (var connection = trace.getConnection(); var create = connection.createStatement()) {
            create.execute("CREATE TABLE probe (id INTEGER PRIMARY KEY)");
            trace.clear();
            try (var statement = connection.prepareStatement("INSERT INTO probe VALUES (?)")) {
                statement.setInt(1, 1);
                statement.addBatch();
                statement.setInt(1, 2);
                statement.addBatch();
                assertThat(trace.events()).isEmpty();
                statement.executeBatch();
                assertThat(trace.events().stream().filter(event -> event.phase() == SUCCEEDED)
                        .map(event -> event.arguments().get(1))).containsExactly("1", "2");
            }
        }
    }

    // 【補足】prepareStatement（準備）だけでは記録されず、実行時に ATTEMPT → SUCCEEDED / FAILED が記録されること、
    // 主キー重複で失敗した 2 回目の実行は SUCCEEDED にならないこと、最後に接続クローズで CLOSE が記録されることを検証する。
    // 「失敗した SQL もロックを取った」と誤認しないための確認。
    @Test
    void preparationIsNotExecutionAndFailedExecutionIsNotSuccess() throws Exception {
        var trace = new StoreLockTrace(new DriverManagerDataSource("jdbc:h2:mem:trace", "sa", ""));
        try (var connection = trace.getConnection()) {
            connection.createStatement().execute("CREATE TABLE probe (id INTEGER PRIMARY KEY)");
            trace.clear();
            try (var statement = connection.prepareStatement("INSERT INTO probe VALUES (?)")) {
                statement.setInt(1, 1);
                assertThat(trace.events()).isEmpty();
                statement.executeUpdate();
                assertThatThrownBy(statement::executeUpdate).isInstanceOf(java.sql.SQLException.class);
            }
        }
        assertThat(trace.events().stream().map(StoreLockTrace.Event::phase)).containsExactly(ATTEMPT, SUCCEEDED, ATTEMPT, FAILED, CLOSE);
    }
}
