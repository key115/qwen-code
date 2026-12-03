package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeStorage;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: SSH ランタイム方式の「相互運用（interop）受け入れ試験」。
// モックではなく、本物の部品を組み合わせて端から端まで動かす:
// - テスト内で専用の sshd（OpenSSH サーバー）を 127.0.0.1 の空きポートで起動し、使い捨ての鍵ペアで接続する。
// - リモート側では、ビルド済みの Qwen Code CLI（packages/cli/dist/index.js）の managed-runtime-bootstrap と
//   本物の HTTP ワーカー（Node.js プロセス）が動く。
// - ブローカー側は SshConnectionManager・SshRuntimeProvisioner・RuntimeBrokerService と H2 インメモリ DB。
// 検証するのは主に「ブローカーが落ちた・SSH 接続が切れた・応答が失われた」といった障害後に、
// ワーカーを二重起動せず、元のワーカーを引き継ぎ、停止の証明（drain receipt）を正しく残せるか。
// 実行には sshd・ssh-keygen・node と CLI のビルドが必要なため、システムプロパティ
// -Dqwen.ssh.interop=true を付けたときだけ有効になる（@EnabledIfSystemProperty）。
/** Opt-in loopback SSH acceptance using private keys, real bootstrap and real HTTP workers.
 * 明示的に有効にしたときだけ行う、ループバック SSH の受け入れ試験。
 * 秘密鍵、本物のブートストラップと HTTP ワーカーを使う。
 */
@DisabledOnOs(OS.WINDOWS)
@EnabledIfSystemProperty(named = "qwen.ssh.interop", matches = "true")
class SshRuntimeInteropTest {
    // 【補足】テスト全体で共有する状態。sshd=起動した SSH サーバー、crashedBroker=「クラッシュするブローカー」役の子 JVM、
    // root=一時ディレクトリの実パス、controlSocket=最後に確立したマスター接続の制御ソケット、
    // workerPids=後片付けで確実に kill するワーカーの PID、masterStarts=マスター接続（ssh -N）の確立回数。
    @TempDir
    Path temporary;
    private Process sshd;
    private Process crashedBroker;
    private Path root;
    private Path sshConfig;
    private SshRuntimeNode node;
    private Path controlDirectory;
    private HttpServer publications;
    private final AtomicReference<Path> controlSocket = new AtomicReference<>();
    private final List<Long> workerPids = new ArrayList<>();
    private final AtomicInteger masterStarts = new AtomicInteger();

