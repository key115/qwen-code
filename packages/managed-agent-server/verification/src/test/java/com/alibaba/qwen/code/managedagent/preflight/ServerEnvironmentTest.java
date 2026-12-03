package com.alibaba.qwen.code.managedagent.preflight;

// 【補足】このファイルの役割: ServerEnvironment（サーバーと同じ手順で Spring の Environment を準備するクラス）と、
// それを使う ManagedAgentPreflight の config 行・ファイル行のテスト。
// 事前チェック（--check）が「サーバーが実際に読むのと同じ設定ファイル群」を特定できることが重要で、
// 特定を誤ると、秘密を含むファイルのパーミッション検査漏れや、起動失敗の原因ファイルの取り違えが起きる。
// 主な観点:
//   1. Spring Boot の設定探索（既定の場所、additional-location / location、import、プロファイル別ファイル、
//      ワイルドカード、config tree、XML）を正確に再現し、読まれるファイルを漏れなく・重複なく列挙する
//   2. 起動できない設定（存在しない・構文エラー・読めない・未解決プレースホルダー）を原因ファイル付きで FAIL にする
//   3. コメントアウトされた行も含め、秘密を含むファイルが他者から読めるなら WARN（chmod 600 を案内）
//   4. サービスアカウントの権限で読めるかを判定し、判定できない場合は実行すべきアカウントを案内する
//   5. 悪意ある YAML（自己参照エイリアスや指数的展開）で固まらない
// POSIX パーミッションやシンボリックリンクに依存するため、クラス全体を Windows では無効（@DisabledOnOs）にしている。

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.ApplicationContextFactory;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.env.OriginTrackedMapPropertySource;
import org.springframework.boot.origin.OriginTrackedValue;
import org.springframework.boot.origin.TextResourceOrigin;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.MutablePropertySources;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.env.SystemEnvironmentPropertySource;
import org.springframework.core.io.FileSystemResource;

