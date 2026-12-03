package com.alibaba.qwen.code.managedagent;

// 【補足】このファイルの役割: Shell ツールの出力キャプチャ（大きな stdout/stderr を Resource として
// 永続化する仕組み）を、障害注入（fault）付きで検証するためのテスト用プローブ（probe = 観測・検査役）。
// - HostedWorkspaceToolTurnIT（shellOutput モード）と HostedPublicWorkspaceIT から生成される。
// - コンストラクターで共有のゲート用 HttpServer に "/shell-output/{sessionId}/{phase}" を登録し、
//   Node.js 側のドライバー（integration-tests/helpers/hosted-*-driver.ts）が節目ごとに POST してくる。
//   そのタイミングで MySQL（ma_tool_execution / ma_resource / ma_session_journal_tx など）を直接読み、
//   「実行状態」「1 MiB の出力プレフィックスが永続化済みか」「Workspace の所有者が変わっていないか」を確認する。
// - fault が "*-kill" の場合は worker プロセス（Runtime）を SIGKILL して、途中で落ちても
//   Broker 側の実行（execution）が勝手に成功扱いされず UNKNOWN のまま残ることを確かめる。
// - 内部フィールドへのアクセスには ReflectionTestUtils（Spring のテスト用リフレクションユーティリティ）を使う。
import com.alibaba.qwen.code.managedagent.config.runtime.EmbeddedRuntimeBroker;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;

final class HostedShellOutputProbe implements AutoCloseable {
    // 【補足】各フィールドの意味:
    // - sessions: ドライバーと共有する Session 定義（sessionId, fault, directory などを持つ Map）のリスト。
    // - local: EmbeddedRuntimeBroker 内部のローカル provisioner（worker プロセスを起動・保持する実体）。
    // - owners: 最初に観測した「Runtime Session と物理ストレージ所有者」の組。後のフェーズで不変か比較する。
    // - processes: テスト終了時（close()）に確実に kill するため記録しておく worker とその子孫プロセス。
    // - prefixes / killed: それぞれ「プレフィックスを観測した」「worker を kill した」Session ID の記録。
    // - failure: HTTP ハンドラー（別スレッド）内で起きた最初の失敗。テストスレッド側で後から検査する。
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JdbcTemplate jdbc;
    private final String tenant;
    private final List<Map<String, Object>> sessions;
    private final Object local;
    private final Map<String, Map<String, Object>> owners = new HashMap<>();
    private final Set<ProcessHandle> processes = new LinkedHashSet<>();
    private final Set<String> prefixes = new HashSet<>();
    private final Set<String> killed = new HashSet<>();
    private final AtomicReference<Throwable> failure = new AtomicReference<>();

    // 【補足】broker → service → provisioner → delegate とリフレクションで辿り、実際にプロセスを
    // 管理しているローカル provisioner を取り出す。本番コードに公開 API を足さずに内部状態を観測するため。
    HostedShellOutputProbe(JdbcTemplate jdbc, String tenant, List<Map<String, Object>> sessions,
            EmbeddedRuntimeBroker broker, HttpServer server) {
        this.jdbc = jdbc;
        this.tenant = tenant;
        this.sessions = sessions;
        Object service = ReflectionTestUtils.getField(broker, "service");
        Object provisioner = ReflectionTestUtils.getField(service, "provisioner");
        local = ReflectionTestUtils.getField(provisioner, "delegate");
        // 【補足】HTTP ハンドラー: パスは "/shell-output/{sessionId}/{phase}" で、split("/") すると
        // ["", "shell-output", sessionId, phase] の 4 要素になる。check() の結果を JSON で 200 応答し、
        // 例外・アサーション失敗は failure に保存したうえで 500 を返す（ドライバー側も失敗に気づける）。
        server.createContext("/shell-output/", exchange -> {
            try {
                assertThat(exchange.getRequestMethod()).isEqualTo("POST");
                String[] route = exchange.getRequestURI().getPath().split("/");
                assertThat(route).hasSize(4);
                var session = sessions.stream().filter(value -> value.get("sessionId").equals(route[2]))
                        .findFirst().orElseThrow();
                byte[] response = JSON.writeValueAsBytes(check(session, route[3]));
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            } catch (Throwable error) {
                failure.compareAndSet(null, error);
                byte[] response = error.toString().getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(500, response.length);
                exchange.getResponseBody().write(response);
            } finally {
                exchange.close();
            }
        });
    }

