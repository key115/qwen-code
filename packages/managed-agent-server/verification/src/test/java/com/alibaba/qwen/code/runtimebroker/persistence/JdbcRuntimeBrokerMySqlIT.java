package com.alibaba.qwen.code.runtimebroker.persistence;
import com.alibaba.qwen.code.runtimebroker.DriverManagerDataSource;
import com.alibaba.qwen.code.runtimebroker.JdbcPhysicalStorageReleaseTest;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeMaintenanceRecoveryTest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Runtime Broker の JDBC リポジトリ群を本物の MySQL に対して検証する結合テスト（IT）。
// Runtime Broker は、エージェントのツールを実行する実行環境（runtime）を確保・割り当てる部品で、
// その状態（binding = スコープと runtime の対応、runtime session、tool execution）を MySQL に保存する。
// 多くのテストは H2 で動く他テストの static な verify*() メソッド（RuntimeBrokerHttpControllerTest、
// JdbcRepositoryContract、RuntimeMaintenanceRecoveryTest など）を MySQL 上で再実行する形になっている。
// それに加えて、行ロック・待機・大文字小文字の区別（照合順序 collation）・タイムゾーンなど、
// H2 では MySQL と挙動が違いうる点をここで直接検証する。
// 接続先はシステムプロパティ mysql.url / mysql.user / mysql.password で渡す。
class JdbcRuntimeBrokerMySqlIT {
    // 【補足】複数のブローカーレプリカ（同じ DB を共有する複数プロセス）をまたいでも、
    // 外部ファイル履歴の要求が元の runtime に届くことを MySQL で検証する。
    @Test
    void externalFileHistoryReachesTheOriginalRuntimeAcrossBrokerReplicas() throws Exception {
        inIsolatedSchema("broker_file_history_",
                RuntimeBrokerHttpControllerTest::verifyExternalFileHistoryAcrossBrokerReplicas);
    }

    // 【補足】物理ストレージの別名（alias）を解放するとき、一致する保持者（holder）の分だけが解放されることを検証する。
    @Test
    void physicalAliasesReleaseOnlyTheirMatchingHolder() throws Exception {
        inIsolatedSchema("broker_physical_", JdbcPhysicalStorageReleaseTest::verify);
    }

    @Test
    void repositoriesPreserveTheirContractsOnMySql() throws Exception {
        // The database outlives the run, so each run needs its own prefix.
        // The contract derives tenants up to prefix + 28 chars
        // ("-recovery-history-ids-tenant"), which must fit the raw
        // VARCHAR(36) tenant column, so the prefix stays at 8 characters.
        // データベースが実行後も残るため、実行ごとに専用の接頭辞を使う。契約から導かれる最長のテナント名
        // は接頭辞と 28 文字の「-recovery-history-ids-tenant」で、生の VARCHAR(36) テナント列に収める
        // ため接頭辞は 8 文字にする。
        JdbcRepositoryContract.verify(dataSource(),
                "m-" + UUID.randomUUID().toString().replace("-", "").substring(0, 6));
    }

