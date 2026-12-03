package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ForkJoinPool;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: SshConnectionManager（runtime-ssh モジュール）の単体テスト。
// SshConnectionManager はブローカーとリモート SSH ノードの間の接続を管理する部品で、
// OpenSSH の ControlMaster（1 本のマスター接続を複数コマンドで共有する多重化機能）を使い、
// (a) リモートの `managed-runtime-bootstrap` に JSON を stdin で渡す bootstrap()、
// (b) リモートワーカーのポートへのローカル転送（ssh -O forward -L）を張る resolveEndpoint()、
// (c) ツール公開エンドポイントへの逆方向転送（-R）、を担う。
// 実際の ssh は実行せず、CommandRunner（ssh コマンドの引数リストと stdin を受け取るラムダ）を差し替えて、
// 「どの ssh コマンドが何回発行されたか」「状態ファイル（*.forwards.json の転送一覧）に何が書かれたか」を検証する。
// 主な観点: ブローカー再起動後に既存の転送を引き継ぐ（adopt）、秘密情報をコマンドライン引数に載せない、
// 1 つのノードの遅延が他の処理を止めない、転送の後始末を確実に行う、など。
@DisabledOnOs(OS.WINDOWS)
class SshConnectionManagerTest {
    @TempDir
    Path controlDirectory;
    // 【補足】テスト用ノード。qwenEntry にわざとシングルクォート（qwen's）と空白を含め、
    // リモートシェル用のクォート処理が正しいかを keepsCredentials... のテストで確認する。
    private static final SshRuntimeNode NODE = new SshRuntimeNode("linux", "Linux", "worker-linux", "/opt/node",
            "/opt/qwen's cli/cli.js", "/var/tmp/qwen", List.of("/workspace"), 34561);

    // 【補足】ブローカー再起動後に、前回の転送（forward）を状態ファイルから引き継ぐ（adopt）ことを確認する。
    // 1. 1 つ目のマネージャーで 2 つのリースの転送を張り、close する（survivingMaster によりマスター接続は生き残る）。
    // 2. 同じ制御ディレクトリで新しいマネージャーを作り、同じリースを登録し直す。
    // 3. first を forget すると、元のローカルポートの転送が cancel される（引き継いだ情報で後片付けできる）。
    // 4. peer は再転送せず元のエンドポイントのまま。forward は合計 2 回、マスター接続（-N）の確立は 1 回だけ。
    // 引き継げないと、再起動のたびに古い転送ポートがリークし、接続先 URL も変わってしまう。
    @Test
    void adoptsPersistedForwardsAndRetiresTheOriginalPortWithoutResolvingItAgain() {
        var commands = new ArrayList<List<String>>();
        var runner = survivingMaster(commands);
        var first = new RuntimeLease("a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
        var peer = new RuntimeLease("b", URI.create("http://127.0.0.1:41235"), "b", "b", 1);
        URI original;
        URI peerOriginal;
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            manager.register(first, NODE);
            manager.register(peer, NODE);
            original = manager.resolveEndpoint(first);
            peerOriginal = manager.resolveEndpoint(peer);
        }
        try (var adopted = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            adopted.register(first, NODE);
            adopted.register(peer, NODE);
            adopted.forget(first);
            assertEquals(peerOriginal, adopted.resolveEndpoint(peer));
            assertEquals(2, commands.stream().filter(command -> command.contains("forward")).count());
            assertEquals(1, commands.stream().filter(command -> command.contains("-N")).count());
            var cancel = commands.stream().filter(command -> command.contains("cancel")).toList();
            assertEquals(1, cancel.size());
            assertTrue(cancel.getFirst().contains("127.0.0.1:" + original.getPort() + ":127.0.0.1:41234"));
            assertThrows(RuntimeBrokerException.class, () -> adopted.resolveEndpoint(first));
        }
    }