    // 【補足】各テストの前に、ローカルで完結する SSH 環境を一式組み立てる。手順:
    // 1. 制御ディレクトリは /tmp 直下に短い名前で作る（Unix ソケットのパス長上限（約 100 文字）を超えないため）【推測】。
    // 2. CLI のビルド成果物と node の実行パスを確認し、ssh-keygen でホスト鍵とクライアント鍵（ed25519）を作る。
    // 3. 公開鍵認証のみ・127.0.0.1 のみ・ポート転送可の sshd 設定を書いて起動し、接続できるまで最大 100 回待つ。
    // 4. known_hosts と ssh_config を書き、ホスト別名 qwen-ssh-interop で厳格なホスト鍵検証付きの接続ができるようにする。
    // 5. ワークスペース（original.txt 入り）と、それを許可ルートに持つ SshRuntimeNode を用意する。
    // 6. ブローカー側の公開（publication）エンドポイント役の HttpServer を起動する。
    //    - /publications/probe: 逆方向転送の疎通確認用。
    //    - /internal/hosted-shell-publisher/v1: シェルツールの出力公開（prepare/finalize）役。
    //      「起動しなかった（not_started）」シェルの finalize だけを受け付け、出力の捕捉は行わない。
    @BeforeEach
    void setUp() throws Exception {
        root = temporary.toRealPath();
        controlDirectory = Files.createTempDirectory(Path.of("/tmp"), "qws-").toRealPath();
        Path repository = VerificationFixtures.repositoryRoot();
        Path entry = repository.resolve("packages/cli/dist/index.js");
        assertTrue(Files.isRegularFile(entry), "Build the CLI before running SSH interop");
        String executable = command(List.of("node", "-p", "process.execPath")).strip();
        for (String key : List.of("host", "client")) {
            command(List.of("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", root.resolve(key).toString()));
        }
        int port = port();
        String user = System.getProperty("user.name");
        Path serverConfig = root.resolve("sshd.conf");
        Files.writeString(serverConfig, String.join("\n", "Port " + port, "ListenAddress 127.0.0.1",
                "HostKey " + root.resolve("host"), "PidFile " + root.resolve("sshd.pid"),
                "AuthorizedKeysFile " + root.resolve("client.pub"), "StrictModes yes", "PubkeyAuthentication yes",
                "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no", "PrintMotd no",
                "AllowUsers " + user, "LogLevel ERROR", "AllowTcpForwarding yes", "GatewayPorts no") + "\n");
        sshd = new ProcessBuilder("/usr/sbin/sshd", "-D", "-e", "-f", serverConfig.toString())
                .redirectOutput(ProcessBuilder.Redirect.DISCARD).redirectError(root.resolve("sshd.log").toFile()).start();
        for (int attempt = 0; attempt < 100; attempt++) {
            if (!sshd.isAlive()) {
                throw new AssertionError(Files.readString(root.resolve("sshd.log")));
            }
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress("127.0.0.1", port), 50);
                break;
            } catch (IOException ignored) {
                Thread.sleep(25);
            }
        }
        Files.writeString(root.resolve("known_hosts"), "qwen-ssh-interop " + Files.readString(root.resolve("host.pub")));
        sshConfig = root.resolve("ssh.conf");
        Files.writeString(sshConfig, String.join("\n", "Host qwen-ssh-interop", " HostName 127.0.0.1", " Port " + port,
                " User " + user, " IdentityFile " + root.resolve("client"), " IdentitiesOnly yes",
                " HostKeyAlias qwen-ssh-interop", " UserKnownHostsFile " + root.resolve("known_hosts"),
                " GlobalKnownHostsFile /dev/null", " StrictHostKeyChecking yes", " BatchMode yes") + "\n");
        Files.createDirectory(root.resolve("workspace"));
        Files.writeString(root.resolve("workspace/original.txt"), "real SSH workspace\n");
        node = new SshRuntimeNode("node", "Loopback SSH", "qwen-ssh-interop", executable, entry.toString(),
                root.resolve("state").toString(), List.of(root.resolve("workspace").toString()), port());
        publications = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        publications.createContext("/publications/probe", exchange -> {
            byte[] response = "reverse-publication-ok".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        publications.createContext("/internal/hosted-shell-publisher/v1", exchange -> {
            var body = JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "publisher prepare");
            assertEquals("Bearer " + "A".repeat(43), exchange.getRequestHeaders().getFirst("Authorization"));
            Map<String, Object> reply;
            if ("prepare".equals(body.get("operation"))) {
                var request = ProviderRuntimeProtocol.object(body.get("request"));
                var capture = ProviderRuntimeProtocol.object(request.get("capture"));
                var reference = ProviderRuntimeProtocol.object(request.get("reference"));
                reply = Map.of("tenantId", capture.get("tenantId"), "sessionId", capture.get("sessionId"),
                        "turnId", capture.get("turnId"), "executionCallId", capture.get("executionCallId"),
                        "callId", reference.get("callId"), "invocationDigest", reference.get("argsDigest"),
                        "bindingGeneration", capture.get("bindingGeneration"), "captureId", "no-start-capture", "revision", 1);
            } else {
                assertEquals("finalize", body.get("operation"), "A no-start Shell must not write or accept captured output");
                assertEquals(false, body.get("started"));
                assertEquals(null, body.get("process"));
                assertEquals("not_started", body.get("executionStatus"));
                reply = new LinkedHashMap<>(Map.of("executionStatus", body.get("executionStatus"), "responseParts", body.get("responseParts")));
                reply.put("capture", null);
                if (body.get("error") != null) {
                    reply.put("error", body.get("error"));
                }
            }
            byte[] response = JsonCodec.encode(reply);
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, response.length);
            exchange.getResponseBody().write(response);
            exchange.close();
        });
        publications.start();
    }

    // 【補足】後片付け。実プロセスを使うので、テストが失敗してもプロセスやソケットを残さないことが重要。
    // 1. クラッシュ役の子 JVM と公開用 HTTP サーバーを止める。
    // 2. リモート状態ディレクトリの pid.json からワーカー PID を集め、引数に root を含む（＝このテストのもの）プロセスだけ強制終了する。
    // 3. 残っているマスター接続に `ssh -O exit` を送り、sshd を止め、制御ディレクトリを削除する。
    @AfterEach
    void tearDown() throws Exception {
        if (crashedBroker != null && crashedBroker.isAlive()) {
            crashedBroker.destroyForcibly();
            crashedBroker.waitFor(5, TimeUnit.SECONDS);
        }
        if (publications != null) {
            publications.stop(0);
        }
        Path resources = root == null ? null : root.resolve("state/resources");
        if (resources != null && Files.isDirectory(resources)) {
            try (var directories = Files.list(resources)) {
                for (Path directory : directories.toList()) {
                    Path pidFile = directory.resolve("pid.json");
                    if (Files.isRegularFile(pidFile)) {
                        Object pid = JsonCodec.parseObject(Files.readAllBytes(pidFile), "worker pid").get("pid");
                        if (pid instanceof Number number && !workerPids.contains(number.longValue())) {
                            workerPids.add(number.longValue());
                        }
                    }
                }
            }
        }
        for (long pid : workerPids) {
            var process = ProcessHandle.of(pid);
            if (process.isPresent() && process.get().isAlive() && process.get().info().arguments()
                    .map(arguments -> java.util.Arrays.stream(arguments).anyMatch(value -> value.startsWith(root.toString())))
                    .orElse(false)) {
                process.get().destroyForcibly();
                process.get().onExit().get(5, TimeUnit.SECONDS);
            }
        }
        if (controlDirectory != null && sshConfig != null && node != null) {
            try (var paths = Files.list(controlDirectory)) {
                for (Path socket : paths.filter(SshRuntimeInteropTest::controlSocket).toList()) {
                    HostCommandRunner.run(List.of("ssh", "-F", sshConfig.toString(), "-S", socket.toString(),
                            "-O", "exit", node.sshHost()), new byte[0], Duration.ofSeconds(5));
                }
            }
        }
        if (sshd != null && sshd.isAlive()) {
            sshd.destroy();
            if (!sshd.waitFor(5, TimeUnit.SECONDS)) {
                sshd.destroyForcibly();
            }
        }
        if (controlDirectory != null) {
            try (var paths = Files.walk(controlDirectory)) {
                for (Path path : paths.sorted(Comparator.reverseOrder()).toList()) {
                    Files.deleteIfExists(path);
                }
            }
        }
    }

    // 【補足】古いブローカーの JVM がシャットダウンフックも走らずに即死（Runtime.halt）した後、
    // 新しいブローカーが生き残ったマスター接続とワーカーを引き継げることを確認する。手順:
    // 1. このプロセスでリソースの意図（ensure, launch=false）を作って DB に保存し、起動用の要求（launch=true）を組み立てる。
    // 2. 制御ソケットが消えるのを待ってから、別 JVM の CrashLauncher に要求を渡す。
    //    CrashLauncher はマスター接続を張ってワーカーを起動・attest し、PID を出力して halt する。
    // 3. 新しい connections で RuntimeBrokerService.acquire すると、マスター接続を新たに張らず（masterStarts=0）、
    //    元の PID のワーカーを使い続け、ファイル読み取りツールが成功する。逆方向転送の疎通も確認する。
    //    新しく張ると、古いマスターが掴んでいる逆方向転送ポートと衝突してしまう。
    // 4. drain で止めると、一致する停止の受領証が DB に残り、ワーカープロセスが終了している。
    @Test
    void aNewBrokerAdoptsTheLiveMasterAfterTheOldJvmHaltsWithoutShutdownHooks() throws Exception {
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        SshRuntimeStorage storage;
        RuntimeProvisionRequest request;
        RuntimeBindingRecord saved;
        Map<String, Object> launch;
        try (var connections = connections()) {
            storage = registerStorage(connections);
            var scope = new RuntimeScope("tenant", "workspace", "1", storage.mountRoot(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections,
                    new HttpRuntimeTransport(connections::resolveEndpoint))) {
                request = provisioner.createRequest(scope, "harness");
                var binding = bindings.findOrCreate(request);
                var claim = bindings.claimOperation(binding.getBindingId(), "setup", Duration.ofSeconds(30));
                var seed = claim.getProvisionSeed();
                var handle = await(provisioner.ensureResource(request, seed, null));
                saved = bindings.compareAndSet(claim, claim.withResourceHandle(handle, java.time.Instant.now()));
                bindings.releaseOperation(saved.getBindingId(), "setup", saved.getOperationGeneration());
                launch = request("ensure", Map.of("resourceId", handle.getValue().get("resourceId"),
                        "bindingId", saved.getBindingId(), "bindingGeneration", saved.getGeneration(),
                        "boot", ManagedContextProtocol.boot(request, seed).toWire(), "identity", storage.registration().get("identity"),
                        "marker", storage.registration().get("marker"), "expectedQwenVersion", storage.registration().get("qwenVersion"),
                        "workerEntry", node.qwenEntry(), "launch", true));
            }
        }
        for (int attempt = 0; attempt < 100; attempt++) {
            try (var files = Files.list(controlDirectory)) {
                if (files.noneMatch(SshRuntimeInteropTest::controlSocket)) {
                    break;
                }
            }
            Thread.sleep(25);
        }
        Map<String, Object> fixture = Map.of("node", Map.of("nodeId", node.nodeId(), "displayName", node.displayName(),
                        "sshHost", node.sshHost(), "nodeExecutable", node.nodeExecutable(), "qwenEntry", node.qwenEntry(),
                        "stateDirectory", node.stateDirectory(), "allowedRoots", node.allowedRoots(), "publicationPort", node.publicationPort()),
                "publicationEndpoint", publicationEndpoint().toString(), "controlDirectory", controlDirectory.toString(),
                "sshConfig", sshConfig.toString(), "request", launch);
        Process child = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("java.class.path"), CrashLauncher.class.getName())
                .redirectError(root.resolve("crashed-broker.log").toFile()).start();
        crashedBroker = child;
        try (var input = child.getOutputStream()) {
            input.write(JsonCodec.encode(fixture));
        }
        assertTrue(child.waitFor(30, TimeUnit.SECONDS), "Crash fixture did not halt");
        assertEquals(0, child.exitValue(), Files.readString(root.resolve("crashed-broker.log")));
        var launched = JsonCodec.parseObject(child.getInputStream().readAllBytes(), "crashed broker result");
        long pid = ((Number) launched.get("pid")).longValue();
        workerPids.add(pid);
        assertTrue(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
        masterStarts.set(0);
        try (var connections = connections()) {
            var http = new HttpRuntimeTransport(connections::resolveEndpoint);
            var transport = new WorkspaceTransport(http, bindings, sessions, executions);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections, http);
                    var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(request.getScope()),
                            provisioner, transport, bindings, sessions, executions, "restored-broker",
                            Duration.ofSeconds(30), Duration.ofSeconds(30))) {
                await(service.acquire("harness", "runtime-restored", "continuation"));
                var restored = bindings.findById(saved.getBindingId());
                assertEquals(saved.getResourceHandle(), restored.getResourceHandle());
                assertEquals(0, masterStarts.get(), "Restart must adopt the old master instead of conflicting on its reverse port");
                var observed = connections.bootstrap(node, request("observe", Map.of("resourceId", launch.get("resourceId"))));
                assertEquals(pid, ((Number) observed.get("pid")).longValue());
                assertEquals("success", runFile(service, "runtime-restored", "after-crash").getExecutionStatus());
                String fetch = "const response=await fetch('" + connections.publicationEndpoint(node)
                        + "/probe');process.stdout.write(await response.text());";
                assertEquals("reverse-publication-ok", command(List.of("ssh", "-F", sshConfig.toString(), node.sshHost(),
                        quote(node.nodeExecutable()) + " --input-type=module -e " + quote(fetch))));
                service.requestHarnessDrain("tenant", "harness");
                await(service.drainHarnessSession("tenant", "harness"));
                assertTrue(bindings.findById(saved.getBindingId()).getDrainReceipt().matches(restored));
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
            }
        }
    }

    // 【補足】起動済みワーカーを外部から強制終了（kill）した場合に、
    // reconcile・provision・stopDrained のいずれも失敗し、ワーカーが再起動されないこと（PID が変わらず死んだまま）を確認する。
    // 異常終了したワーカーについて「正常に停止した」という証明を作れてはいけない（作業途中の結果が失われた可能性があるため）。
    @Test
    void aKilledOriginalWorkerIsNeverRelaunchedAndCannotProduceACleanReceipt() throws Exception {
        try (var connections = connections()) {
            var storage = registerStorage(connections);
            var scope = new RuntimeScope("tenant", "workspace", "1", storage.mountRoot(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            var http = new HttpRuntimeTransport(connections::resolveEndpoint);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections, http)) {
                var request = provisioner.createRequest(scope, "harness");
                var repository = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
                var binding = repository.findOrCreate(request);
                var claim = repository.claimOperation(binding.getBindingId(), "owner", Duration.ofSeconds(30));
                var seed = claim.getProvisionSeed();
                var handle = await(provisioner.ensureResource(request, seed, null));
                var lease = await(provisioner.provision(request, seed));
                String resourceId = (String) handle.getValue().get("resourceId");
                var observed = connections.bootstrap(node, request("observe", Map.of("resourceId", resourceId)));
                long pid = ((Number) observed.get("pid")).longValue();
                workerPids.add(pid);
                var process = ProcessHandle.of(pid).orElseThrow();
                process.destroyForcibly();
                process.onExit().get(5, TimeUnit.SECONDS);
                var ready = claim.withAttestation(lease, handle, java.time.Instant.now(), java.time.Instant.now());
                var draining = ready.withDrainRequested(true, java.time.Instant.now())
                        .withState(RuntimeBindingRecord.State.DRAINING, lease, java.time.Instant.now());
                assertThrows(ExecutionException.class, () -> await(provisioner.reconcile(request, seed, handle, lease)));
                assertThrows(ExecutionException.class, () -> await(provisioner.provision(request, seed)));
                assertThrows(ExecutionException.class, () -> await(provisioner.stopDrained(draining)));
                assertEquals(pid, ((Number) connections.bootstrap(node, request("observe", Map.of("resourceId", resourceId))).get("pid")).longValue());
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
            }
        }
    }

    // 【補足】意図（INTENT）だけ記録して一度も起動していないリソースは、ワーカーを作らずに封印・退役（RETIRED）でき、
    // 退役後は provision で起動できないことを確認する。不要になった予約を安全に片付けるための経路。
    @Test
    void aNeverLaunchedIntentCanBeSealedAndRetiredWithoutCreatingAWorker() throws Exception {
        try (var connections = connections()) {
            var storage = registerStorage(connections);
            var scope = new RuntimeScope("tenant", "workspace", "1", storage.mountRoot(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            var http = new HttpRuntimeTransport(connections::resolveEndpoint);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections, http)) {
                var request = provisioner.createRequest(scope, "harness");
                var repository = new JdbcRuntimeBindingRepository(source(), new AesGcmSecretProtector("test", new byte[32]));
                var binding = repository.findOrCreate(request);
                var claim = repository.claimOperation(binding.getBindingId(), "owner", Duration.ofSeconds(30));
                var handle = await(provisioner.ensureResource(request, claim.getProvisionSeed(), null));
                var draining = claim.withResourceHandle(handle, java.time.Instant.now()).withDrainRequested(true, java.time.Instant.now());
                var receipt = await(provisioner.stopDrained(draining));
                assertTrue(receipt.matches(draining));
                assertThrows(ExecutionException.class, () -> await(provisioner.provision(request, claim.getProvisionSeed())));
                var observed = connections.bootstrap(node, request("observe", Map.of("resourceId", handle.getValue().get("resourceId"))));
                assertEquals("RETIRED", observed.get("state"));
                assertEquals(null, observed.get("pid"));
            }
        }
    }

    // 【補足】次の 2 つのテストは noStartShellAcknowledgement() を、通常（V3 publisher）と遅延ディスパッチ（deferred_v3）の
    // 2 つの経路で実行する。
    @Test
    void noStartShellAcknowledgementRetiresTheOriginalWorkerAfterADroppedReply() throws Exception {
        noStartShellAcknowledgement(false);
    }

    @Test
    void deferredNoStartShellAcknowledgementRetiresTheOriginalWorkerAfterADroppedReply() throws Exception {
        noStartShellAcknowledgement(true);
    }

    // 【補足】「起動されなかったシェル実行（not_started）」の ACK（受領確認）が失われた場合の後始末を確認する。手順:
    // 1. 許可ルート外のディレクトリを指定したシェルコマンドを実行要求する → ワーカーは実行せず not_started で確定する。
    //    deferred=true なら共有フィクスチャ（managed-tool-publication-v1.fixtures.json）から公開情報を組み立てて install し、
    //    false なら V3 の hosted-shell publisher を install する。
    // 2. 結果を DB に確定（settled）させた後、WorkspaceTransport が最初の ACK を失敗させる（応答喪失の模擬）。
    //    そのため drain は失敗し、ワーカーは生きたまま（未 ACK の結果がある間は止めない）。
    // 3. ブローカーを作り直して drain すると、ACK だけを 1 回再送し（ツールの再実行は 0 回）、ワーカーを止めて受領証を残す。
    // ACK の再送でツールを再ディスパッチすると、副作用のある処理が二重実行される恐れがあるため、その回数も確認している。
    private void noStartShellAcknowledgement(boolean deferred) throws Exception {
        try (var connections = connections()) {
            var storage = registerStorage(connections);
            var scope = new RuntimeScope("tenant", "workspace", "1", storage.mountRoot(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            var http = new HttpRuntimeTransport(connections::resolveEndpoint);
            var source = source();
            var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            var sessions = new JdbcRuntimeSessionRepository(source);
            var executions = new JdbcToolExecutionRepository(source);
            var transport = new WorkspaceTransport(http, bindings, sessions, executions);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections, http);
                    var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner,
                            transport, bindings, sessions, executions, "broker", Duration.ofSeconds(30), Duration.ofSeconds(30))) {
                var session = await(service.acquire("harness", "runtime", "bootstrap"));
                var binding = bindings.findById(session.getBindingId());
                Map<String, Object> input = new LinkedHashMap<>();
                input.put("command", "printf should-not-run");
                input.put("directory", root.resolve("outside").toString());
                String digest = DigestUtils.sha256Hex(JsonCodec.encode(input));
                Map<String, Object> wire = Map.of("sessionId", "runtime", "promptId", "prompt-no-start",
                        "callId", "call-no-start", "argsDigest", deferred ? "sha256:" + digest : digest);
                Map<String, Object> reference = new LinkedHashMap<>(wire);
                if (deferred) {
                    reference.put("dispatchMode", "deferred_v3");
                    reference.put("publicationId", "publication-1");
                    reference.put("payloadDigest", "payload-digest");
                } else {
                    reference.put("runtimeProtocol", 3);
                    reference.put("inputDigest", digest);
                    reference.put("argsDigest", "payload-digest");
                }
                var prepared = executions.findOrCreate(ToolExecutionRecord.prepared("shell-no-start", "shell-no-start-key",
                        binding.getBindingId(), binding.getGeneration(), "harness", "runtime", "prompt-no-start", "call-no-start",
                        "payload-digest", reference));
                var claim = executions.claimDispatch(prepared.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
                if (deferred) {
                    var fixtures = JsonCodec.parseObject(Files.readAllBytes(VerificationFixtures.moduleRoot()
                            .resolve("../core/src/managed-runtime/contracts/managed-tool-publication-v1.fixtures.json").normalize()), "publication fixture");
                    Map<String, Object> publication = ((List<?>) fixtures.get("cases")).stream()
                            .map(ProviderRuntimeProtocol::object).filter(item -> "distinct-model-runtime-ids".equals(item.get("id")))
                            .map(item -> new LinkedHashMap<>(ProviderRuntimeProtocol.object(item.get("value")))).findFirst().orElseThrow();
                    publication.putAll(Map.of("sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                            "turnId", "prompt-no-start", "executionCallId", prepared.getExecutionCallId(),
                            "runtimeBindingId", binding.getBindingId(), "reference", wire, "bindingGeneration", Long.toString(binding.getGeneration())));
                    await(http.installPublication(binding.getLease(), session.getSession(), new RuntimePublicationGrant("publication-1",
                            "A".repeat(43), "http://127.0.0.1:" + node.publicationPort() + "/", publication)));
                } else {
                    await(http.installPublisherV3(binding.getLease(), session.getSession(), Map.of("url", "http://127.0.0.1:"
                            + node.publicationPort() + "/internal/hosted-shell-publisher/v1", "token", "A".repeat(43)), null));
                }
                Map<String, Object> capture = Map.of("tenantId", "tenant", "sessionId", "harness", "turnId", "prompt-no-start",
                        "executionCallId", prepared.getExecutionCallId(), "bindingGeneration", Long.toString(binding.getGeneration()),
                        "capturePolicy", "complete_required");
                Map<String, Object> answer = await(http.executeV3(binding.getLease(), session.getSession(), wire,
                        Map.of("toolName", "run_shell_command", "input", input), capture));
                for (int attempt = 0; !"settled".equals(answer.get("state")) && attempt < 100; attempt++) {
                    Thread.sleep(50);
                    answer = await(http.statusV3(binding.getLease(), session.getSession(), wire, 0));
                }
                assertEquals("settled", answer.get("state"));
                Map<String, Object> result = ProviderRuntimeProtocol.object(answer.get("result"));
                assertEquals("not_started", result.get("executionStatus"));
                assertTrue(result.containsKey("capture"));
                assertEquals(null, result.get("capture"));
                var settled = executions.compareAndSet(claim, claim.withResult(result, 1, java.time.Instant.now()),
                        "dispatcher", claim.getDispatchGeneration());
                assertTrue(settled.isSettled());
                String resourceId = (String) binding.getResourceHandle().getValue().get("resourceId");
                long pid = ((Number) connections.bootstrap(node, request("observe", Map.of("resourceId", resourceId))).get("pid")).longValue();
                workerPids.add(pid);
                await(service.release("harness", "runtime"));
                service.requestHarnessDrain("tenant", "harness");
                assertThrows(ExecutionException.class, () -> await(service.drainHarnessSession("tenant", "harness")));
                assertTrue(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
                assertEquals(0, sessions.countActiveByBinding(binding.getBindingId(), binding.getGeneration()));
                service.close();
                try (var restoredConnections = connections()) {
                    var restoredHttp = new HttpRuntimeTransport(restoredConnections::resolveEndpoint);
                    var restoredTransport = new WorkspaceTransport(restoredHttp, bindings, sessions, executions);
                    restoredTransport.loseFirstAcknowledgement = false;
                    try (var restoredProvisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, restoredConnections, restoredHttp);
                            var restoredService = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), restoredProvisioner,
                                    restoredTransport, bindings, sessions, executions, "restored", Duration.ofSeconds(30), Duration.ofSeconds(30))) {
                        await(restoredService.drainHarnessSession("tenant", "harness"));
                        assertEquals(1, restoredTransport.acknowledgements.get());
                        assertEquals(0, restoredTransport.executions.get());
                    }
                }
                assertTrue(bindings.findById(binding.getBindingId()).getDrainReceipt().matches(binding));
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
                assertEquals(1, transport.acknowledgements.get());
                assertEquals(0, transport.executions.get(), "No-start ACK retry must not dispatch again");
            }
        }
    }

    // 【補足】ワーカーは正常停止して停止証明（clean proof）も得たが、DB への受領証の書き込み前にブローカーが落ちた場合を確認する。
    // 1. ファイル読み取りを実行・ACK し、drain の操作権を取って stopDrained で停止させる（受領証は DB に書かない＝消失の模擬）。
    // 2. 新しいブローカーで drain すると、リモートに残る元の停止証明から受領証を復元し、状態を RELEASED にする。
    // 3. このとき停止済みワーカーへの HTTP（ACK・実行）は一切行わない（既に終了しているので行えない）。
    @Test
    void rebuildsTheMissingSqlStopReceiptFromTheOriginalCleanProofWithoutHttpAcknowledgement() throws Exception {
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        SshRuntimeStorage storage;
        RuntimeScope scope;
        RuntimeBindingRecord binding;
        RuntimeDrainReceipt originalProof;
        long pid;
        try (var connections = connections()) {
            storage = registerStorage(connections);
            scope = new RuntimeScope("tenant", "workspace", "1", storage.mountRoot(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            var http = new HttpRuntimeTransport(connections::resolveEndpoint);
            var transport = new WorkspaceTransport(http, bindings, sessions, executions);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections, http);
                    var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner,
                            transport, bindings, sessions, executions, "broker", Duration.ofSeconds(30), Duration.ofSeconds(30))) {
                var session = await(service.acquire("harness", "runtime", "bootstrap"));
                binding = bindings.findById(session.getBindingId());
                String resourceId = (String) binding.getResourceHandle().getValue().get("resourceId");
                pid = ((Number) connections.bootstrap(node, request("observe", Map.of("resourceId", resourceId))).get("pid")).longValue();
                workerPids.add(pid);
                var execution = runFile(service, "runtime", "read-before-retirement");
                await(http.acknowledgeV2(binding.getLease(), session.getSession(), execution.getReference()));
                await(service.release("harness", "runtime"));
                service.requestHarnessDrain("tenant", "harness");
                var retiring = bindings.claimOperation(binding.getBindingId(), "lost-receipt", Duration.ofSeconds(30));
                binding = bindings.compareAndSet(retiring, retiring.withDrainRequested(true, java.time.Instant.now())
                        .withState(RuntimeBindingRecord.State.DRAINING, retiring.getLease(), java.time.Instant.now()));
                originalProof = await(provisioner.stopDrained(binding));
                assertTrue(originalProof.matches(binding));
                assertEquals(null, bindings.findById(binding.getBindingId()).getDrainReceipt(), "Simulate Broker loss before SQL receipt commit");
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
                bindings.releaseOperation(binding.getBindingId(), "lost-receipt", binding.getOperationGeneration());
            }
        }
        try (var restoredConnections = connections()) {
            var http = new HttpRuntimeTransport(restoredConnections::resolveEndpoint);
            var transport = new WorkspaceTransport(http, bindings, sessions, executions);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, restoredConnections, http);
                    var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner,
                            transport, bindings, sessions, executions, "restored", Duration.ofSeconds(30), Duration.ofSeconds(30))) {
                await(service.drainHarnessSession("tenant", "harness"));
                var retired = bindings.findById(binding.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
                assertEquals(originalProof, retired.getDrainReceipt());
                assertEquals(0, transport.acknowledgements.get(), "A verified clean proof cannot require HTTP on the exited worker");
                assertEquals(0, transport.executions.get());
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
            }
        }
    }

    // 【補足】通常運用に近いシナリオを確認する:
    // 1. 逆方向転送でリモートからブローカーの公開エンドポイントに届くこと。
    // 2. 1 ターン目でワーカーを起動してファイルを読み、Session を解放する。
    // 3. マスター接続の ssh プロセスを SIGKILL し、制御ソケットが「古いファイルとして残った」状態を作る。
    // 4. 2 ターン目の acquire では SSH を張り直すが、同じワーカー（同じ PID・同じエンドポイント）を再利用する。
    // 5. drain 後は RELEASED と一致する受領証が残り、ワーカーは終了している。
    // 6. ツール実行は 2 回だけ（ACK の再送で再実行しない）、ACK は最初の喪失分の再送を含め 3 回以上。
    @Test
    void reusesOneWorkerAcrossTurnsReconnectsSshAndRetriesOnlyDurableAcknowledgements() throws Exception {
        try (var connections = connections()) {
            var storage = registerStorage(connections);
            String fetch = "const response = await fetch('" + connections.publicationEndpoint(node)
                    + "/probe'); process.stdout.write(await response.text());";
            assertEquals("reverse-publication-ok", command(List.of("ssh", "-F", sshConfig.toString(), node.sshHost(),
                    quote(node.nodeExecutable()) + " --input-type=module -e " + quote(fetch))));
            var scope = new RuntimeScope("tenant", "workspace", "1", storage.mountRoot(), WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            var http = new HttpRuntimeTransport(connections::resolveEndpoint);
            var source = source();
            var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            var sessions = new JdbcRuntimeSessionRepository(source);
            var executions = new JdbcToolExecutionRepository(source);
            var transport = new WorkspaceTransport(http, bindings, sessions, executions);
            try (var provisioner = new SshRuntimeProvisioner(id -> node, ignored -> storage, connections, http);
                    var service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provisioner,
                            transport, bindings, sessions, executions, "broker", Duration.ofSeconds(30), Duration.ofSeconds(30))) {
                await(service.acquire("harness", "runtime-one", "bootstrap"));
                var binding = service.findLatestBindingByHarnessSessionAnyState("tenant", "harness");
                String resourceId = (String) binding.getResourceHandle().getValue().get("resourceId");
                Map<String, Object> original = connections.bootstrap(node, request("observe", Map.of("resourceId", resourceId)));
                long pid = ((Number) original.get("pid")).longValue();
                workerPids.add(pid);
                assertEquals("success", runFile(service, "runtime-one", "read-one").getExecutionStatus());
                await(service.release("harness", "runtime-one"));
                String masterStatus = command(List.of("ssh", "-F", sshConfig.toString(), "-S", controlSocket.get().toString(),
                        "-O", "check", node.sshHost()));
                var masterPid = java.util.regex.Pattern.compile("pid=([1-9][0-9]*)").matcher(masterStatus);
                assertTrue(masterPid.find(), masterStatus);
                var master = ProcessHandle.of(Long.parseLong(masterPid.group(1))).orElseThrow();
                master.destroyForcibly();
                master.onExit().get(5, TimeUnit.SECONDS);
                assertTrue(Files.exists(controlSocket.get()), "SIGKILL should leave the owned Unix socket stale");
                await(service.acquire("harness", "runtime-two", "continuation"));
                assertEquals(binding.getLease().getEndpoint(), service.findLatestBindingByHarnessSessionAnyState("tenant", "harness").getLease().getEndpoint());
                assertEquals(pid, ((Number) connections.bootstrap(node, request("observe", Map.of("resourceId", resourceId))).get("pid")).longValue());
                assertEquals("success", runFile(service, "runtime-two", "read-two").getExecutionStatus());
                service.requestHarnessDrain("tenant", "harness");
                await(service.drainHarnessSession("tenant", "harness"));
                var retired = bindings.findById(binding.getBindingId());
                assertEquals(RuntimeBindingRecord.State.RELEASED, retired.getState());
                assertNotNull(retired.getDrainReceipt());
                assertTrue(retired.getDrainReceipt().matches(retired));
                assertFalse(ProcessHandle.of(pid).map(ProcessHandle::isAlive).orElse(false));
                assertEquals(2, transport.executions.get(), "ACK retry must never dispatch the file tool again");
                assertTrue(transport.acknowledgements.get() >= 3, "close resends ACKs from durable settled inventory");
            }
        }
    }

    // 【補足】リモートのワークスペースをストレージとして登録するヘルパー。
    // probe でディレクトリの実体識別情報（identity: ホスト ID・device・inode 等）を取得し、
    // テナントや storageId を加えたマーカーを register-storage でリモートに書き込む。
    // 戻り値の SshRuntimeStorage は、以降のワーカー起動時に「同じディレクトリか」を検証するために使われる。
    private SshRuntimeStorage registerStorage(SshConnectionManager connections) {
        Map<String, Object> probe = connections.bootstrap(node, request("probe", Map.of("root", root.resolve("workspace").toString(),
                "allowedRoots", node.allowedRoots())));
        Map<String, Object> identity = ProviderRuntimeProtocol.object(probe.get("identity"));
        var marker = new LinkedHashMap<>(identity);
        marker.putAll(Map.of("version", 2, "tenantId", "tenant", "storageId", "storage:ssh", "registrationId", UUID.randomUUID().toString()));
        connections.bootstrap(node, request("register-storage", Map.of("identity", identity, "marker", marker)));
        return new SshRuntimeStorage(node.nodeId(), "storage:ssh", (String) identity.get("root"),
                Map.of("identity", identity, "marker", marker, "qwenVersion", probe.get("qwenVersion")));
    }

    // 【補足】本物の ssh を実行する SshConnectionManager を作るヘルパー。
    // 各 ssh コマンドの先頭（"ssh" の直後）に -F <テスト用 ssh_config> を差し込み、
    // マスター接続の確立（-N）を数え、その制御ソケットのパスを controlSocket に記録する。
    private SshConnectionManager connections() {
        return new SshConnectionManager(publicationEndpoint(), controlDirectory,
                (arguments, input, timeout) -> {
                    var actual = new ArrayList<>(arguments);
                    actual.addAll(1, List.of("-F", sshConfig.toString()));
                    if (arguments.contains("-N")) {
                        masterStarts.incrementAndGet();
                        controlSocket.set(Path.of(arguments.get(arguments.indexOf("-S") + 1)));
                    }
                    return HostCommandRunner.run(actual, input, timeout);
                });
    }

    private URI publicationEndpoint() {
        return URI.create("http://127.0.0.1:" + publications.getAddress().getPort() + "/publications");
    }

    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:ssh-interop-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】read_file ツールで original.txt を読む実行を作成し、終了状態になるまで最大 100 回（50ms 間隔）ポーリングする。
    // argsDigest は入力 JSON の SHA-256 で、ブローカーとワーカーが同じ引数を扱っていることの照合に使われる。
    private ToolExecutionRecord runFile(RuntimeBrokerService service, String runtime, String call) throws Exception {
        Map<String, Object> input = Map.of("file_path", "original.txt");
        String digest = "sha256:" + DigestUtils.sha256Hex(JsonCodec.encode(input));
        var execution = await(service.createExecution("harness", runtime, call, Map.of("sessionId", runtime,
                "promptId", "turn-" + call, "callId", call, "argsDigest", digest, "toolName", "read_file", "input", input)));
        for (int attempt = 0; !execution.isTerminal() && attempt < 100; attempt++) {
            Thread.sleep(50);
            execution = await(service.getExecution("harness", runtime, execution.getExecutionCallId()));
        }
        assertTrue(execution.isSettled());
        return execution;
    }

    // 【補足】managed-runtime-bootstrap へ送る JSON 要求を組み立てる（共通項目: プロトコル版・操作名・ノード ID・状態ディレクトリ）。
    private Map<String, Object> request(String operation, Map<String, Object> fields) {
        var request = new LinkedHashMap<>(fields);
        request.putAll(Map.of("protocolVersion", 1, "operation", operation, "nodeId", node.nodeId(),
                "stateDirectory", node.stateDirectory()));
        return request;
    }

    // 【補足】ポート 0 で一時的にソケットを開き、OS が割り当てた空きポート番号を得る。
    private static int port() throws IOException {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }

    // 【補足】外部コマンドを実行し、10 秒以内に終了コード 0 で終わることを確認して出力（stdout+stderr）を返す。
    private static String command(List<String> arguments) throws Exception {
        Process process = new ProcessBuilder(arguments).redirectErrorStream(true).start();
        assertTrue(process.waitFor(10, TimeUnit.SECONDS), "Test command timed out");
        String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertEquals(0, process.exitValue(), output);
        return output;
    }

    // 【補足】リモートシェル用にシングルクォートで囲む。値中の ' は '\'' に置き換える。
    private static String quote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    // 【補足】SshConnectionManager が作る制御ソケットのファイル名（n + 16 桁の 16 進数）かどうかを判定する。
    private static boolean controlSocket(Path path) {
        return path.getFileName().toString().matches("n[0-9a-f]{16}");
    }

    // 【補足】「クラッシュする古いブローカー」役として別 JVM で実行されるエントリーポイント。
    // stdin の JSON（ノード設定・制御ディレクトリ・起動要求）を受け取り、
    // 1. マスター接続を張ってワーカーを起動（launch）し、READY になるまで最大 60 秒 observe する。
    // 2. リースを組み立てて登録し、HTTP で attest（期待どおりのワーカーか確認）する。
    // 3. 結果（PID 等）を stdout に書き、Runtime.halt(0) で即座に終了する。
    //    halt は System.exit と違いシャットダウンフックも close も実行しないため、
    //    マスター接続やワーカーが後片付けされないまま残る「本当のクラッシュ」を再現できる。
    public static final class CrashLauncher {
        public static void main(String[] arguments) throws Exception {
            var fixture = JsonCodec.parseObject(System.in.readAllBytes(), "crash fixture");
            var config = ProviderRuntimeProtocol.object(fixture.get("node"));
            var node = new SshRuntimeNode((String) config.get("nodeId"), (String) config.get("displayName"),
                    (String) config.get("sshHost"), (String) config.get("nodeExecutable"), (String) config.get("qwenEntry"),
                    (String) config.get("stateDirectory"), ((List<?>) config.get("allowedRoots")).stream().map(String.class::cast).toList(),
                    ((Number) config.get("publicationPort")).intValue());
            var manager = new SshConnectionManager(URI.create((String) fixture.get("publicationEndpoint")),
                    Path.of((String) fixture.get("controlDirectory")), (command, input, timeout) -> {
                        var actual = new ArrayList<>(command);
                        actual.addAll(1, List.of("-F", (String) fixture.get("sshConfig")));
                        return HostCommandRunner.run(actual, input, timeout);
                    });
            var request = ProviderRuntimeProtocol.object(fixture.get("request"));
            var result = manager.bootstrap(node, request);
            long deadline = System.nanoTime() + Duration.ofSeconds(60).toNanos();
            while ("STARTING".equals(result.get("state")) && System.nanoTime() < deadline) {
                Thread.sleep(100);
                result = manager.bootstrap(node, Map.of("protocolVersion", 1, "operation", "observe", "nodeId", node.nodeId(),
                        "stateDirectory", node.stateDirectory(), "resourceId", request.get("resourceId")));
            }
            assertEquals("READY", result.get("state"));
            var boot = ProviderRuntimeProtocol.object(request.get("boot"));
            var ready = ProviderRuntimeProtocol.object(result.get("ready"));
            var scope = new RuntimeScope((String) boot.get("tenantId"), (String) boot.get("workspaceId"),
                    (String) boot.get("workspaceGeneration"), (String) boot.get("mountRoot"),
                    (String) boot.get("capabilityDigest"), (String) boot.get("isolationClass"));
            var seed = new RuntimeProvisionSeed((String) boot.get("provisionRequestId"), (String) boot.get("runtimeInstanceId"),
                    (String) boot.get("runtimeIncarnation"), (String) boot.get("leaseId"), ((Number) boot.get("epoch")).longValue(), (String) boot.get("token"));
            var placement = new RuntimeProvisionRequest(scope, "harness", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS, (String) boot.get("storageId"));
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    ManagedContextProtocol.ready(ready, ManagedContextProtocol.parseBoot(boot)).url(),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            manager.register(lease, node);
            await(new HttpRuntimeTransport(manager::resolveEndpoint).attest(lease, placement, seed));
            System.out.write(JsonCodec.encode(result));
            System.out.flush();
            Runtime.getRuntime().halt(0);
        }
    }

    // 【補足】実プロセスや SSH を伴うため、待ち時間は長め（60 秒）にしている。
    private static <T> T await(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(60, TimeUnit.SECONDS);
    }

    // 【補足】HttpRuntimeTransport（本物の HTTP 通信）をラップするテスト用トランスポート。
    // - acquire/release: Session 開始・終了時にワークスペースのコンテキストを install・有効化/無効化する。
    // - execute: ツール実行の回数を数える（ACK 再送で再実行されていないかの確認用）。
    // - acknowledgeV2/V3: ACK の前に結果が DB で確定済み（settled）であることを確認し、
    //   loseFirstAcknowledgement=true なら最初の 1 回をわざと失敗させる（ACK 応答の喪失を模擬）。
    //   結果の確定より先に ACK すると、ワーカー側が結果を捨てた後にブローカーが落ちたとき結果が失われるため。
    // - control: プロバイダー制御は想定外なので失敗させる。
    private static final class WorkspaceTransport implements RuntimeTransport {
        private final HttpRuntimeTransport http;
        private final RuntimeBindingRepository bindings;
        private final RuntimeSessionRepository sessions;
        private final ToolExecutionRepository records;
        private final AtomicInteger executions = new AtomicInteger();
        private final AtomicInteger acknowledgements = new AtomicInteger();
        private boolean loseFirstAcknowledgement = true;

        private WorkspaceTransport(HttpRuntimeTransport http, RuntimeBindingRepository bindings,
                RuntimeSessionRepository sessions, ToolExecutionRepository records) {
            this.http = http;
            this.bindings = bindings;
            this.sessions = sessions;
            this.records = records;
        }

        @Override
        public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
            return http.attest(lease, request, seed);
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            var runtime = bindings.findByHarnessSession("tenant", "harness", null, 100).getFirst();
            var record = sessions.findById(session.getScope(), session.getRuntimeSessionId());
            var context = context(session);
            return http.installContext(runtime, record, UUID.randomUUID().toString(), context)
                    .thenCompose(ignored -> http.activateWorkspace(runtime, record, context, true));
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            var runtime = bindings.findByHarnessSession("tenant", "harness", null, 100).getFirst();
            return http.activateWorkspace(runtime, sessions.findById(session.getScope(), session.getRuntimeSessionId()),
                    context(session), false).thenApply(ignored -> true);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            executions.incrementAndGet();
            return http.execute(lease, session, reference);
        }

        @Override
        public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            var persisted = records.findByIdempotencyKey((String) reference.get("callId"));
            assertTrue(persisted != null && persisted.isSettled(), "ACK preceded SQL result settlement");
            if (acknowledgements.incrementAndGet() == 1 && loseFirstAcknowledgement) {
                return CompletableFuture.failedFuture(new IOException("Simulated lost ACK before delivery"));
            }
            return http.acknowledgeV2(lease, session, reference);
        }

        @Override
        public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, Map<String, Object> receipt) {
            Map<String, Object> wire = new LinkedHashMap<>();
            for (String field : List.of("sessionId", "promptId", "callId")) {
                wire.put(field, reference.get(field));
            }
            wire.put("argsDigest", reference.get("inputDigest"));
            return acknowledgeV3(lease, session, wire, receipt);
        }

        @Override
        public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, Map<String, Object> receipt) {
            var persisted = records.findByExecutionCallId((String) receipt.get("executionCallId"));
            assertTrue(persisted != null && persisted.isSettled(), "ACK preceded durable result settlement");
            if (acknowledgements.incrementAndGet() == 1 && loseFirstAcknowledgement) {
                return CompletableFuture.failedFuture(new IOException("Simulated lost no-start ACK before delivery"));
            }
            return http.acknowledgeV3(lease, session, reference, receipt);
        }

        @Override
        public CompletionStage<Map<String, Object>> status(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference, long after) {
            return http.status(lease, session, reference, after);
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return http.cancel(lease, session, reference);
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
            return CompletableFuture.failedFuture(new AssertionError("No provider controls expected"));
        }

        private static ContextBinding context(RuntimeSession session) {
            return new ContextBinding("tenant", "workspace", 1, "storage:ssh", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        }
    }
}
