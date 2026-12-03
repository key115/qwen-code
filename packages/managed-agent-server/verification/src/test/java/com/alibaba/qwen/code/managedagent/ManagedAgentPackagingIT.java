package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.jar.JarInputStream;
import java.util.zip.ZipFile;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ビルド済みの配布物（JAR ファイル）の「中身」を検査するパッケージング結合テスト。
// verification/pom.xml の artifact-packaging 実行（integration-test フェーズ）でだけ走り、
// System プロパティ managed.artifact.directory（= server/target）と managed.artifact.version で
// 検査対象の JAR を特定する。ソースコードのテストでは気付けない「Maven の設定ミスで必要なファイルが
// JAR に入っていない／不要なものが入っている」といったリリース事故を防ぐのが目的。
class ManagedAgentPackagingIT {
    @TempDir
    Path directory;
    // 【補足】ライブラリ JAR と実行用 JAR（exec 分類子）で同梱物が違うことを確認する。
    // 1. ライブラリ版（qwen-managed-agent-server-<ver>.jar）は他のプロジェクトに組み込まれる想定なので、
    //    application.yml を含めてはいけない（含むと組み込み先の設定を上書きしてしまう）。
    // 2. 実行用 JAR（-exec.jar = Spring Boot の fat jar）は単体起動するので、
    //    BOOT-INF/classes/ に設定ファイルと、IDE 補完等に使う設定メタデータを含める必要がある。
    // 3. lombok はコンパイル時だけ必要なライブラリなので、実行用 JAR の BOOT-INF/lib/ に入っていてはいけない。
    @Test
    void standaloneArtifactsIncludeConfigurationWhileLibraryDoesNot() throws Exception {
        String prefix = System.getProperty("managed.artifact.directory") + "/qwen-managed-agent-server-" + System.getProperty("managed.artifact.version");
        try (var library = new ZipFile(Path.of(prefix + ".jar").toFile())) {
            assertThat(library.getEntry("application.yml")).isNull();
            assertThat(library.getEntry("application-managed-local.yml")).isNull();
        }
        for (String classifier : List.of("exec")) {
            try (var executable = new ZipFile(Path.of(prefix + "-" + classifier + ".jar").toFile())) {
                assertThat(executable.getEntry("BOOT-INF/classes/application.yml")).as(classifier).isNotNull();
                assertThat(executable.getEntry("BOOT-INF/classes/application-managed-local.yml")).as(classifier).isNotNull();
                assertThat(executable.getEntry("META-INF/spring-configuration-metadata.json")).as(classifier).isNotNull();
                assertThat(executable.stream().map(entry -> entry.getName()))
                        .as(classifier + " runtime libraries")
                        .noneMatch(name -> name.startsWith("BOOT-INF/lib/lombok-"));
            }
        }
    }

    // 【補足】実行用 JAR に、全ランタイムバックエンド（external / local / ssh / static）のモジュール JAR が
    // 同梱され、それぞれが Java の ServiceLoader 用登録ファイル
    // （META-INF/services/...RuntimeProviderFactory）で正しい実装クラス名を宣言していることを確認する。
    // ServiceLoader は Java 標準のプラグイン機構で、この登録ファイルが無い・クラス名が違うと
    // 実行時にそのバックエンドが「存在しない」扱いになり、設定で選んでも起動できなくなる。
    // ネストした JAR（fat jar 内の JAR）は ZipFile では直接開けないため JarInputStream で順に読んでいる。
    @Test
    void defaultExecutableIncludesAllBackendRegistrations() throws Exception {
        Path jar = Path.of(System.getProperty("managed.artifact.directory"), "qwen-managed-agent-server-"
                + System.getProperty("managed.artifact.version") + "-exec.jar");
        try (var executable = new ZipFile(jar.toFile())) {
            for (var backend : Map.of("external", "external.ExternalRuntimeProviderFactory",
                    "local", "local.LocalRuntimeProviderFactory",
                    "ssh", "ssh.SshRuntimeProviderFactory", "static", "staticruntime.StaticRuntimeProviderFactory").entrySet()) {
                var entry = executable.getEntry("BOOT-INF/lib/qwen-managed-agent-runtime-" + backend.getKey() + "-"
                        + System.getProperty("managed.artifact.version") + ".jar");
                assertThat(entry).as(backend.getKey()).isNotNull();
                String registration = null;
                try (var nested = new JarInputStream(executable.getInputStream(entry))) {
                    java.util.jar.JarEntry resource;
                    while ((resource = nested.getNextJarEntry()) != null) {
                        if (resource.getName().equals("META-INF/services/com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory")) {
                            registration = new String(nested.readAllBytes(), StandardCharsets.UTF_8).trim();
                        }
                    }
                }
                assertThat(registration).as(backend.getKey()).isEqualTo("com.alibaba.qwen.code.runtimebroker.provisioning." + backend.getValue());
            }
        }
    }

    // 【補足】運用者向けの復旧コマンド（maintenance.WorkspaceRecoveryCommand）が、ドキュメントに書かれた
    // 環境変数（QWEN_MANAGED_AGENT_RUNTIME_* / SPRING_DATASOURCE_*）を実際に読むことを、
    // 別プロセスで JAR を起動して確かめる。
    // - PropertiesLauncher + -Dloader.main で、Spring Boot の fat jar から既定の main 以外のクラスを起動する。
    // - 状態ディレクトリにわざと存在しないパス（missing）を渡し、「元の Runtime 状態ディレクトリが無い」
    //   というエラーで非ゼロ終了することを期待する。このエラーが出る＝環境変数が読まれて
    //   検証処理まで到達した証拠になる（読まれていなければ別のエラーで落ちる）。
    // - 資格情報キーはダミー値（Base64 の 32 バイト）。finally で子プロセスを確実に強制終了し、残留を防ぐ。
    @Test
    void operatorRecoveryReadsDocumentedEnvironment() throws Exception {
        Path jar = Path.of(System.getProperty("managed.artifact.directory") + "/qwen-managed-agent-server-" + System.getProperty("managed.artifact.version")
                + "-exec.jar").toAbsolutePath();
        Path log = directory.resolve("operator.log");
        var builder = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-Dloader.main=com.alibaba.qwen.code.managedagent.maintenance.WorkspaceRecoveryCommand",
                "-cp", jar.toString(), "org.springframework.boot.loader.launch.PropertiesLauncher", "inspect", "unused", "1")
                .redirectErrorStream(true).redirectOutput(log.toFile());
        builder.environment().put("SPRING_DATASOURCE_URL", "jdbc:h2:mem:packaging");
        builder.environment().put("SPRING_DATASOURCE_USERNAME", "sa");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_OPERATOR_RECOVERY_ENABLED", "true");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS", "true");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER", "local-process");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY", directory.resolve("missing").toString());
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID", "test");
        builder.environment().put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
        Process process = builder.start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).isTrue();
            assertThat(process.exitValue()).isNotZero();
            assertThat(Files.readString(log)).contains("Original Runtime state directory is unavailable");
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }
}
