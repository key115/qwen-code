package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: 「永続（durable）モード」の LocalProcessRuntimeProvisioner のテスト。
// ローカルプロセス方式では、Broker が Runtime ワーカーを同じホスト上の子プロセス（node など）として起動する。
// 永続モードでは、起動したワーカーの登録情報（PID・プロセス開始時刻の識別子・状態・エンドポイント）を
// LocalRuntimeStore（provisioning/local/LocalRuntimeStore.java）が状態ディレクトリ内の JSON ファイルに保存し、
// Broker が再起動しても同じワーカーを引き継げる（adopt）ようにする。
// 主な検証観点:
// - 再起動後の引き継ぎ・並行する観測者でも同じワーカーを使い続ける
// - PID 再利用・ホスト/起動セッションの変化・記録の破損などでは、無関係なプロセスを殺したり、
//   「書き込みは止まった」と誤って証明したり、ワーカーを再起動したりしない（安全側に倒す）
// - 運用者による停止証明（attestOperatorStop）や drain 停止（stopDrained）の厳密さ
// 状態の遷移: INTENT（起動予定）→ LAUNCHING（起動中）→ REGISTERED（PID 登録済み）→ READY → RETIRED（廃止・墓標）。
// ワーカーには src/test/resources/fake-attestation-worker.mjs（起動プロトコルを話す偽ワーカー）を使う。
// POSIX のファイル権限やプロセス機能に依存するため Windows では無効（@DisabledOnOs）。
@DisabledOnOs(OS.WINDOWS)
class DurableLocalProcessRuntimeProvisionerTest {
    // 【補足】テスト用の固定ホスト識別子: hostId（マシン ID）・bootId（起動セッション ID）・
    // PID 名前空間・時刻名前空間。いずれかが変わると「別ホスト/再起動後」とみなされる。
    // package-private（修飾子なし）の static なので、同じパッケージの他テストからも使われる。
    static final LocalRuntimeStore.HostIdentity HOST = new LocalRuntimeStore.HostIdentity(
            "a".repeat(32), "11111111-1111-1111-1111-111111111111", "pid:[1]", "time:[1]");
    private static final RuntimeProvisionSeed SEED = RuntimeProvisionSeed.create("binding", 1);
    private static final HttpRuntimeTransport TRANSPORT = new HttpRuntimeTransport();
    // 【補足】@TempDir: JUnit がテストごとに一時ディレクトリを作って注入し、終了後に削除する。状態ディレクトリとして使う。
    @TempDir
    Path directory;
    // 【補足】テスト中に起動したワーカープロセス。@AfterEach で確実に強制終了し、プロセスの取り残しを防ぐ。
    private final List<ProcessHandle> workers = new ArrayList<>();

    @AfterEach
    void cleanup() throws Exception {
        for (ProcessHandle worker : workers) {
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
        }
    }

