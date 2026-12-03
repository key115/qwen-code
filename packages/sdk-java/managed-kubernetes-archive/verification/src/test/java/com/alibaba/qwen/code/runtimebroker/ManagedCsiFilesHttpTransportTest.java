package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.transport.CsiNativeReadbackProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.CsiNativeReadbackProtocolTest;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiFilesProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiFilesProtocolTest;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiFilesProtocolTest.map;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: managed-csi/2（CSI Files プロトコル。CSI ボリューム上のファイル操作・
// コンテキスト導入・ツール実行を Broker から CSI ワーカーへ HTTP で依頼する）に関する
// HttpRuntimeTransport の単体テスト。ローカルの簡易 HTTP サーバーをワーカー役にして検証する。
// 共通の確認ポイント:
//   - 認証ヘッダー（Bearer トークン、リース ID / エポック）が元のシードの値どおりに付くこと
//   - 応答ヘッダー X-Qwen-Managed-Runtime-Incarnation（ワーカーの「何代目のプロセスか」）が期待と違えば拒否
//     （ワーカーが再起動して別物になっていたら、古い前提での操作を続けないため）
//   - 送信前の引数チェックで弾くべきものは、サーバーへ 1 回も送らずに拒否すること（calls の回数で確認）
// 【補足】フィクスチャや request()/seed() は ManagedCsiFilesProtocolTest（transport パッケージ）のヘルパーを再利用する。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
class ManagedCsiFilesHttpTransportTest {
    // 【補足】boot v5（executionBoot5）での attestCsiFiles を検証:
    //   1. 隔離キー（isolationKey）が違う別リクエスト foreign は、I/O 前に IllegalArgumentException（calls = 0 のまま）
    //   2. 正しいリクエストなら証明応答をそのまま返す
    //   3. ワーカーの incarnation ヘッダーが別物になると CompletionException（失敗）になる
    @Test
    void fullBoot5AttestationBindsOriginalRequestBeforeIoAndRejectsWrongWorkerIncarnation() throws Exception {
        var fixture = ManagedCsiFilesProtocolTest.fixtures();
        var request = ManagedCsiFilesProtocolTest.request(fixture);
        var seed = ManagedCsiFilesProtocolTest.seed(fixture);
        var boot = map(fixture.get("executionBoot5"));
        var pod = map(fixture.get("expectedPod"));
        var calls = new AtomicInteger();
        var errors = new ConcurrentLinkedQueue<Throwable>();
        // 【補足】サーバーが返す incarnation ヘッダーの値。途中で書き換えて「別プロセスのワーカー」を模擬する。
        // ハンドラーは別スレッドで動くので、スレッド安全な AtomicReference / AtomicInteger /
        // ConcurrentLinkedQueue を使う。ハンドラー内の assert 失敗は errors に溜めて最後に確認する。
        var header = new AtomicReference<>(seed.getGatewayIncarnation());
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try {
                calls.incrementAndGet();
                assertEquals(ManagedCsiFilesProtocol.ATTEST_PATH, exchange.getRequestURI().toString());
                assertEquals("Bearer " + seed.getToken(), exchange.getRequestHeaders().getFirst("Authorization"));
                assertTrue(BrokerValues.sameJsonMap(map(fixture.get("attestationRequest")),
                        ManagedCsiFilesProtocol.parse(exchange.getRequestBody().readAllBytes())));
                byte[] bytes = JsonCodec.encode(fixture.get("attestationResponse"));
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("X-Qwen-Managed-Runtime-Incarnation", header.get());
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) {
                errors.add(error);
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var transport = new HttpRuntimeTransport();
            var foreign = new RuntimeProvisionRequest(request.getScope(), "d911c54f-ad76-420f-8c76-fb124c0ce623",
                    request.getProvisionerKind(), request.getStorageId());
            assertThrows(IllegalArgumentException.class, () -> transport.attestCsiFiles(lease, foreign, seed, boot, pod));
            assertEquals(0, calls.get());
            assertTrue(BrokerValues.sameJsonMap(map(fixture.get("attestationResponse")),
                    transport.attestCsiFiles(lease, request, seed, boot, pod).toCompletableFuture().join()));
            header.set("foreign-incarnation");
            assertThrows(CompletionException.class, () -> transport.attestCsiFiles(lease, request, seed, boot, pod).toCompletableFuture().join());
            assertEquals(2, calls.get());
            assertEquals(List.of(), new ArrayList<>(errors));
        } finally {
            server.stop(0);
        }
    }

