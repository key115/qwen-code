package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: HttpRuntimeTransport（Broker から Worker への HTTP クライアント）のうち、
// 管理対象拡張機能（managed extension）関連の通信を、実際の HTTP で検証する結合寄りの単体テスト。
// JDK 標準の com.sun.net.httpserver.HttpServer を 127.0.0.1 のランダムポート（0 指定）で起動し、
// Worker の振りをさせる。これにより次を確認する:
//   - Worker が返すスキル関連の拒否コード（409）を、プロトコル境界内のときだけ信用して透過すること
//   - attest（起動証明）で実際の起動設定（拡張キャッシュディレクトリ）を送り、異なる応答を拒否すること
//   - パッケージのバイナリをそのままストリーム送信し、準備操作には毎回非公開設定を注入すること
class ManagedExtensionTransportTest {
    private static final String OPERATION = "550e8400-e29b-41d4-a716-446655440000";
    private static final RuntimeScope SCOPE = new RuntimeScope("tenant", "workspace", "1", "/workspace",
            ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST, "session");
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】Worker が規定内の形式で返したスキル関連の拒否コード（9 種）は、そのまま 409・同じ code・
    // 再試行不可（isRetryable=false）として呼び出し元に伝わることを確認する。
    @ParameterizedTest
    @ValueSource(strings = {"source_changed", "skill_source_unavailable", "skill_source_busy",
        "skill_snapshot_unavailable", "skill_snapshot_capacity", "skill_snapshot_pending",
        "skill_snapshot_conflict", "skill_source_limit", "skill_candidate_limit"})
    void preservesTheWorkersBoundedSkillRefusals(String code) throws Exception {
        var failure = skillFailure(code, "valid");
        assertEquals(409, failure.getStatusCode());
        assertEquals(code, failure.getCode());
        assertFalse(failure.isRetryable());
    }

    // 【補足】応答が規定の境界から外れている場合は Worker のコードを信用しないことを確認する。mode の意味:
    //   unknown=未知のコード / extra=余分なフィールド / wrong-path=スキル以外の操作（extensionStop）への応答 /
    //   wrong-status=409 以外の HTTP ステータス（500）/ cacheable=Cache-Control がキャッシュ可 /
    //   non-json=Content-Type が JSON でない / encoded=gzip 圧縮 / overflow=応答サイズ上限超過
    // 500 は managed_runtime_unavailable（Worker 不調）、それ以外は managed_runtime_identity_conflict
    // （相手が正しい Worker か信用できない）として扱われる。
    @ParameterizedTest
    @ValueSource(strings = {"unknown", "extra", "wrong-path", "wrong-status", "cacheable", "non-json", "encoded", "overflow"})
    void doesNotTrustSkillCodesOutsideTheirProtocolBoundary(String mode) throws Exception {
        var failure = skillFailure("source_changed", mode);
        assertEquals("wrong-status".equals(mode) ? "managed_runtime_unavailable" : "managed_runtime_identity_conflict", failure.getCode());
    }