    // 【補足】転送を張る前に「意図（ready:false）」を状態ファイルへ書き、応答が失われた場合も再起動後に整合を取ることを確認する。
    // 1. 最初の forward コマンドは実行はされるが、応答が失われた（例外）ことにする。その時点で状態ファイルには ready:false がある。
    // 2. 再起動後のマネージャーは、失われた古い転送をまず cancel してから forward し直す（forward → cancel → forward の順）。
    // 3. 成功後は ready:true、forget 後は転送一覧が空になる。
    // 先に意図を書かないと、応答喪失時に「張られたかもしれない転送」を把握できず、ポートがリークする。
    // 下の runner は survivingMaster をラップ（デコレート）し、最初の forward だけ応答喪失を模擬する。
    @Test
    void persistsIntentBeforeForwardingAndReconcilesALostReplyAfterAdoption() throws Exception {
        var commands = new ArrayList<List<String>>();
        var delegate = survivingMaster(commands);
        var loseReply = new AtomicBoolean(true);
        var oldPort = new AtomicReference<String>();
        SshConnectionManager.CommandRunner runner = (command, input, timeout) -> {
            var result = delegate.run(command, input, timeout);
            if (command.contains("forward") && loseReply.getAndSet(false)) {
                oldPort.set(command.get(command.indexOf("-L") + 1));
                try {
                    assertTrue(Files.readString(inventory()).contains("\"ready\":false"));
                } catch (java.io.IOException failure) {
                    throw new AssertionError(failure);
                }
                throw new RuntimeBrokerException(503, "ssh_runtime_unavailable", "Reply lost", true);
            }
            return result;
        };
        var lease = new RuntimeLease("a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            manager.register(lease, NODE);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(lease));
        }
        try (var adopted = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            adopted.register(lease, NODE);
            adopted.resolveEndpoint(lease);
            var forwards = commands.stream().filter(command -> command.contains("forward") || command.contains("cancel")).toList();
            assertEquals(List.of("forward", "cancel", "forward"), forwards.stream()
                    .map(command -> command.get(command.indexOf("-O") + 1)).toList());
            assertTrue(forwards.get(1).contains(oldPort.get()));
            assertTrue(Files.readString(inventory()).contains("\"ready\":true"));
            adopted.forget(lease);
            assertTrue(Files.readString(inventory()).contains("\"forwards\":[]"));
        }
    }

