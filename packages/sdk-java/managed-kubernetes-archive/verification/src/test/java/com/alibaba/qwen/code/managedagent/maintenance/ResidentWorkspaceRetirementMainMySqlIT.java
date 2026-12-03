package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import com.alibaba.qwen.code.managedagent.persistence.ResidentRetirementFixture;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: ResidentWorkspaceRetirementMain を実際の MySQL に対して別プロセスで実行し、
// 保守用コマンドの正常系（inspect → begin → inspect → begin の再実行）を確認する結合テスト。
// ResidentRetirementFixture で「稼働中の常駐ワークスペース」を DB 上に用意してから実行する。
class ResidentWorkspaceRetirementMainMySqlIT {
    @TempDir
    private Path directory;

    // 【補足】検証内容（手順）:
    // 1. 退役前の inspect は NOT_STARTED を返し、ma_operation（操作記録テーブル）にまだ行が無い。
    // 2. begin で退役を受け付け、状態が DRAINING（新規利用を止めて排出中）になる。
    // 3. その後の inspect と begin の再実行は、最初の begin と同一の JSON を返す（冪等: idempotent）。
    // 4. WORKSPACE_RETIREMENT 操作は 1 件だけ記録される（再実行で重複しない）。
    // 5. Pod 削除の試行（attempts）は行われず、ストレージ予約の状態も変わらない
    //    ＝ begin は「受け付けて記録するだけ」で、ワーカー（実処理）は起動しない。
    // 6. 出力にトークン・暗号鍵・パスワードといった秘密情報が含まれない。
    @Test
    void independentMaintenanceProcessesBeginInspectAndReplayWithoutStartingAWorker() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            var fixture = new ResidentRetirementFixture(database.source());
            fixture.ready();
            var reservation = fixture.storage.inspect(fixture.mapping.registration());
            var json = new ObjectMapper();
            Path request = directory.resolve("request.json");
            Files.writeString(request, json.writeValueAsString(fixture.request));
            // 【補足】子プロセスに渡す Spring 設定を JSON で組み立てる（環境変数 SPRING_APPLICATION_JSON 経由で渡す）。
            // DB 接続先はテスト用 MySQL、Kubernetes API の URL やトークン/CA ファイルは使われないダミー値。
            // credential-key は 32 バイトのゼロ鍵（AES-GCM 用のテスト鍵）。
            String config = json.writeValueAsString(Map.of("spring", Map.of("datasource", Map.of(
                    "url", database.url(), "username", System.getProperty("mysql.user"),
                    "password", System.getProperty("mysql.password", ""))),
                    "qwen", Map.of("managed-agent", Map.of(
                            "harness", Map.of("enabled", true, "workspace-files-enabled", true),
                            "session-store", Map.of("enabled", true),
                            "runtime-broker", Map.ofEntries(Map.entry("enabled", true),
                                    Map.entry("provisioner", "kubernetes-workspace"), Map.entry("isolation-class", "workspace"),
                                    Map.entry("trusted-local-reboot-recovery", false),
                                    Map.entry("resident-kubernetes-api-url", "https://cluster.example"), // 【補足】接続されないダミーの API URL
                                    Map.entry("resident-kubernetes-token-file", "/unused-token"),
                                    Map.entry("resident-kubernetes-ca-file", "/unused-ca"),
                                    Map.entry("credential-key-id", "test"),
                                    Map.entry("credential-key", Base64.getEncoder().encodeToString(new byte[32])),
                                    Map.entry("resident-workspaces", List.of(fixture.mapping)))))));
            assertThat(json.readTree(run("inspect", request, config)).path("state").asText()).isEqualTo("NOT_STARTED");
            assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation", Integer.class)).isZero();
            String admitted = run("begin", request, config);
            assertThat(json.readTree(admitted).path("state").asText()).isEqualTo("DRAINING");
            assertThat(json.readTree(run("inspect", request, config))).isEqualTo(json.readTree(admitted));
            assertThat(json.readTree(run("begin", request, config))).isEqualTo(json.readTree(admitted));
            assertThat(fixture.jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation WHERE operation_kind = 'WORKSPACE_RETIREMENT'",
                    Integer.class)).isEqualTo(1);
            assertThat(fixture.attempts()).isEmpty();
            assertThat(fixture.storage.inspect(fixture.mapping.registration())).isEqualTo(reservation);
            assertThat(admitted).doesNotContain(fixture.original.getProvisionSeed().getToken(), "credential-key", "password");
        }
    }

    // 【補足】ResidentWorkspaceRetirementMain を別 JVM で起動し、標準出力の JSON 文字列を返すヘルパー。
    // 30 秒以内に終了コード 0 で終わることを要求し、標準エラーはファイルに保存して失敗時の診断に使う。
    private String run(String action, Path request, String config) throws Exception {
        var command = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp",
                System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")),
                ResidentWorkspaceRetirementMain.class.getName(), action, request.toString(),
                "--spring.config.location=optional:classpath:/resident-retirement-test.properties");
        command.environment().put("SPRING_APPLICATION_JSON", config);
        Path output = directory.resolve(action + "-" + java.util.UUID.randomUUID() + ".log");
        Path errors = directory.resolve(action + "-" + java.util.UUID.randomUUID() + ".err");
        var process = command.redirectError(errors.toFile()).redirectOutput(output.toFile()).start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).isTrue();
            assertThat(process.exitValue()).as("Private maintenance process must succeed; stderr: %s", errors).isZero();
            // spring-jcl can report classpath discovery before Boot configures logging.
            // Boot がログ出力を設定するより先に、spring-jcl が
            // クラスパスの検出結果を報告することがある。
            String value = Files.readString(output, StandardCharsets.UTF_8).lines()
                    .filter(line -> !line.startsWith("Standard Commons Logging discovery in action with spring-jcl:"))
                    .collect(java.util.stream.Collectors.joining("\n")).strip();
            assertThat(value).startsWith("{").endsWith("}");
            return value;
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }
}
