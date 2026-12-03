package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.apache.commons.codec.digest.DigestUtils;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: SSH プロセス型 Runtime での「未起動（no-start）結果の受領確認（ACK）」を検証する。
// 背景: SSH 先のワーカーは、ツール呼び出しを実行しなかった（executionStatus=not_started）場合でも、
// Broker から「その結果を確かに保存した」という ACK を受け取るまで結果を保持し続け、停止（stopDrained）できない。
// そこで RuntimeBrokerService（runtime-broker/.../service/RuntimeBrokerService.java）と
// RuntimeToolAcknowledgements.java は、次の順序を守る必要がある:
//   1. ツール実行結果を SQL に永続化して確定（settled）させる
//   2. 確定した受領記録（receipt）を、元のワーカー（同じリース・トークン・エポック）へ ACK として送る
//   3. ACK が届いて初めてワーカーを停止・ドレイン完了にする
// 永続化前に ACK するとワーカー側が結果を捨ててしまい、障害時に結果が失われる。
// テストは H2 インメモリ DB と、呼び出し回数を数えるスタブの Provisioner / Transport（下の Fixture）で構成する。
class RuntimeSshAcknowledgementTest {
    // 【補足】通常の dispatch 経路: prepareExecution → startExecution で Runtime が not_started を返したとき、
    // 結果が DB で確定（isSettled）した後に ACK がちょうど 1 回送られ、その receipt が期待形式と一致すること。
    // 実際の「保存後に ACK」の順序は Transport.acknowledge() 内の assert（isSettled）で検証している。
    @Test
    void acknowledgesTheNoStartOnlyAfterTheDispatchResultHasCommitted() {
        try (var fixture = new Fixture(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS)) {
            Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", "not_started"));
            result.put("capture", null);
            fixture.transport.dispatchResult = result;
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
            var execution = fixture.service.prepareExecution("harness", "runtime", "dispatch-key",
                    Map.of("sessionId", "runtime", "promptId", "prompt", "callId", "call",
                            "argsDigest", "sha256:" + DigestUtils.sha256Hex(payload.getBytes(java.nio.charset.StandardCharsets.UTF_8)),
                            "runtimeProtocol", 3, "inputDigest", DigestUtils.sha256Hex(JsonCodec.encode(Map.of("command", "pwd")))),
                    null).toCompletableFuture().join();
            fixture.service.startExecution("harness", "runtime", execution.getExecutionCallId(), payload).toCompletableFuture().join();
            assertTrue(fixture.executions.findByExecutionCallId(execution.getExecutionCallId()).isSettled());
            assertEquals(1, fixture.transport.acknowledgements.get());
            assertEquals(receipt(execution), fixture.transport.receipt);
        }
    }