    // 【補足】状態ファイル（転送一覧）が壊れている（"{}"）場合、生きているマスター接続の引き継ぎを拒否し
    // "ssh_runtime_identity_conflict" で失敗すること、新たな転送（リスナー）を作らないことを確認する。
    // 内容が不明なまま進めると、把握できない転送が増え続けるため fail-closed にしている。
    @Test
    void corruptInventoryRefusesLiveMasterAdoptionWithoutCreatingMoreListeners() throws Exception {
        var commands = new ArrayList<List<String>>();
        var runner = survivingMaster(commands);
        var lease = new RuntimeLease("a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
        try (var manager = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            manager.register(lease, NODE);
            manager.resolveEndpoint(lease);
        }
        Files.writeString(inventory(), "{}");
        try (var adopted = new SshConnectionManager(URI.create("http://127.0.0.1:8080"), controlDirectory, runner)) {
            adopted.register(lease, NODE);
            assertEquals("ssh_runtime_identity_conflict", assertThrows(RuntimeBrokerException.class,
                    () -> adopted.resolveEndpoint(lease)).getCode());
            assertEquals(1, commands.stream().filter(command -> command.contains("forward")).count());
        }
    }

    // 【補足】制御ディレクトリ内の転送一覧ファイル（*.forwards.json）のパスを返すヘルパー。
    private Path inventory() throws java.io.IOException {
        try (var files = Files.list(controlDirectory)) {
            return files.filter(file -> file.getFileName().toString().endsWith(".forwards.json")).findFirst().orElseThrow();
        }
    }

    // 【補足】「マネージャーを閉じてもマスター接続が生き残る」状況を模擬する偽 CommandRunner。
    // - 全コマンドを commands に記録する。
    // - マスター接続の確立（-N を含む）では、-S で指定された制御ソケットのパスに所有者専用のファイルを作る
    //   （＝ソケットが存在する状態）。
    // - "-O exit"（マスター終了）だけは失敗（255）を返すので、close 後も制御ソケットが残る。
    private static SshConnectionManager.CommandRunner survivingMaster(List<List<String>> commands) {
        return (command, input, timeout) -> {
            commands.add(command);
            if (command.contains("-N")) {
                try {
                    Files.createFile(Path.of(command.get(command.indexOf("-S") + 1)),
                            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
                } catch (java.io.IOException failure) {
                    throw new AssertionError(failure);
                }
            }
            return command.contains("exit") ? new HostCommandRunner.Result(255, new byte[0]) : success();
        };
    }

    // 【補足】(1) 同じ制御ディレクトリを使えるマネージャー（コントローラー）は 1 つだけであること、
    // (2) 前回と設定が変わったノード（ホスト名や状態ディレクトリの変更＝構成のずれ）は、ssh を一切実行せずに拒否すること、を確認する。
    // (1) は controller.lock のファイルロックで実現され、2 つ目は "ssh_runtime_controller_busy" になる。
    // (2) で ssh を呼ぶと、素性の分からない既存マスター接続に別ホスト向けの操作をしてしまう危険がある。
    @Test
    void admitsOneControllerAndRejectsConfigurationDriftBeforeTouchingSsh() {
        Path shared = controlDirectory.resolve("stable");
        URI endpoint = URI.create("http://127.0.0.1:8080");
        SshConnectionManager.CommandRunner runner = (command, input, timeout) -> input.length == 0 ? success()
                : new HostCommandRunner.Result(0,
                        JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        try (var first = new SshConnectionManager(endpoint, shared, runner)) {
            first.bootstrap(NODE, Map.of("operation", "probe"));
            var busy = assertThrows(RuntimeBrokerException.class, () -> new SshConnectionManager(endpoint, shared, runner));
            assertEquals("ssh_runtime_controller_busy", busy.getCode());
        }
        var calls = new AtomicInteger();
        for (var changed : List.of(
                new SshRuntimeNode(NODE.nodeId(), NODE.displayName(), "another-host", NODE.nodeExecutable(),
                        NODE.qwenEntry(), NODE.stateDirectory(), NODE.allowedRoots(), NODE.publicationPort()),
                new SshRuntimeNode(NODE.nodeId(), NODE.displayName(), NODE.sshHost(), NODE.nodeExecutable(),
                        NODE.qwenEntry(), "/another-state-directory", NODE.allowedRoots(), NODE.publicationPort()))) {
            try (var restarted = new SshConnectionManager(endpoint, shared, (command, input, timeout) -> {
                calls.incrementAndGet();
                return success();
            })) {
                assertThrows(RuntimeBrokerException.class, () -> restarted.bootstrap(changed, Map.of("operation", "probe")));
                assertEquals(0, calls.get(), "Configuration drift must not touch an unknown master");
            }
        }
    }

    // 【補足】close() は実行中の bootstrap が終わるまでコントローラーの所有権（ロック）を手放さないことを確認する。
    // 1. bootstrap を別スレッドで開始し、CountDownLatch で途中停止させる。
    // 2. close() を呼ぶと 100ms では終わらず（TimeoutException）、その間に新しいマネージャーを作ると busy で拒否される。
    // 3. bootstrap を解放すると close も完了し、その後は新しいマネージャーで正常に bootstrap できる。
    // 実行中に所有権を手放すと、2 つのブローカーが同じ SSH 状態を同時に操作してしまうため。
    @Test
    void closeRetainsControllerOwnershipUntilTheInFlightBootstrapFinishes() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        Path shared = controlDirectory.resolve("closing");
        URI endpoint = URI.create("http://127.0.0.1:8080");
        SshConnectionManager.CommandRunner runner = (command, input, timeout) -> {
            if (input.length == 0) {
                return success();
            }
            entered.countDown();
            try {
                if (!release.await(3, TimeUnit.SECONDS)) {
                    throw new AssertionError("Bootstrap was not released");
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new AssertionError(error);
            }
            return new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        };
        try (var manager = new SshConnectionManager(endpoint, shared, runner);
                var executor = Executors.newFixedThreadPool(2)) {
            var bootstrap = executor.submit(() -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertTrue(entered.await(1, TimeUnit.SECONDS));
            var closing = executor.submit(manager::close);
            try {
                assertThrows(TimeoutException.class, () -> closing.get(100, TimeUnit.MILLISECONDS));
                var busy = assertThrows(RuntimeBrokerException.class,
                        () -> new SshConnectionManager(endpoint, shared, runner));
                assertEquals("ssh_runtime_controller_busy", busy.getCode());
            } finally {
                release.countDown();
            }
            bootstrap.get(1, TimeUnit.SECONDS);
            closing.get(1, TimeUnit.SECONDS);
        }
        try (var restarted = new SshConnectionManager(endpoint, shared, runner)) {
            assertEquals(Map.of(), restarted.bootstrap(NODE, Map.of("operation", "probe")));
        }
    }

    // 【補足】HostCommandRunner（実プロセスを起動する本物の実行器）の確認。
    // `sleep 2 &` のようにバックグラウンドへ切り離された子プロセスが stdout を継承していても、
    // 親シェルの終了時点で結果を返し、子が終わるまで（パイプが閉じるまで）待ち続けないことを確認する。
    // `ssh -f`（バックグラウンド化するマスター接続）を起動したときに呼び出しがハングしないために必要。
    @Test
    void aDetachedControlProcessCannotKeepAJavaStdoutPipeOpen() {
        var result = HostCommandRunner.run(List.of("/bin/sh", "-c", "sleep 2 &"),
                new byte[0], Duration.ofSeconds(5));
        assertEquals(0, result.exitCode());
        assertEquals(0, result.stdout().length);
    }

    // 【補足】ForkJoinPool の共通プール（common pool）がほぼ埋まっていても、HostCommandRunner が
    // 子プロセスへ stdin を書き込めることを確認する。
    // 共通プールの並列度を 2 に絞った別の JVM（java -cp ... StdinProbe）を起動し、その中で検証する
    // （並列度は JVM 起動時にしか設定できないため、テスト本体の JVM では再現できない）。
    // 共通プールに依存して stdin を書く実装だと、プールが埋まったときにデッドロックしてしまう。
    @Test
    void writesStdinWhenTheCommonPoolHasOnlyOneFreeWorker() throws Exception {
        Process probe = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-Djava.util.concurrent.ForkJoinPool.common.parallelism=2", "-cp", System.getProperty("java.class.path"),
                StdinProbe.class.getName()).redirectErrorStream(true).start();
        try {
            assertTrue(probe.waitFor(5, TimeUnit.SECONDS));
            assertEquals(0, probe.exitValue(), new String(probe.getInputStream().readAllBytes(), StandardCharsets.UTF_8));
        } finally {
            if (probe.isAlive()) {
                probe.destroyForcibly();
            }
        }
    }

    // 【補足】上のテストが別 JVM で実行するエントリーポイント。共通プールのワーカー 1 つを意図的に塞いだ状態で
    // /bin/cat に入力を渡し、同じ内容が stdout に戻ってくるかを確かめる。失敗時は例外で終了コードが非 0 になる。
    public static final class StdinProbe {
        public static void main(String[] arguments) throws Exception {
            var entered = new CountDownLatch(1);
            var release = new CountDownLatch(1);
            var blocker = ForkJoinPool.commonPool().submit(() -> {
                entered.countDown();
                try {
                    release.await();
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            });
            try {
                if (!entered.await(1, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("Common pool blocker did not start");
                }
                byte[] input = "workspace upload".getBytes(StandardCharsets.UTF_8);
                var result = HostCommandRunner.run(List.of("/bin/cat"), input, Duration.ofSeconds(2));
                if (result.exitCode() != 0 || !Arrays.equals(input, result.stdout())) {
                    throw new IllegalStateException("Command did not receive its stdin");
                }
            } finally {
                release.countDown();
                blocker.get(1, TimeUnit.SECONDS);
            }
        }
    }

    // 【補足】bootstrap の安全性に関わるコマンド組み立てを確認する。
    // - トークン等の秘密情報は stdin の JSON でのみ渡し、ssh の引数（ps などで他ユーザーから見える）には含めない。
    // - ssh オプション: StrictHostKeyChecking=yes（未知のホスト鍵を拒否）、BatchMode=yes（パスワード入力待ちをしない）、
    //   ForwardAgent=no（SSH エージェントをリモートへ転送しない）。
    // - リモートで実行するコマンドは、信頼済みの設定パス（node と cli.js）だけをシングルクォートで安全にクォートする。
    //   ' を含むパスは '\'' の形にエスケープされる（シェルの定番の書き方）。
    // - 最初のコマンド（マスター接続）に逆方向転送 34561→8080 が含まれ、ワーカーから見た公開 URL は 127.0.0.1:34561 になる。
    // - close では自分のマスター接続を exit するだけで、リモートのワーカーは stop しない。
    @Test
    void keepsCredentialsInStdinAndQuotesOnlyTrustedRemoteEntryPaths() {
        var commands = new ArrayList<List<String>>();
        var payload = new AtomicReference<byte[]>();
        try (var manager = manager(URI.create("http://127.0.0.1:8080/tool-publications"),
                (command, input, timeout) -> {
                    commands.add(command);
                    if (input.length == 0) {
                        return success();
                    }
                    payload.set(input);
                    return new HostCommandRunner.Result(0,
                            JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of("platform", "linux"))));
                })) {
            var request = Map.<String, Object>of("protocolVersion", 1, "operation", "probe", "nodeId", NODE.nodeId(),
                    "stateDirectory", NODE.stateDirectory(), "token", "secret-credential");
            assertEquals("linux", manager.bootstrap(NODE, request).get("platform"));
            assertEquals("secret-credential", JsonCodec.parseObject(payload.get(), "payload").get("token"));
            var ssh = commands.getLast();
            assertTrue(ssh.contains("StrictHostKeyChecking=yes"));
            assertTrue(ssh.contains("BatchMode=yes"));
            assertTrue(ssh.contains("ForwardAgent=no"));
            assertFalse(String.join(" ", ssh).contains("secret-credential"));
            assertEquals("'/opt/node' '/opt/qwen'\\''s cli/cli.js' managed-runtime-bootstrap", ssh.getLast());
            assertTrue(commands.getFirst().contains("127.0.0.1:34561:127.0.0.1:8080"));
            assertEquals(URI.create("http://127.0.0.1:34561/tool-publications"), manager.publicationEndpoint(NODE));
        }
        assertTrue(commands.getLast().contains("exit"));
        assertFalse(commands.getLast().contains("stop"), "Broker close only closes its own SSH connection");
    }

    // 【補足】マスター接続が切れた（-O check が 255 を返した）場合に、接続と転送を張り直すだけで
    // リースの識別情報（エンドポイント等）は変えず、ワーカーの起動（managed-runtime-bootstrap）もしないことを確認する。
    // 接続が健全な間は 2 回目の resolveEndpoint で同じ URL を再利用し、forward を増やさないことも確認している。
    @Test
    void reconnectsTunnelsWithoutChangingLeaseIdentityOrLaunchingAWorker() {
        var commands = new ArrayList<List<String>>();
        var broken = new AtomicBoolean();
        var remote = URI.create("http://127.0.0.1:41234/");
        var lease = new RuntimeLease("runtime", remote, "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    commands.add(command);
                    return command.contains("check") && broken.getAndSet(false)
                            ? new HostCommandRunner.Result(255, new byte[0]) : success();
                })) {
            manager.register(lease, NODE);
            URI first = manager.resolveEndpoint(lease);
            assertEquals("127.0.0.1", first.getHost());
            assertEquals(first, manager.resolveEndpoint(lease));
            assertEquals(1, commands.stream().filter(command -> command.contains("forward")).count());
            broken.set(true);
            manager.resolveEndpoint(lease);
            assertEquals(2, commands.stream().filter(command -> command.contains("forward")).count());
            assertEquals(2, commands.stream().filter(command -> command.contains("-N")).count());
            assertEquals(remote, lease.getEndpoint());
            assertTrue(commands.stream().noneMatch(command -> command.stream()
                    .anyMatch(argument -> argument.contains("managed-runtime-bootstrap"))));
        }
    }

    // 【補足】別ノードのワーカーが同じリモートポート（41234）を使っていても、ノードごとに別の転送として扱うことを確認する。
    // forward コマンドの最後の引数（接続先ホスト）がそれぞれ worker-linux / worker-mac になる。
    // また、登録済みリースを別ノードに登録し直すことは拒否する（リースとノードの対応を勝手に変えない）。
    @Test
    void routesTwoNodesWithTheSameRemotePortIndependently() {
        var commands = new ArrayList<List<String>>();
        var second = new SshRuntimeNode("mac", "Mac", "worker-mac", "/opt/node", "/opt/qwen.js",
                "/var/tmp/qwen", List.of("/workspace"), 34562);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    commands.add(command);
                    return success();
                })) {
            var firstLease = new RuntimeLease("runtime-a", URI.create("http://127.0.0.1:41234"), "a", "a", 1);
            var secondLease = new RuntimeLease("runtime-b", URI.create("http://127.0.0.1:41234"), "b", "b", 1);
            manager.register(firstLease, NODE);
            manager.register(secondLease, second);
            manager.resolveEndpoint(firstLease);
            manager.resolveEndpoint(secondLease);
            assertEquals(List.of("worker-linux", "worker-mac"), commands.stream()
                    .filter(command -> command.contains("forward")).map(List::getLast).toList());
            assertThrows(RuntimeBrokerException.class, () -> manager.register(firstLease, second));
        }
    }

    // 【補足】未登録のリースはエンドポイントを解決せず拒否し、registerDirect()（ローカルのワーカー用。転送不要）で
    // 明示的に登録したリースだけをそのまま返すことを確認する。direct 登録済みのリースを SSH ノードに登録し直すのも拒否する。
    // runner は呼ばれたら失敗するので、これらがすべて ssh を使わずに判定されることも保証される。
    @Test
    void refusesEveryUnknownLeaseAndDirectsOnlyExplicitlyRegisteredLocalLeases() {
        var lease = new RuntimeLease("unknown", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> { throw new AssertionError("No SSH command expected"); })) {
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(lease));
            manager.registerDirect(lease);
            assertEquals(lease.getEndpoint(), manager.resolveEndpoint(lease));
            assertThrows(RuntimeBrokerException.class, () -> manager.register(lease, NODE));
        }
    }

    // 【補足】同じノードで bootstrap（ワーカー起動などの制御）が長時間止まっていても、
    // そのノード上の既存ワーカーへの通信（resolveEndpoint）は待たされずに 1 秒以内に返ることを確認する。
    // 制御処理とランタイム通信が同じロックを共有していると、起動待ちの間に全 Session の通信が止まってしまうため。
    @Test
    void aBlockedBootstrapDoesNotBlockRuntimeTrafficOnTheSameNode() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            if (input.length == 0) {
                return success();
            }
            entered.countDown();
            try {
                if (!release.await(3, TimeUnit.SECONDS)) {
                    throw new AssertionError("Bootstrap was not released");
                }
            } catch (InterruptedException failure) {
                Thread.currentThread().interrupt();
                throw new AssertionError(failure);
            }
            return new HostCommandRunner.Result(0,
                    JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        }); var executor = Executors.newFixedThreadPool(2)) {
            manager.register(lease, NODE);
            URI forwarded = manager.resolveEndpoint(lease);
            var bootstrap = executor.submit(() -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertTrue(entered.await(1, TimeUnit.SECONDS));
            try {
                assertEquals(forwarded, executor.submit(() -> manager.resolveEndpoint(lease)).get(1, TimeUnit.SECONDS));
            } finally {
                release.countDown();
            }
            bootstrap.get(1, TimeUnit.SECONDS);
        }
    }

    // 【補足】同じリモートエンドポイントを共有する 2 つのリースは 1 つの転送を共用し、
    // forget() で cancel されるのは「その転送を使う最後のリース」が忘れられたときだけであることを確認する（参照カウント的な動き）。
    // 2 回目の forget(second) は何もしない（冪等）。registerDirect したリースも forget で解決不能になる。
    @Test
    void forgetCancelsOnlyTheLastRouteUsingAForwardAndRemovesDirectLeases() {
        var commands = new ArrayList<List<String>>();
        var endpoint = URI.create("http://127.0.0.1:41234");
        var first = new RuntimeLease("first", endpoint, "first-token", "first-lease", 1);
        var second = new RuntimeLease("second", endpoint, "second-token", "second-lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            commands.add(command);
            return success();
        })) {
            manager.register(first, NODE);
            manager.register(second, NODE);
            URI forwarded = manager.resolveEndpoint(first);
            assertEquals(forwarded, manager.resolveEndpoint(second));
            manager.forget(first);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(first));
            assertEquals(forwarded, manager.resolveEndpoint(second));
            assertEquals(0, commands.stream().filter(command -> command.contains("cancel")).count());
            manager.forget(second);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(second));
            var cancellation = commands.stream().filter(command -> command.contains("cancel")).toList();
            assertEquals(1, cancellation.size());
            assertTrue(cancellation.getFirst().contains("127.0.0.1:" + forwarded.getPort() + ":127.0.0.1:41234"));
            manager.forget(second);
            assertEquals(1, commands.stream().filter(command -> command.contains("cancel")).count());
            manager.registerDirect(first);
            manager.forget(first);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(first));
        }
    }

    // 【補足】転送の cancel に失敗した場合の扱いを確認する。
    // 偽 runner は forward 時に実際にそのローカルポートで ServerSocket を開き（＝転送のリスナーが存在する状態）、
    // cancel は常に失敗（255）させる。
    // 1. リスナーが残っている間は forget() が例外になり、転送は保持されたまま（同じ URL で解決できる）。
    // 2. リスナーを閉じた後の forget() は、cancel が失敗しても「ポートが既に閉じている」ので成功扱いになる。
    // 実際に閉じたか確認せずに忘れると、残ったリスナーにより別リースが誤って古いワーカーへつながる恐れがある。
    @Test
    void failedCancellationRetainsTheForwardUntilItsListenerIsGone() throws Exception {
        var listener = new AtomicReference<java.net.ServerSocket>();
        var commands = new ArrayList<List<String>>();
        var lease = new RuntimeLease("runtime", URI.create("http://127.0.0.1:41234"), "token", "lease", 1);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"), (command, input, timeout) -> {
            commands.add(command);
            if (command.contains("forward")) {
                String forward = command.get(command.indexOf("-L") + 1);
                try {
                    listener.set(new java.net.ServerSocket(Integer.parseInt(forward.split(":")[1]), 1,
                            java.net.InetAddress.getByName("127.0.0.1")));
                } catch (java.io.IOException failure) {
                    throw new AssertionError(failure);
                }
            }
            return command.contains("cancel") ? new HostCommandRunner.Result(255, new byte[0]) : success();
        })) {
            manager.register(lease, NODE);
            URI forwarded = manager.resolveEndpoint(lease);
            try (var bound = listener.get()) {
                assertThrows(RuntimeBrokerException.class, () -> manager.forget(lease));
                assertEquals(forwarded, manager.resolveEndpoint(lease));
            }
            manager.forget(lease);
            assertThrows(RuntimeBrokerException.class, () -> manager.resolveEndpoint(lease));
            assertEquals(2, commands.stream().filter(command -> command.contains("cancel")).count());
        }
    }

    // 【補足】1 つのノード（NODE）へのマスター接続確立が応答しないまま止まっていても、
    // 別ノード（second）の bootstrap は 1 秒以内に完了することを確認する（接続ロックはノード単位）。
    // 全ノード共通のロックだと、1 台のホストの障害で全ノードが使えなくなるため。
    @Test
    void anUnresponsiveNodeDoesNotHoldTheConnectionLockForAnotherNode() throws Exception {
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var second = new SshRuntimeNode("mac", "Mac", "worker-mac", "/opt/node", "/opt/qwen.js",
                "/var/tmp/qwen", List.of("/workspace"), 34562);
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> {
                    if (command.contains("-N") && command.contains(NODE.sshHost())) {
                        entered.countDown();
                        try {
                            if (!release.await(3, TimeUnit.SECONDS)) {
                                throw new AssertionError("Second node was blocked behind first node");
                            }
                        } catch (InterruptedException error) {
                            Thread.currentThread().interrupt();
                            throw new AssertionError(error);
                        }
                    }
                    return input.length == 0 ? success() : new HostCommandRunner.Result(0,
                            JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
                }); var executor = Executors.newFixedThreadPool(2)) {
            var slow = executor.submit(() -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertTrue(entered.await(1, TimeUnit.SECONDS));
            try {
                executor.submit(() -> manager.bootstrap(second, Map.of("operation", "probe"))).get(1, TimeUnit.SECONDS);
            } finally {
                release.countDown();
            }
            slow.get(1, TimeUnit.SECONDS);
        }
    }

    // 【補足】bootstrap の応答の検証を確認する。
    // 1. 上限（64KiB）を 1 バイト超える出力・JSON でない出力・未知のプロトコルバージョン（2）は、すべて例外で拒否する。
    // 2. リモートが返したエラーは、既知のエラーコード（ssh_runtime_directory_conflict）と retryable だけを引き継ぎ、
    //    message（"secret" のような機微情報を含み得る）は例外メッセージに含めない（サニタイズ）。
    @Test
    void boundsBootstrapOutputAndPreservesOnlyKnownSanitizedErrors() {
        for (byte[] output : List.of(new byte[65537], "not json".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                JsonCodec.encode(Map.of("protocolVersion", 2, "ok", true, "result", Map.of())))) {
            try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                    (command, input, timeout) -> input.length == 0 ? success()
                            : new HostCommandRunner.Result(0, output))) {
                assertThrows(RuntimeBrokerException.class, () -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            }
        }
        try (var manager = manager(URI.create("http://127.0.0.1:8080"),
                (command, input, timeout) -> input.length == 0 ? success()
                        : new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "ok", false,
                                "error", Map.of("code", "ssh_runtime_directory_conflict", "message", "secret", "retryable", false)))))) {
            RuntimeBrokerException failure = assertThrows(RuntimeBrokerException.class,
                    () -> manager.bootstrap(NODE, Map.of("operation", "probe")));
            assertEquals("ssh_runtime_directory_conflict", failure.getCode());
            assertFalse(failure.isRetryable());
            assertFalse(failure.getMessage().contains("secret"));
        }
    }

    private static HostCommandRunner.Result success() {
        return new HostCommandRunner.Result(0, new byte[0]);
    }

    // 【補足】テストごとに独立した制御ディレクトリ（ランダムな UUID 名）を使うマネージャーを作るヘルパー。
    // 同じディレクトリを共有するとコントローラーロックが衝突するため。
    private SshConnectionManager manager(URI endpoint, SshConnectionManager.CommandRunner runner) {
        return new SshConnectionManager(endpoint, controlDirectory.resolve(java.util.UUID.randomUUID().toString()), runner);
    }
}
