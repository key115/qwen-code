package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.SealWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WakeStamp;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcRuntimeStageStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpControllerTestFixture;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.provisioning.staticruntime.StaticRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: バックグラウンド実行（background run、例: シェルで起動した長時間プロセス）の出力を
// Runtime Broker がワーカー（runtime）から「引き取る（observation pull）」仕組みの E2E テスト。
// 構成: H2 DB（永続化）＋ テスト内の HTTP サーバー（ワーカー役、startWorkerServer）＋ RuntimeBrokerService を複数（レプリカ役）。
// 流れの概要:
//   1. ハーネス（エージェント本体）側の publisher がワーカーにアタッチしている間は、出力はハーネスへ直接届くので Broker は何もしない
//   2. publisher がデタッチ（ハーネスが休止）すると、Broker が pull でワーカーの outbox から出力を取り出し、
//      DB の stage（配信待ち領域、JdbcRuntimeStageStore）に保存する。複数レプリカのうち 1 台だけが pull 担当になる
//   3. ハーネスが戻ってきたら、stage の一覧取得（list）と受領確認（acknowledge）で出力を受け取る
//   4. Broker を再起動してメモリ上の状態が消えても、DB の永続状態から binding / セッションを引き継げる（adoption）
/**
 * End-to-end H2 + loopback HTTP verification for Phase 3b observation-pull,
 * single-puller binding claims across Broker replicas, publisher detach,
 * staged delivery list/acknowledge, and post-restart durable adoption.
 *
 * フェーズ 3b の観測データの取得、Broker レプリカ間でバインディングの取得担当を一つに絞る操作
 * 権、公開側のデタッチ、準備済み配信の一覧と受領確認、再起動後の永続状態の引き継ぎを、H2
 * とループバック HTTP で一貫して検証する。
 */
class RuntimeObservationPullerTest {
    // 【補足】WRITER_TOKEN はセッションストアへの書き込み権トークン、BROKER_SECRET は Broker HTTP API の Bearer 認証、
    // WORKER_TOKEN はワーカー（runtime）への Bearer 認証に使う値。
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String WRITER_TOKEN = "w".repeat(32);
    private static final String BROKER_SECRET = "broker-secret-token";
    private static final String WORKER_TOKEN = "worker-lease-token";
    private static final String TENANT = "tenant";
    private static final String WORKSPACE = "workspace";

    private JdbcDataSource source;
    private ManagedSchemaJdbcTemplate jdbc;
    private TransactionTemplate tx;
    private JdbcManagedSessionStore sessionStore;
    private JdbcRuntimeBindingRepository bindingRepo;
    private JdbcRuntimeSessionRepository runtimeSessionRepo;
    private JdbcToolExecutionRepository executionRepo;
    private JdbcRuntimeStageStore stageStore;
    private HttpServer workerServer;
    private HttpClient httpClient;
    private RuntimeScope scope;
    private String harnessSessionId;
    private String runtimeSessionId;
    private long writerGeneration;

    // 【補足】ワーカー役 HTTP サーバーの状態。別スレッド（HTTP ハンドラ）から読み書きされるため、
    // Atomic* や CopyOnWriteArrayList などスレッドセーフな型を使う。
    //   workerAttached: publisher がアタッチ中か / workerAckedThrough: Broker が受領済みと通知した最大シーケンス番号
    //   workerOutbox: まだ引き取られていない出力エントリ / observedAckThroughs: 受け取った ackThrough の履歴（検証用）
    private final AtomicBoolean workerAttached = new AtomicBoolean(true);
    private final AtomicLong workerAckedThrough = new AtomicLong();
    private final List<Map<String, Object>> workerOutbox = new CopyOnWriteArrayList<>();
    private final List<Long> observedAckThroughs = new CopyOnWriteArrayList<>();
    private final List<RuntimeBrokerService> openServices = new ArrayList<>();
    private final List<RuntimeBrokerHttpControllerTestFixture> openServers = new ArrayList<>();

