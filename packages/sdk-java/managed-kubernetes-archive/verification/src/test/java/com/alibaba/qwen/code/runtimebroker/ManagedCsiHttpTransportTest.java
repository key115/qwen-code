package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiProtocol;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletionException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: HttpRuntimeTransport.attestCsi()（Runtime Broker から CSI ワーカーへ
// 「このストレージ/Pod の組み合わせで起動したか」を確認する証明（attestation）HTTP リクエスト）の単体テスト。
// JDK 標準の簡易 HTTP サーバー（com.sun.net.httpserver.HttpServer）をローカルに立てて CSI ワーカー役をさせ、
// 送信内容（パス・メソッド・認証ヘッダー・本文）と、返答の検証ロジックを確かめる。
// 【補足】期待値は TypeScript 側と共有の契約フィクスチャ
// packages/cli/src/serve/contracts/managed-csi-v1.fixtures.json から読む。Java（Broker）と
// TypeScript（CLI 側の managed-csi ワーカー）が同じ JSON を使うことで、両言語のプロトコル実装のずれを防ぐ。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
class ManagedCsiHttpTransportTest {
    // 【補足】検証内容（テスト名: 認証付き CSI リクエストを 1 回送り、ストレージが食い違う返答や
    // context だけの返答は拒否する）:
    //   1. 1 回目: 正しい返答（original）→ そのまま受理される
    //   2. 2 回目: Pod の uid だけ別物（crossed）→ workspace_csi_identity_conflict（再試行不可）
    //   3. 3 回目: context 部分しか無い返答 → 同じく workspace_csi_identity_conflict
    //   4. 別 Runtime のリース、不正な nodeName、リダイレクト追従する HttpClient は、送信前に
    //      IllegalArgumentException で弾かれる（サーバー呼び出し回数が 3 のままであることで確認）
    @Test
    void sendsOneAuthenticatedCsiRequestAndRefusesCrossedStorageOrContextOnlyReplies() throws Exception {
        // 【補足】フィクスチャの boot（起動時に渡す context と storage）と expectedPod から、
        // 本番と同じ形の RuntimeScope / RuntimeProvisionRequest / RuntimeProvisionSeed を組み立てる。
        var fixtures = ManagedContextProtocol.parse(Files.readAllBytes(
                VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-v1.fixtures.json")));
        var boot = map(fixtures.get("boot"));
        var context = map(boot.get("context"));
        var storage = map(boot.get("storage"));
        var pod = map(fixtures.get("expectedPod"));
        var scope = new RuntimeScope((String) context.get("tenantId"), (String) context.get("workspaceId"),
                (String) context.get("workspaceGeneration"), (String) context.get("mountRoot"),
                (String) context.get("capabilityDigest"), (String) context.get("isolationClass"));
        var request = new RuntimeProvisionRequest(scope,
                scope.getIsolationClass().equals("session") ? "harness" : null,
                "kubernetes-workspace", (String) context.get("storageId"));
        var seed = new RuntimeProvisionSeed((String) context.get("provisionRequestId"),
                (String) context.get("runtimeInstanceId"), (String) context.get("runtimeIncarnation"),
                (String) context.get("leaseId"), BrokerValues.exactLong(context.get("epoch")),
                (String) context.get("token"));
        var original = map(fixtures.get("attestationResponse"));
        var crossed = new LinkedHashMap<>(original);
        crossed.put("pod", Map.of("uid", "22222222-2222-3333-4444-555555555555",
                "namespace", pod.get("namespace"), "nodeName", pod.get("nodeName")));
        // 【補足】サーバーが呼ばれるたびに順番に返す応答: 正しい返答 → Pod 食い違い → context のみ。
        var answers = new ArrayList<>(java.util.List.of(original, crossed, original.get("context")));
        var calls = new java.util.concurrent.atomic.AtomicInteger();
        var errors = new java.util.concurrent.ConcurrentLinkedQueue<Throwable>();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        // 【補足】ポート 0 は空いているポートを OS に自動で選ばせる指定。
        // ハンドラー内の assertEquals 失敗はサーバースレッドで起きるため JUnit に伝わらない。そこで errors に
        // 溜めておき、最後にメインスレッドで「空であること」を確認する。
        server.createContext("/", exchange -> {
            try {
                assertEquals(ManagedCsiProtocol.ATTEST_PATH, exchange.getRequestURI().toString());
                assertEquals("POST", exchange.getRequestMethod());
                assertEquals("Bearer " + seed.getToken(), exchange.getRequestHeaders().getFirst("Authorization"));
                assertEquals("no-store", exchange.getRequestHeaders().getFirst("Cache-Control"));
                assertEquals(seed.getLeaseId(), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"));
                assertEquals(Long.toString(seed.getEpoch()), exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"));
                assertEquals(fixtures.get("attestationRequest"), ManagedContextProtocol.parse(exchange.getRequestBody().readAllBytes()));
                byte[] bytes = JsonCodec.encode(answers.get(calls.getAndIncrement()));
                exchange.getResponseHeaders().set("Cache-Control", "no-store");
                exchange.getResponseHeaders().set("Content-Type", "application/json");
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
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                    URI.create("http://127.0.0.1:" + server.getAddress().getPort()), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            // 【補足】attestCsi は非同期（CompletionStage）を返すので、join() で完了を待つ。
            // 失敗は CompletionException に包まれて投げられるため、getCause() で中身を取り出して確認する。
            var transport = new HttpRuntimeTransport();
            assertEquals(original, transport.attestCsi(lease, request, seed, storage, pod).toCompletableFuture().join());
            for (int index = 0; index < 2; index++) {
                var failure = assertInstanceOf(RuntimeBrokerException.class, assertThrows(CompletionException.class,
                        () -> transport.attestCsi(lease, request, seed, storage, pod).toCompletableFuture().join()).getCause());
                assertEquals("workspace_csi_identity_conflict", failure.getCode());
                assertFalse(failure.isRetryable());
            }
            var foreign = new RuntimeLease("other-runtime", lease.getEndpoint(), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            assertThrows(IllegalArgumentException.class, () -> transport.attestCsi(foreign, request, seed, storage, pod));
            var invalidPod = new LinkedHashMap<>(pod);
            invalidPod.put("nodeName", "node.");
            assertThrows(IllegalArgumentException.class, () -> transport.attestCsi(lease, request, seed, storage, invalidPod));
            // 【補足】リダイレクトを自動追従する HttpClient は、トークンを別ホストへ送ってしまう恐れがあるため
            // トランスポート側で使用自体を拒否する。
            var redirects = new HttpRuntimeTransport(java.net.http.HttpClient.newBuilder()
                    .followRedirects(java.net.http.HttpClient.Redirect.ALWAYS).build());
            assertThrows(IllegalArgumentException.class, () -> redirects.attestCsi(lease, request, seed, storage, pod));
            assertEquals(3, calls.get());
            assertEquals(java.util.List.of(), new ArrayList<>(errors));
        } finally {
            server.stop(0);
        }
    }

    // 【補足】JSON をパースした結果（Object）を Map にキャストするだけのヘルパー（無検査キャストの警告を抑止）。
    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object value) {
        return (Map<String, Object>) value;
    }
}
