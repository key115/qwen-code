package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.ToolPublicationController;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationVerifier;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.support.AbstractBeanDefinition;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: Hosted（サーバー管理型）エージェントが「保存済みワークスペース」上でツールを実行する
// ターン全体を、本物の部品を組み合わせて検証する大規模な統合テスト（IT: Integration Test）。
// 登場する部品:
//   - Java 側: Spring Boot の Managed Agent Server（セッションストア＋組み込み Runtime Broker）。DB は H2 か実 MySQL。
//   - Node 側: ビルド済み CLI（dist/cli.js）を Broker がワーカープロセスとして起動し、ツール（ファイル操作・シェル）を実行する。
//   - ドライバー: integration-tests/helpers/hosted-<driverName>-driver.ts。偽の LLM サーバーやプロキシを立て、
//     シナリオ（障害注入を含む）を実行して結果を driver.json.results に書く。
// 各テストメソッドは runDriver(ケース一覧, ドライバー名) を呼ぶだけで、共通処理（サーバー起動・ワークスペース/セッション作成・
// ドライバー起動・結果検証）は runDriver() にまとまっている。
// FG6a〜FG6f、M4 などは障害ゲート（fault gate）の識別名で、「応答喪失やストア障害があっても副作用（ファイル書き込み等）が
// 二重に実行されない」ことを確かめるのが主目的。多くは -Dmysql.url などのシステムプロパティで実 MySQL を指定して実行する。
// verification/pom.xml で明示的に対象に含められている。
class HostedWorkspaceToolTurnIT {
    @TempDir
    private Path temporary;

    // 【補足】最も広範なシナリオ（ドライバー workspace-tool-turn）。ファイルツール、シェル、ストレージ障害、応答喪失、キャンセルを
    // 6 つのワークスペースで実行する。あわせて、無関係な Node プロセス（unrelated）を起動しておき、Broker の終了処理が
    // 自分の起動したワーカー以外を巻き添えで殺さないことも確認する。
    @Test
    @Timeout(360)
    void packagedHarnessUsesSavedWorkspacesThroughRealBrokerWorkerAndSqlStore() throws Exception {
        Process unrelated = new ProcessBuilder(System.getProperty("node.executable"),
                "-e", "setInterval(() => {}, 60_000)").start();
        try {
            runDriver(List.of("alpha", "beta", "shell", "storage-failure", "raw-reply-loss", "cancel"),
                    "workspace-tool-turn");
            assertThat(unrelated.isAlive()).as("Unrelated fixture survives Broker shutdown").isTrue();
        } finally {
            unrelated.destroyForcibly();
            assertThat(unrelated.waitFor(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    // 【補足】シェルコマンドに不正な Unicode（対になっていないサロゲート \ud800 など）が含まれても、ランタイム取得前に
    // 訂正可能な形で扱われることを検証する。capture は出力キャプチャの方式で、local は既定、o2 は出力キャプチャ上限
    // （captureBytes=1 MiB）を指定して出力を公開（ma_output_capture に記録）する版（hosted-shell-unicode-driver.ts 参照）。
    @ParameterizedTest
    @ValueSource(strings = {"local", "o2"})
    @Timeout(360)
    void malformedShellUnicodeIsCorrectableBeforeAcquisition(String capture) throws Exception {
        runDriver(List.of(capture), "shell-unicode");
    }

    // 【補足】運用者による復旧（operator recovery）で、静止状態の元のシェルだけが解放され、無関係なものに影響しないことを
    // Linux + 実 MySQL で検証する。永続ローカルプロセス（durable-local-process）を有効にして起動する。
    @Test
    @Timeout(360)
    void operatorRecoveryReleasesOnlyTheOriginalQuiescentShellOnMySql() throws Exception {
        assertThat(System.getProperty("os.name")).isEqualTo("Linux");
        assertThat(System.getProperty("mysql.url")).startsWith("jdbc:mysql:");
        runDriver(List.of("compound", "detached", "independent"), "operator-recovery");
    }

    // 【補足】ランタイムの準備（provisioning）を 15 秒遅らせたワーカーで、ツールなし/ツールありのターンの遅延を記録する。
    @Test
    @Timeout(180)
    void recordsLatencyWithDelayedRuntimeProvisioning() throws Exception {
        runDriver(List.of("no-tool", "tool"), "latency");
    }

    // 【補足】FG6a: Broker への各要求（acquire/prepare/start/status/cancel/release…）の応答が失われても、
    // 再試行で副作用（proof.txt への追記）が二度実行されないことを検証する。-Dqwen.fg6a.case で 1 ケースだけ実行できる。
    @Test
    @Timeout(180)
    void lostBrokerRepliesNeverReplayEffectsOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6a requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6a requires -Dmysql.user").isNotBlank();
        String selected = System.getProperty("qwen.fg6a.case");
        List<String> cases = List.of("acquire", "prepare", "prepare-twice", "start", "status", "cancel",
                "release", "release-before-forward");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "broker-reply-loss");
    }

    // 【補足】FG6b: セッションストアへの書き込み（引数保存・意図記録・結果メッセージ・チェックポイント等）を MySQL トリガーで
    // 失敗させても、副作用が再実行されないことを検証する。"-reply" で終わるケースは書き込み成功後の応答喪失。
    // OutputCaptureExtension で標準出力を捕捉し、注入した SQLException が実際に発生したことも確認する。
    @Test
    @Timeout(180)
    @ExtendWith(OutputCaptureExtension.class)
    void sessionStoreFailuresNeverReplayEffectsOnMySql(CapturedOutput output) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6b requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6b requires -Dmysql.user").isNotBlank();
        String selected = System.getProperty("qwen.fg6b.case");
        List<String> cases = List.of("arguments", "intent", "await-runtime", "result-message",
                "result-checkpoint", "result-reply", "turn-reply");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "store-failure");
        for (String fault : cases) {
            if (!fault.endsWith("-reply")) {
                assertThat(output).contains("java.sql.SQLException: FG6B_" + fault);
            }
        }
    }

