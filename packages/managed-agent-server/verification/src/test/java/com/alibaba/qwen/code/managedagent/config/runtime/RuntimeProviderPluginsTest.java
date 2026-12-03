package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.source.MapConfigurationPropertySource;

import javax.tools.ToolProvider;

import java.io.File;
import java.lang.reflect.InvocationTargetException;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: ランタイムプロバイダー（local-process / external-scratch / ssh-process / static など、
// エージェントの実行環境を起動する実装）が「プラグイン」として本当に取り外し可能であることを検証するテスト。
// プロバイダーは RuntimeProviderFactory の実装を ServiceLoader（META-INF/services による実装発見）で読み込む方式で、
// RuntimeProviderRegistry が種別名 → ファクトリーの対応を管理する。
// 検証のポイント:
//   1. 組み込みプロバイダーの JAR/クラスをクラスパスから外しても、アプリ本体は動き、外したものだけ
//      "Runtime provider is not installed" になる（本体がプロバイダーの具象クラスに直接依存していない）
//   2. contracts だけに依存して別途コンパイルした独立 JAR（テスト用 fixture）を後から足すだけで、
//      設定・プリフライト診断・Broker のライフサイクル（生成/close）に参加できる
// 隔離した ClassLoader で読み込んだクラスはテスト本体の型と別物になるため、多くの呼び出しをリフレクションで行っている。
class RuntimeProviderPluginsTest {
    private static final String FACTORY = "com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory";
    private static final String REGISTRY = RuntimeProviderRegistry.class.getName();
    private static final String PROPERTIES = ManagedAgentProperties.class.getName();
    @TempDir
    static Path directory;
    private static Path plugin;

    // 【補足】全テストの前に 1 回だけ、独立したプラグイン JAR を実行時にビルドする。
    // 手順:
    //   1. src/test/runtime-provider 配下の Java ソース（example.FixtureProvider / UnselectedProvider）を、
    //      JDK 内蔵コンパイラ（javax.tools.ToolProvider）で contracts モジュールのクラスだけをクラスパスにしてコンパイル
    //      （＝本体の内部実装に依存せず SPI だけで書けることの証明）
    //   2. 生成クラスを fixture-provider.jar に詰める
    //   3. META-INF/services/<RuntimeProviderFactory> に 2 つの実装クラス名を書き、ServiceLoader から発見できるようにする
    @BeforeAll
    static void buildIndependentPlugin() throws Exception {
        Path classes = Files.createDirectory(directory.resolve("classes"));
        var arguments = new ArrayList<>(List.of("--release", "21", "-classpath",
                Path.of("../contracts/target/classes").toAbsolutePath().toString(), "-d", classes.toString()));
        try (var sources = Files.walk(Path.of("src/test/runtime-provider"))) {
            sources.filter(path -> path.toString().endsWith(".java")).forEach(path -> arguments.add(path.toString()));
        }
        assertThat(ToolProvider.getSystemJavaCompiler().run(null, null, null, arguments.toArray(String[]::new)))
                .as("independent provider compiles against contracts only").isZero();
        plugin = directory.resolve("fixture-provider.jar");
        try (var jar = new JarOutputStream(Files.newOutputStream(plugin)); var files = Files.walk(classes)) {
            for (Path file : files.filter(Files::isRegularFile).toList()) {
                jar.putNextEntry(new JarEntry(classes.relativize(file).toString().replace(File.separatorChar, '/')));
                Files.copy(file, jar);
                jar.closeEntry();
            }
            jar.putNextEntry(new JarEntry("META-INF/services/" + FACTORY));
            jar.write("example.FixtureProvider\nexample.UnselectedProvider\n".getBytes(StandardCharsets.UTF_8));
            jar.closeEntry();
        }
    }

