package com.alibaba.qwen.code.runtimebroker.adapter;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.RuntimeBrokerTestAccess;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocolTest;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHookProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMcpProtocol;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: HttpRuntimeTransport（runtime-http モジュール。Broker から Runtime（ワーカー）への
// HTTP 通信をすべて担うクラス）の総合的な単体テスト。JDK 内蔵の com.sun.net.httpserver.HttpServer で
// 127.0.0.1 上にスタブ Runtime を立て、送信内容（パス・ヘッダー・JSON 本文）と、応答の検証・分類を確認する。
// 対象となる通信の種類:
// - attestation（attest）: Runtime が「正しいリース・Seed・スコープで起動した本物か」を証明させる要求
// - ツール実行 v2 / v3（execute / status / cancel / acknowledge）、MCP・Hook の中継、コンテキスト設定（install）
// - 外部ワークスペースのドレイン停止（stopExternalWorkspaceDrained）
// 共通の検証観点:
// - 応答は Cache-Control: no-store かつ application/json の JSON で、閉じたスキーマ（未知キー禁止）に合うこと
// - サイズ上限・タイムアウト超過時は接続を閉じ、失敗を「再試行可能（retryable）/ 不可」に正しく分類すること
// - リダイレクトを決して追わない（Bearer トークン等の秘密を別ホストへ漏らさないため）
// - TypeScript 側と共有する契約フィクスチャ（managed-runtime-attestation-v2 / managed-runtime-tool-v2 の
//   *.fixtures.json）どおりの要求・応答になること（言語間の契約を同じデータで検証する）
class HttpRuntimeTransportTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    private HttpServer server;    // 【補足】以下のフィールドはスタブサーバー（別スレッドで動く）とテスト本体の間で値をやり取りするためのもの。
    // reply: 次に返す応答、captured*: 最後に受けたリクエストの本文・ヘッダー・パス、
    // requested: 最初のリクエストが届いたことを待つラッチ、requestCount: 受信数、
    // droppedResponses: 最初の N 件は応答せず接続を切る（EOF を発生させてリトライ挙動を試す）ための設定。

    private HttpRuntimeTransport transport;
    private JsonNode suite;
    private JsonNode toolSuite;
    private final AtomicReference<Reply> reply = new AtomicReference<>();
    private final AtomicReference<byte[]> captured = new AtomicReference<>();
    private final AtomicReference<String> capturedAuthorization =
            new AtomicReference<>();
    private final AtomicReference<String> capturedCacheControl =
            new AtomicReference<>();
    private final AtomicReference<String> capturedPath =
            new AtomicReference<>();
    private final AtomicReference<Headers> capturedHeaders =
            new AtomicReference<>();
    private final CountDownLatch requested = new CountDownLatch(1);
    private final AtomicInteger requestCount = new AtomicInteger();
    private final AtomicInteger droppedResponses = new AtomicInteger();

    // 【補足】各テスト前に共有契約フィクスチャ（attestation v2 / tool v2）を読み込み、空きポートでスタブサーバーを起動する。
    // デフォルトのハンドラーは全パスで受信内容を記録し、reply に設定した応答（状態コード・本文・ヘッダー）を返す。
    @BeforeEach
    void setUp() throws IOException {
        suite = JSON.readTree(ManagedRuntimeAttestationConformanceTest
                .contractDirectory()
                .resolve("managed-runtime-attestation-v2.fixtures.json")
                .toFile());
        toolSuite = JSON.readTree(ManagedRuntimeAttestationConformanceTest
                .contractDirectory()
                .resolve("managed-runtime-tool-v2.fixtures.json")
                .toFile());
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            requested.countDown();
            captured.set(exchange.getRequestBody().readAllBytes());
            capturedAuthorization.set(exchange.getRequestHeaders()
                    .getFirst("Authorization"));
            capturedCacheControl.set(exchange.getRequestHeaders()
                    .getFirst("Cache-Control"));
            capturedPath.set(exchange.getRequestURI().getRawPath());
            capturedHeaders.set(exchange.getRequestHeaders());
            if (requestCount.incrementAndGet() <= droppedResponses.get()) {
                exchange.close();
                return;
            }
            Reply planned = reply.get();
            exchange.getResponseHeaders().set("Cache-Control",
                    planned.cacheControl);
            exchange.getResponseHeaders().set("Content-Type",
                    planned.contentType);
            exchange.sendResponseHeaders(planned.status, planned.body.length);
            exchange.getResponseBody().write(planned.body);
            exchange.close();
        });
        server.start();
        transport = new HttpRuntimeTransport();
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    // 【補足】外部ワークスペース（external-workspace）型の配置要求を作る。ドレイン停止系テストで使う。
    private static RuntimeProvisionRequest externalRequest() {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant-a", "workspace-a", "1", "/workspace/storage",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session"), "session-a", "external-workspace", "workspace-a");
    }

    // 【補足】attest パスに、指定の request / seed から計算した「正しい」attestation 応答を返すハンドラーを登録する。
    // ドレイン停止は必ず attestation（相手の本人確認）を先に行うため、その前提を満たすための準備。
    private void externalAttestation(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        server.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            captured.set(exchange.getRequestBody().readAllBytes());
            byte[] body = JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                    ManagedContextProtocol.boot(request, seed).toWire()));
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
    }

    // 【補足】外部ワークスペースのドレイン停止に成功した（state=drained）ときの正しい応答 JSON。
    // proof は外部公開物（external-publication）の証明（リソース ID・サイズ・ダイジェスト）。
    private static String externalDrained() {
        return "{\"protocolVersion\":2,\"state\":\"drained\",\"proof\":{"
                + "\"resourceId\":\"f120dc54-3d91-4dbb-84e3-3ca1127a883c\",\"kind\":\"external-publication\","
                + "\"schemaVersion\":1,\"byteLength\":231,\"digest\":\"" + "a".repeat(64) + "\"},\"receipts\":[]}";
    }

    // 【補足】正常系: attestation の後に停止要求（EXTERNAL_STOP_PATH）を送り、本文は {protocolVersion:2, channel:"all"}、
    // ヘッダーには Bearer トークン・リース ID・エポック・ストレージのリビジョン・起動時の incarnation（起動世代）が付くこと。
    // 応答側に incarnation が無くても受け付ける。
    @Test
    void externalDrainAttestsThenPostsFixedBootHeadersWithoutRequiringAResponseIncarnation() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        externalAttestation(request, seed);
        reply.set(json(200, externalDrained().getBytes(StandardCharsets.UTF_8)));
        transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals(HttpRuntimeTransport.EXTERNAL_STOP_PATH, capturedPath.get());
        assertEquals(Map.of("protocolVersion", 2, "channel", "all"), JsonCodec.parseObject(captured.get(), "stop"));
        assertEquals("Bearer " + seed.getToken(), capturedAuthorization.get());
        assertEquals("no-store", capturedCacheControl.get());
        assertEquals("application/json", capturedHeaders.get().getFirst("Content-Type"));
        assertEquals(seed.getLeaseId(), capturedHeaders.get().getFirst("X-Qwen-Managed-Lease-Id"));
        assertEquals(Long.toString(seed.getEpoch()), capturedHeaders.get().getFirst("X-Qwen-Managed-Lease-Epoch"));
        assertEquals("3", capturedHeaders.get().getFirst("X-Qwen-Managed-Storage-Revision"));
        assertEquals(seed.getGatewayIncarnation(), capturedHeaders.get().getFirst("X-Qwen-Managed-Runtime-Incarnation"));
    }

    // 【補足】応答の receipts（チャネルごとの公開受領記録）は正しい形なら受け付け、
    // channelId がパス風（../private）、キー名が違う、receipt に余計なキーがある場合は 400（再試行不可）で拒否する。
    @Test
    void externalDrainAcceptsPublicationReceiptsButRejectsMalformedEntries() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        externalAttestation(request, seed);
        ObjectNode body = (ObjectNode) JSON.readTree(externalDrained());
        ObjectNode receipt = body.putArray("receipts").addObject();
        String channelId = "d349deae-7931-48c2-9f22-39c340bbaaf9";
        receipt.put("channelId", channelId);
        receipt.set("receipt", body.get("proof").deepCopy());
        String valid = JSON.writeValueAsString(body);
        reply.set(json(200, valid.getBytes(StandardCharsets.UTF_8)));
        transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);
        for (String invalid : List.of(valid.replace(channelId, "../private"),
                valid.replace("\"receipt\":", "\"unexpected\":"),
                valid.replace("\"receipt\":{", "\"receipt\":{\"extra\":true,"))) {
            reply.set(json(200, invalid.getBytes(StandardCharsets.UTF_8)));
            var failure = assertThrows(ExecutionException.class,
                    () -> transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                            .toCompletableFuture().get(2, TimeUnit.SECONDS));
            var refusal = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(400, refusal.getStatusCode());
            assertFalse(refusal.isRetryable());
        }
    }

    // 【補足】ワーカーが unknown（状態不明）や undrained（まだドレインしていないチャネルがある）と答えた場合は、
    // 「今はまだ無理」なので 503 managed_runtime_unavailable（再試行可）に分類する。
    @Test
    void externalDrainKeepsWorkerUncertaintyAndPendingChannelsRetryable() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        externalAttestation(request, seed);
        for (String body : List.of("{\"protocolVersion\":2,\"state\":\"unknown\"}",
                "{\"protocolVersion\":2,\"state\":\"undrained\","
                        + "\"channels\":[\"d349deae-7931-48c2-9f22-39c340bbaaf9\"]}")) {
            reply.set(json(200, body.getBytes(StandardCharsets.UTF_8)));
            var failure = assertThrows(ExecutionException.class,
                    () -> transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                            .toCompletableFuture().get(2, TimeUnit.SECONDS));
            var pending = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertEquals(503, pending.getStatusCode());
            assertEquals("managed_runtime_unavailable", pending.getCode());
            assertTrue(pending.isRetryable());
        }
    }

    // 【補足】ドレイン応答の厳密な検証を網羅的に確認する。拒否されるべき例:
    // - 余計なキー、不正なチャネル名、空の receipt、receipts と channels の同居
    // - 数値の表記ゆれ（1.0、1.00000000000000001）や範囲外の byteLength（0 や 64MiB+1）
    // - 種類違いの proof、パス風 ID、大文字のダイジェスト、重複キー（JSON パーサーによって解釈が分かれ曖昧になるため）
    // - 末尾に余計なデータ、64KiB の空白（応答サイズ上限超え）
    // - HTTP レベルの不正: 409、text/plain、Cache-Control: public、不正な UTF-8
    @Test
    void externalDrainRejectsAmbiguousOrNonFileProofsAndUnboundedReplies() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        externalAttestation(request, seed);
        String valid = externalDrained();
        List<String> invalid = List.of(
                "{\"protocolVersion\":2,\"state\":\"unknown\",\"extra\":true}",
                "{\"protocolVersion\":2,\"state\":\"undrained\",\"channels\":[\"shell\"]}",
                valid.replace("\"receipts\":[]", "\"receipts\":[{}]"),
                valid.replace("\"receipts\":[]", "\"receipts\":[],\"channels\":[]"),
                valid.replace("\"schemaVersion\":1", "\"schemaVersion\":1.0"),
                valid.replace("\"byteLength\":231", "\"byteLength\":0"),
                valid.replace("\"byteLength\":231", "\"byteLength\":67108865"),
                valid.replace("\"byteLength\":231", "\"byteLength\":1.00000000000000001"),
                valid.replace("external-publication", "managed-tool-result-manifest"),
                valid.replace("f120dc54-3d91-4dbb-84e3-3ca1127a883c", "../private"),
                valid.replace("a".repeat(64), "A".repeat(64)),
                valid.replace("\"state\":\"drained\"", "\"state\":\"unknown\",\"state\":\"drained\""),
                valid.replace("\"schemaVersion\":1", "\"schemaVersion\":2,\"schemaVersion\":1"),
                valid + "{}", valid + " ".repeat(64 * 1024));
        for (String body : invalid) {
            reply.set(json(200, body.getBytes(StandardCharsets.UTF_8)));
            assertThrows(ExecutionException.class, () -> transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS), body.substring(0, Math.min(body.length(), 150)));
        }
        for (Reply malformed : List.of(json(409, valid.getBytes(StandardCharsets.UTF_8)),
                new Reply(200, valid.getBytes(StandardCharsets.UTF_8), "no-store", "text/plain"),
                new Reply(200, valid.getBytes(StandardCharsets.UTF_8), "public", "application/json"),
                json(200, new byte[] {(byte) 0xc3, 0x28}))) {
            reply.set(malformed);
            assertThrows(ExecutionException.class, () -> transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
        }
    }

    // 【補足】秘密（Bearer トークン）を送る前の安全確認:
    // 1. attestation が別の起動（other-boot）を名乗れば、停止要求は 1 件も送らない
    // 2. リダイレクトを追う設定の HttpClient や、エンドポイントを書き換える resolver を渡されたら、
    //    attestation すら送らず IllegalArgumentException（トークンが意図しない宛先へ流れるのを防ぐ）
    @Test
    void externalDrainRefusesWrongAttestationAndRedirectingClientsBeforeSendingSecrets() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        var other = new RuntimeProvisionSeed(seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(), "other-boot",
                seed.getLeaseId(), seed.getEpoch(), seed.getToken());
        externalAttestation(request, other);
        assertThrows(ExecutionException.class, () -> transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals(0, requestCount.get(), "wrong attestation must never reach stop");
        captured.set(null);
        var redirects = new HttpRuntimeTransport(HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build());
        assertThrows(IllegalArgumentException.class,
                () -> redirects.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3));
        var redirectedEndpoint = new HttpRuntimeTransport(ignored -> URI.create("http://127.0.0.1:1/"));
        assertThrows(IllegalArgumentException.class,
                () -> redirectedEndpoint.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3));
        assertNull(captured.get(), "redirect policy and endpoint must be checked before attestation");
    }

    // 【補足】停止要求に 307 リダイレクトが返っても追わないこと。追ってしまうと Authorization ヘッダーが
    // 攻撃者の用意した「資格情報の受け皿（credential sink）」サーバーへ送られる恐れがある。sinkHits=0 で確認。
    @Test
    void externalDrainNeverFollowsTheStopRedirectToACredentialSink() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        externalAttestation(request, seed);
        AtomicInteger sinkHits = new AtomicInteger();
        HttpServer sink = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        sink.createContext("/", exchange -> {
            sinkHits.incrementAndGet();
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
        });
        sink.start();
        server.createContext(HttpRuntimeTransport.EXTERNAL_STOP_PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Location", "http://127.0.0.1:" + sink.getAddress().getPort() + "/");
            // 【補足】↑ 停止要求への応答で、資格情報を盗もうとする sink サーバーへ 307 リダイレクトさせる。
            exchange.sendResponseHeaders(307, -1);
            exchange.close();
        });
        try {
            assertThrows(ExecutionException.class, () -> transport.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
            assertEquals(0, sinkHits.get());
        } finally {
            sink.stop(0);
        }
    }

    // 【補足】応答本文を少しずつ送り続ける「遅いサーバー」に対して、
    // - attestation 中に呼び出し側が Future を cancel した場合
    // - 停止要求中に要求タイムアウト（500ms）を超えた場合
    // のどちらでも、返した Future だけでなく実際の HTTP ソケットが閉じられること（サーバー側の書き込みが IOException になる）
    // を確認する。ソケットを閉じないと、放置された接続がリソースを食い続けるため。
    @Test
    void externalDrainDeadlineAndCancellationCloseTheActiveSocket() throws Exception {
        var request = externalRequest();
        var seed = ManagedContextProtocolTest.seed();
        for (boolean cancelAttestation : new boolean[] {true, false}) {
            if (!cancelAttestation) {
                externalAttestation(request, seed);
            }
            String path = cancelAttestation ? ManagedContextProtocol.ATTEST_PATH : HttpRuntimeTransport.EXTERNAL_STOP_PATH;
            CountDownLatch started = new CountDownLatch(1);
            CountDownLatch closed = new CountDownLatch(1);
            server.createContext(path, exchange -> {
                exchange.getRequestBody().readAllBytes();
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, 0);
                started.countDown();
                try (OutputStream out = exchange.getResponseBody()) {
                    for (int tick = 0; tick < 100; tick++) {
                        out.write(' ');
                        out.flush();
                        Thread.sleep(20);
                    }
                } catch (IOException gone) {
                    closed.countDown();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } finally {
                    exchange.close();
                }
            });
            var bounded = new HttpRuntimeTransport(HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build(),
                    Duration.ofMillis(cancelAttestation ? 5000 : 500));
            var pending = bounded.stopExternalWorkspaceDrained(contextLease(seed), request, seed, 3).toCompletableFuture();
            try {
                assertTrue(started.await(2, TimeUnit.SECONDS));
                if (cancelAttestation) {
                    assertTrue(pending.cancel(true));
                } else {
                    assertThrows(ExecutionException.class, () -> pending.get(2, TimeUnit.SECONDS));
                }
                assertTrue(closed.await(2, TimeUnit.SECONDS), "active HTTP socket must close, not just the returned future");
            } finally {
                pending.cancel(true);
                server.removeContext(path);
            }
        }
    }

    // 【補足】MCP（Model Context Protocol）サーバーの回収要求（reclaimMcp）: 本文は protocolVersion と runtimeSessionId の
    // 2 キーだけ。Runtime が 409 で拒否したら、その失敗をそのまま呼び出し元に伝える。
    @Test
    void mcpReclamationNamesOnlyTheRuntimeSessionAndSurfacesARefusal() throws Exception {
        var lease = toolLease(server.getAddress().getPort());
        var session = toolSession();
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "reclaimed", true))));
        transport.reclaimMcp(lease, session).toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals(ManagedMcpProtocol.RECLAIM_PATH, capturedPath.get());
        JsonNode wire = JSON.readTree(captured.get());
        assertEquals(2, wire.size());
        assertEquals(1, wire.required("protocolVersion").intValue());
        assertEquals(session.getRuntimeSessionId(), wire.required("runtimeSessionId").textValue());
        assertEquals("Bearer " + lease.getToken(), capturedAuthorization.get());
        reply.set(json(409, JsonCodec.encode(Map.of("code", "managed_mcp_drain_unknown"))));
        assertThrows(ExecutionException.class,
                () -> transport.reclaimMcp(lease, session).toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    // 【補足】MCP サーバー定義の一覧取得（mcpDefinitions）: attestation 済みリースで送り、本文はテナント・ワークスペース等 3 キー。
    // 応答に command / args / env / url / headers（起動レシピ = 秘密を含み得る内部情報）が含まれていたら拒否する。
    // serverRevision が整数でない・0・JavaScript の安全な整数範囲（2^53）を超える場合も managed_mcp_response_invalid。
    @Test
    void inventoryUsesTheAttestedLeaseAndRejectsPrivateRecipeFields() throws Exception {
        var request = ManagedContextProtocolTest.request();
        var seed = ManagedContextProtocolTest.seed();
        var binding = ready(request, seed, contextLease(seed));
        var pin = new LinkedHashMap<String, Object>(Map.of("serverId", "docs", "serverRevision", 1,
                "definitionDigest", "a".repeat(64), "transport", "stdio"));
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1, "servers", List.of(pin)))));
        assertEquals(1, transport.mcpDefinitions(binding).toCompletableFuture().get(2, TimeUnit.SECONDS).size());
        assertEquals(ManagedMcpProtocol.DEFINITIONS_PATH, capturedPath.get());
        JsonNode body = JSON.readTree(captured.get());
        assertEquals(3, body.size());
        assertEquals(request.getScope().getTenantId(), body.path("tenantId").asText());
        assertEquals(request.getScope().getWorkspaceId(), body.path("workspaceId").asText());
        assertEquals("Bearer " + binding.getLease().getToken(), capturedAuthorization.get());
        for (String privateField : List.of("command", "args", "env", "url", "headers")) {
            var leaked = new LinkedHashMap<>(pin);
            leaked.put(privateField, "private");
            reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1, "servers", List.of(leaked)))));
            assertThrows(ExecutionException.class,
                    () -> transport.mcpDefinitions(binding).toCompletableFuture().get(2, TimeUnit.SECONDS));
        }
        for (Number invalid : List.of(new BigDecimal("1.00000000000000000000001"), 0, 9_007_199_254_740_992L)) {
            var changed = new LinkedHashMap<>(pin);
            changed.put("serverRevision", invalid);
            reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1, "servers", List.of(changed)))));
            var refusal = assertThrows(ExecutionException.class,
                    () -> transport.mcpDefinitions(binding).toCompletableFuture().get(2, TimeUnit.SECONDS));
            assertEquals("managed_mcp_response_invalid", ((RuntimeBrokerException) refusal.getCause()).getCode());
        }
    }

    // 【補足】ツール v2 の ACK: 元の reference（4 キー）だけを送り、ツール入力（input）は再送しない。
    // 別 Session の reference は送信前に拒否し、ACK に対して executing のような不正な状態が返れば失敗にする。
    @Test
    void acknowledgesOnlyTheOriginalV2ReferenceWithoutResendingInput() throws Exception {
        var lease = toolLease(server.getAddress().getPort());
        var session = toolSession();
        var reference = toolReference();
        for (String state : List.of("acknowledged", "unknown")) {
            reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 2, "state", state))));
            transport.acknowledgeV2(lease, session, reference).toCompletableFuture().get(2, TimeUnit.SECONDS);
            assertEquals(HttpRuntimeTransport.ACKNOWLEDGE_PATH, capturedPath.get());
            JsonNode wire = JSON.readTree(captured.get());
            assertEquals(2, wire.size());
            assertEquals(4, wire.required("reference").size());
            assertEquals(reference.get("argsDigest"), wire.required("reference").required("argsDigest").asText());
            assertFalse(wire.required("reference").has("input"));
        }
        var other = new LinkedHashMap<>(reference);
        other.put("sessionId", "another-session");
        assertThrows(IllegalArgumentException.class, () -> transport.acknowledgeV2(lease, session, other));
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 2, "state", "executing"))));
        assertThrows(ExecutionException.class,
                () -> transport.acknowledgeV2(lease, session, reference).toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    // 【補足】ツール v3 で未起動（not_started）と確定した実行の ACK。公開物がないので receipt の manifest は null。
    // receipt はそのまま送られ、manifest を持つ（＝未起動と矛盾する）receipt は送信前に拒否する。
    @Test
    void acknowledgesADurableV3NoStartWithANullPublicationReceipt() throws Exception {
        Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", "not_started", "responseParts", List.of()));
        result.put("capture", null);
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 3, "toolResult", "managed-tool-result/1",
                "state", "settled", "result", result))));
        Map<String, Object> receipt = new LinkedHashMap<>(Map.of("executionCallId", "execution", "deliveryStatus", "committed"));
        receipt.put("manifest", null);
        receipt.put("historyRevision", null);
        var lease = toolLease(server.getAddress().getPort());
        assertEquals("settled", transport.acknowledgeV3(lease, toolSession(), toolReference(), receipt)
                .toCompletableFuture().get(2, TimeUnit.SECONDS).get("state"));
        assertEquals(HttpRuntimeTransport.V3_ACKNOWLEDGE_PATH, capturedPath.get());
        assertEquals(receipt, JsonCodec.parseObject(captured.get(), "request").get("receipt"));
        var conflicting = new LinkedHashMap<>(receipt);
        conflicting.put("manifest", Map.of("resourceId", "manifest"));
        assertThrows(IllegalArgumentException.class,
                () -> transport.acknowledgeV3(lease, toolSession(), toolReference(), conflicting));
    }

    // 【補足】エンドポイント解決関数（endpointResolver: リースの URI を実際の送信先に読み替える仕組み）を使っても、
    // 旧来の attestation（HttpRuntimeTransport.PATH）とコンテキスト用 attestation（ATTEST_PATH）の両方が
    // 正しいパスに送られ、元のリースオブジェクトのエンドポイントは書き換えられないこと。
    @Test
    void resolvesBothAttestationProtocolsWithoutRewritingTheOriginalLease() throws Exception {
        URI forwarded = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
        // 【補足】どのリースを渡しても、実際の送信先はこのスタブサーバー（forwarded）に読み替えられる。
        var routed = new HttpRuntimeTransport(ignored -> forwarded);
        reply.set(json(200, JSON.writeValueAsBytes(successBody())));
        assertEquals(suite.required("identity").required("runtimeInstanceId").textValue(),
                attest(routed, 1).toCompletableFuture().get(2, TimeUnit.SECONDS).getRuntimeInstanceId());
        assertEquals(HttpRuntimeTransport.PATH, capturedPath.get());
        var request = ManagedContextProtocolTest.request();
        var seed = ManagedContextProtocolTest.seed();
        var remoteLease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:2"),
                // 【補足】ポート 2 は実在しない宛先。resolver が読み替えるので実際にはここへ送られない。
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
        reply.set(json(200, JsonCodec.encode(ManagedContextProtocol.attestationResponse(
                ManagedContextProtocol.boot(request, seed).toWire()))));
        routed.attest(remoteLease, request, seed).toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals(ManagedContextProtocol.ATTEST_PATH, capturedPath.get());
        assertEquals(URI.create("http://127.0.0.1:2/"), remoteLease.getEndpoint());
        // 【補足】↑ 読み替え後も、リースが持つエンドポイント自体は元のまま（末尾 / は正規化によるもの）。
    }

    // 【補足】attestation は読み取り専用（副作用なし）なので、接続が応答前に切れた（EOF）場合に 1 回だけ再試行する。
    // 1 回目を droppedResponses で切断し、2 回目で成功、送信内容・ヘッダーも正しいことを確認する。
    @Test
    void retriesOnlyOneEofForReadOnlyContextAttestation() throws Exception {
        var request = ManagedContextProtocolTest.request();
        var seed = ManagedContextProtocolTest.seed();
        var boot = ManagedContextProtocol.boot(request, seed);
        reply.set(json(200, JsonCodec.encode(ManagedContextProtocol.attestationResponse(boot.toWire()))));
        droppedResponses.set(1);
        assertEquals(request.getStorageId(), transport.attest(contextLease(seed), request, seed)
                .toCompletableFuture().get(2, TimeUnit.SECONDS).getStorageId());
        assertEquals(2, requestCount.get());
        assertEquals(JSON.valueToTree(ManagedContextProtocol.attestationRequest(boot.toWire())),
                JSON.readTree(captured.get()));
        assertEquals("Bearer " + seed.getToken(), capturedAuthorization.get());
        assertEquals(seed.getLeaseId(), capturedHeaders.get().getFirst("X-Qwen-Managed-Lease-Id"));
    }

    // 【補足】ずっと切断され続ける場合は 2 回で諦め、managed_runtime_unavailable にする（無限リトライしない）。
    @Test
    void stopsAfterTheSecondAttestationEof() {
        droppedResponses.set(Integer.MAX_VALUE);
        var error = assertThrows(ExecutionException.class, () -> transport.attest(
                contextLease(ManagedContextProtocolTest.seed()), ManagedContextProtocolTest.request(),
                ManagedContextProtocolTest.seed()).toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals("managed_runtime_unavailable", ((RuntimeBrokerException) error.getCause()).getCode());
        assertEquals(2, requestCount.get());
    }

    // 【補足】リトライしても要求の期限（1 秒）は最初の試行と共有され、リトライごとにリセットされないこと。
    // 1 回目で 600ms 待たせてから切断 → 2 回目は応答しないので、合計 1 秒前後で失敗する（700ms 以内に結果が出る）。
    // 期限がリセットされると、遅いサーバーに対して待ち時間が試行回数分だけ伸びてしまう。
    @Test
    void sharesTheHttpDeadlineAcrossAnAttestationRetry() throws Exception {
        var firstReceived = new CountDownLatch(1);
        var retryReceived = new CountDownLatch(1);
        var closeFirst = new CompletableFuture<Void>();
        var closeSecond = new CompletableFuture<Void>();
        var requests = new AtomicInteger();
        var stalled = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        stalled.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            if (requests.incrementAndGet() == 1) {
                firstReceived.countDown();
                closeFirst.join();
            } else {
                retryReceived.countDown();
                closeSecond.join();
            }
            exchange.close();
        });
        stalled.start();
        try {
            var client = new HttpRuntimeTransport(HttpClient.newHttpClient(), Duration.ofSeconds(1));
            var seed = ManagedContextProtocolTest.seed();
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:" + stalled.getAddress().getPort()),
                    // 【補足】↑ 1 回目・2 回目とも応答を保留するスタブサーバーへ向ける。
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var pending = client.attest(lease, ManagedContextProtocolTest.request(), seed).toCompletableFuture();
            assertTrue(firstReceived.await(2, TimeUnit.SECONDS));
            Thread.sleep(600);
            closeFirst.complete(null);
            assertTrue(retryReceived.await(2, TimeUnit.SECONDS));
            var error = assertThrows(ExecutionException.class, () -> pending.get(700, TimeUnit.MILLISECONDS));
            assertEquals("managed_runtime_unavailable", ((RuntimeBrokerException) error.getCause()).getCode());
            assertEquals(2, requests.get());
        } finally {
            closeFirst.complete(null);
            closeSecond.complete(null);
            stalled.stop(0);
        }
    }

    // 【補足】コンテキストの設定（installContext）は Runtime の状態を変更する操作なので、EOF でも再試行しない
    // （サーバー側で実は適用済みかもしれず、二重適用を避けるため）。リクエストは 1 回だけ。
    @Test
    void doesNotRetryContextMutationAfterEof() {
        var request = ManagedContextProtocolTest.request();
        var seed = ManagedContextProtocolTest.seed();
        var runtime = ready(request, seed, contextLease(seed));
        var session = on(runtime, session("session", request));
        droppedResponses.set(1);
        var error = assertThrows(ExecutionException.class, () -> transport.installContext(runtime, session,
                "op", ManagedContextProtocolTest.binding()).toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals("managed_runtime_unavailable", ((RuntimeBrokerException) error.getCause()).getCode());
        assertEquals(1, requestCount.get());
    }

    // 【補足】コンテキスト用 attestation とインストール受領記録（receipt）の厳密な検証:
    // - attestation 応答からどのフィールドを 1 つ欠いても拒否
    // - receipt のどのフィールドを別の値（数値なら微妙に違う 4.0000000000000000001）に変えても拒否、余計なキーも拒否
    // - Session ID に中国語や 4 バイト文字（𝄞: サロゲートペア）を含んでもそのまま送受信できる
    @Test
    void admitsOnlyTheExactV3AttestationAndInstallationReceipt() throws Exception {
        RuntimeProvisionRequest request = ManagedContextProtocolTest.request();
        RuntimeProvisionSeed seed = ManagedContextProtocolTest.seed();
        RuntimeLease lease = contextLease(seed);
        Map<String, Object> boot = ManagedContextProtocol.boot(request, seed).toWire();
        Map<String, Object> proof = ManagedContextProtocol.attestationResponse(boot);
        reply.set(json(200, JsonCodec.encode(proof)));
        assertEquals(request.getStorageId(), transport.attest(lease, request, seed)
                .toCompletableFuture().get(2, TimeUnit.SECONDS).getStorageId());
        assertEquals(ManagedContextProtocol.ATTEST_PATH, capturedPath.get());
        assertEquals(JSON.valueToTree(ManagedContextProtocol.attestationRequest(boot)),
                JSON.readTree(captured.get()));
        for (String field : proof.keySet()) {
            Map<String, Object> wrong = new LinkedHashMap<>(proof);
            wrong.remove(field);
            reply.set(json(200, JsonCodec.encode(wrong)));
            assertThrows(ExecutionException.class, () -> transport.attest(lease, request, seed)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS), field);
        }
        var binding = ManagedContextProtocolTest.binding();
        RuntimeBindingRecord runtime = ready(request, seed, lease);
        RuntimeSessionRecord session = on(runtime, session("会话-𝄞", request));
        Map<String, Object> receipt = ManagedContextProtocol.receipt(seed, "op-1", "会话-𝄞", binding);
        reply.set(json(200, JsonCodec.encode(receipt)));
        assertTrue(BrokerValues.sameJsonMap(receipt, transport.installContext(runtime, session,
                "op-1", binding).toCompletableFuture().get(2, TimeUnit.SECONDS)));
        assertEquals(ManagedContextProtocol.CONTEXT_PATH, capturedPath.get());
        assertEquals("会话-𝄞", JSON.readTree(captured.get()).required("sessionId").asText());
        for (String field : receipt.keySet()) {
            Map<String, Object> wrong = new LinkedHashMap<>(receipt);
            wrong.put(field, receipt.get(field) instanceof Number
                    ? new BigDecimal("4.0000000000000000001") : "wrong");
            reply.set(json(200, JsonCodec.encode(wrong)));
            assertThrows(ExecutionException.class, () -> transport.installContext(runtime, session,
                    "op-1", binding).toCompletableFuture().get(2, TimeUnit.SECONDS), field);
        }
        Map<String, Object> extra = new LinkedHashMap<>(receipt);
        extra.put("unexpected", true);
        reply.set(json(200, JsonCodec.encode(extra)));
        assertThrows(ExecutionException.class, () -> transport.installContext(runtime, session,
                "op-1", binding).toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    // 【補足】コンテキスト系クライアントのエラー分類:
    // - 409 で managed_context_unavailable / conflict が返れば、そのコードを保ちつつ再試行不可。相手の詳細メッセージ
    //   （private detail）は例外メッセージに含めない（内部情報の漏えい防止）
    // - 404 / 405 はエンドポイントが存在しない古い Runtime とみなし managed_runtime_incompatible
    // - 本文が BODY_LIMIT_BYTES を超えたら 413
    // - 不正なサロゲート文字を含む Session ID はインストール要求を組み立てる段階で拒否
    @Test
    void contextClientBoundsBodiesRejectsOldPeersAndPreservesSessionRefusals() throws Exception {
        RuntimeProvisionRequest request = ManagedContextProtocolTest.request();
        RuntimeProvisionSeed seed = ManagedContextProtocolTest.seed();
        RuntimeLease lease = contextLease(seed);
        RuntimeBindingRecord runtime = ready(request, seed, lease);
        RuntimeSessionRecord session = on(runtime, session("session", request));
        for (String code : List.of("managed_context_unavailable", "managed_context_conflict")) {
            reply.set(json(409, JsonCodec.encode(Map.of("code", code, "error", "private detail"))));
            ExecutionException error = assertThrows(ExecutionException.class, () -> transport
                    .installContext(runtime, session, "op", ManagedContextProtocolTest.binding())
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
            RuntimeBrokerException failure = (RuntimeBrokerException) error.getCause();
            assertEquals(code, failure.getCode());
            assertFalse(failure.isRetryable());
            assertFalse(failure.getMessage().contains("private detail"));
        }
        for (int status : List.of(404, 405)) {
            reply.set(json(status, "{}".getBytes(StandardCharsets.UTF_8)));
            ExecutionException error = assertThrows(ExecutionException.class, () -> transport
                    .attest(lease, request, seed).toCompletableFuture().get(2, TimeUnit.SECONDS));
            assertEquals("managed_runtime_incompatible", ((RuntimeBrokerException) error.getCause()).getCode());
            assertEquals(ManagedContextProtocol.ATTEST_PATH, capturedPath.get());
        }
        reply.set(json(200, new byte[HttpRuntimeTransport.BODY_LIMIT_BYTES + 1]));
        ExecutionException error = assertThrows(ExecutionException.class, () -> transport.installContext(
                runtime, session, "op", ManagedContextProtocolTest.binding())
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals(413, ((RuntimeBrokerException) error.getCause()).getStatusCode());
        assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.installation(
                request, "op", "bad\ud800", ManagedContextProtocolTest.binding()));
    }

    // 【補足】installContext は「Session が属する配置（placement）の、READY な Runtime」に対してだけ送れること。
    // refused に列挙した誤った組み合わせ（別バインディング、後の世代、別ルート、別ワークスペース、別 Harness、
    // RECOVERY_BLOCKED / LOST、ドレイン要求中）や、離脱中の Session はすべて送信前に IllegalArgumentException。
    // 誤った Runtime にコンテキストを入れると、別ユーザー・別ワークスペースの設定が混ざる重大事故になるため。
    // 最後に、ACQUIRING 中の Session と、セッション分離時の自分の Harness の Runtime では送信できることを確認する。
    @Test
    void installsOnlyOnTheReadyRuntimeOfTheSessionsPlacement() throws Exception {
        RuntimeProvisionRequest request = ManagedContextProtocolTest.request();
        RuntimeProvisionSeed seed = ManagedContextProtocolTest.seed();
        RuntimeLease lease = contextLease(seed);
        RuntimeScope other = new RuntimeScope("tenant-a", "workspace-b", "7",
                "/runtime/workspaces/workspace-b", request.getScope().getCapabilityDigest(),
                "workspace");
        RuntimeScope isolated = new RuntimeScope("tenant-a", "workspace-a", "7",
                request.getScope().getCanonicalCwd(), request.getScope().getCapabilityDigest(),
                "session");
        RuntimeProvisionRequest harnessB = new RuntimeProvisionRequest(isolated, "harness-b",
                request.getProvisionerKind(), request.getStorageId());
        RuntimeBindingRecord runtime = ready(request, seed, lease);
        RuntimeSession session = session("session", request);
        var binding = ManagedContextProtocolTest.binding();
        RuntimeScope otherRoot = new RuntimeScope("tenant-a", "workspace-a", "7",
                "/runtime/workspaces/other-root", request.getScope().getCapabilityDigest(),
                "workspace");
        RuntimeBindingRecord otherRootRuntime = ready(new RuntimeProvisionRequest(otherRoot, null,
                request.getProvisionerKind(), request.getStorageId()), seed, lease);
        RuntimeBindingRecord otherRuntime = ready(new RuntimeProvisionRequest(other, null,
                request.getProvisionerKind(), request.getStorageId()), seed, lease);
        RuntimeBindingRecord harnessBRuntime = ready(harnessB, seed, lease);
        RuntimeSession isolatedSession = new RuntimeSession("harness", "session", "bootstrap",
                isolated);
        List<Runnable> refused = List.of(
                // Another binding of the same placement, as when two storages
                // serve one scope, and this binding at a later generation.
                // 一つのスコープに二つのストレージが対応する場合のような、同じ配置の別のバインディングと、
                // このバインディングの後続世代。
                () -> transport.installContext(runtime, new RuntimeSessionRecord(session,
                        "binding-2", runtime.getGeneration(), RuntimeSessionRecord.State.READY, 0,
                        Instant.now()), "op", binding),
                () -> transport.installContext(runtime, new RuntimeSessionRecord(session,
                        runtime.getBindingId(), runtime.getGeneration() + 1,
                        RuntimeSessionRecord.State.READY, 0, Instant.now()), "op", binding),
                // The same Workspace and storage mounted at another root, which
                // only the placement check can tell apart.
                // 同じ Workspace とストレージを別のルートにマウントした場合。区別できるのは配置の検査だけで
                // ある。
                () -> transport.installContext(otherRootRuntime, on(otherRootRuntime, session),
                        "op", binding),
                // The Runtime of another Workspace.
                // 別の Workspace の Runtime。
                () -> transport.installContext(otherRuntime, on(otherRuntime, session), "op",
                        binding),
                // Under session isolation, the Runtime of another Harness Session.
                // セッション分離時の、別の Harness セッションの Runtime。
                () -> transport.installContext(harnessBRuntime,
                        on(harnessBRuntime, isolatedSession), "op", binding),
                // A binding that keeps its lease but no longer serves.
                // リースを保持しているがサービスを提供しなくなったバインディング。
                () -> transport.installContext(runtime.withState(
                        RuntimeBindingRecord.State.RECOVERY_BLOCKED, lease, Instant.now()),
                        on(runtime, session), "op", binding),
                () -> transport.installContext(runtime.withState(
                        RuntimeBindingRecord.State.LOST, lease, Instant.now()),
                        on(runtime, session), "op", binding),
                // A READY binding asked to drain admits no new Session.
                // ドレインを要求された READY のバインディングは、新しいセッションを受け付けない。
                () -> transport.installContext(runtime.withDrainRequested(true,
                        Instant.now()), on(runtime, session), "op", binding));
        captured.set(null);
        for (Runnable call : refused) {
            assertEquals("session must belong to a READY Runtime binding",
                    assertThrows(IllegalArgumentException.class, call::run).getMessage());
        }
        // A Session on its way out of the binding it names.
        // 指定したバインディングから離脱中のセッション。
        for (RuntimeSessionRecord.State state : List.of(RuntimeSessionRecord.State.RELEASING,
                RuntimeSessionRecord.State.RELEASED, RuntimeSessionRecord.State.FAILED)) {
            assertEquals("session must be acquiring or ready",
                    assertThrows(IllegalArgumentException.class, () -> transport.installContext(
                            runtime, on(runtime, session).withState(state, Instant.now()),
                            "op", binding)).getMessage(), state.name());
        }
        assertNull(captured.get());
        // Acquisition installs while the Session is still ACQUIRING.
        // 取得処理は、セッションがまだ ACQUIRING の間に設定を行う。
        Map<String, Object> acquiring = ManagedContextProtocol.receipt(seed, "op", "session",
                binding);
        reply.set(json(200, JsonCodec.encode(acquiring)));
        assertTrue(BrokerValues.sameJsonMap(acquiring, transport.installContext(runtime,
                on(runtime, session).withState(RuntimeSessionRecord.State.ACQUIRING,
                        Instant.now()), "op", binding)
                .toCompletableFuture().get(2, TimeUnit.SECONDS)));
        assertEquals(ManagedContextProtocol.CONTEXT_PATH, capturedPath.get());
        captured.set(null);
        // Under session isolation, the Runtime of the Session's own Harness
        // Session installs.
        // セッション分離時は、そのセッション自身が属する Harness セッションの Runtime が設定する。
        RuntimeBindingRecord harnessARuntime = ready(new RuntimeProvisionRequest(isolated,
                "harness", request.getProvisionerKind(), request.getStorageId()), seed, lease);
        Map<String, Object> receipt = ManagedContextProtocol.receipt(seed, "op", "session", binding);
        reply.set(json(200, JsonCodec.encode(receipt)));
        assertTrue(BrokerValues.sameJsonMap(receipt, transport.installContext(harnessARuntime,
                on(harnessARuntime, isolatedSession), "op", binding)
                .toCompletableFuture().get(2, TimeUnit.SECONDS)));
        assertEquals(ManagedContextProtocol.CONTEXT_PATH, capturedPath.get());
    }

    // 【補足】単独のサロゲート（\ud800 など、UTF-16 として不完全な文字）は JSON 書き出し時に「?」へ置き換わる。
    // そのまま送ると、Broker が記録した値と Worker が受け取る値がずれ、別のツール名・コマンドで実行されかねない。
    // そこで ID・ツール名・入力（入れ子のキーや配列も含む）にこうした文字があれば送信前に拒否し、
    // JSON 値でない Java 配列（String[]）も拒否する。1 件も送られない（captured が null）ことも確認する。
    @Test
    void refusesReferenceIdsThatTheWriterWouldChange() {
        RuntimeScope scope = ManagedContextProtocolTest.request().getScope();
        RuntimeLease lease = contextLease(ManagedContextProtocolTest.seed());
        RuntimeSession session = session("session", ManagedContextProtocolTest.request());
        captured.set(null);
        // A lone high and a lone low surrogate: the writer sends each as '?'.
        // 上位・下位の単独サロゲートを一つずつ。ライターはいずれも「?」として送る。
        for (String surrogate : List.of("\ud800", "\udc00")) {
            for (String field : List.of("sessionId", "promptId", "callId", "argsDigest")) {
                Map<String, Object> reference = new LinkedHashMap<>(Map.of("sessionId",
                        "session", "promptId", "prompt", "callId", "call", "argsDigest",
                        "digest", "toolName", "read_file", "input", Map.of()));
                reference.put(field, "p" + surrogate);
                assertThrows(IllegalArgumentException.class,
                        () -> transport.execute(lease, session, reference), field);
                assertThrows(IllegalArgumentException.class,
                        () -> transport.status(lease, session, reference, 0), field);
                assertThrows(IllegalArgumentException.class,
                        () -> transport.cancel(lease, session, reference), field);
            }
            // The Worker would run the rewritten tool name or input.
            // Worker は書き換わったツール名または入力のまま実行してしまう。
            List<Map<String, Object>> calls = List.of(
                    Map.of("toolName", "read" + surrogate),
                    Map.of("input", Map.of("command", "rm file" + surrogate)),
                    Map.of("input", Map.of("path" + surrogate, "a")),
                    Map.of("input", Map.of("nested", List.of(Map.of("args",
                            List.of("x", "y" + surrogate))))),
                    // Not JSON, though the writer would serialize it.
                    // ライターならシリアライズできるが、JSON 値ではない。
                    Map.of("input", Map.of("command", new String[] {"rm file" + surrogate})));
            for (Map<String, Object> call : calls) {
                Map<String, Object> reference = new LinkedHashMap<>(Map.of("sessionId",
                        "session", "promptId", "prompt", "callId", "call", "argsDigest",
                        "digest", "toolName", "read_file", "input", Map.of()));
                reference.putAll(call);
                assertThrows(IllegalArgumentException.class,
                        () -> transport.execute(lease, session, reference), call.toString());
                assertThrows(IllegalArgumentException.class,
                        () -> transport.executeV3(lease, session, reference, Map.of(
                                "tenantId", "tenant", "sessionId", "harness", "turnId", "prompt",
                                "executionCallId", "execution", "bindingGeneration", "1",
                                "capturePolicy", "complete_required")), call.toString());
            }
        }
        assertNull(captured.get());
        for (String surrogate : List.of("\ud800", "\udc00")) {
            assertThrows(IllegalArgumentException.class,
                    () -> new RuntimeSession("harness", "s" + surrogate, "bootstrap", scope));
        }
    }

    // 【補足】ワークスペースの有効化/解除（activateWorkspace）の受領記録: 全フィールドが期待値と一致する場合のみ受け付け、
    // どれか 1 つでも "foreign" に変えたり、余計なキーを足したりすると拒否する。
    // 送信先は /internal/managed-runtime/v3/activation で、本文の operation は activate / release。
    @Test
    void validatesEveryActivationReceiptFieldAndRefusesOlderWorkers() throws Exception {
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, "harness", "local-process", "storage");
        RuntimeProvisionSeed seed = ManagedContextProtocolTest.seed();
        RuntimeBindingRecord runtime = ready(request, seed, contextLease(seed));
        RuntimeSessionRecord session = on(runtime, session("session", request));
        var binding = new com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding(
                "tenant", "workspace", 1, "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1);
        for (boolean active : new boolean[] {true, false}) {
            Map<String, Object> receipt = new LinkedHashMap<>();
            receipt.put("protocolVersion", 1);
            receipt.put("operation", active ? "activate" : "release");
            receipt.put("sessionId", "session");
            receipt.put("contextDigest", binding.getContextDigest());
            receipt.put("contextConfigRef", binding.getContextConfigRef());
            receipt.put("profile", WorkspaceExecutionProfile.PROFILE);
            receipt.put("runtimeInstanceId", seed.getProvisionalRuntimeId());
            receipt.put("runtimeIncarnation", seed.getGatewayIncarnation());
            receipt.put("epoch", seed.getEpoch());
            receipt.put("active", active);
            reply.set(json(200, JsonCodec.encode(receipt)));
            transport.activateWorkspace(runtime, session, binding, active).toCompletableFuture().get(2, TimeUnit.SECONDS);
            assertEquals("/internal/managed-runtime/v3/activation", capturedPath.get());
            assertEquals(active ? "activate" : "release", JSON.readTree(captured.get()).get("operation").asText());
            for (String field : receipt.keySet()) {
                Map<String, Object> invalid = new LinkedHashMap<>(receipt);
                invalid.put(field, "foreign");
                reply.set(json(200, JsonCodec.encode(invalid)));
                assertThrows(ExecutionException.class, () -> transport.activateWorkspace(runtime, session, binding, active)
                        .toCompletableFuture().get(2, TimeUnit.SECONDS), field);
            }
            receipt.put("extra", true);
            reply.set(json(200, JsonCodec.encode(receipt)));
            assertThrows(ExecutionException.class, () -> transport.activateWorkspace(runtime, session, binding, active)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
        }
        reply.set(json(404, "{}".getBytes(StandardCharsets.UTF_8)));
        assertThrows(ExecutionException.class, () -> transport.activateWorkspace(runtime, session, binding, true)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        for (RuntimeSessionRecord foreign : List.of(
                new RuntimeSessionRecord(session.getSession(), "foreign", runtime.getGeneration(),
                        RuntimeSessionRecord.State.READY, 0, Instant.now()),
                new RuntimeSessionRecord(session.getSession(), runtime.getBindingId(), runtime.getGeneration() + 1,
                        RuntimeSessionRecord.State.READY, 0, Instant.now()))) {
            assertThrows(IllegalArgumentException.class,
                    () -> transport.activateWorkspace(runtime, foreign, binding, true));
        }
    }

    /** A READY durable binding whose Runtime holds this lease.
     * Runtime がこのリースを保持する、永続化済みの READY バインディング。
     */
    private static RuntimeBindingRecord ready(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeLease lease) {
        Instant now = Instant.now();
        return new RuntimeBindingRecord("binding-1", request, seed, 1,
                RuntimeBindingRecord.State.READY, lease,
                new RuntimeResourceHandle("local-process", 1, Map.of("provider", "local-process")),
                1, false, null, null, 0, 0, now, now, now);
    }

    // 【補足】Harness Session "harness" に属する、指定 ID の Runtime Session を作るヘルパー。
    private static RuntimeSession session(String id, RuntimeProvisionRequest request) {
        return new RuntimeSession("harness", id, "bootstrap", request.getScope());
    }

    /** The Session as acquired on this binding at its generation. （このバインディングとその世代で取得されたセッション。） */
    private static RuntimeSessionRecord on(RuntimeBindingRecord runtime, RuntimeSession session) {
        return new RuntimeSessionRecord(session, runtime.getBindingId(), runtime.getGeneration(),
                RuntimeSessionRecord.State.READY, 0, Instant.now());
    }

    // 【補足】seed の ID・トークン・エポックを使い、送信先をスタブサーバーにしたリースを作る。
    private RuntimeLease contextLease(RuntimeProvisionSeed seed) {
        return new RuntimeLease(seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                // 【補足】↑ スタブサーバーの実ポート（起動時に OS が割り当てた値）。
                seed.getToken(), seed.getLeaseId(), seed.getEpoch());
    }

    // 【補足】旧来（preview）の attestation 要求が、共有フィクスチャの success ケースと完全に同じ本文で送られ、
    // クエリ文字列なし・Bearer トークン・no-store ヘッダー付きであること、応答から Runtime の ID・起動世代・
    // ワークスペース ID が正しく取り出せることを確認する。
    @Test
    void sendsThePreviewAttestRequestForTheSharedSuccessFixture()
            throws Exception {
        JsonNode success = find("success");
        reply.set(json(200, JSON.writeValueAsBytes(
                success.required("expected").required("body"))));

        RuntimeAttestation proof = attest().toCompletableFuture()
                .get(2, TimeUnit.SECONDS);

        JsonNode identity = suite.required("identity");
        JsonNode sent = JSON.readTree(captured.get());
        assertEquals(HttpRuntimeTransport.PATH, capturedPath.get());
        assertNull(URI.create("http://127.0.0.1" + capturedPath.get())
                .getRawQuery());
        // 【補足】↑ 受信パスに ?xxx（クエリ文字列）が付いていないこと＝秘密を URL に載せていないことの確認。
        assertEquals("Bearer " + identity.required("token").textValue(),
                capturedAuthorization.get());
        assertEquals("no-store", capturedCacheControl.get());
        assertEquals(success.required("request").required("body"), sent);
        assertEquals(identity.required("runtimeInstanceId").textValue(),
                proof.getRuntimeInstanceId());
        assertEquals(identity.required("runtimeIncarnation").textValue(),
                proof.getRuntimeIncarnation());
        assertEquals(identity.required("workspaceId").textValue(),
                proof.getScope().getWorkspaceId());
    }

    // 【補足】共有フィクスチャの全ケースを順に流し、200 以外の応答が期待どおりの状態コード・分類（classification）・
    // エラーコードに変換されること。これらのケースはいずれも再試行不可。TypeScript 側も同じケースで検証している。
    @Test
    void classifiesEverySharedFixtureOutcome() throws Exception {
        for (JsonNode fixture : suite.required("cases")) {
            JsonNode expected = fixture.required("expected");
            int status = expected.required("status").intValue();
            byte[] body = status == 200
                    ? JSON.writeValueAsBytes(expected.required("body"))
                    : errorBody(expected);
            reply.set(json(status, body));
            if (status == 200) {
                attest().toCompletableFuture().get(2, TimeUnit.SECONDS);
                continue;
            }
            RuntimeBrokerException failure = awaitFailure();
            assertEquals(status, failure.getStatusCode(),
                    fixture.required("id").textValue());
            assertEquals(expected.required("classification").textValue(),
                    HttpRuntimeTransport.classificationFor(status),
                    fixture.required("id").textValue());
            if (expected.has("code")) {
                assertEquals(expected.required("code").textValue(),
                        failure.getCode(), fixture.required("id").textValue());
            }
            assertFalse(failure.isRetryable(),
                    fixture.required("id").textValue());
        }
    }

    // 【補足】attestation 応答のワークスペース ID が要求と違えば、別の Runtime になりすまされている可能性があるため
    // managed_runtime_identity_conflict（409、再試行不可）にする。
    @Test
    void rejectsAProofThatDoesNotMatchTheSeed() throws IOException {
        ObjectNode body = successBody();
        body.put("workspaceId", "workspace-b");
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals(409, failure.getStatusCode());
        assertEquals("managed_runtime_identity_conflict", failure.getCode());
        assertFalse(failure.isRetryable());
    }

    // 【補足】isolationClass に許可されていない値（tenant）が来たら、プロトコル違反として 400 で拒否する。
    @Test
    void rejectsAnInvalidIsolationClassAsProtocolFailure() throws IOException {
        ObjectNode body = successBody();
        body.put("isolationClass", "tenant");
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals(400, failure.getStatusCode());
        assertEquals("managed_runtime_attestation_invalid", failure.getCode());
        assertFalse(failure.isRetryable());
    }

    // 【補足】成功応答でも本文がサイズ上限を 1 バイトでも超えれば 413（再試行不可）。巨大応答によるメモリ枯渇を防ぐ。
    @Test
    void rejectsAnOversizedAttestationResponse() {
        reply.set(json(200, new byte[HttpRuntimeTransport.BODY_LIMIT_BYTES
                + 1]));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals(413, failure.getStatusCode());
        assertEquals("managed_runtime_attestation_too_large",
                failure.getCode());
        assertFalse(failure.isRetryable());
    }

    // 【補足】一方、503 応答の本文が大きすぎても、分類は「サーバー一時障害」（503、再試行可）のまま保つ。
    // 本文サイズのエラーで状態コードの意味を上書きしないため。
    @Test
    void keepsAnOversizedServerFailureRetryable() {
        reply.set(json(503, new byte[HttpRuntimeTransport.BODY_LIMIT_BYTES
                + 1]));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals(503, failure.getStatusCode());
        assertEquals("managed_runtime_unavailable", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    // 【補足】ヘッダーを返した後に本文の送信が止まる（2 秒スリープ）サーバーに対し、要求タイムアウト 300ms で
    // 1.5 秒以内に 503（再試行可）で失敗すること。ヘッダー受信だけでタイムアウトが解除されないことの確認。
    // さらに、進行中の attest Future を cancel できることも確認する。
    @Test
    void failsWhenTheResponseBodyStallsPastTheRequestTimeout()
            throws Exception {
        HttpServer stalled = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        stalled.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, 64);
            try {
                Thread.sleep(2_000);
            } catch (InterruptedException exception) {
                Thread.currentThread().interrupt();
                return;
            }
            exchange.getResponseBody().write(new byte[64]);
            exchange.close();
        });
        stalled.start();
        HttpRuntimeTransport impatient = HttpRuntimeTransportTestAccess.create(
                HttpClient.newHttpClient(), Duration.ofMillis(300));
        JsonNode identity = suite.required("identity");
        RuntimeScope scope = new RuntimeScope(
                identity.required("tenantId").textValue(),
                identity.required("workspaceId").textValue(),
                identity.required("workspaceGeneration").textValue(),
                identity.required("workspaceCwd").textValue(),
                identity.required("capabilityDigest").textValue(),
                identity.required("isolationClass").textValue());
        RuntimeLease lease = new RuntimeLease(
                identity.required("runtimeInstanceId").textValue(),
                URI.create("http://127.0.0.1:" + stalled.getAddress().getPort()
                        + "/"),
                // 【補足】↑ 本文が止まるスタブサーバーへ向ける。
                identity.required("token").textValue(),
                identity.required("leaseId").textValue(),
                identity.required("epoch").longValue());
        RuntimeProvisionSeed seed = new RuntimeProvisionSeed(
                identity.required("provisionRequestId").textValue(),
                identity.required("runtimeInstanceId").textValue(),
                identity.required("runtimeIncarnation").textValue(),
                identity.required("leaseId").textValue(),
                identity.required("epoch").longValue(),
                identity.required("token").textValue());
        long started = System.nanoTime();
        try {
            ExecutionException thrown = assertThrows(ExecutionException.class,
                    () -> impatient.attest(lease,
                            new RuntimeProvisionRequest(scope, "session-1"),
                            seed).toCompletableFuture()
                            .get(2, TimeUnit.SECONDS));
            Throwable cause = thrown.getCause();
            assertTrue(cause instanceof RuntimeBrokerException);
            RuntimeBrokerException failure = (RuntimeBrokerException) cause;
            assertEquals(503, failure.getStatusCode());
            assertTrue(failure.isRetryable());
            assertTrue(System.nanoTime() - started < 1_500_000_000L);
            CompletableFuture<RuntimeAttestation> pending =
                    impatient.attest(lease,
                            new RuntimeProvisionRequest(scope, "session-1"),
                            seed).toCompletableFuture();
            assertTrue(pending.cancel(true));
            assertTrue(pending.isCancelled());
        } finally {
            stalled.stop(0);
        }
    }

    // 【補足】1MiB を宣言して 1 バイトずつゆっくり送る（drip）サーバーに対し、期限切れ（300ms）と
    // 呼び出し側の cancel のどちらでも、実際の TCP 接続が閉じられる（サーバー側の書き込みが IOException になる）こと。
    // Future だけ完了させて接続を放置すると、ソケットやスレッドが漏れるため。
    @Test
    void closesTheConnectionOnTheDeadlineAndOnCallerCancel() throws Exception {
        for (boolean callerCancels : new boolean[] {false, true}) {
            CountDownLatch responseStarted = new CountDownLatch(1);
            CountDownLatch closed = new CountDownLatch(1);
            HttpServer drip = HttpServer.create(
                    new InetSocketAddress("127.0.0.1", 0), 0);
            var executor = Executors.newCachedThreadPool();
            drip.setExecutor(executor);
            drip.createContext("/", exchange -> {
                try {
                    exchange.getRequestBody().readAllBytes();
                    exchange.getResponseHeaders().set("Cache-Control", "no-store");
                    exchange.getResponseHeaders().set("Content-Type",
                            "application/json");
                    exchange.sendResponseHeaders(200, 1 << 20);
                    OutputStream out = exchange.getResponseBody();
                    for (int tick = 0; tick < 200; tick++) {
                        out.write(' ');
                        out.flush();
                        responseStarted.countDown();
                        Thread.sleep(25);
                    }
                } catch (IOException gone) {
                    closed.countDown();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } finally {
                    exchange.close();
                }
            });
            drip.start();
            try {
                HttpRuntimeTransport client = HttpRuntimeTransportTestAccess.create(
                        HttpClient.newBuilder()
                                .version(HttpClient.Version.HTTP_1_1).build(),
                        Duration.ofMillis(callerCancels ? 10_000 : 300));
                CompletableFuture<RuntimeAttestation> pending =
                        attest(client, drip.getAddress().getPort())
                                .toCompletableFuture();
                if (callerCancels) {
                    assertTrue(responseStarted.await(2, TimeUnit.SECONDS),
                            "streaming response started before caller cancel");
                    assertFalse(pending.isDone());
                    assertTrue(pending.cancel(true));
                    assertTrue(pending.isCancelled());
                }
                assertTrue(closed.await(2, TimeUnit.SECONDS),
                        callerCancels ? "caller cancel" : "deadline");
            } finally {
                drip.stop(0);
                executor.shutdownNow();
            }
        }
    }

    // 【補足】404 はエンドポイントを持たない古い Runtime とみなし、managed_runtime_incompatible（再試行不可）。
    @Test
    void treatsNotFoundAsIncompatible() {
        reply.set(json(404, "{}".getBytes(StandardCharsets.UTF_8)));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals(404, failure.getStatusCode());
        assertEquals("managed_runtime_incompatible", failure.getCode());
        assertFalse(failure.isRetryable());
    }

    // 【補足】503 は一時的な障害なので managed_runtime_unavailable（再試行可）。
    @Test
    void keepsServerFailuresRetryable() {
        reply.set(json(503, "{}".getBytes(StandardCharsets.UTF_8)));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals(503, failure.getStatusCode());
        assertEquals("managed_runtime_unavailable", failure.getCode());
        assertTrue(failure.isRetryable());
    }

    // 【補足】ツール v2 の execute 要求が、共有フィクスチャの canonicalRequest と完全一致する本文で
    // EXECUTE_PATH に送られ、success 応答から executionStatus が取り出せることを確認する。
    @Test
    void sendsTheExecuteRequestForTheSharedFixture() throws Exception {
        JsonNode executeSuite = toolSuite("execute");
        JsonNode success = findIn(executeSuite, "success");
        reply.set(json(200, JSON.writeValueAsBytes(
                success.required("expected").required("body"))));

        Map<String, Object> result = transport
                .execute(toolLease(server.getAddress().getPort()),
                        toolSession(), toolReference())
                .toCompletableFuture().get(2, TimeUnit.SECONDS);

        assertEquals(HttpRuntimeTransport.EXECUTE_PATH,
                capturedPath.get());
        assertEquals("Bearer fixture-token", capturedAuthorization.get());
        assertEquals("no-store", capturedCacheControl.get());
        JsonNode sent = JSON.readTree(captured.get());
        assertEquals(executeSuite.required("canonicalRequest")
                .required("body"), sent);
        assertEquals("success",
                JSON.valueToTree(result).required("executionStatus")
                        .textValue());
    }

    // 【補足】Hosted Shell の公開者（publisher: Shell 出力を受け取るローカル HTTP エンドポイント）の登録（installPublisherV3）。
    // URL は「http://127.0.0.1:<1〜65535>/internal/hosted-shell-publisher/v1」の厳密な形だけを許可し（ループバック限定）、
    // 受領記録の sessionId が自分の Session と違えば拒否する。外部ホストへトークンを渡さないための制約。
    @Test
    void installsOnlyCanonicalLoopbackPublishersWithAnExactReceipt() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> publisher = Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                // 【補足】↑ 許可される正規形（127.0.0.1・有効なポート・固定パス）。token は 43 文字。
                "token", "a".repeat(43));
        Map<String, Object> receipt = Map.of("protocolVersion", 3, "toolResult", "managed-tool-result/1",
                "sessionId", session.getRuntimeSessionId(), "installed", true);
        reply.set(json(200, JsonCodec.encode(receipt)));
        transport.installPublisherV3(lease, session, publisher, null).toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals("/internal/managed-runtime/v3/publisher", capturedPath.get());
        assertEquals(JSON.valueToTree(publisher), JSON.readTree(captured.get()).required("publisher"));
        for (String url : List.of("http://localhost:1234/internal/hosted-shell-publisher/v1",
                // 【補足】↑ ホスト名 localhost は不可（DNS 解決を経由しない IP リテラル 127.0.0.1 のみ許可）。
                "http://127.0.0.1:65536/internal/hosted-shell-publisher/v1",
                // 【補足】↑ ポート番号の範囲外（65536）は不可。
                "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1?redirect=evil")) {
            // 【補足】↑ クエリ文字列付きも不可（正規表現で URL 全体を厳密一致させている）。
            assertThrows(IllegalArgumentException.class, () -> transport.installPublisherV3(lease, session,
                    Map.of("url", url, "token", "a".repeat(43)), null));
        }
        Map<String, Object> foreign = new LinkedHashMap<>(receipt);
        foreign.put("sessionId", "another-session");
        reply.set(json(200, JsonCodec.encode(foreign)));
        assertThrows(ExecutionException.class,
                () -> transport.installPublisherV3(lease, session, publisher, null).toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    // 【補足】writerGeneration（書き込み側の世代番号）を指定すると要求本文にそのまま載り、
    // 応答の observation フラグ（この Session が出力の観測権を持つか）が結果として返されること。
    @Test
    void forwardsWriterGenerationAndReturnsObservationOwnership() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> publisher = Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1",
                // 【補足】↑ 許可される正規形の publisher URL。
                "token", "a".repeat(43));
        Map<String, Object> receipt = new LinkedHashMap<>();
        receipt.put("protocolVersion", 3);
        receipt.put("toolResult", "managed-tool-result/1");
        receipt.put("sessionId", session.getRuntimeSessionId());
        receipt.put("installed", true);
        receipt.put("observation", true);
        reply.set(json(200, JsonCodec.encode(receipt)));
        Map<String, Object> result = transport.installPublisherV3(lease, session, publisher, 7L)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals(7, JSON.readTree(captured.get()).required("writerGeneration").asInt());
        assertEquals(Boolean.TRUE, result.get("observation"));
    }

    // 【補足】ツール v3（成果物キャプチャ付きの Shell 実行プロトコル）の一連の操作が、それぞれ専用の v3 パス
    // （V3_EXECUTE / V3_STATUS / V3_CANCEL / V3_ACKNOWLEDGE）に送られることを確認する。
    // - execute 本文には toolResult 版と capture 指示（テナント・Session・ターン・実行 ID 等）が載る
    // - v3 を要求したのに v2 形式（protocolVersion=2）の応答が来たら拒否（プロトコル混在を許さない）
    // - 501 が返れば runtime_tool_v3_unsupported（v3 非対応の Runtime）に分類する
    @Test
    void usesExplicitToolV3RoutesAndRejectsAV2Answer() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();
        reference.put("toolName", "run_shell_command");
        reference.put("input", Map.of("command", "printf hello"));
        Map<String, Object> capture = new LinkedHashMap<>();
        capture.put("tenantId", "tenant-a");
        capture.put("sessionId", "managed-session-a");
        capture.put("turnId", "prompt-01");
        capture.put("executionCallId", "execution-a");
        capture.put("bindingGeneration", "1");
        capture.put("capturePolicy", "complete_required");
        Map<String, Object> capturedResult = new LinkedHashMap<>();
        capturedResult.put("captureStatus", "unavailable");
        capturedResult.put("captureReason", "storage_failed");
        capturedResult.put("manifest", null);
        capturedResult.put("previewTruncated", false);
        capturedResult.put("deliveryStatus", "blocked");
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("executionStatus", "success");
        envelope.put("responseParts", List.of("hello"));
        envelope.put("capture", capturedResult);
        Map<String, Object> settled = Map.of(
                "protocolVersion", 3,
                "toolResult", "managed-tool-result/1",
                "state", "settled",
                "result", envelope);
        reply.set(json(200, JSON.writeValueAsBytes(settled)));

        assertEquals("settled", transport.executeV3(lease, session, reference,
                capture).toCompletableFuture().get(2, TimeUnit.SECONDS).get("state"));
        assertEquals(HttpRuntimeTransport.V3_EXECUTE_PATH, capturedPath.get());
        assertEquals("managed-tool-result/1", JSON.readTree(captured.get())
                .required("toolResult").asText());
        assertEquals("managed-session-a", JSON.readTree(captured.get())
                .required("capture").required("sessionId").asText());

        assertEquals("settled", transport.statusV3(lease, session, reference, 0)
                .toCompletableFuture().get(2, TimeUnit.SECONDS).get("state"));
        assertEquals(HttpRuntimeTransport.V3_STATUS_PATH, capturedPath.get());
        assertEquals("settled", transport.cancelV3(lease, session, reference)
                .toCompletableFuture().get(2, TimeUnit.SECONDS).get("state"));
        assertEquals(HttpRuntimeTransport.V3_CANCEL_PATH, capturedPath.get());
        Map<String, Object> receipt = new LinkedHashMap<>();
        receipt.put("executionCallId", "execution-a");
        receipt.put("manifest", null);
        receipt.put("deliveryStatus", "blocked");
        receipt.put("historyRevision", null);
        assertEquals("settled", transport.acknowledgeV3(lease, session,
                reference, receipt).toCompletableFuture()
                .get(2, TimeUnit.SECONDS).get("state"));
        assertEquals(HttpRuntimeTransport.V3_ACKNOWLEDGE_PATH,
                capturedPath.get());
        assertEquals("blocked", JSON.readTree(captured.get())
                .required("receipt").required("deliveryStatus").asText());

        reply.set(json(200, JsonCodec.encode(Map.of(
                "protocolVersion", 2,
                "state", "unknown"))));
        assertThrows(ExecutionException.class, () -> transport.statusV3(
                lease, session, reference, 0).toCompletableFuture()
                .get(2, TimeUnit.SECONDS));

        reply.set(json(501, JsonCodec.encode(Map.of("code", "unsupported"))));
        for (CompletionStage<Map<String, Object>> call : List.of(
                transport.executeV3(lease, session, reference,
                        Map.of("toolName", "run_shell_command", "input", Map.of("command", "printf hello")),
                        capture),
                transport.statusV3(lease, session, reference, 0))) {
            CompletionException thrown = assertThrows(CompletionException.class,
                    () -> call.toCompletableFuture().join());
            RuntimeBrokerException failure = assertInstanceOf(RuntimeBrokerException.class, thrown.getCause());
            assertEquals(501, failure.getStatusCode());
            assertEquals("runtime_tool_v3_unsupported", failure.getCode());
        }
    }

    // 【補足】言語間の相互運用（interop）テスト: TypeScript 側の実際の v3 ルートハンドラー
    // （packages/cli/dist/src/serve/managed-runtime-tool-v3-routes.js をラップした tool-v3-interop-server.mjs）を
    // node の子プロセスとして起動し、Java の HttpRuntimeTransport と実際に通信させる。
    // 手順: 1. 子プロセスが標準出力に "READY:<port>" を出すまで最大 60 秒待つ
    //       2. execute → status → acknowledge を実行し、キャプチャが complete / committed になることを確認
    //       3. historyRevision を変えた ACK は拒否される（受領記録の厳密一致）
    // TypeScript のビルド成果物がなければ Assumptions.assumeTrue によりテストをスキップする（失敗ではない）。
    @Test
    void exchangesToolV3WithTheRealTypeScriptHandler() throws Exception {
        Path repository = VerificationFixtures.repositoryRoot();
        Path handler = repository.resolve("packages/cli/dist/src/serve/managed-runtime-tool-v3-routes.js");
        Assumptions.assumeTrue(Files.isRegularFile(handler),
                "Build the TypeScript workspace before the interop test.");
        Path serverScript = Path.of("src/test/resources/tool-v3-interop-server.mjs")
                .toAbsolutePath();
        Process worker = new ProcessBuilder("node", serverScript.toString())
                .directory(repository.toFile())
                .start();
        try {
            BufferedReader output = new BufferedReader(new InputStreamReader(
                    worker.getInputStream(), StandardCharsets.UTF_8));
            String ready = CompletableFuture.supplyAsync(() -> {
                try {
                    return output.readLine();
                } catch (IOException error) {
                    throw new CompletionException(error);
                }
            }).get(60, TimeUnit.SECONDS);
            String diagnostic = ready == null && worker.waitFor(1, TimeUnit.SECONDS)
                    ? new String(worker.getErrorStream().readNBytes(16384), StandardCharsets.UTF_8) : ready;
            assertTrue(ready != null && ready.startsWith("READY:"), diagnostic);
            int port = Integer.parseInt(ready.substring("READY:".length()));
            RuntimeLease lease = toolLease(port);
            Map<String, Object> reference = toolReference();
            reference.put("toolName", "run_shell_command");
            reference.put("input", Map.of("command", "printf hello"));
            reference.put("argsDigest",
                    "424b16b9aa8d9f0648c8b2e91ecd9fb09faba205685214a7ccb01702b3dd0ce8");
            Map<String, Object> capture = Map.of(
                    "tenantId", "tenant-a",
                    "sessionId", "managed-session-a",
                    "turnId", "turn-1",
                    "executionCallId", "execution-a",
                    "bindingGeneration", "1",
                    "capturePolicy", "complete_required");
            Map<String, Object> answer = transport.executeV3(
                    lease, toolSession(), reference, capture)
                    .toCompletableFuture().get(10, TimeUnit.SECONDS);
            assertEquals("settled", answer.get("state"));
            @SuppressWarnings("unchecked")
            Map<String, Object> result = (Map<String, Object>) answer.get("result");
            @SuppressWarnings("unchecked")
            Map<String, Object> raw = (Map<String, Object>) result.get("capture");
            assertEquals("complete", raw.get("captureStatus"));
            assertEquals("committed", raw.get("deliveryStatus"));
            assertEquals("settled", transport.statusV3(lease, toolSession(),
                    reference, 0).toCompletableFuture()
                    .get(10, TimeUnit.SECONDS).get("state"));
            Map<String, Object> receipt = new LinkedHashMap<>();
            receipt.put("executionCallId", "execution-a");
            receipt.put("manifest", raw.get("manifest"));
            receipt.put("deliveryStatus", "committed");
            receipt.put("historyRevision", 7);
            assertEquals("settled", transport.acknowledgeV3(lease,
                    toolSession(), reference, receipt)
                    .toCompletableFuture().get(10, TimeUnit.SECONDS)
                    .get("state"));
            receipt.put("historyRevision", 8);
            assertThrows(ExecutionException.class, () -> transport.acknowledgeV3(
                    lease, toolSession(), reference, receipt)
                    .toCompletableFuture().get(10, TimeUnit.SECONDS));
        } finally {
            worker.destroy();
            if (!worker.waitFor(5, TimeUnit.SECONDS)) {
                worker.destroyForcibly();
            }
        }
    }

    // 【補足】ツール入力中の null（トップレベル・入れ子 Map・配列要素）が省略されずにそのまま送られること。
    // null を落とすと入力のダイジェストが変わり、Worker 側の検証と食い違うため。
    @Test
    void preservesNullValuesInToolInput() throws Exception {
        Map<String, Object> input = new LinkedHashMap<>();
        input.put("optional", null);
        input.put("nested", java.util.Collections.singletonMap("value", null));
        input.put("items", Arrays.asList(null,
                java.util.Collections.singletonMap("value", null)));
        Map<String, Object> reference = toolReference();
        reference.put("input", input);
        reply.set(json(200, JSON.writeValueAsBytes(findIn(toolSuite("execute"),
                "success").required("expected").required("body"))));

        transport.execute(toolLease(server.getAddress().getPort()),
                toolSession(), reference).toCompletableFuture()
                .get(2, TimeUnit.SECONDS);

        assertEquals(JSON.valueToTree(input), JSON.readTree(captured.get())
                .required("input"));
    }

    // 【補足】正しい Unicode（中国語、アクセント付き文字、サロゲートペアで表す 𝄞 や絵文字）は変形せずに送られること。
    // 不正な単独サロゲートの拒否（refusesReferenceIdsThatTheWriterWouldChange）と対になるテスト。
    @Test
    void sendsWellFormedUnicodeToolNamesAndInputUnchanged() throws Exception {
        Map<String, Object> input = new LinkedHashMap<>();
        input.put("路径-𝄞", List.of("é", "𝄞", Map.of("键", "値-😀")));
        Map<String, Object> reference = toolReference();
        reference.put("toolName", "读取-𝄞");
        reference.put("input", input);
        reply.set(json(200, JSON.writeValueAsBytes(findIn(toolSuite("execute"),
                "success").required("expected").required("body"))));

        transport.execute(toolLease(server.getAddress().getPort()),
                toolSession(), reference).toCompletableFuture()
                .get(2, TimeUnit.SECONDS);

        assertEquals("读取-𝄞", JSON.readTree(captured.get()).required("toolName").asText());
        assertEquals(JSON.valueToTree(input), JSON.readTree(captured.get())
                .required("input"));
    }

    // 【補足】status 要求に Runtime が unknown（記録なし）と答えるのは正常な応答（フィクスチャ unknown-is-ok）。
    // 結果は state キーだけの Map になり、result は含まれない。
    @Test
    void statusAnswersUnknownFromTheSharedFixture() throws Exception {
        JsonNode statusSuite = toolSuite("status");
        JsonNode unknown = findIn(statusSuite, "unknown-is-ok");
        reply.set(json(200, JSON.writeValueAsBytes(
                unknown.required("expected").required("body"))));

        Map<String, Object> answer = transport
                .status(toolLease(server.getAddress().getPort()),
                        toolSession(), toolReference(), 0)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);

        assertEquals(HttpRuntimeTransport.STATUS_PATH, capturedPath.get());
        JsonNode sent = JSON.readTree(captured.get());
        assertEquals(statusSuite.required("canonicalRequest")
                .required("body"), sent);
        assertEquals("unknown", answer.get("state"));
        assertEquals(Set.of("state"), answer.keySet());
        assertNull(answer.get("result"));
    }

    // 【補足】MCP 呼び出しの要求がツール要求のサイズ上限を超える場合、送信せずに
    // runtime_control_operation_too_large（413、再試行不可）として確定的に分類する。
    // 「送らずに失敗」と分かっているので、結果不明（unknown）扱いにする必要がない。
    @Test
    void oversizedMcpRequestHasDefinitiveClassification() {
        RuntimeSession session = toolSession();
        Map<String, Object> operation = new LinkedHashMap<>(mcpOperation(session, "mcp-invoke"));
        operation.put("request", Map.of("kind", "prompt_get", "name", "large",
                "arguments", Map.of("value", "x".repeat(HttpRuntimeTransport.TOOL_REQUEST_LIMIT_BYTES + 1))));
        RuntimeException failure = assertThrows(RuntimeException.class,
                () -> transport.control(toolLease(server.getAddress().getPort()), session, operation));
        assertNull(captured.get(), "oversized request must never reach the Runtime");
        RuntimeBrokerException classified = assertInstanceOf(RuntimeBrokerException.class, failure);
        assertEquals(413, classified.getStatusCode());
        assertEquals("runtime_control_operation_too_large", classified.getCode());
        assertFalse(classified.isRetryable());
    }

    // 【補足】同じサイズ超過を RuntimeBrokerService.control() 経由で呼んでも、Broker 層で別のエラーに包み直されず、
    // 413 / runtime_control_operation_too_large の分類が保たれること。H2 DB と実 Transport で Broker を組み立てて確認する。
    @Test
    void oversizedMcpRequestKeepsClassificationThroughBrokerService() {
        RuntimeSession session = toolSession();
        RuntimeScope scope = session.getScope();
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        var clock = java.time.Clock.systemUTC();
        var sizeSource = new org.h2.jdbcx.JdbcDataSource();
        sizeSource.setURL("jdbc:h2:mem:size-probe-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(sizeSource);
        var bindings = new JdbcRuntimeBindingRepository(sizeSource,
                new AesGcmSecretProtector("test", new byte[32]), () -> "size-probe-binding");
        var sessions = new JdbcRuntimeSessionRepository(sizeSource);
        var executions = new JdbcToolExecutionRepository(sizeSource);
        RuntimeProvisioner provisioner = request -> CompletableFuture.completedFuture(lease);
        try (var service = RuntimeBrokerTestAccess.service(harness -> CompletableFuture.completedFuture(scope),
                provisioner, transport, bindings, sessions, executions, "size-probe",
                Duration.ofMinutes(1), Duration.ofMinutes(1), clock, () -> "size-probe-execution")) {
            service.acquire(session.getHarnessSessionId(), session.getRuntimeSessionId(), "bootstrap").toCompletableFuture().join();
            Map<String, Object> operation = new LinkedHashMap<>(mcpOperation(session, "mcp-invoke"));
            operation.put("request", Map.of("kind", "prompt_get", "name", "large",
                    "arguments", Map.of("value", "x".repeat(HttpRuntimeTransport.TOOL_REQUEST_LIMIT_BYTES + 1))));
            CompletionException failure = assertThrows(CompletionException.class, () -> service.control(
                    session.getHarnessSessionId(), session.getRuntimeSessionId(), operation).toCompletableFuture().join());
            RuntimeBrokerException classified = assertInstanceOf(RuntimeBrokerException.class, failure.getCause());
            assertNull(captured.get(), "oversized request must never reach the Runtime");
            assertEquals(413, classified.getStatusCode());
            assertEquals("runtime_control_operation_too_large", classified.getCode());
            assertFalse(classified.isRetryable());
        }
    }

    // 【補足】MCP の応答データ（バイナリ blob を含む resources 等）は、そのままの形で呼び出し元に返し、
    // ツール結果（toolResult）の形に勝手に変換しないこと。要求は ManagedMcpProtocol.PATH に、
    // protocolVersion・runtimeSessionId・operation の封筒（envelope）で送られる。
    @Test
    void forwardsMcpDataWithoutInventingAToolResult() throws Exception {
        RuntimeSession session = toolSession();
        Map<String, Object> operation = mcpOperation(session, "mcp-invoke");
        Map<String, Object> data = Map.of("contents", List.of(Map.of("uri", "test:blob",
                "blob", "AAE=", "mimeType", "application/octet-stream")));
        Map<String, Object> view = Map.of("operationId", "mcp-operation", "state", "settled", "response", data);
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", view))));
        assertEquals(view, transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals(ManagedMcpProtocol.PATH, capturedPath.get());
        assertEquals(JSON.valueToTree(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", operation)), JSON.readTree(captured.get()));
        assertEquals("Bearer " + toolSuite.required("identity").required("token").textValue(), capturedAuthorization.get());
        assertEquals("no-store", capturedCacheControl.get());
    }

    // 【補足】MCP の状態確認（mcp-status）は、元の操作 ID（targetOperationId = original-operation）の状態を返すこと。
    // 拒否するべき応答: 操作 ID の取り違え、未定義の state、outcome_unknown なのに response 付き、toolResult の混入、
    // error の混入（秘密メッセージが漏れる経路を作らない）、別 Session の応答、サイズ上限超え。
    @Test
    void mcpRecoveryKeepsTheOriginalOperationIdentityAndRejectsMalformedReceipts() throws Exception {
        RuntimeSession session = toolSession();
        Map<String, Object> operation = mcpOperation(session, "mcp-status");
        Map<String, Object> view = Map.of("operationId", "original-operation", "state", "outcome_unknown");
        Map<String, Object> envelope = Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", view);
        reply.set(json(200, JsonCodec.encode(envelope)));
        assertEquals(view, transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        for (Map<String, Object> invalid : List.<Map<String, Object>>of(
                Map.of("operationId", "mcp-operation", "state", "settled"),
                Map.of("operationId", "original-operation", "state", "unknown"),
                Map.of("operationId", "original-operation", "state", "outcome_unknown", "response", Map.of()),
                Map.of("operationId", "original-operation", "state", "settled", "toolResult", Map.of()),
                Map.of("operationId", "original-operation", "state", "settled", "error", Map.of("code", "failed", "message", "secret")))) {
            reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", invalid))));
            assertThrows(ExecutionException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
        }
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                "runtimeSessionId", "different-session", "operation", view))));
        assertThrows(ExecutionException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        reply.set(json(200, new byte[HttpRuntimeTransport.TOOL_RESULT_LIMIT_BYTES + 1]));
        assertThrows(ExecutionException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    // 【補足】Hook（ユーザー定義のフック処理）の実行要求が、内部専用の Hook 用パス（ManagedHookProtocol.PATH）に
    // MCP と同じ封筒形式で送られ、結果がそのまま返ること。
    @Test
    void forwardsHookReceiptsThroughTheBoundedPrivateRoute() throws Exception {
        RuntimeSession session = toolSession();
        Map<String, Object> operation = hookOperation(session, "hook-execute");
        Map<String, Object> data = Map.of("contents", List.of(Map.of("uri", "test:blob",
                "blob", "AAE=", "mimeType", "application/octet-stream")));
        Map<String, Object> view = Map.of("operationId", "hook-operation", "state", "settled", "result", data);
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", view))));
        assertEquals(view, transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals(ManagedHookProtocol.PATH, capturedPath.get());
        assertEquals(JSON.valueToTree(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", operation)), JSON.readTree(captured.get()));
        assertEquals("Bearer " + toolSuite.required("identity").required("token").textValue(), capturedAuthorization.get());
        assertEquals("no-store", capturedCacheControl.get());
    }

    // 【補足】Hook は会話履歴などの大きなコンテキストを含むため、ツール要求の上限（数百 KiB）を超える 300KiB の入力でも
    // 切り詰めずに丸ごと送る。ただし 8MiB を超えるような入力は送信前に拒否する（別の、より大きい上限がある）。
    @Test
    void forwardsCompleteHookContextBeyondTheToolRequestLimit() throws Exception {
        RuntimeSession session = toolSession();
        Map<String, Object> operation = new LinkedHashMap<>(hookOperation(session, "hook-execute"));
        operation.put("input", Map.of("messages", List.of(Map.of("text", "x".repeat(300 * 1024)))));
        Map<String, Object> view = Map.of("operationId", "hook-operation", "state", "running");
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", view))));
        assertEquals(view, transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        assertEquals(JSON.valueToTree(operation), JSON.readTree(captured.get()).get("operation"));
        operation.put("input", Map.of("messages", List.of(Map.of("text", "x".repeat(8 * 1024 * 1024)))));
        assertThrows(RuntimeBrokerException.class,
                () -> transport.control(toolLease(server.getAddress().getPort()), session, operation));
    }

    // 【補足】MCP 版と同じ観点の Hook 版: hook-status は元の操作 ID の状態を返し、不正な応答はすべて拒否する。
    @Test
    void hookRecoveryKeepsTheOriginalOperationIdentityAndRejectsMalformedReceipts() throws Exception {
        RuntimeSession session = toolSession();
        Map<String, Object> operation = hookOperation(session, "hook-status");
        Map<String, Object> view = Map.of("operationId", "original-operation", "state", "outcome_unknown");
        Map<String, Object> envelope = Map.of("protocolVersion", 1,
                "runtimeSessionId", session.getRuntimeSessionId(), "operation", view);
        reply.set(json(200, JsonCodec.encode(envelope)));
        assertEquals(view, transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        for (Map<String, Object> invalid : List.<Map<String, Object>>of(
                Map.of("operationId", "hook-operation", "state", "settled"),
                Map.of("operationId", "original-operation", "state", "unknown"),
                Map.of("operationId", "original-operation", "state", "outcome_unknown", "result", Map.of()),
                Map.of("operationId", "original-operation", "state", "settled", "toolResult", Map.of()),
                Map.of("operationId", "original-operation", "state", "settled", "error", Map.of("code", "failed", "message", "secret")))) {
            reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                    "runtimeSessionId", session.getRuntimeSessionId(), "operation", invalid))));
            assertThrows(ExecutionException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation)
                    .toCompletableFuture().get(2, TimeUnit.SECONDS));
        }
        reply.set(json(200, JsonCodec.encode(Map.of("protocolVersion", 1,
                "runtimeSessionId", "different-session", "operation", view))));
        assertThrows(ExecutionException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
        reply.set(json(200, new byte[HttpRuntimeTransport.TOOL_RESULT_LIMIT_BYTES + 1]));
        assertThrows(ExecutionException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation)
                .toCompletableFuture().get(2, TimeUnit.SECONDS));
    }

    // 【補足】Hook 操作の要求を作るヘルパー。sessionKey（テナント・ワークスペース・Harness Session）で対象 Session を指す。
    private static Map<String, Object> hookOperation(RuntimeSession session, String kind) {
        return Map.of("kind", kind, "operationId", "hook-operation",
                "targetOperationId", "original-operation",
                "sessionKey", Map.of("tenantId", session.getScope().getTenantId(),
                        "workspaceId", session.getScope().getWorkspaceId(), "sessionId", session.getHarnessSessionId()));
    }

    // 【補足】Hook 操作の sessionKey が自分の Session（テナント・ワークスペース・Harness Session）と 1 項目でも違えば、
    // 送信前に拒否する。他人の Session の Hook を操作させないための送信側チェック。
    @Test
    void rejectsForeignHookSessionsBeforeSending() {
        RuntimeSession session = toolSession();
        for (String field : List.of("tenantId", "workspaceId", "sessionId")) {
            Map<String, Object> operation = new LinkedHashMap<>(hookOperation(session, "hook-status"));
            Map<String, Object> key = new LinkedHashMap<>(Map.of("tenantId", session.getScope().getTenantId(),
                    "workspaceId", session.getScope().getWorkspaceId(), "sessionId", session.getHarnessSessionId()));
            key.put(field, "foreign");
            operation.put("sessionKey", key);
            assertThrows(RuntimeBrokerException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation));
        }
        assertNull(captured.get());
    }

    // 【補足】MCP 版の同じチェックに加え、mcp-invoke で tool_call（副作用を伴う MCP ツール呼び出し）を
    // この経路で送ることも禁止する（ツール実行は専用の実行・記録経路を通す必要があるため）。
    @Test
    void rejectsForeignMcpSessionsAndToolCallsBeforeSending() {
        RuntimeSession session = toolSession();
        for (String field : List.of("tenantId", "workspaceId", "sessionId")) {
            Map<String, Object> operation = new LinkedHashMap<>(mcpOperation(session, "mcp-status"));
            Map<String, Object> key = new LinkedHashMap<>(Map.of("tenantId", session.getScope().getTenantId(),
                    "workspaceId", session.getScope().getWorkspaceId(), "sessionId", session.getHarnessSessionId()));
            key.put(field, "foreign");
            operation.put("sessionKey", key);
            assertThrows(RuntimeBrokerException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, operation));
        }
        Map<String, Object> tool = new LinkedHashMap<>(mcpOperation(session, "mcp-invoke"));
        tool.put("request", Map.of("kind", "tool_call", "name", "effect", "arguments", Map.of()));
        assertThrows(RuntimeBrokerException.class, () -> transport.control(toolLease(server.getAddress().getPort()), session, tool));
        assertNull(captured.get());
    }

    // 【補足】MCP 操作の要求を作るヘルパー。mcp-invoke なら resource_read 要求を、それ以外（status 等）なら
    // 対象の元操作 ID（targetOperationId）を付ける。
    private static Map<String, Object> mcpOperation(RuntimeSession session, String kind) {
        Map<String, Object> operation = new LinkedHashMap<>(Map.of("kind", kind,
                "sessionKey", Map.of("tenantId", session.getScope().getTenantId(),
                        "workspaceId", session.getScope().getWorkspaceId(), "sessionId", session.getHarnessSessionId()),
                "operationId", "mcp-operation"));
        if ("mcp-invoke".equals(kind)) {
            operation.put("request", Map.of("kind", "resource_read", "uri", "test:blob"));
        } else {
            operation.put("targetOperationId", "original-operation");
        }
        return operation;
    }

    // 【補足】HTTP トランスポートの acquire は Broker 内部だけで完結し、Runtime へ HTTP 要求を送らないこと。
    @Test
    void rawSessionAcquisitionIsBrokerLocal() {
        assertTrue(transport instanceof RuntimeTransport);
        transport.acquire(toolLease(server.getAddress().getPort()), toolSession())
                .toCompletableFuture().join();
        assertNull(captured.get());
    }

    // 【補足】未実行（prepared）の呼び出しをキャンセルすると、settled + executionStatus=cancelled が返る
    // （共有フィクスチャ prepared-settles-cancelled）。
    @Test
    void cancelSettlesAPreparedExecutionFromTheSharedFixture()
            throws Exception {
        JsonNode cancelSuite = toolSuite("cancel");
        JsonNode settled = findIn(cancelSuite, "prepared-settles-cancelled");
        reply.set(json(200, JSON.writeValueAsBytes(
                settled.required("expected").required("body"))));

        Map<String, Object> answer = transport
                .cancel(toolLease(server.getAddress().getPort()),
                        toolSession(), toolReference())
                .toCompletableFuture().get(2, TimeUnit.SECONDS);

        assertEquals(HttpRuntimeTransport.CANCEL_PATH, capturedPath.get());
        assertEquals("settled", answer.get("state"));
        @SuppressWarnings("unchecked")
        Map<String, Object> result =
                (Map<String, Object>) answer.get("result");
        assertEquals("cancelled", result.get("executionStatus"));
    }

    // 【補足】execute（v2）は結果が確定した応答のみを返す契約なので、executing（実行中）が返ったらプロトコル違反（400）。
    @Test
    void executeRejectsAnUnsettledResponse() throws IOException {
        ObjectNode body = JSON.createObjectNode();
        body.put("protocolVersion", 2);
        body.put("state", "executing");
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        RuntimeBrokerException failure = awaitToolFailure("execute");

        assertEquals(400, failure.getStatusCode());
        assertEquals("managed_runtime_attestation_invalid",
                failure.getCode());
    }

    // 【補足】settled なのに result がない応答は不正（400）。
    @Test
    void rejectsASettledResponseWithoutAResult() throws IOException {
        ObjectNode body = JSON.createObjectNode();
        body.put("protocolVersion", 2);
        body.put("state", "settled");
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        RuntimeBrokerException failure = awaitToolFailure("status");

        assertEquals(400, failure.getStatusCode());
        assertEquals("managed_runtime_attestation_invalid",
                failure.getCode());
    }

    // 【補足】unknown（記録なし）なのに result を持つ応答は矛盾しているので不正（400）。
    @Test
    void rejectsAnUnknownResponseThatCarriesAResult() throws IOException {
        ObjectNode result = JSON.createObjectNode();
        result.put("executionStatus", "success");
        result.putArray("responseParts");
        ObjectNode body = JSON.createObjectNode();
        body.put("protocolVersion", 2);
        body.put("state", "unknown");
        body.set("result", result);
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        RuntimeBrokerException failure = awaitToolFailure("status");

        assertEquals(400, failure.getStatusCode());
        assertEquals("managed_runtime_attestation_invalid",
                failure.getCode());
    }

    // 【補足】契約に無い状態名（running）は不正（400）。
    @Test
    void rejectsAnUnknownToolState() throws IOException {
        ObjectNode body = JSON.createObjectNode();
        body.put("protocolVersion", 2);
        body.put("state", "running");
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        RuntimeBrokerException failure = awaitToolFailure("cancel");

        assertEquals(400, failure.getStatusCode());
        assertEquals("managed_runtime_attestation_invalid",
                failure.getCode());
    }

    // 【補足】ツール入力が要求サイズ上限以上なら、送信前に IllegalArgumentException（1 件も送らない）。
    @Test
    void rejectsOversizedToolInputBeforeSending() {
        Map<String, Object> reference = toolReference();
        reference.put("input", Map.of("content",
                "x".repeat(HttpRuntimeTransport.TOOL_REQUEST_LIMIT_BYTES)));

        assertThrows(IllegalArgumentException.class,
                () -> transport.execute(
                        toolLease(server.getAddress().getPort()),
                        toolSession(), reference));
        assertNull(captured.get());
    }

    // 【補足】ツール経路の HTTP エラー（401 / 409 / 404 / 413 / 503）が、共有フィクスチャと同じ分類になること。
    // 再試行可能なのは 503 だけ。
    @Test
    void classifiesToolRouteFailures() {
        for (int status : new int[] {401, 409, 404, 413, 503}) {
            reply.set(json(status, "{}".getBytes(StandardCharsets.UTF_8)));

            RuntimeBrokerException failure = awaitToolFailure("status");

            assertEquals(status, failure.getStatusCode());
            assertEquals(fixtureClassification(status),
                    HttpRuntimeTransport.classificationFor(status));
            assertEquals(status == 503, failure.isRetryable());
        }
    }

    // 【補足】attestation 要求に、共有フィクスチャが定める全ヘッダー（名前と値）が付いていること。
    @Test
    void sendsEveryFixtureRequestHeader() throws Exception {
        JsonNode success = find("success");
        reply.set(json(200, JSON.writeValueAsBytes(
                success.required("expected").required("body"))));

        attest().toCompletableFuture().get(2, TimeUnit.SECONDS);

        success.required("request").required("headers").properties()
                .forEach(header -> assertEquals(
                        List.of(header.getValue().textValue()),
                        capturedHeaders.get().get(header.getKey()),
                        header.getKey()));
    }

    // 【補足】ツール v2 の execute でも同じヘッダー群が付くこと（経路によってヘッダーが変わらない）。
    @Test
    void sendsTheSameFixtureHeadersWhenExecuting() throws Exception {
        reply.set(json(200, JSON.writeValueAsBytes(
                findIn(toolSuite("execute"), "success").required("expected")
                        .required("body"))));

        transport.execute(lease(server.getAddress().getPort()),
                toolSession(), toolReference())
                .toCompletableFuture().get(2, TimeUnit.SECONDS);

        assertEquals("/internal/managed-runtime/v2/execute",
                capturedPath.get());
        find("success").required("request").required("headers")
                .properties().forEach(header -> assertEquals(
                        List.of(header.getValue().textValue()),
                        capturedHeaders.get().get(header.getKey()),
                        header.getKey()));
    }

    // 【補足】attestation 成功応答の厳密な検証。いずれも 400 managed_runtime_attestation_invalid（再試行不可）:
    // - ヘッダー: Cache-Control が no-store でない、Content-Type が JSON でない・壊れている・charset=utf-16
    // - 本文: 未知フィールド、未知の新しい protocolVersion
    // - 数値の微妙な表記: 2.5 や 1.9999999999999999、2.0000000000000001（double に丸めると整数に見えてしまう値）、
    //   指数表記で丸めると整数になる値、Java 風の接尾辞付き（2.0D、258B、65540S）、1e400（オーバーフロー）など
    // 「double に変換してから整数か判定」する素朴な実装では通ってしまう値を確実に拒否するためのテスト。
    @Test
    void rejectsAMalformedSuccessResponse() throws IOException {
        byte[] valid = JSON.writeValueAsBytes(successBody());
        ObjectNode unknownField = successBody();
        unknownField.put("debug", true);
        ObjectNode newerProtocol = successBody();
        newerProtocol.put("protocolVersion", 3);
        ObjectNode fractionalEpoch = successBody();
        fractionalEpoch.put("epoch", 4.5);
        ObjectNode fractionalProtocol = successBody();
        fractionalProtocol.put("protocolVersion", 2.5);
        ObjectNode roundedProtocol = successBody();
        roundedProtocol.put("protocolVersion",
                new BigDecimal("1.9999999999999999"));
        Map<String, Reply> replies = new LinkedHashMap<>();
        replies.put("cache", new Reply(200, valid, "private",
                "application/json"));
        replies.put("type", new Reply(200, valid, "no-store", "text/plain"));
        replies.put("separators", new Reply(200, valid, "no-store", ";;"));
        replies.put("charset", new Reply(200, valid, "no-store",
                "application/json; charset=utf-16"));
        replies.put("field", json(200, JSON.writeValueAsBytes(unknownField)));
        replies.put("version",
                json(200, JSON.writeValueAsBytes(newerProtocol)));
        replies.put("fractional version",
                json(200, JSON.writeValueAsBytes(fractionalProtocol)));
        replies.put("rounded version",
                json(200, JSON.writeValueAsBytes(roundedProtocol)));
        replies.put("rounded-up version", json(200,
                successBodyWith("protocolVersion", "2.0000000000000001")));
        replies.put("exponent rounded-up version", json(200,
                successBodyWith("protocolVersion", "0.20000000000000001E+1")));
        replies.put("long-mantissa version", json(200,
                successBodyWith("protocolVersion", "0.020000000000000000000E1")));
        replies.put("suffixed version", json(200,
                successBodyWith("protocolVersion", "2.0000000000000001D")));
        replies.put("wrapped version", json(200,
                successBodyWith("protocolVersion", "258B")));
        replies.put("epoch",
                json(200, JSON.writeValueAsBytes(fractionalEpoch)));
        replies.put("rounded-up epoch", json(200,
                successBodyWith("epoch", "4.0000000000000001")));
        replies.put("exponent rounded-up epoch", json(200,
                successBodyWith("epoch", "40000000000000001E-16")));
        replies.put("overflowing epoch", json(200,
                successBodyWith("epoch", "1e400")));
        replies.put("suffixed epoch", json(200,
                successBodyWith("epoch", "4.0000001F")));
        replies.put("wrapped epoch", json(200,
                successBodyWith("epoch", "65540S")));
        replies.put("unsupported epoch", json(200,
                successBodyWith("epoch", "Set[4]")));
        for (Map.Entry<String, Reply> planned : replies.entrySet()) {
            reply.set(planned.getValue());

            RuntimeBrokerException failure = awaitFailure(planned.getKey());

            assertEquals(400, failure.getStatusCode(), planned.getKey());
            assertEquals("managed_runtime_attestation_invalid",
                    failure.getCode(), planned.getKey());
            assertFalse(failure.isRetryable(), planned.getKey());
        }
    }

    // 【補足】逆に、値として正確に整数であれば「2.0」「2E+0」「4.00000000000000000000」のような表記は受け付ける
    // （JavaScript の JSON.stringify など相手側の実装差を許容するため）。
    @Test
    void acceptsIntegralSpellingsOfTheAttestationNumbers() throws Exception {
        long epoch = successBody().required("epoch").longValue();
        String[][] spellings = {
            {"protocolVersion", "2.0"},
            {"protocolVersion", "2E+0"},
            {"epoch", "4.0"},
            {"epoch", "4.00000000000000000000"},
        };
        for (String[] spelling : spellings) {
            reply.set(json(200, successBodyWith(spelling[0], spelling[1])));

            RuntimeAttestation proof = attest().toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);

            assertEquals(epoch, proof.getEpoch(), spelling[1]);
        }
    }

    // 【補足】エポックは long 範囲で扱い、int の上限（2^31-1）を超える 2^32 でも正しく受け付けること。
    @Test
    void acceptsAnEpochBeyondTheIntRange() throws Exception {
        long epoch = 4_294_967_296L;
        JsonNode identity = suite.required("identity");
        RuntimeProvisionSeed seed = new RuntimeProvisionSeed(
                identity.required("provisionRequestId").textValue(),
                identity.required("runtimeInstanceId").textValue(),
                identity.required("runtimeIncarnation").textValue(),
                identity.required("leaseId").textValue(), epoch,
                identity.required("token").textValue());
        reply.set(json(200, successBodyWith("epoch", Long.toString(epoch))));

        RuntimeAttestation proof = transport.attest(
                lease(server.getAddress().getPort(), epoch),
                new RuntimeProvisionRequest(scope(), "session-1"), seed)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);

        assertEquals(epoch, proof.getEpoch());
    }

    // 【補足】数値として解釈できない値（Set[4]）のとき、元のパース例外（IllegalArgumentException）を
    // cause として保持すること（原因調査のため）。
    @Test
    void keepsTheParseFailureAsTheCauseOfAnInvalidAttestation()
            throws IOException {
        reply.set(json(200, successBodyWith("epoch", "Set[4]")));

        RuntimeBrokerException failure = awaitFailure();

        assertEquals("managed_runtime_attestation_invalid", failure.getCode());
        assertInstanceOf(IllegalArgumentException.class, failure.getCause());
    }

    // 【補足】reference に定義外のキー（tenantId など）を混ぜると、execute / status / cancel のいずれも送信前に拒否する。
    @Test
    void rejectsAReferenceWithUndeclaredKeys() {
        Map<String, Object> reference = toolReference();
        reference.put("tenantId", "tenant-b");
        RuntimeLease lease = toolLease(server.getAddress().getPort());

        assertThrows(IllegalArgumentException.class,
                () -> transport.execute(lease, toolSession(), reference));
        assertThrows(IllegalArgumentException.class,
                () -> transport.status(lease, toolSession(), reference, 0));
        assertThrows(IllegalArgumentException.class,
                () -> transport.cancel(lease, toolSession(), reference));
        assertNull(captured.get());
    }

    // 【補足】ツール応答も Cache-Control: no-store と application/json（UTF-8）が必須。
    // 空・max-age 指定・空の Content-Type・区切り文字だけ・text/html・utf-16 はどの操作でも 400。
    // キャッシュされると、別ユーザーに実行結果が見えるなどの事故につながり得るため。
    @Test
    void rejectsAToolResponseWithoutNoStoreJson() throws IOException {
        byte[] body = JSON.writeValueAsBytes(findIn(toolSuite("execute"),
                "success").required("expected").required("body"));
        for (Reply invalid : List.of(
                new Reply(200, body, "", "application/json"),
                new Reply(200, body, "max-age=60", "application/json"),
                new Reply(200, body, "no-store", ""),
                new Reply(200, body, "no-store", ";"),
                new Reply(200, body, "no-store", ";;"),
                new Reply(200, body, "no-store", "; ;"),
                new Reply(200, body, "no-store", "text/html"),
                new Reply(200, body, "no-store",
                        "application/json; charset=utf-16"))) {
            reply.set(invalid);
            for (String operation : List.of("execute", "status", "cancel")) {
                RuntimeBrokerException failure = awaitToolFailure(operation);
                assertEquals(400, failure.getStatusCode());
                assertEquals("managed_runtime_attestation_invalid",
                        failure.getCode());
                assertFalse(failure.isRetryable());
            }
        }
    }

    // 【補足】ツール結果のスキーマは閉じている: 未知キー（debug）、空の error.message、余計な stack は拒否。
    @Test
    void rejectsAResultOutsideTheClosedShape() throws IOException {
        for (String result : new String[] {
                "{\"executionStatus\":\"success\",\"responseParts\":[],"
                        + "\"debug\":1}",
                "{\"executionStatus\":\"error\",\"responseParts\":[],"
                        + "\"error\":{\"message\":\"\"}}",
                "{\"executionStatus\":\"error\",\"responseParts\":[],"
                        + "\"error\":{\"message\":\"x\",\"stack\":\"y\"}}"}) {
            reply.set(json(200, ("{\"protocolVersion\":2,\"state\":"
                    + "\"settled\",\"result\":" + result + "}")
                    .getBytes(StandardCharsets.UTF_8)));

            assertEquals(400, awaitToolFailure("execute").getStatusCode());
        }
    }

    // 【補足】ツール応答の各種不正（未知キー、古い protocolVersion=1、負・小数の lastSequence、未知の executionStatus、
    // responseParts が配列でない、error.message や error.type が文字列でない）をすべて 400 で拒否する。
    @Test
    void rejectsMalformedToolResponses() {
        String result = "{\"executionStatus\":\"success\","
                + "\"responseParts\":[]}";
        for (String body : new String[] {
                "{\"protocolVersion\":2,\"state\":\"unknown\",\"x\":1}",
                "{\"protocolVersion\":1,\"state\":\"unknown\"}",
                "{\"protocolVersion\":2,\"state\":\"unknown\","
                        + "\"lastSequence\":-1}",
                "{\"protocolVersion\":2,\"state\":\"unknown\","
                        + "\"lastSequence\":1.5}",
                "{\"protocolVersion\":2,\"state\":\"settled\",\"result\":"
                        + result.replace("success", "done") + "}",
                "{\"protocolVersion\":2,\"state\":\"settled\",\"result\":"
                        + result.replace("[]", "\"x\"") + "}",
                "{\"protocolVersion\":2,\"state\":\"settled\",\"result\":"
                        + "{\"executionStatus\":\"error\",\"responseParts\":[],"
                        + "\"error\":{\"message\":5}}}",
                "{\"protocolVersion\":2,\"state\":\"settled\",\"result\":"
                        + "{\"executionStatus\":\"error\",\"responseParts\":[],"
                        + "\"error\":{\"message\":\"x\",\"type\":5}}}"}) {
            reply.set(json(200, body.getBytes(StandardCharsets.UTF_8)));

            assertEquals(400, awaitToolFailure("status").getStatusCode(),
                    body);
        }
    }

    // 【補足】ツール応答の上限（1MiB）は attestation 応答の上限（64KiB 程度）より大きい。
    // 64KiB のテキストを含む結果でも受け付けられ、上限が経路ごとに別であることを確認する。
    @Test
    void acceptsAToolResponseAboveTheAttestationBound() throws Exception {
        String text = "x".repeat(64 * 1024);
        reply.set(json(200, ("{\"protocolVersion\":2,\"state\":\"settled\","
                + "\"result\":{\"executionStatus\":\"success\","
                + "\"responseParts\":[{\"text\":\"" + text + "\"}]}}")
                .getBytes(StandardCharsets.UTF_8)));

        Map<String, Object> answer = transport
                .status(toolLease(server.getAddress().getPort()),
                        toolSession(), toolReference(), 0)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);

        assertEquals("settled", answer.get("state"));
    }

    // 【補足】空文字の callId や、オブジェクトでない（配列の）input は送信前に拒否する。
    @Test
    void rejectsAnEmptyIdentityOrANonObjectInput() {
        Map<String, Object> empty = toolReference();
        empty.put("callId", "");
        Map<String, Object> listInput = toolReference();
        listInput.put("input", List.of("a"));
        for (Map<String, Object> reference : List.of(empty,
                listInput)) {
            assertThrows(IllegalArgumentException.class,
                    () -> transport.execute(
                            toolLease(server.getAddress().getPort()),
                            toolSession(), reference));
        }
        assertNull(captured.get());
    }

    // 【補足】lastSequence（出力ストリームのどこまで読んだかを示す連番）は status 応答にだけ許される。
    // execute / cancel の応答に付いていたら 400。status では受け付けるが、呼び出し元に返す Map からは
    // lastSequence や protocolVersion などの通信用フィールドを取り除き、state / result だけを返す。
    @Test
    void acceptsLastSequenceOnlyOnStatus() throws Exception {
        ObjectNode body = (ObjectNode) findIn(toolSuite("execute"), "success")
                .required("expected").required("body").deepCopy();
        body.put("lastSequence", 0);
        reply.set(json(200, JSON.writeValueAsBytes(body)));

        assertEquals(400, awaitToolFailure("execute").getStatusCode());
        assertEquals(400, awaitToolFailure("cancel").getStatusCode());
        Map<String, Object> status = transport.status(
                toolLease(server.getAddress().getPort()), toolSession(),
                toolReference(), 0).toCompletableFuture()
                .get(2, TimeUnit.SECONDS);
        assertFalse(status.containsKey("lastSequence"));
        assertFalse(status.containsKey("protocolVersion"));
        assertEquals("settled", status.get("state"));
        assertTrue(status.containsKey("result"));
    }

    // 【補足】lastSequence の数値検証は「丸め」や「long への切り捨て」をしない:
    // - 1.000000000000000001（double だと 1 に丸まる）、-1e-999、接尾辞付き（65540S、...D）は拒否
    // - 一方、0・1.0・2^53+1・long の上限超え（2^63、2^64）のような正確な非負整数は受け付ける
    //   （long に収まらない値でも、比較用カーソルとして有効なら拒否しない）
    // protocolVersion=2.000000000000000001 も拒否。
    @Test
    void validatesSequenceNumbersWithoutRoundingOrLongTruncation()
            throws Exception {
        for (String invalid : List.of("1.000000000000000001", "-1e-999",
                "65540S", "1.0000000000000001D")) {
            reply.set(json(200, ("{\"protocolVersion\":2,\"state\":\"unknown\","
                    + "\"lastSequence\":" + invalid + "}")
                    .getBytes(StandardCharsets.UTF_8)));
            assertEquals(400, awaitToolFailure("status").getStatusCode(),
                    invalid);
        }
        for (String valid : List.of("0", "1.0", "9007199254740993",
                "9223372036854775808", "18446744073709551616")) {
            reply.set(json(200, ("{\"protocolVersion\":2,\"state\":\"unknown\","
                    + "\"lastSequence\":" + valid + "}")
                    .getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> answer = transport.status(
                    toolLease(server.getAddress().getPort()), toolSession(),
                    toolReference(), 0).toCompletableFuture()
                    .get(2, TimeUnit.SECONDS);
            assertEquals(Set.of("state"), answer.keySet(), valid);
            assertEquals("unknown", answer.get("state"), valid);
        }
        reply.set(json(200, ("{\"protocolVersion\":2.000000000000000001,"
                + "\"state\":\"unknown\"}").getBytes(StandardCharsets.UTF_8)));
        assertEquals(400, awaitToolFailure("status").getStatusCode());
    }

    // 【補足】v3 の status でも、精度を失う表記の lastSequence は拒否し、大きくても正確な整数は受け付ける。
    @Test
    void rejectsALossyV3StatusSequence() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();
        for (String invalid : List.of("65540S", "1.0000000000000001D")) {
            reply.set(json(200, ("{\"protocolVersion\":3,\"toolResult\":"
                    + "\"managed-tool-result/1\",\"state\":\"unknown\","
                    + "\"lastSequence\":" + invalid + "}")
                    .getBytes(StandardCharsets.UTF_8)));
            assertThrows(ExecutionException.class, () -> transport.statusV3(
                    lease, session, reference, 0).toCompletableFuture()
                    .get(2, TimeUnit.SECONDS), invalid);
        }
        // An exact cursor of any magnitude stays valid.
        // 正確に表現されたカーソルは大きさによらず有効である。
        reply.set(json(200, ("{\"protocolVersion\":3,\"toolResult\":"
                + "\"managed-tool-result/1\",\"state\":\"unknown\","
                + "\"lastSequence\":18446744073709551616}")
                .getBytes(StandardCharsets.UTF_8)));
        assertEquals("unknown", transport.statusV3(lease, session, reference,
                0).toCompletableFuture().get(2, TimeUnit.SECONDS)
                .get("state"));
    }

    // 【補足】v3 の結果マニフェスト（成果物の目録）の byteLength は 1〜65536 の正確な整数のみ許可（"4.0" は可）。
    // 0、65537、1.5、精度を失う表記は拒否する。
    @Test
    void validatesTheV3ManifestByteLengthExactly() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();
        for (String invalid : List.of("65540S", "1.0000000000000001D", "0",
                "65537", "1.5")) {
            reply.set(json(200, v3SettledWithManifestLength(invalid)));
            assertThrows(ExecutionException.class, () -> transport.statusV3(
                    lease, session, reference, 0).toCompletableFuture()
                    .get(2, TimeUnit.SECONDS), invalid);
        }
        for (String valid : List.of("1", "4.0", "65536")) {
            reply.set(json(200, v3SettledWithManifestLength(valid)));
            assertEquals("settled", transport.statusV3(lease, session,
                    reference, 0).toCompletableFuture().get(2, TimeUnit.SECONDS)
                    .get("state"), valid);
        }
    }

    // 【補足】指定した byteLength 表記（文字列のまま JSON に埋め込む）を持つ v3 settled 応答を作る。
    // Jackson で数値として組み立てると表記が正規化されてしまうため、文字列連結で生の JSON を作っている。
    private static byte[] v3SettledWithManifestLength(String byteLength) {
        return ("{\"protocolVersion\":3,\"toolResult\":"
                + "\"managed-tool-result/1\",\"state\":\"settled\",\"result\":"
                + "{\"executionStatus\":\"success\",\"responseParts\":[],"
                + "\"capture\":{\"captureStatus\":\"complete\","
                + "\"captureReason\":null,\"previewTruncated\":false,"
                + "\"deliveryStatus\":\"committed\",\"manifest\":{"
                + "\"resourceId\":\"res-1\","
                + "\"kind\":\"managed-tool-result-manifest\","
                + "\"schemaVersion\":1,\"byteLength\":" + byteLength + ","
                + "\"digest\":\"" + "a".repeat(64) + "\"}}}}")
                .getBytes(StandardCharsets.UTF_8);
    }

    // 【補足】バックグラウンド起動した Shell の結果は captureStatus=detached（キャプチャを切り離した）・
    // manifest=null・deliveryStatus=blocked という組み合わせで確定する。これが正当な形として受け付けられること。
    @Test
    void answersTheDetachedCaptureFamilyOfAV3Settle() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();
        // The background start settles its delivery blocked: the handle
        // reaches the model through the session history, not the store.
        // バックグラウンド起動では配信がブロックされた状態で確定する。ハンドルはストアではなくセッション
        // 履歴を経由してモデルに届く。
        Map<String, Object> capturedResult = new LinkedHashMap<>();
        capturedResult.put("captureStatus", "detached");
        capturedResult.put("captureReason", null);
        capturedResult.put("manifest", null);
        capturedResult.put("previewTruncated", false);
        capturedResult.put("deliveryStatus", "blocked");
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("executionStatus", "success");
        envelope.put("responseParts", List.of());
        envelope.put("capture", capturedResult);
        reply.set(json(200, JsonCodec.encode(Map.of(
                "protocolVersion", 3,
                "toolResult", "managed-tool-result/1",
                "state", "settled",
                "result", envelope))));
        Map<String, Object> body = transport.statusV3(lease, session,
                reference, 0).toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertEquals("settled", body.get("state"));
        @SuppressWarnings("unchecked")
        Map<String, Object> result =
                (Map<String, Object>) body.get("result");
        @SuppressWarnings("unchecked")
        Map<String, Object> capture =
                (Map<String, Object>) result.get("capture");
        assertEquals("detached", capture.get("captureStatus"));
        assertNull(capture.get("manifest"));
        assertEquals("blocked", capture.get("deliveryStatus"));
    }

    // 【補足】detached なのに manifest を持つ、または captureReason を持つ応答は矛盾しているので拒否する。
    @Test
    void refusesADetachedCaptureStillNamingAManifestOrAReason() throws Exception {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();
        for (String broken : List.of(
                "{\"captureStatus\":\"detached\",\"captureReason\":null,"
                        + "\"previewTruncated\":false,\"deliveryStatus\":\"blocked\","
                        + "\"manifest\":{\"resourceId\":\"res-1\","
                        + "\"kind\":\"managed-tool-result-manifest\",\"schemaVersion\":1,"
                        + "\"byteLength\":4,\"digest\":\"" + "a".repeat(64) + "\"}}",
                "{\"captureStatus\":\"detached\",\"captureReason\":\"storage_failed\","
                        + "\"previewTruncated\":false,\"deliveryStatus\":\"blocked\","
                        + "\"manifest\":null}")) {
            reply.set(json(200, ("{\"protocolVersion\":3,\"toolResult\":"
                    + "\"managed-tool-result/1\",\"state\":\"settled\",\"result\":"
                    + "{\"executionStatus\":\"success\",\"responseParts\":[],"
                    + "\"capture\":" + broken + "}}")
                    .getBytes(StandardCharsets.UTF_8)));
            assertThrows(ExecutionException.class, () -> transport.statusV3(
                    lease, session, reference, 0).toCompletableFuture()
                    .get(2, TimeUnit.SECONDS), broken);
        }
    }

    // 【補足】省略可能なフィールドは「キーごと省略」が正しい形で、明示的な null や空文字は不正とする
    // （result: null、lastSequence: null、error: null、error.type: null / ""）。表記ゆれを 1 つに固定するため。
    @Test
    void rejectsExplicitNullAndEmptyOptionalResponseFields() throws Exception {
        ObjectNode settled = (ObjectNode) findIn(toolSuite("execute"), "success")
                .required("expected").required("body").deepCopy();
        ObjectNode nullResult = JSON.createObjectNode();
        nullResult.put("protocolVersion", 2);
        nullResult.put("state", "unknown");
        nullResult.putNull("result");
        ObjectNode nullSequence = settled.deepCopy();
        nullSequence.putNull("lastSequence");
        ObjectNode nullError = settled.deepCopy();
        ((ObjectNode) nullError.required("result")).putNull("error");
        ObjectNode nullType = settled.deepCopy();
        ObjectNode error = ((ObjectNode) nullType.required("result"))
                .putObject("error");
        error.put("message", "failure");
        error.putNull("type");
        ObjectNode emptyType = nullType.deepCopy();
        ((ObjectNode) emptyType.required("result").required("error"))
                .put("type", "");
        for (JsonNode invalid : List.of(nullResult, nullSequence, nullError,
                nullType, emptyType)) {
            reply.set(json(200, JSON.writeValueAsBytes(invalid)));
            assertEquals(400, awaitToolFailure("status").getStatusCode(),
                    invalid.toString());
        }
    }

    // 【補足】status / cancel の要求本文上限（16KiB）は execute より小さい（フィクスチャの routes 定義で確認）。
    // 16KiB の callId を持つ reference は status / cancel では送信前に拒否されるが、execute では送信できる。
    @Test
    void enforcesTheSmallerLookupAndCancelRequestLimit() throws Exception {
        Map<String, Object> reference = toolReference();
        reference.put("callId", "x".repeat(16 * 1024));
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        assertEquals(16 * 1024, toolRoute("status")
                .required("requestBodyLimitBytes").intValue());
        assertEquals(16 * 1024, toolRoute("cancel")
                .required("requestBodyLimitBytes").intValue());

        assertThrows(IllegalArgumentException.class,
                () -> transport.status(lease, toolSession(), reference, 0));
        assertThrows(IllegalArgumentException.class,
                () -> transport.cancel(lease, toolSession(), reference));
        assertNull(captured.get());

        reply.set(json(200, JSON.writeValueAsBytes(findIn(toolSuite("execute"),
                "success").required("expected").required("body"))));
        transport.execute(lease, toolSession(), reference)
                .toCompletableFuture().get(2, TimeUnit.SECONDS);
        assertTrue(captured.get().length > 16 * 1024);
    }

    // 【補足】ツール応答の上限はちょうど 1MiB: 1MiB ちょうど（空白で水増し）なら受け付け、1 バイト超えると
    // 413 managed_runtime_attestation_too_large（再試行不可）。エラーメッセージに操作名が入ることも確認する。
    @Test
    void boundsToolResponsesAtOneMiB() throws Exception {
        byte[] valid = JSON.writeValueAsBytes(findIn(toolSuite("execute"),
                "success").required("expected").required("body"));
        int limit = 1024 * 1024;
        byte[] padded = new byte[limit];
        Arrays.fill(padded, (byte) ' ');
        System.arraycopy(valid, 0, padded, 0, valid.length);
        reply.set(json(200, padded));
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();

        // Six 1 MiB loopback exchanges; on a contended CI host a healthy
        // exchange can outlast a short wait, so budget past the transport's
        // own 30 s request deadline and let a wedge surface as the client's
        // classified failure instead of a bare test timeout.
        // ループバックで各 1 MiB の通信を 6 回行う。混雑した CI ホストでは正常な通信にも時間がかかる
        // ため、通信層自身の要求期限 30 秒を超える待ち時間を確保する。本当に応答しない場合は、テスト自体
        // のタイムアウトよりも先にクライアントが分類したエラーを得る。
        transport.execute(lease, session, reference)
                .toCompletableFuture().get(60, TimeUnit.SECONDS);
        transport.status(lease, session, reference, 0)
                .toCompletableFuture().get(60, TimeUnit.SECONDS);
        transport.cancel(lease, session, reference)
                .toCompletableFuture().get(60, TimeUnit.SECONDS);

        reply.set(json(200, Arrays.copyOf(padded, limit + 1)));
        for (String operation : List.of("execute", "status", "cancel")) {
            assertEquals(limit, toolRoute(operation)
                    .required("responseBodyLimitBytes").intValue());
            RuntimeBrokerException failure = awaitToolFailure(operation, 60,
                    TimeUnit.SECONDS);
            assertEquals(413, failure.getStatusCode());
            assertEquals("managed_runtime_attestation_too_large",
                    failure.getCode());
            assertEquals("Managed Runtime " + operation
                    + " response exceeds 1 MiB.", failure.getMessage());
            assertFalse(failure.isRetryable());
        }
    }

    // 【補足】共有フィクスチャの全エラーケースで、状態コードとエラーコードが保たれ、メッセージには操作名が入り、
    // 「attestation」という無関係な語が混ざらないこと（エラー文言の流用ミスを検出する）。
    @Test
    void retainsTheSharedToolErrorCodes() throws Exception {
        for (String operation : List.of("execute", "status", "cancel")) {
            for (JsonNode fixture : toolSuite(operation).required("cases")) {
                JsonNode expected = fixture.required("expected");
                int status = expected.required("status").intValue();
                if (status == 200) {
                    continue;
                }
                reply.set(json(status, errorBody(expected)));

                RuntimeBrokerException failure = awaitToolFailure(operation);
                assertEquals(status, failure.getStatusCode());
                assertEquals(expected.path("code").asText(
                        "managed_runtime_incompatible"), failure.getCode());
                assertTrue(failure.getMessage().contains(operation));
                assertFalse(failure.getMessage().contains("attestation"));
            }
        }
    }

    // 【補足】afterSequence（このシーケンス以降を返せというカーソル）が負なら送信前に拒否する。
    @Test
    void statusRejectsANegativeSequence() {
        assertThrows(IllegalArgumentException.class,
                () -> transport.status(
                        toolLease(server.getAddress().getPort()),
                        toolSession(), toolReference(), -1));
        assertNull(captured.get());
    }

    // 【補足】状態コード → 分類名の期待値表（共有フィクスチャの分類規則を Java の switch 式で再現したもの）。
    // Java 14+ の switch 式（case A, B -> 値）を使っている。
    private static String fixtureClassification(int status) {
        return switch (status) {
            case 401, 403 -> "credentials";
            case 400, 413 -> "protocol";
            case 409 -> "identity";
            default -> "incompatible";
        };
    }

    // 【補足】ツールフィクスチャの routes から、指定操作の定義（要求・応答のサイズ上限など）を取り出す。
    private JsonNode toolRoute(String route) {
        for (JsonNode candidate : toolSuite.required("routes")) {
            if (route.equals(candidate.required("key").textValue())) {
                return candidate;
            }
        }
        throw new AssertionError("missing tool route: " + route);
    }

    private JsonNode toolSuite(String route) {
        for (JsonNode candidate : toolSuite.required("suites")) {
            if (route.equals(candidate.required("route").textValue())) {
                return candidate;
            }
        }
        throw new AssertionError("missing tool suite: " + route);
    }

    private static JsonNode findIn(JsonNode suite, String id) {
        for (JsonNode fixture : suite.required("cases")) {
            if (id.equals(fixture.required("id").textValue())) {
                return fixture;
            }
        }
        throw new AssertionError("missing fixture: " + id);
    }

    private RuntimeBrokerException awaitToolFailure(String operation) {
        return awaitToolFailure(operation, 5, TimeUnit.SECONDS);
    }

    // 【補足】指定のツール操作（execute / status / cancel）を呼び、失敗することを確認してその RuntimeBrokerException を返す。
    // Future.get は失敗を ExecutionException で包み、さらに CompletionException で包まれる場合もあるので、
    // 中身を取り出してから型を確認している。
    private RuntimeBrokerException awaitToolFailure(String operation,
            long timeout, TimeUnit unit) {
        RuntimeLease lease = toolLease(server.getAddress().getPort());
        RuntimeSession session = toolSession();
        Map<String, Object> reference = toolReference();
        ExecutionException thrown = assertThrows(ExecutionException.class,
                () -> {
                    switch (operation) {
                        case "execute" -> transport.execute(lease, session,
                                reference).toCompletableFuture().get(timeout,
                                        unit);
                        case "status" -> transport.status(lease, session,
                                reference, 0).toCompletableFuture()
                                .get(timeout, unit);
                        case "cancel" -> transport.cancel(lease, session,
                                reference).toCompletableFuture().get(timeout,
                                        unit);
                        default -> throw new AssertionError(
                                "unknown operation");
                    }
                });
        Throwable cause = thrown.getCause();
        if (cause instanceof CompletionException completion
                && completion.getCause() != null) {
            cause = completion.getCause();
        }
        assertTrue(cause instanceof RuntimeBrokerException);
        return (RuntimeBrokerException) cause;
    }

    // 【補足】ツールフィクスチャの identity（トークン・リース ID・エポック）で、指定ポートに向けたリースを作る。
    private RuntimeLease toolLease(int port) {
        JsonNode identity = toolSuite.required("identity");
        return new RuntimeLease("runtime-01",
                URI.create("http://127.0.0.1:" + port + "/"),
                // 【補足】↑ 送信先（通常はスタブサーバーのポート）。
                identity.required("token").textValue(),
                identity.required("leaseId").textValue(),
                identity.required("epoch").longValue());
    }

    // 【補足】ツール系テストで共通に使う Runtime Session（フィクスチャの reference と同じ ID を持つ）。
    private static RuntimeSession toolSession() {
        return new RuntimeSession("harness-01", "runtime-session-01",
                "bootstrap", new RuntimeScope("tenant-a", "workspace-a",
                        "7", "/runtime/workspace",
                        "sha256:" + "a".repeat(64), "session"));
    }

    // 【補足】ツール v2 の標準的な実行参照。sessionId / promptId / callId / argsDigest の 4 キーが「識別子」で、
    // toolName / input は execute 時だけ送られる中身。テストではこれをコピーして一部を書き換えて使う。
    private static Map<String, Object> toolReference() {
        Map<String, Object> reference = new LinkedHashMap<>();
        reference.put("sessionId", "runtime-session-01");
        reference.put("promptId", "prompt-01");
        reference.put("callId", "call-01");
        reference.put("argsDigest", "sha256:0123456789abcdef0123456789abcdef"
                + "0123456789abcdef0123456789abcdef");
        reference.put("toolName", "read_file");
        reference.put("input", Map.of("path", "/workspace/README.md"));
        return reference;
    }

    // 【補足】attestation 応答の Runtime インスタンス ID・起動世代・リース ID・プロビジョン要求 ID・エポック（±1）の
    // どれか 1 つでも Seed と違えば、別の Runtime の証明とみなして 409 managed_runtime_identity_conflict（再試行不可）。
    // 古いエポック（-1）を受け入れると、過去のリース所有者になりすまされる恐れがあるため。
    @Test
    void rejectsAProofFromAnotherRuntimeLeaseOrProvision() throws IOException {
        String[][] changes = {
            {"runtimeInstanceId", "runtime-other"},
            {"runtimeIncarnation", "boot-other"},
            {"leaseId", "lease-other"},
            {"provisionRequestId", "provision-other"},
        };
        for (String[] change : changes) {
            ObjectNode body = successBody();
            body.put(change[0], change[1]);
            reply.set(json(200, JSON.writeValueAsBytes(body)));

            RuntimeBrokerException failure = awaitFailure(change[0]);

            assertEquals(409, failure.getStatusCode(), change[0]);
            assertEquals("managed_runtime_identity_conflict",
                    failure.getCode(), change[0]);
            assertFalse(failure.isRetryable(), change[0]);
        }
        long epoch = successBody().required("epoch").longValue();
        for (long otherEpoch : new long[] {epoch + 1, epoch - 1}) {
            ObjectNode body = successBody();
            body.put("epoch", otherEpoch);
            reply.set(json(200, JSON.writeValueAsBytes(body)));
            String label = "epoch " + otherEpoch;

            RuntimeBrokerException failure = awaitFailure(label);

            assertEquals(409, failure.getStatusCode(), label);
            assertEquals("managed_runtime_identity_conflict",
                    failure.getCode(), label);
            assertFalse(failure.isRetryable(), label);
        }
    }

    // 【補足】渡した Seed とリースのトークン・リース ID・エポックが一致しなければ、HTTP を送る前に拒否する
    // （200ms 待ってもサーバーに要求が届かない＝ requested ラッチが下りないことで確認）。
    @Test
    void refusesASeedThatDoesNotBindTheLease() throws InterruptedException {
        JsonNode identity = suite.required("identity");
        String leaseId = identity.required("leaseId").textValue();
        long epoch = identity.required("epoch").longValue();
        String token = identity.required("token").textValue();
        int port = server.getAddress().getPort();

        assertThrows(IllegalArgumentException.class, () -> attest(transport,
                port, leaseId, epoch, "other-token"));
        assertThrows(IllegalArgumentException.class, () -> attest(transport,
                port, "other-lease", epoch, token));
        assertThrows(IllegalArgumentException.class, () -> attest(transport,
                port, leaseId, epoch + 1, token));
        assertThrows(IllegalArgumentException.class, () -> attest(transport,
                port, leaseId, epoch - 1, token));
        assertFalse(requested.await(200, TimeUnit.MILLISECONDS));
    }

    // 【補足】境界値テスト: フィクスチャが定める上限と BODY_LIMIT_BYTES が一致し、ちょうど上限サイズの応答は受け付ける。
    @Test
    void acceptsAResponseOfExactlyTheLimit() throws Exception {
        assertEquals(suite.required("route").required("responseBodyLimitBytes")
                .intValue(), HttpRuntimeTransport.BODY_LIMIT_BYTES);
        byte[] proof = JSON.writeValueAsBytes(successBody());
        byte[] padded = new byte[HttpRuntimeTransport.BODY_LIMIT_BYTES];
        Arrays.fill(padded, (byte) ' ');
        System.arraycopy(proof, 0, padded, 0, proof.length);
        reply.set(json(200, padded));

        attest().toCompletableFuture().get(2, TimeUnit.SECONDS);
    }

    // 【補足】1GiB を宣言して延々と送り続けるサーバーに対し、上限に達した時点で読むのをやめて 413 にし、
    // 接続を閉じること（宣言された残りの本文を最後まで待たない）。サーバー側が IOException になることで確認する。
    @Test
    void stopsReadingAtTheLimitWithoutWaitingForTheDeclaredBody()
            throws Exception {
        CountDownLatch release = new CountDownLatch(1);
        CountDownLatch closed = new CountDownLatch(1);
        HttpServer endless = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        endless.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type",
                    "application/json");
            exchange.sendResponseHeaders(200, 1L << 30);
            OutputStream out = exchange.getResponseBody();
            try {
                // Keep the declared body coming: only the client closing
                // its side can end this exchange early.
                // 宣言した本文を送り続ける。この通信を途中で終了できるのはクライアント側が接続を閉じた場合
                // だけである。
                while (!release.await(5, TimeUnit.MILLISECONDS)) {
                    out.write(new byte[HttpRuntimeTransport.BODY_LIMIT_BYTES
                            + 1]);
                    out.flush();
                }
            } catch (IOException gone) {
                closed.countDown();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        endless.start();
        try {
            RuntimeBrokerException failure = awaitFailure(transport,
                    endless.getAddress().getPort(), null);

            assertEquals(413, failure.getStatusCode());
            assertEquals("managed_runtime_attestation_too_large",
                    failure.getCode());
            assertTrue(closed.await(2, TimeUnit.SECONDS));
        } finally {
            release.countDown();
            endless.stop(0);
        }
    }

    // 【補足】BoundedBodySubscriber（応答本文を上限付きで受け取る Flow.Subscriber 実装）は、最初から上限サイズ（8MiB）の
    // バッファを確保せず、届いた量に応じて拡張すること。小さな応答のたびに 8MiB 確保するとメモリを浪費するため。
    @Test
    void growsTheResponseBufferWithTheBodyInsteadOfReservingTheCap() {
        // A checkpoint answer is a few hundred bytes under an 8 MiB cap.
        // チェックポイントの応答は数百バイトで、上限は 8 MiB。
        byte[] answer = pattern(183);
        AtomicBoolean cancelled = new AtomicBoolean();
        HttpRuntimeTransport.BoundedBodySubscriber subscriber = deliver(
                ProviderRuntimeProtocol.limit("checkpoint"), answer,
                answer.length, cancelled);

        assertTrue(subscriber.capacity() <= 64 * 1024,
                "capacity " + subscriber.capacity());
        HttpRuntimeTransport.BoundedBody body = subscriber.getBody()
                .toCompletableFuture().join();
        assertArrayEquals(answer, body.bytes());
        assertFalse(body.overflow());
        assertFalse(cancelled.get());
    }

    // 【補足】上限を超える本文は、上限ちょうどまでを保持して overflow=true とし、残りは購読をキャンセルする。
    // 下の assertTruncatedAtTheCap(上限, 送信長, チャンクサイズ) を、バッファ拡張の各パターンで呼んでいる。
    @Test
    void keepsExactlyTheCapOfAnOversizedBodyAndCancelsTheRest() {
        // The delivery that crosses the cap fits only in part: without
        // growth, after doubling, and in one delivery past double.
        // 上限をまたぐ回のデータは一部しか収まらない。容量を増やさない場合、倍増した後、倍増後の容量を
        // 1 回の配信で超える場合を扱う。
        assertTruncatedAtTheCap(0, 5, 5);
        assertTruncatedAtTheCap(10, 12, 6);
        assertTruncatedAtTheCap(20_000, 3 * 8192, 8192);
        assertTruncatedAtTheCap(100_000, 100_001, 100_001);
    }

    // 【補足】上限ちょうどの先頭バイト列だけが残り、overflow と cancel が立ち、容量が上限を超えていないことを確認する。
    private static void assertTruncatedAtTheCap(int limit, int length,
            int chunk) {
        byte[] sent = pattern(length);
        AtomicBoolean cancelled = new AtomicBoolean();
        HttpRuntimeTransport.BoundedBodySubscriber subscriber = deliver(limit,
                sent, chunk, cancelled);

        HttpRuntimeTransport.BoundedBody body = subscriber.getBody()
                .toCompletableFuture().join();
        assertArrayEquals(Arrays.copyOf(sent, limit), body.bytes());
        assertTrue(body.overflow());
        assertTrue(cancelled.get());
        assertEquals(limit, subscriber.capacity());
    }

    // 【補足】HTTP クライアントの代わりに、本文を指定チャンクに分けて onNext で直接流し込むヘルパー。
    // Flow.Subscription（Java 9 の Reactive Streams 互換 API）のスタブで cancel が呼ばれたかを記録する。
    private static HttpRuntimeTransport.BoundedBodySubscriber deliver(
            int limit, byte[] body, int chunk, AtomicBoolean cancelled) {
        HttpRuntimeTransport.BoundedBodySubscriber subscriber =
                new HttpRuntimeTransport.BoundedBodySubscriber(limit);
        subscriber.onSubscribe(new Flow.Subscription() {
            @Override
            public void request(long count) {
            }

            @Override
            public void cancel() {
                cancelled.set(true);
            }
        });
        for (int offset = 0; offset < body.length; offset += chunk) {
            subscriber.onNext(List.of(ByteBuffer.wrap(body, offset,
                    Math.min(chunk, body.length - offset))));
        }
        subscriber.onComplete();
        return subscriber;
    }

    private static byte[] pattern(int length) {
        // Period 251 divides no chunk size here, so a misplaced chunk shows.
        // 周期 251 で割り切れるチャンクサイズはここでは使わないので、チャンク位置のずれが分かる。
        byte[] bytes = new byte[length];
        for (int index = 0; index < length; index++) {
            bytes[index] = (byte) (index % 251);
        }
        return bytes;
    }

    // 【補足】attestation 要求に 307 リダイレクトが返っても追わず、502 managed_runtime_incompatible（再試行不可）にする。
    // リダイレクト先（本物のスタブサーバー）には要求が届かない（captured が null）ことも確認する。
    @Test
    void doesNotFollowRedirects() throws Exception {
        reply.set(json(200, JSON.writeValueAsBytes(successBody())));
        String target = "http://127.0.0.1:" + server.getAddress().getPort()
                + HttpRuntimeTransport.PATH;
        // 【補足】↑ リダイレクト先として、正しい応答を返すスタブサーバーの attestation パスを指定する。
        HttpServer moved = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        moved.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            exchange.getResponseHeaders().set("Location", target);
            exchange.sendResponseHeaders(307, -1);
            exchange.close();
        });
        moved.start();
        try {
            RuntimeBrokerException failure = awaitFailure(transport,
                    moved.getAddress().getPort(), null);

            assertEquals(502, failure.getStatusCode());
            assertEquals("managed_runtime_incompatible", failure.getCode());
            assertFalse(failure.isRetryable());
            assertNull(captured.get());
        } finally {
            moved.stop(0);
        }
    }

    private CompletionStage<RuntimeAttestation> attest() {
        return attest(transport, server.getAddress().getPort());
    }

    private CompletionStage<RuntimeAttestation> attest(
            HttpRuntimeTransport client, int port) {
        JsonNode identity = suite.required("identity");
        return attest(client, port, identity.required("leaseId").textValue(),
                identity.required("epoch").longValue(),
                identity.required("token").textValue());
    }

    // 【補足】attestation フィクスチャの identity から Seed を組み立てて attest を呼ぶ。Seed のリース ID・エポック・
    // トークンだけ差し替えられるようにして、Seed とリースの不一致を試せるようにしている。
    private CompletionStage<RuntimeAttestation> attest(
            HttpRuntimeTransport client, int port, String seedLeaseId,
            long seedEpoch, String seedToken) {
        JsonNode identity = suite.required("identity");
        RuntimeProvisionSeed seed = new RuntimeProvisionSeed(
                identity.required("provisionRequestId").textValue(),
                identity.required("runtimeInstanceId").textValue(),
                identity.required("runtimeIncarnation").textValue(),
                seedLeaseId, seedEpoch, seedToken);
        return client.attest(lease(port),
                new RuntimeProvisionRequest(scope(), "session-1"), seed);
    }

    private RuntimeScope scope() {
        JsonNode identity = suite.required("identity");
        return new RuntimeScope(
                identity.required("tenantId").textValue(),
                identity.required("workspaceId").textValue(),
                identity.required("workspaceGeneration").textValue(),
                identity.required("workspaceCwd").textValue(),
                identity.required("capabilityDigest").textValue(),
                identity.required("isolationClass").textValue());
    }

    private RuntimeLease lease(int port) {
        return lease(port, suite.required("identity").required("epoch")
                .longValue());
    }

    private RuntimeLease lease(int port, long epoch) {
        JsonNode identity = suite.required("identity");
        return new RuntimeLease(
                identity.required("runtimeInstanceId").textValue(),
                URI.create("http://127.0.0.1:" + port + "/"),
                // 【補足】↑ 指定ポートに向けたリース（エポックは引数で上書き可能）。
                identity.required("token").textValue(),
                identity.required("leaseId").textValue(), epoch);
    }

    private RuntimeBrokerException awaitFailure() {
        return awaitFailure(null);
    }

    private RuntimeBrokerException awaitFailure(String label) {
        return awaitFailure(transport, server.getAddress().getPort(), label);
    }

    // 【補足】attestation が失敗することを確認し、原因の RuntimeBrokerException を取り出して返す共通ヘルパー。
    private RuntimeBrokerException awaitFailure(HttpRuntimeTransport client,
            int port, String label) {
        ExecutionException thrown = assertThrows(ExecutionException.class,
                () -> attest(client, port).toCompletableFuture().get(2,
                        TimeUnit.SECONDS), label);
        Throwable cause = thrown.getCause();
        if (cause instanceof CompletionException completion
                && completion.getCause() != null) {
            cause = completion.getCause();
        }
        assertTrue(cause instanceof RuntimeBrokerException, label);
        return (RuntimeBrokerException) cause;
    }

    private ObjectNode successBody() {
        return (ObjectNode) find("success").required("expected")
                .required("body").deepCopy();
    }

    // 【補足】成功応答の指定フィールドを、任意の数値表記（"2.0000000000000001" など）に置き換えた生 JSON を作る。
    // 一旦 "@" という文字列を入れてシリアライズし、"\"@\"" を表記どおりの文字列に置換する。
    private byte[] successBodyWith(String field, String number)
            throws IOException {
        ObjectNode body = successBody();
        body.required(field);
        // Jackson would normalize the spelling, so splice the literal in.
        // Jackson は表記を正規化するため、リテラルを直接差し込む。
        body.put(field, "@");
        return JSON.writeValueAsString(body).replace("\"@\"", number)
                .getBytes(StandardCharsets.UTF_8);
    }

    private JsonNode find(String id) {
        for (JsonNode fixture : suite.required("cases")) {
            if (id.equals(fixture.required("id").textValue())) {
                return fixture;
            }
        }
        throw new AssertionError("missing fixture: " + id);
    }

    private static byte[] errorBody(JsonNode expected) throws IOException {
        ObjectNode body = JSON.createObjectNode();
        if (expected.has("code")) {
            body.put("code", expected.required("code").textValue());
        }
        return JSON.writeValueAsBytes(body);
    }

    private static Reply json(int status, byte[] body) {
        return new Reply(status, body, "no-store", "application/json");
    }

    // 【補足】スタブサーバーが返す応答の計画（状態コード・本文・Cache-Control・Content-Type）。
    private record Reply(int status, byte[] body, String cacheControl,
            String contentType) {
    }
}
