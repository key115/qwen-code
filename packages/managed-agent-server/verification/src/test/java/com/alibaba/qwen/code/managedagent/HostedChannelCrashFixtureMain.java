package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.channel.ManagedChannelService;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.HashMap;
import java.util.Map;

// FG7c (issue #13802): the killable control plane of the channel crash
// gates. Reboots against the same tenant and database — a lost generation
// proves itself by the durable rows alone — and exposes a minimal control
// surface so the IT can drive the lease machinery deterministically.
// FG7c（#13802）。チャネルの異常終了検査でテストから停止できるコントロールプレーン。
// 同じテナント・データベースで再起動し、失われた世代の事実は永続行だけから検証する。
// 統合テストがリース処理を決まった順序で進められるよう、最小限の制御用インターフェースを設ける。
public final class HostedChannelCrashFixtureMain {
    private HostedChannelCrashFixtureMain() {
    }

    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]);
        String node = args[1];
        String cli = args[2];
        String tenant = args[3];
        int internalPort = Integer.parseInt(args[4]);
        // --server.port=0: the sibling convention — nobody reads the public
        // port (the control surface is a second application level), so there
        // is no reason to pre-reserve one through a TOCTOU window.
        // 関連テストと同じく --server.port=0 とする。制御用インターフェースは別のアプリケーション階層に
        // あり、公開ポートの番号を読む箇所はない。事前に空きポートを予約して確認と使用の間に競合を生じ
        // させる必要はない。
        ObjectMapper mapper = new ObjectMapper();
        Files.createDirectories(root.resolve("workspace-mount"));
        var spring = (ServletWebServerApplicationContext) new SpringApplicationBuilder(
                ManagedAgentServerApplication.class).run(
                "--server.address=127.0.0.1", "--server.port=0",
                "--spring.datasource.url=" + System.getenv("FG7C_MYSQL_URL"),
                "--spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
                "--spring.datasource.username=" + System.getenv("FG7C_MYSQL_USER"),
                "--spring.datasource.password=" + System.getenv().getOrDefault(
                        "FG7C_MYSQL_PASSWORD", ""),
                "--qwen.managed-agent.session-store.enabled=true",
                "--qwen.managed-agent.session-store.base-url=http://127.0.0.1:" + internalPort,
                "--qwen.managed-agent.session-store.workspace-id=workspace-0",
                "--qwen.managed-agent.harness.enabled=true",
                "--qwen.managed-agent.harness.base-url=" + System.getenv(
                        "FG7C_HARNESS_URL"),
                "--qwen.managed-agent.harness.token=fg7-harness-token",
                "--qwen.managed-agent.harness.capability-digest=sha256:"
                        + "a".repeat(64),
                "--qwen.managed-agent.harness.workspace-files-enabled=true",
                "--qwen.managed-agent.runtime-broker.enabled=true",
                "--qwen.managed-agent.runtime-broker.token=fg7-broker-token",
                "--qwen.managed-agent.runtime-broker.durable-local-process=false",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + root.resolve("workspace-mount"),
                "--qwen.managed-agent.runtime-broker.state-directory=" + root.resolve("runtime"),
                "--qwen.managed-agent.runtime-broker.credential-key-id=test",
                "--qwen.managed-agent.runtime-broker.credential-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "--qwen.managed-agent.runtime-broker.node-executable=" + node,
                "--qwen.managed-agent.runtime-broker.worker-entry=" + cli,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=" + tenant,
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage-0",
                "--qwen.managed-agent.runtime-broker.workspace-mounts[0].root=" + root.resolve("workspace-mount"),
                "--qwen.managed-agent.channels.enabled=true",
                "--qwen.managed-agent.channels.claim-lease=30m",
                "--qwen.managed-agent.channels.scan-delay=30s",
                "--qwen.managed-agent.internal-server.address=127.0.0.1",
                "--qwen.managed-agent.internal-server.port=" + internalPort);
        JdbcTemplate jdbc = spring.getBean(JdbcTemplate.class);
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_workspace"
                + " WHERE tenant_id = ? AND workspace_id = 'workspace-0'",
                Integer.class, tenant) == 0) {
            jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                    + " workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES"
                    + " (?, 'workspace-0', 1, 'storage-0', 'Workspace', ?, ?,"
                    + " 'ACTIVE')", tenant, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                    + " workspace_id, actor_id, role) VALUES (?, 'workspace-0',"
                    + " ?, 'OPERATOR')", tenant,
                    "actor".getBytes(StandardCharsets.UTF_8));
        }
        HttpServer control = HttpServer.create(
                new InetSocketAddress("127.0.0.1", 0), 0);
        control.createContext("/control/reconcile", exchange -> {
            try {
                spring.getBean(ManagedChannelService.class).reconcile();
                exchange.sendResponseHeaders(204, -1);
            } catch (RuntimeException failure) {
                respondFailure(exchange, failure);
            }
            exchange.close();
        });
        control.createContext("/control/expire", exchange -> {
            try {
                String query = exchange.getRequestURI().getQuery();
                Map<String, String> params = new HashMap<>();
                for (String entry : query.split("&")) {
                    String[] pair = entry.split("=", 2);
                    params.put(pair[0], pair.length > 1 ? pair[1] : "");
                }
                jdbc.update(
                        "UPDATE ma_delivery SET claimed_at = 0"
                                + " WHERE delivery_kind = 'CHANNEL' AND claimed_at IS NOT NULL AND tenant_id = ? AND channel_id = ?",
                        params.get("tenant"), params.get("channel"));
                exchange.sendResponseHeaders(204, -1);
            } catch (RuntimeException failure) {
                respondFailure(exchange, failure);
            }
            exchange.close();
        });
        control.start();
        Path ready = root.resolve("ready.tmp");
        mapper.writeValue(ready.toFile(), Map.of(
                "internalUrl", "http://127.0.0.1:" + internalPort,
                "controlUrl", "http://127.0.0.1:"
                        + control.getAddress().getPort()));
        Files.move(ready, root.resolve("ready.json"),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
    }

    // A generic 204 would read as success while the fix is in this log; the
    // IT's control() helper surfaces the body as the failure message.
    // 汎用の 204 を返すと、対処に必要な情報がこのログに残っていても成功扱いになる。統合テストの
    // control() ヘルパーは応答本体を失敗メッセージとして表示する。
    private static void respondFailure(HttpExchange exchange,
            RuntimeException failure) throws IOException {
        byte[] body = String.valueOf(failure)
                .getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(500, body.length);
        exchange.getResponseBody().write(body);
    }
}