    // 【補足】mode に応じて壊れ方を変えた 409 応答を返す偽 Worker を立て、extensionControl（スキル候補取得）
    // または extensionStop を呼んで、失敗の原因（RuntimeBrokerException）を取り出して返すヘルパー。
    // CompletableFuture.get() は失敗を ExecutionException で包むので getCause() で中身を取り出している。
    private RuntimeBrokerException skillFailure(String code, String mode) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            assertEquals("Bearer token", exchange.getRequestHeaders().getFirst("Authorization"));
            exchange.getRequestBody().readAllBytes();
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("code", "unknown".equals(mode) ? "unrecognized_skill_code" : code);
            if ("extra".equals(mode)) {
                fields.put("error", "private failure");
            }
            if ("overflow".equals(mode)) {
                fields.put("padding", "x".repeat(ManagedExtensionProtocol.RESPONSE_LIMIT));
            }
            byte[] body = JsonCodec.encode(fields);
            exchange.getResponseHeaders().set("Cache-Control", "cacheable".equals(mode) ? "max-age=60" : "no-store");
            exchange.getResponseHeaders().set("Content-Type", "non-json".equals(mode) ? "text/plain" : "application/json");
            if ("encoded".equals(mode)) {
                exchange.getResponseHeaders().set("Content-Encoding", "gzip");
            }
            exchange.sendResponseHeaders("wrong-status".equals(mode) ? 500 : 409, body.length);
            try (var output = exchange.getResponseBody()) {
                output.write(body);
            }
        });
        server.start();
        try {
            // 【補足】起動した偽 Worker のポートを指すリース（Worker への接続情報と認証トークン）を作る。
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            var context = new ContextBinding("tenant", "workspace", 1, "storage", "nested/project", "context-config", 3);
            var operation = "wrong-path".equals(mode) ? transport.extensionStop(lease, "retirement")
                    : transport.extensionControl(binding, "harness", context, Map.of("kind", "extension-skill-candidates", "operationId", OPERATION));
            var failure = assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> operation.toCompletableFuture().get(5, TimeUnit.SECONDS));
            return (RuntimeBrokerException) failure.getCause();
        } finally {
            server.stop(0);
        }
    }

    // 【補足】起動証明（attestation）の検証。手順:
    //   1. 拡張キャッシュディレクトリ未設定の HttpRuntimeTransport は attest を拒否（IllegalArgumentException）
    //   2. withManagedExtensionCacheDirectory() で設定すれば attest が成功し、送信した要求が
    //      ManagedContextProtocol.attestationRequest() で期待する JSON と一致する
    //   3. Worker が別ディレクトリ（other）の拡張設定を返したら、起動設定と食い違うので失敗する
    // Worker が実際に Broker の想定どおりの構成で起動したかを確かめる仕組みのテスト。
    @Test
    void extendedAttestationUsesTheActualLaunchConfigurationAndRejectsADifferentCache(@TempDir Path directory) throws Exception {
        var request = new RuntimeProvisionRequest(SCOPE, "harness", "local-process", "storage");
        var seed = RuntimeProvisionSeed.create("extension-attest", 1);
        var configuration = ManagedExtensionExecutionProfile.configuration(SCOPE.getCapabilityDigest(), directory.toString(), null);
        var boot = ManagedContextProtocol.boot(request, seed, configuration);
        AtomicReference<byte[]> captured = new AtomicReference<>();
        AtomicReference<Map<String, Object>> response = new AtomicReference<>(ManagedContextProtocol.attestationResponse(boot.toWire()));
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/managed-runtime/v3/attest", exchange -> {
            assertEquals("Bearer " + seed.getToken(), exchange.getRequestHeaders().getFirst("Authorization"));
            captured.set(exchange.getRequestBody().readAllBytes());
            byte[] bytes = JsonCodec.encode(response.get());
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
        try {
            // 【補足】プロビジョニング時のシード（seed）から得た仮ランタイム ID・トークンで偽 Worker 向けリースを作る。
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:" + server.getAddress().getPort()),
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            assertThrows(IllegalArgumentException.class, () -> new HttpRuntimeTransport().attest(lease, request, seed));
            var transport = new HttpRuntimeTransport().withManagedExtensionCacheDirectory(directory.toString(), null);
            assertEquals(SCOPE, transport.attest(lease, request, seed).toCompletableFuture().get(5, TimeUnit.SECONDS).getScope());
            assertEquals(JSON.readTree(JsonCodec.encode(ManagedContextProtocol.attestationRequest(boot.toWire()))), JSON.readTree(captured.get()));
            var changed = new LinkedHashMap<>(ManagedContextProtocol.attestationResponse(boot.toWire()));
            changed.put("managedExtensions", ManagedExtensionExecutionProfile.configuration(SCOPE.getCapabilityDigest(), directory.resolve("other").toString(), null));
            response.set(changed);
            assertThrows(java.util.concurrent.ExecutionException.class,
                    () -> transport.attest(lease, request, seed).toCompletableFuture().get(5, TimeUnit.SECONDS));
        } finally {
            server.stop(0);
        }
    }

    // 【補足】次の 3 つの通信を 1 つの偽 Worker で順に検証する:
    //   1. installExtensionPackage: 128KiB の乱数バイナリを PUT /.../packages/<sha256> に
    //      application/gzip で「バイト列そのまま」送ること（文字コード変換で壊れないこと）
    //   2. extensionControl(extension-prepare): configureExtensionPreparation() で登録した解決関数が
    //      毎回（2 回送れば 2 回）呼ばれ、非公開設定（API_TOKEN など）が送信 JSON に注入されること。
    //      呼び出し元の operation 自体には settings が含まれない（秘密情報を外部入力に混ぜない設計）
    //      また sessionKey は harness セッション ID、contextBinding には cwd とリビジョンが入る
    //   3. extensionStop: POST /.../extensions/retire に retirementId だけを送ること
    // リース ID・エポックが毎回ヘッダー（X-Qwen-Managed-Lease-*）で送られることもサーバー側で検証している。
    @Test
    void streamsBinaryBytesAndInjectsPrivateSettingsOnEveryExactPreparation(@TempDir Path directory) throws Exception {
        AtomicReference<byte[]> requestBytes = new AtomicReference<>();
        AtomicReference<String> method = new AtomicReference<>();
        AtomicReference<String> path = new AtomicReference<>();
        AtomicReference<String> contentType = new AtomicReference<>();
        AtomicReference<byte[]> response = new AtomicReference<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            method.set(exchange.getRequestMethod());
            path.set(exchange.getRequestURI().getRawPath());
            contentType.set(exchange.getRequestHeaders().getFirst("Content-Type"));
            assertEquals("Bearer token", exchange.getRequestHeaders().getFirst("Authorization"));
            assertEquals("lease", exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Id"));
            assertEquals("1", exchange.getRequestHeaders().getFirst("X-Qwen-Managed-Lease-Epoch"));
            requestBytes.set(exchange.getRequestBody().readAllBytes());
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, response.get().length);
            exchange.getResponseBody().write(response.get());
            exchange.close();
        });
        server.start();
        try {
            // 【補足】偽 Worker のポートを指すリースと、READY 状態のバインディングを用意する。
            var lease = new RuntimeLease("worker", URI.create("http://127.0.0.1:" + server.getAddress().getPort()), "token", "lease", 1);
            var binding = new RuntimeBindingRecord("binding", new RuntimeProvisionRequest(SCOPE, "harness"), 1,
                    RuntimeBindingRecord.State.READY, lease, false, null, null, 0, 0, Instant.now(), Instant.now());
            var transport = new HttpRuntimeTransport();
            byte[] binary = new byte[128 * 1024];
            new java.util.Random(1).nextBytes(binary);
            String digest = DigestUtils.sha256Hex(binary);
            Path archive = directory.resolve("extension.tar.gz");
            Files.write(archive, binary);
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "packageDigest", digest)));
            transport.installExtensionPackage(binding, digest, archive).toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals("PUT", method.get());
            assertEquals("/internal/managed-runtime/v3/extensions/packages/" + digest, path.get());
            assertEquals("application/gzip", contentType.get());
            assertArrayEquals(binary, requestBytes.get());

            AtomicInteger resolutions = new AtomicInteger();
            transport.configureExtensionPreparation((owner, harness, operation) -> {
                assertEquals(binding, owner);
                assertEquals("harness", harness);
                assertFalse(operation.containsKey("settings"));
                var privateOperation = new LinkedHashMap<>(operation);
                privateOperation.put("settings", Map.of("extension", Map.of("API_TOKEN", "private-setting")));
                privateOperation.put("packageManifests", Map.of());
                privateOperation.put("toolProfile", "SHELL");
                resolutions.incrementAndGet();
                return CompletableFuture.completedFuture(privateOperation);
            });
            var operation = new LinkedHashMap<String, Object>();
            operation.put("kind", "extension-prepare");
            operation.put("operationId", OPERATION);
            operation.put("command", Map.of("operationId", OPERATION, "actorKey", "a".repeat(64), "expectedRevision", 0, "extensions", List.of()));
            operation.put("expectedRevision", 0);
            operation.put("extensions", List.of());
            operation.put("baseMcpServers", List.of());
            operation.put("baseHookCatalog", null);
            response.set(JsonCodec.encode(Map.of("protocolVersion", 1,
                    "sessionKey", Map.of("tenantId", "tenant", "workspaceId", "workspace", "sessionId", "harness"),
                    "result", Map.of("operationId", OPERATION, "state", "prepared", "revision", 1, "executionMode", "developer-process-group"))));
            var context = new ContextBinding("tenant", "workspace", 1, "storage", "nested/project", "context-config", 3);
            for (int attempt = 0; attempt < 2; attempt++) {
                transport.extensionControl(binding, "harness", context, operation).toCompletableFuture().get(5, TimeUnit.SECONDS);
            }
            assertEquals(2, resolutions.get());
            assertEquals("POST", method.get());
            JsonNode wire = JSON.readTree(requestBytes.get());
            assertFalse(wire.has("runtimeSessionId"));
            assertEquals("harness", wire.required("sessionKey").required("sessionId").textValue());
            assertEquals("nested/project", wire.required("contextBinding").required("cwdRelative").textValue());
            assertEquals("3", wire.required("contextBinding").required("contextRevision").textValue());
            assertEquals("private-setting", wire.required("operation").required("settings").required("extension").required("API_TOKEN").textValue());

            response.set(JsonCodec.encode(Map.of("protocolVersion", 1, "retirementId", "retirement", "state", "stopped")));
            transport.extensionStop(lease, "retirement").toCompletableFuture().get(5, TimeUnit.SECONDS);
            assertEquals("/internal/managed-runtime/v3/extensions/retire", path.get());
            assertEquals(Map.of("protocolVersion", 1, "retirementId", "retirement"), JSON.readValue(requestBytes.get(), Map.class));
        } finally {
            server.stop(0);
        }
    }
}