    // 【補足】組み込みプロバイダーの有無の組み合わせ（none / 各単体 / local+ssh / full / fixture）ごとに、
    // そのプロバイダーだけを含む隔離 ClassLoader を作って検証する。各組み合わせで:
    //   1. 含まれない種別は実装クラスが ClassNotFoundException、registry.require() が "not installed" で失敗。含まれる種別は取得できる
    //   2. Broker 無効の既定設定なら validateRuntimeProvider() もワークスペースのプリフライト検査も
    //      プロバイダー不要で通る（"Runtime Broker disabled" と報告される）
    //   3. local / external / fixture の単体構成では、実際にファクトリーから provider を create → close でき、
    //      状態ディレクトリ（uncreated-state）を生成時に勝手に作らないこと
    @Test
    void builtinProvidersAreTrulyOptionalOnTheApplicationClasspath() throws Exception {
        for (String selected : List.of("none", "local", "external", "ssh", "static", "local,ssh", "full", "fixture")) {
            try (var loader = isolated(selected)) {
                withContextLoader(loader, () -> {
                    var registry = loader.loadClass(REGISTRY).getConstructor().newInstance();
                    var require = registry.getClass().getMethod("require", String.class);
                    var implementations = Map.of(
                            "local", List.of("local-process", "local.LocalProcessRuntimeProvisioner"),
                            "external", List.of("external-scratch", "external.ExternalRuntimeProvisioner"),
                            "ssh", List.of("ssh-process", "ssh.SshRuntimeProvisioner"),
                            "static", List.of("static", "staticruntime.StaticRuntimeProvisioner"));
                    for (var entry : implementations.entrySet()) {
                        String kind = entry.getValue().getFirst();
                        boolean present = selected.equals("full") || Arrays.asList(selected.split(",")).contains(entry.getKey());
                        String implementation = entry.getValue().get(1);
                        if (!present) {
                            assertThatThrownBy(() -> loader.loadClass("com.alibaba.qwen.code.runtimebroker.provisioning." + implementation))
                                    .isInstanceOf(ClassNotFoundException.class);
                            assertThatThrownBy(() -> require.invoke(registry, kind))
                                    .isInstanceOf(InvocationTargetException.class)
                                    .rootCause().hasMessageContaining("Runtime provider is not installed: " + kind);
                        } else {
                            assertThat(require.invoke(registry, kind)).isNotNull();
                        }
                    }
                    Object settings = loader.loadClass(PROPERTIES).getConstructor().newInstance();
                    // A disabled broker must not require a provider, even when the selected JAR is absent.
                    // Broker が無効なら、選択した JAR が存在しない場合もプロバイダーを必要としてはならない。
                    settings.getClass().getMethod("validateRuntimeProvider").invoke(settings);
                    var workspaceCheck = loader.loadClass("com.alibaba.qwen.code.managedagent.preflight.ManagedAgentPreflight")
                            .getDeclaredMethod("workspaceCheck", settings.getClass());
                    workspaceCheck.setAccessible(true);
                    Object disabled = settings.getClass().getMethod("getRuntimeBroker").invoke(settings);
                    set(disabled, "WorkspaceCwd", directory.resolve("absent-workspace").toString());
                    assertThat(workspaceCheck.invoke(null, settings).toString()).contains("Runtime Broker disabled");
                    if (List.of("local", "external", "fixture").contains(selected)) {
                        Object broker = settings.getClass().getMethod("getRuntimeBroker").invoke(settings);
                        String selectedKind = switch (selected) {
                            case "local" -> "local-process";
                            case "external" -> "external-scratch";
                            default -> "fixture-http";
                        };
                        set(broker, "Provisioner", selectedKind);
                        broker.getClass().getMethod("setProviderOptions", Map.class)
                                .invoke(broker, Map.of("endpoint", "http://127.0.0.1:9"));
                        set(broker, "TrustedLocalRebootRecovery", false);
                        set(broker, "DurableLocalProcess", false);
                        set(broker, "StateDirectory", directory.resolve("uncreated-state").toString());
                        set(broker, "NodeExecutable", "/unused-node");
                        set(broker, "WorkerEntry", "/unused-worker");
                        set(broker, "ExternalProviderUrl", "http://127.0.0.1:9");
                        set(broker, "ExternalProviderToken", "provider-token-for-fixture");
                        set(broker, "ExternalProviderId", "fixture");
                        set(broker, "WorkspaceId", "workspace");
                        set(broker, "WorkspaceCwd", "/worker/workspace");
                        Object factory = require.invoke(registry, selectedKind);
                        Object transport = loader.loadClass("com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport")
                                .getConstructor().newInstance();
                        Object provider = loader.loadClass(FACTORY).getMethod("create",
                                loader.loadClass("com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings"),
                                loader.loadClass("com.alibaba.qwen.code.runtimebroker.RuntimeTransport"),
                                loader.loadClass("com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies"))
                                .invoke(factory, settings, transport, loader.loadClass("com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies").getField("NONE").get(null));
                        ((AutoCloseable) provider).close();
                        assertThat(directory.resolve("uncreated-state")).doesNotExist();
                    }
                });
            }
        }
    }

