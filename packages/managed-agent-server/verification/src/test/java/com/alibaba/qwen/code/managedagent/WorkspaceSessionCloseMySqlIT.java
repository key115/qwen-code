package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: セッションの close（beginWorkspaceClose）を実 MySQL 上で検証する
// 結合テスト（ファイル名末尾 IT ＝ Maven Failsafe で実行される Integration Test）。
// H2 では再現できない MySQL 固有の挙動、つまり行ロック（SELECT ... FOR UPDATE）による直列化、
// REPEATABLE READ 分離レベルでの古いスナップショット、DB サーバー時刻（SQL_NOW）による期限判定を
// 複数スレッド・複数トランザクションで確認する。
// - 接続先はシステムプロパティ mysql.url / mysql.user / mysql.password で渡す（未指定なら失敗）。
// - テストごとに一意なデータベース（workspace_close_<UUID>）を作成し、終了時に DROP する。
// HTTP 層を含む H2 版の close テストは WorkspaceSessionCloseTest.java。
class WorkspaceSessionCloseMySqlIT {
    private static final String OWNER = "owner";
    private static final String ACTOR_DIGEST = "a".repeat(64);
    private static final String TOKEN = "mysql-close-writer-token-00000000";
    private DriverManagerDataSource source;
    private JdbcTemplate jdbc;
    private JdbcTemplate admin;
    private String schema;
    private TransactionTemplate transactions;
    private final ObjectMapper mapper = new ObjectMapper();

    // 【補足】各テストの前に、管理者接続で使い捨てデータベースを作り、そのデータベースを指す
    // DataSource / JdbcTemplate / TransactionTemplate を用意する。URL のデータベース名部分を
    // 正規表現で置き換えて接続先を切り替えている。
    @BeforeEach
    void setup() {
        String url = required("mysql.url");
        if (!url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = required("mysql.user");
        String password = System.getProperty("mysql.password", "");
        admin = new ManagedSchemaJdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "workspace_close_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
    }

    @AfterEach
    void removeTestSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }

    private void seedAction(String tenant, String session, String action, String state, String options) {
        jdbc.update("INSERT INTO ma_session_record (tenant_id,session_id,record_kind,"
                        + "domain,record_id,action_id,revision,action_version,state,options_json,gmt_create,first_sequence)"
                        + " VALUES (?,?,'ACTION','action',?,?,1,1,?,?,0,1)",
                tenant, session, action, action, state, options);
    }

