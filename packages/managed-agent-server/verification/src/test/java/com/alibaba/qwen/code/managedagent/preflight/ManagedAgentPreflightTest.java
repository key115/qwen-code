package com.alibaba.qwen.code.managedagent.preflight;

// 【補足】このファイルの役割: ManagedAgentPreflight（配布物のランチャーの --check で実行される
// 読み取り専用の事前チェック）の各チェック行を個別にテストする。
// 事前チェックは「行名・状態（PASS/WARN/FAIL/SKIP）・詳細（detail）・修正案（fix）」の Check を並べて出力し、
// 起動時や最初の Turn で初めて失敗するような設定ミスを、サーバー起動前に運用者へ知らせる。
// 主なテスト対象:
//   - harness 行: JDK の HttpServer で偽の Hosted Harness を立て、/capabilities の互換性検査とネゴシエーションを検証
//   - workers 行: /bin/sh のコピーを「node」として起動し、前回実行の取り残しワーカー検出を検証（Linux 限定）
//   - server-port 行: ポートの使用中判定（オフライン）と待ち受け確認（--online）
//   - credentials / config 行: 秘密を含むファイルのパーミッションとサービスアカウントからの可読性
//   - broker-url 行、schema 行（H2 + Flyway）、auth 行、ツールパス（toolPathCheck）など
// 共通の観点として「秘密や Harness 由来の信頼できない文字列を出力に漏らさない」「修正案が正しい設定場所を指す」を繰り返し確認している。


import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.sun.net.httpserver.HttpServer;
import org.flywaydb.core.Flyway;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.mock.env.MockEnvironment;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeFalse;

class ManagedAgentPreflightTest {
    // 【補足】テスト全体で使う正しい形式の capability digest（"sha256:" + 小文字 16 進 64 桁）。
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    // 【補足】capability digest の書式チェック isDigest() は「sha256: + 小文字 16 進 64 桁」だけを受け入れ、
    // 大文字や桁不足を拒否することを確認する。
    @Test
    void acceptsOnlyLowercaseSha256Digests() {
        assertTrue(ManagedAgentPreflight.isDigest(DIGEST));
        assertFalse(ManagedAgentPreflight.isDigest(
                "sha256:" + "A".repeat(64)));
        assertFalse(ManagedAgentPreflight.isDigest("sha256:abc"));
    }

    // 【補足】認証情報の暗号鍵（credential key）は Base64 で 32 バイト（AES-256 相当）でなければならないことを確認する。
    // encoded(n) は n バイトのゼロ配列を Base64 化するヘルパー。
    @Test
    void requiresA32ByteCredentialKey() {
        assertTrue(ManagedAgentPreflight.isCredentialKey(encoded(32)));
        assertFalse(ManagedAgentPreflight.isCredentialKey(encoded(31)));
        assertFalse(ManagedAgentPreflight.isCredentialKey("not-base64"));
    }

    // 【補足】capacity 行（--check の出力で DB 接続成功時に出る容量の目安）のテスト。H2 のインメモリ DB に
    // ma_runtime_binding / ma_runtime_session / ma_operation を作り、状態ごとの件数が集計されることを確認する。
    // あわせて、DB の論理レコードから物理プロセス数やメモリは分からないので "unknown" / "not measured" と
    // 明示し、実リソースについて断言しないことを検証している（README の capacity 行の説明と対応）。
    @Test
    void reportsDurableCapacityStatesWithoutClaimingPhysicalResources()
            throws Exception {
        try (Connection connection = DriverManager.getConnection(
                "jdbc:h2:mem:preflight-capacity;DB_CLOSE_DELAY=-1")) {
            try (var statement = connection.createStatement()) {
                statement.execute("CREATE TABLE ma_runtime_binding "
                        + "(binding_state VARCHAR(32))");
                statement.execute("CREATE TABLE ma_runtime_session "
                        + "(session_state VARCHAR(32))");
                statement.execute("CREATE TABLE ma_operation "
                        + "(state VARCHAR(32))");
                statement.execute("INSERT INTO ma_runtime_binding VALUES "
                        + "('READY'), ('READY'), ('DRAINING')");
                statement.execute("INSERT INTO ma_runtime_session VALUES "
                        + "('READY'), ('RELEASED')");
                statement.execute("INSERT INTO ma_operation VALUES "
                        + "('PENDING'), ('COMPLETED')");
            }

            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.capacityCheck(connection);

            assertEquals(ManagedAgentPreflight.Status.PASS, check.status());
            assertTrue(check.detail().contains("READY=2"));
            assertTrue(check.detail().contains("PENDING=1"));
            assertTrue(check.detail().contains("physical-processes=unknown"));
            assertTrue(check.detail().contains("memory=unknown"));
            assertTrue(check.detail().contains(
                    "idle-reclamation=not measured"));
        }
    }