    // 【補足】独立 JAR のプロバイダー（種別 "fixture-http"）を通常のクラスパスに足したとき、本体の仕組みにそのまま乗ることを検証する:
    //   1. provider-options.endpoint のような任意のプロバイダー固有オプションが Map として設定にバインドされる
    //   2. プリフライト（起動前診断 ManagedAgentPreflight）でワークスペース検査は「ローカルディレクトリ不要」となり、
    //      プロバイダー独自の診断項目（fixture-diagnostic, WARN）が結果に含まれる
    //   3. EmbeddedRuntimeBroker の生成でプロバイダーが 1 回 create され、Broker の close で 1 回 close される
    //      （FixtureProvider の static カウンタ created/closed で確認）
    @Test
    void independentJarSuppliesOptionsPreflightAndBrokerLifecycle() throws Exception {
        try (var loader = new URLClassLoader(new URL[]{plugin.toUri().toURL()}, getClass().getClassLoader())) {
            withContextLoader(loader, () -> {
                var source = new MapConfigurationPropertySource(Map.of(
                        "qwen.managed-agent.runtime-broker.provider-options.endpoint", "http://127.0.0.1:9"));
                var settings = new Binder(source).bind("qwen.managed-agent", Bindable.of(ManagedAgentProperties.class)).get();
                var broker = settings.getRuntimeBroker();
                broker.setEnabled(true);
                broker.setProvisioner("fixture-http");
                broker.setTrustedLocalRebootRecovery(false);
                broker.setToken("fixture-broker-token");
                broker.setWorkspaceCwd("/remote/workspace");
                broker.setWorkspaceId("fixture-workspace");
                settings.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
                settings.validateRuntimeProvider();
                Class<?> preflight = Class.forName("com.alibaba.qwen.code.managedagent.preflight.ManagedAgentPreflight");
                var check = preflight.getDeclaredMethod("workspaceCheck", ManagedAgentProperties.class);
                check.setAccessible(true);
                assertThat(check.invoke(null, settings).toString()).contains("no local directory required");
                var providerChecks = preflight.getDeclaredMethod("brokerChecks", ManagedAgentProperties.class);
                providerChecks.setAccessible(true);
                assertThat(providerChecks.invoke(null, settings).toString())
                        .contains("fixture-diagnostic", "status=WARN", "fixture check was executed", "fixture remedy")
                        .doesNotContain("not installed", "unknown provisioner");
                Class<?> fixture = loader.loadClass("example.FixtureProvider");
                try (var runtime = broker(settings)) {
                    assertThat(fixture.getField("created").getInt(null)).isEqualTo(1);
                    assertThat(fixture.getField("closed").getInt(null)).isZero();
                    assertThat(fixture.getField("endpoint").get(null)).isEqualTo("http://127.0.0.1:9");
                }
                assertThat(fixture.getField("closed").getInt(null)).isEqualTo(1);
            });
        }
    }

    // 【補足】テストごとに一意な H2 インメモリ DB（DB_CLOSE_DELAY=-1 で接続が切れても DB を保持）にスキーマを作り、
    // 本物の JDBC リポジトリで EmbeddedRuntimeBroker を組み立てるヘルパー。AgentStateStore はモック。
    private static EmbeddedRuntimeBroker broker(ManagedAgentProperties settings) {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:plugins-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return new EmbeddedRuntimeBroker(mock(AgentStateStore.class), settings,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                new JdbcRuntimeSessionRepository(source), new JdbcToolExecutionRepository(source));
    }

    // 【補足】selected で指定したプロバイダーだけを含む隔離 ClassLoader を作る。
    // テスト実行時のクラスパス（surefire.test.class.path）から、
    //   - test-classes（テスト側のクラス）
    //   - 選ばれていない種別の runtime-<kind>/target/classes や qwen-managed-agent-runtime-<kind>-*.jar
    // を除外し、"fixture" のときは独立 JAR を追加する。親はプラットフォームローダーにして、
    // アプリケーションのクラスパスから漏れて見えないようにしている。
    private static URLClassLoader isolated(String selected) throws Exception {
        var urls = new ArrayList<URL>();
        for (String entry : System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"))
                .split(java.util.regex.Pattern.quote(File.pathSeparator))) {
            Path path = Path.of(entry).toAbsolutePath().normalize();
            if (path.endsWith("test-classes") || Arrays.stream(new String[]{"local", "external", "ssh", "static"})
                    .anyMatch(kind -> !selected.equals("full") && !Arrays.asList(selected.split(",")).contains(kind) && (path.endsWith("runtime-" + kind + "/target/classes")
                            || path.getFileName().toString().matches("qwen-managed-agent-runtime-" + kind + "-.+\\.jar")))) {
                continue;
            }
            urls.add(path.toUri().toURL());
        }
        if (selected.equals("fixture")) {
            urls.add(plugin.toUri().toURL());
        }
        return new URLClassLoader(urls.toArray(URL[]::new), ClassLoader.getPlatformClassLoader());
    }

    // 【補足】隔離ローダー側のオブジェクトの setter（set + name）をリフレクションで呼ぶヘルパー。引数は boolean か String のみ想定。
    private static void set(Object target, String name, Object value) throws Exception {
        target.getClass().getMethod("set" + name, value instanceof Boolean ? boolean.class : String.class).invoke(target, value);
    }

    // 【補足】スレッドのコンテキスト ClassLoader を一時的に差し替えて action を実行し、finally で必ず元に戻す。
    // ServiceLoader などはコンテキストローダーを参照するため、隔離ローダーでの発見を再現するのに必要。
    private static void withContextLoader(ClassLoader loader, CheckedAction action) throws Exception {
        Thread thread = Thread.currentThread();
        ClassLoader previous = thread.getContextClassLoader();
        thread.setContextClassLoader(loader);
        try {
            action.run();
        } finally {
            thread.setContextClassLoader(previous);
        }
    }

    // 【補足】検査例外（checked exception）を投げられる Runnable 相当の関数型インターフェース。
    private interface CheckedAction {
        void run() throws Exception;
    }
}