    // 【補足】FG6d: キャンセルは「物理的に処理が止まったことを確認してから」確定させることを検証する
    // （準備済み・実行中・状態取得不能・キャンセル応答喪失の各局面）。
    @Test
    @Timeout(180)
    void cancellationRequiresPhysicalSettlementOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6d requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6d requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        List<String> cases = List.of("prepared", "running", "status-unavailable", "cancel-reply");
        String selected = System.getProperty("qwen.fg6d.case");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "cancellation");
    }

    // 【補足】FG6e: SSE（Server-Sent Events）でイベントを見ていたクライアントが切断・再接続しても、
    // 取りこぼしなく再開でき、ツールが再実行されないことを検証する。
    @Test
    @Timeout(180)
    void disconnectedObserversResumeWithoutReplayingTheToolOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6e requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6e requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        runDriver(List.of("sse-gap"), "sse-gap");
    }

    // 【補足】FG6f: シェル出力の保存経路（出力パブリッシャーやワーカーの強制終了、受領記録の保存失敗・応答喪失）で
    // 障害が起きても、シェルコマンドが二重実行されないことを検証する。
    @Test
    @Timeout(180)
    @ExtendWith(OutputCaptureExtension.class)
    void shellOutputFailuresNeverReplayEffectsOnMySql(CapturedOutput output) throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6f requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6f requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        List<String> cases = List.of("publisher-kill", "worker-kill", "receipt-failure", "receipt-reply");
        String selected = System.getProperty("qwen.fg6f.case");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "shell-output");
        if (cases.contains("receipt-failure")) {
            assertThat(output).contains("java.sql.SQLException: FG6F_receipt-failure");
        }
    }

    // 【補足】FG6f provider: LLM プロバイダー呼び出し側の再試行（開始の再試行、生の契約データ、解放応答の喪失）でも
    // 契約（記録内容）が保たれ、受け入れ（admission）が正しく閉じられることを検証する。
    @Test
    @Timeout(180)
    void providerRetriesKeepContractsAndCloseAdmissionOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("FG6f provider requires -Dmysql.url").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("FG6f provider requires -Dmysql.user").isNotBlank();
        assertThat(System.getProperty("os.name").toLowerCase()).doesNotContain("windows");
        List<String> cases = List.of("start-retry", "raw-contract", "release-reply");
        String selected = System.getProperty("qwen.fg6f.provider.case");
        if (selected != null) {
            assertThat(cases).contains(selected);
            cases = List.of(selected);
        }
        runDriver(cases, "provider-control");
    }

    // 【補足】M4: 画像（png/jpeg/webp/gif）や PDF をツールで読んだ結果がモデルまで届くこと、無効化・欠落・サイズ超過時の扱い、
    // 応答喪失や Broker 再起動を挟んでも成立することを検証する。メディア対応バンドルが用意されている場合のみ実行
    // （@EnabledIfSystemProperty: 指定したシステムプロパティが条件に一致するときだけテストを有効にする JUnit の仕組み）。
    @Test
    @Timeout(300)
    @EnabledIfSystemProperty(named = "qwen.provider.media.bundle-ready", matches = "true")
    void providerMediaReachesModelAndSurvivesReplyLossAndBrokerRestartOnMySql() throws Exception {
        assertThat(System.getProperty("mysql.url")).as("M4 requires real MySQL").startsWith("jdbc:mysql:");
        assertThat(System.getProperty("mysql.user")).as("M4 requires -Dmysql.user").isNotBlank();
        runDriver(List.of("png", "jpeg", "webp", "gif", "native-pdf", "pdf-text", "pdf-render",
                "image-disabled", "image-missing", "pdf-too-large", "lost-start", "lost-execute"), "provider-media");
    }

    // 【補足】shell-unicode シナリオ用に、ツール出力の公開（tool publication）関連の Bean を Spring コンテキストへ手動登録する。
    // オブジェクトストアは本物（Aliyun OSS など）の代わりにメモリ上の Map で代用する。putIfAbsent は同じキーに異なる内容を
    // 書こうとすると例外にし、「一度書いた出力オブジェクトは不変」という前提が破られていないかも検出する。
    // ApplicationContextInitializer（application.initializers）から、コンテキストのリフレッシュ前に呼ばれる。
    private static void registerUnicodePublication(GenericApplicationContext context) {
        var objects = new ConcurrentHashMap<String, byte[]>();
        context.registerBean("unicodeObjects", ToolPublicationObjectStore.class, () -> new ToolPublicationObjectStore() {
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
            public void putIfAbsent(String key, byte[] bytes) {
                byte[] previous = objects.putIfAbsent(key, bytes.clone());
                if (previous != null && !java.util.Arrays.equals(previous, bytes)) {
                    throw new IllegalStateException("Immutable fixture object changed");
                }
            }
            @Override
            public InputStream open(String key) {
                byte[] bytes = objects.get(key);
                if (bytes == null) {
                    throw new IllegalStateException("Missing fixture object");
                }
                return new ByteArrayInputStream(bytes);
            }
            @Override
            public void validateConfiguration() {}
        });
        context.registerBean("unicodeGrants", ToolPublicationStore.class, () -> new ToolPublicationStore(
                context.getBean("managedJdbcTemplate", JdbcTemplate.class), context.getBean(PlatformTransactionManager.class),
                context.getBean(JdbcManagedSessionStore.class), context.getBean(ToolExecutionRepository.class),
                context.getBean(RuntimeBindingRepository.class),
                new ToolPublicationStore.Capacity(1024 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024, 4)));
        context.registerBean("unicodeData", ToolPublicationDataStore.class, () -> new ToolPublicationDataStore(
                context.getBean("managedJdbcTemplate", JdbcTemplate.class), context.getBean(PlatformTransactionManager.class),
                context.getBean(ToolPublicationStore.class), context.getBean(JdbcManagedSessionStore.class),
                context.getBean(ToolPublicationObjectStore.class), Duration.ofSeconds(30), Duration.ofSeconds(5),
                new ToolPublicationDataStore.VerificationBudget(1024 * 1024, Duration.ofMinutes(25))));
        context.registerBean("managedToolVerificationScheduler", ThreadPoolTaskScheduler.class, () -> {
            var scheduler = new ThreadPoolTaskScheduler();
            scheduler.setPoolSize(1);
            scheduler.setThreadNamePrefix("unicode-tool-verification-");
            return scheduler;
        }, definition -> ((AbstractBeanDefinition) definition).setDefaultCandidate(false));
        context.registerBean("unicodeVerifier", ToolPublicationVerifier.class,
                () -> new ToolPublicationVerifier(context.getBean(ToolPublicationDataStore.class), 2),
                definition -> definition.setDestroyMethodName("close"));
        context.registerBean("unicodePublicationController", ToolPublicationController.class, () -> {
            var properties = context.getBean(ManagedAgentProperties.class);
            properties.getToolPublication().setEntryConcurrency(4);
            return new ToolPublicationController(context.getBean(ToolPublicationStore.class),
                    context.getBean(ToolPublicationDataStore.class),
                    new ToolPublicationAdmissionStore(context.getBean("managedJdbcTemplate", JdbcTemplate.class),
                            context.getBean(PlatformTransactionManager.class), context.getBean(JdbcManagedSessionStore.class),
                            context.getBean(ToolPublicationDataStore.class)), properties);
        });
    }

    // 【補足】Broker 内部の RuntimeTransport をリフレクションで取り出し、java.lang.reflect.Proxy（動的プロキシ）で包み直す。
    // 指定セッションの execute() の結果だけ、gate（CompletableFuture）が完了するまで返さないようにする。
    // FG6a の "status" ケースで「実行は終わったが結果がまだ届かない」状態を作り、状態問い合わせの応答喪失を検証するために使う。
    // ドライバーが gateServer の /release を叩くと gate が完了し、結果が流れ始める。
    static void holdExecutionResults(EmbeddedRuntimeBroker broker, String harnessSessionId,
            CompletableFuture<Void> gate) {
        Object service = ReflectionTestUtils.getField(broker, "service");
        Object dispatcher = ReflectionTestUtils.getField(service, "executionDispatcher");
        RuntimeTransport transport = (RuntimeTransport) ReflectionTestUtils.getField(dispatcher, "transport");
        RuntimeTransport gated = (RuntimeTransport) Proxy.newProxyInstance(RuntimeTransport.class.getClassLoader(),
                new Class<?>[] {RuntimeTransport.class}, (proxy, method, args) -> {
                    Object result = method.invoke(transport, args);
                    if (method.getName().equals("execute")
                            && ((RuntimeSession) args[1]).getHarnessSessionId().equals(harnessSessionId)) {
                        return ((CompletionStage<?>) result).thenCombine(gate, (value, ignored) -> value);
                    }
                    return result;
                });
        ReflectionTestUtils.setField(dispatcher, "transport", gated);
    }

    // 【補足】全テスト共通の本体。処理の流れ:
    //   1. driverName からシナリオ種別のフラグを決める（faults は障害注入系のシナリオ全般）。
    //   2. 必要ならワーカーを差し替えるラッパー（fixture-worker.mjs）を書き出す（遅延注入やファイル読み取りゲート）。
    //   3. ケースごとにワークスペースのディレクトリを作り、Spring の起動引数（DB、Broker、マウント設定）を組み立てて起動する。
    //   4. DB に Workspace・アクセス権・セッションを直接作成し、ドライバー用の設定 JSON（driver.json）を書く。
    //   5. ゲート用 HTTP サーバーとシナリオ別のプローブ（Hosted*Probe）を用意し、Node のドライバーを起動して終了を待つ。
    //   6. ドライバー出力の成功マーカー（HOSTED_..._OK）と、DB・ファイルシステム上の結果をシナリオごとに検証する。
    //   7. 通常シナリオでは Broker を閉じてワーカーが終了したことを確認し、保持されたシェル出力を別プロセスで読み直す。
    //   8. finally でゲート・プローブ・注入した MySQL トリガーを必ず片付ける。
    private void runDriver(List<String> cases, String driverName) throws Exception {
        boolean latency = driverName.equals("latency");
        boolean unicode = driverName.equals("shell-unicode");
        boolean operatorRecovery = driverName.equals("operator-recovery");
        boolean faults = !driverName.equals("workspace-tool-turn") && !latency && !unicode && !operatorRecovery;
        boolean storeFaults = driverName.equals("store-failure");
        boolean cancellations = driverName.equals("cancellation");
        boolean sseGaps = driverName.equals("sse-gap");
        boolean shellOutput = driverName.equals("shell-output");
        boolean providerControl = driverName.equals("provider-control");
        boolean providerMedia = driverName.equals("provider-media");
        Path cli = Path.of(System.getProperty("qwen.cli.entry", "../../dist/cli.js")).toAbsolutePath().normalize();
        assertThat(cli).isRegularFile();
        String node = System.getProperty("node.executable");
        assertThat(node).as("Pass -Dnode.executable with an absolute Node.js 22+ path").isNotBlank();
        temporary = temporary.toRealPath();
        Files.createDirectory(temporary.resolve("runtime"));
        if (operatorRecovery) {
            Files.setPosixFilePermissions(temporary.resolve("runtime"),
                    PosixFilePermissions.fromString("rwx------"));
        }
        Path fallbackWorkspace = operatorRecovery
                ? Files.createDirectory(temporary.resolve("legacy-workspace")) : temporary;
        Path root = cli.getParent().getParent();
        Path worker = cli;
        int runtimeProvisioningDelayMs = 15_000;
        // 【補足】latency では起動前に 15 秒待つ処理を、cancellation/sse-gap ではファイル読み取りを一時停止できるゲート
        // （hosted-file-read-gate.mjs）を先に読み込んでから、本物の CLI を import するラッパーをワーカーとして使う。
        // process.argv[1] を CLI のパスに書き換えるのは、CLI が自分の起動パスを参照するため。
        if (latency || cancellations || sseGaps) {
            worker = temporary.resolve("fixture-worker.mjs");
            ObjectMapper mapper = new ObjectMapper();
            String setup = latency ? "await new Promise(resolve => setTimeout(resolve, "
                    + runtimeProvisioningDelayMs + "));\n" : "await import("
                    + mapper.writeValueAsString(root.resolve("integration-tests/helpers/hosted-file-read-gate.mjs")
                            .toUri().toString()) + ");\n";
            Files.writeString(worker, setup + "process.argv[1] = "
                    + mapper.writeValueAsString(cli.toString()) + ";\nawait import("
                    + mapper.writeValueAsString(cli.toUri().toString()) + ");\n");
        }
        String tenant = UUID.randomUUID().toString();
        List<Path> workspaces = new ArrayList<>();
        for (String name : cases) {
            workspaces.add(Files.createDirectory(temporary.resolve(name)));
        }
        // 【補足】Spring Boot の起動引数。--server.port=0 で空きポートを使い、-Dmysql.url がなければ H2 の MySQL 互換モードを使う。
        // harness.enabled=false（Harness は Node 側のワーカーが担う）、runtime-broker.* で組み込み Broker と Node ワーカーの
        // 起動方法を設定する。credential-key はテスト用の固定鍵（32 バイトの 0）。
        boolean mysql = System.getProperty("mysql.url") != null;
        var arguments = new ArrayList<>(List.of(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + System.getProperty("mysql.url",
                        "jdbc:h2:mem:hosted-tools;MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE"),
                "--spring.datasource.driver-class-name=" + (mysql ? "com.mysql.cj.jdbc.Driver" : "org.h2.Driver"),
                "--spring.datasource.username=" + System.getProperty("mysql.user", "sa"),
                "--spring.datasource.password=" + System.getProperty("mysql.password", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=sha256:" + "a".repeat(64),
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=hosted-tools-broker-token",
                "--qwen.managed-agent.runtime-broker.durable-local-process=" + operatorRecovery,
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + fallbackWorkspace,
                "--qwen.managed-agent.runtime-broker.state-directory=" + temporary.resolve("runtime"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + worker));
        if (operatorRecovery) {
            arguments.add("--qwen.managed-agent.runtime-broker.previous-credential-keys["
                    + HostedOperatorRecoveryProbe.RECOVERY_KEY_ID + "]=" + HostedOperatorRecoveryProbe.RECOVERY_KEY);
        }
        // 【補足】ケースごとのワークスペースを Broker のマウント設定（tenant-id・storage-id・実ディレクトリ）として登録する。
        // セッションの作業ディレクトリはその下の child/ にする。
        for (int index = 0; index < workspaces.size(); index++) {
            String prefix = "--qwen.managed-agent.runtime-broker.workspace-mounts[" + index + "].";
            arguments.add(prefix + "tenant-id=" + tenant);
            arguments.add(prefix + "storage-id=storage-" + index);
            arguments.add(prefix + "root=" + workspaces.get(index));
            Files.createDirectory(workspaces.get(index).resolve("child"));
            // Give initialized roots an unambiguous birth time without a timing-dependent sleep.
            // 時間に依存する sleep を使わず、初期化済みの各ルートに明確な作成時刻を与える。
            Files.setLastModifiedTime(workspaces.get(index), FileTime.fromMillis(1));
        }
        // 【補足】物理的なワークスペース識別（WorkspaceStorageGuard）による復旧検証は Linux/macOS でのみ有効にする。
        boolean verifiedRecovery = List.of("Linux", "Mac OS X").contains(System.getProperty("os.name"));
        arguments.add("--qwen.managed-agent.runtime-broker.verified-workspace-recovery-enabled=" + verifiedRecovery);
        var application = new SpringApplicationBuilder(ManagedAgentServerApplication.class);
        if (unicode) {
            application.initializers(context -> registerUnicodePublication((GenericApplicationContext) context));
        }
        if (sseGaps) {
            // Keep SQL polling outside the 10s receive window to require live hub delivery.
            // 10 秒の受信枠内では SQL ポーリングを行わず、ライブハブからの配送でのみ受信できるようにする。
            arguments.add("--qwen.managed-agent.events.poll-interval=60s");
            arguments.add("--qwen.managed-agent.events.heartbeat-interval=60s");
            application.initializers(context -> context.getBeanFactory().registerSingleton(
                    "fg6eAuthentication", HostedGateTestSupport.authentication(tenant, "fg6e-fixture")));
        }
        try (var spring = (ServletWebServerApplicationContext) application.run(arguments.toArray(String[]::new))) {
            JdbcTemplate jdbc = spring.getBean("managedJdbcTemplate", JdbcTemplate.class);
            if (unicode) {
                spring.getBean(ManagedAgentProperties.class).getToolPublication()
                        .setServiceBaseUrl("http://127.0.0.1:" + spring.getWebServer().getPort());
            }
            // 【補足】障害ゲートでは、実際にどの DB 製品・バージョンで検証したかをログに残す（証跡として使う）。
            if (faults) {
                var metadata = jdbc.queryForMap("SELECT VERSION() AS version, @@version_comment AS engine");
                System.out.println((providerMedia ? "M4_DATABASE " : shellOutput || providerControl ? "FG6F_DATABASE " : sseGaps ? "FG6E_DATABASE " : cancellations ? "FG6D_DATABASE " : storeFaults ? "FG6B_DATABASE " : "FG6A_DATABASE ") + metadata);
                try (var connection = jdbc.getDataSource().getConnection()) {
                    String product = connection.getMetaData().getDatabaseProductName();
                    if (providerMedia) {
                        assertThat(product).isEqualToIgnoringCase("MySQL");
                    } else {
                        assertThat(product).containsAnyOf("MySQL", "MariaDB");
                    }
                }
            }
            // 【補足】ケースごとに Workspace 行・アクセス権（actor を OPERATOR に）・セッションを作る。
            // ツールプロファイルはシナリオで決まる: hosted-workspace-files/1 はファイル操作のみ、
            // hosted-workspace-shell/1 はシェル実行も可能。operator-recovery では同じワークスペースに 2 つ目のセッションも作る。
            // 作ったセッション情報（Map）はそのまま driver.json の sessions としてドライバーに渡す。
            ManagedAgentStore store = spring.getBean(ManagedAgentStore.class);
            var sessions = new ArrayList<Map<String, Object>>();
            for (int index = 0; index < workspaces.size(); index++) {
                String workspaceId = "workspace-" + index;
                jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation,"
                        + " storage_id, display_name, config_ref, policy_ref, state) VALUES (?, ?, 1, ?,"
                        + " 'Workspace', ?, ?, 'ACTIVE')", tenant, workspaceId, "storage-" + index,
                        WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
                jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                        + " VALUES (?, ?, ?, 'OPERATOR')", tenant, workspaceId, "actor".getBytes(StandardCharsets.UTF_8));
                var created = store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor")
                        .idempotencyKey("create-" + index)
                        .requestDigest("sha256:" + "a".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection(workspaceId, "child"))
                        .build());
                String profile = operatorRecovery ? (index < 2 ? "hosted-workspace-shell/1" : "hosted-workspace-files/1")
                        : !unicode && !shellOutput && (faults || index < 2) ? "hosted-workspace-files/1" : "hosted-workspace-shell/1";
                String secondary = operatorRecovery ? store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId(tenant)
                        .actorId("actor")
                        .idempotencyKey("secondary-" + index)
                        .requestDigest("sha256:" + "a".repeat(64))
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection(workspaceId, "child"))
                        .build()).sessionId() : "";
                sessions.add(Map.of("sessionId", created.sessionId(), "workspaceId", workspaceId,
                        "toolProfile", profile, "secondarySessionId", secondary,
                        "directory", workspaces.get(index).resolve("child").toString(), "fault", cases.get(index)));
                if (faults) {
                    Files.writeString(workspaces.get(index).resolve("child/proof.txt"), "x");
                }
            }
            if (verifiedRecovery) {
                var guard = spring.getBean(WorkspaceStorageGuard.class);
                for (int index = 0; index < workspaces.size(); index++) {
                    guard.register(tenant, "storage-" + index, UUID.randomUUID().toString());
                }
            }
            System.out.println("W1_PHYSICAL_GUARD=" + verifiedRecovery);
            // 【補足】通常シナリオでは、最初のワークスペースを共有する 2 つ目のセッションも作り、同じワークスペースを
            // 複数セッションで使えることを検証する。
            String secondarySessionId = faults || latency ? "" : store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                    .tenantId(tenant)
                    .actorId("actor")
                    .idempotencyKey("create-secondary")
                    .requestDigest("sha256:" + "a".repeat(64))
                    .agentId("qwen-code")
                    .selection(new WorkspaceSelection(sessions.getFirst().get("workspaceId").toString(), "child"))
                    .build()).sessionId();
            Path config = temporary.resolve("driver.json");
            Path resultFile = temporary.resolve("shell-output.json");
            EmbeddedRuntimeBroker broker = spring.getBean(EmbeddedRuntimeBroker.class);
            CompletableFuture<Void> statusGate = new CompletableFuture<>();
            // 【補足】ドライバー（Node 側）から Java 側の操作を引き起こすための小さな HTTP サーバー（JDK 組み込みの HttpServer）。
            // /release は statusGate を完了させる。各プローブも /cold-load などのエンドポイントをここに追加する。
            HttpServer gateServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            gateServer.createContext("/release", exchange -> {
                statusGate.complete(null);
                exchange.sendResponseHeaders(204, -1);
                exchange.close();
            });
            if (faults && cases.contains("status")) {
                String statusSession = sessions.get(cases.indexOf("status")).get("sessionId").toString();
                holdExecutionResults(broker, statusSession, statusGate);
            }
            // 【補足】シナリオ別のプローブ（Hosted*Probe）。ドライバーからの要求に応じて Java 側で状態を観測・操作し、
            // 最後に assertReport() で結果を検証する。該当しないシナリオでは null（try-with-resources は null を無視する）。
            HostedCancellationProbe cancellationProbe = cancellations
                    ? new HostedCancellationProbe(jdbc, tenant, sessions, broker, gateServer) : null;
            HostedSseGapProbe sseProbe = sseGaps ? new HostedSseGapProbe(jdbc, tenant, sessions.getFirst(), broker,
                    store, spring.getBean(HarnessEventProjector.class), gateServer) : null;
            HostedShellOutputProbe shellProbe = shellOutput
                    ? new HostedShellOutputProbe(jdbc, tenant, sessions, broker, gateServer) : null;
            HostedProviderControlProbe providerProbe = providerControl
                    ? new HostedProviderControlProbe(jdbc, tenant, sessions, broker, gateServer) : null;
            HostedProviderMediaProbe mediaProbe = providerMedia
                    ? new HostedProviderMediaProbe(jdbc, tenant, sessions, broker, gateServer,
                            () -> {
                                spring.close();
                                return (ServletWebServerApplicationContext) application.run(
                                        arguments.toArray(String[]::new));
                            }) : null;
            HostedWorkspaceColdLoadProbe coldLoadProbe = new HostedWorkspaceColdLoadProbe(jdbc, tenant, sessions,
                    "http://127.0.0.1:" + spring.getWebServer().getPort(), gateServer);
            HostedOperatorRecoveryProbe operatorProbe = operatorRecovery
                    ? new HostedOperatorRecoveryProbe(spring, sessions, temporary.resolve("runtime"), gateServer) : null;
            gateServer.start();
            List<String> triggers = new ArrayList<>();
            // 【補足】Java 9 以降の try-with-resources は既存の変数を並べられる。ブロックを抜けると各プローブの close() が呼ばれる。
            try (shellProbe; providerProbe; mediaProbe; coldLoadProbe; operatorProbe) {
                if (storeFaults || shellOutput) {
                    for (Map<String, Object> session : sessions) {
                        if (shellOutput ? session.get("fault").equals("receipt-failure")
                                : !session.get("fault").toString().endsWith("-reply")) {
                            String trigger = (shellOutput ? "fg6f_" : "fg6b_") + UUID.randomUUID().toString().replace("-", "");
                            triggers.add(trigger);
                            createStoreFaultTrigger(jdbc, tenant, session, trigger);
                        }
                    }
                }
                // 【補足】ドライバーに渡す設定（driver.json）を書く。storeUrl/brokerUrl は Spring の実ポート、
                // coldLoadUrl/statusGateUrl はゲートサーバーのエンドポイント。
                String database;
                try (var connection = jdbc.getDataSource().getConnection()) {
                    database = connection.getMetaData().getDatabaseProductName() + " "
                            + connection.getMetaData().getDatabaseProductVersion();
                }
                new ObjectMapper().writeValue(config.toFile(), Map.of("tenantId", tenant, "sessions", sessions,
                        "database", database, "runtimeProvisioningDelayMs", runtimeProvisioningDelayMs,
                        "secondarySessionId", secondarySessionId,
                        "resultFile", resultFile.toString(),
                        "storeUrl", "http://127.0.0.1:" + spring.getWebServer().getPort(),
                        "brokerUrl", "http://127.0.0.1:" + spring.getWebServer().getPort(),
                        "coldLoadUrl", "http://127.0.0.1:" + gateServer.getAddress().getPort() + "/cold-load",
                        "statusGateUrl", "http://127.0.0.1:" + gateServer.getAddress().getPort() + "/release"));
                // 【補足】Node のドライバーを tsx（TypeScript をそのまま実行するローダー）で起動し、出力を driver.log に保存する。
                // タイムアウト内に終了コード 0 で終わり、シナリオに応じた成功マーカーを出力していることを確認する。
                Path log = temporary.resolve("driver.log");
                Process driver = new ProcessBuilder(node, "--import", "tsx",
                        "integration-tests/helpers/hosted-" + driverName + "-driver.ts", config.toString())
                        .directory(root.toFile()).redirectErrorStream(true).redirectOutput(log.toFile()).start();
                try {
                    assertThat(driver.waitFor(providerMedia ? 240 : faults || latency ? 130 : 270, TimeUnit.SECONDS)).as("Driver timeout: %s", Files.readString(log)).isTrue();
                    assertThat(driver.exitValue()).as("Driver output: %s", Files.readString(log)).isZero();
                    System.out.println(Files.readString(log));
                    assertThat(Files.readString(log)).contains(unicode ? "HOSTED_SHELL_UNICODE_OK: " + String.join(",", cases)
                            : operatorRecovery ? "HOSTED_OPERATOR_RECOVERY_OK" : latency ? "HOSTED_LATENCY_OK"
                            : providerMedia ? "HOSTED_PROVIDER_MEDIA_OK"
                            : providerControl ? "HOSTED_PROVIDER_FAULTS_OK"
                            : shellOutput ? "HOSTED_SHELL_OUTPUT_FAULTS_OK"
                            : sseGaps ? "HOSTED_SSE_GAP_OK"
                            : cancellations ? "HOSTED_CANCELLATION_OK"
                            : storeFaults ? "HOSTED_STORE_FAILURES_OK"
                            : faults ? "HOSTED_REPLY_LOSS_OK" : "HOSTED_WORKSPACE_TOOLS_OK");
                    JsonNode reports = faults ? new ObjectMapper().readTree(
                            Files.readString(temporary.resolve("driver.json.results"))) : null;
                    if (faults && cases.contains("status")) {
                        assertThat(statusGate.isDone()).isTrue();
                    }
                    // 【補足】ケースごとの結果検証。シナリオ種別で分岐し、ファイル内容（副作用の回数）や
                    // ma_tool_execution（ツール実行の台帳）・ma_session_journal_tx（ジャーナル）を確認する。
                    // 最後の proof.txt の不存在チェックは、ツールが child/ の外（ワークスペース直下）に書いていないことの確認。
                    for (int index = 0; index < workspaces.size(); index++) {
                        Path workspace = workspaces.get(index);
                        if (operatorRecovery) {
                            continue;
                        }
                        if (providerMedia) {
                            mediaProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (unicode) {
                            assertThat(workspace.resolve("child/invalid.txt")).doesNotExist();
                            assertThat(workspace.resolve("child/sibling.txt")).doesNotExist();
                            assertThat(Files.readString(workspace.resolve("child/unicode-ok.txt")))
                                    .isEqualTo("中文😀é\\ud800");
                            assertThat(Files.readString(workspace.resolve("child/unicode-secondary-ok.txt")))
                                    .isEqualTo("中文😀é\\ud800");
                            for (String sessionId : List.of(sessions.get(index).get("sessionId").toString(), secondarySessionId)) {
                                var publications = jdbc.queryForList("SELECT state, producer_phase,"
                                        + " CASE WHEN is_accepted_complete THEN 1 ELSE 0 END AS complete"
                                        + " FROM ma_output_capture WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
                                if (cases.contains("o2")) {
                                    assertThat(publications).hasSize(1);
                                    var publication = publications.getFirst();
                                    assertThat(publication.get("state")).isIn("OPEN", "FENCED");
                                    assertThat(publication.get("producer_phase")).isEqualTo("REFERENCED");
                                    assertThat(((Number) publication.get("complete")).intValue()).isEqualTo(1);
                                } else {
                                    assertThat(publications).isEmpty();
                                }
                                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                                        + " WHERE harness_session_id = ?", Integer.class, sessionId)).isEqualTo(1);
                                var execution = jdbc.queryForMap("SELECT dispatch_generation, execution_state, execution_status"
                                        + " FROM ma_tool_execution WHERE harness_session_id = ?", sessionId);
                                assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(1);
                                assertThat(execution.get("execution_state")).isEqualTo("SETTLED");
                                assertThat(execution.get("execution_status")).isEqualTo("success");
                            }
                        } else if (providerControl) {
                            providerProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (latency) {
                            boolean tool = cases.get(index).equals("tool");
                            if (tool) {
                                assertThat(Files.readString(workspace.resolve("child/proof.txt"))).isEqualTo("latency-proof");
                            } else {
                                assertThat(workspace.resolve("child/proof.txt")).doesNotExist();
                            }
                            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                                    + " WHERE harness_session_id = ?", Integer.class, sessions.get(index).get("sessionId")))
                                    .isEqualTo(tool ? 1 : 0);
                            if (tool) {
                                var execution = jdbc.queryForMap("SELECT dispatch_generation, execution_status"
                                        + " FROM ma_tool_execution WHERE harness_session_id = ?", sessions.get(index).get("sessionId"));
                                assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(1);
                                assertThat(execution.get("execution_status")).isEqualTo("success");
                            }
                            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                                    + " WHERE tenant_id = ? AND session_id = ? AND operation = 'settleTurn'",
                                    Integer.class, tenant, sessions.get(index).get("sessionId"))).isEqualTo(1);
                        } else if (shellOutput) {
                            shellProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (sseGaps) {
                            sseProbe.assertReport(reports.get(index));
                        } else if (cancellations) {
                            cancellationProbe.assertReport(sessions.get(index), reports.get(index));
                        } else if (faults) {
                            assertFaultLedger(jdbc, tenant, sessions.get(index), index, reports.get(index), storeFaults);
                        } else if (index < 2) {
                            assertThat(Files.readString(workspace.resolve("child/proof.txt"))).isEqualTo("after");
                        } else if (index == 2) {
                            assertThat(Files.readString(workspace.resolve("child/shell-reloaded.txt"))).isEqualTo("xx");
                            assertThat(workspace.resolve("shell-reloaded.txt")).doesNotExist();
                            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution"
                                    + " WHERE harness_session_id = ?", Integer.class, sessions.get(index).get("sessionId")))
                                    .isEqualTo(3);
                        }
                        assertThat(workspace.resolve("proof.txt")).doesNotExist();
                    }
                } finally {
                    // 【補足】ドライバーとその子孫プロセスを必ず終了させ、後続のテストにプロセスが残らないようにする。
                    driver.descendants().forEach(process -> process.destroyForcibly());
                    if (driver.isAlive()) {
                        driver.destroyForcibly();
                    }
                }
                // 【補足】通常シナリオの追加検証: Broker が起動したワーカー（出力の生産者 producer）とその子孫をリフレクションで集め、
                // broker.close() 後にすべて終了したことを確認する。その後、保持されたシェル出力を別プロセス
                // （hosted-shell-result-reader.ts）で読み直し、ワーカーが消えた後も出力が読めることを確かめる。
                if (!faults && !latency && !unicode && !operatorRecovery) {
                    Object service = ReflectionTestUtils.getField(broker, "service");
                    Object provisioner = ReflectionTestUtils.getField(service, "provisioner");
                    Object local = ReflectionTestUtils.getField(provisioner, "delegate");
                    var runtimes = new ArrayList<Object>(
                            ((Map<?, ?>) ReflectionTestUtils.getField(local, "owned")).values());
                    runtimes.addAll((Set<?>) ReflectionTestUtils.getField(local, "starting"));
                    var producers = new HashSet<ProcessHandle>();
                    // Other Hosted fixtures can retain workers in the same JVM.
                    // 同じ JVM で別の Hosted テスト用構成のワーカーが残っていることがある。
                    for (Object value : runtimes) {
                        Process process = (Process) ReflectionTestUtils.getField(value, "process");
                        producers.add(process.toHandle());
                        producers.addAll(process.descendants().toList());
                    }
                    assertThat(producers).as("Runtime producers before Broker shutdown").isNotEmpty();
                    broker.close();
                    for (ProcessHandle producer : producers) {
                        HostedProcessLiveness.awaitStopped(producer, Duration.ofSeconds(10), "Producer before retained read");
                    }
                    System.out.println("HOSTED_SHELL_PRODUCERS_EXITED: " + producers.size());
                    Path readerLog = temporary.resolve("reader.log");
                    Process reader = new ProcessBuilder(node, "--import", "tsx",
                            "integration-tests/helpers/hosted-shell-result-reader.ts", resultFile.toString())
                            .directory(root.toFile()).redirectErrorStream(true).redirectOutput(readerLog.toFile()).start();
                    try {
                        assertThat(reader.waitFor(60, TimeUnit.SECONDS)).as("Reader timeout: %s", Files.readString(readerLog)).isTrue();
                        assertThat(reader.exitValue()).as("Reader output: %s", Files.readString(readerLog)).isZero();
                        assertThat(Files.readString(readerLog)).contains("HOSTED_SHELL_RETAINED_OUTPUT_OK");
                    } finally {
                        if (reader.isAlive()) {
                            reader.destroyForcibly();
                        }
                    }
                }
            } finally {
                statusGate.complete(null);
                gateServer.stop(0);
                if (cancellationProbe != null) {
                    cancellationProbe.close();
                }
                // Interrupt parked streams before Spring closes the executor and waits out the 60s poll.
                // Spring が実行器を閉じて 60 秒のポーリングを待つ前に、待機中のストリームを中断する。
                if (sseGaps) {
                    spring.getBean(ExecutorService.class).shutdownNow();
                }
                if (sseProbe != null) {
                    sseProbe.close();
                }
                // 【補足】注入した MySQL トリガーはテスト後も DB に残るため必ず削除する。1 つの削除に失敗しても
                // 残りの削除を続け、最初の例外に後続の例外を suppressed として添えてまとめて投げる。
                RuntimeException cleanupFailure = null;
                for (String trigger : triggers) {
                    try {
                        jdbc.execute("DROP TRIGGER IF EXISTS " + trigger);
                    } catch (RuntimeException cause) {
                        if (cleanupFailure == null) {
                            cleanupFailure = cause;
                        } else {
                            cleanupFailure.addSuppressed(cause);
                        }
                    }
                }
                if (cleanupFailure != null) {
                    throw cleanupFailure;
                }
            }
        }
    }

    // 【補足】FG6a/FG6b の結果検証。ケース（fault）ごとに次を確認する:
    //   - 物理的な副作用: proof.txt が "xx"（ツールが 1 回だけ実行され "x" に追記）か "x"（未実行）か
    //   - ma_tool_execution の予約行の数と内容（ID 類がドライバーの報告と一致、dispatch_generation が 1 or 0、状態 SETTLED 等）
    //   - ma_runtime_session のメンバーシップ（execution_storage_id）と状態（READY/RELEASED）
    // 「応答が失われても副作用は最大 1 回、記録は報告と一致」が要点。
    private void assertFaultLedger(JdbcTemplate jdbc, String tenant, Map<String, Object> session, int index,
            JsonNode report, boolean storeFaults) throws Exception {
        String fault = session.get("fault").toString();
        boolean started = storeFaults ? fault.startsWith("result-") || fault.equals("turn-reply")
                : !List.of("acquire", "prepare-twice", "cancel").contains(fault);
        assertThat(Files.readString(Path.of(session.get("directory").toString()).resolve("proof.txt")))
                .as(fault + " physical effect").isEqualTo(started ? "xx" : "x");
        List<Map<String, Object>> executions = jdbc.queryForList("SELECT execution_call_id, idempotency_key,"
                + " binding_id, runtime_generation, runtime_session_id, dispatch_generation, execution_state, execution_status"
                + " FROM ma_tool_execution WHERE harness_session_id = ?", session.get("sessionId"));
        assertThat(executions).as(fault + " reservations").hasSize(List.of("acquire", "arguments").contains(fault) ? 0 : 1);
        for (Map<String, Object> execution : executions) {
            assertThat(execution.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
            assertThat(execution.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
            assertThat(execution.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
            assertThat(((Number) execution.get("dispatch_generation")).longValue()).isEqualTo(started ? 1 : 0);
            assertThat(execution.get("execution_state")).isEqualTo(fault.equals("prepare-twice") ? "PREPARED" : "SETTLED");
            if (started) {
                assertThat(execution.get("execution_status")).isEqualTo("success");
            }
        }
        String storageId = "storage-" + index;
        String physical = jdbc.queryForObject("SELECT physical_id FROM ma_storage"
                + " WHERE tenant_id = ? AND storage_id = ?", String.class,
                tenant, storageId);
        assertThat(physical).isNotBlank();
        Map<String, Object> member = jdbc.queryForMap("SELECT binding_id, runtime_generation, runtime_session_id,"
                + " session_state, execution_storage_id, is_rewind_pending FROM ma_runtime_session"
                + " WHERE tenant_id = ? AND harness_session_id = ? AND runtime_session_id = ?",
                tenant, session.get("sessionId"), report.path("promptId").asText());
        boolean released = storeFaults ? fault.equals("turn-reply")
                : List.of("prepare", "start", "release", "release-before-forward").contains(fault);
        // #13800: a turn that recovery-blocks no longer parks its mount
        // forever — its handback clears membership once nothing is
        // unproven (every execution SETTLED, no control in flight) and the
        // Runtime Session stays READY for the fleet. The one family whose
        // work genuinely never settles here — the PREPARED prepare-twice
        // execution — retains its original membership until its outcome
        // is known. A settled turn's owed release is paid by the detach's
        // terminal drain (#16484), so release-before-forward ends RELEASED
        // like release; only the never-settled turns above stay READY.
        // #13800。復旧不能で保留されたターンがマウントをいつまでも保持することはなくなった。
        // すべての実行が SETTLED となり、処理中の制御もなく、未確認の作業がなくなった時点で、返却処理は
        // メンバーシップを解除する。Runtime Session はフリートで使える READY のままになる。
        // ここで実際に作業が確定しないのは PREPARED の prepare-twice 実行だけで、その結果が分かるまで元
        // のメンバーシップを保つ。確定済みターンに残った解放はデタッチの終端ドレインが処理する
        // （#16484）。そのため release-before-forward は release と同じく RELEASED で終わり、READY
        // に残るのは前述の未確定ターンだけである。
        boolean retained = !storeFaults && fault.equals("prepare-twice");
        assertThat(member.get("execution_storage_id")).as(fault + " execution membership")
                .isEqualTo(retained ? physical : null);
        assertThat(member.get("is_rewind_pending")).isEqualTo(false);
        if (retained) {
            assertThat(member.get("binding_id")).isEqualTo(executions.getFirst().get("binding_id"));
            assertThat(member.get("runtime_generation")).isEqualTo(executions.getFirst().get("runtime_generation"));
        }
        assertThat(member.get("session_state")).as(fault + " owner state").isEqualTo(released ? "RELEASED" : "READY");
        if (storeFaults) {
            assertStoreJournal(jdbc, tenant, session, report);
        }
    }

    // 【補足】MySQL の BEFORE INSERT トリガーで、特定のセッション・特定の操作の INSERT だけを SIGNAL SQLSTATE '45000'
    // （ユーザー定義エラー）で失敗させる。アプリのコードを変えずにストア障害を注入するための仕組み。
    // fault ごとに対象テーブルと条件（操作名やレコード内容、チェックポイントのフェーズ）を変える。
    // SQL を文字列連結で組み立てるため、事前に tenant/sessionId が UUID 形式であることを確認して SQL インジェクションを防ぐ。
    private void createStoreFaultTrigger(JdbcTemplate jdbc, String tenant, Map<String, Object> session,
            String trigger) {
        String fault = session.get("fault").toString();
        String table = fault.equals("arguments") ? "ma_resource" : "ma_session_journal_tx";
        String condition = switch (fault) {
            case "arguments" -> "NEW.kind = 'managed-tool-input'";
            case "receipt-failure" -> "NEW.operation = 'recordToolResult'"
                    + " AND LOCATE('\"kind\":\"tool.receipt\"', CONVERT(NEW.record_bytes USING utf8mb4)) > 0";
            case "intent" -> "NEW.operation = 'toolIntent'";
            case "result-message" -> "NEW.operation = 'commitMessage'"
                    + " AND LOCATE('\"role\":\"tool_result\"', CONVERT(NEW.record_bytes USING utf8mb4)) > 0";
            case "await-runtime", "result-checkpoint" -> "NEW.operation = 'commitCheckpoint' AND EXISTS (SELECT 1"
                    + " FROM ma_resource r WHERE r.tenant_id = NEW.tenant_id"
                    + " AND r.session_id = NEW.session_id AND r.resource_id = NEW.latest_checkpoint_resource_id"
                    + " AND r.kind = 'managed-checkpoint' AND JSON_UNQUOTE(JSON_EXTRACT("
                    + "CONVERT(r.inline_bytes USING utf8mb4), '$.continuation.phase')) = '"
                    + (fault.equals("await-runtime") ? "await_runtime" : "results_ready") + "')";
            default -> throw new IllegalArgumentException(fault);
        };
        assertThat(tenant).matches("[0-9a-f-]{36}");
        assertThat(session.get("sessionId").toString()).matches("[0-9a-f-]{36}");
        jdbc.execute("CREATE TRIGGER " + trigger + " BEFORE INSERT ON " + table + " FOR EACH ROW BEGIN IF"
                + " NEW.tenant_id = '" + tenant + "' AND NEW.session_id = '" + session.get("sessionId")
                + "' AND (" + condition + ") THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '"
                + (fault.equals("receipt-failure") ? "FG6F_" : "FG6B_") + fault + "'; END IF; END");
    }

    // 【補足】FG6b でジャーナルの整合性を詳しく検証する:
    //   1. 失敗させた対象トランザクションが、applied（"-reply" ケース＝書き込みは成功）なら 1 件、そうでなければ 0 件であること。
    //      applied の場合は ID・ダイジェスト・本文・リビジョン・シーケンスがドライバーの報告（target/receipt）と一致すること。
    //   2. 添付リソースがロールバック時は存在せず、成功時は SHA-256 まで一致すること。参照切れ（dangling）がないこと。
    //   3. ジャーナル全体をリビジョン順に走査し、リビジョン・シーケンスの連番、ハッシュチェーン（previous_commit_digest）、
    //      イベント ID の重複なしを確認し、セッションヘッド（ma_session_head）と一致すること。
    //   4. 最新チェックポイントのフェーズやイベント種別の件数が、どこで失敗させたかに応じた期待値になること。
    private void assertStoreJournal(JdbcTemplate jdbc, String tenant, Map<String, Object> session,
            JsonNode report) throws Exception {
        String sessionId = session.get("sessionId").toString();
        String fault = session.get("fault").toString();
        boolean applied = fault.endsWith("-reply");
        JsonNode target = report.path("target");
        assertThat(report.path("fault").asText()).isEqualTo(fault);
        assertThat(target.path("workspaceId").asText()).isEqualTo(session.get("workspaceId"));
        assertThat(target.path("resources").isArray()).isTrue();
        List<Map<String, Object>> committed = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? AND operation = ? AND command_id = ?",
                tenant, sessionId, target.path("operation").asText(), target.path("commandId").asText());
        assertThat(committed).as(fault + " target commit").hasSize(applied ? 1 : 0);
        assertThat(report.path("receipt").isMissingNode()).isEqualTo(!applied);
        if (applied) {
            Map<String, Object> transaction = committed.getFirst();
            JsonNode receipt = report.path("receipt");
            assertThat(transaction.get("transaction_id")).isEqualTo(target.path("transactionId").asText());
            assertThat(transaction.get("content_digest")).isEqualTo(target.path("contentDigest").asText());
            assertThat(transaction.get("record_digest")).isEqualTo(target.path("recordDigest").asText());
            assertThat(transaction.get("commit_digest")).isEqualTo(target.path("commitDigest").asText());
            assertThat((byte[]) transaction.get("record_bytes"))
                    .isEqualTo(Base64.getDecoder().decode(target.path("recordBytesBase64").asText()));
            assertThat(((Number) transaction.get("journal_revision")).longValue())
                    .isEqualTo(target.path("expectedJournalRevision").asLong() + 1)
                    .isEqualTo(receipt.path("journalRevision").asLong());
            assertThat(receipt.path("transactionId")).isEqualTo(target.path("transactionId"));
            assertThat(receipt.path("commandId")).isEqualTo(target.path("commandId"));
            assertThat(receipt.path("operation")).isEqualTo(target.path("operation"));
            assertThat(receipt.path("commitDigest")).isEqualTo(target.path("commitDigest"));
            assertThat(((Number) transaction.get("first_sequence")).longValue())
                    .isEqualTo(target.path("firstSequence").asLong()).isEqualTo(receipt.path("firstSequence").asLong());
            assertThat(((Number) transaction.get("last_sequence")).longValue())
                    .isEqualTo(target.path("lastSequence").asLong()).isEqualTo(receipt.path("committedSequence").asLong());
        }
        for (JsonNode resource : target.path("resources")) {
            // Led by the indexed session scope key, as in HostedGateTestSupport:
            // the raw tenant+session form scans the lane's accumulated ma_resource rows.
            // HostedGateTestSupport と同じく、インデックスのあるセッションスコープキーを先頭にする。
            // テナントとセッションをそのまま使うと、このレーンに蓄積した ma_resource の行を走査することに
            // なる。
            List<Map<String, Object>> stored = jdbc.queryForList("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                    tenant, sessionId, resource.path("resourceId").asText(), tenant, sessionId);
            if (!applied) {
                if (resource.has("bytesBase64")) {
                    assertThat(stored).as(fault + " rolled-back resource").isEmpty();
                }
                continue;
            }
            assertThat(stored).hasSize(1);
            Map<String, Object> row = stored.getFirst();
            assertThat(row.get("kind")).isEqualTo(resource.path("kind").asText());
            assertThat(row.get("sha256")).isEqualTo(resource.path("digest").asText());
            assertThat(((Number) row.get("schema_version")).intValue()).isEqualTo(resource.path("schemaVersion").asInt());
            byte[] bytes = (byte[]) row.get("inline_bytes");
            assertThat(bytes.length).isEqualTo(resource.path("byteLength").asInt());
            assertThat(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)))
                    .isEqualTo(resource.path("digest").asText());
            if (resource.has("bytesBase64")) {
                assertThat(bytes).isEqualTo(Base64.getDecoder().decode(resource.path("bytesBase64").asText()));
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref f"
                + " LEFT JOIN ma_resource r ON r.tenant_id = f.tenant_id AND r.session_id = f.session_id"
                + " AND r.resource_id = f.resource_id LEFT JOIN ma_session_journal_tx t"
                + " ON t.tenant_id = f.tenant_id AND t.session_id = f.session_id AND t.journal_revision = f.journal_revision"
                + " WHERE f.owner_kind = 'JOURNAL' AND f.tenant_id = ? AND f.session_id = ?"
                + " AND (r.resource_id IS NULL OR t.transaction_id IS NULL)",
                Integer.class, tenant, sessionId)).as(fault + " dangling resource references").isZero();
        assertThat(report.path("restoreTransactions").isArray()).isTrue();
        int restored = 0;
        for (JsonNode transaction : report.path("restoreTransactions")) {
            if (transaction.path("transactionId").equals(target.path("transactionId"))) {
                restored++;
                assertThat(transaction.path("recordBytesBase64")).isEqualTo(target.path("recordBytesBase64"));
                assertThat(transaction.path("recordDigest")).isEqualTo(target.path("recordDigest"));
            }
        }
        assertThat(restored).as(fault + " target restored exactly once").isEqualTo(applied ? 1 : 0);

        ObjectMapper mapper = new ObjectMapper();
        List<Map<String, Object>> journal = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision", tenant, sessionId);
        var transactionIds = new HashSet<String>();
        var eventIds = new HashSet<String>();
        List<JsonNode> events = new ArrayList<>();
        long revision = 0;
        long sequence = 0;
        Object digest = null;
        Object checkpointId = null;
        for (Map<String, Object> transaction : journal) {
            assertThat(((Number) transaction.get("journal_revision")).longValue()).isEqualTo(++revision);
            assertThat(transactionIds.add(transaction.get("transaction_id").toString())).isTrue();
            assertThat(transaction.get("previous_commit_digest")).isEqualTo(digest);
            byte[] bytes = (byte[]) transaction.get("record_bytes");
            assertThat(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)))
                    .isEqualTo(transaction.get("record_digest"));
            long firstSequence = sequence + 1;
            int count = 0;
            for (String line : new String(bytes, StandardCharsets.UTF_8).lines().toList()) {
                JsonNode record = mapper.readTree(line);
                if (!record.path("subtype").asText().equals("managed_session_event_v1")) {
                    continue;
                }
                JsonNode event = record.path("managedSession");
                assertThat(event.path("sequence").asLong()).isEqualTo(++sequence);
                assertThat(eventIds.add(event.path("eventId").asText())).as(fault + " duplicate event").isTrue();
                assertThat(event.path("sessionKey").path("sessionId").asText()).isEqualTo(sessionId);
                events.add(event);
                count++;
            }
            assertThat(((Number) transaction.get("event_count")).intValue()).isEqualTo(count);
            assertThat(((Number) transaction.get("first_sequence")).longValue()).isEqualTo(count == 0 ? sequence : firstSequence);
            assertThat(((Number) transaction.get("last_sequence")).longValue()).isEqualTo(sequence);
            digest = transaction.get("commit_digest");
            if (transaction.get("latest_checkpoint_resource_id") != null) {
                checkpointId = transaction.get("latest_checkpoint_resource_id");
            }
        }
        Map<String, Object> head = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?", tenant, sessionId);
        assertThat(((Number) head.get("journal_revision")).longValue()).isEqualTo(revision);
        assertThat(((Number) head.get("committed_sequence")).longValue()).isEqualTo(sequence);
        assertThat(head.get("last_commit_digest")).isEqualTo(digest);
        assertThat(head.get("latest_checkpoint_resource_id")).isEqualTo(checkpointId);
        byte[] checkpoint = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?", byte[].class,
                tenant, sessionId, checkpointId, tenant, sessionId);
        String phase = mapper.readTree(checkpoint).path("continuation").path("phase").asText();
        if (fault.startsWith("result-")) {
            assertThat(phase).isEqualTo("await_runtime");
        } else {
            assertThat(phase).isNotEqualTo("await_runtime");
        }
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("input.accepted")
                && event.path("payload").path("turnId").asText().equals(report.path("promptId").asText())).count()).isEqualTo(1);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("turn.settled")))
                .hasSize(fault.equals("turn-reply") ? 1 : 0);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("tool.intent")))
                .hasSize(List.of("arguments", "intent").contains(fault) ? 0 : 1);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("message.committed")
                && event.path("payload").path("role").asText().equals("tool_result")))
                .hasSize(List.of("result-checkpoint", "result-reply", "turn-reply").contains(fault) ? 1 : 0);
    }
}
