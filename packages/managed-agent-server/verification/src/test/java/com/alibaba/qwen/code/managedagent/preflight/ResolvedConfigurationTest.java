package com.alibaba.qwen.code.managedagent.preflight;

// 【補足】このファイルの役割: ResolvedConfiguration（アップグレードスクリプト
// distribution/bin/qwen-managed-agent-upgrade.mjs が子プロセスとして実行し、サーバーが実際に使う
// 状態ディレクトリ・認証モード・サーバー URL・ヘルスチェック URL・Harness URL の判定を 1 行の JSON で受け取る）
// のテスト。サーバー本体と「同じ解決結果」になることが重要で、ずれるとアップグレード時に
// 別のディレクトリを移行したり、起動確認で違う URL を叩いたりしてしまう。
// そのため Spring Boot の設定解決の細かい挙動（spring.config.import、YAML のフロー形式・マージキー、
// プロファイル別ファイル、緩やかなバインド（relaxed binding）、SPRING_APPLICATION_JSON、
// 管理ポート・TLS の引き継ぎなど）をひとつずつ確認している。
// テストではプロセス環境変数・システムプロパティを差し替え、実行環境に左右されない結果にしている。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.harness.QwenHostedHarnessConnector;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.ApplicationContextFactory;
import org.springframework.boot.WebApplicationType;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.MutablePropertySources;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.env.SystemEnvironmentPropertySource;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;

class ResolvedConfigurationTest {
    // 【補足】出力 JSON のうち状態ディレクトリを表すキー名。多くのテストでこの値を検証する。
    private static final String STATE = "runtimeStateDirectory";

    @TempDir
    Path directory;

    /** Resolves with these process variables and no system properties. （指定のプロセス環境変数を使い、システムプロパティなしで解決する。） */
    private static Map<String, String> resolve(Map<String, Object> variables,
            String... args) {
        // 【補足】サーバー（SERVLET 型 Web アプリ）と同じ種類の Spring 環境を作り、
        // 本物の OS 環境変数を variables で、システムプロパティを空 Map で差し替える。
        // これにより開発者の端末や CI の環境変数がテスト結果に混ざらない。
        ConfigurableEnvironment environment = ApplicationContextFactory.DEFAULT
                .createEnvironment(WebApplicationType.SERVLET);
        MutablePropertySources sources = environment.getPropertySources();
        sources.replace(
                StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                new SystemEnvironmentPropertySource(
                        StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME,
                        variables));
        sources.replace(
                StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME,
                new MapPropertySource(
                        StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME,
                        Map.of()));
        return ResolvedConfiguration.resolve(args, environment);
    }

    // 【補足】一時ディレクトリ配下に設定ファイルを書き出すヘルパー（親ディレクトリも作成する）。
    private Path write(String name, String text) throws IOException {
        Path file = directory.resolve(name);
        Files.createDirectories(file.getParent());
        Files.writeString(file, text);
        return file;
    }

