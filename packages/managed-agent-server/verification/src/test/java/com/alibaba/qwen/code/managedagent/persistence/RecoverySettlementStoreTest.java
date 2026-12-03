package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ProjectedEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: ターン（turn = ユーザー入力 1 回分のエージェント実行）の「復旧の決着（recovery settlement）」を検証する。
// 背景: ハーネス（実際にエージェントを動かす実行環境）との通信で異常が起きると、ターンはすぐ失敗にせず
// 「復旧ブロック（RUNTIME_RECOVERY_BLOCKED）」の意図（intent）を記録し、後で再確認して最終的に失敗・完了を決める。
// このとき重要なのは:
// - 現在の担当者（dispatch_owner）と有効なリース（dispatch_lease_until）を持つ者だけが状態を変えられること
// - ユーザーのキャンセルなど、後からコミットされた決定を上書きしないこと
// - 失敗回数の予算（retry_count / consecutive_failures）や最初の診断メッセージを再確認で失わないこと
// 既定は H2。RecoverySettlementStoreMySqlIT が MySQL 上で同じテスト＋並行トランザクションのケースを実行する。
// 時計は Clock.fixed で固定し、時刻依存の判定を再現可能にしている。
class RecoverySettlementStoreTest {
    protected static final String TENANT = "tenant-recovery";
    protected static final String OWNER = "original-owner";
    protected JdbcTemplate jdbc;
    protected ManagedAgentStore store;
    protected TransactionTemplate transactions;
    protected String sessionId;
    protected String turnId;
    private final Clock clock = Clock.fixed(Instant.now(), ZoneOffset.UTC);

