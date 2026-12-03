package com.alibaba.qwen.code.managedagent.persistence;

// 【補足】このファイルの役割: 「テナントガード（tenant guard）」による渋滞（convoy）・デッドロックが起きないことを、
// 実 MySQL（システムプロパティ mysql.url）で確認する結合テスト。
// 用語:
// - テナントガード: ma_tenant_guard テーブルの行ロック。テナント単位で排他が必要な処理（配置 placement、公開 publication）が取る。
// - セッションルート: ma_session の行。セッション単位の処理はまずここをロックして順序付ける。
// - convoy: 1 つの重いトランザクションがテナント全体のロックを握り続け、無関係なセッションの通常処理まで行列で待たされる現象（#13800）。
// 方針: 通常の処理（ライター更新、ジャーナル commit、ターン投入、ツール結果公開など）はテナントガードを取らずセッション行で順序付け、
// 本当にテナント排他が必要な受付だけがガードを取る。その場合も 5 秒の上限付きで待ち、503 tenant_guard_contended で素早く失敗する。
// 各テストは「ガードを外部で保持したまま（コミットしないトランザクション）」別スレッドで処理を走らせ、時間内に終わるか、
// 名前付きエラーで素早く失敗するかを確認する。InnoDB のギャップロックによるデッドロックは H2 では再現しないので MySQL 専用。

import com.alibaba.druid.pool.DruidDataSource;
import com.alibaba.qwen.code.managedagent.ExtensionRecordJournal;
import com.alibaba.qwen.code.managedagent.ManagedHookRecordContractTest;
import com.alibaba.qwen.code.managedagent.MySqlLockProbe;
import com.alibaba.qwen.code.managedagent.PublicationJournalFixture;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.BlockRecoveryRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.RenewWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DelegatingDataSource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.DefaultTransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.managedagent.persistence.PublicationVerification.verified;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * Witness for #13800: an externally held tenant guard row must not wedge
 * ordinary traffic of unrelated Sessions; admissions that legitimately
 * fence fail fast with a named error instead of out-waiting the caller.
 *
 * #13800 の検証。外部で保持されたテナントガード行が無関係なセッションの通常処理を止めてはなら
 * ない。正当にフェンスを必要とする受付は、呼び出し元の待ち時間を使い切らず、識別可能なエラーで
 * 速やかに失敗する。
 */
class ManagedSessionGuardConvoyIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    // A bounded acquisition fails after one GUARD_ACQUIRE_TIMEOUT_SECONDS
    // (5 s) wait. The ceiling is a fixed number rather than a multiple of
    // that constant, so raising the bound past it turns these arms red.
    // 制限付き取得は GUARD_ACQUIRE_TIMEOUT_SECONDS（5秒）の待機1回で失敗する。検証の上限はその定数の
    // 倍数でなく固定値なので、実装の上限をそれ以上に広げると失敗する。
    private static final long BOUNDED_FAILURE_CEILING_MS = 15_000;

    private DriverManagerDataSource source;
    private JdbcTemplate admin;
    private String schema;

    // 【補足】テストごとに gc_<UUID> という専用データベースを作り、URL の DB 名部分を差し替えて接続、スキーマを初期化する。
    @BeforeEach
    void openSchema() {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.matches("jdbc:mysql://[^/]+/[^?]+(?:\\?.*)?")) {
            throw new IllegalArgumentException("A MySQL test database URL is required");
        }
        String user = System.getProperty("mysql.user", "root");
        String password = System.getProperty("mysql.password", "");
        admin = new JdbcTemplate(new DriverManagerDataSource(url, user, password));
        schema = "gc_" + UUID.randomUUID().toString().replace("-", "");
        admin.execute("CREATE DATABASE " + schema);
        source = new DriverManagerDataSource(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema), user, password);
        ManagedSchema.initialize(source);
    }

    // 【補足】専用データベースを DROP する。トランザクションが漏れているとメタデータロック（MDL）待ちで止まるので、各テストは finally で必ずロールバックする。
    @AfterEach
    void removeSchema() {
        if (admin != null && schema != null) {
            admin.execute("DROP DATABASE IF EXISTS " + schema);
        }
    }

    // The v2 probe must never borrow a second pooled connection from
    // inside a transaction that already holds one — at saturation the pool
    // self-deadlocks even across distinct tenants with zero database lock
    // contention. Capping the pool at two and releasing four concurrent
    // acquires at once reproduces the old shape: every transaction waits on
    // its second borrow until the pool wait budget lapses. On the caller's
    // own connection the probe costs nothing.
    //
    // 日本語
    // v2 の確認処理（probe）は、すでに接続を 1 本持っているトランザクションの中から、プールの 2 本目の接続を
    // 借りてはならない。プールが満杯になると、DB のロック競合がまったく無い別テナント同士でもプール自体が
    // デッドロックする。プール上限を 2 にして 4 つのライター取得を同時に走らせると以前の問題が再現する:
    // どのトランザクションも 2 本目の借用を待ち続け、プールの待ち時間（maxWait）切れで失敗する。
    // 呼び出し元自身の接続で確認すれば追加コストはかからない。
    // 【補足】Druid プールの上限 2・待ち 3 秒で 4 テナントが同時に acquireWriter し、30 秒以内に全員が例外なく終わることを確認する。
    @Test
    void poolSaturationDoesNotDeadlockConcurrentAcquiresAcrossTenants() throws Exception {
        String url = System.getProperty("mysql.url");
        String user = System.getProperty("mysql.user", "root");
        String password = System.getProperty("mysql.password", "");
        var pool = new DruidDataSource();
        pool.setUrl(url.replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema));
        pool.setUsername(user);
        pool.setPassword(password);
        pool.setMaxActive(2);
        pool.setMaxWait(3_000L);
        String token = "w".repeat(32);
        try {
            var jdbc = new ManagedSchemaJdbcTemplate(pool);
            var manager = new DataSourceTransactionManager(pool);
            var transactions = new TransactionTemplate(manager);
            var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
            int callers = 4;
            var ready = new CountDownLatch(callers);
            var release = new CountDownLatch(1);
            try (var threads = Executors.newFixedThreadPool(callers)) {
                var futures = new ArrayList<Future<?>>();
                for (int i = 0; i < callers; i++) {
                    String tenant = "tenant-sat-" + i;
                    futures.add(threads.submit(() -> {
                        ready.countDown();
                        release.await();
                        return transactions.execute(ignored -> store.acquireWriter(tenant, "sat", token,
                                new AcquireWriterRequest("workspace-sat", "writer-sat-" + tenant, 60_000L)));
                    }));
                }
                assertThat(ready.await(10, TimeUnit.SECONDS)).isTrue();
                release.countDown();
                for (var future : futures) {
                    assertThatCode(() -> future.get(30, TimeUnit.SECONDS)).doesNotThrowAnyException();
                }
            }
        } finally {
            pool.close();
        }
    }

    // 【補足】このファイルの中心となるシナリオ。手順:
    // 1. victim / blocked の 2 セッションのライターを取り、blocked は復旧ブロック状態にする。ターン投入用セッションも作る。
    // 2. コミットしないトランザクションで、テナント全体の 2 つのガード（公開ガード lockTenant・配置ガード lockPlacement）を保持する。
    // 3. その間に別スレッドで、ライター更新・通常認可・フック登録の commit・blockRecovery を実行 → すべて完了する（待たされない）。
    // 4. 新しいライター取得（late）とライフサイクル認可は、ガードが必要なので 503 tenant_guard_contended で、上限時間内に失敗する。
    // 5. ターン投入はセッション行とフェンス行で順序付けるので成功する。
    // 6. 保持を解放すると late のライター取得が成功し、blocked の状態は変わっていない。
    @Test
    void heldTenantGuardsDoNotWedgeUnrelatedSessions() throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var transactions = new TransactionTemplate(manager);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String tenant = "tenant-a";
        String workspace = "workspace-a";
        String token = "w".repeat(32);
        var grant = transactions.execute(ignored -> store.acquireWriter(tenant, "victim", token,
                new AcquireWriterRequest(workspace, "writer-victim", 60_000L)));
        transactions.executeWithoutResult(ignored -> store.acquireWriter(tenant, "blocked", token,
                new AcquireWriterRequest(workspace, "writer-blocked", 60_000L)));
        var journalWriter = transactions.execute(ignored ->
                new ExtensionRecordJournal(store, tenant, workspace, "committer").open());
        jdbc.update("UPDATE ma_session_head SET recovery_status = 'BLOCKED_RESOURCE',"
                + " recovery_detail_code = 'a2-witness' WHERE tenant_id = ? AND session_id = ?"
                + " AND head_kind = 'MANAGED_SESSION'",
                tenant, "blocked");
        var agents = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), new ManagedAgentProperties(), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        String turnSession = transactions.execute(ignored -> agents.insertSessionCommand(tenant,
                "CREATE_SESSION", "turn-session", "digest-create", "qwen-code", null, null,
                List.of(), null)).sessionId();

        var holdTx = manager.getTransaction(new DefaultTransactionDefinition());
        try {
            // Hold both tenant-wide guards the way a fat lifecycle transaction
            // would, on a connection the test never commits.
            // テストがコミットしない接続で、重いライフサイクルトランザクションと同様にテナント全体の両
            // ガードを保持する。
            ToolPublicationRetentionStore.lockTenant(jdbc, tenant);
            JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenant);
            var templates = ManagedHookRecordContractTest.fixtures().get("templates");
            var data = new CommitResource("hook-data", "hook-data", 1, 2, sha256("{}"), "e30=");
            ObjectNode registration = templates.get("hook_registration").deepCopy();
            registration.withObject("/catalogRef").put("digest", data.digest());
            var request = journalWriter.requestDomain("witness-hold", "hook_registration",
                    registration, List.of(data), System.currentTimeMillis());
            try (var pool = Executors.newFixedThreadPool(4)) {
                var renewed = pool.submit(() -> transactions.execute(ignored -> store.renewWriter(tenant, "victim", token,
                        new RenewWriterRequest(workspace, "writer-victim", grant.writerGeneration(), 60_000L))));
                var authorized = pool.submit(() -> {
                    transactions.executeWithoutResult(ignored -> store.authorizeOrdinary(tenant, "victim", token,
                            new AuthorizeLifecycleRequest(workspace, "writer-victim", grant.writerGeneration())));
                    return null;
                });
                var committed = pool.submit(() -> transactions.execute(ignored -> journalWriter.commit(request)));
                var blockedAgain = pool.submit(() -> transactions.execute(ignored -> store.blockRecovery(tenant, "blocked", token,
                        new BlockRecoveryRequest(workspace, "writer-blocked", 1, "BLOCKED_RESOURCE", "a2-witness"))));
                renewed.get(30, TimeUnit.SECONDS);
                authorized.get(30, TimeUnit.SECONDS);
                blockedAgain.get(30, TimeUnit.SECONDS);

                // A record commit orders on its own Session row, which every
                // lifecycle admission locks before it writes, so a held tenant
                // guard neither parks nor names it.
                // レコードのコミットは専用のセッション行で順序付ける。すべてのライフサイクル受付は書き込み前
                // にこの行をロックするため、テナントガードを保持してもコミットは待機せず、ガード由来のエラー
                // にもならない。
                long commitBefore = System.nanoTime();
                assertThat(committed.get(30, TimeUnit.SECONDS).replayed()).isFalse();
                long commitElapsedMs = (System.nanoTime() - commitBefore) / 1_000_000;
                assertThat(commitElapsedMs).isLessThan(BOUNDED_FAILURE_CEILING_MS);
            }

            // The admission that legitimately fences fails fast and named.
            // It must run on a fresh thread: on the holder's own Thread the
            // call would join the held transaction and see no contention.
            // 正当にフェンスを使う受付は、識別可能なエラーで速やかに失敗する。保持者のスレッドでは保持中の
            // トランザクションに参加して競合を観測できないので、新しいスレッドで実行する必要がある。
            long before = System.nanoTime();
            try (var admissionPool = Executors.newSingleThreadExecutor()) {
                assertThatThrownBy(() -> admissionPool.submit(() -> transactions.executeWithoutResult(ignored ->
                        store.acquireWriter(tenant, "late", token,
                                new AcquireWriterRequest(workspace, "writer-late", 60_000L))))
                        .get(30, TimeUnit.SECONDS))
                        .isInstanceOf(java.util.concurrent.ExecutionException.class)
                        .satisfies(error -> {
                            var cause = error.getCause();
                            assertThat(cause).isInstanceOf(ManagedAgentException.class);
                            assertThat(((ManagedAgentException) cause).getStatus())
                                    .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                            assertThat(((ManagedAgentException) cause).getCode())
                                    .isEqualTo("tenant_guard_contended");
                        });
            }
            long elapsedMs = (System.nanoTime() - before) / 1_000_000;
            assertThat(elapsedMs).isLessThan(BOUNDED_FAILURE_CEILING_MS);

            // The lifecycle-authorisation lane fences through the same
            // bounded guards: a held row answers named and fast rather than
            // waiting out the caller's own budget behind it.
            // ライフサイクル認可の経路も同じ制限時間付きガードを使う。行が保持されていれば呼び出し元の
            // 待ち時間を使い切らず、短時間で識別可能なエラーを返す。
            long lifecycleBefore = System.nanoTime();
            try (var lifecyclePool = Executors.newSingleThreadExecutor()) {
                assertThatThrownBy(() -> lifecyclePool.submit(() -> transactions.executeWithoutResult(ignored ->
                        store.authorizeLifecycle(tenant, "victim", token,
                                new AuthorizeLifecycleRequest(workspace, "writer-victim", grant.writerGeneration()),
                                new RuntimeLifecycleAuthority("witness-operation", 1))))
                        .get(30, TimeUnit.SECONDS))
                        .isInstanceOf(java.util.concurrent.ExecutionException.class)
                        .satisfies(error -> {
                            var cause = error.getCause();
                            assertThat(cause).isInstanceOf(ManagedAgentException.class);
                            assertThat(((ManagedAgentException) cause).getStatus())
                                    .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                            assertThat(((ManagedAgentException) cause).getCode())
                                    .isEqualTo("tenant_guard_contended");
                        });
            }
            long lifecycleElapsedMs = (System.nanoTime() - lifecycleBefore) / 1_000_000;
            assertThat(lifecycleElapsedMs).isLessThan(BOUNDED_FAILURE_CEILING_MS);

            // A Turn submit no longer admits through the placement row: it
            // orders on its Session row and the storage's fence row instead,
            // so a held tenant guard neither parks nor names it.
            // ターン送信の受付は現在、配置行でなく自身のセッション行とストレージのフェンス行で順序付ける。
            // 保持中のテナントガードで待機せず、ガード由来のエラーも返さない。
            long submitBefore = System.nanoTime();
            try (var submitPool = Executors.newSingleThreadExecutor()) {
                var admitted = submitPool.submit(() -> transactions.execute(ignored -> agents.insertTurnCommand(tenant,
                        "turn.submit", "submit-witness", "a".repeat(64), turnSession, List.of(), "b".repeat(64))))
                        .get(30, TimeUnit.SECONDS);
                assertThat(admitted.turnId()).startsWith("turn_");
                assertThat(admitted.commandEffect()).isTrue();
            }
            assertThat((System.nanoTime() - submitBefore) / 1_000_000).isLessThan(BOUNDED_FAILURE_CEILING_MS);
        } finally {
            manager.rollback(holdTx);
        }

        // The hold is gone; the same admission now succeeds.
        // 保持がなくなると同じ受付が成功する。
        transactions.executeWithoutResult(ignored -> store.acquireWriter(tenant, "late", token,
                new AcquireWriterRequest(workspace, "writer-late", 60_000L)));
        // And the blocked neighbour reports its own blocked state unchanged.
        // 隣のブロックされた対象は、自身のブロック状態を変えずに報告する。
        assertThat(jdbc.queryForObject("SELECT CONCAT(recovery_status, ':', recovery_detail_code) FROM"
                + " ma_session_head WHERE tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'",
                String.class, tenant, "blocked")).isEqualTo("BLOCKED_RESOURCE:a2-witness");
    }

    // 【補足】文字列の SHA-256 を 16 進で返す（CommitResource のダイジェスト用）。
    private static String sha256(String value) throws NoSuchAlgorithmException {
        return HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
    }

    /**
     * A duplicate commit parked behind the winner must replay the winner
     * once the winner commits: the retry's snapshot is only allowed to be
     * pinned after the head row is locked, or it misses the winner's
     * transaction and the duplicate surfaces a 409 (#13800 R1). The
     * duplicate parks on the Session row, the commit's first statement, so
     * the wait shows there and not on the tenant guard; the plain replay
     * lookup that follows reads a snapshot taken after that wait.
     *
     * 先行コミットを待つ重複要求は、先行側のコミット後にその結果を再現する。
     * 再試行側のスナップショットを先頭行のロック後に初めて固定しないと、先行トランザクションが見えず
     * 重複要求に 409 を返してしまう（#13800 R1）。重複側が待つのはコミット最初の文が取るセッション行
     * で、テナントガードではない。その後の通常の再送検索は待機後のスナップショットを読む。
     */
    // 【補足】手順: 先行側（winner）が同じ commit をトランザクション内で実行して未コミットのまま保持 → 別スレッドで同じ要求を再送
    // → 再送側がテナントガードではなくセッション行（`ma_session`）で待っていることを sys.innodb_lock_waits で確認
    // → winner をコミット → 再送は replayed=true で同じ journalRevision を返す。最後に commitMcpRecord の記録が 1 件だけであることも確認。
    @Test
    void duplicateCommitReplaysOnceTheWinnerReleasesItsGuards() throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var transactions = new TransactionTemplate(manager);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String tenant = "tenant-a";
        String workspace = "workspace-a";
        String token = "w".repeat(32);
        var journalWriter = transactions.execute(ignored ->
                new ExtensionRecordJournal(store, tenant, workspace, "victim").open());

        var templates = ManagedHookRecordContractTest.fixtures().get("templates");
        var data = new CommitResource("hook-data", "hook-data", 1, 2, sha256("{}"), "e30=");
        ObjectNode registration = templates.get("hook_registration").deepCopy();
        registration.withObject("/catalogRef").put("digest", data.digest());
        var request = journalWriter.requestDomain("replay-window", "hook_registration",
                registration, List.of(data), System.currentTimeMillis());

        // The winner runs inside a held transaction: every statement has
        // executed and the head row is locked, but nothing is visible yet.
        // Roll the hold back on any failure path: a leaked transaction here
        // turns removeSchema's DROP DATABASE into an MDL hang.
        // 先行側は開いたままのトランザクション内で全 SQL 文を実行し、先頭行をロックしているが、
        // 変更はまだ見えない。失敗時はどの経路でもロールバックする。トランザクションが漏れると
        // removeSchema の DROP DATABASE がメタデータロック待ちで停止する。
        var winner = manager.getTransaction(new DefaultTransactionDefinition());
        try {
            var first = journalWriter.commit(request);
            try (var pool = Executors.newSingleThreadExecutor()) {
                var retry = pool.submit(() ->
                        transactions.execute(ignored -> journalWriter.commit(request)));
                awaitWaitingLock(jdbc, "`ma_session`");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM sys.innodb_lock_waits"
                        + " WHERE locked_table LIKE ?", Integer.class, "%ma_tenant_guard%")).isZero();
                manager.commit(winner);
                var second = retry.get(30, TimeUnit.SECONDS);
                assertThat(second.replayed()).isTrue();
                assertThat(second.journalRevision()).isEqualTo(first.journalRevision());
            }
        } finally {
            if (!winner.isCompleted()) {
                manager.rollback(winner);
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ? AND operation = 'commitMcpRecord'",
                Integer.class, tenant, "victim")).isOne();
    }

    /**
     * Workspace Session creation orders on the selected Workspace row, not
     * the tenant guard, so creations in different Workspaces of one tenant
     * run at once. Each inserts a Session, its stream, its command receipts
     * and its creation-mode claim into indexes those Workspaces share; a
     * locking probe of a missing key there would deadlock two of them
     * (InnoDB 1213). H2 takes no gap locks, so only MySQL shows it.
     *
     * 日本語
     * Workspace 上でのセッション作成は、テナントガードではなく選択した Workspace の行で順序付けるので、
     * 同じテナントでも別々の Workspace での作成は同時に進む。各作成はセッション本体・イベントストリーム・
     * コマンド受領証・作成モードの確保行を、それらの Workspace が共有するインデックスへ挿入する。
     * そこで「存在しないキーをロック付きで確認する」と、2 つの作成がデッドロックする（InnoDB エラー 1213）。
     * H2 はギャップロック（gap lock）を取らないので、この問題は MySQL でしか再現しない。
     *
     * 【補足】4 スレッド × 10 件ずつ同時にセッションを作成し、全件成功・件数一致を確認する。CsvSource の 2 引数は
     * (defaultSelection: Workspace を指定せず既定の ws-0 に作るか, sharedStorage: 全 Workspace が同じストレージを共有するか)。
     */
    @ParameterizedTest
    @CsvSource({"false, false", "false, true", "true, false", "true, true"})
    void concurrentWorkspaceSessionCreationsOfOneTenantDoNotDeadlock(
            boolean defaultSelection, boolean sharedStorage) throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        String tenant = "tenant-create";
        int writers = 4;
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var mounts = new ArrayList<ManagedAgentProperties.RuntimeBroker.WorkspaceMount>();
        for (int index = 0; index < writers; index++) {
            String storage = sharedStorage ? "storage" : "storage-" + index;
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state, is_default)"
                    + " VALUES (?, ?, 1, ?, 'Workspace', ?, ?, 'ACTIVE', ?)",
                    tenant, "ws-" + index, storage,
                    com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.CONFIG_REF,
                    com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile.POLICY_REF, index == 0);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES (?, ?, ?, 'OWNER')",
                    tenant, "ws-" + index, "actor".getBytes(StandardCharsets.UTF_8));
            if (!sharedStorage || index == 0) {
                mounts.add(new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(tenant, storage, "/tmp/create-" + storage));
            }
        }
        properties.getRuntimeBroker().setWorkspaceMounts(mounts);
        var registry = new JdbcManagedWorkspaceRegistry(jdbc);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(),
                ignored -> {}, registry, properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var service = new com.alibaba.qwen.code.managedagent.session.ManagedAgentService(store,
                new com.alibaba.qwen.code.managedagent.model.RequestDigests(),
                org.mockito.Mockito.mock(com.alibaba.qwen.code.managedagent.session.HarnessCoordinator.class),
                org.mockito.Mockito.mock(com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector.class),
                registry, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        int perWriter = 10;
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(writers)) {
            List<Future<Integer>> runs = new ArrayList<>();
            for (int writer = 0; writer < writers; writer++) {
                String workspace = "ws-" + writer;
                var selection = defaultSelection ? null
                        : new com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection(workspace, ".");
                runs.add(pool.submit(() -> {
                    start.await();
                    for (int index = 0; index < perWriter; index++) {
                        String key = workspace + "-create-" + index;
                        transactions.execute(ignored -> service.createWorkspaceSession(tenant, "actor", key,
                                "qwen-code", null, null, null, List.of(), selection));
                    }
                    return perWriter;
                }));
            }
            start.countDown();
            for (var run : runs) {
                assertThat(run.get(120, TimeUnit.SECONDS)).isEqualTo(perWriter);
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ? AND session_kind = 'PUBLIC'",
                Integer.class, tenant)).isEqualTo(writers * perWriter);
        if (defaultSelection) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE tenant_id = ?"
                            + " AND session_kind = 'PUBLIC' AND workspace_id = 'ws-0'",
                    Integer.class, tenant)).isEqualTo(writers * perWriter);
        }
    }

    /**
     * Commits of different Sessions in one tenant now run at once. Every
     * revision publishes a new resource; a locking probe of each missing key
     * would gap-lock the tenant-shared resource index, and two Sessions
     * inserting into one gap would deadlock (InnoDB 1213). The probe-first
     * write keeps them apart. H2 takes no gap locks, so only MySQL shows it.
     *
     * 日本語
     * 同じテナント内の別々のセッションのコミットは、現在は同時に実行される。各リビジョンは新しいリソースを公開する。
     * 存在しないキーをそれぞれロック付きで確認すると、テナント共有のリソースインデックスにギャップロックがかかり、
     * 同じギャップへ挿入する 2 セッションがデッドロックする（InnoDB 1213）。先にロックなしで確認してから書き込む
     * 方式（probe-first write）で両者を分離している。H2 はギャップロックを取らないので MySQL でしか再現しない。
     *
     * 【補足】4 スレッドがそれぞれ別セッションでモニター記録のチェーン（フィクスチャ monitorChainCases）を次々コミットし、
     * すべて 120 秒以内に完了する（デッドロックで失敗しない）ことを確認する。
     */
    @Test
    void concurrentCommitsOfOneTenantDoNotDeadlock() throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var chains = com.alibaba.qwen.code.managedagent.ManagedExtensionProjectionContractTest.fixtures()
                .required("monitorChainCases");
        int writers = 4;
        var start = new CountDownLatch(1);
        try (var pool = Executors.newFixedThreadPool(writers)) {
            List<Future<Integer>> runs = new ArrayList<>();
            for (int writer = 0; writer < writers; writer++) {
                String prefix = "gap-" + writer;
                runs.add(pool.submit(() -> {
                    start.await();
                    int committed = 0;
                    int chainIndex = 0;
                    for (var chain : chains) {
                        String session = prefix + "-" + chainIndex++;
                        var journal = transactions.execute(ignored ->
                                new ExtensionRecordJournal(store, "tenant-a", "workspace-a", session).open());
                        int index = 0;
                        for (var revision : chain.required("revisions")) {
                            String command = "gap-" + index++;
                            transactions.executeWithoutResult(ignored -> journal.commitMonitor(command,
                                    revision.required("monitorRun"), revision.required("occurredAt").longValue()));
                            committed++;
                        }
                    }
                    return committed;
                }));
            }
            start.countDown();
            for (var run : runs) {
                assertThat(run.get(120, TimeUnit.SECONDS)).isPositive();
            }
        }
    }

    /**
     * Ordinary publication lanes take neither tenant guard: reserve,
     * producer/dispatch, finish, prepareAdmission and commitReceipt all
     * complete within the bound while placement and the publication guard
     * are both externally held, for a Workspace-shared and a Session-isolated
     * original binding. That also shows none takes either guard after its
     * Session root (designs 2026-11-04-managed-publication-tenant-guards and
     * 2026-11-04-managed-publication-placement).
     *
     * 通常の公開経路はどちらのテナントガードも取らない。Workspace 共有とセッション分離の両方の元
     * バインディングで、配置ガードと公開ガードを外から保持しても reserve、生成・配送、finish、
     * prepareAdmission、commitReceipt が時間内に完了する。セッションのルートを取った後にも両ガードを
     * 取らないことが分かる（設計 2026-11-04-managed-publication-tenant-guards、
     * 2026-11-04-managed-publication-placement）。
     */
    // 【補足】ツール出力公開（publication）の各段階 reserve → verifyDispatch → finish → prepareAdmission → commitReceipt を、
    // 両テナントガードを保持した状態で 1 段階ずつ実行し、いずれも completesWhileHeld（上限時間内に完了）を満たすことを確認する。
    // sessionIsolated で、Workspace 共有のバインディングとセッション分離のバインディングの両方を試す。
    // objects はインライン保存しか使わない前提のダミー実装（外部ストレージに触れたら AssertionError）。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false, true})
    void heldTenantGuardsBoundPublicationLaneEntries(boolean sessionIsolated) throws Exception {
        var journal = sessionIsolated ? PublicationJournalFixture.createSessionIsolated(source)
                : PublicationJournalFixture.create(source);
        var jdbc = journal.jdbc;
        var manager = journal.manager;
        String tenant = "tenant-1";
        var key = journal.binding.get("sessionKey");

        // The apply lane orders on its Session root and accepts a bounded
        // tenant quota overshoot, so held guards neither park nor name it.
        // 適用の経路は自身のセッションルートで順序付け、テナントのクォータを一定量超えることを許容する。
        // そのためガードが保持されていても待機せず、ガード由来のエラーにもならない。
        var hold = holdBothTenantGuards(jdbc, manager, tenant);
        try {
            completesWhileHeld(() -> {
                journal.reserve();
                return null;
            });
        } finally {
            manager.rollback(hold);
        }
        journal.reserve();

        ToolPublicationObjectStore objects = new ToolPublicationObjectStore() {
            @Override
            public InputStream openRange(String key, long offset, long length, Runnable guard) {
                guard.run();
                try (InputStream full = open(key)) {
                    byte[] bytes = full.readAllBytes();
                    return new java.io.ByteArrayInputStream(bytes, (int) offset, (int) length);
                } catch (java.io.IOException error) {
                    throw new IllegalStateException(error);
                }
            }
            @Override
            public void putIfAbsent(String objectKey, byte[] bytes) {
                throw new AssertionError("Inline fixture expected");
            }

            @Override
            public InputStream open(String objectKey) {
                throw new AssertionError("Inline fixture expected");
            }

            @Override
            public void validateConfiguration() {
            }
        };
        var data = new ToolPublicationDataStore(jdbc, journal.manager, journal.store,
                journal.sessions, objects, Duration.ofMinutes(2), Duration.ofSeconds(30),
                new ToolPublicationDataStore.VerificationBudget(16 * 1024 * 1024,
                        Duration.ofMinutes(25)));
        var envelope = JSON.createObjectNode().put("executionStatus", "error");
        envelope.putArray("responseParts");
        envelope.set("capture", JSON.createObjectNode().put("captureStatus", "unavailable")
                .put("captureReason", "storage_failed").put("previewTruncated", false)
                .put("deliveryStatus", "pending").putNull("manifest"));
        var execution = journal.executions.findByExecutionCallId("execution-1");
        hold = holdBothTenantGuards(jdbc, manager, tenant);
        try {
            assertThat(completesWhileHeld(() -> journal.store.verifyDispatch(execution, "pub-1",
                    PublicationJournalFixture.PUBLICATION_TOKEN)).path("publicationId").asText())
                    .isEqualTo("pub-1");
            completesWhileHeld(() -> verified(data).finish(key, "pub-1", PublicationJournalFixture.PUBLICATION_TOKEN,
                    "finish", envelope.toString().getBytes(StandardCharsets.UTF_8)));
        } finally {
            manager.rollback(hold);
        }
        var outcome = JSON.createObjectNode().put("schemaVersion", 1).put("decision", "blocked")
                .putNull("manifestRef");
        outcome.set("envelope", envelope);
        var history = JSON.createObjectNode()
                .put("messageId", "11111111-1111-4111-8111-111111111111")
                .put("timestamp", "2026-10-06T00:00:00Z").put("model", "test");
        history.putArray("parts").addObject().put("text", "Shell capture unavailable");
        outcome.set("history", history);

        hold = holdBothTenantGuards(jdbc, manager, tenant);
        JsonNode root;
        try {
            root = completesWhileHeld(() -> data.prepareAdmission(key, "pub-1", "writer-1", 1,
                    PublicationJournalFixture.WRITER_TOKEN, outcome));
        } finally {
            manager.rollback(hold);
        }

        long sequence = journal.sequence + 1;
        var payload = JSON.createObjectNode().put("executionCallId", "execution-1")
                .put("historyRevision", sequence).putNull("resultRef");
        payload.set("toolOutcomeRef", root);
        payload.putArray("resources");
        String records = journal.event(sequence, "tool.receipt", payload)
                + PublicationJournalFixture.COMMIT_MARKER;
        var request = new CommitTransactionRequest("workspace-1", "writer-1", 1, journal.revision,
                journal.sequence, "receipt", "recordToolResult", "execution-1",
                root.path("digest").asText(), sequence, sequence, 1,
                PublicationJournalFixture.digest(records), journal.commitDigest,
                PublicationJournalFixture.digest(records), 1, null, 2,
                Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)),
                PublicationJournalFixture.digest(records),
                List.of(new CommitResource(root.path("resourceId").asText(),
                        "managed-tool-outcome", 1, root.path("byteLength").asLong(),
                        root.path("digest").asText(), null)));
        var admission = new ToolPublicationAdmissionStore(jdbc, journal.manager,
                journal.sessions, data);

        hold = holdBothTenantGuards(jdbc, manager, tenant);
        try {
            assertThat(completesWhileHeld(() -> admission.commitReceipt(key, "pub-1",
                    PublicationJournalFixture.WRITER_TOKEN, request)).path("historyRevision").asLong())
                    .isEqualTo(sequence);
        } finally {
            manager.rollback(hold);
        }
    }

    // 【補足】通常（インライン）のツール結果公開 publishToolResult は、両テナントガードが保持されていても 10 秒以内に成功する。
    @Test
    void ordinaryToolResultPublishesWhileBothTenantGuardsAreHeld() throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var transactions = new TransactionTemplate(manager);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        transactions.executeWithoutResult(status -> store.acquireWriter(TENANT, "inline", TOKEN,
                new AcquireWriterRequest(WORKSPACE, "writer-inline", 60_000L)));
        try (var pool = Executors.newSingleThreadExecutor()) {
            var hold = manager.getTransaction(new DefaultTransactionDefinition());
            try {
                JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, TENANT);
                ToolPublicationRetentionStore.lockTenant(jdbc, TENANT);
                var published = pool.submit(() -> transactions.execute(status ->
                        store.publishToolResult(TENANT, "inline", TOKEN, inlineToolResult())))
                        .get(10, TimeUnit.SECONDS);
                assertThat(published.resourceId()).isEqualTo("inline-result");
            } finally {
                manager.rollback(hold);
            }
        }
    }

    // 【補足】セッション inline-one の公開処理を「新規リソースの存在確認 SELECT」の直後で一時停止させ（PauseAfterDataSource）、
    // その間に別セッション inline-two の公開が完了できることを確認する。存在確認がテナント共有インデックスをロックしていないことの検証。
    // 最後に一時停止を解除し、両方の公開が成功してリソースが 2 件になる。
    @Test
    void toolResultPublishesToAnotherSessionWhileNewResourceIsProbed() throws Exception {
        var pausing = new PauseAfterDataSource(source, "SELECT " + ManagedSchemaProjection.RESOURCE.columns()
                + " FROM ma_resource WHERE tenant_id = ?");
        var jdbc = new ManagedSchemaJdbcTemplate(pausing);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(pausing));
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        for (String session : List.of("inline-one", "inline-two")) {
            transactions.executeWithoutResult(status -> store.acquireWriter(TENANT, session, TOKEN,
                    new AcquireWriterRequest(WORKSPACE, "writer-inline", 60_000L)));
        }
        try (var first = Executors.newSingleThreadExecutor(task -> new Thread(task, "paused"));
                var second = Executors.newSingleThreadExecutor()) {
            pausing.enabled = true;
            var pending = first.submit(() -> transactions.execute(status ->
                    store.publishToolResult(TENANT, "inline-one", TOKEN, inlineToolResult())));
            try {
                assertThat(pausing.reached.await(10, TimeUnit.SECONDS)).isTrue();
                var published = second.submit(() -> transactions.execute(status ->
                        store.publishToolResult(TENANT, "inline-two", TOKEN, inlineToolResult())))
                        .get(10, TimeUnit.SECONDS);
                assertThat(published.resourceId()).isEqualTo("inline-result");
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(1);
            } finally {
                pausing.release.countDown();
            }
            assertThat(pending.get(10, TimeUnit.SECONDS).resourceId()).isEqualTo("inline-result");
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource", Integer.class)).isEqualTo(2);
    }

    // 【補足】"tool output" という小さなインラインのツール結果を公開する要求を作る。
    private static ManagedSessionStoreModels.PublishToolResultRequest inlineToolResult() {
        byte[] bytes = "tool output".getBytes(StandardCharsets.UTF_8);
        return new ManagedSessionStoreModels.PublishToolResultRequest(WORKSPACE, "writer-inline", 1,
                "inline-result", "managed-tool-result-content", 1, bytes.length,
                ToolPublicationContract.sha256(bytes), Base64.getEncoder().encodeToString(bytes));
    }

    // 【補足】公開ガード保持中でも、ツール出力の読み取りリース（ma_read_lease）の延長は完了する。
    // innodb_lock_wait_timeout を 5 秒にして、もしロック待ちに入ればすぐ失敗するようにしている。
    @Test
    void readLeaseRenewalCompletesWhileTenantGuardIsHeld() throws Exception {
        var journal = PublicationJournalFixture.create(source);
        var jdbc = journal.jdbc;
        var retention = new ToolPublicationRetentionStore(jdbc, journal.manager);
        var transactions = new TransactionTemplate(journal.manager);
        var hold = journal.manager.getTransaction(new DefaultTransactionDefinition());
        try {
            ToolPublicationRetentionStore.lockTenant(jdbc, "tenant-1");
            completesWhileHeld(() -> transactions.execute(ignored -> {
                jdbc.execute("SET SESSION innodb_lock_wait_timeout = 5");
                try (var lease = retention.read("tenant-1", "session-1")) {
                    long expiry = ToolPublicationRetentionStore.now(jdbc)
                            + ToolPublicationRetentionStore.READ_BUDGET_MILLIS / 2;
                    assertThat(jdbc.update("UPDATE ma_read_lease SET expires_at = ?", expiry)).isEqualTo(1);
                    lease.check();
                    assertThat(jdbc.queryForObject("SELECT expires_at FROM ma_read_lease", Long.class))
                            .isGreaterThan(expiry);
                }
                return null;
            }));
        } finally {
            journal.manager.rollback(hold);
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease", Integer.class)).isZero();
    }

    // 【補足】期限切れの出力捕捉（ma_output_capture）行をフェンスする処理は、テナントガードと対象行が保持されていると
    // 上限時間内に tenant_guard_contended で失敗する（DB の lock wait timeout 20 秒まで待たない）。解放後は成功し、状態は FENCED になる。
    @Test
    void expiredReservationFenceHasABoundedNamedWait() throws Exception {
        var journal = PublicationJournalFixture.create(source);
        var jdbc = journal.jdbc;
        String scope = ToolPublicationDataStore.scope("tenant-1", "workspace-1", "expired-session");
        String digest = ToolPublicationRetentionStore.hash("expired-session");
        jdbc.update("INSERT INTO ma_output_capture (scope_ref, tenant_id, workspace_id, session_id,"
                + " publication_id, execution_call_id, capture_id, binding_json, binding_digest, token_hash, state,"
                + " expires_at, capture_bytes, producer_bytes, admission_bytes)"
                + " VALUES (?, 'tenant-1', 'workspace-1', 'expired-session', 'expired', 'expired', 'expired', '{}', ?, ?,"
                + " 'OPEN', 0, 1, 1, 1)", scope, digest, digest);
        var transactions = new TransactionTemplate(journal.manager);
        var hold = journal.manager.getTransaction(new DefaultTransactionDefinition());
        try {
            ToolPublicationRetentionStore.lockTenant(jdbc, "tenant-1");
            jdbc.queryForList("SELECT publication_id FROM ma_output_capture WHERE scope_ref = ? FOR UPDATE", scope);
            assertFastGuardFailure(() -> transactions.execute(ignored -> {
                jdbc.execute("SET SESSION innodb_lock_wait_timeout = 20");
                return journal.reserve();
            }));
        } finally {
            journal.manager.rollback(hold);
        }
        journal.reserve();
        assertThat(jdbc.queryForObject("SELECT state FROM ma_output_capture WHERE scope_ref = ?", String.class, scope))
                .isEqualTo("FENCED");
    }

    // 【補足】壊れたリソースの隔離（quarantine）はセッションルートの下で処理されるので、テナントガード保持中でも完了し、
    // リソースは QUARANTINED、捕捉行には隔離フラグが立つ。
    @Test
    void quarantineUnderASessionRootCompletesWhileTenantGuardIsHeld() throws Exception {
        var journal = PublicationJournalFixture.create(source);
        journal.reserve();
        var jdbc = journal.jdbc;
        String scope = ToolPublicationDataStore.scope("tenant-1", "workspace-1", "session-1");
        jdbc.update("INSERT INTO ma_resource (tenant_id, workspace_id, session_id,"
                + " resource_id, kind, schema_version, byte_length, sha256, storage_kind, state, scope_ref,"
                + " publication_id, slot_key, capture_state, capture_object_key, object_key, operation_id, gmt_create)"
                + " VALUES ('tenant-1', 'workspace-1', 'session-1', 'corrupt-resource',"
                + " 'managed-tool-result-content', 1, 1, ?, 'TOOL_PUBLICATION', 'PUBLISHED', ?, 'pub-1',"
                + " 'segment:stdout:0', 'VERIFIED', 'corrupt-object', 'corrupt-object', 'op', "
                + ManagedSchemaTime.SQL_NOW + ")",
                ToolPublicationRetentionStore.hash("corrupt-resource"), scope);
        var retention = new ToolPublicationRetentionStore(jdbc, journal.manager);
        var transactions = new TransactionTemplate(journal.manager);
        var hold = journal.manager.getTransaction(new DefaultTransactionDefinition());
        try {
            ToolPublicationRetentionStore.lockTenant(jdbc, "tenant-1");
            completesWhileHeld(() -> transactions.execute(ignored -> {
                try (var lease = retention.read("tenant-1", "session-1")) {
                    lease.check();
                    retention.quarantineResource(scope, "corrupt-resource", "corrupt-object");
                }
                return null;
            }));
        } finally {
            journal.manager.rollback(hold);
        }
        assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE resource_id = 'corrupt-resource'",
                String.class)).isEqualTo("QUARANTINED");
        assertThat(jdbc.queryForObject("SELECT CASE WHEN is_quarantined THEN 1 ELSE 0 END FROM ma_output_capture",
                Integer.class)).isEqualTo(1);
    }

    // 【補足】ma_session（ライター更新で）または ma_session_head（FOR UPDATE で）の行が保持されていると、読み取りリースの取得は
    // 上限時間内に tenant_guard_contended で失敗し、解放後は成功する。リースは使い終わると残らない。
    @Test
    void heldSessionRowsBoundRetentionReads() throws Exception {
        var journal = PublicationJournalFixture.create(source);
        var retention = new ToolPublicationRetentionStore(journal.jdbc, journal.manager);
        try (var lease = retention.read("tenant-1", "session-1")) {
            lease.check();
        }

        for (String table : List.of("ma_session", "ma_session_head")) {
            var hold = journal.manager.getTransaction(new DefaultTransactionDefinition());
            try {
                if ("ma_session".equals(table)) {
                    journal.sessions.renewWriter("tenant-1", "session-1", PublicationJournalFixture.WRITER_TOKEN,
                            new RenewWriterRequest("workspace-1", "writer-1", 1, 60_000L));
                } else {
                    journal.jdbc.query("SELECT session_id FROM ma_session_head"
                                    + " WHERE tenant_id = ? AND session_id = ? FOR UPDATE",
                            (row, index) -> row.getString("session_id"), "tenant-1", "session-1");
                }
                assertFastGuardFailure(() -> retention.read("tenant-1", "session-1"));
            } finally {
                journal.manager.rollback(hold);
            }
            try (var lease = retention.read("tenant-1", "session-1")) {
                lease.check();
            }
            assertThat(journal.jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease", Integer.class)).isZero();
        }
    }

    /**
     * The writer-acquisition lane takes the placement guard before reading
     * the drain fence: begin paths insert drain rows only after locking
     * placement, so checking the drain first used to hold its gap lock and
     * deadlock with a lifecycle holding placement. Now the lifecycle side
     * always completes, the writer fails with the named fence conflict, and
     * an unrelated Session of the same tenant still acquires (#13800 R1).
     *
     * 日本語
     * ライター取得の経路は、ドレイン（drain、セッションを閉じる準備で新規書き込みを止める状態）のフェンスを読む前に
     * 配置ガード（placement guard）を取る。開始経路は配置をロックしてからドレイン行を挿入するため、以前のように
     * ドレインを先に確認するとそのギャップロックを保持したまま、配置を持つライフサイクル側とデッドロックしていた。
     * 現在はライフサイクル側が必ず完了し、ライターは名前付きのフェンス競合エラーで失敗し、同じテナントの無関係な
     * セッションは引き続きライターを取得できる（#13800 R1）。
     */
    // 【補足】手順: 配置ガードを保持 → 別スレッドでライター取得（ma_tenant_guard 待ちになるのを確認）→ 保持側でドレイン行を挿入
    // → ロールバック → ライター取得が例外なく終わり、InnoDB のデッドロック件数が増えていないことを確認。
    // その後ドレインをコミットした状態を再現すると、victim のライター取得は 409 managed_session_lifecycle_active、無関係な neighbor は成功する。
    @Test
    void writerAcquisitionOrdersPlacementBeforeTheDrainFence() throws Exception {
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var transactions = new TransactionTemplate(manager);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        String tenant = "tenant-a";
        String workspace = "workspace-a";
        String token = "w".repeat(32);
        transactions.executeWithoutResult(ignored -> store.acquireWriter(tenant, "victim",
                token, new AcquireWriterRequest(workspace, "writer-victim", 60_000L)));

        // Hold lifecycle's placement guard: the begin path always locks it
        // before inserting a drain row.
        // 開始経路はドレイン行を挿入する前に必ず配置ガードを取得するので、ライフサイクル側の配置ガードを
        // 保持する。
        var lifecycle = manager.getTransaction(new DefaultTransactionDefinition());
        try {
            JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenant);
            long deadlocksBefore = MySqlLockProbe.innodbDeadlocks(jdbc);
            try (var pool = Executors.newSingleThreadExecutor()) {
                var writer = pool.submit(() -> transactions.executeWithoutResult(ignored ->
                        store.acquireWriter(tenant, "victim", token,
                                new AcquireWriterRequest(workspace, "writer-victim", 60_000L))));
                awaitWaitingLock(jdbc, "ma_tenant_guard");
                // The begin path's drain insert must complete inside the same
                // transaction window: a drain-first writer order would have the
                // writer holding this gap and deadlock the pair.
                // 開始経路のドレイン行挿入は、同じトランザクションの時間枠内で完了しなければならない。
                // ライターが「ドレイン確認を先に行う」順序だと、ライターがこのギャップを保持してしまい両者がデッドロックする。
                jdbc.update("INSERT INTO ma_session_head (tenant_id,"
                                + " harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, 'HARNESS', 'DRAINING', " + ManagedSchemaTime.SQL_NOW + ", "
                                + ManagedSchemaTime.SQL_NOW + ")"
                                + " ON DUPLICATE KEY UPDATE phase = 'DRAINING', claim_lease_until = NULL", tenant, "victim", "victim");
                manager.rollback(lifecycle);
                // Collected only after the rollback: until then the writer is
                // parked on the placement row the hold owns. A deadlock victim
                // or a lock-wait timeout surfaces here.
                // ロールバック後にだけ結果を取得する。それまでは保持側が所有する配置行で書き込み側が待機して
                // いる。デッドロックの犠牲やロック待ちのタイムアウトはここで判明する。
                assertThatCode(() -> writer.get(30, TimeUnit.SECONDS)).doesNotThrowAnyException();
                assertThat(MySqlLockProbe.innodbDeadlocks(jdbc) - deadlocksBefore)
                        .as("no InnoDB deadlock must form between lifecycle placement and writer admission")
                        .isZero();
            }
        } finally {
            if (!lifecycle.isCompleted()) {
                manager.rollback(lifecycle);
            }
        }
        // A real lifecycle would commit the drain instead of rolling it
        // back; replay that final state explicitly.
        // 実際のライフサイクルではドレインをロールバックせずコミットするため、その最終状態を明示的に再現
        // する。
        transactions.executeWithoutResult(ignored ->
                jdbc.update("INSERT INTO ma_session_head (tenant_id,"
                                + " harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified)"
                                + " VALUES (?, ?, ?, 'HARNESS', 'DRAINING', " + ManagedSchemaTime.SQL_NOW + ", "
                                + ManagedSchemaTime.SQL_NOW + ")"
                                + " ON DUPLICATE KEY UPDATE phase = 'DRAINING', claim_lease_until = NULL", tenant, "victim", "victim"));
        assertThatThrownBy(() -> transactions.executeWithoutResult(ignored ->
                store.acquireWriter(tenant, "victim", token,
                        new AcquireWriterRequest(workspace, "writer-victim", 60_000L))))
                .isInstanceOf(ManagedAgentException.class)
                .satisfies(error -> {
                    assertThat(((ManagedAgentException) error).getStatus()).isEqualTo(409);
                    assertThat(((ManagedAgentException) error).getCode())
                            .isEqualTo("managed_session_lifecycle_active");
                });
        transactions.executeWithoutResult(ignored -> store.acquireWriter(tenant, "neighbor",
                token, new AcquireWriterRequest(workspace, "writer-neighbor", 60_000L)));
    }

    /**
     * Writer acquisition must hold the Session root exclusively before an
     * ordinary writer can queue on it. The acquisition pauses after
     * the acquisition's first root UPSERT, then an ordinary blockRecovery of the
     * same Session queues on the root; releasing the pause must let both
     * complete without an InnoDB deadlock.
     *
     * 日本語
     * ライター取得は、通常のライターがセッションルート（ma_session 行）に並ぶ前に、そのルートを排他的に確保しなければ
     * ならない。テストではライター取得をルートへの最初の UPSERT 直後で一時停止させ、その間に同じセッションの通常の
     * blockRecovery をルートに並ばせる。一時停止を解除したとき、両方が InnoDB デッドロックなしに完了する必要がある。
     */
    // 【補足】一時停止のきっかけは "INSERT INTO ma_session (" で始まる SQL（ルートへの UPSERT）。
    @Test
    void writerAcquisitionHoldsTheSessionRootExclusivelyAgainstOrdinaryWriters() throws Exception {
        assertNoDeadlockAgainstOrdinaryWriter("INSERT INTO ma_session (",
                (store, grant) -> store.acquireWriter(TENANT, "victim", TOKEN,
                        new AcquireWriterRequest(WORKSPACE, "writer-victim", 60_000L)));
    }

    /**
     * Ordinary authorisation reads the drain admission off the head row;
     * it must lock the Session root before that read, or it holds the head
     * while waiting for the root that an ordinary writer holds while
     * waiting for the head (#13800).
     *
     * 通常の認可は、先頭行からドレインの受付状態を読む。この読み取りより先にセッションルートをロック
     * しないと、先頭行を保持してルートを待つ側と、ルートを保持して先頭行を待つ通常の書き込み側が競合
     * する（#13800）。
     */
    // 【補足】一時停止のきっかけはドレイン受付状態を読む SQL。ここで止めても通常ライターとデッドロックしないことを確認する。
    @Test
    void ordinaryAuthorizationLocksTheSessionRootBeforeTheHead() throws Exception {
        assertNoDeadlockAgainstOrdinaryWriter("SELECT phase FROM ma_session_head WHERE phase <> 'OPEN'",
                (store, grant) -> {
                    store.authorizeOrdinary(TENANT, "victim", TOKEN,
                            new AuthorizeLifecycleRequest(WORKSPACE, "writer-victim", grant.writerGeneration()));
                    return null;
                });
    }

    // 【補足】ワークスペースのライフサイクル操作（CLOSE）の完了処理は公開ガードを必要とする。ガード保持中は上限時間内に
    // tenant_guard_contended で失敗し、操作行は変化せずセッションは CLOSING のまま。解放後に完了すると CLOSED・COMPLETED・CONFIRMED になり、
    // session.closed イベントが 1 件だけ出ることを確認する。
    @Test
    void heldPublicationGuardBoundsLifecycleCompletion() throws Exception {
        var fixture = new WorkspaceLifecycleStoreTest.Fixture(source);
        String operationId = fixture.transactions.execute(ignored -> fixture.store.beginWorkspaceLifecycle(
                "tenant", fixture.session, StoreModels.OperationKind.CLOSE, "owner", "a".repeat(64),
                "close", "digest", true, 2).operation().operationId());
        var operation = fixture.transactions.execute(ignored -> fixture.store.claimOperation(
                "tenant", fixture.session, operationId, "worker", Duration.ofMinutes(5)).orElseThrow());
        var effects = fixture.transactions.execute(ignored -> fixture.lifecycle.recoverEffects(operation));
        assertThat(effects.path("neverInitialized").asBoolean()).isTrue();
        var before = fixture.store.findOperation("tenant", fixture.session, operationId).orElseThrow();
        var manager = new DataSourceTransactionManager(source);
        var hold = manager.getTransaction(new DefaultTransactionDefinition());
        try {
            ToolPublicationRetentionStore.lockTenant(fixture.jdbc, "tenant");
            assertFastGuardFailure(() -> fixture.transactions.execute(ignored -> fixture.store.completeOperation(
                    "tenant", fixture.session, operationId, "worker", operation.claimGeneration(), true)));
            assertThat(fixture.store.findOperation("tenant", fixture.session, operationId).orElseThrow())
                    .isEqualTo(before);
            assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("CLOSING");
        } finally {
            manager.rollback(hold);
        }
        assertThat(fixture.transactions.<Boolean>execute(ignored -> fixture.store.completeOperation(
                "tenant", fixture.session, operationId, "worker", operation.claimGeneration(), true))).isTrue();
        assertThat(fixture.store.requireSession("tenant", fixture.session).status()).isEqualTo("CLOSED");
        var completed = fixture.store.findOperation("tenant", fixture.session, operationId).orElseThrow();
        assertThat(completed.state()).isEqualTo("COMPLETED");
        assertThat(completed.deliveryState()).isEqualTo("CONFIRMED");
        assertThat(completed.receiptId()).isNotBlank();
        assertThat(fixture.jdbc.queryForObject(
                "SELECT COUNT(*) FROM ma_public_event WHERE tenant_id = ? AND session_id = ? AND event_type = 'session.closed'",
                Integer.class, "tenant", fixture.session)).isEqualTo(1);
    }

    private static final String TENANT = "tenant-a";
    private static final String WORKSPACE = "workspace-a";
    private static final String TOKEN = "w".repeat(32);

    // 【補足】一時停止させる側の処理（ストアとライター付与情報を受け取る関数型インターフェース）。
    private interface PausedCall {
        Object run(JdbcManagedSessionStore store, ManagedSessionStoreModels.WriterGrant grant);
    }

    // 【補足】共通手順: "paused" スレッドで処理を実行し trigger の SQL 直後で停止 → 別スレッドで通常の blockRecovery を実行し、
    // ロック待ちに入ったことを確認 → 停止を解除 → 両方が例外なく完了し、InnoDB のデッドロック件数が増えていないこと。
    private void assertNoDeadlockAgainstOrdinaryWriter(String trigger, PausedCall paused) throws Exception {
        var pausing = new PauseAfterDataSource(source, trigger);
        var jdbc = new ManagedSchemaJdbcTemplate(pausing);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(pausing));
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc);
        var grant = transactions.execute(ignored -> store.acquireWriter(TENANT, "victim", TOKEN,
                new AcquireWriterRequest(WORKSPACE, "writer-victim", 60_000L)));
        long deadlocksBefore = MySqlLockProbe.innodbDeadlocks(jdbc);
        try (var pausedThread = Executors.newSingleThreadExecutor(task -> new Thread(task, "paused"));
                var ordinaryThread = Executors.newSingleThreadExecutor()) {
            pausing.enabled = true;
            var pausedCall = pausedThread.submit(() -> transactions.execute(ignored -> paused.run(store, grant)));
            assertThat(pausing.reached.await(10, TimeUnit.SECONDS)).isTrue();
            var ordinary = ordinaryThread.submit(() -> transactions.execute(ignored ->
                    store.blockRecovery(TENANT, "victim", TOKEN, new BlockRecoveryRequest(WORKSPACE,
                            "writer-victim", grant.writerGeneration(), "BLOCKED_RESOURCE", "root-order"))));
            MySqlLockProbe.awaitLockWaits(jdbc, schema, 1, "the ordinary writer");
            pausing.release.countDown();
            assertThatCode(() -> pausedCall.get(30, TimeUnit.SECONDS)).doesNotThrowAnyException();
            assertThatCode(() -> ordinary.get(30, TimeUnit.SECONDS)).doesNotThrowAnyException();
        } finally {
            pausing.release.countDown();
        }
        assertThat(MySqlLockProbe.innodbDeadlocks(jdbc) - deadlocksBefore)
                .as("ordinary writers and the paused call must not form an InnoDB deadlock")
                .isZero();
    }

    /** Pauses the thread named "paused" right after its first statement that starts with the trigger.
     * スレッド名が paused の処理を、指定した文字列で始まる最初の SQL 文を実行した直後に一時停止
     * する。
     */
    // 【補足】Connection と PreparedStatement を java.lang.reflect.Proxy（動的プロキシ）で包み、SQL 実行後に条件に合えば
    // CountDownLatch で待たせる仕掛け。条件: enabled が true、実行系メソッド（execute*）、スレッド名が "paused"、SQL が trigger で始まる、
    // まだ一度も止めていない（fired の CAS）。reached で「止まった」ことを通知し、release が来るまで最大 30 秒待つ。
    private static final class PauseAfterDataSource extends DelegatingDataSource {
        private final String trigger;
        private final CountDownLatch reached = new CountDownLatch(1);
        private final CountDownLatch release = new CountDownLatch(1);
        private final AtomicBoolean fired = new AtomicBoolean();
        private volatile boolean enabled;

        private PauseAfterDataSource(DataSource source, String trigger) {
            super(source);
            this.trigger = trigger;
        }

        @Override
        public Connection getConnection() throws SQLException {
            return wrap(super.getConnection());
        }

        @Override
        public Connection getConnection(String user, String password) throws SQLException {
            return wrap(super.getConnection(user, password));
        }

        private Connection wrap(Connection connection) {
            return (Connection) Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {Connection.class},
                    (proxy, method, args) -> {
                        try {
                            Object result = method.invoke(connection, args);
                            if (!method.getName().equals("prepareStatement")
                                    || !(result instanceof PreparedStatement statement)) {
                                return result;
                            }
                            String sql = (String) args[0];
                            return Proxy.newProxyInstance(getClass().getClassLoader(),
                                    new Class<?>[] {PreparedStatement.class}, (prepared, call, values) -> {
                                        try {
                                            Object value = call.invoke(statement, values);
                                            if (enabled && call.getName().startsWith("execute")
                                                    && "paused".equals(Thread.currentThread().getName())
                                                    && sql.startsWith(trigger) && fired.compareAndSet(false, true)) {
                                                reached.countDown();
                                                if (!release.await(30, TimeUnit.SECONDS)) {
                                                    throw new AssertionError("Paused call was never released");
                                                }
                                            }
                                            return value;
                                        } catch (InvocationTargetException error) {
                                            throw error.getCause();
                                        }
                                    });
                        } catch (InvocationTargetException error) {
                            throw error.getCause();
                        }
                    });
        }
    }

    // 【補足】sys.innodb_lock_waits（MySQL の sys スキーマのロック待ち一覧）を 100ms 間隔で最大 10 秒ポーリングし、
    // 指定テーブルでロック待ちが発生するまで待つ。
    private static void awaitWaitingLock(JdbcTemplate jdbc, String table)
            throws InterruptedException {
        for (int attempt = 0; attempt < 100; attempt++) {
            Integer waits = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM sys.innodb_lock_waits WHERE locked_table LIKE ?",
                    Integer.class, "%" + table + "%");
            if (waits != null && waits > 0) {
                return;
            }
            Thread.sleep(100);
        }
        throw new AssertionError("Timed out waiting for a lock wait on " + table);
    }

    // Runs the action on a fresh thread, so it cannot join the holder's
    // transaction, and requires it to finish within the hot-path bound.
    // 保持側のトランザクションに参加しないよう別スレッドで処理を実行し、高頻度経路の時間上限内に完了
    // することを確認する。
    // 【注意: 実装との差異】このコメントの内容は直後の holdBothTenantGuards ではなく、その下の
    // completesWhileHeld() の説明になっている。holdBothTenantGuards 自体は「コミットしないトランザクションを開き、
    // 配置ガードと公開（テナント）ガードの両方をロックしたまま、その TransactionStatus を返す」処理。
    // 呼び出し側は finally で manager.rollback(hold) してロックを解放する。
    private static org.springframework.transaction.TransactionStatus holdBothTenantGuards(JdbcTemplate jdbc,
            DataSourceTransactionManager manager, String tenant) {
        var hold = manager.getTransaction(new DefaultTransactionDefinition());
        JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenant);
        ToolPublicationRetentionStore.lockTenant(jdbc, tenant);
        return hold;
    }

    // 【補足】処理を新しいスレッドで実行し（保持側のトランザクションに参加させないため）、上限時間内に完了したことを確認して結果を返す。
    private static <T> T completesWhileHeld(Callable<T> action) throws Exception {
        long before = System.nanoTime();
        try (var pool = Executors.newSingleThreadExecutor()) {
            T result = pool.submit(action).get(30, TimeUnit.SECONDS);
            assertThat((System.nanoTime() - before) / 1_000_000).isLessThan(BOUNDED_FAILURE_CEILING_MS);
            return result;
        }
    }

    // 【補足】処理を新しいスレッドで実行し、503 tenant_guard_contended で失敗すること、しかも上限時間内に失敗したことを確認する。
    private static void assertFastGuardFailure(Callable<Object> action) throws Exception {
        long before = System.nanoTime();
        try (var pool = Executors.newSingleThreadExecutor()) {
            assertThatThrownBy(() -> pool.submit(action).get(30, TimeUnit.SECONDS))
                    .isInstanceOf(ExecutionException.class)
                    .satisfies(error -> {
                        var cause = error.getCause();
                        assertThat(cause).isInstanceOf(ManagedAgentException.class);
                        assertThat(((ManagedAgentException) cause).getStatus())
                                .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE.value());
                        assertThat(((ManagedAgentException) cause).getCode())
                                .isEqualTo("tenant_guard_contended");
                    });
        }
        long elapsedMs = (System.nanoTime() - before) / 1_000_000;
        assertThat(elapsedMs).isLessThan(BOUNDED_FAILURE_CEILING_MS);
    }
}
