package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.function.Consumer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ランタイム作成前の「ストレージ受付（admission）」段階でのエラー処理を検証する単体テスト。
// warm（ランタイムの準備）の流れは大まかに:
//   (1) DB にバインディング（PROVISIONING 状態・seed 付き）を作る/見つける
//   (2) reserveResource（受付・予約: ストレージの空きや混雑を確認。ここではまだ何も作らない＝pre-create）
//   (3) ensureResource（外部リソースを実際に作る/確保する）→ (4) provision（ワーカー起動）
// 確認したいのは主に次の 2 点:
// - (2) で「混雑中/容量不足/一時的に利用不可」など再試行可能な理由で断られたら、バインディングを PROVISIONING のまま、
//   同じ seed（起動用の識別情報）・同じ世代番号で残し、何度リトライしても Broker を再起動しても同じ ID で再開できる。
// - (3) に入った後の失敗は、リソースが半端に作られた可能性があるので、種類によっては RECOVERY_BLOCKED（自動復旧停止）にする。
// AdmissionProvisioner（ファイル末尾）は admit / ensureFailure を差し替えて各段階の失敗を再現するスタブ。
class RuntimeBrokerStorageAdmissionTest {
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    private static final AesGcmSecretProtector PROTECTOR = new AesGcmSecretProtector("test-key", new byte[32]);

