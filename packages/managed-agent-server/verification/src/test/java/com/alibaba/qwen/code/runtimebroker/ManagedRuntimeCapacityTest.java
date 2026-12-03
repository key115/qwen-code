package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import com.sun.net.httpserver.HttpServer;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ローカルのランタイム起動枠（capacity）が足りないときの RuntimeBrokerService の振る舞いを検証する。
// プロビジョナーが runtime_local_capacity（HTTP 503・再試行可）で拒否した場合に、
// (1) 呼び出し元へは再試行可能なエラーを返し、(2) バインディング（DB 上の紐付けレコード）は PROVISIONING のまま残し、
// (3) 次の warm で「同じバインディング・同じ seed（起動用の種情報: ランタイム ID/トークン/リース ID 等）」で再試行する。
// また、拒否時の後片付けが、その間に別の所有者が取り直した claim（操作権）やリソースハンドルを消してしまわないことも確認する。
class ManagedRuntimeCapacityTest {
    private static final RuntimeProvisionRequest REQUEST = ManagedContextProtocolTest.request();

    // 【補足】ハンドル（RuntimeResourceHandle: 作成済み外部リソースの識別情報）のバージョン 1/2 の両方で検証する。
    // v1 は起動時復旧（supportsStartupRecovery）非対応なので DB に保存されず null のまま、v2 は保存される、という差がある。
    // シナリオ: 1 回目の provision は容量不足で失敗 → 2 回目の warm で成功。2 回とも同じ seed が使われたことを確認する。
    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void capacityRefusalRetriesTheSameBindingAndSeed(int handleVersion) throws Exception {
        RuntimeResourceHandle handle = localResourceHandle(handleVersion);
        AtomicReference<RuntimeProvisionSeed> attestedSeed = new AtomicReference<>();
        List<RuntimeProvisionSeed> attemptedSeeds = new ArrayList<>();
        List<RuntimeResourceHandle> knownHandles = new ArrayList<>();
        // 【補足】JDK 組み込みの HttpServer で偽のワーカーを立て、実体検証（attest）エンドポイントに
        // 「成功時の seed から作った正しい証明（proof）」を返す。ポート 0 は空きポートの自動割り当て。
        HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        worker.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            byte[] proof = JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                    ManagedContextProtocol.boot(REQUEST, attestedSeed.get()).toWire()));
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, proof.length);
            exchange.getResponseBody().write(proof);
            exchange.close();
        });
        worker.start();
        // 【補足】プロビジョナーのスタブ。ensureResource に渡された既知ハンドルと、provision に渡された seed を記録する。
        // 1 回目の provision は容量不足（503, retryable=true）で失敗させ、2 回目は偽ワーカーの URL を持つリースを返す。
        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            @Override
            public String kind() {
                return "routing";
            }

            @Override
            public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
                return REQUEST;
            }

            @Override
            public boolean supportsStartupRecovery(RuntimeResourceHandle saved) {
                return saved != null && saved.getVersion() == 2;
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
                knownHandles.add(knownHandle);
                return CompletableFuture.completedFuture(handle);
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("durable provisioning must carry the original seed");
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                attemptedSeeds.add(seed);
                if (attemptedSeeds.size() == 1) {
                    return CompletableFuture.failedFuture(new RuntimeBrokerException(
                            503, "runtime_local_capacity", "startup capacity exhausted", true,
                            new RejectedExecutionException()));
                }
                attestedSeed.set(seed);
                return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                        URI.create("http://127.0.0.1:" + worker.getAddress().getPort()), seed.getToken(), // 【補足】偽ワーカーを指すリース
                        seed.getLeaseId(), seed.getEpoch()));
            }
        };
        var source = source();
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        try (var service = service(source, bindings, provisioner)) {
            // 【補足】1 回目: 容量不足エラーがそのまま（コード・HTTP 503・再試行可）返り、
            // バインディングは PROVISIONING で操作所有者なし（他の要求が取り直せる状態）になっている。
            RuntimeBrokerException refusal = failure(service.warm("harness"));
            assertEquals("runtime_local_capacity", refusal.getCode());
            assertEquals(503, refusal.getStatusCode());
            assertTrue(refusal.isRetryable());
            RuntimeBindingRecord waiting = bindings.findActive(REQUEST);
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, waiting.getState());
            assertNull(waiting.getOperationOwner());
            assertEquals(handleVersion == 1 ? null : handle, waiting.getResourceHandle());

            // 【補足】2 回目: 同じ bindingId・同じ seed で READY になる。1 回目の ensureResource には既知ハンドル null、
            // 2 回目には（v2 なら）保存済みハンドルが渡される＝前回作ったリソースを再利用して二重作成しない。
            RuntimeBindingRecord ready = service.warm("harness").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals(RuntimeBindingRecord.State.READY, ready.getState());
            assertEquals(waiting.getBindingId(), ready.getBindingId());
            assertEquals(waiting.getProvisionSeed(), ready.getProvisionSeed());
            assertEquals(handle, ready.getResourceHandle());
            assertEquals(List.of(waiting.getProvisionSeed(), waiting.getProvisionSeed()), attemptedSeeds);
            assertNull(knownHandles.getFirst());
            assertEquals(handleVersion == 1 ? null : handle, knownHandles.get(1));
        } finally {
            worker.stop(0);
        }
    }

    // 【補足】容量不足で失敗した後の後片付け（ハンドルを null に戻す compareAndSet）の直前に、
    // 別の所有者（replacement-owner）が claim を取り直して新しいハンドルを書き込む「割り込み」を再現する。
    // 期待: 後片付けは楽観ロック（compareAndSet: 期待値と一致した時だけ更新）に負けて何も消さず、
    // 新所有者・その世代番号・新ハンドルがそのまま残る。無いと困ること: 他者の作業中リソースの情報を消してリークさせる。
    @Test
    void capacityCleanupCannotClearTheReplacementOwnersHandleOrClaim() {
        var source = source();
        var delegate = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var nextHandle = new RuntimeResourceHandle("local-process", 2, Map.of("provider", "replacement"));
        var replacementClaim = new AtomicReference<RuntimeBindingRecord>();
        // 【補足】本物のリポジトリに委譲しつつ、「ハンドルあり → なし」への更新が来た瞬間だけ割り込みを差し込むラッパー。
        RuntimeBindingRepository bindings = new DelegatingBindingRepository(delegate) {
            @Override
            public RuntimeBindingRecord compareAndSet(RuntimeBindingRecord expected, RuntimeBindingRecord replacement) {
                if (expected.getResourceHandle() != null && replacement.getResourceHandle() == null) {
                    delegate.releaseOperation(expected.getBindingId(), expected.getOperationOwner(),
                            expected.getOperationGeneration());
                    RuntimeBindingRecord next = delegate.claimOperation(expected.getBindingId(),
                            "replacement-owner", Duration.ofMinutes(1));
                    replacementClaim.set(delegate.compareAndSet(next, next.withResourceHandle(nextHandle, Instant.now())));
                }
                return delegate.compareAndSet(expected, replacement);
            }
        };
        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            @Override
            public String kind() {
                return "local-process";
            }

            @Override
            public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
                return REQUEST;
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
                return CompletableFuture.completedFuture(
                        new RuntimeResourceHandle("local-process", 1, Map.of("provider", "local-process")));
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(
                        503, "runtime_local_capacity", "startup capacity exhausted", true,
                        new RejectedExecutionException()));
            }
        };
        try (var service = service(source, bindings, provisioner)) {
            failure(service.warm("harness"));
            assertNotNull(replacementClaim.get(), "the test must reach admission cleanup before stealing the claim");
            RuntimeBindingRecord retained = delegate.findActive(REQUEST);
            assertEquals("replacement-owner", retained.getOperationOwner());
            assertEquals(replacementClaim.get().getOperationGeneration(), retained.getOperationGeneration());
            assertEquals(nextHandle, retained.getResourceHandle());
            assertEquals(RuntimeBindingRecord.State.PROVISIONING, retained.getState());
        }
    }

    // 【補足】テスト用のハンドルを作る。v2 は手組み、v1 は本物の LocalProcessRuntimeProvisioner に作らせる。
    private static RuntimeResourceHandle localResourceHandle(int version) {
        if (version == 2) {
            return new RuntimeResourceHandle("local-process", version, Map.of("provider", "local-process"));
        }
        // Use the real producer so a changed placeholder cannot silently disable retries.
        // プレースホルダーの変更で知らないうちに再試行が無効にならないよう、実際の生成側を使う。
        try (var local = new LocalProcessRuntimeProvisioner(List.of("unused-worker"),
                Path.of("."), new HttpRuntimeTransport())) {
            return local.ensureResource(REQUEST, ManagedContextProtocolTest.seed(), null).toCompletableFuture().join();
        }
    }

    // 【補足】テスト対象のサービスを組み立てる。スコープ解決は固定値、Broker ID はランダム、各種タイムアウトは 5 秒。
    private static RuntimeBrokerService service(JdbcDataSource source, RuntimeBindingRepository bindings,
            RuntimeProvisioner provisioner) {
        return new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(REQUEST.getScope()),
                provisioner, new HttpRuntimeTransport(), bindings, new JdbcRuntimeSessionRepository(source),
                new JdbcToolExecutionRepository(source), UUID.randomUUID().toString(),
                Duration.ofSeconds(5), Duration.ofSeconds(5));
    }

    private static JdbcDataSource source() {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:capacity-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }

    // 【補足】非同期処理（CompletionStage）が RuntimeBrokerException で失敗することを確認し、その例外を取り出す。
    // Future.get() は失敗原因を ExecutionException に包むので getCause() で中身を得る。
    private static RuntimeBrokerException failure(CompletionStage<?> stage) {
        ExecutionException failure = assertThrows(ExecutionException.class,
                () -> stage.toCompletableFuture().get(5, TimeUnit.SECONDS));
        return assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
    }
}