    // 【補足】各テストの前準備: H2 に管理スキーマを作り、各リポジトリを生成し、ハーネスセッション（ma_session）を作成。
    // 書き込み権を取得して genesis（セッション作成）をコミットし、ワーカー役 HTTP サーバーを起動する。
    @BeforeEach
    void setUp() throws Exception {
        source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:obs-puller-" + UUID.randomUUID()
                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1");
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        tx = new TransactionTemplate(new DataSourceTransactionManager(source));
        sessionStore = VerificationFixtures.managedSessionStore(jdbc);
        bindingRepo = new JdbcRuntimeBindingRepository(
                source, new AesGcmSecretProtector("test", new byte[32]));
        runtimeSessionRepo = new JdbcRuntimeSessionRepository(source);
        executionRepo = new JdbcToolExecutionRepository(source);
        stageStore = new JdbcRuntimeStageStore(jdbc);
        httpClient = HttpClient.newHttpClient();

        harnessSessionId = "hs-" + UUID.randomUUID();
        runtimeSessionId = "rts-" + UUID.randomUUID();
        scope = new RuntimeScope(
                TENANT, WORKSPACE, "1", "/workspace",
                "sha256:" + "1".repeat(64), "workspace");

        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                + " gmt_create, gmt_modified) VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1)",
                TENANT, harnessSessionId);
        acquireWriter();
        commitGenesis();
        startWorkerServer();
    }

    // 【補足】テストで開いた Broker HTTP サーバー・サービス・ワーカーサーバーを閉じ、スレッドやポートを残さない。
    @AfterEach
    void tearDown() throws Exception {
        for (RuntimeBrokerHttpControllerTestFixture server : openServers) {
            server.close();
        }
        for (RuntimeBrokerService service : openServices) {
            service.close();
        }
        if (workerServer != null) {
            workerServer.stop(0);
        }
    }

    // 【補足】一連の流れ（アタッチ中は何もしない → デタッチ後に 1 台だけが pull して stage → 再起動後の引き継ぎ →
    // stage の list / acknowledge → 再起動後のキャンセル）を 1 本のシナリオで検証するメインのテスト。
    @Test
    void detachesStagesViaSinglePullerAndAdoptsAcrossBrokerRestart() throws Exception {
        RuntimeBrokerService brokerA = newBroker("broker-a");
        RuntimeBrokerHttpControllerTestFixture serverA = newHttpServer(brokerA);
        RuntimeBrokerService brokerB = newBroker("broker-b");

        // Acquire Runtime Session on brokerA and seed unsettled background run call-1.
        // brokerA で Runtime セッションを取得し、未確定のバックグラウンド実行 call-1 を準備する。
        HttpResponse<String> acquired = postBroker(serverA, "/tool-sessions:acquire", Map.of(
                "protocolVersion", 1,
                "requestId", "acq-1",
                "harnessSessionId", harnessSessionId,
                "runtimeSessionId", runtimeSessionId,
                "turnKind", "bootstrap"));
        assertThat(acquired.statusCode()).isEqualTo(200);
        var binding = bindingRepo.findActive(new com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest(
                scope, null, "static"));
        seedBackgroundRun(binding.getBindingId(), binding.getGeneration(), "call-1");

        // While attached, scanning both brokerA and brokerB stages nothing (worker answers status=attached).
        // アタッチ中は、brokerA と brokerB の両方で走査しても配信用データは作られない。ワーカーは
        // status=attached と返す。
        brokerA.runObservationScanOnce().toCompletableFuture().join();
        brokerB.runObservationScanOnce().toCompletableFuture().join();
        assertThat(stageStore.highestStagedSequence("call-1")).isZero();

        // Populate worker outbox (output seq 1 + terminal seq 2), then detach publisher via HTTP!
        // ワーカーの outbox に出力（シーケンス 1）と終端（シーケンス 2）を入れ、HTTP で公開側をデタッチ
        // する。
        workerOutbox.add(outputEntry("call-1", 1L, "seg-1", "page-1", "man-1", "bg-out\n"));
        workerOutbox.add(terminalEntry("call-1", 2L, "man-2"));
        sealWriter();

        HttpResponse<String> detached = postBroker(
                serverA,
                "/tool-sessions/" + runtimeSessionId + "/publisher/detach",
                Map.of(
                        "protocolVersion", 1,
                        "requestId", "det-1",
                        "harnessSessionId", harnessSessionId,
                        "writerGeneration", writerGeneration));
        assertThat(detached.statusCode()).isEqualTo(200);
        assertThat(workerAttached.get()).isFalse();

        // Both brokers scan concurrently; single-puller claim ensures clean staging + terminal ackThrough=2!
        // 両 Broker が同時に走査する。取得担当を一つに絞る操作権によって正しく配信が準備され、終端の
        // ackThrough は 2 になる。
        brokerA.runObservationScanOnce().toCompletableFuture().join();
        brokerB.runObservationScanOnce().toCompletableFuture().join();
        waitUntil(() -> stageStore.highestStagedSequence("call-1") == 2L && observedAckThroughs.contains(2L));

        ToolExecutionRecord settledProcess = executionRepo.findByExecutionCallId("call-1:process");
        assertThat(settledProcess.isTerminal()).isTrue();
        assertThat(settledProcess.getExecutionStatus()).isEqualTo("success");
        assertThat(jdbc.queryForObject(
                "SELECT is_wake_pending FROM ma_session_head WHERE session_id = ?",
                Integer.class, harnessSessionId)).isEqualTo(1);

        // Seed a second active background run call-2, then close brokerA & brokerB to simulate full Broker restart!
        // 二つ目のアクティブなバックグラウンド実行 call-2 を用意してから brokerA と brokerB を閉じ、
        // Broker 全体の再起動を模擬する。
        seedBackgroundRun(binding.getBindingId(), binding.getGeneration(), "call-2");
        serverA.close();
        brokerA.close();
        brokerB.close();
        openServers.clear();
        openServices.clear();

        // Start a brand-new Broker instance (brokerC) with empty in-memory maps — NO acquire call!
        // メモリ内マップが空の新しい Broker インスタンス brokerC を起動する。acquire は呼ばない。
        RuntimeBrokerService brokerC = newBroker("broker-c");
        RuntimeBrokerHttpControllerTestFixture serverC = newHttpServer(brokerC);

        acquireWriter();
        // 1. Publisher re-attach adopts durable binding + Runtime Session and returns observedRuns!
        // 1. 公開側の再アタッチが永続化済みのバインディングと Runtime セッションを引き継ぎ、
        // observedRuns を返す。
        HttpResponse<String> reattached = postBroker(
                serverC,
                "/tool-sessions/" + runtimeSessionId + ":publisher",
                Map.of(
                        "protocolVersion", 1,
                        "requestId", "pub-2",
                        "harnessSessionId", harnessSessionId,
                        "runtimeSessionId", runtimeSessionId,
                        "writerGeneration", writerGeneration,
                        "publisher", Map.of(
                                "url", "http://127.0.0.1:19999/internal/hosted-shell-publisher/v1", // 【補足】ダミーの publisher URL（ワーカー役サーバーは中身を検証しない）
                                "token", "p".repeat(43))));
        assertThat(reattached.statusCode()).isEqualTo(200);
        var reattachedJson = JSON.parseObject(reattached.body());
        assertThat(reattachedJson.getBooleanValue("observation")).isTrue();
        assertThat(reattachedJson.getJSONObject("observedRuns").getLongValue("call-1")).isEqualTo(2L);

        // 2. Staged deliveries list & acknowledge succeed over HTTP under active writer lease!
        // 2. 有効な書き込みリースの下で、準備済み配信の一覧取得と受領確認が HTTP 経由で成功する。
        HttpResponse<String> listed = postBroker(
                serverC,
                "/harness-sessions/" + harnessSessionId + "/staged-deliveries/list",
                Map.of(
                        "protocolVersion", 1,
                        "requestId", "list-1",
                        "harnessSessionId", harnessSessionId,
                        "writerId", "writer",
                        "writerGeneration", writerGeneration));
        assertThat(listed.statusCode()).isEqualTo(200);
        assertThat(JSON.parseObject(listed.body()).getJSONArray("entries")).hasSize(2);

        HttpResponse<String> acked = postBroker(
                serverC,
                "/harness-sessions/" + harnessSessionId + "/staged-deliveries/acknowledge",
                Map.of(
                        "protocolVersion", 1,
                        "requestId", "ack-1",
                        "harnessSessionId", harnessSessionId,
                        "writerId", "writer",
                        "writerGeneration", writerGeneration,
                        "executionCallId", "call-1",
                        "throughSeq", 2L));
        assertThat(acked.statusCode()).isEqualTo(200);
        assertThat(stageStore.highestStagedSequence("call-1")).isZero();

        // 3. Public task cancel (stopBackgroundProcess) on restarted brokerC adopts durable session and settles call-2!
        // 3. 再起動後の brokerC の公開タスクキャンセル（stopBackgroundProcess）が永続化済みセッションを
        // 引き継ぎ、call-2 を確定する。
        ToolExecutionRecord stopped = brokerC.stopBackgroundProcess(TENANT, harnessSessionId, "call-2")
                .toCompletableFuture().join();
        assertThat(stopped.isTerminal()).isTrue();
    }

    // 【補足】再起動直後の Broker に対して、publisher の再アタッチ無しでいきなり停止要求が来ても、
    // DB の永続セッションを引き継いでバックグラウンドプロセスを停止・確定できることを確認する。
    @Test
    void stopBackgroundProcessAdoptsTheDurableSessionWithoutAPriorReattach() throws Exception {
        RuntimeBrokerService brokerA = newBroker("broker-a");
        RuntimeBrokerHttpControllerTestFixture serverA = newHttpServer(brokerA);
        HttpResponse<String> acquired = postBroker(serverA, "/tool-sessions:acquire", Map.of(
                "protocolVersion", 1,
                "requestId", "acq-1",
                "harnessSessionId", harnessSessionId,
                "runtimeSessionId", runtimeSessionId,
                "turnKind", "bootstrap"));
        assertThat(acquired.statusCode()).isEqualTo(200);
        var binding = bindingRepo.findActive(new com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest(
                scope, null, "static"));
        seedBackgroundRun(binding.getBindingId(), binding.getGeneration(), "call-stop");

        // Full Broker restart: brokerC has empty in-memory maps, and no
        // publisher re-attach precedes the cancel, so stop must adopt the
        // durable Session itself rather than 404 on the raw registry.
        // Broker 全体の再起動後は brokerC のメモリ内マップが空で、キャンセルの前に公開側の再アタッチも
        // ない。そのため停止処理自身が永続化済みセッションを引き継ぐ必要があり、メモリ内レジストリに記録
        // がないだけで 404 にしてはならない。
        serverA.close();
        brokerA.close();
        openServers.clear();
        openServices.clear();
        RuntimeBrokerService brokerC = newBroker("broker-c");
        acquireWriter();

        ToolExecutionRecord stopped = brokerC.stopBackgroundProcess(TENANT, harnessSessionId, "call-stop")
                .toCompletableFuture().join();
        assertThat(stopped.isTerminal()).isTrue();
        assertThat(executionRepo.findByExecutionCallId("call-stop:process").isTerminal()).isTrue();
    }

    // 【補足】テナントが一致しない停止要求は、引き継ぎ処理より前に拒否され、副作用（確定など）が起きないことを確認する。
    // 他テナントのセッションを操作できてしまうと、テナント分離（マルチテナントのセキュリティ境界）が破れるため。
    @Test
    void stopBackgroundProcessRejectsAMismatchedTenantOnAFreshBrokerWithoutSideEffects() throws Exception {
        RuntimeBrokerService brokerA = newBroker("broker-a");
        RuntimeBrokerHttpControllerTestFixture serverA = newHttpServer(brokerA);
        HttpResponse<String> acquired = postBroker(serverA, "/tool-sessions:acquire", Map.of(
                "protocolVersion", 1,
                "requestId", "acq-1",
                "harnessSessionId", harnessSessionId,
                "runtimeSessionId", runtimeSessionId,
                "turnKind", "bootstrap"));
        assertThat(acquired.statusCode()).isEqualTo(200);
        var binding = bindingRepo.findActive(new com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest(
                scope, null, "static"));
        seedBackgroundRun(binding.getBindingId(), binding.getGeneration(), "call-xtenant");

        serverA.close();
        brokerA.close();
        openServers.clear();
        openServices.clear();
        RuntimeBrokerService brokerC = newBroker("broker-c");
        acquireWriter();

        // A mismatched caller tenant on the empty-registry Broker must 404
        // before adoption: no binding recovery, no control RPC, no settlement.
        // レジストリが空の Broker で呼び出し側のテナントが一致しなければ、引き継ぎ前に 404 を返す。
        // バインディング回復、制御 RPC、結果の確定はいずれも行わない。
        assertThatThrownBy(() -> brokerC.stopBackgroundProcess(
                "other-tenant", harnessSessionId, "call-xtenant")
                .toCompletableFuture().join())
                .isInstanceOf(java.util.concurrent.CompletionException.class)
                .hasCauseInstanceOf(com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException.class);
        assertThat(executionRepo.findByExecutionCallId("call-xtenant:process").isTerminal()).isFalse();
    }

    // 【補足】リースを使えない（isUsable=false）レプリカ blind が先に走査しても pull 担当を抱え込まず、
    // 使えるレプリカ owner が出力を stage できることを確認する（担当の取りっぱなしで出力が滞る不具合の防止）。
    @Test
    void aReplicaThatCannotUseTheLeaseLeavesThePullToOneThatCan() throws Exception {
        RuntimeBrokerService owner = newBroker("broker-owner");
        RuntimeBrokerHttpControllerTestFixture server = newHttpServer(owner);
        RuntimeBrokerService blind = newBroker("broker-blind", false);
        // Scan by hand only, the blind replica first.
        // 自動走査を止めて手動でのみ走査し、状態を把握していないレプリカから始める。
        // 【補足】走査間隔を 1 時間にして自動走査を事実上止め、runObservationScanOnce() の手動呼び出しだけで順序を制御する。
        // blind は「リースを使えない」レプリカを指す。
        for (RuntimeBrokerService broker : List.of(owner, blind)) {
            broker.configureStageStore(stageStore, Duration.ofSeconds(30), Duration.ofHours(1), 50, 100L);
        }
        HttpResponse<String> acquired = postBroker(server, "/tool-sessions:acquire", Map.of(
                "protocolVersion", 1,
                "requestId", "acq-1",
                "harnessSessionId", harnessSessionId,
                "runtimeSessionId", runtimeSessionId,
                "turnKind", "bootstrap"));
        assertThat(acquired.statusCode()).isEqualTo(200);
        var binding = bindingRepo.findActive(new com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest(
                scope, null, "static"));
        seedBackgroundRun(binding.getBindingId(), binding.getGeneration(), "call-1");
        workerOutbox.add(outputEntry("call-1", 1L, "seg-1", "page-1", "man-1", "bg-out\n"));
        workerAttached.set(false);

        blind.runObservationScanOnce().toCompletableFuture().join();
        owner.runObservationScanOnce().toCompletableFuture().join();
        waitUntil(() -> stageStore.highestStagedSequence("call-1") == 1L);
    }

    private RuntimeBrokerService newBroker(String ownerId) {
        return newBroker(ownerId, true);
    }

    // 【補足】ワーカー役 HTTP サーバーを指す固定リースで Broker（RuntimeBrokerService）を作る。
    // leaseUsable=false のときは、isUsable() だけ false を返す provisioner に差し替える（匿名クラスで委譲＋上書き）。
    // HarnessSessionResolver はどの ID に対しても固定のスコープとテナントを返すスタブ。
    // configureStageStore の引数は (stage ストア, pull 担当の claim リース 30 秒, 自動走査間隔 200ms,