    // 【補足】認証モード既定値（auto）のまま 0.0.0.0（外部公開）で待ち受ける設定は FAIL にすることを確認する。
    // 認証なしでネットワークに公開してしまう事故を防ぐ。
    @Test
    void rejectsAutoModeOnANonLoopbackBind() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentPreflight.Check check = ManagedAgentPreflight.authCheck(
                environment, new ManagedAgentProperties());
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
    }

    // 【補足】signed モード（署名付きリクエストで認証）を選んだのに署名鍵が無ければ FAIL になることを確認する。
    @Test
    void requiresASigningKeyForSignedMode() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    // 【補足】JDK 組み込みの HttpServer で偽の Harness を立て、harnessCheck() が /capabilities を取得して
    // プロトコル・ダイジェスト・Qwen Code バージョンが合えば PASS と、その文言を返すことを確認する。
    // 第 2 引数 "0.26.0" は配布マニフェストが期待する Qwen Code バージョン（null ならマニフェストなし）。
    @Test
    void probesTheHarnessCapabilitiesEndpoint() throws IOException {
        HttpServer server = capabilitiesServer(capabilities(DIGEST, ""));
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort();
            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.harnessCheck(harness(url), "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.PASS, check.status());
            assertEquals(url + "/capabilities compatible: Hosted Harness"
                    + " protocol 1, capability digest matches, Qwen Code 0.26.0",
                    check.detail());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】事前チェックは「最初のセッションが行うのと同じネゴシエーション」を Harness と行う。
    //   1. capability digest が違う Harness → FAIL。修正案は両側の環境変数名を示し、ダイジェスト値そのものは出力しない
    //   2. 必須機能（managed_session_journal_delta_v1）を広告しない古い Harness → FAIL、修正案は期待バージョンのインストール
    //   3. マニフェストが無い場合は具体的なバージョンを書かない修正案になる
    @Test
    void negotiatesWithTheHarnessAsTheFirstSessionDoes() throws IOException {
        String other = "sha256:" + "b".repeat(64);
        HttpServer mismatched = capabilitiesServer(capabilities(other, ""));
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(
                    harness("http://127.0.0.1:" + mismatched.getAddress().getPort()), null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertTrue(check.detail().endsWith(
                    "advertises another capability digest"), check.detail());
            // Without the credentials file, each side has its own variable.
            // 認証情報ファイルがない場合、両側がそれぞれ固有の変数を使う。
            assertEquals("give the Harness's QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST"
                    + " and the control plane's QWEN_MANAGED_AGENT_CAPABILITY_DIGEST"
                    + " the same value", check.fix());
            assertFalse(check.detail().contains(other), "the digest stays out");
        } finally {
            mismatched.stop(0);
        }
        HttpServer old = capabilitiesServer(capabilities(DIGEST, "")
                .replace("\"managed_session_journal_delta_v1\",", ""));
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(
                    harness("http://127.0.0.1:" + old.getAddress().getPort()),
                    "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertTrue(check.detail().endsWith("is not a compatible Hosted Harness:"
                    + " Endpoint does not advertise managed_session_journal_delta_v1"),
                    check.detail());
            assertEquals("install Qwen Code 0.26.0", check.fix());
            // Without a manifest the fix names no version.
            // マニフェストがなければ、修正の案内でバージョンを指定しない。
            assertEquals("install the Qwen Code version the distribution manifest names",
                    ManagedAgentPreflight.harnessCheck(harness("http://127.0.0.1:"
                            + old.getAddress().getPort()), null).fix());
        } finally {
            old.stop(0);
        }
    }

    // 【補足】「Harness に互換性がない」のと「ネゴシエーションの通信自体が失敗した」のを区別して報告することを確認する。
    // sequenceServer() で 1 回目（検査）だけ正常応答し、2 回目（ネゴシエーション）は切断（-1）または 503 を返す。
    // 通信失敗なら「到達可能か確認して再実行」という修正案になり、相手の応答本文（偽の PASS 行や制御文字を含む）は
    // 出力に混ぜない（端末出力の偽装防止）。URL にユーザー名・パスワードを含めた場合は秘密を出さずに FAIL にする。
    @Test
    void tellsAFailedCompatibilityRequestFromAnIncompatibleHarness() throws IOException {
        // The probe is answered; the negotiation's own request is not.
        // 最初の検査には応答があるが、ネゴシエーション自身の要求にはない。
        for (int second : new int[] {-1, 503}) {
            HttpServer server = sequenceServer(second);
            try {
                ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(
                        harness("http://127.0.0.1:" + server.getAddress().getPort()),
                        "0.26.0");
                assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
                assertFalse(check.detail().contains("is not a compatible Hosted Harness"),
                        check.detail());
                assertEquals("check that the Harness is reachable, then run --check again",
                        check.fix());
                assertTrue(check.detail().contains(second < 0
                        ? "did not answer the compatibility request"
                        : "answered the compatibility request with HTTP 503"), check.detail());
                // The response body is the Harness's text and stays out.
                // 応答本文は Harness 側のテキストなので、出力に含めない。
                assertFalse(check.detail().contains("forged"), check.detail());
            } finally {
                server.stop(0);
            }
        }
        HttpServer server = capabilitiesServer(capabilities(DIGEST, ""));
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(harness(
                    "http://user:secret@127.0.0.1:" + server.getAddress().getPort()), null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertFalse(check.detail().contains("secret"), check.detail());
            assertFalse(check.detail().contains("user:"), check.detail());
            assertTrue(check.fix().startsWith("set QWEN_MANAGED_AGENT_HARNESS_BASE_URL"),
                    check.fix());
        } finally {
            server.stop(0);
        }
        // A row that answers 503 names the URL it dialled.
        // 503 を受けた行には、実際に接続した URL を示す。
        HttpServer failing = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        failing.createContext("/capabilities", exchange -> {
            exchange.sendResponseHeaders(503, -1);
            exchange.close();
        });
        failing.start();
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(harness(
                    "http://127.0.0.1:" + failing.getAddress().getPort()), null);
            assertEquals("http://127.0.0.1:" + failing.getAddress().getPort()
                    + "/capabilities answered 503", check.detail());
        } finally {
            failing.stop(0);
        }
    }

    // Answers the first /capabilities request, then drops (-1) or answers
    // the next with that status and a body full of control characters.
    // 最初の /capabilities には応答し、次は切断する（-1）か、指定ステータスと制御文字の多い本文で応答
    // する。
    // 【補足】引数 second は 2 回目以降の応答: -1 なら何も返さず閉じる（切断）、正の値ならその HTTP ステータスで
    // 悪意ある本文（ANSI エスケープ \u001b[2J で画面消去し、"PASS harness forged" と偽装する文字列）を返す。
    // AtomicInteger はリクエスト処理スレッドから安全に回数を数えるため。
    private static HttpServer sequenceServer(int second) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        byte[] envelope = capabilities(DIGEST, "")
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        byte[] hostile = "upstream reset\n\u001b[2JPASS harness forged"
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        AtomicInteger requests = new AtomicInteger();
        server.createContext("/capabilities", exchange -> {
            if (requests.incrementAndGet() == 1) {
                exchange.getResponseHeaders().add("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, envelope.length);
                exchange.getResponseBody().write(envelope);
            } else if (second > 0) {
                exchange.sendResponseHeaders(second, hostile.length);
                exchange.getResponseBody().write(hostile);
            }
            exchange.close();
        });
        server.start();
        return server;
    }

    // 【補足】Harness が広告する Qwen Code バージョン（0.26.0）が配布物の想定（0.27.0）と違う場合、FAIL ではなく
    // WARN とし、想定バージョンのインストールを修正案に出すことを確認する。
    @Test
    void comparesTheHarnessVersionWithTheManifest() throws IOException {
        HttpServer server = capabilitiesServer(capabilities(DIGEST, ""));
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(
                    harness("http://127.0.0.1:" + server.getAddress().getPort()),
                    "0.27.0");
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertTrue(check.detail().endsWith("Qwen Code 0.26.0, but this"
                    + " distribution was built for 0.27.0"), check.detail());
            assertEquals("install Qwen Code 0.27.0", check.fix());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】Harness がバージョンを広告しない、または改行入りの不正なバージョン文字列（出力偽装の試み）を返す場合、
    // 比較できなかったと明示して WARN にすることを確認する。マニフェストが無ければ比較対象が無いので PASS。
    @Test
    void warnsWhenTheHarnessDoesNotAdvertiseAReadableVersion() throws IOException {
        HttpServer silent = capabilitiesServer(capabilities(DIGEST, "")
                .replace("\"qwenCodeVersion\":\"0.26.0\",", ""));
        HttpServer hostile = capabilitiesServer(capabilities(DIGEST, "")
                .replace("\"0.26.0\"", "\"0.26.0\\nPASS harness forged\""));
        try {
            for (HttpServer server : List.of(silent, hostile)) {
                String url = "http://127.0.0.1:" + server.getAddress().getPort();
                ManagedAgentPreflight.Check check =
                        ManagedAgentPreflight.harnessCheck(harness(url), "0.26.0");
                assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
                assertEquals(url + "/capabilities compatible: Hosted Harness protocol 1,"
                        + " capability digest matches, but it does not advertise a"
                        + " readable Qwen Code version, so it was not compared with 0.26.0",
                        check.detail());
                assertEquals("install Qwen Code 0.26.0", check.fix());
                // Without a manifest there is nothing to compare.
                // マニフェストがなければ比較できるものがない。
                ManagedAgentPreflight.Check unknown =
                        ManagedAgentPreflight.harnessCheck(harness(url), null);
                assertEquals(ManagedAgentPreflight.Status.PASS, unknown.status());
                assertEquals(url + "/capabilities compatible: Hosted Harness protocol 1,"
                        + " capability digest matches", unknown.detail());
            }
        } finally {
            silent.stop(0);
            hostile.stop(0);
        }
    }

    // 【補足】配布物のレイアウト（<root>/lib/server.jar と <root>/manifest.json）を一時ディレクトリに再現し、
    // java.class.path を書き換えて checks() 全体を実行する。harness 行が lib/ の隣のマニフェストから期待バージョンを
    // 読み取ることを確認する。System.setProperty はグローバル状態なので finally で必ず元に戻している。
    @Test
    void comparesTheHarnessVersionWithTheManifestBesideLib(@TempDir Path directory)
            throws IOException {
        Path lib = Files.createDirectories(directory.resolve("lib"));
        Path jar = Files.writeString(lib.resolve("server.jar"), "");
        Files.writeString(directory.resolve("manifest.json"),
                "{\"compatibility\":{\"qwenCodeVersion\":\"0.27.0\"}}");
        HttpServer server = capabilitiesServer(capabilities(DIGEST, ""));
        String classPath = System.getProperty("java.class.path");
        try {
            // The row reads the manifest the distribution ships beside lib/.
            // この行は配布物の lib/ の隣にあるマニフェストを読む。
            System.setProperty("java.class.path", jar.toString());
            ManagedAgentPreflight.Check harness = ManagedAgentPreflight.checks(
                    new String[] {
                        "--qwen.managed-agent.harness.enabled=true",
                        "--qwen.managed-agent.harness.base-url=http://127.0.0.1:"
                                + server.getAddress().getPort(),
                        "--qwen.managed-agent.harness.token=" + "e".repeat(64),
                        "--qwen.managed-agent.harness.capability-digest=" + DIGEST,
                        "--qwen.managed-agent.runtime-broker.enabled=false",
                        "--server.port=0",
                        "--spring.datasource.url=",
                    }).stream().filter(check -> check.name().equals("harness"))
                    .findFirst().orElseThrow();
            assertEquals(ManagedAgentPreflight.Status.WARN, harness.status(),
                    harness.detail());
            assertTrue(harness.detail().endsWith(
                    "this distribution was built for 0.27.0"), harness.detail());
            assertEquals("install Qwen Code 0.27.0", harness.fix());
        } finally {
            System.setProperty("java.class.path", classPath);
            server.stop(0);
        }
    }

    // 【補足】ロードバランサー越しなどで検査（probe）とネゴシエーションが別インスタンスに届く状況を、
    // 1 回目と 2 回目で異なる本文を返すサーバーで再現する。バージョンは probe から、プロトコルはネゴシエーションから
    // 読むという役割分担になっていることを確認する。
    @Test
    void readsTheVersionFromTheProbeAndTheProtocolFromTheNegotiation()
            throws IOException {
        // The probe meets one instance behind the origin, the negotiation
        // another: the row must not describe both as if they were one.
        // 最初の検査とネゴシエーションが同じオリジンの背後で異なるインスタンスに届くため、両者を同一
        // インスタンスのように記述してはならない。
        String probe = capabilities(DIGEST, "")
                .replace("\"qwenCodeVersion\":\"0.26.0\"",
                        "\"qwenCodeVersion\":\"0.27.0\"");
        HttpServer server = capabilitiesServer(List.of(probe, capabilities(DIGEST, "")));
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort();
            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.harnessCheck(harness(url), "0.27.0");
            assertEquals(ManagedAgentPreflight.Status.PASS, check.status(),
                    check.detail());
            assertEquals(url + "/capabilities compatible: Hosted Harness protocol 1,"
                    + " capability digest matches, Qwen Code 0.27.0", check.detail());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】有効にしたワークスペースツール（files / shell / MCP）に対応するライフサイクルプロファイルを
    // Harness が提供しているかを検査することを確認する。
    //   1. files 有効なのに hosted-workspace-files/1 が無い → FAIL
    //   2. shell 有効なのに hosted-workspace-shell/1 が無い → FAIL。環境変数 QWEN_HOSTED_LIFECYCLE_V2_PROFILES は
    //      一覧全体を置き換えるので、修正案には既存のプロファイルも含めた完全な値を示す
    //   3. AgentDefinition が選べるプロファイル（definitionToolProfiles）に MCP があれば hosted-workspace-mcp/1 も必要
    //   4. shell + MCP には features の workspace-shell-mcp/1 が必要で、無ければ WARN（Harness のアップグレードを案内）
    @Test
    void requiresTheLifecycleTheWorkspaceToolsNeed() throws IOException {
        // D3: ordinary files needs lifecycle v2 (external-files keeps v1).
        // D3。通常の files はライフサイクル v2 が必要で、external-files は v1 を使い続ける。
        HttpServer textOnly = capabilitiesServer(capabilities(DIGEST, "")
                .replace("\"lifecycleProtocolVersion\":1,", ""));
        HttpServer filesOnly = capabilitiesServer(
                capabilities(DIGEST, "\"hosted-workspace-files/1\""));
        try {
            ManagedAgentProperties files = harness(
                    "http://127.0.0.1:" + textOnly.getAddress().getPort());
            files.getHarness().setWorkspaceFilesEnabled(true);
            ManagedAgentPreflight.Check noFiles =
                    ManagedAgentPreflight.harnessCheck(files, null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, noFiles.status());
            assertTrue(noFiles.detail().endsWith("does not offer hosted-workspace-files/1"),
                    noFiles.detail());
            ManagedAgentProperties shell = harness(
                    "http://127.0.0.1:" + filesOnly.getAddress().getPort());
            shell.getHarness().setWorkspaceFilesEnabled(true);
            shell.getHarness().setWorkspaceShellEnabled(true);
            ManagedAgentPreflight.Check noShell =
                    ManagedAgentPreflight.harnessCheck(shell, null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, noShell.status());
            assertEquals("add hosted-workspace-shell/1 to QWEN_HOSTED_LIFECYCLE_V2_PROFILES"
                    + " in the Harness environment; an explicit value replaces the whole"
                    + " list, so set it to hosted-workspace-files/1,hosted-workspace-shell/1", noShell.fix());
            // Profiles an AgentDefinition may select need their lifecycle too.
            // AgentDefinition が選べるプロファイルにも、それぞれのライフサイクルが必要である。
            ManagedAgentProperties mcp = harness(
                    "http://127.0.0.1:" + filesOnly.getAddress().getPort());
            mcp.getHarness().setWorkspaceFilesEnabled(true);
            mcp.setDefinitionToolProfiles(List.of("hosted-workspace-files/1",
                    "hosted-workspace-files/3", "hosted-workspace-mcp/1"));
            ManagedAgentPreflight.Check noMcp = ManagedAgentPreflight.harnessCheck(mcp, null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, noMcp.status());
            assertTrue(noMcp.detail().endsWith("does not offer hosted-workspace-mcp/1"),
                    noMcp.detail());
        } finally {
            textOnly.stop(0);
            filesOnly.stop(0);
        }
        // The fix keeps what the Harness already offers: the variable
        // replaces the whole list.
        // この変数は一覧全体を置き換えるため、修正の案内には Harness がすでに提供しているものも残す。
        HttpServer mcpOnly = capabilitiesServer(
                capabilities(DIGEST, "\"hosted-workspace-mcp/1\""));
        try {
            ManagedAgentProperties shell = harness(
                    "http://127.0.0.1:" + mcpOnly.getAddress().getPort());
            shell.getHarness().setWorkspaceFilesEnabled(true);
            shell.getHarness().setWorkspaceShellEnabled(true);
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(shell, null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertTrue(check.fix().endsWith("so set it to"
                    + " hosted-workspace-mcp/1,hosted-workspace-files/1,hosted-workspace-shell/1"), check.fix());
        } finally {
            mcpOnly.stop(0);
        }
        HttpServer withShell = capabilitiesServer(
                capabilities(DIGEST, "\"hosted-workspace-files/1\",\"hosted-workspace-shell/1\""));
        HttpServer withShellMcp = capabilitiesServer(
                capabilities(DIGEST, "\"hosted-workspace-files/1\",\"hosted-workspace-shell/1\"").replace(
                        "\"lifecycleProtocolVersion\":1,",
                        "\"features\":[\"workspace-shell-mcp/1\"],\"lifecycleProtocolVersion\":1,"));
        try {
            ManagedAgentProperties shell = harness(
                    "http://127.0.0.1:" + withShell.getAddress().getPort());
            shell.getHarness().setWorkspaceFilesEnabled(true);
            shell.getHarness().setWorkspaceShellEnabled(true);
            // Shell Sessions that pin MCP servers need workspace-shell-mcp/1.
            // The version matches, so the fix names the missing capability.
            // MCP サーバーを固定する Shell セッションには workspace-shell-mcp/1 が必要。
            // バージョンは一致するため、修正の案内では足りない機能を名指しする。
            ManagedAgentPreflight.Check noShellMcp =
                    ManagedAgentPreflight.harnessCheck(shell, "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.WARN, noShellMcp.status());
            assertTrue(noShellMcp.detail().endsWith("but it does not offer"
                    + " workspace-shell-mcp/1, so Shell Sessions whose agent pins MCP"
                    + " servers fail"), noShellMcp.detail());
            assertFalse(noShellMcp.fix().startsWith("install Qwen Code"),
                    noShellMcp.fix());
            assertTrue(noShellMcp.fix().startsWith("upgrade the Harness to a build"
                    + " that offers workspace-shell-mcp/1"), noShellMcp.fix());
            shell.getHarness().setBaseUrl(
                    "http://127.0.0.1:" + withShellMcp.getAddress().getPort());
            ManagedAgentPreflight.Check shellMcp = ManagedAgentPreflight.harnessCheck(shell, null);
            assertEquals(ManagedAgentPreflight.Status.PASS, shellMcp.status(),
                    shellMcp.detail());
        } finally {
            withShell.stop(0);
            withShellMcp.stop(0);
        }
    }

    // 【補足】findManifest() がクラスパスの複数エントリを順に調べ、lib/ の親にある manifest.json を見つけること、
    // manifestQwenCodeVersion() がバージョンを読み、項目が無い・ファイルが無い場合は null を返すことを確認する。
    @Test
    void readsTheQwenCodeVersionFromTheManifestBesideLib(@TempDir Path directory)
            throws IOException {
        Path lib = Files.createDirectories(directory.resolve("lib"));
        Path jar = Files.writeString(lib.resolve("server.jar"), "");
        // Two levels below the root, so the first entry resolves nothing.
        // ルートの2階層下なので、最初のエントリからは何も解決できない。
        Path elsewhere = Files.createDirectories(directory.resolve("elsewhere/deep"));
        Path other = Files.writeString(elsewhere.resolve("other.jar"), "");
        Path manifest = Files.writeString(directory.resolve("manifest.json"),
                "{\"compatibility\":{\"qwenCodeVersion\":\"0.26.0\"}}");
        // The manifest the database row reads, found from any classpath
        // entry: the first one resolves to nothing.
        // データベースの行が読むマニフェストは、どのクラスパスエントリからでも探す。最初のエントリからは
        // 何も解決できない。
        assertEquals(manifest, ManagedAgentPreflight.findManifest(
                other + java.io.File.pathSeparator + jar));
        assertEquals("0.26.0", ManagedAgentPreflight.manifestQwenCodeVersion(manifest));
        Files.writeString(manifest, "{\"compatibility\":{}}");
        assertNull(ManagedAgentPreflight.manifestQwenCodeVersion(manifest));
        Files.delete(manifest);
        assertNull(ManagedAgentPreflight.manifestQwenCodeVersion(manifest));
    }

    // 【補足】ここから数個のテストは「前回の実行から取り残された Runtime ワーカー（ローカルプロセス）」の検出
    // （workersCheck）を扱う。Linux の /proc を使うため @EnabledOnOs(LINUX) で Linux 限定にしている。
    // このテストは、設定された node 実行ファイル（ここでは /bin/sh のコピー）から起動されたワーカーを検出できること、
    // シンボリックリンク経由で設定した場合も実体パスで比較して検出できることを確認する。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsAWorkerStartedFromTheConfiguredExecutable(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        // A copy, because /proc/<pid>/exe resolves a symlink back to its target.
        // /proc/<pid>/exe はシンボリックリンクの参照先を示すので、ここではコピーを使う。
        Path runtime = Files.copy(Path.of("/bin/sh"), directory.resolve("qwen-runtime"),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        runtime.toFile().setExecutable(true);
        properties.getRuntimeBroker().setNodeExecutable(runtime.toString());
        Process worker = worker(runtime, state);
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status(),
                    check.detail());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + worker.pid() + ")", check.detail());
        } finally {
            reap(worker);
        }
        // The same binary reached through a symlink: /proc names the target,
        // so the configured path has to be resolved before it is compared.
        // シンボリックリンク経由で同じ実行ファイルに到達する場合、/proc は参照先を示す。
        // 設定したパスも解決したうえで比較する必要がある。
        Path link = Files.createSymbolicLink(directory.resolve("current"), runtime);
        properties.getRuntimeBroker().setNodeExecutable(link.toString());
        Process throughLink = worker(link, state);
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(throughLink.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status(),
                    check.detail());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + throughLink.pid() + ")", check.detail());
        } finally {
            reap(throughLink);
        }
    }

    // 【補足】ワーカー判定の条件（実行ファイル・作業ディレクトリ＝状態ディレクトリ・argv の末尾マーカー）を確認する。
    // 状態ディレクトリ外のワーカー、マーカーの無いプロセス、マーカーを真似たプロセス、別プログラムは数えない。
    // また修正案と判定がモードで変わること:
    //   - 非永続 Broker: 起動前に systemctl kill で止めるよう案内
    //   - 永続（durableLocalProcess）Broker: 再起動後に引き継ぐので kill を勧めない。オンライン時は SKIP
    //   - オンライン（サーバー稼働中）で親プロセスが生きているワーカーはサーバーのものなので PASS
    //   - 事前チェック自身のプロセスは除外、local-process 以外の provisioner や Broker 無効なら SKIP
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsRuntimeWorkersLeftFromAnEarlierRun(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        Path elsewhere = Files.createDirectory(directory.resolve("elsewhere"));
        ManagedAgentProperties properties = workerProperties(state);
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        Path node = node(directory);
        // Workers run `node <entry> managed-runtime-worker` in the state directory.
        // ワーカーは状態ディレクトリで node <entry> managed-runtime-worker を実行する。
        Process worker = worker(node, state);
        Process other = worker(node, elsewhere);
        Process notWorker = new ProcessBuilder(node.toString(), "-c", "sleep 60 & wait")
                .directory(state.toFile()).start();
        // The marker without the entry before it, or from another program,
        // is not a worker.
        // 直前にエントリがないマーカーや、別のプログラムのマーカーはワーカーを示さない。
        Process imitation = new ProcessBuilder(node.toString(), "-c", "sleep 60 & wait",
                "-f", "managed-runtime-worker").directory(state.toFile()).start();
        Process diagnostic = new ProcessBuilder("tail", "-f", "/dev/null",
                "managed-runtime-worker").directory(state.toFile()).start();
        try {
            ProcessHandle.Info info = worker.toHandle().info();
            assertTrue(ManagedAgentPreflight.isWorkerCommand(info.command().orElseThrow(),
                    info.arguments().orElseThrow(), null), "the fixture keeps its argv");
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle(), other.toHandle(),
                            notWorker.toHandle(), imitation.toHandle(),
                            diagnostic.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + worker.pid() + ")", check.detail());
            assertTrue(check.fix().startsWith("stop them before starting the server:"
                    + " systemctl kill --kill-whom=all"), check.fix());
            // A durable Broker adopts them, so the fix does not ask for a kill.
            // 永続状態を使う Broker がこれらのワーカーを引き継ぐため、修正案で強制終了を勧めない。
            properties.getRuntimeBroker().setDurableLocalProcess(true);
            ManagedAgentPreflight.Check durable = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, durable.status());
            assertTrue(durable.fix().startsWith("a durable Broker adopts them"),
                    durable.fix());
            // Online, a durable Broker's adopted workers look like leftovers.
            // オンライン時には、永続状態を使う Broker が引き継いだワーカーが取り残されたワーカーのように
            // 見える。
            ManagedAgentPreflight.Check adopted = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), true);
            assertEquals(ManagedAgentPreflight.Status.SKIP, adopted.status());
            assertTrue(adopted.detail().startsWith("online: the running durable Broker"),
                    adopted.detail());
            // Online, a worker that still has its parent belongs to the server.
            // オンライン時、親プロセスが存続するワーカーはサーバーに属する。
            properties.getRuntimeBroker().setDurableLocalProcess(false);
            ManagedAgentPreflight.Check owned = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle()), true);
            assertEquals(ManagedAgentPreflight.Status.PASS, owned.status());
            assertEquals("online: no Runtime worker outlived an earlier run",
                    owned.detail());
            // The preflight process never counts itself.
            // 事前検査のプロセス自身を数えることはない。
            assertEquals(ManagedAgentPreflight.WorkerMatch.MATCH,
                    ManagedAgentPreflight.workerMatch(worker.toHandle(),
                            state.toRealPath(), ProcessHandle.current().pid(), null));
            assertEquals(ManagedAgentPreflight.WorkerMatch.OTHER,
                    ManagedAgentPreflight.workerMatch(worker.toHandle(),
                            state.toRealPath(), worker.pid(), null));
        } finally {
            for (Process process : List.of(worker, other, notWorker, imitation, diagnostic)) {
                reap(process);
            }
        }
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .workersCheck(properties, () -> List.of(worker.toHandle()), false).status());
        properties.getRuntimeBroker().setProvisioner("static");
        ManagedAgentPreflight.Check noRuntime = ManagedAgentPreflight
                .workersCheck(properties, List::of, false);
        assertEquals(ManagedAgentPreflight.Status.SKIP, noRuntime.status());
        assertEquals("no local-process Runtime configured", noRuntime.detail());
        properties.getRuntimeBroker().setProvisioner("local-process");
        properties.getRuntimeBroker().setEnabled(false);
        // Online reports the same reason when no worker can exist.
        // ワーカーが存在し得ない場合、オンラインでも同じ理由を報告する。
        ManagedAgentPreflight.Check disabled = ManagedAgentPreflight
                .workersCheck(properties, List::of, true);
        assertEquals(ManagedAgentPreflight.Status.SKIP, disabled.status());
        assertEquals("no local-process Runtime configured", disabled.detail());
    }

    // 【補足】別ユーザーのワーカーのように /proc/<pid>/exe や cwd が読めないプロセスは、ワーカーでないと断定できないので
    // WARN にし、root かサービスアカウントで再実行するよう案内することを確認する。handle() で読めない状態を模擬している。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void warnsWhenAWorkerCannotBeInspected(@TempDir Path directory)
            throws IOException {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        // Another uid's worker reads as this: its argv is world-readable,
        // /proc/<pid>/exe and cwd are not. Its pid is not one this run has.
        // 別 UID のワーカーはこの状態に見える。argv は誰でも読めるが /proc/<pid>/exe と cwd は読めず、
        // その PID は今回の実行が持つものではない。
        long foreign = ProcessHandle.current().pid() + 100_000L;
        ProcessHandle unreadable = handle(foreign, Optional.empty(),
                Optional.of(new String[] {"/opt/qwen-code/dist/cli.js",
                        "managed-runtime-worker"}));
        ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                properties, () -> List.of(unreadable), false);
        assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
        assertEquals("1 process(s) matching the Runtime worker command line"
                + " could not be inspected, so leftover workers were not ruled out",
                check.detail());
        assertEquals("run --check as root or as the service account", check.fix());
        // An ordinary process without the argv stays out of the count.
        // 該当する argv がない通常のプロセスは件数に含めない。
        ProcessHandle other = handle(foreign, Optional.empty(),
                Optional.of(new String[] {"-f", "/dev/null"}));
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .workersCheck(properties, () -> List.of(other), false).status());
    }

    // 【補足】確認できたワーカーと、調べられなかったプロセスが混在する場合、両方を 1 行にまとめて報告することを確認する。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsBothLeftoversAndUninspectedWorkers(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        Process worker = worker(node(directory), state);
        ProcessHandle unreadable = handle(ProcessHandle.current().pid() + 100_000L,
                Optional.empty(), Optional.of(new String[] {
                        "/opt/qwen-code/dist/cli.js", "managed-runtime-worker"}));
        try {
            // The pid list is not the whole answer, so the row says so.
            // PID 一覧は結果のすべてではないので、報告にもその旨を示す。
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(worker.toHandle(), unreadable), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + worker.pid() + "); 1 more matching process(es) could not be"
                    + " inspected, so leftover workers were not ruled out",
                    check.detail());
            assertTrue(check.fix().endsWith(
                    "run --check as root or as the service account"), check.fix());
        } finally {
            reap(worker);
        }
    }

    // 【補足】複数のワーカーがいる場合、PID を昇順に並べてすべて列挙することを確認する（走査順に依存しない安定した出力）。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void listsEveryLeftoverWorker(@TempDir Path directory) throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        Path node = node(directory);
        Process first = worker(node, state);
        Process second = worker(node, state);
        try {
            // The order the scan reports them in is not the order printed.
            // 走査で報告される順序と表示順は異なる。
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(second.toHandle(), first.toHandle()), false);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            long low = Math.min(first.pid(), second.pid());
            long high = Math.max(first.pid(), second.pid());
            assertEquals("2 Runtime worker(s) of an earlier run are alive (pid "
                    + low + ", " + high + ")", check.detail());
        } finally {
            first.destroyForcibly().waitFor();
            second.destroyForcibly().waitFor();
        }
    }

    // A ProcessHandle whose /proc entry this run cannot read or does not have.
    // 今回の実行では /proc のエントリがないか、読み取れない ProcessHandle。
    // 【補足】テスト用の ProcessHandle を匿名クラスで自作するヘルパー。command（実行ファイル）や arguments（argv）を
    // 自由に与えられるため、実際には作れない「他ユーザーのプロセス」などの状態を再現できる。
    private static ProcessHandle handle(long pid, Optional<String> command,
            Optional<String[]> arguments) {
        ProcessHandle.Info info = new ProcessHandle.Info() {
            public Optional<String[]> arguments() {
                return arguments;
            }

            public Optional<String> command() {
                return command;
            }

            public Optional<String> commandLine() {
                return Optional.empty();
            }

            public Optional<String> user() {
                return Optional.empty();
            }

            public Optional<java.time.Instant> startInstant() {
                return Optional.empty();
            }

            public Optional<java.time.Duration> totalCpuDuration() {
                return Optional.empty();
            }
        };
        return new ProcessHandle() {
            public long pid() {
                return pid;
            }

            public Optional<ProcessHandle> parent() {
                return Optional.empty();
            }

            public ProcessHandle.Info info() {
                return info;
            }

            public java.util.stream.Stream<ProcessHandle> children() {
                return java.util.stream.Stream.empty();
            }

            public java.util.stream.Stream<ProcessHandle> descendants() {
                return java.util.stream.Stream.empty();
            }

            public boolean isAlive() {
                return true;
            }

            public java.util.concurrent.CompletableFuture<ProcessHandle> onExit() {
                return new java.util.concurrent.CompletableFuture<>();
            }

            public boolean supportsNormalTermination() {
                return false;
            }

            public boolean destroy() {
                return false;
            }

            public boolean destroyForcibly() {
                return false;
            }

            public int compareTo(ProcessHandle other) {
                return Long.compare(pid, other.pid());
            }
        };
    }

    // 【補足】オンラインモードでも、親（サーバー）が既に終了して孤児になったワーカーは取り残しとして WARN にすることを確認する。
    // sh -c で中継シェルからバックグラウンド起動し、echo $! で PID を受け取ることで、親が居なくなった状態を作る。
    // exec が完了して argv がワーカーのものになるまで最大 5 秒ポーリングしてから検査する。サーバー稼働中なので
    // 修正案はサービス全体を止める kill ではなく、サービスを止めずに回収する方法になる。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void reportsAWorkerWhoseServerIsGoneEvenOnline(@TempDir Path directory)
            throws Exception {
        Path state = Files.createDirectory(directory.resolve("state"));
        ManagedAgentProperties properties = workerProperties(state);
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        // An intermediate shell exits, so the worker is reparented as a
        // stopped server's workers are. It starts in the state directory, so
        // the check cannot run before a `cd` lands, and its output cannot hold
        // the launcher's pipe open.
        // 中継のシェルが終了し、停止したサーバーのワーカーと同じように親プロセスが変わる。
        // 最初から状態ディレクトリで起動するため cd の反映より先に検査されることがなく、その出力が起動元
        // のパイプを開いたままにすることもない。
        Process launcher = new ProcessBuilder("sh", "-c",
                "\"$1\" -c 'sleep 60 & wait' /opt/qwen-code/dist/cli.js"
                        + " managed-runtime-worker >/dev/null 2>&1 & echo $!", "launcher",
                node(directory).toString()).directory(state.toFile()).start();
        long orphan = Long.parseLong(new java.io.BufferedReader(
                new java.io.InputStreamReader(launcher.getInputStream(),
                        java.nio.charset.StandardCharsets.UTF_8)).readLine().trim());
        launcher.waitFor();
        ProcessHandle handle = ProcessHandle.of(orphan).orElseThrow();
        // $! names the child at fork; until its own exec lands, /proc holds
        // the launcher's argv and the worker does not match yet.
        // $! は fork 時の子を指す。子自身の exec が適用されるまでは /proc に起動元の argv があり、
        // まだワーカーの条件に一致しない。
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (System.nanoTime() < deadline && !endsWithWorkerMarker(handle)) {
            Thread.sleep(10);
        }
        try {
            assertTrue(endsWithWorkerMarker(handle), "the worker reached its exec");
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.workersCheck(
                    properties, () -> List.of(handle), true);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + orphan + ")", check.detail());
            // The service is running, so the fix does not advise a cgroup-wide
            // kill that would stop it.
            // サーバーが動作中なので、それまで停止してしまう cgroup 全体の強制終了を修正案に載せない。
            assertFalse(check.fix().startsWith("stop them before starting the server"),
                    check.fix());
            assertTrue(check.fix().startsWith("online: to reap them without stopping"
                    + " the service"), check.fix());
        } finally {
            handle.descendants().forEach(ProcessHandle::destroyForcibly);
            handle.destroyForcibly();
        }
    }

    // 【補足】argv の最後が "managed-runtime-worker" か（＝exec が完了しワーカーとして見える状態か）を判定する。
    private static boolean endsWithWorkerMarker(ProcessHandle handle) {
        return handle.info().arguments()
                .map(arguments -> arguments.length > 0
                        && "managed-runtime-worker".equals(
                                arguments[arguments.length - 1]))
                .orElse(false);
    }

    // 【補足】状態ディレクトリをシンボリックリンクで設定しても実体パスでワーカーを照合できること、
    // 削除・再作成された同名ディレクトリを保持するワーカーも検出できることを確認する。
    // ディレクトリがまだ無い場合は SKIP、パスがファイル配下で解決できない場合は「存在しない」と混同せず WARN にする。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void findsWorkersThroughTheStateDirectorysRealPath(@TempDir Path directory)
            throws Exception {
        Path real = Files.createDirectory(directory.resolve("real"));
        Path link = Files.createSymbolicLink(directory.resolve("link"), real);
        ManagedAgentProperties properties = workerProperties(link);
        Path node = node(directory);
        Process linked = worker(node, real);
        Path removed = Files.createDirectory(directory.resolve("removed"));
        Process stale = worker(node, removed);
        try {
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + linked.pid() + ")", ManagedAgentPreflight.workersCheck(
                            properties, () -> List.of(linked.toHandle()), false).detail());
            // A worker keeps a state directory that was removed and created again.
            // ワーカーは、一度削除されて同じパスに作り直された状態ディレクトリを保持している。
            Files.delete(removed);
            Files.createDirectory(removed);
            properties.getRuntimeBroker().setStateDirectory(removed.toString());
            assertEquals("1 Runtime worker(s) of an earlier run are alive (pid "
                    + stale.pid() + ")", ManagedAgentPreflight.workersCheck(
                            properties, () -> List.of(stale.toHandle()), false).detail());
        } finally {
            reap(linked);
            reap(stale);
        }
        properties.getRuntimeBroker().setStateDirectory(
                directory.resolve("missing").toString());
        ManagedAgentPreflight.Check missing =
                ManagedAgentPreflight.workersCheck(properties, List::of, false);
        assertEquals(ManagedAgentPreflight.Status.SKIP, missing.status());
        assertEquals("state directory does not exist yet", missing.detail());
        // A path that cannot be resolved is not a missing directory.
        // パスが解決できない場合と、ディレクトリが存在しない場合は区別する。
        Path file = Files.writeString(directory.resolve("file"), "");
        properties.getRuntimeBroker().setStateDirectory(file.resolve("child").toString());
        ManagedAgentPreflight.Check unreadable =
                ManagedAgentPreflight.workersCheck(properties, List::of, false);
        assertEquals(ManagedAgentPreflight.Status.WARN, unreadable.status());
        assertFalse(unreadable.detail().contains("does not exist yet"), unreadable.detail());
    }

    // 【補足】Broker 有効・状態ディレクトリ指定だけの最小構成を作るヘルパー（provisioner は既定の local-process）。
    private static ManagedAgentProperties workerProperties(Path state) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setStateDirectory(state.toString());
        return properties;
    }

    // A copy of sh named node: the command preflight reads is the
    // executable's own path.
    // node という名前にした sh のコピーを使う。事前検査が読むコマンドは実行ファイル自身のパスである。
    private static Path node(Path directory) throws IOException {
        Path node = Files.copy(Path.of("/bin/sh"), directory.resolve("node"),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        node.toFile().setExecutable(true);
        return node;
    }

    // `sleep & wait` keeps the shell in place, as a lone command would not
    // under bash, so the worker's argv survives on every /bin/sh.
    // sleep & wait ならシェルがそのまま残り、どの /bin/sh でもワーカーの argv を維持できる。bash
    // ではコマンドが1つだけだとシェルが残らない。
    private static Process worker(Path node, Path directory) throws IOException {
        return new ProcessBuilder(node.toString(), "-c", "sleep 60 & wait",
                "/opt/qwen-code/dist/cli.js", "managed-runtime-worker")
                .directory(directory.toFile()).start();
    }

    // The shell's `sleep 60` child outlives it unless it is killed too.
    // シェルの子 sleep 60 も終了させないと、シェル終了後も動き続ける。
    private static void reap(Process process) throws InterruptedException {
        process.descendants().forEach(ProcessHandle::destroyForcibly);
        process.destroyForcibly().waitFor();
    }

    // 【補足】ポート行の挙動を確認する。オフライン（既定）では「ポートにバインドできるか」を調べ、使用中なら FAIL で
    // --online を案内する。オンライン（--online）ではサーバー稼働中を前提に「そのポートで待ち受けているか」を接続して調べる。
    // 0.0.0.0 はループバックに読み替えて接続する。--online の値の解釈（true/false/不正値、最後の指定が優先）、
    // 名前解決できないホストの報告もあわせて確認している。statuses() は "行名:状態" の一覧を返すヘルパー。
    @Test
    void checksTheListenersInsteadOfBindingThemOnline() throws IOException {
        // Nothing accepts, so the backlog holds every connect below.
        // 接続を受け付ける処理がないため、以下の全接続がバックログに入る。
        try (java.net.ServerSocket listener = new java.net.ServerSocket(0, 50,
                java.net.InetAddress.getLoopbackAddress())) {
            ManagedAgentPreflight.Check open = ManagedAgentPreflight.listeningCheck(
                    "server", "0.0.0.0", listener.getLocalPort());
            assertEquals(ManagedAgentPreflight.Status.PASS, open.status());
            assertEquals("127.0.0.1:" + listener.getLocalPort()
                    + " is listening (online)", open.detail());
            int live = listener.getLocalPort();
            // --online=true reads as --online; another value fails.
            // --online=true は --online として扱い、これ以外の指定値はこのケースで失敗する。
            List<String> valued = statuses("--check", "--online=true", "--server.port=" + live);
            assertTrue(valued.contains("server-port:PASS"), valued.toString());
            List<String> invalid = statuses("--check", "--online=maybe", "--server.port=" + live);
            assertTrue(invalid.contains("online:FAIL"), invalid.toString());
            // A malformed value still runs the remaining rows offline.
            // 値が不正でも、残りの行はオフラインで実行する。
            assertTrue(invalid.contains("server-port:FAIL"), invalid.toString());
            // Offline, the busy port's fix points at --online.
            // オフラインでポートが使用中の場合、修正の案内は --online を示す。
            ManagedAgentPreflight.Check busy = ManagedAgentPreflight.checks(new String[] {
                    "--check", "--server.port=" + live, "--spring.datasource.url="})
                    .stream().filter(check -> check.name().equals("server-port"))
                    .findFirst().orElseThrow();
            assertEquals(ManagedAgentPreflight.Status.FAIL, busy.status());
            assertTrue(busy.fix().endsWith("run --check --online"), busy.fix());
        }
        int closed;
        try (java.net.ServerSocket probe = new java.net.ServerSocket(0)) {
            closed = probe.getLocalPort();
        }
        // --online=false turns the mode off again: a free port binds, and the
        // last spelling on the command line wins.
        // --online=false でモードを再び無効にする。空きポートならバインドでき、コマンドラインで最後に
        // 指定した形式が優先される。
        List<String> offline = statuses("--check", "--online=false",
                "--server.port=" + closed);
        assertTrue(offline.contains("server-port:PASS"), offline.toString());
        assertFalse(offline.contains("online:FAIL"), offline.toString());
        List<String> lastWins = statuses("--check", "--online", "--online=false",
                "--server.port=" + closed);
        assertTrue(lastWins.contains("server-port:PASS"), lastWins.toString());
        ManagedAgentPreflight.Check silent = ManagedAgentPreflight.listeningCheck(
                "server", "127.0.0.1", closed);
        assertEquals(ManagedAgentPreflight.Status.FAIL, silent.status());
        assertEquals("server-port", silent.name());
        ManagedAgentPreflight.Check unresolved = ManagedAgentPreflight.listeningCheck(
                "server", "no-such-host.invalid", closed);
        assertEquals(ManagedAgentPreflight.Status.FAIL, unresolved.status());
        assertEquals("cannot resolve no-such-host.invalid", unresolved.detail());
        List<String> online = statuses("--check", "--online", "--server.port=" + closed);
        assertTrue(online.contains("server-port:FAIL"), online.toString());
        // Without a local-process Runtime, online gives the offline reason.
        // ローカルプロセスの Runtime がなければ、オンラインでもオフラインと同じ理由を示す。
        ManagedAgentPreflight.Check workers = ManagedAgentPreflight.checks(new String[] {
                "--check", "--online", "--server.port=" + closed, "--spring.datasource.url="})
                .stream().filter(check -> check.name().equals("workers"))
                .findFirst().orElseThrow();
        assertEquals("no local-process Runtime configured", workers.detail());
    }

    // 【補足】Broker を有効にした通常のオフライン --check で workers 行が実行され、ワーカーが無ければ PASS になることを確認する。
    @Test
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    void runsTheWorkersRowOffline(@TempDir Path state) throws IOException {
        int free;
        try (java.net.ServerSocket probe = new java.net.ServerSocket(0)) {
            free = probe.getLocalPort();
        }
        ManagedAgentPreflight.Check workers = ManagedAgentPreflight.checks(new String[] {
                "--check", "--server.port=" + free, "--spring.datasource.url=",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.state-directory=" + state})
                .stream().filter(check -> check.name().equals("workers"))
                .findFirst().orElseThrow();
        assertEquals(ManagedAgentPreflight.Status.PASS, workers.status());
        assertEquals("no Runtime worker of an earlier run is alive", workers.detail());
    }

    // 【補足】停止直後のサーバーのポートが TIME_WAIT 状態でも「使用中」と誤判定しないことを確認する
    // （実際のサーバーは SO_REUSEADDR 相当でバインドできるため【推測】）。実際に待ち受け中なら FAIL。
    @Test
    void takesAPortTheStoppedServerLeftInTimeWait() throws Exception {
        int port;
        try (java.net.ServerSocket listener = new java.net.ServerSocket()) {
            listener.bind(new InetSocketAddress("127.0.0.1", 0));
            port = listener.getLocalPort();
            try (java.net.Socket client = new java.net.Socket("127.0.0.1", port)) {
                // The server closes first, so the TIME_WAIT is on its port.
                // サーバーが先に閉じるため、TIME_WAIT が残るのはサーバーのポートである。
                listener.accept().close();
                assertEquals(-1, client.getInputStream().read());
            }
        }
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.portCheck("server", "127.0.0.1", port).status());
        try (java.net.ServerSocket live = new java.net.ServerSocket()) {
            live.bind(new InetSocketAddress("127.0.0.1", port));
            ManagedAgentPreflight.Check busy =
                    ManagedAgentPreflight.portCheck("server", "127.0.0.1", port);
            assertEquals(ManagedAgentPreflight.Status.FAIL, busy.status());
            assertEquals("server-port", busy.name());
        }
    }

    // 【補足】0〜65535 の範囲外のポートで例外を投げず、その行だけ FAIL として報告することを確認する。
    @Test
    void rejectsAPortOutsideTheTcpRange() {
        // A bad port must fail its own row, not throw out of the report.
        // 不正なポートはその行の失敗として報告し、例外で報告全体を止めてはならない。
        for (int port : new int[] {-1, 65536}) {
            ManagedAgentPreflight.Check offline =
                    ManagedAgentPreflight.portCheck("server", "127.0.0.1", port);
            assertEquals(ManagedAgentPreflight.Status.FAIL, offline.status());
            assertEquals("server-port", offline.name());
            assertEquals(port + " is not a TCP port", offline.detail());
            ManagedAgentPreflight.Check online =
                    ManagedAgentPreflight.listeningCheck("server", "127.0.0.1", port);
            assertEquals(ManagedAgentPreflight.Status.FAIL, online.status());
            assertEquals("server-port", online.name());
        }
    }

    // 【補足】checks() を実行して各行を "行名:状態"（例: "server-port:PASS"）の文字列リストに変換するヘルパー。
    // DB 接続を試みないよう、末尾に空の spring.datasource.url を必ず付け足している。
    private static List<String> statuses(String... args) {
        String[] withDatabase = java.util.Arrays.copyOf(args, args.length + 1);
        withDatabase[args.length] = "--spring.datasource.url=";
        return ManagedAgentPreflight.checks(withDatabase).stream()
                .map(check -> check.name() + ":" + check.status()).toList();
    }

    // The smallest envelope HostedHarnessClient accepts, as the Harness sends it.
    // Harness が送る形式で、HostedHarnessClient が受け付ける最小限のエンベロープ。
    // 【補足】digest は capabilityDigest に入れる値、v2Profiles は lifecycleV2Profiles 配列の中身（JSON 文字列片）。
    // テストごとに replace() で一部を書き換えて「古い Harness」「バージョン無し」などを作る土台になる。
    private static String capabilities(String digest, String v2Profiles) {
        return "{\"v\":1,\"qwenCodeVersion\":\"0.26.0\",\"transports\":[\"rest\"],"
                + "\"features\":[\"managed_session_journal_delta_v1\",\"hosted_harness_private_v1\"],"
                + "\"hostedHarness\":{\"protocolVersions\":{\"current\":1,\"supported\":[1]},"
                + "\"bootId\":\"" + java.util.UUID.randomUUID() + "\",\"capabilityDigest\":\""
                + digest + "\",\"lifecycleProtocolVersion\":1,\"lifecycleV2Profiles\":["
                + v2Profiles + "]}}";
    }

    // 【補足】以下 3 つの capabilitiesServer() は、ポート 0（OS が空きポートを割り当てる）で偽の Harness を起動し、
    // /capabilities に JSON を返す。テスト側は server.getAddress().getPort() で実際のポートを取得し、finally で stop する。
    private static HttpServer capabilitiesServer(String body) throws IOException {
        return capabilitiesServer(body, new ArrayList<>());
    }

    // Serves one body per /capabilities request, in order, the last one on.
    // /capabilities の各要求に順番に本文を1つずつ返し、最後に達した後はその本文を返し続ける。
    private static HttpServer capabilitiesServer(List<String> bodies) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        List<byte[]> bytes = bodies.stream()
                .map(body -> body.getBytes(java.nio.charset.StandardCharsets.UTF_8))
                .toList();
        AtomicInteger requests = new AtomicInteger();
        server.createContext("/capabilities", exchange -> {
            byte[] body = bytes.get(Math.min(requests.getAndIncrement(),
                    bytes.size() - 1));
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        return server;
    }

    // Records the Authorization header of every request, the probe's first.
    // 各要求の Authorization ヘッダーを記録する。最初は検査用の要求である。
    private static HttpServer capabilitiesServer(String body, List<String> authorizations)
            throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        byte[] bytes = body.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        List<String> recorded = Collections.synchronizedList(authorizations);
        server.createContext("/capabilities", exchange -> {
            recorded.add(exchange.getRequestHeaders().getFirst("Authorization"));
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        return server;
    }

    // 【補足】/capabilities が 503 を返す Harness は FAIL になることを確認する。
    @Test
    void failsWhenTheHarnessAnswersAnError() throws IOException {
        HttpServer server = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/capabilities", exchange -> {
            exchange.sendResponseHeaders(503, -1);
            exchange.close();
        });
        server.start();
        try {
            assertEquals(ManagedAgentPreflight.Status.FAIL,
                    ManagedAgentPreflight.harnessCheck(harness(
                            "http://127.0.0.1:"
                                    + server.getAddress().getPort()), null).status());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】検査とネゴシエーションの 2 リクエストとも、設定したトークンを Authorization: Bearer ヘッダーで送ることを確認する。
    @Test
    void sendsTheConfiguredHarnessToken() throws IOException {
        List<String> authorizations = new ArrayList<>();
        HttpServer server = capabilitiesServer(capabilities(DIGEST, ""), authorizations);
        try {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.harnessCheck(harness(
                            "http://127.0.0.1:"
                                    + server.getAddress().getPort()), null).status());
            // The probe's, then the negotiation's: both send the configured
            // token.
            // 検査、ネゴシエーションの順に、どちらも設定済みのトークンを送る。
            assertEquals(2, authorizations.size(), authorizations.toString());
            authorizations.forEach(actual ->
                    assertEquals("Bearer token", actual, authorizations.toString()));
        } finally {
            server.stop(0);
        }
    }

    // 【補足】Harness が 401（認証失敗）を返したとき、修正案が「どこでトークンを設定するか」を正しく指すことを確認する。
    // 環境変数で設定した場合は QWEN_MANAGED_AGENT_HARNESS_TOKEN、認証情報ファイルを使う場合はそのファイルの QWEN_SERVER_TOKEN。
    @Test
    void explainsARejectedHarnessToken(@TempDir Path directory)
            throws IOException {
        HttpServer server = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/capabilities", exchange -> {
            exchange.sendResponseHeaders(401, -1);
            exchange.close();
        });
        server.start();
        try {
            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.harnessCheck(harness(
                            "http://127.0.0.1:"
                                    + server.getAddress().getPort()), null);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertTrue(check.detail().contains("401"));
            assertTrue(check.fix().contains(
                    "QWEN_MANAGED_AGENT_HARNESS_TOKEN"));
            Path file = credentialsFile(directory, "f".repeat(64), DIGEST);
            ManagedAgentProperties fromFile = fromFile(file,
                    "http://127.0.0.1:" + server.getAddress().getPort());
            assertEquals("set QWEN_SERVER_TOKEN in " + file + " to the"
                    + " token the Harness accepts",
                    ManagedAgentPreflight.harnessCheck(fromFile, null).fix());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】検査は通ったがネゴシエーションで 401 になった場合も、トークンの問題として説明することを確認する。
    @Test
    void explainsARejectedNegotiationToken() throws IOException {
        // The probe is answered; the negotiation's own request is refused.
        // 検査には応答があるが、ネゴシエーション自身の要求は拒否される。
        HttpServer server = sequenceServer(401);
        try {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(
                    harness("http://127.0.0.1:" + server.getAddress().getPort()),
                    "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
            assertTrue(check.detail().endsWith(
                    "/capabilities rejected the configured token on the"
                            + " compatibility request (401)"),
                    check.detail());
            assertEquals("set QWEN_MANAGED_AGENT_HARNESS_TOKEN to the token"
                    + " the Harness accepts", check.fix());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】接続できない（ポート 1 は通常閉じている）Harness は FAIL になることを確認する。
    @Test
    void failsWhenTheHarnessIsUnreachable() {
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.harnessCheck(
                        harness("http://127.0.0.1:1"), null).status());
    }

    // 【補足】Harness URL の書き間違い（スキーム漏れ、空白、不正文字など）でユーザー名・パスワードが含まれていても、
    // 報告の detail / fix に秘密が漏れないことを確認する。--check の出力はログやチケットに貼られることがあるため。
    @Test
    void keepsCredentialsInAMistypedHarnessUrlOutOfTheReport() throws IOException {
        // The parser's own message quotes the value it rejected, so the row
        // fails on the setting alone.
        // パーサー自身のメッセージには拒否した値が引用されるため、報告行は設定名だけで失敗を示す。
        for (String base : List.of("user:secret@127.0.0.1:1",
                " https://user:secret@127.0.0.1:1",
                "user:secret@harness.internal:8080",
                "https://svc:tok|en@127.0.0.1:1",
                "http://user:p@ss word@127.0.0.1:1",
                "http://user:secret@127.0.0.1:1/?query",
                "harness.internal:8080")) {
            ManagedAgentPreflight.Check check =
                    ManagedAgentPreflight.harnessCheck(harness(base), "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status(),
                    check.detail());
            assertFalse(check.detail().contains("secret"), check.detail());
            assertFalse(check.detail().contains("user:"), check.detail());
            assertFalse(check.detail().contains("tok"), check.detail());
            assertFalse(check.fix().contains("secret"), check.fix());
            assertTrue(check.fix().startsWith(
                    "set QWEN_MANAGED_AGENT_HARNESS_BASE_URL"), check.fix());
            // A forgotten scheme is the likeliest typo, so the fix names http.
            // 最もありそうな入力ミスはスキームの記載漏れなので、修正案に http を示す。
            assertTrue(check.fix().contains("http"), check.fix());
        }
        // One trailing space still parses to a reachable probe, but the server
        // parses the property untrimmed and cannot start with it.
        // 末尾に空白が1つあっても検査用には接続可能な値として解析できるが、サーバーは設定値をトリムせず
        // 解析するため、その値では起動できない。
        HttpServer live = capabilitiesServer(capabilities(DIGEST, ""));
        try {
            ManagedAgentPreflight.Check padded = ManagedAgentPreflight.harnessCheck(
                    harness("http://127.0.0.1:" + live.getAddress().getPort() + " "),
                    "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.FAIL, padded.status(),
                    padded.detail());
            assertTrue(padded.fix().startsWith(
                    "set QWEN_MANAGED_AGENT_HARNESS_BASE_URL"), padded.fix());
        } finally {
            live.stop(0);
        }
    }

    // 【補足】printable() は Harness 由来など信頼できない文字列を出力用に無害化する。改行・制御文字を "?" に置き換え、
    // 200 文字を超えたら "..." で切り詰める（サロゲートペア＝絵文字などの 2 文字単位は分断しない）ことを確認する。
    @Test
    void keepsHarnessControlledTextOnOneBoundedLine() {
        assertEquals("??[2JPASS harness forged",
                ManagedAgentPreflight.printable("\n\u001b[2JPASS harness forged"));
        assertEquals("x".repeat(200) + "...",
                ManagedAgentPreflight.printable("x".repeat(500)));
        // The cut must not split a surrogate pair.
        // 切り詰める位置でサロゲートペアを分断してはならない。
        assertEquals("x".repeat(199) + "\uD83D\uDE00" + "...",
                ManagedAgentPreflight.printable(
                        "x".repeat(199) + "\uD83D\uDE00y"));
    }

    // 【補足】ネゴシエーションの応答が不正な JSON で、パーサーのエラーメッセージに改行や ANSI エスケープを含む本文が
    // 引用される場合でも、報告行が 1 行に収まり制御文字を含まないことを確認する（端末表示の偽装防止）。
    @Test
    void keepsAnUnparsableCompatibilityAnswerOnOneLine() throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        byte[] envelope = capabilities(DIGEST, "")
                .getBytes(java.nio.charset.StandardCharsets.UTF_8);
        // Invalid JSON: the newline and the escape are inside a string.
        // 不正な JSON。改行とエスケープが文字列の内部にある。
        byte[] hostile = ("{\"v\":1,\"broken\":\"line\n\u001b[2JPASS harness"
                + " forged\"}").getBytes(java.nio.charset.StandardCharsets.UTF_8);
        AtomicInteger requests = new AtomicInteger();
        server.createContext("/capabilities", exchange -> {
            byte[] body = requests.getAndIncrement() == 0 ? envelope : hostile;
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        try {
            // The negation is refused; the parser's message quotes the body,
            // so the row has to keep it on one line.
            // 否定形は拒否され、パーサーのメッセージが本文を引用するため、報告行はそれを1行に収める必要が
            // ある。
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.harnessCheck(
                    harness("http://127.0.0.1:" + server.getAddress().getPort()),
                    "0.26.0");
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status(),
                    check.detail());
            assertFalse(check.detail().contains("\n"), check.detail());
            assertFalse(check.detail().contains("\u001b"), check.detail());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】isWorkerCommand(実行ファイル, argv[1..], 設定された node パス) の判定規則を単体で確認する。
    // argv が「エントリスクリプト + managed-runtime-worker」の形であること、実行ファイルが node 系か設定値と一致することが条件。
    @Test
    void readsTheArgvARealRuntimeWorkerHas() {
        // EmbeddedRuntimeBroker builds [node, <entry>, managed-runtime-worker],
        // and ProcessHandle.Info.arguments() leaves out argv[0].
        // EmbeddedRuntimeBroker は [node, <entry>, managed-runtime-worker] を組み立てる。
        // ProcessHandle.Info.arguments() には argv[0] は含まれない。
        assertTrue(ManagedAgentPreflight.isWorkerCommand("/opt/qwen-code/node/bin/node",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                null));
        assertFalse(ManagedAgentPreflight.isWorkerCommand("/opt/qwen-code/node/bin/node",
                new String[] {"managed-runtime-worker"}, null));
        // The executable is the operator-configured one, matched by prefix.
        // 実行ファイルは運用者が設定したもので、接頭辞の一致で判定する。
        assertTrue(ManagedAgentPreflight.isWorkerCommand("/usr/bin/nodejs",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                null));
        assertFalse(ManagedAgentPreflight.isWorkerCommand("tail",
                new String[] {"-f", "/dev/null", "managed-runtime-worker"}, null));
        // A renamed build the Broker was told to use is a worker too.
        // Broker に使うよう指定したビルドであれば、名前を変更していてもワーカーである。
        assertTrue(ManagedAgentPreflight.isWorkerCommand("/opt/qwen/bin/qwen-runtime",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                "/opt/qwen/bin/qwen-runtime"));
        assertFalse(ManagedAgentPreflight.isWorkerCommand("/opt/qwen/bin/qwen-runtime",
                new String[] {"/opt/qwen-code/dist/cli.js", "managed-runtime-worker"},
                "/usr/bin/node"));
    }

    // 【補足】パッケージ更新で実行中の java バイナリが削除されると /proc 上のコマンド名に " (deleted)" が付く。
    // それでもサーバープロセスとして認識できることを確認する。
    @Test
    void readsAReplacedServerBinaryAsTheServer() {
        assertTrue(ManagedAgentPreflight.isServerCommand("java"));
        // apt upgrade unlinks the binary under the running JVM.
        // apt upgrade で稼働中の JVM の実行ファイルがアンリンクされる。
        assertTrue(ManagedAgentPreflight.isServerCommand("java (deleted)"));
        assertFalse(ManagedAgentPreflight.isServerCommand("node"));
    }

    // 【補足】static provisioner（固定エンドポイントに接続する方式）の必要項目をすべて設定すれば、Broker チェックに FAIL が無いことを確認する。
    @Test
    void acceptsACompleteStaticBrokerConfiguration(@TempDir Path state) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setToken("token");
        broker.setCredentialKeyId("reference-v1");
        broker.setCredentialKey(encoded(32));
        broker.setStateDirectory(state.toString());
        broker.setProvisioner("static");
        broker.setIsolationClass("workspace");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setStaticEndpoint("http://127.0.0.1:1");
        broker.setStaticToken("token");
        List<ManagedAgentPreflight.Check> checks =
                ManagedAgentPreflight.brokerChecks(properties);
        assertTrue(checks.stream().noneMatch(check ->
                check.status() == ManagedAgentPreflight.Status.FAIL));
    }

    // 【補足】上と同じ構成で鍵だけ 31 バイトにすると FAIL が出ることを確認する（1 項目だけ変えた対照実験）。
    @Test
    void rejectsAnUndersizedCredentialKey(@TempDir Path state) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        ManagedAgentProperties.RuntimeBroker broker =
                properties.getRuntimeBroker();
        broker.setEnabled(true);
        broker.setToken("token");
        broker.setCredentialKeyId("reference-v1");
        broker.setCredentialKey(encoded(31));
        broker.setStateDirectory(state.toString());
        broker.setProvisioner("static");
        broker.setIsolationClass("workspace");
        broker.setTrustedLocalRebootRecovery(false);
        broker.setStaticEndpoint("http://127.0.0.1:1");
        broker.setStaticToken("token");
        List<ManagedAgentPreflight.Check> checks =
                ManagedAgentPreflight.brokerChecks(properties);
        assertTrue(checks.stream().anyMatch(check ->
                check.status() == ManagedAgentPreflight.Status.FAIL));
    }

    // 【補足】セッションストア行の判定を段階的に確認する: Harness 無効なら SKIP → 有効でも base URL 未設定なら FAIL →
    // ワークスペース ID 未設定なら FAIL（修正案は WORKSPACE_CWD）→ すべて揃えば PASS → ストア無効なら SKIP。
    @Test
    void reportsTheEffectiveSessionStoreWiring() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                ManagedAgentPreflight.sessionStoreCheck(properties).status());
        properties.getHarness().setEnabled(true);
        ManagedAgentPreflight.Check url =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, url.status());
        assertTrue(url.fix().contains(
                "QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL"));
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        ManagedAgentPreflight.Check workspace =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, workspace.status());
        assertTrue(workspace.fix().contains(
                "QWEN_MANAGED_AGENT_WORKSPACE_CWD"));
        properties.getSessionStore().setWorkspaceId("workspace");
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.sessionStoreCheck(properties).status());
        properties.getSessionStore().setEnabled(false);
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                ManagedAgentPreflight.sessionStoreCheck(properties).status());
    }

    // 【補足】同梱の既定設定から、セッションストアの base URL がサーバー自身のポート（9090）から、
    // ワークスペース ID が作業ディレクトリの実パスの SHA-256 先頭 16 桁から自動導出されることを確認する。
    @Test
    void derivesTheSessionStoreWiringFromTheShippedDefaults(
            @TempDir Path workspace) throws IOException {
        var environment = new StandardEnvironment();
        environment.getPropertySources().addFirst(
                new org.springframework.core.env.MapPropertySource("test",
                        java.util.Map.of(
                                "QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true",
                                "QWEN_MANAGED_AGENT_WORKSPACE_CWD",
                                workspace.toString(),
                                "server.port", "9090")));
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.loadDefaults(environment, checks);
        ManagedAgentProperties properties =
                ManagedAgentPreflight.bind(environment, checks);
        assertTrue(checks.isEmpty(), checks.toString());
        ManagedAgentPreflight.startupValidationCheck(properties);
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.PASS, check.status());
        assertEquals("http://127.0.0.1:9090",
                properties.getSessionStore().getBaseUrl());
        assertEquals(org.apache.commons.codec.digest.DigestUtils.sha256Hex(
                        workspace.toRealPath().toString().getBytes(
                                java.nio.charset.StandardCharsets.UTF_8))
                        .substring(0, 16),
                properties.getSessionStore().getWorkspaceId());
    }

    // 【補足】サーバーが TLS（server.ssl.bundle）で待ち受ける場合は http の URL を自動導出できないため、
    // base URL が空として FAIL になることを確認する。
    @Test
    void failsTheDerivedStoreUrlOfATlsListener(@TempDir Path workspace) {
        var environment = new StandardEnvironment();
        environment.getPropertySources().addFirst(
                new org.springframework.core.env.MapPropertySource("test",
                        java.util.Map.of(
                                "QWEN_MANAGED_AGENT_HARNESS_ENABLED", "true",
                                "QWEN_MANAGED_AGENT_WORKSPACE_CWD",
                                workspace.toString(),
                                "server.ssl.bundle", "web")));
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.loadDefaults(environment, checks);
        ManagedAgentProperties properties =
                ManagedAgentPreflight.bind(environment, checks);
        ManagedAgentPreflight.startupValidationCheck(properties);
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.sessionStoreCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals("base URL is empty", check.detail());
    }

    // 【補足】Harness 認証情報ファイルのパーミッション検査。所有者のみ（600）なら PASS、グループや他者が読めると WARN で
    // "chmod 600" を案内する。ファイルが無ければサーバー起動時に失敗するので FAIL、NUL 文字を含む不正パスでも例外で落ちず WARN。
    @Test
    void warnsWhenTheHarnessCredentialsFileIsShared(@TempDir Path directory)
            throws IOException {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        Path file = Files.writeString(directory.resolve("harness.env"), "");
        properties.getHarness().setCredentialsFile(file.toString());
        assertEquals("disabled",
                ManagedAgentPreflight.credentialsFileCheck(properties).detail());
        properties.getHarness().setEnabled(true);
        properties.getHarness().setCredentialsFile("");
        assertEquals("no Harness credentials configured",
                ManagedAgentPreflight.credentialsFileCheck(properties).detail());
        properties.getHarness().setCredentialsFile(file.toString());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.credentialsFileCheck(properties).status());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-r-----"));
        ManagedAgentPreflight.Check shared =
                ManagedAgentPreflight.credentialsFileCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.WARN, shared.status());
        assertEquals("chmod 600 " + file, shared.fix());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw----r--"));
        ManagedAgentPreflight.Check world =
                ManagedAgentPreflight.credentialsFileCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.WARN, world.status());
        assertEquals("chmod 600 " + file, world.fix());
        // The server reads it at startup, so an unreadable file fails.
        // サーバーが起動時に読むので、ファイルが読み取れなければ失敗する。
        properties.getHarness().setCredentialsFile(
                directory.resolve("missing.env").toString());
        ManagedAgentPreflight.Check missing =
                ManagedAgentPreflight.credentialsFileCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, missing.status());
        assertTrue(missing.fix().startsWith("chown it to the service account"));
        // An unusable path reports a row instead of ending the run.
        // 利用できないパスでも実行全体を終了せず、結果の行を報告する。
        properties.getHarness().setCredentialsFile("/etc/qwen\0managed.env");
        assertEquals(ManagedAgentPreflight.Status.WARN,
                ManagedAgentPreflight.credentialsFileCheck(properties).status());
    }

    // 【補足】秘密（credential-key など）を含む設定ファイルが他者から読める場合も WARN にすることを確認する。
    @Test
    void warnsWhenAConfigFileWithSecretsIsShared(@TempDir Path directory)
            throws IOException {
        Path file = Files.writeString(directory.resolve("application.yml"),
                "qwen:\n  managed-agent:\n    runtime-broker:\n"
                        + "      credential-key: 'x'\n");
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-r-----"));
        ManagedAgentPreflight.Check shared = ManagedAgentPreflight
                .configFileCheck(file, null);
        assertEquals(ManagedAgentPreflight.Status.WARN, shared.status());
        assertEquals("chmod 600 " + file, shared.fix());
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .configFileCheck(file, null).status());
    }

    // 【補足】認証情報ファイルから読んだトークンを、起動時検証と同じ値で Harness へ送ることを確認する。
    // ファイルと直接指定のトークンを併用すると起動時検証が FAIL になり、harness 行は SKIP してトークンを一切送らない。
    @Test
    void sendsTheTokenTheStartupValidationReadFromTheFile(
            @TempDir Path directory) throws IOException {
        String token = "f".repeat(64);
        Path file = credentialsFile(directory, token, DIGEST);
        List<String> authorizations = new ArrayList<>();
        HttpServer server = capabilitiesServer(capabilities(DIGEST, ""), authorizations);
        try {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setEnabled(true);
            properties.getSessionStore().setEnabled(true);
            properties.getHarness().setCredentialsFile(file.toString());
            properties.getHarness().setBaseUrl(
                    "http://127.0.0.1:" + server.getAddress().getPort());
            // run() adds the validation row before the Harness row.
            // run() は Harness の行より先に検証結果の行を追加する。
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.startupValidationCheck(properties)
                            .status());
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.harnessCheck(properties, null).status());
            // The probe's, then the negotiation's: both send the file's token.
            // 検査、ネゴシエーションの順に、どちらもファイルのトークンを送る。
            assertEquals(2, authorizations.size(), authorizations.toString());
            authorizations.forEach(actual ->
                    assertEquals("Bearer " + token, actual,
                            authorizations.toString()));
            // A direct token beside the file is refused, so it is not sent.
            // ファイルと直接指定のトークンの併用は拒否し、そのトークンは送らない。
            authorizations.clear();
            ManagedAgentProperties conflicting = new ManagedAgentProperties();
            conflicting.getHarness().setEnabled(true);
            conflicting.getSessionStore().setEnabled(true);
            conflicting.getHarness().setCredentialsFile(file.toString());
            conflicting.getHarness().setToken("e".repeat(64));
            conflicting.getHarness().setBaseUrl(
                    "http://127.0.0.1:" + server.getAddress().getPort());
            assertEquals(ManagedAgentPreflight.Status.FAIL,
                    ManagedAgentPreflight.startupValidationCheck(conflicting)
                            .status());
            ManagedAgentPreflight.Check skipped =
                    ManagedAgentPreflight.harnessCheck(conflicting, null);
            assertEquals(ManagedAgentPreflight.Status.SKIP, skipped.status());
            assertEquals("credentials were not read from " + file
                    + "; see the validation row", skipped.detail());
            assertTrue(authorizations.isEmpty(), authorizations.toString());
        } finally {
            server.stop(0);
        }
    }

    // 【補足】checks() の出力順で credentials 行が harness 行の直後に来ること、併用エラー時に validation=FAIL・
    // harness=SKIP・credentials=PASS（パーミッション自体は問題なし）となることを確認する。
    @Test
    void listsTheCredentialsRowAfterTheHarnessRow(@TempDir Path directory)
            throws IOException {
        Path file = credentialsFile(directory, "f".repeat(64), DIGEST);
        Files.setPosixFilePermissions(file,
                java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        List<ManagedAgentPreflight.Check> checks = ManagedAgentPreflight
                .checks(new String[] {
                    "--qwen.managed-agent.harness.enabled=true",
                    "--qwen.managed-agent.harness.credentials-file=" + file,
                    "--qwen.managed-agent.harness.token=" + "e".repeat(64),
                    "--qwen.managed-agent.runtime-broker.enabled=false",
                    "--server.port=0",
                    "--spring.datasource.url=",
                });
        List<String> rows = checks.stream()
                .map(ManagedAgentPreflight.Check::name).toList();
        int harness = rows.indexOf("harness");
        assertEquals(harness + 1, rows.indexOf("credentials"), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                checks.get(rows.indexOf("validation")).status());
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                checks.get(harness).status());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                checks.get(harness + 1).status());
    }

    // 【補足】配布テンプレートのプレースホルダートークンのままなら Harness へ接続する前に FAIL にすることを確認する。
    @Test
    void refusesTheShippedPlaceholderToken() {
        ManagedAgentProperties properties = harness("http://127.0.0.1:1");
        properties.getHarness().setToken("replace-with-a-private-random-token");
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.harnessCheck(properties, null);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals("token is still the shipped template placeholder",
                check.detail());
    }

    // 【補足】修正案（fix）が「運用者が実際に値を設定した場所」を指すことを確認する。
    //   - 環境変数で設定する構成 → QWEN_MANAGED_AGENT_HARNESS_TOKEN などの環境変数名
    //   - 認証情報ファイルを使う構成 → そのファイル内のキー名（QWEN_SERVER_TOKEN など）とファイルパス
    //   - 起動時検証で読めなかったファイル → 編集を勧めず validation 行を見るよう案内
    //   - ファイルに Broker URL が無い → Broker URL とトークンを同じファイルに書くよう案内し、WARN 行も出す
    @Test
    void pointsHarnessCredentialFixesAtTheCredentialsFile(
            @TempDir Path directory) throws IOException {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        assertEquals("set QWEN_MANAGED_AGENT_HARNESS_TOKEN",
                ManagedAgentPreflight.harnessCheck(properties, null).fix());
        properties.getHarness().setToken("token");
        assertEquals("set QWEN_MANAGED_AGENT_CAPABILITY_DIGEST",
                ManagedAgentPreflight.harnessCheck(properties, null).fix());
        Path placeholderToken = credentialsFile(directory,
                "replace-with-a-private-random-token", DIGEST);
        assertEquals("set QWEN_SERVER_TOKEN in " + placeholderToken,
                ManagedAgentPreflight.harnessCheck(
                        fromFile(placeholderToken, "http://127.0.0.1:1"), null).fix());
        Path placeholderDigest = credentialsFile(directory, "token",
                "sha256:replace-with-64-lowercase-hex");
        assertEquals("set QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST in "
                + placeholderDigest,
                ManagedAgentPreflight.harnessCheck(
                        fromFile(placeholderDigest, "http://127.0.0.1:1"), null).fix());
        properties.getRuntimeBroker().setEnabled(true);
        assertEquals("set QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN",
                ManagedAgentPreflight.brokerChecks(properties).get(0).fix());
        // A file startup has not read gets no advice to edit it.
        // 起動時に読まなかったファイルについて、編集を勧めない。
        properties.getHarness().setCredentialsFile("/etc/harness.env");
        assertEquals("credentials were not read from /etc/harness.env;"
                + " see the validation row",
                ManagedAgentPreflight.brokerChecks(properties).get(0).fix());
        // Nor does one it never reads, while the Harness is disabled.
        // Harness が無効でそもそも読まないファイルについても同様である。
        properties.getHarness().setEnabled(false);
        assertEquals("set QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN",
                ManagedAgentPreflight.brokerChecks(properties).get(0).fix());
        // The Harness takes the Broker URL and token from the file together.
        // Harness は Broker の URL とトークンの両方を同じファイルから取得する。
        Path textOnly = credentialsFile(directory, "token", DIGEST);
        ManagedAgentProperties bound = fromFile(textOnly, "http://127.0.0.1:1");
        List<ManagedAgentPreflight.Check> withoutBroker =
                ManagedAgentPreflight.brokerChecks(bound);
        assertEquals(1, withoutBroker.size(), withoutBroker.toString());
        assertEquals(ManagedAgentPreflight.Status.SKIP,
                withoutBroker.get(0).status());
        assertEquals("disabled", withoutBroker.get(0).detail());
        bound.getRuntimeBroker().setEnabled(true);
        List<ManagedAgentPreflight.Check> checks =
                ManagedAgentPreflight.brokerChecks(bound);
        assertEquals("set QWEN_MANAGED_RUNTIME_BROKER_URL and"
                + " QWEN_MANAGED_RUNTIME_BROKER_TOKEN in " + textOnly,
                checks.get(0).fix());
        assertEquals(ManagedAgentPreflight.Status.WARN, checks.get(1).status());
        assertEquals(textOnly + " gives the Hosted Harness no Broker URL",
                checks.get(1).detail());
    }

    // 【補足】broker-url 行のテスト。Harness が接続する Broker URL（認証情報ファイルの QWEN_MANAGED_RUNTIME_BROKER_URL）と、
    // Managed Agent サーバーの内部オリジン（セッションストアの base URL）を比較する。
    // 一致すれば PASS、違えば（プロキシ経由の可能性があるので）WARN、リモートの平文 http は Harness が拒否するので FAIL。
    @Test
    void comparesTheHarnessBrokerUrlWithTheManagedAgentOrigin(
            @TempDir Path directory) throws IOException {
        Path file = Files.writeString(directory.resolve("harness.env"),
                "QWEN_SERVER_TOKEN=token\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST="
                        + DIGEST + "\nQWEN_MANAGED_RUNTIME_BROKER_URL="
                        + "http://127.0.0.1:8080\nQWEN_MANAGED_RUNTIME_BROKER_TOKEN=broker\n");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getHarness().setCredentialsFile(file.toString());
        properties.getHarness().setBaseUrl("http://127.0.0.1:1");
        properties.setEnvironment(new MockEnvironment());
        properties.validateForPreflight();
        properties.getRuntimeBroker().setEnabled(true);
        // The standalone default resolves the Store and Broker to port 8080.
        // スタンドアロンの既定設定では、Store と Broker はどちらもポート8080に解決される。
        assertEquals("http://127.0.0.1:8080",
                properties.getSessionStore().getBaseUrl());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlRow(properties).status());

        // A configured internal connector origin is also the comparison target.
        // 内部コネクターのオリジンを設定した場合は、それも比較対象になる。
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8081");
        ManagedAgentPreflight.Check moved = urlRow(properties);
        assertEquals(ManagedAgentPreflight.Status.WARN, moved.status());
        assertEquals("the Hosted Harness dials http://127.0.0.1:8080, not the"
                + " Managed Agent's internal origin at http://127.0.0.1:8081;"
                + " a proxy may forward it, which preflight cannot verify",
                moved.detail());
        assertEquals("point QWEN_MANAGED_RUNTIME_BROKER_URL in " + file
                + " at http://127.0.0.1:8081, unless a proxy forwards"
                + " http://127.0.0.1:8080 there", moved.fix());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://127.0.0.1:8081",
                        "http://127.0.0.1:8081").status());

        // A remote deployment's HTTPS origin is valid for the shared Spring
        // listener; there is no separate plaintext Broker socket to reject it.
        // リモート環境の HTTPS オリジンは Spring の共用リスナーとして有効である。拒否の根拠となる別の
        // 平文 Broker ソケットは存在しない。
        String https = "https://managed.example:8443";
        ManagedAgentPreflight.Check tls = urlCheck(https + "/", https);
        assertEquals(ManagedAgentPreflight.Status.PASS, tls.status());
        assertEquals(https + "/", tls.detail());
        ManagedAgentPreflight.Check plain = urlCheck(
                "http://192.0.2.7:8080", https);
        assertEquals(ManagedAgentPreflight.Status.FAIL, plain.status());
        assertEquals("the Hosted Harness refuses http://192.0.2.7:8080,"
                + " because it uses plain http outside the loopback interface",
                plain.detail());
        assertEquals("point QWEN_MANAGED_RUNTIME_BROKER_URL in f at " + https,
                plain.fix());
    }

    // 【補足】Broker URL の判定規則を網羅的に確認する（HarnessBrokerUrlTest と同じ規則を事前チェックの報告文言レベルで検証）。
    //   1. 正規形（大文字スキーム・ホスト名、IPv6 の別表記を含む）はオリジン一致で PASS
    //   2. 127.1 や 10 進・8 進表記の IPv4、スラッシュの過不足、範囲外ポートなど非正規表記は「有効な URL でない」で FAIL
    //   3. ドットセグメントやパス付き、http(s) 以外は「オリジンでない」で FAIL
    //   4. ループバック以外への平文 http は FAIL、xn-- の https ホストは IDNA 次第なので WARN
    @Test
    void readsTheBrokerUrlTheWayTheHarnessDoes() {
        String origin = "http://127.0.0.1:8080";
        // Canonical http(s)://host[:port][/] spellings pass when the origin
        // matches, including case-insensitive scheme and host names.
        // http(s)://host[:port][/] という正規形はオリジンが一致すれば通る。スキームとホストの大小文字は
        // 区別しない。
        for (String url : List.of("http://127.0.0.1:8080", "http://127.0.0.1:8080/",
                "HTTP://127.0.0.1:8080")) {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    urlCheck(url, origin).status(), url);
        }
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://LocalHost:8080", "http://localhost:8080").status());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://[::1]:8080", "http://[0:0:0:0:0:0:0:1]:8080").status());
        // Non-canonical WHATWG spellings and invalid ports/octets are refused directly.
        // WHATWG で解釈できても正規形でない表記、不正なポートやオクテットは直接拒否する。
        for (String url : List.of("http://127.1:8080", "http://2130706433:8080",
                "http://0177.0.0.1:8080", "http://127.0.0.010:8080",
                "http:/127.0.0.1:8080", "http:///127.0.0.1:8080",
                "http://127.0.0.08:8080", "http://127.0.0.1:65536",
                "http://127.0.0.1:99999", "http://127.0.0.1:0", "http://127.0.0.1:")) {
            ManagedAgentPreflight.Check check = urlCheck(url, origin);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status(), url);
            assertEquals("the Hosted Harness refuses " + url
                    + ", which is not a valid URL", check.detail());
        }
        // Dot-segment paths are refused as non-origin URLs rather than folded.
        // ドットセグメントを含むパスは折り畳まず、オリジンだけの URL でないため拒否する。
        for (String url : List.of("http://127.0.0.1:8080/./", "http://127.0.0.1:8080/proxy/..")) {
            ManagedAgentPreflight.Check check = urlCheck(url, origin);
            assertEquals(ManagedAgentPreflight.Status.FAIL, check.status(), url);
            assertEquals("the Hosted Harness refuses " + url
                    + ", which is not an http or https origin", check.detail());
        }
        // The Harness accepts only an http or https origin.
        // Harness が受け付けるのは http または https のオリジンだけである。
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("127.0.0.1:8080", origin).status());
        ManagedAgentPreflight.Check ftp = urlCheck("ftp://127.0.0.1:8080", origin);
        assertEquals(ManagedAgentPreflight.Status.FAIL, ftp.status());
        assertEquals("the Hosted Harness refuses ftp://127.0.0.1:8080, which is"
                + " not an http or https origin", ftp.detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("http://127.0.0.1:8080/broker", origin).status());
        // A host name the URI parser takes only as a registry authority is
        // still read as a host.
        // URI パーサーがレジストリ形式の authority としてのみ受け取るホスト名も、ホストとして読み取る。
        assertEquals("the Hosted Harness refuses http://qwen_broker:8080,"
                + " because it uses plain http outside the loopback interface",
                urlCheck("http://qwen_broker:8080", origin).detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("https://qwen_broker:port", origin).status());
        // Only whether the Harness accepts an https host with an xn-- label
        // depends on IDNA; plain http to one is refused either way.
        // xn-- ラベルの HTTPS ホストを Harness が受け付けるかどうかだけが IDNA に依存する。
        // そのホストへの平文 HTTP はどちらの場合も拒否する。
        assertEquals(ManagedAgentPreflight.Status.WARN,
                urlCheck("https://xn--bcher-kva.example:8080", origin).status());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("http://xn--bcher-kva.example:8080", origin).status());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                urlCheck("http://::1:8080", origin).status());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                urlCheck("http://127.0.0.10:8080", "http://127.0.0.10:8080").status());
        assertEquals("point QWEN_MANAGED_RUNTIME_BROKER_URL in f at " + origin
                + ", unless a proxy forwards http://127.0.0.1:8081 there",
                urlCheck("http://127.0.0.1:8081", origin).fix());
    }

    // 【補足】harnessBrokerUrlCheck() の薄いラッパー。認証情報ファイル名は固定値 "f" にして修正案の文言を比較しやすくしている。
    private static ManagedAgentPreflight.Check urlCheck(String url,
            String managedAgentOrigin) {
        return ManagedAgentPreflight.harnessBrokerUrlCheck(
                url, managedAgentOrigin, "f");
    }

    // 【補足】brokerChecks() の結果から "broker-url" 行を取り出すヘルパー。
    private static ManagedAgentPreflight.Check urlRow(
            ManagedAgentProperties properties) {
        return ManagedAgentPreflight.brokerChecks(properties).stream()
                .filter(check -> check.name().equals("broker-url"))
                .findFirst().orElseThrow();
    }

    // 【補足】サービスユーザー行（serviceUserCheck）のテスト。ファイル系の行を「どのアカウントの権限で」判定するかを決める。
    // 未設定なら実行中のユーザー（root）で判定して SKIP、自分自身なら照会不要で PASS、見つかればグループ一覧付きで報告、
    // 存在しなければ FAIL、照会失敗（IOException）なら WARN。ユーザー照会はラムダで差し替えて OS に依存しないようにしている。
    @Test
    void resolvesTheServiceUserTheFileRowsCheckFor() {
        ManagedAgentPreflight.AccessCheck unset =
                ManagedAgentPreflight.serviceUserCheck("", "root", name -> {
                    throw new AssertionError("no lookup without a name");
                });
        assertEquals(ManagedAgentPreflight.Status.SKIP, unset.check().status());
        assertEquals("not set; file rows check access as root",
                unset.check().detail());
        assertNull(unset.account());
        // Preflight running as the account checks as itself.
        // 事前検査を対象アカウントとして実行した場合は、そのアカウント自身の権限で検査する。
        ManagedAgentPreflight.AccessCheck self =
                ManagedAgentPreflight.serviceUserCheck("svc", "svc", name -> {
                    throw new AssertionError("no lookup for this process");
                });
        assertEquals(ManagedAgentPreflight.Status.PASS, self.check().status());
        assertNull(self.account());
        ManagedAgentPreflight.AccessCheck found =
                ManagedAgentPreflight.serviceUserCheck("svc", "root", name ->
                        Optional.of(new ServiceAccount(name, ServiceAccountTest.OTHER_UID,
                                Set.of("svc", "adm"))));
        assertEquals("svc (groups adm, svc)", found.check().detail());
        assertEquals("svc", found.account().name());
        ManagedAgentPreflight.AccessCheck missing =
                ManagedAgentPreflight.serviceUserCheck("svc", "root",
                        name -> Optional.empty());
        assertEquals(ManagedAgentPreflight.Status.FAIL, missing.check().status());
        assertEquals("svc does not exist", missing.check().detail());
        assertNull(missing.account());
        ManagedAgentPreflight.AccessCheck unknown =
                ManagedAgentPreflight.serviceUserCheck("svc", "root", name -> {
                    throw new IOException("no id");
                });
        assertEquals(ManagedAgentPreflight.Status.WARN, unknown.check().status());
        assertEquals("cannot look up svc; file rows check access as root",
                unknown.check().detail());
        assertNull(unknown.account());
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    // 【補足】root 等で実行していても、ファイルをサービスアカウントの立場で読めるか（所有者・モードビットから）判定することを確認する。
    // 600 のファイルは所有者以外（stranger）には読めないので FAIL とし、chown/chmod/ディレクトリの実行権限を含む修正案を出す。
    // POSIX パーミッションを使うので Windows では無効（@DisabledOnOs）。
    void checksTheSecretFilesAsTheServiceUser(@TempDir Path directory)
            throws IOException {
        Files.setPosixFilePermissions(directory,
                java.nio.file.attribute.PosixFilePermissions.fromString("rwx--x--x"));
        Path harness = Files.writeString(directory.resolve("harness.env"), "");
        Path application = Files.writeString(
                directory.resolve("application.yml"), "credential-key: x\n");
        for (Path file : List.of(harness, application)) {
            Files.setPosixFilePermissions(file,
                    java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        }
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setCredentialsFile(harness.toString());
        String owner = Files.getOwner(harness).getName();
        ServiceAccount stranger =
                new ServiceAccount("qwen-preflight-stranger", ServiceAccountTest.OTHER_UID,
                        Set.of());
        // This process owns both files, so it alone can read them.
        // このプロセスが両ファイルを所有し、読めるのはこのプロセスだけである。
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.credentialsFileCheck(properties).status());
        ManagedAgentPreflight.Check credentials =
                ManagedAgentPreflight.credentialsFileCheck(properties, stranger);
        assertEquals(ManagedAgentPreflight.Status.FAIL, credentials.status());
        assertEquals(harness + " is not readable by qwen-preflight-stranger",
                credentials.detail());
        assertEquals("chown qwen-preflight-stranger " + harness + ", chmod 600 "
                + harness + ", and let qwen-preflight-stranger enter every"
                + " directory on its path, following symbolic links",
                credentials.fix());
        ManagedAgentPreflight.Check config = ManagedAgentPreflight.configFileCheck(
                application, stranger);
        assertEquals(ManagedAgentPreflight.Status.FAIL, config.status());
        assertEquals(application + " is not readable by qwen-preflight-stranger",
                config.detail());
        ServiceAccount ownerAccount =
                new ServiceAccount(owner, ServiceAccountTest.OTHER_UID, Set.of());
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .credentialsFileCheck(properties, ownerAccount).status());
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight
                .configFileCheck(application, ownerAccount)
                .status());
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    // 【補足】自分自身を指すシンボリックリンク（ループ）は誰にも辿れないので、別アカウントで再実行を促さず
    // 「読めない」とだけ報告すること、hidden 行は出さないことを確認する。
    void takesALoopOfSymbolicLinksForOneTheAccountCannotFollow(@TempDir Path directory)
            throws IOException {
        // The kernel refuses the loop to the service account as to anyone, so
        // running the check as another account would tell nothing more.
        // ループはサービスアカウントでもほかのアカウントでもカーネルが拒否する。別のアカウントで検査して
        // も追加情報は得られない。
        ServiceAccountTest.assumeOthersCanSearchAbove(directory);
        ServiceAccountTest.mode(directory, "rwx--x--x");
        Path loop = Files.createSymbolicLink(directory.resolve("loop"), Path.of("loop"));
        ServiceAccount stranger = new ServiceAccount("qwen-preflight-stranger",
                ServiceAccountTest.OTHER_UID, Set.of());
        String runner = ManagedAgentPreflight.runner();
        assertEquals(new ManagedAgentPreflight.Check("config", ManagedAgentPreflight.Status.FAIL,
                loop + " is not readable by qwen-preflight-stranger",
                ManagedAgentPreflight.unreadableFix("qwen-preflight-stranger", loop.toString())),
                ManagedAgentPreflight.configFailureCheck(
                        new ServerEnvironment.Failure("detail", "fix", loop), stranger, runner));
        assertNull(ManagedAgentPreflight.hiddenCheck(
                new ServerEnvironment.Hidden(loop, false), stranger, runner));
    }

    @Test
    @org.junit.jupiter.api.condition.DisabledOnOs(
            org.junit.jupiter.api.condition.OS.WINDOWS)
    // 【補足】事前チェックのプロセス自身がパーミッションで覗けない場所では、サービスアカウントが読めるかを推測で判定せず、
    // 「--check をそのアカウント（または root）で実行せよ」と案内することを確認する。
    // 各ディレクトリ・ファイルのモードを細かく設定して、様々な「覗けない」パターン（ロックされたディレクトリ、
    // 検索のみ可能なディレクトリ、所有者が読めないファイル、秘密の値ファイル）を作っている。finally でモードを戻し、
    // @TempDir の後片付けが失敗しないようにしている。root で実行するとディレクトリに入れてしまうので assumeFalse で途中から無効化する。
    void sendsTheCheckToTheServiceUserWhereThisProcessCannotLook(@TempDir Path directory)
            throws IOException {
        // The modes shut this process out where they let the service account
        // in, so it cannot tell what the server reads, and says whom to run
        // the check as instead of judging the file.
        // パーミッション上、サービスアカウントにはアクセスできてもこのプロセスにはできない。
        // そのためサーバーが何を読めるかは判定せず、ファイルの評価を下す代わりにどのアカウントで実行すべ
        // きかを示す。
        ServiceAccountTest.assumeOthersCanSearchAbove(directory);
        Path locked = Files.createDirectory(directory.resolve("locked"));
        Path searched = Files.createDirectory(directory.resolve("searched"));
        Path open = Files.createDirectory(directory.resolve("open"));
        Path behind = Files.writeString(searched.resolve("application.yml"), "x: y\n");
        Path unread = Files.writeString(open.resolve("application.yml"), "x: y\n");
        Path value = Files.writeString(searched.resolve("spring.datasource.password"), "x");
        Path lockedValue = Files.writeString(locked.resolve("spring.datasource.password"), "x");
        ServiceAccountTest.mode(behind, "rw-r--r--");
        ServiceAccountTest.mode(value, "rw-r--r--");
        ServiceAccountTest.mode(unread, "---r--r--");
        ServiceAccountTest.mode(directory, "rwx--x--x");
        ServiceAccountTest.mode(open, "rwx--x--x");
        ServiceAccountTest.mode(searched, "-----x--x");
        ServiceAccountTest.mode(locked, "---------");
        try {
            String runner = ManagedAgentPreflight.runner();
            ServiceAccount root = new ServiceAccount("root", 0, Set.of("root"));
            ServiceAccount stranger = new ServiceAccount("qwen-preflight-stranger",
                    ServiceAccountTest.OTHER_UID, Set.of());
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setEnabled(true);
            // Where this process can look, it judges as the modes say.
            // このプロセスから確認できる場合は、設定されたパーミッションに従って判定する。
            Path absent = open.resolve("harness.env");
            properties.getHarness().setCredentialsFile(absent.toString());
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL, absent + " is not readable by root",
                    ManagedAgentPreflight.unreadableFix("root", absent.toString())),
                    ManagedAgentPreflight.credentialsFileCheck(properties, root));
            assumeFalse(Files.isExecutable(locked), "root enters any directory");
            // Root reads whatever the modes say, but a credentials file this
            // process cannot reach may not be there at all.
            // root はモードにかかわらず読めるが、このプロセスから到達できない認証情報ファイルが実際に存在
            // するかどうかは分からない。
            Path missing = locked.resolve("harness.env");
            properties.getHarness().setCredentialsFile(missing.toString());
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL,
                    missing + " is not readable by " + runner + ", which runs this check",
                    "run --check as root"),
                    ManagedAgentPreflight.credentialsFileCheck(properties, root));
            // Nor that root reads a value file there whose property alone
            // tells it holds a secret, so the check would not open it.
            // その場所の値ファイルを root が読むかどうかも確かめられない。設定名だけで秘密情報と分かる
            // ため、検査はファイルを開かない。
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    lockedValue + " is not readable by " + runner + ", which runs this check",
                    "run --check as root"),
                    ManagedAgentPreflight.configFileCheck(lockedValue, root, runner,
                            "spring.datasource.password", Set.of()));
            // Nor can it see past a directory the account alone may enter.
            // そのアカウントだけが入れるディレクトリの先を見ることもできない。
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    behind + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.configFileCheck(behind, stranger));
            // Even for a config tree value file whose property alone tells it
            // holds a secret, which it then need not read.
            // 設定ツリーの値ファイルでも同じである。設定名だけで秘密情報を含むと分かる場合、検査が内容を
            // 読む必要はない。
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    value + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.configFileCheck(value, stranger, runner,
                            "spring.datasource.password", Set.of()));
            // Nor read a file the account alone may, to judge what it holds.
            // そのアカウントだけが読めるファイルについて、中身を判定するために読むこともできない。
            assertEquals(new ManagedAgentPreflight.Check("config",
                    ManagedAgentPreflight.Status.FAIL,
                    unread + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.configFileCheck(unread, stranger));
            // Nor a credentials file, which the startup validation reads as
            // this process, whoever the account.
            // 認証情報ファイルも同様で、起動時の検証は対象アカウントが誰でも、実行中のこのプロセスの権限で
            // 読む。
            properties.getHarness().setCredentialsFile(unread.toString());
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL,
                    unread + " is not readable by " + runner + ", which runs this check",
                    "run --check as qwen-preflight-stranger or as root"),
                    ManagedAgentPreflight.credentialsFileCheck(properties, stranger));
            assertEquals(new ManagedAgentPreflight.Check("credentials",
                    ManagedAgentPreflight.Status.FAIL,
                    unread + " is not readable by " + runner + ", which runs this check",
                    "run --check as root"),
                    ManagedAgentPreflight.credentialsFileCheck(properties, root));
        } finally {
            ServiceAccountTest.mode(locked, "rwx------");
            ServiceAccountTest.mode(searched, "rwx------");
        }
    }

    // 【補足】ここから toolPathCheck()（ワークスペースツールを使うための前提構成）のテスト群。
    // ワークスペースファイルを有効にするにはセッションストアが必須で、無効なら FAIL になることを確認する。
    @Test
    void requiresTheSessionStoreForWorkspaceFiles() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setApprovalMode("yolo");
        properties.getSessionStore().setEnabled(false);
        properties.getRuntimeBroker().setEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】Harness・セッションストア・Broker が有効で、作成ルートと検証付き復旧も設定された完全な構成は PASS。
    @Test
    void acceptsWorkspaceFilesWhenBothServicesAreEnabled() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setApprovalMode("yolo");
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        properties.getRuntimeBroker()
                .setVerifiedWorkspaceRecoveryEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】ワークスペースの置き場所（マウントか作成ルート）が無いと FAIL。
    @Test
    void rejectsWorkspaceFilesWithoutAMountOrCreationRoot() {
        ManagedAgentProperties properties = toolProperties();
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】作成ルートでワークスペースを作る場合は検証付き復旧（verified workspace recovery）も必須で、無ければ FAIL。
    @Test
    void rejectsWorkspaceCreationWithoutVerifiedRecovery() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】local-process 以外（テスト用 fixture-http など）の provisioner では検証しきれないため WARN。
    @Test
    void warnsWhenTheToolPathUsesAnotherProvisioner() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker().setProvisioner("fixture-http");
        assertEquals(ManagedAgentPreflight.Status.WARN,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】static provisioner はワークスペースファイルに対応しないので FAIL。
    @Test
    void rejectsWorkspaceFilesWithTheStaticProvisioner() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker().setProvisioner("static");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】SSH Runtime を有効にしてもノードが 1 つも設定されていなければ FAIL（メッセージに "SSH Runtime" を含む）。
    @Test
    void rejectsSshWithoutNodes() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        "tenant-1", "storage-1", "/tmp/workspace-mount")));
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.toolPathCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertTrue(check.detail().contains("SSH Runtime"));
    }

    // 【補足】ワークスペースファイル無効のまま作成ルートだけ設定するのは矛盾した構成なので FAIL。
    @Test
    void rejectsWorkspaceCreationWithoutWorkspaceFiles() {
        ManagedAgentProperties properties = toolProperties();
        properties.getHarness().setWorkspaceFilesEnabled(false);
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】ツールパスが対応しない分離クラス（isolation class）"tenant" を指定すると FAIL。
    @Test
    void rejectsAnUnsupportedIsolationClass() {
        ManagedAgentProperties properties = toolProperties();
        properties.getRuntimeBroker()
                .setWorkspaceCreationRoot("/tmp/workspace-root");
        properties.getRuntimeBroker()
                .setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setIsolationClass("tenant");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.toolPathCheck(properties).status());
    }

    // 【補足】databaseCheck() は MySQL の performance_schema への権限を確認する。H2 にはそれが無いので
    // "performance_schema grant missing" で FAIL になることを利用して、権限不足の報告を検証している。
    @Test
    void rejectsAMissingPerformanceSchemaGrant() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("spring.datasource.url",
                "jdbc:h2:mem:preflight-grant;DB_CLOSE_DELAY=-1");
        environment.setProperty("spring.datasource.username", "sa");
        environment.setProperty("spring.datasource.password", "");
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.databaseCheck(environment);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertTrue(check.detail().contains("performance_schema grant missing"));
    }

    // 【補足】クラスパスの JAR（絶対パス・相対パスどちらでも）から配布物の manifest.json を見つけ、
    // 期待スキーマバージョン（latestMigrationVersion）を読めることを確認する。
    @Test
    void findsTheManifestBesideTheOuterJar(@TempDir Path distribution)
            throws IOException {
        Path lib = Files.createDirectories(distribution.resolve("lib"));
        Path jar = Files.writeString(lib.resolve("server.jar"), "server");
        Path manifest = distribution.resolve("manifest.json");
        Files.writeString(manifest,
                "{\"compatibility\":{\"databaseSchema\":"
                        + "{\"latestMigrationVersion\":\"999\"}}}");
        assertEquals(manifest,
                ManagedAgentPreflight.findManifest(jar.toString()));
        Path relative = Path.of("").toAbsolutePath()
                .relativize(jar.toAbsolutePath());
        assertEquals(manifest,
                ManagedAgentPreflight.findManifest(relative.toString()));
        assertEquals("999",
                ManagedAgentPreflight.expectedSchemaVersion(manifest));
    }

    // 【補足】schemaCheck(DB の現在バージョン, マニフェストの期待バージョン, 検証処理) の比較規則を確認する。
    // 同じ・片方不明は PASS、DB が古ければ「初回起動で移行され、戻すにはバックアップが必要」と WARN、
    // DB が新しい（ダウングレード）か数値として解釈できなければ FAIL。バージョン比較は文字列順ではなく Flyway の順序。
    // SchemaValidation は関数型インターフェースで、ここでは何もしないラムダ () -> {} を渡している。
    @Test
    void readsAnOlderSchemaAsTheUpgradeTheFirstStartFinishes() {
        ManagedAgentPreflight.SchemaValidation valid = () -> {};
        for (String[] same : new String[][] {
                {"2", "2"}, {null, "2"}, {"2", null}, {"1.0", "1"}}) {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.schemaCheck(same[0], same[1], valid)
                            .status(), same[0] + "/" + same[1]);
        }
        // Flyway order, not text order: 1.9 comes before 1.10.
        // テキスト順でなく Flyway の順序では、1.9 が 1.10 より先に来る。
        ManagedAgentPreflight.Check older =
                ManagedAgentPreflight.schemaCheck("1.9", "1.10", valid);
        assertEquals(ManagedAgentPreflight.Status.WARN, older.status());
        assertEquals("schema=1.9; the first start migrates it to 1.10,"
                + " which only a database backup undoes", older.detail());
        ManagedAgentPreflight.Check newer =
                ManagedAgentPreflight.schemaCheck("10", "9", valid);
        assertEquals(ManagedAgentPreflight.Status.FAIL, newer.status());
        assertEquals("schema=10 but the manifest expects 9", newer.detail());
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.schemaCheck("2a", "2", valid).status());
    }

    // 【補足】DB が期待バージョンと同じときだけ、サーバーと同じスキーマ構造の検証（SchemaValidation）を実行することを確認する。
    // 検証が SQLException を投げれば FAIL。DB が新規（null）や移行前（古い）のときは検証を呼ばない（runs が 1 回のまま）。
    // int[] runs は、ラムダ内から書き換え可能なカウンターとして配列を使う Java の定番テクニック。
    @Test
    void validatesASchemaAtThisReleasesVersionAsTheServerDoes() {
        int[] runs = {0};
        ManagedAgentPreflight.SchemaValidation rewritten = () -> {
            runs[0]++;
            throw new SQLException(
                    "Managed schema column is missing: ma_session.x");
        };
        ManagedAgentPreflight.Check check =
                ManagedAgentPreflight.schemaCheck("1", "1", rewritten);
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals("schema=1 does not match this distribution: Managed"
                + " schema column is missing: ma_session.x", check.detail());
        // Neither a fresh database nor one an upgrade has yet to migrate is
        // held to this release's baseline.
        // 新規のデータベースも、アップグレードでまだ移行が済んでいないものも、このリリースの基準を満たす
        // よう要求されない。
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.schemaCheck(null, "1", rewritten)
                        .status());
        assertEquals(ManagedAgentPreflight.Status.WARN,
                ManagedAgentPreflight.schemaCheck("1", "2", rewritten)
                        .status());
        assertEquals(1, runs[0]);
    }

    // 【補足】H2（MySQL 互換モード）に Flyway で実際のマイグレーションを適用し、本物のスキーマ検証が PASS することを確認する。
    // その後で制約を 1 つ削除し、「同じバージョン番号なのに中身が違う」DB を FAIL として検出できることを確認する。
    @Test
    void holdsAMigratedDatabaseToTheBaselineThisReleaseShips() throws Exception {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:preflight-schema-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        Flyway.configure()
                .dataSource(source)
                .locations(ManagedSchema.FLYWAY_LOCATION)
                .load()
                .migrate();
        try (Connection connection = source.getConnection()) {
            assertEquals(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.schemaCheck(connection, "1").status());
            // What a release that rewrote its baseline finds in the database.
            // ベースラインを書き換えたリリースから見たデータベースの状態。
            try (Statement statement = connection.createStatement()) {
                statement.execute("ALTER TABLE ma_operation"
                        + " DROP CONSTRAINT ck_ma_operation_kind");
            }
            ManagedAgentPreflight.Check rewritten =
                    ManagedAgentPreflight.schemaCheck(connection, "1");
            assertEquals(ManagedAgentPreflight.Status.FAIL, rewritten.status());
            assertTrue(rewritten.detail().startsWith(
                    "schema=1 does not match this distribution: "),
                    rewritten.detail());
        }
    }

    // 【補足】ここからは authCheck()（認証設定とバインドアドレス）と startupValidationCheck() の小さなテスト群。
    // 認証なしの open モードで外部公開（0.0.0.0）するのは FAIL。
    @Test
    void rejectsOpenModeOnANonLoopbackBind() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("open");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    // 【補足】server.servlet.context-path（URL の接頭辞）は API パスや署名の前提を崩すため未対応で FAIL【推測】。
    @Test
    void rejectsAContextPath() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "127.0.0.1");
        environment.setProperty("server.servlet.context-path", "/prefix");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment,
                        new ManagedAgentProperties()).status());
    }

    // 【補足】spring.mvc.servlet.path も同様に未対応で FAIL。
    @Test
    void rejectsAServletPath() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "127.0.0.1");
        environment.setProperty("spring.mvc.servlet.path", "/api");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment,
                        new ManagedAgentProperties()).status());
    }

    // 【補足】allowInsecureBind で明示的に許可すれば、auto モードの外部公開も FAIL にはならない（運用者の明示的な選択を尊重）。
    @Test
    void acceptsAutoModeOnANonLoopbackBindWithInsecureOverride() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("auto");
        properties.getAuth().setAllowInsecureBind(true);
        assertNotEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    // 【補足】未知の認証モード名（タイプミス）は FAIL。
    @Test
    void rejectsAnUnknownAuthMode() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("typo");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    // 【補足】signed モードの署名鍵は 32 文字以上が必要で、31 文字なら FAIL。
    @Test
    void rejectsAShortSigningKey() {
        MockEnvironment environment = new MockEnvironment();
        environment.setProperty("server.address", "0.0.0.0");
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getAuth().setMode("signed");
        properties.getAuth().setSigningKey("x".repeat(31));
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.authCheck(environment, properties)
                        .status());
    }

    // 【補足】既定値だけの ManagedAgentProperties は起動時検証を PASS する（既定構成で起動できることの保証）。
    @Test
    void acceptsTheDefaultStartupProperties() {
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.startupValidationCheck(
                        new ManagedAgentProperties()).status());
    }

    // 【補足】ツール実行承認のタイムアウトが短すぎる（500ms）と FAIL。
    @Test
    void rejectsAnOutOfRangeApprovalTimeout() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setApprovalTimeout(Duration.ofMillis(500));
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(properties)
                        .status());
    }

    // 【補足】バウンドセッションの分離クラスに未対応の値を指定すると FAIL。
    @Test
    void rejectsAnInvalidBoundSessionIsolation() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setBoundSessionIsolationClass("tenant");
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(properties)
                        .status());
    }

    // 【補足】SSH Runtime はワークスペースファイル機能が前提なので、単独で有効にすると FAIL。
    @Test
    void rejectsSshWithoutWorkspaceFiles() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().getSsh().setEnabled(true);
        assertEquals(ManagedAgentPreflight.Status.FAIL,
                ManagedAgentPreflight.startupValidationCheck(properties)
                        .status());
    }

    // 【補足】ワークスペースファイル用の基本構成（Harness・セッションストア・Broker 有効、承認モード yolo）を作るヘルパー。
    // 各テストはここから 1〜2 項目だけ変えて結果を確認する。
    private static ManagedAgentProperties toolProperties() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getHarness().setApprovalMode("yolo");
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        return properties;
    }

    // 【補足】Harness の認証情報ファイル（KEY=VALUE 形式の .env）を一時ファイルとして作るヘルパー。
    private static Path credentialsFile(Path directory, String token,
            String digest) throws IOException {
        return Files.writeString(Files.createTempFile(directory, "harness", ".env"),
                "QWEN_SERVER_TOKEN=" + token
                        + "\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=" + digest
                        + "\n");
    }

    // Binds the file the way startup validation does before run()'s
    // Harness row.
    // run() の Harness 行を処理する前に、起動時の検証と同じ方法でファイルをバインドする。
    private static ManagedAgentProperties fromFile(Path file, String baseUrl) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getHarness().setCredentialsFile(file.toString());
        properties.getHarness().setBaseUrl(baseUrl);
        properties.validateForPreflight();
        return properties;
    }

    // 【補足】環境変数でトークン・ダイジェストを直接設定した Harness 有効構成を作るヘルパー（baseUrl だけ差し替え可能）。
    private static ManagedAgentProperties harness(String baseUrl) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getHarness().setBaseUrl(baseUrl);
        return properties;
    }

    // 【補足】指定バイト数のゼロ配列を Base64 文字列にする。鍵長の検証用ダミー値。
    private static String encoded(int bytes) {
        return Base64.getEncoder().encodeToString(new byte[bytes]);
    }
}
