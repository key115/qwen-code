package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpServer;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiFilesProtocol;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: CSI ワークスペースの「端から端まで（end-to-end）」の結合テスト（IT = Integration Test）。
// 実際の MySQL（IsolatedManagedSchemaMySqlTestDatabase が用意する隔離スキーマ）、Java の Runtime Broker HTTP サーバー、
// そして Node.js で動く本物の TypeScript CSI ワーカー（packages/cli/dist の managed-csi-file-worker.js）をつなぎ、
// ワーカーがツール（ファイル操作）を実行し、結果をセッションジャーナルに記録し、会話を継続できるかを検証する。
// 【補足】構成（登場人物）:
//   - broker: RuntimeBrokerHttpServer（本番と同じ Broker。ネイティブ読み出し・退役 API を提供）
//   - adapter: このテスト内で立てる HTTP サーバー。Node 側からの「/fixture:*」（テスト用の操作）と
//     「/internal/managed-session-store/v1/sessions/...」（セッションストア API）を受け、Java のストアへ中継する
//   - Node プロセス: src/test/resources/csi-sql-worker-acceptance.mjs（必要なら csi-hosted-file-turns.mjs も）を実行し、
//     結果を result.json に書く
//   - provisioner はモック。Kubernetes の Pod 作成は行わず、配置（placement）情報だけをフィクスチャで与える
// 【補足】実行前に npm run build が必要（ワーカーの JS が無いと最初の assert で止まる）。明示的に呼ぶ検証ゲートで、
// 通常の CI では実行されない。このディレクトリ自体もビルド/CI 対象外の保管用ソース（README.md 参照）。
// 【補足】acceptance() は package-private の static で、WorkspaceCsiHostedFilesTest からも呼ばれる。
/** Real MySQL/native HTTP/file chain; placement and mount provenance are explicit fixtures. （実際の MySQL、ネイティブ HTTP、ファイルをつないで検証する。配置とマウントの出所はテストデータで明示する。） */
class WorkspaceCsiSqlWorkerMySqlIT {
    private static final ObjectMapper JSON = new ObjectMapper().findAndRegisterModules()
            .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
    @TempDir
    Path directory;