    // 【補足】テストごとに新しい H2 インメモリ DB。MySQL 版がオーバーライドする。
    protected DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:recovery-settlement-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000");
        return source;
    }

    // 【補足】共通の初期状態: セッション作成 → ターン投入 → OWNER がターンを claim（リース 1 分）→ 送信試行済みに印
    // → ハーネスがエポック "epoch-original" で受理（admission）。つまり「RUNNING で OWNER が担当中」のターンを用意する。
    @BeforeEach
    void setUp() {
        DataSource source = dataSource();
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        store = newStore();
        transactions.executeWithoutResult(status -> {
            Admission session = store.insertSessionCommand(TENANT, "CREATE_SESSION", "create-key",
                    "create-digest", "qwen-code", "1", null, List.of(), null);
            sessionId = session.sessionId();
            turnId = store.insertTurnCommand(TENANT, "SUBMIT_TURN", "submit-key", "submit-digest",
                    sessionId, List.of(Map.of("type", "text", "text", "task")), "payload").turnId();
            assertThat(store.claimTurn(TENANT, sessionId, turnId, OWNER, Duration.ofMinutes(1)))
                    .isPresent();
            store.markSubmissionAttempted(TENANT, sessionId, turnId, OWNER);
            store.recordAdmission(TENANT, sessionId, turnId, OWNER, "epoch-original", 1);
        });
    }

    // 【補足】復旧ブロックの意図を記録した後でストアを作り直しても（プロセス再起動の模擬）、DB に残った状態が
    // RUNNING + RUNTIME_RECOVERY_BLOCKED + 元の診断メッセージであり、担当者・リース期限・再試行回数が変わらないこと。
    // 意図の記録だけで担当者を手放さない（別ノードに横取りされない）ことの確認。
    @Test
    void intentSurvivesAStoreRestartWithoutReleasingItsLiveOwner() {
        TurnRecord before = turn();

        mark();
        ManagedAgentStore restarted = newStore();
        TurnRecord saved = restarted.findTurn(TENANT, sessionId, turnId).orElseThrow();

        assertThat(saved.status()).isEqualTo("RUNNING");
        assertThat(saved.errorCode()).isEqualTo(AgentStateStore.RUNTIME_RECOVERY_BLOCKED);
        assertThat(saved.errorMessage()).isEqualTo("hosted_harness_protocol_error: invalid response");
        assertThat(saved.dispatchOwner()).isEqualTo(OWNER);
        assertThat(saved.dispatchLeaseUntil()).isEqualTo(before.dispatchLeaseUntil());
        assertThat(saved.retryCount()).isEqualTo(before.retryCount());
        assertThat(saved.consecutiveFailures()).isEqualTo(before.consecutiveFailures());
    }

    // 【補足】手順:
    // 1. 再試行回数などを任意の値にした上で意図を記録し、さらに別メッセージで markTurnFailureRecovery、ランタイム復旧待ちとして park（担当解除）。
    // 2. requestRecoveryRecheck を 2 回呼ぶ。
    // 確認: 診断メッセージは最初のもののまま、失敗予算（12/9/2）は増えない、retryAfter は現在時刻、2 回目の再確認では
    // version（楽観ロック用の版数）が変わらない（冪等）。再確認を繰り返しても失敗予算を食い潰さないため。
    @Test
    void repeatedRechecksPreserveTheFailureBudgetAndOriginalDiagnostic() {
        jdbc.update("UPDATE ma_turn SET retry_count=12, consecutive_failures=9,"
                + " budget_exempt_failures=2 WHERE turn_id=?", turnId);
        mark();
        transactions.executeWithoutResult(status -> {
            assertThat(store.markTurnFailureRecovery(TENANT, sessionId, turnId, OWNER,
                    "a later transient read failed")).isTrue();
            assertThat(store.parkTurnForRuntimeRecovery(TENANT, sessionId, turnId, OWNER,
                    turn().errorMessage(), clock.millis() + 60_000)).isTrue();
        });
        TurnRecord parked = turn();
        assertThat(parked.dispatchOwner()).isNull();
        Boolean firstRecheck = transactions.execute(
                status -> store.requestRecoveryRecheck(TENANT, sessionId, turnId));
        assertThat(firstRecheck).isTrue();
        TurnRecord first = turn();
        Boolean secondRecheck = transactions.execute(
                status -> store.requestRecoveryRecheck(TENANT, sessionId, turnId));
        assertThat(secondRecheck).isTrue();
        TurnRecord repeated = turn();

        assertThat(repeated.errorMessage()).isEqualTo(parked.errorMessage());
        assertThat(repeated.retryCount()).isEqualTo(12);
        assertThat(repeated.consecutiveFailures()).isEqualTo(9);
        assertThat(repeated.budgetExemptFailures()).isEqualTo(2);
        assertThat(repeated.retryAfter()).isEqualTo(clock.millis());
        assertThat(repeated.version()).isEqualTo(first.version());
    }

    // 【補足】expired=false: 別の古い担当者 "stale-owner" として操作、expired=true: 正しい OWNER だがリース期限切れ。
    // どちらでも意図の記録・失敗確定は false、終了イベントの記録は "lease was lost" 例外になり、ターンは RUNNING のまま、
    // turn.failed イベントも出ないこと。担当権を失ったノードが結果を書き込む「ゾンビ書き込み」を防ぐ。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void staleOwnersAndExpiredLeasesCannotMarkOrFinish(boolean expired) {
        String owner = expired ? OWNER : "stale-owner";
        if (expired) {
            jdbc.update("UPDATE ma_turn SET dispatch_lease_until=? WHERE turn_id=?", clock.millis() - 1, turnId);
        }

        transactions.executeWithoutResult(status -> {
            assertThat(store.markTurnFailureRecovery(TENANT, sessionId, turnId, owner, "failure"))
                    .isFalse();
            assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, owner, "failure"))
                    .isFalse();
        });
        assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                store.recordHarnessEvents(TENANT, sessionId, turnId, owner, "epoch-original",
                        List.of(terminal("turn.completed", "COMPLETED")))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("lease was lost");

        assertThat(turn().status()).isEqualTo("RUNNING");
        assertThat(turn().errorCode()).isNull();
        assertNoFailureEvent();
    }

    // 【補足】意図の記録後にユーザーがキャンセルしたら（CANCELLING）、その後の失敗記録・失敗確定は拒否され、
    // キャンセルが優先されることを確認する。
    @Test
    void aUserCancellationCommittedAfterTheIntentCannotBeOverwritten() {
        mark();
        cancel();

        transactions.executeWithoutResult(status -> {
            assertThat(store.markTurnFailureRecovery(TENANT, sessionId, turnId, OWNER, "new failure"))
                    .isFalse();
            assertThat(store.failRecoveryBlockedTurn(TENANT, sessionId, turnId, OWNER, "failure"))
                    .isFalse();
        });

        assertThat(turn().status()).isEqualTo("CANCELLING");
        assertNoFailureEvent();
    }

    // 【補足】復旧ブロック中でも、元のリースのもとでハーネスから届いた残りのイベント（native tail）は公開イベントに反映される。
    // 同じ ID のイベントを 2 回送っても 1 回だけ記録（重複排除）、turn.completed でターンは COMPLETED になり担当者は外れる。
    // その後の終了イベントは担当者がいないので "lease was lost" で拒否されることを確認する。
    @Test
    void nativeTailIsProjectedOnceUnderTheOriginalLease() {
        mark();
        HarnessEvent chunk = new HarnessEvent(2, "boot:epoch-original:2",
                new ProjectedEvent("item.output_text.delta", Map.of("text", "native final output"),
                        false, null, null, null));
        transactions.executeWithoutResult(status -> {
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(chunk));
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original", List.of(chunk));
            store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                    List.of(new HarnessEvent(3, "boot:epoch-original:3",
                            new ProjectedEvent("turn.completed", Map.of(), true, "COMPLETED", null, null))));
        });
        assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                store.recordHarnessEvents(TENANT, sessionId, turnId, OWNER, "epoch-original",
                        List.of(terminal("turn.completed", "COMPLETED")))))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("lease was lost");
        assertThat(turn().status()).isEqualTo("COMPLETED");
        assertThat(turn().dispatchOwner()).isNull();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='turn.completed'", Integer.class, sessionId)).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='item.output_text.delta'", Integer.class, sessionId)).isEqualTo(1);
        assertNoFailureEvent();
    }

    // 【補足】OWNER として「ハーネスのプロトコル異常による復旧ブロック」の意図を記録する共通操作。
    protected void mark() {
        transactions.executeWithoutResult(status -> assertThat(store.markTurnFailureRecovery(TENANT,
                sessionId, turnId, OWNER, "hosted_harness_protocol_error: invalid response")).isTrue());
    }

    // 【補足】ユーザーからのキャンセルコマンドを投入する共通操作（commandEffect=true = 実際に効果があった）。
    protected void cancel() {
        transactions.executeWithoutResult(status -> assertThat(store.insertCancelCommand(TENANT,
                "CANCEL_TURN", "cancel-key", "cancel-digest", sessionId, turnId).commandEffect()).isTrue());
    }

    // 【補足】現在のターン行を読み直す。
    protected TurnRecord turn() {
        return store.findTurn(TENANT, sessionId, turnId).orElseThrow();
    }

    // 【補足】turn.failed の公開イベントが 1 件も出ていないこと（誤ってユーザーに失敗が通知されていないこと）を確認する。
    protected void assertNoFailureEvent() {
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE session_id=?"
                + " AND event_type='turn.failed'", Integer.class, sessionId)).isZero();
    }

    // 【補足】ターンを終了させるハーネスイベント（terminal=true）を作るヘルパー。
    protected HarnessEvent terminal(String type, String status) {
        return new HarnessEvent(2, "boot:epoch-original:2",
                new ProjectedEvent(type, Map.of(), true, status, null, null));
    }

    // 【補足】同じ DB・固定時計で ManagedAgentStore を作る。ワークスペースレジストリはモック。
    private ManagedAgentStore newStore() {
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(), clock, events -> {},
                mock(JdbcManagedWorkspaceRegistry.class), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }
}
