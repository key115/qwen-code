package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.persistence.ResidentWorkspaceRetirementStore;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ResidentWorkspaceRetirementMain（常駐ワークスペース＝Resident Workspace を
// 退役（retire）させるための保守用コマンドライン。inspect / begin / release / delete-pod /
// prepare-reclamation / reclaim などのアクションを持つ）の入力検証と出力の秘匿を確認する単体テスト。
// DB や Kubernetes には接続せず、「不正入力は起動処理（Spring Boot の bootstrap）より前に拒否される」
// 「失敗時に入力値や例外の詳細を出力しない」ことを保証する。
// DB を使う正常系は ResidentWorkspaceRetirementMainMySqlIT 側で確認している。
class ResidentWorkspaceRetirementMainTest {
    // 【補足】本番の読み込みと同等の厳格な JSON 設定。キー重複、小数→整数の暗黙変換、
    // 文字列→数値などのスカラー型変換（coercion）、未知プロパティ、末尾の余分なトークンをすべて拒否する。
    private final ObjectMapper json = JsonMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
            .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
    @TempDir
    private Path directory;

    // 【補足】検証内容: 退役要求 JSON（tenantId / workspaceId / workspaceGeneration / actorId / retirementId の 5 項目）
    // が正しく Request に変換されること、および次の不正入力がすべて例外になること:
    // null / 空オブジェクト / キー重複 / 世代 0 / 世代が小数 / 世代が文字列 / 余計な podName /
    // 末尾に余分な JSON / 16 KiB を超えるサイズ。
    // 対象範囲（スコープ）を曖昧にする入力を受け付けると、別のワークスペースを誤って退役させる危険がある。
    @Test
    void readsOnlyTheBoundedScopeRequest() throws Exception {
        Path file = directory.resolve("request.json");
        Files.writeString(file, "{\"tenantId\":\"tenant\",\"workspaceId\":\"workspace\",\"workspaceGeneration\":1,"
                + "\"actorId\":\"owner\",\"retirementId\":\"retire\"}");
        assertThat(ResidentWorkspaceRetirementMain.readRequest(file, json))
                .isEqualTo(new ResidentWorkspaceRetirementStore.Request("tenant", "workspace", 1, "owner", "retire"));
        for (String invalid : new String[] {"null", "{}", "{\"tenantId\":\"a\",\"tenantId\":\"b\"}",
                Files.readString(file).replace("\"workspaceGeneration\":1", "\"workspaceGeneration\":0"),
                Files.readString(file).replace("\"workspaceGeneration\":1", "\"workspaceGeneration\":1.5"),
                Files.readString(file).replace("\"workspaceGeneration\":1", "\"workspaceGeneration\":\"1\""),
                Files.readString(file).replace("}", ",\"podName\":\"replacement\"}"),
                Files.readString(file) + "{}", Files.readString(file) + " ".repeat(16 * 1024)}) {
            Files.writeString(file, invalid);
            assertThatThrownBy(() -> ResidentWorkspaceRetirementMain.readRequest(file, json)).isInstanceOf(Exception.class);
        }
    }

    // 【補足】検証内容: 実際のエントリーポイント run() 経由でも、整数でない世代番号は
    // デプロイ設定の読み込み（Spring Boot 起動）より前に JsonMappingException で拒否されること。
    // DataSourceAutoConfiguration を除外する引数は、仮に Spring が起動しても DB 接続を試みないようにする保険。
    @Test
    void nonIntegerGenerationsRefuseInTheRealEntryBeforeDeploymentBootstrap() throws Exception {
        Path file = directory.resolve("generation.json");
        for (String generation : new String[] {"1.5", "\"1\""}) {
            Files.writeString(file, "{\"tenantId\":\"tenant\",\"workspaceId\":\"workspace\",\"workspaceGeneration\":"
                    + generation + ",\"actorId\":\"owner\",\"retirementId\":\"retire\"}");
            assertThatThrownBy(() -> ResidentWorkspaceRetirementMain.run(new String[] {"inspect", file.toString(),
                    "--spring.autoconfigure.exclude=org.springframework.boot.autoconfigure.jdbc.DataSourceAutoConfiguration"}))
                    .isInstanceOf(com.fasterxml.jackson.databind.JsonMappingException.class);
        }
    }

    // 【補足】検証内容: 未知のアクションや引数個数の誤りは、起動処理やデプロイ設定の読み込みより前に
    // IllegalArgumentException で拒否されること。
    @Test
    void invalidActionsRefuseBeforeBootstrappingOrReadingDeploymentConfiguration() {
        for (String[] args : new String[][] {{}, {"begin"}, {"release", "request"},
                {"delete-pod", "request"}, {"prepare-reclamation", "request"}, {"reclaim", "request", "extra"},
                {"prepare-reclamation", "request", "rv", "extra"}, {"inspect", "request", "extra"}}) {
            assertThatThrownBy(() -> ResidentWorkspaceRetirementMain.run(args)).isInstanceOf(IllegalArgumentException.class);
        }
    }

    // 【補足】検証内容: main() を別 JVM プロセスとして実際に起動し、失敗時の出力に
    // 入力値（sentinel 文字列を含むファイルパス）、"Exception" という語、スタックトレース（"at com.alibaba"）が
    // 一切含まれず、固定メッセージと終了コード 1 だけになることを確認する。
    // 同一 JVM 内では System.exit() を検証できないため、ProcessBuilder で子プロセスを起動している。
    // surefire.test.class.path は Maven Surefire がテスト実行時に設定するクラスパス（無ければ通常の java.class.path）。
    @Test
    void privateMainRedactsInputAndExceptionDetailsInASeparateJvm() throws Exception {
        String sentinel = "private-credential-must-not-appear";
        var process = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                "-cp", System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")),
                ResidentWorkspaceRetirementMain.class.getName(), "inspect", directory.resolve(sentinel).toString())
                .redirectErrorStream(true).start();
        try {
            assertThat(process.waitFor(20, TimeUnit.SECONDS)).isTrue();
            assertThat(process.exitValue()).isEqualTo(1);
            assertThat(new String(process.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8))
                    .contains("Resident Workspace retirement could not be completed")
                    .doesNotContain(sentinel, "Exception", "at com.alibaba");
        } finally {
            // 【補足】タイムアウトなどで子プロセスが残った場合に強制終了し、後続テストへ影響させない。
            if (process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }
}
