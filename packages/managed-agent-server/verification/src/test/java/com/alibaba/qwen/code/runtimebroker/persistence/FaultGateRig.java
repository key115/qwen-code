package com.alibaba.qwen.code.runtimebroker.persistence;
import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.runtimebroker.BrokerProcess;
import com.alibaba.qwen.code.runtimebroker.DriverManagerDataSource;
import com.alibaba.qwen.code.runtimebroker.FaultProxy;
import com.alibaba.qwen.code.runtimebroker.ProcessTrees;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.TcpRelay;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.FaultGateBroker;
import org.h2.tools.Server;

import javax.sql.DataSource;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import java.util.function.Supplier;

// 【補足】このファイルの役割: 障害注入テスト（fault gate）用の「複数プロセス構成の試験台（rig）」。
// 本物の Broker JVM と本物の Qwen Code ワーカー（node dist/cli.js managed-runtime-worker）を起動し、
// 間に FaultProxy（通信に遅延・切断などを注入するプロキシ）や TcpRelay（DB 接続を切るための中継）を挟んで、
// プロセスの強制終了・応答喪失・DB 切断などが起きてもツールが二重実行されない・記録が壊れないことを検証する。
// 主な利用元: runtimebroker パッケージの ProcessCrashFaultGateTest / LostResponseFaultGateTest /
// DurableLocalRuntimeFaultGateTest / ContextInstallationFaultGateTest など（いずれも *FaultGateTest.java）。
// 使い方の流れ: open() で準備 → proxy()/broker() で Broker を起動 → shell() でツール呼び出しを作って実行 →
// killBroker()/killWorker() で障害を起こす → awaitExecution()/awaitMarker() で DB 記録や副作用ファイルを待って検証 → close()。
// 前提（POSIX 環境、-Dqwen.cli.entry で指定したビルド済み dist/cli.js、PATH 上の node）が無ければ
// スキップではなく AssertionError で失敗させ、検証が黙って省略されることを防ぐ。
/**
 * The multi-process rig behind the Stage F fault gates (FG1). A gate starts
 * real Broker JVMs ({@link FaultGateBroker}) that provision the real bundled
 * worker ({@code node dist/cli.js managed-runtime-worker}), puts a
 * {@link FaultProxy} between each Broker and its workers, and keeps every
 * record in a file-backed H2 database behind a TCP server, so a restarted or
 * second Broker sees the same rows. The gate reads those rows directly.
 * Missing prerequisites fail the gate; nothing is skipped.
 *
 * ステージ F の障害ゲートに用いる複数プロセスのテスト環境（FG1）。ゲートは実際の Broker
 * JVM（FaultGateBroker）を起動し、同梱の本物のワーカー（node dist/cli.js
 * managed-runtime-worker）をプロビジョニングする。各 Broker とワーカーの間には FaultProxy
 * を置き、すべての記録を TCP サーバー経由のファイルベース H2 データベースに保存する。
 * そのため再起動後の Broker や別の Broker から同じ行を参照できる。ゲートはそれらの行を直接読む。
 * 前提が欠けていればスキップせず失敗する。
 */
public final class FaultGateRig implements AutoCloseable {
    public static final String CLI_PROPERTY = "qwen.cli.entry";
    public static final String HARNESS = "harness-1";
    public static final String SESSION = "runtime-session-1";
    public static final String STORAGE = "storage-a";
    public static final Duration OPERATION_LEASE = Duration.ofSeconds(2);
    public static final Duration DISPATCH_LEASE = Duration.ofSeconds(2);
    public static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(10);
    public static final Duration WAIT = Duration.ofSeconds(45);
    // 【補足】上の定数: CLI_PROPERTY は dist/cli.js の場所を渡すシステムプロパティ名、HARNESS/SESSION/STORAGE はテスト用の固定 ID。
    // 操作リース・配送リースを 2 秒と短くしているのは、障害後にリース切れ→引き継ぎが起きるまでの待ち時間を短くするため。
    // WAIT（45 秒）は await() 系の待機の上限。
    // SECRET_KEY は Broker が秘密情報を暗号化する AES キー（32 バイトの ASCII 文字列を Base64 化した、テスト専用の固定値）。
    private static final String SECRET_KEY = Base64.getEncoder()
            .encodeToString("fault-gate-secret-key-0123456789"
                    .getBytes(StandardCharsets.US_ASCII));

