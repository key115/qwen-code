package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.persistence.WorkspaceTestStorage;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.CleanupMode;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static com.alibaba.qwen.code.managedagent.HostedGateTestSupport.reservePort;
import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

// 【補足】このファイルの役割: 「Shell ツールを実行した公開 Session を DELETE したとき、途中で障害が起きても
// 元のリソース（Runtime Broker の worker プロセス、ツール出力のキャプチャー、ワークスペース）が正しく
// 片付けられ、二重実行も起きない」ことを、実プロセスを組み合わせて確かめる L4（エンドツーエンド寄り）統合テスト。
// 登場するプロセス・部品:
//   - Spring 制御プレーン（子 JVM。HostedShellLifecycleFixtureMain で起動。SIGKILL して再起動もする）
//   - Hosted Harness（node で qwen CLI を `serve --profile hosted-harness` 起動したもの）
//   - 偽 LLM（このテスト内の HttpServer。OpenAI 互換のストリーミング応答を返す）
//   - HostedLifecycleRelay × 3（store / broker / control。プロセス間通信に挟んで遅延や応答消失を注入する）
//   - MySQL（-Dmysql.url などで外部から与える。状態の確認は直接 SQL で行う）
// 流れ: Shell コマンドを 1 回実行するターン → Session を DELETE → 障害注入（cut）→ 削除完了と GC 完了を検証。
// Linux 専用（POSIX パーミッションやプロセス生存確認に依存するため）。
@EnabledOnOs(OS.LINUX)
class HostedShellLifecycleRecoveryIT {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String TOKEN = "l4-local-fixture";
    private static final String DIGEST = "sha256:" + "a".repeat(64);
    @TempDir(cleanup = CleanupMode.ON_SUCCESS)
    private Path temporary;

    // 【補足】cut（障害を入れる箇所）ごとに同じシナリオを繰り返すパラメーター化テスト:
    //   - resident-expiry: 最初の prepare_resources を止めている間に書き込みリース（writer lease）を失効させ、
    //                      その後に処理を再開しても正しく完了するか。
    //   - spring-kill    : prepare_resources 実行中に Spring を SIGKILL し、再起動した新しい Spring が
    //                      より大きい claim 世代で処理を引き継げるか。古い世代のリクエストを再送すると拒否（fence）されるか。
    //   - settle-ack     : settle_resources は Harness 側で成功したのに応答だけ失われた場合に、再試行で収束するか。
    //   - detach-ack     : Web Shell API 経由で削除し、Harness の /detach 応答だけ失われた場合に、再試行で収束するか。
    @ParameterizedTest
    @ValueSource(strings = {"resident-expiry", "spring-kill", "settle-ack", "detach-ack"})
    @Timeout(240)
    void publicDeletionRecoversOriginalResources(String cut) throws Exception {
        assertThat(required("mysql.url")).startsWith("jdbc:mysql:");
        try (var fixture = new Fixture(cut)) {
            fixture.run();
        }
    }

    // 【補足】1 回のテスト実行分のプロセス群と状態をまとめたクラス。AutoCloseable なので
    // try-with-resources を抜けると close() で全プロセスを停止し、ログを target/ に退避する。
    private final class Fixture implements AutoCloseable {
        private final String cut;
        private final String tenant = UUID.randomUUID().toString();
        private final Path root;
        private final Path cli = Path.of(required("qwen.cli.entry")).toAbsolutePath().normalize();
        private final String node = required("node.executable");
        private final HttpClient http = HttpClient.newHttpClient();
        private final HostedLifecycleRelay store = new HostedLifecycleRelay();
        private final HostedLifecycleRelay broker = new HostedLifecycleRelay();
        private final HostedLifecycleRelay control = new HostedLifecycleRelay();
        private final JdbcTemplate jdbc;
        private final JdbcRuntimeBindingRepository bindings;
        private final List<Process> springs = new ArrayList<>();
        // 【補足】HostedLifecycleRelay の Fault（別スレッド）とテスト本体を同期させるためのラッチ群。
        //   firstPrepare/secondPrepare: 1 回目/2 回目の prepare_resources が中継に届いたことをテストへ知らせる。
        //   releaseFirst/releaseSecond: テストが準備を終えるまで、そのリクエストの転送を止めておく門。
        // oldRequest/newRequest は止めたリクエストの控え（claim 世代の比較や再送に使う）。
        // dropped は「応答を捨てた回数」、models は偽 LLM が呼ばれた回数。
        private final CountDownLatch firstPrepare = new CountDownLatch(1);
        private final CountDownLatch releaseFirst = new CountDownLatch(1);
        private final CountDownLatch secondPrepare = new CountDownLatch(1);
        private final CountDownLatch releaseSecond = new CountDownLatch(1);
        private final AtomicReference<HostedLifecycleRelay.Request> oldRequest = new AtomicReference<>();
        private final AtomicReference<HostedLifecycleRelay.Request> newRequest = new AtomicReference<>();
        private final AtomicInteger dropped = new AtomicInteger();
        private final AtomicInteger successfulPrepare = new AtomicInteger();
        private final AtomicInteger models = new AtomicInteger();
        private final AtomicReference<Throwable> modelFailure = new AtomicReference<>();
        private final Set<String> approvals = new HashSet<>();
        private HttpServer model;
        private Process harness;
        private URI harnessUri;
        private int springPort;
        private String session;
        private String operation;
        private RuntimeBindingRecord originalBinding;
        private ProcessHandle worker;
        private Map<String, Object> writer;
        private Map<String, Object> manifest;

        private Fixture(String cut) throws Exception {
            this.cut = cut;
            root = Files.createDirectory(temporary.resolve(cut)).toRealPath();
            Files.createDirectories(root.resolve("workspace/child"));
            // Keep initialized-root mtime distinct from birth time without relying on sleeps.
            // sleep に頼らず、初期化済みルートの更新時刻と作成時刻を区別できるようにする。
            Files.setLastModifiedTime(root.resolve("workspace"), FileTime.fromMillis(1));
            Files.createDirectory(root.resolve("broker"), PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
            Files.createDirectory(root.resolve("decoy"));
            Files.createDirectory(root.resolve("objects"));
            var source = new DriverManagerDataSource(required("mysql.url"), required("mysql.user"),
                    System.getProperty("mysql.password", ""));
            jdbc = new com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate(source);
            jdbc.setQueryTimeout(10);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("l4-fixture", new byte[32]));
        }

