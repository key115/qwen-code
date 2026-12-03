package com.alibaba.qwen.code.managedagent;

// 【補足】このファイルの役割: Hosted Harness の SSE（Server-Sent Events）イベントを公開イベント台帳
// （ma_public_event）へ中継（relay）する経路で、「ターン終了（terminal）イベントの保存が遅れても
// 取りこぼしや順序の乱れ（gap）が起きない」ことを検証するテスト用プローブ。FG6e ゲートの一部。
// - HostedWorkspaceToolTurnIT（sseGaps モード）から生成され、共有ゲート HttpServer に
//   "/sse-gap/{phase}" を登録する。Node.js ドライバーが phase（start/entered/held/finished/release/ledger）を
//   順に POST してテストの進行を同期させる。
// - relay() は本番のリレー処理を模して、Harness の SSE を読み、HarnessEventProjector で公開イベントに
//   変換して ManagedAgentStore に追記する。terminal イベントの直前で一時停止（hold）し、その間に
//   DB 上ではツール実行が SETTLED になっているがターン完了イベントはまだ無い、という中間状態を観測する。
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

final class HostedSseGapProbe implements AutoCloseable {
    // 【補足】フィールドの意味:
    // - proof: テスト用ツールが書き込むファイル。ツールが本当に実行されたかの証拠（中身 "xx"）。
    // - brokerService: close() で worker プロセスを止めるために取得する EmbeddedRuntimeBroker 内部の service。
    // - terminalHeld: relay が terminal イベントに到達して停止したことを知らせるラッチ。
    // - releaseTerminal: 停止中の relay を再開させるラッチ（ドライバーの "release" で解放）。
    // - sourceKeys: relay が追記に使った冪等性キーの順序付き記録（台帳の source_key と照合する）。
    // - relay: バックグラウンドで動くリレー処理の Future。
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JdbcTemplate jdbc;
    private final String tenant;
    private final String session;
    private final Path proof;
    private final Object brokerService;
    private final CountDownLatch terminalHeld = new CountDownLatch(1);
    private final CountDownLatch releaseTerminal = new CountDownLatch(1);
    private final AtomicReference<Throwable> failure = new AtomicReference<>();
    private final List<String> sourceKeys = new ArrayList<>();
    private CompletableFuture<Void> relay;
    private String promptId;
    private String executionId;