    // 【補足】Broker が使うプロビジョナー（ワーカーの起動・管理方式）の種類。broker() で設定ファイルの durable / trustedReboot /
    // records の値に変換される。TRUSTED_LOCAL_PROCESS は DURABLE_LOCAL_PROCESS に加えて「信頼できる再起動」を有効にしたもの。
    public enum Provisioner {
        /** The production provisioner alone: owns workers in memory. （本番のプロビジョナー単体。ワーカーの所有情報をメモリに保持する。） */
        LOCAL_PROCESS,
        /** Production durable store; test host identity is injected only on non-Linux hosts.
         * 本番の永続ストア。テスト用のホスト識別情報を注入するのは Linux 以外のホストに限る。
         */
        DURABLE_LOCAL_PROCESS,
        TRUSTED_LOCAL_PROCESS,
        /** The production provisioner plus a pid record a restart adopts. （本番のプロビジョナーに、再起動後に引き継ぐための PID 記録を加えたもの。） */
        RECOVERABLE
    }

    // 【補足】ワーカーへの配置方式（プロトコルの世代）。LEGACY は従来方式、MANAGED は Workspace 実行プロファイルと
    // Session コンテキスト（ContextBinding）を使う新方式。
    public enum Placement {
        /** Boot v1 and attestation v2: the tool path of FG1-FG4. （起動 v1 と実体検証 v2。FG1～FG4 のツール経路に使う。） */
        LEGACY,
        /**
         * managed-context/1 (W0c): boot v2 and attestation v3 for the
         * Workspace execution profile, and a Session context that acquire
         * installs and activates before any tool runs.
         *
         * managed-context/1（W0c）。Workspace 実行プロファイル向けの起動 v2、実体検証 v3 に加え、
         * ツールを実行する前に取得処理が設定して有効化するセッションコンテキストを使う。
         */
        MANAGED
    }

    public final Path root;
    public final Path workspace;
    public final Placement placement;
    /** Where the Session's tools run: the Workspace, or its context. （セッションのツールの実行先。Workspace またはそのコンテキスト。） */
    public final Path directory;
    public final RuntimeScope scope;
    /** The Session context a MANAGED acquire installs; null for LEGACY.
     * MANAGED の取得処理で設定するセッションコンテキスト。LEGACY では null。
     */
    public final ContextBinding context;
    public final JdbcToolExecutionRepository executions;
    public final JdbcRuntimeBindingRepository bindings;
    private final Path cli;
    private final Server database;
    private final DataSource dataSource;
    private final List<AutoCloseable> resources = new ArrayList<>();
    private final List<FaultProxy> proxies = new ArrayList<>();
    private final List<BrokerProcess> brokers = new ArrayList<>();
    private final Set<ProcessHandle> orphans = new HashSet<>();