    // 【補足】以下の @Test は、同じ acceptance() をフラグ違いで実行するシナリオ群:
    //   - hostedProducer: false = SQL 権限付与だけで元のワーカーを動かす / true = ホスト型プロデューサーがファイル操作と最終出力を行う
    //   - coldRecovery: 途中で書き手を止め、別の書き手が「コールド（停止状態から）」に引き継いで回復するか
    //   - recoveryCut: どの時点で切断するか（receipt_complete / missing_receipt / final_output）
    //   - isolation: トランザクション分離レベル（READ COMMITTED / REPEATABLE READ）を指定して書き手競合を試す
    //   - retirement: 最後に CSI 退役を行い、アプリケーションを DRAINED まで進める
    @Test
    void sqlGrantExecutesOriginalWorkerAndContinuesWithRetainedHistory() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, false);
        }
    }

    @Test
    void hostedProducerExecutesFilesAndCommitsFinalOutputBeforeConsumption() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true);
        }
    }

    @Test
    void hostedProducerRecoversOriginalReceiptsWithoutRepeatingFileEffects() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true, true);
        }
    }

    @Test
    void hostedProducerRecoversMissingSettledReceiptWithoutRepeatingFileEffects() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true, true, "missing_receipt");
        }
    }

    @Test
    void hostedProducerConsumesCommittedFinalOutputWithoutAnotherModelRequest() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true, true, "final_output");
        }
    }

    // 【補足】コールド回復時に 2 つの書き手が同時に取得を試みても、勝者（installed）は 1 つだけであることを
    // 分離レベル別に確認する（ColdContention クラスで競合を意図的に作る）。
    @Test
    void coldWriterContentionAtReadCommittedHasOneInstalledWinner() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true, true, "receipt_complete", Connection.TRANSACTION_READ_COMMITTED);
        }
    }

    @Test
    void coldWriterContentionAtWarmedRepeatableReadHasOneInstalledWinner() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true, true, "receipt_complete", Connection.TRANSACTION_REPEATABLE_READ);
        }
    }

    @Test
    void originalHostedProducerDrainsApplicationWithoutReleasingItsBindingOrHolder() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            acceptance(database.source(), directory, true, false, true);
        }
    }

    // 【補足】acceptance のオーバーロード群は、省略された引数に既定値（coldRecovery=false、recoveryCut="receipt_complete"、
    // isolation=0（既定のまま）、retirement=false）を補って最後の本体を呼ぶだけ。
    static void acceptance(DataSource source, Path directory, boolean hostedProducer) throws Exception {
        acceptance(source, directory, hostedProducer, false);
    }

    static void acceptance(DataSource source, Path directory, boolean hostedProducer, boolean coldRecovery) throws Exception {
        acceptance(source, directory, hostedProducer, coldRecovery, "receipt_complete");
    }

    static void acceptance(DataSource source, Path directory, boolean hostedProducer, boolean coldRecovery,
            String recoveryCut) throws Exception {
        acceptance(source, directory, hostedProducer, coldRecovery, recoveryCut, 0);
    }

    static void acceptance(DataSource source, Path directory, boolean hostedProducer, boolean coldRecovery,
            String recoveryCut, int isolation) throws Exception {
        acceptance(source, directory, hostedProducer, coldRecovery, recoveryCut, isolation, false);
    }

    private static void acceptance(DataSource source, Path directory, boolean hostedProducer, boolean coldRecovery, boolean retirement) throws Exception {
        acceptance(source, directory, hostedProducer, coldRecovery, "receipt_complete", 0, retirement);
    }

    // 【補足】本体の流れ:
    //   1. ワーカーのビルド成果物を確認し、Flyway で本番スキーマを MySQL に適用
    //   2. CSI 登録 → 構築用フィクスチャでセッションとプロビジョニング要求を作成 → バインディング作成・予約 → 操作リース解放
    //   3. 本番と同じ配線でジャーナル（セッションストア）、アプリケーション（退役制御）、Runtime アクセスを組み立てる
    //   4. HttpClient をモックし、ワーカーの Pod IP（10.4.0.8:43190）宛ての通信をローカルのワーカーへ付け替える
    //   5. Broker と adapter を起動し、Node のプロデューサースクリプトを子プロセスで実行（最大 120 秒）
    //   6. result.json と DB の状態（ジャーナル、ツール実行、書き手世代、退役状態、テーブル数など）を検証
    //   7. finally で子プロセス・サーバー・スレッドプール・HttpClient を確実に停止
    private static void acceptance(DataSource source, Path directory, boolean hostedProducer, boolean coldRecovery,
            String recoveryCut, int isolation, boolean retirement) throws Exception {
        Path root = VerificationFixtures.repositoryRoot().toRealPath();
        assertThat(Files.isRegularFile(root.resolve("packages/cli/dist/src/serve/managed-csi-file-worker.js")))
                .as("Run npm run build before this explicitly invoked integration gate").isTrue();
        Flyway.configure().dataSource(source).locations("classpath:db/managed-schema").load().migrate();
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var transaction = new TransactionTemplate(manager);
        transaction.setTimeout(10);
        if (isolation != 0) {
            transaction.setIsolationLevel(isolation);
        }
        var cold = new ColdContention(source, manager, isolation);
        var registration = new WorkspaceCsiRegistration("tenant", "storage", "owned-cluster", "owned-runtime",
                "pvc", "pvc-uid", "pv", "pv-uid", "diskplugin.csi.alibabacloud.com", "volume", "backend",
                "owned-serial", "/workspace", 1);
        var storage = new WorkspaceCsiReservationStore(jdbc, manager, JSON);
        storage.register(registration);
        var request = WorkspaceCsiRuntimeConstructionFixture.create(source, registration);
        String sessionId = request.getIsolationKey();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("owned", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source, bindings);
        var initial = bindings.findOrCreate(request);
        var binding = bindings.claimOperation(initial.getBindingId(), "owned-test", Duration.ofMinutes(5));
        var reserved = storage.reserve(registration, bindings, binding, UUID.randomUUID().toString());
        bindings.releaseOperation(binding.getBindingId(), "owned-test", binding.getOperationGeneration());
        var properties = new ManagedAgentProperties();
        properties.setAgentRevision("construction-fixture/1");
        // Wired as in production, so the receipt commits below reach the capture guard.
        // 本番と同じ接続関係を使い、以下の受領記録のコミットが記録用のガードに届くようにする。
        var toolResults = new JdbcManagedToolResultStore(jdbc, manager,
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON,
                        java.time.Clock.systemUTC(), ignored -> {}, new JdbcManagedWorkspaceRegistry(jdbc), properties,
                        new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules()));
        var journal = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc,
                new JdbcManagedExtensionRecordStore(jdbc), null, null, null, null, toolResults, null,
                com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy.unbound(), bindings);
        var endpoint = new AtomicReference<URI>();
        var actualClient = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        var mappedClient = mock(HttpClient.class);
        when(mappedClient.followRedirects()).thenReturn(HttpClient.Redirect.NEVER);
        // Only the destination changes; production transport serializes and verifies every wire envelope.
        // 変更するのは送信先だけである。通信上の各エンベロープは
        // 本番のトランスポートが直列化して検証する。
        doAnswer(call -> {
            HttpRequest original = call.getArgument(0);
            assertThat(original.uri().getHost()).isEqualTo("10.4.0.8");
            assertThat(original.uri().getPort()).isEqualTo(43190);
            URI target = endpoint.get();
            assertThat(target).isNotNull();
            var mapped = HttpRequest.newBuilder(target.resolve(original.uri().getRawPath()))
                    .method(original.method(), original.bodyPublisher().orElseThrow());
            original.timeout().ifPresent(mapped::timeout);
            original.headers().map().forEach((key, values) -> values.forEach(value -> mapped.header(key, value)));
            return actualClient.sendAsync(mapped.build(), call.getArgument(1));
        }).when(mappedClient).sendAsync(any(HttpRequest.class), any());
        var application = new WorkspaceCsiApplicationStore(jdbc, manager, journal, bindings, sessions, new HttpRuntimeTransport(mappedClient), null);
        var access = new WorkspaceCsiRuntimeAccess(jdbc, manager, JSON, properties, registration,
                sessionId, request.requestKey(), bindings, sessions, new HttpRuntimeTransport(mappedClient), new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(), null);
        // 【補足】プロビジョナー（Kubernetes に Pod を作る部品）はモック化する。ensureResource は /fixture:setup で
        // 設定された配置ハンドルを返し、provision はそのハンドルからリースを組み立てて返すだけ。
        var provisioner = mock(RuntimeProvisioner.class);
        var placement = new AtomicReference<RuntimeResourceHandle>();
        when(provisioner.kind()).thenReturn("kubernetes-workspace");
        when(provisioner.createRequest(any(), any(), any())).thenReturn(request);
        doAnswer(call -> CompletableFuture.completedFuture(placement.get()))
                .when(provisioner).ensureResource(any(), any(), any());
        doAnswer(call -> CompletableFuture.completedFuture(WorkspaceCsiRuntimeIdentity.lease(binding.getProvisionSeed(),
                WorkspaceCsiRuntimeIdentity.map(placement.get().getValue().get("placement")))))
                .when(provisioner).provision(any(), any());
        when(provisioner.confirm(any(), any())).thenReturn(CompletableFuture.completedFuture(null));
        when(provisioner.isUsable(any())).thenReturn(true);
        var nativeReads = new AtomicInteger();
        String operatorToken = UUID.randomUUID().toString();
        try (var service = new RuntimeBrokerService(access, provisioner, access, bindings, sessions, executions,
                "owned-broker", Duration.ofSeconds(30), Duration.ofSeconds(30));
                var broker = new RuntimeBrokerHttpServer(new InetSocketAddress("127.0.0.1", 0), operatorToken,
                        service, false, (token, body) -> {
                            nativeReads.incrementAndGet();
                            return access.readNative(token, body);
                        })) {
            broker.registerCsiApplicationAuthority("tenant", sessionId,
                    (token, body) -> application.workerAuthority("tenant", sessionId, token, body));
            broker.start();
            var adapter = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            var executor = Executors.newCachedThreadPool();
            adapter.setExecutor(executor);
            // 【補足】adapter の振り分け:
            //   - "/fixture:*": テスト用の操作（Bearer にオペレーター用トークン必須）
            //       setup=配置ハンドルとブートを作る、worker=ワーカーの実 URL を登録、inspect=ツール実行の状態を返す、
            //       retire=退役開始、leases=書き手リースと DB 時刻、image=DB 全体のスナップショット、
            //       cold-arm / cold-release=書き手競合の準備と解放、publication=公開用の書き手ロック、
            //       cold-refusals=SQL 上の証拠を 4 通りに壊して書き手取得が 409 で拒否され DB が変わらないことの確認
            //   - それ以外: セッションストア API（書き手の取得/更新/封印、トランザクションのコミット、復元、一覧、
            //     リソース読み出し、CSI 退役の状態/コマンド）を Java のストアに中継する
            // 例外は種類ごとに HTTP エラー（Broker 例外=そのステータス、API 例外=そのステータス、その他=500）に変換する。
            adapter.createContext("/", exchange -> {
                try {
                    String route = exchange.getRequestURI().getPath();
                    String raw = new String(exchange.getRequestBody().readNBytes(8 * 1024 * 1024 + 1),
                            StandardCharsets.UTF_8);
                    if (route.startsWith("/fixture:")) {
                        assertThat(exchange.getRequestHeaders().getFirst("Authorization"))
                                .isEqualTo("Bearer " + operatorToken);
                        Map<String, Object> body = JSON.readValue(raw, JSON.getTypeFactory()
                                .constructMapType(Map.class, String.class, Object.class));
                        Object response = switch (route) {
                            case "/fixture:setup" -> {
                                var handle = identity(binding, registration, reserved, broker.getBaseUri(),
                                        WorkspaceCsiRuntimeIdentity.map(body.get("mount")), retirement);
                                assertThat(placement.compareAndSet(null, handle)).isTrue();
                                yield Map.of("boot", WorkspaceCsiRuntimeIdentity.boot(request, binding.getProvisionSeed(), handle),
                                        "pod", WorkspaceCsiRuntimeIdentity.pod(WorkspaceCsiRuntimeIdentity.map(handle.getValue().get("placement"))));
                            }
                            case "/fixture:worker" -> {
                                URI uri = URI.create((String) body.get("url"));
                                assertThat(uri.getHost()).isEqualTo("127.0.0.1");
                                assertThat(uri.getPort()).isPositive();
                                assertThat(endpoint.compareAndSet(null, uri)).isTrue();
                                yield Map.of("mapped", true);
                            }
                            case "/fixture:inspect" -> Map.of("executions", jdbc.queryForList(
                                    "SELECT execution_call_id, execution_state, result_json, native_authorization_json FROM ma_tool_execution"
                                            + " ORDER BY execution_call_id"),
                                    "activationRevision", jdbc.queryForObject(
                                            "SELECT first_activation_journal_revision FROM ma_runtime_binding", Long.class),
                                    "nativeReads", nativeReads.get());
                            case "/fixture:retire" -> {
                                var claimed = bindings.claimOperation(initial.getBindingId(), "owned-retire", Duration.ofMinutes(5));
                                var intent = storage.beginRetirement(registration, bindings, claimed, storage.inspect(registration), UUID.randomUUID().toString());
                                yield Map.of("retirementId", intent.operationId());
                            }
                            case "/fixture:leases" -> jdbc.queryForObject("SELECT writer_lease_until, activation_expires_at, "
                                    + com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime.SQL_NOW
                                    + " FROM ma_session_head WHERE head_kind = 'MANAGED_SESSION'", (row, number) ->
                                            Map.of("writerLeaseUntil", row.getLong(1), "activationExpiresAt", row.getLong(2),
                                                    "databaseNow", row.getLong(3)));
                            case "/fixture:image" -> databaseImage(source, jdbc);
                            case "/fixture:cold-arm" -> cold.arm(((List<?>) body.get("writers")).stream().map(String.class::cast).toList());
                            case "/fixture:cold-release" -> cold.release();
                            case "/fixture:publication" -> transaction.execute(status -> {
                                var writer = journal.lockPublicationWriter("tenant", "workspace", sessionId,
                                        (String) body.get("writerId"), ((Number) body.get("writerGeneration")).longValue(),
                                        (String) body.get("writerToken"));
                                return Map.of("generation", writer.activationEpoch());
                            });
                            case "/fixture:cold-refusals" -> {
                                var before = databaseImage(source, jdbc);
                                String execution = jdbc.queryForObject("SELECT e.execution_call_id FROM ma_tool_execution e"
                                        + " WHERE EXISTS (SELECT 1 FROM ma_session_journal_tx t WHERE t.operation = 'recordToolResult'"
                                        + " AND t.command_id = e.execution_call_id) ORDER BY e.execution_call_id LIMIT 1", String.class);
                                for (String mutation : List.of("execution_state = 'UNKNOWN', result_json = NULL, execution_status = NULL, settled_at = NULL",
                                        "is_cancel_requested = TRUE", "native_authorization_json = NULL",
                                        "execution_status = 'error', result_json = '{\"executionStatus\":\"error\",\"responseParts\":[],\"error\":{\"message\":\"changed\"}}'")) {
                                    transaction.executeWithoutResult(status -> {
                                        jdbc.update("UPDATE ma_tool_execution SET " + mutation + " WHERE execution_call_id = ?", execution);
                                        try {
                                            journal.acquireWriter("tenant", sessionId, (String) body.get("writerToken"),
                                                    new ManagedSessionStoreModels.AcquireWriterRequest("workspace",
                                                            UUID.randomUUID().toString(), 1_000L));
                                            throw new AssertionError("Incomplete original SQL evidence admitted a writer");
                                        } catch (RuntimeBrokerException refusal) {
                                            assertThat(refusal.getStatusCode()).isEqualTo(409);
                                        } finally {
                                            status.setRollbackOnly();
                                        }
                                    });
                                    assertThat(databaseImage(source, jdbc)).isEqualTo(before);
                                }
                                yield Map.of("refusals", 4);
                            }
                            default -> throw new IllegalArgumentException("Unknown owned fixture route");
                        };
                        respond(exchange, 200, response);
                        return;
                    }
                    String prefix = "/internal/managed-session-store/v1/sessions/" + sessionId;
                    assertThat(route).startsWith(prefix + "/");
                    String suffix = route.substring(prefix.length());
                    String token = exchange.getRequestHeaders().getFirst(ManagedSessionStoreModels.WRITER_TOKEN_HEADER);
                    var query = query(exchange);
                    Object response = suffix.startsWith("/csi-retirement")
                            ? suffix.equals("/csi-retirement")
                                ? application.status("tenant", sessionId, query.get("workspaceId"), query.get("retirementId"), token)
                                : application.command("tenant", sessionId, token, suffix.substring("/csi-retirement:".length()), raw.getBytes(StandardCharsets.UTF_8))
                            : suffix.startsWith("/resources/")
                            ? journal.readOwnerResource("tenant", query.get("workspaceId"), sessionId,
                                    suffix.substring("/resources/".length()), token)
                            : transaction.execute(status -> switch (suffix) {
                                case "/writers:acquire" -> cold.acquire(journal, token, sessionId,
                                        read(raw, ManagedSessionStoreModels.AcquireWriterRequest.class));
                                case "/writers:renew" -> journal.renewWriter("tenant", sessionId, token,
                                        read(raw, ManagedSessionStoreModels.RenewWriterRequest.class));
                                case "/writers:seal" -> journal.sealWriter("tenant", sessionId, token,
                                        read(raw, ManagedSessionStoreModels.SealWriterRequest.class));
                                case "/transactions:commit", "/transactions:commit-v2" -> journal.commit("tenant", sessionId,
                                        token, read(raw, ManagedSessionStoreModels.CommitTransactionRequest.class));
                                case "/restore" -> journal.restore("tenant", query.get("workspaceId"), sessionId, token);
                                case "/transactions" -> journal.transactions("tenant", query.get("workspaceId"), sessionId,
                                        token, Long.parseLong(query.get("afterRevision")), Integer.parseInt(query.get("limit")));
                                default -> throw new IllegalArgumentException("Unknown owned Session store route");
                            });
                    if (response instanceof ManagedSessionStoreModels.StoredResource resource) {
                        exchange.getResponseHeaders().set("Cache-Control", "no-store");
                        exchange.getResponseHeaders().set("X-Qwen-Resource-Kind", resource.kind());
                        exchange.getResponseHeaders().set("X-Qwen-Resource-Schema-Version", Integer.toString(resource.schemaVersion()));
                        exchange.getResponseHeaders().set("X-Qwen-Resource-Digest", resource.digest());
                        exchange.getResponseHeaders().set("Content-Type", "application/octet-stream");
                        exchange.sendResponseHeaders(200, resource.bytes().length);
                        exchange.getResponseBody().write(resource.bytes());
                    } else {
                        respond(exchange, 200, response);
                    }
                } catch (RuntimeBrokerException refusal) {
                    try {
                        respond(exchange, refusal.getStatusCode(), Map.of("error", Map.of("code", refusal.getCode(),
                                "message", refusal.getMessage())));
                    } catch (java.io.IOException ignored) {
                        exchange.close();
                    }
                } catch (ManagedAgentException refusal) {
                    try {
                        respond(exchange, refusal.getStatus(), Map.of("error", Map.of("code", refusal.getCode(),
                                "message", refusal.getMessage())));
                    } catch (java.io.IOException ignored) {
                        exchange.close();
                    }
                } catch (Exception | AssertionError failure) {
                    failure.printStackTrace();
                    try {
                        respond(exchange, 500, Map.of("error", Map.of("code", "owned_adapter_failure",
                                "message", failure.toString())));
                    } catch (java.io.IOException ignored) {
                        exchange.close();
                    }
                } finally {
                    exchange.close();
                }
            });
            adapter.start();
            Process child = null;
            try {
                // 【補足】Node プロセスへの入力（input.json）: adapter / broker の URL、オペレーター用トークン、
                // 他人のセッションを装うための ID（foreignOwner*、拒否されることの確認用）、セッションキー、各シナリオのフラグ。
                Path input = directory.resolve("input.json");
                String foreignOwner = UUID.randomUUID().toString();
                var inputBody = new java.util.LinkedHashMap<String, Object>(Map.of("adapter", "http://127.0.0.1:" + adapter.getAddress().getPort(),
                        "broker", broker.getBaseUri().toString(), "operatorToken", operatorToken,
                        "foreignOwnerSessionId", foreignOwner,
                        "foreignOwnerOperationId", UUID.nameUUIDFromBytes(foreignOwner.getBytes(StandardCharsets.UTF_8)).toString(),
                        "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", sessionId),
                        "hostedProducer", hostedProducer,
                        "coldRecovery", coldRecovery,
                        "recoveryCut", recoveryCut,
                        "runtime", Map.of("bindingId", binding.getBindingId(), "generation", Long.toString(binding.getGeneration()))));
                inputBody.put("isolation", isolation);
                inputBody.put("retirement", retirement);
                JSON.writeValue(input.toFile(), inputBody);
                Path producer = directory.resolve("producer.mjs");
                try (var script = WorkspaceCsiSqlWorkerMySqlIT.class.getResourceAsStream("/csi-sql-worker-acceptance.mjs");
                        var declarations = WorkspaceCsiSqlWorkerMySqlIT.class.getResourceAsStream("/csi-native-file-declarations.json")) {
                    assertThat(script).isNotNull();
                    assertThat(declarations).isNotNull();
                    Files.copy(script, producer);
                    Files.copy(declarations, directory.resolve("declarations.json"));
                    if (hostedProducer) {
                        try (var hostedScript = WorkspaceCsiSqlWorkerMySqlIT.class.getResourceAsStream("/csi-hosted-file-turns.mjs")) {
                            assertThat(hostedScript).isNotNull();
                            Files.copy(hostedScript, directory.resolve("csi-hosted-file-turns.mjs"));
                        }
                    }
                }
                child = new ProcessBuilder("node", producer.toString(), input.toString(), directory.toString())
                        .directory(root.toFile()).redirectErrorStream(true).redirectOutput(directory.resolve("node.log").toFile()).start();
                assertThat(child.waitFor(120, TimeUnit.SECONDS)).as("Owned Node chain timed out").isTrue();
                assertThat(child.exitValue()).as(Files.readString(directory.resolve("node.log"))).isZero();
                // 【補足】以下は実行後の検証。共通: 2 ターン完了、SQL 権限付与あり、ワーカー終了、最終ファイル内容 "gamma\n"。
                // hostedProducer では、各ターンの最終出力コミット（hostedModelAttempt、2 イベント）が、そのターンの
                // ツール結果消費（harness:results_consumed:）より前にあり、1 ターン目の消費が 2 ターン目の出力より前にあること
                // （＝出力確定 → 消費 の順序が守られていること）も確認する。
                var result = JSON.readTree(directory.resolve("result.json").toFile());
                assertThat(result.path("completedTurns").asInt()).isEqualTo(2);
                assertThat(result.path("nativeSqlGrant").asBoolean()).isTrue();
                assertThat(result.path("workerClosed").asBoolean()).isTrue();
                assertThat(result.path("finalBytes").asText()).isEqualTo("gamma\n");
                if (hostedProducer) {
                    assertThat(result.path("refusalChecks").asInt()).isPositive();
                    assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                            + " WHERE operation = 'hostedModelAttempt' AND event_count = 2", Integer.class)).isEqualTo(2);
                    var outputRevisions = jdbc.queryForList("SELECT journal_revision FROM ma_session_journal_tx"
                            + " WHERE operation = 'hostedModelAttempt' AND event_count = 2 ORDER BY journal_revision", Long.class);
                    var consumptionRevisions = jdbc.query("SELECT command_id, journal_revision FROM ma_session_journal_tx"
                            + " WHERE operation = 'commitCheckpoint' ORDER BY journal_revision", (row, number) ->
                                    Map.entry(new String(row.getBytes("command_id"), StandardCharsets.UTF_8), row.getLong("journal_revision")))
                            .stream().filter(entry -> entry.getKey().startsWith("harness:results_consumed:"))
                            .map(Map.Entry::getValue).toList();
                    assertThat(consumptionRevisions).hasSize(2);
                    for (int index = 0; index < 2; index++) {
                        assertThat(outputRevisions.get(index)).isLessThan(consumptionRevisions.get(index));
                    }
                    assertThat(consumptionRevisions.get(0)).isLessThan(outputRevisions.get(1));
                    assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session_journal_tx"
                            + " WHERE operation = 'commitFileHistory'", Integer.class)).isEqualTo(7);
                }
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE native_authorization_json IS NOT NULL"
                        + " AND execution_state = 'SETTLED'", Integer.class)).isEqualTo(4);
                // The receipts of those executions were committed through the private CSI
                // lane, which records none for projection. The journal commit component still holds the
                // result store, so the zero below is the capture guard's, not a missing store's.
                // それらの実行の受領記録は、投影用に何も記録しない非公開の CSI 経路でコミットされた。
                // ジャーナルのコミット処理は引き続き結果ストアを保持しているため、以下で確認する
                // ゼロは、ストアが存在しないからではなく、記録用のガードが働いた結果である。
                assertThat(journal).extracting("commits.toolResults").isSameAs(toolResults);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_operation"
                        + " WHERE operation_kind = 'TOOL_RESULT_PROJECTION'", Integer.class)).isZero();
                // 【補足】コールド回復ありなら書き手が 2 回引き継がれて世代 3、なしなら 1 のまま。
                assertThat(jdbc.queryForObject("SELECT writer_generation FROM ma_session_head", Long.class))
                        .isEqualTo(coldRecovery ? 3 : 1);
                assertThat(jdbc.queryForObject("SELECT storage_version FROM ma_session_head", Integer.class)).isEqualTo(4);
                var diagnostics = new JdbcManagedExtensionRecordStore(jdbc).findModelDiagnostics("tenant", sessionId);
                assertThat(diagnostics.statistics()).isNotNull();
                assertThat(diagnostics.statisticsSequence()).isPositive();
                if (coldRecovery) {
                    assertThat(result.path("coldRecovery").asBoolean()).isTrue();
                    assertThat(result.path("coldRefusalChecks").asInt()).isEqualTo(9);
                    assertThat(jdbc.queryForObject("SELECT activation_epoch FROM ma_session_head", Long.class)).isEqualTo(2);
                }
                // 【補足】退役シナリオ: アプリケーションは DRAINED まで進み、ジャーナルヘッドは SEALED、Runtime セッションは RELEASED。
                // ただしバインディングと物理所有は DRAINING のまま、スロットも元のバインディングを指す
                // （アプリケーションの排出だけで、バインディングや保持者は解放しない）。
                if (retirement) {
                    assertThat(result.path("retirement").path("stage").asText()).isEqualTo("DRAINED");
                    assertThat(result.path("retirement").path("progressVersion").asInt()).isEqualTo(4);
                    assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head", String.class)).isEqualTo("SEALED");
                    assertThat(jdbc.queryForObject("SELECT is_wake_scan_pending FROM ma_session_head", Boolean.class)).isFalse();
                    assertThat(jdbc.queryForObject("SELECT binding_state FROM ma_runtime_binding", String.class)).isEqualTo("DRAINING");
                    assertThat(jdbc.queryForObject("SELECT csi_phase FROM ma_storage_owner", String.class)).isEqualTo("DRAINING");
                    assertThat(jdbc.queryForObject("SELECT session_state FROM ma_runtime_session", String.class)).isEqualTo("RELEASED");
                    assertThat(jdbc.queryForObject("SELECT active_binding_id FROM ma_runtime_slot", String.class)).isEqualTo(binding.getBindingId());
                    assertThat(jdbc.queryForObject("SELECT progress_stage FROM ma_operation WHERE operation_kind='CSI_RETIREMENT'", String.class)).isEqualTo("DRAINED");
                }
                assertThat(jdbc.queryForObject("SELECT first_activation_journal_revision FROM ma_runtime_binding", Long.class)).isEqualTo(2);
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE operation = 'CSI_RESOURCE_READ'"
                        + " AND state = 'RETURNED'", Integer.class)).isPositive();
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_request_receipt WHERE operation = 'CSI_RESOURCE_READ'"
                        + " AND state = 'OPEN'", Integer.class))
                        .as(() -> "Unfinished original CSI reads: " + jdbc.queryForList(
                                "SELECT result_json FROM ma_request_receipt WHERE operation = 'CSI_RESOURCE_READ' AND state = 'OPEN'")
                                + "; session heads: " + jdbc.queryForList(
                                "SELECT writer_generation, writer_lease_until, activation_epoch, activation_expires_at, journal_revision FROM ma_session_head"))
                        .isZero();
                assertThat(nativeReads.get()).isGreaterThanOrEqualTo(7);
                // 【補足】スキーマ内のテーブル数が 47 であること（想定外のテーブルが作られていないこと）を確認する。
                // MySQL では JDBC のスキーマ＝カタログ扱いのため、getSchema() が null なら getCatalog() を使う。
                String schema;
                try (var connection = source.getConnection()) {
                    schema = connection.getSchema();
                    if (schema == null) {
                        schema = connection.getCatalog();
                    }
                }
                assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = ?"
                        + " AND table_type = 'BASE TABLE'", Integer.class, schema)).isEqualTo(47);
                verify(provisioner).ensureResource(any(), any(), any());
                verify(provisioner).provision(any(), any());
                // 【補足】システムプロパティ csi.acceptance.evidence が指定されていれば、result.json を証跡として保存する。
                String evidence = System.getProperty("csi.acceptance.evidence");
                if (evidence != null) {
                    Path output = Path.of(evidence);
                    if (hostedProducer) {
                        output = output.resolve("hosted").resolve(schema);
                    }
                    Files.createDirectories(output);
                    Files.copy(directory.resolve("result.json"), output.resolve("result.json"));
                }
            } finally {
                boolean childExited = true;
                if (child != null && child.isAlive()) {
                    child.destroyForcibly();
                    childExited = child.waitFor(10, TimeUnit.SECONDS);
                }
                cold.stop();
                adapter.stop(0);
                executor.shutdownNow();
                boolean executorTerminated = executor.awaitTermination(10, TimeUnit.SECONDS);
                actualClient.shutdownNow();
                boolean clientTerminated = actualClient.awaitTermination(Duration.ofSeconds(10));
                assertThat(childExited).as("node child did not exit after destroyForcibly").isTrue();
                assertThat(executorTerminated).as("adapter executor did not terminate").isTrue();
                assertThat(clientTerminated).as("http client did not terminate").isTrue();
            }
        }
    }

    // 【補足】スキーマ内の全テーブルの全行を JSON 文字列にしてソートしたスナップショットを返す。
    // 「拒否された操作の前後で DB が 1 バイトも変わっていない」ことを比較するために使う。
    // テーブル名は SQL に直接埋め込むので、英小文字と _ だけであることを確認している（SQL インジェクション防止）。
    private static Map<String, List<String>> databaseImage(DataSource source, ManagedSchemaJdbcTemplate jdbc)
            throws Exception {
        String schema;
        try (var connection = source.getConnection()) {
            schema = connection.getSchema();
            if (schema == null) {
                schema = connection.getCatalog();
            }
        }
        var image = new java.util.TreeMap<String, List<String>>();
        for (String table : jdbc.queryForList("SELECT table_name FROM information_schema.tables"
                + " WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name", String.class, schema)) {
            assertThat(table).matches("[a-z_]+");
            var rows = new java.util.ArrayList<String>();
            for (var row : jdbc.queryForList("SELECT * FROM " + table)) {
                rows.add(JSON.writeValueAsString(row));
            }
            rows.sort(String::compareTo);
            image.put(table, rows);
        }
        return image;
    }

    private static <T> T read(String body, Class<T> type) {
        try {
            return JSON.readValue(body, type);
        } catch (java.io.IOException invalid) {
            throw new IllegalArgumentException("Invalid owned adapter request", invalid);
        }
    }

    // 【補足】URL のクエリ文字列を key=value の Map に分解する（URL デコード付き）。
    private static Map<String, String> query(HttpExchange exchange) {
        var result = new LinkedHashMap<String, String>();
        String raw = exchange.getRequestURI().getRawQuery();
        if (raw != null) {
            for (String pair : raw.split("&")) {
                String[] parts = pair.split("=", 2);
                result.put(URLDecoder.decode(parts[0], StandardCharsets.UTF_8),
                        URLDecoder.decode(parts[1], StandardCharsets.UTF_8));
            }
        }
        return result;
    }

    // 【補足】コールド回復時の書き手競合を意図的に再現する補助クラス。手順:
    //   1. arm: 別接続 holder でテナントの配置ドメインをロックしたまま保持し、競合させる 2 つの書き手 ID を登録
    //   2. acquire: 対象の書き手は、トランザクション開始後にジャーナルヘッドを読んで（スナップショットを温めて）から
    //      start ラッチで待機し、その後 acquireWriter を呼ぶ（holder のロックでブロックされる）
    //   3. release: 2 つのスナップショットが揃うのを待って start を開放し、両者が holder を待っていることを
    //      ロック待ち情報（lockWaits）で確認してから holder をロールバックして解放
    // これにより「2 人が同じ古い状態を見た上で同時に書き手を取りに行く」状況を確実に作り、勝者が 1 人だけになるかを試す。
    // REPEATABLE READ では最初の読み取りでスナップショットが固定されるため、その状態でも正しく判定できるかが要点。
    private static final class ColdContention {
        private final DataSource source;
        private final DataSourceTransactionManager manager;
        private final int isolation;
        private final Set<String> entered = ConcurrentHashMap.newKeySet();
        private final Map<String, Map<String, Object>> warmed = new ConcurrentHashMap<>();
        private final CountDownLatch snapshots = new CountDownLatch(2);
        private final CountDownLatch start = new CountDownLatch(1);
        private volatile List<String> writers = List.of();
        private Connection holder;
        private long holderId;

        private ColdContention(DataSource source, DataSourceTransactionManager manager, int isolation) {
            this.source = source;
            this.manager = manager;
            this.isolation = isolation;
        }

        private Map<String, Object> arm(List<String> contenders) throws Exception {
            assertThat(isolation).isIn(Connection.TRANSACTION_READ_COMMITTED, Connection.TRANSACTION_REPEATABLE_READ);
            assertThat(contenders).hasSize(2).doesNotHaveDuplicates();
            assertThat(writers).isEmpty();
            writers = List.copyOf(contenders);
            holder = source.getConnection();
            holder.setAutoCommit(false);
            JdbcRuntimeBindingRepository.lockPlacementDomain(holder, "tenant", 5);
            try (var statement = holder.prepareStatement("SELECT CONNECTION_ID()"); var row = statement.executeQuery()) {
                assertThat(row.next()).isTrue();
                holderId = row.getLong(1);
            }
            return Map.of("holderId", holderId);
        }

        private ManagedSessionStoreModels.WriterGrant acquire(JdbcManagedSessionStore journal, String token,
                String session, ManagedSessionStoreModels.AcquireWriterRequest request) {
            var transaction = new TransactionTemplate(manager);
            transaction.setTimeout(10);
            boolean contender = writers.contains(request.writerId()) && entered.add(request.writerId());
            if (isolation != 0) {
                transaction.setIsolationLevel(isolation);
            }
            return transaction.execute(status -> {
                if (contender) {
                    new ManagedSchemaJdbcTemplate(source).execute((org.springframework.jdbc.core.ConnectionCallback<Void>) connection -> {
                        assertThat(connection.getAutoCommit()).isFalse();
                        assertThat(connection.getTransactionIsolation()).isEqualTo(isolation);
                        try (var statement = connection.prepareStatement("SELECT CONNECTION_ID(), writer_id, writer_generation,"
                                + " journal_revision, committed_sequence, last_commit_digest, activation_epoch FROM ma_session_head");
                                var row = statement.executeQuery()) {
                            assertThat(row.next()).isTrue();
                            warmed.put(request.writerId(), Map.of("connectionId", row.getLong(1),
                                    "isolation", connection.getTransactionIsolation(), "autoCommit", connection.getAutoCommit(),
                                    "writerId", row.getString(2), "writerGeneration", row.getLong(3),
                                    "journalRevision", row.getLong(4), "committedSequence", row.getLong(5),
                                    "lastCommitDigest", row.getString(6), "activationEpoch", row.getLong(7)));
                            assertThat(row.next()).isFalse();
                        }
                        snapshots.countDown();
                        await(start);
                        return null;
                    });
                }
                return journal.acquireWriter("tenant", session, token, request);
            });
        }

        private Map<String, Object> release() throws Exception {
            try {
                await(snapshots);
                start.countDown();
                var jdbc = new ManagedSchemaJdbcTemplate(source);
                List<Map<String, Object>> waits = List.of();
                long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
                var connections = warmed.values().stream().map(row -> ((Number) row.get("connectionId")).longValue()).toList();
                while (System.nanoTime() < until) {
                    waits = lockWaits(jdbc);
                    var direct = waits.stream().filter(row -> ((Number) row.get("blocker")).longValue() == holderId)
                            .map(row -> ((Number) row.get("requester")).longValue()).toList();
                    if (direct.containsAll(connections)) {
                        break;
                    }
                    Thread.sleep(10);
                }
                assertThat(connections).hasSize(2).doesNotHaveDuplicates().doesNotContain(holderId);
                assertThat(waits).hasSizeBetween(2, 3);
                var direct = waits.stream().filter(row -> ((Number) row.get("blocker")).longValue() == holderId)
                        .map(row -> ((Number) row.get("requester")).longValue()).toList();
                assertThat(direct).containsExactlyInAnyOrderElementsOf(connections);
                for (var row : waits) {
                    assertThat(row.get("table_name")).isEqualTo("ma_tenant_guard");
                    long blocker = ((Number) row.get("blocker")).longValue();
                    assertThat(blocker == holderId || connections.contains(blocker)).isTrue();
                    assertThat(connections).contains(((Number) row.get("requester")).longValue());
                    assertThat(((Number) row.get("requester")).longValue()).isNotEqualTo(blocker);
                    assertThat((String) row.get("sql_text")).contains("INSERT INTO ma_tenant_guard");
                }
                return Map.of("warmed", warmed, "waits", waits, "holderId", holderId);
            } finally {
                stop();
            }
        }

        // MySQL 8 reports row-lock waits through performance_schema.data_lock_waits;
        // MariaDB 10.11 kept the older information_schema.INNODB_LOCK_WAITS pair and
        // dropped the performance_schema tables. Both yield the same four columns.
        // MySQL 8 は行ロック待ちを performance_schema.data_lock_waits で報告する。
        // MariaDB 10.11 は従来の information_schema.INNODB_LOCK_WAITS を使う組み合わせを残し、
        // 対応する performance_schema テーブルを廃止した。どちらでも同じ 4 列が得られる。
        private static List<Map<String, Object>> lockWaits(ManagedSchemaJdbcTemplate jdbc) {
            boolean mariaDb = jdbc.queryForObject("SELECT VERSION()", String.class)
                    .contains("MariaDB");
            if (!mariaDb) {
                return jdbc.queryForList("SELECT DISTINCT requester.PROCESSLIST_ID AS requester,"
                        + " blocker.PROCESSLIST_ID AS blocker, locks.OBJECT_NAME AS table_name,"
                        + " requester.PROCESSLIST_INFO AS sql_text"
                        + " FROM performance_schema.data_lock_waits waits"
                        + " JOIN performance_schema.data_locks locks ON locks.ENGINE_LOCK_ID=waits.REQUESTING_ENGINE_LOCK_ID"
                        + " JOIN performance_schema.threads requester ON requester.THREAD_ID=waits.REQUESTING_THREAD_ID"
                        + " JOIN performance_schema.threads blocker ON blocker.THREAD_ID=waits.BLOCKING_THREAD_ID"
                        + " WHERE locks.OBJECT_SCHEMA=DATABASE()");
            }
            return jdbc.queryForList("SELECT DISTINCT requester.trx_mysql_thread_id AS requester,"
                    + " blocker.trx_mysql_thread_id AS blocker,"
                    + " REPLACE(SUBSTRING_INDEX(blocking_lock.lock_table, '.', -1), '`', '') AS table_name,"
                    + " processlist.INFO AS sql_text"
                    + " FROM information_schema.INNODB_LOCK_WAITS waits"
                    + " JOIN information_schema.INNODB_TRX requester ON requester.trx_id=waits.REQUESTING_TRX_ID"
                    + " JOIN information_schema.INNODB_TRX blocker ON blocker.trx_id=waits.BLOCKING_TRX_ID"
                    + " JOIN information_schema.INNODB_LOCKS blocking_lock ON blocking_lock.lock_id=waits.BLOCKING_LOCK_ID"
                    + " LEFT JOIN information_schema.PROCESSLIST processlist ON processlist.ID=requester.trx_mysql_thread_id"
                    + " WHERE blocking_lock.lock_table LIKE CONCAT('`', DATABASE(), '`', '.%')");
        }

        private static void await(CountDownLatch latch) {
            try {
                assertThat(latch.await(8, TimeUnit.SECONDS)).as("Owned contention barrier timed out").isTrue();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Owned contention barrier interrupted", interrupted);
            }
        }

        private synchronized void stop() throws Exception {
            start.countDown();
            if (holder != null) {
                try {
                    holder.rollback();
                } finally {
                    holder.close();
                    holder = null;
                }
            }
        }
    }

    // 【補足】JSON 応答を返す共通ヘルパー（キャッシュ禁止ヘッダー付き）。
    private static void respond(HttpExchange exchange, int status, Object body) throws java.io.IOException {
        byte[] bytes = JSON.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    // 【補足】/fixture:setup で使う、CSI Runtime のリソースハンドル（「この Pod がこのディスクをこう使っている」という身元情報）を
    // 組み立てる。本番ではプロビジョナーが Kubernetes から取得する値を、ここでは固定値・乱数で与える:
    //   storage: 登録内容と予約 ID/リビジョン、placement: Pod/ノード/コンテナ/イメージ/Pod IP（10.4.0.8）など、
    //   protection: ネットワークポリシー等の保護情報、boot: ワーカーに渡すブート情報（退役時は finalizationBoot）
    // 最後に identity ダイジェストを計算し、WorkspaceCsiRuntimeIdentity.validate で本番と同じ検証を通す。
    // ハンドルのバージョンは通常 3、退役（finalization 付き）なら 4。
    private static RuntimeResourceHandle identity(RuntimeBindingRecord binding, WorkspaceCsiRegistration registration,
            WorkspaceCsiReservationStore.Reservation reservation, URI broker, Map<String, Object> mount, boolean retirement) {
        var seed = binding.getProvisionSeed();
        var storage = new LinkedHashMap<String, Object>(Map.of("clusterDomain", registration.clusterDomain(),
                "namespace", registration.namespace(), "pvcUid", registration.pvcUid(), "pvUid", registration.pvUid(),
                "driver", registration.driver(), "volumeHandle", registration.volumeHandle(), "backendDomain", registration.backendDomain(),
                "diskSerial", registration.diskSerial(), "physicalKey", registration.physicalKey()));
        storage.putAll(Map.of("registrationRevision", Long.toString(registration.revision()), "reservationId", reservation.reservationId(),
                "reservationRevision", Long.toString(reservation.revision())));
        var authority = ManagedCsiFilesProtocol.authority(broker.toString().replaceFirst("/$", ""));
        var boot = retirement ? ManagedCsiFilesProtocol.finalizationBoot(binding.getRequest(), seed, storage, authority)
                : ManagedCsiFilesProtocol.boot(binding.getRequest(), seed, storage, authority);
        String uid = UUID.randomUUID().toString();
        var placement = new LinkedHashMap<String, Object>(Map.of("clusterDomain", registration.clusterDomain(), "namespace", registration.namespace(),
                "namespaceUid", uid, "podName", WorkspaceCsiRuntimeIdentity.name(seed), "podUid", uid, "nodeName", "owned-node", "nodeUid", uid,
                "containerName", "runtime", "containerId", "containerd://" + "a".repeat(64)));
        placement.putAll(Map.of("image", "registry.example/worker@sha256:" + "b".repeat(64), "imageId", "sha256:" + "b".repeat(64),
                "podIp", "10.4.0.8", "secretName", WorkspaceCsiRuntimeIdentity.name(seed), "secretUid", uid));
        var value = new LinkedHashMap<String, Object>();
        value.put("bindingId", binding.getBindingId());
        value.put("runtimeGeneration", Long.toString(binding.getGeneration()));
        value.put("context", WorkspaceCsiRuntimeIdentity.context(boot));
        value.put("storage", storage);
        value.put("placement", placement);
        value.put("protection", Map.of("namespaceUid", uid, "policyName", "owned-policy", "policyUid", uid, "policyGeneration", "1",
                "bindingName", "owned-binding", "bindingUid", uid, "bindingGeneration", "1"));
        value.put("artifacts", List.of());
        value.put("bootDigest", WorkspaceCsiRuntimeIdentity.digest(boot));
        value.put("podSpecDigest", "a".repeat(64));
        value.put("mount", mount);
        value.put("profileIdentity", ManagedCsiFilesProtocol.identity(binding.getRequest()));
        value.put("authority", authority);
        if (retirement) {
            value.put("finalization", boot.get("finalization"));
        }
        value.put("identity", WorkspaceCsiRuntimeIdentity.digest(value));
        var handle = new RuntimeResourceHandle("kubernetes-workspace", retirement ? 4 : 3, value);
        WorkspaceCsiRuntimeIdentity.validate(binding.getRequest(), seed, handle);
        return handle;
    }
}