    HostedSseGapProbe(JdbcTemplate jdbc, String tenant, Map<String, Object> session,
            EmbeddedRuntimeBroker broker, ManagedAgentStore store, HarnessEventProjector projector, HttpServer server) {
        this.jdbc = jdbc;
        this.tenant = tenant;
        this.session = session.get("sessionId").toString();
        proof = Path.of(session.get("directory").toString()).resolve("proof.txt");
        brokerService = ReflectionTestUtils.getField(broker, "service");
        // 【補足】phase ごとの処理:
        // - "start": ドライバーが POST /session の応答（baseUrl, bootId 等）を送ってくるので、relay を非同期開始。
        // - "entered": ツール実行中（EXECUTING）の DB 状態を検証。
        // - "held": relay が terminal で停止済みかを返す（ドライバーはこれをポーリングする）。
        // - "finished": ツール実行は SETTLED だが、公開イベントは terminal（turn.completed）の手前までしか無いことを確認。
        // - "release": relay を再開させる。
        // - "ledger": relay の完了を待ち、最終的な公開イベント一覧を返す。
        server.createContext("/sse-gap/", exchange -> {
            try {
                assertThat(exchange.getRequestMethod()).isEqualTo("POST");
                assertThat(failure.get()).as("source relay failure").isNull();
                String phase = exchange.getRequestURI().getPath().substring("/sse-gap/".length());
                Object response = switch (phase) {
                    case "start" -> {
                        assertThat(relay).isNull();
                        JsonNode request = JSON.readTree(exchange.getRequestBody());
                        promptId = request.path("promptId").asText();
                        relay = CompletableFuture.runAsync(() -> relay(request, store, projector));
                        yield Map.of();
                    }
                    case "entered" -> {
                        assertExecution(false);
                        yield Map.of();
                    }
                    case "held" -> Map.of("held", terminalHeld.getCount() == 0);
                    case "finished" -> {
                        assertExecution(true);
                        assertThat(terminalHeld.getCount()).isZero();
                        var events = events();
                        assertThat(events).extracting(row -> row.get("event_type"))
                                .containsExactly("session.created", "item.tool_call.updated",
                                        "item.tool_call.updated", "item.output_text.delta");
                        yield events;
                    }
                    case "release" -> {
                        releaseTerminal.countDown();
                        yield Map.of();
                    }
                    case "ledger" -> {
                        relay.get(10, TimeUnit.SECONDS);
                        assertThat(failure.get()).isNull();
                        yield events();
                    }
                    default -> throw new IllegalArgumentException(phase);
                };
                byte[] bytes = JSON.writeValueAsBytes(response);
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) {
                failure.compareAndSet(null, error);
                byte[] bytes = error.toString().getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, bytes.length);
                exchange.getResponseBody().write(bytes);
            } finally {
                exchange.close();
            }
        });
    }

    // 【補足】バックグラウンドで動くリレー本体（CompletableFuture.runAsync から実行される）:
    // 1. HostedGateTestSupport.openRelayStream で Harness の SSE ストリームを開く。
    // 2. イベントを 1 件ずつ読み、projectEvent で公開イベントへ変換（対象外なら null でスキップ）。
    // 3. terminal イベントなら、追記する前に terminalHeld を下げ、releaseTerminal が解放されるまで待つ。
    // 4. appendProjected で冪等性キー付きで台帳に追記し、キーを sourceKeys に記録する。
    // 5. terminal を追記したら終了。ストリームが途中で終わる（null）のは失敗扱い。
    // 例外は failure に記録し、HTTP ハンドラーや assertReport() 側で検出する。
    private void relay(JsonNode request, ManagedAgentStore store, HarnessEventProjector projector) {
        try (var relay = HostedGateTestSupport.openRelayStream(request, session,
                "FG6e actual POST /session response")) {
            while (true) {
                var event = relay.stream().next();
                assertThat(event).as("real source terminal required").isNotNull();
                var projected = HostedGateTestSupport.projectEvent(projector, event, promptId);
                if (projected == null) {
                    continue;
                }
                assertThat(event.getPromptId()).isEqualTo(promptId);
                if (projected.terminal()) {
                    terminalHeld.countDown();
                    assertThat(releaseTerminal.await(45, TimeUnit.SECONDS)).as("terminal release").isTrue();
                }
                sourceKeys.add(HostedGateTestSupport.appendProjected(store, tenant, session, relay, event,
                        projected, promptId));
                if (projected.terminal()) {
                    break;
                }
            }
        } catch (Throwable error) {
            failure.compareAndSet(null, error);
        }
    }

    // 【補足】Session の公開イベント（ma_public_event）を sequence_id 順に取得する。
    private List<Map<String, Object>> events() {
        return jdbc.queryForList("SELECT " + ManagedSchemaProjection.PUBLIC_EVENT.columns() + " FROM ma_public_event WHERE tenant_id = ? AND session_id = ? ORDER BY sequence_id", tenant, session);
    }

    // 【補足】ツール実行と関連テーブルの状態を検証する。finished=false は実行中、true は完了後:
    // - ma_tool_execution: 1 件のみで、実行 ID が途中で変わらない。state は EXECUTING → SETTLED、status は null → success。
    // - ma_runtime_session: 実行中は execution_storage_id が物理ストレージを指し（使用中）、完了後は null（解放）。
    //   session_state は READY → RELEASED。巻き戻し保留（is_rewind_pending）は無い。
    // - ジャーナル: input.accepted と tool.intent が 1 件ずつ。tool_result メッセージと turn.settled は完了後のみ 1 件。
    private void assertExecution(boolean finished) throws Exception {
        var rows = jdbc.queryForList("SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns() + " FROM ma_tool_execution WHERE harness_session_id = ?", session);
        assertThat(rows).hasSize(1);
        var execution = rows.getFirst();
        if (!finished) {
            executionId = execution.get("execution_call_id").toString();
        }
        assertThat(execution.get("execution_call_id")).isEqualTo(executionId);
        String storage = "storage-0";
        var member = jdbc.queryForMap("SELECT m.execution_storage_id, m.is_rewind_pending, s.physical_id"
                + " FROM ma_runtime_session m JOIN ma_storage s ON s.tenant_id = m.tenant_id"
                + " WHERE s.tenant_id = ? AND s.storage_id = ?"
                + " AND m.harness_session_id = ? AND m.binding_id = ?"
                + " AND m.runtime_generation = ? AND m.runtime_session_id = ?",
                tenant, storage, session, execution.get("binding_id"), execution.get("runtime_generation"), promptId);
        assertThat(member.get("physical_id")).isNotNull();
        assertThat(member.get("execution_storage_id")).isEqualTo(finished ? null : member.get("physical_id"));
        assertThat(member.get("is_rewind_pending")).isEqualTo(false);
        assertThat(execution.get("turn_id")).isEqualTo(promptId);
        assertThat(execution.get("runtime_session_id")).isEqualTo(promptId);
        assertThat(execution.get("execution_state")).isEqualTo(finished ? "SETTLED" : "EXECUTING");
        assertThat(execution.get("execution_status")).isEqualTo(finished ? "success" : null);
        assertThat(((Number) execution.get("dispatch_generation")).intValue()).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT session_state FROM ma_runtime_session WHERE harness_session_id = ?"
                + " AND runtime_session_id = ?", String.class, session, promptId)).isEqualTo(finished ? "RELEASED" : "READY");
        if (finished) {
            assertThat(Files.readString(proof)).isEqualTo("xx");
        }
        var records = jdbc.queryForList("SELECT record_bytes FROM ma_session_journal_tx"
                + " WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision", byte[].class, tenant, session);
        var events = new ArrayList<JsonNode>();
        for (byte[] record : records) {
            for (String line : new String(record, StandardCharsets.UTF_8).lines().toList()) {
                JsonNode value = JSON.readTree(line);
                if (value.path("subtype").asText().equals("managed_session_event_v1")) {
                    events.add(value.path("managedSession"));
                }
            }
        }
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("input.accepted"))).hasSize(1);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("tool.intent"))).hasSize(1);
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("message.committed")
                && event.path("payload").path("role").asText().equals("tool_result"))).hasSize(finished ? 1 : 0);
        var terminals = events.stream().filter(event -> event.path("kind").asText().equals("turn.settled")).toList();
        assertThat(terminals).hasSize(finished ? 1 : 0);
        if (finished) {
            assertThat(terminals.getFirst().path("payload").path("turnId").asText()).isEqualTo(promptId);
            assertThat(terminals.getFirst().path("payload").path("outcome").asText()).isEqualTo("completed");
        }
    }

    // 【補足】ドライバーの最終レポートと突き合わせる最終検証。公開イベントが 5 件（session.created から
    // turn.completed まで）で sequence_id が 1〜5 の連番（欠番なし）、かつ session.created 以外の
    // source_key が relay の追記順と一致することを確認する。
    void assertReport(JsonNode report) throws Exception {
        relay.get(10, TimeUnit.SECONDS);
        assertThat(failure.get()).as("SSE probe").isNull();
        assertThat(report.path("promptId").asText()).isEqualTo(promptId);
        assertExecution(true);
        var events = events();
        assertThat(events).extracting(row -> row.get("event_type"))
                .containsExactly("session.created", "item.tool_call.updated",
                        "item.tool_call.updated", "item.output_text.delta", "turn.completed");
        assertThat(events.stream().skip(1).map(row -> row.get("source_key")).toList()).isEqualTo(sourceKeys);
        assertThat(events.stream().map(row -> ((Number) row.get("sequence_id")).longValue()).toList())
                .containsExactly(1L, 2L, 3L, 4L, 5L);
        System.out.println("FG6E_LEDGER " + session + " " + report);
    }

    // 【補足】後片付け: 停止中の relay を解放し、Broker が保持している worker プロセスを強制終了して待つ。
    @Override
    public void close() throws Exception {
        releaseTerminal.countDown();
        Object provisioner = ReflectionTestUtils.getField(brokerService, "provisioner");
        Object local = ReflectionTestUtils.getField(provisioner, "delegate");
        var owned = (Map<?, ?>) ReflectionTestUtils.getField(local, "owned");
        var processes = owned.values().stream()
                .map(value -> (Process) ReflectionTestUtils.getField(value, "process")).toList();
        processes.forEach(Process::destroyForcibly);
        for (Process process : processes) {
            assertThat(process.waitFor(5, TimeUnit.SECONDS)).isTrue();
        }
        if (relay != null) {
            relay.get(10, TimeUnit.SECONDS);
        }
    }
}