    // 【補足】macOS 形式のホスト識別子（名前空間が "macos"）で、hostId または bootId が変わった場合のテスト。
    // 別ホスト/再起動後のプロビジョナーは、元のワーカーを引き継がず（UNKNOWN）、drain 停止もせず、
    // 元のワーカーは生きたまま・登録は READY のまま残ることを確認する。
    // hostId が変わった場合は運用者による登録確認・停止証明も拒否する（別マシンの記録は信用できない）。
    // bootId だけ変わった場合（同一マシンの再起動）は登録確認は通る。
    @ParameterizedTest
    @ValueSource(strings = {"host", "boot"})
    void macIdentityChangeCannotAdoptStopOrAttestTheOriginalWorker(String changedField) throws Exception {
        var identity = new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos");
        var store = new LocalRuntimeStore(directory.toRealPath(), identity);
        var request = closeRequest();
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            var binding = closeBinding(request, handle, lease);
            var changed = new LocalRuntimeStore.HostIdentity(
                    changedField.equals("host") ? "b".repeat(32) : identity.hostId(),
                    changedField.equals("boot") ? "22222222-2222-2222-2222-222222222222" : identity.bootId(),
                    "macos", "macos");
            var replaced = new LocalRuntimeStore(directory.toRealPath(), changed);
            assertEquals(changedField.equals("boot"), replaced.rebooted(registration(store, request, handle)));
            try (var second = provisioner(replaced)) {
                assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                        await(second.reconcile(request, SEED, handle, lease)).getOutcome());
                if (changedField.equals("host")) {
                    assertThrows(RuntimeBrokerException.class, () -> second.verifyOperatorRegistration(binding));
                    assertThrows(RuntimeBrokerException.class,
                            () -> second.attestOperatorStop(binding, "11111111-1111-1111-1111-111111111111"));
                } else {
                    second.verifyOperatorRegistration(binding);
                }
                assertBlocked(second.stopDrained(binding));
                assertTrue(workers.getLast().isAlive());
                assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            }
        }
    }

    // 【補足】macOS 実機専用（@EnabledOnOs(OS.MAC)）。実際のホスト識別子と LocalProcessRuntimeProvisioner.durable() で
    // ワーカーを起動し、プロビジョナーを作り直しても READY として引き継げること、
    // stopDrained でそのワーカーだけを確実に停止し、登録上もプロセス不在になることを確認する。
    @org.junit.jupiter.api.condition.EnabledOnOs(OS.MAC)
    @Test
    void nativeMacDurableWorkerIsAdoptedAcrossBrokerRestartAndStoppedExactly() throws Exception {
        directory = directory.toRealPath();
        var request = closeRequest();
        var store = new LocalRuntimeStore(directory, LocalRuntimeStore.HostIdentity.current());
        List<String> command = List.of("node", Path.of("src/test/resources/fake-attestation-worker.mjs")
                .toAbsolutePath().toString());
        RuntimeResourceHandle handle;
        RuntimeLease lease;
        try (var first = LocalProcessRuntimeProvisioner.durable(command, directory, TRANSPORT)) {
            handle = await(first.ensureResource(request, SEED, null));
            lease = launch(first, store, request);
        }
        assertTrue(workers.getLast().isAlive());
        try (var second = LocalProcessRuntimeProvisioner.durable(command, directory, TRANSPORT)) {
            assertEquals(RuntimeObservation.Outcome.READY,
                    await(second.reconcile(request, SEED, handle, lease)).getOutcome());
            assertEquals(lease.getEndpoint(), await(second.provision(request, SEED)).getEndpoint());
            var binding = closeBinding(request, handle, lease);
            assertTrue(await(second.stopDrained(binding)).matches(binding));
            assertTrue(registration(store, request, handle).processAbsent());
            assertFalse(workers.getLast().isAlive());
        }
    }

    // 【補足】通常要求・managed context 要求の両方で:
    // 1. ハンドルは版 2（永続モードの形式）で、provision を繰り返しても同じエンドポイントが返る
    // 2. 状態ディレクトリのどのファイルにもトークン（認証情報）が書かれていない
    // 3. close してもワーカーは止まらない（切り離すだけ）
    // 4. 2 つの新しいプロビジョナー（再起動後の Broker と並行する観測者）がどちらも READY と判定でき、
    //    片方の release や close が、もう片方の lease を無効にしない
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void restartAndConcurrentObserversKeepTheSameWorker(boolean managed) throws Exception {
        RuntimeProvisionRequest request = request(managed);
        LocalRuntimeStore store = store();
        RuntimeLease lease;
        RuntimeResourceHandle handle;
        try (var first = provisioner(store)) {
            handle = await(first.ensureResource(request, SEED, null));
            lease = launch(first, store, request);
            assertEquals(2, handle.getVersion());
            assertEquals(lease.getEndpoint(), await(first.provision(request, SEED)).getEndpoint());
            try (var files = Files.list(directory)) {
                for (Path path : files.toList()) {
                    assertFalse(Files.readString(path).contains(SEED.getToken()), "credential leaked to local disk");
                }
            }
        }
        assertTrue(workers.getFirst().isAlive(), "close must detach");
        try (var second = provisioner(store()); var observer = provisioner(store())) {
            assertEquals(RuntimeObservation.Outcome.READY,
                    await(second.reconcile(request, SEED, handle, lease)).getOutcome());
            assertEquals(RuntimeObservation.Outcome.READY,
                    await(observer.reconcile(request, SEED, handle, lease)).getOutcome());
            await(second.release(request, lease));
            assertTrue(second.isUsable(lease), "late lease discard cannot invalidate the winning observer");
            await(second.confirm(request, lease));
            observer.close();
            await(second.confirm(request, lease));
        }
    }

    // 【補足】ワーカーは READY を出力したが、登録を READY に更新する前に中断された（REGISTERED で止まった）状況を再現する。
    // 別のプロビジョナーが reconcile すると、ワーカーの出力から READY を回復し、登録も READY に進めることを確認する。
    // store.locked(...) は記録ファイルのロックを取ってコールバックを実行するヘルパーで、ここでは状態の書き換えに使う。
    @Test
    void recoversReadyOutputWhenPublicationWasInterrupted() throws Exception {
        var request = request(true);
        var store = store();
        try (var first = provisioner(store); var second = provisioner(store())) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.REGISTERED,
                        record.pid(), record.started(), null));
                return null;
            });
            var observation = await(second.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.READY, observation.getOutcome());
            assertEquals(lease.getEndpoint(), observation.getEndpoint());
            assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
        }
    }

    // 【補足】Linux 専用。登録済みのワーカーが「ゾンビプロセス」（終了したが親が回収していないプロセス）だった場合のテスト。
    // JDK の ProcessHandle.isAlive() はゾンビも生存とみなすため、/proc/<pid>/stat の状態欄で判定する必要がある。
    // 手順:
    // 1. sh の子に 0.1 秒で終わる sleep を作り、親は exec で別の sleep に置き換わる → 子が回収されずゾンビになる
    // 2. /proc の stat に ") Z " が現れるまで最大 5 秒待ってゾンビを見つける
    // 3. その PID を REGISTERED として登録し、provision すると 409・再試行不可で失敗し、登録は RETIRED になる
    // 4. 以降の provision はブロックされ、reconcile は（lease なし）CONFLICT /（lease あり）NOT_FOUND + 喪失証拠を返す
    // 5. 代わりのワーカー（replacement ファイルを作るコマンド）は一度も起動されない
    @org.junit.jupiter.api.condition.EnabledOnOs(OS.LINUX)
    @Test
    void registeredZombieIsRetiredBeforeWaitingForReady() throws Exception {
        var request = request(false);
        var store = store();
        Path replacement = directory.resolve("replacement-worker");
        // 【補足】バックグラウンドの sleep 0.1 がゾンビになる子プロセス。
        Process parent = new ProcessBuilder("/bin/sh", "-c",
                "/bin/sleep 0.1 & exec /bin/sleep 60").start();
        try (var provider = new LocalProcessRuntimeProvisioner(
                List.of("/bin/sh", "-c", "touch \"$1\"", "replacement", replacement.toString()),
                directory, TRANSPORT, null, store)) {
            ProcessHandle zombie = null;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (zombie == null && System.nanoTime() < deadline) {
                zombie = parent.children().filter(process -> {
                    try {
                        return Files.readString(Path.of("/proc", Long.toString(process.pid()), "stat"))
                                .contains(") Z ");
                    } catch (java.io.IOException absent) {
                        return false;
                    }
                }).findFirst().orElse(null);
                Thread.sleep(10);
            }
            assertNotNull(zombie, "the child must remain unreaped");
            assertTrue(zombie.isAlive(), "the JDK still considers a zombie alive");
            long pid = zombie.pid();
            String started = LocalRuntimeStore.startIdentity(zombie);
            var handle = await(provider.ensureResource(request, SEED, null));
            store.locked(request, SEED, handle, false, (resource, original) -> {
                resource.createReady();
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.REGISTERED,
                        pid, started, null));
                return null;
            });
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> provider.provision(request, SEED).toCompletableFuture().get(5, TimeUnit.SECONDS));
            var conflict = org.junit.jupiter.api.Assertions.assertInstanceOf(
                    RuntimeBrokerException.class, failure.getCause());
            assertEquals(409, conflict.getStatusCode());
            assertFalse(conflict.isRetryable());
            var retired = registration(store, request, handle);
            assertEquals(LocalRuntimeStore.State.RETIRED, retired.state());
            assertEquals(handle, retired.handle());
            assertEquals(pid, retired.pid());
            assertEquals(started, retired.started());
            assertBlocked(provider.provision(request, SEED));
            var observation = await(provider.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observation.getOutcome());
            assertNull(observation.getStopEvidence());
            var lease = new RuntimeLease(SEED.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    // 【補足】↑ 公開済みだった体の lease（ポート 9 は discard ポートで、実際には使わない）。
                    SEED.getToken(), SEED.getLeaseId(), SEED.getEpoch());
            var lost = await(provider.reconcile(request, SEED, handle, lease));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, lost.getOutcome());
            assertNotNull(lost.getLossEvidence());
            assertNull(lost.getStopEvidence());
            assertFalse(Files.exists(replacement), "the original placement must never launch a replacement");
        } finally {
            parent.destroyForcibly();
            assertTrue(parent.waitFor(5, TimeUnit.SECONDS));
        }
    }

    // 【補足】RuntimeBrokerService + H2 DB を使った結合テスト。ワーカーは起動済みだが、DB の binding には
    // lease が保存されていない（PROVISIONING のまま、または RECOVERY_BLOCKED）状態で Broker が落ちた想定。
    // 再起動後の Broker が warm すると、同じ binding・同じエンドポイント・同じトークンで READY として
    // 既存ワーカーを引き継ぐ（新しいワーカーを起動しない）ことを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"PROVISIONING", "RECOVERY_BLOCKED"})
    void brokerAdoptsARegisteredStartupWithoutASavedLease(String state) throws Exception {
        RuntimeProvisionRequest request = request(true);
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:durable-adopt-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var initial = bindings.findOrCreate(request);
        var claim = bindings.claimOperation(initial.getBindingId(), "setup", Duration.ofSeconds(10));
        var seed = claim.getProvisionSeed();
        var store = store();
        RuntimeLease lease;
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, seed, null));
            var saved = bindings.compareAndSet(claim, claim.withResourceHandle(handle, Instant.now()));
            lease = await(first.provision(request, seed));
            workers.add(store.locked(request, seed, handle, false, (resource, record) -> record.process()));
            if (state.equals("RECOVERY_BLOCKED")) {
                assertNotNull(bindings.compareAndSet(saved, saved.withState(
                        RuntimeBindingRecord.State.RECOVERY_BLOCKED, null, Instant.now())));
            }
            bindings.releaseOperation(claim.getBindingId(), "setup", claim.getOperationGeneration());
        }
        try (var restored = provisioner(store()); var service = new RuntimeBrokerService(
                ignored -> CompletableFuture.completedFuture(request.getScope()), restored, TRANSPORT,
                bindings, new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source),
                "restored", Duration.ofSeconds(10), Duration.ofSeconds(10))) {
            var ready = await(service.warm("harness"));
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(initial.getBindingId(), ready.getBindingId());
            assertEquals(lease.getEndpoint(), ready.getLease().getEndpoint());
            assertEquals(seed.getToken(), ready.getLease().getToken());
        }
    }

    // 【補足】運用者による停止証明（attestOperatorStop）のテスト。自動復旧できない binding を運用者が手で片付けるとき、
    // 「そのワーカーが本当に止まった」ことを確認してから登録を RETIRED（墓標: tombstone）にする。
    // 1. ワーカー（sleep 30）が生きている間は証明を拒否し、登録は READY のまま
    // 2. ワーカーを終了させると証明が成功し、NOT_FOUND + 停止証拠（source=operator-attested:<recoveryId>）を返す
    // 3. 同じ recoveryId で再度呼ぶと同じ証拠 ID が返る（冪等）
    // 4. 登録ファイルを削除すると、以降の登録確認は失敗する（証拠なしに片付けない）
    @Test
    void operatorStopRequiresTheExactWorkerToExitBeforeTombstoning() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS,
                "storage:a");
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            Process worker = new ProcessBuilder("sh", "-c", "sleep 30").start();
            workers.add(worker.toHandle());
            var lease = new RuntimeLease(SEED.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    // 【補足】↑ sleep プロセスを READY のワーカーとして登録するための形式上の lease。
                    SEED.getToken(), SEED.getLeaseId(), SEED.getEpoch());
            store.locked(request, SEED, handle, false, (resource, original) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.READY,
                        worker.pid(), LocalRuntimeStore.startIdentity(worker.toHandle()), lease.getEndpoint()));
                return null;
            });
            var binding = new RuntimeBindingRecord("binding", request, SEED, 1,
                    RuntimeBindingRecord.State.READY, lease, handle, 1, false,
                    null, null, 0, 0, Instant.now(), Instant.now(), Instant.now());
            String recoveryId = "11111111-1111-1111-1111-111111111111";
            provisioner.verifyOperatorRegistration(binding);
            assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            assertThrows(RuntimeBrokerException.class,
                    () -> provisioner.attestOperatorStop(binding, recoveryId));
            assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            RuntimeObservation stopped = provisioner.attestOperatorStop(binding, recoveryId);
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, stopped.getOutcome());
            assertEquals("operator-attested:" + recoveryId, stopped.getStopEvidence().source());
            assertTrue(RuntimeBrokerTestAccess.matches(stopped.getStopEvidence(), SEED, handle, lease));
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            provisioner.verifyOperatorRegistration(binding);
            assertEquals(stopped.getStopEvidence().evidenceId(),
                    provisioner.attestOperatorStop(binding, recoveryId).getStopEvidence().evidenceId());
            Files.delete(directory.resolve(handle.getValue().get("resourceId") + ".json"));
            assertThrows(RuntimeBrokerException.class,
                    () -> provisioner.verifyOperatorRegistration(binding));
        }
    }

    // 【補足】同じマシンが再起動した後（bootId だけ変化）なら、運用者の停止証明を完了できることを確認する。
    // 再起動で元のプロセスは確実に消えているので、たまたま同じ PID のプロセスが動いていても（PID 再利用）停止済みと判断できる。
    // 一方、別マシン（hostId も変化）のプロビジョナーからは登録確認・停止証明とも拒否され、登録は READY のまま。
    @Test
    void operatorStopCanCompleteAfterSameHostReboot() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", directory.toString(),
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS,
                "storage:a");
        var store = store();
        try (var original = provisioner(store)) {
            var handle = await(original.ensureResource(request, SEED, null));
            var worker = new ProcessBuilder("sh", "-c", "sleep 30").start();
            workers.add(worker.toHandle());
            var lease = new RuntimeLease(SEED.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:9"),
                    // 【補足】↑ 形式上の lease（ポート 9 には接続しない）。
                    SEED.getToken(), SEED.getLeaseId(), SEED.getEpoch());
            store.locked(request, SEED, handle, false, (resource, registration) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.READY,
                        worker.pid(), LocalRuntimeStore.startIdentity(worker.toHandle()),
                        lease.getEndpoint()));
                return null;
            });
            var binding = new RuntimeBindingRecord("binding", request, SEED, 1,
                    RuntimeBindingRecord.State.OPERATOR_RECOVERY, lease, handle, 1, true,
                    null, null, 0, 0, Instant.now(), Instant.now(), Instant.now());
            var foreign = new LocalRuntimeStore.HostIdentity("b".repeat(32),
                    "22222222-2222-2222-2222-222222222222", HOST.pidNamespace(), HOST.timeNamespace());
            try (var unrelated = provisioner(new LocalRuntimeStore(directory.toRealPath(), foreign))) {
                assertThrows(RuntimeBrokerException.class, () -> unrelated.verifyOperatorRegistration(binding));
                assertThrows(RuntimeBrokerException.class, () -> unrelated.attestOperatorStop(binding,
                        "11111111-1111-1111-1111-111111111111"));
                assertEquals(LocalRuntimeStore.State.READY, registration(store, request, handle).state());
            }
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", HOST.pidNamespace(), HOST.timeNamespace());
            // The live PID models reuse after reboot; the saved boot identity is different.
            // 稼働中の PID で再起動後の PID 再利用を表す。保存済みの起動時識別情報は異なる。
            try (var restored = provisioner(new LocalRuntimeStore(directory.toRealPath(), reboot))) {
                restored.verifyOperatorRegistration(binding);
                var stopped = restored.attestOperatorStop(binding,
                        "11111111-1111-1111-1111-111111111111");
                assertEquals(RuntimeObservation.Outcome.NOT_FOUND, stopped.getOutcome());
                assertTrue(RuntimeBrokerTestAccess.matches(stopped.getStopEvidence(), SEED, handle, lease));
                assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            }
        }
    }

    // 【補足】ワーカーが予期せず死んだ場合（Workspace へ書き込んでいた途中の記録が失われ得る）のテスト。
    // reconcile は NOT_FOUND + 喪失証拠（lossEvidence）を返すが、停止証拠（stopEvidence: 書き込みが正常に止まった証明）
    // は出さない。登録は RETIRED（墓標）として残り、同じ seed での再 provision はブロックされる。
    @Test
    void journalLossLeavesTombstoneAndNeverClaimsWritersStopped() throws Exception {
        var request = request(false);
        var store = store();
        try (var first = provisioner(store); var second = provisioner(store())) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            var worker = workers.getFirst();
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            var lost = await(second.reconcile(request, SEED, handle, lease));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, lost.getOutcome());
            assertTrue(RuntimeBrokerTestAccess.matches(lost.getLossEvidence(), SEED, handle, lease));
            assertNull(lost.getStopEvidence());
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            assertBlocked(second.provision(request, SEED));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND,
                    await(second.reconcile(request, SEED, handle, lease)).getOutcome());
        }
    }

    // 【補足】lease を公開する前（Broker が lease を保存する前）にワーカーが死んだ場合は、まだ誰も使っていないので
    // 喪失証拠なしの CONFLICT（終端状態）とし、登録を RETIRED にする。
    @Test
    void deadWorkerBeforeLeasePublicationIsTerminalWithoutLossEvidence() throws Exception {
        var request = request(true);
        var store = store();
        try (var first = provisioner(store); var restored = provisioner(store())) {
            var handle = await(first.ensureResource(request, SEED, null));
            launch(first, store, request);
            var worker = workers.getFirst();
            worker.destroyForcibly();
            worker.onExit().get(5, TimeUnit.SECONDS);
            var observation = await(restored.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observation.getOutcome());
            assertNull(observation.getLossEvidence());
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    registration(store, request, handle).state());
        }
    }

    // 【補足】PID 再利用のテスト。登録の PID をテスト実行中の JVM 自身の PID に、開始時刻識別子を偽の値に書き換える。
    // PID は一致しても開始時刻が違うので「別プロセス」と判定し、NOT_FOUND を返すが、そのプロセス（JVM）を殺さず、
    // 停止証拠も出さないことを確認する。PID だけで判定すると無関係なプロセスを kill してしまう危険がある。
    @Test
    void pidReuseDoesNotKillTheUnrelatedProcessOrProveWritersStopped() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var lease = launch(provisioner, store, request);
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.READY,
                        ProcessHandle.current().pid(), "Linux".equals(System.getProperty("os.name")) ? "ticks:0" : "instant:2000-01-01T00:00:00Z", lease.getEndpoint()));
                return null;
            });
            var lost = await(provisioner.reconcile(request, SEED, handle, lease));
            assertEquals(RuntimeObservation.Outcome.NOT_FOUND, lost.getOutcome());
            assertNull(lost.getStopEvidence());
            assertTrue(ProcessHandle.current().isAlive());
        }
    }

    // 【補足】登録ファイルが削除・破損・権限変更（他人が読める）・シンボリックリンク化された、またはロックファイルが
    // 削除された場合、その記録は信用できないので、引き継ぎ（CONFLICT）も作り直し（ensureResource / provision）も拒否する。
    // 稼働中のワーカーは殺さない。switch の -> 構文は Java 14+ の switch 式（break 不要）。
    @ParameterizedTest
    @ValueSource(strings = {"missing", "corrupt", "permission", "symlink", "lock"})
    void unsafeRecordsCannotBeAdoptedOrRecreated(String damage) throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var lease = launch(provisioner, store, request);
            Path record = directory.resolve(handle.getValue().get("resourceId") + ".json");
            switch (damage) {
                case "missing" -> Files.delete(record);
                case "corrupt" -> Files.writeString(record, "{broken");
                case "permission" -> Files.setPosixFilePermissions(record, PosixFilePermissions.fromString("rw-r--r--"));
                case "lock" -> Files.delete(directory.resolve(handle.getValue().get("resourceId") + ".lock"));
                case "symlink" -> {
                    Path target = directory.resolve("original.json");
                    Files.move(record, target);
                    Files.createSymbolicLink(record, target);
                }
                default -> throw new AssertionError();
            }
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    await(provisioner.reconcile(request, SEED, handle, lease)).getOutcome());
            assertBlocked(provisioner.ensureResource(request, SEED, handle));
            assertBlocked(provisioner.ensureResource(request, SEED, null));
            assertBlocked(provisioner.provision(request, SEED));
            assertTrue(workers.getFirst().isAlive());
        }
    }

    // 【補足】LAUNCHING（起動途中）で止まった登録は、PID が分からず安全に引き継げないので終端（provision ブロック・CONFLICT）。
    // 一方、別スレッドが記録のロックを握っている間の reconcile は、何も断定できないので UNKNOWN を返す
    // （ロック中＝誰かが作業中かもしれない）。CountDownLatch で「ロック取得済み」「解放してよい」を同期している。
    @Test
    void interruptedLaunchingIsTerminalButBusyLocksProveNothing() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.LAUNCHING));
                return null;
            });
            assertBlocked(provisioner.provision(request, SEED));
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    await(provisioner.reconcile(request, SEED, handle, null)).getOutcome());
            CountDownLatch locked = new CountDownLatch(1);
            CountDownLatch unlock = new CountDownLatch(1);
            var held = CompletableFuture.runAsync(() -> store.locked(request, SEED, handle, false, (resource, record) -> {
                locked.countDown();
                try {
                    assertTrue(unlock.await(10, TimeUnit.SECONDS));
                } catch (InterruptedException error) {
                    throw new AssertionError(error);
                }
                return null;
            }));
            try {
                assertTrue(locked.await(5, TimeUnit.SECONDS));
                assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                        await(provisioner.reconcile(request, SEED, handle, null)).getOutcome());
            } finally {
                unlock.countDown();
                held.get(5, TimeUnit.SECONDS);
            }
            assertTrue(workers.isEmpty());
        }
    }

    // 【補足】起動前（INTENT）または廃止済み（RETIRED）の登録で lease も無い場合、reconcile は喪失証拠なしの CONFLICT。
    // ワーカーを新たに起動することもない。
    @ParameterizedTest
    @ValueSource(strings = {"INTENT", "RETIRED"})
    void unstartedRegistrationWithoutLeaseIsTerminal(String state) throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.valueOf(state)));
                return null;
            });
            var observation = await(provisioner.reconcile(request, SEED, handle, null));
            assertEquals(RuntimeObservation.Outcome.CONFLICT, observation.getOutcome());
            assertNull(observation.getLossEvidence());
            assertTrue(workers.isEmpty());
        }
    }

    // 【補足】Linux 形式のホスト識別子で hostId・bootId・PID 名前空間・時刻名前空間のいずれかが変わった場合、
    // PID や開始時刻の意味が変わる（コンテナ移動など）ため、引き継ぎも再起動もせず UNKNOWN とする。元のワーカーは生きたまま。
    @ParameterizedTest
    @ValueSource(strings = {"host", "boot", "namespace", "time-namespace"})
    void hostOrBootChangeCannotAdoptOrRelaunch(String changedField) throws Exception {
        var request = request(false);
        var store = store();
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            var changed = new LocalRuntimeStore.HostIdentity(changedField.equals("host") ? "b".repeat(32) : HOST.hostId(),
                    changedField.equals("boot") ? "22222222-2222-2222-2222-222222222222" : HOST.bootId(),
                    changedField.equals("namespace") ? "pid:[2]" : HOST.pidNamespace(),
                    changedField.equals("time-namespace") ? "time:[2]" : HOST.timeNamespace());
            try (var second = provisioner(new LocalRuntimeStore(directory.toRealPath(), changed))) {
                assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                        await(second.reconcile(request, SEED, handle, lease)).getOutcome());
                assertBlocked(second.provision(request, SEED));
                assertTrue(workers.getFirst().isAlive());
            }
        }
    }

    // 【補足】同じハンドルを別の要求（managed context 版）で reconcile すると CONFLICT。
    // 版 1 の古い形式のハンドルは起動時復旧の対象外で、reconcile は UNKNOWN（判断しない）になる。
    @Test
    void refusesPlacementDriftAndOldHandles() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store)) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var lease = launch(provisioner, store, request);
            assertEquals(RuntimeObservation.Outcome.CONFLICT,
                    await(provisioner.reconcile(request(true), SEED, handle, lease)).getOutcome());
            var old = new RuntimeResourceHandle(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, 1,
                    Map.of("provider", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS));
            assertFalse(provisioner.supportsStartupRecovery(old));
            assertEquals(RuntimeObservation.Outcome.UNKNOWN,
                    await(provisioner.reconcile(request, SEED, old, lease)).getOutcome());
        }
    }

    // 【補足】状態ディレクトリが他ユーザーから読める権限（rwxr-xr-x）なら LocalRuntimeStore の作成を拒否する。
    // 不正な形式の hostId も拒否し、Linux 以外で linux() 識別子を取ろうとすると失敗する。
    @Test
    void rejectsUnsafeDirectoryAndInvalidOsIdentity() throws Exception {
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        assertThrows(IllegalStateException.class, this::store);
        assertThrows(IllegalArgumentException.class, () -> new LocalRuntimeStore.HostIdentity("unknown", HOST.bootId(), HOST.pidNamespace(), HOST.timeNamespace()));
        if (!"Linux".equals(System.getProperty("os.name"))) {
            assertThrows(IllegalStateException.class, LocalRuntimeStore.HostIdentity::linux);
        }
    }

    // 【補足】Linux のプロセス開始時刻識別子の解析テスト。/proc/<pid>/stat の形式は「PID (コマンド名) 状態 ...」で、
    // 22 番目の欄が開始時刻（起動からのクロック tick 数）。コマンド名には空白・改行・括弧が含まれ得るため、
    // 「最後の閉じ括弧」より後ろを欄として数える必要がある。欄が足りない・数値でない場合は拒否する。
    @Test
    void linuxIdentityUsesRawTicksAfterTheLastCommandParenthesis() {
        String fields = "S " + "0 ".repeat(18) + "987654321 0 0";
        assertEquals("ticks:987654321", LocalRuntimeStore.linuxStartIdentity("123 (worker ) with\nname) " + fields));
        assertEquals("ticks:987654321", LocalRuntimeStore.linuxStartIdentity("123 (different name) " + fields));
        assertThrows(IllegalArgumentException.class, () -> LocalRuntimeStore.linuxStartIdentity("123 (short) S 0"));
        assertThrows(IllegalArgumentException.class, () -> LocalRuntimeStore.linuxStartIdentity("123 (bad) "
                + fields.replace("987654321", "unknown")));
        if ("Linux".equals(System.getProperty("os.name"))) {
            assertTrue(LocalRuntimeStore.startIdentity(ProcessHandle.current()).startsWith("ticks:"));
        }
    }

    // 【補足】「プロセスが存在しない」と断定してよい条件のテスト（linuxProcessAbsent）。
    // - 開始 tick が一致 → 存在（false）。不一致 → 別プロセスなので元は不在（true）
    // - 状態が Z（ゾンビ）/ X・x（終了）→ 不在
    // - 解析できない内容、ENOENT 以外の読み取り失敗（ディレクトリを渡す）→ 不確かなので不在とは言わない（false）
    // - ファイルが存在しない（ENOENT）→ 不在
    // 不在を誤って断定すると、生きているワーカーを「止まった」と扱ってしまうため、疑わしい場合は false にする。
    @Test
    void unreadableOrMalformedProcStatCannotProveDeath() throws Exception {
        Path stat = directory.resolve("stat");
        String fields = "S " + "0 ".repeat(18) + "987654321 0 0";
        Files.writeString(stat, "123 (worker) " + fields);
        assertFalse(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"));
        assertTrue(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654320"));
        for (String state : List.of("Z", "X", "x")) {
            Files.writeString(stat, "123 (worker) " + fields.replaceFirst("S", state));
            assertTrue(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"),
                    state + " has exited even though its PID and start ticks remain");
        }
        Files.writeString(stat, "unparseable");
        assertFalse(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"));
        assertFalse(LocalRuntimeStore.linuxProcessAbsent(directory, "ticks:987654321"),
                "a non-ENOENT read failure is uncertainty, even if ProcessHandle reports absent");
        Files.delete(stat);
        assertTrue(LocalRuntimeStore.linuxProcessAbsent(stat, "ticks:987654321"));
    }

    // 【補足】偽ワーカーに --ready-version=1.9（不正な版）の ready 記録を出させる。Broker は起動失敗
    // （503 runtime_provision_failed）とし、そのワーカープロセスを終了・回収（reap）し、登録を RETIRED にする。
    @Test
    void anInvalidReadyRecordReapsTheWorkerAndRetiresTheBinding() throws Exception {
        var request = request(false);
        var store = store();
        try (var provisioner = provisioner(store, "--ready-version=1.9")) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> await(provisioner.provision(request, SEED)));
            var error = (RuntimeBrokerException) failure.getCause();
            assertEquals(503, error.getStatusCode());
            assertEquals("runtime_provision_failed", error.getCode());
            assertEquals("Managed Runtime ready record is invalid.",
                    error.getMessage());
            var record = registration(store, request, handle);
            assertEquals(LocalRuntimeStore.State.RETIRED, record.state());
            ProcessHandle worker = ProcessHandle.of(record.pid()).orElse(null);
            assertTrue(worker == null || !worker.onExit()
                    .get(10, TimeUnit.SECONDS).isAlive());
            // A retry reads the tombstone instead of adopting again.
            // 再試行は再び引き継がず、削除記録を読む。
            assertBlocked(provisioner.provision(request, SEED));
        }
    }

    // 【補足】managed context の ready 記録が版の検証（2.0000000000000001 は 2 と厳密には一致しない）で拒否された場合も、
    // 記録ストアの競合（conflict）ではなく「起動失敗」（503 runtime_provision_failed・再試行不可）として報告することを確認する。
    @Test
    void aManagedContextReadyRejectionIsAProvisionFailureNotAStoreConflict() throws Exception {
        var request = request(true);
        var store = store();
        try (var provisioner = provisioner(store, "--ready-version=2.0000000000000001D")) {
            var handle = await(provisioner.ensureResource(request, SEED, null));
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> await(provisioner.provision(request, SEED)));
            var error = (RuntimeBrokerException) failure.getCause();
            assertEquals(503, error.getStatusCode());
            assertEquals("runtime_provision_failed", error.getCode());
            assertFalse(error.isRetryable());
            assertEquals(LocalRuntimeStore.State.RETIRED,
                    registration(store, request, handle).state());
        }
    }

    // 【補足】@CsvSource で (managed, mac) の 4 通りを試す。ワーカーが死んで喪失証拠だけがある状態から、
    // 「同じマシンの再起動を信頼する」設定（コンストラクタ最後の引数 trustedRebootRecovery=true）のプロビジョナーで reconcile すると:
    // 1. 再起動で元のプロセスは確実に消えているので、停止証拠（stopEvidence）を追加できる
    // 2. 喪失証拠と停止証拠のホストドメインは一致し、登録は RETIRED、再 provision はブロック
    // 3. 再度 reconcile しても同じ証拠 ID が返る（冪等）
    // 起動コマンドは "must-not-run"（実行されたら失敗する）で、ワーカーを再起動しないことも保証している。
    // また、名前空間の形式が macOS/Linux で入れ替わった識別子は「再起動」と認めない。
    @ParameterizedTest
    @CsvSource({"false,false", "false,true", "true,false", "true,true"})
    void trustedSameHostRebootAddsStopProofWithoutRelaunch(boolean managed, boolean mac) throws Exception {
        var request = request(managed);
        var host = mac ? new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos") : HOST;
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = launch(first, store, request);
            workers.getFirst().destroyForcibly();
            workers.getFirst().onExit().get(5, TimeUnit.SECONDS);
            var loss = await(first.reconcile(request, SEED, handle, lease));
            assertNotNull(loss.getLossEvidence());
            assertNull(loss.getStopEvidence());
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", mac ? "macos" : "pid:[2]", mac ? "macos" : "time:[2]");
            var foreignPlatform = new LocalRuntimeStore.HostIdentity(HOST.hostId(), reboot.bootId(),
                    mac ? "pid:[2]" : "macos", mac ? "time:[2]" : "macos");
            assertFalse(new LocalRuntimeStore(directory.toRealPath(), foreignPlatform)
                    .rebooted(registration(store, request, handle)));
            try (var second = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                    null, new LocalRuntimeStore(directory.toRealPath(), reboot), true)) {
                var stopped = await(second.reconcile(request, SEED, handle, lease));
                assertEquals(RuntimeObservation.Outcome.NOT_FOUND, stopped.getOutcome());
                assertTrue(RuntimeBrokerTestAccess.matches(stopped.getStopEvidence(), SEED, handle, lease));
                assertEquals(loss.getLossEvidence().hostDomain(), stopped.getStopEvidence().hostDomain());
                assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
                assertBlocked(second.provision(request, SEED));
                assertEquals(stopped.getStopEvidence().evidenceId(),
                        await(second.reconcile(request, SEED, handle, lease)).getStopEvidence().evidenceId());
            }
        }
    }

    // 【補足】起動途中（INTENT / LAUNCHING / REGISTERED）で止まった登録でも、信頼できる同一マシン再起動の後なら、
    // 喪失証拠と停止証拠の両方を出して片付けられる。ただし lease は存在しなかったので、エンドポイントを捏造しない（null）。
    // 登録ファイルを削除した後は証拠を出せず CONFLICT になる。
    @ParameterizedTest
    @CsvSource({"INTENT,false", "INTENT,true", "LAUNCHING,false", "LAUNCHING,true", "REGISTERED,false", "REGISTERED,true"})
    void trustedRebootCanRecoverStartupWithoutInventingALease(String state, boolean mac) throws Exception {
        var request = request(true);
        var host = mac ? new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos") : HOST;
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            if (state.equals("REGISTERED")) {
                launch(first, store, request);
                workers.getFirst().destroyForcibly();
                workers.getFirst().onExit().get(5, TimeUnit.SECONDS);
            }
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.valueOf(state),
                        record.pid(), record.started(), null));
                return null;
            });
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", host.pidNamespace(), host.timeNamespace());
            try (var second = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                    null, new LocalRuntimeStore(directory.toRealPath(), reboot), true)) {
                var observed = await(second.reconcile(request, SEED, handle, null));
                assertTrue(RuntimeBrokerTestAccess.matches(observed.getLossEvidence(), SEED, handle, null));
                assertTrue(RuntimeBrokerTestAccess.matches(observed.getStopEvidence(), SEED, handle, null));
                assertNull(observed.getEndpoint());
                assertBlocked(second.provision(request, SEED));
                Path record = directory.resolve(handle.getValue().get("resourceId") + ".json");
                Files.delete(record);
                assertEquals(RuntimeObservation.Outcome.CONFLICT,
                        await(second.reconcile(request, SEED, handle, null)).getOutcome());
            }
        }
    }

    // 【補足】drain 済み binding の停止（stopDrained）で、登録されたそのワーカーだけを終了させ、終了を確認してから
    // 登録を RETIRED にし、受領証を返すことを確認する。2 回目の呼び出しも同じ結果（冪等）、その後の provision は失敗する。
    @Test
    void drainedStopTombstonesTheExactWorkerAndConfirmsItsExit() throws Exception {
        var request = closeRequest();
        var store = store();
        try (var provider = provisioner(store)) {
            var handle = await(provider.ensureResource(request, SEED, null));
            var lease = launch(provider, store, request);
            var worker = registration(store, request, handle).process();
            var binding = closeBinding(request, handle, lease);
            var receipt = await(provider.stopDrained(binding));
            assertTrue(receipt.matches(binding));
            assertTrue(registration(store, request, handle).processAbsent());
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            assertFalse(worker.isAlive());
            assertTrue(await(provider.stopDrained(binding)).matches(binding));
            assertThrows(Exception.class, () -> await(provider.provision(request, SEED)));
        }
    }

    // 【補足】起動途中の登録に対する drain 停止は、「信頼できる同一マシン再起動」の証明があるときだけ受け入れる。
    // - LAUNCHING はそのままでは停止できない（PID 不明のため）
    // - 別マシン（foreign）や、再起動を信頼しない設定（trustedRebootRecovery=false）のプロビジョナーは拒否
    // - 信頼できる再起動後なら停止を受け入れて RETIRED にする（冪等）。ただし元の PID には
    //   シグナルを送らない（再起動後の同じ PID は別プロセスなので）
    // - 登録ファイル削除後はブロック
    @ParameterizedTest
    @CsvSource({"INTENT,false", "INTENT,true", "LAUNCHING,false", "LAUNCHING,true", "REGISTERED,false", "REGISTERED,true"})
    void drainedStopAcceptsOnlyTrustedSameHostRebootProof(String state, boolean mac) throws Exception {
        var request = closeRequest();
        var host = mac ? new LocalRuntimeStore.HostIdentity(HOST.hostId(), HOST.bootId(), "macos", "macos") : HOST;
        var store = new LocalRuntimeStore(directory.toRealPath(), host);
        try (var first = provisioner(store)) {
            var handle = await(first.ensureResource(request, SEED, null));
            var lease = state.equals("REGISTERED") ? launch(first, store, request) : null;
            var originalWorker = registration(store, request, handle).process();
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(new LocalRuntimeStore.Registration(handle, LocalRuntimeStore.State.valueOf(state),
                        record.pid(), record.started(), record.endpoint()));
                return null;
            });
            var binding = closeBinding(request, handle, lease);
            var reboot = new LocalRuntimeStore.HostIdentity(HOST.hostId(),
                    "22222222-2222-2222-2222-222222222222", mac ? "macos" : "pid:[2]", mac ? "macos" : "time:[2]");
            var foreign = new LocalRuntimeStore.HostIdentity("b".repeat(32), reboot.bootId(),
                    reboot.pidNamespace(), reboot.timeNamespace());
            if (state.equals("LAUNCHING")) {
                assertBlocked(first.stopDrained(binding));
            }
            // 【補足】foreign は trusted=true でも別マシンなので拒否、reboot は trusted=false なので拒否される組み合わせ。
            for (var candidate : List.of(foreign, reboot)) {
                try (var refused = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                        null, new LocalRuntimeStore(directory.toRealPath(), candidate), candidate == foreign)) {
                    assertBlocked(refused.stopDrained(binding));
                }
            }
            try (var recovered = new LocalProcessRuntimeProvisioner(List.of("must-not-run"), directory, TRANSPORT,
                    null, new LocalRuntimeStore(directory.toRealPath(), reboot), true)) {
                assertTrue(await(recovered.stopDrained(binding)).matches(binding));
                assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
                assertTrue(await(recovered.stopDrained(binding)).matches(binding));
                if (originalWorker != null) {
                    assertTrue(originalWorker.isAlive(), "A PID in a different boot must not be signalled");
                }
                Files.delete(directory.resolve(handle.getValue().get("resourceId") + ".json"));
                assertBlocked(recovered.stopDrained(binding));
            }
        }
    }

    // 【補足】lease の無い drain 済み binding の停止: LAUNCHING（起動したか不明）なら停止を拒否して状態を保ち、
    // INTENT（まだ起動していない）ならワーカーを起動せずにそのまま RETIRED にして受領証を返す。
    @Test
    void drainedIntentNeverLaunchesAndAmbiguousStartupStaysBlocked() throws Exception {
        var request = closeRequest();
        var store = store();
        try (var provider = provisioner(store)) {
            var handle = await(provider.ensureResource(request, SEED, null));
            var binding = closeBinding(request, handle, null);
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.LAUNCHING));
                return null;
            });
            assertThrows(Exception.class, () -> await(provider.stopDrained(binding)));
            assertEquals(LocalRuntimeStore.State.LAUNCHING, registration(store, request, handle).state());
            store.locked(request, SEED, handle, false, (resource, record) -> {
                resource.save(record.withState(LocalRuntimeStore.State.INTENT));
                return null;
            });
            assertTrue(await(provider.stopDrained(binding)).matches(binding));
            assertNull(registration(store, request, handle).process());
            assertEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
        }
    }

    // 【補足】drain 停止は closeRequest() の形（Session 分離・Workspace 能力）のワーカー専用。
    // Workspace 分離で共有される可能性のあるワーカー（request(true)）に対しては拒否し、プロセスも登録もそのまま残す。
    @Test
    void drainedStopDoesNotStopOtherProfilesOrSharedWorkers() throws Exception {
        var request = request(true);
        var store = store();
        try (var provider = provisioner(store)) {
            var handle = await(provider.ensureResource(request, SEED, null));
            var lease = launch(provider, store, request);
            assertThrows(Exception.class, () -> await(provider.stopDrained(closeBinding(request, handle, lease))));
            assertNotEquals(LocalRuntimeStore.State.RETIRED, registration(store, request, handle).state());
            assertNotNull(registration(store, request, handle).process());
            assertFalse(registration(store, request, handle).processAbsent());
        }
    }

    // 【補足】drain 停止の対象となる要求: Session 分離（isolationKey=harness）・Workspace 用能力ダイジェスト・storageId あり。
    private RuntimeProvisionRequest closeRequest() {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1",
                directory.toAbsolutePath().toString(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"),
                "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, "storage:a");
    }

    // 【補足】drain 要求済み（drainRequested=true）の DRAINING binding を作る。lease が無ければ lease 世代は 0。
    private RuntimeBindingRecord closeBinding(RuntimeProvisionRequest request, RuntimeResourceHandle handle,
            RuntimeLease lease) {
        return new RuntimeBindingRecord("binding", request, SEED, 1, RuntimeBindingRecord.State.DRAINING,
                lease, handle, lease == null ? 0 : 1, true, null, null, 0, 0, null, Instant.now(), Instant.now());
    }

    // 【補足】Workspace 分離（isolationKey なし）の要求。managed=true なら storageId を付けて managed context にする。
    private RuntimeProvisionRequest request(boolean managed) {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1",
                directory.toAbsolutePath().toString(), "sha256:" + "a".repeat(64), "workspace"),
                null, com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, managed ? "storage:a" : null);
    }

    private LocalRuntimeStore store() throws Exception {
        return new LocalRuntimeStore(directory.toRealPath(), HOST);
    }

    // 【補足】偽ワーカー（node fake-attestation-worker.mjs）を起動コマンドにした永続モードのプロビジョナーを作る。
    // workerArgs（可変長引数）で偽ワーカーの振る舞い（--ready-version など）を変えられる。storageId は常に storage:a。
    private LocalProcessRuntimeProvisioner provisioner(LocalRuntimeStore store,
            String... workerArgs) {
        List<String> command = new ArrayList<>(List.of("node", Path.of(
                "src/test/resources/fake-attestation-worker.mjs").toAbsolutePath().toString()));
        command.addAll(List.of(workerArgs));
        return new LocalProcessRuntimeProvisioner(command, directory,
                TRANSPORT, ignored -> "storage:a", store);
    }

    // 【補足】provision でワーカーを起動し、登録から起動したプロセスを取り出して workers に記録する（後片付け用）。
    private RuntimeLease launch(LocalProcessRuntimeProvisioner provisioner, LocalRuntimeStore store,
            RuntimeProvisionRequest request) throws Exception {
        var lease = await(provisioner.provision(request, SEED));
        workers.add(registration(store, request, null).process());
        assertNotNull(workers.getLast());
        return lease;
    }

    // 【補足】ロックを取って現在の登録内容を読み出す。assertBlocked は、操作が
    // runtime_broker_recovery_blocked（自動復旧を止めて運用者の判断を待つ状態）で失敗することを確認する。
    private static LocalRuntimeStore.Registration registration(LocalRuntimeStore store,
            RuntimeProvisionRequest request, RuntimeResourceHandle handle) {
        return store.locked(request, SEED, handle, false, (resource, registration) -> registration);
    }

    private static void assertBlocked(CompletionStage<?> operation) {
        var failure = assertThrows(java.util.concurrent.ExecutionException.class, () -> await(operation));
        assertTrue(failure.getCause() instanceof RuntimeBrokerException);
        assertEquals("runtime_broker_recovery_blocked", ((RuntimeBrokerException) failure.getCause()).getCode());
    }

    // 【補足】非同期操作を最大 35 秒待つ（ワーカー起動を含むため長めの上限）。
    private static <T> T await(CompletionStage<T> operation) throws Exception {
        return operation.toCompletableFuture().get(35, TimeUnit.SECONDS);
    }
}