    // 【補足】指定 Session のツール実行行（ma_tool_execution）を 1 件だけ取得する。
    // このテストでは 1 Session につきツール実行は 1 回だけという前提を同時に検証している。
    private Map<String, Object> execution(String id) {
        var rows = jdbc.queryForList("SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns() + " FROM ma_tool_execution WHERE harness_session_id = ?", id);
        assertThat(rows).hasSize(1);
        return rows.getFirst();
    }

    // 【補足】Session の「所有者情報」を集める: ma_runtime_session の binding_id / runtime_generation /
    // runtime_session_id / execution_storage_id に、ma_storage_owner の物理所有者行を "physicalOwner" として付ける。
    // フェーズ間でこの Map が完全一致すること = 障害後も同じ Workspace 所有者が維持されていること、を意味する。
    private Map<String, Object> owner(Map<String, Object> session) throws Exception {
        String storage = "storage-" + sessions.indexOf(session);
        var physical = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.STORAGE_OWNER.columns("o") + " FROM ma_storage_owner o JOIN ma_storage s ON s.physical_id = o.physical_id WHERE s.tenant_id = ? AND s.storage_id = ?",
                tenant, storage);
        var member = jdbc.queryForMap("SELECT binding_id, runtime_generation, runtime_session_id, execution_storage_id"
                + " FROM ma_runtime_session WHERE tenant_id = ? AND harness_session_id = ?",
                tenant, session.get("sessionId"));
        member.put("physicalOwner", physical);
        return member;
    }

    // 【補足】ローカル provisioner が保持している worker 一覧（"owned" マップの値）のスナップショット。
    private List<?> owned() {
        return new ArrayList<>(((Map<?, ?>) ReflectionTestUtils.getField(local, "owned")).values());
    }

    // 【補足】実行行の binding_id（仮 Runtime ID）と runtime_generation（epoch）が一致する worker を
    // 1 つだけ特定し、その java.lang.Process を返す。別の worker に差し替わっていないことの確認も兼ねる。
    private Process worker(Map<String, Object> execution) {
        var matching = owned().stream().filter(value -> {
            var seed = (RuntimeProvisionSeed) ReflectionTestUtils.getField(value, "seed");
            return seed.getProvisionalRuntimeId().equals(execution.get("binding_id"))
                    && seed.getEpoch() == ((Number) execution.get("runtime_generation")).longValue();
        }).toList();
        assertThat(matching).as("original execution's owned worker").hasSize(1);
        return (Process) ReflectionTestUtils.getField(matching.getFirst(), "process");
    }

    // 【補足】worker 本体と子孫プロセス（Shell の子プロセス等）を後片付け対象として記録する。
    private void capture(Process process) {
        processes.add(process.toHandle());
        processes.addAll(process.descendants().toList());
    }