        // 【補足】テスト本体。大きく次の段階に分かれる:
        //   1. Harness と Spring を起動し、ワークスペース（ma_workspace）と権限を DB に直接登録する。
        //   2. Session を作り、Shell を 1 回実行するターンを流す（承認待ちは answerApproval() で自動許可）。
        //   3. 実行結果（ma_tool_execution、出力キャプチャー、マニフェスト、オブジェクトの実体と SHA-256）を検証する。
        //   4. 比較用の companion Session を作り、故障を仕込んでから対象 Session を DELETE する。
        //   5. 削除操作の完了を待ち、バインディング解放・worker 停止・書き込み側情報のクリアを検証する。
        //   6. 退役した Session のキャプチャーが GC されること、companion は無傷であることを検証する。
        //   7. 調査用の証跡（evidence.json）を書き出す。
        private void run() throws Exception {
            startHarness();
            startSpring();
            WorkspaceTestStorage.prepareNativeRoot(root.resolve("workspace"));
            var storageRegistrationProperties = new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties();
            storageRegistrationProperties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
            storageRegistrationProperties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                            tenant, "storage", root.resolve("workspace").toString())));
            new com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard(jdbc,
                    new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource()), storageRegistrationProperties, new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader())
                    .register(tenant, "storage", UUID.randomUUID().toString());
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state) VALUES (?, 'workspace', 1, 'storage', 'L4', ?, ?, 'ACTIVE')",
                    tenant, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, 'workspace', ?, 'OPERATOR')", tenant, "actor".getBytes(StandardCharsets.UTF_8));
            // 【補足】段階 2: Session 作成とターン実行。偽 LLM は 1 回目で run_shell_command を要求し、
            // 2 回目で L4_DONE を返す（modelReply() 参照）。ターンが COMPLETED になるまで承認を出し続ける。
            session = create("original");
            assertThat(jdbc.queryForObject("SELECT tool_profile FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, session)).isEqualTo("hosted-workspace-shell/1");
            var input = List.of(Map.of("type", "input_text", "text", "L4_SHELL"));
            request("POST", "/v1/agents/sessions/" + session + "/events",
                    Map.of("type", "agent.session.input.message", "input", input), "shell-turn", 202);
            await().atMost(Duration.ofSeconds(45)).failFast(() -> modelFailure.get() != null).untilAsserted(() -> {
                answerApproval();
                assertThat(jdbc.queryForObject("SELECT status FROM ma_turn WHERE tenant_id = ? AND session_id = ?",
                        String.class, tenant, session)).isEqualTo("COMPLETED");
            });
            // 【補足】段階 3: Shell がちょうど 1 回だけ実行された（"once" が 1 行だけ）ことと、
            // 実行記録・Runtime Broker の worker プロセス・出力キャプチャーの整合性を確認する。
            assertThat(Files.readString(root.resolve("workspace/child/lifecycle-marker.txt"))).isEqualTo("once\n");
            assertThat(models.get()).isEqualTo(2);
            var executions = jdbc.queryForList("SELECT " + ManagedSchemaProjection.TOOL_EXECUTION.columns() + " FROM ma_tool_execution WHERE harness_session_id = ?", session);
            assertThat(executions).hasSize(1);
            assertThat(executions.getFirst().get("execution_state")).isEqualTo("SETTLED");
            assertThat(((Number) executions.getFirst().get("dispatch_generation")).longValue()).isEqualTo(1);
            originalBinding = bindings.findById((String) executions.getFirst().get("binding_id"));
            String resource = (String) originalBinding.getResourceHandle().getValue().get("resourceId");
            var registration = JSON.readTree(Files.readString(root.resolve("broker/" + resource + ".json")));
            worker = ProcessHandle.of(registration.path("pid").asLong()).orElseThrow();
            assertThat(worker.isAlive()).isTrue();
            writer = writerIdentity();
            var publications = jdbc.queryForList("SELECT publication_id FROM ma_output_capture"
                    + " WHERE tenant_id = ? AND session_id = ? AND capture_bytes = 1048576", String.class, tenant, session);
            assertThat(publications).hasSize(1);
            var manifests = jdbc.queryForList("SELECT resource_id, sha256, inline_bytes FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? AND kind = 'managed-tool-result-manifest'", tenant, session);
            assertThat(manifests).hasSize(1);
            manifest = manifests.getFirst();
            JsonNode capture = JSON.readTree((byte[]) manifest.get("inline_bytes"));
            var execution = executions.getFirst();
            var reference = JSON.readTree(execution.get("reference_json").toString());
            assertThat(reference.path("dispatchMode").asText()).isEqualTo("deferred_v3");
            assertThat(reference.path("argsDigest").asText()).matches("sha256:[0-9a-f]{64}");
            assertThat(capture.path("tenantId").asText()).isEqualTo(tenant);
            assertThat(capture.path("sessionId").asText()).isEqualTo(session);
            assertThat(capture.path("turnId").asText()).isEqualTo(execution.get("turn_id"));
            assertThat(capture.path("executionCallId").asText()).isEqualTo(execution.get("execution_call_id"));
            assertThat(capture.path("callId")).isEqualTo(reference.path("callId"));
            assertThat(capture.path("invocationDigest")).isEqualTo(reference.path("argsDigest"));
            assertThat(capture.path("bindingGeneration").asLong()).isEqualTo(originalBinding.getGeneration());
            assertThat(capture.path("captureStatus").asText()).isEqualTo("complete");
            assertThat(capture.path("executionStatus").asText()).isEqualTo("success");
            assertThat(capture.path("contents").size()).isEqualTo(2);
            var streams = new HashSet<String>();
            for (JsonNode stream : capture.path("contents")) {
                streams.add(stream.path("streamId").asText());
                assertThat(stream.path("state").asText()).isEqualTo("sealed");
            }
            assertThat(streams).containsExactlyInAnyOrder("stdout", "stderr");
            assertManifestUnchanged();
            var outputs = jdbc.queryForList("SELECT capture_object_key, byte_length, sha256, slot_key, capture_state"
                    + " FROM ma_resource WHERE tenant_id = ? AND session_id = ? AND capture_object_key IS NOT NULL",
                    tenant, session);
            assertThat(outputs).as("real foreground capture before lifecycle admission").isNotEmpty();
            boolean stdout = false;
            for (var output : outputs) {
                assertThat(output.get("capture_state")).isEqualTo("VERIFIED");
                byte[] bytes = Files.readAllBytes(root.resolve("objects").resolve(output.get("capture_object_key").toString()));
                assertThat(bytes).hasSize(((Number) output.get("byte_length")).intValue());
                assertThat(java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(bytes)))
                        .isEqualTo(output.get("sha256"));
                stdout |= output.get("slot_key").toString().startsWith("segment:stdout:")
                        && new String(bytes, StandardCharsets.UTF_8).contains("L4_CAPTURE_STDOUT");
            }
            assertThat(stdout).isTrue();
            // 【補足】段階 4: companion は「削除対象以外の Session が巻き込まれない」ことの確認用。
            // detach-ack のときだけ Web Shell API、それ以外は公開 API の DELETE で削除を受け付けさせる（どちらも 202）。
            String companion = create("companion");
            await().atMost(Duration.ofSeconds(30)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                    "SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, companion)).isEqualTo("ACTIVE"));
            installFault();
            boolean web = cut.equals("detach-ack");
            var admitted = web ? request("POST", "/api/agent/web-shell/v1/sessions/delete",
                    Map.of("sessionId", session, "idempotencyKey", "delete"), "delete", 202)
                    : request("DELETE", "/v1/agents/sessions/" + session, null, "delete", 202);
            operation = admitted.path(web ? "operationId" : "id").asText();
            assertThat(operation).isNotBlank();
            if (cut.equals("resident-expiry") || cut.equals("spring-kill")) {
                recoverExpiredResident();
            }
            await().atMost(Duration.ofSeconds(70)).failFast(() -> control.failure() != null).untilAsserted(() -> {
                var result = request("GET", "/v1/agents/sessions/" + session + "/operations/" + operation, null, null, 200);
                assertThat(result.path("status").asText()).isEqualTo("completed");
            });
            // 【補足】段階 5: 応答を捨てるシナリオ（*-ack）では正確に 1 回捨てたこと、LLM 呼び出しや
            // ツール実行が増えていない（削除中に再実行されていない）ことを確認する。
            // バインディングは世代・リソースハンドルが元のまま RELEASED になり、drain 受領（drain receipt）が元のものと一致すること。
            assertThat(successfulPrepare.get()).isPositive();
            assertThat(dropped.get()).isEqualTo(cut.endsWith("ack") ? 1 : 0);
            assertThat(models.get()).isEqualTo(2);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_tool_execution WHERE harness_session_id = ?",
                    Integer.class, session)).isEqualTo(1);
            var released = bindings.findById(originalBinding.getBindingId());
            assertThat(released.getGeneration()).isEqualTo(originalBinding.getGeneration());
            assertThat(released.getResourceHandle()).isEqualTo(originalBinding.getResourceHandle());
            assertThat(released.getDrainReceipt()).isNotNull();
            assertThat(released.getDrainReceipt().matches(originalBinding)).isTrue();
            assertThat(jdbc.queryForObject("SELECT binding_state FROM ma_runtime_binding WHERE binding_id = ?",
                    String.class, originalBinding.getBindingId())).isEqualTo("RELEASED");
            assertThat(HostedProcessLiveness.running(worker)).isFalse();
            // The completion transaction of a DELETE retires the Session and nulls the
            // head's writer identity with it, so only the writer generation column still
            // witnesses the writer count: the pre-delete writer alone, plus the reload
            // that re-acquired the session after the detach-ack cut lost the first reply.
            // DELETE の完了トランザクションが Session を廃止すると、ヘッドの書き込み側の識別情報は null
            // になる。その後、書き込み側の数を示すのは世代列だけである。対象は削除前の書き込み側一つと、
            // 切り離し応答の消失後に Session を再取得したロード一つである。
            if (cut.equals("detach-ack")) {
                assertThat(((Number) writerIdentity().get("writer_generation")).longValue())
                        .isEqualTo(((Number) writer.get("writer_generation")).longValue() + 1);
            } else {
                assertThat(((Number) writerIdentity().get("writer_generation")).longValue())
                        .isEqualTo(((Number) writer.get("writer_generation")).longValue());
            }
            assertThat(writerIdentity()).containsEntry("writer_id", null).containsEntry("lease_token_hash", null);
            assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, session)).isEqualTo("DELETED");
            assertThat(jdbc.queryForObject("SELECT lifecycle_protocol_version FROM ma_operation WHERE operation_id = ?",
                    Integer.class, operation)).isEqualTo(2);
            assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, session)).isEqualTo("DELETED");
            request("GET", "/v1/agents/sessions/" + session, null, null, 404);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL AND session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                    Integer.class, tenant, session)).isEqualTo(1);
            // 【補足】段階 6: 待ち時間を 150 秒取っているのは下記の 1 分周期の再試行を待つため。
            // The restarted ledger scan and capture GC each retry on a one-minute cadence.
            // 再起動後の台帳走査とキャプチャーの GC は、いずれも 1 分間隔で再試行する。
            try {
                await().atMost(Duration.ofSeconds(150)).untilAsserted(() -> {
                    var collections = jdbc.queryForList("SELECT completed_at AS collected_at, CAST(JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.collectedBytes')) AS UNSIGNED) AS collected_bytes FROM ma_operation WHERE operation_kind = 'SESSION_RESOURCE_GC'"
                            + " AND tenant_id = ? AND session_id = ?", tenant, session);
                    assertThat(collections).hasSize(1);
                    assertThat(collections.getFirst().get("collected_at")).isNotNull();
                    assertThat(((Number) collections.getFirst().get("collected_at")).longValue()).isPositive();
                    var publication = jdbc.queryForMap("SELECT retention_state, collected_at FROM ma_output_capture"
                            + " WHERE tenant_id = ? AND session_id = ? AND publication_id = ?", tenant, session, publications.getFirst());
                    assertThat(publication.get("retention_state")).isEqualTo("COLLECTED");
                    assertThat(publication.get("collected_at")).isNotNull();
                    for (var output : outputs) {
                        assertThat(jdbc.queryForObject("SELECT capture_state FROM ma_resource WHERE capture_object_key = ?",
                                String.class, output.get("capture_object_key"))).isEqualTo("COLLECTED");
                        assertThat(root.resolve("objects").resolve(output.get("capture_object_key").toString())).doesNotExist();
                    }
                });
            } catch (org.awaitility.core.ConditionTimeoutException timeout) {
                throw new AssertionError("Retired Session collection did not settle: "
                        + collectionState(), timeout);
            }
            assertThat(jdbc.queryForObject("SELECT status FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    String.class, tenant, companion)).isEqualTo("ACTIVE");
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_session WHERE retired_at IS NOT NULL AND session_kind = 'PUBLIC' AND tenant_id = ? AND session_id = ?",
                    Integer.class, tenant, companion)).isZero();
            assertThat(Files.readString(root.resolve("workspace/child/lifecycle-marker.txt"))).isEqualTo("once\n");
            assertThat(root.resolve("decoy/lifecycle-marker.txt")).doesNotExist();
            assertThat(control.failure()).isNull();
            assertThat(store.failure()).isNull();
            assertThat(broker.failure()).isNull();
            assertThat(modelFailure.get()).isNull();
            // 【補足】段階 7: 失敗時の調査やレビューの根拠に使う証跡。close() で target/l4-shell-lifecycle/<cut>/ に複製される。
            var evidence = new LinkedHashMap<String, Object>();
            evidence.put("cut", cut);
            evidence.put("session", session);
            evidence.put("operation", operation);
            evidence.put("springPids", springs.stream().map(Process::pid).toList());
            evidence.put("harnessPid", harness.pid());
            evidence.put("workerPid", worker.pid());
            evidence.put("bindingId", originalBinding.getBindingId());
            evidence.put("runtimeGeneration", originalBinding.getGeneration());
            evidence.put("originalResource", originalBinding.getResourceHandle().getValue());
            evidence.put("writerId", writer.get("writer_id"));
            evidence.put("writerGeneration", writer.get("writer_generation"));
            evidence.put("finalWriterId", writerIdentity().get("writer_id"));
            evidence.put("finalWriterGeneration", writerIdentity().get("writer_generation"));
            evidence.put("finalClaimGeneration", jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_id = ?",
                    Long.class, operation));
            if (oldRequest.get() != null) {
                evidence.put("oldClaimGeneration", JSON.readTree(oldRequest.get().body()).at("/authority/claimGeneration").asLong());
            }
            evidence.put("publicationId", publications.getFirst());
            evidence.put("collectedObjects", outputs.size());
            evidence.put("manifestId", manifest.get("resource_id"));
            evidence.put("manifestDigest", manifest.get("sha256"));
            evidence.put("originalStopProofVerified", true);
            evidence.put("lostReplies", dropped.get());
            JSON.writeValue(root.resolve("evidence.json").toFile(), evidence);
            System.out.println("L4_SHELL_RECOVERY_OK " + cut + " " + root);
        }

        // 【補足】control 中継（Spring → Harness）に故障注入フックを仕込む。
        // before: resident-expiry / spring-kill のとき、prepare_resources フェーズのリクエストを門（ラッチ）で止める。
        //   1 回目は releaseFirst まで待ち、spring-kill なら転送せずに破棄（Spring は既に殺されている想定）。
        //   spring-kill の 2 回目（再起動後の Spring から）は releaseSecond まで待ってから転送する。
        // after: prepare/settle 成功時に「書き込み側が変わっていない」「マニフェストが変わっていない」ことを毎回検査し、
        //   settle-ack / detach-ack では対象の成功応答を 1 回だけ捨てる（false を返す）ことで応答消失を再現する。
        private void installFault() {
            control.fault(new HostedLifecycleRelay.Fault() {
                public boolean before(HostedLifecycleRelay.Request request) throws Exception {
                    if (!phase(request).equals("prepare_resources")) {
                        return true;
                    }
                    if (!cut.equals("resident-expiry") && !cut.equals("spring-kill")) {
                        return true;
                    }
                    if (oldRequest.compareAndSet(null, request)) {
                        firstPrepare.countDown();
                        assertThat(releaseFirst.await(40, TimeUnit.SECONDS)).as("first prepare gate released").isTrue();
                        return !cut.equals("spring-kill");
                    }
                    if (cut.equals("spring-kill") && newRequest.compareAndSet(null, request)) {
                        secondPrepare.countDown();
                        assertThat(releaseSecond.await(30, TimeUnit.SECONDS)).as("second prepare gate released").isTrue();
                    }
                    return true;
                }

                public boolean after(HostedLifecycleRelay.Request request, int status) throws Exception {
                    if (phase(request).equals("prepare_resources") && status == 200) {
                        successfulPrepare.incrementAndGet();
                        if (!cut.equals("detach-ack") || dropped.get() == 0) {
                            assertThat(writerIdentity()).isEqualTo(writer);
                        }
                        assertThat(liveWriter()).isTrue();
                        assertManifestUnchanged();
                    }
                    if (phase(request).equals("settle_resources") && status == 200) {
                        assertManifestUnchanged();
                    }
                    boolean lose = cut.equals("settle-ack") && phase(request).equals("settle_resources")
                            || cut.equals("detach-ack") && request.path().equals("/session/" + session + "/detach");
                    if (cut.equals("detach-ack") && lose && status == 204 && dropped.get() == 0) {
                        assertThat(writerIdentity()).isEqualTo(writer);
                        assertThat(jdbc.queryForObject("SELECT state FROM ma_session_head WHERE tenant_id = ? AND session_id = ?",
                                String.class, tenant, session)).isEqualTo("SEALED");
                    }
                    return !(lose && status >= 200 && status < 300 && dropped.compareAndSet(0, 1));
                }
            });
        }

        // 【補足】resident-expiry / spring-kill 用。1 回目の prepare_resources を止めている間に:
        //   1. Session ヘッドが DRAINING になり、ライフサイクル効果の受領（receipt）が記録され、書き込みリースが切れるのを待つ。
        //   2. spring-kill なら Spring を SIGKILL（終了コード 137 = 128 + 9）。worker と Harness は生き残ることを確認。
        //   3. 古い claim（作業の占有権）の期限切れを待って Spring を再起動し、2 回目の prepare を捕まえる。
        //   4. 新しい claim 世代が古い世代より大きいこと、古いリクエストを再送すると 503
        //      workspace_lifecycle_claim_fenced で拒否され、ジャーナルやバインディングが一切変わらないことを確認する
        //      （フェンシング（fencing）: 古い担当者の遅れた書き込みを無効化する仕組み）。
        private void recoverExpiredResident() throws Exception {
            assertThat(firstPrepare.await(20, TimeUnit.SECONDS)).as("first real prepare request").isTrue();
            await().atMost(Duration.ofSeconds(15)).untilAsserted(() -> {
                assertThat(jdbc.queryForObject("SELECT phase FROM ma_session_head"
                        + " WHERE tenant_id = ? AND harness_session_id = ?", String.class, tenant, session)).isEqualTo("DRAINING");
                assertThat(jdbc.queryForObject("SELECT lifecycle_effects_receipt_json FROM ma_operation WHERE operation_id = ?",
                        String.class, operation)).isNotBlank();
                assertThat(liveWriter()).isFalse();
            });
            assertThat(writerIdentity()).isEqualTo(writer);
            if (cut.equals("spring-kill")) {
                Process first = springs.getFirst();
                first.destroyForcibly();
                assertThat(first.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(first.exitValue()).isEqualTo(137);
                assertThat(HostedProcessLiveness.running(worker)).as("original worker survives Spring SIGKILL").isTrue();
                assertThat(harness.isAlive()).isTrue();
                releaseFirst.countDown();
                await().atMost(Duration.ofSeconds(10)).untilAsserted(() -> assertThat(jdbc.queryForObject(
                        "SELECT claim_until <= " + ManagedSchemaTime.SQL_NOW + " FROM ma_operation WHERE operation_id = ?", Boolean.class, operation)).isTrue());
                startSpring();
                assertThat(secondPrepare.await(30, TimeUnit.SECONDS)).as("second Spring resource claim").isTrue();
                long oldGeneration = JSON.readTree(oldRequest.get().body()).at("/authority/claimGeneration").asLong();
                long nextGeneration = JSON.readTree(newRequest.get().body()).at("/authority/claimGeneration").asLong();
                assertThat(nextGeneration).isGreaterThan(oldGeneration);
                assertThat(jdbc.queryForObject("SELECT claim_generation FROM ma_operation WHERE operation_id = ?",
                        Long.class, operation)).isEqualTo(nextGeneration);
                assertThat(writerIdentity()).isEqualTo(writer);
                assertThat(liveWriter()).isTrue();
                long revision = jdbc.queryForObject("SELECT journal_revision FROM ma_session_head"
                        + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session);
                var stale = replay(oldRequest.get());
                assertThat(stale.statusCode()).isEqualTo(503);
                assertThat(JSON.readTree(stale.body()).path("code").asText()).isEqualTo("workspace_lifecycle_claim_fenced");
                assertThat(writerIdentity()).isEqualTo(writer);
                assertThat(jdbc.queryForObject("SELECT journal_revision FROM ma_session_head"
                        + " WHERE tenant_id = ? AND session_id = ?", Long.class, tenant, session)).isEqualTo(revision);
                assertThat(bindings.findById(originalBinding.getBindingId()).getResourceHandle()).isEqualTo(originalBinding.getResourceHandle());
                releaseSecond.countDown();
            } else {
                releaseFirst.countDown();
            }
        }

        // 【補足】control 中継で控えておいたリクエストを、中継を通さず Harness に直接再送する。
        // 認証・Content-Type・x-qwen-* ヘッダーだけ引き継ぐ（それ以外は HttpClient が付け直す）。
        private HttpResponse<String> replay(HostedLifecycleRelay.Request saved) throws Exception {
            var request = HttpRequest.newBuilder(harnessUri.resolve(saved.path())).timeout(Duration.ofSeconds(10))
                    .method(saved.method(), HttpRequest.BodyPublishers.ofByteArray(saved.body()));
            saved.headers().forEach((name, values) -> {
                if (name.equalsIgnoreCase("authorization") || name.equalsIgnoreCase("content-type")
                        || name.toLowerCase(java.util.Locale.ROOT).startsWith("x-qwen-")) {
                    values.forEach(value -> request.header(name, value));
                }
            });
            return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        }

        // 【補足】ライフサイクル要求（パスが /lifecycle で終わる）の本文から phase（prepare_resources など）を取り出す。
        private String phase(HostedLifecycleRelay.Request request) throws IOException {
            return request.path().endsWith("/lifecycle") ? JSON.readTree(request.body()).path("phase").asText() : "";
        }

        // 【補足】Session ヘッドの「書き込み側」（どの Spring インスタンスが Session を書き込めるか）の識別情報。
        private Map<String, Object> writerIdentity() {
            return jdbc.queryForMap("SELECT writer_id, writer_generation, lease_token_hash FROM ma_session_head"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, session);
        }

        // 【補足】ツール結果マニフェストが段階 3 で記録した時点から 1 バイトも変わっていないこと、
        // および保存済み SHA-256 と中身が一致することを確認する（削除処理中に結果が書き換わらない保証）。
        private void assertManifestUnchanged() throws Exception {
            var rows = jdbc.queryForList("SELECT resource_id, sha256, inline_bytes FROM ma_resource"
                    + " WHERE tenant_id = ? AND session_id = ? AND kind = 'managed-tool-result-manifest'", tenant, session);
            assertThat(rows).hasSize(1);
            assertThat(rows.getFirst().get("resource_id")).isEqualTo(manifest.get("resource_id"));
            assertThat(rows.getFirst().get("sha256")).isEqualTo(manifest.get("sha256"));
            assertThat((byte[]) rows.getFirst().get("inline_bytes")).isEqualTo((byte[]) manifest.get("inline_bytes"));
            assertThat(java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                    .digest((byte[]) rows.getFirst().get("inline_bytes")))).isEqualTo(manifest.get("sha256"));
        }

        // 【補足】書き込みリースが DB の現在時刻でまだ有効か。
        private boolean liveWriter() {
            return Boolean.TRUE.equals(jdbc.queryForObject("SELECT writer_lease_until > " + ManagedSchemaTime.SQL_NOW + " FROM ma_session_head WHERE tenant_id = ? AND session_id = ?", Boolean.class, tenant, session));
        }

        /** The durable blocker the collectors persisted; survives a lost Spring log.
         * コレクターが永続化したブロック理由。Spring のログが失われても残る。
         */
        private Map<String, Object> collectionState() {
            var state = new LinkedHashMap<String, Object>();
            state.put("capture", jdbc.queryForList("SELECT retention_state, collected_at, is_write_evidence,"
                    + " is_accepted_complete, is_quarantined, producer_phase FROM ma_output_capture"
                    + " WHERE tenant_id = ? AND session_id = ?", tenant, session));
            state.put("operations", jdbc.queryForList("SELECT operation_kind, state, phase, failure_code,"
                    + " available_at FROM ma_operation WHERE operation_kind IN ('CAPTURE_GC',"
                    + " 'SESSION_RESOURCE_GC') AND tenant_id = ? AND session_id = ?", tenant, session));
            state.put("retirement", jdbc.queryForList("SELECT retired_at, is_recovery_protected,"
                    + " is_resource_gc_completed FROM ma_session WHERE tenant_id = ? AND session_id = ?",
                    tenant, session));
            state.put("liveReadLeases", jdbc.queryForObject("SELECT COUNT(*) FROM ma_read_lease"
                    + " WHERE tenant_id = ? AND session_id = ? AND expires_at > ?", Long.class,
                    tenant, session,
                    System.currentTimeMillis()));
            return state;
        }

        // 【補足】公開 API で Session を作成し ID を返す。key は Idempotency-Key（同じキーの再送は同じ結果になる）。
        private String create(String key) throws Exception {
            return request("POST", "/v1/agents/sessions", Map.of("agent_id", "qwen-code", "input", List.of(),
                    "workspace", Map.of("workspace_id", "workspace", "cwd_relative", "child")), key, 202).path("id").asText();
        }

        // 【補足】承認待ちアクション（Shell 実行の許可など）を一覧取得し、未回答のものに allow で応答する。
        // input_revision / policy_revision を返すのは、承認対象が途中で変わっていないことをサーバーに確認させるため。
        private void answerApproval() throws Exception {
            var actions = request("GET", "/v1/agents/sessions/" + session + "/actions", null, null, 200);
            for (var action : actions.path("data")) {
                String id = action.path("id").asText();
                if (approvals.contains(id)) {
                    continue;
                }
                request("POST", "/v1/agents/sessions/" + session + "/actions/" + id + "/responses",
                        Map.of("kind", "permission", "option_id", "allow", "input_revision", action.path("input_revision").asLong(),
                                "policy_revision", action.path("policy_revision").asText()), id, 202);
                approvals.add(id);
            }
        }

        // 【補足】Spring の公開 API を呼び、ステータスが期待値でなければ本文付きで失敗させる共通ヘルパー。
        private JsonNode request(String method, String path, Object body, String key, int status) throws Exception {
            var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + springPort + path)).timeout(Duration.ofSeconds(10)) // 【補足】テナントとアクターはフィクスチャーの認証フィルター用ヘッダーで指定する
                    .header("X-Qwen-Tenant-Id", tenant).header("X-G0-Fixture-Actor", "actor")
                    .header("Content-Type", "application/json").method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)));
            if (key != null) {
                request.header("Idempotency-Key", key);
            }
            var response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as("%s %s: %s", method, path, response.body()).isEqualTo(status);
            return JSON.readTree(response.body());
        }

        // 【補足】Spring 制御プレーンを子 JVM として起動する（再起動時も呼ばれ、毎回新しいポートを使う）。
        // リース期間（8s/5s）や再試行間隔を短くしてあるのは、失効や再試行をテスト時間内に起こすため。
        // workspace-cwd を decoy にしてあるのは、ワークスペースの解決を誤ったら decoy にファイルができて検出できるようにするため。
        // プロパティは JSON ファイル（所有者のみ読み書き可）で渡し、ready ファイルの出現で起動完了を判定する。
        private void startSpring() throws Exception {
            springPort = reservePort();
            var properties = new LinkedHashMap<String, Object>();
            properties.put("server.address", "127.0.0.1");
            properties.put("server.port", springPort);
            properties.put("spring.mvc.log-request-details", false);
            properties.put("logging.level.org.springframework.web.servlet.DispatcherServlet", "DEBUG");
            properties.put("logging.level.org.springframework.web.servlet.mvc.method.annotation."
                    + "ExceptionHandlerExceptionResolver", "DEBUG");
            properties.put("spring.datasource.url", required("mysql.url"));
            properties.put("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver");
            properties.put("spring.datasource.username", required("mysql.user"));
            properties.put("spring.datasource.password", System.getProperty("mysql.password", ""));
            String prefix = "qwen.managed-agent.";
            properties.put(prefix + "session-store.enabled", true);
            properties.put(prefix + "session-store.base-url", store.uri());
            properties.put(prefix + "session-store.workspace-id", "unused-global-workspace");
            properties.put(prefix + "session-store.writer-lease-duration", "8s");
            properties.put(prefix + "dispatch.lease-duration", "5s");
            properties.put(prefix + "dispatch.lease-renew-interval", "1s");
            properties.put(prefix + "dispatch.retry-initial-delay", "500ms");
            properties.put(prefix + "dispatch.retry-max-delay", "1s");
            properties.put(prefix + "harness.enabled", true);
            properties.put(prefix + "harness.workspace-files-enabled", true);
            properties.put(prefix + "harness.workspace-shell-enabled", true);
            properties.put(prefix + "harness.base-url", control.uri());
            properties.put(prefix + "harness.token", TOKEN);
            properties.put(prefix + "harness.capability-digest", DIGEST);
            properties.put(prefix + "harness.approval-mode", "default");
            properties.put(prefix + "runtime-broker.enabled", true);
            properties.put(prefix + "runtime-broker.token", TOKEN);
            properties.put(prefix + "runtime-broker.durable-local-process", true);
            properties.put(prefix + "runtime-broker.verified-workspace-recovery-enabled", true);
            properties.put(prefix + "runtime-broker.trusted-local-reboot-recovery", false);
            properties.put(prefix + "runtime-broker.workspace-cwd", root.resolve("decoy"));
            properties.put(prefix + "runtime-broker.state-directory", root.resolve("broker"));
            properties.put(prefix + "runtime-broker.credential-key-id", "l4-fixture");
            properties.put(prefix + "runtime-broker.credential-key", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
            properties.put(prefix + "runtime-broker.node-executable", node);
            properties.put(prefix + "runtime-broker.worker-entry", cli);
            properties.put(prefix + "runtime-broker.workspace-mounts[0].tenant-id", tenant);
            properties.put(prefix + "runtime-broker.workspace-mounts[0].storage-id", "storage");
            properties.put(prefix + "runtime-broker.workspace-mounts[0].root", root.resolve("workspace"));
            properties.put(prefix + "tool-publication.enabled", true);
            properties.put(prefix + "tool-publication.oss-endpoint", "https://oss-cn-hangzhou.aliyuncs.com"); // 【補足】実際には接続しない（偽 OSS に差し替え済み）
            properties.put(prefix + "tool-publication.oss-region", "cn-hangzhou");
            properties.put(prefix + "tool-publication.oss-bucket", "private-test-bucket");
            properties.put(prefix + "tool-publication.service-base-url", store.uri());
            properties.put(prefix + "tool-publication.execution-bytes", 1048576);
            properties.put(prefix + "tool-publication.session-bytes", 1073741824);
            properties.put(prefix + "tool-publication.tenant-bytes", 1073741824);
            properties.put(prefix + "tool-publication.active-captures", 4);
            properties.put(prefix + "tool-publication.entry-concurrency", 4);
            properties.put(prefix + "tool-publication.operation-timeout", "10s");
            properties.put(prefix + "tool-publication.claim-timeout", "5s");
            properties.put(prefix + "tool-publication.verification-bytes-per-second", 1048576);
            properties.put(prefix + "tool-publication.max-verification-timeout", "20m");
            properties.put(prefix + "tool-publication.gc-enabled", true);
            properties.put(prefix + "tool-publication.deletion-grace", "0s");
            int boot = springs.size() + 1;
            Path config = root.resolve("spring-" + boot + ".json");
            Path ready = root.resolve("ready-" + boot + ".json");
            properties.replaceAll((key, value) -> value.toString());
            JSON.writeValue(config.toFile(), Map.of("tenant", tenant, "properties", properties, "ready", ready.toString(),
                    "objects", root.resolve("objects").toString()));
            Files.setPosixFilePermissions(config, PosixFilePermissions.fromString("rw-------"));
            String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
            var process = new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin/java").toString(), "-cp", classpath,
                    HostedShellLifecycleFixtureMain.class.getName(), config.toString())
                    .redirectErrorStream(true).redirectOutput(root.resolve("spring-" + boot + ".log").toFile()).start();
            springs.add(process);
            await().atMost(Duration.ofSeconds(40)).until(() -> Files.exists(ready) || !process.isAlive());
            assertThat(process.isAlive()).as("Spring boot: %s", Files.readString(root.resolve("spring-" + boot + ".log"))).isTrue();
            assertThat(JSON.readTree(Files.readString(ready)).path("pid").asLong()).isEqualTo(process.pid());
            store.backend(URI.create("http://127.0.0.1:" + springPort)); // 【補足】再起動で変わったポートに中継の転送先を付け替える
            broker.backend(URI.create("http://127.0.0.1:" + springPort)); // 【補足】Harness 側の URL は中継のまま変わらない
        }

        // 【補足】偽 LLM サーバーと Hosted Harness（node プロセス）を起動する。
        // HOME/QWEN_HOME を一時ディレクトリにして settings.json を置き、モデル接続先を偽 LLM に向ける。
        // 環境変数は PATH 以外を一度消してから必要なものだけ渡す（開発者の環境に左右されないようにするため）。
        // Harness の Runtime Broker 接続先は broker 中継、Spring → Harness は control 中継を経由させる。
        private void startHarness() throws Exception {
            model = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            model.createContext("/", this::modelReply);
            model.start();
            Path home = Files.createDirectory(root.resolve("home"));
            Path config = Files.createDirectory(home.resolve(".qwen"));
            String modelUrl = "http://127.0.0.1:" + model.getAddress().getPort() + "/v1"; // 【補足】OpenAI 互換 API のベース URL
            Files.writeString(config.resolve("settings.json"), JSON.writeValueAsString(Map.of("security",
                    Map.of("auth", Map.of("selectedType", "openai")), "model", Map.of("name", "l4-fixture"),
                    "telemetry", Map.of("enabled", false), "modelProviders", Map.of("openai", List.of(Map.of(
                            "id", "l4-fixture", "envKey", "OPENAI_API_KEY", "baseUrl", modelUrl))))));
            harnessUri = URI.create("http://127.0.0.1:" + reservePort()); // 【補足】空きポートを予約して Harness に --port で渡す
            var builder = new ProcessBuilder(node, cli.toString(), "serve", "--profile", "hosted-harness", "--http-bridge",
                    "--hostname", "127.0.0.1", "--port", Integer.toString(harnessUri.getPort()), "--require-auth", "--no-web",
                    "--workspace", root.resolve("decoy").toString(), "--managed-runtime-broker-url", broker.uri().toString(),
                    "--managed-runtime-broker-token", TOKEN).directory(root.resolve("decoy").toFile())
                    .redirectErrorStream(true).redirectOutput(root.resolve("harness.log").toFile());
            var environment = builder.environment();
            String path = environment.get("PATH");
            environment.clear();
            environment.put("PATH", path);
            environment.put("HOME", home.toString());
            environment.put("QWEN_HOME", config.toString());
            environment.put("QWEN_RUNTIME_DIR", root.resolve("runtime").toString());
            environment.put("OPENAI_API_KEY", "fake-local-key");
            environment.put("OPENAI_BASE_URL", modelUrl);
            environment.put("QWEN_SERVER_TOKEN", TOKEN);
            environment.put("QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST", DIGEST);
            environment.put("QWEN_HOSTED_LIFECYCLE_V2_PROFILES", "hosted-workspace-shell/1");
            environment.put("TMPDIR", root.toString());
            for (String name : List.of("QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH", "QWEN_CODE_TRUSTED_FOLDERS_PATH")) {
                environment.put(name, root.resolve(name + ".json").toString());
            }
            harness = builder.start();
            await().atMost(Duration.ofSeconds(30)).ignoreExceptions().untilAsserted(() -> assertThat(http.send(
                    HttpRequest.newBuilder(harnessUri.resolve("/capabilities")).timeout(Duration.ofSeconds(2))
                            .header("Authorization", "Bearer " + TOKEN).build(), HttpResponse.BodyHandlers.discarding()).statusCode()).isEqualTo(200));
            control.backend(harnessUri);
        }

        // 【補足】偽 LLM の応答。OpenAI 互換のストリーミング（SSE: "data: <JSON>" 行の連続、最後に [DONE]）を返す。
        //   1 回目（call == 0）: run_shell_command ツール呼び出し（marker ファイルに追記し、標準出力に L4_CAPTURE_STDOUT）。
        //   2 回目（call == 1）: 会話にツール出力 L4_CAPTURE_STDOUT が含まれていることを確認し、L4_DONE と答える。
        //   3 回目以降は想定外（削除・復旧の途中でターンが再実行された）として失敗を記録する。
        // HttpServer のスレッドで動くため、失敗は例外にせず modelFailure に記録し、テスト側の failFast で拾う。
        private void modelReply(HttpExchange exchange) throws IOException {
            try {
                JsonNode request = JSON.readTree(exchange.getRequestBody());
                int call = models.getAndIncrement();
                assertThat(call).isLessThan(2);
                if (call == 1) {
                    assertThat(request.path("messages").toString()).contains("L4_CAPTURE_STDOUT");
                }
                var chunk = JSON.createObjectNode().put("id", "l4").put("object", "chat.completion.chunk").put("created", 0).put("model", "l4-fixture");
                var choice = chunk.putArray("choices").addObject().put("index", 0);
                var delta = choice.putObject("delta").put("role", "assistant");
                if (call == 0) {
                    delta.putArray("tool_calls").addObject().put("index", 0).put("id", "l4-shell")
                            .put("type", "function").putObject("function").put("name", "run_shell_command")
                            .put("arguments", JSON.writeValueAsString(Map.of("command",
                                    "printf 'once\\n' >> lifecycle-marker.txt; printf 'L4_CAPTURE_STDOUT\\n'", "description", "L4 Shell proof")));
                }
                else {
                    delta.put("content", "L4_DONE");
                }
                choice.putNull("finish_reason");
                String first = "data: " + JSON.writeValueAsString(chunk) + "\n\n";
                choice.putObject("delta");
                choice.put("finish_reason", call == 0 ? "tool_calls" : "stop");
                byte[] response = (first + "data: " + JSON.writeValueAsString(chunk) + "\n\ndata: [DONE]\n\n").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, response.length);
                exchange.getResponseBody().write(response);
            } catch (Exception | AssertionError error) {
                modelFailure.compareAndSet(null, error);
            } finally {
                exchange.close();
            }
        }

        // 【補足】後片付け。止めているラッチを先に開けて中継スレッドを解放し、各プロセス・中継・偽 LLM・
        // durable worker を停止する。assertAll で全部実行してから失敗をまとめて報告する（1 つの失敗で残りを止めない）。
        // 最後に成否にかかわらずログと evidence.json を target/ に退避する。
        @Override
        public void close() throws Exception {
            releaseFirst.countDown();
            releaseSecond.countDown();
            var cleanup = new ArrayList<org.junit.jupiter.api.function.Executable>();
            for (Process process : springs) {
                cleanup.add(() -> {
                    process.destroyForcibly();
                    assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
                });
            }
            cleanup.add(() -> {
                if (harness != null) {
                    harness.destroyForcibly();
                    assertThat(harness.waitFor(10, TimeUnit.SECONDS)).isTrue();
                }
            });
            cleanup.add(control::close);
            cleanup.add(store::close);
            cleanup.add(broker::close);
            cleanup.add(() -> { if (model != null) {
                    model.stop(0);
                } });
            cleanup.add(() -> HostedDurableWorkers.stop(root.resolve("broker"), JSON));
            cleanup.add(http::shutdownNow);
            try {
                org.junit.jupiter.api.Assertions.assertAll("task-owned process cleanup", cleanup);
            } finally {
                Path evidence = Path.of("target/l4-shell-lifecycle", cut);
                Files.createDirectories(evidence);
                // Walk, not list: the daemon log sits under runtime/debug/daemon/.
                // Daemon のログは runtime/debug/daemon/ の下にあるため、ディレクトリを再帰的にたどる。
                try (var files = Files.walk(root)) {
                    for (Path file : files.filter(Files::isRegularFile).filter(file -> file.toString().endsWith(".log") || file.getFileName().toString().equals("evidence.json")).toList()) {
                        Path target = evidence.resolve(root.relativize(file).toString());
                        Files.createDirectories(target.getParent());
                        Files.copy(file, target, StandardCopyOption.REPLACE_EXISTING);
                    }
                }
            }
        }
    }

    private static String required(String property) {
        String value = System.getProperty(property);
        assertThat(value).as(property).isNotBlank();
        return value;
    }
}
