package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiWorkerAckStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiWorkerAckStoreTest;
import com.fasterxml.jackson.databind.JsonNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: WorkspaceCsiWorkerAckMain（CSI ワーカーの受領確認＝acknowledgement 記録を
// 調べる保守用コマンド。inspect / acknowledge 操作を持つ）を別 JVM で実行し、次を確認するテスト:
// - inspect は過去の記録（historical document）を独立した JDBC 接続で読み出し、OSS（オブジェクトストレージ）設定を使わない。
// - 過去の記録を根拠に新たな acknowledge（承認）や行の追加はできない。
// - 不正な引数・設定・資格情報では失敗し、出力に秘密情報や記録内容、例外名を含めない（redaction）。
// DB は H2 のファイル DB（MySQL 互換モード）を使い、子プロセスからも同じ DB を開けるようにしている。
// 記録データの用意は WorkspaceCsiWorkerAckStoreTest.fixture() を再利用する。
class WorkspaceCsiWorkerAckMainTest {
    @TempDir
    Path temporary;

    // 【補足】検証内容: inspect が終了コード 0 で終わり、出力の {"document": ...} 行が DB 上の記録と一致し、
    // 記録時刻（マイクロ秒）も一致すること。行数は 1 のまま（読み取りのみ）。
    @Test
    void nativeCommandReadsHistoricalDocumentFromIndependentJdbcConnectionWithoutOssConfiguration() throws Exception {
        String url = url();
        var fixture = WorkspaceCsiWorkerAckStoreTest.fixture(url);
        var settings = settings(url);
        settings.put("QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OSS_ENDPOINT", "invalid://must-not-be-used-for-inspect"); // 【補足】inspect が OSS を使わないことを確かめるため、わざと不正な値を設定
        var result = run(settings, arguments("inspect", fixture.selector()));
        assertThat(result.exit()).isZero();
        JsonNode printed = WorkspaceCsiWorkerAckStoreTest.JSON.readTree(result.output().lines()
                .filter(line -> line.startsWith("{\"document\":")).findFirst().orElseThrow());
        assertThat(printed.path("document")).isEqualTo(fixture.document());
        assertThat(printed.path("recordedAtEpochMicros").longValue()).isEqualTo(WorkspaceCsiWorkerAckStoreTest.OBSERVED);
        assertThat(fixture.rows()).isEqualTo(1);
        assertThat(result.output()).doesNotContain("fixture-password", "invalid://must-not-be-used-for-inspect"); // 【補足】パスワードも OSS 設定値も出力に漏れないこと
    }

    // 【補足】検証内容: 過去の記録しかない状態で acknowledge しても失敗し、
    // ACK 行・ツール実行行・ランタイムバインディング行のいずれも増えないこと（副作用なし）。
    @Test
    void historicalFixtureCannotAuthorizeAcknowledgeOrInsertAnotherRow() throws Exception {
        String url = url();
        var fixture = WorkspaceCsiWorkerAckStoreTest.fixture(url);
        var result = run(settings(url), arguments("acknowledge", fixture.selector()));
        assertFailure(result);
        assertThat(fixture.rows()).isEqualTo(1);
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_tool_execution", Long.class)).isZero();
        assertThat(fixture.jdbc().queryForObject("SELECT COUNT(*) FROM ma_runtime_binding", Long.class)).isZero();
    }

    // 【補足】検証内容: 引数なし、UUID でない retirementId、必要な環境変数が無い場合のいずれも、
    // 秘匿された固定メッセージで失敗すること。
    @Test
    void invalidSelectorsAndMissingSettingsFailWithRedactedOutput() throws Exception {
        assertFailure(run(Map.of(), List.of()));
        assertFailure(run(Map.of(), List.of("inspect", "invalid-retirement", "tenant", "workspace", "session", "publication")));
        assertFailure(run(Map.of(), List.of("inspect", UUID.randomUUID().toString(), "tenant", "workspace", "session", "publication")));
    }