    /** The launcher's way of naming config/application.yml. （ランチャーが config/application.yml を指定する方法。） */
    private static Map<String, Object> additional(Path location) {
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION", "file:" + location
                + (Files.isDirectory(location) ? "/" : ""));
        return variables;
    }

    // 【補足】同梱の既定設定が環境変数 QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY を状態ディレクトリに
    // 対応付けていること、値の出所（runtimeStateOrigin）として変数名が報告されること、未設定なら空文字になることを確認する。
    @Test
    void readsTheVariableTheShippedDefaultsMap() {
        Map<String, String> resolved = resolve(Map.of(
                "QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY", "/var/lib/state"));
        assertEquals("/var/lib/state", resolved.get(STATE));
        assertEquals("QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY",
                resolved.get("runtimeStateOrigin"));
        assertEquals("", resolve(Map.of()).get(STATE));
    }

    // 【補足】ランチャー用の config/application.yml に spring.config.import で別ファイルを取り込んだ場合も、
    // その取り込み先の値を読み、出所としてそのファイルを報告することを確認する。
    @Test
    void followsAnImportInTheLaunchersFile() throws IOException {
        Path imported = write("etc/runtime.yml", """
                qwen:
                  managed-agent:
                    runtime-broker:
                      state-directory: /srv/imported
                """);
        Path config = write("config/application.yml",
                "spring.config.import: file:" + imported + "\n");
        Map<String, String> resolved = resolve(additional(config));
        assertEquals("/srv/imported", resolved.get(STATE));
        assertTrue(resolved.get("runtimeStateOrigin").contains("runtime.yml"),
                resolved.get("runtimeStateOrigin"));
    }

    // The reviewer's case: a flow mapping whose sibling keys a line reader
    // took for one path.
    // レビューで挙がった例。フロー形式のマッピングの兄弟キーを、行単位の読み取りが1本のパスと誤認し
    // ていた。
    @Test
    void readsAFlowMappingWithSiblingKeys() throws IOException {
        Path imported = write("etc/runtime.yml",
                "qwen.managed-agent.runtime-broker.state-directory: /srv/flow\n");
        Path config = write("config/application.yml",
                "spring: {application: {name: managed-agent}, config: {import: \"file:"
                        + imported + "\"}}\n");
        assertEquals("/srv/flow", resolve(additional(config)).get(STATE));
    }

    // 【補足】YAML のアンカー（&defaults）とマージキー（<<: *defaults）で値を継承した場合も正しく読めることを確認する。
    // 独自の行単位パーサーではなく Spring Boot と同じ読み方をしていることの裏付け。
    @Test
    void readsAMergeKey() throws IOException {
        Path config = write("config/application.yml", """
                defaults: &defaults
                  state-directory: /srv/merged
                qwen:
                  managed-agent:
                    runtime-broker:
                      <<: *defaults
                """);
        assertEquals("/srv/merged", resolve(additional(config)).get(STATE));
    }

    // 【補足】SPRING_CONFIG_ADDITIONAL_LOCATION は既定の設定場所を「置き換える」のではなく「追加する」ことを確認する。
    // プロファイル edge 用ファイルの値が効き、同梱 application.yml の既定値（authMode=open）も残る。
    @Test
    void addsTheAdditionalLocationToTheDefaults() throws IOException {
        Path config = write("config/application.yml", """
                spring.profiles.active: edge
                """);
        write("config/application-edge.properties",
                "qwen.managed-agent.runtime-broker.state-directory=/srv/edge\n");
        // A directory location reads the profile's file beside it, and the
        // packaged application.yml still supplies everything else.
        // ディレクトリを指定するとその場所のプロファイル用ファイルを読み、ほかの値は引き続き同梱の
        // application.yml が提供する。
        Map<String, String> resolved =
                resolve(additional(config.getParent()));
        assertEquals("/srv/edge", resolved.get(STATE));
        assertEquals("open", resolved.get("authMode"));
    }

    // 【補足】SPRING_CONFIG_NAME で設定ファイル名を追加（application,server）すると server.properties も読むことを確認する。
    @Test
    void readsTheConfigurationNameAndPropertiesFiles() throws IOException {
        write("config/server.properties",
                "qwen.managed-agent.runtime-broker.state-directory=/srv/named\n");
        Map<String, Object> variables = additional(directory.resolve("config"));
        variables.put("SPRING_CONFIG_NAME", "application,server");
        assertEquals("/srv/named", resolve(variables).get(STATE));
    }

    // 【補足】Spring Boot の緩やかなバインド（relaxed binding）により、プロパティ名を大文字・アンダースコアで書いた
    // 複数の綴り（区切りあり／なし）がどちらも効き、同梱の既定の変数より優先されることを確認する。
    // SPRING_APPLICATION_JSON（JSON 文字列で設定を渡す環境変数）経由の指定も読めることを検証する。
    @Test
    void bindsEveryEnvironmentSpelling() {
        for (String name : new String[] {
                "QWEN_MANAGED_AGENT_RUNTIME_BROKER_STATE_DIRECTORY",
                "QWEN_MANAGEDAGENT_RUNTIMEBROKER_STATEDIRECTORY"}) {
            Map<String, String> resolved = resolve(Map.of(
                    "QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY", "/srv/documented",
                    name, "/srv/relaxed"));
            assertEquals("/srv/relaxed", resolved.get(STATE), name);
        }
        assertEquals("/srv/json", resolve(Map.of("SPRING_APPLICATION_JSON",
                "{\"qwen\":{\"managed-agent\":{\"runtime-broker\":"
                        + "{\"state-directory\":\"/srv/json\"}}}}")).get(STATE));
    }

    // 【補足】相対パスはサーバーと同じく作業ディレクトリを基準に絶対パス化・正規化（state/../runtime → runtime）され、
    // コマンドライン引数（commandLineArgs）由来であると報告されることを確認する。
    @Test
    void resolvesARelativeDirectoryInTheWorkingDirectory() {
        Map<String, String> resolved = resolve(Map.of(),
                "--qwen.managed-agent.runtime-broker.state-directory=state/../runtime");
        assertEquals(Path.of("runtime").toAbsolutePath().toString(),
                resolved.get(STATE));
        assertTrue(resolved.get("runtimeStateOrigin").contains("commandLineArgs"),
                resolved.get("runtimeStateOrigin"));
    }

    // 【補足】認証モードと信頼済みアクターヘッダーが起動時と同じ正規化（前後空白の除去、小文字化）で解決されることを確認する。
    @Test
    void readsTheAuthModeAndActorHeaderAsStartupDoes() {
        assertEquals("signed", resolve(Map.of(
                "QWEN_MANAGED_AGENT_AUTH_MODE", " SIGNED ")).get("authMode"));
        assertEquals("open", resolve(Map.of(
                "QWEN_MANAGED_AGENT_AUTH_MODE", "open")).get("authMode"));
        Map<String, String> resolved = resolve(Map.of(
                "QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER", " X-Actor "));
        assertEquals("X-Actor", resolved.get("trustedActorHeader"));
        assertEquals("", resolve(Map.of()).get("trustedActorHeader"));
    }

    // 【補足】アップグレードコマンドが起動確認で接続する serverUrl / healthUrl / harnessBaseUrl が、
    // サーバーが実際に待ち受けるアドレス・ポート・スキームと一致することを網羅的に確認する。
    //   1. 既定値（127.0.0.1:8080、Harness は無効なので harnessOrigin=skip）
    //   2. 設定ファイル・SERVER_PORT・コマンドライン引数によるポート指定
    //   3. ワイルドカード（0.0.0.0 / ::）はループバックに読み替え、リンクローカルはゾーン付きで残す
    //   4. TLS（server.ssl.*）が有効なら https になる
    //   5. ポート 0（ランダム）や負値（待ち受けなし）では URL を決められないので空文字
    // harnessOrigin は "true"/"false"/"skip" の文字列で、事前チェックの Harness URL 判定結果を表す。
    @Test
    void reachesTheServerWhereItsConfigurationBindsIt() throws IOException {
        Map<String, String> defaults = resolve(Map.of());
        assertEquals("http://127.0.0.1:8080", defaults.get("serverUrl"));
        assertEquals("http://127.0.0.1:8080/actuator/health",
                defaults.get("healthUrl"));
        assertEquals("http://127.0.0.1:4170", defaults.get("harnessBaseUrl"));
        // The Harness is disabled by default, so the server never reads it.
        // 既定では Harness が無効なので、サーバーはこの値を読まない。
        assertEquals("skip", defaults.get("harnessOrigin"));
        assertEquals("true", resolve(Map.of(
                "QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true"))
                .get("harnessOrigin"));

        // The port in the launcher's file, where server.env cannot see it.
        // ランチャーのファイル内にあるポート。server.env からは見えない。
        Path config = write("config/application.yml", """
                server:
                  port: 9090
                qwen.managed-agent.harness.enabled: true
                qwen.managed-agent.harness.base-url: ' http://127.0.0.1:4171 '
                """);
        Map<String, String> file = resolve(additional(config));
        assertEquals("http://127.0.0.1:9090", file.get("serverUrl"));
        // As the server parses it, untrimmed, which the preflight fails.
        // サーバーは前後の空白を除かずに解析するので、事前検査でも失敗とする。
        assertEquals(" http://127.0.0.1:4171 ", file.get("harnessBaseUrl"));
        assertEquals("false", file.get("harnessOrigin"));
        assertEquals("http://127.0.0.1:9091",
                resolve(Map.of("SERVER_PORT", "9091")).get("serverUrl"));
        assertEquals("http://127.0.0.1:9092",
                resolve(Map.of(), "--server.port=9092").get("serverUrl"));

        // A wildcard serves the loopback interface of its family, and the
        // relaxed SERVER_ADDRESS outranks the packaged default too. A
        // link-local address keeps its zone, which the upgrade command
        // refuses, since no URL carries one.
        // ワイルドカードは同じアドレスファミリーのループバックも提供し、緩やかな名前の照合で得られる
        // SERVER_ADDRESS も同梱の既定値より優先する。リンクローカルアドレスはゾーンを保持するが、
        // それを含む URL を使えないためアップグレードコマンドは拒否する。
        Map<String, String> addresses = Map.of(
                "0.0.0.0", "http://127.0.0.1:8080",
                "::", "http://[::1]:8080",
                "0:0:0:0:0:0:0:1", "http://[::1]:8080",
                "10.1.2.3", "http://10.1.2.3:8080",
                "fe80::1%1", "http://[fe80:0:0:0:0:0:0:1%1]:8080",
                "", "http://127.0.0.1:8080");
        addresses.forEach((address, url) -> assertEquals(url,
                resolve(Map.of("QWEN_MANAGED_AGENT_SERVER_ADDRESS", address))
                        .get("serverUrl"), address));
        assertEquals("http://10.1.2.4:8080", resolve(Map.of(
                "SERVER_ADDRESS", "10.1.2.4")).get("serverUrl"));

        assertEquals("https://127.0.0.1:8443", resolve(Map.of(),
                "--server.port=8443", "--server.ssl.bundle=web")
                .get("serverUrl"));
        assertEquals("http://127.0.0.1:8080", resolve(Map.of(),
                "--server.ssl.enabled=false").get("serverUrl"));

        // 0 picks a port at start, and a negative one opens none.
        // 0なら起動時にポートを選び、負の値ならポートを開かない。
        for (String port : new String[] {"0", "-1"}) {
            Map<String, String> resolved =
                    resolve(Map.of(), "--server.port=" + port);
            assertEquals("", resolved.get("serverUrl"), port);
            assertEquals("", resolved.get("healthUrl"), port);
        }
    }

    // 【補足】様々な Harness URL（アンダースコアを含むホスト、ユーザー情報付き、クエリ・フラグメント付き、
    // 空白入り、http(s) 以外など）について、harnessOrigin が事前チェックと同じ判定（true/false）になることを確認する。
    // Harness が無効なら値は使われないので常に skip、プール構成（HARNESS_POOL_ENABLED）でも判定は行われる。
    // LinkedHashMap を使っているのは、失敗時にケースが挿入順で評価され再現しやすくするため【推測】。
    @Test
    void passesOnThePreflightsVerdictOnTheHarnessUrl() {
        // With the single Harness enabled, the preflight's harness row fails
        // each false one on its setting alone; the upgrade command refuses
        // start over them before it restarts the Harness.
        // 単一 Harness を有効にすると、事前検査の Harness 行は false になっている各設定について、
        // その設定自体を理由に失敗する。アップグレードコマンドも Harness を再起動する前にそれらの設定で
        // の起動を拒否する。
        Map<String, String> verdicts = new LinkedHashMap<>();
        verdicts.put("http://127.0.0.1:4170", "true");
        verdicts.put("https://harness.internal:4170/base", "true");
        verdicts.put("http://[::1]:4170", "true");
        verdicts.put("http://qwen_harness:4170", "false");
        verdicts.put("http://@127.0.0.1:4170", "false");
        verdicts.put("http://svc:s3cret@127.0.0.1:4170", "false");
        verdicts.put("http://127.0.0.1:4170/?", "false");
        verdicts.put("http://127.0.0.1:4170#x", "false");
        verdicts.put("http://127.0.0.1:4170/a b", "false");
        verdicts.put("ftp://127.0.0.1:4170", "false");
        verdicts.put("", "false");
        verdicts.put(" http://127.0.0.1:4170 ", "false");
        verdicts.forEach((url, verdict) -> assertEquals(verdict, resolve(
                Map.of(), "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.base-url=" + url)
                .get("harnessOrigin"), url));

        // Disabled, nothing reads the value: the Harness row skips before it
        // does, and the server never dials it.
        // 無効時にはその値を読むものはない。Harness 行は読む前にスキップし、サーバーもそこへ接続しない。
        for (String url : new String[] {"http://qwen_harness:4170",
                " http://127.0.0.1:4170 ", "http://127.0.0.1:4170"}) {
            assertEquals("skip", resolve(Map.of(),
                    "--qwen.managed-agent.harness.base-url=" + url)
                    .get("harnessOrigin"), url);
            assertEquals("skip", resolve(Map.of(
                    "QWEN_MANAGED_AGENT_HARNESS_ENABLED", "false"),
                    "--qwen.managed-agent.harness.base-url=" + url)
                    .get("harnessOrigin"), url);
        }
        // Pooled, the row skips too, but each member's connector reads it.
        // プール構成でも行はスキップするが、各メンバーのコネクターはこの値を読む。
        verdicts.forEach((url, verdict) -> assertEquals(verdict, resolve(
                Map.of("QWEN_MANAGED_AGENT_HARNESS_POOL_ENABLED", "true"),
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.base-url=" + url)
                .get("harnessOrigin"), url));
    }

    // 【補足】事前チェックの判定 harnessUrlVerdict() が、実際に Harness へ接続する QwenHostedHarnessConnector の
    // コンストラクタが受け入れるかどうかと完全に一致することを確認する。コネクターが例外を投げれば "false"、
    // 構築できれば "true" が期待値。ストア類は Mockito の mock() で中身のないダミーにしている（構築時の URL 検証だけが目的）。
    @Test
    void judgesTheHarnessUrlAsTheConnectorThatDialsItDoes() {
        // The connector is built from the one base-url and refuses it by the
        // preflight's rule; a pool builds each member's connector from the
        // same value, as HarnessConfigurationTest pins.
        // コネクターは1つの base-url から組み立て、事前検査と同じ規則で拒否する。プールの場合も同じ値
        // から各メンバーのコネクターを作ることを HarnessConfigurationTest で検証する。
        for (String url : new String[] {"http://127.0.0.1:4170",
                "https://harness.internal:4170/base", "http://[::1]:4170",
                "http://qwen_harness:4170", "http://@127.0.0.1:4170",
                "http://svc:s3cret@127.0.0.1:4170",
                "http://127.0.0.1:4170/?", "http://127.0.0.1:4170#x",
                "http://127.0.0.1:4170/a b", "ftp://127.0.0.1:4170",
                "proxy.test:4170", "", " http://127.0.0.1:4170 "}) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            ManagedAgentProperties.Harness harness = properties.getHarness();
            harness.setEnabled(true);
            harness.setBaseUrl(url);
            harness.setToken("token");
            harness.setCapabilityDigest("sha256:" + "a".repeat(64));
            boolean built;
            try {
                new QwenHostedHarnessConnector(properties,
                        mock(AgentStateStore.class),
                        mock(JdbcWorkspaceExecutionStore.class)).close();
                built = true;
            } catch (IllegalArgumentException | IllegalStateException refused) {
                built = false;
            }
            assertEquals(String.valueOf(built),
                    ManagedAgentPreflight.harnessUrlVerdict(harness), url);
        }
    }

    // 【補足】Spring Boot Actuator のヘルスチェック URL を、Spring Boot と同じ規則で組み立てられることを確認する。
    // 管理ポート（management.server.port）、管理アドレス、ベースパス（management.server.base-path /
    // management.endpoints.web.base-path）、path-mapping、TLS の引き継ぎ・上書きの各組み合わせを検証している。
    @Test
    void readsTheHealthEndpointAsSpringBootPlacesIt() {
        // A management port of its own binds every interface unless told
        // otherwise, whatever server.address says.
        // 管理用のポートを別に指定した場合、明示的に変更しなければ server.address に関係なく全
        // インターフェースにバインドする。
        Map<String, String> own = resolve(Map.of(
                "QWEN_MANAGED_AGENT_SERVER_ADDRESS", "10.1.2.3"),
                "--management.server.port=9091");
        assertEquals("http://10.1.2.3:8080", own.get("serverUrl"));
        assertEquals("http://127.0.0.1:9091/actuator/health",
                own.get("healthUrl"));
        // The server's own port, given again, shares its listener, where
        // the management base path does not apply.
        // サーバー自身のポートを再度指定すると同じリスナーを共有し、管理用のベースパスは適用されない。
        assertEquals("http://127.0.0.1:9090/actuator/health", resolve(Map.of(),
                "--server.port=9090", "--management.server.port=9090",
                "--management.server.base-path=/manage").get("healthUrl"));
        assertEquals("http://127.0.0.1:8080/actuator/health", resolve(Map.of(),
                "--management.server.port=8080").get("healthUrl"));
        for (String port : new String[] {"0", "-1"}) {
            assertEquals("", resolve(Map.of(),
                    "--management.server.port=" + port).get("healthUrl"), port);
        }
        assertEquals("http://[::1]:9091/manage/ops/healthz", resolve(Map.of(),
                "--management.server.port=9091",
                "--management.server.address=::1",
                "--management.server.base-path=manage/",
                "--management.endpoints.web.base-path=/ops/",
                "--management.endpoints.web.path-mapping.health=healthz")
                .get("healthUrl"));
        assertEquals("http://127.0.0.1:8080/health", resolve(Map.of(),
                "--management.endpoints.web.base-path=/").get("healthUrl"));
        // A blank mapping, such as an unset ${HEALTH_PATH:}, keeps the name.
        // 未設定の ${HEALTH_PATH:} が空文字列に展開される場合など、空のマッピングでは元の名前を維持
        // する。
        for (String mapping : new String[] {"", "   "}) {
            assertEquals("http://127.0.0.1:8080/actuator/health",
                    resolve(Map.of(),
                            "--management.endpoints.web.path-mapping.health="
                                    + mapping).get("healthUrl"),
                    "'" + mapping + "'");
        }

        // The server's TLS carries over unless management.server.ssl
        // replaces it.
        // management.server.ssl で置き換えない限り、サーバー側の TLS 設定を引き継ぐ。
        assertEquals("https://127.0.0.1:9091/actuator/health", resolve(Map.of(),
                "--server.ssl.bundle=web", "--management.server.port=9091")
                .get("healthUrl"));
        assertEquals("http://127.0.0.1:9091/actuator/health", resolve(Map.of(),
                "--server.ssl.bundle=web", "--management.server.port=9091",
                "--management.server.ssl.enabled=false").get("healthUrl"));
        assertEquals("https://127.0.0.1:9091/actuator/health", resolve(Map.of(),
                "--management.server.port=9091",
                "--management.server.ssl.bundle=ops").get("healthUrl"));
    }

    // 【補足】存在しないファイルを spring.config.import した場合、サーバーと同様に解決自体が例外で失敗することを確認する
    // （誤った値で処理を続けないため）。
    @Test
    void refusesAConfigurationTheServerWouldRefuse() throws IOException {
        Path config = write("config/application.yml",
                "spring.config.import: file:" + directory.resolve("missing.yml") + "\n");
        assertThrows(RuntimeException.class,
                () -> resolve(additional(config)));
    }

    // 【補足】エントリーポイント run() の出力形式を確認する。成功時は終了コード 0 で、PREFIX で始まる 1 行に
    // JSON を続けて標準出力へ書く（アップグレードスクリプトはこの PREFIX を目印に解析する）。失敗時は終了コード 1。
    // System.setOut/setErr で標準出力・標準エラーを一時的に差し替え、finally で必ず元に戻している。
    @Test
    void printsOneMarkedLine() throws IOException {
        PrintStream out = System.out;
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int status;
        try {
            System.setOut(new PrintStream(buffer, true, StandardCharsets.UTF_8));
            status = ResolvedConfiguration.run(new String[] {
                    "--qwen.managed-agent.runtime-broker.state-directory=/srv/run"});
        } finally {
            System.setOut(out);
        }
        assertEquals(0, status);
        String line = buffer.toString(StandardCharsets.UTF_8).strip();
        assertTrue(line.startsWith(ResolvedConfiguration.PREFIX), line);
        Map<?, ?> printed = new ObjectMapper().readValue(
                line.substring(ResolvedConfiguration.PREFIX.length()), Map.class);
        assertEquals("/srv/run", printed.get(STATE));

        PrintStream err = System.err;
        try {
            System.setErr(new PrintStream(new ByteArrayOutputStream(), true,
                    StandardCharsets.UTF_8));
            assertEquals(1, ResolvedConfiguration.run(new String[] {
                    "--spring.config.import=file:" + directory.resolve("none.yml")}));
        } finally {
            System.setErr(err);
        }
    }
}