    // 【補足】ドライバーから通知された phase ごとの検証本体。phase の種類:
    // 1. "state": 現在の execution_state を返すだけ（ドライバーが状態遷移を待つためのポーリング用）。
    // 2. "prepared": ツール実行が PREPARED になった時点。所有者情報を記録し、worker を後片付け対象に入れる。
    // 3. "prefix" / "kill-worker": 実行中（EXECUTING）に、出力先頭 1 MiB（'a' の連続）が
    //    managed-tool-result-content として永続化されていることを確認。"*-kill" の fault では
    //    実 Shell 子プロセスが生きていることも確認し、"kill-worker" なら worker を SIGKILL する。
    // 4. "finished": 最終状態。受理されていない Shell 出力では Broker の実行を確定できないので
    //    execution_state が UNKNOWN のままであること、ジャーナルとキャプチャの中身を検証する。
    // 最後に共通処理として、dispatch_generation と所有者情報が最初の観測から変わっていないことを確認する。
    private Map<String, Object> check(Map<String, Object> session, String phase) throws Exception {
        String id = session.get("sessionId").toString();
        String fault = session.get("fault").toString();
        var row = execution(id);
        if (phase.equals("state")) {
            return Map.of("state", row.get("execution_state"));
        }
        if (phase.equals("prepared")) {
            assertThat(owners.putIfAbsent(id, owner(session))).isNull();
            assertThat(row.get("execution_state")).isEqualTo("PREPARED");
            capture(worker(row));
        } else if (phase.equals("prefix") || phase.equals("kill-worker")) {
            assertThat(row.get("execution_state")).isEqualTo("EXECUTING");
            var resources = resources(id, "managed-tool-result-content");
            var prefix = resources.stream().filter(resource -> ((Number) resource.get("byte_length")).intValue() == 1024 * 1024).toList();
            assertThat(prefix).hasSize(1);
            assertThat((byte[]) prefix.getFirst().get("inline_bytes")).isEqualTo(prefixBytes());
            assertThat(prefix.getFirst().get("sha256")).isEqualTo(sha256(prefixBytes()));
            if (phase.equals("prefix")) {
                assertThat(prefixes.add(id)).isTrue();
            }
            if (fault.endsWith("-kill")) {
                Process worker = worker(row);
                assertThat(worker.isAlive()).isTrue();
                capture(worker);
                // 【補足】shell.pid はテスト用 Shell コマンドが自分の PID を書き出すファイル。その PID が worker の
                // 子孫として生きている（＝出力途中で本物の Shell が動いている）ことを確認する。
                long pid = Long.parseLong(Files.readString(Path.of(session.get("directory").toString()).resolve("shell.pid")));
                assertThat(worker.descendants().filter(process -> process.pid() == pid && HostedProcessLiveness.running(process)).toList())
                        .as("real Shell child alive at durable-prefix barrier").hasSize(1);
                assertThat(resources(id, "managed-tool-result-manifest")).isEmpty();
                assertThat(resources(id, "managed-tool-outcome")).isEmpty();
                if (phase.equals("kill-worker")) {
                    assertThat(fault).isEqualTo("worker-kill");
                    assertThat(killed.add(id)).isTrue();
                    // 【補足】destroyForcibly() は SIGKILL 相当。終了コード 137 = 128 + 9（SIGKILL）を期待する。
                    worker.destroyForcibly();
                    assertThat(worker.waitFor(10, TimeUnit.SECONDS)).isTrue();
                    assertThat(worker.exitValue()).isEqualTo(137);
                    return Map.of("process", "worker", "pid", worker.pid(), "signal", "SIGKILL");
                }
            }
        } else {
            assertThat(phase).isEqualTo("finished");
            assertThat(prefixes).contains(id);
            assertThat(row.get("execution_state")).as("unaccepted Shell capture cannot settle Broker execution").isEqualTo("UNKNOWN");
            assertThat(row.get("execution_status")).isNull();
            assertThat(row.get("result_json")).isNull();
            assertThat(Files.readString(Path.of(session.get("directory").toString()).resolve("proof.txt"))).isEqualTo("xx");
            assertJournal(session, null);
            assertCapture(session, row);
        }
        // 【補足】ここからは全フェーズ共通の不変条件。PREPARED 時点では dispatch_generation=0、
        // 以降は 1 回だけディスパッチされたので 1 になる（再ディスパッチされていないことの確認）。
        assertThat(((Number) row.get("dispatch_generation")).longValue()).isEqualTo(phase.equals("prepared") ? 0 : 1);
        var original = owners.get(id);
        assertThat(original).isNotNull();
        assertThat(owner(session)).as("original workspace owner retained").isEqualTo(original);
        for (String key : List.of("binding_id", "runtime_generation", "runtime_session_id")) {
            assertThat(original.get(key)).isEqualTo(row.get(key));
        }
        assertThat(original.get("execution_storage_id"))
                .isEqualTo(((Map<?, ?>) original.get("physicalOwner")).get("physical_id"));
        assertThat(jdbc.queryForList("SELECT session_state FROM ma_runtime_session WHERE harness_session_id = ?",
                String.class, id)).containsExactly("READY");
        return Map.of("state", row.get("execution_state"));
    }

    // Led by the indexed session scope key, as in HostedGateTestSupport: the
    // raw tenant+session form scans the lane's accumulated ma_resource rows.
    // HostedGateTestSupport と同様、インデックスのある Session のスコープキーを先頭に使う。テナントと
    // Session だけの指定はこの経路で蓄積した ma_resource 行を走査するためである。
    private List<Map<String, Object>> resources(String id, String kind) {
        return jdbc.queryForList("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND kind = ? AND tenant_id = ? AND session_id = ?",
                tenant, id, kind, tenant, id);
    }

