package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.sun.net.httpserver.HttpServer;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: SshRuntimeProvisioner（runtime-ssh モジュール）の単体テスト。
// SshRuntimeProvisioner は信頼済み SSH ホスト上に、Session ごとに分離した Qwen Code ワーカーを配置する。
// 実際の SSH は使わず、次の 2 つの偽物で置き換えている:
// - SshConnectionManager に渡す CommandRunner（ssh コマンドの代わりに呼ばれるラムダ）:
//   リモートの `managed-runtime-bootstrap` が受け取る JSON 要求（operation=ensure/observe/stop）を解釈し、
//   フィールド state（INTENT/STARTING/READY/FAILED/BLOCKED/RETIRED）に応じた JSON 応答を返す。
//   受け取った要求は commands に記録し、「何回起動（launch）したか」等を後で検証できるようにする。
// - JDK 内蔵の HttpServer: ワーカーの attestation（本人確認）エンドポイントの代わり。
// 主な検証観点: 起動前に意図（INTENT）を永続化する、元の起動を二重に行わない、
// 停止の証明（clean proof）を厳密に照合する、制御処理の同時実行数を制限する、など。
// @DisabledOnOs(OS.WINDOWS): Unix ソケットやファイル権限に依存するため Windows では実行しない【推測】。
@DisabledOnOs(OS.WINDOWS)
class SshRuntimeProvisionerTest {
    @TempDir
    Path controlDirectory;
    // 【補足】テスト用の SSH ノード（nodeId "mac"、ホスト worker-mac、公開ポート 34561）と、
    // そのノード上のストレージ登録情報（ワークスペースの実体を device/inode 等で識別するマーカー付き）。
    private static final SshRuntimeNode NODE = new SshRuntimeNode("mac", "Mac", "worker-mac",
            "/opt/node", "/opt/qwen/cli.js", "/var/tmp/qwen-worker", List.of("/workspace"), 34561);
    private static final SshRuntimeStorage STORAGE = new SshRuntimeStorage("mac", "storage:a", "/workspace/project",
            Map.of("qwenVersion", "0.25.1", "identity", Map.of("root", "/workspace/project", "hostId", "host", "device", "1", "inode", "2",
                    "birthTime", "3"), "marker", Map.of("version", 2, "tenantId", "tenant", "storageId", "storage:a",
                    "root", "/workspace/project", "hostId", "host", "device", "1", "inode", "2", "birthTime", "3",
                    "registrationId", "registered")));
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace/project",
            WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
    // 【補足】以下は偽リモートの状態。commands=受け取った bootstrap 要求の履歴、boot=ensure 時に渡された起動情報
    // （トークン・leaseId・epoch 等）、attestation=HTTP の attest 要求本文、state=偽ワーカーの現在状態、
    // startingObservations=READY になるまでに必要な observe の回数（遅い起動の模擬）、
    // corruptProof=true なら stop の証明に誤った retirementId を入れる。
    private final List<Map<String, Object>> commands = new ArrayList<>();
    private Map<String, Object> boot;
    private Map<String, Object> attestation;
    private String state = "INTENT";
    private int startingObservations;
    private boolean corruptProof;
    private HttpServer server;
    private HttpRuntimeTransport transport;
    private SshConnectionManager connections;
    private SshRuntimeProvisioner provisioner;

