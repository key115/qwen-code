package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore;
import com.alibaba.qwen.code.managedagent.session.HarnessEventProjector;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

// FG8 (issue #14054): the gate-side half of the monitor_run and background
// shell fault gates. The probe relays the Harness session's real event
// stream into the store's public projection (the production projector and
// append path; the loop is test-owned, like FG6e) across as many turns as
// the case drives, and answers the driver's ground-truth probes over JDBC.
// FG8（#14054）。monitor_run とバックグラウンド Shell の障害検査を受け持つテスト側の処理。
// ケースが実行するすべてのターンで、Harness Session の実際のイベントストリームをストアの公開射影に
// 中継する。射影と追記は本番経路を使い、FG6e と同様にループだけをテストが制御する。
// ドライバーが状態を確認するときは JDBC で確定状態を返す。
// 【補足】このファイルの役割: HostedMonitorRunFaultGatesIT が生成し、Node 側ドライバー
// integration-tests/helpers/hosted-monitor-run-fault-driver.ts から HTTP（/fg8/<sessionId>/<操作>）で操作される検査器。
// 操作の一覧:
// - relay-start / relay-stop : Harness のイベントストリームを公開イベントへ中継するループの開始・停止
// - state   : ツール実行行・monitor_run / child_run の拡張レコード・ツール結果リソース・中継の生存状況
// - ledger  : セッションの公開イベント（ma_public_event）の全行
// - workers : この JVM 直下で動いている managed-runtime-worker プロセスの PID 一覧
// - runtime : バインディング・スロット・Runtime Session・実行行の世代や喪失情報
// ドライバーはこれらの「確定した事実（ground truth）」と API の見え方を比べて、障害時の整合性を判定する。
final class HostedMonitorRunProbe implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JdbcTemplate jdbc;
    private final String tenant;
    private final ManagedAgentStore store;
    private final HarnessEventProjector projector;
    // One relay per case: the latch and the failure record rebuild per
    // relay-start, and relay-stop hands the completed future back to null so
    // the next case's relay-start never reads it as still active.
    // リレーは各ケースに一つ。relay-start ごとにラッチと失敗記録を作り直し、relay-stop は完了した
    // Future を null に戻す。次のケースの relay-start が前のリレーを稼働中と誤認しないようにする。
    // 【補足】stopRelay は「停止が要求された」ことを示すフラグ代わりの CountDownLatch（カウント 0 = 停止要求済み）。
    // 停止要求後にストリームが閉じられて起きる例外を、異常ではなく正常終了として扱うために使う。
    // activeStream は relay-stop / close() から読み取り中のストリームを閉じてブロックを解くための参照。
    private volatile CountDownLatch stopRelay = new CountDownLatch(1);
    private final AtomicReference<Throwable> failure = new AtomicReference<>();
    private final AtomicReference<HarnessEventStream> activeStream =
            new AtomicReference<>();
    private CompletableFuture<Void> relay;

    HostedMonitorRunProbe(JdbcTemplate jdbc, String tenant,
            EmbeddedRuntimeBroker broker, ManagedAgentStore store,
            HarnessEventProjector projector, HttpServer server) {
        this.jdbc = jdbc;
        this.tenant = tenant;
        this.store = store;
        this.projector = projector;
        // 【補足】/fg8/<sessionId>/<操作> を受け付けるハンドラ。成功時は結果を JSON で 200 応答、
        // 失敗時は最初の例外を failure に記録して 500 応答を返す（ドライバー側でテスト失敗として扱われる）。
        // switch 式の yield は Java 14+ の構文で、case ブロックの値を返す。
        server.createContext("/fg8/", exchange -> {
            try {
                assertThat(exchange.getRequestMethod()).isEqualTo("POST");
                String[] route = exchange.getRequestURI().getPath()
                        .split("/");
                assertThat(route).hasSize(4);
                String sessionId = route[2];
                Object response = switch (route[3]) {
                    case "relay-start" -> {
                        // A completed relay from an earlier case is fine —
                        // it is reaped, not active. An in-flight one is not.
                        // 前のケースで完了したリレーは回収してもよい。まだ進行中のリレーは許容しない。
                        assertThat(relay == null || relay.isDone())
                                .as("one active relay").isTrue();
                        stopRelay = new CountDownLatch(1);
                        failure.set(null);
                        JsonNode request = JSON.readTree(
                                exchange.getRequestBody());
                        // 【補足】中継ループは別スレッド（共通 ForkJoinPool）で非同期に走らせ、HTTP 応答はすぐ返す。
                        relay = CompletableFuture.runAsync(
                                () -> relay(sessionId, request));
                        yield Map.of();
                    }
                    case "relay-stop" -> {
                        stopRelay.countDown();
                        HarnessEventStream stream = activeStream.get();
                        if (stream != null) {
                            stream.close();
                        }
                        assertThat(relay).isNotNull();
                        relay.get(30, TimeUnit.SECONDS);
                        relay = null;
                        assertThat(failure.get()).as("FG8 relay failure")
                                .isNull();
                        yield Map.of();
                    }
                    case "state" -> state(sessionId);
                    case "ledger" -> ledger(sessionId);
                    case "workers" -> workers();
                    case "runtime" -> runtime(sessionId);
                    default -> throw new IllegalArgumentException(route[3]);
                };
                byte[] bytes = JSON.writeValueAsBytes(response);
                exchange.sendResponseHeaders(200, bytes.length);
                exchange.getResponseBody().write(bytes);
            } catch (Throwable error) {
                failure.compareAndSet(null, error);
                byte[] bytes = error.toString().getBytes(
                        StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, bytes.length);
                exchange.getResponseBody().write(bytes);
            } finally {
                exchange.close();
            }
        });
    }

    // The relay follows every turn of the Session — the launch turn, the
    // observation or exit notification turns — projecting each event with
    // the turn it belongs to. relay-stop closes the stream; the blocked
    // read then ends the loop.
    // リレーは起動ターン、観測ターン、終了通知ターンなど Session のすべてのターンをたどり、各イベント
    // を所属するターンと一緒に射影する。relay-stop がストリームを閉じると、待機中の読み取りが戻って
    // ループを終了する。
    private void relay(String sessionId, JsonNode request) {
        try (var relayStream = HostedGateTestSupport.openRelayStream(request,
                sessionId, "FG8 actual POST /session response")) {
            activeStream.set(relayStream.stream());
            // 【補足】イベントを 1 件ずつ読み、所属ターン（promptId）付きで本番と同じ projector により公開イベントへ変換し、
            // ストアに追記する。変換対象外のイベント（null）は読み飛ばす。ストリーム終端（null）で終了する。
            while (true) {
                com.alibaba.qwen.code.daemon.DaemonEvent event;
                try {
                    event = relayStream.stream().next();
                } catch (IllegalStateException closed) {
                    if (stopRelay.getCount() == 0) {
                        return;
                    }
                    throw closed;
                }
                if (event == null) {
                    return;
                }
                String turnId = event.getPromptId();
                var projected = HostedGateTestSupport.projectEvent(projector,
                        event, turnId);
                if (projected == null) {
                    continue;
                }
                HostedGateTestSupport.appendProjected(store, tenant,
                        sessionId, relayStream, event, projected, turnId);
            }
        } catch (Throwable error) {
            if (stopRelay.getCount() != 0) {
                failure.compareAndSet(null, error);
            }
        } finally {
            activeStream.set(null);
        }
    }

    // 【補足】ドライバーが進行判定に使う現在状態のスナップショットを返す（"state" 操作）。
    private Map<String, Object> state(String sessionId) {
        var executions = jdbc.queryForList(
                "SELECT execution_call_id, execution_state, execution_status"
                        + " FROM ma_tool_execution WHERE harness_session_id"
                        + " = ? ORDER BY execution_call_id", sessionId);
        var relayFailure = failure.get();
        return Map.of("executions", executions,
                "monitors", HostedGateTestSupport.extensionRecords(jdbc,
                        tenant, sessionId, "monitor_run"),
                "childRuns", HostedGateTestSupport.extensionRecords(jdbc,
                        tenant, sessionId, "child_run"),
                // FG8f sequences on the committed tool-result resources:
                // the driver watches full segments land before it kills or
                // arms the store-proxy faults.
                // FG8f はコミット済みのツール結果リソースを基準に進行する。ドライバーは完全なセグメントの
                // 到着を確認してから、プロセスを終了するかストアプロキシの障害を有効にする。
                "resources", jdbc.queryForList(
                        "SELECT resource_id, kind, byte_length, sha256 FROM"
                                + " ma_resource WHERE"
                                + " tenant_id = ? AND session_id = ? AND"
                                + " kind LIKE 'managed-tool-result-%' ORDER"
                                + " BY gmt_create, resource_id",
                        tenant, sessionId),
                "relayAlive", relay != null && !relay.isDone(),
                "relayFailure", relayFailure == null ? ""
                        : relayFailure.toString());
    }

    // FG8c: the in-JVM embedded broker spawns each binding's managed worker
    // as a direct child of this JVM, so the live worker set is exactly the
    // JVM's children carrying the worker argument. The driver diffs it
    // around a case's first dispatch to name the one worker it signals.
    // FG8c。JVM 内の組み込み Broker は、各バインディングの管理対象ワーカーを JVM の直下の子プロセス
    // として起動する。稼働中ワーカーの集合は、この JVM の子のうちワーカー引数を持つものに一致する。
    // ドライバーは各ケースの初回ディスパッチ前後でその差を取り、シグナルの送信対象を一つに特定する。
    private List<Long> workers() {
        return ProcessHandle.current().children()
                .filter(ProcessHandle::isAlive)
                .filter(process -> List.of(process.info().arguments()
                        .orElse(new String[0]))
                        .contains("managed-runtime-worker"))
                .map(ProcessHandle::pid).sorted().toList();
    }

    // FG8c's generation ground truth: the Session's bindings (isolation is
    // per Harness Session), their slots and Runtime Sessions, and the full
    // loss fields of its execution rows.
    // FG8c で世代について確認する状態。Session のバインディング（Harness Session ごとに分離）、
    // 対応するスロットと Runtime Session、実行行の喪失に関する全フィールドを読む。
    private Map<String, Object> runtime(String sessionId) {
        var bindings = jdbc.queryForList(
                "SELECT CAST(binding_id AS CHAR) AS binding_id, request_id,"
                        + " binding_state, runtime_generation,"
                        + " loss_evidence_json IS NOT NULL AS loss_evidence,"
                        + " stop_evidence_json IS NOT NULL AS stop_evidence,"
                        + " is_drain_requested FROM ma_runtime_binding WHERE"
                        + " tenant_id = ? AND isolation_key = ? ORDER BY"
                        + " runtime_generation", tenant, sessionId);
        var slots = new java.util.ArrayList<Map<String, Object>>();
        for (var key : bindings.stream().map(row -> row.get("request_id"))
                .distinct().toList()) {
            slots.addAll(jdbc.queryForList(
                    "SELECT request_id, last_generation,"
                            + " CAST(active_binding_id AS CHAR) AS"
                            + " active_binding_id FROM ma_runtime_slot"
                            + " WHERE request_id = ?", key));
        }
        return Map.of("bindings", bindings, "slots", slots,
                "runtimeSessions", jdbc.queryForList(
                        "SELECT CAST(runtime_session_id AS CHAR) AS"
                                + " runtime_session_id, session_state,"
                                + " runtime_generation FROM"
                                + " ma_runtime_session WHERE tenant_id = ?"
                                + " AND harness_session_id = ? ORDER BY"
                                + " last_active_at", tenant, sessionId),
                "executions", jdbc.queryForList(
                        "SELECT CAST(execution_call_id AS CHAR) AS"
                                + " execution_call_id, execution_state,"
                                + " execution_status, runtime_generation,"
                                + " CAST(runtime_session_id AS CHAR) AS"
                                + " runtime_session_id, CAST(loss_evidence_id"
                                + " AS CHAR) AS loss_evidence_id,"
                                + " abandoned_at IS NOT NULL AS abandoned,"
                                + " CAST(result_json AS CHAR) AS result_json"
                                + " FROM ma_tool_execution WHERE"
                                + " harness_session_id = ? ORDER BY"
                                + " execution_call_id", sessionId));
    }

    private List<Map<String, Object>> ledger(String sessionId) {
        // The surfaces serve the SESSION stream only — a child task's
        // state_changed audit rows share the sequence space but are never
        // streamed, so the gate's ground truth filters them out exactly
        // the way findEvents does.
        // 各インターフェースが配信するのは SESSION ストリームだけである。子タスクの state_changed
        // 監査行は同じシーケンス空間にあるが配信されないため、findEvents と同じ条件で検証用の状態からも
        // 除外する。
        return jdbc.queryForList(
                "SELECT * FROM ma_public_event WHERE stream_kind = 'SESSION'"
                        + " AND stream_id = '' AND tenant_id = ? AND"
                        + " session_id = ? ORDER BY sequence_id", tenant,
                sessionId);
    }

    // 【補足】テスト終了時に中継ループを確実に止める（停止要求 → ストリームを閉じる → 最大 10 秒待つ）。
    @Override
    public void close() throws Exception {
        stopRelay.countDown();
        HarnessEventStream stream = activeStream.get();
        if (stream != null) {
            stream.close();
        }
        if (relay != null) {
            relay.get(10, TimeUnit.SECONDS);
        }
    }
}