// ロングポーリング待ち時間 50ms, アタッチ中のクールダウン 100ms)。テストを速く進めるため短い値にしている。
    private RuntimeBrokerService newBroker(String ownerId, boolean leaseUsable) {
        URI workerUri = URI.create("http://127.0.0.1:" + workerServer.getAddress().getPort()); // 【補足】テスト内のワーカー役 HTTP サーバーの実ポートを指す
        RuntimeLease staticLease = new RuntimeLease("inst-1", workerUri, WORKER_TOKEN, "lease-1", 1L);
        StaticRuntimeProvisioner staticProvisioner = new StaticRuntimeProvisioner(staticLease);
        RuntimeProvisioner provisioner = leaseUsable ? staticProvisioner : new RuntimeProvisioner() {
            @Override
            public CompletionStage<RuntimeLease> provision(
                    com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest request) {
                return staticProvisioner.provision(request);
            }

            @Override
            public String kind() {
                return staticProvisioner.kind();
            }

            @Override
            public boolean isUsable(RuntimeLease lease) {
                return false;
            }
        };
        HttpRuntimeTransport httpTransport = new HttpRuntimeTransport(httpClient);
        RuntimeTransport transport = new ForwardingV3Transport(httpTransport);
        HarnessSessionResolver resolver = new HarnessSessionResolver() {
            @Override
            public CompletionStage<RuntimeScope> resolve(String id) {
                return CompletableFuture.completedFuture(scope);
            }

            @Override
            public CompletionStage<String> resolveTenant(String id) {
                return CompletableFuture.completedFuture(TENANT);
            }
        };
        RuntimeBrokerService service = new RuntimeBrokerService(
                resolver,
                provisioner,
                transport,
                bindingRepo,
                runtimeSessionRepo,
                executionRepo,
                ownerId,
                Duration.ofMinutes(1),
                Duration.ofMinutes(1),
                null);
        service.configureStageStore(
                stageStore, Duration.ofSeconds(30), Duration.ofMillis(200), 50, 100L);
        openServices.add(service);
        return service;
    }

    private RuntimeBrokerHttpControllerTestFixture newHttpServer(RuntimeBrokerService service) throws Exception {
        RuntimeBrokerHttpControllerTestFixture server = new RuntimeBrokerHttpControllerTestFixture(
                BROKER_SECRET, service);
        server.start();
        openServers.add(server);
        return server;
    }

    // 【補足】Broker の HTTP API に Bearer 認証付きで JSON を POST するヘルパー。
    private HttpResponse<String> postBroker(
            RuntimeBrokerHttpControllerTestFixture server,
            String path,
            Map<String, Object> body) throws Exception {
        URI uri = server.getBaseUri().resolve(
                RuntimeBrokerHttpControllerTestFixture.ROUTE_PREFIX + path);
        HttpRequest req = HttpRequest.newBuilder(uri)
                .header("Authorization", "Bearer " + BROKER_SECRET)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.toJSONString(body)))
                .build();
        return httpClient.send(req, HttpResponse.BodyHandlers.ofString());
    }

    // 【補足】ワーカー（runtime）を模した HTTP サーバーを起動する（JDK 内蔵の com.sun.net.httpserver を使用、ポート 0 で空きポート自動割当）。
    // 認証ヘッダー（Bearer トークン、リース ID、エポック）を確認したうえで、パスごとに応答する:
    //   - /v1/sessions: セッション取得 / v3/publisher: publisher のアタッチ（observedRuns に受領済み位置を返す）
    //   - PUBLISHER_DETACH_PATH: デタッチ / v1/sessions/control: プロセス制御（常に exitCode 0 で終了済みと返す）
    //   - OBSERVATION_PULL_PATH: pull 要求。ackThrough 以下のエントリを outbox から削除し、
    //     アタッチ中なら status=attached で空、デタッチ中なら afterSeq より後のエントリを status=held で返す。
    //     終端エントリを含むか outbox が空なら closed=true。
    private void startWorkerServer() throws IOException {
        workerServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        workerServer.createContext("/", exchange -> {
            if (!("Bearer " + WORKER_TOKEN).equals(exchange.getRequestHeaders().getFirst("Authorization"))
                    || !"lease-1".equals(exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"))
                    || !"1".equals(exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"))) {
                replyJson(exchange, 401, Map.of("code", "unauthorized"));
                return;
            }
            String path = exchange.getRequestURI().getPath();
            String rawBody = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            Map<String, Object> body = rawBody.isEmpty() ? Map.of() : JSON.parseObject(rawBody);

            if ("/internal/managed-runtime/v1/sessions".equals(path)) {
                replyJson(exchange, 200, Map.of(
                        "protocolVersion", 1,
                        "harnessSessionId", body.get("harnessSessionId"),
                        "runtimeSessionId", body.get("runtimeSessionId"),
                        "turnKind", body.get("turnKind")));
                return;
            }
            if ("/internal/managed-runtime/v3/publisher".equals(path)) {
                workerAttached.set(true);
                replyJson(exchange, 200, Map.of(
                        "protocolVersion", 3,
                        "toolResult", "managed-tool-result/1",
                        "sessionId", body.get("sessionId"),
                        "installed", true,
                        "observation", true,
                        "observedRuns", Map.of("call-1", workerAckedThrough.get())));
                return;
            }
            if (ManagedContextProtocol.PUBLISHER_DETACH_PATH.equals(path)) {
                workerAttached.set(false);
                replyJson(exchange, 200, Map.of(
                        "protocolVersion", 3,
                        "toolResult", "managed-tool-result/1",
                        "sessionId", body.get("sessionId"),
                        "detached", true));
                return;
            }
            if (ManagedContextProtocol.OBSERVATION_PULL_PATH.equals(path)) {
                long afterSeq = ((Number) body.get("afterSeq")).longValue();
                long ackThrough = body.get("ackThrough") instanceof Number n ? n.longValue() : 0L;
                if (ackThrough > 0) {
                    observedAckThroughs.add(ackThrough);
                    workerAckedThrough.updateAndGet(prev -> Math.max(prev, ackThrough));
                    workerOutbox.removeIf(item -> ((Number) item.get("deliverySeq")).longValue() <= ackThrough);
                }
                if (workerAttached.get()) {
                    replyJson(exchange, 200, Map.of(
                            "protocolVersion", 3,
                            "toolResult", "managed-tool-result/1",
                            "executionCallId", body.get("executionCallId"),
                            "status", "attached",
                            "ackedThrough", workerAckedThrough.get(),
                            "closed", false,
                            "entries", List.of()));
                    return;
                }
                List<Map<String, Object>> batch = workerOutbox.stream()
                        .filter(item -> ((Number) item.get("deliverySeq")).longValue() > afterSeq)
                        .toList();
                boolean hasTerminal = batch.stream().anyMatch(item -> "terminal".equals(item.get("kind")));
                replyJson(exchange, 200, Map.of(
                        "protocolVersion", 3,
                        "toolResult", "managed-tool-result/1",
                        "executionCallId", body.get("executionCallId"),
                        "status", "held",
                        "ackedThrough", workerAckedThrough.get(),
                        "closed", hasTerminal || workerOutbox.isEmpty(),
                        "entries", batch));
                return;
            }
            if ("/internal/managed-runtime/v1/sessions/control".equals(path)) {
                replyJson(exchange, 200, Map.of(
                        "protocolVersion", 1,
                        "result", Map.of(
                                "state", "exited",
                                "evidence", Map.of("exitCode", 0))));
                return;
            }
            replyJson(exchange, 404, Map.of("code", "not_found", "path", path));
        });
        workerServer.start();
    }

    private static void replyJson(HttpExchange exchange, int status, Map<String, Object> payload) throws IOException {
        byte[] bytes = JSON.toJSONString(payload).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }

    // 【補足】バックグラウンド実行のレコードを 2 つ作る:
    //   1. 呼び出し本体（callId）: 受付後すぐに success で確定（ツール呼び出し自体は「起動した」で完了する）
    //   2. プロセス本体（callId + ":process"）: PREPARED のまま残し、出力の pull と最終確定を待つ状態にする
    // processOf / dispatchMode=background_v3_process が「これはバックグラウンドプロセスの実行である」ことを示す。
    private void seedBackgroundRun(String bindingId, long generation, String callId) {
        String digest = "sha256:" + "2".repeat(64);
        Map<String, Object> invRef = Map.of(
                "sessionId", runtimeSessionId,
                "promptId", "turn-1",
                "callId", callId,
                "argsDigest", digest,
                "runtimeProtocol", 3);
        ToolExecutionRecord inv = new ToolExecutionRecord(
                callId, "idem-" + callId, bindingId, generation, harnessSessionId, runtimeSessionId,
                "turn-1", callId, digest, invRef, ToolExecutionRecord.State.PREPARED, null, null,
                0L, false, null, null, 0L, 0L, null);
        ToolExecutionRecord admittedInv = bindingRepo.admitExecution(runtimeSessionRepo, executionRepo, inv);
        executionRepo.settlePrepared(
                admittedInv,
                Map.of("executionStatus", "success", "responseParts", List.of()),
                Instant.now());

        Map<String, Object> procRef = Map.of(
                "sessionId", runtimeSessionId,
                "promptId", "turn-1",
                "callId", callId + "-proc",
                "argsDigest", digest,
                "processOf", callId,
                "dispatchMode", "background_v3_process");
        ToolExecutionRecord proc = new ToolExecutionRecord(
                callId + ":process", "idem-" + callId + "-proc", bindingId, generation,
                harnessSessionId, runtimeSessionId, "turn-1", callId + "-proc", digest, procRef,
                ToolExecutionRecord.State.PREPARED, null, null,
                0L, false, null, null, 0L, 0L, null);
        bindingRepo.admitExecution(runtimeSessionRepo, executionRepo, proc);
    }

    // 【補足】セッションストアの書き込み権（writer lease）を取得し、世代番号（writerGeneration）を保存する。
    // 再起動シナリオでは取り直して世代を進める。
    private void acquireWriter() {
        writerGeneration = tx.execute(status -> sessionStore.acquireWriter(
                TENANT, harnessSessionId, WRITER_TOKEN,
                new AcquireWriterRequest(WORKSPACE, "writer", 60_000L))).writerGeneration();
    }

    // 【補足】書き込み権を封印（seal）する = ハーネスが休止状態に入ったことを表す。WakeStamp は起床予定の情報。
    private void sealWriter() {
        tx.execute(status -> sessionStore.sealWriter(
                TENANT, harnessSessionId, WRITER_TOKEN,
                new SealWriterRequest(WORKSPACE, "writer", writerGeneration,
                        new WakeStamp(1, false, System.currentTimeMillis() + 3_600_000L))));
    }

    // 【補足】セッション作成（genesis）トランザクションをコミットする。records の SHA-256 をダイジェストとして付ける。
    private void commitGenesis() throws Exception {
        String records = "{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n";
        String digest = DigestUtils.sha256Hex(records.getBytes(StandardCharsets.UTF_8));
        var node = MAPPER.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", "writer")
                .put("writerGeneration", writerGeneration)
                .put("expectedJournalRevision", 0)
                .put("expectedCommittedSequence", 0)
                .put("transactionId", "genesis")
                .put("operation", "session.create")
                .put("commandId", "genesis")
                .put("contentDigest", digest)
                .put("firstSequence", 0)
                .put("lastSequence", 0)
                .put("eventCount", 0)
                .put("activationEpoch", 0)
                .put("recordCount", 2)
                .put("recordDigest", digest)
                .put("recordBytesBase64", Base64.getEncoder().encodeToString(records.getBytes(StandardCharsets.UTF_8)));
        var req = MAPPER.treeToValue(node, CommitTransactionRequest.class);
        tx.execute(status -> sessionStore.commit(TENANT, harnessSessionId, WRITER_TOKEN, req));
    }

    // 【補足】非同期処理の完了を最大 5 秒、25ms 間隔でポーリングして待つ。期限切れなら最後に assert で失敗させる。
    private static void waitUntil(java.util.function.BooleanSupplier condition) throws InterruptedException {
        long deadline = System.currentTimeMillis() + 5_000L;
        while (System.currentTimeMillis() < deadline) {
            if (condition.getAsBoolean()) {
                return;
            }
            Thread.sleep(25L);
        }
        assertThat(condition.getAsBoolean()).isTrue();
    }

    // 【補足】ワーカー outbox の「出力」エントリを作る。出力本文（content）・ページ・マニフェストの 3 リソースと、
    // マニフェストへの参照（manifestRef）を持つ。deliverySeq は配信順のシーケンス番号。
    private static Map<String, Object> outputEntry(
            String callId, long seq, String segId, String pageId, String manId, String content) {
        byte[] segBytes = content.getBytes(StandardCharsets.UTF_8);
        byte[] pageBytes = ("{\"page\":\"" + pageId + "\"}").getBytes(StandardCharsets.UTF_8);
        byte[] manBytes = ("{\"manifest\":\"" + manId + "\",\"revision\":" + seq + "}")
                .getBytes(StandardCharsets.UTF_8);
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("schemaVersion", 1);
        entry.put("kind", "output");
        entry.put("executionCallId", callId);
        entry.put("deliverySeq", seq);
        entry.put("manifestRef", ref(manId, "managed-tool-result-manifest", manBytes));
        entry.put("manifestRevision", seq);
        entry.put("resources", List.of(
                resource(segId, "managed-tool-result-content", segBytes),
                resource(pageId, "managed-tool-result-page", pageBytes),
                resource(manId, "managed-tool-result-manifest", manBytes)));
        return entry;
    }

    // 【補足】ワーカー outbox の「終端」エントリ（プロセス終了、exitCode 0、success）を作る。
    private static Map<String, Object> terminalEntry(String callId, long seq, String manId) {
        byte[] manBytes = ("{\"manifest\":\"" + manId + "\",\"sealed\":true}").getBytes(StandardCharsets.UTF_8);
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("schemaVersion", 1);
        entry.put("kind", "terminal");
        entry.put("executionCallId", callId);
        entry.put("deliverySeq", seq);
        entry.put("outcome", "exited");
        entry.put("executionStatus", "success");
        entry.put("stopRequested", false);
        entry.put("evidence", Map.of("exitCode", 0));
        entry.put("manifestRef", ref(manId, "managed-tool-result-manifest", manBytes));
        entry.put("envelope", Map.of("protocol", "managed-tool-result/1"));
        entry.put("resources", List.of(resource(manId, "managed-tool-result-manifest", manBytes)));
        return entry;
    }

    // 【補足】リソース参照（ID・種類・長さ・SHA-256）を作る。resource() は参照に Base64 本文を付けたもの。
    private static Map<String, Object> ref(String id, String kind, byte[] bytes) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("resourceId", id);
        map.put("kind", kind);
        map.put("schemaVersion", 1);
        map.put("byteLength", (long) bytes.length);
        map.put("digest", DigestUtils.sha256Hex(bytes));
        return map;
    }

    private static Map<String, Object> resource(String id, String kind, byte[] bytes) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("ref", ref(id, kind, bytes));
        map.put("bytesBase64", Base64.getEncoder().encodeToString(bytes));
        return map;
    }

    // 【補足】本物の HttpRuntimeTransport に委譲しつつ、一部を差し替えるトランスポート。
    // acquire と control はワーカーへ送らずに即成功を返し、installPublisher は v3 プロトコル版（installPublisherV3）に振り向ける。
    // pull / detach / execute / cancel / release はそのまま HTTP でワーカー役サーバーへ送る。
    private static final class ForwardingV3Transport implements RuntimeTransport {
        private final HttpRuntimeTransport delegate;

        private ForwardingV3Transport(HttpRuntimeTransport delegate) {
            this.delegate = delegate;
        }

        @Override
        public CompletionStage<Void> acquire(
                RuntimeLease lease, RuntimeSession session) {
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            return delegate.release(lease, session);
        }

        @Override
        public CompletionStage<Map<String, Object>> installPublisher(
                RuntimeLease lease,
                RuntimeSession session,
                Map<String, Object> publisher,
                Long writerGeneration) {
            return delegate.installPublisherV3(lease, session, publisher, writerGeneration);
        }

        @Override
        public CompletionStage<Void> detachPublisher(
                RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
            return delegate.detachPublisher(lease, session, writerGeneration);
        }

        @Override
        public CompletionStage<Map<String, Object>> pullObservations(
                RuntimeLease lease,
                String executionCallId,
                long afterSeq,
                long ackThrough,
                int waitMs,
                int maxEntries) {
            return delegate.pullObservations(
                    lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
        }

        @Override
        public CompletionStage<Object> control(
                RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
            return CompletableFuture.completedFuture(
                    Map.of("state", "exited", "evidence", Map.of("exitCode", 0)));
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(
                RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return delegate.execute(lease, session, reference);
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(
                RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
            return delegate.cancel(lease, session, reference);
        }
    }
}