    // 【補足】受付段階で workspace_busy（他の操作が使用中）を返し続けるケース。
    // Broker を 2 回作り直し（＝再起動）、各回で 2 回ずつ warm しても、状態・世代・seed は元のまま、
    // 操作所有者もハンドルも残らず、ensureResource は一度も呼ばれない（何も作らない）。
    // 最後に受付を通すと ensure が 1 回だけ呼ばれ、そのとき使われる seed が最初に作った seed と同一であることを確認する。
    // （ensureFailure の既定値 workspace_migrating により warm 自体はそこで失敗するが、ここでは seed の同一性が目的）
    @Test
    void preCreateBusyPreservesTheOriginalIdentityAcrossRetriesAndBrokerRestart() {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.admit = binding -> {
            throw busy();
        };
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        for (int round = 0; round < 2; round++) {
            try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
                for (int retry = 0; retry < 2; retry++) {
                    assertEquals("workspace_busy", failure(broker.warm("harness")).getCode());
                    var current = bindings.findById(original.getBindingId());
                    assertEquals(RuntimeBindingRecord.State.PROVISIONING, current.getState());
                    assertEquals(original.getGeneration(), current.getGeneration());
                    assertEquals(original.getProvisionSeed(), current.getProvisionSeed());
                    assertNull(current.getOperationOwner());
                    assertNull(current.getResourceHandle());
                }
            }
        }
        assertEquals(0, provisioner.ensureCalls);
        provisioner.admit = binding -> { };
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals("workspace_migrating", failure(broker.warm("harness")).getCode());
        }
        assertEquals(1, provisioner.ensureCalls);
        assertEquals(original.getProvisionSeed(), provisioner.createdWith);
    }

    // 【補足】プロビジョナー種別ごとの「容量不足（503・再試行可）」でも、上と同じく元の seed が保たれることを確認する。
    // @CsvSource は 1 行が 1 回分の引数（kind, code）になる。
    @ParameterizedTest
    @CsvSource({
            "ssh-process, ssh_runtime_busy",
            "external-scratch, runtime_external_capacity"
    })
    void retryableCapacityPreservesTheOriginalSeedAcrossPreCreateRetries(String kind, String code) {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.provisionerKind = kind;
        provisioner.admit = binding -> {
            throw new RuntimeBrokerException(503, code, "Capacity exhausted.", true);
        };
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        for (int round = 0; round < 2; round++) {
            try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
                assertEquals(code, failure(broker.warm("harness")).getCode());
                var current = bindings.findById(original.getBindingId());
                assertEquals(RuntimeBindingRecord.State.PROVISIONING, current.getState());
                assertEquals(original.getProvisionSeed(), current.getProvisionSeed());
                assertEquals(original.getGeneration(), current.getGeneration());
                assertNull(current.getResourceHandle());
                assertNull(current.getOperationOwner());
            }
        }
        assertEquals(0, provisioner.ensureCalls);
        provisioner.admit = binding -> { };
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals("workspace_migrating", failure(broker.warm("harness")).getCode());
        }
        assertEquals(1, provisioner.ensureCalls);
        assertEquals(original.getProvisionSeed(), provisioner.createdWith);
    }

    // 【補足】外部ランタイム提供元が一時的に利用不可（runtime_external_unavailable）の場合も、受付段階なら元の seed を保つ。
    @Test
    void preCreateUnavailablePreservesTheOriginalSeedAcrossRetriesAndBrokerRestart() {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.provisionerKind = "external-scratch";
        provisioner.admit = binding -> {
            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                    "External Runtime provider is unavailable.", true);
        };
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        for (int round = 0; round < 2; round++) {
            try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
                assertEquals("runtime_external_unavailable", failure(broker.warm("harness")).getCode());
                var current = bindings.findById(original.getBindingId());
                assertEquals(RuntimeBindingRecord.State.PROVISIONING, current.getState());
                assertEquals(original.getProvisionSeed(), current.getProvisionSeed());
                assertEquals(original.getGeneration(), current.getGeneration());
                assertNull(current.getResourceHandle());
                assertNull(current.getOperationOwner());
            }
        }
        assertEquals(0, provisioner.ensureCalls);
        provisioner.admit = binding -> { };
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals("workspace_migrating", failure(broker.warm("harness")).getCode());
        }
        assertEquals(1, provisioner.ensureCalls);
        assertEquals(original.getProvisionSeed(), provisioner.createdWith);
    }

    // 【補足】external-scratch 種別で、ensureResource に入った後に「利用不可（再試行可）」が起きるケース。
    // この種別は ensure 後でも RECOVERY_BLOCKED にせず PROVISIONING のまま再試行可能（ensure が毎回呼ばれ計 2 回）。
    // 最後に再試行不可（retryable=false）の workspace_migrating にすると RECOVERY_BLOCKED になる。
    @Test
    void externalUnavailableAfterEnteringEnsurePreservesTheOriginalSeedAcrossBrokerRounds() {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.provisionerKind = "external-scratch";
        provisioner.ensureFailure = new RuntimeBrokerException(503, "runtime_external_unavailable",
                "External Runtime provider is unavailable.", true);
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        for (int round = 0; round < 2; round++) {
            try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
                assertEquals("runtime_external_unavailable", failure(broker.warm("harness")).getCode());
                var current = bindings.findById(original.getBindingId());
                assertEquals(RuntimeBindingRecord.State.PROVISIONING, current.getState());
                assertEquals(original.getProvisionSeed(), current.getProvisionSeed());
                assertEquals(original.getGeneration(), current.getGeneration());
                assertNull(current.getResourceHandle());
                assertNull(current.getOperationOwner());
            }
        }
        assertEquals(2, provisioner.ensureCalls);
        provisioner.ensureFailure = new RuntimeBrokerException(409,
                "workspace_migrating", "Storage is under maintenance.", false);
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals("workspace_migrating", failure(broker.warm("harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById(original.getBindingId()).getState());
        }
        assertEquals(3, provisioner.ensureCalls);
        assertEquals(original.getProvisionSeed(), provisioner.createdWith);
    }

    // 【補足】既にリソースハンドルが DB に保存済み（＝外部リソース作成済み）のバインディングで、受付が再試行可能エラーになるケース。
    // ハンドルは消されず残り、後で同じリソースを引き継ぎ（adopt）できる状態が Broker を跨いでも保たれることを確認する。
    // 準備: claimOperation（操作権取得）→ ハンドル書き込み → releaseOperation（操作権返却）で「作成済み」状態を作る。
    @ParameterizedTest
    @CsvSource({
            "runtime_external_unavailable",
            "runtime_external_capacity"
    })
    void externalRetryableReserveWithPersistedHandleRemainsAdoptableAcrossBrokerRounds(String code) {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.provisionerKind = "external-scratch";
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        var handle = new RuntimeResourceHandle("external-scratch", 1, Map.of("providerId", "provider-a"));
        var claimed = bindings.claimOperation(original.getBindingId(), "broker", Duration.ofMinutes(1));
        var withHandle = bindings.compareAndSet(claimed, claimed.withResourceHandle(handle, Instant.now()));
        assertEquals(original.getProvisionSeed(), withHandle.getProvisionSeed());
        assertEquals(handle, bindings.releaseOperation(original.getBindingId(), "broker",
                withHandle.getOperationGeneration()).getResourceHandle());
        provisioner.admit = binding -> {
            throw new RuntimeBrokerException(503, code, "External Runtime provider is unavailable.", true);
        };
        for (int round = 0; round < 2; round++) {
            try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
                assertEquals(code, failure(broker.warm("harness")).getCode());
                var current = bindings.findById(original.getBindingId());
                assertEquals(RuntimeBindingRecord.State.PROVISIONING, current.getState());
                assertEquals(handle, current.getResourceHandle());
                assertEquals(original.getProvisionSeed(), current.getProvisionSeed());
                assertEquals(original.getGeneration(), current.getGeneration());
                assertNull(current.getOperationOwner());
            }
        }
        assertEquals(0, provisioner.ensureCalls);
        provisioner.admit = binding -> { };
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals("workspace_migrating", failure(broker.warm("harness")).getCode());
        }
        assertEquals(1, provisioner.ensureCalls);
        assertEquals(original.getProvisionSeed(), provisioner.createdWith);
    }

    // External-scratch has its own row above: a retryable ensure failure with
    // no persisted handle leaves that kind adoptable instead of blocked.
    // external-scratch は上に専用の行を持つ。ハンドルが未保存の段階で ensure が再試行可能な失敗になっ
    // た場合、この種別はブロックせず引き継ぎ可能に保つ。
    @ParameterizedTest
    @CsvSource({
            "ssh-process, ssh_runtime_busy"
    })
    void retryableCapacityAfterEnteringEnsureRemainsRecoveryBlocked(String kind, String code) {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.provisionerKind = kind;
        provisioner.ensureFailure = new RuntimeBrokerException(503, code, "Capacity exhausted.", true);
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals(code, failure(broker.warm("harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById(original.getBindingId()).getState());
            assertEquals("runtime_broker_recovery_blocked", failure(broker.warm("harness")).getCode());
        }
        assertEquals(1, provisioner.ensureCalls);
    }

    // 【補足】ensure に入った後で workspace_busy が来た場合は、受付段階用の「再試行してよい」扱いを受けず、
    // runtime_broker_recovery_blocked（自動復旧停止）になることを確認する。リソースが半端に作られた可能性があるため。
    @Test
    void busyAfterEnteringEnsureDoesNotReceiveThePreCreateRetryException() {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR);
        var provisioner = new AdmissionProvisioner();
        provisioner.ensureFailure = busy();
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofSeconds(30))) {
            assertEquals("runtime_broker_recovery_blocked", failure(broker.warm("harness")).getCode());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById(original.getBindingId()).getState());
            assertEquals("runtime_broker_recovery_blocked", failure(broker.warm("harness")).getCode());
        }
        assertEquals(1, provisioner.ensureCalls);
    }

    // 【補足】受付処理中に操作リース（operation lease: 操作権の有効期限）が切れた場合の安全性テスト。
    // - 受付中に 200ms 待つ間、リース更新（renewal）が DB 行を書き換えていない（version 不変）＝受付と更新が競合しない
    // - 受付の最後に DB 上のリース期限を過去日付に書き換え、「期限切れ」を強制する
    // 期待: warm は runtime_provision_fenced（期限切れで操作権を失った＝フェンスされた）で失敗し、
    // ensure は呼ばれず何も作られない。バインディングは PROVISIONING・元の seed のまま残る。
    // 無いと困ること: 期限切れ後も処理を続けると、操作権を引き継いだ別 Broker と二重にリソースを作ってしまう。
    @Test
    void admissionDoesNotCompeteWithRenewalAndExpiredAdmissionCreatesNothing() {
        DataSource source = database();
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, PROTECTOR, () -> "binding");
        var provisioner = new AdmissionProvisioner();
        provisioner.admit = claimed -> {
            try {
                Thread.sleep(200);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException(error);
            }
            assertEquals(claimed.getVersion(), bindings.findById(claimed.getBindingId()).getVersion());
            expireOperationLease(source, claimed.getBindingId());
        };
        var original = bindings.findOrCreate(provisioner.createRequest(SCOPE, "harness"));
        try (var broker = broker(provisioner, bindings, source, Clock.systemUTC(), Duration.ofMillis(150))) {
            assertEquals("runtime_provision_fenced", failure(broker.warm("harness")).getCode());
        }
        assertEquals(0, provisioner.ensureCalls);
        assertEquals(original.getProvisionSeed(), bindings.findById(original.getBindingId()).getProvisionSeed());
        assertEquals(RuntimeBindingRecord.State.PROVISIONING, bindings.findById(original.getBindingId()).getState());
    }

    // 【補足】テスト用の Broker サービスを作る。BrokerServiceTestAccess はテスト専用の生成口で、
    // 時計（Clock）や操作リース期間（duration）、実行 ID 生成器を外から注入できる。
    private static RuntimeBrokerService broker(RuntimeProvisioner provisioner,
            RuntimeBindingRepository bindings, DataSource source, Clock clock, Duration duration) {
        return com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.create(ignored -> CompletableFuture.completedFuture(SCOPE), provisioner,
                new HttpRuntimeTransport(), bindings, new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), "coordinator", duration, Duration.ofSeconds(30),
                clock, () -> "execution");
    }

    private static DataSource database() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:storage-admission-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        return source;
    }

    // 【補足】DB を直接 UPDATE して、バインディングの操作リース期限を 2000 年に設定する（＝強制的に期限切れにする）。
    private static void expireOperationLease(DataSource source, String bindingId) {
        try (Connection connection = source.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "UPDATE ma_runtime_binding SET operation_lease_until = ? WHERE binding_id = ?")) {
            statement.setLong(1, Instant.parse("2000-01-01T00:00:00Z").toEpochMilli());
            statement.setString(2, bindingId);
            statement.executeUpdate();
        } catch (SQLException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】join() は失敗を CompletionException に包むので、その原因（RuntimeBrokerException）を取り出す。
    private static RuntimeBrokerException failure(CompletionStage<?> stage) {
        return (RuntimeBrokerException) assertThrows(CompletionException.class,
                () -> stage.toCompletableFuture().join()).getCause();
    }

    private static RuntimeBrokerException busy() {
        return new RuntimeBrokerException(409, "workspace_busy", "Workspace is not available for this operation.", true);
    }

    // 【補足】受付と作成の各段階の挙動を差し替え可能なプロビジョナーのスタブ。
    // - admit: reserveResource（受付）で呼ばれる処理。例外を投げると受付拒否を再現できる
    // - ensureFailure: ensureResource が返す失敗（既定は再試行不可の workspace_migrating）。呼ばれた回数と seed を記録する
    // - provision（ワーカー起動）は呼ばれてはならない
    private static final class AdmissionProvisioner implements RuntimeProvisioner {
        private String provisionerKind = "local-process";
        private Consumer<RuntimeBindingRecord> admit = binding -> { };
        private int ensureCalls;
        private RuntimeProvisionSeed createdWith;
        private RuntimeBrokerException ensureFailure = new RuntimeBrokerException(409,
                "workspace_migrating", "Storage is under maintenance.", false);

        @Override
        public String kind() {
            return provisionerKind;
        }

        @Override
        public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
            return new RuntimeProvisionRequest(scope, isolationKey, kind(),
                    "local-process".equals(kind()) ? "storage" : null);
        }

        @Override
        public void reserveResource(RuntimeBindingRecord binding) {
            admit.accept(binding);
        }

        @Override
        public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
            ensureCalls++;
            createdWith = seed;
            return CompletableFuture.failedFuture(ensureFailure);
        }

        @Override
        public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            throw new AssertionError("Admission must not start a worker");
        }
    }
}