    @Test
    void managedRecoveryKeepsPinsUntilTheOriginalHolderCleanupCompletes() throws Exception {
        // Recovery candidates are scanned across every tenant, so bindings the
        // other tests seal with their own credential keys would fail to
        // decrypt here: the batch gets a schema of its own.
        // 回復候補は全テナントをまたいで走査するため、他のテストが独自の資格情報キーで保護した
        // バインディングがあるとここで復号に失敗する。このバッチには専用のスキーマを使う。
        inIsolatedSchema("broker_recovery_", source -> {
            com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
            RuntimeMaintenanceRecoveryTest.verifyBatches(new JdbcRuntimeBindingRepository(source,
                    new AesGcmSecretProtector("maintenance", new byte[32])), new JdbcRuntimeSessionRepository(source),
                    new JdbcToolExecutionRepository(source),
                    "mysql-maint-" + java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 12));
        });
    }

    @Test
    void recoveryCandidatesSkipHistoryAndPreserveGlobalBinaryCursors() throws Exception {
        inIsolatedSchema("broker_candidates_", RuntimeMaintenanceRecoveryTest::verifyRecoveryCandidates);
    }

    // 【補足】MySQL のセッションタイムゾーン（SET time_zone）を変えても、DB 時計の読み取り結果が
    // 実時刻と一致する（タイムゾーンの影響を受けない）ことを確認する。
    // databaseNowPrecise() は UNIX_TIMESTAMP()（UTC 基準の epoch 秒）を使うので time_zone に左右されないはず、という検証。
    @Test
    void databaseClockIgnoresSessionTimeZone() throws Exception {
        DataSource dataSource = dataSource();
        for (String offset : new String[] {"+00:00", "+08:00", "-04:00"}) {
            try (Connection connection = dataSource.getConnection();
                    PreparedStatement timeZone = connection.prepareStatement(
                            "SET time_zone = '" + offset + "'")) {
                timeZone.execute();
                JdbcRepositorySupportTest.assertDatabaseClock(
                        JdbcRepositorySupport.databaseNowPrecise(connection));
                JdbcRepositorySupportTest.assertStorageSafeClock(
                        JdbcRepositorySupport.databaseNow(connection));
            }
        }
    }

    // 【補足】「クローズフェンス（close fence）」の検証。ハーネスセッションの drain（新規受付を止めて片付ける）要求と、
    // 遅れて来た binding 作成・セッション受付・ツール実行受付が、同じ配置ロック（placement lock）を取り合うことを確認する。
    // 手順:
    //   1. binding を READY にし、既存のセッションと実行（existing）を受付済みにしておく
    //   2. 別接続 lock で lockPlacementDomain() を取り、トランザクションを開いたまま保持する
    //   3. drain 要求・findOrCreate・admitSession・admitExecution の 4 つを別スレッドで同時に開始する
    //   4. 4 つとも 100ms 以内に終わらない（= ロック待ちでブロックされている）ことを確認する
    //   5. ロック保持中に ma_session_head へ DRAINING 行を入れてからコミットしてロックを解放する
    //   6. drain 要求は成功し、他の 3 つは runtime_admission_closed（受付終了）で拒否されることを確認する
    //   7. 新しいリポジトリインスタンスから見ても drain 状態が永続化されており、新規の受付は拒否、
    //      既に受付済みの実行（receipt）の再受付は冪等に成功することを確認する
    // ハーネス ID の大文字小文字（"harness" と "Harness"）は別物として扱われることも確認している。
    // try-with-resources に ExecutorService を入れられるのは Java 19 以降（close() で終了を待つ）。
    @Test
    void closeFenceSharesPlacementLockWithLateBindingSessionAndExecutionAdmission() throws Exception {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var prefix = UUID.randomUUID().toString();
        var scope = new RuntimeScope(prefix, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "local-process", "storage");
        var ready = ready(bindings, request);
        var original = bindings.admitSession(sessions, session(ready, "original"));
        assertNotNull(sessions.compareAndSet(original,
                original.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var receipt = execution(ready, "existing");
        assertNotNull(bindings.admitExecution(sessions, executions, receipt));
        try (var lock = source.getConnection(); var pool = Executors.newFixedThreadPool(4)) {
            lock.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(lock, prefix);
            var started = new CountDownLatch(4);
            Future<Object> fence = pool.submit(waiter(started, () -> {
                bindings.requestHarnessDrain(prefix, "harness");
                return null;
            }));
            Future<Object> warm = pool.submit(waiter(started, () -> bindings.findOrCreate(request)));
            Future<Object> acquire = pool.submit(waiter(started, () -> bindings.admitSession(sessions, session(ready, "late"))));
            Future<Object> execute = pool.submit(waiter(started,
                    () -> bindings.admitExecution(sessions, executions, execution(ready, "late"))));
            assertTrue(started.await(5, TimeUnit.SECONDS));
            try {
                for (Future<Object> pending : List.of(fence, warm, acquire, execute)) {
                    assertThrows(TimeoutException.class, () -> pending.get(100, TimeUnit.MILLISECONDS));
                }
                try (var insert = lock.prepareStatement("INSERT INTO ma_session_head"
                        + " (tenant_id, harness_session_id, session_id, head_kind, phase, gmt_create, gmt_modified) VALUES (?, ?, ?, 'HARNESS', 'DRAINING', " + ManagedSchemaTime.SQL_NOW + ", " + ManagedSchemaTime.SQL_NOW + ")")) {
                    insert.setString(1, prefix);
                    insert.setString(2, "harness");
                    insert.setString(3, "harness");
                    assertEquals(1, insert.executeUpdate());
                }
            } finally {
                lock.commit();
            }
            assertNull(fence.get(5, TimeUnit.SECONDS));
            for (Future<Object> admission : List.of(warm, acquire, execute)) {
                Object outcome = admission.get(5, TimeUnit.SECONDS);
                assertTrue(outcome instanceof RuntimeBrokerException);
                assertEquals("runtime_admission_closed", ((RuntimeBrokerException) outcome).getCode());
            }
        }
        var restored = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        assertTrue(restored.isHarnessDraining(prefix, "harness"));
        assertFalse(restored.isHarnessDraining(prefix, "Harness"));
        assertThrows(RuntimeBrokerException.class, () -> restored.findOrCreate(request));
        assertThrows(RuntimeBrokerException.class, () -> restored.admitSession(sessions, session(ready, "after")));
        assertThrows(RuntimeBrokerException.class,
                () -> restored.admitExecution(sessions, executions, execution(ready, "after")));
        assertEquals(receipt.getExecutionCallId(), restored.admitExecution(sessions, executions, receipt).getExecutionCallId());
        assertEquals(List.of(ready.getBindingId()), restored.findByHarnessSession(prefix, "harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
    }

    // 【補足】テナント A の配置ロックを持ったまま「A に drain があるか」を調べても（行が無い = absent）、
    // テナント B の drain 要求がブロックされないことを確認する。
    // MySQL の InnoDB では存在しない行の検索でギャップロック（gap lock）が取られ、無関係なテナントの INSERT まで
    // 待たされることがあるため、その回帰を防ぐテスト【推測】。
    // hasHarnessDrain は private なので、リフレクション（getDeclaredMethod + setAccessible）で直接呼んでいる。
    @Test
    void absentCloseFenceDoesNotBlockAnotherTenantsFence() throws Exception {
        String schema = "broker_close_" + UUID.randomUUID().toString().replace("-", "");
        DataSource admin = dataSource();
        try (var connection = admin.getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE " + schema);
        }
        try {
            DataSource source = new DriverManagerDataSource(
                    required("mysql.url").replaceFirst("/[^/?]+(?=\\?|$)", "/" + schema),
                    required("mysql.user"), System.getProperty("mysql.password", ""));
            com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
            var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
            var probe = RuntimeAdmissionFences.class.getDeclaredMethod("hasHarnessDrain",
                    Connection.class, String.class, String.class);
            probe.setAccessible(true);
            try (var admission = source.getConnection(); var pool = Executors.newSingleThreadExecutor()) {
                admission.setAutoCommit(false);
                try {
                    JdbcRuntimeBindingRepository.lockPlacementDomain(admission, "tenant-a");
                    assertFalse((Boolean) probe.invoke(null, admission, "tenant-a", "harness"));
                    Future<?> fence = pool.submit(() -> bindings.requestHarnessDrain("tenant-b", "harness"));
                    fence.get(5, TimeUnit.SECONDS);
                    assertTrue(bindings.isHarnessDraining("tenant-b", "harness"));
                } finally {
                    admission.rollback();
                }
            }
        } finally {
            try (var connection = admin.getConnection(); var statement = connection.createStatement()) {
                statement.execute("DROP DATABASE IF EXISTS " + schema);
            }
        }
    }

    // 【補足】ブローカー 1 号機の操作リース（operation lease）が期限切れになった後の引き継ぎを検証する。
    //   1. first が binding の操作権を取得（claim）して DRAINING にする
    //   2. SQL で operation_lease_until を DB 時刻より過去に書き換え、リース切れを擬似的に起こす
    //   3. first はリース更新（renewOperation）も drain 受領証（receipt）の書き込みもできない（null = 失敗）
    //   4. second が操作権を取り直すと世代番号（operation generation）が増え、受領証を書いて RELEASED にできる
    //   5. 最終状態は first から読んでも RELEASED で、受領証が正しく、喪失証跡（loss evidence）は無い
    // 世代番号が増えることで、遅れて動いた古い所有者の書き込みが確実に弾かれる（フェンシング）。
    @Test
    void secondBrokerRejectsExpiredStopClaimAndRestoresTheOriginalReceipt() throws Exception {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var first = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        var second = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close", new byte[32]));
        var tenant = UUID.randomUUID().toString();
        var request = new RuntimeProvisionRequest(new RuntimeScope(tenant, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "harness", "local-process", "storage");
        var ready = ready(first, request);
        first.requestHarnessDrain(tenant, "harness");
        var claim = first.claimOperation(ready.getBindingId(), "first", Duration.ofSeconds(10));
        var draining = first.compareAndSet(claim,
                claim.withDrainRequested(true, Instant.now()).withState(RuntimeBindingRecord.State.DRAINING, claim.getLease(), Instant.now()));
        assertNotNull(draining);
        try (var connection = source.getConnection(); var update = connection.prepareStatement(
                "UPDATE ma_runtime_binding SET operation_lease_until = (" + ManagedSchemaTime.SQL_NOW + ") - 1000 WHERE binding_id = ?")) {
            update.setString(1, ready.getBindingId());
            assertEquals(1, update.executeUpdate());
        }
        var receipt = new RuntimeDrainReceipt(draining.getBindingId(), draining.getGeneration(),
                draining.getProvisionSeed().getProvisionRequestId(), draining.getResourceHandle(), Instant.now());
        try (var connection = source.getConnection()) {
            assertTrue(first.findById(draining.getBindingId()).getOperationLeaseUntil()
                    .isBefore(JdbcRepositorySupport.databaseNowPrecise(connection)));
        }
        assertNull(first.renewOperation(draining.getBindingId(), "first", draining.getOperationGeneration(), Duration.ofSeconds(10)));
        assertNull(first.compareAndSet(draining, draining.withDrainReceipt(receipt)));
        var takeover = second.claimOperation(ready.getBindingId(), "second", Duration.ofSeconds(10));
        assertTrue(takeover.getOperationGeneration() > draining.getOperationGeneration());
        var persisted = second.compareAndSet(takeover, takeover.withDrainReceipt(receipt));
        assertNotNull(persisted);
        assertNotNull(second.compareAndSet(persisted,
                persisted.withState(RuntimeBindingRecord.State.RELEASED, persisted.getLease(), Instant.now())));
        var restored = first.findById(ready.getBindingId());
        assertEquals(RuntimeBindingRecord.State.RELEASED, restored.getState());
        assertTrue(restored.getDrainReceipt().matches(restored));
        assertNull(restored.getLossEvidence());
        assertEquals(ready.getGeneration(), restored.getGeneration());
        assertThrows(RuntimeBrokerException.class, () -> first.findOrCreate(request));
    }

    // 【補足】findByHarnessSession() による列挙が、大文字小文字だけ違うテナント ID（mysql-… と MySQL-…）や
    // ハーネスセッション ID（harness と Harness）を混同しないことを確認する。
    // MySQL の既定照合順序は大文字小文字を区別しないため、識別子列で区別できているかを本物の MySQL で確かめる必要がある。
    // 最後の 2 つの assert は件数上限（limit=1）とカーソル（直前の bindingId の次から）によるページングの確認。
    @Test
    void directedCloseEnumerationDoesNotMixCaseDistinctTenantsOrHarnessSessions() {
        DataSource source = dataSource();
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("close-case", new byte[32]));
        var tenant = "mysql-case-" + UUID.randomUUID().toString().substring(0, 25);
        var otherTenant = tenant.replace("mysql", "MySQL");
        var original = ready(bindings, new RuntimeProvisionRequest(new RuntimeScope(tenant, "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "harness", "local-process", "storage"));
        var differentTenant = ready(bindings, new RuntimeProvisionRequest(new RuntimeScope(otherTenant, "other-workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "harness", "local-process", "storage"));
        var differentHarness = ready(bindings, new RuntimeProvisionRequest(new RuntimeScope(tenant, "third-workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "Harness", "local-process", "storage"));
        assertEquals(List.of(original.getBindingId()), bindings.findByHarnessSession(tenant, "harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(differentTenant.getBindingId()), bindings.findByHarnessSession(otherTenant, "harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(differentHarness.getBindingId()), bindings.findByHarnessSession(tenant, "Harness", null, 50)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(original.getBindingId()), bindings.findByHarnessSession(tenant, "harness", null, 1)
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertTrue(bindings.findByHarnessSession(tenant, "harness", original.getBindingId(), 1).isEmpty());
    }

    // 【補足】並行テスト用のラッパー。開始したことを started ラッチに通知してから operation を実行し、
    // RuntimeBrokerException は例外として投げずに戻り値として返す（Future.get() で拒否理由を検査しやすくするため）。
    private static Callable<Object> waiter(CountDownLatch started, Callable<Object> operation) {
        return () -> {
            started.countDown();
            try {
                return operation.call();
            } catch (RuntimeBrokerException rejection) {
                return rejection;
            }
        };
    }

    // 【補足】binding を READY 状態まで進めるテスト用ヘルパー。
    // findOrCreate → 操作権の取得（claim）→ runtime のリースとリソースハンドルで証明（attestation）→ 操作権の解放、の順。
    // 実際の runtime プロセスは起動せず、ダミーの URI（127.0.0.1:9999）を使う。
    private static RuntimeBindingRecord ready(RuntimeBindingRepository bindings, RuntimeProvisionRequest request) {
        var initial = bindings.findOrCreate(request);
        var claim = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claim.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = new RuntimeResourceHandle("local-process", 2, Map.of("resource", initial.getBindingId()));
        var ready = bindings.compareAndSet(claim, claim.withAttestation(lease, handle, Instant.now(), Instant.now()));
        assertNotNull(ready);
        return bindings.releaseOperation(ready.getBindingId(), "setup", ready.getOperationGeneration());
    }

    // 【補足】binding に紐づく ACQUIRING（取得中）状態の runtime セッションレコードを作る。
    private static RuntimeSessionRecord session(RuntimeBindingRecord binding, String id) {
        return new RuntimeSessionRecord(new RuntimeSession("harness", id, "bootstrap", binding.getRequest().getScope()),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    // 【補足】binding に紐づく PREPARED 状態のツール実行レコードを作る。ID は bindingId-id で一意にする。
    private static ToolExecutionRecord execution(RuntimeBindingRecord binding, String id) {
        String key = binding.getBindingId() + "-" + id;
        return ToolExecutionRecord.prepared(key, key, binding.getBindingId(), binding.getGeneration(), "harness",
                "original", "prompt", "call", "digest", Map.of("sessionId", "original", "promptId", "prompt",
                        "callId", "call", "argsDigest", "digest"));
    }

    private interface SchemaCheck {
        void run(DataSource source) throws Exception;
    }

    // 【補足】使い捨てのデータベース（スキーマ）を作って check を実行し、最後に必ず DROP する。
    // JDBC URL を「場所」と「?以降のオプション」に分け、末尾のデータベース名だけを差し替えて接続する。
    // utf8mb4_bin（バイナリ照合）を指定し、大文字小文字を区別するスキーマにしている。
    private static void inIsolatedSchema(String prefix, SchemaCheck check) throws Exception {
        String schema = prefix + UUID.randomUUID().toString().replace("-", "");
        String url = required("mysql.url");
        int query = url.indexOf('?');
        String location = query < 0 ? url : url.substring(0, query);
        String options = query < 0 ? "" : url.substring(query);
        try (var connection = dataSource().getConnection(); var statement = connection.createStatement()) {
            statement.execute("CREATE DATABASE `" + schema + "` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
        }
        try {
            check.run(new DriverManagerDataSource(
                    location.substring(0, location.lastIndexOf('/') + 1) + schema + options,
                    required("mysql.user"), System.getProperty("mysql.password", "")));
        } finally {
            try (var connection = dataSource().getConnection(); var statement = connection.createStatement()) {
                statement.execute("DROP DATABASE `" + schema + "`");
            }
        }
    }

    private static DataSource dataSource() {
        return new DriverManagerDataSource(required("mysql.url"),
                required("mysql.user"),
                System.getProperty("mysql.password", ""));
    }

    private static String required(String name) {
        String value = System.getProperty(name);
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(name + " is required");
        }
        return value;
    }
}