    // 【補足】ドレイン時に Runtime の識別情報（identity）が食い違う場合の安全性を検証する。2 パターン:
    // - responseConflict=true: reconcile は成功するが、エンドポイントが元と違う（別ワーカーの可能性）
    // - responseConflict=false: reconcile 自体が ssh_runtime_identity_conflict（409）で失敗
    // どちらでもドレインは失敗し、ACK も stop も一切行われないこと。
    // 「ACK できないなら代わりに強制停止すればよい」というフォールバックをすると、未保存結果を持つ別ワーカーを
    // 誤って止めかねないため、それをしないことを保証する。
    // 【補足】@ParameterizedTest + @ValueSource は JUnit 5 のパラメータ化テスト（同じテストを値を変えて複数回実行）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void drainNeverUsesStopAsAFallbackForAnIdentityConflict(boolean responseConflict) {
        try (var fixture = new Fixture(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS)) {
            fixture.persist(true, "not_started", true, false);
            if (responseConflict) {
                var session = fixture.sessions.findById(fixture.scope, "runtime");
                var binding = fixture.bindings.findById(session.getBindingId());
                var lease = binding.getLease();
                fixture.observation = RuntimeObservation.ready(binding.getResourceHandle(), URI.create("http://127.0.0.1:9998"),
                        lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch());
            } else {
                fixture.observationFailure = new RuntimeBrokerException(409, "ssh_runtime_identity_conflict", "Changed original identity", false);
            }
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class,
                    () -> fixture.service.drainHarnessSession("tenant", "harness").toCompletableFuture().join());
            assertEquals(0, fixture.transport.acknowledgements.get());
            assertEquals(0, fixture.stops.get());
        }
    }

    // 【補足】ACK が途中で失われた（1 回目は失敗）場合のリトライを検証する。deferred は dispatch 方式
    // （true: deferred_v3 = acknowledgeV3 経由、false: runtimeProtocol=3 = acknowledge 経由）。
    // 1. 1 回目のドレインは ACK 失敗で例外になり、stop は呼ばれない（ACK 前にワーカーを退役させない）
    // 2. 2 回目のドレインで同じ（永続化済みの）reference / receipt が再送され、成功する。ツールの再実行はしない
    //    （Transport.execute が呼ばれたら AssertionError）
    // 3. 結果として Session は RELEASED、バインディングに drainReceipt が記録され、stop は 1 回だけ
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void drainRetriesOnlyTheOriginalDurableNoStartAcknowledgement(boolean deferred) {
        try (var fixture = new Fixture(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS)) {
            ToolExecutionRecord execution = fixture.persist(deferred, "not_started", true, false);
            fixture.transport.failNext = true;
            fixture.service.release("harness", "runtime").toCompletableFuture().join();
            fixture.service.requestHarnessDrain("tenant", "harness");
            assertThrows(CompletionException.class,
                    () -> fixture.service.drainHarnessSession("tenant", "harness").toCompletableFuture().join());
            assertEquals(0, fixture.stops.get(), "Lost ACK cannot reach worker retirement");
            fixture.service.drainHarnessSession("tenant", "harness").toCompletableFuture().join();
            assertEquals(2, fixture.transport.acknowledgements.get());
            assertEquals(deferred ? 2 : 0, fixture.transport.deferredAcknowledgements.get());
            assertEquals(execution.getReference(), fixture.transport.reference);
            assertEquals(receipt(execution), fixture.transport.receipt);
            assertEquals(RuntimeSessionRecord.State.RELEASED,
                    fixture.sessions.findById(fixture.scope, "runtime").getState());
            assertNotNull(fixture.bindings.findById(execution.getBindingId()).getDrainReceipt());
            assertEquals(1, fixture.stops.get());
        }
    }

    // 【補足】外部（Harness 側）からの明示的な acknowledgeExecution 呼び出しは、DB に保存された receipt と
    // 完全一致する場合のみ受け付ける。deliveryStatus を "blocked" に変えた偽の receipt では拒否され、
    // ワーカーへの ACK も送られない。正しい receipt なら state=settled が返り、その receipt がワーカーへ届く。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void explicitSshNoStartAcknowledgementRequiresTheExactDurableReceipt(boolean deferred) {
        try (var fixture = new Fixture(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS)) {
            ToolExecutionRecord execution = fixture.persist(deferred, "not_started", true, false);
            Map<String, Object> wrong = new LinkedHashMap<>(receipt(execution));
            wrong.put("deliveryStatus", "blocked");
            assertThrows(CompletionException.class, () -> fixture.service.acknowledgeExecution(
                    "harness", "runtime", execution.getExecutionCallId(), wrong).toCompletableFuture().join());
            assertEquals(0, fixture.transport.acknowledgements.get());
            assertEquals("settled", fixture.service.acknowledgeExecution("harness", "runtime",
                    execution.getExecutionCallId(), receipt(execution)).toCompletableFuture().join().get("state"));
            assertEquals(receipt(execution), fixture.transport.receipt);
        }
    }

    // 【補足】ACK を送ってはいけないケースを列挙して確認する（どれでも acknowledgements は 0 のまま）:
    // - local: SSH ではなくローカルプロセス型 Runtime（no-start ACK の仕組み自体が対象外）
    // - unknown / running: 未確定（UNKNOWN / EXECUTING）の実行が残っている → ドレインは失敗する
    // - capture: 結果に成果物の capture がある（no-start 形式ではない）
    // - missing_capture: capture フィールド自体がない（no-start の受領形式に合わない）
    // - success: 実際に実行された結果（not_started ではない）
    // requireAcknowledgement=false にして、ACK なしでも stop が成功するようにしている。
    @ParameterizedTest
    @ValueSource(strings = {"local", "unknown", "running", "capture", "missing_capture", "success"})
    void doesNotAcknowledgeUnsupportedOrUnsettledResults(String scenario) {
        try (var fixture = new Fixture("local".equals(scenario) ? com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.LOCAL_PROCESS : com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.SSH_PROCESS)) {
            fixture.requireAcknowledgement = false;
            ToolExecutionRecord execution = fixture.persist(true, "success".equals(scenario) ? "success" : "not_started",
                    !"missing_capture".equals(scenario), "capture".equals(scenario));
            if ("unknown".equals(scenario) || "running".equals(scenario)) {
                var unsettled = fixture.executions.findOrCreate(ToolExecutionRecord.prepared("unsettled", "unsettled-key",
                        execution.getBindingId(), execution.getRuntimeGeneration(), "harness", "runtime",
                        "prompt", "unsettled", "digest", Map.of("sessionId", "runtime", "promptId", "prompt",
                                "callId", "unsettled", "argsDigest", "digest", "payloadDigest", "digest", "dispatchMode", "deferred_v3")));
                var claim = fixture.executions.claimDispatch(unsettled.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
                fixture.executions.compareAndSet(claim, "unknown".equals(scenario) ? claim.withUnknown()
                                : claim.withState(ToolExecutionRecord.State.EXECUTING, false),
                        "dispatcher", claim.getDispatchGeneration());
            }
            fixture.service.requestHarnessDrain("tenant", "harness");
            if ("unknown".equals(scenario) || "running".equals(scenario)) {
                assertThrows(CompletionException.class,
                        () -> fixture.service.drainHarnessSession("tenant", "harness").toCompletableFuture().join());
            } else {
                fixture.service.drainHarnessSession("tenant", "harness").toCompletableFuture().join();
            }
            assertEquals(0, fixture.transport.acknowledgements.get());
        }
    }

    // 【補足】no-start 結果に対して期待される受領記録（receipt）の形。manifest / historyRevision は null、
    // deliveryStatus は "committed"（保存済み）。LinkedHashMap を使うのは null 値を入れるため（Map.of は null 不可）。
    private static Map<String, Object> receipt(ToolExecutionRecord execution) {
        Map<String, Object> receipt = new LinkedHashMap<>();
        receipt.put("executionCallId", execution.getExecutionCallId());
        receipt.put("manifest", null);
        receipt.put("deliveryStatus", "committed");
        receipt.put("historyRevision", null);
        return receipt;
    }

    // 【補足】テスト用の組み立て一式。AutoCloseable を実装しているので try-with-resources で自動的に close される。
    // - H2 インメモリ DB 上の実リポジトリ（bindings / sessions / executions）
    // - 匿名クラスの RuntimeProvisioner スタブ（下記）: stopDrained の呼び出し回数を stops で数え、
    //   requireAcknowledgement が true なのに ACK 前に呼ばれたら ssh_runtime_unsettled で失敗させる
    // - Transport スタブ: ACK の回数・内容を記録し、元のリースへ送られたかを assert で検査する
    // - observation / observationFailure: reconcile の戻り値を差し替えて identity 衝突を再現するためのフック
    // コンストラクタの最後で service.acquire() を呼び、READY な Runtime Session "runtime" を 1 つ用意する。
    private static final class Fixture implements AutoCloseable {
        private final RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        private final JdbcRuntimeBindingRepository bindings;
        private final JdbcRuntimeSessionRepository sessions;
        private final JdbcToolExecutionRepository executions;
        private final Transport transport = new Transport();
        private final AtomicInteger stops = new AtomicInteger();
        private final RuntimeBrokerService service;
        private boolean requireAcknowledgement = true;
        private RuntimeObservation observation;
        private RuntimeBrokerException observationFailure;

        Fixture(String kind) {
            var source = new JdbcDataSource();
            source.setURL("jdbc:h2:mem:ssh-ack-" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            sessions = new JdbcRuntimeSessionRepository(source);
            executions = new JdbcToolExecutionRepository(source);
            // 【補足】Java の匿名クラスでインターフェースをその場で実装したスタブ。
            // provision(request) 単独版は呼ばれてはいけない（durable seed = DB に保存した種情報から決定的に作る経路のみ使う）。
            var provider = new RuntimeProvisioner() {
                public String kind() { return kind; }
                public boolean supportsDrainedStop() { return true; }
                public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
                    return new RuntimeProvisionRequest(scope, isolationKey, kind, "storage");
                }
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                    throw new AssertionError("A durable seed is required");
                }
                public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                        RuntimeProvisionSeed seed, RuntimeResourceHandle handle) {
                    return CompletableFuture.completedFuture(new RuntimeResourceHandle(kind, 1, Map.of("resource", "original")));
                }
                public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                    return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                            URI.create("http://127.0.0.1:9999"), seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
                    // 【補足】seed に保存された ID・トークン・エポックからリースを組み立てる（毎回同じ値になる）。
                }
                public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
                        RuntimeResourceHandle handle, RuntimeLease lease) {
                    if (observationFailure != null) {
                        return CompletableFuture.failedFuture(observationFailure);
                    }
                    if (observation != null) {
                        return CompletableFuture.completedFuture(observation);
                    }
                    return CompletableFuture.completedFuture(RuntimeObservation.ready(handle, lease.getEndpoint(),
                            lease.getRuntimeInstanceId(), lease.getLeaseId(), lease.getEpoch()));
                }
                public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
                    stops.incrementAndGet();
                    if (requireAcknowledgement && transport.acknowledgements.get() == 0) {
                        return CompletableFuture.failedFuture(new RuntimeBrokerException(409,
                                "ssh_runtime_unsettled", "Original worker still requires ACK", false));
                    }
                    return CompletableFuture.completedFuture(new RuntimeDrainReceipt(binding.getBindingId(), binding.getGeneration(),
                            binding.getProvisionSeed().getProvisionRequestId(), binding.getResourceHandle(), Instant.now()));
                }
            };
            service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope), provider, transport,
                    bindings, sessions, executions, "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
            service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
        }

        // 【補足】ツール実行記録を DB に直接作り、指定の結果で確定（settled）させるヘルパー。
        // deferred=true なら deferred_v3（publication 方式）、false なら runtimeProtocol=3 の reference を作る。
        // status は executionStatus、captureField は capture キーを入れるか、captured は capture に値を入れるか。
        // claimDispatch（dispatch 権の取得）→ compareAndSet（世代付き楽観ロック更新）という本番と同じ手順で確定させる。
        ToolExecutionRecord persist(boolean deferred, String status, boolean captureField, boolean captured) {
            var session = sessions.findById(scope, "runtime");
            Map<String, Object> reference = new LinkedHashMap<>(Map.of("sessionId", "runtime", "promptId", "prompt",
                    "callId", "call", "argsDigest", "digest"));
            if (deferred) {
                reference.put("dispatchMode", "deferred_v3");
                reference.put("publicationId", "pub");
                reference.put("payloadDigest", "digest");
            } else {
                reference.put("runtimeProtocol", 3);
                reference.put("inputDigest", "input-digest");
                reference.put("toolName", "run_shell_command");
            }
            var prepared = executions.findOrCreate(ToolExecutionRecord.prepared("execution", "key", session.getBindingId(),
                    session.getRuntimeGeneration(), "harness", "runtime", "prompt", "call", "digest", reference));
            var claim = executions.claimDispatch(prepared.getExecutionCallId(), "dispatcher", Duration.ofMinutes(1));
            Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", status));
            if (captureField) {
                result.put("capture", captured ? Map.of("manifest", Map.of("resourceId", "manifest")) : null);
            }
            return executions.compareAndSet(claim, claim.withResult(result, 1, Instant.now()), "dispatcher", claim.getDispatchGeneration());
        }

        public void close() { service.close(); }

        // 【補足】RuntimeTransport（Broker → Runtime の HTTP 通信を抽象化したインターフェース）のスタブ。
        // execute は dispatchResult が設定されているときだけ値を返し、それ以外はツールの再実行とみなして失敗させる。
        private final class Transport implements RuntimeTransport {
            private final AtomicInteger acknowledgements = new AtomicInteger();
            private final AtomicInteger deferredAcknowledgements = new AtomicInteger();
            private Map<String, Object> reference;
            private Map<String, Object> receipt;
            private boolean failNext;
            private Map<String, Object> dispatchResult;

            public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(), seed.getGatewayIncarnation(),
                        lease.getLeaseId(), lease.getEpoch(), request.getScope(), seed.getProvisionRequestId(), request.getStorageId()));
            }
            public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) { return CompletableFuture.completedFuture(null); }
            public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) { return CompletableFuture.completedFuture(true); }
            public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session, Map<String, Object> operation) {
                throw new AssertionError("No provider controls expected");
            }
            public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session, Map<String, Object> ref) {
                if (dispatchResult != null) {
                    return CompletableFuture.completedFuture(dispatchResult);
                }
                throw new AssertionError("Durable ACK retries must never execute again");
            }
            public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session, Map<String, Object> ref) {
                return CompletableFuture.completedFuture(Map.of("state", "unknown"));
            }
            // 【補足】ACK 受信時の検査がこのテスト群の核心:
            // 1. 対応する実行記録が DB 上で確定済みであること（保存より先に ACK していない）
            // 2. reference が保存値と一致すること
            // 3. 送り先リース（インスタンス ID・エンドポイント・トークン・リース ID・エポック）が元のワーカーと一致すること
            // failNext=true なら 1 回だけ失敗を返し、ACK 消失を再現する。
            public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> ref, Map<String, Object> savedReceipt) {
                var persisted = executions.findByExecutionCallId((String) savedReceipt.get("executionCallId"));
                assertNotNull(persisted);
                assertTrue(persisted.isSettled(), "ACK must follow durable SQL settlement");
                assertEquals(persisted.getReference(), ref);
                RuntimeLease original = bindings.findById(persisted.getBindingId()).getLease();
                assertEquals(original.getRuntimeInstanceId(), lease.getRuntimeInstanceId());
                assertEquals(original.getEndpoint(), lease.getEndpoint());
                assertEquals(original.getToken(), lease.getToken());
                assertEquals(original.getLeaseId(), lease.getLeaseId());
                assertEquals(original.getEpoch(), lease.getEpoch());
                reference = ref;
                receipt = savedReceipt;
                acknowledgements.incrementAndGet();
                if (failNext) {
                    failNext = false;
                    return CompletableFuture.failedFuture(new IllegalStateException("Lost original ACK"));
                }
                return CompletableFuture.completedFuture(Map.of("state", "settled"));
            }
            // 【補足】deferred_v3 用の ACK。回数を別に数えてから共通の acknowledge に委譲する。
            public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease, RuntimeSession session,
                    Map<String, Object> ref, Map<String, Object> savedReceipt) {
                deferredAcknowledgements.incrementAndGet();
                return acknowledge(lease, session, ref, savedReceipt);
            }
        }
    }
}