    // 【補足】rig の準備（open() から呼ばれる）:
    // 1. 一時ディレクトリ root の下に workspace / records / home を作る
    // 2. H2 の TCP サーバーを空きポートで起動（複数の Broker プロセスが同じ DB を共有できるようにするため）
    // 3. 正本スキーマで DB を初期化し、テスト側から行を直接読むための Repository を用意する
    // 4. MANAGED なら workspace/project をツールの実行先とするコンテキストを、LEGACY なら workspace 自体を実行先とする
    private FaultGateRig(Path cli, Placement placement) throws Exception {
        this.cli = cli;
        this.placement = placement;
        root = Files.createTempDirectory("runtime-broker-fault-gate")
                .toRealPath();
        workspace = Files.createDirectories(root.resolve("workspace"));
        Files.createDirectories(root.resolve("records"));
        Files.createDirectories(root.resolve("home"));
        database = Server.createTcpServer("-tcpPort", "0", "-ifNotExists",
                "-baseDir", root.resolve("db").toString()).start();
        dataSource = new DriverManagerDataSource(
                jdbcUrl(database.getPort()), "sa", "");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(dataSource);
        executions = new JdbcToolExecutionRepository(dataSource);
        bindings = new JdbcRuntimeBindingRepository(dataSource,
                AesGcmSecretProtector.fromBase64("fault-gate", SECRET_KEY));
        if (placement == Placement.MANAGED) {
            // The Workspace is the mount root; the context names a child.
            // Workspace はマウントルートで、コンテキストはその子を指定する。
            directory = Files.createDirectories(workspace.resolve("project"));
            scope = new RuntimeScope("tenant-a", "workspace-a", "1",
                    workspace.toString(),
                    WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
            context = new ContextBinding("tenant-a", "workspace-a", 1,
                    STORAGE, "project",
                    WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        } else {
            directory = workspace;
            scope = new RuntimeScope("tenant-a", "workspace-a", "1",
                    workspace.toString(), "sha256:" + "a".repeat(64),
                    "workspace");
            context = null;
        }
    }

    public static FaultGateRig open() throws Exception {
        return open(Placement.LEGACY);
    }

    // 【補足】前提条件を確認してから rig を作る。Windows（POSIX シグナルとプロセスツリーが無い）、
    // -Dqwen.cli.entry の未指定、dist/cli.js の不在、node コマンドの不在・失敗はすべて AssertionError で失敗させる。
    public static FaultGateRig open(Placement placement) throws Exception {
        if (System.getProperty("os.name").toLowerCase(Locale.ROOT)
                .startsWith("windows")) {
            throw new AssertionError(
                    "the fault gates need POSIX signals and process trees");
        }
        String configured = System.getProperty(CLI_PROPERTY);
        if (configured == null || configured.isBlank()) {
            throw new AssertionError("-D" + CLI_PROPERTY
                    + " must name the bundled dist/cli.js");
        }
        Path cli = Path.of(configured).toAbsolutePath().normalize();
        if (!Files.isRegularFile(cli)) {
            throw new AssertionError(cli + " is missing; run `npm run build"
                    + " && npm run bundle` at the repository root first");
        }
        Process node;
        try {
            node = new ProcessBuilder("node", "--version")
                    .redirectErrorStream(true).start();
        } catch (IOException missing) {
            throw new AssertionError("node is required on PATH", missing);
        }
        if (!node.waitFor(30, TimeUnit.SECONDS) || node.exitValue() != 0) {
            throw new AssertionError("node --version failed");
        }
        return new FaultGateRig(cli, placement);
    }

    // 【補足】Broker とワーカーの間に挟む障害注入プロキシを作る。close() でまとめて閉じるため resources にも登録する。
    public FaultProxy proxy() throws IOException {
        FaultProxy proxy = new FaultProxy();
        resources.add(proxy);
        proxies.add(proxy);
        return proxy;
    }

    /** A relay a gate can cut to take the database away from a Broker. （ゲートが接続を切り、Broker からデータベースを使えなくするための中継。） */
    public TcpRelay databaseRelay() throws IOException {
        TcpRelay relay = new TcpRelay(database.getPort());
        resources.add(relay);
        return relay;
    }

    public BrokerProcess broker(String name, FaultProxy proxy,
            Provisioner provisioner) throws Exception {
        return broker(name, proxy, provisioner, null);
    }

    public BrokerProcess broker(String name, FaultProxy proxy,
            Provisioner provisioner, TcpRelay relay) throws Exception {
        return broker(name, proxy, provisioner, relay, REQUEST_TIMEOUT);
    }

    // 【補足】Broker JVM を 1 つ起動する（上の 2 つのオーバーロードはここに既定値を補って委譲する）。
    // 1. スコープ（テナント・Workspace・作業ディレクトリ等）と、DB 接続先・暗号鍵・CLI の場所・プロビジョナー種別・
    //    プロキシのポート・各種リース時間などを JSON の設定ファイル（root/<name>-<連番>.json）に書き出す
    //    （relay が指定されていれば DB 接続は relay 経由にして、後で DB を切断できるようにする）
    // 2. MANAGED の場合は Session コンテキストの設定も加える
    // 3. BrokerProcess.start() で別プロセスとして起動し、ログは root/<name>-<連番>.log に出す
    // ownerId に UUID を付けるのは、同名の Broker を再起動したときに別の所有者として区別するため。
    public BrokerProcess broker(String name, FaultProxy proxy,
            Provisioner provisioner, TcpRelay relay, Duration requestTimeout)
            throws Exception {
        Map<String, Object> scopeConfig = new LinkedHashMap<>();
        scopeConfig.put("tenantId", scope.getTenantId());
        scopeConfig.put("workspaceId", scope.getWorkspaceId());
        scopeConfig.put("workspaceGeneration",
                scope.getWorkspaceGeneration());
        scopeConfig.put("canonicalCwd", scope.getCanonicalCwd());
        scopeConfig.put("capabilityDigest", scope.getCapabilityDigest());
        scopeConfig.put("isolationClass", scope.getIsolationClass());
        Map<String, Object> config = new LinkedHashMap<>();
        config.put("jdbcUrl", jdbcUrl(relay == null ? database.getPort()
                : relay.port()));
        config.put("secretKey", SECRET_KEY);
        config.put("ownerId", name + "-" + UUID.randomUUID());
        config.put("node", "node");
        config.put("cli", cli.toString());
        config.put("stateDir", root.toString());
        config.put("durable", provisioner == Provisioner.DURABLE_LOCAL_PROCESS
                || provisioner == Provisioner.TRUSTED_LOCAL_PROCESS);
        config.put("trustedReboot", provisioner == Provisioner.TRUSTED_LOCAL_PROCESS);
        config.put("records", provisioner == Provisioner.RECOVERABLE
                ? root.resolve("records").toString() : null);
        config.put("proxyPort", proxy.port());
        config.put("operationLeaseMillis", OPERATION_LEASE.toMillis());
        config.put("dispatchLeaseMillis", DISPATCH_LEASE.toMillis());
        config.put("requestTimeoutMillis", requestTimeout.toMillis());
        config.put("scope", scopeConfig);
        if (context != null) {
            Map<String, Object> contextConfig = new LinkedHashMap<>();
            contextConfig.put("storageId", context.getStorageId());
            contextConfig.put("cwdRelative", context.getCwdRelative());
            contextConfig.put("contextRevision",
                    context.getContextRevision());
            config.put("context", contextConfig);
        }
        String file = name + "-" + brokers.size();
        Path configFile = root.resolve(file + ".json");
        Files.writeString(configFile, JSON.toJSONString(config));
        BrokerProcess broker = BrokerProcess.start(name, configFile,
                root.resolve(file + ".log"), root.resolve("home"));
        brokers.add(broker);
        return broker;
    }

    /** SIGKILLs a Broker JVM alone and keeps its orphaned workers in view.
     * Broker の JVM だけを SIGKILL で停止し、親を失ったワーカーは引き続き追跡する。
     */
    public void killBroker(BrokerProcess broker) throws InterruptedException {
        orphans.addAll(broker.descendants());
        broker.kill();
    }

    // 【補足】Broker を正常終了させる。正常終了でも子孫プロセスが残る可能性に備え、終了前に orphans に記録して close() で確実に止める。
    public void closeBroker(BrokerProcess broker) throws InterruptedException {
        orphans.addAll(broker.descendants());
        broker.close();
    }

    /** SIGKILLs a Broker's worker together with the tool processes below.
     * Broker のワーカーをその配下のツールプロセスとともに SIGKILL で終了する。
     */
    public void killWorker(BrokerProcess broker) {
        List<ProcessHandle> workers = broker.workers();
        if (workers.size() != 1) {
            throw new AssertionError("expected one worker, found " + workers);
        }
        ProcessTrees.kill(workers.get(0), WAIT);
    }

    // 【補足】テストで実行するツール呼び出し 1 件。reference は識別情報（sessionId / promptId / callId / argsDigest）、
    // payloadJson はツール名と入力を含む本体。argsDigest は payloadJson の SHA-256 で、改ざんや取り違えの検出に使われる。
    public record ToolCall(Map<String, Object> reference, String payloadJson) {
        /** The raw reference of the immediate route: identity plus payload. （即時実行ルートの生の参照。識別情報とペイロードからなる。） */
        public Map<String, Object> immediateReference() {
            Map<String, Object> raw = new LinkedHashMap<>(reference);
            raw.putAll(JSON.parseObject(payloadJson));
            return raw;
        }
    }

    /** A foreground shell call whose side effects land in the workspace.
     * 副作用が Workspace に現れるフォアグラウンドの Shell 呼び出し。
     */
    public static ToolCall shell(String callId, String command) {
        return shell(SESSION, callId, command);
    }

    /** A foreground shell call of another Runtime Session. （別の Runtime セッションのフォアグラウンド Shell 呼び出し。） */
    public static ToolCall shell(String session, String callId,
            String command) {
        Map<String, Object> input = new LinkedHashMap<>();
        input.put("command", command);
        input.put("is_background", false);
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("toolName", "run_shell_command");
        payload.put("input", input);
        String payloadJson = JSON.toJSONString(payload);
        String digest;
        try {
            digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payloadJson.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
        Map<String, Object> reference = new LinkedHashMap<>();
        reference.put("sessionId", session);
        reference.put("promptId", "prompt-1");
        reference.put("callId", callId);
        reference.put("argsDigest", digest);
        return new ToolCall(Map.copyOf(reference), payloadJson);
    }

    /** The lines a tool appended to a marker file in the workspace. （ツールが Workspace 内のマーカーファイルに追記した各行。） */
    public List<String> marker(String name) {
        return lines(workspace.resolve(name));
    }

    /**
     * A command that appends its own working directory to a file outside
     * every Workspace, so a gate sees whether, and where, a tool ran.
     *
     * 自分の作業ディレクトリを、どの Workspace の外にもあるファイルに追記するコマンド。
     * これにより、ゲートはツールが実行されたかどうか、どこで実行されたかを確認できる。
     * 【補足】Workspace の外に書くのは、Workspace の作り直しや削除があっても実行の痕跡が残るようにするため【推測】。
     * 行数を数えれば「何回実行されたか」（二重実行の有無）も分かる。
     */
    public String recordRun() {
        return "pwd >> '" + root.resolve("runs") + "'";
    }

    /** The working directory of every tool run {@link #recordRun} saw. （recordRun が観測したすべてのツール実行の作業ディレクトリ。） */
    public List<String> runs() {
        return lines(root.resolve("runs"));
    }

    private static List<String> lines(Path file) {
        try {
            return Files.readAllLines(file);
        } catch (NoSuchFileException missing) {
            return List.of();
        } catch (IOException exception) {
            throw new UncheckedIOException(exception);
        }
    }

    public ToolExecutionRecord execution(String executionCallId) {
        return executions.findByExecutionCallId(executionCallId);
    }

    // 【補足】ツール実行の DB 記録が condition を満たすまで待つ。時間切れの場合は、最後に見えた状態・配送役・配送世代に加え、
    // diagnostics()（プロキシの要求数・実行痕跡・ワーカー）と各 Broker のログ末尾をメッセージに含めて原因調査しやすくする。
    public ToolExecutionRecord awaitExecution(String executionCallId,
            Predicate<ToolExecutionRecord> condition, String what)
            throws InterruptedException {
        try {
            return await(() -> execution(executionCallId), condition, what);
        } catch (AssertionError timeout) {
            ToolExecutionRecord last = execution(executionCallId);
            throw new AssertionError("timed out waiting for " + what
                    + "; the execution is " + (last == null ? "missing"
                            : last.getState() + " " + last.getExecutionStatus()
                                    + ", dispatch " + last.getDispatchOwner()
                                    + "/" + last.getDispatchGeneration())
                    + diagnostics() + logs(), timeout);
        }
    }

    public void awaitMarker(String name, List<String> expected)
            throws InterruptedException {
        await(() -> marker(name), expected::equals, name + " = " + expected);
    }

    /** Proves no further side effect reaches a marker for a while. （一定の間、マーカーに追加の副作用が現れないことを確認する。） */
    public void holdMarker(String name, List<String> expected, Duration period)
            throws InterruptedException {
        hold(() -> marker(name), expected::equals, period, name);
    }

    /** Waits until the database clock has passed the dispatch lease. （データベースの時計がディスパッチリースの期限を過ぎるまで待つ。） */
    public void awaitDispatchLapse(String executionCallId)
            throws InterruptedException {
        await(() -> execution(executionCallId), record -> record
                .getDispatchLeaseUntil() == null
                || databaseNow().isAfter(record.getDispatchLeaseUntil()),
                "dispatch lease of " + executionCallId + " lapsed");
    }

    // 【補足】DB サーバーの現在時刻。リースの期限は DB の時計で判定されるため、テスト JVM の時計ではなくこちらと比較する。
    public Instant databaseNow() {
        try (Connection connection = dataSource.getConnection()) {
            return JdbcRepositorySupport.databaseNow(connection);
        } catch (SQLException exception) {
            throw new IllegalStateException(exception);
        }
    }

    // 【補足】このスコープで現在有効なバインディングを DB から探す。MANAGED では Harness とストレージ付きの要求として検索する。
    public RuntimeBindingRecord activeBinding() {
        return bindings.findActive(placement == Placement.MANAGED
                ? new RuntimeProvisionRequest(scope, HARNESS,
                        com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS, STORAGE)
                : new RuntimeProvisionRequest(scope, null,
                        com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS));
    }

    public RuntimeSession session() {
        return new RuntimeSession(HARNESS, SESSION, "bootstrap", scope);
    }

    // 【補足】ポーリングによる汎用の待機。probe で値を取り、done が true になるまで 50ms 間隔で繰り返す。
    // WAIT（45 秒）を過ぎたら最後の値を含む AssertionError。別プロセスの進行を待つので、固定 sleep より安定する。
    public static <T> T await(Supplier<T> probe, Predicate<T> done, String what)
            throws InterruptedException {
        long deadline = System.nanoTime() + WAIT.toNanos();
        T value = probe.get();
        while (!done.test(value)) {
            if (System.nanoTime() > deadline) {
                throw new AssertionError("timed out waiting for " + what
                        + "; last value: " + value);
            }
            Thread.sleep(50);
            value = probe.get();
        }
        return value;
    }

    /** Waits until a value has stopped changing for a quiet period. （一定の静止期間にわたり値が変化しなくなるまで待つ。） */
    public static <T> T settle(Supplier<T> probe, Duration quiet, String what)
            throws InterruptedException {
        long deadline = System.nanoTime() + WAIT.toNanos();
        T value = probe.get();
        long since = System.nanoTime();
        while (System.nanoTime() - since < quiet.toNanos()) {
            if (System.nanoTime() > deadline) {
                throw new AssertionError(what + " kept changing; last value: "
                        + value);
            }
            Thread.sleep(50);
            T next = probe.get();
            if (!next.equals(value)) {
                value = next;
                since = System.nanoTime();
            }
        }
        return value;
    }

    /** Proves a condition still holds after a quiet period. （一定の静止期間の後も条件が成り立つことを確認する。） */
    public static <T> void hold(Supplier<T> probe, Predicate<T> invariant,
            Duration period, String what) throws InterruptedException {
        long deadline = System.nanoTime() + period.toNanos();
        do {
            T value = probe.get();
            if (!invariant.test(value)) {
                throw new AssertionError(what + " broke: " + value);
            }
            Thread.sleep(50);
        } while (System.nanoTime() < deadline);
    }

    /**
     * What the Broker logs leave out of a failed wait: the requests each
     * proxy saw, the runs {@link #recordRun} recorded, and each Broker's
     * live workers. An execution the Broker gave up on reads UNKNOWN
     * whether its execute request timed out or its worker was gone before
     * dispatch, and neither path logs; these tell the two apart.
     *
     * 待機の失敗時に Broker のログだけでは分からないものを示す。各プロキシが受けた要求、recordRun
     * が記録した実行、各 Broker の稼働中のワーカーが対象である。Broker が断念した実行は、execute
     * の要求がタイムアウトした場合もディスパッチ前にワーカーが消えた場合も UNKNOWN になり、
     * いずれもログに出ない。これらの情報で両者を区別する。
     */
    public String diagnostics() {
        StringBuilder text = new StringBuilder("\n--- rig ---");
        for (FaultProxy proxy : proxies) {
            text.append("\nproxy ").append(proxy.port()).append(" requests: ")
                    .append(proxy.counts());
        }
        text.append("\nrecorded runs: ").append(runs());
        for (BrokerProcess broker : brokers) {
            text.append("\nbroker ").append(broker.pid())
                    .append(" live workers: ").append(broker.workers().stream()
                            .map(ProcessHandle::pid).toList());
        }
        return text.toString();
    }

    public String logs() {
        StringBuilder text = new StringBuilder();
        for (BrokerProcess broker : brokers) {
            text.append("\n--- broker ").append(broker.pid()).append(" ---\n")
                    .append(broker.logTail());
        }
        return text.toString();
    }

    // 【補足】後片付け: 全 Broker を終了 → 残ったワーカー等のプロセスツリーを強制終了 → プロキシ・中継を閉じる →
    // DB サーバーを停止 → 一時ディレクトリを深い順に削除（失敗は無視）。プロセスを残すと後続テストに影響するため順序が重要。
    @Override
    public void close() throws Exception {
        for (BrokerProcess broker : brokers) {
            orphans.addAll(broker.descendants());
            broker.close();
        }
        // Workers outlive a killed Broker; kill them even when a Broker's
        // graceful close already stopped the ones it owned.
        // Broker を終了してもワーカーは動き続ける。正常終了によって Broker 自身が所有していた分をすでに
        // 止めていても、残るワーカーを終了させる。
        ProcessTrees.kill(orphans, WAIT);
        for (AutoCloseable resource : resources) {
            resource.close();
        }
        database.stop();
        try (var paths = Files.walk(root)) {
            paths.sorted(Comparator.reverseOrder()).forEach(path -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                    // Best-effort cleanup of the rig directory.
                    // テスト環境のディレクトリを可能な範囲で後始末する。
                }
            });
        }
    }

    // 【補足】H2 TCP サーバー上の "broker" DB への接続 URL（MySQL 互換モード・識別子は小文字）。
    private static String jdbcUrl(int port) {
        return "jdbc:h2:tcp://127.0.0.1:" + port
                + "/broker;MODE=MySQL;DATABASE_TO_LOWER=TRUE";
    }
}