    // 【補足】各テストの前に偽の HTTP サーバーと偽の SSH コマンド実行を準備する。
    // 1. 127.0.0.1 のランダムポート（0 指定）で HttpServer を起動し、attest 要求の Bearer トークンが
    //    boot のトークンと一致するか確認したうえで、正しい attestation 応答を返す。
    // 2. HttpRuntimeTransport は、どのリースでもこのテストサーバーへ接続するよう固定する。
    // 3. CommandRunner は、入力が空（接続確認・マスター接続確立などの ssh 制御コマンド）なら成功だけ返し、
    //    入力がある（bootstrap の JSON 要求）なら operation に応じて state を進め、結果 JSON を返す。
    //    stop では、boot の識別情報をすべて含む停止証明（cleanProof）を作る。
    @BeforeEach
    void setUp() throws Exception {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v3/attest", exchange -> {
            assertEquals("Bearer " + boot.get("token"), exchange.getRequestHeaders().getFirst("Authorization"));
            attestation = JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "test attestation");
            byte[] response = JsonCodec.encode(ManagedContextProtocol.attestationResponse(boot));
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        server.start();
        URI endpoint = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
        transport = new HttpRuntimeTransport(ignored -> endpoint);
        connections = new SshConnectionManager(URI.create("http://127.0.0.1:8080/publications"), controlDirectory,
                (command, input, timeout) -> {
                    if (input.length == 0) {
                        return new HostCommandRunner.Result(0, new byte[0]);
                    }
                    Map<String, Object> request = JsonCodec.parseObject(input, "test request");
                    commands.add(request);
                    String operation = (String) request.get("operation");
                    if (operation.equals("ensure")) {
                        boot = ProviderRuntimeProtocol.object(request.get("boot"));
                        if (Boolean.TRUE.equals(request.get("launch"))) {
                            state = startingObservations == 0 ? "READY" : "STARTING";
                        }
                    }
                    if (operation.equals("observe") && startingObservations > 0 && --startingObservations == 0) {
                        state = "READY";
                    }
                    Map<String, Object> result = new LinkedHashMap<>();
                    result.put("resourceId", request.get("resourceId"));
                    if (operation.equals("stop")) {
                        state = "RETIRED";
                        Map<String, Object> proof = new LinkedHashMap<>();
                        proof.put("version", 1);
                        proof.put("resourceId", request.get("resourceId"));
                        proof.put("bindingId", boot.get("runtimeInstanceId"));
                        proof.put("bindingGeneration", boot.get("epoch"));
                        for (String key : List.of("provisionRequestId", "runtimeInstanceId", "runtimeIncarnation",
                                "leaseId", "epoch")) {
                            proof.put(key, boot.get(key));
                        }
                        proof.put("retirementId", corruptProof ? "wrong" : request.get("retirementId"));
                        proof.put("retiredAt", Instant.now().toString());
                        result.put("cleanProof", proof);
                    }
                    result.put("state", state);
                    result.put("pid", state.equals("READY") ? 4321 : null);
                    result.put("ready", state.equals("READY") ? ready() : null);
                    return new HostCommandRunner.Result(0,
                            JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", result)));
                });
        provisioner = provisioner();
    }

    @AfterEach
    void tearDown() {
        provisioner.close();
        server.stop(0);
    }