    // 【補足】検証内容: 資格情報の暗号鍵が不正（Base64 の 32 バイト鍵でない）なら記録を読めずに失敗し、
    // 鍵の値や記録内容を出力に含めないこと。
    @Test
    void invalidCredentialConfigurationCannotReadOrLeakHistoricalEvidence() throws Exception {
        String url = url();
        var fixture = WorkspaceCsiWorkerAckStoreTest.fixture(url);
        var settings = settings(url);
        settings.put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY", "invalid-secret-do-not-print");
        var result = run(settings, arguments("inspect", fixture.selector()));
        assertFailure(result);
        assertThat(result.output()).doesNotContain("invalid-secret-do-not-print", fixture.document().toString());
        assertThat(fixture.rows()).isEqualTo(1);
    }

    // 【補足】WorkspaceCsiWorkerAckMain を別 JVM で起動するヘルパー。親プロセスの環境変数のうち
    // JDBC・資格情報・OSS・Alibaba Cloud 関連のものを取り除いてから、テストで指定した値だけを渡す
    // （開発者マシンの設定がテストに混入しないようにするため）。標準出力と標準エラーは 1 つのファイルにまとめる。
    private Result run(Map<String, String> settings, List<String> args) throws Exception {
        var command = new ArrayList<>(List.of(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp",
                System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")), WorkspaceCsiWorkerAckMain.class.getName()));
        command.addAll(args);
        Path output = temporary.resolve("main-" + UUID.randomUUID() + ".log");
        var builder = new ProcessBuilder(command).redirectErrorStream(true).redirectOutput(output.toFile());
        builder.environment().keySet().removeIf(key -> key.startsWith("K2_JDBC_")
                || key.startsWith("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_") || key.startsWith("QWEN_MANAGED_AGENT_TOOL_PUBLICATION_OSS_")
                || key.startsWith("ALIBABA_CLOUD_"));
        builder.environment().putAll(settings);
        Process process = builder.start();
        try {
            assertThat(process.waitFor(20, TimeUnit.SECONDS)).as("private ACK command deadline").isTrue();
            return new Result(process.exitValue(), Files.readString(output, StandardCharsets.UTF_8));
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly();
                assertThat(process.waitFor(5, TimeUnit.SECONDS)).isTrue();
            }
        }
    }

    // 【補足】テスト用一時ディレクトリ内の H2 ファイル DB の URL。インメモリ DB だと子プロセスから見えないためファイル DB にしている。
    private String url() {
        return "jdbc:h2:file:" + temporary.resolve("historical-ack").toAbsolutePath() + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE";
    }

    // 【補足】子プロセスに渡す正常な設定（DB 接続情報と、32 バイトのゼロ鍵による資格情報暗号鍵）。
    private static Map<String, String> settings(String url) {
        var settings = new java.util.HashMap<String, String>();
        settings.put("K2_JDBC_URL", url);
        settings.put("K2_JDBC_USER", "sa");
        settings.put("K2_JDBC_PASSWORD", "fixture-password");
        settings.put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID", "fixture");
        settings.put("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY", Base64.getEncoder().encodeToString(new byte[32]));
        return settings;
    }

    private static List<String> arguments(String operation, WorkspaceCsiWorkerAckStore.Selector selector) {
        return List.of(operation, selector.retirementId(), selector.tenantId(), selector.workspaceId(), selector.sessionId(), selector.publicationId());
    }

    // 【補足】失敗時の共通検証: 終了コード 1、固定メッセージを含み、パスワード・例外名・記録 JSON を含まない。
    private static void assertFailure(Result result) {
        assertThat(result.exit()).isEqualTo(1);
        assertThat(result.output()).contains("Original CSI worker acknowledgement could not be completed.")
                .doesNotContain("fixture-password", "Exception", "{\"document\":");
    }

    private record Result(int exit, String output) {
    }
}