    // 【補足】Resource 1 件を resource_id で取得し、長さと SHA-256 ダイジェストが参照側の値と
    // 一致することを確認してからバイト列を返す（参照の整合性チェック付きの読み出し）。
    private byte[] resource(String id, String resourceId, String digest, int length) throws Exception {
        var row = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.RESOURCE.columns() + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                tenant, id, resourceId, tenant, id);
        byte[] bytes = (byte[]) row.get("inline_bytes");
        assertThat(bytes).hasSize(length);
        assertThat(((Number) row.get("byte_length")).intValue()).isEqualTo(length);
        assertThat(sha256(bytes)).isEqualTo(digest).isEqualTo(row.get("sha256"));
        return bytes;
    }

    // 【補足】Shell 出力キャプチャの構造を検証する:
    // - kill 系 fault: マニフェストは作られず、プレフィックスの content 1 件だけが残る。
    // - それ以外: manifest（JSON）→ contents（stdout/stderr の 2 ストリーム）→ body.pages（ページ参照）
    //   → segments（実データ Resource）という階層を辿り、全セグメントを連結した結果が期待値
    //   （stdout = 1 MiB の 'a' + "stdout-tail\n"、stderr = "stderr-tail\n"）と一致するか確かめる。
    // セグメントの resource_id は [captureId, streamId, ordinal] の JSON を SHA-256 したもので決定的に導出される。
    private void assertCapture(Map<String, Object> session, Map<String, Object> execution) throws Exception {
        String id = session.get("sessionId").toString();
        var manifests = resources(id, "managed-tool-result-manifest");
        if (session.get("fault").toString().endsWith("-kill")) {
            assertThat(manifests).isEmpty();
            assertThat(resources(id, "managed-tool-result-content")).hasSize(1);
            return;
        }
        assertThat(manifests).hasSize(1);
        var row = manifests.getFirst();
        JsonNode manifest = JSON.readTree(resource(id, row.get("resource_id").toString(), row.get("sha256").toString(),
                ((Number) row.get("byte_length")).intValue()));
        assertThat(manifest.path("tenantId").asText()).isEqualTo(tenant);
        assertThat(manifest.path("sessionId").asText()).isEqualTo(id);
        assertThat(manifest.path("turnId").asText()).isEqualTo(execution.get("turn_id"));
        assertThat(manifest.path("executionCallId").asText()).isEqualTo(execution.get("execution_call_id"));
        var reference = JSON.readTree(execution.get("reference_json").toString());
        assertThat(reference.path("runtimeProtocol").asInt()).isEqualTo(3);
        assertThat(manifest.path("callId").isTextual()).isTrue();
        assertThat(manifest.path("callId")).isEqualTo(reference.path("callId"));
        assertThat(manifest.path("invocationDigest").isTextual()).isTrue();
        assertThat(manifest.path("invocationDigest")).isEqualTo(reference.path("inputDigest"));
        assertThat(manifest.path("bindingGeneration").asText()).isEqualTo(execution.get("runtime_generation").toString());
        assertThat(manifest.path("captureStatus").asText()).isEqualTo("complete");
        assertThat(manifest.path("executionStatus").asText()).isEqualTo("success");
        assertThat(manifest.path("exitCode").asInt(-1)).isZero();
        assertThat(manifest.path("contents").size()).isEqualTo(2);
        var streams = new HashSet<String>();
        for (JsonNode content : manifest.path("contents")) {
            String stream = content.path("streamId").asText();
            assertThat(streams.add(stream)).isTrue();
            assertThat(content.path("state").asText()).isEqualTo("sealed");
            var bytes = new ByteArrayOutputStream();
            int ordinal = 0;
            for (JsonNode pageRef : content.path("body").path("pages")) {
                JsonNode ref = pageRef.path("ref");
                JsonNode page = JSON.readTree(resource(id, ref.path("resourceId").asText(), ref.path("digest").asText(), ref.path("byteLength").asInt()));
                assertThat(page.path("captureId")).isEqualTo(manifest.path("captureId"));
                assertThat(page.path("streamId").asText()).isEqualTo(stream);
                assertThat(page.path("firstOrdinal").asInt()).isEqualTo(ordinal);
                assertThat(page.path("offset").asInt()).isEqualTo(bytes.size());
                assertThat(page.path("segments").size()).isEqualTo(pageRef.path("segmentCount").asInt());
                int before = bytes.size();
                for (JsonNode segment : page.path("segments")) {
                    String resourceId = sha256(JSON.writeValueAsBytes(List.of(manifest.path("captureId").asText(), stream, ordinal++)));
                    bytes.write(resource(id, resourceId, segment.path("digest").asText(), segment.path("byteLength").asInt()));
                }
                assertThat(bytes.size() - before).isEqualTo(pageRef.path("byteLength").asInt());
            }
            byte[] expected = stream.equals("stdout") ? concat(prefixBytes(), "stdout-tail\n") : "stderr-tail\n".getBytes(StandardCharsets.UTF_8);
            assertThat(bytes.toByteArray()).isEqualTo(expected);
            assertThat(content.path("byteLength").asInt()).isEqualTo(expected.length);
            assertThat(content.path("digest").asText()).isEqualTo(sha256(expected));
        }
        assertThat(streams).containsExactlyInAnyOrder("stdout", "stderr");
    }

    // 【補足】Session ジャーナル（ma_session_journal_tx）の整合性を検証する:
    // 1. journal_revision が 1 から連番、previous_commit_digest が直前の commit_digest を指す（ハッシュチェーン）。
    // 2. 各レコードの record_bytes の SHA-256 が record_digest と一致する。
    // 3. managed_session_event_v1 のイベントは sequence が連番で eventId が重複しない。
    // 4. イベント種別ごとの件数: input.accepted と tool.intent は 1 件、turn.settled は 0 件（ターンは未確定）、
    //    tool.receipt は fault が "receipt-reply"（受領が適用された）の場合だけ 1 件。
    // 5. ツール結果メッセージ（role=tool_result）はコミットされていない。
    // 6. ma_session_head の revision/sequence/digest がジャーナル末尾と一致し、チェックポイントの
    //    continuation.phase が "await_runtime"（Runtime の応答待ち）である。
    // report が非 null（ドライバーのコールドロード結果）の場合は、復元されたトランザクションとの一致も見る。
    private void assertJournal(Map<String, Object> session, JsonNode report) throws Exception {
        String id = session.get("sessionId").toString();
        boolean applied = session.get("fault").equals("receipt-reply");
        var journal = jdbc.queryForList("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns() + " FROM ma_session_journal_tx WHERE tenant_id = ? AND session_id = ? ORDER BY journal_revision", tenant, id);
        var events = new ArrayList<JsonNode>();
        var eventIds = new HashSet<String>();
        long revision = 0;
        long sequence = 0;
        Object previous = null;
        for (var row : journal) {
            assertThat(((Number) row.get("journal_revision")).longValue()).isEqualTo(++revision);
            assertThat(row.get("previous_commit_digest")).isEqualTo(previous);
            previous = row.get("commit_digest");
            byte[] bytes = (byte[]) row.get("record_bytes");
            assertThat(sha256(bytes)).isEqualTo(row.get("record_digest"));
            for (String line : new String(bytes, StandardCharsets.UTF_8).lines().toList()) {
                JsonNode record = JSON.readTree(line);
                if (!record.path("subtype").asText().equals("managed_session_event_v1")) {
                    continue;
                }
                JsonNode event = record.path("managedSession");
                assertThat(event.path("sequence").asLong()).isEqualTo(++sequence);
                assertThat(eventIds.add(event.path("eventId").asText())).isTrue();
                assertThat(event.path("sessionKey").path("sessionId").asText()).isEqualTo(id);
                events.add(event);
            }
        }
        var execution = execution(id);
        for (String kind : List.of("input.accepted", "tool.intent", "tool.receipt", "turn.settled")) {
            var matching = events.stream().filter(event -> event.path("kind").asText().equals(kind)).toList();
            assertThat(matching).as(kind).hasSize(kind.equals("turn.settled") ? 0 : kind.equals("tool.receipt") ? (applied ? 1 : 0) : 1);
            if (kind.equals("input.accepted")) {
                assertThat(matching.getFirst().path("payload").path("turnId").asText()).isEqualTo(execution.get("turn_id"));
            }
            if (kind.equals("tool.intent") || kind.equals("tool.receipt") && applied) {
                assertThat(matching.getFirst().path("payload").path("executionCallId").asText()).isEqualTo(execution.get("execution_call_id"));
            }
        }
        assertThat(events.stream().filter(event -> event.path("kind").asText().equals("message.committed")
                && event.path("payload").path("role").asText().equals("tool_result"))).isEmpty();
        var outcomes = resources(id, "managed-tool-outcome");
        assertThat(outcomes).hasSize(applied ? 1 : 0);
        if (applied) {
            JsonNode receipt = events.stream().filter(event -> event.path("kind").asText().equals("tool.receipt"))
                    .findFirst().orElseThrow().path("payload");
            JsonNode outcomeRef = receipt.path("toolOutcomeRef");
            assertThat(outcomeRef.path("resourceId").asText()).isEqualTo(outcomes.getFirst().get("resource_id"));
            assertThat(outcomeRef.path("kind").asText()).isEqualTo("managed-tool-outcome");
            var outcome = JSON.readTree(resource(id, outcomeRef.path("resourceId").asText(),
                    outcomeRef.path("digest").asText(), outcomeRef.path("byteLength").asInt()));
            assertThat(outcome.path("identity").path("executionCallId").asText()).isEqualTo(execution.get("execution_call_id"));
            assertThat(outcome.path("decision").asText()).isEqualTo("committed");
            JsonNode manifestRef = receipt.path("resultRef");
            assertThat(manifestRef.path("kind").asText()).isEqualTo("managed-tool-result-manifest");
            assertThat(outcome.path("envelope").path("capture").path("manifest")).isEqualTo(manifestRef);
            assertThat(receipt.path("resources")).isEqualTo(JSON.createArrayNode().add(manifestRef));
            assertThat(resources(id, "managed-tool-result-manifest").stream().map(row -> row.get("resource_id")))
                    .containsExactly(manifestRef.path("resourceId").asText());
            resource(id, manifestRef.path("resourceId").asText(), manifestRef.path("digest").asText(),
                    manifestRef.path("byteLength").asInt());
        }
        var head = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?", tenant, id);
        assertThat(((Number) head.get("journal_revision")).longValue()).isEqualTo(revision);
        assertThat(((Number) head.get("committed_sequence")).longValue()).isEqualTo(sequence);
        assertThat(head.get("last_commit_digest")).isEqualTo(previous);
        byte[] checkpoint = jdbc.queryForObject("SELECT inline_bytes FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND resource_id = ? AND tenant_id = ? AND session_id = ?",
                byte[].class, tenant, id, head.get("latest_checkpoint_resource_id"), tenant, id);
        assertThat(JSON.readTree(checkpoint).path("continuation").path("phase").asText()).isEqualTo("await_runtime");
        if (report == null) {
            return;
        }
        // Cold load reads the journal before recording its own activation and release.
        // コールドロードは、自身のアクティベーションと解放を記録する前にジャーナルを読む。
        assertThat(journal.subList(journal.size() - 2, journal.size()).stream().map(row -> row.get("operation")))
                .containsExactly("installActivation", "releaseActivation");
        assertThat(report.path("restoreTransactions").size()).isEqualTo(journal.size() - 2);
        for (int index = 0; index < report.path("restoreTransactions").size(); index++) {
            var restored = report.path("restoreTransactions").get(index);
            var row = journal.get(index);
            assertThat(restored.path("transactionId").asText()).isEqualTo(row.get("transaction_id"));
            assertThat(Base64.getDecoder().decode(restored.path("recordBytesBase64").asText())).isEqualTo((byte[]) row.get("record_bytes"));
            assertThat(restored.path("recordDigest").asText()).isEqualTo(row.get("record_digest"));
        }
        if (session.get("fault").toString().startsWith("receipt-")) {
            var target = report.path("target");
            assertThat(target.path("operation").asText()).isEqualTo("recordToolResult");
            assertThat(target.path("commandId").asText()).isEqualTo(execution.get("execution_call_id"));
            var matching = journal.stream().filter(row -> row.get("transaction_id").equals(target.path("transactionId").asText())).toList();
            assertThat(matching).hasSize(applied ? 1 : 0);
            if (applied) {
                assertThat((byte[]) matching.getFirst().get("record_bytes")).isEqualTo(Base64.getDecoder().decode(target.path("recordBytesBase64").asText()));
                assertThat(report.path("receipt").path("transactionId")).isEqualTo(target.path("transactionId"));
                assertThat(report.path("receipt").path("replayed").asBoolean(true)).isFalse();
            }
        }
    }

    // 【補足】Public（公開 API 経由）テスト用: 出力プレフィックスが見えた時点で呼ばれ、所有者情報の記録・
    // worker の記録・"prefix" フェーズ検証をテストスレッドから直接行う。HostedPublicWorkspaceIT から使われる。
    void observePublicPrefix(Map<String, Object> session) throws Exception {
        try {
            String id = session.get("sessionId").toString();
            assertThat(owners.putIfAbsent(id, owner(session))).isNull();
            capture(worker(execution(id)));
            check(session, "prefix");
        } catch (Exception | AssertionError error) {
            failure.compareAndSet(null, error);
            throw error;
        }
    }

    // 【補足】Public テストの最終確認: ハンドラー側で失敗が無かったこと、最終状態が UNKNOWN で
    // 実行行が 1 件のまま（重複実行されていない）であることを確認し、ログ用の行を出力する。
    void assertPublicFault(Map<String, Object> session) throws Exception {
        assertThat(failure.get()).as("public Shell output probe").isNull();
        check(session, "finished");
        var row = execution(session.get("sessionId").toString());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                Integer.class, session.get("sessionId"))).isEqualTo(1);
        assertThat(((Number) row.get("dispatch_generation")).longValue()).isEqualTo(1);
        System.out.println("PUBLIC_FG6F_LEDGER " + session.get("fault") + " original=" + row.get("execution_call_id")
                + " state=UNKNOWN owner=retained");
    }

    // 【補足】ドライバーが出力したレポート（JSON）と DB の状態を突き合わせる最終検証。
    // receipt-* 系 fault では障害注入が 3 回、それ以外は 1 回、モデル呼び出しは 1 回であることを確認する。
    void assertReport(Map<String, Object> session, JsonNode report) throws Exception {
        assertThat(failure.get()).as("independent Shell output probe").isNull();
        assertThat(report.path("fault").asText()).isEqualTo(session.get("fault"));
        assertThat(report.path("injections").asInt())
                .isEqualTo(session.get("fault").toString().startsWith("receipt-") ? 3 : 1);
        assertThat(report.path("modelCalls").asInt()).isEqualTo(1);
        var row = execution(session.get("sessionId").toString());
        assertThat(row.get("execution_call_id")).isEqualTo(report.path("executionCallId").asText());
        assertThat(row.get("idempotency_key")).isEqualTo(report.path("idempotencyKey").asText());
        assertThat(row.get("runtime_session_id")).isEqualTo(report.path("promptId").asText());
        assertThat(row.get("turn_id")).isEqualTo(report.path("promptId").asText());
        assertThat(killed.contains(session.get("sessionId").toString())).isEqualTo(session.get("fault").equals("worker-kill"));
        check(session, "finished");
        assertJournal(session, report);
        System.out.println("FG6F_LEDGER " + session.get("fault") + " original=" + row.get("execution_call_id") + " state=UNKNOWN owner=retained");
    }

    // 【補足】期待される出力プレフィックス: 1 MiB 分の 'a'。
    private static byte[] prefixBytes() {
        byte[] bytes = new byte[1024 * 1024];
        Arrays.fill(bytes, (byte) 'a');
        return bytes;
    }

    private static byte[] concat(byte[] prefix, String tail) throws Exception {
        var bytes = new ByteArrayOutputStream();
        bytes.write(prefix);
        bytes.write(tail.getBytes(StandardCharsets.UTF_8));
        return bytes.toByteArray();
    }

    private static String sha256(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    // 【補足】AutoCloseable の実装。try-with-resources で必ず呼ばれ、残っている worker と子孫プロセスを
    // SIGKILL して停止を待つ。テストが失敗してもプロセスがリークしないようにするため。
    @Override
    public void close() throws Exception {
        for (Object value : owned()) {
            capture((Process) ReflectionTestUtils.getField(value, "process"));
        }
        processes.forEach(ProcessHandle::destroyForcibly);
        for (ProcessHandle process : processes) {
            HostedProcessLiveness.awaitStopped(process, Duration.ofSeconds(10), "Shell worker/descendant cleanup");
        }
    }
}