    // 【補足】SSH 制御処理の同時実行数が有界であり、溢れたら再試行可能なエラーを返すことを確認する。
    // SshRuntimeProvisioner は実行スレッド 4・待ち行列 64 のスレッドプールを使う。
    // 1. CountDownLatch で 4 件の処理を「実行中のまま」止める（entered が 4 になるまで待つ）。
    // 2. さらに 64 件を投入して待ち行列を満杯にする。
    // 3. 69 件目は "ssh_runtime_busy"（503・再試行可能）で即失敗する。無制限に溜めるとメモリやスレッドを食い潰すため。
    // 最後に release で止めていた処理を解放し、投入済みの 68 件がすべて完了することも確認する。
    @Test
    void boundsConcurrentControlWorkAndReturnsRetryableOverload() throws Exception {
        var entered = new CountDownLatch(4);
        var release = new CountDownLatch(1);
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"),
                controlDirectory.resolve("bounded"), (command, input, timeout) -> {
                    if (input.length == 0) return new HostCommandRunner.Result(0, new byte[0]);
                    entered.countDown();
                    try {
                        if (!release.await(5, TimeUnit.SECONDS)) throw new AssertionError("Controls were not released");
                    } catch (InterruptedException failure) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(failure);
                    }
                    var request = JsonCodec.parseObject(input, "bounded control");
                    return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                            "ok", true, "result", Map.of("resourceId", request.get("resourceId"), "state", "INTENT"))));
                }); var limited = new SshRuntimeProvisioner(ignored -> NODE, ignored -> STORAGE, manager, transport)) {
            var request = limited.createRequest(SCOPE, "session");
            var controls = new ArrayList<CompletionStage<RuntimeResourceHandle>>();
            try {
                for (int i = 0; i < 4; i++) {
                    controls.add(limited.ensureResource(request, RuntimeProvisionSeed.create("active-" + i, 1), null));
                }
                assertTrue(entered.await(2, TimeUnit.SECONDS));
                for (int i = 0; i < 64; i++) {
                    controls.add(limited.ensureResource(request, RuntimeProvisionSeed.create("queued-" + i, 1), null));
                }
                var overflow = limited.ensureResource(request, RuntimeProvisionSeed.create("overflow", 1), null);
                var failure = assertThrows(ExecutionException.class, () -> await(overflow));
                var unavailable = (RuntimeBrokerException) failure.getCause();
                assertEquals("ssh_runtime_busy", unavailable.getCode());
                assertTrue(unavailable.isRetryable());
            } finally {
                release.countDown();
            }
            for (var control : controls) await(control);
        }
    }

    // 【補足】close() 時に、待ち行列に入っていた処理の Future を放置せず、必ず完了（ここでは例外完了）させることを確認する。
    // 1. 4 件で実行スレッドを塞ぎ、confirm() を 8 件待ち行列に積む。
    // 2. 別スレッドで close() を呼び、2 秒以内に戻ること（実行中の処理を待ってハングしないこと）を確認する。
    // 3. 待っていた 8 件はすべて ExecutionException で終わる。
    // Future が永遠に完了しないと、呼び出し側（ブローカーの要求処理）が無期限に待ち続けてしまうため。
    @Test
    void closingCompletesQueuedControlsInsteadOfAbandoningTheirFutures() throws Exception {
        var entered = new CountDownLatch(4);
        var release = new CountDownLatch(1);
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"),
                controlDirectory.resolve("closing"), (command, input, timeout) -> {
                    if (input.length == 0) return new HostCommandRunner.Result(0, new byte[0]);
                    entered.countDown();
                    try {
                        if (!release.await(5, TimeUnit.SECONDS)) throw new AssertionError("Controls were not released");
                    } catch (InterruptedException failure) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(failure);
                    }
                    var request = JsonCodec.parseObject(input, "closing control");
                    return new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                            "ok", true, "result", Map.of("resourceId", request.get("resourceId"), "state", "INTENT"))));
                }); var limited = new SshRuntimeProvisioner(ignored -> NODE, ignored -> STORAGE, manager, transport)) {
            var request = limited.createRequest(SCOPE, "session");
            var controls = new ArrayList<CompletionStage<Void>>();
            try {
                for (int i = 0; i < 4; i++) {
                    limited.ensureResource(request, RuntimeProvisionSeed.create("active-" + i, 1), null);
                }
                assertTrue(entered.await(2, TimeUnit.SECONDS));
                for (int i = 0; i < 8; i++) controls.add(limited.confirm(request, lease));
                var closing = CompletableFuture.runAsync(limited::close);
                try {
                    closing.get(2, TimeUnit.SECONDS);
                    manager.registerDirect(lease);
                } finally {
                    release.countDown();
                }
                for (var control : controls) assertThrows(ExecutionException.class, () -> await(control));
            } finally {
                release.countDown();
            }
        }
    }

    // 【補足】管理拡張（managed extensions）のキャッシュディレクトリを設定した場合に、
    // リモート起動時の boot 情報と HTTP attestation 要求の両方に同じ managedExtensions 設定が入ることを確認する。
    // 両者が食い違うと、起動したワーカーと検証時の想定が一致せず attestation が失敗する（または誤って通る）ため。
    // 併せて、エンドポイントが ready 応答の URL になること、launch が 1 回だけであることも確認する。
    @Test
    void extendedStartupReadyAndHttpAttestationShareTheOriginalConfiguration() throws Exception {
        String directory = controlDirectory.resolve("extension-cache").toString();
        provisioner.withManagedExtensionCacheDirectory(directory, null);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace/project",
                com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
        var request = provisioner.createRequest(scope, "session");
        var seed = RuntimeProvisionSeed.create("extended-binding", 1);
        await(provisioner.ensureResource(request, seed, null));
        var lease = await(provisioner.provision(request, seed));
        Map<String, Object> expected = com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile.configuration(scope.getCapabilityDigest(), directory, null);
        assertEquals(expected, boot.get("managedExtensions"));
        assertEquals(expected, attestation.get("managedExtensions"));
        assertEquals(URI.create("http://127.0.0.1:30001/"), lease.getEndpoint());
        assertEquals(1, commands.stream().filter(command -> Boolean.TRUE.equals(command.get("launch"))).count());
    }

    // 【補足】起動手順が「意図の記録 → 起動」の 2 段階であることを確認する。
    // 1. ensureResource() は launch=false でリモートにリソースの意図（INTENT）だけを記録する。
    //    ハンドル（DB に保存される）の JSON にトークンが含まれないことも確認（秘密情報を平文で残さない）。
    // 2. provision() で launch=true が送られ、ready 応答の URL がリースのエンドポイントになる。
    // 3. release() してもリモートのワーカーは使用可能のまま、confirm() は追加の SSH 要求を送らない（合計 2 回のみ）。
    // 先に意図を残すことで、ブローカーが途中で落ちても「何を起動しようとしていたか」を後から復旧できる。
    @Test
    void persistsIntentBeforeLaunchAndKeepsTheRemoteLeaseOrigin() throws Exception {
        var request = provisioner.createRequest(SCOPE, "session");
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var handle = await(provisioner.ensureResource(request, seed, null));
        assertEquals("ssh-process", handle.getKind());
        assertEquals(false, commands.getFirst().get("launch"));
        assertEquals("INTENT", state);
        assertFalse(handle.toJson().contains(seed.getToken()));
        var lease = await(provisioner.provision(request, seed));
        assertEquals(URI.create("http://127.0.0.1:30001/"), lease.getEndpoint());
        assertEquals(true, commands.getLast().get("launch"));
        await(provisioner.release(request, lease));
        assertTrue(provisioner.isUsable(lease));
        await(provisioner.confirm(request, lease));
        assertEquals(2, commands.size());
    }

    // 【補足】起動が遅い（STARTING が続く）場合に、observe で待つだけで launch を繰り返さないことを確認する。
    // 1. startingObservations=2 にすると、launch 後 2 回 observe した時点で READY になる。
    //    provision() はその間待ち続け、launch は 1 回・observe は 2 回であること。
    // 2. 新しいプロビジョナー（＝ブローカー再起動後を想定）の reconcile() でも、STARTING を観測して待つだけで
    //    新たな launch はしない。二重起動すると同じ Session のワーカーが 2 つ動いてしまうため。
    @Test
    void waitsForOnlyTheOriginalSlowStartupAndNeverRepeatsItsLaunch() throws Exception {
        var request = provisioner.createRequest(SCOPE, "session");
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var handle = await(provisioner.ensureResource(request, seed, null));
        startingObservations = 2;
        var lease = await(provisioner.provision(request, seed));
        assertTrue(provisioner.isUsable(lease));
        assertEquals(1, commands.stream().filter(command -> Boolean.TRUE.equals(command.get("launch"))).count());
        assertEquals(2, commands.stream().filter(command -> "observe".equals(command.get("operation"))).count());
        state = "STARTING";
        startingObservations = 2;
        try (var observer = provisioner()) {
            assertEquals(RuntimeObservation.Outcome.READY, await(observer.reconcile(request, seed, handle, lease)).getOutcome());
            assertEquals(1, commands.stream().filter(command -> Boolean.TRUE.equals(command.get("launch"))).count());
        }
    }

    // 【補足】既に READY のワーカーを、別のプロビジョナーインスタンスが reconcile() で観測した場合に、
    // 同じエンドポイントの READY として引き継ぎ、最後の要求が observe（launch ではない）であることを確認する。
    @Test
    void observesOriginalStartupWithoutLaunchingOrReplacingIt() throws Exception {
        var request = provisioner.createRequest(SCOPE, "session");
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var handle = await(provisioner.ensureResource(request, seed, null));
        var lease = await(provisioner.provision(request, seed));
        try (var observer = provisioner()) {
            var restored = await(observer.reconcile(request, seed, handle, lease));
            assertEquals(RuntimeObservation.Outcome.READY, restored.getOutcome());
            assertEquals(lease.getEndpoint(), restored.getEndpoint());
            assertEquals("observe", commands.getLast().get("operation"));
            assertEquals(1, commands.stream().filter(command -> Boolean.TRUE.equals(command.get("launch"))).count());
        }
    }

    // 【補足】起動失敗（FAILED）が確定したワーカーの扱いを確認する。
    // 1. reconcile() は "ssh_runtime_launch_failed"（再試行不可）で失敗し、勝手に再起動（launch）しない。
    // 2. リースが無いまま DRAINING にしたバインディングでも stopDrained() で後片付け（retire）でき、
    //    一致する受領証が返る。失敗したリソースを掃除できないと、リモートに残骸が溜まるため。
    // H2 インメモリ DB 上の JdbcRuntimeBindingRepository で本物のバインディング記録と操作権（claim）を使う。
    @Test
    void aProvenFailedLaunchCannotBeReplacedButCanBeRetiredWithoutALease() throws Exception {
        var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
        var request = provisioner.createRequest(SCOPE, "session");
        var original = bindings.findOrCreate(request);
        var claim = bindings.claimOperation(original.getBindingId(), "owner", Duration.ofMinutes(1));
        var seed = claim.getProvisionSeed();
        var handle = await(provisioner.ensureResource(request, seed, null));
        state = "FAILED";
        var error = assertThrows(ExecutionException.class,
                () -> await(provisioner.reconcile(request, seed, handle, null)));
        assertEquals("ssh_runtime_launch_failed", ((RuntimeBrokerException) error.getCause()).getCode());
        assertFalse(((RuntimeBrokerException) error.getCause()).isRetryable());
        var draining = claim.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, null, Instant.now());
        assertTrue(await(provisioner.stopDrained(draining)).matches(draining));
        assertFalse(commands.stream().anyMatch(command -> Boolean.TRUE.equals(command.get("launch"))));
    }

    // 【補足】起動途中で中断された（INTENT のまま）・強制終了された（BLOCKED）ワーカーの扱いを確認する。
    // - INTENT: まだ起動していないので STARTING として報告する（勝手に起動はしない）。
    // - BLOCKED: 状態が確定できないので "ssh_runtime_recovery_blocked" で失敗し、停止済みとはみなさない。
    // どちらでも launch は一度も送られない。証拠なしに「停止済み」と判断したり再起動したりすると、
    // 実は生きているワーカーと二重に動いてしまう恐れがあるため。
    @Test
    void interruptedOrKilledWorkerDoesNotProduceStopEvidenceOrAnotherLaunch() throws Exception {
        var request = provisioner.createRequest(SCOPE, "session");
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var handle = await(provisioner.ensureResource(request, seed, null));
        state = "INTENT";
        assertEquals(RuntimeObservation.Outcome.STARTING,
                await(provisioner.reconcile(request, seed, handle, null)).getOutcome());
        state = "BLOCKED";
        ExecutionException error = assertThrows(ExecutionException.class,
                () -> await(provisioner.reconcile(request, seed, handle, null)));
        assertEquals("ssh_runtime_recovery_blocked", ((RuntimeBrokerException) error.getCause()).getCode());
        assertFalse(commands.stream().anyMatch(command -> Boolean.TRUE.equals(command.get("launch"))));
    }

    // 【補足】drain 停止（stopDrained）で、リモートが返す停止証明（cleanProof）の全項目を元の識別情報と照合することを確認する。
    // 1. corruptProof=true（retirementId が違う）なら例外になり、ワーカーはまだ使用可能扱いのまま。
    // 2. 正しい証明なら一致する受領証が返り、ワーカーは使用不可になる。
    // 3. 失敗した 1 回目と成功した 2 回目の stop 要求は同じ retirementId を使う（同じ停止操作の再試行として冪等に扱う）。
    // 照合しないと、別のワーカーや古い世代の停止を「元のワーカーが止まった」と誤認してしまう。
    @Test
    void verifiesEveryOriginalIdentityBeforeAcceptingCleanRetirement() throws Exception {
        var bindings = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
        var request = provisioner.createRequest(SCOPE, "session");
        var original = bindings.findOrCreate(request);
        var claim = bindings.claimOperation(original.getBindingId(), "owner", Duration.ofMinutes(1));
        var seed = claim.getProvisionSeed();
        var handle = await(provisioner.ensureResource(request, seed, null));
        var lease = await(provisioner.provision(request, seed));
        var ready = claim.withAttestation(lease, handle, Instant.now(), Instant.now());
        var draining = ready.withDrainRequested(true, Instant.now())
                .withState(RuntimeBindingRecord.State.DRAINING, lease, Instant.now());
        corruptProof = true;
        assertThrows(ExecutionException.class, () -> await(provisioner.stopDrained(draining)));
        assertTrue(provisioner.isUsable(lease), "failed proof cannot mark the original worker stopped");
        corruptProof = false;
        var receipt = await(provisioner.stopDrained(draining));
        assertTrue(receipt.matches(draining));
        assertFalse(provisioner.isUsable(lease));
        assertEquals(commands.get(commands.size() - 2).get("retirementId"), commands.getLast().get("retirementId"));
    }

    // 【補足】次の不正な入力をリモートへ要求を送る前に拒否することを確認する:
    // 1. 保存済みハンドルの nodeId を書き換えたもの（別ノードへの付け替え）→ ensureResource が失敗。
    // 2. 種別 "static" のハンドル → 起動時復旧の対象外。
    // 3. isolationClass が "workspace" のスコープ → SSH は Session 分離専用なので createRequest が失敗。
    // 最後に SSH 要求は最初の ensure の 1 回だけであることを確認する。
    @Test
    void rejectsChangedRegistrationForeignKindAndWorkspaceIsolation() throws Exception {
        var request = provisioner.createRequest(SCOPE, "session");
        var seed = RuntimeProvisionSeed.create("binding", 1);
        var handle = await(provisioner.ensureResource(request, seed, null));
        var changed = new LinkedHashMap<>(handle.getValue());
        changed.put("nodeId", "other-node");
        assertThrows(ExecutionException.class, () -> await(provisioner.ensureResource(request, seed,
                new RuntimeResourceHandle(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS, 1, changed))));
        assertFalse(provisioner.supportsStartupRecovery(new RuntimeResourceHandle("static", 1, Map.of())));
        assertThrows(RuntimeBrokerException.class, () -> provisioner.createRequest(new RuntimeScope("tenant", "workspace",
                "1", "/workspace/project", WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"), null));
        assertEquals(1, commands.size());
    }

    // 【補足】テスト対象を生成するヘルパー。nodeId が NODE と一致すれば NODE を返し、ストレージは常に STORAGE。
    // 同じ connections を共有するので、2 つ目のインスタンスは「再起動後のブローカー」の模擬として使える。
    private SshRuntimeProvisioner provisioner() {
        return new SshRuntimeProvisioner(id -> id.equals(NODE.nodeId()) ? NODE : null, scope -> STORAGE,
                connections, transport);
    }

    // 【補足】一意な名前の H2 インメモリ DB（MySQL 互換モード）を作り、管理用スキーマを初期化する。
    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:ssh-provisioner-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】偽ワーカーの ready 応答。boot で渡された識別情報（runtimeInstanceId・leaseId・epoch 等）をそのまま返し、
    // 待ち受け URL は http://127.0.0.1:30001 とする。
    private Map<String, Object> ready() {
        return Map.of("type", "ready", "version", 2, "managedContext", "managed-context/1",
                "runtimeInstanceId", boot.get("runtimeInstanceId"), "runtimeIncarnation", boot.get("runtimeIncarnation"),
                "leaseId", boot.get("leaseId"), "epoch", boot.get("epoch"), "url", "http://127.0.0.1:30001");
    }

    // 【補足】非同期結果を最大 5 秒待つヘルパー。失敗時は ExecutionException（原因は getCause()）になる。
    private static <T> T await(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(5, TimeUnit.SECONDS);
    }
}
