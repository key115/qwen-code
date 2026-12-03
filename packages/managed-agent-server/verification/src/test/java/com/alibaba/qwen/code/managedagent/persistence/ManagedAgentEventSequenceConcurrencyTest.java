package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.awaitility.Awaitility.await;

// 【補足】このファイルの役割: Harness（Node 側のエージェント実行プロセス）から届いたイベントを記録する
// ManagedAgentStore.recordHarnessEvents() が、並行実行時にも公開イベントのシーケンス番号（lastSequence）を
// 欠番・重複なく採番することを検証するテスト。公開イベントはクライアントが「この番号以降」と差分取得するため、
// 番号が飛んだり重複したりするとイベントの取りこぼしや二重表示が起きる。
// projected=true のイベントは公開イベント（ma_public_event）に射影されて番号を消費し、false は内部記録のみで番号を消費しない。
// currentSessionId / awaitSessionLockWait は DB 依存のため protected にし、MySQL 版 IT で上書きしている。
class ManagedAgentEventSequenceConcurrencyTest {
    private static final String TENANT = "tenant-sequence";
    private static final String OWNER = "owner-sequence";
    private static final String EPOCH = "epoch-sequence";
    private JdbcTemplate jdbc;
    private TransactionTemplate transactions;
    private ManagedAgentStore store;

    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:event-sequence-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1"
                + ";LOCK_TIMEOUT=10000");
        return source;
    }

    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(
                new DataSourceTransactionManager(source));
        store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    // 【補足】競合の再現手順:
    //   1. 外側トランザクションで ma_session 行を FOR UPDATE でロックする
    //   2. 別スレッドでイベント 2 の記録を開始 → ロック待ちでブロックされたことを awaitSessionLockWait で確認
    //   3. 外側でイベント 1 を記録してコミット → ブロックが解け、イベント 2 が続いて記録される
    //   4. lastSequence が増えた分（projected なら 2、そうでなければ 1）だけ進み、Harness 側の最終イベント ID は 2
    //   5. さらにイベント 3 を記録し、公開イベントの番号が連番であることを確認する
    // 待たされた側が古い lastSequence を使って採番すると重複するので、ロック後に最新値を読み直す必要がある。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @Timeout(20)
    void waitingHarnessBatchKeepsCommittedPublicSequence(boolean projected)
            throws Exception {
        Admission turn = createTurn();
        long before = store.requireSession(TENANT, turn.sessionId()).lastSequence();

        try (var executor = Executors.newSingleThreadExecutor()) {
            Future<?> waiting = transactions.execute(status -> {
                Long blockerId = currentSessionId(jdbc);
                jdbc.queryForObject("SELECT version FROM ma_session WHERE"
                                + " tenant_id = ? AND session_id = ? FOR UPDATE",
                        Long.class, TENANT, turn.sessionId());
                Future<?> pending = executor.submit(() -> transactions.executeWithoutResult(
                        ignored -> store.recordHarnessEvents(TENANT, turn.sessionId(),
                                turn.turnId(), OWNER, EPOCH,
                                List.of(event(2, projected)))));
                awaitSessionLockWait(jdbc, blockerId);
                store.recordHarnessEvents(TENANT, turn.sessionId(), turn.turnId(),
                        OWNER, EPOCH, List.of(event(1, true)));
                return pending;
            });
            assertThat(waiting).isNotNull();
            waiting.get(5, TimeUnit.SECONDS);
        }

        long expected = before + (projected ? 2 : 1);
        assertThat(store.requireSession(TENANT, turn.sessionId()).lastSequence())
                .isEqualTo(expected);
        assertThat(store.findTurn(TENANT, turn.sessionId(), turn.turnId()))
                .get().satisfies(record -> assertThat(record.harnessLastEventId()).isEqualTo(2));
        transactions.executeWithoutResult(status -> store.recordHarnessEvents(TENANT,
                turn.sessionId(), turn.turnId(), OWNER, EPOCH, List.of(event(3, true))));
        assertThat(store.findEvents(TENANT, turn.sessionId(), before, 10))
                .extracting(record -> record.sequence())
                .containsExactlyElementsOf(projected
                        ? List.of(before + 1, before + 2, before + 3)
                        : List.of(before + 1, before + 2));
        assertThat(store.requireSession(TENANT, turn.sessionId()).lastSequence())
                .isEqualTo(expected + 1);
    }

    // 【補足】セッションのイベントストリーム行（ma_event_stream の SESSION 行）が無い異常状態では、
    // 黙って採番を始めずに IllegalStateException("Session stream is unavailable.") になることを確認する。
    @Test
    void missingSessionStreamKeepsItsUnavailableError() {
        Admission turn = createTurn();
        jdbc.update("DELETE FROM ma_public_event WHERE tenant_id = ? AND session_id = ?",
                TENANT, turn.sessionId());
        jdbc.update("DELETE FROM ma_event_stream WHERE tenant_id = ? AND session_id = ?"
                        + " AND stream_kind = 'SESSION' AND stream_id = ''",
                TENANT, turn.sessionId());

        assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                store.recordHarnessEvents(TENANT, turn.sessionId(), turn.turnId(),
                        OWNER, EPOCH, List.of(event(1, true)))))
                .isExactlyInstanceOf(IllegalStateException.class)
                .hasMessage("Session stream is unavailable.");
    }

    // 【補足】H2 版のフック。SESSION_ID() で自分の接続を識別し、information_schema.sessions で
    // 「自分がブロックしている BLOCKED セッションが ma_session の FOR UPDATE を実行中」になるまで待つ。
    protected Long currentSessionId(JdbcTemplate template) {
        return template.queryForObject("SELECT SESSION_ID()", Long.class);
    }

    protected void awaitSessionLockWait(JdbcTemplate template, Long blockerId) {
        await().atMost(Duration.ofSeconds(5)).untilAsserted(() ->
                assertThat(template.queryForList("SELECT executing_statement FROM"
                                        + " information_schema.sessions WHERE blocker_id = ?"
                                        + " AND session_state = 'BLOCKED'",
                                String.class, blockerId))
                        .singleElement().satisfies(statement ->
                                assertThat(statement).contains("ma_session", "FOR UPDATE")));
    }

    // 【補足】セッション作成 → ターン投入 → ターンの claim（OWNER が 1 分間担当）→ 受付記録、までを 1 トランザクションで行い、
    // イベントを記録できる状態のターンを返す。event() は Harness イベントを作る（projected なら公開用の text delta を付ける）。
    private Admission createTurn() {
        Admission turn = transactions.execute(status -> {
            Admission session = store.insertSessionCommand(TENANT,
                    "CREATE_SESSION", "create", "create-digest", "qwen-code",
                    "1", null, List.of(), null);
            Admission admitted = store.insertTurnCommand(TENANT,
                    "SUBMIT_TURN", "submit", "submit-digest", session.sessionId(),
                    List.of(Map.of("type", "text", "text", "hello")), "payload");
            assertThat(store.claimTurn(TENANT, session.sessionId(),
                    admitted.turnId(), OWNER, Duration.ofMinutes(1))).isPresent();
            store.recordAdmission(TENANT, session.sessionId(), admitted.turnId(),
                    OWNER, EPOCH, 0);
            return admitted;
        });
        assertThat(turn).isNotNull();
        return turn;
    }

    private static HarnessEvent event(long sourceId, boolean projected) {
        return new HarnessEvent(sourceId, "boot:" + EPOCH + ":" + sourceId,
                projected ? new ProjectedEvent("item.output_text.delta",
                        Map.of("text", "event-" + sourceId), false, null, null, null) : null);
    }
}