    // 【補足】承認待ちの有効期限判定がアプリのクロック（ここでは 1970 年に固定）ではなく DB の時刻で
    // 行われることを検証する。DB 時刻で未来の期限なら turn_active で拒否、期限切れ（1）に変えると
    // close が受理され PENDING / CLOSING になる。承認待ちレコードは requested のまま残る（履歴保持）。
    // アプリサーバー間で時計がずれていても判定がぶれないようにするための設計。
    @Test
    void approvalExpiryUsesDatabaseTimeAndRetainsItsHistory() {
        var store = store(Clock.fixed(Instant.EPOCH, ZoneOffset.UTC));
        var tenant = UUID.randomUUID().toString();
        var session = create(store, tenant);
        var action = "tool_approval_" + UUID.randomUUID().toString().replace("-", "");
        long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW + "", java.sql.Timestamp.class).getTime();
        seedAction(tenant, session, action, "requested", "{\"expiresAt\":" + (now + 86_400_000) + "}");
        assertCode(outcome(() -> transaction(() -> store.beginWorkspaceClose(tenant, session, OWNER,
                ACTOR_DIGEST, "close", "digest", true))), "turn_active");
        jdbc.update("UPDATE ma_session_record SET options_json = ? WHERE record_kind = 'ACTION' AND tenant_id = ? AND action_id = ?",
                "{\"expiresAt\":1}", tenant, action);
        var admitted = transaction(() -> store.beginWorkspaceClose(tenant, session, OWNER,
                ACTOR_DIGEST, "close", "digest", true));
        assertThat(admitted.operation().state()).isEqualTo("PENDING");
        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ?"
                + " AND session_id = ?", String.class, tenant, session)).isEqualTo("CLOSING");
        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_record WHERE record_kind = 'ACTION' AND tenant_id = ? AND action_id = ?",
                String.class, tenant, action)).isEqualTo("requested");
    }

    // 【補足】close と書き込み元（writer）取得の競合を検証する。
    // 前半: close のトランザクションがコミット前の間、別スレッドの acquireWriter はロック待ちで
    //       ブロックされ（awaitBlocked で確認）、close コミット後に managed_session_not_writable で拒否される。
    //       書き込み元の先頭行（ma_session_head）も作られない。
    // 後半: close 前に取得済みの書き込み元は close 後も生き残り（hasLiveWriter=true）、新しい書き込み元への
    //       置き換えは拒否される。元の書き込み元が封印（seal）すると生存状態が解除される。
    @Test
    void closeSerializesNewWriterAndPreservesAnAlreadyAcquiredWriter() throws Exception {
        var first = store(Clock.systemUTC());
        var second = store(Clock.systemUTC());
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var tenant = UUID.randomUUID().toString();
        var session = create(first, tenant);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var started = new CountDownLatch(1);
            var queued = new java.util.concurrent.atomic.AtomicReference<Future<Object>>();
            transaction(() -> {
                var close = first.beginWorkspaceClose(tenant, session, OWNER, ACTOR_DIGEST, "close", "digest", true);
                queued.set(pool.submit(() -> {
                    started.countDown();
                    return outcome(() -> transaction(() -> journal.acquireWriter(tenant, session, TOKEN,
                            new AcquireWriterRequest("workspace", "late", 60_000L))));
                }));
                awaitBlocked(started, queued.get());
                return close;
            });
            assertCode(queued.get().get(5, TimeUnit.SECONDS), "managed_session_not_writable");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_head WHERE tenant_id = ?",
                Integer.class, tenant)).isZero();

        var another = create(first, tenant);
        long generation = transaction(() -> journal.acquireWriter(tenant, another, TOKEN,
                new AcquireWriterRequest("workspace", "original", 60_000L))).writerGeneration();
        transaction(() -> second.beginWorkspaceClose(tenant, another, OWNER, ACTOR_DIGEST, "close", "digest", true));
        assertThat(journal.hasLiveWriter(tenant, another)).isTrue();
        assertThatThrownBy(() -> transaction(() -> journal.acquireWriter(tenant, another, "b".repeat(32),
                new AcquireWriterRequest("workspace", "replacement", 60_000L))))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("managed_session_not_writable"));
        transaction(() -> journal.sealWriter(tenant, another, TOKEN,
                new SealWriterRequest("workspace", "original", generation)));
        assertThat(journal.hasLiveWriter(tenant, another)).isFalse();
    }

    // 【補足】REPEATABLE READ 分離レベルで、close のコミット待ちの間にキューに並んだ
    // 「ターン作成」と「承認への応答」が、古いスナップショット（ACTIVE）ではなくロック取得後の最新状態
    // （close 済み）を見て拒否されることを検証する。どちらも DB にレコードが残らないことも確認する。
    // MySQL の REPEATABLE READ では普通の SELECT はトランザクション開始時点のスナップショットを読むため、
    // ロック付き読み取りで最新状態を確認しないと close 済みセッションにターンが入り込んでしまう。
    @Test
    void closeCommitsBeforeQueuedTurnAndActionAdmissionsCanInspectTheSession() throws Exception {
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        var first = store(Clock.systemUTC());
        var second = store(Clock.systemUTC());
        var actions = new JdbcManagedActionStore(jdbc, second);
        var tenant = UUID.randomUUID().toString();
        var session = create(first, tenant);
        String action = "tool_approval_" + UUID.randomUUID().toString().replace("-", "");
        seedAction(tenant, session, action, "cancelled", "{}");
        try (var pool = Executors.newFixedThreadPool(2)) {
            var started = new CountDownLatch(2);
            var actionSnapshot = new CountDownLatch(1);
            var turns = new java.util.concurrent.atomic.AtomicReference<Future<Object>>();
            var responses = new java.util.concurrent.atomic.AtomicReference<Future<Object>>();
            transaction(() -> {
                var close = first.beginWorkspaceClose(tenant, session, OWNER, ACTOR_DIGEST, "close", "digest", true);
                turns.set(pool.submit(() -> {
                    started.countDown();
                    return outcome(() -> transaction(() -> second.insertTurnCommand(tenant, "CREATE_TURN", "turn",
                            "turn-digest", session, List.of(), "payload")));
                }));
                responses.set(pool.submit(() -> {
                    started.countDown();
                    return outcome(() -> transaction(() -> {
                        assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, session)).isEqualTo("ACTIVE");
                        actionSnapshot.countDown();
                        return actions.admit(tenant, session, OWNER, ACTOR_DIGEST,
                                "answer", "answer-digest", action, mapper.createObjectNode(), System.currentTimeMillis());
                    }));
                }));
                awaitBlocked(started, turns.get());
                awaitBlocked(actionSnapshot, responses.get());
                return close;
            });
            // With Workspace files enabled, a bound Session admits later Turns (#13112), so
            // the queued Turn reaches the Session status and sees the committed close.
            // Workspace ファイルを有効にした関連付け済みセッションは後続ターンを受け付ける（#13112）。
            // キューに入ったターンはセッションの状態判定まで進み、コミット済みのクローズを確認する。
            assertCode(turns.get().get(5, TimeUnit.SECONDS), "session_not_active");
            assertCode(responses.get().get(5, TimeUnit.SECONDS), "session_inactive");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ?", Integer.class, tenant)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE tenant_id = ? AND operation_kind = 'ACTION_RESPONSE'",
                Integer.class, tenant)).isZero();
    }

    // 【補足】すでに FAILED になった承認応答オペレーションと同じ要求を再送したとき、古いスナップショット
    // （ACTIVE）ではなくロック後の最新状態（CLOSING）に基づいて判定し、既存の FAILED オペレーションを
    // そのまま再生（replayed=true）して返すことを検証する。再試行回数（attempt_count=10）が増えず、
    // 配信待ち（deliverable）にも戻らない＝失敗済みの応答を勝手に再配信しないことを確認する。
    @Test
    void failedActionReplayUsesTheLockedSessionStatusAfterAnOlderSnapshot() throws Exception {
        transactions.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
        var store = store(Clock.systemUTC());
        var actions = new JdbcManagedActionStore(jdbc, store);
        var tenant = UUID.randomUUID().toString();
        var session = create(store, tenant);
        var action = "tool_approval_" + UUID.randomUUID().toString().replace("-", "");
        long now = System.currentTimeMillis();
        seedAction(tenant, session, action, "requested", "{\"inputRevision\":1,"
                + "\"policyRevision\":\"hosted-tool-approval/1\",\"expiresAt\":" + (now + 86_400_000) + "}");
        var body = mapper.createObjectNode().put("optionId", "allow").put("inputRevision", 1)
                .put("policyRevision", "hosted-tool-approval/1");
        String operationId = transaction(() -> actions.admit(tenant, session, OWNER, ACTOR_DIGEST,
                "answer", "answer-digest", action, body, now)).operation().operationId();
        jdbc.update("UPDATE ma_operation SET state = 'FAILED', phase = 'FAILED', delivery_state = 'CONFIRMED',"
                        + " admission_stage = 'JAVA_DURABLE', session_status_before = 'ACTIVE', receipt_id = 'rcpt-1',"
                        + " attempt_count = 10, budget_exempt_attempt = 0, available_at = 0, completed_at = 0,"
                        + " failure_code = 'action_response_delivery_failed' WHERE tenant_id = ? AND session_id = ? AND operation_id = ?",
                tenant, session, operationId);
        try (var pool = Executors.newSingleThreadExecutor()) {
            var snapshotRead = new CountDownLatch(1);
            Future<OperationAdmission> queued = transaction(() -> {
                jdbc.update("UPDATE ma_session SET status = 'CLOSING' WHERE tenant_id = ? AND session_id = ?", tenant, session);
                Future<OperationAdmission> response = pool.submit(() -> transaction(() -> {
                    assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                            String.class, tenant, session)).isEqualTo("ACTIVE");
                    snapshotRead.countDown();
                    return actions.admit(tenant, session, OWNER, ACTOR_DIGEST,
                            "answer", "answer-digest", action, body, now + 1);
                }));
                awaitBlocked(snapshotRead, response);
                return response;
            });
            var replay = queued.get(5, TimeUnit.SECONDS);
            assertThat(replay.replayed()).isTrue();
            assertThat(replay.operation().operationId()).isEqualTo(operationId);
            assertThat(replay.operation().state()).isEqualTo("FAILED");
            assertThat(replay.operation().failureCode()).isEqualTo("action_response_delivery_failed");
            assertThat(jdbc.queryForObject("SELECT attempt_count FROM ma_operation WHERE tenant_id = ? AND operation_id = ?",
                    Integer.class, tenant, operationId)).isEqualTo(10);
            assertThat(actions.deliverable(Long.MAX_VALUE)).isEmpty();
        }
    }

    // 【補足】close オペレーションの処理権（claim）の期限切れと引き継ぎを検証する。
    // サーバーインスタンス first（時計 2000 年）と second（時計 2099 年）を用意し、アプリの時計が
    // 大きくずれていても期限判定は DB 時刻で行われることを確かめる。
    // 1. first が処理権を取得 → second は取得できない
    // 2. DB 上で claim_until を過去にする → first は更新（renew）も完了（complete）もできない
    // 3. second が引き継ぎ、claimGeneration（世代番号）が増える → 古い世代の first は完了できない
    // 4. second が更新・完了でき、セッションは CLOSED、受領 ID（rcpt_）と session.closed イベントが 1 件
    // 世代番号で古い処理者の書き込みを弾く仕組みをフェンシングトークン（fencing token）と呼ぶ。
    @Test
    void expiredCloseClaimCannotRenewOrCompleteAndAnotherInstanceTakesOverUsingDatabaseTime() {
        var first = store(Clock.fixed(Instant.parse("2000-01-01T00:00:00Z"), ZoneOffset.UTC));
        var second = store(Clock.fixed(Instant.parse("2099-01-01T00:00:00Z"), ZoneOffset.UTC));
        var tenant = UUID.randomUUID().toString();
        var session = create(first, tenant);
        OperationAdmission admitted = transaction(() -> first.beginWorkspaceClose(tenant, session, OWNER,
                ACTOR_DIGEST, "close", "digest", true));
        String id = admitted.operation().operationId();
        var claimed = transaction(() -> first.claimOperation(tenant, session, id, "first", Duration.ofMinutes(1))).orElseThrow();
        assertThat(transaction(() -> second.claimOperation(tenant, session, id, "second", Duration.ofMinutes(1)))).isEmpty();
        jdbc.update("UPDATE ma_operation SET claim_until = (" + ManagedSchemaTime.SQL_NOW + " + -1000) WHERE tenant_id = ? AND session_id = ? AND operation_id = ?", tenant, session, id);
        assertThat(transaction(() -> first.renewLifecycleOperation(tenant, session, id, "first", claimed.claimGeneration(), Duration.ofMinutes(1)))).isFalse();
        assertThat(transaction(() -> first.completeOperation(tenant, session, id, "first", claimed.claimGeneration(), true))).isFalse();
        var takeover = transaction(() -> second.claimOperation(tenant, session, id, "second", Duration.ofMinutes(1))).orElseThrow();
        assertThat(takeover.claimGeneration()).isGreaterThan(claimed.claimGeneration());
        assertThat(transaction(() -> first.completeOperation(tenant, session, id, "first", claimed.claimGeneration(), true))).isFalse();
        assertThat(transaction(() -> second.renewLifecycleOperation(tenant, session, id, "second", takeover.claimGeneration(), Duration.ofMinutes(1)))).isTrue();
        assertThat(transaction(() -> second.completeOperation(tenant, session, id, "second", takeover.claimGeneration(), true))).isTrue();
        assertThat(first.requireSession(tenant, session).status()).isEqualTo("CLOSED");
        assertThat(first.findOperation(tenant, session, id).orElseThrow().receiptId()).startsWith("rcpt_");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND event_type = 'session.closed'",
                Integer.class, tenant)).isEqualTo(1);
    }

    // 【補足】close 処理の「生きている書き込み元がいるか」の判定（hasLiveWriter）が、コミット前の
    // リース更新を待ってから評価されることを検証する。
    // 1. 書き込み元を取得してから close を開始し、DB 上でリース期限を 750ms 後に縮める
    // 2. 別スレッドでリースを更新（renewWriter）するが、コミットを latch で止めておく
    // 3. 期限切れの時刻を過ぎるまで待つ（コミット済みの値だけ見ると期限切れに見える状態）
    // 4. 別接続で hasLiveWriter を呼ぶと、ロック待ちで 100ms 以内には結果が返らない
    // 5. 更新をコミットさせると hasLiveWriter は true を返す
    // ロックなしで読むと「期限切れ」と誤判定し、まだ書き込み中の書き込み元を無視して close を完了してしまう。
    @Test
    void closeWriterCheckWaitsForAnUncommittedRenewalBeforeEvaluatingExpiry() throws Exception {
        var first = store(Clock.systemUTC());
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var otherJournal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(new ManagedSchemaJdbcTemplate(source));
        var tenant = UUID.randomUUID().toString();
        var session = create(first, tenant);
        long generation = transaction(() -> journal.acquireWriter(tenant, session, TOKEN,
                new AcquireWriterRequest("workspace", "original", 60_000L))).writerGeneration();
        transaction(() -> first.beginWorkspaceClose(tenant, session, OWNER, ACTOR_DIGEST, "close", "digest", true));
        assertThat(first.requireSession(tenant, session).status()).isEqualTo("CLOSING");
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = (" + ManagedSchemaTime.SQL_NOW + " + 750) WHERE tenant_id = ? AND session_id = ?",
                tenant, session);
        var renewed = new CountDownLatch(1);
        var commit = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(2)) {
            var renewal = pool.submit(() -> transaction(() -> {
                journal.renewWriter(tenant, session, TOKEN,
                        new RenewWriterRequest("workspace", "original", generation, 60_000L));
                renewed.countDown();
                try {
                    assertThat(commit.await(5, TimeUnit.SECONDS)).isTrue();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError(interrupted);
                }
                return true;
            }));
            try {
                assertThat(renewed.await(5, TimeUnit.SECONDS)).isTrue();
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
                while (Boolean.TRUE.equals(jdbc.queryForObject("SELECT writer_lease_until > " + ManagedSchemaTime.SQL_NOW + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                        Boolean.class, tenant, session)) && System.nanoTime() < deadline) {
                    Thread.sleep(20);
                }
                assertThat(jdbc.queryForObject("SELECT writer_lease_until > " + ManagedSchemaTime.SQL_NOW + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                        Boolean.class, tenant, session)).isFalse();
                var checked = new CountDownLatch(1);
                var live = pool.submit(() -> {
                    checked.countDown();
                    return transaction(() -> otherJournal.hasLiveWriter(tenant, session));
                });
                assertThat(checked.await(5, TimeUnit.SECONDS)).isTrue();
                Boolean premature = null;
                try {
                    premature = live.get(100, TimeUnit.MILLISECONDS);
                } catch (TimeoutException expected) {
                    // The locking read must wait for the writer's pending renewal.
                    // ロック付き読み取りは、進行中の書き込み元のリース更新を待つ必要がある。
                }
                assertThat(premature).as("Close must wait for renewal commit; premature live-writer observation").isNull();
                commit.countDown();
                assertThat(renewal.get(5, TimeUnit.SECONDS)).isTrue();
                assertThat(live.get(5, TimeUnit.SECONDS)).isTrue();
            } finally {
                commit.countDown();
            }
        }
    }

    // 【補足】以下はヘルパー:
    // - store: スキーマを初期化し、指定クロックで ManagedAgentStore を作る（別インスタンスを模擬するため複数作る）
    // - create: ワークスペースと権限を（なければ）用意し、セッションを作成して ID を返す
    // - awaitBlocked: 別スレッドの処理が開始済みで、かつ 100ms 以内に終わらない＝ロック待ちであることを確認
    // - outcome: ManagedAgentException を戻り値として返し、別スレッドの拒否結果を後で検査できるようにする
    // - transaction: Supplier をトランザクション内で実行する
    private ManagedAgentStore store(Clock clock) {
        ManagedSchema.initialize(source);
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        return com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, mapper, clock, ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
    }

    private String create(ManagedAgentStore store, String tenant) {
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace WHERE tenant_id = ?", Integer.class, tenant) == 0) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, 'storage', 'Workspace', ?, ?, 'ACTIVE')",
                    tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, OWNER.getBytes(StandardCharsets.UTF_8));
        }
        return transaction(() -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId(tenant)
                .actorId(OWNER)
                .idempotencyKey(UUID.randomUUID().toString())
                .requestDigest("create")
                .agentId("qwen-code")
                .selection(new WorkspaceSelection("workspace", "."))
                .build())).sessionId();
    }

    private static void awaitBlocked(CountDownLatch started, Future<?> queued) {
        try {
            assertThat(started.await(5, TimeUnit.SECONDS)).isTrue();
            assertThrows(TimeoutException.class, () -> queued.get(100, TimeUnit.MILLISECONDS));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new AssertionError(interrupted);
        }
    }

    private static Object outcome(Supplier<Object> operation) {
        try {
            return operation.get();
        } catch (ManagedAgentException rejected) {
            return rejected;
        }
    }

    private static void assertCode(Object result, String code) {
        assertThat(result).isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo(code));
    }

    private <T> T transaction(Supplier<T> work) {
        return transactions.execute(ignored -> work.get());
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }
}
