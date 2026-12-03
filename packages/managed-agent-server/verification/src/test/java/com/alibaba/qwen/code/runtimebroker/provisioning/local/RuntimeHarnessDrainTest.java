package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeAdmissionFences;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: Harness Session（エージェントの会話セッション）を閉じるときの「drain（排出）」処理を、
// RuntimeBrokerService と JDBC リポジトリ（既定は H2 インメモリ DB）を組み合わせて検証するテスト。
// drain の大まかな流れ（RuntimeBrokerService.requestHarnessDrain / drainHarnessSession / release）:
// 1. requestHarnessDrain で「この Harness Session には新しい Runtime/Session を受け付けない」フェンス
//    （fence: 柵）を DB に記録する（Broker 再起動後も有効）
// 2. 元のワーカーに紐付く Runtime Session を release する。ワーカーが消えている場合は、
//    プロビジョナーの stopDrained で「書き込みが止まった」証明（RuntimeDrainReceipt）を得てから片付ける
// 3. binding を RELEASED にし、受領証を DB に保存する
// 重要な原則: drain の途中で新しいワーカーを起動（provision）したり、現在の認可/マウント情報を再解決したり、
// 不確かな証拠で Session を解放したりしてはならない（データ消失や二重書き込みにつながるため）。
// プロビジョナーとトランスポートは下部のフェイク Provider / Transport で置き換え、呼び出し回数
// （stops / observations / provisions / releases / acquires / attestations）で余計な操作が無いことを確認する。
// RuntimeHarnessDrainMySqlIT がこのクラスを継承し、同じテストを実際の MySQL で実行する（createSource() を上書き）。
public class RuntimeHarnessDrainTest {
    private final javax.sql.DataSource source;
    private final RuntimeBindingRepository bindings;
    private final RuntimeSessionRepository sessions;
    private final ToolExecutionRepository executions;
    // 【補足】request は Session 分離（isolationKey=harness）の要求、shared は Workspace 分離で
    // 複数の Harness Session が共有し得るワーカーの要求。
    private final RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    private final RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, "harness", "local-process", "storage");
    private final RuntimeScope sharedScope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
    private final RuntimeProvisionRequest shared = new RuntimeProvisionRequest(sharedScope, null, "local-process", "storage");
    private final Provider provisioner = new Provider();
    private final Transport transport = new Transport();

    // 【補足】コンストラクタで DataSource を作る（JUnit はテストメソッドごとに新しいインスタンスを作るので、
    // テストごとに独立した DB になる）。サブクラスは createSource() を上書きして DB を差し替えられる。
    public RuntimeHarnessDrainTest() {
        this.source = createSource();
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        sessions = new JdbcRuntimeSessionRepository(source);
        executions = new JdbcToolExecutionRepository(source);
    }

    javax.sql.DataSource createSource() {
        return source();
    }

    // 【補足】ma_session_head テーブルの upsert（無ければ挿入・あれば更新）が、値が変わったときだけ gmt_modified
    // （更新時刻）を進めることを確認する。同じ値での再実行や重複した drain 要求で更新時刻が変わらないこと。
    // 更新時刻を 1 に書き換えてから操作し、変化の有無で判定している。
    @Test
    void lifecycleUpsertsAdvanceModificationTimeOnlyWhenValuesChange() throws Exception {
        RuntimeBrokerTestAccess.transaction(source, connection -> {
            RuntimeAdmissionFences.beginHarnessLifecycle(connection, "tenant", "harness", "first");
            return null;
        });
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            try (var row = statement.executeQuery("SELECT gmt_create, gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 0);
                assertTrue(row.getLong(2) > 0);
            }
            statement.executeUpdate("UPDATE ma_session_head SET gmt_modified = 1");
            RuntimeBrokerTestAccess.transaction(source, transaction -> {
                RuntimeAdmissionFences.beginHarnessLifecycle(transaction, "tenant", "harness", "first");
                return null;
            });
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertEquals(1, row.getLong(1));
            }
            RuntimeBrokerTestAccess.transaction(source, transaction -> {
                RuntimeAdmissionFences.beginHarnessLifecycle(transaction, "tenant", "harness", "second");
                return null;
            });
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 1);
            }
            statement.executeUpdate("UPDATE ma_session_head SET gmt_modified = 1");
            bindings.requestHarnessDrain("tenant", "harness");
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertTrue(row.getLong(1) > 1);
            }
            statement.executeUpdate("UPDATE ma_session_head SET gmt_modified = 1");
            bindings.requestHarnessDrain("tenant", "harness");
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_session_head")) {
                assertTrue(row.next());
                assertEquals(1, row.getLong(1));
            }
        }
    }

    // 【補足】ストレージのフェンス（移行などのため、そのストレージへの新規受付を止める印）の upsert で:
    // 作成時刻（gmt_create）は保たれ、実際に値が変わったときだけ更新時刻が進む。
    // 同じ操作 ID での再要求や、別の操作 ID による競合（拒否される）では更新時刻が変わらない。
    @Test
    void storageFenceUpsertPreservesCreationTimeAndRejectedOrRepeatedModificationTime() throws Exception {
        bindings.requestStorageFence("tenant", "storage", "migration");
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            long created;
            try (var row = statement.executeQuery("SELECT gmt_create, gmt_modified FROM ma_storage")) {
                assertTrue(row.next());
                created = row.getLong(1);
                assertTrue(created > 0);
                assertTrue(row.getLong(2) > 0);
            }
            statement.executeUpdate("UPDATE ma_storage SET fence_operation_id = NULL, gmt_modified = 1");
            bindings.requestStorageFence("tenant", "storage", "migration");
            try (var row = statement.executeQuery("SELECT gmt_create, gmt_modified FROM ma_storage")) {
                assertTrue(row.next());
                assertEquals(created, row.getLong(1));
                assertTrue(row.getLong(2) > 1);
            }
            statement.executeUpdate("UPDATE ma_storage SET gmt_modified = 1");
            bindings.requestStorageFence("tenant", "storage", "migration");
            assertThrows(RuntimeBrokerException.class,
                    () -> bindings.requestStorageFence("tenant", "storage", "conflict"));
            try (var row = statement.executeQuery("SELECT gmt_modified FROM ma_storage")) {
                assertTrue(row.next());
                assertEquals(1, row.getLong(1));
            }
        }
    }

    // 【補足】binding が READY になった後でも、ストレージがフェンスされたら新しい Session の受付を
    // 409 workspace_migrating で拒否する。既に受け付けた Session や binding の状態・世代は変えない。
    @Test
    void storageFenceBlocksLateSessionAdmissionAfterBindingReady() {
        RuntimeBindingRepository registry = bindings;
        RuntimeSessionRepository sessionRepository = sessions;
        var binding = ready(registry);
        var original = candidate(binding, "original");
        registry.admitSession(sessionRepository, original);
        registry.requestStorageFence("tenant", "storage", "migration");

        var failure = assertThrows(RuntimeBrokerException.class,
                () -> registry.admitSession(sessionRepository, candidate(binding, "late")));
        assertEquals(409, failure.getStatusCode());
        assertEquals("workspace_migrating", failure.getCode());
        assertFalse(failure.isRetryable());
        assertNull(sessionRepository.findById(scope, "late"));
        var retained = sessionRepository.findById(scope, "original");
        assertTrue(RuntimeBrokerTestAccess.sameIdentity(original, retained));
        assertEquals(RuntimeSessionRecord.State.ACQUIRING, retained.getState());
        assertEquals(1, sessionRepository.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
        assertEquals(RuntimeBindingRecord.State.READY, registry.findById(binding.getBindingId()).getState());
        assertEquals(binding.getGeneration(), registry.findById(binding.getBindingId()).getGeneration());
        assertTrue(registry.isStorageFenced("tenant", "storage", "migration"));
        assertFalse(registry.isHarnessDraining("tenant", "harness"));
    }

    // 【補足】drain フェンスが DB に永続化され、新しいリポジトリ（Broker 再起動を模擬）からも見えること、
    // テナント ID は大文字小文字を区別すること、フェンス後の binding 作成・Session 受付・warm（遅れて届いた起動要求）が
    // runtime_admission_closed などで拒否されることを確認する。ワーカーの停止や観測は一切行わない。
    @Test
    void fenceSurvivesRestartAndBlocksLateWarmAndAdmissions() throws Exception {
        var binding = ready();
        bindings.requestHarnessDrain("tenant", "harness");
        var restored = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        assertTrue(restored.isHarnessDraining("tenant", "harness"));
        assertFalse(restored.isHarnessDraining("Tenant", "harness"));
        assertThrows(RuntimeBrokerException.class, () -> restored.findOrCreate(request));
        var candidate = candidate(binding, "late");
        assertThrows(RuntimeBrokerException.class, () -> restored.admitSession(sessions, candidate));
        var resolved = new CompletableFuture<RuntimeScope>();
        try (var service = new RuntimeBrokerService(ignored -> resolved, provisioner, transport,
                bindings, sessions, executions, "late-warmer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            var late = service.warm("harness").toCompletableFuture();
            resolved.complete(scope);
            var rejected = assertThrows(Exception.class, late::get);
            assertEquals("runtime_admission_closed", ((RuntimeBrokerException) rejected.getCause()).getCode());
        }
        assertEquals(0, provisioner.stops);
        assertEquals(0, provisioner.observations);
        assertEquals(1, restored.findByHarnessSession("tenant", "harness", null, 50).size());
    }

    // 【補足】drain の正常系。2 つの Session を持つ binding を drain すると:
    // 1. Session はすべて release され（transport.releases=2）、binding は DRAINING になる
    // 2. stopDrained の完了（受領証）を待ってから binding を RELEASED にし、受領証を保存する（喪失証拠は無し）
    // 3. もう一度 drain しても停止は 1 回だけ（冪等）
    // service() はスコープ解決が必ず失敗するので、drain がスコープ（現在の認可/マウント）を解決しないことも保証される。
    @Test
    void releasesAllOriginalSessionsWithoutScopeResolutionAndPersistsStop() throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("one", "two")) {
            bindings.admitSession(sessions, candidate(binding, id));
        }
        var stopped = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = stopped;
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertFalse(close.isDone());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(RuntimeBindingRecord.State.DRAINING, bindings.findById(binding.getBindingId()).getState());
            stopped.complete(receipt(binding));
            close.get();
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertNotNull(retired.getDrainReceipt());
            assertNull(retired.getLossEvidence());
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
            assertEquals(2, transport.releases);
        }
    }

    // 【補足】Runtime が一度も作られていない Harness Session の drain は、何も起動・停止・解放せずに完了する。
    @Test
    void noRuntimeCloseDoesNotProvisionAnything() throws Exception {
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    // 【補足】再起動後の Broker（restoredService: スコープ解決を禁止）が、drain 中に元の生きているワーカー上の Session を
    // release できることを確認する。ワーカーを 1 回観測して同一性を確かめるだけで、再 attest・再 acquire・
    // 新規 provision・停止はしない。binding の識別情報も変わらない。
    @ParameterizedTest
    @ValueSource(strings = {"READY", "ACQUIRING", "RELEASING"})
    void restartedBrokerReleasesOriginalLiveSessionDuringDrain(String state) throws Exception {
        var binding = ready();
        var saved = bindings.admitSession(sessions, candidate(binding, "original"));
        assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.valueOf(state), Instant.now())));
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            assertTrue(service.release("harness", "original").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(1, provisioner.observations);
            assertEquals(1, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, transport.attestations);
            assertEquals(0, provisioner.provisions);
            assertEquals(0, provisioner.stops);
            assertTrue(RuntimeBrokerTestAccess.sameIdentity(binding, bindings.findById(binding.getBindingId())));
        }
    }

    // 【補足】release の応答が失われた（1 回目は失敗）後の再試行を、release 経由（detach=true）と drain 経由の両方で確認する。
    // 1. 1 回目: Session は RELEASING のまま、受領証なし、停止なし
    // 2. 再試行時にワーカーが消えていた（NOT_FOUND + JOURNAL_LOST の証拠）→ 再観測し、stopDrained で停止証明を待つ
    //    （それまで Session は RELEASING のまま）
    // 3. 停止証明が得られたら binding を RELEASED にし、世代・seed・ハンドル・lease は元のまま保存される
    // 4. 以降の release / drain は追加の停止・解放を行わない。ワーカーの再起動も一度もしない
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void failedAdoptedReleaseReobservesTheOriginalWorkerWithoutRestart(boolean detach) throws Exception {
        var binding = ready();
        var saved = bindings.admitSession(sessions, candidate(binding, "original"));
        assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        transport.loseReleaseReply = true;
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var first = detach ? service.release("harness", "original").toCompletableFuture()
                    : service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var failure = assertThrows(ExecutionException.class, () -> first.get(5, TimeUnit.SECONDS));
            assertEquals("runtime_session_release_failed", assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(1, provisioner.observations);
            assertEquals(1, transport.releases);
            assertEquals(0, provisioner.stops);

            provisioner.usable = false;
            provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                    evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
            provisioner.stop = new CompletableFuture<>();
            var retry = detach ? service.release("harness", "original").toCompletableFuture()
                    : service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertFalse(retry.isDone());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(detach ? 3 : 2, provisioner.observations);
            assertEquals(1, provisioner.stops);
            assertEquals(1, transport.releases);
            provisioner.stop.complete(receipt(binding));
            retry.get(5, TimeUnit.SECONDS);

            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(binding.getGeneration(), retired.getGeneration());
            assertEquals(binding.getProvisionSeed(), retired.getProvisionSeed());
            assertEquals(binding.getResourceHandle(), retired.getResourceHandle());
            assertEquals(binding.getLease().getRuntimeInstanceId(), retired.getLease().getRuntimeInstanceId());
            assertEquals(binding.getLease().getEndpoint(), retired.getLease().getEndpoint());
            assertEquals(binding.getLease().getToken(), retired.getLease().getToken());
            assertEquals(binding.getLease().getLeaseId(), retired.getLease().getLeaseId());
            assertEquals(binding.getLease().getEpoch(), retired.getLease().getEpoch());
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertTrue(service.release("harness", "original").toCompletableFuture().get());
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
            assertEquals(1, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, transport.attestations);
            assertEquals(0, provisioner.provisions);
        }
    }

    // 【補足】再起動後の release は、観測したワーカーが元のハンドル・Runtime ID・lease ID・epoch・エンドポイントと
    // すべて一致し、かつ drain フェンスが立っている場合に限って許可される。どれか 1 つでも違えば失敗し、
    // Session は READY のまま、解放・停止は行われない（別のワーカーの Session を誤って解放しないため）。
    @ParameterizedTest
    @ValueSource(strings = {"handle", "runtime", "lease", "epoch", "endpoint", "unfenced"})
    void restoredLiveReleaseRequiresTheOriginalIdentityAndDrainFence(String mismatch) throws Exception {
        var binding = ready();
        var saved = bindings.admitSession(sessions, candidate(binding, "original"));
        assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var lease = binding.getLease();
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.ready(
                "handle".equals(mismatch) ? new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "other")) : binding.getResourceHandle(),
                "endpoint".equals(mismatch) ? URI.create("http://127.0.0.1:9998") : lease.getEndpoint(),
                // 【補足】↑ mismatch に応じて、観測結果の項目を 1 つだけ元と異なる値にする。
                "runtime".equals(mismatch) ? "other-runtime" : lease.getRuntimeInstanceId(),
                "lease".equals(mismatch) ? "other-lease" : lease.getLeaseId(),
                "epoch".equals(mismatch) ? lease.getEpoch() + 1 : lease.getEpoch()));
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            if (!"unfenced".equals(mismatch)) {
                service.requestHarnessDrain("tenant", "harness");
            }
            assertThrows(ExecutionException.class, () -> service.release("harness", "original").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(scope, "original").getState());
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.stops);
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
        }
    }

    // 【補足】元のワーカーが消えていた（NOT_FOUND + 喪失証拠）場合、Session はワーカー経由で release できないので、
    // stopDrained の停止証明が得られるまで Session を active のまま保つ。証明後に binding を RELEASED にし、
    // Session も片付ける（transport.releases=0: ワーカーに解放要求は送らない）。
    @ParameterizedTest
    @ValueSource(strings = {"READY", "ACQUIRING", "RELEASING"})
    void absentOriginalWorkerReleasesSavedSessionsOnlyAfterStopProof(String state) throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("one", "two")) {
            var saved = bindings.admitSession(sessions, candidate(binding, id));
            assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.valueOf(state), Instant.now())));
        }
        provisioner.usable = false;
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertFalse(close.isDone());
            assertEquals(2, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(1, provisioner.stops);
            assertEquals(0, transport.releases);
            provisioner.stop.complete(receipt(binding));
            close.get(5, TimeUnit.SECONDS);
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(binding.getGeneration(), retired.getGeneration());
            assertEquals(binding.getResourceHandle(), retired.getResourceHandle());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(1, provisioner.observations);
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.provisions);
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
        }
    }

    // 【補足】再起動後の Broker で、1 つの Session の release（フックからの detach）が呼ばれた場合も、
    // ワーカーが消えていれば先に binding 全体を drain（停止証明）してから Session を片付ける。
    // 証明後は別の Session（earlier-owner）の release も追加の停止なしに成功する。
    @ParameterizedTest
    @ValueSource(strings = {"READY", "ACQUIRING", "RELEASING"})
    void restoredHookDetachDrainsTheAbsentOriginalWorkerBeforeReleasingSessions(String state) throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("original", "earlier-owner")) {
            var saved = bindings.admitSession(sessions, candidate(binding, id));
            assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.valueOf(state), Instant.now())));
        }
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        try (var service = restoredService(bindings, Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var release = service.release("harness", "original").toCompletableFuture();
            assertFalse(release.isDone());
            assertEquals(2, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            provisioner.stop.complete(receipt(binding));
            assertTrue(release.get(5, TimeUnit.SECONDS));
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(binding.getGeneration(), retired.getGeneration());
            assertEquals(binding.getResourceHandle(), retired.getResourceHandle());
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(2, provisioner.observations);
            assertEquals(1, provisioner.stops);
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.provisions);
            assertTrue(service.release("harness", "earlier-owner").toCompletableFuture().get());
            assertEquals(1, provisioner.stops);
        }
    }

    // 【補足】「ワーカー不在」の根拠が不十分な場合（証拠なしの NOT_FOUND、別ハンドル/別 lease の証拠、UNKNOWN）は、
    // 停止処理に進まず drain を失敗させる。Session は active のまま、停止も解放もしない。
    @ParameterizedTest
    @ValueSource(strings = {"missing", "handle", "lease", "unknown"})
    void missingOrForeignAbsenceEvidenceCannotStopTheOriginalWorker(String mismatch) throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        var loss = evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        if ("handle".equals(mismatch) || "lease".equals(mismatch)) {
            loss = new RuntimeRecoveryEvidence(loss.evidenceId(), loss.fact(), loss.source(), loss.observedAt(), loss.hostDomain(),
                    loss.provisionRequestId(), loss.runtimeInstanceId(), loss.runtimeIncarnation(),
                    "lease".equals(mismatch) ? "other-lease" : loss.leaseId(), loss.epoch(),
                    "handle".equals(mismatch) ? new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "other")) : loss.resourceHandle());
        }
        provisioner.observation = CompletableFuture.completedFuture("missing".equals(mismatch) ? RuntimeObservation.notFound()
                : "unknown".equals(mismatch) ? RuntimeObservation.unknown(binding.getResourceHandle())
                        : RuntimeObservation.notFound(loss, null));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(ExecutionException.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(1, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    // 【補足】stopDrained が失敗した（rejected）、または別 binding の受領証を返した（foreign）場合、
    // 停止が確認できていないので Session を解放せず、受領証も保存しない。
    @ParameterizedTest
    @ValueSource(strings = {"rejected", "foreign"})
    void unconfirmedOriginalStopCannotReleaseTheSavedSession(String failure) throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = "rejected".equals(failure)
                ? CompletableFuture.failedFuture(new RuntimeBrokerException(409, "workspace_close_identity_unverified", "Unknown original PID", false))
                : CompletableFuture.completedFuture(new RuntimeDrainReceipt("other-binding", binding.getGeneration(),
                        binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now()));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(ExecutionException.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(1, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, transport.releases);
            assertEquals(1, provisioner.stops);
        }
    }

    // 【補足】受領証を DB に保存した直後に Broker が落ちた状況を、java.lang.reflect.Proxy（動的プロキシ: インターフェースの
    // 呼び出しを横取りできる仕組み）で再現する。completeStoppedSessionRelease だけ例外を投げ、他は本物のリポジトリに委譲する。
    // 次の Broker は保存済みの受領証から処理を再開し、再度停止や観測をせずに Session と binding を RELEASED にする。
    @Test
    void stoppedSessionReleaseResumesFromThePersistedReceipt() throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        var interrupted = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (method.getName().equals("completeStoppedSessionRelease")) {
                        throw new IllegalStateException("Broker stopped after persisting the receipt");
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var first = restoredService(interrupted, Duration.ofSeconds(2))) {
            first.requestHarnessDrain("tenant", "harness");
            assertThrows(ExecutionException.class, () -> first.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertTrue(bindings.findById(binding.getBindingId()).getDrainReceipt().matches(binding));
        }
        try (var second = service()) {
            second.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(binding.getBindingId()).getState());
            assertEquals(1, provisioner.stops);
            assertEquals(1, provisioner.observations);
            assertEquals(0, transport.releases);
        }
    }

    // 【補足】1 つ目の Broker の drain 操作が期限（600 ミリ秒の claim）切れになった後で、その停止結果が遅れて届いても
    // 保存・反映されないことを確認する。処理は 2 つ目の Broker が引き継ぎ、自分の停止結果で完了させる。
    // 期限切れの操作が後から結果を書き込むと、引き継いだ側の状態と食い違うため（フェンシングの考え方）。
    @Test
    void expiredDrainCannotPersistALateReceiptOrReleaseTheOriginalSession() throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        var late = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = late;
        try (var first = service(Duration.ofMillis(600)); var second = service()) {
            first.requestHarnessDrain("tenant", "harness");
            var expired = first.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertThrows(ExecutionException.class, () -> expired.get(6, TimeUnit.SECONDS));
            provisioner.stop = new CompletableFuture<>();
            var resumed = second.drainHarnessSession("tenant", "harness").toCompletableFuture();
            late.complete(receipt(binding));
            assertFalse(resumed.isDone());
            assertEquals(1, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            provisioner.stop.complete(receipt(binding));
            resumed.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
            assertEquals(0, transport.releases);
        }
    }

    // 【補足】本物の永続 LocalProcessRuntimeProvisioner を使ったテスト。ハンドルが DB に保存される前（PROVISIONING /
    // RECOVERY_BLOCKED）の binding を drain すると、ワーカーを起動せずに RELEASED にし、ローカル登録も
    // RETIRED（PID なし）にする。登録の INTENT が既にある場合・無い場合の両方を確認する。
    // その後、遅れて届いた provision はブロックされ、同じ要求の binding も再作成できない。
    @ParameterizedTest
    @CsvSource({"PROVISIONING,false", "PROVISIONING,true", "RECOVERY_BLOCKED,false", "RECOVERY_BLOCKED,true"})
    @DisabledOnOs(OS.WINDOWS)
    void closeRetiresUnstartedBindingsBeforeTheirHandleWasSaved(String state, boolean intentExists,
            @TempDir Path directory) throws Exception {
        var initial = bindings.findOrCreate(request);
        var seed = initial.getProvisionSeed();
        var store = new LocalRuntimeStore(directory.toRealPath(), DurableLocalProcessRuntimeProvisionerTest.HOST);
        try (var local = new LocalProcessRuntimeProvisioner(java.util.List.of("must-not-run"), directory,
                new HttpRuntimeTransport(), null, store)) {
            if (intentExists) {
                local.ensureResource(request, seed, null).toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
            if ("RECOVERY_BLOCKED".equals(state)) {
                var claimed = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
                var blocked = bindings.compareAndSet(claimed,
                        claimed.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now()));
                assertNotNull(blocked);
                bindings.releaseOperation(blocked.getBindingId(), "setup", blocked.getOperationGeneration());
            }
            assertNull(bindings.findById(initial.getBindingId()).getResourceHandle());
            try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                    local, transport, bindings, sessions, executions, "drainer",
                    Duration.ofSeconds(2), Duration.ofSeconds(2))) {
                service.requestHarnessDrain("tenant", "harness");
                service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
                var retired = bindings.findById(initial.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
                assertNotNull(retired.getDrainReceipt());
                assertTrue(retired.getDrainReceipt().matches(retired));
                assertNull(retired.getLossEvidence());
                var registration = store.locked(request, seed, retired.getResourceHandle(), false,
                        (resource, saved) -> saved);
                assertEquals(LocalRuntimeStore.State.RETIRED, registration.state());
                assertEquals(0, registration.pid());
                assertNull(registration.process());
                assertEquals(0, transport.releases);
                var delayed = assertThrows(ExecutionException.class,
                        () -> local.provision(request, seed).toCompletableFuture().get(5, TimeUnit.SECONDS));
                assertEquals("runtime_broker_recovery_blocked",
                        assertInstanceOf(RuntimeBrokerException.class, delayed.getCause()).getCode());
                assertThrows(RuntimeBrokerException.class, () -> bindings.findOrCreate(request));
                service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
        }
    }

    // 【補足】ローカルプロビジョナーのスレッドプールが満杯（LocalProcessExecutorTest.Saturation で再現）で warm が
    // 503 runtime_local_capacity（再試行可能）になっても、binding を RECOVERY_BLOCKED にせず PROVISIONING のまま、
    // 同じ seed・ハンドルで保持し、操作の所有者も解放することを確認する。満杯が解消すれば同じ binding で READY になる。
    // 永続モードの場合は、後片付けとして stopDrained でワーカーを止める。
    @ParameterizedTest
    @CsvSource({"false,false,executor", "false,false,readers", "true,false,executor", "true,true,executor"})
    @DisabledOnOs(OS.WINDOWS)
    void localCapacityRefusalPreservesTheOriginalBindingForRetry(boolean durable, boolean savedHandle,
            String pool, @TempDir Path directory) throws Exception {
        var store = durable ? new LocalRuntimeStore(directory.toRealPath(),
                DurableLocalProcessRuntimeProvisionerTest.HOST) : null;
        var http = new HttpRuntimeTransport();
        try (var local = new LocalProcessRuntimeProvisioner(java.util.List.of("node",
                Path.of("src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString()),
                directory, http, ignored -> "storage", store)) {
            var initial = bindings.findOrCreate(request);
            if (savedHandle) {
                var handle = local.ensureResource(request, initial.getProvisionSeed(), null)
                        .toCompletableFuture().get(5, TimeUnit.SECONDS);
                var claim = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
                initial = bindings.compareAndSet(claim, claim.withResourceHandle(handle, Instant.now()));
                assertNotNull(initial);
                bindings.releaseOperation(initial.getBindingId(), "setup", initial.getOperationGeneration());
                initial = bindings.findById(initial.getBindingId());
            }
            try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    local, http, bindings, sessions, executions, "capacity", Duration.ofSeconds(10),
                    Duration.ofSeconds(10))) {
                RuntimeBindingRecord ready = null;
                try {
                    try (var blocked = new LocalProcessExecutorTest.Saturation(
                            LocalProcessExecutorTest.pool(local, pool), "readers".equals(pool) ? 64 : 16)) {
                        var error = assertThrows(ExecutionException.class,
                                () -> service.warm("harness").toCompletableFuture().get(5, TimeUnit.SECONDS));
                        var refusal = assertInstanceOf(RuntimeBrokerException.class, error.getCause());
                        assertEquals(503, refusal.getStatusCode());
                        assertEquals("runtime_local_capacity", refusal.getCode());
                        assertTrue(refusal.isRetryable());
                        var retained = bindings.findById(initial.getBindingId());
                        assertEquals(RuntimeBindingRecord.State.PROVISIONING, retained.getState());
                        assertEquals(initial.getProvisionSeed(), retained.getProvisionSeed());
                        assertEquals(initial.getResourceHandle(), retained.getResourceHandle());
                        assertNull(retained.getOperationOwner());
                    }
                    ready = service.warm("harness").toCompletableFuture().get(10, TimeUnit.SECONDS);
                    assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
                    assertEquals(initial.getBindingId(), ready.getBindingId());
                    assertEquals(initial.getProvisionSeed(), ready.getProvisionSeed());
                } finally {
                    if (durable && ready != null) {
                        local.stopDrained(ready.withDrainRequested(true, Instant.now()))
                                .toCompletableFuture().get(10, TimeUnit.SECONDS);
                    }
                }
            }
        }
    }

    // 【補足】上のテストの逆側。エラーコードが runtime_local_capacity というだけ、または原因が RejectedExecutionException
    // というだけでは「容量不足による一時的拒否」とはみなさず、通常の失敗として RECOVERY_BLOCKED（運用者対応待ち）にする。
    // 判定は RuntimeProvisionFailureHandler.isLocalCapacityRefusal() で、local-process 種別・503・再試行可能・
    // コード runtime_local_capacity・原因 RejectedExecutionException のすべてが揃ったときだけ容量不足として扱う。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void capacityCodeOrRejectionCauseAloneCannotBypassRecoveryBlocking(boolean matchingCode) throws Exception {
        var initial = bindings.findOrCreate(request);
        provisioner.resource = CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                matchingCode ? "runtime_local_capacity" : "runtime_provision_failed", "Worker failure", true,
                matchingCode ? null : new java.util.concurrent.RejectedExecutionException()));
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                provisioner, transport, bindings, sessions, executions, "capacity", Duration.ofSeconds(10),
                Duration.ofSeconds(10))) {
            var error = assertThrows(ExecutionException.class,
                    () -> service.warm("harness").toCompletableFuture().get(5, TimeUnit.SECONDS));
            var refusal = assertInstanceOf(RuntimeBrokerException.class, error.getCause());
            assertEquals("runtime_broker_recovery_blocked", refusal.getCode());
            assertFalse(refusal.isRetryable());
            assertEquals(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                    bindings.findById(initial.getBindingId()).getState());
            assertEquals(0, provisioner.provisions);
        }
    }

    // 【補足】drain の途中（停止・観測・解放のいずれか）で応答が返らず止まった場合のテスト。
    // 1. 1 つ目の Broker（claim 期限 600 ミリ秒）は runtime_broker_reconcile_timeout（再試行可能）で失敗し、
    //    操作の所有者を解放する（他の Broker が引き継げるように）。受領証は保存しない
    // 2. 2 つ目の Broker が drain を引き継いだ後で、1 つ目の止まっていた応答が遅れて完了しても、
    //    操作世代・状態・受領証に影響しない（遅延した完了を締め出す: フェンシング）
    // 3. 2 つ目の Broker 自身の停止結果で RELEASED になる
    @ParameterizedTest
    @ValueSource(strings = {"stop", "reconcile", "release"})
    void stalledDrainReleasesItsClaimAndFencesLateCompletion(String step) throws Exception {
        var binding = ready();
        if (!"stop".equals(step)) {
            bindings.admitSession(sessions, candidate(binding, "original"));
        }
        var stopped = new CompletableFuture<RuntimeDrainReceipt>();
        var observed = new CompletableFuture<RuntimeObservation>();
        var released = new CompletableFuture<Boolean>();
        provisioner.stop = "stop".equals(step) ? stopped : null;
        provisioner.observation = "reconcile".equals(step) ? observed : null;
        transport.releaseResponse = "release".equals(step) ? released : null;
        try (var first = service(Duration.ofMillis(600)); var second = service()) {
            first.requestHarnessDrain("tenant", "harness");
            var close = first.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var timeout = assertThrows(ExecutionException.class, () -> close.get(6, TimeUnit.SECONDS));
            var failure = assertInstanceOf(RuntimeBrokerException.class, timeout.getCause());
            assertEquals("runtime_broker_reconcile_timeout", failure.getCode());
            assertTrue(failure.isRetryable());
            assertNull(bindings.findById(binding.getBindingId()).getOperationOwner());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            provisioner.observation = null;
            transport.releaseResponse = null;
            var replacementStop = new CompletableFuture<RuntimeDrainReceipt>();
            provisioner.stop = replacementStop;
            var replacement = second.drainHarnessSession("tenant", "harness").toCompletableFuture();
            var current = bindings.findById(binding.getBindingId());
            stopped.complete(receipt(binding));
            observed.complete(RuntimeObservation.ready(binding.getResourceHandle(), binding.getLease().getEndpoint(),
                    binding.getLease().getRuntimeInstanceId(), binding.getLease().getLeaseId(), binding.getLease().getEpoch()));
            released.complete(true);
            assertFalse(replacement.isDone());
            assertEquals(current.getOperationGeneration(), bindings.findById(binding.getBindingId()).getOperationGeneration());
            assertEquals(RuntimeBindingRecord.State.DRAINING, bindings.findById(binding.getBindingId()).getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            replacementStop.complete(receipt(binding));
            replacement.get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(binding.getBindingId()).getState());
        }
    }

    // 【補足】同じストレージを使う binding が RECOVERY_BLOCKED / LOST（停止が証明されていない）の間は、
    // 別の Harness Session がそのストレージに新しい配置を作ろうとしても runtime_placement_recovery_required で拒否する
    // （古いワーカーがまだ書き込んでいるかもしれないストレージを二重に使わないため）。
    // 別ストレージなら作成できる。drain 中の停止がブロックされた間も拒否は続き、停止が証明されて RELEASED になって
    // 初めて同じストレージへの配置が許可される。
    @ParameterizedTest
    @ValueSource(strings = {"RECOVERY_BLOCKED", "LOST"})
    void drainingBlocksRivalStoragePlacementUntilStopIsProven(String state) throws Exception {
        RuntimeBindingRepository registry = bindings;
        var ready = ready(registry);
        var claimed = registry.claimOperation(ready.getBindingId(), "block", Duration.ofSeconds(10));
        var blocked = registry.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.valueOf(state),
                claimed.getLease(), Instant.now()));
        assertNotNull(blocked);
        var binding = registry.releaseOperation(blocked.getBindingId(), "block", blocked.getOperationGeneration());
        var rivalScope = new RuntimeScope("tenant", "other-workspace", "1", "/different-path",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var rival = new RuntimeProvisionRequest(rivalScope, "rival", "local-process", "storage");
        assertEquals("runtime_placement_recovery_required",
                assertThrows(RuntimeBrokerException.class, () -> registry.findOrCreate(rival)).getCode());
        var stop = new CompletableFuture<RuntimeDrainReceipt>();
        provisioner.stop = stop;
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, registry, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            var close = service.drainHarnessSession("tenant", "harness").toCompletableFuture();
            assertEquals("LOST".equals(state) ? RuntimeBindingRecord.State.LOST : RuntimeBindingRecord.State.DRAINING,
                    registry.findById(binding.getBindingId()).getState());
            assertEquals("runtime_placement_recovery_required",
                    assertThrows(RuntimeBrokerException.class, () -> registry.findOrCreate(rival)).getCode());
            registry.findOrCreate(new RuntimeProvisionRequest(rivalScope, "unrelated", "local-process", "other-storage"));
            stop.completeExceptionally(LocalRuntimeStore.blocked());
            var failure = assertThrows(ExecutionException.class, close::get);
            assertEquals("runtime_broker_recovery_blocked", ((RuntimeBrokerException) failure.getCause()).getCode());
            assertNull(registry.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals("runtime_placement_recovery_required",
                    assertThrows(RuntimeBrokerException.class, () -> registry.findOrCreate(rival)).getCode());
            provisioner.stop = null;
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(RuntimeBindingRecord.State.RELEASED, registry.findById(binding.getBindingId()).getState());
            assertNotNull(registry.findOrCreate(rival));
        }
    }

    // 【補足】同じ Broker が warm（起動準備）中に drain を呼んでも、その起動処理の操作権（claim）を横取りして使わない。
    // drain は失敗し binding は PROVISIONING のまま。起動処理が失敗して操作権が解放された後の drain で RELEASED になる。
    @Test
    void closeDoesNotReuseTheSameBrokersProvisioningClaim() throws Exception {
        provisioner.resource = new CompletableFuture<>();
        try (var service = warmingService()) {
            var warm = service.warm("harness").toCompletableFuture();
            var original = bindings.findByHarnessSession("tenant", "harness", null, 50).getFirst();
            provisioner.original = original;
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness")
                    .toCompletableFuture().get());
            assertEquals(RuntimeBindingRecord.State.PROVISIONING,
                    bindings.findById(original.getBindingId()).getState());
            assertEquals(0, provisioner.stops);
            provisioner.resource.completeExceptionally(new RuntimeBrokerException(503,
                    "fixture_unavailable", "Resource reply failed", true));
            assertThrows(Exception.class, warm::get);
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(original.getBindingId()).getState());
        }
    }

    // 【補足】元の Broker が起動準備中に、別の Broker が（元の操作権の期限を DB 上で過去にしてから）drain して binding を
    // RELEASED にした場合、元の Broker に遅れて届いた ensureResource の結果ではワーカーを起動できない（provisions=0）。
    // 946684800000 は 2000-01-01 のエポックミリ秒で、「期限切れ」を作るための値。
    @Test
    void oldProvisioningReplyCannotLaunchAfterAnotherBrokerRetiresItsIntent() throws Exception {
        provisioner.resource = new CompletableFuture<>();
        try (var originalService = warmingService(); var replacement = service()) {
            var warm = originalService.warm("harness").toCompletableFuture();
            var original = bindings.findByHarnessSession("tenant", "harness", null, 50).getFirst();
            provisioner.original = original;
            replacement.requestHarnessDrain("tenant", "harness");
            try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                    "UPDATE ma_runtime_binding SET operation_lease_until = 946684800000 WHERE binding_id = ?")) {
                statement.setString(1, original.getBindingId());
                statement.executeUpdate();
            }
            replacement.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            provisioner.resource.complete(handle());
            assertThrows(Exception.class, warm::get);
            var retired = bindings.findById(original.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertNotNull(retired.getDrainReceipt());
            assertNull(retired.getLossEvidence());
            assertEquals(1, provisioner.stops);
            assertEquals(0, provisioner.provisions);
        }
    }

    // 【補足】LOST（ワーカー喪失）の binding に未解放の Session が残っている場合、通常の drain では片付けられず
    // workspace_close_execution_unsettled で失敗し、Session も binding もそのまま残る（復旧手順が必要）。
    @Test
    void lostBindingWithAnUnreleasedSessionStillRequiresRecovery() throws Exception {
        var binding = ready();
        var session = bindings.admitSession(sessions, candidate(binding, "one"));
        var claimed = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(10));
        var lost = bindings.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.LOST,
                claimed.getLease(), Instant.now()));
        bindings.releaseOperation(lost.getBindingId(), "setup", lost.getOperationGeneration());
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals("workspace_close_execution_unsettled",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertTrue(sessions.findById(scope, session.getRuntimeSessionId()).isActive());
            assertEquals(RuntimeBindingRecord.State.LOST, bindings.findById(binding.getBindingId()).getState());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
        }
    }

    // 【補足】drainHarnessResources（Harness Session の資源一括片付け。ライフサイクル操作の権限 authority が必要）の
    // テスト。LOST の binding に所有者 Session（MCP 用・Hook 用）が残っている場合、元のワーカーの停止証明が得られるまで
    // Session を active のまま保ち、証明後に Session と binding を片付ける。再実行しても停止は 1 回だけ。
    @Test
    void stoppedResourcesReleaseLostOwnersOnlyAfterOriginalStopProof() throws Exception {
        var binding = ready();
        for (String id : java.util.List.of("mcp-owner", "hook-owner")) {
            var owner = bindings.admitSession(sessions, candidate(binding, id));
            assertNotNull(sessions.compareAndSet(owner, owner.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        }
        var claimed = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(10));
        var lost = bindings.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.LOST, claimed.getLease(), Instant.now()));
        assertNotNull(lost);
        bindings.releaseOperation(lost.getBindingId(), "setup", lost.getOperationGeneration());
        provisioner.usable = false;
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        var authority = resourceClaim();
        try (var service = service()) {
            var cleanup = service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture();
            assertFalse(cleanup.isCompletedExceptionally(),
                    () -> cleanup.handle((ignored, error) -> String.valueOf(error)).join());
            assertFalse(cleanup.isDone());
            assertEquals(2, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(1, provisioner.stops);
            provisioner.stop.complete(receipt(binding));
            cleanup.get(5, TimeUnit.SECONDS);
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(retired));
            assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
            assertEquals(0, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, provisioner.provisions);
            service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture().get();
            assertEquals(1, provisioner.stops);
        }
    }

    // 【補足】ツール実行（ToolExecutionRecord）が UNKNOWN（ワーカーに送ったが結果が分からない）状態で残っている場合、
    // 資源の片付けは workspace_close_execution_unsettled で失敗し、停止も解放もしない。
    // 結果不明の実行を黙って消すと、副作用が実際に起きたかどうかを誰も確認できなくなるため。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void stoppedResourceRecoveryDoesNotClearUnknownExecution(boolean lost) throws Exception {
        var binding = ready();
        var owner = bindings.admitSession(sessions, candidate(binding, "mcp-owner"));
        var prepared = ToolExecutionRecord.prepared("execution", "key", binding.getBindingId(), binding.getGeneration(),
                "harness", "mcp-owner", "prompt", "call", "digest", java.util.Map.of("sessionId", "mcp-owner", "promptId", "prompt", "callId", "call", "argsDigest", "digest"));
        executions.findOrCreate(prepared);
        var dispatch = executions.claimDispatch("execution", "dispatcher", Duration.ofSeconds(10));
        assertNotNull(executions.compareAndSet(dispatch, dispatch.withUnknown(), "dispatcher", dispatch.getDispatchGeneration()));
        if (lost) {
            var claimed = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(10));
            var absent = bindings.compareAndSet(claimed, claimed.withState(RuntimeBindingRecord.State.LOST, claimed.getLease(), Instant.now()));
            bindings.releaseOperation(absent.getBindingId(), "setup", absent.getOperationGeneration());
        }
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        var authority = resourceClaim();
        try (var service = service()) {
            var failure = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture().get());
            assertEquals("workspace_close_execution_unsettled", assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertTrue(sessions.findById(scope, owner.getRuntimeSessionId()).isActive());
            assertNull(bindings.findById(binding.getBindingId()).getDrainReceipt());
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    // 【補足】資源片付けの途中で、ライフサイクル操作の claim 世代が別の操作に進められた（権限が置き換えられた）場合、
    // 古い権限のまま Session を解放したり binding を RELEASED にしたりできないことを確認する。
    // 動的プロキシで「停止完了の直前 / Session 解放の直前 / RELEASED 書き込みの直前」に世代を進める。
    // 失敗後、新しい世代の権限（generation=2）で再実行すれば片付けが完了する。
    @ParameterizedTest
    @ValueSource(strings = {"stop", "release", "complete"})
    void stoppedResourceReplyCannotReleaseOwnersUnderASupersededClaim(String phase) throws Exception {
        var binding = ready();
        var owner = bindings.admitSession(sessions, candidate(binding, "mcp-owner"));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        provisioner.stop = new CompletableFuture<>();
        var authority = resourceClaim();
        var switched = new java.util.concurrent.atomic.AtomicBoolean();
        var guarded = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (("release".equals(phase) && method.getName().equals("completeStoppedSessionRelease")
                            || "complete".equals(phase) && method.getName().equals("compareAndSet")
                                    && ((RuntimeBindingRecord) arguments[1]).getState() == RuntimeBindingRecord.State.RELEASED)
                            && switched.compareAndSet(false, true)) {
                        advanceResourceClaim();
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, guarded, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            var cleanup = service.drainHarnessResources("tenant", "harness", authority, true).toCompletableFuture();
            assertFalse(cleanup.isDone());
            if ("stop".equals(phase)) {
                advanceResourceClaim();
            }
            provisioner.stop.complete(receipt(binding));
            assertThrows(ExecutionException.class, cleanup::get);
            assertEquals(!"complete".equals(phase), sessions.findById(scope, owner.getRuntimeSessionId()).isActive());
            assertEquals("stop".equals(phase), bindings.findById(binding.getBindingId()).getDrainReceipt() == null);
            assertNotEquals(RuntimeBindingRecord.State.RELEASED, bindings.findById(binding.getBindingId()).getState());
            var current = new RuntimeLifecycleAuthority(authority.operationId(), 2);
            service.drainHarnessResources("tenant", "harness", current, true).toCompletableFuture().get();
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, owner.getRuntimeSessionId()).getState());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.provisions);
        }
    }

    // 【補足】UNKNOWN のツール実行がある間は、ワーカーが生きていても（absent=false）消えていても（true）、
    // drain は Session の解放もワーカーの停止も行わない。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unknownExecutionBlocksReleaseAndStop(boolean absent) throws Exception {
        var binding = ready();
        var session = bindings.admitSession(sessions, candidate(binding, "one"));
        var prepared = ToolExecutionRecord.prepared("execution", "key", binding.getBindingId(), binding.getGeneration(),
                "harness", "one", "prompt", "call", "digest", java.util.Map.of("sessionId", "one", "promptId", "prompt", "callId", "call", "argsDigest", "digest"));
        executions.findOrCreate(prepared);
        var claimed = executions.claimDispatch("execution", "dispatcher", Duration.ofSeconds(10));
        assertNotNull(executions.compareAndSet(claimed, claimed.withUnknown(), "dispatcher", claimed.getDispatchGeneration()));
        if (absent) {
            provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                    evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        }
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertTrue(sessions.findById(scope, session.getRuntimeSessionId()).isActive());
            assertEquals(0, provisioner.stops);
            assertEquals(0, transport.releases);
        }
    }

    // 【補足】停止応答が失われた（1 回目の stopDrained が 503 unconfirmed）後、別の Broker が recoverBinding しても
    // binding を変更せず（版・喪失証拠そのまま、観測もしない）、drain の再実行で同じ世代に対して停止を再試行する。
    @Test
    void lostStopReplyRetriesOriginalGeneration() throws Exception {
        var binding = ready();
        provisioner.loseReply = true;
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
        }
        try (var restored = service()) {
            var before = bindings.findById(binding.getBindingId());
            var observed = restored.recoverBinding(binding.getBindingId(), binding.getGeneration())
                    .toCompletableFuture().get();
            assertEquals(before.getVersion(), observed.getVersion());
            assertNull(observed.getLossEvidence());
            assertEquals(0, provisioner.observations);
            restored.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(binding.getGeneration(), bindings.findById(binding.getBindingId()).getGeneration());
            assertEquals(2, provisioner.stops);
        }
    }

    // 【補足】Session の release 応答が失われた場合、Session は RELEASING のまま保たれ、ワーカーは停止しない
    // （解放が確認されていない Session があるのにワーカーを止めると、その Session の後始末が不明になる）。
    // 別の Broker の drain で release を再送し、確認できてから停止する。
    @Test
    void lostReleaseReplyPinsTheWorkerUntilTheSavedSessionIsConfirmed() throws Exception {
        var binding = ready();
        var session = bindings.admitSession(sessions, candidate(binding, "original"));
        transport.loseReleaseReply = true;
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            assertThrows(Exception.class, () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals(RuntimeSessionRecord.State.RELEASING, sessions.findById(scope, "original").getState());
            assertEquals(0, provisioner.stops);
        }
        try (var replacement = service()) {
            replacement.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            var released = sessions.findById(scope, session.getRuntimeSessionId());
            assertEquals(RuntimeSessionRecord.State.RELEASED, released.getState());
            assertEquals(binding.getGeneration(), released.getRuntimeGeneration());
            assertEquals(2, transport.releases);
            assertEquals(1, provisioner.stops);
        }
    }

    // 【補足】drain 完了を DB に保存した後、操作権の解放（releaseOperation）だけが失敗しても、drain 自体は成功扱いになる。
    // 後片付けの失敗で「完了済みの結果」を失敗と報告しないこと。再実行しても停止は 1 回だけ。
    @Test
    void claimCleanupFailureDoesNotMaskPersistedDrainCompletion() throws Exception {
        var binding = ready();
        var tracked = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (method.getName().equals("releaseOperation")) {
                        throw new IllegalStateException("Claim cleanup connection failed");
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var service = new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(new AssertionError()),
                provisioner, transport, tracked, sessions, executions, "drainer", Duration.ofSeconds(2), Duration.ofSeconds(2))) {
            service.requestHarnessDrain("tenant", "harness");
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            var retired = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
            assertTrue(retired.getDrainReceipt().matches(binding));
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(1, provisioner.stops);
        }
    }

    // 【補足】元のワーカーが使用不可（isUsable=false）だが喪失の証拠も無い場合、drain は 409
    // workspace_close_identity_unverified（再試行不可）で止まり、Session は READY、binding は DRAINING（drain 要求済み）のまま。
    // 動的プロキシで claimOperation / releaseOperation の回数を数え、drain が操作権を 1 回だけ取り、
    // 自分の分だけ解放する（入れ子で取り直さない）ことを確認する。最後に別の Broker が操作権を取れることも確認。
    // cachedContext=true は acquire 済み（メモリ上に文脈がある）ケースで、その場合は観測もしない。
    // assertAll は複数の検証をまとめて実行し、失敗をすべて報告する JUnit 5 の機能。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void unusableOriginalWorkerBlocksCloseWithoutReenteringItsClaim(boolean cachedContext) throws Exception {
        var binding = ready();
        var claims = new AtomicInteger();
        var releases = new AtomicInteger();
        var tracked = (RuntimeBindingRepository) Proxy.newProxyInstance(RuntimeBindingRepository.class.getClassLoader(),
                new Class<?>[] {RuntimeBindingRepository.class}, (proxy, method, arguments) -> {
                    if (method.getName().equals("claimOperation")) {
                        claims.incrementAndGet();
                    }
                    if (method.getName().equals("releaseOperation")) {
                        releases.incrementAndGet();
                    }
                    try {
                        return method.invoke(bindings, arguments);
                    } catch (InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        try (var service = new RuntimeBrokerService(ignored -> {
            assertTrue(cachedContext, "Restored close must not resolve current authorization or mount");
            return CompletableFuture.completedFuture(scope);
        }, provisioner, transport, tracked, sessions, executions, UUID.randomUUID().toString(),
                Duration.ofSeconds(30), Duration.ofSeconds(30))) {
            if (cachedContext) {
                transport.allowAcquire = true;
                assertEquals(RuntimeSessionRecord.State.READY,
                        service.acquire("harness", "original", "bootstrap").toCompletableFuture().get().getState());
                transport.allowAcquire = false;
                assertEquals(1, transport.acquires);
            } else {
                var saved = bindings.admitSession(sessions, candidate(binding, "original"));
                assertNotNull(sessions.compareAndSet(saved, saved.withState(RuntimeSessionRecord.State.READY, Instant.now())));
            }
            int claimsBefore = claims.get();
            int releasesBefore = releases.get();
            int observationsBefore = provisioner.observations;
            int acquiresBefore = transport.acquires;
            int attestationsBefore = transport.attestations;
            provisioner.usable = false;
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(Exception.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            var error = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            var blocked = bindings.findById(binding.getBindingId());
            assertAll(
                    () -> assertEquals("workspace_close_identity_unverified", error.getCode()),
                    () -> assertEquals(409, error.getStatusCode()),
                    () -> assertFalse(error.isRetryable()),
                    () -> assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(scope, "original").getState()),
                    () -> assertEquals(RuntimeBindingRecord.State.DRAINING, blocked.getState()),
                    () -> assertTrue(blocked.isDrainRequested()),
                    () -> assertNull(blocked.getLossEvidence()),
                    () -> assertNull(blocked.getDrainReceipt()),
                    () -> assertNull(blocked.getOperationOwner()),
                    () -> assertEquals(claimsBefore + 1, claims.get(), "Close must claim only once"),
                    () -> assertEquals(releasesBefore + 1, releases.get(), "Close must release only its own final claim"),
                    () -> assertEquals(observationsBefore + (cachedContext ? 0 : 1), provisioner.observations),
                    () -> assertEquals(acquiresBefore, transport.acquires),
                    () -> assertEquals(attestationsBefore, transport.attestations),
                    () -> assertEquals(0, provisioner.provisions),
                    () -> assertEquals(0, provisioner.stops),
                    () -> assertEquals(0, transport.releases));
            var next = bindings.claimOperation(binding.getBindingId(), "next-broker", Duration.ofSeconds(10));
            assertNotNull(next);
            assertNotNull(bindings.releaseOperation(next.getBindingId(), "next-broker", next.getOperationGeneration()));
        }
    }

    // 【補足】ワーカーへの release が失敗した場合の分類:
    // - 再試行可能（503）→ そのエラーをそのまま返し、後で再実行すれば解放・停止・RELEASED まで進む
    // - 再試行不可（409）→ workspace_close_identity_unverified に変換して返す
    // どちらでも Session は RELEASING・active のまま保持され、binding は DRAINING、停止はまだしない。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void classifiesReleaseFailureWithoutDroppingTheOriginalSession(boolean retryable) throws Exception {
        var binding = ready();
        bindings.admitSession(sessions, candidate(binding, "original"));
        transport.releaseFailure = new RuntimeBrokerException(retryable ? 503 : 409,
                retryable ? "runtime_transport_unavailable" : "runtime_transport_conflict",
                "Original activation could not be cleared", retryable);
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(Exception.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            var error = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(retryable ? "runtime_transport_unavailable" : "workspace_close_identity_unverified", error.getCode());
            assertEquals(retryable ? 503 : 409, error.getStatusCode());
            assertEquals(retryable, error.isRetryable());
            var saved = sessions.findById(scope, "original");
            assertEquals(RuntimeSessionRecord.State.RELEASING, saved.getState());
            assertEquals(binding.getGeneration(), saved.getRuntimeGeneration());
            assertTrue(saved.isActive());
            var blocked = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.DRAINING, blocked.getState());
            assertNull(blocked.getDrainReceipt());
            assertNull(blocked.getLossEvidence());
            assertNull(blocked.getOperationOwner());
            assertEquals(1, transport.releases);
            assertEquals(0, transport.acquires);
            assertEquals(0, transport.attestations);
            assertEquals(0, provisioner.provisions);
            assertEquals(0, provisioner.stops);
            if (retryable) {
                transport.releaseFailure = null;
                service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
                assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(scope, "original").getState());
                var closed = bindings.findById(binding.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, closed.getState());
                assertNotNull(closed.getDrainReceipt());
                assertEquals(2, transport.releases);
                assertEquals(1, provisioner.stops);
                assertEquals(0, transport.acquires);
                assertEquals(0, provisioner.provisions);
            }
        }
    }

    // 【補足】喪失証拠と停止証拠（WRITERS_STOPPED）が既に揃っている binding は、drain フェンスが立っていても
    // recoverBinding で RELEASED まで復旧を完了できる（フェンスは新規受付を止めるもので、既存の復旧は妨げない）。
    @Test
    void closingFenceStillAllowsAlreadyProvenLossToFinishExistingRecovery() throws Exception {
        var binding = ready();
        var claimed = bindings.claimOperation(binding.getBindingId(), "operator", Duration.ofSeconds(10));
        var seed = binding.getProvisionSeed();
        var loss = evidence(seed, binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST);
        var stopped = evidence(seed, binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.WRITERS_STOPPED);
        var lost = bindings.compareAndSet(claimed, claimed.withRecoveryEvidence(loss, stopped, Instant.now()));
        bindings.releaseOperation(lost.getBindingId(), "operator", lost.getOperationGeneration());
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var recovered = service.recoverBinding(binding.getBindingId(), binding.getGeneration()).toCompletableFuture().get();
            assertEquals(RuntimeBindingRecord.State.RELEASED, recovered.getState());
            assertEquals(stopped, recovered.getStopEvidence());
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get();
            assertEquals(0, provisioner.stops);
            assertEquals(0, provisioner.observations);
        }
    }

    // 【補足】ここから共有ワーカー（Workspace 分離で複数の Harness Session が同じワーカーを使う）のテスト。
    // 閉じる Harness Session（harness）の Runtime Session（ours）だけを解放し、他の Harness Session（harness-b）の
    // Session（theirs）や共有ワーカー自体（binding は READY のまま、停止しない）には触れない。
    @Test
    void sessionCloseReleasesOnlyTheClosingSessionsSharedRuntimeSessions() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var theirs = bindings.admitSession(sessions, sharedCandidate(binding, "harness-b", "theirs"));
        assertNotNull(sessions.compareAndSet(theirs, theirs.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(sharedScope, "ours").getState());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "theirs").getState());
            var current = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.READY, current.getState());
            assertFalse(current.isDrainRequested());
            assertNull(current.getDrainReceipt());
            assertEquals(1, transport.releases);
            assertEquals(0, provisioner.stops);
            service.drainHarnessSession("tenant", "harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(1, transport.releases);
        }
    }

    // 【補足】prepareHarnessResources（片付けの準備）では何も解放せず、drainHarnessResources で閉じる側の Session だけを
    // 解放する。共有ワーカーは停止しない。
    @Test
    void resourceCleanupReleasesSharedRuntimeSessionsWithTheClosingSessionsClaim() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var theirs = bindings.admitSession(sessions, sharedCandidate(binding, "harness-b", "theirs"));
        assertNotNull(sessions.compareAndSet(theirs, theirs.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        var authority = resourceClaim();
        try (var service = service()) {
            service.prepareHarnessResources("tenant", "harness", authority).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "ours").getState());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "theirs").getState());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
            service.drainHarnessResources("tenant", "harness", authority, false).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findById(sharedScope, "ours").getState());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "theirs").getState());
            var current = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.READY, current.getState());
            assertNull(current.getDrainReceipt());
            assertEquals(1, transport.releases);
            assertEquals(0, provisioner.stops);
        }
    }

    // 【補足】DB に記録された操作 ID と異なる権限（foreign）で片付けを呼ぶと runtime_admission_closed で拒否され、何も解放しない。
    @Test
    void resourceCleanupWithAForeignClaimLeavesSharedRuntimeSessionsActive() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        resourceClaim();
        try (var service = service()) {
            var failure = assertThrows(ExecutionException.class, () -> service.drainHarnessResources("tenant", "harness",
                    new RuntimeLifecycleAuthority("foreign", 1), false).toCompletableFuture().get());
            assertEquals("runtime_admission_closed",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findById(sharedScope, "ours").getState());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
        }
    }

    // 【補足】共有ワーカーが消えた（喪失証拠あり）場合、1 つの Harness Session を閉じるために共有ワーカーの停止経路を
    // 使ってはならないので、close は workspace_close_identity_unverified で失敗する。ストレージがフェンスされても同じ。
    @Test
    void lostSharedWorkerBlocksSessionClose() throws Exception {
        var binding = ready(bindings, shared);
        var ours = bindings.admitSession(sessions, sharedCandidate(binding, "harness", "ours"));
        assertNotNull(sessions.compareAndSet(ours, ours.withState(RuntimeSessionRecord.State.READY, Instant.now())));
        provisioner.observation = CompletableFuture.completedFuture(RuntimeObservation.notFound(
                evidence(binding.getProvisionSeed(), binding.getResourceHandle(), RuntimeRecoveryEvidence.Fact.JOURNAL_LOST), null));
        try (var service = service()) {
            service.requestHarnessDrain("tenant", "harness");
            var failure = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals("workspace_close_identity_unverified",
                    assertInstanceOf(RuntimeBrokerException.class, failure.getCause()).getCode());
            assertTrue(sessions.findById(sharedScope, "ours").isActive());
            var current = bindings.findById(binding.getBindingId());
            assertEquals(RuntimeBindingRecord.State.READY, current.getState());
            assertNull(current.getDrainReceipt());
            assertEquals(0, transport.releases);
            assertEquals(0, provisioner.stops);
            // Even with the storage fenced for retirement, one Session's close
            // never stops a shared worker through the loss path.
            // ストレージが退役のためにフェンスされていても、一つのセッションのクローズで喪失時の経路
            // を通して共有ワーカーを止めることはない。
            bindings.requestStorageFence("tenant", "storage", "retirement");
            var fenced = assertThrows(ExecutionException.class,
                    () -> service.drainHarnessSession("tenant", "harness").toCompletableFuture().get());
            assertEquals("workspace_close_identity_unverified",
                    assertInstanceOf(RuntimeBrokerException.class, fenced.getCause()).getCode());
            assertEquals(RuntimeBindingRecord.State.READY, bindings.findById(binding.getBindingId()).getState());
            assertEquals(0, provisioner.stops);
        }
    }

    // 【補足】元のワーカー（seed・ハンドル）に一致する復旧証拠を作る。fact は JOURNAL_LOST（喪失）や WRITERS_STOPPED（停止）。
    private RuntimeRecoveryEvidence evidence(RuntimeProvisionSeed seed, RuntimeResourceHandle handle,
            RuntimeRecoveryEvidence.Fact fact) {
        return new RuntimeRecoveryEvidence(fact.name(), fact, "operator-attested:original", Instant.now(), "original-host",
                seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(),
                seed.getLeaseId(), seed.getEpoch(), handle);
    }

    // 【補足】drain フェンスを立て、ma_session_head に操作 ID "lifecycle"・claim 世代 1・期限 30 秒後を直接書き込んで、
    // ライフサイクル操作の権限（RuntimeLifecycleAuthority）を作る。drainHarnessResources の呼び出しに必要。
    private RuntimeLifecycleAuthority resourceClaim() throws Exception {
        bindings.requestHarnessDrain("tenant", "harness");
        try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                "UPDATE ma_session_head SET operation_id = ?, claim_generation = 1,"
                        + " claim_lease_until = ? WHERE tenant_id = ? AND harness_session_id = ?")) {
            RuntimeBrokerTestAccess.setIdentity(statement, 1, "lifecycle");
            statement.setLong(2, System.currentTimeMillis() + 30_000);
            RuntimeBrokerTestAccess.setIdentity(statement, 3, "tenant");
            RuntimeBrokerTestAccess.setIdentity(statement, 4, "harness");
            assertEquals(1, statement.executeUpdate());
        }
        return new RuntimeLifecycleAuthority("lifecycle", 1);
    }

    // 【補足】DB 上の claim_generation を直接 2 に進め、「別の Broker が資源の claim を取り直した」状況を作る。
    private void advanceResourceClaim() throws Exception {
        try (var connection = source.getConnection(); var statement = connection.prepareStatement(
                "UPDATE ma_session_head SET claim_generation = 2")) {
            assertEquals(1, statement.executeUpdate());
        }
    }

    private RuntimeBrokerService service() {
        return service(Duration.ofSeconds(2));
    }

    // 【補足】スコープ解決が常に失敗する Broker。drain/close が現在の認可やマウントを解決しないことを保証するために使う。
    // Broker ID はランダムな UUID（複数 Broker の模擬）。
    private RuntimeBrokerService service(Duration leaseDuration) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.failedFuture(
                new IllegalStateException("Current authorization/mount is unavailable")), provisioner, transport,
                bindings, sessions, executions, UUID.randomUUID().toString(), leaseDuration, leaseDuration);
    }

    // 【補足】再起動後の Broker を模擬。resolve（スコープ解決）は呼ばれたらテスト失敗、テナント解決だけ許可する。
    // HarnessSessionResolver を匿名クラスで実装している。
    private RuntimeBrokerService restoredService(RuntimeBindingRepository registry, Duration leaseDuration) {
        var resolver = new HarnessSessionResolver() {
            public java.util.concurrent.CompletionStage<RuntimeScope> resolve(String harnessSessionId) {
                throw new AssertionError("Close must not resolve current authorization or mount");
            }
            public java.util.concurrent.CompletionStage<String> resolveTenant(String harnessSessionId) {
                return CompletableFuture.completedFuture(scope.getTenantId());
            }
        };
        return new RuntimeBrokerService(resolver, provisioner, transport, registry, sessions, executions,
                UUID.randomUUID().toString(), leaseDuration, leaseDuration);
    }

    // 【補足】通常どおりスコープを解決できる Broker（warm で Runtime を準備するテスト用）。
    private RuntimeBrokerService warmingService() {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner, transport,
                bindings, sessions, executions, UUID.randomUUID().toString(), Duration.ofSeconds(30), Duration.ofSeconds(30));
    }

    private RuntimeBindingRecord ready() {
        return ready(bindings);
    }

    private RuntimeBindingRecord ready(RuntimeBindingRepository registry) {
        return ready(registry, request);
    }

    // 【補足】DB 上に READY の binding を直接作る: findOrCreate → claimOperation（操作権の取得）→ アテステーション済みとして
    // lease とハンドルを保存 → 操作権を解放。作った binding はフェイク Provider の original にも記録する。
    private RuntimeBindingRecord ready(RuntimeBindingRepository registry, RuntimeProvisionRequest provisionRequest) {
        var initial = registry.findOrCreate(provisionRequest);
        var claimed = registry.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claimed.getProvisionSeed();
        var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9999"),
                // 【補足】↑ 形式上のエンドポイント（Transport はフェイクなので実際には接続しない）。
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        var handle = handle();
        var ready = registry.compareAndSet(claimed, claimed.withAttestation(lease, handle, Instant.now(), Instant.now()));
        provisioner.original = ready;
        return registry.releaseOperation(ready.getBindingId(), "setup", ready.getOperationGeneration());
    }

    // 【補足】受付前の Runtime Session（ACQUIRING 状態）。candidate は Session 分離、sharedCandidate は共有ワーカー用。
    private RuntimeSessionRecord candidate(RuntimeBindingRecord binding, String id) {
        return new RuntimeSessionRecord(new RuntimeSession("harness", id, "bootstrap", scope), binding.getBindingId(),
                binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    private RuntimeSessionRecord sharedCandidate(RuntimeBindingRecord binding, String harnessSessionId, String id) {
        return new RuntimeSessionRecord(new RuntimeSession(harnessSessionId, id, "bootstrap", sharedScope),
                binding.getBindingId(), binding.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, Instant.now());
    }

    // 【補足】binding に一致する停止受領証を作る（フェイクの stopDrained が返す値）。
    private RuntimeDrainReceipt receipt(RuntimeBindingRecord binding) {
        return new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                binding.getProvisionSeed().getProvisionRequestId(),
                binding.getResourceHandle() == null ? handle() : binding.getResourceHandle(), Instant.now());
    }

    private RuntimeResourceHandle handle() {
        return new RuntimeResourceHandle("local-process", 2, java.util.Map.of("resource", "original"));
    }

    // 【補足】プロビジョナーのフェイク。drain 中に provision されたら AssertionError で即失敗させ、
    // reconcile / stopDrained では元の binding と一致しているかを assert で確認する。
    // - observation: reconcile の結果（null なら lease どおり READY）
    // - stop: stopDrained の結果（null なら即座に受領証）。未完了の CompletableFuture を入れると「停止待ち」を再現できる
    // - loseReply: 1 回目の停止応答を失わせる / usable: isUsable の戻り値 / resource: ensureResource の結果
    // 内部クラス（static でない）なので、外側のテストの request や receipt() を参照できる。
    private class Provider implements RuntimeProvisioner {
        RuntimeBindingRecord original;
        CompletableFuture<RuntimeDrainReceipt> stop;
        CompletableFuture<RuntimeObservation> observation;
        CompletableFuture<RuntimeResourceHandle> resource;
        boolean loseReply;
        boolean usable = true;
        int stops;
        int observations;
        int provisions;
        public String kind() { return "local-process"; }
        public boolean supportsStartupRecovery(RuntimeResourceHandle handle) { return handle != null; }
        public java.util.concurrent.CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
            assertTrue(binding.hasStoppedWriters());
            return CompletableFuture.completedFuture(null);
        }
        public boolean supportsDrainedStop() { return true; }
        public RuntimeProvisionRequest createRequest(RuntimeScope scope, String id) { return request; }
        public java.util.concurrent.CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle known) { return resource; }
        public java.util.concurrent.CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
            provisions++;
            throw new AssertionError("Close must not provision");
        }
        public java.util.concurrent.CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lease) {
            observations++;
            assertEquals(original.getProvisionSeed(), seed);
            if (observation != null) {
                return observation;
            }
            return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                    lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
        }
        public boolean isUsable(RuntimeLease lease) { return usable; }
        public java.util.concurrent.CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
            assertEquals(original.getBindingId(), binding.getBindingId());
            assertEquals(original.getGeneration(), binding.getGeneration());
            assertTrue(binding.isDrainRequested());
            stops++;
            if (loseReply && stops == 1) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "workspace_close_stop_unconfirmed", "Lost stop reply", true));
            }
            return stop == null ? CompletableFuture.completedFuture(receipt(binding)) : stop;
        }
    }

    // 【補足】ワーカーとの通信（RuntimeTransport）のフェイク。drain/close では attest・acquire・control・execute・cancel が
    // 呼ばれてはならないので、既定ではすべて AssertionError にする（allowAcquire=true のときだけ attest/acquire を許可）。
    // release は呼び出し回数を数え、releaseResponse / releaseFailure / loseReleaseReply で応答を操作できる。
    private static class Transport implements RuntimeTransport {
        int releases;
        int acquires;
        int attestations;
        boolean allowAcquire;
        boolean loseReleaseReply;
        RuntimeBrokerException releaseFailure;
        CompletableFuture<Boolean> releaseResponse;
        public java.util.concurrent.CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
                RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            assertTrue(allowAcquire, "Close must not attest or reacquire");
            attestations++;
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }
        public java.util.concurrent.CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            acquires++;
            if (allowAcquire) {
                return CompletableFuture.completedFuture(null);
            }
            throw new AssertionError("Close must not acquire");
        }
        public java.util.concurrent.CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                java.util.Map<String, Object> operation) { throw new AssertionError("Close must not control"); }
        public java.util.concurrent.CompletionStage<java.util.Map<String, Object>> execute(RuntimeLease lease,
                RuntimeSession session, java.util.Map<String, Object> ref) { throw new AssertionError("Close must not execute"); }
        public java.util.concurrent.CompletionStage<java.util.Map<String, Object>> cancel(RuntimeLease lease,
                RuntimeSession session, java.util.Map<String, Object> ref) { throw new AssertionError("Idle close must not cancel"); }
        public java.util.concurrent.CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            releases++;
            if (releaseResponse != null) {
                return releaseResponse;
            }
            if (releaseFailure != null) {
                return CompletableFuture.failedFuture(releaseFailure);
            }
            if (loseReleaseReply && releases == 1) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "runtime_session_release_failed", "Release reply was lost", true));
            }
            return CompletableFuture.completedFuture(true);
        }
    }

    // 【補足】既定の DataSource: テストごとに独立した H2 インメモリ DB（MySQL 互換モード）を作りスキーマを初期化する。
    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:close-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }
}