import java.io.IOException;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFileAttributes;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeFalse;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * The preflight reads the configuration the server reads (#16057): Spring's
 * own preparation of the environment, so files at its default locations,
 * imports and profile files count, and a configuration the server would
 * refuse fails the config row.
 *
 * 事前検査はサーバーと同じ設定を読む（#16057）。Spring 自身に環境を準備させるため、既定の場所の
 * ファイル、インポート、プロファイル用ファイルも含み、サーバーが拒否する設定なら設定の行も失敗と
 * なる。
 */
@DisabledOnOs(OS.WINDOWS)
class ServerEnvironmentTest {
    // 【補足】JUnit がテストごとに作り、終了後に削除する一時ディレクトリ。設定ファイルはすべてこの下に作る。
    @TempDir
    Path directory;

    /** A servlet environment with these process variables and no system properties.
     * 指定のプロセス環境変数を持ち、システムプロパティのないサーブレット環境。
     */
    private static ConfigurableEnvironment environment(Map<String, Object> variables) {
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
        return environment;
    }

    /** What the launcher or server.env sets. （ランチャーまたは server.env が設定する内容。） */
    private static ConfigurableEnvironment named(String locations) {
        return environment(Map.of("SPRING_CONFIG_ADDITIONAL_LOCATION", locations));
    }

    // 【補足】@TempDir の一時ディレクトリ配下に設定ファイルを作るヘルパー（親ディレクトリも作成）。
    private Path write(String name, String text) throws IOException {
        Path file = directory.resolve(name);
        Files.createDirectories(file.getParent());
        Files.writeString(file, text);
        return file;
    }

    // 【補足】ManagedAgentPreflight.prepare() の引数順を入れ替えただけのヘルパー。Spring と同じ手順で環境を準備し、
    // 読んだファイル一覧（files）・失敗内容（failure）・覗けなかったディレクトリ（hidden）などを持つ Prepared を返す。
    // checks には準備中に記録される注意行が追加される。
    private static ManagedAgentPreflight.Prepared prepare(
            ConfigurableEnvironment environment,
            List<ManagedAgentPreflight.Check> checks, String... args) {
        return ManagedAgentPreflight.prepare(args, environment, checks);
    }

    /** The config rows of a preparation, as this process. （このプロセスの権限で環境を準備した際の設定に関する行。） */
    private static List<ManagedAgentPreflight.Check> rows(
            ManagedAgentPreflight.Prepared prepared) {
        return ManagedAgentPreflight.configChecks(prepared, null,
                System.getProperty("user.name"));
    }

    /** The one row for a configuration Spring refused. （Spring が拒否した設定についての1行。） */
    private static ManagedAgentPreflight.Check refused(ConfigurableEnvironment environment) {
        ManagedAgentPreflight.Prepared prepared =
                prepare(environment, new ArrayList<>());
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(1, rows.size(), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.FAIL, rows.get(0).status());
        return rows.get(0);
    }

    /**
     * An environment Spring has prepared, or failed to, which keeps the
     * files it looked for, as the one a failure is read from does.
     *
     * Spring が準備した環境、または準備に失敗した環境。失敗内容を読み取る実際の環境と同様、Spring
     * が探したファイルを保持する。
     */
    private static ConfigurableEnvironment looked(ConfigurableEnvironment environment) {
        try {
            ServerEnvironment.prepare(new String[0], environment);
        } catch (RuntimeException refused) {
            // Spring looked before it refused.
            // Spring は拒否する前にファイルを探している。
        }
        return environment;
    }

    /** What Spring throws for a file, as the server would meet it. （サーバーで実際に遭遇する、ファイルに関して Spring が投げる例外。） */
    private static RuntimeException thrown(ConfigurableEnvironment environment) {
        return assertThrows(RuntimeException.class,
                () -> ServerEnvironment.prepare(new String[0], environment));
    }

    // 【補足】ポート 0 で一時的にソケットを開き、OS が割り当てた空きポート番号を得るヘルパー。
    private static int freePort() throws IOException {
        try (ServerSocket probe = new ServerSocket(0)) {
            return probe.getLocalPort();
        }
    }

    /**
     * Skips where another account cannot reach the temporary directory, as
     * under macOS's per-user TMPDIR.
     *
     * macOS のユーザー別 TMPDIR など、別のアカウントから一時ディレクトリに到達できない環境では
     * スキップする。
     */
    private void assumeOthersCanSearchTheDirectory() {
        ServiceAccountTest.assumeOthersCanSearchAbove(directory);
    }

    // 【補足】OS に "nobody" アカウントがあるか。無い環境ではそのアカウントを使うテストを assumeTrue でスキップする。
    private static boolean nobodyExists() {
        return ServiceAccountTest.nobodyExists();
    }

    // 【補足】このファイルの中心となるテスト（issue #16057 の再発防止）。明示した設定ファイルだけでなく、
    // そこからの spring.config.import、プロファイル別ファイル（application-edge.yml）、既定の場所の
    // config/application.yml まで、サーバーが実際に読むすべてのファイルを列挙し、それぞれ config 行（PASS）を出すことを確認する。
    // 同梱の既定値（クラスパス上の application.yml）は値としては読むが、ファイル行には出さない。
    @Test
    void readsEveryFileTheServerReadsBesideTheNamedOne() throws IOException {
        // server.env names /etc's file, and the server also reads the
        // distribution's config/application.yml, which Spring finds at its
        // default ./config/ location in the unit's working directory. This
        // JVM's working directory is the module's, so the test names that
        // directory; readsTheFilesAtTheDefaultLocationsOfTheDirectoryItRunsIn
        // reads it unnamed, in a JVM of its own.
        // server.env は /etc のファイルを指定し、サーバーは配布物の config/application.yml も読む。
        // Spring がサービスの作業ディレクトリの既定位置 ./config/ で見つけるためである。この JVM
        // の作業ディレクトリはモジュールなのでテストでは対象ディレクトリを明示する。
        // readsTheFilesAtTheDefaultLocationsOfTheDirectoryItRunsIn は独立した JVM で明示せず読み取る。
        Path imported = write("etc/runtime.yml", "server.address: 127.0.0.2\n");
        Path named = write("etc/application.yml", "spring.profiles.active: edge\n"
                + "spring.config.import: file:" + imported + "\n");
        // A named file's profile variant keeps its extension.
        // 明示したファイルのプロファイル別ファイルは同じ拡張子を維持する。
        Path profile = write("etc/application-edge.yml",
                "qwen.managed-agent.harness.base-url: http://127.0.0.1:4171\n");
        Path beside = write("dist/config/application.yml", "server.port: 9090\n");
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.Prepared prepared = prepare(named("file:" + named
                + ",optional:file:" + beside.getParent() + "/"), checks);

        assertTrue(checks.isEmpty(), checks.toString());
        assertNull(prepared.failure());
        ConfigurableEnvironment environment = prepared.environment();
        assertEquals("9090", environment.getProperty("server.port"));
        assertEquals("127.0.0.2", environment.getProperty("server.address"));
        assertEquals("http://127.0.0.1:4171",
                environment.getProperty("qwen.managed-agent.harness.base-url"));
        // The packaged defaults are read too, and listed as no file.
        // 同梱の既定値も読み込むが、ファイルとしては列挙しない。
        assertEquals("qwen-managed-agent-server",
                environment.getProperty("spring.application.name"));
        assertEquals(Set.of(named, imported, profile, beside),
                Set.copyOf(prepared.files()));
        assertEquals(4, prepared.files().size(), prepared.files().toString());

        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(4, rows.size(), rows.toString());
        for (ManagedAgentPreflight.Check row : rows) {
            assertEquals("config", row.name());
            assertEquals(ManagedAgentPreflight.Status.PASS, row.status(), row.toString());
            assertTrue(prepared.files().contains(Path.of(row.detail())), row.detail());
        }
    }

    // 【補足】同じファイルが 2 つの場所指定から見つかっても、一覧には 1 回だけ載ることを確認する。
    @Test
    void listsAFileReadThroughTwoLocationsOnce() throws IOException {
        // The launcher names config/application.yml, which Spring's default
        // location in the distribution's root finds again.
        // ランチャーが示す config/application.yml は、配布物のルートで Spring の既定の検索場所からも
        // 見つかる。
        Path config = write("config/application.yml", "server.port: 9090\n");
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.Prepared prepared = prepare(named("file:" + config
                + ",optional:file:" + config.getParent() + "/"), checks);
        assertTrue(checks.isEmpty(), checks.toString());
        assertEquals(List.of(config), prepared.files());
    }

    // 【補足】自分自身を指すシンボリックリンクを含む場所でも無限ループせず（30 秒のタイムアウトで保証）、
    // ファイルも隠れディレクトリも報告しないことを確認する。
    @Test
    void stopsAtASymbolicLinkToItself() throws IOException {
        // Spring reads no file through it, and the check names no directory for it.
        // Spring はここからファイルを読まず、検査も対象ディレクトリを報告しない。
        Path loop = Files.createSymbolicLink(directory.resolve("loop"), Path.of("loop"));
        ManagedAgentPreflight.Prepared prepared = assertTimeoutPreemptively(Duration.ofSeconds(30),
                () -> prepare(named("optional:file:" + loop + "/application.yml"), new ArrayList<>()));
        assertNull(prepared.failure());
        assertEquals(List.of(), prepared.files());
        assertEquals(List.of(), prepared.hidden());
    }

    // 【補足】Linux カーネルはシンボリックリンクを最大 40 段までしかたどらない。事前チェックも同じ上限で動き、
    // 41 段では到達不能（何も報告しない）、40 段なら「中を覗けないディレクトリ」（Hidden）として報告することを確認する。
    @Test
    @EnabledOnOs(OS.LINUX)
    void followsNoMoreSymbolicLinksThanTheKernel() throws IOException {
        // A chain of links to a directory this process cannot enter. Linux
        // follows 40 links and no more, so the server cannot reach the
        // directory through 41, and the check names none. The chain starts
        // at the real path, so no link above it counts.
        // このプロセスが入れないディレクトリへのシンボリックリンクの連鎖。Linux がたどるリンクは40個まで
        // なので、41個を通してはサーバーも到達できず、検査はディレクトリを報告しない。
        // 連鎖は実パスから始め、それより上位のリンクを数に含めない。
        Path root = directory.toRealPath();
        Path linked = Files.createDirectory(root.resolve("linked"));
        Path chain = linked;
        for (int link = 1; link <= 41; link++) {
            chain = Files.createSymbolicLink(root.resolve("link" + link), chain.getFileName());
        }
        Path within = root.resolve("link40");
        assertTrue(Files.isDirectory(within), "the kernel follows 40 links");
        assertFalse(Files.isDirectory(chain), "the kernel follows no more than 40 links");
        Files.setPosixFilePermissions(linked, PosixFilePermissions.fromString("---------"));
        try {
            assumeFalse(Files.isExecutable(linked), "root enters any directory");
            ManagedAgentPreflight.Prepared prepared =
                    prepare(named("optional:file:" + chain + "/"), new ArrayList<>());
            assertNull(prepared.failure());
            assertEquals(List.of(), prepared.files());
            assertEquals(List.of(), prepared.hidden());
            // Through 40, the directory is one it cannot look in.
            // リンクが40個なら到達し、内容を調べられないディレクトリとして判定する。
            assertEquals(List.of(new ServerEnvironment.Hidden(linked, false)),
                    prepare(named("optional:file:" + within + "/"), new ArrayList<>()).hidden());
        } finally {
            Files.setPosixFilePermissions(linked, PosixFilePermissions.fromString("rwx------"));
        }
    }

    // 【補足】spring.config.location（場所の「置き換え」）を指定すると、クラスパス上の同梱既定値（server.address=127.0.0.1）
    // まで読まれなくなる Spring の挙動を再現できていることを確認する。外部公開の危険に気付くために重要。
    @Test
    void aReplacedLocationDropsTheClasspathDefaults() throws IOException {
        // spring.config.location replaces the classpath location as well, and
        // with it the packaged loopback address, unless it names it again.
        // spring.config.location はクラスパス上の場所も置き換える。そこを改めて指定しない限り、
        // 同梱のループバックアドレスも適用されない。
        Path etc = Files.createDirectories(directory.resolve("etc"));
        assertEquals("127.0.0.1", prepare(environment(Map.of()), new ArrayList<>())
                .environment().getProperty("server.address"));
        assertNull(prepare(environment(Map.of("SPRING_CONFIG_LOCATION", "file:" + etc + "/")),
                new ArrayList<>()).environment().getProperty("server.address"));
        assertEquals("127.0.0.1", prepare(environment(Map.of("SPRING_CONFIG_LOCATION",
                "optional:classpath:/,file:" + etc + "/")), new ArrayList<>())
                .environment().getProperty("server.address"));
    }

    // 【補足】後に指定した場所の値が優先されるが、後のファイルに無いキー（server.address）は前のファイルの値が残ることを確認する。
    @Test
    void laterLocationsOverrideEarlierOnesWithoutDroppingKeys() throws IOException {
        Path first = write("first.yml", "server:\n  address: 0.0.0.0\n  port: 1\n");
        Path second = write("second.yml", "server:\n  port: 0\n");
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ConfigurableEnvironment environment = prepare(environment(Map.of()),
                checks, "--spring.config.additional-location=file:" + first
                        + ",file:" + second).environment();
        assertTrue(checks.isEmpty(), checks.toString());
        assertEquals("0.0.0.0", environment.getProperty("server.address"));
        assertEquals("0", environment.getProperty("server.port"));
    }

    // 【補足】コマンドライン引数の spring.config.additional-location が環境変数より優先され、
    // 環境変数側のファイルは読まれないことを確認する。
    @Test
    void theArgumentNamesTheLocationOverTheVariable() throws IOException {
        Path argument = write("argument.yml", "server.port: 9091\n");
        Path variable = write("variable.yml", "server.port: 9092\n");
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.Prepared prepared = prepare(named("file:" + variable),
                checks, "--spring.config.additional-location=file:" + argument);
        assertTrue(checks.isEmpty(), checks.toString());
        assertEquals("9091", prepared.environment().getProperty("server.port"));
        assertEquals(List.of(argument), prepared.files());
    }

    // 【補足】サーバーが起動に失敗する設定（存在しないファイルの指定、YAML 構文エラー）を config 行の FAIL として報告し、
    // 原因のファイルと行・列を特定することを確認する。Spring のエラーにはファイル名が無いため、事前チェックが
    // 候補ファイルを自前で解析して原因を探す。その際、実際には読まれなかった候補に含まれる「悪意ある YAML」
    // （自己参照エイリアス、Billion Laughs 型の指数的展開）で固まらないこと（assertTimeoutPreemptively で 10 秒以内）、
    // 未知のタグ・重複キー・巨大ファイルも Spring と同じエラーになることも検証している。
    @Test
    void failsTheConfigRowWhereTheServerWouldNotStart() throws IOException {
        Path missing = directory.resolve("missing.yml");
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.Prepared prepared =
                prepare(named("file:" + missing), checks);
        assertTrue(checks.isEmpty(), checks.toString());
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(1, rows.size(), rows.toString());
        ManagedAgentPreflight.Check config = rows.get(0);
        assertEquals("config", config.name());
        assertEquals(ManagedAgentPreflight.Status.FAIL, config.status());
        assertEquals(missing + " does not exist", config.detail());
        assertEquals("create it, or correct the location that names it",
                config.fix());
        assertNull(prepared.failure().unreadable());
        // No file rows follow, and the other rows read the packaged defaults.
        // 続くファイル行はなく、ほかの行は同梱の既定値を読む。
        assertEquals(List.of(), prepared.files());
        assertEquals("qwen-managed-agent-server",
                prepared.environment().getProperty("spring.application.name"));

        // An import names a location as well.
        // インポートも場所を指定する。
        Path importing = write("importing.yml",
                "spring.config.import: file:" + missing + "\n");
        assertEquals(missing + " does not exist",
                refused(named("file:" + importing)).detail());

        // A file Spring cannot parse stops the server too. Spring's error
        // names no file, so the row finds the one that does not parse.
        // Spring が解析できないファイルはサーバーの起動も止める。Spring のエラーにはファイル名がない
        // ため、報告行は解析に失敗したファイルを特定する。
        Path fine = write("fine.yml", "server.port: 9090\n");
        Path broken = write("broken.yml", "server: [\n");
        ManagedAgentPreflight.Check yaml = refused(named("file:" + fine + ",file:" + broken));
        assertEquals(broken + ", line 2, column 1: expected the node content,"
                + " but found '<stream end>'", yaml.detail());
        assertEquals("fix the YAML syntax", yaml.fix());
        // As in a file an import names from inside another, which Spring
        // looked up as any other.
        // 別のファイル内からインポートして指定した場所も同様で、Spring はほかと同じように検索している。
        Path importer = write("importer.yml",
                "spring.config.import: file:" + broken + "\n");
        assertEquals(broken + ", line 2, column 1: expected the node"
                + " content, but found '<stream end>'",
                refused(named("file:" + importer)).detail());
        // And in one a location tells Spring is YAML, whatever its name.
        // 名前にかかわらず、場所の指定により Spring が YAML として読むファイルでも同様である。
        Path hinted = write("broken.conf", "server: [\n");
        assertEquals(hinted + ", line 2, column 1: expected the node content,"
                + " but found '<stream end>'",
                refused(named("file:" + hinted + "[.yml]")).detail());
        // Spring stopped at the first, so a candidate it never read may hold
        // an alias its YAML loader would follow without end; that is no
        // culprit, and the row still names the file.
        // Spring は最初のファイルで停止したので、実際には読まなかった候補ファイルに、YAML ローダーが
        // 無限にたどるエイリアスが含まれていても原因ではない。報告行は引き続き最初のファイルを示す。
        Path endless = write("f/w/a/app.conf", "a: &x [*x]\n");
        assertEquals(broken + ", line 2, column 1: expected the node content,"
                + " but found '<stream end>'", refused(named("optional:file:"
                        + endless.getParent().getParent() + "/*/app.conf[.yml],file:" + broken))
                        .detail());
        // A wildcard's variant of a profile no one activated is a candidate
        // Spring never read: nor is one whose key holds a collection that
        // holds itself, which overflows as it is hashed.
        // ワイルドカードで見つかる、誰も有効にしていないプロファイル用ファイルも Spring が読まなかった
        // 候補である。自分自身を含むコレクションをキーに持ち、ハッシュ計算でスタックオーバーフローする
        // ファイルも同様に原因ではない。
        Path unparsed = write("chain/sub/application.yml", "server: [\n");
        write("chain/sub/application-edge.yml", "? [&a [*a]]\n: 1\n");
        assertEquals(unparsed + ", line 2, column 1: expected the node content, but found"
                + " '<stream end>'", refused(named("optional:file:" + directory.resolve("chain")
                        + "/*/")).detail());
        // Nor one that would expand an alias of aliases without end.
        // エイリアスのエイリアスを際限なく展開してしまうファイル（いわゆる Billion Laughs 攻撃）も同様である。
        StringBuilder laughs = new StringBuilder("{a0: &a0 [x]");
        for (int level = 1; level < 9; level++) {
            laughs.append(", a").append(level).append(": &a").append(level).append(" [")
                    .append(String.join(", ", Collections.nCopies(10, "*a" + (level - 1))))
                    .append("]");
        }
        // Nor one whose key is such an alias, which hashing would expand.
        // そのようなエイリアスをキーに持ち、ハッシュ計算で展開されてしまうファイルも同様である。
        StringBuilder keyed = new StringBuilder("a0: &a0 [x]\n");
        for (int level = 1; level < 11; level++) {
            keyed.append('a').append(level).append(": &a").append(level).append(" [")
                    .append(String.join(", ", Collections.nCopies(10, "*a" + (level - 1))))
                    .append("]\n");
        }
        Path unread = write("bomb/sub/application.yml", "server: [\n");
        write("bomb/sub/application-edge.yml", laughs + "}\n");
        write("bomb/sub/application-keyed.yml", keyed + "? *a10\n: 1\n");
        StringBuilder doubled = new StringBuilder("a0: &a0 [x, x]\n");
        for (int level = 1; level <= 20; level++) {
            doubled.append('a').append(level).append(": &a").append(level).append(" [*a")
                    .append(level - 1).append(", *a").append(level - 1).append("]\n");
        }
        write("bomb/sub/application-recursive.yml", doubled + "? &k [*a20, *k]\n: 1\n");
        assertTimeoutPreemptively(Duration.ofSeconds(10), () -> assertEquals(unread
                + ", line 2, column 1: expected the node content, but found '<stream end>'",
                refused(named("optional:file:" + directory.resolve("bomb") + "/*/")).detail()));
        // It reads each candidate as Spring's loader would otherwise: a tag
        // it has no constructor for is the same error, and so is a key twice,
        // and a file of any size is read.
        // それ以外は各候補を Spring のローダーと同様に読む。コンストラクターがないタグもキーの重複も同じ
        // エラーとして扱い、ファイルの大きさによらず読み取る。
        Path tagged = write("tag/application.yml", "a: !vault abc\n");
        assertTrue(refused(named("optional:file:" + tagged.getParent() + "/")).detail()
                .startsWith(tagged + ", line 1, column 4: could not determine a constructor"));
        // Within bounds, though: a recursive key, which Spring allows, ends
        // the reading before Spring's error, which the row still gives.
        // ただし処理には制限を設ける。Spring が許す再帰的なキーについては、Spring 自身のエラー箇所に
        // 達する前に読み取りを止めるが、報告行には元の Spring のエラーを示す。
        Path recursive = write("rk/application.yml", "&m {*m: 1}\n---\nb: [\n");
        assertEquals("a configuration file, line 4, column 1: expected the node content, but"
                + " found '<stream end>'", refused(named("optional:file:" + recursive.getParent()
                        + "/")).detail());
        Path dated = write("date/application.yml", "2001-01-01: a\n2001-01-01: b\n");
        assertTrue(refused(named("optional:file:" + dated.getParent() + "/")).detail()
                .startsWith(dated + ", line 2, column 1: found duplicate key 2001-01-01"));
        Path twice = write("dup/application.yml", "a: 1\na: 2\n");
        assertTrue(refused(named("optional:file:" + twice.getParent() + "/")).detail()
                .startsWith(twice + ", line 2, column 1: found duplicate key a"));
        Path large = write("large/application.yml",
                "# padding\n".repeat(400_000) + "server: [\n");
        assertTrue(refused(named("optional:file:" + large.getParent() + "/")).detail()
                .startsWith(large + ", line 400002, column 1: expected the node content"));
        // Where the check cannot make a path of a name Spring looks for,
        // Spring's error still makes the row, of the files it looked up.
        // Spring が探す名前を検査側でパスにできなくても、Spring が検索したファイルの結果には元のエラーを
        // 記録する。
        Files.createDirectories(directory.resolve("nulw/a"));
        assertEquals(broken + ", line 2, column 1: expected the node content,"
                + " but found '<stream end>'", refused(named("optional:file:"
                        + directory.resolve("nulw") + "/*/x\u0000.yml,file:" + broken)).detail());
    }

    // 【補足】設定ファイルの解析に失敗しても、他の行は「Spring に渡された入力」（引数・環境変数・同梱既定値）で
    // 評価を続けられることを確認する。失敗前のファイルの値（server.port=9090）は混ざらない。
    @Test
    void theOtherRowsReadWhatSpringWasGivenWhereItRefuses() throws IOException {
        Path fine = write("fine.yml", "server.port: 9090\n");
        Path broken = write("broken.yml", "server: [\n");
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION", "file:" + fine + ",file:" + broken);
        variables.put("SERVER_ADDRESS", "127.0.0.2");
        variables.put("QWEN_MANAGED_AGENT_SERVICE_USER", "qwen-preflight-stranger");
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.Prepared prepared = prepare(environment(variables), checks,
                "--server.address=0.0.0.0", "--qwen.managed-agent.auth.mode=open");
        assertTrue(prepared.failure().detail().startsWith(broken.toString()),
                prepared.failure().toString());
        ConfigurableEnvironment environment = prepared.environment();
        // The arguments over the process environment, which the packaged
        // defaults map; no file Spring read before it failed.
        // 引数は、同梱の既定値にマッピングされるプロセス環境変数より優先される。Spring が失敗前に読んだ
        // ファイルはない。
        assertEquals("0.0.0.0", environment.getProperty("server.address"));
        assertEquals("open", environment.getProperty("qwen.managed-agent.auth.mode"));
        assertEquals("qwen-preflight-stranger",
                ManagedAgentPreflight.bind(environment, checks).getServiceUser());
        assertEquals("qwen-managed-agent-server",
                environment.getProperty("spring.application.name"));
        assertTrue(!"9090".equals(environment.getProperty("server.port")),
                environment.getProperty("server.port"));
        assertTrue(checks.isEmpty(), checks.toString());
    }

    // 【補足】ファイル内で有効化されたプロファイルの別ファイルが構文エラーの場合、有効でないプロファイルのファイル
    // （別のエラーを含んでいても）ではなく、実際に読まれた edge 用ファイルを原因として示すことを確認する。
    @Test
    void namesTheProfileVariantThatDoesNotParse() throws IOException {
        // The named file activates the profile, so the environment Spring
        // was given does not say which variants it read.
        // 明示されたファイルがプロファイルを有効にするため、Spring に最初に渡された環境だけではどの
        // プロファイル別ファイルを読んだか特定できない。
        Path named = write("etc/application.yml", "spring.profiles.active: edge\n");
        Path edge = write("etc/application-edge.yml", "server: [\n");
        // A variant no profile activates may hold another error, or the same
        // one elsewhere, and is no culprit; they sort first.
        // 有効にしていないプロファイルのファイルは先に並び、別のエラーや別の箇所の同じエラーを含むことも
        // あるが、今回の原因ではない。
        write("etc/application-a.yml", "a: b: c\n");
        write("etc/application-b.yml", "a: 1\nserver: [\n");
        assertEquals(edge + ", line 2, column 1: expected the node content,"
                + " but found '<stream end>'", refused(named("file:" + named)).detail());
        // In a directory location as well.
        // ディレクトリを指定した場合も同様である。
        Path config = write("dist/config/application.yml", "spring.profiles.active: edge\n");
        Path variant = write("dist/config/application-edge.yml", "server: [\n");
        assertEquals(variant + ", line 2, column 1: expected the node content,"
                + " but found '<stream end>'",
                refused(named("optional:file:" + config.getParent() + "/")).detail());
    }

    // 【補足】読み取り権限の無いファイルを、Spring の FileNotFoundException から特定し、
    // 「どのアカウントが読めないか」と chown/chmod の修正案を示すことを確認する（import 経由でも同様）。
    @Test
    void namesTheFileThisProcessCannotRead() throws IOException {
        // Spring words it as its cause's FileNotFoundException, with the
        // location as written; the row names the file and the account.
        // Spring は原因の FileNotFoundException と指定どおりの場所をメッセージに使う。報告行にはファイル
        // とアカウントを示す。
        Path locked = write("locked.yml", "server.port: 9090\n");
        Files.setPosixFilePermissions(locked, PosixFilePermissions.fromString("---------"));
        assumeFalse(Files.isReadable(locked), "root reads any file");
        ManagedAgentPreflight.Check config = refused(named("file:" + locked));
        String user = System.getProperty("user.name");
        assertEquals(locked + " is not readable by " + user, config.detail());
        assertEquals("chown " + user + " " + locked + ", chmod 600 " + locked
                + ", and let " + user + " enter every directory on its path,"
                + " following symbolic links", config.fix());
        // Reached through an import inside another file, as well.
        // 別のファイル内のインポートを通じて到達した場合も同様である。
        Path importer = write("importer.yml", "spring.config.import: file:" + locked + "\n");
        config = refused(named("file:" + importer));
        assertEquals(locked + " is not readable by " + user, config.detail());
        assertEquals(ManagedAgentPreflight.unreadableFix(user, locked.toString()), config.fix());
    }

    // 【補足】ServerEnvironment.failure() が、Spring・NIO のどちらの例外表現（絶対パス・相対パス・AccessDeniedException）からでも
    // 読めなかったファイルを特定できることを確認する。読める・存在するの判定はラムダで差し替えている。
    @Test
    void namesTheFileTheIoErrorNamesWhereverSpringFoundIt() throws IOException {
        // An import inside another file names a file no location does.
        // 他のどの場所にも明示していないファイルを、別ファイル内のインポートが指定する。
        Path secrets = write("etc/secrets.yml", "spring.datasource.password: x\n");
        String user = System.getProperty("user.name");
        java.util.function.Predicate<Path> locked =
                file -> !file.toAbsolutePath().normalize().equals(secrets);
        for (RuntimeException error : List.of(cannotRead(secrets.toString()),
                // Relative to the working directory, as Spring opened it.
                // Spring が開いたとおり、作業ディレクトリからの相対指定とする。
                cannotRead("etc/secrets.yml"),
                // And as NIO words it.
                // NIO によるエラー表現の場合も同様である。
                new IllegalStateException(new java.nio.file.AccessDeniedException(
                        secrets.toString())))) {
            ServerEnvironment.Failure failure = ServerEnvironment.failure(error,
                    environment(Map.of()), locked, file -> false, directory);
            assertEquals(secrets + " is not readable by " + user, failure.detail(),
                    error.toString());
            assertEquals(secrets, failure.unreadable());
        }
        // A file it can read is not the one Spring could not.
        // 読み取り可能なファイルを、Spring が読めなかったファイルと取り違えない。
        assertEquals("etc/secrets.yml (Permission denied)", ServerEnvironment.failure(
                cannotRead("etc/secrets.yml"), environment(Map.of()), file -> true,
                file -> false, directory).detail());
    }

    // 【補足】サービスアカウント（QWEN_MANAGED_AGENT_SERVICE_USER=nobody）を指定した場合:
    // サーバーも読めないなら「nobody が読めない」と修正案を示し、事前チェック実行者だけが読めないなら
    // 「nobody か root で --check を実行せよ」と案内することを確認する。
    @Test
    void namesTheServiceAccountWhereTheServerCannotReadTheFile() throws IOException {
        assumeOthersCanSearchTheDirectory();
        // The guide's second terminal: neither root nor the service account
        // runs the check, with server.env's QWEN_MANAGED_AGENT_SERVICE_USER.
        // ガイドで使う2つ目の端末。検査は root でもサービスアカウントでもないユーザーで実行し、
        // server.env の QWEN_MANAGED_AGENT_SERVICE_USER を使う。
        Path locked = write("etc/application.yml", "server.port: 9090\n");
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        Files.setPosixFilePermissions(locked.getParent(),
                PosixFilePermissions.fromString("rwxr-xr-x"));
        Files.setPosixFilePermissions(locked, PosixFilePermissions.fromString("---------"));
        assumeFalse(Files.isReadable(locked), "root reads any file");
        assumeTrue(nobodyExists(), "no account named nobody");
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION", "file:" + locked);
        variables.put("QWEN_MANAGED_AGENT_SERVICE_USER", "nobody");
        // The server cannot read it either: the fix is for its account.
        // サーバーもこのファイルを読めないため、修正の案内はサーバーのアカウント向けにする。
        List<ManagedAgentPreflight.Check> config = ManagedAgentPreflight.checks(
                new String[] {"--check", "--spring.datasource.url="}, environment(variables))
                .stream().filter(row -> row.name().equals("config")).toList();
        assertEquals(1, config.size(), config.toString());
        assertEquals(locked + " is not readable by nobody", config.get(0).detail());
        assertEquals(ManagedAgentPreflight.unreadableFix("nobody", locked.toString()),
                config.get(0).fix());
        // Only this process cannot read it, so it cannot check what the server reads.
        // 読めないのはこのプロセスだけで、サーバーが何を読むかはここから検査できない。
        Files.setPosixFilePermissions(locked, PosixFilePermissions.fromString("------r--"));
        config = ManagedAgentPreflight.checks(
                new String[] {"--check", "--spring.datasource.url="}, environment(variables))
                .stream().filter(row -> row.name().equals("config")).toList();
        assertEquals(locked + " is not readable by " + System.getProperty("user.name")
                + ", which runs this check", config.get(0).detail());
        assertEquals("run --check as nobody or as root", config.get(0).fix());
    }

    // 【補足】configFailureCheck() が、サービスアカウントの視点（所有者・モードから算出）で読めるかどうかに応じて
    // 「アカウントが読めない」「実行者が調べられない」を出し分けることを、複数のパターンで確認する。
    @Test
    void namesTheAccountThatMustReadTheFileItCannot() throws IOException {
        assumeOthersCanSearchTheDirectory();
        // As root reads every file, the failure Spring would meet is given.
        // root はすべてのファイルを読めるため、Spring が遭遇するはずの失敗をテストで与える。
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        Path shared = write("shared.yml", "server.port: 9090\n");
        Path own = write("own.yml", "server.port: 9090\n");
        Files.setPosixFilePermissions(shared, PosixFilePermissions.fromString("rw-r--r--"));
        Files.setPosixFilePermissions(own, PosixFilePermissions.fromString("rw-------"));
        ServiceAccount stranger = new ServiceAccount("qwen-preflight-stranger",
                ServiceAccountTest.OTHER_UID, Set.of());
        // The service account cannot read it either.
        // サービスアカウントもそのファイルを読めない。
        ManagedAgentPreflight.Check check = ManagedAgentPreflight.configFailureCheck(
                new ServerEnvironment.Failure("x", "y", own), stranger, "operator");
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals(own + " is not readable by qwen-preflight-stranger", check.detail());
        assertEquals(ManagedAgentPreflight.unreadableFix("qwen-preflight-stranger",
                own.toString()), check.fix());
        // It can, so this process cannot check what the server reads.
        // サービスアカウントは読めるため、このプロセスからはサーバーが何を読むか調べられない。
        check = ManagedAgentPreflight.configFailureCheck(
                new ServerEnvironment.Failure("x", "y", shared), stranger, "operator");
        assertEquals(ManagedAgentPreflight.Status.FAIL, check.status());
        assertEquals(shared + " is not readable by operator, which runs this check",
                check.detail());
        assertEquals("run --check as qwen-preflight-stranger or as root", check.fix());
        // A path this process cannot look along leaves the account's view
        // unknown: behind a directory the account alone may search.
        // このプロセスが途中の要素を調べられないパスでは、対象アカウントからどう見えるか不明である。
        // そのアカウントだけが探索できるディレクトリの下に置く。
        Path unseen = write("unseen/application.yml", "server.port: 9090\n");
        Files.setPosixFilePermissions(unseen, PosixFilePermissions.fromString("rw-r--r--"));
        Files.setPosixFilePermissions(unseen.getParent(),
                PosixFilePermissions.fromString("-----x--x"));
        try {
            check = ManagedAgentPreflight.configFailureCheck(
                    new ServerEnvironment.Failure("x", "y", unseen), stranger, "operator");
            assertEquals(unseen + " is not readable by operator, which runs this check",
                    check.detail());
            assertEquals("run --check as qwen-preflight-stranger or as root", check.fix());
        } finally {
            Files.setPosixFilePermissions(unseen.getParent(),
                    PosixFilePermissions.fromString("rwx------"));
        }
        // A path that is gone the account cannot read either.
        // 消失したパスは対象アカウントからも読み取れない。
        Path gone = directory.resolve("gone/application.yml");
        check = ManagedAgentPreflight.configFailureCheck(
                new ServerEnvironment.Failure("x", "y", gone), stranger, "operator");
        assertEquals(gone + " is not readable by qwen-preflight-stranger", check.detail());
        // Without a service account, the row names this process, as Spring's failure does.
        // サービスアカウントの指定がなければ、Spring の失敗メッセージと同じくこのプロセスを報告行に
        // 示す。
        check = ManagedAgentPreflight.configFailureCheck(
                new ServerEnvironment.Failure("x", "y", own), null, "operator");
        assertEquals("x", check.detail());
        assertEquals("y", check.fix());
        // A failure that is not about reading a file is not about an account.
        // ファイルの読み取りに関係しない失敗をアカウントの問題として扱わない。
        check = ManagedAgentPreflight.configFailureCheck(
                new ServerEnvironment.Failure("x", "y"), stranger, "operator");
        assertEquals("x", check.detail());
    }

    // 【補足】入れないディレクトリの奥のファイルを Spring は「存在しない」と扱うが、事前チェックは「存在しない」と
    // 断定せず「読めない」と報告することを確認する（本当に無い場合は "does not exist"）。
    @Test
    void saysAFileBehindADirectoryItCannotEnterIsNotMissing() throws IOException {
        // Spring reads a file it cannot see as missing; this process can
        // only tell that it cannot tell.
        // Spring から見えないファイルは存在しないものとして扱われる。このプロセスから言えるのは、
        // 実態を判定できないということだけである。
        Path hidden = directory.resolve("etc/application.yml");
        ConfigurableEnvironment environment = named("file:" + hidden);
        RuntimeException error = thrown(environment);
        ServerEnvironment.Failure failure = ServerEnvironment.failure(error, environment,
                file -> true, file -> !file.equals(hidden), directory);
        assertEquals(hidden + " is not readable by " + System.getProperty("user.name"),
                failure.detail());
        assertEquals(hidden, failure.unreadable());
        assertEquals(hidden + " does not exist", ServerEnvironment.failure(error,
                environment, file -> true, file -> true, directory).detail());
    }

    // 【補足】運用者のログインでは中を覗けない設定ディレクトリ（root:qwen 0750 など）について、
    // 「ファイルが無い」ではなく「覗けないディレクトリがある」と報告することを確認する。
    @Test
    void namesADirectoryItCannotLookInRatherThanNoFile() throws IOException {
        assumeOthersCanSearchTheDirectory();
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        // The bootstrap's config/, root:qwen 0750, as the operator's own
        // login meets it: Spring skips the optional file it cannot see.
        // 起動用の config/ は所有者 root、グループ qwen、モード0750である。運用者自身のログインで実行
        // すると、Spring は見えない任意ファイルをスキップする。
        Path secret = write("etc/application.yml", "spring.datasource.password: s3cret\n");
        Path etc = secret.getParent();
        Path secrets = Files.createDirectories(etc.resolve("secrets"));
        Path config = Files.createDirectories(directory.resolve("config/edge"));
        // The directories the rows name, after any link, as /private/var for macOS's /var.
        // 報告行が示すのはリンクを解決した先のディレクトリである。たとえば macOS の /var なら
        // /private/var になる。
        Path realEtc = etc.toRealPath();
        Path realConfig = config.getParent().toRealPath();
        Files.setPosixFilePermissions(secret, PosixFilePermissions.fromString("rw-r--r--"));
        Files.setPosixFilePermissions(etc, PosixFilePermissions.fromString("---rwx---"));
        try {
            assumeFalse(Files.isReadable(secret), "root enters any directory");
            String group = Files.readAttributes(etc, PosixFileAttributes.class)
                    .group().getName();
            String runner = System.getProperty("user.name");
            ServiceAccount member = new ServiceAccount("qwen-preflight-member",
                    ServiceAccountTest.OTHER_UID, Set.of(group));
            ManagedAgentPreflight.Prepared prepared = prepare(
                    named("optional:file:" + secret), new ArrayList<>());
            assertNull(prepared.failure());
            assertEquals(List.of(), prepared.files());
            assertEquals(List.of(new ServerEnvironment.Hidden(realEtc, false)), prepared.hidden());
            List<ManagedAgentPreflight.Check> rows =
                    ManagedAgentPreflight.configChecks(prepared, member, runner);
            assertEquals(1, rows.size(), rows.toString());
            assertEquals(ManagedAgentPreflight.Status.FAIL, rows.get(0).status());
            assertEquals(realEtc + " cannot be entered by " + runner + ", which runs this check,"
                    + " and the server may read a configuration file in it", rows.get(0).detail());
            assertEquals("run --check as qwen-preflight-member or as root", rows.get(0).fix());
            // The directory it cannot enter, however deep the file under it.
            // ファイルがどれだけ深い場所にあっても、入れないディレクトリを示す。
            assertEquals(List.of(new ServerEnvironment.Hidden(realEtc, false)), prepare(
                    named("optional:file:" + etc.resolve("deeper/application.yml")),
                    new ArrayList<>()).hidden());
            // The directory a symbolic link on the way leads to, as the kernel
            // looks the name up: the link to it, or the file linked into it.
            // カーネルの名前解決に従い、途中のシンボリックリンクが指すディレクトリを示す。
            // ディレクトリ自体へのリンクの場合と、その中のファイルへのリンクの場合がある。
            Path link = Files.createSymbolicLink(directory.resolve("link"), etc);
            Path linked = Files.createSymbolicLink(
                    Files.createDirectories(directory.resolve("open")).resolve("application.yml"),
                    secret);
            for (Path through : List.of(link.resolve("application.yml"), linked)) {
                assertEquals(List.of(new ServerEnvironment.Hidden(realEtc, false)),
                        prepare(named("optional:file:" + through), new ArrayList<>()).hidden(),
                        through.toString());
            }
            // A config tree Spring cannot see is skipped as silently.
            // Spring から見えない設定ツリーも同様に通知なくスキップされる。
            ManagedAgentPreflight.Prepared tree = prepare(environment(Map.of()),
                    new ArrayList<>(), "--spring.config.import=optional:configtree:" + secrets + "/");
            assertNull(tree.failure());
            assertEquals(List.of(new ServerEnvironment.Hidden(realEtc, false)), tree.hidden());
            // Entering it is all the account needs to look a name up there.
            // その場所で名前を検索するには、アカウントがディレクトリに入れるだけでよい。
            Files.setPosixFilePermissions(etc, PosixFilePermissions.fromString("-----x---"));
            assertEquals(ManagedAgentPreflight.Status.FAIL, ManagedAgentPreflight.hiddenCheck(
                    prepared.hidden().get(0), member, runner).status());
            Files.setPosixFilePermissions(etc, PosixFilePermissions.fromString("---rwx---"));
            // An account that cannot enter it either reads no file there; nor
            // does this process, which stands in for a service account unset
            // or its own.
            // 対象アカウントも入れなければ、そこから読むファイルはない。サービスアカウントが未指定か自身と
            // 同じ場合に代わりとなるこのプロセスも同様である。
            for (ServiceAccount account : Arrays.asList(
                    new ServiceAccount("qwen-preflight-stranger", ServiceAccountTest.OTHER_UID,
                            Set.of()), null)) {
                rows = ManagedAgentPreflight.configChecks(prepared, account, runner);
                assertEquals(1, rows.size(), rows.toString());
                assertEquals("no configuration file; packaged defaults and the"
                        + " environment only", rows.get(0).detail());
            }
            // Root enters it whatever its modes.
            // root はディレクトリのモードにかかわらず中へ入れる。
            rows = ManagedAgentPreflight.configChecks(prepared,
                    new ServiceAccount("root", 0, Set.of("root")), runner);
            assertEquals(1, rows.size(), rows.toString());
            assertEquals(ManagedAgentPreflight.Status.FAIL, rows.get(0).status());
            assertEquals("run --check as root", rows.get(0).fix());
            // A wildcard's directory it may list but not enter hides the
            // directories in it, which Spring then finds none of.
            // ワイルドカードの対象ディレクトリを一覧できても中へ入れないなら、配下のディレクトリは見えず、
            // Spring も何も見つけない。
            Path wild = Files.createDirectories(directory.resolve("wild/edge")).getParent();
            Path realWild = wild.toRealPath();
            Files.setPosixFilePermissions(wild, PosixFilePermissions.fromString("r--r-xr--"));
            try {
                ManagedAgentPreflight.Prepared listed = prepare(
                        named("optional:file:" + wild + "/*/"), new ArrayList<>());
                assertEquals(List.of(new ServerEnvironment.Hidden(realWild, false)),
                        listed.hidden());
                assertEquals(ManagedAgentPreflight.Status.FAIL, ManagedAgentPreflight.hiddenCheck(
                        listed.hidden().get(0), member, runner).status());
            } finally {
                Files.setPosixFilePermissions(wild, PosixFilePermissions.fromString("rwxr-xr-x"));
            }
            // As does one it may not list for a file's wildcard.
            // ファイルを指定するワイルドカードで、ディレクトリを一覧できない場合も同様である。
            assertEquals(List.of(new ServerEnvironment.Hidden(realEtc, true)), prepare(
                    named("optional:file:" + etc + "/*/application.yml"),
                    new ArrayList<>()).hidden());
            // However Spring is told of a file there: a scheme in another
            // case, a resource: prefix or an extension hint.
            // スキームの大文字小文字を変えた指定、resource: 接頭辞、拡張子のヒントなど、その場所のファイル
            // を Spring に知らせる形式が何であっても同じである。
            for (String location : List.of("optional:File:" + etc + "/",
                    "optional:resource:file:" + secret,
                    "optional:file:" + etc.resolve("app.conf") + "[.properties]")) {
                assertEquals(List.of(new ServerEnvironment.Hidden(realEtc, false)),
                        prepare(named(location), new ArrayList<>()).hidden(), location);
            }
            // A file it does see is still judged beside the directory it cannot.
            // 見えるファイルは、見えないディレクトリと並んで、引き続き個別に判定する。
            Path seen = write("seen.yml", "server.port: 9090\n");
            prepared = prepare(named("file:" + seen + ",optional:file:" + secret),
                    new ArrayList<>());
            rows = ManagedAgentPreflight.configChecks(prepared, member, runner);
            assertEquals(List.of(ManagedAgentPreflight.Status.PASS,
                    ManagedAgentPreflight.Status.FAIL),
                    rows.stream().map(ManagedAgentPreflight.Check::status).toList(),
                    rows.toString());
            assertEquals(seen.toString(), rows.get(0).detail());
            // config/*/ lists config/, which this process may enter, not list.
            // config の直下の各サブディレクトリを検索するには config/ の一覧が必要だが、このプロセスには
            // 入れる権限しかなく、一覧できない。
            Files.setPosixFilePermissions(config.getParent(),
                    PosixFilePermissions.fromString("--xr-x---"));
            List<ServerEnvironment.Hidden> hidden =
                    ServerEnvironment.hidden(environment(Map.of()), directory);
            assertEquals(List.of(new ServerEnvironment.Hidden(realConfig, true)), hidden);
            assertEquals(realConfig + " cannot be listed by " + runner
                    + ", which runs this check, and the server may read a configuration"
                    + " file in it", ManagedAgentPreflight.hiddenCheck(hidden.get(0), member,
                            runner).detail());
            // An account that may enter it but not list it finds none there.
            // 中に入れても一覧できないアカウントには、そこにあるものを検索できない。
            Files.setPosixFilePermissions(config.getParent(),
                    PosixFilePermissions.fromString("--x--x---"));
            assertNull(ManagedAgentPreflight.hiddenCheck(hidden.get(0), member, runner));
        } finally {
            Files.setPosixFilePermissions(etc, PosixFilePermissions.fromString("rwx------"));
            Files.setPosixFilePermissions(config.getParent(),
                    PosixFilePermissions.fromString("rwx------"));
        }
    }

    /** Spring's error for a file this process cannot read. （このプロセスが読めないファイルに対する Spring のエラー。） */
    private static RuntimeException cannotRead(String file) {
        return new IllegalStateException(new java.io.FileNotFoundException(
                file + " (Permission denied)"));
    }

    // 【補足】Spring の失敗原因になり得る複数のファイルのうち、実際に読めなかったファイルを正しく選ぶことを確認する。
    // 読めて解析もできるファイルや、有効でないプロファイルのファイルは原因から除外する。
    @Test
    void namesTheFileTheProcessCannotReadAmongThoseItMayHaveFailedOn() throws IOException {
        // As root reads every file, the account's view is passed in.
        // root はどのファイルも読めるため、対象アカウントからの見え方を明示的に渡す。
        Path fine = write("fine.yml", "server.port: 9090\n");
        Path locked = write("dist/config/application.yml", "server.port: 9091\n");
        String user = System.getProperty("user.name");
        ServerEnvironment.Failure failure = ServerEnvironment.failure(cannotRead("x"),
                looked(named("file:" + fine + ",optional:file:" + locked.getParent() + "/")),
                file -> !file.toAbsolutePath().normalize().equals(locked),
                file -> false, directory);
        assertEquals(locked + " is not readable by " + user, failure.detail());
        assertEquals(locked, failure.unreadable());
        // A file it reads and that parses is no culprit.
        // 読み取りと解析の両方に成功するファイルは原因ではない。
        assertEquals("x (Permission denied)", ServerEnvironment.failure(cannotRead("x"),
                looked(named("file:" + fine)), file -> true, file -> false, directory).detail());
        // Nor is one it cannot read when Spring failed on no read.
        // Spring が読み取り以外で失敗した場合は、読めないファイルもその原因ではない。
        assertEquals("bad value", ServerEnvironment.failure(
                new IllegalStateException("bad value"),
                looked(named("file:" + fine + ",optional:file:" + locked.getParent() + "/")),
                file -> !file.toAbsolutePath().normalize().equals(locked),
                file -> false, directory).detail());
        // A variant of a profile Spring activated may be what it could not read.
        // Spring が有効にしたプロファイル用のファイルが、読み取れなかったファイルかもしれない。
        Path variant = write("dist/config/application-edge.yml", "server.port: 9092\n");
        Map<String, Object> edge = new HashMap<>();
        edge.put("SPRING_CONFIG_ADDITIONAL_LOCATION",
                "file:" + fine + ",optional:file:" + locked.getParent() + "/");
        edge.put("SPRING_PROFILES_ACTIVE", "edge");
        assertEquals(variant + " is not readable by " + user, ServerEnvironment.failure(
                cannotRead("x"), looked(environment(edge)),
                file -> !file.toAbsolutePath().normalize().equals(variant),
                file -> false, directory).detail());
        // Not that of a profile it did not.
        // 有効にしなかったプロファイル用のファイルは該当しない。
        assertEquals("x (Permission denied)", ServerEnvironment.failure(cannotRead("x"),
                looked(named("file:" + fine + ",optional:file:" + locked.getParent() + "/")),
                file -> !file.toAbsolutePath().normalize().equals(variant),
                file -> false, directory).detail());
    }

    // 【補足】Spring Boot の既定の検索場所（作業ディレクトリの ./ と ./config/、./config/*/）にあるファイルも
    // 明示なしで見つけることを確認する。spring.config.location で置き換えた場合や、spring.config.name の扱いも検証する。
    @Test
    void looksAtTheDefaultLocationsInTheWorkingDirectory() throws IOException {
        // Nothing names the distribution's config/application.yml, which the
        // server finds in its working directory, as Spring finds it.
        // 配布物の config/application.yml を明示するものはないが、Spring の探索方法によりサーバーは作業
        // ディレクトリからこれを見つける。
        Path config = write("config/application.yml", "server:\n  port: [\n");
        RuntimeException error = thrown(named("file:" + config));
        ServerEnvironment.Failure failure = ServerEnvironment.failure(error,
                looked(environment(Map.of())), file -> true, file -> false, directory);
        assertEquals(config + ", line 3, column 1: expected the node content,"
                + " but found '<stream end>'", failure.detail());
        // Unless spring.config.location replaces them.
        // ただし spring.config.location が既定の場所を置き換えた場合を除く。
        ServerEnvironment.Failure replaced = ServerEnvironment.failure(error,
                looked(environment(Map.of("SPRING_CONFIG_LOCATION", "optional:classpath:/"))),
                file -> true, file -> false, directory);
        assertEquals("a configuration file, line 3, column 1: expected the node content,"
                + " but found '<stream end>'", replaced.detail());
        // config/*/ is a default location too.
        // config 直下の各サブディレクトリも Spring の既定の検索場所である。
        Files.writeString(config, "server.port: 9090\n");
        Path nested = write("config/edge/application.yml", "server.port: 9091\n");
        assertEquals(nested + " is not readable by " + System.getProperty("user.name"),
                ServerEnvironment.failure(cannotRead("x"),
                        environment(Map.of()),
                        file -> !file.toAbsolutePath().normalize().equals(nested),
                        file -> false, directory).detail());
        // A location named relative to the working directory is read there.
        // 作業ディレクトリからの相対位置で指定された場所は、そのディレクトリを基準に読み取る。
        Path relative = write("etc/relative.yml", "server.port: 9094\n");
        assertEquals(relative + " is not readable by " + System.getProperty("user.name"),
                ServerEnvironment.failure(cannotRead("x"),
                        looked(named("file:etc/relative.yml")),
                        file -> !file.toAbsolutePath().normalize().equals(relative),
                        file -> false, directory).detail());
        // A file both a location and config/*/ name is named once, though
        // one names it from a relative working directory, as the server's is.
        // 指定場所と config 直下の各サブディレクトリを示すワイルドカード の両方が同じファイルを指して
        // も、報告は1回だけである。サーバーの場合と同様に片方が相対指定された作業ディレクトリからの参照
        // でも同じである。
        Files.writeString(nested, "server: [\n");
        RuntimeException twice = thrown(named("optional:file:" + nested.getParent() + "/"));
        assertEquals(nested + ", line 2, column 1: expected the node content, but found"
                + " '<stream end>'", ServerEnvironment.failure(twice,
                        looked(named("optional:file:" + nested.getParent() + "/")),
                        file -> true, file -> false,
                        Path.of("").toAbsolutePath().relativize(directory)).detail());
        Files.writeString(nested, "server.port: 9091\n");
        // So is spring.config.name's.
        // spring.config.name が指定するものも同様である。
        Path renamed = write("config/server.yml", "server.port: 9093\n");
        assertEquals(renamed + " is not readable by " + System.getProperty("user.name"),
                ServerEnvironment.failure(cannotRead("x"),
                        looked(environment(Map.of("SPRING_CONFIG_NAME", "server"))),
                        file -> !file.toAbsolutePath().normalize().equals(renamed),
                        file -> false, directory).detail());
    }

    // 【補足】全行コメントアウトされた配布例のように、設定を 1 つも持たないファイルでもサーバーが読む以上は一覧に載せ、
    // パーミッション検査の対象にすることを確認する（コメントにも秘密が書かれている可能性があるため）。
    @Test
    void listsTheFilesTheServerReadsThatHoldNoSetting() throws IOException {
        // The shipped example copied to a default location, every line a
        // comment: Spring reads it and adds no property source.
        // 配布物のサンプルを既定の場所にコピーする。全行がコメントなので Spring はファイルを読むが、
        // プロパティソースを追加しない。
        Path named = write("etc/application.yml", "server.port: 9090\n");
        Path example = write("config/application.yml",
                "# spring.datasource.password: change-me\n");
        Path empty = write("conf.d/application.yml", "");
        ManagedAgentPreflight.Prepared prepared = prepare(named("file:" + named
                + ",optional:file:" + empty.getParent() + "/"), new ArrayList<>());
        assertEquals(List.of(named, empty), prepared.files());
        List<Path> files = ServerEnvironment.files(prepared.environment(), directory);
        assertEquals(List.of(named, empty, example), files);
        // Its row checks its permissions as any other.
        // このファイルもほかと同様に報告行でパーミッションを検査する。
        Files.setPosixFilePermissions(example, PosixFilePermissions.fromString("rw-r--r--"));
        List<ManagedAgentPreflight.Check> rows =
                ManagedAgentPreflight.configFileChecks(files, null);
        assertEquals(ManagedAgentPreflight.Status.WARN, rows.get(2).status(), rows.toString());
        assertEquals("chmod 600 " + example, rows.get(2).fix());
        // A variant of the active profile, or of the default one when none is.
        // 有効なプロファイルの別ファイルを対象にする。有効なプロファイルがなければ既定プロファイルのもの
        // を使う。
        Path fallback = write("config/application-default.yml", "");
        assertEquals(List.of(named, empty, example, fallback),
                ServerEnvironment.files(prepared.environment(), directory));
        write("etc/application-edge.yml", "");
        prepared = prepare(named("file:" + named), new ArrayList<>(),
                "--spring.profiles.active=edge");
        assertEquals(List.of(named, directory.resolve("config/application.yml"),
                directory.resolve("etc/application-edge.yml")),
                ServerEnvironment.files(prepared.environment(), directory));
        // spring.config.location replaces the defaults.
        // spring.config.location は既定の場所を置き換える。
        prepared = prepare(environment(Map.of("SPRING_CONFIG_LOCATION", "file:" + named)),
                new ArrayList<>());
        assertEquals(List.of(named), ServerEnvironment.files(prepared.environment(), directory));
    }

    // The files, each once, in no order: those of locations that hold no
    // setting have no precedence to keep.
    // ファイルを順不同でそれぞれ1回列挙する。設定を含まない指定場所のファイル間には維持すべき優先順位
    // がない。
    // 【補足】順序を無視し、重複が無いことも含めてファイル一覧が期待集合と一致するかを確認するヘルパー。
    private static void assertSameFiles(Set<Path> expected, List<Path> files) {
        assertEquals(expected, Set.copyOf(files), files.toString());
        assertEquals(expected.size(), files.size(), files.toString());
    }

    // 【補足】場所の書き方（ワイルドカード */、拡張子ヒント [.yml]、大文字拡張子、空の location/name、
    // ".." で始まるディレクトリ＝Kubernetes ConfigMap の ..data など）ごとに、Spring が実際に探すファイルだけを列挙することを確認する。
    @Test
    void findsTheFilesSpringLooksForHoweverALocationIsSpelled() throws IOException {
        // Each holds no setting, so only where Spring looked finds it: a
        // scheme in another case, a resource: prefix, and a name with a
        // colon, which Spring reads as a file in the working directory.
        // いずれも設定を含まないため、Spring が検索した場所からだけ見つけられる。スキームの大小文字が
        // 異なるもの、resource: 接頭辞を持つもの、名前にコロンを含み Spring が作業ディレクトリのファイル
        // として読むものを確認する。
        Path upper = write("upper/application.yml", "# spring.datasource.password: x\n");
        Path resource = write("resource/application.yml", "# server.port: 9090\n");
        Path colon = write("foo:bar.yml", "# server.port: 9090\n");
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:File:"
                + upper.getParent() + "/,optional:resource:file:" + resource.getParent()
                + "/,optional:foo:bar.yml"), new ArrayList<>());
        assertNull(prepared.failure());
        assertSameFiles(Set.of(colon, resource, upper),
                ServerEnvironment.files(prepared.environment(), directory));
        // A wildcard, which Spring lists rather than looks a file up in,
        // named so or imported beside the file that imports it.
        // ワイルドカードでは Spring はファイル名を直接検索せず、ディレクトリを一覧する。
        // 場所として明示する場合と、インポート元のファイルの隣にあるものをインポートする場合を扱う。
        Path listed = write("listed/edge/application.yml", "# server.port: 9090\n");
        Path importer = write("importer/application.yml",
                "spring.config.import: optional:conf.d/*/\n");
        Path imported = write("importer/conf.d/edge/application.yml", "# server.port: 9091\n");
        prepared = prepare(named("optional:File:" + directory.resolve("listed") + "/*/,optional:file:"
                + importer.getParent() + "/"), new ArrayList<>());
        assertNull(prepared.failure());
        assertSameFiles(Set.of(importer, listed, imported),
                ServerEnvironment.files(prepared.environment(), directory));
        // A file's wildcard: Spring looks for the one name in each directory,
        // and for the variant of each profile, named as for a hinted file.
        // ファイルのワイルドカードでは、各ディレクトリで指定した1つの名前と、各プロファイルの別ファイル
        // を探す。名前の付け方は拡張子ヒントを指定したファイルと同様である。
        Path wild = write("fw/b/application.yml", "# server.port: 9090\n");
        Path hinted = write("fn/a/notes.conf", "qwen.preflight.probe=hinted\n");
        Path variant = write("fn/a/notes.conf-edge", "# server.port: 9091\n");
        prepared = prepare(named("optional:file:" + directory.resolve("fw") + "/*/application.yml"
                + ",optional:file:" + directory.resolve("fn") + "/*/notes.conf[.properties]"),
                new ArrayList<>(), "--spring.profiles.active=edge");
        assertNull(prepared.failure());
        assertEquals("hinted", prepared.environment().getProperty("qwen.preflight.probe"));
        assertSameFiles(Set.of(wild, hinted, variant),
                ServerEnvironment.files(prepared.environment(), directory));
        // Spring matches the extension in any case and looks for the
        // loader's own, and reads nothing for an extension no loader takes.
        // Spring は拡張子の大小文字を区別せずに対応を判定し、ローダー自身の拡張子で検索する。
        // 対応するローダーがない拡張子では何も読まない。
        Path lower = write("fu/a/application.yml", "# server.port: 9090\n");
        write("fj/a/notes.conf", "# server.port: 9090\n");
        prepared = prepare(named("optional:file:" + directory.resolve("fu") + "/*/application.YML"
                + ",optional:file:" + directory.resolve("fj") + "/*/notes.conf[.json]"),
                new ArrayList<>());
        assertNull(prepared.failure());
        assertSameFiles(Set.of(lower), ServerEnvironment.files(prepared.environment(), directory));
        // An empty spring.config.location or spring.config.name leaves
        // Spring no file to look for, not its defaults.
        // spring.config.location または spring.config.name が空なら、既定値を使うのでなく、Spring
        // が検索するファイル自体がなくなる。
        Path config = write("config/application.yml", "# server.port: 9090\n");
        write("config/edge/application.yml", "# server.port: 9091\n");
        // Spring lists no directory named from "..", as a ConfigMap's ..data.
        // ConfigMap の ..data など、名前が「..」で始まるディレクトリを Spring は列挙しない。
        write("config/..data/application.yml", "# server.port: 9092\n");
        assertEquals(List.of(config, directory.resolve("config/edge/application.yml")),
                ServerEnvironment.files(prepare(environment(Map.of()), new ArrayList<>())
                        .environment(), directory));
        for (String property : List.of("SPRING_CONFIG_LOCATION", "SPRING_CONFIG_NAME")) {
            assertEquals(List.of(), ServerEnvironment.files(prepare(
                    environment(Map.of(property, "")), new ArrayList<>()).environment(),
                    directory), property);
        }
    }

    // 【補足】ワイルドカードの後がファイル名でなく拡張子だけの指定（*/properties など）での Spring の独特な挙動を
    // そのまま再現することを確認する。*/properties は Spring 自身が「'*/' で終わる必要がある」と拒否し、
    // */xproperties は拡張子直前の 1 文字を切り落として各ディレクトリの ".properties" を探す。
    @Test
    void leavesAWildcardFileNamedOnlyByAnExtensionToSpring() throws IOException {
        // */properties leaves Spring a location whose last directory is no
        // wildcard, which it refuses, optional or not; the row says so.
        // ワイルドカードのディレクトリの後に properties と書くと、Spring が見る場所の最後のディレクトリ
        // がワイルドカードにならず、任意指定の有無によらず拒否する。報告行にもその理由を示す。
        Files.createDirectories(directory.resolve("conf/a"));
        for (String name : List.of("properties", "YML")) {
            List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
            ManagedAgentPreflight.Prepared prepared = prepare(environment(Map.of()), checks,
                    "--spring.config.location=optional:file:" + directory.resolve("conf")
                            + "/*/" + name);
            assertEquals(List.of(), prepared.files());
            assertNotNull(prepared.failure(), name);
            assertTrue(prepared.failure().detail().endsWith("must end with '*/'"),
                    prepared.failure().toString());
        }
        // Spring cuts the character before the extension, whatever it is, so
        // */xproperties looks for .properties in each directory.
        // Spring はどの文字でも拡張子の直前の1文字を取り除くため、ワイルドカードのディレクトリの後に
        // xproperties と書くと、各ディレクトリで .properties を探す。
        Path dotted = write("conf/a/.properties", "qwen.preflight.probe=dotted\n");
        ManagedAgentPreflight.Prepared cut = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.location=optional:file:" + directory.resolve("conf")
                        + "/*/xproperties");
        assertNull(cut.failure());
        assertEquals("dotted", cut.environment().getProperty("qwen.preflight.probe"));
        assertEquals(List.of(dotted), cut.files());
        Files.delete(dotted);
        // */[.yml] names no file, though a profile's variant, -edge, is one.
        // ワイルドカードのディレクトリの後に [.yml] だけを書いてもファイルを指定しないが、プロファイル別
        // の -edge はファイル名になる。
        Path variant = write("conf/a/-edge", "qwen.preflight.probe: dash\n");
        ManagedAgentPreflight.Prepared prepared = prepare(environment(Map.of()),
                new ArrayList<>(), "--spring.config.location=optional:file:"
                        + directory.resolve("conf") + "/*/[.yml]", "--spring.profiles.active=edge");
        assertNull(prepared.failure());
        assertEquals("dash", prepared.environment().getProperty("qwen.preflight.probe"));
        assertEquals(List.of(variant), prepared.files());
        assertEquals(Map.of(variant, Set.of(ServerEnvironment.Format.YAML)),
                prepared.configurations());
    }

    // 【補足】秘密を含むかの判定は、Spring がそのファイルを読むのと同じ形式（YAML か .properties か、拡張子ヒントを考慮）で
    // 解析して行うことを確認する。形式を取り違えると、秘密を見逃したり誤検出したりするため。
    @Test
    void readsAFileForASecretAsTheLoaderSpringReadsItWith() throws IOException {
        // The loader is the one a location names, which a hint may name
        // against the file's own extension; the .properties one reads a name
        // that ends in .xml as XML, whatever the hint.
        // ローダーは場所で指定したものを使う。ヒントによってファイル自身と異なる拡張子のローダーも指定
        // できる。ただし .properties のローダーは、ヒントにかかわらず名前が .xml で終わるファイルを XML
        // として読む。
        Path yml = write("etc/a.yml", "qwen.preflight.a=properties\n");
        Path conf = write("etc/b.conf", "qwen.preflight.b: yaml\n");
        Path xml = write("etc/c.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<!DOCTYPE properties SYSTEM \"http://java.sun.com/dtd/properties.dtd\">\n"
                + "<properties><entry key=\"qwen.preflight.c\">xml</entry></properties>\n");
        Path hintedXml = write("etc/d.conf", "qwen.preflight.d=properties\n");
        Path wild = write("wild/a/e.yml", "qwen.preflight.e=properties\n");
        ManagedAgentPreflight.Prepared prepared = prepare(named("file:" + yml + "[.properties],"
                + "file:" + conf + "[.yaml],file:" + xml + "[.properties],file:" + hintedXml
                + "[.xml],file:" + directory.resolve("wild") + "/*/e.yml[.properties]"),
                new ArrayList<>());
        assertNull(prepared.failure());
        for (String each : List.of("a=properties", "b=yaml", "c=xml", "d=properties",
                "e=properties")) {
            String[] expected = each.split("=");
            assertEquals(expected[1], prepared.environment().getProperty(
                    "qwen.preflight." + expected[0]), each);
        }
        assertEquals(Map.of(yml, Set.of(ServerEnvironment.Format.PROPERTIES),
                conf, Set.of(ServerEnvironment.Format.YAML),
                xml, Set.of(ServerEnvironment.Format.XML),
                hintedXml, Set.of(ServerEnvironment.Format.PROPERTIES),
                wild, Set.of(ServerEnvironment.Format.PROPERTIES)), prepared.configurations());
        // So a password YAML would not see is one; and in its own file
        // beside a wildcard.
        // そのため YAML なら認識しないパスワードも検出対象になる。ワイルドカードの隣にその値専用の
        // ファイルが置かれている場合も確認する。
        Path password = write("etc/app.yml", "spring.datasource.password=s3cret\n");
        Path listed = write("wild/b/app.yml", "spring.datasource.password=s3cret\n");
        for (Path file : List.of(password, listed)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        prepared = prepare(named("file:" + password + "[.properties],optional:file:"
                + directory.resolve("wild") + "/*/app.yml[.properties]"), new ArrayList<>());
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(2, rows.size(), rows.toString());
        for (ManagedAgentPreflight.Check row : rows) {
            assertEquals(ManagedAgentPreflight.Status.WARN, row.status(), rows.toString());
            assertTrue(row.fix().equals("chmod 600 " + password)
                    || row.fix().equals("chmod 600 " + listed), rows.toString());
        }
        // Spring reads a relative import in a file a wildcard found beside
        // the wildcard, so in every directory of it, as the hint says.
        // ワイルドカードで見つけたファイル内の相対インポートは、Spring がそのワイルドカードの隣から
        // 読む。つまり、ヒントの指定どおり各対象ディレクトリで検索する。
        Path importer = write("found/sub/application.yml",
                "spring.config.import: extra.yml[.properties]\n");
        Path extra = write("found/sub/extra.yml", "spring.datasource.password=s3cret\n");
        Path sibling = write("found/z/extra.yml", "# spring.datasource.password=hunter2\n");
        for (Path file : List.of(extra, sibling)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        prepared = prepare(named("optional:file:" + directory.resolve("found") + "/*/"),
                new ArrayList<>());
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals(Map.of(importer, Set.of(ServerEnvironment.Format.YAML),
                extra, Set.of(ServerEnvironment.Format.PROPERTIES),
                sibling, Set.of(ServerEnvironment.Format.PROPERTIES)), prepared.configurations());
        for (ManagedAgentPreflight.Check row : rows(prepared)) {
            assertEquals(row.detail().startsWith(importer.toString())
                    ? ManagedAgentPreflight.Status.PASS : ManagedAgentPreflight.Status.WARN,
                    row.status(), row.toString());
        }
        // The same where another location looks the importing file up, which
        // Spring read through the wildcard first, as it reads the last first.
        // 別の指定場所でもインポート元のファイルが見つかる場合も同じ。Spring は最後の場所から読むため、
        // このファイルを最初に読んだのはワイルドカード経由である。
        Path overlap = write("both/a/application.yml",
                "spring.config.import: extra.yml[.properties]\n");
        Path near = write("both/a/extra.yml", "spring.datasource.password=s3cret\n");
        Path far = write("both/b/extra.yml", "qwen.preflight.probe=far\n");
        Files.setPosixFilePermissions(near, PosixFilePermissions.fromString("rw-r--r--"));
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.location=file:" + overlap + ",optional:file:"
                        + directory.resolve("both") + "/*/");
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals("far", prepared.environment().getProperty("qwen.preflight.probe"));
        assertEquals(Map.of(overlap, Set.of(ServerEnvironment.Format.YAML),
                near, Set.of(ServerEnvironment.Format.PROPERTIES),
                far, Set.of(ServerEnvironment.Format.PROPERTIES)), prepared.configurations());
        assertEquals("chmod 600 " + near, rows(prepared).stream()
                .filter(row -> row.detail().startsWith(near.toString())).findFirst()
                .orElseThrow().fix());
        // A hint that names a loader the file is not written for leaves what
        // Spring does not bind in the file; it is judged as its name says too.
        // 実際の形式と異なるローダーをヒントで指定すると、Spring が設定に結び付けない内容がファイルに
        // 残る。ファイル自身の名前が示す形式としても検査する。
        Path misnamed = write("n/app.properties", "spring.datasource.password=s3cret\n");
        Path flow = write("n/app.conf", "spring: {datasource: {password: s3cret}}\n");
        for (Path file : List.of(misnamed, flow)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.location=file:" + misnamed + "[.yml],file:" + flow
                        + "[.properties]");
        assertNull(prepared.environment().getProperty("spring.datasource.password"));
        assertEquals(Map.of(misnamed, Set.of(ServerEnvironment.Format.YAML),
                flow, Set.of(ServerEnvironment.Format.PROPERTIES)), prepared.configurations());
        for (ManagedAgentPreflight.Check row : rows(prepared)) {
            assertEquals(ManagedAgentPreflight.Status.WARN, row.status(), row.toString());
        }
        // Comments too, and a YAML key with white space in it, which is no
        // prose outside a comment.
        // コメントの内容も対象とする。空白を含む YAML キーも、コメント外に書かれた単なる説明文とは扱わ
        // ない。
        Path inline = write("n2/app.yml", "server:\n  port: 8080 # spring.datasource.password: x\n");
        Path bang = write("n2/app.properties", "! spring.datasource.password=s3cret\n");
        Path spaced = write("n2/b.yml", "db password: s3cret\n");
        for (Path file : List.of(inline, bang, spaced)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.location=file:" + inline + "[.properties],file:" + bang
                        + "[.yml],file:" + spaced + "[.properties]");
        assertNull(prepared.failure());
        List<ManagedAgentPreflight.Check> misread = rows(prepared);
        assertEquals(3, misread.size(), misread.toString());
        for (ManagedAgentPreflight.Check row : misread) {
            assertEquals(ManagedAgentPreflight.Status.WARN, row.status(), row.toString());
        }
        // A file Spring read through a lookup is judged in that format alone,
        // though a wildcard names it too: not as YAML, which this would
        // recurse in without end.
        // So is the variant of a profile the wildcard names.
        Path endless = write("m/a/app.yml", "a: &x [*x]\n");
        Path variant = write("m/a/app-edge.yml", "b: &y [*y]\n");
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.location=optional:file:" + directory.resolve("m")
                        + "/*/app.yml,file:" + endless + "[.properties],file:" + variant
                        + "[.properties]", "--spring.profiles.active=edge");
        assertEquals("&x [*x]", prepared.environment().getProperty("a"));
        assertEquals("&y [*y]", prepared.environment().getProperty("b"));
        assertEquals(Map.of(endless, Set.of(ServerEnvironment.Format.PROPERTIES),
                variant, Set.of(ServerEnvironment.Format.PROPERTIES)), prepared.configurations());
        for (ManagedAgentPreflight.Check row : rows(prepared)) {
            assertEquals(ManagedAgentPreflight.Status.PASS, row.status(), row.toString());
        }
        // Spring reads the last location first, here the wildcard, and does
        // not read again a file it then looks up by name: the format is still
        // the one it read it in.
        // Spring は最後の場所から読む。ここではワイルドカード経由で最初に読み、その後に同じファイルを
        // 名前で検索しても読み直さない。適用する形式は最初に読み込んだもののままである。
        Path twice = write("twice/a/app.yml", "spring.datasource.password=s3cret\n");
        Files.setPosixFilePermissions(twice, PosixFilePermissions.fromString("rw-r--r--"));
        prepared = prepare(named("file:" + twice + "[.properties],optional:file:"
                + directory.resolve("twice") + "/*/app.yml[.properties]"), new ArrayList<>());
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals(Map.of(twice, Set.of(ServerEnvironment.Format.PROPERTIES)),
                prepared.configurations());
        assertEquals(ManagedAgentPreflight.Status.WARN, rows(prepared).get(0).status());
    }

    // 【補足】コメントアウトされた行も「コメントを外したら設定になる」ものとして秘密の有無を判定することを確認する。
    // 運用者がパスワード行をコメントにしただけでファイルに秘密が残っているケースを WARN にするため。
    // マーカーの数・インデント・YAML のリスト項目・UTF-16 の XML などの書き方の違いを網羅している。
    @Test
    void readsACommentAsTheSettingItWouldBeUncommented() throws IOException {
        // .properties reads white space as a separator, so this is the
        // password key; a value a backslash continues holds the second line,
        // which is then no comment, unless the backslash is escaped.
        // .properties では空白も区切り文字なので、このキーはパスワードを表す。行末のバックスラッシュが
        // エスケープされていなければ次の行も値に含まれ、コメントにはならない。
        Path spaced = write("config/application.properties",
                "# spring.datasource.password hunter2\n");
        Path continued = write("conf/continued.properties",
                "motd=a\\\n# spring.datasource.password hunter2\n");
        Path escaped = write("conf/escaped.properties",
                "motd=a\\\\\n# spring.datasource.password hunter2\n");
        // However many markers start it, after any indent; and a value is
        // read with its escapes.
        // 字下げの後にいくつマーカーがあっても同じである。値についてはエスケープを解釈して読む。
        Path marked = write("conf/marked.properties", "#!spring.datasource.password hunter2\n");
        Path indented = write("conf/indented.properties",
                " \t\f# spring.datasource.password hunter2\n");
        Path unicode = write("conf/unicode.properties",
                "spring.datasource.url=jdbc:mysql://db/qwen?pass\\u0077ord=s3cret\n");
        // In YAML, a comment is one however many markers start it, and one
        // YAML cannot read is still read as a line of .properties would be,
        // as is a .properties line in YAML; prose that does not start with a
        // secret's name is none.
        // YAML のコメントはマーカーがいくつ続いてもコメントである。YAML として読めないものも
        // .properties の1行としての読み方を確認し、YAML 内の .properties 形式の行も同様に扱う。
        // 秘密値の設定名で始まらない散文は該当しない。
        Path doubled = write("conf/doubled.yml", "## spring.datasource.password: x\n");
        Path unreadable = write("conf/unreadable.yml", "# spring.datasource.password: a: b\n");
        Path pasted = write("conf/pasted.yml", "# spring.datasource.password=hunter2\n");
        Path prose = write("conf/prose.yml", "# Set the password in the environment.\n");
        // A list item YAML reads; a # with no white space before it is none.
        // YAML が読むリスト項目を確認する。前に空白がない # はコメントを開始しない。
        Path item = write("conf/item.yml", "# - password: x\n");
        Path fragment = write("conf/fragment.yml", "motd: x#spring.datasource.password: s3cret\n");
        // A value holds one in a comment too, wherever a line would split it.
        // コメント内にある値に秘密情報が含まれる場合も、行を分割する位置によらず検出する。
        Path url = write("conf/url.yml", "# contact jdbc:mysql://app:s3cret@db/qwen\n");
        Path bare = write("conf/bare.properties", "#//app:s3cret@db/qwen\n");
        Path xml = write("conf/prose.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<!DOCTYPE properties SYSTEM \"http://java.sun.com/dtd/properties.dtd\">\n"
                + "<properties><!-- old: <entry key=\"spring.datasource.password\">x</entry>"
                + " --></properties>\n");
        // XML in UTF-16, which its parser reads by the byte order mark.
        // UTF-16 の XML。パーサーはバイトオーダーマークでエンコーディングを判定する。
        Path wide = directory.resolve("conf/wide.xml");
        Files.write(wide, ("<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n"
                + "<!DOCTYPE properties SYSTEM \"http://java.sun.com/dtd/properties.dtd\">\n"
                + "<properties><!-- <entry key=\"spring.datasource.password\">x</entry> -->"
                + "</properties>\n").getBytes(StandardCharsets.UTF_16));
        Map<Path, ManagedAgentPreflight.Status> verdicts = new HashMap<>();
        for (Path file : List.of(spaced, continued, escaped, marked, indented, unicode, doubled,
                unreadable, pasted, prose, item, fragment, url, bare, xml, wide)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
            verdicts.put(file, ManagedAgentPreflight.configFileCheck(file, null).status());
        }
        assertEquals(Map.ofEntries(
                Map.entry(spaced, ManagedAgentPreflight.Status.WARN),
                Map.entry(continued, ManagedAgentPreflight.Status.PASS),
                Map.entry(escaped, ManagedAgentPreflight.Status.WARN),
                Map.entry(marked, ManagedAgentPreflight.Status.WARN),
                Map.entry(indented, ManagedAgentPreflight.Status.WARN),
                Map.entry(unicode, ManagedAgentPreflight.Status.WARN),
                Map.entry(doubled, ManagedAgentPreflight.Status.WARN),
                Map.entry(unreadable, ManagedAgentPreflight.Status.WARN),
                Map.entry(pasted, ManagedAgentPreflight.Status.WARN),
                Map.entry(prose, ManagedAgentPreflight.Status.PASS),
                Map.entry(item, ManagedAgentPreflight.Status.WARN),
                Map.entry(fragment, ManagedAgentPreflight.Status.PASS),
                Map.entry(url, ManagedAgentPreflight.Status.WARN),
                Map.entry(bare, ManagedAgentPreflight.Status.WARN),
                Map.entry(xml, ManagedAgentPreflight.Status.WARN),
                Map.entry(wide, ManagedAgentPreflight.Status.WARN)), verdicts);
        // Spring reads the first at its default location.
        // Spring は最初のファイルを既定の場所から読む。
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:"
                + spaced.getParent() + "/"), new ArrayList<>());
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(List.of(spaced), prepared.files());
        assertEquals("chmod 600 " + spaced, rows.get(0).fix(), rows.toString());
        // A file that is a config tree's value file too is judged by its
        // value as well: here a URL with a password, in a YAML comment.
        // 設定ツリーの値ファイルでもあるファイルは値自体でも判定する。ここでは YAML コメント内に
        // パスワード付き URL がある。
        Path both = write("both/application.yml", "# contact jdbc:mysql://app:s3cret@db/qwen\n");
        Files.setPosixFilePermissions(both, PosixFilePermissions.fromString("rw-r--r--"));
        prepared = prepare(named("optional:file:" + both), new ArrayList<>(),
                "--spring.config.import=optional:configtree:" + both.getParent() + "/");
        assertEquals("application.yml", prepared.values().get(both));
        assertEquals(Map.of(both, Set.of(ServerEnvironment.Format.YAML)),
                prepared.configurations());
        rows = rows(prepared);
        assertEquals(1, rows.size(), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.WARN, rows.get(0).status(), rows.toString());
        assertEquals("chmod 600 " + both, rows.get(0).fix());
    }

    // 【補足】コメント内の秘密判定を、エスケープ・行継続・コレクション・マージキー・大量のエイリアス・XML コメントなど、
    // あらゆる書き方で一貫して行えることを確認する。値の無いキーや単なる説明文は秘密とみなさない。
    @Test
    void judgesWhatACommentHoldsHoweverItIsWritten() throws IOException {
        Map<Path, ManagedAgentPreflight.Status> expected = new HashMap<>();
        // A backslash alone where a key would start joins the next line on,
        // so Spring reads that line afresh, here as a comment; and a comment
        // that ends in one may take the next line in, which is judged too.
        // キーの先頭位置にバックスラッシュだけがあると次の行をつなげ、Spring はその行を先頭から
        // 読み直す。ここではコメントになる。コメントの末尾のバックスラッシュが次の行を取り込むことも
        // あり、その行も検査する。
        expected.put(write("p/alone.properties", "\\\n# spring.datasource.password=hunter2\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/indented.properties", "   \\\n# spring.datasource.password=x\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/swallowed.properties", "#x\\\nspring.datasource.password=x\n"),
                ManagedAgentPreflight.Status.WARN);
        // Spring reads an escaped marker as a marker too.
        // Spring はエスケープされたマーカーもマーカーとして読む。
        expected.put(write("p/escaped.properties", "\\# spring.datasource.password=hunter2\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/bang.properties", "\\!spring.datasource.password hunter2\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/note.properties", "\\# note \\\nspring.datasource.password=x\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/unicode.properties", "\\u0023 spring.datasource.password=x\n"),
                ManagedAgentPreflight.Status.WARN);
        // A key Spring writes a collection into names what the collection
        // holds; a key with nothing to bind, as {}, names nothing, and
        // neither does one that is no string. A set's members and pairs'
        // keys, which Spring binds as values, are judged as keys too.
        // Spring がコレクションを割り当てるキーは、そのコレクションの内容を指す。空のマップ {}
        // など結び付ける対象がなければ何も指さず、文字列でないキーも同様である。Spring が値として扱う
        // 集合の要素とペアのキーも、キーとして検査する。
        expected.put(write("k/complex.yml", "? [password]\n: hunter2\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/nested.yml", "spring:\n  datasource:\n    ? [password]\n    : x\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/empty.yml", "qwen:\n  managed-agent:\n    runtime-broker:\n"
                + "      previous-credential-keys: {}\nserver:\n  port: 8080\n"),
                ManagedAgentPreflight.Status.PASS);
        expected.put(write("k/null.yml", "!!null password: x\n"), ManagedAgentPreflight.Status.PASS);
        expected.put(write("k/set.yml", "x: !!set {password}\n"), ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/blank.yml", "password:\n"), ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/mapkey.yml", "? {a: [password]}\n: x\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/emptyset.yml", "password: !!set {}\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/emptylist.yml", "password: []\n"), ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/listofempty.yml", "password: [{}]\n"),
                ManagedAgentPreflight.Status.PASS);
        // A merged set's members are keys, and so are the keys of a merge
        // through sets or pairs; pairs bind; a merge of nothing binds nothing.
        // マージした集合の要素もキーで、集合やペアを経由してマージしたキーも同様である。
        // ペアは値に結び付き、空のマージは何も結び付けない。
        expected.put(write("k/mergeset.yml", "<<: !!set {password}\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/mergealias.yml", "s: &s !!set {spring.datasource.password}\n"
                + "other:\n  <<: *s\n"), ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/pairs.yml", "password: !!pairs [a: {}]\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/pairkeys.yml", "x: !!pairs [password: hunter2]\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/mergethrough.yml", "spring:\n  datasource:\n"
                + "    url: jdbc:postgresql://db/app\n"
                + "    <<: !!set {<<: !!pairs [{password: hunter2}]}\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/mergesets.yml", "c: {<<: !!set {<<: !!set {password}}}\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/mergenothing.yml", "password: {<<: []}\n"),
                ManagedAgentPreflight.Status.PASS);
        expected.put(write("k/mergenested.yml", "s: &s {<<: !!set {password}}\nother:\n  <<: *s\n"),
                ManagedAgentPreflight.Status.WARN);
        // A map that is also a pair is a map where it is one.
        // ペアとしても使われるマップは、マップとして現れる箇所ではマップとして扱う。
        expected.put(write("k/pairalias.yml", "spring:\n  datasource: &m\n    password: hunter2\n"
                + "z: !!pairs [*m]\n"), ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/setmerge.yml", "x: !!set {<<: !!set {password}}\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("k/mergelist.yml", "a: &a {x: 1}\nb: &b !!set {password}\n"
                + "c:\n  <<: [*a, *b]\n"), ManagedAgentPreflight.Status.WARN);
        // A file Spring reads with many aliases, as it lifts SnakeYAML's limit.
        // Spring は SnakeYAML の上限を引き上げるため、多数のエイリアスを含むファイルも読み取る。
        expected.put(write("a/aliases.yml", "base: &b [x]\n" + IntStream.rangeClosed(1, 60)
                .mapToObj(each -> "k" + each + ": *b\n").collect(Collectors.joining())
                + "spring.datasource.password: s3cret\n"), ManagedAgentPreflight.Status.WARN);
        // A key with no value holds no secret.
        // 値のないキーに秘密情報は含まれない。
        expected.put(write("p/bare.properties", "# spring.datasource.password\n"),
                ManagedAgentPreflight.Status.PASS);
        // A value is read with its escapes whatever its key.
        // キーの種類によらず、値はエスケープを解釈して読み取る。
        expected.put(write("p/url.properties", "# url jdbc:mysql://db/q?pass\\u0077ord=x\n"),
                ManagedAgentPreflight.Status.WARN);
        // A key and value written as both formats write one, quoted or after
        // a list marker; and a mark or white space an editor put first.
        // キーと値がどちらの形式にも共通する書き方の場合を確認する。引用符の中、リストマーカーの後、
        // エディターが先頭に印や空白を付けた場合も扱う。
        expected.put(write("p/quoted.yml", "# \"spring.datasource.password\":s3cret\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/argument.yml", "# - --spring.datasource.password=s3cret\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/quoted.properties", "# \"spring.datasource.password\": s3cret\n"),
                ManagedAgentPreflight.Status.WARN);
        expected.put(write("p/tab.properties", "\u000b# spring.datasource.password=x\n"),
                ManagedAgentPreflight.Status.WARN);
        Path marked = directory.resolve("p/marked.properties");
        Files.write(marked, "\ufeff# spring.datasource.password=hunter2\n"
                .getBytes(StandardCharsets.UTF_8));
        expected.put(marked, ManagedAgentPreflight.Status.WARN);
        Path wide = directory.resolve("p/wide.properties");
        Files.write(wide, "# spring.datasource.password=hunter2\n"
                .getBytes(StandardCharsets.UTF_16));
        expected.put(wide, ManagedAgentPreflight.Status.WARN);
        // XML comments that are no document of their own, entry by entry.
        // 単独では文書にならない XML コメントをエントリごとに扱う。
        String head = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE properties SYSTEM"
                + " \"http://java.sun.com/dtd/properties.dtd\">\n<properties>\n";
        String entry = "<entry key=\"spring.datasource.password\">s3cret";
        for (String comment : List.of(
                "<entry key=\"spring.datasource.url\">jdbc:mysql://db/q?a=1&b=2</entry>\n"
                        + entry + "</entry>",
                entry, entry + "</entry> replace with <your-password>",
                "dev & test: " + entry + "</entry>")) {
            expected.put(write("x/" + expected.size() + ".xml", head + "<!-- " + comment
                    + " -->\n<entry key=\"server.port\">8080</entry>\n</properties>\n"),
                    ManagedAgentPreflight.Status.WARN);
        }
        // And as a document of its own, which reads a character reference.
        // 単独の文書になる場合も確認する。この場合は文字参照が解釈される。
        expected.put(write("x/reference.xml", head + "<!-- <entry key=\"spring.datasource.pass"
                + "&#119;ord\">x</entry> -->\n</properties>\n"), ManagedAgentPreflight.Status.WARN);
        // Prose is no setting, though it names one before a colon.
        // コロンの前に設定名が現れていても、説明文は設定ではない。
        expected.put(write("q/database.yml",
                "# Database password: set SPRING_DATASOURCE_PASSWORD in the unit environment\n"),
                ManagedAgentPreflight.Status.PASS);
        expected.put(write("q/admin.yml", "server:\n  port: 8080 # the admin token: see the vault\n"),
                ManagedAgentPreflight.Status.PASS);
        expected.put(write("q/signing.yml", "# Note on the signing key: rotate it yearly\n"),
                ManagedAgentPreflight.Status.PASS);
        // In .properties, a key white space ends is a setting's only where it
        // has a dot, as a property's name has, and prose's first word none.
        // .properties では空白で終わるキーが実際の設定になるのは、プロパティ名のようにドットを含む場合で
        // ある。説明文の最初の単語にはドットがない。
        for (String prose : List.of("# Password rotation happens yearly",
                "# Key ring for the credential keys, see the configuration reference",
                "# Secret values live in Vault", "# Token refresh is automatic",
                "# password is set in server.env", "! Password policy: see the wiki",
                "# Hockey team settings",
                "# spring.datasource.password is supplied by the unit environment",
                "# qwen.managed-agent.runtime.credential-key must be a base64 32-byte key")) {
            expected.put(write("q/" + expected.size() + ".properties",
                    "server.port=8080\n" + prose + "\n"), ManagedAgentPreflight.Status.PASS);
        }
        expected.put(write("q/pairs.xml", head + "<!-- key=value pairs below -->\n"
                + "<entry key=\"server.port\">8080</entry>\n</properties>\n"),
                ManagedAgentPreflight.Status.PASS);
        Map<Path, ManagedAgentPreflight.Status> verdicts = new HashMap<>();
        for (Path file : expected.keySet()) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
            verdicts.put(file, ManagedAgentPreflight.configFileCheck(file, null).status());
        }
        assertEquals(expected, verdicts);
    }

    // 【補足】import のプレースホルダーを解決できない等で「Spring が読んだファイルを特定できない」場合でも、
    // 分かっているファイルの行は残し、特定できない旨を WARN で示すことを確認する。
    @Test
    void keepsTheRowsWhereItCannotTellTheFilesSpringRead() throws IOException {
        // Spring prepares these, but the check cannot resolve the import's
        // placeholder, or make a path of it; it says so and the other rows
        // still print.
        // Spring の環境準備は成功するが、検査側でインポートのプレースホルダーを解決できないかパスにでき
        // ない場合がある。報告行でその旨を示し、ほかの行も引き続き出力する。
        Path b = write("u/b.properties", "p=${q}\nq=${p}\n");
        Path a = write("u/a.properties", "spring.config.import=optional:file:${p}\n");
        Path nul = write("u/nul.properties", "spring.config.import=optional:file:"
                + directory.resolve("u") + "/*/x\u0000.yml\n");
        Files.createDirectories(directory.resolve("u/d"));
        // So do those a wildcard found, in either format its hint may name,
        // and those a loader read that hold no setting.
        // ワイルドカードで見つかったものは、ヒントがどちらの形式を指定していても同様に扱う。
        // ローダーが読んだが設定がないファイルも含む。
        Path found = write("u/w/x/app.yml", "spring.datasource.password=s3cret\n");
        Path endless = write("u/r/x/app.yml", "motd: &y [*y]\n");
        Path quiet = write("u/c.yml", "# spring.datasource.password: s3cret\n");
        for (Path file : List.of(found, endless, quiet)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        ManagedAgentPreflight.Prepared listed = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.location=optional:file:" + directory.resolve("u/w")
                        + "/*/app.yml[.properties],optional:file:" + directory.resolve("u/r")
                        + "/*/app.yml[.properties],file:" + quiet + ",file:" + b + ",file:" + a);
        assertNotNull(listed.unlisted());
        assertEquals("s3cret", listed.environment().getProperty("spring.datasource.password"));
        Map<String, ManagedAgentPreflight.Status> statuses = new HashMap<>();
        for (ManagedAgentPreflight.Check row : rows(listed)) {
            statuses.put(row.detail().split(" ")[0], row.status());
        }
        assertEquals(ManagedAgentPreflight.Status.WARN, statuses.get(found.toString()));
        assertEquals(ManagedAgentPreflight.Status.PASS, statuses.get(endless.toString()));
        assertEquals(ManagedAgentPreflight.Status.WARN, statuses.get(quiet.toString()));
        // The files the property sources name keep their rows, as one the
        // service account cannot read would fail.
        // プロパティソースが示すファイルの行は残す。サービスアカウントから読めないものがあれば失敗となる
        // ためである。
        Map<String, List<Path>> named = Map.of("file:" + b + ",file:" + a, List.of(a, b),
                "file:" + nul, List.of(nul));
        for (Map.Entry<String, List<Path>> location : named.entrySet()) {
            List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
            ManagedAgentPreflight.Prepared prepared = prepare(environment(Map.of()), checks,
                    "--spring.config.location=" + location.getKey());
            assertNull(prepared.failure(), location.getKey());
            assertNotNull(prepared.unlisted(), location.getKey());
            assertEquals(Set.copyOf(location.getValue()), Set.copyOf(prepared.files()));
            List<ManagedAgentPreflight.Check> rows = rows(prepared);
            assertEquals(location.getValue().size() + 1, rows.size(), rows.toString());
            ManagedAgentPreflight.Check last = rows.get(rows.size() - 1);
            assertEquals(ManagedAgentPreflight.Status.WARN, last.status());
            assertTrue(last.detail().startsWith("cannot tell which other files the server reads: "),
                    rows.toString());
        }
    }

    // 【補足】file:/[.properties] のように Spring がルート "/" をファイルとして読む指定では、他のファイルを特定できない理由を
    // 最後の WARN 行に明記することを確認する。
    @Test
    void saysWhyItCannotTellTheFilesWhereSpringReadsTheRootAsAFile() {
        // Under file:/[.properties] Spring reads / as a properties file, its
        // listing as keys, so an entry of / called spring.config.import is an
        // import key in a file with no directory. A test cannot write to /,
        // so the source Spring would add is in place before it prepares.
        // file:/[.properties] と指定すると、Spring は / をプロパティファイル、その一覧をキーとして読む。
        // / に spring.config.import という項目があるなら、親ディレクトリのないファイルのインポートキーに
        // なる。テストでは / に書き込めないため、Spring が追加するはずのソースを環境の準備前に設定して
        // おく。
        String name = "Config resource 'file [/]' via location 'file:/[.properties]'";
        ConfigurableEnvironment environment = environment(Map.of());
        environment.getPropertySources().addLast(new OriginTrackedMapPropertySource(name,
                Map.of("spring.config.import", OriginTrackedValue.of("",
                        new TextResourceOrigin(new FileSystemResource("/"), null)))));
        ManagedAgentPreflight.Prepared prepared = prepare(environment, new ArrayList<>(),
                "--spring.config.location=optional:file:" + directory + "/");
        assertNull(prepared.failure());
        String why = "Spring reads the directory / as a file (" + name + ")";
        assertEquals(why, prepared.unlisted());
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        ManagedAgentPreflight.Check last = rows.get(rows.size() - 1);
        assertEquals(ManagedAgentPreflight.Status.WARN, last.status(), rows.toString());
        assertEquals("cannot tell which other files the server reads: " + why, last.detail());
    }

    // 【補足】コメント内に悪意ある YAML 風の文字列（Billion Laughs、5000 段の連鎖など）があっても、
    // 秘密判定の処理時間・メモリが爆発しないこと（DoS 耐性）を確認する。
    @Test
    void boundsWhatACommentCanCost() throws IOException {
        // Spring's YAML loader follows an alias that holds itself, and
        // expands one alias of another without end; a comment never runs
        // either, and a long line of comments takes no time to judge.
        // Spring の YAML ローダーは自分自身を含むエイリアスをたどり、エイリアスのエイリアスを際限なく
        // 展開する。コメント内ではどちらも起こらず、長いコメント行でも判定に時間はかからない。
        StringBuilder laughs = new StringBuilder("# {a0: &a0 [x]");
        for (int level = 1; level < 9; level++) {
            laughs.append(", a").append(level).append(": &a").append(level).append(" [");
            laughs.append(String.join(", ", Collections.nCopies(10, "*a" + (level - 1))));
            laughs.append("]");
        }
        laughs.append("}");
        StringBuilder chain = new StringBuilder("# {a0: &a0 [x]");
        StringBuilder values = new StringBuilder("# {a0: &a0 {}");
        for (int level = 1; level <= 5000; level++) {
            chain.append(", a").append(level).append(": &a").append(level).append(" [*a")
                    .append(level - 1).append(']');
            values.append(", a").append(level).append(": &a").append(level).append(" {x: *a")
                    .append(level - 1).append('}');
        }
        StringBuilder shared = new StringBuilder("# {k: &k [" + "x, ".repeat(9999) + "x]");
        StringBuilder sharedNamed = new StringBuilder(shared);
        for (int each = 0; each < 10_000; each++) {
            shared.append(", ? [*k, ").append(each).append("] : 1");
            sharedNamed.append(", ? [password, *k, ").append(each).append("] : {}");
        }
        // Many secret keys over values that hold one large map binding
        // nothing: the same value, and others that hold it.
        // 多くの秘密設定キーの値が、何にも結び付かない1つの大きなマップを持つ場合。同じ値を共有するもの
        // と、その値を中に含む別の値を扱う。
        StringBuilder empties = new StringBuilder("{a0: {}");
        for (int each = 1; each < 20_000; each++) {
            empties.append(", a").append(each).append(": {}");
        }
        empties.append('}');
        StringBuilder empty = new StringBuilder("# {e: &e " + empties);
        StringBuilder holding = new StringBuilder("# {e: &e " + empties);
        for (int each = 0; each < 20_000; each++) {
            empty.append(", p").append(each).append("password: *e");
            holding.append(", p").append(each).append("password: {x: *e}");
        }
        StringBuilder merging = new StringBuilder("# {b: &b {k0: 1");
        for (int each = 1; each < 10_000; each++) {
            merging.append(", k").append(each).append(": 1");
        }
        merging.append('}');
        for (int each = 0; each < 10_000; each++) {
            merging.append(", m").append(each).append(": {<<: *b}");
        }
        // Many pairs, merges or keys sharing one map, list or key.
        // 多くのペア、マージ、キーが1つのマップ、リスト、またはキーを共有する場合。
        StringBuilder wide = new StringBuilder("# {m: &m {k0: 1");
        StringBuilder list = new StringBuilder("# {s: &s [{k0: 1}");
        StringBuilder key = new StringBuilder("# {k: &k [password, x0");
        for (int each = 1; each < 8_000; each++) {
            wide.append(", k").append(each).append(": 1");
            list.append(", {k").append(each).append(": 1}");
            key.append(", x").append(each);
        }
        wide.append("}, y: !!pairs [*m").append(", *m".repeat(7_999)).append("]}");
        list.append(']');
        key.append(']');
        for (int each = 0; each < 8_000; each++) {
            list.append(", m").append(each).append(": {<<: *s}");
            key.append(", ? *k : {}");
        }
        List<Path> files = List.of(
                write("c/recursive.yml", "server:\n  port: 8080\n# &a [*a]\n"),
                write("c/pairs.yml", wide + "\n"),
                write("c/list.yml", list + "}\n"),
                write("c/key.yml", key + "}\n"),
                write("c/merging.yml", merging + "}\n"),
                write("c/unbound.yml", empty + "}\n"),
                write("c/holding.yml", holding + "}\n"),
                write("c/chain.yml", "server:\n  port: 8080\n" + chain + ", ? *a5000 : 1}\n"),
                write("c/values.yml", values + ", password: *a5000}\n"),
                write("c/shared.yml", shared + "}\n"),
                write("c/shared-named.yml", "server:\n  port: 8080\n" + sharedNamed + "}\n"),
                write("c/laughs.yml", "server:\n  port: 8080\n" + laughs + "\n"),
                write("c/long.yml", "motd: x" + " #a".repeat(40_000) + "\n"),
                write("c/colons.yml", "# //" + "h:1,".repeat(40_000) + "\n"));
        // Nor does a file a hint names .properties for, read as its name says.
        // 拡張子ヒントで .properties を指定したファイルを、実際のファイル名が示す形式として読む場合も
        // 同様である。
        Path hinted = write("c/hinted.yml", laughs.substring(2) + "\n");
        assertTimeoutPreemptively(Duration.ofSeconds(10), () -> {
            for (Path file : files) {
                Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
                assertEquals(ManagedAgentPreflight.Status.PASS,
                        ManagedAgentPreflight.configFileCheck(file, null).status(), file.toString());
            }
            ManagedAgentPreflight.Prepared prepared = prepare(environment(Map.of()),
                    new ArrayList<>(), "--spring.config.location=file:" + hinted + "[.properties]");
            assertEquals(Map.of(hinted, Set.of(ServerEnvironment.Format.PROPERTIES)),
                    prepared.configurations());
            assertEquals(ManagedAgentPreflight.Status.PASS, rows(prepared).get(0).status());
        });
    }

    // 【補足】config tree（Kubernetes の Secret をマウントしたときのように、1 プロパティ = 1 ファイルの形式）の
    // 各ファイルを列挙し、プロパティ名から秘密かどうかを判定することを確認する。
    @Test
    void listsEachFileOfAConfigTree() throws IOException {
        // A mounted Secret presents one file for each property.
        // マウントした Secret はプロパティごとに1つのファイルを提供する。
        Path password = write("secrets/spring.datasource.password", "hunter2");
        Path port = write("secrets/server.port", "9090");
        Files.setPosixFilePermissions(password, PosixFilePermissions.fromString("rw-r--r--"));
        Files.setPosixFilePermissions(port, PosixFilePermissions.fromString("rw-r--r--"));
        // The broker's token, a key of a map in a directory of its own, and
        // the ID of the active key, which is no secret.
        // Broker のトークン、専用ディレクトリ内のマップのキー、および秘密ではない現行キーの ID を扱う。
        Path token = write("secrets/qwen.managed-agent.runtime-broker.token", "s3cr3t-token");
        Path old = write("secrets/qwen.managed-agent.runtime-broker.previous-credential-keys/old-v1",
                "a2V5");
        Path id = write("secrets/qwen.managed-agent.runtime-broker.credential-key-id", "v2");
        for (Path file : List.of(password, port, token, old, id)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        ManagedAgentPreflight.Prepared prepared = prepare(environment(Map.of()),
                new ArrayList<>(), "--spring.config.import=optional:configtree:"
                        + password.getParent() + "/");
        assertEquals("hunter2", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals("a2V5", prepared.environment().getProperty(
                "qwen.managed-agent.runtime-broker.previous-credential-keys.old-v1"));
        assertEquals(Set.of(password, port, token, old, id), Set.copyOf(prepared.files()));
        assertEquals("qwen.managed-agent.runtime-broker.previous-credential-keys.old-v1",
                prepared.values().get(old));
        // A value file holds a value alone; its property says whether that is a secret.
        // 値ファイルに入るのは値だけなので、その値が秘密情報かはプロパティが示す。
        Map<Path, String> rows = new HashMap<>();
        for (ManagedAgentPreflight.Check row : rows(prepared)) {
            rows.put(Path.of(row.detail().split(" ")[0]),
                    row.status() + (row.fix() == null ? "" : " " + row.fix()));
        }
        assertEquals(Map.of(
                password, "WARN chmod 600 " + password,
                token, "WARN chmod 600 " + token,
                old, "WARN chmod 600 " + old,
                port, "PASS",
                id, "PASS"), rows);
        // A file that names its properties is judged by what it holds.
        // プロパティ名を本文で宣言するファイルは、内容に基づいて判定する。
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.configFileCheck(password, null).status());
    }

    // 【補足】secretProperty() が設定リファレンスどおりに秘密プロパティ（password, token, key など）を判定し、
    // 秘密ファイルへのパスや ID は秘密としないことを確認する。
    @Test
    void tellsTheSecretPropertiesAsTheConfigurationReferenceDoes() {
        for (String secret : List.of("spring.datasource.password",
                "qwen.managed-agent.auth.signing-key",
                "qwen.managed-agent.harness.token",
                "qwen.managed-agent.runtime-broker.credential-key",
                "qwen.managed-agent.runtime-broker.previous-credential-keys.old-v1",
                "qwen.managed-agent.runtime-broker.previous-credential-keys[old-v1]",
                "qwen.managed-agent.runtime-broker.external-provider-token",
                "qwen.managed-agent.runtime-broker.static-token",
                "qwen.managed-agent.runtime-broker.token",
                "qwen.managed-agent.session-store.binding-key",
                "SPRING_DATASOURCE_PASSWORD", "server.ssl.key-store-password",
                "example.secret",
                // Spellings Spring binds to the same property.
                // Spring が同じプロパティに結び付ける複数の表記。
                "qwen.managed-agent.runtime-broker.credentialKey",
                "qwen.managed-agent.runtime-broker.credentialkey",
                "qwen.managed-agent.runtime-broker.credential_key",
                "qwen.managed-agent.runtime-broker.previous_credential_keys.old-v1",
                "qwen.managed-agent.auth.signingKey", "example.APIKey")) {
            assertTrue(ManagedAgentPreflight.secretProperty(secret), secret);
        }
        // Paths to files that hold a secret, and IDs, hold none.
        // 秘密情報を格納するファイルへのパスと識別用の ID は、それ自体に秘密情報を含まない。
        for (String plain : List.of("server.port",
                "qwen.managed-agent.runtime-broker.credential-key-id",
                "qwen.managed-agent.harness.pool.key-store-password-file",
                "qwen.managed-agent.harness.pool.key-store-file",
                "qwen.managed-agent.harness.credentials-file",
                "qwen.managed-agent.auth.mode", "spring.datasource.username",
                "qwen.managed-agent.runtime-broker.credentialKeyId",
                "qwen.managed-agent.harness.pool.keyStoreFile")) {
            assertTrue(!ManagedAgentPreflight.secretProperty(plain), plain);
        }
    }

    // 【補足】ファイル内で宣言されたキー名（緩やかなバインドの別綴りやコメントアウトされたキーを含む）と、
    // 値そのもの（JDBC URL のパスワードパラメーター、URL のユーザー情報）から秘密の有無を判定することを確認する。
    @Test
    void judgesAFileByTheKeysItDeclares() throws IOException {
        // The same rule as a config tree value file's name: a token the
        // three text markers do not spell is a secret all the same.
        // 設定ツリーの値ファイル名と同じ規則を使う。3つのテキストマーカーにそのまま現れない表記でも、
        // トークンは秘密情報である。
        Path yaml = write("conf/application.yml", "qwen.managed-agent.harness.token: abc123\n");
        Path properties = write("conf/broker.properties",
                "qwen.managed-agent.runtime-broker.staticToken=abc123\n");
        Path xml = write("conf/broker.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<!DOCTYPE properties SYSTEM \"http://java.sun.com/dtd/properties.dtd\">\n"
                + "<properties><entry key=\"qwen.managed-agent.runtime-broker.token\">x</entry>"
                + "</properties>\n");
        // A path to a file that holds a secret is none.
        // 秘密情報を格納するファイルへのパス自体は秘密情報ではない。
        Path path = write("conf/pool.yml",
                "qwen.managed-agent.harness.pool.key-store-file: /var/run/keystore.p12\n");
        for (Path file : List.of(yaml, properties, xml, path)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        for (Path file : List.of(yaml, properties, xml)) {
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.configFileCheck(file, null);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status(), check.toString());
            assertEquals("chmod 600 " + file, check.fix());
        }
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.configFileCheck(path, null).status());
        // An ID named like a key holds no secret; a commented-out key still
        // asks for the chmod before the operator fills it in.
        // キーに似た名前の ID 自体は秘密情報を含まない。コメントアウトしたキーについては、運用者が値を
        // 入力する前に chmod が必要であることを引き続き案内する。
        Path id = write("conf/id.yml",
                "qwen.managed-agent.runtime-broker.credential-key-id: reference-v2\n");
        Path commented = write("conf/commented.yml",
                "# qwen.managed-agent.runtime-broker.credential-key: <key>\n");
        Files.setPosixFilePermissions(id, PosixFilePermissions.fromString("rw-r--r--"));
        Files.setPosixFilePermissions(commented, PosixFilePermissions.fromString("rw-r--r--"));
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.configFileCheck(id, null).status());
        assertEquals("chmod 600 " + commented,
                ManagedAgentPreflight.configFileCheck(commented, null).fix());
        // One rule for every key, live or commented out, however spelled:
        // Spring binds credential-key_id to credential-key-id, and the path
        // to a file that holds a password is none.
        // 有効なキーにもコメントアウトしたキーにも、表記によらず同じ規則を適用する。Spring は
        // credential-key_id を credential-key-id に結び付ける。パスワードを格納するファイルのパス自体は
        // 秘密情報ではない。
        Path spelled = write("conf/spelled.yml",
                "qwen.managed-agent.runtime-broker.credential-key_id: reference-v2\n");
        Path keyStore = write("conf/key-store.yml", "qwen.managed-agent.harness.pool:\n"
                + "  key-store-password-file: /etc/qwen-managed-agent/cert.pass\n"
                + "# key-store-password-file: /etc/qwen-managed-agent/old.pass\n"
                + "# The password itself is in the file it names.\n");
        Path cased = write("conf/cased.yml", "# Password: change-me\n");
        // A value holds one, as a JDBC URL's parameter or a URL's user
        // information does; so does a document no profile activates, and
        // an XML comment.
        // JDBC URL のパラメーターや URL のユーザー情報など、値そのものに秘密情報が含まれることがある。
        // どのプロファイルでも有効にならない文書や XML コメントも同様である。
        Path jdbc = write("conf/jdbc.yml",
                "spring.datasource.url: jdbc:mysql://db/qwen?user=qwen&password=s3cret\n");
        Path userInfo = write("conf/user-info.properties",
                "#qwen.managed-agent.harness.base-url=http://svc:s3cret@harness:4170\n");
        Path inactive = write("conf/profiles.yml", "server.port: 9090\n---\n"
                + "spring.config.activate.on-profile: never\n"
                + "spring.datasource.password: s3cret\n");
        Path commentedXml = write("conf/commented.xml",
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<!DOCTYPE properties SYSTEM \"http://java.sun.com/dtd/properties.dtd\">\n"
                + "<properties><entry key=\"server.port\">9090</entry>\n"
                + "<!-- <entry key=\"spring.datasource.password\">s3cret</entry> -->\n"
                + "</properties>\n");
        // A YAML comment after a value is a comment too; in .properties the
        // rest of the line is the value.
        // YAML では値の後のコメントもコメントである。 .properties ではその行の残りは値に含まれる。
        Path inline = write("conf/inline.yml",
                "server:\n  port: 8080 # spring.datasource.password: s3cret\n");
        Path inlineProperties = write("conf/inline.properties",
                "server.port=8080 # spring.datasource.password: s3cret\n");
        Path inlineLater = write("conf/inline-later.yml",
                "motd: \"a #b\" # note # spring.datasource.password: s3cret\n");
        Map<Path, ManagedAgentPreflight.Status> verdicts = new HashMap<>();
        for (Path file : List.of(spelled, keyStore, cased, jdbc, userInfo, inactive,
                commentedXml, inline, inlineProperties, inlineLater)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
            verdicts.put(file, ManagedAgentPreflight.configFileCheck(file, null).status());
        }
        assertEquals(Map.of(
                spelled, ManagedAgentPreflight.Status.PASS,
                keyStore, ManagedAgentPreflight.Status.PASS,
                cased, ManagedAgentPreflight.Status.WARN,
                jdbc, ManagedAgentPreflight.Status.WARN,
                userInfo, ManagedAgentPreflight.Status.WARN,
                inactive, ManagedAgentPreflight.Status.WARN,
                commentedXml, ManagedAgentPreflight.Status.WARN,
                inline, ManagedAgentPreflight.Status.WARN,
                inlineProperties, ManagedAgentPreflight.Status.PASS,
                inlineLater, ManagedAgentPreflight.Status.WARN), verdicts);
    }

    // 【補足】値も既定値も無いプレースホルダー（${QMA_PREFLIGHT_UNSET}）がサーバーの読む設定にある場合、
    // その設定を読む行（auth・server-port・database）だけを FAIL にし、他の行（java など）は引き続き実行することを確認する。
    @Test
    void failsTheRowsThatReadASettingSpringCannotResolve() throws IOException {
        // A placeholder with no value and no default, in a file the server
        // reads: Spring would not start, the rows that read it fail, and the
        // others still run.
        // サーバーが読むファイルに、値も既定値もないプレースホルダーがある場合、Spring は起動できない。
        // それを読む行は失敗し、ほかの行は引き続き実行する。
        Path file = write("etc/application.yml", "server.port: ${QMA_PREFLIGHT_UNSET}\n"
                + "server.address: ${QMA_PREFLIGHT_UNSET}\n"
                + "spring.datasource.url: ${QMA_PREFLIGHT_UNSET}\n");
        Map<String, ManagedAgentPreflight.Check> rows = new HashMap<>();
        for (ManagedAgentPreflight.Check row : ManagedAgentPreflight.checks(
                new String[] {"--check"}, named("file:" + file))) {
            rows.put(row.name(), row);
        }
        for (String name : List.of("auth", "server-port", "database")) {
            assertEquals(ManagedAgentPreflight.Status.FAIL, rows.get(name).status(),
                    rows.toString());
            assertEquals("Could not resolve placeholder 'QMA_PREFLIGHT_UNSET' in value"
                    + " \"${QMA_PREFLIGHT_UNSET}\"", rows.get(name).detail());
        }
        assertEquals(ManagedAgentPreflight.Status.PASS, rows.get("java").status());
        assertEquals(ManagedAgentPreflight.Status.SKIP, rows.get("capacity").status());
    }

    // 【補足】同じファイルが「設定ファイル」としても「config tree の値ファイル」としても読まれる場合、
    // 両方の観点（キー・値とプロパティ名）で秘密判定することを確認する。
    @Test
    void judgesAFileAConfigTreeAlsoReadsByBoth() throws IOException {
        // A config tree imported over a configuration file's directory reads
        // that file as a value too, of a property named application.yml.
        // 設定ファイルがあるディレクトリを設定ツリーとしてインポートすると、その設定ファイルも
        // application.yml というプロパティの値として読む。
        Path both = write("config/application.yml", "spring.datasource.password: s3cret\n");
        Files.setPosixFilePermissions(both, PosixFilePermissions.fromString("rw-r--r--"));
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:" + both),
                new ArrayList<>(), "--spring.config.import=optional:configtree:"
                        + both.getParent() + "/");
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals("application.yml", prepared.values().get(both));
        assertEquals(List.of(both), prepared.files());
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(1, rows.size(), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.WARN, rows.get(0).status(), rows.toString());
        assertEquals("chmod 600 " + both, rows.get(0).fix());
        // A value file is judged by its value as well as by its property.
        // 値ファイルはプロパティ名に加えて、値の内容でも判定する。
        Path url = write("tree/spring.datasource.url", "jdbc:mysql://db/qwen?password=s3cret");
        Path port = write("tree/server.port", "9090");
        for (Path file : List.of(url, port)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        assertEquals(ManagedAgentPreflight.Status.WARN, ManagedAgentPreflight.configFileCheck(
                url, null, ManagedAgentPreflight.runner(), "spring.datasource.url", Set.of())
                .status());
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight.configFileCheck(
                port, null, ManagedAgentPreflight.runner(), "server.port", Set.of()).status());
        // In UTF-16 too, after its byte order mark.
        // UTF-16 のバイトオーダーマークに続く値でも同様である。
        Path wide = directory.resolve("tree/spring.datasource.jdbc-url");
        Files.write(wide, "jdbc:mysql://app:s3cret@db/qwen".getBytes(StandardCharsets.UTF_16));
        Files.setPosixFilePermissions(wide, PosixFilePermissions.fromString("rw-r--r--"));
        assertEquals(ManagedAgentPreflight.Status.WARN, ManagedAgentPreflight.configFileCheck(
                wide, null, ManagedAgentPreflight.runner(), "spring.datasource.jdbc-url", Set.of())
                .status());
        // A file whose extension Spring is told, as file:app.conf[.properties].
        // file:app.conf[.properties] のように、Spring に拡張子を別途指定したファイル。
        Path hinted = write("etc/app.conf", "spring.datasource.password=s3cret\n");
        Files.setPosixFilePermissions(hinted, PosixFilePermissions.fromString("rw-r--r--"));
        prepared = prepare(named("file:" + hinted + "[.properties]"), new ArrayList<>());
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals(List.of(hinted), prepared.files());
        assertEquals(ManagedAgentPreflight.Status.WARN, rows(prepared).get(0).status());
        // Spring reads one whose lines are all comments too, though it
        // declares no key, and the variant of a profile beside it, which
        // Spring names after the hinted file as written.
        // 全行がコメントでキーを宣言しないファイルも Spring は読む。その隣のプロファイル別ファイルも
        // 読み、ヒント付きで指定されたファイル名をもとに名前を決める。
        Path template = write("notes/notes.conf", "# spring.datasource.password=change-me\n");
        Path edge = write("notes/notes.conf-edge", "# spring.datasource.password=change-me\n");
        for (Path file : List.of(template, edge)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
        }
        prepared = prepare(named("file:" + template + "[.properties]"), new ArrayList<>(),
                "--spring.profiles.active=edge");
        assertEquals(List.of(template, edge), prepared.files());
        rows = rows(prepared);
        assertEquals(List.of(ManagedAgentPreflight.Status.WARN, ManagedAgentPreflight.Status.WARN),
                rows.stream().map(ManagedAgentPreflight.Check::status).toList(), rows.toString());
        assertEquals("chmod 600 " + template, rows.get(0).fix());
        // It is a value file too, of a property named app.conf, under a config
        // tree imported over its directory; its keys still tell.
        // そのディレクトリを設定ツリーとしてインポートすると、このファイルは app.conf というプロパティの
        // 値にもなる。それでもファイルの中のキーは判定に利用する。
        prepared = prepare(named("file:" + hinted + "[.properties]"), new ArrayList<>(),
                "--spring.config.import=optional:configtree:" + hinted.getParent() + "/");
        assertEquals("app.conf", prepared.values().get(hinted));
        assertEquals(Set.of(hinted), prepared.configurations().keySet());
        rows = rows(prepared);
        assertEquals(1, rows.size(), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.WARN, rows.get(0).status(), rows.toString());
        assertEquals("chmod 600 " + hinted, rows.get(0).fix());
        // A value file Spring reads as no configuration file holds its value
        // alone, however its value reads.
        // Spring が設定ファイルとしては読まない値ファイルが格納するのは、その内容が何に見えるかにか
        // かわらず値そのものだけである。
        Path label = write("tree/qwen.managed-agent.label", "spring.datasource.password=s3cret");
        Files.setPosixFilePermissions(label, PosixFilePermissions.fromString("rw-r--r--"));
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.import=optional:configtree:" + label.getParent() + "/");
        assertEquals("qwen.managed-agent.label", prepared.values().get(label));
        assertEquals(Set.of(), prepared.configurations().keySet());
        rows = rows(prepared);
        assertEquals(ManagedAgentPreflight.Status.PASS,
                rows.stream().filter(row -> row.detail().startsWith(label.toString()))
                        .findFirst().orElseThrow().status(), rows.toString());
        // Nor does a configuration file's name make it one, outside the
        // locations Spring reads configuration files at.
        // Spring が設定ファイルを読む場所の外では、設定ファイルらしい名前だけで設定ファイルになることも
        // ない。
        Path notes = write("tree/application.yml", "spring.datasource.password: s3cret\n");
        Files.setPosixFilePermissions(notes, PosixFilePermissions.fromString("rw-r--r--"));
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.import=optional:configtree:" + notes.getParent() + "/");
        assertEquals("application.yml", prepared.values().get(notes));
        rows = rows(prepared);
        assertEquals(ManagedAgentPreflight.Status.PASS,
                rows.stream().filter(row -> row.detail().startsWith(notes.toString()))
                        .findFirst().orElseThrow().status(), rows.toString());
    }

    // 【補足】SPRING_CONFIG_IMPORT（環境変数）、-D システムプロパティ（JAVA_TOOL_OPTIONS 経由など）、
    // ファイル内 import のプレースホルダーなど、あらゆる入口から指定されたファイルを列挙することを確認する。
    @Test
    void readsTheImportsTheArgumentsTheEnvironmentAndTheSystemPropertiesName() throws IOException {
        // A top-level import, as SPRING_CONFIG_IMPORT gives it.
        // SPRING_CONFIG_IMPORT から渡すような最上位のインポート。
        Path top = write("top/top.yml", "# only a comment\n");
        ManagedAgentPreflight.Prepared prepared = prepare(environment(Map.of(
                "SPRING_CONFIG_IMPORT", "optional:file:" + top)), new ArrayList<>());
        assertEquals(List.of(top), prepared.files());
        // A -D system property, such as JAVA_TOOL_OPTIONS passes.
        // JAVA_TOOL_OPTIONS などを通じて渡す -D システムプロパティ。
        Path system = write("system/application.yml", "# only a comment\n");
        ConfigurableEnvironment environment = environment(Map.of());
        environment.getPropertySources().replace(
                StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME,
                new MapPropertySource(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME,
                        Map.of("spring.config.additional-location",
                                "optional:file:" + system.getParent() + "/")));
        prepared = prepare(environment, new ArrayList<>());
        assertEquals(List.of(system), prepared.files());
        // A placeholder in an import a file declares, which Spring resolves.
        // ファイルが宣言するインポート内で Spring が解決するプレースホルダー。
        Path near = write("near/near.yml", "# only a comment\n");
        Path declaring = write("decl/application.yml",
                "spring.config.import: optional:file:${NEAR_DIR}/near.yml\n");
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION", "optional:file:" + declaring);
        variables.put("NEAR_DIR", near.getParent().toString());
        prepared = prepare(environment(variables), new ArrayList<>());
        assertEquals(Set.of(declaring, near), Set.copyOf(prepared.files()));
    }

    // 【補足】場所指定に含まれる ${...} プレースホルダーを Spring と同じく解決する（ファイルからは供給できない）ことを確認する。
    @Test
    void resolvesAPlaceholderInALocationAsSpringDoes() throws IOException {
        // systemd does not expand ${...} in an environment file; Spring does,
        // from the same sources it reads the locations from.
        // systemd は環境ファイルの${...} を展開しない。Spring は場所の指定を読み取るのと同じ設定源から値
        // を取得して展開する。
        Path empty = write("etc/application.yml", "# only a comment\n");
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION", "optional:file:${CONF}/");
        variables.put("CONF", empty.getParent().toString());
        ManagedAgentPreflight.Prepared prepared = prepare(environment(variables),
                new ArrayList<>());
        assertEquals(List.of(empty), prepared.files());
        // A file cannot supply it.
        // ファイルからその値を供給することはできない。
        Path named = write("conf/application.yml", "CONF: " + empty.getParent() + "\n");
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION",
                "optional:file:" + named.getParent() + "/,optional:file:${CONF}/");
        variables.remove("CONF");
        prepared = prepare(environment(variables), new ArrayList<>());
        assertEquals(List.of(named), prepared.files());
    }

    // 【補足】同じエラーを持つ候補が複数あり原因を 1 つに絞れない場合はすべて示し、
    // 有効なプロファイルやベースファイルで特定できる場合はそれだけを示すことを確認する。
    @Test
    void namesEveryVariantThatHoldsTheErrorUnlessAProfileSaysWhich() throws IOException {
        // Two variants with the very same error at the very same place.
        // 同じ場所でまったく同じエラーになる2つのプロファイル別ファイル。
        Path config = write("conf/application.yml", "server.port: 9090\n");
        Path aaa = write("conf/application-aaa.yml", "server: [\n");
        Path zzz = write("conf/application-zzz.yml", "server: [\n");
        String problem = ", line 2, column 1: expected the node content, but found '<stream end>'";
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION", "optional:file:" + config.getParent() + "/");
        variables.put("SPRING_PROFILES_ACTIVE", "zzz");
        assertEquals(zzz + problem, refused(environment(variables)).detail());
        variables.remove("SPRING_PROFILES_ACTIVE");
        variables.put("SPRING_PROFILES_INCLUDE", "zzz");
        assertEquals(zzz + problem, refused(environment(variables)).detail());
        // The profile set in a file, which the environment Spring was given
        // does not hold: Spring looked up its variant alone.
        // プロファイルはファイル内で設定され、Spring が最初に受け取った環境には含まれない。Spring
        // が検索したのはそのプロファイルの別ファイルだけである。
        Files.writeString(config, "spring.profiles.active: zzz\n");
        assertEquals(zzz + problem,
                refused(named("optional:file:" + config.getParent() + "/")).detail());
        // A base file Spring reads for certain is the one, even beside a
        // variant with the same error.
        // 同じエラーを持つプロファイル別ファイルが隣にあっても、Spring が確実に読むベースファイルがここ
        // での原因である。
        Files.writeString(config, "server: [\n");
        assertEquals(config + problem,
                refused(named("optional:file:" + config.getParent() + "/")).detail());
    }

    // 【補足】application.xml（XML 形式のプロパティ）も読まれるファイルとして列挙することを確認する。
    @Test
    void listsAnXmlFileTheServerReads() throws IOException {
        // Spring reads application.xml, whose values carry no origin.
        // Spring は application.xml を読み、その値には出所情報がない。
        Path xml = write("conf/application.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<!DOCTYPE properties SYSTEM \"http://java.sun.com/dtd/properties.dtd\">\n"
                + "<properties><entry key=\"spring.datasource.password\">s3cret</entry></properties>\n");
        Files.setPosixFilePermissions(xml, PosixFilePermissions.fromString("rw-r--r--"));
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:"
                + xml.getParent() + "/"), new ArrayList<>());
        assertEquals("s3cret", prepared.environment().getProperty("spring.datasource.password"));
        assertEquals(List.of(xml), prepared.files());
        assertEquals("chmod 600 " + xml, rows(prepared).get(0).fix());
    }

    // 【補足】検索場所を決める設定（spring.config.location / name）は引数・環境変数などファイル以外からだけ読み、
    // ファイル内の指定は無視するという Spring の規則と、ベースファイル → プロファイル別ファイルの順序、
    // import の相対パスの基準を確認する。
    @Test
    void readsTheLocationsSpringReadsBeforeAnyFile() throws IOException {
        // A file cannot move Spring's locations: it ignores
        // spring.config.location and spring.config.name set there.
        // ファイル内の spring.config.location と spring.config.name は Spring が無視するため、
        // ファイル自身が Spring の検索場所を移すことはできない。
        Path conf = write("conf/application.yml", "spring.config.location: file:"
                + directory.resolve("other") + "/\nspring.config.name: renamed\nserver.port: 1111\n");
        Path fallback = write("conf/application-default.yml", "# only a comment\n");
        write("other/application.yml", "server.port: 2222\n");
        write("conf/renamed.yml", "# only a comment\n");
        Path example = write("config/application.yml", "# only a comment\n");
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:"
                + conf.getParent() + "/"), new ArrayList<>());
        assertEquals("1111", prepared.environment().getProperty("server.port"));
        // Base files first, then their profile variants.
        // ベースファイルを先に読み、その後に各プロファイル別のファイルを読む。
        assertEquals(List.of(conf, example, fallback),
                ServerEnvironment.files(prepared.environment(), directory));
        // An import a file declares counts, each file's, in either form: a
        // bare relative one beside that file, a file: one in the working
        // directory.
        // 各ファイルが宣言したインポートはどちらの形式でも含める。接頭辞のない相対指定はそのファイルの隣
        // を、file: 指定は作業ディレクトリを基準とする。
        Path imports = write("etc/application.yml", "spring.config.import:\n"
                + "  - optional:beside.yml\n  - optional:file:" + directory.resolve("wd.yml") + "\n");
        Path other = write("etc2/application.yml",
                "spring.config.import: optional:near.yml, optional:probe.yml\n");
        Path beside = write("etc/beside.yml", "# only a comment\n");
        Path near = write("etc2/near.yml", "# only a comment\n");
        Path wd = write("wd.yml", "# only a comment\n");
        // Where Spring itself reads a bare one.
        // Spring 自身が接頭辞のない指定を読む場所。
        Path probe = write("etc2/probe.yml", "probe.near: beside\n");
        prepared = prepare(named("optional:file:" + imports + ",optional:file:" + other),
                new ArrayList<>());
        assertEquals("beside", prepared.environment().getProperty("probe.near"));
        assertEquals(Set.of(imports, other, beside, near, wd, probe),
                Set.copyOf(prepared.files()));
        // Set where Spring reads it, it counts.
        // Spring が読む場所に設定していれば対象となる。
        prepared = prepare(named("optional:file:" + conf.getParent() + "/"),
                new ArrayList<>(), "--spring.config.name=renamed");
        assertEquals(List.of(directory.resolve("conf/renamed.yml")),
                ServerEnvironment.files(prepared.environment(), directory));
        // As a list Spring binds, from the variables that index it.
        // インデックス付きの変数から Spring が結び付けるリストとして扱う。
        prepared = prepare(environment(Map.of(
                "SPRING_CONFIG_ADDITIONAL_LOCATION", "optional:file:" + conf.getParent() + "/",
                "SPRING_CONFIG_NAME_0", "renamed")), new ArrayList<>());
        assertEquals(List.of(directory.resolve("conf/renamed.yml")),
                ServerEnvironment.files(prepared.environment(), directory));
    }

    // 【補足】file: の後のコロンはパスの一部、file: が無い classpath:/ はクラスパスを意味するという解釈を確認する。
    @Test
    void readsALocationWhosePathHoldsAColon() throws IOException {
        // After file:, a colon is part of the path, as Spring reads it.
        // file: の後のコロンは、Spring の読み方どおりパスの一部になる。
        Path empty = write("conf:b/application.yml", "# only a comment\n");
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:"
                + empty.getParent() + "/"), new ArrayList<>());
        assertEquals(List.of(empty), prepared.files());
        // Without file:, Spring reads classpath:/ as the class path, not as
        // a directory of that name.
        // file: がなければ classpath:/ は同名のディレクトリではなくクラスパスとして読まれる。
        write("classpath:/application.yml", "# only a comment\n");
        prepared = prepare(environment(Map.of()), new ArrayList<>(),
                "--spring.config.additional-location=optional:classpath:/");
        assertEquals(List.of(), ServerEnvironment.files(prepared.environment(), directory));
    }

    // 【補足】ISO-8859-1 の .properties、BOM 付き UTF-16（両エンディアン）・UTF-8 の YAML など、
    // どのエンコーディングでも秘密を検出してパーミッション検査を行うことを確認する。
    @Test
    void checksThePermissionsOfAConfigurationFileInAnyEncoding() throws IOException {
        // Spring reads .properties as ISO-8859-1, where any byte is a character.
        // Spring は .properties を ISO-8859-1 として読むため、各バイトが文字になる。
        Path properties = directory.resolve("config/application.properties");
        Files.createDirectories(properties.getParent());
        Files.write(properties, ("banner.caf\u00e9=x\nspring.datasource.password=s3cret\n")
                .getBytes(StandardCharsets.ISO_8859_1));
        // And YAML as UTF-16 after a byte order mark, either way round.
        // YAML はバイトオーダーマークの後を UTF-16 として読み、どちらのエンディアンにも対応する。
        Path big = directory.resolve("config/application.yml");
        Files.write(big, "spring.datasource.password: s3cret\n".getBytes(StandardCharsets.UTF_16));
        Path little = directory.resolve("config/application.yaml");
        Files.write(little, ("\ufeffspring.datasource.password: s3cret\n")
                .getBytes(StandardCharsets.UTF_16LE));
        // Or as UTF-8 after one, which it drops, as before a commented-out key.
        // UTF-8 のバイトオーダーマークも読み飛ばす。コメントアウトしたキーの前にある場合も同様である。
        Path marked = directory.resolve("config/marked.yml");
        Files.write(marked, ("\ufeff# spring.datasource.password: s3cret\n")
                .getBytes(StandardCharsets.UTF_8));
        for (Path file : List.of(properties, big, little, marked)) {
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"));
            ManagedAgentPreflight.Check check = ManagedAgentPreflight.configFileCheck(file, null);
            assertEquals(ManagedAgentPreflight.Status.WARN, check.status(), check.toString());
            assertEquals(file + " is group- or world-readable", check.detail());
            assertEquals("chmod 600 " + file, check.fix());
        }
        // Spring reads them all.
        // Spring はこれらすべてを読み取る。
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:"
                + properties.getParent() + "/"), new ArrayList<>());
        assertEquals(Set.of(properties, big, little), Set.copyOf(prepared.files()));
        assertNull(prepared.failure());
    }

    // 【補足】サービスアカウントを指定すると、各ファイル行がそのアカウントの権限で可読性を判定することを確認する。
    @Test
    void checksEachFileAsTheServiceAccount() throws IOException {
        assumeOthersCanSearchTheDirectory();
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwxr-xr-x"));
        Path shared = write("shared.yml", "server.port: 9090\n");
        Path own = write("own.yml", "server.port: 9091\n");
        Files.setPosixFilePermissions(shared, PosixFilePermissions.fromString("rw-r--r--"));
        Files.setPosixFilePermissions(own, PosixFilePermissions.fromString("rw-------"));
        List<ManagedAgentPreflight.Check> rows = ManagedAgentPreflight.configFileChecks(
                List.of(shared, own), new ServiceAccount("qwen-preflight-stranger",
                        ServiceAccountTest.OTHER_UID, Set.of()));
        assertEquals(2, rows.size(), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.PASS, rows.get(0).status(), rows.toString());
        assertEquals(ManagedAgentPreflight.Status.FAIL, rows.get(1).status());
        assertEquals(own + " is not readable by qwen-preflight-stranger", rows.get(1).detail());
        assertEquals(ManagedAgentPreflight.unreadableFix("qwen-preflight-stranger",
                own.toString()), rows.get(1).fix());
    }

    // 【補足】Spring が I/O エラーを同じ内容のメッセージで包んでも、報告では原因を 1 回だけ表示することを確認する。
    @Test
    void saysAWrappedCauseOnce() {
        // Spring wraps an I/O error in a message that repeats it.
        // Spring は I/O エラーを、その内容を繰り返すメッセージで包む。
        ServerEnvironment.Failure failure = ServerEnvironment.failure(
                new IllegalStateException("java.io.FileNotFoundException: x.yml (Permission denied)",
                        new java.io.FileNotFoundException("x.yml (Permission denied)")),
                environment(Map.of()), file -> true, file -> false, directory);
        assertEquals("x.yml (Permission denied)", failure.detail());
        assertEquals("correct the configuration Spring names", failure.fix());
        assertEquals("cannot bind: bad value", ServerEnvironment.failure(
                new IllegalStateException("cannot bind",
                        new IllegalArgumentException("bad\n  value")),
                environment(Map.of()), file -> true, file -> false, directory).detail());
    }

    // 【補足】サーバーが設定ファイルを 1 つも読まない（任意指定の場所が存在しない）場合は WARN にすることを確認する。
    @Test
    void warnsWhenTheServerReadsNoFile() {
        // An optional location that does not exist is no file the server reads.
        // 存在しない任意の場所は、サーバーが実際に読むファイルには含めない。
        List<ManagedAgentPreflight.Check> checks = new ArrayList<>();
        ManagedAgentPreflight.Prepared prepared = prepare(named("optional:file:"
                + directory.resolve("missing.yml")), checks);
        assertTrue(checks.isEmpty(), checks.toString());
        assertEquals(List.of(), prepared.files());
        List<ManagedAgentPreflight.Check> rows = rows(prepared);
        assertEquals(1, rows.size());
        assertEquals(ManagedAgentPreflight.Status.WARN, rows.get(0).status());
        assertEquals("no configuration file; packaged defaults and the"
                + " environment only", rows.get(0).detail());
        assertEquals("create a configuration file at a location Spring reads, such as"
                + " config/application.yml, for the credential key ring", rows.get(0).fix());
    }

    // 【補足】issue で報告されたケースの回帰テスト。server.port が明示ファイルではなく既定の場所のファイルにだけある場合でも、
    // server-port 行がサーバーの実際のポートを検査することを確認する。
    @Test
    void theRowsCheckTheSettingsFromAFileBesideTheNamedOne() throws IOException {
        // The issue's case: server.port only in the file the named one does
        // not mention. The server-port row checks the port the server binds.
        // 問題で報告されたケース。server.port があるのは明示したファイルから参照されない別のファイルだけ
        // である。server-port 行はサーバーが実際にバインドするポートを検査する。
        int free = freePort();
        // The named file holds no setting, as a copy of the example with
        // every line commented out does, and is listed all the same.
        // 明示したファイルは、配布例のすべての行をコメントアウトしたコピーのように設定を1つも持たなくて
        // も列挙する。
        Path named = write("etc/application.yml", "# server.port: 8080\n");
        Path beside = write("dist/config/application.yml",
                "server.port: " + free + "\n");
        List<ManagedAgentPreflight.Check> rows = ManagedAgentPreflight.checks(
                new String[] {"--check", "--spring.datasource.url="},
                named("file:" + named + ",optional:file:" + beside.getParent() + "/"));
        ManagedAgentPreflight.Check port = rows.stream()
                .filter(row -> row.name().equals("server-port"))
                .findFirst().orElseThrow();
        assertTrue(port.detail().contains(String.valueOf(free)), port.toString());
        List<String> config = rows.stream()
                .filter(row -> row.name().equals("config"))
                .map(row -> row.status() + " " + row.detail()).toList();
        assertEquals(2, config.size(), config.toString());
        assertEquals(Set.of("PASS " + named, "PASS " + beside), Set.copyOf(config));

        // With a service account, each row checks access as it.
        // サービスアカウントを指定した場合、各行はそのアカウントの権限でアクセスを検査する。
        assumeTrue(nobodyExists(), "no account named nobody");
        Map<String, Object> variables = new HashMap<>();
        variables.put("SPRING_CONFIG_ADDITIONAL_LOCATION",
                "file:" + named + ",optional:file:" + beside.getParent() + "/");
        variables.put("QWEN_MANAGED_AGENT_SERVICE_USER", "nobody");
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
        config = ManagedAgentPreflight.checks(
                new String[] {"--check", "--spring.datasource.url="}, environment(variables))
                .stream().filter(row -> row.name().equals("config"))
                .map(row -> row.status() + " " + row.detail()).toList();
        assertEquals(Set.of("FAIL " + named + " is not readable by nobody",
                "FAIL " + beside + " is not readable by nobody"), Set.copyOf(config));
    }

    // 【補足】別 JVM（子プロセス）を配布物ルートを作業ディレクトリとして起動し、サーバーのエントリーポイントが
    // 何も明示しなくても既定の場所のファイルを読むことを確認する（このテスト JVM の作業ディレクトリは変えられないため）。
    @Test
    void readsTheFilesAtTheDefaultLocationsOfTheDirectoryItRunsIn() throws Exception {
        // The server's own entry point, in a JVM whose working directory is
        // the distribution's root, as the unit runs it: nothing names a file.
        // サービスユニットでの起動と同じく、配布物のルートを作業ディレクトリとする JVM でサーバー自身の
        // 入口を呼ぶ。ファイルは明示しない。
        int free = freePort();
        Path config = write("config/application.yml", "server.port: " + free + "\n");
        Path example = write("application.yml", "# server.port: 8080\n");
        Path output = Files.createTempFile("preflight", ".out");
        try {
            ProcessBuilder builder = new ProcessBuilder(
                    Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                    "-cp", System.getProperty("java.class.path"),
                    "com.alibaba.qwen.code.managedagent.ManagedAgentServerApplication",
                    "--check", "--spring.datasource.url=")
                    .directory(directory.toFile())
                    .redirectErrorStream(true)
                    .redirectOutput(output.toFile());
            // Only what starts a JVM: any other variable, such as SERVER_PORT,
            // could reach the configuration.
            // JVM の起動に必要なものだけを渡す。SERVER_PORT など別の環境変数を渡すと設定に反映されるおそれ
            // がある。
            builder.environment().keySet().retainAll(
                    Set.of("PATH", "HOME", "JAVA_HOME", "LANG", "TMPDIR"));
            Process process = builder.start();
            if (!process.waitFor(120, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                throw new AssertionError("--check did not finish: " + Files.readString(output));
            }
            String report = Files.readString(output);
            // No datasource URL fails the database row, and a FAIL exits 1.
            // データソース URL がなければデータベースの行が失敗し、FAIL があると終了コードは1になる。
            assertEquals(1, process.exitValue(), report);
            // The report says where it read the relative locations: the
            // working directory as the JVM sees it, /private/var for macOS's /var.
            // 相対指定の場所をどこから読んだか、JVM から見た作業ディレクトリで報告する。macOS の /var
            // なら /private/var になる。
            Path root = directory.toRealPath();
            assertTrue(report.contains("Managed Agent preflight in " + root + "\n"), report);
            Map<String, List<String>> rows = new HashMap<>();
            report.lines().map(line -> line.split("\\s+", 3))
                    .filter(row -> row.length == 3)
                    .forEach(row -> rows.computeIfAbsent(row[1], name -> new ArrayList<>())
                            .add(row[0] + " " + row[2]));
            // The file with a setting first, then the one without.
            // 設定を持つファイルが先で、設定のないファイルが後に続く。
            assertEquals(List.of("PASS " + root.resolve(directory.relativize(config)),
                    "PASS " + root.resolve(directory.relativize(example))),
                    rows.get("config"), report);
            assertEquals(1, rows.get("server-port").size(), report);
            assertTrue(rows.get("server-port").get(0).contains(":" + free + " "), report);
            assertEquals(List.of("FAIL no datasource URL"), rows.get("database"), report);
            // The only other FAIL could be server-port, should another process
            // take the port freePort() let go; the line above names it.
            // このほか FAIL になり得るのは、freePort() が解放したポートを別プロセスが取得した場合の
            // server-port だけである。その場合は上の行が名前を示す。
            assertEquals(List.of("database"), rows.entrySet().stream()
                    .filter(row -> !row.getKey().equals("server-port"))
                    .filter(row -> row.getValue().stream().anyMatch(line -> line.startsWith("FAIL ")))
                    .map(Map.Entry::getKey).toList(), report);
        } finally {
            Files.deleteIfExists(output);
        }
    }
}
