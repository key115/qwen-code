package com.alibaba.qwen.code.managedagent;

// 【補足】このファイルの役割: Hosted Harness の「コールドロード（cold load）」＝プロセスに読み込まれて
// いない Session を Session Store（DB）から復元して開く処理、をドライバーから任意のタイミングで
// 起動させるためのテスト用プローブ。HostedWorkspaceToolTurnIT から生成され、共有ゲート HttpServer に
// "/cold-load" を登録する。リクエスト本文によって 2 種類の動作をする:
// 1. "damage" あり: Shell 出力キャプチャの stderr 封印（seal）Resource を空バイト列に壊す（true）／
//    元に戻す（false）。壊れたデータで復元を試みたときにきちんと失敗することを検証するための障害注入。
// 2. "damage" なし: Java SDK（HostedHarnessClient.loadSession）で Session をロードし、結果または
//    HTTP エラー（ステータスと本文）をそのままドライバーへ返す。
import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.ManagedSessionStoreConnection;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.springframework.jdbc.core.JdbcTemplate;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

final class HostedWorkspaceColdLoadProbe implements AutoCloseable {
    private final JdbcTemplate jdbc;
    private final String tenant;
    // 【補足】damaged: 壊した Resource の resource_id → 元のバイト列。復旧時と close() 時に書き戻すため保持する。
    private final Map<String, byte[]> damaged = new HashMap<>();

    HostedWorkspaceColdLoadProbe(JdbcTemplate jdbc, String tenant, List<Map<String, Object>> sessions,
            String storeUrl, HttpServer server) {
        this.jdbc = jdbc;
        this.tenant = tenant;
        ObjectMapper json = new ObjectMapper();
        server.createContext("/cold-load", exchange -> {
            try {
                var request = json.readTree(exchange.getRequestBody());
                String sessionId = request.path("sessionId").asText();
                var session = sessions.stream().filter(value -> value.get("sessionId").equals(sessionId))
                        .findFirst().orElseThrow();
                byte[] response;
                int status = 200;
                if (request.has("damage")) {
                    String manifestId = request.path("manifestResourceId").asText();
                    var manifest = json.readTree(resource(sessionId, manifestId));
                    // 【補足】seal Resource の ID は [captureId, "stderr", "seal"] の JSON を SHA-256 した 16 進文字列で
                    // 決定的に求まる（HostedShellOutputProbe のセグメント ID 導出と同じ考え方）。
                    String sealId = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(
                            json.writeValueAsBytes(List.of(manifest.path("captureId").asText(), "stderr", "seal"))));
                    if (request.path("damage").asBoolean()) {
                        assertThat(damaged.putIfAbsent(sealId, resource(sessionId, sealId))).isNull();
                        assertThat(jdbc.update("UPDATE ma_resource SET inline_bytes = ?"
                                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                                new byte[0], tenant, sessionId, sealId)).isEqualTo(1);
                    } else {
                        byte[] original = damaged.remove(sealId);
                        assertThat(original).isNotNull();
                        assertThat(jdbc.update("UPDATE ma_resource SET inline_bytes = ?"
                                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                                original, tenant, sessionId, sealId)).isEqualTo(1);
                    }
                    response = json.writeValueAsBytes(Map.of("resourceId", sealId));
                } else {
                    // 【補足】ロード要求: storeUrl は指定が無ければこの Spring アプリの URL を使う。writerId には
                    // Harness の bootId を渡し、どの Harness プロセスが Session への書き込み主かを Store に伝える。
                    // DaemonHttpException（Harness からのエラー応答）は 500 扱いにせず、元のステータスで返す。
                    try (var client = HostedHarnessClient.builder()
                            .baseUri(URI.create(request.path("harnessUrl").asText()))
                            .bearerToken("hosted-process-fixture-token")
                            .capabilityDigest("sha256:" + "a".repeat(64))
                            .requestTimeout(Duration.ofSeconds(90))
                            .heartbeatInterval(Duration.ZERO).build()) {
                        var connection = ManagedSessionStoreConnection.builder()
                                .baseUri(URI.create(request.path("storeUrl").asText(storeUrl)))
                                .tenantId(tenant).workspaceId(session.get("workspaceId").toString())
                                .writerId(client.capabilities().getBootId()).build();
                        var loaded = client.loadSession(new LoadHarnessSession(sessionId, connection));
                        response = json.writeValueAsBytes(Map.of("clientId", loaded.getHarnessClientId(),
                                "bootId", loaded.getHarnessBootId()));
                    } catch (DaemonHttpException error) {
                        status = error.getStatusCode();
                        response = error.getResponseBody().getBytes(StandardCharsets.UTF_8);
                    }
                }
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(status, response.length);
                exchange.getResponseBody().write(response);
            } catch (Throwable error) {
                byte[] response = error.toString().getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, response.length);
                exchange.getResponseBody().write(response);
            } finally {
                exchange.close();
            }
        });
    }

    private byte[] resource(String sessionId, String resourceId) {
        return jdbc.queryForObject("SELECT inline_bytes FROM ma_resource"
                + " WHERE tenant_id = ? AND session_id = ? AND resource_id = ?", byte[].class,
                tenant, sessionId, resourceId);
    }

    // 【補足】テスト終了時に、壊したまま残っている Resource をすべて元に戻す（後続テストへの影響防止）。
    @Override
    public void close() {
        damaged.forEach((id, bytes) -> jdbc.update("UPDATE ma_resource SET inline_bytes = ?"
                + " WHERE tenant_id = ? AND resource_id = ?", bytes, tenant, id));
    }
}