    // 【補足】本番の呼び出し元（attest / attestCsi / installContext）が managed-csi/2 のパスだけを使い、
    // 元の ID と incarnation を検証することを確認する。サーバーへの呼び出し順と期待:
    //   0. attest        → CONTEXT_ATTEST_PATH（コンテキスト付き起動証明）、storageId が一致
    //   1. attestCsi     → ATTEST_PATH（CSI ストレージ証明）
    //   2. installContext → CONTEXT_PATH（ワークスペースへのコンテキスト導入）
    //   3. attest（重複キーを含む不正 JSON を返す）→ 失敗
    //   4. attest（incarnation が別物）→ 失敗
    //   最後に、別セッションのレコードでの installContext は送信前に拒否（合計呼び出しは 5 回）。
    @Test
    void actualPrivateProducersUseOnlyCsi2AndVerifyOriginalIdentityAndIncarnation() throws Exception {
        var fixture = ManagedCsiFilesProtocolTest.fixtures();
        var request = ManagedCsiFilesProtocolTest.request(fixture);
        var seed = ManagedCsiFilesProtocolTest.seed(fixture);
        var boot = map(fixture.get("boot"));
        var storage = map(boot.get("storage"));
        var pod = map(fixture.get("expectedPod"));
        var paths = List.of(ManagedCsiFilesProtocol.CONTEXT_ATTEST_PATH, ManagedCsiFilesProtocol.ATTEST_PATH, ManagedCsiFilesProtocol.CONTEXT_PATH);
        var bodies = List.of(map(fixture.get("contextAttestationRequest")), map(fixture.get("attestationRequest")), map(fixture.get("installationRequest")));
        var replies = List.of(map(fixture.get("contextAttestationResponse")), map(fixture.get("attestationResponse")), map(fixture.get("installationResponse")));
        var calls = new AtomicInteger();
        var errors = new ConcurrentLinkedQueue<Throwable>();
        var badReply = new AtomicReference<byte[]>();
        var header = new AtomicReference<>(seed.getGatewayIncarnation());
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try {
                // 【補足】4 回目以降（index >= 3）は再び attest（操作 0）の期待値で検証する。
                int index = calls.getAndIncrement();
                int operation = index < 3 ? index : 0;
                assertEquals(paths.get(operation), exchange.getRequestURI().toString());
                assertEquals("POST", exchange.getRequestMethod());
                assertEquals("Bearer " + seed.getToken(), exchange.getRequestHeaders().getFirst("Authorization"));
                assertEquals("no-store", exchange.getRequestHeaders().getFirst("Cache-Control"));
                assertEquals(seed.getLeaseId(), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"));
                assertEquals(Long.toString(seed.getEpoch()), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"));
                assertTrue(BrokerValues.sameJsonMap(bodies.get(operation), ManagedCsiFilesProtocol.parse(exchange.getRequestBody().readAllBytes())));
                byte[] bytes = badReply.get() == null ? JsonCodec.encode(replies.get(operation)) : badReply.get();
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("X-Qwen-Managed-Runtime-Incarnation", header.get());
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) {
                errors.add(error);
            } finally {
                exchange.close();
            }
        });
        server.start();
        try {
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var transport = new HttpRuntimeTransport();
            assertEquals(request.getStorageId(), transport.attest(lease, request, seed).toCompletableFuture().join().getStorageId());
            assertTrue(BrokerValues.sameJsonMap(replies.get(1), transport.attestCsi(lease, request, seed, storage, pod).toCompletableFuture().join()));
            // 【補足】installContext に必要な ContextBinding（どのワークスペース・世代・設定を導入するか）、
            // RuntimeBindingRecord（READY 状態の Runtime）、RuntimeSessionRecord（取得中 ACQUIRING のセッション）を
            // フィクスチャの値から手で組み立てる。DB は使わない。
            var value = map(map(fixture.get("installationRequest")).get("context"));
            var context = map(value.get("binding"));
            var binding = new ContextBinding((String) context.get("tenantId"), (String) context.get("workspaceId"),
                    Long.parseLong((String) context.get("workspaceGeneration")), (String) context.get("storageId"), ".",
                    (String) context.get("contextConfigRef"), 1);
            Instant now = Instant.now();
            var runtime = new RuntimeBindingRecord("binding-1", request, seed, 1, RuntimeBindingRecord.State.READY, lease,
                    new RuntimeResourceHandle("kubernetes-workspace", 2, Map.of("fixture", "not-production-placement")),
                    1, false, null, null, 0, 0, now, now, now);
            var session = new RuntimeSession(request.getIsolationKey(), request.getIsolationKey(), "bootstrap", request.getScope());
            var record = new RuntimeSessionRecord(session, runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.ACQUIRING, 0, now);
            assertTrue(BrokerValues.sameJsonMap(map(replies.get(2).get("context")), transport.installContext(runtime, record,
                    "install-01", binding).toCompletableFuture().join()));
            badReply.set("{\"protocolVersion\":2,\"protocolVersion\":2}".getBytes(java.nio.charset.StandardCharsets.UTF_8));
            assertThrows(CompletionException.class, () -> transport.attest(lease, request, seed).toCompletableFuture().join());
            badReply.set(null);
            header.set("foreign-incarnation");
            assertThrows(CompletionException.class, () -> transport.attest(lease, request, seed).toCompletableFuture().join());
            var foreignSession = new RuntimeSession(request.getIsolationKey(), "other-runtime-session", "bootstrap", request.getScope());
            var foreign = new RuntimeSessionRecord(foreignSession, runtime.getBindingId(), runtime.getGeneration(), RuntimeSessionRecord.State.READY, 0, now);
            assertThrows(IllegalArgumentException.class, () -> transport.installContext(runtime, foreign, "install-01", binding));
            assertEquals(5, calls.get());
            assertEquals(List.of(), new ArrayList<>(errors));
        } finally {
            server.stop(0);
        }
    }
    // 【補足】csiFileExecute（CSI ワーカー上でのツール実行結果の取得）の応答サイズ上限を検証する。
    // 実行結果は通常の制御メッセージより大きくなり得るため、ワーカー側と同じ上限
    // CsiNativeReadbackProtocol.EXECUTION_RESULT_LIMIT（1 MiB）を使う一方、認証情報は元のシードのままであること:
    //   1. 「中」× 25000（UTF-8 で約 75 KB。HttpRuntimeTransport の通常の制御用上限 BODY_LIMIT_BYTES = 16 KiB なら超える）→ 受理される
    //   2. 結果 JSON 全体がちょうど上限になる長さ → 受理される
    //   3. さらに 1 バイト多い → CompletionException（上限超過で拒否）
    @Test
    void executionHttpUsesTheWorkerBodyLimitWhileKeepingOriginalCredentials() throws Exception {
        var fixture = ManagedCsiFilesProtocolTest.fixtures();
        var request = ManagedCsiFilesProtocolTest.request(fixture);
        var seed = ManagedCsiFilesProtocolTest.seed(fixture);
        var boot = map(fixture.get("executionBoot5"));
        var context = map(boot.get("context"));
        var binding = new ContextBinding((String) context.get("tenantId"), (String) context.get("workspaceId"),
                Long.parseLong((String) context.get("workspaceGeneration")), (String) context.get("storageId"), ".",
                CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1);
        var text = new AtomicReference<>("中".repeat(25000));
        var errors = new ConcurrentLinkedQueue<Throwable>();
        var calls = new AtomicInteger();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext(CsiNativeReadbackProtocol.EXECUTE_PATH, exchange -> {
            try {
                calls.incrementAndGet();
                assertEquals("Bearer " + seed.getToken(), exchange.getRequestHeaders().getFirst("Authorization"));
                assertEquals(seed.getLeaseId(), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"));
                assertEquals(Long.toString(seed.getEpoch()), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"));
                var incoming = CsiNativeReadbackProtocol.request(exchange.getRequestBody().readAllBytes());
                assertEquals("execution", incoming.get("subject"));
                var response = new java.util.LinkedHashMap<>(incoming);
                response.put("state", "settled");
                response.put("result", CsiNativeReadbackProtocolTest.executionResult(text.get()));
                byte[] bytes = JsonCodec.encode(response);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("X-Qwen-Managed-Runtime-Incarnation", seed.getGatewayIncarnation());
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) {
                errors.add(error);
            } finally {
                exchange.close();
            }
        });
        server.start();
        try (var client = java.net.http.HttpClient.newHttpClient()) {
            var transport = new HttpRuntimeTransport(client);
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            assertTrue(BrokerValues.sameJsonMap(CsiNativeReadbackProtocolTest.executionResult(text.get()),
                    transport.csiFileExecute(lease, request, seed, boot, binding, "execution").toCompletableFuture().join()));
            // 【補足】overhead は本文が空のときの結果 JSON のバイト数。上限からこれを引いた長さの本文にすると、
            // JSON 全体がちょうど上限ぴったりになる。
            int overhead = JsonCodec.encode(CsiNativeReadbackProtocolTest.executionResult("")).length;
            text.set("x".repeat(CsiNativeReadbackProtocol.EXECUTION_RESULT_LIMIT - overhead));
            assertTrue(BrokerValues.sameJsonMap(CsiNativeReadbackProtocolTest.executionResult(text.get()),
                    transport.csiFileExecute(lease, request, seed, boot, binding, "execution").toCompletableFuture().join()));
            text.set(text.get() + "x");
            assertThrows(CompletionException.class, () -> transport.csiFileExecute(lease, request, seed, boot, binding, "execution").toCompletableFuture().join());
            assertEquals(3, calls.get());
            assertEquals(List.of(), new ArrayList<>(errors));
        } finally {
            server.stop(0);
        }
    }
}
